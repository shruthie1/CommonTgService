import { Api } from 'telegram';
import { pickReaction, POSITIVE_REACTIONS } from './client-channel-reaction';

const some = (...emojis: string[]) => new Api.ChatReactionsSome({ reactions: emojis.map((emoticon) => new Api.ReactionEmoji({ emoticon })) });

describe('random maintenance reaction', () => {
    it('picks across the whole positive pool when every reaction is allowed', () => {
        const all = new Api.ChatReactionsAll({});
        const picked = POSITIVE_REACTIONS.map((_e, i) => pickReaction(all, () => (i + 0.5) / POSITIVE_REACTIONS.length));
        expect(picked).toEqual([...POSITIVE_REACTIONS]);
        expect(pickReaction(all, () => 0)).toBe('👍');
        expect(pickReaction(all, () => 0.999999)).toBe('🎉');
    });

    it('uses Telegram standard-reaction forms only', () => {
        expect(POSITIVE_REACTIONS).toContain('❤');
        expect(POSITIVE_REACTIONS).toContain('❤‍\u{1F525}');
        expect(POSITIVE_REACTIONS.some((emoji) => emoji.includes('\uFE0F'))).toBe(false);
    });

    it('respects a restricted list: random among its positive overlap, in the channel form', () => {
        const allowed = some('👎', '❤️', '🔥', '😢');
        expect(pickReaction(allowed, () => 0)).toBe('❤️');
        expect(pickReaction(allowed, () => 0.9)).toBe('🔥');
    });

    it('sends no reaction when a restricted list has nothing positive (never 👎 or 😢)', () => {
        const allowed = some('👎', '😢', '🤔');
        for (const r of [0, 0.5, 0.99]) expect(pickReaction(allowed, () => r)).toBeUndefined();
    });

    it('gives nothing for disabled reactions, custom-emoji-only lists, or a missing setting', () => {
        expect(pickReaction(new Api.ChatReactionsNone())).toBeUndefined();
        expect(pickReaction(new Api.ChatReactionsSome({ reactions: [new Api.ReactionCustomEmoji({ documentId: { toString: () => '1' } as any })] }))).toBeUndefined();
        expect(pickReaction(undefined)).toBeUndefined();
    });
});
