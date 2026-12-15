import { BadRequestException, Injectable, NotFoundException, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import axios from 'axios';
import FormData from 'form-data';
import NodeCache from 'node-cache';
import * as schedule from 'node-schedule-tz';
import { parseError } from '../../utils';
import { Bot, BotDocument, BotLifecycle } from './schemas/bot.schema';
import { TelegramService } from '../Telegram/Telegram.service';
import { UsersService } from '../users/users.service';

// ChannelCategory lives in ./channel-category.enum to break a circular import
// (create-bot.dto -> bots.service -> TelegramService -> ... -> create-bot.dto).
import { ChannelCategory } from './channel-category.enum';
import { formatClassicNotificationHtml, formatRichMessageHtml, notificationKeyboard } from '../../utils/rich-message';
import type { RichNotificationInput } from '../../utils/rich-message';
import { maskMobile } from '../monitor/monitor-util';

/** Minimal fields the replacement flow needs from a dead bot (plain, not a Mongoose doc). */
export interface DeadBotInfo {
    username: string;
    category: ChannelCategory;
    channelId: string;
    token: string;
    /** Lifecycle before this run's getMe: a retired row (manual_attention / pending_admin) is never replaced. */
    lifecycle?: string;
}

/** Rows that were not sending before they died: replacing them would mint bots for records, not for live slots. */
const NEVER_REPLACED_LIFECYCLES = new Set(['manual_attention', 'pending_admin']);

/**
 * Telegram refused the admin promotion because of the promoting account's rights (or the channel's admin cap).
 * A freshly minted bot hits the same wall: 2026-10-25..11-26, 27 CHANNEL_NOTIFICATIONS bots, one per night.
 */
const RIGHTS_REFUSAL = /RIGHT_FORBIDDEN|CHAT_ADMIN_REQUIRED|not enough rights|ADMINS_TOO_MUCH/i;

/** Channel of a category in the current remote config: TELEGRAM_CHANNEL_CONFIG_<KEY> = "<chat>::<CATEGORY>::<tokens>". */
export function configuredCategoryChannelId(category: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    for (const key of Object.keys(env).filter(k => k.startsWith('TELEGRAM_CHANNEL_CONFIG_')).sort()) {
        const [chat = '', cat = ''] = String(env[key] || '').split('::');
        if (cat.trim() === category && chat.trim()) return chat.trim();
    }
    return undefined;
}

interface TokenCheckResult {
    verdict: 'alive' | 'dead' | 'unknown';
    status?: number;
}

interface BotHealthRunOptions {
    /** Reads and validates tokens, but never writes bot state or touches Telegram user accounts. */
    dryRun?: boolean;
    /** Pending-admin bots to reconcile in this run (default maxPendingAdminRepairsPerRun, hard cap 10). */
    pendingLimit?: number;
    /** Only reconcile pending-admin bots of this category. */
    pendingCategory?: string;
}

export interface BotHealthRunResult {
    checked: number;
    alive: number;
    dead: number;
    unknown: number;
    replaced: number;
    toppedUp: number;
    failures: string[];
    dryRun: boolean;
    proposedActions: string[];
    /** "Own repair admin (besides @myvcacc) in N/M chats", when known. */
    managerCoverage?: string;
    /** Per channel: how many of OUR accounts can add bots there (0 = no self-repair, 1 = single point of failure). */
    adminCoverage?: Array<{ category: string; channelId: string; repairAdmins: number | null }>;
    /**
     * Categories whose CHANNEL is unreachable (getChat "chat not found" / bot not a member).
     * A bot can pass getMe (token alive) and still be unable to post because the channel itself
     * is dead — the exact blind spot that let the FailedPayments channel sit dead unnoticed.
     * Empty on a healthy run.
     */
    deadChannels: string[];
}

export interface SendMessageOptions {
    parseMode?: 'HTML' | 'MarkdownV2' | 'Markdown';
    disableWebPagePreview?: boolean;
    disableNotification?: boolean;
    replyToMessageId?: number;
    allowSendingWithoutReply?: boolean;
    protectContent?: boolean;
    linkPreviewOptions?: {
        isDisabled?: boolean;
        url?: string;
        preferSmallMedia?: boolean;
        preferLargeMedia?: boolean;
        showAboveText?: boolean;
    };
}

export interface MediaOptions extends Omit<SendMessageOptions, 'disableWebPagePreview' | 'linkPreviewOptions'> {
    caption?: string;
    hasSpoiler?: boolean;
}

export type PhotoOptions = MediaOptions;
export interface VideoOptions extends MediaOptions {
    duration?: number;
    width?: number;
    height?: number;
    thumbnail?: Buffer | string;
    supportsStreaming?: boolean;
}

export interface AudioOptions extends MediaOptions {
    duration?: number;
    performer?: string;
    title?: string;
    thumbnail?: Buffer | string;
}

export interface DocumentOptions extends MediaOptions {
    thumbnail?: Buffer | string;
    disableContentTypeDetection?: boolean;
}

export interface VoiceOptions extends Omit<MediaOptions, 'caption'> {
    duration?: number;
}

export interface VideoNoteOptions extends Omit<MediaOptions, 'caption'> {
    duration?: number;
    length?: number;
    thumbnail?: Buffer | string;
}

export interface AnimationOptions extends MediaOptions {
    duration?: number;
    width?: number;
    height?: number;
    thumbnail?: Buffer | string;
}

export interface StickerOptions extends Omit<MediaOptions, 'caption'> {
    emoji?: string;
}

export interface MediaGroupItem {
    type: 'photo' | 'video' | 'audio' | 'document';
    media: Buffer | string;
    caption?: string;
    parseMode?: 'HTML' | 'Markdown' | 'MarkdownV2';
    hasSpoiler?: boolean;
    extension?: string;
    duration?: number;
    width?: number;
    height?: number;
    supportsStreaming?: boolean;
    performer?: string;
    title?: string;
    thumbnail?: Buffer;
}

export type MediaGroupOptions = Omit<SendMessageOptions, 'parseMode' | 'disableWebPagePreview' | 'linkPreviewOptions'>;

@Injectable()
export class BotsService implements OnModuleInit, OnModuleDestroy {
    private cache: NodeCache;
    private readonly flushInterval = 300000; // 5 minutes in milliseconds
    private readonly maxPendingUpdates = 100; // Max pending updates before forcing a flush

    // ---- Daily health-check + auto-replace config ----
    private static readonly HEALTH_JOB_NAME = 'bot-health-check';
    private static readonly HEALTH_JOB_CRON = '30 3 * * *'; // daily 03:30, off-peak
    private static readonly HEALTH_JOB_TZ = 'Asia/Kolkata';
    // Bot-API-only (getChat) channel-access sweep between daily runs: no account activity.
    private static readonly REACH_SWEEP_JOB_NAME = 'bot-reach-sweep';
    private static readonly REACH_SWEEP_CRON = '15 */3 * * *';
    // A bot whose send failed because it cannot reach its channel is skipped for this long.
    private static readonly UNREACHABLE_BENCH_S = 30 * 60;
    // Every category should keep at least this many HEALTHY (active + admin-verified) bots so a
    // single dead bot never leaves a channel dark. After the dead-replacement pass, the health run
    // tops up any category below this floor by provisioning fresh bots (random creator → BotFather
    // → channel-admin add → verify).
    private readonly minHealthyBotsPerCategory = 2;
    // Replacement and redundancy top-up share one BotFather creation budget. A run can never
    // turn one dead token plus two low categories into a burst of privileged Telegram actions.
    private readonly maxBotCreationsPerRun = 1;
    private readonly maxPendingAdminRepairsPerRun = 3;
    private readonly maxPendingAdminRepairAttempts = 3;
    private healthCheckJob: schedule.Job | null = null;
    private reachSweepJob: schedule.Job | null = null;
    // Accounts whose last admin action (join / promote) failed: skipped until `until`, then tried again.
    private readonly adminActionBlocks = new Map<string, { reason: string; until: number }>();
    // Per-category Telegram HTTP 429 cooldown timestamps (epoch ms) so we respect retry_after and stop hammering bots in the same channel.
    private categoryCooldownUntil = new Map<string, number>();
    // Accounts tried per admin repair before giving up for the run (try-and-fail, next account on failure).
    private readonly maxRepairAdminTries = 2;
    private flushTimer: ReturnType<typeof setInterval> | null = null;
    private destroyed = false;
    private replaceInProgress = false;

    constructor(
        @InjectModel(Bot.name) private botModel: Model<BotDocument>,
        private readonly moduleRef: ModuleRef,
    ) {
        // Initialize cache with a TTL of 5 minutes (300 seconds) and check period of 60 seconds
        this.cache = new NodeCache({ stdTTL: 300, checkperiod: 60 });
    }

    // Lazy, cycle-free access to Telegram/Users services. Injecting them via the constructor
    // creates a DI cycle (BotsModule<->TelegramModule/UsersModule) that NestJS can't resolve.
    // Resolving lazily through ModuleRef (strict:false) keeps BotsModule OUT of that cycle,
    // so BotsModule imports neither module. Only the bot-health path uses these.
    private get telegramService(): TelegramService {
        return this.moduleRef.get(TelegramService, { strict: false });
    }
    private get usersService(): UsersService {
        return this.moduleRef.get(UsersService, { strict: false });
    }

    async onModuleInit(): Promise<void> {
        try {
            await this.migrateLegacyLifecycle();
        } catch (err: any) {
            // Preserve CMS availability if Mongo is briefly unavailable at boot. Legacy records
            // are still classified safely in-memory by lifecycleOf until the next health run.
            console.error('[BotHealth] lifecycle migration deferred; Mongo unavailable at startup', err?.message || err);
        }
        await this.initializeCache();
        // Start periodic flush of pending stat updates (safe to run on every pod — it only
        // writes each pod's own accumulated counters).
        this.startPeriodicFlush();
        if (this.isCmsSchedulerEnabled()) {
            console.log('[BotHealth] ENABLE_CMS_SCHEDULER is set on CMS — scheduling daily job');
            this.scheduleBotHealthCheck();
        } else {
            console.log('[BotHealth] daily job disabled on CMS (set ENABLE_CMS_SCHEDULER=true to enable)');
        }
    }

    private isCmsSchedulerEnabled(): boolean {
        const value = (process.env.ENABLE_CMS_SCHEDULER || '').trim().toLowerCase();
        return value === 'true' || value === '1' || value === 'yes' || value === 'on';
    }

    private scheduleBotHealthCheck(): void {
        // Daily cron via node-schedule-tz (timezone-aware, no manual re-arm/drift), matching the
        // platform's scheduling convention. Runs off-peak. scheduleJob returns a Job we cancel on
        // destroy. The job body catches its own errors so a failure never kills the schedule.
        this.healthCheckJob = schedule.scheduleJob(
            BotsService.HEALTH_JOB_NAME,
            BotsService.HEALTH_JOB_CRON,
            BotsService.HEALTH_JOB_TZ,
            async () => {
                if (this.destroyed) return;
                try {
                    await this.validateAndReplaceBots();
                } catch (err) {
                    parseError(err, '[BotHealth] daily validateAndReplaceBots failed', true);
                }
            },
        );
        console.log(`[BotHealth] daily bot health-check scheduled (cron '${BotsService.HEALTH_JOB_CRON}' ${BotsService.HEALTH_JOB_TZ})`);
        this.reachSweepJob = schedule.scheduleJob(
            BotsService.REACH_SWEEP_JOB_NAME,
            BotsService.REACH_SWEEP_CRON,
            BotsService.HEALTH_JOB_TZ,
            async () => {
                if (this.destroyed) return;
                try {
                    await this.sweepChannelReach();
                } catch (err) {
                    parseError(err, '[BotHealth] channel-reach sweep failed', false);
                }
            },
        );
    }

    onModuleDestroy(): void {
        this.destroyed = true;
        try { this.healthCheckJob?.cancel?.(); } catch { /* noop */ }
        this.healthCheckJob = null;
        try { this.reachSweepJob?.cancel?.(); } catch { /* noop */ }
        this.reachSweepJob = null;
        if (this.flushTimer) { clearInterval(this.flushTimer); this.flushTimer = null; }
    }

    /** Map pre-lifecycle documents once, retaining their legacy fields for old callers. */
    private async migrateLegacyLifecycle(): Promise<void> {
        const legacyBots = await this.botModel.find({ lifecycle: { $exists: false } }).lean().exec();
        if (legacyBots.length === 0) return;
        const now = new Date();
        await this.botModel.bulkWrite(legacyBots.map(bot => ({
            updateOne: {
                filter: { _id: bot._id, lifecycle: { $exists: false } },
                update: { $set: this.legacyLifecycleUpdate(bot, now) },
            },
        })));
        console.log(`[BotHealth] migrated lifecycle metadata for ${legacyBots.length} legacy bot record(s)`);
    }

    private legacyLifecycleUpdate(bot: Partial<Bot>, now = new Date()): Pick<Bot, 'lifecycle' | 'lifecycleReason' | 'lifecycleUpdatedAt' | 'repairAttempts'> {
        const reason = bot.deadReason || '';
        if (bot.status !== 'inactive') {
            return { lifecycle: 'active_verified', lifecycleReason: 'migrated legacy active record', lifecycleUpdatedAt: now, repairAttempts: 0 };
        }
        if (/awaiting.*admin|admin.*add/i.test(reason)) {
            return { lifecycle: 'pending_admin', lifecycleReason: reason || 'migrated pending channel-admin verification', lifecycleUpdatedAt: now, repairAttempts: 0 };
        }
        if (/getme|token|unauthori[sz]ed|revoked|invalid/i.test(reason)) {
            return { lifecycle: 'dead_token', lifecycleReason: reason || 'migrated token failure', lifecycleUpdatedAt: now, repairAttempts: 0 };
        }
        return { lifecycle: 'manual_attention', lifecycleReason: reason || 'migrated inactive record with unknown cause', lifecycleUpdatedAt: now, repairAttempts: 0 };
    }

    private lifecycleOf(bot: Partial<Bot>): BotLifecycle {
        if (bot.lifecycle) return bot.lifecycle;
        return this.legacyLifecycleUpdate(bot).lifecycle;
    }

    private isSelectable(bot: Partial<Bot>): boolean {
        return this.lifecycleOf(bot) === 'active_verified';
    }

    private nextRepairDate(attempts: number, now = Date.now()): Date {
        // 5m, 10m, 20m ... capped at 24h. Pending-admin reconciliation is intentionally slow.
        const delay = Math.min(24 * 60 * 60 * 1000, 5 * 60 * 1000 * (2 ** Math.max(0, attempts - 1)));
        return new Date(now + delay);
    }

    private async refreshBotCache(): Promise<void> {
        await this.flushPendingStats();
        this.cache.flushAll();
    }

    /** Remove a newly unsafe bot from warm send caches without dropping pending stat counters. */
    private evictBotFromSendCache(bot: Partial<Bot> & { _id?: any }): void {
        const id = bot._id?.toString();
        if (!id || !bot.category) return;
        this.cache.del(`bot:${id}`);
        const categoryKey = `category:${bot.category}`;
        const cached = this.cache.get<BotDocument[]>(categoryKey);
        if (cached) this.cache.set(categoryKey, cached.filter(item => item._id.toString() !== id));
        this.cache.del('all-bots');
    }

    private async initializeCache(): Promise<void> {
        try {
            const bots = await this.botModel.find().lean().exec();
            const botsByCategory = bots.reduce((acc, bot) => {
                if (!acc[bot.category]) {
                    acc[bot.category] = [];
                }
                acc[bot.category].push(bot);
                return acc;
            }, {} as Record<ChannelCategory, BotDocument[]>);

            // Cache bots by category and by ID
            for (const category in botsByCategory) {
                const sortedBots = botsByCategory[category as ChannelCategory].sort(
                    (a, b) => new Date(a.lastUsed).getTime() - new Date(b.lastUsed).getTime()
                );
                this.cache.set(`category:${category}`, sortedBots);
                sortedBots.forEach(bot => this.cache.set(`bot:${bot._id}`, bot));
            }
            console.log('Bot cache initialized with', Object.keys(botsByCategory).length, 'categories');
        } catch (error) {
            console.error('Failed to initialize bot cache:', error);
        }
    }

    private startPeriodicFlush(): void {
        this.flushTimer = setInterval(async () => {
            await this.flushPendingStats();
        }, this.flushInterval);
        this.flushTimer.unref?.();
    }

    private async flushPendingStats(): Promise<void> {
        const pendingUpdates = this.cache.get<Record<string, Partial<Bot['stats'] & { lastUsed?: Date }>>>('pendingStats') || {};
        if (Object.keys(pendingUpdates).length === 0) {
            return;
        }

        try {
            const bulkOps = Object.entries(pendingUpdates).map(([botId, updates]) => ({
                updateOne: {
                    filter: { _id: botId },
                    update: {
                        $inc: {
                            ...(updates.messagesSent ? { 'stats.messagesSent': updates.messagesSent } : {}),
                            ...(updates.photosSent ? { 'stats.photosSent': updates.photosSent } : {}),
                            ...(updates.videosSent ? { 'stats.videosSent': updates.videosSent } : {}),
                            ...(updates.documentsSent ? { 'stats.documentsSent': updates.documentsSent } : {}),
                            ...(updates.audiosSent ? { 'stats.audiosSent': updates.audiosSent } : {}),
                            ...(updates.voicesSent ? { 'stats.voicesSent': updates.voicesSent } : {}),
                            ...(updates.animationsSent ? { 'stats.animationsSent': updates.animationsSent } : {}),
                            ...(updates.stickersSent ? { 'stats.stickersSent': updates.stickersSent } : {}),
                            ...(updates.mediaGroupsSent ? { 'stats.mediaGroupsSent': updates.mediaGroupsSent } : {}),
                        },
                        ...(updates.lastUsed ? { $set: { lastUsed: updates.lastUsed } } : {}),
                    },
                },
            }));

            if (bulkOps.length > 0) {
                await this.botModel.bulkWrite(bulkOps);
                console.log(`Flushed ${bulkOps.length} pending stat updates to database`);
            }

            // Clear pending stats after flushing
            this.cache.del('pendingStats');
        } catch (error) {
            console.error('Failed to flush pending stats:', error);
        }
    }

    /** Registering a token through the public API never makes it send-eligible. */
    async createBot(createBotDto: {
        token: string;
        category: ChannelCategory;
        channelId: string;
        description?: string;
    }): Promise<BotDocument> {
        // Pick fields explicitly: global validation intentionally preserves unknown properties for
        // older APIs, but callers must not be able to smuggle a lifecycle into this path.
        const { token, category, channelId, description } = createBotDto;
        return this.createBotRecord({
            token,
            category,
            channelId,
            description,
            lifecycle: 'pending_admin',
            lifecycleReason: 'awaiting channel-admin verification',
        });
    }

    /** Internal-only persistence path used by BotFather provisioning. */
    private async createBotRecord(createBotDto: {
        token: string;
        category: ChannelCategory;
        channelId: string;
        description?: string;
        lifecycle?: BotLifecycle;
        lifecycleReason?: string;
        createdByMobile?: string;
        replacedBotUsername?: string;
    }): Promise<BotDocument> {
        const username = await this.fetchUsername(createBotDto.token);
        if (!username) {
            throw new Error('Invalid bot token or unable to fetch bot username');
        }

        const existingBot = await this.botModel.findOne({ token: createBotDto.token }).exec();
        if (existingBot) {
            throw new Error('Bot with this token already exists');
        }

        const createdBot = new this.botModel({
            ...createBotDto,
            // A manually registered token is not proof that the bot is an admin in its target
            // channel. It remains non-selectable until the reconciliation verifies membership.
            lifecycle: createBotDto.lifecycle || 'pending_admin',
            lifecycleReason: createBotDto.lifecycleReason || 'awaiting channel-admin verification',
            lifecycleUpdatedAt: new Date(),
            repairAttempts: 0,
            nextRepairAt: new Date(),
            status: createBotDto.lifecycle === 'active_verified' ? 'active' : 'inactive',
            username,
            lastUsed: new Date(),
            stats: {
                messagesSent: 0,
                photosSent: 0,
                videosSent: 0,
                documentsSent: 0,
                audiosSent: 0,
                voicesSent: 0,
                animationsSent: 0,
                stickersSent: 0,
                mediaGroupsSent: 0
            }
        });

        const savedBot = await createdBot.save();
        // Update caches
        const cachedBots = this.cache.get<BotDocument[]>(`category:${createBotDto.category}`) || [];
        cachedBots.push(savedBot.toObject());
        this.cache.set(`category:${createBotDto.category}`, cachedBots.sort(
            (a, b) => new Date(a.lastUsed).getTime() - new Date(b.lastUsed).getTime()
        ));
        this.cache.set(`bot:${savedBot._id}`, savedBot.toObject());
        this.cache.del('all-bots');
        return savedBot;
    }

    async getBots(category?: ChannelCategory): Promise<BotDocument[]> {
        if (category) {
            const cachedBots = this.cache.get<BotDocument[]>(`category:${category}`);
            if (cachedBots) {
                return cachedBots;
            }
            console.warn(`Cache miss for category: ${category}`);
            const bots = await this.botModel.find({ category }).lean().exec();
            this.cache.set(`category:${category}`, bots);
            bots.forEach(bot => this.cache.set(`bot:${bot._id}`, bot));
            return bots;
        }
        // For "all bots" we cannot trust per-category caches: only some categories may be warm
        // (sendByCategoryWithFailover warms one at a time), and aggregating warm caches would
        // silently return an INCOMPLETE set. Use a dedicated all-bots cache key instead, and
        // fall back to the DB (refreshing both the all-bots and per-category caches).
        const ALL_BOTS_KEY = 'all-bots';
        const cachedAll = this.cache.get<BotDocument[]>(ALL_BOTS_KEY);
        if (cachedAll) {
            return cachedAll;
        }
        console.warn('Cache miss for all bots');
        const bots = await this.botModel.find().lean().exec();
        this.cache.set(ALL_BOTS_KEY, bots);
        bots.forEach(bot => this.cache.set(`bot:${bot._id}`, bot));
        const botsByCategory = bots.reduce((acc, bot) => {
            if (!acc[bot.category]) acc[bot.category] = [];
            acc[bot.category].push(bot);
            return acc;
        }, {} as Record<ChannelCategory, BotDocument[]>);
        for (const category in botsByCategory) {
            this.cache.set(`category:${category}`, botsByCategory[category as ChannelCategory]);
        }
        return bots;
    }

    async getBotById(id: string): Promise<BotDocument> {
        const cachedBot = this.cache.get<BotDocument>(`bot:${id}`);
        if (cachedBot) {
            return cachedBot;
        }
        console.warn(`Cache miss for bot ID: ${id}`);
        const bot = await this.botModel.findById(id).lean().exec();
        if (!bot) {
            throw new NotFoundException(`Bot with ID ${id} not found`);
        }
        this.cache.set(`bot:${id}`, bot);
        const cachedBots = this.cache.get<BotDocument[]>(`category:${bot.category}`) || [];
        if (!cachedBots.some(b => b._id.toString() === id)) {
            cachedBots.push(bot);
            this.cache.set(`category:${bot.category}`, cachedBots.sort(
                (a, b) => new Date(a.lastUsed).getTime() - new Date(b.lastUsed).getTime()
            ));
        }
        return bot;
    }

    async updateBot(id: string, updateBotDto: Partial<Bot>): Promise<BotDocument> {
        const lifecycleFields: Array<keyof Bot> = [
            'status', 'lifecycle', 'lifecycleReason', 'lifecycleUpdatedAt',
            'lastValidatedAt', 'lastAdminVerifiedAt', 'repairAttempts', 'nextRepairAt',
            'deadStatus', 'deadReason', 'deadAt', 'createdByMobile', 'replacedBotUsername',
        ];
        if (lifecycleFields.some(field => updateBotDto[field] !== undefined)) {
            throw new BadRequestException('Bot lifecycle fields are managed only by the health workflow');
        }
        const bot = await this.botModel
            .findByIdAndUpdate(id, { ...updateBotDto, lastUsed: new Date() }, { returnDocument: 'after' })
            .lean()
            .exec();
        if (!bot) {
            throw new NotFoundException(`Bot with ID ${id} not found`);
        }
        // Update caches
        this.cache.set(`bot:${id}`, bot);
        const cachedBots = this.cache.get<BotDocument[]>(`category:${bot.category}`) || [];
        const updatedBots = cachedBots
            .filter(b => b._id.toString() !== id)
            .concat(bot)
            .sort((a, b) => new Date(a.lastUsed).getTime() - new Date(b.lastUsed).getTime());
        this.cache.set(`category:${bot.category}`, updatedBots);
        return bot;
    }

    async deleteBot(id: string): Promise<void> {
        const bot = await this.botModel.findById(id).lean().exec();
        if (!bot) {
            throw new NotFoundException(`Bot with ID ${id} not found`);
        }
        await this.botModel.findByIdAndDelete(id).exec();
        // Update caches
        this.cache.del(`bot:${id}`);
        const cachedBots = this.cache.get<BotDocument[]>(`category:${bot.category}`) || [];
        const updatedBots = cachedBots
            .filter(b => b._id.toString() !== id)
            .sort((a, b) => new Date(a.lastUsed).getTime() - new Date(b.lastUsed).getTime());
        this.cache.set(`category:${bot.category}`, updatedBots);
    }

    private isCategoryInCooldown(category: string): boolean {
        const until = this.categoryCooldownUntil.get(category);
        if (!until) return false;
        if (Date.now() < until) return true;
        this.categoryCooldownUntil.delete(category);
        return false;
    }

    /**
     * Record a per-category cooldown when Telegram returns HTTP 429 so failover stops hammering
     * remaining bots in the same channel until retry_after elapses.
     */
    private noteRateLimit(bot: BotDocument, error: unknown): boolean {
        const err = error as { response?: { status?: number; data?: { parameters?: { retry_after?: unknown } } } };
        if (Number(err?.response?.status) !== 429) return false;
        const rawRetry = Number(err?.response?.data?.parameters?.retry_after);
        const retryAfterSec = Number.isFinite(rawRetry) && rawRetry > 0
            ? Math.min(60, Math.max(2, Math.ceil(rawRetry)))
            : 5;
        const until = Date.now() + retryAfterSec * 1000;
        if (until > (this.categoryCooldownUntil.get(bot.category) ?? 0)) {
            this.categoryCooldownUntil.set(bot.category, until);
        }
        console.warn(`[BotRateLimit] HTTP 429 for @${bot.username} (${bot.category}); cooling down category for ${retryAfterSec}s`);
        return true;
    }

    private async sendByCategoryWithFailover<T extends any[]>(
        category: ChannelCategory,
        sender: (botId: string, ...args: T) => Promise<boolean>,
        ...args: T
    ): Promise<boolean> {
        if (this.isCategoryInCooldown(category)) {
            return false;
        }
        let availableBots = this.cache.get<BotDocument[]>(`category:${category}`);
        if (!availableBots || availableBots.length === 0) {
            console.warn(`Cache miss for category: ${category}`);
            availableBots = await this.botModel
                .find({ category })
                .sort({ lastUsed: 'asc' })
                .lean()
                .exec();
            this.cache.set(`category:${category}`, availableBots);
            availableBots.forEach(bot => this.cache.set(`bot:${bot._id}`, bot));
        }

        // Do not ever fall back to inactive, pending-admin, or manual-attention records. A
        // valid token is not enough to send: only a separately verified channel admin is safe.
        availableBots = availableBots.filter(bot => this.isSelectable(bot) && !this.cache.get(`bench:${bot._id}`));

        if (availableBots.length === 0) {
            await this.alertCategoryUnhealthy(category);
            return false;
        }

        for (const bot of availableBots) {
            const success = await sender.call(this, bot._id.toString(), ...args);
            if (success) {
                const updatedBot = { ...bot, lastUsed: new Date() };
                this.cache.set(`bot:${bot._id}`, updatedBot);
                const updatedBots = availableBots
                    .map(b => b._id.toString() === bot._id.toString() ? updatedBot : b)
                    .sort((a, b) => new Date(a.lastUsed).getTime() - new Date(b.lastUsed).getTime());
                this.cache.set(`category:${category}`, updatedBots);
                // Update lastUsed in pending stats for eventual DB flush
                const pendingStats = this.cache.get<Record<string, Partial<Bot['stats'] & { lastUsed?: Date }>>>('pendingStats') || {};
                pendingStats[bot._id.toString()] = pendingStats[bot._id.toString()] || {};
                pendingStats[bot._id.toString()].lastUsed = new Date();
                this.cache.set('pendingStats', pendingStats);
                return true;
            }
            if (this.isCategoryInCooldown(category)) {
                return false;
            }
            console.warn(`Sending via bot ${bot.username} for category ${category} failed. Trying next available bot.`);
        }

        console.error(`Failed to send for category ${category} after trying all ${availableBots.length} available bot(s).`);
        return false;
    }

    /**
     * A send that failed because the bot cannot reach its channel (removed, not admin, channel gone): bench the bot
     * for UNREACHABLE_BENCH_S so failover stops trying it first (a failing bot never gets lastUsed bumped, so it was
     * retried on every send, each posting an error notice), then confirm with getChat and demote it to pending_admin
     * so reconcile re-adds it. Returns false for any other error (the caller logs it as before).
     */
    private noteUnreachableSend(bot: BotDocument, error: unknown): boolean {
        const err = error as { response?: { data?: { description?: string } }; message?: string };
        const description = String(err?.response?.data?.description || err?.message || '');
        if (!/chat not found|bot is not a member|bot was kicked|not enough rights|need administrator rights|CHAT_WRITE_FORBIDDEN/i.test(description)) return false;
        const benchKey = `bench:${bot._id}`;
        if (this.cache.get(benchKey)) return true;
        this.cache.set(benchKey, true, BotsService.UNREACHABLE_BENCH_S);
        this.evictBotFromSendCache(bot);
        console.warn(`[BotHealth] @${bot.username} (${bot.category}) cannot post to ${bot.channelId}: ${description.slice(0, 120)}; benched`);
        void this.probeReachAndDemote(bot, false).catch(probeError => parseError(probeError, `[BotHealth] reach confirm @${bot.username}`, false));
        return true;
    }

    /**
     * getChat this active bot against its channel; when it cannot reach it, demote to pending_admin (unless dryRun)
     * so reconcile re-adds it as admin. Returns the verdict for the caller's dead-channel tally.
     */
    private async probeReachAndDemote(bot: Partial<Bot> & { _id?: any }, dryRun: boolean, proposedActions?: string[]): Promise<'alive' | 'dead' | 'unknown'> {
        if (!bot.token || !bot.channelId) return 'unknown';
        const reach = await this.probeChannelAlive(bot.token, bot.channelId);
        if (reach !== 'dead') return reach;
        proposedActions?.push(`demote @${bot.username} to pending_admin (getChat: cannot reach ${bot.channelId})`);
        if (!dryRun) {
            await this.botModel.updateOne({ _id: bot._id, lifecycle: { $nin: ['pending_admin', 'manual_attention'] } }, {
                $set: { lifecycle: 'pending_admin', lifecycleReason: 'getChat: bot cannot reach its channel', lifecycleUpdatedAt: new Date(), status: 'inactive' },
            }).exec();
            this.evictBotFromSendCache(bot);
        }
        console.warn(`[BotHealth] cannot reach channel: @${bot.username} (${bot.category} ${bot.channelId})`);
        return reach;
    }

    /**
     * Between daily runs: getChat every active bot (Bot API only, no account activity) and demote the ones that
     * cannot reach their channel, so CMS stops selecting them within hours and reconcile repairs them.
     */
    async sweepChannelReach(): Promise<{ probed: number; demoted: number; skipped?: string }> {
        if (this.replaceInProgress) return { probed: 0, demoted: 0, skipped: 'health run in progress' };
        this.replaceInProgress = true;
        let probed = 0, demoted = 0;
        try {
            const bots = await this.botModel.find().lean().exec();
            for (const bot of bots) {
                if (!this.isSelectable(bot) || !bot.channelId) continue;
                probed++;
                if ((await this.probeReachAndDemote(bot, false)) === 'dead') demoted++;
                await this.sleep(1200);
            }
            if (demoted > 0) await this.refreshBotCache();
            console.log(`[BotHealth] channel-reach sweep: probed=${probed} demoted=${demoted}`);
            return { probed, demoted };
        } finally {
            this.replaceInProgress = false;
        }
    }

    private async alertCategoryUnhealthy(category: ChannelCategory): Promise<void> {
        const key = `category-unhealthy-alert:${category}`;
        if (this.cache.get<boolean>(key)) return;
        this.cache.set(key, true, 60 * 60);
        console.error(JSON.stringify({ event: 'bot_category_unhealthy', category, requiredLifecycle: 'active_verified' }));
        // Avoid recursive notification attempts if the notification category itself is unhealthy.
        if (category !== ChannelCategory.ACCOUNT_NOTIFICATIONS) {
            await this.notify({
                severity: 'error',
                title: 'Bots unhealthy',
                summary: 'No verified active bot is eligible to send. Repair is required.',
                fields: [{ label: 'Category', value: category }],
            });
        }
    }

    async sendMessageByCategory(category: ChannelCategory, message: RichNotificationInput, options?: SendMessageOptions, allowServiceName: boolean = true): Promise<boolean> {
        return this.sendByCategoryWithFailover(category, this.sendMessageByBotId, message, options, allowServiceName);
    }

    /** One classic HTML message (parse_mode HTML, no rich card, no client prefix): plain multi-line notices. */
    async sendHtmlByCategory(category: ChannelCategory, html: string, options?: SendMessageOptions): Promise<boolean> {
        return this.sendByCategoryWithFailover(category, this.sendHtmlByBotId, html, options);
    }

    async sendPhotoByCategory(category: ChannelCategory, photo: string | Buffer, options?: PhotoOptions): Promise<boolean> {
        return this.sendByCategoryWithFailover(category, this.sendPhotoByBotId, photo, options);
    }

    async sendVideoByCategory(category: ChannelCategory, video: string | Buffer, options?: VideoOptions): Promise<boolean> {
        return this.sendByCategoryWithFailover(category, this.sendVideoByBotId, video, options);
    }

    async sendAudioByCategory(category: ChannelCategory, audio: string | Buffer, options?: AudioOptions): Promise<boolean> {
        return this.sendByCategoryWithFailover(category, this.sendAudioByBotId, audio, options);
    }

    async sendDocumentByCategory(category: ChannelCategory, document: string | Buffer, options?: DocumentOptions): Promise<boolean> {
        return this.sendByCategoryWithFailover(category, this.sendDocumentByBotId, document, options);
    }

    async sendVoiceByCategory(category: ChannelCategory, voice: string | Buffer, options?: VoiceOptions): Promise<boolean> {
        return this.sendByCategoryWithFailover(category, this.sendVoiceByBotId, voice, options);
    }

    async sendAnimationByCategory(category: ChannelCategory, animation: string | Buffer, options?: AnimationOptions): Promise<boolean> {
        return this.sendByCategoryWithFailover(category, this.sendAnimationByBotId, animation, options);
    }

    async sendStickerByCategory(category: ChannelCategory, sticker: string | Buffer, options?: StickerOptions): Promise<boolean> {
        return this.sendByCategoryWithFailover(category, this.sendStickerByBotId, sticker, options);
    }

    async sendMediaGroupByCategory(category: ChannelCategory, media: MediaGroupItem[], options?: MediaGroupOptions): Promise<boolean> {
        return this.sendByCategoryWithFailover(category, this.sendMediaGroupByBotId, media, options);
    }

    async sendMessageByBotId(botId: string, message: RichNotificationInput, options?: SendMessageOptions, allowServiceName: boolean = true): Promise<boolean> {
        const bot = await this.getBotById(botId);
        const success = await this.executeSendMessage(bot, message, options, allowServiceName);
        if (success) {
            await this.updateBotStats(botId, 'messagesSent', bot);
        }
        return success;
    }

    async sendHtmlByBotId(botId: string, html: string, options?: SendMessageOptions): Promise<boolean> {
        const bot = await this.getBotById(botId);
        if (!this.isSelectable(bot)) {
            console.warn(`[BotHealth] refused direct send through non-verified bot @${bot.username}`);
            return false;
        }
        try {
            const response = await axios.post(`https://api.telegram.org/bot${bot.token}/sendMessage`, {
                chat_id: bot.channelId,
                text: html.slice(0, 4096),
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true },
                disable_notification: options?.disableNotification,
                protect_content: options?.protectContent,
            }, { timeout: 15000 });
            if (response.data?.ok !== true) {
                console.error(`Telegram API error for sendMessage with bot ${bot.username}:`, response.data?.description);
                return false;
            }
            await this.updateBotStats(botId, 'messagesSent', bot);
            return true;
        } catch (error) {
            if (this.noteUnreachableSend(bot, error)) return false;
            if (this.noteRateLimit(bot, error)) return false;
            parseError(error, `Failed to execute sendMessage (html) for bot ${bot.username}`, false);
            return false;
        }
    }

    async sendPhotoByBotId(botId: string, photo: string | Buffer, options?: PhotoOptions): Promise<boolean> {
        const bot = await this.getBotById(botId);
        const success = await this.executeSendMedia(bot, 'sendPhoto', photo, options);
        if (success) {
            await this.updateBotStats(botId, 'photosSent', bot);
        }
        return success;
    }

    async sendVideoByBotId(botId: string, video: string | Buffer, options?: VideoOptions): Promise<boolean> {
        const bot = await this.getBotById(botId);
        const success = await this.executeSendMedia(bot, 'sendVideo', video, options);
        if (success) {
            await this.updateBotStats(botId, 'videosSent', bot);
        }
        return success;
    }

    async sendAudioByBotId(botId: string, audio: string | Buffer, options?: AudioOptions): Promise<boolean> {
        const bot = await this.getBotById(botId);
        const success = await this.executeSendMedia(bot, 'sendAudio', audio, options);
        if (success) {
            await this.updateBotStats(botId, 'audiosSent', bot);
        }
        return success;
    }

    async sendDocumentByBotId(botId: string, document: string | Buffer, options?: DocumentOptions): Promise<boolean> {
        const bot = await this.getBotById(botId);
        const success = await this.executeSendMedia(bot, 'sendDocument', document, options);
        if (success) {
            await this.updateBotStats(botId, 'documentsSent', bot);
        }
        return success;
    }

    async sendVoiceByBotId(botId: string, voice: string | Buffer, options?: VoiceOptions): Promise<boolean> {
        const bot = await this.getBotById(botId);
        const success = await this.executeSendMedia(bot, 'sendVoice', voice, options);
        if (success) {
            await this.updateBotStats(botId, 'voicesSent', bot);
        }
        return success;
    }

    async sendAnimationByBotId(botId: string, animation: string | Buffer, options?: AnimationOptions): Promise<boolean> {
        const bot = await this.getBotById(botId);
        const success = await this.executeSendMedia(bot, 'sendAnimation', animation, options);
        if (success) {
            await this.updateBotStats(botId, 'animationsSent', bot);
        }
        return success;
    }

    async sendStickerByBotId(botId: string, sticker: string | Buffer, options?: StickerOptions): Promise<boolean> {
        const bot = await this.getBotById(botId);
        const success = await this.executeSendMedia(bot, 'sendSticker', sticker, options);
        if (success) {
            await this.updateBotStats(botId, 'stickersSent', bot);
        }
        return success;
    }

    async sendMediaGroupByBotId(botId: string, media: MediaGroupItem[], options?: MediaGroupOptions): Promise<boolean> {
        const bot = await this.getBotById(botId);
        const success = await this.executeSendMediaGroup(bot, media, options);
        if (success) {
            await this.updateBotStats(botId, 'mediaGroupsSent', bot);
        }
        return success;
    }

    /** Rich-message HTML for this notice. */
    private richMessageHtml(message: RichNotificationInput, allowServiceName: boolean): string {
        const source = message.source ?? (allowServiceName ? process.env.clientId ?? '' : '');
        return formatRichMessageHtml(message, { prefix: source || undefined });
    }

    /** Classic sendMessage body: the fallback when Telegram refuses the rich payload. */
    private classicMessageBody(bot: BotDocument, message: RichNotificationInput, options: SendMessageOptions | undefined, allowServiceName: boolean): Record<string, unknown> {
        return {
            chat_id: bot.channelId,
            text: formatClassicNotificationHtml(message, allowServiceName ? process.env.clientId : undefined),
            parse_mode: 'HTML',
            disable_notification: options?.disableNotification,
            reply_to_message_id: options?.replyToMessageId,
            allow_sending_without_reply: options?.allowSendingWithoutReply,
            protect_content: options?.protectContent,
            reply_markup: notificationKeyboard(message),
        };
    }

    private async executeSendMessage(bot: BotDocument, text: RichNotificationInput, options?: SendMessageOptions, allowServiceName: boolean = true): Promise<boolean> {
        if (!this.isSelectable(bot)) {
            console.warn(`[BotHealth] refused direct send through non-verified bot @${bot.username}`);
            return false;
        }
        const body: Record<string, unknown> = {
            chat_id: bot.channelId,
            rich_message: { html: this.richMessageHtml(text, allowServiceName) },
        };
        const keyboard = notificationKeyboard(text);
        if (keyboard) body.reply_markup = keyboard;
        if (options?.disableNotification) body.disable_notification = true;
        if (options?.protectContent) body.protect_content = true;
        if (options?.replyToMessageId) {
            body.reply_parameters = { message_id: options.replyToMessageId, allow_sending_without_reply: options.allowSendingWithoutReply === true };
        }
        try {
            const response = await axios.post(`https://api.telegram.org/bot${bot.token}/sendRichMessage`, body, { timeout: 15000 });
            if (response.data?.ok !== true) {
                console.error(`Telegram API error for sendRichMessage with bot ${bot.username}:`, response.data?.description);
            }
            return response.data?.ok === true;
        } catch (error) {
            if (this.noteUnreachableSend(bot, error)) return false;
            if (this.noteRateLimit(bot, error)) return false;
            const status = Number((error as { response?: { status?: number } })?.response?.status);
            // Only a refused payload (400/404) is resent classically with the same bot; rate limits (429)
            // trigger a category cooldown above, and network errors stay a single attempt.
            if (status !== 400 && status !== 404) {
                parseError(error, `Failed to execute sendRichMessage for bot ${bot.username}`, false);
                return false;
            }
            console.warn(`[BotRich] sendRichMessage refused for bot ${bot.username} (${status}); falling back to sendMessage`);
        }
        try {
            const response = await axios.post(
                `https://api.telegram.org/bot${bot.token}/sendMessage`,
                this.classicMessageBody(bot, text, options, allowServiceName),
                { timeout: 15000 }
            );
            if (!response.data?.ok) {
                console.error(`Telegram API error for sendMessage with bot ${bot.username}:`, response.data.description);
            }
            return response.data?.ok === true;
        } catch (error) {
            if (this.noteUnreachableSend(bot, error)) return false;
            if (this.noteRateLimit(bot, error)) return false;
            parseError(error, `Failed to execute sendMessage for bot ${bot.username}`, false);
            return false;
        }
    }

    private async executeSendMedia(bot: BotDocument, method: string, media: Buffer | string, options: any = {}): Promise<boolean> {
        if (!this.isSelectable(bot)) {
            console.warn(`[BotHealth] refused direct ${method} through non-verified bot @${bot.username}`);
            return false;
        }
        const formData = new FormData();
        formData.append('chat_id', bot.channelId);

        const mediaField = method.replace('send', '').toLowerCase();
        if (Buffer.isBuffer(media)) {
            formData.append(mediaField, media, `${mediaField}.${this.getDefaultExtension(mediaField)}`);
        } else {
            formData.append(mediaField, media);
        }

        if (options.caption) {
            formData.append('caption', `${process.env.clientId}\n${options.caption}`);
        }
        if (options.parseMode) formData.append('parse_mode', options.parseMode);
        if (options.disableNotification) formData.append('disable_notification', 'true');
        if (options.replyToMessageId) formData.append('reply_to_message_id', options.replyToMessageId.toString());
        if (options.allowSendingWithoutReply) formData.append('allow_sending_without_reply', 'true');
        if (options.protectContent) formData.append('protect_content', 'true');
        if (options.hasSpoiler) formData.append('has_spoiler', 'true');

        this.addMethodSpecificOptions(method, options, formData);

        try {
            const response = await axios.post(
                `https://api.telegram.org/bot${bot.token}/${method}`,
                formData,
                { timeout: 30000, headers: formData.getHeaders() }
            );
            if (!response.data?.ok) {
                console.error(`Telegram API error for ${method} with bot ${bot.username}:`, response.data.description);
            }
            return response.data?.ok === true;
        } catch (error) {
            if (this.noteUnreachableSend(bot, error)) return false;
            if (this.noteRateLimit(bot, error)) return false;
            parseError(error, `Failed to execute ${method} for bot ${bot.username}`, false);
            return false;
        }
    }

    private async executeSendMediaGroup(bot: BotDocument, media: MediaGroupItem[], options?: MediaGroupOptions): Promise<boolean> {
        if (!this.isSelectable(bot)) {
            console.warn(`[BotHealth] refused direct sendMediaGroup through non-verified bot @${bot.username}`);
            return false;
        }
        const formData = new FormData();
        formData.append('chat_id', bot.channelId);

        const mediaArray = media.map((item, i) => {
            const mediaObj: any = {
                type: item.type,
                media: Buffer.isBuffer(item.media) ? `attach://file${i}` : item.media,
            };
            if (item.caption) mediaObj.caption = `${process.env.clientId}\n${item.caption}`;
            if (item.parseMode) mediaObj.parse_mode = item.parseMode;
            if (item.hasSpoiler) mediaObj.has_spoiler = true;
            if (item.type === 'video') {
                if (item.duration) mediaObj.duration = item.duration;
                if (item.width) mediaObj.width = item.width;
                if (item.height) mediaObj.height = item.height;
                if (item.supportsStreaming) mediaObj.supports_streaming = true;
            }
            if (item.type === 'audio') {
                if (item.duration) mediaObj.duration = item.duration;
                if (item.performer) mediaObj.performer = item.performer;
                if (item.title) mediaObj.title = item.title;
            }
            if (Buffer.isBuffer(item.media)) {
                const filename = item.extension ? `file${i}.${item.extension}` : `file${i}.${this.getDefaultExtension(item.type)}`;
                formData.append(`file${i}`, item.media, filename);
            }
            if (item.thumbnail && Buffer.isBuffer(item.thumbnail)) {
                mediaObj.thumbnail = `attach://thumb${i}`;
                formData.append(`thumb${i}`, item.thumbnail, `thumb${i}.jpg`);
            }
            return mediaObj;
        });

        formData.append('media', JSON.stringify(mediaArray));
        if (options) {
            if (options.disableNotification) formData.append('disable_notification', 'true');
            if (options.replyToMessageId) formData.append('reply_to_message_id', options.replyToMessageId.toString());
            if (options.allowSendingWithoutReply) formData.append('allow_sending_without_reply', 'true');
            if (options.protectContent) formData.append('protect_content', 'true');
        }

        try {
            const response = await axios.post(
                `https://api.telegram.org/bot${bot.token}/sendMediaGroup`,
                formData,
                { timeout: 30000, headers: formData.getHeaders() }
            );
            if (!response.data?.ok) {
                console.error(`Telegram API error for sendMediaGroup with bot ${bot.username}:`, response.data.description);
            }
            return response.data?.ok === true;
        } catch (error) {
            if (this.noteUnreachableSend(bot, error)) return false;
            if (this.noteRateLimit(bot, error)) return false;
            parseError(error, `Failed to execute sendMediaGroup for bot ${bot.username}`, false);
            return false;
        }
    }

    private async fetchUsername(token: string): Promise<string> {
        if (!token || typeof token !== 'string' || token.length < 10) {
            return '';
        }

        try {
            const res = await axios.get(`https://api.telegram.org/bot${token}/getMe`, {
                timeout: 10000
            });
            return res.data?.ok ? res.data.result.username : '';
        } catch (error) {
            console.error('Error fetching bot username with provided token:', error);
            parseError(error, 'Failed fetching bot username:', false);
            return '';
        }
    }

    private async updateBotStats(botId: string, statField: keyof Bot['stats'], bot: BotDocument): Promise<void> {
        // Update in-memory bot stats
        const updatedBot = {
            ...bot,
            stats: {
                ...bot.stats,
                [statField]: bot.stats[statField] + 1,
            },
            lastUsed: new Date(),
        };

        // Update bot cache
        this.cache.set(`bot:${botId}`, updatedBot);

        // Update category cache
        const cachedBots = this.cache.get<BotDocument[]>(`category:${bot.category}`) || [];
        const updatedBots = cachedBots
            .map(b => b._id.toString() === botId ? updatedBot : b)
            .sort((a, b) => new Date(a.lastUsed).getTime() - new Date(b.lastUsed).getTime());
        this.cache.set(`category:${bot.category}`, updatedBots);

        // Add to pending stats updates
        const pendingStats = this.cache.get<Record<string, Partial<Bot['stats'] & { lastUsed?: Date }>>>('pendingStats') || {};
        pendingStats[botId] = pendingStats[botId] || {};
        pendingStats[botId][statField] = (pendingStats[botId][statField] || 0) + 1;
        pendingStats[botId].lastUsed = updatedBot.lastUsed;

        this.cache.set('pendingStats', pendingStats);

        // Flush immediately if too many pending updates
        if (Object.keys(pendingStats).length >= this.maxPendingUpdates) {
            await this.flushPendingStats();
        }
    }

    private getDefaultExtension(type: string): string {
        switch (type) {
            case 'photo': return 'jpg';
            case 'video': return 'mp4';
            case 'audio': return 'mp3';
            case 'document': return 'bin';
            default: return 'dat';
        }
    }

    private addMethodSpecificOptions(method: string, options: any, formData: FormData): void {
        if (method === 'sendVideo' || method === 'sendAnimation') {
            if (options.duration) formData.append('duration', options.duration.toString());
            if (options.width) formData.append('width', options.width.toString());
            if (options.height) formData.append('height', options.height.toString());
            if (options.supportsStreaming) formData.append('supports_streaming', 'true');
        }
        if (method === 'sendAudio') {
            if (options.duration) formData.append('duration', options.duration.toString());
            if (options.performer) formData.append('performer', options.performer);
            if (options.title) formData.append('title', options.title);
        }
        if (options.thumbnail) {
            if (Buffer.isBuffer(options.thumbnail)) {
                formData.append('thumbnail', options.thumbnail, 'thumbnail.jpg');
            } else {
                formData.append('thumbnail', options.thumbnail);
            }
        }
        if (method === 'sendDocument' && options.disableContentTypeDetection) {
            formData.append('disable_content_type_detection', 'true');
        }
        if (method === 'sendVoice' || method === 'sendVideoNote') {
            if (options.duration) formData.append('duration', options.duration.toString());
        }
        if (method === 'sendVideoNote' && options.length) {
            formData.append('length', options.length.toString());
        }
        if (method === 'sendSticker' && options.emoji) {
            formData.append('emoji', options.emoji);
        }
    }

    async getBotStatsByCategory(category: ChannelCategory): Promise<any> {
        const cacheKey = `stats:${category}`;
        const cachedStats = this.cache.get<any>(cacheKey);
        if (cachedStats) {
            return cachedStats;
        }
        console.warn(`Cache miss for stats: ${category}`);
        const stats = await this.botModel.aggregate([
            { $match: { category } },
            {
                $group: {
                    _id: '$category',
                    totalBots: { $sum: 1 },
                    totalMessagesSent: { $sum: '$stats.messagesSent' },
                    totalPhotosSent: { $sum: '$stats.photosSent' },
                    totalVideosSent: { $sum: '$stats.videosSent' },
                    totalDocumentsSent: { $sum: '$stats.documentsSent' },
                    totalAudiosSent: { $sum: '$stats.audiosSent' },
                    totalMediaGroupsSent: { $sum: '$stats.mediaGroupsSent' },
                    // avgFailedAttempts removed (batch 5, 2026-11-21): no bot doc carries failedAttempts and no caller read it.
                }
            }
        ]);
        const result = stats[0] || { _id: category, totalBots: 0 };
        this.cache.set(cacheKey, result);
        return result;
    }

    // ════════════════════════════════════════════════════════════
    // Bot health check + auto-replacement (BotFather)
    // ════════════════════════════════════════════════════════════

    private readonly BOT_TOKEN_REGEX = /^\d+:[A-Za-z0-9_-]+$/;
    private sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

    /**
     * Human-paced delay: a randomized gap so privileged actions (promoting a bot to admin via
     * a manager account) never look like a scripted burst — bursts are what trip Telegram's
     * anti-abuse. A short 10–20s jitter is enough to avoid a scripted-burst pattern while keeping
     * a run responsive (the per-run replacement/top-up caps already bound total volume).
     */
    private humanDelay(minMs = 10_000, maxMs = 20_000): Promise<void> {
        const jitter = minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs));
        return this.sleep(jitter);
    }

    /** True if an error looks like a Telegram rate-limit / spam-guard signal — abort on these. */
    private isFloodSignal(err: any): boolean {
        // GramJS surfaces flood info variously (.message, .errorMessage, .code) — check all.
        const m = [err?.message, err?.errorMessage, err?.code, String(err || '')].filter(Boolean).join(' ').toLowerCase();
        return /flood|too many|rate.?limit|spam|420|peer_flood|slowmode/.test(m);
    }

    /**
     * Live-validate a token via getMe.
     *   'alive'     — HTTP 200, ok:true
     *   'dead'      — HTTP 401/403/404 (token revoked, bot blocked/deleted, or invalid) — disable
     *   'unknown'   — timeout / 5xx / 429 / network / any other — DO NOT disable (transient)
     * We deliberately keep 429 (rate limit) and 5xx (Telegram-side) as 'unknown' so a transient
     * blip never retires a live bot; only client-side permanent auth failures count as dead.
     */
    private async checkBotToken(token: string): Promise<TokenCheckResult> {
        try {
            const res = await axios.get(`https://api.telegram.org/bot${token}/getMe`, { timeout: 12000 });
            return res.data?.ok === true ? { verdict: 'alive', status: res.status } : { verdict: 'unknown', status: res.status };
        } catch (error: any) {
            const status = error?.response?.status;
            if (status === 401 || status === 403 || status === 404) return { verdict: 'dead', status };
            return { verdict: 'unknown', status };
        }
    }

    /**
     * Probe whether a bot can actually reach its target CHANNEL via getChat.
     *   'alive'   — getChat ok:true (channel exists and this bot is a member).
     *   'dead'    — 400 "chat not found" / 403 "bot is not a member"/"kicked" — the channel is
     *               unreachable for this bot; sends will silently no-op.
     *   'unknown' — timeout / 5xx / 429 / network — transient, do NOT treat as dead.
     * getMe proves only the TOKEN is alive; this proves the CHANNEL is postable. The gap between
     * the two is exactly what let the FailedPayments channel sit dead unnoticed.
     */
    private async probeChannelAlive(token: string, channelId: string): Promise<'alive' | 'dead' | 'unknown'> {
        try {
            const res = await axios.get(`https://api.telegram.org/bot${token}/getChat`, {
                params: { chat_id: channelId }, timeout: 12000,
            });
            return res.data?.ok === true ? 'alive' : 'unknown';
        } catch (error: any) {
            const status = error?.response?.status;
            const desc = String(error?.response?.data?.description || '').toLowerCase();
            if (status === 400 && desc.includes('chat not found')) return 'dead';
            if (status === 403 && (desc.includes('not a member') || desc.includes('kicked') || desc.includes('bot was blocked'))) return 'dead';
            if (status === 400 || status === 404) return 'dead';
            return 'unknown';
        }
    }

    /**
     * Daily job: validate every bot, mark 401s inactive, and conservatively replace
     * dead bots via BotFather using a random healthy user account. Title = category,
     * description = "<creatorMobile> @<creatorUsername>". New bot is added to the dead
     * bot's channel as admin (via an admin account resolved from the channel).
     */
    async validateAndReplaceBots(options: BotHealthRunOptions = {}): Promise<BotHealthRunResult> {
        const empty = (failure: string): BotHealthRunResult => ({
            checked: 0, alive: 0, dead: 0, unknown: 0, replaced: 0, toppedUp: 0,
            failures: [failure], dryRun: Boolean(options.dryRun), proposedActions: [], deadChannels: [],
        });
        // Per-process guard: catches same-pod overlap (scheduled tick + a manual endpoint call).
        if (this.replaceInProgress) {
            console.warn('[BotHealth] validateAndReplaceBots already running on this pod — skipping');
            return empty('already running (this pod)');
        }
        this.replaceInProgress = true;
        const failures: string[] = [];
        const proposedActions: string[] = [];
        let alive = 0, dead = 0, unknown = 0, replaced = 0;
        const deadBots: DeadBotInfo[] = [];
        // category::channelId -> getChat verdicts of its active bots, for the dead-channel canary.
        const channelReach = new Map<string, { category: string; channelId: string; alive: number; dead: number }>();
        let creationBudget = this.maxBotCreationsPerRun;
        let stopPrivilegedWork = false;
        try {
            if (!options.dryRun) await this.migrateLegacyLifecycle();
            const bots = await this.botModel.find().lean().exec();
            for (const bot of bots) {
                const check = await this.checkBotToken(bot.token);
                const lifecycle = this.lifecycleOf(bot);
                if (check.verdict === 'alive') {
                    alive++;
                    // Only an explicitly token-retired record may recover from getMe. A pending
                    // channel-admin record stays pending until membership is separately proved.
                    if (lifecycle === 'dead_token') {
                        proposedActions.push(`recover @${bot.username} from dead_token after live getMe`);
                        if (!options.dryRun) {
                            await this.botModel.updateOne({ _id: bot._id, lifecycle: 'dead_token' }, {
                                $set: { lifecycle: 'active_verified', lifecycleReason: 'token recovered by getMe', lifecycleUpdatedAt: new Date(), status: 'active', lastValidatedAt: new Date(), repairAttempts: 0 },
                                $unset: { deadAt: '', deadReason: '', deadStatus: '', nextRepairAt: '' },
                            }).exec();
                        }
                    } else if (!options.dryRun) {
                        await this.botModel.updateOne({ _id: bot._id }, { $set: { lastValidatedAt: new Date() } }).exec();
                    }
                    // getMe proves the token, not channel access. Every active bot is probed (2026-10-17: 8 bots
                    // were active_verified but removed from their channel, e.g. SAVED_MESSAGES 3/3), and one that
                    // cannot reach its channel goes back to pending_admin so reconcile re-adds it as admin.
                    const sendsNow = lifecycle === 'active_verified' || lifecycle === 'dead_token';
                    if (sendsNow && bot.channelId) {
                        await this.sleep(1200);
                        const reach = await this.probeReachAndDemote(bot, Boolean(options.dryRun), proposedActions);
                        const key = `${bot.category}::${bot.channelId}`;
                        const tally = channelReach.get(key) ?? { category: String(bot.category), channelId: bot.channelId, alive: 0, dead: 0 };
                        if (reach === 'alive') tally.alive++;
                        if (reach === 'dead') tally.dead++;
                        channelReach.set(key, tally);
                    }
                } else if (check.verdict === 'dead') {
                    dead++;
                    if (lifecycle !== 'dead_token') {
                        proposedActions.push(`retire @${bot.username} as dead_token (getMe ${check.status})`);
                        if (!options.dryRun) {
                            await this.botModel.updateOne({ _id: bot._id }, {
                                $set: { lifecycle: 'dead_token', lifecycleReason: `getMe ${check.status} permanent token failure`, lifecycleUpdatedAt: new Date(), status: 'inactive', deadReason: `getMe ${check.status} permanent token failure`, deadStatus: check.status, deadAt: new Date() },
                                $unset: { nextRepairAt: '' },
                            }).exec();
                            this.evictBotFromSendCache(bot);
                        }
                        console.warn(`[BotHealth] marked dead: @${bot.username} (${bot.category})`);
                    }
                    deadBots.push({ username: bot.username, category: bot.category, channelId: bot.channelId, token: bot.token, lifecycle });
                } else {
                    unknown++;
                    const attempts = (bot.repairAttempts || 0) + 1;
                    proposedActions.push(`retry token validation for @${bot.username} after transient ${check.status || 'network'} failure`);
                    if (!options.dryRun) {
                        await this.botModel.updateOne({ _id: bot._id }, { $set: { nextRepairAt: this.nextRepairDate(attempts) } }).exec();
                    }
                }
                await this.sleep(1200); // space getMe calls to avoid Telegram rate-limits
            }

            if (!options.dryRun) await this.refreshBotCache();

            // Per-run cache of channel controllability (channelId -> admin mobile | null). Shared by
            // reconcile + top-up so resolveChannelAdminMobile (Telegram admin-list scans) runs at
            // most once per channel per run, and both paths make the SAME create/skip decision.
            const controllability = new Map<string, string | null>();

            const pendingRepair = await this.reconcilePendingAdminBots(options, controllability);
            failures.push(...pendingRepair.failures);
            proposedActions.push(...pendingRepair.proposedActions);
            stopPrivilegedWork = pendingRepair.stopPrivilegedWork;

            // Retire only permanently dead tokens. Replacement and top-up consume the same
            // single creation budget, and any flood/spam signal stops all remaining work.
            for (const deadBot of deadBots) {
                if (creationBudget <= 0 || stopPrivilegedWork) break;
                try {
                    // A retired row (e.g. the 4 manual_attention CLIENT_UPDATES rows left on the old channel) is a
                    // record, not a live slot: never replaced. The top-up keeps the category at its floor.
                    if (deadBot.lifecycle && NEVER_REPLACED_LIFECYCLES.has(deadBot.lifecycle)) {
                        console.log(`[BotHealth] kind=replace_skipped reason=retired lifecycle=${deadBot.lifecycle} category=${deadBot.category} bot=@${deadBot.username} channel=${deadBot.channelId}`);
                        continue;
                    }
                    // Mint into the category's current channel (same source as the top-up), never blindly into the
                    // dead bot's: a category that moved channel keeps old rows on the old one.
                    const categoryBots = await this.botModel.find({ category: deadBot.category }).lean().exec();
                    const channelId = this.categoryTopUpChannelId(deadBot.category, categoryBots);
                    if (!channelId) {
                        console.log(`[BotHealth] kind=replace_skipped reason=no_channel category=${deadBot.category} bot=@${deadBot.username}`);
                        continue;
                    }
                    const pendingRights = this.rightsBlockedPending(categoryBots, channelId);
                    if (pendingRights > 0) {
                        const note = this.noteMintSkippedPendingRights('replace', deadBot.category, channelId, pendingRights, deadBot.username);
                        if (!failures.includes(note)) failures.push(note);
                        continue;
                    }
                    if (channelId !== deadBot.channelId) {
                        console.log(`[BotHealth] kind=replace_channel category=${deadBot.category} bot=@${deadBot.username} from=${deadBot.channelId} to=${channelId}`);
                    }
                    proposedActions.push(`replace dead @${deadBot.username} in ${deadBot.category}`);
                    creationBudget--;
                    if (!options.dryRun) {
                        const newBot = await this.replaceDeadBot({ ...deadBot, channelId });
                        if (newBot) replaced++;
                    }
                } catch (err: any) {
                    const msg = `replace @${deadBot.username} (${deadBot.category}): ${err?.message || err}`;
                    failures.push(msg);
                    parseError(err, `[BotHealth] ${msg}`, true);
                    if (this.isFloodSignal(err)) {
                        failures.push('flood/spam signal — aborting all remaining repair work this run');
                        stopPrivilegedWork = true;
                        break;
                    }
                }
            }

            // Redundancy top-up: after replacing dead bots, ensure every category still has at
            // least minHealthyBotsPerCategory live bots (so one death never leaves a channel dark).
            let toppedUp = 0;
            if (!stopPrivilegedWork && creationBudget > 0) {
                try {
                    const topUp = await this.topUpCategoriesToMinHealthy(creationBudget, options.dryRun, controllability);
                    toppedUp = topUp.toppedUp;
                    creationBudget -= topUp.creationAttempts;
                    failures.push(...topUp.topUpFailures);
                    proposedActions.push(...topUp.proposedActions);
                    stopPrivilegedWork = topUp.stopPrivilegedWork;
                } catch (err: any) {
                    const msg = `top-up pass failed: ${err?.message || err}`;
                    failures.push(msg);
                    parseError(err, `[BotHealth] ${msg}`, false);
                }
            }

            // Per-channel repair admins: at most ONE channel per run, never after a flood signal.
            let managerCoverage: string | undefined;
            if (!stopPrivilegedWork) {
                try {
                    const mgr = await this.ensureManagerCoverage(Boolean(options.dryRun));
                    failures.push(...mgr.failures);
                    proposedActions.push(...mgr.proposedActions);
                    stopPrivilegedWork = mgr.stopPrivilegedWork;
                    managerCoverage = mgr.coverage;
                } catch (err: any) {
                    const msg = `manager coverage step failed: ${err?.message || err}`;
                    failures.push(msg);
                    parseError(err, `[BotHealth] ${msg}`, false);
                }
            }

            // Canary: a channel none of its active bots can reach is dead (deleted, or every bot removed).
            // A single unreachable bot is a bot problem (demoted above), not a dead channel.
            const deadChannels: string[] = [];
            for (const { category, channelId, alive, dead } of channelReach.values()) {
                if (alive > 0 || dead === 0) continue;
                deadChannels.push(`${category} (channel ${channelId})`);
                // Independent-of-Telegram trace: if the dead channel IS the alert channel, the
                // health-summary send will also fail — this stderr line is the only surviving signal.
                console.error(JSON.stringify({ event: 'dead_channel_detected', category, channelId }));
            }
            for (const dc of deadChannels) failures.push(`DEAD CHANNEL: ${dc} — sends silently no-op; repair/rotate the channel`);

            // Admin coverage (Bot API, read-only): can we still repair each channel ourselves?
            const adminCoverage = await this.auditAdminCoverage();
            for (const c of adminCoverage) {
                if (c.repairAdmins === 0) failures.push(`NO REPAIR ADMIN: ${c.category} (channel ${c.channelId}) — none of our accounts can add bots; make a manager account admin with Add Admins`);
            }
            const singleAdmin = adminCoverage.filter(c => c.repairAdmins === 1).map(c => c.category);

            if (!options.dryRun) {
                await this.sendHealthSummary({ checked: bots.length, alive, dead, unknown, replaced, toppedUp, deadRemaining: deadBots.length - replaced, failures, singleAdmin, managerCoverage });
            }
            return { checked: bots.length, alive, dead, unknown, replaced, toppedUp, failures, dryRun: Boolean(options.dryRun), proposedActions, deadChannels, adminCoverage, managerCoverage };
        } finally {
            this.replaceInProgress = false;
        }
    }

    /**
     * Promote EXISTING pending-admin bots only: no token sweep, no BotFather creation/top-up. Same
     * human-paced, flood-aborting, verify-after-add path as the daily job; bounded per call.
     */
    async reconcilePendingAdminBotsNow(options: BotHealthRunOptions = {}): Promise<{ failures: string[]; proposedActions: string[]; dryRun: boolean }> {
        if (this.replaceInProgress) {
            return { failures: ['already running (this pod)'], proposedActions: [], dryRun: Boolean(options.dryRun) };
        }
        this.replaceInProgress = true;
        try {
            const res = await this.reconcilePendingAdminBots(options, new Map());
            console.log(`[BotHealth] reconcile-pending done dryRun=${Boolean(options.dryRun)} actions=${JSON.stringify(res.proposedActions)} failures=${JSON.stringify(res.failures)}`);
            return { failures: res.failures, proposedActions: res.proposedActions, dryRun: Boolean(options.dryRun) };
        } finally {
            this.replaceInProgress = false;
        }
    }

    /** Reconcile pending bot records without treating a valid token as proof of channel access. */
    private async reconcilePendingAdminBots(options: BotHealthRunOptions, controllability: Map<string, string | null>): Promise<{ failures: string[]; proposedActions: string[]; stopPrivilegedWork: boolean }> {
        const failures: string[] = [];
        const proposedActions: string[] = [];
        const now = new Date();
        let stopPrivilegedWork = false;
        const requested = Number(options.pendingLimit ?? this.maxPendingAdminRepairsPerRun);
        const pendingLimit = Number.isFinite(requested) ? Math.min(Math.max(1, Math.floor(requested)), 10) : this.maxPendingAdminRepairsPerRun;
        if (options.pendingCategory !== undefined && typeof options.pendingCategory !== 'string') {
            throw new Error('pendingCategory must be a string');
        }
        const due = await this.botModel
            .find({
                lifecycle: 'pending_admin',
                ...(options.pendingCategory ? { category: options.pendingCategory } : {}),
                $or: [{ nextRepairAt: { $exists: false } }, { nextRepairAt: { $lte: now } }],
            })
            .sort({ nextRepairAt: 1, createdAt: 1 })
            .limit(500)
            .lean()
            .exec();
        // Neediest category first (fewest bots able to send), then the longest-waiting bot: a category down to
        // its last bot is repaired before spare capacity elsewhere.
        const liveByCategory = new Map<string, number>();
        for (const b of await this.botModel.find({}, { category: 1, lifecycle: 1, status: 1 }).lean().exec()) {
            if (this.isSelectable(b)) liveByCategory.set(String(b.category), (liveByCategory.get(String(b.category)) || 0) + 1);
        }
        const pending = due
            .map((bot, order) => ({ bot, order, live: liveByCategory.get(String(bot.category)) || 0 }))
            .sort((a, b) => a.live - b.live || a.order - b.order)
            .map(entry => entry.bot);

        // pendingLimit counts handled rows only. Rows skipped for an uncontrollable channel do not use a slot,
        // so they cannot starve other categories (2026-11-28: 3 SAVED_MESSAGES rows blocked 27 others nightly).
        let handled = 0;
        for (const bot of pending) {
            if (handled >= pendingLimit) break;
            const attempts = bot.repairAttempts || 0;
            if (attempts >= this.maxPendingAdminRepairAttempts) {
                handled++;
                proposedActions.push(`move @${bot.username} to manual_attention after ${attempts} failed admin repairs`);
                if (!options.dryRun) {
                    await this.botModel.updateOne({ _id: bot._id, lifecycle: 'pending_admin' }, {
                        $set: { lifecycle: 'manual_attention', lifecycleReason: 'channel-admin verification retry limit reached', lifecycleUpdatedAt: now, status: 'inactive' },
                        $unset: { nextRepairAt: '' },
                    }).exec();
                }
                continue;
            }
            if (options.dryRun) {
                // Dry-run validates tokens above, then reports the bounded reconciliation that a
                // real run would attempt. Do not connect accounts, query channel admins, trigger
                // fetchWithTimeout notifications, or perform any Telegram mutation (so the
                // controllability scan below is deliberately NOT run in dry-run).
                handled++;
                proposedActions.push(`reconcile pending-admin @${bot.username} in ${bot.channelId}`);
                continue;
            }
            // Skip bots whose channel is NOT controllable: re-adding can never succeed (no admin
            // account of ours), so retrying just hammers Telegram and burns the retry cap toward
            // manual_attention for a problem that isn't the bot's fault. Don't touch repairAttempts;
            // leave it pending so it auto-recovers once the channel is made controllable. The
            // top-up circuit-breaker raises the one alert. (Cache: at most one scan per channel/run.)
            if (!(await this.resolveChannelAdminCached(bot.channelId, controllability))) {
                proposedActions.push(`skip pending-admin @${bot.username}: channel ${bot.channelId} not controllable (no re-add possible)`);
                // Wait a day before checking this row again; repairAttempts stays unchanged.
                await this.botModel.updateOne({ _id: bot._id, lifecycle: 'pending_admin' }, {
                    $set: { nextRepairAt: new Date(now.getTime() + 24 * 60 * 60 * 1000) },
                }).exec();
                continue;
            }
            handled++;
            try {
                const info = await this.telegramService.getBotInfo(bot.token);
                const botId = String(info?.id || '');
                if (!botId) throw new Error('could not resolve pending bot id');
                const alreadyAdmin = await this.verifyBotIsChannelAdmin(bot.channelId, botId, bot.token);
                if (alreadyAdmin) {
                    proposedActions.push(`activate verified pending-admin @${bot.username}`);
                    if (!options.dryRun) {
                        await this.botModel.updateOne({ _id: bot._id, lifecycle: 'pending_admin' }, {
                            $set: { lifecycle: 'active_verified', lifecycleReason: 'channel-admin membership verified', lifecycleUpdatedAt: now, lastAdminVerifiedAt: now, status: 'active', repairAttempts: attempts },
                            $unset: { deadReason: '', nextRepairAt: '' },
                        }).exec();
                    }
                    continue;
                }

                proposedActions.push(`add/verify pending-admin @${bot.username} in ${bot.channelId}`);
                if (!options.dryRun) {
                    await this.addBotToChannelAsAdmin(bot.channelId, bot.token, bot.username);
                    if (!(await this.verifyBotIsChannelAdmin(bot.channelId, botId, bot.token))) {
                        throw new Error('post-add verification failed: bot is not listed as a channel admin');
                    }
                    await this.botModel.updateOne({ _id: bot._id, lifecycle: 'pending_admin' }, {
                        $set: { lifecycle: 'active_verified', lifecycleReason: 'channel-admin membership verified', lifecycleUpdatedAt: new Date(), lastAdminVerifiedAt: new Date(), status: 'active', repairAttempts: attempts },
                        $unset: { deadReason: '', nextRepairAt: '' },
                    }).exec();
                }
            } catch (err: any) {
                const nextAttempts = attempts + 1;
                const msg = `pending-admin @${bot.username}: ${err?.message || err}`;
                failures.push(msg);
                if (!options.dryRun) {
                    await this.botModel.updateOne({ _id: bot._id, lifecycle: 'pending_admin' }, {
                        $set: {
                            repairAttempts: nextAttempts,
                            lifecycleReason: `admin reconciliation failed: ${(err?.message || String(err)).slice(0, 180)}`,
                            lifecycleUpdatedAt: new Date(),
                            nextRepairAt: this.nextRepairDate(nextAttempts),
                            status: 'inactive',
                        },
                    }).exec();
                }
                if (this.isFloodSignal(err)) {
                    failures.push('flood/spam signal during pending-admin reconciliation — aborting remaining privileged work');
                    stopPrivilegedWork = true;
                    break;
                }
            }
        }
        if (!options.dryRun) await this.refreshBotCache();
        return { failures, proposedActions, stopPrivilegedWork };
    }

    /**
     * Provision ONE fresh bot for a category: random creator → BotFather create → persist inactive
     * → add to channel as admin → verify → activate. Returns the saved+active doc, or null if it
     * was created but couldn't be verified admin (left inactive; self-activates on a later run).
     * Shared by both dead-replacement and the min-healthy top-up so the create/add/verify logic
     * lives in exactly one place.
     */
    private async provisionBotForCategory(
        category: ChannelCategory,
        channelId: string,
        opts: { replacesUsername?: string } = {},
    ): Promise<{ saved: BotDocument; username: string; active: boolean }> {
        // 1. Get several random healthy creator candidates (NOT channel managers; foreign numbers
        //    preferred). We try them in order because any given account may be BotFather-restricted
        //    ("cannot create new bots") — we skip those and move to the next rather than failing.
        // One creator attempt per provision keeps the global creation budget meaningful. A
        // later run can choose a different healthy account after any non-flood failure.
        const candidates = await this.pickHealthyCreatorCandidates(1);
        if (candidates.length === 0) {
            throw new Error('no healthy user account available to create bot');
        }

        // 2. Create the bot via the existing BotFather automation, trying candidates until one works.
        //    Title = category; description = "<mobile> @<username>".
        const usernameSeed = `${category}`.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24); // BotFather appends _xxx_bot
        let creator: { mobile: string; username?: string | null; firstName?: string | null } | null = null;
        let botToken = '';
        let username = '';
        let lastErr: any = null;
        for (const cand of candidates) {
            const creatorHandle = cand.username ? `@${cand.username}` : (cand.firstName || 'unknown');
            const description = `${cand.mobile} ${creatorHandle}`.slice(0, 512);
            try {
                const res = await this.telegramService.createBot(cand.mobile, {
                    name: `${category}`,
                    username: usernameSeed,
                    description,
                    aboutText: description,
                });
                if (res?.botToken && this.BOT_TOKEN_REGEX.test(res.botToken)) {
                    creator = cand;
                    botToken = res.botToken;
                    username = res.username;
                    break;
                }
                lastErr = new Error('BotFather did not return a valid token');
            } catch (err: any) {
                lastErr = err;
                const msg = err?.message || String(err);
                // Account is BotFather-restricted → skip to the next candidate.
                if (/BOTFATHER_CANNOT_CREATE|cannot create new bots|too many attempts/i.test(msg)) {
                    console.warn(`[BotHealth] creator ${maskMobile(cand.mobile)} cannot create bots — trying next candidate`);
                    continue;
                }
                // Flood on the account → abort entirely (don't hammer more accounts).
                if (this.isFloodSignal(err) || /flood|peer_flood/i.test(msg)) {
                    throw err;
                }
                // Other error (e.g. dead session, sync issue) → try the next candidate.
                console.warn(`[BotHealth] createBot via ${maskMobile(cand.mobile)} failed (${msg.slice(0, 80)}) — trying next`);
                continue;
            }
        }
        if (!creator || !botToken) {
            throw lastErr || new Error('all creator candidates failed to create a bot');
        }
        const creatorHandle = creator.username ? `@${creator.username}` : (creator.firstName || 'unknown');
        const description = `${creator.mobile} ${creatorHandle}`.slice(0, 512);

        // 3. Persist as pending_admin in the initial write. There is never an active/selectable
        //    interval before the channel membership has been verified.
        const saved = await this.createBotRecord({
            token: botToken,
            category,
            channelId,
            description,
            lifecycle: 'pending_admin',
            lifecycleReason: 'awaiting channel-admin add',
            createdByMobile: creator.mobile,
            ...(opts.replacesUsername ? { replacedBotUsername: opts.replacesUsername } : {}),
        });

        // 4. Add the new bot to its channel as admin AND verify it. Only on verified success
        //    do we activate it. On failure it stays inactive (never selected) + we alert.
        try {
            const botId = await this.addBotToChannelAsAdmin(channelId, botToken, username);
            const verified = await this.verifyBotIsChannelAdmin(channelId, botId, botToken);
            if (!verified) {
                throw new Error('post-add verification failed: bot is not listed as an admin of the channel');
            }
            await this.botModel.updateOne(
                { _id: saved._id },
                { $set: { lifecycle: 'active_verified', lifecycleReason: 'channel-admin membership verified', lifecycleUpdatedAt: new Date(), lastAdminVerifiedAt: new Date(), status: 'active', lastValidatedAt: new Date(), repairAttempts: 0 }, $unset: { deadReason: '', nextRepairAt: '' } },
            ).exec();
            await this.refreshBotCache();
            console.log(`[BotHealth] provisioned @${username} (${category}) via ${maskMobile(creator.mobile)} — active`);
            return { saved, username, active: true };
        } catch (err: any) {
            parseError(err, `[BotHealth] created @${username} but failed to add/verify in channel ${channelId} — left INACTIVE`, false);
            await this.botModel.updateOne(
                { _id: saved._id, lifecycle: 'pending_admin' },
                { $set: { repairAttempts: 1, lifecycleReason: `admin setup failed: ${(err?.message || String(err)).slice(0, 180)}`, lifecycleUpdatedAt: new Date(), nextRepairAt: this.nextRepairDate(1), status: 'inactive' } },
            ).exec();
            await this.refreshBotCache();
            await this.notify({
                severity: 'warning',
                title: 'Bot unusable',
                summary: 'Left inactive. Add it as admin manually, then it self-activates on the next health check.',
                fields: [
                    { label: 'Category', value: category },
                    { label: 'New bot', value: `@${username}` },
                    { label: 'Channel', value: channelId },
                    { label: 'Reason', value: (err?.message || String(err)).substring(0, 120), code: false },
                ],
            });
            console.log(`[BotHealth] provisioned @${username} (${category}) — created but NOT yet admin (inactive)`);
            return { saved, username, active: false };
        }
    }

    /** Create a replacement bot via BotFather and add it to the dead bot's channel. */
    private async replaceDeadBot(deadBot: DeadBotInfo): Promise<BotDocument | null> {
        const { saved, active } = await this.provisionBotForCategory(deadBot.category, deadBot.channelId, {
            replacesUsername: deadBot.username,
        });
        if (!active) {
            // Created but not verified admin — do NOT delete the old dead doc yet (keep the record)
            // and do NOT count it as a successful replacement.
            return null;
        }
        // Remove the OLD dead bot doc now that a verified replacement is live — otherwise stale
        // dead rows accumulate forever and keep inflating each run's dead count.
        try { await this.botModel.deleteOne({ token: deadBot.token }).exec(); } catch { /* non-fatal */ }
        console.log(`[BotHealth] replaced dead @${deadBot.username} (${deadBot.category}) — active`);
        return saved;
    }

    /**
     * REUSE-FIRST: before minting a new bot, try to (re)activate an existing bot in the category
     * that has a LIVE token but isn't verified in the channel (pending_admin / manual_attention).
     * We accumulated dozens of such live-token bots (kicked from the channel) while the top-up
     * kept creating brand-new ones that hit the same wall — pure waste. Re-adding an existing live
     * bot is free (no BotFather budget) and idempotent. Returns the number reactivated (0..want).
     */
    private async reuseExistingBotsForCategory(
        category: ChannelCategory,
        channelId: string,
        want: number,
        dryRun: boolean,
        controllability: Map<string, string | null>,
    ): Promise<{ reused: number; proposedActions: string[]; stopPrivilegedWork: boolean }> {
        const proposedActions: string[] = [];
        if (want <= 0) return { reused: 0, proposedActions, stopPrivilegedWork: false };
        // Candidates: same category+channel, live-token-but-unverified (pending_admin/manual_attention).
        const candidates = await this.botModel.find({
            category,
            channelId,
            lifecycle: { $in: ['pending_admin', 'manual_attention'] },
        }).sort({ lastValidatedAt: -1, createdAt: -1 }).limit(want * 3).lean().exec();
        if (candidates.length === 0) return { reused: 0, proposedActions, stopPrivilegedWork: false };
        // Dry-run: report the reuse that a real run would attempt, WITHOUT the controllability
        // scan or any Telegram mutation (honor the no-Telegram dry-run contract).
        if (dryRun) {
            for (const bot of candidates.slice(0, want)) {
                proposedActions.push(`reuse live-token @${bot.username} (${category}) — would re-add to ${channelId} instead of creating`);
            }
            return { reused: Math.min(want, candidates.length), proposedActions, stopPrivilegedWork: false };
        }
        // Real run: reuse only makes sense on a CONTROLLABLE channel — if we can't add bots at all,
        // don't bother; the circuit-breaker handles the alert.
        if (!(await this.resolveChannelAdminCached(channelId, controllability))) {
            return { reused: 0, proposedActions, stopPrivilegedWork: false };
        }
        let reused = 0;
        for (const bot of candidates) {
            if (reused >= want) break;
            // Only reuse a bot whose token is actually alive (else it's genuinely dead → skip).
            const check = await this.checkBotToken(bot.token);
            if (check.verdict !== 'alive') continue;
            proposedActions.push(`reuse live-token @${bot.username} (${category}) — re-add to ${channelId} instead of creating`);
            try {
                const info = await this.telegramService.getBotInfo(bot.token);
                const botId = String(info?.id || '');
                if (!botId) continue;
                await this.addBotToChannelAsAdmin(channelId, bot.token, bot.username);
                if (!(await this.verifyBotIsChannelAdmin(channelId, botId, bot.token))) continue; // re-add didn't stick; leave as-is
                await this.botModel.updateOne({ _id: bot._id }, {
                    $set: { lifecycle: 'active_verified', lifecycleReason: 'reused: re-added to channel as admin', lifecycleUpdatedAt: new Date(), lastAdminVerifiedAt: new Date(), status: 'active', repairAttempts: 0 },
                    $unset: { deadReason: '', deadAt: '', nextRepairAt: '' },
                }).exec();
                reused++;
                console.log(`[BotHealth] REUSED @${bot.username} (${category}) — re-added to ${channelId} (no new bot created)`);
            } catch (err) {
                // A FLOOD/spam signal on the manager account means back off ALL privileged work this
                // run — don't keep re-adding more bots (that hammers a flooding account).
                if (this.isFloodSignal(err)) {
                    if (reused > 0 && !dryRun) await this.refreshBotCache();
                    return { reused, proposedActions, stopPrivilegedWork: true };
                }
                // Any other re-add failure: leave the bot as-is, try the next candidate.
            }
        }
        if (reused > 0 && !dryRun) await this.refreshBotCache();
        return { reused, proposedActions, stopPrivilegedWork: false };
    }

    /**
     * Per-run controllability cache: resolveChannelAdminMobile does Telegram admin-list scans
     * across viewer accounts (expensive + a mild footprint), and the same channel is checked by
     * both reconcile and top-up. Resolve it at most ONCE per channel per run. null = not
     * controllable by any of our accounts (bots can never be added → creation is futile).
     */
    private async resolveChannelAdminCached(channelId: string, cache: Map<string, string | null>): Promise<string | null> {
        if (cache.has(channelId)) return cache.get(channelId) ?? null;
        const admin = await this.resolveChannelAdminMobile(channelId).catch(() => null);
        cache.set(channelId, admin);
        return admin;
    }

    /**
     * Ensure every category holds at least `minHealthyBotsPerCategory` HEALTHY (active) bots.
     * Runs AFTER the dead-replacement pass so a just-revived/just-replaced bot counts. Provisions
     * fresh bots for any category below the floor, subject to the run's shared BotFather creation
     * budget (BotFather flood safety). Returns how many new bots were provisioned active.
     */
    private async topUpCategoriesToMinHealthy(
        creationBudget: number,
        dryRun: boolean,
        controllability: Map<string, string | null>,
    ): Promise<{ toppedUp: number; creationAttempts: number; topUpFailures: string[]; proposedActions: string[]; stopPrivilegedWork: boolean }> {
        const topUpFailures: string[] = [];
        const proposedActions: string[] = [];
        let toppedUp = 0;
        let creationAttempts = 0;
        let stopPrivilegedWork = false;
        // Re-read from DB (post replacement) grouped by category, counting only live (active) bots.
        const all = await this.botModel.find().lean().exec();
        const byCategory = all.reduce((acc, b) => {
            (acc[b.category] = acc[b.category] || []).push(b);
            return acc;
        }, {} as Record<string, BotDocument[]>);

        for (const [category, list] of Object.entries(byCategory)) {
            if (creationAttempts >= creationBudget) {
                topUpFailures.push(`global creation budget (${creationBudget}) reached — remaining low categories deferred to next run`);
                break;
            }
            const liveCount = list.filter(b => this.isSelectable(b)).length;
            const deficit = this.minHealthyBotsPerCategory - liveCount;
            if (deficit <= 0) continue;
            // channelId for the new bot(s): the channel the category's live bots post to. A category moved to a new
            // channel (CLIENT_UPDATES 2026-11-23) keeps its retired rows on the old one, so list[0] (the oldest doc)
            // would mint bots into the dead channel. Fall back to the newest doc when no bot is live.
            const channelId = this.categoryTopUpChannelId(category, list);
            if (!channelId) {
                topUpFailures.push(`${category}: below floor (${liveCount}/${this.minHealthyBotsPerCategory}) but no channelId known — skipped`);
                continue;
            }

            // REUSE-FIRST: satisfy the deficit from existing live-token bots (re-add to channel)
            // before spending any BotFather budget. Free, idempotent, and prevents the "create a
            // fresh bot that hits the same wall" waste (this incident: 20+ live bots, kept minting).
            const reuse = await this.reuseExistingBotsForCategory(category as ChannelCategory, channelId, deficit, dryRun, controllability);
            proposedActions.push(...reuse.proposedActions);
            if (reuse.stopPrivilegedWork) { stopPrivilegedWork = true; break; } // flood during reuse → abort run
            const remainingDeficit = deficit - reuse.reused;
            if (remainingDeficit <= 0) {
                if (reuse.reused > 0) console.log(`[BotHealth] ${category}: deficit met by REUSING ${reuse.reused} existing bot(s) — no creation`);
                continue;
            }
            // Re-read: reuse may have activated some of the pending rows.
            const pendingRights = this.rightsBlockedPending(await this.botModel.find({ category }).lean().exec(), channelId);
            if (pendingRights > 0) {
                topUpFailures.push(this.noteMintSkippedPendingRights('topup', category, channelId, pendingRights));
                continue;
            }

            // CIRCUIT-BREAKER: if the channel is NOT controllable (no account of ours is an admin,
            // so a bot can never be added), creating more bots is futile — every new one lands in
            // pending_admin and is abandoned (the root cause of the over-creation loop). Stop
            // creating for this category and alert for a one-time human fix instead of minting corpses.
            // Uses the per-run controllability cache (resolved at most once per channel). Skipped in
            // dry-run to honor the no-Telegram contract (the scan hits accounts) — dry-run just
            // reports the would-create below.
            if (!dryRun) {
                const adminMobile = await this.resolveChannelAdminCached(channelId, controllability);
                if (!adminMobile) {
                    const msg = `${category}: channel ${channelId} has NO controllable admin — NOT creating bots (would be abandoned). ${liveCount}/${this.minHealthyBotsPerCategory} live; ${reuse.reused} reused. Fix: make a manager account admin of the channel, or re-point the category to a controllable channel.`;
                    topUpFailures.push(msg);
                    await this.notify({
                        severity: 'warning',
                        title: 'Top-up blocked',
                        summary: 'Creation skipped to avoid orphan bots. Add a manager as channel admin, then bots self-heal.',
                        fields: [
                            { label: 'Category', value: category },
                            { label: 'Channel', value: channelId },
                            { label: 'Healthy', value: `${liveCount}/${this.minHealthyBotsPerCategory}`, code: false },
                        ],
                    });
                    console.warn(`[BotHealth] ${msg}`);
                    continue;
                }
            }

            const need = Math.min(remainingDeficit, creationBudget - creationAttempts);
            for (let i = 0; i < need; i++) {
                try {
                    proposedActions.push(`top up ${category} in ${channelId}`);
                    if (dryRun) {
                        creationAttempts++;
                        continue;
                    }
                    creationAttempts++;
                    const { active, username } = await this.provisionBotForCategory(category as ChannelCategory, channelId);
                    if (active) {
                        toppedUp++;
                        console.log(`[BotHealth] topped up ${category}: added @${username} (was ${liveCount}/${this.minHealthyBotsPerCategory})`);
                    } else {
                        topUpFailures.push(`${category}: created @${username} but not yet admin (inactive)`);
                    }
                } catch (err: any) {
                    const msg = `top-up ${category}: ${err?.message || err}`;
                    topUpFailures.push(msg);
                    parseError(err, `[BotHealth] ${msg}`, false);
                    // Flood on BotFather / manager account → stop all further top-ups this run.
                    if (this.isFloodSignal(err) || /flood|too many|rate/i.test(err?.message || '')) {
                        topUpFailures.push('flood/rate signal — aborting further top-ups this run');
                        stopPrivilegedWork = true;
                        return { toppedUp, creationAttempts, topUpFailures, proposedActions, stopPrivilegedWork };
                    }
                    break; // move to next category on a non-flood error
                }
            }
        }
        return { toppedUp, creationAttempts, topUpFailures, proposedActions, stopPrivilegedWork };
    }

    /**
     * Channel for a category's new bots: the category's TELEGRAM_CHANNEL_CONFIG_* channel (current config), else the
     * most recently verified live bot's, else the newest doc's (never the oldest retired row's).
     */
    private categoryTopUpChannelId(category: string, list: Array<Partial<Bot> & { createdAt?: Date | string; _id?: any }>): string | undefined {
        const configured = configuredCategoryChannelId(category);
        if (configured) {
            console.log(`[BotHealth] kind=topup_channel category=${category} channel=${configured} source=config`);
            return configured;
        }
        const ms = (d?: Date | string) => {
            const t = d ? new Date(d).getTime() : NaN;
            return Number.isFinite(t) ? t : 0;
        };
        const time = (b: { createdAt?: Date | string; _id?: any }) => {
            const t = ms(b.createdAt);
            if (t) return t;
            const ts = typeof b._id?.getTimestamp === 'function' ? b._id.getTimestamp().getTime() : NaN;
            return Number.isFinite(ts) ? ts : 0;
        };
        const verified = (b: Partial<Bot>) => ms(b.lastAdminVerifiedAt) || ms(b.lastValidatedAt);
        const live = list.filter(b => this.isSelectable(b) && b.channelId)
            .sort((a, b) => verified(b) - verified(a) || time(b) - time(a))[0];
        if (live) {
            console.log(`[BotHealth] kind=topup_channel category=${category} channel=${live.channelId} source=live`);
            return live.channelId;
        }
        const newest = list.filter(b => b.channelId).sort((a, b) => time(b) - time(a))[0];
        if (newest) console.log(`[BotHealth] kind=topup_channel category=${category} channel=${newest.channelId} source=newest`);
        return newest?.channelId;
    }

    /**
     * Bots already minted for this category and channel that sit in pending_admin after a rights refusal. They are
     * pending supply: a new bot would be refused the same way, so no bot is minted while any of them is left.
     */
    private rightsBlockedPending(list: Array<Partial<Bot>>, channelId: string): number {
        return list.filter(b => b.channelId === channelId
            && this.lifecycleOf(b) === 'pending_admin'
            && RIGHTS_REFUSAL.test(String(b.lifecycleReason || ''))).length;
    }

    /** Log + summary line for a mint skipped because rights-refused bots are still pending. */
    private noteMintSkippedPendingRights(path: 'replace' | 'topup', category: string, channelId: string, pending: number, bot?: string): string {
        console.log(`[BotHealth] kind=mint_skipped reason=pending_rights path=${path} category=${category} channel=${channelId} pending=${pending}${bot ? ` bot=@${bot}` : ''}`);
        return `${category}: ${pending} minted bot(s) still pending_admin after a rights refusal in ${channelId}; no new bot minted. Fix the promoting admin's rights; reconcile then activates them.`;
    }

    /**
     * Resolve a channel admin (one of our accounts) and promote the new bot to admin there.
     * Returns the new bot's telegram id (for post-add verification). Throws if no admin account
     * can act, or on a flood/spam signal (to protect the manager account).
     * NOTE: setupBotInChannel swallows its own errors, so success is NOT guaranteed by it
     * returning — the caller MUST verify via verifyBotIsChannelAdmin.
     */
    private async addBotToChannelAsAdmin(channelId: string, botToken: string, botUsername: string): Promise<string> {
        const botInfo = await this.telegramService.getBotInfo(botToken);
        const botId = String(botInfo?.id ?? '');
        if (!botId) throw new Error('could not resolve new bot id from getBotInfo');

        // Only request rights the PROMOTER actually holds. Telegram's EditAdmin returns
        // RIGHT_FORBIDDEN if you try to grant a right you don't have yourself — e.g. our channel
        // manager has addAdmins but NOT postMessages in some channels, so a blanket postMessages:true
        // fails the whole promotion. Intersecting with the promoter's own rights keeps it robust.
        const desired = {
            changeInfo: true, postMessages: true, editMessages: true, deleteMessages: true,
            banUsers: true, inviteUsers: true, pinMessages: true, addAdmins: false,
            anonymous: true, manageCall: true,
        };
        // Try-and-fail: an account whose promote fails is skipped for a while and the next admin account is tried.
        let lastErr: any = null;
        for (let attempt = 0; attempt < this.maxRepairAdminTries; attempt++) {
            const adminMobile = await this.resolveChannelAdminMobile(channelId);
            if (!adminMobile) break;
            const granted = await this.intersectWithPromoterRights(adminMobile, channelId, desired);
            // Human-paced: wait a randomized gap BEFORE the privileged promote so the manager
            // account's admin actions don't cluster into a scripted burst (ban risk).
            await this.humanDelay();
            try {
                await this.telegramService.promoteBotInChannel(adminMobile, channelId, botId, botUsername, granted);
                console.log(`[BotHealth] attempted add of @${botUsername} to channel ${channelId} via ${maskMobile(adminMobile)}`);
                return botId;
            } catch (err) {
                lastErr = err;
                if (this.isTargetSideError(err)) throw err;
                this.noteAdminActionFailure(adminMobile, err);
            }
        }
        if (!lastErr) throw new Error(`no controllable admin account found for channel ${channelId}`);
        if (this.isFloodSignal(lastErr)) {
            // Keep the run-level stop: callers end privileged work on this message.
            throw new Error(`FLOOD/spam signal promoting in ${channelId} (accounts tried: ${this.maxRepairAdminTries}): ${lastErr?.message || lastErr}`);
        }
        throw lastErr;
    }

    /**
     * Read back the channel's admin list and confirm the bot id is present. Needed because
     * setupBotInChannel swallows failures — this is the only reliable success signal.
     */
    private async verifyBotIsChannelAdmin(channelId: string, botId: string, botToken?: string): Promise<boolean> {
        // Small settle delay: admin membership can take a moment to propagate.
        await this.sleep(3000);
        // The bot asks about itself (Bot API getChatMember): authoritative, and no account activity.
        if (botToken) {
            try {
                const res = await axios.get(`https://api.telegram.org/bot${botToken}/getChatMember`, {
                    params: { chat_id: channelId, user_id: botId }, timeout: 12000,
                });
                const status = res.data?.ok ? res.data.result?.status : null;
                if (status) return status === 'administrator' || status === 'creator';
            } catch (error: any) {
                const httpStatus = error?.response?.status;
                if (httpStatus === 400 || httpStatus === 403) return false; // not in the chat
                // transient: fall through to the account read-back
            }
        }
        // Managers only (live, deduped): a random healthy account cannot read a broadcast channel's admin list.
        for (const viewerMobile of await this.liveChannelManagerMobiles()) {
            try {
                const admins = await this.telegramService.getGroupAdmins(viewerMobile, channelId);
                const ids = new Set((Array.isArray(admins) ? admins : []).map((a: any) => String(a?.id ?? a?.userId ?? a?.user?.id ?? '')));
                if (ids.size > 0) return ids.has(String(botId)); // a viewer that could read admins is authoritative
            } catch {
                continue; // this viewer can't read the channel — try the next
            }
        }
        return false; // couldn't confirm with any viewer → treat as not-verified (safe)
    }

    /** A channel bot's own admin rights (Bot API getChatMember on itself); null when it is not an admin there. */
    private async botOwnRights(bot: Partial<Bot>): Promise<Record<string, boolean> | null> {
        try {
            const botId = String(bot.token).split(':')[0];
            const res = await axios.get(`https://api.telegram.org/bot${bot.token}/getChatMember`, { params: { chat_id: bot.channelId, user_id: botId }, timeout: 12000 });
            const m = res?.data?.ok ? res.data.result : null;
            if (!m || (m.status !== 'administrator' && m.status !== 'creator')) return null;
            const keys = ['can_manage_chat', 'can_change_info', 'can_post_messages', 'can_edit_messages', 'can_delete_messages', 'can_invite_users',
                'can_restrict_members', 'can_pin_messages', 'can_promote_members', 'can_manage_video_chats'];
            return Object.fromEntries(keys.map(k => [k, Boolean(m[k])]));
        } catch {
            return null;
        }
    }

    private async botApi(token: string, method: string, params: Record<string, unknown>): Promise<any> {
        const res = await axios.get(`https://api.telegram.org/bot${token}/${method}`, { params, timeout: 15000 });
        if (!res?.data?.ok) throw new Error(`${method}: ${res?.data?.description || 'not ok'}`);
        return res.data.result;
    }

    /**
     * Give every channel its OWN repair admin besides @myvcacc (channelManagerBackup, the critical account), so
     * repairs never need @myvcacc and no single account manages every channel. A channel is covered when one of
     * our live, non-pool accounts other than @myvcacc can add admins there (read from the admin list each run, so
     * a manager that expires or is pulled into a pool is noticed and replaced; nothing is stored).
     * At most ONE channel per run:
     *  - a channel bot that can promote: a random dormant account (foreign first) joins through a one-use bot
     *    invite link and the bot promotes it (rights capped to the bot's own). Try-and-fail: a candidate whose
     *    join or promotion fails is skipped for a while and the next one is tried (max `maxRepairAdminTries`);
     *  - no bot can promote there: an admin account of ours grants add-admins to one active bot; the next run
     *    continues through the bot.
     * Bots cannot add a non-member (POC 2026-10-17), hence the join step.
     */
    private async ensureManagerCoverage(dryRun: boolean): Promise<{ failures: string[]; proposedActions: string[]; stopPrivilegedWork: boolean; coverage?: string }> {
        const failures: string[] = [];
        const proposedActions: string[] = [];
        const critical = (process.env.channelManagerBackup || '').trim();
        const bots = await this.botModel.find().lean().exec();
        const channels = new Map<string, { category: string; bots: BotDocument[] }>();
        for (const b of bots) {
            if (!this.isSelectable(b) || !b.channelId || !b.token) continue;
            const entry = channels.get(b.channelId) ?? { category: String(b.category), bots: [] };
            entry.bots.push(b as BotDocument);
            channels.set(b.channelId, entry);
        }
        const facts = new Map<string, NonNullable<Awaited<ReturnType<BotsService['readChannelViaBots']>>>>();
        for (const channelId of channels.keys()) {
            const f = await this.readChannelViaBots(channelId);
            if (f) facts.set(channelId, f);
        }
        const canAddIds = new Set<string>();
        for (const f of facts.values()) for (const a of f.admins) if (a.rank === 'creator' || a.permissions.addAdmins) canAddIds.add(a.userId);
        const ours = canAddIds.size ? await this.findHealthyAccountsByIdentity([], [...canAddIds]) : [];
        const repairIds = new Set(ours.filter(u => u.tgId && u.mobile !== critical).map(u => String(u.tgId)));
        // Accounts already managing a channel: never picked again, so each channel gets a different one.
        const managing = new Set(ours.map(u => u.mobile));

        let covered = 0;
        const missing: Array<{ channelId: string; category: string; bots: BotDocument[] }> = [];
        for (const [channelId, { category, bots: channelBots }] of channels) {
            const f = facts.get(channelId);
            if (!f) continue;
            if (f.admins.some(a => (a.rank === 'creator' || a.permissions.addAdmins) && repairIds.has(a.userId))) covered++;
            else missing.push({ channelId, category, bots: channelBots });
        }
        const coverage = `Own repair admin (besides @myvcacc) in ${covered}/${facts.size} chats${missing.length ? ` (next: ${missing[0].category})` : ''}`;
        if (missing.length === 0) return { failures, proposedActions, stopPrivilegedWork: false, coverage };

        const target = missing[0];
        const caps: Array<{ bot: BotDocument; rights: Record<string, boolean> }> = [];
        for (const bot of target.bots.slice(0, 10)) {
            const rights = await this.botOwnRights(bot);
            if (rights) caps.push({ bot, rights });
        }
        const promoter = caps.find(c => c.rights.can_promote_members && c.rights.can_invite_users) ?? caps.find(c => c.rights.can_promote_members);
        const inviter = caps.find(c => c.rights.can_invite_users);

        if (!promoter) {
            // One account action: give an active bot the add-admins right, so bots can do the rest.
            const bot = caps[0]?.bot;
            if (!bot) { failures.push(`${target.category}: no active bot is admin there; cannot add a repair admin`); return { failures, proposedActions, stopPrivilegedWork: false, coverage }; }
            proposedActions.push(`grant add-admins to @${bot.username} in ${target.category} via an admin account (step 1 of adding a repair admin)`);
            if (dryRun) return { failures, proposedActions, stopPrivilegedWork: false, coverage };
            const desired = {
                changeInfo: true, postMessages: true, editMessages: true, deleteMessages: true,
                banUsers: true, inviteUsers: true, pinMessages: true, addAdmins: true, anonymous: false, manageCall: true,
            };
            const botId = String(bot.token).split(':')[0];
            for (let attempt = 0; attempt < this.maxRepairAdminTries; attempt++) {
                const adminMobile = await this.resolveChannelAdminMobile(target.channelId);
                if (!adminMobile) { failures.push(`${target.category}: no usable admin account of ours can give a bot add-admins`); break; }
                const granted = await this.intersectWithPromoterRights(adminMobile, target.channelId, desired);
                if (!granted.addAdmins) { failures.push(`${target.category}: promoter …${adminMobile.slice(-4)} lacks add-admins`); break; }
                try {
                    await this.humanDelay();
                    await this.telegramService.promoteBotInChannel(adminMobile, target.channelId, botId, bot.username, granted);
                    console.log(`[BotHealth] granted add-admins to @${bot.username} in ${target.category} via …${adminMobile.slice(-4)}`);
                    break;
                } catch (err: any) {
                    failures.push(`${target.category}: granting add-admins to @${bot.username} via …${adminMobile.slice(-4)} failed: ${err?.message || err}`);
                    if (this.isTargetSideError(err)) break;
                    this.noteAdminActionFailure(adminMobile, err);
                }
            }
            return { failures, proposedActions, stopPrivilegedWork: false, coverage };
        }

        if (!inviter) {
            failures.push(`${target.category}: no bot can create an invite link for a repair admin`); return { failures, proposedActions, stopPrivilegedWork: false, coverage };
        }
        proposedActions.push(`add a random dormant account as repair admin in ${target.category} (join by one-use invite link, promoted by @${promoter.bot.username})`);
        if (dryRun) return { failures, proposedActions, stopPrivilegedWork: false, coverage };

        let pool: Awaited<ReturnType<UsersService['getDormantAccounts']>>;
        try { pool = await this.usersService.getDormantAccounts(this.maxRepairAdminTries * 4); } catch (err: any) {
            // Fail closed (owner 2026-12-07): no dormant list (e.g. the client-channel owner read failed) = no repair admin this run.
            failures.push(`${target.category}: repair admin skipped, dormant account read failed: ${err?.message || err}`); return { failures, proposedActions, stopPrivilegedWork: false, coverage };
        }
        const managers = new Set(this.getChannelManagerMobiles());
        const candidates = pool.filter(u => u?.mobile && u.tgId && !managers.has(u.mobile) && !managing.has(u.mobile) && !this.adminActionBlocked(u.mobile));
        if (candidates.length === 0) { failures.push(`${target.category}: no dormant account available to become repair admin`); return { failures, proposedActions, stopPrivilegedWork: false, coverage }; }

        for (const cand of candidates.slice(0, this.maxRepairAdminTries)) {
            const tail = cand.mobile.slice(-4);
            let link: string | null = null;
            let step = 'invite';
            try {
                const invite = await this.botApi(inviter.bot.token, 'createChatInviteLink', {
                    chat_id: target.channelId, member_limit: 1, expire_date: Math.floor(Date.now() / 1000) + 3600, name: 'repair admin',
                });
                link = String(invite?.invite_link || '');
                await this.humanDelay();
                step = 'join';
                await this.telegramService.joinByInviteLink(cand.mobile, link);
                await this.humanDelay();
                step = 'promote';
                const r = promoter.rights;
                await this.botApi(promoter.bot.token, 'promoteChatMember', {
                    chat_id: target.channelId, user_id: String(cand.tgId),
                    can_manage_chat: true, can_promote_members: true,
                    can_post_messages: r.can_post_messages, can_edit_messages: r.can_edit_messages, can_delete_messages: r.can_delete_messages,
                    can_invite_users: r.can_invite_users, can_restrict_members: r.can_restrict_members, can_pin_messages: r.can_pin_messages,
                    can_change_info: r.can_change_info, can_manage_video_chats: r.can_manage_video_chats,
                });
                const after = await this.readChannelViaBots(target.channelId);
                const me = after?.admins.find(a => a.userId === String(cand.tgId));
                if (me && (me.rank === 'creator' || me.permissions.addAdmins)) {
                    console.log(`[BotHealth] …${tail} is now repair admin with add-admins in ${target.category}`);
                } else {
                    failures.push(`${target.category}: repair admin …${tail} promotion not visible in the admin list`);
                }
                return { failures, proposedActions, stopPrivilegedWork: false, coverage };
            } catch (err: any) {
                failures.push(`${target.category}: ${step} for repair admin …${tail} failed: ${err?.message || err}`);
                // Bot-side failures (invite link, bot lacks rights, Bot API rate limit) are not the account's fault:
                // another account would fail the same way, so stop here; a bot rate limit stops the run.
                if (step === 'invite' || (step === 'promote' && this.isTargetSideError(err))) {
                    return { failures, proposedActions, stopPrivilegedWork: this.isFloodSignal(err), coverage };
                }
                this.noteAdminActionFailure(cand.mobile, err);
            } finally {
                if (link) await this.botApi(inviter.bot.token, 'revokeChatInviteLink', { chat_id: target.channelId, invite_link: link }).catch(() => undefined);
            }
        }
        return { failures, proposedActions, stopPrivilegedWork: false, coverage };
    }

    /** For each channel with an active bot: how many of our live accounts can add bots (null = unreadable). */
    private async auditAdminCoverage(): Promise<Array<{ category: string; channelId: string; repairAdmins: number | null }>> {
        const bots = await this.botModel.find().lean().exec();
        const channels = new Map<string, string>();
        for (const b of bots) if (this.isSelectable(b) && b.channelId && !channels.has(b.channelId)) channels.set(b.channelId, String(b.category));
        const out: Array<{ category: string; channelId: string; repairAdmins: number | null }> = [];
        for (const [channelId, category] of channels) {
            try {
                const facts = await this.readChannelViaBots(channelId);
                if (!facts) { out.push({ category, channelId, repairAdmins: null }); continue; }
                const canAdd = facts.admins.filter(a => a.rank === 'creator' || a.permissions.addAdmins).map(a => a.userId);
                const ours = canAdd.length ? await this.findHealthyAccountsByIdentity([], canAdd) : [];
                out.push({ category, channelId, repairAdmins: ours.length });
            } catch {
                out.push({ category, channelId, repairAdmins: null });
            }
        }
        return out;
    }

    /**
     * Try-and-fail instead of an @SpamBot pre-check (owner 2026-10-17): an account is used until an admin action
     * of its fails, then skipped for a while and the next account is tried. Flood / spam-limit failures skip it
     * 24 h, anything else 6 h.
     */
    private adminActionBlocked(mobile: string): boolean {
        const b = this.adminActionBlocks.get(mobile);
        if (!b) return false;
        if (Date.now() < b.until) return true;
        this.adminActionBlocks.delete(mobile);
        return false;
    }

    private noteAdminActionFailure(mobile: string, err: any): void {
        const hour = 60 * 60 * 1000;
        const limited = this.isFloodSignal(err) || /restricted|limited|USER_CHANNELS_TOO_MUCH|CHANNELS_TOO_MUCH/i.test(String(err?.errorMessage || err?.message || err));
        const reason = String(err?.errorMessage || err?.message || err).slice(0, 80);
        this.adminActionBlocks.set(mobile, { reason, until: Date.now() + (limited ? 24 : 6) * hour });
        console.warn(`[BotHealth] …${mobile.slice(-4)} skipped for admin actions for ${limited ? 24 : 6}h: ${reason}`);
    }

    /** Failures caused by the chat or the bot, not the acting account: another account would fail the same way. */
    private isTargetSideError(err: any): boolean {
        const m = String(err?.errorMessage || err?.message || err);
        return /not enough rights|CHAT_ADMIN_REQUIRED|RIGHT_FORBIDDEN|ADMINS_TOO_MUCH|can't (promote|demote)|BOT_|chat not found|Too Many Requests|retry after/i.test(m);
    }

    /**
     * Read a channel's admin list (humans, with rights) and About text through one of ITS OWN bots (Bot API
     * getChatAdministrators + getChat): the same facts the account scan gets, with no user-account activity.
     * Returns null when no bot of the channel can read it; callers then fall back to the account scan.
     */
    private async readChannelViaBots(channelId: string): Promise<{ admins: Array<{ userId: string; rank: string; permissions: Record<string, boolean> }>; about: string } | null> {
        const bots = await this.botModel.find({ channelId, token: { $exists: true } }).lean().exec();
        const ordered = [...bots.filter(b => this.isSelectable(b)), ...bots.filter(b => !this.isSelectable(b) && this.lifecycleOf(b) !== 'dead_token')];
        for (const bot of ordered.slice(0, 5)) {
            try {
                const res = await axios.get(`https://api.telegram.org/bot${bot.token}/getChatAdministrators`, { params: { chat_id: channelId }, timeout: 12000 });
                if (!res?.data?.ok || !Array.isArray(res.data.result)) continue;
                const admins = res.data.result
                    .filter((a: any) => a?.user && !a.user.is_bot)
                    .map((a: any) => ({
                        userId: String(a.user.id),
                        rank: a.status === 'creator' ? 'creator' : 'admin',
                        permissions: {
                            changeInfo: Boolean(a.can_change_info), postMessages: Boolean(a.can_post_messages),
                            editMessages: Boolean(a.can_edit_messages), deleteMessages: Boolean(a.can_delete_messages),
                            banUsers: Boolean(a.can_restrict_members), inviteUsers: Boolean(a.can_invite_users),
                            pinMessages: Boolean(a.can_pin_messages), addAdmins: Boolean(a.can_promote_members),
                            anonymous: Boolean(a.is_anonymous), manageCall: Boolean(a.can_manage_video_chats),
                        },
                    }));
                let about = '';
                try {
                    const chat = await axios.get(`https://api.telegram.org/bot${bot.token}/getChat`, { params: { chat_id: channelId }, timeout: 12000 });
                    about = String(chat?.data?.result?.description || '');
                } catch { /* About is optional */ }
                return { admins, about };
            } catch {
                continue; // this bot cannot read the channel; try the next
            }
        }
        return null;
    }

    /**
     * Configured operator accounts (the `configuration` collection, loaded into process.env at boot), used as
     * channel viewers for the account-scan fallback and never picked as bot creators or new repair admins:
     *   channelManagerPrimary  — optional dedicated operator account.
     *   channelManagerBackup   — the critical service account (@myvcacc); last resort for repairs, used only
     *                            where no other account of ours can add admins (each channel gets its own
     *                            repair admin, see ensureManagerCoverage).
     * We only ever ACT through an account verified to be admin in the specific target channel
     * (see resolveChannelAdminMobile).
     */
    private getChannelManagerMobiles(): string[] {
        return [process.env.channelManagerPrimary, process.env.channelManagerBackup]
            .map(m => (m || '').trim())
            .filter(Boolean);
    }

    /**
     * The configured channel managers, deduped, that still have a live users doc (one Mongo read, no login).
     * The only accounts worth an admin-list read: a random healthy account cannot see a broadcast channel's admins.
     */
    private async liveChannelManagerMobiles(): Promise<string[]> {
        const managers = [...new Set(this.getChannelManagerMobiles())];
        if (!managers.length) return [];
        const live = new Set((await this.findHealthyAccountsByIdentity(managers, [])).map(u => u.mobile));
        return managers.filter(m => live.has(m));
    }

    /**
     * Find one of OUR accounts that is an admin of the channel, so it can promote the new
     * bot. Preference order (to protect the manager accounts, we only USE one that is verified
     * admin in THIS channel — never blind-fire):
     *   1. the channel's own bots (Bot API, no account activity),
     *   2. otherwise the configured channel-manager accounts (primary then backup, live users doc only),
     *      matching our accounts against the admin set they read.
     */
    private async resolveChannelAdminMobile(channelId: string): Promise<string | null> {
        // Read the channel's admin list ONCE (via its bots, else via a manager that can see it), then pick the BEST of OUR controllable admins to promote with —
        // preferring one that has `addAdmins` (required to promote a bot) AND `postMessages` (so the
        // bot can be granted post). This avoids RIGHT_FORBIDDEN and naturally selects a
        // full-rights/creator account (e.g. @Saurabh) over a limited manager.
        // Bot API first (no account activity); the account scan only when no bot of the channel can read it.
        // Account scan = the managers only: a random healthy account can never read a broadcast channel's
        // admin list, so each one was a wasted login (~17 per channel per night). A manager without a live
        // users doc (expired / no session) is skipped via one Mongo read, before any login.
        const viaBots = await this.readChannelViaBots(channelId);
        const viewers = viaBots ? [] : await this.liveChannelManagerMobiles();
        const blind = new Set<string>(); // viewers that could not see the channel: never re-tried for the About
        let admins: any[] | null = viaBots && viaBots.admins.length > 0 ? viaBots.admins : null;
        for (const viewer of viewers) {
            try {
                const res = await this.telegramService.getGroupAdmins(viewer, channelId);
                if (Array.isArray(res) && res.length > 0) { admins = res; break; }
            } catch {
                blind.add(viewer);
                continue; // this viewer can't see the channel — try next
            }
        }

        // Look up OUR accounts by exactly the identities this channel exposes (description mobiles,
        // admin tgIds) instead of getHealthyAccounts(): that goes through users.search(), which is
        // capped at the 200 most-recently-updated of ~30k healthy accounts, so a real creator/admin
        // outside that window was invisible and every bot was left "no controllable admin account".
        // search() still applies its default exclusions (expired, buffer/promote pool mobiles).
        const aboutMobiles = new Set<string>();
        for (const m of (viaBots?.about || '').match(/\d{10,13}/g) || []) aboutMobiles.add(m);
        for (const viewer of aboutMobiles.size > 0 ? [] : viewers.filter(v => !blind.has(v))) {
            let about = '';
            try { about = await this.telegramService.getChannelAbout(viewer, channelId); }
            catch { continue; }
            if (!about) continue; // empty About (e.g. limited access hash) — try the next viewer
            for (const m of about.match(/\d{10,13}/g) || []) aboutMobiles.add(m);
            break; // got a non-empty About — no need to re-read via others
        }
        const adminTgIds = (admins || []).map((a: any) => String(a?.userId ?? a?.id ?? '')).filter(Boolean);
        const healthy = await this.findHealthyAccountsByIdentity([...aboutMobiles], adminTgIds);
        const byMobile = new Map(healthy.map(u => [u.mobile, u]));

        // Candidates scored by usefulness for promoting a bot with full rights. DESCRIPTION: our channels record
        // the creator's mobile in the About (e.g. "917306148704"); a controllable one is a creator (score 3) and
        // rescues channels the admin list cannot cover.
        const scored: Array<{ mobile: string; score: number }> = [];
        for (const m of aboutMobiles) {
            if (byMobile.has(m)) scored.push({ mobile: m, score: 3 });
        }

        // Map admin tgId → our controllable account (has a live session).
        const byTgId = new Map(healthy.filter(u => u.tgId).map(u => [String(u.tgId), u]));

        for (const a of admins || []) {
            const tgId = String(a?.userId ?? a?.id ?? '');
            const ours = byTgId.get(tgId);
            if (!ours) continue;
            const perms = a?.permissions || {};
            const isCreator = a?.rank === 'creator';
            if (!isCreator && !perms.addAdmins) continue; // can't promote a bot without addAdmins
            // Prefer creator > addAdmins+post > addAdmins-only.
            const score = isCreator ? 3 : (perms.postMessages ? 2 : 1);
            scored.push({ mobile: ours.mobile, score });
        }
        if (scored.length === 0) return null;
        // channelManagerBackup is the critical service account (@myvcacc): last resort, used only when no other
        // account of ours can add bots in this channel (documented intent; the score alone often picked it).
        const critical = (process.env.channelManagerBackup || '').trim();
        const rank = (c: { mobile: string; score: number }) => c.score - (critical && c.mobile === critical ? 10 : 0);
        scored.sort((x, y) => rank(y) - rank(x));
        // Skip accounts whose last admin action failed (try-and-fail, no @SpamBot pre-check); next in rank order.
        for (const candidate of scored) {
            if (!this.adminActionBlocked(candidate.mobile)) return candidate.mobile;
        }
        return null;
    }

    /**
     * Cap the desired bot-admin rights to what the PROMOTER account itself holds in the channel.
     * Telegram's EditAdmin returns RIGHT_FORBIDDEN if you grant a right you don't have — e.g. our
     * manager has addAdmins but not postMessages in some channels, so a blanket postMessages:true
     * fails the whole promotion. A creator (all rights) passes everything through unchanged.
     * When the promoter's rights cannot be read, try the desired set without anonymous: EditAdmin
     * refuses anonymous unless the promoter holds it, and the bot does not need it.
     */
    private async intersectWithPromoterRights(
        promoterMobile: string,
        channelId: string,
        desired: Record<string, boolean>,
    ): Promise<Record<string, boolean>> {
        const withoutAnonymous = { ...desired, anonymous: false };
        try {
            const promoterUser = (await this.usersService.search({ mobile: promoterMobile }))[0];
            const promoterTgId = promoterUser?.tgId ? String(promoterUser.tgId) : null;
            if (!promoterTgId) return withoutAnonymous;
            const viaBots = await this.readChannelViaBots(channelId);
            const admins = viaBots?.admins.length ? viaBots.admins : await this.telegramService.getGroupAdmins(promoterMobile, channelId);
            const me = (Array.isArray(admins) ? admins : []).find((a: any) => String(a?.userId ?? a?.id) === promoterTgId);
            // Creator (rank 'creator' or all-perms) → keep desired as-is.
            if ((me as any)?.rank === 'creator') return desired;
            const perms = (me as any)?.permissions;
            if (!perms) return withoutAnonymous;
            const capped: Record<string, boolean> = {};
            for (const [k, v] of Object.entries(desired)) {
                // Grant a right only if desired AND the promoter holds it. anonymous too: EditAdmin returns
                // RIGHT_FORBIDDEN for it when the promoter is not anonymous (2026-11-27, CHANNEL_NOTIFICATIONS).
                capped[k] = Boolean(v && perms[k]);
            }
            return capped;
        } catch {
            return withoutAnonymous;
        }
    }

    /** Healthy accounts (live session) matching the given mobiles or tgIds — uncapped by list size. */
    private async findHealthyAccountsByIdentity(mobiles: string[], tgIds: string[]): Promise<Array<{ mobile: string; username?: string | null; firstName?: string | null; tgId?: string | null; session?: string | null }>> {
        const found: any[] = [];
        try {
            if (mobiles.length) found.push(...await this.usersService.search({ mobile: { $in: mobiles }, expired: false } as any));
            if (tgIds.length) found.push(...await this.usersService.search({ tgId: { $in: tgIds }, expired: false } as any));
        } catch { return []; }
        const seen = new Set<string>();
        return found.filter(u => u?.session && String(u.session).trim() && u.mobile && !seen.has(u.mobile) && seen.add(u.mobile));
    }

    /**
     * Return up to `n` DISTINCT healthy creator candidates for BotFather bot creation. Deliberately
     * does NOT use the channel-manager accounts (managers do heavy admin activity → most likely to
     * be BotFather-restricted "cannot create new bots"). Ordering preference:
     *   1. FOREIGN numbers first (non +91 India) — e.g. Pakistan +92 — they're less bot-flagged and
     *      spread creation across accounts/countries,
     *   2. then remaining (Indian) non-manager accounts,
     *   3. managers only as an absolute last resort.
     * The provision flow tries these in order, skipping any BotFather has banned from creating.
     */
    private async pickHealthyCreatorCandidates(n: number): Promise<Array<{ mobile: string; username?: string | null; firstName?: string | null }>> {
        const managerMobiles = new Set(this.getChannelManagerMobiles());
        // Foreign-first, server-side sampled (bypasses search()'s 200-row India-heavy cap).
        const accounts = await this.usersService.getBotCreatorAccounts(Math.max(n * 3, 30));
        // Never use a channel-manager to CREATE bots (they're the most BotFather-restricted).
        const usable = accounts.filter(u => u.mobile && !managerMobiles.has(u.mobile));
        return usable.slice(0, Math.max(1, n)).map(u => ({ mobile: u.mobile, username: u.username, firstName: u.firstName }));
    }


    private async notify(message: RichNotificationInput): Promise<void> {
        try {
            await this.sendMessageByCategory(ChannelCategory.ACCOUNT_NOTIFICATIONS, message);
        } catch (err) {
            console.error('[BotHealth] failed to send notification:', err);
        }
    }

    private async sendHealthSummary(s: { checked: number; alive: number; dead: number; unknown: number; replaced: number; toppedUp: number; deadRemaining: number; failures: string[]; singleAdmin?: string[]; managerCoverage?: string }): Promise<void> {
        const input: RichNotificationInput = {
            severity: s.failures.length || s.dead > 0 ? 'warning' : 'info',
            title: 'Bot health',
            summary: `${s.checked} checked, ${s.alive} alive, ${s.dead} dead`,
            tables: [{
                columns: ['Checked', 'Alive', 'Dead', 'Unknown', 'Replaced', 'Topped up', 'Dead remaining'],
                rows: [[s.checked, s.alive, s.dead, s.unknown, s.replaced, s.toppedUp, s.deadRemaining]],
                numeric: [0, 1, 2, 3, 4, 5, 6],
            }],
            fields: [
                ...(s.managerCoverage ? [{ label: 'Manager coverage', value: s.managerCoverage, code: false }] : []),
                ...(s.singleAdmin?.length ? [{ label: 'Single admin in', value: s.singleAdmin.join(', '), code: false }] : []),
            ],
        };
        if (s.failures.length) {
            const shown = s.failures.slice(0, 10);
            input.tables!.push({
                title: s.failures.length > 10 ? `Failures (+${s.failures.length - 10} more)` : 'Failures',
                columns: ['#', 'Failure'],
                rows: shown.map((f, i) => [i + 1, f]),
                numeric: [0],
            });
        }
        await this.notify(input);
    }
}
