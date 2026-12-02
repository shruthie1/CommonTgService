/**
 * Buffer enrolment control — integration (real MongoDB memory server + real BufferClientService).
 *
 * Owner 2026-12-02: enrol only while fewer than 120 accounts warm fleet-wide; each client holds at
 * most 25 active non-harsh docs. Only Telegram-touching externals are stubbed (createBufferClientFromUser,
 * the users candidate query, sleep, bot notices).
 */
import { Connection, Model } from 'mongoose';
import { BufferClient, BufferClientSchema } from '../schemas/buffer-client.schema';
import { BufferClientService } from '../buffer-client.service';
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

const DAY = 24 * 60 * 60 * 1000;

describe('buffer enrolment follows demand (integration)', () => {
    let ctx: MongoTestContext;
    let connection: Connection;
    let BufferClientModel: Model<BufferClient>;
    let service: BufferClientService;
    let usersService: any;
    let clientService: any;
    let createSpy: jest.SpyInstance;

    beforeAll(async () => {
        jest.setTimeout(60_000);
        ctx = await startMongo('buffer-supply-integration');
        connection = ctx.connection;
        BufferClientModel = connection.model<BufferClient>('BufferClientSupply', BufferClientSchema);
        await BufferClientModel.init();
    });

    afterAll(async () => {
        await stopMongo(ctx);
    });

    beforeEach(() => {
        resetCounter();
        usersService = {
            search: jest.fn(async () => []),
            update: jest.fn(async () => 1),
            // 30 eligible candidate users.
            executeQuery: jest.fn(async () => Array.from({ length: 30 }, (_, i) => ({ mobile: `9188800${String(i).padStart(5, '0')}`, tgId: `tg-cand-${i}` }))),
            expireAccount: jest.fn(async () => undefined),
        };
        clientService = {
            findAll: jest.fn(async () => [
                { clientId: 'harsh-client', mobile: '15550000001' },
                { clientId: 'stocked-client', mobile: '15550000002' },
            ]),
            getActiveClientAssignment: jest.fn(async () => null),
        };
        const promoteClientService = {
            findAll: jest.fn(async () => []),
            existsByMobile: jest.fn(async () => false),
        };
        service = new BufferClientService(
            BufferClientModel as any,
            { hasActiveClientSetup: jest.fn(() => false) } as any,
            usersService,
            mockActiveChannelsService() as any,
            clientService,
            mockChannelsService() as any,
            promoteClientService as any,
            mockSessionService() as any,
            mockBotsService() as any,
        );
        createSpy = jest.spyOn(service as any, 'createBufferClientFromUser').mockResolvedValue(true);
    });

    afterEach(async () => {
        await BufferClientModel.deleteMany({});
        jest.restoreAllMocks();
    });

    /** Graduated (READY), above the 200-channel floor, due — only the SpamBot state differs. */
    async function seedGraduated(clientId: string, count: number, spam: Record<string, unknown>, prefix: string) {
        const docs = Array.from({ length: count }, (_, i) => makeBufferClientData({
            mobile: `${prefix}${String(i).padStart(4, '0')}`,
            clientId,
            status: 'active',
            warmupPhase: 'ready',
            channels: 250,
            inUse: false,
            availableDate: '2026-01-01',
            enrolledAt: new Date(Date.now() - 60 * DAY), // schema default is now(): keep seeds out of the 7-day enrolment count
            ...spam,
        } as any));
        await BufferClientModel.insertMany(docs);
    }

    const enrolledFor = (clientId: string) => createSpy.mock.calls.filter((call) => call[1] === clientId).length;

    /** Warming accounts (settling) of a client outside the run's client list: they count toward the fleet gate. */
    async function seedWarming(clientId: string, count: number, prefix: string) {
        const docs = Array.from({ length: count }, (_, i) => makeBufferClientData({
            mobile: `${prefix}${String(i).padStart(4, '0')}`,
            clientId,
            status: 'active',
            warmupPhase: 'settling',
            channels: 0,
        } as any));
        await BufferClientModel.insertMany(docs);
    }

    const clients = [{ clientId: 'harsh-client' }, { clientId: 'stocked-client' }];

    it('harsh docs do not hold the cap; every other active doc does (free, limited, never checked, the main)', async () => {
        await seedGraduated('harsh-client', 20, { spamStatus: 'harsh', spamCheckedAt: new Date() }, '1555100');
        await seedGraduated('harsh-client', 3, { spamStatus: 'free', spamCheckedAt: new Date() }, '1555110');
        await seedGraduated('stocked-client', 10, { spamStatus: 'limited', limitedUntil: new Date(Date.now() + 90 * DAY), spamCheckedAt: new Date() }, '1555200');
        await seedGraduated('stocked-client', 10, {}, '1555210');
        await seedGraduated('stocked-client', 4, { spamStatus: 'free', spamCheckedAt: new Date(Date.now() - 60 * DAY) }, '1555220');
        await seedGraduated('stocked-client', 1, { inUse: true, spamStatus: 'free', spamCheckedAt: new Date() }, '1555230');

        const plan = await service.buildBufferSupplyPlan(clients);

        const by = Object.fromEntries(plan.entries.map((e) => [e.clientId, e]));
        expect(by['harsh-client']).toMatchObject({ held: 3, harsh: 20, cap: 25, need: 22 });
        expect(by['stocked-client']).toMatchObject({ held: 25, harsh: 0, cap: 25, need: 0, allocated: 0 });
    });

    it('inactive docs do not hold the cap', async () => {
        await seedGraduated('harsh-client', 25, { status: 'inactive', spamStatus: 'free', spamCheckedAt: new Date() }, '1555300');

        const plan = await service.buildBufferSupplyPlan(clients);

        expect(plan.entries.find((e) => e.clientId === 'harsh-client')).toMatchObject({ held: 0, need: 25 });
    });

    it('gate closed at 120 warming fleet-wide: no client gets a slot', async () => {
        await seedWarming('other-client', 120, '1555400');

        const plan = await service.buildBufferSupplyPlan(clients);

        expect(plan.fleet).toEqual({ warming: 120, gate: 120, budget: 0 });
        expect(plan.entries.every((e) => e.allocated === 0)).toBe(true);
        expect(plan.entries.every((e) => e.need === 25)).toBe(true);
    });

    it('gate open below 120: only the room left is shared by need', async () => {
        await seedWarming('other-client', 115, '1555500');
        await seedGraduated('stocked-client', 24, { spamStatus: 'free', spamCheckedAt: new Date() }, '1555510');

        const plan = await service.buildBufferSupplyPlan(clients);

        expect(plan.fleet).toEqual({ warming: 115, gate: 120, budget: 5 });
        const by = Object.fromEntries(plan.entries.map((e) => [e.clientId, e]));
        // harsh-client needs 25, stocked-client 1: the 5 slots follow need share.
        expect(by['harsh-client'].allocated + by['stocked-client'].allocated).toBe(5);
        expect(by['harsh-client'].allocated).toBe(5);
    });

    it('scheduled run enrols up to the per-run maximum while the gate is open, and stops at the cap', async () => {
        await seedGraduated('stocked-client', 25, { spamStatus: 'free', spamCheckedAt: new Date() }, '1555600');

        await service.checkBufferClients();

        expect(enrolledFor('harsh-client')).toBe(10);
        expect(enrolledFor('stocked-client')).toBe(0);
    });

    it('diagnoseEnrollmentDecision reports the gate and each client held/cap', async () => {
        await seedWarming('other-client', 130, '1555700');
        usersService.countDocuments = jest.fn(async () => 30);

        const report = await service.diagnoseEnrollmentDecision();

        expect(report.fleetBudget).toEqual({ warming: 130, gate: 120, budget: 0 });
        const decisions = report.perClientDecisions as Array<Record<string, unknown>>;
        expect(decisions.find((d) => d.clientId === 'harsh-client')).toMatchObject({
            heldCount: 0, healthyCap: 25, remainingCapacity: 25, wouldEnroll: 0,
            blockedReason: 'enrolment gate closed (130 warming, gate 120)',
        });
    });
});
