import { webFunnelBlock } from '../monitor-web-funnel';

// Pure web funnel rules (review 2026-12-24). Clock-free: asOf is pinned.
const range = { from: '2026-12-20', to: '2026-12-22' };
const asOf = Date.parse('2026-12-24T06:00:00Z');
const credit = (chat: string, iso: string) => ({ client: 'alpha1', chat, ms: Date.parse(iso), amount: 50, revenue: 50, clean: true, web: true }) as any;

describe('webFunnelBlock cohort', () => {
  it('no step counts before "opened" is tracked: uploads and credits stay null, not a number', () => {
    const b = webFunnelBlock({
      users: [],
      proofs: [{ chat: 'web_v1', c: 'alpha1', ms: Date.parse('2026-12-21T06:00:00Z') }],
      credits: [credit('web_v1', '2026-12-21T07:00:00Z')],
      first: new Map([['web_v1', '2026-12-21']]),
      range,
      client: null,
      asOf,
    });
    expect(b.steps.map((s) => s.visitors)).toEqual([null, null, null, null, null, null, null]);
  });

  it('later steps are subsets of opened and stop at the range end', () => {
    const opened = Date.parse('2026-12-20T06:00:00Z');
    const b = webFunnelBlock({
      users: [{ u: 'v1', c: 'alpha1', opened }, { u: 'v2', c: 'alpha1', opened: Date.parse('2026-12-10T06:00:00Z') }],
      proofs: [{ chat: 'web_v2', c: 'alpha1', ms: Date.parse('2026-12-21T06:00:00Z') }],
      credits: [credit('web_v1', '2026-12-23T07:00:00Z'), credit('web_v2', '2026-12-21T07:00:00Z')],
      first: new Map([['web_v1', '2026-12-23'], ['web_v2', '2026-12-21']]),
      range,
      client: null,
      asOf,
    });
    const by = Object.fromEntries(b.steps.map((s) => [s.key, s.visitors]));
    expect(by.opened).toBe(1);
    expect(by.uploaded).toBe(0); // v2 opened before the range
    expect(by.credited).toBe(0); // v1 paid after the range end, v2 is not in the cohort
  });
});
