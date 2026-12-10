jest.mock('./client-channel-engagement', () => ({ joinAndEngageWithClientChannel: jest.fn() }));

import { Model } from 'mongoose';
import { ClientChannelSchema } from './client-channel.schema';
import { ClientChannelCommentSchema } from './client-channel-comment-state.schema';
import { ClientChannelsService } from './client-channels.service';
import { joinAndEngageWithClientChannel } from './client-channel-engagement';
import { MongoTestContext, startMongo, stopMongo } from '../__tests__/api-test-helpers';

describe('durable per-user comment reservation', () => {
    const previousFlag = process.env.CLIENT_CHANNEL_COMMENTS_ENABLED;
    let mongo: MongoTestContext;
    let channels: Model<any>;
    let state: Model<any>;
    let postId: number;
    let send: jest.Mock;
    const ai = { generateTeamReply: jest.fn() };
    const service = () => new ClientChannelsService(channels, null, null, null, null, state, ai as any);
    const run = (user = '1001') => service().engageRandomChannel({} as any, user);
    beforeAll(async () => {
        mongo = await startMongo('channel-comment-reservations');
        channels = mongo.connection.model('CommentChannelTest', ClientChannelSchema);
        state = mongo.connection.model('CommentStateTest', ClientChannelCommentSchema);
        await Promise.all([channels.init(), state.init()]);
    });
    afterAll(async () => {
        if (previousFlag === undefined) delete process.env.CLIENT_CHANNEL_COMMENTS_ENABLED;
        else process.env.CLIENT_CHANNEL_COMMENTS_ENABLED = previousFlag;
        await stopMongo(mongo);
    });
    beforeEach(async () => {
        process.env.CLIENT_CHANNEL_COMMENTS_ENABLED = 'true';
        await Promise.all([channels.deleteMany({}), state.deleteMany({})]);
        await channels.collection.insertOne({ clientId: 'client', channelId: '-100123', username: 'client_channel',
            status: 'active', source: 'reused', createdAt: new Date() });
        postId = 42;
        send = jest.fn().mockResolvedValue(undefined);
        ai.generateTeamReply.mockReset().mockResolvedValue('Koi sawaal ho toh pooch lo 🙂');
        (joinAndEngageWithClientChannel as jest.Mock).mockImplementation(async (_client, _channel, policy) => {
            const id = postId;
            await policy.attempt(id, 'Source post', (body) => send(id, body));
        });
    });
    afterEach(() => { jest.restoreAllMocks(); });

    it.each([undefined, '', 'false', '0', 'invalid'])('comments are off for %s; channel engagement still runs and the next refresh works', async (flag) => {
        if (flag === undefined) delete process.env.CLIENT_CHANNEL_COMMENTS_ENABLED;
        else process.env.CLIENT_CHANNEL_COMMENTS_ENABLED = flag;
        (joinAndEngageWithClientChannel as jest.Mock).mockImplementation(async (_client, _channel, policy, outcome) => {
            outcome.reaction = '👍';
            if (policy) await policy.attempt(42, 'Post', send);
            return outcome;
        });
        expect((await run()).reaction).toBe('👍');
        expect(send).not.toHaveBeenCalled();
        expect(ai.generateTeamReply).not.toHaveBeenCalled();
        expect(await state.countDocuments()).toBe(0);
        process.env.CLIENT_CHANNEL_COMMENTS_ENABLED = 'true';
        await run();
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('disabling comments during AI generation prevents the send', async () => {
        ai.generateTeamReply.mockImplementationOnce(async () => {
            process.env.CLIENT_CHANNEL_COMMENTS_ENABLED = 'false';
            return 'Reply';
        });
        await run();
        expect(send).not.toHaveBeenCalled();
        expect((await state.findById('1001:123').lean()).lastPublishedPostId).toBe(0);
    });

    it('one user shares an atomic claim across workers and restarted service instances', async () => {
        await Promise.all([run(), run()]);
        await run();
        expect(send).toHaveBeenCalledTimes(1);
        expect(ai.generateTeamReply).toHaveBeenCalledTimes(1);
        const row = await state.findById('1001:123').lean();
        expect(row.lastAttemptedPostId).toBe(42);
        expect(row.lastPublishedPostId).toBe(42);
        expect(row.lastAttemptAt).toBeInstanceOf(Date);
        expect(row.lastPublishedAt).toBeInstanceOf(Date);
    });

    it('different users may comment on the same channel post', async () => {
        await Promise.all([run('1001'), run('1002'), run('1003')]);
        expect(send).toHaveBeenCalledTimes(3);
        expect(await state.countDocuments()).toBe(3);
    });

    it('the same user can comment on another channel even when its message IDs are lower', async () => {
        await run();
        await channels.updateOne({ clientId: 'client' }, { $set: { channelId: '-100999' } });
        postId = 10;
        await run();
        expect(send).toHaveBeenCalledTimes(2);
        expect((await state.findById('1001:999').lean()).lastPublishedPostId).toBe(10);
    });

    it('legacy client records sharing a channel still deduplicate the same user', async () => {
        await channels.collection.insertOne({ clientId: 'other', channelId: '123', username: 'same_channel',
            status: 'active', source: 'reused', createdAt: new Date() });
        await Promise.all([run(), run(), run(), run()]);
        expect(send).toHaveBeenCalledTimes(1);
        expect(await state.countDocuments()).toBe(1);
    });

    it('keeps an ambiguous send reserved after failure, but allows a newer post next', async () => {
        send.mockRejectedValueOnce(new Error('network timeout'));
        await expect(run()).rejects.toThrow('network timeout');
        await run();
        expect(send).toHaveBeenCalledTimes(1);
        expect((await state.findById('1001:123').lean()).lastPublishedPostId).toBe(0);
        postId = 43;
        await run();
        expect(send).toHaveBeenCalledTimes(2);
        expect((await state.findById('1001:123').lean()).lastPublishedPostId).toBe(43);
    });

    it('a failed reservation sends nothing and the next refresh remains usable', async () => {
        const update = jest.spyOn(state, 'findOneAndUpdate').mockImplementationOnce(() => { throw new Error('DB unavailable'); });
        await expect(run()).rejects.toThrow('DB unavailable');
        expect(send).not.toHaveBeenCalled();
        expect(ai.generateTeamReply).not.toHaveBeenCalled();
        update.mockRestore();
        await run();
        expect(send).toHaveBeenCalledTimes(1);
    });

    it.each(['unavailable', 'error'])('AI %s skips the comment without fixed-text fallback or repeated AI calls', async (failure) => {
        if (failure === 'unavailable') ai.generateTeamReply.mockResolvedValueOnce(null);
        else ai.generateTeamReply.mockRejectedValueOnce(new Error('AI unavailable'));
        if (failure === 'error') await expect(run()).rejects.toThrow('AI unavailable');
        else await run();
        await run();
        expect(send).not.toHaveBeenCalled();
        expect(ai.generateTeamReply).toHaveBeenCalledTimes(1);
        postId = 43;
        await run();
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('does not send if retired while AI generation is in flight', async () => {
        ai.generateTeamReply.mockImplementationOnce(async () => {
            await channels.updateOne({ clientId: 'client' }, { $set: { status: 'retired' } });
            return 'Koi sawaal?';
        });
        await run();
        expect(send).not.toHaveBeenCalled();
        expect((await state.findById('1001:123').lean()).lastPublishedPostId).toBe(0);
    });

    it('skips a channel retired during preparation without consuming a reservation', async () => {
        (joinAndEngageWithClientChannel as jest.Mock).mockImplementation(async (_client, _channel, policy) => {
            await channels.updateOne({ clientId: 'client' }, { $set: { status: 'retired' } });
            await policy.attempt(42, 'Post', send);
        });
        await run();
        expect(send).not.toHaveBeenCalled();
        expect(await state.countDocuments()).toBe(0);
    });

    it('never backfills older posts for a user after a newer attempt', async () => {
        postId = 100;
        await run();
        postId = 42;
        await run();
        expect(send).toHaveBeenCalledTimes(1);
        expect((await state.findById('1001:123').lean()).lastAttemptedPostId).toBe(100);
    });

    it('a failed success-metadata write does not enable another send', async () => {
        const update = jest.spyOn(state, 'updateOne').mockImplementationOnce(() => { throw new Error('metadata write failed'); });
        await expect(run()).rejects.toThrow('metadata write failed');
        update.mockRestore();
        await run();
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('an older slow send cannot overwrite newer published-post metadata', async () => {
        let release: () => void;
        let started: () => void;
        const blocked = new Promise<void>((resolve) => { release = resolve; });
        const waiting = new Promise<void>((resolve) => { started = resolve; });
        send.mockImplementation(async (id) => { if (id === 42) { started(); await blocked; } });
        const first = run();
        await waiting;
        postId = 43;
        await run();
        release();
        await first;
        const row = await state.findById('1001:123').lean();
        expect(row.lastAttemptedPostId).toBe(43);
        expect(row.lastPublishedPostId).toBe(43);
    });

    it('does not reserve comments under an absent user identity', async () => {
        await run('');
        expect(send).not.toHaveBeenCalled();
        expect(await state.countDocuments()).toBe(0);
    });
});
