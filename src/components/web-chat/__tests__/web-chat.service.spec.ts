import { BadRequestException } from '@nestjs/common';
import { ledgerChatIdOf, WebChatService } from '../web-chat.service';

function createQueryChain<T>(result: T) {
  return {
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(result),
  };
}

describe('WebChatService', () => {
  let service: WebChatService;
  let webChatUserModel: {
    findOne: jest.Mock;
    findOneAndUpdate: jest.Mock;
  };

  beforeEach(() => {
    webChatUserModel = {
      findOne: jest.fn().mockReturnValue(createQueryChain(null)),
      findOneAndUpdate: jest.fn().mockReturnValue(
        createQueryChain({
          webUserId: 'web-1',
          clientId: 'shruthi1',
          stage: 'chat',
          totalPaid: 0,
          highestPaid: 0,
          callCredits: 0,
        }),
      ),
    };

    service = new WebChatService(webChatUserModel as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('amendment 1: ledgerChatIdOf = telegramChatId ?? claimedChatId ?? web_<id>', () => {
    expect(ledgerChatIdOf({ webUserId: 'u-1', telegramChatId: '111222333', claimedChatId: '444555666' })).toBe('111222333');
    expect(ledgerChatIdOf({ webUserId: 'u-1', claimedChatId: '444555666' })).toBe('444555666');
    expect(ledgerChatIdOf({ webUserId: 'u-1', telegramChatId: ' ', claimedChatId: null })).toBe('web_u_1');
    expect(ledgerChatIdOf({ webUserId: 'u-1' })).toBe('web_u_1');
  });

  it('amendment 1: the public POST /web-chat/state body cannot write telegramChatId, claimedChatId, telegramLinkedAt, claimedChatIdAt or transcriptGrantedAt', async () => {
    await service.upsertState({
      webUserId: 'web-1', clientId: 'shruthi1', stage: 'chat',
      telegramChatId: '111222333', claimedChatId: '444555666', telegramLinkedAt: new Date(),
      claimedChatIdAt: new Date(), transcriptGrantedAt: new Date(),
    } as any);
    const update = JSON.stringify(webChatUserModel.findOneAndUpdate.mock.calls[0][1]);
    for (const f of ['telegramChatId', 'claimedChatId', 'telegramLinkedAt', 'claimedChatIdAt', 'transcriptGrantedAt']) {
      expect(update).not.toContain(f);
    }
    expect(update).not.toContain('111222333');
    expect(update).not.toContain('444555666');
  });

  describe('getState', () => {
    it('identity 2026-12-29: never returns the linked Telegram chat id fields (getState, upsertState, consumeCredit)', async () => {
      const linked = {
        webUserId: 'web-1', clientId: 'shruthi1', stage: 'chat', totalPaid: 50, highestPaid: 50, callCredits: 1,
        telegramChatId: '1118622422', telegramLinkedAt: new Date(), transcriptGrantedAt: new Date(),
        claimedChatId: '1118622423', claimedChatIdAt: new Date(),
      };
      webChatUserModel.findOne.mockReturnValue(createQueryChain(linked));
      webChatUserModel.findOneAndUpdate.mockReturnValue(createQueryChain(linked));
      const outs = [
        await service.getState('web-1', 'shruthi1'),
        await service.upsertState({ webUserId: 'web-1', clientId: 'shruthi1' }),
        await service.consumeCredit({ webUserId: 'web-1', clientId: 'shruthi1' }),
      ];
      for (const o of outs) {
        expect(JSON.stringify(o)).not.toContain('111862242');
        expect(o).not.toHaveProperty('claimedChatId');
        expect(o).not.toHaveProperty('claimedChatIdAt');
        expect(o).not.toHaveProperty('telegramChatId');
        expect(o).not.toHaveProperty('telegramLinkedAt');
        expect(o).not.toHaveProperty('transcriptGrantedAt');
      }
    });

    it('returns zeroed default state when user does not exist', async () => {
      const state = await service.getState(' web-1 ', 'Shruthi1');
      expect(webChatUserModel.findOne).toHaveBeenCalledWith({
        webUserId: 'web-1',
        clientId: 'shruthi1',
      });
      expect(state).toEqual({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        stage: 'chat',
        totalPaid: 0,
        highestPaid: 0,
        callCredits: 0,
        watchedVideos: [],
        blocked: false,
        linkedMobile: undefined,
      });
    });

    it('returns persisted state when user exists', async () => {
      webChatUserModel.findOne.mockReturnValue(
        createQueryChain({
          webUserId: 'web-1',
          clientId: 'shruthi1',
          stage: 'paid',
          totalPaid: 150,
          highestPaid: 100,
          callCredits: 2,
          linkedMobile: '9876543210',
        }),
      );

      const state = await service.getState('web-1', 'Shruthi1');
      expect(state).toEqual({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        stage: 'paid',
        totalPaid: 150,
        highestPaid: 100,
        callCredits: 2,
        watchedVideos: [],
        blocked: false,
        linkedMobile: '9876543210',
      });
    });

    it('rejects empty webUserId or clientId', async () => {
      await expect(service.getState('   ', 'shruthi1')).rejects.toThrow(BadRequestException);
      await expect(service.getState('web-1', '')).rejects.toThrow(BadRequestException);
    });
  });

  describe('upsertState', () => {
    it('upserts stage and linkedMobile', async () => {
      webChatUserModel.findOneAndUpdate.mockReturnValue(
        createQueryChain({
          webUserId: 'web-1',
          clientId: 'shruthi1',
          stage: 'payment_pending',
          totalPaid: 0,
          highestPaid: 0,
          callCredits: 0,
          linkedMobile: '9876543210',
        }),
      );

      const result = await service.upsertState({
        webUserId: 'web-1',
        clientId: 'Shruthi1',
        stage: 'payment_pending',
        linkedMobile: '9876543210',
      });

      expect(webChatUserModel.findOneAndUpdate).toHaveBeenCalledWith(
        { webUserId: 'web-1', clientId: 'shruthi1' },
        {
          $set: {
            webChatId: 'web_web_1',
            lastSeenAt: expect.any(Date),
            stage: 'payment_pending',
            linkedMobile: '9876543210',
          },
          $setOnInsert: {
            webUserId: 'web-1',
            clientId: 'shruthi1',
            totalPaid: 0,
            highestPaid: 0,
            callCredits: 0,
            watchedVideos: [],
          },
        },
        { upsert: true, returnDocument: 'after', lean: true },
      );
      expect(result.stage).toBe('payment_pending');
      expect(result.linkedMobile).toBe('9876543210');
    });

    it('sets default stage only on insert when stage is omitted', async () => {
      await service.upsertState({
        webUserId: 'web-1',
        clientId: 'shruthi1',
      });

      const [, update] = webChatUserModel.findOneAndUpdate.mock.calls[0];
      expect(update.$set).toEqual({ webChatId: 'web_web_1', lastSeenAt: expect.any(Date) });
      expect(update.$setOnInsert.stage).toBe('chat');
    });

    it('cannot tamper with callCredits, totalPaid, highestPaid, paidUtrs, or paidImageHashes', async () => {
      webChatUserModel.findOneAndUpdate.mockReturnValue(
        createQueryChain({
          webUserId: 'web-1',
          clientId: 'shruthi1',
          stage: 'chat',
          totalPaid: 100,
          highestPaid: 100,
          callCredits: 1,
        }),
      );

      const tamperedPayload = {
        webUserId: 'web-1',
        clientId: 'shruthi1',
        stage: 'chat',
        callCredits: 999,
        totalPaid: 50000,
        highestPaid: 50000,
        paidUtrs: ['435198765432'],
        paidImageHashes: ['deadbeef'],
      } as any;

      const result = await service.upsertState(tamperedPayload);

      const [, update] = webChatUserModel.findOneAndUpdate.mock.calls[0];
      expect(update.$set).not.toHaveProperty('callCredits');
      expect(update.$set).not.toHaveProperty('totalPaid');
      expect(update.$set).not.toHaveProperty('highestPaid');
      expect(update.$set).not.toHaveProperty('paidUtrs');
      expect(update.$set).not.toHaveProperty('paidImageHashes');
      expect(update.$inc).toBeUndefined();
      expect(update.$setOnInsert).toEqual({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        totalPaid: 0,
        highestPaid: 0,
        callCredits: 0,
        watchedVideos: [],
      });
      expect(result.callCredits).toBe(1);
      expect(result.totalPaid).toBe(100);
      expect(result.highestPaid).toBe(100);
    });

    it('merges sanitized positive-integer watchedVideos via $addToSet without touching financial fields', async () => {
      webChatUserModel.findOneAndUpdate.mockReturnValue(
        createQueryChain({
          webUserId: 'web-1',
          clientId: 'arpitha1',
          stage: 'paid',
          totalPaid: 50,
          highestPaid: 50,
          callCredits: 0,
          watchedVideos: [1, 2],
        }),
      );

      const result = await service.upsertState({
        webUserId: 'web-1',
        clientId: 'Arpitha1',
        watchedVideos: [1, 2, -5, 0, 1, 2.5, NaN],
      });

      const [, update] = webChatUserModel.findOneAndUpdate.mock.calls[0];
      expect(update.$addToSet).toEqual({ watchedVideos: { $each: [1, 2] } });
      expect(update.$setOnInsert).not.toHaveProperty('watchedVideos');
      expect(result.watchedVideos).toEqual([1, 2]);
    });

    it('rejects empty webUserId or clientId', async () => {
      await expect(
        service.upsertState({ webUserId: '', clientId: 'shruthi1' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.upsertState({ webUserId: 'web-1', clientId: '   ' }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('consumeCredit', () => {
    it('atomically decrements callCredits when user has available credits', async () => {
      webChatUserModel.findOneAndUpdate.mockReturnValue(
        createQueryChain({
          webUserId: 'web-1',
          clientId: 'shruthi1',
          callCredits: 1,
        }),
      );

      const res = await service.consumeCredit({
        webUserId: 'web-1',
        clientId: 'Shruthi1',
      });

      expect(res).toEqual({ ok: true, callCredits: 1 });
      expect(webChatUserModel.findOneAndUpdate).toHaveBeenCalledWith(
        {
          webUserId: 'web-1',
          clientId: 'shruthi1',
          blocked: { $ne: true },
          callCredits: { $gt: 0 },
        },
        {
          $inc: { callCredits: -1 },
          $set: { lastSeenAt: expect.any(Date) },
          $min: { firstShowAt: expect.any(Date) },
        },
        { new: true, lean: true },
      );
    });

    it('returns ok: false and callCredits: 0 when user has 0 credits', async () => {
      webChatUserModel.findOneAndUpdate.mockReturnValue(createQueryChain(null));

      const res = await service.consumeCredit({
        webUserId: 'web-1',
        clientId: 'shruthi1',
      });

      expect(res).toEqual({ ok: false, callCredits: 0 });
    });

    it('rejects empty webUserId or clientId', async () => {
      await expect(
        service.consumeCredit({ webUserId: '', clientId: 'shruthi1' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.consumeCredit({ webUserId: 'web-1', clientId: '' }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('operator block / unblock / uncredit', () => {
    it('blocks a user with auditable operator entry', async () => {
      webChatUserModel.findOneAndUpdate.mockReturnValue(
        createQueryChain({
          webUserId: 'web-1',
          clientId: 'arpitha1',
          blocked: true,
          callCredits: 0,
          totalPaid: 50,
        }),
      );

      const res = await service.blockUser({
        webUserId: 'web-1',
        clientId: 'Arpitha1',
        operator: 'ops-1',
        reason: 'Confirmed fake UTR',
      });

      expect(res).toEqual({
        ok: true,
        webUserId: 'web-1',
        clientId: 'arpitha1',
        blocked: true,
        callCredits: 0,
        totalPaid: 50,
      });
      const [, update] = webChatUserModel.findOneAndUpdate.mock.calls[0];
      expect(update.$set.blocked).toBe(true);
      expect(update.$set.blockedBy).toBe('ops-1');
      expect(update.$push.auditLog.$each[0].action).toBe('block');
    });

    it('unblocks a user and resets fakeAttempts with audit entry', async () => {
      webChatUserModel.findOneAndUpdate.mockReturnValue(
        createQueryChain({
          webUserId: 'web-1',
          clientId: 'arpitha1',
          blocked: false,
          callCredits: 1,
          totalPaid: 50,
        }),
      );

      const res = await service.unblockUser({
        webUserId: 'web-1',
        clientId: 'arpitha1',
        operator: 'ops-1',
        reason: 'False positive verified',
      });

      expect(res.ok).toBe(true);
      expect(res.blocked).toBe(false);
      const [, update] = webChatUserModel.findOneAndUpdate.mock.calls[0];
      expect(update.$set.blocked).toBe(false);
      expect(update.$set.fakeAttempts).toBe(0);
      expect(update.$push.auditLog.$each[0].action).toBe('unblock');
    });

    it('uncredits atomically clamped at >= 0 with audit entry and optional block', async () => {
      webChatUserModel.findOneAndUpdate.mockReturnValue(
        createQueryChain({
          webUserId: 'web-1',
          clientId: 'arpitha1',
          webChatId: 'web_web_1',
          blocked: true,
          callCredits: 0,
          totalPaid: 0,
        }),
      );

      const res = await service.uncreditUser({
        webUserId: 'web-1',
        clientId: 'arpitha1',
        operator: 'ops-1',
        reason: 'Fraudulent receipt revoked',
        credits: 5,
        amount: 200,
        block: true,
      });

      expect(res).toEqual({
        ok: true,
        webUserId: 'web-1',
        clientId: 'arpitha1',
        blocked: true,
        callCredits: 0,
        totalPaid: 0,
      });
      const [, pipeline] = webChatUserModel.findOneAndUpdate.mock.calls[0];
      expect(Array.isArray(pipeline)).toBe(true);
      expect(pipeline[0].$set.webChatId).toBe('web_web_1');
      expect(pipeline[0].$set.callCredits).toEqual({
        $max: [0, { $subtract: [{ $ifNull: ['$callCredits', 0] }, 5] }],
      });
      expect(pipeline[0].$set.totalPaid).toEqual({
        $max: [0, { $subtract: [{ $ifNull: ['$totalPaid', 0] }, 200] }],
      });
      expect(pipeline[0].$set.blocked).toBe(true);
    });
  });
});
