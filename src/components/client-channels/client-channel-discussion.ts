import { Api, TelegramClient } from 'telegram';
import bigInt from 'big-integer';
import { withOwnerSession, type OwnerChannelDeps, type OwnerChannelStage } from './client-channel-create';
import { clientChannelCommentsEnabled } from './client-channel-comments.config';

export interface DiscussionGroup { id: string; accessHash: string }
export interface DiscussionClient {
    read(username: string, channelId: string): Promise<DiscussionGroup | null>;
    create(title: string): Promise<DiscussionGroup>;
    prepare(group: DiscussionGroup, channelId: string): Promise<void>;
    link(username: string, group: DiscussionGroup): Promise<void>;
}
export interface DiscussionSpec {
    username: string;
    channelId: string;
    title: string;
    group: DiscussionGroup | null;
    active(): Promise<boolean>;
    /** Durable claim before CreateChannel: an ambiguous request must never create a second group. */
    claim(): Promise<boolean>;
    save(group: DiscussionGroup): Promise<void>;
}
export type DiscussionResult = { ok: true; groupId: string } |
    { ok: false; stage: OwnerChannelStage; refused?: string; error?: string };

/** Same protected owner session and lease as channel creation; no account rotation or retries. */
export async function ensureDiscussionOnOwner(mobile: string, spec: DiscussionSpec, deps: OwnerChannelDeps): Promise<DiscussionResult> {
    const fail = (stage: OwnerChannelStage, error: string): DiscussionResult => ({ ok: false, stage, error });
    return withOwnerSession<DiscussionResult>(mobile, deps, async (client, ctx) => {
        const check = async () => {
            if (ctx.leaseLost()) throw new Error('cms lease lost');
            if (clientChannelCommentsEnabled()) throw new Error('disable automated comments before linking discussions');
            if (!await spec.active()) throw new Error('client channel is no longer active');
        };
        ctx.stage = 'discussion_read';
        await check();
        let linked = await client.discussion.read(spec.username, spec.channelId);
        if (linked && spec.group && linked.id !== spec.group.id) throw new Error('a different discussion group is already linked');
        let group = linked ?? spec.group;
        if (!group) {
            ctx.stage = 'discussion_create';
            await check();
            if (!await spec.claim()) throw new Error('group creation already attempted; reconcile its result before retrying');
            group = await client.discussion.create(spec.title);
        }
        // Persist before configuration/linking so a later failure resumes the same group.
        await spec.save(group);
        ctx.stage = 'discussion_prepare';
        await check();
        await client.discussion.prepare(group, spec.channelId);
        if (!linked) {
            ctx.stage = 'discussion_link';
            await check();
            // Re-read before linking; never replace a group that another operator linked.
            linked = await client.discussion.read(spec.username, spec.channelId);
            if (linked && linked.id !== group.id) throw new Error('a different discussion group is already linked');
            if (!linked) await client.discussion.link(spec.username, group);
        }
        ctx.stage = 'discussion_verify';
        await check();
        if ((await client.discussion.read(spec.username, spec.channelId))?.id !== group.id) throw new Error('discussion link verification failed');
        return { ok: true, groupId: group.id };
    }, fail);
}

/** GramJS edge; the owning account uses its existing identity profile, with retries disabled by the caller. */
export function discussionClient(client: TelegramClient): DiscussionClient {
    const input = (g: DiscussionGroup) => new Api.InputChannel({ channelId: bigInt(g.id), accessHash: bigInt(g.accessHash) });
    const groupOf = (chat: Api.Channel): DiscussionGroup => {
        if (!chat.megagroup || chat.broadcast || !chat.accessHash) throw new Error('discussion is not an accessible supergroup');
        return { id: chat.id.toString(), accessHash: chat.accessHash.toString() };
    };
    return {
        read: async (username, channelId) => {
            const channel = await client.getEntity(username);
            if (!(channel instanceof Api.Channel) || !channel.broadcast || !channel.creator
                || channel.id.toString() !== channelId.replace(/^-100/, '')) throw new Error('channel identity or ownership mismatch');
            const full = await client.invoke(new Api.channels.GetFullChannel({ channel }));
            if (!(full.fullChat instanceof Api.ChannelFull)) throw new Error('missing channel details');
            const linked = full.fullChat.linkedChatId?.toString();
            if (!linked) return null;
            const group = full.chats.find((c): c is Api.Channel => c instanceof Api.Channel && c.id.toString() === linked);
            if (!group) throw new Error('linked discussion group missing from channel details');
            return groupOf(group);
        },
        create: async (title) => {
            const result = await client.invoke(new Api.channels.CreateChannel({ title, about: 'Subscriber discussion and feedback.', megagroup: true }));
            const group = 'chats' in result && result.chats.find((c): c is Api.Channel => c instanceof Api.Channel && Boolean(c.megagroup));
            if (!group) throw new Error('CreateChannel returned no discussion group');
            return groupOf(group);
        },
        prepare: async (group, channelId) => {
            const channel = input(group);
            let full = await client.invoke(new Api.channels.GetFullChannel({ channel }));
            if (!(full.fullChat instanceof Api.ChannelFull)) throw new Error('missing discussion details');
            if (full.fullChat.linkedChatId && full.fullChat.linkedChatId.toString() !== channelId.replace(/^-100/, '')) {
                throw new Error('discussion group is already linked to another channel');
            }
            const chat = full.chats.find((c): c is Api.Channel => c instanceof Api.Channel && c.id.toString() === group.id);
            if (!chat?.creator || !chat.megagroup || chat.broadcast) throw new Error('discussion ownership or type mismatch');
            if (chat.defaultBannedRights?.sendMessages || chat.defaultBannedRights?.sendPlain) throw new Error('discussion does not permit subscriber messages');
            if (full.fullChat.hiddenPrehistory) await client.invoke(new Api.channels.TogglePreHistoryHidden({ channel, enabled: false }));
            if (full.fullChat.ttlPeriod) await client.invoke(new Api.messages.SetHistoryTTL({
                peer: new Api.InputPeerChannel({ channelId: channel.channelId, accessHash: channel.accessHash }), period: 0,
            }));
            full = await client.invoke(new Api.channels.GetFullChannel({ channel }));
            if (!(full.fullChat instanceof Api.ChannelFull) || full.fullChat.hiddenPrehistory || full.fullChat.ttlPeriod) throw new Error('discussion settings verification failed');
        },
        link: async (username, group) => {
            if (!await client.invoke(new Api.channels.SetDiscussionGroup({ broadcast: await client.getInputEntity(username), group: input(group) }))) {
                throw new Error('SetDiscussionGroup returned false');
            }
        },
    };
}
