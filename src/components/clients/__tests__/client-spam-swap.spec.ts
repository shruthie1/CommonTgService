import { ClientService } from '../client.service';
import { BufferClientSchema, buildSpamEligibleFilter } from '../../buffer-clients/schemas/buffer-client.schema';
import { ClientHelperUtils } from '../../shared/client-helper.utils';

/** clientChannels (per-client channels, 2026-12-07): no owners in these worlds. */
const NO_CHANNEL_OWNERS = { find: () => ({ toArray: async () => [] }) };

jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(() => Promise.resolve({ ok: true })) }));
jest.mock('../../../utils/bot-notice', () => ({ sendBotNotice: jest.fn(() => Promise.resolve({ sent: true })) }));
jest.mock('../../Telegram/utils/connection-manager', () => ({
  connectionManager: { getClient: jest.fn(), unregisterClient: jest.fn(), hasClient: jest.fn(), getClientState: jest.fn() },
}));
const mockProbe = jest.fn();
jest.mock('../../Telegram/utils/spambot-probe', () => ({
  ...jest.requireActual('../../Telegram/utils/spambot-probe'),
  probeSpamBot: (...a: any[]) => mockProbe(...a),
}));

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('spam-aware setupClient swap', () => {
  let bufferClientService: any;
  let usersService: any;
  let leases: any;

  function makeService() {
    const existingClient = { clientId: 'c1', mobile: '911', session: 'main-session', username: 'u' };
    const clientModel = {
      findOne: jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue(existingClient) }) }),
      db: { collection: jest.fn((name: string) => (name === 'clientChannels' ? NO_CHANNEL_OWNERS : leases)) },
    };
    const svc = new ClientService(
      clientModel as any,
      { setActiveClientSetup: jest.fn(), clearActiveClientSetup: jest.fn(), getActiveClientSetup: jest.fn(), getActiveClientSetupMobiles: jest.fn(() => []) } as any,
      bufferClientService,
      usersService,
    );
    (svc as any).isInitialized = true;
    jest.spyOn(svc as any, 'updateClientSession').mockResolvedValue(undefined);
    return svc;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    bufferClientService = {
      executeQuery: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
      createOrUpdate: jest.fn().mockResolvedValue({}),
      findOne: jest.fn(),
      getOrEnsureDistinctUsersBackupSession: jest.fn(async (mobile: string) => ({ tgId: `tg-${mobile}`, mobile, session: `backup-${mobile}` })),
    };
    // Every candidate has a live, distinct users backup unless a test says otherwise.
    usersService = {
      search: jest.fn(), update: jest.fn(), expireAccount: jest.fn(),
      findByMobileAnyStatus: jest.fn(async (mobile: string) => [{ tgId: `tg-${mobile}`, mobile, session: `backup-${mobile}`, twoFA: true }]),
    };
    leases = {
      findOne: jest.fn(async () => null),
      updateOne: jest.fn(async () => ({ matchedCount: 1 })),
      findOneAndUpdate: jest.fn(async (): Promise<any> => ({ holder: null, fence: 0 })),
    };
  });

  const cand = (mobile: string, extra: Record<string, unknown> = {}) => ({
    mobile, session: `s-${mobile}`, availableDate: '2026-10-01', ...extra,
  });

  // Codex review 2026-11-30: a candidate without a live backup is probed on its pool key under a CMS lease.
  describe('probe without a live backup', () => {
    test('no live backup: SpamBot probe on the pool key, under a cms lease that is released after', async () => {
      usersService.findByMobileAnyStatus.mockResolvedValue([{ tgId: 't', mobile: '9190001001', session: 'dead', expired: true, twoFA: true }]);
      mockProbe.mockResolvedValueOnce({ status: 'free', limitedUntil: null });
      const got = await (makeService() as any).findSafeSetupBufferCandidate([cand('9190001001')], 'main-session');
      expect(got).toEqual(expect.objectContaining({ mobile: '9190001001', backupUser: null }));
      expect(mockProbe).toHaveBeenCalledWith('9190001001', expect.objectContaining({ session: 's-9190001001' }));
      expect(leases.findOneAndUpdate).toHaveBeenCalledTimes(1);
      const released = leases.updateOne.mock.calls.some(([, u]: any[]) => Array.isArray(u) && u[0].$set.holder === null);
      expect(released).toBe(true);
    });

    // HIGH-2 hotfix 2026-11-30: a timed-out connect may still land; the lease is kept until it settled.
    test('connect timeout with a pending connect: lease released only after it settled', async () => {
      usersService.findByMobileAnyStatus.mockResolvedValue([{ tgId: 't', mobile: '9190001004', session: 'dead', expired: true, twoFA: true }]);
      let settle!: () => void;
      const settled = new Promise<void>((r) => { settle = r; });
      mockProbe.mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, connectFailed: true, error: 'connect timed out', settled });
      const released = () => leases.updateOne.mock.calls.some(([, u]: any[]) => Array.isArray(u) && u[0].$set.holder === null);
      const got = await (makeService() as any).findSafeSetupBufferCandidate([cand('9190001004')], 'main-session');
      expect(got).toBeNull();
      expect(released()).toBe(false);
      settle();
      await settled;
      await new Promise((r) => setImmediate(r));
      expect(released()).toBe(true);
    });

    test('codex b2-r4: late connect settled but its teardown is unverified: lease abandoned, never released', async () => {
      const { connectionManager } = jest.requireMock('../../Telegram/utils/connection-manager');
      connectionManager.takeTeardownFailure = jest.fn(() => true);
      try {
        usersService.findByMobileAnyStatus.mockResolvedValue([{ tgId: 't', mobile: '9190001006', session: 'dead', expired: true, twoFA: true }]);
        let settle!: () => void;
        const settled = new Promise<void>((r) => { settle = r; });
        mockProbe.mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, connectFailed: true, error: 'connect timed out', settled });
        const released = () => leases.updateOne.mock.calls.some(([, u]: any[]) => Array.isArray(u) && u[0].$set.holder === null);
        await (makeService() as any).findSafeSetupBufferCandidate([cand('9190001006')], 'main-session');
        settle();
        await settled;
        await new Promise((r) => setImmediate(r));
        expect(connectionManager.takeTeardownFailure).toHaveBeenCalledWith('9190001006');
        expect(released()).toBe(false);
      } finally {
        delete connectionManager.takeTeardownFailure;
      }
    });

    test('lease lost while a timed-out connect is pending: the connection is torn down at once', async () => {
      jest.useFakeTimers();
      try {
        const { connectionManager } = jest.requireMock('../../Telegram/utils/connection-manager');
        usersService.findByMobileAnyStatus.mockResolvedValue([{ tgId: 't', mobile: '9190001005', session: 'dead', expired: true, twoFA: true }]);
        leases.updateOne.mockResolvedValue({ matchedCount: 0 }); // every renewal matches nothing: lease lost
        const settled = new Promise<void>(() => undefined); // the late connect never settles
        mockProbe.mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, connectFailed: true, error: 'connect timed out', settled });
        await (makeService() as any).findSafeSetupBufferCandidate([cand('9190001005')], 'main-session');
        expect(connectionManager.unregisterClient).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(61_000);
        expect(connectionManager.unregisterClient).toHaveBeenCalledWith('9190001005');
      } finally {
        jest.useRealTimers();
      }
    });

    test('pool key held by another holder: not probed, not picked, retry flagged', async () => {
      usersService.findByMobileAnyStatus.mockResolvedValue([{ tgId: 't', mobile: '9190001002', session: 'dead', expired: true, twoFA: true }]);
      leases.findOneAndUpdate.mockResolvedValue(null);
      const svc = makeService() as any;
      const got = await svc.findSafeSetupBufferCandidate([cand('9190001002')], 'main-session');
      expect(got).toBeNull();
      expect(mockProbe).not.toHaveBeenCalled();
    });

    test('live backup: the probe keeps the default users session (no explicit session, no lease)', async () => {
      mockProbe.mockResolvedValueOnce({ status: 'free', limitedUntil: null });
      await (makeService() as any).findSafeSetupBufferCandidate([cand('9190001003')], 'main-session');
      expect(mockProbe.mock.calls[0][1]).not.toHaveProperty('session');
      expect(leases.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('picker query', () => {
    test('due and permanent-future queries both exclude harsh and future-limited accounts', async () => {
      bufferClientService.executeQuery.mockResolvedValue([]);
      await (makeService() as any).handleSetupClient('c1', { days: 0, archiveOld: false, formalities: false, reason: 'FROZEN_METHOD_INVALID' });

      // Calls 1-2 are tier 1 (due + permanent-future). A dead reason then scans the degraded tiers
      // 3 and 4 (calls 3-4), which deliberately select limited / harsh accounts (degraded-swap spec).
      expect(bufferClientService.executeQuery).toHaveBeenCalledTimes(4);
      for (const [query] of bufferClientService.executeQuery.mock.calls.slice(0, 2)) {
        const [notHarsh, notLimited] = query.$and;
        expect(notHarsh.$or).toEqual(expect.arrayContaining([
          { spamStatus: { $ne: 'harsh' } }, { spamCheckedAt: { $lte: expect.any(Date) } },
        ]));
        expect(notLimited.$or).toEqual(expect.arrayContaining([
          { limitedUntil: { $exists: false } }, { limitedUntil: null }, { limitedUntil: { $lte: expect.any(Date) } },
        ]));
      }
    });

    test('filter keeps accounts without spam fields eligible (shape)', () => {
      const f = buildSpamEligibleFilter(new Date('2026-10-10T00:00:00Z'));
      expect(JSON.stringify(f)).toContain('"$exists":false');
    });
  });

  describe('probe before swap', () => {
    test('limited candidate is skipped, persisted with pushed availableDate, next candidate used', async () => {
      const until = new Date(Date.now() + 3 * DAY);
      mockProbe
        .mockResolvedValueOnce({ status: 'limited', limitedUntil: until })
        .mockResolvedValueOnce({ status: 'free', limitedUntil: null });
      const got = await (makeService() as any).findSafeSetupBufferCandidate([cand('901'), cand('902')], 'main-session');

      expect(got.mobile).toBe('902');
      expect(bufferClientService.update).toHaveBeenNthCalledWith(1, '901', expect.objectContaining({
        spamStatus: 'limited', limitedUntil: until, spamCheckSource: 'cms-probe',
        spamCheckedAt: expect.any(Date), availableDate: until.toISOString().slice(0, 10),
      }), { accountHealthBy: 'cms:swap-probe' });
      expect(bufferClientService.update).toHaveBeenNthCalledWith(2, '902', expect.objectContaining({
        spamStatus: 'free', limitedUntil: null, spamCheckSource: 'cms-probe',
      }), { accountHealthBy: 'cms:swap-probe' });
    });

    test('harsh candidate is skipped and persisted without touching availableDate', async () => {
      mockProbe.mockResolvedValueOnce({ status: 'harsh', limitedUntil: null });
      const got = await (makeService() as any).findSafeSetupBufferCandidate([cand('903')], 'main-session');
      expect(got).toBeNull();
      const patch = bufferClientService.update.mock.calls[0][1];
      expect(patch).toMatchObject({ spamStatus: 'harsh', limitedUntil: null });
      expect(patch).not.toHaveProperty('availableDate');
    });

    test('unknown probe result allows the candidate and persists nothing', async () => {
      mockProbe.mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, error: 'timeout' });
      const got = await (makeService() as any).findSafeSetupBufferCandidate([cand('904')], 'main-session');
      expect(got.mobile).toBe('904');
      expect(bufferClientService.update).not.toHaveBeenCalled();
    });

    test('fresh free (<6h) is not re-probed; stale free (>6h) is', async () => {
      const svc = makeService() as any;
      const fresh = cand('905', { spamStatus: 'free', spamCheckedAt: new Date(Date.now() - 1 * HOUR) });
      expect((await svc.findSafeSetupBufferCandidate([fresh], 'main-session')).mobile).toBe('905');
      expect(mockProbe).not.toHaveBeenCalled();

      mockProbe.mockResolvedValueOnce({ status: 'free', limitedUntil: null });
      const stale = cand('906', { spamStatus: 'free', spamCheckedAt: new Date(Date.now() - 7 * HOUR) });
      expect((await svc.findSafeSetupBufferCandidate([stale], 'main-session')).mobile).toBe('906');
      expect(mockProbe).toHaveBeenCalledTimes(1);
    });

    test('at most 3 probes per setup request; the budget is shared across due and fallback scans', async () => {
      mockProbe.mockResolvedValue({ status: 'limited', limitedUntil: new Date(Date.now() + DAY) });
      const svc = makeService() as any;
      const budget = { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [] };
      const got = await svc.findSafeSetupBufferCandidate(
        ['1', '2', '3', '4', '5'].map((n) => cand(`91${n}`)), 'main-session', budget,
      );
      expect(got).toBeNull();
      expect(mockProbe).toHaveBeenCalledTimes(3);
      expect(budget.remaining).toBe(0);
    });

    test('stale harsh (>30d) candidate is re-probed like any non-fresh-free account', async () => {
      mockProbe.mockResolvedValueOnce({ status: 'free', limitedUntil: null });
      const stale = cand('920', { spamStatus: 'harsh', spamCheckedAt: new Date(Date.now() - 31 * DAY) });
      expect((await (makeService() as any).findSafeSetupBufferCandidate([stale], 'main-session')).mobile).toBe('920');
      expect(mockProbe).toHaveBeenCalledTimes(1);
      expect(bufferClientService.update).toHaveBeenCalledWith('920', expect.objectContaining({ spamStatus: 'free' }), { accountHealthBy: 'cms:swap-probe' });
    });

    test('connect-failed probe rejects the candidate', async () => {
      mockProbe.mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, connectFailed: true, error: 'connect timed out' });
      const budget = { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [] as string[] };
      const got = await (makeService() as any).findSafeSetupBufferCandidate([cand('921')], 'main-session', budget);
      expect(got).toBeNull();
      expect(budget.skipped).toEqual(['921 connect failed']);
      const tomorrow = ClientHelperUtils.toDateString(Date.now() + 24 * 60 * 60 * 1000);
      expect(bufferClientService.update).toHaveBeenCalledWith('921', { availableDate: tomorrow });
    });

    test('REVIEW B3: a probe that could not message SpamBot (PEER_FLOOD) rejects the candidate', async () => {
      mockProbe.mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, sendFailed: true, error: 'PEER_FLOOD' });
      const budget = { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [] as string[] };
      expect(await (makeService() as any).findSafeSetupBufferCandidate([cand('922')], 'main-session', budget)).toBeNull();
      expect(budget.skipped).toEqual(['922 probe failed: PEER_FLOOD']);
      const tomorrow = ClientHelperUtils.toDateString(Date.now() + 24 * 60 * 60 * 1000);
      expect(bufferClientService.update).toHaveBeenCalledWith('922', { availableDate: tomorrow });
    });

    test('REVIEW B1/B2: a busy candidate is skipped without spending budget and flags a retry', async () => {
      mockProbe
        .mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, busy: true, error: 'connection in use by another flow' })
        .mockResolvedValueOnce({ status: 'free', limitedUntil: null });
      const budget: any = { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [] as string[] };
      const got = await (makeService() as any).findSafeSetupBufferCandidate([cand('923'), cand('924')], 'main-session', budget);
      expect(got.mobile).toBe('924');
      expect(budget.remaining).toBe(2); // only the real probe counted
      expect(budget.moreCandidatesPending).toBe(true);
      expect(budget.skipped).toEqual(['923 busy (not probed)']);
    });

    test('REVIEW F: each probe is capped to the remaining request budget; none starts with under 8s left', async () => {
      mockProbe.mockResolvedValue({ status: 'free', limitedUntil: null });
      const svc = makeService() as any;
      const partly: any = { clientId: 'c1', remaining: 3, spentMs: 30_000, skipped: [] as string[] };
      await svc.findSafeSetupBufferCandidate([cand('925')], 'main-session', partly);
      expect(mockProbe).toHaveBeenCalledWith('925', { totalTimeoutMs: 15_000 });
      const nearlySpent: any = { clientId: 'c1', remaining: 3, spentMs: 40_000, skipped: [] as string[] };
      expect(await svc.findSafeSetupBufferCandidate([cand('926')], 'main-session', nearlySpent)).toBeNull();
      expect(mockProbe).toHaveBeenCalledTimes(1);
      expect(nearlySpent.moreCandidatesPending).toBe(true);
    });

    test('exhausted budget with unprobed candidates -> no_candidate + moreCandidatesPending, no swap', async () => {
      bufferClientService.executeQuery.mockResolvedValue(['1', '2', '3', '4'].map((n) => cand(`93${n}`)));
      mockProbe.mockResolvedValue({ status: 'limited', limitedUntil: new Date(Date.now() + DAY) });
      const svc = makeService() as any;
      const res = await svc.handleSetupClient('c1', { days: 0, archiveOld: false, formalities: false, reason: 'x' });
      expect(mockProbe).toHaveBeenCalledTimes(3);
      expect(res).toMatchObject({ status: 'no_candidate', swapped: false, moreCandidatesPending: true });
      expect(res.message).toMatch(/more unprobed candidates remain/);
    });

    test('no pending flag when every candidate was probed', async () => {
      bufferClientService.executeQuery.mockResolvedValue([cand('941')]);
      mockProbe.mockResolvedValue({ status: 'harsh', limitedUntil: null });
      const res = await (makeService() as any).handleSetupClient('c1', { days: 0, archiveOld: false, formalities: false, reason: 'x' });
      expect(res.status).toBe('no_candidate');
      expect(res.moreCandidatesPending).toBeUndefined();
    });

    test('permanent fallback scan has its own probe budget (due-scan exhaustion does not starve it)', async () => {
      const due = ['1', '2', '3', '4'].map((n) => cand(`95${n}`));
      const future = [cand('961')];
      bufferClientService.executeQuery.mockResolvedValueOnce(due).mockResolvedValueOnce(future);
      mockProbe.mockImplementation(async (m: string) =>
        m === '961' ? { status: 'free', limitedUntil: null } : { status: 'limited', limitedUntil: new Date(Date.now() + DAY) });
      const svc = makeService() as any;
      svc.telegramService.setActiveClientSetup = jest.fn();
      const { connectionManager } = jest.requireMock('../../Telegram/utils/connection-manager');
      connectionManager.getClient.mockResolvedValue({});
      const retire = jest.spyOn(svc, 'retireReplacedMobile').mockResolvedValue(undefined);

      const res = await svc.handleSetupClient('c1', { days: 0, archiveOld: false, formalities: false, reason: 'FROZEN_METHOD_INVALID' });

      expect(mockProbe).toHaveBeenCalledTimes(4); // 3 due + 1 fallback
      expect(mockProbe).toHaveBeenLastCalledWith('961', { totalTimeoutMs: 25_000 });
      expect(res).toMatchObject({ status: 'swapped', newMobile: '961', usedFutureAvailableFallback: true });
      expect(retire).not.toHaveBeenCalled();
    });

    test('skipped candidates are reported in the Swap started notification', async () => {
      const { sendBotNotice } = jest.requireMock('../../../utils/bot-notice');
      bufferClientService.executeQuery.mockResolvedValue([cand('907'), cand('908')]);
      mockProbe
        .mockResolvedValueOnce({ status: 'limited', limitedUntil: new Date('2099-01-02T10:00:00Z') })
        .mockResolvedValueOnce({ status: 'free', limitedUntil: null });
      const svc = makeService() as any;
      (svc as any).telegramService.setActiveClientSetup = jest.fn();
      const { connectionManager } = jest.requireMock('../../Telegram/utils/connection-manager');
      connectionManager.getClient.mockResolvedValue({});

      const res = await svc.handleSetupClient('c1', { days: 0, archiveOld: false, formalities: false, reason: 'x' });

      expect(res).toMatchObject({ status: 'swapped', newMobile: '908' });
      const started = (sendBotNotice as jest.Mock).mock.calls.map((c) => c[1]).find((n) => n.title === 'Swap started');
      expect(started.fields).toEqual(expect.arrayContaining([{ label: 'Client ID', value: 'c1' }, { label: 'New mobile', value: '908' }]));
      expect(started.tables).toEqual([
        { title: 'Skipped: SpamBot', columns: ['Mobile', 'Reason'], rows: [['907', 'limited until 2099-01-02 10:00 UTC']] },
      ]);
    });
  });

  describe('returnOldClientToBufferPool', () => {
    const oldClient = { clientId: 'c1', session: 'old-session' } as any;
    const oldUser = { tgId: 'tg-old' } as any;

    function releaseService(bufferDoc: any) {
      bufferClientService.findOne.mockResolvedValue(bufferDoc);
      const svc = makeService() as any;
      jest.spyOn(svc, 'assertDistinctUserBackupSession').mockResolvedValue({});
      return svc;
    }

    test('limited account returns with availableDate at limitedUntil when later than now+days; spam fields not written', async () => {
      const until = new Date(Date.now() + 20 * DAY);
      const svc = releaseService({ channels: 300, spamStatus: 'limited', limitedUntil: until });
      await svc.returnOldClientToBufferPool(oldClient, oldUser, '911', 5);
      const dto = bufferClientService.createOrUpdate.mock.calls[0][1];
      expect(dto.availableDate).toBe(until.toISOString().slice(0, 10));
      for (const k of ['spamStatus', 'limitedUntil', 'spamCheckedAt', 'spamCheckSource']) expect(dto).not.toHaveProperty(k);
    });

    test('earlier limitedUntil, harsh, or no spam data keep the normal now+days date', async () => {
      const expected = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10);
      for (const doc of [
        { channels: 300, spamStatus: 'limited', limitedUntil: new Date(Date.now() + DAY) },
        { channels: 300, spamStatus: 'harsh', limitedUntil: null },
        { channels: 300 },
        null,
      ]) {
        bufferClientService.createOrUpdate.mockClear();
        await releaseService(doc).returnOldClientToBufferPool(oldClient, oldUser, '911', 5);
        const dto = bufferClientService.createOrUpdate.mock.calls[0][1];
        expect(dto.availableDate).toBe(expected);
        expect(dto).not.toHaveProperty('spamStatus');
      }
    });

    test('PENDING 24-5: the returned buffer doc (with its live session) is never logged; only identifiers are', async () => {
      const liveSession = '1' + 'BQANOTEuMTA4LjU2LjE0MAG7'.repeat(15);
      const svc = releaseService({ channels: 300 });
      bufferClientService.createOrUpdate.mockResolvedValue({ mobile: '911', clientId: 'c1', session: liveSession, status: 'active' });
      const logSpy = jest.spyOn(svc.logger, 'log');
      await svc.returnOldClientToBufferPool(oldClient, oldUser, '911', 5);
      const logged = JSON.stringify(logSpy.mock.calls);
      expect(logSpy.mock.calls.some((args: unknown[]) => String(args[0]).includes('returned to buffer pool'))).toBe(true);
      expect(logged).not.toContain(liveSession);
      expect(logged).not.toContain('"session"');
      expect(logged).toContain('911');
    });
  });

  describe('retireReplacedMobile idempotency (PENDING 24-6)', () => {
    function retireService(users: any[], bufferDoc: any) {
      bufferClientService.findOne.mockResolvedValue(bufferDoc);
      const svc = makeService() as any;
      svc.usersService.findByMobileAnyStatus = jest.fn().mockResolvedValue(users);
      // No promoteClients row (isAlreadyRetired also checks it; see cutover-revalidation.spec.ts).
      svc.clientModel.db = { collection: jest.fn((name: string) => (name === 'clientChannels' ? NO_CHANNEL_OWNERS : { findOne: jest.fn().mockResolvedValue(null) })) };
      jest.spyOn(svc, 'notify').mockResolvedValue(undefined);
      return svc;
    }

    test('expired user docs + inactive buffer: not expired or announced again', async () => {
      const svc = retireService([{ mobile: '911', expired: true }], { mobile: '911', status: 'inactive' });
      await svc.retireReplacedMobile('911', 'USER_DEACTIVATED_BAN');
      expect(svc.usersService.expireAccount).not.toHaveBeenCalled();
      expect(svc.notify).not.toHaveBeenCalled();
    });

    test('no user docs (orphaned pool record) whose buffer row is already inactive: retired once, not on every caller retry', async () => {
      const svc = retireService([], { mobile: '911', status: 'inactive' });
      await svc.retireReplacedMobile('911', 'USER_DEACTIVATED_BAN');
      await svc.retireReplacedMobile('911', 'USER_DEACTIVATED_BAN');
      expect(svc.usersService.expireAccount).not.toHaveBeenCalled();
      expect(svc.notify).not.toHaveBeenCalled();
    });

    test('no user docs and an active buffer row: retired (buffer still selectable)', async () => {
      const svc = retireService([], { mobile: '911', status: 'active' });
      await svc.retireReplacedMobile('911', 'USER_DEACTIVATED_BAN');
      expect(svc.usersService.expireAccount).toHaveBeenCalledTimes(1);
      expect(svc.notify).toHaveBeenCalledTimes(1);
    });

    test('no user docs and no buffer row: retired (cannot prove a previous retire)', async () => {
      const svc = retireService([], null);
      await svc.retireReplacedMobile('911', 'USER_DEACTIVATED_BAN');
      expect(svc.usersService.expireAccount).toHaveBeenCalledTimes(1);
    });

    test('a live (non-expired) user doc: retired', async () => {
      const svc = retireService([{ mobile: '911', expired: false }], { mobile: '911', status: 'inactive' });
      await svc.retireReplacedMobile('911', 'USER_DEACTIVATED_BAN');
      expect(svc.usersService.expireAccount).toHaveBeenCalledTimes(1);
    });
  });

  // P4 re-review L1 (tg-platform design 2026-11-05 "P4 re-review fixes"): a buffer with an OPEN parkedAccounts episode
  // (an old main resting after its swap, possibly being answered by a parked pass) is never picked as a replacement.
  describe('parked-episode exclusion (P4 re-review L1)', () => {
    const fresh = (mobile: string) => cand(mobile, { spamStatus: 'free', spamCheckedAt: new Date(Date.now() - HOUR) });
    const withEpisodes = (svc: any, find: jest.Mock) => {
      svc.clientModel.db = { collection: jest.fn((name: string) => (name === 'parkedAccounts' ? { find } : name === 'clientChannels' ? NO_CHANNEL_OWNERS : null)) };
      return svc;
    };

    test('a candidate with an open episode (stored with +) is skipped; the next one is used; one read for the list', async () => {
      const find = jest.fn(() => ({ toArray: jest.fn().mockResolvedValue([{ mobile: '+919000000101' }]) }));
      const svc = withEpisodes(makeService(), find);
      const warn = jest.spyOn((svc as any).logger, 'warn');
      const got = await svc.findSafeSetupBufferCandidate([fresh('919000000101'), fresh('919000000102')], 'main-session');
      expect(got.mobile).toBe('919000000102');
      expect(find).toHaveBeenCalledTimes(1);
      // P4 verification fix 2: one read of every open episode per swap (cached for all tiers), not per candidate list.
      // Final review M1: only UNEXPIRED open episodes (server clock).
      expect((find.mock.calls[0] as any[])[0]).toEqual({ open: true, mobile: { $type: 'string' }, $expr: { $gt: ['$expiresAt', '$$NOW'] } });
      // Review M3: the mobile is masked in the log (last 4 digits).
      expect(warn).toHaveBeenCalledWith('Skipping setup candidate ••••0101: open parked-responder episode');
      expect(bufferClientService.getOrEnsureDistinctUsersBackupSession).not.toHaveBeenCalledWith('919000000101', expect.anything());
    });

    test('P4 verification fix 2: the read time counts in spentMs; a second candidate list of the same swap reuses the read', async () => {
      const [c4, c5, c6] = [fresh('919000000104'), fresh('919000000105'), fresh('919000000106')]; // fresh verdicts: no probe
      let now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const find = jest.fn(() => ({ toArray: jest.fn(async () => { now += 1_500; return [{ mobile: '919000000104' }]; }) }));
        const svc = withEpisodes(makeService(), find);
        const parkedScan = {};
        const budget = { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [], parkedScan };
        const got = await svc.findSafeSetupBufferCandidate([c4, c5], 'main-session', budget);
        expect(got.mobile).toBe('919000000105');
        expect(budget.spentMs).toBe(1_500);
        // Another tier's budget of the same swap: no second read, no extra time.
        const next = { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [], parkedScan };
        expect((await svc.findSafeSetupBufferCandidate([c4, c6], 'main-session', next)).mobile).toBe('919000000106');
        expect(find).toHaveBeenCalledTimes(1);
        expect(next.spentMs).toBe(0);
      } finally {
        clock.mockRestore();
      }
    });

    // Review M8: parkedControl is passed; an episode of a disabled app/client does not exclude its candidate.
    test('M8: parkedControl disabling tg-aut → the open-episode candidate is NOT skipped; enabled → skipped', async () => {
      const docs = (tgAutEnabled: boolean) => (filter: any) => (filter._id === 'global' ? { enabled: true } : filter._id === 'tg-aut' ? { enabled: tgAutEnabled } : null);
      for (const [enabled, expected] of [[false, '919000000111'], [true, '919000000112']] as const) {
        const find = jest.fn((_filter: any) => ({ toArray: jest.fn().mockResolvedValue([{ mobile: '919000000111' }]) }));
        const control = { findOne: jest.fn(async (filter: any) => docs(enabled)(filter)) };
        const svc: any = makeService();
        svc.clientModel.db = { collection: jest.fn((name: string) => (name === 'parkedAccounts' ? { find } : name === 'parkedControl' ? control : name === 'clientChannels' ? NO_CHANNEL_OWNERS : null)) };
        const got = await svc.findSafeSetupBufferCandidate([fresh('919000000111'), fresh('919000000112')], 'main-session', { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [] });
        expect(got.mobile).toBe(expected);
        expect(control.findOne).toHaveBeenCalled();
        if (enabled) expect((find.mock.calls[0] as any[])[0].$or).toEqual([{ app: 'tg-aut' }]);
        else expect(find).not.toHaveBeenCalled();
      }
    });

    test('M8: an unreadable parkedControl → every open episode excludes (fail closed), logged', async () => {
      const find = jest.fn(() => ({ toArray: jest.fn().mockResolvedValue([{ mobile: '919000000113' }]) }));
      const control = { findOne: jest.fn().mockRejectedValue(new Error('control down')) };
      const svc: any = makeService();
      svc.clientModel.db = { collection: jest.fn((name: string) => (name === 'parkedAccounts' ? { find } : name === 'parkedControl' ? control : name === 'clientChannels' ? NO_CHANNEL_OWNERS : null)) };
      const warn = jest.spyOn((svc as any).logger, 'warn');
      const got = await svc.findSafeSetupBufferCandidate([fresh('919000000113'), fresh('919000000114')], 'main-session', { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [] });
      expect(got.mobile).toBe('919000000114');
      expect(warn).toHaveBeenCalledWith('[c1] parkedControl unreadable; every open parked episode excludes its candidate', { error: 'control down' });
    });

    test('episode read error → logged, nothing excluded (best effort)', async () => {
      const find = jest.fn(() => ({ toArray: jest.fn().mockRejectedValue(new Error('mongo down')) }));
      const svc = withEpisodes(makeService(), find);
      const warn = jest.spyOn((svc as any).logger, 'warn');
      const got = await svc.findSafeSetupBufferCandidate([fresh('919000000103')], 'main-session', { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [] });
      expect(got.mobile).toBe('919000000103');
      expect(warn).toHaveBeenCalledWith('[c1] Parked episode check of setup candidates failed; excluding none', { error: 'mongo down' });
    });

    test('a short / malformed pool mobile does not throw; it is counted and still considered', async () => {
      const find = jest.fn(() => ({ toArray: jest.fn().mockResolvedValue([]) }));
      const svc = withEpisodes(makeService(), find);
      const warn = jest.spyOn((svc as any).logger, 'warn');
      const got = await svc.findSafeSetupBufferCandidate([fresh('905')], 'main-session', { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [] });
      expect(got.mobile).toBe('905');
      expect(find).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('[c1] 1 setup candidate(s) with a non-phone mobile were not checked for parked episodes');
    });
  });

  describe('reliability & latency fixes', () => {
    test('connectFailed and sendFailed bump candidate availableDate by +1 day without throwing on missing/failing update', async () => {
      const tomorrow = ClientHelperUtils.toDateString(Date.now() + 24 * 60 * 60 * 1000);

      mockProbe
        .mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, connectFailed: true, error: 'AUTH_KEY_UNREGISTERED' })
        .mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, sendFailed: true, error: 'PEER_FLOOD' });

      const svc = makeService() as any;
      const got = await svc.findSafeSetupBufferCandidate(
        [cand('9190007001', { availableDate: '2026-10-01' }), cand('9190007002', { availableDate: '2099-01-01' })],
        'main-session',
      );
      expect(got).toBeNull();
      expect(bufferClientService.update).toHaveBeenCalledWith('9190007001', { availableDate: tomorrow });
      // Never pulls a future availableDate earlier
      expect(bufferClientService.update).toHaveBeenCalledWith('9190007002', { availableDate: '2099-01-01' });

      // Missing update method or throwing update must never throw out of isSpamSafeForSwap
      bufferClientService.update = jest.fn().mockRejectedValue(new Error('db down'));
      mockProbe.mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, connectFailed: true, error: 'TIMEOUT' });
      await expect(svc.findSafeSetupBufferCandidate([cand('9190007003')], 'main-session')).resolves.toBeNull();

      delete bufferClientService.update;
      mockProbe.mockResolvedValueOnce({ status: 'unknown', limitedUntil: null, sendFailed: true, error: 'FLOOD_WAIT' });
      await expect(svc.findSafeSetupBufferCandidate([cand('9190007004')], 'main-session')).resolves.toBeNull();
    });

    test('recordDeadMainReport preserves deadMain.at for the same mobile and stamps fresh at when mobile changed or missing', async () => {
      const svc = makeService() as any;
      const updateOne = jest.fn();
      svc.clientModel.updateOne = updateOne;

      // Case 1: same mobile already has deadMain.at -> first conditional update matches, second is NOT called
      updateOne.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue({ matchedCount: 1 }) });
      await svc.recordDeadMainReport('c1', '911', 'FROZEN_METHOD_INVALID');
      expect(updateOne).toHaveBeenCalledTimes(1);
      expect(updateOne).toHaveBeenCalledWith(
        { clientId: 'c1', mobile: '911', 'deadMain.mobile': '911', 'deadMain.at': { $exists: true, $ne: null } },
        { $set: { 'deadMain.reason': 'FROZEN_METHOD_INVALID' } },
      );

      // Case 2: first report or mobile changed -> first conditional update matches 0, second stamps fresh at
      updateOne.mockReset();
      updateOne
        .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue({ matchedCount: 0 }) })
        .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue({ matchedCount: 1 }) });
      await svc.recordDeadMainReport('c1', '912', 'AUTH_KEY_UNREGISTERED');
      expect(updateOne).toHaveBeenCalledTimes(2);
      expect(updateOne.mock.calls[1]).toEqual([
        { clientId: 'c1', mobile: '912' },
        { $set: { deadMain: { mobile: '912', reason: 'AUTH_KEY_UNREGISTERED', at: expect.any(Date) } } },
      ]);
    });

    test('Swap started notify is non-blocking so a slow Telegram bot API never stalls handleSetupClient', async () => {
      const { sendBotNotice } = jest.requireMock('../../../utils/bot-notice');
      sendBotNotice.mockImplementation(() => new Promise(() => undefined)); // hangs forever
      bufferClientService.executeQuery.mockResolvedValue([cand('9190008001')]);
      mockProbe.mockResolvedValueOnce({ status: 'free', limitedUntil: null });
      const svc = makeService() as any;

      const res = await svc.handleSetupClient('c1', { days: 0, archiveOld: false, formalities: false, reason: 'x' });
      expect(res).toMatchObject({ status: 'swapped', newMobile: '9190008001' });
    });

    test('BufferClientSchema declares compound index { clientId, status, inUse, availableDate }', () => {
      const indexes = BufferClientSchema.indexes().map(([spec]) => spec);
      expect(indexes).toContainEqual({ clientId: 1, status: 1, inUse: 1, availableDate: 1 });
    });
  });
});
