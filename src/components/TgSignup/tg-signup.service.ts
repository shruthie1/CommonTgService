import { Injectable, BadRequestException, InternalServerErrorException, NotFoundException, OnModuleDestroy } from "@nestjs/common";
import { randomBytes } from "crypto";
import { Api } from "telegram/tl";
import { TelegramClient } from "telegram";
import { TelegramClientParams } from "telegram/client/telegramBaseClient";
import { StringSession } from "telegram/sessions";
import { LogLevel } from "telegram/extensions/Logger";
import { computeCheck } from "telegram/Password";
import { UsersService } from "../users/users.service";
import { ConfirmStatusResponse, TgSignupResponse } from "./dto/tg-signup.dto";
import { CreateUserDto } from "../users/dto/create-user.dto";
import { parseError } from "../../utils/parseError";
import { generateTGConfig } from "../Telegram/utils/generateTGConfig";
import { Logger } from "../../utils";
import { redactPasswordHint } from "../../interceptors/Exception-filter";

type PendingConfirmSession = {
    phone: string;
    client: TelegramClient;
    sessionString: string;
    timeoutId: NodeJS.Timeout;
    createdAt: number;
    lastCheckedAt: number;
    lastStatus: 'pending';
    /** True once any GetAuthorizations() probe saw current.unconfirmed === true (Telegram asked the owner to approve). */
    sawUnconfirmed: boolean;
    /** Settle rechecks in flight (tap and window-end can overlap). While > 0, other checks wait instead of probing. */
    settling?: number;
};

/**
 * Result of one GetAuthorizations() probe of the new login.
 * `confirmed` = Telegram lists the authorization as current, not unconfirmed and not awaiting its password.
 * `flagged` = Telegram marked it unconfirmed (owner approval requested). `reason` = RPC error for `revoked`.
 */
type AuthProbe = { status: 'confirmed' | 'pending' | 'revoked'; flagged?: boolean; reason?: string; timedOut?: boolean };

type SignupStage = 'code_sent' | 'awaiting_password';

type ActiveSignupSession = {
    client: TelegramClient;
    phoneCodeHash: string;
    timeoutId: NodeJS.Timeout;
    createdAt: number;
    lastActivityAt: number;
    apiId: number;
    apiHash: string;
    tgParams: TelegramClientParams;
    sessionSnapshot: string;
    stage: SignupStage;
    codeType?: SignupCodeType;
    codeLength?: number;
    nextType?: string;
    /** Epoch ms before which Telegram will refuse a resend (from SentCode.timeout). */
    resendAvailableAt?: number;
    passwordHint?: string;
};

export type SignupCodeType =
    | 'app' | 'sms' | 'call' | 'flash_call' | 'missed_call' | 'email'
    | 'sms_word' | 'sms_phrase' | 'fragment_sms' | 'firebase_sms' | 'unknown';

export type SendCodeResult = Pick<TgSignupResponse,
    'phoneCodeHash' | 'isCodeViaApp' | 'codeLength' | 'nextType' | 'resendAfter' | 'message'> & {
    codeType?: SignupCodeType;
};

/** Fields GramJS RPC errors (and FloodWaitError) carry; everything else is read defensively. */
type RpcErrorLike = {
    errorMessage?: unknown;
    seconds?: unknown;
    message?: unknown;
    stack?: unknown;
};

type RejectEntry = { until: number; message: string };

const CODE_TYPE_BY_CLASS: Record<string, SignupCodeType> = {
    SentCodeTypeApp: 'app',
    SentCodeTypeSms: 'sms',
    SentCodeTypeCall: 'call',
    SentCodeTypeFlashCall: 'flash_call',
    SentCodeTypeMissedCall: 'missed_call',
    SentCodeTypeEmailCode: 'email',
    SentCodeTypeSmsWord: 'sms_word',
    SentCodeTypeSmsPhrase: 'sms_phrase',
    SentCodeTypeFragmentSms: 'fragment_sms',
    SentCodeTypeFirebaseSms: 'firebase_sms',
};

const DELIVERY_MESSAGE: Record<SignupCodeType, string> = {
    app: 'Code sent to your Telegram App',
    sms: 'Code sent via SMS',
    call: 'You will receive a phone call with the code',
    flash_call: 'You will receive a call. Enter the last digits of the calling number',
    missed_call: 'You will receive a missed call. Enter the last digits of the calling number',
    email: 'Code sent to your login email',
    sms_word: 'Code word sent via SMS',
    sms_phrase: 'Code phrase sent via SMS',
    fragment_sms: 'Code sent to your Fragment number',
    firebase_sms: 'Code sent via SMS',
    unknown: 'Code sent to your Telegram App',
};

// Production DC addresses (plain TCP, port 80 = GramJS default for node without WSS).
const TELEGRAM_DCS: Record<number, string> = {
    1: '149.154.175.53',
    2: '149.154.167.51',
    3: '149.154.175.100',
    4: '149.154.167.91',
    5: '91.108.56.130',
};

/** Strip a GramJS class name ("auth.SentCodeTypeApp") or a plain constructor name to its bare type. */
function bareTypeName(value: unknown): string {
    if (!value || typeof value !== 'object') return '';
    const className = (value as { className?: unknown }).className;
    const name = typeof className === 'string' && className ? className : value.constructor?.name || '';
    return name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
}

export function maskPhone(phone: string): string {
    return phone && phone.length > 4 ? `${'*'.repeat(phone.length - 4)}${phone.slice(-4)}` : phone;
}

/** Telegram RPC error text: FloodWaitError carries "FLOOD" + .seconds; plain errors carry the full code. */
function asRpc(error: unknown): RpcErrorLike {
    return error && typeof error === 'object' ? error as RpcErrorLike : {};
}

function rpcError(error: unknown): string {
    const value = asRpc(error).errorMessage;
    return typeof value === 'string' ? value : '';
}

/** Best human-readable text for logs: RPC code first, then Error.message, then the value itself. */
function errorText(error: unknown): string {
    const message = asRpc(error).message;
    return rpcError(error) || (typeof message === 'string' && message) || String(error);
}

function errorStack(error: unknown): string | undefined {
    const stack = asRpc(error).stack;
    return typeof stack === 'string' ? stack : undefined;
}

function floodSeconds(error: unknown): number | undefined {
    const seconds = asRpc(error).seconds;
    if (typeof seconds === 'number' && seconds > 0) return seconds;
    const message = asRpc(error).message;
    const pattern = /FLOOD_(?:PREMIUM_)?WAIT_(\d+)/;
    const match = pattern.exec(rpcError(error)) || pattern.exec(typeof message === 'string' ? message : '');
    return match ? Number(match[1]) : undefined;
}

function isFlood(error: unknown): boolean {
    const msg = rpcError(error);
    return msg === 'FLOOD' || msg.includes('FLOOD_WAIT') || msg.includes('FLOOD_PREMIUM_WAIT') || floodSeconds(error) !== undefined;
}

/** Telegram's password-lockout RPC code (auth.sendCode / auth.checkPassword). Copy shared by both paths. */
const PASSWORD_FLOOD = 'PHONE_PASSWORD_FLOOD';
const PASSWORD_FLOOD_MESSAGE = 'Too many password tries. Please wait a while and try again.';
const REVOKED_MESSAGE = 'Telegram ended this login. Please try again.';

function formatWait(seconds: number | undefined): string {
    if (!seconds || seconds <= 300) return 'Please wait a few minutes before trying again';
    if (seconds < 3600) return `Too many attempts. Please try again in ${Math.ceil(seconds / 60)} minutes`;
    const hours = Math.ceil(seconds / 3600);
    return `Too many attempts. Please try again in ${hours} hour${hours === 1 ? '' : 's'}`;
}

@Injectable()
export class TgSignupService implements OnModuleDestroy {
    private readonly logger = new Logger(TgSignupService.name);
    private static readonly LOGIN_TIMEOUT = 300000; // 5 minutes
    private static readonly CONFIRM_TIMEOUT = 180000; // 3 minutes for "Yes, it's me" confirmation
    private static readonly CONFIRM_CHECK_MIN_INTERVAL_MS = 2000;
    /**
     * Settle recheck before writing `confirmed` (owner 2026-12-23). On the "I Confirmed It" tap the HTTP call waits
     * this long (client axios timeout is 25 s). Catches a login that is reset right after the tap.
     */
    private static readonly CONFIRM_SETTLE_MS = 5000;
    /**
     * Settle recheck on the window-end probe (no user waits). The client must be released before users.service
     * create() starts background scoring on the same session at +210 s (second client = AUTH_KEY_DUPLICATED risk).
     */
    private static readonly CONFIRM_TIMEOUT_SETTLE_MS = 12000;
    /** Hard cap on one GetAuthorizations probe. A probe that does not answer in time counts as pending, never confirmed. */
    private static readonly CONFIRM_PROBE_TIMEOUT_MS = 4000;
    /** Hard cap on the window-end Mongo write. The write keeps running; the client is released anyway. */
    private static readonly CONFIRM_WRITE_TIMEOUT_MS = 3000;
    /**
     * Window-end release deadline, from the confirm session start (entry.createdAt, set microseconds after the
     * users.service 210 s scoring timer). Worst case: 180 s timer + 4 s probe + 12 s settle + 4 s probe + 3 s write
     * = 203 s, cut to 202 s by this deadline: the settle runs only if probe 1 ends by 183 s. Leaves 8 s for destroy.
     */
    private static readonly CONFIRM_RELEASE_BY_MS = 202000;
    private static readonly SESSION_CLEANUP_INTERVAL = 300000; // 5 minutes instead of 2
    private static readonly PHONE_PREFIX = "+"; // Prefix for phone numbers
    /** GramJS sleeps inside invoke() on FLOOD_WAIT <= this. Signup must fail fast, not hang the HTTP call. */
    private static readonly FLOOD_SLEEP_THRESHOLD = 3;
    private static readonly REJECT_CACHE_MAX = 5000;
    private static readonly BANNED_CACHE_MS = 6 * 60 * 60 * 1000;
    private static readonly INVALID_CACHE_MS = 60 * 60 * 1000;
    private readonly cleanupInterval: NodeJS.Timeout;
    private sessionConfirmedHandler?: (sessionString: string) => Promise<unknown> | unknown;

    // Map to store active client sessions
    private static readonly activeClients = new Map<string, ActiveSignupSession>();
    /** Post-verify clients kept briefly alive while waiting for Telegram "Yes, it's me" confirmation. */
    private static readonly confirmSessions = new Map<string, PendingConfirmSession>();
    /** Serialises send/verify per phone so a double-tap cannot leak or clobber a session. */
    private static readonly phoneLocks = new Map<string, Promise<unknown>>();
    /** Collapses concurrent send-code calls for the same phone into one Telegram request. */
    private static readonly inflightSends = new Map<string, Promise<SendCodeResult>>();
    /** Short-circuits numbers Telegram already rejected (flood/banned/invalid) without a new connection. */
    private static readonly rejectCache = new Map<string, RejectEntry>();
    /** Learned home DC per dialling prefix, so fresh connects skip the PHONE_MIGRATE round trip. */
    private static readonly homeDcByPrefix = new Map<string, number>();

    constructor(private readonly usersService: UsersService) {
        this.cleanupInterval = setInterval(() => this.cleanupStaleSessions(), TgSignupService.SESSION_CLEANUP_INTERVAL);
        this.cleanupInterval.unref();
    }

    setOnSessionConfirmed(handler: (sessionString: string) => Promise<unknown> | unknown): void {
        this.sessionConfirmedHandler = handler;
    }

    private triggerSessionConfirmed(sessionString: string, phone: string): void {
        const handler = this.sessionConfirmedHandler;
        if (!handler) return;
        Promise.resolve()
            .then(() => handler(sessionString))
            .catch((err: unknown) => {
                this.logger.warn(`Post-confirm user update failed for ${maskPhone(phone)}: ${errorText(err)}`);
            });
    }

    async onModuleDestroy() {
        clearInterval(this.cleanupInterval);
        // Cleanup all active sessions
        const phones = Array.from(TgSignupService.activeClients.keys());
        const tokens = Array.from(TgSignupService.confirmSessions.keys());
        await Promise.all([
            ...phones.map(phone => this.disconnectClient(phone)),
            ...tokens.map(token => this.cleanupConfirmSession(token)),
        ]);
    }

    private async cleanupStaleSessions() {
        for (const [phone, session] of TgSignupService.activeClients) {
            try {
                // Only cleanup if session is truly stale (disconnected and timeout exceeded)
                if (Date.now() - session.lastActivityAt > TgSignupService.LOGIN_TIMEOUT &&
                    (!session.client || !session.client.connected)) {
                    await this.disconnectClient(phone);
                }
            } catch (error: unknown) {
                this.logger.warn(`Error cleaning up session for ${maskPhone(phone)}: ${errorText(error)}`);
            }
        }
        const now = Date.now();
        for (const [phone, entry] of TgSignupService.rejectCache) {
            if (entry.until <= now) TgSignupService.rejectCache.delete(phone);
        }
    }

    private validatePhoneNumber(phone: string): string {
        // Accept "+91 99999-00001", "(91) 9999900001" and "0091..." (international dialling prefix).
        phone = String(phone || '').trim().replace(/[\s().-]/g, '').replace(/^\+/, '').replace(/^00/, '');

        // Validate phone number format
        if (!/^\d{8,15}$/.test(phone)) {
            throw new BadRequestException('Please enter a valid phone number');
        }

        return phone;
    }

    /** Shape check that needs no session: digits, or words for SmsWord/SmsPhrase codes. */
    private normalizeVerificationCode(code: string): string {
        const raw = String(code ?? '').trim();
        const digits = raw.replace(/[\s-]/g, '');
        if (/^\d{4,8}$/.test(digits)) {
            return digits;
        }
        if (/^[\p{L}]+(?:[\s-][\p{L}]+){0,7}$/u.test(raw) && raw.length <= 64) {
            return raw.replace(/\s+/g, ' ');
        }
        throw new BadRequestException('Code must be exactly 5 digits');
    }

    /** Type-aware check once we know what Telegram sent. */
    private validateCodeForSession(code: string, session: ActiveSignupSession): void {
        const isWordCode = session.codeType === 'sms_word' || session.codeType === 'sms_phrase';
        if (isWordCode) return;
        if (!/^\d+$/.test(code)) {
            throw new BadRequestException(`Code must be exactly ${session.codeLength || 5} digits`);
        }
        if (session.codeLength && code.length !== session.codeLength) {
            throw new BadRequestException(`Code must be exactly ${session.codeLength} digits`);
        }
    }

    private refreshSessionTimeout(phone: string, session: ActiveSignupSession): void {
        clearTimeout(session.timeoutId);
        session.timeoutId = this.scheduleExpiry(phone, session);
        session.lastActivityAt = Date.now();
    }

    /** The timer only tears down the session it was created for, never a newer one for the same phone. */
    private scheduleExpiry(phone: string, session: ActiveSignupSession): NodeJS.Timeout {
        const timeoutId = setTimeout(() => {
            if (TgSignupService.activeClients.get(phone) === session) {
                void this.disconnectClient(phone);
            }
        }, TgSignupService.LOGIN_TIMEOUT);
        timeoutId.unref?.();
        return timeoutId;
    }

    private captureSessionSnapshot(session: ActiveSignupSession): void {
        try {
            session.sessionSnapshot = (session.client?.session?.save?.() as unknown as string) || session.sessionSnapshot || '';
        } catch {
            // Best-effort only.
        }
    }

    private async buildTelegramClient(sessionSnapshot: string, apiId: number, apiHash: string, tgParams: TelegramClientParams, phone?: string): Promise<TelegramClient> {
        const stringSession = new StringSession(sessionSnapshot || '');
        // Learned DCs are production IPv4/TCP addresses; only apply them to clients using that transport.
        if (!sessionSnapshot && phone && this.dcRoutingApplies(tgParams)) {
            this.applyLearnedHomeDc(stringSession, phone);
        }
        const client = new TelegramClient(stringSession, apiId, apiHash, {
            ...(tgParams || {}),
            floodSleepThreshold: TgSignupService.FLOOD_SLEEP_THRESHOLD,
        });
        await client.setLogLevel(LogLevel.ERROR);
        return client;
    }

    private dcRoutingApplies(tgParams: TelegramClientParams | undefined): boolean {
        return !tgParams?.testServers && !tgParams?.useIPV6 && !tgParams?.useWSS;
    }

    private dcRoutingEnabled(): boolean {
        return process.env.TG_SIGNUP_DC_ROUTING !== 'false';
    }

    /** Country prefixes are 1-3 digits; 3 digits is specific enough to separate e.g. +91 from +92x. */
    private dcPrefix(phone: string): string {
        return phone.slice(0, 3);
    }

    private applyLearnedHomeDc(stringSession: StringSession, phone: string): void {
        if (!this.dcRoutingEnabled() || typeof stringSession?.setDC !== 'function') return;
        const dcId = TgSignupService.homeDcByPrefix.get(this.dcPrefix(phone));
        const ip = dcId ? TELEGRAM_DCS[dcId] : undefined;
        if (dcId && ip) {
            stringSession.setDC(dcId, ip, 80);
        }
    }

    private learnHomeDc(phone: string, client: TelegramClient): void {
        const dcId = Number(client?.session?.dcId);
        if (!this.dcRoutingEnabled() || !TELEGRAM_DCS[dcId]) return;
        TgSignupService.homeDcByPrefix.set(this.dcPrefix(phone), dcId);
    }

    private async ensureConnectedClient(phone: string, session: ActiveSignupSession): Promise<TelegramClient> {
        if (session.client?.connected) {
            return session.client;
        }

        try {
            await session.client?.connect();
            this.captureSessionSnapshot(session);
            session.lastActivityAt = Date.now();
            return session.client;
        } catch (error: unknown) {
            this.logger.warn(`Connection lost for ${maskPhone(phone)}, rebuilding signup client`);
        }

        this.captureSessionSnapshot(session);
        try {
            await session.client?.destroy();
        } catch {
            // Best-effort cleanup only.
        }

        const rebuiltClient = await this.buildTelegramClient(
            session.sessionSnapshot,
            session.apiId,
            session.apiHash,
            session.tgParams,
        );
        await rebuiltClient.connect();
        session.client = rebuiltClient;
        this.captureSessionSnapshot(session);
        session.lastActivityAt = Date.now();
        return rebuiltClient;
    }

    private codeTypeOf(type: Api.auth.TypeSentCodeType | undefined): SignupCodeType {
        if (!type) return 'unknown';
        if (type instanceof Api.auth.SentCodeTypeApp) return 'app';
        return CODE_TYPE_BY_CLASS[bareTypeName(type)] || 'unknown';
    }

    private mapSentCodeResult(sendResult: Api.auth.SentCode): SendCodeResult {
        if (sendResult instanceof Api.auth.SentCodeSuccess) {
            this.logger.error('Unexpected immediate login during send/resend code');
            throw new BadRequestException('Unexpected immediate login');
        }
        if (bareTypeName(sendResult) === 'SentCodePaymentRequired') {
            throw new BadRequestException('Telegram requires this number to be verified in the official Telegram app first');
        }
        const typeName = bareTypeName(sendResult?.type);
        if (typeName === 'SentCodeTypeSetUpEmailRequired') {
            throw new BadRequestException('Telegram requires a login email for this number. Set it up in the Telegram app and try again');
        }
        if (!sendResult?.phoneCodeHash) {
            throw new Error('SentCode without phoneCodeHash');
        }

        const codeType = this.codeTypeOf(sendResult.type);
        const sentType = sendResult.type;
        const length = sentType && 'length' in sentType ? Number(sentType.length) : NaN;
        const nextTypeName = bareTypeName(sendResult.nextType);
        const resendAfter = Number(sendResult.timeout) > 0 ? Number(sendResult.timeout) : undefined;

        return {
            phoneCodeHash: sendResult.phoneCodeHash,
            isCodeViaApp: sendResult.type instanceof Api.auth.SentCodeTypeApp,
            codeType,
            codeLength: Number.isInteger(length) && length > 0 ? length : undefined,
            nextType: nextTypeName ? nextTypeName.replace(/^CodeType/, '').toLowerCase() : undefined,
            resendAfter,
            message: DELIVERY_MESSAGE[codeType],
        };
    }

    private applySentCode(session: ActiveSignupSession, mapped: SendCodeResult): void {
        session.phoneCodeHash = mapped.phoneCodeHash!;
        session.codeType = mapped.codeType;
        session.codeLength = mapped.codeLength;
        session.nextType = mapped.nextType;
        session.resendAvailableAt = mapped.resendAfter ? Date.now() + mapped.resendAfter * 1000 : undefined;
        session.stage = 'code_sent';
        session.passwordHint = undefined;
    }

    private async disconnectClient(phone: string): Promise<void> {
        const session = TgSignupService.activeClients.get(phone);
        if (session) {
            try {
                clearTimeout(session.timeoutId);
                await session.client.destroy();
                this.logger.log(`Client disconnected for ${maskPhone(phone)}`);
            } catch (error: unknown) {
                this.logger.warn(`Error disconnecting client for ${maskPhone(phone)}: ${errorText(error)}`);
            } finally {
                TgSignupService.activeClients.delete(phone);
            }
        }
    }

    private async withPhoneLock<T>(phone: string, task: () => Promise<T>): Promise<T> {
        const previous = TgSignupService.phoneLocks.get(phone) || Promise.resolve();
        const run = previous.catch(() => undefined).then(task);
        const tail = run.catch(() => undefined);
        TgSignupService.phoneLocks.set(phone, tail);
        try {
            return await run;
        } finally {
            if (TgSignupService.phoneLocks.get(phone) === tail) {
                TgSignupService.phoneLocks.delete(phone);
            }
        }
    }

    private rememberRejection(phone: string, message: string, ttlMs: number): void {
        if (ttlMs <= 0) return;
        if (TgSignupService.rejectCache.size >= TgSignupService.REJECT_CACHE_MAX) {
            const oldest = TgSignupService.rejectCache.keys().next().value;
            if (oldest !== undefined) TgSignupService.rejectCache.delete(oldest);
        }
        TgSignupService.rejectCache.set(phone, { until: Date.now() + ttlMs, message });
    }

    private cachedRejection(phone: string): RejectEntry | undefined {
        const entry = TgSignupService.rejectCache.get(phone);
        if (!entry) return undefined;
        if (entry.until <= Date.now()) {
            TgSignupService.rejectCache.delete(phone);
            return undefined;
        }
        return entry;
    }

    /** Errors that mean "stop now" rather than "try a fresh connection". */
    private isTerminalSendError(error: unknown): boolean {
        const msg = rpcError(error);
        return error instanceof BadRequestException || isFlood(error) ||
            msg.includes('PHONE_NUMBER_BANNED') || msg.includes('PHONE_NUMBER_INVALID') ||
            msg.includes('PHONE_NUMBER_FLOOD') || msg.includes(PASSWORD_FLOOD);
    }

    private mapSendError(phone: string, error: unknown): BadRequestException {
        if (error instanceof BadRequestException) {
            return error;
        }
        const msg = rpcError(error);
        if (msg.includes('PHONE_NUMBER_BANNED')) {
            const message = 'This phone number has been banned from Telegram';
            this.rememberRejection(phone, message, TgSignupService.BANNED_CACHE_MS);
            return new BadRequestException(message);
        }
        if (msg.includes('PHONE_NUMBER_INVALID')) {
            const message = 'Please enter a valid phone number';
            this.rememberRejection(phone, message, TgSignupService.INVALID_CACHE_MS);
            return new BadRequestException(message);
        }
        if (msg.includes('PHONE_NUMBER_FLOOD')) {
            const message = 'Too many code requests for this number. Please try again in a few hours';
            this.rememberRejection(phone, message, 60 * 60 * 1000);
            return new BadRequestException(message);
        }
        if (msg.includes(PASSWORD_FLOOD)) {
            // Telegram gives no wait time for the password lockout; cache like PHONE_NUMBER_FLOOD.
            this.rememberRejection(phone, PASSWORD_FLOOD_MESSAGE, 60 * 60 * 1000);
            return new BadRequestException(PASSWORD_FLOOD_MESSAGE);
        }
        if (isFlood(error)) {
            const seconds = floodSeconds(error);
            const message = formatWait(seconds);
            this.rememberRejection(phone, message, (seconds || 0) * 1000);
            return new BadRequestException(message);
        }
        if (msg.includes('SEND_CODE_UNAVAILABLE')) {
            return new BadRequestException('No more ways to resend the code. Please wait for it or try again later');
        }
        if (msg.includes('PHONE_NUMBER_OCCUPIED') || msg.includes('API_ID_INVALID') || msg.includes('API_ID_PUBLISHED_FLOOD')) {
            this.logger.error(`Signup app credentials rejected by Telegram: ${msg}`);
        }
        return new BadRequestException('Unable to send OTP. Please try again');
    }

    async sendCode(phone: string): Promise<SendCodeResult> {
        let normalized: string;
        try {
            normalized = this.validatePhoneNumber(phone);
        } catch (error: unknown) {
            this.logger.warn(`Rejected send-code for malformed phone`);
            throw error;
        }

        const inflight = TgSignupService.inflightSends.get(normalized);
        if (inflight) {
            this.logger.debug(`Joining in-flight send-code for ${maskPhone(normalized)}`);
            return inflight;
        }

        const pending = this.withPhoneLock(normalized, () => this.sendCodeLocked(normalized));
        TgSignupService.inflightSends.set(normalized, pending);
        try {
            return await pending;
        } finally {
            if (TgSignupService.inflightSends.get(normalized) === pending) {
                TgSignupService.inflightSends.delete(normalized);
            }
        }
    }

    private async sendCodeLocked(phone: string): Promise<SendCodeResult> {
        const startedAt = Date.now();
        const timings: Record<string, number> = {};
        const mark = (step: string, from: number) => { timings[step] = Date.now() - from; };
        let path = 'fresh';
        // A flood on resend does not invalidate the code already delivered; keep that session usable.
        let keepExistingSession = false;

        try {
            const rejected = this.cachedRejection(phone);
            if (rejected) {
                path = 'cached_reject';
                throw new BadRequestException(rejected.message);
            }

            const existingSession = TgSignupService.activeClients.get(phone);
            if (existingSession && existingSession.stage === 'code_sent') {
                // Telegram told us when a resend becomes possible; until then the code already sent is still the one to use.
                if (existingSession.resendAvailableAt && existingSession.resendAvailableAt > Date.now()) {
                    path = 'cooldown';
                    this.refreshSessionTimeout(phone, existingSession);
                    return {
                        phoneCodeHash: existingSession.phoneCodeHash,
                        isCodeViaApp: existingSession.codeType === 'app',
                        codeType: existingSession.codeType,
                        codeLength: existingSession.codeLength,
                        nextType: existingSession.nextType,
                        resendAfter: Math.ceil((existingSession.resendAvailableAt - Date.now()) / 1000),
                        message: `Code already sent. ${DELIVERY_MESSAGE[existingSession.codeType || 'unknown']}`,
                    };
                }

                this.refreshSessionTimeout(phone, existingSession);
                try {
                    const t = Date.now();
                    const client = await this.ensureConnectedClient(phone, existingSession);
                    mark('connect', t);
                    const t2 = Date.now();
                    let sentCode: Api.auth.SentCode;
                    if (existingSession.nextType || existingSession.codeType === undefined || existingSession.codeType === 'unknown') {
                        path = 'resend';
                        sentCode = await client.invoke(
                            new Api.auth.ResendCode({
                                phoneNumber: phone,
                                phoneCodeHash: existingSession.phoneCodeHash,
                            })
                        ) as Api.auth.SentCode;
                    } else {
                        // No alternative delivery channel: ResendCode would fail with SEND_CODE_UNAVAILABLE,
                        // so re-request on the already-connected client instead of rebuilding config + connection.
                        path = 'resend_same_client';
                        sentCode = await this.invokeSendCode(client, phone, existingSession.apiId, existingSession.apiHash);
                    }
                    mark('sendCode', t2);

                    const mapped = this.mapSentCodeResult(sentCode);
                    this.applySentCode(existingSession, mapped);
                    this.captureSessionSnapshot(existingSession);
                    return mapped;
                } catch (error: unknown) {
                    if (this.isTerminalSendError(error)) {
                        keepExistingSession = isFlood(error) || rpcError(error).includes('PHONE_NUMBER_FLOOD');
                        throw error;
                    }
                    this.logger.warn(`Resend failed for ${maskPhone(phone)} (${errorText(error)}); falling back to a fresh sendCode`);
                    path = 'resend_failed_fresh';
                }
            }
            await this.disconnectClient(phone);

            let t = Date.now();
            const { apiId, apiHash, params: tgParams } = await generateTGConfig(phone);
            mark('config', t);

            const client = await this.buildTelegramClient('', apiId, apiHash, tgParams, phone);

            const activeSession: ActiveSignupSession = {
                client,
                phoneCodeHash: '',
                timeoutId: undefined as unknown as NodeJS.Timeout,
                createdAt: Date.now(),
                lastActivityAt: Date.now(),
                apiId,
                apiHash,
                tgParams,
                sessionSnapshot: '',
                stage: 'code_sent',
            };

            let mapped: SendCodeResult;
            try {
                t = Date.now();
                await client.connect();
                mark('connect', t);
                t = Date.now();
                const sentCode = await this.invokeSendCode(client, phone, apiId, apiHash);
                mark('sendCode', t);
                mapped = this.mapSentCodeResult(sentCode);
                mapped = await this.upgradeUnusableDelivery(phone, client, mapped);
            } catch (error: unknown) {
                await client.destroy().catch(() => undefined);
                throw error;
            }

            this.applySentCode(activeSession, mapped);
            activeSession.sessionSnapshot = (client.session.save() as unknown as string) || '';
            activeSession.timeoutId = this.scheduleExpiry(phone, activeSession);
            TgSignupService.activeClients.set(phone, activeSession);
            if (this.dcRoutingApplies(tgParams)) {
                this.learnHomeDc(phone, client);
            }

            return mapped;
        } catch (error: unknown) {
            if (!(error instanceof BadRequestException) || path !== 'cached_reject') {
                this.logger.error(`Failed to send code to ${maskPhone(phone)}: ${errorText(error)}`, errorStack(error));
            }
            if (!keepExistingSession) {
                await this.disconnectClient(phone);
            }
            throw this.mapSendError(phone, error);
        } finally {
            const session = TgSignupService.activeClients.get(phone);
            this.logger.log(
                `[SEND_CODE] ${maskPhone(phone)} path=${path} total=${Date.now() - startedAt}ms ` +
                Object.entries(timings).map(([k, v]) => `${k}=${v}ms`).join(' ') +
                (session ? ` dc=${session.client?.session?.dcId ?? '?'} type=${session.codeType} next=${session.nextType ?? '-'}` : ''),
            );
        }
    }

    private async invokeSendCode(client: TelegramClient, phone: string, apiId: number, apiHash: string): Promise<Api.auth.SentCode> {
        return await client.invoke(
            new Api.auth.SendCode({
                phoneNumber: phone,
                apiId,
                apiHash,
                settings: new Api.CodeSettings({
                    currentNumber: true,
                    allowAppHash: true,
                }),
            })
        ) as Api.auth.SentCode;
    }

    /**
     * Firebase SMS needs a Play Integrity / SafetyNet token we cannot produce, so the user would never
     * get a code. When Telegram offers another channel, switch to it immediately.
     */
    private async upgradeUnusableDelivery(phone: string, client: TelegramClient, mapped: SendCodeResult): Promise<SendCodeResult> {
        if (mapped.codeType !== 'firebase_sms' || !mapped.nextType) {
            return mapped;
        }
        try {
            const resent = await client.invoke(
                new Api.auth.ResendCode({ phoneNumber: phone, phoneCodeHash: mapped.phoneCodeHash! })
            ) as Api.auth.SentCode;
            this.logger.log(`Switched ${maskPhone(phone)} away from firebase_sms delivery`);
            return this.mapSentCodeResult(resent);
        } catch (error: unknown) {
            this.logger.warn(`Could not switch ${maskPhone(phone)} away from firebase_sms: ${errorText(error)}`);
            return mapped;
        }
    }

    async verifyCode(phone: string, code: string, password?: string, signupSource?: string): Promise<TgSignupResponse> {
        phone = this.validatePhoneNumber(phone);
        return this.withPhoneLock(phone, () => this.verifyCodeLocked(phone, code, password, signupSource));
    }

    private async verifyCodeLocked(phone: string, code: string, password?: string, signupSource?: string): Promise<TgSignupResponse> {
        const startedAt = Date.now();
        let outcome = 'error';
        try {
            const session = TgSignupService.activeClients.get(phone);
            const awaitingPassword = session?.stage === 'awaiting_password';
            // On the password step the code was already accepted; the frontend re-posts it but we don't need it.
            if (!awaitingPassword) {
                code = this.normalizeVerificationCode(code);
            }

            if (!session) {
                this.logger.warn(`No active signup session found for ${maskPhone(phone)}`);
                throw new BadRequestException('Session Expired. Please start again');
            }

            this.refreshSessionTimeout(phone, session);
            const client = await this.ensureConnectedClient(phone, session);

            if (awaitingPassword) {
                if (!password) {
                    outcome = 'needs_2fa';
                    return this.twoFactorRequired(session);
                }
                const result = await this.handle2FALogin(phone, client, password, undefined, signupSource);
                outcome = '2fa_ok';
                return result;
            }

            this.validateCodeForSession(code, session);
            const { phoneCodeHash } = session;

            try {
                this.logger.debug(`Attempting to sign in with code for ${maskPhone(phone)}`);
                const signInResult = await client.invoke(
                    new Api.auth.SignIn({
                        phoneNumber: phone,
                        phoneCodeHash,
                        phoneCode: code,
                    })
                ) as Api.auth.TypeAuthorization;

                if (!signInResult) {
                    throw new BadRequestException('Invalid response from Telegram server');
                }

                if (signInResult instanceof Api.auth.AuthorizationSignUpRequired) {
                    this.logger.log(`New user registration required for ${maskPhone(phone)}`);
                    const result = await this.handleNewUserRegistration(phone, client, phoneCodeHash, signInResult.termsOfService, signupSource);
                    outcome = 'signup_ok';
                    return result;
                }

                // Store the session string before processing
                const sessionString = client.session.save() as unknown as string;
                if (!sessionString) {
                    throw new Error('Failed to generate session string');
                }
                session.sessionSnapshot = sessionString;

                const userData = await this.finalizeAuthenticatedSession(phone, client, signInResult.user, sessionString, password, signupSource);
                outcome = 'login_ok';
                return userData;
            } catch (error: unknown) {
                const msg = rpcError(error);
                if (msg === 'SESSION_PASSWORD_NEEDED') {
                    this.logger.warn(`2FA required for ${maskPhone(phone)}`);
                    session.stage = 'awaiting_password';
                    const srp = await this.fetchPasswordParams(phone, client);
                    session.passwordHint = srp?.hint || undefined;
                    if (!password) {
                        outcome = 'needs_2fa';
                        return this.twoFactorRequired(session);
                    }
                    const result = await this.handle2FALogin(phone, client, password, srp, signupSource);
                    outcome = '2fa_ok';
                    return result;
                }
                if (msg.includes('PHONE_NUMBER_UNOCCUPIED')) {
                    const result = await this.handleNewUserRegistration(phone, client, phoneCodeHash, undefined, signupSource);
                    outcome = 'signup_ok';
                    return result;
                }
                if (msg.includes('PHONE_CODE_INVALID')) {
                    outcome = 'invalid_code';
                    // Only the 'app' code lives in the Telegram app; SMS/call/Fragment/email codes do not.
                    const hint = session.codeType === 'app'
                        ? 'Wrong code. Please enter the latest code from your Telegram app.'
                        : 'Wrong code. Please enter the latest code we sent you.';
                    throw new BadRequestException(hint);
                }
                if (msg.includes('PHONE_CODE_EXPIRED') || msg.includes('PHONE_CODE_EMPTY') ||
                    msg.includes('PHONE_CODE_HASH_EMPTY') || msg.includes('AUTH_RESTART')) {
                    outcome = 'expired';
                    await this.disconnectClient(phone);
                    // "Session expired" is what the payment frontend matches to return to the phone step.
                    throw new BadRequestException('OTP expired. Session expired, please request a new code');
                }
                if (msg.includes('PHONE_NUMBER_BANNED')) {
                    await this.disconnectClient(phone);
                    throw new BadRequestException('This phone number has been banned from Telegram');
                }
                if (isFlood(error)) {
                    throw new BadRequestException(formatWait(floodSeconds(error)));
                }

                this.logger.warn(`Verification attempt failed for ${maskPhone(phone)}: ${errorText(error)}`);
                throw new BadRequestException('Verification failed. Please try again.');
            }
        } catch (error: unknown) {
            this.logger.error(`Verification error for ${maskPhone(phone)}: ${redactPasswordHint(errorText(error))}`);

            const message = errorText(error);
            if (message.includes('No active signup session') ||
                message.includes('Connection failed')) {
                await this.disconnectClient(phone);
            }

            throw error instanceof BadRequestException ? error :
                new BadRequestException(
                    (typeof asRpc(error).message === 'string' && asRpc(error).message as string) || 'Verification failed, please try again');
        } finally {
            this.logger.log(`[VERIFY] ${maskPhone(phone)} outcome=${outcome} total=${Date.now() - startedAt}ms`);
        }
    }

    private twoFactorRequired(session: ActiveSignupSession): TgSignupResponse {
        return {
            status: 400,
            message: 'Two-factor authentication required',
            requires2FA: true,
            passwordHint: session.passwordHint,
        };
    }

    private async fetchPasswordParams(phone: string, client: TelegramClient): Promise<Api.account.Password | undefined> {
        try {
            return await client.invoke(new Api.account.GetPassword()) as Api.account.Password;
        } catch (error: unknown) {
            this.logger.warn(`GetPassword failed for ${maskPhone(phone)}: ${errorText(error)}`);
            return undefined;
        }
    }

    private async handle2FALogin(
        phone: string,
        client: TelegramClient,
        password: string,
        prefetchedSrp?: Api.account.Password,
        signupSource?: string,
    ): Promise<TgSignupResponse> {
        // The password-check phase (GetPassword + computeCheck + CheckPassword) is the only part
        // that indicates a wrong 2FA password. Anything after a successful CheckPassword (session
        // capture, persistence) is a downstream failure and must surface its real error rather than
        // being mislabelled as an incorrect password.
        let signInResult: Api.auth.Authorization;
        try {
            let srp = prefetchedSrp;
            for (let attempt = 0; ; attempt++) {
                if (!srp) {
                    this.logger.debug(`Fetching password SRP parameters for ${maskPhone(phone)}`);
                    srp = await client.invoke(new Api.account.GetPassword()) as Api.account.Password;
                }
                try {
                    this.logger.debug(`Computing password check for ${maskPhone(phone)}`);
                    const passwordCheck = await computeCheck(srp, password);

                    this.logger.debug(`Invoking CheckPassword API for ${maskPhone(phone)}`);
                    signInResult = await client.invoke(
                        new Api.auth.CheckPassword({
                            password: passwordCheck,
                        })
                    ) as Api.auth.Authorization;
                    break;
                } catch (error: unknown) {
                    // SRP params are single-use; a stale srp_id needs fresh params, not a different password.
                    if (attempt === 0 && rpcError(error).includes('SRP_ID_INVALID')) {
                        srp = undefined;
                        continue;
                    }
                    throw error;
                }
            }

            if (!signInResult || !signInResult.user) {
                throw new BadRequestException('Invalid response from Telegram server');
            }
        } catch (error: unknown) {
            const msg = rpcError(error);
            this.logger.error(`2FA password check failed for ${maskPhone(phone)}: ${errorText(error)}`, errorStack(error));
            if (msg.includes(PASSWORD_FLOOD) || isFlood(error)) {
                throw new BadRequestException(msg.includes(PASSWORD_FLOOD)
                    ? PASSWORD_FLOOD_MESSAGE
                    : formatWait(floodSeconds(error)));
            }
            if (msg.includes('PASSWORD_HASH_INVALID')) {
                const session = TgSignupService.activeClients.get(phone);
                const hint = session?.passwordHint ? ` (hint: ${session.passwordHint})` : '';
                throw new BadRequestException(`Incorrect 2FA password${hint}`);
            }
            if (password) {
                throw new BadRequestException('Incorrect 2FA password');
            }
            throw new BadRequestException('2FA password required');
        }

        // Password was accepted by Telegram. From here on, errors are downstream failures
        // (session capture / persistence) and propagate with their real cause.
        this.logger.log(`2FA login successful for ${maskPhone(phone)}`);
        const sessionString = client.session.save() as unknown as string;
        if (!sessionString) {
            throw new Error('Failed to generate session string');
        }

        const userData = await this.finalizeAuthenticatedSession(phone, client, signInResult.user, sessionString, password, signupSource);
        return userData;
    }

    private async handleNewUserRegistration(
        phone: string,
        client: TelegramClient,
        phoneCodeHash: string,
        termsOfService?: Api.help.TypeTermsOfService,
        signupSource?: string,
    ): Promise<TgSignupResponse> {
        try {
            let signUpResult: Api.auth.Authorization;
            try {
                signUpResult = await this.invokeSignUp(client, phone, phoneCodeHash, `User${Math.random().toString(36).substring(2, 8)}`);
            } catch (error: unknown) {
                if (!rpcError(error).includes('FIRSTNAME_INVALID')) throw error;
                signUpResult = await this.invokeSignUp(client, phone, phoneCodeHash, 'User');
            }

            if (!signUpResult || !signUpResult.user) {
                throw new BadRequestException('Invalid response from Telegram server');
            }

            await this.acceptTermsOfService(phone, client, termsOfService);

            const sessionString = client.session.save() as unknown as string;
            if (!sessionString) {
                throw new Error('Failed to generate session string');
            }

            return await this.finalizeAuthenticatedSession(phone, client, signUpResult.user, sessionString, undefined, signupSource);
        } catch (error: unknown) {
            const errorDetails = parseError(error, "TGSIGNUP", false);
            this.logger.error(`Failed to register new user: ${errorDetails.message}`);
            throw new BadRequestException(errorDetails.message || 'Failed to register new user');
        }
    }

    private async invokeSignUp(client: TelegramClient, phone: string, phoneCodeHash: string, firstName: string): Promise<Api.auth.Authorization> {
        return await client.invoke(
            new Api.auth.SignUp({
                phoneNumber: phone,
                phoneCodeHash,
                firstName,
                lastName: '', // Keep empty for privacy
            })
        ) as Api.auth.Authorization;
    }

    /** Official clients accept the ToS after sign-up; skipping it is a fingerprint signal. Best-effort. */
    private async acceptTermsOfService(phone: string, client: TelegramClient, termsOfService?: Api.help.TypeTermsOfService): Promise<void> {
        // Guarded: test doubles of Api do not always carry the help namespace.
        const AcceptTermsOfService = Api.help?.AcceptTermsOfService;
        if (!termsOfService?.id || !AcceptTermsOfService) return;
        try {
            await client.invoke(new AcceptTermsOfService({ id: termsOfService.id }));
        } catch (error: unknown) {
            this.logger.warn(`AcceptTermsOfService failed for ${maskPhone(phone)}: ${errorText(error)}`);
        }
    }

    /**
     * Checks Telegram's `account.GetAuthorizations` on an already-connected client.
     * `confirmed` needs positive evidence: the current authorization is listed, not `unconfirmed` and not
     * `passwordPending`. Telegram has no separate "approved" flag: an authorization it never flagged looks the
     * same before and after the owner taps "Yes, it's me", so callers add a settle recheck before writing confirmed.
     */
    private async probeAuthorizationStatus(
        client: TelegramClient,
        timeoutMs: number = TgSignupService.CONFIRM_PROBE_TIMEOUT_MS,
    ): Promise<AuthProbe> {
        const GetAuthorizations = Api.account?.GetAuthorizations;
        if (!GetAuthorizations) {
            return { status: 'pending' };
        }
        if (timeoutMs <= 0) {
            return { status: 'pending', timedOut: true };
        }
        try {
            const res = await this.withTimeout(
                client.invoke(new GetAuthorizations()) as Promise<Api.account.Authorizations>,
                timeoutMs,
            );
            if (res === TgSignupService.TIMED_OUT) {
                this.logger.warn(`GetAuthorizations probe timed out after ${timeoutMs} ms -> pending`);
                return { status: 'pending', timedOut: true };
            }
            const auths = Array.isArray(res?.authorizations) ? res.authorizations : [];
            const current = auths.find((a) => Boolean(a?.current));
            if (!current) {
                return { status: 'pending' };
            }
            if (current.unconfirmed) {
                return { status: 'pending', flagged: true };
            }
            if (current.passwordPending) {
                return { status: 'pending' };
            }
            return { status: 'confirmed' };
        } catch (error: unknown) {
            const msg = `${rpcError(error)} ${errorText(error)}`;
            const reason = ['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'USER_DEACTIVATED'].find((code) => msg.includes(code));
            if (reason) {
                return { status: 'revoked', reason };
            }
            // Transient probe error (e.g. brief socket hiccup): stay pending instead of falsely confirming.
            this.logger.warn(`GetAuthorizations probe failed: ${errorText(error)}`);
            return { status: 'pending' };
        }
    }

    protected settleDelay(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    private static readonly TIMED_OUT = Symbol('timed-out');

    /** Resolves with `p`, or with TIMED_OUT after `ms`. `p` is not cancelled; a late rejection stays handled by race. */
    private async withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TgSignupService.TIMED_OUT> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<typeof TgSignupService.TIMED_OUT>((resolve) => {
            timer = setTimeout(() => resolve(TgSignupService.TIMED_OUT), Math.max(0, ms));
        });
        try {
            return await Promise.race([p, timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    /** Re-probes once after `delayMs`. Other checks on this token wait while it runs. */
    private async settleRecheck(
        entry: PendingConfirmSession,
        delayMs: number,
        probeTimeoutMs: () => number = () => TgSignupService.CONFIRM_PROBE_TIMEOUT_MS,
    ): Promise<AuthProbe> {
        entry.settling = (entry.settling ?? 0) + 1;
        try {
            await this.settleDelay(delayMs);
            // Budget read after the wait, so a late settle timer still cannot push the probe past a deadline.
            return await this.probeAuthorizationStatus(entry.client, probeTimeoutMs());
        } finally {
            entry.settling -= 1;
        }
    }

    private async markSessionConfirmed(entry: PendingConfirmSession): Promise<void> {
        await this.usersService.updateByFilter(
            { session: entry.sessionString },
            {
                sessionConfirmed: true,
                sessionConfirmStatus: 'confirmed',
                sessionConfirmedAt: new Date(),
            } as any,
        );
    }

    private async markSessionRevoked(entry: PendingConfirmSession, reason?: string): Promise<void> {
        await this.usersService.updateByFilter(
            { session: entry.sessionString },
            { sessionConfirmed: false, sessionConfirmStatus: 'revoked' } as any,
        );
        // First expiry only, like users.service expireAccount/expireSessionRow (`expired: { $ne: true }`). The doc
        // exists (the write above matched), so NotFound here means it was already expired: keep its first-expiry fields.
        try {
            await this.usersService.updateByFilter(
                { session: entry.sessionString, expired: { $ne: true } } as any,
                {
                    expired: true,
                    expiredAt: new Date(),
                    expiredReason: reason || 'unknown',
                    expiredCategory: reason === 'USER_DEACTIVATED' ? 'banned_or_deleted' : 'revoked',
                } as any,
            );
        } catch (error: unknown) {
            if (!(error instanceof NotFoundException)) throw error;
        }
    }

    private async cleanupConfirmSession(confirmToken: string): Promise<boolean> {
        const entry = TgSignupService.confirmSessions.get(confirmToken);
        if (!entry) return false;
        TgSignupService.confirmSessions.delete(confirmToken);
        clearTimeout(entry.timeoutId);
        try {
            const clientAny = entry.client as unknown as {
                connected?: boolean;
                destroy?: () => Promise<void>;
                disconnect?: () => Promise<void>;
            };
            if (typeof clientAny?.destroy === 'function') {
                await clientAny.destroy();
            } else if (clientAny?.connected && typeof clientAny?.disconnect === 'function') {
                await clientAny.disconnect();
            }
        } catch (error: unknown) {
            this.logger.warn(`Error disconnecting confirm client for ${maskPhone(entry.phone)}: ${errorText(error)}`);
        }
        return true;
    }

    /**
     * When the 3-minute confirmation window closes without the user returning to the browser tab,
     * run one final live GetAuthorizations() probe so sessions that were accepted (or declined)
     * in Telegram are accurately recorded in Mongo instead of staying stuck as 'pending'.
     * Every step is time-bounded against CONFIRM_RELEASE_BY_MS so the client is released before the 210 s
     * background scoring connect. The write stays before the release: once the token is gone, polls answer
     * from Mongo, so writing first keeps a poll from reading a stale state.
     */
    private async finalizeExpiredConfirmSession(confirmToken: string): Promise<void> {
        const entry = TgSignupService.confirmSessions.get(confirmToken);
        if (!entry) return;
        const releaseBy = entry.createdAt + TgSignupService.CONFIRM_RELEASE_BY_MS;
        const writeMs = TgSignupService.CONFIRM_WRITE_TIMEOUT_MS;
        const probeMs = TgSignupService.CONFIRM_PROBE_TIMEOUT_MS;
        const settleMs = TgSignupService.CONFIRM_TIMEOUT_SETTLE_MS;
        /** Probe budget: the cap, cut so the probe and the bounded write still end by releaseBy. */
        const probeBudget = () => Math.min(probeMs, releaseBy - Date.now() - writeMs);
        let confirmed = false;
        try {
            let probe = await this.probeAuthorizationStatus(entry.client, probeBudget());
            if (probe.status === 'confirmed') {
                if (Date.now() + settleMs + probeMs + writeMs <= releaseBy) {
                    probe = await this.settleRecheck(entry, settleMs, probeBudget);
                } else {
                    // Probe 1 came back too late for a full settle: no surviving recheck, so do not confirm.
                    this.logger.warn(`Confirm timeout final probe: no time to settle -> left pending for ${maskPhone(entry.phone)}`);
                    probe = { status: 'pending', timedOut: true };
                }
            }
            const remaining = () => Math.min(writeMs, releaseBy - Date.now());
            if (probe.status === 'confirmed') {
                confirmed = true;
                const write = this.markSessionConfirmed(entry)
                    .catch((err) => this.logger.warn(`Failed to finalize confirmed status on timeout for ${maskPhone(entry.phone)}: ${errorText(err)}`));
                if (await this.withTimeout(write, remaining()) === TgSignupService.TIMED_OUT) {
                    this.logger.warn(`Confirm timeout confirmed write still running at release for ${maskPhone(entry.phone)}`);
                }
                this.logger.log(`Confirm timeout final probe: session alive after settle -> marked confirmed for ${maskPhone(entry.phone)}`);
            } else if (probe.status === 'revoked') {
                const write = this.markSessionRevoked(entry, probe.reason)
                    .catch((err) => this.logger.warn(`Failed to finalize revoked status on timeout for ${maskPhone(entry.phone)}: ${errorText(err)}`));
                if (await this.withTimeout(write, remaining()) === TgSignupService.TIMED_OUT) {
                    this.logger.warn(`Confirm timeout revoked write still running at release for ${maskPhone(entry.phone)}`);
                }
                this.logger.warn(`Confirm timeout final probe: session revoked (${probe.reason}) -> marked expired for ${maskPhone(entry.phone)}`);
            }
        } catch (err: unknown) {
            this.logger.warn(`Confirm timeout final probe failed for ${maskPhone(entry.phone)}: ${errorText(err)}`);
        } finally {
            const cleaned = await this.cleanupConfirmSession(confirmToken);
            if (confirmed && cleaned) {
                this.triggerSessionConfirmed(entry.sessionString, entry.phone);
            }
        }
    }

    /**
     * Persists the authenticated user and either disconnects immediately (when Telegram did not
     * flag the session as `unconfirmed`) or holds the connected client under a one-time token
     * so the frontend can poll until the user taps "Yes, it's me" in Telegram.
     */
    private async finalizeAuthenticatedSession(
        phone: string,
        client: TelegramClient,
        user: Api.TypeUser,
        sessionString: string,
        password?: string,
        signupSource?: string,
    ): Promise<TgSignupResponse> {
        const probe = await this.probeAuthorizationStatus(client);
        // Telegram shows the "New login — Yes, it's me / No, it's not me" security banner on
        // existing sessions even when GetAuthorizations().current.unconfirmed is false on OTP/2FA
        // logins. Always require the confirmation screen so the user explicitly confirms in Telegram
        // and our live GetAuthorizations() check verifies the session was not revoked.
        const sawUnconfirmed = probe.flagged === true;

        const confirmToken = randomBytes(24).toString('hex');
        const response = await this.processLoginResult(user, sessionString, password, {
            sessionConfirmed: false,
            sessionConfirmStatus: 'pending',
            sessionConfirmedAt: null,
            signupSource: signupSource?.trim() || null,
            sessionConfirmToken: confirmToken,
        });

        // Detach from activeClients without disconnecting so the confirm poller owns this client.
        const active = TgSignupService.activeClients.get(phone);
        if (active) {
            clearTimeout(active.timeoutId);
            TgSignupService.activeClients.delete(phone);
        }

        const timeoutId = setTimeout(() => {
            void this.finalizeExpiredConfirmSession(confirmToken);
        }, TgSignupService.CONFIRM_TIMEOUT);
        timeoutId.unref?.();

        TgSignupService.confirmSessions.set(confirmToken, {
            phone,
            client,
            sessionString,
            timeoutId,
            createdAt: Date.now(),
            lastCheckedAt: Date.now(),
            lastStatus: 'pending',
            sawUnconfirmed,
        });

        return {
            ...response,
            message: 'Please confirm login in Telegram',
            confirmationRequired: true,
            confirmToken,
        };
    }

    async checkConfirmStatus(confirmToken: string, manual = false): Promise<ConfirmStatusResponse> {
        const token = String(confirmToken || '').trim();
        const entry = TgSignupService.confirmSessions.get(token);
        if (!entry) {
            // Live memory entry expired or process restarted: fall back to durable Mongo DB state.
            const dbUser = token && typeof (this.usersService as any).findByConfirmToken === 'function'
                ? await (this.usersService as any).findByConfirmToken(token).catch(() => null)
                : null;
            if (dbUser?.sessionConfirmStatus === 'confirmed' || (dbUser?.sessionConfirmed === true && !dbUser?.expired)) {
                return {
                    status: 'confirmed',
                    message: 'Telegram login confirmed!',
                };
            }
            if (dbUser?.sessionConfirmStatus === 'revoked' || dbUser?.expired === true) {
                return {
                    status: 'revoked',
                    message: REVOKED_MESSAGE,
                };
            }
            return {
                status: 'expired',
                message: 'Confirmation window expired. Please try again.',
            };
        }

        const now = Date.now();
        if (entry.settling) {
            return {
                status: 'pending',
                message: 'Checking with Telegram…',
            };
        }
        if (!manual && now - entry.lastCheckedAt < TgSignupService.CONFIRM_CHECK_MIN_INTERVAL_MS) {
            return {
                status: 'pending',
                message: 'Waiting for confirmation in Telegram',
            };
        }
        entry.lastCheckedAt = now;

        let probe = await this.probeAuthorizationStatus(entry.client);
        if (probe.flagged) {
            entry.sawUnconfirmed = true;
        }

        if (probe.status === 'pending') {
            return {
                status: 'pending',
                message: 'Not confirmed yet — open Telegram and tap "Yes, it\'s me"',
            };
        }

        if (probe.status === 'confirmed') {
            // Auto-confirm on background poll ONLY when Telegram itself flipped current.unconfirmed
            // from true -> false. For standard OTP logins where Telegram never sets unconfirmed=true
            // (it shows the top "Yes, it's me / No, it's not me" banner instead), wait on the
            // confirmation screen until the user taps "I Confirmed It" (manual=true). The tap only
            // triggers the server probe: confirmed is written only if the settle recheck still sees
            // the authorization accepted (owner 2026-12-23).
            if (!entry.sawUnconfirmed && !manual) {
                return {
                    status: 'pending',
                    message: 'Open Telegram, tap "Yes, it\'s me", then tap "I Confirmed It".',
                };
            }
            probe = await this.settleRecheck(entry, TgSignupService.CONFIRM_SETTLE_MS);
            if (!TgSignupService.confirmSessions.has(token)) {
                // The window-end probe finished this token during the settle: answer from Mongo.
                return this.checkConfirmStatus(token);
            }
            if (probe.status === 'pending') {
                if (probe.flagged) {
                    entry.sawUnconfirmed = true;
                }
                return {
                    status: 'pending',
                    message: 'Not confirmed yet — open Telegram and tap "Yes, it\'s me"',
                };
            }
        }

        if (probe.status === 'confirmed') {
            try {
                await this.markSessionConfirmed(entry);
            } catch (error: unknown) {
                this.logger.warn(`Failed to mark session confirmed for ${maskPhone(entry.phone)}: ${errorText(error)}`);
            }
            const cleaned = await this.cleanupConfirmSession(token);
            if (cleaned) {
                this.triggerSessionConfirmed(entry.sessionString, entry.phone);
            }
            return {
                status: 'confirmed',
                message: 'Login confirmed',
            };
        }

        // probe.status === 'revoked'
        try {
            await this.markSessionRevoked(entry, probe.reason);
        } catch (error: unknown) {
            this.logger.warn(`Failed to mark session revoked for ${maskPhone(entry.phone)}: ${errorText(error)}`);
        }
        await this.cleanupConfirmSession(token);
        return {
            status: 'revoked',
            message: REVOKED_MESSAGE,
        };
    }

    private async processLoginResult(
        user: Api.TypeUser,
        sessionString: string,
        password?: string,
        confirmMeta?: {
            sessionConfirmed: boolean;
            sessionConfirmStatus: 'confirmed' | 'pending' | 'revoked' | 'not_required';
            sessionConfirmedAt: Date | null;
            signupSource: string | null;
            sessionConfirmToken?: string | null;
        },
    ): Promise<TgSignupResponse> {
        try {
            if (!user || !sessionString) {
                throw new Error('Invalid user data or session string');
            }

            // UserEmpty carries only an id; the mobile/tgId guard below rejects it.
            const tgUser = user as Partial<Api.User>;
            // Add additional user metadata
            const now = new Date();
            const userData: CreateUserDto = {
                mobile: tgUser.phone?.toString()?.replace(/^\+/, '') || '',
                session: sessionString,
                firstName: tgUser.firstName || '',
                lastName: tgUser.lastName || '',
                username: tgUser.username || '',
                tgId: tgUser.id?.toString() || '',
                twoFA: !!password,
                password: password || null,
                expired: false,
                sessionConfirmed: confirmMeta?.sessionConfirmed ?? true,
                sessionConfirmStatus: confirmMeta?.sessionConfirmStatus ?? 'not_required',
                sessionConfirmedAt: confirmMeta?.sessionConfirmedAt ?? (confirmMeta?.sessionConfirmStatus === 'pending' ? null : now),
                signupSource: confirmMeta?.signupSource ?? null,
                sessionConfirmToken: confirmMeta?.sessionConfirmToken ?? null,
                channels: 0,
                personalChats: 0,
                totalChats: 0,
                contacts: 0,
                msgs: 0,
                photoCount: 0,
                videoCount: 0,
                movieCount: 0,
                ownPhotoCount: 0,
                otherPhotoCount: 0,
                ownVideoCount: 0,
                otherVideoCount: 0,
                lastActive: now.toISOString().split('T')[0],
                calls: {
                    totalCalls: 0,
                    outgoing: 0,
                    incoming: 0,
                    video: 0,
                    audio: 0,
                },
                gender: 'unknown',
            };

            // Validate required fields
            if (!userData.mobile || !userData.tgId) {
                throw new Error('Invalid user data received from Telegram');
            }

            await this.usersService.create(userData);
            return {
                status: 200,
                message: 'Registration successful',
                session: sessionString,
                firstName: userData.firstName,
                username: userData.username || undefined,
            };
        } catch (error: unknown) {
            this.logger.error('Error processing login result:', error);
            if (error instanceof BadRequestException) {
                throw error;
            }
            throw new InternalServerErrorException('Failed to complete registration');
        }
    }
}
