/** Shows a number the way Excel shows it under a number format code. */
import { compileDate } from "./format-date.ts";
import { type Condition, parseFormat, type Section } from "./format-code.ts";
import { formatGeneral, generalMagnitude } from "./format-decimal.ts";
import { compileNumber } from "./format-number.ts";

/** Writes one number under one format code. */
export type Formatter = (value: number) => string;

type Printer = (shown: number) => string | undefined;

interface Choice {
  readonly at: number;
  /** Whether a negative number gets a minus sign. */
  readonly signed: boolean;
}

type Chooser = (value: number) => Choice | undefined;

/** What the system date and time look like, since the computer's language would pick. */
const SYSTEM: Readonly<Record<string, string>> = { date: "yyyy-mm-dd", time: "hh:mm:ss" };

const TESTS: Readonly<Record<string, (value: number, operand: number) => boolean>> = {
  "<": (value, operand) => value < operand,
  "<=": (value, operand) => value <= operand,
  ">": (value, operand) => value > operand,
  ">=": (value, operand) => value >= operand,
  "=": (value, operand) => value === operand,
  "<>": (value, operand) => value !== operand,
};

function compileSection(section: Section, date1904: boolean): Printer | undefined {
  const { tokens, system, locale } = section;
  if (system !== undefined) return compileDate(parseFormat(SYSTEM[system]!)![0]!.tokens, date1904);
  if (tokens.some(({ kind }) => kind === "date" || kind === "elapsed" || kind === "ampm")) {
    return compileDate(tokens, date1904, locale);
  }
  if (tokens.some(({ kind }) => kind === "at")) return (value) => generalMagnitude(Math.abs(value));
  if (tokens.some(({ kind }) => kind === "general")) {
    return (value) => {
      const general = generalMagnitude(Math.abs(value));
      return tokens.map(({ kind, text }) => (kind === "general" ? general : text)).join("");
    };
  }
  const print = compileNumber(tokens);
  return (value) => print(Math.abs(value));
}

function numericSections(sections: readonly Section[]): readonly Section[] {
  if (sections.length === 4) return sections.slice(0, 3);
  const text = sections.at(-1)!.tokens.some(({ kind }) => kind === "at");
  return text ? sections.slice(0, -1) : sections;
}

function bySign(count: number): Chooser {
  return (value) => {
    if (count === 1) return { at: 0, signed: true };
    if (value < 0) return { at: 1, signed: false };
    return { at: count > 2 && value === 0 ? 2 : 0, signed: false };
  };
}

const isNegativeSection = ({ operator, operand }: Condition): boolean =>
  operand === 0 && (operator === "<" || operator === "<=");

function byCondition(sections: readonly Section[]): Chooser {
  const [first, second] = sections;
  const conditions = [
    first!.condition ?? { operator: ">", operand: 0 },
    second?.condition ?? (first!.condition ? undefined : { operator: "<", operand: 0 }),
  ];
  const meets = (at: number, value: number): boolean => {
    const condition = conditions[at];
    return !condition || TESTS[condition.operator]!(value, condition.operand);
  };
  const pick = (value: number): number | undefined => {
    if (meets(0, value)) return 0;
    if (sections.length > 1 && meets(1, value)) return 1;
    return sections.length > 2 ? 2 : undefined;
  };
  return (value) => {
    const at = pick(value);
    if (at === undefined) return undefined;
    const condition = conditions[at];
    /** The second section stays the negative one, unless only it names a condition. */
    const carriesSign = at === 1 && (first!.condition !== undefined || !second?.condition);
    return { at, signed: !carriesSign && !(condition && isNegativeSection(condition)) };
  };
}

function chooserOf(sections: readonly Section[]): Chooser {
  const conditional = sections.slice(0, 2).some(({ condition }) => condition !== undefined);
  return conditional ? byCondition(sections) : bySign(sections.length);
}

/**
 * Reads a format code once, for many numbers.
 * @param code - The code, such as `#,##0.00`
 * @param date1904 - Whether dates count from 1904
 * @returns {Formatter} Writes a number. A code it can't read gives the General format
 */
export function compileFormat(code: string, date1904 = false): Formatter {
  const sections = code === "" || /^general$/iu.test(code) ? undefined : parseFormat(code);
  const numeric = sections ? numericSections(sections) : [];
  const printers = numeric.map((section) => compileSection(section, date1904));
  if (numeric.length === 0 || printers.includes(undefined)) return formatGeneral;
  const choose = chooserOf(numeric);
  return (value) => {
    if (!Number.isFinite(value)) return String(value);
    const choice = choose(value);
    const signed = choice?.signed === true && value < 0;
    const text = choice && printers[choice.at]!(signed ? value : Math.abs(value));
    if (text === undefined) return formatGeneral(value);
    return signed ? `-${text}` : text;
  };
}

/**
 * Reads what a format code does with text: its fourth section, or a last one with `@`.
 * @param code - The format code
 * @returns {readonly (string | undefined)[] | undefined} Pieces in order, `undefined` standing for
 * the text of the cell. Nothing when text shows as it is
 */
export function textFormat(code: string): readonly (string | undefined)[] | undefined {
  const sections = parseFormat(code) ?? [];
  const last = sections.at(-1);
  const named = last?.tokens.some(({ kind }) => kind === "at") === true;
  if (!last || (sections.length < 4 && !named)) return undefined;
  const pieces = last.tokens.map(({ kind, text }) =>
    kind === "at" || kind === "general" ? undefined : text,
  );
  return pieces.length === 1 && pieces[0] === undefined ? undefined : pieces;
}

/**
 * Shows a number as Excel shows it in a cell with a format code.
 * @param value - The number, or the serial of a date
 * @param code - The format code
 * @param date1904 - Whether dates count from 1904
 * @returns {string} What the cell shows
 */
export function formatValue(value: number, code: string, date1904 = false): string {
  return compileFormat(code, date1904)(value);
}
