import { createECDH, randomBytes } from 'crypto';
import {
  buildVapidAuthHeader,
  encryptWebPushPayload,
  generateVapidKeyPair,
  isAllowedPushEndpoint,
  isValidPushKeys,
} from '../web-push-crypto';
import { WebPushService } from '../web-push.service';
import { PushSubscriptionSchema } from '../schemas/push-subscription.schema';
import {
  getLocalTimeParts,
  isSubscriptionDue,
  pickIndianReminderMessage,
  MESSAGES_BY_LANG,
  reminderPersonaName,
  resolveLanguageFromRegion,
} from '../push-messages';

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

describe('Web Push crypto & reminder scheduling', () => {
  test('builds valid RFC 8292 VAPID ES256 Authorization header', () => {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const pub = toBase64Url(ecdh.getPublicKey());
    const priv = toBase64Url(ecdh.getPrivateKey());

    const header = buildVapidAuthHeader(
      'https://fcm.googleapis.com/fcm/send/sample-token',
      { publicKey: pub, privateKey: priv, subject: 'mailto:test@paidgirls.site' },
      1_700_000_000,
    );

    expect(header.startsWith('vapid t=')).toBe(true);
    expect(header).toContain(`, k=${pub}`);
    const jwt = header.slice('vapid t='.length).split(',')[0];
    expect(jwt.split('.').length).toBe(3);
  });

  test('encrypts Web Push payload into RFC 8291 aes128gcm binary frame', () => {
    const clientEcdh = createECDH('prime256v1');
    clientEcdh.generateKeys();
    const p256dh = toBase64Url(clientEcdh.getPublicKey());
    const auth = toBase64Url(randomBytes(16));

    const frame = encryptWebPushPayload(
      JSON.stringify({ title: 'Shruthi', body: 'Heyy, free ho abhi? 😊' }),
      { p256dh, auth },
    );

    // Header: 16B salt + 4B rs + 1B idlen (65) + 65B pubkey = 86B, plus ciphertext + 16B tag
    expect(frame.length).toBeGreaterThan(86 + 16);
    expect(frame.readUInt32BE(16)).toBe(4096);
    expect(frame[20]).toBe(65);
    expect(frame[21]).toBe(0x04);
  });

  test('enforces morning (07:30), evening (18:30), personalized activeHour slots, 6h gap, and max 2 pushes/day', () => {
    // 2026-12-12 02:00 UTC = 07:30 IST (morning slot)
    const morningIst = Date.UTC(2026, 11, 12, 2, 0, 0);
    // 2026-12-12 08:00 UTC = 13:30 IST (afternoon — only due if user activeHour=13), 03:00 NY (sleeping)
    const afternoonIst = Date.UTC(2026, 11, 12, 8, 0, 0);
    // 2026-12-12 13:00 UTC = 18:30 IST (evening slot)
    const eveningIst = Date.UTC(2026, 11, 12, 13, 0, 0);

    const eightHoursAgo = eveningIst - 8 * 60 * 60 * 1000;
    const twoHoursAgo = eveningIst - 2 * 60 * 60 * 1000;

    // Morning 07:30 IST is due
    expect(
      isSubscriptionDue(
        { timezone: 'Asia/Kolkata', lastActiveAt: morningIst - 8 * 3600_000, lastSentAt: 0, lastSentLocalDate: '' },
        morningIst,
      ).due,
    ).toBe(true);

    // Afternoon 13:30 IST is due for an afternoon-active user (activeHour=13)
    const afternoonUser = isSubscriptionDue(
      { timezone: 'Asia/Kolkata', activeHour: 13, lastActiveAt: afternoonIst - 8 * 3600_000, lastSentAt: 0, lastSentLocalDate: '' },
      afternoonIst,
    );
    expect(afternoonUser.due).toBe(true);
    expect(afternoonUser.local.hour).toBe(13);

    // Afternoon 13:30 IST is NOT due for a morning-only user (activeHour=9)
    expect(
      isSubscriptionDue(
        { timezone: 'Asia/Kolkata', activeHour: 9, lastActiveAt: afternoonIst - 8 * 3600_000, lastSentAt: 0, lastSentLocalDate: '' },
        afternoonIst,
      ).due,
    ).toBe(false);

    // Blocked in sleeping timezone (03:00 New York)
    expect(
      isSubscriptionDue(
        { timezone: 'America/New_York', lastActiveAt: afternoonIst - 8 * 3600_000, lastSentAt: 0, lastSentLocalDate: '' },
        afternoonIst,
      ).due,
    ).toBe(false);

    // 2nd push on same day IS allowed in evening after 6h gap when sentCountToday=1
    expect(
      isSubscriptionDue(
        { timezone: 'Asia/Kolkata', lastActiveAt: eightHoursAgo, lastSentAt: eightHoursAgo, lastSentLocalDate: '2026-12-12', sentCountToday: 1 },
        eveningIst,
      ).due,
    ).toBe(true);

    // 3rd push on same day is BLOCKED when sentCountToday=2
    expect(
      isSubscriptionDue(
        { timezone: 'Asia/Kolkata', lastActiveAt: eightHoursAgo, lastSentAt: eightHoursAgo, lastSentLocalDate: '2026-12-12', sentCountToday: 2 },
        eveningIst,
      ).due,
    ).toBe(false);

    // Blocked when user was active < 6h ago
    expect(
      isSubscriptionDue(
        { timezone: 'Asia/Kolkata', lastActiveAt: twoHoursAgo, lastSentAt: 0, lastSentLocalDate: '' },
        eveningIst,
      ).due,
    ).toBe(false);
  });

  test('maps Indian states to local languages and picks localized time-of-day copy', () => {
    const nowMs = Date.UTC(2026, 11, 12, 14, 0, 0); // 19:30 IST
    const local = getLocalTimeParts('Invalid/Zone', nowMs);
    expect(local.hour).toBe(19);

    expect(resolveLanguageFromRegion('Telangana')).toBe('te');
    expect(resolveLanguageFromRegion('Andhra Pradesh')).toBe('te');
    expect(resolveLanguageFromRegion('Tamil Nadu')).toBe('ta');
    expect(resolveLanguageFromRegion('Karnataka')).toBe('kn');
    expect(resolveLanguageFromRegion('Kerala')).toBe('ml');
    expect(resolveLanguageFromRegion('Maharashtra')).toBe('hi');
    expect(resolveLanguageFromRegion('Delhi')).toBe('hi');
    expect(resolveLanguageFromRegion('')).toBe('en');
    expect(resolveLanguageFromRegion('California')).toBe('en');

    expect(pickIndianReminderMessage(7, 'en', 'Shruthi', () => 0)).toContain('woke up');
    expect(pickIndianReminderMessage(7, 'te', 'Shruthi', () => 0)).toContain('lechava');
    expect(pickIndianReminderMessage(13, 'ta', 'Shruthi', () => 0)).toContain('aacha');
    expect(pickIndianReminderMessage(19, 'kn', 'Shruthi', () => 0)).toContain('mugitha');
    expect(pickIndianReminderMessage(22, 'ml', 'Shruthi', () => 0)).toContain('urangiyille');
    expect(pickIndianReminderMessage(8, 'hi', 'Shruthi', () => 0)).toContain('uth gaye');
  });

  test('reminder copy: no emoji, every line carries the persona name and speaks as her (owner 2026-12-26)', () => {
    const emoji = /[\p{Extended_Pictographic}\u{FE0F}\u{1F3FB}-\u{1F3FF}]/u;
    for (const [lang, slots] of Object.entries(MESSAGES_BY_LANG)) {
      for (const [slot, lines] of Object.entries(slots)) {
        for (const line of lines) {
          expect({ lang, slot, line, emoji: emoji.test(line) }).toEqual({ lang, slot, line, emoji: false });
          expect({ lang, slot, line, hasName: line.includes('{name}') }).toEqual({ lang, slot, line, hasName: true });
        }
      }
    }
    for (const hour of [8, 13, 19, 22]) {
      for (const lang of ['en', 'hi', 'te', 'ta', 'kn', 'ml'] as const) {
        for (const r of [0, 0.5, 0.99]) {
          const text = pickIndianReminderMessage(hour, lang, 'Kavyaa', () => r);
          expect(text).toContain('Kavyaa');
          expect(text).not.toContain('{name}');
        }
      }
    }
    expect(reminderPersonaName('Shruthie Gauda', 'shruthi1')).toBe('Shruthie');
    expect(reminderPersonaName('', 'kavya2')).toBe('Kavya');
    expect(reminderPersonaName(undefined, 'meghana1')).toBe('Meghana');
  });

  test('blocks non-push / internal SSRF endpoints and malformed keys', () => {
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(isAllowedPushEndpoint('https://web.push.apple.com/Q123')).toBe(true);
    expect(isAllowedPushEndpoint('http://127.0.0.1:5001/internal')).toBe(false);
    expect(isAllowedPushEndpoint('https://127.0.0.1/internal')).toBe(false);
    expect(isAllowedPushEndpoint('https://evil.example.com/hook')).toBe(false);

    expect(isValidPushKeys({ p256dh: 'bad', auth: 'bad' })).toBe(false);
  });

  test('isolates malformed stored records and paginates past sleeping subscriptions', async () => {
    const key = createECDH('prime256v1');
    key.generateKeys();
    const prevPub = process.env.VAPID_PUBLIC_KEY;
    const prevPriv = process.env.VAPID_PRIVATE_KEY;
    process.env.VAPID_PUBLIC_KEY = toBase64Url(key.getPublicKey());
    process.env.VAPID_PRIVATE_KEY = toBase64Url(key.getPrivateKey());

    try {
      const now = Date.UTC(2026, 11, 12, 13, 0, 0); // 18:30 IST (evening slot), 03:00 Honolulu (sleeping)
      const validKeys = {
        p256dh: toBase64Url(key.getPublicKey()),
        auth: toBase64Url(randomBytes(16)),
      };
      const rows = [
        {
          _id: '001',
          endpoint: 'https://fcm.googleapis.com/fcm/send/poison',
          clientId: 'shruthi1',
          clientName: 'Shruthi',
          timezone: 'Asia/Kolkata',
          chatUrl: '/chat',
          lastActiveAt: now - 86_400_000,
          lastSentAt: 0,
          lastSentLocalDate: '',
          consecutiveFailures: 0,
          keys: { p256dh: 'invalid', auth: 'invalid' },
        },
        {
          _id: '002',
          endpoint: 'https://fcm.googleapis.com/fcm/send/sleeping',
          clientId: 'shruthi1',
          clientName: 'Shruthi',
          timezone: 'Pacific/Honolulu',
          chatUrl: '/chat',
          lastActiveAt: now - 86_400_000,
          lastSentAt: 0,
          lastSentLocalDate: '',
          consecutiveFailures: 0,
          keys: validKeys,
        },
        {
          _id: '003',
          endpoint: 'https://fcm.googleapis.com/fcm/send/eligible',
          clientId: 'shruthi1',
          clientName: 'Shruthi',
          timezone: 'Asia/Kolkata',
          chatUrl: '/chat',
          lastActiveAt: now - 86_400_000,
          lastSentAt: 0,
          lastSentLocalDate: '',
          consecutiveFailures: 0,
          keys: validKeys,
        },
      ];

      const deleted: string[] = [];
      const mockModel = {
        find(query: any) {
          const gt = query?._id?.$gt;
          const filtered = gt ? rows.filter((r) => r._id > gt) : rows;
          return {
            sort() {
              return this;
            },
            limit(n: number) {
              this._slice = filtered.slice(0, n);
              return this;
            },
            lean() {
              return Promise.resolve(this._slice);
            },
          };
        },
        updateOne: async () => ({}),
        deleteOne: async (filter: any) => {
          deleted.push(filter._id);
          return {};
        },
      } as any;

      const svc = new WebPushService(mockModel);
      const originalSendOne = svc.sendOne.bind(svc);
      jest.spyOn(svc, 'sendOne').mockImplementation(async (sub, payload, vapid) => {
        if (sub.endpoint.endsWith('/poison')) {
          return originalSendOne(sub, payload, vapid);
        }
        return { ok: true, status: 201 };
      });

      // pageSize=2 forces pagination past the poison + sleeping records to reach '003'
      const summary = await svc.dispatchDueReminders(now, 10, 2);
      expect(summary).toEqual({ scanned: 3, sent: 1, removed: 1, skipped: 1 });
      expect(deleted).toEqual(['001']);
    } finally {
      process.env.VAPID_PUBLIC_KEY = prevPub;
      process.env.VAPID_PRIVATE_KEY = prevPriv;
    }
  });

  test('auto-generates and persists VAPID keys in MongoDB when env vars are unset', async () => {
    const prevPub = process.env.VAPID_PUBLIC_KEY;
    const prevPriv = process.env.VAPID_PRIVATE_KEY;
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;

    try {
      let storedDoc: any = null;
      let findOneAndUpdateCalls = 0;

      const mockModel = {
        db: {
          collection: () => ({
            findOne: async () => storedDoc,
            findOneAndUpdate: async (_filter: any, update: any) => {
              findOneAndUpdateCalls += 1;
              if (!storedDoc) {
                storedDoc = { _id: 'vapid-keys', ...update.$setOnInsert };
              }
              return storedDoc;
            },
          }),
        },
      } as any;

      const svc = new WebPushService(mockModel);
      const first = await svc.getVapidConfig();
      const second = await svc.getVapidConfig();

      expect(first).not.toBeNull();
      expect(second).toEqual(first);
      expect(findOneAndUpdateCalls).toBe(1);

      // Verify generated keypair signs a valid RFC 8292 VAPID header
      const header = buildVapidAuthHeader('https://fcm.googleapis.com/fcm/send/abc', first!, 1_700_000_000);
      expect(header.startsWith('vapid t=')).toBe(true);
      expect(header).toContain(`, k=${first!.publicKey}`);

      // Direct helper sanity check
      const pair = generateVapidKeyPair();
      expect(pair.publicKey.length).toBeGreaterThan(80);
      expect(pair.privateKey.length).toBeGreaterThan(40);
    } finally {
      if (prevPub !== undefined) process.env.VAPID_PUBLIC_KEY = prevPub;
      if (prevPriv !== undefined) process.env.VAPID_PRIVATE_KEY = prevPriv;
    }
  });

  test('declares compound index { consecutiveFailures, lastSentAt, lastActiveAt } on PushSubscriptionSchema', () => {
    const indexes = PushSubscriptionSchema.indexes().map(([spec]) => spec);
    expect(indexes).toContainEqual({ consecutiveFailures: 1, lastSentAt: 1, lastActiveAt: 1 });
  });

  test('logs a warning and skips dispatch when VAPID config is null', async () => {
    const svc = new WebPushService({} as any);
    jest.spyOn(svc, 'getVapidConfig').mockResolvedValue(null);
    const warnSpy = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);

    const summary = await svc.dispatchDueReminders();
    expect(summary).toEqual({ scanned: 0, sent: 0, removed: 0, skipped: 0 });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('VAPID'));
  });

  test('dispatches due reminders with bounded concurrency (<= 10 in flight) and respects sendLimit', async () => {
    const key = createECDH('prime256v1');
    key.generateKeys();
    const prevPub = process.env.VAPID_PUBLIC_KEY;
    const prevPriv = process.env.VAPID_PRIVATE_KEY;
    process.env.VAPID_PUBLIC_KEY = toBase64Url(key.getPublicKey());
    process.env.VAPID_PRIVATE_KEY = toBase64Url(key.getPrivateKey());

    try {
      const now = Date.UTC(2026, 11, 12, 13, 0, 0); // 18:30 IST (evening slot)
      const validKeys = {
        p256dh: toBase64Url(key.getPublicKey()),
        auth: toBase64Url(randomBytes(16)),
      };
      const rows = Array.from({ length: 25 }, (_, i) => ({
        _id: String(i + 1).padStart(3, '0'),
        endpoint: `https://fcm.googleapis.com/fcm/send/sub-${i}`,
        clientId: 'shruthi1',
        clientName: 'Shruthi',
        timezone: 'Asia/Kolkata',
        chatUrl: '/chat',
        lastActiveAt: now - 86_400_000,
        lastSentAt: 0,
        lastSentLocalDate: '',
        consecutiveFailures: 0,
        keys: validKeys,
      }));

      const mockModel = {
        find(query: any) {
          const gt = query?._id?.$gt;
          const filtered = gt ? rows.filter((r) => r._id > gt) : rows;
          return {
            sort() { return this; },
            limit(n: number) { this._slice = filtered.slice(0, n); return this; },
            lean() { return Promise.resolve(this._slice); },
          };
        },
        updateOne: jest.fn().mockResolvedValue({}),
        deleteOne: jest.fn().mockResolvedValue({}),
      } as any;

      const svc = new WebPushService(mockModel);
      let active = 0;
      let maxActive = 0;
      jest.spyOn(svc, 'sendOne').mockImplementation(async () => {
        active += 1;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return { ok: true, status: 201 };
      });

      const summary = await svc.dispatchDueReminders(now, 15, 25);
      expect(summary).toEqual({ scanned: 25, sent: 15, removed: 0, skipped: 0 });
      expect(maxActive).toBeGreaterThan(1);
      expect(maxActive).toBeLessThanOrEqual(10);
      const payload = (svc.sendOne as jest.Mock).mock.calls[0][1];
      expect(payload.title).toBe('Shruthi');
      expect(payload.body).toContain('Shruthi');
      expect(payload.body).not.toMatch(/\p{Extended_Pictographic}/u);
    } finally {
      process.env.VAPID_PUBLIC_KEY = prevPub;
      process.env.VAPID_PRIVATE_KEY = prevPriv;
    }
  });
});
