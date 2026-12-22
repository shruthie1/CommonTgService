import mongoose from 'mongoose';
import { WebChatService } from '../web-chat.service';
import { WebChatUserSchema } from '../schemas/web-chat-user.schema';

/**
 * webChatUsers has unique sparse indexes on paidUtrs and paidImageHashes. Sparse does not skip an
 * empty array: [] indexes as one undefined key, so the second doc written with [] fails E11000
 * (live: one row already holds []). No CMS write may create either field as [].
 *
 * These tests run the real schema through Mongoose's own upsert path (cast + setDefaultsOnInsert)
 * and stub only the driver call, so they catch both an explicit [] and a schema default of [].
 */
describe('webChatUsers paidUtrs / paidImageHashes are never written as []', () => {
  let conn: mongoose.Connection;
  let Model: mongoose.Model<any>;
  let driverUpdates: any[];

  beforeAll(() => {
    // Never opened: no server is contacted.
    conn = mongoose.createConnection();
    Model = conn.model('WebChatUserPaidKeysTest', WebChatUserSchema);
  });

  afterAll(async () => {
    await conn.close();
  });

  beforeEach(() => {
    driverUpdates = [];
    jest.spyOn(Model.collection, 'findOneAndUpdate').mockImplementation(((_filter: any, update: any) => {
      driverUpdates.push(update);
      return Promise.resolve(null);
    }) as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function expectNoPaidKeys(update: any) {
    for (const op of Object.keys(update)) {
      const body = update[op];
      if (!body || typeof body !== 'object') continue;
      expect({ op, keys: Object.keys(body).filter((k) => k === 'paidUtrs' || k === 'paidImageHashes') }).toEqual({ op, keys: [] });
    }
  }

  it('a new model doc has no paidUtrs / paidImageHashes', () => {
    const doc = new Model({ webUserId: 'web-1', clientId: 'shruthi1' }).toObject();
    expect(doc).not.toHaveProperty('paidUtrs');
    expect(doc).not.toHaveProperty('paidImageHashes');
  });

  it('a new model doc keeps real values when given', () => {
    const doc = new Model({ webUserId: 'web-1', clientId: 'shruthi1', paidUtrs: ['435198765432'], paidImageHashes: ['deadbeef'] }).toObject();
    expect(doc.paidUtrs).toEqual(['435198765432']);
    expect(doc.paidImageHashes).toEqual(['deadbeef']);
  });

  it('upsertState: the cast upsert sent to Mongo has no paidUtrs / paidImageHashes', async () => {
    const service = new WebChatService(Model as any);
    await service.upsertState({ webUserId: 'web-1', clientId: 'Shruthi1' });
    expect(driverUpdates).toHaveLength(1);
    expectNoPaidKeys(driverUpdates[0]);
    expect(driverUpdates[0].$setOnInsert).toMatchObject({ webUserId: 'web-1', clientId: 'shruthi1', callCredits: 0 });
  });

  it('upsertState with watchedVideos: still no paidUtrs / paidImageHashes', async () => {
    const service = new WebChatService(Model as any);
    await service.upsertState({ webUserId: 'web-2', clientId: 'shruthi1', stage: 'payment_pending', watchedVideos: [2, 3] });
    expect(driverUpdates).toHaveLength(1);
    expectNoPaidKeys(driverUpdates[0]);
  });

  it('blockUser (upsert): the cast upsert sent to Mongo has no paidUtrs / paidImageHashes', async () => {
    const service = new WebChatService(Model as any);
    await service.blockUser({ webUserId: 'web-3', clientId: 'shruthi1', operator: 'ops', reason: 'fake' });
    expect(driverUpdates).toHaveLength(1);
    expectNoPaidKeys(driverUpdates[0]);
    expect(driverUpdates[0].$setOnInsert).toMatchObject({ stage: 'blocked', watchedVideos: [] });
  });
});
