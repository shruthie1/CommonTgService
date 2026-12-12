import { AppService } from '../app.service';

jest.mock('../utils/bot-notice', () => ({ sendBotNotice: jest.fn().mockResolvedValue({ sent: true }) }));
jest.mock('../utils/redisClient', () => ({ RedisClient: { getClient: jest.fn(() => ({})) } }));

const DAY = 24 * 60 * 60 * 1000;

/** getPaymentStats with the other-persona rows given (single query for all other-persona rows). */
async function stats(rows: Array<Record<string, unknown>>) {
  const executeQuery = jest.fn(async () => rows);
  const service: any = Object.assign(Object.create(AppService.prototype), {
    userDataService: {
      executeQuery,
      update: jest.fn().mockResolvedValue(undefined),
    },
    logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
  });
  const result = await service.getPaymentStats('12345', 'own');
  return { ...result, _executeQueryCalls: executeQuery.mock.calls.length };
}

describe('getPaymentStats canCall: blocked on another persona', () => {
  it('a block on another persona stops the call however old it is (was: only if that row was written in the last 3 days)', async () => {
    const now = Date.now();
    expect((await stats([{ profile: 'other', canReply: 0, lastMsgTimeStamp: now - 10 * DAY, callTime: now - 10 * DAY }])).canCall).toBe(false);
    expect((await stats([{ profile: 'other', canReply: 0, lastMsgTimeStamp: now, callTime: now }])).canCall).toBe(false);
  });

  it('no block on any other persona: canCall stays true', async () => {
    const now = Date.now();
    expect((await stats([{ profile: 'other', canReply: 1, lastMsgTimeStamp: now, callTime: now }])).canCall).toBe(true);
    expect((await stats([])).canCall).toBe(true);
  });

  it('counts paid rows (payAmount >= 10) in a single Mongo query round-trip', async () => {
    const now = Date.now();
    const res = await stats([
      { profile: 'p1', payAmount: 10, canReply: 1, callTime: 0, videos: [] },
      { profile: 'p2', payAmount: 50, canReply: 1, callTime: now, videos: [] },
      { profile: 'p3', payAmount: 9, canReply: 1, callTime: 0, videos: [] },
      { profile: 'p4', payAmount: 0, canReply: 1, callTime: 0, videos: [] },
      { profile: 'p5', payAmount: null, canReply: 1, callTime: 0, videos: [] },
      { profile: 'p6', canReply: 1, callTime: 0, videos: [] },
    ]);
    expect(res.paid).toBe(2);
    expect(res._executeQueryCalls).toBe(1);
  });
});
