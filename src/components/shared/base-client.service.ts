import { BadRequestException, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Model, Document } from 'mongoose';
import { Channel } from '../channels/schemas/channel.schema';
import { TelegramService } from '../Telegram/Telegram.service';
import { sleep } from 'telegram/Helpers';
import { UsersService } from '../users/users.service';
import { ActiveChannelsService } from '../active-channels/active-channels.service';
import { ClientService } from '../clients/client.service';
import { ChannelsService } from '../channels/channels.service';
import { parseError } from '../../utils/parseError';
import { CLIENT_BUSY_OTHER_SESSION, connectionManager } from '../Telegram/utils/connection-manager';
import { SessionService } from '../session-manager';
import { Logger } from '../../utils/logger';
import { ActiveChannel } from '../active-channels';
import { channelInfo } from '../../utils/telegram-utils/channelinfo';
import TelegramManager from '../Telegram/TelegramManager';
import { Client } from '../clients';
import { User } from '../users';
import * as fs from 'fs';
import path from 'path';
import { Api } from 'telegram';
import { TelegramClient } from 'telegram';
import { computeCheck } from 'telegram/Password';
import { StringSession } from 'telegram/sessions';
import isPermanentError from '../../utils/isPermanentError';
import { isForeign2faError } from '../../utils/isForeign2faError';
import isDeadChannelError from '../../utils/isDeadChannelError';
import { hasTelegramErrorCode, isFloodWaitError } from '../../utils/telegram-error-code';
import type { JoinRequestDocument } from '../join-requests/join-request.schema';
import type { BotsService } from '../bots/bots.service';
import { ChannelCategory } from '../bots/channel-category.enum';
import { downloadFileFromUrl } from '../Telegram/manager/helpers';
import { generateTGConfig } from '../Telegram/utils/generateTGConfig';
import type { NotificationSeverity, RichNotificationField, RichNotificationInput } from '../../utils/rich-message';
import { currentNoticeBatch, eventsToTable, sendNoticeBatched } from '../../utils/notice-batch';
import type { NoticeBatch } from '../../utils/notice-batch';
import { ClientHelperUtils } from './client-helper.utils';
import { ensurePoolClaimIndex, POOL_CLAIM_COLLECTION } from './onboarding/pool-claim';
import { BUFFER_PROFILE, HEALTH_CHECK_CONNECTIONS_PER_RUN, ONBOARDING_PACING, PROMOTE_PROFILE, type PacingDraw, type PoolProfile } from './onboarding/pool-profile';
import { buildEnrolmentExclusions } from './onboarding/candidate-source';
import type { CheckEntry } from './check-summary-notification';
import { performOrganicActivity, OrganicIntensity } from './organic-activity';
import { PersonaPool, PersonaAssignment, generateCandidateCombinations, personaKey } from '../../utils/persona-assignment';
import { nameMatchesAssignment, lastNameMatches } from '../../utils/homoglyph-normalizer';
import {
    getWarmupPhaseAction,
    WarmupPhase,
    WarmupPhaseType,
    WarmupAction,
    calculateWarmupPriority,
    isAccountReady,
    isAccountWarmingUp,
    MIN_CHANNELS_FOR_MATURING,
    WARMUP_PHASE_THRESHOLDS,
    GROWING_ADVANCE_DEADLINE_DAYS,
    getGrowingDaysInPhase,
    getWarmupActionDueAt,
    isWarmupSlotAction,
} from './warmup-phases';
import { canonicalizeMobile, mobilesEqual } from './mobile-utils';
import { checkParkedSession, describeParkedVerdict, PARKED_SESSION_BUSY, type ParkedGuardDb, type ParkedSessionVerdict } from '../clients/parked-session-guard';
import { maskMobile } from '../monitor/monitor-util';
import { ageDays, emitAcctEvent, errorCodeToken, forgetAcct, isoSeconds, rememberAcct } from './acct-event';
import { accountRoleEventsCollectionOf, classifyRoleEventReason, recordAccountRoleEventSoon, type AccountRoleEventInput } from '../clients/account-role-events';
import { accountFacetReadCollectionOf, type AccountHealthView } from './account-facet-read';
import { ACCOUNT_HEALTH_COLLECTION } from './account-health';
import { checkPoolSessionInUse } from './pool-session-in-use';
import { withTimeout } from '../../utils/withTimeout';
import { listPoolAuthorizations, type PoolAuthorizationsResult } from './pool-authorizations';
import { canonMobile, clearChannelTtlOnOwner, createChannelOnOwner, ownerMobileForms, type DbLike, type OwnerChannelDeps, type OwnerChannelResult, type OwnerChannelSpec, type OwnerTtlResult } from '../client-channels/client-channel-create';
import { channelOwnerExclusion } from '../client-channels/channel-owner-guard';
import { discussionClient, ensureDiscussionOnOwner, type DiscussionSpec, type DiscussionResult } from '../client-channels/client-channel-discussion';
import { decidePoolRetire, evidenceFromError, isAccountWideReason, isDuplicateKeyCollision, isSessionScopedReason, retireEvidenceFor, retireGuardLine, sameSessionKey, withFailedSession, type RetireEvidence } from './session-retire-guard';
import { acquireCmsPoolLease, type CmsLeaseAcquire, type CmsPoolLease, type LeaseDb } from './cms-pool-lease';
import { createNewSession as createNewSessionFromContext } from '../Telegram/manager/auth-operations';
import { TelegramLogger } from '../Telegram/utils/telegram-logger';
import { applyAuthTtl, authTtlFresh, type AuthTtlFields } from './auth-ttl';
import { privacyHideAfterFailure, privacyHideDue, privacyHideDueFilter, PRIVACY_HIDE_MAX_ATTEMPTS, type PrivacyHideState } from './old-main-hide';
import {
    CHANNEL_SUPPLY,
    claimRejoins,
    formatSupplyLine,
    readJoinHealthSkips,
    saturatedRejoinIds,
    supplyMobileKey,
    supplyNeed,
} from './channel-supply';

/**
 * Configuration constants that differ between buffer and promote clients.
 */
export interface ClientConfig {
    joinChannelInterval: number;
    leaveChannelInterval: number;
    leaveChannelBatchSize: number;
    channelProcessingDelay: number;
    channelTarget: number;
    maxJoinsPerSession: number;
    maxNewClientsPerTrigger: number;
    minTotalClients: number;
    maxMapSize: number;
    cooldownHours: number;
    clientProcessingDelay: number;
    maxChannelJoinsPerDay: number;
    joinsPerMobilePerRound: number;
    /**
     * Minimum joined channels required by the consuming runtime before this pool is
     * operational. Optional for backwards-compatible custom/test implementations;
     * production pool services set it explicitly.
     */
    operationalChannelThreshold?: number;
}

/** Foreign 2FA retirement reason (account-level verdict: no Telegram token, passed with `{ accountWide: true }`). */
/** failedSession for an error from a fresh login (codex review 2026-11-30): matches no stored key, so it retires nothing. */
export const NEW_LOGIN_SESSION = 'cms:new-login';
const FOREIGN_2FA_REASON = 'foreign_2fa: Foreign 2FA password, not ours. Account unrecoverable if session dies';

export const ClientStatus = {
    ACTIVE: 'active',
    INACTIVE: 'inactive',
} as const;

export type ClientStatusType = typeof ClientStatus[keyof typeof ClientStatus];

/**
 * Common document fields shared by buffer and promote client schemas.
 */
export interface BaseClientDocument extends Document {
    tgId: string;
    mobile: string;
    session?: string;
    availableDate: string;
    channels: number;
    clientId?: string;
    status: ClientStatusType;
    message?: string;
    lastUsed?: Date;
    lastChecked?: Date;
    /** Last periodic health-check attempt (success or failure); orders/limits never-checked retries. */
    lastHealthCheckAttemptAt?: Date;
    /** Last successful connect by a join turn or a health/reconnect check (the weekly reconnect orders by it). */
    lastConnectedAt?: Date;
    /** Telegram inactive-session TTL (days) last seen; 365 once set (shared/auth-ttl.ts). */
    authTtlDays?: number;
    authTtlCheckedAt?: Date;
    /** Last light touch of the users backup (its own key, never the pool key); orders the backup keepalive. */
    inUse?: boolean;
    privacyUpdatedAt?: Date;
    /** Old-main privacy hide still owed after a swap (old-main-hide.ts); buffer pool only. */
    privacyHide?: PrivacyHideState | null;
    twoFASetAt?: Date;
    otherAuthsRemovedAt?: Date;
    profilePicsUpdatedAt?: Date;
    nameBioUpdatedAt?: Date;
    profilePicsDeletedAt?: Date;
    username?: string;
    usernameUpdatedAt?: Date;
    createdAt?: Date;
    updatedAt?: Date;
    lastUpdateAttempt?: Date;
    failedUpdateAttempts?: number;
    lastUpdateFailure?: Date;
    // Warmup fields
    warmupPhase?: WarmupPhaseType;
    warmupJitter?: number;
    enrolledAt?: Date;
    organicActivityAt?: Date;
    sessionRotatedAt?: Date | null;
    // Persona assignment fields
    assignedFirstName?: string;
    assignedLastName?: string;
    assignedBio?: string;
    assignedProfilePics?: string[];
}

/** Options for BaseClientService.update(). */
export interface BaseClientUpdateOptions {
    /** buffer only: `by` of the accountHealth mirror when a spam field is written. */
    accountHealthBy?: string;
    /** Called with the doc's status BEFORE this write (null when it had none); see findOneAndUpdateCapturingBefore. */
    onBeforeStatus?: (status: string | null) => void;
}

export type BaseClientUpdate = Partial<Pick<
    BaseClientDocument,
    | 'session'
    | 'availableDate'
    | 'channels'
    | 'clientId'
    | 'status'
    | 'message'
    | 'lastUsed'
    | 'lastChecked'
    | 'lastHealthCheckAttemptAt'
    | 'lastConnectedAt'
    | 'authTtlDays'
    | 'authTtlCheckedAt'
    | 'inUse'
    | 'privacyUpdatedAt'
    | 'privacyHide'
    | 'twoFASetAt'
    | 'otherAuthsRemovedAt'
    | 'profilePicsUpdatedAt'
    | 'nameBioUpdatedAt'
    | 'profilePicsDeletedAt'
    | 'username'
    | 'usernameUpdatedAt'
    | 'createdAt'
    | 'updatedAt'
    | 'lastUpdateAttempt'
    | 'failedUpdateAttempts'
    | 'lastUpdateFailure'
    | 'warmupPhase'
    | 'warmupJitter'
    | 'enrolledAt'
    | 'organicActivityAt'
    | 'sessionRotatedAt'
>>;

export interface ProcessClientResult {
    updateCount: number;
    updateSummary?: string | null;
}

export interface ReadyRotationSweepResult {
    /** Number of candidates that reached a terminal ready-rotation outcome this run. */
    attempted: number;
    rotated: number;
    deferred: number;
    skipped: number;
}

type PasswordVerificationStatus = 'ours' | 'foreign' | 'unknown';
type ObjectPathSegment = string | number;
type MongoQuery = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One availability window's supply/demand snapshot. */
export interface WindowNeed {
    window: string;
    available: number;
    needed: number;
    targetDate: string;
    minRequired: number;
}

/** Projected available count for a window at its target date. */
export interface ProjectedWindowCount {
    window: string;
    available: number;
    targetDate: string;
}

/**
 * Availability window calculation result.
 */
export interface AvailabilityNeeds {
    totalNeeded: number;
    windowNeeds: WindowNeed[];
    totalActive: number;
    totalNeededForCount: number;
    calculationReason: string;
    priority: number;
    readyActive: number;
    warmingPipeline: number;
    replenishmentWindowNeeds: WindowNeed[];
    projectedWindowCounts: ProjectedWindowCount[];
}

// Re-export for subclasses
export { WarmupPhase, WarmupAction, isAccountReady, isAccountWarmingUp, getWarmupPhaseAction, calculateWarmupPriority, performOrganicActivity };

/**
 * Abstract base class for buffer and promote client services.
 * Contains all shared logic: memory management, warmup execution, channel queues,
 * health checks, availability calculations, and stats.
 *
 * Subclasses implement type-specific behavior via abstract methods.
 */
/** What a pool's post-warmup enrolment planner receives from the shared warmup run. */
export interface WarmupRunContext<TDoc> {
    clients: Client[];
    assigned: TDoc[];
    goodIds: string[];
    now: number;
    totalUpdates: number;
    updatedEntries: CheckEntry[];
}

/** M5 (review 2026-11-30): new backup logins per health-check or heal run. */
export const BACKUP_LOGINS_PER_RUN = 5;
/**
 * Capped passes over the pool (codex b2-r3 / b2-r5): docs in mobile order, starting after `cursor` and wrapping, so a
 * capped run never re-checks the same first N accounts every time.
 */
export function rotateAfterCursor<T extends { mobile?: unknown }>(docs: readonly T[], cursor: string | undefined): T[] {
    const ordered = [...docs].sort((a, b) => String(a.mobile).localeCompare(String(b.mobile)));
    if (!cursor) return ordered;
    const start = ordered.findIndex((d) => String(d.mobile) > cursor);
    return start > 0 ? [...ordered.slice(start), ...ordered.slice(0, start)] : ordered;
}

/** M5: accounts healDeadSessions connects per run unless the caller passes `limit`. */
export const HEAL_DEFAULT_LIMIT = 50;

/** Cap on reading the account's login list before a backup repair. A slow reply changes nothing. */
const LOGIN_LIST_TIMEOUT_MS = 10_000;

/** A login-list read error as one short name: `timeout`, the Telegram RPC code (e.g. AUTH_KEY_UNREGISTERED), or the class name. */
function loginListErrorName(error: unknown): string {
    const e = error as { errorMessage?: unknown; message?: unknown; name?: unknown } | null;
    if (typeof e?.message === 'string' && e.message.startsWith('login list timeout')) return 'timeout';
    const name = typeof e?.errorMessage === 'string' && e.errorMessage ? e.errorMessage : typeof e?.name === 'string' && e.name ? e.name : 'unknown';
    return name.replace(/\s+/g, '_').replace(/\d{6,}/g, (r) => `****${r.slice(-4)}`).slice(0, 60);
}

/**
 * Weekly reconnect (owner 2026-12-02: "reconnects of every entry at least once a week"). An entry is
 * due once its last connect (lastConnectedAt, lastChecked or organicActivityAt, whichever is latest)
 * is 6 days old, so the hourly runs reach it before 7 days.
 */
export const RECONNECT_DUE_MS = 6 * 24 * 60 * 60 * 1000;
/**
 * Most connects per hourly reconnect run (2026-12-04). Each check waits for the join lane, about one
 * join turn (~7.5 min measured on cms), so 7 x 7.5 = 52.5 min fits the hour. Weekly guarantee:
 * 7 x 168 runs = 1,176 connects/week, against 605 buffer and 315 promote entries.
 */
export const RECONNECT_MAX_PER_RUN = 7;

/**
 * Connects per reconnect run of `windowHours`: the population spread over 144 h (6 days), or the due
 * backlog over 12 h, whichever is larger, times the hours the run covers; at most `cap`. The 12 h
 * backlog term keeps any due entry under 7 days after a burst (a restart, a backlog at launch).
 */
export function reconnectQuota(population: number, due: number, cap: number = RECONNECT_MAX_PER_RUN, windowHours = 1): number {
    return Math.min(cap, Math.max(Math.ceil((population * windowHours) / 144), Math.ceil((due * windowHours) / 12)));
}

/** Buffer reconnect runs every 4 h (owner 2026-12-04): cms-buffer-reconnect cron `17 *\/4 * * *`. */
export const BUFFER_RECONNECT_WINDOW_HOURS = 4;
/** Owner 2026-12-04: 4x the old hourly cap of 20, for the 4 h window. The time limit usually ends the run first. */
export const BUFFER_RECONNECT_MAX_PER_RUN = 80;
/** A buffer run stops at 3 h 50 min, so it ends before the next 4-hourly run starts. */
export const BUFFER_RECONNECT_TIME_LIMIT_MS = (3 * 60 + 50) * 60 * 1000;

/** How one reconnect run is sized. Defaults: hourly window, RECONNECT_MAX_PER_RUN, no time limit. */
export interface ReconnectRunOptions {
    cap?: number;
    windowHours?: number;
    timeLimitMs?: number;
}

export const BUFFER_RECONNECT_RUN: Readonly<ReconnectRunOptions> = Object.freeze({
    cap: BUFFER_RECONNECT_MAX_PER_RUN,
    windowHours: BUFFER_RECONNECT_WINDOW_HOURS,
    timeLimitMs: BUFFER_RECONNECT_TIME_LIMIT_MS,
});

/** Why a reconnect run ended: quota reached, due list done, time limit, a newer run started, or a throw. */
export type ReconnectStopReason = 'quota' | 'list_end' | 'time_limit' | 'superseded' | 'error';

export interface ReconnectRunResult {
    population: number;
    due: number;
    quota: number;
    /** Checks that connected and passed. */
    connected: number;
    /** Checks that connected (or tried) and failed. connected + failed counts toward the quota. */
    failed: number;
    skipped: number;
    elapsedMs: number;
    reason: ReconnectStopReason;
}

/** Counters one run fills as it goes; oldestLastConnect: undefined = no due entry, 0 = never connected. */
type ReconnectRunStats = Omit<ReconnectRunResult, 'elapsedMs' | 'reason'> & { oldestLastConnect: number | undefined };

export abstract class BaseClientService<TDoc extends BaseClientDocument> implements OnModuleInit, OnModuleDestroy {
    protected readonly logger: Logger;
    protected joinChannelMap: Map<string, (Channel | ActiveChannel)[]> = new Map();
    protected leaveChannelMap: Map<string, string[]> = new Map();
    protected joinChannelIntervalId: NodeJS.Timeout | null = null;
    protected leaveChannelIntervalId: NodeJS.Timeout | null = null;
    protected isJoinChannelProcessing: boolean = false;
    protected isLeaveChannelProcessing: boolean = false;
    // Dedicated reentrancy flags that replace the old GLOBAL cross-operation maintenance lock.
    // Each long-running operation guards only ITSELF (join/leave already had their own flags above).
    // Cross-operation exclusion (warmup vs join) was removed on purpose: overlapping Telegram work on
    // a session is harmless (worst case a transient FLOOD_WAIT the retry/backoff absorbs) and the old
    // global lock was starving the daily warmup-check for hours while the join sweep held it.
    protected isWarmupCheckProcessing: boolean = false;        // guards checkBuffer/PromoteClients vs itself
    protected isPrepareJoinChannelsProcessing: boolean = false; // guards the prepare-join sweep vs itself
    /**
     * A sweep that fired while a join round or leave round ran (review 2026-11-22). Kept with its
     * own arguments and run as a real sweep (runJoinSweep: prepare + scope + prepare lock) when
     * the busy round ends; kept again if something is still busy then.
     */
    protected pendingJoinSweep: { skipExisting: boolean; clientId?: string } | null = null;
    /** Scope of the sweep holding the prepare lock right now (null when none runs). */
    protected runningJoinSweepScope: { clientId?: string } | null = null;

    /** An all-client sweep covers every scope; a client sweep covers only the same client. */
    protected joinSweepCovers(running: { clientId?: string }, pending: { clientId?: string }): boolean {
        return !running.clientId || running.clientId === pending.clientId;
    }
    /**
     * Wall-clock budget for one join round (owner 2026-11-21). A round is serial: per mobile up
     * to joinsPerMobilePerRound joins 90-180 s apart (~6.5 min), so 100 queued mobiles took ~11 h
     * and the 3-hourly sweep logged "skipping re-entry" (x25 on 11-21). 150 min < the 3 h sweep
     * gap; the rest of the queue continues next round. Per-account pacing is unchanged.
     */
    protected readonly JOIN_ROUND_TIME_BUDGET_MS = 150 * 60 * 1000;
    protected activeTimeouts: Set<NodeJS.Timeout> = new Set();

    protected readonly ONE_DAY_MS = 24 * 60 * 60 * 1000;
    protected readonly THREE_MONTHS_MS = 3 * 30 * this.ONE_DAY_MS;
    protected readonly INACTIVE_USER_CUTOFF_DAYS = 90;

    // Dynamic availability windows (same for both types)
    protected readonly AVAILABILITY_WINDOWS = [
        { name: 'today', days: 0, minRequired: 3 },
        { name: 'tomorrow', days: 1, minRequired: 5 },
        { name: 'oneWeek', days: 7, minRequired: 7 },
        { name: 'tenDays', days: 10, minRequired: 9 },
    ];

    protected readonly MAX_FAILED_ATTEMPTS = 3;
    protected readonly FAILURE_RESET_DAYS = 7;
    protected readonly FAILURE_RETRY_BACKOFF_HOURS = 24;
    // Warmup throughput, sized from demand (owner 2026-11-21). Measured 11-21: ~10 mains/day
    // consumed, ~27% of enrolled accounts retire before ready, so the fleet needs
    // ceil(10 x 7 / 0.73) = 96 new accounts/week to graduate. Each account needs 7 slot steps
    // (privacy, 2FA, remove auths, delete photos, name/bio, username, photo), 3 of them sensitive.
    // Steady state = 96 x 7 / (7 days x 4 runs) = 24 mutations/run, 96 x 3 / 28 = 10.3 sensitive/run.
    // The old fixed floor of 8/run (log "297 eligible, effective cap=8") warmed ~3/day.
    // Per-ACCOUNT pacing is unchanged: one action per account per run (cooldownHours), the
    // 2-3 day gaps between identity steps, and the 15-25 s sleeps around every action. Only the
    // number of accounts served per run grows.
    // getEffectiveUpdatesCap(due, runsLeft) = clamp(ceil(due / runsLeft), MIN, MAX).
    protected readonly MAX_UPDATES_PER_CYCLE = 40;          // ceiling: steady 24/run + backlog drain headroom
    protected readonly MIN_UPDATES_PER_CYCLE = 8;           // floor — baseline throughput on a light backlog
    protected readonly WARMUP_RUNS_PER_DAY = 4;             // scheduler fires 4x daily (cms-buffer-check / maintenance-promote-client-check)

    // Separate per-run cap for HIGH-RISK Telegram actions (2FA set, revoking other sessions,
    // username changes). 13/run = 364 sensitive steps/week. It also sets the enrolment ceiling at
    // 85% of that capacity (engineWeeklyCeiling(13, 4) = 103/week >= 96 needed), so 103 x 3 = 309
    // steps leave 55/week of headroom for retries (review 2026-11-22: 11/run left 2/week).
    // A failed sensitive step counts in full: worst-case sensitive Telegram attempts stay 13/run.
    // Lightweight actions (privacy, photo delete/upload, organic) fall under the normal cap only.
    protected readonly MAX_SENSITIVE_ACTIONS_PER_CYCLE = 13;
    /**
     * Non-slot actions that never connect to Telegram (DB writes only: the phase write,
     * lastUpdateAttempt, advance_to_ready). They run even when the mutation cap is full, so a full
     * cap never blocks identity -> growing (needed by the join filter) or maturing -> ready.
     */
    protected static readonly DB_ONLY_WARMUP_ACTIONS: ReadonlySet<string> = new Set(['wait', 'join_channels', 'advance_to_ready']);
    /** A due slot step not done this long after it became due is logged `warmup-health kind=stuck`. */
    protected readonly WARMUP_STUCK_AFTER_MS = 48 * 60 * 60 * 1000;

    // Per-run cap for 'organic_only' activity. organic_only is what a day-gated account (waiting
    // out an inter-step cooldown) resolves to — it performs no phase MUTATION but still connects a
    // TG client and runs ~20s of activity to keep the account looking alive. Left uncapped it
    // monopolizes the serial warmup run: with 200+ gated accounts a single run spends the whole
    // window (and the isWarmupCheckProcessing lock) doing organic no-ops, so accounts with a REAL
    // step waiting never get reached and ready-rotation is blocked the entire time. This cap keeps
    // the liveness signal without letting organic starve mutation progress. Gated accounts beyond
    // the cap are simply skipped this run (their lastUpdateAttempt is untouched, so they stay
    // eligible next run) — they lose nothing but a single organic tick.
    protected readonly MAX_ORGANIC_ACTIONS_PER_CYCLE = 5;

    protected static readonly SENSITIVE_WARMUP_ACTIONS: ReadonlySet<string> = new Set([
        'set_2fa', 'remove_external_login_sessions', 'update_username',
    ]);

    /**
     * Per-run mutation cap sized from the real backlog: the slot steps due NOW spread over the
     * warmup runs left today (this one included), clamped to [MIN, MAX]. The day's last run takes
     * whatever is still due (up to MAX), so a due step waits at most a day. Pure, no I/O.
     *
     * @param dueSlotActions eligible accounts whose planned action is a slot step (isWarmupSlotAction)
     * @param runsLeftToday warmup runs left today including this one (getWarmupRunsLeftToday)
     */
    protected getEffectiveUpdatesCap(dueSlotActions: number, runsLeftToday: number = this.WARMUP_RUNS_PER_DAY): number {
        const due = Math.max(0, Math.floor(dueSlotActions || 0));
        const runs = Math.max(1, Math.floor(runsLeftToday || 1));
        return Math.max(this.MIN_UPDATES_PER_CYCLE, Math.min(this.MAX_UPDATES_PER_CYCLE, Math.ceil(due / runs)));
    }

    /**
     * Warmup runs left in the IST day including the current one. The 4 daily runs sit one per
     * 6-hour IST quarter (buffer 01/07/13/19:17, promote 04/10/16/22:43), so the quarter index
     * tells how many are left: first quarter 4, last quarter 1.
     */
    protected getWarmupRunsLeftToday(now: number): number {
        const ist = new Date(now + 5.5 * 60 * 60 * 1000);
        const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
        const slot = Math.floor(minutes / (1440 / this.WARMUP_RUNS_PER_DAY));
        return Math.max(1, this.WARMUP_RUNS_PER_DAY - slot);
    }

    /** True if a warmup action is high-risk (sensitive) and should count against the sensitive sub-cap. */
    protected isSensitiveWarmupAction(action: string | undefined): boolean {
        return !!action && BaseClientService.SENSITIVE_WARMUP_ACTIONS.has(action);
    }
    // Session rotation is deliberately paced. A normal warmup pass never handles
    // READY accounts; the dedicated scheduler handles at most one terminal READY
    // outcome per run to avoid bursts of sensitive Telegram session activity.
    protected readonly MAX_READY_ROTATIONS_PER_SWEEP = 1;
    // (The global cross-operation maintenance lock was removed — each long-running operation now
    //  guards only itself via its own reentrancy flag: isJoinChannelProcessing,
    //  isLeaveChannelProcessing, isWarmupCheckProcessing, isPrepareJoinChannelsProcessing.)
    /** Advisory-only: a non-terminal account warming longer than this gets an operator log line
     *  (see logIfLongWarming). It NEVER inactivates the account — age is not a retirement trigger;
     *  only permanent Telegram failures are. Purely for visibility into channel-supply/other stalls. */
    protected readonly LONG_WARMING_ALERT_DAYS = 60;
    protected dailyJoinCounts: Map<string, number> = new Map();
    protected dailyJoinDate: string = '';
    /** Tracks per-mobile transient join failures in the current loop. Reset on each refill. */
    protected joinFailureCounts: Map<string, number> = new Map();
    /** Per mobile while its Telegram warm-up step runs: '-' or the first code handleError saw. processClient empties it. */
    private readonly stepErrorCodes = new Map<string, string>();
    protected readonly MAX_JOIN_FAILURES_PER_MOBILE = 3;
    /** clientId scope from the HTTP trigger — refill respects this so a client-specific trigger doesn't spill. */
    protected joinScopeClientId: string | null = null;

    protected resetDailyJoinCountersIfNeeded(): void {
        const today = ClientHelperUtils.getTodayDateString();
        if (today !== this.dailyJoinDate) {
            this.dailyJoinCounts.clear();
            this.dailyJoinDate = today;
        }
    }

    protected getDailyJoinCount(mobile: string): number {
        this.resetDailyJoinCountersIfNeeded();
        return this.dailyJoinCounts.get(mobile) || 0;
    }

    protected incrementDailyJoinCount(mobile: string): void {
        this.dailyJoinCounts.set(mobile, this.getDailyJoinCount(mobile) + 1);
    }

    protected isMobileDailyCapped(mobile: string): boolean {
        return this.getDailyJoinCount(mobile) >= this.config.maxChannelJoinsPerDay;
    }

    /** Fresh accounts never mass-leave: joins are allowed in these phases, leaves are not.
     *  Live 2026-10-21: an account enrolled that day left 438 can't-send chats in 3h. */
    protected static readonly NO_LEAVE_WARMUP_PHASES: ReadonlySet<string> = new Set<string>([
        WarmupPhase.ENROLLED,
        WarmupPhase.SETTLING,
        WarmupPhase.IDENTITY,
    ]);
    /** Per-mobile daily leave cap. Same day key and reset as the daily join cap. */
    protected readonly MAX_LEAVES_PER_DAY = 20;
    protected dailyLeaveCounts: Map<string, number> = new Map();
    protected dailyLeaveDate: string = '';

    protected resetDailyLeaveCountersIfNeeded(): void {
        const today = ClientHelperUtils.getTodayDateString();
        if (today !== this.dailyLeaveDate) {
            this.dailyLeaveCounts.clear();
            this.dailyLeaveDate = today;
        }
    }

    protected getRemainingDailyLeaves(mobile: string): number {
        this.resetDailyLeaveCountersIfNeeded();
        return Math.max(0, this.MAX_LEAVES_PER_DAY - (this.dailyLeaveCounts.get(mobile) || 0));
    }

    protected addDailyLeaveCount(mobile: string, count: number): void {
        this.resetDailyLeaveCountersIfNeeded();
        this.dailyLeaveCounts.set(mobile, (this.dailyLeaveCounts.get(mobile) || 0) + count);
    }

    /**
     * Single entry point for queueing can't-send chats to leave (prep sweep + refill, promote and
     * buffer). Skips fresh warmup phases and mobiles that used today's leave allowance; the next
     * prep/refill run re-queues whatever is still needed.
     */
    protected queueLeaveChannelsIfAllowed(doc: Pick<BaseClientDocument, 'mobile' | 'warmupPhase'>, channels: string[]): boolean {
        const mobile = doc.mobile;
        const phase = doc.warmupPhase || WarmupPhase.ENROLLED;
        if (BaseClientService.NO_LEAVE_WARMUP_PHASES.has(phase)) {
            this.logger.debug(`${maskMobile(mobile)} in ${phase}: not queueing ${channels?.length ?? 0} channels to leave`);
            return false;
        }
        if (this.getRemainingDailyLeaves(mobile) <= 0) {
            this.logger.debug(`${maskMobile(mobile)} hit daily leave cap (${this.MAX_LEAVES_PER_DAY}), not queueing leaves`);
            return false;
        }
        return this.safeSetLeaveChannelMap(mobile, channels);
    }

    /**
     * Use a stable per-attempt cooldown jitter so scheduler prechecks and processClient()
     * make the same decision for the same mobile + lastUpdateAttempt.
     */
    protected getEffectiveCooldownMs(mobile: string, lastUpdateAttempt: number): number {
        const baseCooldownMs = this.config.cooldownHours * 60 * 60 * 1000;
        if (lastUpdateAttempt <= 0) return baseCooldownMs;

        const seed = `${mobile}:${lastUpdateAttempt}`;
        const hashToUnit = (input: string): number => {
            let hash = 0;
            for (let i = 0; i < input.length; i++) {
                hash = ((hash << 5) - hash + input.charCodeAt(i)) | 0;
            }
            return (hash >>> 0) / 0xffffffff;
        };

        // Average 3 deterministic uniforms to bias toward the middle of the range.
        const averagedUnit =
            (hashToUnit(`${seed}:a`) + hashToUnit(`${seed}:b`) + hashToUnit(`${seed}:c`)) / 3;
        const minJitterMs = -30 * 60 * 1000;
        const maxJitterMs = 60 * 60 * 1000;
        const jitterMs = Math.round(minJitterMs + averagedUnit * (maxJitterMs - minJitterMs));

        return baseCooldownMs + jitterMs;
    }

    protected isOnCooldown(mobile: string, lastUpdateAttempt: Date | string | null | undefined, now: number): boolean {
        const lastAttemptTs = ClientHelperUtils.getTimestamp(lastUpdateAttempt);
        if (lastAttemptTs <= 0) return false;
        return now - lastAttemptTs < this.getEffectiveCooldownMs(mobile, lastAttemptTs);
    }

    /**
     * Which accounts the join sweep and refill may pick (owner 2026-11-21): growing accounts (the
     * phase that exists to join, below channelTarget), and later phases (maturing / ready /
     * session_rotated) only while below the pool's operational floor. Pools with channelSupply also
     * pick runtime senders (session_rotated at or above the floor): channelTarget does not cap them.
     * The chat ceiling is checked on the live chat count (queueChannelSupply), which backs a full sender off.
     * Enrolled / settling / identity never join: before 11-21 they filled the 100 map slots and
     * 39 of 43 growing buffer accounts sat at 0 channels for 21-32 days.
     */
    protected getJoinCapacityEligibilityFilter(): MongoQuery {
        return {
            $or: [
                { warmupPhase: WarmupPhase.GROWING, channels: { $lt: this.config.channelTarget } },
                {
                    warmupPhase: { $in: [WarmupPhase.MATURING, WarmupPhase.READY, WarmupPhase.SESSION_ROTATED] },
                    channels: { $lt: this.operationalFloor },
                },
                // Channel supply: runtime senders keep their pools stocked (isChannelSupplyDoc).
                ...(this.poolProfile.channelSupply
                    ? [{ warmupPhase: WarmupPhase.SESSION_ROTATED, channels: { $gte: this.operationalFloor } }]
                    : []),
            ],
        };
    }

    /** A runtime sender of a pool with channel supply: session_rotated at or above the floor (tg-platform's runtime filter). */
    protected isChannelSupplyDoc(doc: Pick<BaseClientDocument, 'warmupPhase' | 'channels'>): boolean {
        return this.poolProfile.channelSupply
            && doc.warmupPhase === WarmupPhase.SESSION_ROTATED
            && (doc.channels || 0) >= this.operationalFloor;
    }

    protected isTerminalOperationalAfterRefresh(doc: Pick<BaseClientDocument, 'warmupPhase'>, channels: number): boolean {
        const phase = doc.warmupPhase;
        return (phase === WarmupPhase.READY || phase === WarmupPhase.SESSION_ROTATED)
            && channels >= this.operationalFloor;
    }

    protected getJoinedChannelIdsFromInfo(channels: { ids?: string[]; canSendFalseChats?: string[] } | null | undefined): string[] {
        return [...new Set([...(channels?.ids ?? []), ...(channels?.canSendFalseChats ?? [])].map(String).filter(Boolean))];
    }

    /**
     * The pool's operational channel floor — the count at which an account is usable supply.
     *
     * Single accessor because this value gates SEVEN separate decisions (join eligibility,
     * operational eligibility, reconciliation, health, rotation refusal, and now phase
     * advancement). It was previously re-derived with `?? MIN_CHANNELS_FOR_MATURING` at each site,
     * which is how the phase machine came to use a different number from the gates.
     */
    protected get operationalFloor(): number {
        return this.config.operationalChannelThreshold ?? MIN_CHANNELS_FOR_MATURING;
    }

    protected getOperationalChannelEligibilityFilter(): MongoQuery {
        return {
            channels: { $gte: this.operationalFloor },
        };
    }

    protected getMissingReadyRotationPrerequisites(doc: TDoc): string[] {
        const requiredTimestamps: Array<keyof BaseClientDocument> = [
            'privacyUpdatedAt',
            'twoFASetAt',
            'otherAuthsRemovedAt',
            'profilePicsDeletedAt',
            'nameBioUpdatedAt',
            'usernameUpdatedAt',
            'profilePicsUpdatedAt',
        ];
        return requiredTimestamps.filter((field) =>
            ClientHelperUtils.getTimestamp(doc[field] as Date | string | null | undefined) <= 0,
        ) as string[];
    }

    /**
     * Surface an account that has been warming an unusually long time, for operator visibility.
     * This is OBSERVABILITY ONLY — it never changes status. Policy: an account is inactivated
     * exclusively on a permanent Telegram failure (SESSION_REVOKED / AUTH_KEY_* / USER_DEACTIVATED /
     * FROZEN_* / ban), handled via isPermanentError → deactivateClient. Elapsed warmup time is never
     * a reason to retire an account — a slow account is not a dead account, and the phase state
     * machine (with deep-stall salvage) guarantees every mobile keeps progressing.
     */
    protected logIfLongWarming(doc: TDoc, now: number): void {
        const enrolledTs = ClientHelperUtils.getTimestamp(doc.enrolledAt) || ClientHelperUtils.getTimestamp(doc.createdAt);
        const daysSinceEnrolled = enrolledTs > 0 ? (now - enrolledTs) / this.ONE_DAY_MS : 0;
        const phase = doc.warmupPhase || WarmupPhase.ENROLLED;
        if (
            daysSinceEnrolled > this.LONG_WARMING_ALERT_DAYS &&
            phase !== WarmupPhase.READY &&
            phase !== WarmupPhase.SESSION_ROTATED
        ) {
            this.logger.warn(
                `Long-warming ${this.clientType} ${maskMobile(doc.mobile)}: ${Math.round(daysSinceEnrolled)}d in ${phase} — still progressing (age never inactivates; only permanent TG failures do)`,
            );
        }
    }

    /**
     * `joinRequests` model (pending join requests to approval-only channels). Set by the
     * concrete pool service; when absent, join-request persistence and filtering are skipped.
     */
    protected joinRequestModel?: Model<JoinRequestDocument>;

    constructor(
        protected readonly telegramService: TelegramService,
        protected readonly usersService: UsersService,
        protected readonly activeChannelsService: ActiveChannelsService,
        protected readonly clientService: ClientService,
        protected readonly channelsService: ChannelsService,
        protected readonly sessionService: SessionService,
        protected readonly botsService: BotsService,
        loggerName: string,
    ) {
        this.logger = new Logger(loggerName);
    }

    // ---- Abstract methods (subclasses MUST implement) ----

    /** Mongoose model for this client type */
    abstract get model(): Model<TDoc>;

    /** Client type label for logging/notifications */
    abstract get clientType(): 'buffer' | 'promote';

    /** Per-type configuration constants */
    abstract get config(): ClientConfig;

    /** Update name/bio — buffer uses full name, promote uses firstName + petName */
    /** The other pool's model (persona dedup reads its active assignments). */
    protected abstract otherPoolModel(): Model<any>;

    /** Update username — buffer sets username, promote clears it */
    abstract updateUsername(doc: TDoc, client: Client, failedAttempts: number): Promise<number>;

    /** Find one document by mobile */
    abstract findOne(mobile: string, throwErr?: boolean): Promise<TDoc | null>;

    /** Update a document by mobile */
    abstract update(mobile: string, updateDto: BaseClientUpdate, opts?: BaseClientUpdateOptions): Promise<TDoc>;

    /**
     * The `update()` write when `opts.onBeforeStatus` is given (batch 5, owner 2026-11-21): ONE atomic
     * findOneAndUpdate returning the BEFORE doc, so updateStatus can tell a real status change from a repeat with no
     * extra read and no `$ne` filter. updatedAt is set here (timestamps off for this write) so the AFTER doc returned
     * to the caller is exact: before + the $set fields. Returns null when no doc matched.
     */
    protected async findOneAndUpdateCapturingBefore<D>(
        model: Model<any>,
        filter: Record<string, unknown>,
        updateData: Record<string, unknown>,
        onBeforeStatus: (status: string | null) => void,
    ): Promise<D | null> {
        const set = { ...updateData, updatedAt: new Date() };
        const before = await model
            .findOneAndUpdate(filter as any, { $set: set } as any, { returnDocument: 'before', timestamps: false })
            .exec();
        if (!before) return null;
        const plain = typeof (before as any).toObject === 'function' ? (before as any).toObject() : before;
        onBeforeStatus(typeof plain?.status === 'string' ? plain.status : null);
        return model.hydrate({ ...plain, ...set }) as unknown as D;
    }

    /**
     * Persona name/bio step for both pools (pool-onboarding M8: was two copies differing only in
     * the surname list and which other pool is read for persona dedup).
     */
    async updateNameAndBio(doc: TDoc, client: Client, failedAttempts: number): Promise<number> {
        const nameBioModel = this.model as unknown as Model<any>; // typing only: lean() results on a generic TDoc
        const poolLastNames = this.clientType === 'buffer' ? client.bufferLastNames : client.promoteLastNames;
        const telegramClient = await connectionManager.getClient(doc.mobile, { autoDisconnect: false, handler: false, why: 'warmup' });
        try {
            await performOrganicActivity(telegramClient, 'medium');

            const me = await telegramClient.getMe();
            await sleep(ClientHelperUtils.gaussianRandom(7500, 1250, 5000, 10000));

            let updateCount = 0;

            // A pool with pics but no firstNames/lastNames/bios cannot fail the name/bio step.
            const hasNameBioPool = (client.firstNames?.length > 0) || (poolLastNames?.length > 0) || (client.bios?.length > 0);
            if ((client.firstNames?.length > 0) || (poolLastNames?.length > 0) || (client.bios?.length > 0) || (client.profilePics?.length > 0)) {
                // ── PERSONA BRANCH ──────────────────────────────────────────
                let assignment: Pick<PersonaAssignment, 'assignedFirstName' | 'assignedLastName' | 'assignedBio' | 'assignedProfilePics'> | null = null;
                let unassignableReason: string | null = null;

                // 1. Check if doc already has a valid assignment (any assigned field set AND pool version matches)
                const hasValidAssignment = (
                    doc.assignedFirstName != null ||
                    doc.assignedLastName != null ||
                    doc.assignedBio != null
                );

                if (hasValidAssignment) {
                    assignment = {
                        assignedFirstName: doc.assignedFirstName,
                        assignedLastName: doc.assignedLastName,
                        assignedBio: doc.assignedBio,
                        assignedProfilePics: doc.assignedProfilePics,
                    };
                } else {
                    // 2. Atomic assignment via findOneAndUpdate with guard
                    const pool: PersonaPool = {
                        firstNames: client.firstNames,
                        lastNames: poolLastNames || [],
                        bios: client.bios || [],
                        profilePics: client.profilePics || [],
                        dbcoll: client.dbcoll,
                    };

                    // Query existing assignments for dedup (this pool's collection)
                    const existingAssignments: Array<{ mobile: string; assignedFirstName: string; assignedLastName?: string; assignedBio?: string; assignedProfilePics?: string[] }> = await nameBioModel.find({
                        clientId: doc.clientId, status: 'active',
                        mobile: { $ne: doc.mobile },
                        $or: [
                            { assignedFirstName: { $ne: null } },
                            { assignedLastName: { $ne: null } },
                            { assignedBio: { $ne: null } },
                            { 'assignedProfilePics.0': { $exists: true } },
                        ],
                    }, { mobile: 1, assignedFirstName: 1, assignedLastName: 1, assignedBio: 1, assignedProfilePics: 1 }).lean();

                    // Cross-collection dedup: also fetch the other pool's assignments (best-effort)
                    try {
                        const otherPoolAssignments = await this.otherPoolModel().find({
                            clientId: doc.clientId, status: 'active',
                            mobile: { $ne: doc.mobile },
                            $or: [
                                { assignedFirstName: { $ne: null } },
                                { assignedLastName: { $ne: null } },
                                { assignedBio: { $ne: null } },
                                { 'assignedProfilePics.0': { $exists: true } },
                            ],
                        }, { mobile: 1, assignedFirstName: 1, assignedLastName: 1, assignedBio: 1, assignedProfilePics: 1 }).lean();
                        existingAssignments.push(...otherPoolAssignments);
                    } catch { /* cross-collection dedup is best-effort */ }

                    const activeClientAssignment = await this.clientService.getActiveClientAssignment(client);
                    if (activeClientAssignment && activeClientAssignment.mobile !== doc.mobile && !existingAssignments.some(a => a.mobile === activeClientAssignment.mobile)) {
                        existingAssignments.push(activeClientAssignment);
                    }

                    const usedKeys = new Set(existingAssignments.map(a => personaKey({
                        firstName: a.assignedFirstName,
                        lastName: a.assignedLastName || '',
                        bio: a.assignedBio || '',
                        profilePics: a.assignedProfilePics || [],
                    })));

                    const candidates = generateCandidateCombinations(pool, doc.mobile);
                    const chosen = candidates.find(c => !usedKeys.has(personaKey(c)));

                    if (!chosen) {
                        this.logger.warn(`No unique persona candidate available for ${maskMobile(doc.mobile)}, falling back to first candidate`);
                    }

                    const pick = chosen || candidates[0];
                    if (pick) {
                        const result = await nameBioModel.findOneAndUpdate(
                            {
                                mobile: doc.mobile,
                                $or: [
                                    {
                                        assignedFirstName: null,
                                        assignedLastName: null,
                                        assignedBio: null,
                                        'assignedProfilePics.0': { $exists: false },
                                    },
                                ],
                            },
                            { $set: {
                                assignedFirstName: pick.firstName,
                                assignedLastName: pick.lastName || null,
                                assignedBio: pick.bio || null,
                                assignedProfilePics: pick.profilePics,
                            } },
                            { returnDocument: 'after' },
                        );

                        if (result) {
                            assignment = {
                                assignedFirstName: result.assignedFirstName,
                                assignedLastName: result.assignedLastName,
                                assignedBio: result.assignedBio,
                                assignedProfilePics: result.assignedProfilePics,
                            };
                            this.logger.log(`Assigned persona "${pick.firstName}" to ${maskMobile(doc.mobile)}`);
                        } else {
                            // Guard not met: another run may have assigned concurrently. Re-read and
                            // use that assignment if it holds a name/bio; only otherwise is it a failure.
                            const fresh = await nameBioModel.findOne(
                                { mobile: doc.mobile },
                                { assignedFirstName: 1, assignedLastName: 1, assignedBio: 1, assignedProfilePics: 1 },
                            ).lean();
                            if (fresh && (fresh.assignedFirstName != null || fresh.assignedLastName != null || fresh.assignedBio != null)) {
                                assignment = {
                                    assignedFirstName: fresh.assignedFirstName,
                                    assignedLastName: fresh.assignedLastName,
                                    assignedBio: fresh.assignedBio,
                                    assignedProfilePics: fresh.assignedProfilePics,
                                };
                                this.logger.log(`Using concurrently assigned persona for ${maskMobile(doc.mobile)}`);
                            } else {
                                this.logger.warn(`Atomic persona assignment failed for ${maskMobile(doc.mobile)} (guard condition not met)`);
                                unassignableReason = 'atomic persona assignment guard not met';
                            }
                        }
                    }
                }

                // 3. Apply persona corrections if we have an assignment
                const hasAnyAssignment = assignment != null && (
                    assignment.assignedFirstName != null ||
                    assignment.assignedLastName != null ||
                    assignment.assignedBio != null
                );
                if (!hasNameBioPool) {
                    // Pics-only pool: nothing name/bio-shaped exists to apply. Same as no pool.
                    this.logger.warn(`Persona pool for ${maskMobile(doc.mobile)} has no firstNames/lastNames/bios — marking name/bio step done`);
                    updateCount = 1;
                } else if (hasAnyAssignment) {
                    // Read current TG profile state once (needed for lastName and bio checks)
                    const fullUser: unknown = await telegramClient.client.invoke(new Api.users.GetFullUser({ id: new Api.InputUserSelf() }));
                    const currentLastName = this.readNestedString(fullUser, ['users', 0, 'lastName']);
                    const currentBio = this.readNestedString(fullUser, ['fullUser', 'about']);

                    // Check firstName mismatch
                    const firstNameWrong = assignment?.assignedFirstName != null
                        && !nameMatchesAssignment(me.firstName || '', assignment.assignedFirstName);
                    // Check lastName mismatch (only when assignedLastName is non-null)
                    const lastNameWrong = assignment?.assignedLastName != null
                        && !lastNameMatches(currentLastName, assignment.assignedLastName);

                    if (firstNameWrong || lastNameWrong) {
                        const displayFirstName = assignment.assignedFirstName || me.firstName || '';
                        const displayLastName = assignment.assignedLastName || '';
                        this.logger.log(`Updating persona name/lastName for ${maskMobile(doc.mobile)}`);
                        await performOrganicActivity(telegramClient, 'medium');
                        await telegramClient.client.invoke(new Api.account.UpdateProfile({
                            firstName: displayFirstName,
                            lastName: displayLastName,
                        }));
                        updateCount++;
                        await sleep(ClientHelperUtils.gaussianRandom(5000, 1000, 3000, 7000));
                    }

                    // Check and update bio if assignedBio is non-null and mismatches
                    if (assignment.assignedBio != null && currentBio !== assignment.assignedBio) {
                        this.logger.log(`Updating persona bio for ${maskMobile(doc.mobile)}`);
                        await performOrganicActivity(telegramClient, 'light');
                        await sleep(ClientHelperUtils.gaussianRandom(12500, 3000, 8000, 18000));
                        await telegramClient.client.invoke(new Api.account.UpdateProfile({ about: assignment.assignedBio }));
                        updateCount++;
                    }

                    // Assignment resolved — the step is satisfied even if the profile already
                    // matched and no write was needed.  Without this the account loops on
                    // update_name_bio forever (nameBioUpdatedAt never stamped, failures never
                    // incremented, so zombie detection never fires).  Mirrors updateProfilePhotos.
                    updateCount = Math.max(updateCount, 1);
                } else if (unassignableReason) {
                    // The atomic guard did not match and no concurrent name/bio assignment exists:
                    // a failure, not a silent no-op (otherwise update_name_bio repeats every run).
                    return await this.recordNameBioStepFailure(doc.mobile, failedAttempts, unassignableReason);
                } else {
                    // No candidate could be built: nothing to apply. Same as no pool.
                    this.logger.warn(`No persona candidate for ${maskMobile(doc.mobile)} — marking name/bio step done`);
                    updateCount = 1;
                }
            } else {
                // No persona pool on client — stamp nameBioUpdatedAt anyway so the
                // pipeline advances.  Without this the account loops on update_name_bio forever.
                // (Log text kept per pool as before.)
                this.logger.warn(this.clientType === 'buffer'
                    ? `No persona pool for ${maskMobile(doc.mobile)} (clientId: ${doc.clientId}) — marking name/bio step done to unblock pipeline`
                    : `No persona assignment for ${maskMobile(doc.mobile)} — marking name/bio step done with current profile`);
                updateCount = 1;
            }

            await this.update(doc.mobile, {
                ...(updateCount > 0 ? { nameBioUpdatedAt: new Date() } : {}),
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: 0,
                lastUpdateFailure: null,
                organicActivityAt: new Date(),
            });
            this.logger.debug(`Updated name and bio for ${maskMobile(doc.mobile)}`);
            await sleep(ClientHelperUtils.gaussianRandom(40000, 5000, 30000, 50000));
            return updateCount;
        } catch (error: unknown) {
            const errorDetails = this.handleError(error, 'Error updating profile', doc.mobile);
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

    // ---- Status (pool-onboarding M7: was two identical copies, differing only in the pool label) ----

    /**
     * Update status; notifies ACCOUNT_NOTIFICATIONS on success and failure, rethrows on failure.
     * `roleEvent.permanent` (deactivateClient only) lands in the accountRoleEvents row as details.permanent, so a
     * retirement can be told from a temporary deactivation; omitted (unknown) for direct calls.
     */
    async updateStatus(mobile: string, status: ClientStatusType, message?: string, roleEvent: { permanent?: boolean; opId?: string | null } = {}): Promise<TDoc> {
        const pool = this.clientType;
        const Pool = pool === 'buffer' ? 'Buffer' : 'Promote';
        const updateData: BaseClientUpdate = { status };
        if (message) updateData.message = message;
        if (status === 'inactive') {
            updateData.inUse = false;
        }
        try {
            let beforeStatus: string | null | undefined;
            const updated = await this.update(mobile, updateData, { onBeforeStatus: (s) => { beforeStatus = s; } });
            this.logger.log(`${Pool} client ${maskMobile(mobile)} status updated to ${status}`);
            // acct-event kind=lost: only a real change to inactive (a repeat has the same BEFORE status), once.
            if (status === 'inactive' && beforeStatus !== undefined && beforeStatus !== 'inactive') this.logAcctLost(mobile, updated, message);
            // accountRoleEvents: every deactivateClient / markAsInactive / markAsActive and the expireAccount cascade
            // land here. Fire-and-forget; never throws or delays the status write. Deduped on the atomic write's
            // BEFORE status (batch 5, owner 2026-11-21): a repeat (already inactive / already active) records nothing.
            // A temporary -> permanent retirement of an already-inactive doc is such a repeat and gets no row.
            if (beforeStatus === status) {
                this.logger.log(`role-event kind=skip reason=same_status pool=${pool} status=${status} mobile=${maskMobile(mobile)} by=cms:status`);
            } else this.recordRoleEvent({
                mobile, clientId: (updated as { clientId?: string | null } | null)?.clientId ?? null,
                event: status === 'inactive' ? 'retired' : 'reactivated', pool, by: 'cms:status', reason: message ?? null,
                reasonCode: classifyRoleEventReason(message, 'status_change'),
                details: typeof roleEvent.permanent === 'boolean' ? { permanent: roleEvent.permanent } : undefined,
                // A cutover's old-main retirement (expireAccount cascade from handleReplacedClient) carries the cutover opId.
                opId: roleEvent.opId ?? undefined,
            });
            this.botsService.sendMessageByCategory(
                ChannelCategory.ACCOUNT_NOTIFICATIONS,
                {
                    title: `${Pool} status`,
                    fields: [
                        { label: 'Mobile', value: mobile },
                        { label: 'New status', value: status, code: false },
                        { label: 'Reason', value: message || '-', code: false },
                    ],
                }
            ).catch((error) => this.logger.error(`Failed to send ${pool} status success notification for ${maskMobile(mobile)}: ${error instanceof Error ? error.message : String(error)}`));
            return updated;
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.logger.error(`Failed to update ${pool} client ${maskMobile(mobile)} status to ${status}: ${errorMessage}`);
            this.botsService.sendMessageByCategory(
                ChannelCategory.ACCOUNT_NOTIFICATIONS,
                {
                    severity: 'error',
                    title: 'Status failed',
                    fields: [
                        { label: 'Mobile', value: mobile },
                        { label: 'Attempted status', value: status, code: false },
                        { label: 'Reason', value: message || '-', code: false },
                        { label: 'Error', value: errorMessage.substring(0, 120), code: false },
                    ],
                },
            ).catch((notifyError) => this.logger.error(`Failed to send ${pool} status failure notification for ${maskMobile(mobile)}: ${notifyError instanceof Error ? notifyError.message : String(notifyError)}`));
            throw error;
        }
    }

    async markAsActive(mobile: string, message: string = 'Account is functioning properly'): Promise<TDoc> {
        return this.updateStatus(mobile, 'active', message);
    }

    /**
     * Idempotent: no record, or already inactive -> no write and no duplicate notice (expireAccount cascade).
     * Retire guard (session-retire-guard.ts): a session-scoped reason retires this doc only when the failed
     * session is this doc's own session. Refused -> no write, the doc is returned unchanged.
     */
    async markAsInactive(mobile: string, reason: string, roleEvent?: { opId?: string | null }, evidence?: RetireEvidence): Promise<TDoc | null> {
        try {
            const existing = await this.findOne(mobile, false);
            if (!existing || existing.status === 'inactive') {
                return existing;
            }
            if (!this.retireAllowed('markAsInactive', mobile, reason, existing, evidence)) {
                return existing;
            }
            this.logger.log(`Marking ${this.clientType} client ${maskMobile(mobile)} as inactive: ${reason}`);
            return await this.updateStatus(mobile, 'inactive', reason, roleEvent?.opId ? { opId: roleEvent.opId } : {});
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            this.logger.error(`Failed to mark ${this.clientType} client ${maskMobile(mobile)} as inactive: ${errorMessage}`);
            return null;
        }
    }

    // ---- Warmup maintenance run (pool-onboarding M9: one loop; per-pool values in PoolProfile) ----

    /**
     * Select, prioritise and process this pool's warmup accounts under the run caps, then hand
     * over to the pool's enrolment planner (both: dynamic supply planner, Q1).
     * Which terminal phases are processed is `profile.terminalPhasesInWarmupRun` (Q2).
     */
    protected async runWarmupMaintenance(hooks: {
        otherPoolMobiles(): Promise<string[]>;
        enrolAfterWarmup(ctx: WarmupRunContext<TDoc>): Promise<void>;
    }): Promise<void> {
        const profile = this.poolProfile;
        const pool = this.clientType;
        const model = this.model as unknown as Model<any>;
        const clients = await this.clientService.findAll();
        const otherPoolMobiles = await hooks.otherPoolMobiles();
        const clientMap = new Map(clients.map((client) => [client.clientId, client]));
        const now = Date.now();

        const clientMainMobiles = clients.map((c) => c.mobile);
        const assigned: TDoc[] = await model
            .find({ clientId: { $exists: true, $ne: null }, status: 'active' })
            .exec();
        // Exclude ALL of this pool's mobiles (not just active) from the candidate pool to prevent re-enrollment
        const allPoolMobiles = (await model.find({}, { mobile: 1 }).lean().exec()).map((doc: { mobile: string }) => doc.mobile);

        const goodIds = buildEnrolmentExclusions(clientMainMobiles, otherPoolMobiles, allPoolMobiles);

        let totalUpdates = 0;
        const updatedEntries: CheckEntry[] = [];
        if (profile.warmupRun.logGoodIdsCount) {
            this.logger.debug(`Checking ${pool} clients, good IDs count: ${goodIds.length}`);
        }

        // The warmupAction is computed ONCE here and carried through — the priority sort, the
        // sensitive precheck, and the organic precheck all reuse it (recomputing risked a TOCTOU
        // mismatch between the precheck action and what processClient actually did).
        const toProcess: Array<{
            doc: TDoc;
            client: Client;
            clientId: string;
            priority: number;
            warmupAction: ReturnType<typeof getWarmupPhaseAction>;
        }> = [];

        for (const doc of assigned) {
            if (!doc.clientId) continue;
            const client = clientMap.get(doc.clientId);
            if (!client) continue;
            if (profile.excludePrimaryMobiles && doc.mobile === client.mobile) {
                this.logger.debug(`Skipping ${pool} maintenance for ${maskMobile(doc.mobile)}: currently attached as primary client mobile`);
                continue;
            }
            if (doc.inUse === true) continue;

            if (this.isOnCooldown(doc.mobile, doc.lastUpdateAttempt, now)) continue;

            const warmupPhase = doc.warmupPhase;
            if (!warmupPhase) {
                this.logger.warn(`Skipping ${pool} client ${maskMobile(doc.mobile)}: incomplete lifecycle metadata`);
                continue;
            }
            // READY -> SESSION_ROTATED is handled only by the paced ready-rotation scheduler; terminal
            // phases enter this run only when the pool lists them (both pools: session_rotated, Q2).
            if ((warmupPhase === WarmupPhase.READY || warmupPhase === WarmupPhase.SESSION_ROTATED)
                && !profile.terminalPhasesInWarmupRun.includes(warmupPhase)) continue;
            // Use the COMPUTED warmup phase for priority so enrolled accounts whose state machine
            // already says "settling" get the same priority as DB-settling ones (no starvation).
            const warmupAction = getWarmupPhaseAction(doc, now, { operationalFloor: this.operationalFloor });
            const priority = calculateWarmupPriority(doc, warmupAction, now);

            toProcess.push({ doc, client, clientId: doc.clientId, priority, warmupAction });
        }

        // Order (owner 2026-11-21): due slot steps first, longest-waiting first (earliest due time),
        // so enrolled/oldest accounts are never starved by fresher higher-phase ones; ties and all
        // non-slot entries keep the phase/sub-step priority.
        const dueAtOf = new Map<string, number | null>();
        for (const entry of toProcess) {
            dueAtOf.set(entry.doc.mobile, isWarmupSlotAction(entry.warmupAction.action)
                ? getWarmupActionDueAt(entry.doc, entry.warmupAction.action)
                : null);
        }
        toProcess.sort((a, b) => {
            const aSlot = isWarmupSlotAction(a.warmupAction.action) ? 1 : 0;
            const bSlot = isWarmupSlotAction(b.warmupAction.action) ? 1 : 0;
            if (aSlot !== bSlot) return bSlot - aSlot;
            if (aSlot) {
                const aDue = dueAtOf.get(a.doc.mobile) ?? Number.MAX_SAFE_INTEGER;
                const bDue = dueAtOf.get(b.doc.mobile) ?? Number.MAX_SAFE_INTEGER;
                if (aDue !== bDue) return aDue - bDue;
            }
            return b.priority - a.priority;
        });
        // Health-check connects are capped per run (HEALTH_CHECK_CONNECTIONS_PER_RUN): session_rotated
        // accounts keep their priority slots but are handed out oldest-checked first, so the ones a
        // full run defers go first next run.
        this.orderSessionRotatedOldestCheckedFirst(toProcess);
        const healthCheckCap = Math.min(HEALTH_CHECK_CONNECTIONS_PER_RUN, profile.warmupRun.healthCheckShare);
        let healthCheckConnects = 0;
        let healthChecksDeferred = 0;

        // Backlog-sized cap: the slot steps due now spread over the runs left today.
        const dueSlotCount = toProcess.filter((entry) => isWarmupSlotAction(entry.warmupAction.action)).length;
        const runsLeftToday = this.getWarmupRunsLeftToday(now);
        const effectiveCap = this.getEffectiveUpdatesCap(dueSlotCount, runsLeftToday);
        let sensitiveUpdates = 0; // separate, tighter budget for high-risk actions (anti-detection)
        let organicUpdates = 0;   // separate budget so organic no-ops can't monopolize the run
        this.logger.log(`${profile.label} warmup run: ${toProcess.length} eligible, ${dueSlotCount} due, effective cap=${effectiveCap} (runs left today ${runsLeftToday}, ceiling ${this.MAX_UPDATES_PER_CYCLE}), sensitive sub-cap=${this.MAX_SENSITIVE_ACTIONS_PER_CYCLE}, organic sub-cap=${this.MAX_ORGANIC_ACTIONS_PER_CYCLE}`);

        const stats = {
            mutated: 0, failed: 0, organic: 0, joinDelegated: 0, dbOnly: 0,
            skippedCap: 0, skippedSensitive: 0, skippedOrganic: 0,
            skippedHealthCap: 0, skippedHealthBusy: 0, skippedHealthRecent: 0,
        };
        const byPhase: Record<string, number> = {};
        const notDone: Array<{ doc: TDoc; action: WarmupAction }> = [];
        const joinNotQueued: string[] = [];

        for (const { doc, client, warmupAction } of toProcess) {
            rememberAcct(doc.mobile, this.clientType, (doc as { _id?: unknown })._id);
            const warmupPhase = doc.warmupPhase || WarmupPhase.ENROLLED;
            byPhase[warmupAction.phase] = (byPhase[warmupAction.phase] || 0) + 1;
            const plannedAction = warmupAction.action; // computed once above; reused here
            const plannedSlot = isWarmupSlotAction(plannedAction);
            if (warmupAction.action === 'join_channels') {
                stats.joinDelegated++;
                if (!this.joinChannelMap.has(doc.mobile)) joinNotQueued.push(doc.mobile);
            }
            // DB-only actions (phase write, wait, join hand-off, advance_to_ready) never connect, so
            // the cap does not apply to them (review 2026-11-22: a full cap starved identity ->
            // growing and maturing -> ready). session_rotated always health-checks first, so it
            // stays under the cap.
            const dbOnly = BaseClientService.DB_ONLY_WARMUP_ACTIONS.has(plannedAction)
                && warmupPhase !== WarmupPhase.SESSION_ROTATED;
            // Cap reached: count and keep going so the summary sees every account (nothing that
            // connects is processed past the cap; skipped accounts stay eligible next run).
            if (!dbOnly && totalUpdates >= effectiveCap) {
                stats.skippedCap++;
                if (plannedSlot) notDone.push({ doc, action: warmupAction });
                continue;
            }
            if (warmupPhase === WarmupPhase.SESSION_ROTATED) {
                // Same skips as the periodic run (post-review P2-a / P1-2): busy in a join/leave
                // queue or client setup, or a check that failed within the retry window. Neither
                // connects, so neither counts against the cap; both stay eligible next run.
                if (this.getHealthCheckBusyMobiles().has(doc.mobile)) {
                    this.logger.debug(`Skipping ${pool} warmup health check for ${maskMobile(doc.mobile)}: busy in join/leave queue or client setup`);
                    stats.skippedHealthBusy++;
                    continue;
                }
                if (this.healthCheckFailedRecently(doc, now)) { stats.skippedHealthRecent++; continue; }
                // Cap reached: defer untouched (no write), so the account stays eligible next run.
                if (healthCheckConnects >= healthCheckCap) {
                    healthChecksDeferred++;
                    stats.skippedHealthCap++;
                    continue;
                }
                const lastChecked = doc.lastChecked ? new Date(doc.lastChecked).getTime() : 0;
                const healthCheck = await this.performHealthCheck(doc.mobile, lastChecked, now);
                if (healthCheck.performed !== false) healthCheckConnects++;
                if (!healthCheck.passed) continue;
            }

            // Organic sub-cap: organic_only makes no phase progress but costs a ~20s TG session.
            // Skipped accounts keep lastUpdateAttempt untouched, so they stay eligible next run.
            if (plannedAction === 'organic_only' && organicUpdates >= this.MAX_ORGANIC_ACTIONS_PER_CYCLE) {
                stats.skippedOrganic++;
                continue;
            }

            // Anti-detection sub-cap: keep high-risk actions (2FA/remove_auths/username) sparse per
            // run; a deferred account goes first next run (it has waited longest).
            const plannedSensitive = this.isSensitiveWarmupAction(plannedAction);
            if (plannedSensitive && sensitiveUpdates >= this.MAX_SENSITIVE_ACTIONS_PER_CYCLE) {
                stats.skippedSensitive++;
                notDone.push({ doc, action: warmupAction });
                continue;
            }

            // Count the PLANNED action against its sub-cap on commit. A failed sensitive step still
            // counts in full: it may have reached Telegram, so attempts per run stay at the sub-cap.
            if (plannedSensitive) sensitiveUpdates++;
            if (plannedAction === 'organic_only') { organicUpdates++; stats.organic++; }
            if (dbOnly) stats.dbOnly++;

            const processResult = await this.processClient(doc, client, warmupAction);
            if (processResult.updateCount > 0) {
                totalUpdates += processResult.updateCount;
                stats.mutated++;
                updatedEntries.push({ clientId: client.clientId, mobile: doc.mobile, change: processResult.updateSummary || 'updated', count: processResult.updateCount });
            } else if (plannedSlot) {
                stats.failed++;
                notDone.push({ doc, action: warmupAction });
            }
        }

        if (healthChecksDeferred > 0) {
            this.logger.log(`${profile.label} warmup run: health-check cap ${healthCheckCap} reached, ${healthChecksDeferred} session_rotated account(s) deferred to the next run`);
        }

        const skippedTotal = stats.skippedCap + stats.skippedSensitive + stats.skippedOrganic
            + stats.skippedHealthCap + stats.skippedHealthBusy + stats.skippedHealthRecent;
        const byPhaseText = Object.keys(byPhase).sort().map((k) => `${k}:${byPhase[k]}`).join(',') || 'none';
        this.logger.log(
            `warmup-health kind=run pool=${pool} eligible=${toProcess.length} due=${dueSlotCount} cap=${effectiveCap} runsLeft=${runsLeftToday} ` +
            `mutated=${stats.mutated} failed=${stats.failed} skipped=${skippedTotal} skippedCap=${stats.skippedCap} ` +
            `skippedSensitive=${stats.skippedSensitive} skippedOrganic=${stats.skippedOrganic} ` +
            `skippedHealthCap=${stats.skippedHealthCap} skippedHealthBusy=${stats.skippedHealthBusy} skippedHealthRecent=${stats.skippedHealthRecent} ` +
            `organic=${stats.organic} dbOnly=${stats.dbOnly} ` +
            `joinDelegated=${stats.joinDelegated} joinNotQueued=${joinNotQueued.length} byPhase=${byPhaseText}`,
        );
        if (stats.joinDelegated > 0) {
            // join_channels is not a warmup mutation: the join queue (3-hourly sweep + refills,
            // fewest-served first) does the joins under its own per-account pacing and daily cap.
            this.logger.log(
                `warmup-health kind=join_delegated pool=${pool} accounts=${stats.joinDelegated} ` +
                `queued=${stats.joinDelegated - joinNotQueued.length} notQueued=${joinNotQueued.length} ` +
                `joinBusy=${this.isJoinChannelProcessing} next=join-sweep`,
            );
        }
        this.logWarmupStuck(toProcess, notDone, now);

        await hooks.enrolAfterWarmup({ clients, assigned, goodIds, now, totalUpdates, updatedEntries });
    }

    /** channels last seen per growing mobile and since when (in-memory; restart resets the clock). */
    protected growingChannelProgress: Map<string, { channels: number; since: number }> = new Map();

    /**
     * One `warmup-health kind=stuck` line per account with no progress for >48 h:
     *   step_overdue              a due slot step not done this run (cap, sensitive cap or failure)
     *                             more than WARMUP_STUCK_AFTER_MS after it became due;
     *   no_channel_growth         a join_channels account whose channel count has not moved for
     *                             more than WARMUP_STUCK_AFTER_MS (as seen by this process);
     *   below_floor_past_deadline growing longer than GROWING_ADVANCE_DEADLINE_DAYS below the floor.
     * Observability only: never changes status or phase.
     */
    protected logWarmupStuck(
        entries: Array<{ doc: TDoc; warmupAction: WarmupAction }>,
        notDone: Array<{ doc: TDoc; action: WarmupAction }>,
        now: number,
    ): number {
        const pool = this.clientType;
        const day = this.ONE_DAY_MS;
        const fmt = (ms: number) => (ms / day).toFixed(1);
        let logged = 0;
        for (const { doc, action } of notDone) {
            const dueAt = getWarmupActionDueAt(doc, action.action);
            if (dueAt === null || now - dueAt <= this.WARMUP_STUCK_AFTER_MS) continue;
            this.logger.warn(`warmup-health kind=stuck pool=${pool} mobile=${maskMobile(doc.mobile)} phase=${action.phase} action=${action.action} reason=step_overdue days=${fmt(now - dueAt)}`);
            logged++;
        }
        const seen = new Set<string>();
        for (const { doc, warmupAction } of entries) {
            if (warmupAction.action !== 'join_channels') continue;
            seen.add(doc.mobile);
            const channels = doc.channels || 0;
            const prev = this.growingChannelProgress.get(doc.mobile);
            if (!prev || prev.channels !== channels) {
                this.growingChannelProgress.set(doc.mobile, { channels, since: now });
            } else if (now - prev.since > this.WARMUP_STUCK_AFTER_MS) {
                this.logger.warn(`warmup-health kind=stuck pool=${pool} mobile=${maskMobile(doc.mobile)} phase=${warmupAction.phase} action=join_channels reason=no_channel_growth channels=${channels} days=${fmt(now - prev.since)}`);
                logged++;
            }
            if (warmupAction.phase === WarmupPhase.GROWING) {
                const daysInGrowing = getGrowingDaysInPhase(doc, now);
                if (daysInGrowing > GROWING_ADVANCE_DEADLINE_DAYS && channels < this.operationalFloor) {
                    this.logger.warn(`warmup-health kind=stuck pool=${pool} mobile=${maskMobile(doc.mobile)} phase=growing action=join_channels reason=below_floor_past_deadline channels=${channels} floor=${this.operationalFloor} days=${daysInGrowing.toFixed(1)}`);
                    logged++;
                }
            }
        }
        for (const mobile of [...this.growingChannelProgress.keys()]) {
            if (!seen.has(mobile)) this.growingChannelProgress.delete(mobile);
        }
        return logged;
    }

    /**
     * Re-deal the session_rotated entries of an already priority-sorted list so that, within the
     * slots they occupy, the least recently checked OR attempted comes first (key = the later of
     * lastChecked and lastHealthCheckAttemptAt, so an account whose checks keep failing goes behind
     * the ones not tried lately: post-review P1-2; never touched = oldest; ties keep the existing
     * order). Other entries keep their positions.
     */
    private orderSessionRotatedOldestCheckedFirst(list: Array<{ doc: TDoc }>): void {
        const slots: number[] = [];
        list.forEach((entry, i) => { if (entry.doc.warmupPhase === WarmupPhase.SESSION_ROTATED) slots.push(i); });
        if (slots.length < 2) return;
        const ts = (v: Date | string | null | undefined) => ClientHelperUtils.getTimestamp(v) || 0;
        const touched = (doc: TDoc) => Math.max(ts(doc.lastChecked), ts(doc.lastHealthCheckAttemptAt));
        const ordered = slots
            .map((i, rank) => ({ entry: list[i], rank }))
            .sort((a, b) => (touched(a.entry.doc) - touched(b.entry.doc)) || (a.rank - b.rank));
        slots.forEach((slot, k) => { list[slot] = ordered[k].entry; });
    }

    /**
     * A health check was attempted within HEALTH_CHECK_RETRY_AFTER_MS and did not succeed (the
     * attempt is later than lastChecked; a success stamps lastChecked just after its attempt).
     * Such an account is not retried yet (post-review P1-2), same window as the never-checked tier.
     */
    protected healthCheckFailedRecently(
        doc: { lastChecked?: Date | string | null; lastHealthCheckAttemptAt?: Date | string | null },
        now: number,
    ): boolean {
        const attempt = ClientHelperUtils.getTimestamp(doc.lastHealthCheckAttemptAt) || 0;
        if (!attempt || now - attempt >= this.HEALTH_CHECK_RETRY_AFTER_MS) return false;
        return attempt > (ClientHelperUtils.getTimestamp(doc.lastChecked) || 0);
    }

    // ---- Join sweep + queue refill (pool-onboarding D36/D37/D40: one implementation; every
    // per-pool difference is a PoolProfile.joinSweep value holding today's behaviour) ----

    /** Today's per-pool values (shared/onboarding/pool-profile.ts). */
    protected get poolProfile(): Readonly<PoolProfile> {
        return this.clientType === 'buffer' ? BUFFER_PROFILE : PROMOTE_PROFILE;
    }

    /** Resolve one pacing draw to milliseconds (see PacingDraw). */
    protected drawPacing(draw: PacingDraw): number {
        if (draw.kind === 'fixed') return draw.ms;
        const base = draw.addProcessingDelay ? this.config.clientProcessingDelay : 0;
        if (draw.kind === 'gaussian') {
            return ClientHelperUtils.gaussianRandom(base + draw.mean, draw.sd, base + draw.min, base + draw.max);
        }
        return base + draw.base + Math.random() * draw.spread;
    }

    private async pace(draw: PacingDraw): Promise<void> {
        await sleep(this.drawPacing(draw));
    }

    protected async getPrimaryClientMobiles(clientId?: string | null): Promise<Set<string>> {
        const clients = await this.clientService.findAll();
        const primaryClientMobiles = new Set(
            clients
                .filter((client) => !!client.mobile && (!clientId || client.clientId === clientId))
                .map((client) => client.mobile),
        );
        this.logger.debug('Resolved primary client mobiles for buffer guards', {
            clientId: clientId || 'all',
            count: primaryClientMobiles.size,
        });
        return primaryClientMobiles;
    }

    /** Mobiles that own a client channel (clientChannels). Kept out of join selection; reconnect still checks them. */
    channelOwnerExclusion(): Promise<string[]> {
        return channelOwnerExclusion((this.model as unknown as { db?: DbLike })?.db);
    }

    protected isPrimaryClientMobile(mobile: string, primaryClientMobiles: Set<string>): boolean {
        return !!mobile && primaryClientMobiles.has(mobile);
    }

    /** Max eligible docs read per selection before the in-memory fairness order picks maxMapSize. */
    protected readonly JOIN_CANDIDATE_FETCH_LIMIT = 1000;
    /** When this process last gave each mobile a join turn (in-memory; restart = everyone unserved). */
    protected lastJoinServedAt: Map<string, number> = new Map();
    /** Phase of each mobile at selection, for the join-sweep byPhase fields. */
    protected joinCandidatePhase: Map<string, string> = new Map();
    /** Channel count of each queued mobile (selection, then the live count and this process's joins): orders the round. */
    protected joinCandidateChannels: Map<string, number> = new Map();
    /** Channels skipped because this mobile already has a pending join request (per selection). */
    protected joinPendingSkipped = 0;

    /** Share of each selection's free slots reserved for recovery accounts (ready/session_rotated below the floor). */
    protected readonly JOIN_RECOVERY_SHARE_PCT = 50;
    /** Share of each selection's free slots reserved for channel-supply senders (isChannelSupplyDoc). */
    protected readonly JOIN_SUPPLY_SHARE_PCT = 25;
    /**
     * Supply senders backed off after a skip (in-memory, mobile -> until ms): not selected or connected
     * again before then. STOCKED_RECHECK_MS after stocked / daily_cap / chat_ceiling / no_candidates,
     * SKIP_RETRY_MS after a transient failure.
     */
    protected supplyBackoffUntil: Map<string, number> = new Map();
    /** Mobiles whose queued joins are channel supply (per-mobile `[channel-supply] kind=joined` round lines). */
    protected supplyMobiles: Set<string> = new Set();
    /** Channel-supply decisions of the current selection (refill or sweep), for the summary line. */
    protected supplyRound = { join: 0, channels: 0, rejoin: 0, skips: {} as Record<string, number>, rejoinUse: new Map<string, number>() };

    private static readonly SUPPLY_TRANSIENT_SKIPS = new Set(['candidates_failed', 'queue_full', 'error']);

    /** Log a supply skip for a sender that was connected, and back it off so it neither hogs the share nor reconnects every run. */
    protected backOffSupply(mobile: string, reason: string, extra: Record<string, unknown> = {}): false {
        const ms = BaseClientService.SUPPLY_TRANSIENT_SKIPS.has(reason) ? CHANNEL_SUPPLY.SKIP_RETRY_MS : CHANNEL_SUPPLY.STOCKED_RECHECK_MS;
        this.supplyBackoffUntil.set(mobile, Date.now() + ms);
        this.logSupplySkip(mobile, reason, extra);
        return false;
    }

    protected logSupplySkip(mobile: string, reason: string, extra: Record<string, unknown> = {}): void {
        this.supplyRound.skips[reason] = (this.supplyRound.skips[reason] || 0) + 1;
        this.logger.log(formatSupplyLine('skip', { pool: this.clientType, mobile, reason, ...extra }));
    }

    /** Logged at round end: supply is decided at each turn (prepareJoinTurn), after the DB-only select. */
    protected logSupplySummary(source: 'round'): void {
        if (!this.poolProfile.channelSupply) return;
        const r = this.supplyRound;
        const skip = Object.keys(r.skips).sort().map((k) => `${k}:${r.skips[k]}`).join(',') || 'none';
        this.logger.log(formatSupplyLine('summary', { pool: this.clientType, source, join: r.join, channels: r.channels, rejoin: r.rejoin, skip }));
    }

    /**
     * Supply senders that may connect now: not backed off (supplyBackoffUntil), and healthy by
     * accountHealth (shared/channel-supply joinHealthSkipReason; the rule promote selection uses). This gates
     * JOINING only: nothing here pauses a sender. An unreadable accountHealth skips every supply sender this
     * run (fail closed); warming and recovery accounts are not affected.
     */
    protected async filterSupplyCandidates(docs: TDoc[]): Promise<TDoc[]> {
        if (docs.length === 0) return docs;
        const now = Date.now();
        const due = docs.filter((doc) => {
            const until = this.supplyBackoffUntil.get(doc.mobile);
            if (until !== undefined && until > now) {
                this.supplyRound.skips.backoff = (this.supplyRound.skips.backoff || 0) + 1;
                return false;
            }
            return true;
        });
        if (due.length === 0) return due;
        let skips: Map<string, string>;
        try {
            skips = await readJoinHealthSkips(accountFacetReadCollectionOf(this.model, ACCOUNT_HEALTH_COLLECTION), due.map((doc) => doc.mobile), now);
        } catch (error) {
            for (const doc of due) this.logSupplySkip(doc.mobile, 'health_unreadable');
            this.logger.warn(`[channel-supply] accountHealth read failed: ${this.getErrorText(error)}`);
            return [];
        }
        return due.filter((doc) => {
            const reason = skips.get(supplyMobileKey(doc.mobile));
            if (reason) this.logSupplySkip(doc.mobile, reason);
            return !reason;
        });
    }

    /**
     * Health recheck for queued supply at round start (queues outlive the selection that made them):
     * mobile -> skip reason for supply mobiles that must not join now; every supply mobile when
     * accountHealth is unreadable (fail closed). Non-supply queues are never affected.
     */
    protected async readRoundSupplyHealth(keys: string[]): Promise<Map<string, string>> {
        const supply = keys.filter((mobile) => this.supplyMobiles.has(mobile));
        const out = new Map<string, string>();
        if (supply.length === 0) return out;
        try {
            const skips = await readJoinHealthSkips(accountFacetReadCollectionOf(this.model, ACCOUNT_HEALTH_COLLECTION), supply, Date.now());
            for (const mobile of supply) {
                const reason = skips.get(supplyMobileKey(mobile));
                if (reason) out.set(mobile, reason);
            }
        } catch (error) {
            this.logger.warn(`[channel-supply] accountHealth read failed at round start: ${this.getErrorText(error)}`);
            for (const mobile of supply) out.set(mobile, 'health_unreadable');
        }
        return out;
    }

    /**
     * Queue channel-supply joins for a runtime sender after its live channelInfo read: tops its pool up to
     * CHANNEL_SUPPLY.TARGET_LOW_TRY low-try channels when it holds fewer than MIN_LOW_TRY, idle strong
     * channels first (ActiveChannelsService.getChannelSupplyCandidates). Inside the daily join cap; the
     * per-round cap and pacing are processJoinChannelSequentially's. Never throws.
     */
    protected async queueChannelSupply(
        mobile: string,
        channels: { ids?: string[]; canSendFalseChats?: string[]; chatsArrayLength?: number },
    ): Promise<boolean> {
        try {
            // Promote uses only the RUNTIME_SHORTLIST largest channels: only those count as stock.
            const ids = channels.ids ?? [];
            const stockIds = ids.length > CHANNEL_SUPPLY.RUNTIME_SHORTLIST
                ? (await this.activeChannelsService.runtimeShortlist(ids, CHANNEL_SUPPLY.RUNTIME_SHORTLIST)).ids
                : ids;
            const lowTry = await this.activeChannelsService.countLowTryChannels(stockIds);
            const { need, reason } = supplyNeed({
                lowTry,
                remainingToday: this.config.maxChannelJoinsPerDay - this.getDailyJoinCount(mobile),
                chatCount: channels.chatsArrayLength ?? (channels.ids?.length ?? 0) + (channels.canSendFalseChats?.length ?? 0),
            });
            if (reason) return this.backOffSupply(mobile, reason, { lowTry });
            this.supplyBackoffUntil.delete(mobile);
            // When the top-up can push the pool past the shortlist, supply must beat the pool channel at
            // rank (RUNTIME_SHORTLIST - need), or it would fall outside what promote uses.
            const floor = ids.length + need > CHANNEL_SUPPLY.RUNTIME_SHORTLIST
                ? (await this.activeChannelsService.runtimeShortlist(ids, CHANNEL_SUPPLY.RUNTIME_SHORTLIST - need)).floor
                : 0;
            const pending = await this.getPendingJoinRequestChannelIds(mobile);
            const notIds = [...new Set([...this.getJoinedChannelIdsFromInfo(channels), ...pending, ...saturatedRejoinIds(this.supplyRound.rejoinUse)])];
            let picked: { channels: ActiveChannel[]; rejoin: number; untried: number };
            try {
                picked = floor > 0
                    ? await this.activeChannelsService.getChannelSupplyCandidates(need, notIds, Date.now(), floor + 1)
                    : await this.activeChannelsService.getChannelSupplyCandidates(need, notIds);
            } catch (error) {
                return this.backOffSupply(mobile, 'candidates_failed', { error: this.getErrorText(error) });
            }
            picked = claimRejoins(picked, this.supplyRound.rejoinUse);
            if (picked.channels.length === 0) return this.backOffSupply(mobile, 'no_candidates', { lowTry });
            if (!this.safeSetJoinChannelMap(mobile, this.orderInstantJoinFirst(picked.channels))) {
                return this.backOffSupply(mobile, 'queue_full', { lowTry });
            }
            const queued = this.joinChannelMap.get(mobile)?.length ?? 0;
            this.supplyMobiles.add(mobile);
            this.supplyRound.join++;
            this.supplyRound.channels += queued;
            this.supplyRound.rejoin += picked.rejoin;
            this.logger.log(formatSupplyLine('join', {
                pool: this.clientType, mobile, lowTry, need, rejoin: picked.rejoin, untried: picked.untried, queued,
            }));
            return true;
        } catch (error) {
            return this.backOffSupply(mobile, 'error', { error: this.getErrorText(error) });
        }
    }

    /**
     * Join candidates (owner 2026-11-21, review 2026-11-22), in two tiers:
     *   1. recovery: ready/session_rotated below the floor, the closest to usable. Never-served
     *      first, then most channels (fewest joins to the floor). Up to JOIN_RECOVERY_SHARE_PCT of
     *      `slots`; any extra recovery accounts go after tier 2.
     *   2. warming (growing, maturing): fewest joins left to the floor first (owner 2026-12-02),
     *      then oldest enrolment (the fetch order).
     *   supply (2026-11-29, pools with channelSupply): runtime senders, healthy and not backed off
     *      (filterSupplyCandidates), up to JOIN_SUPPLY_SHARE_PCT of `slots` after warming; any extra
     *      supply senders go last.
     * Before 11-21 the order was channels DESC with a limit of 100, so 0-channel growing accounts
     * were never picked. Eligibility is the query (getJoinCapacityEligibilityFilter); per-account
     * caps and the free-slot bound are applied by callers.
     */
    protected async findPrioritizedJoinCandidates(query: Record<string, unknown>, slots: number = this.config.maxMapSize): Promise<TDoc[]> {
        const model = this.model as unknown as Model<any>;
        const limit = this.config.maxMapSize;
        const fetched = model
            .find(query)
            .sort({ channels: 1, enrolledAt: 1 })
            .limit(this.JOIN_CANDIDATE_FETCH_LIMIT);
        const docs = await this.resolveJoinCandidateQuery(fetched);
        if (docs.length >= this.JOIN_CANDIDATE_FETCH_LIMIT) {
            this.logger.warn(`join-sweep kind=select_truncated limit=${this.JOIN_CANDIDATE_FETCH_LIMIT}`);
        }
        for (const mobile of [...this.joinCandidatePhase.keys()]) {
            if (!this.joinChannelMap.has(mobile)) this.joinCandidatePhase.delete(mobile);
        }
        for (const mobile of [...this.joinCandidateChannels.keys()]) {
            if (!this.joinChannelMap.has(mobile)) this.joinCandidateChannels.delete(mobile);
        }
        const served = (mobile: string) => this.lastJoinServedAt.get(mobile) ?? 0;
        const isSupply = (doc: TDoc) => this.isChannelSupplyDoc(doc);
        const isRecovery = (doc: TDoc) => !isSupply(doc) && (doc.warmupPhase === WarmupPhase.READY || doc.warmupPhase === WarmupPhase.SESSION_ROTATED);
        this.supplyRound = { join: 0, channels: 0, rejoin: 0, skips: {}, rejoinUse: new Map() };
        const lastUsed = (doc: TDoc) => ClientHelperUtils.getTimestamp((doc as { lastUsed?: Date | string | null }).lastUsed);
        // Supply senders: healthy and due only; never-served first, then the most recently used (live) senders.
        const supply = (await this.filterSupplyCandidates(docs.filter(isSupply)))
            .map((doc, rank) => ({ doc, rank }))
            .sort((a, b) => (served(a.doc.mobile) - served(b.doc.mobile)) || (lastUsed(b.doc) - lastUsed(a.doc)) || (a.rank - b.rank))
            .map((entry) => entry.doc);
        const ranked = docs.filter((doc) => !isSupply(doc)).map((doc, rank) => ({ doc, rank }));
        const recovery = ranked
            .filter((entry) => isRecovery(entry.doc))
            .sort((a, b) => (served(a.doc.mobile) - served(b.doc.mobile))
                || ((b.doc.channels || 0) - (a.doc.channels || 0))
                || (a.rank - b.rank))
            .map((entry) => entry.doc);
        // Closest to the floor first (owner 2026-12-02): finish accounts instead of spreading joins thin.
        const warming = ranked
            .filter((entry) => !isRecovery(entry.doc))
            .sort((a, b) => (this.joinOrderKey(a.doc.channels) - this.joinOrderKey(b.doc.channels)) || (a.rank - b.rank))
            .map((entry) => entry.doc);
        const reserve = Math.ceil((Math.max(0, slots) * this.JOIN_RECOVERY_SHARE_PCT) / 100);
        const supplyReserve = Math.ceil((Math.max(0, slots) * this.JOIN_SUPPLY_SHARE_PCT) / 100);
        // Warming keeps its old place right after the recovery reserve; supply takes its share after it.
        const ordered = [
            ...recovery.slice(0, reserve),
            ...warming,
            ...supply.slice(0, supplyReserve),
            ...recovery.slice(reserve),
            ...supply.slice(supplyReserve),
        ].slice(0, limit);
        for (const doc of ordered) {
            this.joinCandidatePhase.set(doc.mobile, doc.warmupPhase || WarmupPhase.ENROLLED);
            this.joinCandidateChannels.set(doc.mobile, doc.channels || 0);
        }
        return ordered;
    }

    /** Joins an account still needs to reach the pool's operational floor (0 once there). */
    protected joinsLeftToFloor(channels: number | null | undefined): number {
        return Math.max(0, this.operationalFloor - (channels || 0));
    }

    /**
     * Join order key: fewest joins left first, but an account already at or above the floor
     * (0 left) goes after every account below it. Promote growing joins up to channelTarget (350)
     * past its 230 floor; without this those accounts took the front of each round.
     */
    protected joinOrderKey(channels: number | null | undefined): number {
        const left = this.joinsLeftToFloor(channels);
        return left > 0 ? left : Number.MAX_SAFE_INTEGER;
    }

    /** A growing account whose live count reached channelTarget needs no joins (stored count was stale). */
    protected isGrowingAtTarget(doc: Pick<BaseClientDocument, 'warmupPhase'>, channels: number): boolean {
        return doc.warmupPhase === WarmupPhase.GROWING && channels >= this.config.channelTarget;
    }

    /**
     * Queue an account for a round turn without connecting (owner 2026-12-02). An empty list means
     * "build it at the turn" (prepareJoinTurn). Supply senders are marked from the stored count so the
     * round orders them last and reads their health at round start.
     */
    protected queueForTurn(doc: TDoc): boolean {
        if (this.joinChannelMap.has(doc.mobile)) return false;
        if (this.joinChannelMap.size >= this.config.maxMapSize) return false;
        this.joinChannelMap.set(doc.mobile, []);
        if (this.isChannelSupplyDoc(doc)) this.supplyMobiles.add(doc.mobile);
        rememberAcct(doc.mobile, this.clientType, (doc as { _id?: unknown })._id);
        return true;
    }

    /**
     * Start of a round turn for an account queued without a list: connect, read its channels, write the
     * live count and lastConnectedAt, then queue its joins (or supply, or leaves). Leaves the account
     * out of the join map when it needs no joins. Permanent Telegram errors deactivate as before. The
     * caller's turn keeps the client registered for the joins and unregisters it at the end.
     */
    protected async prepareJoinTurn(mobile: string): Promise<void> {
        let client: TelegramManager | null = null;
        try {
            // Fresh phase and status (codex review 2026-12-02): warmup can move an account, or it can be
            // retired or go live, between select and its turn. Never connect it then.
            const current = await this.model
                .findOne({ mobile }, { warmupPhase: 1, status: 1, inUse: 1 })
                .lean<{ warmupPhase?: string; status?: string; inUse?: boolean }>()
                .exec();
            if (!current || current.status !== 'active' || current.inUse === true) {
                this.removeFromJoinMap(mobile);
                return;
            }
            // The turn connects on the users session; with every users row expired that connect can only
            // throw "User not found". Skip without connecting (2026-12-04: 19 promote accounts did that every round).
            if (await this.hasOnlyExpiredUsersRows(mobile)) {
                this.removeFromJoinMap(mobile);
                return;
            }
            const phase = current.warmupPhase ?? this.joinCandidatePhase.get(mobile);
            if (phase) this.joinCandidatePhase.set(mobile, phase);
            client = await connectionManager.getClient(mobile, { autoDisconnect: false, handler: false, why: 'join' });
            const channels = await channelInfo(client.client, true);
            const count = channels.ids.length;
            await this.update(mobile, { channels: count, lastConnectedAt: new Date() });
            this.joinCandidateChannels.set(mobile, count);
            const doc = { mobile, warmupPhase: phase as BaseClientDocument['warmupPhase'], channels: count };
            if (this.isTerminalOperationalAfterRefresh(doc, count)) {
                // Supply decided here was not health-checked at round start unless select marked it:
                // apply the same backoff + accountHealth gate (fail closed) before queuing.
                const supplyOk = this.isChannelSupplyDoc(doc)
                    && (this.supplyMobiles.has(mobile) || (await this.filterSupplyCandidates([doc as unknown as TDoc])).length > 0);
                if (!(supplyOk && await this.queueChannelSupply(mobile, channels))) this.removeFromJoinMap(mobile);
                return;
            }
            if (this.isGrowingAtTarget(doc, count)) {
                this.removeFromJoinMap(mobile);
                return;
            }
            if (channels.canSendFalseCount < 10) {
                await this.pace(ONBOARDING_PACING.joinSweep.beforeFetchCandidates);
                const remaining = this.config.maxChannelJoinsPerDay - this.getDailyJoinCount(mobile);
                const list = await this.fetchJoinCandidates(mobile, count, remaining, this.getJoinedChannelIdsFromInfo(channels));
                if (list.length === 0 || !this.safeSetJoinChannelMap(mobile, list)) this.removeFromJoinMap(mobile);
                return;
            }
            this.removeFromJoinMap(mobile);
            if (!this.leaveChannelMap.has(mobile) && this.queueLeaveChannelsIfAllowed(doc, channels.canSendFalseChats) && !this.leaveChannelIntervalId) {
                this.createTimeout(() => this.leaveChannelQueue(), this.drawPacing(ONBOARDING_PACING.joinSweep.refillLeaveQueueStart));
            }
        } catch (error) {
            this.removeFromJoinMap(mobile);
            const errorDetails = parseError(error, `JoinTurnPrepErr: ${mobile}`);
            if (isPermanentError(errorDetails)) {
                // Pass the live client so the freeze window is captured (see buildPermanentAccountReason).
                const reason = await this.buildPermanentAccountReason(errorDetails.message, client);
                await this.deactivateClient(mobile, reason, { permanent: true });
            }
        }
    }

    /** Last `users-session kind=backup_expired` warning per mobile: at most one a day per process. */
    private readonly backupExpiredWarnedAt = new Map<string, number>();

    /**
     * True when the mobile has users rows and every one is expired: a default connect (users session)
     * cannot work. No rows at all is not this case (false). Warns once a day per mobile; the fix is
     * POST /{buffer,promote}clients/repairBackup/:mobile.
     */
    protected async hasOnlyExpiredUsersRows(mobile: string): Promise<boolean> {
        const rows = (await this.usersService.findByMobileAnyStatus(mobile)) ?? [];
        if (rows.length === 0 || !rows.every((row) => row?.expired === true)) return false;
        const now = Date.now();
        const last = this.backupExpiredWarnedAt.get(mobile);
        if (last === undefined || now - last >= this.ONE_DAY_MS) {
            this.backupExpiredWarnedAt.set(mobile, now);
            this.logger.warn(`users-session kind=backup_expired pool=${this.clientType} mobile=${maskMobile(mobile)} rows=${rows.length} action=skip_join_turn`);
        }
        return true;
    }

    /**
     * One Telegram lane per process (owner 2026-12-02): round turns and reconnect checks take it in
     * turn, so a reconnect check never runs during a join turn. FIFO; release exactly once.
     */
    private laneTail: Promise<void> = Promise.resolve();
    protected async acquireLane(): Promise<() => void> {
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        const previous = this.laneTail;
        this.laneTail = previous.then(() => held);
        await previous;
        return release;
    }

    /**
     * Round order: fewest joins left to the floor first (owner 2026-12-02), accounts at or above
     * the floor after those, supply senders last.
     * A mobile with no known count sorts as 0 channels. Ties keep queue order.
     */
    protected orderJoinRound(keys: string[]): string[] {
        const left = (mobile: string) => this.joinOrderKey(this.joinCandidateChannels.get(mobile));
        const supply = (mobile: string) => (this.supplyMobiles.has(mobile) ? 1 : 0);
        return keys
            .map((mobile, index) => ({ mobile, index }))
            .sort((a, b) => (supply(a.mobile) - supply(b.mobile)) || (left(a.mobile) - left(b.mobile)) || (a.index - b.index))
            .map((entry) => entry.mobile);
    }

    protected formatJoinByPhase(mobiles: Iterable<string>): string {
        const counts: Record<string, number> = {};
        for (const mobile of mobiles) {
            const phase = this.joinCandidatePhase.get(mobile) || 'unknown';
            counts[phase] = (counts[phase] || 0) + 1;
        }
        return Object.keys(counts).sort().map((k) => `${k}:${counts[k]}`).join(',') || 'none';
    }

    private async resolveJoinCandidateQuery(query: unknown): Promise<TDoc[]> {
        const executable = query as { exec?: () => Promise<TDoc[]> };
        return typeof executable.exec === 'function'
            ? executable.exec()
            : Promise.resolve(query as TDoc[]);
    }

    /** Re-query DB for mobiles below channelTarget not yet daily-capped. Populate joinChannelMap. Respects joinScopeClientId if set. */
    async refillJoinQueue(clientId?: string | null): Promise<number> {
        if (this.isJoinChannelProcessing || this.isLeaveChannelProcessing) return 0;
        // A sweep is selecting right now; it fills the queue and starts the round itself.
        if (this.isPrepareJoinChannelsProcessing) return 0;
        if (this.telegramService.hasActiveClientSetup()) return 0;

        this.resetDailyJoinCountersIfNeeded();
        const profile = this.poolProfile;
        const primaryClientMobiles = profile.excludePrimaryMobiles
            ? await this.getPrimaryClientMobiles(clientId)
            : new Set<string>();
        const excludedMobiles = new Set([
            ...this.joinChannelMap.keys(),
            ...primaryClientMobiles,
            // Client-channel owners stay quiet: no joins (owner 2026-12-07).
            ...(await this.channelOwnerExclusion()),
        ]);

        const query: Record<string, unknown> = {
            status: 'active',
            mobile: { $nin: Array.from(excludedMobiles) },
            ...this.getJoinCapacityEligibilityFilter(),
        };
        if (clientId) query.clientId = clientId;
        if (profile.joinSweep.logPreparedSweep) {
            this.logger.debug('Refill join queue query prepared', {
                clientId: clientId || 'all',
                excludedCount: excludedMobiles.size,
            });
        }

        const freeSlots = this.config.maxMapSize - this.joinChannelMap.size;
        this.joinPendingSkipped = 0;
        const eligible = freeSlots > 0 ? await this.findPrioritizedJoinCandidates(query, freeSlots) : [];

        // DB only (owner 2026-12-02): no connects here. Each account connects at its own round turn
        // (prepareJoinTurn), which reads its channels and builds its list then.
        let added = 0;
        let capped = 0;
        const connects = 0;
        const leaveAdded = 0;
        const addedMobiles: string[] = [];
        for (const doc of eligible) {
            if (this.isPrimaryClientMobile(doc.mobile, primaryClientMobiles)) {
                this.logger.debug(`Skipping refill candidate ${maskMobile(doc.mobile)}: it is the live client mobile`);
                continue;
            }
            if (this.isMobileDailyCapped(doc.mobile)) { capped++; continue; }
            if (this.joinChannelMap.size >= this.config.maxMapSize) break;
            if (this.queueForTurn(doc)) {
                added++;
                addedMobiles.push(doc.mobile);
            }
        }

        this.logger.log(
            `join-sweep kind=select source=refill pool=${this.clientType} free=${Math.max(0, freeSlots)} candidates=${eligible.length} connects=${connects} picked=${added} ` +
            `byPhase=${this.formatJoinByPhase(addedMobiles)} capped=${capped} leave=${leaveAdded} pendingSkipped=${this.joinPendingSkipped}`,
        );

        return added;
    }

    /** The scheduled/API join sweep (joinchannelForBufferClients / joinchannelForPromoteClients). */
    protected async runJoinSweep(skipExisting: boolean, clientId?: string): Promise<string> {
        const cfg = this.poolProfile.joinSweep;
        if (this.telegramService.hasActiveClientSetup()) {
            return cfg.activeSetupMessage;
        }
        // Don't destroy in-flight joins — skip if still processing
        if (this.isJoinChannelProcessing || this.isLeaveChannelProcessing) {
            // Deferred, not lost: kept with this call's arguments and run when the busy join or
            // leave round ends (runDeferredJoinSweep). The latest deferred call wins.
            this.pendingJoinSweep = { skipExisting, clientId };
            this.logger.warn(
                `join-sweep kind=deferred pool=${this.clientType} reason=${this.isJoinChannelProcessing ? 'join_round_in_progress' : 'leave_in_progress'} ` +
                `skipExisting=${skipExisting} clientId=${clientId || 'all'}`,
            );
            return 'Join/leave still processing, sweep deferred to the end of the round';
        }
        // Dedicated prepare-join reentrancy guard: two concurrent prepare sweeps (cron + API/manual)
        // must not overlap.
        if (this.isPrepareJoinChannelsProcessing) {
            return 'Join-channel prepare already running, skipped';
        }
        this.isPrepareJoinChannelsProcessing = true;
        this.runningJoinSweepScope = { clientId };
        // This sweep supersedes a deferred one only when it covers that one's scope.
        if (this.pendingJoinSweep && this.joinSweepCovers({ clientId }, this.pendingJoinSweep)) {
            this.pendingJoinSweep = null;
        }

        this.logger.log(cfg.startLog);
        try {
            // Store clientId scope so refills stay within the same client
            if (cfg.scopesByClientId) this.joinScopeClientId = clientId || null;
            const primaryClientMobiles = this.poolProfile.excludePrimaryMobiles
                ? await this.getPrimaryClientMobiles(clientId)
                : new Set<string>();
            const preservedMobiles = await this.prepareJoinChannelRefresh(skipExisting);
            if (!cfg.wrapError) return await this.joinSweepAccounts(clientId, preservedMobiles, primaryClientMobiles);
            try {
                return await this.joinSweepAccounts(clientId, preservedMobiles, primaryClientMobiles);
            } catch (error) {
                // Report and rethrow, but keep every other account's queued joins/leaves.
                this.logger.error(cfg.wrapError.log, error);
                throw new Error(cfg.wrapError.message);
            }
        } finally {
            this.isPrepareJoinChannelsProcessing = false;
            this.runningJoinSweepScope = null;
        }
    }

    /**
     * Run a deferred sweep once nothing blocks it. Returns true when the sweep ran (or another
     * sweep was already running and supersedes it); false when it was kept for later.
     * Logs `join-sweep kind=deferred_run|deferred_kept|deferred_superseded|deferred_run_failed`.
     */
    protected async runDeferredJoinSweep(trigger: 'join_round_end' | 'leave_end'): Promise<boolean> {
        const pending = this.pendingJoinSweep;
        if (!pending) return false;
        const pool = this.clientType;
        if (this.isPrepareJoinChannelsProcessing) {
            const running = this.runningJoinSweepScope || {};
            if (this.joinSweepCovers(running, pending)) {
                this.pendingJoinSweep = null;
                this.logger.log(`join-sweep kind=deferred_superseded pool=${pool} trigger=${trigger} reason=sweep_in_progress`);
                return true;
            }
            this.logger.log(
                `join-sweep kind=deferred_kept pool=${pool} trigger=${trigger} reason=sweep_other_scope ` +
                `running=${running.clientId || 'all'} pending=${pending.clientId || 'all'}`,
            );
            return false;
        }
        const busy = this.isJoinChannelProcessing ? 'join_round_in_progress'
            : this.isLeaveChannelProcessing ? 'leave_in_progress'
                : this.telegramService.hasActiveClientSetup() ? 'client_setup'
                    : null;
        if (busy) {
            this.logger.log(`join-sweep kind=deferred_kept pool=${pool} trigger=${trigger} reason=${busy}`);
            return false;
        }
        this.pendingJoinSweep = null;
        try {
            const result = await this.runJoinSweep(pending.skipExisting, pending.clientId);
            this.logger.log(
                `join-sweep kind=deferred_run pool=${pool} trigger=${trigger} skipExisting=${pending.skipExisting} ` +
                `clientId=${pending.clientId || 'all'} result="${result}"`,
            );
        } catch (error) {
            this.logger.error(`join-sweep kind=deferred_run_failed pool=${pool} trigger=${trigger}`, error);
        }
        return true;
    }

    private async joinSweepAccounts(clientId: string | undefined, preservedMobiles: Set<string>, primaryClientMobiles: Set<string>): Promise<string> {
        const cfg = this.poolProfile.joinSweep;
        const pacing = ONBOARDING_PACING.joinSweep;
        const query: Record<string, unknown> = {
            mobile: { $nin: Array.from(new Set([...preservedMobiles, ...primaryClientMobiles, ...(await this.channelOwnerExclusion())])) },
            status: 'active',
            ...this.getJoinCapacityEligibilityFilter(),
        };
        if (clientId) query.clientId = clientId;
        if (cfg.logPreparedSweep) {
            this.logger.info('Prepared buffer join-channel sweep', {
                clientId: clientId || 'all',
                preservedCount: preservedMobiles.size,
                primaryClientCount: primaryClientMobiles.size,
            });
        }

        // Recovery tier first (share-limited), then warming accounts fairest first, up to the slots the
        // preserved queue leaves free (same rule as refillJoinQueue).
        const freeSlots = this.config.maxMapSize - this.joinChannelMap.size;
        this.joinPendingSkipped = 0;
        const clients = freeSlots > 0 ? await this.findPrioritizedJoinCandidates(query, freeSlots) : [];

        // DB only (owner 2026-12-02): no connects here; see refillJoinQueue.
        const joinSet = new Set<string>();
        const leaveSet = new Set<string>();
        let capped = 0;
        const connects = 0;

        for (const document of clients) {
            const mobile = document.mobile;
            if (this.isMobileDailyCapped(mobile)) { capped++; continue; }
            if (this.joinChannelMap.size >= this.config.maxMapSize) break;
            if (this.queueForTurn(document)) joinSet.add(mobile);
        }

        await this.pace(pacing.settle);

        this.logger.log(
            `join-sweep kind=select source=sweep pool=${this.clientType} free=${Math.max(0, freeSlots)} candidates=${clients.length} connects=${connects} picked=${joinSet.size} ` +
            `byPhase=${this.formatJoinByPhase(joinSet)} capped=${capped} leave=${leaveSet.size} preserved=${preservedMobiles.size} pendingSkipped=${this.joinPendingSkipped}`,
        );

        if (joinSet.size > 0) {
            this.createTimeout(() => this.joinChannelQueue(), this.drawPacing(pacing.joinQueueStart));
        }
        if (leaveSet.size > 0) {
            this.createTimeout(() => this.leaveChannelQueue(), this.drawPacing(pacing.leaveQueueStart));
        }

        return cfg.resultTemplate.replace('{join}', String(joinSet.size)).replace('{leave}', String(leaveSet.size));
    }

    // ---- Lifecycle ----

    /**
     * Create the cross-process enrolment claim index at startup (post-review P1-3) so a failure
     * shows in the boot log, not first at an enrolment. Not fatal: enrolment re-checks the index
     * before any Telegram connect and skips until it exists (a failed attempt is retried).
     */
    async onModuleInit(): Promise<void> {
        try {
            await ensurePoolClaimIndex(this.model as unknown as Model<any>);
        } catch (error: unknown) {
            this.logger.error(`${POOL_CLAIM_COLLECTION} index could not be created; ${this.clientType} enrolments are skipped until it exists: ${(error as Error)?.message ?? String(error)}`);
        }
    }

    async onModuleDestroy() {
        await this.cleanup();
    }

    protected async cleanup(): Promise<void> {
        try {
            this.clearAllTimeouts();
            this.clearJoinChannelInterval();
            this.clearLeaveChannelInterval();
            this.joinChannelMap.clear();
            this.supplyMobiles.clear();
            this.dailyJoinCounts.clear();
            this.joinFailureCounts.clear();
            this.joinScopeClientId = null;
            this.leaveChannelMap.clear();
            this.isJoinChannelProcessing = false;
            this.isLeaveChannelProcessing = false;
            this.isWarmupCheckProcessing = false;
            this.isPrepareJoinChannelsProcessing = false;
        } catch (error) {
            this.logger.error('Error during cleanup:', error);
        }
    }

    protected trimMapIfNeeded<T>(map: Map<string, T>, mapName: string): void {
        if (map.size > this.config.maxMapSize) {
            const keysToRemove = Array.from(map.keys()).slice(this.config.maxMapSize);
            keysToRemove.forEach(key => map.delete(key));
            this.logger.warn(`Trimmed ${keysToRemove.length} entries from ${mapName}`);
        }
    }

    protected createTimeout(callback: () => void, delay: number): NodeJS.Timeout {
        const timeout = setTimeout(() => {
            this.activeTimeouts.delete(timeout);
            callback();
        }, delay);
        this.activeTimeouts.add(timeout);
        return timeout;
    }

    protected clearAllTimeouts(): void {
        this.activeTimeouts.forEach(timeout => clearTimeout(timeout));
        this.activeTimeouts.clear();
        this.logger.debug('Cleared all active timeouts');
    }

    // ---- Common Helpers ----

    protected async safeUnregisterClient(mobile: string): Promise<void> {
        try {
            await connectionManager.unregisterClient(mobile);
        } catch (unregisterError: unknown) {
            const errorMessage = unregisterError instanceof Error ? unregisterError.message : 'Unknown error';
            this.logger.error(`Error unregistering client ${maskMobile(mobile)}: ${errorMessage}`);
        }
    }

    /** `acct-event kind=lost` from the AFTER doc updateStatus already has. Never throws. */
    private logAcctLost(mobile: string, doc: unknown, message?: string): void {
        try {
            const d = (doc ?? {}) as Record<string, unknown>;
            const ts = (v: unknown) => ClientHelperUtils.getTimestamp(v as Date) || 0;
            const lastConnect = Math.max(ts(d.lastConnectedAt), ts(d.lastChecked), ts(d.organicActivityAt));
            emitAcctEvent({
                kind: 'lost', mobile, result: 'inactive', pool: this.clientType, acct: d._id,
                reason: classifyRoleEventReason(message, 'status_change'),
                fields: [
                    ['lastConnect', isoSeconds(lastConnect)],
                    ['lastStep', d.warmupPhase ?? null],
                    ['lastStepAt', isoSeconds(d.lastUpdateAttempt)],
                    ['ageDays', ageDays(d.enrolledAt)],
                ],
            });
        } catch { /* log only */ }
        forgetAcct(mobile);
    }

    /** `acct-event kind=join` for one join turn. `failed` = a turn error with no join, `partial` = joins then an error. */
    private logAcctJoin(mobile: string, joined: number, requested: number, failed: number, reason: string | null, supply: boolean): void {
        try {
            const result = failed > 0 ? (joined > 0 ? 'partial' : 'failed') : (joined > 0 || requested > 0 ? 'ok' : 'none');
            emitAcctEvent({
                kind: 'join', mobile, result, reason, pool: this.clientType,
                fields: [
                    ['joined', joined],
                    ['requested', requested],
                    ['failed', failed],
                    ['left', this.joinChannelMap.get(mobile)?.length ?? 0],
                    ['supply', supply],
                ],
            });
        } catch { /* log only */ }
    }

    /** `acct-event kind=step` for a warm-up step that ran. Never throws. */
    private logAcctStep(doc: TDoc, action: string, phase: string, result: 'ok' | 'noop' | 'failed', reason: string | null): void {
        try {
            emitAcctEvent({
                kind: 'step', mobile: doc.mobile, result, reason, pool: this.clientType, acct: (doc as { _id?: unknown })._id,
                fields: [
                    ['step', action],
                    ['phase', phase],
                    ['ageDays', ageDays(doc.enrolledAt)],
                    ['try', (doc.failedUpdateAttempts || 0) + 1],
                ],
            });
        } catch { /* log only */ }
    }

    protected handleError(error: unknown, context: string, mobile?: string): ReturnType<typeof parseError> {
        if (mobile && this.stepErrorCodes.get(mobile) === '-') this.stepErrorCodes.set(mobile, errorCodeToken(error));
        const contextWithMobile = mobile ? `${context}: ${mobile}` : context;
        return parseError(error, contextWithMobile, false);
    }

    protected canonicalMobile(mobile: string): string {
        try {
            return canonicalizeMobile(mobile);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new BadRequestException(message);
        }
    }

    protected normalizeSessionForWrite(session: unknown): string | undefined {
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

    protected mobilesMatch(a?: string | null, b?: string | null): boolean {
        return mobilesEqual(a, b);
    }

    /**
     * Deactivate a pool client.
     *
     * When `permanent` is true, this is a *retirement*: the account is gone
     * (session revoked / banned / deactivated), so after deactivating this
     * pool's record we ALSO cascade through `expireUserByMobile` →
     * `usersService.expireAccount`, which marks the user doc expired and
     * deactivates the sibling pool too. This is the single source of truth for
     * permanent-failure retirement — every `isPermanentError` deactivation must
     * pass `{ permanent: true }` so an expired account is never left active in
     * the users collection or the other pool.
     */
    /**
     * Prefix an inactivation reason with a machine-readable classification tag so
     * audits can bucket inactive docs by prefix without heuristics / cross-referencing:
     *   [DEAD]      — Telegram proved the account gone (SESSION_REVOKED, AUTH_KEY_*,
     *                 USER_DEACTIVATED, FROZEN_*, banned). Never recoverable.
     *   [UNSAFE]    — retired by our policy though Telegram didn't kill it (e.g. foreign
     *                 2FA). Session may still work today but the account is a liability.
     *   [TRANSIENT] — deactivated for a non-permanent cause (should be rare; flags it
     *                 for review rather than silently mislabelling it as dead).
     * (There is no age/STUCK tag: elapsed warmup time never inactivates an account.)
     * Idempotent: an already-tagged reason is returned unchanged.
     */
    protected classifyInactivationReason(reason: string, permanent?: boolean): string {
        const text = reason || '';
        if (/^\[[A-Z]+\]\s/.test(text)) return text; // already tagged
        let tag: string;
        if (isPermanentError({ message: text })) tag = 'DEAD';
        else if (permanent) tag = 'UNSAFE';
        else tag = 'TRANSIENT';
        return `[${tag}] ${text}`;
    }

    /**
     * The retire guard for this pool doc. Logs a greppable `retire-guard` line when it refuses. Evidence: the
     * caller's, else the session the connection manager last used for this mobile (usersService.retireEvidence).
     */
    protected retireAllowed(
        path: string,
        mobile: string,
        reason: string,
        poolDoc: { session?: string | null } | null | undefined,
        evidence?: RetireEvidence,
    ): boolean {
        const ev = retireEvidenceFor(mobile, evidence, reason);
        const decision = decidePoolRetire({ reason, poolSession: poolDoc?.session, evidence: ev });
        if (!decision.allow) {
            this.logger.warn(retireGuardLine(path, maskMobile(mobile), this.clientType, decision));
        }
        return decision.allow;
    }

    /**
     * Retire guard applies first (session-retire-guard.ts): a session-scoped failure on a session other than
     * this doc's own session expires only that users doc and returns false (not deactivated).
     */
    protected async deactivateClient(
        mobile: string,
        reason: string,
        options: { permanent?: boolean; evidence?: RetireEvidence } = {},
    ): Promise<boolean> {
        // Evidence the cascade gets: the one the guard decided on (caller's, else the last default connect).
        let cascadeEvidence: RetireEvidence | undefined = options.evidence;
        if (!options.evidence?.operator) {
            const poolDoc = await this.findOne(mobile, false).catch(() => undefined);
            if (poolDoc === undefined) {
                // Unreadable pool doc: we cannot prove which session failed. Fail closed.
                this.logger.warn(`retire-guard kind=refused why=pool_doc_unreadable pool=${this.clientType} path=deactivateClient mobile=${maskMobile(mobile)}`);
                return false;
            }
            cascadeEvidence = retireEvidenceFor(mobile, options.evidence, reason);
            if (!this.retireAllowed('deactivateClient', mobile, reason, poolDoc, options.evidence)) {
                if (isSessionScopedReason(reason)) {
                    // The failed (users) session is dead: expire that users doc only. The guard inside
                    // expireAccount refuses the pool cascade for the same reason.
                    try {
                        await this.usersService.expireAccount(mobile, reason, undefined, options.evidence);
                    } catch (error) {
                        this.logger.error(`retire-guard: users expire failed for ${maskMobile(mobile)}: ${error instanceof Error ? error.message : String(error)}`);
                    }
                    this.scheduleBackupRecreate(mobile, cascadeEvidence?.failedSession, poolDoc?.session);
                }
                return false;
            }
        }
        const taggedReason = this.classifyInactivationReason(reason, options.permanent);
        try {
            await this.updateStatus(mobile, 'inactive', taggedReason, { permanent: options.permanent === true });
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.logger.error(`Failed to deactivate ${this.clientType} client ${maskMobile(mobile)}: ${errorMessage}`);
            return false;
        }
        // The pool record is now inactive — that's the primary action and the
        // return value reflects it. The cascade below is best-effort (it logs its
        // own failures) and must NOT flip the result to false: doing so would
        // mislabel a successful deactivation as failed in caller notifications.
        if (options.permanent) {
            // Cascade: the users docs + sibling pool, with the same reason and evidence (2026-11-30 audit: a token-free
            // reason here expired every users doc, a live backup too).
            await this.expireUserByMobile(mobile, reason, cascadeEvidence);
        }
        return true;
    }

    /**
     * Owner rule: a mobile whose 2FA password is not ours is dropped at once, in every path.
     * Only call this on a definite foreign verdict (isForeign2faError / verifyOurPassword 'foreign').
     * Reuses the permanent retirement: pool doc inactive ([UNSAFE] tag, `retired` role event) and the
     * expireAccount cascade (users doc expired, sibling pool inactive). When this pool holds no doc for
     * the mobile (e.g. an old main on its way back), the cascade still runs so it is never picked again.
     */
    protected async dropForeign2fa(mobile: string, path: string): Promise<boolean> {
        this.logger.warn(`mobile-drop reason=foreign_2fa mobile=${maskMobile(mobile)} pool=${this.clientType} path=${path}`);
        // No row in this pool (e.g. an old main on its way back): skip the status write, which would only raise
        // false "Status failed" / "inactivate FAILED" alerts, and retire through the users cascade alone.
        // A failed lookup (undefined) falls through to the normal deactivation.
        const poolDoc = await this.findOne(mobile, false).catch(() => undefined);
        let result: string;
        let dropped: boolean;
        if (poolDoc === null) {
            // expireUserByMobile logs its own failure (expireUserByMobile: failed to expire ...).
            await this.expireUserByMobile(mobile, FOREIGN_2FA_REASON, { accountWide: true });
            result = `no ${this.clientType} row; retired via users cascade`;
            dropped = true;
        } else {
            dropped = await this.deactivateClient(mobile, FOREIGN_2FA_REASON, { permanent: true, evidence: { accountWide: true } });
            if (!dropped) await this.expireUserByMobile(mobile, FOREIGN_2FA_REASON, { accountWide: true });
            result = dropped ? 'inactivated' : 'inactivate FAILED';
        }
        this.sendAccountNotice(
            this.warmupNotice('critical', 'Foreign 2FA', mobile, [
                { label: 'Result', value: result, code: false },
                { label: 'Path', value: path, code: false },
            ], 'Unrecoverable: the account is not safely controlled by us'),
        );
        return dropped;
    }

    protected async updateUser2FAStatus(tgId: string, mobile: string): Promise<void> {
        try {
            await this.usersService.update(tgId, { twoFA: true });
        } catch (userUpdateError) {
            this.logger.warn(`Failed to update user 2FA status for ${maskMobile(mobile)}:`, userUpdateError);
        }
    }

    protected readNestedString(root: unknown, path: readonly ObjectPathSegment[]): string {
        let current: unknown = root;
        for (const segment of path) {
            if (typeof segment === 'number') {
                if (!Array.isArray(current)) return '';
                current = current[segment];
                continue;
            }
            if (!isRecord(current)) return '';
            current = current[segment];
        }
        return typeof current === 'string' ? current : '';
    }

    protected getErrorText(error: unknown): string {
        if (error instanceof Error) return error.message;
        if (isRecord(error)) {
            const errorMessage = error.errorMessage;
            if (typeof errorMessage === 'string') return errorMessage;
            const message = error.message;
            if (typeof message === 'string') return message;
        }
        return String(error);
    }

    protected isFrozenError(errorDetails: { message?: string; error?: unknown }): boolean {
        const nestedErrorMessage = this.getErrorText(errorDetails.error || '');
        const message = `${errorDetails?.message || ''} ${nestedErrorMessage}`.toLowerCase();
        return message.includes('frozen_method_invalid') || message.includes('frozen_participant_missing');
    }

    private extractConfigValue(node: unknown, targetKey: string): unknown {
        if (node === null || node === undefined) return undefined;

        if (Array.isArray(node)) {
            for (const item of node) {
                const value = this.extractConfigValue(item, targetKey);
                if (value !== undefined) return value;
            }
            return undefined;
        }

        if (!isRecord(node)) return undefined;

        if (node.key === targetKey && 'value' in node) {
            return node.value;
        }

        if (targetKey in node && node[targetKey] !== undefined) {
            return node[targetKey];
        }

        for (const value of Object.values(node)) {
            const extracted = this.extractConfigValue(value, targetKey);
            if (extracted !== undefined) return extracted;
        }

        return undefined;
    }

    protected async buildPermanentAccountReason(baseReason: string, telegramClient?: TelegramManager | null): Promise<string> {
        if (!telegramClient || !this.isFrozenError({ message: baseReason })) {
            return baseReason;
        }

        try {
            const appConfig = await telegramClient.client.invoke(new Api.help.GetAppConfig({ hash: 0 }));
            const freezeSince = this.extractConfigValue(appConfig, 'freeze_since_date');
            const freezeUntil = this.extractConfigValue(appConfig, 'freeze_until_date');
            const freezeAppealUrl = this.extractConfigValue(appConfig, 'freeze_appeal_url');
            const freezeSinceNumber = typeof freezeSince === 'number' || typeof freezeSince === 'string' ? Number(freezeSince) : NaN;
            const freezeUntilNumber = typeof freezeUntil === 'number' || typeof freezeUntil === 'string' ? Number(freezeUntil) : NaN;

            const extras: string[] = [];
            if (Number.isFinite(freezeSinceNumber)) extras.push(`freeze_since=${new Date(freezeSinceNumber * 1000).toISOString()}`);
            if (Number.isFinite(freezeUntilNumber)) extras.push(`freeze_until=${new Date(freezeUntilNumber * 1000).toISOString()}`);
            if (typeof freezeAppealUrl === 'string' && freezeAppealUrl) extras.push(`appeal_url=${freezeAppealUrl}`);

            return extras.length > 0 ? `${baseReason} (${extras.join(', ')})` : baseReason;
        } catch (configError) {
            this.logger.warn(`Failed to fetch freeze metadata for permanent error`, configError);
            return baseReason;
        }
    }

    // ---- Map Helpers ----

    protected safeSetJoinChannelMap(mobile: string, channels: (Channel | ActiveChannel)[]): boolean {
        if (this.joinChannelMap.size >= this.config.maxMapSize && !this.joinChannelMap.has(mobile)) {
            this.logger.warn(`Join channel map size limit reached (${this.config.maxMapSize}), cannot add ${maskMobile(mobile)}`);
            return false;
        }
        const joinableChannels = channels.filter((channel) => this.isJoinableChannelCandidate(channel));
        const dropped = channels.length - joinableChannels.length;
        if (dropped > 0) {
            this.logger.debug(`Dropped ${dropped}/${channels.length} unsafe join candidates for ${maskMobile(mobile)}`);
        }
        // An ordinary (re)queue is not supply; queueChannelSupply marks its own queue after this.
        this.supplyMobiles.delete(mobile);
        if (joinableChannels.length === 0) {
            this.joinChannelMap.delete(mobile);
            return false;
        }
        this.joinChannelMap.set(mobile, joinableChannels);
        return true;
    }

    protected isJoinableChannelCandidate(channel?: Channel | ActiveChannel | null): boolean {
        if (!channel) return false;
        if (!channel.channelId || !channel.username) return false;
        if (channel.canSendMsgs !== true) return false;
        if (channel.banned === true) return false;
        if (channel.forbidden === true) return false;
        if (channel.private === true) return false;
        if (channel.broadcast === true) return false;
        // (removed a dead `tempBan === true` guard — tempBan was never set true and is now off the schema.)
        return true;
    }

    protected safeSetLeaveChannelMap(mobile: string, channels: string[]): boolean {
        if (this.leaveChannelMap.size >= this.config.maxMapSize && !this.leaveChannelMap.has(mobile)) {
            this.logger.warn(`Leave channel map size limit reached (${this.config.maxMapSize}), cannot add ${maskMobile(mobile)}`);
            return false;
        }
        const normalizedChannels = this.normalizeLeaveChannelIds(channels);
        if (normalizedChannels.length === 0) {
            this.logger.debug(`${maskMobile(mobile)} has no valid channel ids to leave`);
            this.removeFromLeaveMap(mobile);
            return false;
        }
        this.leaveChannelMap.set(mobile, normalizedChannels);
        return true;
    }

    protected normalizeLeaveChannelIds(channels: string[] | null | undefined): string[] {
        return [...new Set((channels ?? [])
            .map((channel) => String(channel ?? '').trim().replace(/^-100/, ''))
            .filter((channel) => channel && channel !== 'undefined' && channel !== 'null' && channel !== '0'))];
    }

    removeFromJoinMap(key: string) {
        this.joinChannelMap.delete(key);
        this.supplyMobiles.delete(key);
    }

    removeFromLeaveMap(key: string) {
        this.leaveChannelMap.delete(key);
        if (this.leaveChannelMap.size === 0) {
            // Clear only the pending timer — NOT the processing guard. This runs from inside
            // processLeaveChannelSequentially's loop; clearing isLeaveChannelProcessing here
            // (as clearLeaveChannelInterval does) would drop the re-entrancy guard mid-iteration
            // and let a concurrent leave tick start a second pass (double-leave). The owning
            // processLeaveChannelInterval finally-block is the only place that resets the flag.
            if (this.leaveChannelIntervalId) {
                clearTimeout(this.leaveChannelIntervalId);
                this.activeTimeouts.delete(this.leaveChannelIntervalId);
                this.leaveChannelIntervalId = null;
            }
        }
    }

    clearJoinMap() {
        const mapSize = this.joinChannelMap.size;
        this.joinChannelMap.clear();
        this.supplyMobiles.clear();
        this.joinFailureCounts.clear();
        this.joinScopeClientId = null;
        this.clearJoinChannelInterval();
        this.logger.debug(`JoinMap cleared, removed ${mapSize} entries`);
    }

    clearLeaveMap() {
        const mapSize = this.leaveChannelMap.size;
        this.leaveChannelMap.clear();
        this.clearLeaveChannelInterval();
        this.logger.debug(`LeaveMap cleared, removed ${mapSize} entries`);
    }

    protected async prepareJoinChannelRefresh(skipExisting: boolean): Promise<Set<string>> {
        const preservedMobiles = new Set<string>();
        if (skipExisting) {
            for (const [mobile, channels] of this.joinChannelMap.entries()) {
                if (channels && channels.length > 0) {
                    preservedMobiles.add(mobile);
                }
            }
        }

        for (const key of this.joinChannelMap.keys()) {
            if (!preservedMobiles.has(key)) {
                this.joinChannelMap.delete(key);
                this.supplyMobiles.delete(key);
            }
        }

        for (const [mobile, channels] of this.leaveChannelMap.entries()) {
            if (!channels || channels.length === 0) {
                this.leaveChannelMap.delete(mobile);
            }
        }

        this.clearJoinChannelInterval();
        await sleep(6000 + Math.random() * 3000);

        return preservedMobiles;
    }

    // ---- Health Check (redesigned: organic activity instead of SetPrivacy) ----

    /** A failed health check is not retried for this long (both runs, every tier). */
    protected readonly HEALTH_CHECK_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

    /** Mobiles another job is using right now: join/leave queues and in-flight client setups. */
    protected getHealthCheckBusyMobiles(): Set<string> {
        const busy = new Set<string>([...this.joinChannelMap.keys(), ...this.leaveChannelMap.keys()]);
        if (this.telegramService.hasActiveClientSetup()) {
            for (const mobile of this.telegramService.getActiveClientSetupMobiles()) busy.add(mobile);
        }
        return busy;
    }

    /** Mobiles a reconnect check must not touch now: leave queue (runs off the lane) and in-flight client setups. */
    protected getReconnectBusyMobiles(): Set<string> {
        const busy = new Set<string>(this.leaveChannelMap.keys());
        if (this.telegramService.hasActiveClientSetup()) {
            for (const mobile of this.telegramService.getActiveClientSetupMobiles()) busy.add(mobile);
        }
        return busy;
    }

    /**
     * Weekly reconnect candidates (owner 2026-12-02). Population: every active entry that is not
     * inUse (a live main) and not excluded (buffer passes the live client mobiles). Due: last connect
     * (latest of lastConnectedAt / lastChecked / organicActivityAt) at least RECONNECT_DUE_MS ago or
     * never, and no check attempt in the last 24 h (a failing or busy key does not hold the head).
     * Oldest last connect first. Inactive entries are not connected (same as the health check before).
     */
    protected async selectReconnectCandidates(excludedMobiles: Iterable<string>): Promise<{ population: number; due: TDoc[] }> {
        const excluded = Array.from(new Set(excludedMobiles));
        const base = this.reconnectPopulationFilter(excluded);
        const population = await this.model.countDocuments(base);
        const now = Date.now();
        const docs = await this.model.find(
            { ...base, ...this.reconnectDueFilter(now) },
            { mobile: 1, lastConnectedAt: 1, lastChecked: 1, organicActivityAt: 1, privacyHide: 1 },
        );
        const ts = (value: unknown) => ClientHelperUtils.getTimestamp(value as Date) || 0;
        const lastConnect = (doc: TDoc) => Math.max(ts(doc.lastConnectedAt), ts(doc.lastChecked), ts(doc.organicActivityAt));
        // An owed old-main hide goes first (old-main-hide.ts): it was connected minutes ago, so it would sort last.
        const hideFirst = (doc: TDoc) => (privacyHideDue(doc, now) ? 0 : 1);
        return { population, due: [...docs].sort((x, y) => hideFirst(x) - hideFirst(y) || lastConnect(x) - lastConnect(y)) };
    }

    private reconnectPopulationFilter(excluded: string[]): MongoQuery {
        return {
            status: 'active',
            inUse: { $ne: true },
            ...(excluded.length > 0 ? { mobile: { $nin: excluded } } : {}),
        };
    }

    private reconnectDueFilter(now: number): MongoQuery {
        const cut = new Date(now - RECONNECT_DUE_MS);
        const olderThanCut = (field: string): MongoQuery => ({ $or: [{ [field]: null }, { [field]: { $lt: cut } }] });
        const weekly: MongoQuery = {
            $and: [
                olderThanCut('lastConnectedAt'),
                olderThanCut('lastChecked'),
                olderThanCut('organicActivityAt'),
                { $or: [{ lastHealthCheckAttemptAt: null }, { lastHealthCheckAttemptAt: { $lt: new Date(now - this.HEALTH_CHECK_RETRY_AFTER_MS) } }] },
            ],
        };
        // Or an owed old-main hide whose backoff has passed (old-main-hide.ts). Busy (parked, leased) = skipped, retried next run.
        return { $or: [weekly, privacyHideDueFilter(now)] };
    }

    /**
     * Recheck one candidate after the lane is taken (codex review 2026-12-02): a join turn or another
     * run may have connected, retired or attempted it while this run waited.
     */
    protected async isReconnectStillDue(mobile: string, excludedMobiles: Iterable<string>): Promise<boolean> {
        const excluded = Array.from(new Set(excludedMobiles));
        if (excluded.includes(mobile)) return false;
        const count = await this.model.countDocuments({ ...this.reconnectPopulationFilter([]), ...this.reconnectDueFilter(Date.now()), mobile });
        return count > 0;
    }

    /** Connects for this run (reconnectQuota); a method so a test can pin it. */
    protected reconnectQuotaFor(population: number, due: number, opts: ReconnectRunOptions = {}): number {
        return reconnectQuota(population, due, opts.cap ?? RECONNECT_MAX_PER_RUN, opts.windowHours ?? 1);
    }

    /**
     * Weekly-reconnect run (scheduled per pool on the process that runs its joins). Buffer passes
     * BUFFER_RECONNECT_RUN (every 4 h); promote runs hourly with the defaults.
     */
    async runReconnectChecks(opts: ReconnectRunOptions = {}): Promise<ReconnectRunResult> {
        const mains = this.poolProfile.excludePrimaryMobiles ? await this.getPrimaryClientMobiles() : new Set<string>();
        return this.runPeriodicHealthChecks(mains, opts);
    }

    /** The reconnect run in progress in this process (scheduled job or updateInfo), if any. */
    private currentReconnectRun: { abort: AbortController; done: Promise<void> } | undefined;

    /**
     * The one periodic health check = the weekly reconnect (owner 2026-12-02). Connects due entries
     * oldest first, up to the run quota, each through runHealthCheck (in-use key and CMS lease guards,
     * lastChecked / lastConnectedAt stamps, backup repair). Each check takes the process lane, so it
     * waits for a join turn in progress and the round waits for it.
     *
     * Newest run wins (owner 2026-12-04): a new run stops the one in progress at its next safe point
     * (between accounts, never during a connect), waits for it to end, then selects a fresh due list.
     * A run also stops at opts.timeLimitMs. Every run logs one `reconnect-check kind=run` line at its end.
     */
    protected async runPeriodicHealthChecks(extraExcludedMobiles: Iterable<string> = [], opts: ReconnectRunOptions = {}): Promise<ReconnectRunResult> {
        const startedAt = Date.now();
        const previous = this.currentReconnectRun;
        const abort = new AbortController();
        let finish!: () => void;
        const done = new Promise<void>((resolve) => { finish = resolve; });
        this.currentReconnectRun = { abort, done };
        // M5: at most BACKUP_LOGINS_PER_RUN new backup logins per run (each is a Telegram login on a pool
        // account). Owned by this run, so a newer run never resets it.
        const backupBudget = { left: BACKUP_LOGINS_PER_RUN };
        const stats: ReconnectRunStats = { population: 0, due: 0, quota: 0, connected: 0, failed: 0, skipped: 0, oldestLastConnect: undefined };
        let reason: ReconnectStopReason = 'error';
        try {
            if (previous) {
                previous.abort.abort();
                await previous.done;
            }
            reason = await this.runPeriodicHealthChecksInner(Array.from(extraExcludedMobiles), opts, abort.signal, startedAt, backupBudget, stats);
            const { oldestLastConnect: _oldest, ...counts } = stats;
            return { ...counts, elapsedMs: Date.now() - startedAt, reason };
        } finally {
            if (this.currentReconnectRun?.abort === abort) this.currentReconnectRun = undefined;
            const oldestDays = stats.oldestLastConnect === undefined
                ? 'none'
                : stats.oldestLastConnect === 0 ? 'never' : ((Date.now() - stats.oldestLastConnect) / this.ONE_DAY_MS).toFixed(1);
            this.logger.log(
                `reconnect-check kind=run pool=${this.clientType} population=${stats.population} due=${stats.due} quota=${stats.quota} ` +
                `connected=${stats.connected} failed=${stats.failed} skipped=${stats.skipped} oldestDays=${oldestDays} ` +
                `elapsedS=${Math.round((Date.now() - startedAt) / 1000)} reason=${reason}`,
            );
            finish();
        }
    }

    /** Codex b2-r3 P2: last mobile a capped healDeadSessions run reached; the next run starts after it. */
    protected healCursor: string | undefined;

    /** Fills `stats` as it goes (the caller logs them even on a throw); returns why the run stopped. */
    private async runPeriodicHealthChecksInner(
        excluded: string[],
        opts: ReconnectRunOptions,
        signal: AbortSignal,
        startedAt: number,
        backupBudget: { left: number },
        stats: ReconnectRunStats,
    ): Promise<ReconnectStopReason> {
        const deadline = opts.timeLimitMs !== undefined ? startedAt + opts.timeLimitMs : Infinity;
        // Safe points only: before selection, after the pause between accounts, and after taking the lane.
        const stopNow = (): ReconnectStopReason | undefined =>
            signal.aborted ? 'superseded' : Date.now() >= deadline ? 'time_limit' : undefined;
        let stop = stopNow();
        if (stop) return stop;
        const { population, due } = await this.selectReconnectCandidates(excluded);
        stats.population = population;
        stats.due = due.length;
        stats.quota = this.reconnectQuotaFor(population, due.length, opts);
        const oldest = due[0];
        stats.oldestLastConnect = oldest
            ? Math.max(
                ClientHelperUtils.getTimestamp(oldest.lastConnectedAt) || 0,
                ClientHelperUtils.getTimestamp(oldest.lastChecked) || 0,
                ClientHelperUtils.getTimestamp(oldest.organicActivityAt) || 0,
            )
            : undefined;
        for (const doc of due) {
            if (stats.connected + stats.failed >= stats.quota) return 'quota';
            if (stats.connected + stats.failed + stats.skipped > 0) {
                await sleep(ClientHelperUtils.gaussianRandom(16000, 2500, 12000, 20000));
            }
            stop = stopNow();
            if (stop) return stop;
            const releaseLane = await this.acquireLane();
            try {
                stop = stopNow();
                if (stop) return stop;
                if (this.getReconnectBusyMobiles().has(doc.mobile)) { stats.skipped++; continue; }
                if (!(await this.isReconnectStillDue(doc.mobile, excluded))) { stats.skipped++; continue; }
                const result = await this.runHealthCheck(doc.mobile, { backupBudget });
                if (!result.performed) stats.skipped++;
                else if (result.passed) stats.connected++;
                else stats.failed++;
            } finally {
                releaseLane();
            }
        }
        return stats.connected + stats.failed >= stats.quota ? 'quota' : 'list_end';
    }

    protected async performHealthCheck(mobile: string, lastChecked: number, now: number): Promise<{ passed: boolean; performed: boolean }> {
        // Randomize interval: 5-9 days instead of exactly 7
        const healthCheckIntervalDays = ClientHelperUtils.gaussianRandom(7, 1.5, 4, 10);
        const needsHealthCheck = !lastChecked || (now - lastChecked > healthCheckIntervalDays * this.ONE_DAY_MS);

        if (!needsHealthCheck) {
            return { passed: true, performed: false };
        }
        const { passed, performed } = await this.runHealthCheck(mobile);
        return { passed, performed };
    }

    /**
     * Operator check of ONE row's pool session, any status (POST /{promote,buffer}clients/health-check/:mobile).
     * Recovery use: test an inactive row before the caller reactivates it. Never reactivates. Never uses the
     * users session (no pool session: skipped). Busy pool session: skipped, no connect. Dead pool session: the
     * normal health-check retirement (row stays inactive with the reason).
     */
    async checkPoolSession(mobile: string): Promise<{ mobile: string; result: 'alive' | 'dead' | 'skipped'; reason: string }> {
        const doc = await this.findOne(mobile, false);
        if (!doc) throw new NotFoundException(`${this.clientType} client ${maskMobile(mobile)} not found`);
        const masked = `****${String(mobile).slice(-4)}`;
        if (this.getHealthCheckBusyMobiles().has(mobile)) {
            return { mobile: masked, result: 'skipped', reason: 'busy_queue_or_setup' };
        }
        const out = await this.runHealthCheck(mobile, { poolSessionOnly: true });
        // Error text can carry the mobile or API credentials (getMe timeout): first line, digits masked.
        const clean = (text: string) => text.split('\n')[0].replace(/\d{7,}/g, '#').slice(0, 160);
        if (!out.performed) return { mobile: masked, result: 'skipped', reason: out.reason };
        if (out.passed) return { mobile: masked, result: 'alive', reason: out.reason };
        if (out.permanent) return { mobile: masked, result: 'dead', reason: clean(out.reason) };
        return { mobile: masked, result: 'skipped', reason: `error: ${clean(out.reason)}` };
    }

    /** One health-check connect, no interval gate. `poolSessionOnly`: no pool session means skip, not users session. */
    protected async runHealthCheck(
        mobile: string,
        opts: { poolSessionOnly?: boolean; backupBudget?: { left: number } } = {},
    ): Promise<{ passed: boolean; performed: boolean; reason: string; permanent?: boolean }> {
        let telegramClient: TelegramManager | null = null;
        // The health check tests the POOL session: the key the live process runs on and the only one whose
        // death retires this doc (retire guard). The users session is a CMS backup; testing it said nothing
        // about the pool (2026-11-30: 55 live accounts retired that way). No pool session: users session, as before.
        let poolSession: string | undefined;
        let skipUnregister = false;
        let lease: CmsLeaseAcquire | null = null;
        // Owed old-main hide (old-main-hide.ts): claimed before the connect, so every run uses an attempt.
        let hideClaim: PrivacyHideState | null = null;
        let hideSettled = false;
        let retired = false;
        try {
            // Stamp every attempt (success or failure) so a never-checked account whose check keeps
            // failing does not stay at the head of the updateInfo selection forever.
            await this.update(mobile, { lastHealthCheckAttemptAt: new Date() });
            const poolDoc = await this.findOne(mobile, false);
            rememberAcct(mobile, this.clientType, (poolDoc as { _id?: unknown } | null)?._id);
            poolSession = typeof poolDoc?.session === 'string' && poolDoc.session.trim() ? poolDoc.session.trim() : undefined;
            if (poolSession) {
                // Never open a second connection on a key a live process holds (AUTH_KEY_DUPLICATED). Busy or
                // unreadable: skip, no connect. A held live lease is itself the passive liveness signal.
                const use = await checkPoolSessionInUse((this.model as unknown as { db?: ParkedGuardDb })?.db, mobile, poolDoc);
                if (use.busy) {
                    skipUnregister = true;
                    this.logger.log(`health-check kind=skip reason=${use.reason}${use.detail ? ` detail=${use.detail}` : ''} pool=${this.clientType} mobile=${maskMobile(mobile)}`);
                    // Busy is not a pass (hotfix 2026-11-30): warmup must not go on to a default, unleased connect.
                    return { passed: false, performed: false, reason: `busy:${use.reason}` };
                }
                // tg-platform must see the key as held while CMS is on it (AUTH_KEY_DUPLICATED is permanent there).
                lease = await this.acquirePoolLease(mobile);
                if (!lease.ok) {
                    skipUnregister = true;
                    this.logger.log(`health-check kind=skip reason=cms_lease_${lease.reason}${lease.detail ? ` detail=${lease.detail}` : ''} pool=${this.clientType} mobile=${maskMobile(mobile)}`);
                    return { passed: false, performed: false, reason: `busy:cms_lease_${lease.reason}` };
                }
                lease.lease?.onLost(() => connectionManager.unregisterClient(mobile));
                if (privacyHideDue(poolDoc, Date.now())) hideClaim = await this.claimOldMainHide(mobile, poolDoc!.privacyHide!);
            } else if (opts.poolSessionOnly) {
                skipUnregister = true;
                return { passed: true, performed: false, reason: 'no_pool_session' };
            }
            telegramClient = await connectionManager.getClient(mobile, {
                autoDisconnect: false,
                handler: false,
                why: 'health',
                ...(poolSession ? { session: poolSession } : {}),
            });

            // Organic activity instead of SetPrivacy
            await performOrganicActivity(telegramClient, 'light');

            const channels = await channelInfo(telegramClient.client, true);
            await this.update(mobile, {
                channels: channels.ids.length,
                lastChecked: new Date(),
                lastConnectedAt: new Date(),
                organicActivityAt: new Date(),
            });
            this.logger.debug(`Health check passed for ${maskMobile(mobile)}`);
            // The claimed old-main hide, on this pool connection under the CMS lease. A permanent error throws into the
            // catch below, which retires the account like any failed check.
            if (hideClaim && telegramClient) {
                await this.runOldMainHide(mobile, hideClaim, telegramClient);
                hideSettled = true;
            }
            // Separate step, never part of the verdict: 365-day session TTL on this pool-key connect (under the
            // CMS lease). applyAuthTtl never throws; a failed TTL or store never fails the check or retires anything.
            if (poolSession && telegramClient && !authTtlFresh(poolDoc)) await this.storeAuthTtl(mobile, await applyAuthTtl(telegramClient, mobile, this.logger));
            // Separate step, never part of the verdict: keep the users backup working (still under the lease).
            if (poolSession && telegramClient?.client) await this.ensureBackupOnPoolClient(mobile, poolSession, telegramClient.client, opts.backupBudget);
            await sleep(5000);
            return { passed: true, performed: true, reason: poolSession ? 'pool_session_ok' : 'users_session_ok' };
        } catch (error) {
            if (error instanceof Error && error.message.startsWith(CLIENT_BUSY_OTHER_SESSION)) {
                // Another CMS flow holds a client on this mobile: not ours to tear down, not a verdict.
                skipUnregister = true;
                this.logger.log(`health-check kind=skip reason=client_busy pool=${this.clientType} mobile=${maskMobile(mobile)}`);
                return { passed: false, performed: false, reason: 'client_busy' };
            }
            const errorDetails = this.handleError(error, 'Health check failed', mobile);
            this.logger.warn(`Health check failed for ${maskMobile(mobile)}: ${errorDetails.message}`);
            // AUTH_KEY_DUPLICATED: a connection collision, not a dead key (hotfix 2026-11-30). No verdict, no retire.
            const permanent = isPermanentError(errorDetails) && !isDuplicateKeyCollision(String(errorDetails.message ?? ''));
            retired = permanent;
            if (permanent) {
                const reason = await this.buildPermanentAccountReason(`Health check failed: ${errorDetails.message}`, telegramClient);
                // Evidence: the session this check connected with. Pool session -> the guard allows the retire.
                await this.deactivateClient(mobile, reason, { permanent: true, ...(poolSession ? { evidence: { failedSession: poolSession } } : {}) });
            }
            await sleep(5000);
            return { passed: false, performed: true, reason: String(errorDetails.message ?? 'unknown'), permanent };
        } finally {
            if (!skipUnregister) await connectionManager.unregisterClient(mobile);
            await this.endPoolLease(lease?.lease, !connectionManager.takeTeardownFailure?.(mobile), mobile);
            // The last claimed attempt died before the hide (connect, organic activity, channel read): it still counts.
            if (hideClaim?.state === 'failed' && !hideSettled && !retired) await this.oldMainHideGaveUp(mobile, hideClaim);
        }
    }

    /**
     * Claim the next old-main hide attempt (old-main-hide.ts) before the connect: attempts + 1 and nextAt moved now, so a
     * run that fails before the hide still uses it and the cap holds. A failed claim write skips the hide this run.
     */
    protected async claimOldMainHide(mobile: string, prev: PrivacyHideState): Promise<PrivacyHideState | null> {
        const claim = privacyHideAfterFailure((Number(prev.attempts) || 1) + 1, 'attempt started, no result', Date.now());
        try {
            await this.update(mobile, { privacyHide: claim });
            return claim;
        } catch (error) {
            this.logger.warn(`old-main-hide kind=claim_failed mobile=${maskMobile(mobile)}: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }
    }

    /**
     * The claimed attempt on the open pool client: GetPrivacy x5, SetPrivacy only for a wrong rule, stop on a flood.
     * Hidden: the state is cleared. Permanent error (banned, frozen, deactivated, revoked key): rethrown, so
     * runHealthCheck retires the account and it never returns to the pool. Anything else: the claimed state with the
     * real error and wait (flood wait honoured), or `failed` and one warning at the cap.
     */
    protected async runOldMainHide(mobile: string, claim: PrivacyHideState, telegramClient: TelegramManager): Promise<void> {
        try {
            await telegramClient.updatePrivacyforDeletedAccount();
        } catch (error) {
            const details = parseError(error, `oldMainHide:${maskMobile(mobile)}`, false);
            if (isPermanentError(details) && !isDuplicateKeyCollision(String(details.message ?? ''))) throw error;
            const seconds = (error as { seconds?: unknown })?.seconds;
            const next = privacyHideAfterFailure(claim.attempts, String(details.message ?? 'unknown'), Date.now(), typeof seconds === 'number' ? seconds : undefined);
            await this.update(mobile, { privacyHide: next });
            this.logger.warn(`old-main-hide kind=${next.state === 'failed' ? 'gave_up' : 'retry_wait'} mobile=${maskMobile(mobile)} attempt=${claim.attempts}/${PRIVACY_HIDE_MAX_ATTEMPTS} reason=${next.lastError}`);
            if (next.state === 'failed') await this.oldMainHideGaveUp(mobile, next);
            return;
        }
        await this.update(mobile, { privacyHide: null });
        this.logger.log(`old-main-hide kind=hidden mobile=${maskMobile(mobile)} attempt=${claim.attempts}`);
    }

    /** One warning when the last attempt is used. */
    protected async oldMainHideGaveUp(mobile: string, state: PrivacyHideState): Promise<void> {
        await this.sendAccountNotice({
            severity: 'warning', title: 'Old main not hidden', summary: `Privacy hide gave up after ${PRIVACY_HIDE_MAX_ATTEMPTS} attempts`,
            fields: [{ label: 'Mobile', value: mobile }], details: state.lastError, detailsTitle: 'Last error',
        }).catch(() => false);
    }

    /** Stores an applyAuthTtl result on the pool doc. Best-effort: a failed write is logged only. */
    protected async storeAuthTtl(mobile: string, fields: AuthTtlFields): Promise<void> {
        try {
            await this.update(mobile, fields);
        } catch (error) {
            this.logger.warn(`[auth-ttl] store failed mobile=${maskMobile(mobile)}: ${parseError(error, 'AuthTtlStore', false).message.split('\n')[0].slice(0, 120)}`);
        }
    }

    /**
     * The pool check passed and the pool client is open: no live backup distinct from the pool key (missing, expired, or
     * absent from the pool's login list) -> log in a fresh one on this client (owner 2026-11-30). Nothing else keeps a
     * pool backup alive: the users maintenance job skips pool mobiles. Never throws, never touches the pool doc.
     */
    protected async ensureBackupOnPoolClient(mobile: string, poolSession: string, poolClient: TelegramClient, budget?: { left: number }): Promise<void> {
        try {
            // budget: the calling reconnect run's M5 cap; unset = no cap (operator single-account check).
            const result = await this.repairExpiredBackup(mobile, poolSession, poolClient, budget ? { budget } : {});
            if (result !== 'repaired' && result !== 'none_needed') this.logger.warn(`users-session kind=backup_retry_needed mobile=${maskMobile(mobile)} reason=${result}`);
        } catch (error) {
            this.logger.warn(`users-session kind=backup_retry_needed mobile=${maskMobile(mobile)} reason=error: ${parseError(error, `backupEnsure:${maskMobile(mobile)}`, false).message.split('\n')[0].slice(0, 120)}`);
        }
    }

    private readonly backupRecreating = new Set<string>();
    protected readonly BACKUP_RECREATE_DELAY_MS = 30_000;

    /**
     * A warmup step (or any default connect) died on the users backup, not the pool key (owner 2026-11-30: the backup
     * is never a dependency): log in a fresh backup on the live pool key now, not at the next pool check days later.
     * Delayed so the failing step disconnects first; one at a time per mobile; repairBackupForMobile skips busy keys.
     */
    scheduleBackupRecreate(mobile: string, failedSession: string | null | undefined, poolSession: string | null | undefined): void {
        const failed = failedSession?.trim();
        const pool = poolSession?.trim();
        if (!failed || !pool || failed === pool || failed === NEW_LOGIN_SESSION || this.backupRecreating.has(mobile)) return;
        this.backupRecreating.add(mobile);
        // createTimeout: onModuleDestroy clears it (codex review 2026-11-30), so no recreation starts after teardown.
        const timer = this.createTimeout(() => {
            this.repairBackupForMobile(mobile)
                .then((r) => this.logger.log(`users-session kind=backup_recreate mobile=${maskMobile(mobile)} result=${r.result}${r.detail ? ` detail=${r.detail}` : ''}`))
                .catch((error) => this.logger.warn(`users-session kind=backup_retry_needed mobile=${maskMobile(mobile)} reason=error: ${error instanceof Error ? error.message : String(error)}`))
                .finally(() => this.backupRecreating.delete(mobile));
        }, this.BACKUP_RECREATE_DELAY_MS);
        (timer as { unref?: () => void }).unref?.();
    }

    /** Leases whose client a cleanup inside createVerifiedSessionClient could not verify closed (codex b2-r4). */
    private readonly unverifiedLeaseTeardowns = new WeakSet<CmsPoolLease>();

    /** Destroy a standalone client. False when the destroy threw: the connection may still be up. */
    protected async destroyVerified(client: { destroy(): Promise<unknown> } | null | undefined): Promise<boolean> {
        if (!client) return true;
        try {
            await client.destroy();
            return true;
        } catch {
            return false;
        }
    }

    /**
     * End a pool-key CMS lease (codex b2-r3): release only after a verified teardown; otherwise abandon it, so the TTL
     * ends it and no other holder connects next to a socket that may still be up.
     */
    protected async endPoolLease(lease: CmsPoolLease | undefined, teardownOk: boolean, mobile: string): Promise<void> {
        if (!lease) return;
        // Codex b2-r4: a cleanup inside createVerifiedSessionClient that failed counts too, and so does a lost lease
        // (its onLost destroy runs on its own and is not awaited here).
        if (teardownOk && !this.unverifiedLeaseTeardowns.has(lease) && !lease.lost) {
            await lease.release();
            return;
        }
        this.logger.warn(`cms-lease kind=teardown_unverified mobile=${maskMobile(mobile)}: lease left to its TTL`);
        lease.abandon();
    }

    /** CMS lease on this mobile's pool key (cms-pool-lease.ts). Held / unreadable: { ok: false }, do not connect. */
    protected acquirePoolLease(mobile: string): Promise<CmsLeaseAcquire> {
        return acquireCmsPoolLease((this.model as unknown as { db?: LeaseDb })?.db, mobile, { logger: this.logger });
    }

    /**
     * Read-only session list on the pool key (pool-authorizations.ts, owner 2026-12-07). Connects like
     * client-operations.createClient (generateTGConfig profile, pool session) but outside the connection manager,
     * whose connect-error path expires the account. No write, no retire.
     */
    async poolAuthorizations(mobile: string): Promise<PoolAuthorizationsResult> {
        const result = await listPoolAuthorizations(mobile, {
            findPoolDoc: (m) => this.findOne(m, false) as Promise<{ mobile?: string | null; session?: string | null; status?: string | null; inUse?: boolean | null } | null>,
            primaryMobiles: () => this.getPrimaryClientMobiles(),
            poolKeyBusy: (m, doc) => checkPoolSessionInUse((this.model as unknown as { db?: ParkedGuardDb })?.db, m, doc),
            acquireLease: (m) => this.acquirePoolLease(m),
            endLease: (lease, teardownOk, m) => this.endPoolLease(lease, teardownOk, m),
            createClient: async (m, poolSession) => {
                const { apiId, apiHash, params } = await generateTGConfig(m);
                // Same identity profile as client-operations.createClient; retries off: one connect, one request.
                const client = new TelegramClient(new StringSession(poolSession), apiId, apiHash, {
                    ...params, connectionRetries: 1, requestRetries: 1, autoReconnect: false, floodSleepThreshold: 0,
                });
                return {
                    connect: () => client.connect(),
                    getAuthorizations: () => client.invoke(new Api.account.GetAuthorizations()) as unknown as Promise<{ authorizations: Array<Record<string, unknown>> }>,
                    destroy: () => client.destroy(),
                };
            },
        });
        this.logger.log(`pool-authorizations ${this.clientType} mobile=${maskMobile(mobile)} ok=${result.ok}${result.ok === true ? ` sessions=${result.sessions.length}` : ` refused=${result.refused ?? '-'} error=${result.error ?? '-'}`}`);
        return result;
    }

    /**
     * Create one client channel on this pool account (client-channel-create.ts, owner 2026-12-07): broadcast channel,
     * username, CMS bot as admin. Same guards and connect as poolAuthorizations: pool doc active, not inUse, not a
     * main, key not busy, CMS lease, pool session with its tg-config profile, retries off. Nothing is posted.
     */
    async createOwnedChannel(mobile: string, spec: OwnerChannelSpec): Promise<OwnerChannelResult> {
        const result = await createChannelOnOwner(mobile, spec, this.ownerChannelDeps());
        this.logger.log(`client-channel kind=create pool=${this.clientType} mobile=${maskMobile(mobile)} ok=${result.ok}${result.ok === true ? ` channel=${result.channelId} username=${result.username}` : ` stage=${result.stage} refused=${result.refused ?? '-'} error=${result.error ?? '-'}${result.channelId ? ` channel=${result.channelId}` : ''}`}`);
        return result;
    }

    /** Auto-delete off on an existing client channel from its owner session (owner 2026-12-07); same guards as create. */
    async clearOwnedChannelTtl(mobile: string, username: string): Promise<OwnerTtlResult> {
        const result = await clearChannelTtlOnOwner(mobile, username, this.ownerChannelDeps());
        this.logger.log(`client-channel kind=clear_ttl mobile=${maskMobile(mobile)} channel=@${username} ${JSON.stringify(result)}`);
        return result;
    }

    async ensureOwnedDiscussion(mobile: string, spec: DiscussionSpec): Promise<DiscussionResult> {
        return ensureDiscussionOnOwner(mobile, spec, this.ownerChannelDeps());
    }

    private ownerChannelDeps(): OwnerChannelDeps {
        return {
            // Owner v4: a dormant users account (not a pool account), so the session comes from its users doc.
            findOwnerDoc: async (m) => {
                const rows = (await this.usersService.findByMobileAnyStatus(m)) ?? [];
                const user = rows.find((u) => typeof u?.session === 'string' && u.session.trim()) ?? rows[0];
                if (!user) return null;
                const db = (this.model as unknown as { db?: { collection(n: string): { findOne(f: object, o?: object): Promise<unknown> } } })?.db;
                const forms = ownerMobileForms(new Set([canonMobile(user.mobile) ?? String(user.mobile)]));
                let inPool = true; // unreadable = treat as a pool account (refuse)
                if (db) {
                    const hits = await Promise.all(['bufferClients', 'promoteClients'].map((n) => db.collection(n).findOne({ mobile: { $in: forms } }, { projection: { _id: 1 } })));
                    inPool = hits.some(Boolean);
                }
                return { mobile: user.mobile, session: user.session, status: (user as { expired?: boolean }).expired === true ? 'expired' : 'active', inPool };
            },
            primaryMobiles: () => this.getPrimaryClientMobiles(),
            poolKeyBusy: (m, doc) => checkPoolSessionInUse((this.model as unknown as { db?: ParkedGuardDb })?.db, m, doc),
            acquireLease: (m) => this.acquirePoolLease(m),
            endLease: (lease, teardownOk, m) => this.endPoolLease(lease, teardownOk, m),
            createClient: async (m, poolSession) => {
                const { apiId, apiHash, params } = await generateTGConfig(m);
                const client = new TelegramClient(new StringSession(poolSession), apiId, apiHash, {
                    ...params, connectionRetries: 1, requestRetries: 1, autoReconnect: false, floodSleepThreshold: 0,
                });
                const channels = new Map<string, Api.InputChannel>();
                const inputChannel = (id: string): Api.InputChannel => {
                    const c = channels.get(id);
                    if (!c) throw new Error(`channel ${id} not created by this client`);
                    return c;
                };
                return {
                    discussion: discussionClient(client),
                    connect: () => client.connect(),
                    checkUsername: async (username) => Boolean(await client.invoke(new Api.channels.CheckUsername({ channel: new Api.InputChannelEmpty(), username }))),
                    createBroadcast: async (title) => {
                        const updates = await client.invoke(new Api.channels.CreateChannel({ title, about: '', broadcast: true })) as unknown as { chats?: unknown[] };
                        const chat = (updates?.chats ?? []).find((c): c is Api.Channel => c instanceof Api.Channel);
                        if (!chat) throw new Error('CreateChannel returned no channel');
                        const id = `-100${chat.id.toString()}`;
                        channels.set(id, new Api.InputChannel({ channelId: chat.id, accessHash: chat.accessHash! }));
                        return { id };
                    },
                    setUsername: (id, username) => client.invoke(new Api.channels.UpdateUsername({ channel: inputChannel(id), username })),
                    clearHistoryTtl: async (ref) => {
                        let channel = channels.get(ref);
                        if (!channel) {
                            const peer = await client.getInputEntity(ref.replace(/^@/, ''));
                            if (!(peer instanceof Api.InputPeerChannel)) throw new Error(`${ref} is not a channel`);
                            channel = new Api.InputChannel({ channelId: peer.channelId, accessHash: peer.accessHash });
                        }
                        const target = channel;
                        const read = async (): Promise<number> => {
                            const full = await client.invoke(new Api.channels.GetFullChannel({ channel: target }));
                            return Number((full.fullChat as Api.ChannelFull).ttlPeriod ?? 0);
                        };
                        const before = await read();
                        if (before !== 0) {
                            await client.invoke(new Api.messages.SetHistoryTTL({
                                peer: new Api.InputPeerChannel({ channelId: target.channelId, accessHash: target.accessHash }),
                                period: 0,
                            }));
                        }
                        return { before, after: await read() };
                    },
                    defaultHistoryTtl: async () => Number((await client.invoke(new Api.messages.GetDefaultHistoryTTL())).period ?? 0),
                    addBotAdmin: async (id, botUsername) => client.invoke(new Api.channels.EditAdmin({
                        channel: inputChannel(id),
                        userId: await client.getInputEntity(botUsername),
                        adminRights: new Api.ChatAdminRights({
                            changeInfo: true, postMessages: true, editMessages: true, deleteMessages: true, banUsers: true,
                            inviteUsers: true, pinMessages: true, addAdmins: true, anonymous: false, manageCall: false, other: false,
                        }),
                        rank: '',
                    })),
                    destroy: () => client.destroy(),
                };
            },
        };
    }

    // ---- Warmup Step Execution ----

    protected async updatePrivacySettings(doc: TDoc, client: Client, failedAttempts: number): Promise<number> {
        const telegramClient = await connectionManager.getClient(doc.mobile, { autoDisconnect: false, handler: false, why: 'warmup' });
        try {
            // Organic preamble
            await performOrganicActivity(telegramClient, 'medium');

            await telegramClient.updatePrivacyforDeletedAccount();
            // Settling step of a new enrolment (not in use, see processClient): set the 365-day session TTL on the
            // same connect. applyAuthTtl never throws; a failed TTL never fails this step.
            const ttlFields = authTtlFresh(doc) ? {} : await applyAuthTtl(telegramClient, doc.mobile, this.logger);
            await this.update(doc.mobile, {
                ...ttlFields,
                privacyUpdatedAt: new Date(),
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: 0,
                lastUpdateFailure: null,
                organicActivityAt: new Date(),
            });
            this.logger.debug(`Updated privacy settings for ${maskMobile(doc.mobile)}`);
            await sleep(ClientHelperUtils.gaussianRandom(40000, 5000, 30000, 50000));
            return 1;
        } catch (error: unknown) {
            const errorDetails = this.handleError(error, 'Error updating privacy', doc.mobile);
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

    protected async deleteProfilePhotos(doc: TDoc, client: Client, failedAttempts: number): Promise<number> {
        const telegramClient = await connectionManager.getClient(doc.mobile, { autoDisconnect: false, handler: false, why: 'warmup' });
        try {
            await performOrganicActivity(telegramClient, 'light');

            const photos = await telegramClient.client.invoke(new Api.photos.GetUserPhotos({ userId: 'me', offset: 0 }));
            if (photos.photos.length > 0) {
                await telegramClient.deleteProfilePhotos();
                this.logger.debug(`Deleted ${photos.photos.length} profile photos for ${maskMobile(doc.mobile)}`);
            } else {
                this.logger.debug(`No profile photos to delete for ${maskMobile(doc.mobile)}`);
            }

            await this.update(doc.mobile, {
                profilePicsDeletedAt: new Date(),
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: 0,
                lastUpdateFailure: null,
                organicActivityAt: new Date(),
            });
            await sleep(ClientHelperUtils.gaussianRandom(40000, 5000, 30000, 50000));
            return 1;
        } catch (error: unknown) {
            const errorDetails = this.handleError(error, 'Error deleting photos', doc.mobile);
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

    private getProfilePicExtension(url: string): string {
        try {
            const parsed = new URL(url);
            const urlExt = path.extname(parsed.pathname);
            return urlExt || '.jpg';
        } catch {
            return '.jpg';
        }
    }

    private async uploadProfilePhotosFromUrls(
        telegramClient: TelegramManager,
        doc: TDoc,
        urls: string[],
    ): Promise<number> {
        let filesUploaded = 0;

        for (let index = 0; index < urls.length; index++) {
            const url = urls[index];
            const tempPath = path.join('/tmp', `persona-pool-${doc.mobile}-${Date.now()}-${index}${this.getProfilePicExtension(url)}`);

            try {
                const buffer = await downloadFileFromUrl(url);
                fs.writeFileSync(tempPath, buffer);
                await telegramClient.updateProfilePic(tempPath);
                filesUploaded++;
                this.logger.debug(`Uploaded profile pic pool URL for ${maskMobile(doc.mobile)}`, {
                    url,
                });
                await sleep(ClientHelperUtils.gaussianRandom(5000, 1000, 3000, 7000));
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                this.logger.warn(`Failed to upload profile pic pool URL for ${maskMobile(doc.mobile)}: ${errorMessage}`, {
                    url,
                });
            } finally {
                if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
            }
        }

        return filesUploaded;
    }

    public async refreshProfilePhotosOnDemand(mobile: string): Promise<{ refreshed: boolean; uploadedCount: number }> {
        const doc = await this.findOne(mobile, false);
        if (!doc) {
            throw new NotFoundException(`${this.clientType} client ${mobile} not found`);
        }
        if (!doc.clientId) {
            throw new NotFoundException(`${this.clientType} client ${mobile} is not linked to a clientId`);
        }

        const client = await this.clientService.findOne(doc.clientId, false);
        if (!client) {
            throw new NotFoundException(`Client ${doc.clientId} not found for ${mobile}`);
        }

        const assignedPhotoUrls = (doc.assignedProfilePics || []).filter((url): url is string => typeof url === 'string' && url.trim().length > 0);
        if (assignedPhotoUrls.length < 2) {
            this.logger.warn(`Skipping on-demand profile photo refresh for ${maskMobile(mobile)}: assigned profile pic URLs are missing or too small`, {
                clientId: doc.clientId,
                assignedPhotoCount: assignedPhotoUrls.length,
            });
            return { refreshed: false, uploadedCount: 0 };
        }

        const uploadedCount = await this.updateProfilePhotos(doc, client, doc.failedUpdateAttempts || 0);
        this.logger.info(`Completed on-demand profile photo refresh for ${maskMobile(mobile)}`, {
            clientId: doc.clientId,
            uploadedCount,
        });
        return { refreshed: uploadedCount > 0, uploadedCount };
    }

    protected async updateProfilePhotos(doc: TDoc, client: Client, failedAttempts: number): Promise<number> {
        const telegramClient = await connectionManager.getClient(doc.mobile, { autoDisconnect: false, handler: false, why: 'warmup' });
        try {
            await performOrganicActivity(telegramClient, 'medium');

            const photos = await telegramClient.client.invoke(new Api.photos.GetUserPhotos({ userId: 'me', offset: 0 }));
            let updateCount = 0;

            if (doc.assignedProfilePics?.length > 0) {
                // ── PERSONA BRANCH: upload assigned photos ──────────────────
                if (photos.photos.length < 2) {
                    const assignedPhotoUrls = doc.assignedProfilePics.filter((url) => typeof url === 'string' && url.trim().length > 0);
                    if (assignedPhotoUrls.length > 1) {
                        this.logger.info(`Using assigned profile pic URLs for ${maskMobile(doc.mobile)}`, { urlCount: assignedPhotoUrls.length });
                        updateCount = await this.uploadProfilePhotosFromUrls(telegramClient, doc, assignedPhotoUrls);
                    }
                    if (updateCount === 0) {
                        // Uploads failed or not enough valid URLs — stamp done anyway to
                        // unblock pipeline.  Account can get photos later via on-demand refresh.
                        this.logger.warn(`Could not upload profile photos for ${maskMobile(doc.mobile)} — marking photo step done to unblock pipeline`);
                    }
                }
                // Already has 2+ photos — no upload needed, mark done
                if (updateCount === 0 && photos.photos.length >= 2) {
                    this.logger.debug(`${maskMobile(doc.mobile)} already has ${photos.photos.length} photos, marking photo step done`);
                }
                // In all persona-branch cases, ensure we stamp profilePicsUpdatedAt
                updateCount = Math.max(updateCount, 1);
            } else {
                // No assigned photos — stamp profilePicsUpdatedAt anyway so the pipeline
                // advances.  Without this the account loops on upload_photo forever.
                this.logger.warn(`No assigned profile pics for ${maskMobile(doc.mobile)} — marking photo step done to unblock pipeline`);
                updateCount = 1;
            }

            await this.update(doc.mobile, {
                ...(updateCount > 0 ? { profilePicsUpdatedAt: new Date() } : {}),
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: 0,
                lastUpdateFailure: null,
                organicActivityAt: new Date(),
            });
            await sleep(ClientHelperUtils.gaussianRandom(50000, 5000, 40000, 60000));
            return updateCount;
        } catch (error: unknown) {
            const errorDetails = this.handleError(error, 'Error updating profile photos', doc.mobile);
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

    private readonly KNOWN_2FA_PASSWORD = 'Ajtdmwajt1@';

    /**
     * Verify that the existing 2FA password on a Telegram account is ours.
     * Uses account.GetPasswordSettings with SRP auth — if the password is wrong, Telegram rejects it.
     */
    private async verifyOurPassword(telegramClient: TelegramManager, mobile: string): Promise<PasswordVerificationStatus> {
        try {
            const passwordInfo = await telegramClient.client.invoke(new Api.account.GetPassword());
            if (!passwordInfo.hasPassword) return 'unknown'; // Should not happen after hasPassword(), so retry later.

            const srp = await computeCheck(passwordInfo, this.KNOWN_2FA_PASSWORD);
            await telegramClient.client.invoke(new Api.account.GetPasswordSettings({ password: srp }));
            // If we get here without throwing, the password is correct
            return 'ours';
        } catch (error: unknown) {
            const msg = this.getErrorText(error).toLowerCase();
            if (isForeign2faError(error)) {
                // Password is wrong — this is a foreign password
                this.logger.warn(`${maskMobile(mobile)}: 2FA password verification failed — foreign password`);
                return 'foreign';
            }
            // Other errors (network, etc.) — don't know, treat as unverifiable
            this.logger.warn(`${maskMobile(mobile)}: 2FA password verification error: ${msg}`);
            return 'unknown';
        }
    }

    protected async set2fa(doc: TDoc, failedAttempts: number): Promise<number> {
        const telegramClient = await connectionManager.getClient(doc.mobile, { autoDisconnect: false, handler: false, why: 'warmup' });
        try {
            await performOrganicActivity(telegramClient, 'full');

            const hasPassword = await telegramClient.hasPassword();
            if (hasPassword) {
                // CRITICAL: Verify the password is OURS before proceeding.
                // If it's a foreign password, session rotation will fail later and the account is lost.
                const verificationStatus = await this.verifyOurPassword(telegramClient, doc.mobile);
                if (verificationStatus === 'ours') {
                    this.logger.debug(`${maskMobile(doc.mobile)} already has our 2FA set`);
                    await this.update(doc.mobile, {
                        lastUpdateAttempt: new Date(),
                        failedUpdateAttempts: 0,
                        lastUpdateFailure: null,
                        organicActivityAt: new Date(),
                        twoFASetAt: new Date(),
                    });
                    await this.updateUser2FAStatus(doc.tgId, doc.mobile);
                    return 1;
                } else if (verificationStatus === 'foreign') {
                    // Foreign password — account is NOT safely controlled by us
                    this.logger.error(`${maskMobile(doc.mobile)} has FOREIGN 2FA password — cannot control this account safely`);
                    await this.dropForeign2fa(doc.mobile, 'warmup_set2fa');
                    return 0;
                }

                throw new Error('2FA password verification was inconclusive; will retry with normal warmup backoff');
            }

            await telegramClient.set2fa();
            await sleep(ClientHelperUtils.gaussianRandom(45000, 7500, 30000, 60000));

            await this.update(doc.mobile, {
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: 0,
                lastUpdateFailure: null,
                organicActivityAt: new Date(),
                twoFASetAt: new Date(),
            });
            await this.updateUser2FAStatus(doc.tgId, doc.mobile);
            this.logger.debug(`Set 2FA for ${maskMobile(doc.mobile)}`);
            return 1;
        } catch (error: unknown) {
            const errorDetails = this.handleError(error, 'Error setting 2FA', doc.mobile);
            const rawReason = (error as { errorMessage?: unknown })?.errorMessage ?? (error instanceof Error ? error.message : undefined) ?? 'unknown';
            const reason = String(rawReason).replace(/\s+/g, '_').slice(0, 80);
            this.logger.warn(`warmup-step kind=set2fa result=failed reason=${reason} mobile=${maskMobile(doc.mobile)} fails=${failedAttempts + 1}`);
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

    /**
     * Safely remove other authorizations.
     * Called AFTER 2FA is set (so account is secured first).
     * Wrapped in organic activity to look like a security-conscious user.
     */
    protected async removeExternalLoginSessions(doc: TDoc, failedAttempts: number): Promise<number> {
        const telegramClient = await connectionManager.getClient(doc.mobile, { autoDisconnect: false, handler: false, why: 'warmup' });
        try {
            await performOrganicActivity(telegramClient, 'medium');

            // removeExternalLoginSessions now includes post-revocation self-check (getMe).
            // If our session was accidentally revoked, it throws.
            await telegramClient.removeExternalLoginSessions();
            await sleep(ClientHelperUtils.gaussianRandom(30000, 5000, 20000, 40000));

            await this.update(doc.mobile, {
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: 0,
                lastUpdateFailure: null,
                organicActivityAt: new Date(),
                otherAuthsRemovedAt: new Date(),
            });
            this.logger.debug(`Removed other auths for ${maskMobile(doc.mobile)} — session verified alive`);
            return 1;
        } catch (error: unknown) {
            const errorDetails = this.handleError(error, 'Error removing other auths', doc.mobile);
            const errorMsg = errorDetails?.message || '';

            await this.update(doc.mobile, {
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: failedAttempts + 1,
                lastUpdateFailure: new Date(),
            });
            // Only a PROVEN permanent Telegram failure (revocation token, matched by boundary in
            // isPermanentError) inactivates. The old code also killed on the string "Session self-check
            // failed", but that wraps ANY getMe() error — including a transient connection teardown
            // (e.g. the shared per-mobile client being unregistered by a concurrent join round) — which
            // must NOT permanently lose a healthy account. A real revocation still carries a permanent
            // token in the message and is caught here; a hiccup just retries next cycle.
            if (isPermanentError(errorDetails)) {
                this.logger.error(`Session permanently lost for ${maskMobile(doc.mobile)} during removeExternalLoginSessions — marking inactive`);
                const reason = await this.buildPermanentAccountReason(errorDetails.message, telegramClient);
                const deactivated = await this.deactivateClient(doc.mobile, reason, { permanent: true });
                this.sendAccountNotice(
                    this.warmupNotice('critical', 'Session lost', doc.mobile, [{ label: 'Cause', value: 'revoked during external login cleanup', code: false }, { label: 'Result', value: deactivated ? 'inactivated' : 'inactivate FAILED', code: false }], undefined, errorMsg?.substring(0, 120))
                );
            }
            return 0;
        } finally {
            await this.safeUnregisterClient(doc.mobile);
        }
    }

    /** Warmup/session notice: heading with the pool type, a Mobile + detail table, optional summary and error details. */
    private warmupNotice(
        severity: NotificationSeverity,
        title: string,
        mobile: string,
        fields: RichNotificationField[],
        summary?: string,
        details?: string,
    ): RichNotificationInput {
        return {
            severity,
            title,
            summary,
            fields: [{ label: 'Mobile', value: mobile }, { label: 'Pool', value: this.clientType, code: false }, ...fields],
            details,
            detailsTitle: 'Error message',
        };
    }

    /**
     * update_name_bio could not resolve a name/lastName/bio to apply (the assignment holds only
     * pics, or the atomic assignment guard did not match). Record it as a step failure so the
     * normal 3-fail skip and 7-day reset rules apply, instead of silently repeating every run.
     * The step is NOT stamped (nameBioUpdatedAt stays unset).
     */
    protected async recordNameBioStepFailure(mobile: string, failedAttempts: number, reason: string): Promise<0> {
        const fails = failedAttempts + 1;
        this.logger.warn(`update_name_bio failed for ${maskMobile(mobile)}: ${reason} (fails=${fails}/${this.MAX_FAILED_ATTEMPTS})`);
        await this.update(mobile, {
            lastUpdateAttempt: new Date(),
            failedUpdateAttempts: fails,
            lastUpdateFailure: new Date(),
            organicActivityAt: new Date(),
        });
        if (fails === this.MAX_FAILED_ATTEMPTS) {
            this.sendAccountNotice(
                this.warmupNotice('warning', 'Warmup failed', mobile, [{ label: 'Step', value: 'update_name_bio', code: false }, { label: 'Fails', value: `${fails}/${this.MAX_FAILED_ATTEMPTS}`, code: false }], undefined, reason)
            );
        }
        return 0;
    }

    /**
     * Account-notification sender for per-mobile events. Inside a maintenance run (a NoticeBatch is
     * active) routine results are collected and sent as ONE table with the run summary; critical
     * events (bans, lost sessions, permanent errors) are never deferred. Outside a run it sends at
     * once, exactly as before.
     */
    protected sendAccountNotice(input: RichNotificationInput): Promise<boolean> {
        const batch = currentNoticeBatch();
        if (batch && input.severity !== 'critical') {
            batch.add(input);
            return Promise.resolve(true);
        }
        return this.botsService.sendMessageByCategory(ChannelCategory.ACCOUNT_NOTIFICATIONS, input);
    }

    /** Events still collected when a run ends without reaching its summary: send them as one message. */
    protected async flushLeftoverNoticeBatch(batch: NoticeBatch, title: string): Promise<void> {
        const table = eventsToTable(batch.drain(), 'Events');
        if (!table) return;
        await sendNoticeBatched(
            (input) => this.botsService.sendMessageByCategory(ChannelCategory.ACCOUNT_NOTIFICATIONS, input),
            { severity: 'warning', title, fields: [{ label: 'Pool', value: this.clientType, code: false }], tables: [table] },
        );
    }

    // ---- Main Warmup Processing (replaces processBufferClient / processPromoteClient) ----

    /**
     * Shared execution path for the dedicated READY-only rotation scheduler.
     * This never calls the generic warmup processor: a stale READY document must
     * not cause privacy/profile/2FA work from a session-rotation job.
     */
    protected async processReadyRotationSweep(
        readyClients: TDoc[],
        clientMap: ReadonlyMap<string, Client>,
        shouldSkip: (doc: TDoc) => boolean = () => false,
    ): Promise<ReadyRotationSweepResult> {
        let attempted = 0;
        let rotated = 0;
        let deferred = 0;
        let skipped = 0;

        for (const readyClient of readyClients) {
            if (attempted >= this.MAX_READY_ROTATIONS_PER_SWEEP) break;
            const client = readyClient.clientId
                ? clientMap.get(readyClient.clientId)
                : undefined;
            if (!client || shouldSkip(readyClient)) {
                skipped += 1;
                continue;
            }

            const result = await this.processReadyRotation(readyClient, client);
            // DB-only validation failures are allowed to fall through to another
            // candidate. Once a candidate is actually completed/recovered or a
            // session rotation is attempted (even if it fails), stop this run.
            if (result.updateSummary === 'ready_rotation_deferred') {
                deferred += 1;
                continue;
            }
            attempted += 1;
            if (result.updateCount > 0) rotated += result.updateCount;
            else deferred += 1;
        }

        return { attempted, rotated, deferred, skipped };
    }

    /** Strict READY-only path; lifecycle metadata is never inferred or repaired here. */
    private async processReadyRotation(doc: TDoc, client: Client): Promise<ProcessClientResult> {
        if (doc.inUse === true || !client) {
            return { updateCount: 0, updateSummary: 'ready_rotation_deferred' };
        }

        const now = Date.now();
        if (doc.warmupPhase !== WarmupPhase.READY) {
            this.logger.warn(
                `READY rotation deferred for ${maskMobile(doc.mobile)}: metadata now resolves to ${doc.warmupPhase || 'unset'}`,
            );
            return { updateCount: 0, updateSummary: 'ready_rotation_deferred' };
        }
        const missingPrerequisites = this.getMissingReadyRotationPrerequisites(doc);
        if (missingPrerequisites.length > 0) {
            this.logger.warn(
                `READY rotation deferred for ${maskMobile(doc.mobile)}: missing prerequisites ${missingPrerequisites.join(', ')}`,
            );
            return { updateCount: 0, updateSummary: 'ready_rotation_deferred' };
        }
        if (ClientHelperUtils.getTimestamp(doc.sessionRotatedAt) > 0) {
            this.logger.warn(`READY rotation deferred for ${maskMobile(doc.mobile)}: sessionRotatedAt is already recorded`);
            return { updateCount: 0, updateSummary: 'ready_rotation_deferred' };
        }
        if (this.isOnCooldown(doc.mobile, doc.lastUpdateAttempt, now)) {
            return { updateCount: 0, updateSummary: 'ready_rotation_deferred' };
        }

        const warmupAction = getWarmupPhaseAction(doc, now, { operationalFloor: this.operationalFloor });
        if (warmupAction.action !== 'rotate_session') {
            this.logger.warn(
                `READY rotation deferred for ${maskMobile(doc.mobile)}: resolved action is ${warmupAction.action}`,
            );
            return { updateCount: 0, updateSummary: 'ready_rotation_deferred' };
        }

        // Record the attempt before connecting to Telegram. A crash or a false
        // return therefore still consumes this run and receives normal cooldown
        // handling rather than cascading to another account.
        await this.update(doc.mobile, { lastUpdateAttempt: new Date(now) });
        const failedAttempts = doc.failedUpdateAttempts || 0;
        try {
            await sleep(ClientHelperUtils.gaussianRandom(20000, 2500, 15000, 25000));
            const rotated = await this.rotateSession(doc.mobile);
            if (rotated === null) {
                // Review M1: parked-busy is a skip, not a failure (lastUpdateAttempt above gives the cooldown).
                return { updateCount: 0, updateSummary: 'ready_rotation_parked_busy' };
            }
            if (rotated) {
                this.sendAccountNotice(
                    this.warmupNotice('success', 'Warmup complete', doc.mobile, [{ label: 'Session', value: 'rotated', code: false }, { label: 'Channels', value: doc.channels || 0, code: false }])
                );
                return { updateCount: 1, updateSummary: 'rotate_session' };
            }

            await this.update(doc.mobile, {
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: failedAttempts + 1,
                lastUpdateFailure: new Date(),
            });
            this.sendAccountNotice(
                this.warmupNotice('warning', 'Warmup failed', doc.mobile, [{ label: 'Step', value: 'rotate_session', code: false }, { label: 'Fails', value: failedAttempts + 1, code: false }])
            );
            return { updateCount: 0, updateSummary: 'ready_rotation_attempt_failed' };
        } catch (error: unknown) {
            const errorDetails = this.handleError(error, `READY rotation error for ${this.clientType} client`, doc.mobile);
            const failCount = failedAttempts + 1;
            await this.update(doc.mobile, {
                lastUpdateAttempt: new Date(),
                failedUpdateAttempts: failCount,
                lastUpdateFailure: new Date(),
            });
            if (isPermanentError(errorDetails)) {
                const reason = await this.buildPermanentAccountReason(errorDetails.message);
                // rotateSession tags the session that failed (pool key or users backup).
                await this.deactivateClient(doc.mobile, reason, { permanent: true, evidence: evidenceFromError(error) });
            }
            this.sendAccountNotice(
                this.warmupNotice('error', 'Warmup error', doc.mobile, [{ label: 'Step', value: 'rotate_session', code: false }, { label: 'Fails', value: `${failCount}/${this.MAX_FAILED_ATTEMPTS}`, code: false }], undefined, errorDetails.message?.substring(0, 120) || 'unknown')
            );
            return { updateCount: 0, updateSummary: 'ready_rotation_attempt_failed' };
        } finally {
            await sleep(ClientHelperUtils.gaussianRandom(20000, 2500, 15000, 25000));
        }
    }

    /**
     * One warm-up step for one account, plus its `acct-event kind=step` line. The step itself is runWarmupStep; this
     * wrapper resolves `now` and the action once and logs after it settles. A Telegram step is marked as running in
     * stepErrorCodes (handleError records the first error code there); a throw clears the entry and propagates.
     */
    async processClient(doc: TDoc, client: Client, plannedWarmupAction?: WarmupAction): Promise<ProcessClientResult> {
        const now = Date.now();
        const warmupAction = plannedWarmupAction || getWarmupPhaseAction(doc, now, { operationalFloor: this.operationalFloor });
        let result: ProcessClientResult;
        let stepCode: string | undefined;
        try {
            result = await this.runWarmupStep(doc, client, warmupAction, now);
        } finally {
            stepCode = this.stepErrorCodes.get(doc.mobile);
            this.stepErrorCodes.delete(doc.mobile);
        }
        if (result.updateSummary === 'advance_to_ready') {
            this.logAcctStep(doc, 'advance_to_ready', WarmupPhase.READY, 'ok', null);
        } else if (stepCode !== undefined) {
            this.logAcctStep(doc, warmupAction.action, warmupAction.phase, ...BaseClientService.stepOutcome(warmupAction.action, result, stepCode));
        }
        return result;
    }

    protected async runWarmupStep(doc: TDoc, client: Client, warmupAction: WarmupAction, now: number): Promise<ProcessClientResult> {
        if (doc.inUse === true) {
            this.logger.debug(`Client ${maskMobile(doc.mobile)} is marked as in use`);
            return { updateCount: 0 };
        }

        if (!client) {
            this.logger.warn(`Client not found for ${this.clientType} client ${maskMobile(doc.mobile)}`);
            return { updateCount: 0 };
        }

        let updateCount = 0;

        // ── Phase 1: DB-only checks & action resolution (no TG connection, no sleep) ──
        // Lifecycle fields are mandatory and are written only by their owning action.
        if (!doc.warmupPhase || !doc.enrolledAt) {
            this.logger.warn(`Skipping ${this.clientType} client ${maskMobile(doc.mobile)}: incomplete lifecycle metadata`);
            return { updateCount: 0, updateSummary: 'incomplete_lifecycle_metadata' };
        }

        const failedAttempts = doc.failedUpdateAttempts || 0;
        const lastFailureTime = ClientHelperUtils.getTimestamp(doc.lastUpdateFailure);

        // Surface long-warming accounts for visibility, but NEVER retire by age — an account is
        // only inactivated on a permanent Telegram failure. Processing continues normally.
        this.logIfLongWarming(doc, now);

        if (failedAttempts > 0 && (lastFailureTime <= 0 || now - lastFailureTime > this.FAILURE_RESET_DAYS * this.ONE_DAY_MS)) {
            this.logger.log(`Resetting failure count for ${maskMobile(doc.mobile)}`);
            const resetFields = { failedUpdateAttempts: 0, lastUpdateFailure: null };
            const resetDoc1 = await this.update(doc.mobile, resetFields);
            // Use fresh Mongoose doc if available (preserves getter properties); fall back to manual merge.
            doc = (resetDoc1?.mobile ? resetDoc1 as TDoc : Object.assign(doc, resetFields));
        } else if (failedAttempts >= this.MAX_FAILED_ATTEMPTS) {
            const retryBackoffMs = this.FAILURE_RETRY_BACKOFF_HOURS * 60 * 60 * 1000;
            if (lastFailureTime > 0 && now - lastFailureTime >= retryBackoffMs) {
                this.logger.log(`Retrying ${maskMobile(doc.mobile)} after ${this.FAILURE_RETRY_BACKOFF_HOURS}h failure backoff`);
                const resetFields2 = { failedUpdateAttempts: 0, lastUpdateFailure: null };
                const resetDoc2 = await this.update(doc.mobile, resetFields2);
                doc = (resetDoc2?.mobile ? resetDoc2 as TDoc : Object.assign(doc, resetFields2));
            } else {
                this.logger.warn(`Skipping ${maskMobile(doc.mobile)} - too many failed attempts (${failedAttempts})`);
                return { updateCount: 0 };
            }
        }

        if (this.isOnCooldown(doc.mobile, doc.lastUpdateAttempt, now)) {
            this.logger.debug(`Client ${maskMobile(doc.mobile)} on cooldown`);
            return { updateCount: 0 };
        }

        this.logger.debug(`Client ${maskMobile(doc.mobile)} warmup: storedPhase=${doc.warmupPhase || 'unset'}, resolvedPhase=${warmupAction.phase}, action=${warmupAction.action}`);

        let readyRecorded = false;
        if (warmupAction.phase !== doc.warmupPhase) {
            await this.update(doc.mobile, { warmupPhase: warmupAction.phase });
            if (warmupAction.phase === WarmupPhase.READY) {
                this.recordRoleEvent({ mobile: doc.mobile, clientId: doc.clientId ?? null, event: 'ready', pool: this.clientType, by: 'cms:warmup', reason: `${doc.warmupPhase} -> ready`, reasonCode: 'warmup' });
                readyRecorded = true;
            }
        }

        // ── Fast-path: actions that need no TG connection — skip all sleeps ──
        if (warmupAction.action === 'wait') {
            await this.update(doc.mobile, { lastUpdateAttempt: new Date() });
            return { updateCount: 0 };
        }

        if (warmupAction.action === 'join_channels') {
            // Delegated: the join queue does the joins (own pacing + daily cap). The run summary
            // counts these as joinDelegated (`warmup-health kind=join_delegated`).
            this.logger.debug(`warmup-health kind=join_delegated_one mobile=${maskMobile(doc.mobile)} phase=${warmupAction.phase} channels=${doc.channels || 0} queued=${this.joinChannelMap.has(doc.mobile)}`);
            return { updateCount: 0 };
        }

        if (warmupAction.action === 'advance_to_ready') {
            await this.update(doc.mobile, { warmupPhase: WarmupPhase.READY });
            this.logger.log(`Client ${maskMobile(doc.mobile)} advanced to READY`);
            if (!readyRecorded && doc.warmupPhase !== WarmupPhase.READY) {
                this.recordRoleEvent({ mobile: doc.mobile, clientId: doc.clientId ?? null, event: 'ready', pool: this.clientType, by: 'cms:warmup', reason: `${doc.warmupPhase} -> ready`, reasonCode: 'warmup' });
            }
            this.sendAccountNotice(
                this.warmupNotice('success', 'Warmup ready', doc.mobile, [{ label: 'Channels', value: doc.channels || 0, code: false }], 'Eligible for rotation')
            );
            return { updateCount: 0, updateSummary: 'advance_to_ready' };
        }

        // ── Phase 2: TG operations — sleep before and after to space out API calls ──
        this.stepErrorCodes.set(doc.mobile, '-'); // acct-event kind=step: a Telegram step runs (processClient logs it)
        try {
            await sleep(ClientHelperUtils.gaussianRandom(20000, 2500, 15000, 25000));

            switch (warmupAction.action) {
                case 'organic_only': {
                    const telegramClient = await connectionManager.getClient(doc.mobile, { autoDisconnect: false, handler: false, why: 'warmup' });
                    try {
                        await performOrganicActivity(telegramClient, warmupAction.organicIntensity);
                        await this.update(doc.mobile, { organicActivityAt: new Date(), lastUpdateAttempt: new Date() });
                    } finally {
                        await this.safeUnregisterClient(doc.mobile);
                    }
                    return { updateCount: 0, updateSummary: 'organic_only' };
                }

                case 'set_privacy':
                    updateCount = await this.updatePrivacySettings(doc, client, failedAttempts);
                    return { updateCount, updateSummary: updateCount > 0 ? 'set_privacy' : null };

                case 'delete_photos':
                    updateCount = await this.deleteProfilePhotos(doc, client, failedAttempts);
                    return { updateCount, updateSummary: updateCount > 0 ? 'delete_photos' : null };

                case 'update_name_bio':
                    updateCount = await this.updateNameAndBio(doc, client, failedAttempts);
                    return { updateCount, updateSummary: updateCount > 0 ? 'update_name_bio' : null };

                case 'update_username':
                    updateCount = await this.updateUsername(doc, client, failedAttempts);
                    return { updateCount, updateSummary: updateCount > 0 ? 'update_username' : null };

                case 'upload_photo':
                    updateCount = await this.updateProfilePhotos(doc, client, failedAttempts);
                    return { updateCount, updateSummary: updateCount > 0 ? 'upload_photo' : null };

                case 'set_2fa':
                    updateCount = await this.set2fa(doc, failedAttempts);
                    if (updateCount === 0) {
                        this.sendAccountNotice(
                            this.warmupNotice('warning', 'Warmup failed', doc.mobile, [{ label: 'Step', value: 'set_2fa', code: false }, { label: 'Fails', value: failedAttempts + 1, code: false }])
                        );
                    }
                    return { updateCount, updateSummary: updateCount > 0 ? 'set_2fa' : null };

                case 'remove_external_login_sessions':
                    this.logger.log(`Starting remove_external_login_sessions for ${maskMobile(doc.mobile)}`, {
                        phase: warmupAction.phase,
                        twoFASetAt: doc.twoFASetAt || null,
                        otherAuthsRemovedAt: doc.otherAuthsRemovedAt || null,
                        failedAttempts,
                    });
                    updateCount = await this.removeExternalLoginSessions(doc, failedAttempts);
                    if (updateCount === 0) {
                        this.sendAccountNotice(
                            this.warmupNotice('warning', 'Warmup failed', doc.mobile, [{ label: 'Step', value: 'remove_external_login_sessions', code: false }, { label: 'Fails', value: failedAttempts + 1, code: false }])
                        );
                    }
                    this.logger.log(`Finished remove_external_login_sessions for ${maskMobile(doc.mobile)}: updateCount=${updateCount}`);
                    return { updateCount, updateSummary: updateCount > 0 ? 'remove_external_login_sessions' : null };

                case 'rotate_session': {
                    const rotated = await this.rotateSession(doc.mobile);
                    if (rotated === null) {
                        // Review M1: parked-busy is a skip, not a failure: cooldown only, no fail count, no notice.
                        await this.update(doc.mobile, { lastUpdateAttempt: new Date() });
                        return { updateCount: 0, updateSummary: 'rotate_session_parked_busy' };
                    }
                    updateCount = rotated ? 1 : 0;
                    if (updateCount > 0) {
                        this.sendAccountNotice(
                            this.warmupNotice('success', 'Warmup complete', doc.mobile, [{ label: 'Session', value: 'rotated', code: false }, { label: 'Channels', value: doc.channels || 0, code: false }])
                        );
                    } else {
                        await this.update(doc.mobile, {
                            lastUpdateAttempt: new Date(),
                            failedUpdateAttempts: (doc.failedUpdateAttempts || 0) + 1,
                            lastUpdateFailure: new Date(),
                        });
                        this.sendAccountNotice(
                            this.warmupNotice('warning', 'Warmup failed', doc.mobile, [{ label: 'Step', value: 'rotate_session', code: false }, { label: 'Fails', value: (doc.failedUpdateAttempts || 0) + 1, code: false }])
                        );
                    }
                    return { updateCount, updateSummary: updateCount > 0 ? 'rotate_session' : null };
                }

                default:
                    await this.update(doc.mobile, { lastUpdateAttempt: new Date() });
                    return { updateCount: 0 };
            }
        } catch (error: unknown) {
            const errorDetails = this.handleError(error, `Error with ${this.clientType} client`, doc.mobile);
            const failCount = (doc.failedUpdateAttempts || 0) + 1;
            try {
                await this.update(doc.mobile, {
                    lastUpdateAttempt: new Date(),
                    failedUpdateAttempts: failCount,
                    lastUpdateFailure: new Date(),
                });
            } catch (updateError) {
                this.logger.warn(`Failed to track update attempt for ${maskMobile(doc.mobile)}:`, updateError);
            }
            if (isPermanentError(errorDetails)) {
                const reason = await this.buildPermanentAccountReason(errorDetails.message);
                // Tagged by rotateSession; other steps run on the users session (connection-manager fallback).
                const deactivated = await this.deactivateClient(doc.mobile, reason, { permanent: true, evidence: evidenceFromError(error) });
                this.sendAccountNotice(
                    this.warmupNotice('critical', 'Warmup fatal', doc.mobile, [{ label: 'Step', value: warmupAction.action, code: false }, { label: 'Result', value: deactivated ? 'inactivated' : 'inactivate FAILED', code: false }], undefined, errorDetails.message?.substring(0, 120))
                );
            } else {
                this.sendAccountNotice(
                    this.warmupNotice('error', 'Warmup error', doc.mobile, [{ label: 'Step', value: warmupAction.action, code: false }, { label: 'Fails', value: `${failCount}/${this.MAX_FAILED_ATTEMPTS}`, code: false }], undefined, errorDetails?.message?.substring(0, 120) || 'unknown')
                );
            }
            return { updateCount: 0 };
        } finally {
            await sleep(ClientHelperUtils.gaussianRandom(20000, 2500, 15000, 25000));
        }
    }

    /** Warm-up steps that make Telegram changes: 0 updates from one of them is a failed step. */
    private static readonly TG_WARMUP_STEPS = new Set<string>([
        'set_privacy', 'delete_photos', 'update_name_bio', 'update_username', 'upload_photo', 'set_2fa',
        'remove_external_login_sessions', 'rotate_session',
    ]);

    /** `code` is the first error code handleError recorded while the step ran, or '-'. */
    private static stepOutcome(action: string, result: ProcessClientResult, code: string): ['ok' | 'noop' | 'failed', string | null] {
        if (result.updateCount > 0) return ['ok', null];
        if (code !== '-') return ['failed', code];
        if (result.updateSummary === 'rotate_session_parked_busy') return ['noop', 'parked_busy'];
        if (!BaseClientService.TG_WARMUP_STEPS.has(action)) return ['noop', null];
        return ['failed', null];
    }

    // ---- Channel Queue Management ----

    async joinChannelQueue() {
        if (this.isJoinChannelProcessing) {
            this.logger.warn('Join channel process is already running');
            return;
        }

        if (this.joinChannelMap.size === 0) {
            this.logger.debug('No channels to join, not starting queue');
            return;
        }

        if (!this.joinChannelIntervalId) {
            this.logger.debug('Starting join channel queue');
            // Use randomized setTimeout chain instead of fixed setInterval
            this.scheduleNextJoinRound();
        }
    }

    /**
     * Schedule the next join processing round with randomized delay.
     * Uses setTimeout chain (not setInterval) to avoid fixed-interval fingerprinting.
     */
    private async scheduleNextJoinRound() {
        if (this.joinChannelMap.size === 0) {
            try {
                this.joinFailureCounts.clear();
                const refilled = await this.refillJoinQueue(this.joinScopeClientId);
                if (refilled === 0) {
                    this.logger.debug('No eligible mobiles for channel joining — stopping until next trigger');
                    this.clearJoinChannelInterval();
                    return;
                }
                this.logger.log(`Refilled join queue with ${refilled} mobiles`);
            } catch (error) {
                this.logger.error('Error refilling join queue', error);
                this.clearJoinChannelInterval();
                return;
            }
        }

        // Randomize: base interval +/- 50% (e.g., 6min -> 3-9min)
        const baseInterval = this.config.joinChannelInterval;
        const jitter = ClientHelperUtils.gaussianRandom(0, baseInterval * 0.25, -baseInterval * 0.5, baseInterval * 0.5);
        const delay = Math.max(60000, baseInterval + jitter); // min 1 minute
        this.joinChannelIntervalId = this.createTimeout(async () => {
            // Null the named handle the moment this timer fires. Otherwise the
            // field keeps pointing at an already-fired timer, and the
            // `if (!this.joinChannelIntervalId)` guards (joinChannelQueue, the
            // leave→join kick) wrongly believe the queue is still running and
            // refuse to restart it — silently stalling channel growth.
            this.joinChannelIntervalId = null;
            await this.processJoinChannelInterval();
        }, delay);
    }

    protected async processJoinChannelInterval() {
        if (this.isJoinChannelProcessing) return;

        if (this.joinChannelMap.size === 0) {
            await this.scheduleNextJoinRound();
            return;
        }

        // Only self-reentrancy matters (isJoinChannelProcessing). No global lock: join may safely
        // overlap warmup/leave — overlapping Telegram work is harmless and the global lock starved warmup.
        this.isJoinChannelProcessing = true;
        try {
            await this.processJoinChannelSequentially();
        } catch (error) {
            this.logger.error('Error in join channel queue', error);
        } finally {
            this.isJoinChannelProcessing = false;
            // A sweep fired during this round: run it now as a real sweep (its own skipExisting
            // and clientId, prepare, prepare lock) instead of waiting 3 h.
            const ranDeferred = this.pendingJoinSweep ? await this.runDeferredJoinSweep('join_round_end') : false;
            // Schedule next round (randomized) instead of fixed interval. A deferred sweep may
            // already have scheduled one.
            if (!ranDeferred || !this.joinChannelIntervalId) await this.scheduleNextJoinRound();
        }
    }

    /** Channel ids this mobile already has a live (unexpired) join request for. */
    protected async getPendingJoinRequestChannelIds(mobile: string): Promise<string[]> {
        if (!this.joinRequestModel) return [];
        try {
            const rows = await this.joinRequestModel
                .find({ mobile }, { channelId: 1, _id: 0 })
                .lean()
                .exec();
            return rows.map((row) => String(row.channelId)).filter(Boolean);
        } catch (error) {
            this.logger.warn(`Failed to read pending join requests for ${maskMobile(mobile)}: ${this.getErrorText(error)}`);
            return [];
        }
    }

    /**
     * Join candidates for one mobile: skips channels with a live join request for this mobile,
     * and orders approval-only channels after instant-join channels. Buffer leaves approval-only
     * channels out (2026-12-04): a request never adds a channel and ends the account's turn.
     */
    protected async fetchJoinCandidates(
        mobile: string,
        currentChannels: number,
        limit: number,
        excludedIds: string[],
    ): Promise<(Channel | ActiveChannel)[]> {
        const capped = Math.min(limit, 25);
        if (capped <= 0) return [];
        const pending = await this.getPendingJoinRequestChannelIds(mobile);
        this.joinPendingSkipped += pending.length;
        const notIds = pending.length ? Array.from(new Set([...excludedIds, ...pending])) : excludedIds;
        // Curated activeChannels pool until 220, then the broader channels collection.
        const selectOpts = { excludeJoinRequestRequired: this.skipsApprovalOnlyChannels() };
        const result: (Channel | ActiveChannel)[] = currentChannels < 220
            ? await this.activeChannelsService.getActiveChannels(capped, 0, notIds, selectOpts)
            : await this.channelsService.getActiveChannels(capped, 0, notIds, selectOpts);
        return this.orderInstantJoinFirst<Channel | ActiveChannel>(result);
    }

    /** Buffer join turns never try approval-only channels (2026-12-04). Promote keeps trying them last. */
    protected skipsApprovalOnlyChannels(): boolean {
        return this.clientType === 'buffer';
    }

    /** Stable reorder: channels flagged joinRequestRequired go after instant-join channels. */
    protected orderInstantJoinFirst<T extends { joinRequestRequired?: boolean }>(channels: T[]): T[] {
        if (!Array.isArray(channels)) return channels;
        const instant = channels.filter((channel) => channel?.joinRequestRequired !== true);
        const approval = channels.filter((channel) => channel?.joinRequestRequired === true);
        return [...instant, ...approval];
    }

    /**
     * Record a join request sent to an approval-only channel (INVITE_REQUEST_SENT): upsert the
     * per-mobile joinRequests entry and flag the channel. Failures are logged, never thrown.
     */
    protected async recordJoinRequest(mobile: string, channel: Channel | ActiveChannel | null): Promise<void> {
        const channelId = channel?.channelId ? String(channel.channelId) : '';
        if (!channelId) return;
        if (this.joinRequestModel) {
            try {
                await this.joinRequestModel.updateOne(
                    { mobile, channelId },
                    {
                        $set: { requestedAt: new Date(), pool: this.clientType, username: channel?.username ?? null },
                        $setOnInsert: { mobile, channelId },
                    },
                    { upsert: true },
                ).exec();
            } catch (error) {
                this.logger.warn(`Failed to record join request ${maskMobile(mobile)} -> ${channelId}: ${this.getErrorText(error)}`);
            }
        }
        for (const service of [this.activeChannelsService, this.channelsService]) {
            try {
                await service?.markJoinRequestRequired?.(channelId);
            } catch (error) {
                this.logger.warn(`Failed to flag approval-only channel ${channelId}: ${this.getErrorText(error)}`);
            }
        }
    }

    /**
     * Channel joining with human-like pacing, one mobile at a time:
     * - Order: fewest joins left to the floor first, supply senders last (orderJoinRound)
     * - Each mobile gets joinsPerMobilePerRound joins before moving to the next
     * - Daily cap of maxChannelJoinsPerDay per mobile
     * - 90-180s between joins (Gaussian)
     * - Organic activity interleaved every 2-3 joins
     */
    protected async processJoinChannelSequentially() {
        this.resetDailyJoinCountersIfNeeded();

        const keys = this.orderJoinRound(Array.from(this.joinChannelMap.keys()));
        this.logger.debug(`Processing join channel queue for ${keys.length} clients (round-robin, ${this.config.joinsPerMobilePerRound}/mobile)`);
        const roundStart = Date.now();
        const processed: string[] = [];
        const round = { joined: 0, requested: 0, failed: 0, capped: 0, budgetStop: false };
        const supplyHealth = await this.readRoundSupplyHealth(keys);

        for (let i = 0; i < keys.length; i++) {
            const mobile = keys[i];
            let currentChannel: Channel | ActiveChannel | null = null;
            let joinCount = 0;

            // Bounded round (owner 2026-11-21): stop at the time budget so a round never overruns
            // the 3-hourly sweep. Unprocessed mobiles stay queued for the next round.
            if (Date.now() - roundStart >= this.JOIN_ROUND_TIME_BUDGET_MS) {
                round.budgetStop = true;
                break;
            }

            // Daily cap check — skip and remove if already at limit
            if (this.isMobileDailyCapped(mobile)) {
                this.logger.debug(`${maskMobile(mobile)} hit daily cap (${this.config.maxChannelJoinsPerDay}), removing from queue`);
                this.removeFromJoinMap(mobile);
                round.capped++;
                continue;
            }
            if (supplyHealth.has(mobile)) {
                this.logSupplySkip(mobile, supplyHealth.get(mobile)!, { stage: 'round' });
                this.removeFromJoinMap(mobile);
                continue;
            }
            processed.push(mobile);
            this.lastJoinServedAt.set(mobile, Date.now());
            const releaseLane = await this.acquireLane();
            let isSupplyTurn = this.supplyMobiles.has(mobile);
            // acct-event kind=join: this turn only (round totals stay in join-sweep kind=round).
            let turnRequested = 0;
            let turnFailed = 0;
            let turnReason: string | null = null;

            try {
                // Queued without a list (select is DB only): connect and build it now.
                if (this.joinChannelMap.get(mobile)?.length === 0) {
                    await this.prepareJoinTurn(mobile);
                    isSupplyTurn = this.supplyMobiles.has(mobile);
                }
                const channels = this.joinChannelMap.get(mobile);
                if (!channels || channels.length === 0) {
                    this.removeFromJoinMap(mobile);
                    continue;
                }

                const roundLimit = Math.min(
                    this.config.joinsPerMobilePerRound,
                    this.config.maxJoinsPerSession,
                    this.config.maxChannelJoinsPerDay - this.getDailyJoinCount(mobile),
                    channels.length,
                );

                while (joinCount < roundLimit) {
                    currentChannel = channels.shift();
                    if (!currentChannel) break;

                    this.joinChannelMap.set(mobile, channels);
                    this.logger.debug(`${maskMobile(mobile)} joining @${currentChannel.username} (${channels.length} remaining)`);

                    if (!this.isJoinableChannelCandidate(currentChannel)) {
                        this.logger.debug(`Skipping unsafe join candidate ${currentChannel.channelId || currentChannel.username || 'unknown'}`);
                        await sleep(5000 + Math.random() * 3000);
                        continue;
                    }

                    // Check if channel is banned
                    let activeChannel: ActiveChannel | null = null;
                    try {
                        activeChannel = await this.activeChannelsService.findOne(currentChannel.channelId);
                    } catch { /* ignore */ }

                    // Approval-only (flagged when the list was built, or since by another account's request):
                    // buffer skips it with no Telegram call. Supply turns keep their own order.
                    if (!isSupplyTurn && this.skipsApprovalOnlyChannels()
                        && (currentChannel.joinRequestRequired === true || activeChannel?.joinRequestRequired === true)) {
                        this.logger.debug(`Skipping approval-only channel ${currentChannel.channelId || currentChannel.username || 'unknown'} for ${maskMobile(mobile)}`);
                        continue;
                    }

                    if (activeChannel && !this.isJoinableChannelCandidate(activeChannel)) {
                        this.logger.debug(`Skipping unsafe active channel ${currentChannel.channelId}`);
                        await sleep(5000 + Math.random() * 3000);
                        continue;
                    }

                    await this.telegramService.tryJoiningChannel(mobile, currentChannel);
                    joinCount++;
                    round.joined++;
                    this.incrementDailyJoinCount(mobile);

                    // clientsJoined counter removed (spec 2026-08-01): it was a monotonic,
                    // never-decremented signal driving the old diversity sort, which is now
                    // pure random spread. No join-selection code reads clientsJoined anymore.

                    // Organic interleaving every 2-3 joins
                    if (joinCount > 0 && joinCount % (2 + Math.floor(Math.random() * 2)) === 0) {
                        try {
                            const client = await connectionManager.getClient(mobile, { autoDisconnect: false, handler: false, why: 'join' });
                            await performOrganicActivity(client, 'light');
                        } catch {
                            // Non-fatal
                        }
                    }

                    // Human-like delay between joins: Gaussian mean=120s, stddev=30s, min=90s, max=180s
                    if (joinCount < roundLimit && channels.length > 0) {
                        const gap = ONBOARDING_PACING.joinSweep.betweenJoins;
                        const delay = ClientHelperUtils.gaussianRandom(gap.mean, gap.sd, gap.min, gap.max);
                        await sleep(delay);
                    }
                }

                // Increment channel count by successful joins (no extra TG API call)
                if (joinCount > 0) {
                    let optimisticCount: number | null = null;
                    try {
                        const inc = await this.model.findOneAndUpdate(
                            { mobile },
                            { $inc: { channels: joinCount } },
                            { returnDocument: 'after', projection: { channels: 1 } },
                        );
                        optimisticCount = typeof inc?.channels === 'number' ? inc.channels : null;
                    } catch (incError) {
                        // Don't swallow silently — a lost count write drifts the growing→maturing
                        // gate (channel count IS the readiness signal) until the next health check.
                        this.logger.warn(`Failed to increment channel count for ${maskMobile(mobile)} (+${joinCount}): ${this.getErrorText(incError)}`);
                    }
                    this.joinCandidateChannels.set(mobile, optimisticCount ?? ((this.joinCandidateChannels.get(mobile) || 0) + joinCount));

                    // Channel count gates growing→maturing. The optimistic $inc counts join
                    // *attempts*, which can drift from reality. Once the optimistic count reaches
                    // the maturing threshold, reconcile with the authoritative Telegram count
                    // (the account is already connected here) so the phase transition isn't
                    // mis-gated by drift. Cheap: only fires near the boundary, not every round.
                    if (optimisticCount !== null && optimisticCount >= MIN_CHANNELS_FOR_MATURING) {
                        try {
                            const channelsInfo = await this.telegramService.getChannelInfo(mobile, true);
                            if (typeof channelsInfo?.ids?.length === 'number' && channelsInfo.ids.length !== optimisticCount) {
                                await this.update(mobile, { channels: channelsInfo.ids.length });
                                this.joinCandidateChannels.set(mobile, channelsInfo.ids.length);
                                this.logger.debug(`Reconciled channel count for ${maskMobile(mobile)}: optimistic=${optimisticCount} → actual=${channelsInfo.ids.length}`);
                            }
                        } catch (reconcileError) {
                            this.logger.debug(`Channel-count reconcile skipped for ${maskMobile(mobile)}: ${this.getErrorText(reconcileError)}`);
                        }
                    }
                }

                // Remove from map if empty or daily-capped; otherwise leave for next round
                if (channels.length === 0 || this.isMobileDailyCapped(mobile)) {
                    this.removeFromJoinMap(mobile);
                }
            } catch (error: unknown) {
                // INVITE_REQUEST_SENT is an expected pending state, not an error: checked before
                // parseError so it is not logged as a "Join Channel Error" (~175/day).
                const inviteRequestSent = hasTelegramErrorCode(error, 'INVITE_REQUEST_SENT');
                const errorDetails = inviteRequestSent ? null : this.handleError(
                    error,
                    `${mobile} ${currentChannel ? `@${currentChannel.username}` : ''} Join Channel Error`,
                    mobile,
                );
                const rawErrorMessage = this.getErrorText(error);

                if (inviteRequestSent) turnRequested++;
                else {
                    turnReason = errorCodeToken(error);
                    if (!isDeadChannelError(error)) turnFailed++;
                }
                if (inviteRequestSent) round.requested++;
                else if (!isDeadChannelError(error)) round.failed++;
                if (inviteRequestSent) {
                    // Pending, NOT a failure: the channel requires admin approval and our join
                    // request was sent. Not re-queued, not a failure, and NOT a joined channel
                    // (no channels++). It does count toward the daily join cap. The request is
                    // recorded in joinRequests so selection skips this channel for this mobile.
                    this.logger.debug(`${maskMobile(mobile)} join request sent (pending approval) for @${currentChannel?.username ?? 'unknown'}`);
                    this.incrementDailyJoinCount(mobile);
                    await this.recordJoinRequest(mobile, currentChannel);
                    // Joins that DID succeed earlier in this round: the post-loop increment is
                    // skipped because tryJoiningChannel threw, so persist them here.
                    if (joinCount > 0) {
                        this.joinCandidateChannels.set(mobile, (this.joinCandidateChannels.get(mobile) || 0) + joinCount);
                        try {
                            await this.model.updateOne({ mobile }, { $inc: { channels: joinCount } });
                        } catch (incError) {
                            this.logger.warn(`Failed to persist ${joinCount} successful joins for ${maskMobile(mobile)} after join request: ${this.getErrorText(incError)}`);
                        }
                    }
                } else if (isDeadChannelError(error)) {
                    // Channel username no longer resolves (renamed/deleted/never existed).
                    // Permanent at the CHANNEL level: do NOT re-queue (it fails forever).
                    // tryJoiningChannel -> removeChannels already deleted it from both
                    // collections, so it won't be re-queued on the next refill either.
                    this.logger.warn(`${maskMobile(mobile)} dead channel @${currentChannel?.username ?? 'unknown'} (${rawErrorMessage}) — dropped from queue`);
                    // Deliberately do NOT unshift currentChannel back into the queue.
                } else if (errorDetails.error === 'FloodWaitError' || isFloodWaitError(error) || hasTelegramErrorCode(error, 'CHANNELS_TOO_MUCH')) {
                    this.logger.warn(`${maskMobile(mobile)} FloodWaitError or too many channels, removing from queue`);
                    this.removeFromJoinMap(mobile);

                    await sleep(ClientHelperUtils.gaussianRandom(12500, 1250, 10000, 15000));
                    try {
                        const channelsInfo = await this.telegramService.getChannelInfo(mobile, true);
                        await this.update(mobile, { channels: channelsInfo.ids.length });
                    } catch (channelError: unknown) {
                        if (hasTelegramErrorCode(channelError, 'CHANNELS_TOO_MUCH')) {
                            await this.update(mobile, { channels: 500 });
                        }
                    }
                } else if (isPermanentError(errorDetails)) {
                    this.removeFromJoinMap(mobile);
                    const reason = await this.buildPermanentAccountReason(errorDetails.message);
                    await this.deactivateClient(mobile, reason, { permanent: true });
                } else {
                    // Transient error — restore the failed channel and track failures.
                    // Persist any joins that DID succeed before the throw: the increment
                    // block after the while loop never runs when tryJoiningChannel throws,
                    // so without this the DB channel count drifts below reality and the
                    // growing→maturing readiness gate is mis-evaluated. (The flood/permanent
                    // branches above instead re-query the authoritative count, so they don't
                    // need this.)
                    if (joinCount > 0) {
                        this.joinCandidateChannels.set(mobile, (this.joinCandidateChannels.get(mobile) || 0) + joinCount);
                        try {
                            await this.model.updateOne({ mobile }, { $inc: { channels: joinCount } });
                        } catch (incError) {
                            this.logger.warn(`Failed to persist ${joinCount} successful joins for ${maskMobile(mobile)} after transient error: ${this.getErrorText(incError)}`);
                        }
                    }
                    const channels = this.joinChannelMap.get(mobile);
                    if (currentChannel && channels) {
                        channels.unshift(currentChannel);
                    }
                    const failures = (this.joinFailureCounts.get(mobile) || 0) + 1;
                    this.joinFailureCounts.set(mobile, failures);
                    if (failures >= this.MAX_JOIN_FAILURES_PER_MOBILE) {
                        this.logger.warn(`${maskMobile(mobile)} hit ${failures} transient join failures, quarantining for this cycle`);
                        this.removeFromJoinMap(mobile);
                    }
                }
            } finally {
                this.logAcctJoin(mobile, joinCount, turnRequested, turnFailed, turnReason, isSupplyTurn);
                await this.safeUnregisterClient(mobile);
                releaseLane();
                if (isSupplyTurn) {
                    const left = this.joinChannelMap.get(mobile)?.length ?? 0;
                    this.logger.log(formatSupplyLine('joined', { pool: this.clientType, mobile, joined: joinCount, left }));
                    if (!this.joinChannelMap.has(mobile)) this.supplyMobiles.delete(mobile);
                }

                if (i < keys.length - 1) {
                    await sleep(this.config.clientProcessingDelay + Math.random() * 5000);
                }
            }
        }

        this.logger.log(
            `join-sweep kind=round pool=${this.clientType} picked=${keys.length} processed=${processed.length} ` +
            `byPhase=${this.formatJoinByPhase(processed)} joined=${round.joined} requested=${round.requested} failed=${round.failed} ` +
            `capped=${round.capped} budgetStop=${round.budgetStop} elapsedMin=${Math.round((Date.now() - roundStart) / 60000)} left=${this.joinChannelMap.size}`,
        );
        this.logSupplySummary('round');
    }

    // ---- Leave Channel Queue ----

    async leaveChannelQueue() {
        if (this.isLeaveChannelProcessing) {
            this.logger.warn('Leave channel process is already running');
            return;
        }

        if (this.leaveChannelMap.size === 0) {
            this.logger.debug('No channels to leave, not starting queue');
            return;
        }

        if (!this.leaveChannelIntervalId) {
            this.logger.debug('Starting leave channel queue');
            this.scheduleNextLeaveRound();
        }
    }

    private scheduleNextLeaveRound() {
        if (this.leaveChannelMap.size === 0) {
            this.clearLeaveChannelInterval();
            return;
        }
        const baseInterval = this.config.leaveChannelInterval;
        const jitter = ClientHelperUtils.gaussianRandom(0, baseInterval * 0.25, -baseInterval * 0.5, baseInterval * 0.5);
        const delay = Math.max(30000, baseInterval + jitter);
        this.leaveChannelIntervalId = this.createTimeout(async () => {
            // Null the named handle the moment this timer fires (see join-round note).
            this.leaveChannelIntervalId = null;
            await this.processLeaveChannelInterval();
        }, delay);
    }

    protected async processLeaveChannelInterval() {
        if (this.isLeaveChannelProcessing) return;

        if (this.leaveChannelMap.size === 0) {
            this.clearLeaveChannelInterval();
            return;
        }

        // Only self-reentrancy matters (isLeaveChannelProcessing). No global lock (see join loop).
        this.isLeaveChannelProcessing = true;
        try {
            await this.processLeaveChannelSequentially();
        } catch (error) {
            this.logger.error('Error in leave channel queue', error);
        } finally {
            this.isLeaveChannelProcessing = false;
            this.scheduleNextLeaveRound();

            // A sweep deferred because of this leave round runs now, not after some later join round.
            if (this.pendingJoinSweep && !this.isJoinChannelProcessing) {
                await this.runDeferredJoinSweep('leave_end');
            }

            // After leave processing, kick the join loop if it's idle — accounts that
            // just left channels may now be eligible for new joins.
            if (!this.joinChannelIntervalId && !this.isJoinChannelProcessing) {
                this.scheduleNextJoinRound();
            }
        }
    }

    protected async processLeaveChannelSequentially() {
        const keys = Array.from(this.leaveChannelMap.keys());
        this.logger.debug(`Processing leave channel queue for ${keys.length} clients`);

        for (let i = 0; i < keys.length; i++) {
            const mobile = keys[i];
            let channelsToProcess: string[] = [];

            try {
                const channels = this.leaveChannelMap.get(mobile);
                if (!channels || channels.length === 0) {
                    this.removeFromLeaveMap(mobile);
                    continue;
                }

                // Daily cap: take at most today's remaining allowance; when it is used up, drop the
                // rest of this mobile's queue (the next prep/refill run re-queues what is still needed).
                const allowance = this.getRemainingDailyLeaves(mobile);
                if (allowance <= 0) {
                    this.logger.debug(`${maskMobile(mobile)} hit daily leave cap (${this.MAX_LEAVES_PER_DAY}), dropping ${channels.length} queued leaves`);
                    this.removeFromLeaveMap(mobile);
                    continue;
                }

                channelsToProcess = channels.splice(0, Math.min(this.config.leaveChannelBatchSize, allowance));
                this.logger.debug(`${maskMobile(mobile)} leaving ${channelsToProcess.length} channels (${channels.length} remaining)`);

                if (channels.length > 0 && allowance > channelsToProcess.length) {
                    this.leaveChannelMap.set(mobile, channels);
                } else {
                    this.removeFromLeaveMap(mobile);
                }

                const client = await connectionManager.getClient(mobile, { autoDisconnect: false, handler: false, why: 'leave' });
                const leaveResult = await client.leaveChannels(channelsToProcess);
                // Count every attempted leave (not just successes) so the cap bounds Telegram actions.
                this.addDailyLeaveCount(mobile, channelsToProcess.length);
                const leftCount = leaveResult?.successCount ?? channelsToProcess.length;
                const skippedCount = leaveResult?.skipCount ?? 0;
                this.logger.debug(`${maskMobile(mobile)} leave result: success=${leftCount}, skipped=${skippedCount}, attempted=${channelsToProcess.length}`);

                // Decrement stored channel count so refill can pick this mobile up again.
                // Floor at 0 with a pipeline update: a plain $inc can drive channels negative
                // when the stored count is stale/low relative to leftCount, and a negative
                // channels value corrupts every downstream readiness/refill computation
                // (channelTarget - channels would over-enqueue joins).
                if (leftCount > 0) {
                    try {
                        await this.model.updateOne({ mobile }, [
                            { $set: { channels: { $max: [0, { $subtract: [{ $ifNull: ['$channels', 0] }, leftCount] }] } } },
                        ], { updatePipeline: true } as any);
                    } catch {
                        // Non-fatal — health check will correct
                    }
                }
                channelsToProcess = []; // Mark as consumed so catch doesn't restore
            } catch (error: unknown) {
                const errorDetails = this.handleError(error, `${mobile} Leave Channel Error`, mobile);
                if (isPermanentError(errorDetails)) {
                    const reason = await this.buildPermanentAccountReason(errorDetails.message);
                    await this.deactivateClient(mobile, reason, { permanent: true });
                    this.removeFromLeaveMap(mobile);
                } else if (channelsToProcess.length > 0) {
                    // Transient failure — restore spliced channels back to the queue
                    const existing = this.leaveChannelMap.get(mobile) || [];
                    existing.unshift(...channelsToProcess);
                    this.safeSetLeaveChannelMap(mobile, existing);
                    this.logger.warn(`${maskMobile(mobile)} transient leave failure, restored ${channelsToProcess.length} channels to queue`);
                }
            } finally {
                await this.safeUnregisterClient(mobile);

                if (i < keys.length - 1 || (this.leaveChannelMap.get(mobile)?.length || 0) > 0) {
                    await sleep((this.config.leaveChannelInterval / 2) + Math.random() * 60000);
                }
            }
        }
    }

    clearJoinChannelInterval() {
        if (this.joinChannelIntervalId) {
            // setTimeout handle (the queue uses a randomized setTimeout chain, not
            // setInterval) — must be cleared with clearTimeout.
            clearTimeout(this.joinChannelIntervalId);
            this.activeTimeouts.delete(this.joinChannelIntervalId);
            this.joinChannelIntervalId = null;
        }
        this.isJoinChannelProcessing = false;
    }

    clearLeaveChannelInterval() {
        if (this.leaveChannelIntervalId) {
            clearTimeout(this.leaveChannelIntervalId);
            this.activeTimeouts.delete(this.leaveChannelIntervalId);
            this.leaveChannelIntervalId = null;
        }
        this.isLeaveChannelProcessing = false;
    }

    // ---- Availability Calculations ----

    protected async getStoredActiveSession(mobile: string): Promise<string | null> {
        const doc = await this.model.findOne({ mobile }, { session: 1 }).lean<{ session?: string }>().exec();
        return doc?.session?.trim() || null;
    }

    protected async resolveActiveSessionForRotation(
        mobile: string,
    ): Promise<{ activeSession: string; activeClient: TelegramClient | null; recoveredFromUsers: boolean } | null> {
        const storedActiveSession = await this.getStoredActiveSession(mobile);
        if (storedActiveSession) {
            return { activeSession: storedActiveSession, activeClient: null, recoveredFromUsers: false };
        }

        this.logger.warn(`Active session missing in ${this.clientType} client doc for ${maskMobile(mobile)}; checking users backup session`);
        const users = await this.usersService.search({ mobile });
        const userSession = users.find((user) => user?.session?.trim())?.session?.trim();
        if (!userSession) {
            return null;
        }

        let recoveredClient: TelegramClient | null;
        try {
            recoveredClient = await this.createVerifiedSessionClient(mobile, userSession);
        } catch (error) {
            throw withFailedSession(error, userSession);
        }
        if (!recoveredClient) {
            this.logger.warn(`Users session for ${maskMobile(mobile)} could not be verified as active`);
            return null;
        }

        try {
            await this.update(mobile, { session: userSession });
            this.logger.warn(`Recovered missing active session in ${this.clientType} client doc for ${maskMobile(mobile)} from users record`);
            return { activeSession: userSession, activeClient: recoveredClient, recoveredFromUsers: true };
        } catch (error) {
            try {
                await recoveredClient.destroy();
            } catch {
                // Best-effort cleanup only.
            }
            throw error;
        }
    }

    protected async createDistinctSessionString(
        mobile: string,
        forbiddenSessions: Array<string | null | undefined>,
        maxAttempts: number = 2,
        path: string = 'new_session',
        source?: TelegramClient | null,
        timeoutMs?: number,
    ): Promise<string | null> {
        const forbidden = new Set(
            forbiddenSessions
                .map((session) => session?.trim())
                .filter((session): session is string => !!session),
        );

        // acct-event kind=backup: one line per call (created, duplicate = every attempt rejected, failed = threw).
        const logBackup = (result: 'created' | 'duplicate' | 'failed', reason: string | null, tries: number) =>
            emitAcctEvent({ kind: 'backup', mobile, result, reason, pool: this.clientType, fields: [['path', path], ['tries', tries]] });
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            let newSession: string | undefined;
            try {
                newSession = (source
                    ? await (timeoutMs !== undefined ? this.createSessionFromClient(mobile, source, timeoutMs) : this.createSessionFromClient(mobile, source))
                    : await this.telegramService.createNewSession(mobile))?.trim();
            } catch (error) {
                logBackup('failed', errorCodeToken(error), attempt + 1);
                // createNewSession logs in with OUR password; PASSWORD_HASH_INVALID means the 2FA is foreign.
                if (isForeign2faError(error)) await this.dropForeign2fa(mobile, path);
                throw error;
            }
            if (newSession && !forbidden.has(newSession)) {
                logBackup('created', null, attempt + 1);
                return newSession;
            }
            this.logger.warn(`Rejected duplicate/empty rotated session for ${maskMobile(mobile)} on attempt ${attempt + 1}`);
        }

        logBackup('duplicate', null, maxAttempts);
        return null;
    }

    /**
     * New login for `mobile`, reading the code with an already connected client (rotation: the live pool client, so a
     * dead users backup is replaced without connecting it again).
     */
    protected async createSessionFromClient(mobile: string, client: TelegramClient, timeoutMs?: number): Promise<string> {
        return createNewSessionFromContext({ client, phoneNumber: mobile, logger: new TelegramLogger('RotateSession') }, timeoutMs !== undefined ? { timeoutMs } : {});
    }

    public async getOrEnsureDistinctUsersBackupSession(
        mobile: string,
        activeSession: string | null | undefined,
    ): Promise<User | null> {
        const active = activeSession?.trim();
        if (!active) return null;

        // Include expired docs: search() would hide an expired-but-present user, causing us to
        // wrongly enter the "orphan" backfill path and try to recreate a user that already exists.
        const users = await this.usersService.findByMobileAnyStatus(mobile);
        // A live row is the backup; findByMobileAnyStatus orders by updatedAt only.
        const user = (users.find((u) => u?.expired !== true) ?? users[0]) as User | undefined;
        if (user && user.expired === true) {
            // An expired row holds no backup (its key was retired). Never hand it out as one (2026-11-30): the swap
            // would cut over with no recovery path. Rotation / heal log in a fresh key on the pool client and revive it.
            this.logger.warn(`users-session kind=backup_expired mobile=${maskMobile(mobile)}: every users row expired; no backup until heal or rotation makes a fresh one`);
            return null;
        }
        const currentBackup = user?.session?.trim();
        // Same auth key, not string equality (a re-serialised pool key is still the pool key).
        if (currentBackup && !sameSessionKey(currentBackup, active)) {
            return user;
        }
        // A new backup is needed: the users row holds the pool key (or none), or there is no users row (orphan pool
        // record). Owner rule (MEDIUM-4, 2026-11-30): never copy the pool key into users.session, and every connect on
        // the pool key goes under the CMS lease. Log a FRESH key in on the pool client, then write only that key.
        // Parked-busy / lease held / pool key not live: nothing is created or connected (fail closed; retried later).
        const parked = await this.parkedSessionVerdict(mobile);
        if (parked.busy) {
            this.logger.warn(`users-session kind=backup_skipped mobile=${maskMobile(mobile)}: ${describeParkedVerdict(parked)}`);
            return null;
        }
        const lease = await this.acquirePoolLease(mobile);
        if (!lease.ok) {
            this.logger.warn(`users-session kind=backup_skipped mobile=${maskMobile(mobile)}: cms lease ${lease.reason}${lease.detail ? ` ${lease.detail}` : ''}`);
            return null;
        }
        let poolClient: TelegramClient | null = null;
        try {
            poolClient = await this.createVerifiedSessionClient(mobile, active, { lease: lease.lease });
            if (!poolClient) return null;
            const distinctBackup = await this.createDistinctSessionString(mobile, [active, currentBackup], 2, 'backup_session', poolClient);
            if (!distinctBackup) return null;
            if (!user) {
                // Self-heal the orphan from the pool doc's identity, seeded with the FRESH key (never the pool key).
                const poolDoc = await this.model.findOne({ mobile }).lean<{ tgId?: string | number | null }>().exec();
                const healed = await this.usersService.backfillFromPool({
                    mobile,
                    tgId: poolDoc?.tgId != null ? String(poolDoc.tgId) : null,
                    session: distinctBackup,
                });
                if (!healed) {
                    throw new NotFoundException(`User not found for ${mobile} (orphaned pool record; backfill not possible — missing tgId)`);
                }
                // backfillFromPool returns an existing row untouched when another writer inserted one meanwhile (codex
                // review): report only a key that is actually stored.
                if (sameSessionKey(healed.session, distinctBackup)) {
                    this.logger.warn(`Self-healed orphaned pool record: recreated missing user for ${maskMobile(mobile)} with a fresh backup`);
                    return { ...healed, session: distinctBackup };
                }
                if (healed.expired === true || !(await this.usersService.replaceSessionOfRow(mobile, healed.session, distinctBackup, healed.tgId))) {
                    return null;
                }
                return { ...healed, session: distinctBackup };
            }
            // Name the row this method read (by its current session), never "the first doc of the tgId".
            if (!(await this.usersService.replaceSessionOfRow(mobile, user.session, distinctBackup, user.tgId))) {
                return null;
            }
            return { ...user, session: distinctBackup };
        } finally {
            await this.endPoolLease(lease.lease, await this.destroyVerified(poolClient), mobile);
        }
    }

    public async ensureDistinctUsersBackupSession(mobile: string, activeSession: string | null | undefined): Promise<boolean> {
        const user = await this.getOrEnsureDistinctUsersBackupSession(mobile, activeSession);
        return !!user?.session?.trim();
    }

    /**
     * Cascade after a permanent retirement: the reason and evidence that retired the pool doc. A session-scoped reason
     * then expires only the users docs holding the failed key; a live backup stays (retire guard, expireAccount).
     */
    protected async expireUserByMobile(mobile: string, reason: string, evidence?: RetireEvidence): Promise<void> {
        try {
            // Delegate to the single source of truth: marks the user doc expired
            // AND cascades to deactivate any matching buffer / promote pool
            // records (idempotent — re-deactivating the already-inactive current
            // pool is a no-op).
            if (evidence) await this.usersService.expireAccount(mobile, reason, undefined, evidence);
            else await this.usersService.expireAccount(mobile, reason);
        } catch (error) {
            // Non-fatal: client doc deactivation is the primary retirement action,
            // but a failure to mark the user expired leaves the account selectable
            // again, so surface it rather than swallowing silently.
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.logger.warn(`expireUserByMobile: failed to expire user for ${maskMobile(mobile)}: ${errorMessage}`);
        }
    }

    protected normalizeDateString(dateValue?: string | Date | null): string | null {
        if (!dateValue) return null;
        if (typeof dateValue === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
            return dateValue;
        }
        const timestamp = ClientHelperUtils.getTimestamp(dateValue);
        return timestamp > 0 ? ClientHelperUtils.toDateString(timestamp) : null;
    }

    protected maxDateString(...dateStrings: Array<string | null | undefined>): string | null {
        const validDates = dateStrings.filter((value): value is string => !!value);
        if (!validDates.length) return null;
        return validDates.reduce((max, current) => (current > max ? current : max));
    }

    protected getProjectedReadyDateString(doc: Partial<BaseClientDocument>): string | null {
        const phase = doc.warmupPhase;
        if (!phase) return null;
        if (!isAccountWarmingUp(phase)) return null;

        const enrolledTimestamp = ClientHelperUtils.getTimestamp(doc.enrolledAt) || ClientHelperUtils.getTimestamp(doc.createdAt);
        if (enrolledTimestamp <= 0) return null;

        const jitter = Math.max(0, doc.warmupJitter || 0);
        const readyTimestamp = enrolledTimestamp + (WARMUP_PHASE_THRESHOLDS.ready + jitter) * this.ONE_DAY_MS;
        return ClientHelperUtils.toDateString(readyTimestamp);
    }

    protected getOperationalAvailabilityDateString(doc: Partial<BaseClientDocument>, now: number): string | null {
        const availableDate = this.normalizeDateString(doc.availableDate);
        const phase = doc.warmupPhase;
        if (!phase) return null;
        if (isAccountReady(phase)) {
            return availableDate || ClientHelperUtils.toDateString(now);
        }

        if (phase === WarmupPhase.READY) {
            return availableDate || ClientHelperUtils.toDateString(now);
        }

        if (!isAccountWarmingUp(phase)) return null;

        // Pass the original Mongoose doc directly — spreading loses getter-based schema properties
        // (enrolledAt, createdAt, warmupJitter become undefined on plain objects).
        const projectedReadyDate = this.getProjectedReadyDateString(doc);
        if (!projectedReadyDate) return null;

        return this.maxDateString(projectedReadyDate, availableDate);
    }

    protected getReplenishmentWindows(): Array<{ name: string; days: number; minRequired: number }> {
        return [
            {
                name: 'threeWeeks',
                days: WARMUP_PHASE_THRESHOLDS.ready,
                minRequired: Math.max(1, Math.ceil(this.config.minTotalClients * 0.6)),
            },
            {
                name: 'oneMonth',
                days: 30,
                minRequired: this.config.minTotalClients,
            },
        ];
    }

    protected async calculateAvailabilityBasedNeedsForCurrentState(clientId: string): Promise<AvailabilityNeeds> {
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const windows = this.AVAILABILITY_WINDOWS.map(window => ({
            ...window,
            targetDate: ClientHelperUtils.toDateString(today.getTime() + window.days * this.ONE_DAY_MS),
        }));
        const replenishmentWindows = this.getReplenishmentWindows().map(window => ({
            ...window,
            targetDate: ClientHelperUtils.toDateString(today.getTime() + window.days * this.ONE_DAY_MS),
        }));
        const activeDocs = await this.model.find(
            { clientId, status: 'active' },
            {
                mobile: 1,
                availableDate: 1,
                warmupPhase: 1,
                warmupJitter: 1,
                enrolledAt: 1,
                createdAt: 1,
                lastUsed: 1,
                sessionRotatedAt: 1,
                profilePicsUpdatedAt: 1,
                usernameUpdatedAt: 1,
                nameBioUpdatedAt: 1,
                profilePicsDeletedAt: 1,
                otherAuthsRemovedAt: 1,
                twoFASetAt: 1,
                privacyUpdatedAt: 1,
                channels: 1,
                // Spam fields live on bufferClients only; promoteClients never carries them (promote spam is in accountHealth).
                ...(this.clientType === 'buffer' ? { spamStatus: 1, limitedUntil: 1, spamCheckedAt: 1 } : {}),
            },
        ).exec();

        const readyOperationalDates: string[] = [];
        const pipelineOperationalDates: string[] = [];
        const operationalChannelThreshold = this.config.operationalChannelThreshold ?? MIN_CHANNELS_FOR_MATURING;

        const supplyAdjustments: Array<{ mobile?: string; from: string; to: string | null }> = [];
        // Reader R10 of the account split (S2) is the spam projection above; its only consumer is R4
        // (adjustSupplyDateForPoolState). null = no accountHealth read (base / promote, or R4 off): no extra await.
        const pendingHealth = this.supplyHealthViews(activeDocs);
        const supplyHealth = pendingHealth ? await pendingHealth : null;
        const healthByDoc = supplyHealth ? new Map<unknown, AccountHealthView>(activeDocs.map((doc, i) => [doc, supplyHealth[i]])) : null;
        for (const doc of activeDocs) {
            const baseDate = this.getOperationalAvailabilityDateString(doc, today.getTime());
            const operationalDate = healthByDoc
                ? this.adjustSupplyDateForPoolState(doc, baseDate, Date.now(), healthByDoc.get(doc))
                : this.adjustSupplyDateForPoolState(doc, baseDate, Date.now());
            if (baseDate && operationalDate !== baseDate) {
                supplyAdjustments.push({ mobile: (doc as { mobile?: string }).mobile, from: baseDate, to: operationalDate });
            }
            if (!operationalDate) continue;

            const phase = doc.warmupPhase;
            if (!phase) continue;

            // A terminal account is supply only when the consuming runtime can actually use it.
            // Buffer swaps and promotion selection intentionally have different channel floors;
            // use the owning pool's explicit contract instead of treating every terminal record
            // as capacity.
            const meetsOperationalChannelThreshold = (doc.channels || 0) >= operationalChannelThreshold;
            const isTerminal = isAccountReady(phase);
            if (isTerminal && !meetsOperationalChannelThreshold) {
                // Capacity-recovery joins are not scheduled availability. Do not
                // credit an underfilled terminal account until it reaches the
                // role's operational floor and is genuinely selectable.
                continue;
            }
            if (isTerminal) {
                readyOperationalDates.push(operationalDate);
            } else {
                pipelineOperationalDates.push(operationalDate);
            }
        }

        if (supplyAdjustments.length) {
            // Report-friendly: which accounts the pool's state (buffer: spam limits) removed from or
            // pushed out of supply this run. grep "Supply adjusted for pool state".
            this.logger.info(`[${clientId}] Supply adjusted for pool state`, {
                excluded: supplyAdjustments.filter((a) => a.to === null).length,
                deferred: supplyAdjustments.filter((a) => a.to !== null).length,
                accounts: supplyAdjustments,
            });
        }
        const readyActive = readyOperationalDates.length;
        const warmingPipeline = pipelineOperationalDates.length;
        const totalActive = readyActive + warmingPipeline;

        const windowNeeds = [];
        const projectedWindowCounts = [];
        const replenishmentWindowNeeds = [];
        let maxEnrollableWindowNeeded = 0;
        let mostUrgentEnrollableWindow = '';
        let mostUrgentPriority = 999;
        let hasShortWindowDeficit = false;

        for (const window of windows) {
            const readyAvailableCount = readyOperationalDates.filter((date) => date <= window.targetDate).length;
            const projectedAvailableCount = pipelineOperationalDates.filter((date) => date <= window.targetDate).length;
            const availableCount = readyAvailableCount + projectedAvailableCount;
            const needed = Math.max(0, window.minRequired - availableCount);
            windowNeeds.push({
                window: window.name,
                available: availableCount,
                needed,
                targetDate: window.targetDate,
                minRequired: window.minRequired,
            });
            projectedWindowCounts.push({
                window: window.name,
                available: availableCount,
                targetDate: window.targetDate,
            });
            if (needed > 0) {
                hasShortWindowDeficit = true;
            }
        }

        for (const window of replenishmentWindows) {
            const availableCount =
                readyOperationalDates.filter((date) => date <= window.targetDate).length +
                pipelineOperationalDates.filter((date) => date <= window.targetDate).length;
            const needed = Math.max(0, window.minRequired - availableCount);
            replenishmentWindowNeeds.push({
                window: window.name,
                available: availableCount,
                needed,
                targetDate: window.targetDate,
                minRequired: window.minRequired,
            });

            if (needed > maxEnrollableWindowNeeded) {
                maxEnrollableWindowNeeded = needed;
                mostUrgentEnrollableWindow = window.name;
                mostUrgentPriority = window.days;
            } else if (needed > 0 && window.days < mostUrgentPriority) {
                mostUrgentEnrollableWindow = window.name;
                mostUrgentPriority = window.days;
            }
        }

        const oneMonthWindow = replenishmentWindowNeeds.find((window) => window.window === 'oneMonth');
        const totalNeededForCount = oneMonthWindow?.needed || 0;
        // Enrollment takes the full warmup period. A deficit in a shorter window is reported,
        // but cannot be repaired by a newly-enrolled account; treating it as immediate demand
        // would over-enroll every maintenance run until the per-client cap is reached.
        const totalNeeded = maxEnrollableWindowNeeded;

        let priority = 100;
        if (maxEnrollableWindowNeeded > 0) {
            priority = mostUrgentPriority;
        }

        let calculationReason = '';
        if (maxEnrollableWindowNeeded > 0 && totalNeededForCount > 0) {
            calculationReason = `Window '${mostUrgentEnrollableWindow}' needs ${maxEnrollableWindowNeeded}, total pipeline count needs ${totalNeededForCount}`;
        } else if (maxEnrollableWindowNeeded > 0) {
            const windowConfig = replenishmentWindowNeeds.find(w => w.window === mostUrgentEnrollableWindow);
            calculationReason = `Window '${mostUrgentEnrollableWindow}' needs ${maxEnrollableWindowNeeded} to meet minimum of ${windowConfig?.minRequired || 'unknown'}`;
        } else if (totalNeededForCount > 0) {
            calculationReason = `One-month pipeline needs ${totalNeededForCount} to reach minimum of ${this.config.minTotalClients} (ready=${readyActive}, warming=${warmingPipeline})`;
        } else if (hasShortWindowDeficit) {
            calculationReason = `Short-term windows are below target, but the warmup pipeline is sufficient for the 3-4 week horizon (ready=${readyActive}, warming=${warmingPipeline})`;
        } else {
            calculationReason = `Short-term and replenishment horizons satisfied (ready=${readyActive}, warming=${warmingPipeline})`;
        }

        return {
            totalNeeded,
            windowNeeds,
            totalActive,
            totalNeededForCount,
            calculationReason,
            priority,
            readyActive,
            warmingPipeline,
            replenishmentWindowNeeds,
            projectedWindowCounts,
        };
    }

    protected async calculateAvailabilityBasedNeeds(clientId: string): Promise<AvailabilityNeeds> {
        return this.calculateAvailabilityBasedNeedsForCurrentState(clientId);
    }

    // ---- Stats / Query Helpers ----

    async getClientsByStatus(status: ClientStatusType): Promise<TDoc[]> {
        return this.model.find({ status }).exec();
    }

    async getClientsWithMessages(): Promise<Array<{ mobile: string; status: ClientStatusType; message?: string; clientId?: string; lastUsed?: Date }>> {
        const docs = await this.model
            .find({}, { mobile: 1, status: 1, message: 1, clientId: 1, lastUsed: 1 })
            .lean()
            .exec();
        return docs.map((doc) => ({
            mobile: doc.mobile,
            status: doc.status,
            message: doc.message,
            clientId: doc.clientId,
            lastUsed: doc.lastUsed,
        }));
    }

    /** Hook for pools that must exclude more accounts from live assignment (e.g. spam-limited buffers). */
    /**
     * Supply-planning view of an account's availability date. Default: unchanged. A pool whose
     * live selection excludes some accounts (buffer: spam-limited) overrides this so replenishment
     * counts exactly what selection can use — null drops the account from supply.
     */
    protected adjustSupplyDateForPoolState(_doc: unknown, date: string | null, _now: number, _health?: AccountHealthView): string | null {
        return date;
    }

    /**
     * Reader R4 hook (account split S2): accountHealth views for the supply docs (same order), or null = no read.
     * Default null (promote decides nothing on spam fields); the buffer pool returns null while R4 is off.
     */
    protected supplyHealthViews(_docs: unknown[]): Promise<AccountHealthView[]> | null {
        return null;
    }

    protected getExtraAvailabilityFilter(): Record<string, unknown> {
        return {};
    }

    async getLeastRecentlyUsedClients(clientId: string, limit: number = 1): Promise<TDoc[]> {
        // Inclusive upper bound: '￿' sorts after any same-day ISO datetime, so a
        // legacy stored value like '2026-06-12T18:30:00Z' still matches today.
        const todayInclusive = ClientHelperUtils.getTodayDateString() + '￿';

        return this.model
            .find({
                clientId,
                status: 'active',
                inUse: { $ne: true },
                warmupPhase: WarmupPhase.SESSION_ROTATED,
                $or: [
                    { availableDate: { $lte: todayInclusive } },
                    { availableDate: { $exists: false } },
                    { availableDate: null },
                ],
                ...this.getExtraAvailabilityFilter(),
            })
            .sort({ lastUsed: 1, _id: 1 })
            .limit(limit)
            .exec();
    }

    async getNextAvailableClient(clientId: string): Promise<TDoc | null> {
        const clients = await this.getLeastRecentlyUsedClients(clientId, 1);
        return clients.length > 0 ? clients[0] : null;
    }

    async getUnusedClients(hoursAgo: number = 24, clientId?: string): Promise<TDoc[]> {
        const cutoffDate = new Date(Date.now() - hoursAgo * 60 * 60 * 1000);
        // Inclusive upper bound: '￿' sorts after any same-day ISO datetime (see note
        // in getLeastRecentlyUsedClients) so legacy datetime values still match.
        const todayInclusive = ClientHelperUtils.getTodayDateString() + '￿';
        const filter: MongoQuery = {
            status: 'active',
            inUse: { $ne: true },
            warmupPhase: WarmupPhase.SESSION_ROTATED,
            $and: [
                {
                    $or: [
                        { availableDate: { $lte: todayInclusive } },
                        { availableDate: { $exists: false } },
                        { availableDate: null },
                    ],
                },
                {
                    $or: [
                        { lastUsed: { $lt: cutoffDate } },
                        { lastUsed: { $exists: false } },
                        { lastUsed: null },
                    ],
                },
            ],
        };
        if (clientId) filter.clientId = clientId;
        return this.model.find(filter).exec();
    }

    async getUsageStatistics(clientId?: string): Promise<{
        totalClients: number;
        neverUsed: number;
        usedInLast24Hours: number;
        usedInLastWeek: number;
        averageUsageGap: number;
    }> {
        const filter: MongoQuery = { status: 'active' };
        if (clientId) filter.clientId = clientId;

        const now = new Date();
        const last24Hours = new Date(now.getTime() - this.ONE_DAY_MS);
        const lastWeek = new Date(now.getTime() - 7 * this.ONE_DAY_MS);

        const [totalClients, neverUsed, usedInLast24Hours, usedInLastWeek, allClients] = await Promise.all([
            this.model.countDocuments(filter),
            this.model.countDocuments({ ...filter, $or: [{ lastUsed: { $exists: false } }, { lastUsed: null }] }),
            this.model.countDocuments({ ...filter, lastUsed: { $gte: last24Hours } }),
            this.model.countDocuments({ ...filter, lastUsed: { $gte: lastWeek } }),
            this.model.find(filter, { lastUsed: 1, createdAt: 1 }).exec(),
        ]);

        let totalGap = 0;
        let gapCount = 0;
        for (const client of allClients) {
            if (client.lastUsed) {
                totalGap += now.getTime() - new Date(client.lastUsed).getTime();
                gapCount++;
            }
        }

        return {
            totalClients,
            neverUsed,
            usedInLast24Hours,
            usedInLastWeek,
            averageUsageGap: gapCount > 0 ? totalGap / gapCount / (60 * 60 * 1000) : 0,
        };
    }

    async markAsUsed(mobile: string, message?: string): Promise<TDoc> {
        const updateData: BaseClientUpdate = { lastUsed: new Date() };
        if (message) updateData.message = message;
        return this.update(mobile, updateData);
    }

    // ---- Session Rotation ----

    protected normalizeMobileNumber(value?: string | null): string {
        return (value || '').replace(/[^\d]/g, '');
    }

    protected async createVerifiedSessionClient(
        mobile: string,
        session: string,
        opts: { lease?: CmsPoolLease } = {},
    ): Promise<TelegramClient | null> {
        const trimmedSession = session?.trim();
        if (!trimmedSession) return null;

        let client: TelegramClient | null = null;
        // Codex b2-r4: a cleanup destroy that fails here must reach the caller's endPoolLease (abandon, not release).
        const cleanup = async (c: TelegramClient) => {
            if (!(await this.destroyVerified(c)) && opts.lease) this.unverifiedLeaseTeardowns.add(opts.lease);
        };
        try {
            const { apiId, apiHash, params } = await generateTGConfig(mobile);
            client = new TelegramClient(new StringSession(trimmedSession), apiId, apiHash, params);
            if (opts.lease) {
                // Codex review 2026-11-30: a lease lost while connect()/getMe() is in flight must still tear this
                // connection down, so the handler is registered before connecting, not after.
                const created = client;
                opts.lease.onLost(() => cleanup(created));
                if (opts.lease.lost) throw new Error('cms lease lost before connect');
            }
            await client.connect();
            const me = await client.getMe() as Api.User | null;
            if (opts.lease?.lost) {
                this.logger.warn(`Session liveness check for ${maskMobile(mobile)} stopped: cms lease lost during connect`);
                await cleanup(client);
                return null;
            }
            const sessionPhone = this.normalizeMobileNumber(me?.phone || '');
            const expectedMobile = this.normalizeMobileNumber(mobile);
            if (!sessionPhone || sessionPhone !== expectedMobile) {
                this.logger.warn(`Session mobile mismatch for ${maskMobile(mobile)}: got ${maskMobile(sessionPhone) || 'unknown'}`);
                await cleanup(client);
                return null;
            }
            return client;
        } catch (error) {
            const errorDetails = parseError(error, `verifySessionLive: ${mobile}`);
            this.logger.warn(`Session liveness check failed for ${maskMobile(mobile)}: ${errorDetails.message}`);
            if (client) await cleanup(client);
            // Re-throw permanent errors so callers can mark the account inactive
            if (isPermanentError(errorDetails)) {
                throw error;
            }
            return null;
        }
    }

    /**
     * Verify a stored session can still authenticate and belongs to the expected mobile.
     */
    protected async verifySessionLive(mobile: string, session: string): Promise<boolean> {
        const client = await this.createVerifiedSessionClient(mobile, session);
        if (!client) return false;
        try {
            return true;
        } finally {
            if (client) {
                try {
                    await client.destroy();
                } catch {
                    // Best-effort cleanup only.
                }
            }
        }
    }

    /**
     * Best-effort authorization inspection for the active session that remains on the client doc.
     */
    protected async verifySessionAuthorizations(mobile: string, session: string, existingClient?: TelegramClient): Promise<void> {
        const trimmedSession = session?.trim();
        if (!trimmedSession && !existingClient) return;

        let client: TelegramClient | null = existingClient || null;
        const ownsClientLifecycle = !existingClient;
        try {
            if (!client) {
                const { apiId, apiHash, params } = await generateTGConfig(mobile);
                client = new TelegramClient(new StringSession(trimmedSession), apiId, apiHash, params);
                await client.connect();
            }
            const authResult = await client.invoke(new Api.account.GetAuthorizations());
            this.logger.log(`Authorization check for ${maskMobile(mobile)}: ${authResult.authorizations.length} active sessions found`);
        } catch (error) {
            this.logger.warn(`Authorization check failed for ${maskMobile(mobile)}: ${parseError(error, 'GetAuthorizations').message}`);
        } finally {
            if (client && ownsClientLifecycle) {
                try {
                    await client.destroy();
                } catch {
                    // Best-effort cleanup only.
                }
            }
        }
    }

    protected async resolveRotationBackupSession(
        mobile: string,
        activeSession: string,
        user: User,
        activeClient?: TelegramClient | null,
    ): Promise<{ backupSession: string | null; reusedExisting: boolean }> {
        const existingBackup = user.session?.trim() || null;
        // Every new backup is logged in on the live pool client already open under the CMS lease (hotfix 2026-11-30).
        // The default path (telegramService.createNewSession) opens a SECOND connection on users[0].session; when that
        // row holds the pool key itself, the duplicate connect raised AUTH_KEY_DUPLICATED and retired a live account.
        // Every users row expired: its key is not a backup. Log in a NEW key on the live pool client and revive the row
        // with it (never the pool key: two holders of one key end in SESSION_REVOKED).
        const expiredRow = user.expired === true;
        if (expiredRow) {
            this.logger.warn(`users-session kind=backup_expired mobile=${maskMobile(mobile)}: every users row expired; creating a fresh backup on the pool client`);
        }

        if (!expiredRow && existingBackup && existingBackup !== activeSession) {
            let backupSessionIsLive = false;
            try {
                backupSessionIsLive = await this.verifySessionLive(mobile, existingBackup);
            } catch (error) {
                // verifySessionLive throws only permanent errors. Account-wide (ban, deactivated): the rotation fails.
                // Session-scoped: this backup key is dead, not the account; replace it below.
                const message = parseError(error, `rotateBackupCheck:${maskMobile(mobile)}`, false).message;
                if (isAccountWideReason(message) || !isSessionScopedReason(message)) throw withFailedSession(error, existingBackup);
                this.logger.warn(`users-session kind=backup_dead mobile=${maskMobile(mobile)}: ${message.split('\n')[0].slice(0, 120)}; creating a fresh backup`);
            }
            if (backupSessionIsLive) {
                this.logger.log(`Reusing existing users backup session for ${maskMobile(mobile)}`);
                return { backupSession: existingBackup, reusedExisting: true };
            }
            this.logger.warn(`Existing backup session is not valid for ${maskMobile(mobile)}; creating a fresh backup`);
        }

        if (!activeClient) return { backupSession: null, reusedExisting: false };
        const source: TelegramClient = activeClient;
        this.logger.log(`Creating fresh backup session for ${maskMobile(mobile)}`);
        let backupSession: string | null;
        try {
            backupSession = await this.createDistinctSessionString(mobile, [activeSession, existingBackup], 2, 'rotate_session', source);
        } catch (error) {
            // On the pool client (source) the error may come from the NEW login's own client, not the pool key (codex
            // review 2026-11-30): name no real key, so the guard never retires the pool doc for it. The next pool check
            // decides about the pool key.
            throw withFailedSession(error, NEW_LOGIN_SESSION);
        }
        if (!backupSession) {
            return { backupSession: null, reusedExisting: false };
        }

        // Write the row rotation read (search()[0], named by its current session); verifyRotationPersistence then
        // checks a live row of this mobile holds the new backup.
        const written = expiredRow
            ? await this.usersService.replaceSessionOfRow(mobile, user.session, backupSession, user.tgId, { revive: true })
            : await this.usersService.replaceSessionOfRow(mobile, user.session, backupSession, user.tgId);
        if (!written) {
            return { backupSession: null, reusedExisting: false };
        }
        return { backupSession, reusedExisting: false };
    }

    protected async verifyRotationPersistence(
        mobile: string,
        activeSession: string,
        expectedBackupSession: string,
    ): Promise<boolean> {
        const persistedActive = await this.getStoredActiveSession(mobile);

        if (persistedActive?.trim() !== activeSession) {
            this.logger.error(`Active session changed unexpectedly during rotation for ${maskMobile(mobile)}`);
            return false;
        }
        // Verify the row that was written (the one holding the backup), not whichever doc search() lists first.
        const backupHeld = !!expectedBackupSession
            && expectedBackupSession !== activeSession
            && await this.usersService.liveRowHoldsSession(mobile, expectedBackupSession);
        if (!backupHeld) {
            this.logger.error(`users-session kind=verify_mismatch mobile=${maskMobile(mobile)}: Backup session persistence verification failed (no live row of this mobile holds the new backup)`);
            return false;
        }

        return true;
    }

    /** accountRoleEvents (S1): fire-and-forget append; never throws, never awaited. */
    protected recordRoleEvent(input: AccountRoleEventInput): void {
        try {
            recordAccountRoleEventSoon(accountRoleEventsCollectionOf(this.model), input, { logger: this.logger });
        } catch { /* history is best-effort; the role change already happened */ }
    }

    /**
     * Parked-responder guard (tg-platform design 2026-11-05 "P4 review fixes" item 1): heal / rotate connect the POOL
     * session, the same key tg-platform's parked pass uses. Busy (open episode, live parked lease, or the check
     * failed = fail closed) → the caller skips the mobile this run. MIRROR: clients/parked-session-guard.ts.
     */
    protected async parkedSessionVerdict(mobile: string): Promise<ParkedSessionVerdict> {
        // Retire-guard batch (2026-11-30): a LIVE lease (tg-aut / promote running on the pool key) is busy too,
        // not only a parked one. checkPoolSessionInUse runs the parked guard after the lease read.
        const use = await checkPoolSessionInUse((this.model as unknown as { db?: ParkedGuardDb })?.db, mobile, null);
        if (!use.busy) return { busy: false };
        if (use.reason === 'parked') return use.parked;
        return { busy: true, reason: use.reason === 'live_lease' ? 'parked_lease' : 'read_error', detail: `${use.reason}${use.detail ? ` ${use.detail}` : ''}` };
    }

    /**
     * Keep the existing active session on the buffer/promote client doc.
     * Reuse an existing distinct users backup when it is live for the same mobile,
     * otherwise create and persist a fresh distinct backup.
     *
     * Returns true (rotated), false (refused or failed: a warmup failure) or null = SKIPPED because the parked-responder
     * guard says the pool session may be in use (review M1: not a failure; the caller retries after its cooldown
     * without counting a failed attempt or sending a "Warmup failed" notice). null is falsy, so a caller that only
     * tests truthiness still never treats a skip as a rotation.
     */
    async rotateSession(mobile: string): Promise<boolean | null> {
        let activeClient: TelegramClient | null = null;
        let lease: CmsLeaseAcquire | null = null;
        try {
            // Session creation is irreversible operational work. Keep the safety
            // boundary here as well as in the READY scheduler so no alternate
            // caller can rotate an underfilled, in-use, or already-terminal
            // account.
            const lifecycleDoc = await this.findOne(mobile);
            if (!lifecycleDoc) {
                this.logger.warn(`Session rotation refused for ${maskMobile(mobile)}: pool record not found`);
                return false;
            }
            if (lifecycleDoc.status !== 'active' || lifecycleDoc.inUse === true) {
                this.logger.warn(`Session rotation refused for ${maskMobile(mobile)}: account is inactive or in use`);
                return false;
            }
            if (lifecycleDoc.warmupPhase !== WarmupPhase.READY) {
                this.logger.warn(
                    `Session rotation refused for ${maskMobile(mobile)}: expected READY, found ${lifecycleDoc.warmupPhase || 'unset'}`,
                );
                return false;
            }
            if ((lifecycleDoc.channels || 0) < (this.config.operationalChannelThreshold ?? MIN_CHANNELS_FOR_MATURING)) {
                this.logger.warn(
                    `Session rotation refused for ${maskMobile(mobile)}: ${lifecycleDoc.channels || 0} channels is below the ${this.config.operationalChannelThreshold ?? MIN_CHANNELS_FOR_MATURING} floor`,
                );
                return false;
            }
            const missingPrerequisites = this.getMissingReadyRotationPrerequisites(lifecycleDoc);
            if (missingPrerequisites.length > 0 || ClientHelperUtils.getTimestamp(lifecycleDoc.sessionRotatedAt) > 0) {
                this.logger.warn(
                    `Session rotation refused for ${maskMobile(mobile)}: ${missingPrerequisites.length > 0
                        ? `missing prerequisites ${missingPrerequisites.join(', ')}`
                        : 'session rotation already recorded'}`,
                );
                return false;
            }

            const parked = await this.parkedSessionVerdict(mobile);
            if (parked.busy) {
                // Round 3: only a parked responder actually holding the account is a quiet skip (null). An unreadable
                // guard (guard_unavailable / read_error) refuses as a counted failure (false), as before the guard.
                if (parked.reason === 'open_episode' || parked.reason === 'parked_lease') {
                    this.logger.warn(`Session rotation skipped for ${maskMobile(mobile)}: ${describeParkedVerdict(parked)}`);
                    return null;
                }
                this.logger.warn(`Session rotation refused for ${maskMobile(mobile)}: ${describeParkedVerdict(parked)}`);
                return false;
            }

            // CMS lease on the pool key for the whole rotation (it connects the pool session).
            const acquired = await this.acquirePoolLease(mobile);
            if (!acquired.ok) {
                if (acquired.reason === 'held') {
                    this.logger.warn(`Session rotation skipped for ${maskMobile(mobile)}: pool key leased (${acquired.detail ?? 'held'})`);
                    return null;
                }
                this.logger.warn(`Session rotation refused for ${maskMobile(mobile)}: cms lease ${acquired.reason}${acquired.detail ? ` (${acquired.detail})` : ''}`);
                return false;
            }
            lease = acquired;

            this.logger.log(`Starting session rotation for ${maskMobile(mobile)}`);

            const resolvedActive = await this.resolveActiveSessionForRotation(mobile);
            if (!resolvedActive) {
                this.logger.error(`No active session found in client doc for ${maskMobile(mobile)}`);
                return false;
            }
            const activeSession = resolvedActive.activeSession;
            activeClient = resolvedActive.activeClient;
            if (!activeClient) {
                try {
                    activeClient = await this.createVerifiedSessionClient(mobile, activeSession, { lease: lease.lease });
                } catch (error) {
                    // The pool key itself failed: the guard may retire this doc.
                    throw withFailedSession(error, activeSession);
                }
                if (!activeClient) {
                    this.logger.error(`Active session is not live for the expected mobile ${maskMobile(mobile)}`);
                    return false;
                }
            }
            const rotationClient = activeClient;
            lease.lease?.onLost(() => rotationClient.destroy());

            // Live rows first; with none, the expired rows (resolveRotationBackupSession revives one with a NEW key).
            let users = await this.usersService.search({ mobile });
            if (!users.length) users = ((await this.usersService.findByMobileAnyStatus(mobile)) ?? []).filter((u) => u?.expired === true);
            if (!users.length) {
                this.logger.error(`No user record found for ${maskMobile(mobile)}`);
                return false;
            }

            const user = users[0] as User;
            const { backupSession } = await this.resolveRotationBackupSession(mobile, activeSession, user, activeClient);
            if (!backupSession) {
                this.logger.error(`Failed to create distinct backup session for ${maskMobile(mobile)}`);
                return false;
            }

            await this.verifySessionAuthorizations(mobile, activeSession, activeClient);

            const persistenceVerified = await this.verifyRotationPersistence(mobile, activeSession, backupSession);
            if (!persistenceVerified) {
                return false;
            }

            await this.update(mobile, {
                warmupPhase: WarmupPhase.SESSION_ROTATED,
                sessionRotatedAt: new Date(),
            });

            this.logger.log(`Session rotation complete for ${maskMobile(mobile)} — active session retained, users backup verified`);
            return true;
        } catch (error) {
            const errorDetails = parseError(error, 'rotateSession');
            this.logger.error(`Session rotation failed for ${maskMobile(mobile)}: ${errorDetails.message}`);
            // Re-throw permanent errors so processClient can mark the account inactive
            if (isPermanentError(errorDetails)) {
                throw error;
            }
            return false;
        } finally {
            const activeClosed = await this.destroyVerified(activeClient);
            await this.safeUnregisterClient(mobile);
            await this.endPoolLease(lease?.lease, activeClosed && !connectionManager.takeTeardownFailure?.(mobile), mobile);
        }
    }

    // ---- Session Healing ----

    /**
     * Iterate all active clients (skipping inUse), test each session,
     * and for dead sessions attempt to create a new one from the user's backup.
     * Only marks inactive when backup recovery also fails.
     */
    /**
     * Live pool key, every users row expired (2026-11-30: 23 reactivated buffers, 0 swap stock): log in a NEW key on the
     * live pool client and write it to one expired row, which becomes live again. Never the pool key itself (two
     * holders of one key end in SESSION_REVOKED). No users row at all: nothing is invented, the caller reports it.
     */
    public async repairExpiredBackup(
        mobile: string,
        poolSession: string,
        client: TelegramClient,
        opts: { attempts?: number; timeoutMs?: number; budget?: { left: number } } = {},
    ): Promise<'none_needed' | 'repaired' | 'no_users_row' | 'create_failed' | 'write_failed' | 'deferred'> {
        const users = ((await this.usersService.findByMobileAnyStatus(mobile)) ?? []) as User[];
        if (!users.length) {
            this.logger.warn(`users-session kind=backup_missing mobile=${maskMobile(mobile)}: no users row; not invented`);
            return 'no_users_row';
        }
        const pool = poolSession.trim();
        const live = users.filter((u) => u?.expired !== true);
        // A distinct auth key, not string inequality: a re-serialised pool key is not a backup (MEDIUM-6 / L2).
        const distinct = live.filter((u) => u.session?.trim() && !sameSessionKey(u.session, pool));
        let row: User;
        if (distinct.length) {
            // 2026-12-26: a live-marked backup can be dead (Telegram removed it; nothing connected it since). The pool
            // client lists the account's logins: only the pool login itself = the stored backup is gone. 0 connects.
            if (!(await this.onlyPoolLoginListed(client, mobile))) return 'none_needed';
            // M5: spent budget -> change nothing; the next run sees the same list.
            if (opts.budget && opts.budget.left <= 0) return 'deferred';
            this.logger.warn(`users-session kind=backup_dead mobile=${maskMobile(mobile)} rows=${distinct.length}: not in the pool's login list`);
            for (const u of distinct) {
                // Conditional expire (users row only, never the pool doc). 0 = the row changed meanwhile: no login.
                const expired = await this.usersService.expireSessionRow(mobile, u.session, 'Backup login missing from pool authorizations');
                if (!expired) return 'write_failed';
            }
            row = { ...distinct[0], expired: true } as User;
        } else {
            // No live distinct backup: a live row holding the pool key itself (or blank), else the newest expired row.
            row = live[0] ?? users[0];
            if (opts.budget && opts.budget.left <= 0) return 'deferred';
        }
        // M5 (review 2026-11-30): a run's new-login budget (health check / heal). Spent: retried next run, no login now.
        if (opts.budget) opts.budget.left--;
        const fresh = await this.createDistinctSessionString(mobile, [pool, row.session], opts.attempts ?? 2, 'heal_backup', client, opts.timeoutMs);
        if (!fresh) return 'create_failed';
        const written = row.expired === true
            ? await this.usersService.replaceSessionOfRow(mobile, row.session, fresh, row.tgId, { revive: true })
            : await this.usersService.replaceSessionOfRow(mobile, row.session, fresh, row.tgId);
        if (written) this.logger.log(`users-session kind=backup_repaired mobile=${maskMobile(mobile)}`);
        return written ? 'repaired' : 'write_failed';
    }

    /**
     * True only when account.GetAuthorizations on the open pool client returns a valid list holding exactly one login,
     * the current one (the pool key). An error, an empty or odd list, or any other login listed: false. One RPC, no connect.
     * A failed or timed-out read logs one `login_list_failed` warning (the backup is then left as it is).
     */
    private async onlyPoolLoginListed(client: TelegramClient, mobile: string): Promise<boolean> {
        try {
            // Capped: a swap waits on this read (ensureCutoverBackup).
            const res = await withTimeout(() => client.invoke(new Api.account.GetAuthorizations()), { timeout: LOGIN_LIST_TIMEOUT_MS, errorMessage: 'login list timeout' });
            const list = (res as { authorizations?: unknown })?.authorizations;
            return Array.isArray(list) && list.length === 1 && (list[0] as { current?: unknown })?.current === true;
        } catch (error) {
            this.logger.warn(`users-session kind=login_list_failed mobile=${maskMobile(mobile)} error=${loginListErrorName(error)}`);
            return false;
        }
    }

    /**
     * One mobile (owner go 2026-11-30, for the buffers reactivated with only expired users rows): under the CMS lease,
     * log in a NEW backup key on the live pool client (code from 777000), revive the users row with it, then connect
     * the new key once (getMe, 2FA on). confirm: mark the new authorization confirmed from the pool session
     * (account.changeAuthorizationSettings confirmed=true). Busy (inUse, parked, leased): skipped, nothing connected.
     * poolError = the pool key itself failed (the caller stops its run).
     */
    async repairBackupForMobile(mobile: string, opts: { confirm?: boolean } = {}): Promise<{
        mobile: string; result: string; poolError?: boolean; newSessionOk?: boolean; twoFA?: boolean; confirmed?: string; detail?: string;
    }> {
        const out: { mobile: string; result: string; poolError?: boolean; newSessionOk?: boolean; twoFA?: boolean; confirmed?: string; detail?: string } = { mobile: maskMobile(mobile), result: 'skipped' };
        const doc = await this.findOne(mobile, false);
        if (!doc?.session?.trim() || doc.status !== 'active' || doc.inUse === true) return { ...out, detail: 'not an active, idle pool row' };
        const parked = await this.parkedSessionVerdict(mobile);
        if (parked.busy) return { ...out, detail: describeParkedVerdict(parked) };
        const lease = await this.acquirePoolLease(mobile);
        if (!lease.ok) return { ...out, detail: `cms lease ${lease.reason}${lease.detail ? ` ${lease.detail}` : ''}` };
        const poolSession = doc.session.trim();
        let pool: TelegramClient | null = null;
        let fresh: TelegramClient | null = null;
        try {
            try {
                pool = await this.createVerifiedSessionClient(mobile, poolSession, { lease: lease.lease });
            } catch (error) {
                return { ...out, result: 'failed', poolError: true, detail: parseError(error, `repairBackup:${maskMobile(mobile)}`, false).message.slice(0, 200) };
            }
            if (!pool) return { ...out, result: 'failed', poolError: true, detail: 'pool check returned no client' };
            const poolClient = pool;
            lease.lease?.onLost(() => poolClient.destroy());
            const repair = await this.repairExpiredBackup(mobile, poolSession, pool);
            if (repair !== 'repaired') return { ...out, result: repair === 'none_needed' ? 'none_needed' : 'failed', detail: repair };
            const row = ((await this.usersService.findByMobileAnyStatus(mobile)) ?? [])
                .find((u) => u?.expired !== true && u.session?.trim() && u.session.trim() !== poolSession);
            if (!row?.session) return { ...out, result: 'failed', detail: 'revived row not found' };
            out.result = 'repaired';
            fresh = await this.createVerifiedSessionClient(mobile, row.session.trim());
            out.newSessionOk = !!fresh;
            if (!fresh) return out;
            const password = await fresh.invoke(new Api.account.GetPassword()) as Api.account.Password;
            out.twoFA = password?.hasPassword === true;
            if (!opts.confirm) return out;
            const mine = ((await fresh.invoke(new Api.account.GetAuthorizations())) as Api.account.Authorizations).authorizations.find((a) => a.current);
            const seen = ((await pool.invoke(new Api.account.GetAuthorizations())) as Api.account.Authorizations).authorizations;
            const match = mine ? seen.filter((a) => !a.current && a.apiId === mine.apiId && a.dateCreated === mine.dateCreated && a.deviceModel === mine.deviceModel) : [];
            if (match.length !== 1) {
                out.confirmed = `not_matched (${match.length})`;
            } else if (!match[0].unconfirmed) {
                out.confirmed = 'already_confirmed';
            } else {
                await pool.invoke(new Api.account.ChangeAuthorizationSettings({ hash: match[0].hash, confirmed: true }));
                out.confirmed = 'yes';
            }
            return out;
        } catch (error) {
            return { ...out, result: out.result === 'repaired' ? 'repaired' : 'failed', detail: parseError(error, `repairBackup:${maskMobile(mobile)}`, false).message.slice(0, 200) };
        } finally {
            await this.destroyVerified(fresh); // the backup key: not leased
            await this.endPoolLease(lease.lease, await this.destroyVerified(pool), mobile);
        }
    }

    async healDeadSessions(opts: { limit?: number; dryRun?: boolean } = {}): Promise<{
        total: number;
        healthy: number;
        healed: number;
        deactivated: number;
        skipped: number;
        backupsRepaired: number;
        errors: Array<{ mobile: string; error: string; action: string }>;
        dryRun?: boolean;
        wouldCheck?: number;
        limitReached?: boolean;
    }> {
        // M5 (review 2026-11-30): at most `limit` accounts connected per run, at most BACKUP_LOGINS_PER_RUN new backup
        // logins; dryRun connects and writes nothing (reads only) and reports how many accounts a run would check.
        const limit = Math.max(0, Math.floor(opts.limit ?? HEAL_DEFAULT_LIMIT));
        const backupBudget = { left: BACKUP_LOGINS_PER_RUN };
        let connected = 0;
        const results = {
            total: 0,
            healthy: 0,
            healed: 0,
            deactivated: 0,
            skipped: 0,
            backupsRepaired: 0,
            errors: [] as Array<{ mobile: string; error: string; action: string }>,
            ...(opts.dryRun ? { dryRun: true, wouldCheck: 0 } : {}),
            limitReached: false,
        };
        /** P4 re-review nit: pool docs whose mobile is not a string (the guard cannot check them): counted, logged once. */
        let nonStringMobiles = 0;

        // Fetch all active clients that are NOT currently in use
        const clients = await this.model.find({
            status: 'active',
            inUse: { $ne: true },
        }).select('mobile session').exec();

        results.total = clients.length;
        this.logger.log(`[HealSessions] Starting session heal for ${clients.length} ${this.clientType} clients`);

        // Codex b2-r3 P2: a capped run must not check the same first `limit` accounts every time. Walk the pool in
        // mobile order, starting after the last account the previous capped run reached (wraps; in memory only).
        const cursor = this.healCursor;
        const queue = rotateAfterCursor(clients, cursor);
        let lastReached: string | undefined;

        for (const doc of queue) {
            const mobile = doc.mobile;
            const session = doc.session;
            if (typeof mobile !== 'string') {
                nonStringMobiles++;
                results.skipped++;
                continue;
            }

            // Parked responder: never connect a pool session a parked pass may be using (fail closed).
            const parked = await this.parkedSessionVerdict(mobile);
            if (parked.busy) {
                this.logger.warn(`[HealSessions] ${maskMobile(mobile)}: skipped, ${describeParkedVerdict(parked)}`);
                results.skipped++;
                continue;
            }

            if (connected >= limit) {
                results.limitReached = true;
                this.logger.warn(`[HealSessions] limit ${limit} reached; the rest waits for the next run`);
                break;
            }
            connected++;
            lastReached = mobile;
            if (opts.dryRun) {
                results.wouldCheck = (results.wouldCheck ?? 0) + 1;
                continue;
            }

            if (!session?.trim()) {
                this.logger.warn(`[HealSessions] ${maskMobile(mobile)}: no session string stored — attempting users-session recovery`);
                let recoveredActiveClient: TelegramClient | null = null;
                try {
                    const recovered = await this.resolveActiveSessionForRotation(mobile);
                    recoveredActiveClient = recovered?.activeClient || null;
                    if (recovered?.activeSession) {
                        results.healed++;
                        this.logger.warn(`[HealSessions] ${maskMobile(mobile)}: recovered missing active session from users record`);
                        await sleep(2000);
                        continue;
                    }
                    this.logger.warn(`[HealSessions] ${maskMobile(mobile)}: no verified users session available — skipping`);
                    results.skipped++;
                    continue;
                } catch (error) {
                    const errorDetails = parseError(error, `healSessionMissing:${mobile}`);
                    results.errors.push({ mobile, error: errorDetails.message, action: 'recover_missing_session' });
                    results.skipped++;
                    continue;
                } finally {
                    if (recoveredActiveClient) {
                        try {
                            await recoveredActiveClient.destroy();
                        } catch {
                            // Best-effort cleanup only.
                        }
                    }
                }
            }

            // Step 1: test the POOL key, under a CMS lease (tg-platform must see the key as held while CMS is on it).
            const lease = await this.acquirePoolLease(mobile);
            if (!lease.ok) {
                this.logger.warn(`[HealSessions] ${maskMobile(mobile)}: skipped, cms lease ${lease.reason}${lease.detail ? ` (${lease.detail})` : ''}`);
                results.skipped++;
                continue;
            }
            let isAlive = false;
            let poolError: unknown = null;
            let healClosed = true;
            try {
                const client = await this.createVerifiedSessionClient(mobile, session, { lease: lease.lease });
                if (client) {
                    isAlive = true;
                    try {
                        // Still under the lease: a live pool key whose every users row expired gets a fresh backup.
                        const repair = await this.repairExpiredBackup(mobile, session, client, { budget: backupBudget });
                        if (repair === 'repaired') results.backupsRepaired++;
                        else if (repair !== 'none_needed') results.errors.push({ mobile, error: repair, action: 'backup not repaired' });
                    } catch (error) {
                        const msg = parseError(error, `healBackup:${maskMobile(mobile)}`, false).message;
                        results.errors.push({ mobile, error: msg, action: 'backup not repaired' });
                    }
                    healClosed = await this.destroyVerified(client);
                }
            } catch (error) {
                poolError = error;
            } finally {
                await this.endPoolLease(lease.lease, healClosed, mobile);
            }

            if (isAlive) {
                results.healthy++;
                this.logger.log(`[HealSessions] ${maskMobile(mobile)}: session alive ✓`);
                await sleep(2000);
                continue;
            }

            // Retire only on a PERMANENT error from the pool-key check itself (2026-11-30 audit). A null check
            // (transient error, wrong account) or a transient throw says nothing about the pool key: skip and report.
            const poolDetails = poolError ? parseError(poolError, `healSession:${maskMobile(mobile)}`, false) : null;
            if (!poolDetails || !isPermanentError(poolDetails) || isDuplicateKeyCollision(poolDetails.message)) {
                const why = poolDetails?.message || 'pool check returned no client (transient or wrong account)';
                this.logger.warn(`[HealSessions] ${maskMobile(mobile)}: pool check not permanent (${why.split('\n')[0].slice(0, 120)}) — skipped`);
                results.errors.push({ mobile, error: why, action: 'skipped (pool check not permanent)' });
                results.skipped++;
                await sleep(2000);
                continue;
            }
            const poolReason = `Session heal: pool session dead — ${poolDetails.message}`;
            const retire = async (detail: string, action: string) => {
                // Reason and evidence are the pool-key check's own: never a users-session error (createSession).
                const deactivated = await this.deactivateClient(mobile, poolReason, { permanent: true, evidence: { failedSession: session } });
                if (deactivated) results.deactivated++;
                results.errors.push({ mobile, error: detail, action: deactivated ? action : 'deactivation failed' });
            };

            if (isAccountWideReason(poolDetails.message)) {
                // Ban / deactivated / frozen: a new session cannot help.
                this.logger.warn(`[HealSessions] ${maskMobile(mobile)}: account-wide error on the pool session — ${poolDetails.message}`);
                await retire(poolDetails.message, 'deactivated (account-wide)');
                await sleep(5000);
                continue;
            }

            this.logger.warn(`[HealSessions] ${maskMobile(mobile)}: pool session dead (${poolDetails.message}). Attempting recovery...`);

            // Step 2: Create new session (service picks best strategy internally; the users session, not the pool key)
            try {
                const createResult = await this.sessionService.createSession({ mobile });

                if (createResult.success && createResult.session) {
                    await this.update(mobile, { session: createResult.session });
                    results.healed++;
                    this.logger.log(`[HealSessions] ${maskMobile(mobile)}: session healed ✓`);
                } else if (createResult.retryable === true || createResult.code === PARKED_SESSION_BUSY) {
                    // P4 re-review SB: a retryable refusal (the parked guard inside createSession, rate limit,
                    // creation in progress, a transient error) is NOT a dead account: skip, never deactivate.
                    this.logger.warn(`[HealSessions] ${maskMobile(mobile)}: session creation deferred (retryable) — ${createResult.error}`);
                    results.skipped++;
                } else {
                    this.logger.warn(`[HealSessions] ${maskMobile(mobile)}: session creation failed — ${createResult.error}`);
                    await retire(createResult.error || 'creation failed', 'deactivated (pool dead, creation failed)');
                }
            } catch (error) {
                const errMsg = parseError(error, `healSessionCreate:${maskMobile(mobile)}`, false).message;
                this.logger.error(`[HealSessions] ${maskMobile(mobile)}: session creation threw — ${errMsg}`);
                await retire(errMsg, 'deactivated (pool dead, creation error)');
            }

            // Rate-limit between session creation attempts
            await sleep(5000);
        }

        // A dry run never moves the cursor. A full pass clears it; a capped pass resumes after the last account reached.
        if (!opts.dryRun) this.healCursor = results.limitReached ? lastReached ?? cursor : undefined;
        if (nonStringMobiles > 0) {
            this.logger.warn(`[HealSessions] ${nonStringMobiles} ${this.clientType} pool doc(s) with a non-string mobile skipped (parked guard cannot check them)`);
        }
        this.logger.log(
            `[HealSessions] Complete: ${results.total} total, ${results.healthy} healthy, ` +
            `${results.healed} healed, ${results.deactivated} deactivated, ${results.skipped} skipped, ${results.backupsRepaired} backups repaired`
        );

        return results;
    }
}
