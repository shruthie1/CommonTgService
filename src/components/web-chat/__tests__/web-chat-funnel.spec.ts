import { WebChatService } from '../web-chat.service';
import { WebChatUserSchema } from '../schemas/web-chat-user.schema';

function chain<T>(result: T) {
  return { lean: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue(result) };
}

describe('WebChatService funnel tracking', () => {
  let model: { findOne: jest.Mock; findOneAndUpdate: jest.Mock };
  let service: WebChatService;

  beforeEach(() => {
    model = {
      findOne: jest.fn().mockReturnValue(chain(null)),
      findOneAndUpdate: jest.fn().mockReturnValue(chain({ webUserId: 'web-1', clientId: 'shruthi1', stage: 'paid', totalPaid: 100, highestPaid: 100, callCredits: 2 })),
    };
    service = new WebChatService(model as any);
  });

  it.each([
    ['opened', 'funnelOpenedAt'],
    ['first_message', 'funnelFirstMessageAt'],
    ['payment_prompt', 'funnelPaymentPromptAt'],
  ])('records %s once with $min on %s, without touching stage or money', async (step, field) => {
    const res = await service.upsertState({ webUserId: 'web-1', clientId: 'Shruthi1', funnelStep: step } as any);
    const [filter, update, opts] = model.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ webUserId: 'web-1', clientId: 'shruthi1' });
    expect(opts).toEqual(expect.objectContaining({ upsert: true }));
    expect(update.$min).toEqual({ [field]: expect.any(Date) });
    expect(update.$min[field]).toBe(update.$set.lastSeenAt);
    // A paid user's stage ('paid') is never overwritten by a funnel call.
    expect(update.$set).not.toHaveProperty('stage');
    expect(update.$setOnInsert.stage).toBe('chat');
    expect(update.$inc).toBeUndefined();
    expect(update.$addToSet).toBeUndefined();
    expect(update.$set).toEqual({ webChatId: 'web_web_1', lastSeenAt: expect.any(Date) });
    expect(res.stage).toBe('paid');
    expect(res.callCredits).toBe(2);
  });

  it.each(['', 'credited', 'paid_again', 'show', '__proto__', 'constructor', 'toString', 42, null, undefined])(
    'ignores the unknown funnel step %p (no $min, call still succeeds)',
    async (step) => {
      await service.upsertState({ webUserId: 'web-1', clientId: 'shruthi1', funnelStep: step } as any);
      const [, update] = model.findOneAndUpdate.mock.calls[0];
      expect(update.$min).toBeUndefined();
    },
  );

  it('a browser cannot name a money or show field through funnelStep', async () => {
    for (const step of ['totalPaid', 'callCredits', 'firstShowAt', 'highestPaid']) {
      model.findOneAndUpdate.mockClear();
      await service.upsertState({ webUserId: 'web-1', clientId: 'shruthi1', funnelStep: step } as any);
      const [, update] = model.findOneAndUpdate.mock.calls[0];
      expect(update.$min).toBeUndefined();
    }
  });

  it('consumeCredit stamps firstShowAt with $min only on the guarded decrement', async () => {
    await service.consumeCredit({ webUserId: 'web-1', clientId: 'shruthi1' });
    const [filter, update] = model.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual(expect.objectContaining({ callCredits: { $gt: 0 }, blocked: { $ne: true } }));
    expect(update.$min).toEqual({ firstShowAt: expect.any(Date) });
    expect(update.$inc).toEqual({ callCredits: -1 });
  });

  it('the schema keeps the funnel fields (strict mode would drop unknown $min paths)', () => {
    for (const f of ['funnelOpenedAt', 'funnelFirstMessageAt', 'funnelPaymentPromptAt', 'firstShowAt']) {
      const path = WebChatUserSchema.path(f) as any;
      expect(path).toBeDefined();
      expect(path.instance).toBe('Date');
      expect(path.defaultValue).toBeUndefined();
    }
  });
});
