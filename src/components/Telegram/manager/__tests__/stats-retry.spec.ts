import { FloodWaitError } from 'telegram/errors';
import { sleep } from 'telegram/Helpers';
import { retryStatsRequest } from '../stats-retry';

jest.mock('telegram/Helpers', () => ({
    ...jest.requireActual('telegram/Helpers'), sleep: jest.fn().mockResolvedValue(undefined),
}));

describe('bounded stats FloodWait retry', () => {
    beforeEach(() => { jest.clearAllMocks(); jest.useFakeTimers(); jest.setSystemTime(new Date('2026-12-14T00:00:00Z')); });
    afterEach(() => jest.useRealTimers());
    test.each([
        new Error('FLOOD_WAIT_72'),
        new FloodWaitError({ capture: 72 }),
    ])('waits the requested seconds before retrying, then runs the next request', async error => {
        const order: string[] = [];
        const fetch = jest.fn().mockRejectedValueOnce(error).mockImplementationOnce(async () => { order.push('retry'); return 17; });
        (sleep as jest.Mock).mockImplementationOnce(async ms => { expect(ms).toBe(72000); order.push('wait'); });
        const value = await retryStatsRequest(fetch);
        order.push('next');
        expect(value).toBe(17);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(order).toEqual(['wait', 'retry', 'next']);
        expect(sleep).toHaveBeenCalledTimes(1);
    });
    test('second failure is surfaced for caller isolation without another sleep or retry', async () => {
        const fetch = jest.fn().mockRejectedValue(new Error('FLOOD_WAIT_12'));
        await expect(retryStatsRequest(fetch)).rejects.toThrow('FLOOD_WAIT_12');
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(sleep).toHaveBeenCalledTimes(1);
        expect(sleep).toHaveBeenCalledWith(12000);
    });
    test('non-FloodWait errors and successful calls incur no retries', async () => {
        const fetch = jest.fn().mockRejectedValue(new Error('SESSION_REVOKED'));
        await expect(retryStatsRequest(fetch)).rejects.toThrow('SESSION_REVOKED');
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
        const next = jest.fn().mockResolvedValue(23);
        expect(await retryStatsRequest(next)).toBe(23);
        expect(next).toHaveBeenCalledTimes(1);
    });
});
