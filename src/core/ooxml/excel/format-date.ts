/** Shows a serial number as the date or time Excel shows. */
import type { Token } from "./format-code.ts";
import { type Names, namesFor } from "./format-locale.ts";

/** Serial of 9999-12-31, the last date Excel has. */
const LAST_DAY = 2_958_465;
/** Days between the two calendar starts, so 1904 workbooks end on the same date. */
const DAYS_TO_1904 = 1462;
const DAY_SECONDS = 86_400;
const DAY_MILLISECONDS = 86_400_000;

interface Moment {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  /** 0 for Sunday. */
  readonly weekday: number;
  /** Seconds since midnight. */
  readonly seconds: number;
  /** All seconds since serial 0, for `[h]` and its kin. */
  readonly total: number;
  /** Digits after the second. */
  readonly fraction: string;
  /** Names of months and days in the code's language. */
  readonly names: Names;
}

interface Field {
  readonly kind: "literal" | "date" | "minute" | "elapsed" | "fraction" | "ampm";
  readonly text: string;
}

type Write = (moment: Moment, width: number) => string;

const pad = (value: number, width: number): string => String(value).padStart(width, "0");

function dayName({ weekday, day, names }: Moment, width: number): string {
  if (width <= 2) return pad(day, width);
  return width === 3 ? names.shortDays[weekday]! : names.days[weekday]!;
}

function monthName({ month, names }: Moment, width: number): string {
  if (width <= 2) return pad(month, width);
  if (width === 3) return names.shortMonths[month - 1]!;
  const name = names.months[month - 1]!;
  return width === 4 ? name : String.fromCodePoint(name.codePointAt(0)!);
}

const DATE_FIELDS: Readonly<Record<string, Write>> = {
  y: ({ year }, width) => (width <= 2 ? pad(year % 100, 2) : pad(year, 4)),
  e: ({ year }) => pad(year, 4),
  g: () => "",
  b: ({ year }, width) => (width <= 2 ? pad((year + 543) % 100, 2) : pad(year + 543, 4)),
  m: monthName,
  d: dayName,
  h: ({ seconds }, width) => pad(Math.floor(seconds / 3600), Math.min(width, 2)),
  s: ({ seconds }, width) => pad(seconds % 60, Math.min(width, 2)),
};

const ELAPSED: Readonly<Record<string, number>> = { h: 3600, m: 60, s: 1 };

function ampmText(hours: number, code: string): string {
  const late = hours >= 12;
  if (code.startsWith("上")) return late ? "下午" : "上午";
  if (code.length === 3) return code[late ? 2 : 0]!;
  return late ? "PM" : "AM";
}

const WRITERS: Readonly<Record<Field["kind"], (moment: Moment, field: Field) => string>> = {
  literal: (_, { text }) => text,
  date: (moment, { text }) => DATE_FIELDS[text[0]!]!(moment, text.length),
  minute: ({ seconds }, { text }) => pad(Math.floor(seconds / 60) % 60, text.length),
  elapsed: ({ total }, { text }) => pad(Math.floor(total / ELAPSED[text[0]!]!), text.length),
  fraction: ({ fraction }, { text }) => `.${fraction.slice(0, text.length)}`,
  ampm: ({ seconds }, { text }) => ampmText(Math.floor(seconds / 3600), text),
};

function calendar(days: number, date1904: boolean): [number, number, number, number] {
  if (!date1904 && days === 0) return [1900, 1, 0, 6];
  if (!date1904 && days === 60) return [1900, 2, 29, 3];
  const start = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days < 60 ? 31 : 30);
  const date = new Date(start + days * DAY_MILLISECONDS);
  const weekday = date1904 ? date.getUTCDay() : (days + 6) % 7;
  return [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), weekday];
}

function momentOf(serial: number, { date1904, digits, names }: DateLayout): Moment | undefined {
  const unit = 10 ** digits;
  const ticks = Math.round(serial * DAY_SECONDS * unit);
  const days = Math.floor(ticks / (DAY_SECONDS * unit));
  if (serial < 0 || days > LAST_DAY - (date1904 ? DAYS_TO_1904 : 0)) return undefined;
  const rest = ticks - days * DAY_SECONDS * unit;
  const [year, month, day, weekday] = calendar(days, date1904);
  return {
    year,
    month,
    day,
    weekday,
    seconds: Math.floor(rest / unit),
    total: Math.floor(ticks / unit),
    fraction: digits === 0 ? "" : pad(rest % unit, digits),
    names,
  };
}

function isMinute(dates: readonly Token[], at: number): boolean {
  const { kind, text } = dates[at]!;
  if (kind !== "date" || !/^mm?$/u.test(text)) return false;
  return (
    dates[at - 1]?.text.startsWith("h") === true || dates[at + 1]?.text.startsWith("s") === true
  );
}

function minutes(tokens: readonly Token[]): ReadonlySet<Token> {
  const dates = tokens.filter((token) => token.kind === "date" || token.kind === "elapsed");
  return new Set(dates.filter((_, at) => isMinute(dates, at)));
}

function fractionAt(tokens: readonly Token[], at: number): number {
  let end = at + 1;
  while (tokens[end]?.text === "0" && end - at <= 3) end++;
  return end - at - 1;
}

function fieldKind(token: Token, minute: ReadonlySet<Token>): Field["kind"] {
  if (minute.has(token)) return "minute";
  const { kind } = token;
  return kind === "date" || kind === "elapsed" || kind === "ampm" ? kind : "literal";
}

function fieldsOf(tokens: readonly Token[]): Field[] | undefined {
  const minute = minutes(tokens);
  const fields: Field[] = [];
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!;
    const zeros = token.kind === "point" ? fractionAt(tokens, at) : 0;
    if (zeros > 0) {
      fields.push({ kind: "fraction", text: "0".repeat(zeros) });
      at += zeros;
    } else if (token.kind === "digit" || token.kind === "exponent") return undefined;
    else fields.push({ kind: fieldKind(token, minute), text: token.text });
  }
  return fields;
}

function onTwelveHourClock(moment: Moment): Moment {
  const hours = Math.floor(moment.seconds / 3600) % 12 || 12;
  return { ...moment, seconds: hours * 3600 + (moment.seconds % 3600) };
}

function written(fields: readonly Field[], moment: Moment): string {
  const clock = fields.some(({ kind }) => kind === "ampm") ? onTwelveHourClock(moment) : moment;
  return fields
    .map((field) => WRITERS[field.kind](field.kind === "ampm" ? moment : clock, field))
    .join("");
}

/** What every serial under one code needs. */
interface DateLayout {
  readonly date1904: boolean;
  /** Digits after the second. */
  readonly digits: number;
  readonly names: Names;
}

/**
 * Turns the tokens of a date section into a writer of serial numbers.
 * @param tokens - The section
 * @param date1904 - Whether the workbook counts from 1904
 * @param locale - Language of the names, as the code gives it
 * @returns {((serial: number) => string | undefined) | undefined} Nothing for a broken code. The
 * writer gives nothing for a serial outside the calendar
 */
export function compileDate(
  tokens: readonly Token[],
  date1904: boolean,
  locale?: string,
): ((serial: number) => string | undefined) | undefined {
  const fields = fieldsOf(tokens);
  if (!fields) return undefined;
  const digits = Math.max(
    0,
    ...fields.filter(({ kind }) => kind === "fraction").map(({ text }) => text.length),
  );
  const withDay = fields.some(({ kind, text }) => kind === "date" && /^dd?$/u.test(text));
  const dateOnly = fields.every(
    ({ kind, text }) => kind === "literal" || (kind === "date" && !/^[hs]/u.test(text)),
  );
  const layout = { date1904, digits, names: namesFor(locale, withDay) };
  return (serial) => {
    const moment = momentOf(dateOnly ? Math.floor(serial) : serial, layout);
    return moment && written(fields, moment);
  };
}
