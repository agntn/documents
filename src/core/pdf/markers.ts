/** Recognizes bullets and numbers in front of list items. */
import type { Piece } from "./words.ts";

/** What stands in front of an item. */
export interface Marker {
  /** Items with another kind of marker belong to another list. */
  readonly kind: "bullet" | "dash" | "decimal" | "letter" | "roman";
  /** Counted from 1, for numbers and letters. */
  readonly number?: number;
  /** The marker as printed when it isn't a plain number, such as `(a)`. */
  readonly label?: string;
  /** Left edge of the marker, which tells how deep the item is. */
  readonly x: number;
  /** Left edge of the text behind it. */
  readonly text: number;
}

/** A line cut behind its marker. */
export interface MarkedLine {
  readonly marker: Marker;
  readonly rest: readonly Piece[];
}

const BULLET =
  /^[\u2022\u25E6\u25AA\u25AB\u2023\u25CF\u25CB\u25A0\u25A1\u27A2\u27A4\u2713\u2714\u2756\u2043\u25C6\u25C7\u25B6\u25B8\u2605\u261E]/u;
/** Signs that also stand in running text and formulas, so that one alone proves nothing. */
const DASH = /^[\u2013\u2014\-*\u00B7\u2219\u204E\u2217\u22C6]$/u;
const NUMBER =
  /^(?<open>\(?)(?<body>\d{1,3}|[a-zA-Z]|[ivxlcdm]{2,7}|[IVXLCDM]{2,7})(?<close>[.)])$/u;

const ROMAN: Readonly<Record<string, number>> = {
  i: 1,
  v: 5,
  x: 10,
  l: 50,
  c: 100,
  d: 500,
  m: 1000,
};

/**
 * Reads a roman number.
 * @param text - Lower case
 * @returns {number} Its value
 */
export function romanValue(text: string): number {
  const values = Array.from(text, (letter) => ROMAN[letter] ?? 0);
  return values.reduce(
    (sum, value, at) => sum + (value < (values[at + 1] ?? 0) ? -value : value),
    0,
  );
}

/**
 * Cuts the marker off a line.
 * @param pieces - The line from left to right
 * @returns {MarkedLine | undefined} Nothing for a line without one, or with nothing behind it
 */
export function markedLine(pieces: readonly Piece[]): MarkedLine | undefined {
  const [first] = pieces;
  if (!first) return undefined;
  if (BULLET.test(first.text)) return bulleted(pieces, first);
  const next = pieces.findIndex((piece, at) => at > 0 && piece.spaced);
  if (next === -1) return undefined;
  const head = pieces
    .slice(0, next)
    .map((piece) => piece.text)
    .join("");
  const rest = pieces.slice(next);
  const place = { x: first.x0, text: rest[0]!.x0 };
  if (DASH.test(head)) return { marker: { kind: "dash", ...place }, rest };
  /** Word sets the second level with the letter o of a typewriter font. */
  if (head === "o" && first.mono && !rest[0]!.mono)
    return { marker: { kind: "bullet", ...place }, rest };
  const number = numbered(head);
  return number && { marker: { ...number, ...place }, rest };
}

/**
 * Reads a number or a letter closed by a stop or a bracket.
 * @param head - The first word of a line
 * @returns {Omit<Marker, "x" | "text"> | undefined} Nothing for any other word
 */
function numbered(head: string): Omit<Marker, "x" | "text"> | undefined {
  const { open, body, close } = NUMBER.exec(head)?.groups ?? {};
  if (body === undefined) return undefined;
  if (!/\d/u.test(body)) return { ...lettered(body), label: head };
  const label = open === "" && close === "." ? {} : { label: head };
  return { kind: "decimal", number: Number(body), ...label };
}

function bulleted(pieces: readonly Piece[], first: Piece): MarkedLine | undefined {
  const [bullet] = Array.from(first.text);
  const behind = first.text.slice(bullet!.length);
  const rest =
    behind === ""
      ? pieces.slice(1)
      : [{ ...first, text: behind, spaced: true }, ...pieces.slice(1)];
  if (rest.length === 0) return undefined;
  const text = behind === "" ? rest[0]!.x0 : first.x0 + first.size;
  return { marker: { kind: "bullet", x: first.x0, text }, rest };
}

/**
 * Reads a letter or a roman number. A single i, v or x counts as roman, any other as a letter.
 * @param body - The letters
 * @returns {Pick<Marker, "kind"> & { number: number }} The kind and the value
 */
function lettered(body: string): Pick<Marker, "kind"> & { readonly number: number } {
  const lower = body.toLowerCase();
  if (body.length > 1 || /^[ivx]$/u.test(lower))
    return { kind: "roman", number: romanValue(lower) };
  return { kind: "letter", number: lower.codePointAt(0)! - 96 };
}

/**
 * Tells whether one marker follows another in the same list.
 * @param before - The marker above
 * @param marker - The marker at hand
 * @returns {boolean} True for the next number, or for the same bullet
 */
export function follows(before: Marker | undefined, marker: Marker): boolean {
  if (before === undefined || Math.abs(before.x - marker.x) > 12) return false;
  if (marker.number === undefined) return before.kind === marker.kind;
  return countBehind(before, marker) === (before.number ?? 0) + 1;
}

/**
 * Gives the number a marker counts as behind another one. The letters i, v and x read as roman,
 * though they may follow h, u and w.
 * @param before - The marker above
 * @param marker - The marker at hand
 * @returns {number | undefined} Nothing when the two can't be one list
 */
function countBehind(before: Marker, marker: Marker): number | undefined {
  const single = marker.label?.replaceAll(/[().]/gu, "").length === 1;
  if (before.kind === "letter" && marker.kind === "roman" && single) return letterOf(marker);
  return before.kind === marker.kind ? marker.number : undefined;
}

function letterOf({ label = "" }: Marker): number {
  return (label.replaceAll(/[().]/gu, "").toLowerCase().codePointAt(0) ?? 96) - 96;
}
