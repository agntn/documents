/** Words that only name a page number, in running headers and footers of every format. */

/** What stands in front of the number, as in `page 3` or `slide 3`. */
const NAMES = [
  "page pages pg slide slides",
  "strona strony stron slajd",
  "seite seiten folie blatt",
  "página páginas pagina pagine diapositiva",
  "feuille diapositive",
  "bladzijde dia",
  "strana stránka stran snímek",
  "sida sidan side sivu oldal sayfa",
  "страница страницы слайд сторінка сторінок",
].flatMap((words) => words.split(" "));

/** Short names, which mean other things without their full stop, as in `s. 3`. */
const SHORT_NAMES = "p pp s str pág pag blz стр".split(" ");

/** What stands between the number and the total, as in `3 of 10`. */
const JOINTS = "of z ze von de di sur van av af из із".split(" ");

const PAGE_NAMES: ReadonlySet<string> = new Set([...NAMES, ...SHORT_NAMES]);
const PAGE_WORDS: ReadonlySet<string> = new Set([...PAGE_NAMES, ...JOINTS]);

/** Pattern of a page name at the start of a word, for a regular expression without case. */
export const PAGE_NAME = String.raw`(?<!\p{L})(?:(?:${NAMES.join("|")})(?!\p{L})|(?:${SHORT_NAMES.join("|")})\.)`;

/** Pattern of what stands in front of the total. */
export const PAGE_JOINT = String.raw`(?:(?<!\p{L})(?:${JOINTS.join("|")})(?!\p{L})|\/)`;

/** A total, typed behind a page number that is a field. */
const TOTAL = new RegExp(String.raw`${PAGE_JOINT}\s*\d+`, "giu");

/**
 * Tells whether a word names a page number.
 * @param word - In lower case, without its full stop
 * @returns {boolean} True for `page` and `str`, not for `of`
 */
export function isPageName(word: string): boolean {
  return PAGE_NAMES.has(word);
}

/**
 * Tells whether a text has no other words than those that stand around a page number.
 * @param text - What stands around the number
 * @returns {boolean} True for `Page of`, `/ 12` and no words at all, false for a date
 */
export function isPageWords(text: string): boolean {
  const rest = text.toLowerCase().replaceAll(TOTAL, "");
  if (/\p{N}/u.test(rest)) return false;
  return (rest.match(/\p{L}+/gu) ?? []).every((word) => PAGE_WORDS.has(word));
}
