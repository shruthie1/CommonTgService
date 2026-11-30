jest.mock('telegram/Helpers', () => ({
  ...jest.requireActual('telegram/Helpers'),
  sleep: jest.fn(async () => undefined),
}));

import { AccountMaintenanceService } from './account-maintenance.service';
import { connectionManager } from '../../components';
import { Api } from 'telegram';
import * as authOps from '../../components/Telegram/manager/auth-operations';
import * as tgConfig from '../../components/Telegram/utils/tg-config';

describe('AccountMaintenanceService lifecycle ownership', () => {
  function createService() {
    const usersService = {
      executeQuery: jest.fn().mockResolvedValue([]),
    };
    const bufferClientService = {
      findAll: jest.fn().mockResolvedValue([{ mobile: '10000000001' }]),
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
    );
    return { service, usersService, channelsService, activeChannelsService, bufferClientService, promoteClientService };
  }

  it('raw users keep the age tiers and exclude pool mobiles; pool mobiles get a flat 7-day branch', async () => {
    const { service, usersService } = createService();

    await service.processEligibleUsers(400, 0);

    const [query, sort, fetch, skip] = usersService.executeQuery.mock.calls[0];
    expect(sort).toEqual({ mobile: 1, updatedAt: -1, _id: 1 });
    expect([fetch, skip]).toEqual([2000, 0]);
    expect(query.expired).toBe(false);
    expect(query.updatedAt.$lt).toBeInstanceOf(Date);
    const [raw, pool] = query.$or;
    expect(raw.mobile).toEqual({ $nin: ['10000000001', '10000000002'] });
    expect(raw.$or).toHaveLength(3);
    // Guard 2: no createdAt tier on the pool branch; the top-level updatedAt < 7 days ago is its only cadence.
    expect(pool).toEqual({ mobile: { $in: ['10000000001', '10000000002'] }, session: { $nin: ['', null] } });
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

  // Owner 2026-11-30: "remove pool filter from it". The users job is the backup keepalive for pool mobiles.
  describe('pool backup keepalive', () => {
    const POOL_M = '10000000001';
    const rpc = (code: string) => Object.assign(new Error(code), { errorMessage: code });

    function poolSetup(rows: any[], opts: { touch?: (m: string, s: string) => Promise<boolean>; hasClient?: boolean } = {}) {
      const ctx = createService();
      (ctx.bufferClientService.findAll as jest.Mock).mockResolvedValue([{ mobile: POOL_M, session: 'pool-key' }]);
      (ctx.promoteClientService.findAll as jest.Mock).mockResolvedValue([]);
      ctx.usersService.executeQuery.mockResolvedValue(rows);
      const users = Object.assign(ctx.usersService, {
        updateByFilter: jest.fn().mockResolvedValue(1),
        expireSessionRow: jest.fn().mockResolvedValue(1),
        delete: jest.fn(),
        expireAccount: jest.fn(),
      });
      const schedule = jest.fn();
      const touch = jest.fn(opts.touch ?? (async () => true));
      Object.assign(ctx.bufferClientService as any, { scheduleBackupRecreate: schedule, touchBackupKey: touch });
      const getClient = jest.spyOn(connectionManager, 'getClient');
      jest.spyOn(connectionManager, 'hasClient').mockReturnValue(opts.hasClient ?? false);
      jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue(undefined as any);
      return { ...ctx, users, schedule, touch, getClient };
    }
    afterEach(() => jest.restoreAllMocks());

    it('guard 1: rows holding the pool key are excluded in the query (before the limit) and never connected', async () => {
      const { service, usersService, touch } = poolSetup([{ mobile: POOL_M, tgId: '77', session: 'pool-key' }]);
      await service.processEligibleUsers(400, 0);
      const pool = usersService.executeQuery.mock.calls[0][0].$or[1];
      expect(pool.session).toEqual({ $nin: ['pool-key', '', null] });
      expect(touch).not.toHaveBeenCalled();

      const second = poolSetup([
        { mobile: POOL_M, tgId: '77', session: 'pool-key' },
        { mobile: POOL_M, tgId: '77', session: 'backup-key' },
      ]);
      await second.service.processEligibleUsers(400, 0);
      expect(second.touch).toHaveBeenCalledTimes(1);
      expect(second.touch).toHaveBeenCalledWith(POOL_M, 'backup-key');
    });

    it('guard 3 + 5: one standalone touch of the users key; no connection manager, no presence change', async () => {
      const { service, touch, users, getClient } = poolSetup([{ mobile: POOL_M, tgId: '77', session: 'backup-key' }]);
      await service.processEligibleUsers(400, 0);
      expect(touch).toHaveBeenCalledTimes(1);
      expect(touch.mock.calls.every((c: any[]) => c[1] !== 'pool-key')).toBe(true);
      // The connection manager (default users[0] connect, UpdateStatus, retire cascade) is never used for a pool mobile.
      expect(getClient).not.toHaveBeenCalled();
      // Only that row is stamped (its updatedAt is the 7-day cadence).
      expect(users.updateByFilter).toHaveBeenCalledWith({ tgId: '77', session: 'backup-key' }, expect.objectContaining({ maintenanceFailures: 0 }));
    });

    it.each(['AUTH_KEY_UNREGISTERED', 'SESSION_EXPIRED', 'AUTH_KEY_INVALID', 'SESSION_REVOKED'])(
      'guard 4: %s expires that users row only and queues a fresh backup; no delete, no cascade', async (code) => {
        const { service, users, schedule } = poolSetup(
          [{ mobile: POOL_M, tgId: '77', session: 'backup-key' }],
          { touch: async () => { throw rpc(code); } },
        );
        await service.processEligibleUsers(400, 0);
        expect(users.expireSessionRow).toHaveBeenCalledWith(POOL_M, 'backup-key', expect.stringContaining(code));
        expect(schedule).toHaveBeenCalledWith(POOL_M, 'backup-key', 'pool-key');
        expect(users.delete).not.toHaveBeenCalled();
        expect(users.expireAccount).not.toHaveBeenCalled();
      });

    it('guard 4: even an account-wide code on the backup never reaches the pool row', async () => {
      const { service, users } = poolSetup(
        [{ mobile: POOL_M, tgId: '77', session: 'backup-key' }],
        { touch: async () => { throw rpc('USER_DEACTIVATED_BAN'); } },
      );
      await service.processEligibleUsers(400, 0);
      expect(users.expireSessionRow).toHaveBeenCalledTimes(1);
      expect(users.delete).not.toHaveBeenCalled();
      expect(users.expireAccount).not.toHaveBeenCalled();
    });

    it.each(['FLOOD_WAIT_30', 'AUTH_KEY_DUPLICATED'])('%s backs off like any user; nothing expired', async (code) => {
      const { service, users, schedule } = poolSetup(
        [{ mobile: POOL_M, tgId: '77', session: 'backup-key' }],
        { touch: async () => { throw rpc(code); } },
      );
      await service.processEligibleUsers(400, 0);
      expect(users.expireSessionRow).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
      expect(users.updateByFilter).toHaveBeenCalledWith({ tgId: '77' }, expect.objectContaining({ maintenanceFailures: 1 }));
    });

    it('a client already open on the mobile: skipped, never unregistered', async () => {
      const { service, touch } = poolSetup([{ mobile: POOL_M, tgId: '77', session: 'backup-key' }], { hasClient: true });
      await service.processEligibleUsers(400, 0);
      expect(touch).not.toHaveBeenCalled();
      expect(connectionManager.unregisterClient).not.toHaveBeenCalled();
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
        getSelfMSgsInfo: jest.fn().mockResolvedValue({ total: 3, ownPhotoCount: 0, movieCount: 0, otherPhotoCount: 0, otherVideoCount: 0, ownVideoCount: 0 }),
        getDialogs: jest.fn().mockResolvedValue(dialogs),
        getContacts: jest.fn().mockResolvedValue({ savedCount: 4 }),
        hasPassword: jest.fn().mockResolvedValue(true),
        getCallLogStats: jest.fn().mockResolvedValue(null),
        setOnlineStatus: jest.fn().mockResolvedValue(undefined),
        client: { sendMessage: jest.fn().mockResolvedValue(undefined) },
        ...overrides,
      };
    }

    function setup(manager: any) {
      const { service } = createService();
      const usersService = { updateByFilter: jest.fn().mockResolvedValue(1), delete: jest.fn() };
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

      expect(manager.setOnlineStatus).toHaveBeenCalledTimes(1);
      expect(manager.client.sendMessage).not.toHaveBeenCalled();
      expect(usersService.updateByFilter).toHaveBeenCalledWith(
        { tgId: '99' },
        expect.objectContaining({ lastActive: '2026-10-19', totalChats: 7, contacts: 4, twoFA: true, msgs: 3 }),
      );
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
});
