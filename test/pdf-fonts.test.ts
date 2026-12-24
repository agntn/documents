import { describe, expect, it } from "vite-plus/test";
import { read } from "../src/pdf.ts";
import { book, flate, markdown, stream, write } from "./fixtures/pdf.ts";

/* One page whose font /T1 is object 10, with whatever else that font refers to. */
const typeset = (
  font: string,
  content: string,
  objects: Readonly<Record<number, string | Uint8Array>> = {},
): Uint8Array => book([{ content, fonts: "/T1 10 0 R" }], { objects: { 10: font, ...objects } });

const shown = (codes: string, at: readonly [number, number] = [72, 700]): string =>
  write(codes, at, { font: "T1" });

/* A simple font that names some of its codes itself, from code 1 on. */
const renamed = (names: string, base = "/BaseEncoding /WinAnsiEncoding"): string =>
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica " +
  `/Encoding << ${base} /Differences [1 ${names}] >> >>`;

/* A map from codes to Unicode, as fonts embed it. */
const toUnicode = (ranges: string, chars = ""): Uint8Array =>
  flate(
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n" +
      "1 begincodespacerange <0000> <FFFF> endcodespacerange\n" +
      `1 beginbfrange ${ranges} endbfrange\n` +
      (chars === "" ? "" : `2 beginbfchar ${chars} endbfchar\n`) +
      "endcmap end end",
  );

/* Two byte codes, the way a composite font takes them. */
const wide = (...codes: readonly number[]): string =>
  String.fromCodePoint(...codes.flatMap((code) => [code >> 8, code & 255]));

const composite = (encoding: string, system: string, more = ""): string =>
  `<< /Type /Font /Subtype /Type0 /BaseFont /Embedded /Encoding ${encoding} ${more} ` +
  "/DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Embedded " +
  `/CIDSystemInfo << /Registry (Adobe) /Ordering (${system}) /Supplement 0 >> /DW 500 >>] >>`;

describe("pdf fonts", () => {
  it("reads Polish letters a font adds to the Windows encoding", () => {
    const font = renamed("/aogonek /cacute /eogonek /lslash /nacute /sacute /zdotaccent /zacute");
    const sentence = "Za\x07ó\x04\x02 g\x03\x06l\x01 ja\x08\x05";
    expect(markdown(typeset(font, shown(sentence)))).toBe("Zażółć gęślą jaźń");
  });

  it("prefers the map to Unicode of a font, ranges and ligatures included", () => {
    const map = toUnicode(
      "<0041> <0043> <0061> <0044> <0046> [<0064> <0065> <0066>]",
      "<0001> <00660069> <0002> <006600660069>",
    );
    const font = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 11 0 R >>";
    const file = typeset(font, shown("ABC DEF \x01n o\x02ce"), { 11: map });
    expect(markdown(file)).toBe("abc def fin office");
  });

  it("reads a composite font with two byte codes through its map", () => {
    const map = toUnicode("<0010> <0012> <0391>", "<0003> <0020> <0004> <D835DC65>");
    const font = composite("/Identity-H", "Identity", "/ToUnicode 11 0 R");
    const file = typeset(font, shown(wide(0x10, 0x11, 0x12, 3, 4)), { 11: map });
    expect(markdown(file)).toBe("\u0391\u0392\u0393 \u{1D465}");
  });

  it("reads Japanese in a predefined encoding without any map in the file", () => {
    const sjis = "\x93\xFA\x96\x7B\x8C\xEA";
    const file = typeset(composite("/90ms-RKSJ-H", "Japan1"), shown(sjis));
    expect(markdown(file)).toBe("日本語");
  });

  it("understands glyph names with a code point, a ligature or a variant suffix", () => {
    const font = renamed("/uni0105 /f_i /a.sc /u1F600", "");
    expect(markdown(typeset(font, shown("\x01 \x02 \x03 \x04")))).toBe("ą fi a \u{1F600}");
  });

  it("counts the characters that have no value", () => {
    const font = renamed("/g17 /G3", "");
    const file = typeset(font, write("Key:", [72, 720]) + shown("\x01\x02\x01"));
    const { losses } = read(file);
    expect(losses).toContainEqual(
      expect.objectContaining({ kind: "unmapped-text", count: 3, pages: [1] }),
    );
    expect(markdown(file)).toContain("\uFFFD\uFFFD\uFFFD");
  });

  it("puts an accent drawn over a letter onto it", () => {
    const after = write("Caf", [72, 700]) + write("e", [88, 700]) + write("\xB4", [89, 700]);
    const before = write("Zo", [72, 660]) + write("\xA8", [86.5, 660]) + write("e", [86, 660]);
    expect(markdown(book([after + before]))).toBe("Café\n\nZoë");
  });

  it("reads a stroke drawn before an equals sign as not equal", () => {
    const font =
      "<< /Type /Font /Subtype /Type1 /BaseFont /CMSY10 /Encoding << /Differences [1 /negationslash] >> >>";
    const content =
      write("a", [72, 700]) +
      shown("\x01", [86, 700]) +
      write("=", [86, 700]) +
      write("b", [99, 700]);
    expect(markdown(typeset(font, content))).toBe("a \u2260 b");
  });

  it("reads thin lines between letters as underscores", () => {
    const underscore = "0.4 w 94.8 699 m 98.8 699 l S\n";
    const content = write("max", [72, 700]) + underscore + write("len", [99, 700]);
    expect(markdown(book([content]))).toBe("max_len");
  });

  it("still reads a font whose map to Unicode is broken", () => {
    const font =
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 11 0 R >>";
    const file = typeset(font, shown("Readable"), { 11: stream("begincmap beginbfrange <41>") });
    expect(markdown(file)).toBe("Readable");
  });
});
