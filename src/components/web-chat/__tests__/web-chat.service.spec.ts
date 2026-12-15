import { BadRequestException } from '@nestjs/common';
import {
  ExtractedReceipt,
  normalizePaymentRef,
  WebChatService,
} from '../web-chat.service';

const SAMPLE_IMAGE_BASE64 = `data:image/png;base64,${Buffer.from('fake-png-receipt-bytes').toString('base64')}`;

function createQueryChain<T>(result: T) {
  return {
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(result),
  };
}

function mockGeminiResponse(payload: ExtractedReceipt) {
  return {
    ok: true,
    status: 200,
    json: jest.fn().mockResolvedValue({
      candidates: [
        {
          content: {
            parts: [{ text: JSON.stringify(payload) }],
          },
        },
      ],
    }),
  };
}

describe('WebChatService', () => {
  let service: WebChatService;
  let webChatUserModel: {
    findOne: jest.Mock;
    findOneAndUpdate: jest.Mock;
  };
  let paymentProofModel: {
    findOne: jest.Mock;
  };
  let upiIdService: {
    findOne: jest.Mock;
  };
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.GEMINI_API_KEYS;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEYS;
    delete process.env.GROQ_API_KEY;
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GEMINI_KEY_')) {
        delete process.env[key];
      }
    }

    webChatUserModel = {
      findOne: jest.fn().mockReturnValue(createQueryChain(null)),
      findOneAndUpdate: jest.fn().mockReturnValue(
        createQueryChain({
          webUserId: 'web-1',
          clientId: 'shruthi1',
          stage: 'paid',
          totalPaid: 100,
          highestPaid: 100,
          callCredits: 1,
        }),
      ),
    };
    paymentProofModel = {
      findOne: jest.fn().mockReturnValue(createQueryChain(null)),
    };
    upiIdService = {
      findOne: jest.fn().mockResolvedValue({
        gpay: 'lakshmistores@airtel',
        ppay: 'reddygirl@airtel',
      }),
    };

    service = new WebChatService(
      webChatUserModel as any,
      paymentProofModel as any,
      upiIdService as any,
    );
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe('normalizePaymentRef', () => {
    it('accepts valid 12-digit RRN, 18-digit Paytm, and PhonePe T-refs and rejects junk', () => {
      expect(normalizePaymentRef('123456789012')).toBe('123456789012');
      expect(normalizePaymentRef('123456789012345678')).toBe('123456789012345678');
      expect(normalizePaymentRef('t2026121512345678901234')).toBe('T2026121512345678901234');
      expect(normalizePaymentRef('000000000000')).toBeNull();
      expect(normalizePaymentRef('111111111234')).toBeNull();
      expect(normalizePaymentRef('12345')).toBeNull();
    });
  });

  describe('getState & upsertState', () => {
    it('returns zeroed default state when user does not exist', async () => {
      const state = await service.getState('web-1', 'Shruthi1');
      expect(state).toEqual({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        stage: 'chat',
        totalPaid: 0,
        highestPaid: 0,
        callCredits: 0,
        linkedMobile: undefined,
      });
    });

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
        clientId: 'shruthi1',
        stage: 'payment_pending',
        linkedMobile: '9876543210',
      });

      expect(webChatUserModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(result.stage).toBe('payment_pending');
      expect(result.linkedMobile).toBe('9876543210');
    });
  });

  describe('verifyPayment', () => {
    it('accepts a valid receipt, increments credits, and masks UTR to last 4', async () => {
      process.env.GEMINI_KEY_1 = 'test-gemini-key';
      global.fetch = jest.fn().mockResolvedValue(
        mockGeminiResponse({
          isPaymentReceipt: true,
          status: 'success',
          amount: 100,
          utr: '435198765432',
          txnId: null,
          payeeUpiId: 'lakshmistores@airtel',
          payeeName: 'Lakshmi Stores',
          looksEdited: false,
        }),
      ) as any;

      webChatUserModel.findOneAndUpdate.mockReturnValue(
        createQueryChain({
          totalPaid: 150,
          highestPaid: 100,
          callCredits: 2,
        }),
      );

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
        expectedAmount: 100,
      });

      expect(res.decision).toBe('accepted');
      expect(res.unlockCall).toBe(true);
      expect(res.amount).toBe(100);
      expect(res.utrMasked).toBe('5432');
      expect(res.totalPaid).toBe(150);
      expect(res.highestPaid).toBe(100);
      expect(res.callCredits).toBe(2);
      expect(webChatUserModel.findOneAndUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          webUserId: 'web-1',
          clientId: 'shruthi1',
          paidUtrs: { $nin: ['435198765432'] },
          paidImageHashes: { $ne: expect.any(String) },
        }),
        expect.objectContaining({
          $inc: { totalPaid: 100, callCredits: 1 },
          $max: { highestPaid: 100 },
          $set: expect.objectContaining({ stage: 'paid' }),
        }),
        expect.objectContaining({ upsert: true, returnDocument: 'after', lean: true }),
      );
      expect(paymentProofModel.findOne).toHaveBeenNthCalledWith(1, {
        servedSha: expect.any(String),
      });
      expect(paymentProofModel.findOne).toHaveBeenNthCalledWith(2, {
        $or: [{ servedRefs: { $in: ['435198765432'] } }, { servedSha: expect.any(String) }],
      });
    });

    it('rejects wrong payee', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      global.fetch = jest.fn().mockResolvedValue(
        mockGeminiResponse({
          isPaymentReceipt: true,
          status: 'success',
          amount: 100,
          utr: '435198765432',
          txnId: null,
          payeeUpiId: 'stranger@ybl',
          payeeName: 'Random Merchant',
          looksEdited: false,
        }),
      ) as any;

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res.decision).toBe('wrong_payee');
      expect(res.unlockCall).toBe(false);
      expect(webChatUserModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects missing payee (both payeeUpiId and payeeName null/empty)', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      global.fetch = jest.fn().mockResolvedValue(
        mockGeminiResponse({
          isPaymentReceipt: true,
          status: 'success',
          amount: 100,
          utr: '435198765432',
          txnId: null,
          payeeUpiId: null,
          payeeName: null,
          looksEdited: false,
        }),
      ) as any;

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res.decision).toBe('unreadable');
      expect(res.unlockCall).toBe(false);
      expect(webChatUserModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects missing or invalid UTR / TxnID', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      global.fetch = jest.fn().mockResolvedValue(
        mockGeminiResponse({
          isPaymentReceipt: true,
          status: 'success',
          amount: 100,
          utr: null,
          txnId: 'invalid',
          payeeUpiId: 'lakshmistores@airtel',
          payeeName: 'Lakshmi Stores',
          looksEdited: false,
        }),
      ) as any;

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res.decision).toBe('unreadable');
      expect(res.unlockCall).toBe(false);
      expect(res.replyText).toBe(
        'I could not read the UTR / Transaction ID on that screenshot — please upload the full receipt showing the UTR number.',
      );
      expect(webChatUserModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('short-circuits duplicate imageSha256 BEFORE calling Vision API (0 fetch calls)', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      global.fetch = jest.fn() as any;

      webChatUserModel.findOne.mockReturnValueOnce(createQueryChain({ _id: 'existing-img-user' }));

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res.decision).toBe('duplicate');
      expect(res.unlockCall).toBe(false);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(webChatUserModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('short-circuits duplicate servedSha in paymentProofs BEFORE calling Vision API (0 fetch calls)', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      global.fetch = jest.fn() as any;

      paymentProofModel.findOne.mockReturnValueOnce(createQueryChain({ _id: 'existing-served-sha' }));

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res.decision).toBe('duplicate');
      expect(res.unlockCall).toBe(false);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(paymentProofModel.findOne).toHaveBeenCalledWith({ servedSha: expect.any(String) });
      expect(webChatUserModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects duplicate UTR found in webChatUsers', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      global.fetch = jest.fn().mockResolvedValue(
        mockGeminiResponse({
          isPaymentReceipt: true,
          status: 'success',
          amount: 100,
          utr: '435198765432',
          txnId: null,
          payeeUpiId: 'lakshmistores@airtel',
          payeeName: 'Lakshmi Stores',
          looksEdited: false,
        }),
      ) as any;

      webChatUserModel.findOne
        .mockReturnValueOnce(createQueryChain(null))
        .mockReturnValueOnce(createQueryChain({ _id: 'existing-web-user' }));

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res.decision).toBe('duplicate');
      expect(res.unlockCall).toBe(false);
      expect(webChatUserModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects duplicate UTR found in read-only paymentProofs using indexed servedRefs', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      global.fetch = jest.fn().mockResolvedValue(
        mockGeminiResponse({
          isPaymentReceipt: true,
          status: 'success',
          amount: 100,
          utr: '435198765432',
          txnId: null,
          payeeUpiId: 'lakshmistores@airtel',
          payeeName: 'Lakshmi Stores',
          looksEdited: false,
        }),
      ) as any;

      paymentProofModel.findOne
        .mockReturnValueOnce(createQueryChain(null))
        .mockReturnValueOnce(createQueryChain({ _id: 'existing-proof' }));

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res.decision).toBe('duplicate');
      expect(res.unlockCall).toBe(false);
      expect(paymentProofModel.findOne).toHaveBeenNthCalledWith(2, {
        $or: [{ servedRefs: { $in: ['435198765432'] } }, { servedSha: expect.any(String) }],
      });
      expect(webChatUserModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('returns duplicate when Mongo throws E11000 duplicate-key race on credit write', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      global.fetch = jest.fn().mockResolvedValue(
        mockGeminiResponse({
          isPaymentReceipt: true,
          status: 'success',
          amount: 100,
          utr: '435198765432',
          txnId: null,
          payeeUpiId: 'lakshmistores@airtel',
          payeeName: 'Lakshmi Stores',
          looksEdited: false,
        }),
      ) as any;

      const dupErr = Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
      webChatUserModel.findOneAndUpdate.mockReturnValue({
        exec: jest.fn().mockRejectedValue(dupErr),
      });

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res.decision).toBe('duplicate');
      expect(res.unlockCall).toBe(false);
    });

    it('rejects fake/edited screenshots', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      global.fetch = jest.fn().mockResolvedValue(
        mockGeminiResponse({
          isPaymentReceipt: true,
          status: 'success',
          amount: 100,
          utr: '435198765432',
          txnId: null,
          payeeUpiId: 'lakshmistores@airtel',
          payeeName: 'Lakshmi Stores',
          looksEdited: true,
        }),
      ) as any;

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res.decision).toBe('fake_suspected');
      expect(res.unlockCall).toBe(false);
    });

    it('rejects non-receipt images', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      global.fetch = jest.fn().mockResolvedValue(
        mockGeminiResponse({
          isPaymentReceipt: false,
          status: 'unknown',
          amount: null,
          utr: null,
          txnId: null,
          payeeUpiId: null,
          payeeName: null,
          looksEdited: false,
        }),
      ) as any;

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res.decision).toBe('not_a_receipt');
      expect(res.unlockCall).toBe(false);
    });

    it('returns service_unavailable when no provider keys exist', async () => {
      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(res).toEqual({
        decision: 'service_unavailable',
        unlockCall: false,
        replyText:
          'I could not verify that right now — tap below to verify quickly on Telegram!',
      });
    });

    it('falls back to Groq when Gemini fails and returns service_unavailable if all fail', async () => {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      process.env.GROQ_API_KEY = 'test-groq-key';
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503 }) as any;

      const res = await service.verifyPayment({
        webUserId: 'web-1',
        clientId: 'shruthi1',
        imageBase64: SAMPLE_IMAGE_BASE64,
      });

      expect(global.fetch).toHaveBeenCalledTimes(3); // 2 Gemini models + 1 Groq model
      expect(res.decision).toBe('service_unavailable');
      expect(res.unlockCall).toBe(false);
    });

    it('rejects images larger than 5 MB', async () => {
      const huge = Buffer.alloc(5 * 1024 * 1024 + 1, 1).toString('base64');
      await expect(
        service.verifyPayment({
          webUserId: 'web-1',
          clientId: 'shruthi1',
          imageBase64: huge,
        }),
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

    it('returns ok: false and callCredits: 0 when user has no credits', async () => {
      webChatUserModel.findOneAndUpdate.mockReturnValue(createQueryChain(null));

      const res = await service.consumeCredit({
        webUserId: 'web-1',
        clientId: 'shruthi1',
      });

      expect(res).toEqual({ ok: false, callCredits: 0 });
    });
  });
});
