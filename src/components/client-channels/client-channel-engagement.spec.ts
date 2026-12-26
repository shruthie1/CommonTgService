import { Api } from 'telegram';
import { BinaryReader } from 'telegram/extensions';
import { joinAndEngageWithClientChannel } from './client-channel-engagement';
import { POSITIVE_REACTIONS } from './client-channel-reaction';
import { ClientChannelsService } from './client-channels.service';

const instance = <T extends object>(type: { prototype: T }, fields: object): T => Object.assign(Object.create(type.prototype), fields);

describe('raw-user client-channel engagement', () => {
    function setup(options: { left?: boolean; allowed?: any; messages?: any[]; id?: string } = {}) {
        const entity = instance(Api.Channel, { id: { toString: () => options.id ?? '123' }, left: options.left ?? true });
        const client = {
            getEntity: jest.fn().mockResolvedValue(entity),
            invoke: jest.fn().mockImplementation(async (request) => request instanceof Api.channels.GetFullChannel
                ? { fullChat: instance(Api.ChannelFull, { availableReactions: options.allowed ?? new Api.ChatReactionsAll({}) }) }
                : {}),
            getMessages: jest.fn().mockResolvedValue(options.messages ?? [instance(Api.Message, { id: 42, post: true })]),
        };
        const run = () => joinAndEngageWithClientChannel(client as any, { username: 'client_channel', channelId: '-100123' });
        return { client, run };
    }

    afterEach(() => jest.restoreAllMocks());

    it('joins one channel and then reacts to a post using the same connection', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(0);
        const { client, run } = setup();
        await run();
        expect(client.invoke.mock.calls.map(([request]) => request.className)).toEqual([
            'channels.JoinChannel', 'channels.GetFullChannel', 'messages.SendReaction',
        ]);
        expect(client.invoke.mock.calls[2][0]).toMatchObject({ msgId: 42, reaction: [{ emoticon: '👍' }] });
    });

    it.each([[0, '👍'], [0.5, POSITIVE_REACTIONS[6]]])('picks a random positive reaction when all are allowed (random %p -> %s)', async (random, emoji) => {
        jest.spyOn(Math, 'random').mockReturnValue(random);
        const { client, run } = setup();
        await run();
        expect(client.invoke.mock.calls[2][0]).toMatchObject({ msgId: 42, reaction: [{ emoticon: emoji }] });
    });

    it('sends no reaction when a restricted list has no positive emoji', async () => {
        const { client, run } = setup({ allowed: new Api.ChatReactionsSome({
            reactions: ['👎', '😢', '🤔'].map((emoticon) => new Api.ReactionEmoji({ emoticon })),
        }) });
        await run();
        expect(client.invoke.mock.calls.some(([request]) => request instanceof Api.messages.SendReaction)).toBe(false);
    });

    it('still checks posts when already joined', async () => {
        const { client, run } = setup({ left: false });
        await run();
        expect(client.invoke.mock.calls.map(([request]) => request.className)).toEqual(['channels.GetFullChannel', 'messages.SendReaction']);
    });

    it('does not join a username now belonging to another channel', async () => {
        const { client, run } = setup({ id: '456' });
        await run();
        expect(client.invoke).not.toHaveBeenCalled();
    });

    it('respects disabled reactions after joining', async () => {
        const { client, run } = setup({ allowed: new Api.ChatReactionsNone() });
        await run();
        expect(client.getMessages).not.toHaveBeenCalled();
        expect(client.invoke).toHaveBeenCalledTimes(2);
    });

    it('chooses only an allowed positive emoji', async () => {
        const { client, run } = setup({ allowed: new Api.ChatReactionsSome({ reactions: [new Api.ReactionEmoji({ emoticon: '👏' })] }) });
        await run();
        expect(client.invoke.mock.calls[2][0].reaction[0].emoticon).toBe('👏');
    });

    it.each(['❤', '❤️'])('supports heart-only channels and sends the exact allowed form %s', async (heart) => {
        const { client, run } = setup({ allowed: new Api.ChatReactionsSome({ reactions: [new Api.ReactionEmoji({ emoticon: heart })] }) });
        await run();
        expect(client.invoke.mock.calls[2][0].reaction[0].emoticon).toBe(heart);
    });

    it.each([{ messages: [] }, { messages: [instance(Api.MessageService, { id: 1 })] }, { messages: [instance(Api.Message, {
        id: 2, post: true, reactions: { results: [{ chosenOrder: 0 }] },
    })] }])('skips empty, service, and already-reacted posts: %j', async ({ messages }) => {
        const { client, run } = setup({ messages });
        await run();
        expect(client.invoke).toHaveBeenCalledTimes(2);
    });

    describe('outcome (one log line per pick)', () => {
        it('reacted: emoji, post, joined, and confirmed from the returned Updates', async () => {
            jest.spyOn(Math, 'random').mockReturnValue(0);
            const { client, run } = setup();
            client.invoke.mockImplementation(async (request) => {
                if (request instanceof Api.channels.GetFullChannel) return { fullChat: instance(Api.ChannelFull, { availableReactions: new Api.ChatReactionsAll({}) }) };
                if (request instanceof Api.messages.SendReaction) return instance(Api.Updates, { updates: [instance(Api.UpdateMessageReactions, {
                    msgId: 42, reactions: { results: [{ chosenOrder: 0, count: 1, reaction: new Api.ReactionEmoji({ emoticon: '👍' }) }] },
                })] });
                return {};
            });
            expect(await run()).toEqual({ channel: 'client_channel', joined: true, reaction: '👍', reason: 'reacted', post: 42, confirmed: true, comment: 'off' });
        });
        // GramJS sets an absent optional flag to null (not undefined): build ReactionCount by round-tripping its bytes.
        const wireCount = (emoticon: string, count: number, chosenOrder?: number): Api.ReactionCount =>
            new BinaryReader(new Api.ReactionCount({ reaction: new Api.ReactionEmoji({ emoticon }), count, chosenOrder }).getBytes()).tgReadObject();
        it('another user\'s reaction (wire chosenOrder null) is not ours: the account reacts', async () => {
            jest.spyOn(Math, 'random').mockReturnValue(0);
            const other = wireCount('🔥', 3);
            expect(other.chosenOrder).toBeNull();
            const { client, run } = setup({ messages: [instance(Api.Message, { id: 7, post: true, reactions: { results: [other] } })] });
            expect(await run()).toMatchObject({ reason: 'reacted', reaction: '👍', post: 7 });
            expect(client.invoke.mock.calls.some(([request]) => request instanceof Api.messages.SendReaction)).toBe(true);
        });
        it.each([0, 2])('our own reaction (wire chosenOrder %p) still counts as already reacted', async (order) => {
            const mine = wireCount('👍', 1, order);
            const { client, run } = setup({ messages: [instance(Api.Message, { id: 7, post: true, reactions: { results: [mine] } })] });
            expect(await run()).toMatchObject({ reason: 'already_reacted', post: null });
            expect(client.invoke.mock.calls.some(([request]) => request instanceof Api.messages.SendReaction)).toBe(false);
        });
        it('Updates echo with only other users on the emoji (wire chosenOrder null): confirmed false', async () => {
            jest.spyOn(Math, 'random').mockReturnValue(0);
            const { client, run } = setup({ left: false });
            client.invoke.mockImplementation(async (request) => {
                if (request instanceof Api.channels.GetFullChannel) return { fullChat: instance(Api.ChannelFull, { availableReactions: new Api.ChatReactionsAll({}) }) };
                if (request instanceof Api.messages.SendReaction) return instance(Api.Updates, { updates: [instance(Api.UpdateMessageReactions, {
                    msgId: 42, reactions: { results: [wireCount('👍', 4)] },
                })] });
                return {};
            });
            expect(await run()).toMatchObject({ reason: 'reacted', reaction: '👍', confirmed: false });
        });
        it('reacted but not echoed in the Updates: confirmed false', async () => {
            const { run } = setup({ left: false });
            expect(await run()).toMatchObject({ joined: false, reason: 'reacted', post: 42, confirmed: false });
        });
        it.each([
            [{ messages: [] }, 'no_post'],
            [{ messages: [instance(Api.MessageService, { id: 1 })] }, 'no_post'],
            [{ messages: [instance(Api.Message, { id: 2, post: true, reactions: { results: [{ chosenOrder: 0 }] } })] }, 'already_reacted'],
            [{ allowed: new Api.ChatReactionsNone() }, 'reactions_off'],
            [{ id: '456' }, 'id_mismatch'],
        ])('skip %j -> %s', async (options, reason) => {
            const { run } = setup(options as any);
            expect(await run()).toMatchObject({ reason, reaction: null, post: null, confirmed: null });
        });
    });

    it('stops after a join rejection without trying another channel or post', async () => {
        const { client, run } = setup();
        client.invoke.mockRejectedValue(new Error('FLOOD_WAIT_300'));
        await expect(run()).rejects.toThrow('FLOOD_WAIT_300');
        expect(client.invoke).toHaveBeenCalledTimes(1);
        expect(client.getMessages).not.toHaveBeenCalled();
    });

    it('samples one active resolvable collection row; empty inventory makes no Telegram calls', async () => {
        const model = { aggregate: jest.fn().mockResolvedValue([]) };
        const service = new ClientChannelsService(model as any, null, null, null, null, null, null);
        const client = { getEntity: jest.fn() };
        await service.engageRandomChannel(client as any, '1001');
        expect(model.aggregate).toHaveBeenCalledWith([
            { $match: { status: 'active', channelId: { $type: 'string', $ne: '' }, username: { $type: 'string', $ne: '' } } },
            { $sample: { size: 1 } },
            { $project: { _id: 1, clientId: 1, channelId: 1, username: 1 } },
        ]);
        expect(client.getEntity).not.toHaveBeenCalled();
    });
});

describe('linked discussion comments', () => {
    function setup(options: {
        allowed?: any; reacted?: boolean; lastAttempted?: number; linkedId?: string | null;
        group?: any; messages?: any[]; roots?: any[]; commentsEnabled?: boolean;
    } = {}) {
        const id = (value: string) => ({ toString: () => value });
        const entity = instance(Api.Channel, { id: id('123'), left: false });
        const group = instance(Api.Channel, { id: id('700'), megagroup: true, left: true, ...options.group });
        const post = instance(Api.Message, { id: 42, post: true,
            replies: { comments: options.commentsEnabled ?? true, channelId: id('700') },
            ...(options.reacted ? { reactions: { results: [{ chosenOrder: 0 }] } } : {}),
        });
        const client = {
            getEntity: jest.fn().mockResolvedValue(entity),
            getMessages: jest.fn().mockResolvedValue(options.messages ?? [post]),
            invoke: jest.fn().mockImplementation(async (request) => {
                if (request instanceof Api.channels.GetFullChannel) return { fullChat: instance(Api.ChannelFull, {
                    availableReactions: options.allowed ?? new Api.ChatReactionsAll({}),
                    linkedChatId: options.linkedId === null ? undefined : id(options.linkedId ?? '700'),
                }) };
                if (request instanceof Api.messages.GetDiscussionMessage) return {
                    chats: [group], messages: options.roots ?? [instance(Api.Message, {
                        id: 901, peerId: instance(Api.PeerChannel, { channelId: id('700') }),
                    })],
                };
                return {};
            }),
        };
        const policy = { lastAttemptedPostId: options.lastAttempted,
            attempt: jest.fn(async (_postId, _postText, send) => { await send('Koi sawaal ho toh pooch lo 🙂'); }),
        };
        // The helper consumes the policy's read watermark; the callback owns the durable claim.
        const run = () => joinAndEngageWithClientChannel(client as any, { channelId: '-100123', username: 'client_channel' }, {
            lastAttemptedPostId: policy.lastAttemptedPostId, attempt: policy.attempt,
        });
        const sent = () => client.invoke.mock.calls.map(([request]) => request).filter((r) => r instanceof Api.messages.SendMessage);
        return { client, policy, run, sent };
    }

    it('different user connections can each react and comment on the same post', async () => {
        const users = [setup(), setup(), setup()];
        await Promise.all(users.map((user) => user.run()));
        for (const user of users) {
            expect(user.sent()).toHaveLength(1);
            expect(user.client.invoke.mock.calls.filter(([r]) => r instanceof Api.messages.SendReaction)).toHaveLength(1);
        }
    });

    it.each([{ allowed: new Api.ChatReactionsNone() }, { reacted: true }])('still comments when reaction is unavailable: %j', async (options) => {
        const { run, client, sent } = setup(options);
        await run();
        expect(client.invoke.mock.calls.some(([r]) => r instanceof Api.messages.SendReaction)).toBe(false);
        expect(sent()).toHaveLength(1);
    });

    it.each([{ linkedId: null }, { commentsEnabled: false }, { lastAttempted: 42 }, { lastAttempted: 100 }, { messages: [] }])(
        'skips ineligible or already-claimed posts before discussion lookup: %j', async (options) => {
            const { run, client, sent, policy } = setup(options);
            await run();
            expect(client.invoke.mock.calls.some(([r]) => r instanceof Api.messages.GetDiscussionMessage)).toBe(false);
            expect(sent()).toHaveLength(0);
            expect(policy.attempt).not.toHaveBeenCalled();
        },
    );

    it.each([
        { joinToSend: true }, { joinRequest: true }, { restricted: true }, { megagroup: false }, { broadcast: true },
        { bannedRights: { sendMessages: true } }, { bannedRights: { sendPlain: true } }, { bannedRights: { viewMessages: true } },
        { defaultBannedRights: { sendMessages: true } }, { defaultBannedRights: { sendPlain: true } },
    ])('respects discussion restrictions without joining extra groups: %j', async (group) => {
        const { run, client, sent, policy } = setup({ group });
        await run();
        expect(sent()).toHaveLength(0);
        expect(policy.attempt).not.toHaveBeenCalled();
        expect(client.invoke.mock.calls.some(([r]) => r instanceof Api.channels.JoinChannel)).toBe(false);
    });

    it('allows an existing group member and respects its admin exception to defaults', async () => {
        const { run, sent } = setup({ group: { left: false, joinToSend: true, joinRequest: true,
            adminRights: {}, defaultBannedRights: { sendMessages: true } } });
        await run();
        expect(sent()).toHaveLength(1);
    });

    it('rejects a mismatched linked group or missing thread', async () => {
        const { run, sent, policy } = setup({ linkedId: '999' });
        await run();
        expect(policy.attempt).not.toHaveBeenCalled();
        expect(sent()).toHaveLength(0);
        const missing = setup({ roots: [] });
        await missing.run();
        expect(missing.sent()).toHaveLength(0);
    });

    it('a rejected reaction stops before the comment path instead of bypassing a wait', async () => {
        const { run, client, policy } = setup();
        const invoke = client.invoke.getMockImplementation();
        client.invoke.mockImplementation((r) => r instanceof Api.messages.SendReaction
            ? Promise.reject(new Error('FLOOD_WAIT_300')) : invoke(r));
        await expect(run()).rejects.toThrow('FLOOD_WAIT_300');
        expect(policy.attempt).not.toHaveBeenCalled();
        expect(client.invoke.mock.calls.some(([r]) => r instanceof Api.messages.GetDiscussionMessage)).toBe(false);
    });

    it.each([Api.messages.GetDiscussionMessage, Api.messages.SendMessage])('propagates Telegram failures without retries', async (Request) => {
        const { run, client, sent } = setup();
        const invoke = client.invoke.getMockImplementation();
        client.invoke.mockImplementation((r) => r instanceof Request ? Promise.reject(new Error('SESSION_REVOKED')) : invoke(r));
        await expect(run()).rejects.toThrow('SESSION_REVOKED');
        expect(sent().length).toBeLessThanOrEqual(1);
        expect(client.invoke.mock.calls.filter(([r]) => r instanceof Request)).toHaveLength(1);
    });
});
