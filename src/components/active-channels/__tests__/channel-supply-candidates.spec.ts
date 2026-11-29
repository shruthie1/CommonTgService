import mongoose, { Connection, Schema } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ActiveChannelsService } from '../active-channels.service';
import { ChannelIntelligenceReadService } from '../channel-intelligence-read.service';
import { CHANNEL_SUPPLY, isLowTryDoc, isStrongIdleDoc } from '../../shared/channel-supply';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 29, 12);
const ANCHOR = Date.UTC(2026, 10, 1);
// Anchored units that decay to `n` deliveries at NOW.
const anchored = (n: number) => n * Math.pow(2, (NOW - ANCHOR) / (7 * DAY));

const channel = (channelId: string, extra: Record<string, unknown> = {}) => ({
    channelId, username: `ch_${channelId}`, title: `Title ${channelId}`, participantsCount: 5000, canSendMsgs: true, ...extra,
});
const strongIntel = (channelId: string, extra: Record<string, unknown> = {}) => ({
    channelId, outcomes: { attempted: 40, deleted: 0 }, DMs: { credited: 8 }, timestamps: { lastPromotionAtMs: NOW - 5 * DAY }, ...extra,
});

describe('channel supply candidates (real Mongo)', () => {
    let mongod: MongoMemoryServer;
    let connection: Connection;
    let ciModel: any;
    let acModel: any;
    let ciService: ChannelIntelligenceReadService;
    let service: ActiveChannelsService;
    const intel: Record<string, unknown>[] = [
        { channelId: 'lt', outcomes: { attempted: 2 } },
        { channelId: 'tried', outcomes: { attempted: 8 }, DMs: { credited: 0 } },
        strongIntel('strong'),
        strongIntel('strongBusy', { timestamps: { lastPromotionAtMs: NOW - 1 * DAY } }),
        strongIntel('strongBlocked', { safety: { status: 'blocked' } }),
        strongIntel('strongDeleted', { outcomes: { attempted: 40, deleted: 20 } }),
        { channelId: 'decayedHigh', v2: { dl: anchored(6) } },
        { channelId: 'decayedLow', v2: { dl: anchored(2) } },
        { channelId: 'n2Tried', v2: { n2: 5 } },
        { channelId: 'blockedLow', outcomes: { attempted: 1 }, safety: { status: 'blocked' } },
        // Malformed counters: the pure rules count only finite positive numbers, so the query must too.
        { channelId: 'strN2', v2: { n2: '9' } },
        { channelId: 'strStrong', outcomes: { attempted: '40' }, DMs: { credited: '8' } },
        { channelId: 'boolN2', v2: { n2: true } },
        { channelId: 'strErrors', outcomes: { attempted: 1 }, safety: { consecutiveErrors: '3' } },
        { channelId: 'exited', outcomes: { attempted: 4 }, v2: { hb: 3 } },
        strongIntel('strongExited', { v2: { hb: 4 } }),
    ];

    beforeAll(async () => {
        mongod = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
        connection = await mongoose.createConnection(mongod.getUri(), { dbName: 'channelSupply' }).asPromise();
        ciModel = connection.model('channelIntelligence', new Schema({}, { strict: false, collection: 'channelIntelligence' }));
        acModel = connection.model('activeChannelsSupply', new Schema({}, { strict: false, collection: 'activeChannels' }));
        ciService = new ChannelIntelligenceReadService(ciModel);
        service = new ActiveChannelsService(acModel, {} as any, ciService);
        await ciModel.create(intel);
        await acModel.create([
            channel('u1'), channel('u2'), channel('lt'), channel('tried'), channel('strong'), channel('strongBusy'),
            channel('strongBlocked'), channel('strongDeleted'), channel('decayedHigh'), channel('decayedLow'), channel('n2Tried'),
            channel('blockedLow'), channel('joined'), channel('strN2'), channel('strStrong'), channel('boolN2'), channel('strErrors'), channel('exited'), channel('strongExited'),
            channel('small', { participantsCount: 100 }),
            channel('banned', { banned: true }),
        ]);
    });

    afterAll(async () => {
        if (connection) { await connection.dropDatabase(); await connection.close(); }
        if (mongod) await mongod.stop();
    });

    it('the fixtures agree with the pure rules the query mirrors', () => {
        const byId = new Map(intel.map((d) => [String(d.channelId), d]));
        const lowTry = ['u1', 'lt', 'tried', 'decayedHigh', 'decayedLow', 'n2Tried', 'blockedLow', 'strN2', 'strStrong', 'boolN2', 'strErrors', 'exited']
            .filter((id) => isLowTryDoc(byId.get(id) as any, NOW));
        expect(lowTry).toEqual(['u1', 'lt', 'decayedLow', 'strN2', 'strStrong', 'boolN2']);
        const strong = ['strong', 'strongBusy', 'strongBlocked', 'strongDeleted', 'strongExited'].filter((id) => isStrongIdleDoc(byId.get(id) as any, NOW));
        expect(strong).toEqual(['strong']);
    });

    it('returns idle strong channels first, then untried/low-try ones, never joined, blocked, tried or busy ones', async () => {
        const result = await service.getChannelSupplyCandidates(20, ['joined'], NOW);
        const ids = result.channels.map((c) => c.channelId);
        expect(ids[0]).toBe('strong');
        expect(new Set(ids.slice(1))).toEqual(new Set(['u1', 'u2', 'lt', 'decayedLow', 'strN2', 'strStrong', 'boolN2']));
        expect(result).toMatchObject({ rejoin: 1, untried: 7 });
    });

    it('stops at the limit, rejoins counted first', async () => {
        const result = await service.getChannelSupplyCandidates(2, ['joined'], NOW);
        expect(result.channels.map((c) => c.channelId)[0]).toBe('strong');
        expect(result.channels).toHaveLength(2);
        expect(result).toMatchObject({ rejoin: 1, untried: 1 });
    });

    it('caps rejoins per batch so untried channels still arrive', async () => {
        const extra = Array.from({ length: CHANNEL_SUPPLY.REJOIN_PER_BATCH + 2 }, (_, i) => `strongX${i}`);
        await ciModel.create(extra.map((id) => strongIntel(id)));
        await acModel.create(extra.map((id) => channel(id)));
        try {
            const result = await service.getChannelSupplyCandidates(20, ['joined'], NOW);
            expect(result.rejoin).toBe(CHANNEL_SUPPLY.REJOIN_PER_BATCH);
            expect(result.untried).toBe(7);
        } finally {
            await ciModel.deleteMany({ channelId: { $in: extra } });
            await acModel.deleteMany({ channelId: { $in: extra } });
        }
    });

    it('minParticipants keeps only channels big enough to enter the runtime shortlist', async () => {
        await acModel.create([channel('bigU', { participantsCount: 9000 })]);
        try {
            const result = await service.getChannelSupplyCandidates(20, ['joined'], NOW, 6000);
            expect(result.channels.map((c) => c.channelId)).toEqual(['bigU']);
        } finally {
            await acModel.deleteMany({ channelId: 'bigU' });
        }
    });

    it('runtimeShortlist mirrors the promote working set: top N pool channels by participants, and the entry floor', async () => {
        await expect(service.runtimeShortlist(['u1', 'small', 'u2'], 5)).resolves.toEqual({ ids: ['u1', 'small', 'u2'], floor: 0 });
        const cut = await service.runtimeShortlist(['small', 'u1', 'missing', 'u2'], 2);
        expect(new Set(cut.ids)).toEqual(new Set(['u1', 'u2']));
        expect(cut.floor).toBe(5000);
    });

    it('limit 0 returns nothing without a query', async () => {
        const spy = jest.spyOn(acModel, 'aggregate');
        await expect(service.getChannelSupplyCandidates(0, [], NOW)).resolves.toEqual({ channels: [], rejoin: 0, untried: 0 });
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
    });

    it('countLowTryChannels counts pool channels with no intel doc or fewer than 5 deliveries, never blocked ones', async () => {
        await expect(service.countLowTryChannels(['u1', 'lt', 'tried', 'strong', 'decayedLow', 'decayedHigh', 'blockedLow', 'strErrors', 'exited'], NOW)).resolves.toBe(3);
        await expect(service.countLowTryChannels([], NOW)).resolves.toBe(0);
    });
});
