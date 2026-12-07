/**
 * One owner per pool key in this CMS process (2026-11-30 refactor). It is the only place that decides when a connect on
 * a pool key may start, when the CMS lease (cms-pool-lease.ts) is given back, and what happens when the lease is lost.
 *
 *   idle -> acquiring-lease -> building -> connected -> tearing-down -> idle            (verified: lease released)
 *                                                                    -> teardown-failed (not verified: lease abandoned)
 *   lease lost in building / connected: -> tearing-down at once. No build or connect starts after that.
 *   teardown-failed: the client stays referenced; the next begin() retries its teardown first and is refused until it
 *   is verified closed.
 *
 * A flow on the key gets a PoolKeyHold from begin(). Every client built on the key is adopted by the hold BEFORE it
 * connects (adopt() throws once the hold ended or the lease was lost, so the caller never connects). hold.end() closes
 * every adopted client and ends the lease: released only from idle after a verified teardown, otherwise abandoned (TTL).
 * A hold is bound to one tenure: a late build of an ended hold can never adopt into a newer hold on the same key.
 */
import type { CmsLeaseAcquire, CmsPoolLease } from './cms-pool-lease';
import { parkedMobileForms } from '../clients/parked-session-guard';

export type PoolKeyState = 'idle' | 'acquiring-lease' | 'building' | 'connected' | 'tearing-down' | 'teardown-failed';

/** Thrown by adopt() / assertLive() once the hold is over (lease lost or ended). Not a Telegram verdict. */
export const CMS_LEASE_LOST_DURING_CONNECT = 'CMS_LEASE_LOST_DURING_CONNECT';

/** Longest wait for one client's teardown. Longer counts as not verified. */
export const POOL_KEY_TEARDOWN_TIMEOUT_MS = 30_000;

/** Something connected (or connecting) on the key. close() resolves true only when it is verifiably closed. */
export interface KeyResource {
    close(): Promise<boolean>;
}

export type LeaseAcquirer = () => Promise<CmsLeaseAcquire>;

/** ok: `hold` is set. Not ok: same reasons as the lease ('held' also covers this process holding the key). */
export interface PoolKeyBegin {
    ok: boolean;
    hold?: PoolKeyHold;
    reason?: CmsLeaseAcquire['reason'];
    detail?: string;
}

interface Logger {
    warn(message: string): void;
}

const masked = (mobile: string) => `****${String(mobile).slice(-4)}`;

async function closeCapped(resource: KeyResource, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        (timer as { unref?: () => void }).unref?.();
    });
    try {
        return await Promise.race([resource.close().then((ok) => ok === true, () => false), timeout]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

export class PoolKeyHold {
    private ending: Promise<boolean> | null = null;

    constructor(private readonly owner: PoolKeyOwner, readonly lease: CmsPoolLease | undefined) {}

    get mobile(): string {
        return this.owner.mobile;
    }

    /** True while this hold may build and use clients: it is the owner's current tenure and its lease is not lost. */
    get active(): boolean {
        return this.owner.isLive(this);
    }

    /** True once its lease was lost. */
    get lost(): boolean {
        return this.lease?.lost === true;
    }

    /** Throws CMS_LEASE_LOST_DURING_CONNECT unless the hold is active. Call it before and after every connect step. */
    assertLive(): void {
        if (!this.active) throw new Error(`${CMS_LEASE_LOST_DURING_CONNECT}: ${masked(this.mobile)}`);
    }

    /** Track a client before it connects. Throws (and tracks nothing) once the hold is over: do not connect then. */
    adopt(resource: KeyResource): void {
        this.assertLive();
        this.owner.track(resource);
    }

    /** building -> connected. Throws once the hold is over. */
    markConnected(): void {
        this.assertLive();
        this.owner.connected(this);
    }

    /** Close one adopted client now. Not verified: it stays referenced and end() tries it again. */
    close(resource: KeyResource): Promise<boolean> {
        return this.owner.closeOne(resource);
    }

    /** Close every adopted client and end the lease. Idempotent: every call gets the same verdict. */
    end(): Promise<boolean> {
        if (!this.ending) this.ending = this.owner.tearDown(this);
        return this.ending;
    }
}

export class PoolKeyOwner {
    private stateValue: PoolKeyState = 'idle';
    private current: PoolKeyHold | null = null;
    private readonly resources = new Set<KeyResource>();
    private teardown: Promise<boolean> | null = null;
    private releasing: Promise<void> | null = null;

    constructor(
        readonly mobile: string,
        private readonly opts: { logger?: Logger; teardownTimeoutMs?: number } = {},
    ) {}

    get state(): PoolKeyState {
        return this.stateValue;
    }

    /**
     * idle -> acquiring-lease -> building. `acquire` null: no lease (a key that is not a pool key; the state machine
     * still owns its teardown). Any other state: refused as 'held' (two CMS flows never share a key).
     */
    async begin(acquire: LeaseAcquirer | null): Promise<PoolKeyBegin> {
        if (this.releasing) await this.releasing;
        if (this.stateValue === 'teardown-failed') await this.retryTeardown();
        if (this.stateValue !== 'idle') {
            return { ok: false, reason: 'held', detail: `holder=cms/this-process state=${this.stateValue}` };
        }
        this.stateValue = 'acquiring-lease';
        let lease: CmsPoolLease | undefined;
        if (acquire) {
            let got: CmsLeaseAcquire;
            try {
                got = await acquire();
            } catch (error) {
                got = { ok: false, reason: 'store_error', detail: error instanceof Error ? error.message : String(error) };
            }
            if (!got?.ok || !got.lease) {
                this.stateValue = 'idle';
                return { ok: false, reason: got?.reason ?? 'store_error', ...(got?.detail ? { detail: got.detail } : {}) };
            }
            lease = got.lease;
        }
        const hold = new PoolKeyHold(this, lease);
        this.current = hold;
        this.stateValue = 'building';
        // Fires at once when the lease is already lost.
        lease?.onLost(() => this.leaseLost(hold));
        if (!hold.active) {
            await hold.end();
            return { ok: false, reason: 'held', detail: 'lease_lost' };
        }
        return { ok: true, hold };
    }

    isLive(hold: PoolKeyHold): boolean {
        return this.current === hold
            && (this.stateValue === 'building' || this.stateValue === 'connected')
            && hold.lease?.lost !== true;
    }

    track(resource: KeyResource): void {
        this.resources.add(resource);
    }

    connected(hold: PoolKeyHold): void {
        if (this.current === hold && this.stateValue === 'building') this.stateValue = 'connected';
    }

    async closeOne(resource: KeyResource): Promise<boolean> {
        if (!this.resources.has(resource)) return true;
        const ok = await closeCapped(resource, this.opts.teardownTimeoutMs ?? POOL_KEY_TEARDOWN_TIMEOUT_MS);
        if (ok) this.resources.delete(resource);
        return ok;
    }

    private leaseLost(hold: PoolKeyHold): void {
        if (this.current !== hold || (this.stateValue !== 'building' && this.stateValue !== 'connected' && this.stateValue !== 'acquiring-lease')) return;
        this.opts.logger?.warn(`pool-key kind=lease_lost mobile=${masked(this.mobile)} state=${this.stateValue}: tearing down`);
        void hold.end();
    }

    /** Close every adopted client (each once per pass). True when none is left open. */
    private async closeAll(): Promise<boolean> {
        for (const resource of Array.from(this.resources)) await this.closeOne(resource);
        return this.resources.size === 0;
    }

    /** -> tearing-down -> idle (lease released) | teardown-failed (lease abandoned). */
    tearDown(hold: PoolKeyHold): Promise<boolean> {
        if (this.current !== hold) return Promise.resolve(true);
        if (this.teardown) return this.teardown;
        this.stateValue = 'tearing-down';
        const run = (async () => {
            const ok = await this.closeAll();
            const lease = hold.lease;
            this.current = null;
            if (ok) {
                this.stateValue = 'idle';
                if (lease) {
                    this.releasing = lease.release().catch(() => undefined).finally(() => { this.releasing = null; });
                    await this.releasing;
                }
            } else {
                this.stateValue = 'teardown-failed';
                this.opts.logger?.warn(`pool-key kind=teardown_unverified mobile=${masked(this.mobile)}: client kept, lease left to its TTL`);
                lease?.abandon();
            }
            return ok;
        })();
        this.teardown = run.finally(() => { this.teardown = null; });
        return this.teardown;
    }

    /** teardown-failed: try the kept clients again. Verified -> idle (the abandoned lease is not touched). */
    private async retryTeardown(): Promise<void> {
        if (this.stateValue !== 'teardown-failed') return;
        this.stateValue = 'tearing-down';
        const ok = await this.closeAll();
        this.stateValue = ok ? 'idle' : 'teardown-failed';
    }
}

/** The owners of this process, one per canonical mobile. */
class PoolKeyOwners {
    private readonly owners = new Map<string, PoolKeyOwner>();
    private logger: Logger | undefined;

    setLogger(logger: Logger): void {
        this.logger = logger;
    }

    key(mobile: string): string {
        return parkedMobileForms(mobile)[0] ?? String(mobile ?? '').trim();
    }

    owner(mobile: string): PoolKeyOwner {
        const key = this.key(mobile);
        let owner = this.owners.get(key);
        if (!owner) {
            owner = new PoolKeyOwner(key, { logger: { warn: (m) => this.logger?.warn(m) } });
            this.owners.set(key, owner);
        }
        return owner;
    }

    /** Begin a leased hold on the pool key of `mobile`. */
    begin(mobile: string, acquire: LeaseAcquirer): Promise<PoolKeyBegin> {
        return this.owner(mobile).begin(acquire);
    }

    state(mobile: string): PoolKeyState {
        return this.owners.get(this.key(mobile))?.state ?? 'idle';
    }
}

export const poolKeyOwners = new PoolKeyOwners();

/** A hold with no lease and no registry entry: one client on a key that is not a pool key. */
export async function unleasedHold(mobile: string): Promise<PoolKeyHold> {
    const begun = await new PoolKeyOwner(mobile).begin(null);
    return begun.hold as PoolKeyHold;
}
