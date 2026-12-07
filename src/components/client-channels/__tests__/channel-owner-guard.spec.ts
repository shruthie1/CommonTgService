import { ChannelOwnerRefusedError, assertNotChannelOwner, channelOwnerExclusion } from '../channel-owner-guard';
import { readChannelOwnerMobiles } from '../client-channel-create';

/** Owner 2026-12-07: one guard for every path; reads fail closed. */
function db(rows: Array<Record<string, unknown>>) {
    return { collection: () => ({ find: () => ({ toArray: async () => rows }) }) };
}

describe('channel-owner-guard', () => {
    it('channelOwnerExclusion returns each owner with and without +', async () => {
        expect(await channelOwnerExclusion(db([{ ownerMobile: '+923000000001' }, { ownerMobile: '923000000002' }]))).toEqual(
            ['923000000001', '+923000000001', '923000000002', '+923000000002'],
        );
    });

    it('a missing db handle throws (fail closed), it never means "no owners"', async () => {
        await expect(readChannelOwnerMobiles(undefined)).rejects.toThrow('no database handle');
        await expect(channelOwnerExclusion(null)).rejects.toThrow('no database handle');
        await expect(assertNotChannelOwner(undefined, '923000000001')).rejects.toThrow('no database handle');
    });

    it('assertNotChannelOwner refuses an owner with a 400 and passes anyone else', async () => {
        const d = db([{ ownerMobile: '923000000001' }]);
        const err = await assertNotChannelOwner(d, '+923000000001').catch((e) => e);
        expect(err).toBeInstanceOf(ChannelOwnerRefusedError);
        expect(err.getStatus()).toBe(400);
        await expect(assertNotChannelOwner(d, '923000000002')).resolves.toBeUndefined();
    });

    it('a read error propagates', async () => {
        const bad = { collection: () => ({ find: () => ({ toArray: async () => { throw new Error('mongo down'); } }) }) };
        await expect(assertNotChannelOwner(bad, '923000000001')).rejects.toThrow('mongo down');
    });
});
