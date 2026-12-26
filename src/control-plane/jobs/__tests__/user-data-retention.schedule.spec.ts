jest.mock('node-schedule-tz', () => ({
  scheduleJob: jest.fn(() => ({ cancel: jest.fn() })),
}));

jest.mock('../../../utils/bot-notice', () => ({
  sendBotNotice: jest.fn().mockResolvedValue({ sent: true }),
}));

import * as schedule from 'node-schedule-tz';
import sift from 'sift';
import { sendBotNotice } from '../../../utils/bot-notice';
import { ScheduledJobsService, USER_DATA_RETENTION_CRON } from '../scheduled-jobs.service';

/** In-memory controlPlaneJobRuns: enough of updateOne / insertOne / findOne / find().sort().limit().next(). */
function fakeRuns() {
  const docs = new Map<string, any>();
  return {
    docs,
    find(filter: any) {
      let list = [...docs.values()].filter((d) => sift(filter)(d));
      const cursor = {
        sort(spec: Record<string, 1 | -1>) {
          const [[k, dir]] = Object.entries(spec);
          list = [...list].sort((a, b) => (a[k] < b[k] ? -dir : a[k] > b[k] ? dir : 0));
          return cursor;
        },
        limit(n: number) { list = list.slice(0, n); return cursor; },
        async next() { return list[0] ?? null; },
      };
      return cursor;
    },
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
      { runWithState: jest.fn().mockResolvedValue({ problems: [], suppressed: [], historyAlerts: {} }) } as any,
      {} as any,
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

  describe('killed run alert (02:30 IST analytics health)', () => {
    const notice = sendBotNotice as jest.Mock;
    // The live row left by the run pm2 killed on 2026-12-26 (no completedAt, no failedAt, lease ended 01:43Z).
    const stuck = () => ({
      _id: 'user-data-retention:2026-12-26', leaseOwner: 'control-plane:3705864', claimToken: 't',
      startedAt: new Date('2026-12-25T23:43:00.005Z'), leaseExpiresAt: new Date('2026-12-26T01:43:00.005Z'),
    });
    /** The 02:30 IST analytics health run of IST `day`; returns its run doc. */
    async function healthRun(runs: ReturnType<typeof fakeRuns>, day: string) {
      jest.setSystemTime(new Date(`${day}T02:30:00+05:30`));
      const { service } = createService(['CMS_SCHEDULER'], runs);
      await (service as any).runAnalyticsHealth();
      return runs.docs.get(`analytics-health:${day}`);
    }
    beforeEach(() => { jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }); notice.mockClear(); notice.mockResolvedValue({ sent: true }); });
    afterEach(() => jest.useRealTimers());

    it('the stuck 2026-12-26 row alerts at 02:30 IST on 27 Dec, once; not again the next night', async () => {
      const runs = fakeRuns();
      runs.docs.set('user-data-retention:2026-12-26', stuck());
      const first = await healthRun(runs, '2026-12-27');
      expect(notice).toHaveBeenCalledTimes(1);
      expect(notice.mock.calls[0][0]).toBe('notif');
      expect(notice.mock.calls[0][1]).toMatchObject({ severity: 'error', title: 'userData clean-up did not finish' });
      expect(notice.mock.calls[0][1].summary).toContain('user-data-retention:2026-12-26');
      expect(first.retentionKilled).toBe('user-data-retention:2026-12-26');
      // 27 Dec: no retention row written (e.g. ums down); the 26 Dec row is still the latest. Not re-sent.
      const second = await healthRun(runs, '2026-12-28');
      expect(notice).toHaveBeenCalledTimes(1);
      expect(second.retentionKilled).toBe('user-data-retention:2026-12-26');
    });

    it.each([
      ['completed', { completedAt: new Date('2026-12-25T23:55:00Z') }],
      ['failed (already alerted by the run itself)', { failedAt: new Date('2026-12-25T23:55:00Z'), leaseExpiresAt: new Date(0) }],
      ['lease not ended', { leaseExpiresAt: new Date('2026-12-27T01:00:00Z') }],
      ['never started', { startedAt: undefined }],
    ])('no alert when the latest row is %s', async (_n, patch) => {
      const runs = fakeRuns();
      runs.docs.set('user-data-retention:2026-12-26', { ...stuck(), ...patch });
      const doc = await healthRun(runs, '2026-12-27');
      expect(notice).not.toHaveBeenCalled();
      expect(doc.retentionKilled).toBeNull();
    });

    it("today's row is not judged (its 05:13 run has not started); the older killed row is", async () => {
      const runs = fakeRuns();
      runs.docs.set('user-data-retention:2026-12-26', stuck());
      runs.docs.set('user-data-retention:2026-12-27', { _id: 'user-data-retention:2026-12-27', completedAt: new Date() });
      await healthRun(runs, '2026-12-27');
      expect(notice).toHaveBeenCalledTimes(1);
    });

    it('a notice that was not delivered is sent again the next night', async () => {
      const runs = fakeRuns();
      runs.docs.set('user-data-retention:2026-12-26', stuck());
      notice.mockResolvedValueOnce({ sent: false });
      const first = await healthRun(runs, '2026-12-27');
      expect(first.retentionKilled).toBeNull();
      await healthRun(runs, '2026-12-28');
      expect(notice).toHaveBeenCalledTimes(2);
    });
  });
});
