/** Names months and days in the language a format code such as `[$-415]` asks for. */

export interface Names {
  readonly months: readonly string[];
  readonly shortMonths: readonly string[];
  /** Sunday first. */
  readonly days: readonly string[];
  readonly shortDays: readonly string[];
}

/** Languages by the low ten bits of a Windows locale id. */
const LANGUAGES: Readonly<Record<number, string>> = {
  1: "ar",
  2: "bg",
  3: "ca",
  4: "zh",
  5: "cs",
  6: "da",
  7: "de",
  8: "el",
  9: "en",
  10: "es",
  11: "fi",
  12: "fr",
  13: "he",
  14: "hu",
  15: "is",
  16: "it",
  17: "ja",
  18: "ko",
  19: "nl",
  20: "nb",
  21: "pl",
  22: "pt",
  24: "ro",
  25: "ru",
  26: "hr",
  27: "sk",
  28: "sq",
  29: "sv",
  30: "th",
  31: "tr",
  32: "ur",
  33: "id",
  34: "uk",
  35: "be",
  36: "sl",
  37: "et",
  38: "lv",
  39: "lt",
  41: "fa",
  42: "vi",
  43: "hy",
  44: "az",
  45: "eu",
  47: "mk",
  54: "af",
  55: "ka",
  57: "hi",
  62: "ms",
  63: "kk",
  65: "sw",
  69: "bn",
  73: "ta",
  74: "te",
  82: "cy",
  83: "km",
  86: "gl",
};

/** Locale ids whose names differ from their language's. */
const EXACT: Readonly<Record<number, string>> = {
  0x0404: "zh-TW",
  0x0416: "pt-BR",
  0x0814: "nn",
  0x081a: "sr-Latn",
  0x0c04: "zh-HK",
  0x0c07: "de-AT",
  0x0c1a: "sr-Cyrl",
  0x141a: "bs",
  0x241a: "sr-Latn",
  0x281a: "sr-Cyrl",
};

export const ENGLISH: Names = {
  months: [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ],
  shortMonths: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  days: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  shortDays: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
};

const KNOWN = new Set([...Object.values(LANGUAGES), ...Object.values(EXACT)]);

/** Bounded by the known tags, each with and without a day. */
const CACHE = new Map<string, Names>();

function tagOf(id: string): string | undefined {
  if (/^[0-9a-f]{1,8}$/iu.test(id)) {
    const locale = Number.parseInt(id, 16) % 0x10000;
    return EXACT[locale] ?? LANGUAGES[locale % 0x400];
  }
  const [language = "", region = ""] = id.split("-");
  const regional = `${language.toLowerCase()}-${region.toUpperCase()}`;
  return KNOWN.has(regional) ? regional : language.toLowerCase();
}

function monthName(locale: string, month: number, withDay: boolean): string {
  const date = new Date(Date.UTC(2021, month, 15));
  const alone = new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" }).format(date);
  if (!withDay) return alone;
  /** Next to a day some languages take another form, such as the Polish genitive. */
  const parts = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  }).formatToParts(date);
  const named = parts.find(({ type }) => type === "month")?.value ?? "";
  return /^\d*$/u.test(named) ? alone : named;
}

function shortMonth(locale: string, month: number): string {
  const date = new Date(Date.UTC(2021, month, 15));
  const short = new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" }).format(date);
  if (!/^\d+$/u.test(short)) return short;
  /** Lithuanian and Bulgarian give a number for it, where Excel shows the start of the name. */
  return monthName(locale, month, false).slice(0, 3);
}

function namesIn(locale: string, withDay: boolean): Names {
  const long = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
  const short = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  const months = Array.from({ length: 12 }, (_, at) => at);
  const week = Array.from({ length: 7 }, (_, at) => new Date(Date.UTC(2021, 7, 1 + at)));
  return {
    months: months.map((at) => monthName(locale, at, withDay)),
    shortMonths: months.map((at) => shortMonth(locale, at)),
    days: week.map((day) => long.format(day)),
    shortDays: week.map((day) => short.format(day)),
  };
}

/**
 * Gives the names of months and days for the locale of a format code.
 * @param id - What follows `-` in `[$-415]`, if anything
 * @param withDay - Whether the code shows a day of the month beside them
 * @returns {Names} English for no locale and for one not known
 */
export function namesFor(id: string | undefined, withDay: boolean): Names {
  const tag = tagOf(id ?? "");
  if (tag === undefined || tag === "en" || !KNOWN.has(tag)) return ENGLISH;
  const key = `${tag} ${withDay}`;
  let names = CACHE.get(key);
  if (!names) {
    const locale = `${tag}-u-ca-gregory-nu-latn`;
    const supported = Intl.DateTimeFormat.supportedLocalesOf(locale).length > 0;
    names = supported ? namesIn(locale, withDay) : ENGLISH;
    CACHE.set(key, names);
  }
  return names;
}
