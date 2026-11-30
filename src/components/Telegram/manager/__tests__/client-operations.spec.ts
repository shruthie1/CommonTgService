jest.mock('../../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../../../utils/bot-notice', () => ({ sendBotNotice: jest.fn().mockResolvedValue({ sent: true }) }));
jest.mock('../../utils/generateTGConfig', () => ({
    generateTGConfig: jest.fn().mockResolvedValue({ apiId: 1, apiHash: 'h', params: {} }),
}));
jest.mock('../../utils/connection-manager', () => ({
    unregisterClient: jest.fn().mockResolvedValue(undefined),
    connectionManager: { unregisterClient: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../../../utils/withTimeout', () => ({
    withTimeout: jest.fn(async (fn: () => Promise<unknown>) => fn()),
}));

let lastClient: any;
jest.mock('telegram', () => {
    const actual = jest.requireActual('telegram');
    return {
        ...actual,
        TelegramClient: jest.fn().mockImplementation(() => {
            lastClient = {
                connected: true,
                setLogLevel: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined),
                addEventHandler: jest.fn(),
                destroy: jest.fn().mockResolvedValue(undefined),
                _eventBuilders: [],
                _sender: { disconnect: jest.fn().mockResolvedValue(undefined) },
            };
            return lastClient;
        }),
    };
});
jest.mock('telegram/Helpers', () => {
    const actual = jest.requireActual('telegram/Helpers');
    return { ...actual, sleep: jest.fn().mockResolvedValue(undefined) };
});

import { StringSession } from 'telegram/sessions';
import { createClient, destroyClient, handleClientError, handleIncomingEvent } from '../client-operations';
import { withTimeout } from '../../../../utils/withTimeout';
import { unregisterClient } from '../../utils/connection-manager';
import { fetchWithTimeout } from '../../../../utils/fetchWithTimeout';
import { sendBotNotice } from '../../../../utils/bot-notice';

function makeCtx(client: any = null) {
    return {
        client,
        phoneNumber: '900',
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    } as any;
}

describe('createClient', () => {
    afterEach(() => jest.clearAllMocks());

    test('creates connected client with default handler', async () => {
        const ctx = makeCtx();
        const result = await createClient(ctx, new StringSession(''));
        expect(result.apiId).toBe(1);
        expect(result.client).toBe(lastClient);
        expect(lastClient.addEventHandler).toHaveBeenCalled();
        expect(lastClient.setLogLevel).toHaveBeenCalled();
    });

    test('uses custom handler when provided', async () => {
        const ctx = makeCtx();
        const handlerFn = jest.fn();
        await createClient(ctx, new StringSession(''), true, handlerFn);
        expect(ctx.logger.info).toHaveBeenCalledWith('900', 'Adding Custom Event Handler');
        // exercise the registered handler wrapper
        const wrapper = lastClient.addEventHandler.mock.calls[0][0];
        await wrapper({} as any);
        expect(handlerFn).toHaveBeenCalled();
    });

    test('skips handler when handler=false', async () => {
        const ctx = makeCtx();
        await createClient(ctx, new StringSession(''), false);
        expect(lastClient.addEventHandler).not.toHaveBeenCalled();
    });

    test('the registered _errorHandler reaps a TIMED-OUT, disconnected client', async () => {
        // _errorHandler is set inside createClient; it must operate on the LIVE client, not a
        // stale construction-time ctx whose client is still null (which would make the reap a
        // no-op so a dead client never gets unregistered).
        jest.useFakeTimers();
        const ctx = makeCtx();
        await createClient(ctx, new StringSession(''));
        expect(typeof lastClient._errorHandler).toBe('function');

        lastClient.connected = false; // socket died
        await lastClient._errorHandler(new Error('TIMEOUT'));
        await jest.advanceTimersByTimeAsync(10000);

        expect(unregisterClient).toHaveBeenCalledWith('900');
        jest.useRealTimers();
    });

    test('throws and destroys when client not connected after handler attach', async () => {
        (withTimeout as jest.Mock).mockImplementationOnce(async (fn: any) => fn());
        const ctx = makeCtx();
        const { TelegramClient } = jest.requireMock('telegram');
        TelegramClient.mockImplementationOnce(() => {
            lastClient = {
                connected: false,
                setLogLevel: jest.fn(), connect: jest.fn().mockResolvedValue(undefined),
                addEventHandler: jest.fn(), destroy: jest.fn().mockResolvedValue(undefined),
            };
            return lastClient;
        });
        await expect(createClient(ctx, new StringSession(''))).rejects.toThrow(/not connected/);
        expect(lastClient.destroy).toHaveBeenCalled();
    });

    test('handles destroy failure during error cleanup', async () => {
        const ctx = makeCtx();
        const { TelegramClient } = jest.requireMock('telegram');
        TelegramClient.mockImplementationOnce(() => {
            lastClient = {
                connected: false,
                setLogLevel: jest.fn(), connect: jest.fn().mockResolvedValue(undefined),
                addEventHandler: jest.fn(), destroy: jest.fn().mockRejectedValue(new Error('destroy fail')),
            };
            return lastClient;
        });
        await expect(createClient(ctx, new StringSession(''))).rejects.toThrow();
        expect(ctx.logger.error).toHaveBeenCalledWith('900', 'Error destroying failed client', expect.any(Error));
    });

    test('default-handler wrapper routes to handleIncomingEvent', async () => {
        const ctx = makeCtx();
        await createClient(ctx, new StringSession(''));
        const wrapper = lastClient.addEventHandler.mock.calls[0][0];
        await expect(wrapper({ isPrivate: false } as any)).resolves.toBeUndefined();
    });
});

describe('destroyClient', () => {
    afterEach(() => jest.clearAllMocks());

    test('returns early when no client', async () => {
        await expect(destroyClient(makeCtx(null), new StringSession(''))).resolves.toBe(true);
    });

    test('destroys client and performs cleanup', async () => {
        const client = {
            _errorHandler: () => {},
            destroy: jest.fn().mockResolvedValue(undefined),
            _eventBuilders: [1],
            _sender: { disconnect: jest.fn() },
        };
        const session = new StringSession('');
        jest.spyOn(session, 'delete');
        await destroyClient(makeCtx(client), session);
        expect(client.destroy).toHaveBeenCalled();
        expect(client._eventBuilders).toEqual([]);
        expect(session.delete).toHaveBeenCalled();
    });

    test('falls back to sender disconnect when destroy fails', async () => {
        const disconnect = jest.fn().mockResolvedValue(undefined);
        const client = {
            _errorHandler: null,
            destroy: jest.fn().mockRejectedValue(new Error('destroy fail')),
            _sender: { disconnect },
        };
        await destroyClient(makeCtx(client), new StringSession(''));
        expect(disconnect).toHaveBeenCalled();
    });

    test('swallows sender disconnect failure', async () => {
        const client = {
            _errorHandler: null,
            destroy: jest.fn().mockRejectedValue(new Error('destroy fail')),
            _sender: { disconnect: jest.fn().mockRejectedValue(new Error('sender fail')) },
        };
        // Codex b2-r3: both teardowns failed, so the socket is not verifiably closed.
        await expect(destroyClient(makeCtx(client), new StringSession(''))).resolves.toBe(false);
    });
});

describe('handleClientError', () => {
    afterEach(() => { jest.clearAllMocks(); jest.useRealTimers(); });

    test('returns null for non-timeout error', () => {
        const result = handleClientError(makeCtx({ connected: true }), new Error('random'));
        expect(result).toBeNull();
    });

    test('schedules unregister on TIMEOUT and fires when disconnected', () => {
        jest.useFakeTimers();
        const ctx = makeCtx({ connected: false });
        const result = handleClientError(ctx, new Error('TIMEOUT'));
        expect(result).not.toBeNull();
        jest.runAllTimers();
        expect(unregisterClient).toHaveBeenCalledWith('900');
    });

    test('logs reconnected when client connected after timeout', () => {
        jest.useFakeTimers();
        const ctx = makeCtx({ connected: true });
        handleClientError(ctx, new Error('TIMEOUT'));
        jest.runAllTimers();
        expect(ctx.logger.debug).toHaveBeenCalledWith('900', 'Client Connected after Retry');
    });

    test('logs client-does-not-exist when client is gone', () => {
        jest.useFakeTimers();
        const ctx = makeCtx();
        ctx.client = null;
        const result = handleClientError(ctx, new Error('TIMEOUT'));
        jest.runAllTimers();
        expect(result).not.toBeNull();
        expect(ctx.logger.debug).toHaveBeenCalledWith('900', 'Client does not exist');
    });
});

describe('handleIncomingEvent', () => {
    afterEach(() => jest.clearAllMocks());

    test('ignores non-private events', async () => {
        await handleIncomingEvent(makeCtx(), { isPrivate: false } as any);
        expect(fetchWithTimeout).not.toHaveBeenCalled();
    });

    test('notifies on login code from 777000', async () => {
        const event = {
            isPrivate: true,
            message: { chatId: { toString: () => '777000' }, text: 'Login code: 12345', date: 1000 },
        };
        await handleIncomingEvent(makeCtx(), event as any);
        expect(sendBotNotice).toHaveBeenCalledWith('notif', expect.objectContaining({
            title: 'Login code',
            houseStyle: true,
            quote: 'Login code: 12345',
            quoteLabel: '',
        }));
        expect((sendBotNotice as jest.Mock).mock.calls[0][1].fields).toEqual([{ code: false, label: 'Phone', value: '900' }]);
    });

    test('plain-text logs never carry the login code (last 2 digits at most)', async () => {
        const ctx = makeCtx();
        const event = {
            isPrivate: true,
            message: { chatId: { toString: () => '777000' }, text: 'Login code: 48213. Do not give this code to anyone', date: 1000 },
        };
        await handleIncomingEvent(ctx, event as any);
        const logged = [ctx.logger.info, ctx.logger.debug, ctx.logger.warn, ctx.logger.error]
            .flatMap((fn: jest.Mock) => fn.mock.calls.flat())
            .map((a: unknown) => String(a))
            .join('\n');
        expect(logged).not.toContain('482');
        expect(logged).not.toMatch(/do not give/i);
        expect(logged).toContain('Login code received');
        expect(logged).toContain('***13');
    });

    test('ignores private messages from other chats', async () => {
        const event = { isPrivate: true, message: { chatId: { toString: () => '999' }, text: 'hi', date: 1 } };
        await handleIncomingEvent(makeCtx(), event as any);
        expect(fetchWithTimeout).not.toHaveBeenCalled();
    });
});

// Codex b2-r5 P1: a destroy while connect() is in flight must close the raw client, through the real wrapper.
describe('TelegramManager.destroy during createClient', () => {
    test('the in-flight raw client is destroyed and lastDestroyOk is true', async () => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require('../TelegramManager');
        const TM = mod.default ?? mod.TelegramManager ?? mod;
        const { TelegramClient } = jest.requireMock('telegram');
        let finishConnect!: () => void;
        (TelegramClient as jest.Mock).mockImplementationOnce(() => {
            lastClient = {
                connected: false,
                setLogLevel: jest.fn(),
                connect: jest.fn(() => new Promise<void>((r) => { finishConnect = r; })),
                addEventHandler: jest.fn(),
                destroy: jest.fn().mockResolvedValue(undefined),
                _eventBuilders: [],
                _sender: { disconnect: jest.fn().mockResolvedValue(undefined) },
            };
            return lastClient;
        });
        const mgr = new TM('', '900');
        const building = mgr.createClient(false).catch((e: unknown) => e);
        await new Promise((r) => setImmediate(r));
        expect(mgr.client).toBeNull(); // still connecting
        const raw = lastClient;
        await mgr.destroy();
        expect(raw.destroy).toHaveBeenCalled();
        expect(mgr.lastDestroyOk).toBe(true);
        finishConnect();
        await building;
    });
});

// Codex b2-r6 P1s, through the real TelegramManager wrapper.
describe('TelegramManager teardown around a failed or cancelled build', () => {
    const load = () => { const mod = require('../TelegramManager'); return mod.default ?? mod.TelegramManager ?? mod; };

    test('build fails and its own cleanup fails: a later destroy() still tries that client and reports false', async () => {
        const TM = load();
        const { TelegramClient } = jest.requireMock('telegram');
        (TelegramClient as jest.Mock).mockImplementationOnce(() => {
            lastClient = {
                connected: false,
                setLogLevel: jest.fn(),
                connect: jest.fn().mockRejectedValue(new Error('connect failed')),
                addEventHandler: jest.fn(),
                destroy: jest.fn().mockRejectedValue(new Error('destroy failed')),
                _eventBuilders: [],
                _sender: { disconnect: jest.fn().mockRejectedValue(new Error('sender failed')) },
            };
            return lastClient;
        });
        const mgr = new TM('', '900');
        await expect(mgr.createClient(false)).rejects.toThrow('connect failed');
        const raw = lastClient;
        const callsBefore = raw.destroy.mock.calls.length;
        await mgr.destroy();
        expect(raw.destroy.mock.calls.length).toBeGreaterThan(callsBefore);
        expect(mgr.lastDestroyOk).toBe(false);
    });

    test('destroy() while config is still loading: no client is constructed or connected', async () => {
        const TM = load();
        const { generateTGConfig } = jest.requireMock('../../utils/generateTGConfig');
        const { TelegramClient } = jest.requireMock('telegram');
        let finishConfig!: (v: unknown) => void;
        (generateTGConfig as jest.Mock).mockImplementationOnce(() => new Promise((r) => { finishConfig = r; }));
        (TelegramClient as jest.Mock).mockClear();
        const mgr = new TM('', '900');
        const building = mgr.createClient(false);
        const settled = expect(building).rejects.toThrow('aborted before connect');
        await new Promise((r) => setImmediate(r));
        await mgr.destroy(); // lease lost during the config phase
        finishConfig({ apiId: 1, apiHash: 'h', params: {} });
        await settled;
        expect(TelegramClient).not.toHaveBeenCalled();
    });
});

describe('TelegramManager repeated destroy after a failed teardown (codex b2-r7)', () => {
    test('the failed client stays referenced: a second destroy retries it and still reports false', async () => {
        const mod = require('../TelegramManager'); const TM = mod.default ?? mod.TelegramManager ?? mod;
        const { TelegramClient } = jest.requireMock('telegram');
        let finishConnect!: () => void;
        (TelegramClient as jest.Mock).mockImplementationOnce(() => {
            lastClient = {
                connected: false,
                setLogLevel: jest.fn(),
                connect: jest.fn(() => new Promise<void>((r) => { finishConnect = r; })),
                addEventHandler: jest.fn(),
                destroy: jest.fn().mockRejectedValue(new Error('destroy failed')),
                _eventBuilders: [],
                _sender: { disconnect: jest.fn().mockRejectedValue(new Error('sender failed')) },
            };
            return lastClient;
        });
        const mgr = new TM('', '900');
        const building = mgr.createClient(false).catch((e: unknown) => e);
        await new Promise((r) => setImmediate(r));
        const raw = lastClient;
        await mgr.destroy(); // lease lost mid-connect
        expect(mgr.lastDestroyOk).toBe(false);
        const n = raw.destroy.mock.calls.length;
        await mgr.destroy(); // the connection manager's own teardown after the build
        expect(raw.destroy.mock.calls.length).toBeGreaterThan(n);
        expect(mgr.lastDestroyOk).toBe(false);
        finishConnect();
        await building;
    });
});
