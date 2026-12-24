/** Text of symbol fonts, and private-use characters that must not reach the document. */

const PRIVATE = /[\uE000-\uF8FF]/gu;

/**
 * Writes U+FFFD for every private-use character, which only its font could show.
 * @param text - Characters
 * @param lose - Called for each one replaced
 * @returns {string} Text without private-use characters
 */
export function withoutPrivate(text: string, lose: () => void): string {
  return text.replaceAll(PRIVATE, () => {
    lose();
    return "\uFFFD";
  });
}

/**
 * Turns text set in a symbol font into the characters it looks like.
 * @param text - Bytes of the font, plain or in the private range from U+F000
 * @param table - 256 characters by byte
 * @param lose - Called for each character the font has nothing for
 * @returns {string} Unicode text
 */
export function fromSymbols(text: string, table: readonly string[], lose: () => void): string {
  let result = "";
  for (const character of text) {
    const code = character.codePointAt(0)!;
    const byte = code >= 0xf000 && code <= 0xf0ff ? code - 0xf000 : code;
    if (byte <= 0x20 || byte > 0xff) result += character;
    else if (table[byte] !== undefined && table[byte] !== "\0") result += table[byte];
    else {
      lose();
      result += "\uFFFD";
    }
  }
  return withoutPrivate(result, lose);
}
