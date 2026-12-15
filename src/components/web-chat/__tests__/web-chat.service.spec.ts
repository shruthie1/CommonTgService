import { BadRequestException } from '@nestjs/common';
import { WebChatService } from '../web-chat.service';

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

  describe('getState', () => {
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
            paidUtrs: [],
            paidImageHashes: [],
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
      expect(update.$set).toEqual({ lastSeenAt: expect.any(Date) });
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
        paidUtrs: [],
        paidImageHashes: [],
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
          callCredits: { $gt: 0 },
        },
        {
          $inc: { callCredits: -1 },
          $set: { lastSeenAt: expect.any(Date) },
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
});
