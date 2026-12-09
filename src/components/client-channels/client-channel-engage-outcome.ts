/**
 * What one engagement pick did, for the one log line per pick (logging only; no behaviour depends on it).
 * Filled as the steps run, so a caller that catches an error still sees how far the pick got.
 */
export interface EngageOutcome {
    channel: string | null;
    joined: boolean;
    reaction: string | null;
    reason: 'pending' | 'no_channel' | 'not_channel' | 'id_mismatch' | 'not_channel_full' | 'reactions_off' | 'no_post' | 'already_reacted' | 'reacted';
    post: number | null;
    /** After a sent reaction: whether the returned Updates carry it as chosen by this account. */
    confirmed: boolean | null;
    comment: 'off' | 'no_discussion' | 'no_post' | 'not_newer' | 'no_comments' | 'no_group' | 'no_rights' | 'attempted';
}

export const newEngageOutcome = (): EngageOutcome => ({
    channel: null, joined: false, reaction: null, reason: 'pending', post: null, confirmed: null, comment: 'off',
});
