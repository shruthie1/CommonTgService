export interface LocalTimeParts {
  hour: number;
  localDate: string;
}

const DAYTIME_MESSAGES = [
  'Heyy, free ho abhi? 😊',
  'Oye, had lunch? Come online na',
  'Hii ji, kya chal raha hai aaj? 🙈',
  'Heyy yaar, thodi baatein karte hain?',
  'Arre hello! Online aao na 💬',
];

const EVENING_MESSAGES = [
  'Heyy, busy ho kya? 🥺',
  'Oye… u there? Bored hu',
  'Aaj baat nahi karni kya? 🙈',
  'Free ho abhi? Msg karo na 💬',
  'Oye hoye, bhool gaye kya? 😜',
];

const NIGHT_MESSAGES = [
  'Still awake? Msg karo na 💬',
  'Oye… neend nahi aa rahi, online ho?',
  'Heyy, free ho abhi? Come chat na 🙈',
  'Waiting for your msg… u there? 😊',
];

/**
 * Extracts local hour (0–23) and YYYY-MM-DD date in the user's IANA timezone.
 * Falls back cleanly to Asia/Kolkata if the timezone string is invalid.
 */
export function getLocalTimeParts(timezone: string, nowMs = Date.now()): LocalTimeParts {
  const safeTz = timezone || 'Asia/Kolkata';
  const date = new Date(nowMs);
  const format = (tz: string): LocalTimeParts => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
    return {
      hour: Number(get('hour')),
      localDate: `${get('year')}-${get('month')}-${get('day')}`,
    };
  };

  try {
    return format(safeTz);
  } catch {
    return format('Asia/Kolkata');
  }
}

export const WAKING_HOUR_START = 10; // 10:00 local
export const WAKING_HOUR_END = 23;   // 22:59 local
export const MIN_GAP_AFTER_ACTIVITY_MS = 6 * 60 * 60 * 1000; // 6 hours

/**
 * Checks whether a subscription is due for a reminder right now:
 * - User is within waking local hours (10:00–22:59)
 * - At least 6 hours have passed since last chat activity
 * - Strictly max 1 notification per (endpoint, clientId) per local calendar day
 */
export function isSubscriptionDue(
  sub: {
    timezone?: string;
    lastActiveAt?: number;
    lastSentAt?: number;
    lastSentLocalDate?: string;
  },
  nowMs = Date.now(),
): { due: boolean; local: LocalTimeParts } {
  const local = getLocalTimeParts(sub.timezone || 'Asia/Kolkata', nowMs);
  if (local.hour < WAKING_HOUR_START || local.hour >= WAKING_HOUR_END) {
    return { due: false, local };
  }
  if (sub.lastSentLocalDate && sub.lastSentLocalDate === local.localDate) {
    return { due: false, local };
  }
  if ((sub.lastActiveAt || 0) > nowMs - MIN_GAP_AFTER_ACTIVITY_MS) {
    return { due: false, local };
  }
  if ((sub.lastSentAt || 0) > nowMs - MIN_GAP_AFTER_ACTIVITY_MS) {
    return { due: false, local };
  }
  return { due: true, local };
}

export function pickIndianReminderMessage(localHour: number, rng = Math.random): string {
  const pool =
    localHour < 16
      ? DAYTIME_MESSAGES
      : localHour < 20
        ? EVENING_MESSAGES
        : NIGHT_MESSAGES;
  return pool[Math.floor(rng() * pool.length)];
}
