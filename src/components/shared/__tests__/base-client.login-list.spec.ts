/**
 * onlyPoolLoginListed (repairExpiredBackup's dead-backup probe): a failed or timed-out login-list read returns false
 * (the backup is left as it is) and logs one warning with the masked mobile and the error name.
 */
import { BaseClientService } from '../base-client.service';

const MOBILE = '919000004321';

function probe() {
    const svc = Object.create(BaseClientService.prototype) as any;
    svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn(), debug: jest.fn() };
    return { svc, call: (client: any) => svc.onlyPoolLoginListed(client, MOBILE) as Promise<boolean> };
}

describe('onlyPoolLoginListed', () => {
    afterEach(() => jest.useRealTimers());

    it('only the pool login listed: true, no warning', async () => {
        const { svc, call } = probe();
        await expect(call({ invoke: jest.fn(async () => ({ authorizations: [{ current: true }] })) })).resolves.toBe(true);
        expect(svc.logger.warn).not.toHaveBeenCalled();
    });

    it('an RPC error: false and one warning with the masked mobile and the RPC code', async () => {
        const { svc, call } = probe();
        const err = Object.assign(new Error('401: AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' });
        await expect(call({ invoke: jest.fn(async () => { throw err; }) })).resolves.toBe(false);
        expect(svc.logger.warn).toHaveBeenCalledTimes(1);
        const line = svc.logger.warn.mock.calls[0][0] as string;
        expect(line).toMatch(/kind=login_list_failed /);
        expect(line).toContain('error=AUTH_KEY_UNREGISTERED');
        expect(line).toMatch(/4321/);
        expect(line).not.toContain(MOBILE);
    });

    it('a timeout: false and one warning with error=timeout', async () => {
        jest.useFakeTimers();
        const { svc, call } = probe();
        const pending = call({ invoke: jest.fn(() => new Promise(() => undefined)) });
        await jest.advanceTimersByTimeAsync(10_001);
        await expect(pending).resolves.toBe(false);
        expect(svc.logger.warn).toHaveBeenCalledTimes(1);
        expect(svc.logger.warn.mock.calls[0][0]).toMatch(/kind=login_list_failed .*error=timeout$/);
        expect(svc.logger.warn.mock.calls[0][0]).not.toContain(MOBILE);
    });
});
