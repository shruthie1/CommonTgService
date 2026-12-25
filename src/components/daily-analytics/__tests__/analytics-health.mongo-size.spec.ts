import { Logger } from '@nestjs/common';
import {
  AnalyticsHealthCheck,
  HISTORY_REALERT_DAYS,
  MONGO_SIZE_CRITICAL_MIB,
  MONGO_SIZE_WARN_MIB,
  PROBE_RETRIES,
  decideMongoSizeFindings,
} from '../analytics-health.check';

const MIB = 1024 * 1024;

describe('decideMongoSizeFindings (data + index vs the free plan quota)', () => {
  it('thresholds: 450 MiB warn, 475 MiB critical (quota may be 512,000,000 bytes = 488.3 MiB)', () => {
    expect([MONGO_SIZE_WARN_MIB, MONGO_SIZE_CRITICAL_MIB]).toEqual([450, 475]);
  });

  it.each([
    [449.99, []],
    [450, ['warn']],
    [474.99, ['warn']],
    [475, ['critical']],
    [520, ['critical']],
  ])('%s MiB => %j', (mib, levels) => {
    const f = decideMongoSizeFindings({ dbName: 'tgclients', dataBytes: mib * MIB, indexBytes: 0 });
    expect(f.map((x) => x.level)).toEqual(levels);
  });

  it('counts data plus index bytes; one stable key per level', () => {
    const [f] = decideMongoSizeFindings({ dbName: 'tgclients', dataBytes: 350 * MIB, indexBytes: 105 * MIB });
    expect(f).toMatchObject({ key: 'mongo:size:warn', kind: 'mongo', level: 'warn' });
    expect(f.text).toContain('455.0 MiB');
    expect(f.text).toContain('tgclients');
    expect(f.text).not.toMatch(/of 512|512 MiB/);
  });

  it('no measurement => no finding', () => {
    expect(decideMongoSizeFindings(undefined)).toEqual([]);
  });
});

describe('AnalyticsHealthCheck Mongo size alert', () => {
  // 2026-12-26 02:30 IST = 2026-12-25T21:00Z.
  const NOW = new Date('2026-12-25T21:00:00Z').getTime();
  const TODAY = '2026-12-26';
  const ECONN = { kind: 'query', message: 'connect ECONNREFUSED', code: 'ECONNREFUSED' };
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const healthyPg = (sql: string): any[] =>
    sql.includes('analytics_size_check') || sql.includes('analytics_rollup_ledger') || sql.includes('analytics_daily_parity')
      ? []
      : sql.includes('cron.job')
        ? [{ jobid: '7', status: 'succeeded', start_time: '2026-12-25T19:15:00Z', return_message: '1 row' }]
        : sql.includes('promotion_send')
          ? ['2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'].map((d) => ({ d, n: '1000' }))
          : [{ n: '42' }];

  function build(pg: (sql: string) => any[] | { error: any }, mib: number | Error) {
    const pgReader = {
      query: jest.fn(async (sql: string, _params: unknown[], onError?: (e: any) => void) => {
        const r = pg(sql);
        if (Array.isArray(r)) return r;
        onError?.(r.error);
        return undefined;
      }),
    };
    const stats = jest.fn(async () => {
      if (mib instanceof Error) throw mib;
      return { db: 'tgclients', dataSize: (mib - 100) * MIB, indexSize: 100 * MIB };
    });
    const mongo = { db: { databaseName: 'tgclients', stats } };
    const check = new AnalyticsHealthCheck(pgReader as any, mongo as any);
    const notify = jest.fn().mockResolvedValue(true);
    check.notify = notify;
    check.sleep = jest.fn().mockResolvedValue(undefined);
    return { check, notify, stats };
  }

  it('healthy Postgres, Mongo under 450 MiB: no alert, state empty', async () => {
    const { check, notify, stats } = build(healthyPg, 449);
    const r = await check.runWithState(NOW, {});
    expect(stats).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(r.historyAlerts).toEqual({});
  });

  it('healthy Postgres, Mongo at 455 MiB: one warn alert on the existing bot path', async () => {
    const { check, notify } = build(healthyPg, 455);
    const r = await check.runWithState(NOW, {});
    expect(notify).toHaveBeenCalledTimes(1);
    const msg = notify.mock.calls[0][0];
    expect(msg.severity).toBe('error');
    expect(msg.details.join('\n')).toContain('Mongo tgclients data + index 455.0 MiB');
    expect(r.historyAlerts).toEqual({ 'mongo:size:warn': TODAY });
  });

  it('Postgres down: the Mongo alert still goes out with the unreachable line; history keys kept', async () => {
    const { check, notify } = build(() => ({ error: ECONN }), 495);
    const previous = { 'size:warn:db:x': '2026-12-24' };
    const r = await check.runWithState(NOW, previous);
    expect(notify).toHaveBeenCalledTimes(1);
    const msg = notify.mock.calls[0][0];
    expect(msg.severity).toBe('critical');
    expect(msg.details[0]).toMatch(/^Postgres unreachable/);
    expect(msg.details.join('\n')).toContain('critical');
    expect(r.historyAlerts).toEqual({ ...previous, 'mongo:size:critical': TODAY });
    expect((check as any).sleep).toHaveBeenCalledTimes(PROBE_RETRIES);
  });

  it('Postgres not configured: the Mongo alert still goes out', async () => {
    const { check, notify } = build(() => ({ error: { kind: 'disabled', message: 'ANALYTICS_DB_URL not set' } }), 470);
    const r = await check.runWithState(NOW, {});
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].details).toEqual([expect.stringContaining('Mongo tgclients data + index 470.0 MiB')]);
    expect(r.historyAlerts).toEqual({ 'mongo:size:warn': TODAY });
  });

  it('Postgres not configured, Mongo fine: no alert, old Mongo key forgotten', async () => {
    const { check, notify } = build(() => ({ error: { kind: 'disabled', message: 'x' } }), 300);
    const r = await check.runWithState(NOW, { 'mongo:size:warn': '2026-12-25', 'job:missing': '2026-12-25' });
    expect(notify).not.toHaveBeenCalled();
    expect(r.historyAlerts).toEqual({ 'job:missing': '2026-12-25' });
  });

  it('warn alerted yesterday, critical today: alerts again straight away', async () => {
    const { check, notify } = build(healthyPg, 491);
    const r = await check.runWithState(NOW, { 'mongo:size:warn': '2026-12-25' });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].severity).toBe('critical');
    expect(r.historyAlerts).toEqual({ 'mongo:size:critical': TODAY });
  });

  it('a persisting warn is not re-sent until the weekly repeat', async () => {
    const quiet = build(healthyPg, 455);
    const r1 = await quiet.check.runWithState(NOW, { 'mongo:size:warn': '2026-12-25' });
    expect(quiet.notify).not.toHaveBeenCalled();
    expect(r1.suppressed.join('\n')).toContain('Mongo tgclients');
    expect(r1.historyAlerts).toEqual({ 'mongo:size:warn': '2026-12-25' });

    const weekOld = new Date(Date.parse(`${TODAY}T00:00:00Z`) - HISTORY_REALERT_DAYS * 86_400_000).toISOString().slice(0, 10);
    const again = build(healthyPg, 455);
    const r2 = await again.check.runWithState(NOW, { 'mongo:size:warn': weekOld });
    expect(again.notify).toHaveBeenCalledTimes(1);
    expect(r2.historyAlerts).toEqual({ 'mongo:size:warn': TODAY });
  });

  it('Postgres down and the alert is not delivered: the Mongo key is not recorded, so the next run re-sends', async () => {
    const { check, notify } = build(() => ({ error: ECONN }), 455);
    notify.mockResolvedValue(false);
    const r = await check.runWithState(NOW, {});
    expect(r.historyAlerts).toEqual({});
  });

  it('a failed Mongo size read alerts through the same path and does not block the Postgres checks', async () => {
    const { check, notify } = build(healthyPg, new Error('not authorized on tgclients'));
    const r = await check.runWithState(NOW, {});
    expect(notify).toHaveBeenCalledTimes(1);
    expect(r.problems).toEqual([expect.stringContaining('Mongo size could not be read: not authorized on tgclients')]);
    expect(r.historyAlerts).toEqual({ 'mongo:unreadable': TODAY });
  });

  it('a failed Mongo size read repeats weekly, not nightly', async () => {
    const { check, notify } = build(healthyPg, new Error('boom'));
    const r = await check.runWithState(NOW, { 'mongo:unreadable': '2026-12-25' });
    expect(notify).not.toHaveBeenCalled();
    expect(r.historyAlerts).toEqual({ 'mongo:unreadable': '2026-12-25' });
  });

  it('a failed Mongo size read with Postgres down: both reported in one message', async () => {
    const { check, notify } = build(() => ({ error: ECONN }), new Error('boom'));
    const r = await check.runWithState(NOW, {});
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].details).toEqual([expect.stringMatching(/^Postgres unreachable/), expect.stringContaining('Mongo size could not be read')]);
    expect(r.historyAlerts).toEqual({ 'mongo:unreadable': TODAY });
  });
});
