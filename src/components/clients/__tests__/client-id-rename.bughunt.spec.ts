// Mock true externals. Network notify + fetch are stubbed so no real HTTP happens.
jest.mock('../../../utils/fetchWithTimeout', () => ({
  fetchWithTimeout: jest.fn(async () => undefined),
}));
jest.mock('../../../utils/logbots', () => ({
  notifbot: () => 'https://api.telegram.org/botX/sendMessage?chat_id=1',
}));
jest.mock('../../../utils/bot-notice', () => ({ sendBotNotice: jest.fn().mockResolvedValue({ sent: true }) }));
// connectionManager touches GramJS / network — stub it.
jest.mock('../../Telegram/utils/connection-manager', () => ({
  connectionManager: {
    getClient: jest.fn(),
    unregisterClient: jest.fn(async () => undefined),
    shutdown: jest.fn(async () => undefined),
  },
}));

import mongoose, { Connection, Model } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClientService } from '../client.service';
import { Client, ClientSchema, ClientDocument } from '../schemas/client.schema';

function makeClientDoc(overrides: Partial<Client> = {}): any {
  return {
    channelLink: 'https://t.me/chan',
    dbcoll: 'coll1',
    link: 'https://example.com/x',
    name: 'Alice',
    mobile: `15550${Math.floor(Math.random() * 1_000_000).toString().padStart(6, '0')}`,
    password: 'Ajtdmwajt1@',
    repl: 'https://example.com/repl',
    promoteRepl: 'https://example.com/promote',
    session: `sess-${Math.random().toString(36).slice(2)}`,
    username: `user_${Math.random().toString(36).slice(2, 8)}`,
    clientId: `cid-${Math.random().toString(36).slice(2, 8)}`,
    deployKey: 'https://example.com/deploy',
    product: 'prod',
    ...overrides,
  };
}

describe('bughunt: PATCH /clients/:id renames clientId (update-client.dto.ts:4, client.service.ts:601-615)', () => {
  let mongod: MongoMemoryServer;
  let connection: Connection;
  let model: Model<ClientDocument>;
  let service: ClientService;
  let telegramService: any;
  let bufferClientService: any;
  let usersService: any;

  beforeAll(async () => {
    jest.setTimeout(60_000);
    mongod = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
    connection = await mongoose.createConnection(mongod.getUri(), { dbName: 'clientSvcBughunt' }).asPromise();
    model = connection.model<ClientDocument>('ClientSvcBughunt', ClientSchema);
    await model.init();
  });

  afterAll(async () => {
    if (connection) { await connection.dropDatabase(); await connection.close(); }
    if (mongod) await mongod.stop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await model.deleteMany({});
    telegramService = {
      getActiveClientSetup: jest.fn(),
      setActiveClientSetup: jest.fn(),
      clearActiveClientSetup: jest.fn(),
      hasActiveClientSetup: jest.fn(() => false),
    };
    bufferClientService = {
      executeQuery: jest.fn(async () => []),
      findOne: jest.fn(async () => null),
      update: jest.fn(async () => ({})),
      createOrUpdate: jest.fn(async () => ({})),
      setPrimaryInUse: jest.fn(async () => ({})),
      getOrEnsureDistinctUsersBackupSession: jest.fn(),
      model: { findOne: () => ({ lean: async () => null }), find: () => ({ lean: async () => [] }) },
    };
    usersService = {
      expireAccount: jest.fn(async () => undefined),
      search: jest.fn(async () => []),
    };
    service = new ClientService(model as any, telegramService, bufferClientService, usersService);
    // Mark initialized without starting timers/refresh loops.
    (service as any).isInitialized = true;
  });

  // ── update / session write integrity ─────────────────────────────────────

  test('PATCH with a new clientId must not rename the row (the running worker boots by the old id)', async () => {
    const doc = makeClientDoc({ clientId: 'alpha' });
    await model.create(doc);
    (service as any).clientsMap.set('alpha', doc);
    let rejected = false;
    try { await service.update('alpha', { clientId: 'beta' } as any); } catch { rejected = true; }
    const alpha = await model.findOne({ clientId: 'alpha' }).lean();
    const beta = await model.findOne({ clientId: 'beta' }).lean();
    const cached = (service as any).clientsMap.get('alpha');
    // Evidence line for the report.
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ rejected, alphaRow: !!alpha, betaRow: !!beta, cacheAlphaHoldsClientId: cached?.clientId }));
    expect(beta).toBeNull();
    expect(alpha).not.toBeNull();
    expect(cached?.clientId).toBe('alpha');
    // A rejected identity mutation must not poison a subsequent normal update.
    await service.update('alpha', { name: 'Updated display name' } as any);
    expect((await model.findOne({ clientId: 'alpha' }).lean())?.name).toBe('Updated display name');
    expect((service as any).clientsMap.get('alpha')?.clientId).toBe('alpha');
  });

  test.each([null, '', ' alpha '])('rejects identity mutation %s before any notification or database write', async (clientId) => {
    const doc = makeClientDoc({ clientId: 'alpha' });
    await model.create(doc);
    const notice = jest.spyOn(service as any, 'notifyClientUpdate');
    await expect(service.update('alpha', { clientId } as any)).rejects.toThrow('Cannot rename clientId');
    expect(notice).not.toHaveBeenCalled();
    expect(await model.countDocuments({ clientId: 'alpha' })).toBe(1);
  });

  test('an internal caller can pass the unchanged identity while updating another field', async () => {
    await model.create(makeClientDoc({ clientId: 'alpha' }));
    await service.update('alpha', { clientId: 'alpha', name: 'Updated display name' } as any);
    expect((await model.findOne({ clientId: 'alpha' }).lean())?.name).toBe('Updated display name');
  });
});
