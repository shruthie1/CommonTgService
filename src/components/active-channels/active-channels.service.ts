import { PromoteMsgsService } from '../promote-msgs/promote-msgs.service';
import { BadRequestException, Inject, Injectable, InternalServerErrorException, Logger, forwardRef } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage } from 'mongoose';
import { CreateActiveChannelDto } from './dto/create-active-channel.dto';
import { UpdateActiveChannelDto } from './dto/update-active-channel.dto';
import { ActiveChannel, ActiveChannelDocument } from './schemas/active-channel.schema';
import { parseError } from '../../utils/parseError';
import { sendBotNotice } from '../../utils/bot-notice';
import { getBotsServiceInstance } from '../../utils';
import { defaultMessages } from '../../utils/common';
import { ChannelCategory } from '../bots';
import {
  BAN_GUARDED_FIELDS,
  buildDurableChannelUpsertPipeline,
  castUpdateFields,
  guardedChangeRefused,
  isOperatorBan,
  keepOnOperatorBan,
} from '../../utils/telegram-utils/durable-channel-upsert';
import { normalizeTelegramChannelId } from '../../utils/telegram-utils/channel-live-facts';
import { ChannelIntelligenceReadService } from './channel-intelligence-read.service';
import { CHANNEL_SUPPLY } from '../shared/channel-supply';

@Injectable()
export class ActiveChannelsService {
  private readonly DEFAULT_LIMIT = 50;
  private readonly DEFAULT_SKIP = 0;
  private readonly MIN_PARTICIPANTS_COUNT = 600;
  /** Title/username words that mark a channel off-topic for joins (case-insensitive substrings). */
  private static readonly JOIN_NEGATIVE_KEYWORDS: readonly string[] = [
    'online', 'realestat', 'propert', 'freefire', 'bgmi', 'promo', 'agent', 'board', 'design',
    'realt', 'clas', 'PROFIT', 'wholesale', 'retail', 'topper', 'exam', 'motivat', 'medico',
    'shop', 'follower', 'insta', 'traini', 'cms', 'cma', 'subject', 'currency', 'color', 'amity',
    'game', 'gamin', 'like', 'earn', 'popcorn', 'TANISHUV', 'bitcoin', 'crypto', 'mall', 'work',
    'folio', 'health', 'civil', 'win', 'casino', 'promot', 'english', 'invest', 'fix', 'money',
    'book', 'anim', 'angime', 'support', 'cinema', 'bet', 'predic', 'study', 'youtube', 'sub',
    'open', 'trad', 'cric', 'quot', 'exch', 'movie', 'search', 'film', 'offer', 'ott', 'deal',
    'quiz', 'academ', 'insti', 'talkies', 'screen', 'series', 'webser', 'business', 'market',
    'trade', 'news', 'tech', 'education', 'learn', 'course', 'job', 'career', 'finance', 'stock',
    'shopify', 'ecommerce', 'advert', 'marketing', 'blog', 'vlog', 'tutorial', 'fitness', 'gym',
    'diet', 'travel', 'tour', 'hotel', 'food', 'recipe', 'fashion', 'style', 'beauty', 'music',
    'art', 'craft', 'event', 'party', 'ticket'
  ];
  private readonly logger = new Logger(ActiveChannelsService.name);
  private readonly writableFields = new Set([
    'title', 'username', 'participantsCount', 'accessHash', 'broadcast',
    'canSendMsgs', 'megagroup', 'availableMsgs', 'banned', 'bannedAt',
    'forbidden', 'private', 'reactRestricted', 'reactRestrictedAt',
    'clientsJoined', 'lastHydrationReason', 'lastHydrationStatus',
    'lastHydratedAt', 'lastLiveCheckedAt',
  ]);

  /**
   * Canonical channelId key for this collection — delegates to the shared
   * `normalizeTelegramChannelId` (strip a `-100` channel prefix, then any bare leading `-`, and
   * trim). Identical to tg-platform's `normalizeChannelId`, which both promote-clients and tg-aut
   * now use for the SAME activeChannels collection.
   *
   * WHY: every channelId-keyed read/write here previously used the caller's raw string. A caller
   * passing `-100123`, `-123`, `123` or a padded `" 123 "` would key four different documents for
   * one chat — with independent banned / canSendMsgs / availableMsgs state — and a normalized write
   * from one service would then be invisible to a raw read from another. All 142,823 existing docs
   * across activeChannels + channels are ALREADY stored normalized (verified: zero -100-prefixed,
   * zero bare-negative, zero padded), so applying this is purely defensive and cannot orphan data.
   */
  private channelKey(channelId: string | number): string {
    const raw = String(channelId ?? '').trim();
    // normalizeTelegramChannelId is a strict VALIDATOR — it returns '' for anything that isn't a
    // plain positive integer. Blanking the key here would silently retarget the write/read at a
    // different document, so we only adopt its output when it actually produced an id and
    // otherwise fall back to the prefix-stripped raw value (identical strip rules).
    return normalizeTelegramChannelId(raw) || raw.replace(/^-100/, '').replace(/^-/, '');
  }

  constructor(
    @InjectModel(ActiveChannel.name) private activeChannelModel: Model<ActiveChannelDocument>,
    // Unused since 2026-11-21 (inserts use insertTemplateIds); kept so the DI signature and its callers stay as they are.
    @Inject(forwardRef(() => PromoteMsgsService))
    private promoteMsgsService: PromoteMsgsService,
    private readonly channelIntelligenceReadService: ChannelIntelligenceReadService,
  ) { }

  // Auto-heal windows: a channel-level restriction is a transient signal, not a
  // permanent verdict. Clear it after the window so a one-off restriction (or a
  // false positive) doesn't keep a channel dead forever.
  private readonly REACT_RESTRICTED_HEAL_MS = 3 * 24 * 60 * 60 * 1000;  // 3 days

  /**
   * Clear time-expired channel-level restrictions so flagged channels can recover.
   *
   * The schema records `reactRestrictedAt` but nothing ever read it — meaning a channel marked
   * `reactRestricted` stayed dead permanently. This heals it once the window has elapsed
   * (REACT_RESTRICTED_HEAL_MS) so it's re-tried. Permanent flags (`banned`, `private`) are NOT touched.
   * (The old `tempBan` healing was removed — tempBan was a dead flag never set true.)
   */
  async autoHealChannels(): Promise<{ reactRestrictedHealed: number }> {
    const now = Date.now();
    const reactCutoff = new Date(now - this.REACT_RESTRICTED_HEAL_MS);

    // reactRestrictedAt is a Date; heal where it's older than the cutoff.
    const reactResult = await this.activeChannelModel.updateMany(
      { reactRestricted: true, reactRestrictedAt: { $ne: null, $lte: reactCutoff } },
      { $set: { reactRestricted: false, reactRestrictedAt: null, updatedAt: new Date() } },
    );

    const reactRestrictedHealed = reactResult.modifiedCount || 0;
    if (reactRestrictedHealed > 0) {
      this.logger.log(`Channel auto-heal: cleared reactRestricted on ${reactRestrictedHealed} channel(s)`);
    }
    return { reactRestrictedHealed };
  }

  async create(createActiveChannelDto: CreateActiveChannelDto): Promise<ActiveChannel> {
    try {
      if (!createActiveChannelDto.channelId) {
        throw new BadRequestException('Channel ID is required');
      }

      const createdChannel = new this.activeChannelModel({
        ...createActiveChannelDto,
        channelId: this.channelKey(createActiveChannelDto.channelId),
        availableMsgs: this.insertTemplateIds(),
        createdAt: new Date(),
      });

      return await createdChannel.save();
    } catch (error) {
      throw this.handleError(error, 'Failed to create channel');
    }
  }

  async createMultiple(createChannelDtos: Partial<CreateActiveChannelDto>[]): Promise<string> {
    try {
      if (!createChannelDtos?.length) {
        throw new BadRequestException('At least one channel DTO is required');
      }

      const bulkOps = createChannelDtos.map((dto) => {
        if (!dto.channelId) {
          throw new BadRequestException('Channel ID is required for all DTOs');
        }

        const setFields: Record<string, unknown> = { updatedAt: new Date() };
        this.copyDefinedFields(dto, setFields, [
          'title',
          'username',
          'participantsCount',
          'accessHash',
          'megagroup',
          'broadcast',
          'canSendMsgs',
          'reactRestricted',
          'lastHydrationReason',
          'lastHydrationStatus',
          'lastHydratedAt',
          'lastLiveCheckedAt',
        ]);
        // `private` is a live Telegram fact and is refreshed both ways.
        if (typeof dto.private === 'boolean') setFields.private = dto.private;
        // `forbidden` may be asserted but is never durable: a live "can send" observation clears it.
        if (dto.forbidden === true) setFields.forbidden = true;

        const defaults: Record<string, unknown> = { channelId: this.channelKey(dto.channelId),
          title: '',
          username: '',
          broadcast: false,
          canSendMsgs: false,
          participantsCount: 0,
          reactRestricted: false,
          // Insert-only ($ifNull): an existing [] stays "templates exhausted".
          availableMsgs: this.insertTemplateIds(),
          banned: dto.banned === true,
          bannedAt: dto.banned === true ? (dto.bannedAt ?? Date.now()) : null,
          // NOTE: `megagroup` is deliberately NOT defaulted here. It used to default to `true`,
          // which asserted "this is a supergroup" for a channel nobody had observed — and worse,
          // because the field was PRESENT the doc satisfied tg-platform's critical-field check and
          // therefore never re-hydrated, so the wrong value stuck forever. Leaving it absent makes
          // the doc legitimately "missing megagroup", so the promotion side self-heals it with the
          // real value on first encounter. The real value is still written whenever the caller
          // supplies it (copyDefinedFields above) — this only removes the invented default.
          private: false,
          forbidden: false,
          createdAt: new Date(),
        };

        return {
          updateOne: {
            filter: { channelId: this.channelKey(dto.channelId) },
            update: buildDurableChannelUpsertPipeline(setFields, defaults, dto),
            upsert: true,
          },
        };
      });

      await this.activeChannelModel.bulkWrite(bulkOps, { ordered: false });
      return `Successfully processed ${createChannelDtos.length} channels`;
    } catch (error) {
      throw this.handleError(error, 'Failed to create multiple channels');
    }
  }

  async findAll(): Promise<ActiveChannel[]> {
    try {
      return await this.activeChannelModel.find().lean().exec();
    } catch (error) {
      throw this.handleError(error, 'Failed to fetch all channels');
    }
  }

  async incrementClientsJoined(channelId: string): Promise<void> {
    try {
      await this.activeChannelModel.updateOne(
        { channelId: this.channelKey(channelId) },
        { $inc: { clientsJoined: 1 } }
      );
    } catch (error) {
      // Non-fatal — diversity scoring is best-effort
    }
  }

  async findOne(channelId: string): Promise<ActiveChannel | null> {
    try {
      if (!channelId) {
        throw new BadRequestException('Channel ID is required');
      }
      return await this.activeChannelModel.findOne({ channelId: this.channelKey(channelId) }).lean().exec();
    } catch (error) {
      throw this.handleError(error, 'Failed to fetch channel');
    }
  }

  /**
   * Returns the known subset of supplied IDs without loading the full shared
   * channel inventory. Discovery uses this to refresh a channel that became
   * unsendable, while avoiding creation of brand-new unsendable records.
   */
  async findExistingChannelIds(channelIds: string[]): Promise<string[]> {
    const ids = [...new Set(
      channelIds
        .filter((channelId) => typeof channelId === 'string' && channelId.trim())
        .map((channelId) => this.channelKey(channelId))
        .filter(Boolean),
    )];
    if (!ids.length) return [];
    const rows = await this.activeChannelModel
      .find({ channelId: { $in: ids } }, { channelId: 1, _id: 0 })
      .lean()
      .exec();
    return rows.map((row) => row.channelId).filter((channelId): channelId is string => Boolean(channelId));
  }

  async update(channelId: string, updateActiveChannelDto: UpdateActiveChannelDto): Promise<ActiveChannel | null> {
    try {
      delete updateActiveChannelDto["_id"]
      // Validate the normalized key: '  ' or '-100' normalize to '' and would target a blank-id row.
      const key = this.channelKey(channelId);
      if (!key) {
        throw new BadRequestException('Channel ID is required');
      }

      // Cast by the schema before any rule reads the values ('true' -> true), so the ban and
      // sendability rules below see exactly what is written. A pipeline skips Mongoose casting.
      const cleanDto: Record<string, any> = castUpdateFields(this.activeChannelModel, Object.fromEntries(
        Object.entries(updateActiveChannelDto).filter(
          ([key, value]) => value !== undefined && this.writableFields.has(key),
        )
      ));

      if (Object.keys(cleanDto).length === 0) {
        throw new BadRequestException('At least one field to update is required');
      }

      if (cleanDto.banned === true) {
        cleanDto.bannedAt = cleanDto.bannedAt ?? Date.now();
        cleanDto.canSendMsgs = false;
      } else if (cleanDto.banned === false) {
        // This explicit API update is the only supported unban path.
        cleanDto.bannedAt = null;
        // A fresh Telegram observation must restore sendability. The unban itself
        // never makes a channel selectable.
        cleanDto.canSendMsgs = false;
        cleanDto.lastHydrationStatus = 'needs_hydration';
        cleanDto.lastHydrationReason = 'operator_unbanned';
      }

      if (cleanDto.private === true || cleanDto.forbidden === true || cleanDto.broadcast === true) {
        cleanDto.canSendMsgs = false;
      }

      // Owner 2026-11-20: update an EXISTING row only, never upsert (rows are created by
      // create/createMultiple). One atomic pipeline write: the operator-ban guard is evaluated inside
      // the write against the stored row, not from an earlier read. Unless this call is the explicit
      // unban (banned === false), an operator-banned row keeps banned/bannedAt and canSendMsgs stays
      // false; every other field lands. Only an operator ban is durable; legacy banned/forbidden were
      // one account's view.
      const fields: Record<string, unknown> = { ...cleanDto, updatedAt: new Date() };
      const unban = cleanDto.banned === false;
      const set: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(fields)) {
        set[field] = !unban && BAN_GUARDED_FIELDS.has(field) ? keepOnOperatorBan(field, value) : { $literal: value };
      }
      const updated = await this.activeChannelModel
        .findOneAndUpdate(
          { channelId: key },
          [{ $set: set }],
          { returnDocument: 'after', lean: true, updatePipeline: true },
        )
        .exec();

      if (!updated) {
        this.logger.warn(`channel-update kind=no_row collection=activeChannels channel=${key.slice(-4)}`);
        return null;
      }
      if (!unban && isOperatorBan(updated) && guardedChangeRefused(cleanDto, updated)) {
        this.logger.warn(`channel-update kind=skip reason=banned collection=activeChannels channel=${key.slice(-4)}`);
      }
      return updated;
    } catch (error) {
      throw this.handleError(error, 'Failed to update channel');
    }
  }

  /**
   * Flag an existing channel as approval-only (a join returned INVITE_REQUEST_SENT). Never
   * upserts: a channel absent from this collection stays absent. Additive fields only.
   */
  async markJoinRequestRequired(channelId: string): Promise<void> {
    if (!channelId) return;
    await this.activeChannelModel
      .updateOne(
        { channelId: this.channelKey(channelId) },
        { $set: { joinRequestRequired: true, joinRequestSeenAt: new Date() } },
      )
      .exec();
  }

  async removeFromAvailableMsgs(channelId: string, msg: string): Promise<ActiveChannel | null> {
    try {
      if (!channelId || !msg) {
        throw new BadRequestException('Channel ID and message are required');
      }

      return await this.activeChannelModel
        .findOneAndUpdate(
          { channelId: this.channelKey(channelId) },
          { $pull: { availableMsgs: msg }, $set: { updatedAt: new Date() } },
          { returnDocument: 'after', lean: true }
        )
        .exec();
    } catch (error) {
      throw this.handleError(error, 'Failed to remove message from available messages');
    }
  }

  async addToAvailableMsgs(channelId: string, msg: string): Promise<ActiveChannel | null> {
    try {
      if (!channelId || !msg) {
        throw new BadRequestException('Channel ID and message are required');
      }

      return await this.activeChannelModel
        .findOneAndUpdate(
          { channelId: this.channelKey(channelId) },
          { $addToSet: { availableMsgs: msg }, $set: { updatedAt: new Date() } },
          { returnDocument: 'after', lean: true }
        )
        .exec();
    } catch (error) {
      throw this.handleError(error, 'Failed to add message to available messages');
    }
  }

  /** Deletes the one row with this exact channelId; true when a row was deleted. */
  async remove(channelId: string): Promise<boolean> {
    try {
      // Validate the normalized key, not the raw input: '  ' or '-100' normalize to '' and would
      // otherwise target a row whose channelId is empty.
      const key = this.channelKey(channelId);
      if (!key) {
        throw new BadRequestException('Channel ID is required');
      }

      const botsService = getBotsServiceInstance();
      if (botsService) {
        await botsService.sendMessageByCategory(
          ChannelCategory.PROM_LOGS2,
          { title: 'Removing channel', fields: [{ label: 'Channel', value: channelId }] },
        );
      }

      const deleted = await this.activeChannelModel.findOneAndDelete({ channelId: key }).exec();
      return Boolean(deleted);
    } catch (error) {
      throw this.handleError(error, 'Failed to remove channel');
    }
  }

  async search(filter: any): Promise<ActiveChannel[]> {
    try {
      if (!filter || Object.keys(filter).length === 0) {
        throw new BadRequestException('Search filter is required');
      }

      const normalizedFilter: Record<string, unknown> = { ...filter };

      // Guard against NoSQL operator injection: this endpoint takes a raw query object, so
      // an attacker could pass ?title[$ne]= or {$where:...} to bypass the filter / dump the
      // collection. Only allow flat scalar equality — reject $-prefixed keys and object/array
      // values (which is where operators like $ne/$gt/$regex/$where live).
      for (const [key, value] of Object.entries(normalizedFilter)) {
        if (key.startsWith('$')) {
          throw new BadRequestException(`Invalid search field: ${key}`);
        }
        if (value !== null && typeof value === 'object') {
          throw new BadRequestException(`Invalid search value for field: ${key}`);
        }
      }

      return await this.activeChannelModel.find(normalizedFilter).lean().exec();
    } catch (error) {
      throw this.handleError(error, 'Failed to search channels');
    }
  }

  /**
   * opts.excludeJoinRequestRequired: leave out approval-only channels (joinRequestRequired: true). Buffer joins
   * pass it (2026-12-04): a join request never adds a channel and ends that account's turn.
   */
  async getActiveChannels(
    limit = this.DEFAULT_LIMIT,
    skip = this.DEFAULT_SKIP,
    notIds: string[] = [],
    opts: { excludeJoinRequestRequired?: boolean } = {},
  ): Promise<ActiveChannel[]> {
    try {
      if (limit <= 0) return [];
      const queryLimit = Math.min(Math.max(limit * 3, limit), 100);

      const query = this.buildJoinBaseQuery(notIds, opts);

      const prior = await this.channelIntelligenceReadService.getFleetPrior();

      // Hard channelIntelligence exclusion is applied inside the conversion-aware
      // pipeline. The legacy deletion-rate $match on activeChannels.successMsgCount/
      // deletedCount has been removed — those fields are migrated off activeChannels
      // and no longer written.
      const buildPipeline = (sortStages: PipelineStage[]): PipelineStage[] => [
        { $match: query },
        ...sortStages,
        { $sort: { sortScore: -1 } },
        { $skip: skip },
        { $limit: queryLimit },
        { $project: { sortScore: 0 } },
      ];

      let results: ActiveChannel[];
      let usedRandomFallback = false;
      try {
        // Conversion-aware, stateless sort (spec 2026-08-01): random × conversionWeight ×
        // sendQualityWeight, both shrunk toward the live fleet prior. Replaces the old
        // reactRestricted/clientsJoined weighting.
        const pipeline = buildPipeline(this.channelIntelligenceReadService.buildConversionAwareSortStages(prior));
        results = await this.activeChannelModel.aggregate<ActiveChannel>(pipeline, { allowDiskUse: true }).exec();
      } catch (sortError) {
        // Fail-open (spec 2026-08-01, Error handling): if the conversion-aware aggregation
        // (its cross-collection $lookup) errors, degrade to random-only selection rather than
        // starving the join pipeline. Never let the tilt block joins.
        // error-level (not warn): a PERSISTENT fallback = the whole feature is silently off
        // fleet-wide (random selection, no conversion tilt) — an operator needs to see this.
        this.logger.error(
          `Conversion-aware sort failed — falling back to RANDOM-ONLY selection (conversion tilt disabled this query): ${sortError instanceof Error ? sortError.message : sortError}`,
        );
        const fallbackPipeline = buildPipeline(this.channelIntelligenceReadService.buildRandomOnlySortStages());
        results = await this.activeChannelModel.aggregate<ActiveChannel>(fallbackPipeline, { allowDiskUse: true }).exec();
        usedRandomFallback = true;
      }

      // The random fallback intentionally avoids the lookup that failed above, so
      // run the same hard exclusion as a separate fail-open safety gate only here.
      if (usedRandomFallback && results.length) {
        const candidateIds = results
          .map((channel) => channel.channelId)
          .filter((channelId): channelId is string => Boolean(channelId));
        let excludedIds: Set<string> = new Set();
        try {
          excludedIds = await this.channelIntelligenceReadService.getExcludedChannelIds(candidateIds);
        } catch (excludeError) {
          this.logger.warn(
            `getExcludedChannelIds failed, skipping exclusion (fail-open): ${excludeError instanceof Error ? excludeError.message : excludeError}`,
          );
        }
        if (excludedIds.size) {
          return results
            .filter((channel) => !excludedIds.has(String(channel.channelId)))
            .slice(0, limit);
        }
      }

      return results.slice(0, limit);
    } catch (error) {
      throw this.handleError(error, 'Failed to fetch active channels');
    }
  }

  /** The joinable-channel filter shared by every join selection (getActiveChannels, getChannelSupplyCandidates). */
  private buildJoinBaseQuery(notIds: string[], opts: { excludeJoinRequestRequired?: boolean } = {}): Record<string, unknown> {
    const negativePattern = ActiveChannelsService.JOIN_NEGATIVE_KEYWORDS.join('|');
    return {
      $and: [
        {
          title: {
            $exists: true,
            $type: 'string',
            $not: { $regex: negativePattern, $options: 'i' },
          },
        },
        {
          username: {
            $exists: true,
            $type: 'string',
            $ne: '',
            $not: { $regex: negativePattern, $options: 'i' },
          },
        },
        {
          channelId: { $nin: notIds },
          participantsCount: { $gt: this.MIN_PARTICIPANTS_COUNT },
          canSendMsgs: true,
          banned: { $ne: true },
          forbidden: { $ne: true },
          private: { $ne: true },
          broadcast: { $ne: true },
          ...(opts.excludeJoinRequestRequired ? { joinRequestRequired: { $ne: true } } : {}),
        },
      ],
    };
  }

  /**
   * Channel supply join candidates (shared/channel-supply): idle strong channels to rejoin first, at most
   * CHANNEL_SUPPLY.REJOIN_PER_BATCH of them, then untried / low-try channels, random within each tier,
   * `limit` in all. Same joinable filter as getActiveChannels. Throws on a query error (no random
   * fallback: the caller skips supply for that mobile this run).
   */
  async getChannelSupplyCandidates(
    limit: number,
    notIds: string[] = [],
    nowMs: number = Date.now(),
    minParticipants = 0,
  ): Promise<{ channels: ActiveChannel[]; rejoin: number; untried: number }> {
    const size = Math.max(0, Math.floor(limit));
    if (size === 0) return { channels: [], rejoin: 0, untried: 0 };
    const rejoinCap = Math.min(CHANNEL_SUPPLY.REJOIN_PER_BATCH, size);
    const tier = (value: 0 | 1, max: number): PipelineStage.FacetPipelineStage[] => [
      { $match: { _supplyTier: value } },
      { $addFields: { _r: { $rand: {} } } },
      { $sort: { _r: 1 } },
      { $limit: max },
      { $project: { _r: 0, _supplyTier: 0 } },
    ];
    const [row] = await this.activeChannelModel.aggregate<{ rejoin: ActiveChannel[]; untried: ActiveChannel[] }>([
      { $match: this.buildJoinBaseQuery(notIds) },
      ...(minParticipants > 0 ? [{ $match: { participantsCount: { $gte: minParticipants } } }] : []),
      ...this.channelIntelligenceReadService.buildSupplyTierStages(nowMs),
      { $facet: { rejoin: tier(0, rejoinCap), untried: tier(1, size) } },
    ], { allowDiskUse: true }).exec();
    const rejoin = (row?.rejoin ?? []).slice(0, rejoinCap);
    const untried = (row?.untried ?? []).slice(0, size - rejoin.length);
    return { channels: [...rejoin, ...untried], rejoin: rejoin.length, untried: untried.length };
  }

  /**
   * The part of a pool promote actually uses: the `size` largest channels by participantsCount (MIRROR of
   * tg-platform selectParticipantShortlist, which reads live counts; this reads the stored ones, missing =
   * 0), and `floor`, the participants of the smallest one kept (0 when the whole pool fits). Throws on read error.
   */
  async runtimeShortlist(ids: string[], size: number = CHANNEL_SUPPLY.RUNTIME_SHORTLIST): Promise<{ ids: string[]; floor: number }> {
    if (ids.length <= size) return { ids, floor: 0 };
    const rows = await this.activeChannelModel
      .find({ channelId: { $in: ids } }, { channelId: 1, participantsCount: 1, _id: 0 })
      .read('secondaryPreferred')
      .lean()
      .exec();
    const count = new Map<string, number>();
    for (const row of rows as Array<{ channelId?: unknown; participantsCount?: unknown }>) {
      const n = Number(row.participantsCount);
      count.set(String(row.channelId), Number.isFinite(n) ? n : 0);
    }
    const kept = [...ids].sort((a, b) => (count.get(b) ?? 0) - (count.get(a) ?? 0)).slice(0, size);
    return { ids: kept, floor: count.get(kept[kept.length - 1]) ?? 0 };
  }

  /** Low-try channels in a mobile's pool (ChannelIntelligenceReadService.countLowTryChannels). */
  async countLowTryChannels(channelIds: string[], nowMs: number = Date.now()): Promise<number> {
    return this.channelIntelligenceReadService.countLowTryChannels(channelIds, nowMs);
  }

  private copyDefinedFields(
    source: Partial<CreateActiveChannelDto>,
    target: Record<string, unknown>,
    fields: Array<keyof CreateActiveChannelDto>,
  ): void {
    for (const field of fields) {
      if (source[field] !== undefined) {
        target[field] = source[field];
      }
    }
  }

  async analytics(): Promise<Record<string, any>> {
    const [result] = await this.activeChannelModel.aggregate([
      {
        $facet: {
          // ── Overall counts ──
          overview: [
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                canSend: { $sum: { $cond: [{ $eq: ['$canSendMsgs', true] }, 1, 0] } },
                unsendable: { $sum: { $cond: [
                  { $and: [
                    { $ne: ['$canSendMsgs', true] },
                    { $ne: ['$banned', true] },
                    { $ne: ['$forbidden', true] },
                    { $ne: ['$private', true] },
                    { $ne: ['$broadcast', true] },
                  ] },
                  1,
                  0,
                ] } },
                banned: { $sum: { $cond: [{ $eq: ['$banned', true] }, 1, 0] } },
                forbidden: { $sum: { $cond: [{ $eq: ['$forbidden', true] }, 1, 0] } },
                reactRestricted: { $sum: { $cond: [{ $eq: ['$reactRestricted', true] }, 1, 0] } },
                isPrivate: { $sum: { $cond: [{ $eq: ['$private', true] }, 1, 0] } },
                broadcast: { $sum: { $cond: [{ $eq: ['$broadcast', true] }, 1, 0] } },
                megagroup: { $sum: { $cond: [{ $eq: ['$megagroup', true] }, 1, 0] } },
                withUsername: { $sum: { $cond: [{ $and: [{ $ne: ['$username', null] }, { $ne: ['$username', ''] }] }, 1, 0] } },
              },
            },
          ],
          // ── Participant stats ──
          participantStats: [
            {
              $group: {
                _id: null,
                totalParticipants: { $sum: { $ifNull: ['$participantsCount', 0] } },
                avgParticipants: { $avg: { $ifNull: ['$participantsCount', 0] } },
                maxParticipants: { $max: { $ifNull: ['$participantsCount', 0] } },
                above10k: { $sum: { $cond: [{ $gte: [{ $ifNull: ['$participantsCount', 0] }, 10000] }, 1, 0] } },
                above1k: { $sum: { $cond: [{ $gte: [{ $ifNull: ['$participantsCount', 0] }, 1000] }, 1, 0] } },
                below600: { $sum: { $cond: [{ $lt: [{ $ifNull: ['$participantsCount', 0] }, 600] }, 1, 0] } },
              },
            },
          ],
          // ── Promo coverage ──
          promoCoverage: [
            {
              $group: {
                _id: null,
                withPromos: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ['$availableMsgs', []] } }, 0] }, 1, 0] } },
                exhausted: { $sum: { $cond: [{ $eq: [{ $size: { $ifNull: ['$availableMsgs', []] } }, 0] }, 1, 0] } },
                avgPromoCount: { $avg: { $size: { $ifNull: ['$availableMsgs', []] } } },
                totalPromos: { $sum: { $size: { $ifNull: ['$availableMsgs', []] } } },
              },
            },
          ],
          // ── Top by participants ──
          topByParticipants: [
            { $sort: { participantsCount: -1 } },
            { $limit: 10 },
            { $project: { channelId: 1, title: 1, username: 1, participantsCount: 1, canSendMsgs: 1, banned: 1 } },
          ],
        },
      },
    ]).allowDiskUse(true).exec();

    const overview = result.overview[0] || {};
    const partStats = result.participantStats[0] || {};
    const promoCov = result.promoCoverage[0] || {};

    // Message-outcome analytics (Message Performance / Restriction Analysis / Success Rate
    // Distribution / Top by Success|Failure|Deleted) moved to channelIntelligence when the
    // corresponding activeChannels counters were dropped (CMS commit 206967c1). Sourced
    // read-only via ChannelIntelligenceReadService; fails open to zeroed stats on error so this
    // sibling-service read can never break the rest of `analytics()`.
    const outcomeAnalytics = await this.channelIntelligenceReadService.getOutcomeAnalytics();

    return {
      overview: {
        total: overview.total || 0,
        canSend: overview.canSend || 0,
        unsendable: overview.unsendable || 0,
        banned: overview.banned || 0,
        forbidden: overview.forbidden || 0,
        reactRestricted: overview.reactRestricted || 0,
        private: overview.isPrivate || 0,
        broadcast: overview.broadcast || 0,
        megagroup: overview.megagroup || 0,
        withUsername: overview.withUsername || 0,
      },
      messages: outcomeAnalytics.messageStats,
      participants: {
        total: partStats.totalParticipants || 0,
        average: Math.round(partStats.avgParticipants || 0),
        max: partStats.maxParticipants || 0,
        above10k: partStats.above10k || 0,
        above1k: partStats.above1k || 0,
        below600: partStats.below600 || 0,
      },
      restrictions: outcomeAnalytics.restrictionStats,
      promos: {
        withPromos: promoCov.withPromos || 0,
        exhausted: promoCov.exhausted || 0,
        avgPromoCount: Math.round((promoCov.avgPromoCount || 0) * 10) / 10,
        totalPromos: promoCov.totalPromos || 0,
      },
      successRateDistribution: outcomeAnalytics.successRateDistribution,
      topBySuccess: outcomeAnalytics.topBySuccess,
      topByFailure: outcomeAnalytics.topByFailure,
      topByDeleted: outcomeAnalytics.topByDeleted,
      topByParticipants: result.topByParticipants || [],
    };
  }

  async paginated(options: {
    page?: number;
    limit?: number;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
    search?: string;
    filter?: string;
  }): Promise<{
    channels: ActiveChannel[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const {
      page = 1,
      limit = 50,
      sortBy = 'participantsCount',
      sortOrder = 'desc',
      search,
      filter = 'all',
    } = options;

    const pageNum = Math.max(1, Math.floor(page));
    const limitNum = Math.min(Math.max(1, Math.floor(limit)), 200);
    const skip = (pageNum - 1) * limitNum;

    const query: any = {};

    if (filter === 'can_send') { query.canSendMsgs = true; query.banned = { $ne: true }; query.forbidden = { $ne: true }; query.private = { $ne: true }; query.broadcast = { $ne: true }; }
    else if (filter === 'banned') { query.$or = [{ banned: true }, { forbidden: true }]; }
    else if (filter === 'unsendable') {
      query.canSendMsgs = { $ne: true };
      query.banned = { $ne: true };
      query.forbidden = { $ne: true };
      query.private = { $ne: true };
      query.broadcast = { $ne: true };
    }
    else if (filter === 'exhausted') { query.$expr = { $eq: [{ $size: { $ifNull: ['$availableMsgs', []] } }, 0] }; }
    // REMOVED 'high_deleted' filter — deletedCount dropped from activeChannels (moved to
    // channelIntelligence). An unrecognized filter value falls through to 'all' (no-op), matching
    // existing behavior for any other unknown filter string.

    if (search?.trim()) {
      const q = search.trim();
      // Escape regex metacharacters so the term is matched literally (no ReDoS / wildcard over-match).
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchOr = [
        { title: { $regex: escaped, $options: 'i' } },
        { username: { $regex: escaped, $options: 'i' } },
        { channelId: q },
      ];
      // A filter (e.g. 'banned') may already have set query.$or. Don't overwrite it — combine
      // both $or groups under $and so the filter constraint is preserved alongside the search.
      if (query.$or) {
        query.$and = [{ $or: query.$or }, { $or: searchOr }];
        delete query.$or;
      } else {
        query.$or = searchOr;
      }
    }

    const total = await this.activeChannelModel.countDocuments(query).exec();
    const totalPages = Math.ceil(total / limitNum);

    if (total === 0) {
      return { channels: [], total: 0, page: pageNum, limit: limitNum, totalPages: 0 };
    }

    const sort: Record<string, 1 | -1> = { [sortBy]: sortOrder === 'asc' ? 1 : -1 };

    const channels = await this.activeChannelModel
      .find(query)
      .sort(sort)
      .skip(skip)
      .limit(limitNum)
      .lean()
      .exec();

    return { channels: channels as ActiveChannel[], total, page: pageNum, limit: limitNum, totalPages };
  }

  async executeQuery(query: any, sort?: any, limit?: number, skip?: number): Promise<ActiveChannel[]> {
    try {
      if (!query || Object.keys(query).length === 0) {
        throw new BadRequestException('Query is required');
      }

      const queryExec = this.activeChannelModel.find(query).lean();

      if (sort && Object.keys(sort).length > 0) {
        queryExec.sort(sort);
      }

      if (limit && limit > 0) {
        queryExec.limit(limit);
      }

      if (skip && skip >= 0) {
        queryExec.skip(skip);
      }

      return await queryExec.exec();
    } catch (error) {
      throw this.handleError(error, 'Failed to execute query');
    }
  }

  // NOTE: freeformDeletedCount/followUpDeletedCount were dropped from the schema (moved to
  // channelIntelligence); this maintenance job is called on a schedule (scheduled-jobs.service.ts)
  // and is kept as a no-op ping (notification only) rather than removed, so the cron wiring and
  // call site are undisturbed.
  async resetMessageDeletionCounters(): Promise<void> {
    try {
      await sendBotNotice('notif', { title: 'Maintenance', summary: 'Reset message deletion counters' });
      await this.activeChannelModel.updateMany(
        { banned: false },
        { $set: { updatedAt: new Date() } }
      );
    } catch (error) {
      throw this.handleError(error, 'Failed to reset message deletion counters');
    }
  }

  async resetAvailableMsgs(): Promise<void> {
    try {
      await sendBotNotice('notif', { title: 'Maintenance', summary: 'Reset available messages' });
      const availableMsgs = this.insertTemplateIds();

      await this.activeChannelModel.updateMany(
        {
          $expr: {
            $lt: [{ $size: { $ifNull: ['$availableMsgs', []] } }, 5],
          },
        },
        {
          $set: {
            availableMsgs,
            updatedAt: new Date(),
          },
        }
      );
    } catch (error) {
      throw this.handleError(error, 'Failed to reset available messages');
    }
  }

  async updateBannedChannels(): Promise<void> {
    try {
      await sendBotNotice('notif', { title: 'Maintenance', summary: 'Update banned channels' });
      await this.activeChannelModel.updateMany(
        { $or: [{ banned: true }, { private: true }] },
        {
          $set: {
            updatedAt: new Date(),
          },
        }
      );
    } catch (error) {
      throw this.handleError(error, 'Failed to update banned channels');
    }
  }

  /**
   * The one template-id list every activeChannels insert uses (owner 2026-11-21): `defaultMessages` ("1".."21"),
   * the same ids tg-platform inserts (tg-db ACTIVE_CHANNEL_MESSAGE_IDS). It used to come from the promoteMsgs keys,
   * and createMultiple inserted [], so a CMS-created row started "exhausted". A fresh copy per call.
   */
  private insertTemplateIds(): string[] {
    return [...defaultMessages];
  }

  private handleError(error: any, message: string): Error {
    parseError(error, message);
    if (error instanceof BadRequestException) {
      return error;
    }
    return new InternalServerErrorException(`${message}: ${error.message}`);
  }
}
