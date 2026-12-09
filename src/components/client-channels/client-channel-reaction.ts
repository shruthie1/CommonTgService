import { Api } from 'telegram';

/** Positive Telegram standard reactions, in the API form (❤ without U+FE0F; ❤‍🔥 is ❤ + ZWJ + 🔥). */
export const POSITIVE_REACTIONS: readonly string[] = ['👍', '❤', '🔥', '👏', '😍', '🥰', '😘', '💯', '🤩', '❤‍🔥', '😁', '🎉'];

const normalise = (emoji: string) => emoji.replace(/\uFE0F/g, '');

/**
 * One random reaction for a channel post. All reactions allowed: a random positive one.
 * A restricted list: a random one from its overlap with the positive pool, in the channel's exact form; no overlap,
 * custom emoji only, or disabled reactions give undefined (no reaction, never a negative emoji).
 */
export function pickReaction(allowed: Api.TypeChatReactions | undefined, random: () => number = Math.random): string | undefined {
    const pick = (list: readonly string[]) => (list.length ? list[Math.min(list.length - 1, Math.floor(random() * list.length))] : undefined);
    if (allowed instanceof Api.ChatReactionsAll) return pick(POSITIVE_REACTIONS);
    if (!(allowed instanceof Api.ChatReactionsSome)) return undefined;
    const emojis = allowed.reactions
        .filter((reaction): reaction is Api.ReactionEmoji => reaction instanceof Api.ReactionEmoji)
        .map((reaction) => reaction.emoticon);
    const positive = emojis.filter((emoji) => POSITIVE_REACTIONS.includes(normalise(emoji)));
    return pick(positive);
}
