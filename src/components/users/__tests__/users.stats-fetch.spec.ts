import { Api } from 'telegram';
import bigInt from 'big-integer';
import { sleep } from 'telegram/Helpers';
import { INTIMATE_KEYWORDS, NEGATIVE_KEYWORDS, rankRelationships } from '../scoring';
import { UsersService } from '../users.service';
import { connectionManager } from '../../Telegram/utils/connection-manager';

jest.mock('telegram/Helpers', () => ({
  ...jest.requireActual('telegram/Helpers'), sleep: jest.fn().mockResolvedValue(undefined),
}));

describe('relationship stats fetches (offline)', () => {
  beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(new Date('2026-12-01T00:00:00Z')); });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });
  function setup(failure?: string, empty = false) {
    const user = new Api.User({ id: bigInt(111), firstName: 'Candidate', mutualContact: false });
    const updateMany = jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({}) });
    const service = new UsersService({ updateMany } as any,
      { getOwnAccountTgIds: jest.fn().mockResolvedValue([]) } as any,
      {} as any, {} as any, {} as any, {} as any);
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    const entry = { messageId: 1, date: '2026-01-01', durationSeconds: 60, outgoing: false, video: false, reason: 'hangup' };
    const fake: any = {
      getMe: jest.fn().mockResolvedValue({ id: bigInt(999) }),
      getContacts: jest.fn(async () => { if (failure === 'contacts') throw new Error('contacts failed'); return { users: [new Api.User({ id: bigInt(111), mutualContact: true })] }; }),
      getCallLog: jest.fn(async () => { if (failure === 'calls') throw new Error('calls failed'); return { '111': [entry], '222': [entry, entry] }; }),
      getChatCallHistory: jest.fn(),
      getchatId: jest.fn().mockResolvedValue(new Api.InputPeerUser({ userId: bigInt(111), accessHash: bigInt(0) })),
      client: {
        iterDialogs: async function* () { if (!empty) yield { isUser: true, entity: user }; },
        getEntity: jest.fn(async () => { if (failure === 'entity') throw new Error('entity failed'); return user; }),
        getMessages: jest.fn(async () => { if (failure === 'messages') throw new Error('messages failed'); return Object.assign([], { total: 12 }); }),
        invoke: jest.fn(async (req) => {
          if (req instanceof Api.contacts.GetTopPeers) return { categories: [], users: [] };
          if (req instanceof Api.messages.GetSearchCounters) {
            if (failure === 'counters') throw new Error('counters failed');
            return [];
          }
          if (req instanceof Api.messages.GetCommonChats) {
            if (failure === 'common') throw new Error('common failed');
            return { chats: [] };
          }
          if (req instanceof Api.messages.Search) {
            if (failure === 'keyword') throw new Error('keyword failed');
            return new Api.messages.Messages({ messages: [new Api.MessageEmpty({ id: 1 })], chats: [], users: [] });
          }
          throw new Error('Unexpected request');
        }),
      },
    };
    jest.spyOn(connectionManager, 'hasClient').mockReturnValue(false);
    jest.spyOn(connectionManager, 'getClient').mockResolvedValue(fake);
    const disconnect = jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue(undefined);
    return { service, fake, updateMany, warn, disconnect };
  }
  test.each(['contacts', 'counters', 'common', 'keyword', 'messages'])(
    '%s failure is logged and scoring proceeds to persistence and disconnect', async (failure) => {
      const { service, updateMany, warn, disconnect } = setup(failure);
      await service.computeRelationshipScore('919999000001');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${failure} failed`));
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
    },
  );
  test('one call scan includes non-candidates and keyword Messages has no count', async () => {
    const { service, fake, updateMany } = setup();
    await service.computeRelationshipScore('919999000001');
    expect(fake.getCallLog).toHaveBeenCalledTimes(1);
    expect(fake.getChatCallHistory).not.toHaveBeenCalled();
    const values = updateMany.mock.calls[0][1].$set;
    expect(values['calls.totalCalls']).toBe(3);
    expect(values['relationships.top'][0].intimateMessageCount).toBe(INTIMATE_KEYWORDS.length);
    expect(values['relationships.top'][0].negativeKeywordCount).toBe(NEGATIVE_KEYWORDS.length);
    expect(fake.client.getMessages).toHaveBeenCalledTimes(1);
    expect(fake.client.getMessages).toHaveBeenCalledWith('111', { limit: 1 });
    expect(fake.getContacts).toHaveBeenCalledTimes(1);
    expect(fake.client.getEntity).not.toHaveBeenCalled();
    const expected = { chatId: '111', name: 'Candidate', username: null, phone: null,
      messages: 12, mediaCount: 0, voiceCount: 0, intimateMessageCount: INTIMATE_KEYWORDS.length,
      negativeKeywordCount: NEGATIVE_KEYWORDS.length, calls: { total: 1, incoming: 1, videoCalls: 0,
        avgDuration: 60, totalDuration: 60, meaningfulCalls: 1 }, commonChats: 0,
      isMutualContact: true, lastMessageDate: null };
    expect(values['relationships.top']).toEqual(rankRelationships([expected]));
    expect(fake.client.invoke.mock.calls.filter(([r]) => r instanceof Api.messages.Search)).toHaveLength(29);
  });
  test('two candidates share one call scan and retain every stored relationship value and ranking', async () => {
    const { service, fake, updateMany } = setup();
    fake.client.iterDialogs = async function* () {
      yield { isUser: true, entity: new Api.User({ id: bigInt(111), firstName: 'Candidate' }) };
      yield { isUser: true, entity: new Api.User({ id: bigInt(222), firstName: 'Second' }) };
    };
    await service.computeRelationshipScore('919999000001');
    const expected = ['111', '222'].map((chatId, i) => ({
      chatId, name: i ? 'Second' : 'Candidate', username: null, phone: null,
      messages: 12, mediaCount: 0, voiceCount: 0, intimateMessageCount: INTIMATE_KEYWORDS.length,
      negativeKeywordCount: NEGATIVE_KEYWORDS.length, commonChats: 0, isMutualContact: !i, lastMessageDate: null,
      calls: { total: i + 1, incoming: i + 1, videoCalls: 0, avgDuration: 60,
        totalDuration: 60 * (i + 1), meaningfulCalls: i + 1 },
    }));
    const values = updateMany.mock.calls[0][1].$set;
    expect(values['relationships.top']).toEqual(rankRelationships(expected));
    expect(values['relationships.score']).toBe(rankRelationships(expected).reduce((sum, r) => sum + r.score, 0));
    expect(fake.getCallLog).toHaveBeenCalledTimes(1); // previously one global scan per candidate
    expect(fake.getChatCallHistory).not.toHaveBeenCalled();
    expect(fake.client.getEntity).not.toHaveBeenCalled(); // previously one redundant User read per candidate
    expect(fake.getContacts).toHaveBeenCalledTimes(1);
    expect(fake.client.getMessages).toHaveBeenCalledTimes(2);
  });
  test('an exhausted keyword FloodWait retries once, logs, then searches the next keyword and disconnects', async () => {
    const { service, fake, warn, disconnect, updateMany } = setup();
    const invoke = fake.client.invoke;
    fake.client.invoke = jest.fn(async req => {
      if (req instanceof Api.messages.Search && req.q === INTIMATE_KEYWORDS[0]) throw new Error('FLOOD_WAIT_70');
      return invoke(req);
    });
    await service.computeRelationshipScore('919999000001');
    const searches = fake.client.invoke.mock.calls.map(([r]) => r).filter(r => r instanceof Api.messages.Search);
    expect(searches.filter(r => r.q === INTIMATE_KEYWORDS[0])).toHaveLength(2);
    expect(searches.filter(r => r.q === INTIMATE_KEYWORDS[1])).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('FLOOD_WAIT_70'));
    expect(updateMany.mock.calls[0][1].$set['relationships.top'][0].intimateMessageCount).toBe(INTIMATE_KEYWORDS.length - 1);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
  test('failed call scan preserves account call fields while still writing relationships', async () => {
    const { service, updateMany, warn } = setup('calls');
    await service.computeRelationshipScore('919999000001');
    const values = updateMany.mock.calls[0][1].$set;
    expect(Object.keys(values).some(k => k.startsWith('calls.'))).toBe(false);
    expect(values['relationships.computedAt']).toBeInstanceOf(Date);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('calls failed'));
  });
  test('no candidates still refreshes account call totals and disconnects', async () => {
    const { service, fake, updateMany, disconnect } = setup(undefined, true);
    await service.computeRelationshipScore('919999000001');
    expect(fake.getCallLog).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0][1].$set).toMatchObject({ 'calls.totalCalls': 3 });
    expect(updateMany.mock.calls[0][1].$set['relationships.top']).toBeUndefined();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
  test('exhausted keyword FloodWait retries once, logs, then fetches the next keyword and persists', async () => {
    const { service, fake, updateMany, warn, disconnect } = setup();
    const baseInvoke = fake.client.invoke;
    let attempts = 0;
    fake.client.invoke = jest.fn(async request => {
      if (request instanceof Api.messages.Search && request.q === INTIMATE_KEYWORDS[0]) {
        attempts++;
        throw new Error('FLOOD_WAIT_37');
      }
      return baseInvoke(request);
    });
    await service.computeRelationshipScore('919999000001');
    expect(attempts).toBe(2);
    expect(sleep).toHaveBeenCalledWith(37000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('FLOOD_WAIT_37'));
    const searches = fake.client.invoke.mock.calls.map(([r]) => r).filter(r => r instanceof Api.messages.Search);
    expect(searches.slice(0, 3).map(r => r.q)).toEqual([INTIMATE_KEYWORDS[0], INTIMATE_KEYWORDS[0], INTIMATE_KEYWORDS[1]]);
    expect(updateMany.mock.calls[0][1].$set['relationships.top'][0].intimateMessageCount).toBe(INTIMATE_KEYWORDS.length - 1);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
  test('two candidate histories share one scan and preserve both exact summaries', async () => {
    const { service, fake, updateMany } = setup();
    fake.client.iterDialogs = async function* () {
      yield { isUser: true, entity: new Api.User({ id: bigInt(111), firstName: 'First' }) };
      yield { isUser: true, entity: new Api.User({ id: bigInt(222), firstName: 'Second' }) };
    };
    await service.computeRelationshipScore('919999000001');
    expect(fake.getCallLog).toHaveBeenCalledTimes(1);
    expect(fake.getChatCallHistory).not.toHaveBeenCalled();
    expect(fake.client.getEntity).not.toHaveBeenCalled();
    expect(fake.getContacts).toHaveBeenCalledTimes(1);
    const top = updateMany.mock.calls[0][1].$set['relationships.top'];
    expect(top).toHaveLength(2);
    expect(top.find(r => r.chatId === '111').calls).toEqual({ total: 1, incoming: 1, videoCalls: 0, avgDuration: 60, totalDuration: 60, meaningfulCalls: 1 });
    expect(top.find(r => r.chatId === '222').calls).toEqual({ total: 2, incoming: 2, videoCalls: 0, avgDuration: 60, totalDuration: 120, meaningfulCalls: 2 });
    expect(fake.client.getMessages).toHaveBeenCalledTimes(2);
  });
  test('shared scan retains the exact 200-call per-chat limit', async () => {
    const { service, fake, updateMany } = setup();
    const entry = { messageId: 1, date: '', durationSeconds: 60, outgoing: false, video: false, reason: 'hangup' };
    fake.getCallLog.mockResolvedValue({ '111': Array(250).fill(entry) });
    await service.computeRelationshipScore('919999000001');
    const values = updateMany.mock.calls[0][1].$set;
    expect(values['relationships.top'][0].calls).toMatchObject({ total: 200, totalDuration: 12000, meaningfulCalls: 200 });
    expect(values['calls.totalCalls']).toBe(250);
    expect(fake.getCallLog).toHaveBeenCalledTimes(1);
    expect(fake.getChatCallHistory).not.toHaveBeenCalled();
  });
  test('low-message candidate skips enrichment but persists account calls and disconnects', async () => {
    const { service, fake, updateMany, disconnect } = setup();
    fake.client.getMessages.mockResolvedValue(Object.assign([], { total: 4 }));
    await service.computeRelationshipScore('919999000001');
    expect(fake.client.invoke.mock.calls.filter(([r]) => r instanceof Api.messages.Search || r instanceof Api.messages.GetSearchCounters)).toHaveLength(0);
    expect(updateMany.mock.calls[0][1].$set['relationships.top']).toEqual([]);
    expect(updateMany.mock.calls[0][1].$set['calls.totalCalls']).toBe(3);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

});
