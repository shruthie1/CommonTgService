/**
 * Per-client channels (owner 2026-12-07): owner rule, pick order, channel role, the owner flow (no write on partial
 * failure), owners kept out of swap candidates and join selection, and the clientChannels indexes.
 * Real MongoDB (memory server) where a collection is involved; Telegram is never touched.
 */
import { Connection, Model } from 'mongoose';
import {
    clearChannelTtlOnOwner, createChannelOnOwner, eligibleOwners, usernameVariants,
    type OwnerChannelClient, type OwnerChannelDeps, type OwnerCandidate,
    readChannelOwnerMobiles,
} from '../client-channel-create';
import { ClientChannelSchema, CLIENT_CHANNELS_COLLECTION } from '../client-channel.schema';
import { ClientChannelsService } from '../client-channels.service';
import { ClientChannelsController } from '../client-channels.controller';
import { ClientService } from '../../clients/client.service';
import { BufferClient, BufferClientSchema } from '../../buffer-clients/schemas/buffer-client.schema';
import { BufferClientService } from '../../buffer-clients/buffer-client.service';
import { WarmupPhase } from '../../shared/base-client.service';
import {
    MongoTestContext, startMongo, stopMongo, makeBufferClientData, resetCounter,
    mockBotsService, mockActiveChannelsService, mockChannelsService, mockSessionService,
} from '../../__tests__/api-test-helpers';

jest.mock('telegram/Helpers', () => ({
    ...jest.requireActual('telegram/Helpers'),
    sleep: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../../utils/fetchWithTimeout', () => ({
    fetchWithTimeout: jest.fn(() => Promise.resolve({ ok: true })),
}));
jest.mock('../../../utils/bot-notice', () => ({
    sendBotNotice: jest.fn(() => Promise.resolve({ sent: true })),
}));

const HOUR = 60 * 60 * 1000;
const dormant = (mobile: string, over: Partial<OwnerCandidate> = {}): OwnerCandidate => ({ mobile, tgId: `tg${mobile.slice(-4)}`, lastActive: '2026-03-01', ...over });
const ctx = (over: Partial<{ mains: Set<string>; owners: Set<string> }> = {}) => ({ mains: new Set<string>(), owners: new Set<string>(), ...over });

describe('owner rule v4 (eligibleOwners over the dormant picker)', () => {
    it('keeps the picker order (least recently active first) and only foreign mobiles', () => {
        const out = eligibleOwners([dormant('923000000001'), dormant('919000000002'), dormant('+8801700000003'), dormant('+919000000004')], ctx());
        expect(out.map((d) => d.mobile)).toEqual(['923000000001', '8801700000003']);
    });
    it('rejects a main and an existing owner, in either mobile form', () => {
        const rows = [dormant('+923000000001'), dormant('923000000002'), dormant('923000000003')];
        const out = eligibleOwners(rows, ctx({ mains: new Set(['923000000001']), owners: new Set(['923000000002']) }));
        expect(out.map((d) => d.mobile)).toEqual(['923000000003']);
    });
    it('rejects a doc with no tgId or no usable mobile, and a repeated mobile', () => {
        const out = eligibleOwners([dormant('923000000001', { tgId: null }), dormant('x'), dormant('923000000002'), dormant('+923000000002')], ctx());
        expect(out.map((d) => d.mobile)).toEqual(['923000000002']);
    });
});

describe('usernameVariants', () => {
    it('usernames are persona-based, three tries', () => {
        expect(usernameVariants('divya2')).toEqual(['divya_vc_2', 'divya_vc_2_1', 'divya_vc_2_2']);
    });
});

describe('createChannelOnOwner (one try, stop on error)', () => {
    function world(over: Partial<OwnerChannelClient> = {}, taken: string[] = []) {
        const calls: string[] = [];
        const release = jest.fn(async () => undefined);
        const client: OwnerChannelClient = {
            discussion: { read: jest.fn(), create: jest.fn(), prepare: jest.fn(), link: jest.fn() },
            connect: jest.fn(async () => { calls.push('connect'); }),
            checkUsername: jest.fn(async (u: string) => { calls.push(`check:${u}`); return !taken.includes(u); }),
            createBroadcast: jest.fn(async (t: string) => { calls.push(`create:${t}`); return { id: '-1001234' }; }),
            setUsername: jest.fn(async (_id: string, u: string) => { calls.push(`username:${u}`); }),
            addBotAdmin: jest.fn(async (_id: string, bot: string) => { calls.push(`bot:${bot}`); }),
            // Owner default TTL 1 day: a new channel inherits it until SetHistoryTTL(0).
            clearHistoryTtl: jest.fn(async (ref: string) => { calls.push(`ttl:${ref}`); return { before: 86400, after: 0 }; }),
            defaultHistoryTtl: jest.fn(async () => 86400),
            destroy: jest.fn(async () => { calls.push('destroy'); }),
            ...over,
        };
        const deps: OwnerChannelDeps = {
            findOwnerDoc: jest.fn(async () => ({ mobile: '923000000001', session: 'S', status: 'active', inUse: false, inPool: false })),
            primaryMobiles: jest.fn(async () => new Set<string>()),
            poolKeyBusy: jest.fn(async () => ({ busy: false })),
            acquireLease: jest.fn(async () => ({ ok: true, lease: { lost: false, onLost: () => undefined } as any })),
            endLease: release,
            createClient: jest.fn(async () => client),
        };
        return { client, deps, calls, release };
    }
    const spec = { title: 'Divya', usernames: ['divya_vc_2', 'divya_vc_2_1', 'divya_vc_2_2'], botUsername: 'cmsbot' };

    it('a throw before connect (owner doc, mains, busy check, lease) is a stage result, never an exception; no connect', async () => {
        for (const [key, stage] of [['findOwnerDoc', 'precheck'], ['primaryMobiles', 'precheck'], ['poolKeyBusy', 'lease'], ['acquireLease', 'lease']] as const) {
            const w = world();
            (w.deps[key] as jest.Mock).mockRejectedValue(new Error('mongo down'));
            const out = await createChannelOnOwner('919000000001', spec, w.deps);
            expect(out).toEqual({ ok: false, stage, error: 'mongo down' });
            expect(w.deps.createClient).not.toHaveBeenCalled();
            expect(w.release).not.toHaveBeenCalled();
        }
    });

    it('a failure after the username check carries the chosen username and the channel id', async () => {
        const w = world({ setUsername: jest.fn(async () => { throw new Error('CHANNELS_ADMIN_PUBLIC_TOO_MUCH'); }) }, ['divya_vc_2']);
        const out = await createChannelOnOwner('919000000001', spec, w.deps);
        expect(out).toEqual({ ok: false, stage: 'set_username', error: 'CHANNELS_ADMIN_PUBLIC_TOO_MUCH', channelId: '-1001234', username: 'divya_vc_2_1' });
    });

    it('creates, sets the username, adds the bot, then disconnects and releases the lease', async () => {
        const w = world();
        const out = await createChannelOnOwner('919000000001', spec, w.deps);
        expect(out).toEqual({ ok: true, channelId: '-1001234', username: 'divya_vc_2' });
        expect(w.calls).toEqual(['connect', 'check:divya_vc_2', 'create:Divya', 'ttl:-1001234', 'username:divya_vc_2', 'bot:cmsbot', 'destroy']);
        expect(w.release).toHaveBeenCalledWith(expect.anything(), true, '923000000001');
    });
    it('auto-delete still on after SetHistoryTTL(0): stops at clear_ttl with the values, nothing else done (owner 2026-12-07)', async () => {
        const w = world({ clearHistoryTtl: jest.fn(async () => ({ before: 86400, after: 86400 })) });
        const out = await createChannelOnOwner('919000000001', spec, w.deps);
        expect(out).toEqual({ ok: false, stage: 'clear_ttl', error: 'ttl_period 86400 after SetHistoryTTL(0) (before 86400)', channelId: '-1001234', username: 'divya_vc_2' });
        expect(w.client.setUsername).not.toHaveBeenCalled();
        expect(w.client.addBotAdmin).not.toHaveBeenCalled();
        expect(w.release).toHaveBeenCalled();
    });
    it('takes the next variant when a username is taken', async () => {
        const w = world({}, ['divya_vc_2']);
        const out = await createChannelOnOwner('919000000001', spec, w.deps);
        expect(out).toMatchObject({ ok: true, username: 'divya_vc_2_1' });
    });
    it('all three taken: stops before creating anything', async () => {
        const w = world({}, spec.usernames);
        const out = await createChannelOnOwner('919000000001', spec, w.deps);
        expect(out).toMatchObject({ ok: false, stage: 'check_username' });
        expect(w.client.createBroadcast).not.toHaveBeenCalled();
    });
    it('a restriction error stops at its stage with the exact text and the created channel id, no retry', async () => {
        const w = world({ addBotAdmin: jest.fn(async () => { throw new Error('CHAT_ADMIN_REQUIRED'); }) });
        const out = await createChannelOnOwner('919000000001', spec, w.deps);
        expect(out).toEqual({ ok: false, stage: 'add_bot', error: 'CHAT_ADMIN_REQUIRED', channelId: '-1001234', username: 'divya_vc_2' });
        expect(w.client.addBotAdmin).toHaveBeenCalledTimes(1);
        expect(w.release).toHaveBeenCalled();
    });
    it('a busy key or a main is never connected', async () => {
        const busy = world();
        (busy.deps.poolKeyBusy as jest.Mock).mockResolvedValue({ busy: true, reason: 'live_lease' });
        expect(await createChannelOnOwner('919000000001', spec, busy.deps)).toMatchObject({ ok: false, refused: 'busy_live_lease' });
        expect(busy.deps.createClient).not.toHaveBeenCalled();
        const main = world();
        (main.deps.primaryMobiles as jest.Mock).mockResolvedValue(new Set(['923000000001']));
        expect(await createChannelOnOwner('919000000001', spec, main.deps)).toMatchObject({ ok: false, refused: 'is_main' });
        expect(main.deps.createClient).not.toHaveBeenCalled();
    });
    it('a pool account, an expired user or a missing session is never connected', async () => {
        for (const [doc, refused] of [
            [{ mobile: '923000000001', session: 'S', status: 'active', inPool: true }, 'in_pool'],
            [{ mobile: '923000000001', session: 'S', status: 'expired', inPool: false }, 'status_expired'],
            [{ mobile: '923000000001', session: '', status: 'active', inPool: false }, 'no_session'],
            [null, 'no_user_doc'],
        ] as const) {
            const w = world();
            (w.deps.findOwnerDoc as jest.Mock).mockResolvedValue(doc);
            expect(await createChannelOnOwner('923000000001', spec, w.deps)).toMatchObject({ ok: false, stage: 'precheck', refused });
            expect(w.deps.acquireLease).not.toHaveBeenCalled();
            expect(w.deps.createClient).not.toHaveBeenCalled();
        }
    });
});

describe('clearChannelTtlOnOwner (existing channel, owner session)', () => {
    function world(ttl = { before: 86400, after: 0 }) {
        const calls: string[] = [];
        const client = {
            connect: jest.fn(async () => { calls.push('connect'); }),
            checkUsername: jest.fn(), createBroadcast: jest.fn(), setUsername: jest.fn(), addBotAdmin: jest.fn(),
            clearHistoryTtl: jest.fn(async (ref: string) => { calls.push(`ttl:${ref}`); return ttl; }),
            defaultHistoryTtl: jest.fn(async () => 86400),
            destroy: jest.fn(async () => { calls.push('destroy'); }),
        } as unknown as OwnerChannelClient;
        const deps: OwnerChannelDeps = {
            findOwnerDoc: jest.fn(async () => ({ mobile: '923000000001', session: 'S', status: 'active', inUse: false, inPool: false })),
            primaryMobiles: jest.fn(async () => new Set<string>()),
            poolKeyBusy: jest.fn(async () => ({ busy: false })),
            acquireLease: jest.fn(async () => ({ ok: true, lease: { lost: false, onLost: () => undefined } as any })),
            endLease: jest.fn(async () => undefined),
            createClient: jest.fn(async () => client),
        };
        return { client, deps, calls };
    }
    it('clears by username, reports before/after and the owner default, and only touches that channel', async () => {
        const w = world();
        expect(await clearChannelTtlOnOwner('923000000001', 'ramya_vc_2', w.deps)).toEqual({ ok: true, before: 86400, after: 0, ownerDefault: 86400 });
        expect(w.calls).toEqual(['connect', 'ttl:ramya_vc_2', 'destroy']);
        expect(w.client.createBroadcast).not.toHaveBeenCalled();
        expect(w.deps.endLease).toHaveBeenCalledWith(expect.anything(), true, '923000000001');
    });
    it('still set after the call: error with the values', async () => {
        const w = world({ before: 86400, after: 86400 });
        expect(await clearChannelTtlOnOwner('923000000001', 'ramya_vc_2', w.deps)).toEqual({ ok: false, stage: 'clear_ttl', error: 'ttl_period 86400 after SetHistoryTTL(0) (before 86400)' });
    });
    it('same guards as creation: a main or a busy key is never connected', async () => {
        const main = world();
        (main.deps.primaryMobiles as jest.Mock).mockResolvedValue(new Set(['923000000001']));
        expect(await clearChannelTtlOnOwner('923000000001', 'x_vc_1', main.deps)).toMatchObject({ ok: false, refused: 'is_main' });
        expect(main.deps.createClient).not.toHaveBeenCalled();
        const busy = world();
        (busy.deps.poolKeyBusy as jest.Mock).mockResolvedValue({ busy: true, reason: 'live_lease' });
        expect(await clearChannelTtlOnOwner('923000000001', 'x_vc_1', busy.deps)).toMatchObject({ ok: false, refused: 'busy_live_lease' });
        expect(busy.deps.createClient).not.toHaveBeenCalled();
    });
});

describe('with MongoDB', () => {
    let mongo: MongoTestContext;
    let connection: Connection;

    beforeAll(async () => {
        jest.setTimeout(60_000);
        mongo = await startMongo('client-channels-test');
        connection = mongo.connection;
    });
    afterAll(async () => { await stopMongo(mongo); });
    afterEach(async () => {
        await connection.db!.collection(CLIENT_CHANNELS_COLLECTION).deleteMany({});
        jest.restoreAllMocks();
    });

    const ownerDoc = (clientId: string, ownerMobile: string | null, status = 'active') => ({
        clientId, channelId: null, username: `${clientId}_u`, ownerMobile, admins: [], pinnedMsgId: null,
        status, source: ownerMobile ? 'new' : 'reused', createdAt: new Date(), retiredAt: null,
    });

    describe('indexes', () => {
        let M: Model<any>;
        beforeAll(async () => {
            M = connection.model('ClientChannelIdx', ClientChannelSchema, CLIENT_CHANNELS_COLLECTION);
            await M.init();
        });
        it('many reused docs (ownerMobile null) are allowed', async () => {
            await M.create(ownerDoc('a1', null));
            await expect(M.create(ownerDoc('b1', null))).resolves.toBeTruthy();
        });
        it('one channel per owner mobile', async () => {
            await M.create(ownerDoc('a2', '919000000001'));
            await expect(M.create(ownerDoc('b2', '919000000001'))).rejects.toThrow(/duplicate key/);
        });
        it('one active channel per client; a retired one does not count', async () => {
            await M.create(ownerDoc('a2', '919000000001', 'retired'));
            await M.create(ownerDoc('a2', '919000000002'));
            await expect(M.create(ownerDoc('a2', '919000000003'))).rejects.toThrow(/duplicate key/);
        });
    });

    describe('swap candidates (busyCandidateMobiles)', () => {
        it('includes every channel owner, both mobile forms', async () => {
            await connection.db!.collection(CLIENT_CHANNELS_COLLECTION).insertOne(ownerDoc('divya2', '919000000009'));
            const svc: any = Object.create(ClientService.prototype);
            svc.clientModel = { db: connection.db };
            svc.telegramService = { getActiveClientSetupMobiles: () => [] };
            svc.findAll = async () => [];
            const busy: string[] = await svc.busyCandidateMobiles('divya2', '919000000100');
            expect(busy).toEqual(expect.arrayContaining(['919000000009', '+919000000009', '919000000100']));
        });
    });

    describe('join selection', () => {
        let BufferModel: Model<BufferClient>;
        let service: BufferClientService;
        beforeAll(async () => {
            BufferModel = connection.model<BufferClient>('BufferClientCc', BufferClientSchema);
            await BufferModel.init();
        });
        beforeEach(() => {
            resetCounter();
            const channelsService: any = mockChannelsService();
            channelsService.getActiveChannels = jest.fn().mockResolvedValue([]);
            service = new BufferClientService(
                BufferModel as any,
                { hasActiveClientSetup: jest.fn(() => false), getActiveClientSetupMobiles: jest.fn(() => []) } as any,
                { search: jest.fn(async () => []), update: jest.fn(async () => 1), findByMobileAnyStatus: jest.fn(async () => []) } as any,
                mockActiveChannelsService() as any,
                { findAll: jest.fn(async () => []), getActiveClientAssignment: jest.fn(async () => null) } as any,
                channelsService as any,
                { findAll: jest.fn(async () => []), existsByMobile: jest.fn(async () => false), model: connection.model<any>('PromoteForCc', BufferClientSchema) } as any,
                mockSessionService() as any,
                mockBotsService() as any,
            );
            jest.spyOn(service as any, 'createTimeout').mockImplementation(() => 1 as any);
        });
        afterEach(async () => { await BufferModel.deleteMany({}); });

        it('refill and sweep never queue a channel owner', async () => {
            for (const mobile of ['15580000001', '15580000002']) {
                await service.create(makeBufferClientData({ mobile, status: 'active', clientId: 'test-client-1' }));
                await BufferModel.collection.updateOne({ mobile }, { $set: { warmupJitter: 0, warmupPhase: WarmupPhase.GROWING, channels: 50 } });
            }
            await connection.db!.collection(CLIENT_CHANNELS_COLLECTION).insertOne(ownerDoc('test-client-2', '15580000002'));

            await service.refillJoinQueue();
            expect([...(service as any).joinChannelMap.keys()]).toEqual(['15580000001']);

            (service as any).joinChannelMap.clear();
            await service.joinchannelForBufferClients(false);
            expect([...(service as any).joinChannelMap.keys()]).toEqual(['15580000001']);
        });
    });

    describe('ClientChannelsService (no write on partial failure)', () => {
        let M: Model<any>;
        beforeAll(async () => {
            M = connection.model('ClientChannelSvc', ClientChannelSchema, CLIENT_CHANNELS_COLLECTION);
            await M.init();
        });
        const clients = [
            { clientId: 'divya1', name: 'Divya', mobile: '919100000001' },
            { clientId: 'divya2', name: 'Divya', mobile: '919100000002' },
            { clientId: 'kavya1', name: 'Kavya', mobile: '+923000000010' },
        ];
        const bots = [{ username: 'cmsbot', token: '111:abc', lifecycle: 'active_verified', status: 'active', lastValidatedAt: new Date() }];
        function svc(created: unknown, rows: OwnerCandidate[] = [dormant('923000000005')]) {
            const buffer: any = { createOwnedChannel: jest.fn(async () => created), clearOwnedChannelTtl: jest.fn(async () => ({ ok: true, before: 86400, after: 0, ownerDefault: 86400 })) };
            const users: any = { getDormantAccounts: jest.fn(async () => rows) };
            const s = new ClientChannelsService(M as any, { findAll: async () => clients } as any, buffer, { getBots: async () => bots } as any, users, null, null);
            return { s, buffer, users };
        }
        const fetchOk = (results: unknown[]) => {
            const queue = [...results];
            return jest.spyOn(global, 'fetch' as any).mockImplementation(async () => ({ status: 200, json: async () => ({ ok: true, result: queue.shift() }) }) as any);
        };

        it('channelLink is gone: the lowest clientId of a former pair with no doc gets a new channel, never a reused doc', async () => {
            fetchOk([{ id: -1004, type: 'channel', username: 'divya_vc_1' }, { status: 'administrator' }]);
            const { s, buffer } = svc({ ok: true, channelId: '-1004', username: 'divya_vc_1' });
            const out = await s.run('divya1');
            expect(out).toMatchObject({ ok: true, source: 'new', username: 'divya_vc_1' });
            expect(buffer.createOwnedChannel).toHaveBeenCalledTimes(1);
            expect(await M.countDocuments({ source: 'reused' })).toBe(0);
        });
        it('activeFor: the active username and id only, never the owner mobile; nulls when only a retired doc exists', async () => {
            await M.create({ ...ownerDoc('divya2', '923000000005'), username: 'divya_vc_2', channelId: '-1002' });
            await M.create({ ...ownerDoc('divya1', null, 'retired'), username: 'old_pair', retiredAt: new Date() });
            const { s } = svc({});
            expect(await s.activeFor('divya2')).toEqual({ clientId: 'divya2', username: 'divya_vc_2', channelId: '-1002' });
            expect(await s.activeFor('divya1')).toEqual({ clientId: 'divya1', username: null, channelId: null });
            expect(await s.activeFor('ghost')).toEqual({ clientId: 'ghost', username: null, channelId: null });
        });
        it('a retired reused doc: the client gets a new channel with its own usernames, never a second reused doc', async () => {
            await M.create({ ...ownerDoc('divya1', null, 'retired'), username: 'paid_girrl_divya', retiredAt: new Date() });
            fetchOk([{ id: -1003, type: 'channel', username: 'divya_vc_1' }, { status: 'administrator' }]);
            const { s, buffer } = svc({ ok: true, channelId: '-1003', username: 'divya_vc_1' });
            const out = await s.run('divya1');
            expect(out).toMatchObject({ ok: true, source: 'new', username: 'divya_vc_1', channelId: '-1003' });
            expect(buffer.createOwnedChannel).toHaveBeenCalledWith('923000000005', { title: 'Divya', usernames: usernameVariants('divya1'), botUsername: 'cmsbot' });
            expect(await M.countDocuments({ clientId: 'divya1', status: 'active', source: 'new' })).toBe(1);
            expect(await M.countDocuments({ clientId: 'divya1', source: 'reused' })).toBe(1);
        });
        it('a failed step after CreateChannel keeps the owner reserved (pending, never active) and returns the exact error', async () => {
            const { s } = svc({ ok: false, stage: 'set_username', error: 'CHANNELS_ADMIN_PUBLIC_TOO_MUCH', channelId: '-1009' });
            const out = await s.run('divya2');
            expect(out).toMatchObject({ ok: false, stage: 'set_username', error: 'CHANNELS_ADMIN_PUBLIC_TOO_MUCH', channelId: '-1009' });
            expect(await M.countDocuments({})).toBe(1);
            expect(await M.countDocuments({ status: 'pending', ownerMobile: '923000000005', clientId: 'divya2' })).toBe(1);
            expect(await s.activeFor('divya2')).toEqual({ clientId: 'divya2', username: null, channelId: null });
        });
        it('a failed verify keeps the owner reserved with the channel it made; nothing active', async () => {
            fetchOk([{ id: -1002, type: 'channel', username: 'divya_vc_2' }, { status: 'left' }]);
            const { s } = svc({ ok: true, channelId: '-1002', username: 'divya_vc_2' });
            const out = await s.run('divya2');
            expect(out).toMatchObject({ ok: false, stage: 'verify' });
            expect(await M.countDocuments({ status: 'active' })).toBe(0);
            expect(await M.findOne({ clientId: 'divya2' }).lean<any>()).toMatchObject({ status: 'pending', ownerMobile: '923000000005', channelId: '-1002', username: 'divya_vc_2' });
        });
        // Owner 2026-12-07: the owner is recorded before any Telegram action, so no picker can take it mid-create.
        it('the owner is reserved before createOwnedChannel runs, and counts as an owner then', async () => {
            fetchOk([{ id: -1002, type: 'channel', username: 'divya_vc_2' }, { status: 'administrator' }]);
            const { s, buffer } = svc({ ok: true, channelId: '-1002', username: 'divya_vc_2' });
            let seen: unknown[] = [];
            buffer.createOwnedChannel.mockImplementation(async () => {
                seen = [...await readChannelOwnerMobiles(connection.db as any)];
                return { ok: true, channelId: '-1002', username: 'divya_vc_2' };
            });
            await s.run('divya2');
            expect(seen).toEqual(['923000000005']);
            expect(await M.countDocuments({})).toBe(1);
        });
        it('no channel can exist (precheck, lease, connect, username check): the reservation is released', async () => {
            for (const stage of ['precheck', 'lease', 'connect', 'check_username']) {
                const { s } = svc({ ok: false, stage, refused: 'x' });
                await s.run('divya2');
                expect(await M.countDocuments({})).toBe(0);
            }
        });
        // Review 2026-12-07: a kept reservation is resolved on the next run, never replaced by a new owner.
        const pendingDoc = (over: Record<string, unknown> = {}) => ({
            clientId: 'divya2', channelId: '-1002', username: 'divya_vc_2', ownerMobile: '923000000009', admins: [], pinnedMsgId: null,
            status: 'pending', source: 'new', createdAt: new Date(), retiredAt: null, ...over,
        });
        it('retry adopts a pending channel that now verifies: active, no new owner, no create call', async () => {
            await M.collection.insertOne(pendingDoc());
            fetchOk([{ id: -1002, type: 'channel', username: 'divya_vc_2' }, { status: 'administrator' }]);
            const { s, buffer, users } = svc({ ok: true, channelId: '-1099', username: 'divya_vc_2_1' });
            const out = await s.run('divya2');
            expect(out).toMatchObject({ ok: true, adopted: true, username: 'divya_vc_2', channelId: '-1002', owner: expect.stringContaining('0009') });
            expect(buffer.createOwnedChannel).not.toHaveBeenCalled();
            expect(users.getDormantAccounts).not.toHaveBeenCalled();
            expect(await M.find({}).lean()).toEqual([expect.objectContaining({ status: 'active', ownerMobile: '923000000009', admins: ['cmsbot'] })]);
        });
        it('retry with a pending channel that still fails verify: pending_unresolved, nothing created, no owner picked', async () => {
            await M.collection.insertOne(pendingDoc());
            fetchOk([{ id: -1002, type: 'channel', username: 'divya_vc_2' }, { status: 'left' }]);
            const { s, buffer, users } = svc({ ok: true, channelId: '-1099', username: 'divya_vc_2_1' });
            const out = await s.run('divya2');
            expect(out).toMatchObject({ ok: false, stage: 'pending_unresolved', channelId: '-1002', username: 'divya_vc_2', owner: expect.stringContaining('0009') });
            expect(buffer.createOwnedChannel).not.toHaveBeenCalled();
            expect(users.getDormantAccounts).not.toHaveBeenCalled();
            expect(await M.countDocuments({ status: 'pending' })).toBe(1);
            expect(await M.countDocuments({})).toBe(1);
        });
        it('retry adopts nothing when the username now points at a different channel', async () => {
            await M.collection.insertOne(pendingDoc());
            fetchOk([{ id: -1077, type: 'channel', username: 'divya_vc_2' }, { status: 'administrator' }]);
            const { s, buffer } = svc({ ok: true, channelId: '-1099', username: 'divya_vc_2_1' });
            expect(await s.run('divya2')).toMatchObject({ ok: false, stage: 'pending_unresolved' });
            expect(buffer.createOwnedChannel).not.toHaveBeenCalled();
        });
        it('retry with a pending doc that has no channel id: pending_unresolved without any call', async () => {
            await M.collection.insertOne(pendingDoc({ channelId: null }));
            const fetchSpy = fetchOk([]);
            const { s, buffer, users } = svc({ ok: true, channelId: '-1099', username: 'divya_vc_2_1' });
            const out = await s.run('divya2');
            expect(out).toMatchObject({ ok: false, stage: 'pending_unresolved', channelId: null });
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(buffer.createOwnedChannel).not.toHaveBeenCalled();
            expect(users.getDormantAccounts).not.toHaveBeenCalled();
        });
        // Re-review 2026-12-07.
        it('a kept failure stores the channel id and the username actually chosen, not the placeholder', async () => {
            const { s } = svc({ ok: false, stage: 'set_username', error: 'CHANNELS_ADMIN_PUBLIC_TOO_MUCH', channelId: '-1009', username: 'divya_vc_2_1' });
            const out = await s.run('divya2');
            expect(out).toMatchObject({ ok: false, username: 'divya_vc_2_1', channelId: '-1009' });
            expect(await M.findOne({ clientId: 'divya2' }).lean<any>()).toMatchObject({ status: 'pending', channelId: '-1009', username: 'divya_vc_2_1' });
        });
        it('adopt with auto-delete on: the owner session clears it first, then the doc becomes active', async () => {
            await M.collection.insertOne(pendingDoc());
            fetchOk([{ id: -1002, type: 'channel', username: 'divya_vc_2', message_auto_delete_time: 86400 }, { status: 'administrator' }]);
            const { s, buffer } = svc(null);
            expect(await s.run('divya2')).toMatchObject({ ok: true, adopted: true });
            expect(buffer.clearOwnedChannelTtl).toHaveBeenCalledWith('923000000009', 'divya_vc_2');
            expect(await M.countDocuments({ status: 'active' })).toBe(1);
        });
        it('adopt with auto-delete on that cannot be cleared: pending_unresolved, stays pending', async () => {
            await M.collection.insertOne(pendingDoc());
            fetchOk([{ id: -1002, type: 'channel', username: 'divya_vc_2', message_auto_delete_time: 86400 }, { status: 'administrator' }]);
            const { s, buffer } = svc(null);
            buffer.clearOwnedChannelTtl.mockResolvedValue({ ok: false, stage: 'lease', refused: 'busy_lease' });
            expect(await s.run('divya2')).toMatchObject({ ok: false, stage: 'pending_unresolved', error: expect.stringContaining('auto-delete 86400 not cleared: lease busy_lease') });
            expect(await M.countDocuments({ status: 'pending' })).toBe(1);
        });
        it('adopt with auto-delete off never connects the owner', async () => {
            await M.collection.insertOne(pendingDoc());
            fetchOk([{ id: -1002, type: 'channel', username: 'divya_vc_2' }, { status: 'administrator' }]);
            const { s, buffer } = svc(null);
            expect(await s.run('divya2')).toMatchObject({ ok: true, adopted: true });
            expect(buffer.clearOwnedChannelTtl).not.toHaveBeenCalled();
        });
        it('adopt that matches no pending doc (someone else adopted it) is not reported as adopted', async () => {
            await M.collection.insertOne(pendingDoc());
            fetchOk([{ id: -1002, type: 'channel', username: 'divya_vc_2' }, { status: 'administrator' }]);
            const { s } = svc(null);
            jest.spyOn(M, 'updateOne').mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 } as any);
            expect(await s.run('divya2')).toMatchObject({ ok: false, stage: 'pending_unresolved', error: expect.stringContaining('not adopted') });
        });
        it('retire-pending: the pending doc becomes retired with a reason, the owner stays excluded, the next run picks a new owner', async () => {
            await M.collection.insertOne(pendingDoc());
            const { s, buffer } = svc({ ok: false, stage: 'precheck', refused: 'x' });
            const out = await (s as any).retirePending('divya2', 'channel lost');
            expect(out).toMatchObject({ clientId: 'divya2', owner: expect.stringContaining('0009'), channelId: '-1002', username: 'divya_vc_2', reason: 'channel lost' });
            expect(await M.findOne({ clientId: 'divya2' }).lean<any>()).toMatchObject({ status: 'retired', retiredReason: 'channel lost', retiredAt: expect.any(Date) });
            expect([...await readChannelOwnerMobiles(connection.db as any)]).toEqual(['923000000009']);
            await s.run('divya2');
            expect(buffer.createOwnedChannel).toHaveBeenCalledTimes(1);
        });
        it('retire-pending with no pending doc: 404, nothing changed', async () => {
            await M.collection.insertOne(pendingDoc({ status: 'active' }));
            const { s } = svc(null);
            await expect((s as any).retirePending('divya2', 'x')).rejects.toMatchObject({ status: 404 });
            expect(await M.countDocuments({ status: 'active' })).toBe(1);
        });
        it('createOwnedChannel throws: the reservation is kept (a channel may exist)', async () => {
            const { s, buffer } = svc(null);
            buffer.createOwnedChannel.mockRejectedValue(new Error('socket closed'));
            await expect(s.run('divya2')).rejects.toThrow('socket closed');
            expect(await M.countDocuments({ status: 'pending', ownerMobile: '923000000005' })).toBe(1);
        });
        it('success writes one doc with the owner and the bot', async () => {
            fetchOk([{ id: -1002, type: 'channel', username: 'divya_vc_2' }, { status: 'administrator' }]);
            const { s, buffer } = svc({ ok: true, channelId: '-1002', username: 'divya_vc_2' });
            const out = await s.run('divya2');
            expect(out).toMatchObject({ ok: true, source: 'new', username: 'divya_vc_2', verify: { resolves: true, botAdmin: true } });
            expect(buffer.createOwnedChannel).toHaveBeenCalledWith('923000000005', { title: 'Divya', usernames: usernameVariants('divya2'), botUsername: 'cmsbot' });
            const doc = await M.findOne({ clientId: 'divya2' }).lean<any>();
            expect(doc).toMatchObject({ ownerMobile: '923000000005', admins: ['cmsbot'], status: 'active', source: 'new', channelId: '-1002' });
        });
        it('asks the bot-repair dormant picker for foreign accounts, least recently active first', async () => {
            const { s, users } = svc({ ok: false, stage: 'connect', error: 'x' });
            await s.run('divya2');
            expect(users.getDormantAccounts).toHaveBeenCalledWith(expect.any(Number), 30, { foreignOnly: true, oldestFirst: true });
        });
        it('skips an Indian mobile, a main and a leased mobile; takes the next one in order', async () => {
            const leases = connection.db!.collection('accountLeases');
            await leases.insertOne({ _id: '923000000006' as any, holder: { kind: 'cms' }, until: new Date(Date.now() + HOUR) });
            try {
                const { s, buffer } = svc({ ok: false, stage: 'connect', error: 'x' }, [
                    dormant('919000000009'), dormant('923000000010'), dormant('923000000006'), dormant('923000000007'), dormant('923000000008'),
                ]);
                await s.run('divya2');
                expect(buffer.createOwnedChannel).toHaveBeenCalledTimes(1);
                expect(buffer.createOwnedChannel.mock.calls[0][0]).toBe('923000000007');
            } finally {
                await leases.deleteMany({});
            }
        });
        it('no eligible owner (all are mains or owners): no Telegram call, no write', async () => {
            await M.create(ownerDoc('x9', '923000000005'));
            const { s, buffer } = svc({});
            const out = await s.run('divya2');
            expect(out).toMatchObject({ ok: false, stage: 'pick_owner', refused: 'no_eligible_owner' });
            expect(buffer.createOwnedChannel).not.toHaveBeenCalled();
            expect(await M.countDocuments({ clientId: 'divya2' })).toBe(0);
        });
    });
});

describe('ClientChannelsController clear-ttl status (re-review 2026-12-07)', () => {
    const model: any = { findOne: () => ({ lean: () => ({ exec: async () => ({ username: 'ramya_vc_2', ownerMobile: '923000000001' }) }) }) };
    it('a stage failure is a 409 with the stage in the body, not a 200', async () => {
        const buffer: any = { clearOwnedChannelTtl: jest.fn(async () => ({ ok: false, stage: 'lease', refused: 'busy_lease' })) };
        const c = new ClientChannelsController({} as any, model, buffer);
        const err = await c.clearTtl('ramya2').catch((e) => e);
        expect(err?.getStatus?.()).toBe(409);
        expect(err.getResponse()).toMatchObject({ clientId: 'ramya2', ok: false, stage: 'lease', refused: 'busy_lease' });
    });
    it('success stays a 200 body', async () => {
        const buffer: any = { clearOwnedChannelTtl: jest.fn(async () => ({ ok: true, before: 86400, after: 0, ownerDefault: 86400 })) };
        const c = new ClientChannelsController({} as any, model, buffer);
        await expect(c.clearTtl('ramya2')).resolves.toMatchObject({ ok: true, after: 0 });
    });
});
