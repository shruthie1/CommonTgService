import { Model } from 'mongoose';
import { startMongo, stopMongo } from '../__tests__/api-test-helpers';
import { ClientChannelDocument, ClientChannelSchema } from './client-channel.schema';
import { ClientChannelsService } from './client-channels.service';
import { DiscussionSpec } from './client-channel-discussion';

describe('discussion persistence and operator actions', () => {
    let mongo: Awaited<ReturnType<typeof startMongo>>;
    let model: Model<ClientChannelDocument>;
    let service: ClientChannelsService;
    const previousFlag = process.env.CLIENT_CHANNEL_COMMENTS_ENABLED;
    const buffer = { ensureOwnedDiscussion: jest.fn() };
    beforeAll(async () => {
        mongo = await startMongo('discussion-service');
        model = mongo.connection.model<ClientChannelDocument>('DiscussionChannel', ClientChannelSchema);
    });
    beforeEach(async () => {
        delete process.env.CLIENT_CHANNEL_COMMENTS_ENABLED;
        await model.deleteMany({});
        // Raw old-format documents have none of the new fields.
        await model.collection.insertOne({ clientId: 'test', channelId: '-100123', username: 'test_channel', ownerMobile: '1000', status: 'active' } as any);
        buffer.ensureOwnedDiscussion.mockReset().mockImplementation(async (_mobile, spec: DiscussionSpec) => {
            expect(await spec.active()).toBe(true);
            expect(await spec.claim()).toBe(true);
            expect(await spec.claim()).toBe(false);
            await spec.save({ id: '555', accessHash: '666' });
            return { ok: true, groupId: '555' };
        });
        service = new ClientChannelsService(model, { findAll: async () => [{ clientId: 'test', name: 'Persona' }] } as any, buffer as any, undefined as any, undefined as any, undefined as any, undefined as any);
    });
    afterAll(async () => {
        if (previousFlag === undefined) delete process.env.CLIENT_CHANNEL_COMMENTS_ENABLED;
        else process.env.CLIENT_CHANNEL_COMMENTS_ENABLED = previousFlag;
        await stopMongo(mongo);
    });
    it('claims once on old documents, saves identity before linking, and reuses it on the next run', async () => {
        expect(await service.ensureDiscussion('test')).toEqual({ clientId: 'test', ok: true, groupId: '555' });
        const doc = await model.findOne({ clientId: 'test' }).lean();
        expect(doc).toMatchObject({ discussionGroupId: '555', discussionGroupAccessHash: '666', discussionCreationAttemptedAt: expect.any(Date) });
        buffer.ensureOwnedDiscussion.mockImplementationOnce(async (_mobile, spec: DiscussionSpec) => {
            expect(spec.group).toEqual({ id: '555', accessHash: '666' });
            expect(spec.title).toBe('Persona Discussion');
            return { ok: true, groupId: '555' };
        });
        expect(await service.ensureDiscussion('test')).toMatchObject({ ok: true });
    });
    it('refuses when comments are enabled, then accepts after disabling', async () => {
        process.env.CLIENT_CHANNEL_COMMENTS_ENABLED = 'true';
        await expect(service.ensureDiscussion('test')).rejects.toThrow('Disable');
        expect(buffer.ensureOwnedDiscussion).not.toHaveBeenCalled();
        process.env.CLIENT_CHANNEL_COMMENTS_ENABLED = 'false';
        expect(await service.ensureDiscussion('test')).toMatchObject({ ok: true });
    });
    it('releases the operation lock after an error so the next call runs', async () => {
        buffer.ensureOwnedDiscussion.mockRejectedValueOnce(new Error('failure'));
        await expect(service.ensureDiscussion('test')).rejects.toThrow('failure');
        expect(await service.ensureDiscussion('test')).toMatchObject({ ok: true });
    });
    it('refuses incomplete saved identities instead of creating another group', async () => {
        await model.updateOne({ clientId: 'test' }, { $set: { discussionGroupId: '555' } });
        await expect(service.ensureDiscussion('test')).rejects.toThrow('Incomplete');
        expect(buffer.ensureOwnedDiscussion).not.toHaveBeenCalled();
    });
});
