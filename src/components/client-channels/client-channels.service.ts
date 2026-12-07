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
import { joinAndReactToClientChannel } from './client-channel-engagement';
import {
    canonMobile, eligibleOwners, readChannelOwnerMobiles, usernameVariants, type DbLike,
} from './client-channel-create';

export interface BotRef { username: string; token: string }

export type ClientChannelRunResult =
    | { ok: true; clientId: string; source: 'reused' | 'new'; username: string; channelId: string | null; owner: string | null; existing?: boolean; adopted?: boolean; verify?: { resolves: boolean; botAdmin: boolean } }
    | { ok: false; clientId: string; stage: string; refused?: string; error?: string; owner?: string; channelId?: string | null; username?: string };

/**
 * Per-client channels (owner 2026-12-07): create the channel and record it in clientChannels, the single source of
 * truth (clients.channelLink is retired). Nothing is posted. One client per call; a second call while one runs gets 409.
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
    ) {}

    async engageRandomChannel(client: TelegramClient): Promise<void> {
        const [channel] = await this.model.aggregate<{ channelId: string; username: string }>([
            { $match: { status: 'active', channelId: { $type: 'string', $ne: '' }, username: { $type: 'string', $ne: '' } } },
            { $sample: { size: 1 } },
            { $project: { _id: 0, channelId: 1, username: 1 } },
        ]);
        if (channel) await joinAndReactToClientChannel(client, channel);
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
                if (created.channelId) await this.model.updateOne({ _id: reservation._id, status: 'pending' }, { $set: { channelId: created.channelId } });
                this.logger.warn(`client-channel kind=owner_kept_pending client=${clientId} owner=${masked} stage=${created.stage}`);
            }
            return { ok: false, clientId, stage: created.stage, refused: created.refused, error: created.error, owner: masked, channelId: created.channelId };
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
     * A pending doc for the client: re-verify the channel it recorded (bot resolves it by username and is admin). Pass:
     * finalise to active, as a normal success. Fail, or no channel id: `pending_unresolved`, nothing created. An
     * operator then fixes the channel by hand (public username + CMS bot admin) and runs again, or retires the doc.
     */
    private async resolvePending(clientId: string, pending: Record<string, any>, bot: BotRef): Promise<ClientChannelRunResult> {
        const owner = pending.ownerMobile ? maskMobile(pending.ownerMobile) : undefined;
        const unresolved = (error: string): ClientChannelRunResult => ({
            ok: false, clientId, stage: 'pending_unresolved', error, owner, channelId: pending.channelId ?? null, username: pending.username,
        });
        if (!pending.channelId) return unresolved('pending reservation has no channel id; check the owner account by hand');
        const { chatId, ...verify } = await verifyChannel(bot, pending.username);
        const sameChannel = chatId === String(pending.channelId);
        if (!verify.resolves || !verify.botAdmin || !sameChannel) {
            return unresolved(`resolves=${verify.resolves} botAdmin=${verify.botAdmin} sameChannel=${sameChannel}${verify.error ? ` ${verify.error}` : ''}`);
        }
        await this.model.updateOne({ _id: pending._id, status: 'pending' }, { $set: { status: 'active', admins: [bot.username], createdAt: new Date() } });
        return { ok: true, clientId, source: 'new', username: pending.username, channelId: pending.channelId, owner: owner ?? null, adopted: true, verify };
    }

    /**
     * The client's active channel for tg-aut / promote boot: username and id only, never the owner mobile.
     * No active doc: both null.
     */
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
export async function verifyChannel(bot: BotRef, username: string): Promise<{ resolves: boolean; botAdmin: boolean; chatId?: string; error?: string }> {
    try {
        const chat = await botApi(bot.token, 'getChat', { chat_id: `@${username}` });
        const resolves = chat?.type === 'channel' && String(chat?.username ?? '').toLowerCase() === username.toLowerCase();
        const member = await botApi(bot.token, 'getChatMember', { chat_id: chat.id, user_id: Number(bot.token.split(':')[0]) });
        return { resolves, botAdmin: member?.status === 'administrator', chatId: chat?.id != null ? String(chat.id) : undefined };
    } catch (error) {
        return { resolves: false, botAdmin: false, error: error instanceof Error ? error.message : String(error) };
    }
}
