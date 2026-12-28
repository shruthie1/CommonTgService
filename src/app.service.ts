import { BadRequestException, Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import axios, { AxiosError } from 'axios';
import { sleep, TotalList } from 'telegram/Helpers';
import { Api } from 'telegram/tl';
import { Dialog } from 'telegram/tl/custom/dialog';
import * as schedule from 'node-schedule-tz';
import {
  UsersService,
  TelegramService,
  UserDataService,
  ClientService,
  ActiveChannelsService,
  UpiIdService,
  Stat1Service,
  Stat2Service,
  PromoteStatService,
  ChannelsService,
  User,
  TelegramManager,
  CreateChannelDto,
  Channel,
  connectionManager,
  ActiveChannel,
  BufferClientService,
  TimestampService,
  BotsService,
  ChannelCategory,
  EventManagerService,
} from './components';
import type { SetupClientQueryDto } from './components/clients/dto/setup-client.dto';
import { fetchWithTimeout, parseError } from './utils';
import { sendBotNotice } from './utils/bot-notice';
import { maskDigitRuns } from './utils/redact-secrets';
import { UserDataRetentionService } from './components/user-data/user-data.retention';
import { sendNoticeBatched } from './utils/notice-batch';
import { joinRowFromResponse } from './utils/channel-cycle';
import { BUFFER_RECONNECT_RUN } from './components/shared/base-client.service';
import { accountFacetReadCollectionOf } from './components/shared/account-facet-read';
import { ACCOUNT_HEALTH_COLLECTION } from './components/shared/account-health';
import {
  CHANNEL_SUPPLY,
  claimRejoins,
  formatSupplyLine,
  saturatedRejoinIds,
  readJoinHealthSkips,
  supplyNeed,
  type JoinHealthSkipReason,
} from './components/shared/channel-supply';
import { mergeByClient, NoticeDigestFlusher, pushDigestEntries } from './utils/notice-digest';
import { RedisClient } from './utils/redisClient';
import { telemetryToRich, textToRichInput, type RichNotificationInput } from './utils/rich-message';
import { RuntimeConfigService } from './control-plane/config/runtime-config.service';
import { AccountMaintenanceService } from './control-plane/maintenance/account-maintenance.service';

export interface VideoDetails {
  videoId?: string;
  title?: string;
  duration?: number;
  [key: string]: any; // Allow additional properties while maintaining some type safety
}

interface UserAccessData {
  timestamps: number[];
  videoDetails: VideoDetails;
}

type JoinableChannel = (Channel | ActiveChannel) & { accessHash?: string | null };

/**
 * The only paths /sendToAll may relay to every client's tg-aut. Exact match: no prefix, no decoding,
 * no case folding. It used to relay any caller-chosen path (e.g. exec/<cmd> ran a shell on every VM).
 * Add an entry only for an endpoint internal code really sends.
 */
export const SEND_TO_ALL_ENDPOINTS: ReadonlySet<string> = new Set(['leavechannels?batchNotice=1']);

export function assertSendToAllEndpoint(endpoint: unknown): asserts endpoint is string {
  if (typeof endpoint !== 'string' || !SEND_TO_ALL_ENDPOINTS.has(endpoint)) {
    throw new BadRequestException('endpoint not allowed');
  }
}

@Injectable()
export class AppService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AppService.name);
  private userAccessData: Map<string, UserAccessData> = new Map();
  private cleanupInterval: NodeJS.Timeout;
  private joinChannelIntervalId: NodeJS.Timeout;
  private joinChannelMap: Map<string, Channel[] | ActiveChannel[]> = new Map();
  private joinChannelQueueRunning = false;
  /** One join cycle at a time (scheduled and API runs share the queue and the day supply allowance). */
  private joinCycleRunning = false;
  /** repl -> clientId for the join-results rows. */
  private joinClientIds: Map<string, string> = new Map();
  /** Channel-supply channels queued per main mobile this IST day (in-memory; resets on restart). */
  private mainSupplyToday: Map<string, { day: string; count: number }> = new Map();
  /**
   * Supply channel ids queued per main mobile, with the time (in-memory). tg-aut /channelinfo lists sendable
   * ids only and CMS keeps no join requests for mains, so this stops a joined-but-unsendable or pending
   * channel from being picked again for MAIN_SUPPLY_REPICK_MS.
   */
  private mainSupplyQueued: Map<string, Map<string, number>> = new Map();
  /** tg-aut base url -> until ms: a join answered FLOOD_WAIT; that main gets no joins before then (in-memory). */
  private mainFloodUntil: Map<string, number> = new Map();
  private digestFlusher?: NoticeDigestFlusher;
  private digestTimers: NodeJS.Timeout[] = [];
  private readonly scheduledJobs: Array<{ cancel: () => unknown }> = [];
  private refresTime: number = 0;

  private static readonly WEB_TELEMETRY_MAX_QUEUE = 100;
  private static readonly WEB_TELEMETRY_BATCH_SIZE = 10;
  private static readonly WEB_TELEMETRY_FLUSH_MS = 12_000;
  private static readonly WEB_TELEMETRY_CRITICAL_RE = /Payment initiated|Payment failed|phoneNumber|RecoveryCall|ChatVideoCall|All \d+ retries failed/i;
  private webTelemetryQueue?: string[];
  private webTelemetryTimer?: NodeJS.Timeout | null;
  private webTelemetryFlushPromise?: Promise<void> | null;

  constructor(
    private usersService: UsersService,
    private telegramService: TelegramService,
    private userDataService: UserDataService,
    private clientService: ClientService,
    private activeChannelsService: ActiveChannelsService,
    private upiIdService: UpiIdService,
    private statService: Stat1Service,
    private stat2Service: Stat2Service,
    private promoteStatService: PromoteStatService,
    private channelsService: ChannelsService,
    private timestampService: TimestampService,
    private botsService: BotsService,
    private readonly eventManagerService: EventManagerService,
    private readonly runtimeConfig: RuntimeConfigService,
    private readonly bufferClientService: BufferClientService,
    private readonly maintenance: AccountMaintenanceService,
    private readonly userDataRetention: UserDataRetentionService,
  ) {
    console.log('App Module Constructor initiated !!');
  }
  onModuleInit() {
    console.log('App Module initiated !!');

    if (this.runtimeConfig.enabled('UMS_SCHEDULER')) {
      this.startDigestFlusher();
    }
    if (this.runtimeConfig.enabled('UMS_SCHEDULER')) {
      this.logger.log('Starting UMS access-data cleanup interval (every 15 minutes)');
      this.cleanupInterval = setInterval(
        () => this.cleanupOldAccessData(),
        15 * 60 * 1000,
      );
    }

    try {
      if (this.runtimeConfig.enabled('UMS_SCHEDULER')) {
        const channelJoinJob = schedule.scheduleJob(
          'ums-channel-join-cycle',
          '25 2,9,16 * * * ',
          'Asia/Kolkata',
          async () => {
            this.logger.log('Starting UMS primary-client channel join/leave cycle');
            try {
              // Original UMS used the UTC calendar day with an IST schedule.
              if (new Date().getUTCDate() % 3 === 1) {
                this.logger.log('UMS channel cycle branch=leave-all');
                // A leave sweep runs for hours (2 min per channel), so this start notice stays; the
                // per-client results arrive later as ONE summary. The join branch reports once, when
                // its scan finishes, and has no separate start notice.
                try {
                  await sendBotNotice('pppl', {
                    title: 'Leave cycle',
                  });
                } catch (error) {
                  parseError(error, 'UMS scheduled leave notification failed');
                }
                await this.leaveChannelsAll();
              } else {
                this.logger.log('UMS channel cycle branch=join');
                await this.joinchannelForClients();
              }
              this.logger.log('Completed UMS primary-client channel join/leave cycle');
            } catch (error) {
              parseError(error, 'UMS scheduled channel join failed');
            }
          },
        );
        if (channelJoinJob) this.scheduledJobs.push(channelJoinJob);
      }

      // ums-user-data-retention is registered by ScheduledJobsService (UMS scheduler, claimed once per IST day).

      // schedule.scheduleJob('test3', '25 2,9 * * * ', 'Asia/Kolkata', async () => {
      //   const now = new Date();
      //   if (now.getUTCDate() % 3 === 1) {
      //     this.leaveChannelsAll()
      //   }
      //   await this.joinchannelForClients()
      // })

      // schedule.scheduleJob('test3', ' 25 0 * * * ', 'Asia/Kolkata', async () => {
      //   const now = new Date();
      //   if (now.getUTCDate() % 9 === 1) {
      //     setTimeout(async () => {
      //       await this.activeChannelsService.resetAvailableMsgs();
      //       await this.activeChannelsService.updateBannedChannels();
      //       await this.activeChannelsService.updateDefaultReactions();
      //     }, 30000);
      //   }
      //   await this.userDataService.resetPaidUsers();
      //   await this.statService.deleteAll();
      //   await this.stat2Service.deleteAll();
      // })
      console.log(
        'Added enabled UMS cron jobs:',
        this.runtimeConfig.activeSchedulers(),
      );
    } catch (error) {
      console.log('Some Error: ', error);
    }
  }

  async setupClient(clientId: string, query: SetupClientQueryDto) {
    return this.clientService.setupClient(clientId, query);
  }

  async checkBufferClients(): Promise<void> {
    await this.bufferClientService.checkBufferClients();
  }

  async rotateReadyBufferClients(): Promise<boolean> {
    return this.bufferClientService.rotateReadyBufferClients();
  }

  async joinBufferClients(): Promise<void> {
    await this.bufferClientService.joinchannelForBufferClients();
  }

  async runBufferReconnectChecks(): Promise<void> {
    await this.bufferClientService.runReconnectChecks(BUFFER_RECONNECT_RUN);
  }

  async updateBufferClientInfo(): Promise<void> {
    try {
      await sendBotNotice('pppl', { title: 'Updating buffers' });
    } catch (error) {
      this.logger.error('CMS buffer-info notification failed; continuing update', error);
    }
    await this.bufferClientService.updateInfo();
  }

  async forwardGetRequest(
    externalUrl: string,
    queryParams: Record<string, unknown>,
  ) {
    try {
      return (await axios.get(externalUrl, { params: queryParams })).data;
    } catch (error) {
      const axiosError = error as AxiosError;
      this.logger.error(`Forward request failed: ${axiosError.message}`, axiosError.stack);
      throw new Error(`Forward GET request failed: ${axiosError.message}`);
    }
  }

  /**
   * Nightly retention (ScheduledJobsService 'ums-user-data-retention', UMS scheduler, claimed once per IST day):
   * clears the timestamps heartbeat, then the userData clean-up of idle people who never paid
   * (UserDataRetentionService; owner 2026-12-25 exception to "never delete records": archive first, every persona
   * and payment store checked). A clean-up failure is alerted on the notif channel and rethrown so the run claim
   * records it.
   */
  async runUserDataRetention(): Promise<Record<string, unknown>> {
    this.logger.log('Starting UMS retention: timestamps clear, then userData clean-up');
    try {
      await this.timestampService.clear();
      this.logger.log('Completed UMS timestamps clear');
    } catch (e) {
      this.logger.error(
        `UMS timestamps clear failed: ${parseError(e, 'timestamps clear', false).message}`,
      );
    }
    try {
      const summary = await this.userDataRetention.run();
      return { userDataRetention: summary };
    } catch (e) {
      const message = maskDigitRuns((e as Error)?.message ?? e).slice(0, 300);
      this.logger.error(`userdata-retention kind=failed error=${message}`);
      await sendBotNotice('notif', {
        severity: 'error',
        title: 'userData clean-up failed',
        summary: message,
      }).catch(() => undefined);
      throw e;
    }
  }

  async processEligibleUsers(limit: number, skip: number) {
    return this.maintenance.processEligibleUsers(limit, skip);
  }

  async getPromotionStatsPlain() {
    let resp = '';
    const result = await this.promoteStatService.findAll();
    for (const data of result) {
      resp += `\n${data.client.toUpperCase()} : ${data.totalCount} ${data.totalCount > 0 ? ` | ${Number((Date.now() - data.lastUpdatedTimeStamp) / (1000 * 60)).toFixed(2)}` : ''}`;
    }
    return resp;
  }

  async leaveChannelsAll() {
    // batchNotice=1: each client leaves silently and queues ONE digest row when its sweep ends (the
    // flusher posts one table). An older client ignores the flag and keeps its own notices.
    void this.sendToAll('leavechannels?batchNotice=1').catch((error) => {
      parseError(error, 'leaveChannelsAll dispatch failed');
    });
  }

  async sendToAll(endpoint: string) {
    assertSendToAllEndpoint(endpoint);
    const clients = await this.clientService.findAll();
    for (const client of clients) {
      const url = `${client.repl}/${endpoint}`;
      console.log('Trying : ', url);
      fetchWithTimeout(url);
      await sleep(2000);
    }
  }

  public async exitPrimary() {
    const clients = await this.clientService.findAll();
    for (const client of clients) {
      if (client.clientId.toLowerCase().includes('1')) {
        await fetchWithTimeout(`${client.repl}/exit`);
        await sleep(40000);
      }
    }
  }

  public async exitSecondary() {
    const clients = await this.clientService.findAll();
    for (const client of clients) {
      if (client.clientId.toLowerCase().includes('2')) {
        await fetchWithTimeout(`${client.repl}/exit`);
        await sleep(40000);
      }
    }
  }

  private async exitPromoteClients(clientIdMarker: '1' | '2'): Promise<void> {
    const clients = await this.clientService.findAll();
    for (const client of clients) {
      if (!client.clientId?.toLowerCase().includes(clientIdMarker)) continue;

      const promoteRepl = client.promoteRepl?.trim();
      if (!promoteRepl) {
        this.logger.warn(
          `Skipping promote exit for ${client.clientId}: promoteRepl is missing`,
        );
        continue;
      }

      await fetchWithTimeout(`${promoteRepl.replace(/\/+$/, '')}/exit`);
      await sleep(40000);
    }
  }

  public async exitPromotePrimary(): Promise<void> {
    await this.exitPromoteClients('1');
  }

  public async exitPromoteSecondary(): Promise<void> {
    await this.exitPromoteClients('2');
  }

  public async refreshPrimary() {
    const clients = await this.clientService.findAll();
    for (const client of clients) {
      if (client.clientId.toLowerCase().includes('1')) {
        await fetchWithTimeout(`${client.repl}/exec/refresh`);
        await sleep(40000);
      }
    }
  }

  public async refreshSecondary() {
    const clients = await this.clientService.findAll();
    for (const client of clients) {
      if (client.clientId.toLowerCase().includes('2')) {
        await fetchWithTimeout(`${client.repl}/exec/refresh`);
        await sleep(40000);
      }
    }
  }
  async getUser(limit?: number, skip?: number) {
    const currentDate = new Date();

    const weekAgoDate = new Date(currentDate);
    weekAgoDate.setDate(currentDate.getDate() - 7);

    const monthAgoDate = new Date(currentDate);
    monthAgoDate.setDate(currentDate.getDate() - 30);

    const threeMonthAgoDate = new Date(currentDate);
    threeMonthAgoDate.setDate(currentDate.getDate() - 90);

    const query = {
      expired: false,
      $or: [
        { createdAt: { $gt: monthAgoDate }, updatedAt: { $lt: weekAgoDate } },
        {
          createdAt: { $lte: monthAgoDate, $gt: threeMonthAgoDate },
          updatedAt: { $lt: monthAgoDate },
        },
        {
          createdAt: { $lte: threeMonthAgoDate },
          updatedAt: { $lte: threeMonthAgoDate },
        },
      ],
    };
    const users = await this.usersService.executeQuery(
      query,
      {},
      limit || 300,
      skip || 0,
    );
    return users;
  }
  getHello(): string {
    return 'Hello World!';
  }

  private cleanupOldAccessData(): void {
    const currentTime = Date.now();
    for (const [chatId, accessData] of this.userAccessData.entries()) {
      const recentAccessData = accessData.timestamps.filter(
        (timestamp) => currentTime - timestamp <= 15 * 60 * 1000,
      );

      if (recentAccessData.length === 0) {
        // No recent accesses, remove the entry completely
        this.userAccessData.delete(chatId);
      } else if (recentAccessData.length < accessData.timestamps.length) {
        // Update with only recent timestamps
        this.userAccessData.set(chatId, {
          timestamps: recentAccessData,
          videoDetails: accessData.videoDetails,
        });
      }
    }
  }

  async isRecentUser(
    chatId: string,
  ): Promise<{ count: number; videoDetails: VideoDetails }> {
    const accessData = this.userAccessData.get(chatId) || {
      timestamps: [],
      videoDetails: {},
    };
    const currentTime = Date.now();
    const recentAccessData = accessData.timestamps.filter(
      (timestamp) => currentTime - timestamp <= 15 * 60 * 1000,
    );
    recentAccessData.push(currentTime);

    this.userAccessData.set(chatId, {
      videoDetails: accessData.videoDetails,
      timestamps: recentAccessData, // Only store recent timestamps
    });

    const result = {
      count: recentAccessData.length,
      videoDetails: accessData.videoDetails,
    };
    console.log('Get', chatId, result);
    return result;
  }

  async updateRecentUser(
    chatId: string,
    videoDetails: VideoDetails,
  ): Promise<{ count: number; videoDetails: VideoDetails }> {
    const accessData = this.userAccessData.get(chatId) || {
      timestamps: [],
      videoDetails: {},
    };
    const updatedVideoDetails = { ...accessData.videoDetails, ...videoDetails };

    this.userAccessData.set(chatId, {
      videoDetails: updatedVideoDetails,
      timestamps: accessData.timestamps,
    });

    const result = {
      count: accessData.timestamps.length,
      videoDetails: updatedVideoDetails, // Return the updated video details
    };
    console.log('Update:', chatId, {
      videoDetails: updatedVideoDetails,
      timestamps: accessData.timestamps,
    });
    return result;
  }

  async resetRecentUser(chatId: string): Promise<{ count: number }> {
    this.userAccessData.delete(chatId);
    console.log('Deleted User Access Data for: ', chatId);
    return { count: 0 };
  }

  async getPaymentStats(chatId: string, profile: string) {
    // Both params scope the userData filters below. A missing chatId reaches Mongo as
    // {"profile":{"$exists":true}} (mongoose drops undefined keys): every user's rows.
    // vcui always sends both (from its /:profile/:chatId route).
    // Read-only since 2026-11-08 (owner decision, item 7): the stale other-persona reset that wrote
    // payAmount/demoGiven/secondShow/highestPayAmount and a fake lastMsgTimeStamp was removed.
    if (!isNonBlankString(chatId) || !isNonBlankString(profile)) {
      throw new BadRequestException('chatId and profile are required');
    }
    const resp = {
      paid: 0,
      demoGiven: 0,
      secondShow: 0,
      fullShow: 0,
      latestCallTime: 0,
      canCall: true,
      videos: [],
    };
    const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;

    try {
      const query = { chatId, profile: { $exists: true, $ne: profile } };
      const docs = await this.userDataService.executeQuery(query);

      if (docs.length > 0) {
        for (const doc of docs) {
          if ((doc.payAmount ?? 0) >= 10) {
            resp.paid++;
          }
          // Owner rule (2026-10-21): blocked on any other persona = no call, however old the block.
          if (doc.canReply == 0) {
            resp.canCall = false;
          }
          if (doc.callTime > threeDaysAgo) {
            if (doc.demoGiven) {
              resp.demoGiven++;
            }
            if (doc.secondShow) {
              resp.secondShow++;
            }
            if (doc.fullShow) {
              resp.fullShow++;
            }
            if (doc.callTime > resp.latestCallTime) {
              resp.latestCallTime = doc.callTime;
            }
            resp.videos.push(...doc.videos);
          }
        }
      }
    } catch (error) {
      parseError(error);
    }
    console.log(resp);
    return resp;
  }

  // Known channels that have dedicated bot categories in the bots collection. Routing through
  // the category (BotsService) picks a bot that is ACTUALLY an admin in the channel and applies
  // the rich-message formatting — the raw BOT_TOKENS rotator below just cycles tokens, which
  // aren't members of these channels (Telegram then 400s "chat not found").
  private static readonly CHANNEL_CATEGORY_MAP: Record<
    string,
    ChannelCategory
  > = {
    '-1002529408777': ChannelCategory.VC_NOTIFICATIONS,
    '-1002472867139': ChannelCategory.VC_WARNINGS,
  };

  async sendToChannel(chatId: string, token: string, message: string) {
    function decodeIfEncoded(str: string): string {
      try {
        return str !== decodeURIComponent(str) ? decodeURIComponent(str) : str;
      } catch (e) {
        return str;
      }
    }
    const decodedMessage = decodeIfEncoded(message);
    console.log('Message:', decodedMessage);
    // Free-form text posted by external frontends: structure it (the one text-to-rich conversion).
    const notice = textToRichInput(decodedMessage);

    // Prefer the native category-routed bot service for known channels (no explicit token given).
    // BotsService.sendMessageByCategory selects a bot that is actually an admin in the channel.
    // Plain text in (no parseMode): these are arbitrary status strings ("Opened VcUI ✅✅",
    // "Video Data Fetch Error", etc.), not Markdown; the sender structures and escapes them.
    const category = !token
      ? AppService.CHANNEL_CATEGORY_MAP[chatId]
      : undefined;
    if (category) {
      try {
        const sent = await this.botsService.sendMessageByCategory(
          category,
          notice,
        );
        if (sent) return { ok: true };
        console.warn(
          `sendToChannel: category ${category} send returned falsy; falling back to the raw-token sender`,
        );
      } catch (error) {
        parseError(error, `sendToChannel category ${category}`, false);
        // fall through to the raw-token sender below
      }
    }

    // Rich message to the same chat with the same token (a 400/404 resends once as a classic sendMessage).
    const rich = await sendBotNotice('pppl', notice, { chatId, token: token || undefined });
    return rich.data;
  }

  /**
   * Fixed-destination telemetry sender for the payment site. The caller cannot choose a
   * Telegram chat, bot token, or category; routing stays inside CommonTgService.
   */
  async sendPaymentTelemetry(message: string): Promise<{ ok: boolean }> {
    const normalized = String(message ?? '').trim();
    if (!normalized) return { ok: false };
    const bounded = normalized.slice(0, 3500);
    const queue = (this.webTelemetryQueue ??= []);
    if (queue.length >= AppService.WEB_TELEMETRY_MAX_QUEUE) {
      queue.shift();
    }
    queue.push(bounded);

    const isCritical = AppService.WEB_TELEMETRY_CRITICAL_RE.test(bounded);
    if (isCritical || queue.length >= AppService.WEB_TELEMETRY_BATCH_SIZE) {
      this.clearWebTelemetryTimer();
      this.triggerWebTelemetryFlush();
    } else if (!this.webTelemetryTimer) {
      const timer = setTimeout(() => {
        this.webTelemetryTimer = null;
        this.triggerWebTelemetryFlush();
      }, AppService.WEB_TELEMETRY_FLUSH_MS);
      timer.unref?.();
      this.webTelemetryTimer = timer;
    }
    return { ok: true };
  }

  private clearWebTelemetryTimer(): void {
    if (this.webTelemetryTimer) {
      clearTimeout(this.webTelemetryTimer);
      this.webTelemetryTimer = null;
    }
  }

  private triggerWebTelemetryFlush(): void {
    if (this.webTelemetryFlushPromise) return;
    this.webTelemetryFlushPromise = this.drainWebTelemetryQueue().finally(() => {
      this.webTelemetryFlushPromise = null;
      const remaining = this.webTelemetryQueue?.length ?? 0;
      if (remaining >= AppService.WEB_TELEMETRY_BATCH_SIZE) {
        this.clearWebTelemetryTimer();
        this.triggerWebTelemetryFlush();
      } else if (remaining > 0 && !this.webTelemetryTimer) {
        const timer = setTimeout(() => {
          this.webTelemetryTimer = null;
          this.triggerWebTelemetryFlush();
        }, AppService.WEB_TELEMETRY_FLUSH_MS);
        timer.unref?.();
        this.webTelemetryTimer = timer;
      }
    });
  }

  private async drainWebTelemetryQueue(): Promise<void> {
    const queue = this.webTelemetryQueue;
    while (queue && queue.length > 0) {
      const batch = queue.splice(0, AppService.WEB_TELEMETRY_BATCH_SIZE);
      const payload = batch.length === 1
        ? telemetryToRich(batch[0])
        : this.combineWebTelemetryBatch(batch);
      try {
        const sent = await this.botsService.sendMessageByCategory(
          ChannelCategory.WEB_TELEMETRY,
          payload,
        );
        if (!sent) {
          this.logger?.warn('webTelemetry: send returned falsy (message dropped)');
        }
      } catch (error: any) {
        this.logger?.warn(`webTelemetry: send failed (message dropped): ${error?.message ?? error}`);
      }
    }
  }

  private combineWebTelemetryBatch(items: string[]): RichNotificationInput {
    const lines: string[] = [];
    let totalLen = 0;
    const maxChars = 3400;
    let omitted = 0;

    for (let i = 0; i < items.length; i++) {
      const rich = telemetryToRich(items[i]);
      const who = rich.source ? `[${rich.source}] ` : '';
      let summary = '';
      if (rich.title && rich.fields?.length) {
        const fieldText = rich.fields.map((f) => `${f.label}=${f.value}`).join(', ');
        summary = `${rich.title}: ${fieldText}`;
      } else if (rich.title) {
        summary = rich.title;
      } else if (rich.quote) {
        summary = rich.quote.replace(/\s+/g, ' ').trim();
      } else {
        summary = 'Telemetry';
      }
      const bullet = `• ${who}${summary}`.slice(0, 350);
      const addedLen = bullet.length + (lines.length > 0 ? 1 : 0);
      if (totalLen + addedLen > maxChars) {
        omitted = items.length - i;
        break;
      }
      lines.push(bullet);
      totalLen += addedLen;
    }

    if (omitted > 0) {
      lines.push(`• … (+${omitted} more)`);
    }

    return {
      houseStyle: true,
      title: `Web Telemetry (${items.length} events)`,
      quote: lines.join('\n').slice(0, 3500),
      quoteLabel: '',
    };
  }

  async findAllMasked(query: object) {
    return await this.clientService.findAllMasked();
  }
  async portalData(query: object) {
    const client = (await this.clientService.findAllMasked())[0];
    const upis = await this.upiIdService.findOne();
    return { client, upis };
  }
  async joinchannelForClients(): Promise<string> {
    if (this.joinCycleRunning) {
      this.logger.warn('Join cycle already running; this run is skipped');
      return 'Join cycle already running';
    }
    this.joinCycleRunning = true;
    try {
      return await this.runJoinCycle();
    } finally {
      this.joinCycleRunning = false;
    }
  }

  private async runJoinCycle(): Promise<string> {
    console.log('Joining Channel Started');
    await sleep(2000);
    const clients = await this.clientService.findAll();
    // One row per client; the cycle reports ONCE (the scan below is the whole run: the joins it
    // queues are paced by joinChannelQueue, whose results are reported once when the queue drains).
    const rows: Array<[string, unknown, unknown, string]> = clients.map((c) => [c.clientId, '-', '-', 'pending']);
    const round = { join: 0, channels: 0, rejoin: 0, skips: {} as Record<string, number>, rejoinUse: new Map<string, number>() };
    const health = await this.readMainJoinHealth(clients);
    try {
      await Promise.all(
        clients.map(async (document, index) => {
          const row = rows[index];
          try {
            const url = `${document.repl}/channelinfo`;
            const resp = await fetchWithTimeout(url, { timeout: 200000 }, 1);
            // fetchWithTimeout resolves undefined (it does not throw) once its retries fail.
            if (!resp) {
              this.logger.warn(`tg-aut unreachable for ${document.clientId} (${url})`);
              row[3] = 'error: tg-aut unreachable';
              return;
            }
            row[1] = resp.data?.canSendTrueCount ?? '-';
            row[3] = 'ok';
            // A main inside a FLOOD_WAIT gets no joins at all (supply or fill) until the wait ends.
            const skipFlooded = (): boolean => {
              if (!this.isMainFlooded(document.repl)) return false;
              round.skips.flood_wait = (round.skips.flood_wait || 0) + 1;
              this.logger.log(formatSupplyLine('skip', { pool: 'main', client: document.clientId, mobile: document.mobile, reason: 'flood_wait' }));
              row[2] = '-';
              row[3] = 'flood wait';
              return true;
            };
            if (skipFlooded()) return;
            const excludedIds = this.getJoinedChannelIdsFromInfo(resp.data);
            // Channel supply first (any size), then the old random fill below 350, 25 channels per cycle in all.
            const supply = await this.pickMainChannelSupply(document, resp.data, excludedIds, health, round);
            let fill: Array<Channel | ActiveChannel> = [];
            let fillError: unknown = null;
            // Supply plus fill stay under the chat ceiling (Telegram refuses at 500) when tg-aut reports it.
            const chats = Number(resp.data?.chatsArrayLength);
            const headroom = Number.isFinite(chats) ? Math.max(0, CHANNEL_SUPPLY.CHAT_CEILING - chats) : Infinity;
            const fillLimit = Math.min(AppService.MAIN_JOINS_PER_CYCLE, headroom) - supply.length;
            if (
              resp?.data?.canSendTrueCount &&
              resp?.data?.canSendTrueCount < 350 &&
              fillLimit > 0
            ) {
              try {
                fill = await this.activeChannelsService.getActiveChannels(
                  fillLimit,
                  0,
                  this.mainFillExclusions(document.mobile, excludedIds, supply),
                );
              } catch (error) {
                // Without supply this is the old per-client error row; with supply, the supply still queues.
                if (!supply.length) throw error;
                fillError = error;
              }
            }
            const result = (supply.length ? [...supply, ...fill] : fill) as Channel[] | ActiveChannel[];
            // Recheck right before publishing: the join tick may have hit FLOOD_WAIT while this cycle awaited.
            if (result.length > 0 && skipFlooded()) return;
            if (result.length > 0) {
              row[2] = result.length;
              row[3] = fillError
                ? `joining (fill error: ${String((fillError as Error)?.message ?? fillError).slice(0, 60)})`
                : 'joining';
              this.joinChannelMap.set(document.repl, result);
              this.joinClientIds.set(document.repl, document.clientId);
              if (supply.length) this.recordMainSupplyQueued(document.mobile, supply);
            }
          } catch (error) {
            row[3] = `error: ${String(parseError(error, `joinchannelForClients ${document.clientId}`, false)?.message ?? 'unknown').slice(0, 80)}`;
          }
        }),
      );
      if (clients.length) {
        const skip = Object.keys(round.skips).sort().map((k) => `${k}:${round.skips[k]}`).join(',') || 'none';
        this.logger.log(formatSupplyLine('summary', { pool: 'main', join: round.join, channels: round.channels, rejoin: round.rejoin, skip }));
      }
      this.joinChannelQueue();
      console.log('Joining Channel Triggered Succesfully for ', clients.length);
    } finally {
      if (rows.length) await this.sendJoinCycleSummary(rows);
    }
    return 'Initiated Joining channels';
  }

  /** Channels queued per main per join cycle (supply plus the old random fill). */
  private static readonly MAIN_JOINS_PER_CYCLE = 25;
  /** Channel-supply channels per main per IST day (same as the promote pool's maxChannelJoinsPerDay). */
  private static readonly MAIN_SUPPLY_PER_DAY = 25;
  /** Channel-supply channels per main per join cycle. */
  private static readonly MAIN_SUPPLY_PER_CYCLE = 5;
  /** FLOOD_WAIT with no readable wait: hold that main's joins this long. */
  private static readonly MAIN_FLOOD_DEFAULT_WAIT_SEC = 3600;

  /** True while a tg-aut url is inside a FLOOD_WAIT recorded by the join queue. */
  private isMainFlooded(url: string): boolean {
    return (this.mainFloodUntil?.get(url) ?? 0) > Date.now();
  }

  /** A FLOOD_WAIT join answer from tg-aut (batchNotice result), with its wait in seconds. */
  private static floodWaitSeconds(response: { data?: any } | undefined): number | null {
    const result = response?.data?.result;
    if (!result || typeof result !== 'object' || result.ok === true) return null;
    const error = String(result.error ?? '');
    if (result.floodWait !== true && !/FLOOD_WAIT|floodWait|A wait of \d+ seconds/i.test(error)) return null;
    const match = error.match(/FLOOD_WAIT_(\d+)/i) ?? error.match(/wait of (\d+) seconds?/i);
    const seconds = match ? Number(match[1]) : NaN;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : AppService.MAIN_FLOOD_DEFAULT_WAIT_SEC;
  }
  /** A supply channel queued for a main is not picked again for that main for this long. */
  private static readonly MAIN_SUPPLY_REPICK_MS = 7 * 24 * 60 * 60 * 1000;

  private static istDay(nowMs: number): string {
    return new Date(nowMs + 330 * 60 * 1000).toISOString().slice(0, 10);
  }

  /** Supply ids queued for this main within MAIN_SUPPLY_REPICK_MS. */
  private recentMainSupplyIds(mobile: string | undefined, nowMs = Date.now()): string[] {
    const queued = this.mainSupplyQueued.get(String(mobile ?? '').trim());
    if (!queued) return [];
    return [...queued].filter(([, at]) => nowMs - at < AppService.MAIN_SUPPLY_REPICK_MS).map(([id]) => id);
  }

  /** The old fill skips joined ids, this cycle's supply and recently queued supply. Same array when nothing is added. */
  private mainFillExclusions(mobile: string | undefined, excludedIds: string[], supply: Array<{ channelId?: unknown }>): string[] {
    const extra = [...supply.map((c) => String(c.channelId)), ...this.recentMainSupplyIds(mobile)];
    return extra.length ? [...new Set([...excludedIds, ...extra])] : excludedIds;
  }

  /** Charge the day allowance and remember the ids, once the supply channels are actually queued. */
  private recordMainSupplyQueued(mobile: string | undefined, channels: Array<{ channelId?: unknown }>): void {
    const key = String(mobile ?? '').trim();
    if (!key) return;
    const now = Date.now();
    const day = AppService.istDay(now);
    const today = this.mainSupplyToday.get(key);
    this.mainSupplyToday.set(key, { day, count: (today?.day === day ? today.count : 0) + channels.length });
    const queued = this.mainSupplyQueued.get(key) ?? new Map<string, number>();
    for (const [id, at] of queued) if (now - at >= AppService.MAIN_SUPPLY_REPICK_MS) queued.delete(id);
    for (const c of channels) if (c.channelId != null) queued.set(String(c.channelId), now);
    this.mainSupplyQueued.set(key, queued);
  }

  /** accountHealth verdicts of the mains, or null when unreadable (supply then fails closed). */
  private async readMainJoinHealth(clients: Array<{ mobile?: string }>): Promise<Map<string, JoinHealthSkipReason> | null> {
    const mobiles = clients.map((c) => c.mobile).filter(Boolean);
    if (mobiles.length === 0) return new Map();
    try {
      return await readJoinHealthSkips(
        accountFacetReadCollectionOf(this.bufferClientService?.model, ACCOUNT_HEALTH_COLLECTION),
        mobiles,
        Date.now(),
      );
    } catch (error) {
      this.logger.warn(`[channel-supply] accountHealth read failed: ${String((error as Error)?.message ?? error).slice(0, 120)}`);
      return null;
    }
  }

  /**
   * Channel supply for a tg-aut main (the mobile that sends): when its pool holds fewer than
   * CHANNEL_SUPPLY.MIN_LOW_TRY low-try channels, idle strong channels and then untried ones, up to
   * TARGET_LOW_TRY, inside MAIN_SUPPLY_PER_DAY and the chat ceiling. Joins only: a harsh or limited
   * main (accountHealth) gets no supply but still sends. Never throws; [] means no supply.
   */
  private async pickMainChannelSupply(
    client: { clientId: string; mobile?: string },
    info: { ids?: string[]; canSendFalseChats?: string[]; chatsArrayLength?: number },
    excludedIds: string[],
    health: Map<string, JoinHealthSkipReason> | null,
    round: { join: number; channels: number; rejoin: number; skips: Record<string, number>; rejoinUse: Map<string, number> },
  ): Promise<ActiveChannel[]> {
    const mobile = String(client.mobile ?? '').trim();
    const skip = (reason: string, extra: Record<string, unknown> = {}) => {
      round.skips[reason] = (round.skips[reason] || 0) + 1;
      if (mobile) this.logger.log(formatSupplyLine('skip', { pool: 'main', client: client.clientId, mobile, reason, ...extra }));
      return [];
    };
    if (!mobile) return skip('no_mobile');
    try {
      const now = Date.now();
      const day = AppService.istDay(now);
      const today = this.mainSupplyToday.get(mobile);
      const usedToday = today?.day === day ? today.count : 0;
      const lowTry = await this.activeChannelsService.countLowTryChannels(info.ids ?? []);
      const { need, reason } = supplyNeed({
        lowTry,
        remainingToday: AppService.MAIN_SUPPLY_PER_DAY - usedToday,
        chatCount: info.chatsArrayLength ?? (info.ids?.length ?? 0) + (info.canSendFalseChats?.length ?? 0),
      });
      if (reason) return skip(reason, { lowTry });
      if (!health) return skip('health_unreadable');
      const unhealthy = health.get(mobile.replace(/^\+/, ''));
      if (unhealthy) return skip(unhealthy);
      const extra = [...this.recentMainSupplyIds(mobile, now), ...saturatedRejoinIds(round.rejoinUse)];
      const raw = await this.activeChannelsService.getChannelSupplyCandidates(
        Math.min(need, AppService.MAIN_SUPPLY_PER_CYCLE),
        extra.length ? [...new Set([...excludedIds, ...extra])] : excludedIds,
      );
      // Clients run in parallel: the claim (synchronous) is what caps each rejoin channel per cycle.
      const picked = claimRejoins(raw, round.rejoinUse);
      if (picked.channels.length === 0) return skip('no_candidates', { lowTry });
      round.join++;
      round.channels += picked.channels.length;
      round.rejoin += picked.rejoin;
      this.logger.log(formatSupplyLine('join', {
        pool: 'main', client: client.clientId, mobile, lowTry, need, rejoin: picked.rejoin, untried: picked.untried, queued: picked.channels.length,
      }));
      return picked.channels;
    } catch (error) {
      return skip('error', { error: String((error as Error)?.message ?? error).slice(0, 120) });
    }
  }

  private async sendJoinCycleSummary(rows: Array<[string, unknown, unknown, string]>): Promise<void> {
    try {
      const joining = rows.filter((r) => r[3] === 'joining');
      const failed = rows.filter((r) => String(r[3]).startsWith('error'));
      await sendNoticeBatched((input) => sendBotNotice('pppl', input), {
        severity: failed.length ? 'warning' : 'info',
        title: 'Join cycle',
        // Table only: totals live in the headers, failures in the Status column.
        tables: [{
          columns: [`Client (${rows.length})`, 'Can send', `Channels (${joining.reduce((n, r) => n + (Number(r[2]) || 0), 0)})`, 'Status'],
          rows,
          numeric: [1, 2],
        }],
      });
    } catch (error) {
      parseError(error, 'UMS channel join summary failed', false);
    }
  }

  async joinChannelQueue() {
    if (this.joinChannelIntervalId) return;
    this.joinChannelIntervalId = setInterval(
      async () => {
        if (this.joinChannelQueueRunning) return;
        this.joinChannelQueueRunning = true;
        try {
          const keys = Array.from(this.joinChannelMap.keys());
          if (keys.length > 0) {
            console.log('In JOIN CHANNEL interval: ', new Date().toISOString());
            const tickRows: Array<{ clientId: string; row: Record<string, string | number> }> = [];
            const promises = keys.map(async (url) => {
              if (this.isMainFlooded(url)) {
                // Inside a FLOOD_WAIT (a cycle may have re-queued it): drop the queue, join nothing.
                this.joinChannelMap.delete(url);
                return;
              }
              const channels = this.joinChannelMap.get(url);
              if (channels && channels.length > 0) {
                const channel = channels.shift();
                console.log(url, ' Pending Channels :', channels.length);
                this.joinChannelMap.set(url, channels);
                const joinUrl = this.buildJoinChannelUrl(url, channel as JoinableChannel);
                if (!joinUrl) {
                  this.logger.warn(`Skipping channel join without usable target for ${url}`);
                  return;
                }
                try {
                  // batchNotice=1: the client answers with its outcome instead of posting a bot
                  // message per channel; the outcomes become one results table when the queue ends.
                  // An older client ignores the flag (and still posts its own message).
                  const batchUrl = new URL(joinUrl);
                  batchUrl.searchParams.set('batchNotice', '1');
                  const response = await fetchWithTimeout(batchUrl.toString(), {
                    notificationConfig: { enabled: false },
                  });
                  tickRows.push({
                    clientId: this.joinClientIds.get(url) ?? url,
                    row: joinRowFromResponse(this.describeJoinableChannel(channel as JoinableChannel), response),
                  });
                  const waitSec = AppService.floodWaitSeconds(response);
                  if (waitSec !== null) {
                    // Respect the wait: drop this main's remaining joins; the next cycle skips it until then.
                    const dropped = this.joinChannelMap.get(url)?.length ?? 0;
                    this.joinChannelMap.delete(url);
                    this.mainFloodUntil.set(url, Date.now() + waitSec * 1000);
                    this.logger.log(formatSupplyLine('skip', {
                      pool: 'main', client: this.joinClientIds.get(url) ?? url, reason: 'flood_wait', waitSec, dropped,
                    }));
                  }
                  console.log(url, ' Trying to join :', this.describeJoinableChannel(channel as JoinableChannel));
                } catch (error) {
                  parseError(error, 'Outer Err: ');
                }
              } else {
                this.joinChannelMap.delete(url);
              }
            });
            await Promise.all(promises);
            await this.digestJoinRows(tickRows);
          } else {
            this.clearJoinChannelInterval();
          }
        } finally {
          this.joinChannelQueueRunning = false;
        }
      },
      3 * 60 * 1000,
    );
  }

  /**
   * This tick's join outcomes, queued in the Redis digest (they survive a restart; the flusher posts
   * one table). If Redis refuses, the tick is sent as one table directly: never one message per row.
   */
  private async digestJoinRows(rows: Array<{ clientId: string; row: Record<string, string | number> }>): Promise<void> {
    if (rows.length === 0) return;
    const queued = await pushDigestEntries(
      RedisClient.getClient() as any,
      'CHANNEL_NOTIFICATIONS',
      'join-results',
      rows.map(({ clientId, row }) => ({ clientId, title: 'Join results', row, merge: 'sum' as const })),
    );
    if (queued) return;
    try {
      const merged = mergeByClient(rows.map(({ clientId, row }) => ({ clientId, at: Date.now(), title: '', row, merge: 'sum' as const })));
      await sendNoticeBatched((input) => this.botsService.sendMessageByCategory(ChannelCategory.CHANNEL_NOTIFICATIONS, input, undefined, false), {
        title: 'Join results',
        tables: [{
          columns: [`Client (${merged.length})`, 'Joined', 'Failed', 'Flood wait', 'No response', 'Old build', 'Last error'],
          rows: merged.map(({ clientId, row }) => [clientId, row.Joined, row.Failed, row['Flood wait'], row['No response'], row['Old build'], row['Last error']]),
          numeric: [1, 2, 3, 4, 5],
        }],
      });
    } catch (error) {
      parseError(error, 'UMS channel join results notification failed', false);
    }
  }

  /**
   * UMS only: drain the notice digest every 5 minutes (first pass shortly after boot, which also
   * publishes the heartbeat clients check before they queue anything).
   */
  private startDigestFlusher(): void {
    this.digestFlusher = new NoticeDigestFlusher(
      () => RedisClient.getClient() as any,
      (category, input) => this.botsService.sendMessageByCategory(category as ChannelCategory, input, undefined, false),
      (category) => Object.values(ChannelCategory).includes(category as ChannelCategory),
      this.logger as any,
    );
    const run = () => void this.digestFlusher?.runOnce().catch(() => undefined);
    const first = setTimeout(run, 15_000);
    const every = setInterval(run, 5 * 60 * 1000);
    first.unref?.();
    every.unref?.();
    this.digestTimers.push(first, every);
  }

  private getJoinedChannelIdsFromInfo(channels: { ids?: string[]; canSendFalseChats?: string[] } | null | undefined): string[] {
    return [...new Set([...(channels?.ids ?? []), ...(channels?.canSendFalseChats ?? [])].map(String).filter(Boolean))];
  }

  private normalizeTelegramUsername(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const username = value.trim().replace(/^@+/, '');
    if (!username || username === 'undefined' || username === 'null') return null;
    return /^[A-Za-z0-9_]{5,32}$/.test(username) ? username : null;
  }

  private normalizeChannelId(value: unknown): string | null {
    const channelId = String(value ?? '').trim().replace(/^-100/, '');
    return /^[1-9]\d*$/.test(channelId) ? channelId : null;
  }

  private buildJoinChannelUrl(baseUrl: string, channel: JoinableChannel | null | undefined): string | null {
    if (!channel) return null;
    const username = this.normalizeTelegramUsername(channel.username);
    if (!username) return null;

    const url = new URL('/joinchannel', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
    url.searchParams.set('username', username);
    return url.toString();
  }

  private describeJoinableChannel(channel: JoinableChannel): string {
    return this.normalizeTelegramUsername(channel.username)
      ?? this.normalizeChannelId(channel.channelId)
      ?? '<missing-target>';
  }

  clearJoinChannelInterval() {
    if (this.joinChannelIntervalId) {
      console.log('Cleared joinChannel Set Interval');
      clearInterval(this.joinChannelIntervalId);
      this.joinChannelIntervalId = null;
    }
  }

  async refreshmap() {
    await this.clientService.refreshMap();
    // await this.clientService.checkNpoint();
  }

  async blockUserAll(chatId: string) {
    let profileData = '';
    const userDatas = await this.userDataService.search({ chatId });
    for (const userData of userDatas) {
      const profileRegex = new RegExp(userData.profile, 'i');
      const profiles = await this.clientService.executeQuery({
        clientId: { $regex: profileRegex },
      });
      for (const profile of profiles) {
        const url = `${profile.repl}/blockuser/${chatId}`;
        console.log('Executing: ', url);
        const result = await fetchWithTimeout(url);
        if (!result) this.logger.warn(`tg-aut unreachable for ${profile.clientId} (${url})`);
        else console.log(result.data);
      }
      profileData = profileData + ' | ' + userData.profile;
    }
    return profileData;
  }

  async unblockUserAll(chatId: string) {
    let profileData = '';
    const userDatas = await this.userDataService.search({ chatId });
    for (const userData of userDatas) {
      const profileRegex = new RegExp(userData.profile, 'i');
      const profiles = await this.clientService.executeQuery({
        clientId: { $regex: profileRegex },
      });
      for (const profile of profiles) {
        const url = `${profile.repl}/unblockuser/${chatId}`;
        console.log('Executing: ', url);
        const result = await fetchWithTimeout(url);
        if (!result) this.logger.warn(`tg-aut unreachable for ${profile.clientId} (${url})`);
        else console.log(result.data);
      }
      profileData = profileData + ' | ' + userData.profile;
    }
    return profileData;
  }

  async getRequestCall(
    username: string,
    chatId: string,
    type: string = '1',
  ): Promise<any> {
    const user = (
      await this.clientService.search({ username: username.toLowerCase() })
    )[0];
    console.log(`Call Request Recived: ${username} | ${chatId}`);
    if (user) {
      return await this.eventManagerService.schedulePaidEvents(
        chatId,
        user.clientId,
        type,
      );
    }
    return { message: 'No Such User Found' };
  }

  async getUserData(
    profile: string,
    clientId: string,
    chatId: string,
  ): Promise<any> {
    if (!profile) {
      profile = clientId?.replace(/\d/g, '');
    }
    return await this.userDataService.findOne(profile, chatId);
  }

  async updateUserData(
    profile: string,
    clientId: string,
    body: any,
  ): Promise<any> {
    if (!profile) {
      profile = clientId?.replace(/\d/g, '');
    }
    const chatId = body?.chatId;
    // (profile, chatId) is the row filter: a missing chatId used to reach Mongo as {profile} and
    // overwrite an arbitrary user's row; a missing profile crashed in the clientId lookup (500).
    const chatIdValid = isNonBlankString(chatId) || (typeof chatId === 'number' && Number.isFinite(chatId));
    if (!isNonBlankString(profile) || !chatIdValid) {
      throw new BadRequestException('profile (or clientId) and body.chatId are required');
    }
    return await this.userDataService.update(profile, body.chatId, body);
  }

  async updateUserConfig(
    chatId: string,
    profile: string,
    data: any,
  ): Promise<any> {
    this.userDataService.update(profile, chatId, data);
  }

  async getUserConfig(filter: any): Promise<any> {
    // Compatibility route from UMS-test. The legacy implementation returned
    // undefined; retain that response until a configuration contract exists.
    void filter;
    return undefined;
  }

  async getallupiIds() {
    return await this.upiIdService.findOne();
  }

  async getUserInfo(filter: any): Promise<any> {
    const client = <any>(await this.clientService.executeQuery(filter))[0];
    const result = { ...(client._doc ? client._doc : client) };
    delete result['session'];
    delete result['mobile'];
    delete result['deployKey'];
    delete result['promoteMobile'];
    return result;
  }

  extractNumberFromString(inputString) {
    const regexPattern = /\d+/;
    const matchResult = inputString?.match(regexPattern);
    if (matchResult && matchResult.length > 0) {
      // Parse the matched string into a number and return it
      return parseInt(matchResult[0], 10);
    }
    // If no number is found, return null
    return null;
  }

  async createInitializedObject() {
    const clients = await this.clientService.findAll();
    const initializedObject = {};
    for (const user of clients) {
      if (this.extractNumberFromString(user.clientId))
        initializedObject[user.clientId.toUpperCase()] = {
          profile: user.clientId.toUpperCase(),
          totalCount: 0,
          totalPaid: 0,
          totalOldPaid: 0,
          oldPaidDemo: 0,
          totalpendingDemos: 0,
          oldPendingDemos: 0,
          totalNew: 0,
          totalNewPaid: 0,
          newPaidDemo: 0,
          newPendingDemos: 0,
          names: '',
          fullShowPPl: 0,
          fullShowNames: '',
        };
    }

    return initializedObject;
  }

  async getData(): Promise<string> {
    const profileData = await this.createInitializedObject();
    const stats = await this.statService.findAll();
    for (const stat of stats) {
      const {
        count,
        newUser,
        payAmount,
        demoGivenToday,
        demoGiven,
        client,
        name,
        secondShow,
      } = stat;

      if (client && profileData[client.toUpperCase()]) {
        const userData = profileData[client.toUpperCase()];
        userData.totalCount += count;
        userData.totalPaid += payAmount > 0 ? 1 : 0;
        userData.totalOldPaid += payAmount > 0 && !newUser ? 1 : 0;
        userData.oldPaidDemo += demoGivenToday && !newUser ? 1 : 0;
        userData.totalpendingDemos += payAmount > 25 && !demoGiven ? 1 : 0;
        userData.oldPendingDemos +=
          payAmount > 25 && !demoGiven && !newUser ? 1 : 0;
        if (payAmount > 25 && !demoGiven) {
          userData.names = userData.names + ` ${name} |`;
        }

        if (
          demoGiven &&
          ((payAmount > 90 && !secondShow) || (payAmount > 150 && secondShow))
        ) {
          userData.fullShowPPl++;
          userData.fullShowNames = userData.fullShowNames + ` ${name} |`;
        }

        if (newUser) {
          userData.totalNew += 1;
          userData.totalNewPaid += payAmount > 0 ? 1 : 0;
          userData.newPaidDemo += demoGivenToday ? 1 : 0;
          userData.newPendingDemos += payAmount > 25 && !demoGiven ? 1 : 0;
        }
      }
    }

    const profileDataArray = Object.entries(profileData);
    profileDataArray.sort((a: any, b: any) =>
      (b[1].totalpendingDemos + b[1].fullShowPPl) -
      (a[1].totalpendingDemos + a[1].fullShowPPl),
    );
    let overviewRows = '';
    for (const [profile, userData] of profileDataArray) {
      const pendingDemos = (userData as any).totalpendingDemos;
      const fullShows = (userData as any).fullShowPPl;
      if (pendingDemos <= 0 && fullShows <= 0) {
        continue;
      }
      overviewRows += this.renderOverviewRow(
        profile,
        pendingDemos,
        (userData as any).names,
        (userData as any).fullShowNames,
        fullShows,
      );
    }
    overviewRows = overviewRows || '<p class="metric-empty">No pending demos or full-show users</p>';

    const promotionStats = await this.getPromotionStats();

    return `<main class="dashboard">
        <header class="dashboard-header">
          <h1>Status</h1>
        </header>
        <section class="dashboard-card dashboard-overview">
          <div class="overview-table" role="table" aria-label="Demo and full-show status">
            <div class="overview-row overview-heading" role="row">
              <span role="columnheader">Client</span>
              <span role="columnheader">Demos</span>
              <span role="columnheader">Full show</span>
            </div>
            ${overviewRows}
          </div>
        </section>
        <section class="dashboard-card dashboard-card-wide dashboard-card-promotion">
          <div class="promotion-table" role="table" aria-label="Promotion status">
            <div class="promotion-row promotion-heading" role="row">
              <span role="columnheader">Client</span>
              <span role="columnheader">Count</span>
              <span role="columnheader">Duration</span>
            </div>
            ${promotionStats.rows}
          </div>
        </section>
        ${promotionStats.summary}
        <button class="refresh-button" type="button" aria-label="Refresh status" title="Refresh">↻</button>
      </main>`;
  }

  async getPromotionStats(): Promise<{ rows: string; summary: string }> {
    let rows = '';
    const stageCounts: Record<string, number> = {
      'age-fresh': 0,
      'age-recent': 0,
      'age-watch': 0,
      'age-aging': 0,
      'age-stale': 0,
      'age-critical': 0,
      'age-inactive': 0,
    };
    const result = await this.promoteStatService.findAll();
    result.sort((a: any, b: any) => Number(b.totalCount || 0) - Number(a.totalCount || 0));
    for (const data of result) {
      const age = this.formatDashboardAge(data.lastUpdatedTimeStamp, data.totalCount > 0);
      stageCounts[age.tone]++;
      rows += this.renderPromotionRow(data.client, data.totalCount, age.text, age.tone);
    }
    return {
      rows,
      summary: this.renderPromotionSummary(stageCounts),
    };
  }

  private renderPromotionSummary(stageCounts: Record<string, number>): string {
    const stages = [
      ['age-fresh', 'Fresh', '0–4m'],
      ['age-recent', 'Live', '5–14m'],
      ['age-watch', 'Watch', '15–29m'],
      ['age-aging', 'Slow', '30–59m'],
      ['age-stale', 'Stale', '60–89m'],
      ['age-critical', 'Old', '90m+'],
      ['age-inactive', 'Inactive', 'No activity'],
    ];
    const segments = stages
      .map(([tone, label, range]) => {
        const count = stageCounts[tone];
        return `<span class="stage-segment ${tone}" style="flex-grow:${Math.max(count, 0.25)}" aria-label="${label}: ${count} (${range})"><strong>${count || ''}</strong></span>`;
      })
      .join('');
    const legend = stages
      .map(([tone, label, range]) => `<span class="stage-legend-item ${tone}"><strong>${stageCounts[tone]}</strong><span>${label}</span><small>${range}</small></span>`)
      .join('');

    return `<section class="dashboard-card dashboard-card-wide promotion-summary-card" aria-label="Promotion activity stages">
      <div class="stage-bar" role="img" aria-label="Promotion activity duration stages from fresh to inactive">${segments}</div>
      <div class="stage-legend">${legend}</div>
    </section>`;
  }

  private renderOverviewRow(
    client: unknown,
    demoCount: unknown,
    demoNames: unknown,
    fullShowNames: unknown,
    fullShowCount: unknown,
  ): string {
    return `<div class="overview-row" role="row">
      <strong class="overview-client" role="cell">${this.escapeDashboardHtml(String(client).toUpperCase())}</strong>
      ${this.renderOverviewMetric(demoCount, demoNames)}
      ${this.renderOverviewMetric(fullShowCount, fullShowNames)}
    </div>`;
  }

  private renderOverviewMetric(count: unknown, names: unknown): string {
    const safeNames = this.escapeDashboardHtml(names).trim();
    return `<span class="overview-metric" role="cell">
      <strong class="overview-count">${this.escapeDashboardHtml(count)}</strong>
      <span class="overview-names">${safeNames || '—'}</span>
    </span>`;
  }

  private renderPromotionRow(
    client: unknown,
    count: unknown,
    duration: string,
    tone: string,
  ): string {
    return `<div class="promotion-row" role="row">
      <strong class="promotion-client" role="cell">${this.escapeDashboardHtml(String(client).toUpperCase())}</strong>
      <strong class="promotion-count" role="cell">${this.escapeDashboardHtml(count)}</strong>
      <span class="promotion-duration ${tone}" role="cell">${this.escapeDashboardHtml(duration)}</span>
    </div>`;
  }

  private formatDashboardAge(
    timestamp: unknown,
    hasActivity: boolean,
  ): { text: string; tone: string } {
    if (!hasActivity || !Number.isFinite(Number(timestamp))) {
      return { text: 'Not active', tone: 'age-inactive' };
    }

    const elapsedSeconds = Math.max(0, Math.floor((Date.now() - Number(timestamp)) / 1000));
    if (elapsedSeconds < 60) {
      return { text: `${elapsedSeconds}s`, tone: 'age-fresh' };
    }

    const minutes = Math.floor(elapsedSeconds / 60);
    const remainingSeconds = elapsedSeconds % 60;
    if (minutes < 5) {
      return { text: `${minutes}m ${remainingSeconds}s`, tone: 'age-fresh' };
    }
    if (minutes < 15) {
      return { text: `${minutes}m ${remainingSeconds}s`, tone: 'age-recent' };
    }
    if (minutes < 30) {
      return { text: `${minutes}m ${remainingSeconds}s`, tone: 'age-watch' };
    }
    if (minutes < 60) {
      return { text: `${minutes}m ${remainingSeconds}s`, tone: 'age-aging' };
    }

    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    if (hours < 24) {
      return {
        text: `${hours}h${remainingMinutes ? ` ${remainingMinutes}m` : ''}`,
        tone: minutes < 90 ? 'age-stale' : 'age-critical',
      };
    }

    const days = Math.floor(hours / 24);
    const remainingHours = hours % 24;
    return {
      text: `${days}d${remainingHours ? ` ${remainingHours}h` : ''}`,
      tone: 'age-critical',
    };
  }

  private escapeDashboardHtml(value: unknown): string {
    return String(value ?? '').replace(/[&<>'"]/g, (character) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;',
    })[character] || character);
  }

  async checkAndRefresh() {
    if (Date.now() > this.refresTime) {
      this.refresTime = Date.now() + 5 * 60 * 1000;
      const clients = await this.clientService.findAll();
      for (const value of clients) {
        await fetchWithTimeout(`${value.repl}/markasread`);
        await sleep(3000);
      }
    }
  }

  onModuleDestroy() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }
    if (this.joinChannelIntervalId) {
      clearInterval(this.joinChannelIntervalId);
    }
    this.clearWebTelemetryTimer();
    for (const timer of this.digestTimers ?? []) clearTimeout(timer);
    for (const job of this.scheduledJobs ?? []) job.cancel();
    RedisClient.stopPing();
  }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
