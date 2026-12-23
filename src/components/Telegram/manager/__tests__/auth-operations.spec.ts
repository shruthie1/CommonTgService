jest.mock('../../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../../../utils/logbots', () => ({ notifbot: jest.fn().mockReturnValue('http://bot') }));

const mockNewSessionClient = {
    start: jest.fn().mockResolvedValue(undefined),
    session: { save: jest.fn().mockReturnValue('NEW_SESSION') },
    destroy: jest.fn().mockResolvedValue(undefined),
    getMe: jest.fn().mockResolvedValue({ phone: '900' }),
};
jest.mock('telegram', () => {
    const actual = jest.requireActual('telegram');
    return { ...actual, TelegramClient: jest.fn().mockImplementation(() => mockNewSessionClient) };
});
jest.mock('../../utils/generateTGConfig', () => ({
    generateTGConfig: jest.fn().mockResolvedValue({ apiId: 1, apiHash: 'h', params: {} }),
}));

import { Api } from 'telegram';
import { MailReader } from '../../../../IMap/IMap';
import {
    set2fa,
    isOwnAuth,
    removeExternalLoginSessions,
    getAuths,
    getLastActiveTime,
    getLastForeignActiveDate,
    hasPassword,
    setAuthorizationTTL,
    createNewSession,
    waitForOtp,
    getSessionInfo,
    terminateSession,
} from '../auth-operations';
import * as tgConfig from '../../utils/tg-config';

function makeCtx(client: any) {
    return {
        client,
        phoneNumber: '900',
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    } as any;
}

function makeAuth(props: Record<string, unknown>): Api.Authorization {
    return Object.assign(Object.create(Api.Authorization.prototype), { hash: { toString: () => 'h' }, ...props });
}

describe('set2fa', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test('uses the mailbox exclusively and requests a fresh code with the expected length', async () => {
        const fakeMailReader = {
            runExclusive: jest.fn(async (operation: () => Promise<unknown>) => operation()),
            connectToMail: jest.fn().mockResolvedValue(undefined),
            snapshotMailbox: jest.fn().mockResolvedValue({ sinceUid: 14_200, uidValidity: 1 }),
            isMailReady: jest.fn().mockResolvedValue(true),
            getCode: jest
                .fn()
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce('12345'),
            disconnectFromMail: jest.fn().mockResolvedValue(undefined),
        };
        jest.spyOn(MailReader, 'getInstance').mockReturnValue(fakeMailReader as any);

        const invoke = jest.fn().mockResolvedValue({ hasPassword: false });
        const updateTwoFaSettings = jest.fn(async (options: any) => {
            const codePromise = options.emailCodeCallback(5);
            await jest.advanceTimersByTimeAsync(20_000);
            const code = await codePromise;

            expect(code).toBe('12345');
            expect(fakeMailReader.getCode).toHaveBeenNthCalledWith(
                1,
                expect.objectContaining({
                    expectedLength: 5,
                    snapshot: { sinceUid: 14_200, uidValidity: 1 },
                    requestStartedAt: expect.any(Date),
                }),
            );
            expect(fakeMailReader.getCode).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({
                    expectedLength: 5,
                    snapshot: { sinceUid: 14_200, uidValidity: 1 },
                    requestStartedAt: expect.any(Date),
                }),
            );
        });

        const ctx = {
            client: {
                invoke,
                updateTwoFaSettings,
            },
            phoneNumber: '9990001234',
            logger: {
                info: jest.fn(),
                error: jest.fn(),
            },
        } as any;

        const resultPromise = set2fa(ctx);
        await jest.runAllTimersAsync();
        const result = await resultPromise;

        expect(fakeMailReader.runExclusive).toHaveBeenCalledTimes(1);
        expect(fakeMailReader.connectToMail).toHaveBeenCalledWith(30_000);
        expect(fakeMailReader.disconnectFromMail).toHaveBeenCalledTimes(1);
        expect(updateTwoFaSettings).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({
            email: 'storeslaksmi@gmail.com',
            hint: 'password - India143',
            newPassword: 'Ajtdmwajt1@',
        });
    });

    test('disconnects the mailbox if the Telegram 2FA update fails', async () => {
        const fakeMailReader = {
            runExclusive: jest.fn(async (operation: () => Promise<unknown>) => operation()),
            connectToMail: jest.fn().mockResolvedValue(undefined),
            snapshotMailbox: jest.fn().mockResolvedValue({ sinceUid: 14_200, uidValidity: 1 }),
            isMailReady: jest.fn().mockResolvedValue(true),
            getCode: jest.fn(),
            disconnectFromMail: jest.fn().mockResolvedValue(undefined),
        };
        jest.spyOn(MailReader, 'getInstance').mockReturnValue(fakeMailReader as any);

        const ctx = {
            client: {
                invoke: jest.fn().mockResolvedValue({ hasPassword: false }),
                updateTwoFaSettings: jest.fn().mockRejectedValue(new Error('tg failed')),
            },
            phoneNumber: '9990001235',
            logger: {
                info: jest.fn(),
                error: jest.fn(),
            },
        } as any;

        await expect(set2fa(ctx)).rejects.toThrow('tg failed');
        expect(fakeMailReader.disconnectFromMail).toHaveBeenCalledTimes(1);
    });

    test('CODE_INVALID inside the gramjs email loop rejects set2fa and leaves no unhandled rejection', async () => {
        // Live 11-21/11-22: "Got email code" -> RPCError 400 CODE_INVALID (account.ConfirmPasswordEmail)
        // -> [SHUTDOWN] unhandledRejection. gramjs 2.26 client/2fa.js calls onEmailCodeError(err)
        // synchronously inside `while (true)` and ignores its return. This fake mirrors that loop
        // (capped so old code cannot spin forever in the test).
        const fakeMailReader = {
            runExclusive: jest.fn(async (operation: () => Promise<unknown>) => operation()),
            connectToMail: jest.fn().mockResolvedValue(undefined),
            snapshotMailbox: jest.fn().mockResolvedValue({ sinceUid: 14_200, uidValidity: 1 }),
            isMailReady: jest.fn().mockResolvedValue(true),
            getCode: jest.fn().mockResolvedValue('12345'),
            disconnectFromMail: jest.fn().mockResolvedValue(undefined),
        };
        jest.spyOn(MailReader, 'getInstance').mockReturnValue(fakeMailReader as any);

        const codeInvalid = Object.assign(new Error('400: CODE_INVALID (caused by account.ConfirmPasswordEmail)'), {
            errorMessage: 'CODE_INVALID',
        });
        const confirmPasswordEmail = jest.fn().mockRejectedValue(codeInvalid);
        let loopIterations = 0;
        const updateTwoFaSettings = jest.fn(async ({ emailCodeCallback, onEmailCodeError }: any) => {
            // eslint-disable-next-line no-constant-condition
            while (true) {
                if (++loopIterations > 3) throw new Error('gramjs email loop never ended');
                try {
                    const code = await emailCodeCallback(5);
                    if (!code) throw new Error('Code is empty');
                    await confirmPasswordEmail(code);
                    break;
                } catch (err) {
                    onEmailCodeError(err);
                }
            }
        });
        const ctx = {
            client: { invoke: jest.fn().mockResolvedValue({ hasPassword: false }), updateTwoFaSettings },
            phoneNumber: '9990001236',
            logger: { info: jest.fn(), error: jest.fn() },
        } as any;

        const unhandled = jest.fn();
        process.on('unhandledRejection', unhandled);
        try {
            const settled = set2fa(ctx).then(() => 'resolved', (e: unknown) => e);
            await jest.runAllTimersAsync();
            const outcome = await settled;
            const realSetImmediate = jest.requireActual('timers').setImmediate as typeof setImmediate;
            await new Promise((r) => realSetImmediate(r));
            await new Promise((r) => realSetImmediate(r));

            expect(outcome).toBe(codeInvalid);
            expect(loopIterations).toBe(1);
            expect(confirmPasswordEmail).toHaveBeenCalledTimes(1);
            expect(unhandled).not.toHaveBeenCalled();
            expect(fakeMailReader.disconnectFromMail).toHaveBeenCalledTimes(1);
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    test('onEmailCodeError throws synchronously and never returns a code or a promise', async () => {
        const fakeMailReader = {
            runExclusive: jest.fn(async (operation: () => Promise<unknown>) => operation()),
            connectToMail: jest.fn().mockResolvedValue(undefined),
            snapshotMailbox: jest.fn().mockResolvedValue({ sinceUid: 14_200, uidValidity: 1 }),
            isMailReady: jest.fn().mockResolvedValue(true),
            getCode: jest.fn(),
            disconnectFromMail: jest.fn().mockResolvedValue(undefined),
        };
        jest.spyOn(MailReader, 'getInstance').mockReturnValue(fakeMailReader as any);

        let capturedOnError: (e: Error) => unknown;
        const updateTwoFaSettings = jest.fn(async (options: any) => {
            capturedOnError = options.onEmailCodeError;
        });
        const ctx = {
            client: { invoke: jest.fn().mockResolvedValue({ hasPassword: false }), updateTwoFaSettings },
            phoneNumber: '9990001236',
            logger: { info: jest.fn(), error: jest.fn() },
        } as any;

        const resultPromise = set2fa(ctx);
        await jest.runAllTimersAsync();
        await resultPromise;

        expect(() => capturedOnError!(new Error('CODE_INVALID'))).toThrow('CODE_INVALID');
    });

    test('does nothing when password already set', async () => {
        const ctx = makeCtx({ invoke: jest.fn().mockResolvedValue({ hasPassword: true }) });
        const result = await set2fa(ctx);
        expect(result).toBeUndefined();
        expect(ctx.logger.info).toHaveBeenCalledWith('900', 'Password already exists');
    });
});

describe('isOwnAuth', () => {
    test('current auth is always own', () => {
        expect(isOwnAuth('900', makeAuth({ current: true }))).toBe(true);
    });
    test('delegates to fingerprint match otherwise', () => {
        const spy = jest.spyOn(tgConfig, 'isAuthFingerprintMatch').mockReturnValue(true);
        expect(isOwnAuth('900', makeAuth({ current: false }))).toBe(true);
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });
});

describe('removeExternalLoginSessions', () => {
    afterEach(() => jest.restoreAllMocks());

    test('throws without client', async () => {
        await expect(removeExternalLoginSessions(makeCtx(null))).rejects.toThrow('Client is not initialized');
    });

    test('keeps own auths, revokes others, verifies survival', async () => {
        const own = makeAuth({ current: true, appName: 'mine' });
        const other = makeAuth({ current: false, appName: 'evil', hash: { toString: () => 'h2' } });
        const invoke = jest.fn()
            .mockResolvedValueOnce({ authorizations: [own, other] }) // GetAuthorizations
            .mockResolvedValueOnce(undefined) // ResetAuthorization
            .mockResolvedValueOnce({ authorizations: [own] }); // after-cleanup GetAuthorizations
        const ctx = makeCtx({ invoke, getMe: jest.fn().mockResolvedValue({ phone: '900' }) });
        await removeExternalLoginSessions(ctx);
        // ResetAuthorization invoked for the "other" auth
        expect(invoke.mock.calls[1][0]).toBeInstanceOf(Api.account.ResetAuthorization);
    });

    test('throws when session verification fails (getMe null)', async () => {
        const own = makeAuth({ current: true });
        const ctx = makeCtx({
            invoke: jest.fn().mockResolvedValue({ authorizations: [own] }),
            getMe: jest.fn().mockResolvedValue(null),
        });
        await expect(removeExternalLoginSessions(ctx)).rejects.toThrow(/Session self-check failed/);
    });

    test('throws when revocation fails or others remain', async () => {
        const own = makeAuth({ current: true });
        const other = makeAuth({ current: false, hash: { toString: () => 'h2' } });
        const invoke = jest.fn()
            .mockResolvedValueOnce({ authorizations: [own, other] })
            .mockRejectedValueOnce(new Error('reset failed')) // ResetAuthorization fails -> failedCount++
            .mockResolvedValueOnce({ authorizations: [own, other] }); // still has other
        const ctx = makeCtx({ invoke, getMe: jest.fn().mockResolvedValue({ phone: '900' }) });
        await expect(removeExternalLoginSessions(ctx)).rejects.toThrow(/removeExternalLoginSessions incomplete/);
    });
});

describe('getAuths', () => {
    test('throws without client', async () => {
        await expect(getAuths(makeCtx(null))).rejects.toThrow('Client is not initialized');
    });
    test('returns authorizations', async () => {
        const result = { authorizations: [] };
        const ctx = makeCtx({ invoke: jest.fn().mockResolvedValue(result) });
        expect(await getAuths(ctx)).toBe(result);
    });
});

describe('getLastForeignActiveDate', () => {
    test('throws without client', async () => {
        await expect(getLastForeignActiveDate(makeCtx(null))).rejects.toThrow('Client is not initialized');
    });
    test('returns latest non-own dateActive', async () => {
        jest.spyOn(tgConfig, 'isAuthFingerprintMatch').mockReturnValue(false);
        const ctx = makeCtx({ invoke: jest.fn().mockResolvedValue({ authorizations: [
            makeAuth({ current: false, dateActive: 1000 }), makeAuth({ current: false, dateActive: 2000 }),
        ] }) });
        expect(await getLastForeignActiveDate(ctx)).toBe(new Date(2000 * 1000).toISOString().split('T')[0]);
    });
    test('returns null (not today) when there is no foreign auth', async () => {
        const ctx = makeCtx({ invoke: jest.fn().mockResolvedValue({ authorizations: [makeAuth({ current: true, dateActive: 5000 })] }) });
        expect(await getLastForeignActiveDate(ctx)).toBeNull();
    });
    test('returns null (not today) on error and logs it', async () => {
        const ctx = makeCtx({ invoke: jest.fn().mockRejectedValue(new Error('boom')) });
        expect(await getLastForeignActiveDate(ctx)).toBeNull();
        expect(ctx.logger.error).toHaveBeenCalled();
    });
});

describe('getLastActiveTime', () => {
    test('throws without client', async () => {
        await expect(getLastActiveTime(makeCtx(null))).rejects.toThrow('Client is not initialized');
    });
    test('returns latest non-own dateActive', async () => {
        jest.spyOn(tgConfig, 'isAuthFingerprintMatch').mockReturnValue(false);
        const a1 = makeAuth({ current: false, dateActive: 1000 });
        const a2 = makeAuth({ current: false, dateActive: 2000 });
        const ctx = makeCtx({ invoke: jest.fn().mockResolvedValue({ authorizations: [a1, a2] }) });
        const result = await getLastActiveTime(ctx);
        expect(result).toBe(new Date(2000 * 1000).toISOString().split('T')[0]);
    });
    test('returns today when no other auths', async () => {
        const own = makeAuth({ current: true, dateActive: 5000 });
        const ctx = makeCtx({ invoke: jest.fn().mockResolvedValue({ authorizations: [own] }) });
        const result = await getLastActiveTime(ctx);
        expect(result).toBe(new Date().toISOString().split('T')[0]);
    });
    test('returns today on error', async () => {
        const ctx = makeCtx({ invoke: jest.fn().mockRejectedValue(new Error('boom')) });
        const result = await getLastActiveTime(ctx);
        expect(result).toBe(new Date().toISOString().split('T')[0]);
        expect(ctx.logger.error).toHaveBeenCalled();
    });
});

describe('hasPassword', () => {
    test('throws without client', async () => {
        await expect(hasPassword(makeCtx(null))).rejects.toThrow('Client is not initialized');
    });
    test('returns true/false from GetPassword', async () => {
        expect(await hasPassword(makeCtx({ invoke: jest.fn().mockResolvedValue({ hasPassword: true }) }))).toBe(true);
        expect(await hasPassword(makeCtx({ invoke: jest.fn().mockResolvedValue({ hasPassword: false }) }))).toBe(false);
    });
    test('returns false on error', async () => {
        const ctx = makeCtx({ invoke: jest.fn().mockRejectedValue(new Error('x')) });
        expect(await hasPassword(ctx)).toBe(false);
        expect(ctx.logger.error).toHaveBeenCalled();
    });
});

describe('createNewSession', () => {
    beforeEach(() => {
        mockNewSessionClient.start.mockClear();
        mockNewSessionClient.destroy.mockClear();
    });

    test('creates session via fresh client and destroys it', async () => {
        const ctx = makeCtx({ getMe: jest.fn().mockResolvedValue({ phone: '900' }) });
        const session = await createNewSession(ctx);
        expect(session).toBe('NEW_SESSION');
        expect(mockNewSessionClient.start).toHaveBeenCalled();
        expect(mockNewSessionClient.destroy).toHaveBeenCalled();
    });

    test('start callbacks supply password and otp', async () => {
        const ctx = makeCtx({
            getMe: jest.fn().mockResolvedValue({ phone: '900' }),
            getMessages: jest.fn().mockResolvedValue([{ date: Math.floor(Date.now() / 1000), text: 'Your login code:**55512.', }]),
        });
        mockNewSessionClient.start.mockImplementationOnce(async (opts: any) => {
            expect(await opts.password()).toBe('Ajtdmwajt1@');
            await opts.phoneCode();
            expect(() => opts.onError(new Error('e'))).toThrow('e');
        });
        await createNewSession(ctx);
        expect(ctx.client.getMessages).toHaveBeenCalledWith('777000', { limit: 1 });
    });

    test('M4: on the caller timeout the new login client is destroyed, not left connected', async () => {
        jest.useFakeTimers();
        try {
            const ctx = makeCtx({ getMe: jest.fn().mockResolvedValue({ phone: '900' }) });
            mockNewSessionClient.start.mockImplementationOnce(() => new Promise(() => undefined)); // code never arrives
            const p = createNewSession(ctx, { timeoutMs: 30_000 });
            const settled = expect(p).rejects.toThrow('timed out after 30 s');
            await jest.advanceTimersByTimeAsync(30_000);
            await settled;
            expect(mockNewSessionClient.destroy).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }
    });

    test('codex b2-r6 P2: a hung teardown after the timeout does not hold the caller past the deadline', async () => {
        jest.useFakeTimers();
        try {
            const ctx = makeCtx({ getMe: jest.fn().mockResolvedValue({ phone: '900' }) });
            mockNewSessionClient.start.mockImplementationOnce(() => new Promise(() => undefined));
            mockNewSessionClient.destroy.mockImplementationOnce(() => new Promise(() => undefined)); // teardown hangs
            const p = createNewSession(ctx, { timeoutMs: 30_000 });
            const settled = expect(p).rejects.toThrow('timed out after 30 s');
            await jest.advanceTimersByTimeAsync(30_000 + 10_000);
            await settled;
        } finally {
            jest.useRealTimers();
        }
    });

    test('codex b2-r7: login succeeds but its teardown fails: the session is not returned', async () => {
        const ctx = makeCtx({ getMe: jest.fn().mockResolvedValue({ phone: '900' }) });
        mockNewSessionClient.start.mockResolvedValueOnce(undefined);
        mockNewSessionClient.destroy.mockRejectedValueOnce(new Error('destroy failed'));
        await expect(createNewSession(ctx)).rejects.toThrow('could not be verified closed');
    });

    test('M4: a failed login destroys the new client too', async () => {
        const ctx = makeCtx({ getMe: jest.fn().mockResolvedValue({ phone: '900' }) });
        mockNewSessionClient.start.mockRejectedValueOnce(new Error('PHONE_CODE_INVALID'));
        await expect(createNewSession(ctx)).rejects.toThrow('PHONE_CODE_INVALID');
        expect(mockNewSessionClient.destroy).toHaveBeenCalledTimes(1);
    });
});

describe('waitForOtp', () => {
    afterEach(() => jest.useRealTimers());

    test('returns fresh code immediately', async () => {
        const ctx = makeCtx({
            getMessages: jest.fn().mockResolvedValue([{ date: Math.floor(Date.now() / 1000), text: 'Login code:**98765. Do not share.' }]),
        });
        expect(await waitForOtp(ctx)).toBe('98765');
    });

    test('retries when no message then succeeds', async () => {
        jest.useFakeTimers();
        const ctx = makeCtx({
            getMessages: jest.fn()
                .mockResolvedValueOnce([])
                .mockResolvedValueOnce([{ date: Math.floor(Date.now() / 1000), text: 'code:**11111.' }]),
        });
        const promise = waitForOtp(ctx);
        await jest.runAllTimersAsync();
        expect(await promise).toBe('11111');
    });

    test('never submits a STALE code — throws instead of returning an expired OTP', async () => {
        // Session-survival: submitting an expired login OTP can fail the login or be the wrong
        // code for a fresh session attempt. A code older than the freshness window must NOT be
        // returned, even on the final attempt — the caller should retry/abort cleanly.
        jest.useFakeTimers();
        const staleDate = Math.floor((Date.now() - 5 * 60_000) / 1000);
        const ctx = makeCtx({
            getMessages: jest.fn().mockResolvedValue([{ date: staleDate, text: 'code:**22222.' }]),
        });
        const promise = waitForOtp(ctx);
        const expectation = expect(promise).rejects.toThrow('Failed to get a fresh OTP after 3 attempts');
        await jest.runAllTimersAsync();
        await expectation;
        expect(ctx.logger.warn).toHaveBeenCalledWith('900', expect.stringContaining('stale'));
    });

    test('returns a fresh code that arrives after an initial stale read', async () => {
        // A stale code on attempt 1, then a fresh one appears — the fresh code is used.
        jest.useFakeTimers();
        const staleDate = Math.floor((Date.now() - 5 * 60_000) / 1000);
        const ctx = makeCtx({
            getMessages: jest.fn()
                .mockResolvedValueOnce([{ date: staleDate, text: 'code:**00000.' }])
                .mockResolvedValue([{ date: Math.floor(Date.now() / 1000), text: 'code:**33333.' }]),
        });
        const promise = waitForOtp(ctx);
        await jest.runAllTimersAsync();
        expect(await promise).toBe('33333');
    });

    test('throws after exhausting attempts on errors', async () => {
        jest.useFakeTimers();
        const ctx = makeCtx({ getMessages: jest.fn().mockRejectedValue(new Error('read fail')) });
        const promise = waitForOtp(ctx);
        const expectation = expect(promise).rejects.toThrow('Failed to get a fresh OTP after 3 attempts');
        await jest.runAllTimersAsync();
        await expectation;
    });
});

describe('getSessionInfo', () => {
    test('throws without client', async () => {
        await expect(getSessionInfo(makeCtx(null))).rejects.toThrow('Client not initialized');
    });
    test('maps app and web sessions', async () => {
        const appAuth = {
            hash: { toString: () => 'h1' }, deviceModel: 'D', platform: 'android', systemVersion: 'v',
            appName: 'app', dateCreated: 1000, dateActive: 2000, ip: '1.1.1.1', country: 'IN', region: 'R',
        };
        const webAuth = {
            hash: { toString: () => 'w1' }, domain: 'd', browser: 'b', platform: 'p',
            dateCreated: 1000, dateActive: 2000, ip: '2.2.2.2', region: 'R2',
        };
        const ctx = makeCtx({
            invoke: jest.fn()
                .mockResolvedValueOnce({ authorizations: [appAuth] })
                .mockResolvedValueOnce({ authorizations: [webAuth] }),
        });
        const info = await getSessionInfo(ctx);
        expect(info.sessions[0]).toMatchObject({ hash: 'h1', deviceModel: 'D' });
        expect(info.webSessions[0]).toMatchObject({ hash: 'w1', domain: 'd' });
    });
});

describe('terminateSession', () => {
    test('throws without client', async () => {
        await expect(terminateSession(makeCtx(null), { hash: 'h', type: 'app' })).rejects.toThrow('Client not initialized');
    });
    test('resets all app authorizations when exceptCurrent', async () => {
        const ctx = makeCtx({ invoke: jest.fn().mockResolvedValue(undefined) });
        expect(await terminateSession(ctx, { hash: 'h', type: 'app', exceptCurrent: true })).toBe(true);
        expect(ctx.client.invoke.mock.calls[0][0]).toBeInstanceOf(Api.auth.ResetAuthorizations);
    });
    test('resets all web authorizations when exceptCurrent', async () => {
        const ctx = makeCtx({ invoke: jest.fn().mockResolvedValue(undefined) });
        await terminateSession(ctx, { hash: 'h', type: 'web', exceptCurrent: true });
        expect(ctx.client.invoke.mock.calls[0][0]).toBeInstanceOf(Api.account.ResetWebAuthorizations);
    });
    test('resets single app authorization', async () => {
        const ctx = makeCtx({ invoke: jest.fn().mockResolvedValue(undefined) });
        await terminateSession(ctx, { hash: '123', type: 'app' });
        expect(ctx.client.invoke.mock.calls[0][0]).toBeInstanceOf(Api.account.ResetAuthorization);
    });
    test('resets single web authorization', async () => {
        const ctx = makeCtx({ invoke: jest.fn().mockResolvedValue(undefined) });
        await terminateSession(ctx, { hash: '123', type: 'web' });
        expect(ctx.client.invoke.mock.calls[0][0]).toBeInstanceOf(Api.account.ResetWebAuthorization);
    });
});

describe('setAuthorizationTTL', () => {
    const ttlInvoke = (current: number | Error, setResult: unknown = true, authorizations: unknown[] = []) =>
        jest.fn().mockImplementation(async (req: unknown) => {
            if (req instanceof Api.account.GetAuthorizations) {
                if (current instanceof Error) throw current;
                return { authorizationTtlDays: current, authorizations };
            }
            if (setResult instanceof Error) throw setResult;
            return setResult;
        });
    const setCalls = (invoke: jest.Mock) =>
        invoke.mock.calls.map((c) => c[0]).filter((r) => r instanceof Api.account.SetAuthorizationTTL);

    test('throws without client', async () => {
        await expect(setAuthorizationTTL(makeCtx(null))).rejects.toThrow('Client is not initialized');
    });
    test('sets 365 days and reports the value it read first', async () => {
        const invoke = ttlInvoke(180);
        expect(await setAuthorizationTTL(makeCtx({ invoke }))).toEqual({ before: 180, outcome: 'set' });
        expect(setCalls(invoke)).toHaveLength(1);
        expect(setCalls(invoke)[0].authorizationTtlDays).toBe(365);
    });
    test('skips the write when the TTL is already 365', async () => {
        const invoke = ttlInvoke(365);
        expect(await setAuthorizationTTL(makeCtx({ invoke }))).toEqual({ before: 365, outcome: 'already365' });
        expect(setCalls(invoke)).toHaveLength(0);
    });
    test('sets the TTL anyway when the read fails, before unknown', async () => {
        const invoke = ttlInvoke(new Error('FLOOD'));
        expect(await setAuthorizationTTL(makeCtx({ invoke }))).toEqual({ before: null, outcome: 'set' });
        expect(setCalls(invoke)).toHaveLength(1);
    });
    test('reports failed with the error text on RPC failure (frozen account), never throws', async () => {
        const ctx = makeCtx({ invoke: ttlInvoke(30, Object.assign(new Error('420: FROZEN_METHOD_INVALID'), { errorMessage: 'FROZEN_METHOD_INVALID' })) });
        const result: any = await setAuthorizationTTL(ctx);
        expect(result).toMatchObject({ before: 30, outcome: 'failed' });
        expect(result.error).toContain('FROZEN_METHOD_INVALID');
        expect(ctx.logger.error).toHaveBeenCalled();
    });

    describe('our session under 7 days old (Telegram refuses the set from a fresh session)', () => {
        const NOW = new Date('2026-12-23T06:00:00.000Z');
        const nowS = NOW.getTime() / 1000;
        const dayS = 24 * 60 * 60;
        beforeEach(() => jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] }));
        afterEach(() => jest.useRealTimers());

        test('6 days old: too_fresh, no Set call', async () => {
            const invoke = ttlInvoke(183, true, [
                { current: false, dateCreated: nowS - 400 * dayS },
                { current: true, dateCreated: nowS - 6 * dayS },
            ]);
            expect(await setAuthorizationTTL(makeCtx({ invoke }))).toEqual({ before: 183, outcome: 'too_fresh' });
            expect(setCalls(invoke)).toHaveLength(0);
        });
        test('8 days old: Set called', async () => {
            const invoke = ttlInvoke(183, true, [{ current: true, dateCreated: nowS - 8 * dayS }]);
            expect(await setAuthorizationTTL(makeCtx({ invoke }))).toEqual({ before: 183, outcome: 'set' });
            expect(setCalls(invoke)).toHaveLength(1);
        });
        test('already 365 wins over a fresh session', async () => {
            const invoke = ttlInvoke(365, true, [{ current: true, dateCreated: nowS - 60 }]);
            expect(await setAuthorizationTTL(makeCtx({ invoke }))).toEqual({ before: 365, outcome: 'already365' });
        });
        test('no current authorization (only a fresh foreign one): tries the Set as before', async () => {
            const invoke = ttlInvoke(183, true, [{ current: false, dateCreated: nowS - 60 }]);
            expect(await setAuthorizationTTL(makeCtx({ invoke }))).toEqual({ before: 183, outcome: 'set' });
            expect(setCalls(invoke)).toHaveLength(1);
        });
        test('FRESH_RESET_AUTHORISATION_FORBIDDEN from Set maps to too_fresh, not failed', async () => {
            const err = Object.assign(new Error('406: FRESH_RESET_AUTHORISATION_FORBIDDEN'), { errorMessage: 'FRESH_RESET_AUTHORISATION_FORBIDDEN' });
            const ctx = makeCtx({ invoke: ttlInvoke(183, err) });
            expect(await setAuthorizationTTL(ctx)).toEqual({ before: 183, outcome: 'too_fresh', error: 'FRESH_RESET_AUTHORISATION_FORBIDDEN' });
            expect(ctx.logger.error).not.toHaveBeenCalled();
        });
    });
});
