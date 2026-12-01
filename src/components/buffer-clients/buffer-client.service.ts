import { ChannelsService } from '../channels/channels.service';
import { Channel } from '../channels/schemas/channel.schema';
import { ActiveChannel } from '../active-channels';
import {
    BadRequestException,
    ConflictException,
    HttpException,
    Inject,
    Injectable,
    InternalServerErrorException,
    NotFoundException,
    forwardRef,
    Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { JOIN_REQUEST_MODEL_NAME, type JoinRequestDocument } from '../join-requests/join-request.schema';
import { ClientSession, Model } from 'mongoose';
import { CreateBufferClientDto } from './dto/create-buffer-client.dto';
import {
    BufferClient,
    BufferClientDocument,
    buildSpamEligibleFilter,
    HARSH_RECHECK_AFTER_MS,
} from './schemas/buffer-client.schema';
import { TelegramService } from '../Telegram/Telegram.service';
import { sleep } from 'telegram/Helpers';
import { Api, TelegramClient } from 'telegram';
import { UsersService } from '../users/users.service';
import { ActiveChannelsService } from '../active-channels/active-channels.service';
import { ClientService } from '../clients/client.service';
import { UpdateBufferClientDto } from './dto/update-buffer-client.dto';
import { PromoteClientService } from '../promote-clients/promote-client.service';
import { parseError } from '../../utils/parseError';
import { buildCheckSummaryNotification, type CheckEntry } from '../shared/check-summary-notification';
import { sendBotNotice } from '../../utils/bot-notice';
import { currentNoticeBatch, eventsToTable, runWithNoticeBatch, sendNoticeBatched } from '../../utils/notice-batch';
import { connectionManager } from '../Telegram/utils/connection-manager';
import TelegramManager from '../Telegram/TelegramManager';
import { SessionService } from '../session-manager';
import { SearchBufferClientDto } from './dto/search-buffer-client.dto';
import { channelInfo } from '../../utils/telegram-utils/channelinfo';
import { Client } from '../clients';
import isPermanentError from '../../utils/isPermanentError';
import { PersonaPool, PersonaAssignment, generateCandidateCombinations, personaKey } from '../../utils/persona-assignment';
import { nameMatchesAssignment, lastNameMatches } from '../../utils/homoglyph-normalizer';
import { BotsService, ChannelCategory } from '../bots';
import {
    BaseClientUpdate,
    BaseClientUpdateOptions,
    BaseClientService,
    type WarmupRunContext,
    ClientStatusType,
    ClientConfig,
    WindowNeed,
    performOrganicActivity,
    WarmupPhase,
    getWarmupPhaseAction,
    calculateWarmupPriority,
} from '../shared/base-client.service';
import { ClientHelperUtils } from '../shared/client-helper.utils';
import { getWarmupActionDueAt, isWarmupSlotAction, type WarmupAction } from '../shared/warmup-phases';
import { withEnrollmentLock } from '../shared/enrollment-lock';
import { accountHealthCollectionOf, recordAccountHealthSoon } from '../shared/account-health';
import { describeClaimHolder, POOL_CLAIM_BODY_MAX_TIME_MS, POOL_CLAIM_INSERT_OPTIONS, withPoolClaim } from '../shared/onboarding/pool-claim';
import { BUFFER_PROFILE, ONBOARDING_PACING, isHealthyForLegacyCap } from '../shared/onboarding/pool-profile';
import { enrolPoolClientFromUser, type EnrolmentPort } from '../shared/onboarding/enrolment';
import { setAsPoolClient, type SetAsPort } from '../shared/onboarding/set-as';
import { buildEnrolmentExclusions, enrolmentEligibilityFilter, runEnrolmentBatch } from '../shared/onboarding/candidate-source';
import type { AvailabilityNeeds } from '../shared/base-client.service';
import {
    ACCOUNT_HEALTH_READ_COLLECTION, accountFacetReadCollectionOf, accountFacetReadMode, poolHealthFields, resolveAccountHealthViews,
    type AccountHealthPoolFields, type AccountHealthView,
} from '../shared/account-facet-read';
import {
    allocateByNeed,
    BufferSupplyConfig,
    BufferSupplyConfigResult,
    CapClassifiableDoc,
    CapCountedKind,
    CapExclusionReason,
    classifyBufferForCap,
    classifyOptionsFromConfig,
    computeClientSupplyTarget,
    computeFleetEnrollmentBudget,
    engineWeeklyCeiling,
    LEGACY_HEALTHY_CAP,
    readBufferSupplyConfig,
} from './buffer-supply';
import { maskMobile } from '../monitor/monitor-util';
import { poolClientDeleteLine } from '../shared/pool-client-delete-log';

type ClientCount = { _id: string; count: number };
type EnrollmentDecision = {
    clientId: string;
    /** Dynamic mode: usable accounts only (owner 2026-11-08). Legacy: the old healthy count. */
    healthyCount: number;
    /** Everything the client holds against its cap: usable + limited_soon + warming (dynamic); = healthyCount in legacy. */
    heldCount: number;
    healthyCap: number;
    remainingCapacity: number;
    readyActive: number;
    warmingPipeline: number;
    totalActive: number;
    totalNeeded: number;
    calculationReason: string;
    priority: number;
    replenishmentWindows: WindowNeed[];
    shortTermWindows: WindowNeed[];
    supply?: Record<string, unknown>;
    wouldEnroll?: number;
    cappedReason?: string | null;
    blockedReason?: string;
};
type BufferSupplyPlanEntry = {
    clientId: string;
    /** Supply: usable accounts only in dynamic mode (owner 2026-11-08); the old healthy count in legacy. */
    counted: number;
    /** Per-client accumulation against the cap: usable + limited_soon + pipeline (dynamic); = counted in legacy. */
    held: number;
    countedByKind: Record<CapCountedKind, number>;
    excluded: Partial<Record<CapExclusionReason, number>>;
    /** Graduated mobiles without a trusted SpamBot verdict (never checked / stale free). */
    needsSpamCheck: string[];
    consumed: number;
    ratePerDay: number;
    target: number;
    cap: number;
    windowNeed: number;
    need: number;
    allocated: number;
    priority: number;
    reason: string;
    availability: AvailabilityNeeds;
};
export type BufferSupplyPlan = {
    mode: BufferSupplyConfig['mode'];
    invalidConfig: string[];
    config: BufferSupplyConfig;
    fleet: {
        budget: number;
        weeklyRemaining: number | null;
        pipelineCapacity: number | null;
        pipelineRemaining: number | null;
        enrolledLast7d: number | null;
        fleetWarming: number | null;
        weeklyCeiling: number | null;
    };
    entries: BufferSupplyPlanEntry[];
    countedPerClient: Map<string, number>;
    /** What bounds new enrolments per client (cap - held); passed to the enrolment batch cap check. */
    heldPerClient: Map<string, number>;
    capPerClient: Map<string, number>;
};
type ClientNeed = { clientId: string; totalNeeded: number; priority: number };
type Allocation = { clientId: string; allocated: number; priority: number };
type BufferClientQuery = Record<string, unknown>;
type WarmupDiagnosticEntry = {
    mobile: string;
    dbPhase: string;
    computedPhase: string;
    action: string;
    priority: number;
    failedAttempts: number;
    lastAttemptHoursAgo: number | null;
    processSkipReason: string | null;
    privacyDone: boolean;
    twoFADone: boolean;
    authsRemoved: boolean;
    channels: number;
    onCooldown: boolean;
    /** When the planned slot step became due (epoch ms); null for non-slot actions. */
    dueAt: number | null;
};
type WarmupSimulationEntry = Pick<WarmupDiagnosticEntry, 'mobile' | 'dbPhase' | 'computedPhase' | 'action' | 'priority'> & {
    isMutation: boolean;
    wouldConsumeSlot: boolean;
};
type WarmupSimulationSkip = { mobile: string; action: string; priority?: number; reason: string };

/** Review 7: the swap candidate was retired or re-sessioned between selection and the cutover commit. */
export class CandidateChangedException extends ConflictException {}

@Injectable()
export class BufferClientService extends BaseClientService<BufferClientDocument> {
    private readonly MAX_HEALTHY_BUFFER_CLIENTS_PER_CLIENT = BUFFER_PROFILE.legacyHealthyCap;
    private readyRotationInProgress = false;

    /** @deprecated Test compatibility alias: now reflects the warmup-check reentrancy flag
     *  (the global maintenance lock was removed). >0 means a warmup check is in progress. */
    private get checkingBufferClientsSince(): number {
        return this.isWarmupCheckProcessing ? 1 : 0;
    }

    private set checkingBufferClientsSince(value: number) {
        this.isWarmupCheckProcessing = value > 0;
    }

    private promoteClientService: PromoteClientService;

    constructor(
        @InjectModel('bufferClientModule')
        private bufferClientModel: Model<BufferClientDocument>,
        @Inject(forwardRef(() => TelegramService))
        telegramService: TelegramService,
        @Inject(forwardRef(() => UsersService))
        usersService: UsersService,
        @Inject(forwardRef(() => ActiveChannelsService))
        activeChannelsService: ActiveChannelsService,
        @Inject(forwardRef(() => ClientService))
        clientService: ClientService,
        @Inject(forwardRef(() => ChannelsService))
        channelsService: ChannelsService,
        @Inject(forwardRef(() => PromoteClientService))
        promoteClientServiceRef: PromoteClientService,
        @Inject(forwardRef(() => SessionService))
        sessionService: SessionService,
        botsService: BotsService,
        @Optional()
        @InjectModel(JOIN_REQUEST_MODEL_NAME)
        joinRequestModel?: Model<JoinRequestDocument>,
    ) {
        super(
            telegramService,
            usersService,
            activeChannelsService,
            clientService,
            channelsService,
            sessionService,
            botsService,
            BufferClientService.name,
        );
        this.promoteClientService = promoteClientServiceRef;
        this.joinRequestModel = joinRequestModel;
    }

    private isHealthyBufferClientForCap(doc: Partial<BufferClientDocument>, _now: number): boolean {
        return isHealthyForLegacyCap(doc, this.operationalFloor, this.MAX_FAILED_ATTEMPTS);
    }

    /** BUFFER_SUPPLY_* config (process.env = the Mongo configuration doc), fail-closed to legacy. */
    getBufferSupplyConfig(): BufferSupplyConfigResult {
        return readBufferSupplyConfig(
            process.env,
            engineWeeklyCeiling(this.MAX_SENSITIVE_ACTIONS_PER_CYCLE, this.WARMUP_RUNS_PER_DAY),
        );
    }

    /**
     * Per-client enrolment plan. Dynamic mode: count only usable-now-or-soon accounts
     * (classifyBufferForCap), size each client's target to its own recent swaps, and share the run's
     * enrolment budget (bounded by the warmup engine ceiling) by need. Legacy mode reproduces the
     * pre-2026-10-24 computation exactly (old cap counting, cap 20, window need, priority order).
     */
    async buildBufferSupplyPlan(clients: Array<Pick<Client, 'clientId'>>, now: number = Date.now()): Promise<BufferSupplyPlan> {
        const { config, invalid } = this.getBufferSupplyConfig();
        const operationalFloor = this.config.operationalChannelThreshold ?? 200;
        const classifyOptions = classifyOptionsFromConfig(config, operationalFloor, this.MAX_FAILED_ATTEMPTS);
        const assigned = await this.bufferClientModel
            .find(
                { clientId: { $exists: true, $ne: null }, status: 'active' },
                {
                    mobile: 1, clientId: 1, warmupPhase: 1, channels: 1, failedUpdateAttempts: 1, inUse: 1,
                    spamStatus: 1, limitedUntil: 1, spamCheckedAt: 1,
                },
            )
            .exec() as unknown as Array<CapClassifiableDoc & { mobile?: string; clientId?: string }>;
        // Reader R2 of the account split (S2; R1 is the projection above): classifyBufferForCap reads the spam fields
        // of these docs, or behind ACCOUNT_HEALTH_READ a newer accountHealth verdict (stale_free by its verdictAt).
        // Legacy counting reads no spam field, so it never reads accountHealth. off = no read, no extra await.
        const healthMode = config.mode === 'legacy' ? 'off' : accountFacetReadMode('health', 'R2');
        const healthViews = healthMode === 'off' ? null : await resolveAccountHealthViews(
            accountFacetReadCollectionOf(this.bufferClientModel, ACCOUNT_HEALTH_READ_COLLECTION), 'R2',
            assigned.map((doc) => ({ mobile: doc.mobile, doc: doc as AccountHealthPoolFields })), { mode: healthMode, logger: this.logger },
        );
        const healthByDoc = healthViews ? new Map<unknown, AccountHealthView>(assigned.map((doc, i) => [doc, healthViews[i]])) : null;

        const countedPerClient = new Map<string, number>();
        const heldPerClient = new Map<string, number>(); // usable + limited_soon + pipeline: per-client accumulation cap
        const capPerClient = new Map<string, number>();
        const perClient = new Map<string, {
            counted: Record<CapCountedKind, number>;
            excluded: Partial<Record<CapExclusionReason, number>>;
            needsSpamCheck: string[];
        }>();
        let fleetWarming = 0;
        for (const doc of assigned) {
            if (!doc.clientId) continue;
            let bucket = perClient.get(doc.clientId);
            if (!bucket) {
                bucket = { counted: { usable: 0, limited_soon: 0, pipeline: 0 }, excluded: {}, needsSpamCheck: [] };
                perClient.set(doc.clientId, bucket);
            }
            if (config.mode === 'legacy') {
                if (this.isHealthyBufferClientForCap(doc as Partial<BufferClientDocument>, now)) {
                    countedPerClient.set(doc.clientId, (countedPerClient.get(doc.clientId) || 0) + 1);
                    heldPerClient.set(doc.clientId, (heldPerClient.get(doc.clientId) || 0) + 1);
                }
                continue;
            }
            const health = healthByDoc?.get(doc);
            const verdict = classifyBufferForCap(
                health?.source === 'accountHealth'
                    ? { warmupPhase: doc.warmupPhase, channels: doc.channels, failedUpdateAttempts: doc.failedUpdateAttempts, inUse: doc.inUse, ...poolHealthFields(health) }
                    : doc,
                now,
                classifyOptions,
            );
            if ('kind' in verdict) {
                bucket.counted[verdict.kind] += 1;
                heldPerClient.set(doc.clientId, (heldPerClient.get(doc.clientId) || 0) + 1);
                // Owner 2026-11-08 (item 10): supply = usable accounts only. Limited and warming accounts are shown
                // separately and still count toward the per-client cap (held), so warming cannot pile up.
                if (verdict.kind === 'usable') countedPerClient.set(doc.clientId, (countedPerClient.get(doc.clientId) || 0) + 1);
                if (verdict.kind === 'pipeline') fleetWarming += 1;
            } else {
                const reason = verdict.reason;
                bucket.excluded[reason] = (bucket.excluded[reason] || 0) + 1;
                // Never-checked / stale-free graduates get their SpamBot check on the swap path
                // (setupClient probes every candidate without a fresh free verdict); listed so ops can see them.
                if ((reason === 'never_checked' || reason === 'stale_free') && doc.mobile) {
                    bucket.needsSpamCheck.push(doc.mobile);
                }
            }
        }

        const consumedPerClient = new Map<string, number>();
        let enrolledLast7d = 0;
        if (config.mode === 'dynamic') {
            const since = new Date(now - config.consumptionWindowDays * this.ONE_DAY_MS);
            // Swap-outs per client: setupClient stamps lastUsed on the replaced main whether it returns
            // to the pool or is inactivated, so any-status docs with a recent lastUsed = recent swaps.
            const consumedRows: ClientCount[] = await this.bufferClientModel.aggregate<ClientCount>([
                { $match: { clientId: { $exists: true, $ne: null }, lastUsed: { $gte: since } } },
                { $group: { _id: '$clientId', count: { $sum: 1 } } },
            ]);
            for (const row of consumedRows || []) consumedPerClient.set(row._id, row.count);
            enrolledLast7d = await this.bufferClientModel.countDocuments({ enrolledAt: { $gte: new Date(now - 7 * this.ONE_DAY_MS) } });
        }

        const entries: BufferSupplyPlanEntry[] = [];
        for (const client of clients) {
            const availability = await this.calculateAvailabilityBasedNeedsForCurrentState(client.clientId);
            const counted = countedPerClient.get(client.clientId) || 0;
            const held = heldPerClient.get(client.clientId) || 0;
            const bucket = perClient.get(client.clientId) || { counted: { usable: 0, limited_soon: 0, pipeline: 0 }, excluded: {}, needsSpamCheck: [] };
            if (config.mode === 'legacy') {
                const cap = LEGACY_HEALTHY_CAP;
                const remaining = Math.max(0, cap - counted);
                const need = Math.min(availability.totalNeeded, remaining);
                capPerClient.set(client.clientId, cap);
                entries.push({
                    clientId: client.clientId, counted, held, countedByKind: bucket.counted, excluded: bucket.excluded,
                    needsSpamCheck: [], consumed: 0, ratePerDay: 0, target: this.config.minTotalClients, cap,
                    windowNeed: availability.totalNeeded, need, allocated: 0, priority: availability.priority,
                    reason: need < availability.totalNeeded
                        ? `${availability.calculationReason}; capped to remaining healthy capacity ${remaining}/${cap}`
                        : availability.calculationReason,
                    availability,
                });
                continue;
            }
            const consumed = consumedPerClient.get(client.clientId) || 0;
            const target = computeClientSupplyTarget({ consumed, counted }, config);
            const remaining = Math.max(0, target.cap - held);
            const need = Math.min(remaining, Math.max(target.need, availability.totalNeeded));
            capPerClient.set(client.clientId, target.cap);
            entries.push({
                clientId: client.clientId, counted, held, countedByKind: bucket.counted, excluded: bucket.excluded,
                needsSpamCheck: bucket.needsSpamCheck, consumed, ratePerDay: target.ratePerDay, target: target.target,
                cap: target.cap, windowNeed: availability.totalNeeded, need, allocated: 0, priority: availability.priority,
                reason: `supply ${counted} usable/${target.target} (+${bucket.counted.limited_soon} limited, ${bucket.counted.pipeline} warming; held ${held}/cap ${target.cap}; ${consumed} swaps in ${config.consumptionWindowDays}d)`,
                availability,
            });
        }

        let fleet: BufferSupplyPlan['fleet'];
        if (config.mode === 'legacy') {
            // Old allocation: priority order, first come first served up to the per-run maximum.
            let left = this.config.maxNewClientsPerTrigger;
            for (const entry of [...entries].sort((a, b) => a.priority - b.priority)) {
                if (left <= 0) break;
                if (entry.need <= 0) continue;
                entry.allocated = Math.min(entry.need, left);
                left -= entry.allocated;
            }
            fleet = { budget: this.config.maxNewClientsPerTrigger, weeklyRemaining: null, pipelineCapacity: null, pipelineRemaining: null, enrolledLast7d: null, fleetWarming: null, weeklyCeiling: null };
        } else {
            const budget = computeFleetEnrollmentBudget({
                maxNewPerRun: this.config.maxNewClientsPerTrigger,
                weeklyCeiling: config.fleetWeeklyCeiling,
                enrolledLast7d,
                fleetWarming,
                leadTimeDays: config.leadTimeDays,
            });
            const allocation = allocateByNeed(entries.map((e) => ({ clientId: e.clientId, need: e.need, target: e.target })), budget.budget);
            for (const entry of entries) entry.allocated = allocation.get(entry.clientId) || 0;
            fleet = { ...budget, enrolledLast7d, fleetWarming, weeklyCeiling: config.fleetWeeklyCeiling };
        }

        // Dynamic enrolment order = most-starved first (allocation order is by need share, then need).
        // Legacy keeps the old priority order.
        const ordered = config.mode === 'legacy' ? [...entries].sort((a, b) => a.priority - b.priority) : [...entries].sort((a, b) =>
            (b.allocated / Math.max(1, b.target)) - (a.allocated / Math.max(1, a.target))
            || b.need - a.need
            || a.priority - b.priority
            || a.clientId.localeCompare(b.clientId));
        return { mode: config.mode, invalidConfig: invalid, config, fleet, entries: ordered, countedPerClient, heldPerClient, capPerClient };
    }

    /** Ops audit line per client + one fleet line. grep "Buffer supply plan". */
    private logBufferSupplyPlan(plan: BufferSupplyPlan): void {
        if (plan.invalidConfig.length) {
            this.logger.warn(`Buffer supply config invalid, using legacy enrolment: ${plan.invalidConfig.join(', ')}`);
        }
        for (const entry of plan.entries) {
            this.logger.info(`[${entry.clientId}] Buffer supply plan`, {
                mode: plan.mode,
                counted: entry.counted,
                held: entry.held,
                countedByKind: entry.countedByKind,
                excluded: entry.excluded,
                needsSpamCheck: entry.needsSpamCheck,
                consumed: entry.consumed,
                ratePerDay: Number(entry.ratePerDay.toFixed(2)),
                target: entry.target,
                cap: entry.cap,
                windowNeed: entry.windowNeed,
                need: entry.need,
                allocated: entry.allocated,
            });
        }
        this.logger.info('Buffer supply plan (fleet)', {
            mode: plan.mode,
            ...plan.fleet,
            totalNeed: plan.entries.reduce((sum, e) => sum + e.need, 0),
            totalAllocated: plan.entries.reduce((sum, e) => sum + e.allocated, 0),
        });
    }

    // ---- Abstract implementations ----

    get model(): Model<BufferClientDocument> {
        return this.bufferClientModel;
    }

    get clientType(): 'buffer' {
        return 'buffer';
    }

    get config(): ClientConfig {
        return {
            joinChannelInterval: 6 * 60 * 1000,      // 6 minutes
            leaveChannelInterval: ONBOARDING_PACING.leaveChannelIntervalMs, // 120 s, shared (Q3)
            leaveChannelBatchSize: 10,
            channelProcessingDelay: 120000,             // 120s (redesigned from 20s)
            channelTarget: BUFFER_PROFILE.channelTarget, // Must exceed buffer swap threshold (200+)
            maxJoinsPerSession: 12,
            maxNewClientsPerTrigger: BUFFER_PROFILE.maxNewClientsPerTrigger,
            minTotalClients: BUFFER_PROFILE.minTotalClients,
            maxMapSize: 100,
            cooldownHours: 2,
            clientProcessingDelay: ONBOARDING_PACING.clientProcessingDelayMs, // 10 s, shared (Q3)
            maxChannelJoinsPerDay: 25,
            joinsPerMobilePerRound: BUFFER_PROFILE.joinsPerMobilePerRound,
            operationalChannelThreshold: BUFFER_PROFILE.operationalFloor,
        };
    }

    // ---- Buffer-specific: updateNameAndBio (uses full client.name) ----

    protected otherPoolModel() {
        return this.promoteClientService.model;
    }

    // ---- Buffer-specific: updateUsername (sets username via updateUsernameForAClient) ----

    async updateUsername(doc: BufferClientDocument, client: Client, failedAttempts: number): Promise<number> {
        // If username is already stored in DB, skip entirely — no TG connection needed
        if (doc.username) {
            this.logger.debug(`Username already set for ${maskMobile(doc.mobile)}: @${doc.username}, skipping TG update`);
            await this.update(doc.mobile, {
                usernameUpdatedAt: doc.usernameUpdatedAt || new Date(),
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: 0,
                lastUpdateFailure: null,
            });
            return 1;
        }
        const telegramClient = await connectionManager.getClient(doc.mobile, { autoDisconnect: false, handler: false });
        try {
            await performOrganicActivity(telegramClient, 'light');

            const me = await telegramClient.getMe();
            await sleep(ClientHelperUtils.gaussianRandom(7500, 1250, 5000, 10000));
            const updatedUsername = await this.telegramService.updateUsernameForAClient(doc.mobile, client.clientId, client.name, me.username);
            await this.update(doc.mobile, {
                username: updatedUsername || me.username,
                usernameUpdatedAt: new Date(),
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: 0,
                lastUpdateFailure: null,
                organicActivityAt: new Date(),
            });
            this.logger.debug(`Updated username for ${maskMobile(doc.mobile)}`);
            await sleep(ClientHelperUtils.gaussianRandom(40000, 5000, 30000, 50000));
            return 1;
        } catch (error: unknown) {
            const errorDetails = this.handleError(error, 'Error updating username', doc.mobile);
            await this.update(doc.mobile, {
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: failedAttempts + 1,
                lastUpdateFailure: new Date(),
            });
            if (isPermanentError(errorDetails)) {
                const reason = await this.buildPermanentAccountReason(errorDetails.message, telegramClient);
                await this.deactivateClient(doc.mobile, reason, { permanent: true });
            }
            return 0;
        } finally {
            await this.safeUnregisterClient(doc.mobile);
        }
    }

    // ---- CRUD (buffer-specific) ----

    private normalizeSessionForWrite(session: unknown): string | undefined {
        if (session === undefined) return undefined;
        if (session === null) {
            throw new BadRequestException('session cannot be blank');
        }
        if (typeof session !== 'string') {
            throw new BadRequestException('session must be a string');
        }
        const normalized = session.trim();
        if (!normalized) {
            throw new BadRequestException('session cannot be blank');
        }
        return normalized;
    }

    /**
     * `opts.suppressEnrolledEvent`: the caller records its own accountRoleEvents row for this write (the old main's
     * pool return records `returned`), so no `enrolled` is appended here. Default: recorded as before.
     */
    async create(bufferClient: CreateBufferClientDto, opts?: { suppressEnrolledEvent?: boolean }): Promise<BufferClientDocument> {
        const canonicalMobile = this.canonicalMobile(bufferClient.mobile);
        const status = bufferClient.status || 'active';
        const session = this.normalizeSessionForWrite(bufferClient.session);
        if (status === 'active' && !session) {
            throw new BadRequestException('Active BufferClient requires a session');
        }
        // Cross-collection dedup guard: prevent the same mobile from being created in
        // bufferClients when it already lives in another pool (promote/clients) — the same
        // account running concurrently across pools causes Telegram SESSION_REVOKED.
        // The check-then-create is serialized per canonical mobile (across buffer + promote
        // services in this process) so two concurrent enrollments can't both pass the check.
        const result = await withEnrollmentLock(canonicalMobile, () => this.withPoolClaimOrRefuse(canonicalMobile, async () => {
            const enrolledIn = await this.isMobileEnrolledAnywhere(canonicalMobile);
            if (enrolledIn && enrolledIn !== 'bufferClients') {
                throw new BadRequestException(
                    `Mobile ${canonicalMobile} is already enrolled in ${enrolledIn}; refusing to create a cross-pool BufferClient`
                );
            }
            const createData = {
                ...bufferClient,
                mobile: canonicalMobile,
                ...(session ? { session } : {}),
                status,
                warmupPhase: WarmupPhase.ENROLLED,
                warmupJitter: ClientHelperUtils.generateWarmupJitter(),
                enrolledAt: new Date(),
                sessionRotatedAt: null,
            };
            // insertMany, not create: Mongoose passes maxTimeMS only through insertMany (create drops it). Same casting,
            // defaults and validation; this schema has no save hooks.
            const [created] = await this.bufferClientModel.insertMany([{ ...createData }], POOL_CLAIM_INSERT_OPTIONS);
            return created;
        }));
        // accountHealth S2 (additive): a create that carries a verdict (PUT createOrUpdate's create branch) mirrors it.
        this.mirrorVerdictToAccountHealth(result, 'cms:buffer-create');
        // accountRoleEvents (S1, additive): a pool doc created here (POST /bufferclients, createOrUpdate's create branch,
        // the old main's first return) is an enrolment. Fire-and-forget; never throws or delays the create.
        // The pool return (client.service returnOldClientToBufferPool) suppresses it: it writes `returned` itself.
        if (!opts?.suppressEnrolledEvent) {
            this.recordRoleEvent({
                mobile: canonicalMobile, clientId: bufferClient.clientId ?? null, event: 'enrolled', pool: 'buffer', by: 'cms:buffer-create',
                reasonCode: 'enrolment', details: { availableDate: bufferClient.availableDate ?? null, status },
            });
        }
        this.logger.log(`Buffer Client Created:\n\nMobile: ${maskMobile(canonicalMobile)}`);
        await this.sendAccountNotice(
            {
                severity: 'success',
                title: 'Buffer created',
                fields: [
                    { label: 'Mobile', value: canonicalMobile },
                    { label: 'Client ID', value: bufferClient.clientId || '-' },
                    { label: 'Status', value: result.status, code: false },
                    { label: 'Available date', value: bufferClient.availableDate || '-', code: false },
                    { label: 'Channels', value: bufferClient.channels ?? '-', code: false },
                    { label: 'Note', value: bufferClient.message || '-', code: false },
                ],
            }
        );
        return result;
    }

    async findAll(status?: ClientStatusType): Promise<BufferClientDocument[]> {
        const filter = status ? { status } : {};
        return this.bufferClientModel.find(filter).exec();
    }

    async findOne(mobile: string, throwErr: boolean = true): Promise<BufferClientDocument | null> {
        const canonicalMobile = this.canonicalMobile(mobile);
        const bufferClient = (await this.bufferClientModel.findOne({ mobile: canonicalMobile }).exec())?.toJSON() || null;
        if (!bufferClient && throwErr) {
            throw new NotFoundException(`BufferClient with mobile ${mobile} not found`);
        }
        return bufferClient;
    }

    /** `maxTimeMS` caps the read when it runs inside a pool claim (POOL_CLAIM_BODY_MAX_TIME_MS). */
    async existsByMobile(mobile: string, maxTimeMS?: number): Promise<boolean> {
        const canonicalMobile = this.canonicalMobile(mobile);
        const query = this.bufferClientModel.findOne({ mobile: canonicalMobile }, { _id: 1 });
        if (maxTimeMS) query.maxTimeMS(maxTimeMS);
        return !!(await query.lean().exec());
    }

    private static readonly SPAM_FIELDS = ['spamStatus', 'limitedUntil', 'spamCheckedAt', 'spamCheckSource'] as const;

    /**
     * accountHealth S2: mirror the pool verdict of `doc` (the AFTER doc of a write). The one CMS pool -> accountHealth
     * path (PATCH / PUT /bufferclients, the swap SpamBot probe). Skips a doc without spamStatus or spamCheckedAt
     * (nothing the builder could guard on); a doc without spamCheckSource is mirrored as 'cms-patch'.
     * Fire-and-forget; never throws, never delays.
     */
    private mirrorVerdictToAccountHealth(doc: unknown, by: string): void {
        try {
            const d = (doc && typeof (doc as any).toObject === 'function' ? (doc as any).toObject() : doc) as Record<string, any> | null;
            if (!d?.spamStatus || !d.spamCheckedAt) return;
            recordAccountHealthSoon(accountHealthCollectionOf(this.bufferClientModel), {
                mobile: d.mobile, by,
                verdict: { spamStatus: d.spamStatus, limitedUntil: d.limitedUntil ?? null, verdictAt: d.spamCheckedAt, spamCheckSource: d.spamCheckSource ?? 'cms-patch' },
            }, { logger: this.logger });
        } catch { /* best-effort; the pool write already happened */ }
    }

    async update(mobile: string, updateClientDto: BaseClientUpdate, opts?: BaseClientUpdateOptions): Promise<BufferClientDocument> {
        const canonicalMobile = this.canonicalMobile(mobile);
        const updateData: BaseClientUpdate & { mobile?: string } = { ...updateClientDto };
        // `channels` is a count: never persist a negative or fractional one (a -13 reached prod once).
        if (typeof updateData.channels === 'number') {
            updateData.channels = Number.isFinite(updateData.channels) ? Math.max(0, Math.floor(updateData.channels)) : 0;
        }
        const normalizedSession = this.normalizeSessionForWrite(updateData.session);
        if (normalizedSession) {
            updateData.session = normalizedSession;
        }
        if (updateData.mobile !== undefined) {
            const payloadMobile = this.canonicalMobile(updateData.mobile);
            if (payloadMobile !== canonicalMobile) {
                throw new BadRequestException('mobile in payload must match route mobile');
            }
            updateData.mobile = canonicalMobile;
        }
        if (updateData.status === 'active' && !(updateData.session || await this.getStoredActiveSession(canonicalMobile))) {
            throw new BadRequestException('Cannot activate BufferClient without a session');
        }
        const updatedBufferClient = opts?.onBeforeStatus
            ? await this.findOneAndUpdateCapturingBefore<BufferClientDocument>(this.bufferClientModel as any, { mobile: canonicalMobile }, updateData, opts.onBeforeStatus)
            : await this.bufferClientModel
                .findOneAndUpdate({ mobile: canonicalMobile }, { $set: updateData }, { returnDocument: 'after' })
                .exec();
        if (!updatedBufferClient) {
            throw new NotFoundException(`BufferClient with mobile ${mobile} not found`);
        }
        // accountHealth S2 (additive): a write of any spam field mirrors the AFTER doc's verdict (a PATCH of only
        // spamStatus re-applies at the stored spamCheckedAt; the builder applies an equal verdictAt, last writer wins).
        if (BufferClientService.SPAM_FIELDS.some((k) => k in updateData)) {
            this.mirrorVerdictToAccountHealth(updatedBufferClient, opts?.accountHealthBy ?? 'cms:buffer-update');
        }
        return updatedBufferClient;
    }

    /** `opts` reaches only the create branch (see create()); the update branch records no role event either way. */
    async createOrUpdate(
        mobile: string,
        createorUpdateBufferClientDto: CreateBufferClientDto | UpdateBufferClientDto,
        opts?: { suppressEnrolledEvent?: boolean },
    ): Promise<BufferClientDocument> {
        const canonicalMobile = this.canonicalMobile(mobile);
        if (await this.existsByMobile(canonicalMobile)) {
            const updateDto: UpdateBufferClientDto = {
                ...createorUpdateBufferClientDto,
                mobile: canonicalMobile,
            };
            return this.update(canonicalMobile, updateDto);
        } else {
            const createDto: CreateBufferClientDto = {
                ...createorUpdateBufferClientDto,
                mobile: canonicalMobile,
                status: (createorUpdateBufferClientDto as CreateBufferClientDto).status || 'active',
            } as CreateBufferClientDto;
            return this.create(createDto, opts);
        }
    }

    async remove(mobile: string, message?: string): Promise<void> {
        const reason = message || 'manual removal';
        let deleted = false;
        try {
            const canonicalMobile = this.canonicalMobile(mobile);
            const bufferClient = await this.findOne(canonicalMobile, false);
            if (!bufferClient) {
                this.logger.log(poolClientDeleteLine('buffer', 'no_row', canonicalMobile, reason));
                throw new NotFoundException(`BufferClient with mobile ${mobile} not found`);
            }
            this.logger.log(`Removing BufferClient with mobile: ${maskMobile(canonicalMobile)}`);
            await sendBotNotice('notif', {
                severity: 'warning',
                title: 'Deleting buffer',
                fields: [
                    { label: 'Mobile', value: canonicalMobile },
                    { label: 'Reason', value: message || 'manual removal', code: false },
                ],
            });
            const deleteResult = await this.bufferClientModel.deleteOne({ mobile: canonicalMobile }).exec();
            // Found above but gone by now (raced with another delete): nothing removed here.
            deleted = !!deleteResult?.deletedCount;
            this.logger.log(poolClientDeleteLine('buffer', deleted ? 'deleted' : 'no_row', canonicalMobile, reason));
        } catch (error) {
            if (!(error instanceof NotFoundException)) this.logger.error(poolClientDeleteLine('buffer', 'error', mobile, reason));
            const errorDetails = parseError(error, `failed to delete BufferClient: ${mobile}`);
            this.logger.error(`Error removing BufferClient with mobile ${maskMobile(mobile)}: ${errorDetails.message}`);
            throw new HttpException(errorDetails.message, errorDetails.status);
        }
        // A row that vanished between findOne and deleteOne still returns 200 (unchanged HTTP behaviour), but is not logged as removed.
        if (deleted) this.logger.log(`BufferClient with mobile ${maskMobile(mobile)} removed successfully`);
    }

    async search(filter: SearchBufferClientDto): Promise<BufferClientDocument[]> {
        const query: BufferClientQuery = { ...filter };
        if (typeof query.mobile === 'string' && query.mobile) {
            query.mobile = this.canonicalMobile(query.mobile);
        }
        const regexFields = ['username', 'clientId'];
        for (const field of regexFields) {
            if (typeof query[field] === 'string' && query[field]) {
                query[field] = { $regex: new RegExp(query[field].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') };
            }
        }
        return await this.bufferClientModel.find(query).exec();
    }

    async executeQuery(query: object, sort?: Record<string, 1 | -1>, limit?: number, skip?: number): Promise<BufferClientDocument[]> {
        if (!query) {
            throw new BadRequestException('Query is invalid.');
        }
        try {
            const queryExec = this.bufferClientModel.find(query);
            if (sort) queryExec.sort(sort);
            if (limit) queryExec.limit(limit);
            if (skip) queryExec.skip(skip);
            return await queryExec.exec();
        } catch (error) {
            if (error instanceof BadRequestException || error instanceof NotFoundException) throw error;
            const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
            throw new InternalServerErrorException(`Query execution failed: ${errorMessage}`);
        }
    }

    /**
     * Degraded swap tier 2: move a same-persona sibling's spare buffer to `toClientId`. Matches only
     * an active, not-in-use record still owned by `fromClientId`, so a buffer the sibling took in
     * the meantime is never stolen. Throws ConflictException when nothing matched.
     */
    async reassignClientId(mobile: string, fromClientId: string, toClientId: string, session?: ClientSession): Promise<void> {
        const result = await this.bufferClientModel.updateOne(
            { mobile, clientId: fromClientId, inUse: { $ne: true }, status: 'active' },
            { $set: { clientId: toClientId, message: `Reassigned from ${fromClientId} by degraded swap` } },
            session ? { session } : undefined,
        ).exec();
        if ((result.matchedCount || 0) !== 1) {
            throw new ConflictException(`Buffer ${mobile} is no longer a free spare of ${fromClientId}`);
        }
        this.logger.info(`Reassigned buffer ${maskMobile(mobile)} from ${fromClientId} to ${toClientId} (degraded swap)`);
    }

    /**
     * Cross-process probe/connect lease on one buffer row, taken by setupClient runs only (HTTP and
     * the swap-maintenance job). Atomic: true only when the row had no lease, an expired one, or one
     * already held by `owner`. Two setupClient runs in different CMS processes therefore never probe or
     * connect the same session at once. Other paths that connect buffer sessions (warmup, health
     * checks, channel joins, updateClient...) do NOT read this lease; they rely on their own
     * in-process guards, as before (known limit, design doc "Safety").
     */
    async acquireProbeLease(mobile: string, owner: string, ttlMs: number): Promise<boolean> {
        const now = new Date();
        const leased = await this.bufferClientModel.findOneAndUpdate(
            {
                mobile,
                $or: [
                    { probeLease: { $exists: false } },
                    { probeLease: null },
                    { 'probeLease.until': { $lte: now } },
                    { 'probeLease.owner': owner },
                ],
            },
            { $set: { probeLease: { owner, until: new Date(now.getTime() + ttlMs) } } },
            { projection: { _id: 1 } },
        ).lean().exec();
        return !!leased;
    }

    /** Extend every probe lease held by `owner` to `until` (a long setup run renews its leases). */
    async renewProbeLeases(owner: string, until: Date): Promise<void> {
        await this.bufferClientModel.updateMany({ 'probeLease.owner': owner }, { $set: { 'probeLease.until': until } }).exec();
    }

    /** Release probe leases held by `owner` (one mobile, or all of them). */
    async releaseProbeLeases(owner: string, mobile?: string): Promise<void> {
        await this.bufferClientModel.updateMany(
            { 'probeLease.owner': owner, ...(mobile ? { mobile } : {}) },
            { $unset: { probeLease: '' } },
        ).exec();
    }

    async setPrimaryInUse(clientId: string, mobile: string, session?: ClientSession, expectedSession?: string): Promise<BufferClientDocument> {
        const now = new Date();
        // Review 7: the candidate must still be what the swap selected: active, and (when given) holding the
        // session the cutover copies. A row retired or re-sessioned since selection aborts the cutover transaction.
        const candidateFilter = { mobile, clientId, status: 'active', ...(expectedSession ? { session: expectedSession } : {}) };
        // Verify the replacement exists BEFORE revoking the current primary. The partial
        // unique index on { clientId, inUse:true } forces an assign-after-revoke order, so
        // if we revoked first and the target turned out to be missing (e.g. recycled between
        // selection and cutover) we would throw NotFound after stranding the clientId with
        // ZERO in-use primaries. Guarding here keeps the old primary intact on failure.
        const existsQuery = this.bufferClientModel.exists({ mobile, clientId });
        if (session) existsQuery.session(session);
        const exists = await existsQuery;
        if (!exists) {
            throw new NotFoundException(`Primary buffer client ${mobile} for ${clientId} not found`);
        }
        const unchangedQuery = this.bufferClientModel.exists(candidateFilter);
        if (session) unchangedQuery.session(session);
        if (!(await unchangedQuery)) {
            throw new CandidateChangedException(`Candidate ${mobile} for ${clientId} changed since selection (status or session); cutover aborted`);
        }
        const revoked = await this.bufferClientModel.updateMany(
            {
                clientId,
                mobile: { $ne: mobile },
                inUse: true,
            },
            {
                $set: {
                    inUse: false,
                    lastUsed: now,
                },
            },
            session ? { session } : undefined,
        ).exec();

        if ((revoked.modifiedCount || 0) > 0) {
            this.logger.info(`Revoked stale in-use buffer ownership for ${clientId}`, {
                keepMobile: maskMobile(mobile),
                revokedCount: revoked.modifiedCount,
            });
            // Do not perform an external bot call inside a Mongo transaction. The
            // transaction callback may retry, which would duplicate the notification.
            if (!session) await this.botsService.sendMessageByCategory(
                ChannelCategory.ACCOUNT_NOTIFICATIONS,
                {
                    severity: 'warning',
                    title: 'Primary changed',
                    fields: [
                        { label: 'Client ID', value: clientId },
                        { label: 'Primary mobile', value: mobile },
                        { label: 'Revoked in-use', value: revoked.modifiedCount, code: false },
                    ],
                },
            );
        }

        const updatedBufferClient = await this.bufferClientModel
            .findOneAndUpdate(
                candidateFilter,
                {
                    $set: {
                        inUse: true,
                        status: 'active',
                        lastUsed: now,
                    },
                },
                { returnDocument: 'after', ...(session ? { session } : {}) },
            )
            .exec();

        if (!updatedBufferClient) {
            throw new CandidateChangedException(`Candidate ${mobile} for ${clientId} changed since selection (status or session); cutover aborted`);
        }

        this.logger.info(`Set primary in-use buffer client for ${clientId}`, {
            mobile: maskMobile(mobile),
        });
        return updatedBufferClient;
    }


    // ---- Buffer-specific: Enrollment (redesigned — no 2FA, no removeExternalLoginSessions, no createNewSession) ----

    /** Cross-process one-pool-per-mobile claim (shared/onboarding/pool-claim.ts); refuses while the other pool holds it. */
    private async withPoolClaimOrRefuse<T>(canonicalMobile: string, fn: () => Promise<T>): Promise<T> {
        const claim = await withPoolClaim(this.model, canonicalMobile, 'bufferClients', fn);
        if ('heldBy' in claim) {
            throw new BadRequestException(claim.concurrent
                ? `Mobile ${canonicalMobile} is being enrolled by ${describeClaimHolder(claim)} right now; refusing to create a duplicate BufferClient`
                : `Mobile ${canonicalMobile} is being enrolled in ${claim.heldBy} right now; refusing to create a cross-pool BufferClient`);
        }
        return claim.value;
    }

    async setAsBufferClient(
        mobile: string,
        clientId: string,
        availableDate: string = ClientHelperUtils.getTodayDateString()
    ) {
        return setAsPoolClient(this.setAsPort(), mobile, clientId, availableDate);
    }

    private setAsPort(): SetAsPort {
        return {
            profile: BUFFER_PROFILE,
            model: this.model as unknown as Model<any>,
            usersService: this.usersService,
            clientService: this.clientService,
            telegramService: this.telegramService,
            canonicalMobile: (m) => this.canonicalMobile(m),
            mobilesMatch: (a, b) => this.mobilesMatch(a, b),
            findOne: (m, t) => this.findOne(m, t),
            otherPoolExistsByMobile: (m) => this.promoteClientService.existsByMobile(m),
            isMobileEnrolledAnywhere: (m) => this.isMobileEnrolledAnywhere(m),
            withPoolClaimOrRefuse: (m, fn) => this.withPoolClaimOrRefuse(m, fn),
            safeUnregisterClient: (m) => this.safeUnregisterClient(m),
            enrolmentInactiveSince: () => ClientHelperUtils.getDateStringDaysAgo(this.INACTIVE_USER_CUTOFF_DAYS, this.ONE_DAY_MS),
            logger: this.logger,
        };
    }

    // ---- Diagnostic: dry-run enrollment decision ----

    async diagnoseEnrollmentDecision(): Promise<Record<string, unknown>> {
        const clients = await this.clientService.findAll();
        const now = Date.now();

        const assignedBufferClients = await this.bufferClientModel
            .find({ clientId: { $exists: true, $ne: null }, status: 'active' })
            .exec();

        const plan = await this.buildBufferSupplyPlan(clients, now);
        const perClientDecisions: EnrollmentDecision[] = [];
        const allocations: Allocation[] = [];
        let totalSlotsNeeded = 0;
        for (const entry of plan.entries) {
            const availabilityNeeds = entry.availability;
            const remainingCapacity = Math.max(0, entry.cap - entry.held);
            const decision: EnrollmentDecision = {
                clientId: entry.clientId,
                healthyCount: entry.counted,
                heldCount: entry.held,
                healthyCap: entry.cap,
                remainingCapacity,
                readyActive: availabilityNeeds.readyActive,
                warmingPipeline: availabilityNeeds.warmingPipeline,
                totalActive: availabilityNeeds.totalActive,
                totalNeeded: entry.need,
                calculationReason: entry.reason,
                priority: availabilityNeeds.priority,
                replenishmentWindows: availabilityNeeds.replenishmentWindowNeeds,
                shortTermWindows: availabilityNeeds.windowNeeds,
                supply: {
                    countedByKind: entry.countedByKind,
                    excluded: entry.excluded,
                    needsSpamCheck: entry.needsSpamCheck,
                    consumed: entry.consumed,
                    ratePerDay: entry.ratePerDay,
                    target: entry.target,
                    windowNeed: entry.windowNeed,
                },
                wouldEnroll: entry.allocated,
            };
            const wanted = Math.max(entry.windowNeed, plan.mode === 'dynamic' ? Math.max(0, entry.target - entry.counted) : 0);
            if (entry.allocated > 0) {
                decision.cappedReason = entry.allocated < entry.need
                    ? `capped from ${entry.need} to ${entry.allocated} by the fleet enrolment budget`
                    : entry.need < wanted ? `capped from ${wanted} to ${entry.need} by healthy cap` : null;
                allocations.push({ clientId: entry.clientId, allocated: entry.allocated, priority: entry.priority });
                totalSlotsNeeded += entry.allocated;
            } else if (wanted > 0 && remainingCapacity <= 0) {
                decision.blockedReason = `healthy cap reached (${entry.held}/${entry.cap} held, ${entry.counted} usable)`;
            } else if (entry.need > 0) {
                decision.blockedReason = `fleet enrolment budget exhausted (${plan.fleet.budget} this run)`;
            } else {
                decision.blockedReason = 'no deficit in replenishment windows';
            }
            perClientDecisions.push(decision);
        }
        const clientsNeedingBufferClients = plan.entries.filter((entry) => entry.need > 0);

        // Check eligible user pool
        const promoteClients = await this.promoteClientService.findAll();
        const clientMainMobiles = clients.map((c) => c.mobile);
        const assignedBufferMobiles = assignedBufferClients.map((doc) => doc.mobile);
        const goodIds = [
            ...clientMainMobiles,
            ...promoteClients.map((c) => c.mobile),
            ...assignedBufferMobiles,
        ].filter((id): id is string => typeof id === 'string' && id.length > 0);

        const threeMonthsAgo = ClientHelperUtils.getDateStringDaysAgo(this.INACTIVE_USER_CUTOFF_DAYS, this.ONE_DAY_MS);
        // A count only (no user docs): the same eligibility filter as the scheduled candidate query.
        const eligibleUserCount = await this.usersService.countDocuments({
            mobile: { $nin: goodIds },
            ...enrolmentEligibilityFilter(threeMonthsAgo),
        });

        return {
            maxNewClientsPerTrigger: this.config.maxNewClientsPerTrigger,
            minTotalClients: this.config.minTotalClients,
            healthyCapPerClient: plan.mode === 'legacy' ? LEGACY_HEALTHY_CAP : Object.fromEntries(plan.capPerClient),
            supplyMode: plan.mode,
            supplyConfig: plan.config,
            supplyConfigInvalid: plan.invalidConfig,
            fleetBudget: plan.fleet,
            totalClientsNeedingEnrollment: clientsNeedingBufferClients.length,
            totalSlotsRequested: clientsNeedingBufferClients.reduce((s, c) => s + c.need, 0),
            totalSlotsAllocated: totalSlotsNeeded,
            eligibleUsersAvailable: eligibleUserCount,
            wouldCreate: Math.min(totalSlotsNeeded, eligibleUserCount),
            allocations,
            perClientDecisions: perClientDecisions.sort((a, b) => b.totalNeeded - a.totalNeeded),
        };
    }

    // ---- Diagnostic: dry-run warmup pipeline ----

    async diagnoseWarmupPipeline(): Promise<Record<string, unknown>> {
        const clients = await this.clientService.findAll();
        const clientMap = new Map(clients.map((c) => [c.clientId, c]));
        const now = Date.now();

        const allActive = await this.bufferClientModel
            .find({ status: 'active', clientId: { $exists: true, $ne: null } })
            .exec();

        const phaseCounts: Record<string, number> = {};
        const actionCounts: Record<string, number> = {};
        const skippedReasons: Record<string, number> = {};
        const wouldProcess: WarmupDiagnosticEntry[] = [];
        const settlingDetails: WarmupDiagnosticEntry[] = [];

        for (const bc of allActive) {
            const warmupPhase = bc.warmupPhase || WarmupPhase.ENROLLED;
            phaseCounts[warmupPhase] = (phaseCounts[warmupPhase] || 0) + 1;

            const client = clientMap.get(bc.clientId);
            if (!client) { skippedReasons['no_client'] = (skippedReasons['no_client'] || 0) + 1; continue; }

            const lastUsed = ClientHelperUtils.getTimestamp(bc.lastUsed);
            if (lastUsed > 0 && warmupPhase === WarmupPhase.SESSION_ROTATED) {
                skippedReasons['session_rotated_used'] = (skippedReasons['session_rotated_used'] || 0) + 1;
                continue;
            }
            if (bc.mobile === client.mobile) {
                skippedReasons['is_primary_mobile'] = (skippedReasons['is_primary_mobile'] || 0) + 1;
                continue;
            }
            if (bc.inUse === true) {
                skippedReasons['in_use'] = (skippedReasons['in_use'] || 0) + 1;
                continue;
            }

            const failedAttempts = bc.failedUpdateAttempts || 0;
            const lastFailureTime = ClientHelperUtils.getTimestamp(bc.lastUpdateFailure);
            let processSkipReason: string | null = null;

            // Age never skips/retires an account (policy). The only non-cooldown skip is a recent
            // failure still within its retry backoff.
            if (failedAttempts >= this.MAX_FAILED_ATTEMPTS) {
                const retryBackoffMs = this.FAILURE_RETRY_BACKOFF_HOURS * 60 * 60 * 1000;
                if (lastFailureTime > 0 && now - lastFailureTime < retryBackoffMs) {
                    processSkipReason = `failed_${failedAttempts}_backoff`;
                }
            }

            const warmupAction = getWarmupPhaseAction(bc, now, { operationalFloor: this.operationalFloor });
            const lastAttemptAge = bc.lastUpdateAttempt ? Math.round((now - new Date(bc.lastUpdateAttempt).getTime()) / (60 * 60 * 1000)) : null;

            const computedPhase = warmupAction.phase;
            const priority = calculateWarmupPriority(bc, warmupAction, now);

            actionCounts[warmupAction.action] = (actionCounts[warmupAction.action] || 0) + 1;

            const entry = {
                mobile: bc.mobile,
                dbPhase: warmupPhase,
                computedPhase,
                action: warmupAction.action,
                priority: Math.round(priority),
                failedAttempts,
                lastAttemptHoursAgo: lastAttemptAge,
                processSkipReason,
                privacyDone: !!bc.privacyUpdatedAt,
                twoFADone: !!bc.twoFASetAt,
                authsRemoved: !!bc.otherAuthsRemovedAt,
                channels: bc.channels || 0,
                onCooldown: this.isOnCooldown(bc.mobile, bc.lastUpdateAttempt, now),
                dueAt: isWarmupSlotAction(warmupAction.action) ? getWarmupActionDueAt(bc, warmupAction.action) : null,
            };

            if (warmupAction.phase === WarmupPhase.SETTLING) {
                settlingDetails.push(entry);
            }
            wouldProcess.push(entry);
        }

        // Same order as runWarmupMaintenance: due slot steps first, earliest due first, then priority.
        wouldProcess.sort((a, b) => {
            const aSlot = isWarmupSlotAction(a.action as WarmupAction['action']) ? 1 : 0;
            const bSlot = isWarmupSlotAction(b.action as WarmupAction['action']) ? 1 : 0;
            if (aSlot !== bSlot) return bSlot - aSlot;
            if (aSlot) {
                const aDue = a.dueAt ?? Number.MAX_SAFE_INTEGER;
                const bDue = b.dueAt ?? Number.MAX_SAFE_INTEGER;
                if (aDue !== bDue) return aDue - bDue;
            }
            return b.priority - a.priority;
        });

        // Simulate the processing loop as the real run does: backlog-sized cap (due slot steps over
        // the runs left today) that DB-only actions bypass, plus the sensitive and organic sub-caps.
        // Every simulated step is assumed to succeed.
        const simRunsLeftToday = this.getWarmupRunsLeftToday(now);
        const simDueSlot = wouldProcess.filter((e) => !e.onCooldown && !e.processSkipReason && isWarmupSlotAction(e.action as WarmupAction['action'])).length;
        const simEffectiveCap = this.getEffectiveUpdatesCap(simDueSlot, simRunsLeftToday);
        let simUpdates = 0;
        let simSensitive = 0;
        let simOrganic = 0;
        const simProcessed: WarmupSimulationEntry[] = [];
        const simSkipped: WarmupSimulationSkip[] = [];
        for (const entry of wouldProcess) {
            const dbOnly = ['wait', 'join_channels', 'advance_to_ready'].includes(entry.action)
                && entry.dbPhase !== WarmupPhase.SESSION_ROTATED;
            if (!dbOnly && simUpdates >= simEffectiveCap) {
                simSkipped.push({ mobile: entry.mobile, action: entry.action, priority: entry.priority, reason: 'slot_limit_reached' });
                continue;
            }
            if (entry.onCooldown) {
                simSkipped.push({ mobile: entry.mobile, action: entry.action, reason: 'cooldown' });
                continue;
            }
            if (entry.processSkipReason) {
                simSkipped.push({ mobile: entry.mobile, action: entry.action, reason: entry.processSkipReason });
                continue;
            }
            if (entry.action === 'organic_only') {
                if (simOrganic >= this.MAX_ORGANIC_ACTIONS_PER_CYCLE) {
                    simSkipped.push({ mobile: entry.mobile, action: entry.action, priority: entry.priority, reason: 'organic_limit_reached' });
                    continue;
                }
                simOrganic++;
            }
            if (this.isSensitiveWarmupAction(entry.action)) {
                if (simSensitive >= this.MAX_SENSITIVE_ACTIONS_PER_CYCLE) {
                    simSkipped.push({ mobile: entry.mobile, action: entry.action, priority: entry.priority, reason: 'sensitive_limit_reached' });
                    continue;
                }
                simSensitive++;
            }
            const isMutation = !['wait', 'join_channels', 'advance_to_ready', 'organic_only'].includes(entry.action);
            simProcessed.push({
                mobile: entry.mobile,
                dbPhase: entry.dbPhase,
                computedPhase: entry.computedPhase,
                action: entry.action,
                priority: entry.priority,
                isMutation,
                wouldConsumeSlot: isMutation,
            });
            if (isMutation) simUpdates++;
        }

        return {
            totalActive: allActive.length,
            phaseCounts,
            actionCounts,
            skippedReasons,
            maxUpdatesPerCycle: this.MAX_UPDATES_PER_CYCLE,
            effectiveUpdatesCap: simEffectiveCap,
            capMin: this.MIN_UPDATES_PER_CYCLE,
            runsLeftToday: simRunsLeftToday,
            dueSlotActions: simDueSlot,
            runsPerDay: this.WARMUP_RUNS_PER_DAY,
            eligibleToProcess: wouldProcess.length,
            simulation: {
                totalMutationSlots: simEffectiveCap,
                mutationsUsed: simUpdates,
                totalProcessed: simProcessed.length,
                totalSkippedAfterSlotLimit: simSkipped.filter(s => s.reason === 'slot_limit_reached').length,
                totalSkippedCooldown: simSkipped.filter(s => s.reason === 'cooldown').length,
                totalSkippedSensitive: simSkipped.filter(s => s.reason === 'sensitive_limit_reached').length,
                totalSkippedOther: simSkipped.filter(s => s.reason !== 'slot_limit_reached' && s.reason !== 'cooldown').length,
            },
            top30WouldProcess: simProcessed.slice(0, 30),
            settlingAccounts: {
                total: settlingDetails.length,
                byAction: settlingDetails.reduce((acc, s) => {
                    acc[s.action] = (acc[s.action] || 0) + 1;
                    return acc;
                }, {} as Record<string, number>),
                sampleNeedingPrivacy: settlingDetails.filter(s => s.action === 'set_privacy').slice(0, 5),
                sampleNeedingRemoveAuths: settlingDetails.filter(s => s.action === 'remove_external_login_sessions').slice(0, 5),
            },
            skippedBySlotLimit: simSkipped.filter(s => s.reason === 'slot_limit_reached').slice(0, 10),
        };
    }

    // ---- Buffer-specific: Check & process buffer clients ----

    async checkBufferClients() {
        // Self-reentrancy only (no global lock — warmup may run alongside join/leave).
        if (this.isWarmupCheckProcessing) {
            this.logger.warn('Skipping checkBufferClients: a warmup check is already running');
            return;
        }
        if (this.telegramService.hasActiveClientSetup()) {
            this.logger.warn('Ignored active check buffer channels as active client setup exists');
            return;
        }
        this.isWarmupCheckProcessing = true;
        try {
            // One run = one summary message: per-mobile warmup/enrol events are collected and sent
            // inside the summary; anything left over (a crashed run) goes out here.
            await runWithNoticeBatch(async (batch) => {
                try {
                    await this._checkBufferClientsInternal();
                } finally {
                    await this.flushLeftoverNoticeBatch(batch, 'Buffer warmup run (summary not reached)');
                }
            });
        } catch (error) {
            const errMsg = parseError(error, 'checkBufferClients').message;
            this.logger.error(`checkBufferClients crashed: ${errMsg}`);
            try { await sendBotNotice('notif', { severity: 'error', title: 'Check crashed', fields: [{ label: 'Pool', value: 'buffer', code: false }], summary: errMsg.slice(0, 200), details: errMsg.length > 200 ? errMsg : undefined, detailsTitle: 'Error message' }); } catch { /* best effort */ }
        } finally {
            this.isWarmupCheckProcessing = false;
        }
    }

    /**
     * Rotates only accounts which the normal warmup pass has already marked READY.
     * Checks and setup remain serialized; joins/leaves may proceed for other
     * mobiles because terminal phases are excluded from their candidate queries.
     */
    async rotateReadyBufferClients(): Promise<boolean> {
        if (this.readyRotationInProgress) {
            this.logger.warn('Ready buffer rotation skipped: another ready rotation is already running');
            return false;
        }
        if (this.telegramService.hasActiveClientSetup()) {
            this.logger.warn('Ready buffer rotation skipped: active client setup exists');
            return false;
        }
        // Skip rotation while a warmup check is editing account state — rotating a session
        // mid-warmup-edit on the same account is the one same-session concern worth avoiding.
        // (Join/leave may overlap rotation: terminal phases are excluded from join queries.)
        if (this.isWarmupCheckProcessing) {
            this.logger.warn('Ready buffer rotation skipped: warmup check is active');
            return false;
        }

        this.readyRotationInProgress = true;
        try {
            const clients = await this.clientService.findAll();
            const clientMap = new Map(clients.map((client) => [client.clientId, client]));
            const primaryClientMobiles = new Set(
                clients.filter((client) => !!client.mobile).map((client) => client.mobile),
            );
            const readyClients = await this.bufferClientModel
                .find({
                    clientId: { $exists: true, $ne: null },
                status: 'active',
                inUse: { $ne: true },
                warmupPhase: WarmupPhase.READY,
                ...this.getOperationalChannelEligibilityFilter(),
                })
                .sort({ lastUpdateAttempt: 1, mobile: 1 })
                .exec();

            const { attempted, rotated, deferred, skipped } = await this.processReadyRotationSweep(
                readyClients,
                clientMap,
                (bufferClient) => this.isPrimaryClientMobile(bufferClient.mobile, primaryClientMobiles)
                    || this.joinChannelMap.has(bufferClient.mobile)
                    || this.leaveChannelMap.has(bufferClient.mobile),
            );

            this.logger.log(
                `Ready buffer rotation sweep complete: candidates=${readyClients.length}, attempted=${attempted}, rotated=${rotated}, deferred=${deferred}, skipped=${skipped}`,
            );
            return attempted > 0;
        } catch (error) {
            const errMsg = parseError(error, 'rotateReadyBufferClients').message;
            this.logger.error(`Ready buffer rotation sweep crashed: ${errMsg}`);
            try { await sendBotNotice('notif', { severity: 'error', title: 'Rotation crashed', fields: [{ label: 'Pool', value: 'buffer', code: false }], summary: errMsg.slice(0, 200), details: errMsg.length > 200 ? errMsg : undefined, detailsTitle: 'Error message' }); } catch { /* best effort */ }
            return false;
        } finally {
            this.readyRotationInProgress = false;
        }
    }

    private async _checkBufferClientsInternal() {
        await this.runWarmupMaintenance({
            otherPoolMobiles: async () => (await this.promoteClientService.findAll()).map((c) => c.mobile),
            enrolAfterWarmup: (ctx) => this.enrolAfterWarmup(ctx),
        });
    }

    /** Post-warmup enrolment for this pool (dynamic supply planner, Q1). */
    private async enrolAfterWarmup({ clients, goodIds, now, totalUpdates, updatedEntries }: WarmupRunContext<BufferClientDocument>) {
        // Supply-follows-demand enrolment (docs/design/2026-10-24-dynamic-buffer-supply.md). The plan
        // is computed after warmup so it sees this run's phase changes; it logs every client's
        // counted / excluded / target / need and the fleet engine budget.
        const supplyPlan = await this.buildBufferSupplyPlan(clients, now);
        this.logBufferSupplyPlan(supplyPlan);
        const clientNeedingBufferClients = supplyPlan.entries
            .filter((entry) => entry.allocated > 0)
            .map((entry) => ({
                clientId: entry.clientId,
                ...entry.availability,
                totalNeeded: entry.allocated,
                calculationReason: entry.reason,
                priority: entry.priority,
            }));
        const totalSlotsNeeded = clientNeedingBufferClients.reduce((sum, entry) => sum + entry.totalNeeded, 0);

        let dynamicCreateResult: { createdCount: number; attemptedCount: number; createdEntries: CheckEntry[] } = {
            createdCount: 0,
            attemptedCount: 0,
            createdEntries: [],
        };
        if (clientNeedingBufferClients.length > 0 && totalSlotsNeeded > 0) {
            try {
                dynamicCreateResult = await this.addNewUserstoBufferClientsDynamic([], goodIds, clientNeedingBufferClients, supplyPlan.heldPerClient, supplyPlan.capPerClient);
            } catch (error) {
                const errMsg = parseError(error, 'addNewUserstoBufferClientsDynamic').message;
                this.logger.error(`Dynamic buffer enrollment failed: ${errMsg}`);
                try { await sendBotNotice('notif', { severity: 'warning', title: 'Enroll failed', fields: [{ label: 'Pool', value: 'buffer', code: false }], summary: errMsg.slice(0, 200), details: errMsg.length > 200 ? errMsg : undefined, detailsTitle: 'Error message' }); } catch { /* best effort */ }
            }
        }

        await this.sendBufferCheckSummaryNotification(
            totalUpdates,
            dynamicCreateResult.createdCount,
            dynamicCreateResult.attemptedCount,
            updatedEntries,
            dynamicCreateResult.createdEntries,
            supplyPlan,
        );
    }

    // ---- Buffer-specific: updateInfo ----

    async updateInfo() {
        // The live client mobiles are excluded in the query (not counted toward the 25).
        const primaryClientMobiles = await this.getPrimaryClientMobiles();
        await this.runPeriodicHealthChecks(primaryClientMobiles);
        // Mains are skipped above: a failed cutover backup is retried here, only while the main's key is free.
        await this.repairInUseMainBackups();
    }

    // ---- Buffer-specific: Channel joining entry point ----

    async joinchannelForBufferClients(skipExisting: boolean = true, clientId?: string): Promise<string> {
        return this.runJoinSweep(skipExisting, clientId);
    }

    // ---- Buffer-specific: Create buffer client from user (redesigned — no removeExternalLoginSessions, no 2FA, no new session) ----

    /**
     * Check if a mobile is already enrolled in any collection (buffer, promote, or active client).
     * Returns the collection name if found, null otherwise.
     */
    private async isMobileEnrolledAnywhere(mobile: string): Promise<string | null> {
        const [bufferExists, promoteExists, clientExists] = await Promise.all([
            this.existsByMobile(mobile, POOL_CLAIM_BODY_MAX_TIME_MS),
            this.promoteClientService.existsByMobile(mobile, POOL_CLAIM_BODY_MAX_TIME_MS),
            this.clientService.findAll().then((clients) => clients.some((c) => this.mobilesMatch(c.mobile, mobile))),
        ]);
        if (bufferExists) return 'bufferClients';
        if (promoteExists) return 'promoteClients';
        if (clientExists) return 'clients';
        return null;
    }

    private async createBufferClientFromUser(
        document: { mobile: string; tgId: string },
        targetClientId: string,
        availableDate?: string
    ): Promise<boolean> {
        return enrolPoolClientFromUser(this.enrolmentPort(), document, targetClientId, availableDate);
    }

    /** Bound view of this service for the shared enrolment pipeline (shared/onboarding/enrolment.ts). */
    private enrolmentPort(): EnrolmentPort {
        return {
            profile: BUFFER_PROFILE,
            model: this.model,
            logger: this.logger,
            usersService: this.usersService,
            canonicalMobile: (mobile) => this.canonicalMobile(mobile),
            isMobileEnrolledAnywhere: (mobile) => this.isMobileEnrolledAnywhere(mobile),
            updateUser2FAStatus: (tgId, mobile) => this.updateUser2FAStatus(tgId, mobile),
            sendAccountNotice: (input) => this.sendAccountNotice(input),
            handleError: (error, context, mobile) => this.handleError(error, context, mobile),
            safeUnregisterClient: (mobile) => this.safeUnregisterClient(mobile),
        };
    }

    // ---- Buffer-specific: Pool management ----

    async addNewUserstoBufferClients(
        badIds: string[],
        goodIds: string[],
        clientsNeedingBufferClients: string[] = [],
        _bufferClientsPerClient?: Map<string, number>,
    ) {
        // Manual bulk enrol uses the same supply plan as the scheduled run, restricted to the
        // requested clients: dynamic per-client cap counted from the live pool + fleet engine
        // budget (tracker D10). It used to cap at a fixed 20 counted from 0, with no budget.
        const plan = await this.buildBufferSupplyPlan(clientsNeedingBufferClients.map((clientId) => ({ clientId })));
        this.logBufferSupplyPlan(plan);
        const needs = plan.entries
            .filter((entry) => entry.allocated > 0)
            .map((entry) => ({
                clientId: entry.clientId,
                ...entry.availability,
                totalNeeded: entry.allocated,
                calculationReason: entry.reason,
                priority: entry.priority,
            }));
        if (needs.length === 0) return;
        await this.addNewUserstoBufferClientsDynamic(badIds, goodIds, needs, plan.heldPerClient, plan.capPerClient);
    }

    async addNewUserstoBufferClientsDynamic(
        badIds: string[],
        goodIds: string[],
        clientsNeedingBufferClients: Array<{
            clientId: string;
            totalNeeded: number;
            windowNeeds: Array<{ window: string; available: number; needed: number; targetDate: string; minRequired: number }>;
            totalActive: number;
            totalNeededForCount: number;
            calculationReason: string;
            priority: number;
        }>,
        bufferClientsPerClient?: Map<string, number>,
        capPerClient?: Map<string, number>,
    ): Promise<{ createdCount: number; attemptedCount: number; createdEntries: CheckEntry[] }> {
        return runEnrolmentBatch({
            label: 'buffer',
            logger: this.logger,
            usersService: this.usersService,
            goodIds,
            needs: clientsNeedingBufferClients,
            countedPerClient: bufferClientsPerClient,
            capFor: (clientId) => capPerClient?.get(clientId) ?? this.MAX_HEALTHY_BUFFER_CLIENTS_PER_CLIENT,
            maxNewPerRun: this.config.maxNewClientsPerTrigger,
            inactiveSince: ClientHelperUtils.getDateStringDaysAgo(this.INACTIVE_USER_CUTOFF_DAYS, this.ONE_DAY_MS),
            enrolOne: (document, clientId, availableDate) => this.createBufferClientFromUser(document, clientId, availableDate),
        });
    }

    // ---- Buffer-specific: Distribution stats ----

    async getBufferClientsByClientId(clientId: string, status?: string): Promise<BufferClientDocument[]> {
        const filter: BufferClientQuery = { clientId };
        if (status) filter.status = status;
        return this.bufferClientModel.find(filter).exec();
    }

    async getBufferClientDistribution(): Promise<{
        totalBufferClients: number;
        unassignedBufferClients: number;
        activeBufferClients: number;
        inactiveBufferClients: number;
        distributionPerClient: Array<{
            clientId: string;
            assignedCount: number;
            activeCount: number;
            inactiveCount: number;
            needed: number;
            status: 'sufficient' | 'needs_more';
            neverUsed: number;
            usedInLast24Hours: number;
        }>;
        summary: {
            clientsWithSufficientBufferClients: number;
            clientsNeedingBufferClients: number;
            totalBufferClientsNeeded: number;
            maxBufferClientsPerTrigger: number;
            triggersNeededToSatisfyAll: number;
        };
    }> {
        const clients = await this.clientService.findAll();
        const now = new Date();
        const last24Hours = new Date(now.getTime() - this.ONE_DAY_MS);

        const [
            totalBufferClients, unassignedBufferClients, activeBufferClients, inactiveBufferClients,
            assignedCounts, activeCounts, inactiveCounts, neverUsedCounts, recentlyUsedCounts,
        ] = await Promise.all([
            this.bufferClientModel.countDocuments(),
            this.bufferClientModel.countDocuments({ clientId: { $exists: false } }),
            this.bufferClientModel.countDocuments({ status: 'active' }),
            this.bufferClientModel.countDocuments({ status: 'inactive' }),
            this.bufferClientModel.aggregate([{ $match: { clientId: { $exists: true, $ne: null } } }, { $group: { _id: '$clientId', count: { $sum: 1 } } }]),
            this.bufferClientModel.aggregate([{ $match: { clientId: { $exists: true, $ne: null }, status: 'active' } }, { $group: { _id: '$clientId', count: { $sum: 1 } } }]),
            this.bufferClientModel.aggregate([{ $match: { clientId: { $exists: true, $ne: null }, status: 'inactive' } }, { $group: { _id: '$clientId', count: { $sum: 1 } } }]),
            this.bufferClientModel.aggregate([{ $match: { clientId: { $exists: true, $ne: null }, status: 'active', $or: [{ lastUsed: { $exists: false } }, { lastUsed: null }] } }, { $group: { _id: '$clientId', count: { $sum: 1 } } }]),
            this.bufferClientModel.aggregate([{ $match: { clientId: { $exists: true, $ne: null }, status: 'active', lastUsed: { $gte: last24Hours } } }, { $group: { _id: '$clientId', count: { $sum: 1 } } }]),
        ]);

        const toMap = (arr: ClientCount[]) => new Map(arr.map((item) => [item._id, item.count]));
        const assignedCountMap = toMap(assignedCounts);
        const activeCountMap = toMap(activeCounts);
        const inactiveCountMap = toMap(inactiveCounts);
        const neverUsedCountMap = toMap(neverUsedCounts);
        const recentlyUsedCountMap = toMap(recentlyUsedCounts);

        const distributionPerClient = [];
        let clientsWithSufficient = 0, clientsNeedingMore = 0, totalNeeded = 0;

        for (const client of clients) {
            const activeCount = activeCountMap.get(client.clientId) || 0;
            const needed = Math.max(0, this.config.minTotalClients - activeCount);
            distributionPerClient.push({
                clientId: client.clientId,
                assignedCount: assignedCountMap.get(client.clientId) || 0,
                activeCount,
                inactiveCount: inactiveCountMap.get(client.clientId) || 0,
                needed,
                status: (needed === 0 ? 'sufficient' : 'needs_more') as 'sufficient' | 'needs_more',
                neverUsed: neverUsedCountMap.get(client.clientId) || 0,
                usedInLast24Hours: recentlyUsedCountMap.get(client.clientId) || 0,
            });
            if (needed === 0) clientsWithSufficient++; else { clientsNeedingMore++; totalNeeded += needed; }
        }

        return {
            totalBufferClients, unassignedBufferClients, activeBufferClients, inactiveBufferClients,
            distributionPerClient,
            summary: {
                clientsWithSufficientBufferClients: clientsWithSufficient,
                clientsNeedingBufferClients: clientsNeedingMore,
                totalBufferClientsNeeded: totalNeeded,
                maxBufferClientsPerTrigger: this.config.maxNewClientsPerTrigger,
                triggersNeededToSatisfyAll: Math.ceil(totalNeeded / this.config.maxNewClientsPerTrigger),
            },
        };
    }

    async getBufferClientsByStatus(status: ClientStatusType): Promise<BufferClient[]> {
        return this.bufferClientModel.find({ status }).exec();
    }

    async getBufferClientsWithMessages() {
        return this.bufferClientModel.find({}, { mobile: 1, status: 1, message: 1, clientId: 1, lastUsed: 1 }).exec();
    }

    /** Live-assignment selection must skip harsh / still-limited buffers. */
    protected getExtraAvailabilityFilter(): Record<string, unknown> {
        return buildSpamEligibleFilter();
    }

    /**
     * Replenishment must count what a swap can actually use (same rule as buildSpamEligibleFilter):
     * a harsh account checked within HARSH_RECHECK_AFTER_MS is not supply; a limited one counts only
     * from the day its limit lifts.
     */
    protected adjustSupplyDateForPoolState(doc: unknown, date: string | null, now: number, health?: AccountHealthView): string | null {
        if (!date) return date;
        // Reader R4 of the account split (S2): a newer accountHealth verdict (on mode) replaces the doc's spam fields;
        // the harsh rest stays anchored on the LAST verdict (as buildSpamEligibleFilter / R3 select), not on the
        // status-change time, so supply and selection agree.
        const spam = (health?.source === 'accountHealth' ? poolHealthFields(health) : doc) as { spamStatus?: string | null; limitedUntil?: Date | string | null; spamCheckedAt?: Date | string | null };
        if (spam.spamStatus === 'harsh') {
            const checkedAt = spam.spamCheckedAt ? new Date(spam.spamCheckedAt).getTime() : NaN;
            if (Number.isFinite(checkedAt) && now - checkedAt < HARSH_RECHECK_AFTER_MS) return null;
        }
        const until = spam.limitedUntil ? new Date(spam.limitedUntil).getTime() : NaN;
        if (Number.isFinite(until) && until > now) {
            const liftDate = ClientHelperUtils.toDateString(until);
            return liftDate > date ? liftDate : date;
        }
        return date;
    }

    /** Reader R4: accountHealth views for the supply docs, or null while R4 is off (no read, no extra await). */
    protected supplyHealthViews(docs: unknown[]): Promise<AccountHealthView[]> | null {
        const mode = accountFacetReadMode('health', 'R4');
        if (mode === 'off') return null;
        return resolveAccountHealthViews(
            accountFacetReadCollectionOf(this.bufferClientModel, ACCOUNT_HEALTH_READ_COLLECTION), 'R4',
            docs.map((doc) => ({ mobile: (doc as { mobile?: unknown } | null)?.mobile, doc: doc as AccountHealthPoolFields })), { mode, logger: this.logger },
        );
    }

    async getLeastRecentlyUsedBufferClients(clientId: string, limit: number = 1): Promise<BufferClient[]> {
        return await this.getLeastRecentlyUsedClients(clientId, limit) as BufferClient[];
    }

    async getNextAvailableBufferClient(clientId: string): Promise<BufferClientDocument | null> {
        const clients = await this.getLeastRecentlyUsedBufferClients(clientId, 1);
        return clients.length > 0 ? clients[0] as BufferClientDocument : null;
    }

    async getUnusedBufferClients(hoursAgo: number = 24, clientId?: string): Promise<BufferClientDocument[]> {
        return await this.getUnusedClients(hoursAgo, clientId) as BufferClientDocument[];
    }

    private async sendBufferCheckSummaryNotification(
        totalUpdates: number,
        createdCount: number,
        attemptedCount: number,
        updatedEntries: CheckEntry[],
        createdEntries: CheckEntry[],
        supplyPlan?: BufferSupplyPlan,
    ): Promise<void> {
        const distribution = await this.getBufferClientDistribution();
        const summary = buildCheckSummaryNotification({
                kind: 'Buffer',
                active: distribution.activeBufferClients,
                inactive: distribution.inactiveBufferClients,
                unassigned: distribution.unassignedBufferClients,
                totalUpdates,
                createdCount,
                attemptedCount,
                totalNeeded: distribution.summary.totalBufferClientsNeeded,
                clientsNeedingMore: distribution.summary.clientsNeedingBufferClients,
                perClient: distribution.distributionPerClient,
                updatedEntries,
                createdEntries,
                perClientLimit: 10,
            });
        const supplyTable = supplyPlan ? this.buildSupplyPlanTable(supplyPlan) : null;
        if (supplyTable) (summary.tables ??= []).push(supplyTable);
        const eventsTable = eventsToTable(currentNoticeBatch()?.drain() ?? [], 'Events');
        if (eventsTable) (summary.tables ??= []).push(eventsTable);
        await sendNoticeBatched(
            (input) => this.botsService.sendMessageByCategory(ChannelCategory.ACCOUNT_NOTIFICATIONS, input, undefined, false),
            summary,
        );
    }

    /** Per-client supply audit for the run summary: what counted, what was excluded and why, the target and the enrolment. */
    buildSupplyPlanTable(plan: BufferSupplyPlan): { title: string; columns: string[]; rows: string[][] } | null {
        if (!plan.entries.length) return null;
        const rows = plan.entries.map((e) => [
            e.clientId,
            String(e.counted),
            `${e.countedByKind.limited_soon}l/${e.countedByKind.pipeline}w`,
            String(e.excluded.harsh || 0),
            String((e.excluded.never_checked || 0) + (e.excluded.stale_free || 0)),
            String(e.consumed),
            `${e.target}/${e.cap}`,
            String(e.need),
            String(e.allocated),
        ]);
        const fleet = plan.fleet;
        const budgetNote = plan.mode === 'legacy'
            ? `legacy${plan.invalidConfig.length ? `, bad config: ${plan.invalidConfig.join(',')}` : ''}`
            : `budget ${fleet.budget}, 7d enrolled ${fleet.enrolledLast7d}/${fleet.weeklyCeiling}, warming ${fleet.fleetWarming}/${fleet.pipelineCapacity}`;
        return {
            title: `Supply plan (${budgetNote})`,
            columns: ['Client', 'Usable', 'Limited/Warming', 'Harsh', 'Unchecked', 'Swaps', 'Target/Cap', 'Need', 'Enrol'],
            rows,
        };
    }
}
