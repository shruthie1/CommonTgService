/**
 * Promote Client Service — subclass-specific coverage spec.
 *
 * Real MongoDB (memory server) + real PromoteClientService logic.
 * Only true externals are mocked: telegram/GramJS sleep, connectionManager,
 * organic-activity, channelInfo, fetchWithTimeout, notifbot, isPermanentError.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Connection, Model } from 'mongoose';
import { PromoteClient, PromoteClientSchema } from '../promote-clients/schemas/promote-client.schema';
import { PromoteClientService } from '../promote-clients/promote-client.service';
import { WarmupPhase } from '../shared/base-client.service';
import {
    MongoTestContext, startMongo, stopMongo,
    makePromoteClientData, resetCounter,
    mockBotsService, mockActiveChannelsService, mockChannelsService, mockSessionService,
} from './api-test-helpers';
import { connectionManager } from '../Telegram/utils/connection-manager';
import { JoinRequestSchema } from '../join-requests/join-request.schema';
import * as channelInfoModule from '../../utils/telegram-utils/channelinfo';
import * as organicModule from '../shared/organic-activity';
import isPermanentErrorDefault from '../../utils/isPermanentError';

jest.mock('telegram/Helpers', () => ({
    ...jest.requireActual('telegram/Helpers'),
    sleep: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../utils/fetchWithTimeout', () => ({
    fetchWithTimeout: jest.fn(() => Promise.resolve({ ok: true })),
}));
jest.mock('../../utils/bot-notice', () => ({
    sendBotNotice: jest.fn(() => Promise.resolve({ sent: true })),
}));
jest.mock('../../utils/isPermanentError', () => ({
    __esModule: true,
    default: jest.fn(() => false),
}));

const isPermanentError = isPermanentErrorDefault as unknown as jest.Mock;

describe('PromoteClientService coverage', () => {
    let ctx: MongoTestContext;
    let connection: Connection;
    let PromoteClientModel: Model<PromoteClient>;
    let service: PromoteClientService;
    let botsService: ReturnType<typeof mockBotsService>;
    let telegramService: any;
    let usersService: any;
    let clientService: any;
    let bufferClientService: any;
    let activeChannelsService: ReturnType<typeof mockActiveChannelsService>;
    let channelsService: any;

    beforeAll(async () => {
        jest.setTimeout(60_000);
        ctx = await startMongo('promote-coverage-test');
        connection = ctx.connection;
        PromoteClientModel = connection.model<PromoteClient>('PromoteClientCoverage', PromoteClientSchema);
        await PromoteClientModel.init();
    });

    afterAll(async () => {
        await stopMongo(ctx);
    });

    beforeEach(() => {
        resetCounter();
        isPermanentError.mockReset();
        isPermanentError.mockReturnValue(false);
        botsService = mockBotsService();
        telegramService = {
            hasActiveClientSetup: jest.fn(() => false),
            getChannelInfo: jest.fn(async () => ({ ids: ['c1', 'c2'], count: 2 })),
            updateUsername: jest.fn(async () => undefined),
            createNewSession: jest.fn(async (m: string) => `fresh-${m}`),
        };
        usersService = {
            search: jest.fn(async () => []),
            update: jest.fn(async () => 1),
            executeQuery: jest.fn(async () => []),
            expireAccount: jest.fn(async () => undefined),
        };
        clientService = {
            findAll: jest.fn(async () => [{ clientId: 'test-client-1', mobile: '15559999999' }]),
            getActiveClientAssignment: jest.fn(async () => null),
        };
        bufferClientService = {
            findAll: jest.fn(async () => []),
            existsByMobile: jest.fn(async () => false),
            model: connection.model<any>('BufferForPromoteCoverage', PromoteClientSchema),
        };
        activeChannelsService = mockActiveChannelsService();
        channelsService = mockChannelsService();
        channelsService.getActiveChannels = jest.fn().mockResolvedValue([]);

        service = new PromoteClientService(
            PromoteClientModel as any,
            telegramService as any,
            usersService as any,
            activeChannelsService as any,
            clientService as any,
            channelsService as any,
            bufferClientService as any,
            mockSessionService() as any,
            botsService as any,
        );
    });

    afterEach(async () => {
        await PromoteClientModel.deleteMany({});
        await bufferClientService.model.deleteMany({});
        jest.restoreAllMocks();
    });

    // ─── search / executeQuery ───────────────────────────────────────────────

    it('search canonicalizes mobile and regex-matches clientId', async () => {
        await service.create(makePromoteClientData({ mobile: '917989706213', clientId: 'cid-find' }));
        await service.create(makePromoteClientData({ mobile: '917989706214', clientId: 'other' }));
        expect(await service.search({ clientId: 'cid-find' } as any)).toHaveLength(1);
        expect(await service.search({ mobile: '917989706213' } as any)).toHaveLength(1);
    });

    it('executeQuery supports sort/limit/skip', async () => {
        await service.create(makePromoteClientData({ mobile: '15551110001', channels: 10 }));
        await service.create(makePromoteClientData({ mobile: '15551110002', channels: 20 }));
        const res = await service.executeQuery({}, { channels: -1 }, 1, 0);
        expect(res).toHaveLength(1);
        expect(res[0].channels).toBe(20);
    });

    it('create rejects cross-pool mobile already in buffer pool', async () => {
        bufferClientService.existsByMobile.mockResolvedValue(true);
        await expect(service.create(makePromoteClientData({ mobile: '15551130001' })))
            .rejects.toThrow(/already enrolled in bufferClients/);
    });

    // ─── updateUsername (clears username) ────────────────────────────────────

    describe('updateUsername()', () => {
        it('clears username via Telegram and stamps timestamp', async () => {
            await service.create(makePromoteClientData({ mobile: '15551200001' }));
            const doc = await service.findOne('15551200001');
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();

            const count = await service.updateUsername(doc as any, { clientId: 'c1' } as any, 0);
            expect(count).toBe(1);
            expect(telegramService.updateUsername).toHaveBeenCalledWith('15551200001', '');
            const after = await service.findOne('15551200001');
            expect(after!.usernameUpdatedAt).toBeInstanceOf(Date);
        });

        it('deactivates on permanent error', async () => {
            await service.create(makePromoteClientData({ mobile: '15551200002' }));
            const doc = await service.findOne('15551200002');
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            // Retire guard: the failed session (users session, from the connection manager) is the pool session.
            const sharedKey = (await service.findOne('15551200002'))!.session;
            jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: sharedKey, at: Date.now() });
            telegramService.updateUsername.mockRejectedValue(new Error('SESSION_REVOKED'));
            isPermanentError.mockReturnValue(true);

            const count = await service.updateUsername(doc as any, { clientId: 'c1' } as any, 1);
            expect(count).toBe(0);
            // Real deactivateClient ran — assert persisted retirement state, not a spy.
            const after = await service.findOne('15551200002');
            expect(after!.status).toBe('inactive');
            expect(after!.inUse).toBe(false);
            expect(after!.message).toContain('SESSION_REVOKED');
            expect(after!.failedUpdateAttempts).toBe(2);
            expect(usersService.expireAccount).toHaveBeenCalledWith('15551200002', expect.any(String), undefined, expect.objectContaining({ failedSession: expect.any(String) }));
        });
    });

    // ─── updateNameAndBio (promote) ──────────────────────────────────────────

    describe('updateNameAndBio()', () => {
        it('marks step done when no persona pool', async () => {
            await service.create(makePromoteClientData({ mobile: '15551300001' }));
            const doc = await service.findOne('15551300001');
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ getMe: jest.fn(async () => ({ firstName: 'Old' })) } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            const count = await service.updateNameAndBio(doc as any, { clientId: 'c1' } as any, 0);
            expect(count).toBe(1);
        });

        it('assigns persona and updates name/bio (uses promoteLastNames)', async () => {
            await service.create(makePromoteClientData({ mobile: '15551300002' }));
            const doc = await service.findOne('15551300002');
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            const invoke = jest.fn()
                .mockResolvedValueOnce({ users: [{ lastName: '' }], fullUser: { about: '' } })
                .mockResolvedValue(undefined);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
                getMe: jest.fn(async () => ({ firstName: 'Old', username: 'u' })),
                client: { invoke },
            } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            const client = { clientId: 'c1', firstNames: ['Cleo'], promoteLastNames: ['Vale'], bios: ['promo bio'], profilePics: [], dbcoll: 'db' };
            const count = await service.updateNameAndBio(doc as any, client as any, 0);
            expect(count).toBeGreaterThanOrEqual(1);
            const after = await service.findOne('15551300002');
            expect(after!.assignedFirstName).toBe('Cleo');
        });
    });

    // ─── setAsPromoteClient ──────────────────────────────────────────────────

    describe('setAsPromoteClient()', () => {
        it('enrolls a user, auto-assigning clientId with fewest promote clients', async () => {
            usersService.search.mockResolvedValue([{ tgId: 'tg-enroll', session: 'user-session', mobile: '15551400001' }]);
            usersService.executeQuery.mockResolvedValue([{ tgId: 'tg-enroll' }]); // passes the auto-enrol eligibility filter (D7)
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();

            const result = await service.setAsPromoteClient('15551400001');
            expect(result).toContain('successfully');
            const doc = await service.findOne('15551400001');
            expect(doc!.warmupPhase).toBe(WarmupPhase.ENROLLED);
            expect(doc!.clientId).toBe('test-client-1');
        });

        it('throws when user not found', async () => {
            usersService.search.mockResolvedValue([]);
            await expect(service.setAsPromoteClient('15551400002', 'test-client-1')).rejects.toThrow('User not found');
        });

        it('throws Conflict when already a promote client', async () => {
            await service.create(makePromoteClientData({ mobile: '15551400003' }));
            usersService.search.mockResolvedValue([{ tgId: 't', session: 's', mobile: '15551400003' }]);
            await expect(service.setAsPromoteClient('15551400003', 'test-client-1')).rejects.toThrow(ConflictException);
        });

        it('throws when mobile is an active client', async () => {
            clientService.findAll.mockResolvedValue([{ clientId: 'c', mobile: '15551400004' }]);
            usersService.search.mockResolvedValue([{ tgId: 't', session: 's', mobile: '15551400004' }]);
            await expect(service.setAsPromoteClient('15551400004', 'test-client-1')).rejects.toThrow('Number is an Active Client');
        });

        it('throws on missing session', async () => {
            usersService.search.mockResolvedValue([{ tgId: 't', session: '', mobile: '15551400005' }]);
            await expect(service.setAsPromoteClient('15551400005', 'test-client-1')).rejects.toThrow('User session missing');
        });

        it('expires account on permanent enrollment error', async () => {
            usersService.search.mockResolvedValue([{ tgId: 'tg', session: 's', mobile: '15551400006' }]);
            usersService.executeQuery.mockResolvedValue([{ tgId: 'tg' }]); // passes the auto-enrol eligibility filter (D7)
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            telegramService.getChannelInfo.mockRejectedValue(new Error('PHONE_NUMBER_BANNED'));
            isPermanentError.mockReturnValue(true);
            await expect(service.setAsPromoteClient('15551400006', 'test-client-1')).rejects.toThrow();
            expect(usersService.expireAccount).toHaveBeenCalled();
        });
    });

    // ─── refillJoinQueue ─────────────────────────────────────────────────────

    describe('refillJoinQueue()', () => {
        it('returns 0 when active client setup is in progress', async () => {
            telegramService.hasActiveClientSetup.mockReturnValue(true);
            expect(await service.refillJoinQueue()).toBe(0);
        });

        it('queues joins for an eligible promote client', async () => {
            await service.create(makePromoteClientData({ mobile: '15551500001', channels: 10, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany({ mobile: { $in: ['15551500001'] } }, { $set: { warmupPhase: WarmupPhase.GROWING } }); // only growing+ joins (2026-11-21)
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['x'], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            activeChannelsService.getActiveChannels.mockResolvedValue([{ channelId: 'n1', username: 'n1', canSendMsgs: true }]);
            const added = await service.refillJoinQueue('test-client-1');
            expect(added).toBe(1);
        });

        it('skips channels with a live joinRequests entry for this mobile (pending request not re-sent)', async () => {
            await service.create(makePromoteClientData({ mobile: '15551500091', channels: 10, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany({ mobile: { $in: ['15551500091'] } }, { $set: { warmupPhase: WarmupPhase.GROWING } }); // only growing+ joins (2026-11-21)
            const JoinRequestModel = connection.model('JoinRequestPromoteSkip', JoinRequestSchema, 'joinRequests_promote_skip');
            await JoinRequestModel.create({ mobile: '15551500091', channelId: 'pending1', pool: 'promote', requestedAt: new Date() });
            await JoinRequestModel.create({ mobile: '15551500099', channelId: 'otherMobile1', pool: 'promote', requestedAt: new Date() });
            (service as any).joinRequestModel = JoinRequestModel;
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['x1'], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            activeChannelsService.getActiveChannels.mockResolvedValue([{ channelId: 'n1', username: 'n1', canSendMsgs: true }]);

            await service.refillJoinQueue('test-client-1');

            const notIds = activeChannelsService.getActiveChannels.mock.calls[0][2] as string[];
            expect(notIds).toEqual(expect.arrayContaining(['x1', 'pending1']));
            expect(notIds).not.toContain('otherMobile1');
            await JoinRequestModel.deleteMany({});
        });

        it('orders approval-only (joinRequestRequired) channels after instant-join channels', async () => {
            await service.create(makePromoteClientData({ mobile: '15551500092', channels: 10, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany({ mobile: { $in: ['15551500092'] } }, { $set: { warmupPhase: WarmupPhase.GROWING } }); // only growing+ joins (2026-11-21)
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['x1'], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            activeChannelsService.getActiveChannels.mockResolvedValue([
                { channelId: 'a1', username: 'a1', canSendMsgs: true, joinRequestRequired: true },
                { channelId: 'i1', username: 'i1', canSendMsgs: true },
                { channelId: 'a2', username: 'a2', canSendMsgs: true, joinRequestRequired: true },
                { channelId: 'i2', username: 'i2', canSendMsgs: true, joinRequestRequired: false },
            ]);

            await service.refillJoinQueue('test-client-1');

            const queued = ((service as any).joinChannelMap.get('15551500092') || []).map((c: any) => c.channelId);
            expect(queued).toEqual(['i1', 'i2', 'a1', 'a2']);
        });

        it('recovers below-floor terminal accounts while retaining operational terminal supply', async () => {
            await service.create(makePromoteClientData({ mobile: '15551500004', channels: 230, status: 'active', clientId: 'test-client-1', warmupPhase: WarmupPhase.READY }));
            await service.create(makePromoteClientData({ mobile: '15551500005', channels: 10, status: 'active', clientId: 'test-client-1', warmupPhase: WarmupPhase.SESSION_ROTATED }));
            await service.create(makePromoteClientData({ mobile: '15551500006', channels: 10, status: 'active', clientId: 'test-client-1' }));
            // Public enrollment always starts at ENROLLED. Terminal phases are
            // written by lifecycle workers, so stamp those states directly.
            await PromoteClientModel.collection.updateOne({ mobile: '15551500004' }, { $set: { warmupPhase: WarmupPhase.READY } });
            await PromoteClientModel.collection.updateOne({ mobile: '15551500005' }, { $set: { warmupPhase: WarmupPhase.SESSION_ROTATED } });
            await PromoteClientModel.collection.updateOne({ mobile: '15551500006' }, { $unset: { warmupPhase: '' } });
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: [], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            activeChannelsService.getActiveChannels.mockResolvedValue([{ channelId: 'n1', username: 'n1', canSendMsgs: true }]);

            expect(await service.refillJoinQueue('test-client-1')).toBe(1);
            expect((service as any).joinChannelMap.has('15551500004')).toBe(false);
            expect((service as any).joinChannelMap.has('15551500005')).toBe(true);
            expect((service as any).joinChannelMap.has('15551500006')).toBe(false);
        });

        it('recovers ready clients below the promote floor but skips stale terminal records that refresh above it', async () => {
            await service.create(makePromoteClientData({ mobile: '15551500014', channels: 229, status: 'active', clientId: 'test-client-1' }));
            await service.create(makePromoteClientData({ mobile: '15551500015', channels: 230, status: 'active', clientId: 'test-client-1' }));
            await service.create(makePromoteClientData({ mobile: '15551500016', channels: 50, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany(
                { mobile: { $in: ['15551500014', '15551500015', '15551500016'] } },
                { $set: { warmupPhase: WarmupPhase.READY } },
            );
            const idsBelowFloor = Array.from({ length: 229 }, (_, index) => `p${index}`);
            const idsAtFloor = Array.from({ length: 230 }, (_, index) => `f${index}`);
            const getClient = jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo')
                // Recovery tier, most channels first (review 2026-11-22): ...14 (199) before ...16 (50).
                .mockResolvedValueOnce({ ids: idsBelowFloor, canSendFalseCount: 0, canSendFalseChats: [] } as any)
                .mockResolvedValueOnce({ ids: idsAtFloor, canSendFalseCount: 0, canSendFalseChats: [] } as any);
            channelsService.getActiveChannels.mockResolvedValue([{ channelId: 'n1', username: 'n1', canSendMsgs: true }]);

            expect(await service.refillJoinQueue('test-client-1')).toBe(1);
            expect(getClient.mock.calls.map(([mobile]) => mobile)).toEqual(['15551500014', '15551500016']);
            expect((service as any).joinChannelMap.has('15551500014')).toBe(true);
            expect((service as any).joinChannelMap.has('15551500015')).toBe(false);
            expect((service as any).joinChannelMap.has('15551500016')).toBe(false);
            expect(channelsService.getActiveChannels).toHaveBeenCalledTimes(1);
        });

        it('queues a leave when too many unsendable channels', async () => {
            await service.create(makePromoteClientData({ mobile: '15551500002', channels: 50, status: 'active', clientId: 'test-client-1' }));
            // Leaves are never queued for fresh warmup phases; this account is past them.
            await PromoteClientModel.collection.updateOne({ mobile: '15551500002' }, { $set: { warmupPhase: WarmupPhase.GROWING } });
            jest.spyOn(service as any, 'createTimeout').mockImplementation(() => 1 as any);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['x'], canSendFalseCount: 12, canSendFalseChats: ['l1', 'l2'] } as any);
            const added = await service.refillJoinQueue('test-client-1');
            expect(added).toBe(0);
            expect((service as any).leaveChannelMap.get('15551500002')).toEqual(['l1', 'l2']);
        });

        it('queues terminal recovery for leave cleanup when below-floor ready channels are unsendable', async () => {
            await service.create(makePromoteClientData({ mobile: '15551500017', channels: 229, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateOne(
                { mobile: '15551500017' },
                { $set: { warmupPhase: WarmupPhase.READY } },
            );
            jest.spyOn(service as any, 'createTimeout').mockImplementation(() => 1 as any);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({
                ids: Array.from({ length: 229 }, (_, index) => `c${index}`),
                canSendFalseCount: 12,
                canSendFalseChats: ['leave-1', 'leave-2'],
            } as any);

            expect(await service.refillJoinQueue('test-client-1')).toBe(0);
            expect((service as any).joinChannelMap.has('15551500017')).toBe(false);
            expect((service as any).leaveChannelMap.get('15551500017')).toEqual(['leave-1', 'leave-2']);
        });

        it('queues terminal recovery before higher-channel warming accounts', async () => {
            // Regression for the prod gap found 2026-08-27: a single
            // .find(query).sort({channels:-1}).limit(maxMapSize) let warmup accounts with MORE
            // channels crowd out terminal accounts stranded below the 230 runtime floor. 49 promote
            // accounts were stuck that way (channels 3..229) while bufferClients — which already had
            // the two-tier recovery query — had zero. The below-floor terminal account must be
            // processed FIRST even though the warming account has more channels.
            await service.create(makePromoteClientData({ mobile: '15551500021', channels: 300, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany({ mobile: { $in: ['15551500021'] } }, { $set: { warmupPhase: WarmupPhase.GROWING } }); // only growing+ joins (2026-11-21)
            await service.create(makePromoteClientData({ mobile: '15551500022', channels: 220, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateOne(
                { mobile: '15551500022' },
                { $set: { warmupPhase: WarmupPhase.SESSION_ROTATED } },
            );
            const getClient = jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: [], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            activeChannelsService.getActiveChannels.mockResolvedValue([{ channelId: 'n1', username: 'n1', canSendMsgs: true }]);

            await service.refillJoinQueue('test-client-1');

            expect(getClient.mock.calls.map(([mobile]) => mobile)).toEqual(['15551500022', '15551500021']);
        });

        it('passes the live client to buildPermanentAccountReason so freeze metadata is captured', async () => {
            // Regression for the prod gap found 2026-09-05: this catch called
            // buildPermanentAccountReason WITHOUT the telegram client. That helper short-circuits at
            // `if (!telegramClient ...) return baseReason`, so the freeze window Telegram reports
            // (freeze_since_date / freeze_until_date / freeze_appeal_url, read via help.GetAppConfig)
            // was never recorded. Result: 0 of 433 frozen accounts in prod had any freeze_until,
            // leaving no way to tell a temporary freeze from a permanent one. The client is only
            // queryable while the connection is open, so it must be passed from here.
            await service.create(makePromoteClientData({ mobile: '15551500031', channels: 10, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany({ mobile: { $in: ['15551500031'] } }, { $set: { warmupPhase: WarmupPhase.GROWING } }); // only growing+ joins (2026-11-21)
            const tgClient = { client: {} } as any;
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tgClient);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockRejectedValue(new Error('FROZEN_METHOD_INVALID'));
            isPermanentError.mockReturnValue(true);
            const buildReason = jest
                .spyOn(service as any, 'buildPermanentAccountReason')
                .mockResolvedValue('FROZEN_METHOD_INVALID (freeze_until=2026-09-12T00:00:00.000Z)');

            await service.refillJoinQueue('test-client-1');

            // parseError prefixes the message; what matters is the SECOND argument — the live client.
            expect(buildReason).toHaveBeenCalledWith(
                expect.stringContaining('FROZEN_METHOD_INVALID'),
                tgClient,
            );
            const after = await service.findOne('15551500031');
            expect(after!.message).toContain('freeze_until=');
        });

        it('deactivates on permanent error', async () => {
            await service.create(makePromoteClientData({ mobile: '15551500003', channels: 10, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany({ mobile: { $in: ['15551500003'] } }, { $set: { warmupPhase: WarmupPhase.GROWING } }); // only growing+ joins (2026-11-21)
            // AUTH_KEY_DUPLICATED retires nothing since the 2026-11-30 hotfix; a dead key still does.
            jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('AUTH_KEY_UNREGISTERED'));
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            // Retire guard: the failed session (users session, from the connection manager) is the pool session.
            const sharedKey = (await service.findOne('15551500003'))!.session;
            jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: sharedKey, at: Date.now() });
            isPermanentError.mockReturnValue(true);
            await service.refillJoinQueue('test-client-1');
            // Real deactivateClient ran on the permanent error — assert persisted inactive state.
            const after = await service.findOne('15551500003');
            expect(after!.status).toBe('inactive');
            expect(after!.inUse).toBe(false);
            expect(after!.message).toContain('AUTH_KEY_UNREGISTERED');
            expect(usersService.expireAccount).toHaveBeenCalledWith('15551500003', expect.any(String), undefined, expect.objectContaining({ failedSession: expect.any(String) }));
        });
    });

    // ─── joinchannelForPromoteClients ────────────────────────────────────────

    describe('joinchannelForPromoteClients()', () => {
        it('short-circuits when active client setup exists', async () => {
            telegramService.hasActiveClientSetup.mockReturnValue(true);
            expect(await service.joinchannelForPromoteClients()).toContain('skipping');
        });

        it('does NOT double-prepare: a second concurrent prepare is skipped', async () => {
            telegramService.hasActiveClientSetup.mockReturnValue(false);
            (service as any).isPrepareJoinChannelsProcessing = true;
            const refresh = jest.spyOn(service as any, 'prepareJoinChannelRefresh');
            const res = await service.joinchannelForPromoteClients(true);
            expect(res).toContain('already running');
            expect(refresh).not.toHaveBeenCalled();
            (service as any).isPrepareJoinChannelsProcessing = false;
        });

        it('a real in-flight prepare sets the flag, blocks a concurrent call, then clears it', async () => {
            telegramService.hasActiveClientSetup.mockReturnValue(false);
            let release: () => void = () => {};
            const gate = new Promise<Set<string>>((resolve) => {
                release = () => resolve(new Set<string>());
            });
            jest.spyOn(service as any, 'prepareJoinChannelRefresh').mockReturnValue(gate);

            const first = service.joinchannelForPromoteClients(true);
            await Promise.resolve();
            await Promise.resolve();
            expect((service as any).isPrepareJoinChannelsProcessing).toBe(true);

            const second = await service.joinchannelForPromoteClients(true);
            expect(second).toContain('already running');

            release();
            await first;
            expect((service as any).isPrepareJoinChannelsProcessing).toBe(false);
        });

        it('clears isPrepareJoinChannelsProcessing even when prepare THROWS (finally path — no leak)', async () => {
            telegramService.hasActiveClientSetup.mockReturnValue(false);
            jest.spyOn(service as any, 'prepareJoinChannelRefresh').mockRejectedValue(new Error('prepare boom'));
            await expect(service.joinchannelForPromoteClients(true)).rejects.toThrow('prepare boom');
            expect((service as any).isPrepareJoinChannelsProcessing).toBe(false);
        });

        it('queues join + leave based on channel info', async () => {
            await service.create(makePromoteClientData({ mobile: '15551600001', channels: 10, status: 'active', clientId: 'test-client-1' }));
            await service.create(makePromoteClientData({ mobile: '15551600002', channels: 20, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany({ mobile: { $in: ['15551600001', '15551600002'] } }, { $set: { warmupPhase: WarmupPhase.GROWING } }); // only growing+ joins (2026-11-21)
            jest.spyOn(service as any, 'createTimeout').mockImplementation(() => 1 as any);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo')
                .mockResolvedValueOnce({ ids: ['a'], canSendFalseCount: 0, canSendFalseChats: [] } as any)
                .mockResolvedValueOnce({ ids: ['b'], canSendFalseCount: 12, canSendFalseChats: ['l1'] } as any);
            activeChannelsService.getActiveChannels.mockResolvedValue([{ channelId: 'n1', username: 'n1', canSendMsgs: true }]);
            const result = await service.joinchannelForPromoteClients(true);
            expect(result).toContain('Initiated Joining channels for 1');
        });

        it('skips when join/leave is in progress', async () => {
            (service as any).isLeaveChannelProcessing = true;
            const result = await service.joinchannelForPromoteClients();
            expect(result).toContain('still processing');
            (service as any).isLeaveChannelProcessing = false;
        });

        it('deactivates on permanent error during sweep', async () => {
            await service.create(makePromoteClientData({ mobile: '15551600003', channels: 10, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany({ mobile: { $in: ['15551600003'] } }, { $set: { warmupPhase: WarmupPhase.GROWING } }); // only growing+ joins (2026-11-21)
            jest.spyOn(service as any, 'createTimeout').mockImplementation(() => 1 as any);
            jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('SESSION_REVOKED'));
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            // Retire guard: the failed session (users session, from the connection manager) is the pool session.
            const sharedKey = (await service.findOne('15551600003'))!.session;
            jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: sharedKey, at: Date.now() });
            isPermanentError.mockReturnValue(true);
            await service.joinchannelForPromoteClients(true);
            // Real deactivateClient ran during the sweep — assert persisted inactive state.
            const after = await service.findOne('15551600003');
            expect(after!.status).toBe('inactive');
            expect(after!.inUse).toBe(false);
            expect(after!.message).toContain('SESSION_REVOKED');
            expect(usersService.expireAccount).toHaveBeenCalledWith('15551600003', expect.any(String), undefined, expect.objectContaining({ failedSession: expect.any(String) }));
        });

        it('sweeps below-floor ready promote clients but not ready clients already at the floor', async () => {
            await service.create(makePromoteClientData({ mobile: '15551600011', channels: 229, status: 'active', clientId: 'test-client-1' }));
            await service.create(makePromoteClientData({ mobile: '15551600012', channels: 230, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany(
                { mobile: { $in: ['15551600011', '15551600012'] } },
                { $set: { warmupPhase: WarmupPhase.READY } },
            );
            const getClient = jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(service as any, 'createTimeout').mockImplementation(() => 1 as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({
                ids: Array.from({ length: 229 }, (_, index) => `c${index}`),
                canSendFalseCount: 0,
                canSendFalseChats: [],
            } as any);
            channelsService.getActiveChannels.mockResolvedValue([{ channelId: 'n1', username: 'n1', canSendMsgs: true }]);

            const result = await service.joinchannelForPromoteClients(true);
            expect(getClient.mock.calls.map(([mobile]) => mobile)).toEqual(['15551600011']);
            expect((service as any).joinChannelMap.has('15551600011')).toBe(true);
            expect((service as any).joinChannelMap.has('15551600012')).toBe(false);
            expect(result).toContain('Initiated Joining channels for 1');
        });
    });

    // ─── updateInfo ──────────────────────────────────────────────────────────

    it('updateInfo runs health checks on stale promote clients', async () => {
        await service.create(makePromoteClientData({ mobile: '15551900001', status: 'active', lastChecked: new Date('2020-01-01') }));
        await PromoteClientModel.collection.updateMany({}, { $set: { warmupPhase: WarmupPhase.READY } });
        const healthSpy = jest.spyOn(service as any, 'performHealthCheck').mockResolvedValue({ passed: true, performed: true });
        await service.updateInfo();
        expect(healthSpy).toHaveBeenCalledWith('15551900001', expect.any(Number), expect.any(Number));
    });

    it('updateInfo selects never-checked promote clients (lastChecked null or missing)', async () => {
        await service.create(makePromoteClientData({ mobile: '15559400001', status: 'active', lastChecked: null }));
        await service.create(makePromoteClientData({ mobile: '15559400002', status: 'active', lastChecked: null }));
        await PromoteClientModel.collection.updateOne({ mobile: '15559400002' }, { $unset: { lastChecked: '' } });
        await PromoteClientModel.collection.updateMany({}, { $set: { warmupPhase: WarmupPhase.READY } });
        const healthSpy = jest.spyOn(service as any, 'performHealthCheck').mockResolvedValue({ passed: true, performed: true });
        await service.updateInfo();
        const called = healthSpy.mock.calls.map(([mobile]) => mobile);
        expect(called).toEqual(expect.arrayContaining(['15559400001', '15559400002']));
        expect(healthSpy).toHaveBeenCalledWith('15559400001', 0, expect.any(Number));
    });

    it('updateInfo orders never-checked promote clients first, then stale oldest-checked first, and skips recently-checked', async () => {
        await service.create(makePromoteClientData({ mobile: '15559400011', status: 'active', channels: 300, lastChecked: null }));
        await service.create(makePromoteClientData({ mobile: '15559400012', status: 'active', channels: 250, lastChecked: null }));
        await service.create(makePromoteClientData({ mobile: '15559400013', status: 'active', channels: 10, lastChecked: new Date('2020-01-01') }));
        await service.create(makePromoteClientData({ mobile: '15559400014', status: 'active', channels: 5, lastChecked: new Date('2020-06-01') }));
        await service.create(makePromoteClientData({ mobile: '15559400015', status: 'active', channels: 1, lastChecked: new Date() }));
        await service.create(makePromoteClientData({ mobile: '15559400016', status: 'inactive', channels: 1, lastChecked: null }));
        await PromoteClientModel.collection.updateMany({}, { $set: { warmupPhase: WarmupPhase.READY } });
        const healthSpy = jest.spyOn(service as any, 'performHealthCheck').mockResolvedValue({ passed: true, performed: true });
        await service.updateInfo();
        const called = healthSpy.mock.calls.map(([mobile]) => mobile);
        expect(called).toEqual(['15559400012', '15559400011', '15559400013', '15559400014']);
    });

    it('updateInfo keeps the per-run cap (20, owner 2026-10-27), filling it with never-checked promote clients before stale ones', async () => {
        for (let i = 0; i < 26; i++) {
            await service.create(makePromoteClientData({ mobile: `155594010${String(i).padStart(2, '0')}`, status: 'active', channels: 200, lastChecked: null }));
        }
        await service.create(makePromoteClientData({ mobile: '15559402000', status: 'active', channels: 0, lastChecked: new Date('2020-01-01') }));
        await PromoteClientModel.collection.updateMany({}, { $set: { warmupPhase: WarmupPhase.READY } });
        const healthSpy = jest.spyOn(service as any, 'performHealthCheck').mockResolvedValue({ passed: true, performed: true });
        await service.updateInfo();
        const called = healthSpy.mock.calls.map(([mobile]) => mobile);
        expect(called).toHaveLength(20);
        expect(called).not.toContain('15559402000');
    });

    describe('updateInfo() review fixes', () => {
        const mkNever = (mobile: string, extra: Record<string, unknown> = {}) =>
            service.create(makePromoteClientData({ mobile, status: 'active', channels: 100, lastChecked: null, ...extra }));
        const setFields = (mobile: string, fields: Record<string, unknown>) =>
            PromoteClientModel.collection.updateOne({ mobile }, { $set: fields });
        const spyHealth = () => jest.spyOn(service as any, 'performHealthCheck').mockResolvedValue({ passed: true, performed: true });
        const calledMobiles = (spy: jest.SpyInstance) => spy.mock.calls.map(([m]) => m);

        it('H1: only ready/session_rotated accounts are selected, in both the never-checked and stale groups', async () => {
            const phases: Array<[string, string, Date | null]> = [
                ['15559600001', WarmupPhase.READY, null],
                ['15559600002', WarmupPhase.SESSION_ROTATED, null],
                ['15559600003', WarmupPhase.GROWING, null],
                ['15559600004', WarmupPhase.MATURING, null],
                ['15559600005', WarmupPhase.READY, new Date('2020-01-01')],
                ['15559600006', WarmupPhase.GROWING, new Date('2020-01-01')],
                ['15559600007', WarmupPhase.ENROLLED, new Date('2020-01-01')],
            ];
            for (const [mobile, phase, lastChecked] of phases) {
                await mkNever(mobile, { lastChecked });
                await setFields(mobile, { warmupPhase: phase });
            }
            const spy = spyHealth();
            await service.updateInfo();
            expect(calledMobiles(spy).sort()).toEqual(['15559600001', '15559600002', '15559600005']);
        });

        it('H2: mobiles in the join/leave queues are excluded and the 20 slots (per-run cap) are filled from the rest', async () => {
            for (let i = 0; i < 30; i++) {
                const mobile = `155596100${String(i).padStart(2, '0')}`;
                await mkNever(mobile, { channels: i });
                await setFields(mobile, { warmupPhase: WarmupPhase.READY });
            }
            (service as any).joinChannelMap.set('15559610000', []);
            (service as any).joinChannelMap.set('15559610001', []);
            (service as any).leaveChannelMap.set('15559610002', []);
            const spy = spyHealth();
            try {
                await service.updateInfo();
            } finally {
                (service as any).joinChannelMap.clear();
                (service as any).leaveChannelMap.clear();
            }
            const called = calledMobiles(spy);
            expect(called).toHaveLength(20);
            expect(called).not.toContain('15559610000');
            expect(called).not.toContain('15559610001');
            expect(called).not.toContain('15559610002');
            expect(called).toContain('15559610022');
        });

        it('H2: mobiles in an active client setup (new and existing) are excluded', async () => {
            for (const mobile of ['15559620001', '15559620002', '15559620003']) {
                await mkNever(mobile);
                await setFields(mobile, { warmupPhase: WarmupPhase.READY });
            }
            telegramService.hasActiveClientSetup.mockReturnValue(true);
            telegramService.getActiveClientSetupMobiles = jest.fn(() => ['15559620001', '15559620002']);
            const spy = spyHealth();
            await service.updateInfo();
            expect(calledMobiles(spy)).toEqual(['15559620003']);
        });

        it('H2: a mobile that enters the join queue mid-round is skipped and does not use a slot', async () => {
            for (let i = 0; i < 26; i++) {
                const mobile = `155596300${String(i).padStart(2, '0')}`;
                await mkNever(mobile, { channels: i });
                await setFields(mobile, { warmupPhase: WarmupPhase.READY });
            }
            const spy = jest.spyOn(service as any, 'performHealthCheck').mockImplementation(async () => {
                (service as any).joinChannelMap.set('15559630001', []);
                return { passed: true, performed: true };
            });
            try {
                await service.updateInfo();
            } finally {
                (service as any).joinChannelMap.clear();
            }
            const called = calledMobiles(spy);
            expect(called).toHaveLength(20);
            expect(called).not.toContain('15559630001');
            expect(called).toContain('15559630020');
        });

        it('M3: the live (inUse) account is never selected', async () => {
            await mkNever('15559640001', { channels: 1 });
            await mkNever('15559640002', { channels: 2 });
            await setFields('15559640001', { warmupPhase: WarmupPhase.SESSION_ROTATED, inUse: true });
            await setFields('15559640002', { warmupPhase: WarmupPhase.READY });
            const spy = spyHealth();
            await service.updateInfo();
            expect(calledMobiles(spy)).toEqual(['15559640002']);
        });

        it('M3: never-checked group orders by last attempt (nulls first) then channels, and skips attempts within 24 h', async () => {
            const now = Date.now();
            await mkNever('15559650001', { channels: 1 });
            await mkNever('15559650002', { channels: 50 });
            await mkNever('15559650003', { channels: 10 });
            await mkNever('15559650004', { channels: 0 });
            await setFields('15559650001', { warmupPhase: WarmupPhase.READY, lastHealthCheckAttemptAt: new Date(now - 2 * 24 * 3600 * 1000) });
            await setFields('15559650002', { warmupPhase: WarmupPhase.READY });
            await setFields('15559650003', { warmupPhase: WarmupPhase.READY });
            await setFields('15559650004', { warmupPhase: WarmupPhase.READY, lastHealthCheckAttemptAt: new Date(now - 3600 * 1000) });
            const spy = spyHealth();
            await service.updateInfo();
            expect(calledMobiles(spy)).toEqual(['15559650003', '15559650002', '15559650001']);
        });

        it('M3: a failed health-check attempt stamps lastHealthCheckAttemptAt without setting lastChecked', async () => {
            await mkNever('15559660001');
            await setFields('15559660001', { warmupPhase: WarmupPhase.READY });
            jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('connect boom'));
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            const before = Date.now();
            await service.updateInfo();
            const after: any = await PromoteClientModel.findOne({ mobile: '15559660001' }).lean();
            expect(after.lastHealthCheckAttemptAt).toBeInstanceOf(Date);
            expect(after.lastHealthCheckAttemptAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
            expect(after.lastChecked ?? null).toBeNull();
        });
    });

    // ─── updateLastUsed / markAsActive ───────────────────────────────────────

    it('updateLastUsed + markAsActive', async () => {
        await service.create(makePromoteClientData({ mobile: '15551950001', status: 'inactive' }));
        const used = await service.updateLastUsed('15551950001');
        expect(used.lastUsed).toBeInstanceOf(Date);
        const active = await service.markAsActive('15551950001');
        expect(active.status).toBe('active');
    });

    // ─── checkPromoteClients ─────────────────────────────────────────────────

    describe('checkPromoteClients()', () => {
        it('skips concurrent invocation without mutating any client', async () => {
            await service.create(makePromoteClientData({
                mobile: '15551800050', status: 'active', clientId: 'test-client-1', warmupPhase: 'enrolled',
            }));
            (service as any).checkingPromoteClientsSince = Date.now();
            await service.checkPromoteClients();
            // No pipeline ran → the enrolled doc is untouched.
            const after = await service.findOne('15551800050');
            expect(after!.warmupPhase).toBe(WarmupPhase.ENROLLED);
            expect(after!.lastUpdateAttempt ?? null).toBeNull();
            expect((service as any).checkingPromoteClientsSince).toBeGreaterThan(0);
            (service as any).checkingPromoteClientsSince = 0;
        });

        it('skips when active client setup exists without mutating any client', async () => {
            await service.create(makePromoteClientData({
                mobile: '15551800060', status: 'active', clientId: 'test-client-1', warmupPhase: 'enrolled',
            }));
            telegramService.hasActiveClientSetup.mockReturnValue(true);
            await service.checkPromoteClients();
            const after = await service.findOne('15551800060');
            expect(after!.warmupPhase).toBe(WarmupPhase.ENROLLED);
            expect(after!.lastUpdateAttempt ?? null).toBeNull();
            expect((service as any).checkingPromoteClientsSince).toBe(0);
        });

        // ─── lock-removal refactor: dedicated reentrancy flags (no global maintenance lock) ───
        it('a second checkPromoteClients is skipped while one is already running', async () => {
            (service as any).isWarmupCheckProcessing = true;
            const internal = jest.spyOn(service as any, '_checkPromoteClientsInternal').mockResolvedValue(undefined);
            await service.checkPromoteClients();
            expect(internal).not.toHaveBeenCalled();
            (service as any).isWarmupCheckProcessing = false;
        });

        it('clears isWarmupCheckProcessing after a normal run AND after a crash', async () => {
            jest.spyOn(service as any, '_checkPromoteClientsInternal').mockResolvedValueOnce(undefined);
            await service.checkPromoteClients();
            expect((service as any).isWarmupCheckProcessing).toBe(false);
            jest.spyOn(service as any, '_checkPromoteClientsInternal').mockRejectedValueOnce(new Error('boom'));
            await service.checkPromoteClients();
            expect((service as any).isWarmupCheckProcessing).toBe(false);
        });

        it('checkPromoteClients runs even while a channel JOIN is in progress (no global lock)', async () => {
            (service as any).isJoinChannelProcessing = true;
            const internal = jest.spyOn(service as any, '_checkPromoteClientsInternal').mockResolvedValue(undefined);
            await service.checkPromoteClients();
            expect(internal).toHaveBeenCalled();
            (service as any).isJoinChannelProcessing = false;
        });

        it('ready rotation is skipped while a warmup check is active', async () => {
            const findAll = clientService.findAll as jest.Mock;
            (service as any).isWarmupCheckProcessing = true;

            const rotated = await service.rotateReadyPromoteClients();

            expect(rotated).toBe(false);
            expect(findAll).not.toHaveBeenCalled();
            (service as any).isWarmupCheckProcessing = false;
        });

        it('ready rotation runs while channel join is processing', async () => {
            const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
            await service.create(makePromoteClientData({
                mobile: '15551800105',
                status: 'active',
                clientId: 'test-client-1',
                warmupPhase: WarmupPhase.READY,
                inUse: false,
                enrolledAt: past,
                lastUsed: past,
                channels: 230,
                privacyUpdatedAt: past,
                twoFASetAt: past,
                otherAuthsRemovedAt: past,
                profilePicsDeletedAt: past,
                nameBioUpdatedAt: past,
                usernameUpdatedAt: past,
                profilePicsUpdatedAt: past,
            }));
            await PromoteClientModel.collection.updateOne(
                { mobile: '15551800105' },
                { $set: { warmupPhase: WarmupPhase.READY } },
            );
            (service as any).isJoinChannelProcessing = true;
            jest.spyOn(service, 'rotateSession').mockImplementation(async (mobile) => {
                await service.update(mobile, {
                    warmupPhase: WarmupPhase.SESSION_ROTATED,
                    sessionRotatedAt: new Date(),
                });
                return true;
            });

            const rotated = await service.rotateReadyPromoteClients();

            expect(rotated).toBe(true);
            expect((await service.findOne('15551800105'))!.warmupPhase).toBe(WarmupPhase.SESSION_ROTATED);
            (service as any).isJoinChannelProcessing = false;
        });

        it('leaves READY+lastUsed accounts for the paced ready-rotation scheduler', async () => {
            // Normal maintenance must never batch READY -> SESSION_ROTATED work.
            const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
            await service.create(makePromoteClientData({
                mobile: '15551800001', status: 'active', clientId: 'test-client-1', inUse: false,
                warmupPhase: 'ready', enrolledAt: past, lastUsed: past,
                privacyUpdatedAt: past, twoFASetAt: past, otherAuthsRemovedAt: past,
                profilePicsDeletedAt: past, nameBioUpdatedAt: past, usernameUpdatedAt: past,
                profilePicsUpdatedAt: past, channels: 250,
            }));
            await PromoteClientModel.collection.updateOne(
                { mobile: '15551800001' },
                { $set: {
                    warmupPhase: WarmupPhase.READY,
                    enrolledAt: past,
                    lastUsed: past,
                    privacyUpdatedAt: past,
                    twoFASetAt: past,
                    otherAuthsRemovedAt: past,
                    profilePicsDeletedAt: past,
                    nameBioUpdatedAt: past,
                    usernameUpdatedAt: past,
                    profilePicsUpdatedAt: past,
                } },
            );
            usersService.search.mockResolvedValue([]);

            await service.checkPromoteClients();

            const after = await service.findOne('15551800001');
            expect(after!.warmupPhase).toBe(WarmupPhase.READY);
            expect(after!.sessionRotatedAt ?? null).toBeNull();
            const summaryCall = botsService.sendMessageByCategory.mock.calls
                .find((c) => c[1]?.title === 'Promote check');
            expect(summaryCall).toBeDefined();
            expect((service as any).checkingPromoteClientsSince).toBe(0);
        });

        it('reports crash without throwing when an external dependency fails', async () => {
            // Mock an EXTERNAL dependency (clientService.findAll) to throw — exercising the real
            // crash-handling branch instead of stubbing the unit's own internal method.
            clientService.findAll.mockRejectedValue(new Error('kaboom'));
            await service.checkPromoteClients();
            expect((service as any).checkingPromoteClientsSince).toBe(0);
        });
    });

    // ─── addNewUserstoPromoteClientsDynamic + createPromoteClientFromUser ─────

    describe('addNewUserstoPromoteClientsDynamic()', () => {
        const needs = (clientId: string, totalNeeded: number) => ([{
            clientId, totalNeeded, windowNeeds: [], totalActive: 0, totalNeededForCount: totalNeeded,
            calculationReason: 'need', priority: 0,
        }]);

        it('returns zero when no slots needed', async () => {
            expect(await service.addNewUserstoPromoteClientsDynamic([], [], needs('test-client-1', 0)))
                .toEqual({ createdCount: 0, attemptedCount: 0, createdEntries: [] });
        });

        it('enrolls a new promote client from eligible user', async () => {
            usersService.executeQuery.mockResolvedValue([{ mobile: '15552200001', tgId: 'tg-new-1' }]);
            usersService.search.mockResolvedValue([{ mobile: '15552200001', tgId: 'tg-new-1', session: 'src-session' }]);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ hasPassword: jest.fn(async () => false), client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['a', 'b'], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            const res = await service.addNewUserstoPromoteClientsDynamic([], [], needs('test-client-1', 1), new Map());
            expect(res.createdCount).toBe(1);
            const doc = await service.findOne('15552200001');
            expect(doc!.warmupPhase).toBe(WarmupPhase.ENROLLED);
        });

        it('skips 2FA-enabled user and updates 2FA status', async () => {
            usersService.executeQuery.mockResolvedValue([{ mobile: '15552200002', tgId: 'tg-new-2' }]);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ hasPassword: jest.fn(async () => true), client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            const twoFASpy = jest.spyOn(service as any, 'updateUser2FAStatus').mockResolvedValue(undefined);
            const res = await service.addNewUserstoPromoteClientsDynamic([], [], needs('test-client-1', 1), new Map());
            expect(res.createdCount).toBe(0);
            expect(twoFASpy).toHaveBeenCalledWith('tg-new-2', '15552200002');
        });

        it('skips mobile already enrolled elsewhere', async () => {
            usersService.executeQuery.mockResolvedValue([{ mobile: '15552200003', tgId: 'tg-new-3' }]);
            bufferClientService.existsByMobile.mockResolvedValue(true);
            const res = await service.addNewUserstoPromoteClientsDynamic([], [], needs('test-client-1', 1), new Map());
            expect(res.createdCount).toBe(0);
        });

        it('expires user on permanent enrollment error', async () => {
            usersService.executeQuery.mockResolvedValue([{ mobile: '15552200004', tgId: 'tg-new-4' }]);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
                hasPassword: jest.fn(async () => { throw new Error('USER_DEACTIVATED_BAN'); }), client: {},
            } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            isPermanentError.mockReturnValue(true);
            const res = await service.addNewUserstoPromoteClientsDynamic([], [], needs('test-client-1', 1), new Map());
            expect(res.createdCount).toBe(0);
            expect(usersService.expireAccount).toHaveBeenCalled();
        });
    });

    it('addNewUserstoPromoteClients (legacy wrapper) really enrolls via the dynamic path', async () => {
        // Empty pool → real calculateAvailabilityBasedNeeds reports a deficit → real dynamic
        // enrollment runs and persists a new promote client.
        usersService.executeQuery.mockResolvedValue([{ mobile: '15551960001', tgId: 'tg-legacy-1' }]);
        usersService.search.mockResolvedValue([{ mobile: '15551960001', tgId: 'tg-legacy-1', session: 'src-session' }]);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ hasPassword: jest.fn(async () => false), client: {} } as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['a', 'b'], canSendFalseCount: 0, canSendFalseChats: [] } as any);

        await service.addNewUserstoPromoteClients([], [], ['test-client-1']);

        const created = await service.findOne('15551960001');
        expect(created).not.toBeNull();
        expect(created!.clientId).toBe('test-client-1');
        expect(created!.warmupPhase).toBe(WarmupPhase.ENROLLED);
    });

    // ─── distribution + getters ──────────────────────────────────────────────

    describe('distribution + getters', () => {
        it('computes promote client distribution', async () => {
            await service.create(makePromoteClientData({ mobile: '15552000001', status: 'active', clientId: 'test-client-1', lastUsed: null }));
            await service.create(makePromoteClientData({ mobile: '15552000002', status: 'inactive', clientId: 'test-client-1' }));
            const dist = await service.getPromoteClientDistribution();
            expect(dist.totalPromoteClients).toBe(2);
            expect(dist.activePromoteClients).toBe(1);
        });

        it('getPromoteClientsByStatus + WithMessages + LRU getters', async () => {
            await service.create(makePromoteClientData({ mobile: '15552000003', status: 'active', clientId: 'cid-z', warmupPhase: 'session_rotated', availableDate: '2020-01-01' }));
            await PromoteClientModel.collection.updateOne(
                { mobile: '15552000003' },
                { $set: { warmupPhase: WarmupPhase.SESSION_ROTATED, channels: 230 } },
            );
            expect(await service.getPromoteClientsByStatus('active')).toHaveLength(1);
            expect((await service.getPromoteClientsWithMessages())[0]).toHaveProperty('message');
            const lru = await service.getNextAvailablePromoteClient('cid-z');
            expect(lru).not.toBeNull();
            const unused = await service.getUnusedPromoteClients(24, 'cid-z');
            expect(Array.isArray(unused)).toBe(true);
        });

        it('sends promote check summary notification', async () => {
            await service.create(makePromoteClientData({ mobile: '15552000010', status: 'active', clientId: 'test-client-1' }));
            await (service as any).sendPromoteCheckSummaryNotification(1, 1, 1, [{ clientId: 'a', mobile: 'b', change: 'privacy', count: 1 }], [{ clientId: 'c', mobile: 'd' }]);
            const lastCall = botsService.sendMessageByCategory.mock.calls.pop();
            expect(lastCall[1].title).toBe('Promote check');
            expect(lastCall[3]).toBe(false); // no "UMS ·" heading prefix
            expect(lastCall[1].tables[1].columns).toEqual(['Client (1)', 'Active', 'Assigned', 'Inactive', 'Needed', 'Never used', 'Used 24h']);
            expect(lastCall[1].tables.map((t: any) => t.title)).toEqual(expect.arrayContaining(['Updated (1)', 'Created (1)']));
        });
    });

    // ─── remove + createOrUpdate + updateStatus failure ──────────────────────

    describe('crud edge paths', () => {
        it('remove deletes existing promote client', async () => {
            await service.create(makePromoteClientData({ mobile: '15552300001' }));
            await service.remove('15552300001', 'cleanup');
            expect(await service.findOne('15552300001', false)).toBeNull();
        });

        it('remove throws NotFound for unknown mobile', async () => {
            await expect(service.remove('15559990000')).rejects.toThrow();
        });

        it('createOrUpdate creates then updates', async () => {
            const created = await service.createOrUpdate('15552300002', makePromoteClientData({ mobile: '15552300002', channels: 10 }));
            expect(created.channels).toBe(10);
            const updated = await service.createOrUpdate('15552300002', makePromoteClientData({ mobile: '15552300002', channels: 99 }));
            expect(updated.channels).toBe(99);
        });

        it('updateStatus rethrows and notifies on failure', async () => {
            await expect(service.updateStatus('15559990001', 'inactive', 'x')).rejects.toThrow();
            expect(botsService.sendMessageByCategory).toHaveBeenCalledWith(
                'ACCOUNT_NOTIFICATIONS', expect.objectContaining({ severity: 'error', title: 'Status failed' }),
            );
        });

        it('markAsInactive is a no-op when already inactive', async () => {
            await service.create(makePromoteClientData({ mobile: '15559990002', status: 'inactive' }));
            const before = botsService.sendMessageByCategory.mock.calls.length;
            const res = await service.markAsInactive('15559990002', 'again');
            expect(res!.status).toBe('inactive');
            expect(botsService.sendMessageByCategory.mock.calls.length).toBe(before);
        });

        it('markAsInactive returns null when updateStatus throws (catch path)', async () => {
            await service.create(makePromoteClientData({ mobile: '15559990010', status: 'active' }));
            jest.spyOn(service, 'updateStatus').mockRejectedValue(new Error('db down'));
            const res = await service.markAsInactive('15559990010', 'boom', undefined, { operator: true });
            expect(res).toBeNull();
        });
    });

    // ─── normalizeSessionForWrite branches (387, 390, 470) ───────────────────
    describe('session normalization + update guards', () => {
        it('create rejects null session', async () => {
            await expect(service.create(makePromoteClientData({ mobile: '15553000001', session: null })))
                .rejects.toThrow('session cannot be blank');
        });

        it('create rejects non-string session', async () => {
            await expect(service.create(makePromoteClientData({ mobile: '15553000002', session: 12345 as any })))
                .rejects.toThrow('session must be a string');
        });

        it('create rejects whitespace-only session', async () => {
            await expect(service.create(makePromoteClientData({ mobile: '15553000003', session: '   ' })))
                .rejects.toThrow('session cannot be blank');
        });

        it('create rejects active client with no session', async () => {
            await expect(service.create(makePromoteClientData({ mobile: '15553000004', status: 'active', session: undefined })))
                .rejects.toThrow('Active PromoteClient requires a session');
        });

        it('update rejects mobile in payload mismatching route mobile', async () => {
            await service.create(makePromoteClientData({ mobile: '15553000005' }));
            await expect(service.update('15553000005', { mobile: '15553009999' } as any))
                .rejects.toThrow('mobile in payload must match route mobile');
        });

        it('update rejects activating without any session', async () => {
            await service.create(makePromoteClientData({ mobile: '15553000006', status: 'inactive' }));
            // Wipe stored session so activation guard trips
            await PromoteClientModel.updateOne({ mobile: '15553000006' }, { $unset: { session: '' } });
            await expect(service.update('15553000006', { status: 'active' } as any))
                .rejects.toThrow('Cannot activate PromoteClient without a session');
        });
    });

    // ─── executeQuery error + remove catch (663-665, 635-636) ────────────────
    describe('query/remove error paths', () => {
        it('executeQuery throws BadRequest for falsy query', async () => {
            await expect(service.executeQuery(null as any)).rejects.toThrow('Query is invalid.');
        });

        it('executeQuery wraps unexpected error as InternalServerError', async () => {
            // Force a non-BadRequest/NotFound error from the cursor exec
            const spy = jest.spyOn(PromoteClientModel, 'find').mockImplementation(() => {
                throw new Error('mongo blew up');
            });
            await expect(service.executeQuery({})).rejects.toThrow(/Query execution failed/);
            spy.mockRestore();
        });

        it('remove wraps non-NotFound error as HttpException', async () => {
            const spy = jest.spyOn(PromoteClientModel, 'deleteOne').mockImplementation(() => {
                throw new Error('delete failed');
            });
            await expect(service.remove('15553100001', 'x')).rejects.toThrow('delete failed');
            spy.mockRestore();
        });

        it('executeQuery rethrows a BadRequestException raised during exec (663,664)', async () => {
            const spy = jest.spyOn(PromoteClientModel, 'find').mockImplementation(() => {
                throw new BadRequestException('bad inner');
            });
            await expect(service.executeQuery({})).rejects.toThrow(BadRequestException);
            spy.mockRestore();
        });
    });

    // ─── isHealthyPromoteClientForCap branches (127-140) ─────────────────────
    describe('isHealthyPromoteClientForCap()', () => {
        const now = Date.now();
        it('counts READY phase as healthy only at the promotion runtime channel floor', () => {
            expect((service as any).isHealthyPromoteClientForCap({ warmupPhase: WarmupPhase.READY, channels: 230 }, now)).toBe(true);
            expect((service as any).isHealthyPromoteClientForCap({ warmupPhase: WarmupPhase.READY, channels: 229 }, now)).toBe(false);
        });

        it('rejects accounts that exceeded MAX_FAILED_ATTEMPTS', () => {
            expect((service as any).isHealthyPromoteClientForCap(
                { warmupPhase: WarmupPhase.GROWING, failedUpdateAttempts: 99 }, now)).toBe(false);
        });

        it('ACCEPTS an old mid-warmup account — age is not a health signal (only failures disqualify)', () => {
            // Policy: elapsed time never makes an account unhealthy/unavailable. A very old
            // still-warming account remains countable supply and keeps progressing.
            const enrolledAt = new Date(now - 90 * 24 * 60 * 60 * 1000);
            expect((service as any).isHealthyPromoteClientForCap(
                { warmupPhase: WarmupPhase.GROWING, enrolledAt }, now)).toBe(true);
        });

        it('accepts a recently enrolled mid-warmup account', () => {
            const enrolledAt = new Date(now - 2 * 24 * 60 * 60 * 1000);
            expect((service as any).isHealthyPromoteClientForCap(
                { warmupPhase: WarmupPhase.GROWING, enrolledAt }, now)).toBe(true);
        });

        it('rejects legacy documents with no explicit warmup phase', () => {
            expect((service as any).isHealthyPromoteClientForCap({ channels: 0 }, now)).toBe(false);
        });
    });

    // ─── getter / alias coverage (100, 1450-1451, 1415) ──────────────────────
    describe('getters + aliases', () => {
        it('exposes promote clientType', () => {
            expect(service.clientType).toBe('promote');
        });

        it('removeFromPromoteMap + clearPromoteMap delegate to join map', () => {
            (service as any).joinChannelMap.set('15553200001', ['a']);
            service.removeFromPromoteMap('15553200001');
            expect((service as any).joinChannelMap.has('15553200001')).toBe(false);
            (service as any).joinChannelMap.set('15553200002', ['b']);
            service.clearPromoteMap();
            expect((service as any).joinChannelMap.size).toBe(0);
        });

        it('distribution summary sorts multiple clients (comparator path)', async () => {
            clientService.findAll.mockResolvedValue([
                { clientId: 'zeta', mobile: '15553200010' },
                { clientId: 'alpha', mobile: '15553200011' },
            ]);
            await service.create(makePromoteClientData({ mobile: '15553200012', status: 'active', clientId: 'zeta' }));
            await service.create(makePromoteClientData({ mobile: '15553200013', status: 'active', clientId: 'alpha' }));
            await (service as any).sendPromoteCheckSummaryNotification(0, 0, 0, [], []);
            const summary = botsService.sendMessageByCategory.mock.calls.pop()[1];
            // alpha should be listed before zeta after sorting
            expect(summary.tables[1].rows.map((r: unknown[]) => r[0])).toEqual(expect.arrayContaining(['alpha', 'zeta']));
            const names = summary.tables[1].rows.map((r: unknown[]) => r[0]);
            expect(names.indexOf('alpha')).toBeLessThan(names.indexOf('zeta'));
        });
    });

    // ─── updateStatus notification .catch handlers (499, 508) ────────────────
    describe('updateStatus notification failures', () => {
        it('logs but does not throw when success notification fails', async () => {
            await service.create(makePromoteClientData({ mobile: '15553300001', status: 'inactive' }));
            botsService.sendMessageByCategory.mockRejectedValueOnce(new Error('notify down'));
            const res = await service.updateStatus('15553300001', 'active', 'reactivate');
            expect(res.status).toBe('active');
            // allow the swallowed rejection to settle
            await new Promise((r) => setTimeout(r, 0));
        });

        it('logs but does not throw when failure notification also fails', async () => {
            // update throws (unknown mobile) → failure-notification path; that notify also rejects
            botsService.sendMessageByCategory.mockRejectedValueOnce(new Error('notify down'));
            await expect(service.updateStatus('15553399999', 'inactive', 'x')).rejects.toThrow();
            await new Promise((r) => setTimeout(r, 0));
        });

        it('handles non-Error success-notification rejection + no message (499)', async () => {
            await service.create(makePromoteClientData({ mobile: '15553300010', status: 'inactive' }));
            botsService.sendMessageByCategory.mockRejectedValueOnce('plain string failure');
            const res = await service.updateStatus('15553300010', 'active'); // no message → "-" branch
            expect(res.status).toBe('active');
            await new Promise((r) => setTimeout(r, 0));
        });

        it('handles non-Error thrown by update + non-Error failure-notification (502,508)', async () => {
            jest.spyOn(service, 'update').mockRejectedValueOnce('raw failure');
            botsService.sendMessageByCategory.mockRejectedValueOnce('raw notify failure');
            await expect(service.updateStatus('15553300020', 'inactive')).rejects.toBe('raw failure');
            await new Promise((r) => setTimeout(r, 0));
        });
    });

    // ─── updateInfo with multiple stale clients (768) ────────────────────────
    it('updateInfo sleeps between multiple stale promote clients', async () => {
        await service.create(makePromoteClientData({ mobile: '15553400001', status: 'active', lastChecked: new Date('2020-01-01') }));
        await service.create(makePromoteClientData({ mobile: '15553400002', status: 'active', lastChecked: new Date('2020-01-01') }));
        await PromoteClientModel.collection.updateMany({}, { $set: { warmupPhase: WarmupPhase.READY } });
        const healthSpy = jest.spyOn(service as any, 'performHealthCheck').mockResolvedValue({ passed: true, performed: true });
        await service.updateInfo();
        expect(healthSpy).toHaveBeenCalledTimes(2);
    });

    // ─── joinchannelForPromoteClients outer catch (864-869) ──────────────────
    it('joinchannelForPromoteClients clears maps and throws on unexpected error', async () => {
        await service.create(makePromoteClientData({ mobile: '15553500001', channels: 10, status: 'active', clientId: 'test-client-1' }));
        // prepareJoinChannelRefresh succeeds, but the model query throws → outer catch
        jest.spyOn(PromoteClientModel, 'find').mockImplementationOnce(() => { throw new Error('query boom'); });
        await expect(service.joinchannelForPromoteClients(true)).rejects.toThrow('Failed to initiate channel joining process');
        expect((service as any).joinChannelMap.size).toBe(0);
        expect((service as any).leaveChannelMap.size).toBe(0);
    });

    describe('updateNameAndBio() unassignable persona counts as a failure', () => {
        const pool = () => ({
            clientId: 'test-client-1', name: 'n',
            firstNames: ['Aria'], promoteLastNames: ['Stone'], bios: ['hi there'], profilePics: ['https://pics/p1.jpg'],
            dbcoll: 'db',
        });
        const stubTg = (firstName = 'Old', lastName = '', about = '') => {
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            const invoke = jest.fn()
                .mockResolvedValueOnce({ users: [{ lastName }], fullUser: { about } })
                .mockResolvedValue(undefined);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
                getMe: jest.fn(async () => ({ firstName, username: 'u' })),
                client: { invoke },
            } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            return invoke;
        };

        it('pics-only assignment: increments failedUpdateAttempts, sets lastUpdateFailure, does not stamp', async () => {
            await service.create(makePromoteClientData({ mobile: '15559500001', clientId: 'test-client-1' }));
            await PromoteClientModel.updateOne({ mobile: '15559500001' }, { $set: { assignedProfilePics: ['https://pics/p1.jpg'] } });
            const doc = await service.findOne('15559500001');
            const invoke = stubTg();
            const count = await service.updateNameAndBio(doc as any, pool() as any, 1);
            expect(count).toBe(0);
            const after: any = await service.findOne('15559500001');
            expect(after.failedUpdateAttempts).toBe(2);
            expect(after.lastUpdateFailure).toBeInstanceOf(Date);
            expect(after.nameBioUpdatedAt ?? null).toBeNull();
            expect(invoke).not.toHaveBeenCalled();
        });

        it('M5: guard not met but a concurrent name/bio assignment exists: uses it, stamps, resets failures', async () => {
            await service.create(makePromoteClientData({ mobile: '15559500002', clientId: 'test-client-1' }));
            await PromoteClientModel.updateOne(
                { mobile: '15559500002' },
                { $set: { assignedFirstName: 'Pre', assignedLastName: 'Existing', assignedBio: 'b' } },
            );
            const invoke = stubTg('Pre', 'Existing', 'b');
            const count = await service.updateNameAndBio({ mobile: '15559500002', clientId: 'test-client-1' } as any, pool() as any, 2);
            expect(count).toBe(1);
            const after: any = await service.findOne('15559500002');
            expect(after.assignedFirstName).toBe('Pre');
            expect(after.failedUpdateAttempts).toBe(0);
            expect(after.lastUpdateFailure ?? null).toBeNull();
            expect(after.nameBioUpdatedAt).toBeInstanceOf(Date);
            expect(invoke).toHaveBeenCalledTimes(1); // GetFullUser only; profile already matches
        });

        it('M4: pics-only persona pool (doc already holds pics) stamps the step done, no failure', async () => {
            await service.create(makePromoteClientData({ mobile: '15559500005', clientId: 'test-client-1' }));
            await PromoteClientModel.updateOne({ mobile: '15559500005' }, { $set: { assignedProfilePics: ['https://pics/p1.jpg'] } });
            const doc = await service.findOne('15559500005');
            const invoke = stubTg();
            const picsOnly = { ...pool(), firstNames: [], promoteLastNames: [], bios: [] };
            const count = await service.updateNameAndBio(doc as any, picsOnly as any, 1);
            expect(count).toBe(1);
            const after: any = await service.findOne('15559500005');
            expect(after.nameBioUpdatedAt).toBeInstanceOf(Date);
            expect(after.failedUpdateAttempts).toBe(0);
            expect(invoke).not.toHaveBeenCalled();
        });

        it('M4: persona pool with empty name/bio fields and no assignment stamps done without touching the profile', async () => {
            await service.create(makePromoteClientData({ mobile: '15559500006', clientId: 'test-client-1' }));
            const doc = await service.findOne('15559500006');
            const invoke = stubTg();
            const picsOnly = { ...pool(), firstNames: [], promoteLastNames: [], bios: [], profilePics: ['https://pics/p1.jpg', 'https://pics/p2.jpg'] };
            const count = await service.updateNameAndBio(doc as any, picsOnly as any, 0);
            expect(count).toBe(1);
            const after: any = await service.findOne('15559500006');
            expect(after.nameBioUpdatedAt).toBeInstanceOf(Date);
            expect(after.failedUpdateAttempts).toBe(0);
            expect(invoke).not.toHaveBeenCalled();
        });

        it('sends a warmup-failed notice when this failure reaches the 3-fail limit', async () => {
            await service.create(makePromoteClientData({ mobile: '15559500003', clientId: 'test-client-1' }));
            await PromoteClientModel.updateOne({ mobile: '15559500003' }, { $set: { assignedProfilePics: ['https://pics/p1.jpg'] } });
            const doc = await service.findOne('15559500003');
            stubTg();
            const notice = jest.spyOn(service as any, 'sendAccountNotice').mockResolvedValue(true);
            await service.updateNameAndBio(doc as any, pool() as any, 2);
            const after: any = await service.findOne('15559500003');
            expect(after.failedUpdateAttempts).toBe(3);
            expect(notice).toHaveBeenCalledWith(expect.objectContaining({
                title: 'Warmup failed',
                fields: expect.arrayContaining([expect.objectContaining({ label: 'Step', value: 'update_name_bio' })]),
            }));
        });

        it('already-matching persona is still a success: stamped, failures reset, no profile write', async () => {
            await service.create(makePromoteClientData({
                mobile: '15559500004', clientId: 'test-client-1', assignedFirstName: 'Bea', assignedLastName: 'Lynn', assignedBio: 'bio',
                failedUpdateAttempts: 2,
            }));
            const doc = await service.findOne('15559500004');
            const invoke = stubTg('Bea', 'Lynn', 'bio');
            const count = await service.updateNameAndBio(doc as any, pool() as any, 2);
            expect(count).toBe(1);
            const after: any = await service.findOne('15559500004');
            expect(after.nameBioUpdatedAt).toBeInstanceOf(Date);
            expect(after.failedUpdateAttempts).toBe(0);
            expect(invoke).toHaveBeenCalledTimes(1); // GetFullUser only, no UpdateProfile
        });
    });

    // ─── updateNameAndBio catch + permanent error (331-341) ──────────────────
    describe('updateNameAndBio() error paths', () => {
        it('increments failure attempts on transient error', async () => {
            await service.create(makePromoteClientData({ mobile: '15553600001' }));
            const doc = await service.findOne('15553600001');
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
                getMe: jest.fn(async () => { throw new Error('FLOOD_WAIT_30'); }),
            } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            isPermanentError.mockReturnValue(false);
            const count = await service.updateNameAndBio(doc as any, { clientId: 'c1', firstNames: [], promoteLastNames: [], bios: [], profilePics: [] } as any, 2);
            expect(count).toBe(0);
            const after = await service.findOne('15553600001');
            expect(after!.failedUpdateAttempts).toBe(3);
            expect(after!.status).not.toBe('inactive');
        });

        it('deactivates on permanent error', async () => {
            await service.create(makePromoteClientData({ mobile: '15553600002' }));
            const doc = await service.findOne('15553600002');
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
                getMe: jest.fn(async () => { throw new Error('USER_DEACTIVATED_BAN'); }),
            } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            isPermanentError.mockReturnValue(true);
            const count = await service.updateNameAndBio(doc as any, { clientId: 'c1', firstNames: ['X'], promoteLastNames: [], bios: [], profilePics: [] } as any, 0);
            expect(count).toBe(0);
            const after = await service.findOne('15553600002');
            expect(after!.status).toBe('inactive');
            expect(after!.message).toContain('USER_DEACTIVATED_BAN');
        });
    });

    // ─── updateNameAndBio persona edge branches (167, 212, 226, 261) ─────────
    describe('updateNameAndBio() persona edge branches', () => {
        it('reuses an existing valid assignment on the doc (167)', async () => {
            await service.create(makePromoteClientData({ mobile: '15553700001' }));
            // pre-stamp an assignment so hasValidAssignment is true
            await PromoteClientModel.updateOne({ mobile: '15553700001' }, { $set: { assignedFirstName: 'Cleo', assignedLastName: 'Vale', assignedBio: 'b' } });
            const doc = await service.findOne('15553700001');
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            const invoke = jest.fn().mockResolvedValue({ users: [{ lastName: '' }], fullUser: { about: '' } });
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
                getMe: jest.fn(async () => ({ firstName: 'Old' })),
                client: { invoke },
            } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            const client = { clientId: 'c1', firstNames: ['Cleo'], promoteLastNames: ['Vale'], bios: ['b'], profilePics: [], dbcoll: 'db' };
            const count = await service.updateNameAndBio(doc as any, client as any, 0);
            expect(count).toBeGreaterThanOrEqual(1);
        });

        it('pushes active client assignment into dedup set (212)', async () => {
            await service.create(makePromoteClientData({ mobile: '15553700002', clientId: 'cid-dedup' }));
            const doc = await service.findOne('15553700002');
            clientService.getActiveClientAssignment.mockResolvedValue({
                mobile: '15559998888', assignedFirstName: 'Taken', assignedLastName: 'Name', assignedBio: 'x', assignedProfilePics: [],
            });
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            const invoke = jest.fn().mockResolvedValue({ users: [{ lastName: '' }], fullUser: { about: '' } });
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
                getMe: jest.fn(async () => ({ firstName: 'Old' })),
                client: { invoke },
            } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            const client = { clientId: 'cid-dedup', firstNames: ['Cleo'], promoteLastNames: ['Vale'], bios: ['b'], profilePics: [], dbcoll: 'db' };
            const count = await service.updateNameAndBio(doc as any, client as any, 0);
            expect(count).toBeGreaterThanOrEqual(1);
            expect(clientService.getActiveClientAssignment).toHaveBeenCalled();
        });

        it('warns and falls back when all persona candidates are used (226)', async () => {
            // Two active docs already consume the only persona combination
            await service.create(makePromoteClientData({ mobile: '15553700010', clientId: 'cid-pool', status: 'active' }));
            await PromoteClientModel.updateOne({ mobile: '15553700010' }, { $set: { assignedFirstName: 'Solo', assignedLastName: null, assignedBio: null } });
            await service.create(makePromoteClientData({ mobile: '15553700011', clientId: 'cid-pool', status: 'active' }));
            const doc = await service.findOne('15553700011');
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            const invoke = jest.fn().mockResolvedValue({ users: [{ lastName: '' }], fullUser: { about: '' } });
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
                getMe: jest.fn(async () => ({ firstName: 'Old' })),
                client: { invoke },
            } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            const warnSpy = jest.spyOn((service as any).logger, 'warn');
            // single-name pool → only one candidate → it's used → fallback warn fires
            const client = { clientId: 'cid-pool', firstNames: ['Solo'], promoteLastNames: [], bios: [], profilePics: [], dbcoll: 'db' };
            await service.updateNameAndBio(doc as any, client as any, 0);
            expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('No unique persona candidate'))).toBe(true);
        });

        it('applies bio-only assignment with null first/last name (269-270, 285-286)', async () => {
            await service.create(makePromoteClientData({ mobile: '15553700030' }));
            // assignment with only bio set; firstName & lastName null → display fallbacks used
            await PromoteClientModel.updateOne({ mobile: '15553700030' }, { $set: { assignedFirstName: null, assignedLastName: null, assignedBio: 'just-bio' } });
            // hasValidAssignment is false (all of first/last/bio checks: bio set makes it true actually)
            const doc = await service.findOne('15553700030');
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            const invoke = jest.fn()
                .mockResolvedValueOnce({ users: [{ lastName: '' }], fullUser: { about: 'old' } })
                .mockResolvedValue(undefined);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
                getMe: jest.fn(async () => ({ firstName: 'Keep' })),
                client: { invoke },
            } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            const client = { clientId: 'c1', firstNames: ['Cleo'], promoteLastNames: ['Vale'], bios: ['just-bio'], profilePics: [], dbcoll: 'db' };
            const count = await service.updateNameAndBio(doc as any, client as any, 0);
            // bio mismatch → at least one update
            expect(count).toBeGreaterThanOrEqual(1);
        });

        it('warns when atomic assignment guard fails (261)', async () => {
            await service.create(makePromoteClientData({ mobile: '15553700020', clientId: 'cid-guard' }));
            const doc = await service.findOne('15553700020');
            jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
                getMe: jest.fn(async () => ({ firstName: 'Old' })),
                client: { invoke: jest.fn().mockResolvedValue({ users: [{ lastName: '' }], fullUser: { about: '' } }) },
            } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            // findOneAndUpdate returns null → guard not met
            const fouSpy = jest.spyOn(PromoteClientModel, 'findOneAndUpdate').mockResolvedValueOnce(null as any);
            const warnSpy = jest.spyOn((service as any).logger, 'warn');
            const client = { clientId: 'cid-guard', firstNames: ['Cleo'], promoteLastNames: ['Vale'], bios: ['b'], profilePics: [], dbcoll: 'db' };
            await service.updateNameAndBio(doc as any, client as any, 0);
            expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('Atomic persona assignment failed'))).toBe(true);
            fouSpy.mockRestore();
        });
    });

    // ─── createPromoteClientFromUser missing-session + dynamic loop edges ────
    describe('dynamic enrollment edge paths', () => {
        const needs = (clientId: string, totalNeeded: number) => ([{
            clientId, totalNeeded, windowNeeds: [], totalActive: 0, totalNeededForCount: totalNeeded,
            calculationReason: 'need', priority: 0,
        }]);

        it('skips enrollment when source user session is missing (1118-1119)', async () => {
            usersService.executeQuery.mockResolvedValue([{ mobile: '15553800001', tgId: 'tg-ns' }]);
            // user lookup inside createPromoteClientFromUser returns a session-less user
            usersService.search.mockResolvedValue([{ mobile: '15553800001', tgId: 'tg-ns', session: '  ' }]);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ hasPassword: jest.fn(async () => false), client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['a'], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            const res = await service.addNewUserstoPromoteClientsDynamic([], [], needs('test-client-1', 1), new Map());
            expect(res.createdCount).toBe(0);
            expect(await service.findOne('15553800001', false)).toBeNull();
        });

        it('skips a duplicate mobile already attempted in the same run (1272-1273)', async () => {
            // Same mobile appears twice; need 2 so loop runs twice
            usersService.executeQuery.mockResolvedValue([
                { mobile: '15553800002', tgId: 'tg-dup' },
                { mobile: '15553800002', tgId: 'tg-dup' },
            ]);
            usersService.search.mockResolvedValue([{ mobile: '15553800002', tgId: 'tg-dup', session: 'sess' }]);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ hasPassword: jest.fn(async () => false), client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['a'], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            const res = await service.addNewUserstoPromoteClientsDynamic([], [], needs('test-client-1', 2), new Map());
            // first creates, second is the same mobile → skipped via enrolledThisRun
            expect(res.createdCount).toBe(1);
        });

        it('handles a thrown createPromoteClientFromUser inside the dynamic loop (1289-1291)', async () => {
            usersService.executeQuery.mockResolvedValue([{ mobile: '15553800003', tgId: 'tg-throw' }]);
            // make createPromoteClientFromUser throw by having isMobileEnrolledAnywhere reject
            jest.spyOn(service as any, 'createPromoteClientFromUser').mockRejectedValue(new Error('connection boom'));
            const res = await service.addNewUserstoPromoteClientsDynamic([], [], needs('test-client-1', 1), new Map());
            expect(res.createdCount).toBe(0);
            expect(res.attemptedCount).toBe(1);
        });
    });

    // ─── create notification ternaries + executeQuery branches + defaults ────
    describe('misc branch fill', () => {
        it('create handles missing clientId in notification (430)', async () => {
            await service.create(makePromoteClientData({ mobile: '15554500001', clientId: undefined }));
            const doc = await service.findOne('15554500001');
            expect(doc).not.toBeNull();
            const msg = botsService.sendMessageByCategory.mock.calls.pop()[1];
            expect(msg.fields).toEqual(expect.arrayContaining([{ label: 'Client ID', value: '-' }]));
        });

        it('executeQuery applies skip and no-sort path (660,663)', async () => {
            await service.create(makePromoteClientData({ mobile: '15554500010', channels: 5 }));
            await service.create(makePromoteClientData({ mobile: '15554500011', channels: 6 }));
            const res = await service.executeQuery({}, undefined, undefined, 1);
            expect(res).toHaveLength(1);
        });

        it('markAsInactive swallows a non-Error throw (603)', async () => {
            await service.create(makePromoteClientData({ mobile: '15554500030', status: 'active' }));
            jest.spyOn(service, 'updateStatus').mockRejectedValue('string failure');
            const res = await service.markAsInactive('15554500030', 'x', undefined, { operator: true });
            expect(res).toBeNull();
        });

        it('getLeastRecentlyUsedPromoteClients + getUnusedPromoteClients use default args (1393,1402)', async () => {
            await service.create(makePromoteClientData({ mobile: '15554500040', status: 'active', clientId: 'cid-def', warmupPhase: 'session_rotated', availableDate: '2020-01-01' }));
            const lru = await service.getLeastRecentlyUsedPromoteClients('cid-def');
            expect(Array.isArray(lru)).toBe(true);
            const unused = await service.getUnusedPromoteClients();
            expect(Array.isArray(unused)).toBe(true);
        });

        it('getNextAvailablePromoteClient returns null when none available (1399)', async () => {
            const res = await service.getNextAvailablePromoteClient('cid-none-at-all');
            expect(res).toBeNull();
        });

        it('create of inactive client without session omits session field (418)', async () => {
            await service.create(makePromoteClientData({ mobile: '15554500060', status: 'inactive', session: undefined }));
            const doc = await service.findOne('15554500060');
            expect(doc!.status).toBe('inactive');
        });

        it('fetchJoinCandidates returns [] when remaining capacity is 0 (579)', async () => {
            const res = await (service as any).fetchJoinCandidates('15551500001', 10, 0, []);
            expect(res).toEqual([]);
        });

        it('createPromoteClientFromUser short-circuits when already enrolled in promote pool', async () => {
            await service.create(makePromoteClientData({ mobile: '15554500070' }));
            const created = await (service as any).createPromoteClientFromUser({ mobile: '15554500070', tgId: 't' }, 'test-client-1');
            expect(created).toBe(false);
        });

        it('createPromoteClientFromUser short-circuits when mobile is an active client (1087)', async () => {
            // Not in promote/buffer pools, but present in clients → clientExists branch
            clientService.findAll.mockResolvedValue([{ clientId: 'c', mobile: '15554500075' }]);
            const created = await (service as any).createPromoteClientFromUser({ mobile: '15554500075', tgId: 't' }, 'test-client-1');
            expect(created).toBe(false);
            expect(await service.findOne('15554500075', false)).toBeNull();
        });

        it('addNewUserstoPromoteClients legacy wrapper defaults clientsNeeding to [] (1184)', async () => {
            // No clients needing → dynamic path enrolls nothing
            const res = await service.addNewUserstoPromoteClients([], []);
            expect(res).toBeUndefined();
        });

        it('dynamic loop breaks when assignment queue is exhausted (1278)', async () => {
            // totalNeeded 2 but capacity caps assignmentQueue to 1 via projected counts
            usersService.executeQuery.mockResolvedValue([
                { mobile: '15554500080', tgId: 'a' },
                { mobile: '15554500081', tgId: 'b' },
            ]);
            usersService.search.mockResolvedValue([{ mobile: '15554500080', tgId: 'a', session: 'sess' }]);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ hasPassword: jest.fn(async () => false), client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['a'], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            // projected count already at cap-1 so only one slot enqueues despite totalNeeded 2
            const projected = new Map([['test-client-1', 29]]);
            const res = await service.addNewUserstoPromoteClientsDynamic([], [], [{
                clientId: 'test-client-1', totalNeeded: 2, windowNeeds: [], totalActive: 0, totalNeededForCount: 2, calculationReason: 'n', priority: 0,
            }], projected);
            expect(res.createdCount).toBe(1);
        });

        it('addNewUserstoPromoteClientsDynamic skips documents missing mobile/tgId (1268)', async () => {
            usersService.executeQuery.mockResolvedValue([{ tgId: 'no-mobile' }, { mobile: '15554500050', tgId: 'ok' }]);
            usersService.search.mockResolvedValue([{ mobile: '15554500050', tgId: 'ok', session: 'sess' }]);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ hasPassword: jest.fn(async () => false), client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['a'], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            const res = await service.addNewUserstoPromoteClientsDynamic([], [], [{
                clientId: 'test-client-1', totalNeeded: 1, windowNeeds: [], totalActive: 0, totalNeededForCount: 1, calculationReason: 'n', priority: 0,
            }], new Map());
            expect(res.createdCount).toBe(1);
        });
    });

    // ─── refillJoinQueue extra branches (514, 537, 546, 583) ─────────────────
    describe('refillJoinQueue() branches', () => {
        it('returns 0 when a join is already processing (514)', async () => {
            (service as any).isJoinChannelProcessing = true;
            expect(await service.refillJoinQueue('test-client-1')).toBe(0);
            (service as any).isJoinChannelProcessing = false;
        });

        it('skips a mobile that is daily-capped (537)', async () => {
            await service.create(makePromoteClientData({ mobile: '15554000001', channels: 10, status: 'active', clientId: 'test-client-1' }));
            // Push the mobile over the daily cap (set date so the counter isn't reset on entry)
            (service as any).resetDailyJoinCountersIfNeeded();
            (service as any).dailyJoinCounts.set('15554000001', service.config.maxChannelJoinsPerDay);
            const getClientSpy = jest.spyOn(connectionManager, 'getClient');
            const added = await service.refillJoinQueue('test-client-1');
            expect(added).toBe(0);
            expect(getClientSpy).not.toHaveBeenCalled();
            (service as any).dailyJoinCounts.clear();
        });

        it('continues when no joinable channels are returned (546)', async () => {
            await service.create(makePromoteClientData({ mobile: '15554000002', channels: 10, status: 'active', clientId: 'test-client-1' }));
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({ ids: ['x'], canSendFalseCount: 0, canSendFalseChats: [] } as any);
            activeChannelsService.getActiveChannels.mockResolvedValue([]); // nothing joinable
            const added = await service.refillJoinQueue('test-client-1');
            expect(added).toBe(0);
        });

        it('uses broader channels pool once past 220 channels (583)', async () => {
            await service.create(makePromoteClientData({ mobile: '15554000003', channels: 230, status: 'active', clientId: 'test-client-1' }));
            await PromoteClientModel.collection.updateMany({ mobile: { $in: ['15554000003'] } }, { $set: { warmupPhase: WarmupPhase.GROWING } }); // only growing+ joins (2026-11-21)
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            // channelInfo reports 230 ids so fetchJoinCandidates takes the channelsService branch
            jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({
                ids: Array.from({ length: 230 }, (_, i) => `c${i}`), canSendFalseCount: 0, canSendFalseChats: [],
            } as any);
            channelsService.getActiveChannels.mockResolvedValue([{ channelId: 'b1', username: 'b1', canSendMsgs: true }]);
            const added = await service.refillJoinQueue('test-client-1');
            expect(channelsService.getActiveChannels).toHaveBeenCalled();
            expect(added).toBe(1);
        });
    });

    it('joinchannelForPromoteClients uses broader channels pool when at/over 220 (822)', async () => {
        await service.create(makePromoteClientData({ mobile: '15554600001', channels: 230, status: 'active', clientId: 'test-client-1' }));
        await PromoteClientModel.collection.updateMany({ mobile: { $in: ['15554600001'] } }, { $set: { warmupPhase: WarmupPhase.GROWING } }); // only growing+ joins (2026-11-21)
        jest.spyOn(service as any, 'createTimeout').mockImplementation(() => 1 as any);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue({
            ids: Array.from({ length: 230 }, (_, i) => `c${i}`), canSendFalseCount: 0, canSendFalseChats: [],
        } as any);
        channelsService.getActiveChannels.mockResolvedValue([{ channelId: 'b1', username: 'b1', canSendMsgs: true }]);
        const result = await service.joinchannelForPromoteClients(true);
        expect(channelsService.getActiveChannels).toHaveBeenCalled();
        expect(result).toContain('Initiated Joining channels for 1');
    });

    // ─── updateNameAndBio applies name + bio writes (269-270, 280, 285-286) ──
    it('updateNameAndBio writes name and bio when TG profile mismatches', async () => {
        await service.create(makePromoteClientData({ mobile: '15554100001', clientId: 'cid-write' }));
        const doc = await service.findOne('15554100001');
        jest.spyOn(organicModule, 'performOrganicActivity').mockResolvedValue(undefined as any);
        // current TG firstName "Old", lastName "Wrong", bio "old bio" — all mismatch the assignment
        const invoke = jest.fn()
            .mockResolvedValueOnce({ users: [{ lastName: 'Wrong' }], fullUser: { about: 'old bio' } })
            .mockResolvedValue(undefined);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue({
            getMe: jest.fn(async () => ({ firstName: 'Old', username: 'u' })),
            client: { invoke },
        } as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const client = { clientId: 'cid-write', firstNames: ['Cleo'], promoteLastNames: ['Vale'], bios: ['promo bio'], profilePics: [], dbcoll: 'db' };
        const count = await service.updateNameAndBio(doc as any, client as any, 0);
        expect(count).toBeGreaterThanOrEqual(2); // name update + bio update
        const after = await service.findOne('15554100001');
        expect(after!.nameBioUpdatedAt).toBeInstanceOf(Date);
    });

    // ─── _checkPromoteClientsInternal pipeline branches (918,933,935,936,939, etc.) ─
    describe('checkPromoteClients() pipeline filtering', () => {
        it('skips inUse, cross-client-missing, cooldown and runs an enrolled account through processClient', async () => {
            clientService.findAll.mockResolvedValue([{ clientId: 'test-client-1', mobile: '15559990000', firstNames: [], promoteLastNames: [], bios: [], profilePics: [] }]);
            // inUse account — skipped (936)
            await service.create(makePromoteClientData({ mobile: '15554200001', status: 'active', clientId: 'test-client-1', inUse: true, warmupPhase: 'enrolled' }));
            // account assigned to an unknown clientId — clientMap.get miss (935)
            await service.create(makePromoteClientData({ mobile: '15554200002', status: 'active', clientId: 'ghost-client', warmupPhase: 'enrolled' }));
            // account on cooldown — recent lastUpdateAttempt (939)
            await service.create(makePromoteClientData({ mobile: '15554200003', status: 'active', clientId: 'test-client-1', warmupPhase: 'enrolled', lastUpdateAttempt: new Date() }));
            // a clean enrolled account that should reach processClient
            await service.create(makePromoteClientData({ mobile: '15554200004', status: 'active', clientId: 'test-client-1', warmupPhase: 'enrolled' }));
            const processSpy = jest.spyOn(service as any, 'processClient').mockResolvedValue({ updateCount: 1, updateSummary: 'did-it' });
            jest.spyOn(service as any, 'calculateAvailabilityBasedNeedsForCurrentState').mockResolvedValue({
                totalNeeded: 0, windowNeeds: [], totalActive: 0, totalNeededForCount: 0, calculationReason: 'ok', priority: 0,
            });
            await service.checkPromoteClients();
            const processedMobiles = processSpy.mock.calls.map((c) => (c[0] as any).mobile);
            expect(processedMobiles).toContain('15554200004');
            expect(processedMobiles).not.toContain('15554200001');
            expect(processedMobiles).not.toContain('15554200002');
            expect(processedMobiles).not.toContain('15554200003');
        });

        it('fair aging processes a stale settling account before fresh maturing accounts under the cap', async () => {
            clientService.findAll.mockResolvedValue([{ clientId: 'test-client-1', mobile: '15559990000', firstNames: [], promoteLastNames: [], bios: [], profilePics: [] }]);
            const now = Date.now();
            const old = new Date(now - 45 * 24 * 60 * 60 * 1000);
            const staleAttempt = new Date(now - 31 * 24 * 60 * 60 * 1000);
            const freshAttempt = new Date(now - 48 * 60 * 60 * 1000);

            await service.create(makePromoteClientData({
                mobile: '15554201000', status: 'active', clientId: 'test-client-1',
                warmupPhase: WarmupPhase.SETTLING, enrolledAt: old, lastUpdateAttempt: staleAttempt,
                inUse: false, lastUsed: null,
            }));
            for (let i = 0; i < 9; i++) {
                await service.create(makePromoteClientData({
                    mobile: `15554202${String(i).padStart(3, '0')}`, status: 'active', clientId: 'test-client-1',
                    warmupPhase: WarmupPhase.MATURING, enrolledAt: old, lastUpdateAttempt: freshAttempt,
                    channels: 230, inUse: false, lastUsed: null,
                    privacyUpdatedAt: old, twoFASetAt: old, otherAuthsRemovedAt: old,
                    profilePicsDeletedAt: old, nameBioUpdatedAt: old, usernameUpdatedAt: old,
                    profilePicsUpdatedAt: null,
                }));
            }

            jest.spyOn(service as any, 'calculateAvailabilityBasedNeedsForCurrentState').mockResolvedValue({
                totalNeeded: 0, windowNeeds: [], totalActive: 0, totalNeededForCount: 0, calculationReason: 'ok', priority: 0,
            });
            // create() stamps a fresh enrolment; restore the intended lifecycle (review 2026-11-22: a
            // fresh 'wait' is DB-only and bypasses the cap, so the cap must be tested on slot steps).
            await PromoteClientModel.collection.updateMany({ mobile: /^1555420[12]/ }, { $set: { enrolledAt: old, warmupJitter: 0 } });
            await PromoteClientModel.collection.updateOne({ mobile: '15554201000' }, { $set: { warmupPhase: WarmupPhase.SETTLING, lastUpdateAttempt: staleAttempt } });
            await PromoteClientModel.collection.updateMany({ mobile: /^15554202/ }, { $set: { warmupPhase: WarmupPhase.MATURING, channels: 230, lastUpdateAttempt: freshAttempt, privacyUpdatedAt: old, twoFASetAt: old, otherAuthsRemovedAt: old, profilePicsDeletedAt: old, nameBioUpdatedAt: old, usernameUpdatedAt: old, profilePicsUpdatedAt: null } });
            // 10 due slot steps, 4 runs left -> cap 8 (pinned: the cap depends on the IST time of day).
            jest.spyOn(service as any, 'getWarmupRunsLeftToday').mockReturnValue(4);
            const processed: string[] = [];
            const plannedActions: string[] = [];
            jest.spyOn(service as any, 'processClient').mockImplementation(async (doc: any, _client: any, warmupAction: any) => {
                processed.push(doc.mobile);
                plannedActions.push(warmupAction?.action);
                return { updateCount: 1, updateSummary: 'set_privacy' };
            });

            await service.checkPromoteClients();

            expect(processed).toHaveLength(8);
            expect(processed[0]).toBe('15554201000');
            expect(plannedActions).toHaveLength(8);
            expect(plannedActions).not.toContain(undefined);
        });

        it('stops processing once MAX_UPDATES_PER_CYCLE is reached (987)', async () => {
            clientService.findAll.mockResolvedValue([{ clientId: 'test-client-1', mobile: '15559990000', firstNames: [], promoteLastNames: [], bios: [], profilePics: [] }]);
            for (let i = 0; i < 3; i++) {
                await service.create(makePromoteClientData({ mobile: `1555421${String(i).padStart(4, '0')}`, status: 'active', clientId: 'test-client-1', warmupPhase: 'enrolled' }));
            }
            // Enrolled 10 days ago: set_privacy is due (a slot step). A fresh account's 'wait' is
            // DB-only and bypasses the cap since review 2026-11-22.
            await PromoteClientModel.collection.updateMany({ mobile: /^1555421/ }, { $set: { enrolledAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000), warmupJitter: 0 } });
            // The effective per-run cap is self-healing (getEffectiveUpdatesCap clamps to
            // [MIN,MAX]). To force a cap of exactly 1 for this test, pin BOTH bounds to 1.
            (service as any).MAX_UPDATES_PER_CYCLE = 1;
            (service as any).MIN_UPDATES_PER_CYCLE = 1;
            const processSpy = jest.spyOn(service as any, 'processClient').mockResolvedValue({ updateCount: 5, updateSummary: 's' });
            jest.spyOn(service as any, 'calculateAvailabilityBasedNeedsForCurrentState').mockResolvedValue({
                totalNeeded: 0, windowNeeds: [], totalActive: 0, totalNeededForCount: 0, calculationReason: 'ok', priority: 0,
            });
            await service.checkPromoteClients();
            expect(processSpy).toHaveBeenCalledTimes(1);
            (service as any).MAX_UPDATES_PER_CYCLE = 20;
            (service as any).MIN_UPDATES_PER_CYCLE = 8;
        });
    });

    // ─── checkPromoteClients deeper branches (947-948, 990-992, 1021-1026, 1058-1060) ─
    describe('checkPromoteClients() deeper branches', () => {
        it('leaves a used SESSION_ROTATED account untouched during normal maintenance', async () => {
            const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
            await service.create(makePromoteClientData({
                mobile: '15553900001', status: 'active', clientId: 'test-client-1', inUse: false,
                warmupPhase: 'session_rotated', lastUsed: past, enrolledAt: past,
            }));
            await PromoteClientModel.collection.updateOne(
                { mobile: '15553900001' },
                { $set: { warmupPhase: WarmupPhase.SESSION_ROTATED, lastUsed: past, enrolledAt: past } },
            );
            const processSpy = jest.spyOn(service as any, 'processClient');
            usersService.search.mockResolvedValue([]);
            await service.checkPromoteClients();
            expect(processSpy).not.toHaveBeenCalled();
            expect((await service.findOne('15553900001'))!.warmupPhase).toBe(WarmupPhase.SESSION_ROTATED);
        });

        it('health-checks a SESSION_ROTATED account in normal maintenance and skips it on a failed check (Q2, 2026-10-27)', async () => {
            await service.create(makePromoteClientData({
                mobile: '15553900002', status: 'active', clientId: 'test-client-1', inUse: false,
                warmupPhase: 'session_rotated', lastUsed: null, lastChecked: new Date('2020-01-01'),
            }));
            await PromoteClientModel.collection.updateOne(
                { mobile: '15553900002' },
                { $set: { warmupPhase: WarmupPhase.SESSION_ROTATED } },
            );
            const healthSpy = jest.spyOn(service as any, 'performHealthCheck').mockResolvedValue({ passed: false, performed: true });
            const processSpy = jest.spyOn(service as any, 'processClient');
            usersService.search.mockResolvedValue([]);
            await service.checkPromoteClients();
            expect(healthSpy).toHaveBeenCalledWith('15553900002', expect.any(Number), expect.any(Number));
            expect(processSpy).not.toHaveBeenCalled();
        });

        it('skips dynamic enrollment when healthy pool already at cap (1021-1026)', async () => {
            clientService.findAll.mockResolvedValue([{ clientId: 'cap-client', mobile: '15559997777' }]);
            // 30 healthy READY promote clients for cap-client → remainingCapacity 0
            for (let i = 0; i < 30; i++) {
                await service.create(makePromoteClientData({
                    mobile: `1555391${String(i).padStart(4, '0')}`, status: 'active',
                    clientId: 'cap-client', warmupPhase: 'ready', inUse: true, channels: 230,
                }));
            }
            await PromoteClientModel.collection.updateMany(
                { clientId: 'cap-client' },
                { $set: { warmupPhase: WarmupPhase.READY } },
            );
            jest.spyOn(service as any, 'calculateAvailabilityBasedNeedsForCurrentState').mockResolvedValue({
                totalNeeded: 5, windowNeeds: [], totalActive: 0, totalNeededForCount: 5, calculationReason: 'need', priority: 0,
            });
            const dynSpy = jest.spyOn(service as any, 'addNewUserstoPromoteClientsDynamic');
            const debugSpy = jest.spyOn((service as any).logger, 'debug');
            await service.checkPromoteClients();
            expect(dynSpy).not.toHaveBeenCalled();
            expect(debugSpy.mock.calls.some((c) => String(c[0]).includes('healthy pool already at cap'))).toBe(true);
        });

        it('processes a phase-less account with no prior update attempt (941,952,988,998)', async () => {
            clientService.findAll.mockResolvedValue([{ clientId: 'test-client-1', mobile: '15559990000', firstNames: [], promoteLastNames: [], bios: [], profilePics: [] }]);
            await service.create(makePromoteClientData({ mobile: '15553900050', status: 'active', clientId: 'test-client-1', inUse: false }));
            // Remove warmupPhase + lastUpdateAttempt so the `|| ENROLLED` and `>0 ? : 10000` defaults fire
            await PromoteClientModel.updateOne({ mobile: '15553900050' }, { $unset: { warmupPhase: '', lastUpdateAttempt: '' } });
            // processClient returns updateCount>0 but no updateSummary → `|| 'updated'` branch
            jest.spyOn(service as any, 'processClient').mockResolvedValue({ updateCount: 1 });
            jest.spyOn(service as any, 'calculateAvailabilityBasedNeedsForCurrentState').mockResolvedValue({
                totalNeeded: 0, windowNeeds: [], totalActive: 0, totalNeededForCount: 0, calculationReason: 'ok', priority: 0,
            });
            await service.checkPromoteClients();
            const summary = botsService.sendMessageByCategory.mock.calls.map((c) => c[1]).find((m: any) => m?.title === 'Promote check');
            expect(summary.tables.find((t: any) => String(t.title).startsWith('Updated')).rows).toEqual([['test-client-1', '15553900050', 'updated', 1]]);
        });

        it('skips an unhealthy assigned account in the cap tally (919) and caps need message (1035)', async () => {
            clientService.findAll.mockResolvedValue([{ clientId: 'cap2-client', mobile: '15559995555' }]);
            // 29 healthy ready accounts + a couple of unhealthy (stuck) ones that the cap tally must skip
            for (let i = 0; i < 29; i++) {
                await service.create(makePromoteClientData({ mobile: `1555395${String(i).padStart(4, '0')}`, status: 'active', clientId: 'cap2-client', warmupPhase: 'ready', inUse: true, channels: 230 }));
            }
            await PromoteClientModel.collection.updateMany(
                { clientId: 'cap2-client' },
                { $set: { warmupPhase: WarmupPhase.READY } },
            );
            // unhealthy account: exceeded the failed-attempt cap → not healthy for cap (919 true path).
            // (Age no longer disqualifies — only failures do — so we use failedUpdateAttempts here.)
            await service.create(makePromoteClientData({
                mobile: '15553959999', status: 'active', clientId: 'cap2-client', inUse: true,
                warmupPhase: 'growing',
            }));
            await PromoteClientModel.collection.updateOne(
                { mobile: '15553959999' },
                { $set: {
                    warmupPhase: WarmupPhase.GROWING,
                    failedUpdateAttempts: 5, // >= MAX_FAILED_ATTEMPTS → excluded from healthy tally
                } },
            );
            // need 5, remaining capacity = 30-29 = 1 → cappedNeeded(1) < totalNeeded(5) → capping reason (1035)
            jest.spyOn(service as any, 'calculateAvailabilityBasedNeedsForCurrentState').mockResolvedValue({
                totalNeeded: 5, windowNeeds: [], totalActive: 0, totalNeededForCount: 5, calculationReason: 'need', priority: 0,
            });
            const dynSpy = jest.spyOn(service as any, 'addNewUserstoPromoteClientsDynamic').mockResolvedValue({ createdCount: 0, attemptedCount: 0, createdEntries: [] });
            await service.checkPromoteClients();
            expect(dynSpy).toHaveBeenCalled();
            const need = dynSpy.mock.calls[0][2][0];
            expect(need.totalNeeded).toBe(1);
            expect(need.calculationReason).toContain('capped to remaining healthy capacity');
        });

        it('reports dynamic enrollment failure without crashing (1058-1060)', async () => {
            clientService.findAll.mockResolvedValue([{ clientId: 'need-client', mobile: '15559996666' }]);
            jest.spyOn(service as any, 'calculateAvailabilityBasedNeedsForCurrentState').mockResolvedValue({
                totalNeeded: 3, windowNeeds: [], totalActive: 0, totalNeededForCount: 3, calculationReason: 'need', priority: 0,
            });
            jest.spyOn(service as any, 'addNewUserstoPromoteClientsDynamic').mockRejectedValue(new Error('enroll boom'));
            const errSpy = jest.spyOn((service as any).logger, 'error');
            await service.checkPromoteClients();
            expect(errSpy.mock.calls.some((c) => String(c[0]).includes('Dynamic promote enrollment failed'))).toBe(true);
            expect((service as any).checkingPromoteClientsSince).toBe(0);
        });
    });
});
