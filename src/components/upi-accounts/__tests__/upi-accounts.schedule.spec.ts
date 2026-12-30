jest.mock('node-schedule-tz', () => ({ scheduleJob: jest.fn(() => ({ cancel: jest.fn() })) }));
jest.mock('../../../utils/bot-notice', () => ({ sendBotNotice: jest.fn().mockResolvedValue({ sent: true }) }));

import * as schedule from 'node-schedule-tz';
import { ScheduledJobsService } from '../../../control-plane/jobs/scheduled-jobs.service';

const scheduleJob = schedule.scheduleJob as jest.Mock;

describe('cms-upi-accounts 5-minute job', () => {
  const original = process.env.LOCAL_SERVER;
  beforeEach(() => { process.env.LOCAL_SERVER = 'true'; scheduleJob.mockClear(); });
  afterAll(() => { if (original === undefined) delete process.env.LOCAL_SERVER; else process.env.LOCAL_SERVER = original; });

  function create(enabled: string[], upiAccounts?: { reconcile: jest.Mock }): ScheduledJobsService {
    const config = { enabled: jest.fn((n: string) => enabled.includes(n)), activeSchedulers: jest.fn(() => enabled) };
    return new ScheduledJobsService(
      config as any, {} as any, {} as any, {} as any, {} as any, {} as any, { db: {} } as any,
      {} as any, {} as any, undefined, undefined, undefined, undefined, upiAccounts as any,
    );
  }

  it('runs every 5 minutes on the CMS scheduler only, and a failing run is caught', async () => {
    const upiAccounts = { reconcile: jest.fn().mockRejectedValueOnce(new Error('mongo down')).mockResolvedValue({ skipped: 'empty' }) };
    const ums = create(['UMS_SCHEDULER'], upiAccounts);
    ums.onModuleInit();
    expect(scheduleJob.mock.calls.map(([n]) => n)).not.toContain('cms-upi-accounts');
    ums.onModuleDestroy();

    const cms = create(['CMS_SCHEDULER'], upiAccounts);
    cms.onModuleInit();
    const call = scheduleJob.mock.calls.find(([n]) => n === 'cms-upi-accounts');
    expect(call?.slice(0, 3)).toEqual(['cms-upi-accounts', '*/5 * * * *', 'Asia/Kolkata']);
    await expect(call![3]()).resolves.toBeUndefined();
    await call![3]();
    expect(upiAccounts.reconcile).toHaveBeenCalledTimes(2);
    cms.onModuleDestroy();
  });

  it('without the service the job is a no-op', async () => {
    const cms = create(['CMS_SCHEDULER']);
    cms.onModuleInit();
    const call = scheduleJob.mock.calls.find(([n]) => n === 'cms-upi-accounts');
    await expect(call![3]()).resolves.toBeUndefined();
    cms.onModuleDestroy();
  });
});
