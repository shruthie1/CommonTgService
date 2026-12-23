import { retryStatsRequest } from '../../components/Telegram/manager/stats-retry';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { sleep } from 'telegram/Helpers';
import { Api } from 'telegram/tl';
import type { Dialog } from 'telegram/tl/custom/dialog';
import {
  ActiveChannelsService,
  BufferClientService,
  ChannelsService,
  connectionManager,
  PromoteClientService,
  TelegramManager,
  TgSignupService,
  UsersService,
} from '../../components';
import { parseError } from '../../utils';
import { getTelegramChannelLiveFacts } from '../../utils/telegram-utils/channel-live-facts';
import { isEligibleDiscoveredChannel } from './channel-eligibility';
import { containsToken } from '../../components/shared/session-retire-guard';
import { applyAuthTtl, authTtlFresh } from '../../components/shared/auth-ttl';
import { ClientChannelsService } from '../../components/client-channels/client-channels.service';
import { canonMobile } from '../../components/client-channels/client-channel-create';
import { newEngageOutcome, type EngageOutcome } from '../../components/client-channels/client-channel-engage-outcome';

/** One line per client-channel pick (owner 2026-12-09), so a run's reactions and skips can be counted. */
export function engageLine(o: EngageOutcome, mobile: string, reason: string = o.reason): string {
  const confirmed = o.confirmed === null ? '-' : o.confirmed ? 'yes' : 'no';
  return `client-channel engage channel=${o.channel ?? '-'} acct=${String(mobile ?? '').slice(-4)} joined=${o.joined}`
    + ` reaction=${o.reaction ?? 'none'} reason=${reason} post=${o.post ?? '-'} confirmed=${confirmed} comment=${o.comment}`;
}

/** Telegram error code (FLOOD_WAIT_30, CHANNELS_TOO_MUCH, ...) or the first word of a plain error. */
function engageErrorCode(raw: { errorMessage?: string; message?: string } | undefined): string {
  const code = raw?.errorMessage ?? /\b[A-Z][A-Z0-9_]{3,}\b/.exec(raw?.message ?? '')?.[0] ?? String(raw?.message ?? 'unknown').split(/\s+/)[0];
  return code.replace(/\s+/g, '_').slice(0, 60) || 'unknown';
}

type MaintenanceUser = { mobile: string; tgId: string } & Record<string, any>;

/** Telegram codes that end this users session (or the account). Matched as whole tokens. */
const MAINTENANCE_DEAD_CODES = ['USER_DEACTIVATED_BAN', 'USER_DEACTIVATED', 'SESSION_REVOKED', 'AUTH_KEY_UNREGISTERED'] as const;

// users holds one doc per session, so one mobile can have several docs. The
// selection query sorts by mobile and over-fetches by this factor so that `limit`
// still yields up to `limit` distinct mobiles after duplicates are dropped.
const DUPLICATE_DOC_OVERFETCH = 5;

// Owner rule: every automated Telegram retry backs off exponentially and stops.
// A non-permanent failure waits 3h x 2^(failures-1), capped at 7 days, and the
// row is never selected again once it has failed MAX_MAINTENANCE_FAILURES times.
const MAINTENANCE_RETRY_BASE_MS = 3 * 60 * 60 * 1000;
const MAINTENANCE_RETRY_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_MAINTENANCE_FAILURES = 5;
const ENGAGEMENT_MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// Relationship scoring is a heavy Telegram read: only accounts 30+ days old, only when the score is missing or
// 50+ days old, and at most this many per run so one run still ends before the next 3 h tick.
const RELATIONSHIP_RESCORE_MS = 50 * 24 * 60 * 60 * 1000;
const MAX_RELATIONSHIP_SCORES_PER_RUN = 100;

function parseDateMs(value: unknown): number | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

/** Client-channel reactions require createdAt older than 30 days. lastActive is not checked. */
export function isEligibleForChannelReaction(createdAt: unknown, nowMs = Date.now()): boolean {
  const createdMs = parseDateMs(createdAt);
  return createdMs !== null && createdMs < nowMs - ENGAGEMENT_MIN_AGE_MS;
}

/** Client-channel comments (posting a message) require both createdAt and lastActive older than 30 days. */
export function isEligibleForChannelComment(
  createdAt: unknown,
  lastActive: unknown,
  nowMs = Date.now(),
): boolean {
  const cutoffMs = nowMs - ENGAGEMENT_MIN_AGE_MS;
  const lastActiveMs = parseDateMs(lastActive);
  return isEligibleForChannelReaction(createdAt, nowMs) && lastActiveMs !== null && lastActiveMs < cutoffMs;
}

@Injectable()
export class AccountMaintenanceService {
  private readonly logger = new Logger(AccountMaintenanceService.name);
  private running = false;
  private relationshipScoresThisRun = 0;

  constructor(
    private readonly usersService: UsersService,
    private readonly channelsService: ChannelsService,
    private readonly activeChannelsService: ActiveChannelsService,
    private readonly bufferClientService: BufferClientService,
    private readonly promoteClientService: PromoteClientService,
    private readonly clientChannelsService: ClientChannelsService,
    @Optional() private readonly tgSignupService?: TgSignupService,
  ) {
    this.tgSignupService?.setOnSessionConfirmed((sessionString) =>
      this.updateConfirmedUser(sessionString),
    );
  }

  async updateConfirmedUser(sessionString: string): Promise<boolean> {
    if (!sessionString) return false;
    const rows = await this.usersService.executeQuery(
      { session: sessionString, expired: false },
      { updatedAt: -1, _id: 1 },
      1,
      0,
    );
    const user = rows?.[0];
    if (!user?.mobile || !user?.tgId) return false;

    const [bufferClients, promoteClients] = await Promise.all([
      this.bufferClientService.findAll(),
      this.promoteClientService.findAll(),
    ]);
    const poolMobiles = new Set(
      [...bufferClients, ...promoteClients]
        .map((client) => client.mobile)
        .filter((mobile): mobile is string => Boolean(mobile)),
    );
    if (poolMobiles.has(user.mobile)) {
      this.logger.log(`Post-confirm updateUser skipped for pool mobile ${user.mobile}`);
      return false;
    }

    let owners: Set<string>;
    try {
      const forms = await this.bufferClientService.channelOwnerExclusion();
      if (!Array.isArray(forms)) throw new Error('owner exclusion is not a list');
      owners = new Set(forms);
    } catch (error) {
      this.logger.error('Post-confirm updateUser skipped: client-channel owner read failed', error);
      return false;
    }
    const canon = canonMobile(user.mobile);
    if (owners.has(user.mobile) || (canon && owners.has(canon))) {
      this.logger.log(`Post-confirm updateUser skipped for channel owner ${user.mobile}`);
      return false;
    }

    // The session is minutes old: Telegram refuses the TTL set from a fresh session, so skip that step here.
    // No authTtl fields are written, so the next maintenance run does it.
    await this.updateUser(user, { skipAuthTtl: true });
    return true;
  }

  async processEligibleUsers(
    limit = 300,
    skip = 0,
  ): Promise<{ processed: number; skipped: boolean }> {
    if (this.running) {
      this.logger.warn(
        'Account maintenance skipped; previous run is still active',
      );
      return { processed: 0, skipped: true };
    }

    this.running = true;
    this.relationshipScoresThisRun = 0;
    try {
      this.logger.log(`Starting raw-user maintenance (limit=${limit}, skip=${skip})`);
      const users = await this.findEligibleUsers(limit, skip);
      for (const user of users) await this.updateUser(user);
      this.logger.log(`Completed raw-user maintenance: processed=${users.length}`);
      return { processed: users.length, skipped: false };
    } finally {
      this.running = false;
    }
  }

  async checkPromoteClients(): Promise<void> {
    this.logger.log('Delegating promote-client health check to UMS lifecycle owner');
    await this.promoteClientService.checkPromoteClients();
  }

  async rotateReadyPromoteClients(): Promise<boolean> {
    this.logger.log('Evaluating one READY promote-client rotation outcome');
    return this.promoteClientService.rotateReadyPromoteClients();
  }

  /**
   * The UMS promote owner calls this independently of user processing.  Keeping
   * the two operations separate prevents a user-maintenance run from silently
   * creating a second promote join loop.
   */
  async runPromoteReconnectChecks(): Promise<void> {
    await this.promoteClientService.runReconnectChecks();
  }

  async preparePromoteClientJoin(): Promise<string> {
    this.logger.log('Starting UMS-owned promote-client join preparation');
    return this.promoteClientService.joinchannelForPromoteClients();
  }

  async refreshPromoteClientInfo(): Promise<void> {
    this.logger.log('Refreshing promote-client information (UMS owner)');
    await this.promoteClientService.updateInfo();
  }

  private async findEligibleUsers(
    limit: number,
    skip: number,
  ): Promise<MaintenanceUser[]> {
    const now = new Date();
    const weekAgo = new Date(now);
    weekAgo.setDate(weekAgo.getDate() - 7);
    const monthAgo = new Date(now);
    monthAgo.setDate(monthAgo.getDate() - 30);
    const twoMonthsAgo = new Date(now);
    twoMonthsAgo.setDate(twoMonthsAgo.getDate() - 60);

    // A mobile in either pool is owned by its lifecycle worker (CMS for buffer, UMS for promote). UMS-test must never
    // open a session of that mobile (hotfix 2026-11-30, pool exclusion restored): its users[0].session may be the pool
    // key, and CMS / UMS connect the same backup for warmup, joins and leaves (AUTH_KEY_DUPLICATED kills the backup).
    // The backup keepalive belongs in the owning process under the CMS lease (follow-up).
    const [bufferClients, promoteClients] = await Promise.all([
      this.bufferClientService.findAll(),
      this.promoteClientService.findAll(),
    ]);
    const lifecycleMobiles = [
      ...new Set(
        [...bufferClients, ...promoteClients]
          .map((client) => client.mobile)
          .filter((mobile): mobile is string => Boolean(mobile)),
      ),
    ];
    const poolMobiles = new Set(lifecycleMobiles);
    // Client-channel owners are never opened here (owner 2026-12-07). Fail closed: no owner list, no run.
    let owners: Set<string>;
    try {
      const forms = await this.bufferClientService.channelOwnerExclusion();
      if (!Array.isArray(forms)) throw new Error('owner exclusion is not a list');
      owners = new Set(forms);
    } catch (error) {
      this.logger.error('Raw-user maintenance skipped: client-channel owner read failed', error);
      return [];
    }
    const excludedMobiles = [...lifecycleMobiles, ...owners];
    this.logger.log(
      `Raw-user query excludes lifecycle pool mobiles: buffer=${bufferClients.length}, promote=${promoteClients.length}, unique=${lifecycleMobiles.length}, channelOwners=${owners.size / 2}`,
    );

    // Sorted by mobile so a mobile's duplicate docs are adjacent; within a mobile
    // the representative is the newest doc (updatedAt desc, _id asc), the same
    // tiebreak usersService.search uses.
    const rows = await this.usersService.executeQuery(
      {
        expired: false,
        ...(excludedMobiles.length ? { mobile: { $nin: excludedMobiles } } : {}),
        $or: [
          // Recent confirmed signups that haven't had their initial updateUser yet (backfill + restart safety).
          {
            createdAt: { $gt: weekAgo },
            sessionConfirmed: true,
            maintenanceAt: { $exists: false },
          },
          // Accounts younger than 30 days: refresh every 7 days.
          { createdAt: { $gt: monthAgo }, updatedAt: { $lt: weekAgo } },
          // Accounts 30 to 60 days old: refresh every 30 days.
          {
            createdAt: { $lte: monthAgo, $gt: twoMonthsAgo },
            updatedAt: { $lt: monthAgo },
          },
          // Accounts older than 60 days: refresh every 60 days.
          { createdAt: { $lte: twoMonthsAgo }, updatedAt: { $lt: twoMonthsAgo } },
        ],
        // $not also matches docs that never failed (field missing).
        maintenanceRetryAt: { $not: { $gt: now } },
        maintenanceFailures: { $not: { $gte: MAX_MAINTENANCE_FAILURES } },
      },
      { mobile: 1, updatedAt: -1, _id: 1 },
      (skip + limit) * DUPLICATE_DOC_OVERFETCH,
      0,
    );

    // One login per mobile per run: both `limit` and `skip` count mobiles.
    const seenMobiles = new Set<string>();
    const representatives: typeof rows = [];
    for (const row of rows) {
      // Belt and braces: a pool mobile is never connected here, even if the query let one through.
      if (seenMobiles.has(row.mobile) || poolMobiles.has(row.mobile)) continue;
      const canon = canonMobile(row.mobile);
      if (owners.has(row.mobile) || (canon && owners.has(canon))) continue;
      seenMobiles.add(row.mobile);
      representatives.push(row);
    }
    return representatives.slice(skip, skip + limit);
  }

  private maintenanceRetryDelayMs(failures: number): number {
    return Math.min(
      MAINTENANCE_RETRY_BASE_MS * 2 ** Math.max(0, failures - 1),
      MAINTENANCE_RETRY_MAX_MS,
    );
  }

  /**
   * Records a non-permanent failure on every doc of this account so the next
   * selection skips it until the backoff expires.  Filters by tgId and writes no
   * `mobile`, so a non-canonical stored mobile cannot trip the schema setter.
   */
  private async recordMaintenanceFailure(
    user: { mobile: string; tgId: string } & Record<string, any>,
  ): Promise<void> {
    const failures = (Number(user.maintenanceFailures) || 0) + 1;
    const retryAt = new Date(Date.now() + this.maintenanceRetryDelayMs(failures));
    try {
      await this.usersService.updateByFilter(
        { tgId: user.tgId },
        { maintenanceFailures: failures, maintenanceRetryAt: retryAt } as any,
      );
      this.logger.warn(
        failures >= MAX_MAINTENANCE_FAILURES
          ? `Account maintenance for ${user.mobile} failed ${failures} times; no further retries`
          : `Account maintenance for ${user.mobile} failed (${failures}/${MAX_MAINTENANCE_FAILURES}); next retry after ${retryAt.toISOString()}`,
      );
    } catch (recordError) {
      this.logger.error(
        `Could not record maintenance backoff for ${user.mobile}: ${parseError(recordError, 'RecordMaintenanceFailure', false).message}`,
      );
    }
  }

  private async updateUser(
    user: { mobile: string; tgId: string } & Record<string, any>,
    options: { skipAuthTtl?: boolean } = {},
  ): Promise<void> {
    let manager: TelegramManager | undefined;
    try {
      manager = await connectionManager.getClient(user.mobile, {
        autoDisconnect: true,
        handler: false,
      });
      // A transient stats failure must not erase the previously stored field group.
      // Keep dead-session errors on the same outer retirement path as required fetches.
      const optionalStats = async <T>(name: string, fetch: () => Promise<T>): Promise<T | undefined> => {
        try {
          return await fetch();
        } catch (error) {
          const details = parseError(error, name, false);
          const raw = error as { errorMessage?: string; message?: string };
          const text = `${details.message} ${raw?.errorMessage ?? ''} ${raw?.message ?? ''}`;
          if (MAINTENANCE_DEAD_CODES.some(code => containsToken(text, code)) && !containsToken(text, 'INPUT_USER_DEACTIVATED')) {
            throw error;
          }
          this.logger.warn(`Account stats ${name} failed for ${user.mobile}: ${details.message}`);
          return undefined;
        }
      };
      const [
        foreignLastActive,
        me,
        selfMessages,
        dialogCounts,
        contacts,
        hasPassword,
        calls,
      ] = await Promise.all([
        manager.getLastForeignActiveDate(),
        manager.getMe(),
        optionalStats('getSelfMSgsInfo', () => manager.getSelfMSgsInfo()),
        optionalStats('getDialogCounts', () => retryStatsRequest(() => manager.getDialogCounts())),
        optionalStats('getContacts', () => retryStatsRequest(() => manager.getContacts())),
        manager.hasPassword(),
        optionalStats('getCallLogStats', () => manager.getCallLogStats()),
      ]);
      // lastActive: write a real foreign-session date when there is one. With no foreign
      // authorization (we hold the only session) or a failed lookup, keep the stored value so the
      // account can age past the enrollment threshold; only a user with no stored value gets today.
      const lastActive =
        foreignLastActive ??
        (user.lastActive ? undefined : new Date().toISOString().split('T')[0]);
      // Every account gets Telegram's longest inactive-session TTL (365 days), whatever its age, so the
      // session lives longer. One call per account; skipped while a 365 result is under 30 days old.
      // applyAuthTtl never throws: a failed TTL is logged and stored with this refresh, never retried here.
      const ttlFields = options.skipAuthTtl || authTtlFresh(user) ? {} : await applyAuthTtl(manager, user.mobile, this.logger);
      // Filter and write by tgId only.  `me.phone` can be '' or non-canonical
      // (hidden number, legacy format); the users mobile setter throws on it,
      // which used to fail the whole write so updatedAt never moved and the
      // account was re-selected every run.  The stored mobile stays as is.
      await this.usersService.updateByFilter(
        { tgId: user.tgId },
        {
          ...(contacts && 'contacts' in contacts && Array.isArray(contacts.contacts) ? { contacts: contacts.contacts.length } : {}),
          ...(calls ? { calls } : {}),
          firstName: me.firstName,
          lastName: me.lastName,
          username: me.username,
          ...(dialogCounts ? {
            totalChats: dialogCounts.totalChats,
            channels: dialogCounts.channels,
            personalChats: dialogCounts.personalChats,
          } : {}),
          ...(selfMessages ? {
            msgs: selfMessages.total,
            photoCount: selfMessages.photoCount,
            videoCount: selfMessages.videoCount,
            ownPhotoCount: selfMessages.ownPhotoCount,
            movieCount: selfMessages.movieCount,
            otherPhotoCount: selfMessages.otherPhotoCount,
            otherVideoCount: selfMessages.otherVideoCount,
            ownVideoCount: selfMessages.ownVideoCount,
          } : {}),
          twoFA: Boolean(hasPassword),
          ...(lastActive ? { lastActive } : {}),
          tgId: me.id.toString(),
          maintenanceAt: new Date(),
          maintenanceFailures: 0,
          maintenanceRetryAt: null,
          ...ttlFields,
        } as any,
      );
      // Bring the account online (replaces the old "." to Saved Messages). Best-effort:
      // a failed status call must not fail the refresh above or the discovery below.
      try {
        await manager.setOnlineStatus();
      } catch (statusError) {
        this.logger.warn(
          `Online status update failed for ${user.mobile}: ${parseError(statusError, 'UpdateStatus', false).message}`,
        );
      }
      // The full count pass already yields the same first five dialogs used by discovery.
      // On a failed pass, keep discovery isolated with its original bounded read.
      const dialogs = dialogCounts?.recentDialogs ?? await optionalStats('getDialogs', () => retryStatsRequest(() => manager.getDialogs({ limit: 5 })));
      await this.persistDiscoveredChannels(dialogs ?? []);
      const outcome = newEngageOutcome();
      const effectiveLastActive = lastActive ?? user.lastActive;
      if (!isEligibleForChannelReaction(user.createdAt)) {
        this.logger.log(engageLine(outcome, user.mobile, 'account_too_recent'));
      } else {
        try {
          // Reactions need only an account older than 30 days; a comment also needs lastActive older than 30 days.
          const allowComment = isEligibleForChannelComment(user.createdAt, effectiveLastActive);
          await this.clientChannelsService.engageRandomChannel(manager.client, me.id.toString(), outcome, allowComment);
          this.logger.log(engageLine(outcome, user.mobile));
        } catch (engagementError) {
          const raw = engagementError as { errorMessage?: string; message?: string };
          const text = `${raw?.errorMessage ?? ''} ${raw?.message ?? ''}`;
          // GramJS turns ResolveUsername's USERNAME_NOT_OCCUPIED into this text: the account cannot see the
          // public username (the channel resolves for others). A skip, not a warning.
          const hidden = containsToken(text, 'USERNAME_NOT_OCCUPIED') || /No user has ".*" as username/.test(text);
          const code = engageErrorCode(raw);
          // Session/account failures still belong to the existing retirement path below.
          if (!hidden && MAINTENANCE_DEAD_CODES.some((token) => containsToken(text, token))) {
            this.logger.warn(engageLine(outcome, user.mobile, `error:${code}`));
            throw engagementError;
          }
          if (hidden) this.logger.log(engageLine(outcome, user.mobile, 'username_hidden'));
          else this.logger.warn(`${engageLine(outcome, user.mobile, `error:${code}`)} detail=${parseError(engagementError, 'ClientChannelEngagement', false).message}`);
        }
      }
      // Refresh the relationship score on the same login. Best effort: it must not fail the refresh.
      const scoredMs = parseDateMs(user.relationships?.computedAt);
      const scoreDue = scoredMs === null || scoredMs < Date.now() - RELATIONSHIP_RESCORE_MS;
      if (
        isEligibleForChannelReaction(user.createdAt) &&
        scoreDue &&
        this.relationshipScoresThisRun < MAX_RELATIONSHIP_SCORES_PER_RUN
      ) {
        this.relationshipScoresThisRun++;
        try {
          await this.usersService.computeRelationshipScore(user.mobile);
        } catch (scoreError) {
          this.logger.warn(
            `Relationship score failed for ${user.mobile}: ${parseError(scoreError, 'ComputeRelationshipScore', false).message}`,
          );
        }
      }
    } catch (error) {
      const details = parseError(
        error,
        `Account maintenance failed for ${user.mobile}`,
        false,
      );
      // Exact error codes (whole tokens): INPUT_USER_DEACTIVATED is about a peer, not this account, and must not
      // match USER_DEACTIVATED (2026-11-30 audit: the substring match deleted the user and ran the full cascade).
      const raw = error as { errorMessage?: unknown; message?: unknown } | null;
      const errorText = [details.message, raw?.errorMessage, raw?.message].filter((t) => typeof t === 'string').join(' ');
      if (MAINTENANCE_DEAD_CODES.some((code) => containsToken(errorText, code)) && !containsToken(errorText, 'INPUT_USER_DEACTIVATED')) {
        // The error text goes with the delete: a session-scoped one (AUTH_KEY_UNREGISTERED, SESSION_REVOKED)
        // expires only the users doc whose session failed, never a pool doc on another key (retire guard).
        const failedSession = connectionManager.lastSessionUsed?.(user.mobile)?.session;
        const reason = `User deleted: ${details.message.substring(0, 160)}`;
        if (failedSession) await this.usersService.delete(user.tgId, reason, { failedSession });
        else await this.usersService.delete(user.tgId, reason);
      } else {
        await this.recordMaintenanceFailure(user);
      }
    } finally {
      if (manager) await connectionManager.unregisterClient(user.mobile);
      await sleep(2000);
    }
  }

  private async persistDiscoveredChannels(
    dialogs: Dialog[],
  ): Promise<void> {
    const now = Date.now();
    const discovered = await Promise.all(
      dialogs
        .filter((dialog) => dialog.isChannel || dialog.isGroup)
        .map(async (dialog) => {
          const channel = dialog.entity as Api.Channel;
          if (!isEligibleDiscoveredChannel(channel)) return null;

          // This uses the same complete Telegram fact calculation as runtime
          // hydration. Discovery must never mark a restricted, left, private,
          // forbidden, broadcast, or write-restricted dialog as sendable.
          const facts = await getTelegramChannelLiveFacts(
            { getEntity: async () => channel },
            { channelId: channel.id, entity: channel },
          );
          // `private` (only from a ChannelForbidden entity) and `left` are THIS account's access, not
          // a channel fact: such a dialog must not write the shared doc (it closed the channel for
          // every account; 2026-10-04: 342 of 1,700 "private" channels were promoted afterwards).
          if (!facts || facts.private || facts.left) {
            return null;
          }

          return {
            channelId: facts.channelId,
            canSendMsgs: facts.canSendMsgs,
            private: false,
            forbidden: facts.forbidden,
            lastHydrationStatus: 'success',
            lastHydrationReason: facts.canSendMsgs ? 'live_sendable' : 'live_unsendable',
            lastHydratedAt: now,
            lastLiveCheckedAt: now,
            participantsCount: facts.participantsCount,
            accessHash: channel.accessHash?.toString(),
            title: facts.title ?? '',
            broadcast: facts.broadcast,
            megagroup: facts.megagroup,
            username: facts.username ?? '',
          };
        }),
    );
    const observedChannels = discovered.filter((channel): channel is NonNullable<typeof channel> => channel !== null);

    if (!observedChannels.length) return;

    // Preserve the discovery policy for new records: only sufficiently large,
    // live-sendable channels enter the pool. Existing records are also refreshed
    // when they are currently unsendable so canSendMsgs converges in both
    // directions without inflating the inventory with new rejected dialogs.
    const observedIds = observedChannels.map((channel) => channel.channelId);
    const [knownActiveIds, knownChannelIds] = await Promise.all([
      this.activeChannelsService.findExistingChannelIds(observedIds),
      this.channelsService.findExistingChannelIds(observedIds),
    ]);
    const knownActiveIdSet = new Set(knownActiveIds);
    const knownChannelIdSet = new Set(knownChannelIds);
    const isNewSendableChannel = (channel: (typeof observedChannels)[number]) =>
      channel.canSendMsgs && (channel.participantsCount ?? 0) > 50;
    const activeChannelUpdates = observedChannels.filter((channel) =>
      isNewSendableChannel(channel) || knownActiveIdSet.has(channel.channelId),
    );
    const channelUpdates = observedChannels.filter((channel) =>
      isNewSendableChannel(channel) || knownChannelIdSet.has(channel.channelId),
    );

    if (!activeChannelUpdates.length && !channelUpdates.length) return;
    await Promise.all([
      channelUpdates.length ? this.channelsService.createMultiple(channelUpdates) : Promise.resolve(),
      activeChannelUpdates.length ? this.activeChannelsService.createMultiple(activeChannelUpdates) : Promise.resolve(),
    ]);
  }
}
