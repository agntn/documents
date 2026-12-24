/** Keeps text from turning into Markdown, and writes the syntax that holds raw text. */

/** What stands around a text. The character next to it can make or break syntax. */
export interface TextPlace {
  /** Character in front, empty at a line start. */
  readonly before: string;
  /** Character behind, empty at a line end. */
  readonly after: string;
  /** What follows at once when the marks around it close there. */
  readonly tail: string;
  /** Whether it is the text of a link, where a bracket would end it. */
  readonly inLink: boolean;
  /** Whether a mark opens right in front. */
  readonly inMark: boolean;
  readonly tildes: Tildes;
}

/**
 * What the tildes of a line can do. A single one has nothing to pair with. With more of them any
 * that could close a pair is a danger, and next to struck text every one.
 */
export type Tildes = "single" | "more" | "struck";

/** A text with a line of its own. */
export const ALONE: TextPlace = {
  before: "",
  after: "",
  tail: "",
  inLink: false,
  inMark: false,
  tildes: "single",
};

/** An address GFM links by itself. All up to the next space belongs to it. */
const ADDRESS = /(?<![a-zA-Z])(?:(?:https?|ftp):\/\/|www\.)[\p{L}\p{N}][^\s<]*/u.source;
/**
 * Characters where Markdown would act on them. A star between words and an underscore inside a word
 * stay as they are.
 */
const SYNTAX =
  /\\(?=[!-/:-@[-`{-~\s]|https?:|ftp:|www\.|$)|\*(?!(?<=\S\s+\*)\s+\S)|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])|`|<(?=[a-zA-Z/!?])|&(?=#?\w+;)/u
    .source;
const IN_TEXT = /\[(?=\^)|\](?=\()|!(?=www\.|\[$)/u.source;
const IN_LINK = /[[\]]/u.source;
const TILDES: Readonly<Record<Tildes, string>> = {
  single: /(?!)/u.source,
  more: /(?<=\S)~/u.source,
  struck: /~/u.source,
};

function anyOf(...patterns: readonly string[]): RegExp {
  return new RegExp(patterns.join("|"), "gu");
}

/** What to escape, by the tildes of the line: in text, in a link, in an address. */
const PATTERNS = new Map(
  Object.entries(TILDES).map(([tildes, pattern]) => [
    tildes,
    {
      text: anyOf(ADDRESS, SYNTAX, pattern, IN_TEXT),
      link: anyOf(SYNTAX, pattern, IN_LINK),
      address: anyOf(SYNTAX, pattern),
    },
  ]),
);

/** Three or more of one sign with nothing else on the line. */
const RULE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/u;
/** The line under the header of a table. */
const DELIMITER_ROW = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?$/u;
/** A name in brackets with a colon, which would give an address or a note that name. */
const DEFINITION = /^(\[(?:[^\]\\]|\\.){1,999}\]):/u;

/**
 * Drops what no text should carry: control characters and hyphens that show only at a line end.
 * @param text - Text from a file
 * @returns {string} What shows
 */
export function visibleText(text: string): string {
  return text.replaceAll("\n", " ").replaceAll(/(?!\t)\p{Cc}|\u00AD/gu, "");
}

function entitySafe(text: string): string {
  return text.replaceAll(/&(?=#?\w+;)/gu, "&amp;");
}

/** What each bracket adds to the closing ones left over. */
const BRACKETS: Readonly<Record<string, readonly [")" | "]", number]>> = {
  "(": [")", -1],
  ")": [")", 1],
  "[": ["]", -1],
  "]": ["]", 1],
};

/**
 * Finds where an address ends when punctuation or a bracket of the sentence follows it.
 * @param run - The address up to the next space
 * @returns {number} Its length
 */
function addressEnd(run: string): number {
  /** Closing brackets that none inside the address opened. */
  const extra = { ")": 0, "]": 0 };
  for (const sign of run) {
    const [closing, step] = BRACKETS[sign] ?? [];
    if (closing) extra[closing] += step!;
  }
  let end = run.length;
  for (; end > 0; end--) {
    const last = run[end - 1]!;
    if ((last === ")" || last === "]") && extra[last] > 0) extra[last]--;
    else if (!/[?!.,:;*_~'"}>”’»]/u.test(last)) break;
  }
  return end;
}

/**
 * Writes an address. A backslash inside would end up in its target, and what follows without a
 * space would too, so one with such neighbors goes between brackets.
 * @param run - All up to the next space
 * @param after - What Markdown follows at once, if any
 * @param tildes - What the tildes of the line can do
 * @returns {string} The address and the punctuation behind it
 */
function addressText(run: string, after: string, tildes: Tildes): string {
  if (after === "" && run.search(PATTERNS.get(tildes)!.address) === -1) return run;
  const end = addressEnd(run);
  const [address, rest] = [run.slice(0, end), run.slice(end)];
  const link =
    !address.startsWith("www") && !address.includes(">")
      ? `<${entitySafe(address)}>`
      : `[${escapeText(address, { ...ALONE, inLink: true, tildes })}](${linkTarget(address.replace(/^www/u, "http://www"))})`;
  return link + escapeText(rest, { ...ALONE, before: ")", after, tildes });
}

/**
 * Escapes text where Markdown would read syntax.
 * @param text - Visible text on one line
 * @param place - What stands around it
 * @returns {string} Markdown that shows the same characters
 */
export function escapeText(text: string, place: TextPlace = ALONE): string {
  const { before, after, tail, inLink, inMark, tildes } = place;
  const end = before.length + text.length;
  const whole = `${before}${text}${after}`;
  const pattern = PATTERNS.get(tildes)![inLink ? "link" : "text"];
  const safe = whole.replaceAll(pattern, (found: string, at: number) => {
    if (at < before.length || at >= end) return found;
    if (found === "&") return "&amp;";
    if (found.length === 1) return `\\${found}`;
    if (at + found.length < end) return addressText(found, "", tildes);
    return addressText(found.slice(0, end - at), after + tail, tildes) + found.slice(end - at);
  });
  const line = safe.slice(before.length, safe.length - after.length);
  return inMark && tildes === "more" ? line.replace(/^(\s*)~/u, "$1\\~") : line;
}

/**
 * Escapes what would turn a line of text into a heading, a list, a rule or part of a table.
 * @param line - One line, inline syntax already escaped
 * @returns {string} The same text as a paragraph
 */
export function guardStart(line: string): string {
  const text = line.trimStart();
  if (RULE.test(text) || DELIMITER_ROW.test(text)) return `\\${text}`;
  return text
    .replace(DEFINITION, "$1\\:")
    .replace(/^(#{1,6})(?=\s|$)/u, "\\$1")
    .replace(/^([-+*])(?=\s|$)/u, "\\$1")
    .replace(/^(\d{1,9})([.)])(?=\s|$)/u, "$1\\$2")
    .replace(/^(>|=+\s*$|\|)/u, "\\$1");
}

function longestFence(text: string): number {
  let longest = 0;
  for (const run of text.match(/`+/gu) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

/**
 * Writes text as code inside a line.
 * @param text - The code, on one line
 * @returns {string} The code between enough backticks, nothing for no code
 */
export function codeSpan(text: string): string {
  if (text === "") return "";
  const fence = "`".repeat(longestFence(text) + 1);
  const pad = /^`|`$|^\s[\s\S]*\s$/u.test(text) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * Writes lines of code between fences.
 * @param text - The code
 * @param language - Its name, when known
 * @returns {string} A code block
 */
export function codeBlock(text: string, language = ""): string {
  const fence = "`".repeat(Math.max(3, longestFence(text) + 1));
  return `${fence}${language.replaceAll(/[^\w+#.-]/gu, "")}\n${text.replace(/\n$/u, "")}\n${fence}`;
}

/**
 * Writes the target of a link or a picture.
 * @param href - Address or file name
 * @returns {string} The target, in angle brackets when it needs them
 */
export function linkTarget(href: string): string {
  const clean = entitySafe(visibleText(href).trim());
  return /[\s()<>\\]/u.test(clean)
    ? `<${clean.replaceAll(/[<>\\]/gu, (found) => encodeURIComponent(found))}>`
    : clean;
}

/**
 * Writes an address that is its own text, the short way.
 * @param href - Target of the link
 * @param text - What the link shows
 * @returns {string | undefined} Such as `<https://example.com>`, or nothing when the two differ
 */
export function autolink(href: string, text: string): string | undefined {
  const target = visibleText(href).trim();
  const shown = visibleText(text).trim();
  const isMail = target === `mailto:${shown}` && /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/u.test(shown);
  const isAddress = target === shown && /^[a-z][a-z\d+.-]{1,31}:[^\s<>]+$/iu.test(target);
  return isMail || isAddress ? `<${entitySafe(shown)}>` : undefined;
}
