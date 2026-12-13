export type PushLanguage = 'en' | 'hi' | 'te' | 'ta' | 'kn' | 'ml';

export interface LocalTimeParts {
  hour: number;
  minute: number;
  localDate: string;
}

type DaySlot = 'morning' | 'afternoon' | 'evening' | 'night';

const MESSAGES_BY_LANG: Record<PushLanguage, Record<DaySlot, string[]>> = {
  en: {
    morning: [
      'Good morning… woke up? 😊',
      'Just woke up, are you free? 🙈',
      'Going to shower now… come online 💬',
      'Morning baby, are you alone? 😊',
    ],
    afternoon: [
      'Are you free right now? 😊',
      'I am alone in my room… u there? 🙈',
      'Hey, bored alone… come chat 💬',
      'Are you alone? Free to talk? 😊',
    ],
    evening: [
      'I am in my room… are you free? 🙈',
      'Just got back, are you alone? 💬',
      'Hey baby, free now? Come online 😊',
      'Alone at home… waiting for u 💬',
    ],
    night: [
      'Are you alone? Come online 🙈',
      'In bedroom… still awake? 💬',
      'Can’t sleep, are you free? 😊',
      'Alone in room… msg me fast 💬',
    ],
  },
  hi: {
    morning: [
      'Good morning… uth gaye kya? 😊',
      'Heyy, chai ho gayi? Online aao na ☕',
      'Morning! Free ho abhi? Msg karo na 💬',
      'Oye, good morning! Aaj baat karein? 🙈',
    ],
    afternoon: [
      'Heyy, free ho abhi? 😊',
      'Oye, had lunch? Come online na',
      'Hii ji, kya chal raha hai aaj? 🙈',
      'Heyy yaar, thodi baatein karte hain?',
      'Arre hello! Online aao na 💬',
    ],
    evening: [
      'Heyy, busy ho kya? 🥺',
      'Oye… u there? Bored hu',
      'Aaj baat nahi karni kya? 🙈',
      'Free ho abhi? Msg karo na 💬',
      'Oye hoye, bhool gaye kya? 😜',
    ],
    night: [
      'Still awake? Msg karo na 💬',
      'Oye… neend nahi aa rahi, online ho?',
      'Heyy, free ho abhi? Come chat na 🙈',
      'Waiting for your msg… u there? 😊',
    ],
  },
  te: {
    morning: [
      'Good morning ra… lechava? 😊',
      'Heyy, coffee ayinda? Online raa na ☕',
      'Morning! Free ga unnava ipudu? 💬',
      'Oye, good morning! Koncham matladudama? 🙈',
    ],
    afternoon: [
      'Heyy, lunch ayinda? Free unte msg chey 😊',
      'Oye, bore kodthundi… online raa na 🙈',
      'Em chesthunnav? Koncham matladukundama 💬',
      'Hii, free ga unnava ipudu? Online raa 😊',
    ],
    evening: [
      'Heyy, work ayinda? Come online na 😊',
      'Oye… free ayyava? Waiting for your msg 💬',
      'Evening free ga unnava? Msg chey na 🙈',
      'Busy ga unnava? Koncham chat cheddam 😊',
    ],
    night: [
      'Inka padukoleda? Come chat na 💬',
      'Heyy, nidra ravatleda? Online unnava? 😊',
      'Oye… free unte ipudu matladudam 🙈',
    ],
  },
  ta: {
    morning: [
      'Good morning da… ezhundhutiya? 😊',
      'Heyy, coffee aacha? Online vaa na ☕',
      'Morning! Free ah irukiya ippo? 💬',
      'Oye, good morning! Konjam pesalama? 🙈',
    ],
    afternoon: [
      'Heyy, lunch aacha? Free na msg pannu 😊',
      'Oye, bore adikkudhu… online vaa na 🙈',
      'Enna panra? Konjam pesalama 💬',
      'Hii, free ah irukiya ippo? Online vaa 😊',
    ],
    evening: [
      'Heyy, work mudinjadha? Come online na 😊',
      'Oye… free aayitiya? Waiting for your msg 💬',
      'Evening free ah irukiya? Msg pannu na 🙈',
      'Busy ah? Konjam chat pannalam 😊',
    ],
    night: [
      'Innum thoongalaya? Come chat na 💬',
      'Heyy, thookkam varalaya? Online irukiya? 😊',
      'Oye… free na ippo pesalama 🙈',
    ],
  },
  kn: {
    morning: [
      'Good morning… edda? 😊',
      'Heyy, coffee aytha? Online baa na ☕',
      'Morning! Free iddiya eega? 💬',
      'Oye, good morning! Swalpa maathadona? 🙈',
    ],
    afternoon: [
      'Heyy, oota aytha? Free idre msg maadu 😊',
      'Oye, bore aagthide… online baa na 🙈',
      'En madthiddiya? Swalpa maathadona 💬',
      'Hii, free iddiya eega? Online baa 😊',
    ],
    evening: [
      'Heyy, work mugitha? Come online na 😊',
      'Oye… free aada? Waiting for your msg 💬',
      'Evening free iddiya? Msg maadu na 🙈',
      'Busy iddiya? Swalpa chat maadona 😊',
    ],
    night: [
      'Innu malagilva? Come chat na 💬',
      'Heyy, nidde barthilva? Online iddiya? 😊',
      'Oye… free idre eega maathadona 🙈',
    ],
  },
  ml: {
    morning: [
      'Good morning… ezhunnetto? 😊',
      'Heyy, chaya kudicho? Online vaa na ☕',
      'Morning! Free aano ippo? 💬',
      'Oye, good morning! Korach samsarikkam? 🙈',
    ],
    afternoon: [
      'Heyy, lunch kazhicho? Free aanenkil msg ayakk 😊',
      'Oye, bore adikkunnu… online vaa na 🙈',
      'Entha cheyyunne? Korach samsarikkam 💬',
      'Hii, free aano ippo? Online vaa 😊',
    ],
    evening: [
      'Heyy, work kazhinjo? Come online na 😊',
      'Oye… free aayo? Waiting for your msg 💬',
      'Evening free aano? Msg ayakk na 🙈',
      'Busy aano? Korach chat cheyyam 😊',
    ],
    night: [
      'Ithuvare urangiyille? Come chat na 💬',
      'Heyy, urakkam varunnille? Online undo? 😊',
      'Oye… free aanenkil ippo samsarikkam 🙈',
    ],
  },
};

const HINDI_REGIONS = [
  'delhi', 'uttarpradesh', 'bihar', 'madhyapradesh', 'rajasthan',
  'haryana', 'punjab', 'jharkhand', 'chhattisgarh', 'uttarakhand',
  'himachal', 'chandigarh', 'maharashtra', 'gujarat',
];

export function resolveLanguageFromRegion(region?: string, explicitLanguage?: string): PushLanguage {
  const explicit = (explicitLanguage || '').trim().toLowerCase();
  if (explicit === 'en' || explicit === 'te' || explicit === 'ta' || explicit === 'kn' || explicit === 'ml' || explicit === 'hi') {
    return explicit;
  }
  const r = (region || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!r) return 'en';
  if (r.includes('telangana') || r.includes('andhra')) return 'te';
  if (r.includes('tamil') || r.includes('puducherry') || r.includes('pondicherry')) return 'ta';
  if (r.includes('karnataka')) return 'kn';
  if (r.includes('kerala') || r.includes('lakshadweep')) return 'ml';
  if (HINDI_REGIONS.some((h) => r.includes(h))) return 'hi';
  return 'en';
}

/**
 * Extracts local hour (0–23), minute (0–59), and YYYY-MM-DD date in the user's IANA timezone.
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
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
    return {
      hour: Number(get('hour')),
      minute: Number(get('minute')),
      localDate: `${get('year')}-${get('month')}-${get('day')}`,
    };
  };

  try {
    return format(safeTz);
  } catch {
    return format('Asia/Kolkata');
  }
}

export const WAKING_MINUTE_START = 7 * 60 + 30;  // 07:30 local
export const WAKING_MINUTE_END = 23 * 60 + 30;   // 23:30 local
export const MAX_DAILY_PUSHES = 2;
export const MIN_GAP_AFTER_ACTIVITY_MS = 6 * 60 * 60 * 1000; // 6 hours

function isInPersonalizedWindow(local: LocalTimeParts, preferredHour: number | null): boolean {
  const mins = local.hour * 60 + local.minute;
  if (mins < WAKING_MINUTE_START || mins > WAKING_MINUTE_END) return false;

  // Slot 1: Morning peak (07:30 – 08:59 local)
  if (mins >= 7 * 60 + 30 && mins < 9 * 60) return true;

  // Slot 2 (personalized): If user was active in afternoon (12–16) or night (21–23), match their own hour
  if (
    preferredHour !== null &&
    ((preferredHour >= 12 && preferredHour <= 16) || (preferredHour >= 21 && preferredHour <= 23)) &&
    local.hour === preferredHour
  ) {
    return true;
  }

  // Slot 2 (default): Evening peak (18:30 – 19:59 local)
  if (mins >= 18 * 60 + 30 && mins < 20 * 60) return true;

  return false;
}

/**
 * Checks whether a subscription is due for a reminder right now:
 * - User is in their Morning (07:30–08:59), Evening (18:30–19:59), or personalized Active hour (afternoon/night)
 * - At least 6 hours have passed since last chat activity and last push
 * - Max 2 notifications per (endpoint, clientId) per local calendar day
 */
export function isSubscriptionDue(
  sub: {
    timezone?: string;
    lastActiveAt?: number;
    lastSentAt?: number;
    lastSentLocalDate?: string;
    sentCountToday?: number;
    activeHour?: number | null;
  },
  nowMs = Date.now(),
): { due: boolean; local: LocalTimeParts } {
  const tz = sub.timezone || 'Asia/Kolkata';
  const local = getLocalTimeParts(tz, nowMs);

  const preferredHour =
    typeof sub.activeHour === 'number' && sub.activeHour >= 0 && sub.activeHour <= 23
      ? sub.activeHour
      : sub.lastActiveAt
        ? getLocalTimeParts(tz, sub.lastActiveAt).hour
        : null;

  if (!isInPersonalizedWindow(local, preferredHour)) {
    return { due: false, local };
  }

  const sentToday =
    sub.lastSentLocalDate && sub.lastSentLocalDate === local.localDate
      ? (typeof sub.sentCountToday === 'number' && sub.sentCountToday > 0 ? sub.sentCountToday : 1)
      : 0;
  if (sentToday >= MAX_DAILY_PUSHES) {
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

export function pickIndianReminderMessage(
  localHour: number,
  language: PushLanguage = 'en',
  rng = Math.random,
): string {
  const slot: DaySlot =
    localHour < 12
      ? 'morning'
      : localHour < 17
        ? 'afternoon'
        : localHour < 21
          ? 'evening'
          : 'night';
  const langPool = MESSAGES_BY_LANG[language] || MESSAGES_BY_LANG.en;
  const pool = langPool[slot];
  return pool[Math.floor(rng() * pool.length)];
}
