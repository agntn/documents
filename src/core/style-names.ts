/** Names word processors give their styles, in lower case, and what they mean in every format. */

/** Paragraphs quoted from somewhere else. */
export const QUOTE_STYLES: ReadonlySet<string> = new Set([
  "block quotation",
  "block quote",
  "block text",
  "intense quote",
  "quotation",
  "quotations",
  "quote",
]);

/** Paragraphs that keep their spaces. */
export const CODE_STYLES: ReadonlySet<string> = new Set([
  "code",
  "code block",
  "html preformatted",
  "preformatted",
  "preformatted text",
  "source code",
]);

/** Words set as code inside a paragraph. */
export const CODE_CHARACTERS: ReadonlySet<string> = new Set([
  "code",
  "html code",
  "html typewriter",
  "source text",
  "teletype",
  "verbatim char",
]);
