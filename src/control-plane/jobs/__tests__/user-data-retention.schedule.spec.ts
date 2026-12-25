jest.mock('node-schedule-tz', () => ({
  scheduleJob: jest.fn(() => ({ cancel: jest.fn() })),
}));

jest.mock('../../../utils/bot-notice', () => ({
  sendBotNotice: jest.fn().mockResolvedValue({ sent: true }),
}));

import * as schedule from 'node-schedule-tz';
import sift from 'sift';
import { ScheduledJobsService, USER_DATA_RETENTION_CRON } from '../scheduled-jobs.service';

/** In-memory controlPlaneJobRuns: enough of updateOne / insertOne / findOne for the run claim. */
function fakeRuns() {
  const docs = new Map<string, any>();
  return {
    docs,
    async findOne(filter: any) { return [...docs.values()].find((d) => sift(filter)(d)) ?? null; },
    async updateOne(filter: any, update: any) {
      const d = [...docs.values()].find((x) => sift(filter)(x));
      if (!d) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(d, update.$set ?? {});
      for (const k of Object.keys(update.$unset ?? {})) delete d[k];
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async insertOne(doc: any) {
      if (docs.has(doc._id)) throw Object.assign(new Error('dup'), { code: 11000 });
      docs.set(doc._id, { ...doc });
      return { insertedId: doc._id };
    },
  };
}

describe('ums-user-data-retention schedule', () => {
  const scheduleJob = schedule.scheduleJob as jest.Mock;
  const originalLocalServer = process.env.LOCAL_SERVER;
  beforeEach(() => { process.env.LOCAL_SERVER = 'true'; scheduleJob.mockClear(); });
  afterAll(() => {
    if (originalLocalServer === undefined) delete process.env.LOCAL_SERVER;
    else process.env.LOCAL_SERVER = originalLocalServer;
  });

  function createService(enabled: string[], runs = fakeRuns(), appService: any = { runUserDataRetention: jest.fn().mockResolvedValue({ userDataRetention: { deleted: 1 } }) }) {
    const config = { enabled: jest.fn((n: string) => enabled.includes(n)), activeSchedulers: jest.fn(() => enabled) };
    const service = new ScheduledJobsService(
      config as any,
      appService,
      { preparePromoteClientJoin: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any, {} as any, {} as any,
      { db: { collection: () => runs } } as any,
      {} as any, {} as any,
    );
    return { service, runs, appService };
  }

  it('is registered only for the UMS scheduler, at 05:13 IST', () => {
    for (const owner of ['CMS_SCHEDULER', 'UMS_SCHEDULER', 'UMS_TEST_SCHEDULER']) {
      scheduleJob.mockClear();
      const { service } = createService([owner]);
      service.onModuleInit();
      const job = scheduleJob.mock.calls.find(([name]) => name === 'ums-user-data-retention');
      if (owner === 'UMS_SCHEDULER') expect(job?.slice(1, 3)).toEqual([USER_DATA_RETENTION_CRON, 'Asia/Kolkata']);
      else expect(job).toBeUndefined();
      service.onModuleDestroy();
    }
    expect(USER_DATA_RETENTION_CRON).toBe('13 5 * * *');
  });

  it('runs once per IST day across processes sharing the claim store', async () => {
    const runs = fakeRuns();
    const a = createService(['UMS_SCHEDULER'], runs);
    a.service.onModuleInit();
    const jobA = scheduleJob.mock.calls.find(([name]) => name === 'ums-user-data-retention')[3];
    scheduleJob.mockClear();
    const b = createService(['UMS_SCHEDULER'], runs);
    b.service.onModuleInit();
    const jobB = scheduleJob.mock.calls.find(([name]) => name === 'ums-user-data-retention')[3];

    await jobA();
    await jobB();
    await jobA();

    expect(a.appService.runUserDataRetention).toHaveBeenCalledTimes(1);
    expect(b.appService.runUserDataRetention).not.toHaveBeenCalled();
    const [doc] = [...runs.docs.values()];
    expect(doc._id).toMatch(/^user-data-retention:\d{4}-\d{2}-\d{2}$/);
    expect(doc.completedAt).toBeInstanceOf(Date);
    expect(doc.userDataRetention).toEqual({ deleted: 1 });
    a.service.onModuleDestroy();
    b.service.onModuleDestroy();
  });
});
