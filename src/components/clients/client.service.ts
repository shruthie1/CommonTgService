import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  forwardRef,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { bufferPickLogLine, orderBySeasoning } from './buffer-seasoning';
import { BUFFER_PROFILE } from '../shared/onboarding/pool-profile';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model } from 'mongoose';
import { Client, ClientDocument } from './schemas/client.schema';
import { CreateClientDto } from './dto/create-client.dto';
import { SetupClientQueryDto } from './dto/setup-client.dto';
import { BufferClientService, CandidateChangedException } from '../buffer-clients/buffer-client.service';
import { sleep } from 'telegram/Helpers';
import { UsersService } from '../users/users.service';
import {
  getReadableTimeDifference,
  Logger,
  toBoolean,
} from '../../utils';
import { UpdateClientDto } from './dto/update-client.dto';
import { CreateBufferClientDto } from '../buffer-clients/dto/create-buffer-client.dto';
import { UpdateBufferClientDto } from '../buffer-clients/dto/update-buffer-client.dto';
import { SearchClientDto } from './dto/search-client.dto';
import { ExecuteClientQueryDto } from './dto/execute-client-query.dto';
import { parseError } from '../../utils/parseError';
import { fetchWithTimeout } from '../../utils/fetchWithTimeout';
import { sendBotNotice } from '../../utils/bot-notice';
import type { NotificationTable, RichNotificationInput } from '../../utils/rich-message';
import { connectionManager } from '../Telegram/utils/connection-manager';
import { SortOrder } from 'mongoose';
import path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { Api } from 'telegram/tl';
import isPermanentError from '../../utils/isPermanentError';
import { privacyHideAfterFailure } from '../shared/old-main-hide';
import { isForeign2faError } from '../../utils/isForeign2faError';
import { TelegramService } from '../Telegram/Telegram.service';
import TelegramManager from '../Telegram/TelegramManager';
import { User } from '../users';
import { bioMatches, lastNameMatches, nameMatchesAssignment } from '../../utils/homoglyph-normalizer';
import { WarmupPhase, MIN_CHANNELS_FOR_MATURING } from '../shared/warmup-phases';
import { ClientHelperUtils } from '../shared/client-helper.utils';
import { ActiveClientSetup } from '../Telegram/manager/types';
import { downloadFileFromUrl } from '../Telegram/manager/helpers';
import { canonicalizeMobile } from '../shared/mobile-utils';
import { prepareParkedCutover, ParkedCutoverCollection } from './parked-cutover';
import { openSwapEpisode, SwapEpisodeCollection, SwapEpisodeControlCollection } from './parked-swap-episode';
import { openParkedEpisodeMobiles, parkedCanonicalMobile, ParkedEpisodeFindCollection, ParkedGuardCollection } from './parked-session-guard';
import { maskMobile } from '../monitor/monitor-util';
import { accountRoleEventsCollectionOf, AccountRoleEventInput, AccountRoleReasonCode, recordAccountRoleEventSoon } from './account-role-events';
import {
  ACCOUNT_HEALTH_READ_COLLECTION, AccountFacetReadMode, AccountHealthView, accountFacetReadCollectionOf, accountFacetReadMode, healthViewFromPool,
  poolHealthFields, resolveAccountHealthView, resolveAccountHealthViews, resolveAccountHealthViewsByReader,
} from '../shared/account-facet-read';
import { buildSpamEligibleFilter, HARSH_RECHECK_AFTER_MS } from '../buffer-clients/schemas/buffer-client.schema';
import { type DbLike } from '../client-channels/client-channel-create';
import { channelOwnerExclusion } from '../client-channels/channel-owner-guard';
import { probeSpamBot, SpamProbeResult, SPAMBOT_TOTAL_TIMEOUT_MS } from '../Telegram/utils/spambot-probe';
import {
  buildTier3Query,
  buildTier4Query,
  ClientDegradedState,
  DEAD_MAIN_HANDOFF_WAIT_MS,
  DEAD_MAIN_RESCUE_REASON,
  DEGRADED_UPGRADE_REASON,
  isDeadMainEvidence,
  leaseFreeFilter,
  MAIN_SPAM_STATUS_FRESH_MS,
  SWAP_LEASE_RENEW_MS,
  SWAP_LEASE_TTL_MS,
  SWAP_REPORT_GRACE_MS,
  UPGRADE_MAX_PER_RUN,
  DegradedTier,
  isDeadSwapReason,
  isCleanOnlySwapReason,
  isPromoHealthSwapReason,
  last4,
  SETUP_SCAN_LIMIT,
  swapCandidateLogLine,
  markerTierFromVerdict,
  parseDegradedSwapTiers,
  passRetryDelayMs,
  PASS_MAX_ATTEMPTS,
  swapPoolFingerprint,
  swapRetryDecision,
  type ClientSwapRetryState,
  type PoolFingerprintRow,
  type SwapRetryDecision,
  type SwapRetryPass,
  POOL_REFILL_MAX_PER_RUN,
  POOL_REFILL_REASON,
  isSessionOnlyStamp,
  poolRefillLogLine,
  poolRefillSkip,
  toTimeMs,
  type PoolRefillSkip,
  probeAcceptanceForTier,
  RESCUE_MAX_PER_RUN,
  SIBLING_MIN_SPARES_AFTER,
  SwapProbeAcceptance,
  swapRetryReadFilter,
} from './degraded-swap';
import { isAccountWideReason, isDuplicateKeyCollision, sameSessionKey, type RetireEvidence } from '../shared/session-retire-guard';
import { acquireCmsPoolLease, type CmsLeaseAcquire, type LeaseDb } from '../shared/cms-pool-lease';

// Configuration constants
const CONFIG = {
  REFRESH_INTERVAL: 5 * 60 * 1000, // 5 minutes
  CACHE_TTL: 10 * 60 * 1000, // 10 minutes
  MAX_RETRIES: 3,
  RETRY_DELAY: 1000, // 1 second
  CACHE_WARMUP_THRESHOLD: 20,
  COOLDOWN_PERIOD: 240000, // 4 minutes
  UPDATE_CLIENT_COOLDOWN: 30000, // 30 seconds
  MAP_CLEANUP_INTERVAL: 10 * 60 * 1000, // 10 minutes
};

interface CacheMetadata {
  lastUpdated: number;
  isStale: boolean;
}

/** A buffer account whose last 'free' verdict is younger than this is not re-probed before a swap. */
const SPAM_FREE_FRESH_MS = 6 * 60 * 60 * 1000;
/**
 * Probe limits per /setupClient request. tg-aut calls /setupClient through fetchWithTimeout
 * (30s per attempt, +5s per retry, up to 3 retries; retries join the in-flight setup via
 * setupInFlightMap). One probe is hard-capped at 25s (connect + <=15s reply poll), so we allow at
 * most 3 probes and stop starting new ones once 45s of probing has been spent.
 */
/** M4: the cutover's backup login: one attempt, at most 30 s (it runs while the cutover holds the pool key). */
const CUTOVER_BACKUP_OPTS = { attempts: 1, timeoutMs: 30_000 } as const;
const MAX_SETUP_PROBES = 3;
/** Old-main self hide call (POST <repl>/privacy/hide): one try. tg-aut reads and writes five privacy rules. */
const OLD_MAIN_HIDE_TIMEOUT_MS = 45_000;
/** tg-aut's answer to POST /privacy/hide; `reason` is Telegram's error text or the HTTP status. */
type OldMainHideOutcome = { hidden: boolean; reason?: string; waitSeconds?: number };
/**
 * Rows per tier scan that may run assertDistinctUserBackupSession (it may connect and create a backup session). The
 * old 10-row scan bounded this; the scan now reads SETUP_SCAN_LIMIT rows, so the checks stay at 10 per scan. Never
 * applied to a dead-main request (it must reach every row); a cap hit ends that tier, the next tiers still run.
 */
const MAX_SETUP_BACKUP_CHECKS = 10;
const SETUP_PROBE_TIME_BUDGET_MS = 45_000;
/** Do not start a probe with less than this left of the request budget; it could not finish. */
const MIN_SETUP_PROBE_MS = 8_000;

/** One swap's open parked-episode read (P4 verification fix 2). */
interface ParkedOpenScan {
  read?: Promise<Set<string>>;
}
/**
 * Which tiers skip a buffer with an open parked episode (P4 verification fix 2): only the PREFERRED tier (due scan).
 * The rescue tier (permanent-replacement future fallback) and the degraded tiers 2-4 may pick one (logged): the
 * cutover hook stops the parked pass before the new main connects.
 */
type ParkedEpisodePolicy = 'exclude' | 'allow';

interface SetupProbeBudget {
  clientId: string;
  remaining: number;
  spentMs: number;
  /** Concise probe outcomes of skipped candidates, appended to the swap notifications. */
  skipped: string[];
  /** True when an unprobed candidate was passed over only because this budget ran out. */
  moreCandidatesPending?: boolean;
  /** Clean-only swap: a candidate was rejected on an inconclusive ('unknown') probe (SpamBot may be down). */
  unknownRejected?: boolean;
  /** Apply MAX_SETUP_BACKUP_CHECKS per tier scan (off for a dead-main request). */
  backupCap?: boolean;
  /** A tier scan stopped at MAX_SETUP_BACKUP_CHECKS (not pending: a retry would recheck the same rows). */
  backupCapped?: boolean;
  /** Verdict of the candidate isSpamSafeForSwap last accepted (read right after a true return). */
  lastVerdict?: { status: SpamProbeResult['status']; limitedUntil: Date | null };
  /** Cross-process lease owner of this setup run: every candidate is leased before any probe/connect. */
  leaseOwner?: string;
  /** Swap-maintenance job run: never create a backup session; candidates need a stored distinct one. */
  jobPass?: boolean;
  /**
   * P4 verification fix 2: the open parked-episode read, shared by every budget of one swap (read ONCE per swap;
   * its time counts in the spentMs of the budget that triggered it).
   */
  parkedScan?: ParkedOpenScan;
}

/** One row of a swap-maintenance pass (rescue / upgrade / pool refill). */
export interface SwapMaintenanceResult {
  clientId: string;
  status: SetupClientStatus | 'cleared' | 'skipped_cooldown' | 'stopped' | 'waiting_handoff' | PoolRefillSkip | 'skipped_last_spare';
  /** rescue / upgrade / refill: attempts used in this episode after this run. */
  attempts?: number;
  /** rescue / upgrade / refill: the pool changed since the last attempt, so a stopped or cooling episode re-armed. */
  rearmed?: boolean;
  fromTier?: DegradedTier;
  degradedTier?: DegradedTier;
  newMobile?: string;
}

interface SafeSetupBufferCandidate {
  mobile: string;
  session: string;
  /** Stored live distinct backup, or null: the swap never depends on it (owner 2026-11-30); the cutover makes one. */
  backupUser: User | null;
  /** SpamBot verdict the candidate was accepted on (degraded tiers accept limited/harsh). */
  spamStatus?: SpamProbeResult['status'];
  limitedUntil?: Date | null;
}

/**
 * A degraded-tier pick, carried from selection to the cutover commit (keyed by clientId + new mobile,
 * so one client's plan can never be applied to another client's cutover of the same mobile).
 */
interface DegradedSwapPlan {
  clientId: string;
  /** Tier the candidate was found in. */
  pickTier: DegradedTier;
  /**
   * Tier stamped on clients.degraded, from the probe verdict (markerTierFromVerdict). null = the
   * account meets tier-1 rules (a borrowed sibling spare, or a limited/harsh pick that probed free):
   * no marker, and the commit clears any old one.
   */
  markerTier: DegradedTier | null;
  reason: string;
  fromMobile: string;
  limitedUntil: Date | null;
  since: Date;
  /** Tier 2: sibling clientId the buffer is reassigned from inside the cutover transaction. */
  fromClientId?: string;
}

/** Internal-only setup options; never reachable from the HTTP query. */
interface SetupInternalOptions {
  /** Upgrade-job run for a client currently degraded at this tier: only strictly better tiers. */
  upgradeFromTier?: DegradedTier;
  /** Swap-maintenance job pass (rescue / upgrade / refill): see SetupProbeBudget.jobPass. */
  jobPass?: boolean;
  /** Set by runSetup: the owner of this run's clients.swapLease and bufferClients.probeLease rows. */
  leaseOwner?: string;
  /**
   * Refill pass: the main the sweep decided on (snapshot taken before rescue / upgrade ran). Re-checked
   * inside the swap lease before any probe; a changed main answers stale_main and nothing is done.
   */
  refillSnapshot?: { mobile: string; swappedAtMs: number };
}

export type SetupClientStatus =
  | 'swapped'
  | 'disabled'
  | 'cooldown'
  | 'client_not_found'
  | 'no_candidate'
  | 'failed'
  /** The caller's reportedMobile is not this client's main any more (a late report from a replaced process). Nothing was done. */
  | 'stale_report'
  /** Refill only: the main changed (cutover, limit gone) after the sweep's snapshot. Nothing was done. */
  | 'stale_main';

export interface SetupClientResult {
  status: SetupClientStatus;
  swapped: boolean;
  clientId: string;
  message: string;
  existingMobile?: string;
  newMobile?: string;
  cooldownRemainingMs?: number;
  existingRetired?: boolean;
  usedFutureAvailableFallback?: boolean;
  /** no_candidate only: unprobed candidates remain; the probe budget ran out, so retrying may find one. */
  moreCandidatesPending?: boolean;
  /** no_candidate only: a clean-only swap rejected a candidate on an inconclusive SpamBot probe (not a pool miss). */
  probeUnknown?: boolean;
  /** swapped only: the new account is a degraded-swap pick of this tier (2 sibling, 3 limited, 4 harsh). */
  degradedTier?: DegradedTier;
  /** no_candidate only: the client already runs degraded; the CMS upgrade job owns moving it up. */
  degraded?: boolean;
}

export interface PersonaAssignmentRecord {
  mobile: string;
  assignedFirstName: string | null;
  assignedLastName: string | null;
  assignedBio: string | null;
  assignedProfilePics: string[];
  source: 'buffer' | 'promote' | 'activeClient';
}

interface BufferPersonaAssignmentDoc {
  mobile: string;
  assignedFirstName?: string | null;
  assignedLastName?: string | null;
  assignedBio?: string | null;
  assignedProfilePics?: string[];
}

interface PersonaAssignmentLike {
  assignedFirstName?: string | null;
  assignedLastName?: string | null;
  assignedBio?: string | null;
  assignedProfilePics?: string[];
}

type ClientSearchFilter = Partial<SearchClientDto>;
type ClientMongoQuery = Record<string, unknown>;
type ClientQuerySort = Record<string, SortOrder | { $meta: unknown }>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

@Injectable()
export class ClientService implements OnModuleDestroy, OnModuleInit {
  private readonly logger = new Logger(ClientService.name);
  private lastUpdateMap: Map<string, number> = new Map();
  private setupCooldownMap: Map<string, number> = new Map();
  /**
   * Coalesce concurrent setup requests for the same logical client. A swap can
   * open a Telegram session before the database cutover, so allowing two local
   * requests through the cooldown check would race on a non-renewable session.
   */
  private setupInFlightMap: Map<string, Promise<SetupClientResult>> = new Map();
  /** How often a running setup renews its leases (a field so tests can shorten it). */
  protected leaseRenewMs = SWAP_LEASE_RENEW_MS;
  /** Degraded-tier picks between selection and cutover, keyed by `clientId:newMobile`. */
  private degradedPlans: Map<string, DegradedSwapPlan> = new Map();
  /**
   * "No buffer" notices already sent this episode (`clientId:currentMobile:dead|normal`). A new
   * current mobile (any swap, a manual fix, another process) is a new episode; a swap here also
   * clears the client's keys.
   */
  private noBufferNoticeEpisodes: Set<string> = new Set();
  private clientsMap: Map<string, Client> = new Map();
  private cacheMetadata: CacheMetadata = { lastUpdated: 0, isStale: true };
  private checkInterval: NodeJS.Timeout | null = null;
  private refreshInterval: NodeJS.Timeout | null = null;
  private cleanupInterval: NodeJS.Timeout | null = null;
  private isInitialized = false;
  private isShuttingDown = false;
  private refreshPromise: Promise<void> | null = null;

  constructor(
    @InjectModel(Client.name) private readonly clientModel: Model<ClientDocument>,
    @Inject(forwardRef(() => TelegramService))
    private readonly telegramService: TelegramService,
    @Inject(forwardRef(() => BufferClientService))
    private readonly bufferClientService: BufferClientService,
    @Inject(forwardRef(() => UsersService))
    private readonly usersService: UsersService,
  ) { }

  async onModuleInit(): Promise<void> {
    try {
      await this.refreshCacheFromDatabase();
      this.startPeriodicTasks();
      this.isInitialized = true;
    } catch (e) {
      parseError(e, 'Failed to initialize Client Service')
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.isShuttingDown = true;
    try {
      if (this.checkInterval) clearInterval(this.checkInterval);
      if (this.refreshInterval) clearInterval(this.refreshInterval);
      if (this.cleanupInterval) clearInterval(this.cleanupInterval);
      if (this.refreshPromise) await this.refreshPromise;
      await connectionManager.shutdown();
      this.clientsMap.clear();
      this.lastUpdateMap.clear();
      this.setupCooldownMap.clear();
      this.setupInFlightMap.clear();
    } catch (e) {
      parseError(e, 'Error during Client Service shutdown');
    }
  }

  private startPeriodicTasks(): void {
    this.checkInterval = setInterval(async () => {
      if (this.isShuttingDown) return;
      await this.performPeriodicRefresh();
    }, CONFIG.REFRESH_INTERVAL);
    this.checkInterval.unref();

    this.refreshInterval = setInterval(() => {
      if (this.isShuttingDown) return;
      this.updateCacheMetadata();
    }, 60000);
    this.refreshInterval.unref();

    this.cleanupInterval = setInterval(() => {
      if (this.isShuttingDown) return;
      this.purgeExpiredCooldowns();
    }, CONFIG.MAP_CLEANUP_INTERVAL);
    this.cleanupInterval.unref();
  }

  private purgeExpiredCooldowns(): void {
    const now = Date.now();
    for (const [clientId, timestamp] of this.setupCooldownMap) {
      if (now > timestamp + CONFIG.COOLDOWN_PERIOD) {
        this.setupCooldownMap.delete(clientId);
      }
    }
    for (const [clientId, timestamp] of this.lastUpdateMap) {
      if (now - timestamp > CONFIG.UPDATE_CLIENT_COOLDOWN) {
        this.lastUpdateMap.delete(clientId);
      }
    }
  }

  private async performPeriodicRefresh(): Promise<void> {
    if (this.refreshPromise) {
      this.logger.debug('Refresh already in progress, skipping...');
      return;
    }
    this.refreshPromise = this.refreshCacheFromDatabase();
    try {
      await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  private updateCacheMetadata(): void {
    this.cacheMetadata.isStale = Date.now() - this.cacheMetadata.lastUpdated > CONFIG.CACHE_TTL;
  }

  private async refreshCacheFromDatabase(): Promise<void> {
    try {
      const documents = await this.executeWithRetry(() =>
        this.clientModel.find({}, { _id: 0, updatedAt: 0 }).lean().exec(),
      );
      const newClientsMap = new Map<string, Client>();
      documents.forEach((client) => newClientsMap.set(client.clientId, client));
      this.clientsMap = newClientsMap;
      this.cacheMetadata = { lastUpdated: Date.now(), isStale: false };
    } catch (e) {
      parseError(e, 'Failed to refresh clients cache from database', true);
    }
  }

  async create(createClientDto: CreateClientDto): Promise<Client> {
    const createData: CreateClientDto = {
      ...createClientDto,
      mobile: this.canonicalMobile(createClientDto.mobile),
    };
    try {
      const createdClient = await this.executeWithRetry(() => {
        const client = new this.clientModel(createData);
        return client.save();
      });
      this.clientsMap.set(createdClient.clientId, createdClient.toObject());
      // accountRoleEvents (S1, additive): the client's first main. Fire-and-forget; never throws or delays.
      this.recordRoleEvent({
        mobile: createData.mobile, clientId: createdClient.clientId, event: 'became_main', pool: 'main', by: 'cms:create',
        reason: 'client created', reasonCode: 'manual',
      });
      this.logger.log(`Client created: ${createdClient.clientId}`);
      return createdClient;
    } catch (error) {
      const errorDetails = parseError(error, `Failed to create client | mobile: ${createData.mobile}`);
      throw new BadRequestException(errorDetails.message);
    }
  }

  async findAll(): Promise<Client[]> {
    this.ensureInitialized();
    if (
      this.clientsMap.size >= CONFIG.CACHE_WARMUP_THRESHOLD &&
      !this.cacheMetadata.isStale
    ) {
      this.logger.debug(`Retrieved ${this.clientsMap.size} clients from cache`);
      return Array.from(this.clientsMap.values());
    }
    await this.refreshCacheFromDatabase();
    return Array.from(this.clientsMap.values());
  }

  async findAllMasked(): Promise<Partial<Client>[]> {
    const clients = await this.findAll();
    // `degraded` holds a mobile (fromMobile) and is internal; keep the masked shape unchanged.
    return clients.map((client) => {
      const { session, mobile, password, degraded, swapRetry, deadMain, swapLease, swappedAt, sessionChangedAt, ...maskedClient } = client as Client;
      return maskedClient;
    });
  }

  /**
   * tg-chats client directory: clientId + full mobile + last swap time, nothing else.
   * Reads Mongo with a strict projection (not the full-doc cache) so sessions/passwords never load.
   * Cached in-process for DIRECTORY_CACHE_MS.
   */
  async findDirectory(): Promise<{ items: { clientId: string; mobile: string | null; lastSwapAt: string | null }[] }> {
    const now = Date.now();
    if (this.directoryCache && now - this.directoryCache.at < ClientService.DIRECTORY_CACHE_MS) {
      return this.directoryCache.value;
    }
    const rows = await this.clientModel
      .find({}, { _id: 0, clientId: 1, mobile: 1, swappedAt: 1 })
      .sort({ clientId: 1 })
      .lean<Pick<Client, 'clientId' | 'mobile' | 'swappedAt'>[]>()
      .exec();
    const items = rows
      .map((r) => {
        const t = r.swappedAt ? new Date(r.swappedAt) : null;
        return {
          clientId: String(r.clientId),
          mobile: r.mobile ? String(r.mobile) : null,
          lastSwapAt: t && !Number.isNaN(t.getTime()) ? t.toISOString() : null,
        };
      })
      .sort((a, b) => (a.clientId < b.clientId ? -1 : a.clientId > b.clientId ? 1 : 0));
    const value = { items };
    this.directoryCache = { at: now, value };
    return value;
  }

  private static readonly DIRECTORY_CACHE_MS = 30_000;
  private directoryCache: { at: number; value: { items: { clientId: string; mobile: string | null; lastSwapAt: string | null }[] } } | null = null;

  async findOneMasked(clientId: string): Promise<Partial<Client>> {
    const client = await this.findOne(clientId, true);
    const { session, mobile, password, degraded, swapRetry, deadMain, swapLease, swappedAt, sessionChangedAt, ...maskedClient } = client as Client;
    return maskedClient;
  }

  async findAllObject(): Promise<Record<string, Client>> {
    const clients = await this.findAll();
    return clients.reduce((acc, client) => {
      acc[client.clientId] = client;
      return acc;
    }, {} as Record<string, Client>);
  }

  async findAllMaskedObject(query?: SearchClientDto): Promise<Record<string, Partial<Client>>> {
    const filteredClients = query ? await this.search(query) : await this.findAll();
    return filteredClients.reduce((acc, client) => {
      const { session, mobile, password, degraded, swapRetry, deadMain, swapLease, swappedAt, sessionChangedAt, ...maskedClient } = client as Client;
      acc[client.clientId] = { clientId: client.clientId, ...maskedClient };
      return acc;
    }, {} as Record<string, Partial<Client>>);
  }

  async refreshMap(): Promise<void> {
    this.logger.log('Manual cache refresh requested');
    await this.refreshCacheFromDatabase();
  }

  async findOne(clientId: string, throwErr: boolean = true): Promise<Client | null> {
    this.ensureInitialized();
    const cachedClient = this.clientsMap.get(clientId);
    if (cachedClient) return cachedClient;
    const client = await this.executeWithRetry(() =>
      this.clientModel.findOne({ clientId }, { _id: 0, updatedAt: 0 }).lean().exec(),
    );
    if (!client && throwErr) {
      throw new NotFoundException(`Client with ID "${clientId}" not found`);
    }
    if (client) this.clientsMap.set(clientId, client);
    return client;
  }

  async update(clientId: string, updateClientDto: UpdateClientDto): Promise<Client> {
    this.ensureInitialized();
    // clientId is a stable identity used by running workers, related collections and
    // the clientsMap key. A rename here would strand those readers under the old ID.
    const requestedClientId = (updateClientDto as { clientId?: unknown }).clientId;
    if (requestedClientId !== undefined && requestedClientId !== clientId) {
      throw new BadRequestException('Cannot rename clientId through a client update');
    }
    // Guard the active session against blank/whitespace overwrites. Mongoose `required`
    // treats a whitespace-only string as present, so without this a stray update with
    // session '' or '   ' would silently destroy the live (non-renewable) session =>
    // permanent account loss. session is non-renewable; never let it be cleared via update.
    if (updateClientDto.session !== undefined &&
        (updateClientDto.session === null || !String(updateClientDto.session).trim())) {
      throw new BadRequestException('Cannot update client with a blank session');
    }
    try {
      const cleanUpdateDto: Mutable<UpdateClientDto> = this.cleanUpdateObject(updateClientDto);
      if (cleanUpdateDto.mobile !== undefined) {
        cleanUpdateDto.mobile = this.canonicalMobile(cleanUpdateDto.mobile);
      }
      await this.notifyClientUpdate(clientId);
      // A manual mobile change installs an account the degraded marker does not describe: drop the
      // marker (unless this update sets one itself), or the upgrade job would swap that account out.
      // The dead-main evidence describes the old mobile / old session only: a new mobile or a new
      // session (a manual re-login: the account was fixed) drops it, or rescue would retire a healthy main.
      let clientUpdate: Record<string, unknown> = { $set: cleanUpdateDto };
      let newMainMobile: string | null = null;
      let oldMainMobile: string | null = null;
      if (cleanUpdateDto.mobile !== undefined || cleanUpdateDto.session !== undefined) {
        const current = await this.clientModel.findOne({ clientId }, { mobile: 1, session: 1, degraded: 1, deadMain: 1, swappedAt: 1, sessionChangedAt: 1 })
          .lean<Pick<Client, 'mobile' | 'session' | 'degraded' | 'deadMain' | 'swappedAt' | 'sessionChangedAt'>>().exec();
        const mobileChanged = !!current && cleanUpdateDto.mobile !== undefined && this.canonicalMobile(current.mobile) !== cleanUpdateDto.mobile;
        const sessionChanged = !!current && cleanUpdateDto.session !== undefined && current.session !== cleanUpdateDto.session;
        if (mobileChanged) {
          newMainMobile = cleanUpdateDto.mobile as string;
          oldMainMobile = current!.mobile ?? null;
        }
        const unset: Record<string, ''> = {};
        if (mobileChanged && current!.degraded && (cleanUpdateDto as { degraded?: unknown }).degraded === undefined) {
          unset.degraded = '';
          this.logger.warn(`[${clientId}] Mobile changed by update; clearing the degraded marker (tier ${current!.degraded.tier})`);
        }
        if ((mobileChanged || sessionChanged) && current!.deadMain && (cleanUpdateDto as { deadMain?: unknown }).deadMain === undefined) {
          unset.deadMain = '';
          this.logger.warn(`[${clientId}] ${mobileChanged ? 'Mobile' : 'Session'} changed by update; clearing the dead-main report`);
        }
        // A new session opens the late-report window like a cutover: the running tg-aut
        // process still holds the old session until its restart. A session-only fix keeps the mobile,
        // so reportedMobile cannot tell the old process from the restarted one: sessionChangedAt holds
        // those reports for the window too (screenSetupReport).
        // Owner 2026-11-19: swappedAt is the last cutover only. A mobile change is one (stamped here); a
        // session-only fix is not and keeps swappedAt, so the refill pass's 24 h rule still sees the real swap.
        const extraSet: Record<string, unknown> = {};
        if (mobileChanged) {
          extraSet.swappedAt = new Date();
          unset.sessionChangedAt = '';
        } else if (sessionChanged && isSessionOnlyStamp(current!)) {
          // Legacy pair (pre-2026-11-19 session-only stamp, swappedAt = sessionChangedAt): its swappedAt is not a
          // swap. Advance both together so readers (refill 24 h rule, tg-aut parked boot fallback) still see
          // session-only, never a fresh cutover at the old time.
          const at = new Date();
          extraSet.swappedAt = at;
          extraSet.sessionChangedAt = at;
          this.logger.log(`client-update kind=session_refresh swappedAt=legacy_session_only client=${clientId}`);
        } else if (sessionChanged) {
          extraSet.sessionChangedAt = new Date();
          const keptMs = current!.swappedAt ? new Date(current!.swappedAt).getTime() : NaN;
          this.logger.log(`client-update kind=session_refresh swappedAt=kept client=${clientId} hoursSinceSwap=${Number.isFinite(keptMs) ? ((Date.now() - keptMs) / 3_600_000).toFixed(1) : 'none'}`);
        }
        if (Object.keys(unset).length || Object.keys(extraSet).length) {
          clientUpdate = { $set: { ...cleanUpdateDto, ...extraSet }, ...(Object.keys(unset).length ? { $unset: unset } : {}) };
        }
      }
      const updatedClient = await this.executeWithRetry(() =>
        this.clientModel
          .findOneAndUpdate(
            { clientId },
            clientUpdate,
            { returnDocument: 'after', runValidators: true },
          )
          .lean()
          .exec(),
      );
      if (!updatedClient) {
        throw new NotFoundException(`Client with ID "${clientId}" not found`);
      }
      this.clientsMap.set(clientId, updatedClient);
      this.performPostUpdateTasks(updatedClient);
      if (newMainMobile) {
        // Parked responder (tg-platform design 2026-11-05 §7.3.1, P2): a manual mobile change installs a new
        // main too, so stop its open parking episode and ask a parked holder to yield. NOT awaited (unlike
        // updateClientSession, which awaits it because it restarts tg-aut via deployKey right after):
        // update() restarts nothing, so there is no restart to order against, and blocking this HTTP call
        // for up to the 20 s wait would gain nothing. The restarted tg-aut's own live acquire also asks a
        // parked holder to yield and waits for it. prepareNewMainForLive never throws; the catch is a backstop.
        void this.prepareNewMainForLive(clientId, newMainMobile).catch(() => undefined);
        // accountRoleEvents (S1, additive): fire-and-forget; never throws or delays this call. oldMainMobile comes from
        // the pre-read above: update() returns the AFTER doc, so a cutover landing between that read and this write
        // would make swapped_out name the wrong account (known gap, design S1 review fixes; rare: admin call).
        this.recordMainChangeEvents(clientId, oldMainMobile, newMainMobile, 'cms:manual-update', 'manual update', null, randomUUID(), 'manual');
      }
      this.logger.log(`Client updated: ${clientId}`);
      return updatedClient;
    } catch (error) {
      const errorDetails = parseError(error, `Failed to update client ${clientId} | mobile: ${updateClientDto.mobile || 'N/A'}`);
      throw new BadRequestException(errorDetails.message);
    }
  }

  /**
   * Sets clients.qrId only while it still holds `expected` (UPI accounts job, upi-accounts.service.ts). Returns false
   * when the client is gone or its qrId changed meanwhile. Same cache and external-map refresh as update(); no
   * per-client notice (the caller sends one notice per batch). Ids are never logged.
   */
  async setQrIdIf(clientId: string, expected: string | null, qrId: string): Promise<boolean> {
    this.ensureInitialized();
    if (typeof qrId !== 'string' || !qrId.trim()) throw new BadRequestException('qrId must be a non-empty string');
    const filter: Record<string, unknown> = expected
      ? { clientId, qrId: expected }
      : { clientId, $or: [{ qrId: { $exists: false } }, { qrId: null }, { qrId: '' }] };
    const updated = await this.executeWithRetry(() =>
      this.clientModel.findOneAndUpdate(filter, { $set: { qrId } }, { returnDocument: 'after' }).lean().exec(),
    );
    if (!updated) return false;
    this.clientsMap.set(clientId, updated as Client);
    this.performPostUpdateTasks(updated as Client);
    this.logger.log(`client-update kind=qr_set client=${clientId}`);
    return true;
  }

  async search(filter: ClientSearchFilter | ClientMongoQuery): Promise<Client[]> {
    try {
      const workingFilter = this.processTextSearchFields({ ...filter });
      return this.executeWithRetry(() => this.clientModel.find(workingFilter).lean().exec());
    } catch (error) {
      const errorDetails = parseError(error, `Failed to search clients with filter ${JSON.stringify(filter)}`);
      throw new InternalServerErrorException(errorDetails.message);
    }
  }

  private ensureInitialized(): void {
    if (!this.isInitialized) {
      throw new Error('Service not initialized. Please wait for initialization to complete.');
    }
  }

  private cleanUpdateObject(updateDto: UpdateClientDto): UpdateClientDto {
    const cleaned = { ...updateDto };
    delete (cleaned as Partial<{ _id: unknown }>)._id;
    return cleaned;
  }

  private canonicalMobile(mobile: string): string {
    try {
      return canonicalizeMobile(mobile);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(message);
    }
  }

  private async notifyClientUpdate(clientId: string): Promise<void> {
    await this.notify({ title: 'Updating client', fields: [{ label: 'Client ID', value: clientId }] });
  }

  private async notify(message: RichNotificationInput): Promise<void> {
    try {
      await sendBotNotice('notif', message, { timeout: 5000 });
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger.warn('Failed to send notification', errorMessage);
    }
  }

  private performPostUpdateTasks(updatedClient: Client): void {
    setImmediate(async () => {
      try {
        await this.refreshExternalMaps();
      } catch (error) {
        parseError(error, 'Failed to refresh external maps after client update');
      }
    });
  }

  private async refreshExternalMaps(): Promise<void> {
    await Promise.allSettled([
      fetchWithTimeout(`${process.env.uptimeChecker}/refreshmap`, { timeout: 5000 }),
      fetchWithTimeout(`${process.env.uptimebot}/refreshmap`, { timeout: 5000 }),
    ]);
    this.logger.debug('External maps refreshed');
  }

  private processTextSearchFields(filter: ClientSearchFilter | ClientMongoQuery): ClientMongoQuery {
    const nextFilter: ClientMongoQuery = { ...(filter as ClientMongoQuery) };
    if (typeof nextFilter.mobile === 'string' && nextFilter.mobile) {
      nextFilter.mobile = this.canonicalMobile(nextFilter.mobile);
    }
    const textFields = ['name', 'clientId', 'username'];
    textFields.forEach((field) => {
      const value = nextFilter[field];
      if (typeof value === 'string' && value) {
        nextFilter[field] = { $regex: new RegExp(this.escapeRegex(value), 'i') };
      }
    });
    return nextFilter;
  }

  private escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private async executeWithRetry<T>(operation: () => Promise<T>, retries = CONFIG.MAX_RETRIES): Promise<T> {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        return await operation();
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Operation failed on attempt ${attempt}/${retries}`, errorMessage);
        if (attempt === retries) throw error;
        const delay = CONFIG.RETRY_DELAY * Math.pow(2, attempt - 1);
        await this.sleep(delay);
      }
    }
    throw new Error('All retry attempts failed');
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  getServiceStatus(): {
    isInitialized: boolean;
    cacheSize: number;
    lastCacheUpdate: Date;
    isCacheStale: boolean;
    isShuttingDown: boolean;
  } {
    return {
      isInitialized: this.isInitialized,
      cacheSize: this.clientsMap.size,
      lastCacheUpdate: new Date(this.cacheMetadata.lastUpdated),
      isCacheStale: this.cacheMetadata.isStale,
      isShuttingDown: this.isShuttingDown,
    };
  }

  async getCacheStatistics(): Promise<{
    totalClients: number;
    cacheHitRate: number;
    lastRefresh: Date;
    memoryUsage: number;
  }> {
    const totalClients = await this.clientModel.countDocuments().exec();
    return {
      totalClients,
      cacheHitRate: this.clientsMap.size > 0 ? (this.clientsMap.size / totalClients) * 100 : 0,
      lastRefresh: new Date(this.cacheMetadata.lastUpdated),
      memoryUsage: process.memoryUsage().heapUsed / 1024 / 1024,
    };
  }

  async setupClient(clientId: string, setupClientQueryDto: SetupClientQueryDto): Promise<SetupClientResult> {
    const screen = await this.screenSetupReport(clientId, setupClientQueryDto);
    if (screen.answer) return screen.answer;
    // A pinned ?mobile= call is an operator choice, not tg-aut evidence about the live session.
    if (screen.mobile && !setupClientQueryDto?.mobile) {
      await this.recordDeadMainReport(clientId, screen.mobile, setupClientQueryDto?.reason);
    }
    return this.runSetup(clientId, setupClientQueryDto, {});
  }

  /**
   * HTTP /setupClient only (job passes call runSetup). A report is about the mobile tg-aut runs on,
   * which after a cutover may no longer be the client's main:
   *  - reportedMobile present and not clients.mobile: stale_report, nothing done (no swap, no deadMain);
   *  - reportedMobile absent (old bundle), a reason given, no pinned mobile, and a cutover less than
   *    SWAP_REPORT_GRACE_MS ago: answered 'cooldown' (old bundles know it) and nothing done.
   * Returns the mobile the report is about (the screened main) for the deadMain write.
   */
  private async screenSetupReport(
    clientId: string,
    dto: SetupClientQueryDto,
  ): Promise<{ answer?: SetupClientResult; mobile?: string }> {
    let current: Pick<Client, 'mobile' | 'swappedAt' | 'sessionChangedAt'> | null;
    try {
      current = await this.clientModel.findOne({ clientId }, { mobile: 1, swappedAt: 1, sessionChangedAt: 1 })
        .lean<Pick<Client, 'mobile' | 'swappedAt' | 'sessionChangedAt'>>().exec();
    } catch (error) {
      this.logger.warn(`[${clientId}] Could not screen the setupClient report: ${parseError(error, '', false).message}`);
      return {};
    }
    if (!current?.mobile) return {}; // runSetup answers client_not_found
    let reported: string | undefined;
    if (dto?.reportedMobile) {
      try {
        reported = canonicalizeMobile(String(dto.reportedMobile));
      } catch {
        this.logger.warn(`[${clientId}] Unparseable reportedMobile ${last4(String(dto.reportedMobile))}; treated as absent`);
      }
    }
    const main = current.mobile;
    let mainCanonical = main;
    try { mainCanonical = canonicalizeMobile(main); } catch { /* compare as stored */ }
    if (reported) {
      if (reported === mainCanonical) {
        // Same mobile, but the session was just replaced by update(): this may be the process still
        // on the old session. Held for the window; a genuinely dead new session retries past it.
        const fixedAtMs = current.sessionChangedAt ? new Date(current.sessionChangedAt).getTime() : 0;
        const fixLeftMs = fixedAtMs + SWAP_REPORT_GRACE_MS - Date.now();
        if (dto?.reason && !dto?.mobile && fixedAtMs && fixLeftMs > 0) {
          this.logger.warn(`[${clientId}] setupClient report for the main ${Math.round((Date.now() - fixedAtMs) / 1000)}s after a session change; ignored (may be the process on the old session)`, { reason: dto.reason });
          this.logger.log(swapCandidateLogLine('result', clientId, { status: 'cooldown', cause: 'session_changed', cooldownRemainingMs: fixLeftMs }));
          return {
            answer: {
              status: 'cooldown',
              swapped: false,
              clientId,
              message: 'Client session was just changed; a report from the process on the old session is ignored',
              cooldownRemainingMs: fixLeftMs,
            },
          };
        }
        return { mobile: main };
      }
      this.logger.warn(`[${clientId}] Stale setupClient report for ${last4(reported)}; client now runs ${last4(main)}. Ignored`, { reason: dto?.reason });
      return {
        answer: {
          status: 'stale_report',
          swapped: false,
          clientId,
          message: `Report is for a mobile that is no longer this client's main (now ${last4(main)}); nothing done`,
          existingMobile: main,
        },
      };
    }
    // The window opens on a cutover (swappedAt) or a session-only change (sessionChangedAt): both leave a
    // process running on what it replaced until its restart.
    const swappedAtMs = Math.max(
      current.swappedAt ? new Date(current.swappedAt).getTime() : 0,
      current.sessionChangedAt ? new Date(current.sessionChangedAt).getTime() : 0,
    ) || 0;
    const graceLeftMs = swappedAtMs + SWAP_REPORT_GRACE_MS - Date.now();
    if (dto?.reason && !dto?.mobile && swappedAtMs && graceLeftMs > 0) {
      this.logger.warn(`[${clientId}] setupClient report without reportedMobile ${Math.round((Date.now() - swappedAtMs) / 1000)}s after a cutover or session change; ignored (may be the replaced process)`, { reason: dto.reason });
      this.logger.log(swapCandidateLogLine('result', clientId, { status: 'cooldown', cause: 'report_grace', cooldownRemainingMs: graceLeftMs }));
      return {
        answer: {
          status: 'cooldown',
          swapped: false,
          clientId,
          message: 'Client was just swapped; a report without reportedMobile may come from the replaced process and is ignored',
          cooldownRemainingMs: graceLeftMs,
        },
      };
    }
    return { mobile: main };
  }

  /**
   * /setupClient with a dead reason comes from tg-aut, the only process on the live session: the
   * one piece of evidence the rescue pass acts on. Stored on clients.deadMain for the screened main
   * (the write is guarded on it, so a cutover in between writes nothing), `at` = this report.
   * CMS-side errors (users / pool rows) describe the backup session and are never used for rescue.
   */
  private async recordDeadMainReport(clientId: string, mobile: string, reason?: string): Promise<void> {
    if (!reason || !isDeadSwapReason(reason) || reason.startsWith(DEAD_MAIN_RESCUE_REASON)) return;
    const trimmedReason = reason.substring(0, 200);
    try {
      // Preserve existing deadMain.at when the same mobile is already recorded so repeated
      // /setupClient retries do not keep pushing out the 35-min rescue timer.
      const preserved = await this.clientModel.updateOne(
        { clientId, mobile, 'deadMain.mobile': mobile, 'deadMain.at': { $exists: true, $ne: null } },
        { $set: { 'deadMain.reason': trimmedReason } },
      ).exec();
      if (preserved && typeof preserved.matchedCount === 'number' && preserved.matchedCount > 0) {
        return;
      }
      await this.clientModel.updateOne(
        { clientId, mobile },
        { $set: { deadMain: { mobile, reason: trimmedReason, at: new Date() } } },
      ).exec();
    } catch (error) {
      this.logger.warn(`[${clientId}] Could not record the dead-main report: ${parseError(error, '', false).message}`);
    }
  }

  private async runSetup(
    clientId: string,
    setupClientQueryDto: SetupClientQueryDto,
    internal: SetupInternalOptions,
  ): Promise<SetupClientResult> {
    this.logger.log(`Received New Client Request for - ${clientId}`);
    if (!toBoolean(process.env.AUTO_CLIENT_SETUP)) {
      this.logger.log('Auto client setup disabled');
      return {
        status: 'disabled',
        swapped: false,
        clientId,
        message: 'Auto client setup is disabled',
      };
    }
    if (!this.canSetupClient(clientId)) {
      const cooldownRemainingMs = Math.max(
        0,
        (this.setupCooldownMap.get(clientId) || 0) + CONFIG.COOLDOWN_PERIOD - Date.now(),
      );
      this.logger.log(
        `Profile Setup Recently tried for ${clientId}, wait ::`,
        getReadableTimeDifference(this.setupCooldownMap.get(clientId)!),
      );
      this.logger.log(swapCandidateLogLine('result', clientId, { status: 'cooldown', cause: 'recent_swap', cooldownRemainingMs }));
      return {
        status: 'cooldown',
        swapped: false,
        clientId,
        message: 'Client setup is on cooldown',
        cooldownRemainingMs,
      };
    }
    const inFlight = this.setupInFlightMap.get(clientId);
    if (inFlight) {
      this.logger.warn(`[${clientId}] Setup already in progress; joining the existing request`);
      return inFlight;
    }

    let setupPromise!: Promise<SetupClientResult>;
    // Registered synchronously (before any await) so in-process callers join this run.
    setupPromise = this.runLeasedSetup(clientId, setupClientQueryDto, internal)
      .finally(() => {
        // Do not let an older promise remove a newer request should this method
        // ever be extended to replace entries rather than coalesce them.
        if (this.setupInFlightMap.get(clientId) === setupPromise) {
          this.setupInFlightMap.delete(clientId);
        }
      });
    this.setupInFlightMap.set(clientId, setupPromise);
    return setupPromise;
  }

  /**
   * Cross-process exclusivity between setupClient runs: the cms job and the ums / ums-test HTTP
   * processes share Mongo but not memory. clients.swapLease is taken atomically before any probe or
   * connection, renewed every SWAP_LEASE_RENEW_MS while the run lasts, and released in finally (TTL
   * SWAP_LEASE_TTL_MS frees a crashed holder); the run's probe leases go with it. Only setupClient
   * paths take these leases; other paths that connect sessions use their own in-process guards.
   */
  private async runLeasedSetup(
    clientId: string,
    setupClientQueryDto: SetupClientQueryDto,
    internal: SetupInternalOptions,
  ): Promise<SetupClientResult> {
    const leaseOwner = `${os.hostname()}:${process.pid}:${randomUUID()}`;
    const now = new Date();
    const leased = await this.clientModel.findOneAndUpdate(
      { clientId, ...leaseFreeFilter('swapLease', now) },
      { $set: { swapLease: { owner: leaseOwner, until: new Date(now.getTime() + SWAP_LEASE_TTL_MS) } } },
      { projection: { _id: 1 } },
    ).lean().exec();
    if (!leased) {
      const holder = await this.clientModel.findOne({ clientId }, { swapLease: 1 }).lean<Pick<Client, 'swapLease'>>().exec();
      if (holder) {
        const untilMs = holder.swapLease?.until ? new Date(holder.swapLease.until).getTime() : now.getTime();
        this.logger.warn(`[${clientId}] Setup already in progress in another CMS process (${holder.swapLease?.owner}); not started`);
        const cooldownRemainingMs = Math.min(CONFIG.COOLDOWN_PERIOD, Math.max(0, untilMs - now.getTime()));
        this.logger.log(swapCandidateLogLine('result', clientId, { status: 'cooldown', cause: 'lease_held', cooldownRemainingMs }));
        return {
          status: 'cooldown',
          swapped: false,
          clientId,
          message: 'Client setup is in progress in another CMS process',
          cooldownRemainingMs,
        };
      }
      // No such client: handleSetupClient answers client_not_found.
      return this.handleSetupClient(clientId, setupClientQueryDto, internal);
    }
    // Renew while running, so a long run (backup-session creation, slow connects) keeps its leases;
    // a crashed process stops renewing and its leases expire after SWAP_LEASE_TTL_MS.
    const renewal = setInterval(() => { void this.renewSetupLeases(clientId, leaseOwner); }, this.leaseRenewMs);
    renewal.unref?.();
    try {
      if (internal.refillSnapshot && await this.refillTargetStale(clientId, internal.refillSnapshot)) {
        return { status: 'stale_main', swapped: false, clientId, message: 'Refill target changed since the sweep snapshot' };
      }
      return await this.handleSetupClient(clientId, setupClientQueryDto, { ...internal, leaseOwner });
    } finally {
      clearInterval(renewal);
      try {
        await this.clientModel.updateOne({ clientId, 'swapLease.owner': leaseOwner }, { $unset: { swapLease: '' } }).exec();
        await this.bufferClientService.releaseProbeLeases(leaseOwner);
      } catch (error) {
        this.logger.warn(`[${clientId}] Lease release failed (expires in ${SWAP_LEASE_TTL_MS / 60_000} min): ${parseError(error, '', false).message}`);
      }
    }
  }

  /**
   * Codex P1b (2026-11-19): the refill sweep decides on a snapshot read before rescue / upgrade ran. Inside
   * the swap lease (no other setupClient can cut over now), re-read the client and re-run the refill rules on
   * the fresh row: a different main, a new cutover, a limit that is gone or now short means the decision is
   * stale. One `pool-refill kind=skip reason=stale_main` line; the retry episode is left alone.
   */
  private async refillTargetStale(clientId: string, snapshot: { mobile: string; swappedAtMs: number }): Promise<boolean> {
    const fresh = await this.clientModel.findOne({ clientId }).lean<Client>().exec();
    if (!fresh) return false; // handleSetupClient answers client_not_found
    const now = Date.now();
    let detail: string | null = null;
    let health: { spamStatus: string | null; limitedUntilMs: number | null } = { spamStatus: null, limitedUntilMs: null };
    if (this.canonicalMobile(fresh.mobile) !== this.canonicalMobile(snapshot.mobile)) detail = 'mobile_changed';
    else if (toTimeMs(fresh.swappedAt) !== snapshot.swappedAtMs) detail = 'swapped';
    else {
      const state = await this.readMainState(fresh);
      health = state.health;
      const skip = state.limited ? poolRefillSkip(fresh, state.health, now) : null;
      if (!state.limited) detail = 'limit_gone';
      else if (skip) detail = skip === 'skipped_recent_swap' ? 'recent_swap' : 'short_limit';
    }
    if (!detail) return false;
    this.logger.log(poolRefillLogLine('skip', clientId, 'stale_main', fresh, health, now, `detail=${detail}`));
    return true;
  }

  private async renewSetupLeases(clientId: string, leaseOwner: string): Promise<void> {
    const until = new Date(Date.now() + SWAP_LEASE_TTL_MS);
    try {
      await this.clientModel.updateOne({ clientId, 'swapLease.owner': leaseOwner }, { $set: { 'swapLease.until': until } }).exec();
      await this.bufferClientService.renewProbeLeases(leaseOwner, until);
    } catch (error) {
      this.logger.warn(`[${clientId}] Lease renewal failed: ${parseError(error, '', false).message}`);
    }
  }

  private canSetupClient(clientId: string): boolean {
    const lastSetup = this.setupCooldownMap.get(clientId) || 0;
    return Date.now() > lastSetup + CONFIG.COOLDOWN_PERIOD;
  }

  private async handleSetupClient(
    clientId: string,
    setupClientQueryDto: SetupClientQueryDto,
    internal: SetupInternalOptions = {},
  ): Promise<SetupClientResult> {
    // NOTE: the cooldown is intentionally NOT set here. It is set only once a real swap actually
    // proceeds (a safe buffer candidate was found) — see below. Setting it up-front meant a
    // "no buffer available" run (e.g. all of a client's buffers are temporarily cooling down on
    // availableDate) still burned the full 4-min cooldown, blocking every retry for 4 minutes even
    // though nothing happened. That made a frozen client un-swappable long after buffers freed up.
    const existingClient = await this.findOne(clientId, false);
    if (!existingClient) {
      this.logger.error(`Client not found: ${clientId}`);
      return {
        status: 'client_not_found',
        swapped: false,
        clientId,
        message: `Client not found: ${clientId}`,
      };
    }
    const existingClientMobile = existingClient.mobile;
    this.logger.log('setupClientQueryDto:', setupClientQueryDto);
    const today = ClientHelperUtils.getTodayDateString();
    const permanentReplacement = this.isPermanentReplacementReason(setupClientQueryDto.reason);
    const upgradeFromTier = internal.upgradeFromTier;
    const dead = !upgradeFromTier && isDeadSwapReason(setupClientQueryDto.reason);
    // Owner 2026-11-21: a promo-health / ban-gate swap (alive main) may borrow a same-persona sibling spare
    // (tier 2 rules) when its own pool has none; it and the pool refill only ever take a SpamBot-clean account.
    const promoHealth = !upgradeFromTier && !dead && isPromoHealthSwapReason(setupClientQueryDto.reason);
    const cleanOnly = !upgradeFromTier && !dead && isCleanOnlySwapReason(setupClientQueryDto.reason);
    const tier1Accept: SwapProbeAcceptance = cleanOnly ? { requireClean: true } : {};
    // Degraded tiers: only for a DEAD live account (or an upgrade run, which only moves UP), never
    // when the caller pinned a mobile. A promo-health swap gets the sibling tier only (never 3 / 4:
    // limited / harsh). DEGRADED_SWAP_TIERS is read now, so a config change applies to the next request.
    const configuredTiers = parseDegradedSwapTiers();
    const degradedTiers: DegradedTier[] = setupClientQueryDto.mobile
      ? []
      : upgradeFromTier
        ? configuredTiers.filter((tier) => tier < upgradeFromTier)
        : dead ? configuredTiers : promoHealth ? configuredTiers.filter((tier) => tier === 2) : [];
    if (promoHealth && !setupClientQueryDto.mobile && !degradedTiers.includes(2)) {
      this.logger.log(swapCandidateLogLine('tier', clientId, { tier: 'sibling', result: 'off', cause: 'DEGRADED_SWAP_TIERS' }));
    }
    // Never a candidate: the current main, any mobile in an in-flight setup (this process), and any
    // other client's current main. Two siblings racing for one spare cannot both take it.
    const busyMobiles = await this.busyCandidateMobiles(clientId, existingClientMobile);
    const baseCandidateQuery: Omit<ClientMongoQuery, 'availableDate'> = this.buildEligibleBufferQuery(
      clientId,
      setupClientQueryDto.mobile ? { $eq: setupClientQueryDto.mobile, $nin: busyMobiles } : { $nin: busyMobiles },
    );
    const parkedScan: ParkedOpenScan = {}; // one open parked-episode read per swap, shared by every tier's budget
    const newProbeBudget = (): SetupProbeBudget => ({
      clientId, remaining: MAX_SETUP_PROBES, spentMs: 0, skipped: [], parkedScan,
      ...(dead ? {} : { backupCap: true }),
      ...(internal.leaseOwner ? { leaseOwner: internal.leaseOwner } : {}),
      ...(internal.jobPass ? { jobPass: true } : {}),
    });
    const probeBudget = newProbeBudget();
    // The permanent-replacement fallback scan gets its own budget so an exhausted due-scan budget
    // cannot retire the existing account before the fallback has probed anything.
    let fallbackBudget: SetupProbeBudget | undefined;
    const dueCandidateQuery: ClientMongoQuery = {
      ...baseCandidateQuery,
      availableDate: { $lte: today },
    };
    // Reader R3 of the account split (S2): the query keeps today's spam filter; behind ACCOUNT_HEALTH_READ the scanned
    // rows get a drop-only accountHealth re-check (off = the rows as scanned, no extra read).
    const r3Mode = accountFacetReadMode('health', 'R3');
    const dueScanned = await this.bufferClientService.executeQuery(dueCandidateQuery, { availableDate: 1, createdAt: 1 }, SETUP_SCAN_LIMIT);
    const candidateBufferClients = r3Mode === 'off' ? dueScanned : await this.recheckSpamEligible(r3Mode, dueScanned);
    this.logger.info(
      `[${clientId}] Setup candidate scan completed`,
      { existingMobile: maskMobile(existingClientMobile), candidateCount: candidateBufferClients.length, query: dueCandidateQuery },
    );
    let newBufferClient = await this.pickMainCandidate('own', candidateBufferClients, existingClient.session, probeBudget, tier1Accept);
    let usedFutureAvailableFallback = false;
    this.logger.log(swapCandidateLogLine('tier', clientId, {
      tier: 'own', result: newBufferClient ? 'found' : 'none', scanned: dueScanned.length, limit: SETUP_SCAN_LIMIT,
      ...(cleanOnly ? { cleanOnly: true } : {}), ...(probeBudget.moreCandidatesPending ? { pending: true } : {}),
    }));

    // A permanent Telegram failure means the current main account cannot safely serve users.
    // Preserve the normal availability gate for every ordinary replacement, but when no due
    // candidate passes the session-safety checks, take the earliest otherwise-safe future buffer.
    // This remains deliberately server-authorized from the canonical reason classifier; callers
    // cannot opt in with a query flag, and the candidate keeps every other readiness invariant.
    if (!newBufferClient && permanentReplacement) {
      const futureCandidateQuery: ClientMongoQuery = {
        ...baseCandidateQuery,
        availableDate: { $gt: today },
      };
      const futureScanned = await this.bufferClientService.executeQuery(
        futureCandidateQuery,
        { availableDate: 1, createdAt: 1 },
        SETUP_SCAN_LIMIT,
      );
      const triedDueMobiles = new Set(candidateBufferClients.map((c) => c.mobile));
      const futureCandidateBufferClients = (r3Mode === 'off' ? futureScanned : await this.recheckSpamEligible(r3Mode, futureScanned))
        .filter((c) => !triedDueMobiles.has(c.mobile));
      fallbackBudget = newProbeBudget();
      // Rescue tier: an open parked episode does not exclude (P4 verification fix 2).
      newBufferClient = await this.pickMainCandidate('own_future', futureCandidateBufferClients, existingClient.session, fallbackBudget, tier1Accept, 'allow');
      usedFutureAvailableFallback = !!newBufferClient;
      this.logger.log(swapCandidateLogLine('tier', clientId, {
        tier: 'own_future', result: newBufferClient ? 'found' : 'none', scanned: futureScanned.length, limit: SETUP_SCAN_LIMIT,
      }));
      this.logger.warn(`[${clientId}] Permanent replacement fallback scan completed`, {
        existingMobile: maskMobile(existingClientMobile),
        reason: setupClientQueryDto.reason,
        candidateCount: futureCandidateBufferClients.length,
        selected: newBufferClient?.mobile,
        query: futureCandidateQuery,
      });
    }
    // Degraded fallback: only once tier 1 is truly empty. If tier 1 still has unprobed candidates
    // (probe budget ran out), answer no_candidate + moreCandidatesPending instead so the caller's
    // retry reaches them before anything worse is taken.
    let degradedBudget: SetupProbeBudget | undefined;
    let degradedPlan: DegradedSwapPlan | null = null;
    const tier1Pending = !!(probeBudget.moreCandidatesPending || fallbackBudget?.moreCandidatesPending);
    if (!newBufferClient && degradedTiers.length && tier1Pending) {
      this.logger.log(swapCandidateLogLine('tier', clientId, { tier: degradedTiers.join(','), result: 'not_tried', cause: 'own_pending' }));
    }
    const siblingTried = promoHealth && !newBufferClient && degradedTiers.length > 0 && !tier1Pending;
    if (!newBufferClient && degradedTiers.length && !tier1Pending) {
      // Promo-health: own and sibling tiers share ONE probe budget (3 probes / 45 s per request, inside tg-aut's fetch window).
      degradedBudget = promoHealth ? probeBudget : newProbeBudget();
      const pick = await this.findDegradedCandidate(existingClient, degradedTiers, degradedBudget, today, busyMobiles, cleanOnly);
      if (pick) {
        newBufferClient = pick.candidate;
        const previous = existingClient.degraded;
        // The marker comes from what the probe said, not from the tier the pick was found in.
        const marker = markerTierFromVerdict(pick.tier, pick.candidate.spamStatus);
        degradedPlan = {
          clientId,
          pickTier: pick.tier,
          markerTier: marker === 1 ? null : marker,
          // An upgrade keeps the episode's original dead reason and start time.
          reason: (upgradeFromTier && previous?.reason) || setupClientQueryDto.reason || 'unknown',
          since: (upgradeFromTier && previous?.since) ? new Date(previous.since) : new Date(),
          fromMobile: existingClientMobile,
          limitedUntil: marker === 3 ? (pick.candidate.limitedUntil ?? null) : null,
          ...(pick.fromClientId ? { fromClientId: pick.fromClientId } : {}),
        };
      }
      this.logger.warn(`[${clientId}] Degraded swap scan completed`, {
        existingMobile: maskMobile(existingClientMobile),
        reason: setupClientQueryDto.reason,
        tiers: degradedTiers,
        selected: newBufferClient?.mobile,
        pickTier: degradedPlan?.pickTier,
        markerTier: degradedPlan?.markerTier,
      });
    }
    if (!newBufferClient) {
      let existingRetired = false;
      if (upgradeFromTier) {
        // Upgrade run: the current degraded account is alive and keeps serving. Nothing to say.
        this.logger.log(`[${clientId}] No better-tier buffer for degraded client (tier ${upgradeFromTier})`);
        this.logger.log(swapCandidateLogLine('result', clientId, { status: 'no_candidate', cause: 'upgrade' }));
        return {
          status: 'no_candidate',
          swapped: false,
          clientId,
          existingMobile: existingClientMobile,
          degraded: true,
          message: `No buffer better than degraded tier ${upgradeFromTier}`,
        };
      }
      if (permanentReplacement) {
        this.logger.warn(`[${clientId}] No replacement buffer available, but setup reason is permanent; marking existing mobile inactive`, {
          existingMobile: maskMobile(existingClientMobile),
          reason: setupClientQueryDto.reason,
        });
        // Idempotent: an already retired main is not retired (or announced) again.
        existingRetired = await this.retireReplacedMobile(existingClientMobile, setupClientQueryDto.reason, undefined, this.replacedMainEvidence(setupClientQueryDto.reason, existingClient.session));
      }
      // An inconclusive-probe rejection (clean-only swap) is not a pool miss: SpamBot may be down, so tg-aut retries
      // on its short pending backoff, and a job pass does not count it toward the hard stop.
      const probeUnknown = !!(probeBudget.unknownRejected || fallbackBudget?.unknownRejected || degradedBudget?.unknownRejected);
      const budgetPending = !!(
        probeBudget.moreCandidatesPending || fallbackBudget?.moreCandidatesPending || degradedBudget?.moreCandidatesPending
      );
      const moreCandidatesPending = budgetPending || probeUnknown;
      const pendingNote = moreCandidatesPending
        ? ' (SpamBot probe budget exhausted; more unprobed candidates remain, retry to check them)'
        : '';
      const alreadyDegraded = !!existingClient.degraded;
      // One notice per episode (dead / normal), not one per caller retry; the episode ends with the
      // next successful swap. Every attempt is still logged below.
      const episodeKey = `${clientId}:${existingClientMobile}:${dead ? 'dead' : 'normal'}`;
      if (!this.noBufferNoticeEpisodes.has(episodeKey)) {
        this.noBufferNoticeEpisodes.add(episodeKey);
        await this.notify({
          severity: dead ? 'critical' : 'warning',
          title: 'No buffer',
          summary: dead
            ? `Live account is dead and no buffer exists in any allowed tier (degraded tiers: ${degradedTiers.join(',') || 'off'}); client stays on the dead account${pendingNote}`
            : `No safe buffer clients for swap${pendingNote}`,
          fields: [
            { label: 'Client ID', value: clientId },
            ...(dead ? [{ label: 'Reason', value: String(setupClientQueryDto.reason).substring(0, 80), code: false }] : []),
            ...(alreadyDegraded ? [{ label: 'Degraded', value: `tier ${existingClient.degraded?.tier}`, code: false }] : []),
          ],
          tables: this.probeSkipTables(probeBudget, fallbackBudget, degradedBudget === probeBudget ? undefined : degradedBudget),
        });
      }
      this.logger.log('Buffer Clients not safely available', { clientId, dead, moreCandidatesPending, alreadyDegraded });
      const detail = probeUnknown ? 'probe_unknown'
        : budgetPending ? 'budget_pending'
          : siblingTried ? 'sibling_none'
            : (probeBudget.backupCapped || fallbackBudget?.backupCapped || degradedBudget?.backupCapped) ? 'backup_cap'
            : dueScanned.length === 0 && !fallbackBudget ? 'no_rows'
              : 'all_rejected';
      this.logger.log(swapCandidateLogLine('result', clientId, {
        status: 'no_candidate', pending: moreCandidatesPending,
        ...(promoHealth ? { cause: 'promo_health' } : cleanOnly ? { cause: 'pool_refill' } : dead ? { cause: 'dead' } : {}),
        detail,
      }));
      return {
        status: 'no_candidate',
        swapped: false,
        clientId,
        existingMobile: existingClientMobile,
        existingRetired,
        ...(moreCandidatesPending ? { moreCandidatesPending: true } : {}),
        ...(probeUnknown ? { probeUnknown: true } : {}),
        ...(alreadyDegraded ? { degraded: true } : {}),
        message: `No safe buffer client is currently available${pendingNote}`,
      };
    }
    // Another client's in-flight setup took this mobile while we were probing it: never share it.
    // Checked synchronously right before registering our own setup (no await in between).
    const conflictingSetup = this.telegramService.getActiveClientSetup(newBufferClient.mobile);
    if (conflictingSetup && conflictingSetup.clientId !== clientId) {
      this.logger.warn(`[${clientId}] Candidate ${maskMobile(newBufferClient.mobile)} is in an active setup for ${conflictingSetup.clientId}; not taken`);
      return {
        status: 'failed',
        swapped: false,
        clientId,
        existingMobile: existingClientMobile,
        message: `Candidate is being set up for another client (${conflictingSetup.clientId}); retry`,
      };
    }
    // A real swap is proceeding — start the cooldown now so a genuine in-progress setup is not
    // retried concurrently, while a prior no-buffer run does not lock this path out.
    this.setupCooldownMap.set(clientId, Date.now());
    const planKey = `${clientId}:${newBufferClient.mobile}`;
    this.telegramService.setActiveClientSetup({
      ...setupClientQueryDto,
      clientId,
      existingMobile: existingClientMobile,
      newMobile: newBufferClient.mobile,
      candidateSession: newBufferClient.session,
    });
    try {
      this.logger.info(
        `[${clientId}] Selected replacement buffer client`,
        {
          existingMobile: maskMobile(existingClientMobile),
          newMobile: maskMobile(newBufferClient.mobile),
          usedFutureAvailableFallback,
          pickTier: degradedPlan?.pickTier,
          markerTier: degradedPlan?.markerTier,
          upgradeFromTier,
        },
      );
      if (degradedPlan) this.degradedPlans.set(planKey, degradedPlan);
      void this.notify({
        title: 'Swap started',
        fields: [
          { label: 'Client ID', value: clientId },
          { label: 'Old mobile', value: existingClient.mobile },
          { label: 'Old username', value: existingClient.username ? `@${existingClient.username}` : undefined },
          { label: 'New mobile', value: newBufferClient.mobile },
          ...(degradedPlan ? [{ label: 'Degraded tier', value: String(degradedPlan.markerTier ?? `${degradedPlan.pickTier} (meets tier-1 rules)`), code: false }] : []),
        ],
        tables: this.probeSkipTables(probeBudget, fallbackBudget, degradedBudget === probeBudget ? undefined : degradedBudget),
      }).catch((err) => this.logger.warn('Failed to send notification', err instanceof Error ? err.message : String(err)));
      this.logger.debug(`[${clientId}] Active client setup registered`, {
        existingMobile: maskMobile(existingClientMobile),
        newMobile: maskMobile(newBufferClient.mobile),
        returnOldToPool: setupClientQueryDto.archiveOld,
        formalities: setupClientQueryDto.formalities,
      });
      // updateClientSession connects the candidate's pool session itself, under a CMS lease (never users.session).
      await this.updateClientSession(newBufferClient.session, newBufferClient.mobile, clientId);
      for (const key of [...this.noBufferNoticeEpisodes]) {
        if (key.startsWith(`${clientId}:`)) this.noBufferNoticeEpisodes.delete(key);
      }
      await this.notifyDegradedTransition(clientId, existingClient, newBufferClient.mobile, degradedPlan, upgradeFromTier);
      return {
        status: 'swapped',
        swapped: true,
        clientId,
        existingMobile: existingClientMobile,
        newMobile: newBufferClient.mobile,
        usedFutureAvailableFallback,
        ...(degradedPlan?.markerTier ? { degradedTier: degradedPlan.markerTier } : {}),
        message: degradedPlan?.markerTier ? `Client swap completed (degraded tier ${degradedPlan.markerTier})` : 'Client swap completed',
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorDetails = parseError(error, `setupClient failed for ${newBufferClient.mobile}`);
      const permanent = isPermanentError(errorDetails);
      await this.notify({
        severity: 'error',
        title: 'Swap failed',
        summary: permanent ? 'Buffer inactivated (permanent error)' : undefined,
        fields: [
          { label: 'Client ID', value: clientId },
          { label: 'Old mobile', value: existingClient.mobile },
          { label: 'New mobile', value: newBufferClient.mobile },
        ],
        details: errorMessage.substring(0, 500),
        detailsTitle: 'Error message',
      });
      // Never touch a mobile that is (now) ANY client's live main: a sibling's cutover won the race
      // for it, or our own cutover committed before the error. No availableDate push, no disconnect.
      const ownerOfMobile = await this.clientUsingMobile(newBufferClient.mobile);
      if (ownerOfMobile) {
        this.logger.warn(`[${clientId}] Swap failed on ${maskMobile(newBufferClient.mobile)}, now the live main of ${ownerOfMobile}; leaving it untouched`);
      } else if (error instanceof CandidateChangedException) {
        // Review 7: the candidate changed after selection (retired or new session). Clean abort: leave the row as is.
        this.logger.warn(`[${clientId}] Candidate ${maskMobile(newBufferClient.mobile)} changed after selection; cutover aborted, row left as is`);
      } else if (permanent) {
        // Account is permanently dead — retire it everywhere (user + pools), don't recycle
        await this.usersService.expireAccount(newBufferClient.mobile, `Setup failed permanently: ${errorDetails.message}`);
      } else {
        // Transient error — push availability out so it's not retried immediately
        const availableDate = ClientHelperUtils.toDateString(Date.now() + 3 * 24 * 60 * 60 * 1000);
        await this.bufferClientService.createOrUpdate(newBufferClient.mobile, { availableDate });
      }
      if (this.telegramService.getActiveClientSetup(newBufferClient.mobile)?.clientId === clientId) {
        this.telegramService.clearActiveClientSetup(newBufferClient.mobile);
      }
      return {
        status: 'failed',
        swapped: false,
        clientId,
        existingMobile: existingClientMobile,
        newMobile: newBufferClient.mobile,
        message: errorMessage.substring(0, 200),
      };
    } finally {
      this.degradedPlans.delete(planKey);
      if (!(await this.clientUsingMobile(newBufferClient.mobile))) {
        await connectionManager.unregisterClient(newBufferClient.mobile);
      }
    }
  }

  async updateClientSession(newSession: string, setupMobile?: string, expectedClientId?: string) {
    const setup = this.telegramService.getActiveClientSetup(setupMobile);
    if (!setup) {
      const scope = setupMobile ? ` for ${setupMobile}` : '';
      throw new BadRequestException(`No active client setup found${scope}`);
    }
    if (expectedClientId && setup.clientId !== expectedClientId) {
      throw new ConflictException(`Active setup for ${setupMobile} belongs to ${setup.clientId}, not ${expectedClientId}`);
    }
    const { archiveOld: returnOldToPool, clientId, existingMobile, formalities, newMobile, reason, candidateSession } = setup;
    const days = setup.days ?? 0;
    this.logger.info(`[${clientId}] Starting client session cutover`, {
      existingMobile: maskMobile(existingMobile),
      newMobile: maskMobile(newMobile),
      returnOldToPool,
      formalities,
      days,
      setupMobile: maskMobile(setupMobile || newMobile),
    });
    const existingClient = await this.findOne(clientId);
    if (!existingClient) throw new NotFoundException(`Client ${clientId} not found`);
    let newTelegramClient: TelegramManager;
    let cutoverCommitted = false;
    // The candidate's POOL session (the key the new main runs on) under a CMS lease, closed right after getMe, before
    // the commit and tg-aut's connect. Never users.session: that is the stored backup, the recovery path after the swap
    // (2026-11-30 audit: the default lookup threw "User not found" when every users row was expired and blocked the cutover).
    let poolLease: CmsLeaseAcquire | null = null;
    let cmsConnectionClosed = false;
    try {
      if (candidateSession?.trim()) {
        poolLease = await acquireCmsPoolLease((this.clientModel as unknown as { db?: LeaseDb })?.db, newMobile, { logger: this.logger as unknown as { warn(m: string): void } });
        if (!poolLease.ok) {
          throw new Error(`Cutover connect skipped for ${maskMobile(newMobile)}: the pool key is busy (cms lease ${poolLease.reason}${poolLease.detail ? ` ${poolLease.detail}` : ''})`);
        }
        newTelegramClient = await connectionManager.getClient(newMobile, {
          handler: false,
          autoDisconnect: false,
          session: candidateSession.trim(),
        });
        poolLease.lease?.onLost(() => connectionManager.unregisterClient(newMobile));
      } else {
        newTelegramClient = await connectionManager.getClient(newMobile, {
          handler: true,
          autoDisconnect: false,
        });
      }
    } catch (error) {
      await poolLease?.lease?.release();
      const errorDetails = parseError(error, `Failed to get Telegram client for NewMobile: ${newMobile}`, true);
      if (isPermanentError(errorDetails)) {
        // New mobile is permanently dead — retire everywhere (user + pools)
        // Evidence: the candidate's pool key this connect used (codex review 2026-11-30), never the users backup.
        if (candidateSession?.trim()) await this.usersService.expireAccount(newMobile, errorDetails.message, undefined, { failedSession: candidateSession.trim() });
        else await this.usersService.expireAccount(newMobile, errorDetails.message);
      }
      throw error;
    }
    if (!newTelegramClient) {
      await poolLease?.lease?.release();
      throw new Error(`Failed to get Telegram client for NewMobile: ${newMobile}`);
    }
    try {
      let me: Awaited<ReturnType<TelegramManager['getMe']>>;
      try {
        me = await newTelegramClient.getMe();
        if (poolLease?.ok) await this.ensureCutoverBackup(newMobile, candidateSession ?? '', newTelegramClient);
      } finally {
        if (poolLease?.ok) {
          // Off the pool key before the commit and the deploy restart: tg-aut connects it next.
          await connectionManager.unregisterClient(newMobile);
          cmsConnectionClosed = true;
          if (!connectionManager.takeTeardownFailure?.(newMobile)) {
            await poolLease.lease?.release();
          } else {
            // L3: the destroy timed out, the connection may still be up. Keep the key held until the TTL ends the
            // lease, so tg-aut does not connect it next to ours (AUTH_KEY_DUPLICATED).
            this.logger.warn(`[${clientId}] cutover: destroy of ${maskMobile(newMobile)} did not finish; cms lease left to expire`);
            poolLease.lease?.abandon();
          }
        }
      }
      // Fetch buffer doc to get persona assignment
      const bufferDoc = await this.bufferClientService.findOne(newMobile);
      this.logger.debug(`[${clientId}] Loaded buffer persona assignment for cutover`, {
        newMobile: maskMobile(newMobile),
        hasAssignedFirstName: !!bufferDoc?.assignedFirstName,
        assignedPhotoCount: bufferDoc?.assignedProfilePics?.length || 0,
      });
      // Use the username already set during warmup — no Telegram API call needed
      const updatedUsername = bufferDoc?.username || me.username;
      this.logger.info(`[${clientId}] Using pre-set buffer username: @${updatedUsername} (current TG: @${me.username})`);
      void this.notify({ title: 'Cutover username', fields: [{ label: 'Client ID', value: clientId }, { label: 'New mobile', value: newMobile }, { label: 'Username', value: updatedUsername ? `@${updatedUsername}` : undefined }] })
        .catch((err) => this.logger.warn('Failed to send notification', err instanceof Error ? err.message : String(err)));
      if (!newSession?.trim()) {
        throw new BadRequestException(`Invalid replacement session for ${newMobile}`);
      }
      const mirroredActiveName = this.buildMirroredActiveName(bufferDoc, existingClient.name);
      const degradedPlan = this.degradedPlanFor(clientId, newMobile);
      const committedClient = await this.commitClientCutover(clientId, existingMobile, {
        mobile: newMobile,
        username: updatedUsername,
        session: newSession,
        name: mirroredActiveName,
      }, degradedPlan, candidateSession);
      cutoverCommitted = true;
      // accountRoleEvents (S1, additive): after the commit, fire-and-forget; never throws or delays the swap. The opId
      // (clientId + clients.swappedAt ms) links this pair with the old main's return in handleReplacedClient.
      this.recordMainChangeEvents(clientId, existingMobile, newMobile, 'cms:cutover', reason, degradedPlan,
        this.cutoverRoleEventOpId(clientId, committedClient?.swappedAt) ?? randomUUID());
      this.logger.info(`[${clientId}] Cutover committed`, {
        existingMobile: maskMobile(existingMobile),
        newMobile: maskMobile(newMobile),
        updatedUsername,
        mirroredActiveName,
      });
      this.logger.debug(`[${clientId}] Marked replacement buffer doc as the sole active/in-use primary`, { newMobile: maskMobile(newMobile) });
      // Profile refresh (name/bio, privacy, photos) is handled by tg-aut on startup
      // via persona verifier + CMS photo refresh endpoint. No delayed update needed —
      // avoids a second connection racing with tg-aut's own startup.
      this.logger.debug(`[${clientId}] Skipping delayed profile refresh — tg-aut handles on startup`);
      // Parked responder (tg-platform design 2026-11-05 §7.3.1, P2): before tg-aut connects the new main,
      // stop its open parking episode and wait ≤ 20 s (PARKED_PREEMPT_WAIT_MS) for any parked pass on it to let go. Never throws.
      await this.prepareNewMainForLive(clientId, newMobile);
      // Old-main self hide (owner 2026-12-25, docs/design/2026-12-25-old-main-self-hide.md): the old main's tg-aut is
      // still connected on it, so it hides itself before the restart. Never throws; the restart below always runs.
      const hide = formalities ? await this.hideOldMain(existingClient, existingMobile) : null;
      // Stored now, before the restart and the pool return can fail or CMS can stop (old-main-hide.ts).
      // No buffer doc yet (a main that never had one): stored again after the pool return creates it.
      const hideStored = hide ? await this.storeOldMainHideState(existingMobile, hide, false) : true;
      try {
        if (existingClient.deployKey) {
          this.logger.info(`[${clientId}] Triggering deploy restart after cutover`, { deployKeyPresent: true });
          await fetchWithTimeout(existingClient.deployKey, {}, 1);
          this.logger.debug(`[${clientId}] Deploy restart request completed`, { newMobile: maskMobile(newMobile) });
        }
      } catch (deployError) {
        const deployMessage = deployError instanceof Error ? deployError.message : String(deployError);
        parseError(deployError, `[${clientId}] deployKey restart failed after cutover`);
        await this.notify({ severity: 'error', title: 'Restart failed', summary: 'Cutover is done', fields: [{ label: 'Client ID', value: clientId }, { label: 'New mobile', value: newMobile }], details: deployMessage?.substring(0, 500), detailsTitle: 'Error message' });
      }
      this.logger.info(`[${clientId}] Starting replaced-client pool-return handling`, {
        existingMobile: maskMobile(existingMobile),
        returnOldToPool,
        formalities,
        days,
      });
      await this.handleReplacedClient(existingClient, existingMobile, returnOldToPool, days, reason, {
        swappedAt: committedClient?.swappedAt ? new Date(committedClient.swappedAt) : null,
        persona: existingClient.dbcoll || '',
        hide,
        hideStored,
      });
      this.logger.info(`[${clientId}] Client session cutover finished`, { existingMobile: maskMobile(existingMobile), newMobile: maskMobile(newMobile) });
      await this.notify({ severity: 'success', title: 'Swap complete', fields: [{ label: 'Client ID', value: clientId }, { label: 'Old mobile', value: existingMobile }, { label: 'New mobile', value: newMobile }] });
    } catch (error) {
      const errorDetails = parseError(error, `[New: ${newMobile}] Error in updating client session`, true);
      // Retire the new mobile on permanent failure (before cutover committed) so it's
      // expired everywhere and setupClient's catch can still distinguish via the now-inactive pool record.
      if (!cutoverCommitted && isPermanentError(errorDetails)) {
        // The only Telegram calls before the commit run on the candidate's pool key (connect, getMe).
        try {
          if (candidateSession?.trim()) await this.usersService.expireAccount(newMobile, `Session update failed: ${errorDetails.message}`, undefined, { failedSession: candidateSession.trim() });
          else await this.usersService.expireAccount(newMobile, `Session update failed: ${errorDetails.message}`);
        } catch { }
      }
      this.logger.error(
        `[${clientId}] Client session cutover failed`,
        { existingMobile: maskMobile(existingMobile), newMobile: maskMobile(newMobile), cutoverCommitted, error: errorDetails.message },
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    } finally {
      if (!cmsConnectionClosed) await connectionManager.unregisterClient(newMobile);
      this.telegramService.clearActiveClientSetup(newMobile);
      this.logger.debug(`[${clientId}] Cleared active setup state`, { newMobile: maskMobile(newMobile) });
    }
  }

  /**
   * POST <repl>/privacy/hide {mobile} to the old main's tg-aut: one call, OLD_MAIN_HIDE_TIMEOUT_MS, no retry. tg-aut
   * hides the five privacy rules on its own live connection and answers JSON {hidden, reason}; the reason is Telegram's
   * error text when Telegram refused. validateStatus keeps every status a plain answer (no bypass, retry or throw);
   * fetchWithTimeout never throws. handleReplacedClient acts on the outcome (old-main-hide.ts).
   */
  private async hideOldMain(client: Client, oldMobile: string): Promise<OldMainHideOutcome> {
    const response = await fetchWithTimeout(`${client.repl}/privacy/hide`, {
      method: 'POST', data: { mobile: oldMobile }, timeout: OLD_MAIN_HIDE_TIMEOUT_MS, validateStatus: () => true,
    }, 0);
    const body = response?.data as { hidden?: unknown; reason?: unknown; waitSeconds?: unknown } | undefined;
    const outcome: OldMainHideOutcome = body?.hidden === true
      ? { hidden: true }
      : {
        hidden: false,
        reason: typeof body?.reason === 'string' && body.reason ? body.reason : `status ${response?.status ?? 'none'}`,
        ...(typeof body?.waitSeconds === 'number' && body.waitSeconds > 0 ? { waitSeconds: body.waitSeconds } : {}),
      };
    this.logger.info(`[${client.clientId}] Old-main self hide mobile=${maskMobile(oldMobile)}: ${outcome.hidden ? 'hidden by tg-aut' : `not hidden (${outcome.reason})`}`);
    return outcome;
  }

  /**
   * Parked-responder cutover hook (P2): stop the new main's open parking episode and wait for a parked
   * tg-platform holder to release it, before deployKey. Additive and best-effort: errors are logged and
   * the cutover continues (sessions are non-renewable; a failed swap is worse than a logged warning).
   */
  private async prepareNewMainForLive(clientId: string, newMobile: string): Promise<void> {
    try {
      const db = this.clientModel.db;
      await prepareParkedCutover(
        {
          episodes: db.collection('parkedAccounts') as unknown as ParkedCutoverCollection,
          leases: db.collection('accountLeases') as unknown as ParkedCutoverCollection,
        },
        { mobile: this.canonicalMobile(newMobile), clientId },
        // accountRoleEvents: `unparked` for the episode this stop closes (split doc §4.2).
        { logger: this.logger, roleEvents: accountRoleEventsCollectionOf(this.clientModel) },
      );
    } catch (error) {
      this.logger.warn(`[${clientId}] Parked cutover hook failed; continuing the cutover`, { newMobile: maskMobile(newMobile), error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Commit the active-client assignment and buffer ownership in one MongoDB
   * transaction. A process crash or buffer write failure must never leave
   * `clients.mobile` pointing at one account while `bufferClients.inUse` still
   * identifies another account as the primary.
   */
  private async commitClientCutover(
    clientId: string,
    expectedExistingMobile: string,
    updateClientDto: Pick<UpdateClientDto, 'mobile' | 'username' | 'session' | 'name'>,
    degradedPlan: DegradedSwapPlan | null = null,
    candidateSession?: string,
  ): Promise<Client> {
    if (!updateClientDto.session?.trim()) {
      throw new BadRequestException('Cannot update client with a blank session');
    }

    const cleanUpdateDto: Mutable<UpdateClientDto> = this.cleanUpdateObject(updateClientDto);
    cleanUpdateDto.mobile = this.canonicalMobile(cleanUpdateDto.mobile!);
    void this.notifyClientUpdate(clientId)
      .catch((err) => this.logger.warn('Failed to send notification', err instanceof Error ? err.message : String(err)));

    // A degraded pick stamps clients.degraded; any other cutover (tier 1, or a pick that meets
    // tier-1 rules: markerTier null) clears it.
    const degradedState: ClientDegradedState | null = degradedPlan?.markerTier
      ? {
        since: degradedPlan.since,
        tier: degradedPlan.markerTier,
        reason: degradedPlan.reason,
        fromMobile: this.canonicalMobile(expectedExistingMobile),
        limitedUntil: degradedPlan.limitedUntil,
        ...(degradedPlan.fromClientId ? { fromClientId: degradedPlan.fromClientId } : {}),
      }
      : null;
    // swappedAt opens the late-report grace window (screenSetupReport).
    const swappedAt = new Date();
    const clientUpdate: Record<string, unknown> = degradedState
      ? { $set: { ...cleanUpdateDto, degraded: degradedState, swappedAt }, $unset: { swapRetry: '', deadMain: '', sessionChangedAt: '' } }
      : { $set: { ...cleanUpdateDto, swappedAt }, $unset: { degraded: '', swapRetry: '', deadMain: '', sessionChangedAt: '' } };

    const session: ClientSession = await this.clientModel.db.startSession();
    let updatedClient: Client | null = null;
    try {
      await session.withTransaction(async () => {
        updatedClient = await this.clientModel
          .findOneAndUpdate(
            { clientId, mobile: this.canonicalMobile(expectedExistingMobile) },
            clientUpdate,
            { returnDocument: 'after', runValidators: true, session },
          )
          .lean()
          .exec();
        if (!updatedClient) {
          throw new ConflictException(
            `Client "${clientId}" changed before cutover; expected mobile ${expectedExistingMobile}`,
          );
        }
        if (degradedPlan?.fromClientId) {
          // Tier 2: the sibling's spare becomes this client's, in the same transaction.
          await this.bufferClientService.reassignClientId(cleanUpdateDto.mobile!, degradedPlan.fromClientId, clientId, session);
        }
        await this.bufferClientService.setPrimaryInUse(
          clientId,
          cleanUpdateDto.mobile!,
          session,
          candidateSession,
        );
      });
    } finally {
      await session.endSession();
    }

    if (!updatedClient) {
      throw new InternalServerErrorException(`Client cutover transaction did not return ${clientId}`);
    }
    this.clientsMap.set(clientId, updatedClient);
    this.performPostUpdateTasks(updatedClient);
    return updatedClient;
  }

  /**
   * Old-main hide state at the swap (old-main-hide.ts), written right after tg-aut answers: hidden -> null; a permanent
   * error -> nothing (handleReplacedClient retires it); else pending, attempt 1, never before a flood wait ends.
   * Never throws; a failed write sends a warning (the retry would be lost).
   */
  /**
   * Returns false only when there is no buffer doc yet (afterPoolReturn=false): the caller stores it again after the
   * pool return. Any other failure warns once. Never throws.
   */
  private async storeOldMainHideState(mobile: string, hide: OldMainHideOutcome, afterPoolReturn: boolean): Promise<boolean> {
    if (!hide.hidden && this.isOldMainHidePermanent(hide)) return true;
    try {
      await this.bufferClientService.update(mobile, { privacyHide: hide.hidden ? null : privacyHideAfterFailure(1, hide.reason ?? 'unknown', Date.now(), hide.waitSeconds) });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`old-main-hide kind=state_write_failed mobile=${maskMobile(mobile)} afterPoolReturn=${afterPoolReturn}: ${message}`);
      // Hidden with no doc: nothing is owed, and a doc created later starts with no state.
      if (hide.hidden) return true;
      if (!afterPoolReturn && error instanceof NotFoundException) return false;
      await this.notify({ severity: 'warning', title: 'Old main not hidden', summary: 'Hide failed and its retry could not be stored', fields: [{ label: 'Mobile', value: mobile }], details: `${hide.reason ?? ''}; ${message}`.substring(0, 300), detailsTitle: 'Error' }).catch(() => undefined);
      return true;
    }
  }

  /** tg-aut's own live connection got a permanent error while hiding: the account is gone (key collision excluded). */
  private isOldMainHidePermanent(hide: OldMainHideOutcome): boolean {
    return isPermanentError({ message: hide.reason ?? '' }) && !isDuplicateKeyCollision(hide.reason);
  }

  /**
   * The old main stays visible and ends outside the active pool, where the reconnect run does not retry it. The pending
   * state stays stored, so a later reactivation retries it. One warning. Never throws.
   */
  private async alertOldMainHideUnretried(mobile: string, hide: OldMainHideOutcome | null | undefined, why: string): Promise<void> {
    if (!hide || hide.hidden) return;
    this.logger.warn(`old-main-hide kind=unretried mobile=${maskMobile(mobile)} why=${why} reason=${hide.reason ?? 'unknown'}`);
    await this.notify({ severity: 'warning', title: 'Old main not hidden', summary: `No retry while inactive: ${why}`, fields: [{ label: 'Mobile', value: mobile }], details: hide.reason?.substring(0, 300), detailsTitle: 'Hide answer' }).catch(() => undefined);
  }

  private async handleReplacedClient(
    existingClient: Client,
    existingMobile: string,
    returnOldToPool: boolean,
    days: number,
    reason?: string,
    swap?: { swappedAt: Date | null; persona: string; hide?: OldMainHideOutcome | null; hideStored?: boolean },
  ) {
    // accountRoleEvents: the old main's return / retirement is part of the cutover operation (same opId).
    const roleOpId = this.cutoverRoleEventOpId(existingClient.clientId, swap?.swappedAt);
    try {
      if (isDuplicateKeyCollision(reason) && !returnOldToPool) {
        // No pool return asked: the normal "return skipped" path below sets the row inactive (never retired).
        this.logger.warn(`Replaced main ${maskMobile(existingMobile)}: AUTH_KEY_DUPLICATED, not retired; pool return not requested`);
      } else if (isDuplicateKeyCollision(reason)) {
        // Hotfix C side effect (yal-a0 re-review 2026-11-30): AUTH_KEY_DUPLICATED retires nothing, but Telegram treats
        // the old main's key as unusable. Log in a FRESH pool key from the live users backup, then return the old main
        // on it with the normal cooldown. No fresh key: the buffer row goes inactive with the reason (users rows kept,
        // not expired) so it is never re-picked on the duplicated key.
        const fresh = await this.freshPoolKeyAfterCollision(existingClient, existingMobile);
        if (!fresh.session) {
          const message = `AUTH_KEY_DUPLICATED on main: pool key unusable, fresh session needed (${fresh.why}); not retired`;
          this.logger.warn(`Replaced main ${maskMobile(existingMobile)}: ${message}`);
          try {
            await this.bufferClientService.update(existingMobile, { inUse: false, lastUsed: new Date(), status: 'inactive', message });
          } catch (error) {
            this.logger.warn(`Replaced main ${maskMobile(existingMobile)}: buffer row not updated (${error instanceof Error ? error.message : String(error)})`);
          }
          this.recordRoleEvent({
            mobile: existingMobile, clientId: existingClient.clientId, event: 'retired', pool: 'buffer', by: 'cms:key-collision',
            reason: message, opId: roleOpId, details: { permanent: false },
          });
          await this.notify({ severity: 'warning', title: 'Key collision', summary: 'Old main parked inactive (not retired): pool key needs a fresh session', fields: [{ label: 'Mobile', value: existingMobile }, { label: 'Why', value: fresh.why, code: false }] });
          return;
        }
        this.logger.warn(`Replaced main ${maskMobile(existingMobile)}: AUTH_KEY_DUPLICATED, not retired; returned on a fresh pool key`);
        await this.notify({ severity: 'warning', title: 'Key collision', summary: 'Old main not retired: fresh pool key logged in, returned to pool with cooldown', fields: [{ label: 'Mobile', value: existingMobile }] });
        const plain = typeof (existingClient as { toObject?: () => Client }).toObject === 'function'
          ? (existingClient as unknown as { toObject: () => Client }).toObject()
          : existingClient;
        existingClient = { ...plain, session: fresh.session } as Client;
      } else if (this.isPermanentReplacementReason(reason)) {
        await this.retireReplacedMobile(existingMobile, reason, roleOpId, this.replacedMainEvidence(reason, existingClient.session));
        return;
      } else if (swap?.hide && !swap.hide.hidden && this.isOldMainHidePermanent(swap.hide)) {
        // tg-aut's own live connection on the old main got a permanent error while hiding it (banned, frozen,
        // deactivated, revoked key): retire it, never return it to the pool.
        await this.retireReplacedMobile(existingMobile, `Old-main hide: ${swap.hide.reason}`, roleOpId, this.replacedMainEvidence(swap.hide.reason, existingClient.session));
        return;
      }

      // Any status: an expired users backup is still this account's users doc (search() hides expired docs, and the
      // old code then retired a live old main as "user document missing"; 2026-11-30 audit).
      const usersDocs = ((await this.usersService.findByMobileAnyStatus(existingMobile)) ?? []) as User[];
      let existingClientUser: User | undefined = usersDocs.find((u) => u?.expired !== true) ?? usersDocs[0];
      if (!existingClientUser) {
        // No users doc at all: the pool doc still knows the account (tgId). Never retire a live main for this.
        const poolTgId = (await this.bufferClientService.findOne(existingMobile, false).catch(() => null))?.tgId;
        if (poolTgId) existingClientUser = { mobile: existingMobile, tgId: String(poolTgId), session: existingClient.session } as User;
      }
      if (!existingClientUser) {
        const reasonMessage = `Pool return skipped: no users doc and no tgId for replaced mobile ${maskMobile(existingMobile)}`;
        this.logger.warn(reasonMessage);
        await this.bufferClientService.update(existingMobile, { inUse: false, lastUsed: new Date(), status: 'inactive', message: reasonMessage });
        this.recordRoleEvent({
          mobile: existingMobile, clientId: existingClient.clientId, event: 'retired', pool: 'buffer', by: 'cms:pool-return-skipped',
          reason: reasonMessage, opId: roleOpId, details: { permanent: false },
        });
        await this.notify({ severity: 'warning', title: 'Pool return', summary: 'No users doc and no tgId: buffer inactive (not expired)', fields: [{ label: 'Mobile', value: existingMobile }] });
        await this.alertOldMainHideUnretried(existingMobile, swap?.hide, 'no users doc (inactive)');
        return;
      }
      if (returnOldToPool) {
        const returnedActive = await this.returnOldClientToBufferPool(existingClient, existingClientUser, existingMobile, days, reason, roleOpId);
        // The swap found no buffer doc to store the pending hide on: the return has created it now.
        if (swap?.hide && swap.hideStored === false) await this.storeOldMainHideState(existingMobile, swap.hide, true);
        // Not back in the active pool (inactive return or a failed return): the reconnect run only retries active rows.
        if (!returnedActive) await this.alertOldMainHideUnretried(existingMobile, swap?.hide, 'not returned to the active pool');
        // Parked responder (tg-platform design 2026-11-05 §7.3.2, P4): the old main is back in the pool, so its
        // client's tg-aut can answer the DMs still arriving on it. Not on a permanent retire, a skipped or failed
        // return, or an inactive return (days > 35). openSwapEpisode never throws.
        // Fire-and-forget (P4 review nit): the "Swap complete" notice after this must not wait on the episode write;
        // the write is bounded by its own client-side deadline and logs its own outcome.
        if (returnedActive && swap?.swappedAt) {
          void this.openParkedSwapEpisode(existingClient.clientId, existingMobile, swap.swappedAt, swap.persona, reason, days)
            .catch((error: unknown) => this.logger.warn(`[${existingClient.clientId}] Parked swap episode hook rejected; the swap is unaffected`, {
              oldMobile: maskMobile(existingMobile), error: error instanceof Error ? error.message : String(error),
            }));
        }
      } else {
        await this.bufferClientService.update(existingMobile, {
          inUse: false,
          lastUsed: new Date(),
          status: 'inactive',
          message: reason || 'Deactivated during client swap (pool return skipped)',
        });
        this.recordRoleEvent({
          mobile: existingMobile, clientId: existingClient.clientId, event: 'retired', pool: 'buffer', by: 'cms:pool-return-skipped',
          reason: reason || 'pool return skipped', opId: roleOpId, details: { permanent: false },
        });
        this.logger.log('Replaced-client pool return skipped');
        await this.notify({ title: 'Return skipped', summary: 'Account is inactivated', fields: [{ label: 'Mobile', value: existingMobile }] });
        await this.alertOldMainHideUnretried(existingMobile, swap?.hide, 'pool return not requested (inactive)');
      }
    } catch (e) {
      const errorDetails = parseError(e, `Error returning replaced client to buffer pool: ${existingMobile}`, false);
      const errorMessage = e instanceof Error ? e.message : String(e);
      if (isPermanentError(errorDetails)) {
        await this.retireReplacedMobile(existingMobile, errorMessage, roleOpId);
      }
      await this.notify({ severity: 'error', title: 'Return failed', fields: [{ label: 'Mobile', value: existingMobile }], details: errorMessage?.substring(0, 500), detailsTitle: 'Error message' });
    }
  }

  /**
   * P4 re-review L1 / P4 verification fix 2: mobiles with an OPEN parkedAccounts episode, read ONCE per swap (cached
   * on the budget's shared parkedScan) and timed into that budget's spentMs (SETUP_PROBE_TIME_BUDGET_MS). Best-effort:
   * a read error / timeout is logged and excludes nothing (the cutover hook and the parked lease still protect the
   * session). Never throws.
   */
  private parkedOpenOnce(budget: SetupProbeBudget): Promise<Set<string>> {
    const scan = budget.parkedScan ?? (budget.parkedScan = {});
    if (!scan.read) {
      scan.read = (async () => {
        const startedAt = Date.now();
        try {
          let collection: ParkedEpisodeFindCollection | null = null;
          let control: ParkedGuardCollection | null = null;
          try {
            collection = (this.clientModel?.db?.collection('parkedAccounts') as unknown as ParkedEpisodeFindCollection) ?? null;
            // Review M8: only episodes of an app/client parkedControl enables exclude a candidate.
            control = (this.clientModel?.db?.collection('parkedControl') as unknown as ParkedGuardCollection) ?? null;
          } catch {
            /* a handle that throws stays null: no episodes = exclude none; no control = every open episode counts */
          }
          const result = await openParkedEpisodeMobiles(collection, { control });
          if (result.error) {
            this.logger.warn(`[${budget.clientId}] Parked episode check of setup candidates failed; excluding none`, { error: result.error });
          } else if (result.controlError) {
            this.logger.warn(`[${budget.clientId}] parkedControl unreadable; every open parked episode excludes its candidate`, { error: result.controlError });
          }
          return result.open;
        } finally {
          budget.spentMs += Date.now() - startedAt;
        }
      })();
    }
    return scan.read;
  }

  /** accountRoleEvents (S1): fire-and-forget append; never throws, never awaited. */
  private recordRoleEvent(input: AccountRoleEventInput): void {
    try {
      recordAccountRoleEventSoon(accountRoleEventsCollectionOf(this.clientModel), input, { logger: this.logger });
    } catch { /* history is best-effort; the role change already happened */ }
  }

  /** One cutover's opId: `<clientId>:<clients.swappedAt ms>` (the commit stamps swappedAt once). Null without it. */
  private cutoverRoleEventOpId(clientId: string, swappedAt: Date | string | null | undefined): string | null {
    const ms = swappedAt ? new Date(swappedAt).getTime() : NaN;
    return Number.isFinite(ms) ? `${clientId}:${ms}` : null;
  }

  /**
   * A client's main changed: became_main for the new account, swapped_out for the old one (when known). Both carry
   * the same opId; reasonCode is derived from the reason unless given.
   */
  private recordMainChangeEvents(
    clientId: string,
    oldMobile: string | null,
    newMobile: string,
    by: string,
    reason: string | null | undefined,
    plan: DegradedSwapPlan | null | undefined,
    opId: string,
    reasonCode?: AccountRoleReasonCode,
  ): void {
    this.recordRoleEvent({
      mobile: newMobile, clientId, event: 'became_main', pool: 'main', by, reason: reason ?? null, reasonCode, opId, fromMobile: oldMobile,
      fromClientId: plan?.fromClientId ?? null,
      details: plan ? { tier: plan.pickTier, markerTier: plan.markerTier ?? null } : undefined,
    });
    if (oldMobile) {
      this.recordRoleEvent({ mobile: oldMobile, clientId, event: 'swapped_out', pool: 'main', by, reason: reason ?? null, reasonCode, opId, toMobile: newMobile });
    }
  }

  private async openParkedSwapEpisode(clientId: string, oldMobile: string, swappedAt: Date, persona: string, reason?: string, swapDays?: number): Promise<void> {
    try {
      await openSwapEpisode(
        this.clientModel.db.collection('parkedAccounts') as unknown as SwapEpisodeCollection,
        { mobile: this.canonicalMobile(oldMobile), clientId, persona, reason: reason || 'unspecified', swappedAt, swapDays },
        // Final review M1: opens only while parkedControl enables tg-aut for this client.
        // accountRoleEvents: `parked` for the new episode, `unparked` for a superseded one (split doc §4.2).
        { logger: this.logger, control: this.clientModel.db.collection('parkedControl') as unknown as SwapEpisodeControlCollection, roleEvents: accountRoleEventsCollectionOf(this.clientModel) },
      );
    } catch (error) {
      this.logger.warn(`[${clientId}] Parked swap episode hook failed; the swap is unaffected`, { oldMobile: maskMobile(oldMobile), error: error instanceof Error ? error.message : String(error) });
    }
  }

  private isPermanentReplacementReason(reason?: string): reason is string {
    // isDeadSwapReason adds the internal DEAD_MAIN_RESCUE reason (rescue pass: main already retired).
    return !!reason && (isPermanentError({ message: reason }) || isDeadSwapReason(reason));
  }

  /**
   * Retire a replaced main mobile for a PERMANENT reason
   * (session revoked / banned / deactivated). This is only ever called on
   * permanent replacement reasons / permanent errors, so it cascades through
   * usersService.expireAccount — marking the user expired AND deactivating any
   * matching buffer/promote pool record — so the dead mobile can never be
   * re-selected. expireAccount is idempotent and safe even if no pool record
   * exists for this mobile.
   *
   * `roleOpId` (cutover callers only): the cutover's accountRoleEvents opId, passed through expireAccount to the
   * pool `retired` events so the old main's retirement links to the swap. Omitted = the call is unchanged.
   */
  private async retireReplacedMobile(mobile: string, reason: string, roleOpId?: string | null, evidence?: RetireEvidence): Promise<boolean> {
    if (!evidence?.accountWide && !evidence?.operator && isDuplicateKeyCollision(reason)) {
      // Hotfix C: expireAccount retires nothing for a key collision. Say so; never log or announce a retire.
      this.logger.warn(`Replaced account ${maskMobile(mobile)} not retired: AUTH_KEY_DUPLICATED is a key collision, not a dead account`);
      await this.notify({ severity: 'warning', title: 'Key collision', summary: 'Not retired: AUTH_KEY_DUPLICATED', fields: [{ label: 'Mobile', value: mobile }] });
      return false;
    }
    if (await this.isAlreadyRetired(mobile)) {
      this.logger.log(`Replaced account ${maskMobile(mobile)} is already retired; not retired or announced again`);
      return true;
    }
    try {
      if (evidence) await this.usersService.expireAccount(mobile, reason, roleOpId ? { opId: roleOpId } : undefined, evidence);
      else if (roleOpId) await this.usersService.expireAccount(mobile, reason, { opId: roleOpId });
      else await this.usersService.expireAccount(mobile, reason);
      this.logger.warn(`Replaced account retired (expired + pools deactivated)`, { mobile: maskMobile(mobile), reason: reason.substring(0, 160) });
      await this.notify({ severity: 'warning', title: 'Inactivated', fields: [{ label: 'Mobile', value: mobile }, { label: 'Reason', value: reason.substring(0, 120), code: false }] });
      return true;
    } catch (error) {
      const errorDetails = parseError(error, `Failed to retire replaced account: ${mobile}`, false);
      this.logger.error(`Failed to retire replaced account ${maskMobile(mobile)}: ${errorDetails.message}`);
      await this.notify({ severity: 'error', title: 'Inactivate fail', fields: [{ label: 'Mobile', value: mobile }, { label: 'Reason', value: reason.substring(0, 100), code: false }], details: errorDetails.message.substring(0, 500), detailsTitle: 'Error message' });
      return false;
    }
  }

  /**
   * A NEW pool key for an old main whose key hit AUTH_KEY_DUPLICATED: a login (code read on the live users backup, a
   * default connect) whose result differs from the duplicated key. The backup must itself be a different key.
   * Never throws: { session } or { why }.
   */
  private async freshPoolKeyAfterCollision(existingClient: Client, mobile: string): Promise<{ session?: string; why: string }> {
    const dupKey = existingClient.session?.trim() ?? '';
    try {
      const live = ((await this.usersService.search({ mobile })) ?? []) as User[];
      const backup = live[0]?.session?.trim();
      if (!backup) return { why: 'no live users backup' };
      if (dupKey && sameSessionKey(backup, dupKey)) return { why: 'the users backup is the duplicated key itself' };
      const fresh = (await this.telegramService.createNewSession(mobile))?.trim();
      if (!fresh) return { why: 'new login returned no session' };
      if (sameSessionKey(fresh, dupKey) || sameSessionKey(fresh, backup)) return { why: 'new login returned an existing key' };
      return { session: fresh, why: 'fresh' };
    } catch (error) {
      return { why: `new login failed: ${parseError(error, `keyCollision:${maskMobile(mobile)}`, false).message.split('\n')[0].replace(/\d{7,}/g, '#').slice(0, 120)}` };
    }
  }

  /**
   * Evidence for retiring a replaced main on its swap reason. tg-aut reports errors from the MAIN session (the pool
   * key, clients.session). The rescue pass reason (main already found retired) is an account-level verdict.
   */
  private replacedMainEvidence(reason: string | undefined, mainSession: string | null | undefined): RetireEvidence | undefined {
    // A rescue of a main tg-aut reported as AUTH_KEY_DUPLICATED is still a key collision, not an account verdict.
    if (reason && reason.startsWith(DEAD_MAIN_RESCUE_REASON) && !isDuplicateKeyCollision(reason)) return { accountWide: true };
    return mainSession?.trim() ? { failedSession: mainSession.trim() } : undefined;
  }

  /**
   * Owner rule 2026-11-30: keep a working backup, never depend on it. Still on the new main's pool client under the CMS
   * lease: no live distinct backup -> log in a fresh one (code from 777000) and store it. Never throws, never blocks the
   * cutover; a miss logs `users-session kind=backup_retry_needed` for the pool health check to retry.
   */
  private async ensureCutoverBackup(mobile: string, poolSession: string, manager: TelegramManager): Promise<void> {
    try {
      if (!manager?.client || !poolSession.trim()) throw new Error('no pool client');
      // M4 (review 2026-11-30): one login attempt, 30 s cap. The cutover holds the new main's pool key meanwhile.
      const result = await this.bufferClientService.repairExpiredBackup(mobile, poolSession.trim(), manager.client, CUTOVER_BACKUP_OPTS);
      if (result === 'repaired' || result === 'none_needed') return;
      this.logger.warn(`users-session kind=backup_retry_needed mobile=${maskMobile(mobile)} reason=${result}: cutover continues on the pool session`);
    } catch (error) {
      // A foreign 2FA found by the backup login retires the account (owner rule; dropForeign2fa already ran): it must
      // never become the new main, so the cutover stops (codex review 2026-11-30). Anything else: carry on.
      if (isForeign2faError(error)) throw error;
      const message = parseError(error, `cutoverBackup:${maskMobile(mobile)}`, false).message.split('\n')[0].slice(0, 160);
      this.logger.warn(`users-session kind=backup_retry_needed mobile=${maskMobile(mobile)} reason=error: ${message}; cutover continues on the pool session`);
    }
  }

  /** Every users doc expired and the buffer and promote rows (if any) inactive: expireAccount already ran. */
  private async isAlreadyRetired(mobile: string): Promise<boolean> {
    try {
      const users = (await this.usersService.findByMobileAnyStatus(mobile)) ?? [];
      if (users.some((u) => u.expired !== true)) return false;
      // expireAccount also deactivates promoteClients; a retire whose promote cascade failed must run again on retry.
      const promote = await this.clientModel.db.collection('promoteClients')
        .findOne({ mobile }, { projection: { status: 1 } });
      if (promote && promote.status !== 'inactive') return false;
      const buffer = await this.bufferClientService.findOne(mobile, false);
      // No users doc (orphaned pool record): only an inactive buffer row proves a previous retire;
      // without this, every caller retry for such a mobile re-ran expireAccount and re-announced it.
      if (!users.length) return buffer?.status === 'inactive';
      return !buffer || buffer.status === 'inactive';
    } catch {
      return false; // unknown: retire (expireAccount is idempotent; at worst one extra notice)
    }
  }

  /**
   * availableDate for a returning account: now + days, but never earlier than a known Telegram
   * limit expiry (spamStatus 'limited' + limitedUntil written by tg-aut / the probe). The spam
   * fields themselves are never part of the return write, so they stay intact; a 'harsh' account
   * keeps spamStatus 'harsh' and is excluded by the picker regardless of availableDate.
   */
  private resolveReturnAvailableDate(
    bufferClient: { spamStatus?: string | null; limitedUntil?: Date | string | null } | null | undefined,
    days: number,
  ): string {
    const defaultMs = Date.now() + days * 24 * 60 * 60 * 1000;
    if (bufferClient?.spamStatus === 'limited' && bufferClient.limitedUntil) {
      const limitedUntilMs = new Date(bufferClient.limitedUntil).getTime();
      if (Number.isFinite(limitedUntilMs) && limitedUntilMs > defaultMs) {
        return ClientHelperUtils.toDateString(limitedUntilMs);
      }
    }
    return ClientHelperUtils.toDateString(defaultMs);
  }

  private async returnOldClientToBufferPool(
    existingClient: Client,
    existingClientUser: User,
    existingMobile: string,
    days: number,
    reason?: string,
    roleOpId?: string | null,
  ): Promise<boolean> {
    let existingBufferClient: Awaited<ReturnType<BufferClientService['findOne']>> | null = null;
    let returnHealth: ReturnType<typeof poolHealthFields> | null = null;
    try {
      try {
        await this.assertDistinctUserBackupSession(existingMobile, existingClient.session);
      } catch (error) {
        // Never depend on the backup (owner rule 2026-11-30). A foreign 2FA or account-wide verdict still retires (outer
        // catch); anything else returns the old main and leaves the backup to the pool health check.
        const message = parseError(error, `returnBackup:${maskMobile(existingMobile)}`, false).message;
        if (isForeign2faError(error) || isAccountWideReason(message)) throw error;
        this.logger.warn(`users-session kind=backup_retry_needed mobile=${maskMobile(existingMobile)}: ${message.split('\n')[0].slice(0, 160)}; old main still returned`);
      }
      existingBufferClient = await this.bufferClientService.findOne(existingMobile, false);
      // Reader R6 of the account split (S2): the limit end comes from the buffer doc, or behind ACCOUNT_HEALTH_READ from
      // a newer accountHealth verdict (off = the buffer doc, no extra read; shadow compares in the background).
      const r6Mode = accountFacetReadMode('health', 'R6');
      if (r6Mode !== 'off') {
        const view = await resolveAccountHealthView(
          accountFacetReadCollectionOf(this.clientModel, ACCOUNT_HEALTH_READ_COLLECTION), 'R6', existingMobile, existingBufferClient, { mode: r6Mode, logger: this.logger },
        );
        if (view.source === 'accountHealth') returnHealth = poolHealthFields(view);
      }
      const availableDate = this.resolveReturnAvailableDate(returnHealth ?? existingBufferClient, days);
      const bufferClientDto: CreateBufferClientDto | UpdateBufferClientDto = {
        clientId: existingClient.clientId,
        mobile: existingMobile,
        availableDate,
        session: existingClient.session,
        tgId: existingClientUser.tgId,
        // A previously active service account returns as established buffer supply.
        // Preserve a higher known count, but never reset it below the 250-channel
        // return floor. The join/check sweeps can still reconcile it from Telegram.
        channels: Math.max(250, existingBufferClient?.channels ?? 0),
        status: days > 35 ? 'inactive' : 'active',
        inUse: false,
        // This primary has just completed live use. Keep that fact so the
        // READY scheduler restores terminal state without creating another backup session.
        lastUsed: new Date(),
        // The account already has a verified, distinct backup session. It returns as
        // terminal supply; a below-floor verified count is eligible only for capacity
        // recovery, never for a warmup rewind or a new-session flow.
        warmupPhase: WarmupPhase.SESSION_ROTATED,
        // sessionRotatedAt is deliberately NOT written here.
        //
        // It used to be set to null on every buffer return, which destroyed the rotation history:
        // 274 of 353 buffer accounts in session_rotated (78%) ended up with no stamp, making the
        // field useless as an audit signal — reading it to answer "was this account rotated?"
        // gives the wrong answer for most of the pool.
        //
        // The erasure was unnecessary. Rotation here means "provision a verified, distinct BACKUP
        // session" (see rotateSession: "active session retained, users backup verified"), which is
        // a ONE-TIME step — an account that already has a backup never needs another. The gates at
        // base-client.service.ts:1323 and :2696 refuse rotation when the stamp is set, and that is
        // exactly the correct behaviour for a returning primary: it already has its backup, as the
        // comment above states. Leaving the timestamp intact preserves the fact AND keeps the gate
        // working. Omitting the key (rather than writing null) also means an account that somehow
        // has no stamp is left untouched rather than being stamped with a fabricated value.
        message: 'Returned to buffer pool; channel capacity will be verified',
      };
      // suppressEnrolledEvent: when the old main had no buffer doc, createOrUpdate creates one; this return records
      // `returned` below, so the create must not also record `enrolled` (S1 re-review fix).
      const updatedBufferClient = await this.bufferClientService.createOrUpdate(
        existingMobile,
        bufferClientDto,
        { suppressEnrolledEvent: true },
      );
      // Identifiers only: the buffer doc carries the live Telegram session (PENDING 24-5).
      this.logger.log('Client returned to buffer pool', {
        mobile: maskMobile(existingMobile),
        clientId: updatedBufferClient?.clientId ?? existingClient.clientId,
        status: updatedBufferClient?.status,
        availableDate,
      });
      this.recordRoleEvent({
        mobile: existingMobile, clientId: updatedBufferClient?.clientId ?? existingClient.clientId, event: 'returned', pool: 'buffer',
        by: 'cms:pool-return', reason: reason ?? null, opId: roleOpId, details: { status: bufferClientDto.status ?? null, days, availableDate },
      });
      await this.notify({ title: 'Returned to pool', fields: [{ label: 'Mobile', value: existingMobile }, { label: 'Available date', value: availableDate, code: false }] });
      // True only when the old main is back as ACTIVE supply (the parked swap episode needs an active pool row).
      return bufferClientDto.status === 'active';
    } catch (error) {
      const errorDetails = parseError(error, `Error returning old client to buffer pool: ${existingMobile}`, true);
      await this.notify({ severity: 'error', title: 'Return error', fields: [{ label: 'Mobile', value: existingMobile }], details: errorDetails.message?.substring(0, 500), detailsTitle: 'Error message' });
      // Foreign 2FA (owner rule): the backup login already dropped the mobile. Retire, never release it back.
      if (isPermanentError(errorDetails) || isForeign2faError(error) || isForeign2faError(errorDetails.message)) {
        this.logger.log('Marking replaced buffer inactive:', maskMobile(existingMobile));
        const foreign = isForeign2faError(error) || isForeign2faError(errorDetails.message);
        await this.retireReplacedMobile(existingMobile, errorDetails.message, roleOpId, foreign ? { accountWide: true } : undefined);
        // await this.bufferClientService.remove(existingClientUser.mobile, 'Deactivated user');
      } else {
        // Transient failure: the cutover already happened, so the old primary is no longer
        // the live account — but it is still inUse=true/status=active. Release the
        // reservation and push availability forward so it returns to the buffer pool for a
        // later retry instead of being stranded inUse=true (excluded from every selection).
        const retryAvailableDate = this.resolveReturnAvailableDate(returnHealth ?? existingBufferClient, days);
        const released = await this.bufferClientService.update(existingMobile, {
          inUse: false,
          status: 'active',
          availableDate: retryAvailableDate,
          message: `Pool return retry after transient error: ${errorDetails.message?.substring(0, 160)}`,
        }).then(() => true).catch((updateError) => {
          this.logger.error(`Failed to release stranded pool-return reservation for ${maskMobile(existingMobile)}: ${parseError(updateError, '', false).message}`);
          return false;
        });
        if (released) {
          this.recordRoleEvent({
            mobile: existingMobile, clientId: existingClient.clientId, event: 'returned', pool: 'buffer', by: 'cms:pool-return-retry',
            reason: reason ?? null, opId: roleOpId, details: { status: 'active', days, availableDate: retryAvailableDate, error: errorDetails.message ?? null },
          });
        }
        this.logger.log(`Released pool-return reservation for ${maskMobile(existingMobile)} after transient error; available ${retryAvailableDate}`);
      }
      return false;
    }
  }

  /**
   * Picks a buffer to become `clientId`'s MAIN: seasoned rows first (buffer-seasoning.ts), each group in the scan order,
   * and logs one buffer-pick line when a row is picked.
   */
  private async pickMainCandidate<T extends { mobile: string; session?: string; sessionRotatedAt?: Date | string | null }>(
    tier: string,
    rows: T[],
    existingClientSession: string,
    probeBudget: SetupProbeBudget,
    accept: SwapProbeAcceptance = {},
    parkedPolicy: ParkedEpisodePolicy = 'exclude',
  ): Promise<SafeSetupBufferCandidate | null> {
    const nowMs = Date.now();
    const { ordered, seasonedCount } = orderBySeasoning(rows ?? [], nowMs);
    const before = probeBudget.remaining;
    const picked = await this.findSafeSetupBufferCandidate(ordered, existingClientSession, probeBudget, accept, parkedPolicy, seasonedCount);
    if (picked) {
      this.logger.log(bufferPickLogLine({
        clientId: probeBudget.clientId, tier, mobile: picked.mobile, picked: ordered.find((row) => row.mobile === picked.mobile), nowMs,
        candidates: ordered.length, seasonedCandidates: seasonedCount, probes: Math.max(0, before - probeBudget.remaining),
      }));
    }
    return picked;
  }

  private async findSafeSetupBufferCandidate(
    candidates: Array<{
      mobile: string;
      session?: string;
      availableDate?: string;
      spamStatus?: string;
      spamCheckedAt?: Date | string | null;
      limitedUntil?: Date | string | null;
    }>,
    existingClientSession: string,
    probeBudget: SetupProbeBudget = { clientId: '-', remaining: MAX_SETUP_PROBES, spentMs: 0, skipped: [] },
    accept: SwapProbeAcceptance = {},
    parkedPolicy: ParkedEpisodePolicy = 'exclude',
    freshStart = candidates?.length ?? 0,
  ): Promise<SafeSetupBufferCandidate | null> {
    // Seasoning (buffer-seasoning.ts): rows from freshStart on are fresh. While seasoned rows are tried, the last probe
    // of the budget is held back, so a fresh row still gets one probe in this request when every seasoned probe fails.
    // The total stays at the request's MAX_SETUP_PROBES (no extra Telegram load).
    let held = freshStart > 0 && freshStart < (candidates?.length ?? 0) && probeBudget.remaining > 1 ? 1 : 0;
    probeBudget.remaining -= held;
    try {
      return await this.findSafeSetupBufferCandidateInOrder(candidates, existingClientSession, probeBudget, accept, parkedPolicy, (index) => {
        if (held && index >= freshStart) {
          probeBudget.remaining += held;
          held = 0;
        }
      });
    } finally {
      probeBudget.remaining += held;
    }
  }

  private async findSafeSetupBufferCandidateInOrder(
    candidates: Array<{
      mobile: string;
      session?: string;
      availableDate?: string;
      spamStatus?: string;
      spamCheckedAt?: Date | string | null;
      limitedUntil?: Date | string | null;
    }>,
    existingClientSession: string,
    probeBudget: SetupProbeBudget,
    accept: SwapProbeAcceptance,
    parkedPolicy: ParkedEpisodePolicy,
    beforeRow: (index: number) => void,
  ): Promise<SafeSetupBufferCandidate | null> {
    let parkedOpen = new Set<string>();
    let backupChecks = 0;
    if (parkedPolicy === 'exclude' && candidates?.length) {
      const nonPhone = candidates.filter((c) => c?.mobile && parkedCanonicalMobile(c.mobile) === null).length;
      if (nonPhone > 0) {
        this.logger.warn(`[${probeBudget.clientId}] ${nonPhone} setup candidate(s) with a non-phone mobile were not checked for parked episodes`);
      }
      if (candidates.some((c) => parkedCanonicalMobile(c?.mobile) !== null)) parkedOpen = await this.parkedOpenOnce(probeBudget);
    }
    for (const [index, candidate] of (candidates ?? []).entries()) {
      beforeRow(index);
      if (!candidate?.mobile || !candidate?.session) continue;
      if (parkedOpen.size > 0 && parkedOpen.has(parkedCanonicalMobile(candidate.mobile) ?? '')) {
        // P4 re-review L1: a parked pass may be answering on this buffer (an old main resting after its swap).
        this.logger.warn(`Skipping setup candidate ${maskMobile(candidate.mobile)}: open parked-responder episode`);
        continue;
      }
      if (candidate.session === existingClientSession) {
        this.logger.warn(`Skipping setup candidate ${maskMobile(candidate.mobile)}: session matches current main client`);
        continue;
      }
      if (this.setupOwnedByAnotherClient(candidate.mobile, probeBudget.clientId)) {
        this.logger.warn(`Skipping setup candidate ${maskMobile(candidate.mobile)}: in an active setup for another client`);
        continue;
      }
      // Lease the row before anything can connect it (backup-session creation, SpamBot probe,
      // cutover): another CMS process holding it is mid-setup with this very session.
      const owner = probeBudget.leaseOwner;
      if (owner) {
        let leased = false;
        try {
          leased = await this.bufferClientService.acquireProbeLease(candidate.mobile, owner, SWAP_LEASE_TTL_MS);
        } catch (error) {
          this.logger.warn(`Skipping setup candidate ${maskMobile(candidate.mobile)}: probe lease failed (${parseError(error, '', false).message})`);
          continue;
        }
        if (!leased) {
          this.logger.warn(`[${probeBudget.clientId}] Skipping setup candidate ${maskMobile(candidate.mobile)}: leased by another CMS process`);
          probeBudget.skipped.push(`${candidate.mobile} busy in another CMS process (not probed)`);
          probeBudget.moreCandidatesPending = true;
          continue;
        }
      }
      let picked = false;
      try {
        if (!probeBudget.jobPass && probeBudget.backupCap) {
          if (backupChecks >= MAX_SETUP_BACKUP_CHECKS) {
            // This tier is done (not pending: a retry would recheck the same rows); the next tiers still run.
            this.logger.log(swapCandidateLogLine('skip', probeBudget.clientId, { reason: 'backup_cap', mobile: last4(candidate.mobile), cap: MAX_SETUP_BACKUP_CHECKS }));
            probeBudget.backupCapped = true;
            return null;
          }
          backupChecks += 1;
        }
        // Owner rule 2026-11-30: keep a working backup, never depend on it. No live backup is no reason to skip: the
        // cutover logs in a fresh one on the pool client (under the CMS lease) and a failure there never blocks it.
        const { user: backupUser, noUsersRow } = await this.storedDistinctBackup(candidate.mobile, candidate.session);
        if (noUsersRow) {
          this.logger.warn(`Skipping setup candidate ${maskMobile(candidate.mobile)}: no users row (nothing is invented)`);
          continue;
        }
        if (!backupUser) this.logger.warn(`users-session kind=backup_missing mobile=${maskMobile(candidate.mobile)}: swap candidate kept; the cutover makes a fresh backup`);
        probeBudget.lastVerdict = undefined;
        // No live backup: probe on the candidate's pool key under the CMS lease, never the default users row (an
        // expired row fails, a row holding the pool key would connect it unleased; codex review 2026-11-30).
        if (!(await this.isSpamSafeForSwap(candidate, probeBudget, accept, backupUser ? undefined : candidate.session))) continue;
        // A sibling's setup may have registered this mobile while we probed it.
        if (this.setupOwnedByAnotherClient(candidate.mobile, probeBudget.clientId)) {
          this.logger.warn(`Skipping setup candidate ${maskMobile(candidate.mobile)}: taken by another client's setup during the probe`);
          continue;
        }
        const verdict = probeBudget.lastVerdict as SetupProbeBudget['lastVerdict'];
        // An inconclusive probe tells us nothing about the limit: keep the stored one.
        const storedLimitedUntil = candidate.limitedUntil ? new Date(candidate.limitedUntil) : null;
        if (parkedPolicy === 'allow') {
          const canonical = parkedCanonicalMobile(candidate.mobile);
          if (canonical && (await this.parkedOpenOnce(probeBudget)).has(canonical)) {
            this.logger.warn(`[${probeBudget.clientId}] Rescue/degraded tier picked ${maskMobile(candidate.mobile)} with an open parked-responder episode (allowed: the cutover hook stops the parked pass)`);
          }
        }
        picked = true; // keeps its lease through the cutover; runSetup releases it
        return {
          mobile: candidate.mobile,
          session: candidate.session,
          backupUser,
          // Degraded tiers only (non-empty acceptance): tier-1 picks keep their original shape.
          ...(verdict && Object.keys(accept).some((key) => key !== 'requireClean')
            ? { spamStatus: verdict.status, limitedUntil: verdict.status === 'unknown' ? storedLimitedUntil : verdict.limitedUntil }
            : {}),
        };
      } catch (error) {
        this.logger.warn(`Skipping setup candidate ${maskMobile(candidate.mobile)}: failed to ensure distinct backup session`);
        continue;
      } finally {
        if (owner && !picked) {
          await this.bufferClientService.releaseProbeLeases(owner, candidate.mobile).catch((error: unknown) =>
            this.logger.warn(`Probe lease release failed for ${maskMobile(candidate.mobile)} (expires by TTL): ${parseError(error, '', false).message}`));
        }
      }
    }

    return null;
  }

  /**
   * Job passes: the users doc's STORED backup session, if it differs from the candidate's own.
   * Read-only (getOrEnsureDistinctUsersBackupSession may connect and create a session).
   */
  /**
   * The candidate's live, distinct users backup (null: none). noUsersRow: the mobile has no users row at all (no 2FA or
   * tgId record; not a dead backup), so it is no swap candidate. An unreadable lookup is "no backup", never a skip:
   * the backup is never a dependency (owner 2026-11-30).
   */
  private async storedDistinctBackup(mobile: string, candidateSession: string): Promise<{ user: User | null; noUsersRow: boolean }> {
    let rows: User[];
    try {
      rows = ((await this.usersService.findByMobileAnyStatus(mobile)) ?? []) as User[];
    } catch (error) {
      this.logger.warn(`users-session kind=backup_lookup_error mobile=${maskMobile(mobile)}: ${parseError(error, '', false).message}`);
      return { user: null, noUsersRow: false };
    }
    // A live row only: an expired row's key was retired, so it is no backup (2026-11-30).
    const user = rows.find((u) => u?.expired !== true);
    const backup = user?.session?.trim();
    return { user: user && backup && backup !== candidateSession.trim() ? user : null, noUsersRow: rows.length === 0 };
  }

  /** SpamBot-skipped swap candidates as a Mobile / Reason table (empty when none). */
  private probeSkipTables(...budgets: Array<SetupProbeBudget | undefined>): NotificationTable[] {
    const rows = budgets.flatMap((b) => b?.skipped ?? []).map((entry) => {
      const i = entry.indexOf(' ');
      return i < 0 ? [entry, ''] : [entry.slice(0, i), entry.slice(i + 1)];
    });
    return rows.length ? [{ title: 'Skipped: SpamBot', columns: ['Mobile', 'Reason'], rows }] : [];
  }

  /**
   * Decide whether a candidate may be swapped in, probing @SpamBot unless the account has a fresh
   * 'free' verdict. limited/harsh, an exhausted probe budget, a connect or send failure, or a
   * connection busy in another flow => false. 'unknown' (connected, but SpamBot silent or the reply
   * unrecognized) => true with a warning, so a SpamBot outage never blocks every swap.
   */
  private async isSpamSafeForSwap(
    candidate: { mobile: string; availableDate?: string; spamStatus?: string; spamCheckedAt?: Date | string | null },
    budget: SetupProbeBudget,
    accept: SwapProbeAcceptance = {},
    poolProbeSession?: string,
  ): Promise<boolean> {
    // Reader R7 of the account split (S2): freshness by the last verdict (accountHealth.verdictAt behind
    // ACCOUNT_HEALTH_READ; off = the candidate's own spamCheckedAt, no extra read).
    const r7Mode = accountFacetReadMode('health', 'R7');
    const health = r7Mode === 'off' ? healthViewFromPool(candidate) : await resolveAccountHealthView(
      accountFacetReadCollectionOf(this.clientModel, ACCOUNT_HEALTH_READ_COLLECTION), 'R7', candidate.mobile, candidate, { mode: r7Mode, logger: this.logger },
    );
    const checkedAt = health.verdictAtMs ?? 0;
    if (health.spamStatus === 'free' && checkedAt > 0 && Date.now() - checkedAt < SPAM_FREE_FRESH_MS) {
      budget.lastVerdict = { status: 'free', limitedUntil: null };
      return true;
    }
    // Each probe is capped to what is left of the request budget, so the request's total probing
    // stays within SETUP_PROBE_TIME_BUDGET_MS instead of overshooting by a whole probe.
    const probeTimeoutMs = Math.min(SPAMBOT_TOTAL_TIMEOUT_MS, SETUP_PROBE_TIME_BUDGET_MS - budget.spentMs);
    if (budget.remaining <= 0 || probeTimeoutMs < MIN_SETUP_PROBE_MS) {
      this.logger.warn(`[${budget.clientId}] Skipping setup candidate ${maskMobile(candidate.mobile)}: per-request SpamBot probe budget exhausted`);
      budget.moreCandidatesPending = true; // never swap an unprobed account; tell the caller to retry
      return false;
    }
    budget.remaining -= 1;
    const startedAt = Date.now();
    let result: SpamProbeResult;
    let probeLease: CmsLeaseAcquire | null = null;
    try {
      if (poolProbeSession?.trim()) {
        probeLease = await acquireCmsPoolLease((this.clientModel as unknown as { db?: LeaseDb })?.db, candidate.mobile, { logger: this.logger as unknown as { warn(m: string): void } });
        // Lease lost (renewal failed) while connecting or while a timed-out connect is still pending (codex review
        // 2026-11-30): tear the connection down at once; another holder may take the key next.
        probeLease.lease?.onLost(() => connectionManager.unregisterClient(candidate.mobile));
        result = probeLease.ok
          ? await probeSpamBot(candidate.mobile, { totalTimeoutMs: probeTimeoutMs, session: poolProbeSession.trim() })
          : { status: 'unknown', limitedUntil: null, busy: true, error: `pool key busy (cms lease ${probeLease.reason})` };
      } else {
        result = await probeSpamBot(candidate.mobile, { totalTimeoutMs: probeTimeoutMs });
      }
    } catch (error) {
      result = { status: 'unknown', limitedUntil: null, error: error instanceof Error ? error.message : String(error) };
    } finally {
      // A timed-out connect may still land (hotfix 2026-11-30): keep the lease (it renews) until that connect settled
      // and was disconnected, then release. Released at once, tg-platform could connect the key under it.
      const lease = probeLease?.lease;
      const pending = (result as SpamProbeResult | undefined)?.settled;
      // Codex b2-r4: release only after a verified teardown; an unverified one abandons the lease (the TTL ends it).
      const end = async () => {
        if (!lease) return;
        if (connectionManager.takeTeardownFailure?.(candidate.mobile)) {
          this.logger.warn(`cms-lease kind=teardown_unverified mobile=${maskMobile(candidate.mobile)}: lease abandoned, not released`);
          lease.abandon();
        } else {
          await lease.release();
        }
      };
      if (lease && pending) {
        void pending.then(end, end);
      } else {
        await end();
      }
    }
    budget.spentMs += Date.now() - startedAt;

    if (result.status === 'unknown' && result.busy) {
      // Another flow is connecting/holding this account; probing would tear its connection down.
      // Nothing was spent, and a retry can probe it once that flow is done.
      budget.remaining += 1;
      budget.moreCandidatesPending = true;
      this.logger.warn(`[${budget.clientId}] Skipping setup candidate ${maskMobile(candidate.mobile)}: connection in use by another flow, not probed`);
      budget.skipped.push(`${candidate.mobile} busy (not probed)`);
      return false;
    }
    if (result.status === 'unknown' && result.sendFailed) {
      // Connected but could not even message SpamBot (PEER_FLOOD, FLOOD_WAIT, auth errors): not safe.
      this.logger.warn(`[${budget.clientId}] Skipping setup candidate ${maskMobile(candidate.mobile)}: SpamBot probe send failed (${result.error || 'unknown error'})`);
      budget.skipped.push(`${candidate.mobile} probe failed: ${(result.error || 'unknown error').slice(0, 60)}`);
      if (!accept.limited && !accept.harsh) {
        await this.deferBrokenProbeCandidate(budget.clientId, candidate);
      }
      return false;
    }
    if (result.status === 'unknown' && result.connectFailed) {
      // Could not even connect the account: treat like unsafe (it could not serve as a live account either).
      this.logger.warn(`[${budget.clientId}] Skipping setup candidate ${maskMobile(candidate.mobile)}: SpamBot probe could not connect (${result.error || 'unknown error'})`);
      budget.skipped.push(`${candidate.mobile} connect failed`);
      if (!accept.limited && !accept.harsh) {
        await this.deferBrokenProbeCandidate(budget.clientId, candidate);
      }
      return false;
    }
    if (result.status === 'unknown') {
      if (accept.rejectFrozenReply && /frozen/i.test(result.replyText || '')) {
        // Degraded tiers: SpamBot answering about a frozen account means it cannot serve users.
        this.logger.warn(`[${budget.clientId}] Skipping setup candidate ${maskMobile(candidate.mobile)}: SpamBot reply mentions a frozen account`);
        budget.skipped.push(`${candidate.mobile} frozen (SpamBot reply)`);
        return false;
      }
      if (accept.requireClean) {
        // Clean-only swap (alive main): an unprobed account is never taken.
        this.logger.log(swapCandidateLogLine('skip', budget.clientId, { reason: 'probe_unknown', mobile: last4(candidate.mobile) }));
        budget.unknownRejected = true;
        budget.skipped.push(`${candidate.mobile} SpamBot inconclusive (clean-only swap)`);
        return false;
      }
      this.logger.warn(`[${budget.clientId}] SpamBot probe inconclusive for ${maskMobile(candidate.mobile)} (${result.error || 'unrecognized reply'}); allowing candidate`);
      budget.lastVerdict = { status: 'unknown', limitedUntil: null };
      return true;
    }

    const patch: Mutable<UpdateBufferClientDto> = {
      spamStatus: result.status,
      limitedUntil: result.status === 'limited' ? result.limitedUntil : null,
      spamCheckedAt: new Date(),
      spamCheckSource: 'cms-probe',
    };
    if (result.status === 'limited' && result.limitedUntil) {
      const limitDate = ClientHelperUtils.toDateString(result.limitedUntil);
      // Only ever push availability later, never earlier.
      patch.availableDate = candidate.availableDate && candidate.availableDate > limitDate ? candidate.availableDate : limitDate;
    }
    try {
      // accountHealth (S2): BufferClientService.update mirrors the AFTER doc's verdict once the pool write succeeded
      // (never ahead of the old field), named cms:swap-probe. Fire-and-forget; never throws or delays.
      await this.bufferClientService.update(candidate.mobile, patch, { accountHealthBy: 'cms:swap-probe' });
    } catch (error) {
      this.logger.warn(`[${budget.clientId}] Failed to persist SpamBot result for ${maskMobile(candidate.mobile)}: ${parseError(error, '', false).message}`);
    }
    if (result.status === 'free'
      || (result.status === 'limited' && accept.limited)
      || (result.status === 'harsh' && accept.harsh)) {
      budget.lastVerdict = { status: result.status, limitedUntil: result.status === 'limited' ? result.limitedUntil : null };
      return true;
    }

    const detail = result.status === 'limited' && result.limitedUntil
      ? `limited until ${result.limitedUntil.toISOString().slice(0, 16).replace('T', ' ')} UTC`
      : 'harsh limit (indefinite)';
    this.logger.warn(`[${budget.clientId}] Skipping setup candidate ${maskMobile(candidate.mobile)}: SpamBot ${detail}`);
    this.logger.log(swapCandidateLogLine('skip', budget.clientId, { reason: result.status, mobile: last4(candidate.mobile) }));
    budget.skipped.push(`${candidate.mobile} ${detail}`);
    return false;
  }

  /**
   * Best-effort push of a broken probe candidate's availableDate by +1 day so subsequent
   * setupClient retries advance past it instead of re-probing the same 3 accounts forever.
   * Only ever pushes availableDate later, never earlier.
   */
  private async deferBrokenProbeCandidate(
    clientId: string,
    candidate: { mobile: string; availableDate?: string },
  ): Promise<void> {
    try {
      const nextDate = ClientHelperUtils.toDateString(Date.now() + 24 * 60 * 60 * 1000);
      const availableDate = candidate.availableDate && candidate.availableDate > nextDate
        ? candidate.availableDate
        : nextDate;
      await this.bufferClientService?.update?.(candidate.mobile, { availableDate });
    } catch (error) {
      this.logger.warn(`[${clientId}] Failed to defer broken probe candidate ${maskMobile(candidate.mobile)}: ${parseError(error, '', false).message}`);
    }
  }

  /** Tier-1 eligibility for `clientId`'s own pool (also tier 2 on a sibling's pool). No availableDate. */
  private buildEligibleBufferQuery(clientId: string, mobileFilter: unknown): Omit<ClientMongoQuery, 'availableDate'> {
    return {
      clientId,
      mobile: mobileFilter,
      createdAt: { $lte: new Date(Date.now() - BUFFER_PROFILE.consumerMinAgeDays * 24 * 60 * 60 * 1000) },
      // Match the warmup graduation threshold (>= MIN_CHANNELS_FOR_MATURING). Using $gt: 200
      // excluded accounts sitting at exactly the graduation count, making them count as ready
      // supply yet never swap-eligible.
      channels: { $gte: MIN_CHANNELS_FOR_MATURING },
      status: 'active',
      inUse: { $ne: true },
      warmupPhase: WarmupPhase.SESSION_ROTATED,
      // Never swap in a harsh-limited account or one whose Telegram limit has not lifted yet.
      // Accounts without spam fields stay eligible (they are probed before the swap).
      ...buildSpamEligibleFilter(),
    };
  }

  /**
   * Readers R3 / R5 of the account split (S2), shadow / on: re-check candidates that today's pool query (old spam
   * fields) returned against accountHealth (one `_id` read, design "Join pattern"). The query itself is unchanged, so
   * the re-check can only DROP or re-order rows (fail closed), never add one the old filter excluded. A candidate is
   * dropped only in on mode, only when its merged view came from accountHealth (newer verdict) and `rejects` it.
   * Shadow and every fallback (missing / older / disagreeing doc, read error) keep every row. Never throws.
   */
  private async recheckCandidatesByHealth<T extends { mobile: string }>(
    reader: string,
    mode: AccountFacetReadMode,
    candidates: T[],
    rejects: (view: AccountHealthView, now: number) => boolean,
  ): Promise<Array<{ candidate: T; view: AccountHealthView }>> {
    const views = await resolveAccountHealthViews(
      accountFacetReadCollectionOf(this.clientModel, ACCOUNT_HEALTH_READ_COLLECTION), reader,
      candidates.map((candidate) => ({ mobile: candidate.mobile, doc: candidate as unknown as Record<string, unknown> })), { mode, logger: this.logger },
    );
    const now = Date.now();
    const kept = candidates
      .map((candidate, i) => ({ candidate, view: views[i] ?? healthViewFromPool(candidate as unknown as Record<string, unknown>) }))
      .filter(({ view }) => !(mode === 'on' && view.source === 'accountHealth' && rejects(view, now)));
    if (kept.length < candidates.length) {
      this.logger.info(`[account-facet-read] ${reader}: accountHealth dropped ${candidates.length - kept.length} of ${candidates.length} candidates`);
    }
    return kept;
  }

  /** A harsh verdict still inside its 30-day rest, anchored on the LAST verdict as buildSpamEligibleFilter is today. */
  private static harshResting(view: AccountHealthView, now: number): boolean {
    return view.spamStatus === 'harsh' && view.verdictAtMs !== null && now - view.verdictAtMs < HARSH_RECHECK_AFTER_MS;
  }

  /**
   * Reader R3: tier-1 / tier-2 candidates (buildSpamEligibleFilter rows). on drops a newer accountHealth verdict that
   * buildSpamEligibleFilter would exclude: harsh inside the rest (anchor = last verdict, as the filter, so supply R4
   * and selection agree), or a limit not lifted yet.
   */
  private async recheckSpamEligible<T extends { mobile: string }>(mode: AccountFacetReadMode, candidates: T[]): Promise<T[]> {
    const kept = await this.recheckCandidatesByHealth('R3', mode, candidates, (view, now) =>
      ClientService.harshResting(view, now) || (view.limitedUntilMs !== null && view.limitedUntilMs > now));
    return kept.map((k) => k.candidate);
  }

  /**
   * Reader R5: degraded tier rows. Tier 3 (limited; its probe acceptance rejects harsh): on drops a newer harsh
   * verdict inside the rest and orders the scanned rows by the merged limitedUntil (stable, so the query's
   * channels / createdAt order breaks ties). Tier 4 accepts any verdict, so nothing is dropped: compare-only (shadow).
   */
  private async recheckDegradedTier<T extends { mobile: string }>(tier: DegradedTier, mode: AccountFacetReadMode, candidates: T[]): Promise<T[]> {
    if (tier !== 3) {
      await this.recheckCandidatesByHealth('R5', 'shadow', candidates, () => false);
      return candidates;
    }
    const kept = await this.recheckCandidatesByHealth('R5', mode, candidates, (view, now) => ClientService.harshResting(view, now));
    if (mode !== 'on' || !kept.some((k) => k.view.source === 'accountHealth')) return kept.map((k) => k.candidate);
    const until = (view: AccountHealthView): number => view.limitedUntilMs ?? Number.POSITIVE_INFINITY;
    return kept
      .map((k, i) => ({ ...k, i }))
      .sort((a, b) => until(a.view) - until(b.view) || a.i - b.i)
      .map((k) => k.candidate);
  }

  /**
   * Degraded tiers 2-4, in the given order, sharing one probe budget. Returns the first candidate
   * that passes the users check (2FA on) and the
   * tier's SpamBot acceptance (frozen / unreachable accounts are always rejected).
   */
  private async findDegradedCandidate(
    existingClient: Client,
    tiers: DegradedTier[],
    budget: SetupProbeBudget,
    today: string,
    busyMobiles: string[],
    cleanOnly = false,
  ): Promise<{ tier: DegradedTier; candidate: SafeSetupBufferCandidate; fromClientId?: string } | null> {
    for (const tier of tiers) {
      if (budget.remaining <= 0) {
        budget.moreCandidatesPending = true;
        break;
      }
      if (tier === 2) {
        const pick = await this.findSiblingCandidate(existingClient, budget, today, busyMobiles, cleanOnly);
        if (pick) return { tier, ...pick };
        continue;
      }
      const { query, sort } = tier === 3
        ? buildTier3Query(existingClient.clientId, busyMobiles)
        : buildTier4Query(existingClient.clientId, busyMobiles);
      const scanned = await this.bufferClientService.executeQuery(query, sort, 10);
      // Reader R5 of the account split (S2): the tier query keeps today's filter + sort; behind ACCOUNT_HEALTH_READ
      // tier 3 gets a drop-only accountHealth re-check + re-order of the scanned rows; tier 4 accepts any verdict, so it
      // is compare-only (shadow). off = the rows as scanned, no extra read.
      const r5Mode = accountFacetReadMode('health', 'R5');
      const candidates = r5Mode === 'off' ? scanned : await this.recheckDegradedTier(tier, r5Mode, scanned);
      const healthy = await this.filterServingUsers(candidates);
      this.logger.info(`[${existingClient.clientId}] Degraded tier ${tier} scan`, {
        candidateCount: candidates.length,
        healthyCount: healthy.length,
      });
      // Tiers 3 / 4 keep their limit order (a limited / harsh pick is chosen by its limit, not by seasoning); the pick
      // is still logged for the seasoning measurement.
      const before = budget.remaining;
      const candidate = await this.findSafeSetupBufferCandidate(healthy, existingClient.session, budget, probeAcceptanceForTier(tier), 'allow');
      if (candidate) {
        const nowMs = Date.now();
        this.logger.log(bufferPickLogLine({
          clientId: existingClient.clientId, tier: `degraded${tier}`, mobile: candidate.mobile, picked: healthy.find((row) => row.mobile === candidate.mobile), nowMs,
          candidates: healthy.length, seasonedCandidates: orderBySeasoning(healthy, nowMs).seasonedCount, probes: Math.max(0, before - budget.remaining),
        }));
        return { tier, candidate };
      }
    }
    return null;
  }

  /**
   * Tier 2: a same-persona sibling (same dbcoll, other clientId) lends one tier-1-eligible spare,
   * only while it keeps >= SIBLING_MIN_SPARES_AFTER USABLE spares. Usable = the tier-1 query plus
   * the users check (doc present, 2FA on), i.e. everything a real tier-1 pick checks except the SpamBot probe.
   * Spares it might lose to a failed probe are counted as lost, so only the first
   * (usable - SIBLING_MIN_SPARES_AFTER) are ever tried.
   */
  private async findSiblingCandidate(
    existingClient: Client,
    budget: SetupProbeBudget,
    today: string,
    busyMobiles: string[],
    cleanOnly = false,
  ): Promise<{ candidate: SafeSetupBufferCandidate; fromClientId: string } | null> {
    const persona = (existingClient.dbcoll || '').trim().toLowerCase();
    if (!persona) {
      this.logger.log(swapCandidateLogLine('tier', existingClient.clientId, { tier: 'sibling', result: 'none', cause: 'no_persona' }));
      return null;
    }
    const siblings = (await this.findAll()).filter((client) =>
      client.clientId !== existingClient.clientId && (client.dbcoll || '').trim().toLowerCase() === persona);
    const ranked: Array<{ siblingId: string; spares: Awaited<ReturnType<BufferClientService['executeQuery']>> }> = [];
    for (const sibling of siblings) {
      const spares = await this.usableSpares(sibling.clientId, [...busyMobiles, sibling.mobile], today, budget);
      if (spares.length >= SIBLING_MIN_SPARES_AFTER + 1) ranked.push({ siblingId: sibling.clientId, spares: ClientService.lendOrder(spares) });
    }
    ranked.sort((a, b) => b.spares.length - a.spares.length || a.siblingId.localeCompare(b.siblingId));
    this.logger.info(`[${existingClient.clientId}] Degraded tier 2 scan`, {
      siblings: siblings.map((s) => s.clientId),
      lenders: ranked.map((r) => `${r.siblingId}:${r.spares.length}`),
    });
    const accept: SwapProbeAcceptance = { ...probeAcceptanceForTier(2), ...(cleanOnly ? { requireClean: true } : {}) };
    for (const { siblingId, spares } of ranked) {
      const tryable = spares.slice(0, spares.length - SIBLING_MIN_SPARES_AFTER);
      const candidate = await this.pickMainCandidate('sibling', tryable, existingClient.session, budget, accept, 'allow');
      if (candidate) {
        this.logger.log(swapCandidateLogLine('tier', existingClient.clientId, { tier: 'sibling', result: 'found', from: siblingId, lenders: ranked.length }));
        return { candidate, fromClientId: siblingId };
      }
      if (budget.remaining <= 0) break;
    }
    this.logger.log(swapCandidateLogLine('tier', existingClient.clientId, {
      tier: 'sibling', result: 'none', siblings: siblings.length, lenders: ranked.length, ...(budget.moreCandidatesPending ? { pending: true } : {}),
    }));
    return null;
  }

  /**
   * Spares a swap could use, counted without a probe (owner review 2026-11-21): the tier-1 query (due), the R3
   * re-check, a users doc with 2FA on (never the backup's state: owner rule 2026-11-30) and no open parked episode. The refill pre-check and the sibling lender count both use it, so a stale-harsh or
   * lifted-limited row (re-probed at swap time) counts as a spare, as it does for the tier-1 scan.
   */
  private async usableSpares(
    clientId: string,
    excludeMobiles: string[],
    today: string,
    budget: SetupProbeBudget,
  ): Promise<Awaited<ReturnType<BufferClientService['executeQuery']>>> {
    const scanned = await this.bufferClientService.executeQuery(
      { ...this.buildEligibleBufferQuery(clientId, { $nin: excludeMobiles }), availableDate: { $lte: today } },
      { availableDate: 1, createdAt: 1 },
    );
    const r3Mode = accountFacetReadMode('health', 'R3');
    const rows = r3Mode === 'off' ? scanned : await this.recheckSpamEligible(r3Mode, scanned);
    const serving = await this.filterServingUsers(rows);
    if (!serving.some((row) => parkedCanonicalMobile(row.mobile) !== null)) return serving;
    const parkedOpen = await this.parkedOpenOnce(budget);
    return parkedOpen.size ? serving.filter((row) => !parkedOpen.has(parkedCanonicalMobile(row.mobile) ?? '')) : serving;
  }

  /**
   * Lend order (owner review 2026-11-21): rows whose stored verdict is stale (limited / harsh, re-probed live) or
   * missing go first; 'free' rows last, the freshest at the very end. The lender keeps the last
   * SIBLING_MIN_SPARES_AFTER rows, so it keeps its freshest clean ones. Stable otherwise (availableDate, createdAt).
   */
  private static lendOrder<T extends { spamStatus?: string | null; spamCheckedAt?: Date | string | null }>(spares: T[]): T[] {
    const rank = (row: T) => (row.spamStatus === 'free' ? 2 : row.spamStatus ? 0 : 1);
    return spares
      .map((row, i) => ({ row, i }))
      .sort((a, b) => rank(a.row) - rank(b.row)
        || (rank(a.row) === 2 ? toTimeMs(a.row.spamCheckedAt) - toTimeMs(b.row.spamCheckedAt) : 0)
        || a.i - b.i)
      .map((x) => x.row);
  }

  /**
   * Degraded tiers and the spare count: keep candidates whose users doc exists with 2FA on. Never the backup's state
   * (owner rule 2026-11-30: never depend on the backup). Read-only.
   */
  private async filterServingUsers<T extends { mobile: string; session?: string }>(candidates: T[]): Promise<T[]> {
    const kept: T[] = [];
    for (const candidate of candidates) {
      try {
        // Owner rule 2026-11-30: never depend on the backup. An expired row or no live backup does not reject (the
        // cutover makes a fresh one); the account's 2FA fact, kept on its users rows, still does.
        const users = (await this.usersService.findByMobileAnyStatus(candidate.mobile)) ?? [];
        const user = users.find((u) => u?.expired !== true) ?? users[0];
        if (user && user.twoFA === true) kept.push(candidate);
        else this.logger.warn(`Skipping degraded candidate ${maskMobile(candidate.mobile)}: users doc missing or without 2FA`);
      } catch (error) {
        this.logger.warn(`Skipping degraded candidate ${maskMobile(candidate.mobile)}: users lookup failed (${parseError(error, '', false).message})`);
      }
    }
    return kept;
  }

  /** One notice when a client becomes degraded, changes tier, borrows a sibling spare, or is cleared. */
  private async notifyDegradedTransition(
    clientId: string,
    previous: Client,
    newMobile: string,
    plan: DegradedSwapPlan | null,
    upgradeFromTier?: DegradedTier,
  ): Promise<void> {
    if (plan?.markerTier) {
      const harsh = plan.markerTier === 4;
      await this.notify({
        severity: harsh ? 'critical' : 'warning',
        title: upgradeFromTier ? 'Degraded upgrade' : 'Degraded swap',
        summary: upgradeFromTier
          ? `Moved from degraded tier ${upgradeFromTier} to tier ${plan.markerTier}`
          : harsh
            ? 'Dead main replaced by a HARSH-limited buffer (tier 4): inbound replies only until a better buffer exists'
            : `Dead main replaced by a degraded buffer (tier ${plan.markerTier}); the swap-maintenance job will move it up`,
        fields: [
          { label: 'Client ID', value: clientId },
          { label: 'Tier', value: String(plan.markerTier), code: false },
          { label: 'New mobile', value: last4(newMobile) },
          { label: 'Old mobile', value: last4(previous.mobile) },
          { label: 'Limited until', value: plan.limitedUntil ? new Date(plan.limitedUntil).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : (harsh ? 'indefinite' : 'unknown'), code: false },
          ...(plan.fromClientId ? [{ label: 'Borrowed from', value: plan.fromClientId }] : []),
          { label: 'Reason', value: plan.reason.substring(0, 80), code: false },
        ],
      });
      return;
    }
    if (plan?.fromClientId) {
      // Tier 2 meets tier-1 rules: no marker, but the lender's pool shrank, so say so once.
      await this.notify({
        severity: 'warning',
        title: 'Buffer borrowed',
        summary: `${isDeadSwapReason(plan.reason) ? 'Dead main' : 'Main'} replaced by a spare borrowed from ${plan.fromClientId} (meets tier-1 rules; no degraded marker)`,
        fields: [
          { label: 'Client ID', value: clientId },
          { label: 'Borrowed from', value: plan.fromClientId },
          { label: 'New mobile', value: last4(newMobile) },
          { label: 'Old mobile', value: last4(previous.mobile) },
          { label: 'Reason', value: plan.reason.substring(0, 80), code: false },
        ],
      });
    }
    if (previous.degraded) {
      await this.notify({
        severity: 'success',
        title: 'Degraded cleared',
        summary: `Moved from degraded tier ${previous.degraded.tier} to a normal (tier 1) buffer`,
        fields: [
          { label: 'Client ID', value: clientId },
          { label: 'New mobile', value: last4(newMobile) },
          { label: 'Old mobile', value: last4(previous.mobile) },
        ],
      });
    }
  }

  /** Clients currently running on a degraded-swap account. */
  async findDegradedClients(): Promise<Client[]> {
    return this.clientModel.find({ degraded: { $exists: true, $ne: null } }).lean<Client[]>().exec();
  }

  /**
   * Swap-maintenance job (every 30 min, run-claimed in the scheduler). Three passes over a fresh
   * read of `clients`, each client handled by at most one pass per run:
   *   1. rescue:  live-session evidence only: clients.deadMain for the CURRENT mobile with an owner
   *               dead reason (tg-aut reported it via /setupClient). users / pool rows are never
   *               evidence (CMS writes them when the BACKUP session fails). Waits
   *               DEAD_MAIN_HANDOFF_WAIT_MS after the last report (tg-aut's handoff ladder runs
   *               first), then runs the normal dead-reason setupClient (all configured tiers).
   *   2. upgrade: degraded clients (alive). If the current account now meets tier-1 rules (its
   *               limit expired, say) the marker is cleared without a swap (not an attempt);
   *               otherwise only strictly better tiers are tried.
   *   3. refill:  a main whose stored SpamBot verdict (at most MAIN_SPAM_STATUS_FRESH_MS old) says
   *               limited/harsh, once a tier-1 buffer exists. Tier-1 rules only, reason POOL_REFILL.
   * Every pass: at most 3 setup attempts per run (RESCUE / UPGRADE / POOL_REFILL _MAX_PER_RUN) and a
   * per-client episode persisted on clients.swapRetry: 30 min doubling after each miss, hard stop
   * after PASS_MAX_ATTEMPTS (one notice), re-armed only by a pool-fingerprint or mobile change. Job
   * passes never create a backup session (jobPass). Every swap goes through runSetup: the same
   * per-client lock, cross-process leases, 4-min cooldown, guards and notices as /setupClient. One
   * client's error is a 'failed' row; it never aborts the run.
   */
  async runSwapMaintenance(): Promise<{ rescue: SwapMaintenanceResult[]; upgrade: SwapMaintenanceResult[]; refill: SwapMaintenanceResult[] }> {
    const clients = await this.clientModel.find({}).lean<Client[]>().exec();
    const states = new Map<string, Awaited<ReturnType<ClientService['readMainState']>>>();
    for (const client of clients) {
      if (client?.clientId && client.mobile) states.set(client.clientId, await this.readMainState(client));
    }
    const handled = new Set<string>();
    const rescue = await this.rescueDeadMains(clients.filter((c) => states.get(c.clientId)?.dead), states, handled, clients);
    const upgrade = await this.upgradeDegradedClients(
      clients.filter((c) => !handled.has(c.clientId) && c.degraded && !states.get(c.clientId)?.dead),
      states,
      clients,
    );
    for (const row of upgrade) handled.add(row.clientId);
    const refill = await this.refillLimitedMains(
      clients.filter((c) => !handled.has(c.clientId) && !c.degraded && states.get(c.clientId)?.limited),
      clients,
      states,
    );
    return { rescue, upgrade, refill };
  }

  /** What CMS knows about a client's current main, read fresh (no cache). Never touches Telegram. */
  private async readMainState(client: Client): Promise<{
    dead: boolean;
    evidence?: string;
    limited: boolean;
    buffer: Awaited<ReturnType<BufferClientService['findOne']>> | null;
    userExpired: boolean;
    /** Reader R8 (limited) of the account split: the buffer doc's health fields, or accountHealth behind
     * ACCOUNT_HEALTH_READ (+ _READERS). */
    health: AccountHealthView;
    /** Reader R9 (currentMeetsTier1): same, under its own reader id (one accountHealth read serves both). */
    tier1Health: AccountHealthView;
  }> {
    // Rescue evidence comes from the live session only (tg-aut's dead report), never from users /
    // pool rows: CMS expires those when the BACKUP session (users[0].session) fails.
    const dead = isDeadMainEvidence(client.deadMain, client.mobile);
    const evidence = dead ? `tg-aut reported ${String(client.deadMain!.reason).substring(0, 120)}` : undefined;
    let buffer: Awaited<ReturnType<BufferClientService['findOne']>> | null = null;
    let users: User[] = [];
    try {
      buffer = (await this.bufferClientService.findOne(client.mobile, false)) ?? null;
      users = (await this.usersService.findByMobileAnyStatus(client.mobile)) ?? [];
    } catch (error) {
      this.logger.warn(`[${client.clientId}] Could not read main state: ${parseError(error, '', false).message}`);
      return { dead, evidence, limited: false, buffer: null, userExpired: false, health: healthViewFromPool(null), tier1Health: healthViewFromPool(null) };
    }
    // Used by currentMeetsTier1 only (a degraded account with expired users docs is not "tier 1").
    const userExpired = users.length > 0 && users.every((u) => u.expired === true);
    // off for both R8 and R9 = no call, no extra await (mode read synchronously, as every other reader).
    const anyHealthRead = accountFacetReadMode('health', 'R8') !== 'off' || accountFacetReadMode('health', 'R9') !== 'off';
    const views = buffer && anyHealthRead
      ? await resolveAccountHealthViewsByReader(accountFacetReadCollectionOf(this.clientModel, ACCOUNT_HEALTH_READ_COLLECTION), ['R8', 'R9'], [{ mobile: client.mobile, doc: buffer }], { logger: this.logger })
      : null;
    const health = views ? views.R8[0] : healthViewFromPool(buffer);
    const tier1Health = views ? views.R9[0] : healthViewFromPool(buffer);
    const now = Date.now();
    const limitedUntilMs = health.limitedUntilMs ?? 0;
    // Freshness by the last verdict (accountHealth.verdictAt when switched; today bufferClients.spamCheckedAt).
    const checkedAtMs = health.verdictAtMs ?? 0;
    // A stale verdict says nothing about today: refill trusts it only when fresh.
    const fresh = checkedAtMs > 0 && now - checkedAtMs <= MAIN_SPAM_STATUS_FRESH_MS;
    const limited = !dead && !!buffer && fresh && (
      health.spamStatus === 'harsh' || (health.spamStatus === 'limited' && limitedUntilMs > now)
    );
    return { dead, evidence, limited, buffer, userExpired, health, tier1Health };
  }

  /**
   * Fingerprint of the client's candidate pool (own pool + same-persona siblings). Read fresh; no
   * Telegram. See swapPoolFingerprint for what changes it.
   */
  private async poolFingerprint(client: Client, clients: Client[]): Promise<string> {
    const persona = (client.dbcoll || '').trim().toLowerCase();
    const ids = new Set<string>([client.clientId]);
    if (persona) {
      for (const other of clients) {
        if (other.clientId && (other.dbcoll || '').trim().toLowerCase() === persona) ids.add(other.clientId);
      }
    }
    const rows = await this.bufferClientService.executeQuery({ clientId: { $in: [...ids] }, status: 'active' });
    return swapPoolFingerprint(rows as unknown as PoolFingerprintRow[], Date.now(), ClientHelperUtils.getTodayDateString());
  }

  /** Where this client's rescue / upgrade / refill episode stands (persisted on clients.swapRetry). */
  private async passDecision(pass: SwapRetryPass, client: Client, clients: Client[]): Promise<SwapRetryDecision> {
    const decision = swapRetryDecision(client.swapRetry, pass, client.mobile, await this.poolFingerprint(client, clients), Date.now());
    if (decision.kind === 'due' && decision.rearmed) {
      this.logger.log(`[${client.clientId}] ${pass}: candidate pool changed since attempt ${client.swapRetry?.attempts}; episode re-armed`);
    }
    return decision;
  }

  /**
   * Persist the outcome of one attempt. A swap ends the episode (the cutover also $unsets it). A
   * miss counts; the PASS_MAX_ATTEMPTS-th miss is the hard stop with ONE notice. Both writes run
   * after runSetup released its lease, so each is conditional on the mobile and the swapRetry state
   * this pass read (swapRetryReadFilter): a stale pass never erases or overwrites a newer episode or
   * a concurrent cutover. A skipped write logs `swap-retry kind=skip`.
   */
  private async notePassOutcome(
    pass: SwapRetryPass,
    client: Client,
    clients: Client[],
    decision: Extract<SwapRetryDecision, { kind: 'due' }>,
    swapped: boolean,
  ): Promise<number> {
    const read = client.swapRetry || null;
    if (swapped) {
      // The cutover already $unsets swapRetry in its transaction; this clear is only for a swap
      // path that left the read episode in place.
      if (!read) {
        this.logger.log(`swap-retry kind=skip op=clear reason=no_state client=${client.clientId} pass=${pass}`);
        return 0;
      }
      const cleared = await this.clientModel.updateOne(
        { clientId: client.clientId, ...swapRetryReadFilter(read) },
        { $unset: { swapRetry: '' } },
      ).exec();
      if ((cleared.matchedCount || 0) === 1) {
        this.logger.log(`swap-retry kind=cleared client=${client.clientId} pass=${pass}`);
      } else {
        this.logger.log(`swap-retry kind=skip op=clear reason=not_current client=${client.clientId} pass=${pass}`);
      }
      return 0;
    }
    const attempts = decision.attempts + 1;
    const now = Date.now();
    const stopped = attempts >= PASS_MAX_ATTEMPTS;
    const keepSince = !decision.rearmed && decision.attempts > 0 && client.swapRetry?.since;
    const state: ClientSwapRetryState = {
      pass,
      mobile: client.mobile,
      attempts,
      nextAt: new Date(now + passRetryDelayMs(attempts)),
      // After the attempt: its own probes (spamStatus writes) must not count as a pool change.
      poolFingerprint: await this.poolFingerprint(client, clients),
      since: keepSince ? new Date(client.swapRetry!.since) : new Date(now),
      stoppedAt: stopped ? new Date(now) : null,
    };
    const written = await this.clientModel.updateOne(
      { clientId: client.clientId, ...this.passGenerationFilter(client) },
      { $set: { swapRetry: state } },
    ).exec();
    if ((written.matchedCount || 0) !== 1) {
      this.logger.log(`swap-retry kind=skip op=record reason=not_current client=${client.clientId} pass=${pass} attempts=${attempts}`);
      return attempts;
    }
    this.logger.log(`swap-retry kind=recorded client=${client.clientId} pass=${pass} attempts=${attempts}${stopped ? ' stopped=true' : ''}`);
    if (stopped) {
      const text = {
        rescue: { severity: 'critical' as const, title: 'Rescue stopped', summary: `${client.clientId} stuck on dead main, rescue stopped after ${attempts} tries, will retry when the pool changes` },
        upgrade: { severity: 'warning' as const, title: 'Upgrade stopped', summary: `${client.clientId} stays on its degraded (tier ${client.degraded?.tier ?? '?'}) account, upgrade stopped after ${attempts} tries, will retry when the pool changes` },
        refill: { severity: 'warning' as const, title: 'Pool refill stopped', summary: `${client.clientId} stays on its SpamBot-limited main, pool refill stopped after ${attempts} tries, will retry when the pool changes` },
      }[pass];
      await this.notify({
        ...text,
        fields: [
          { label: 'Client ID', value: client.clientId },
          { label: 'Mobile', value: last4(client.mobile) },
          { label: 'Since', value: state.since.toISOString() },
        ],
      });
    }
    return attempts;
  }

  /**
   * Matches the clients row only while it is still the generation a swap pass read: same main
   * (mobile, swappedAt), same session (sessionChangedAt: a same-mobile session refresh advances it
   * and clears deadMain) and the same swapRetry state. Writes that run after the setup lease is
   * released (notePassOutcome, the upgrade pass's degraded clear) carry it, so a stale pass never
   * overwrites a repair or a newer episode.
   */
  private passGenerationFilter(client: Client): Record<string, unknown> {
    return {
      mobile: client.mobile,
      swappedAt: client.swappedAt ?? null,
      sessionChangedAt: client.sessionChangedAt ?? null,
      ...(client.swapRetry ? swapRetryReadFilter(client.swapRetry) : { swapRetry: null }),
    };
  }

  /**
   * One job attempt for one client: runSetup, then the episode bookkeeping. A CMS cooldown /
   * another process's lease / a 'disabled' answer is not an attempt (nothing was probed).
   */
  private async runPassAttempt(
    pass: SwapRetryPass,
    client: Client,
    all: Client[],
    decision: Extract<SwapRetryDecision, { kind: 'due' }>,
    request: SetupClientQueryDto,
    internal: SetupInternalOptions,
  ): Promise<SwapMaintenanceResult> {
    let result: SetupClientResult;
    try {
      result = await this.runSetup(client.clientId, request, { ...internal, jobPass: true });
    } catch (error) {
      parseError(error, `[${client.clientId}] ${pass} failed`, false);
      return { clientId: client.clientId, status: 'failed', attempts: await this.notePassOutcome(pass, client, all, decision, false) };
    }
    // Nothing was probed: CMS cooldown / another process's lease, or AUTO_CLIENT_SETUP off.
    // stale_main (refill): the main changed under the sweep; this client's retry episode is not touched.
    if (result.status === 'cooldown' || result.status === 'disabled' || result.status === 'stale_main') return { clientId: client.clientId, status: result.status };
    // A clean-only pass that found candidates but got only inconclusive SpamBot answers: SpamBot may be down. Not a
    // miss toward the PASS_MAX_ATTEMPTS hard stop; the episode is left as read.
    if (result.status === 'no_candidate' && result.probeUnknown) {
      this.logger.log(`swap-retry kind=skip op=record reason=probe_unknown client=${client.clientId} pass=${pass}`);
      return { clientId: client.clientId, status: result.status };
    }
    const used = await this.notePassOutcome(pass, client, all, decision, result.swapped);
    return {
      clientId: client.clientId,
      status: result.status,
      ...(result.swapped ? {} : { attempts: used }),
      ...(decision.rearmed ? { rearmed: true } : {}),
      ...(result.degradedTier ? { degradedTier: result.degradedTier } : {}),
      ...(result.newMobile ? { newMobile: result.newMobile } : {}),
    };
  }

  private async rescueDeadMains(
    clients: Client[],
    states: Map<string, Awaited<ReturnType<ClientService['readMainState']>>>,
    handled: Set<string>,
    all: Client[],
  ): Promise<SwapMaintenanceResult[]> {
    const results: SwapMaintenanceResult[] = [];
    let attempts = 0;
    for (const client of clients) {
      handled.add(client.clientId); // a dead main is never upgraded or refilled
      if (attempts >= RESCUE_MAX_PER_RUN) break;
      try {
        const reportedAt = client.deadMain?.at ? new Date(client.deadMain.at).getTime() : 0;
        if (Date.now() - reportedAt < DEAD_MAIN_HANDOFF_WAIT_MS) {
          // tg-aut's own handoff ladder for this report is still running: let it finish.
          results.push({ clientId: client.clientId, status: 'waiting_handoff' });
          continue;
        }
        const decision = await this.passDecision('rescue', client, all);
        if (decision.kind !== 'due') {
          results.push({ clientId: client.clientId, status: decision.kind === 'stopped' ? 'stopped' : 'skipped_cooldown', attempts: decision.attempts });
          continue;
        }
        attempts++;
        const evidence = states.get(client.clientId)?.evidence || String(client.deadMain?.reason);
        this.logger.warn(`[${client.clientId}] Rescue: current main ${maskMobile(client.mobile)} is dead (${evidence}); running setupClient`);
        const row = await this.runPassAttempt('rescue', client, all, decision,
          { days: 0, archiveOld: false, formalities: false, reason: `${DEAD_MAIN_RESCUE_REASON}: ${client.deadMain!.reason}` }, {});
        results.push({ ...row, ...(client.degraded?.tier ? { fromTier: client.degraded.tier } : {}) });
      } catch (error) {
        parseError(error, `[${client.clientId}] rescue failed`, false);
        results.push({ clientId: client.clientId, status: 'failed' });
      }
    }
    return results;
  }

  /**
   * Upgrade pass: for each degraded (alive) client, clear the marker when the current account now
   * meets tier-1 rules (not an attempt), else look for a strictly better tier and swap up (at most
   * UPGRADE_MAX_PER_RUN attempts per run, same episode backoff + hard stop as rescue). The current
   * account is alive, so a swap is a normal one: the degraded account returns to the pool
   * (archiveOld) with its availableDate held to its limit. Sequential, one client at a time.
   */
  async upgradeDegradedClients(
    clients?: Client[],
    states?: Map<string, Awaited<ReturnType<ClientService['readMainState']>>>,
    all?: Client[],
  ): Promise<SwapMaintenanceResult[]> {
    const results: SwapMaintenanceResult[] = [];
    const list = clients ?? await this.findDegradedClients();
    const pool = all ?? await this.clientModel.find({}).lean<Client[]>().exec();
    let attempts = 0;
    for (const client of list) {
      const fromTier = client.degraded?.tier;
      if (fromTier !== 2 && fromTier !== 3 && fromTier !== 4) continue;
      try {
        const state = states?.get(client.clientId) ?? await this.readMainState(client);
        if (this.currentMeetsTier1(client, state)) {
          // Fenced on the degraded marker and the generation this sweep read (passGenerationFilter):
          // a newer retry episode, swap or session refresh since the snapshot keeps the row untouched.
          const cleared = await this.clientModel.updateOne(
            {
              clientId: client.clientId,
              ...this.passGenerationFilter(client),
              'degraded.tier': fromTier,
            },
            { $unset: { degraded: '', swapRetry: '' } },
          ).exec();
          if ((cleared.modifiedCount || 0) !== 1) {
            this.logger.log(`degraded-clear kind=skip reason=not_current client=${client.clientId} tier=${fromTier}`);
          } else {
            this.logger.log(`degraded-clear kind=cleared client=${client.clientId} tier=${fromTier}`);
            const cached = this.clientsMap.get(client.clientId);
            if (cached) {
              const { degraded: _dropped, ...rest } = cached;
              this.clientsMap.set(client.clientId, rest as Client);
            }
            await this.notify({
              severity: 'success',
              title: 'Degraded cleared',
              summary: `Current account now meets tier-1 rules (was degraded tier ${fromTier}); kept, no swap`,
              fields: [{ label: 'Client ID', value: client.clientId }, { label: 'Mobile', value: last4(client.mobile) }],
            });
            results.push({ clientId: client.clientId, fromTier, status: 'cleared' });
          }
          continue;
        }
        if (attempts >= UPGRADE_MAX_PER_RUN) continue; // clears above still run for every client
        const decision = await this.passDecision('upgrade', client, pool);
        if (decision.kind !== 'due') {
          results.push({ clientId: client.clientId, fromTier, status: decision.kind === 'stopped' ? 'stopped' : 'skipped_cooldown', attempts: decision.attempts });
          continue;
        }
        attempts++;
        const row = await this.runPassAttempt('upgrade', client, pool, decision,
          { days: 0, archiveOld: true, formalities: true, reason: DEGRADED_UPGRADE_REASON }, { upgradeFromTier: fromTier });
        results.push({ ...row, fromTier });
      } catch (error) {
        parseError(error, `[${client.clientId}] degraded upgrade failed`, false);
        results.push({ clientId: client.clientId, fromTier, status: 'failed' });
      }
    }
    return results;
  }

  /**
   * Tier-1 rules applied to the CURRENT (in-use) account, from stored state only: CMS never probes
   * a live main (a second connection on a non-renewable session). A stale harsh verdict does not
   * count as cleared (tier 1 would re-probe it; we cannot).
   */
  private currentMeetsTier1(client: Client, state: Awaited<ReturnType<ClientService['readMainState']>>): boolean {
    const buffer = state.buffer;
    if (!buffer || state.dead || state.userExpired) return false;
    const now = Date.now();
    const markerUntil = client.degraded?.limitedUntil ? new Date(client.degraded.limitedUntil).getTime() : 0;
    // Pool source keeps today's expression exactly (an unparsable limitedUntil gives NaN, which fails `<= now`).
    const docUntil = state.tier1Health.source === 'accountHealth'
      ? (state.tier1Health.limitedUntilMs ?? 0)
      : (buffer.limitedUntil ? new Date(buffer.limitedUntil).getTime() : 0);
    const createdAt = (buffer as { createdAt?: Date | string }).createdAt;
    return buffer.clientId === client.clientId
      && buffer.status === 'active'
      && buffer.warmupPhase === WarmupPhase.SESSION_ROTATED
      && (buffer.channels ?? 0) >= MIN_CHANNELS_FOR_MATURING
      && (!createdAt || new Date(createdAt).getTime() <= now - BUFFER_PROFILE.consumerMinAgeDays * 24 * 60 * 60 * 1000)
      && state.tier1Health.spamStatus !== 'harsh'
      && docUntil <= now
      && markerUntil <= now;
  }

  /**
   * Pool-refill pass: swap a SpamBot-limited (alive, not degraded) main once a tier-1 buffer exists. Owner
   * 2026-11-19: never when the limit is short (poolRefillSkip) or the client was swapped in the last 24 h;
   * such a skip touches no retry episode.
   */
  private async refillLimitedMains(
    clients: Client[],
    all: Client[],
    states: Map<string, Awaited<ReturnType<ClientService['readMainState']>>>,
  ): Promise<SwapMaintenanceResult[]> {
    const results: SwapMaintenanceResult[] = [];
    const today = ClientHelperUtils.getTodayDateString();
    let attempts = 0;
    for (const client of clients) {
      if (attempts >= POOL_REFILL_MAX_PER_RUN) break;
      try {
        // runSwapMaintenance passes only clients whose state says limited, so the state is always there.
        const health = states.get(client.clientId)!.health;
        const skip = poolRefillSkip(client, health, Date.now());
        if (skip) {
          this.logger.log(poolRefillLogLine('skip', client.clientId, skip === 'skipped_recent_swap' ? 'recent_swap' : 'short_limit', client, health, Date.now()));
          results.push({ clientId: client.clientId, status: skip });
          continue;
        }
        const decision = await this.passDecision('refill', client, all);
        if (decision.kind !== 'due') {
          results.push({ clientId: client.clientId, status: decision.kind === 'stopped' ? 'stopped' : 'skipped_cooldown', attempts: decision.attempts });
          continue;
        }
        // Cheap pre-check (no probe, no notice): only ask setupClient when the own pool keeps a usable spare after
        // the swap (owner 2026-11-21): the last one is kept for a dead main. Usable = usableSpares (the tier-1
        // scan's rules without the probe; stale verdicts count, they are re-probed at swap time).
        const busy = await this.busyCandidateMobiles(client.clientId, client.mobile);
        const spares = await this.usableSpares(client.clientId, busy, today, { clientId: client.clientId, remaining: 0, spentMs: 0, skipped: [] });
        if (spares.length <= 1) {
          const reason = spares.length ? 'last_spare' : 'no_spare';
          this.logger.log(poolRefillLogLine('skip', client.clientId, reason, client, health, Date.now(), `usableSpares=${spares.length}`));
          if (spares.length) results.push({ clientId: client.clientId, status: 'skipped_last_spare' });
          continue;
        }
        attempts++;
        const row = await this.runPassAttempt('refill', client, all, decision,
          { days: 0, archiveOld: true, formalities: true, reason: POOL_REFILL_REASON },
          { refillSnapshot: { mobile: client.mobile, swappedAtMs: toTimeMs(client.swappedAt) } });
        // stale_main already wrote its own kind=skip line inside the lease.
        if (row.status !== 'stale_main') {
          this.logger.log(poolRefillLogLine('swap', client.clientId, POOL_REFILL_REASON, client, health, Date.now(), `result=${row.status}`));
        }
        results.push(row);
      } catch (error) {
        parseError(error, `[${client.clientId}] pool refill failed`, false);
        results.push({ clientId: client.clientId, status: 'failed' });
      }
    }
    return results;
  }

  /** Mobiles that may never be a swap candidate for `clientId` (see handleSetupClient). */
  private async busyCandidateMobiles(clientId: string, existingMobile: string): Promise<string[]> {
    const busy = new Set<string>([existingMobile]);
    for (const mobile of this.telegramService.getActiveClientSetupMobiles()) busy.add(mobile);
    for (const client of await this.findAll()) {
      if (client.clientId !== clientId && client.mobile) busy.add(client.mobile);
    }
    // Client-channel owners are never swapped in (owner 2026-12-07).
    for (const mobile of await channelOwnerExclusion((this.clientModel as unknown as { db?: DbLike })?.db)) busy.add(mobile);
    return [...busy];
  }

  /** True when `mobile` has an in-flight setup registered by a different client. */
  private setupOwnedByAnotherClient(mobile: string, clientId: string): boolean {
    const setup = this.telegramService.getActiveClientSetup(mobile);
    return !!setup && setup.newMobile === mobile && setup.clientId !== clientId;
  }

  /** The clientId whose live main is `mobile`, ANY client including the caller (fresh read, no cache). */
  private async clientUsingMobile(mobile: string): Promise<string | null> {
    try {
      const owner = await this.clientModel.findOne({ mobile }, { clientId: 1, mobile: 1 }).lean<Pick<Client, 'clientId' | 'mobile'>>().exec();
      return owner && owner.mobile === mobile ? owner.clientId : null;
    } catch (error) {
      this.logger.warn(`Could not check the owner of ${maskMobile(mobile)}: ${parseError(error, '', false).message}`);
      // Unknown owner: treat as taken, so a failure path never touches a possibly-live main.
      return 'unknown';
    }
  }

  /** The degraded plan of THIS client's in-flight cutover of `mobile` (never another client's). */
  private degradedPlanFor(clientId: string, mobile: string): DegradedSwapPlan | null {
    const plan = this.degradedPlans.get(`${clientId}:${mobile}`);
    return plan && plan.clientId === clientId ? plan : null;
  }

  /**
   * Daily summary: every degraded client, plus clients with zero tier-1-eligible spares (the next
   * dead account there would go degraded). Sends nothing when both lists are empty.
   */
  async sendDegradedSummary(): Promise<{ degraded: number; emptyPools: number; stuck: number }> {
    const degraded = await this.findDegradedClients();
    // Rescue / refill episodes at the hard stop, still on the same main (a new main ends the episode).
    const stuck = (await this.clientModel.find({ 'swapRetry.stoppedAt': { $ne: null } }).lean<Client[]>().exec())
      .filter((c) => c.swapRetry?.stoppedAt && c.swapRetry.mobile === c.mobile);
    const today = ClientHelperUtils.getTodayDateString();
    const emptyPools: string[] = [];
    for (const client of await this.findAll()) {
      const spares = await this.bufferClientService.executeQuery(
        { ...this.buildEligibleBufferQuery(client.clientId, { $ne: client.mobile }), availableDate: { $lte: today } },
        undefined,
        1,
      );
      if (!spares.length) emptyPools.push(client.clientId);
    }
    if (!degraded.length && !emptyPools.length && !stuck.length) return { degraded: 0, emptyPools: 0, stuck: 0 };
    const tables: NotificationTable[] = [];
    if (degraded.length) {
      tables.push({
        title: 'Degraded clients',
        columns: ['Client', 'Tier', 'Mobile', 'Since', 'Limited until'],
        rows: degraded.map((c) => [
          c.clientId,
          String(c.degraded?.tier ?? '?'),
          last4(c.mobile),
          c.degraded?.since ? new Date(c.degraded.since).toISOString().slice(0, 10) : '?',
          c.degraded?.limitedUntil ? new Date(c.degraded.limitedUntil).toISOString().slice(0, 10) : (c.degraded?.tier === 4 ? 'indefinite' : '-'),
        ]),
      });
    }
    if (emptyPools.length) {
      tables.push({ title: 'No eligible spare (pool empty)', columns: ['Client'], rows: emptyPools.map((id) => [id]) });
    }
    if (stuck.length) {
      tables.push({
        title: 'Stuck (retries stopped until the pool changes)',
        columns: ['Client', 'Pass', 'Mobile', 'Tries', 'Stopped'],
        rows: stuck.map((c) => [
          c.clientId,
          c.swapRetry!.pass,
          last4(c.mobile),
          String(c.swapRetry!.attempts),
          new Date(c.swapRetry!.stoppedAt!).toISOString().slice(0, 16),
        ]),
      });
    }
    const deadStuck = stuck.some((c) => c.swapRetry?.pass === 'rescue');
    await this.notify({
      severity: deadStuck || degraded.some((c) => c.degraded?.tier === 4) ? 'error' : 'warning',
      title: 'Degraded daily',
      summary: `${degraded.length} degraded client(s); ${emptyPools.length} client(s) with no eligible spare; ${stuck.length} stuck client(s)`,
      tables,
    });
    return { degraded: degraded.length, emptyPools: emptyPools.length, stuck: stuck.length };
  }

  private async assertDistinctUserBackupSession(mobile: string, activeSession: string): Promise<User> {
    let user: User | null;
    try {
      user = await this.bufferClientService.getOrEnsureDistinctUsersBackupSession(mobile, activeSession);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      throw error;
    }
    if (!user) {
      throw new BadRequestException(`Failed to create distinct backup session for ${mobile}`);
    }

    if (user.session?.trim() && user.session.trim() !== activeSession.trim()) {
      return user;
    }
    throw new BadRequestException(`Distinct backup session was not persisted for ${mobile}`);
  }

  async updateClient(clientId: string, message: string = '', skipDeploy = false, throwOnFailure = false, skipUsername = false): Promise<boolean> {
    this.logger.log(`Updating Client: ${clientId} - ${message}`);
    if (!this.canUpdateClient(clientId)) return false;
    const client = await this.findOne(clientId);
    if (!client) {
      const notFoundError = new NotFoundException(`Client not found: ${clientId}`);
      this.logger.error(notFoundError.message);
      if (throwOnFailure) throw notFoundError;
      return false;
    }
    try {
      this.lastUpdateMap.set(clientId, Date.now());
      const telegramClient = await connectionManager.getClient(client.mobile, { handler: false });
      if (!telegramClient) throw new Error(`Unable to fetch Telegram client for ${client.mobile}`);
      await sleep(2000);
      const me = await telegramClient.getMe();
      if (!me) throw new Error(`Unable to fetch 'me' for ${clientId}`);
      const activeAssignment = await this.getActiveClientAssignment(client);
      const mirroredActiveName = this.buildMirroredActiveName(activeAssignment, '');
      if (mirroredActiveName && client.name !== mirroredActiveName) {
        await this.update(clientId, { name: mirroredActiveName });
        client.name = mirroredActiveName;
        this.logger.debug(`[${clientId}] Mirrored active buffer name onto client document`, {
          mirroredActiveName,
        });
      }
      if (!skipUsername) {
        await this.updateClientUsername(client, me, activeAssignment);
      } else {
        this.logger.debug(`[${clientId}] Skipping username update — already set from buffer`);
      }
      const nameBioReady = await this.updateClientIdentity(client, telegramClient, me, activeAssignment);
      const privacyReady = await this.updateClientPrivacy(client, telegramClient);
      const photosReady = await this.updateClientPhotos(client, telegramClient, activeAssignment);
      await this.stampActiveBufferLifecycle(client.mobile, {
        ...(nameBioReady ? { nameBioUpdatedAt: new Date() } : {}),
        ...(privacyReady ? { privacyUpdatedAt: new Date() } : {}),
        ...(photosReady ? { profilePicsUpdatedAt: new Date() } : {}),
      });
      await this.notify({ severity: 'success', title: 'Client updated', fields: [{ label: 'Client ID', value: clientId }, { label: 'Mobile', value: client.mobile }, { label: 'Reason', value: message, code: false }] });
      if (!skipDeploy && client.deployKey) await fetchWithTimeout(client.deployKey);
      return true;
    } catch (error) {
      this.lastUpdateMap.delete(clientId);
      const errorDetails = parseError(error, `[${clientId}] [${client.mobile}] updateClient failed`);
      const errorMessage = error instanceof Error ? error.message : String(error);
      await this.notify({ severity: 'error', title: 'Update failed', fields: [{ label: 'Client ID', value: clientId }, { label: 'Mobile', value: client.mobile }, { label: 'Reason', value: message, code: false }], details: errorMessage?.substring(0, 500), detailsTitle: 'Error message' });
      if (isPermanentError(errorDetails)) {
        this.logger.warn(`Permanent error while updating active client ${clientId}; manual review required for ${maskMobile(client.mobile)}`);
      }
      if (throwOnFailure) throw error;
      return false;
    } finally {
      await connectionManager.unregisterClient(client.mobile);
    }
  }

  private canUpdateClient(clientId: string): boolean {
    const lastUpdate = this.lastUpdateMap.get(clientId) || 0;
    if (Date.now() - lastUpdate < CONFIG.UPDATE_CLIENT_COOLDOWN) {
      const waitTime = Math.ceil((CONFIG.UPDATE_CLIENT_COOLDOWN - (Date.now() - lastUpdate)) / 1000);
      this.logger.log(
        `Skipping update for ${clientId} - cooldown not elapsed. Try again in ${waitTime} seconds`,
      );
      return false;
    }
    return true;
  }

  private buildMirroredActiveName(assignment: PersonaAssignmentLike | null | undefined, fallback: string): string {
    const mirroredName = [
      assignment?.assignedFirstName?.trim(),
      assignment?.assignedLastName?.trim(),
    ]
      .filter((part): part is string => !!part)
      .join(' ')
      .trim();

    return mirroredName || fallback;
  }

  private getExpectedClientName(client: Client, activeAssignment: PersonaAssignmentRecord | null): string {
    return this.buildMirroredActiveName(activeAssignment, client.name);
  }

  private async stampActiveBufferLifecycle(mobile: string, update: Pick<UpdateBufferClientDto, 'nameBioUpdatedAt' | 'privacyUpdatedAt' | 'profilePicsUpdatedAt'>) {
    if (!mobile || Object.keys(update).length === 0) {
      return;
    }

    try {
      await this.bufferClientService.update(mobile, update);
      this.logger.debug(`Stamped active buffer lifecycle state for ${maskMobile(mobile)}`, update);
    } catch (error) {
      this.logger.warn(`Failed to stamp active buffer lifecycle state for ${maskMobile(mobile)}`);
      parseError(error, `[${mobile}] Failed to stamp active buffer lifecycle state`);
    }
  }

  private async updateClientUsername(client: Client, me: Api.User, activeAssignment: PersonaAssignmentRecord | null) {
    // Username was already set during buffer warmup — skip if Telegram still has it
    if (client.username && me.username === client.username) {
      this.logger.debug(`[${client.clientId}] Username @${me.username} matches stored value, skipping update`);
      return;
    }
    const updatedUsername = await this.telegramService.updateUsernameForAClient(
      client.mobile,
      client.clientId,
      this.getExpectedClientName(client, activeAssignment),
      me.username,
    );
    if (updatedUsername) {
      await this.update(client.clientId, { username: updatedUsername });
      this.logger.log(`[${client.clientId}] Username updated to: ${updatedUsername}`);
      await sleep(10000);
    } else {
      this.logger.warn(`[${client.clientId}] Failed to update username`);
    }
  }

  private async updateClientIdentity(client: Client, tgManager: TelegramManager, me: Api.User, activeAssignment: PersonaAssignmentRecord | null): Promise<boolean> {
    const hasIdentityAssignment = !!(
      activeAssignment?.assignedFirstName?.trim() ||
      activeAssignment?.assignedLastName?.trim() ||
      activeAssignment?.assignedBio != null
    );

    if (!hasIdentityAssignment) {
      this.logger.debug(`[${client.clientId}] Skipping active identity update: no active buffer assignment present`);
      return false;
    }

    const expectedFirstName = activeAssignment?.assignedFirstName?.trim() || '';
    const expectedLastName = activeAssignment?.assignedLastName?.trim() || '';
    const expectedBio = activeAssignment?.assignedBio ?? null;
    const fullUser = await tgManager.client.invoke(
      new Api.users.GetFullUser({ id: new Api.InputUserSelf() }),
    ) as Api.users.UserFull & { users?: Api.User[] };
    const currentLastName = fullUser?.users?.[0]?.lastName || '';
    const currentBio = fullUser?.fullUser?.about || null;
    const firstNameWrong = !!expectedFirstName && !nameMatchesAssignment(me?.firstName || '', expectedFirstName);
    const lastNameWrong = activeAssignment?.assignedLastName != null && !lastNameMatches(currentLastName, expectedLastName);
    const bioWrong = expectedBio != null && !bioMatches(currentBio, expectedBio);

    if (firstNameWrong || lastNameWrong || bioWrong) {
      const expectedDisplayName = [expectedFirstName, expectedLastName].filter(Boolean).join(' ');
      this.logger.log(`[${client.clientId}] Active identity mismatch. Actual: ${[me.firstName, currentLastName].filter(Boolean).join(' ')}, Expected: ${expectedDisplayName || '(none)'}, BioExpected: ${expectedBio ?? '(skip)'}`);
      await tgManager.client.invoke(new Api.account.UpdateProfile({
        ...(expectedFirstName ? { firstName: expectedFirstName } : {}),
        ...(activeAssignment?.assignedLastName != null ? { lastName: expectedLastName } : {}),
        ...(expectedBio != null ? { about: expectedBio } : {}),
      }));
      await sleep(5000);
    } else {
      this.logger.log(`[${client.clientId}] Active identity already correct`);
    }

    return true;
  }

  private async updateClientPrivacy(client: Client, tgManager: TelegramManager): Promise<boolean> {
    await tgManager.updatePrivacy();
    this.logger.log(`[${client.clientId}] Privacy settings updated`);
    await sleep(5000);
    return true;
  }

  private async updateClientPhotos(
    client: Client,
    telegramClient: TelegramManager,
    activeAssignment: PersonaAssignmentRecord | null,
  ): Promise<boolean> {
    const photos = await telegramClient.client.invoke(
      new Api.photos.GetUserPhotos({ userId: 'me', offset: 0 }),
    );
    const photoCount = photos?.photos?.length || 0;
    const profilePicUrls = (activeAssignment?.assignedProfilePics || [])
      .filter((url) => typeof url === 'string' && url.trim().length > 0)
      .slice(0, 3);
    const canManagePhotos = profilePicUrls.length >= 2;

    if (!canManagePhotos) {
      this.logger.warn(`[${client.clientId}] Skipping profile photo update: active buffer assignment does not have at least 2 profile pic URLs`);
      return false;
    }

    if (photoCount < 2) {
      this.logger.warn(`[${client.clientId}] No profile photos found. Uploading new ones...`);
      if (photoCount > 0) await telegramClient.deleteProfilePhotos();
      await sleep(6000 + Math.random() * 3000);
      for (let index = 0; index < profilePicUrls.length; index++) {
        const url = profilePicUrls[index];
        const tempPath = path.join('/tmp', `client-profile-${client.clientId}-${Date.now()}-${index}.jpg`);
        try {
          const buffer = await downloadFileFromUrl(url);
          fs.writeFileSync(tempPath, buffer);
          await telegramClient.updateProfilePic(tempPath);
          this.logger.debug(`[${client.clientId}] Uploaded profile photo from URL`, { url });
          await sleep(20000 + Math.random() * 15000);
        } finally {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        }
      }
    } else {
      this.logger.log(`[${client.clientId}] Profile photos already exist (${photoCount})`);
    }

    return true;
  }

  async updateClients() {
    const clients = await this.findAll();
    for (const client of clients) {
      await this.updateClient(client.clientId, `Force Updating Client: ${client.clientId}`);
    }
  }

  async executeQuery(query: ExecuteClientQueryDto['query'], sort?: ClientQuerySort, limit?: number, skip?: number): Promise<Client[]> {
    if (!query) throw new BadRequestException('Query is invalid.');
    const queryExec = this.clientModel.find(query);
    if (sort) queryExec.sort(sort);
    if (limit) queryExec.limit(limit);
    if (skip) queryExec.skip(skip);
    return queryExec.exec();
  }

  async getPersonaPool(clientId: string) {
    const client = await this.findOne(clientId, false);
    if (!client) return null;
    return {
      firstNames: client.firstNames || [],
      bufferLastNames: client.bufferLastNames || [],
      promoteLastNames: client.promoteLastNames || [],
      bios: client.bios || [],
      profilePics: client.profilePics || [],
      dbcoll: (client.dbcoll || '').toLowerCase(),
    };
  }

  private buildPersonaAssignmentFilter(clientId: string): Record<string, unknown> {
    return {
      clientId,
      status: 'active',
      $or: [
        { assignedFirstName: { $ne: null } },
        { assignedLastName: { $ne: null } },
        { assignedBio: { $ne: null } },
        { 'assignedProfilePics.0': { $exists: true } },
      ],
    };
  }

  private hasPersonaAssignment<T extends PersonaAssignmentLike>(doc: T | null | undefined): doc is T {
    return !!doc && !!(
      doc.assignedFirstName ||
      doc.assignedLastName ||
      doc.assignedBio ||
      doc.assignedProfilePics?.length
    );
  }

  async getActiveClientAssignment(client: Partial<Client> | null | undefined): Promise<PersonaAssignmentRecord | null> {
    if (!client?.clientId || !client.mobile) {
      return null;
    }

    let bufferDoc: BufferPersonaAssignmentDoc | null = null;
    try {
      bufferDoc = await this.bufferClientService.model
        .findOne(
          { clientId: client.clientId, mobile: client.mobile },
          {
            mobile: 1,
            assignedFirstName: 1,
            assignedLastName: 1,
            assignedBio: 1,
            assignedProfilePics: 1,
          },
        )
        .lean();
    } catch (error) {
      this.logger.warn(`[${client.clientId}] Failed to load active buffer assignment for ${maskMobile(client.mobile)}`);
      return null;
    }

    if (!this.hasPersonaAssignment(bufferDoc)) {
      return null;
    }

    return {
      mobile: bufferDoc?.mobile || '',
      assignedFirstName: bufferDoc?.assignedFirstName || null,
      assignedLastName: bufferDoc?.assignedLastName || null,
      assignedBio: bufferDoc?.assignedBio || null,
      assignedProfilePics: bufferDoc?.assignedProfilePics || [],
      source: 'activeClient',
    };
  }

  async getExistingAssignments(clientId: string, scope: 'all' | 'buffer' | 'activeClient') {
    const assignments: PersonaAssignmentRecord[] = [];

    const projection = {
      mobile: 1, assignedFirstName: 1, assignedLastName: 1,
      assignedBio: 1, assignedProfilePics: 1,
    };
    const filter = this.buildPersonaAssignmentFilter(clientId);

    if (scope === 'all' || scope === 'buffer') {
      const buffers = await this.bufferClientService.model
        .find(filter, projection).lean();
      assignments.push(...buffers.map(b => ({
        mobile: b.mobile,
        assignedFirstName: b.assignedFirstName,
        assignedLastName: b.assignedLastName || null,
        assignedBio: b.assignedBio || null,
        assignedProfilePics: b.assignedProfilePics || [],
        source: 'buffer' as const,
      })));
    }
    if (scope === 'all' || scope === 'activeClient') {
      const client = await this.findOne(clientId, false);
      const activeClientAssignment = await this.getActiveClientAssignment(client);
      const alreadyIncluded = activeClientAssignment
        ? assignments.some((assignment) => assignment.mobile === activeClientAssignment.mobile)
        : false;
      if (activeClientAssignment && !alreadyIncluded) {
        assignments.push(activeClientAssignment);
      }
    }

    this.logger.debug(`[${clientId}] Existing persona assignments fetched`, {
      scope,
      assignmentCount: assignments.length,
      sources: assignments.map((assignment) => assignment.source),
    });
    return { assignments };
  }

}
