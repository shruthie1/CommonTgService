import { Inject, Injectable, Logger, forwardRef } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { BotsService } from '../bots/bots.service';
import { ChannelCategory } from '../bots/channel-category.enum';
import { ClientService } from '../clients/client.service';
import { getApiKey } from '../../utils/apiKey';
import { CLIENT_CHANNEL_MODEL, ClientChannelDocument } from './client-channel.schema';

const DAY = 86_400_000;
type PostingChannel = Pick<ClientChannelDocument,
    '_id' | 'clientId' | 'channelId' | 'admins' | 'lastPostKind' | 'lastPostText'>;
class PostRequestError extends Error {
    constructor(readonly retryAfterMs = 0) { super('Channel post request failed'); }
}
// Gemma first (the promotion-text models), then Gemini 3.1 Flash Lite as the fallback (owner 2026-12-08).
const POST_MODELS = ['gemma-4-26b-a4b-it', 'gemma-4-31b-it', 'gemini-3.1-flash-lite'] as const;
const POST_PROMPT = 'Write one very short Telegram channel post body for a late-night update by girlfriend to her secret lover, consisting of two short lines separated by a double line break (one blank line between them), max 60 characters per line and 120 characters total, in natural casual simple Indian English. Use a warm, seductive, teasing private-chat tone like a daily room check-in ("back in my room now," "I\'m available now," "shall we start?") with soft invitations and gentle flirting, never crude. Avoid forced slang, regional stereotypes, and repetitive catchphrases; use at most two emojis. Use light Telegram formatting (such as bold or italics) to highlight key teasing phrases, and include no headings, links, or handles (these are added by the publisher). End with a light teasing or preference question inviting an emoji reaction.';
// The model marks emphasis as Markdown (**bold**, *italic*, _italic_); the post is sent as HTML.
const MARKUP = /\*\*(.+?)\*\*|\*(.+?)\*|_(.+?)_/g;
function visibleText(text: string): string {
    return text.replace(MARKUP, (_m, b, i, u) => b ?? i ?? u);
}
function markdownToHtml(escaped: string): string {
    return escaped.replace(MARKUP, (_m, b, i, u) => (b !== undefined ? `<b>${b}</b>` : `<i>${i ?? u}</i>`));
}
let geminiKeyIndex = 0;
function geminiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
    return Object.entries(env).filter(([name, value]) => name.startsWith('GEMINI_KEY_') && value).map(([, value]) => value as string);
}
export function clientChannelPostIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.CLIENT_CHANNEL_POST_INTERVAL_DAYS;
    const days = raw?.trim() ? Number(raw) : 3;
    return Number.isFinite(days) && days > 0 && days * DAY < 8e15 ? days * DAY : 3 * DAY;
}

/** Small random delay after the minimum interval; initial slots spread over the entire interval. */
export function nextChannelPostAt(now: Date, interval: number, initial = false, random = Math.random): Date {
    return new Date(now.getTime() + (initial ? random() * interval : interval + random() * Math.min(interval / 10, 6 * 3_600_000)));
}

export function formatClientChannelPost(text: string): string {
    // Body only: no heading and no link (owner 2026-12-08).
    return markdownToHtml(text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
}

@Injectable()
export class ClientChannelPostsService {
    private readonly logger = new Logger(ClientChannelPostsService.name);
    private running = false;

    constructor(
        @InjectModel(CLIENT_CHANNEL_MODEL) private readonly model: Model<ClientChannelDocument>,
        @Inject(forwardRef(() => ClientService)) private readonly clients: ClientService,
        @Inject(forwardRef(() => BotsService)) private readonly bots: BotsService,
    ) {}

    async runDuePosts(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            const interval = clientChannelPostIntervalMs();
            const channels = await this.model.find({ status: 'active', channelId: { $type: 'string', $ne: '' } }).lean();
            for (const channel of channels) {
                try {
                    const now = new Date();
                    if (!channel.nextPostAt) {
                        // Null also matches old documents with no scheduling fields. Atomic across CMS instances.
                        await this.model.updateOne({ _id: channel._id, status: 'active', nextPostAt: null }, {
                            $set: { nextPostAt: nextChannelPostAt(now, interval, true) },
                        });
                        continue;
                    }
                    if (new Date(channel.nextPostAt) > now) continue;
                    await this.publish(channel, now, interval);
                } catch (error) {
                    // Never log provider requests, bot tokens, sessions, or raw HTTP errors.
                    this.logger.warn(`Client-channel post deferred for ${channel.clientId}`);
                    const retryAfter = error instanceof PostRequestError ? error.retryAfterMs : 0;
                    try {
                        // Preflight/content failures back off an hour. A server rate-limit wait can
                        // extend even a reserved send slot; it never shortens another worker's claim.
                        await this.model.updateOne({ _id: channel._id, status: 'active' }, {
                            $max: { nextPostAt: new Date(Date.now() + Math.max(3_600_000, retryAfter)) },
                        });
                    } catch { this.logger.warn('Unable to persist channel-post backoff'); }
                }
            }
        } finally {
            this.running = false;
        }
    }

    private async publish(channel: PostingChannel, now: Date, interval: number): Promise<void> {
        const keys = geminiKeys();
        if (!keys.length) return;
        const client = await this.clients.findOne(channel.clientId, true);
        if (!client?.username || !/^[a-zA-Z0-9_]{4,64}$/.test(client.username.replace(/^@/, ''))) return;
        const bots = await this.bots.getBots(ChannelCategory.CLIENT_UPDATES);
        const admins = new Set((channel.admins ?? []).map((name: string) => name.replace(/^@/, '').toLowerCase()));
        const bot = bots.filter((item) => item.lifecycle === 'active_verified' && item.status === 'active' && item.token
                && admins.has(item.username?.replace(/^@/, '').toLowerCase()))
            .sort((a, b) => new Date(b.lastValidatedAt ?? 0).getTime() - new Date(a.lastValidatedAt ?? 0).getTime())[0];
        if (!bot) return;
        const member = await this.botApi(bot.token, 'getChatMember', {
            chat_id: channel.channelId, user_id: Number(bot.token.split(':')[0]),
        });
        if (!['creator', 'administrator'].includes(member.status) || member.can_post_messages === false) return;

        const kind = channel.lastPostKind !== 'availability' && await this.isOnline(client.repl)
            ? 'availability' : 'engagement';
        const text = await this.generate(keys, client.name, kind, channel.lastPostText);
        const post = formatClientChannelPost(text);
        // Recheck after generation so an availability post isn't sent on stale health evidence.
        if (kind === 'availability' && !await this.isOnline(client.repl)) return;
        const attemptAt = new Date();
        const claimed = await this.model.findOneAndUpdate({
            _id: channel._id, status: 'active', channelId: channel.channelId, nextPostAt: { $lte: now },
        }, { $set: { nextPostAt: nextChannelPostAt(attemptAt, interval), lastPostAttemptAt: attemptAt } }, { new: true }).lean();
        if (!claimed) return;
        // Reserve the next slot BEFORE sending. Telegram Bot API has no idempotency key:
        // a timeout/crash may have delivered, so never retry or fail over that send.
        const sent = await this.botApi(bot.token, 'sendMessage', {
            chat_id: channel.channelId, text: post, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
        });
        await this.model.updateOne({ _id: channel._id }, { $set: {
            lastPublishedAt: new Date(), lastPublishedMessageId: sent.message_id, lastPostKind: kind, lastPostText: text,
        } });
        this.logger.log(`Published ${kind} post for ${channel.clientId}`);
    }

    private async isOnline(base: string): Promise<boolean> {
        if (!base) return false;
        try {
            const response = await fetch(`${base.replace(/\/$/, '')}/telegram-health`, {
                headers: { 'x-api-key': getApiKey() }, signal: AbortSignal.timeout(8000),
            });
            if (!response.ok) return false;
            const health = await response.json();
            return health.connected === true && health.status === 'healthy';
        } catch { return false; }
    }

    private async generate(keys: string[], name: string, kind: string, previous: string): Promise<string> {
        // Gemini API, GEMINI_KEY_* keys rotated per call, next model on failure. Gemma takes no system instruction,
        // so every model gets the same single user prompt.
        const prompt = `${POST_PROMPT}\n\n${JSON.stringify({ persona: name, kind, previous: previous ?? '' })}`;
        let retryAfterMs = 0;
        let raw: string | undefined;
        for (const model of POST_MODELS) {
            const key = keys[geminiKeyIndex++ % keys.length];
            try {
                const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
                    method: 'POST', signal: AbortSignal.timeout(10_000),
                    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: [{ role: 'user', parts: [{ text: prompt }] }],
                        generationConfig: {
                            responseMimeType: 'application/json', temperature: 1, maxOutputTokens: 200,
                            responseSchema: { type: 'OBJECT', properties: { message: { type: 'STRING' } }, required: ['message'] },
                        },
                    }),
                });
                if (!response.ok) {
                    const seconds = Number(response.headers?.get('retry-after'));
                    retryAfterMs = Math.max(retryAfterMs, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0);
                    continue;
                }
                const data = await response.json();
                raw = (data.candidates?.[0]?.content?.parts ?? [])
                    .filter((part: any) => !part.thought).map((part: any) => part.text ?? '').join('').trim();
                break;
            } catch {
                // Timeout or network failure: try the next model.
            }
        }
        if (raw === undefined) throw new PostRequestError(retryAfterMs);
        let text: unknown = raw;
        try { text = JSON.parse(raw)?.message; } catch { /* plain text reply; the checks below decide */ }
        // Two lines, with at most one blank line between them; stored as "line1\n\nline2".
        const rawLines = typeof text === 'string' ? text.trim().split(/\r?\n/) : [];
        const lines = rawLines.map((line) => line.trim()).filter(Boolean);
        const post = lines.join('\n\n');
        if (lines.length !== 2 || rawLines.length > 3 || visibleText(lines.join('\n')).length > 120 || lines.some((line) => visibleText(line).length > 60) || post === previous || /https?:|www\.|t\.me\/|@[a-zA-Z0-9_]/i.test(post)) {
            throw new Error('Invalid generated post');
        }
        return post;
    }

    private async botApi(token: string, method: string, body: object): Promise<any> {
        const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
        });
        const data = await response.json();
        if (!response.ok || !data.ok) {
            const seconds = Number(data.parameters?.retry_after);
            throw new PostRequestError(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0);
        }
        return data.result;
    }
}
