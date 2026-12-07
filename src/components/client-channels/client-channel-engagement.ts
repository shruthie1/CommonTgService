import { Api, TelegramClient } from 'telegram';

/** Use the caller's connected user session; never open the channel owner's session. */
export async function joinAndReactToClientChannel(
    client: TelegramClient,
    channel: { channelId: string; username: string },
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
    if (!emoji) return;

    const messages = await client.getMessages(entity, { limit: 10 });
    // Do not replace a reaction already chosen by this account, or react to service messages.
    const post = messages.find((message) => message instanceof Api.Message
        && message.post && !message.reactions?.results.some((reaction) => reaction.chosenOrder !== undefined));
    if (!post) return;
    await client.invoke(new Api.messages.SendReaction({
        peer: entity, msgId: post.id, reaction: [new Api.ReactionEmoji({ emoticon: emoji })],
    }));
}
