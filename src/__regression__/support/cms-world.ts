/**
 * A CMS "world" for regression specs (design 9.2): real UsersService, BufferClientService and PromoteClientService on a
 * real in-memory Mongo replica set, the real connectionManager singleton, and the fake Telegram server at the edge.
 * Nothing on the decision path is stubbed: verdict, held, acquire and the lease filters are production code.
 * Collaborators that the tested paths never call are null; a call on one fails the test loudly.
 *
 * The spec must swap GramJS before importing anything (jest.mock is hoisted):
 *   jest.mock('telegram', () => ({ ...jest.requireActual('telegram'),
 *       TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient }));
 */
import type { Db } from 'mongodb';
import { startMongo, stopMongo, createBufferClientModel, createPromoteClientModel, createUserModel, MongoTestContext } from '../../components/__tests__/api-test-helpers';
import { UsersService } from '../../components/users/users.service';
import { BufferClientService } from '../../components/buffer-clients/buffer-client.service';
import { PromoteClientService } from '../../components/promote-clients/promote-client.service';
import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { FakeTelegramServer, useFakeTelegram } from './fake-telegram';
import { installMemoryRedis } from './memory-redis';

export interface CmsWorld {
    ctx: MongoTestContext;
    db: Db;
    server: FakeTelegramServer;
    users: UsersService;
    buffer: BufferClientService;
    promote: PromoteClientService;
    userModel: ReturnType<typeof createUserModel>;
    bufferModel: ReturnType<typeof createBufferClientModel>;
    promoteModel: ReturnType<typeof createPromoteClientModel>;
}

export async function startCmsWorld(name: string): Promise<CmsWorld> {
    installMemoryRedis();
    const ctx = await startMongo(name, true);
    const userModel = createUserModel(ctx.connection);
    const bufferModel = createBufferClientModel(ctx.connection);
    const promoteModel = createPromoteClientModel(ctx.connection);
    const N = null as any;
    const buffer = new BufferClientService(bufferModel as any, N, N, N, N, N, N, N, N);
    const promote = new PromoteClientService(promoteModel as any, N, N, N, N, N, N, N, N);
    const users = new UsersService(userModel as any, N, N, N, buffer, promote);
    (buffer as any).usersService = users;
    (promote as any).usersService = users;
    connectionManager.setUsersService(users);
    const server = new FakeTelegramServer();
    useFakeTelegram(server);
    return { ctx, db: ctx.connection.db as unknown as Db, server, users, buffer, promote, userModel, bufferModel, promoteModel };
}

export async function stopCmsWorld(w: CmsWorld | undefined): Promise<void> {
    useFakeTelegram(null);
    if (w) await stopMongo(w.ctx);
}

/** Drop every collection between tests so each case starts empty. */
export async function resetWorld(w: CmsWorld): Promise<void> {
    for (const c of await w.db.collections()) await c.deleteMany({});
    w.server.violations.length = 0;
    (w.server.log as unknown[]).length = 0;
    w.server.minted.length = 0;
}
