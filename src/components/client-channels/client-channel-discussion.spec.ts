import { Api, TelegramClient } from 'telegram';
import bigInt from 'big-integer';
import { discussionClient, ensureDiscussionOnOwner, DiscussionSpec } from './client-channel-discussion';
import { OwnerChannelClient, OwnerChannelDeps } from './client-channel-create';

describe('owner discussion setup', () => {
    const previousFlag = process.env.CLIENT_CHANNEL_COMMENTS_ENABLED;
    const group = { id: '555', accessHash: '666' };
    let client: OwnerChannelClient;
    let deps: OwnerChannelDeps;
    let spec: DiscussionSpec;
    let ended: jest.Mock;
    beforeEach(() => {
        delete process.env.CLIENT_CHANNEL_COMMENTS_ENABLED;
        ended = jest.fn().mockResolvedValue(undefined);
        client = {
            discussion: {
                read: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(group),
                create: jest.fn().mockResolvedValue(group), prepare: jest.fn().mockResolvedValue(undefined), link: jest.fn().mockResolvedValue(undefined),
            },
            connect: jest.fn().mockResolvedValue(undefined), destroy: jest.fn().mockResolvedValue(undefined),
            checkUsername: jest.fn(), createBroadcast: jest.fn(), setUsername: jest.fn(), clearHistoryTtl: jest.fn(), defaultHistoryTtl: jest.fn(), addBotAdmin: jest.fn(),
        };
        deps = {
            findOwnerDoc: jest.fn().mockResolvedValue({ mobile: '1000', session: 'session', status: 'active', inUse: false, inPool: false }),
            primaryMobiles: jest.fn().mockResolvedValue(new Set()), poolKeyBusy: jest.fn().mockResolvedValue({ busy: false }),
            acquireLease: jest.fn().mockResolvedValue({ ok: true, lease: { lost: false } }), endLease: ended,
            createClient: jest.fn().mockResolvedValue(client),
        };
        spec = {
            username: 'channel', channelId: '123', title: 'Channel Discussion', group: null,
            active: jest.fn().mockResolvedValue(true), claim: jest.fn().mockResolvedValue(true), save: jest.fn().mockResolvedValue(undefined),
        };
    });
    afterAll(() => {
        if (previousFlag === undefined) delete process.env.CLIENT_CHANNEL_COMMENTS_ENABLED;
        else process.env.CLIENT_CHANNEL_COMMENTS_ENABLED = previousFlag;
    });
    const run = () => ensureDiscussionOnOwner('1000', spec, deps);
    it('saves a single group before linking, verifies, then releases the session', async () => {
        expect(await run()).toEqual({ ok: true, groupId: group.id });
        expect(client.discussion.create).toHaveBeenCalledTimes(1);
        expect((spec.save as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((client.discussion.link as jest.Mock).mock.invocationCallOrder[0]);
        expect(client.discussion.read).toHaveBeenCalledTimes(3);
        expect(ended).toHaveBeenCalledWith({ lost: false }, true, '1000');
    });
    it('reuses an existing linked group and never replaces it', async () => {
        (client.discussion.read as jest.Mock).mockReset().mockResolvedValue(group);
        expect(await run()).toEqual({ ok: true, groupId: group.id });
        expect(client.discussion.create).not.toHaveBeenCalled();
        expect(client.discussion.link).not.toHaveBeenCalled();
    });
    it('retries failed linking using the saved group without creating another', async () => {
        (spec.save as jest.Mock).mockImplementation(async (g) => { spec.group = g; });
        (client.discussion.link as jest.Mock).mockRejectedValueOnce(new Error('link failed'));
        expect(await run()).toMatchObject({ ok: false, stage: 'discussion_link' });
        (client.discussion.read as jest.Mock).mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(group);
        expect(await run()).toEqual({ ok: true, groupId: group.id });
        expect(client.discussion.create).toHaveBeenCalledTimes(1);
        expect(client.destroy).toHaveBeenCalledTimes(2);
    });
    it('does not retry an ambiguous creation and still releases the session', async () => {
        (spec.claim as jest.Mock).mockResolvedValue(false);
        expect(await run()).toMatchObject({ ok: false, stage: 'discussion_create' });
        expect(client.discussion.create).not.toHaveBeenCalled();
        expect(client.discussion.link).not.toHaveBeenCalled();
        expect(ended).toHaveBeenCalledWith({ lost: false }, true, '1000');
    });
    it('stops before linking if comments become enabled during preparation', async () => {
        (client.discussion.prepare as jest.Mock).mockImplementation(async () => { process.env.CLIENT_CHANNEL_COMMENTS_ENABLED = 'true'; });
        expect(await run()).toMatchObject({ ok: false, stage: 'discussion_link' });
        expect(client.discussion.link).not.toHaveBeenCalled();
        expect(ended).toHaveBeenCalledTimes(1);
    });
    it('does not link a retired channel and releases the owner session', async () => {
        (spec.active as jest.Mock).mockResolvedValue(false);
        expect(await run()).toMatchObject({ ok: false, stage: 'discussion_read' });
        expect(client.discussion.create).not.toHaveBeenCalled();
        expect(ended).toHaveBeenCalledTimes(1);
    });
    it('never replaces a discussion linked by another operator during setup', async () => {
        (client.discussion.read as jest.Mock).mockReset().mockResolvedValueOnce(null).mockResolvedValue({ id: '999', accessHash: '888' });
        expect(await run()).toMatchObject({ ok: false, stage: 'discussion_link' });
        expect(client.discussion.link).not.toHaveBeenCalled();
    });
    it('fails verification when Telegram does not retain the link', async () => {
        (client.discussion.read as jest.Mock).mockReset().mockResolvedValue(null);
        expect(await run()).toMatchObject({ ok: false, stage: 'discussion_verify' });
        expect(ended).toHaveBeenCalledTimes(1);
    });
});

describe('discussion Telegram adapter', () => {
    const broadcast = () => new Api.Channel({ id: bigInt(123), creator: true, broadcast: true, title: 'Channel' } as any);
    const group = () => new Api.Channel({ id: bigInt(555), accessHash: bigInt(666), creator: true, megagroup: true, title: 'Discussion' } as any);
    const ref = { id: '555', accessHash: '666' };
    const full = (fields = {}, chats: Api.Channel[] = [group()]) => ({ fullChat: new Api.ChannelFull(fields as any), chats });
    let invoke: jest.Mock;
    let getEntity: jest.Mock;
    let edge: ReturnType<typeof discussionClient>;
    beforeEach(() => {
        invoke = jest.fn();
        getEntity = jest.fn().mockResolvedValue(broadcast());
        edge = discussionClient({ invoke, getEntity, getInputEntity: jest.fn().mockResolvedValue(new Api.InputChannel({ channelId: bigInt(123), accessHash: bigInt(9) })) } as unknown as TelegramClient);
    });
    it('resolves a linked supergroup and validates the channel identity/owner', async () => {
        invoke.mockResolvedValue(full({ linkedChatId: bigInt(555) }));
        expect(await edge.read('channel', '-100123')).toEqual(ref);
        getEntity.mockResolvedValue(new Api.Channel({ id: bigInt(123), broadcast: true } as any));
        await expect(edge.read('channel', '-100123')).rejects.toThrow('ownership mismatch');
        getEntity.mockResolvedValue(broadcast());
        await expect(edge.read('channel', '-100999')).rejects.toThrow('identity');
        expect(invoke).toHaveBeenCalledTimes(1);
    });
    it('creates a supergroup, then uses its exact returned identity', async () => {
        invoke.mockResolvedValue({ chats: [group()] });
        expect(await edge.create('Discussion')).toEqual(ref);
        expect(invoke.mock.calls[0][0]).toMatchObject({ megagroup: true, title: 'Discussion' });
    });
    it('clears inherited auto-delete, unhides history, and reads back the settings', async () => {
        invoke.mockResolvedValueOnce(full({ hiddenPrehistory: true, ttlPeriod: 86400 }))
            .mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(full({ ttlPeriod: 0 }));
        await edge.prepare(ref, '-100123');
        expect(invoke.mock.calls[1][0]).toBeInstanceOf(Api.channels.TogglePreHistoryHidden);
        expect(invoke.mock.calls[2][0]).toBeInstanceOf(Api.messages.SetHistoryTTL);
        expect(invoke.mock.calls[2][0].period).toBe(0);
        expect(invoke.mock.calls[3][0]).toBeInstanceOf(Api.channels.GetFullChannel);
    });
    it('leaves safe settings unchanged and verifies the group again', async () => {
        invoke.mockResolvedValue(full());
        await edge.prepare(ref, '-100123');
        expect(invoke).toHaveBeenCalledTimes(2);
        expect(invoke.mock.calls.every(([request]) => request instanceof Api.channels.GetFullChannel)).toBe(true);
    });
    it('rejects a group that blocks subscriber messages', async () => {
        const chat = group();
        chat.defaultBannedRights = new Api.ChatBannedRights({ untilDate: 0, sendPlain: true });
        invoke.mockResolvedValue(full({}, [chat]));
        await expect(edge.prepare(ref, '-100123')).rejects.toThrow('subscriber messages');
        expect(invoke).toHaveBeenCalledTimes(1);
    });
    it('fails when auto-delete remains enabled after the clear', async () => {
        invoke.mockResolvedValueOnce(full({ ttlPeriod: 86400 })).mockResolvedValueOnce(true).mockResolvedValueOnce(full({ ttlPeriod: 86400 }));
        await expect(edge.prepare(ref, '-100123')).rejects.toThrow('settings verification');
    });
    it('does not reassign a group belonging to another channel', async () => {
        invoke.mockResolvedValue(full({ linkedChatId: bigInt(999) }));
        await expect(edge.prepare(ref, '-100123')).rejects.toThrow('already linked to another channel');
        expect(invoke).toHaveBeenCalledTimes(1);
    });
    it('links the exact group and fails on a false Telegram response', async () => {
        invoke.mockResolvedValue(false);
        await expect(edge.link('channel', ref)).rejects.toThrow('returned false');
        expect(invoke.mock.calls[0][0]).toBeInstanceOf(Api.channels.SetDiscussionGroup);
        expect(invoke.mock.calls[0][0].group.channelId.toString()).toBe('555');
    });
});
