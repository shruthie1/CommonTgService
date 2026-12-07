/**
 * Client-channel owner guard (owner 2026-12-07): the one place every picker and operator path keeps channel
 * owner accounts out of. Reads `clientChannels` through readChannelOwnerMobiles and fails closed: a failed or
 * impossible read throws, so the caller's run stops instead of picking an owner.
 */
import { BadRequestException } from '@nestjs/common';
import { canonMobile, ownerMobileForms, readChannelOwnerMobiles, type DbLike } from './client-channel-create';

/** An operator asked to use a client-channel owner account (HTTP 400). */
export class ChannelOwnerRefusedError extends BadRequestException {
    constructor(mobile: string) {
        super(`Mobile ••••${String(mobile).slice(-4)} owns a client channel; it is never used for pools, bots or maintenance`);
    }
}

/** Owner mobiles in both stored forms (with and without '+'), for a Mongo `$nin`. Throws when the read fails. */
export async function channelOwnerExclusion(db: DbLike | undefined | null): Promise<string[]> {
    return ownerMobileForms(await readChannelOwnerMobiles(db));
}

/** Throws ChannelOwnerRefusedError when `mobile` owns a client channel; the read error itself when the read fails. */
export async function assertNotChannelOwner(db: DbLike | undefined | null, mobile: string): Promise<void> {
    const owners = await readChannelOwnerMobiles(db);
    const canon = canonMobile(mobile);
    if (canon && owners.has(canon)) throw new ChannelOwnerRefusedError(mobile);
}
