jest.mock('telegram/Helpers', () => ({
  ...jest.requireActual('telegram/Helpers'),
  sleep: jest.fn(async () => undefined),
}));

import { AccountMaintenanceService } from './account-maintenance.service';
import { connectionManager } from '../../components';
import { Api } from 'telegram';
import * as authOps from '../../components/Telegram/manager/auth-operations';
import * as tgConfig from '../../components/Telegram/utils/tg-config';
import { authTtlFresh } from '../../components/shared/auth-ttl';

describe('AccountMaintenanceService lifecycle ownership', () => {
  beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(new Date('2026-12-14T00:00:00Z')); });
  afterEach(() => jest.useRealTimers());
  function createService() {
    const usersService = {
      executeQuery: jest.fn().mockResolvedValue([]),
    };
    const bufferClientService = {
      findAll: jest.fn().mockResolvedValue([{ mobile: '10000000001' }]),
      channelOwnerExclusion: jest.fn().mockResolvedValue([]),
    };
    const promoteClientService = {
      findAll: jest.fn().mockResolvedValue([
        { mobile: '10000000002' },
        { mobile: '10000000001' },
      ]),
      checkPromoteClients: jest.fn(),
      rotateReadyPromoteClients: jest.fn(),
      joinchannelForPromoteClients: jest.fn(),
      updateInfo: jest.fn(),
    };
    const channelsService = {
      createMultiple: jest.fn().mockResolvedValue('ok'),
      findExistingChannelIds: jest.fn().mockResolvedValue([]),
    };
    const activeChannelsService = {
      createMultiple: jest.fn().mockResolvedValue('ok'),
      findExistingChannelIds: jest.fn().mockResolvedValue([]),
    };
    const service = new AccountMaintenanceService(
      usersService as any,
      channelsService as any,
      activeChannelsService as any,
      bufferClientService as any,
      promoteClientService as any,
      { engageRandomChannel: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { service, usersService, channelsService, activeChannelsService, bufferClientService, promoteClientService };
  }

  it('raw users keep the age tiers; pool mobiles are excluded (hotfix 2026-11-30, no pool branch)', async () => {
    const { service, usersService } = createService();

    await service.processEligibleUsers(400, 0);

    const [query, sort, fetch, skip] = usersService.executeQuery.mock.calls[0];
    expect(sort).toEqual({ mobile: 1, updatedAt: -1, _id: 1 });
    expect([fetch, skip]).toEqual([2000, 0]);
    expect(query.expired).toBe(false);
    expect(query.mobile).toEqual({ $nin: ['10000000001', '10000000002'] });
    expect(query.$or).toHaveLength(4);
    expect(query.$or[0]).toEqual({
      createdAt: { $gt: expect.any(Date) },
      sessionConfirmed: true,
      maintenanceAt: { $exists: false },
    });
    expect(query.$or[1].updatedAt.$lt).toBeInstanceOf(Date);
    expect(JSON.stringify(query)).not.toContain('$in');
  });

  it('does not trigger a promote join after a raw-user processing run', async () => {
    const { service, promoteClientService } = createService();

    await service.processEligibleUsers(400, 0);

    expect(promoteClientService.joinchannelForPromoteClients).not.toHaveBeenCalled();
  });

  it('persists new sendable channels and reconciles known unsendable channels only in their existing collection', async () => {
    const { service, channelsService, activeChannelsService } = createService();
    channelsService.findExistingChannelIds.mockResolvedValue(['2']);
    activeChannelsService.findExistingChannelIds.mockResolvedValue(['3']);
    const dialog = (id: string, overrides: Record<string, unknown> = {}) => ({
      isChannel: true,
      isGroup: false,
      entity: {
        id,
        title: 'adult chat',
        participantsCount: 100,
        broadcast: false,
        megagroup: true,
        ...overrides,
      },
    });

    await (service as any).persistDiscoveredChannels([
      dialog('1'),
      dialog('2', { restricted: true }),
      dialog('3', { left: true }),
      dialog('4', { private: true }),
      dialog('5', { forbidden: true }),
      dialog('6', { defaultBannedRights: { sendMessages: false, sendPlain: true } }),
      dialog('7', { broadcast: true }),
    ]);

    expect(channelsService.createMultiple).toHaveBeenCalledWith([
      expect.objectContaining({ channelId: '1', canSendMsgs: true, private: false }),
      expect.objectContaining({ channelId: '2', canSendMsgs: false }),
    ]);
    // '3' (left) and '4' (private) are this account's access only: never written to the shared pool.
    expect(activeChannelsService.createMultiple).toHaveBeenCalledWith([
      expect.objectContaining({ channelId: '1', canSendMsgs: true }),
    ]);
    const persisted = activeChannelsService.createMultiple.mock.calls[0][0][0];
    expect(persisted).toHaveProperty('private', false);
    expect(persisted).toHaveProperty('forbidden', false);
  });

  // Hotfix 2026-11-30: ums-test touched pool backups while CMS / UMS connected the same users[0].session
  // (AUTH_KEY_DUPLICATED). The pool exclusion is restored: a pool mobile is never selected or connected here.
  describe('pool mobiles are never connected', () => {
    const POOL_M = '10000000001';
    afterEach(() => jest.restoreAllMocks());

    it('a pool mobile row that slips through the query is dropped; raw users still run', async () => {
      const ctx = createService();
      (ctx.bufferClientService.findAll as jest.Mock).mockResolvedValue([{ mobile: POOL_M, session: 'pool-key' }]);
      (ctx.promoteClientService.findAll as jest.Mock).mockResolvedValue([]);
      ctx.usersService.executeQuery.mockResolvedValue([
        { mobile: POOL_M, tgId: '77', session: 'backup-key' },
        { mobile: '10000000009', tgId: '99', session: 'raw-key' },
      ]);
      const touch = jest.fn(async () => true);
      Object.assign(ctx.bufferClientService as any, { touchBackupKey: touch });
      const update = jest.spyOn(ctx.service as any, 'updateUser').mockResolvedValue(undefined);
      await ctx.service.processEligibleUsers(400, 0);
      expect(touch).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0][0]).toMatchObject({ mobile: '10000000009' });
      expect(ctx.usersService.executeQuery.mock.calls[0][0].mobile).toEqual({ $nin: [POOL_M] });
    });
  });

  describe('updateUser online presence', () => {
    function makeManager(overrides: Record<string, unknown> = {}) {
      const dialogs: any = [];
      dialogs.total = 7;
      return {
        getLastActiveTime: jest.fn().mockResolvedValue('2026-10-19'),
        getLastForeignActiveDate: jest.fn().mockResolvedValue('2026-10-19'),
        getMe: jest.fn().mockResolvedValue({ phone: '10000000009', firstName: 'A', lastName: 'B', username: 'u', id: { toString: () => '99' } }),
        getSelfMSgsInfo: jest.fn().mockResolvedValue({ total: 3, photoCount: 5, videoCount: 2, ownPhotoCount: 4, movieCount: 0, otherPhotoCount: 1, otherVideoCount: 0, ownVideoCount: 2 }),
        getDialogs: jest.fn().mockResolvedValue(dialogs),
        getDialogCounts: jest.fn().mockResolvedValue({ totalChats: 7, channels: 5, personalChats: 2, recentDialogs: dialogs }),
        // savedCount is the imported-phonebook tally (0 here); the contact list itself has 4 entries.
        getContacts: jest.fn().mockResolvedValue({ savedCount: 0, contacts: [{}, {}, {}, {}], users: [] }),
        hasPassword: jest.fn().mockResolvedValue(true),
        getCallLogStats: jest.fn().mockResolvedValue(null),
        setOnlineStatus: jest.fn().mockResolvedValue(undefined),
        setAuthorizationTTL: jest.fn().mockResolvedValue({ before: 365, outcome: 'already365' }),
        client: { sendMessage: jest.fn().mockResolvedValue(undefined) },
        ...overrides,
      };
    }

    function setup(manager: any) {
      const { service } = createService();
      const usersService = { updateByFilter: jest.fn().mockResolvedValue(1), delete: jest.fn(), computeRelationshipScore: jest.fn().mockResolvedValue(undefined) };
      (service as any).usersService = usersService;
      const persist = jest.spyOn(service as any, 'persistDiscoveredChannels').mockResolvedValue(undefined);
      jest.spyOn(connectionManager, 'getClient').mockResolvedValue(manager);
      jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue(undefined as any);
      return { service, usersService, persist };
    }

    afterEach(() => jest.restoreAllMocks());

    it('marks the account online via account.UpdateStatus instead of sending "." to Saved Messages', async () => {
      const manager = makeManager();
      const { service, usersService } = setup(manager);

      await (service as any).updateUser({ mobile: '10000000009', tgId: '99' });

      expect(manager.getDialogCounts).toHaveBeenCalledTimes(1);
      expect(manager.getDialogs).not.toHaveBeenCalled();
      expect(manager.setOnlineStatus).toHaveBeenCalledTimes(1);
      expect(manager.client.sendMessage).not.toHaveBeenCalled();
      expect(usersService.updateByFilter).toHaveBeenCalledWith(
        { tgId: '99' },
        expect.objectContaining({ lastActive: '2026-10-19', totalChats: 7, contacts: 4, twoFA: true, msgs: 3 }),
      );
    });

    describe('365-day authorization TTL', () => {
      const day = 24 * 60 * 60 * 1000;
      const NOW = new Date('2026-12-23T06:00:00.000Z');
      beforeEach(() => jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] }));
      afterEach(() => jest.useRealTimers());
      // The TTL fields ride on the one refresh write: [filter, the TTL fields of that write].
      const ttlWrites = (usersService: any) =>
        usersService.updateByFilter.mock.calls
          .filter((c: any[]) => 'authTtlCheckedAt' in c[1])
          .map((c: any[]) => [c[0], Object.fromEntries(Object.entries(c[1]).filter(([k]) => k.startsWith('authTtl')))]);

      it('sets it on every account whatever its age (new sign-ups too), stores it and logs one line', async () => {
        for (const createdAt of [new Date(NOW.getTime() - 2 * day), new Date(NOW.getTime() - 40 * day), undefined]) {
          const manager = makeManager({ setAuthorizationTTL: jest.fn().mockResolvedValue({ before: 180, outcome: 'set' }) });
          const s = setup(manager);
          const log = jest.spyOn((s.service as any).logger, 'log');
          await (s.service as any).updateUser({ mobile: '10000001234', tgId: '99', createdAt });
          expect(manager.setAuthorizationTTL).toHaveBeenCalledTimes(1);
          expect(ttlWrites(s.usersService)).toEqual([[{ tgId: '99' }, { authTtlDays: 365, authTtlCheckedAt: NOW }]]);
          expect(log.mock.calls.filter((c) => String(c[0]).startsWith('[auth-ttl]')).map((c) => c[0]))
            .toEqual(['[auth-ttl] mobile=****1234 before=180 outcome=set']);
          jest.restoreAllMocks();
        }
      });

      it('post-sign-up confirm (updateConfirmedUser) makes no TTL call and stores no TTL fields', async () => {
        const manager = makeManager({ setAuthorizationTTL: jest.fn().mockResolvedValue({ before: 7, outcome: 'set' }) });
        const s = setup(manager);
        (s.usersService as any).executeQuery = jest.fn().mockResolvedValue([
          { mobile: '919999001234', tgId: '99', session: 'sess-new', createdAt: new Date(NOW.getTime() - 5 * 60 * 1000) },
        ]);
        expect(await s.service.updateConfirmedUser('sess-new')).toBe(true);
        expect(manager.setAuthorizationTTL).not.toHaveBeenCalled();
        expect(s.usersService.updateByFilter).toHaveBeenCalledTimes(1);
        expect(ttlWrites(s.usersService)).toEqual([]);
      });

      it('a too_fresh result stores the read TTL, so the next run checks again', async () => {
        const manager = makeManager({ setAuthorizationTTL: jest.fn().mockResolvedValue({ before: 183, outcome: 'too_fresh' }) });
        const s = setup(manager);
        const log = jest.spyOn((s.service as any).logger, 'log');
        await (s.service as any).updateUser({ mobile: '10000001234', tgId: '99' });
        expect(log.mock.calls.map((c) => c[0])).toContain('[auth-ttl] mobile=****1234 before=183 outcome=too_fresh');
        expect(ttlWrites(s.usersService)).toEqual([[{ tgId: '99' }, { authTtlDays: 183, authTtlCheckedAt: NOW }]]);
        expect(authTtlFresh({ authTtlDays: 183, authTtlCheckedAt: NOW }, NOW.getTime())).toBe(false);
      });

      it('skips the call while a 365 result is under 30 days old; checks again after 30 days or on another value', async () => {
        const cases: Array<[Record<string, unknown>, number]> = [
          [{ authTtlDays: 365, authTtlCheckedAt: new Date(NOW.getTime() - 29 * day) }, 0],
          [{ authTtlDays: 365, authTtlCheckedAt: new Date(NOW.getTime() - 31 * day) }, 1],
          [{ authTtlDays: 180, authTtlCheckedAt: new Date(NOW.getTime() - 1 * day) }, 1],
        ];
        for (const [stored, calls] of cases) {
          const manager = makeManager();
          const s = setup(manager);
          await (s.service as any).updateUser({ mobile: '10000001234', tgId: '99', ...stored });
          expect(manager.setAuthorizationTTL).toHaveBeenCalledTimes(calls);
          expect(ttlWrites(s.usersService)).toHaveLength(calls);
          jest.restoreAllMocks();
        }
      });

      it('a failed TTL (frozen account) is logged and stored, never retried, and never fails the refresh', async () => {
        const manager = makeManager({
          setAuthorizationTTL: jest.fn().mockResolvedValue({ before: 30, outcome: 'failed', error: 'FROZEN_METHOD_INVALID' }),
        });
        const s = setup(manager);
        const warn = jest.spyOn((s.service as any).logger, 'warn');
        await (s.service as any).updateUser({ mobile: '10000001234', tgId: '99', createdAt: new Date(NOW.getTime() - 40 * day) });
        expect(manager.setAuthorizationTTL).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls.map((c) => c[0])).toContain('[auth-ttl] mobile=****1234 before=30 outcome=failed error=FROZEN_METHOD_INVALID');
        expect(ttlWrites(s.usersService)).toEqual([[{ tgId: '99' }, { authTtlDays: 30, authTtlCheckedAt: NOW }]]);
        expect(s.persist).toHaveBeenCalled();
        expect(s.usersService.delete).not.toHaveBeenCalled();
      });

      it('a thrown TTL call is reported as failed with before=unknown and the refresh goes on', async () => {
        const manager = makeManager({ setAuthorizationTTL: jest.fn().mockRejectedValue(new Error('boom')) });
        const s = setup(manager);
        const warn = jest.spyOn((s.service as any).logger, 'warn');
        await (s.service as any).updateUser({ mobile: '10000001234', tgId: '99' });
        expect(warn.mock.calls.map((c) => c[0])).toContain('[auth-ttl] mobile=****1234 before=unknown outcome=failed error=boom');
        expect(ttlWrites(s.usersService)).toEqual([[{ tgId: '99' }, { authTtlCheckedAt: NOW }]]);
        expect(s.persist).toHaveBeenCalled();
        expect(s.usersService.delete).not.toHaveBeenCalled();
      });
    });

    it('writes full dialog counts, the contact-list size and Saved Messages photo/video totals', async () => {
      const manager = makeManager();
      const { service, usersService, persist } = setup(manager);

      await (service as any).updateUser({ mobile: '10000000009', tgId: '99' });

      expect(manager.getDialogCounts).toHaveBeenCalledTimes(1);
      expect(manager.getDialogs).not.toHaveBeenCalled();
      expect(persist).toHaveBeenCalledWith((await manager.getDialogCounts.mock.results[0].value).recentDialogs);
      expect(usersService.updateByFilter).toHaveBeenCalledWith(
        { tgId: '99' },
        expect.objectContaining({
          totalChats: 7, channels: 5, personalChats: 2, contacts: 4,
          photoCount: 5, videoCount: 2, ownPhotoCount: 4, otherPhotoCount: 1, ownVideoCount: 2, otherVideoCount: 0,
        }),
      );
    });

    it.each([
      ['getSelfMSgsInfo', ['msgs', 'photoCount', 'videoCount', 'ownPhotoCount', 'otherPhotoCount', 'movieCount', 'ownVideoCount', 'otherVideoCount']],
      ['getDialogCounts', ['totalChats', 'channels', 'personalChats']],
      ['getContacts', ['contacts']],
      ['getCallLogStats', ['calls']],
    ])('isolates %s failure and continues discovery and disconnect', async (method, fields) => {
      const manager = makeManager({ [method as string]: jest.fn().mockRejectedValue(new Error('temporary stats error')) });
      const { service, usersService, persist } = setup(manager);
      const warn = jest.spyOn((service as any).logger, 'warn');
      await (service as any).updateUser({ mobile: '10000000009', tgId: '99' });
      const write = usersService.updateByFilter.mock.calls[0][1];
      expect(write).toMatchObject({ firstName: 'A', twoFA: true, maintenanceFailures: 0 });
      for (const field of fields) expect(write).not.toHaveProperty(field);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('temporary stats error'));
      expect(manager.setOnlineStatus).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(connectionManager.unregisterClient).toHaveBeenCalledWith('10000000009');
      // Check what happens next for the fatal branch of these same fetches too.
      for (const required of [method as string, 'getMe', 'hasPassword']) {
        jest.restoreAllMocks();
        const dead = setup(makeManager({ [required]: jest.fn().mockRejectedValue(new Error('SESSION_REVOKED')) }));
        await (dead.service as any).updateUser({ mobile: '10000000009', tgId: '99' });
        expect(dead.usersService.delete).toHaveBeenCalled();
        expect(dead.usersService.updateByFilter).not.toHaveBeenCalled();
        expect(dead.persist).not.toHaveBeenCalled();
        expect(connectionManager.unregisterClient).toHaveBeenCalledWith('10000000009');
      }

    });

    it('peer deactivation from an optional fetch is not account retirement', async () => {
      const manager = makeManager({ getContacts: jest.fn().mockRejectedValue(new Error('INPUT_USER_DEACTIVATED')) });
      const { service, usersService, persist } = setup(manager);
      await (service as any).updateUser({ mobile: '10000000009', tgId: '99' });
      expect(usersService.updateByFilter.mock.calls[0][1]).toHaveProperty('msgs', 3);
      expect(usersService.updateByFilter.mock.calls[0][1]).not.toHaveProperty('contacts');
      expect(usersService.delete).not.toHaveBeenCalled();
      expect(persist).toHaveBeenCalled();
    });

    it('a failed status call does not fail the refresh or skip channel discovery', async () => {
      const manager = makeManager({ setOnlineStatus: jest.fn().mockRejectedValue(new Error('500: INTERDC_4_CALL_ERROR')) });
      const { service, usersService, persist } = setup(manager);

      await expect((service as any).updateUser({ mobile: '10000000009', tgId: '99' })).resolves.toBeUndefined();

      expect(manager.setOnlineStatus).toHaveBeenCalledTimes(1);
      expect(usersService.updateByFilter).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(usersService.delete).not.toHaveBeenCalled();
      expect(connectionManager.unregisterClient).toHaveBeenCalledWith('10000000009');
    });

    const oldCreatedAt = new Date('2026-11-04T00:00:00Z');

    it('engages after discovery and still disconnects', async () => {
      const manager = makeManager();
      const { service, persist } = setup(manager);
      const engage = (service as any).clientChannelsService.engageRandomChannel;
      await (service as any).updateUser({ mobile: '10000000009', tgId: '99', createdAt: oldCreatedAt });
      expect(engage).toHaveBeenCalledWith(manager.client, '99', expect.objectContaining({ reason: 'pending' }), true);
      expect(persist.mock.invocationCallOrder[0]).toBeLessThan(engage.mock.invocationCallOrder[0]);
      expect(connectionManager.unregisterClient).toHaveBeenCalledWith('10000000009');
    });

    it('rescored relationships on refresh only for accounts 30+ days old with a missing or 50+ day old score, capped per run', async () => {
      const day = 24 * 60 * 60 * 1000;
      const ago = (d: number) => new Date(Date.now() - d * day);
      const run = async (user: Record<string, unknown>, scoredThisRun = 0) => {
        const { service, usersService } = setup(makeManager());
        (service as any).relationshipScoresThisRun = scoredThisRun;
        await (service as any).updateUser({ mobile: '10000000009', tgId: '99', ...user });
        return usersService.computeRelationshipScore;
      };

      expect(await run({ createdAt: ago(60) })).toHaveBeenCalledWith('10000000009');                                   // never scored
      expect(await run({ createdAt: ago(60), relationships: { computedAt: ago(55) } })).toHaveBeenCalledTimes(1);      // stale
      expect(await run({ createdAt: ago(60), relationships: { computedAt: ago(40) } })).not.toHaveBeenCalled();        // fresh
      expect(await run({ createdAt: ago(10) })).not.toHaveBeenCalled();                                                 // too young
      expect(await run({ createdAt: ago(60) }, 100)).not.toHaveBeenCalled();                                           // per-run cap

      // a scoring failure does not fail the refresh
      const { service, usersService } = setup(makeManager());
      usersService.computeRelationshipScore.mockRejectedValue(new Error('boom'));
      await expect((service as any).updateUser({ mobile: '10000000009', tgId: '99', createdAt: ago(60) })).resolves.toBeUndefined();
      expect(usersService.delete).not.toHaveBeenCalled();
    });

    it('engages only when createdAt is older than 30 days; comments also need lastActive older than 30 days', async () => {
      const recentDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const recentDay = recentDate.toISOString().split('T')[0];
      const oldDay = oldCreatedAt.toISOString().split('T')[0];

      // 1. Both recent -> skip
      const m1 = makeManager({ getLastForeignActiveDate: jest.fn().mockResolvedValue(recentDay) });
      const { service: s1, usersService: u1 } = setup(m1);
      const log1 = jest.spyOn((s1 as any).logger, 'log').mockImplementation(() => undefined);
      await (s1 as any).updateUser({ mobile: '10000000009', tgId: '99', createdAt: recentDate, lastActive: recentDay });
      expect(u1.updateByFilter).toHaveBeenCalledTimes(1);
      expect((s1 as any).clientChannelsService.engageRandomChannel).not.toHaveBeenCalled();
      expect(log1.mock.calls.map(([m]) => String(m))).toContain(
        'client-channel engage channel=- acct=0009 joined=false reaction=none reason=account_too_recent post=- confirmed=- comment=off',
      );

      // 2. Old createdAt, recent lastActive -> engage for reactions only, no comment
      const m2 = makeManager({ getLastForeignActiveDate: jest.fn().mockResolvedValue(recentDay) });
      const { service: s2 } = setup(m2);
      await (s2 as any).updateUser({ mobile: '10000000009', tgId: '99', createdAt: oldCreatedAt, lastActive: recentDay });
      expect((s2 as any).clientChannelsService.engageRandomChannel).toHaveBeenCalledTimes(1);
      expect((s2 as any).clientChannelsService.engageRandomChannel.mock.calls[0][3]).toBe(false);

      // 3. Recent createdAt, old lastActive -> skip
      const m3 = makeManager({ getLastForeignActiveDate: jest.fn().mockResolvedValue(oldDay) });
      const { service: s3 } = setup(m3);
      await (s3 as any).updateUser({ mobile: '10000000009', tgId: '99', createdAt: recentDate, lastActive: oldDay });
      expect((s3 as any).clientChannelsService.engageRandomChannel).not.toHaveBeenCalled();

      // 4. Both > 30 days -> engage with comments allowed
      const m4 = makeManager({ getLastForeignActiveDate: jest.fn().mockResolvedValue(oldDay) });
      const { service: s4 } = setup(m4);
      await (s4 as any).updateUser({ mobile: '10000000009', tgId: '99', createdAt: oldCreatedAt, lastActive: oldDay });
      expect((s4 as any).clientChannelsService.engageRandomChannel).toHaveBeenCalledTimes(1);
      expect((s4 as any).clientChannelsService.engageRandomChannel.mock.calls[0][3]).toBe(true);
    });

    it('a channel failure still disconnects and allows the next user to refresh', async () => {
      const { service, usersService } = setup(makeManager());
      const engage = (service as any).clientChannelsService.engageRandomChannel;
      engage.mockRejectedValueOnce(new Error('FLOOD_WAIT_300'));
      await (service as any).updateUser({ mobile: '10000000009', tgId: '99', createdAt: oldCreatedAt });
      await (service as any).updateUser({ mobile: '10000000010', tgId: '100', createdAt: oldCreatedAt });
      expect(usersService.updateByFilter).toHaveBeenCalledTimes(2);
      expect(engage).toHaveBeenCalledTimes(2);
      expect(usersService.delete).not.toHaveBeenCalled();
      expect(connectionManager.unregisterClient).toHaveBeenNthCalledWith(1, '10000000009');
      expect(connectionManager.unregisterClient).toHaveBeenNthCalledWith(2, '10000000010');
    });

    it('logs one engage line per pick; a hidden username is a skip, not a warning', async () => {
      const { service } = setup(makeManager());
      const log = jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
      const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      const engage = (service as any).clientChannelsService.engageRandomChannel;
      engage.mockImplementationOnce(async (_c: unknown, _id: string, o: any) => Object.assign(o, {
        channel: 'divya_vc_1', joined: true, reaction: '🔥', reason: 'reacted', post: 3, confirmed: true,
      }));
      await (service as any).updateUser({ mobile: '10000000009', tgId: '99', createdAt: oldCreatedAt });
      engage.mockImplementationOnce(async (_c: unknown, _id: string, o: any) => {
        o.channel = 'keerthi_vc_1';
        throw new Error('No user has "keerthi_vc_1" as username');
      });
      await (service as any).updateUser({ mobile: '10000000010', tgId: '100', createdAt: oldCreatedAt });
      const lines = log.mock.calls.map(([m]) => String(m)).filter((m) => m.startsWith('client-channel engage'));
      expect(lines).toEqual([
        'client-channel engage channel=divya_vc_1 acct=0009 joined=true reaction=🔥 reason=reacted post=3 confirmed=yes comment=off',
        'client-channel engage channel=keerthi_vc_1 acct=0010 joined=false reaction=none reason=username_hidden post=- confirmed=- comment=off',
      ]);
      expect(warn.mock.calls.some(([m]) => /engage/i.test(String(m)))).toBe(false);
    });

    it('an engagement error logs its code on the engage line', async () => {
      const { service } = setup(makeManager());
      const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      (service as any).clientChannelsService.engageRandomChannel.mockRejectedValueOnce(Object.assign(new Error('x'), { errorMessage: 'CHANNELS_TOO_MUCH' }));
      await (service as any).updateUser({ mobile: '10000000009', tgId: '99', createdAt: oldCreatedAt });
      expect(warn.mock.calls.map(([m]) => String(m)).find((m) => m.startsWith('client-channel engage'))).toMatch(/reason=error:CHANNELS_TOO_MUCH /);
    });

    it('a session failure during engagement still follows session retirement', async () => {
      const { service, usersService } = setup(makeManager());
      (service as any).clientChannelsService.engageRandomChannel.mockRejectedValue(new Error('AUTH_KEY_UNREGISTERED'));
      await (service as any).updateUser({ mobile: '10000000009', tgId: '99', createdAt: oldCreatedAt });
      expect(usersService.delete).toHaveBeenCalled();
      expect(connectionManager.unregisterClient).toHaveBeenCalledWith('10000000009');
    });

    describe('lastActive refresh', () => {
      const today = () => new Date().toISOString().split('T')[0];
      const auth = (props: Record<string, unknown>) =>
        Object.assign(Object.create(Api.Authorization.prototype), { hash: { toString: () => 'h' }, ...props });
      // Manager whose auth methods are the real auth-operations over a fake GetAuthorizations.
      function managerWithAuths(invoke: jest.Mock) {
        const ctx: any = {
          client: { invoke },
          phoneNumber: '10000000009',
          logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
        };
        return makeManager({
          getLastActiveTime: jest.fn(() => authOps.getLastActiveTime(ctx)),
          getLastForeignActiveDate: jest.fn(() => (authOps as any).getLastForeignActiveDate(ctx)),
        });
      }
      const payload = (usersService: any) => usersService.updateByFilter.mock.calls[0][1];

      beforeEach(() => jest.spyOn(tgConfig, 'isAuthFingerprintMatch').mockReturnValue(false));

      it('keeps the stored lastActive when we hold the only session (no foreign auth)', async () => {
        const manager = managerWithAuths(jest.fn().mockResolvedValue({ authorizations: [auth({ current: true, dateActive: 5000 })] }));
        const { service, usersService } = setup(manager);
        await (service as any).updateUser({ mobile: '10000000009', tgId: '99', lastActive: '2026-01-02' });
        expect(usersService.updateByFilter).toHaveBeenCalledTimes(1);
        expect(payload(usersService)).not.toHaveProperty('lastActive');
        expect(payload(usersService)).toEqual(expect.objectContaining({ totalChats: 7, contacts: 4, twoFA: true, msgs: 3, tgId: '99' }));
      });

      it('keeps the stored lastActive when the authorization lookup fails', async () => {
        const manager = managerWithAuths(jest.fn().mockRejectedValue(new Error('500: INTERDC_4_CALL_ERROR')));
        const { service, usersService } = setup(manager);
        await (service as any).updateUser({ mobile: '10000000009', tgId: '99', lastActive: '2026-01-02' });
        expect(usersService.updateByFilter).toHaveBeenCalledTimes(1);
        expect(payload(usersService)).not.toHaveProperty('lastActive');
      });

      it('writes the real foreign-session date when one exists', async () => {
        const manager = managerWithAuths(jest.fn().mockResolvedValue({
          authorizations: [auth({ current: true, dateActive: 9_999_999_999 }), auth({ current: false, dateActive: 1_700_000_000 })],
        }));
        const { service, usersService } = setup(manager);
        await (service as any).updateUser({ mobile: '10000000009', tgId: '99', lastActive: '2026-01-02' });
        expect(payload(usersService).lastActive).toBe(new Date(1_700_000_000 * 1000).toISOString().split('T')[0]);
      });

      it('still writes today for a user with no stored lastActive and no foreign auth (unchanged)', async () => {
        const manager = managerWithAuths(jest.fn().mockResolvedValue({ authorizations: [auth({ current: true, dateActive: 5000 })] }));
        const { service, usersService } = setup(manager);
        await (service as any).updateUser({ mobile: '10000000009', tgId: '99' });
        expect(payload(usersService).lastActive).toBe(today());
      });
    });

    it('still expires the user on a permanent error (unchanged)', async () => {
      const manager = makeManager({ getMe: jest.fn().mockRejectedValue(Object.assign(new Error('401: SESSION_REVOKED'), { errorMessage: 'SESSION_REVOKED' })) });
      const { service, usersService } = setup(manager);

      await (service as any).updateUser({ mobile: '10000000009', tgId: '99' });

      expect(usersService.delete).toHaveBeenCalledWith('99', expect.stringContaining('SESSION_REVOKED'));
    });

    // Audit 2026-11-30: contains('user_deactivated') matched INPUT_USER_DEACTIVATED (a peer error) and deleted the user.
    it('INPUT_USER_DEACTIVATED is not this account dying: no delete', async () => {
      const manager = makeManager({ getContacts: jest.fn().mockRejectedValue(Object.assign(new Error('400: INPUT_USER_DEACTIVATED'), { errorMessage: 'INPUT_USER_DEACTIVATED' })) });
      const { service, usersService } = setup(manager);

      await (service as any).updateUser({ mobile: '10000000009', tgId: '99' });

      expect(usersService.delete).not.toHaveBeenCalled();
    });

    it('passes the users session that failed as evidence', async () => {
      const manager = makeManager({ getMe: jest.fn().mockRejectedValue(Object.assign(new Error('401: AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' })) });
      const { service, usersService } = setup(manager);
      jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: 'users-session-B', at: Date.now() });

      await (service as any).updateUser({ mobile: '10000000009', tgId: '99' });

      expect(usersService.delete).toHaveBeenCalledWith('99', expect.stringContaining('AUTH_KEY_UNREGISTERED'), { failedSession: 'users-session-B' });
    });
  });

  describe('updateConfirmedUser (immediate post-confirmation updateUser)', () => {
    it('registers on TgSignupService and runs updateUser for a confirmed non-pool user', async () => {
      let registered: ((s: string) => Promise<void> | void) | undefined;
      const tgSignupService = {
        setOnSessionConfirmed: jest.fn((fn: (s: string) => Promise<void> | void) => {
          registered = fn;
        }),
      };
      const usersService = {
        executeQuery: jest.fn().mockResolvedValue([{ mobile: '919999000910', tgId: '910', session: 'sess-910' }]),
      };
      const bufferClientService = {
        findAll: jest.fn().mockResolvedValue([]),
        channelOwnerExclusion: jest.fn().mockResolvedValue([]),
      };
      const promoteClientService = {
        findAll: jest.fn().mockResolvedValue([]),
      };
      const service = new AccountMaintenanceService(
        usersService as any,
        {} as any,
        {} as any,
        bufferClientService as any,
        promoteClientService as any,
        {} as any,
        tgSignupService as any,
      );
      const updateSpy = jest.spyOn(service as any, 'updateUser').mockResolvedValue(undefined);

      expect(tgSignupService.setOnSessionConfirmed).toHaveBeenCalledTimes(1);
      await registered!('sess-910');

      expect(usersService.executeQuery).toHaveBeenCalledWith(
        { session: 'sess-910', expired: false },
        { updatedAt: -1, _id: 1 },
        1,
        0,
      );
      expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({ mobile: '919999000910', tgId: '910' }), { skipAuthTtl: true });
    });

    it('skips pool mobiles, channel owners, and fails closed when owner exclusion throws', async () => {
      const usersService = {
        executeQuery: jest.fn().mockResolvedValue([{ mobile: '919999000911', tgId: '911', session: 'sess-911' }]),
      };
      const bufferClientService = {
        findAll: jest.fn().mockResolvedValue([{ mobile: '919999000911' }]),
        channelOwnerExclusion: jest.fn().mockResolvedValue([]),
      };
      const promoteClientService = {
        findAll: jest.fn().mockResolvedValue([]),
      };
      const service = new AccountMaintenanceService(
        usersService as any,
        {} as any,
        {} as any,
        bufferClientService as any,
        promoteClientService as any,
        {} as any,
      );
      const updateSpy = jest.spyOn(service as any, 'updateUser').mockResolvedValue(undefined);

      // Pool mobile skipped
      expect(await service.updateConfirmedUser('sess-911')).toBe(false);
      expect(updateSpy).not.toHaveBeenCalled();

      // Channel owner skipped
      bufferClientService.findAll.mockResolvedValue([]);
      bufferClientService.channelOwnerExclusion.mockResolvedValue(['919999000911']);
      expect(await service.updateConfirmedUser('sess-911')).toBe(false);
      expect(updateSpy).not.toHaveBeenCalled();

      // Owner lookup failure fails closed
      bufferClientService.channelOwnerExclusion.mockRejectedValue(new Error('db down'));
      expect(await service.updateConfirmedUser('sess-911')).toBe(false);
      expect(updateSpy).not.toHaveBeenCalled();
    });
  });
});
