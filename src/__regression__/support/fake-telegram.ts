/**
 * FakeTelegramServer + a GramJS-shaped client (stage 0 regression suite, design section 9.2).
 * Behaviour spec: contracts/fake-telegram.md (same rules as tg-platform tests/regression/support/fake-telegram.mjs).
 *
 * Telegram is an edge: the fake replaces the network, never a decision. The server's socket table is the truth
 * for "is this key connected twice" (rule 4); the client's `_destroyed` flag is not (rule 5).
 */
import { createHash } from 'crypto';
// Real GramJS decoder. Regression specs mock the 'telegram' root module only, never 'telegram/sessions'.
import { StringSession } from 'telegram/sessions';

export type Behaviour =
    | { error: string; times?: number }
    | { hang: true; times?: number }
    | { delayMs: number; times?: number };

export type ConnectBehaviour =
    | { error: string; times?: number }
    | { hang: true; times?: number }
    | { delayMs: number; times?: number };

export type DestroyBehaviour =
    | { throws: string; times?: number }
    | { hang: true; times?: number }
    | { leaveSocketOpen: true; times?: number };

export interface FakeMessage {
    id: number;
    out: boolean;
    text: string;
    media?: { kind: 'photo' | 'document' } | null;
    date: number;
}

interface ChatState {
    messages: FakeMessage[];
    readInboxMaxId: number;
    readOutboxMaxId: number;
}

interface Socket {
    id: number;
    keyId: string;
    client: FakeTelegramClient;
    open: boolean;
    failed: string | null;
}

export interface LogEvent {
    step: number;
    type: 'connect' | 'close' | 'rpc' | 'violation' | 'connect_refused' | 'deliver';
    keyId?: string;
    detail?: string;
}

const RAW_PREFIX = 'raw:';

/** keyId of a session (rule 1): sha256 hex of the decoded auth key; `raw:` + sha256 of the string otherwise. */
export function keyIdOf(session: unknown): string {
    let str = '';
    let parsed: { _key?: Buffer } | null = null;
    if (session && typeof session === 'object' && typeof (session as { save?: () => string }).save === 'function') {
        parsed = session as { _key?: Buffer };
        if (!parsed._key) str = (session as { save: () => string }).save();
    } else {
        str = typeof session === 'string' ? session.trim() : '';
        if (str) {
            try { parsed = new StringSession(str) as unknown as { _key?: Buffer }; } catch { parsed = null; }
        }
    }
    const key = parsed?._key;
    if (key && key.length === 256) return createHash('sha256').update(key).digest('hex');
    return RAW_PREFIX + createHash('sha256').update(str).digest('hex');
}

/** A deterministic StringSession for a test key name (real GramJS encoding, real decoder). */
export function makeSession(name: string, opts: { dc?: number; ip?: string; port?: number } = {}): string {
    const key: number[] = [];
    let h = Buffer.from(`stage0:${name}`);
    while (key.length < 256) { h = createHash('sha256').update(h).digest(); key.push(...h); }
    const keyBuf = Buffer.from(key.slice(0, 256));
    const ip = opts.ip ?? '149.154.167.51';
    const ipBuf = Buffer.from(ip);
    const b = Buffer.alloc(1 + 2 + ipBuf.length + 2 + 256);
    let o = 0;
    b.writeUInt8(opts.dc ?? 2, o); o += 1;
    b.writeInt16BE(ipBuf.length, o); o += 2;
    ipBuf.copy(b, o); o += ipBuf.length;
    b.writeInt16BE(opts.port ?? 443, o); o += 2;
    keyBuf.copy(b, o);
    return '1' + b.toString('base64');
}

function telegramError(text: string): Error & { errorMessage: string; code?: number } {
    const e = new Error(text) as Error & { errorMessage: string; code?: number };
    e.errorMessage = text;
    return e;
}

export class FakeTelegramServer {
    private stepNo = 0;
    readonly log: LogEvent[] = [];
    readonly violations: Array<{ keyId: string; step: number }> = [];
    private keys = new Map<string, { mobile: string; state: 'live' | 'dead'; reason?: string }>();
    private accounts = new Map<string, { state: 'live' | 'deactivated' | 'banned'; userId: number; password?: string }>();
    private loginCodes = new Map<string, string>();
    private loginSeq = 0;
    private sockets = new Map<string, Set<Socket>>();
    private socketSeq = 0;
    private rpcScripts: Array<{ match: { keyId?: string; mobile?: string; method: string }; b: Behaviour; left: number }> = [];
    private connectScripts: Array<{ keyId: string; b: ConnectBehaviour; left: number }> = [];
    private destroyScripts: Array<{ keyId: string; b: DestroyBehaviour; left: number; sender?: boolean }> = [];
    private hung: Array<() => void> = [];
    private chats = new Map<string, ChatState>();
    readonly clients: FakeTelegramClient[] = [];

    step(): number { return ++this.stepNo; }

    private record(type: LogEvent['type'], keyId?: string, detail?: string): void {
        this.log.push({ step: this.step(), type, keyId, detail });
    }

    /** Register an account and its sessions (each session's key belongs to this mobile). */
    addAccount(mobile: string, sessions: string[], state: 'live' | 'deactivated' | 'banned' = 'live'): void {
        this.accounts.set(mobile, { state, userId: 7_000_000 + this.accounts.size });
        for (const s of sessions) this.keys.set(keyIdOf(s), { mobile, state: 'live' });
    }

    setAccountState(mobile: string, state: 'live' | 'deactivated' | 'banned'): void {
        const a = this.accounts.get(mobile);
        if (a) a.state = state;
    }

    /** Rule 13: a 2FA password on the account; a login with another password fails PASSWORD_HASH_INVALID. */
    setPassword(mobile: string, password: string): void {
        const a = this.accounts.get(mobile);
        if (a) a.password = password;
    }

    /** Sessions minted by logins (rule 13), oldest first. */
    readonly minted: Array<{ mobile: string; session: string }> = [];

    killKey(session: string, reason = 'AUTH_KEY_UNREGISTERED'): void {
        const k = this.keys.get(keyIdOf(session));
        if (k) { k.state = 'dead'; k.reason = reason; }
    }

    keyState(session: string): { state: 'live' | 'dead' | 'unknown'; reason?: string } {
        const k = this.keys.get(keyIdOf(session));
        return k ? { state: k.state, reason: k.reason } : { state: 'unknown' };
    }

    scriptRpc(match: { session?: string; mobile?: string; method: string }, b: Behaviour): void {
        this.rpcScripts.push({ match: { keyId: match.session ? keyIdOf(match.session) : undefined, mobile: match.mobile, method: match.method }, b, left: b.times ?? Infinity });
    }

    scriptConnect(session: string, b: ConnectBehaviour): void {
        this.connectScripts.push({ keyId: keyIdOf(session), b, left: b.times ?? Infinity });
    }

    scriptDestroy(session: string, b: DestroyBehaviour, opts: { sender?: boolean } = {}): void {
        this.destroyScripts.push({ keyId: keyIdOf(session), b, left: b.times ?? Infinity, sender: opts.sender });
    }

    /** Release every hung connect / RPC / destroy (rule 7: a released connect opens its socket even after destroy). */
    releaseHung(): void {
        for (const fn of this.hung.splice(0)) fn();
    }

    hungCount(): number { return this.hung.length; }

    openSockets(session?: string): number {
        if (session !== undefined) return [...(this.sockets.get(keyIdOf(session)) ?? [])].filter((s) => s.open).length;
        let n = 0;
        for (const set of this.sockets.values()) for (const s of set) if (s.open) n++;
        return n;
    }

    /** Throws `[tag] ...` when any key ever had two open sockets (rule 4). */
    assertNoDuplicate(tag: string): void {
        if (this.violations.length) {
            throw new Error(`[${tag}] AUTH_KEY_DUPLICATED: ${this.violations.length} time(s) two sockets were open on one key (first at step ${this.violations[0].step})`);
        }
    }

    // ---- used by the client ----

    takeScript<T extends { left: number }>(list: T[], pred: (s: T) => boolean): T | undefined {
        const s = list.find((x) => x.left > 0 && pred(x));
        if (s) s.left -= 1;
        return s;
    }

    connectBehaviour(keyId: string): ConnectBehaviour | undefined {
        return this.takeScript(this.connectScripts, (s) => s.keyId === keyId)?.b;
    }

    destroyBehaviour(keyId: string, sender: boolean): DestroyBehaviour | undefined {
        return this.takeScript(this.destroyScripts, (s) => s.keyId === keyId && !!s.sender === sender)?.b;
    }

    rpcBehaviour(keyId: string, method: string): Behaviour | undefined {
        const mobile = this.keys.get(keyId)?.mobile;
        return this.takeScript(this.rpcScripts, (s) => s.match.method === method
            && (s.match.keyId === undefined || s.match.keyId === keyId)
            && (s.match.mobile === undefined || s.match.mobile === mobile))?.b;
    }

    parkHung(fn: () => void): void { this.hung.push(fn); }

    openSocket(keyId: string, client: FakeTelegramClient): Socket {
        const key = this.keys.get(keyId);
        if (!key) {
            this.record('connect_refused', keyId, 'unknown key');
            throw telegramError('AUTH_KEY_UNREGISTERED');
        }
        if (key.state === 'dead') {
            this.record('connect_refused', keyId, key.reason);
            throw telegramError(key.reason ?? 'AUTH_KEY_UNREGISTERED');
        }
        const sock: Socket = { id: ++this.socketSeq, keyId, client, open: true, failed: null };
        const set = this.sockets.get(keyId) ?? new Set<Socket>();
        this.sockets.set(keyId, set);
        set.add(sock);
        this.record('connect', keyId, `socket=${sock.id}`);
        const open = [...set].filter((s) => s.open);
        if (open.length >= 2) {
            key.state = 'dead';
            key.reason = 'AUTH_KEY_DUPLICATED';
            for (const s of open) s.failed = 'AUTH_KEY_DUPLICATED';
            this.violations.push({ keyId, step: this.stepNo });
            this.record('violation', keyId, `sockets=${open.map((s) => s.id).join(',')}`);
        }
        return sock;
    }

    closeSocket(sock: Socket | null, why: string): void {
        if (!sock || !sock.open) return;
        sock.open = false;
        this.record('close', sock.keyId, `socket=${sock.id} ${why}`);
    }

    rpc(sock: Socket | null, keyId: string, method: string): void {
        this.record('rpc', keyId, method);
        if (!sock || !sock.open) throw telegramError('Cannot send requests while disconnected');
        if (sock.failed) throw telegramError(sock.failed);
        const key = this.keys.get(keyId);
        if (key?.state === 'dead') throw telegramError(key.reason ?? 'AUTH_KEY_UNREGISTERED');
        const acc = key ? this.accounts.get(key.mobile) : undefined;
        if (acc?.state === 'deactivated') throw telegramError('USER_DEACTIVATED');
        if (acc?.state === 'banned') throw telegramError('USER_DEACTIVATED_BAN');
    }

    /** Rule 6 for the login RPCs (no key yet: scripts match by mobile): error, hang until released, or delay. */
    private async loginScript(method: string, mobile: string): Promise<void> {
        const b = this.takeScript(this.rpcScripts, (s) => s.match.method === method && s.match.keyId === undefined
            && (s.match.mobile === undefined || s.match.mobile === mobile))?.b;
        if (b && 'hang' in b) await new Promise<void>((resolve) => this.parkHung(resolve));
        if (b && 'delayMs' in b) await new Promise((r) => setTimeout(r, b.delayMs));
        this.record('rpc', undefined, method);
        if (b && 'error' in b) throw telegramError(b.error);
    }

    /**
     * Rule 13: auth.SendCode. The code arrives as a message in chat 777000 of the account (the official text shape
     * `Login code:** 12345. ...`), so a client already connected on the account reads it like GramJS callers do.
     */
    async sendCode(mobile: string): Promise<void> {
        await this.loginScript('auth.SendCode', mobile);
        const acc = this.accounts.get(mobile);
        if (!acc) throw telegramError('PHONE_NUMBER_INVALID');
        if (acc.state === 'banned') throw telegramError('PHONE_NUMBER_BANNED');
        if (acc.state === 'deactivated') throw telegramError('USER_DEACTIVATED');
        const code = String(10_000 + (++this.loginSeq));
        this.loginCodes.set(mobile, code);
        this.deliver(mobile, '777000', `Login code:** ${code}. Do not give this code to anyone.`);
    }

    /** Rule 14: auth.SignIn (+ auth.CheckPassword). A right code mints a NEW key for the account and returns its session. */
    async signIn(mobile: string, code: string, password?: string): Promise<string> {
        await this.loginScript('auth.SignIn', mobile);
        if (!code || this.loginCodes.get(mobile) !== code) throw telegramError('PHONE_CODE_INVALID');
        this.loginCodes.delete(mobile);
        const acc = this.accounts.get(mobile);
        if (acc?.password !== undefined && acc.password !== password) throw telegramError('PASSWORD_HASH_INVALID');
        const session = makeSession(`login:${mobile}:${this.loginSeq}`);
        this.keys.set(keyIdOf(session), { mobile, state: 'live' });
        this.minted.push({ mobile, session });
        return session;
    }

    me(keyId: string): { id: number; phone: string } {
        const key = this.keys.get(keyId);
        const acc = key ? this.accounts.get(key.mobile) : undefined;
        return { id: acc?.userId ?? 0, phone: key?.mobile ?? '' };
    }

    mobileOf(keyId: string): string | undefined { return this.keys.get(keyId)?.mobile; }

    /** Live keys of a mobile: what account.GetAuthorizations lists (a dead key is gone from the list). */
    liveKeysOf(mobile: string): string[] {
        return [...this.keys.entries()].filter(([, k]) => k.mobile === mobile && k.state === 'live').map(([id]) => id);
    }

    chat(mobile: string, chatId: string): ChatState {
        const k = `${mobile}:${chatId}`;
        let c = this.chats.get(k);
        if (!c) { c = { messages: [], readInboxMaxId: 0, readOutboxMaxId: 0 }; this.chats.set(k, c); }
        return c;
    }

    chatIds(mobile: string): string[] {
        return [...this.chats.keys()].filter((k) => k.startsWith(`${mobile}:`)).map((k) => k.slice(mobile.length + 1));
    }

    /** Rule 10: append an inbound message and fire NewMessage handlers of every client with an open socket on the account. */
    deliver(mobile: string, chatId: string, text: string, media: FakeMessage['media'] = null): FakeMessage {
        const c = this.chat(mobile, chatId);
        const msg: FakeMessage = { id: (c.messages[c.messages.length - 1]?.id ?? 0) + 1, out: false, text, media, date: Math.floor(Date.now() / 1000) };
        c.messages.push(msg);
        this.record('deliver', undefined, `${chatId}#${msg.id}`);
        for (const cl of this.clients) if (cl.connected && this.mobileOf(cl.keyId) === mobile) cl.emitNewMessage(chatId, msg);
        return msg;
    }

    appendOutbound(mobile: string, chatId: string, text: string): FakeMessage {
        const c = this.chat(mobile, chatId);
        const msg: FakeMessage = { id: (c.messages[c.messages.length - 1]?.id ?? 0) + 1, out: true, text, date: Math.floor(Date.now() / 1000) };
        c.messages.push(msg);
        // Rule 11: replying marks the inbound side read, like the official client.
        c.readInboxMaxId = Math.max(c.readInboxMaxId, ...c.messages.filter((m) => !m.out).map((m) => m.id), 0);
        return msg;
    }

    unread(mobile: string, chatId: string): FakeMessage[] {
        const c = this.chat(mobile, chatId);
        return c.messages.filter((m) => !m.out && m.id > c.readInboxMaxId);
    }
}

let currentServer: FakeTelegramServer | null = null;

/** The server new FakeTelegramClient instances attach to. */
export function useFakeTelegram(server: FakeTelegramServer | null): void {
    currentServer = server;
}

export function fakeServer(): FakeTelegramServer {
    if (!currentServer) throw new Error('FakeTelegramServer not installed (useFakeTelegram)');
    return currentServer;
}

type Handler = (event: unknown) => unknown;

/** GramJS TelegramClient shape: the subset CMS and tg-platform call. */
export class FakeTelegramClient {
    readonly server: FakeTelegramServer;
    keyId: string;
    session: unknown;
    _destroyed = false;
    _errorHandler: ((e: Error) => unknown) | null = null;
    _eventBuilders: unknown[] = [];
    private sock: Socket | null = null;
    private handlers: Array<{ fn: Handler; builder: unknown }> = [];
    readonly _sender: { disconnect: () => Promise<void> };
    readonly params: unknown;

    constructor(session: unknown, _apiId?: number, _apiHash?: string, params?: unknown) {
        this.server = fakeServer();
        this.session = session;
        this.keyId = keyIdOf(session);
        this.params = params;
        this.server.clients.push(this);
        this._sender = { disconnect: () => this.teardown(true) };
    }

    get connected(): boolean {
        return !!this.sock && this.sock.open && !this.sock.failed;
    }

    /** Socket truth (rule 5), whatever `_destroyed` says. */
    get socketOpen(): boolean {
        return !!this.sock && this.sock.open;
    }

    setLogLevel(): void { /* noop */ }

    async connect(): Promise<boolean> {
        const b = this.server.connectBehaviour(this.keyId);
        if (b && 'error' in b) throw telegramError(b.error);
        if (b && 'hang' in b) {
            // Rule 7: a released connect opens its socket even after destroy() (GramJS ignores destroy during connect).
            await new Promise<void>((resolve) => this.server.parkHung(resolve));
        } else if (b && 'delayMs' in b) {
            await new Promise((r) => setTimeout(r, b.delayMs));
        }
        this.sock = this.server.openSocket(this.keyId, this);
        return true;
    }

    /**
     * Rules 13-14: GramJS `start()` for a NEW login (empty session): SendCode, read the code through `phoneCode`, SignIn
     * (with `password` when the account has 2FA). The client then holds the new key with one open socket, and
     * `session.save()` returns the new session string.
     */
    async start(opts: {
        phoneNumber: string | (() => Promise<string>);
        phoneCode: () => Promise<string>;
        password?: () => Promise<string>;
        onError?: (e: Error) => unknown;
    }): Promise<void> {
        const phone = typeof opts.phoneNumber === 'function' ? await opts.phoneNumber() : opts.phoneNumber;
        const mobile = String(phone).replace(/^\+/, '');
        await this.server.sendCode(mobile);
        const code = await opts.phoneCode();
        const password = opts.password ? await opts.password() : undefined;
        const session = await this.server.signIn(mobile, code, password);
        this.session = { save: () => session };
        this.keyId = keyIdOf(session);
        this.sock = this.server.openSocket(this.keyId, this);
    }

    /** Rule 9: drop the connection without destroy. */
    dropConnection(): void {
        this.server.closeSocket(this.sock, 'network drop');
    }

    async reconnect(): Promise<void> {
        this.sock = this.server.openSocket(this.keyId, this);
    }

    private async teardown(sender: boolean): Promise<void> {
        const b = this.server.destroyBehaviour(this.keyId, sender);
        if (b && 'throws' in b) throw new Error(b.throws);
        if (b && 'hang' in b) await new Promise<void>((resolve) => this.server.parkHung(resolve));
        if (b && 'leaveSocketOpen' in b) return;
        this.server.closeSocket(this.sock, sender ? 'sender.disconnect' : 'destroy');
    }

    async destroy(): Promise<void> {
        this._destroyed = true;
        await this.teardown(false);
    }

    async disconnect(): Promise<void> {
        await this.teardown(false);
    }

    private async call<T>(method: string, result: () => T): Promise<T> {
        const b = this.server.rpcBehaviour(this.keyId, method);
        if (b && 'hang' in b) await new Promise<void>((resolve) => this.server.parkHung(resolve));
        if (b && 'delayMs' in b) await new Promise((r) => setTimeout(r, b.delayMs));
        this.server.rpc(this.sock, this.keyId, method);
        if (b && 'error' in b) throw telegramError(b.error);
        return result();
    }

    async getMe(): Promise<{ id: unknown; phone: string; className: string }> {
        return this.call('getMe', () => {
            const me = this.server.me(this.keyId);
            return { id: { toString: () => String(me.id), valueOf: () => me.id }, phone: me.phone, className: 'User' };
        });
    }

    async invoke(request: { className?: string; constructor?: { name?: string } }): Promise<unknown> {
        const method = request?.className ?? request?.constructor?.name ?? 'unknown';
        if (method === 'messages.ReadHistory') {
            // Rule 11: the raw read-history RPC moves readInboxMaxId like markAsRead.
            const r = request as { peer?: unknown; maxId?: number };
            return this.call(method, () => {
                const c = this.server.chat(this.server.mobileOf(this.keyId) ?? '', String(r.peer));
                const top = r.maxId || c.messages.filter((m) => !m.out).reduce((a, m) => Math.max(a, m.id), 0);
                c.readInboxMaxId = Math.max(c.readInboxMaxId, top);
                return { className: 'messages.AffectedMessages' };
            });
        }
        if (method === 'account.GetAuthorizations') {
            return this.call(method, () => ({
                className: 'account.Authorizations',
                authorizations: this.server.liveKeysOf(this.server.mobileOf(this.keyId) ?? '')
                    .map((id, i) => ({ className: 'Authorization', current: id === this.keyId, hash: i + 1 })),
            }));
        }
        return this.call(method, () => ({ className: `${method}Result` }));
    }

    async getEntity(entity: unknown): Promise<{ className: string; username: string }> {
        return this.call('getEntity', () => ({ className: 'Channel', username: String(entity) }));
    }

    async getMessages(chat: unknown, opts: { limit?: number; minId?: number; ids?: number[] } = {}): Promise<FakeMessage[]> {
        return this.call('getMessages', () => {
            const c = this.server.chat(this.server.mobileOf(this.keyId) ?? '', String(chat));
            let list = [...c.messages].reverse();
            if (opts.ids) list = list.filter((m) => opts.ids!.includes(m.id));
            if (opts.minId) list = list.filter((m) => m.id > opts.minId!);
            return list.slice(0, opts.limit ?? 100);
        });
    }

    async getDialogs(): Promise<Array<{ id: string; unreadCount: number; readInboxMaxId: number }>> {
        return this.call('getDialogs', () => {
            const mobile = this.server.mobileOf(this.keyId) ?? '';
            return this.server.chatIds(mobile).map((id) => ({
                id,
                unreadCount: this.server.unread(mobile, id).length,
                readInboxMaxId: this.server.chat(mobile, id).readInboxMaxId,
            }));
        });
    }

    async markAsRead(chat: unknown, maxId?: number): Promise<boolean> {
        return this.call('markAsRead', () => {
            const c = this.server.chat(this.server.mobileOf(this.keyId) ?? '', String(chat));
            const top = maxId ?? c.messages.filter((m) => !m.out).reduce((a, m) => Math.max(a, m.id), 0);
            c.readInboxMaxId = Math.max(c.readInboxMaxId, top);
            return true;
        });
    }

    async sendReadAcknowledge(chat: unknown, _message?: unknown, opts: { maxId?: number } = {}): Promise<boolean> {
        return this.markAsRead(chat, opts.maxId);
    }

    async sendMessage(chat: unknown, opts: { message?: string } = {}): Promise<FakeMessage> {
        return this.call('sendMessage', () => this.server.appendOutbound(this.server.mobileOf(this.keyId) ?? '', String(chat), opts.message ?? ''));
    }

    addEventHandler(fn: Handler, builder?: unknown): void {
        this.handlers.push({ fn, builder });
    }

    removeEventHandler(fn: Handler): void {
        this.handlers = this.handlers.filter((h) => h.fn !== fn);
    }

    listEventHandlers(): Array<[unknown, Handler]> {
        return this.handlers.map((h) => [h.builder, h.fn]);
    }

    emitNewMessage(chatId: string, msg: FakeMessage): void {
        const event = {
            isPrivate: true,
            chatId: { toString: () => chatId },
            message: { ...msg, chatId: { toString: () => chatId }, senderId: { toString: () => chatId }, message: msg.text },
        };
        for (const h of this.handlers) void Promise.resolve().then(() => h.fn(event)).catch(() => undefined);
    }
}
