/**
 * The CMS FakeTelegramServer follows contracts/fake-telegram.md (rule numbers in the titles), and pinnedBug behaves
 * as design 9.4 says. tg-platform checks its own fake against the same rules.
 */
import { FakeTelegramClient, FakeTelegramServer, keyIdOf, makeSession, useFakeTelegram } from '../support/fake-telegram';
import { PINNED_BUG_NO_LONGER_REPRODUCES, PINNED_BUG_UNEXPECTED_ERROR, must, runPinned } from '../support/pinned-bug';
import { readContract } from '../support/contracts';

const M = '919000000101';
let server: FakeTelegramServer;
beforeEach(() => { server = new FakeTelegramServer(); useFakeTelegram(server); });
afterEach(() => useFakeTelegram(null));

test('rule 1: keyId is the auth key, whatever the serialization', () => {
    const v = readContract('keyid-vectors.json');
    for (const x of v.vectors) expect(keyIdOf(x.session)).toBe(v.keys[x.key]);
    expect(keyIdOf(makeSession('a', { port: 80 }))).toBe(keyIdOf(makeSession('a')));
    expect(keyIdOf('garbage')).toMatch(/^raw:/);
});

test('rule 3: a dead key fails the connect with its reason', async () => {
    const s = makeSession('dead');
    server.addAccount(M, [s]);
    server.killKey(s, 'SESSION_REVOKED');
    await expect(new FakeTelegramClient(s).connect()).rejects.toThrow('SESSION_REVOKED');
});

test('rule 4: two open sockets on one key kill it for both and record a violation', async () => {
    const a = makeSession('dup');
    server.addAccount(M, [a]);
    const c1 = new FakeTelegramClient(a);
    const c2 = new FakeTelegramClient(makeSession('dup', { port: 80 }));
    await c1.connect();
    await c2.connect();
    await expect(c1.getMe()).rejects.toThrow('AUTH_KEY_DUPLICATED');
    await expect(c2.getMe()).rejects.toThrow('AUTH_KEY_DUPLICATED');
    expect(() => server.assertNoDuplicate('X')).toThrow(/\[X\] AUTH_KEY_DUPLICATED/);
    expect(server.keyState(a)).toEqual({ state: 'dead', reason: 'AUTH_KEY_DUPLICATED' });
});

test('rule 4: sequential sockets (close, then open) are fine', async () => {
    const a = makeSession('seq');
    server.addAccount(M, [a]);
    const c1 = new FakeTelegramClient(a);
    await c1.connect();
    await c1.destroy();
    const c2 = new FakeTelegramClient(a);
    await c2.connect();
    await expect(c2.getMe()).resolves.toMatchObject({ phone: M });
    server.assertNoDuplicate('X');
});

test('rule 5 and 8: destroy can resolve while the socket stays open; _destroyed is not socket truth', async () => {
    const a = makeSession('leave');
    server.addAccount(M, [a]);
    server.scriptDestroy(a, { leaveSocketOpen: true, times: 1 });
    const c = new FakeTelegramClient(a);
    await c.connect();
    await c.destroy();
    expect(c._destroyed).toBe(true);
    expect(server.openSockets(a)).toBe(1);
    await c._sender.disconnect();
    expect(server.openSockets(a)).toBe(0);
});

test('rule 8: destroy can throw or hang', async () => {
    const a = makeSession('throw');
    server.addAccount(M, [a]);
    server.scriptDestroy(a, { throws: 'destroy failed', times: 1 });
    server.scriptDestroy(a, { hang: true, times: 1 });
    const c = new FakeTelegramClient(a);
    await c.connect();
    await expect(c.destroy()).rejects.toThrow('destroy failed');
    let settled = false;
    void c.destroy().then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    server.releaseHung();
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(true);
    expect(server.openSockets(a)).toBe(0);
});

test('rule 7: a hung connect released after destroy still opens its socket (GramJS)', async () => {
    const a = makeSession('late');
    server.addAccount(M, [a]);
    server.scriptConnect(a, { hang: true, times: 1 });
    const c = new FakeTelegramClient(a);
    const pending = c.connect();
    await c.destroy();
    expect(server.openSockets(a)).toBe(0);
    server.releaseHung();
    await pending;
    expect(server.openSockets(a)).toBe(1);
});

test('rule 6: scripted RPC error fires the given number of times', async () => {
    const a = makeSession('rpc');
    server.addAccount(M, [a]);
    server.scriptRpc({ session: a, method: 'getMe' }, { error: 'FLOOD_WAIT_30', times: 1 });
    const c = new FakeTelegramClient(a);
    await c.connect();
    await expect(c.getMe()).rejects.toThrow('FLOOD_WAIT_30');
    await expect(c.getMe()).resolves.toMatchObject({ phone: M });
});

test('rule 9: a connection drop closes the socket without destroy; reconnect follows rule 4', async () => {
    const a = makeSession('drop');
    server.addAccount(M, [a]);
    const c = new FakeTelegramClient(a);
    await c.connect();
    c.dropConnection();
    expect(c.connected).toBe(false);
    expect(c._destroyed).toBe(false);
    await c.reconnect();
    expect(c.connected).toBe(true);
    server.assertNoDuplicate('X');
});

test('rules 10 and 11: deliver fires handlers of connected clients; reading and replying move readInboxMaxId', async () => {
    const a = makeSession('msg');
    server.addAccount(M, [a]);
    const c = new FakeTelegramClient(a);
    const seen: unknown[] = [];
    c.addEventHandler((e) => { seen.push(e); });
    server.deliver(M, '555', 'before connect');
    await c.connect();
    server.deliver(M, '555', 'hello');
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toHaveLength(1);
    expect(server.unread(M, '555').map((m) => m.id)).toEqual([1, 2]);
    expect((await c.getDialogs())[0]).toMatchObject({ id: '555', unreadCount: 2 });
    await c.markAsRead('555', 1);
    expect(server.unread(M, '555').map((m) => m.id)).toEqual([2]);
    await c.sendMessage('555', { message: 'reply' });
    expect(server.unread(M, '555')).toEqual([]);
    expect((await c.getMessages('555', { limit: 1 }))[0]).toMatchObject({ out: true, text: 'reply' });
});

test('rules 13 and 14: a login reads the 777000 code on a connected client and mints a NEW key', async () => {
    const pool = makeSession('login-pool');
    server.addAccount(M, [pool]);
    const live = new FakeTelegramClient(pool);
    await live.connect();
    const fresh = new FakeTelegramClient('');
    await fresh.start({
        phoneNumber: M,
        phoneCode: async () => (await live.getMessages('777000', { limit: 1 }))[0].text.split('.')[0].split('code:**')[1].trim(),
    });
    const minted = (fresh.session as { save: () => string }).save();
    expect(keyIdOf(minted)).not.toBe(keyIdOf(pool));
    expect(server.keyState(minted).state).toBe('live');
    expect(server.openSockets(minted)).toBe(1);
    expect(server.minted).toEqual([{ mobile: M, session: minted }]);
    server.assertNoDuplicate('rule 14');
});

test('rules 13 and 14: wrong code, foreign 2FA, banned account and scripted SendCode errors fail the login', async () => {
    server.addAccount(M, [makeSession('login-x')]);
    await expect(new FakeTelegramClient('').start({ phoneNumber: M, phoneCode: async () => '0' })).rejects.toThrow('PHONE_CODE_INVALID');
    server.setPassword(M, 'theirs');
    const code = async () => (server.unread(M, '777000').pop()?.text ?? '').split('.')[0].split('code:**')[1].trim();
    await expect(new FakeTelegramClient('').start({ phoneNumber: M, phoneCode: code, password: async () => 'ours' })).rejects.toThrow('PASSWORD_HASH_INVALID');
    server.scriptRpc({ mobile: M, method: 'auth.SendCode' }, { error: 'FLOOD_WAIT_30', times: 1 });
    await expect(new FakeTelegramClient('').start({ phoneNumber: M, phoneCode: code })).rejects.toThrow('FLOOD_WAIT_30');
    server.setAccountState(M, 'banned');
    await expect(new FakeTelegramClient('').start({ phoneNumber: M, phoneCode: code })).rejects.toThrow('PHONE_NUMBER_BANNED');
    expect(server.minted).toEqual([]);
});

test('rule 11: messages.ReadHistory moves readInboxMaxId', async () => {
    const a = makeSession('readhistory');
    server.addAccount(M, [a]);
    const c = new FakeTelegramClient(a);
    await c.connect();
    server.deliver(M, '556', 'one');
    server.deliver(M, '556', 'two');
    await c.invoke({ className: 'messages.ReadHistory', peer: '556', maxId: 1 } as any);
    expect(server.unread(M, '556').map((m) => m.id)).toEqual([2]);
});

test('rules 6 and 13: a login RPC can hang until released', async () => {
    server.addAccount(M, [makeSession('login-hang')]);
    server.scriptRpc({ mobile: M, method: 'auth.SendCode' }, { hang: true, times: 1 });
    let done = false;
    const p = new FakeTelegramClient('').start({ phoneNumber: M, phoneCode: async () => '0' }).catch((e: Error) => e).finally(() => { done = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    expect(server.hungCount()).toBe(1);
    server.releaseHung();
    expect(String(await p)).toMatch('PHONE_CODE_INVALID');
});

describe('pinnedBug wrapper', () => {
    test('passes when the tagged bug assertion fails', async () => {
        await expect(runPinned('Z1', () => must(false, 'Z1', 'bug'), /\[Z1\]/)).resolves.toBeUndefined();
    });
    test('fails when the bug no longer reproduces', async () => {
        await expect(runPinned('Z1', () => must(true, 'Z1', 'bug'), /\[Z1\]/)).rejects.toThrow(PINNED_BUG_NO_LONGER_REPRODUCES);
    });
    test('fails on any other error (setup errors are never hidden)', async () => {
        await expect(runPinned('Z1', () => { throw new Error('connect ECONNREFUSED'); }, /\[Z1\]/)).rejects.toThrow(PINNED_BUG_UNEXPECTED_ERROR);
    });
});
