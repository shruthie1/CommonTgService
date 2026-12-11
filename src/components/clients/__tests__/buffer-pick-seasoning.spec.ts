import { ClientService } from '../client.service';
import { bufferPickLogLine, isSeasoned, orderBySeasoning, SEASONED_AFTER_MS } from '../buffer-seasoning';

/**
 * Buffer-pick seasoning (owner 2026-12-11): a swap probes buffers whose session was rotated >= 3 days ago first, in the
 * scan order, then fresh ones. A fresh buffer is used only when no seasoned candidate passes the SpamBot probe.
 * The clock is pinned (only Date is faked), so nothing depends on today's date.
 */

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
const NOW = new Date('2026-06-15T12:00:00Z').getTime();
const FREE = { status: 'free', limitedUntil: null };
const LIMITED = () => ({ status: 'limited', limitedUntil: new Date(NOW + DAY) });

describe('buffer-pick seasoning', () => {
  let bufferClientService: any;
  let usersService: any;
  let leases: any;

  beforeAll(() => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'],
    });
  });
  afterAll(() => jest.useRealTimers());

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
    ) as any;
    svc.isInitialized = true;
    jest.spyOn(svc, 'updateClientSession').mockResolvedValue(undefined);
    const { connectionManager } = jest.requireMock('../../Telegram/utils/connection-manager');
    connectionManager.getClient.mockResolvedValue({});
    return svc;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockProbe.mockReset();
    bufferClientService = {
      executeQuery: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
      createOrUpdate: jest.fn().mockResolvedValue({}),
      findOne: jest.fn(),
    };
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

  /** Short mobiles: not phone-shaped, so no parked-episode read is needed. */
  const row = (mobile: string, rotatedAgoMs: number | null) => ({
    mobile, session: `s-${mobile}`, availableDate: '2026-06-01',
    ...(rotatedAgoMs === null ? {} : { sessionRotatedAt: new Date(NOW - rotatedAgoMs) }),
  });
  const fresh = (mobile: string) => row(mobile, 1 * DAY);
  const older = (mobile: string) => row(mobile, 10 * DAY);
  const probed = () => mockProbe.mock.calls.map(([m]) => m);
  const setup = (svc: any) => svc.handleSetupClient('c1', { days: 0, archiveOld: false, formalities: false, reason: 'x' });

  describe('orderBySeasoning (pure)', () => {
    test('seasoned rows first, each group keeps its order', () => {
      const rows = [fresh('f1'), older('o1'), fresh('f2'), older('o2'), row('m1', null)];
      const { ordered, seasonedCount } = orderBySeasoning(rows, NOW);
      expect(ordered.map((r) => r.mobile)).toEqual(['o1', 'o2', 'm1', 'f1', 'f2']);
      expect(seasonedCount).toBe(3);
    });

    test('exactly 3 days is seasoned; 1 ms less is fresh; missing or unreadable stamp is seasoned', () => {
      expect(isSeasoned({ sessionRotatedAt: new Date(NOW - SEASONED_AFTER_MS) }, NOW)).toBe(true);
      expect(isSeasoned({ sessionRotatedAt: new Date(NOW - SEASONED_AFTER_MS + 1) }, NOW)).toBe(false);
      expect(isSeasoned({}, NOW)).toBe(true);
      expect(isSeasoned({ sessionRotatedAt: null }, NOW)).toBe(true);
      expect(isSeasoned({ sessionRotatedAt: 'not a date' }, NOW)).toBe(true);
    });

    test('log line masks the mobile to its last 4', () => {
      const line = bufferPickLogLine({
        clientId: 'c1', tier: 'own', mobile: '919876543210', picked: older('x'), nowMs: NOW, candidates: 3, seasonedCandidates: 2, probes: 1,
      });
      expect(line).toBe('buffer-pick client=c1 tier=own picked=3210 seasoned=true rotatedAgeH=240 candidates=3 seasonedCandidates=2 probes=1');
      expect(line).not.toContain('98765');
    });
  });

  describe('setup swap', () => {
    test('a seasoned buffer is probed and picked before a fresh one that sorts first', async () => {
      bufferClientService.executeQuery.mockResolvedValue([fresh('f1'), older('o1'), fresh('f2')]);
      mockProbe.mockResolvedValue(FREE);
      const res = await setup(makeService());
      expect(res).toMatchObject({ status: 'swapped', newMobile: 'o1' });
      expect(probed()).toEqual(['o1']);
    });

    test('falls back to a fresh buffer when no seasoned candidate passes the probe', async () => {
      bufferClientService.executeQuery.mockResolvedValue([fresh('f1'), older('o1')]);
      mockProbe.mockImplementation(async (m: string) => (m === 'o1' ? LIMITED() : FREE));
      const res = await setup(makeService());
      expect(res).toMatchObject({ status: 'swapped', newMobile: 'f1' });
      expect(probed()).toEqual(['o1', 'f1']);
    });

    test('probe budget: seasoned rows use at most 2 probes, the 3rd still reaches a fresh row (3 probes total)', async () => {
      bufferClientService.executeQuery.mockResolvedValue([older('o1'), older('o2'), older('o3'), fresh('f1')]);
      mockProbe.mockImplementation(async (m: string) => (m.startsWith('o') ? LIMITED() : FREE));
      const res = await setup(makeService());
      expect(res).toMatchObject({ status: 'swapped', newMobile: 'f1' });
      expect(probed()).toEqual(['o1', 'o2', 'f1']);
    });

    test('probe budget: when the fresh row fails too, the unprobed seasoned row is reported as pending', async () => {
      bufferClientService.executeQuery.mockResolvedValue([older('o1'), older('o2'), older('o3'), fresh('f1')]);
      mockProbe.mockImplementation(async () => LIMITED());
      const res = await setup(makeService());
      expect(probed()).toEqual(['o1', 'o2', 'f1']);
      expect(res).toMatchObject({ status: 'no_candidate', swapped: false, moreCandidatesPending: true });
    });

    test('only fresh buffers: same order and probes as before (no regression)', async () => {
      bufferClientService.executeQuery.mockResolvedValue([fresh('f1'), fresh('f2'), fresh('f3')]);
      mockProbe.mockImplementation(async (m: string) => (m === 'f3' ? FREE : LIMITED()));
      const res = await setup(makeService());
      expect(res).toMatchObject({ status: 'swapped', newMobile: 'f3' });
      expect(probed()).toEqual(['f1', 'f2', 'f3']);
    });

    test('a buffer with no sessionRotatedAt counts as seasoned', async () => {
      bufferClientService.executeQuery.mockResolvedValue([fresh('f1'), row('m1', null)]);
      mockProbe.mockResolvedValue(FREE);
      const res = await setup(makeService());
      expect(res).toMatchObject({ status: 'swapped', newMobile: 'm1' });
      expect(probed()).toEqual(['m1']);
    });

    test('one buffer-pick line per pick', async () => {
      bufferClientService.executeQuery.mockResolvedValue([fresh('f1'), older('o1')]);
      mockProbe.mockImplementation(async (m: string) => (m === 'o1' ? LIMITED() : FREE));
      const svc = makeService();
      const log = jest.spyOn(svc.logger, 'log');
      await setup(svc);
      const lines = log.mock.calls.map(([m]) => String(m)).filter((m) => m.startsWith('buffer-pick '));
      expect(lines).toEqual(['buffer-pick client=c1 tier=own picked=f1 seasoned=false rotatedAgeH=24 candidates=2 seasonedCandidates=1 probes=2']);
    });
  });
});
