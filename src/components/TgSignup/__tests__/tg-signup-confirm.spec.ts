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
        return { service, usersService };
    }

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
        expect(usersService.updateByFilter).toHaveBeenCalledWith(
            { session: 'sess-902' },
            expect.objectContaining({
                sessionConfirmed: false,
                sessionConfirmStatus: 'revoked',
                expired: true,
            }),
        );
        expect(client.disconnect).toHaveBeenCalledTimes(1);
    });

    test('returns expired immediately for unknown confirmToken', async () => {
        const { service } = createHarness();
        const res = await service.checkConfirmStatus('non-existent-token');
        expect(res.status).toBe('expired');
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
        expect(usersService.updateByFilter).toHaveBeenCalledWith(
            { session: 'sess-905' },
            expect.objectContaining({
                sessionConfirmed: false,
                sessionConfirmStatus: 'revoked',
                expired: true,
            }),
        );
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
