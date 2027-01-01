// acct-event kind=connect (docs/slow-warmup/log-events-spec.md): one line per client build, ok or failed, with the
// caller's `why` and pool/acct from the acct-event map. The error line and its stack stay. Log only.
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
let failNext: Error | null = null;
jest.mock('../../TelegramManager', () => jest.fn().mockImplementation((session: string) => {
    const err = failNext;
    failNext = null;
    return {
        session,
        client: { connected: true, getMe: jest.fn().mockResolvedValue({ id: 1 }) },
        createClient: err ? jest.fn().mockRejectedValue(err) : jest.fn().mockResolvedValue(undefined),
        connected: jest.fn().mockReturnValue(true),
        destroy: jest.fn().mockResolvedValue(undefined),
    };
}));

import { connectionManager } from '../connection-manager';
import { acctEventLogger, clearAcctMap, rememberAcct } from '../../../shared/acct-event';

const ID = '6650c1f0a1b2c3d4e5f60718';
const usersService = {
    search: jest.fn(async ({ mobile }: { mobile: string }) => [{ mobile, session: 'users-B' }]),
    expireAccount: jest.fn().mockResolvedValue(undefined),
    defaultConnectVerdict: jest.fn().mockResolvedValue({ allow: true }),
} as any;

let lines: string[];
beforeEach(() => {
    clearAcctMap();
    lines = [];
    jest.spyOn(acctEventLogger, 'log').mockImplementation((msg: unknown) => { lines.push(String(msg)); });
    connectionManager.setUsersService(usersService);
    (connectionManager as any).isShuttingDown = false;
});
afterEach(async () => {
    for (const m of connectionManager.getClientList()) await connectionManager.unregisterClient(m);
    jest.restoreAllMocks();
    jest.clearAllMocks();
});

const connectLines = () => lines.filter((l) => l.startsWith('acct-event kind=connect ')).map((l) => l.replace(/ at=\S+/, ''));

test('ok: one line with why, pool and acct from the map; no "Creating new client" block', async () => {
    rememberAcct('919000000051', 'buffer', ID);
    const info = jest.spyOn((connectionManager as any).logger, 'info');
    await connectionManager.getClient('919000000051', { session: 'pool-A', autoDisconnect: false, handler: false, why: 'health' });
    expect(connectLines()).toEqual([`acct-event kind=connect pool=buffer acct=${ID} m=••••0051 result=ok reason=- why=health`]);
    expect(info.mock.calls.map((c) => c[1])).not.toContain('Creating new client');
});

test('a reused client prints no connect line; a caller without why prints why=other and pool=-', async () => {
    await connectionManager.getClient('919000000052', { autoDisconnect: false });
    await connectionManager.getClient('919000000052', { autoDisconnect: false });
    expect(connectLines()).toEqual(['acct-event kind=connect pool=- acct=- m=••••0052 result=ok reason=- why=other']);
});

test('failed: the code, not the text; the error line and its stack stay', async () => {
    rememberAcct('919000000053', 'promote', ID);
    const error = jest.spyOn((connectionManager as any).logger, 'error');
    failNext = new Error('401: SESSION_REVOKED (caused by users.GetUsers) 919000000053');
    await expect(connectionManager.getClient('919000000053', { session: 'pool-A', why: 'warmup' })).rejects.toThrow('SESSION_REVOKED');
    expect(connectLines()).toEqual([`acct-event kind=connect pool=promote acct=${ID} m=••••0053 result=failed reason=SESSION_REVOKED why=warmup`]);
    expect(error).toHaveBeenCalledWith('919000000053', 'Client creation failed', expect.objectContaining({ stack: expect.any(String) }));
});

test('refused default connect (pool key held) is a failed connect line', async () => {
    usersService.defaultConnectVerdict.mockResolvedValueOnce({ allow: false, why: 'live_lease holder=live' });
    await expect(connectionManager.getClient('919000000054', { why: 'join' })).rejects.toThrow('POOL_KEY_DEFAULT_CONNECT_REFUSED');
    expect(connectLines()).toEqual(['acct-event kind=connect pool=- acct=- m=••••0054 result=failed reason=POOL_KEY_DEFAULT_CONNECT_REFUSED why=join']);
});

test('no line holds a full mobile', async () => {
    failNext = new Error('getMe TimeOut for 919000000055');
    await connectionManager.getClient('919000000055', { why: 'join' }).catch(() => undefined);
    await connectionManager.getClient('919000000056', { why: 'leave' });
    expect(lines).toHaveLength(2);
    for (const l of lines) {
        expect(l).not.toMatch(/919000000055|919000000056|\d{7,}/);
    }
});

test('a throwing logger does not change the client returned or the error thrown', async () => {
    jest.spyOn(acctEventLogger, 'log').mockImplementation(() => { throw new Error('log sink down'); });
    const client = await connectionManager.getClient('919000000057', { autoDisconnect: false, why: 'health' });
    expect(client).toEqual(expect.objectContaining({ session: 'users-B' }));
    await expect(connectionManager.getClient('919000000057', { autoDisconnect: false })).resolves.toBe(client);
    failNext = new Error('AUTH_KEY_UNREGISTERED');
    await expect(connectionManager.getClient('919000000058', { why: 'health' })).rejects.toThrow('AUTH_KEY_UNREGISTERED');
});
