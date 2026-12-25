/**
 * BotsService coverage spec.
 * Uses real MongoDB (mongodb-memory-server) for the Bot model.
 * Mocks ONLY axios (true external Telegram HTTP) and form-data is real.
 */
jest.mock('axios');
const mockProbeSpamBot = jest.fn(async (_mobile: string, _opts?: any): Promise<any> => ({ status: 'free', limitedUntil: null }));
jest.mock('../../Telegram/utils/spambot-probe', () => ({
  probeSpamBot: (mobile: string, opts?: any) => mockProbeSpamBot(mobile, opts),
  SPAMBOT_TOTAL_TIMEOUT_MS: 25000,
}));
import axios from 'axios';
import { Connection } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { BotsService } from '../bots.service';
import { ChannelCategory } from '../channel-category.enum';
import { Bot, BotSchema, BotDocument } from '../schemas/bot.schema';
import { NotFoundException } from '@nestjs/common';

const mockedAxios = axios as jest.Mocked<typeof axios>;

let mongod: MongoMemoryServer;
let connection: Connection;
let model: any;
let service: BotsService;

const baseStats = {
  messagesSent: 0, photosSent: 0, videosSent: 0, documentsSent: 0,
  audiosSent: 0, voicesSent: 0, animationsSent: 0, stickersSent: 0, mediaGroupsSent: 0,
};

async function seedBot(overrides: Partial<Bot> = {}): Promise<BotDocument> {
  return model.create({
    token: `tok_${Math.random().toString(36).slice(2)}`,
    username: `bot_${Math.random().toString(36).slice(2)}`,
    category: ChannelCategory.PROM_LOGS2,
    channelId: '-100123',
    lastUsed: new Date(),
    stats: { ...baseStats },
    ...overrides,
  });
}

// Minimal ModuleRef mock — BotsService uses it only to lazily resolve deps for the
// daily health-check job, which these unit tests don't exercise.
const mockModuleRef = { get: jest.fn(), resolve: jest.fn() };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
  connection = await mongoose.createConnection(mongod.getUri(), { dbName: 'botsSvc' }).asPromise();
  model = connection.model<BotDocument>('BotGroupA', BotSchema);
  process.env.clientId = 'testclient';
});

afterAll(async () => {
  if (connection) {
    await connection.dropDatabase();
    await connection.close();
  }
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  mockProbeSpamBot.mockImplementation(async () => ({ status: 'free', limitedUntil: null }));
  await model.deleteMany({});
  service = new BotsService(model, mockModuleRef as any);
});

function axiosOk(data: any = { ok: true, result: { username: 'fetched_bot' } }) {
  return { data };
}

describe('BotsService - lifecycle / cache init', () => {
  test('migrates legacy status/deadReason records without removing legacy fields', async () => {
    const legacyId = new mongoose.Types.ObjectId();
    await model.collection.insertOne({
      _id: legacyId,
      token: 'legacy_token', username: 'legacy_bot', category: ChannelCategory.UNVDS,
      channelId: '-100legacy', status: 'inactive', deadReason: 'awaiting channel-admin add',
      lastUsed: new Date(), stats: { ...baseStats },
    });

    await (service as any).migrateLegacyLifecycle();

    const migrated = await model.findById(legacyId).lean();
    expect(migrated.lifecycle).toBe('pending_admin');
    expect(migrated.status).toBe('inactive');
    expect(migrated.deadReason).toBe('awaiting channel-admin add');
  });

  test('onModuleInit initializes cache, periodic flush, and the CMS health schedule', async () => {
    // Capture the interval handle so we can clear it (avoid open handle / leaks).
    let captured: any;
    const realSetInterval = global.setInterval;
    const setIntervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((fn: any, ms?: any) => {
      captured = realSetInterval(fn, ms);
      return captured;
    }) as any);
    const previous = process.env.ENABLE_CMS_SCHEDULER;
    process.env.ENABLE_CMS_SCHEDULER = 'true';
    try {
      await seedBot({ category: ChannelCategory.PROM_LOGS1 });
      await seedBot({ category: ChannelCategory.PROM_LOGS1 });
      await service.onModuleInit();
      expect(setIntervalSpy).toHaveBeenCalled();
      expect((service as any).healthCheckJob).toBeTruthy();
      service.onModuleDestroy();
      if (captured) clearInterval(captured);
      // category cache should be warm now → getBots returns from cache
      const bots = await service.getBots(ChannelCategory.PROM_LOGS1);
      expect(bots.length).toBe(2);
    } finally {
      if (previous === undefined) delete process.env.ENABLE_CMS_SCHEDULER;
      else process.env.ENABLE_CMS_SCHEDULER = previous;
      setIntervalSpy.mockRestore();
    }
  });

  test('onModuleInit does not schedule bot health without the CMS scheduler flag', async () => {
    delete process.env.ENABLE_CMS_SCHEDULER;
    await service.onModuleInit();
    expect((service as any).healthCheckJob).toBeNull();
    service.onModuleDestroy();
  });

  test('periodic flush interval fires the flush callback which persists pending stats', async () => {
    const bot = await seedBot();
    // Warm a pending stat so the interval-driven flush has work to do.
    const cache = (service as any).cache;
    cache.set('pendingStats', { [bot._id.toString()]: { messagesSent: 2, lastUsed: new Date() } });

    // Capture the interval callback so we can drive it deterministically (Mongo I/O inside
    // the flush can't settle under fake timers).
    let intervalCb: (() => any) | undefined;
    const realSetInterval = global.setInterval;
    const spy = jest.spyOn(global, 'setInterval').mockImplementation(((fn: any, ms?: any) => {
      intervalCb = fn;
      return realSetInterval(() => {}, ms ?? 1e9); // harmless handle, never fires on its own
    }) as any);

    (service as any).startPeriodicFlush();
    expect(typeof intervalCb).toBe('function');
    // Invoke the captured interval body exactly as the timer would, then await its async flush.
    await intervalCb!();
    spy.mockRestore();

    const persisted = await model.findById(bot._id);
    expect(persisted.stats.messagesSent).toBeGreaterThanOrEqual(2);
  });

  test('initializeCache swallows errors gracefully', async () => {
    const badModel: any = { find: () => ({ lean: () => ({ exec: () => Promise.reject(new Error('db down')) }) }) };
    const svc = new BotsService(badModel, mockModuleRef as any);
    await expect((svc as any).initializeCache()).resolves.toBeUndefined();
  });
});

describe('BotsService - createBot', () => {
  test('creates bot successfully (valid token)', async () => {
    mockedAxios.get.mockResolvedValue(axiosOk());
    const bot = await service.createBot({
      token: 'valid_token_123456',
      category: ChannelCategory.PROM_LOGS2,
      channelId: '-100999',
    });
    expect(bot.username).toBe('fetched_bot');
    expect(bot.lifecycle).toBe('pending_admin');
    expect(bot.status).toBe('inactive');
    const inDb = await model.findOne({ token: 'valid_token_123456' });
    expect(inDb).toBeTruthy();
    // cache updated
    const cached = await service.getBots(ChannelCategory.PROM_LOGS2);
    expect(cached.some(b => b.token === 'valid_token_123456')).toBe(true);
  });

  test('throws on invalid token (getMe not ok)', async () => {
    mockedAxios.get.mockResolvedValue(axiosOk({ ok: false }));
    await expect(service.createBot({
      token: 'bad_token_123456', category: ChannelCategory.PROM_LOGS2, channelId: '-1',
    })).rejects.toThrow('Invalid bot token');
  });

  test('throws on token too short (fetchUsername early return)', async () => {
    await expect(service.createBot({
      token: 'short', category: ChannelCategory.PROM_LOGS2, channelId: '-1',
    })).rejects.toThrow('Invalid bot token');
  });

  test('fetchUsername handles axios throw → invalid token', async () => {
    mockedAxios.get.mockRejectedValue(new Error('network'));
    await expect(service.createBot({
      token: 'errors_out_123456', category: ChannelCategory.PROM_LOGS2, channelId: '-1',
    })).rejects.toThrow('Invalid bot token');
  });

  test('inserts into a warm category cache and keeps it sorted by lastUsed', async () => {
    // Warm the category cache with an existing bot so createBot's push+sort comparator runs
    // across two entries (oldest-first ordering for failover fairness).
    const existing = await seedBot({ category: ChannelCategory.PROM_LOGS2, lastUsed: new Date(5000) });
    await service.getBots(ChannelCategory.PROM_LOGS2); // warms category cache
    mockedAxios.get.mockResolvedValue(axiosOk());

    const created = await service.createBot({
      token: 'fresh_token_abcdef', category: ChannelCategory.PROM_LOGS2, channelId: '-100777',
    });

    const cached = await service.getBots(ChannelCategory.PROM_LOGS2);
    expect(cached.length).toBe(2);
    // existing bot has the older lastUsed, so it must sort ahead of the freshly created one.
    expect(cached[0]._id.toString()).toBe(existing._id.toString());
    expect(cached.some(b => b._id.toString() === created._id.toString())).toBe(true);
  });

  test('registers an UNWANTED_UPDATES bot as pending_admin (category accepted by the schema)', async () => {
    mockedAxios.get.mockResolvedValue(axiosOk());
    const bot = await service.createBot({
      token: 'unwanted_token_123456',
      category: 'UNWANTED_UPDATES' as ChannelCategory,
      channelId: '-1004464574947',
    });
    expect(bot.category).toBe('UNWANTED_UPDATES');
    expect(bot.lifecycle).toBe('pending_admin');
    expect(bot.status).toBe('inactive');
    const cached = await service.getBots('UNWANTED_UPDATES' as ChannelCategory);
    expect(cached.some(b => b.token === 'unwanted_token_123456')).toBe(true);
  });

  test('registers a DB_BACKUPS bot as pending_admin (category accepted by the schema)', async () => {
    mockedAxios.get.mockResolvedValue(axiosOk());
    const bot = await service.createBot({
      token: 'dbbackups_token_123456',
      category: 'DB_BACKUPS' as ChannelCategory,
      channelId: '-100dbbackups',
    });
    expect(bot.category).toBe('DB_BACKUPS');
    expect(bot.lifecycle).toBe('pending_admin');
    expect(bot.status).toBe('inactive');
    const cached = await service.getBots('DB_BACKUPS' as ChannelCategory);
    expect(cached.some(b => b.token === 'dbbackups_token_123456')).toBe(true);
  });

  test('throws on duplicate token', async () => {
    mockedAxios.get.mockResolvedValue(axiosOk());
    await seedBot({ token: 'dup_token_123456' });
    await expect(service.createBot({
      token: 'dup_token_123456', category: ChannelCategory.PROM_LOGS2, channelId: '-1',
    })).rejects.toThrow('already exists');
  });

  test('ignores a caller-supplied active lifecycle and keeps a manual registration pending', async () => {
    mockedAxios.get.mockResolvedValue(axiosOk());
    const bot = await service.createBot({
      token: 'untrusted_lifecycle_token', category: ChannelCategory.PROM_LOGS2, channelId: '-1',
      lifecycle: 'active_verified',
    } as any);

    expect(bot.lifecycle).toBe('pending_admin');
    expect(bot.status).toBe('inactive');
  });
});

describe('BotsService - getBots', () => {
  test('category cache miss then hit', async () => {
    await seedBot({ category: ChannelCategory.UNVDS });
    const miss = await service.getBots(ChannelCategory.UNVDS); // miss → db
    expect(miss.length).toBe(1);
    const hit = await service.getBots(ChannelCategory.UNVDS); // hit → cache
    expect(hit.length).toBe(1);
  });

  test('all bots cache miss then aggregate from category caches (hit)', async () => {
    await seedBot({ category: ChannelCategory.UNVDS });
    await seedBot({ category: ChannelCategory.PROM_LOGS1 });
    const all = await service.getBots(); // miss → db, populates category caches
    expect(all.length).toBe(2);
    const all2 = await service.getBots(); // now aggregated from caches
    expect(all2.length).toBe(2);
  });

  test('getBots() returns the COMPLETE set even when only one category cache is warm', async () => {
    // Real scenario: sendByCategoryWithFailover warms exactly one category at a time. A later
    // getBots() must not return only that warm category and silently omit the rest.
    await seedBot({ category: ChannelCategory.UNVDS });
    await seedBot({ category: ChannelCategory.PROM_LOGS1 });

    // Warm ONLY the UNVDS category cache (as a single-category fetch / failover would).
    const oneCat = await service.getBots(ChannelCategory.UNVDS);
    expect(oneCat.length).toBe(1);

    // Now ask for all bots — must be 2, not just the 1 warm-category bot.
    const all = await service.getBots();
    expect(all.length).toBe(2);
  });
});

describe('BotsService - getBotById', () => {
  test('cache miss → db → caches, then hit', async () => {
    const bot = await seedBot();
    const id = bot._id.toString();
    const miss = await service.getBotById(id);
    expect(miss._id.toString()).toBe(id);
    const hit = await service.getBotById(id);
    expect(hit._id.toString()).toBe(id);
  });

  test('throws NotFound for unknown id', async () => {
    const oid = new mongoose.Types.ObjectId().toString();
    await expect(service.getBotById(oid)).rejects.toBeInstanceOf(NotFoundException);
  });

  test('cache-miss fetch merges the bot into a populated category cache (sorts)', async () => {
    // Pre-warm the category cache via a different bot so the per-bot cache miss path
    // appends + sorts against an existing entry (the sort comparator runs with 2 elements).
    const older = await seedBot({ category: ChannelCategory.PROM_LOGS1, lastUsed: new Date(1000) });
    await service.getBots(ChannelCategory.PROM_LOGS1); // warms category:PROM_LOGS1 cache
    const newer = await seedBot({ category: ChannelCategory.PROM_LOGS1, lastUsed: new Date(9000) });

    // bot-level cache miss for `newer` -> fetched from DB and merged into the category cache.
    const fetched = await service.getBotById(newer._id.toString());
    expect(fetched._id.toString()).toBe(newer._id.toString());

    const cached = await service.getBots(ChannelCategory.PROM_LOGS1);
    expect(cached.length).toBe(2);
    expect(cached[0]._id.toString()).toBe(older._id.toString()); // older lastUsed sorts first
  });
});

describe('BotsService - updateBot / deleteBot', () => {
  test('rejects lifecycle fields through the generic update path', async () => {
    const bot = await seedBot();
    await expect(service.updateBot(bot._id.toString(), { lifecycle: 'active_verified' } as any))
      .rejects.toThrow('lifecycle fields are managed');
  });

  test('updateBot updates and refreshes caches', async () => {
    const bot = await seedBot();
    const updated = await service.updateBot(bot._id.toString(), { channelId: '-100555' });
    expect(updated.channelId).toBe('-100555');
  });

  test('updateBot re-sorts a category cache holding multiple bots', async () => {
    // Two bots in the same category warmed into cache; updating one bumps its lastUsed,
    // exercising updateBot's filter+concat+sort comparator across multiple entries.
    const a = await seedBot({ category: ChannelCategory.UNVDS, lastUsed: new Date(1000) });
    const b = await seedBot({ category: ChannelCategory.UNVDS, lastUsed: new Date(2000) });
    await service.getBots(ChannelCategory.UNVDS); // warm category cache with both

    const updated = await service.updateBot(a._id.toString(), { channelId: '-100888' });
    expect(updated.channelId).toBe('-100888');

    const cached = await service.getBots(ChannelCategory.UNVDS);
    expect(cached.length).toBe(2);
    // `a` was just updated (lastUsed=now, newest) so it should sort last; `b` stays first.
    expect(cached[0]._id.toString()).toBe(b._id.toString());
    expect(cached[cached.length - 1]._id.toString()).toBe(a._id.toString());
  });

  test('deleteBot re-sorts the remaining bots in a multi-bot category cache', async () => {
    const a = await seedBot({ category: ChannelCategory.HTTP_FAILURES, lastUsed: new Date(1000) });
    const b = await seedBot({ category: ChannelCategory.HTTP_FAILURES, lastUsed: new Date(2000) });
    const c = await seedBot({ category: ChannelCategory.HTTP_FAILURES, lastUsed: new Date(3000) });
    await service.getBots(ChannelCategory.HTTP_FAILURES); // warm with three

    await service.deleteBot(b._id.toString());

    const cached = await service.getBots(ChannelCategory.HTTP_FAILURES);
    expect(cached.length).toBe(2);
    expect(cached.map(x => x._id.toString())).toEqual([a._id.toString(), c._id.toString()]);
  });

  test('updateBot throws NotFound', async () => {
    const oid = new mongoose.Types.ObjectId().toString();
    await expect(service.updateBot(oid, { channelId: 'x' })).rejects.toBeInstanceOf(NotFoundException);
  });

  test('deleteBot removes and updates cache', async () => {
    const bot = await seedBot();
    await service.getBotById(bot._id.toString()); // warm cache
    await service.deleteBot(bot._id.toString());
    expect(await model.findById(bot._id)).toBeNull();
  });

  test('deleteBot throws NotFound', async () => {
    const oid = new mongoose.Types.ObjectId().toString();
    await expect(service.deleteBot(oid)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('BotsService - send by botId (executeSend* paths)', () => {
  test('sendMessageByBotId success → stats incremented', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendMessageByBotId(bot._id.toString(), { title: 'hello' });
    expect(ok).toBe(true);
    expect(mockedAxios.post).toHaveBeenCalled();
  });

  test('sendMessageByBotId with allowServiceName=false', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendMessageByBotId(bot._id.toString(), { title: 'plain' }, undefined, false);
    expect(ok).toBe(true);
  });

  test('executeSendMessage returns false when ok=false (logs description)', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: false, description: 'bad chat' }));
    const ok = await service.sendMessageByBotId(bot._id.toString(), { title: 'hi' });
    expect(ok).toBe(false);
  });

  test('executeSendMessage returns false when axios throws', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockRejectedValue(new Error('boom'));
    const ok = await service.sendMessageByBotId(bot._id.toString(), { title: 'hi' });
    expect(ok).toBe(false);
  });

  test('sendPhotoByBotId (buffer media) success', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendPhotoByBotId(bot._id.toString(), Buffer.from('img'), { caption: 'cap', parseMode: 'HTML' });
    expect(ok).toBe(true);
  });

  test('sendVideoByBotId (string media, with video options + thumbnail buffer)', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendVideoByBotId(bot._id.toString(), 'http://x/v.mp4', {
      duration: 10, width: 100, height: 100, supportsStreaming: true,
      disableNotification: true, replyToMessageId: 5, allowSendingWithoutReply: true,
      protectContent: true, hasSpoiler: true, thumbnail: Buffer.from('t'),
    } as any);
    expect(ok).toBe(true);
  });

  test('sendAudioByBotId (audio specific options + string thumbnail)', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendAudioByBotId(bot._id.toString(), Buffer.from('a'), {
      duration: 30, performer: 'X', title: 'Y', thumbnail: 'http://x/t.jpg',
    } as any);
    expect(ok).toBe(true);
  });

  test('sendDocumentByBotId (disableContentTypeDetection)', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendDocumentByBotId(bot._id.toString(), Buffer.from('d'), {
      disableContentTypeDetection: true,
    } as any);
    expect(ok).toBe(true);
  });

  test('sendVoiceByBotId (duration)', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendVoiceByBotId(bot._id.toString(), Buffer.from('v'), { duration: 5 } as any);
    expect(ok).toBe(true);
  });

  test('sendAnimationByBotId', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendAnimationByBotId(bot._id.toString(), Buffer.from('an'), { duration: 3, width: 10, height: 10 } as any);
    expect(ok).toBe(true);
  });

  test('sendStickerByBotId (emoji)', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendStickerByBotId(bot._id.toString(), Buffer.from('s'), { emoji: '🔥' } as any);
    expect(ok).toBe(true);
  });

  test('executeSendMedia returns false on ok=false', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: false, description: 'fail' }));
    const ok = await service.sendPhotoByBotId(bot._id.toString(), 'http://x/p.jpg');
    expect(ok).toBe(false);
  });

  test('executeSendMedia returns false on throw', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockRejectedValue(new Error('boom'));
    const ok = await service.sendPhotoByBotId(bot._id.toString(), 'http://x/p.jpg');
    expect(ok).toBe(false);
  });

  test('a failed Telegram send skips stat increments across every media type', async () => {
    // Operational outage: the bot token is revoked so every media send returns ok=false.
    // Each sendXxxByBotId must take its `if (success)` false branch and skip the stat bump.
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: false, description: 'bot was blocked' }));
    const id = bot._id.toString();

    expect(await service.sendVideoByBotId(id, 'http://x/v.mp4')).toBe(false);
    expect(await service.sendAudioByBotId(id, 'http://x/a.mp3')).toBe(false);
    expect(await service.sendDocumentByBotId(id, 'http://x/d.pdf')).toBe(false);
    expect(await service.sendVoiceByBotId(id, 'http://x/voice.ogg')).toBe(false);
    expect(await service.sendAnimationByBotId(id, 'http://x/anim.gif')).toBe(false);
    expect(await service.sendStickerByBotId(id, 'http://x/s.webp')).toBe(false);
    expect(await service.sendMessageByBotId(id, { title: 'hi' })).toBe(false);

    // No stats persisted because every send failed.
    const persisted = await model.findById(bot._id);
    expect(persisted.stats.videosSent).toBe(0);
    expect(persisted.stats.audiosSent).toBe(0);
    expect(persisted.stats.documentsSent).toBe(0);
    expect(persisted.stats.voicesSent).toBe(0);
    expect(persisted.stats.animationsSent).toBe(0);
    expect(persisted.stats.stickersSent).toBe(0);
  });
});

describe('BotsService - media group', () => {
  test('sendMediaGroupByBotId success (video + audio + buffer + thumbnail)', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendMediaGroupByBotId(bot._id.toString(), [
      { type: 'video', media: Buffer.from('v'), caption: 'c', parseMode: 'HTML', hasSpoiler: true, duration: 5, width: 1, height: 1, supportsStreaming: true, thumbnail: Buffer.from('t') },
      { type: 'audio', media: 'http://x/a.mp3', duration: 10, performer: 'P', title: 'T', extension: 'mp3' },
      { type: 'photo', media: Buffer.from('p') },
    ], { disableNotification: true, replyToMessageId: 1, allowSendingWithoutReply: true, protectContent: true });
    expect(ok).toBe(true);
  });

  test('sendMediaGroupByBotId with bare video/audio items and a no-extension buffer photo', async () => {
    // A simple album where the video/audio items omit all optional metadata, the photo is a
    // raw buffer with no extension, and the options object carries no flags. Exercises the
    // "absent option" (false) side of the per-item and album-level conditionals.
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendMediaGroupByBotId(bot._id.toString(), [
      { type: 'video', media: 'http://x/v.mp4' },        // no duration/width/height/streaming
      { type: 'audio', media: 'http://x/a.mp3' },        // no duration/performer/title
      { type: 'photo', media: Buffer.from('p') },        // buffer, no extension -> default ext
    ], {} as any); // options present but every flag falsy
    expect(ok).toBe(true);
  });

  test('sendMediaGroupByBotId returns false on ok=false', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: false, description: 'x' }));
    const ok = await service.sendMediaGroupByBotId(bot._id.toString(), [{ type: 'photo', media: 'http://x/p.jpg' }]);
    expect(ok).toBe(false);
  });

  test('sendMediaGroupByBotId returns false on throw', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockRejectedValue(new Error('boom'));
    const ok = await service.sendMediaGroupByBotId(bot._id.toString(), [{ type: 'photo', media: 'http://x/p.jpg' }]);
    expect(ok).toBe(false);
  });
});

describe('BotsService - sendByCategoryWithFailover', () => {
  test('no bots in category → false', async () => {
    const ok = await service.sendMessageByCategory(ChannelCategory.SAVED_MESSAGES, { title: 'hi' });
    expect(ok).toBe(false);
  });

  test('all non-verified bots → false and makes zero Telegram send calls', async () => {
    await seedBot({ category: ChannelCategory.SAVED_MESSAGES, status: 'inactive', lifecycle: 'pending_admin' });
    await seedBot({ category: ChannelCategory.SAVED_MESSAGES, status: 'inactive', lifecycle: 'dead_token' });

    expect(await service.sendMessageByCategory(ChannelCategory.SAVED_MESSAGES, { title: 'hi' })).toBe(false);
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  test('all bots fail → false', async () => {
    await seedBot({ category: ChannelCategory.HTTP_FAILURES });
    await seedBot({ category: ChannelCategory.HTTP_FAILURES });
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: false, description: 'nope' }));
    const ok = await service.sendMessageByCategory(ChannelCategory.HTTP_FAILURES, { title: 'hi' });
    expect(ok).toBe(false);
  });

  test('first fails second succeeds → true (failover)', async () => {
    await seedBot({ category: ChannelCategory.UNAUTH_CALLS, lastUsed: new Date(1000) });
    await seedBot({ category: ChannelCategory.UNAUTH_CALLS, lastUsed: new Date(2000) });
    mockedAxios.post
      .mockResolvedValueOnce(axiosOk({ ok: false, description: 'fail' }))
      .mockResolvedValueOnce(axiosOk({ ok: true }));
    const ok = await service.sendMessageByCategory(ChannelCategory.UNAUTH_CALLS, { title: 'hi' });
    expect(ok).toBe(true);
  });

  test('category cache miss path inside failover then success', async () => {
    await seedBot({ category: ChannelCategory.CLIENT_PROMOTIONS_1 });
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    // service has empty cache → triggers db fetch inside failover
    const ok = await service.sendPhotoByCategory(ChannelCategory.CLIENT_PROMOTIONS_1, 'http://x/p.jpg');
    expect(ok).toBe(true);
  });

  test('other category senders route through failover', async () => {
    await seedBot({ category: ChannelCategory.CLIENT_PROMOTIONS_2 });
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    expect(await service.sendVideoByCategory(ChannelCategory.CLIENT_PROMOTIONS_2, 'u')).toBe(true);
    expect(await service.sendAudioByCategory(ChannelCategory.CLIENT_PROMOTIONS_2, 'u')).toBe(true);
    expect(await service.sendDocumentByCategory(ChannelCategory.CLIENT_PROMOTIONS_2, 'u')).toBe(true);
    expect(await service.sendVoiceByCategory(ChannelCategory.CLIENT_PROMOTIONS_2, 'u')).toBe(true);
    expect(await service.sendAnimationByCategory(ChannelCategory.CLIENT_PROMOTIONS_2, 'u')).toBe(true);
    expect(await service.sendStickerByCategory(ChannelCategory.CLIENT_PROMOTIONS_2, 'u')).toBe(true);
    expect(await service.sendMediaGroupByCategory(ChannelCategory.CLIENT_PROMOTIONS_2, [{ type: 'photo', media: 'u' }])).toBe(true);
  });
});

describe('BotsService - self-healing around bots that cannot reach their channel (2026-10-17)', () => {
  const chatNotFound = () => Object.assign(new Error('Request failed with status code 400'), {
    response: { status: 400, data: { ok: false, description: 'Bad Request: chat not found' } },
  });

  test('a send failing with "chat not found" is benched (not retried first, no error notice) and demoted after getChat confirms', async () => {
    (service as any).sleep = jest.fn(async () => undefined);
    await seedBot({ category: ChannelCategory.CLIENT_UPDATES, token: 'tok-gone', lastUsed: new Date(1000), lifecycle: 'active_verified', status: 'active' });
    await seedBot({ category: ChannelCategory.CLIENT_UPDATES, token: 'tok-ok', lastUsed: new Date(2000), lifecycle: 'active_verified', status: 'active' });
    mockedAxios.post.mockImplementation(async (url: string) => {
      if (url.includes('bottok-gone/')) throw chatNotFound();
      return axiosOk({ ok: true }) as any;
    });
    mockedAxios.get.mockImplementation(async (url: string) => {
      if (url.includes('bottok-gone/getChat')) throw chatNotFound();
      return { status: 200, data: { ok: true, result: {} } } as any;
    });
    const parseErrorSpy = jest.spyOn(require('../../../utils/parseError'), 'parseError');

    expect(await service.sendMessageByCategory(ChannelCategory.CLIENT_UPDATES, { title: 'one' })).toBe(true);
    expect(await service.sendMessageByCategory(ChannelCategory.CLIENT_UPDATES, { title: 'two' })).toBe(true);

    const tried = mockedAxios.post.mock.calls.map(([url]) => String(url).includes('bottok-gone/') ? 'gone' : 'ok');
    expect(tried).toEqual(['gone', 'ok', 'ok']);
    expect(parseErrorSpy.mock.calls.some(([, prefix]) => /tok-gone|Failed to execute sendMessage/.test(String(prefix)) )).toBe(false);
    // The getChat confirm runs in the background: poll (bounded) instead of a fixed sleep.
    for (let i = 0; i < 100 && (await model.findOne({ token: 'tok-gone' })).lifecycle !== 'pending_admin'; i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    expect((await model.findOne({ token: 'tok-gone' })).lifecycle).toBe('pending_admin');
    expect((await model.findOne({ token: 'tok-ok' })).lifecycle).toBe('active_verified');
    parseErrorSpy.mockRestore();
  });

  test('the 3-hourly reach sweep demotes an active bot that cannot reach its channel, using only getChat', async () => {
    (service as any).sleep = jest.fn(async () => undefined);
    await seedBot({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, token: 'tok-gone', lifecycle: 'active_verified', status: 'active' });
    await seedBot({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, token: 'tok-ok', lifecycle: 'active_verified', status: 'active' });
    await seedBot({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, token: 'tok-pending', lifecycle: 'pending_admin', status: 'inactive' });
    mockedAxios.get.mockImplementation(async (url: string) => {
      if (url.includes('/getMe')) throw new Error('sweep must not call getMe');
      if (url.includes('bottok-gone/getChat')) throw chatNotFound();
      return { status: 200, data: { ok: true, result: {} } } as any;
    });

    expect(await service.sweepChannelReach()).toEqual({ probed: 2, demoted: 1 });
    expect((await model.findOne({ token: 'tok-gone' })).lifecycle).toBe('pending_admin');
    expect((await model.findOne({ token: 'tok-ok' })).lifecycle).toBe('active_verified');
    expect(mockModuleRef.get).not.toHaveBeenCalled(); // no Telegram account service touched
  });

  test('pending-admin repair takes the neediest category first, not the oldest bot', async () => {
    (service as any).sleep = jest.fn(async () => undefined);
    // UNAUTH_CALLS has 3 senders and an OLDER pending bot; CLIENT_UPDATES has none and a newer pending bot.
    for (let i = 0; i < 3; i++) await seedBot({ category: ChannelCategory.UNAUTH_CALLS, channelId: '-100u', lifecycle: 'active_verified', status: 'active' });
    await seedBot({ category: ChannelCategory.UNAUTH_CALLS, channelId: '-100u', username: 'spare_bot', lifecycle: 'pending_admin', status: 'inactive', nextRepairAt: new Date(1) });
    await seedBot({ category: ChannelCategory.CLIENT_UPDATES, channelId: '-100c', username: 'needed_bot', lifecycle: 'pending_admin', status: 'inactive', nextRepairAt: new Date(2) });

    const res = await service.reconcilePendingAdminBotsNow({ dryRun: true, pendingLimit: 1 });

    expect(res.proposedActions).toEqual(['reconcile pending-admin @needed_bot in -100c']);
  });
});

describe('BotsService - channel admin facts via the Bot API (no account activity), 2026-10-17', () => {
  const CRITICAL = { mobile: '919600000282', tgId: '5817107227', session: 's1' }; // @myvcacc
  const OTHER = { mobile: '917000007937', tgId: '6100873717', session: 's2' };
  let telegramService: any;

  beforeEach(() => {
    process.env.channelManagerBackup = CRITICAL.mobile;
    telegramService = {
      getGroupAdmins: jest.fn(async () => { throw new Error('account scan must not run'); }),
      getChannelAbout: jest.fn(async () => { throw new Error('account About read must not run'); }),
    };
    const usersService = {
      search: jest.fn(async (q: any) => [CRITICAL, OTHER].filter(u => q?.tgId?.$in?.includes(u.tgId) || q?.mobile?.$in?.includes(u.mobile) || q?.mobile === u.mobile)),
    };
    mockModuleRef.get.mockImplementation((token: any) => {
      const name = token?.name || String(token);
      if (/Telegram/i.test(name)) return telegramService;
      if (/Users/i.test(name)) return usersService;
      return {};
    });
    (service as any).sleep = jest.fn(async () => undefined);
  });
  afterEach(() => { delete process.env.channelManagerBackup; });

  test('finds our admin through a channel bot and prefers another account over the critical @myvcacc', async () => {
    await seedBot({ category: ChannelCategory.ACCOUNT_LOGIN_FAILURES, channelId: '-100alf', token: 'tok-reader', lifecycle: 'active_verified', status: 'active' });
    mockedAxios.get.mockReset().mockImplementation(async (url: string) => {
      if (url.includes('/getChatAdministrators')) return { data: { ok: true, result: [
        { user: { id: 5817107227, is_bot: false }, status: 'creator' },
        { user: { id: 6100873717, is_bot: false }, status: 'administrator', can_promote_members: true, can_post_messages: true },
        { user: { id: 111, is_bot: true }, status: 'administrator', can_promote_members: true },
      ] } } as any;
      if (url.includes('/getChat')) return { data: { ok: true, result: { description: '' } } } as any;
      throw new Error(`unexpected ${url}`);
    });

    expect(await (service as any).resolveChannelAdminMobile('-100alf')).toBe(OTHER.mobile);
    expect(telegramService.getGroupAdmins).not.toHaveBeenCalled();
    expect(telegramService.getChannelAbout).not.toHaveBeenCalled();
  });

  test('uses the critical account when it is the only one of ours that can add bots', async () => {
    await seedBot({ category: ChannelCategory.HTTP_FAILURES, channelId: '-100http', token: 'tok-reader2', lifecycle: 'active_verified', status: 'active' });
    mockedAxios.get.mockReset().mockImplementation(async (url: string) => {
      if (url.includes('/getChatAdministrators')) return { data: { ok: true, result: [
        { user: { id: 5817107227, is_bot: false }, status: 'administrator', can_promote_members: true },
        { user: { id: 6100873717, is_bot: false }, status: 'administrator', can_promote_members: false },
      ] } } as any;
      return { data: { ok: true, result: { description: '' } } } as any;
    });

    expect(await (service as any).resolveChannelAdminMobile('-100http')).toBe(CRITICAL.mobile);
  });

  test('admin coverage: counts our accounts that can add bots per channel (0 = alert, 1 = single point)', async () => {
    await seedBot({ category: ChannelCategory.WEB_TELEMETRY, channelId: '-100web', token: 'tok-web', lifecycle: 'active_verified', status: 'active' });
    await seedBot({ category: ChannelCategory.ACCOUNT_LOGIN_FAILURES, channelId: '-100alf', token: 'tok-alf', lifecycle: 'active_verified', status: 'active' });
    mockedAxios.get.mockReset().mockImplementation(async (url: string, cfg?: any) => {
      if (url.includes('/getChatAdministrators')) {
        const result = cfg?.params?.chat_id === '-100web'
          ? [{ user: { id: 999, is_bot: false }, status: 'creator' }] // a human who is not one of ours
          : [{ user: { id: 5817107227, is_bot: false }, status: 'creator' }, { user: { id: 6100873717, is_bot: false }, status: 'administrator', can_promote_members: true }];
        return { data: { ok: true, result } } as any;
      }
      return { data: { ok: true, result: { description: '' } } } as any;
    });

    const coverage = await (service as any).auditAdminCoverage();

    expect(coverage).toEqual(expect.arrayContaining([
      { category: 'WEB_TELEMETRY', channelId: '-100web', repairAdmins: 0 },
      { category: 'ACCOUNT_LOGIN_FAILURES', channelId: '-100alf', repairAdmins: 2 },
    ]));
  });

  test('a newly added bot confirms itself with getChatMember; no account read-back', async () => {
    mockedAxios.get.mockReset().mockImplementation(async (url: string) => {
      if (url.includes('bottok-new/getChatMember')) return { data: { ok: true, result: { status: 'administrator' } } } as any;
      throw new Error(`unexpected ${url}`);
    });
    expect(await (service as any).verifyBotIsChannelAdmin('-100x', '42', 'tok-new')).toBe(true);
    expect(telegramService.getGroupAdmins).not.toHaveBeenCalled();

    mockedAxios.get.mockReset().mockRejectedValue({ response: { status: 400, data: { ok: false, description: 'Bad Request: chat not found' } } });
    expect(await (service as any).verifyBotIsChannelAdmin('-100x', '42', 'tok-new')).toBe(false);
    expect(telegramService.getGroupAdmins).not.toHaveBeenCalled();
  });
});

describe('BotsService - per-channel repair admins (random dormant account per chat, @myvcacc backup), 2026-10-17', () => {
  const CRITICAL = { mobile: '919600000282', tgId: '5817107227', session: 's-crit' };
  const D1 = { mobile: '923000000001', tgId: '7000000001', session: 's-d1' };
  const D2 = { mobile: '923000000002', tgId: '7000000002', session: 's-d2' };
  const D3 = { mobile: '923000000003', tgId: '7000000003', session: 's-d3' };
  let telegramService: any;
  let usersService: any;
  let admins: Record<string, any[]>;
  let botApiCalls: Array<{ method: string; params: any }>;

  function wire(users: any[] = [CRITICAL], dormant: any[] = [D1, D2, D3]) {
    process.env.channelManagerBackup = CRITICAL.mobile;
    botApiCalls = [];
    telegramService = {
      joinByInviteLink: jest.fn(async () => undefined),
      promoteBotInChannel: jest.fn(async () => undefined),
      getGroupAdmins: jest.fn(async () => { throw new Error('account scan must not run'); }),
      getChannelAbout: jest.fn(async () => ''),
    };
    usersService = {
      search: jest.fn(async (q: any) => users.filter(u => q?.tgId?.$in?.includes(u.tgId) || q?.mobile?.$in?.includes(u.mobile) || q?.mobile === u.mobile)),
      getDormantAccounts: jest.fn(async () => dormant),
    };
    mockModuleRef.get.mockImplementation((token: any) => {
      const name = token?.name || String(token);
      if (/Telegram/i.test(name)) return telegramService;
      if (/Users/i.test(name)) return usersService;
      return {};
    });
    (service as any).sleep = jest.fn(async () => undefined);
    (service as any).humanDelay = jest.fn(async () => undefined);
  }
  function botApi(rights: Record<string, Record<string, boolean>>, promote?: (p: any) => any) {
    mockedAxios.get.mockReset().mockImplementation(async (url: string, cfg?: any) => {
      const method = String(url).split('/').pop() as string;
      const token = String(url).match(/bot([^/]+)\//)?.[1] || '';
      const p = cfg?.params || {};
      if (method === 'getChatAdministrators') return { data: { ok: true, result: admins[p.chat_id] || [] } } as any;
      if (method === 'getChat') return { data: { ok: true, result: { description: '' } } } as any;
      if (method === 'getChatMember') return rights[token] ? { data: { ok: true, result: { status: 'administrator', ...rights[token] } } } as any : { data: { ok: false } } as any;
      botApiCalls.push({ method, params: p });
      if (method === 'createChatInviteLink') return { data: { ok: true, result: { invite_link: 'https://t.me/+abcHASH' } } } as any;
      if (method === 'promoteChatMember') {
        const custom = promote?.(p);
        if (custom) return custom;
        admins[p.chat_id] = [...(admins[p.chat_id] || []), { user: { id: Number(p.user_id), is_bot: false }, status: 'administrator', can_promote_members: true }];
        return { data: { ok: true, result: true } } as any;
      }
      if (method === 'revokeChatInviteLink') return { data: { ok: true, result: {} } } as any;
      throw new Error(`unexpected ${method}`);
    });
  }
  const httpBot = () => seedBot({ category: ChannelCategory.HTTP_FAILURES, channelId: '-100http', token: 'tok-p', username: 'promoter_bot', lifecycle: 'active_verified', status: 'active' });
  afterEach(() => { delete process.env.channelManagerBackup; delete process.env.channelManagerPrimary; });

  test('a random dormant account joins by a bot invite link and the bot promotes it; no @SpamBot check, @myvcacc untouched', async () => {
    wire();
    await httpBot();
    admins = { '-100http': [{ user: { id: 5817107227, is_bot: false }, status: 'administrator', can_promote_members: true }] };
    botApi({ 'tok-p': { can_promote_members: true, can_invite_users: true, can_post_messages: true } });

    const res = await (service as any).ensureManagerCoverage(false);

    expect(res.failures).toEqual([]);
    expect(telegramService.joinByInviteLink).toHaveBeenCalledWith(D1.mobile, 'https://t.me/+abcHASH');
    expect(botApiCalls.map(c => c.method)).toEqual(['createChatInviteLink', 'promoteChatMember', 'revokeChatInviteLink']);
    expect(botApiCalls[1].params).toMatchObject({ chat_id: '-100http', user_id: D1.tgId, can_promote_members: true });
    expect(telegramService.promoteBotInChannel).not.toHaveBeenCalled();
    expect(mockProbeSpamBot).not.toHaveBeenCalled();
    expect(res.coverage).toBe('Own repair admin (besides @myvcacc) in 0/1 chats (next: HTTP_FAILURES)');
  });

  test('try-and-fail: a dormant account whose join fails is skipped and the next one is used', async () => {
    wire();
    await httpBot();
    admins = { '-100http': [] };
    botApi({ 'tok-p': { can_promote_members: true, can_invite_users: true } });
    telegramService.joinByInviteLink.mockImplementation(async (mobile: string) => {
      if (mobile === D1.mobile) throw Object.assign(new Error('A wait of 300 seconds is required'), { errorMessage: 'FLOOD_WAIT_300' });
    });

    const res = await (service as any).ensureManagerCoverage(false);

    expect(telegramService.joinByInviteLink.mock.calls.map((c: any[]) => c[0])).toEqual([D1.mobile, D2.mobile]);
    expect(botApiCalls.filter(c => c.method === 'promoteChatMember').map(c => c.params.user_id)).toEqual([D2.tgId]);
    expect(botApiCalls.filter(c => c.method === 'revokeChatInviteLink')).toHaveLength(2);
    expect(res.stopPrivilegedWork).toBe(false);
    expect(res.failures).toEqual([expect.stringMatching(/HTTP_FAILURES: join for repair admin …0001 failed/)]);
    // D1 stays skipped on the next run
    expect((service as any).adminActionBlocked(D1.mobile)).toBe(true);
  });

  test('stops after maxRepairAdminTries accounts fail', async () => {
    wire();
    await httpBot();
    admins = { '-100http': [] };
    botApi({ 'tok-p': { can_promote_members: true, can_invite_users: true } });
    telegramService.joinByInviteLink.mockRejectedValue(new Error('AUTH_KEY_UNREGISTERED'));

    const res = await (service as any).ensureManagerCoverage(false);

    expect(telegramService.joinByInviteLink).toHaveBeenCalledTimes(2);
    expect(res.failures).toHaveLength(2);
  });

  test('a bot-side promote failure is not blamed on the account and no other account is tried', async () => {
    wire();
    await httpBot();
    admins = { '-100http': [] };
    botApi({ 'tok-p': { can_promote_members: true, can_invite_users: true } }, () => ({ data: { ok: false, description: 'Bad Request: not enough rights' } }));

    const res = await (service as any).ensureManagerCoverage(false);

    expect(telegramService.joinByInviteLink).toHaveBeenCalledTimes(1);
    expect((service as any).adminActionBlocked(D1.mobile)).toBe(false);
    expect(res.failures).toEqual([expect.stringMatching(/promote for repair admin …0001 failed: promoteChatMember: Bad Request: not enough rights/)]);
  });

  test('each chat gets a different account: accounts already managing a chat are not picked again', async () => {
    wire([CRITICAL, D1], [D1, D2]);
    await seedBot({ category: ChannelCategory.HTTP_FAILURES, channelId: '-100a', token: 'tok-a', lifecycle: 'active_verified', status: 'active' });
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100b', token: 'tok-b', lifecycle: 'active_verified', status: 'active' });
    await seedBot({ category: ChannelCategory.PROM_LOGS1, channelId: '-100c', token: 'tok-c', lifecycle: 'active_verified', status: 'active' });
    admins = { '-100a': [{ user: { id: 7000000001, is_bot: false }, status: 'administrator', can_promote_members: true }], '-100b': [], '-100c': [] };
    botApi({ 'tok-b': { can_promote_members: true, can_invite_users: true }, 'tok-c': { can_promote_members: true, can_invite_users: true } });

    const res = await (service as any).ensureManagerCoverage(false);

    expect(res.coverage).toBe('Own repair admin (besides @myvcacc) in 1/3 chats (next: UNVDS)');
    expect(telegramService.joinByInviteLink).toHaveBeenCalledTimes(1); // one chat per run
    expect(telegramService.joinByInviteLink).toHaveBeenCalledWith(D2.mobile, 'https://t.me/+abcHASH');
  });

  test('fail closed (owner 2026-12-07): a failed dormant read (e.g. client-channel owner read) skips the repair and says why', async () => {
    wire();
    await httpBot();
    admins = { '-100http': [] };
    botApi({ 'tok-p': { can_promote_members: true, can_invite_users: true } });
    usersService.getDormantAccounts.mockRejectedValue(new Error('clientChannels owner read: mongo down'));

    const res = await (service as any).ensureManagerCoverage(false);

    expect(res.failures).toEqual(['HTTP_FAILURES: repair admin skipped, dormant account read failed: clientChannels owner read: mongo down']);
    expect(telegramService.joinByInviteLink).not.toHaveBeenCalled();
    expect(botApiCalls).toEqual([]);
  });

  test('a chat whose only add-admins account is @myvcacc is not covered', async () => {
    wire();
    await httpBot();
    admins = { '-100http': [{ user: { id: 5817107227, is_bot: false }, status: 'creator' }] };
    botApi({ 'tok-p': { can_promote_members: true, can_invite_users: true } });

    const res = await (service as any).ensureManagerCoverage(true);

    expect(res.coverage).toMatch(/in 0\/1 chats/);
    expect(res.proposedActions).toEqual(['add a random dormant account as repair admin in HTTP_FAILURES (join by one-use invite link, promoted by @promoter_bot)']);
    expect(botApiCalls).toEqual([]);
    expect(usersService.getDormantAccounts).not.toHaveBeenCalled();
    expect(telegramService.joinByInviteLink).not.toHaveBeenCalled();
  });

  test('no bot can promote there: @myvcacc (the only admin) grants one bot add-admins; nothing else this run', async () => {
    wire();
    await seedBot({ category: ChannelCategory.CLIENT_UPDATES, channelId: '-100cu', token: 'tok-cu', username: 'cu_bot', lifecycle: 'active_verified', status: 'active' });
    admins = { '-100cu': [{ user: { id: 5817107227, is_bot: false }, status: 'creator' }] };
    botApi({ 'tok-cu': { can_promote_members: false, can_invite_users: true } });

    const res = await (service as any).ensureManagerCoverage(false);

    expect(telegramService.promoteBotInChannel).toHaveBeenCalledWith(CRITICAL.mobile, '-100cu', 'tok-cu', 'cu_bot', expect.objectContaining({ addAdmins: true }));
    expect(telegramService.joinByInviteLink).not.toHaveBeenCalled();
    expect(mockProbeSpamBot).not.toHaveBeenCalled();
    expect(res.failures).toEqual([]);
  });

  test('adding a new bot: when the first admin account fails it is skipped and the next one promotes', async () => {
    const OTHER = { mobile: '917000007937', tgId: '6100873717', session: 's-o' };
    wire([CRITICAL, OTHER]);
    telegramService.getBotInfo = jest.fn(async () => ({ id: 999 }));
    await seedBot({ category: ChannelCategory.ACCOUNT_LOGIN_FAILURES, channelId: '-100alf', token: 'tok-r', lifecycle: 'active_verified', status: 'active' });
    admins = { '-100alf': [{ user: { id: 5817107227, is_bot: false }, status: 'creator' }, { user: { id: 6100873717, is_bot: false }, status: 'creator' }] };
    botApi({});
    telegramService.promoteBotInChannel.mockImplementation(async (mobile: string) => {
      if (mobile === OTHER.mobile) throw Object.assign(new Error('PEER_FLOOD'), { errorMessage: 'PEER_FLOOD' });
    });

    await expect((service as any).addBotToChannelAsAdmin('-100alf', 'tok-new', 'new_bot')).resolves.toBe('999');

    expect(telegramService.promoteBotInChannel.mock.calls.map((c: any[]) => c[0])).toEqual([OTHER.mobile, CRITICAL.mobile]);
    expect((service as any).adminActionBlocked(OTHER.mobile)).toBe(true);
    expect(mockProbeSpamBot).not.toHaveBeenCalled();
  });

  test('repairs prefer other admin accounts, @myvcacc last, and skip one whose last action failed', async () => {
    const OTHER = { mobile: '917000007937', tgId: '6100873717', session: 's-o' };
    wire([CRITICAL, OTHER]);
    await seedBot({ category: ChannelCategory.ACCOUNT_LOGIN_FAILURES, channelId: '-100alf', token: 'tok-r', lifecycle: 'active_verified', status: 'active' });
    admins = { '-100alf': [
      { user: { id: 5817107227, is_bot: false }, status: 'creator' },
      { user: { id: 6100873717, is_bot: false }, status: 'administrator', can_promote_members: true },
    ] };
    botApi({});

    expect(await (service as any).resolveChannelAdminMobile('-100alf')).toBe(OTHER.mobile);
    (service as any).noteAdminActionFailure(OTHER.mobile, new Error('USER_RESTRICTED'));
    expect(await (service as any).resolveChannelAdminMobile('-100alf')).toBe(CRITICAL.mobile);
    expect(mockProbeSpamBot).not.toHaveBeenCalled();
  });
});

describe('BotsService - flushPendingStats', () => {
  test('no pending updates → early return', async () => {
    await expect((service as any).flushPendingStats()).resolves.toBeUndefined();
  });

  test('forced flush via maxPendingUpdates threshold writes to DB', async () => {
    const bot = await seedBot({ category: ChannelCategory.UNVDS });
    // Pre-seed cache pending stats to the threshold (99) so the next send (#100)
    // crosses maxPendingUpdates and forces a flush inside updateBotStats.
    const cache = (service as any).cache;
    const pending: Record<string, any> = {};
    for (let i = 0; i < 99; i++) {
      // Use valid ObjectId strings so the bulkWrite filter casts cleanly
      // (a bad cast throws and the whole bulkWrite is swallowed by the catch).
      pending[new mongoose.Types.ObjectId().toString()] = { messagesSent: 1, lastUsed: new Date() };
    }
    cache.set('pendingStats', pending);
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    const ok = await service.sendMessageByBotId(bot._id.toString(), { title: 'm' });
    expect(ok).toBe(true);
    // After forced flush the real bot's stat should be persisted to DB.
    const persisted = await model.findById(bot._id);
    expect(persisted.stats.messagesSent).toBeGreaterThanOrEqual(1);
  });

  test('flushPendingStats handles bulkWrite error', async () => {
    const cache = (service as any).cache;
    cache.set('pendingStats', { someId: { messagesSent: 1, photosSent: 2, videosSent: 1, documentsSent: 1, audiosSent: 1, voicesSent: 1, animationsSent: 1, stickersSent: 1, mediaGroupsSent: 1, lastUsed: new Date() } });
    const spy = jest.spyOn(model, 'bulkWrite').mockRejectedValueOnce(new Error('bulk fail'));
    await expect((service as any).flushPendingStats()).resolves.toBeUndefined();
    spy.mockRestore();
  });

  test('flushPendingStats writes only the touched stat fields (sparse update, no lastUsed)', async () => {
    // Realistic accrual: a bot only sent messages and photos in this window, with no lastUsed
    // recorded. The bulk $inc must include just those two fields and omit the $set for lastUsed,
    // exercising the false side of each per-field ternary.
    const bot = await seedBot({ stats: { ...baseStats } });
    const cache = (service as any).cache;
    cache.set('pendingStats', { [bot._id.toString()]: { messagesSent: 3, photosSent: 2 } });

    await (service as any).flushPendingStats();

    const updated = await model.findById(bot._id);
    expect(updated.stats.messagesSent).toBe(3);
    expect(updated.stats.photosSent).toBe(2);
    expect(updated.stats.videosSent).toBe(0); // untouched fields stay at zero
  });

  test('flushPendingStats writes all stat fields', async () => {
    const bot = await seedBot();
    const cache = (service as any).cache;
    cache.set('pendingStats', { [bot._id.toString()]: {
      messagesSent: 1, photosSent: 1, videosSent: 1, documentsSent: 1, audiosSent: 1,
      voicesSent: 1, animationsSent: 1, stickersSent: 1, mediaGroupsSent: 1, lastUsed: new Date(),
    } });
    await (service as any).flushPendingStats();
    const updated = await model.findById(bot._id);
    expect(updated.stats.messagesSent).toBe(1);
  });
});

describe('BotsService - getBotStatsByCategory', () => {
  test('aggregate (cache miss) then cache hit', async () => {
    await seedBot({ category: ChannelCategory.PROM_LOGS2, stats: { ...baseStats, messagesSent: 5 } });
    const stats = await service.getBotStatsByCategory(ChannelCategory.PROM_LOGS2);
    expect(stats.totalBots).toBe(1);
    expect(stats.totalMessagesSent).toBe(5);
    const cached = await service.getBotStatsByCategory(ChannelCategory.PROM_LOGS2);
    expect(cached.totalBots).toBe(1);
  });

  test('empty category returns default', async () => {
    const stats = await service.getBotStatsByCategory(ChannelCategory.VC_WARNINGS);
    expect(stats.totalBots).toBe(0);
  });
});

describe('BotsService - getDefaultExtension', () => {
  test('covers all branches', () => {
    const ext = (service as any).getDefaultExtension.bind(service);
    expect(ext('photo')).toBe('jpg');
    expect(ext('video')).toBe('mp4');
    expect(ext('audio')).toBe('mp3');
    expect(ext('document')).toBe('bin');
    expect(ext('weird')).toBe('dat');
  });
});

describe('BotsService - addMethodSpecificOptions videonote branch', () => {
  test('sendVideoNote with length and duration', () => {
    const FormData = require('form-data');
    const fd = new FormData();
    (service as any).addMethodSpecificOptions('sendVideoNote', { duration: 5, length: 100 }, fd);
    // no throw → branch covered
    expect(fd).toBeTruthy();
  });
});

describe('BotsService - validateAndReplaceBots + min-healthy top-up', () => {
  // Two distinct fake accounts: MANAGER promotes the new bot to channel admin (set as
  // channelManagerPrimary in tests); CREATOR is a separate foreign account that drives BotFather.
  // They must differ because bot CREATION deliberately excludes channel-manager accounts.
  const MANAGER = { mobile: '910000000001', username: 'manager1', tgId: '111', session: 'sess' };
  const CREATOR = { mobile: '920000000002', username: 'creator1', tgId: '222', session: 'sess' };
  let createdCount = 0;

  function wireHealthyDeps() {
    createdCount = 0;
    const telegramService = {
      // Each createBot returns a fresh valid token + username.
      createBot: jest.fn(async () => {
        createdCount++;
        return { botToken: `${700000000 + createdCount}:AAF${'x'.repeat(32)}`, username: `newbot_${createdCount}` };
      }),
      getBotInfo: jest.fn(async () => ({ id: `${900 + createdCount}`, username: `newbot_${createdCount}` })),
      promoteBotInChannel: jest.fn(async () => undefined),
      // resolveChannelAdminMobile scores admins by permissions and matches userId → our accounts;
      // verifyBotIsChannelAdmin checks the bot id is present. Return the MANAGER as a full-rights
      // admin (addAdmins+post so it's selected as promoter) + the just-created bot id.
      getGroupAdmins: jest.fn(async () => [
        { userId: MANAGER.tgId, rank: 'manager', permissions: { addAdmins: true, postMessages: true } },
        { userId: `${900 + createdCount}` },
      ]),
      // Description-first resolver reads channel About; empty → falls through to the admin scan.
      getChannelAbout: jest.fn(async () => ''),
    };
    const usersService = {
      // resolveChannelAdminMobile / getHealthyAccounts call search() — return the manager (admin).
      search: jest.fn(async (_q: any) => [MANAGER]),
      // provisionBotForCategory picks creators via getBotCreatorAccounts (foreign-first sample).
      getBotCreatorAccounts: jest.fn(async (_limit?: number) => [CREATOR]),
    };
    mockModuleRef.get.mockImplementation((token: any) => {
      const name = token?.name || String(token);
      if (/Telegram/i.test(name)) return telegramService;
      if (/Users/i.test(name)) return usersService;
      return {};
    });
    // fetchUsername (createBot persist) + checkBotToken both hit axios.get(getMe) → alive.
    mockedAxios.get.mockResolvedValue({ status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any);
    // notify() → sendMessageByCategory → axios.post; make it succeed silently.
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    // Neutralize the real timing guards (humanDelay 60-180s, verify settle 3s, getMe pacing 1.2s)
    // so provisioning completes instantly in unit tests instead of blowing the jest timeout.
    (service as any).humanDelay = jest.fn(async () => undefined);
    (service as any).sleep = jest.fn(async () => undefined);
    return { telegramService, usersService };
  }

  test('2026-11-23 CLIENT_UPDATES moved channel: top-up mints into the live bots\' channel, not the oldest retired row\'s', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    const { telegramService } = wireHealthyDeps();
    // Oldest doc: a retired bot on the old channel (frozen, kept as a record).
    await seedBot({ category: ChannelCategory.CLIENT_UPDATES, channelId: '-100old', status: 'inactive', lifecycle: 'manual_attention' } as any);
    await seedBot({ category: ChannelCategory.CLIENT_UPDATES, channelId: '-100new', status: 'active' });

    const res = await service.validateAndReplaceBots();

    expect(res.toppedUp).toBeGreaterThanOrEqual(1);
    const created = await model.find({ category: ChannelCategory.CLIENT_UPDATES, createdByMobile: CREATOR.mobile }).lean();
    expect(created.length).toBeGreaterThanOrEqual(1);
    expect(created.every(b => b.channelId === '-100new')).toBe(true);
    expect(telegramService.createBot).toHaveBeenCalled();
    delete process.env.channelManagerPrimary;
  });

  test('categoryTopUpChannelId: live bot wins; with none live, the newest doc wins over the oldest', () => {
    const pick = (list: any[]) => (service as any).categoryTopUpChannelId('CLIENT_UPDATES', list);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(pick([
      { category: 'CLIENT_UPDATES', channelId: '-100old', lifecycle: 'manual_attention', status: 'inactive', createdAt: new Date('2025-01-01') },
      { category: 'CLIENT_UPDATES', channelId: '-100new', lifecycle: 'active_verified', status: 'active', createdAt: new Date('2026-11-23') },
    ])).toBe('-100new');
    expect(pick([
      { category: 'CLIENT_UPDATES', channelId: '-100old', lifecycle: 'manual_attention', status: 'inactive', createdAt: new Date('2025-01-01') },
      { category: 'CLIENT_UPDATES', channelId: '-100new', lifecycle: 'pending_admin', status: 'inactive', createdAt: new Date('2026-11-23') },
    ])).toBe('-100new');
    expect(pick([])).toBeUndefined();
    expect(logSpy.mock.calls.map(c => String(c[0])).filter(l => l.includes('kind=topup_channel'))).toEqual([
      '[BotHealth] kind=topup_channel category=CLIENT_UPDATES channel=-100new source=live',
      '[BotHealth] kind=topup_channel category=CLIENT_UPDATES channel=-100new source=newest',
    ]);
    logSpy.mockRestore();
  });

  test('2026-11-27: the category\'s TELEGRAM_CHANNEL_CONFIG_* channel wins; else the most recently verified live bot', () => {
    const pick = (category: string, list: any[]) => (service as any).categoryTopUpChannelId(category, list);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const live = [
      // Oldest doc first (Mongo order): verified long ago.
      { category: 'CHANNEL_NOTIFICATIONS', channelId: '-100stale', lifecycle: 'active_verified', status: 'active', createdAt: new Date('2025-09-21'), lastAdminVerifiedAt: new Date('2026-10-01') },
      { category: 'CHANNEL_NOTIFICATIONS', channelId: '-100fresh', lifecycle: 'active_verified', status: 'active', createdAt: new Date('2025-09-20'), lastAdminVerifiedAt: new Date('2026-11-26') },
    ];
    try {
      expect(pick('CHANNEL_NOTIFICATIONS', live)).toBe('-100fresh');
      // Env key name differs from the category (prod: TELEGRAM_CHANNEL_CONFIG_CHANNEL_NOTIFIZ); the value names it.
      process.env.TELEGRAM_CHANNEL_CONFIG_CHANNEL_NOTIFIZ = '-100cfg::CHANNEL_NOTIFICATIONS::1:a,2:b';
      process.env.TELEGRAM_CHANNEL_CONFIG_OTHER = '-100other::USER_WARNINGS::3:c';
      expect(pick('CHANNEL_NOTIFICATIONS', live)).toBe('-100cfg');
      expect(pick('USER_WARNINGS', [])).toBe('-100other');
      expect(pick('UNVDS', [])).toBeUndefined();
      const lines = logSpy.mock.calls.map(c => String(c[0])).filter(l => l.includes('kind=topup_channel'));
      expect(lines).toEqual([
        '[BotHealth] kind=topup_channel category=CHANNEL_NOTIFICATIONS channel=-100fresh source=live',
        '[BotHealth] kind=topup_channel category=CHANNEL_NOTIFICATIONS channel=-100cfg source=config',
        '[BotHealth] kind=topup_channel category=USER_WARNINGS channel=-100other source=config',
      ]);
    } finally {
      delete process.env.TELEGRAM_CHANNEL_CONFIG_CHANNEL_NOTIFIZ;
      delete process.env.TELEGRAM_CHANNEL_CONFIG_OTHER;
      logSpy.mockRestore();
    }
  });

  describe('2026-11-27 CHANNEL_NOTIFICATIONS mint loop: no new bot while rights-refused bots are pending', () => {
    const RIGHTS_REASON = 'admin setup failed: 403: RIGHT_FORBIDDEN (caused by channels.EditAdmin)';
    function wireRightsRefused() {
      const deps = wireHealthyDeps();
      // Prod: the promoting admin lacks a right we ask for, so EditAdmin is refused for every bot.
      deps.telegramService.promoteBotInChannel = jest.fn(async () => { throw new Error('403: RIGHT_FORBIDDEN (caused by channels.EditAdmin)'); });
      deps.telegramService.getGroupAdmins = jest.fn(async () => [
        { userId: MANAGER.tgId, rank: 'manager', permissions: { addAdmins: true, postMessages: true } },
      ]);
      return deps;
    }

    test('dead-bot replacement is skipped and logged when a rights-refused bot is pending', async () => {
      process.env.channelManagerPrimary = MANAGER.mobile;
      const { telegramService } = wireRightsRefused();
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      mockedAxios.get.mockImplementation(async (url: string) => {
        if (url.includes('cn_dead')) throw { response: { status: 401 } };
        return { status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any;
      });
      await seedBot({ token: 'cn_dead', username: 'CHANNEL_NOTIFICATIONS_t3q_bot', category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', status: 'inactive', lifecycle: 'dead_token' } as any);
      await seedBot({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', status: 'active', lifecycle: 'active_verified' } as any);
      await seedBot({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', status: 'active', lifecycle: 'active_verified' } as any);
      await seedBot({ username: 'channelnotifications_hed_bot', category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', status: 'inactive', lifecycle: 'pending_admin', lifecycleReason: RIGHTS_REASON, repairAttempts: 1, nextRepairAt: new Date(Date.now() + 864e5) } as any);

      const res = await service.validateAndReplaceBots();

      expect(telegramService.createBot).not.toHaveBeenCalled();
      expect(res.replaced).toBe(0);
      expect(await model.countDocuments({ category: ChannelCategory.CHANNEL_NOTIFICATIONS })).toBe(4);
      const lines = logSpy.mock.calls.map(c => String(c[0]));
      expect(lines).toContain('[BotHealth] kind=mint_skipped reason=pending_rights path=replace category=CHANNEL_NOTIFICATIONS channel=-100cn pending=1 bot=@CHANNEL_NOTIFICATIONS_t3q_bot');
      expect(res.failures.some(f => f.startsWith('CHANNEL_NOTIFICATIONS: 1 minted bot(s) still pending_admin after a rights refusal'))).toBe(true);
      logSpy.mockRestore();
      delete process.env.channelManagerPrimary;
    });

    test('top-up below the floor does not mint while a rights-refused bot is pending', async () => {
      process.env.channelManagerPrimary = MANAGER.mobile;
      const { telegramService } = wireRightsRefused();
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      await seedBot({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', status: 'active', lifecycle: 'active_verified' } as any);
      await seedBot({ username: 'channelnotifications_mo2_bot', category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', status: 'inactive', lifecycle: 'pending_admin', lifecycleReason: RIGHTS_REASON, repairAttempts: 1 } as any);
      // Another category at its floor so nothing else mints.
      await seedBot({ category: ChannelCategory.USER_WARNINGS, channelId: '-100uw', status: 'active', lifecycle: 'active_verified' } as any);
      await seedBot({ category: ChannelCategory.USER_WARNINGS, channelId: '-100uw', status: 'active', lifecycle: 'active_verified' } as any);

      const res = await service.validateAndReplaceBots();

      expect(telegramService.createBot).not.toHaveBeenCalled();
      expect(res.toppedUp).toBe(0);
      const lines = logSpy.mock.calls.map(c => String(c[0]));
      expect(lines).toContain('[BotHealth] kind=mint_skipped reason=pending_rights path=topup category=CHANNEL_NOTIFICATIONS channel=-100cn pending=1');
      logSpy.mockRestore();
      delete process.env.channelManagerPrimary;
    });

    test('a pending bot that is not rights-refused does not block a replacement', async () => {
      process.env.channelManagerPrimary = MANAGER.mobile;
      const { telegramService } = wireHealthyDeps();
      mockedAxios.get.mockImplementation(async (url: string) => {
        if (url.includes('cn_dead')) throw { response: { status: 401 } };
        return { status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any;
      });
      await seedBot({ token: 'cn_dead', category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', status: 'inactive', lifecycle: 'dead_token' } as any);
      await seedBot({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', status: 'active', lifecycle: 'active_verified' } as any);
      await seedBot({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', status: 'inactive', lifecycle: 'pending_admin', lifecycleReason: 'awaiting channel-admin add', nextRepairAt: new Date(Date.now() + 864e5) } as any);

      await service.validateAndReplaceBots();

      expect(telegramService.createBot).toHaveBeenCalled();
      delete process.env.channelManagerPrimary;
    });
  });

  test('category below floor (1 live) → tops up to 2 by provisioning a new bot', async () => {
    // Use configured channel-manager so resolveChannelAdminMobile finds an admin.
    process.env.channelManagerPrimary = MANAGER.mobile;
    wireHealthyDeps();
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100999', status: 'active' });

    const res = await service.validateAndReplaceBots();

    expect(res.toppedUp).toBeGreaterThanOrEqual(1);
    // UNVDS should now have 2 live bots (1 seeded + 1 provisioned).
    const live = await model.find({ category: ChannelCategory.UNVDS, status: { $ne: 'inactive' } });
    expect(live.length).toBeGreaterThanOrEqual(2);
    delete process.env.channelManagerPrimary;
  });

  test('category already at floor (2 live) → no top-up', async () => {
    wireHealthyDeps();
    await seedBot({ category: ChannelCategory.SAVED_MESSAGES, channelId: '-100777', status: 'active' });
    await seedBot({ category: ChannelCategory.SAVED_MESSAGES, channelId: '-100777', status: 'active' });

    const res = await service.validateAndReplaceBots();

    expect(res.toppedUp).toBe(0);
  });

  test('top-up is capped per run across categories', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    wireHealthyDeps();
    // Three different categories each with only 1 live bot → deficit of 3, but cap is 2.
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100a', status: 'active' });
    await seedBot({ category: ChannelCategory.USER_WARNINGS, channelId: '-100b', status: 'active' });
    await seedBot({ category: ChannelCategory.ACCOUNT_LOGIN_FAILURES, channelId: '-100c', status: 'active' });

    const res = await service.validateAndReplaceBots();

    expect(res.toppedUp).toBeLessThanOrEqual(2); // maxTopUpsPerRun
    delete process.env.channelManagerPrimary;
  });

  test('concurrent run guard returns toppedUp:0', async () => {
    (service as any).replaceInProgress = true;
    const res = await service.validateAndReplaceBots();
    expect(res).toMatchObject({ toppedUp: 0, replaced: 0 });
    (service as any).replaceInProgress = false;
  });

  test('pending_admin + live getMe remains pending until channel-admin verification succeeds', async () => {
    mockModuleRef.get.mockReset().mockReturnValue({});
    mockedAxios.get.mockResolvedValue(axiosOk());
    (service as any).sleep = jest.fn(async () => undefined);
    await seedBot({ category: ChannelCategory.UNVDS, status: 'inactive', lifecycle: 'pending_admin', nextRepairAt: new Date(0) });

    await service.validateAndReplaceBots();

    const bot = await model.findOne({ category: ChannelCategory.UNVDS });
    expect(bot.lifecycle).toBe('pending_admin');
    expect(bot.status).toBe('inactive');
  });

  test('dry-run reports pending reconciliation without touching Telegram user-account services', async () => {
    mockModuleRef.get.mockReset().mockImplementation(() => { throw new Error('must not resolve TelegramService in dry-run'); });
    mockedAxios.get.mockResolvedValue(axiosOk());
    (service as any).sleep = jest.fn(async () => undefined);
    const seeded = await seedBot({ category: ChannelCategory.UNVDS, status: 'inactive', lifecycle: 'pending_admin', nextRepairAt: new Date(0) });

    const result = await service.validateAndReplaceBots({ dryRun: true });

    const bot = await model.findById(seeded._id);
    expect(bot.lifecycle).toBe('pending_admin');
    expect(bot.repairAttempts).toBe(0);
    expect(result.proposedActions).toContain(`reconcile pending-admin @${seeded.username} in ${seeded.channelId}`);
    expect(mockModuleRef.get).not.toHaveBeenCalled();
  });

  test('pending_admin becomes active_verified only after the admin check succeeds', async () => {
    // The account-scan fallback reads the admin list through the configured managers only.
    process.env.channelManagerPrimary = MANAGER.mobile;
    wireHealthyDeps();
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100pending', status: 'inactive', lifecycle: 'pending_admin', nextRepairAt: new Date(0) });

    await service.validateAndReplaceBots();
    delete process.env.channelManagerPrimary;

    const bot = await model.findOne({ category: ChannelCategory.UNVDS });
    expect(bot.lifecycle).toBe('active_verified');
    expect(bot.status).toBe('active');
    expect(bot.lastAdminVerifiedAt).toBeTruthy();
  });

  test('UNWANTED_UPDATES pending_admin bot is repaired by the same reconcile path as UNVDS', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    wireHealthyDeps();
    await seedBot({ category: 'UNWANTED_UPDATES' as ChannelCategory, channelId: '-100unwanted', status: 'inactive', lifecycle: 'pending_admin', nextRepairAt: new Date(0) });

    await service.validateAndReplaceBots();
    delete process.env.channelManagerPrimary;

    const bot = await model.findOne({ category: 'UNWANTED_UPDATES' });
    expect(bot.lifecycle).toBe('active_verified');
    expect(bot.status).toBe('active');
    expect(bot.lastAdminVerifiedAt).toBeTruthy();
  });

  test('DB_BACKUPS pending_admin bot is repaired by the same reconcile path as every category', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    wireHealthyDeps();
    await seedBot({ category: 'DB_BACKUPS' as ChannelCategory, channelId: '-100dbbackups', status: 'inactive', lifecycle: 'pending_admin', nextRepairAt: new Date(0) });

    await service.validateAndReplaceBots();
    delete process.env.channelManagerPrimary;

    const bot = await model.findOne({ category: 'DB_BACKUPS', channelId: '-100dbbackups', lifecycle: 'active_verified' });
    expect(bot).toBeTruthy();
    expect(bot.status).toBe('active');
    expect(bot.lastAdminVerifiedAt).toBeTruthy();
  });

  test('DB_BACKUPS below the floor (1 live) is topped up into its own channel', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    const { telegramService } = wireHealthyDeps();
    await seedBot({ category: 'DB_BACKUPS' as ChannelCategory, channelId: '-100dbbackups', status: 'active' });

    const res = await service.validateAndReplaceBots();
    delete process.env.channelManagerPrimary;

    expect(telegramService.createBot).toHaveBeenCalled();
    expect(res.toppedUp).toBeGreaterThanOrEqual(1);
    const live = await model.find({ category: 'DB_BACKUPS', channelId: '-100dbbackups', lifecycle: 'active_verified' });
    expect(live.length).toBeGreaterThanOrEqual(2);
  });

  test('flood during pending-admin promotion stops replacement and top-up work', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    const { telegramService } = wireHealthyDeps();
    telegramService.getGroupAdmins.mockResolvedValue([
      { userId: MANAGER.tgId, rank: 'manager', permissions: { addAdmins: true, postMessages: true } },
    ]);
    telegramService.promoteBotInChannel.mockRejectedValue(new Error('FLOOD_WAIT_60'));
    await seedBot({ category: ChannelCategory.UNVDS, status: 'inactive', lifecycle: 'pending_admin', nextRepairAt: new Date(0) });
    await seedBot({ category: ChannelCategory.USER_WARNINGS, channelId: '-100low' });

    const result = await service.validateAndReplaceBots();

    expect(result.failures.join('\n')).toMatch(/flood\/spam signal/i);
    expect(telegramService.createBot).not.toHaveBeenCalled();
    delete process.env.channelManagerPrimary;
  });

  test('dead_token recovers only when getMe explicitly validates the retained token', async () => {
    mockModuleRef.get.mockReset().mockReturnValue({});
    mockedAxios.get.mockResolvedValue(axiosOk());
    (service as any).sleep = jest.fn(async () => undefined);
    const seeded = await seedBot({ category: ChannelCategory.UNVDS, status: 'inactive', lifecycle: 'dead_token' });

    await service.validateAndReplaceBots();

    const bot = await model.findById(seeded._id);
    expect(bot.lifecycle).toBe('active_verified');
    expect(bot.status).toBe('active');
  });

  test.each([401, 403, 404])('permanent getMe %s retires the token with its actual status', async (status) => {
    mockedAxios.get.mockRejectedValue({ response: { status } });
    (service as any).sleep = jest.fn(async () => undefined);
    const seeded = await seedBot({ category: ChannelCategory.UNVDS });

    await service.validateAndReplaceBots();

    const bot = await model.findById(seeded._id);
    expect(bot.lifecycle).toBe('dead_token');
    expect(bot.status).toBe('inactive');
    expect(bot.deadStatus).toBe(status);
  });

  test('evicts a newly dead bot from a warm send cache before the health scan completes', async () => {
    mockModuleRef.get.mockReset().mockReturnValue({});
    mockedAxios.get.mockRejectedValue({ response: { status: 401 } });
    const seeded = await seedBot({ category: ChannelCategory.UNVDS });
    await service.getBots(ChannelCategory.UNVDS); // warm the category send cache
    let presentDuringScan = true;
    (service as any).sleep = jest.fn(async (ms: number) => {
      if (ms === 1200) {
        const cached = (service as any).cache.get(`category:${ChannelCategory.UNVDS}`) || [];
        presentDuringScan = cached.some((bot: any) => bot._id.toString() === seeded._id.toString());
      }
    });

    await service.validateAndReplaceBots();

    expect(presentDuringScan).toBe(false);
  });

  test.each([429, 500])('transient getMe %s keeps lifecycle unchanged and schedules retry', async (status) => {
    mockedAxios.get.mockRejectedValue({ response: { status } });
    (service as any).sleep = jest.fn(async () => undefined);
    const seeded = await seedBot({ category: ChannelCategory.UNVDS });

    await service.validateAndReplaceBots();

    const bot = await model.findById(seeded._id);
    expect(bot.lifecycle).toBe('active_verified');
    expect(bot.nextRepairAt).toBeTruthy();
  });

  test('network getMe errors keep lifecycle unchanged and schedule retry', async () => {
    mockedAxios.get.mockRejectedValue(new Error('network unavailable'));
    (service as any).sleep = jest.fn(async () => undefined);
    const seeded = await seedBot({ category: ChannelCategory.UNVDS });

    await service.validateAndReplaceBots();

    const bot = await model.findById(seeded._id);
    expect(bot.lifecycle).toBe('active_verified');
    expect(bot.nextRepairAt).toBeTruthy();
  });

  test('global creation budget is shared between dead-token replacement and top-up', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    wireHealthyDeps();
    mockedAxios.get.mockImplementation(async (url: string) => {
      if (url.includes('dead_token')) throw { response: { status: 401 } };
      return { status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any;
    });
    await seedBot({ token: 'dead_token', category: ChannelCategory.UNVDS, channelId: '-100dead' });
    await seedBot({ category: ChannelCategory.USER_WARNINGS, channelId: '-100low' });

    const result = await service.validateAndReplaceBots();

    expect(result.replaced).toBe(1);
    expect(createdCount).toBe(1);
    delete process.env.channelManagerPrimary;
  });

  test('2026-11-23 review: a dead bot is replaced into the category\'s current channel, not its own old one', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    wireHealthyDeps();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockedAxios.get.mockImplementation(async (url: string) => {
      if (url.includes('cu_dead_old')) throw { response: { status: 401 } };
      return { status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any;
    });
    await seedBot({ token: 'cu_dead_old', username: 'old_cu_bot', category: ChannelCategory.CLIENT_UPDATES, channelId: '-100old', status: 'active', lifecycle: 'active_verified' } as any);
    await seedBot({ category: ChannelCategory.CLIENT_UPDATES, channelId: '-100new', status: 'active', lifecycle: 'active_verified' } as any);

    const res = await service.validateAndReplaceBots();

    expect(res.replaced).toBe(1);
    const created = await model.find({ category: ChannelCategory.CLIENT_UPDATES, createdByMobile: CREATOR.mobile }).lean();
    expect(created.length).toBeGreaterThanOrEqual(1);
    expect(created.every(b => b.channelId === '-100new')).toBe(true);
    const lines = logSpy.mock.calls.map(c => String(c[0]));
    expect(lines).toContain('[BotHealth] kind=replace_channel category=CLIENT_UPDATES bot=@old_cu_bot from=-100old to=-100new');
    logSpy.mockRestore();
    delete process.env.channelManagerPrimary;
  });

  test('2026-11-23 review: retired manual_attention / pending_admin rows that die are never replaced', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    const { telegramService } = wireHealthyDeps();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockedAxios.get.mockImplementation(async (url: string) => {
      if (url.includes('retired_dead')) throw { response: { status: 401 } };
      return { status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any;
    });
    // Category already at its floor on the new channel, so the top-up mints nothing either.
    await seedBot({ token: 'retired_dead_1', username: 'ma_bot', category: ChannelCategory.CLIENT_UPDATES, channelId: '-100old', status: 'inactive', lifecycle: 'manual_attention' } as any);
    await seedBot({ token: 'retired_dead_2', username: 'pa_bot', category: ChannelCategory.CLIENT_UPDATES, channelId: '-100old', status: 'inactive', lifecycle: 'pending_admin' } as any);
    await seedBot({ category: ChannelCategory.CLIENT_UPDATES, channelId: '-100new', status: 'active', lifecycle: 'active_verified' } as any);
    await seedBot({ category: ChannelCategory.CLIENT_UPDATES, channelId: '-100new', status: 'active', lifecycle: 'active_verified' } as any);

    const res = await service.validateAndReplaceBots();

    expect(res.replaced).toBe(0);
    expect(telegramService.createBot).not.toHaveBeenCalled();
    expect(await model.countDocuments({ channelId: '-100old' })).toBe(2);
    const lines = logSpy.mock.calls.map(c => String(c[0]));
    expect(lines).toContain('[BotHealth] kind=replace_skipped reason=retired lifecycle=manual_attention category=CLIENT_UPDATES bot=@ma_bot channel=-100old');
    expect(lines).toContain('[BotHealth] kind=replace_skipped reason=retired lifecycle=pending_admin category=CLIENT_UPDATES bot=@pa_bot channel=-100old');
    logSpy.mockRestore();
    delete process.env.channelManagerPrimary;
  });

  test('REUSE-FIRST: a live-token pending_admin bot is re-added instead of creating a new one', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    wireHealthyDeps();
    // 1 active (floor is 2 → deficit 1) + 1 live-token pending_admin bot in the SAME category/channel.
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100reuse', status: 'active' });
    const pending = await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100reuse', status: 'inactive', lifecycle: 'pending_admin', nextRepairAt: new Date(0) });

    const res = await service.validateAndReplaceBots();

    // The deficit was met by REUSING the existing bot → NO new bot created.
    expect(createdCount).toBe(0);
    const reused = await model.findById(pending._id);
    expect(reused.lifecycle).toBe('active_verified');
    expect(reused.status).toBe('active');
    delete process.env.channelManagerPrimary;
  });

  test('CIRCUIT-BREAKER: uncontrollable channel → NO bot creation, alert instead', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    wireHealthyDeps();
    // Make resolveChannelAdminMobile find NO controllable admin: admin scan returns strangers only
    // (none of our accounts) AND channel About has no creator mobile → uncontrollable.
    const { telegramService } = wireHealthyDeps();
    (telegramService.getGroupAdmins as jest.Mock).mockResolvedValue([{ userId: '99999', rank: 'creator' }]);
    (telegramService.getChannelAbout as jest.Mock).mockResolvedValue('');
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100uncontrollable', status: 'active' }); // 1 live, deficit 1

    const res = await service.validateAndReplaceBots();

    // Deficit exists but channel is uncontrollable → do NOT create (would be abandoned).
    expect(createdCount).toBe(0);
    expect(res.toppedUp).toBe(0);
    // A failure/alert is recorded for the blocked category.
    expect(res.failures.some(f => /NO controllable admin|not controllable/i.test(f))).toBe(true);
    delete process.env.channelManagerPrimary;
  });

  test('RECONCILE-SKIP: pending_admin bot on an uncontrollable channel is left untouched (no retry burn)', async () => {
    wireHealthyDeps();
    const { telegramService } = wireHealthyDeps();
    // uncontrollable: admin scan returns only strangers, no creator in About
    (telegramService.getGroupAdmins as jest.Mock).mockResolvedValue([{ userId: '99999' }]);
    (telegramService.getChannelAbout as jest.Mock).mockResolvedValue('');
    const promoteSpy = telegramService.promoteBotInChannel as jest.Mock;
    const pending = await seedBot({
      category: ChannelCategory.UNVDS, channelId: '-100nocontrol',
      status: 'inactive', lifecycle: 'pending_admin', repairAttempts: 1, nextRepairAt: new Date(0),
    });

    await service.validateAndReplaceBots();

    const bot = await model.findById(pending._id);
    // repairAttempts must NOT have incremented (we skipped, didn't retry) and it stays pending.
    expect(bot.repairAttempts).toBe(1);
    expect(bot.lifecycle).toBe('pending_admin');
    // and we never attempted to promote it (no wasted Telegram add on a doomed channel).
    expect(promoteSpy).not.toHaveBeenCalled();
  });

  test('FLOOD-DURING-REUSE: a flood on re-add stops all privileged work this run', async () => {
    process.env.channelManagerPrimary = MANAGER.mobile;
    const { telegramService } = wireHealthyDeps();
    // Channel IS controllable (reuse proceeds), but the re-add (promoteBotInChannel) throws FLOOD.
    (telegramService.promoteBotInChannel as jest.Mock).mockRejectedValue(
      Object.assign(new Error('420: FLOOD_WAIT_X'), { errorMessage: 'FLOOD_WAIT_X', seconds: 300 }),
    );
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100flood', status: 'active' }); // deficit 1
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100flood', status: 'inactive', lifecycle: 'pending_admin', nextRepairAt: new Date(0) });

    const res = await service.validateAndReplaceBots();

    // Flood during reuse → back off: no new bot created this run.
    expect(createdCount).toBe(0);
    delete process.env.channelManagerPrimary;
  });

  test('DRY-RUN reuse: reports would-reuse WITHOUT resolving TelegramService (no live scan)', async () => {
    // If dry-run touched Telegram, resolving TelegramService throws — proving no live call is made.
    mockModuleRef.get.mockReset().mockImplementation((token: any) => {
      const name = token?.name || String(token);
      if (/Telegram/i.test(name)) throw new Error('must not resolve TelegramService in dry-run reuse');
      return {};
    });
    mockedAxios.get.mockResolvedValue(axiosOk());
    (service as any).sleep = jest.fn(async () => undefined);
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100dry', status: 'active' });
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100dry', status: 'inactive', lifecycle: 'pending_admin', nextRepairAt: new Date(0) });

    const res = await service.validateAndReplaceBots({ dryRun: true });

    // Dry-run must not throw (no Telegram resolve) and should propose a reuse.
    expect(res.dryRun).toBe(true);
    expect(res.proposedActions.some(a => /reuse live-token/i.test(a))).toBe(true);
  });

  // ---- Category-channel canary (getChat): detect channels that are dead even though tokens live ----
  //
  // getMe (checkBotToken) proves the TOKEN is alive; it says nothing about whether the target
  // CHANNEL still exists / is postable. These tests pin the missing check: a bot whose token
  // passes getMe but whose channel returns getChat "chat not found" must be surfaced as a dead
  // channel (the FailedPayments failure mode). axios.get is URL-aware: getMe→alive, getChat→per test.

  test('CANARY: token alive (getMe ok) but channel dead (getChat "chat not found") → deadChannels alert', async () => {
    mockModuleRef.get.mockReset().mockReturnValue({});
    (service as any).sleep = jest.fn(async () => undefined);
    mockedAxios.get.mockImplementation(async (url: string) => {
      if (url.includes('/getMe')) return { status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any;
      // getChat → channel is gone
      throw { response: { status: 400, data: { ok: false, description: 'Bad Request: chat not found' } } };
    });
    await seedBot({ category: ChannelCategory.FAILED_PAYMENTS, channelId: '-100deadchan', status: 'active' });

    const res = await service.validateAndReplaceBots();

    // Token was alive, so NOT retired as dead_token; it cannot reach its channel, so it is no longer
    // a sender (pending_admin) until reconcile proves channel admin again…
    const bot = await model.findOne({ category: ChannelCategory.FAILED_PAYMENTS });
    expect(bot.lifecycle).toBe('pending_admin');
    // …but the dead CHANNEL is surfaced.
    expect(res.deadChannels.some(d => /FAILED_PAYMENTS/.test(d) && /-100deadchan/.test(d))).toBe(true);
    expect(res.failures.some(f => /DEAD CHANNEL/i.test(f) && /FAILED_PAYMENTS/.test(f))).toBe(true);
  });

  test('CANARY: healthy channel (getChat ok) → no deadChannels', async () => {
    mockModuleRef.get.mockReset().mockReturnValue({});
    (service as any).sleep = jest.fn(async () => undefined);
    // Both getMe and getChat return ok.
    mockedAxios.get.mockResolvedValue({ status: 200, data: { ok: true, result: { username: 'gm_bot', id: -100 } } } as any);
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100alive', status: 'active' });

    const res = await service.validateAndReplaceBots();

    expect(res.deadChannels).toEqual([]);
    expect(res.failures.some(f => /DEAD CHANNEL/i.test(f))).toBe(false);
  });

  test('CANARY: transient getChat 5xx is NOT treated as a dead channel (no false alert)', async () => {
    mockModuleRef.get.mockReset().mockReturnValue({});
    (service as any).sleep = jest.fn(async () => undefined);
    mockedAxios.get.mockImplementation(async (url: string) => {
      if (url.includes('/getMe')) return { status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any;
      throw { response: { status: 500, data: { ok: false, description: 'Internal Server Error' } } };
    });
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100flaky', status: 'active' });

    const res = await service.validateAndReplaceBots();

    expect(res.deadChannels).toEqual([]);
  });

  test('CANARY: probes every active bot (not one per channel), skips dead_token bots', async () => {
    mockModuleRef.get.mockReset().mockReturnValue({});
    (service as any).sleep = jest.fn(async () => undefined);
    const getChatCalls: string[] = [];
    mockedAxios.get.mockImplementation(async (url: string, cfg?: any) => {
      if (url.includes('bottok-dead/getMe')) throw { response: { status: 401, data: { ok: false, description: 'Unauthorized' } } };
      if (url.includes('/getMe')) return { status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any;
      if (url.includes('/getChatAdministrators')) return { data: { ok: false } } as any; // admin-coverage audit: not counted
      getChatCalls.push(String(cfg?.params?.chat_id));
      return { status: 200, data: { ok: true, result: {} } } as any;
    });
    // Two live bots on the SAME channel (probe once) + one dead_token bot (skip probe entirely).
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100shared', status: 'active' });
    await seedBot({ category: ChannelCategory.UNVDS, channelId: '-100shared', status: 'active' });
    await seedBot({ category: ChannelCategory.SAVED_MESSAGES, channelId: '-100deadtok', status: 'inactive', lifecycle: 'dead_token', token: 'tok-dead' });

    await service.validateAndReplaceBots();

    // Each active bot on -100shared is probed; the dead_token channel never probed.
    expect(getChatCalls.filter(c => c === '-100shared')).toHaveLength(2);
    expect(getChatCalls).not.toContain('-100deadtok');
  });

  test('2026-10-17: an active bot removed from a live channel is demoted to pending_admin; no dead-channel alert', async () => {
    mockModuleRef.get.mockReset().mockReturnValue({});
    (service as any).sleep = jest.fn(async () => undefined);
    mockedAxios.get.mockImplementation(async (url: string) => {
      if (url.includes('/getMe')) return { status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any;
      if (url.includes('bottoken-gone')) throw { response: { status: 400, data: { ok: false, description: 'Bad Request: chat not found' } } };
      return { status: 200, data: { ok: true, result: {} } } as any;
    });
    await seedBot({ category: ChannelCategory.SAVED_MESSAGES, channelId: '-100saved', status: 'active', token: 'token-gone' });
    await seedBot({ category: ChannelCategory.SAVED_MESSAGES, channelId: '-100saved', status: 'active', token: 'token-ok' });

    const res = await service.validateAndReplaceBots();

    expect((await model.findOne({ token: 'token-gone' })).lifecycle).toBe('pending_admin');
    expect((await model.findOne({ token: 'token-ok' })).lifecycle).toBe('active_verified');
    expect(res.deadChannels).toEqual([]);
    expect(res.proposedActions.some(a => /demote .*pending_admin/.test(a))).toBe(true);
  });

  test('CANARY: runs in dry-run (read-only) and still reports dead channels', async () => {
    mockModuleRef.get.mockReset().mockReturnValue({});
    (service as any).sleep = jest.fn(async () => undefined);
    mockedAxios.get.mockImplementation(async (url: string) => {
      if (url.includes('/getMe')) return { status: 200, data: { ok: true, result: { username: 'gm_bot' } } } as any;
      throw { response: { status: 400, data: { ok: false, description: 'Bad Request: chat not found' } } };
    });
    await seedBot({ category: ChannelCategory.FAILED_PAYMENTS, channelId: '-100drychan', status: 'active' });

    const res = await service.validateAndReplaceBots({ dryRun: true });

    expect(res.dryRun).toBe(true);
    expect(res.deadChannels.some(d => /-100drychan/.test(d))).toBe(true);
  });

});

describe('BotsService - resolveChannelAdminMobile finds admins beyond the 200-row search window', () => {
  // users.search() returns at most the 200 most-recently-updated accounts (~30k exist in prod).
  // The channel's real admin is outside that window: a plain list query never returns it, only a
  // lookup by its identity does. Before the fix every pending bot stayed "no controllable admin".
  const ADMIN = { mobile: '919600000282', username: 'myvcacc', tgId: '5550001', session: 'sess' };
  const strangers = Array.from({ length: 200 }, (_, i) => ({ mobile: `91800000${String(i).padStart(4, '0')}`, tgId: `77${i}`, session: 's' }));
  // The account-scan fallback reads the channel through the configured managers only (live users docs).
  const MANAGERS = [{ mobile: '910000000009', tgId: '8809', session: 's' }, { mobile: '910000000008', tgId: '8808', session: 's' }];

  beforeEach(() => { process.env.channelManagerPrimary = MANAGERS[0].mobile; process.env.channelManagerBackup = MANAGERS[1].mobile; });
  afterEach(() => { delete process.env.channelManagerPrimary; delete process.env.channelManagerBackup; });

  function wire(about = '') {
    const telegramService = {
      getGroupAdmins: jest.fn(async () => [
        { userId: ADMIN.tgId, rank: 'admin', permissions: { addAdmins: true, postMessages: true } },
        { userId: '999999', rank: 'creator', permissions: {} }, // not one of ours
      ]),
      getChannelAbout: jest.fn(async () => about),
    };
    const usersService = {
      search: jest.fn(async (q: any) => {
        const tgIn = q?.tgId?.$in as string[] | undefined;
        const mobIn = q?.mobile?.$in as string[] | undefined;
        if (tgIn) return [ADMIN, ...strangers].filter(u => tgIn.includes(u.tgId));
        if (mobIn) return [ADMIN, ...MANAGERS, ...strangers].filter(u => mobIn.includes(u.mobile));
        return strangers; // the capped 200-row list: ADMIN is not in it
      }),
    };
    mockModuleRef.get.mockImplementation((token: any) => {
      const name = token?.name || String(token);
      if (/Telegram/i.test(name)) return telegramService;
      if (/Users/i.test(name)) return usersService;
      return {};
    });
  }

  test('an admin with addAdmins outside the window is selected', async () => {
    wire();
    await expect((service as any).resolveChannelAdminMobile('-1004354365190')).resolves.toBe(ADMIN.mobile);
  });

  test('an EMPTY About from the first viewer falls through to the next viewer', async () => {
    wire();
    const tg: any = mockModuleRef.get({ name: 'TelegramService' });
    tg.getGroupAdmins = jest.fn(async () => [{ userId: '999999', rank: 'creator', permissions: {} }]); // no admin of ours
    tg.getChannelAbout = jest.fn().mockResolvedValueOnce('').mockResolvedValueOnce(`created by ${ADMIN.mobile}`);
    await expect((service as any).resolveChannelAdminMobile('-1004354365190')).resolves.toBe(ADMIN.mobile);
  });

  test('a creator mobile named in the channel About outside the window is selected', async () => {
    wire(`created by ${ADMIN.mobile}`);
    await expect((service as any).resolveChannelAdminMobile('-1004354365190')).resolves.toBe(ADMIN.mobile);
  });
});

describe('BotsService - reconcilePendingAdminBotsNow (promote existing pending bots, never create)', () => {
  const ADMIN = { mobile: '919600000282', username: 'myvcacc', tgId: '5550001', session: 'sess' };
  let promoted: string[] = [];

  afterEach(() => { delete process.env.channelManagerBackup; });

  function wire() {
    promoted = [];
    // Bot API unreachable here: these tests pin the user-account fallback path.
    mockedAxios.get.mockReset().mockRejectedValue(new Error('network'));
    process.env.channelManagerBackup = ADMIN.mobile; // the viewer that reads the admin list (prod: @myvcacc)
    const telegramService = {
      createBot: jest.fn(async () => { throw new Error('must not create bots'); }),
      getBotInfo: jest.fn(async (token: string) => ({ id: `id_${token}`, username: `u_${token}` })),
      promoteBotInChannel: jest.fn(async (_m: string, _c: string, botId: string) => { promoted.push(botId); }),
      getGroupAdmins: jest.fn(async () => [
        { userId: ADMIN.tgId, rank: 'admin', permissions: { addAdmins: true, postMessages: true } },
        ...promoted.map(id => ({ userId: id })),
      ]),
      getChannelAbout: jest.fn(async () => ''),
    };
    const usersService = {
      search: jest.fn(async (q: any) => (q?.tgId?.$in?.includes(ADMIN.tgId) || q?.mobile?.$in?.includes(ADMIN.mobile) ? [ADMIN] : [])),
    };
    mockModuleRef.get.mockImplementation((token: any) => {
      const name = token?.name || String(token);
      if (/Telegram/i.test(name)) return telegramService;
      if (/Users/i.test(name)) return usersService;
      return {};
    });
    (service as any).humanDelay = jest.fn(async () => undefined);
    (service as any).sleep = jest.fn(async () => undefined);
    return telegramService;
  }

  test('promotes up to `limit` pending bots of the requested category and marks them active_verified', async () => {
    const tg = wire();
    for (let i = 0; i < 4; i++) await seedBot({ category: ChannelCategory.VC_NOTIFICATIONS, channelId: '-100vc', token: `vc${i}`, lifecycle: 'pending_admin', status: 'inactive' } as any);
    await seedBot({ category: ChannelCategory.UNAUTH_CALLS, channelId: '-100ua', token: 'ua0', lifecycle: 'pending_admin', status: 'inactive' } as any);

    const res = await service.reconcilePendingAdminBotsNow({ pendingLimit: 3, pendingCategory: ChannelCategory.VC_NOTIFICATIONS });

    expect(res.failures).toEqual([]);
    expect(tg.createBot).not.toHaveBeenCalled();
    expect(await model.countDocuments({ category: ChannelCategory.VC_NOTIFICATIONS, lifecycle: 'active_verified', status: 'active' })).toBe(3);
    expect(await model.countDocuments({ category: ChannelCategory.UNAUTH_CALLS, lifecycle: 'pending_admin' })).toBe(1);
  });

  test('limit is hard-capped at 10 per call; dryRun writes nothing', async () => {
    wire();
    for (let i = 0; i < 12; i++) await seedBot({ category: ChannelCategory.VC_NOTIFICATIONS, channelId: '-100vc', token: `c${i}`, lifecycle: 'pending_admin', status: 'inactive' } as any);

    const dry = await service.reconcilePendingAdminBotsNow({ pendingLimit: 50, dryRun: true });
    expect(dry.proposedActions).toHaveLength(10);
    expect(await model.countDocuments({ lifecycle: 'active_verified' })).toBe(0);

    await service.reconcilePendingAdminBotsNow({ pendingLimit: 50 });
    expect(await model.countDocuments({ lifecycle: 'active_verified' })).toBe(10);
  });

  test('2026-11-27 promoter without is_anonymous: bot is not asked for anonymous, so EditAdmin passes and the pending_rights block clears', async () => {
    const tg = wire();
    // Prod: promoter has addAdmins but is_anonymous=false. Telegram refuses any right the promoter lacks.
    const promoterPerms = { changeInfo: true, postMessages: true, editMessages: true, deleteMessages: true, banUsers: true, inviteUsers: true, pinMessages: true, addAdmins: true, anonymous: false, manageCall: true };
    tg.getGroupAdmins.mockImplementation(async () => [
      { userId: ADMIN.tgId, rank: 'admin', permissions: promoterPerms },
      ...promoted.map(id => ({ userId: id })),
    ] as any);
    // intersectWithPromoterRights looks the promoter up by plain mobile.
    const usersSvc = mockModuleRef.get({ name: 'UsersService' } as any);
    const baseSearch = usersSvc.search;
    usersSvc.search = jest.fn(async (q: any) => (q?.mobile === ADMIN.mobile ? [ADMIN] : baseSearch(q)));
    const asked: Array<Record<string, boolean>> = [];
    tg.promoteBotInChannel.mockImplementation((async (_m: string, _c: string, botId: string, _u: string, rights: Record<string, boolean>) => {
      asked.push(rights);
      if (Object.entries(rights).some(([k, v]) => v && !(promoterPerms as any)[k])) throw new Error('403: RIGHT_FORBIDDEN (caused by channels.EditAdmin)');
      promoted.push(botId);
    }) as any);
    const RIGHTS_REASON = 'admin setup failed: 403: RIGHT_FORBIDDEN (caused by channels.EditAdmin)';
    for (let i = 0; i < 2; i++) await seedBot({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', token: `cn${i}`, lifecycle: 'pending_admin', status: 'inactive', lifecycleReason: RIGHTS_REASON } as any);

    const res = await service.reconcilePendingAdminBotsNow({ pendingLimit: 10, pendingCategory: ChannelCategory.CHANNEL_NOTIFICATIONS });

    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every(r => r.anonymous === false)).toBe(true);
    expect(res.failures).toEqual([]);
    expect(await model.countDocuments({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, lifecycle: 'active_verified', status: 'active' })).toBe(2);
    // 862a62b5 mint_skipped reason=pending_rights: active rows no longer count as rights-blocked pending supply.
    const rows = await model.find({ category: ChannelCategory.CHANNEL_NOTIFICATIONS }).lean();
    expect((service as any).rightsBlockedPending(rows, '-100cn')).toBe(0);
  });

  // 2026-11-28 starvation: 3 SAVED_MESSAGES rows on an uncontrollable channel took all 3 slots every
  // night, so 27 CHANNEL_NOTIFICATIONS rows were never tried.
  async function seedStarvation() {
    const past = new Date(Date.now() - 60 * 60 * 1000);
    for (let i = 0; i < 3; i++) {
      await seedBot({ category: ChannelCategory.SAVED_MESSAGES, channelId: '-100sm', token: `sm${i}`, lifecycle: 'pending_admin', status: 'inactive', nextRepairAt: past } as any);
    }
    await seedBot({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, channelId: '-100cn', token: 'cn0', lifecycle: 'pending_admin', status: 'inactive', nextRepairAt: new Date(Date.now() - 60 * 1000) } as any);
    const original = (service as any).resolveChannelAdminMobile.bind(service);
    const resolve = jest.fn(async (channelId: string) => (channelId === '-100sm' ? null : original(channelId)));
    (service as any).resolveChannelAdminMobile = resolve;
    return resolve;
  }

  test('2026-11-28 uncontrollable rows do not use the per-run limit and wait 24h; the controllable row is attempted', async () => {
    wire();
    await seedStarvation();
    const before = Date.now();

    const res = await service.reconcilePendingAdminBotsNow({});

    expect(res.failures).toEqual([]);
    expect(await model.countDocuments({ category: ChannelCategory.CHANNEL_NOTIFICATIONS, lifecycle: 'active_verified', status: 'active' })).toBe(1);
    const skipped = await model.find({ category: ChannelCategory.SAVED_MESSAGES }).lean();
    expect(skipped).toHaveLength(3);
    for (const row of skipped) {
      expect(row.lifecycle).toBe('pending_admin');
      expect(row.repairAttempts || 0).toBe(0);
      const at = new Date(row.nextRepairAt).getTime();
      expect(at).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000 - 1000);
      expect(at).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000 + 1000);
    }
  });

  test('2026-11-28 dryRun on the starvation set writes nothing and checks no controllability', async () => {
    wire();
    const resolve = await seedStarvation();
    const snapshot = JSON.stringify(await model.find({}).sort({ token: 1 }).lean());

    const res = await service.reconcilePendingAdminBotsNow({ dryRun: true });

    expect(res.dryRun).toBe(true);
    expect(res.proposedActions).toHaveLength(3);
    expect(resolve).not.toHaveBeenCalled();
    expect(JSON.stringify(await model.find({}).sort({ token: 1 }).lean())).toBe(snapshot);
  });

  describe('intersectWithPromoterRights fallbacks never ask for anonymous (RIGHT_FORBIDDEN)', () => {
    const desired = { postMessages: true, addAdmins: true, anonymous: true };
    const expected = { postMessages: true, addAdmins: true, anonymous: false };

    test('no promoter tgId', async () => {
      wire();
      mockModuleRef.get({ name: 'UsersService' } as any).search = jest.fn(async () => []);
      expect(await (service as any).intersectWithPromoterRights(ADMIN.mobile, '-100cn', desired)).toEqual(expected);
    });

    test('promoter not in the admin list', async () => {
      const tg = wire();
      mockModuleRef.get({ name: 'UsersService' } as any).search = jest.fn(async () => [ADMIN]);
      tg.getGroupAdmins.mockImplementation(async () => []);
      expect(await (service as any).intersectWithPromoterRights(ADMIN.mobile, '-100cn', desired)).toEqual(expected);
    });

    test('promoter listed without permissions', async () => {
      const tg = wire();
      mockModuleRef.get({ name: 'UsersService' } as any).search = jest.fn(async () => [ADMIN]);
      tg.getGroupAdmins.mockImplementation(async () => [{ userId: ADMIN.tgId, rank: 'admin' }] as any);
      expect(await (service as any).intersectWithPromoterRights(ADMIN.mobile, '-100cn', desired)).toEqual(expected);
    });

    test('rights lookup throws', async () => {
      wire();
      mockModuleRef.get({ name: 'UsersService' } as any).search = jest.fn(async () => { throw new Error('db down'); });
      expect(await (service as any).intersectWithPromoterRights(ADMIN.mobile, '-100cn', desired)).toEqual(expected);
    });

    test('creator still gets the desired set unchanged', async () => {
      const tg = wire();
      mockModuleRef.get({ name: 'UsersService' } as any).search = jest.fn(async () => [ADMIN]);
      tg.getGroupAdmins.mockImplementation(async () => [{ userId: ADMIN.tgId, rank: 'creator', permissions: {} }] as any);
      expect(await (service as any).intersectWithPromoterRights(ADMIN.mobile, '-100cn', desired)).toEqual(desired);
    });
  });
});

describe('BotsService - Bot API rich messages', () => {
  const urlOf = (call: any[]) => String(call[0]);
  const bodyOf = (call: any[]) => call[1] as any;
  const httpError = (status: number, description = 'Bad Request: x') => Object.assign(new Error(description), { response: { status, data: { ok: false, description } } });

  test('a notice is sent with sendRichMessage (rich_message.html, clientId in the heading)', async () => {
    const bot = await seedBot({ channelId: '-100777' });
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    expect(await service.sendMessageByBotId(bot._id.toString(), { title: 'Deploy done', fields: [{ label: 'Status', value: 'ok', code: false }, { label: 'Count', value: 3 }] })).toBe(true);
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    const call = mockedAxios.post.mock.calls[0];
    expect(urlOf(call)).toBe(`https://api.telegram.org/bot${bot.token}/sendRichMessage`);
    expect(bodyOf(call).chat_id).toBe('-100777');
    expect(bodyOf(call).text).toBeUndefined();
    const html: string = bodyOf(call).rich_message.html;
    expect(html).toContain('<b>testclient</b>\n<table bordered striped compact><tr><th colspan="2">Deploy done</th></tr>');
    expect(html).toContain('<table bordered striped compact><tr><th colspan="2">Deploy done</th></tr><tr><td><b>Status</b></td><td>ok</td></tr><tr><td><b>Count</b></td><td><code>3</code></td></tr></table>');
  });

  test('a structured notice renders tables, details and URL buttons', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    await service.sendMessageByBotId(bot._id.toString(), {
      severity: 'error',
      title: 'Boom',
      fields: [{ label: 'Mobile', value: '911234567890' }],
      tables: [{ columns: ['A', 'B'], rows: [[1, 2]], numeric: [1] }],
      details: 'stack line',
      buttons: [{ text: '🔗 Open', url: 'https://example.com/x' }],
    });
    const html: string = bodyOf(mockedAxios.post.mock.calls[0]).rich_message.html;
    expect(html).toContain('<b>testclient</b>\n<table bordered striped compact><tr><th colspan="2">Boom</th></tr>');
    expect(html).toContain('<code>911234567890</code>');
    expect(html).toContain('<th>A</th><th align="right">B</th>');
    expect(html).toContain('<details><summary>Details</summary><pre>stack line</pre></details>');
    expect(html).not.toContain('tg-button');
    expect(bodyOf(mockedAxios.post.mock.calls[0]).reply_markup).toEqual({ inline_keyboard: [[{ text: 'Open', url: 'https://example.com/x' }]] });
  });

  test('HTTP 400 on sendRichMessage falls back to the classic sendMessage with the same bot', async () => {
    const bot = await seedBot();
    mockedAxios.post
      .mockRejectedValueOnce(httpError(400, "Bad Request: can't parse rich message"))
      .mockResolvedValueOnce(axiosOk({ ok: true }));
    expect(await service.sendMessageByBotId(bot._id.toString(), { title: 'T', fields: [{ label: 'K', value: 'v' }], buttons: [{ text: 'Go', url: 'https://e.co' }] })).toBe(true);
    expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    expect(urlOf(mockedAxios.post.mock.calls[0])).toMatch(/\/sendRichMessage$/);
    expect(urlOf(mockedAxios.post.mock.calls[1])).toBe(`https://api.telegram.org/bot${bot.token}/sendMessage`);
    const classic = bodyOf(mockedAxios.post.mock.calls[1]);
    expect(classic.parse_mode).toBe('HTML');
    expect(classic.text).toContain('<b>testclient</b>\n<b>T</b>');
    expect(classic.text).toContain('<b>K:</b> v');
    expect(classic.reply_markup).toEqual({ inline_keyboard: [[{ text: 'Go', url: 'https://e.co' }]] });
  });

  test('HTTP 404 also falls back, and the classic text keeps the clientId prefix', async () => {
    const bot = await seedBot();
    mockedAxios.post
      .mockRejectedValueOnce(httpError(404, 'Not Found'))
      .mockResolvedValueOnce(axiosOk({ ok: true }));
    expect(await service.sendMessageByBotId(bot._id.toString(), { title: 'Hi' })).toBe(true);
    const classic = bodyOf(mockedAxios.post.mock.calls[1]);
    expect(classic.text).toBe('<b>testclient</b>\n<b>Hi</b>');
    expect(classic.parse_mode).toBe('HTML');
  });

  test('a network error on sendRichMessage is a single attempt (no second send)', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockRejectedValue(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    expect(await service.sendMessageByBotId(bot._id.toString(), { title: 'hi' })).toBe(false);
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
  });

  test('429 on sendRichMessage does not fall back classically and cools down the category using retry_after', async () => {
    await seedBot({ category: ChannelCategory.UNAUTH_CALLS, lastUsed: new Date(1000) });
    await seedBot({ category: ChannelCategory.UNAUTH_CALLS, lastUsed: new Date(2000) });
    const rateLimitErr = Object.assign(new Error('Too Many Requests: retry after 8'), {
      response: { status: 429, data: { ok: false, description: 'Too Many Requests: retry after 8', parameters: { retry_after: 8 } } },
    });
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      mockedAxios.post.mockRejectedValueOnce(rateLimitErr);
      expect(await service.sendMessageByCategory(ChannelCategory.UNAUTH_CALLS, { title: 'hi' })).toBe(false);
      // Stopped hammering remaining bots in the same channel and did not fall back classically.
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(urlOf(mockedAxios.post.mock.calls[0])).toMatch(/\/sendRichMessage$/);
      expect((service as any).categoryCooldownUntil.get(ChannelCategory.UNAUTH_CALLS)).toBe(1_008_000);

      // During cooldown: returns false cleanly with zero HTTP calls.
      nowSpy.mockReturnValue(1_007_000);
      expect(await service.sendMessageByCategory(ChannelCategory.UNAUTH_CALLS, { title: 'during cooldown' })).toBe(false);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);

      // After cooldown expires: sends resume normally.
      nowSpy.mockReturnValue(1_008_001);
      mockedAxios.post.mockResolvedValueOnce(axiosOk({ ok: true }));
      expect(await service.sendMessageByCategory(ChannelCategory.UNAUTH_CALLS, { title: 'after cooldown' })).toBe(true);
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('429 clamps retry_after to 2..60s (default 5s when missing)', async () => {
    const bot = await seedBot({ category: ChannelCategory.WEB_TELEMETRY });
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(2_000_000);
    try {
      // Missing parameters.retry_after -> default 5s
      mockedAxios.post.mockRejectedValueOnce(httpError(429, 'Too Many Requests'));
      expect(await service.sendMessageByBotId(bot._id.toString(), { title: 'default' })).toBe(false);
      expect((service as any).categoryCooldownUntil.get(ChannelCategory.WEB_TELEMETRY)).toBe(2_005_000);

      // Very large retry_after -> clamped to 60s
      (service as any).categoryCooldownUntil.clear();
      mockedAxios.post.mockRejectedValueOnce(Object.assign(new Error('Too Many Requests'), {
        response: { status: 429, data: { ok: false, parameters: { retry_after: 300 } } },
      }));
      expect(await service.sendMessageByBotId(bot._id.toString(), { title: 'max' })).toBe(false);
      expect((service as any).categoryCooldownUntil.get(ChannelCategory.WEB_TELEMETRY)).toBe(2_060_000);

      // Tiny retry_after -> clamped to 2s
      (service as any).categoryCooldownUntil.clear();
      mockedAxios.post.mockRejectedValueOnce(Object.assign(new Error('Too Many Requests'), {
        response: { status: 429, data: { ok: false, parameters: { retry_after: 1 } } },
      }));
      expect(await service.sendMessageByBotId(bot._id.toString(), { title: 'min' })).toBe(false);
      expect((service as any).categoryCooldownUntil.get(ChannelCategory.WEB_TELEMETRY)).toBe(2_002_000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('send failures pass sendErr=false to parseError to prevent recursive sendBotNotice amplification', async () => {
    const bot = await seedBot({ category: ChannelCategory.WEB_TELEMETRY });
    const parseErrorSpy = jest.spyOn(require('../../../utils/parseError'), 'parseError');
    try {
      const timeoutErr = Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });
      mockedAxios.post.mockRejectedValue(timeoutErr);

      expect(await service.sendMessageByBotId(bot._id.toString(), { title: 'hi' })).toBe(false);
      expect(await service.sendHtmlByBotId(bot._id.toString(), '<b>hi</b>')).toBe(false);
      expect(await service.sendPhotoByBotId(bot._id.toString(), 'http://x/p.jpg')).toBe(false);
      expect(await service.sendMediaGroupByBotId(bot._id.toString(), [{ type: 'photo', media: 'http://x/p.jpg' }])).toBe(false);

      expect(parseErrorSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
      for (const call of parseErrorSpy.mock.calls) {
        expect(call[2]).toBe(false);
      }
    } finally {
      parseErrorSpy.mockRestore();
    }
  });

  test('allowServiceName=false drops the clientId prefix but is still a rich message', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    await service.sendMessageByBotId(bot._id.toString(), { title: 'Account Login' }, undefined, false);
    expect(urlOf(mockedAxios.post.mock.calls[0])).toMatch(/\/sendRichMessage$/);
    expect(bodyOf(mockedAxios.post.mock.calls[0]).rich_message.html).toContain('<b>Account Login</b><br/>');
  });

  test('sendHtmlByBotId posts one classic HTML sendMessage with no rich card and no clientId prefix', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    expect(await service.sendHtmlByBotId(bot._id.toString(), '🔐 <code>91</code>')).toBe(true);
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    expect(urlOf(mockedAxios.post.mock.calls[0])).toMatch(/\/sendMessage$/);
    expect(bodyOf(mockedAxios.post.mock.calls[0])).toMatchObject({ text: '🔐 <code>91</code>', parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: false, description: 'bad' }));
    expect(await service.sendHtmlByBotId(bot._id.toString(), 'x')).toBe(false);
  });

  test('an ok:false answer to sendRichMessage is a failure with no classic resend', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: false, description: 'nope' }));
    expect(await service.sendMessageByBotId(bot._id.toString(), { title: 'hi' })).toBe(false);
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
  });

  test('media captions stay classic (no sendRichMessage)', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    await service.sendPhotoByBotId(bot._id.toString(), 'http://x/p.jpg', { caption: 'cap' });
    expect(urlOf(mockedAxios.post.mock.calls[0])).toMatch(/\/sendPhoto$/);
  });

  test('disableNotification / protectContent / reply are carried in the rich body', async () => {
    const bot = await seedBot();
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    await service.sendMessageByBotId(bot._id.toString(), { title: 'hi' }, { disableNotification: true, protectContent: true, replyToMessageId: 9 });
    const body = bodyOf(mockedAxios.post.mock.calls[0]);
    expect(body.disable_notification).toBe(true);
    expect(body.protect_content).toBe(true);
    expect(body.reply_parameters).toEqual({ message_id: 9, allow_sending_without_reply: false });
  });

  test('bot health summary is a counts table plus a failures table', async () => {
    const bot = await seedBot({ category: ChannelCategory.ACCOUNT_NOTIFICATIONS });
    mockedAxios.post.mockResolvedValue(axiosOk({ ok: true }));
    await (service as any).sendHealthSummary({ checked: 5, alive: 3, dead: 2, unknown: 0, replaced: 1, toppedUp: 0, deadRemaining: 1, failures: ['a failed', 'b failed'] });
    const html: string = bodyOf(mockedAxios.post.mock.calls[0]).rich_message.html;
    expect(html).toContain('<th colspan="7">Bot health</th>');
    expect(html).toContain('<th align="right">Checked</th>');
    expect(html).toContain('<tr><th colspan="2">Failures</th></tr>');
    expect(html).toContain('a failed');
    void bot;
  });
});

describe('BotsService - account-scan fallback reads only the channel managers (2026-10-21)', () => {
  // No bot of the channel can read it (readChannelViaBots → null). Random healthy accounts can never read a
  // broadcast channel's admin list, so each one was a wasted Telegram login (~17 per channel per night).
  const PRIMARY = { mobile: '910000000011', tgId: '1011', session: 's-p' };
  const BACKUP = { mobile: '910000000012', tgId: '1012', session: 's-b' };
  const OTHERS = Array.from({ length: 20 }, (_, i) => ({ mobile: `9180000000${String(i).padStart(2, '0')}`, tgId: `20${i}`, session: `s${i}` }));
  let telegramService: any;
  let liveUsers: any[];

  beforeEach(() => {
    process.env.channelManagerPrimary = PRIMARY.mobile;
    process.env.channelManagerBackup = BACKUP.mobile;
    liveUsers = [PRIMARY, BACKUP, ...OTHERS];
    telegramService = {
      getGroupAdmins: jest.fn(async () => { throw new Error('CHAT_ADMIN_REQUIRED'); }),
      getChannelAbout: jest.fn(async () => { throw new Error('CHANNEL_PRIVATE'); }),
    };
    const usersService = {
      search: jest.fn(async (q: any) => liveUsers.filter(u =>
        (!q?.mobile && !q?.tgId) || q?.mobile?.$in?.includes(u.mobile) || q?.tgId?.$in?.includes(u.tgId))),
    };
    mockModuleRef.get.mockImplementation((token: any) => {
      const name = token?.name || String(token);
      if (/Telegram/i.test(name)) return telegramService;
      if (/Users/i.test(name)) return usersService;
      return {};
    });
  });
  afterEach(() => { delete process.env.channelManagerPrimary; delete process.env.channelManagerBackup; });

  test('getGroupAdmins runs once per manager and never for random accounts; About is not re-tried on them', async () => {
    expect(await (service as any).resolveChannelAdminMobile('-100noreader')).toBeNull();

    const viewers = telegramService.getGroupAdmins.mock.calls.map((c: any[]) => c[0]);
    expect(viewers).toEqual([PRIMARY.mobile, BACKUP.mobile]);
    // Both managers already failed to see the channel: reading its About through them again is a wasted login.
    expect(telegramService.getChannelAbout).not.toHaveBeenCalled();
  });

  test('a manager whose users doc is not live (expired / no session) is skipped without a login', async () => {
    liveUsers = [BACKUP, ...OTHERS];
    expect(await (service as any).resolveChannelAdminMobile('-100noreader')).toBeNull();
    expect(telegramService.getGroupAdmins.mock.calls.map((c: any[]) => c[0])).toEqual([BACKUP.mobile]);
  });

  test('a manager that can see the channel still supplies the About and the admin match', async () => {
    telegramService.getGroupAdmins.mockImplementation(async (viewer: string) => {
      if (viewer !== BACKUP.mobile) throw new Error('CHAT_ADMIN_REQUIRED');
      return [{ userId: BACKUP.tgId, rank: 'admin', permissions: { addAdmins: true, postMessages: true } }];
    });
    telegramService.getChannelAbout.mockImplementation(async () => '');
    expect(await (service as any).resolveChannelAdminMobile('-100noreader')).toBe(BACKUP.mobile);
    expect(telegramService.getGroupAdmins.mock.calls.map((c: any[]) => c[0])).toEqual([PRIMARY.mobile, BACKUP.mobile]);
    expect(telegramService.getChannelAbout.mock.calls.map((c: any[]) => c[0])).toEqual([BACKUP.mobile]);
  });

  test('verifyBotIsChannelAdmin reads the admin list through each manager once, never random accounts', async () => {
    (service as any).sleep = jest.fn(async () => undefined);
    expect(await (service as any).verifyBotIsChannelAdmin('-100noreader', '42')).toBe(false);
    expect(telegramService.getGroupAdmins.mock.calls.map((c: any[]) => c[0])).toEqual([PRIMARY.mobile, BACKUP.mobile]);
  });

  test('verifyBotIsChannelAdmin skips a manager without a live users doc and dedupes primary == backup', async () => {
    (service as any).sleep = jest.fn(async () => undefined);
    process.env.channelManagerBackup = PRIMARY.mobile;
    telegramService.getGroupAdmins.mockImplementation(async () => [{ id: '42' }]);
    expect(await (service as any).verifyBotIsChannelAdmin('-100noreader', '42')).toBe(true);
    expect(telegramService.getGroupAdmins.mock.calls.map((c: any[]) => c[0])).toEqual([PRIMARY.mobile]);

    telegramService.getGroupAdmins.mockClear();
    liveUsers = [...OTHERS]; // neither manager is live
    expect(await (service as any).verifyBotIsChannelAdmin('-100noreader', '42')).toBe(false);
    expect(telegramService.getGroupAdmins).not.toHaveBeenCalled();
  });
});
