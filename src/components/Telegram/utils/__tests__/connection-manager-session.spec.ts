// Retire guard (2026-11-30): the connection manager records which session failed, and a client built on an
// explicit (pool) session is never shared with default (users-session) callers.
jest.mock('../../../../utils/withTimeout', () => ({
    withTimeout: jest.fn(async (fn: () => Promise<unknown>) => fn()),
}));
jest.mock('telegram/Helpers', () => {
    const actual = jest.requireActual('telegram/Helpers');
    return { ...actual, sleep: jest.fn().mockResolvedValue(undefined) };
});
jest.mock('../../../../utils', () => {
    const actual = jest.requireActual('../../../../utils');
    return { ...actual, getBotsServiceInstance: jest.fn(() => ({ sendMessageByCategory: jest.fn(async () => undefined) })) };
});
const built: Array<{ session: string; fail?: boolean }> = [];
let failNext: Error | null = null;
jest.mock('../../TelegramManager', () => jest.fn().mockImplementation((session: string) => {
    const err = failNext;
    failNext = null;
    built.push({ session });
    return {
        session,
        client: { connected: true, getMe: jest.fn().mockResolvedValue({ id: 1 }) },
        createClient: err ? jest.fn().mockRejectedValue(err) : jest.fn().mockResolvedValue(undefined),
        connected: jest.fn().mockReturnValue(true),
        destroy: jest.fn().mockResolvedValue(undefined),
    };
}));

import { CLIENT_BUSY_OTHER_SESSION, connectionManager } from '../connection-manager';

const usersService = {
    search: jest.fn().mockResolvedValue([{ mobile: '919000000020', session: 'users-B' }]),
    expireAccount: jest.fn().mockResolvedValue(undefined),
    defaultConnectVerdict: jest.fn().mockResolvedValue({ allow: true }),
} as any;

beforeEach(() => {
    built.length = 0;
    connectionManager.setUsersService(usersService);
    (connectionManager as any).isShuttingDown = false;
});
afterEach(async () => {
    for (const m of connectionManager.getClientList()) await connectionManager.unregisterClient(m);
    jest.clearAllMocks();
});

test('a permanent connect error passes the failed (users) session to expireAccount', async () => {
    failNext = new Error('AUTH_KEY_UNREGISTERED');
    await expect(connectionManager.getClient('919000000020')).rejects.toThrow('AUTH_KEY_UNREGISTERED');
    expect(usersService.expireAccount).toHaveBeenCalledWith('919000000020', expect.stringContaining('AUTH_KEY_UNREGISTERED'), undefined, { failedSession: 'users-B' });
    expect(connectionManager.lastSessionUsed('919000000020')).toEqual({ session: 'users-B', at: expect.any(Number) });
});

test('explicit session: built with it, no users lookup, failure evidence is that session', async () => {
    failNext = new Error('SESSION_REVOKED');
    await expect(connectionManager.getClient('919000000021', { session: 'pool-A' })).rejects.toThrow('SESSION_REVOKED');
    expect(built[0].session).toBe('pool-A');
    expect(usersService.search).not.toHaveBeenCalled();
    expect(usersService.expireAccount).toHaveBeenCalledWith('919000000021', expect.any(String), undefined, { failedSession: 'pool-A' });
    // Explicit connects never become the default evidence.
    expect(connectionManager.lastSessionUsed('919000000021')).toBeNull();
});

test('a pool-session client is never reused by a default caller, and vice versa', async () => {
    await connectionManager.getClient('919000000022', { session: 'pool-A', autoDisconnect: false });
    await expect(connectionManager.getClient('919000000022')).rejects.toThrow(CLIENT_BUSY_OTHER_SESSION);
    await connectionManager.unregisterClient('919000000022');
    await connectionManager.getClient('919000000022', { autoDisconnect: false });
    await expect(connectionManager.getClient('919000000022', { session: 'pool-A' })).rejects.toThrow(CLIENT_BUSY_OTHER_SESSION);
    expect(built.map((b) => b.session)).toEqual(['pool-A', 'users-B']);
});

// Hotfix 2026-11-30: users[0].session === the pool key while someone holds it. A default connect would be a second
// holder of the key tg-aut / promote run on (AUTH_KEY_DUPLICATED, then the guard retired a live account).
test('default connect refused when the users session is a held pool key; no client, no expire', async () => {
    usersService.search.mockResolvedValueOnce([{ mobile: '919000000023', session: 'pool-A' }]);
    usersService.defaultConnectVerdict.mockResolvedValueOnce({ allow: false, why: 'live_lease holder=live' });
    await expect(connectionManager.getClient('919000000023')).rejects.toThrow('POOL_KEY_DEFAULT_CONNECT_REFUSED');
    expect(usersService.defaultConnectVerdict).toHaveBeenCalledWith('919000000023', 'pool-A');
    expect(built).toEqual([]);
    expect(usersService.expireAccount).not.toHaveBeenCalled();
    expect(connectionManager.lastSessionUsed('919000000023')).toBeNull();
});

test('default connect: a verdict read error refuses too (fail closed), no client built', async () => {
    usersService.defaultConnectVerdict.mockRejectedValueOnce(new Error('not primary'));
    await expect(connectionManager.getClient('919000000024')).rejects.toThrow('not primary');
    expect(built).toEqual([]);
    expect(usersService.expireAccount).not.toHaveBeenCalled();
});

test('default connect allowed by the verdict still works', async () => {
    await connectionManager.getClient('919000000025', { autoDisconnect: false });
    expect(built.map((b) => b.session)).toEqual(['users-B']);
});
