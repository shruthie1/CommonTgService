import { desiredQr, splitSuggestion } from '../upi-accounts.decide';
import { account, id, NEXT_DAY, NOW, TODAY } from './fixtures';

describe('desiredQr', () => {
  it('leaves clients on usable home ids and never touches clients with no home', () => {
    const accounts = [account('AAA', [id('aaa.one@ybl', ['c1']), id('aaa.two@ybl', ['c2'])])];
    const r = desiredQr(accounts, [{ clientId: 'c1', qrId: 'aaa.one@ybl' }, { clientId: 'c2', qrId: 'AAA.TWO@ybl' }, { clientId: 'x', qrId: 'other.id@ybl' }], NOW);
    expect(r).toEqual({ changes: [], warnings: [] });
  });

  it('moves a client to its home id when it is not there', () => {
    const accounts = [account('AAA', [id('aaa.one@ybl', ['c1'])])];
    expect(desiredQr(accounts, [{ clientId: 'c1', qrId: 'old.id@ybl' }], NOW).changes)
      .toEqual([{ clientId: 'c1', from: 'old.id@ybl', to: 'aaa.one@ybl', reason: 'home' }]);
  });

  it('block one id: its clients move to the other ids of the same account, fewest clients first', () => {
    const accounts = [
      account('AAA', [id('aaa.one@ybl', ['c1', 'c2'], { status: 'blocked' }), id('aaa.two@ybl', ['c3']), id('aaa.three@ybl', [])]),
      account('BBB', [id('bbb.one@ybl', [])]),
    ];
    const clients = [
      { clientId: 'c1', qrId: 'aaa.one@ybl' }, { clientId: 'c2', qrId: 'aaa.one@ybl' }, { clientId: 'c3', qrId: 'aaa.two@ybl' },
    ];
    expect(desiredQr(accounts, clients, NOW).changes).toEqual([
      { clientId: 'c1', from: 'aaa.one@ybl', to: 'aaa.three@ybl', reason: 'id_blocked' },
      { clientId: 'c2', from: 'aaa.one@ybl', to: 'aaa.two@ybl', reason: 'id_blocked' },
    ]);
  });

  it('block a whole account: clients spread over accounts WITHOUT a daily limit only', () => {
    const accounts = [
      account('AAA', [id('aaa.one@ybl', ['c1', 'c2', 'c3'])], { status: 'blocked' }),
      account('LIM', [id('lim.one@ybl', [])], { dailyLimit: 1500 }),
      account('NOL', [id('nol.one@ybl', []), id('nol.two@ybl', [])]),
    ];
    const clients = ['c1', 'c2', 'c3'].map((clientId) => ({ clientId, qrId: 'aaa.one@ybl' }));
    const { changes } = desiredQr(accounts, clients, NOW);
    expect(changes.map((c) => [c.clientId, c.to, c.reason])).toEqual([
      ['c1', 'nol.one@ybl', 'account_off'], ['c2', 'nol.two@ybl', 'account_off'], ['c3', 'nol.one@ybl', 'account_off'],
    ]);
  });

  it('daily limit reached: clients leave for the day and come home after IST midnight', () => {
    const lim = account('LIM', [id('lim.one@ybl', ['c1'])], { dailyLimit: 1500, limitHitOn: TODAY });
    const accounts = [lim, account('NOL', [id('nol.one@ybl', [])])];
    const away = desiredQr(accounts, [{ clientId: 'c1', qrId: 'lim.one@ybl' }], NOW).changes;
    expect(away).toEqual([{ clientId: 'c1', from: 'lim.one@ybl', to: 'nol.one@ybl', reason: 'daily_limit' }]);
    // Same day, later: stays on the fallback (latched).
    expect(desiredQr(accounts, [{ clientId: 'c1', qrId: 'nol.one@ybl' }], NOW + 3_600_000).changes).toEqual([]);
    // After IST midnight the latch no longer matches today: back home.
    expect(desiredQr(accounts, [{ clientId: 'c1', qrId: 'nol.one@ybl' }], NEXT_DAY).changes)
      .toEqual([{ clientId: 'c1', from: 'nol.one@ybl', to: 'lim.one@ybl', reason: 'home' }]);
  });

  it('no flapping: a client on a usable fallback stays there even when a less loaded id exists', () => {
    const accounts = [
      account('AAA', [id('aaa.one@ybl', ['c1'], { status: 'blocked' })]),
      account('NOL', [id('nol.one@ybl', ['c2', 'c3']), id('nol.two@ybl', [])]),
    ];
    const clients = [{ clientId: 'c1', qrId: 'nol.one@ybl' }, { clientId: 'c2', qrId: 'nol.one@ybl' }, { clientId: 'c3', qrId: 'nol.one@ybl' }];
    for (const t of [NOW, NOW + 300_000, NOW + 600_000]) expect(desiredQr(accounts, clients, t).changes).toEqual([]);
  });

  it('id not ready: the client stays on its current usable id, and moves home once ready', () => {
    const fresh = id('aaa.new@ybl', ['c1'], { addedAt: new Date(NOW), readyAt: new Date(NOW + 30 * 60_000) });
    const accounts = [account('AAA', [fresh, id('aaa.old@ybl', [])])];
    const clients = [{ clientId: 'c1', qrId: 'aaa.old@ybl' }];
    expect(desiredQr(accounts, clients, NOW + 29 * 60_000).changes).toEqual([]);
    expect(desiredQr(accounts, clients, NOW + 30 * 60_000).changes)
      .toEqual([{ clientId: 'c1', from: 'aaa.old@ybl', to: 'aaa.new@ybl', reason: 'home' }]);
  });

  it('nothing usable: no change and a warning (never an empty or unknown qrId)', () => {
    const accounts = [account('AAA', [id('aaa.one@ybl', ['c1'], { status: 'blocked' })]), account('LIM', [id('lim.one@ybl', [])], { dailyLimit: 1000, limitHitOn: TODAY })];
    const r = desiredQr(accounts, [{ clientId: 'c1', qrId: 'aaa.one@ybl' }], NOW);
    expect(r.changes).toEqual([]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('c1');
    expect(r.warnings[0]).not.toContain('aaa.one@ybl');
  });

  it('retired and inactive are not usable either', () => {
    const accounts = [
      account('AAA', [id('aaa.one@ybl', ['c1'], { status: 'retired' })]),
      account('OFF', [id('off.one@ybl', ['c2'])], { status: 'inactive' }),
      account('NOL', [id('nol.one@ybl', [])]),
    ];
    const r = desiredQr(accounts, [{ clientId: 'c1', qrId: 'aaa.one@ybl' }, { clientId: 'c2', qrId: 'off.one@ybl' }], NOW);
    expect(r.changes.map((c) => [c.clientId, c.to, c.reason])).toEqual([['c1', 'nol.one@ybl', 'id_blocked'], ['c2', 'nol.one@ybl', 'account_off']]);
  });
});

describe('splitSuggestion', () => {
  it('largest 7-day money first onto the lowest id, active ids only', () => {
    const acc = account('AAA', [id('aaa.one@ybl', ['c1', 'c2']), id('aaa.two@ybl', ['c3', 'c4']), id('aaa.off@ybl', [], { status: 'blocked' })]);
    const r = splitSuggestion(acc, { c1: 1000, c2: 600, c3: 500, c4: 100 });
    expect(r.homes).toEqual({ c1: 'aaa.one@ybl', c2: 'aaa.two@ybl', c3: 'aaa.two@ybl', c4: 'aaa.one@ybl' });
    expect(r.rupees7d).toEqual({ 'aaa.one@ybl': 1100, 'aaa.two@ybl': 1100 });
  });
});
