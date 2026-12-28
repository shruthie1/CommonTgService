// /sendToAll relays a path to every client's tg-aut. It was open (no key) and relayed ANY path, so
// /sendToAll?query=exec/<cmd> ran a shell command on every VM. Now it needs a key and relays only
// the exact endpoints internal code uses.
import { BadRequestException, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import * as telegramHelpers from 'telegram/Helpers';
import * as utils from '../utils';
import { AppService, SEND_TO_ALL_ENDPOINTS } from '../app.service';
import { AppController } from '../app.controller';
import { AuthGuard } from '../guards/auth.guard';

const REFUSED: unknown[] = [
  'exec/refresh',
  'exec/ls',
  'exit',
  'leavechannels',
  'LEAVECHANNELS?batchNotice=1',
  ' leavechannels?batchNotice=1',
  'leavechannels?batchNotice=1 ',
  'leavechannels?batchNotice=1&x=1',
  'leavechannels?batchNotice=1#x',
  'leavechannels?batchNotice=1/../exec/ls',
  '../exec/ls',
  '/leavechannels?batchNotice=1',
  '%6ceavechannels?batchNotice=1',
  'leavechannels%3FbatchNotice%3D1',
  'leavechannels?batchNotice=1%26x',
  'https://evil.example/leavechannels?batchNotice=1',
  '',
  undefined,
  null,
  ['leavechannels?batchNotice=1'],
  { 0: 'leavechannels?batchNotice=1' },
];

describe('sendToAll relay', () => {
  const fetchSpy = jest.spyOn(utils, 'fetchWithTimeout');
  const sleepSpy = jest.spyOn(telegramHelpers, 'sleep');

  beforeEach(() => {
    jest.clearAllMocks();
    fetchSpy.mockResolvedValue(undefined as any);
    sleepSpy.mockResolvedValue(undefined);
  });

  function makeService(): AppService {
    return Object.assign(Object.create(AppService.prototype), {
      clientService: {
        findAll: jest.fn().mockResolvedValue([
          { clientId: 'kavya1', repl: 'https://kavya1.example' },
          { clientId: 'kavya2', repl: 'https://kavya2.example' },
        ]),
      },
      logger: { warn: jest.fn(), log: jest.fn() },
    });
  }

  it('allows exactly the endpoint internal code sends', () => {
    expect([...SEND_TO_ALL_ENDPOINTS]).toEqual(['leavechannels?batchNotice=1']);
  });

  it('relays the allowed endpoint to every client', async () => {
    await makeService().sendToAll('leavechannels?batchNotice=1');
    expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual([
      'https://kavya1.example/leavechannels?batchNotice=1',
      'https://kavya2.example/leavechannels?batchNotice=1',
    ]);
  });

  for (const endpoint of REFUSED) {
    it(`service refuses ${JSON.stringify(endpoint)} and fetches nothing`, async () => {
      await expect(makeService().sendToAll(endpoint as any)).rejects.toThrow(BadRequestException);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it(`controller refuses ${JSON.stringify(endpoint)} before calling the service`, async () => {
      const appService = { sendToAll: jest.fn().mockResolvedValue(undefined) };
      const controller = new AppController({} as any, appService as any);
      await expect(controller.sendToAll(endpoint as any)).rejects.toThrow(BadRequestException);
      expect(appService.sendToAll).not.toHaveBeenCalled();
    });
  }

  it('controller relays the allowed endpoint', async () => {
    const appService = { sendToAll: jest.fn().mockResolvedValue(undefined) };
    const controller = new AppController({} as any, appService as any);
    await controller.sendToAll('leavechannels?batchNotice=1');
    expect(appService.sendToAll).toHaveBeenCalledWith('leavechannels?batchNotice=1');
  });

  it('auth guard no longer lets /sendToAll through without a key', () => {
    const guard = new AuthGuard();
    for (const path of ['/sendToAll', '/sendtoall', '/sendtoall/x']) {
      const req = {
        path,
        url: `${path}?query=exec%2Fls`,
        originalUrl: `${path}?query=exec%2Fls`,
        headers: {},
        query: { query: 'exec/ls' },
        ip: '203.0.113.99',
        connection: {},
      };
      const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
      expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
    }
  });
});
