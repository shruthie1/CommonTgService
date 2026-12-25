/**
 * users.session index: non-unique hashed `session_hashed` replaces the unique `session_1` (Mongo size, 2026-12-25).
 * Real MongoDB (memory-server on 127.0.0.1, random port), never the local mongod.
 * Rollout: docs/2026-12-25-users-session-hashed-index-rollout.md.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Model } from 'mongoose';
import { UserDocument, UserSchema } from '../schemas/user.schema';
import { UsersService } from '../users.service';
import {
    MongoTestContext,
    createUserModel,
    makeUserData,
    mockBotsService,
    mockTelegramService,
    resetCounter,
    startMongo,
    stopMongo,
} from '../../__tests__/api-test-helpers';

jest.mock('telegram/Helpers', () => ({
    ...jest.requireActual('telegram/Helpers'),
    sleep: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../Telegram/utils/connection-manager', () => ({
    connectionManager: {
        hasClient: jest.fn(() => false),
        getClient: jest.fn().mockRejectedValue(new Error('mocked: no TG connection')),
        unregisterClient: jest.fn().mockResolvedValue(undefined),
    },
}));

describe('users.session schema index', () => {
    it('declares { session: "hashed" } and no unique or ascending session index', () => {
        const sessionIndexes = UserSchema.indexes().filter(([keys]) => 'session' in keys);
        expect(sessionIndexes).toHaveLength(1);
        const [keys, options] = sessionIndexes[0];
        expect(keys).toEqual({ session: 'hashed' });
        expect(options?.unique).toBeFalsy();
        const pathOptions = (UserSchema.path('session') as unknown as { options: Record<string, unknown> }).options;
        expect(pathOptions.required).toBe(true);
        expect(pathOptions.unique).toBeUndefined();
        expect(pathOptions.index).toBeUndefined();
    });
});

describe('users.session hashed index (memory Mongo)', () => {
    let ctx: MongoTestContext;
    let userModel: Model<UserDocument>;
    let service: UsersService;
    let botsService: ReturnType<typeof mockBotsService>;

    const indexNames = async (): Promise<string[]> =>
        (await userModel.collection.indexes()).map((i) => String(i.name)).sort();

    beforeAll(async () => {
        ctx = await startMongo('users-session-hashed');
    });

    afterAll(async () => {
        await stopMongo(ctx);
    });

    beforeEach(async () => {
        await ctx.connection.dropDatabase();
        resetCounter();
        botsService = mockBotsService();
    });

    function buildService(): UsersService {
        return new UsersService(
            userModel,
            { ...mockTelegramService(), getOwnAccountMobiles: jest.fn().mockResolvedValue([]) } as any,
            { updateClientSession: jest.fn() } as any,
            botsService as any,
            { markAsInactive: jest.fn().mockResolvedValue(null) } as any,
            { markAsInactive: jest.fn().mockResolvedValue(null) } as any,
        );
    }

    it('autoIndex builds session_hashed next to a live session_1, and never recreates session_1 once dropped', async () => {
        // Live state before the rollout: the old unique index exists and holds data.
        await ctx.connection.collection('users').createIndex({ session: 1 }, { unique: true, name: 'session_1' });
        await ctx.connection.collection('users').insertOne({ mobile: '919000000001', session: 'live-a', tgId: 'tg-a' });

        userModel = createUserModel(ctx.connection);
        await userModel.init();
        await userModel.ensureIndexes(); // what autoIndex runs on every CMS start
        const both = await userModel.collection.indexes();
        expect(both.map((i) => i.name)).toEqual(expect.arrayContaining(['session_1', 'session_hashed']));
        expect(both.find((i) => i.name === 'session_hashed')?.key).toEqual({ session: 'hashed' });
        expect(both.find((i) => i.name === 'session_hashed')?.unique).toBeUndefined();

        await userModel.collection.dropIndex('session_1');
        await userModel.ensureIndexes(); // the next CMS start on the new build
        const names = await indexNames();
        expect(names).toContain('session_hashed');
        expect(names).not.toContain('session_1');
    });

    it('equality and $in on session are served by session_hashed', async () => {
        userModel = createUserModel(ctx.connection);
        await userModel.init();
        await userModel.insertMany(
            Array.from({ length: 50 }, (_, i) => ({ mobile: `91900000${String(1000 + i)}`, session: `s-${i}`, tgId: `t-${i}` })),
        );
        const winning = (plan: any): string => JSON.stringify(plan.queryPlanner.winningPlan);
        const eq: any = await userModel.find({ session: 's-7' }).explain('queryPlanner');
        expect(winning(eq)).toContain('session_hashed');
        const inList: any = await userModel.collection.find({ session: { $in: ['s-7', 's-8 '] } }).explain('queryPlanner');
        expect(winning(inList)).toContain('session_hashed');
    });

    it('create: a second doc with the same session is still rejected and not inserted', async () => {
        userModel = createUserModel(ctx.connection);
        await userModel.init();
        service = buildService();
        const first = makeUserData();
        await service.create(first);
        await expect(service.create({ ...makeUserData(), session: first.session })).rejects.toThrow(/duplicate key/);
        expect(await userModel.countDocuments({ session: first.session })).toBe(1);
    });

    it('backfillFromPool: a doc already holding the session is returned, nothing inserted', async () => {
        userModel = createUserModel(ctx.connection);
        await userModel.init();
        service = buildService();
        await userModel.create({ mobile: '919000000002', session: 'held', tgId: 'tg-other' });
        const out = await service.backfillFromPool({ mobile: '919000000003', tgId: 'tg-new', session: 'held' });
        expect(out?.tgId).toBe('tg-other');
        expect(await userModel.countDocuments({ session: 'held' })).toBe(1);
    });

    it('update (PATCH /user/:tgId): a session held by ANOTHER doc is refused with 409, nothing written', async () => {
        userModel = createUserModel(ctx.connection);
        await userModel.init();
        service = buildService();
        await userModel.create({ mobile: '919000000005', session: 'other-held', tgId: 'tg-other' });
        await userModel.create({ mobile: '919000000006', session: 'mine', tgId: 'tg-me' });
        await expect(service.update('tg-me', { session: 'other-held' } as any)).rejects.toBeInstanceOf(ConflictException);
        expect(await userModel.countDocuments({ session: 'other-held' })).toBe(1);
        expect((await userModel.findOne({ tgId: 'tg-me' }).lean())?.session).toBe('mine');
    });

    it('update: setting the doc its own current session still works; a free session is written', async () => {
        userModel = createUserModel(ctx.connection);
        await userModel.init();
        service = buildService();
        await userModel.create({ mobile: '919000000007', session: 'own', tgId: 'tg-own' });
        await expect(service.update('tg-own', { session: 'own', firstName: 'A' } as any)).resolves.toMatchObject({ session: 'own', firstName: 'A' });
        await expect(service.update('tg-own', { session: 'free' } as any)).resolves.toMatchObject({ session: 'free' });
        await expect(service.update('tg-none', { session: 'x' } as any)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('replaceSessionOfRow and updateByFilter: no-match outcomes unchanged', async () => {
        userModel = createUserModel(ctx.connection);
        await userModel.init();
        service = buildService();
        await expect(service.replaceSessionOfRow('919000000004', 'missing', 'fresh', 'tg-x')).resolves.toBe(false);
        await expect(service.updateByFilter({ session: 'missing' } as any, { sessionConfirmed: true } as any))
            .rejects.toBeInstanceOf(NotFoundException);
    });
});

describe('update session lookup failure', () => {
    it('a failing lookup rejects and never writes', async () => {
        const findOneAndUpdate = jest.fn(() => ({ exec: jest.fn().mockResolvedValue({ tgId: 'tg-1' }) }));
        const failing = () => ({ exec: jest.fn().mockRejectedValue(new Error('lookup down')) });
        const chain = { sort: () => chain, select: () => chain, lean: () => chain, exec: jest.fn().mockRejectedValue(new Error('lookup down')) };
        const model: any = { findOneAndUpdate, exists: jest.fn(failing), findOne: jest.fn(() => chain) };
        const service = new UsersService(model, {} as any, {} as any, {} as any, {} as any, {} as any);
        await expect(service.update('tg-1', { session: 'new' } as any)).rejects.toThrow('lookup down');
        expect(findOneAndUpdate).not.toHaveBeenCalled();
    });
});
