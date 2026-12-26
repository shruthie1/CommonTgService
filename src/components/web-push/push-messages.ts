export type PushLanguage = 'en' | 'hi' | 'te' | 'ta' | 'kn' | 'ml';

export interface LocalTimeParts {
  hour: number;
  minute: number;
  localDate: string;
}

type DaySlot = 'morning' | 'afternoon' | 'evening' | 'night';

// Customer reminder copy (owner 2026-12-26): no emojis, the persona speaks to the one reader by name ({name} =
// her first name), one or two short sentences. No claims about the reader and no fake unread messages.
// A test keeps every line emoji-free and carrying {name}.
export const MESSAGES_BY_LANG: Record<PushLanguage, Record<DaySlot, string[]>> = {
  en: {
    morning: [
      "Good morning, it's {name}. Just woke up and thought of you. Free to talk for a bit?",
      "{name} here. Morning! Open my chat and say hi before your day gets busy.",
      "It's {name}. Having my morning coffee and missing our chat. Come online?",
      "Hi, {name} here. Are you free this morning? I'd love to hear from you.",
    ],
    afternoon: [
      "Hi, it's {name}. Are you free right now? Tell me how your day is going.",
      "{name} here. My afternoon is slow and I'd like some company. Come chat with me?",
      "It's {name}. Taking a break? Send me a hi and let's talk for a while.",
      "{name} here. Free to talk now? I'm in our chat, waiting for your message.",
    ],
    evening: [
      "Hi, it's {name}. Free this evening? Come and talk to me for a bit.",
      "{name} here. I just got back and want to talk. Are you free now?",
      "It's {name}. Come online tonight. I'd like to see you on a video call.",
      "{name} here. Thinking of you this evening. Open our chat and say hi.",
    ],
    night: [
      "{name} here. Still awake? Come talk to me before you sleep.",
      "It's {name}. I can't sleep yet. Are you free to chat for a while?",
      "Hi, it's {name}. Up late? Open my chat and send me a message.",
      "{name} here. Before you sleep, come and say goodnight to me.",
    ],
  },
  hi: {
    morning: [
      "{name} here. Good morning… uth gaye kya? Msg karo na.",
      "It's {name}. Heyy, chai ho gayi? Online aao na, baat karte hain.",
      "{name} here. Morning! Free ho abhi? Msg karo na.",
      "It's {name}. Good morning! Aaj thodi baat karein?",
    ],
    afternoon: [
      "{name} here. Heyy, free ho abhi? Thodi baat karte hain.",
      "It's {name}. Lunch ho gaya? Online aao na.",
      "{name} here. Hii ji, kya chal raha hai aaj? Batao na.",
      "It's {name}. Heyy yaar, thodi baatein karte hain?",
      "{name} here. Arre hello! Online aao na, wait kar rahi hoon.",
    ],
    evening: [
      "{name} here. Heyy, busy ho kya? Free ho toh msg karo.",
      "It's {name}. Oye… u there? Bored hoon, baat karo na.",
      "{name} here. Aaj baat nahi karni kya? Online aao na.",
      "It's {name}. Free ho abhi? Msg karo na.",
      "{name} here. Bhool gaye kya? Ek hi bol do na.",
    ],
    night: [
      "{name} here. Still awake? Msg karo na.",
      "It's {name}. Neend nahi aa rahi, online ho?",
      "{name} here. Heyy, free ho abhi? Come chat na.",
      "It's {name}. Sone se pehle ek msg karo na.",
    ],
  },
  te: {
    morning: [
      "{name} here. Good morning ra… lechava? Free unte msg chey.",
      "It's {name}. Heyy, coffee ayinda? Online raa na.",
      "{name} here. Morning! Free ga unnava ipudu?",
      "It's {name}. Good morning! Koncham matladudama?",
    ],
    afternoon: [
      "{name} here. Heyy, lunch ayinda? Free unte msg chey.",
      "It's {name}. Bore kodthundi… online raa na.",
      "{name} here. Em chesthunnav? Koncham matladukundama.",
      "It's {name}. Hii, free ga unnava ipudu? Online raa.",
    ],
    evening: [
      "{name} here. Heyy, work ayinda? Come online na.",
      "It's {name}. Free ayyava? Nee msg kosam waiting.",
      "{name} here. Evening free ga unnava? Msg chey na.",
      "It's {name}. Busy ga unnava? Koncham chat cheddam.",
    ],
    night: [
      "{name} here. Inka padukoleda? Come chat na.",
      "It's {name}. Heyy, nidra ravatleda? Online unnava?",
      "{name} here. Free unte ipudu matladudam.",
    ],
  },
  ta: {
    morning: [
      "{name} here. Good morning da… ezhundhutiya? Free na msg pannu.",
      "It's {name}. Heyy, coffee aacha? Online vaa na.",
      "{name} here. Morning! Free ah irukiya ippo?",
      "It's {name}. Good morning! Konjam pesalama?",
    ],
    afternoon: [
      "{name} here. Heyy, lunch aacha? Free na msg pannu.",
      "It's {name}. Bore adikkudhu… online vaa na.",
      "{name} here. Enna panra? Konjam pesalama.",
      "It's {name}. Hii, free ah irukiya ippo? Online vaa.",
    ],
    evening: [
      "{name} here. Heyy, work mudinjadha? Come online na.",
      "It's {name}. Free aayitiya? Un msg-ku waiting.",
      "{name} here. Evening free ah irukiya? Msg pannu na.",
      "It's {name}. Busy ah? Konjam chat pannalam.",
    ],
    night: [
      "{name} here. Innum thoongalaya? Come chat na.",
      "It's {name}. Heyy, thookkam varalaya? Online irukiya?",
      "{name} here. Free na ippo pesalama.",
    ],
  },
  kn: {
    morning: [
      "{name} here. Good morning… edda? Free idre msg maadu.",
      "It's {name}. Heyy, coffee aytha? Online baa na.",
      "{name} here. Morning! Free iddiya eega?",
      "It's {name}. Good morning! Swalpa maathadona?",
    ],
    afternoon: [
      "{name} here. Heyy, oota aytha? Free idre msg maadu.",
      "It's {name}. Bore aagthide… online baa na.",
      "{name} here. En madthiddiya? Swalpa maathadona.",
      "It's {name}. Hii, free iddiya eega? Online baa.",
    ],
    evening: [
      "{name} here. Heyy, work mugitha? Come online na.",
      "It's {name}. Free aada? Ninna msg-ge waiting.",
      "{name} here. Evening free iddiya? Msg maadu na.",
      "It's {name}. Busy iddiya? Swalpa chat maadona.",
    ],
    night: [
      "{name} here. Innu malagilva? Come chat na.",
      "It's {name}. Heyy, nidde barthilva? Online iddiya?",
      "{name} here. Free idre eega maathadona.",
    ],
  },
  ml: {
    morning: [
      "{name} here. Good morning… ezhunnetto? Free aanenkil msg ayakk.",
      "It's {name}. Heyy, chaya kudicho? Online vaa na.",
      "{name} here. Morning! Free aano ippo?",
      "It's {name}. Good morning! Korach samsarikkam?",
    ],
    afternoon: [
      "{name} here. Heyy, lunch kazhicho? Free aanenkil msg ayakk.",
      "It's {name}. Bore adikkunnu… online vaa na.",
      "{name} here. Entha cheyyunne? Korach samsarikkam.",
      "It's {name}. Hii, free aano ippo? Online vaa.",
    ],
    evening: [
      "{name} here. Heyy, work kazhinjo? Come online na.",
      "It's {name}. Free aayo? Ninte msg-nu waiting.",
      "{name} here. Evening free aano? Msg ayakk na.",
      "It's {name}. Busy aano? Korach chat cheyyam.",
    ],
    night: [
      "{name} here. Ithuvare urangiyille? Come chat na.",
      "It's {name}. Heyy, urakkam varunnille? Online undo?",
      "{name} here. Free aanenkil ippo samsarikkam.",
    ],
  },
};

/** The persona's first name for reminder copy: first word of the client name, else the letters of the client id. */
export function reminderPersonaName(clientName?: string, clientId?: string): string {
  const fromName = String(clientName || '').trim().split(/\s+/)[0] || '';
  if (/^\p{L}+$/u.test(fromName)) return fromName.charAt(0).toUpperCase() + fromName.slice(1);
  const letters = String(clientId || '').toLowerCase().replace(/[^a-z]/g, '');
  return letters ? letters.charAt(0).toUpperCase() + letters.slice(1) : 'Me';
}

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
  language: PushLanguage,
  personaName: string,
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
  return pool[Math.floor(rng() * pool.length)].split('{name}').join(personaName);
}
