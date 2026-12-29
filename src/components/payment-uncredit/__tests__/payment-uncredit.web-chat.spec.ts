import { ConflictException } from '@nestjs/common';
import { PaymentUncreditService } from '../payment-uncredit.service';

describe('PaymentUncreditService — web_* proof support', () => {
  const makeHarness = (webUserDoc: Record<string, any> | null, proofDoc: Record<string, any>) => {
    let storedProof = { ...proofDoc };
    let storedWebUser = webUserDoc ? { ...webUserDoc } : null;

    const proofsCol = {
      find: jest.fn(() => ({ toArray: async () => [storedProof] })),
      updateOne: jest.fn(async (_filter: any, update: any) => {
        if (update.$set) {
          for (const [k, v] of Object.entries(update.$set)) {
            if (k.startsWith('uncredited.')) {
              const parts = k.split('.');
              let cur: any = storedProof;
              for (let i = 0; i < parts.length - 1; i++) {
                cur[parts[i]] = cur[parts[i]] ?? {};
                cur = cur[parts[i]];
              }
              cur[parts[parts.length - 1]] = v;
            } else {
              (storedProof as any)[k] = v;
            }
          }
        }
        if (update.$unset) {
          for (const k of Object.keys(update.$unset)) {
            if (k === 'uncredited') delete (storedProof as any).uncredited;
            if (k.startsWith('uncredited.undo.')) {
              const sub = k.replace('uncredited.undo.', '');
              if (storedProof.uncredited?.undo) delete storedProof.uncredited.undo[sub];
            }
          }
        }
        return { matchedCount: 1, modifiedCount: 1 };
      }),
    };

    const webUsersCol = {
      findOne: jest.fn(async (filter: any) => {
        if (!storedWebUser) return null;
        if (filter.blocked === true && !storedWebUser.blocked) return null;
        if (filter.webChatId && storedWebUser.webChatId !== filter.webChatId) return null;
        return { ...storedWebUser };
      }),
      updateOne: jest.fn(async (_filter: any, update: any) => {
        if (!storedWebUser) return { matchedCount: 0, modifiedCount: 0 };
        if (update.$set) Object.assign(storedWebUser, update.$set);
        if (update.$inc) {
          for (const [k, v] of Object.entries(update.$inc)) {
            storedWebUser[k] = (Number(storedWebUser[k]) || 0) + Number(v);
          }
        }
        return { matchedCount: 1, modifiedCount: 1 };
      }),
    };

    const userDataModel: any = {
      collection: { findOne: jest.fn(async () => null) },
      db: { collection: jest.fn((name: string) => (name === 'webChatUsers' ? webUsersCol : null)) },
    };
    const pg: any = {
      isEnabled: jest.fn(() => false),
      query: jest.fn(),
    };
    const paymentProofs: any = {
      chatChanged: jest.fn(async () => undefined),
      proofsChanged: jest.fn(async () => undefined),
    };

    const service = new PaymentUncreditService(
      { collection: proofsCol } as any,
      userDataModel,
      pg,
      paymentProofs,
    );

    return { service, pg, webUsersCol, paymentProofs, getWebUser: () => storedWebUser, getProof: () => storedProof };
  };

  it('Postgres off: uncredits and recredits a web_* proof via webChatUsers without calling Postgres', async () => {
    const now = Date.now();
    const h = makeHarness(
      { _id: 'w1', webChatId: 'web_u_1234', clientId: 'arpitha1', totalPaid: 150, callCredits: 2, blocked: false },
      {
        _id: 'p1',
        proofId: 'arpitha1-web_u_1234-9001',
        chatId: 'web_u_1234',
        clientId: 'arpitha1',
        profile: 'arpitha1',
        telegramMsgId: 9001,
        amount: 150,
        creditAmount: 150,
        servedAt: new Date(now - 60_000),
        createdAt: new Date(now - 60_000),
        verdict: { outcome: 'credited' },
      },
    );

    const res = await h.service.uncredit('arpitha1-web_u_1234-9001', { reason: 'fake', by: 'ops' }, now);
    expect(res.changed).toBe(true);
    expect(h.pg.query).not.toHaveBeenCalled();
    expect(h.getWebUser()).toMatchObject({ totalPaid: 0, callCredits: 0 });
    expect(h.paymentProofs.chatChanged).toHaveBeenCalledWith('web_u_1234');

    const rec = await h.service.recredit('arpitha1-web_u_1234-9001', { by: 'ops' }, now + 1000);
    expect(rec.changed).toBe(true);
    expect(h.pg.query).not.toHaveBeenCalled();
    expect(h.getWebUser()).toMatchObject({ totalPaid: 150, callCredits: 2 });
  });

  it('refuses uncredit when the webChatUsers row is already blocked', async () => {
    const now = Date.now();
    const h = makeHarness(
      { _id: 'w1', webChatId: 'web_u_1234', clientId: 'arpitha1', totalPaid: 50, callCredits: 1, blocked: true },
      {
        _id: 'p1',
        proofId: 'arpitha1-web_u_1234-9001',
        chatId: 'web_u_1234',
        clientId: 'arpitha1',
        profile: 'arpitha1',
        telegramMsgId: 9001,
        amount: 50,
        creditAmount: 50,
        servedAt: new Date(now - 60_000),
        createdAt: new Date(now - 60_000),
        verdict: { outcome: 'credited' },
      },
    );

    await expect(
      h.service.uncredit('arpitha1-web_u_1234-9001', { reason: 'fake', by: 'ops' }, now),
    ).rejects.toThrow(ConflictException);
    expect(h.pg.query).not.toHaveBeenCalled();
  });

  it('owner 2026-12-20: Postgres on, a web_* Uncredit voids its payment_event row and Recredit unvoids it', async () => {
    const now = Date.now();
    const h = makeHarness(
      { _id: 'w1', webChatId: 'web_u_1234', clientId: 'arpitha1', totalPaid: 150, callCredits: 2, blocked: false },
      {
        _id: 'p1', proofId: 'arpitha1-web_u_1234-9001', chatId: 'web_u_1234', clientId: 'arpitha1', profile: 'arpitha1',
        telegramMsgId: 9001, amount: 150, creditAmount: 150, servedAt: new Date(now - 60_000), createdAt: new Date(now - 60_000),
        verdict: { outcome: 'credited' },
      },
    );
    h.pg.isEnabled.mockReturnValue(true);
    h.pg.query.mockImplementation(async (sql: string) => (
      sql.includes('payment_void(')
        ? [{ status: 'voided', payment_id: '42', amount: 150, day: '2026-12-20', payers_taken: false, payers_mobile: null }]
        : [{ status: 'unvoided', payment_id: '42', amount: 150, day: '2026-12-20', payers_given: false }]
    ));
    const res: any = await h.service.uncredit('arpitha1-web_u_1234-9001', { reason: 'fake', by: 'ops' }, now);
    expect(res.changed).toBe(true);
    expect(res.postgres).toMatchObject({ status: 'voided', linked: true, paymentId: '42' });
    const [voidSql, voidParams] = h.pg.query.mock.calls[0];
    expect(voidSql).toContain('payment_void(');
    expect(voidParams.slice(0, 5)).toEqual(['arpitha1-web_u_1234-9001', 'web_u_1234', 'arpitha1', 'arpitha1', 150]);
    expect(h.getWebUser()).toMatchObject({ totalPaid: 0, callCredits: 0 });

    const rec: any = await h.service.recredit('arpitha1-web_u_1234-9001', { by: 'ops' }, now + 1000);
    expect(rec.postgres).toMatchObject({ status: 'unvoided', paymentId: '42' });
    expect(h.pg.query.mock.calls[1][0]).toContain('payment_unvoid(');
    expect(h.getWebUser()).toMatchObject({ totalPaid: 150, callCredits: 2 });
  });

  it('identity 2026-12-29: a linked web proof (ledgerChatId) voids and unvoids its row under the Telegram chat id; Telegram userData is never read or written', async () => {
    const now = Date.now();
    const h = makeHarness(
      { _id: 'w1', webChatId: 'web_u_1234', clientId: 'arpitha1', telegramChatId: '1118622422', totalPaid: 150, callCredits: 2, blocked: false },
      {
        _id: 'p1', proofId: 'arpitha1-web_u_1234-9002', chatId: 'web_u_1234', clientId: 'arpitha1', profile: 'arpitha1',
        telegramMsgId: 9002, amount: 150, creditAmount: 150, servedAt: new Date(now - 60_000), createdAt: new Date(now - 60_000),
        verdict: { outcome: 'credited' }, ledgerChatId: '1118622422',
      },
    );
    const usersCol: any = (h.service as any).userDataModel.collection;
    usersCol.updateOne = jest.fn();
    h.pg.isEnabled.mockReturnValue(true);
    h.pg.query.mockImplementation(async (sql: string) => (
      sql.includes('payment_void(')
        ? [{ status: 'voided', payment_id: '43', amount: 150, day: '2026-12-29', payers_taken: false, payers_mobile: null }]
        : [{ status: 'unvoided', payment_id: '43', amount: 150, day: '2026-12-29', payers_given: false }]
    ));
    const res: any = await h.service.uncredit('arpitha1-web_u_1234-9002', { reason: 'fake', by: 'ops' }, now);
    expect(res.postgres).toMatchObject({ status: 'voided', linked: true, paymentId: '43' });
    expect(h.pg.query.mock.calls[0][1].slice(0, 5)).toEqual(['arpitha1-web_u_1234-9002', '1118622422', 'arpitha1', 'arpitha1', 150]);
    expect(h.getWebUser()).toMatchObject({ totalPaid: 0, callCredits: 0 });
    expect(usersCol.findOne).not.toHaveBeenCalled();
    expect(usersCol.updateOne).not.toHaveBeenCalled();
    expect(h.paymentProofs.chatChanged).toHaveBeenCalledWith('web_u_1234');

    const rec: any = await h.service.recredit('arpitha1-web_u_1234-9002', { by: 'ops' }, now + 1000);
    expect(rec.postgres).toMatchObject({ status: 'unvoided', paymentId: '43' });
    expect(h.pg.query.mock.calls[1][0]).toContain('payment_unvoid(');
    expect(h.pg.query.mock.calls[1][1]).toEqual(['arpitha1-web_u_1234-9002', '1118622422']);
    expect(h.getWebUser()).toMatchObject({ totalPaid: 150, callCredits: 2 });
    expect(usersCol.updateOne).not.toHaveBeenCalled();
  });
});
