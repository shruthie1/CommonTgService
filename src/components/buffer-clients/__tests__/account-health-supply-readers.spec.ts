// Account split reader switch, S2 accountHealth (tg-platform docs/design/2026-11-07-account-collection-split.md,
// "Readers to switch"): R2 buildBufferSupplyPlan, the harsh verdict for the per-client cap (R1 is that read's projection) and R4
// adjustSupplyDateForPoolState (R10 is the projection in calculateAvailabilityBasedNeedsForCurrentState that feeds it).
// Flag ACCOUNT_HEALTH_READ off | shadow | on (+ _READERS). Plain fakes, no Mongo.
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(async () => undefined) }));
jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../../utils/bot-notice', () => ({ sendBotNotice: jest.fn(async () => ({ sent: true })) }));

import { BufferClientService } from '../buffer-client.service';
import { accountFacetReadStats, flushAccountFacetShadowReads, resetAccountFacetReadStats } from '../../shared/account-facet-read';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MOBILE = '919000000071';

function makeService(poolDocs: Array<Record<string, unknown>>, healthDocs: Record<string, Record<string, unknown>>) {
  const healthFind = jest.fn((filter: any) => ({
    toArray: async () => (filter?._id?.$in ?? []).filter((id: string) => healthDocs[id]).map((id: string) => ({ _id: id, ...healthDocs[id] })),
  }));
  const model: any = {
    find: jest.fn(() => ({ exec: async () => poolDocs })),
    aggregate: jest.fn(async () => []),
    countDocuments: jest.fn(async () => 0),
    db: { collection: jest.fn((name: string) => (name === 'accountHealth' ? { find: healthFind } : { find: jest.fn() })) },
  };
  const clientService: any = { findAll: jest.fn(async () => []) };
  const service: any = new BufferClientService(model, {} as any, {} as any, {} as any, clientService, {} as any, {} as any, {} as any, {} as any);
  return { service, healthFind };
}

const saved = { read: process.env.ACCOUNT_HEALTH_READ, readers: process.env.ACCOUNT_HEALTH_READ_READERS };
beforeEach(() => {
  delete process.env.ACCOUNT_HEALTH_READ;
  delete process.env.ACCOUNT_HEALTH_READ_READERS;
  resetAccountFacetReadStats();
});
afterAll(() => {
  for (const [k, v] of [['ACCOUNT_HEALTH_READ', saved.read], ['ACCOUNT_HEALTH_READ_READERS', saved.readers]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe('R2 buildBufferSupplyPlan: harsh verdict for the per-client cap', () => {
  // Pool: harsh, checked 20 days ago. accountHealth: free, verdict 1 h ago.
  const pool = (spamStatus = 'harsh') => [{ mobile: MOBILE, clientId: 'c1', status: 'active', warmupPhase: 'ready', channels: 300, inUse: false, failedUpdateAttempts: 0, spamStatus, spamCheckedAt: new Date(Date.now() - 20 * DAY), limitedUntil: null }];
  const facet = (spamStatus = 'free') => ({ [MOBILE]: { spamStatus, verdictAt: new Date(Date.now() - HOUR), spamCheckedAt: new Date(Date.now() - HOUR) } });
  async function plan(service: any) {
    jest.spyOn(service, 'calculateAvailabilityBasedNeedsForCurrentState').mockResolvedValue({ totalNeeded: 0, priority: 1, calculationReason: 'test' } as any);
    const result = await service.buildBufferSupplyPlan([{ clientId: 'c1' }]);
    return result.entries[0];
  }

  it('off: the pool verdict (harsh, not held), accountHealth never read', async () => {
    const { service, healthFind } = makeService(pool(), facet());
    expect(await plan(service)).toMatchObject({ held: 0, harsh: 1 });
    expect(healthFind).not.toHaveBeenCalled();
  });

  it('shadow: the pool verdict (old answer), R2 counted', async () => {
    process.env.ACCOUNT_HEALTH_READ = 'shadow';
    const { service } = makeService(pool(), facet());
    const entry = await plan(service);
    await flushAccountFacetShadowReads();
    expect(entry).toMatchObject({ held: 0, harsh: 1 });
    expect(accountFacetReadStats().health.R2).toMatchObject({ newerInHealth: 1 });
  });

  it('on: a newer free verdict makes it held; a newer harsh verdict leaves it out', async () => {
    process.env.ACCOUNT_HEALTH_READ = 'on';
    expect(await plan(makeService(pool(), facet()).service)).toMatchObject({ held: 1, harsh: 0 });
    expect(await plan(makeService(pool('free'), facet('harsh')).service)).toMatchObject({ held: 0, harsh: 1 });
  });

  it('on: a missing doc keeps the pool answer', async () => {
    process.env.ACCOUNT_HEALTH_READ = 'on';
    expect(await plan(makeService(pool(), {}).service)).toMatchObject({ held: 0, harsh: 1 });
  });

  it('on: _READERS without R2 keeps it off', async () => {
    process.env.ACCOUNT_HEALTH_READ = 'on';
    process.env.ACCOUNT_HEALTH_READ_READERS = 'R1,R4';
    const { service, healthFind } = makeService(pool(), facet());
    expect(await plan(service)).toMatchObject({ held: 0, harsh: 1 });
    expect(healthFind).not.toHaveBeenCalled();
  });
});

describe('R4 adjustSupplyDateForPoolState (via calculateAvailabilityBasedNeedsForCurrentState)', () => {
  // Terminal, above the floor, due. Pool: free 1 day ago. accountHealth: harsh 1 h ago (newer).
  const pool = () => [{ mobile: MOBILE, clientId: 'c1', status: 'active', warmupPhase: 'session_rotated', channels: 300, availableDate: '2026-01-01', spamStatus: 'free', spamCheckedAt: new Date(Date.now() - DAY), limitedUntil: null }];
  const harshNow = () => ({ [MOBILE]: { spamStatus: 'harsh', verdictAt: new Date(Date.now() - HOUR), spamCheckedAt: new Date(Date.now() - HOUR) } });
  async function adjustments(service: any) {
    const info = jest.spyOn(service.logger, 'info').mockImplementation(() => undefined);
    await service.calculateAvailabilityBasedNeedsForCurrentState('c1');
    const call = info.mock.calls.find((c: any[]) => String(c[0]).includes('Supply adjusted for pool state'));
    return call ? (call[1] as any) : null;
  }

  it('off: no adjustment (free), accountHealth never read', async () => {
    const { service, healthFind } = makeService(pool(), harshNow());
    expect(await adjustments(service)).toBeNull();
    expect(healthFind).not.toHaveBeenCalled();
  });

  it('shadow: no adjustment (old answer), R4 counted', async () => {
    process.env.ACCOUNT_HEALTH_READ = 'shadow';
    const { service } = makeService(pool(), harshNow());
    expect(await adjustments(service)).toBeNull();
    await flushAccountFacetShadowReads();
    expect(accountFacetReadStats().health.R4).toMatchObject({ newerInHealth: 1 });
  });

  it('on: the newer harsh verdict (rest anchored on the last verdict) drops it from supply', async () => {
    process.env.ACCOUNT_HEALTH_READ = 'on';
    const { service } = makeService(pool(), harshNow());
    expect(await adjustments(service)).toMatchObject({ excluded: 1, deferred: 0 });
  });

  it('on: a newer limit defers the account to its lift date; a missing doc changes nothing', async () => {
    process.env.ACCOUNT_HEALTH_READ = 'on';
    const until = new Date(Date.now() + 5 * DAY);
    const limited = makeService(pool(), { [MOBILE]: { spamStatus: 'limited', limitedUntil: until, verdictAt: new Date(Date.now() - HOUR), spamCheckedAt: new Date(Date.now() - HOUR) } });
    expect(await adjustments(limited.service)).toMatchObject({ excluded: 0, deferred: 1 });
    const missing = makeService(pool(), {});
    expect(await adjustments(missing.service)).toBeNull();
  });

  it('tie rule: harsh past the rest with a stale future pool limitedUntil, same verdict in accountHealth: on defers it as off does', async () => {
    const checked = new Date(Date.now() - 40 * DAY);
    const harshPool = () => [{ ...pool()[0], spamStatus: 'harsh', spamCheckedAt: checked, limitedUntil: new Date(Date.now() + 5 * DAY) }];
    const facet = { [MOBILE]: { spamStatus: 'harsh', limitedUntil: null, verdictAt: checked, spamCheckedAt: checked } };
    const off = makeService(harshPool(), facet);
    expect(await adjustments(off.service)).toMatchObject({ excluded: 0, deferred: 1 });
    process.env.ACCOUNT_HEALTH_READ = 'on';
    const on = makeService(harshPool(), facet);
    expect(await adjustments(on.service)).toMatchObject({ excluded: 0, deferred: 1 });
  });

  it('tie rule: free with a stale future pool limitedUntil, same verdict in accountHealth: on follows the free verdict (no deferral)', async () => {
    const checked = new Date(Date.now() - DAY);
    const freePool = () => [{ ...pool()[0], spamCheckedAt: checked, limitedUntil: new Date(Date.now() + 5 * DAY) }];
    const facet = { [MOBILE]: { spamStatus: 'free', limitedUntil: null, verdictAt: checked, spamCheckedAt: checked } };
    const off = makeService(freePool(), facet);
    expect(await adjustments(off.service)).toMatchObject({ excluded: 0, deferred: 1 });
    process.env.ACCOUNT_HEALTH_READ = 'on';
    const on = makeService(freePool(), facet);
    expect(await adjustments(on.service)).toBeNull();
  });
});
