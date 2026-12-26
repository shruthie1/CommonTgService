// Old-main self hide (docs/design/2026-12-25-old-main-self-hide.md): after the cutover commit and before deployKey,
// CMS asks the old main's tg-aut to hide itself. One call, never blocks the swap. CMS has no privacy step of its own.
jest.mock('../../../utils/fetchWithTimeout', () => ({
  fetchWithTimeout: jest.fn(async () => undefined),
}));
jest.mock('../../../utils/logbots', () => ({
  notifbot: () => 'https://api.telegram.org/botX/sendMessage?chat_id=1',
}));
jest.mock('../../Telegram/utils/connection-manager', () => ({
  connectionManager: {
    getClient: jest.fn(),
    unregisterClient: jest.fn(async () => undefined),
    shutdown: jest.fn(async () => undefined),
  },
}));

import mongoose, { Connection, Model } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ClientService } from '../client.service';
import { ClientSchema, ClientDocument } from '../schemas/client.schema';

const OLD = '15551119001';
const NEW = '15552229001';
const REPL = 'https://cid-hide.paidgirls.site';
const DEPLOY = 'https://example.com/deploy-hide';

describe('old-main self hide before deployKey', () => {
  let mongod: MongoMemoryServer;
  let connection: Connection;
  let model: Model<ClientDocument>;
  let service: ClientService;
  let telegramService: any;
  let fetchWithTimeout: jest.Mock;
  let calls: string[];
  let handleReplaced: jest.SpyInstance;
  let notify: jest.SpyInstance;

  beforeAll(async () => {
    jest.setTimeout(60_000);
    mongod = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
    connection = await mongoose.createConnection(mongod.getUri(), { dbName: 'selfHide' }).asPromise();
    model = connection.model<ClientDocument>('SelfHideTest', ClientSchema);
    await model.init();
  });

  afterAll(async () => {
    if (connection) { await connection.dropDatabase(); await connection.close(); }
    if (mongod) await mongod.stop();
  });

  async function runSwap(opts: { formalities: boolean; hide?: (url: string, o: any, retries?: number) => Promise<any> }) {
    const existing = {
      dbcoll: 'coll1', link: 'https://example.com/x', name: 'Alice', mobile: OLD, password: 'x', repl: REPL,
      promoteRepl: 'https://example.com/promote', session: 'OLD-SESSION', username: 'olduser', clientId: 'cid-hide',
      deployKey: DEPLOY, product: 'prod',
    };
    await model.create(existing);
    (service as any).clientsMap.set('cid-hide', existing);
    telegramService.getActiveClientSetup.mockReturnValue({
      archiveOld: true, clientId: 'cid-hide', existingMobile: OLD, formalities: opts.formalities, newMobile: NEW, reason: 'test', days: 0,
    });
    const { connectionManager } = require('../../Telegram/utils/connection-manager');
    connectionManager.getClient.mockResolvedValue({ getMe: async () => ({ username: 'newtg' }) });
    jest.spyOn(service as any, 'commitClientCutover').mockImplementation(async () => { calls.push('commit'); return {}; });
    jest.spyOn(service as any, 'prepareNewMainForLive').mockImplementation(async () => { calls.push('prepare'); });
    fetchWithTimeout.mockImplementation(async (url: string, o: any, retries?: number) => {
      if (url === DEPLOY) { calls.push('deploy'); return undefined; }
      if (url === `${REPL}/privacy/hide`) { calls.push('hide'); return opts.hide ? opts.hide(url, o, retries) : undefined; }
      return undefined;
    });
    await service.updateClientSession('NEW-SESSION', NEW);
  }

  /** handleReplacedClient(existing, oldMobile, returnOldToPool, days, reason, swap): the hide outcome rides in swap.hide. */
  const expectPoolReturnArgs = () => expect(handleReplaced.mock.calls[0].slice(1, 5)).toEqual([OLD, true, 0, 'test']);
  const hideArg = () => handleReplaced.mock.calls[0][5].hide;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    await model.deleteMany({});
    calls = [];
    telegramService = {
      getActiveClientSetup: jest.fn(), setActiveClientSetup: jest.fn(), clearActiveClientSetup: jest.fn(), hasActiveClientSetup: jest.fn(() => false),
    };
    const bufferClientService = { findOne: jest.fn(async () => null), update: jest.fn(async () => ({})), createOrUpdate: jest.fn(async () => ({})), setPrimaryInUse: jest.fn(async () => ({})) };
    const usersService = { expireAccount: jest.fn(async () => undefined), search: jest.fn(async () => []) };
    service = new ClientService(model as any, telegramService, bufferClientService as any, usersService as any);
    (service as any).isInitialized = true;
    fetchWithTimeout = require('../../../utils/fetchWithTimeout').fetchWithTimeout;
    handleReplaced = jest.spyOn(service as any, 'handleReplacedClient').mockResolvedValue(undefined);
    notify = jest.spyOn(service as any, 'notify').mockResolvedValue(undefined);
  });

  test('200 {hidden:true}: one POST (mobile in body, validateStatus, no retry) after the commit and before deployKey', async () => {
    let req: any;
    await runSwap({ formalities: true, hide: async (_u, o, retries) => { req = { o, retries }; return { status: 200, data: { hidden: true } }; } });
    expect(calls).toEqual(['commit', 'prepare', 'hide', 'deploy']);
    expect(req.o).toEqual(expect.objectContaining({ method: 'POST', data: { mobile: OLD }, timeout: 45_000, validateStatus: expect.any(Function) }));
    expect(req.o.validateStatus(502)).toBe(true);
    expect(req.retries).toBe(0);
    expect(fetchWithTimeout.mock.calls.filter(([u]) => String(u).includes('privacy/hide'))).toHaveLength(1);
    expect(fetchWithTimeout.mock.calls.every(([u]) => !String(u).includes(OLD))).toBe(true);
    expectPoolReturnArgs();
    expect(hideArg()).toEqual({ hidden: true });
  });

  test.each([
    ['404 (old build)', { status: 404, data: 'Cannot POST' }, 'status 404'],
    ['200 with an unrelated body (catch-all page / proxy)', { status: 200, data: '<!doctype html><title>ok</title>' }, 'status 200'],
    ['HTML 502 from nginx (process down)', { status: 502, data: '<html><title>502 Bad Gateway</title></html>' }, 'status 502'],
    ['JSON 502 {hidden:false} with Telegram\'s error', { status: 502, data: { hidden: false, reason: 'FROZEN_METHOD_INVALID' } }, 'FROZEN_METHOD_INVALID'],
    ['JSON 409 (process runs another mobile)', { status: 409, data: { hidden: false, reason: 'runs another mobile' } }, 'runs another mobile'],
    ['timeout (fetchWithTimeout returns undefined)', undefined, 'status none'],
  ])('%s: no CMS privacy step; deployKey runs; the outcome goes to the pool return; no extra notice', async (_label, answer, reason) => {
    await runSwap({ formalities: true, hide: async () => answer });
    expect(calls).toEqual(['commit', 'prepare', 'hide', 'deploy']);
    expectPoolReturnArgs();
    expect(hideArg()).toEqual({ hidden: false, reason });
    expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ severity: 'warning' }));
  });

  describe('hide state stored before deployKey (survives a CMS stop or a pool-return throw)', () => {
    const hideWrites = () => {
      const buffer = (service as any).bufferClientService;
      return buffer.update.mock.calls.filter(([, dto]: any[]) => 'privacyHide' in dto).map(([m, dto]: any[]) => [m, dto.privacyHide]);
    };
    const trackWrites = () => {
      const buffer = (service as any).bufferClientService;
      buffer.update.mockImplementation(async (_m: string, dto: any) => { if ('privacyHide' in dto) calls.push('store'); return {}; });
    };

    test('a passing failure: pending attempt 1 stored before deploy, Telegram waitSeconds honoured, kept when the pool return throws', async () => {
      trackWrites();
      handleReplaced.mockRejectedValue(new Error('pool return blew up'));
      const before = Date.now();
      await runSwap({ formalities: true, hide: async () => ({ status: 502, data: { hidden: false, reason: 'flood_wait', waitSeconds: 7200 } }) }).catch(() => undefined);
      expect(calls).toEqual(['commit', 'prepare', 'hide', 'store', 'deploy']);
      const [[mobile, state]] = hideWrites();
      expect(mobile).toBe(OLD);
      expect(state).toMatchObject({ state: 'pending', attempts: 1, lastError: 'flood_wait' });
      expect(state.nextAt.getTime()).toBeGreaterThanOrEqual(before + 7200_000);
      expect(state.nextAt.getTime()).toBeLessThan(Date.now() + 7200_000 + 1000);
      expect(hideArg()).toEqual({ hidden: false, reason: 'flood_wait', waitSeconds: 7200 });
    });

    test('old build (404): pending, retry in 1 h', async () => {
      trackWrites();
      const before = Date.now();
      await runSwap({ formalities: true, hide: async () => ({ status: 404, data: 'Cannot POST' }) });
      const [[, state]] = hideWrites();
      expect(state).toMatchObject({ state: 'pending', attempts: 1, lastError: 'status 404' });
      expect(state.nextAt.getTime() - before).toBeGreaterThanOrEqual(3600_000);
      expect(state.nextAt.getTime() - Date.now()).toBeLessThanOrEqual(3600_000);
    });

    test('hidden: old state cleared before deploy', async () => {
      trackWrites();
      await runSwap({ formalities: true, hide: async () => ({ status: 200, data: { hidden: true } }) });
      expect(calls).toEqual(['commit', 'prepare', 'hide', 'store', 'deploy']);
      expect(hideWrites()).toEqual([[OLD, null]]);
    });

    test('permanent Telegram error: nothing stored (the pool return retires it)', async () => {
      await runSwap({ formalities: true, hide: async () => ({ status: 502, data: { hidden: false, reason: 'USER_DEACTIVATED_BAN' } }) });
      expect(hideWrites()).toEqual([]);
    });

    test('formalities=false: nothing stored', async () => {
      await runSwap({ formalities: false });
      expect(hideWrites()).toEqual([]);
    });

    test('no buffer doc yet (NotFound): no warning, the pool return is told to store it (hideStored=false)', async () => {
      const { NotFoundException } = require('@nestjs/common');
      (service as any).bufferClientService.update.mockRejectedValue(new NotFoundException('BufferClient not found'));
      await runSwap({ formalities: true, hide: async () => undefined });
      expect(calls).toEqual(['commit', 'prepare', 'hide', 'deploy']);
      expect(handleReplaced.mock.calls[0][5].hideStored).toBe(false);
      expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Old main not hidden' }));
    });

    test('the state write fails: one warning, deploy still runs', async () => {
      (service as any).bufferClientService.update.mockRejectedValue(new Error('mongo down'));
      await runSwap({ formalities: true, hide: async () => undefined });
      expect(calls).toEqual(['commit', 'prepare', 'hide', 'deploy']);
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'warning', title: 'Old main not hidden' }));
    });
  });

  test('formalities=false: no hide call, deployKey and pool return run', async () => {
    await runSwap({ formalities: false });
    expect(calls).toEqual(['commit', 'prepare', 'deploy']);
    expectPoolReturnArgs();
    expect(hideArg()).toBeNull();
  });
});

describe('real fetchWithTimeout with the self-hide options', () => {
  test('a 404 from a local server: one request, status and body returned, no bypass and no retry', async () => {
    const http = require('http');
    const real = jest.requireActual('../../../utils/fetchWithTimeout').fetchWithTimeout;
    const seen: Array<{ method: string; url: string; body: string }> = [];
    const server = http.createServer((req: any, res: any) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c; });
      req.on('end', () => { seen.push({ method: req.method, url: req.url, body }); res.writeHead(404, { 'Content-Type': 'text/html' }); res.end('Cannot POST /privacy/hide'); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address();
      const response = await real(`http://127.0.0.1:${port}/privacy/hide`, {
        method: 'POST', data: { mobile: OLD }, timeout: 45_000, validateStatus: () => true,
      }, 0);
      expect(response?.status).toBe(404);
      expect(response?.data).toBe('Cannot POST /privacy/hide');
      await new Promise((r) => setTimeout(r, 300)); // a retry or second request would land here
      expect(seen).toEqual([{ method: 'POST', url: '/privacy/hide', body: JSON.stringify({ mobile: OLD }) }]);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
