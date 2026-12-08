import { Api } from 'telegram';
import { joinAndReactToClientChannel } from './client-channel-engagement';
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
        const run = () => joinAndReactToClientChannel(client as any, { username: 'client_channel', channelId: '-100123' });
        return { client, run };
    }

    it('joins one channel and then reacts to a post using the same connection', async () => {
        const { client, run } = setup();
        await run();
        expect(client.invoke.mock.calls.map(([request]) => request.className)).toEqual([
            'channels.JoinChannel', 'channels.GetFullChannel', 'messages.SendReaction',
        ]);
        expect(client.invoke.mock.calls[2][0]).toMatchObject({ msgId: 42, reaction: [{ emoticon: '👍' }] });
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

    it('stops after a join rejection without trying another channel or post', async () => {
        const { client, run } = setup();
        client.invoke.mockRejectedValue(new Error('FLOOD_WAIT_300'));
        await expect(run()).rejects.toThrow('FLOOD_WAIT_300');
        expect(client.invoke).toHaveBeenCalledTimes(1);
        expect(client.getMessages).not.toHaveBeenCalled();
    });

    it('samples one active resolvable collection row; empty inventory makes no Telegram calls', async () => {
        const model = { aggregate: jest.fn().mockResolvedValue([]) };
        const service = new ClientChannelsService(model as any, null, null, null, null);
        const client = { getEntity: jest.fn() };
        await service.engageRandomChannel(client as any);
        expect(model.aggregate).toHaveBeenCalledWith([
            { $match: { status: 'active', channelId: { $type: 'string', $ne: '' }, username: { $type: 'string', $ne: '' } } },
            { $sample: { size: 1 } },
            { $project: { _id: 0, channelId: 1, username: 1 } },
        ]);
        expect(client.getEntity).not.toHaveBeenCalled();
    });
});
