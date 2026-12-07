jest.mock('node-schedule-tz', () => ({
  scheduleJob: jest.fn(() => ({ cancel: jest.fn() })),
}));

jest.mock('../../../utils/bot-notice', () => ({
  sendBotNotice: jest.fn().mockResolvedValue({ sent: true }),
}));

jest.mock('../../../utils', () => ({
  ...jest.requireActual('../../../utils'),
  fetchWithTimeout: jest.fn().mockResolvedValue({ data: { ok: true } }),
}));

import * as schedule from 'node-schedule-tz';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ScheduledJobsService } from '../scheduled-jobs.service';

// Regression coverage from the 2026-11-19 bug hunt: completion-write retry and missed startup rollover.
describe('bughunt: daily promoteStats reset (scheduled-jobs.service.ts:204-215, 311-322, 460-485)', () => {
  const originalLocalServer = process.env.LOCAL_SERVER;
  beforeEach(() => { process.env.LOCAL_SERVER = 'true'; (schedule.scheduleJob as jest.Mock).mockClear(); });
  afterAll(() => {
    if (originalLocalServer === undefined) delete process.env.LOCAL_SERVER;
    else process.env.LOCAL_SERVER = originalLocalServer;
  });

  function createService(enabled: string[], connection: { db?: unknown } = { db: {} }): ScheduledJobsService {
    const config = { enabled: jest.fn((name: string) => enabled.includes(name)), activeSchedulers: jest.fn(() => enabled) };
    return new ScheduledJobsService(
      config as any,
      { checkBufferClients: jest.fn().mockResolvedValue(undefined), rotateReadyBufferClients: jest.fn().mockResolvedValue(undefined), joinBufferClients: jest.fn().mockResolvedValue(undefined), updateBufferClientInfo: jest.fn().mockResolvedValue(undefined) } as any,
      { checkPromoteClients: jest.fn().mockResolvedValue(undefined), rotateReadyPromoteClients: jest.fn().mockResolvedValue(undefined), preparePromoteClientJoin: jest.fn().mockResolvedValue(undefined), refreshPromoteClientInfo: jest.fn().mockResolvedValue(undefined), processEligibleUsers: jest.fn().mockResolvedValue(undefined) } as any,
      { refreshMap: jest.fn().mockResolvedValue(undefined) } as any,
      { resetMessageDeletionCounters: jest.fn().mockResolvedValue(undefined) } as any,
      { deleteAll: jest.fn().mockResolvedValue(undefined) } as any,
      connection as any,
      { runWithState: jest.fn().mockResolvedValue({ problems: [], suppressed: [], historyAlerts: {} }) } as any,
      { run: jest.fn().mockResolvedValue({ status: 'skipped', reason: 'test' }) } as any,
    );
  }

  it('#2 a completion-write failure after a successful clear must not let recovery clear the day again', async () => {
    jest.setTimeout(60_000);
    const mongod = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
    const connection = await mongoose.createConnection(mongod.getUri(), { dbName: 'sj-bughunt' }).asPromise();
    try {
      const realDb = connection.db!;
      await realDb.collection('promoteStats').insertOne({ client: 'ums', totalCount: 40, uniqueChannels: 4, data: { a: 40 } });
      let failCompletion = true;
      const db = new Proxy(realDb, {
        get(target, prop) {
          if (prop !== 'collection') return (target as any)[prop]?.bind ? (target as any)[prop].bind(target) : (target as any)[prop];
          return (name: string) => {
            const coll = target.collection(name);
            if (name !== 'controlPlaneJobRuns') return coll;
            return new Proxy(coll, {
              get(c, p) {
                if (p === 'updateOne') {
                  return async (filter: any, update: any, ...rest: any[]) => {
                    if (failCompletion && update?.$set?.completedAt) { failCompletion = false; throw new Error('write concern timeout'); }
                    return c.updateOne(filter, update, ...rest);
                  };
                }
                const v = (c as any)[p];
                return typeof v === 'function' ? v.bind(c) : v;
              },
            });
          };
        },
      });
      const service = createService(['UMS_SCHEDULER'], { db });

      await expect((service as any).runDailyPromoteReset()).rejects.toThrow('write concern timeout');
      // tg-platform promote.repository.ts:823 counts 3 sends of the new day.
      await realDb.collection('promoteStats').updateOne({ client: 'ums' }, { $inc: { totalCount: 3, 'data.b': 3 } });
      // 00:30 / 00:45 recovery tick.
      await (service as any).runDailyPromoteReset();

      const row = await realDb.collection('promoteStats').findOne({ client: 'ums' });
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({ totalCountAfterRecovery: row?.totalCount }));
      expect(row?.totalCount).toBe(3);
    } finally {
      await connection.dropDatabase();
      await connection.close();
      await mongod.stop();
    }
  });

  it('#3 a UMS start at 01:00 IST with no reset recorded for today still runs the missed reset', () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-11-19T19:30:00Z')); // 01:00 IST on 2026-11-20
      const service = createService(['UMS_SCHEDULER']);
      const run = jest.spyOn(service as any, 'runDailyPromoteReset').mockResolvedValue(undefined);
      service.onModuleInit();
      jest.advanceTimersByTime(10 * 60_000);
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({ resetCallsAfterStartAt0100IST: run.mock.calls.length }));
      expect(run).toHaveBeenCalled();
      service.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('control #3: a UMS start at 00:40 IST runs the startup recovery', () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-11-19T19:10:00Z')); // 00:40 IST
      const service = createService(['UMS_SCHEDULER']);
      const run = jest.spyOn(service as any, 'runDailyPromoteReset').mockResolvedValue(undefined);
      service.onModuleInit();
      jest.advanceTimersByTime(10 * 60_000);
      expect(run).toHaveBeenCalledTimes(1);
      service.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['2026-11-19T18:54:00Z', false], // 00:24 IST: keep the regular rollover boundary.
    ['2026-11-19T18:55:00Z', true], // 00:25 IST
    ['2026-11-19T19:30:00Z', true], // 01:00 IST
    ['2026-11-20T08:30:00Z', true], // 14:00 IST: catch up a long outage.
  ])('both reset owners use the same recovery boundary at %s', (time, shouldRecover) => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date(time));
      for (const [owner, method] of [['UMS_SCHEDULER', 'runDailyPromoteReset'], ['UMS_TEST_SCHEDULER', 'runDailyUserStatsReset']]) {
        const service = createService([owner]);
        const run = jest.spyOn(service as any, method).mockResolvedValue(undefined);
        service.onModuleInit();
        jest.advanceTimersByTime(15_001);
        expect(run).toHaveBeenCalledTimes(shouldRecover ? 1 : 0);
        service.onModuleDestroy();
      }
    } finally { jest.useRealTimers(); }
  });

  it('a delayed startup crossing midnight skips the early reset and the regular 00:25 job still runs', async () => {
    jest.useFakeTimers();
    try {
      for (const [owner, method, job] of [
        ['UMS_SCHEDULER', 'runDailyPromoteReset', 'maintenance-daily-promote-stats-reset'],
        ['UMS_TEST_SCHEDULER', 'runDailyUserStatsReset', 'maintenance-daily-user-stats-reset'],
      ]) {
        (schedule.scheduleJob as jest.Mock).mockClear();
        jest.setSystemTime(new Date('2026-11-19T18:29:50Z')); // 23:59:50 IST
        const service = createService([owner]);
        const run = jest.spyOn(service as any, method).mockResolvedValue(undefined);
        service.onModuleInit();
        jest.advanceTimersByTime(15_001); // Now 00:00:05 IST: don't reset this new day early.
        expect(run).not.toHaveBeenCalled();
        const callback = (schedule.scheduleJob as jest.Mock).mock.calls.find(([name]) => name === job)[3];
        jest.setSystemTime(new Date('2026-11-19T18:55:00Z')); // 00:25 IST
        await callback();
        expect(run).toHaveBeenCalledTimes(1);
        service.onModuleDestroy();
      }
    } finally { jest.useRealTimers(); }
  });
});
