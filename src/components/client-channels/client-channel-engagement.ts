import { Api, TelegramClient } from 'telegram';
import { generateRandomLong } from 'telegram/Helpers';

export interface ChannelCommentPolicy {
    lastAttemptedPostId?: number;
    /** Claim in shared storage before sending; an ambiguous send must never be retried. */
    attempt(postId: number, postText: string, send: (body: string) => Promise<void>): Promise<void>;
}

/** Use the caller's connected user session; never open the channel owner's session. */
export async function joinAndEngageWithClientChannel(
    client: TelegramClient,
    channel: { channelId: string; username: string },
    comments?: ChannelCommentPolicy,
): Promise<void> {
    const entity = await client.getEntity(channel.username);
    // A username may have changed hands since the collection was written.
    if (!(entity instanceof Api.Channel) || entity.id.toString() !== channel.channelId.replace(/^-100/, '')) return;
    if (entity.left) await client.invoke(new Api.channels.JoinChannel({ channel: entity }));

    const full = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
    if (!(full.fullChat instanceof Api.ChannelFull)) return;
    const allowed = full.fullChat.availableReactions;
    const positive = ['👍', '❤', '🔥', '👏'];
    const allowedPositive = allowed instanceof Api.ChatReactionsSome
        ? allowed.reactions.find((reaction) => reaction instanceof Api.ReactionEmoji
            && positive.includes(reaction.emoticon.replace(/\uFE0F/g, '')))
        : undefined;
    const emoji = allowed instanceof Api.ChatReactionsAll
        ? positive[0]
        : allowedPositive instanceof Api.ReactionEmoji
            ? allowedPositive.emoticon
            : undefined;
    if (!emoji && !comments) return;

    const messages = await client.getMessages(entity, { limit: 10 });
    // Do not replace a reaction already chosen by this account, or react to service messages.
    const post = messages.find((message) => message instanceof Api.Message
        && message.post && !message.reactions?.results.some((reaction) => reaction.chosenOrder !== undefined));
    if (post && emoji) {
        await client.invoke(new Api.messages.SendReaction({
            peer: entity, msgId: post.id, reaction: [new Api.ReactionEmoji({ emoticon: emoji })],
        }));
    }

    // Comments are independent of reaction availability, but a rejected Telegram operation
    // above stops the run (no retry/failover, including flood waits and account errors).
    const linkedId = full.fullChat.linkedChatId?.toString();
    if (!comments || !linkedId) return;
    const latest = messages.filter((message): message is Api.Message => message instanceof Api.Message && Boolean(message.post))
        .sort((a, b) => b.id - a.id)[0];
    if (!latest || latest.id <= (comments.lastAttemptedPostId ?? 0)
        || !latest.replies?.comments || latest.replies.channelId?.toString() !== linkedId) return;

    const discussion = await client.invoke(new Api.messages.GetDiscussionMessage({ peer: entity, msgId: latest.id }));
    const group = discussion.chats.find((chat): chat is Api.Channel => chat instanceof Api.Channel && chat.id.toString() === linkedId);
    const thread = discussion.messages.filter((message): message is Api.Message => message instanceof Api.Message
        && message.peerId instanceof Api.PeerChannel && message.peerId.channelId.toString() === linkedId)
        .sort((a, b) => a.id - b.id)[0];
    if (!group || !thread || !group.megagroup || group.broadcast || group.restricted
        || (group.left && (group.joinToSend || group.joinRequest))) return;
    const personal = group.bannedRights;
    const defaults = group.creator || group.adminRights ? undefined : group.defaultBannedRights;
    if (personal?.viewMessages || personal?.sendMessages || personal?.sendPlain
        || defaults?.sendMessages || defaults?.sendPlain) return;

    await comments.attempt(latest.id, latest.message ?? '', async (body) => {
        // Explicit self identity avoids a saved channel send-as preference. One randomId
        // also deduplicates GramJS transport retries inside this single invocation.
        await client.invoke(new Api.messages.SendMessage({
            peer: group,
            replyTo: new Api.InputReplyToMessage({ replyToMsgId: thread.id }),
            message: body,
            randomId: generateRandomLong(), sendAs: new Api.InputPeerSelf(), noWebpage: true,
        }));
    });
}
