import { Api, TelegramClient } from 'telegram';
import { generateRandomLong } from 'telegram/Helpers';
import { pickReaction } from './client-channel-reaction';
import { newEngageOutcome, type EngageOutcome } from './client-channel-engage-outcome';

export { newEngageOutcome, type EngageOutcome };

export interface ChannelCommentPolicy {
    lastAttemptedPostId?: number;
    /** Claim in shared storage before sending; an ambiguous send must never be retried. */
    attempt(postId: number, postText: string, send: (body: string) => Promise<void>): Promise<void>;
}

/** True when SendReaction's Updates show this post with the emoji chosen by this account (GramJS sets an absent chosenOrder to null). */
function reactionConfirmed(result: unknown, msgId: number, emoji: string): boolean {
    const updates = result instanceof Api.Updates || result instanceof Api.UpdatesCombined ? result.updates
        : result instanceof Api.UpdateShort ? [result.update] : [];
    return updates.some((update) => update instanceof Api.UpdateMessageReactions && update.msgId === msgId
        && update.reactions.results.some((r) => r.chosenOrder != null
            && r.reaction instanceof Api.ReactionEmoji && r.reaction.emoticon === emoji));
}

/** Use the caller's connected user session; never open the channel owner's session. */
export async function joinAndEngageWithClientChannel(
    client: TelegramClient,
    channel: { channelId: string; username: string },
    comments?: ChannelCommentPolicy,
    outcome: EngageOutcome = newEngageOutcome(),
): Promise<EngageOutcome> {
    outcome.channel = channel.username;
    const entity = await client.getEntity(channel.username);
    // A username may have changed hands since the collection was written.
    if (!(entity instanceof Api.Channel)) { outcome.reason = 'not_channel'; return outcome; }
    if (entity.id.toString() !== channel.channelId.replace(/^-100/, '')) { outcome.reason = 'id_mismatch'; return outcome; }
    if (entity.left) {
        await client.invoke(new Api.channels.JoinChannel({ channel: entity }));
        outcome.joined = true;
    }

    const full = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
    if (!(full.fullChat instanceof Api.ChannelFull)) { outcome.reason = 'not_channel_full'; return outcome; }
    // A random positive reaction the channel allows; none allowed means no reaction (never a negative one).
    const emoji = pickReaction(full.fullChat.availableReactions);
    if (!emoji) outcome.reason = 'reactions_off';
    if (!emoji && !comments) return outcome;

    const messages = await client.getMessages(entity, { limit: 10 });
    // Do not replace a reaction already chosen by this account, or react to service messages.
    const post = messages.find((message) => message instanceof Api.Message
        && message.post && !message.reactions?.results.some((reaction) => reaction.chosenOrder != null));
    if (emoji) {
        outcome.reason = post ? outcome.reason
            : messages.some((message) => message instanceof Api.Message && message.post) ? 'already_reacted' : 'no_post';
    }
    if (post && emoji) {
        const sent = await client.invoke(new Api.messages.SendReaction({
            peer: entity, msgId: post.id, reaction: [new Api.ReactionEmoji({ emoticon: emoji })],
        }));
        Object.assign(outcome, { reason: 'reacted', reaction: emoji, post: post.id, confirmed: reactionConfirmed(sent, post.id, emoji) });
    }

    // Comments are independent of reaction availability, but a rejected Telegram operation
    // above stops the run (no retry/failover, including flood waits and account errors).
    const linkedId = full.fullChat.linkedChatId?.toString();
    if (!comments) return outcome;
    if (!linkedId) { outcome.comment = 'no_discussion'; return outcome; }
    const latest = messages.filter((message): message is Api.Message => message instanceof Api.Message && Boolean(message.post))
        .sort((a, b) => b.id - a.id)[0];
    if (!latest) { outcome.comment = 'no_post'; return outcome; }
    if (latest.id <= (comments.lastAttemptedPostId ?? 0)) { outcome.comment = 'not_newer'; return outcome; }
    if (!latest.replies?.comments || latest.replies.channelId?.toString() !== linkedId) { outcome.comment = 'no_comments'; return outcome; }

    const discussion = await client.invoke(new Api.messages.GetDiscussionMessage({ peer: entity, msgId: latest.id }));
    const group = discussion.chats.find((chat): chat is Api.Channel => chat instanceof Api.Channel && chat.id.toString() === linkedId);
    const thread = discussion.messages.filter((message): message is Api.Message => message instanceof Api.Message
        && message.peerId instanceof Api.PeerChannel && message.peerId.channelId.toString() === linkedId)
        .sort((a, b) => a.id - b.id)[0];
    if (!group || !thread || !group.megagroup || group.broadcast || group.restricted
        || (group.left && (group.joinToSend || group.joinRequest))) { outcome.comment = 'no_group'; return outcome; }
    const personal = group.bannedRights;
    const defaults = group.creator || group.adminRights ? undefined : group.defaultBannedRights;
    if (personal?.viewMessages || personal?.sendMessages || personal?.sendPlain
        || defaults?.sendMessages || defaults?.sendPlain) { outcome.comment = 'no_rights'; return outcome; }

    outcome.comment = 'attempted';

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
    return outcome;
}
