jest.mock('node-schedule-tz', () => ({
    scheduleJob: jest.fn(() => ({ cancel: jest.fn() })),
}));
jest.mock('../../../utils/bot-notice', () => ({ sendBotNotice: jest.fn().mockResolvedValue({ sent: true }) }));

import * as schedule from 'node-schedule-tz';
import { ScheduledJobsService } from '../../../control-plane/jobs/scheduled-jobs.service';

const scheduleJob = schedule.scheduleJob as jest.Mock;

describe('cms-review-alerts minute job', () => {
    const original = process.env.LOCAL_SERVER;
    beforeEach(() => { process.env.LOCAL_SERVER = 'true'; scheduleJob.mockClear(); });
    afterAll(() => { if (original === undefined) delete process.env.LOCAL_SERVER; else process.env.LOCAL_SERVER = original; });

    function create(enabled: string[], reviewAlerts?: { runOnce: jest.Mock }): ScheduledJobsService {
        const config = { enabled: jest.fn((n: string) => enabled.includes(n)), activeSchedulers: jest.fn(() => enabled) };
        return new ScheduledJobsService(
            config as any, {} as any, {} as any, {} as any, {} as any, {} as any, { db: {} } as any,
            {} as any, {} as any, undefined, undefined, undefined, reviewAlerts as any,
        );
    }

    it('runs every minute on the CMS scheduler only, and calls runOnce', async () => {
        const reviewAlerts = { runOnce: jest.fn().mockResolvedValue({ skipped: 'no_subscription' }) };
        const ums = create(['UMS_SCHEDULER'], reviewAlerts);
        ums.onModuleInit();
        expect(scheduleJob.mock.calls.map(([n]) => n)).not.toContain('cms-review-alerts');
        ums.onModuleDestroy();

        const cms = create(['CMS_SCHEDULER'], reviewAlerts);
        cms.onModuleInit();
        const call = scheduleJob.mock.calls.find(([n]) => n === 'cms-review-alerts');
        expect(call?.slice(0, 3)).toEqual(['cms-review-alerts', '* * * * *', 'Asia/Kolkata']);
        await call![3]();
        expect(reviewAlerts.runOnce).toHaveBeenCalledTimes(1);
        cms.onModuleDestroy();
    });

    it('a failing run is caught and logged, the next minute still runs', async () => {
        const reviewAlerts = { runOnce: jest.fn().mockRejectedValueOnce(new Error('mongo down')).mockResolvedValue({}) };
        const cms = create(['CMS_SCHEDULER'], reviewAlerts);
        cms.onModuleInit();
        const cb = scheduleJob.mock.calls.find(([n]) => n === 'cms-review-alerts')![3];
        await expect(cb()).resolves.toBeUndefined();
        await cb();
        expect(reviewAlerts.runOnce).toHaveBeenCalledTimes(2);
        cms.onModuleDestroy();
    });
});
