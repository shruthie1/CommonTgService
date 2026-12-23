import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { sleep } from 'telegram/Helpers';
import bigInt from 'big-integer';
import { TgContext, SessionInfo } from './types';
import { parseError } from '../../../utils/parseError';
import { sendBotNotice } from '../../../utils/bot-notice';
import { generateTGConfig } from '../utils/generateTGConfig';
import { getAuthProtectionReason, isAuthFingerprintMatch } from '../utils/tg-config';
import { EmailCodeError, MailReader, emailCodeLog } from '../../../IMap/IMap';
import { maskMobile } from '../../monitor/monitor-util';

/** Poll budget for Telegram's 2FA mail after the request: Gmail shows it ~13 s after Telegram sends it. */
const EMAIL_CODE_POLLS = 6;
const EMAIL_CODE_POLL_INTERVAL_MS = 10_000;

export function isOwnAuth(mobile: string, auth: Api.Authorization): boolean {
    // PRIMARY CHECK: Telegram flags the session making the API call as current.
    // This is infallible — it's the server telling us "this is YOU".
    if (auth.current) {
        return true;
    }

    return isAuthFingerprintMatch(mobile, auth);
}

export async function removeExternalLoginSessions(ctx: TgContext): Promise<void> {
    if (!ctx.client) throw new Error('Client is not initialized');
    const result = await ctx.client.invoke(new Api.account.GetAuthorizations());
    const authSummary = result.authorizations.map(formatAuthForLog);

    let keptCount = 0;
    let revokedCount = 0;
    let failedCount = 0;
    const failedAuths: string[] = [];

    ctx.logger.info(ctx.phoneNumber, `External login cleanup starting: total=${result.authorizations.length}`, authSummary);

    for (const auth of result.authorizations) {
        if (isOwnAuth(ctx.phoneNumber, auth)) {
            keptCount++;
            const protectionReason = auth.current
                ? 'current'
                : getAuthProtectionReason(auth) || 'fingerprint_match';
            ctx.logger.info(ctx.phoneNumber, `Keeping protected auth (${protectionReason}): ${auth.appName} | ${auth.deviceModel} | current=${auth.current}`);
            continue;
        }
        ctx.logger.info(ctx.phoneNumber, `Revoking auth: ${auth.appName} | ${auth.deviceModel} | ${auth.country}`);
        await sendBotNotice('notif', {
            severity: 'warning',
            title: 'Removing Auth',
            fields: [
                { label: 'Mobile', value: ctx.phoneNumber },
                { label: 'App', value: auth.appName || 'unknown', code: false },
                { label: 'Device', value: auth.deviceModel || 'unknown', code: false },
                { label: 'Country', value: auth.country || 'unknown', code: false },
                { label: 'API ID', value: auth.apiId || 'unknown' },
            ],
        });
        const revoked = await resetAuthorization(ctx, auth);
        if (revoked) {
            revokedCount++;
        } else {
            failedCount++;
            failedAuths.push(formatAuthForLog(auth));
        }
        await sleep(2000 + Math.random() * 3000); // Pause between revocations
    }

    ctx.logger.info(ctx.phoneNumber, `External login cleanup attempted: kept=${keptCount}, revoked=${revokedCount}, failed=${failedCount}`, {
        failedAuths,
    });

    // CRITICAL: Verify our session survived by making a simple API call
    try {
        const me = await ctx.client.getMe();
        if (!me) {
            throw new Error('Session verification failed after removeExternalLoginSessions — getMe returned null');
        }
        ctx.logger.info(ctx.phoneNumber, `Session verified alive after external login cleanup (user: ${maskMobile(me.phone)})`);
    } catch (verifyError) {
        ctx.logger.error(ctx.phoneNumber, 'CRITICAL: Our session may have been revoked during removeExternalLoginSessions!', verifyError);
        throw new Error(`Session self-check failed after removeExternalLoginSessions: ${verifyError}`);
    }

    const afterResult = await ctx.client.invoke(new Api.account.GetAuthorizations());
    const remainingOtherAuths = afterResult.authorizations.filter((auth) => !isOwnAuth(ctx.phoneNumber, auth));
    ctx.logger.info(ctx.phoneNumber, `External login cleanup verified: total=${afterResult.authorizations.length}, remainingOther=${remainingOtherAuths.length}`, {
        authorizations: afterResult.authorizations.map(formatAuthForLog),
    });

    if (failedCount > 0 || remainingOtherAuths.length > 0) {
        throw new Error(
            `removeExternalLoginSessions incomplete: failed=${failedCount}, remainingOther=${remainingOtherAuths.length}, remaining=${remainingOtherAuths.map(formatAuthForLog).join('; ')}`,
        );
    }
}

function formatAuthForLog(auth: Api.Authorization): string {
    return [
        `app=${auth.appName || 'unknown'}`,
        `device=${auth.deviceModel || 'unknown'}`,
        `country=${auth.country || 'unknown'}`,
        `current=${Boolean(auth.current)}`,
        `apiId=${auth.apiId || 'unknown'}`,
        `hash=${auth.hash?.toString?.() || 'unknown'}`,
    ].join(' | ');
}

async function resetAuthorization(ctx: TgContext, auth: Api.Authorization): Promise<boolean> {
    try {
        await ctx.client?.invoke(new Api.account.ResetAuthorization({ hash: auth.hash }));
        return true;
    } catch (error) {
        parseError(error, `Failed to reset authorization for ${ctx.phoneNumber}\n${auth.appName}:${auth.country}:${auth.deviceModel} `);
        ctx.logger.error(ctx.phoneNumber, `Failed to revoke auth: ${formatAuthForLog(auth)}`, error);
        return false;
    }
}

export async function getAuths(ctx: TgContext): Promise<Api.account.Authorizations> {
    if (!ctx.client) throw new Error('Client is not initialized');
    return await ctx.client.invoke(new Api.account.GetAuthorizations());
}

/**
 * Latest `dateActive` (YYYY-MM-DD) among authorizations that are not ours, or null when there is
 * no foreign authorization or the lookup failed. Callers that persist the value must treat null
 * as "unknown" and keep what they already have, not as "active today".
 */
export async function getLastForeignActiveDate(ctx: TgContext): Promise<string | null> {
    if (!ctx.client) throw new Error('Client is not initialized');

    try {
        const result = await ctx.client.invoke(new Api.account.GetAuthorizations());
        let latest = 0;

        result.authorizations.forEach((auth) => {
            if (!isOwnAuth(ctx.phoneNumber, auth)) {
                if (auth.dateActive && latest < auth.dateActive) {
                    latest = auth.dateActive;
                }
            }
        });

        if (latest === 0) return null;
        return new Date(latest * 1000).toISOString().split('T')[0];
    } catch (error) {
        ctx.logger.error(ctx.phoneNumber, 'Error getting last active time:', error);
        return null;
    }
}

/** Same as getLastForeignActiveDate but falls back to today (kept for the HTTP endpoint). */
export async function getLastActiveTime(ctx: TgContext): Promise<string> {
    return (await getLastForeignActiveDate(ctx)) ?? new Date().toISOString().split('T')[0];
}

export async function hasPassword(ctx: TgContext): Promise<boolean> {
    if (!ctx.client) throw new Error('Client is not initialized');
    try {
        const passwordInfo = await ctx.client.invoke(new Api.account.GetPassword());
        return passwordInfo.hasPassword || false;
    } catch (error) {
        ctx.logger.error(ctx.phoneNumber, 'Error checking password status:', error);
        return false;
    }
}

/** Telegram's longest inactive-session auto-termination TTL. */
export const AUTH_TTL_DAYS = 365;

/**
 * Telegram refuses SetAuthorizationTTL (FRESH_RESET_AUTHORISATION_FORBIDDEN) from a session younger than ~24 h.
 * Owner 2026-12-23: wait until our session is 7 days old.
 */
export const AUTH_TTL_MIN_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const FRESH_ERROR = 'FRESH_RESET_AUTHORISATION_FORBIDDEN';

/**
 * What one TTL call saw and did. `before` is the TTL read first (null when the read failed).
 * `too_fresh`: our session is under 7 days old (or Telegram said so), so no set; the next check tries again.
 */
export interface AuthTtlResult {
    before: number | null;
    outcome: 'already365' | 'set' | 'too_fresh' | 'failed';
    error?: string;
}

/**
 * Sets Telegram's inactive-session auto-termination TTL to 365 days (an account-wide setting).
 * Reads the current value first and skips the write when it is already 365. Never throws on an
 * RPC error: the outcome says what happened, and the caller logs and stores it.
 */
export async function setAuthorizationTTL(ctx: TgContext): Promise<AuthTtlResult> {
    if (!ctx.client) throw new Error('Client is not initialized');
    let before: number | null = null;
    try {
        // Read first: when Telegram already holds this TTL, skip the write.
        try {
            const current = await ctx.client.invoke(new Api.account.GetAuthorizations());
            const days = Number(current?.authorizationTtlDays);
            before = Number.isFinite(days) ? days : null;
            if (before === AUTH_TTL_DAYS) return { before, outcome: 'already365' };
            // Our own session (current: true). When it is missing or has no dateCreated, try the set as before.
            const own = (current?.authorizations ?? []).find((auth) => auth?.current);
            const created = Number(own?.dateCreated);
            if (created > 0 && Date.now() - created * 1000 < AUTH_TTL_MIN_SESSION_AGE_MS) return { before, outcome: 'too_fresh' };
        } catch (readError) {
            ctx.logger.warn(ctx.phoneNumber, 'Could not read current authorization TTL, setting it anyway:', readError);
        }
        const result = await ctx.client.invoke(
            new Api.account.SetAuthorizationTTL({ authorizationTtlDays: AUTH_TTL_DAYS }),
        );
        if (result === false) return { before, outcome: 'failed', error: 'SetAuthorizationTTL returned false' };
        return { before, outcome: 'set' };
    } catch (error) {
        const raw = error as { errorMessage?: unknown; message?: unknown };
        // Fallback when dateCreated was missing or the clocks disagree: Telegram's own "too fresh" answer.
        if (`${raw?.errorMessage ?? ''} ${raw?.message ?? ''}`.includes(FRESH_ERROR)) {
            return { before, outcome: 'too_fresh', error: FRESH_ERROR };
        }
        ctx.logger.error(ctx.phoneNumber, `Error setting authorization TTL (${AUTH_TTL_DAYS}d):`, error);
        return { before, outcome: 'failed', error: parseError(error, 'SetAuthorizationTTL', false).message };
    }
}

export async function set2fa(ctx: TgContext): Promise<{ email: string; hint: string; newPassword: string } | void> {
    if (!(await hasPassword(ctx))) {
        ctx.logger.info(ctx.phoneNumber, 'Password Does not exist, Setting 2FA');

        const imapService = MailReader.getInstance();
        const twoFaDetails = {
            email: 'storeslaksmi@gmail.com',
            hint: 'password - India143',
            newPassword: 'Ajtdmwajt1@',
        };

        const logTag = maskMobile(ctx.phoneNumber) || 'unknown';

        return imapService.runExclusive(async () => {
            ctx.logger.info(ctx.phoneNumber, 'Waiting for exclusive access to 2FA mailbox');
            try {
                await imapService.connectToMail(30_000);
            } catch (error) {
                emailCodeLog('failed', { reason: 'connect_failed', mobile: logTag });
                throw error;
            }

            try {
                // Snapshot BEFORE Telegram is asked to mail a code: only mails after this point can
                // carry this attempt's code (see MailReader.snapshotMailbox).
                const snapshot = await imapService.snapshotMailbox(logTag);
                ctx.logger.info(ctx.phoneNumber, 'Mail is ready, setting 2FA');
                const requestStartedAt = new Date();
                let codeRequests = 0;

                await ctx.client.updateTwoFaSettings({
                    isCheckPassword: false,
                    email: twoFaDetails.email,
                    hint: twoFaDetails.hint,
                    newPassword: twoFaDetails.newPassword,
                    emailCodeCallback: async (length: number) => {
                        codeRequests++;
                        ctx.logger.info(ctx.phoneNumber, `Email code requested by Telegram (length=${length}, request=${codeRequests})`);
                        if (codeRequests > 1) {
                            // gramjs only re-asks after onEmailCodeError, which throws. Never read a
                            // second code inside one attempt: the first mail may still be unread.
                            emailCodeLog('failed', { reason: 'second_request', mobile: logTag });
                            throw new EmailCodeError('EMAIL_CODE_SECOND_REQUEST', 'Telegram asked for a code twice in one attempt');
                        }
                        for (let poll = 1; poll <= EMAIL_CODE_POLLS; poll++) {
                            await new Promise((r) => setTimeout(r, EMAIL_CODE_POLL_INTERVAL_MS));
                            ctx.logger.info(ctx.phoneNumber, `Checking for email code (attempt ${poll}/${EMAIL_CODE_POLLS})`);
                            if (!(await imapService.isMailReady())) {
                                emailCodeLog('failed', { reason: 'connection_lost', mobile: logTag });
                                throw new Error('Mail connection lost while waiting for code');
                            }
                            const code = await imapService.getCode({ snapshot, expectedLength: length, requestStartedAt, logTag });
                            if (code) {
                                ctx.logger.info(ctx.phoneNumber, 'Got email code');
                                return code;
                            }
                        }
                        emailCodeLog('timeout', { reason: 'no_fresh_code', mobile: logTag, uid: snapshot.sinceUid });
                        throw new EmailCodeError(
                            'EMAIL_CODE_TIMEOUT',
                            `no fresh 2FA mail after ${EMAIL_CODE_POLLS} polls (${(EMAIL_CODE_POLLS * EMAIL_CODE_POLL_INTERVAL_MS) / 1000}s)`,
                        );
                    },
                    onEmailCodeError: (e: Error): never => {
                        // gramjs 2.26 (client/2fa.js) calls this SYNCHRONOUSLY inside a
                        // `while (true)` catch block and ignores the return value. A returned
                        // rejected promise floats (unhandledRejection -> process exit) and the
                        // loop asks for another code. A synchronous throw leaves the catch block,
                        // ends the loop, and rejects updateTwoFaSettings for the set2fa caller.
                        ctx.logger.error(ctx.phoneNumber, 'Email code error:', parseError(e));
                        throw e;
                    },
                });
            } finally {
                await imapService.disconnectFromMail().catch(() => {});
            }

            ctx.logger.info(ctx.phoneNumber, '2FA set successfully');
            return twoFaDetails;
        }, logTag);
    } else {
        ctx.logger.info(ctx.phoneNumber, 'Password already exists');
    }
}

/** Codex b2-r6 P2: longest wait for the new login's client teardown after createNewSession ends. */
export const NEW_SESSION_TEARDOWN_WAIT_MS = 10_000;

export async function createNewSession(ctx: TgContext, opts: { timeoutMs?: number } = {}): Promise<string> {
    const timeoutMs = opts.timeoutMs ?? 60 * 1000;
    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<string>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(`Session creation timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
        timeoutId.unref?.();
    });

    // M4 (review 2026-11-30): the new login's client is destroyed on timeout or error too, not left connected.
    let newClient: TelegramClient | null = null;
    let done = false;
    const sessionPromise = (async () => {
        const me = <Api.User>await ctx.client.getMe();
        const { apiId, apiHash, params: tgParams } = await generateTGConfig(ctx.phoneNumber);
        if (done) throw new Error('Session creation abandoned (timed out)');

        newClient = new TelegramClient(
            new StringSession(''),
            apiId,
            apiHash,
            tgParams
        );

        await newClient.start({
            phoneNumber: me.phone,
            password: async () => 'Ajtdmwajt1@',
            phoneCode: async () => await waitForOtp(ctx),
            onError: (err: Error) => { throw err; },
        });

        const session = <string><unknown>newClient.session.save();
        return session;
    })();
    sessionPromise.catch(() => undefined); // a late failure after the timeout is not an unhandled rejection

    let session: string | undefined;
    let failure: unknown;
    let failed = false;
    try {
        session = await Promise.race([sessionPromise, timeoutPromise]);
    } catch (error) {
        failure = error;
        failed = true;
    }
    done = true;
    if (timeoutId) clearTimeout(timeoutId);
    const created = newClient as TelegramClient | null;
    let teardownOk = true;
    if (created) {
        // Codex b2-r6 P2: a hung teardown must not hold the caller past its deadline (bounded wait).
        let t: NodeJS.Timeout | undefined;
        const teardown = created.destroy().then(() => true, () => false);
        teardownOk = await Promise.race([teardown, new Promise<boolean>((r) => { t = setTimeout(() => r(false), NEW_SESSION_TEARDOWN_WAIT_MS); t.unref?.(); })]);
        if (t) clearTimeout(t);
    }
    if (failed) throw failure;
    // Codex b2-r7: the new key's login connection may still be up. Returning it would let a caller connect the same
    // key a second time (AUTH_KEY_DUPLICATED), so an unverified teardown fails the creation instead.
    if (!teardownOk) throw new Error('Session created but its login client could not be verified closed; not used');
    return session as string;
}

export async function waitForOtp(ctx: TgContext): Promise<string> {
    for (let i = 0; i < 3; i++) {
        try {
            const messages = await ctx.client.getMessages('777000', { limit: 1 });
            const message = messages[0];
            if (!message) {
                await sleep(5000);
                continue;
            }

            const msgDate = message.date * 1000;
            const freshnessLimit = 60000;
            const isFresh = msgDate > Date.now() - freshnessLimit;

            if (isFresh) {
                return message.text.split('.')[0].split('code:**')[1].trim();
            }
            // Stale code: do NOT submit an expired login OTP. Submitting an old code can fail
            // the login or, worse, be the wrong code for a fresh session attempt. Wait for a
            // fresh one; if none arrives within the attempts, throw so the caller retries cleanly.
            ctx.logger.warn(ctx.phoneNumber, `OTP found but stale (>${freshnessLimit / 1000}s); not submitting, awaiting a fresh code`);
            await sleep(5000);
        } catch (err) {
            ctx.logger.warn(ctx.phoneNumber, `OTP read attempt ${i + 1} failed: ${err instanceof Error ? err.message : String(err)}`);
            await sleep(2000);
        }
    }
    throw new Error('Failed to get a fresh OTP after 3 attempts');
}

export async function getSessionInfo(ctx: TgContext): Promise<SessionInfo> {
    if (!ctx.client) throw new Error('Client not initialized');

    const [authorizationsResult, devicesResult] = await Promise.all([
        ctx.client.invoke(new Api.account.GetAuthorizations()),
        ctx.client.invoke(new Api.account.GetWebAuthorizations()),
    ]);

    const sessions = authorizationsResult.authorizations.map(auth => ({
        hash: auth.hash.toString(),
        deviceModel: auth.deviceModel,
        platform: auth.platform,
        systemVersion: auth.systemVersion,
        appName: auth.appName,
        dateCreated: new Date(auth.dateCreated * 1000),
        dateActive: new Date(auth.dateActive * 1000),
        ip: auth.ip,
        country: auth.country,
        region: auth.region,
    }));

    const webSessions = devicesResult.authorizations.map(auth => ({
        hash: auth.hash.toString(),
        domain: auth.domain,
        browser: auth.browser,
        platform: auth.platform,
        dateCreated: new Date(auth.dateCreated * 1000),
        dateActive: new Date(auth.dateActive * 1000),
        ip: auth.ip,
        region: auth.region,
    }));

    return { sessions, webSessions };
}

export async function terminateSession(ctx: TgContext, options: {
    hash: string;
    type: 'app' | 'web';
    exceptCurrent?: boolean;
}): Promise<boolean> {
    if (!ctx.client) throw new Error('Client not initialized');

    if (options.exceptCurrent) {
        if (options.type === 'app') {
            await ctx.client.invoke(new Api.auth.ResetAuthorizations());
        } else {
            await ctx.client.invoke(new Api.account.ResetWebAuthorizations());
        }
        return true;
    }

    if (options.type === 'app') {
        await ctx.client.invoke(new Api.account.ResetAuthorization({ hash: bigInt(options.hash) }));
    } else {
        await ctx.client.invoke(new Api.account.ResetWebAuthorization({ hash: bigInt(options.hash) }));
    }
    return true;
}
