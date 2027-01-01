import TelegramManager from '../TelegramManager';
import { parseError } from '../../../utils/parseError';
import { TelegramLogger } from './telegram-logger';
import { BadRequestException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { UsersService } from '../../users/users.service';
import { ConnectionStatusDto } from '../dto/connection-management.dto';
import { withTimeout } from '../../../utils/withTimeout';
import { sleep } from 'telegram/Helpers';
import { getBotsServiceInstance } from '../../../utils';
import { ChannelCategory } from '../../bots/channel-category.enum';
import isPermanentError from '../../../utils/isPermanentError';
import type { CmsPoolLease } from '../../shared/cms-pool-lease';
import { emitAcctEvent, errorCodeToken, type ConnectWhy } from '../../shared/acct-event';

/** Error prefix: a default connect refused because users[0].session is the pool key (never a session verdict). */
export const POOL_KEY_DEFAULT_CONNECT_REFUSED = 'POOL_KEY_DEFAULT_CONNECT_REFUSED';
export const CMS_LEASE_LOST_DURING_CONNECT = 'CMS_LEASE_LOST_DURING_CONNECT';

interface User {
    mobile: string;
    session: string;
    tgId?: string;
}

interface ClientInfo {
    client: TelegramManager;
    lastUsed: number;
    autoDisconnect: boolean;
    state: 'connecting' | 'connected' | 'disconnected' | 'error';
    connectionAttempts: number;
    lastError?: string;
    /** Session string this client was built with (users session, or the caller's explicit session). */
    session?: string;
    /** Set when the caller asked for a specific session (e.g. the pool session). Default callers never reuse it. */
    explicitSession?: boolean;
    /** CMS lease on the pool key a default connect resolved to (yal-a0 re-review): held for this client's life. */
    lease?: CmsPoolLease;
}

/** The session the last default (users-session) connect for a mobile used. Evidence for the retire guard. */
export interface SessionUse {
    session: string;
    at: number;
}

interface GetClientOptions {
    autoDisconnect?: boolean;
    handler?: boolean;
    timeout?: number;
    forceReconnect?: boolean;
    /**
     * Connect with THIS session instead of users[0].session (health check: the pool session). Never shared
     * with default callers: they get CLIENT_BUSY_OTHER_SESSION while it is registered.
     */
    session?: string;
    /** Why the caller connects: printed on the `acct-event kind=connect` line only (pool and acct come from acct-event). */
    why?: ConnectWhy;
}

/** Thrown when a mobile already has a client on a different session. Not permanent: callers retry later. */
export const CLIENT_BUSY_OTHER_SESSION = 'CLIENT_BUSY_OTHER_SESSION';
/** Idle cutoff and cleanup tick. The CMS lease cap (CMS_LEASE_MAX_LIFETIME_MS) must stay above their sum. */
export const CONNECTION_IDLE_TIMEOUT_MS = 300000; // 5 minutes
export const CONNECTION_CLEANUP_INTERVAL_MS = 60000; // 1 minute

class ConnectionManager {
    private static instance: ConnectionManager | null = null;
    private clients = new Map<string, ClientInfo>();
    // Per-mobile in-flight dedup: concurrent getClient(mobile) calls share ONE
    // build promise instead of each creating a client. Without this, two callers
    // racing for the same mobile both run createNewClient and the second overwrites
    // the first in `clients` — leaking the first manager's live MTProto connection.
    private inFlight = new Map<string, Promise<TelegramManager>>();
    /** Which kind of build is in flight per mobile (explicit session or default), so joins never cross sessions. */
    private inFlightExplicit = new Map<string, string | undefined>();
    /** Last default connect per mobile (users session). Read by the retire guard as failure evidence. */
    private lastSessionUse = new Map<string, SessionUse>();
    private readonly SESSION_USE_TTL_MS = 30 * 60 * 1000;
    private logger = new TelegramLogger('ConnectionManager');
    private cleanupTimer: NodeJS.Timeout | null = null;
    private usersService: UsersService | null = null;
    private isShuttingDown = false;

    // Configuration
    private readonly MAX_CONNECTIONS = 50;
    private readonly IDLE_TIMEOUT = CONNECTION_IDLE_TIMEOUT_MS;
    private readonly CLEANUP_INTERVAL = CONNECTION_CLEANUP_INTERVAL_MS;
    private readonly MAX_RETRY_ATTEMPTS = 3;

    private constructor() {
        this.startCleanup();
    }

    public static getInstance(): ConnectionManager {
        if (!ConnectionManager.instance) {
            ConnectionManager.instance = new ConnectionManager();
        }
        return ConnectionManager.instance;
    }

    public setUsersService(usersService: UsersService): void {
        this.usersService = usersService;
    }

    public async getClient(mobile: string, options: GetClientOptions = {}): Promise<TelegramManager> {
        if (!mobile) {
            throw new BadRequestException('Mobile number required');
        }

        if (this.isShuttingDown) {
            throw new InternalServerErrorException('Manager is shutting down');
        }

        if (this.clients.size >= this.MAX_CONNECTIONS) {
            await this.forceCleanup();
            if (this.clients.size >= this.MAX_CONNECTIONS) {
                throw new InternalServerErrorException('Connection limit reached');
            }
        }

        const { autoDisconnect = true, handler = true, forceReconnect = false } = options;
        const explicitSession = options.session?.trim() || undefined;

        // One mobile, one session at a time: a client (or build) on another session is never reused, joined
        // or replaced. Replacing would leak its MTProto connection; reusing would run a default caller on the
        // pool key a live process holds.
        const current = this.clients.get(mobile);
        const pendingExplicit = this.inFlight.has(mobile) ? this.inFlightExplicit.get(mobile) : null;
        const clash = (current && !this.sameKind(current, explicitSession))
            || (pendingExplicit !== null && pendingExplicit !== explicitSession);
        if (clash) {
            throw new Error(`${CLIENT_BUSY_OTHER_SESSION}: ${mobile} has a client on another session`);
        }

        // Fast path: reuse a healthy client without taking the in-flight lock.
        const existing = this.clients.get(mobile);
        if (existing && !forceReconnect && existing.state === 'connected' && this.isClientHealthy(existing)) {
            this.updateLastUsed(mobile);
            this.logger.info(mobile, 'Reusing healthy client');
            return existing.client;
        }

        // If a build for this mobile is already in flight, join it instead of
        // starting a second one. (forceReconnect always starts a fresh build.)
        if (!forceReconnect) {
            const pending = this.inFlight.get(mobile);
            if (pending) {
                this.logger.info(mobile, 'Joining in-flight client build');
                return pending;
            }
        }

        const buildPromise = (async () => {
            try {
                const existingClient = this.clients.get(mobile);
                if (existingClient && !forceReconnect) {
                    if (existingClient.state === 'connected' && this.isClientHealthy(existingClient)) {
                        this.updateLastUsed(mobile);
                        this.logger.info(mobile, 'Reusing healthy client');
                        return existingClient.client;
                    }
                }

                // Clean up old client if exists
                if (existingClient) {
                    this.logger.info(mobile, 'Cleaning up old client');
                    await this.unregisterClient(mobile);
                    await sleep(3000);
                }

                return await this.createNewClient(mobile, { autoDisconnect, handler, session: explicitSession, why: options.why });
            } catch (error) {
                this.logger.error(mobile, 'getClient error', error);
                throw error;
            }
        })();

        this.inFlight.set(mobile, buildPromise);
        this.inFlightExplicit.set(mobile, explicitSession);
        try {
            return await buildPromise;
        } finally {
            // Only clear if it's still ours (a later forceReconnect may have replaced it).
            if (this.inFlight.get(mobile) === buildPromise) {
                this.inFlight.delete(mobile);
                this.inFlightExplicit.delete(mobile);
            }
        }
    }

    private sameKind(info: ClientInfo, explicitSession: string | undefined): boolean {
        if (!explicitSession) return info.explicitSession !== true;
        return info.explicitSession === true && info.session === explicitSession;
    }

    /**
     * The session the last default connect for `mobile` used (within 30 min), or null. The retire guard reads
     * it when a caller did not pass the failed session: the failure then came from this session.
     */
    public lastSessionUsed(mobile: string): SessionUse | null {
        const use = this.lastSessionUse.get(mobile);
        if (!use) return null;
        if (Date.now() - use.at > this.SESSION_USE_TTL_MS) {
            this.lastSessionUse.delete(mobile);
            return null;
        }
        return use;
    }

    /** One `acct-event kind=connect` line per build, ok or failed. The log call never throws or changes the result. */
    private async createNewClient(mobile: string, options: { autoDisconnect: boolean; handler: boolean; session?: string; why?: ConnectWhy }): Promise<TelegramManager> {
        const why = options.why ?? 'other';
        try {
            const manager = await this.buildNewClient(mobile, options);
            emitAcctEvent({ kind: 'connect', mobile, result: 'ok', fields: [['why', why]] });
            return manager;
        } catch (error) {
            emitAcctEvent({ kind: 'connect', mobile, result: 'failed', reason: errorCodeToken(error), fields: [['why', why]] });
            throw error;
        }
    }

    private async buildNewClient(mobile: string, options: { autoDisconnect: boolean; handler: boolean; session?: string }): Promise<TelegramManager> {
        if (!this.usersService) {
            throw new InternalServerErrorException('UsersService not initialized');
        }

        let session: string;
        let sessionMobile: string;
        let lease: CmsPoolLease | undefined;
        if (options.session) {
            // Explicit session (pool session): no users lookup, no users-session fallback.
            session = options.session;
            sessionMobile = mobile;
        } else {
            const users = await this.usersService.search({ mobile });
            const user = users[0] as User;
            if (!user) {
                throw new NotFoundException(`[Connection Manager]\nUser not found : ${mobile}`);
            }
            session = user.session;
            sessionMobile = user.mobile;
            // Hotfix 2026-11-30: a users row can hold the pool key itself (enrolment copies it until rotation). A default
            // connect on it while anyone holds that key (inUse, a live / parked / CMS lease) is a second holder:
            // AUTH_KEY_DUPLICATED, then a live account retired. Refused before any connect; a read error refuses too
            // (fail closed). Not a permanent error. Warmup on an idle pre-rotation account still connects.
            const verdict = await this.usersService.defaultConnectVerdict(mobile, session);
            if (!verdict.allow) {
                this.logger.warn(mobile, `Default connect refused: the users session is the pool key and it is held (${verdict.why})`);
                throw new Error(`${POOL_KEY_DEFAULT_CONNECT_REFUSED}: pool key of ${mobile.slice(-4).padStart(8, '*')} is held (${verdict.why})`);
            }
            // Free pool key: the verdict took the CMS lease for this connect; it lives and dies with this client.
            lease = verdict.lease;
            this.lastSessionUse.set(mobile, { session, at: Date.now() });
        }

        const telegramManager = new TelegramManager(session, sessionMobile);

        // Initialize client info
        const clientInfo: ClientInfo = {
            client: telegramManager,
            lastUsed: Date.now(),
            autoDisconnect: options.autoDisconnect,
            state: 'connecting',
            connectionAttempts: 1,
            session,
            explicitSession: !!options.session,
            ...(lease ? { lease } : {}),
        };

        this.clients.set(mobile, clientInfo);
        // Lease lost (renewal failed or the M2 lifetime cap): off the key before another holder takes it.
        lease?.onLost(() => {
            // Still building (codex b2-r4): close the socket now, since a build can outlast the lease TTL. The build
            // then fails or sees lease.lost, destroys again, and releases only after that teardown is verified.
            if (clientInfo.state === 'connecting') {
                this.logger.warn(mobile, 'cms lease lost while connecting: closing the pending client now');
                void Promise.resolve().then(() => telegramManager.destroy()).catch(() => undefined);
                return;
            }
            if (this.clients.get(mobile) === clientInfo) void this.unregisterClient(mobile);
        });

        try {
            // Create client with timeout
            await telegramManager.createClient(options.handler);
            
            // Wait a bit for client to stabilize
            await sleep(500);
            
            // Verify client was actually created
            if (!telegramManager.client) {
                throw new Error(`Client creation failed - client is null after createClient() for ${mobile}`);
            }
            
            // Validate connection
            await this.validateConnection(mobile, telegramManager);
            if (lease?.lost) throw new Error(`${CMS_LEASE_LOST_DURING_CONNECT}: ${mobile.slice(-4).padStart(8, '*')}`);

            // Update client state
            clientInfo.state = 'connected';
            clientInfo.connectionAttempts = 1;
            delete clientInfo.lastError;
            this.clients.set(mobile, clientInfo);
            return telegramManager;
        } catch (error) {
            if (lease?.lost) {
                // Not a Telegram verdict: the key may now be someone else's. Off it, never re-registered; release only
                // after a verified teardown.
                this.logger.warn(mobile, 'Client creation stopped: cms lease lost during connect');
                clientInfo.state = 'disconnected';
                if (this.clients.get(mobile) === clientInfo) this.clients.delete(mobile);
                let closed = false;
                try { await telegramManager.destroy(); closed = (telegramManager as { lastDestroyOk?: boolean }).lastDestroyOk !== false; } catch { /* not verified */ }
                if (closed) await lease.release(); else lease.abandon();
                throw error;
            }
            this.logger.error(mobile, 'Client creation failed', error);
            await this.handleConnectionError(mobile, clientInfo, error as Error, session);
            await this.unregisterClient(mobile);
            throw error;
        }
    }

    private async validateConnection(mobile: string, client: TelegramManager): Promise<void> {
        if (!client) {
            throw new Error("TelegramManager instance not initialized");
        }
        
        if (!client.client) {
            throw new Error(`Client not initialized for ${mobile} - createClient may have failed`);
        }
        
        if (!client.client.connected) {
            throw new Error(`Client not connected for ${mobile}`);
        }
        
        await withTimeout(() => client.client.getMe(), {
            errorMessage: `getMe TimeOut for ${mobile}\napiId: ${client.apiId}\napiHash:${client.apiHash}`,
            maxRetries: 3,
            throwErr: true
        });
    }

    private isClientHealthy(clientInfo: ClientInfo): boolean {
        const now = Date.now();
        const isConnected = clientInfo.client?.connected() === true;
        const isNotStale = (now - clientInfo.lastUsed) < this.IDLE_TIMEOUT;
        const hasNoErrors = clientInfo.state === 'connected' && !clientInfo.lastError;

        return isConnected && isNotStale && hasNoErrors;
    }

    private async handleConnectionError(mobile: string, clientInfo: ClientInfo, error: Error, failedSession: string): Promise<void> {
        clientInfo.lastError = error.message;
        clientInfo.state = 'error';
        this.clients.set(mobile, clientInfo);

        const errorDetails = parseError(error, mobile, false);
        let markedAsExpired: boolean = false;
        // Handle permanent failures
        if (isPermanentError(errorDetails)) {
            this.logger.info(mobile, 'Marking user as expired due to permanent error');
            try {
                // expireAccount is the single source of truth: it marks the user
                // doc expired AND cascades to deactivate any matching buffer /
                // promote pool records, so a permanently-lost account can't be
                // left active in the pools. The failed session goes with it: a dead
                // users session must not retire a pool doc that runs on another key.
                await this.usersService!.expireAccount(
                    mobile,
                    `Permanent connection error: ${errorDetails.message?.substring(0, 120) || 'unknown'}`,
                    undefined,
                    { failedSession },
                );
                markedAsExpired = true;
            } catch (updateError) {
                this.logger.error(mobile, 'Failed to mark user as expired', updateError);
            }
        }

        try {
            const botsService = getBotsServiceInstance();
            if (botsService) {
                await botsService.sendMessageByCategory(ChannelCategory.ACCOUNT_LOGIN_FAILURES, {
                    severity: 'error',
                    title: 'Connection error',
                    fields: [
                        { label: 'Mobile', value: mobile },
                        { label: 'Marked expired', value: String(markedAsExpired), code: false },
                        { label: 'Error', value: errorDetails.message?.substring(0, 200), code: false },
                    ],
                });
            }
        } catch (notificationError) {
            this.logger.error(mobile, 'Failed to send error notification', notificationError);
        }
    }

    private readonly teardownFailures = new Map<string, number>();

    /**
     * True (once) when the last unregister of `mobile` could not verify the socket closed. A caller holding a CMS lease
     * on that key must then abandon it (TTL), not release it: another holder could connect next to ours.
     */
    public takeTeardownFailure(mobile: string): boolean {
        const failed = this.teardownFailures.has(mobile);
        this.teardownFailures.delete(mobile);
        return failed;
    }

    /** Destroy and forget the client (see disconnectClient). */
    public async unregisterClient(mobile: string): Promise<void> {
        await this.disconnectClient(mobile);
    }

    /**
     * Destroy and forget the client. False = the destroy failed or timed out, so the connection may still be up
     * (L3: callers holding a pool-key lease must not release it then). True = destroyed, or nothing registered.
     */
    public async disconnectClient(mobile: string): Promise<boolean> {
        const clientInfo = this.clients.get(mobile);
        if (!clientInfo) return true;

        // this.logger.info(mobile, 'Removing client', { state: clientInfo.state });

        let destroyed = false;
        try {
            clientInfo.state = 'disconnected';

            await withTimeout(() => clientInfo.client.destroy(), {
                timeout: 30000,
                errorMessage: "Client destroy timeout"
            });
            // Codex b2-r3: TelegramManager.destroy() swallows teardown failures; it records whether the socket closed.
            destroyed = (clientInfo.client as { lastDestroyOk?: boolean }).lastDestroyOk !== false;
            if (!destroyed) this.logger.error(mobile, 'Client teardown not verified', new Error('destroy and sender fallback both failed'));
        } catch (error) {
            this.logger.error(mobile, 'Error destroying client', error);
        } finally {
            if (!destroyed) this.teardownFailures.set(mobile, Date.now());
            if (this.clients.get(mobile) === clientInfo) this.clients.delete(mobile);
            // this.logger.info(mobile, 'Client removed from registry');
            // A default connect's pool-key lease: released only after a clean destroy; otherwise left to its TTL.
            if (clientInfo.lease) {
                if (destroyed) await clientInfo.lease.release();
                else clientInfo.lease.abandon();
            }
        }
        return destroyed;
    }

    private updateLastUsed(mobile: string): void {
        const clientInfo = this.clients.get(mobile);
        if (clientInfo) {
            clientInfo.lastUsed = Date.now();
            this.clients.set(mobile, clientInfo);
        }
    }

    public hasClient(mobile: string): boolean {
        const clientInfo = this.clients.get(mobile);
        return clientInfo !== undefined && clientInfo.state === 'connected';
    }

    /**
     * Read-only view for callers that must not disturb another flow's connection:
     * 'none' = nothing registered or building; 'healthy' = getClient() would reuse it as-is;
     * 'busy' = a build is in flight or the registered client is unhealthy, so getClient() would
     * join that build or tear the client down and rebuild it.
     */
    public getReuseState(mobile: string): 'none' | 'healthy' | 'busy' {
        if (this.inFlight.has(mobile)) return 'busy';
        const clientInfo = this.clients.get(mobile);
        if (!clientInfo) return 'none';
        return clientInfo.state === 'connected' && this.isClientHealthy(clientInfo) ? 'healthy' : 'busy';
    }

    /** Last time any caller used this mobile's client (undefined when not registered). */
    public getLastUsed(mobile: string): number | undefined {
        return this.clients.get(mobile)?.lastUsed;
    }

    public getClientState(mobile: string): ConnectionStatusDto | undefined {
        const clientInfo = this.clients.get(mobile);
        if (!clientInfo) return undefined;

        return {
            autoDisconnect: clientInfo.autoDisconnect,
            connectionAttempts: clientInfo.connectionAttempts,
            lastUsed: clientInfo.lastUsed,
            state: clientInfo.state,
            lastError: clientInfo.lastError
        };
    }

    public getConnectionStats(): {
        total: number;
        connected: number;
        connecting: number;
        disconnected: number;
        error: number;
    } {
        const stats = {
            total: this.clients.size,
            connected: 0,
            connecting: 0,
            disconnected: 0,
            error: 0
        };

        for (const client of this.clients.values()) {
            stats[client.state]++;
        }

        return stats;
    }

    private async cleanup(): Promise<void> {
        if (this.isShuttingDown) return;

        const now = Date.now();
        const toRemove: string[] = [];
        for (const [mobile, use] of this.lastSessionUse.entries()) {
            if (now - use.at > this.SESSION_USE_TTL_MS) this.lastSessionUse.delete(mobile);
        }

        // this.logger.info('ConnectionManager', `Starting cleanup - ${this.clients.size} clients`);

        for (const [mobile, clientInfo] of this.clients.entries()) {
            const isIdle = (now - clientInfo.lastUsed) > this.IDLE_TIMEOUT;
            const shouldAutoDisconnect = clientInfo.autoDisconnect && isIdle;
            // Idle/stale cleanup applies ONLY to clients that opted into auto-disconnect.
            // A client acquired with autoDisconnect:false explicitly asked to stay alive while a
            // caller holds it (lastUsed isn't refreshed during a long op), so it must not be torn
            // down for being "stale" — only on a real error or exhausted retries. Destroying it
            // mid-operation breaks security-critical warmup steps and risks false account expiry.
            const isStale = clientInfo.autoDisconnect && (now - clientInfo.lastUsed) > (this.IDLE_TIMEOUT * 2);
            const isErrored = clientInfo.state === 'error';
            const tooManyAttempts = clientInfo.connectionAttempts >= this.MAX_RETRY_ATTEMPTS;
            // A keep-alive (autoDisconnect:false) client is exempt from idle/stale cleanup, but a
            // client whose underlying socket has DIED is not "in use" — it must still be reaped or
            // it leaks forever (state stays 'connected' since nothing flips it on a late drop). Only
            // treat it as dead once it's also idle, so we never reap a client mid-operation.
            const isDeadSocket = isIdle && clientInfo.client?.connected?.() === false;

            if (shouldAutoDisconnect || isStale || isErrored || tooManyAttempts || isDeadSocket) {
                this.logger.info(mobile, 'Marking for cleanup', {
                    shouldAutoDisconnect,
                    isStale,
                    isErrored,
                    tooManyAttempts,
                    idleTime: now - clientInfo.lastUsed
                });
                toRemove.push(mobile);
            }
        }

        // Remove clients in parallel with limit
        const removePromises = toRemove.slice(0, 10).map(mobile =>
            this.unregisterClient(mobile).catch(error =>
                this.logger.error(mobile, 'Cleanup removal failed', error)
            )
        );

        if (removePromises.length > 0) {
            await Promise.allSettled(removePromises);
            this.logger.info('Default', `Cleanup completed - removed ${removePromises.length} clients`);
        }
    }

    private async forceCleanup(): Promise<void> {
        this.logger.info('Default', 'Force cleanup triggered');

        const target = Math.ceil(this.MAX_CONNECTIONS * 0.2); // free ~20%

        // Prefer evicting DISPOSABLE clients first — auto-disconnect, errored, or disconnected —
        // so we don't tear down an in-use keep-alive (autoDisconnect:false, connected) client just
        // because its lastUsed looks old (lastUsed isn't refreshed during long-held operations).
        // Within each tier, oldest-first. Fall back to keep-alive clients only if still over.
        const entries = Array.from(this.clients.entries());
        const evictionPriority = ([, info]: [string, ClientInfo]): number => {
            if (info.state === 'error') return 0;
            if (info.autoDisconnect) return 1;
            if (info.state === 'disconnected') return 2;
            return 3; // in-use keep-alive — evict last
        };
        const ordered = entries
            .sort((a, b) => {
                const pa = evictionPriority(a), pb = evictionPriority(b);
                return pa !== pb ? pa - pb : a[1].lastUsed - b[1].lastUsed;
            })
            .slice(0, target)
            .map(([mobile]) => mobile);

        for (const mobile of ordered) {
            await this.unregisterClient(mobile);
        }

        this.logger.info('Default', `Force cleanup completed - removed ${ordered.length} clients`);
    }

    public async forceReconnect(mobile: string): Promise<TelegramManager> {
        this.logger.info(mobile, 'Force reconnect requested');
        await this.unregisterClient(mobile);
        return this.getClient(mobile, { forceReconnect: true });
    }

    private startCleanup(): void {
        if (this.cleanupTimer) return;

        this.cleanupTimer = setInterval(() => {
            this.cleanup().catch(error =>
                this.logger.error('Default', 'Cleanup error', error)
            );
        }, this.CLEANUP_INTERVAL);
        this.cleanupTimer.unref();

        this.logger.info('Default', `Cleanup started - ${this.CLEANUP_INTERVAL}ms interval`);
    }

    private stopCleanup(): void {
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer);
            this.cleanupTimer = null;
            // this.logger.info('Default', 'Cleanup stopped');
        }
    }

    public async shutdown(): Promise<void> {
        // this.logger.info('Default', 'Shutdown initiated');
        this.isShuttingDown = true;
        this.stopCleanup();

        // Disconnect all clients
        await this.disconnectAll();
        this.clients.clear();
        // this.logger.info('Default', 'Shutdown completed');
    }

    public async disconnectAll() {
        const disconnectPromises = Array.from(this.clients.keys()).map(mobile =>
            this.unregisterClient(mobile).catch(error =>
                this.logger.error(mobile, 'Shutdown disconnect failed', error)
            )
        );

        await Promise.allSettled(disconnectPromises);
    }

    // Utility methods for monitoring
    public getActiveConnectionCount(): number {
        return Array.from(this.clients.values())
            .filter(client => client.state === 'connected').length;
    }

    public getClientList(): string[] {
        return Array.from(this.clients.keys());
    }

    public getHealthReport(): {
        totalClients: number;
        healthyClients: number;
        unhealthyClients: string[];
        memoryUsage: number;
    } {
        const unhealthyClients: string[] = [];
        let healthyCount = 0;

        for (const [mobile, clientInfo] of this.clients.entries()) {
            if (this.isClientHealthy(clientInfo)) {
                healthyCount++;
            } else {
                unhealthyClients.push(mobile);
            }
        }

        return {
            totalClients: this.clients.size,
            healthyClients: healthyCount,
            unhealthyClients,
            memoryUsage: process.memoryUsage().heapUsed
        };
    }
}

export const connectionManager = ConnectionManager.getInstance();

export async function unregisterClient(mobile: string) {
    await connectionManager.unregisterClient(mobile)
}
