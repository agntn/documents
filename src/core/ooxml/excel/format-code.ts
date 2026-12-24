/** Splits an Excel number format code into its sections and their tokens. */

/** Excel takes no longer code, and a longer one would cost its length for every number. */
const MAX_CODE = 255;

export type TokenKind =
  | "literal"
  | "digit"
  | "point"
  | "comma"
  | "percent"
  | "slash"
  | "at"
  | "exponent"
  | "general"
  | "date"
  | "elapsed"
  | "ampm"
  | "condition"
  | "system"
  | "locale"
  | "break";

export interface Token {
  readonly kind: TokenKind;
  /** The characters shown for a literal, else the code as written. */
  readonly text: string;
}

export interface Condition {
  readonly operator: string;
  readonly operand: number;
}

export interface Section {
  readonly tokens: readonly Token[];
  readonly condition?: Condition;
  /** A system date or time, whose look the computer's language picks. */
  readonly system?: string;
  /** Locale the names of months and days are in, such as `415`. */
  readonly locale?: string;
}

/** A pattern and the tokens its first group, or the whole match, stands for. */
type Rule = readonly [RegExp, (text: string) => readonly Token[]];

const one = (kind: TokenKind, text: string): readonly Token[] => [{ kind, text }];

const CONDITION = /^(<=|>=|<>|<|>|=)\s*(-?\d+(?:\.\d*)?(?:E[+-]?\d+)?)$/iu;

function bracket(inside: string): readonly Token[] {
  if (/^(?:h+|m+|s+)$/iu.test(inside)) return one("elapsed", inside.toLowerCase());
  if (CONDITION.test(inside)) return one("condition", inside);
  const [, symbol, locale] = /^\$([^-]*)(?:-(.*))?$/u.exec(inside) ?? [];
  if (symbol === undefined) return [];
  const system = systemOf(locale ?? "");
  const named = system ? one("system", system) : one("locale", locale ?? "");
  return [...one("literal", symbol), ...named];
}

function systemOf(locale: string): string | undefined {
  if (/^(?:f800|x-sysdate)$/iu.test(locale)) return "date";
  return /^(?:f400|x-systime)$/iu.test(locale) ? "time" : undefined;
}

const RULES: readonly Rule[] = [
  [/"([^"]*)"/y, (text) => one("literal", text)],
  [/[\\!]([\s\S])/uy, (text) => one("literal", text)],
  [/_[\s\S]/uy, () => one("literal", " ")],
  [/\*[\s\S]/uy, () => []],
  [/\[([^\]]*)\]/y, bracket],
  [/general/iy, (text) => one("general", text)],
  [/AM\/PM|A\/P|上午\/下午/iy, (text) => one("ampm", text)],
  [/E[+-]/iy, (text) => one("exponent", text)],
  [/y+|m+|d+|h+|s+|e+|g+|b{2,}/iy, (text) => one("date", text.toLowerCase())],
  [/[0#?]/y, (text) => one("digit", text)],
  [/\./y, (text) => one("point", text)],
  [/,/y, (text) => one("comma", text)],
  [/%/y, (text) => one("percent", text)],
  [/\//y, (text) => one("slash", text)],
  [/@/y, (text) => one("at", text)],
  [/;/y, (text) => one("break", text)],
  [/[^"\\!_*[]/uy, (text) => one("literal", text)],
];

function tokensAt(code: string, at: number): [readonly Token[], number] | undefined {
  for (const [pattern, make] of RULES) {
    pattern.lastIndex = at;
    const match = pattern.exec(code);
    if (match) return [make(match[1] ?? match[0]), pattern.lastIndex];
  }
  return undefined;
}

function sectionOf(tokens: readonly Token[]): Section {
  const condition = tokens.find((token) => token.kind === "condition");
  const [, operator = "", operand] = CONDITION.exec(condition?.text ?? "") ?? [];
  const system = tokens.find((token) => token.kind === "system");
  const locale = tokens.find((token) => token.kind === "locale" && token.text !== "");
  return {
    tokens: tokens.filter(isShown),
    ...(condition && { condition: { operator, operand: Number(operand) } }),
    ...(system && { system: system.text }),
    ...(locale && { locale: locale.text }),
  };
}

function isShown({ kind, text }: Token): boolean {
  /** Empty literals are dropped, so a code full of `""` costs nothing per number. */
  if (kind === "literal") return text !== "";
  return kind !== "condition" && kind !== "system" && kind !== "locale";
}

/**
 * Reads a format code.
 * @param code - Such as `#,##0.00;[Red]-#,##0.00`
 * @returns {readonly Section[] | undefined} One to four sections, or nothing for a broken code
 */
export function parseFormat(code: string): readonly Section[] | undefined {
  if (code.length > MAX_CODE) return undefined;
  const sections: Token[][] = [[]];
  for (let at = 0; at < code.length;) {
    const found = tokensAt(code, at);
    if (!found) return undefined;
    at = found[1];
    for (const token of found[0]) {
      if (token.kind === "break") sections.push([]);
      else sections.at(-1)!.push(token);
    }
  }
  return sections.length > 4 ? undefined : sections.map(sectionOf);
}
