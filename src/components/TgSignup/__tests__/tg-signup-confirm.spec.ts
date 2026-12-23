import { Api } from 'telegram/tl';
import { TgSignupService } from '../tg-signup.service';

describe('TgSignupService session confirmation (GetAuthorizations + confirm-status)', () => {
    const originalGetAuths = (Api.account as any).GetAuthorizations;

    afterEach(() => {
        (Api.account as any).GetAuthorizations = originalGetAuths;
        jest.restoreAllMocks();
    });

    function createHarness() {
        const usersService = {
            create: jest.fn().mockResolvedValue(undefined),
            updateByFilter: jest.fn().mockResolvedValue(1),
        };
        const service = new TgSignupService(usersService as any);
        // Settle recheck waits are instant in tests; the delay asked for is asserted where it matters.
        const settleDelay = jest.fn().mockResolvedValue(undefined);
        (service as any).settleDelay = settleDelay;
        return { service, usersService, settleDelay };
    }

    function fakeClient(invoke: jest.Mock) {
        return { connected: true, invoke, disconnect: jest.fn().mockResolvedValue(undefined) } as any;
    }

    async function startConfirm(service: TgSignupService, client: any, n: string) {
        const resp = await (service as any).finalizeAuthenticatedSession(
            `9199990009${n}`,
            client,
            { id: n, phone: `9199990009${n}`, firstName: 'T', username: '' },
            `sess-${n}`,
        );
        const entry = (TgSignupService as any).confirmSessions.get(resp.confirmToken);
        entry.lastCheckedAt = 0;
        return resp.confirmToken as string;
    }

    /** Revoked = status write on the session, then first-expiry fields guarded by `expired: { $ne: true }`. */
    function expectRevokedWrites(usersService: { updateByFilter: jest.Mock }, session: string, expiry: Record<string, unknown> = {}) {
        expect(usersService.updateByFilter).toHaveBeenCalledWith(
            { session },
            { sessionConfirmed: false, sessionConfirmStatus: 'revoked' },
        );
        expect(usersService.updateByFilter).toHaveBeenCalledWith(
            { session, expired: { $ne: true } },
            expect.objectContaining({ expired: true, expiredAt: expect.any(Date), ...expiry }),
        );
    }

    function confirmedWrites(usersService: { updateByFilter: jest.Mock }) {
        return usersService.updateByFilter.mock.calls.filter(([, set]) => set?.sessionConfirmStatus === 'confirmed');
    }

    describe('server-probe only + settle recheck (owner 2026-12-23)', () => {
        beforeEach(() => {
            class FakeGetAuthorizations {}
            (Api.account as any).GetAuthorizations = FakeGetAuthorizations;
        });

        test('manual tap does not confirm an authorization that is present but still awaiting its 2FA password', async () => {
            const { service, usersService } = createHarness();
            const invoke = jest.fn().mockResolvedValue({ authorizations: [{ current: true, unconfirmed: false, passwordPending: true }] });
            const client = fakeClient(invoke);
            const token = await startConfirm(service, client, '20');

            const res = await service.checkConfirmStatus(token, true);

            expect(res.status).toBe('pending');
            expect(confirmedWrites(usersService)).toHaveLength(0);
            expect(client.disconnect).not.toHaveBeenCalled();
        });

        test('manual tap does not confirm when GetAuthorizations does not list the current authorization', async () => {
            const { service, usersService } = createHarness();
            const invoke = jest.fn().mockResolvedValue({ authorizations: [{ current: false, unconfirmed: false }] });
            const token = await startConfirm(service, fakeClient(invoke), '21');

            const res = await service.checkConfirmStatus(token, true);

            expect(res.status).toBe('pending');
            expect(confirmedWrites(usersService)).toHaveLength(0);
        });

        test('manual tap on an accepted authorization confirms only after a surviving settle recheck', async () => {
            const { service, usersService, settleDelay } = createHarness();
            const invoke = jest.fn().mockResolvedValue({ authorizations: [{ current: true, unconfirmed: false }] });
            const client = fakeClient(invoke);
            const token = await startConfirm(service, client, '22');

            const res = await service.checkConfirmStatus(token, true);

            expect(res.status).toBe('confirmed');
            // initial probe at sign-in + probe on tap + settle recheck
            expect(invoke).toHaveBeenCalledTimes(3);
            expect(settleDelay).toHaveBeenCalledWith(5000);
            expect(confirmedWrites(usersService)).toHaveLength(1);
            expect(client.disconnect).toHaveBeenCalledTimes(1);
        });

        test('manual tap: auth that dies on the settle recheck is written revoked with the real reason, never confirmed', async () => {
            const { service, usersService } = createHarness();
            const onConfirmed = jest.fn();
            service.setOnSessionConfirmed(onConfirmed);
            const invoke = jest
                .fn()
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] }) // sign-in
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] }) // tap
                .mockRejectedValueOnce({ errorMessage: 'AUTH_KEY_UNREGISTERED' }); // settle recheck
            const client = fakeClient(invoke);
            const token = await startConfirm(service, client, '23');

            const res = await service.checkConfirmStatus(token, true);

            expect(res.status).toBe('revoked');
            expect(confirmedWrites(usersService)).toHaveLength(0);
            expectRevokedWrites(usersService, 'sess-23', { expiredReason: 'AUTH_KEY_UNREGISTERED' });
            await new Promise((r) => setImmediate(r));
            expect(onConfirmed).not.toHaveBeenCalled();
            expect(client.disconnect).toHaveBeenCalledTimes(1);
        });

        test('timeout final probe: auth alive at the window end but dead on the settle recheck is written revoked', async () => {
            const { service, usersService, settleDelay } = createHarness();
            const invoke = jest
                .fn()
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] }) // sign-in
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] }) // timeout probe
                .mockRejectedValueOnce({ errorMessage: 'SESSION_REVOKED' }); // settle recheck
            const resp = await (service as any).finalizeAuthenticatedSession(
                '919999000924',
                fakeClient(invoke),
                { id: '924', phone: '919999000924', firstName: 'T', username: '' },
                'sess-24',
            );

            await (service as any).finalizeExpiredConfirmSession(resp.confirmToken);

            expect(settleDelay).toHaveBeenCalledWith(12000);
            expect(confirmedWrites(usersService)).toHaveLength(0);
            expectRevokedWrites(usersService, 'sess-24', { expiredReason: 'SESSION_REVOKED' });
        });

        test('background poll confirms after Telegram flips a flagged auth to accepted, even when the flag appeared after sign-in', async () => {
            const { service, usersService } = createHarness();
            const invoke = jest
                .fn()
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] }) // sign-in: not flagged yet
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: true }] }) // poll: flagged
                .mockResolvedValue({ authorizations: [{ current: true, unconfirmed: false }] }); // owner tapped Yes
            const token = await startConfirm(service, fakeClient(invoke), '25');
            const entry = (TgSignupService as any).confirmSessions.get(token);

            expect((await service.checkConfirmStatus(token)).status).toBe('pending');
            entry.lastCheckedAt = 0;
            expect((await service.checkConfirmStatus(token)).status).toBe('confirmed');
            expect(confirmedWrites(usersService)).toHaveLength(1);
        });

        test('a check that arrives during a settle recheck does not probe or write', async () => {
            const { service, usersService } = createHarness();
            const invoke = jest.fn().mockResolvedValue({ authorizations: [{ current: true, unconfirmed: false }] });
            const token = await startConfirm(service, fakeClient(invoke), '26');
            const entry = (TgSignupService as any).confirmSessions.get(token);
            entry.settling = true;
            const calls = invoke.mock.calls.length;

            const res = await service.checkConfirmStatus(token, true);

            expect(res.status).toBe('pending');
            expect(invoke.mock.calls.length).toBe(calls);
            expect(confirmedWrites(usersService)).toHaveLength(0);
        });

        test('window-end path releases the client before the 210 s background scoring connect (users.service)', async () => {
            jest.useFakeTimers();
            try {
                const usersService = { create: jest.fn().mockResolvedValue(undefined), updateByFilter: jest.fn().mockResolvedValue(1) };
                const service = new TgSignupService(usersService as any); // real settleDelay, fake clock
                const invoke = jest.fn().mockResolvedValue({ authorizations: [{ current: true, unconfirmed: false }] });
                const client = fakeClient(invoke);
                await (service as any).finalizeAuthenticatedSession(
                    '919999000927', client, { id: '927', phone: '919999000927', firstName: 'T', username: '' }, 'sess-27',
                );

                // users.service create(): scoreDelayMs = 210_000 for a pending sign-up. Release must land before it.
                await jest.advanceTimersByTimeAsync(209_999);

                expect(client.disconnect).toHaveBeenCalledTimes(1);
                expect(confirmedWrites(usersService)).toHaveLength(1);
            } finally {
                jest.useRealTimers();
            }
        });

        describe('window-end release is time-bounded before the 210 s scoring connect', () => {
            const ACCEPTED = { authorizations: [{ current: true, unconfirmed: false }] };
            const hang = () => new Promise(() => undefined);
            const after = (ms: number, value: unknown) => new Promise((r) => setTimeout(() => r(value), ms));

            async function windowEndHarness(invoke: jest.Mock, n: string, updateByFilter = jest.fn().mockResolvedValue(1)) {
                const usersService = { create: jest.fn().mockResolvedValue(undefined), updateByFilter };
                const service = new TgSignupService(usersService as any); // real settleDelay, fake clock
                jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
                const client = fakeClient(invoke);
                const resp = await (service as any).finalizeAuthenticatedSession(
                    `91999900${n}`, client, { id: n, phone: `91999900${n}`, firstName: 'T', username: '' }, `sess-${n}`,
                );
                return { service, usersService, client, token: resp.confirmToken as string };
            }

            beforeEach(() => jest.useFakeTimers());
            afterEach(() => jest.useRealTimers());

            test('a window-end probe that never answers times out, writes nothing and releases the client before 205 s', async () => {
                const invoke = jest.fn().mockResolvedValueOnce(ACCEPTED).mockImplementation(hang);
                const { usersService, client, token } = await windowEndHarness(invoke, '4001');

                await jest.advanceTimersByTimeAsync(205_000);

                expect(client.disconnect).toHaveBeenCalledTimes(1);
                expect(usersService.updateByFilter).not.toHaveBeenCalled();
                expect((TgSignupService as any).confirmSessions.has(token)).toBe(false);
            });

            test('a settle recheck that never answers counts as pending: never confirmed, client released', async () => {
                const invoke = jest.fn().mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(ACCEPTED).mockImplementation(hang);
                const { usersService, client } = await windowEndHarness(invoke, '4002');

                await jest.advanceTimersByTimeAsync(205_000);

                expect(invoke).toHaveBeenCalledTimes(3); // sign-in, window-end probe, settle recheck
                expect(confirmedWrites(usersService)).toHaveLength(0);
                expect(client.disconnect).toHaveBeenCalledTimes(1);
            });

            test('a window-end probe that answers too late for a full settle skips the settle and does not confirm', async () => {
                const invoke = jest.fn().mockResolvedValueOnce(ACCEPTED).mockImplementation(() => after(3500, ACCEPTED));
                const { usersService, client } = await windowEndHarness(invoke, '4003');

                await jest.advanceTimersByTimeAsync(184_000);

                expect(invoke).toHaveBeenCalledTimes(2); // no settle recheck
                expect(confirmedWrites(usersService)).toHaveLength(0);
                expect(client.disconnect).toHaveBeenCalledTimes(1);
            });

            test('worst case (slow probe 1, slow recheck, hung write) still releases by 202 s', async () => {
                const invoke = jest.fn()
                    .mockResolvedValueOnce(ACCEPTED) // sign-in
                    .mockImplementationOnce(() => after(2900, ACCEPTED)) // probe 1 ends at 182.9 s: settle still fits
                    .mockImplementation(() => after(3900, ACCEPTED)); // recheck answers at 198.8 s, then the write hangs
                const { usersService, client } = await windowEndHarness(invoke, '4004', jest.fn().mockImplementation(hang));

                await jest.advanceTimersByTimeAsync(201_000);
                expect(invoke).toHaveBeenCalledTimes(3);
                expect(confirmedWrites(usersService)).toHaveLength(1);
                expect(client.disconnect).not.toHaveBeenCalled();

                await jest.advanceTimersByTimeAsync(1_000);
                expect(client.disconnect).toHaveBeenCalledTimes(1);
            });

            test('a hung Mongo confirmed write does not hold the client past the deadline', async () => {
                const invoke = jest.fn().mockResolvedValue(ACCEPTED);
                const { usersService, client } = await windowEndHarness(invoke, '4005', jest.fn().mockImplementation(hang));

                await jest.advanceTimersByTimeAsync(205_000);

                expect(confirmedWrites(usersService)).toHaveLength(1); // started after a surviving recheck
                expect(client.disconnect).toHaveBeenCalledTimes(1);
            });

            test('manual tap with a probe that never answers returns pending after the probe cap, no write, client kept', async () => {
                const invoke = jest.fn().mockResolvedValueOnce(ACCEPTED).mockImplementation(hang);
                const { service, usersService, client, token } = await windowEndHarness(invoke, '4006');

                const run = service.checkConfirmStatus(token, true);
                await jest.advanceTimersByTimeAsync(4_000);

                expect((await run).status).toBe('pending');
                expect(usersService.updateByFilter).not.toHaveBeenCalled();
                expect(client.disconnect).not.toHaveBeenCalled();
                await (service as any).cleanupConfirmSession(token);
            });
        });

        test('revoked write keeps the first expiry fields of an already-expired doc but still sets status revoked', async () => {
            const { NotFoundException } = jest.requireActual('@nestjs/common');
            const firstExpiry = new Date('2026-01-01T00:00:00Z');
            const doc: Record<string, any> = {
                session: 'sess-28', expired: true, expiredAt: firstExpiry, expiredReason: 'AUTH_KEY_DUPLICATED', expiredCategory: 'duplicated',
            };
            const matches = (filter: Record<string, any>) => Object.entries(filter).every(([k, v]) =>
                v && typeof v === 'object' && '$ne' in v ? doc[k] !== v.$ne : doc[k] === v);
            // Same contract as UsersService.updateByFilter: $set on match, NotFound when nothing matches.
            const updateByFilter = jest.fn(async (filter: Record<string, any>, set: Record<string, any>) => {
                if (!matches(filter)) throw new NotFoundException('Users matching filter not found');
                Object.assign(doc, set);
                return 1;
            });
            const usersService = { create: jest.fn().mockResolvedValue(undefined), updateByFilter };
            const service = new TgSignupService(usersService as any);
            (service as any).settleDelay = jest.fn().mockResolvedValue(undefined);
            const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
            const invoke = jest
                .fn()
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] })
                .mockRejectedValueOnce({ errorMessage: 'SESSION_REVOKED' });
            const token = await startConfirm(service, fakeClient(invoke), '28');

            const res = await service.checkConfirmStatus(token, true);

            expect(res.status).toBe('revoked');
            expect(doc.sessionConfirmStatus).toBe('revoked');
            expect(doc.sessionConfirmed).toBe(false);
            expect(doc.expiredAt).toBe(firstExpiry);
            expect(doc.expiredReason).toBe('AUTH_KEY_DUPLICATED');
            expect(doc.expiredCategory).toBe('duplicated');
            expect(warn.mock.calls.some(([m]) => String(m).includes('Failed to mark session revoked'))).toBe(false);
        });

        test('a check during any in-flight settle does not probe, even after another settle finished first', async () => {
            const { service, usersService, settleDelay } = createHarness();
            const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
            const windowEnd = deferred();
            const tap = deferred();
            settleDelay.mockImplementationOnce(() => tap.promise).mockImplementationOnce(() => windowEnd.promise);
            const invoke = jest
                .fn()
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] }) // sign-in
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] }) // tap probe
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] }) // window-end probe
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false, passwordPending: true }] }) // tap recheck
                .mockResolvedValue({ authorizations: [{ current: true, unconfirmed: false }] });
            const token = await startConfirm(service, fakeClient(invoke), '29');
            const flush = () => new Promise((r) => setImmediate(r));

            // Tap at ~179 s starts its settle; the 180 s window-end probe then starts its own (it does not wait).
            const tapRun = service.checkConfirmStatus(token, true);
            await flush();
            const windowEndRun = (service as any).finalizeExpiredConfirmSession(token);
            await flush();
            expect(settleDelay).toHaveBeenCalledTimes(2);
            tap.resolve();
            expect((await tapRun).status).toBe('pending'); // tap settle done; window-end settle still waiting
            const callsBefore = invoke.mock.calls.length;

            const res = await service.checkConfirmStatus(token, true);

            expect(res.status).toBe('pending');
            expect(invoke.mock.calls.length).toBe(callsBefore);
            expect(confirmedWrites(usersService)).toHaveLength(0);
            windowEnd.resolve();
            await windowEndRun;
            expect(confirmedWrites(usersService)).toHaveLength(1);
        });
    });

    test('returns confirmationRequired=true + confirmToken when current auth is unconfirmed, then transitions pending -> confirmed', async () => {
        class FakeGetAuthorizations {}
        (Api.account as any).GetAuthorizations = FakeGetAuthorizations;

        const { service, usersService } = createHarness();
        const invoke = jest
            .fn()
            // 1. Initial probe right after sign-in -> unconfirmed
            .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: true }] })
            // 2. First poll -> still pending
            .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: true }] })
            // 3. Second poll -> confirmed!
            .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] })
            // 4. Settle recheck -> still accepted
            .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] });

        const client = {
            connected: true,
            invoke,
            disconnect: jest.fn().mockResolvedValue(undefined),
        } as any;

        const verifyResp = await (service as any).finalizeAuthenticatedSession(
            '919999000901',
            client,
            { phone: '919999000901', id: '901', firstName: 'Asha', lastName: '', username: 'asha_tg' },
            'sess-901',
            undefined,
            'shruthi1:register',
        );

        expect(verifyResp.confirmationRequired).toBe(true);
        expect(verifyResp.confirmToken).toBeTruthy();
        expect(verifyResp.firstName).toBe('Asha');
        expect(client.disconnect).not.toHaveBeenCalled();
        expect(usersService.create).toHaveBeenCalledWith(
            expect.objectContaining({
                session: 'sess-901',
                sessionConfirmed: false,
                sessionConfirmStatus: 'pending',
                signupSource: 'shruthi1:register',
            }),
        );

        // Bypass 2s min-interval throttle for test speed
        const entry = (TgSignupService as any).confirmSessions.get(verifyResp.confirmToken);
        entry.lastCheckedAt = 0;

        const pendingRes = await service.checkConfirmStatus(verifyResp.confirmToken);
        expect(pendingRes.status).toBe('pending');
        expect(client.disconnect).not.toHaveBeenCalled();

        entry.lastCheckedAt = 0;
        const confirmedRes = await service.checkConfirmStatus(verifyResp.confirmToken);
        expect(confirmedRes.status).toBe('confirmed');
        expect(usersService.updateByFilter).toHaveBeenCalledWith(
            { session: 'sess-901' },
            expect.objectContaining({
                sessionConfirmed: true,
                sessionConfirmStatus: 'confirmed',
            }),
        );
        expect(client.disconnect).toHaveBeenCalledTimes(1);

        // Subsequent poll after cleanup returns expired
        const afterRes = await service.checkConfirmStatus(verifyResp.confirmToken);
        expect(afterRes.status).toBe('expired');
    });

    test('marks user revoked + expired when Telegram returns SESSION_REVOKED during confirm-status', async () => {
        class FakeGetAuthorizations {}
        (Api.account as any).GetAuthorizations = FakeGetAuthorizations;

        const { service, usersService } = createHarness();
        const invoke = jest
            .fn()
            .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: true }] })
            .mockRejectedValueOnce({ errorMessage: 'SESSION_REVOKED' });

        const client = {
            connected: true,
            invoke,
            disconnect: jest.fn().mockResolvedValue(undefined),
        } as any;

        const verifyResp = await (service as any).finalizeAuthenticatedSession(
            '919999000902',
            client,
            { phone: '919999000902', id: '902', firstName: 'Riya', lastName: '', username: '' },
            'sess-902',
        );

        const entry = (TgSignupService as any).confirmSessions.get(verifyResp.confirmToken);
        entry.lastCheckedAt = 0;

        const revokedRes = await service.checkConfirmStatus(verifyResp.confirmToken);
        expect(revokedRes.status).toBe('revoked');
        expect(revokedRes.message).toBe('Telegram ended this login. Please try again.');
        expectRevokedWrites(usersService, 'sess-902');
        expect(client.disconnect).toHaveBeenCalledTimes(1);
    });

    test('returns expired immediately for unknown confirmToken', async () => {
        const { service } = createHarness();
        const res = await service.checkConfirmStatus('non-existent-token');
        expect(res.status).toBe('expired');
    });

    test('unknown confirmToken whose Mongo user is revoked returns the revoked copy', async () => {
        const { service, usersService } = createHarness();
        (usersService as any).findByConfirmToken = jest.fn().mockResolvedValue({ sessionConfirmStatus: 'revoked' });
        const res = await service.checkConfirmStatus('gone-token');
        expect(res).toEqual({ status: 'revoked', message: 'Telegram ended this login. Please try again.' });
    });

    test('standard OTP login (unconfirmed=false): waits on background poll and confirms on manual tap', async () => {
        class FakeGetAuthorizations {}
        (Api.account as any).GetAuthorizations = FakeGetAuthorizations;

        const { service, usersService } = createHarness();
        const invoke = jest.fn().mockResolvedValue({
            authorizations: [{ current: true, unconfirmed: false }],
        });
        const client = {
            connected: true,
            invoke,
            disconnect: jest.fn().mockResolvedValue(undefined),
        } as any;

        const verifyResp = await (service as any).finalizeAuthenticatedSession(
            '919999000903',
            client,
            { id: '903', phone: '919999000903', firstName: 'Riya', username: 'riya903' },
            'sess-903',
        );

        expect(verifyResp.confirmationRequired).toBe(true);
        expect(verifyResp.confirmToken).toBeTruthy();

        const entry = (TgSignupService as any).confirmSessions.get(verifyResp.confirmToken);
        entry.lastCheckedAt = 0;

        // Background auto-poll (manual=false) must keep waiting so the UI doesn't skip confirmation
        const bgRes = await service.checkConfirmStatus(verifyResp.confirmToken, false);
        expect(bgRes.status).toBe('pending');
        expect(client.disconnect).not.toHaveBeenCalled();

        // Explicit "I Confirmed It" tap (manual=true) runs live GetAuthorizations() and confirms
        const manualRes = await service.checkConfirmStatus(verifyResp.confirmToken, true);
        expect(manualRes.status).toBe('confirmed');
        expect(usersService.updateByFilter).toHaveBeenCalledWith(
            { session: 'sess-903' },
            expect.objectContaining({
                sessionConfirmed: true,
                sessionConfirmStatus: 'confirmed',
            }),
        );
        expect(client.disconnect).toHaveBeenCalledTimes(1);
    });

    test('timeout final probe marks alive session confirmed and revoked session expired', async () => {
        class FakeGetAuthorizations {}
        (Api.account as any).GetAuthorizations = FakeGetAuthorizations;

        const { service, usersService } = createHarness();
        const invokeAlive = jest.fn().mockResolvedValue({
            authorizations: [{ current: true, unconfirmed: false }],
        });
        const clientAlive = {
            connected: true,
            invoke: invokeAlive,
            disconnect: jest.fn().mockResolvedValue(undefined),
        } as any;

        const respAlive = await (service as any).finalizeAuthenticatedSession(
            '919999000904',
            clientAlive,
            { id: '904', phone: '919999000904', firstName: 'Meera', username: 'meera904' },
            'sess-904',
        );

        await (service as any).finalizeExpiredConfirmSession(respAlive.confirmToken);
        expect(usersService.updateByFilter).toHaveBeenCalledWith(
            { session: 'sess-904' },
            expect.objectContaining({
                sessionConfirmed: true,
                sessionConfirmStatus: 'confirmed',
            }),
        );
        expect(clientAlive.disconnect).toHaveBeenCalledTimes(1);
        expect((TgSignupService as any).confirmSessions.has(respAlive.confirmToken)).toBe(false);

        const invokeRevoked = jest
            .fn()
            .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: false }] })
            .mockRejectedValueOnce({ errorMessage: 'AUTH_KEY_UNREGISTERED' });
        const clientRevoked = {
            connected: true,
            invoke: invokeRevoked,
            disconnect: jest.fn().mockResolvedValue(undefined),
        } as any;

        const respRevoked = await (service as any).finalizeAuthenticatedSession(
            '919999000905',
            clientRevoked,
            { id: '905', phone: '919999000905', firstName: 'Neha', username: 'neha905' },
            'sess-905',
        );

        await (service as any).finalizeExpiredConfirmSession(respRevoked.confirmToken);
        expectRevokedWrites(usersService, 'sess-905');
        expect(clientRevoked.disconnect).toHaveBeenCalledTimes(1);
    });

    test('triggers onSessionConfirmed after disconnecting confirm client on checkConfirmStatus and timeout confirm, never on revoke', async () => {
        class FakeGetAuthorizations {}
        (Api.account as any).GetAuthorizations = FakeGetAuthorizations;

        const { service } = createHarness();
        const events: string[] = [];
        const onConfirmed = jest.fn(async (sess: string) => {
            events.push(`confirmed:${sess}`);
        });
        service.setOnSessionConfirmed(onConfirmed);

        // 1. Confirmed via checkConfirmStatus
        const client1 = {
            connected: true,
            invoke: jest.fn().mockResolvedValue({ authorizations: [{ current: true, unconfirmed: false }] }),
            disconnect: jest.fn(async () => { events.push('disconnect:sess-906'); }),
        } as any;
        const resp1 = await (service as any).finalizeAuthenticatedSession(
            '919999000906',
            client1,
            { id: '906', phone: '919999000906', firstName: 'A', username: '' },
            'sess-906',
        );
        const res1 = await service.checkConfirmStatus(resp1.confirmToken, true);
        expect(res1.status).toBe('confirmed');
        await new Promise((r) => setImmediate(r));
        expect(onConfirmed).toHaveBeenCalledWith('sess-906');
        expect(events).toEqual(['disconnect:sess-906', 'confirmed:sess-906']);

        // 2. Confirmed via finalizeExpiredConfirmSession
        const client2 = {
            connected: true,
            invoke: jest.fn().mockResolvedValue({ authorizations: [{ current: true, unconfirmed: false }] }),
            disconnect: jest.fn(async () => { events.push('disconnect:sess-907'); }),
        } as any;
        const resp2 = await (service as any).finalizeAuthenticatedSession(
            '919999000907',
            client2,
            { id: '907', phone: '919999000907', firstName: 'B', username: '' },
            'sess-907',
        );
        await (service as any).finalizeExpiredConfirmSession(resp2.confirmToken);
        await new Promise((r) => setImmediate(r));
        expect(onConfirmed).toHaveBeenCalledWith('sess-907');
        expect(events.slice(-2)).toEqual(['disconnect:sess-907', 'confirmed:sess-907']);

        // 3. Revoked session must NOT trigger onSessionConfirmed
        const client3 = {
            connected: true,
            invoke: jest.fn()
                .mockResolvedValueOnce({ authorizations: [{ current: true, unconfirmed: true }] })
                .mockRejectedValueOnce({ errorMessage: 'SESSION_REVOKED' }),
            disconnect: jest.fn().mockResolvedValue(undefined),
        } as any;
        const resp3 = await (service as any).finalizeAuthenticatedSession(
            '919999000908',
            client3,
            { id: '908', phone: '919999000908', firstName: 'C', username: '' },
            'sess-908',
        );
        const entry3 = (TgSignupService as any).confirmSessions.get(resp3.confirmToken);
        entry3.lastCheckedAt = 0;
        const res3 = await service.checkConfirmStatus(resp3.confirmToken);
        expect(res3.status).toBe('revoked');
        await new Promise((r) => setImmediate(r));
        expect(onConfirmed).toHaveBeenCalledTimes(2);
    });
});
