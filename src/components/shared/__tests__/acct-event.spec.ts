// acct-event log lines (docs/slow-warmup/log-events-spec.md): step, backup, join and lost on the shared pool
// service, plus the formatter. Log only: a line never changes a result, and a throwing logger never breaks a caller.
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(async () => undefined) }));
jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../../utils/logbots', () => ({ notifbot: jest.fn(() => 'https://example.test/mock-bot') }));

import { BaseClientDocument, BaseClientService, ClientConfig, WarmupPhase } from '../base-client.service';
import {
    acctEventLogger, acctMapSize, acctToken, clearAcctMap, emitAcctEvent, errorCodeToken, formatAcctEvent, rememberAcct,
} from '../acct-event';
import { connectionManager } from '../../Telegram/utils/connection-manager';

const ID = '6650c1f0a1b2c3d4e5f60718';
const LINE_RE = /^acct-event kind=(connect|step|backup|join|lost) at=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ pool=(buffer|promote|-) acct=([0-9a-f]{24}|-) m=••••\d{4} result=[A-Za-z0-9_.:-]+ reason=[A-Za-z0-9_.:-]+( [a-zA-Z]+=[A-Za-z0-9_.:-]+)*$/;

class AcctTestService extends BaseClientService<BaseClientDocument> {
    public readonly updateMock = jest.fn(async (mobile: string, dto: any) => ({ mobile, clientId: 'shruthi1', ...this.stored, ...dto }));
    public beforeStatus: string | null = 'active';
    public stored: Record<string, unknown> = {};
    public readonly telegram: any = { createNewSession: jest.fn(), tryJoiningChannel: jest.fn(async () => undefined) };
    public readonly active: any = { findOne: jest.fn(async () => null) };
    constructor(private readonly kind: 'buffer' | 'promote' = 'buffer') {
        super(
            {} as any,
            { expireAccount: jest.fn(async () => undefined), findByMobileAnyStatus: jest.fn(async () => []) } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            { sendMessageByCategory: jest.fn(async () => undefined) } as any,
            'AcctTestService',
        );
        (this as any).telegramService = this.telegram;
        (this as any).activeChannelsService = this.active;
    }
    protected otherPoolModel(): any { return null; }
    get model(): any {
        return {
            db: { collection: jest.fn(() => ({ insertOne: jest.fn(async () => ({})) })) },
            findOneAndUpdate: jest.fn(async () => ({ channels: 11 })),
            updateOne: jest.fn(async () => ({})),
        };
    }
    get clientType(): 'buffer' | 'promote' { return this.kind; }
    get config(): ClientConfig {
        return { joinsPerMobilePerRound: 3, maxJoinsPerSession: 3, maxChannelJoinsPerDay: 20, clientProcessingDelay: 0, maxMapSize: 100 } as ClientConfig;
    }
    async updateUsername(): Promise<number> { return 0; }
    async findOne(mobile: string): Promise<any> { return { mobile, status: 'active', clientId: 'shruthi1' }; }
    async update(mobile: string, dto: any, opts?: { onBeforeStatus?: (s: string | null) => void }): Promise<any> {
        const after = await this.updateMock(mobile, dto);
        opts?.onBeforeStatus?.(this.beforeStatus);
        return after;
    }
}

let lines: string[];
beforeEach(() => {
    clearAcctMap();
    lines = [];
    jest.spyOn(acctEventLogger, 'log').mockImplementation((msg: unknown) => { lines.push(String(msg)); });
    jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue(undefined as any);
});
afterEach(() => jest.restoreAllMocks());

const kindLines = (kind: string) => lines.filter((l) => l.startsWith(`acct-event kind=${kind} `));
const throwingLogger = () => jest.spyOn(acctEventLogger, 'log').mockImplementation(() => { throw new Error('log sink down'); });
/** Every line matches the format and holds no full mobile (no run of 7+ digits outside acct). */
function expectClean(mobiles: string[]) {
    for (const l of lines) {
        expect(l).toMatch(LINE_RE);
        for (const m of mobiles) expect(l).not.toContain(m);
        expect(l.replace(/acct=[0-9a-f]{24}/, '')).not.toMatch(/\d{7,}/);
    }
}

describe('formatter', () => {
    it('fixed field order, masked mobile, tokens without spaces, pool and acct from the map', () => {
        rememberAcct('919000000001', 'promote', ID);
        const line = formatAcctEvent({
            kind: 'connect', mobile: '919000000001', result: 'failed', reason: 'bad text 919000000001', at: new Date('2027-01-01T10:11:12.345Z'),
            fields: [['why', 'health']],
        });
        expect(line).toBe(`acct-event kind=connect at=2027-01-01T10:11:12Z pool=promote acct=${ID} m=••••0001 result=failed reason=bad_text_# why=health`);
        expect(formatAcctEvent({ kind: 'join', mobile: '919000000002', result: 'none' })).toMatch(/pool=- acct=- m=••••0002 result=none reason=-$/);
        expect(acctToken('')).toBe('-');
    });

    it('errorCodeToken keeps the code, never the text', () => {
        expect(errorCodeToken(new Error('401: SESSION_REVOKED (caused by users.GetUsers) for 919000000003'))).toBe('SESSION_REVOKED');
        expect(errorCodeToken(Object.assign(new Error('A wait of 30 seconds is required'), { name: 'FloodWaitError', seconds: 30 }))).toBe('FLOOD_WAIT');
        expect(errorCodeToken(new Error('getMe TimeOut for 919000000003'))).toBe('TIMEOUT');
        expect(errorCodeToken(new Error('something odd 919000000003'))).toBe('error');
        expect(errorCodeToken(null)).toBe('-');
    });

    it('emit never throws; the mobile map is bounded', () => {
        throwingLogger();
        expect(() => emitAcctEvent({ kind: 'lost', mobile: '919000000004', result: 'inactive' })).not.toThrow();
        for (let i = 0; i < 5100; i++) rememberAcct(`91800${String(i).padStart(7, '0')}`, 'buffer', ID);
        expect(acctMapSize()).toBe(5000);
    });
});

describe('kind=lost (updateStatus)', () => {
    it('a real change to inactive prints one line with reason code, last connect, last step and age', async () => {
        const service = new AcctTestService('buffer');
        service.stored = {
            _id: ID, warmupPhase: 'growing', enrolledAt: new Date(Date.now() - 10 * 86_400_000 - 1000),
            lastConnectedAt: new Date('2026-12-30T01:00:00Z'), lastChecked: new Date('2026-12-31T02:03:04Z'),
            lastUpdateAttempt: new Date('2026-12-29T00:00:00Z'),
        };
        await service.updateStatus('919000000011', 'inactive', '[DEAD] USER_DEACTIVATED_BAN');
        expect(kindLines('lost')).toEqual([expect.stringMatching(
            new RegExp(`^acct-event kind=lost at=\\S+ pool=buffer acct=${ID} m=••••0011 result=inactive reason=deactivated_user lastConnect=2026-12-31T02:03:04Z lastStep=growing lastStepAt=2026-12-29T00:00:00Z ageDays=10$`),
        )]);
        expectClean(['919000000011']);
    });

    it('no line for a repeat (already inactive) or for active', async () => {
        const service = new AcctTestService('promote');
        service.beforeStatus = 'inactive';
        await service.updateStatus('919000000012', 'inactive', 'User expired');
        service.beforeStatus = 'inactive';
        await service.updateStatus('919000000012', 'active');
        expect(kindLines('lost')).toEqual([]);
    });

    it('a throwing logger does not change the updateStatus result', async () => {
        throwingLogger();
        const service = new AcctTestService('buffer');
        const out = await service.updateStatus('919000000013', 'inactive', 'SESSION_REVOKED');
        expect(out).toEqual(expect.objectContaining({ mobile: '919000000013', status: 'inactive' }));
    });
});

describe('kind=step (processClient)', () => {
    const doc = (extra: Record<string, unknown> = {}) => ({
        _id: ID, mobile: '919000000021', warmupPhase: WarmupPhase.SETTLING, enrolledAt: new Date(Date.now() - 3 * 86_400_000 - 1000),
        failedUpdateAttempts: 1, lastUpdateFailure: new Date(), ...extra,
    }) as any;
    const plan = { action: 'set_privacy', phase: WarmupPhase.SETTLING } as any;

    it('ok, with step, phase, age and try', async () => {
        const service = new AcctTestService('promote');
        jest.spyOn(service as any, 'updatePrivacySettings').mockResolvedValue(1);
        const out = await service.processClient(doc(), {} as any, plan);
        expect(out).toEqual({ updateCount: 1, updateSummary: 'set_privacy' });
        expect(kindLines('step')).toEqual([expect.stringMatching(
            new RegExp(`pool=promote acct=${ID} m=••••0021 result=ok reason=- step=set_privacy phase=settling ageDays=3 try=2$`),
        )]);
        expectClean(['919000000021']);
    });

    it('failed inside the step: the code from its own catch (handleError)', async () => {
        const service = new AcctTestService('buffer');
        jest.spyOn(service as any, 'updatePrivacySettings').mockImplementation(async function (this: any, d: any) {
            this.handleError(new Error('420: FLOOD_WAIT_300 (caused by account.SetPrivacy)'), 'Error updating privacy', d.mobile);
            return 0;
        });
        const out = await service.processClient(doc(), {} as any, plan);
        expect(out).toEqual({ updateCount: 0, updateSummary: null });
        expect(kindLines('step')).toEqual([expect.stringMatching(/result=failed reason=FLOOD_WAIT step=set_privacy /)]);
        expect((service as any).stepErrorCodes.size).toBe(0);
    });

    it('failed by a throw: processClient catch, same result as before', async () => {
        const service = new AcctTestService('buffer');
        jest.spyOn(service as any, 'updatePrivacySettings').mockRejectedValue(new Error('500: RPC_CALL_FAIL for 919000000021'));
        const out = await service.processClient(doc(), {} as any, plan);
        expect(out).toEqual({ updateCount: 0 });
        expect(kindLines('step')).toEqual([expect.stringMatching(/result=failed reason=RPC_CALL_FAIL step=set_privacy /)]);
        expectClean(['919000000021']);
    });

    it('set_2fa failed in its own catch: that code, first code wins over later handleError calls', async () => {
        const service = new AcctTestService('promote');
        jest.spyOn(service as any, 'set2fa').mockImplementation(async function (this: any, d: any) {
            this.handleError(new Error('400: PASSWORD_HASH_INVALID (caused by account.UpdatePasswordSettings)'), 'Error setting 2FA', d.mobile);
            this.handleError(new Error('500: RPC_CALL_FAIL'), 'cleanup', d.mobile);
            return 0;
        });
        const out = await service.processClient(doc(), {} as any, { action: 'set_2fa', phase: WarmupPhase.SETTLING } as any);
        expect(out).toEqual({ updateCount: 0, updateSummary: null });
        expect(kindLines('step')).toEqual([expect.stringMatching(/pool=promote .* result=failed reason=PASSWORD_HASH_INVALID step=set_2fa phase=settling ageDays=3 try=2$/)]);
        expect((service as any).stepErrorCodes.size).toBe(0);
    });

    it('a throw out of the step propagates, clears the running mark and prints no line', async () => {
        const service = new AcctTestService('buffer');
        jest.spyOn(service as any, 'updatePrivacySettings').mockRejectedValue(new Error('SESSION_REVOKED'));
        jest.spyOn(service as any, 'buildPermanentAccountReason').mockRejectedValue(new Error('reason lookup down'));
        await expect(service.processClient(doc(), {} as any, plan)).rejects.toThrow('reason lookup down');
        expect((service as any).stepErrorCodes.size).toBe(0);
        expect(kindLines('step')).toEqual([]);
    });

    it('join_channels prints nothing', async () => {
        const service = new AcctTestService('buffer');
        await service.processClient(doc({ warmupPhase: WarmupPhase.GROWING }), {} as any, { action: 'join_channels', phase: WarmupPhase.GROWING } as any);
        expect(kindLines('step')).toEqual([]);
    });

    it('advance_to_ready prints ok; wait prints nothing', async () => {
        const service = new AcctTestService('buffer');
        await service.processClient(doc({ warmupPhase: WarmupPhase.MATURING }), {} as any, { action: 'advance_to_ready', phase: WarmupPhase.READY } as any);
        await service.processClient(doc(), {} as any, { action: 'wait', phase: WarmupPhase.SETTLING } as any);
        expect(kindLines('step')).toEqual([expect.stringMatching(/result=ok reason=- step=advance_to_ready phase=ready /)]);
    });

    it('a throwing logger does not change the result or the catch path', async () => {
        throwingLogger();
        const service = new AcctTestService('buffer');
        jest.spyOn(service as any, 'updatePrivacySettings').mockRejectedValueOnce(new Error('RPC_CALL_FAIL')).mockResolvedValueOnce(1);
        await expect(service.processClient(doc(), {} as any, plan)).resolves.toEqual({ updateCount: 0 });
        await expect(service.processClient(doc(), {} as any, plan)).resolves.toEqual({ updateCount: 1, updateSummary: 'set_privacy' });
    });
});

describe('kind=backup (createDistinctSessionString)', () => {
    const call = (service: AcctTestService, forbidden: string[] = []) =>
        (service as any).createDistinctSessionString('919000000031', forbidden, 2, 'rotate_session');

    it('created, duplicate and failed, one line per call with path and tries', async () => {
        const service = new AcctTestService('buffer');
        rememberAcct('919000000031', 'buffer', ID);
        service.telegram.createNewSession.mockResolvedValueOnce('fresh-key');
        await expect(call(service)).resolves.toBe('fresh-key');
        service.telegram.createNewSession.mockResolvedValue('old-key');
        await expect(call(service, ['old-key'])).resolves.toBeNull();
        service.telegram.createNewSession.mockRejectedValueOnce(new Error('400: PHONE_CODE_INVALID for 919000000031'));
        await expect(call(service)).rejects.toThrow('PHONE_CODE_INVALID');
        expect(kindLines('backup').map((l) => l.replace(/ at=\S+/, ''))).toEqual([
            `acct-event kind=backup pool=buffer acct=${ID} m=••••0031 result=created reason=- path=rotate_session tries=1`,
            `acct-event kind=backup pool=buffer acct=${ID} m=••••0031 result=duplicate reason=- path=rotate_session tries=2`,
            `acct-event kind=backup pool=buffer acct=${ID} m=••••0031 result=failed reason=PHONE_CODE_INVALID path=rotate_session tries=1`,
        ]);
        expectClean(['919000000031']);
    });

    it('a throwing logger does not change the return or the throw', async () => {
        throwingLogger();
        const service = new AcctTestService('buffer');
        service.telegram.createNewSession.mockResolvedValueOnce('fresh-key').mockRejectedValueOnce(new Error('PHONE_CODE_INVALID'));
        await expect(call(service)).resolves.toBe('fresh-key');
        await expect(call(service)).rejects.toThrow('PHONE_CODE_INVALID');
    });
});

describe('kind=join (processJoinChannelSequentially)', () => {
    const ch = (n: number) => ({ channelId: `c${n}`, username: `ch${n}`, canSendMsgs: true, participantsCount: 5000 }) as any;
    function setup(service: AcctTestService, mobiles: Record<string, any[]>) {
        jest.spyOn(service as any, 'readRoundSupplyHealth').mockResolvedValue(new Map());
        jest.spyOn(service as any, 'isJoinableChannelCandidate').mockReturnValue(true);
        jest.spyOn(service as any, 'createTimeout').mockImplementation(() => 1 as any);
        // The organic interleave (random, every 2-3 joins) connects: keep it off Telegram and non-fatal.
        jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('no telegram in tests'));
        for (const [m, list] of Object.entries(mobiles)) (service as any).joinChannelMap.set(m, list);
    }

    it('ok, partial and failed turns, one line each, with pool and acct from the queued doc', async () => {
        const service = new AcctTestService('promote');
        (service as any).queueForTurn({ mobile: '919000000041', _id: ID });
        setup(service, { '919000000041': [ch(1), ch(2)], '919000000042': [ch(3), ch(4)], '919000000043': [ch(5)] });
        service.telegram.tryJoiningChannel.mockImplementation(async (mobile: string, c: any) => {
            if (mobile === '919000000042' && c.channelId === 'c4') throw new Error('500: RPC_CALL_FAIL for 919000000042');
            if (mobile === '919000000043') throw new Error('400: USER_BANNED_IN_CHANNEL');
        });
        await (service as any).processJoinChannelSequentially();
        const byMobile = (end: string) => kindLines('join').filter((l) => l.includes(`m=••••${end} `)).map((l) => l.replace(/ at=\S+/, ''));
        expect(byMobile('0041')).toEqual([`acct-event kind=join pool=promote acct=${ID} m=••••0041 result=ok reason=- joined=2 requested=0 failed=0 left=0 supply=false`]);
        expect(byMobile('0042')).toEqual(['acct-event kind=join pool=promote acct=- m=••••0042 result=partial reason=RPC_CALL_FAIL joined=1 requested=0 failed=1 left=1 supply=false']);
        expect(byMobile('0043')).toEqual(['acct-event kind=join pool=promote acct=- m=••••0043 result=failed reason=USER_BANNED_IN_CHANNEL joined=0 requested=0 failed=1 left=1 supply=false']);
        expect(kindLines('join')).toHaveLength(3);
        expectClean(['919000000041', '919000000042', '919000000043']);
    });

    it('a throwing logger does not stop the round', async () => {
        throwingLogger();
        const service = new AcctTestService('buffer');
        setup(service, { '919000000044': [ch(1)], '919000000045': [ch(2)] });
        await expect((service as any).processJoinChannelSequentially()).resolves.toBeUndefined();
        expect(service.telegram.tryJoiningChannel).toHaveBeenCalledTimes(2);
    });
});
