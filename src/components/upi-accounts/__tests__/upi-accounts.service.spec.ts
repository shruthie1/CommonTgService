jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn() }));
jest.mock('../../../utils/bot-notice', () => ({ sendBotNotice: jest.fn().mockResolvedValue({ sent: true }) }));
// DI tokens only: the real services are replaced by stubs below.
jest.mock('../../clients/client.service', () => ({ ClientService: class {} }));
jest.mock('../../monitor/monitor.service', () => ({ MonitorService: class {} }));
jest.mock('../../upi-ids/upi-ids.service', () => ({ UpiIdService: class {} }));

import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { fetchWithTimeout } from '../../../utils/fetchWithTimeout';
import { sendBotNotice } from '../../../utils/bot-notice';
import { normUpi, upiRowKey } from '../../monitor/monitor-upi';
import { UpiAccountsService } from '../upi-accounts.service';
import { READY_WAIT_MS, UpiAccount } from '../upi-accounts.types';
import { FakeDb } from './fake-db';
import { account, id, NEXT_DAY, NOW, TODAY } from './fixtures';

const fetchMock = fetchWithTimeout as jest.Mock;
const noticeMock = sendBotNotice as jest.Mock;
const key = (upiId: string) => upiRowKey(normUpi(upiId));

function setup(accounts: UpiAccount[], clients: Array<{ clientId: string; qrId: string | null; repl?: string }>) {
  const db = new FakeDb();
  const accountsCol = db.collection('upiAccounts');
  const moves = db.collection('upiQrMoves');
  accountsCol.docs.push(...accounts.map((a) => JSON.parse(JSON.stringify(a), (k, v) => (['addedAt', 'readyAt', 'updatedAt', 'createdAt'].includes(k) ? new Date(v) : v))));
  db.collection('clients').docs.push(...clients.map((c) => ({ repl: `https://${c.clientId}.example`, ...c })));
  db.collection('upi-ids').docs.push({ _id: 'doc', ppay: 'legacy.one@ybl', qrId: 'legacy.two@ybl', note: 42 });
  const upiIds = {
    update: jest.fn(async (d: Record<string, unknown>) => { Object.assign(db.collection('upi-ids').docs[0], d); return db.collection('upi-ids').docs[0]; }),
  };
  const clientService = {
    setQrIdIf: jest.fn(async (clientId: string, expected: string | null, qrId: string) => {
      const c = db.collection('clients').docs.find((x) => x.clientId === clientId);
      if (!c || (c.qrId ?? null) !== expected) return false;
      c.qrId = qrId;
      return true;
    }),
  };
  const monitor = { upiMoneyByIdAndClient: jest.fn(async (_w: string): Promise<any> => ({ asOf: NOW, today: TODAY, byKey: {}, byClient: {} })) };
  const svc = new UpiAccountsService({ collection: accountsCol, db } as any, { collection: moves, db } as any, upiIds as any, clientService as any, monitor as any);
  const qr = (clientId: string) => db.collection('clients').docs.find((x) => x.clientId === clientId)?.qrId;
  const acc = (code: string) => accountsCol.docs.find((a) => a.code === code)!;
  return { db, svc, upiIds, clientService, monitor, moves, qr, acc };
}

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({ status: 200, data: { success: true } });
  noticeMock.mockClear();
});

describe('reconcile', () => {
  it('empty collection does nothing: one count, no lease, no reads, no writes', async () => {
    const t = setup([], [{ clientId: 'c1', qrId: 'legacy.two@ybl' }]);
    const before = t.db.snapshot();
    expect(await t.svc.reconcile(NOW)).toEqual({ skipped: 'empty' });
    expect(t.db.snapshot()).toBe(before);
    expect(t.monitor.upiMoneyByIdAndClient).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(noticeMock).not.toHaveBeenCalled();
  });

  it('block one id: moves its clients, records the move, pushes /setactiveqr, one masked notice', async () => {
    const t = setup(
      [account('AAA', [id('aaa.one@ybl', ['c1', 'c2'], { status: 'blocked' }), id('aaa.two@ybl', [])])],
      [{ clientId: 'c1', qrId: 'aaa.one@ybl' }, { clientId: 'c2', qrId: 'aaa.one@ybl' }],
    );
    const out = await t.svc.reconcile(NOW);
    expect(out).toMatchObject({ moved: 2, pushFailed: 0 });
    expect(t.qr('c1')).toBe('aaa.two@ybl');
    expect(t.qr('c2')).toBe('aaa.two@ybl');
    expect(t.clientService.setQrIdIf).toHaveBeenCalledWith('c1', 'aaa.one@ybl', 'aaa.two@ybl');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('https://c1.example/setactiveqr');
    expect(url).not.toContain('@');
    expect(opts.params).toEqual({ upi: 'aaa.two@ybl' });
    expect(t.moves.docs).toHaveLength(2);
    expect(t.moves.docs[0]).toMatchObject({ clientId: 'c1', from: 'aaa.one@ybl', to: 'aaa.two@ybl', reason: 'id_blocked', attempts: 1, lastError: null });
    expect(t.moves.docs[0].pushedAt).toEqual(new Date(NOW));
    expect((await t.svc.overview(NOW)).moves[0].supersededAt).toBeNull();
    expect(noticeMock).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(noticeMock.mock.calls[0][1]);
    expect(text).toContain('****.two@ybl');
    expect(text).not.toContain('aaa.two@ybl');
    // Second run: nothing left to do.
    noticeMock.mockClear();
    expect(await t.svc.reconcile(NOW + 300_000)).toMatchObject({ moved: 0 });
    expect(noticeMock).not.toHaveBeenCalled();
  });

  it('block a whole account: clients go to the account without a daily limit', async () => {
    const t = setup(
      [account('AAA', [id('aaa.one@ybl', ['c1'])], { status: 'blocked' }), account('LIM', [id('lim.one@ybl', [])], { dailyLimit: 1500 }), account('NOL', [id('nol.one@ybl', [])])],
      [{ clientId: 'c1', qrId: 'aaa.one@ybl' }],
    );
    await t.svc.reconcile(NOW);
    expect(t.qr('c1')).toBe('nol.one@ybl');
    expect(t.moves.docs[0].reason).toBe('account_off');
  });

  it('daily limit: 80% of the limit latches the account for the day, clients come back after IST midnight', async () => {
    const t = setup(
      [account('LIM', [id('lim.one@ybl', ['c1']), id('lim.two@ybl', [])], { dailyLimit: 1500 }), account('NOL', [id('nol.one@ybl', [])])],
      [{ clientId: 'c1', qrId: 'lim.one@ybl' }],
    );
    // 1,100 < 1,200 (80% of 1,500): no latch.
    t.monitor.upiMoneyByIdAndClient.mockResolvedValue({ asOf: NOW, today: TODAY, byKey: { [key('lim.one@ybl')]: 800, [key('lim.two@ybl')]: 300 }, byClient: {} });
    await t.svc.reconcile(NOW);
    expect(t.acc('LIM').limitHitOn).toBeNull();
    expect(t.moves.docs).toHaveLength(0);
    // Both ids of the account count: 1,200 >= 1,200.
    t.monitor.upiMoneyByIdAndClient.mockResolvedValue({ asOf: NOW, today: TODAY, byKey: { [key('lim.one@ybl')]: 900, [key('LIM.TWO@ybl')]: 300 }, byClient: {} });
    const out = await t.svc.reconcile(NOW + 300_000);
    expect(out).toMatchObject({ limitHits: ['LIM'], moved: 1 });
    expect(t.acc('LIM').limitHitOn).toBe(TODAY);
    expect(t.qr('c1')).toBe('nol.one@ybl');
    expect(t.moves.docs[0].reason).toBe('daily_limit');
    // Latched: no money read later today, client stays.
    t.monitor.upiMoneyByIdAndClient.mockClear();
    await t.svc.reconcile(NOW + 600_000);
    expect(t.monitor.upiMoneyByIdAndClient).not.toHaveBeenCalled();
    expect(t.qr('c1')).toBe('nol.one@ybl');
    // Next IST day: money of the new day is 0, client goes home.
    t.monitor.upiMoneyByIdAndClient.mockResolvedValue({ asOf: NEXT_DAY, today: '2026-12-31', byKey: {}, byClient: {} });
    await t.svc.reconcile(NEXT_DAY);
    expect(t.qr('c1')).toBe('lim.one@ybl');
    expect(t.moves.docs[1]).toMatchObject({ reason: 'home', to: 'lim.one@ybl' });
  });

  it('money read failure: limits unchanged and a warning, other moves still apply', async () => {
    const t = setup(
      [account('LIM', [id('lim.one@ybl', ['c1'])], { dailyLimit: 1500 }), account('AAA', [id('aaa.one@ybl', ['c2'], { status: 'blocked' }), id('aaa.two@ybl', [])])],
      [{ clientId: 'c1', qrId: 'lim.one@ybl' }, { clientId: 'c2', qrId: 'aaa.one@ybl' }],
    );
    t.monitor.upiMoneyByIdAndClient.mockRejectedValue(new Error('upi revenue unavailable: pg down'));
    const out = await t.svc.reconcile(NOW);
    expect(out.warnings).toBe(1);
    expect(t.acc('LIM').limitHitOn).toBeNull();
    expect(t.qr('c1')).toBe('lim.one@ybl');
    expect(t.qr('c2')).toBe('aaa.two@ybl');
    const view = await t.svc.overview(NOW);
    expect(view.accounts.find((a) => a.code === 'LIM')!.todayRupees).toBeNull();
    expect(view.warnings.join(' ')).toContain('money read failed');
  });

  it('push failure: pushedAt stays null, retried each run, one notice after 3 failures, then success', async () => {
    const t = setup(
      [account('AAA', [id('aaa.one@ybl', ['c1'], { status: 'blocked' }), id('aaa.two@ybl', [])])],
      [{ clientId: 'c1', qrId: 'aaa.one@ybl' }],
    );
    fetchMock.mockResolvedValue({ status: 503, data: { success: false } });
    expect(await t.svc.reconcile(NOW)).toMatchObject({ moved: 1, pushFailed: 1 });
    expect(t.moves.docs[0]).toMatchObject({ pushedAt: null, attempts: 1, lastError: 'status 503' });
    expect(t.qr('c1')).toBe('aaa.two@ybl');
    noticeMock.mockClear();
    await t.svc.reconcile(NOW + 300_000);
    expect(t.moves.docs[0].attempts).toBe(2);
    expect(noticeMock).not.toHaveBeenCalled();
    await t.svc.reconcile(NOW + 600_000);
    expect(t.moves.docs[0].attempts).toBe(3);
    expect(noticeMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(noticeMock.mock.calls[0][1])).not.toContain('aaa.two@ybl');
    await t.svc.reconcile(NOW + 900_000);
    expect(t.moves.docs[0].attempts).toBe(4);
    expect(noticeMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue({ status: 200, data: { success: true } });
    expect(await t.svc.reconcile(NOW + 1_200_000)).toMatchObject({ retried: 1, retryOk: 1 });
    expect(t.moves.docs[0].pushedAt).toEqual(new Date(NOW + 1_200_000));
    fetchMock.mockClear();
    await t.svc.reconcile(NOW + 1_500_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(t.moves.docs).toHaveLength(1);
  });

  it('a pending push whose client moved on is superseded, never pushed', async () => {
    const t = setup([account('AAA', [id('aaa.one@ybl', ['c1'])])], [{ clientId: 'c1', qrId: 'someone.else@ybl' }]);
    t.moves.docs.push({ _id: 'm1', clientId: 'c1', from: 'x@ybl', to: 'aaa.one@ybl', reason: 'manual', at: new Date(NOW - 1000), pushedAt: null, attempts: 1, lastError: 'status 500' });
    await t.svc.reconcile(NOW);
    expect(t.moves.docs[0].supersededAt).toEqual(new Date(NOW));
    // The new move home was made and pushed once.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(t.qr('c1')).toBe('aaa.one@ybl');
  });

  it('qrId changed meanwhile: the conditional write fails, the move is skipped and not pushed', async () => {
    const t = setup([account('AAA', [id('aaa.one@ybl', ['c1'])])], [{ clientId: 'c1', qrId: 'old.id@ybl' }]);
    t.clientService.setQrIdIf.mockResolvedValueOnce(false);
    const out = await t.svc.reconcile(NOW);
    expect(out).toMatchObject({ moved: 0 });
    expect(t.moves.docs[0]).toMatchObject({ lastError: 'client_changed' });
    expect(fetchMock).not.toHaveBeenCalled();
    // the overview says the move was replaced (U9-2): supersededAt is listed, null for a live move
    const v = await t.svc.overview(NOW);
    expect(v.moves[0]).toMatchObject({ clientId: 'c1', pushedAt: null, lastError: 'client_changed', supersededAt: new Date(NOW) });
  });

  it('another holder of the lease: the run is skipped; an API write gets 503', async () => {
    const t = setup([account('AAA', [id('aaa.one@ybl', ['c1'])])], [{ clientId: 'c1', qrId: 'old.id@ybl' }]);
    t.db.collection('controlPlaneJobRuns').docs.push({ _id: 'upi-accounts', leaseOwner: 'other', leaseExpiresAt: new Date(NOW + 60_000) });
    expect(await t.svc.reconcile(NOW)).toEqual({ skipped: 'lease_held' });
    await expect(t.svc.updateAccount('AAA', { name: 'x' }, false, NOW)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(t.qr('c1')).toBe('old.id@ybl');
    // An expired lease is taken over, and released after the run.
    expect(await t.svc.reconcile(NOW + 120_000)).toMatchObject({ moved: 1 });
    expect(t.db.collection('controlPlaneJobRuns').docs[0].leaseExpiresAt).toEqual(new Date(0));
  });
});

describe('API writes', () => {
  it('dry run writes nothing and returns the changes', async () => {
    const t = setup(
      [account('AAA', [id('aaa.one@ybl', ['c1']), id('aaa.two@ybl', [])])],
      [{ clientId: 'c1', qrId: 'aaa.one@ybl' }],
    );
    const before = t.db.snapshot();
    const r = await t.svc.setIdStatus('AAA', { upiId: 'aaa.one@ybl', status: 'blocked' }, true, NOW);
    expect(r).toEqual({ dryRun: true, changes: [{ clientId: 'c1', from: 'aaa.one@ybl', to: 'aaa.two@ybl', reason: 'id_blocked' }], warnings: [] });
    const r2 = await t.svc.addId('AAA', { upiId: 'aaa.three@ybl' }, true, NOW);
    expect(r2.dryRun).toBe(true);
    await t.svc.createAccount({ code: 'BBB', name: 'B', provider: 'bharatpe' }, true, NOW);
    await t.svc.setAssignments({ homes: { c1: 'aaa.two@ybl' } }, true, NOW);
    expect(t.db.snapshot()).toBe(before);
    expect(t.upiIds.update).not.toHaveBeenCalled();
    expect(t.clientService.setQrIdIf).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(noticeMock).not.toHaveBeenCalled();
  });

  it('a real write applies the moves straight away', async () => {
    const t = setup([account('AAA', [id('aaa.one@ybl', ['c1']), id('aaa.two@ybl', [])])], [{ clientId: 'c1', qrId: 'aaa.one@ybl' }]);
    const r = await t.svc.setIdStatus('AAA', { upiId: 'AAA.ONE@ybl', status: 'blocked' }, false, NOW);
    expect(r.dryRun).toBe(false);
    expect(r.changes).toHaveLength(1);
    expect(t.acc('AAA').ids[0].status).toBe('blocked');
    expect(t.qr('c1')).toBe('aaa.two@ybl');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('duplicate id (any account, any case) and duplicate code are 409; unknown code and id are 404; bad input 400', async () => {
    const t = setup([account('AAA', [id('aaa.one@ybl')]), account('BBB', [])], []);
    await expect(t.svc.addId('BBB', { upiId: 'AAA.One@YBL' }, false, NOW)).rejects.toBeInstanceOf(ConflictException);
    await expect(t.svc.addId('AAA', { upiId: 'aaa.one@ybl' }, true, NOW)).rejects.toBeInstanceOf(ConflictException);
    await expect(t.svc.createAccount({ code: 'aaa', name: 'x', provider: 'paytm' }, false, NOW)).rejects.toBeInstanceOf(ConflictException);
    await expect(t.svc.addId('ZZZ', { upiId: 'zzz.one@ybl' }, false, NOW)).rejects.toBeInstanceOf(NotFoundException);
    await expect(t.svc.setIdStatus('AAA', { upiId: 'nope.one@ybl', status: 'blocked' }, false, NOW)).rejects.toBeInstanceOf(NotFoundException);
    await expect(t.svc.addId('AAA', { upiId: 'not-an-id' }, false, NOW)).rejects.toMatchObject({ status: 400 });
    await expect(t.svc.createAccount({ code: 'TOOLONGCODE', name: 'x', provider: 'paytm' }, false, NOW)).rejects.toMatchObject({ status: 400 });
    await expect(t.svc.createAccount({ code: 'CCC', name: 'x', provider: 'gpay' }, false, NOW)).rejects.toMatchObject({ status: 400 });
    await expect(t.svc.updateAccount('AAA', { dailyLimit: -5 }, false, NOW)).rejects.toMatchObject({ status: 400 });
    await expect(t.svc.setAssignments({ homes: { ghost: 'aaa.one@ybl' } }, false, NOW)).rejects.toBeInstanceOf(NotFoundException);
    expect(t.upiIds.update).not.toHaveBeenCalled();
  });

  it('adding a new id: one new acc_<CODE>_<n> key, existing upi-ids keys untouched, label row added, ready after 30 min', async () => {
    const t = setup([account('AAA', [])], []);
    t.db.collection('upi-ids').docs[0].acc_AAA_1 = 'earlier.one@ybl';
    const before = { ...t.db.collection('upi-ids').docs[0] };
    await t.svc.addId('AAA', { upiId: 'aaa.fresh@ybl' }, false, NOW);
    expect(t.upiIds.update).toHaveBeenCalledTimes(1);
    expect(t.upiIds.update).toHaveBeenCalledWith({ acc_AAA_2: 'aaa.fresh@ybl' });
    const after = t.db.collection('upi-ids').docs[0];
    for (const [k, v] of Object.entries(before)) expect(after[k]).toEqual(v);
    expect(t.db.collection('upi-labels').docs).toEqual([expect.objectContaining({ upiId: 'aaa.fresh@ybl', label: 'AAA', since: new Date(NOW) })]);
    const saved = t.acc('AAA').ids[0];
    expect(saved).toMatchObject({ upiId: 'aaa.fresh@ybl', status: 'active', homeClients: [] });
    expect(saved.readyAt).toEqual(new Date(NOW + READY_WAIT_MS));
    const view = await t.svc.overview(NOW);
    expect(view.accounts[0].ids[0].ready).toBe(false);
    expect((await t.svc.overview(NOW + READY_WAIT_MS)).accounts[0].ids[0].ready).toBe(true);
  });

  it('adding an id already in the upi-ids doc: no new key, ready at once; an existing label row is kept', async () => {
    const t = setup([account('AAA', [])], []);
    t.db.collection('upi-labels').docs.push({ _id: 'l1', upiId: 'LEGACY.ONE@ybl', label: 'OLD' });
    await t.svc.addId('AAA', { upiId: 'legacy.one@ybl' }, false, NOW);
    expect(t.upiIds.update).not.toHaveBeenCalled();
    expect(t.db.collection('upi-labels').docs).toEqual([{ _id: 'l1', upiId: 'LEGACY.ONE@ybl', label: 'OLD' }]);
    expect(t.acc('AAA').ids[0].readyAt).toEqual(new Date(NOW));
  });

  it('assignments set the home id (one home per client) and move the client', async () => {
    const t = setup([account('AAA', [id('aaa.one@ybl', ['c1']), id('aaa.two@ybl', [])]), account('BBB', [id('bbb.one@ybl', [])])], [{ clientId: 'c1', qrId: 'aaa.one@ybl' }]);
    const r = await t.svc.setAssignments({ homes: { c1: 'bbb.one@ybl' } }, false, NOW);
    expect(r.changes).toEqual([{ clientId: 'c1', from: 'aaa.one@ybl', to: 'bbb.one@ybl', reason: 'home' }]);
    expect(t.acc('AAA').ids[0].homeClients).toEqual([]);
    expect(t.acc('BBB').ids[0].homeClients).toEqual(['c1']);
    expect(t.qr('c1')).toBe('bbb.one@ybl');
  });

  it('dailyLimit change clears the day latch', async () => {
    const t = setup([account('LIM', [id('lim.one@ybl', [])], { dailyLimit: 1000, limitHitOn: TODAY })], []);
    await t.svc.updateAccount('LIM', { dailyLimit: 1500 }, false, NOW);
    expect(t.acc('LIM')).toMatchObject({ dailyLimit: 1500, limitHitOn: null });
  });

  it('overview: today ₹ per id and account, switchAt, current and unassigned clients, last moves', async () => {
    const t = setup(
      [account('LIM', [id('lim.one@ybl', ['c1'])], { dailyLimit: 1500, limitHitOn: TODAY })],
      [{ clientId: 'c1', qrId: 'lim.one@ybl' }, { clientId: 'c9', qrId: 'legacy.two@ybl' }],
    );
    t.monitor.upiMoneyByIdAndClient.mockResolvedValue({ asOf: NOW, today: TODAY, byKey: { [key('lim.one@ybl')]: 1250 }, byClient: {} });
    const v = await t.svc.overview(NOW);
    expect(v.today).toBe(TODAY);
    expect(v.accounts[0]).toMatchObject({ code: 'LIM', switchAt: 1200, limitHit: true, todayRupees: 1250 });
    expect(v.accounts[0].ids[0]).toMatchObject({ currentClients: ['c1'], homeClients: ['c1'], todayRupees: 1250, ready: true });
    expect(v.unassigned).toEqual([{ clientId: 'c9', qrId: 'legacy.two@ybl' }]);
    expect(v.moves).toEqual([]);
  });

  it('split: suggestion from 7-day money per client; 503 when the money is unavailable', async () => {
    const t = setup([account('AAA', [id('aaa.one@ybl', ['c1', 'c2']), id('aaa.two@ybl', [])])], []);
    t.monitor.upiMoneyByIdAndClient.mockResolvedValue({ asOf: NOW, today: TODAY, byKey: {}, byClient: { c1: 700, c2: 300 } });
    expect(await t.svc.split('aaa')).toEqual({ homes: { c1: 'aaa.one@ybl', c2: 'aaa.two@ybl' }, rupees7d: { 'aaa.one@ybl': 700, 'aaa.two@ybl': 300 } });
    expect(t.monitor.upiMoneyByIdAndClient).toHaveBeenCalledWith('7d');
    t.monitor.upiMoneyByIdAndClient.mockRejectedValue(new Error('down'));
    await expect(t.svc.split('AAA')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
