import * as fs from 'fs';
import * as path from 'path';
import { listPoolAuthorizations, maskIp, type PoolAuthDeps } from '../pool-authorizations';

// Owner 2026-12-07: read-only GetAuthorizations on a pool key. Every guard below must refuse before any connect.
const MOBILE = '919000001014';
const POOL_SESSION = 'pool-session-string';

function harness(over: Partial<{ doc: Record<string, unknown> | null; mains: string[]; busy: boolean; leaseOk: boolean; leaseLost: boolean; connectError: Error; authError: Error; destroyError: Error }> = {}) {
    const calls = { connect: [] as string[], created: [] as string[], destroy: 0, endLease: [] as boolean[], acquire: 0, busyFor: [] as string[], configFor: [] as string[] };
    const release = jest.fn();
    const deps: PoolAuthDeps = {
        findPoolDoc: async () => (over.doc === undefined ? { session: POOL_SESSION, status: 'active', inUse: false } : over.doc) as never,
        primaryMobiles: async () => new Set(over.mains ?? []),
        poolKeyBusy: async (m) => { calls.busyFor.push(m); return over.busy ? { busy: true, reason: 'live_lease' } : { busy: false }; },
        acquireLease: async () => {
            calls.acquire += 1;
            return over.leaseOk === false ? { ok: false, reason: 'held' } : { ok: true, lease: { mobile: MOBILE, fence: 1, release, abandon: jest.fn(), lost: over.leaseLost === true, onLost: jest.fn() } as never };
        },
        endLease: async (_lease, ok) => { calls.endLease.push(ok); },
        createClient: async (m, session) => {
            calls.created.push(session);
            calls.configFor.push(m);
            return {
                connect: async () => {
                    calls.connect.push(session);
                    if (over.connectError) throw over.connectError;
                },
                getAuthorizations: async () => {
                    if (over.authError) throw over.authError;
                    return {
                        authorizations: [
                            { current: true, apiId: 2040, appName: 'Telegram Android', appVersion: '11.2.3', deviceModel: 'Pixel 7 PGA-abc', platform: 'android', systemVersion: 'SDK 33', dateCreated: 1765000000, dateActive: 1765100000, country: 'India', ip: '187.127.137.85', hash: 123456789n },
                            { current: false, apiId: 1, appName: 'x', appVersion: '1.0', deviceModel: 'Linux', platform: '', systemVersion: '6.8.0', dateCreated: 1760000000, dateActive: 1760000001, country: 'India', ip: '2a02:4780:1:2::1', hash: 987n },
                        ],
                    };
                },
                destroy: async () => { calls.destroy += 1; if (over.destroyError) throw over.destroyError; },
            };
        },
    };
    return { deps, calls };
}

describe('listPoolAuthorizations', () => {
    it('lists sessions on the pool session: masked IP, no hash, client destroyed, lease released', async () => {
        const h = harness();
        const r = await listPoolAuthorizations(MOBILE, h.deps);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.mobile).toBe('••1014');
        expect(h.calls.connect).toEqual([POOL_SESSION]);
        expect(r.sessions[0]).toEqual({
            current: true, apiId: 2040, appName: 'Telegram Android', appVersion: '11.2.3', deviceModel: 'Pixel 7 PGA-abc', platform: 'android',
            systemVersion: 'SDK 33', dateCreated: new Date(1765000000 * 1000).toISOString(), dateActive: new Date(1765100000 * 1000).toISOString(),
            country: 'India', ipPrefix: '187.127.x.x',
        });
        expect(r.sessions[1].ipPrefix).toBe('2a02:4780:…');
        expect(JSON.stringify(r.sessions, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/hash|123456789|987|137\.85/);
        expect(h.calls.destroy).toBe(1);
        expect(h.calls.endLease).toEqual([true]);
    });

    it('refuses on a main, before any lease or connect', async () => {
        const h = harness({ mains: [MOBILE] });
        expect(await listPoolAuthorizations(MOBILE, h.deps)).toEqual({ ok: false, mobile: '••1014', refused: 'is_main' });
        expect(h.calls.acquire).toBe(0);
        expect(h.calls.connect).toEqual([]);
    });

    it('refuses on inUse', async () => {
        const h = harness({ doc: { session: POOL_SESSION, status: 'active', inUse: true } });
        expect(await listPoolAuthorizations(MOBILE, h.deps)).toMatchObject({ ok: false, refused: 'in_use' });
        expect(h.calls.connect).toEqual([]);
    });

    it('refuses an inactive or missing pool doc', async () => {
        expect(await listPoolAuthorizations(MOBILE, harness({ doc: { session: POOL_SESSION, status: 'inactive', inUse: false } }).deps)).toMatchObject({ refused: 'status_inactive' });
        expect(await listPoolAuthorizations(MOBILE, harness({ doc: null }).deps)).toMatchObject({ refused: 'not_a_pool_doc' });
    });

    it('refuses when the pool key is busy (existing live / parked lease)', async () => {
        const h = harness({ busy: true });
        expect(await listPoolAuthorizations(MOBILE, h.deps)).toMatchObject({ ok: false, refused: 'busy_live_lease' });
        expect(h.calls.acquire).toBe(0);
        expect(h.calls.connect).toEqual([]);
    });

    it('refuses when the CMS lease is held', async () => {
        const h = harness({ leaseOk: false });
        expect(await listPoolAuthorizations(MOBILE, h.deps)).toMatchObject({ ok: false, refused: 'lease_held' });
        expect(h.calls.connect).toEqual([]);
    });

    it('no users.session fallback: no pool session means refuse, no connect', async () => {
        const h = harness({ doc: { session: '  ', status: 'active', inUse: false } });
        expect(await listPoolAuthorizations(MOBILE, h.deps)).toMatchObject({ ok: false, refused: 'no_pool_session' });
        expect(h.calls.connect).toEqual([]);
    });

    it('AUTH_KEY_UNREGISTERED on connect: exact error text returned, lease released, no retry', async () => {
        const h = harness({ connectError: new Error('AUTH_KEY_UNREGISTERED') });
        expect(await listPoolAuthorizations(MOBILE, h.deps)).toEqual({ ok: false, mobile: '••1014', error: 'AUTH_KEY_UNREGISTERED' });
        expect(h.calls.connect).toHaveLength(1);
        expect(h.calls.endLease).toEqual([true]);
        expect(h.calls.destroy).toBe(1);
    });

    it('error after connect: client destroyed and lease ended', async () => {
        const h = harness({ authError: new Error('FLOOD_WAIT_30') });
        expect(await listPoolAuthorizations(MOBILE, h.deps)).toMatchObject({ ok: false, error: 'FLOOD_WAIT_30' });
        expect(h.calls.destroy).toBe(1);
        expect(h.calls.endLease).toEqual([true]);
    });

    it('the module has no write, retire, reset or connection-manager path', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'pool-authorizations.ts'), 'utf8');
        expect(src).not.toMatch(/connection-manager|getClient\(|handleConnectionError|expireAccount|deactivateClient|markAsInactive|ResetAuthorization|\.update\(/);
    });

    it('the service wiring connects outside the connection manager and never retires', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'base-client.service.ts'), 'utf8');
        const start = src.indexOf('async poolAuthorizations(');
        const body = src.slice(start, src.indexOf('\n    }\n', start));
        expect(start).toBeGreaterThan(0);
        expect(body).toMatch(/new TelegramClient\(new StringSession\(poolSession\)/);
        expect(body).not.toMatch(/connectionManager|handleConnectionError|deactivateClient|expireAccount|markAsInactive|this\.update\(|usersService|ResetAuthorization/);
    });

    it('uses the pool doc mobile for the main check, busy check and profile (a "+" input cannot bypass them)', async () => {
        const h = harness({ doc: { mobile: MOBILE, session: POOL_SESSION, status: 'active', inUse: false }, mains: [MOBILE] });
        expect(await listPoolAuthorizations(`+${MOBILE}`, h.deps)).toMatchObject({ ok: false, refused: 'is_main' });
        const ok = harness({ doc: { mobile: MOBILE, session: POOL_SESSION, status: 'active', inUse: false } });
        expect(await listPoolAuthorizations(`+${MOBILE}`, ok.deps)).toMatchObject({ ok: true });
        expect(ok.calls.busyFor).toEqual([MOBILE]);
        expect(ok.calls.configFor).toEqual([MOBILE]);
    });

    it('a lease lost before connect: no connect, client destroyed', async () => {
        const h = harness({ leaseLost: true });
        expect(await listPoolAuthorizations(MOBILE, h.deps)).toMatchObject({ ok: false, error: 'cms lease lost before connect' });
        expect(h.calls.connect).toEqual([]);
        expect(h.calls.destroy).toBe(1);
    });

    it('connect error with a failed teardown: lease abandoned, not released', async () => {
        const h = harness({ connectError: new Error('AUTH_KEY_UNREGISTERED'), destroyError: new Error('socket stuck') });
        expect(await listPoolAuthorizations(MOBILE, h.deps)).toMatchObject({ ok: false, error: 'AUTH_KEY_UNREGISTERED' });
        expect(h.calls.endLease).toEqual([false]);
    });

    it('the service wiring turns retries off and keeps the tg-config profile', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'base-client.service.ts'), 'utf8');
        const start = src.indexOf('async poolAuthorizations(');
        const body = src.slice(start, src.indexOf('\n    }\n', start));
        expect(body).toMatch(/generateTGConfig\(m\)/);
        expect(body).toMatch(/\.\.\.params, connectionRetries: 1, requestRetries: 1, autoReconnect: false, floodSleepThreshold: 0/);
    });

    it('maskIp keeps two octets only', () => {
        expect(maskIp('10.20.30.40')).toBe('10.20.x.x');
        expect(maskIp('')).toBeNull();
        expect(maskIp('garbage')).toBeNull();
    });
});
