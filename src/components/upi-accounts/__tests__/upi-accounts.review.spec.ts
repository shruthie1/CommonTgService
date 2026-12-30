jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn() }));
jest.mock('../../../utils/bot-notice', () => ({ sendBotNotice: jest.fn().mockResolvedValue({ sent: true }) }));
jest.mock('../../clients/client.service', () => ({ ClientService: class {} }));
jest.mock('../../monitor/monitor.service', () => ({ MonitorService: class {} }));
jest.mock('../../upi-ids/upi-ids.service', () => ({ UpiIdService: class {} }));

import { fetchWithTimeout } from '../../../utils/fetchWithTimeout';
import { desiredQr } from '../upi-accounts.decide';
import { UpiAccountsService } from '../upi-accounts.service';
import { PUSH_NOTICE_AFTER, READY_WAIT_MS, UPI_ACCOUNTS_LEASE_MS, UpiAccount } from '../upi-accounts.types';
import { FakeDb } from './fake-db';
import { account, id, NOW } from './fixtures';

const fetchMock = fetchWithTimeout as jest.Mock;
/** Worst case of one run: every client retried and moved, each push at its 15 s timeout. */
const WORST_RUN_MS = 2 * 20 * 15_000;

function setup(accounts: UpiAccount[], clients: Array<{ clientId: string; qrId: string | null }>) {
  const db = new FakeDb();
  const accountsCol = db.collection('upiAccounts');
  accountsCol.docs.push(...accounts.map((a) => JSON.parse(JSON.stringify(a), (k, v) => (['addedAt', 'readyAt', 'updatedAt', 'createdAt'].includes(k) ? new Date(v) : v))));
  db.collection('clients').docs.push(...clients.map((c) => ({ repl: `https://${c.clientId}.example`, ...c })));
  db.collection('upi-ids').docs.push({ _id: 'doc', ppay: 'legacy.one@ybl' });
  const upiIds = { update: jest.fn(async (d: Record<string, unknown>) => Object.assign(db.collection('upi-ids').docs[0], d)) };
  const clientService = {
    setQrIdIf: jest.fn(async (clientId: string, expected: string | null, qrId: string) => {
      const c = db.collection('clients').docs.find((x) => x.clientId === clientId);
      if (!c || (c.qrId ?? null) !== expected) return false;
      c.qrId = qrId;
      return true;
    }),
  };
  const monitor = { upiMoneyByIdAndClient: jest.fn(async (): Promise<any> => ({ asOf: NOW, today: '2026-12-30', byKey: {}, byClient: {} })) };
  const svc = new UpiAccountsService({ collection: accountsCol, db } as any, { collection: db.collection('upiQrMoves'), db } as any, upiIds as any, clientService as any, monitor as any);
  const qr = (clientId: string) => db.collection('clients').docs.find((x) => x.clientId === clientId)?.qrId;
  return { db, svc, qr, accountsCol };
}

beforeEach(() => { fetchMock.mockReset().mockResolvedValue({ status: 200, data: { success: true } }); });

describe('review fixes', () => {
  it('1: a client with no home on one of our ids that is not usable gets a warning, no change; a foreign qrId stays silent', () => {
    const accounts = [account('AAA', [id('aaa.one@ybl', [], { status: 'blocked' }), id('aaa.two@ybl', [])])];
    const r = desiredQr(accounts, [{ clientId: 'c1', qrId: 'AAA.ONE@ybl' }, { clientId: 'c2', qrId: 'foreign.id@ybl' }, { clientId: 'c3', qrId: 'aaa.two@ybl' }], NOW);
    expect(r.changes).toEqual([]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('c1');
    expect(r.warnings[0]).toContain('****.one@ybl');
    expect(r.warnings[0]).not.toContain('aaa.one@ybl');
  });

  it('2: a real write names the clients whose QR push failed and says it is retried', async () => {
    const t = setup([account('AAA', [id('aaa.one@ybl', ['c1', 'c2']), id('aaa.two@ybl', [])])], [{ clientId: 'c1', qrId: 'aaa.one@ybl' }, { clientId: 'c2', qrId: 'aaa.one@ybl' }]);
    fetchMock.mockResolvedValue({ status: 500, data: {} });
    const r = await t.svc.setIdStatus('AAA', { upiId: 'aaa.one@ybl', status: 'blocked' }, false, NOW);
    expect(Object.keys(r).sort()).toEqual(['changes', 'dryRun', 'warnings']);
    expect(r.changes).toHaveLength(2);
    const w = r.warnings.find((x) => x.includes('c1') && x.includes('c2'));
    expect(w).toMatch(/every 5 minutes/);
    expect(w).not.toContain('@');
  });

  it('3: the lease outlives the worst-case run, and a crashed holder frees itself after it', async () => {
    expect(UPI_ACCOUNTS_LEASE_MS).toBeGreaterThan(WORST_RUN_MS);
    expect(PUSH_NOTICE_AFTER).toBe(3);
    const t = setup([account('AAA', [id('aaa.one@ybl', ['c1'])])], [{ clientId: 'c1', qrId: 'old.id@ybl' }]);
    // A holder that crashed right after claiming: its row keeps a lease end and is never released.
    t.db.collection('controlPlaneJobRuns').docs.push({ _id: 'upi-accounts', leaseOwner: 'dead:1', claimToken: 'x', leaseExpiresAt: new Date(NOW + UPI_ACCOUNTS_LEASE_MS) });
    expect(await t.svc.reconcile(NOW + UPI_ACCOUNTS_LEASE_MS - 1)).toEqual({ skipped: 'lease_held' });
    expect(await t.svc.reconcile(NOW + UPI_ACCOUNTS_LEASE_MS + 1)).toMatchObject({ moved: 1 });
  });

  it('4: duplicate and "changed meanwhile" conflicts have different plain messages', async () => {
    const t = setup([account('AAA', [id('aaa.one@ybl')]), account('BBB', [])], []);
    const dupId = await t.svc.addId('BBB', { upiId: 'aaa.one@ybl' }, false, NOW).catch((e) => e);
    const dupCode = await t.svc.createAccount({ code: 'AAA', name: 'x', provider: 'paytm' }, false, NOW).catch((e) => e);
    // Someone else saves AAA between our read and our write.
    const realReplace = t.accountsCol.replaceOne.bind(t.accountsCol);
    t.accountsCol.replaceOne = async (f: any, d: any) => { t.accountsCol.docs.find((a) => a.code === 'AAA')!.updatedAt = new Date(NOW + 5); return realReplace(f, d); };
    const changed = await t.svc.updateAccount('AAA', { name: 'New name' }, false, NOW).catch((e) => e);
    for (const e of [dupId, dupCode, changed]) expect(e.status).toBe(409);
    expect(dupId.message).toBe('This UPI id is already added to account AAA.');
    expect(dupCode.message).toBe('Account AAA already exists.');
    expect(changed.message).toBe('Someone else changed account AAA at the same time. Reload and try again.');
  });

  it('an inactive account gets ids and homes without moving anyone; activating it moves exactly those clients once ready', async () => {
    const t = setup([account('NOL', [id('nol.one@ybl', ['c1', 'c2', 'c3'])])], [
      { clientId: 'c1', qrId: 'nol.one@ybl' }, { clientId: 'c2', qrId: 'nol.one@ybl' }, { clientId: 'c3', qrId: 'nol.one@ybl' },
    ]);
    const created = await t.svc.createAccount({ code: 'PTY', name: 'Reddy Girl', provider: 'paytm', status: 'inactive', dailyLimit: 1500 }, false, NOW);
    expect(created.changes).toEqual([]);
    await t.svc.addId('PTY', { upiId: 'paytm.x@pty' }, false, NOW);
    await t.svc.addId('PTY', { upiId: 'BHARATPE.123@fbpe' }, false, NOW);
    const homes = await t.svc.setAssignments({ homes: { c1: 'paytm.x@pty', c2: 'BHARATPE.123@fbpe' } }, false, NOW);
    expect(homes.changes).toEqual([]);
    expect(await t.svc.reconcile(NOW + 60_000)).toMatchObject({ moved: 0 });
    expect(['c1', 'c2', 'c3'].map(t.qr)).toEqual(['nol.one@ybl', 'nol.one@ybl', 'nol.one@ybl']);
    // Active before the ids are ready: still nobody moves.
    expect((await t.svc.updateAccount('PTY', { status: 'active' }, false, NOW + 60_000)).changes).toEqual([]);
    expect(await t.svc.reconcile(NOW + READY_WAIT_MS + 1)).toMatchObject({ moved: 2 });
    expect(['c1', 'c2', 'c3'].map(t.qr)).toEqual(['paytm.x@pty', 'BHARATPE.123@fbpe', 'nol.one@ybl']);
    const pty = t.accountsCol.docs.find((a) => a.code === 'PTY')!;
    expect(pty).toMatchObject({ status: 'active', dailyLimit: 1500 });
    expect(pty.ids.map((i: any) => i.upiId)).toEqual(['paytm.x@pty', 'BHARATPE.123@fbpe']);
    expect(t.db.collection('upi-ids').docs[0]).toMatchObject({ acc_PTY_1: 'paytm.x@pty', acc_PTY_2: 'BHARATPE.123@fbpe' });
  });

  it('short handle "@pty" and dotted ids are accepted with their case kept', async () => {
    const t = setup([account('PTY', [])], []);
    for (const upiId of ['ab@pty', 'paytm.x@pty', 'BHARATPE.123@fbpe']) await t.svc.addId('PTY', { upiId }, false, NOW);
    expect(t.accountsCol.docs[0].ids.map((i: any) => i.upiId)).toEqual(['ab@pty', 'paytm.x@pty', 'BHARATPE.123@fbpe']);
  });
});
