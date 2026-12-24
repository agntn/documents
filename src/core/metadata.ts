/** Cleans up what files say about themselves, the same way for every format. */

/**
 * Splits keywords the way people type them.
 * @param text - The whole field
 * @returns {string[]} One per keyword
 */
export function splitKeywords(text: string): string[] {
  const parts = text.split(/[,;]/u).map((part) => part.trim());
  return [...new Set(parts.filter((part) => part !== ""))];
}

/**
 * Splits several authors in one field. A comma may be part of a name, a semicolon isn't.
 * @param text - The whole field
 * @returns {string[]} One per author
 */
export function splitAuthors(text: string): string[] {
  return text
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * Takes a date only when it reads as ISO 8601, which is how packages store them.
 * @param text - The field, if there is one
 * @returns {string | undefined} The same text
 */
export function isoDate(text: string | undefined): string | undefined {
  const date = text?.trim() ?? "";
  return /^\d{4}(?:-\d{2}(?:-\d{2}(?:T\d{2}:\d{2}[\d:.]*(?:Z|[+-]\d{2}:?\d{2})?)?)?)?$/u.test(date)
    ? date
    : undefined;
}

/** The same fields without the ones that are `undefined`. */
export type Defined<T> = { readonly [K in keyof T]?: Exclude<T[K], undefined> };

/**
 * Drops fields that are `undefined`, so an absent field is really absent.
 * @param fields - Any record
 * @returns {Defined<T>} Only what has a value
 */
export function definedOnly<T extends Readonly<Record<string, unknown>>>(fields: T): Defined<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Defined<T>;
}
