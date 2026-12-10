/** Subscriber feedback stays available; this switch controls only managed-account comments. */
export const clientChannelCommentsEnabled = (): boolean =>
    process.env.CLIENT_CHANNEL_COMMENTS_ENABLED?.trim().toLowerCase() === 'true';
