import { Api } from 'telegram';
import { sleep } from 'telegram/Helpers';
import { EntityLike } from 'telegram/define';
import { contains } from '../../../utils';
import {
    TgContext, ChatListResult, ChatStatistics, MessageStats, TopPrivateChat, TopPrivateChatsResult,
    PerChatCallStats, EngagementWeights, SelfMessagesInfo, ChatSettingsUpdate,
    ChatFolderCreateOptions, ChatFolder, MessageItem, TopSenderInfo,
    MediaInfo, ChatMediaCounts, ChatCallHistory, CallHistoryEntry, PaginatedMessages,
} from './types';
import {
    downloadFileFromUrl, toISODate, toTimeString,
    extractMediaInfo, getUserOnlineStatus, bufferToBase64DataUrl,
    getMediaType, resolveEntityToSenderInfo,
} from './helpers';
import { getThumbnailBuffer } from './media-operations';
import { CustomFile } from 'telegram/client/uploads';
import { Dialog } from 'telegram/tl/custom/dialog';
import bigInt from 'big-integer';
import { retryStatsRequest } from './stats-retry';

const SYSTEM_CHAT_IDS = new Set(['777000']);

// ---- Entity resolution ----

export async function safeGetEntityById(ctx: TgContext, entityId: string): Promise<Api.TypeUser | Api.TypeChat | Api.PeerChannel | null> {
    if (!ctx.client) throw new Error('Client not initialized');

    try {
        return await ctx.client.getEntity(entityId);
    } catch (error) {
        ctx.logger.info(ctx.phoneNumber, `Failed to get entity directly for ${entityId}, searching in dialogs: ${(error as Error)?.message ?? String(error)}`);
        try {
            for await (const dialog of ctx.client.iterDialogs({})) {
                const entity = dialog.entity;
                const dialogId = entity.id.toString();

                if (dialogId === entityId.toString()) return entity;
                if (dialogId.startsWith('-100')) {
                    if (dialogId.substring(4) === entityId.toString()) return entity;
                } else {
                    if (`-100${dialogId}` === entityId.toString()) return entity;
                }
            }
            ctx.logger.info(ctx.phoneNumber, `Entity ${entityId} not found in dialogs either`);
            return null;
        } catch (dialogError) {
            ctx.logger.error(ctx.phoneNumber, 'Error while searching dialogs:', dialogError);
            return null;
        }
    }
}

// ---- Basic getters ----

export async function getMe(ctx: TgContext): Promise<Api.User> {
    if (!ctx.client) throw new Error('Client is not initialized');
    try {
        return <Api.User>await ctx.client.getMe();
    } catch (error) {
        ctx.logger.error(ctx.phoneNumber, 'Error getting user info:', error);
        throw error;
    }
}

export async function getchatId(ctx: TgContext, username: string): Promise<Api.TypeInputPeer> {
    if (!ctx.client) throw new Error('Client is not initialized');
    return await ctx.client.getInputEntity(username);
}

export async function getEntity(ctx: TgContext, entity: EntityLike): Promise<Api.User | Api.Chat | Api.Channel> {
    return await ctx.client?.getEntity(entity) as Api.User | Api.Chat | Api.Channel;
}

export async function getMessages(ctx: TgContext, entityLike: Api.TypeEntityLike, limit: number = 8, offsetId: number = 0): Promise<PaginatedMessages> {
    const fetchLimit = limit + 1;
    const messages = await ctx.client.getMessages(entityLike, { limit: fetchLimit, offsetId });

    const hasMore = messages.length > limit;
    const slicedMessages = hasMore ? messages.slice(0, limit) : messages;

    const senderIds = new Set<string>();
    for (const msg of slicedMessages) {
        const sid = msg.senderId?.toString();
        if (sid) senderIds.add(sid);
    }
    const entityCache = new Map<string, Api.User | Api.Chat | Api.Channel | null>();
    await Promise.all(Array.from(senderIds).map(async (sid) => {
        try {
            const entity = await safeGetEntityById(ctx, sid);
            entityCache.set(sid, entity as Api.User | Api.Chat | Api.Channel | null);
        } /* istanbul ignore next -- safeGetEntityById swallows all resolution errors internally and only throws when the client is missing, which cannot happen here */ catch (error) {
            ctx.logger.warn(ctx.phoneNumber, `Sender lookup failed: ${(error as Error)?.message ?? String(error)}`);
            entityCache.set(sid, null);
        }
    }));

    const messageList = await Promise.all(slicedMessages.map(async (message: Api.Message) => {
        const senderId = message.senderId?.toString() || '';
        const senderEntity = entityCache.get(senderId) || null;
        const sender = resolveEntityToSenderInfo(senderEntity as Api.User | Api.Chat | Api.Channel | null, senderId, !!message.out);

        let media: MediaInfo | null = null;
        if (message.media && !(message.media instanceof Api.MessageMediaEmpty)) {
            const thumbBuffer = await getThumbnailBuffer(ctx, message);
            media = extractMediaInfo(message, thumbBuffer);
        }

        let forwardedFrom: string | null = null;
        if (message.fwdFrom) {
            const fwdId = message.fwdFrom.fromId;
            if (fwdId instanceof Api.PeerUser) {
                const fwdEntity = entityCache.get(fwdId.userId.toString());
                if (fwdEntity instanceof Api.User) {
                    forwardedFrom = `${fwdEntity.firstName || ''} ${fwdEntity.lastName || ''}`.trim() || fwdId.userId.toString();
                } else {
                    forwardedFrom = fwdId.userId.toString();
                }
            } else if (fwdId instanceof Api.PeerChannel) {
                forwardedFrom = fwdId.channelId.toString();
            } else if (message.fwdFrom.fromName) {
                forwardedFrom = message.fwdFrom.fromName;
            }
        }

        const msgDate = message.date ?? 0;
        return {
            id: message.id,
            text: message.message || '',
            date: toISODate(msgDate),
            time: toTimeString(msgDate),
            dateUnix: msgDate,
            out: !!message.out,
            senderId,
            sender,
            media,
            isEdited: !!message.editDate,
            editDate: message.editDate ? toISODate(message.editDate) : null,
            isPinned: !!message.pinned,
            isForwarded: !!message.fwdFrom,
            forwardedFrom,
            replyToMessageId: message.replyTo?.replyToMsgId ?? null,
            groupedId: message.groupedId ? message.groupedId.toString() : null,
            views: message.views ?? null,
            forwards: message.forwards ?? null,
            reactions: message.reactions ? formatReactions(message.reactions) : null,
        };
    }));

    const lastMessage = slicedMessages[slicedMessages.length - 1];
    const nextOffsetId = lastMessage ? lastMessage.id : 0;

    return {
        messages: messageList,
        pagination: {
            hasMore,
            nextOffsetId,
            total: messageList.length,
        },
    };
}

export async function getAllChats(ctx: TgContext): Promise<ReturnType<Api.TypeChat['toJSON']>[]> {
    if (!ctx.client) throw new Error('Client is not initialized');
    const chatData: ReturnType<Api.TypeChat['toJSON']>[] = [];
    let total = 0;

    for await (const chat of ctx.client.iterDialogs({ limit: 500 })) {
        const chatEntity = chat.entity.toJSON();
        chatData.push(chatEntity);
        total++;
    }

    ctx.logger.info(ctx.phoneNumber, 'TotalChats:', total);
    return chatData;
}

function formatReactions(reactions: Api.MessageReactions): { reaction: string; count: number }[] {
    if (!reactions?.results?.length) return [];
    return reactions.results.map((r: { reaction?: Api.TypeReaction; count?: number }) => {
        let reaction = '';
        if (r.reaction instanceof Api.ReactionEmoji) reaction = r.reaction.emoticon ?? '';
        else if (r.reaction instanceof Api.ReactionCustomEmoji) reaction = `documentId:${(r.reaction as Api.ReactionCustomEmoji).documentId}`;
        else if (r.reaction && typeof (r.reaction as any).emoticon === 'string') reaction = (r.reaction as any).emoticon;
        return { reaction, count: r.count ?? 0 };
    }).filter(x => (x.count ?? 0) > 0);
}

/**
 * @param offset    Message id to anchor on. Telegram walks newest -> oldest, so this returns
 *                  messages OLDER than `offset`. 0 (default) starts from the newest message.
 * @param addOffset Window shift relative to the anchor. 0 (default) preserves the original
 *                  older-than behaviour. A NEGATIVE value returns messages NEWER than `offset`,
 *                  which is what lets a client open a search hit and scroll ABOVE it as well as
 *                  below. Without this, a specific message could be located but never shown in
 *                  context — the whole point of jump-to-message.
 */
export async function getMessagesNew(ctx: TgContext, chatId: string, offset: number = 0, limit: number = 20, addOffset: number = 0): Promise<PaginatedMessages> {
    // Request one extra message to determine if there are more pages
    const fetchLimit = limit + 1;
    const messages = await ctx.client.getMessages(chatId, { offsetId: offset, limit: fetchLimit, addOffset });

    const hasMore = messages.length > limit;
    const slicedMessages = hasMore ? messages.slice(0, limit) : messages;

    const senderIds = new Set<string>();
    for (const msg of slicedMessages) {
        const sid = msg.senderId?.toString();
        if (sid) senderIds.add(sid);
    }
    const entityCache = new Map<string, Api.User | Api.Chat | Api.Channel | null>();
    await Promise.all(Array.from(senderIds).map(async (sid) => {
        try {
            const entity = await safeGetEntityById(ctx, sid);
            entityCache.set(sid, entity as Api.User | Api.Chat | Api.Channel | null);
        } /* istanbul ignore next -- safeGetEntityById swallows all resolution errors internally and only throws when the client is missing, which cannot happen here */ catch (error) {
            ctx.logger.warn(ctx.phoneNumber, `Sender lookup failed: ${(error as Error)?.message ?? String(error)}`);
            entityCache.set(sid, null);
        }
    }));

    const messageList = await Promise.all(slicedMessages.map(async (message: Api.Message) => {
        const senderId = message.senderId?.toString() || '';
        const senderEntity = entityCache.get(senderId) || null;
        const sender = resolveEntityToSenderInfo(senderEntity as Api.User | Api.Chat | Api.Channel | null, senderId, !!message.out);

        let media: MediaInfo | null = null;
        if (message.media && !(message.media instanceof Api.MessageMediaEmpty)) {
            const thumbBuffer = await getThumbnailBuffer(ctx, message);
            media = extractMediaInfo(message, thumbBuffer);
        }

        let forwardedFrom: string | null = null;
        if (message.fwdFrom) {
            const fwdId = message.fwdFrom.fromId;
            if (fwdId instanceof Api.PeerUser) {
                const fwdEntity = entityCache.get(fwdId.userId.toString());
                if (fwdEntity instanceof Api.User) {
                    forwardedFrom = `${fwdEntity.firstName || ''} ${fwdEntity.lastName || ''}`.trim() || fwdId.userId.toString();
                } else {
                    forwardedFrom = fwdId.userId.toString();
                }
            } else if (fwdId instanceof Api.PeerChannel) {
                forwardedFrom = fwdId.channelId.toString();
            } else if (message.fwdFrom.fromName) {
                forwardedFrom = message.fwdFrom.fromName;
            }
        }

        const msgDate = message.date ?? 0;
        return {
            id: message.id,
            text: message.message || '',
            date: toISODate(msgDate),
            time: toTimeString(msgDate),
            dateUnix: msgDate,
            out: !!message.out,
            senderId,
            sender,
            media,
            isEdited: !!message.editDate,
            editDate: message.editDate ? toISODate(message.editDate) : null,
            isPinned: !!message.pinned,
            isForwarded: !!message.fwdFrom,
            forwardedFrom,
            replyToMessageId: message.replyTo?.replyToMsgId ?? null,
            groupedId: message.groupedId ? message.groupedId.toString() : null,
            views: message.views ?? null,
            forwards: message.forwards ?? null,
            reactions: message.reactions ? formatReactions(message.reactions) : null,
        };
    }));

    // The last message's ID serves as the cursor for the next page
    const lastMessage = slicedMessages[slicedMessages.length - 1];
    const nextOffsetId = lastMessage ? lastMessage.id : 0;

    return {
        messages: messageList,
        pagination: {
            hasMore,
            nextOffsetId,
            total: messageList.length,
        },
    };
}

// ---- Self messages info ----

export async function getSelfMSgsInfo(ctx: TgContext, limit: number = 500): Promise<SelfMessagesInfo> {
    if (!ctx.client) throw new Error('Client is not initialized');

    try {
        const maxLimit = Math.min(Math.max(limit, 1), 10000);
        const movieKeywords = ['movie', 'series', '1080', '720', 'terabox', '640', 'title', 'aac', '265', '264', 'instagr', 'hdrip', 'mkv', 'hq', '480', 'blura', 's0', 'se0', 'uncut'];

        // Exact Saved Messages totals in one call: messages.getSearchCounters with Photos + Video filters.
        // Counters are read by their returned `filter`, not by position.
        const counters = await retryStatsRequest(() => ctx.client.invoke(new Api.messages.GetSearchCounters({
            peer: 'me',
            filters: [new Api.InputMessagesFilterPhotos(), new Api.InputMessagesFilterVideo()],
        })));
        let photoCount = 0;
        let videoCount = 0;
        for (const counter of counters) {
            if (counter.filter instanceof Api.InputMessagesFilterPhotos) photoCount = counter.count;
            else if (counter.filter instanceof Api.InputMessagesFilterVideo) videoCount = counter.count;
        }

        // Sender-filtered searches are the exact existing definition of "own".
        // Forward headers (especially in a truncated window) are not equivalent.
        const [ownPhotos, ownVideos, history] = await Promise.all([
            retryStatsRequest(() => ctx.client.getMessages('me', { filter: new Api.InputMessagesFilterPhotos(), limit: 1, fromUser: 'me' })),
            retryStatsRequest(() => ctx.client.getMessages('me', { filter: new Api.InputMessagesFilterVideo(), limit: 1, fromUser: 'me' })),
            retryStatsRequest(() => ctx.client.getMessages('me', { limit: maxLimit })),
        ]);
        // Telegram marks approximate counters explicitly. Fall back to the old exact
        // search when necessary; never store an approximate count as an optimization.
        for (const counter of counters) {
            if (!counter.inexact) continue;
            const exact = await retryStatsRequest(() => ctx.client.getMessages('me', { filter: counter.filter, limit: 1 }));
            if (counter.filter instanceof Api.InputMessagesFilterPhotos) photoCount = exact.total ?? 0;
            if (counter.filter instanceof Api.InputMessagesFilterVideo) videoCount = exact.total ?? 0;
        }
        const ownPhotoCount = ownPhotos.total ?? 0;
        const ownVideoCount = ownVideos.total ?? 0;
        let movieCount = 0;
        for (const message of history) {
            if (message?.text && contains(message.text.toLowerCase(), movieKeywords)) movieCount++;
        }
        const analyzedMessages = history.length;
        const totalMessages = history.total ?? analyzedMessages;
        const otherPhotoCount = Math.max(0, photoCount - ownPhotoCount);
        const otherVideoCount = Math.max(0, videoCount - ownVideoCount);

        ctx.logger.info(ctx.phoneNumber, `getSelfMSgsInfo: Analyzed ${analyzedMessages} messages`, {
            photoCount, videoCount, movieCount, total: totalMessages,
        });

        return {
            total: totalMessages, photoCount, videoCount, movieCount,
            ownPhotoCount,
            otherPhotoCount,
            ownVideoCount,
            otherVideoCount,
            analyzedMessages,
        };
    } catch (error) {
        ctx.logger.error(ctx.phoneNumber, 'Error in getSelfMSgsInfo:', error);
        throw error;
    }
}

/**
 * Dialog totals from one full iterDialogs pass (messages.getDialogs, all folders incl. archived).
 * channels = broadcast channels + groups (the same set the pools count as joined channels);
 * personalChats = private chats with real users (no bots, no Saved Messages, no service account).
 */
export async function getDialogCounts(ctx: TgContext): Promise<{ totalChats: number; channels: number; personalChats: number; recentDialogs: Dialog[] }> {
    if (!ctx.client) throw new Error('Client is not initialized');
    const recentDialogs: Dialog[] = [];
    let totalChats = 0;
    let channels = 0;
    let personalChats = 0;
    for await (const dialog of ctx.client.iterDialogs({})) {
        totalChats++;
        if (recentDialogs.length < 5) recentDialogs.push(dialog);
        if (dialog.isChannel || dialog.isGroup) {
            channels++;
        } else if (dialog.isUser && dialog.entity instanceof Api.User) {
            const user = dialog.entity;
            if (!user.bot && !user.self && !SYSTEM_CHAT_IDS.has(user.id.toString())) personalChats++;
        }
    }
    return { totalChats, channels, personalChats, recentDialogs };
}

// ---- Chat stats ----

export async function getChatStatistics(ctx: TgContext, chatId: string, period: 'day' | 'week' | 'month'): Promise<ChatStatistics> {
    if (!ctx.client) throw new Error('Client not initialized');

    const now = Math.floor(Date.now() / 1000);
    const periodInSeconds = { day: 24 * 60 * 60, week: 7 * 24 * 60 * 60, month: 30 * 24 * 60 * 60 }[period];

    const messages = await ctx.client.getMessages(chatId, { limit: 100, offsetDate: now - periodInSeconds });

    return {
        period,
        totalMessages: messages.length,
        uniqueSenders: new Set(messages.map(m => m.fromId?.toString()).filter(Boolean)).size,
        messageTypes: {
            text: messages.filter(m => !m.media && m.message).length,
            photo: messages.filter(m => m.media && m.media.className === 'MessageMediaPhoto').length,
            video: messages.filter(m => {
                if (!m.media || m.media.className !== 'MessageMediaDocument') return false;
                const doc = (m.media as Api.MessageMediaDocument).document;
                return doc && 'mimeType' in doc && (doc as Api.Document).mimeType?.startsWith('video/');
            }).length,
            voice: messages.filter(m => {
                if (!m.media || m.media.className !== 'MessageMediaDocument') return false;
                const doc = (m.media as Api.MessageMediaDocument).document;
                return doc && 'mimeType' in doc && (doc as Api.Document).mimeType?.startsWith('audio/');
            }).length,
            other: messages.filter(m => m.media && !['MessageMediaPhoto', 'MessageMediaDocument'].includes(m.media.className)).length,
        },
        topSenders: await (async () => {
            const rawSenders = Object.entries(
                messages.reduce((acc, msg) => {
                    const senderId = msg.fromId?.toString();
                    if (senderId) acc[senderId] = (acc[senderId] || 0) + 1;
                    return acc;
                }, {} as Record<string, number>)
            ).sort(([, a], [, b]) => b - a).slice(0, 10);

            return Promise.all(rawSenders.map(async ([id, count]): Promise<TopSenderInfo> => {
                let name = 'Unknown';
                let username: string | null = null;
                try {
                    const entity = await safeGetEntityById(ctx, id);
                    if (entity instanceof Api.User) {
                        name = `${entity.firstName || ''} ${entity.lastName || ''}`.trim() || 'Unknown';
                        username = entity.username || null;
                    } else if (entity instanceof Api.Channel) {
                        name = entity.title || 'Unknown';
                        username = entity.username || null;
                    } else if (entity instanceof Api.Chat) {
                        name = entity.title || 'Unknown';
                    }
                } catch (error) { ctx.logger.warn(ctx.phoneNumber, `Sender lookup failed: ${(error as Error)?.message ?? String(error)}`); }
                return { id, name, username, count };
            }));
        })(),
        mostActiveHours: Object.entries(
            messages.reduce((acc, msg) => {
                const hour = new Date(msg.date * 1000).getHours();
                acc[hour] = (acc[hour] || 0) + 1;
                return acc;
            }, {} as Record<number, number>)
        ).sort(([, a], [, b]) => b - a).map(([hour, count]) => ({ hour: Number(hour), count })),
    };
}

export async function getMessageStats(ctx: TgContext, options: {
    chatId: string; period: 'day' | 'week' | 'month'; fromDate?: Date;
}): Promise<MessageStats> {
    if (!ctx.client) throw new Error('Client not initialized');

    const now = options.fromDate || new Date();
    const startDate = new Date(now);
    switch (options.period) {
        case 'day': startDate.setDate(startDate.getDate() - 1); break;
        case 'week': startDate.setDate(startDate.getDate() - 7); break;
        case 'month': startDate.setMonth(startDate.getMonth() - 1); break;
    }

    const messages = await ctx.client.getMessages(options.chatId, {
        limit: 100, offsetDate: Math.floor(now.getTime() / 1000),
    });

    const gmt = getMediaType;
    const stats: MessageStats = {
        total: messages.length, withMedia: 0, withLinks: 0, withForwards: 0,
        byHour: new Array(24).fill(0),
        byType: { text: 0, photo: 0, video: 0, document: 0, other: 0 },
    };

    for (const msg of messages) {
        const hour = new Date(msg.date * 1000).getHours();
        stats.byHour[hour]++;
        if (msg.media) {
            stats.withMedia++;
            const mediaType = gmt(msg.media);
            stats.byType[mediaType] = (stats.byType[mediaType] || 0) + 1;
        } else if (msg.message) {
            if (msg.message.match(/https?:\/\/[^\s]+/)) stats.withLinks++;
            stats.byType.text++;
        }
        if (msg.fwdFrom) stats.withForwards++;
    }

    return stats;
}

// ---- Per-chat detail endpoints ----

export async function getChatMediaCounts(ctx: TgContext, chatId: string): Promise<ChatMediaCounts> {
    if (!ctx.client) throw new Error('Client not initialized');

    let inputPeer: Api.TypeInputPeer;
    try {
        inputPeer = await ctx.client.getInputEntity(chatId);
    } catch (error) {
        ctx.logger.warn(ctx.phoneNumber, `Input peer lookup failed: ${(error as Error)?.message ?? String(error)}`);
        // Fallback: resolve via safeGetEntityById and build InputPeer manually
        const entity = await safeGetEntityById(ctx, chatId);
        if (!entity) throw new Error(`Could not resolve entity for chatId: ${chatId}`);
        if (entity instanceof Api.User) {
            inputPeer = new Api.InputPeerUser({ userId: entity.id, accessHash: entity.accessHash ?? bigInt(0) });
        } else if (entity instanceof Api.Channel) {
            inputPeer = new Api.InputPeerChannel({ channelId: entity.id, accessHash: entity.accessHash ?? bigInt(0) });
        } else if (entity instanceof Api.Chat) {
            inputPeer = new Api.InputPeerChat({ chatId: entity.id });
        } else {
            throw new Error(`Unsupported entity type for chatId: ${chatId}`);
        }
    }

    const [countersResult, totalMessages] = await Promise.all([
        ctx.client.invoke(
            new Api.messages.GetSearchCounters({
                peer: inputPeer,
                filters: [
                    new Api.InputMessagesFilterPhotos(),
                    new Api.InputMessagesFilterVideo(),
                    new Api.InputMessagesFilterRoundVideo(),
                    new Api.InputMessagesFilterDocument(),
                    new Api.InputMessagesFilterVoice(),
                    new Api.InputMessagesFilterGif(),
                    new Api.InputMessagesFilterMusic(),
                    new Api.InputMessagesFilterUrl(),
                ],
            })
        ).catch(error => {
            ctx.logger.warn(ctx.phoneNumber, `Media counters fetch failed: ${error?.message ?? String(error)}`);
            return [];
        }),
        ctx.client.invoke(
            new Api.messages.GetHistory({
                peer: inputPeer,
                offsetId: 0,
                offsetDate: 0,
                addOffset: 0,
                limit: 1,
                maxId: 0,
                minId: 0,
                hash: bigInt(0),
            })
        ).then(r => (r as { count?: number; messages?: unknown[] }).count ?? (r as { messages?: unknown[] }).messages?.length ?? 0).catch(error => {
            ctx.logger.warn(ctx.phoneNumber, `Media history fetch failed: ${error?.message ?? String(error)}`);
            return 0;
        }),
    ]);

    const counts = countersResult as any as Array<{ count: number }>;
    const photo = counts?.[0]?.count ?? 0;
    const video = counts?.[1]?.count ?? 0;
    const roundVideo = counts?.[2]?.count ?? 0;
    const document = counts?.[3]?.count ?? 0;
    const voice = counts?.[4]?.count ?? 0;
    const gif = counts?.[5]?.count ?? 0;
    const audio = counts?.[6]?.count ?? 0;
    const link = counts?.[7]?.count ?? 0;

    return {
        totalMessages,
        photo, video, roundVideo, document, voice, gif, audio, link,
        totalMedia: photo + video + roundVideo + document + voice + gif + audio,
    };
}

export async function getCallLogStats(ctx: TgContext, maxCalls: number = 10): Promise<{ totalCalls: number, outgoing: number, incoming: number, video: number, audio: number, chats: (PerChatCallStats & { chatId: string })[] }> {
    if (!ctx.client) throw new Error('Client not initialized');

    const maxLimit = Math.min(Math.max(maxCalls, 1), 500);

    const allCallsByChat = await getCallLog(ctx, 2000);

    const callStats: (PerChatCallStats & { chatId: string })[] = [];
    for (const chatId in allCallsByChat) {
        callStats.push({ ...buildCallSummary(allCallsByChat[chatId]), chatId: chatId });
    }

    callStats.sort((a, b) => b.totalCalls - a.totalCalls);

    return { totalCalls: callStats.reduce((acc, curr) => acc + curr.totalCalls, 0), outgoing: callStats.reduce((acc, curr) => acc + curr.outgoing, 0), incoming: callStats.reduce((acc, curr) => acc + curr.incoming, 0), video: callStats.reduce((acc, curr) => acc + curr.videoCalls, 0), audio: callStats.reduce((acc, curr) => acc + curr.audioCalls, 0), chats: callStats.slice(0, maxLimit) };
}

/**
 * Fetch all call logs globally and group by chatId.
 * Returns a record mapping chatId → CallHistoryEntry[].
 * PhoneCalls filter only works with InputPeerEmpty, so we fetch all and bucket client-side.
 */
/** messages.search page cap (server returns at most 100 per call). */
const CALL_LOG_PAGE_SIZE = 100;

export async function getCallLog(ctx: TgContext, maxCalls: number = 1000): Promise<Record<string, CallHistoryEntry[]>> {
    const callsByChat: Record<string, CallHistoryEntry[]> = {};
    // messages.search returns at most 100 per page; a short page is not the end, an empty one is.
    const chunkSize = CALL_LOG_PAGE_SIZE;
    let offsetId = 0;
    let fetched = 0;

    while (fetched < maxCalls) {
        const result = <Api.messages.Messages>await retryStatsRequest(() => ctx.client.invoke(
            new Api.messages.Search({
                peer: new Api.InputPeerEmpty(),
                q: '',
                filter: new Api.InputMessagesFilterPhoneCalls({ missed: false }),
                minDate: 0,
                maxDate: 0,
                offsetId,
                addOffset: 0,
                limit: Math.min(chunkSize, maxCalls - fetched),
                maxId: 0,
                minId: 0,
                hash: bigInt(0),
            })
        ));

        const messages = (result.messages || []).slice(0, maxCalls - fetched);
        const lastMessage = messages[messages.length - 1];
        // The first offset is 0; subsequent pages must move strictly backwards.
        if (!lastMessage || (offsetId !== 0 && lastMessage.id >= offsetId)) break;
        for (const m of messages) {
            if (!((m instanceof Api.Message || m instanceof Api.MessageService) && m.action instanceof Api.MessageActionPhoneCall)) continue;
            const action = m.action as Api.MessageActionPhoneCall;

            let peerId: string | null = null;
            if (m.peerId instanceof Api.PeerUser) peerId = m.peerId.userId.toString();
            else if (m.peerId instanceof Api.PeerChat) peerId = m.peerId.chatId.toString();
            else if (m.peerId instanceof Api.PeerChannel) peerId = m.peerId.channelId.toString();
            if (!peerId) continue;

            let reason: CallHistoryEntry['reason'] = 'unknown';
            if (action.reason instanceof Api.PhoneCallDiscardReasonMissed) reason = 'missed';
            else if (action.reason instanceof Api.PhoneCallDiscardReasonBusy) reason = 'busy';
            else if (action.reason instanceof Api.PhoneCallDiscardReasonHangup) reason = 'hangup';
            else if (action.reason instanceof Api.PhoneCallDiscardReasonDisconnect) reason = 'disconnect';
            else if (action.duration && action.duration > 0) reason = 'hangup';

            if (!callsByChat[peerId]) callsByChat[peerId] = [];
            callsByChat[peerId].push({
                messageId: m.id,
                date: toISODate(m.date ?? 0),
                durationSeconds: action.duration ?? 0,
                video: !!action.video,
                outgoing: !!m.out,
                reason,
            });
        }

        fetched += messages.length;
        offsetId = lastMessage.id;
        await sleep(200);
    }

    // Sort each chat's calls by messageId desc
    for (const arr of Object.values(callsByChat)) {
        arr.sort((a, b) => b.messageId - a.messageId);
    }

    return callsByChat;
}

function buildCallSummary(calls: CallHistoryEntry[]): Omit<ChatCallHistory, 'calls'> {
    let incoming = 0, outgoing = 0, missed = 0, videoCalls = 0, audioCalls = 0;
    let totalDuration = 0, longestCall = 0;
    for (const call of calls) {
        if (call.outgoing) outgoing++;
        else incoming++;
        if (call.reason === 'missed' || call.reason === 'busy') missed++;
        if (call.video) videoCalls++;
        else audioCalls++;
        totalDuration += call.durationSeconds;
        if (call.durationSeconds > longestCall) longestCall = call.durationSeconds;
    }
    const lastCallDate = calls.length > 0 ? calls[0].date : null;
    return {
        totalCalls: calls.length,
        incoming,
        outgoing,
        missed,
        videoCalls,
        audioCalls,
        totalDuration,
        averageDuration: calls.length > 0 ? Math.round(totalDuration / calls.length) : 0,
        longestCall,
        lastCallDate,
    };
}

export async function getChatCallHistory(ctx: TgContext, chatId: string, limit: number = 100, includeCalls: boolean = false): Promise<ChatCallHistory> {
    if (!ctx.client) throw new Error('Client not initialized');

    const maxLimit = Math.min(Math.max(limit, 1), 500);

    const allCallsByChat = await getCallLog(ctx, 2000);
    const chatCalls = (allCallsByChat[chatId] ?? []).slice(0, maxLimit);

    return {
        ...buildCallSummary(chatCalls),
        ...(includeCalls && { calls: chatCalls }),
    };
}

// ---- Chat list ----

export async function getChats(ctx: TgContext, options: {
    limit?: number; offsetDate?: number; folderId?: number; archived?: boolean; peerType?: 'all' | 'user' | 'group' | 'channel'; ignorePinned?: boolean; includePhotos?: boolean;
}): Promise<ChatListResult> {
    if (!ctx.client) throw new Error('Client not initialized');

    const dialogs: Dialog[] = [];
    const limit = options.limit || 100;
    const includePhotos = options.includePhotos || false;
    const peerType = options.peerType ?? 'all';
    const folder = options.folderId !== undefined ? options.folderId : (options.archived ? 1 : 0);
    const requestLimit = peerType === 'all' ? limit : Math.min(limit * 3, 100);
    const params: Parameters<typeof ctx.client.iterDialogs>[0] = { limit: requestLimit, folder, ignorePinned: options.ignorePinned ?? false };
    if (options.offsetDate != null && options.offsetDate > 0) params.offsetDate = options.offsetDate;
    const me = await ctx.client.getMe();

    for await (const dialog of ctx.client.iterDialogs(params)) {
        const entity = dialog.entity;
        if (SYSTEM_CHAT_IDS.has(entity.id.toString())) continue;
        const match =
            peerType === 'all' ||
            (peerType === 'user' && entity instanceof Api.User) ||
            (peerType === 'group' && entity instanceof Api.Chat) ||
            (peerType === 'channel' && entity instanceof Api.Channel);
        if (match) dialogs.push(dialog);
        if (dialogs.length >= limit) break;
    }

    const last = dialogs[dialogs.length - 1];
    const hasMore = dialogs.length === limit;
    const nextOffsetDate = hasMore && last?.message?.date != null ? last.message.date : undefined;

    const items = await Promise.all(dialogs.map(async (dialog: Dialog) => {
        const entity = dialog.entity;
        const type: 'user' | 'group' | 'channel' | 'unknown' =
            entity instanceof Api.User ? 'user' :
                entity instanceof Api.Chat ? 'group' :
                    entity instanceof Api.Channel ? 'channel' : 'unknown';

        // Resolve last message sender name
        let senderName: string | null = null;
        if (dialog.message?.senderId) {
            try {
                if (dialog.message.senderId.toString() === me.id.toString()) {
                    senderName = `${me.firstName || ''} ${me.lastName || ''} (Self)`.trim();
                } else {
                    if (type === 'user') {
                        const senderEntity = await safeGetEntityById(ctx, dialog.message.senderId.toString());
                        if (senderEntity instanceof Api.User) {
                            senderName = `${senderEntity.firstName || ''} ${senderEntity.lastName || ''}`.trim() || senderEntity.username || null;
                        } else {
                            senderName = "Unknown";
                        }
                    } else {
                        senderName = dialog.title || "Unknown Channel User";
                    }
                }
            } catch (error) {
                ctx.logger.warn(ctx.phoneNumber, `Sender lookup failed: ${(error as Error)?.message ?? String(error)}`);
                senderName = "Unknown";
            }
        }

        // Online status & last seen (only for users)
        let onlineStatus: string | null = null;
        let lastSeen: string | null = null;
        if (entity instanceof Api.User) {
            const status = getUserOnlineStatus(entity);
            onlineStatus = status.status;
            lastSeen = status.lastSeen;
        }

        // Mute status
        const muteUntil = dialog.dialog?.notifySettings?.muteUntil;
        const isMuted = muteUntil ? muteUntil > Math.floor(Date.now() / 1000) : false;

        // Participant count
        let participantCount: number | null = null;
        if (entity instanceof Api.Chat) {
            participantCount = entity.participantsCount ?? null;
        } else if (entity instanceof Api.Channel) {
            participantCount = entity.participantsCount ?? null;
        }

        // Chat photo (opt-in)
        let photoBase64: string | null = null;
        if (includePhotos && 'photo' in entity && entity.photo && !(entity.photo instanceof Api.ChatPhotoEmpty)) {
            try {
                const photoResult = await ctx.client.downloadProfilePhoto(entity, { isBig: false });
                if (photoResult && Buffer.isBuffer(photoResult) && (photoResult as Buffer).length > 0) {
                    photoBase64 = bufferToBase64DataUrl(photoResult as Buffer);
                }
            } catch (error) { ctx.logger.warn(ctx.phoneNumber, `Photo download failed: ${(error as Error)?.message ?? String(error)}`); }
        }

        return {
            id: entity.id.toString(),
            title: entity.id.toString() === me.id.toString() ? `${dialog.title} (Self)` : dialog.title ? dialog.title : 'title' in entity ? entity.title : null,
            username: 'username' in entity ? entity.username : null,
            type,
            unreadCount: dialog.unreadCount,
            lastMessage: dialog.message ? {
                id: dialog.message.id,
                text: dialog.message.message,
                date: toISODate(dialog.message.date),
                senderName,
            } : null,
            photoBase64,
            onlineStatus,
            lastSeen,
            isMuted,
            participantCount,
        };
    }));

    return { items, hasMore, ...(nextOffsetDate != null && { nextOffsetDate }) };
}

export async function updateChatSettings(ctx: TgContext, settings: ChatSettingsUpdate): Promise<boolean> {
    if (!ctx.client) throw new Error('Client not initialized');
    const chat = await ctx.client.getEntity(settings.chatId);
    // Every RPC below (channels.EditTitle / EditPhoto / ToggleSlowMode / SetDiscussionGroup /
    // UpdateUsername) is channel-only and needs an InputChannel. `settings.chatId` is caller-supplied
    // via the controller, so it can name a basic group (Api.Chat) or a user — those throw
    // CHANNEL_INVALID / PEER_ID_INVALID. Worse, there is no transactional boundary and a delay
    // between each call, so failing midway leaves a PARTIAL update applied (e.g. title changed but
    // photo not). Reject up front instead. (Same guard shape used elsewhere in this file.)
    if (!(chat instanceof Api.Channel)) {
        throw new Error(
            `updateChatSettings requires a channel/supergroup; ${settings.chatId} resolved to ${chat?.className ?? 'an unknown entity'}`,
        );
    }
    const delayBetween = () => new Promise<void>(resolve => setTimeout(resolve, 1500 + Math.random() * 2500));

    if (settings.title) {
        await ctx.client.invoke(new Api.channels.EditTitle({ channel: chat, title: settings.title }));
        await delayBetween();
    }
    if (settings.about) {
        await ctx.client.invoke(new Api.messages.EditChatAbout({ peer: chat, about: settings.about }));
        await delayBetween();
    }
    if (settings.photo) {
        const buffer = await downloadFileFromUrl(settings.photo);
        const file = await ctx.client.uploadFile({
            file: new CustomFile('photo.jpg', buffer.length, 'photo.jpg', buffer), workers: 1,
        });
        await ctx.client.invoke(new Api.channels.EditPhoto({
            channel: chat, photo: new Api.InputChatUploadedPhoto({ file }),
        }));
        await delayBetween();
    }
    if (settings.slowMode !== undefined) {
        await ctx.client.invoke(new Api.channels.ToggleSlowMode({ channel: chat, seconds: settings.slowMode }));
        await delayBetween();
    }
    if (settings.linkedChat) {
        const linkedChannel = await ctx.client.getEntity(settings.linkedChat);
        await ctx.client.invoke(new Api.channels.SetDiscussionGroup({ broadcast: chat, group: linkedChannel }));
        await delayBetween();
    }
    if (settings.username) {
        await ctx.client.invoke(new Api.channels.UpdateUsername({ channel: chat, username: settings.username }));
    }

    return true;
}

// ---- Chat folders ----

export async function createChatFolder(ctx: TgContext, options: ChatFolderCreateOptions): Promise<{
    id: number; name: string; options: Record<string, boolean>;
}> {
    if (!ctx.client) throw new Error('Client not initialized');

    const folder = new Api.DialogFilter({
        id: Math.floor(Math.random() * 1000),
        title: new Api.TextWithEntities({ text: options.name, entities: [] }),
        includePeers: await Promise.all(options.includedChats.map(id => ctx.client.getInputEntity(id))),
        excludePeers: await Promise.all((options.excludedChats || []).map(id => ctx.client.getInputEntity(id))),
        pinnedPeers: [],
        contacts: options.includeContacts ?? true,
        nonContacts: options.includeNonContacts ?? true,
        groups: options.includeGroups ?? true,
        broadcasts: options.includeBroadcasts ?? true,
        bots: options.includeBots ?? true,
        excludeMuted: options.excludeMuted ?? false,
        excludeRead: options.excludeRead ?? false,
        excludeArchived: options.excludeArchived ?? false,
    });

    await ctx.client.invoke(new Api.messages.UpdateDialogFilter({ id: folder.id, filter: folder }));

    return {
        id: folder.id, name: options.name,
        options: {
            includeContacts: folder.contacts, includeNonContacts: folder.nonContacts,
            includeGroups: folder.groups, includeBroadcasts: folder.broadcasts,
            includeBots: folder.bots, excludeMuted: folder.excludeMuted,
            excludeRead: folder.excludeRead, excludeArchived: folder.excludeArchived,
        },
    };
}

export async function getChatFolders(ctx: TgContext): Promise<ChatFolder[]> {
    if (!ctx.client) throw new Error('Client not initialized');
    const filters = await ctx.client.invoke(new Api.messages.GetDialogFilters());
    return (filters.filters || []).map((filter: Api.TypeDialogFilter) => ({
        id: (filter as Api.DialogFilter).id ?? 0,
        title: ((filter as Api.DialogFilter).title as unknown as string) ?? '',
        includedChatsCount: Array.isArray((filter as Api.DialogFilter).includePeers) ? (filter as Api.DialogFilter).includePeers.length : 0,
        excludedChatsCount: Array.isArray((filter as Api.DialogFilter).excludePeers) ? (filter as Api.DialogFilter).excludePeers.length : 0,
    }));
}

// ---- Top private chats ----

type MessageMediaInfo = { totalMessages: number; mediaCount: number; lastMessageDate: string | null };

async function fetchMessageMediaForChats(
    ctx: TgContext,
    chatIds: string[],
    skipMediaCount: boolean = false,
    callData: {
        callCountsByChat: Record<string, PerChatCallStats>;
        callEntriesByChat: Record<string, CallHistoryEntry[]>;
    }
): Promise<Record<string, MessageMediaInfo | null>> {
    const result: Record<string, MessageMediaInfo | null> = {};
    let skipped = 0;
    ctx.logger.info(ctx.phoneNumber, `Processing ${chatIds.length} chats, skipMediaCount=${skipMediaCount}`);
    for (let i = 0; i < chatIds.length; i++) {
        const chatId = chatIds[i];
        try {
            const startTime = Date.now();
            const msgResult = await ctx.client.getMessages(chatId, { limit: 1 });
            const totalMessages = (msgResult as { total?: number })?.total ?? 0;
            ctx.logger.info(ctx.phoneNumber, `(${i}/${chatIds.length}) Messages fetched for ${chatId}, Duration=${Date.now() - startTime}ms`);
            if (totalMessages < 10 && (callData.callCountsByChat[chatId]?.totalCalls ?? 0) < 1) {
                ctx.logger.info(ctx.phoneNumber, `Skipping ${chatId} because it has less than 10 messages`);
                result[chatId] = null;
                skipped++;
                continue;
            }
            const lastMsg = msgResult?.[0];
            const lastMessageDate = lastMsg?.date ? toISODate(lastMsg.date) : null;
            let mediaCount = 0;
            if (!skipMediaCount) {
                const startTime = Date.now();
                const mediaResult = await ctx.client.getMessages(chatId, {
                    filter: new Api.InputMessagesFilterPhotoVideo(),
                    limit: 1,
                });
                mediaCount = (mediaResult as { total?: number })?.total ?? 0;
                ctx.logger.info(ctx.phoneNumber, `(${i}/${chatIds.length}) Media fetched for ${chatId}, Duration=${Date.now() - startTime}ms`);
            }
            result[chatId] = { totalMessages, mediaCount, lastMessageDate };
        } catch (e) {
            ctx.logger.warn(ctx.phoneNumber, `error for ${chatId}: ${(e as Error).message}`);
            result[chatId] = null;
        }
    }
    ctx.logger.info(ctx.phoneNumber, `Done. Fetched=${Object.keys(result).length - skipped}, Skipped=${skipped}`);
    return result;
}

async function fetchCallEntriesGlobal(
    ctx: TgContext,
    maxCalls: number = 500,
): Promise<{
    callEntriesByChat: Record<string, CallHistoryEntry[]>;
    callCountsByChat: Record<string, PerChatCallStats>;
}> {
    const clamped = Math.min(Math.max(maxCalls, 1), 10000);
    const callCountsByChat: Record<string, PerChatCallStats> = {};
    const callEntriesByChat: Record<string, CallHistoryEntry[]> = {};

    const chunkSize = CALL_LOG_PAGE_SIZE;
    let offsetId = 0;
    let fetched = 0;
    while (fetched < clamped) {
        const result = <Api.messages.Messages>await retryStatsRequest(() => ctx.client.invoke(
            new Api.messages.Search({
                peer: new Api.InputPeerEmpty(),
                q: '',
                filter: new Api.InputMessagesFilterPhoneCalls({ missed: false }),
                minDate: 0,
                maxDate: 0,
                offsetId,
                addOffset: 0,
                limit: Math.min(chunkSize, clamped - fetched),
                maxId: 0,
                minId: 0,
                hash: bigInt(0),
            }),
        ));
        const messages = (result.messages || []).slice(0, clamped - fetched);
        const lastMessage = messages[messages.length - 1];
        // The first offset is 0; subsequent pages must move strictly backwards.
        if (!lastMessage || (offsetId !== 0 && lastMessage.id >= offsetId)) break;
        for (const m of messages) {
            if (!((m instanceof Api.Message || m instanceof Api.MessageService) && m.action instanceof Api.MessageActionPhoneCall)) continue;
            const peerId = m.peerId;
            if (!peerId) continue;
            const chatId = 'userId' in peerId ? peerId.userId.toString()
                : 'chatId' in peerId ? peerId.chatId.toString()
                    : 'channelId' in peerId ? peerId.channelId.toString() : null;
            if (!chatId) continue;

            const action = m.action as Api.MessageActionPhoneCall;

            if (!callCountsByChat[chatId]) callCountsByChat[chatId] = { outgoing: 0, incoming: 0, videoCalls: 0, audioCalls: 0, totalCalls: 0, missed: 0, totalDuration: 0, averageDuration: 0, longestCall: 0, lastCallDate: null };
            const stats = callCountsByChat[chatId];
            stats.totalCalls++;
            if (m.out) stats.outgoing++;
            else stats.incoming++;
            if (action.video) stats.videoCalls++;

            let reason: CallHistoryEntry['reason'] = 'unknown';
            if (action.reason instanceof Api.PhoneCallDiscardReasonMissed) reason = 'missed';
            else if (action.reason instanceof Api.PhoneCallDiscardReasonBusy) reason = 'busy';
            else if (action.reason instanceof Api.PhoneCallDiscardReasonHangup) reason = 'hangup';
            else if (action.reason instanceof Api.PhoneCallDiscardReasonDisconnect) reason = 'disconnect';
            else if (action.duration && action.duration > 0) reason = 'hangup';

            if (!callEntriesByChat[chatId]) callEntriesByChat[chatId] = [];
            callEntriesByChat[chatId].push({
                messageId: m.id,
                date: toISODate(m.date ?? 0),
                durationSeconds: action.duration ?? 0,
                video: !!action.video,
                outgoing: !!m.out,
                reason,
            });
        }
        fetched += messages.length;
        offsetId = lastMessage.id;
        if (fetched >= clamped) break;
    }
    ctx.logger.info(ctx.phoneNumber, `fetchCallEntriesGlobal: scanned ${fetched} call messages, found calls in ${Object.keys(callCountsByChat).length} chats`);

    return { callEntriesByChat, callCountsByChat };
}

interface TopChatBuildStats {
    totalMessages: number;
    mediaCount: number;
    lastMessageDate: string | null;
    callStats: PerChatCallStats;
}

const nullCalls: PerChatCallStats = {
    totalCalls: 0, incoming: 0, outgoing: 0, missed: 0,
    videoCalls: 0, audioCalls: 0, totalDuration: 0, averageDuration: 0,
    longestCall: 0, lastCallDate: null,
};

function buildTopPrivateChat(
    user: Api.User,
    chatId: string,
    stats: TopChatBuildStats,
    weights: EngagementWeights,
    mediaCounts?: ChatMediaCounts,
    callSummary?: Omit<ChatCallHistory, 'calls'>,
): TopPrivateChat {
    const cCalls = stats.callStats;
    const mediaTotal = mediaCounts?.totalMedia ?? stats.mediaCount;
    const baseScore = (
        stats.totalMessages * weights.textMessage +
        cCalls.incoming * weights.incomingCall +
        cCalls.outgoing * weights.outgoingCall +
        cCalls.videoCalls * weights.videoCall +
        mediaTotal * weights.sharedMedia
    );
    const isSelf = chatId === 'me';
    const name = isSelf
        ? 'Saved Messages'
        : [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || 'Deleted Account';

    const media: ChatMediaCounts | null = mediaCounts ?? null;

    const calls: PerChatCallStats = callSummary ? {
        totalCalls: callSummary.totalCalls,
        incoming: callSummary.incoming,
        outgoing: callSummary.outgoing,
        missed: callSummary.missed,
        videoCalls: callSummary.videoCalls,
        audioCalls: callSummary.audioCalls,
        totalDuration: callSummary.totalDuration,
        averageDuration: callSummary.averageDuration,
        longestCall: callSummary.longestCall,
        lastCallDate: callSummary.lastCallDate,
    } : cCalls.totalCalls > 0 ? {
        totalCalls: cCalls.totalCalls,
        incoming: cCalls.incoming,
        outgoing: cCalls.outgoing,
        missed: 0, videoCalls: cCalls.videoCalls,
        audioCalls: cCalls.totalCalls - cCalls.videoCalls,
        totalDuration: 0, averageDuration: 0, longestCall: 0, lastCallDate: null,
    } : { ...nullCalls };

    return {
        chatId: user.id.toString(),
        name,
        username: user.username ?? null,
        phone: user.phone ?? null,
        totalMessages: stats.totalMessages,
        mediaCount: mediaCounts?.totalMedia ?? stats.mediaCount,
        interactionScore: baseScore,
        lastMessageDate: stats.lastMessageDate,
        media,
        calls,
    };
}

export async function getTopPrivateChats(
    ctx: TgContext,
    limit: number = 45,
    enrichMedia: boolean = false,
    offsetDate?: number,
    excludedTgIds?: Set<string>,
): Promise<TopPrivateChatsResult> {
    if (!ctx.client) throw new Error('Client not initialized');
    const globalStart = Date.now();
    let startTime = globalStart;
    const isFirstPage = !offsetDate;
    const clampedLimit = Math.max(1, Math.min(limit, 45));
    ctx.logger.info(ctx.phoneNumber, `getTopPrivateChats: limit=${clampedLimit}, enrichMedia=${enrichMedia}, offsetDate=${offsetDate ?? 'none'}`);

    const weights: EngagementWeights = {
        videoCall: 10,
        incomingCall: 5,
        outgoingCall: 5,
        sharedMedia: 3,
        textMessage: 1,
    };

    const me = await getMe(ctx).catch(error => {
        ctx.logger.warn(ctx.phoneNumber, `Self user fetch failed: ${error?.message ?? String(error)}`);
        return null;
    });
    if (!me) throw new Error('Failed to fetch self userInfo');
    const selfChatId = me.id.toString();
    ctx.logger.info(ctx.phoneNumber, `selfChatId=${selfChatId}, Duration=${Date.now() - startTime}ms`);
    startTime = Date.now();

    // Iterate dialogs with offsetDate for pagination — fetch only clampedLimit candidates
    // Request extra to account for skipped non-user/bot dialogs
    const dialogParams: Parameters<typeof ctx.client.iterDialogs>[0] = {
        limit: clampedLimit * 3,
    };
    if (offsetDate) dialogParams.offsetDate = offsetDate;

    const candidateChats: Dialog[] = [];
    const seenIds = new Set<string>();
    const userEntityMap = new Map<string, Api.User>();
    let lastDialogDate: number | undefined;

    for await (const d of ctx.client.iterDialogs(dialogParams)) {
        if (!d.isUser || !(d.entity instanceof Api.User)) continue;
        const user = d.entity as Api.User;
        if (user.bot) continue;
        const id = user.id.toString();
        if (id === selfChatId || seenIds.has(id) || SYSTEM_CHAT_IDS.has(id) || excludedTgIds?.has(id)) continue;
        seenIds.add(id);
        candidateChats.push(d);
        userEntityMap.set(id, user);
        if (d.message?.date) lastDialogDate = d.message.date;
        if (candidateChats.length >= clampedLimit) break;
    }

    ctx.logger.info(ctx.phoneNumber, `iterDialogs=${candidateChats.length}, lastDialogDate=${lastDialogDate}, Duration=${Date.now() - startTime}ms`);
    startTime = Date.now();

    const candidateIds = candidateChats.map(d => (d.entity as Api.User).id.toString());

    // Fetch calls globally (only on first page — calls are global context)
    let callCountsByChat: Record<string, PerChatCallStats> = {};
    let callEntriesByChat: Record<string, CallHistoryEntry[]> = {};
    const callData = await fetchCallEntriesGlobal(ctx, 500);
    callCountsByChat = callData.callCountsByChat;
    callEntriesByChat = callData.callEntriesByChat;
    ctx.logger.info(ctx.phoneNumber, `Call Counts=${Object.keys(callCountsByChat).length}, Duration=${Date.now() - startTime}ms`);
    startTime = Date.now();


    // Build chat IDs for this page: self (first page only) + dialog candidates
    const chatIdsForMedia: string[] = [];
    if (isFirstPage) chatIdsForMedia.push(selfChatId);
    chatIdsForMedia.push(...candidateIds);
    ctx.logger.info(ctx.phoneNumber, `chatIdsForMedia=${chatIdsForMedia.length}, total chats=${candidateChats.length}`);
    const messageMediaByChat = await fetchMessageMediaForChats(ctx, chatIdsForMedia, enrichMedia, callData);
    ctx.logger.info(ctx.phoneNumber, `Message Media=${Object.keys(messageMediaByChat).length}, Duration=${Date.now() - startTime}ms`);
    startTime = Date.now();

    const zeroCallStats: PerChatCallStats = { outgoing: 0, incoming: 0, videoCalls: 0, audioCalls: 0, totalCalls: 0, missed: 0, totalDuration: 0, averageDuration: 0, longestCall: 0, lastCallDate: null };

    // Score and build results
    interface ScoredCandidate { chatId: string; user: Api.User; stats: TopChatBuildStats; score: number }
    const scored: ScoredCandidate[] = [];

    for (const chatId of chatIdsForMedia) {
        const media = messageMediaByChat[chatId];
        if (!media) continue;
        const user = chatId === selfChatId ? me : userEntityMap.get(chatId);
        if (!user) continue;
        const callStats = callCountsByChat[chatId] ?? zeroCallStats;
        const stats: TopChatBuildStats = { ...media, callStats };
        const score = stats.totalMessages * weights.textMessage + callStats.incoming * weights.incomingCall +
            callStats.outgoing * weights.outgoingCall + callStats.videoCalls * weights.videoCall + stats.mediaCount * weights.sharedMedia;
        scored.push({ chatId, user, stats, score });
    }

    scored.sort((a, b) => b.score - a.score);
    ctx.logger.info(ctx.phoneNumber, `Scored=${scored.length}, Duration=${Date.now() - startTime}ms`);
    startTime = Date.now();

    // Build results — enrich with detailed media (optional) + call summaries
    const items: TopPrivateChat[] = [];

    if (enrichMedia) {
        ctx.logger.info(ctx.phoneNumber, `Enriching ${scored.length} chats with detailed media counts...`);
        const enrichBatchSize = 3;
        for (let i = 0; i < scored.length; i += enrichBatchSize) {
            const batch = scored.slice(i, i + enrichBatchSize);
            await Promise.all(batch.map(async (candidate, idx) => {
                const { chatId, user, stats } = candidate;

                let mediaCounts: ChatMediaCounts | undefined;
                try {
                    mediaCounts = await getChatMediaCounts(ctx, chatId === selfChatId ? 'me' : chatId);
                } catch (e) {
                    ctx.logger.warn(ctx.phoneNumber, `Failed to fetch media counts for ${chatId}: ${(e as Error).message}`);
                }

                const callEntries = callEntriesByChat[chatId] ?? [];
                const callSummary = callEntries.length > 0 ? buildCallSummary(callEntries) : undefined;

                items.push(buildTopPrivateChat(
                    user, chatId === selfChatId ? 'me' : chatId,
                    stats, weights, mediaCounts, callSummary,
                ));
            }));
        }
    } else {
        for (const { chatId, user, stats } of scored) {
            const callEntries = callEntriesByChat[chatId] ?? [];
            const callSummary = callEntries.length > 0 ? buildCallSummary(callEntries) : undefined;
            items.push(buildTopPrivateChat(
                user, chatId === selfChatId ? 'me' : chatId,
                stats, weights, undefined, callSummary,
            ));
        }
    }

    items.sort((a, b) => b.interactionScore - a.interactionScore);

    // Filter: keep only chats with meaningful activity
    const filtered = items.filter(item =>
        item.totalMessages >= 10 || item.mediaCount > 0 || item.calls.totalCalls > 0,
    );

    const hasMore = candidateChats.length >= clampedLimit && !!lastDialogDate;
    const nextOffsetDate = hasMore ? lastDialogDate : undefined;

    ctx.logger.info(ctx.phoneNumber, `getTopPrivateChats completed in ${Date.now() - globalStart}ms. Returning ${filtered.length}/${items.length} items, hasMore=${hasMore}, nextOffsetDate=${nextOffsetDate}`);

    return {
        items: filtered,
        pagination: {
            count: filtered.length,
            hasMore,
            ...(offsetDate && { previousOffsetDate: offsetDate }),
            ...(nextOffsetDate && { nextOffsetDate }),
        },
    };
}

// ---- Bot creation ----

export async function createBot(ctx: TgContext, options: {
    name: string; username: string; description?: string; aboutText?: string; profilePhotoUrl?: string;
}): Promise<{ botToken: string; username: string }> {
    if (!ctx.client) throw new Error('Client not initialized');

    const botFatherUsername = 'BotFather';
    ctx.logger.info(ctx.phoneNumber, `[BOT CREATION] Starting bot creation process for "${options.name}" (${options.username})`);

    const client = ctx.client;
    // Treat BotFather's generic command list / manual pointer as an out-of-sync signal.
    const looksLikeHelp = (t: string) => /you can control me by sending these commands|please see the manual|\/newbot - create a new bot/i.test(t || '');

    try {
        const entity = await ctx.client.getEntity(botFatherUsername);
        ctx.logger.info(ctx.phoneNumber, '[BOT CREATION] Successfully connected to BotFather');

        // Poll for a NEW incoming reply from BotFather (a message with id > baseline that is not our
        // own outgoing one), up to timeoutMs. Reading the latest message after a blind fixed delay is
        // fragile — if BotFather is slow or the conversation is mid-flow, we act on the wrong message
        // and end up sending commands out of order (BotFather then replies with its help menu). Waiting
        // for the actual reply between each step keeps us in lockstep with the conversation.
        const waitForBotFatherReply = async (afterId: number, timeoutMs = 15000): Promise<string> => {
            const deadline = Date.now() + timeoutMs;
            // Keep an attempt bound in addition to the wall-clock deadline. This
            // prevents a tight infinite loop if the clock stalls or sleep is
            // replaced by an immediate resolver in a test/runtime adapter.
            const maxAttempts = Math.max(1, Math.ceil(timeoutMs / 1000));
            for (let attempt = 0; attempt < maxAttempts && Date.now() < deadline; attempt++) {
                await sleep(1000);
                const msgs = await client.getMessages(entity, { limit: 5 });
                const reply = (msgs || [])
                    .filter((m: any) => !m.out && typeof m.id === 'number' && m.id > afterId && m.message)
                    .sort((a: any, b: any) => b.id - a.id)[0];
                if (reply) return reply.message as string;
            }
            return '';
        };
        // The last message id we've seen, so waitForBotFatherReply only returns messages after it.
        const currentLastId = async (): Promise<number> => {
            const msgs = await client.getMessages(entity, { limit: 1 });
            return msgs && msgs[0] && typeof msgs[0].id === 'number' ? msgs[0].id : 0;
        };

        // Clear any half-finished previous conversation so /newbot starts clean. /cancel is a no-op
        // if nothing is pending.
        let baseline = await currentLastId();
        await ctx.client.sendMessage(entity, { message: '/cancel' });
        await waitForBotFatherReply(baseline, 8000);

        // Step 1: /newbot → BotFather asks for a NAME.
        baseline = await currentLastId();
        await ctx.client.sendMessage(entity, { message: '/newbot' });
        const namePrompt = await waitForBotFatherReply(baseline);
        if (!namePrompt) throw new Error('No response from BotFather after /newbot');
        // Account is BotFather-restricted (abuse-flagged / long-term rate-limited) — it CANNOT
        // create bots at all. Surface this distinctly so the caller can skip this creator and pick
        // another account, rather than burning attempts on a banned one.
        if (/cannot create new bots|can't create new bots|too many attempts|try again later|20 bots/i.test(namePrompt)) {
            throw new Error(`BOTFATHER_CANNOT_CREATE: ${namePrompt.slice(0, 160)}`);
        }
        if (looksLikeHelp(namePrompt)) {
            throw new Error(`BotFather out of sync after /newbot: ${namePrompt.slice(0, 160)}`);
        }

        // Step 2: send the NAME → BotFather asks for a USERNAME.
        baseline = await currentLastId();
        await ctx.client.sendMessage(entity, { message: options.name });
        const usernamePrompt = await waitForBotFatherReply(baseline);
        if (!usernamePrompt) throw new Error('No response from BotFather after sending name');
        if (looksLikeHelp(usernamePrompt)) throw new Error(`BotFather out of sync after name: ${usernamePrompt.slice(0, 160)}`);

        // Step 3: send the USERNAME. Retry with a fresh random suffix on "username is taken".
        let botUsername = options.username;
        const withSuffix = (base: string) => {
            const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
            let s = '';
            for (let i = 0; i < 3; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
            return base.replace(/_?bot$/, '') + `_${s}_bot`;
        };
        if (!/_bot$/.test(botUsername)) botUsername = withSuffix(botUsername);

        let tokenReply = '';
        for (let attempt = 0; attempt < 4; attempt++) {
            baseline = await currentLastId();
            await ctx.client.sendMessage(entity, { message: botUsername });
            const reply = await waitForBotFatherReply(baseline);
            if (!reply) throw new Error('No response from BotFather after sending username');
            if (reply.toLowerCase().includes('use this token')) { tokenReply = reply; break; }
            // Recoverable: username taken/invalid → BotFather asks for another; pick a new suffix.
            if (/taken|already in use|invalid|try (again|something)|different|sorry/i.test(reply)) {
                ctx.logger.info(ctx.phoneNumber, `[BOT CREATION] username @${botUsername} rejected, retrying: ${reply.slice(0, 100)}`);
                botUsername = withSuffix(options.username);
                continue;
            }
            throw new Error(`Bot creation failed: ${reply.slice(0, 200)}`);
        }
        if (!tokenReply) throw new Error('Could not obtain bot token after username retries');

        const tokenMatch = tokenReply.match(/(\d+:[A-Za-z0-9_-]+)/);
        if (!tokenMatch) throw new Error('Could not extract bot token from BotFather response');
        const botToken = tokenMatch[0];

        if (options.description) {
            await ctx.client.sendMessage(entity, { message: '/setdescription' });
            await new Promise(resolve => setTimeout(resolve, 1000));
            await ctx.client.sendMessage(entity, { message: `@${botUsername}` });
            await new Promise(resolve => setTimeout(resolve, 1000));
            await ctx.client.sendMessage(entity, { message: options.description });
            await new Promise(resolve => setTimeout(resolve, 1000));
        }

        if (options.aboutText) {
            await ctx.client.sendMessage(entity, { message: '/setabouttext' });
            await new Promise(resolve => setTimeout(resolve, 1000));
            await ctx.client.sendMessage(entity, { message: `@${botUsername}` });
            await new Promise(resolve => setTimeout(resolve, 1000));
            await ctx.client.sendMessage(entity, { message: options.aboutText });
            await new Promise(resolve => setTimeout(resolve, 1000));
        }

        if (options.profilePhotoUrl) {
            try {
                const photoBuffer = await downloadFileFromUrl(options.profilePhotoUrl);
                await ctx.client.sendMessage(entity, { message: '/setuserpic' });
                await new Promise(resolve => setTimeout(resolve, 1000));
                await ctx.client.sendMessage(entity, { message: `@${botUsername}` });
                await new Promise(resolve => setTimeout(resolve, 1000));
                await ctx.client.sendFile(entity, { file: Buffer.from(photoBuffer), caption: '', forceDocument: false });
                await new Promise(resolve => setTimeout(resolve, 1000));
            } catch (photoError) {
                ctx.logger.error(ctx.phoneNumber, `[BOT CREATION] Failed to set profile photo: ${photoError.message}`, {});
            }
        }

        ctx.logger.info(ctx.phoneNumber, `[BOT CREATION] Bot creation completed successfully: @${options.username}`);
        return { botToken, username: botUsername };
    } catch (error) {
        ctx.logger.error(ctx.phoneNumber, `[BOT CREATION] Error: ${error.message}`, error);
        throw new Error(`Failed to create bot: ${error.message}`);
    }
}
