import { ConflictException, Inject, Injectable, NotFoundException, forwardRef } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { BufferClientService } from '../buffer-clients/buffer-client.service';
import { ClientService } from '../clients/client.service';
import { BotsService } from '../bots/bots.service';
import { ChannelCategory } from '../bots/channel-category.enum';
import { maskMobile } from '../monitor/monitor-util';
import { UsersService } from '../users/users.service';
import { checkPoolSessionInUse } from '../shared/pool-session-in-use';
import type { ParkedGuardDb } from '../clients/parked-session-guard';
import { Logger } from '../../utils/logger';
import { CLIENT_CHANNEL_MODEL, ClientChannelDocument } from './client-channel.schema';
import type { TelegramClient } from 'telegram';
import { joinAndEngageWithClientChannel } from './client-channel-engagement';
import { clientChannelCommentsEnabled } from './client-channel-comments.config';
import { newEngageOutcome, type EngageOutcome } from './client-channel-engage-outcome';
import { CLIENT_CHANNEL_COMMENT_MODEL, ClientChannelCommentDocument } from './client-channel-comment-state.schema';
import { ClientChannelPostsService } from './client-channel-posts.service';
import { normalizeTelegramChannelId } from '../../utils/telegram-utils/channel-live-facts';
import {
    canonMobile, eligibleOwners, readChannelOwnerMobiles, usernameVariants, type DbLike,
} from './client-channel-create';

export interface BotRef { username: string; token: string }

export type ClientChannelRunResult =
    | { ok: true; clientId: string; source: 'reused' | 'new'; username: string; channelId: string | null; owner: string | null; existing?: boolean; adopted?: boolean; verify?: { resolves: boolean; botAdmin: boolean } }
    | { ok: false; clientId: string; stage: string; refused?: string; error?: string; owner?: string; channelId?: string | null; username?: string };

/**
 * Per-client channels (owner 2026-12-07): create the channel and record it in clientChannels, the single source of
 * truth (clients.channelLink is retired). Creation never posts. Refresh engagement reuses the user's connection.
 * One creation per call; a second creation call while one runs gets 409.
 */
@Injectable()
export class ClientChannelsService {
    private readonly logger = new Logger(ClientChannelsService.name);
    private running = false;

    constructor(
        @InjectModel(CLIENT_CHANNEL_MODEL) private readonly model: Model<ClientChannelDocument>,
        @Inject(forwardRef(() => ClientService)) private readonly clientService: ClientService,
        @Inject(forwardRef(() => BufferClientService)) private readonly bufferClientService: BufferClientService,
        @Inject(forwardRef(() => BotsService)) private readonly botsService: BotsService,
        @Inject(forwardRef(() => UsersService)) private readonly usersService: UsersService,
        @InjectModel(CLIENT_CHANNEL_COMMENT_MODEL) private readonly commentState: Model<ClientChannelCommentDocument>,
        private readonly postText: ClientChannelPostsService,
    ) {}

    /** `outcome` is filled as the pick runs (logging only), so a caller that catches an error still has it. */
    async engageRandomChannel(client: TelegramClient, userTgId: string, outcome: EngageOutcome = newEngageOutcome()): Promise<EngageOutcome> {
        const [channel] = await this.model.aggregate<Pick<ClientChannelDocument, '_id' | 'channelId' | 'username'>>([
            { $match: { status: 'active', channelId: { $type: 'string', $ne: '' }, username: { $type: 'string', $ne: '' } } },
            { $sample: { size: 1 } },
            { $project: { _id: 1, channelId: 1, username: 1 } },
        ]);
        if (!channel) { outcome.reason = 'no_channel'; return outcome; }
        const stateId = `${userTgId}:${normalizeTelegramChannelId(channel.channelId)}`;
        const active = () => this.model.exists({ _id: channel._id, channelId: channel.channelId, status: 'active' });
        return joinAndEngageWithClientChannel(client, channel, clientChannelCommentsEnabled() ? {
            attempt: async (postId, postText, send) => {
                if (!clientChannelCommentsEnabled() || !/^\d+$/.test(userTgId) || !await active()) return;
                // One claim per user/channel pair, not per client record. Other users
                // can comment on the same post, while this user's retries cannot duplicate it.
                try {
                    const claim = await this.commentState.findOneAndUpdate({
                        _id: stateId,
                        $or: [{ lastAttemptedPostId: { $lt: postId } }, { lastAttemptedPostId: null }],
                    }, { $set: { lastAttemptedPostId: postId, lastAttemptAt: new Date() } }, {
                        upsert: true, new: true, setDefaultsOnInsert: true,
                    }).lean();
                    if (!claim) return;
                } catch (error) {
                    const duplicate = error as { code?: number; keyPattern?: { _id?: number }; keyValue?: { _id?: string } };
                    if (duplicate.code === 11000 && duplicate.keyPattern?._id === 1 && duplicate.keyValue?._id === stateId) return;
                    throw error;
                }
                // Reserve before AI too, so competing refreshes cannot multiply model calls.
                const body = await this.postText.generateTeamReply(postText);
                if (!body || !clientChannelCommentsEnabled() || !await active()) return;
                await send(body);
                await this.commentState.updateOne({
                    _id: stateId,
                    $or: [{ lastPublishedPostId: { $lt: postId } }, { lastPublishedPostId: null }],
                }, { $set: { lastPublishedPostId: postId, lastPublishedAt: new Date() } });
            },
        } : undefined, outcome);
    }

    async run(clientId: string): Promise<ClientChannelRunResult> {
        if (this.running) throw new ConflictException('a client-channel run is in progress');
        this.running = true;
        try {
            const result = await this.runOne(clientId);
            this.logger.log(`client-channel kind=run client=${clientId} ${JSON.stringify(result)}`);
            return result;
        } finally {
            this.running = false;
        }
    }

    private async runOne(clientId: string): Promise<ClientChannelRunResult> {
        const existing = await this.model.findOne({ clientId, status: 'active' }).lean().exec();
        if (existing) {
            return {
                ok: true, clientId, source: existing.source, username: existing.username, channelId: existing.channelId ?? null,
                owner: existing.ownerMobile ? maskMobile(existing.ownerMobile) : null, existing: true,
            };
        }
        const clients = await this.clientService.findAll();
        const client = clients.find((c) => c.clientId === clientId);
        if (!client) throw new NotFoundException(`client ${clientId} not found`);
        const bot = await this.cmsBot();
        if (!bot) return { ok: false, clientId, stage: 'bot', refused: 'no_active_client_updates_bot' };

        // A kept reservation (a channel may exist) is resolved, never replaced: no new owner, no second channel.
        const pending = await this.model.findOne({ clientId, status: 'pending' }).sort({ createdAt: -1 }).lean().exec();
        if (pending) return this.resolvePending(clientId, pending, bot);

        // clients.channelLink is retired (owner 2026-12-07): the reused pair docs were recorded once; a client with no
        // active doc now always gets a new channel.
        const owner = await this.pickOwnerMobile();
        if (!owner) return { ok: false, clientId, stage: 'pick_owner', refused: 'no_eligible_owner' };
        const masked = maskMobile(owner);
        // Reserve the owner before any Telegram action (owner 2026-12-07): a pending doc counts as an owner at once.
        const reservation = await this.model.create({
            clientId, channelId: null, username: usernameVariants(clientId)[0], ownerMobile: canonMobile(owner) ?? owner,
            admins: [], pinnedMsgId: null, status: 'pending', source: 'new', createdAt: new Date(), retiredAt: null,
        });
        const created = await this.bufferClientService.createOwnedChannel(owner, {
            title: String(client.name ?? clientId),
            usernames: usernameVariants(clientId),
            botUsername: bot.username,
        });
        if (created.ok !== true) {
            if (NO_CHANNEL_STAGES.has(created.stage)) {
                await this.model.deleteOne({ _id: reservation._id, status: 'pending' });
            } else {
                const seen = { ...(created.channelId ? { channelId: created.channelId } : {}), ...(created.username ? { username: created.username } : {}) };
                if (Object.keys(seen).length) await this.model.updateOne({ _id: reservation._id, status: 'pending' }, { $set: seen });
                this.logger.warn(`client-channel kind=owner_kept_pending client=${clientId} owner=${masked} stage=${created.stage}`);
            }
            return { ok: false, clientId, stage: created.stage, refused: created.refused, error: created.error, owner: masked, channelId: created.channelId, username: created.username };
        }
        const verify = await verifyChannel(bot, created.username);
        if (!verify.resolves || !verify.botAdmin) {
            await this.model.updateOne({ _id: reservation._id, status: 'pending' }, { $set: { channelId: created.channelId, username: created.username } });
            this.logger.warn(`client-channel kind=owner_kept_pending client=${clientId} owner=${masked} stage=verify`);
            return { ok: false, clientId, stage: 'verify', error: `resolves=${verify.resolves} botAdmin=${verify.botAdmin}${verify.error ? ` ${verify.error}` : ''}`, owner: masked, channelId: created.channelId };
        }
        await this.model.updateOne({ _id: reservation._id, status: 'pending' }, {
            $set: { channelId: created.channelId, username: created.username, admins: [bot.username], status: 'active', createdAt: new Date() },
        });
        return { ok: true, clientId, source: 'new', username: created.username, channelId: created.channelId, owner: masked, verify };
    }

    /**
     * A pending doc for the client: re-verify the channel it recorded (bot resolves the username to the same chat id and
     * is admin) and make sure auto-delete is off (bot reads it; only when it is on, the owner session clears it). Pass:
     * finalise to active, as a normal success. Fail, or no channel id: `pending_unresolved`, nothing created. The
     * operator then fixes the channel by hand (public username + CMS bot admin) and runs again, or calls
     * POST /client-channels/:clientId/retire-pending, after which the next run creates a new channel on a new owner.
     */
    private async resolvePending(clientId: string, pending: Record<string, any>, bot: BotRef): Promise<ClientChannelRunResult> {
        const owner = pending.ownerMobile ? maskMobile(pending.ownerMobile) : undefined;
        const unresolved = (error: string): ClientChannelRunResult => ({
            ok: false, clientId, stage: 'pending_unresolved', error, owner, channelId: pending.channelId ?? null, username: pending.username,
        });
        if (!pending.channelId) return unresolved('pending reservation has no channel id; check the owner account by hand');
        const { chatId, autoDelete, ...verify } = await verifyChannel(bot, pending.username);
        const sameChannel = chatId === String(pending.channelId);
        if (!verify.resolves || !verify.botAdmin || !sameChannel) {
            return unresolved(`resolves=${verify.resolves} botAdmin=${verify.botAdmin} sameChannel=${sameChannel}${verify.error ? ` ${verify.error}` : ''}`);
        }
        // Never activate a channel with auto-delete on: the same clear as the create flow, on the owner session.
        if (autoDelete !== 0) {
            const ttl = await this.bufferClientService.clearOwnedChannelTtl(pending.ownerMobile, pending.username);
            if (ttl.ok !== true || ttl.after !== 0) {
                return unresolved(`auto-delete ${autoDelete ?? 'unknown'} not cleared: ${ttl.ok === true ? `after=${ttl.after}` : `${ttl.stage} ${ttl.refused ?? ttl.error ?? ''}`.trim()}`);
            }
        }
        const done = await this.model.updateOne({ _id: pending._id, status: 'pending' }, { $set: { status: 'active', admins: [bot.username], createdAt: new Date() } });
        if (done.matchedCount === 0) return unresolved('pending doc changed during the run (adopted or retired elsewhere); not adopted');
        return { ok: true, clientId, source: 'new', username: pending.username, channelId: pending.channelId, owner: owner ?? null, adopted: true, verify };
    }

    /**
     * Operator exit for an unresolvable reservation (review 2026-12-07): the client's pending doc becomes `retired`
     * (retiredAt + reason). Its owner stays excluded (readChannelOwnerMobiles counts every status); the next run picks a
     * new owner. 404 when there is no pending doc; 409 while a run is in progress.
     */
    async retirePending(clientId: string, reason: string): Promise<{ clientId: string; owner: string | null; channelId: string | null; username: string; retiredAt: Date; reason: string }> {
        if (this.running) throw new ConflictException('a client-channel run is in progress');
        const retiredAt = new Date();
        const doc = await this.model.findOneAndUpdate(
            { clientId, status: 'pending' },
            { $set: { status: 'retired', retiredAt, retiredReason: reason } },
            { sort: { createdAt: -1 }, returnDocument: 'after' },
        ).lean().exec();
        if (!doc) throw new NotFoundException(`no pending channel reservation for ${clientId}`);
        const owner = doc.ownerMobile ? maskMobile(doc.ownerMobile) : null;
        this.logger.warn(`client-channel kind=pending_retired client=${clientId} owner=${owner} channelId=${doc.channelId ?? 'none'} reason=${reason}`);
        return { clientId, owner, channelId: doc.channelId ?? null, username: doc.username, retiredAt, reason };
    }

    /** Explicit operator action; never runs on a refresh/reconnect or scheduled post. */
    async ensureDiscussion(clientId: string) {
        if (clientChannelCommentsEnabled()) throw new ConflictException('Disable CLIENT_CHANNEL_COMMENTS_ENABLED before linking discussions');
        if (this.running) throw new ConflictException('a client-channel operation is in progress');
        this.running = true;
        try {
            const doc = await this.model.findOne({ clientId, status: 'active' }).lean();
            if (!doc?.ownerMobile || !doc.channelId || !doc.username) throw new NotFoundException('No active owned channel');
            if (Boolean(doc.discussionGroupId) !== Boolean(doc.discussionGroupAccessHash)) {
                throw new ConflictException('Incomplete saved discussion identity; reconcile before retrying');
            }
            const persona = (await this.clientService.findAll()).find((c) => c.clientId === clientId);
            const result = await this.bufferClientService.ensureOwnedDiscussion(doc.ownerMobile, {
                username: doc.username, channelId: doc.channelId, title: `${persona?.name || clientId} Discussion`.slice(0, 128),
                group: doc.discussionGroupId ? { id: doc.discussionGroupId, accessHash: doc.discussionGroupAccessHash! } : null,
                active: async () => !!await this.model.exists({ _id: doc._id, status: 'active', ownerMobile: doc.ownerMobile, channelId: doc.channelId }),
                claim: async () => !!await this.model.findOneAndUpdate({
                    _id: doc._id, status: 'active', discussionCreationAttemptedAt: null,
                }, { $set: { discussionCreationAttemptedAt: new Date() } }, { new: true }).lean(),
                save: async (group) => {
                    const saved = await this.model.updateOne({ _id: doc._id }, { $set: {
                        discussionGroupId: group.id, discussionGroupAccessHash: group.accessHash,
                    } });
                    if (saved.matchedCount !== 1) throw new Error('Could not save discussion identity');
                },
            });
            if (!result.ok) throw new ConflictException({ clientId, ...result });
            return { clientId, ...result };
        } finally {
            this.running = false;
        }
    }

    /** Active channel for tg-aut / promote boot: username and ID only, never the owner mobile. */
    async activeFor(clientId: string): Promise<{ clientId: string; username: string | null; channelId: string | null }> {
        const doc = await this.model.findOne({ clientId, status: 'active' }, { _id: 0, username: 1, channelId: 1 }).lean().exec();
        return { clientId, username: doc?.username ?? null, channelId: doc?.channelId ?? null };
    }

    /** The CMS bot: the most recently validated active CLIENT_UPDATES bot. */
    private async cmsBot(): Promise<BotRef | null> {
        const bots = (await this.botsService.getBots(ChannelCategory.CLIENT_UPDATES)) as unknown as Array<Record<string, any>>;
        const live = bots
            .filter((b) => b.lifecycle === 'active_verified' && b.status === 'active' && b.username && b.token)
            .sort((a, b) => new Date(b.lastValidatedAt ?? 0).getTime() - new Date(a.lastValidatedAt ?? 0).getTime());
        return live[0] ? { username: String(live[0].username).replace(/^@/, ''), token: String(live[0].token) } : null;
    }

    /**
     * Owner v4 (owner 2026-12-07): the bot-repair dormant picker, non +91, least recently active first, minus mains,
     * existing channel owners and any mobile with a live lease (or parked / unreadable guard).
     */
    private async pickOwnerMobile(): Promise<string | null> {
        const dormant = await this.usersService.getDormantAccounts(OWNER_CANDIDATES, 30, { foreignOnly: true, oldestFirst: true });
        const mains = new Set((await this.clientService.findAll()).map((c) => canonMobile(c.mobile)).filter((m): m is string => !!m));
        const db = (this.model as unknown as { db?: DbLike & ParkedGuardDb }).db;
        const owners = await readChannelOwnerMobiles(db);
        for (const cand of eligibleOwners(dormant as unknown as Array<{ mobile?: string; tgId?: string; lastActive?: string }>, { mains, owners })) {
            const use = await checkPoolSessionInUse(db, cand.mobile, null);
            if (!use.busy) return cand.mobile;
            this.logger.log(`client-channel kind=owner_skip mobile=${maskMobile(cand.mobile)} reason=${use.reason}`);
        }
        return null;
    }
}

/** createOwnedChannel stages that end before CreateChannel is sent: no channel can exist, so the reservation is released. */
const NO_CHANNEL_STAGES: ReadonlySet<string> = new Set(['precheck', 'lease', 'connect', 'check_username']);

/** How many dormant candidates to read (least recently active first) before the lease checks. */
const OWNER_CANDIDATES = 20;

async function botApi(token: string, method: string, params: Record<string, unknown>): Promise<any> {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json().catch(() => null) as { ok?: boolean; result?: unknown; description?: string } | null;
    if (!body?.ok) throw new Error(`bot ${method}: ${body?.description ?? `HTTP ${res.status}`}`);
    return body.result;
}

/** Bot API only (no user session): the username resolves to a channel and the bot is an administrator there. */
export async function verifyChannel(bot: BotRef, username: string): Promise<{ resolves: boolean; botAdmin: boolean; chatId?: string; autoDelete?: number; error?: string }> {
    try {
        const chat = await botApi(bot.token, 'getChat', { chat_id: `@${username}` });
        const resolves = chat?.type === 'channel' && String(chat?.username ?? '').toLowerCase() === username.toLowerCase();
        const member = await botApi(bot.token, 'getChatMember', { chat_id: chat.id, user_id: Number(bot.token.split(':')[0]) });
        return {
            resolves, botAdmin: member?.status === 'administrator', chatId: chat?.id != null ? String(chat.id) : undefined,
            autoDelete: Number(chat?.message_auto_delete_time ?? 0),
        };
    } catch (error) {
        return { resolves: false, botAdmin: false, error: error instanceof Error ? error.message : String(error) };
    }
}
