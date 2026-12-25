import { TelegramService } from '../Telegram/Telegram.service';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  forwardRef,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, QueryFilter, Types } from 'mongoose';
import { User, UserDocument } from './schemas/user.schema';
import { SearchUserDto } from './dto/search-user.dto';
import { ClientService } from '../clients/client.service';
import { UpdateUserDto } from './dto/update-user.dto';
import { CreateUserDto } from './dto/create-user.dto';
import { connectionManager } from '../Telegram/utils/connection-manager';
import { BotsService, ChannelCategory } from '../bots';
import { sleep } from 'telegram/Helpers';
import { Logger } from '../../utils';
import { INTIMATE_KEYWORDS, NEGATIVE_KEYWORDS, rankRelationships, computeAccountScore, RelationshipCandidate } from './scoring';
import { Api } from 'telegram/tl';
import bigInt from 'big-integer';
import { parseError } from '../../utils/parseError';
import { canonicalizeMobile } from '../shared/mobile-utils';
import { getTelegramCommonChatIds } from '../../utils/telegram-utils/common-chats';
import { retryStatsRequest } from '../Telegram/manager/stats-retry';
import type { CallHistoryEntry } from '../Telegram/manager/types';
import { BufferClientService } from '../buffer-clients/buffer-client.service';
import { PromoteClientService } from '../promote-clients/promote-client.service';
import { escapeTelegramHtml } from '../../utils/rich-message';
import { maskMobile } from '../monitor/monitor-util';
import { channelOwnerExclusion } from '../client-channels/channel-owner-guard';
import { checkPoolSessionInUse } from '../shared/pool-session-in-use';
import { acquireCmsPoolLease, type CmsLeaseAcquire, type CmsPoolLease, type LeaseDb } from '../shared/cms-pool-lease';
import type { ParkedGuardDb } from '../clients/parked-session-guard';
import { isAccountWideReason, isDuplicateKeyCollision, isSessionScopedReason, RetireEvidence, retireEvidenceFor, sameSessionKey } from '../shared/session-retire-guard';

/**
 * Recency order for the several `users` docs one mobile can have (a number re-registers after
 * expiry; live 2026-10-25: 12,394 mobiles with >1 doc, up to 26). `mobile_1` is NOT unique, so a
 * bare `findOne({ mobile })` returns whichever doc the index/natural order yields. Most recently
 * updated first, lowest _id as a stable tiebreak (bulk updateMany paths give duplicates identical
 * updatedAt). Same order as search(). Single-doc reads go through findOneCanonical(), which also
 * prefers a non-expired doc.
 */
export const USER_RECENCY_SORT = { updatedAt: -1, _id: 1 } as const;

/** A short card: heading, linked @username and name, then tap-to-copy mobile and 2FA password. */
/** Plain multi-line account-login notice (owner, 2026-10-18): one "Label: value" line per known fact. */
export function accountLoginHtml(user: { username?: string; firstName?: string; lastName?: string; password?: string }, mobile: string): string {
  const handle = user.username?.replace(/^@/, '');
  const name = [user.firstName, user.lastName].map((v) => v?.trim()).filter(Boolean).join(' ');
  const details = [
    handle && `Account: <a href="https://t.me/${encodeURIComponent(handle)}">@${escapeTelegramHtml(handle)}</a>`,
    name && `Name: ${escapeTelegramHtml(name)}`,
    `Mobile: <code>${escapeTelegramHtml(mobile)}</code>`,
    user.password && `2FA: <code>${escapeTelegramHtml(user.password)}</code>`,
  ].filter(Boolean);
  // A blank line between the title and the details (owner, 2026-10-19).
  return ['<b>New account login</b>', '', ...details].join('\n');
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(@InjectModel('userModule') private userModel: Model<UserDocument>,
    @Inject(forwardRef(() => TelegramService))
    private telegramService: TelegramService,
    @Inject(forwardRef(() => ClientService))
    private clientsService: ClientService,
    // forwardRef REQUIRED: BotsService now injects UsersService (bot-health auto-replace),
    // making this a true circular dep — Nest needs forwardRef on BOTH sides or boot fails.
    @Inject(forwardRef(() => BotsService))
    private readonly botsService: BotsService,
    // NOT @Optional(): these power the expireAccount cascade. If the forwardRef
    // cycle ever fails to resolve, we want a loud bootstrap failure — a silent
    // null here would reintroduce the exact "user expired but pool still active"
    // bug expireAccount exists to prevent.
    @Inject(forwardRef(() => BufferClientService))
    private bufferClientService: BufferClientService,
    @Inject(forwardRef(() => PromoteClientService))
    private promoteClientService: PromoteClientService,
  ) { }

  /**
   * Single source of truth for retiring a permanently-lost account.
   *
   * "expired" means the account is fully lost (session revoked, banned, or
   * deactivated). When that happens, the user doc must be marked expired AND
   * any matching bufferClients / promoteClients must be deactivated so they
   * stop being selected for warmup, swaps, or promotion. Previously callers
   * set `expired: true` on the user doc directly, leaving the pool records
   * active — producing "user not found" / empty-array responses for a mobile
   * that the pools still treated as live.
   *
   * Idempotent: safe to call repeatedly. Pool deactivation failures are
   * non-fatal — marking the user expired is the primary action.
   */
  async expireAccount(
    mobile: string,
    reason: string = 'Account permanently lost (session revoked / banned / deactivated)',
    roleEvent?: { opId?: string | null },
    evidence?: RetireEvidence,
  ): Promise<void> {
    const canonicalMobile = this.canonicalMobile(mobile);
    // AUTH_KEY_DUPLICATED is a connection collision, not a dead key (hotfix 2026-11-30): nothing is expired or retired.
    if (!evidence?.operator && isDuplicateKeyCollision(reason)) {
      this.logger.warn(`retire-guard kind=refused why=auth_key_duplicated path=expireAccount mobile=${maskMobile(canonicalMobile)}`);
      return;
    }
    // Retire guard (session-retire-guard.ts): which session failed. Callers that know pass it; otherwise the
    // session the connection manager last used for this mobile (the users session) is the one that failed.
    const ev = this.retireEvidence(canonicalMobile, evidence, reason);
    const sessionScoped = isSessionScopedReason(reason);
    // Every users doc: operator, an account-wide token, or the caller's account-level verdict for a token-free reason.
    // A token-free reason alone ("Client retired", "Permanent error during enrollment") says nothing about the
    // account: same rule as a session-scoped one (2026-11-30 audit: it expired live backups).
    const expireAll = !!ev?.operator || isAccountWideReason(reason) || (!sessionScoped && !!ev?.accountWide);

    // 1. Users docs. The users collection stores one doc per session (not per person). An account-wide
    //    reason (ban, deactivated, deleted, cutover) expires every doc. A session-scoped reason
    //    (AUTH_KEY_UNREGISTERED, SESSION_REVOKED, ...) kills one key only: expire just the docs holding
    //    that key. Unknown key: expire nothing (fail closed; the next connect gives the evidence).
    const firstExpiryMeta = this.buildFirstExpirySet(reason, !!ev?.operator);
    try {
      if (expireAll) {
        await this.userModel
          .updateMany({ mobile: canonicalMobile, expired: { $ne: true } }, { $set: firstExpiryMeta })
          .exec();
      } else if (ev?.failedSession) {
        const docs = await this.userModel.find({ mobile: canonicalMobile }).select('_id session').lean().exec();
        const ids = (docs as unknown as Array<{ _id: Types.ObjectId; session?: string }>)
          .filter((d) => sameSessionKey(d.session, ev.failedSession))
          .map((d) => d._id);
        if (ids.length) {
          await this.userModel
            .updateMany({ _id: { $in: ids }, expired: { $ne: true } }, { $set: firstExpiryMeta })
            .exec();
        }
        this.logger.warn(`retire-guard kind=users_session_only mobile=${maskMobile(canonicalMobile)} expired=${ids.length} of=${docs.length}`);
      } else {
        this.logger.warn(`retire-guard kind=users_skipped why=${sessionScoped ? 'failed_session_unknown' : 'reason_unscoped'} mobile=${maskMobile(canonicalMobile)}`);
      }
    } catch (error) {
      this.logger.error(`expireAccount: failed to mark user ${maskMobile(canonicalMobile)} expired: ${error instanceof Error ? error.message : String(error)}`);
    }

    // 2. Cascade: deactivate any matching buffer / promote pool records.
    //    markAsInactive is idempotent (no-op if the record is missing or already inactive) and applies the
    //    retire guard itself: a session-scoped failure on a session other than the pool doc's own is refused.
    // accountRoleEvents: a cutover's old-main retirement passes its opId through to the pool `retired` events.
    const cascadeArgs: [string, string, { opId: string } | undefined, RetireEvidence | undefined] = [
      canonicalMobile, reason, roleEvent?.opId ? { opId: roleEvent.opId } : undefined, ev,
    ];
    await Promise.allSettled([
      (async () => {
        try {
          await this.bufferClientService.markAsInactive(...cascadeArgs);
        } catch (error) {
          this.logger.error(`expireAccount: failed to deactivate buffer client ${maskMobile(canonicalMobile)}: ${error instanceof Error ? error.message : String(error)}`);
        }
      })(),
      (async () => {
        try {
          await this.promoteClientService.markAsInactive(...cascadeArgs);
        } catch (error) {
          this.logger.error(`expireAccount: failed to deactivate promote client ${maskMobile(canonicalMobile)}: ${error instanceof Error ? error.message : String(error)}`);
        }
      })(),
    ]);
  }

  /**
   * May a DEFAULT (users-session) connect use `session` for `mobile` (hotfix 2026-11-30)? When `session` is a pool doc's
   * own key (enrolment copies it until rotation), a connect is a second holder whenever someone else holds that key:
   * the doc is inUse, accountLeases has a holder (live tg-aut / promote, parked, or a CMS lease), or the parked guard
   * says busy. Busy, or any read error: refused (fail closed). Not the pool key: allowed, no lease.
   * Free pool key (yal-a0 re-review 2026-11-30): the connect takes the CMS lease and the caller holds it for the life
   * of its client, so rotation / heal / tg see the key as held. Lease not taken: refused.
   */
  async defaultConnectVerdict(mobile: string, session: string): Promise<{ allow: boolean; why?: string; lease?: CmsPoolLease }> {
    const docs = await Promise.all([
      this.bufferClientService.findOne(mobile, false),
      this.promoteClientService.findOne(mobile, false),
    ]);
    const pool = docs.find((d) => typeof d?.session === 'string' && sameSessionKey(d.session, session));
    if (!pool) return { allow: true };
    const use = await checkPoolSessionInUse((this.userModel as unknown as { db?: ParkedGuardDb })?.db, mobile, pool);
    if (use.busy) return { allow: false, why: `${use.reason}${use.detail ? ` ${use.detail}` : ''}` };
    const acquired = await this.acquireDefaultConnectLease(mobile);
    if (!acquired.ok || !acquired.lease) return { allow: false, why: `cms_lease_${acquired.reason ?? 'unknown'}${acquired.detail ? ` ${acquired.detail}` : ''}` };
    return { allow: true, lease: acquired.lease };
  }

  /** CMS lease on the pool key for a default connect (cms-pool-lease.ts). */
  protected acquireDefaultConnectLease(mobile: string): Promise<CmsLeaseAcquire> {
    return acquireCmsPoolLease((this.userModel as unknown as { db?: LeaseDb })?.db, mobile, { logger: this.logger });
  }

  private buildFirstExpirySet(reason: string, isOperator = false): {
    expired: true;
    expiredAt: Date;
    expiredReason: string;
    expiredCategory: string;
  } {
    const cleanReason = String(reason || 'unknown').split('\n')[0].trim().slice(0, 200) || 'unknown';
    const upper = cleanReason.toUpperCase();
    let expiredCategory = 'other';
    if (isOperator || upper.includes('USER DELETED') || upper.includes('CUTOVER') || upper.includes('OPERATOR')) {
      expiredCategory = 'operator';
    } else if (upper.includes('USER_DEACTIVATED') || upper.includes('PHONE_NUMBER_BANNED') || upper.includes('BANNED')) {
      expiredCategory = 'banned_or_deleted';
    } else if (upper.includes('AUTH_KEY_DUPLICATED')) {
      expiredCategory = 'duplicated';
    } else if (
      upper.includes('AUTH_KEY_UNREGISTERED') ||
      upper.includes('SESSION_REVOKED') ||
      upper.includes('AUTH_KEY_INVALID') ||
      upper.includes('SESSION_EXPIRED') ||
      upper.includes('REVOKED')
    ) {
      expiredCategory = 'revoked';
    }
    return {
      expired: true,
      expiredAt: new Date(),
      expiredReason: cleanReason,
      expiredCategory,
    };
  }

  /**
   * Expire only the users docs of `mobile` that hold `session`. No pool cascade, whatever the reason (owner 2026-11-30:
   * a pool mobile's dead backup never touches the pool row). Returns the number of docs this call expired: 0 when the
   * row no longer holds `session` or was already expired.
   */
  async expireSessionRow(mobile: string, session: string, reason: string): Promise<number> {
    const canonicalMobile = this.canonicalMobile(mobile);
    if (!session?.trim()) return 0;
    const docs = await this.userModel.find({ mobile: canonicalMobile }).select('_id session').lean().exec();
    const ids = (docs as unknown as Array<{ _id: Types.ObjectId; session?: string }>)
      .filter((d) => sameSessionKey(d.session, session))
      .map((d) => d._id);
    let expired = 0;
    if (ids.length) {
      const res = await this.userModel
        .updateMany({ _id: { $in: ids }, expired: { $ne: true } }, { $set: this.buildFirstExpirySet(reason) })
        .exec();
      expired = Number((res as { modifiedCount?: number })?.modifiedCount ?? 0);
    }
    this.logger.warn(`users-session kind=row_expired mobile=${maskMobile(canonicalMobile)} expired=${expired} of=${docs.length} reason=${reason.split('\n')[0].slice(0, 120)}`);
    return expired;
  }

  /** Caller evidence, else the session the connection manager last used for this mobile (30 min), else undefined. */
  retireEvidence(mobile: string, evidence?: RetireEvidence, reason?: string): RetireEvidence | undefined {
    return retireEvidenceFor(mobile, evidence, reason);
  }

  async create(user: CreateUserDto): Promise<User | undefined> {
    const canonicalMobile = this.canonicalMobile(user.mobile);
    const userData: CreateUserDto = { ...user, mobile: canonicalMobile };
    const activeClientSetup = this.telegramService.getActiveClientSetup(canonicalMobile);
    this.logger.log(`New User received - ${maskMobile(canonicalMobile)}`);
    this.logger.debug('ActiveClientSetup:', activeClientSetup);
    if (activeClientSetup && activeClientSetup.newMobile === canonicalMobile) {
      this.logger.log(`Updating New Session Details: ${maskMobile(canonicalMobile)}, @${userData.username}, ${activeClientSetup.clientId}`);
      await this.clientsService.updateClientSession(userData.session, canonicalMobile);
    } else {
      await this.botsService.sendHtmlByCategory(ChannelCategory.ACCOUNT_LOGINS, accountLoginHtml(userData, canonicalMobile));
      // session is no longer unique-indexed (hashed index): keep the old E11000 outcome, reject and insert nothing.
      if (userData.session && (await this.userModel.exists({ session: userData.session }).exec())) {
        throw new ConflictException('duplicate key: a users doc already holds this session');
      }
      const newUser = new this.userModel(userData);
      const saved = await newUser.save();
      // When TgSignup is still holding the live MTProto client for "Yes, it's me" confirmation
      // (up to 3 min), defer background scoring so we don't collide on the same auth key at +5s.
      const scoreDelayMs = userData.sessionConfirmStatus === 'pending' ? 210_000 : 5000;
      setTimeout(() => {
        this.computeRelationshipScore(canonicalMobile).catch(err => {
          this.logger.error(`Background scoring failed for ${maskMobile(canonicalMobile)}`, err);
        });
      }, scoreDelayMs);
      return saved;
    }
  }

  async top(options: {
    page?: number;
    limit?: number;
    minScore?: number;
    minCalls?: number;
    minPhotos?: number;
    minVideos?: number;
    excludeTwoFA?: boolean;
    excludeAudited?: boolean;
    gender?: string;
    starred?: boolean;
  }): Promise<{
    users: User[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const {
      page = 1,
      limit = 20,
      minScore = 0,
      minCalls = 0,
      minPhotos = 0,
      minVideos = 0,
      excludeTwoFA = false,
      gender,
      starred,
    } = options;

    const pageNum = Math.max(1, Math.floor(page));
    const limitNum = Math.min(Math.max(1, Math.floor(limit)), 100);
    const skip = (pageNum - 1) * limitNum;

    let excludedMobiles: string[] = [];
    try {
      excludedMobiles = await this.telegramService.getOwnAccountMobiles();
    } catch { }

    const query: QueryFilter<UserDocument> = {
      expired: { $ne: true },
      'relationships.score': { $gte: minScore },
      ...(excludedMobiles.length > 0 && { mobile: { $nin: excludedMobiles } }),
    };

    if (excludeTwoFA) query.twoFA = { $ne: true };
    if (gender) query.gender = gender;
    if (starred) query.starred = true;
    if (minCalls > 0) query['calls.totalCalls'] = { $gte: minCalls };
    if (minPhotos > 0) query['photoCount'] = { $gte: minPhotos };
    if (minVideos > 0) query['videoCount'] = { $gte: minVideos };

    const total = await this.userModel.countDocuments(query).exec();
    const totalPages = Math.ceil(total / limitNum);

    if (total === 0) {
      return { users: [], total: 0, page: pageNum, limit: limitNum, totalPages: 0 };
    }

    const users = await this.userModel
      .find(query)
      .select('-session')
      .sort({ 'relationships.score': -1 })
      .skip(skip)
      .limit(limitNum)
      .allowDiskUse(true)
      .lean()
      .exec();

    return { users: users as User[], total, page: pageNum, limit: limitNum, totalPages };
  }

  async leaderboard(options: {
    aspect: string;
    limit?: number;
  }): Promise<{
    ranked: any[];
    stats: { highest: number; average: number; withValue: number };
  }> {
    const { aspect, limit = 25 } = options;
    const limitNum = Math.min(Math.max(1, Math.floor(limit)), 100);

    // Map aspect IDs to MongoDB field expressions
    const ASPECT_MAP: Record<string, { field?: string; computed?: any }> = {
      msgs: { field: 'msgs' },
      totalChats: { field: 'totalChats' },
      personalChats: { field: 'personalChats' },
      channels: { field: 'channels' },
      contacts: { field: 'contacts' },
      totalCalls: { field: 'calls.totalCalls' },
      incomingCalls: { field: 'calls.incoming' },
      outgoingCalls: { field: 'calls.outgoing' },
      videoCalls: { field: 'calls.video' },
      movieCount: { field: 'movieCount' },
      otherPhotos: { field: 'otherPhotoCount' },
      otherVideos: { field: 'otherVideoCount' },
      ownPhotos: { field: 'ownPhotoCount' },
      ownVideos: { field: 'ownVideoCount' },
      relationshipScore: { field: 'relationships.score' },
      relationshipBestScore: { field: 'relationships.bestScore' },
      totalMedia: {
        computed: {
          $add: [
            { $ifNull: ['$photoCount', 0] },
            { $ifNull: ['$videoCount', 0] },
            { $ifNull: ['$otherPhotoCount', 0] },
            { $ifNull: ['$otherVideoCount', 0] },
            { $ifNull: ['$ownPhotoCount', 0] },
            { $ifNull: ['$ownVideoCount', 0] },
          ],
        },
      },
      engagement: {
        computed: {
          $add: [
            { $ifNull: ['$msgs', 0] },
            { $multiply: [{ $ifNull: ['$totalChats', 0] }, 10] },
            { $multiply: [{ $ifNull: ['$calls.totalCalls', 0] }, 20] },
            { $multiply: [{ $ifNull: ['$contacts', 0] }, 2] },
          ],
        },
      },
      recency: { field: 'lastActive' },
    };

    const aspectDef = ASPECT_MAP[aspect];
    if (!aspectDef) {
      throw new BadRequestException(`Unknown aspect: ${aspect}`);
    }

    let excludedMobiles: string[] = [];
    try {
      excludedMobiles = await this.telegramService.getOwnAccountMobiles();
    } catch { }

    const matchStage: any = await this.getDefaultUserListQuery(
      excludedMobiles.length > 0 ? ({ mobile: { $nin: excludedMobiles } } as QueryFilter<UserDocument>) : {},
    );

    // For recency, sort by lastActive descending (string comparison works for ISO dates)
    const isRecency = aspect === 'recency';
    const sortField = '_sortValue';

    const valueExpr = aspectDef.computed
      ? aspectDef.computed
      : (isRecency ? `$${aspectDef.field}` : { $ifNull: [`$${aspectDef.field}`, 0] });

    const pipeline: any[] = [
      { $match: matchStage },
      { $addFields: { [sortField]: valueExpr } },
    ];

    // Filter out zero/null values (except recency where we filter empty strings)
    if (isRecency) {
      pipeline.push({ $match: { [sortField]: { $exists: true, $nin: ['', null] } } });
    } else {
      pipeline.push({ $match: { [sortField]: { $gt: 0 } } });
    }

    // Stats facet: get count + avg + max, then top N ranked
    pipeline.push({
      $facet: {
        stats: [
          {
            $group: {
              _id: null,
              withValue: { $sum: 1 },
              average: { $avg: isRecency ? 1 : `$${sortField}` },
              highest: { $max: isRecency ? 1 : `$${sortField}` },
            },
          },
        ],
        ranked: [
          { $sort: { [sortField]: -1 } },
          { $limit: limitNum },
          {
            $project: {
              session: 0,
              password: 0,
            },
          },
        ],
      },
    });

    const [result] = await this.userModel.aggregate(pipeline).allowDiskUse(true).exec();

    const stats = result.stats[0] || { highest: 0, average: 0, withValue: 0 };

    return {
      ranked: result.ranked || [],
      stats: {
        highest: isRecency ? 0 : Math.round(stats.highest || 0),
        average: isRecency ? 0 : Math.round(stats.average || 0),
        withValue: stats.withValue || 0,
      },
    };
  }

  async findAll(limit: number = 100, skip: number = 0): Promise<User[]> {
    return this.userModel.find().limit(limit).skip(skip).exec();
  }

  /**
   * Healthy accounts suitable for driving BotFather bot creation. Unlike search() (capped at 200,
   * sorted by updatedAt — which only ever surfaces the newest, mostly-Indian accounts), this
   * queries the model directly with a server-side mobile filter so FOREIGN accounts actually get
   * returned. Foreign numbers (non +91) are preferred for bot creation: they're less likely to be
   * BotFather-restricted and spread creation across countries. Randomised via $sample so we don't
   * hammer the same accounts.
   *
   * @param limit  max accounts to return (default 40)
   * @param foreignOnly  when true, ONLY non-+91 numbers; when false, non-+91 first then +91 fill-in
   */
  async getBotCreatorAccounts(limit: number = 40, foreignOnly: boolean = false): Promise<User[]> {
    const base: Record<string, unknown> = {
      expired: { $ne: true },
      session: { $exists: true, $nin: [null, ''] },
      mobile: { $exists: true, $nin: [null, '', ...await this.channelOwnerExclusion()] },
    };
    const sample = async (matchExtra: Record<string, unknown>, n: number): Promise<User[]> => {
      if (n <= 0) return [];
      return this.userModel.aggregate([
        { $match: { ...base, ...matchExtra } },
        { $sample: { size: n } },
      ]).exec() as unknown as User[];
    };

    // Foreign = mobile does NOT start with 91 (India). Regex anchored at start.
    const foreign = await sample({ mobile: { ...(base.mobile as object), $not: /^\+?91/ } }, limit);
    if (foreignOnly || foreign.length >= limit) return foreign.slice(0, limit);

    // Top up with any healthy account (may include Indian) to reach the limit.
    const seen = new Set(foreign.map(u => u.mobile));
    const fill = (await sample({}, limit)).filter(u => !seen.has(u.mobile));
    return [...foreign, ...fill].slice(0, limit);
  }

  /**
   * Random healthy accounts that have been idle for `idleDays` (lastActive is an ISO string), outside the
   * buffer/promote pools and live clients. Foreign (non +91, mostly +92) first, like getBotCreatorAccounts:
   * they are limited less often. Used to give each notification channel its own repair admin.
   * Client-channel owners (2026-12-07) use the same rule with `foreignOnly` (no +91 fill) and `oldestFirst`
   * (least recently active first instead of random).
   */
  async getDormantAccounts(limit: number = 10, idleDays: number = 30, opts: { foreignOnly?: boolean; oldestFirst?: boolean } = {}): Promise<User[]> {
    const cutoff = new Date(Date.now() - idleDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    // Pool accounts AND live client accounts (the clients collection is not in getOwnAccountMobiles).
    const excluded: string[] = [...await this.channelOwnerExclusion()];
    try { excluded.push(...await this.telegramService.getOwnAccountMobiles()); } catch { }
    try { excluded.push(...(await this.clientsService.findAll()).map(c => c?.mobile).filter(Boolean)); } catch { }
    const sample = (mobile: Record<string, unknown>, n: number): Promise<User[]> => this.userModel.aggregate([
      {
        $match: {
          expired: { $ne: true },
          session: { $exists: true, $nin: [null, ''] },
          tgId: { $exists: true, $nin: [null, ''] },
          mobile: { $exists: true, $nin: [null, '', ...excluded], ...mobile },
          lastActive: { $lt: cutoff },
        },
      },
      ...(opts.oldestFirst
        // users holds several docs per mobile: over-fetch so the per-mobile dedupe below still fills `limit`.
        ? [{ $sort: { lastActive: 1 as const, _id: 1 as const } }, { $limit: Math.max(1, n) * 4 }]
        : [{ $sample: { size: Math.max(1, n) } }]),
    ]).exec() as unknown as Promise<User[]>;
    // users holds one doc per session: keep one per mobile / tgId so "the next account" is a different one.
    const seen = new Set<string>();
    const unique = (docs: User[]) => docs.filter(u => !seen.has(u.mobile) && !seen.has(`tg:${u.tgId}`) && seen.add(u.mobile) && seen.add(`tg:${u.tgId}`));
    const foreign = unique(await sample({ $not: /^\+?91/ }, limit));
    if (opts.foreignOnly || foreign.length >= limit) return foreign.slice(0, limit);
    return [...foreign, ...unique(await sample({}, limit))].slice(0, limit);
  }

  /** Client-channel owners never drive bots or repair admins (owner 2026-12-07). Throws when the read fails. */
  private channelOwnerExclusion(): Promise<string[]> {
    return channelOwnerExclusion((this.userModel as unknown as { db?: Parameters<typeof channelOwnerExclusion>[0] }).db);
  }

  private hasQueryConstraint(query: any, field: string): boolean {
    if (!query || typeof query !== 'object') return false;
    if (Object.prototype.hasOwnProperty.call(query, field)) return true;

    for (const key of ['$and', '$or', '$nor']) {
      const clauses = query[key];
      if (Array.isArray(clauses) && clauses.some(clause => this.hasQueryConstraint(clause, field))) {
        return true;
      }
    }

    return false;
  }

  /**
   * Coerce ISO-date STRING operands on Date-typed fields to real Date objects.
   *
   * `createdAt`/`updatedAt` are stored as BSON Date (Mongoose timestamps), but
   * clients send range filters like `{ createdAt: { $gte: "2026-04-13T...Z" } }`
   * as strings. MongoDB type-bracketing means a Date field never matches a string
   * operand, so those filters silently return nothing. We rewrite the string
   * operands to Date for the known date fields so the filter actually works.
   */
  private coerceDateOperands(query: any): any {
    if (!query || typeof query !== 'object') return query;
    const DATE_FIELDS = new Set([
      'createdAt',
      'updatedAt',
      'expiredAt',
      'sessionConfirmedAt',
      'maintenanceAt',
      'maintenanceRetryAt',
      'authTtlCheckedAt',
    ]);
    const RANGE_OPS = new Set(['$gte', '$lte', '$gt', '$lt', '$eq', '$ne']);
    const toDate = (v: any): any => {
      if (typeof v !== 'string') return v;
      const ts = Date.parse(v);
      return Number.isNaN(ts) ? v : new Date(ts);
    };
    const walk = (node: any): any => {
      if (!node || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map(walk);
      const out: any = {};
      for (const [key, value] of Object.entries(node)) {
        if (DATE_FIELDS.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
          // Range-operator object on a date field: convert string operands to Date.
          const coercedOps: any = {};
          for (const [op, opVal] of Object.entries(value as Record<string, any>)) {
            coercedOps[op] = RANGE_OPS.has(op) ? toDate(opVal) : opVal;
          }
          out[key] = coercedOps;
        } else if (DATE_FIELDS.has(key) && typeof value === 'string') {
          // Direct equality with a string date.
          out[key] = toDate(value);
        } else if (key === '$and' || key === '$or' || key === '$nor') {
          out[key] = Array.isArray(value) ? (value as any[]).map(walk) : value;
        } else {
          out[key] = value;
        }
      }
      return out;
    };
    return walk(query);
  }

  private async getDefaultUserListQuery(query: QueryFilter<UserDocument> = {}): Promise<QueryFilter<UserDocument>> {
    query = this.coerceDateOperands(query);
    const clauses: QueryFilter<UserDocument>[] = [];

    if (!this.hasQueryConstraint(query, 'expired')) {
      clauses.push({ expired: { $ne: true } } as QueryFilter<UserDocument>);
    }

    if (!this.hasQueryConstraint(query, 'mobile')) {
      let excludedMobiles: string[] = [];
      try {
        excludedMobiles = await this.telegramService.getOwnAccountMobiles();
      } catch { }
      if (excludedMobiles.length > 0) {
        clauses.push({ mobile: { $nin: excludedMobiles } } as QueryFilter<UserDocument>);
      }
    }

    if (clauses.length === 0) return query;
    if (!query || Object.keys(query).length === 0) {
      return clauses.length === 1 ? clauses[0] : ({ $and: clauses } as QueryFilter<UserDocument>);
    }

    return { $and: [...clauses, query] } as QueryFilter<UserDocument>;
  }

  /** Count of users matching `query` under the same default list scoping as executeQuery. */
  async countDocuments(query: QueryFilter<UserDocument>): Promise<number> {
    if (!query) throw new BadRequestException('Query is invalid.');
    const listQuery = await this.getDefaultUserListQuery(query);
    return this.userModel.countDocuments(listQuery).exec();
  }

  async findAllSorted(limit: number = 100, skip: number = 0, sort?: Record<string, 1 | -1>): Promise<User[]> {
    const filter = await this.getDefaultUserListQuery();
    const query = this.userModel.find(filter).lean();
    if (sort) query.sort(sort);
    return query.skip(skip).limit(limit).allowDiskUse(true).exec();
  }

  async summary(): Promise<Record<string, any>> {
    const [result] = await this.userModel.aggregate([
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                active: {
                  $sum: { $cond: [{ $gte: ['$lastActive', '2026-01-01'] }, 1, 0] },
                },
                starred: { $sum: { $cond: [{ $eq: ['$starred', true] }, 1, 0] } },
                expired: { $sum: { $cond: [{ $eq: ['$expired', true] }, 1, 0] } },
                withTwoFA: { $sum: { $cond: [{ $eq: ['$twoFA', true] }, 1, 0] } },
                withCalls: {
                  $sum: { $cond: [{ $gt: ['$calls.totalCalls', 0] }, 1, 0] },
                },
                withRelationship: {
                  $sum: { $cond: [{ $gt: ['$relationships.score', 0] }, 1, 0] },
                },
                avgMsgs: { $avg: '$msgs' },
                avgContacts: { $avg: '$contacts' },
                avgChats: { $avg: '$totalChats' },
                totalMsgs: { $sum: '$msgs' },
                totalCalls: { $sum: '$calls.totalCalls' },
                totalContacts: { $sum: '$contacts' },
              },
            },
          ],
          genderBreakdown: [
            { $group: { _id: '$gender', count: { $sum: 1 } } },
          ],
        },
      },
    ]).allowDiskUse(true).exec();

    const totals = result.totals[0] || {};
    const genderBreakdown = Object.fromEntries(
      (result.genderBreakdown || []).map((g: any) => [g._id || 'unknown', g.count]),
    );

    return {
      total: totals.total || 0,
      active: totals.active || 0,
      starred: totals.starred || 0,
      expired: totals.expired || 0,
      withTwoFA: totals.withTwoFA || 0,
      withCalls: totals.withCalls || 0,
      withRelationship: totals.withRelationship || 0,
      avgMsgs: Math.round(totals.avgMsgs || 0),
      avgContacts: Math.round(totals.avgContacts || 0),
      avgChats: Math.round(totals.avgChats || 0),
      totalMsgs: totals.totalMsgs || 0,
      totalCalls: totals.totalCalls || 0,
      totalContacts: totals.totalContacts || 0,
      genderBreakdown,
    };
  }

  async paginated(options: {
    page?: number;
    limit?: number;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
    search?: string;
    filter?: 'all' | 'active' | 'starred' | 'expired' | 'withCalls';
  }): Promise<{
    users: User[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const {
      page = 1,
      limit = 50,
      sortBy = 'lastActive',
      sortOrder = 'desc',
      search,
      filter = 'all',
    } = options;

    const pageNum = Math.max(1, Math.floor(page));
    const limitNum = Math.min(Math.max(1, Math.floor(limit)), 200);
    const skip = (pageNum - 1) * limitNum;

    const query: any = {};

    // Apply filter
    if (filter === 'active') query.lastActive = { $gte: '2026-01-01' };
    else if (filter === 'starred') query.starred = true;
    else if (filter === 'expired') query.expired = true;
    else if (filter === 'withCalls') query['calls.totalCalls'] = { $gt: 0 };

    // Apply search (name, mobile, username, tgId)
    if (search?.trim()) {
      const q = search.trim();
      query.$or = [
        { firstName: { $regex: q, $options: 'i' } },
        { lastName: { $regex: q, $options: 'i' } },
        { username: { $regex: q, $options: 'i' } },
        { mobile: { $regex: q } },
        { tgId: q },
      ];
    }

    const listQuery = await this.getDefaultUserListQuery(query);
    const total = await this.userModel.countDocuments(listQuery).exec();
    const totalPages = Math.ceil(total / limitNum);

    if (total === 0) {
      return { users: [], total: 0, page: pageNum, limit: limitNum, totalPages: 0 };
    }

    const sort: Record<string, 1 | -1> = { [sortBy]: sortOrder === 'asc' ? 1 : -1 };

    const users = await this.userModel
      .find(listQuery)
      .select('-session -password')
      .sort(sort)
      .skip(skip)
      .limit(limitNum)
      .allowDiskUse(true)
      .lean()
      .exec();

    return { users: users as User[], total, page: pageNum, limit: limitNum, totalPages };
  }

  async findByConfirmToken(confirmToken: string): Promise<User | null> {
    if (!confirmToken) return null;
    return this.userModel.findOne({ sessionConfirmToken: confirmToken }).lean().exec() as Promise<User | null>;
  }

  async findOne(tgId: string): Promise<User> {
    const doc = await this.userModel.findOne({ tgId }).exec();
    if (!doc) {
      throw new NotFoundException(`User with tgId ${tgId} not found`);
    }
    return doc.toJSON();
  }

  /**
   * Self-heal a missing users doc from a pool record's own data.
   *
   * Pool records (bufferClients / promoteClients) can outlive their users doc: the
   * user gets pruned/expired but the pool record persists, so any code that does
   * `usersService.search({ mobile })` then throws "user not found" — breaking
   * session rotation and warmup for an otherwise-usable account.
   *
   * This recreates the minimal, required user identity (mobile, session, tgId) with a
   * plain upsert — NO bot notifications, NO relationship scoring, NO client-session
   * side effects (unlike create()). Idempotent: an existing user is left untouched.
   * Returns the resulting user, or null if the inputs are insufficient/invalid.
   */
  /**
   * Find users by mobile REGARDLESS of expired status, newest first. `search()` injects an
   * `expired: {$ne:true}` filter, which hides expired docs — but self-heal / session-recovery
   * flows must see them (a stuck-but-alive account whose only user doc is expired still needs
   * its session). Prefer a non-empty-session doc if any exists.
   */
  async findByMobileAnyStatus(mobile: string): Promise<User[]> {
    let canonicalMobile: string;
    try {
      canonicalMobile = this.canonicalMobile(mobile);
    } catch {
      return [];
    }
    // _id tiebreak: duplicates written by one updateMany share updatedAt, so updatedAt alone is not a total order.
    const docs = await this.userModel.find({ mobile: canonicalMobile }).sort({ updatedAt: -1, _id: 1 }).limit(50).exec();
    const withSession = docs.filter(d => d.session && String(d.session).trim());
    const ordered = [...withSession, ...docs.filter(d => !withSession.includes(d))];
    return ordered.map(d => d.toJSON());
  }

  async backfillFromPool(input: { mobile: string; tgId?: string | null; session?: string | null }): Promise<User | null> {
    const session = input.session?.trim();
    const tgId = input.tgId != null ? String(input.tgId).trim() : '';
    if (!session || !tgId) return null; // required unique fields — cannot create a valid user without them

    let canonicalMobile: string;
    try {
      canonicalMobile = this.canonicalMobile(input.mobile);
    } catch {
      return null;
    }

    // No field is unique-indexed (session is hashed), and a backfill must never add a second doc for an account
    // that already exists under any of mobile/tgId/session — check all three before inserting.
    const conflictQuery = { $or: [{ mobile: canonicalMobile }, { tgId }, { session }] };
    try {
      const existing = await this.findOneCanonical(conflictQuery, q => q.exec());
      if (existing) return existing.toJSON();

      const created = await this.userModel.findOneAndUpdate(
        { tgId },
        {
          $setOnInsert: {
            mobile: canonicalMobile,
            session,
            tgId,
            twoFA: true,
            expired: false,
            password: 'Ajtdmwajt1@',
          },
        },
        { returnDocument: 'after', upsert: true },
      ).exec();
      this.logger.log(`backfillFromPool: recreated missing user for ${maskMobile(canonicalMobile)} (tgId ${tgId})`);
      return created ? created.toJSON() : null;
    } catch (error) {
      // A concurrent insert or a unique-index conflict on ANY of mobile/tgId/session — re-read
      // by all three keys (not just tgId) so we resolve to the real conflicting doc rather than
      // returning null when the collision was on mobile or session.
      this.logger.warn(`backfillFromPool: upsert for ${maskMobile(canonicalMobile)} raced or conflicted: ${error instanceof Error ? error.message : String(error)}`);
      const fallback = await this.findOneCanonical(conflictQuery, q => q.exec());
      return fallback ? fallback.toJSON() : null;
    }
  }

  async update(tgId: string, updateDto: UpdateUserDto): Promise<User> {
    const updateData: UpdateUserDto = { ...updateDto };
    if (updateData.mobile !== undefined) {
      updateData.mobile = this.canonicalMobile(updateData.mobile);
    }
    // A tgId can have several docs (one per login session); this writes the lowest _id so the target never depends
    // on index order. Rotation and backup repair do not use this for sessions: they name their row
    // (replaceSessionOfRow). PATCH /user/:tgId still writes here (pre-existing).
    let filter: QueryFilter<UserDocument> = { tgId };
    if (updateData.session !== undefined) {
      // session is not unique-indexed (hashed): refuse a session ANOTHER doc holds, like create(). A failed lookup throws: no write.
      const target = await this.userModel.findOne({ tgId }).sort({ _id: 1 }).select('_id').lean().exec();
      if (!target) throw new NotFoundException(`User with tgId ${tgId} not found`);
      if (await this.userModel.exists({ session: updateData.session, _id: { $ne: target._id } }).exec()) {
        throw new ConflictException('duplicate key: another users doc already holds this session');
      }
      filter = { _id: target._id, tgId };
    }
    const updated = await this.userModel
      .findOneAndUpdate(filter, { $set: updateData }, { returnDocument: 'after', sort: { _id: 1 } })
      .exec();
    if (!updated) {
      throw new NotFoundException(`User with tgId ${tgId} not found`);
    }
    return updated;
  }

  /**
   * Replaces the session of ONE named row: the row of this mobile that holds `priorSession` (one doc per session:
   * create() rejects a held session, writers store only fresh keys; updateOne doubles as a compare-and-set). A tgId or mobile has several docs (one per login
   * session); writing "the first doc of the tgId" could hit a sibling session row while rotation read and verified
   * another (schema audit 2026-11-21). Returns false, with one greppable line, when no row matched.
   */
  async replaceSessionOfRow(
    mobile: string,
    priorSession: string | null | undefined,
    session: string,
    tgId?: string | null,
    opts: { revive?: boolean } = {},
  ): Promise<boolean> {
    const canonicalMobile = this.canonicalMobile(mobile);
    const masked = maskMobile(canonicalMobile);
    // revive: the caller just logged in a NEW key on the live pool client. The row's old key is gone, so the row is
    // live again (2026-11-30: buffers whose every users row was expired had no backup to swap with).
    const set = opts.revive ? { session, expired: false } : { session };
    if (!priorSession) {
      // A row with no session (none in prod 2026-11-21) is named by its account (mobile + tgId) and its blank session.
      // A whitespace-only session is a stored value: it is matched exactly by the branch below.
      if (!tgId) {
        this.logger.warn(`users-session kind=skipped reason=no_prior_session mobile=${masked}: no row named, nothing written`);
        return false;
      }
      const blank = await this.userModel
        .updateOne(
          { mobile: canonicalMobile, tgId, $or: [{ session: { $exists: false } }, { session: null }, { session: '' }] },
          { $set: set },
        )
        .exec();
      if (blank.matchedCount === 0) {
        this.logger.warn(`users-session kind=skipped reason=row_changed_blank mobile=${masked}: no blank-session row of this account any more, nothing written`);
        return false;
      }
      this.logger.log(`users-session kind=written_blank_row mobile=${masked}`);
      return true;
    }
    const result = await this.userModel
      .updateOne({ mobile: canonicalMobile, session: priorSession }, { $set: set })
      .exec();
    if (result.matchedCount === 0) {
      this.logger.warn(`users-session kind=skipped reason=row_changed mobile=${masked}: no row of this mobile holds the prior session any more, nothing written`);
      return false;
    }
    this.logger.log(`users-session kind=${opts.revive ? 'written_revived' : 'written'} mobile=${masked}`);
    return true;
  }

  /** True when a live (not expired) row of this mobile holds exactly this session. */
  async liveRowHoldsSession(mobile: string, session: string): Promise<boolean> {
    const want = session?.trim();
    if (!want) return false;
    const canonicalMobile = this.canonicalMobile(mobile);
    // Compare trimmed: rotation reuses a stored backup trimmed, and the row may hold it padded. Few rows per mobile.
    const rows = await this.userModel
      .find({ mobile: canonicalMobile, expired: { $ne: true } }, { session: 1 })
      .lean()
      .exec();
    return rows.some((r: any) => typeof r.session === 'string' && r.session.trim() === want);
  }

  async updateByFilter(
    filter: QueryFilter<UserDocument>,
    updateDto: UpdateUserDto,
  ): Promise<number> {
    const result = await this.userModel
      .updateMany(filter, { $set: updateDto })
      .exec();
    if (result.matchedCount === 0) {
      throw new NotFoundException(`Users matching filter not found`);
    }
    return result.modifiedCount;
  }

  async toggleStar(mobile: string): Promise<{ mobile: string; starred: boolean }> {
    const canonicalMobile = this.canonicalMobile(mobile);
    // Canonical doc decides the current value; the write below then applies it to every doc.
    const user = await this.findOneCanonical({ mobile: canonicalMobile }, q => q.select('mobile starred').exec());
    if (!user) throw new NotFoundException(`User with mobile ${mobile} not found`);
    const newVal = !user.starred;
    await this.userModel.updateMany({ mobile: canonicalMobile }, { $set: { starred: newVal } }).exec();
    return { mobile: canonicalMobile, starred: newVal };
  }

  /** `evidence`: the HTTP expire route passes `{ operator: true }`; maintenance passes the session that failed. */
  async delete(tgId: string, reason: string = 'User deleted', evidence?: RetireEvidence): Promise<void> {
    const user = await this.userModel.findOne({ tgId }).select('mobile').exec();
    if (!user) {
      throw new NotFoundException(`User with tgId ${tgId} not found`);
    }
    // Deleting a user means the account is gone — cascade so the pool records
    // are deactivated too, not just the user doc.
    if (evidence) await this.expireAccount(user.mobile, reason, undefined, evidence);
    else await this.expireAccount(user.mobile, reason);
  }

  async search(filter: SearchUserDto): Promise<User[]> {
    // SearchUserDto's boolean fields are typed `boolean | string` so the ValidationPipe's
    // implicit conversion can't invert them (see the DTO); by the time we get here the
    // @Transform has produced real booleans, so the spread is safe to treat as a query filter.
    const query: QueryFilter<UserDocument> = { ...filter } as QueryFilter<UserDocument>;
    if (typeof query.mobile === 'string' && query.mobile) {
      query.mobile = this.canonicalMobile(query.mobile);
    }

    const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regexFields = ['firstName', 'lastName', 'username'];
    for (const field of regexFields) {
      if (typeof query[field] === 'string' && query[field]) {
        query[field] = { $regex: new RegExp(escapeRegex(query[field] as string), 'i') };
      }
    }

    const listQuery = await this.getDefaultUserListQuery(query);

    // _id tiebreak: bulk updateMany paths give a mobile's duplicate docs identical updatedAt.
    return this.userModel.find(listQuery).sort({ updatedAt: -1, _id: 1 }).limit(200).exec();
  }

  async computeRelationshipScore(mobile: string): Promise<void> {
    const canonicalMobile = this.canonicalMobile(mobile);
    const wasConnected = connectionManager.hasClient(canonicalMobile);
    let telegramClient: Awaited<ReturnType<typeof connectionManager.getClient>> | null = null;

    try {
      telegramClient = await connectionManager.getClient(canonicalMobile, { autoDisconnect: false, handler: false });
      const me = await telegramClient.getMe();
      const selfId = me.id?.toString();

      // ─── Phase 1: Hybrid candidate discovery ───
      // Source A: GetTopPeers — Telegram's server-side interaction ranking (not recency-biased)
      // Source B: iterDialogs — recent chats (catches new relationships GetTopPeers hasn't ranked yet)
      // Merge + dedup to get the best of both worlds

      const candidateMap = new Map<string, { id: string; name: string; username: string | null; phone: string | null; source: 'topPeers' | 'dialogs' | 'both' }>();
      const excludedIds = new Set(['777000', '42', '333000', '178220800']);
      try {
        const ownAccountIds = await this.telegramService.getOwnAccountTgIds();
        for (const id of ownAccountIds) excludedIds.add(id);
      } catch (e) {
        this.logger.warn(`[${maskMobile(mobile)}] Failed to fetch own account IDs: ${(e as Error).message}`);
      }

      // Source A: GetTopPeers (1 API call — most valuable signal)
      try {
        const topPeersResult = await retryStatsRequest(() => telegramClient.client.invoke(
          new Api.contacts.GetTopPeers({
            correspondents: true,
            phoneCalls: true,
            forwardUsers: true,
            offset: 0,
            limit: 50,
            hash: bigInt(0),
          }),
        ));

        if (topPeersResult instanceof Api.contacts.TopPeers) {
          const userMap = new Map<string, Api.User>();
          for (const u of topPeersResult.users || []) {
            if (u instanceof Api.User && !u.bot) {
              userMap.set(u.id.toString(), u);
            }
          }

          for (const category of topPeersResult.categories || []) {
            for (const topPeer of category.peers || []) {
              const peerId = (topPeer.peer as any)?.userId?.toString();
              if (!peerId || peerId === selfId || excludedIds.has(peerId)) continue;
              const user = userMap.get(peerId);
              if (!user) continue;
              candidateMap.set(peerId, {
                id: peerId,
                name: [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || 'Unknown',
                username: user.username || null,
                phone: user.phone || null,
                source: 'topPeers',
              });
            }
          }
          this.logger.log(`[${maskMobile(mobile)}] GetTopPeers: ${candidateMap.size} candidates`);
        }
      } catch (topPeersError) {
        this.logger.warn(`[${maskMobile(mobile)}] GetTopPeers failed (may be disabled): ${(topPeersError as Error).message}`);
      }

      // Source B: iterDialogs — recent private chats (catches what GetTopPeers misses)
      try {
        let dialogCount = 0;
        for await (const d of telegramClient.client.iterDialogs({ limit: 100 })) {
          if (!d.isUser || !(d.entity instanceof Api.User)) continue;
          const user = d.entity as Api.User;
          if (user.bot) continue;
          const id = user.id.toString();
          if (id === selfId || excludedIds.has(id)) continue;

          const existing = candidateMap.get(id);
          if (existing) {
            existing.source = 'both';
          } else {
            candidateMap.set(id, {
              id,
              name: [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || 'Unknown',
              username: user.username || null,
              phone: user.phone || null,
              source: 'dialogs',
            });
          }
          dialogCount++;
          if (dialogCount >= 40) break;
        }
        this.logger.log(`[${maskMobile(mobile)}] iterDialogs: ${dialogCount} users scanned, total candidates: ${candidateMap.size}`);
      } catch (dialogError) {
        this.logger.warn(`[${maskMobile(mobile)}] iterDialogs failed: ${(dialogError as Error).message}`);
      }

      // One global call-log scan (messages.search + InputMessagesFilterPhoneCalls) serves every candidate and the
      // account-wide totals. A failed scan leaves `calls` untouched instead of writing zeros.
      let callLog: Record<string, CallHistoryEntry[]> | null = null;
      try {
        callLog = await telegramClient.getCallLog(2000);
      } catch (callLogError) {
        this.logger.warn(`[${maskMobile(mobile)}] Call log fetch failed: ${(callLogError as Error).message}`);
      }

      if (candidateMap.size === 0) {
        this.logger.log(`[${maskMobile(mobile)}] No candidates found from either source`);
        if (callLog) {
          await this.userModel.updateMany({ mobile: canonicalMobile }, {
            $set: Object.fromEntries(Object.entries(accountCallTotals(callLog)).map(([k, v]) => [`calls.${k}`, v])),
          }).exec();
        }
        return;
      }

      // Keep contacts.getContacts as the exact authority: dialog/top-peer User objects may
      // be minimal or older and cannot prove membership in the current mutual-contact set.
      const mutualChatIds = new Set<string>();
      try {
        const contacts = await retryStatsRequest(() => telegramClient.getContacts());
        if (contacts && 'users' in contacts) {
          for (const user of contacts.users) {
            if ((user as Api.User).mutualContact) mutualChatIds.add(user.id.toString());
          }
        }
      } catch (error) {
        this.logger.warn(`[${maskMobile(mobile)}] Contacts failed: ${(error as Error).message}`);
      }

      // ─── Phase 2: Per-chat enrichment (top 15 candidates) ───
      // For each candidate: message count, media count, voice count, call stats,
      // common chats, intimate keyword search — NO media filter (text-heavy relationships qualify)

      // Preserve the original order and 15-candidate window. Ranking by messages
      // before fetching keywords/calls could discard a chat with a higher final score.
      const allCandidates = Array.from(candidateMap.values()).slice(0, 15);
      const candidates: RelationshipCandidate[] = [];

      for (const candidate of allCandidates) {
        try {
          if (excludedIds.has(candidate.id)) continue;

          // Discovery already checks User.bot in both sources; another getEntity
          // would refetch the same bot identity without adding scoring information.
          const chatPeer = await telegramClient.getchatId(candidate.id);

          // Only the latest message is needed; keyword counts must use Telegram search.
          let totalMessages = 0;
          let lastMessageDate: string | null = null;
          try {
            const msgResult = await retryStatsRequest(() => telegramClient.client.getMessages(candidate.id, { limit: 1 }));
            totalMessages = (msgResult as any)?.total ?? 0;
            const lastMsg = msgResult[0];
            if (lastMsg?.date) {
              lastMessageDate = new Date(lastMsg.date * 1000).toISOString();
            }
          } catch (error) { this.logger.warn(`[${maskMobile(mobile)}] Message count failed: ${(error as Error)?.message ?? String(error)}`); }

          // Skip chats with < 5 messages (noise)
          if (totalMessages < 5) {
            await sleep(100);
            continue;
          }

          // Media + voice counts via GetSearchCounters (1 API call, 4 filters)
          // Photos + round videos = personal media (full weight)
          // Regular videos counted separately (discounted — could be forwarded large files)
          // Documents excluded entirely (not relationship signals)
          let photoCount = 0;
          let videoCount = 0;
          let roundVideoCount = 0;
          let voiceCount = 0;
          try {
            const counters = await retryStatsRequest(() => telegramClient.client.invoke(
              new Api.messages.GetSearchCounters({
                peer: chatPeer,
                filters: [
                  new Api.InputMessagesFilterPhotos(),
                  new Api.InputMessagesFilterVideo(),
                  new Api.InputMessagesFilterRoundVideo(),
                  new Api.InputMessagesFilterVoice(),
                ],
              }),
            ));
            const counterArr = counters as any as Array<{ count: number }>;
            photoCount = counterArr?.[0]?.count ?? 0;
            videoCount = counterArr?.[1]?.count ?? 0;
            roundVideoCount = counterArr?.[2]?.count ?? 0;
            voiceCount = counterArr?.[3]?.count ?? 0;
          } catch (error) { this.logger.warn(`[${maskMobile(mobile)}] GetSearchCounters failed: ${(error as Error)?.message ?? String(error)}`); }
          // Personal media = photos + round videos (always small/personal)
          // Regular videos discounted 50% (many are forwarded movies/clips >20MB)
          const mediaCount = photoCount + roundVideoCount + Math.floor(videoCount * 0.5);

          // Same newest 200 entries as getChatCallHistory(id, 200, true), without refetching the global log.
          const callStats = summarizeCandidateCalls((callLog?.[candidate.id] ?? []).slice(0, 200));

          // Common chats
          let commonChats = 0;
          try {
            const commonChatIds = await retryStatsRequest(() => getTelegramCommonChatIds(telegramClient.client, {
              userId: candidate.id,
              maxId: bigInt(0),
              limit: 100,
            }));
            commonChats = commonChatIds.length;
          } catch (error) { this.logger.warn(`[${maskMobile(mobile)}] GetCommonChats failed: ${(error as Error)?.message ?? String(error)}`); }

          // Local tokenization/stemming cannot reproduce Telegram search exactly, even
          // with the entire history. Keep one exact server count per keyword.
          let intimateMessageCount = 0;
          let negativeKeywordCount = 0;
          const searchKeyword = async (keyword: string): Promise<number> => {
            try {
              const result = await retryStatsRequest(() => telegramClient.client.invoke(
                new Api.messages.Search({
                  peer: chatPeer,
                  q: keyword,
                  filter: new Api.InputMessagesFilterEmpty(),
                  minDate: 0,
                  maxDate: 0,
                  offsetId: 0,
                  addOffset: 0,
                  limit: 1,
                  maxId: 0,
                  minId: 0,
                  hash: bigInt(0),
                }),
              ));
              await sleep(150);
              // messages.Messages (every hit fits in one page) has no `count`; its length is the count.
              return (result as any)?.count ?? (result as any)?.messages?.length ?? 0;
            } catch (error) {
              this.logger.warn(`[${maskMobile(mobile)}] Keyword search failed: ${(error as Error)?.message ?? String(error)}`);
              return 0;
            }
          };

          for (const keyword of INTIMATE_KEYWORDS) {
            intimateMessageCount += await searchKeyword(keyword);
          }
          for (const keyword of NEGATIVE_KEYWORDS) {
            negativeKeywordCount += await searchKeyword(keyword);
          }

          candidates.push({
            chatId: candidate.id,
            name: candidate.name,
            username: candidate.username,
            phone: candidate.phone,
            messages: totalMessages,
            mediaCount,
            voiceCount,
            intimateMessageCount,
            negativeKeywordCount,
            calls: {
              total: callStats.totalCalls,
              incoming: callStats.incoming,
              videoCalls: callStats.videoCalls,
              avgDuration: callStats.averageDuration,
              totalDuration: callStats.totalDuration,
              meaningfulCalls: callStats.meaningfulCalls,
            },
            commonChats,
            isMutualContact: mutualChatIds.has(candidate.id),
            lastMessageDate,
          });

          this.logger.debug(`[${maskMobile(mobile)}] Scored ${candidate.name}: msgs=${totalMessages} media=${mediaCount} voice=${voiceCount} intimate=${intimateMessageCount} calls=${callStats.totalCalls} (${candidate.source})`);
          await sleep(200);
        } catch (chatError) {
          this.logger.warn(`[${maskMobile(mobile)}] Failed to score chat ${candidate.id}: ${(chatError as Error).message}`);
        }
      }

      // ─── Phase 3: Rank, persist ───
      const top = rankRelationships(candidates, 5);
      const accountScore = computeAccountScore(top);
      const bestScore = top.length > 0 ? top[0].score : 0;

      await this.userModel.updateMany(
        { mobile: canonicalMobile },
        {
          $set: {
            'relationships.score': accountScore,
            'relationships.bestScore': bestScore,
            'relationships.computedAt': new Date(),
            'relationships.top': top,
            // Path writes: maintenance owns calls.chats / calls.chatCallCounts (getCallLogStats) and ranking reads
            // them; replacing the whole `calls` object dropped them (schema audit 2026-11-21). Totals are account-wide
            // (every chat in the call log), the same meaning maintenance writes.
            ...(callLog ? Object.fromEntries(Object.entries(accountCallTotals(callLog)).map(([k, v]) => [`calls.${k}`, v])) : {}),
          },
        },
      ).exec();

      this.logger.log(`[${maskMobile(canonicalMobile)}] Relationship scoring complete: accountScore=${accountScore}, bestScore=${bestScore}, topCount=${top.length}, candidates=${candidates.length}/${candidateMap.size}`);
    } catch (error) {
      parseError(error, `[${canonicalMobile}] computeRelationshipScore failed`);
    } finally {
      if (!wasConnected && telegramClient) {
        await connectionManager.unregisterClient(canonicalMobile).catch(() => undefined);
      }
    }
  }

  async topRelationships(options: {
    page?: number;
    limit?: number;
    minScore?: number;
    gender?: string;
    excludeTwoFA?: boolean;
  }) {
    const { page = 1, limit = 20, minScore = 0, excludeTwoFA = false, gender } = options;
    const pageNum = Math.max(1, Math.floor(page));
    const limitNum = Math.min(Math.max(1, Math.floor(limit)), 100);
    const skip = (pageNum - 1) * limitNum;

    let excludedMobiles: string[] = [];
    try {
      excludedMobiles = await this.telegramService.getOwnAccountMobiles();
    } catch { }

    const query: QueryFilter<UserDocument> = {
      expired: { $ne: true },
      'relationships.bestScore': { $gt: minScore },
      ...(excludedMobiles.length > 0 && { mobile: { $nin: excludedMobiles } }),
    };
    if (excludeTwoFA) query.twoFA = { $ne: true };
    if (gender) query.gender = gender;

    const total = await this.userModel.countDocuments(query).exec();
    if (total === 0) {
      return { users: [], total: 0, page: pageNum, limit: limitNum, totalPages: 0 };
    }

    const users = await this.userModel
      .find(query)
      .select('-session -password')
      .sort({ 'relationships.bestScore': -1 })
      .skip(skip)
      .limit(limitNum)
      .allowDiskUse(true)
      .lean()
      .exec();

    return { users, total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) };
  }

  async getUserRelationships(mobile: string) {
    const canonicalMobile = this.canonicalMobile(mobile);
    const user = await this.findOneCanonical(
      { mobile: canonicalMobile },
      q => q.select('mobile firstName lastName tgId relationships').lean().exec(),
    );
    if (!user) throw new NotFoundException(`User with mobile ${mobile} not found`);
    return user;
  }

  /**
   * Deterministic single-doc read over a filter that can match several docs of one account (mobile
   * is not unique): the newest non-expired doc (expired missing/false), else the newest of any
   * status. `finish` adds select/lean/exec to the query.
   */
  private async findOneCanonical<R>(
    filter: QueryFilter<UserDocument>,
    finish: (query: ReturnType<Model<UserDocument>['findOne']>) => Promise<R>,
  ): Promise<R | null> {
    const live = await finish(
      this.userModel.findOne({ $and: [filter, { expired: { $ne: true } }] } as QueryFilter<UserDocument>).sort(USER_RECENCY_SORT),
    );
    if (live) return live;
    return finish(this.userModel.findOne(filter).sort(USER_RECENCY_SORT));
  }

  private canonicalMobile(mobile: string): string {
    try {
      return canonicalizeMobile(mobile);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(message);
    }
  }

  async aggregateSort(
    computedField: string,
    sortOrder: 1 | -1 = -1,
    limit: number = 20,
    skip: number = 0,
    query: QueryFilter<UserDocument> = {},
  ): Promise<any[]> {
    const COMPUTED_FIELDS: Record<string, any> = {
      intimateTotal: {
        $reduce: {
          input: { $ifNull: ['$relationships.top', []] },
          initialValue: 0,
          in: { $add: ['$$value', { $ifNull: ['$$this.intimateMessageCount', 0] }] },
        },
      },
      privateMsgsTopContacts: {
        $reduce: {
          input: { $ifNull: ['$relationships.top', []] },
          initialValue: 0,
          in: { $add: ['$$value', { $ifNull: ['$$this.messages', 0] }] },
        },
      },
      privateMediaTopContacts: {
        $reduce: {
          input: { $ifNull: ['$relationships.top', []] },
          initialValue: 0,
          in: { $add: ['$$value', { $ifNull: ['$$this.mediaCount', 0] }] },
        },
      },
      privateVoiceTotal: {
        $reduce: {
          input: { $ifNull: ['$relationships.top', []] },
          initialValue: 0,
          in: { $add: ['$$value', { $ifNull: ['$$this.voiceCount', 0] }] },
        },
      },
      privateMsgsBestContact: {
        $ifNull: [{ $arrayElemAt: ['$relationships.top.messages', 0] }, 0],
      },
      relTopIntimate: {
        $ifNull: [{ $arrayElemAt: ['$relationships.top.intimateMessageCount', 0] }, 0],
      },
      relTopMedia: {
        $ifNull: [{ $arrayElemAt: ['$relationships.top.mediaCount', 0] }, 0],
      },
      relTopVoice: {
        $ifNull: [{ $arrayElemAt: ['$relationships.top.voiceCount', 0] }, 0],
      },
      relCommonChats: {
        $ifNull: [{ $arrayElemAt: ['$relationships.top.commonChats', 0] }, 0],
      },
      relTopCalls: {
        $ifNull: [{ $arrayElemAt: ['$relationships.top.calls.total', 0] }, 0],
      },
      relMeaningfulCalls: {
        $ifNull: [{ $arrayElemAt: ['$relationships.top.calls.meaningfulCalls', 0] }, 0],
      },
      relMutualContacts: {
        $size: {
          $filter: {
            input: { $ifNull: ['$relationships.top', []] },
            as: 'r',
            cond: { $eq: ['$$r.isMutualContact', true] },
          },
        },
      },
      callPartners: {
        $size: { $ifNull: ['$calls.chats', []] },
      },
      totalPhotos: {
        $let: {
          vars: {
            splitTotal: {
              $add: [
                { $ifNull: ['$ownPhotoCount', 0] },
                { $ifNull: ['$otherPhotoCount', 0] },
              ],
            },
          },
          in: {
            $cond: [
              { $gt: ['$$splitTotal', 0] },
              '$$splitTotal',
              { $ifNull: ['$photoCount', 0] },
            ],
          },
        },
      },
      totalVideos: {
        $let: {
          vars: {
            splitTotal: {
              $add: [
                { $ifNull: ['$ownVideoCount', 0] },
                { $ifNull: ['$otherVideoCount', 0] },
              ],
            },
          },
          in: {
            $cond: [
              { $gt: ['$$splitTotal', 0] },
              '$$splitTotal',
              { $ifNull: ['$videoCount', 0] },
            ],
          },
        },
      },
      totalMedia: {
        $add: [
          {
            $let: {
              vars: {
                splitTotal: {
                  $add: [
                    { $ifNull: ['$ownPhotoCount', 0] },
                    { $ifNull: ['$otherPhotoCount', 0] },
                  ],
                },
              },
              in: {
                $cond: [
                  { $gt: ['$$splitTotal', 0] },
                  '$$splitTotal',
                  { $ifNull: ['$photoCount', 0] },
                ],
              },
            },
          },
          {
            $let: {
              vars: {
                splitTotal: {
                  $add: [
                    { $ifNull: ['$ownVideoCount', 0] },
                    { $ifNull: ['$otherVideoCount', 0] },
                  ],
                },
              },
              in: {
                $cond: [
                  { $gt: ['$$splitTotal', 0] },
                  '$$splitTotal',
                  { $ifNull: ['$videoCount', 0] },
                ],
              },
            },
          },
          { $ifNull: ['$movieCount', 0] },
        ],
      },
      totalCallDuration: {
        $reduce: {
          input: { $ifNull: ['$calls.chats', []] },
          initialValue: 0,
          in: { $add: ['$$value', { $ifNull: ['$$this.totalDuration', 0] }] },
        },
      },
      avgCallDuration: {
        $let: {
          vars: {
            durations: {
              $filter: {
                input: { $ifNull: ['$calls.chats', []] },
                as: 'call',
                cond: { $gt: [{ $ifNull: ['$$call.averageDuration', 0] }, 0] },
              },
            },
          },
          in: {
            $cond: [
              { $gt: [{ $size: '$$durations' }, 0] },
              {
                $round: [
                  {
                    $avg: {
                      $map: {
                        input: '$$durations',
                        as: 'call',
                        in: { $ifNull: ['$$call.averageDuration', 0] },
                      },
                    },
                  },
                  0,
                ],
              },
              0,
            ],
          },
        },
      },
      longestCall: {
        $reduce: {
          input: { $ifNull: ['$calls.chats', []] },
          initialValue: 0,
          in: { $max: ['$$value', { $ifNull: ['$$this.longestCall', 0] }] },
        },
      },
      missedCalls: {
        $reduce: {
          input: { $ifNull: ['$calls.chats', []] },
          initialValue: 0,
          in: { $add: ['$$value', { $ifNull: ['$$this.missed', 0] }] },
        },
      },
      privateMsgsCallPartners: {
        $reduce: {
          input: { $ifNull: ['$calls.chats', []] },
          initialValue: 0,
          in: { $add: ['$$value', { $ifNull: ['$$this.totalMessages', 0] }] },
        },
      },
    };

    const fieldExpr = COMPUTED_FIELDS[computedField];
    if (!fieldExpr) {
      throw new BadRequestException(`Unknown computed field: ${computedField}`);
    }

    const pipeline: any[] = [];
    pipeline.push({ $match: await this.getDefaultUserListQuery(query) });
    pipeline.push(
      { $addFields: { _computedSort: fieldExpr } },
      { $sort: { _computedSort: sortOrder } },
      { $skip: skip },
      { $limit: limit },
      { $project: { _computedSort: 0, session: 0, password: 0 } },
    );

    return this.userModel.aggregate(pipeline).allowDiskUse(true).exec();
  }

  /**
   * Signal fields usable for composite ranking, mapped to their Mongo value
   * expression. Each is verified to be populated in the data. Nested-array
   * signals are summed across relationships.top[] / calls.chats[].
   *
   * `defaultWeight` reflects how discriminating/intentful a signal is: intimate
   * and voice (rare, strong "lovers" signals) outweigh broad activity like msgs.
   */
  private static readonly COMPOSITE_SIGNALS: Record<string, { expr: any; defaultWeight: number; label: string }> = {
    bestScore: { expr: { $ifNull: ['$relationships.bestScore', 0] }, defaultWeight: 1.5, label: 'Best Chat Score' },
    relScore: { expr: { $ifNull: ['$relationships.score', 0] }, defaultWeight: 1, label: 'Relationship Score' },
    intimate: { expr: { $reduce: { input: { $ifNull: ['$relationships.top', []] }, initialValue: 0, in: { $add: ['$$value', { $ifNull: ['$$this.intimateMessageCount', 0] }] } } }, defaultWeight: 3, label: 'Intimate Messages' },
    voice: { expr: { $reduce: { input: { $ifNull: ['$relationships.top', []] }, initialValue: 0, in: { $add: ['$$value', { $ifNull: ['$$this.voiceCount', 0] }] } } }, defaultWeight: 2.5, label: 'Voice Messages' },
    media: { expr: { $reduce: { input: { $ifNull: ['$relationships.top', []] }, initialValue: 0, in: { $add: ['$$value', { $ifNull: ['$$this.mediaCount', 0] }] } } }, defaultWeight: 1.5, label: 'Shared Media' },
    calls: { expr: { $ifNull: ['$calls.totalCalls', 0] }, defaultWeight: 2, label: 'Total Calls' },
    videoCalls: { expr: { $ifNull: ['$calls.video', 0] }, defaultWeight: 2, label: 'Video Calls' },
    // Meaningful calls (real engagement, not missed/short) — summed across top
    // contacts. Strong intent signal, so weighted high. Lives under
    // relationships.top[].calls (calls.chats[].meaningfulCalls is not populated).
    meaningfulCalls: { expr: { $reduce: { input: { $ifNull: ['$relationships.top', []] }, initialValue: 0, in: { $add: ['$$value', { $ifNull: ['$$this.calls.meaningfulCalls', 0] }] } } }, defaultWeight: 2.5, label: 'Meaningful Calls' },
    callPartners: { expr: { $size: { $ifNull: ['$calls.chats', []] } }, defaultWeight: 1.5, label: 'Call Partners' },
    msgs: { expr: { $ifNull: ['$msgs', 0] }, defaultWeight: 1, label: 'Messages' },
    contacts: { expr: { $ifNull: ['$contacts', 0] }, defaultWeight: 0.5, label: 'Contacts' },
  };

  /**
   * Rank users by a WEIGHTED COMPOSITE of one or more stat signals.
   *
   * composite = Σ weight · ln(1 + value)  over the selected signals.
   * The ln(1+x) compression keeps a single huge field (e.g. media=120k) from
   * dominating signals on a smaller scale (e.g. voice). With one signal this is
   * equivalent to sorting by that field. Users with zero on every selected
   * signal are excluded. `query` is an optional pre-filter (dates/starred/etc),
   * AND-ed with the default visibility query (date operands are coerced).
   */
  async compositeRank(
    signals: Array<{ field: string; weight?: number }>,
    limit: number = 20,
    skip: number = 0,
    query: QueryFilter<UserDocument> = {},
  ): Promise<any[]> {
    if (!Array.isArray(signals) || signals.length === 0) {
      throw new BadRequestException('At least one signal is required');
    }
    const resolved = signals.map((s) => {
      const def = UsersService.COMPOSITE_SIGNALS[s.field];
      if (!def) throw new BadRequestException(`Unknown composite signal: ${s.field}`);
      const weight = (s.weight !== undefined && Number.isFinite(Number(s.weight)) && Number(s.weight) > 0)
        ? Number(s.weight)
        : def.defaultWeight;
      return { field: s.field, weight, expr: def.expr };
    });

    // Stage 1: materialize each signal's raw value into a temp field.
    const valueFields: Record<string, any> = {};
    resolved.forEach((s, i) => { valueFields[`_sig${i}`] = s.expr; });

    // Stage 2: composite = Σ weight · ln(1 + value).
    const terms = resolved.map((s, i) => ({ $multiply: [s.weight, { $ln: { $add: [1, `$_sig${i}`] } }] }));
    // Stage 3: keep only users with at least one selected signal > 0.
    const presenceOr = resolved.map((_, i) => ({ [`_sig${i}`]: { $gt: 0 } }));

    const cleanup: Record<string, 0> = { _composite: 0 };
    resolved.forEach((_, i) => { cleanup[`_sig${i}`] = 0; });

    const pipeline: any[] = [
      { $match: await this.getDefaultUserListQuery(query) },
      { $addFields: valueFields },
      { $match: { $or: presenceOr } },
      { $addFields: { _composite: { $add: terms } } },
      { $sort: { _composite: -1 } },
      { $skip: skip },
      { $limit: limit },
      { $project: { ...cleanup, session: 0, password: 0 } },
    ];

    return this.userModel.aggregate(pipeline).allowDiskUse(true).exec();
  }

  async executeQuery(
    query: QueryFilter<UserDocument>,
    sort?: Record<string, 1 | -1>,
    limit?: number,
    skip?: number,
    projection?: Record<string, 0 | 1>,
  ): Promise<User[]> {
    if (!query) {
      throw new BadRequestException('Query is invalid.');
    }

    try {
      const listQuery = await this.getDefaultUserListQuery(query);
      const queryExec = this.userModel.find(listQuery, projection).lean();

      if (sort) queryExec.sort(sort);
      if (limit) queryExec.limit(limit);
      if (skip) queryExec.skip(skip);

      return await queryExec.allowDiskUse(true).exec();
    } catch (error: any) {
      throw new InternalServerErrorException(error.message);
    }
  }

  async executeQueryPaginated(
    query: QueryFilter<UserDocument>,
    sort?: Record<string, 1 | -1>,
    page: number = 1,
    limit: number = 20,
  ): Promise<{ users: User[]; total: number; page: number; limit: number; totalPages: number }> {
    if (!query) {
      throw new BadRequestException('Query is invalid.');
    }
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 20)), 200);
    const skip = (safePage - 1) * safeLimit;
    const [users, total] = await Promise.all([
      this.executeQuery(query, sort, safeLimit, skip, { session: 0, password: 0 }),
      this.countDocuments(query),
    ]);
    return {
      users,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    };
  }

}

/** Per-chat call summary for relationship scoring. A call with no duration (missed, busy, unanswered) counts as 0 s. */
export function summarizeCandidateCalls(entries: CallHistoryEntry[]): {
  totalCalls: number; incoming: number; outgoing: number; videoCalls: number; audioCalls: number;
  totalDuration: number; averageDuration: number; meaningfulCalls: number;
} {
  let incoming = 0, outgoing = 0, videoCalls = 0, totalDuration = 0, meaningfulCalls = 0;
  for (const call of entries) {
    if (call.outgoing) outgoing++; else incoming++;
    if (call.video) videoCalls++;
    totalDuration += call.durationSeconds;
    if (call.durationSeconds > 30) meaningfulCalls++;
  }
  const totalCalls = entries.length;
  return {
    totalCalls, incoming, outgoing, videoCalls, audioCalls: totalCalls - videoCalls,
    totalDuration, averageDuration: totalCalls ? Math.round(totalDuration / totalCalls) : 0, meaningfulCalls,
  };
}

/** Account-wide call totals over every chat in the call log. */
export function accountCallTotals(callLog: Record<string, CallHistoryEntry[]>): {
  totalCalls: number; incoming: number; outgoing: number; video: number; audio: number;
} {
  const totals = { totalCalls: 0, incoming: 0, outgoing: 0, video: 0, audio: 0 };
  for (const entries of Object.values(callLog)) {
    const s = summarizeCandidateCalls(entries);
    totals.totalCalls += s.totalCalls;
    totals.incoming += s.incoming;
    totals.outgoing += s.outgoing;
    totals.video += s.videoCalls;
    totals.audio += s.audioCalls;
  }
  return totals;
}
