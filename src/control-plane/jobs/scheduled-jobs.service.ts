import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Types, type Connection } from 'mongoose';
import { randomUUID } from 'crypto';
import * as schedule from 'node-schedule-tz';
import {
  ActiveChannelsService,
  ClientService,
  Stat1Service,
} from '../../components';
import { sendBotNotice } from '../../utils/bot-notice';
import { AppService } from '../../app.service';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { AccountMaintenanceService } from '../maintenance/account-maintenance.service';
import { AnalyticsHealthCheck } from '../../components/daily-analytics/analytics-health.check';
import { PoolSnapshotWriter } from '../../components/monitor/pool-snapshot.writer';
import { PaymentHealthService } from '../../components/payment-health/payment-health.service';
import { ClientChannelPostsService } from '../../components/client-channels/client-channel-posts.service';
import { WebPushService } from '../../components/web-push/web-push.service';
import { ReviewAlertsService } from '../../components/review-alerts/review-alerts.service';
import { UpiAccountsService } from '../../components/upi-accounts/upi-accounts.service';

const IST = 'Asia/Kolkata';
/**
 * Swap-maintenance run claim. Worst case per run (design doc "Amplification bound"): <=54 SpamBot
 * probes x 25 s hard cap = 22.5 min, plus <=9 cutovers (connect + getMe + restart call + retire), not
 * individually capped, budgeted at 2 min each = 18 min: ~40 min (estimated from the code's timeouts,
 * not measured live). 60 min leaves margin. The next slot skips while this claim is live, so the claim
 * must outlive the run; a crashed run blocks at most the next one or two slots.
 */
export const SWAP_MAINTENANCE_CLAIM_TTL_MS = 60 * 60 * 1000;
/**
 * Keys the scheduler owns on a controlPlaneJobRuns doc. A task outcome is spread into the completion $set, so these
 * are dropped from it first (schema audit A1, owner 2026-11-21): a task can never overwrite the lease state.
 */
export const JOB_RUN_RESERVED_KEYS = ['_id', 'startedAt', 'completedAt', 'leaseOwner', 'leaseExpiresAt', 'claimToken', 'failedAt', 'error'] as const;
/** userData retention: 05:13 IST daily (UMS scheduler). */
export const USER_DATA_RETENTION_CRON = '13 5 * * *';
/**
 * userData retention claim. Estimated worst case (not measured live): scan + 10,000 rows in 50 batches of 200 with a
 * 3 s pause and five check reads each, plus reading the full rows for the archive at ~95 KB/s: about 15-25 min. 2 h
 * leaves margin; the claim key is per IST day, so the next night is never blocked.
 */
export const USER_DATA_RETENTION_CLAIM_TTL_MS = 2 * 60 * 60 * 1000;
/** Daily user reset: payers (payAmount > 10) whose reply window passed this many messages get it reopened. */
export const DAILY_RESET_WINDOW_ABOVE = 30;
/** ...at this windowCount (tg-platform @tg/parked/constants WINDOW_COUNT_ESTABLISHED; the old totalCount reset value). */
export const DAILY_RESET_WINDOW_VALUE = 10;

@Injectable()
export class ScheduledJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ScheduledJobsService.name);
  private readonly jobs: Array<{ cancel: () => unknown }> = [];
  private readonly startupTimers: NodeJS.Timeout[] = [];
  private readonly owner = `${process.env.HOSTNAME || 'control-plane'}:${process.pid}`;

  constructor(
    private readonly config: RuntimeConfigService,
    private readonly appService: AppService,
    private readonly maintenance: AccountMaintenanceService,
    private readonly clientService: ClientService,
    private readonly activeChannelsService: ActiveChannelsService,
    private readonly stat1Service: Stat1Service,
    // Use Nest's configured connection. Importing the global mongoose singleton is
    // unsafe in the bundled runtime: it can be a different module instance from
    // the one MongooseModule connected, leaving scheduled jobs falsely "offline".
    @InjectConnection() private readonly connection: Connection,
    private readonly analyticsHealth: AnalyticsHealthCheck,
    private readonly poolSnapshot: PoolSnapshotWriter,
    @Optional() private readonly paymentHealth?: PaymentHealthService,
    @Optional() private readonly channelPosts?: ClientChannelPostsService,
    @Optional() private readonly webPushService?: WebPushService,
    @Optional() private readonly reviewAlerts?: ReviewAlertsService,
    @Optional() private readonly upiAccounts?: UpiAccountsService,
  ) {}

  onModuleInit(): void {
    const owners = this.config.activeSchedulers();
    this.logger.log(
      owners.length
        ? `Scheduler owner enabled: ${owners[0]}`
        : 'No scheduler owner enabled; API-only control-plane process',
    );
    this.registerCmsJobs();
    this.registerUmsJobs();
    this.registerUmsTestJobs();
    this.logger.log(`Scheduler registration complete: ${this.jobs.length} jobs`);
  }

  onModuleDestroy(): void {
    for (const job of this.jobs) job.cancel();
    for (const timer of this.startupTimers) clearTimeout(timer);
  }

  private register(
    name: string,
    cron: string,
    task: () => Promise<void>,
    options: { quiet?: boolean } = {},
  ): void {
    const job = schedule.scheduleJob(name, cron, IST, async () => {
      try {
        // quiet: a minute job logs only failures (and what the task logs itself), not start/complete lines.
        if (!options.quiet) this.logger.log(`Starting scheduled job: ${name}`);
        await task();
        if (!options.quiet) this.logger.log(`Completed scheduled job: ${name}`);
      } catch (error) {
        this.logger.error(
          `Scheduled job failed: ${name}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    });
    if (!job) throw new Error(`Unable to register scheduled job ${name}`);
    this.jobs.push(job);
    this.logger.log(`Registered scheduled job: ${name} (${cron}, ${IST})`);
  }

  private registerCmsJobs(): void {
    if (!this.config.enabled('CMS_SCHEDULER')) return;

    this.register('cms-client-channel-posts', '*/10 * * * *', async () => {
      await this.channelPosts?.runDuePosts();
    });

    this.register('cms-web-push-reminders', '*/30 * * * *', async () => {
      await this.webPushService?.dispatchDueReminders();
    });

    // Review push alerts to operator phones (docs/design/2026-12-26-review-push-alerts.md). Every minute; with no
    // subscription one read and done. One process per run by its own lease row (controlPlaneJobRuns 'review-alerts').
    this.register('cms-review-alerts', '* * * * *', async () => {
      await this.reviewAlerts?.runOnce();
    }, { quiet: true });

    // UPI accounts (upi-accounts.service.ts): every 5 min keep clients.qrId on a usable id and bring it home. Empty
    // upiAccounts collection = one count and done. One process per run by its own lease row (controlPlaneJobRuns
    // 'upi-accounts'), the same lease the API writes take.
    this.register('cms-upi-accounts', '*/5 * * * *', async () => {
      await this.upiAccounts?.reconcile();
    }, { quiet: true });

    // Run buffer warmup advancement 4× daily (was once) at spread, non-round IST times so no
    // fixed-interval fingerprint and each run stays a SMALL batch. Throughput comes from
    // frequency, not per-run density (anti-detection); the self-healing cap keeps each run small
    // and the sensitive sub-cap keeps high-risk actions sparse per run.
    this.register('cms-buffer-check', '17 1,7,13,19 * * *', () =>
      this.appService.checkBufferClients(),
    );
    // CMS owns buffer READY rotation. Run at most one candidate each hour;
    // the service-level maintenance lock safely defers while check/join work is active.
    this.register('cms-buffer-ready-rotation', '45 * * * *', async () => {
      await this.appService.rotateReadyBufferClients();
    });
    this.register('cms-buffer-join', '0 */3 * * *', () =>
      this.appService.joinBufferClients(),
    );
    // Weekly reconnect (owner 2026-12-02): every buffer entry connected at least once a week, on this
    // process's join lane (BaseClientService.runReconnectChecks). Every 4 h (owner 2026-12-04); each run
    // stops at BUFFER_RECONNECT_TIME_LIMIT_MS (3 h 50 min), and a new run stops an old one still running.
    this.register('cms-buffer-reconnect', '17 */4 * * *', () =>
      this.appService.runBufferReconnectChecks(),
    );
    // Postgres analytics health for YESTERDAY (IST): read-only counts, Telegram alert on a gap
    // (review L8). 02:30 IST leaves the tg-platform sink and the 00:xx rollups time to land.
    // Run-claimed per IST day (controlPlaneJobRuns) so two processes with the CMS scheduler send one alert.
    this.register('cms-analytics-health', '30 2 * * *', () => this.runAnalyticsHealth());
    // Hourly pool gauges into Postgres pool_snapshot (one INSERT, ON CONFLICT DO NOTHING). Run-claimed per
    // UTC hour so one CMS-scheduler process writes. IST :03 = UTC :33, so ts_hour is the current UTC hour.
    // The writer never throws: a failed hour is recorded as completed with its outcome and stays a gap.
    this.register('cms-pool-snapshot', '3 * * * *', () => this.runPoolSnapshot());
    // Daily payment health report for YESTERDAY (IST), owner 2026-11-11: credited proofs vs payment_event rows,
    // possible double credits, holds / fake flags by reason, processes behind the newest build. Read-only; sent to the
    // ops channel (PAYMENT_HEALTH_REPORT_ENABLED off = computed and logged, not sent). Run-claimed per IST day.
    this.register('cms-payment-health', '0 9 * * *', () => this.runPaymentHealth());
    // Degraded swap fallback (docs/design/2026-10-24-degraded-swap-fallback.md): every 30 min a
    // swap-maintenance run (rescue dead mains, upgrade degraded clients, refill limited mains); daily
    // summary at 10:05 IST. Both run-claimed so two CMS-scheduler processes never double-swap or
    // double-alert.
    // Claim TTL SWAP_MAINTENANCE_CLAIM_TTL_MS covers the worst-case run, and a slot does not start
    // while the previous slot's run still holds its claim, so two runs never overlap.
    this.register('cms-swap-maintenance', '7,37 * * * *', () => {
      const now = new Date();
      return this.runClaimed(`swap-maintenance:${this.halfHourSlotKey(now)}`, 'swap maintenance', async () => {
        const results = await this.clientService.runSwapMaintenance();
        return { results };
      }, {
        ttlMs: SWAP_MAINTENANCE_CLAIM_TTL_MS,
        blockedBy: `swap-maintenance:${this.halfHourSlotKey(new Date(now.getTime() - 30 * 60 * 1000))}`,
      });
    });
    this.register('cms-degraded-summary', '5 10 * * *', () =>
      this.runClaimed(`degraded-summary:${this.istDateKey()}`, 'degraded summary', async () => {
        const summary = await this.clientService.sendDegradedSummary();
        return { summary };
      }),
    );
    this.register('cms-buffer-info-refresh', '25 0 * * *', async () => {
      // Original CMS used the UTC calendar day with an IST schedule.
      if (new Date().getUTCDate() % 5 === 0)
        await this.appService.updateBufferClientInfo();
    });
    if (!this.enabled('LOCAL_SERVER')) {
      this.afterStartup('cms-buffer-initial-join', 60_000, () =>
        this.appService.joinBufferClients(),
      );
    }
  }

  /**
   * UMS owns the production promote-client lifecycle.  Keep these Telegram
   * operations on the UMS process so CMS buffer work and UMS-test maintenance
   * cannot create a second promote-client worker.
   */
  private registerUmsJobs(): void {
    if (!this.config.enabled('UMS_SCHEDULER')) return;

    // Run promote warmup advancement 4× daily (was once) at spread IST times OFFSET from the
    // buffer-check hours so CMS and UMS never do sensitive Telegram work simultaneously. Same
    // anti-detection posture: small self-healing per-run batch + sensitive sub-cap; frequency,
    // not density, provides the throughput to drain the (larger) promote backlog.
    this.register('maintenance-promote-client-check', '43 4,10,16,22 * * *', () =>
      this.maintenance.checkPromoteClients(),
    );
    // Keep promote joins independently paced and owned by UMS.  It is
    // intentionally not chained to UMS-test's raw-user processing run.
    this.register('maintenance-promote-client-join', '20 */3 * * *', async () => {
      await this.maintenance.preparePromoteClientJoin();
    });
    // Weekly reconnect for promote entries, on the same UMS process (and lane) as promote joins.
    this.register('maintenance-promote-reconnect', '37 * * * *', async () => {
      await this.maintenance.runPromoteReconnectChecks();
    });
    this.register('maintenance-promote-info-refresh', '25 0 * * *', async () => {
      // Original UMS-test used the UTC calendar day with an IST schedule.
      if (new Date().getUTCDate() % 4 === 0) {
        try {
          await sendBotNotice('pppl', { title: 'Updating promote' });
        } catch (error) {
          this.logger.error(
            'UMS promote-info notification failed; continuing update',
            error instanceof Error ? error.stack : String(error),
          );
        }
        await this.maintenance.refreshPromoteClientInfo();
      }
    });
    // UMS owns promote-client rotation. Run one paced rotation attempt each
    // hour; the maintenance service itself serializes this against joins/checks
    // and selects at most one eligible account per invocation.
    this.register('maintenance-promote-ready-rotation', '55 * * * *', async () => {
      await this.maintenance.rotateReadyPromoteClients();
    });
    this.afterStartup('ums-promote-initial-join', 4 * 60_000, () =>
      this.maintenance.preparePromoteClientJoin(),
    );
    this.register('maintenance-daily-promote-stats-reset', '25 0 * * *', () =>
      this.runDailyPromoteReset(),
    );
    // Timestamps clear + userData clean-up of idle never-paid people (owner 2026-12-25). UMS scheduler only (one
    // process), and run-claimed per IST day so a second process or a restart never runs it twice. 05:13 IST: after
    // the 00:25-00:45 resets, 02:30 analytics health, 03:00/03:20 joins and 03:30 bot repair; off the */10 and :03/:07
    // marks of the CMS jobs.
    this.register('ums-user-data-retention', USER_DATA_RETENTION_CRON, () =>
      this.runClaimed(`user-data-retention:${this.istDateKey()}`, 'userData retention',
        () => this.appService.runUserDataRetention(), { ttlMs: USER_DATA_RETENTION_CLAIM_TTL_MS }),
    );
    this.register(
      'maintenance-daily-promote-stats-reset-recovery',
      '30,45 0 * * *',
      () => this.runDailyPromoteReset(),
    );
    if (this.isDailyResetRecoveryWindow()) {
      this.afterStartup('ums-daily-promote-reset-recovery', 15_000, () =>
        this.isDailyResetRecoveryWindow() ? this.runDailyPromoteReset() : Promise.resolve(),
      );
    }
  }

  /**
   * UMS-test owns raw-user processing and general maintenance.  It never runs
   * CMS buffer or UMS promote lifecycle jobs; the user query also excludes
   * every mobile currently present in either lifecycle pool.
   */
  private registerUmsTestJobs(): void {
    if (!this.config.enabled('UMS_TEST_SCHEDULER')) return;

    this.register('maintenance-process-users', '0 */3 * * *', async () => {
      await this.maintenance.processEligibleUsers(400, 0);
    });
    this.register('maintenance-refresh-map-and-stat1', '0 * * * *', async () => {
      await this.clientService.refreshMap();
      await this.stat1Service.deleteAll();
    });
    this.register(
      'maintenance-active-channel-message-deletion-counters',
      '25 0 * * *',
      async () => {
        // Original UMS-test evaluated UTC day, despite using an IST schedule.
        const utcDay = new Date().getUTCDate();
        if (utcDay % 7 === 0) {
          this.logger.log('UMS-test maintenance branch=day-mod-7');
          await sendBotNotice('pppl', { title: 'Reset banned' });
          setTimeout(async () => {
            // await this.activeChannelsService.resetAvailableMsgs();
            // await this.activeChannelsService.updateBannedChannels();
            // await this.activeChannelsService.updateDefaultReactions();
          }, 30_000);
        }
        if (utcDay % 9 !== 0) return;
        this.logger.log('UMS-test maintenance branch=day-mod-9-message-deletion-counters');
        await new Promise<void>((resolve) => setTimeout(resolve, 30_000));
        await this.activeChannelsService.resetMessageDeletionCounters();
      },
    );
    // Legacy UMS-test owned the daily user-reporting window. Keep it separate
    // from UMS's promoteStats reset: stats2 powers tg-aut /getuserstats2,
    // while promoteStats belongs to the promote lifecycle owner.
    this.register('maintenance-daily-user-stats-reset', '25 0 * * *', () =>
      this.runDailyUserStatsReset(),
    );
    this.register(
      'maintenance-daily-user-stats-reset-recovery',
      '30,45 0 * * *',
      () => this.runDailyUserStatsReset(),
    );
    if (this.isDailyResetRecoveryWindow()) {
      this.afterStartup('ums-test-daily-user-stats-reset-recovery', 15_000, () =>
        this.isDailyResetRecoveryWindow() ? this.runDailyUserStatsReset() : Promise.resolve(),
      );
    }
    // No startup run of processEligibleUsers: it re-logged into up to 400
    // accounts 120 s after every restart, on top of the 3-hourly cron above.
  }

  private afterStartup(
    name: string,
    delayMs: number,
    task: () => Promise<unknown>,
  ): void {
    const timer = setTimeout(() => {
      this.logger.log(`Starting startup task: ${name}`);
      task()
        .then(() => this.logger.log(`Completed startup task: ${name}`))
        .catch((error) =>
          this.logger.error(
            `Startup task failed: ${name}`,
            error instanceof Error ? error.stack : String(error),
          ),
        );
    }, delayMs);
    this.startupTimers.push(timer);
  }

  private enabled(name: string): boolean {
    return ['1', 'true', 'yes', 'on'].includes(
      (process.env[name] || '').trim().toLowerCase(),
    );
  }

  private istDateKey(now: Date = new Date()): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: IST,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .format(now)
      .replace(/\//g, '-');
  }

  private isDailyResetRecoveryWindow(): boolean {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: IST,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date());
    const value = (type: string) =>
      Number(parts.find((part) => part.type === type)?.value || 0);
    const minutes = value('hour') * 60 + value('minute');
    // A restart after 01:00 must still catch up a missed reset. The IST-day claim
    // and per-row reset stamp make this safe when today's reset already completed.
    // Before 00:25, leave the regular rollover time intact.
    return minutes >= 25;
  }

  /** UTC half-hour slot, e.g. 2026-10-24T05:30, used as the run-claim key of a 30-min job. */
  private halfHourSlotKey(now: Date = new Date()): string {
    const slot = new Date(Math.floor(now.getTime() / (30 * 60 * 1000)) * 30 * 60 * 1000);
    return slot.toISOString().slice(0, 16);
  }

  /** Run `task` once per jobId across processes (controlPlaneJobRuns lease), recording the outcome. */
  private async runClaimed(
    jobId: string,
    label: string,
    task: () => Promise<Record<string, unknown>>,
    options: { ttlMs?: number; blockedBy?: string } = {},
  ): Promise<void> {
    const db = this.requireDatabase(label);
    const runs = db.collection<any>('controlPlaneJobRuns');
    if (options.blockedBy) {
      const previous = await runs.findOne({ _id: options.blockedBy, completedAt: { $exists: false }, leaseExpiresAt: { $gt: new Date() } });
      if (previous) {
        this.logger.warn(`${label} skipped: ${options.blockedBy} is still running (${previous.leaseOwner})`);
        return;
      }
    }
    const token = await this.claimJob(runs, jobId, options.ttlMs);
    if (!token) {
      this.logger.warn(`${label} already claimed or completed: ${jobId}`);
      return;
    }
    try {
      const outcome = this.withoutReservedKeys(jobId, await task());
      await this.finishRun(runs, jobId, token, 'complete',
        { $set: { completedAt: new Date(), ...outcome }, $unset: { leaseOwner: '', leaseExpiresAt: '' } });
    } catch (error) {
      await this.finishRun(runs, jobId, token, 'fail', this.failureUpdate(error));
      throw error;
    }
  }

  /** A task outcome without the scheduler-owned keys (A1). Logs `job-run kind=reserved_key_dropped` when any was there. */
  private withoutReservedKeys(jobId: string, outcome: Record<string, unknown> | null | undefined): Record<string, unknown> {
    const out: Record<string, unknown> = { ...(outcome ?? {}) };
    const dropped = JOB_RUN_RESERVED_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(out, k));
    for (const k of dropped) delete out[k];
    if (dropped.length) this.logger.warn(`job-run kind=reserved_key_dropped job=${jobId} keys=${dropped.join(',')}`);
    return out;
  }

  /** The failure write: failure history kept (owner 2026-11-21); an expired lease permits a safe restart/manual retry. */
  private failureUpdate(error: unknown): Record<string, unknown> {
    return {
      $set: { failedAt: new Date(), error: error instanceof Error ? error.message : String(error), leaseExpiresAt: new Date(0) },
      $unset: { leaseOwner: '' },
    };
  }

  /**
   * Every terminal write (complete / fail) matches `_id` + this claim's token (A4, owner 2026-11-21). A run that
   * outlived its lease and was reclaimed cannot complete or release the new claimant's run: the write matches
   * nothing and logs `job-run kind=terminal_skip reason=lease_lost`. Returns whether the write matched.
   */
  private async finishRun(runs: any, jobId: string, token: string, phase: 'complete' | 'fail', update: Record<string, unknown>): Promise<boolean> {
    const result = await runs.updateOne({ _id: jobId, claimToken: token }, update);
    if (result?.matchedCount === 1) return true;
    this.logger.warn(`job-run kind=terminal_skip reason=lease_lost job=${jobId} phase=${phase}`);
    return false;
  }

  /** UTC hour, e.g. 2026-11-07T05, the run-claim key of the hourly pool snapshot. */
  private utcHourKey(now: Date = new Date()): string {
    return now.toISOString().slice(0, 13);
  }

  private runPaymentHealth(): Promise<void> {
    const service = this.paymentHealth;
    if (!service) {
      this.logger.warn('payment health report skipped: PaymentHealthService not provided');
      return Promise.resolve();
    }
    return this.runClaimed(`payment-health:${this.istDateKey()}`, 'payment health report', () => service.runDaily());
  }

  private runPoolSnapshot(now: Date = new Date()): Promise<void> {
    return this.runClaimed(`pool-snapshot:${this.utcHourKey(now)}`, 'pool snapshot', async () => {
      const outcome = await this.poolSnapshot.run();
      return { outcome };
    });
  }

  private async runAnalyticsHealth(): Promise<void> {
    const db = this.requireDatabase('analytics health check');
    const runs = db.collection<any>('controlPlaneJobRuns');
    const jobId = `analytics-health:${this.istDateKey()}`;
    const token = await this.claimJob(runs, jobId);
    if (!token) {
      this.logger.warn(`Analytics health check already claimed or completed: ${jobId}`);
      return;
    }
    try {
      // Guardrail dedupe state from the last completed day (anchored _id prefix uses the _id index).
      const previous = await runs
        .find({ _id: { $regex: /^analytics-health:/ }, completedAt: { $exists: true } })
        .sort({ completedAt: -1 })
        .limit(1)
        .next();
      const retentionKilled = await this.checkKilledRetention(runs, previous?.retentionKilled ?? null);
      const { problems, suppressed, historyAlerts } = await this.analyticsHealth.runWithState(
        Date.now(),
        previous?.historyAlerts ?? {},
      );
      await this.finishRun(runs, jobId, token, 'complete', {
        $set: { completedAt: new Date(), problems, suppressed, historyAlerts, retentionKilled },
        $unset: { leaseOwner: '', leaseExpiresAt: '' },
      });
    } catch (error) {
      await this.finishRun(runs, jobId, token, 'fail', this.failureUpdate(error));
      throw error;
    }
  }

  /**
   * A userData retention run that died without a terminal write (pm2 kill, crash: 2026-12-26) sends nothing itself.
   * Checked from the 02:30 IST analytics health run: the latest `user-data-retention:<IST day>` row before today (the
   * most recent day whose 05:13 run should be over) with startedAt, no completedAt, no failedAt and an ended lease is
   * alerted once on the notif channel, the path a failed run uses (AppService.runUserDataRetention). Returns that
   * row's _id for the run doc; `alreadyAlerted` (the previous analytics health run's value) is not sent again. A read
   * error is logged and does not stop the analytics check.
   */
  private async checkKilledRetention(runs: any, alreadyAlerted: string | null, now: Date = new Date()): Promise<string | null> {
    let row: any;
    try {
      row = await runs
        .find({ _id: { $regex: /^user-data-retention:/, $lt: `user-data-retention:${this.istDateKey(now)}` } })
        .sort({ _id: -1 })
        .limit(1)
        .next();
    } catch (error) {
      this.logger.warn(`userdata-retention kind=killed_check_failed error=${(error as Error)?.message ?? error}`);
      return null;
    }
    const lease = row?.leaseExpiresAt ? new Date(row.leaseExpiresAt).getTime() : 0;
    const killed = row && row.startedAt && !row.completedAt && !row.failedAt && lease < now.getTime();
    if (!killed) return null;
    const id = String(row._id);
    if (id === alreadyAlerted) return id;
    const startedAt = new Date(row.startedAt).toISOString();
    this.logger.error(`userdata-retention kind=killed job=${id} started=${startedAt} owner=${row.leaseOwner ?? '-'}`);
    const sent = await sendBotNotice('notif', {
      severity: 'error',
      title: 'userData clean-up did not finish',
      summary: `${id} started ${startedAt} and never completed or failed (process killed?). Check the ums log and the archive folder.`,
    }).catch(() => ({ sent: false }));
    // Not delivered: not recorded, so the next night sends it again.
    return sent?.sent === true ? id : alreadyAlerted;
  }

  private async runDailyPromoteReset(): Promise<void> {
    const db = this.requireDatabase('daily promoteStats reset');

    const jobId = `daily-promote-stats-reset:${this.istDateKey()}`;
    const runs = db.collection<any>('controlPlaneJobRuns');
    const token = await this.claimJob(runs, jobId);
    if (!token) {
      this.logger.warn(
        `Daily promoteStats reset already claimed or completed: ${jobId}`,
      );
      return;
    }

    let resetRows: Array<[string, number]> = [];
    let alreadyReset = 0;
    try {
      const promoteStats = db.collection<any>('promoteStats');
      // Idempotent per run (batch 5, owner 2026-11-21): every reset row is stamped resetRunId = jobId, and the reset
      // matches only rows without this run's stamp. A re-claim after a failed finishRun (or a retry after a partial
      // updateMany) resets only the rows this run has not reset yet, so sends counted since are never wiped again.
      alreadyReset = await promoteStats.countDocuments({ resetRunId: jobId });
      if (alreadyReset > 0) {
        this.logger.warn(`daily-promote-reset kind=already_reset job=${jobId} rows=${alreadyReset}`);
      }
      const stats = await promoteStats
        .find(
          { resetRunId: { $ne: jobId } },
          { projection: { client: 1, totalCount: 1, lastUpdatedTimeStamp: 1 } },
        )
        .toArray();
      resetRows = stats.map(
        (stat): [string, number] => [
          String(stat.client || 'unknown').toUpperCase(),
          Number(stat.totalCount || 0),
        ],
      );
      const result = await this.resetPromoteStatsWithRetries(promoteStats, jobId);
      await this.finishRun(runs, jobId, token, 'complete', {
        $set: {
          completedAt: new Date(),
          resetMatchedCount: result.matchedCount,
          resetModifiedCount: result.modifiedCount,
        },
        $unset: { leaseOwner: '', leaseExpiresAt: '' },
      });
    } catch (error) {
      await this.finishRun(runs, jobId, token, 'fail', this.failureUpdate(error));
      throw error;
    }

    // A re-claim that found every row already reset by this run has nothing new to report (the first notice may
    // already be out); the already_reset line above records it.
    if (alreadyReset > 0 && resetRows.length === 0) return;
    try {
      await sendBotNotice('pppl', {
        severity: 'success',
        title: 'Daily reset',
        summary: `${resetRows.length} clients, ${resetRows.reduce((sum, [, n]) => sum + n, 0)} promotions before reset`,
        tables: [{ columns: ['Client', 'Promotions'], rows: resetRows, numeric: [1] }],
      });
    } catch (error) {
      this.logger.error(
        'Daily promoteStats reset completed, but its notification failed',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * Restores the legacy UMS-test reporting-window reset without reviving the
   * old mixed maintenance job. `stats2` is tg-aut's daily window (/getuserstats2,
   * paid-today payAmount, the dailyPaidCountedAt marker keyed by the IST day).
   * Only rows CREATED before today 00:00 IST (ObjectId time) are deleted: the
   * job runs at 00:25 IST, and a row created after midnight already holds
   * today's funnel event or payment marker (stats2 audit B2, owner 2026-11-20).
   * The paid-user adjustment is the other legacy operation from that window.
   */
  private async runDailyUserStatsReset(): Promise<void> {
    const db = this.requireDatabase('daily user stats reset');
    const now = new Date();
    const dayKey = this.istDateKey(now);
    const jobId = `daily-user-stats-reset:${dayKey}`;
    const runs = db.collection<any>('controlPlaneJobRuns');
    const token = await this.claimJob(runs, jobId);
    if (!token) {
      this.logger.warn(
        `Daily user stats reset already claimed or completed: ${jobId}`,
      );
      return;
    }

    try {
      const result = await this.resetUserStatsWithRetries(
        db.collection<any>('stats2'),
        db.collection<any>('userData'),
        new Date(`${dayKey}T00:00:00+05:30`),
      );
      await this.finishRun(runs, jobId, token, 'complete', {
        $set: {
          completedAt: new Date(),
          stats2DeletedCount: result.stats2DeletedCount,
          paidUsersMatchedCount: result.paidUsersMatchedCount,
          paidUsersModifiedCount: result.paidUsersModifiedCount,
        },
        $unset: { leaseOwner: '', leaseExpiresAt: '' },
      });
    } catch (error) {
      await this.finishRun(runs, jobId, token, 'fail', this.failureUpdate(error));
      throw error;
    }
  }

  /** Resets only rows not yet stamped with `runId` (see runDailyPromoteReset), so every attempt is safe to repeat. */
  private async resetPromoteStatsWithRetries(
    promoteStats: any,
    runId: string,
  ): Promise<{ matchedCount: number; modifiedCount: number }> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const now = Date.now();
        return await promoteStats.updateMany(
          { resetRunId: { $ne: runId } },
          {
            $set: {
              totalCount: 0,
              uniqueChannels: 0,
              releaseDay: now,
              lastUpdatedTimeStamp: now,
              data: {},
              resetRunId: runId,
            },
          },
        );
      } catch (error) {
        lastError = error;
        this.logger.warn(
          `Daily promoteStats reset attempt ${attempt}/3 failed`,
        );
        if (attempt < 3)
          await new Promise<void>((resolve) => setTimeout(resolve, 30_000));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * `cutoff` = today 00:00 IST. Every attempt (and every recovery run) issues the same
   * bounded delete, so a retry after a failed userData update can never erase rows of today.
   * tg-aut's paid-today readers also require today's dailyPaidCountedAt, so a row of yesterday never counts as a
   * payer of today while it waits for this run.
   */
  private async resetUserStatsWithRetries(
    stats2: any,
    userData: any,
    cutoff: Date,
  ): Promise<{
    stats2DeletedCount: number;
    paidUsersMatchedCount: number;
    paidUsersModifiedCount: number;
  }> {
    let lastError: unknown;
    // Rows deleted by every attempt: a retry after a failed userData update runs the same bounded delete again
    // (it finds nothing new), and the count of an earlier attempt is kept, not lost.
    let stats2DeletedCount = 0;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const now = Date.now();
        const stats2Result = await stats2.deleteMany({
          _id: { $lt: Types.ObjectId.createFromTime(Math.floor(cutoff.getTime() / 1000)) },
        });
        stats2DeletedCount += stats2Result.deletedCount ?? 0;
        this.logger.log(
          `stats2-reset kind=deleted count=${stats2Result.deletedCount ?? 0} cutoff=${cutoff.toISOString()} attempt=${attempt}`,
        );
        const paidUsersResult = await userData.updateMany(
          { payAmount: { $gt: 10 }, windowCount: { $gt: DAILY_RESET_WINDOW_ABOVE } },
          {
            $set: {
              // windowCount replaced totalCount (userData batch 2). 10 = tg-aut WINDOW_COUNT_ESTABLISHED, the value
              // totalCount was reset to: the next inbound reads 11, as before (0 would read 1, which tg-aut takes
              // for a first message, and would skip the >= 10 prompts). msgCount (lifetime) is never touched.
              windowCount: DAILY_RESET_WINDOW_VALUE,
              limitTime: now,
              paidReply: true,
            },
          },
        );
        this.logger.log(
          `window-count kind=daily-reset selector=payAmount>10,windowCount>${DAILY_RESET_WINDOW_ABOVE} value=${DAILY_RESET_WINDOW_VALUE} matched=${paidUsersResult.matchedCount ?? 0} modified=${paidUsersResult.modifiedCount ?? 0}`,
        );
        return {
          stats2DeletedCount,
          paidUsersMatchedCount: paidUsersResult.matchedCount ?? 0,
          paidUsersModifiedCount: paidUsersResult.modifiedCount ?? 0,
        };
      } catch (error) {
        lastError = error;
        this.logger.warn(`Daily user stats reset attempt ${attempt}/3 failed`);
        if (attempt < 3)
          await new Promise<void>((resolve) => setTimeout(resolve, 30_000));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private requireDatabase(jobName: string): NonNullable<Connection['db']> {
    const db = this.connection.db;
    if (!db) {
      throw new Error(`Mongo connection is unavailable for ${jobName}`);
    }
    return db;
  }

  /**
   * Claim `jobId`; returns this claim's token, or null when another live claim or a completed run holds it.
   * The token (A4) is stored as `claimToken` and every terminal write matches it (finishRun).
   */
  private async claimJob(collection: any, jobId: string, ttlMs: number = 15 * 60 * 1000): Promise<string | null> {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + ttlMs);
    const claimToken = randomUUID();
    const claimed = await collection.updateOne(
      {
        _id: jobId,
        completedAt: { $exists: false },
        $or: [
          { leaseExpiresAt: { $lt: now } },
          { leaseExpiresAt: { $exists: false } },
        ],
      },
      { $set: { leaseOwner: this.owner, leaseExpiresAt, startedAt: now, claimToken } },
    );
    if (claimed.modifiedCount === 1) return claimToken;

    try {
      await collection.insertOne({
        _id: jobId,
        leaseOwner: this.owner,
        leaseExpiresAt,
        startedAt: now,
        claimToken,
      });
      return claimToken;
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return null;
      throw error;
    }
  }
}
