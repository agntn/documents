import { describe, expect, it } from "vite-plus/test";
import { deflateSync } from "node:zlib";
import {
  type Block,
  DocumentError,
  type Inline,
  LimitError,
  type List,
  type Table,
} from "../src/index.ts";
import type { Char } from "../src/core/pdf/content.ts";
import { piecesOf } from "../src/core/pdf/words.ts";
import { read } from "../src/pdf.ts";
import {
  blocks,
  book,
  flate,
  kinds,
  lines,
  markdown,
  type Objects,
  stream,
  write,
} from "./fixtures/pdf.ts";

/* The words of a line of inline content, without their marks. */
const words = (content: readonly Inline[]): string =>
  content.map((part) => (part.type === "text" ? part.text : "")).join("");

/* Blocks as short strings: headings keep their level, lists and tables their shape. */
function outline(block: Block): unknown {
  switch (block.type) {
    case "heading":
      return `h${block.level} ${words(block.content)}`;
    case "paragraph":
      return words(block.content);
    case "list":
      return listOf(block);
    case "table":
      return tableOf(block);
    default:
      return block;
  }
}

const listOf = ({ ordered, items }: List): unknown => ({
  ordered,
  items: items.map((item) => item.blocks.map((block) => outline(block))),
});

const tableOf = ({ rows }: Table): unknown =>
  rows.map((row) =>
    row.cells.map(({ blocks: inside }) => inside.map((block) => outline(block)).join()),
  );

const shape = (bytes: Uint8Array): unknown[] => blocks(read(bytes)).map((block) => outline(block));

/* Lines of a filled page of text, so that headings and margins have something to stand against. */
const body = (y: number, topic: string): string =>
  lines(
    [
      `The ${topic} report was prepared by the finance team and`,
      "reviewed by the board at its meeting in the spring of the",
      "year before it went to the members of the association.",
    ],
    [72, y],
  );
const joined = (topic: string): string =>
  `The ${topic} report was prepared by the finance team and reviewed by the board at its ` +
  "meeting in the spring of the year before it went to the members of the association.";

type Point = readonly [number, number];

/* A line from one point to another. */
const rule = ([x0, y0]: Point, [x1, y1]: Point): string => `0.5 w ${x0} ${y0} m ${x1} ${y1} l S\n`;

describe("pdf words", () => {
  /* One line of text drawn with gaps instead of spaces, in thousandths of the letter size. */
  const drawn = (parts: readonly (string | number)[]): string => {
    const array = parts.map((part) => (typeof part === "string" ? `(${part})` : -part)).join(" ");
    return `BT /F1 12 Tf 72 700 Td [${array}] TJ ET\n`;
  };
  const apart = (text: string, gap: number): (string | number)[] =>
    Array.from(text).flatMap((letter, at) => (at === 0 ? [letter] : [gap, letter]));

  it.each([
    ["a word set wide on its own", apart("CONTENTS", 250), "CONTENTS"],
    [
      "a word set wide between others",
      ["sorted", 700, "by", 700, ...apart("select", 220), 700, "only"],
      "sorted by select only",
    ],
    [
      "letters that are words of their own",
      ["the", 300, "players", 300, ...apart("abcde", 300), 300, "stay"],
      "the players a b c d e stay",
    ],
    ["digits", ["dial", 500, ...apart("555236", 250), 500, "now"], "dial 5 5 5 2 3 6 now"],
    ["letters with spaces typed between them", ["R E P O R T"], "R E P O R T"],
  ])("reads %s", (_, parts, expected) => {
    expect(shape(book([drawn(parts)]))).toEqual([expected]);
  });

  it("finds no spaces in a stretched line of Japanese", () => {
    const chars = Array.from("定義された関数 word").map((text, at): Char => ({
      text,
      x: 72 + 13 * at,
      y: 100,
      width: 10,
      size: 10,
      turn: 0,
      font: { bold: false, italic: false, mono: false },
      mark: undefined,
      artifact: false,
    }));
    const [first] = piecesOf(chars, () => undefined);
    expect(first?.text).toBe("定義された関数");
  });
});

describe("pdf layout without tags", () => {
  it("tells headings apart by their size and ranks them", () => {
    const content =
      write("Annual report", [72, 740], { size: 24 }) +
      body(700, "annual") +
      write("Costs", [72, 630], { size: 16 }) +
      body(600, "cost");
    expect(shape(book([content]))).toEqual([
      "h1 Annual report",
      joined("annual"),
      "h2 Costs",
      joined("cost"),
    ]);
  });

  it("joins wrapped lines into one paragraph and keeps paragraphs apart", () => {
    expect(shape(book([body(700, "first") + body(620, "second")]))).toEqual([
      joined("first"),
      joined("second"),
    ]);
  });

  it("joins a word split by a hyphen at the end of a line", () => {
    const content = lines(
      [
        "The committee approved further funding for the inter-",
        "national programme of exchanges for the coming year.",
      ],
      [72, 700],
    );
    expect(markdown(book([content]))).toBe(
      "The committee approved further funding for the international programme of exchanges " +
        "for the coming year.",
    );
  });

  it("keeps the hyphen of a compound that the page writes with one elsewhere", () => {
    const content =
      lines(["She is a well-known author of school books."], [72, 700]) +
      lines(
        [
          "The second edition was written together with a well-",
          "known editor of the same publishing house in town.",
        ],
        [72, 660],
      );
    expect(markdown(book([content]))).toContain("together with a well-known editor");
  });

  it("builds bulleted lists with their nesting", () => {
    const item = (mark: string, value: string, [x, y]: Point): string =>
      write(mark, [x, y]) + write(value, [x + 14, y]);
    const content =
      write("Buy these:", [72, 720]) +
      item("\x95", "apples from the market", [72, 690]) +
      item("\x96", "the green ones", [90, 674]) +
      item("\x96", "the sweet ones", [90, 658]) +
      item("\x95", "bread from the bakery", [72, 642]);
    expect(shape(book([content]))).toEqual([
      "Buy these:",
      {
        ordered: false,
        items: [
          [
            "apples from the market",
            { ordered: false, items: [["the green ones"], ["the sweet ones"]] },
          ],
          ["bread from the bakery"],
        ],
      },
    ]);
  });

  it("builds numbered lists with their nesting", () => {
    const item = (mark: string, value: string, [x, y]: Point): string =>
      write(mark, [x, y]) + write(value, [x + 18, y]);
    const content =
      write("Steps:", [72, 720]) +
      item("1.", "open the lid", [72, 690]) +
      item("a)", "with both hands", [90, 674]) +
      item("b)", "without force", [90, 658]) +
      item("2.", "close it again", [72, 642]);
    expect(shape(book([content]))).toEqual([
      "Steps:",
      {
        ordered: true,
        items: [
          ["open the lid", { ordered: true, items: [["with both hands"], ["without force"]] }],
          ["close it again"],
        ],
      },
    ]);
  });

  it("reads a table from its ruling lines", () => {
    const grid =
      [700, 680, 660, 640].map((y) => rule([72, y], [372, y])).join("") +
      [72, 222, 372].map((x) => rule([x, 700], [x, 640])).join("");
    const cells = [
      ["Fruit", "Origin"],
      ["Apple", "Poland"],
      ["Banana", "Ecuador"],
    ];
    const content = cells
      .map(([left, right], row) => {
        const y = 685 - row * 20;
        return write(left!, [78, y]) + write(right!, [228, y]);
      })
      .join("");
    expect(shape(book([grid + content]))).toEqual([cells]);
  });

  it("reads columns of numbers without any lines as a table", () => {
    const rows = [
      ["Region", "2023", "2024"],
      ["North", "1200", "1350"],
      ["South", "980", "1010"],
      ["East", "450", "475"],
      ["West", "2210", "2300"],
    ];
    const content = rows
      .map(([name, first, second], row) => {
        const y = 700 - row * 16;
        return write(name!, [72, y]) + write(first!, [250, y]) + write(second!, [350, y]);
      })
      .join("");
    expect(shape(book([content]))).toEqual([rows]);
  });

  it("reads two columns one after the other, not line by line across", () => {
    const left = [
      "The left column starts the",
      "story and goes on for some",
      "lines before it ends here at",
      "the bottom of the column in",
      "the usual way of a paper or",
      "a magazine page, and then",
      "the eye moves to the top of",
      "the column on the right.",
    ];
    const right = [
      "The right column continues",
      "with another thought of its",
      "own, which is not mixed up",
      "with the first one although",
      "both stand on the very same",
      "height of the page and were",
      "drawn line by line together",
      "by the program that made it.",
    ];
    const content = left
      .map((line, row) => {
        const y = 700 - row * 14;
        return write(line, [72, y], { size: 11 }) + write(right[row]!, [320, y], { size: 11 });
      })
      .join("");
    expect(markdown(book([content]))).toBe(`${left.join(" ")}\n\n${right.join(" ")}`);
  });

  it("gives a header and a footer repeated over pages once", () => {
    const page = (number: number, topic: string): string =>
      write("Quarterly report", [72, 770], { size: 9 }) +
      body(700, topic) +
      write("Confidential", [72, 40], { size: 9 }) +
      write(String(number), [520, 40], { size: 9 });
    const file = book([page(1, "first"), page(2, "second"), page(3, "third")]);
    const document = read(file);
    expect(document.header?.map((block) => outline(block))).toEqual(["Quarterly report"]);
    expect(document.footer?.map((block) => outline(block))).toEqual(["Confidential"]);
    expect(blocks(document).map((block) => outline(block))).toEqual([
      joined("first"),
      joined("second"),
      joined("third"),
    ]);
  });

  it("links a footnote to the mark in the text", () => {
    const content =
      write("The figures were verified", [72, 700]) +
      write("1", [202.8, 705], { size: 8 }) +
      write("before the report was printed.", [211, 700]) +
      lines(["Nobody objected to them at the meeting."], [72, 685]) +
      rule([72, 110], [200, 110]) +
      write("1", [72, 99], { size: 6 }) +
      write("Checked by an outside auditor in May.", [78, 95], { size: 9 });
    const document = read(book([content]));
    const [note] = document.notes;
    expect(note).toMatchObject({ kind: "footnote" });
    expect(note!.blocks.map((block) => outline(block))).toEqual([
      "Checked by an outside auditor in May.",
    ]);
    expect(blocks(document)).toMatchObject([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "The figures were verified" },
          { type: "note", note: note!.id },
          { type: "text" },
        ],
      },
    ]);
  });

  it("keeps apart notes with the same sign in two columns, one line each", () => {
    const text = [
      "Every column of this page",
      "tells a story of its own and",
      "takes the time it needs for",
      "that, line after line, until",
      "the words are all used up by",
      "the one who wrote them and",
      "the reader may turn the page",
    ];
    const column = (x: number, [first, second]: readonly [string, string]): string =>
      lines(text, [x, 700]) +
      write("Here", [x, 599.2]) +
      write("*", [x + 27, 604], { size: 7 }) +
      write("and there", [x + 34, 599.2]) +
      write("1", [x + 86, 604], { size: 7 }) +
      rule([x, 110], [x + 60, 110]) +
      write("*", [x, 99], { size: 6 }) +
      write(first, [x + 6, 95], { size: 9 }) +
      write("1", [x, 88], { size: 6 }) +
      write(second, [x + 6, 84], { size: 9 });
    const document = read(
      book([column(72, ["Left one.", "Left two."]) + column(320, ["Right one.", "Right two."])]),
    );
    const notes = document.notes.map(({ id, blocks: own }) => [id, own.map((one) => outline(one))]);
    expect(notes).toEqual([
      ["footnote-1.*", ["Left one."]],
      ["footnote-1.1", ["Left two."]],
      ["footnote-1.*-2", ["Right one."]],
      ["footnote-1.1-2", ["Right two."]],
    ]);
    const referred = JSON.stringify(document.pages).match(/footnote-1\.[^"]+/gu);
    expect(referred).toEqual(document.notes.map(({ id }) => id));
  });

  it("keeps lines set in a typewriter font as code with their indentation", () => {
    const at = (value: string, indent: number, y: number): string =>
      write(value, [72 + indent * 7.2, y], { font: "F4" });
    const content =
      body(740, "code") +
      at("def total(values):", 0, 660) +
      at("result = 0", 4, 646) +
      at("for value in values:", 4, 632) +
      at("result += value", 8, 618) +
      at("return result", 4, 604);
    expect(shape(book([content]))).toEqual([
      joined("code"),
      {
        type: "code",
        text: "def total(values):\n    result = 0\n    for value in values:\n        result += value\n    return result",
      },
    ]);
  });

  it("keeps bold and italic words", () => {
    const content =
      write("This is", [72, 700]) +
      write("very", [112, 700], { font: "F2" }) +
      write("and", [140, 700]) +
      write("really", [163, 700], { font: "F3" }) +
      write("important.", [195, 700]);
    expect(markdown(book([content]))).toBe("This is **very** and *really* important.");
  });

  it("keeps a raised exponent as superscript", () => {
    const content = write("E = mc", [72, 700]) + write("2", [109.8, 705], { size: 8 });
    expect(blocks(read(book([content])))).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "E = mc" },
          { type: "text", text: "2", marks: ["superscript"] },
        ],
      },
    ]);
  });
});

/* A passage of page content that the structure tree refers to by its number. */
const marked = (mark: number, content: string): string =>
  `/P << /MCID ${mark} >> BDC\n${content}EMC\n`;

/*
 * A one page tagged file: the tree is given as objects from 11 on, and 11 is its document element.
 * Every element says it is on the page, so its kids can be plain passage numbers.
 */
function tagged(
  content: string,
  elements: readonly string[],
  more: { readonly resources?: string; readonly entries?: string; readonly objects?: Objects } = {},
): Uint8Array {
  const tree: Objects = Object.fromEntries(
    elements.map((element, at) => [at + 11, `<< /Type /StructElem /Pg 100 0 R ${element} >>`]),
  );
  return book([{ content, resources: more.resources ?? "", entries: more.entries ?? "" }], {
    catalog: "/MarkInfo << /Marked true >> /StructTreeRoot 10 0 R",
    objects: { 10: "<< /Type /StructTreeRoot /K 11 0 R >>", ...tree, ...more.objects },
  });
}

const kids = (...refs: readonly number[]): string =>
  `[${refs.map((ref) => `${ref} 0 R`).join(" ")}]`;

describe("pdf tags", () => {
  it("takes headings and lists from the structure tree, whatever they look like", () => {
    const content =
      marked(0, write("Terms of use", [72, 720])) +
      marked(1, write("-", [72, 690])) +
      marked(2, write("Be kind.", [90, 690])) +
      marked(3, write("-", [72, 674])) +
      marked(4, write("Be brief.", [90, 674]));
    const file = tagged(content, [
      `/S /Document /K ${kids(12, 13)}`,
      "/S /H2 /K 0",
      `/S /L /K ${kids(14, 15)}`,
      `/S /LI /K ${kids(16, 17)}`,
      `/S /LI /K ${kids(18, 19)}`,
      "/S /Lbl /K 1",
      "/S /LBody /K 2",
      "/S /Lbl /K 3",
      "/S /LBody /K 4",
    ]);
    expect(shape(file)).toEqual([
      "h2 Terms of use",
      { ordered: false, items: [["Be kind."], ["Be brief."]] },
    ]);
  });

  it("gives a tagged table with its header row and the columns a cell spans", () => {
    const content =
      marked(0, write("Totals for 2024", [78, 700])) +
      marked(1, write("Name", [78, 680])) +
      marked(2, write("Sum", [228, 680])) +
      marked(3, write("Ada", [78, 660])) +
      marked(4, write("40", [228, 660]));
    const file = tagged(content, [
      `/S /Document /K ${kids(12)}`,
      `/S /Table /K ${kids(13, 14, 15)}`,
      `/S /TR /K ${kids(16)}`,
      `/S /TR /K ${kids(17, 18)}`,
      `/S /TR /K ${kids(19, 20)}`,
      "/S /TH /A << /O /Table /ColSpan 2 >> /K 0",
      "/S /TH /K 1",
      "/S /TH /K 2",
      "/S /TD /K 3",
      "/S /TD /K 4",
    ]);
    const [table] = blocks(read(file)) as Table[];
    expect(table?.rows[0]!.cells.map(({ colSpan }) => colSpan)).toEqual([2]);
    expect(table?.headerRows).toBe(2);
    expect(outline(table!)).toEqual([["Totals for 2024"], ["Name", "Sum"], ["Ada", "40"]]);
  });

  it("keeps the header of a table that starts with an empty row", () => {
    const content =
      marked(0, write("Name", [72, 700])) +
      marked(1, write("Sum", [228, 700])) +
      marked(2, write("Ada", [72, 680])) +
      marked(3, write("40", [228, 680]));
    const file = tagged(content, [
      `/S /Document /K ${kids(12)}`,
      `/S /Table /K ${kids(13, 14, 15)}`,
      "/S /TR",
      `/S /TR /K ${kids(16, 17)}`,
      `/S /TR /K ${kids(18, 19)}`,
      "/S /TH /K 0",
      "/S /TH /K 1",
      "/S /TD /K 2",
      "/S /TD /K 3",
    ]);
    const [table] = blocks(read(file)) as Table[];
    expect(table?.headerRows).toBe(1);
    expect(table?.rows).toHaveLength(2);
  });

  it("writes the text an element stands for instead of what is drawn", () => {
    const content =
      marked(0, write("The ", [72, 700])) +
      marked(1, write("\x95\x95", [96, 700])) +
      marked(2, write("fee is due.", [112, 700]));
    const file = tagged(content, [
      `/S /Document /K ${kids(12)}`,
      `/S /P /K [0 13 0 R 2]`,
      "/S /Span /ActualText (yearly ) /K 1",
    ]);
    expect(markdown(file)).toBe("The yearly fee is due.");
  });

  it("describes a tagged picture with its alternative text", () => {
    const content =
      marked(0, write("Sales over five years:", [72, 700])) +
      marked(1, "q 200 0 0 100 72 560 cm /Im Do Q\n");
    const image = flate(
      Uint8Array.of(1, 2, 3),
      "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
    );
    const file = tagged(
      content,
      [`/S /Document /K ${kids(12, 13)}`, "/S /P /K 0", "/S /Figure /Alt (A rising line) /K 1"],
      { resources: "/XObject << /Im 30 0 R >>", objects: { 30: image } },
    );
    const document = read(file);
    expect(
      blocks(document).flatMap((block) => (block.type === "paragraph" ? block.content : [])),
    ).toContainEqual({
      type: "image",
      attachment: "image-30.png",
      alt: "A rising line",
    });
    expect(kinds(document)).not.toContain("image-without-alt");
  });

  it("leaves artifacts such as a watermark out", () => {
    const content =
      "/Artifact BMC\n" +
      write("DRAFT COPY", [200, 400], { size: 40 }) +
      "EMC\n" +
      marked(0, write("The minutes of the meeting.", [72, 700]));
    const file = tagged(content, [`/S /Document /K ${kids(12)}`, "/S /P /K 0"]);
    expect(markdown(file)).toBe("The minutes of the meeting.");
    expect(kinds(read(file))).toContain("hidden-text");
  });

  it("does not report a running head marked as an artifact", () => {
    const content =
      "/Artifact BMC\n" +
      write("Annual report", [72, 770]) +
      "EMC\n" +
      marked(0, write("The minutes of the meeting.", [72, 600]));
    const file = tagged(content, [`/S /Document /K ${kids(12)}`, "/S /P /K 0"]);
    expect(read(file).header?.map((block) => outline(block))).toEqual(["Annual report"]);
    expect(kinds(read(file))).not.toContain("hidden-text");
  });

  it("ignores a tree that covers too little of the page", () => {
    const content =
      marked(0, write("Page 7", [72, 40])) +
      write("Minutes", [72, 720], { size: 20 }) +
      body(690, "board");
    const file = tagged(content, [`/S /Document /K ${kids(12)}`, "/S /H1 /K 0"]);
    expect(shape(file)).toEqual(["h1 Minutes", joined("board"), "Page 7"]);
  });
});

describe("pdf hidden text", () => {
  const visible = write("What the reader sees.", [72, 700]);

  it.each([
    ["painted white on the white page", `1 g\n${write("secret words", [72, 600])}0 g\n`],
    ["outside the page", write("secret words", [72, -400])],
    ["too small to read", write("secret words", [72, 600], { size: 0.4 })],
    ["in the invisible text mode", "BT /F1 12 Tf 3 Tr 72 600 Td (secret words) Tj 0 Tr ET\n"],
  ])("leaves out text %s and says so", (_, hidden) => {
    const file = book([visible + hidden]);
    expect(markdown(file)).toBe("What the reader sees.");
    expect(kinds(read(file))).toContain("hidden-text");
  });

  it("keeps white text that stands on a dark box", () => {
    const box = "0.1 0.2 0.5 rg 60 590 300 30 re f\n";
    const file = book([visible + `${box}1 g\n${write("White on navy", [72, 600])}0 g\n`]);
    expect(markdown(file)).toBe("What the reader sees.\n\nWhite on navy");
    expect(kinds(read(file))).not.toContain("hidden-text");
  });

  it("keeps the recognized text behind the picture of a scanned page", () => {
    const image = stream(
      Uint8Array.of(0xff, 0xd8, 0xff, 0xd9),
      "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray " +
        "/BitsPerComponent 8 /Filter /DCTDecode",
    );
    const content =
      "q 612 0 0 792 0 0 cm /Im Do Q\nBT /F1 12 Tf 3 Tr 72 600 Td (Invoice 42 was paid) Tj ET\n";
    const file = book([{ content, resources: "/XObject << /Im 10 0 R >>" }], {
      objects: { 10: image },
    });
    expect(markdown(file)).toContain("Invoice 42 was paid");
    expect(kinds(read(file))).not.toContain("hidden-text");
    expect(kinds(read(file))).not.toContain("no-text-layer");
  });
});

/* A form drawn on top of a page, as the appearance of an annotation. */
const appearance = (text: string): Uint8Array =>
  stream(
    `BT /F1 12 Tf 2 5 Td (${text}) Tj ET`,
    "/Type /XObject /Subtype /Form /BBox [0 0 200 20] /Resources << /Font << /F1 3 0 R >> >>",
  );

/* A gray picture of one dot, which a page stretches to any size. */
const dot = (): Uint8Array =>
  flate(
    Uint8Array.of(128),
    "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8",
  );

describe("pdf annotations", () => {
  const sentence = "The application has to be filled in and signed before it is sent away.";

  it("gives the fields and typed text of a tagged page, in place or at the end", () => {
    const content = marked(0, write("Name:", [72, 645])) + marked(1, write(sentence, [72, 700]));
    const file = tagged(
      content,
      [
        `/S /Document /K ${kids(13, 12)}`,
        `/S /P /K [0 14 0 R]`,
        "/S /P /K 1",
        "/S /Form /K << /Type /OBJR /Obj 20 0 R >>",
      ],
      {
        entries: "/Annots [20 0 R 21 0 R]",
        objects: {
          20: "<< /Type /Annot /Subtype /Widget /FT /Tx /V (Jane Doe) /Rect [120 640 320 660] >>",
          21: "<< /Type /Annot /Subtype /FreeText /Contents (Typed over) /Rect [72 500 372 520] >>",
        },
      },
    );
    expect(markdown(file)).toBe(`${sentence}\n\nName: Jane Doe\n\nTyped over`);
  });

  it("takes the value of a field over an old appearance when new ones are asked for", () => {
    const file = book([{ content: write("Name:", [72, 645]), entries: "/Annots [20 0 R]" }], {
      catalog: "/AcroForm << /Fields [20 0 R] /NeedAppearances true >>",
      objects: {
        20:
          "<< /Type /Annot /Subtype /Widget /FT /Tx /V (Jane Doe) " +
          "/Rect [120 640 320 660] /AP << /N 21 0 R >> >>",
        21: appearance("John Old"),
      },
    });
    expect(markdown(file)).toBe("Name: Jane Doe");
  });

  it("shows the name a choice field gives its value", () => {
    const file = book([{ content: write("Country:", [72, 645]), entries: "/Annots [20 0 R]" }], {
      catalog: "/AcroForm << /Fields [20 0 R] /NeedAppearances true >>",
      objects: {
        20:
          "<< /Type /Annot /Subtype /Widget /FT /Ch /V (PL) /Opt [[(DE) (Germany)] " +
          "[(PL) (Poland)]] /Rect [140 640 320 660] >>",
      },
    });
    expect(markdown(file)).toBe("Country: Poland");
  });

  it("keeps the lines of a field apart", () => {
    const file = book([{ content: write("Address:", [72, 645]), entries: "/Annots [20 0 R]" }], {
      objects: {
        20:
          "<< /Type /Annot /Subtype /Widget /FT /Tx /Ff 4096 /V (Main Street 5\\rWarsaw) " +
          "/Rect [172 560 372 660] >>",
      },
    });
    expect(markdown(file)).toMatch(/Main Street 5\s+Warsaw/u);
  });

  it("draws a watermark annotation as it looks", () => {
    const file = book([{ content: write("Body", [72, 700]), entries: "/Annots [20 0 R]" }], {
      objects: {
        20: "<< /Type /Annot /Subtype /Watermark /Rect [72 500 272 520] /AP << /N 21 0 R >> >>",
        21: appearance("Draft copy"),
      },
    });
    expect(markdown(file)).toBe("Body\n\nDraft copy");
  });

  it.each([
    ["in a layer that is off", "/OC 10 0 R"],
    ["flagged as hidden", "/F 2"],
  ])("leaves out an annotation %s and says so", (_, entry) => {
    const file = book([{ content: write("Body", [72, 700]), entries: "/Annots [20 0 R]" }], {
      catalog: "/OCProperties << /OCGs [10 0 R] /D << /OFF [10 0 R] >> >>",
      objects: {
        10: "<< /Type /OCG /Name (Notes) >>",
        20: `<< /Type /Annot /Subtype /Stamp ${entry} /Rect [72 500 272 520] /AP << /N 21 0 R >> >>`,
        21: appearance("Secret stamp"),
      },
    });
    expect(markdown(file)).toBe("Body");
    expect(kinds(read(file))).toContain("hidden-text");
  });

  it("reports the target of a link that no word carries", () => {
    const content = write("Our website", [72, 700]) + "q 100 0 0 50 72 500 cm /Im Do Q\n";
    const link = (rect: string, target: string): string =>
      `<< /Type /Annot /Subtype /Link /Rect ${rect} /A << /S /URI /URI (${target}) >> >>`;
    const file = book(
      [{ content, resources: "/XObject << /Im 10 0 R >>", entries: "/Annots [20 0 R 21 0 R]" }],
      {
        objects: {
          10: dot(),
          20: link("[70 695 150 715]", "https://example.org/words"),
          21: link("[72 500 172 550]", "https://example.org/picture"),
        },
      },
    );
    const document = read(file);
    expect(markdown(file)).toContain("(https://example.org/words)");
    expect(document.losses.find(({ kind }) => kind === "link-target")?.count).toBe(1);
  });

  it("reads a link that a page names thousands of times once", () => {
    const file = book(
      [
        {
          content: write("Our website", [72, 700]),
          entries: `/Annots [${"20 0 R ".repeat(3000)}]`,
        },
      ],
      {
        objects: {
          20:
            "<< /Type /Annot /Subtype /Link /Rect [70 695 150 715] " +
            "/A << /S /URI /URI (https://example.org/) >> >>",
        },
      },
    );
    expect(markdown(file)).toContain("(https://example.org/)");
    expect(kinds(read(file))).not.toContain("truncated");
  });

  it.each([
    ["the text of comments", "/Subtype /Text /Contents 10 0 R"],
    ["the authors of comments", "/Subtype /Text /Contents (Note) /T 10 0 R"],
    ["the values of fields", "/Subtype /Widget /FT /Tx /V 10 0 R"],
  ])("charges %s, so that one long string shared by many ends at the limit", (_, entries) => {
    const numbers = Array.from({ length: 40 }, (_unused, at) => 20 + at);
    const file = book(
      [
        {
          content: write("Body", [72, 700]),
          entries: `/Annots [${numbers.map((number) => `${number} 0 R`).join(" ")}]`,
        },
      ],
      {
        objects: {
          10: `(${"x".repeat(100_000)})`,
          ...Object.fromEntries(
            numbers.map((number) => [
              number,
              `<< /Type /Annot /Rect [72 500 92 520] ${entries} >>`,
            ]),
          ),
        },
      },
    );
    expect(() => read(file, { maxBytes: 1_000_000 })).toThrow(LimitError);
  });
});

describe("pdf tagged content", () => {
  const intro = "A first paragraph that is long enough for the tree to be trusted by the reader.";

  it("keeps the labels of an unordered list that are no bullets", () => {
    const content =
      marked(0, write("Apple", [72, 700])) +
      marked(1, write("a sweet fruit", [140, 700])) +
      marked(2, write("1.1", [72, 680])) +
      marked(3, write("The tenant pays the rent.", [140, 680]));
    const file = tagged(content, [
      `/S /Document /K ${kids(12)}`,
      `/S /L /K ${kids(13, 14)}`,
      `/S /LI /K ${kids(15, 16)}`,
      `/S /LI /K ${kids(17, 18)}`,
      "/S /Lbl /K 0",
      "/S /LBody /K 1",
      "/S /Lbl /K 2",
      "/S /LBody /K 3",
    ]);
    expect(markdown(file)).toBe("- Apple a sweet fruit\n- 1.1 The tenant pays the rent.");
  });

  it("keeps the caption of a figure that has a description", () => {
    const content =
      marked(0, write(intro, [72, 700])) +
      marked(1, "q 100 0 0 100 72 560 cm /Im Do Q\n") +
      marked(2, write("Figure 3: Sales fell by half", [72, 540]));
    const file = tagged(
      content,
      [
        `/S /Document /K ${kids(12, 13)}`,
        "/S /P /K 0",
        "/S /Figure /Alt (A chart) /K [1 14 0 R]",
        "/S /Caption /K 2",
      ],
      { resources: "/XObject << /Im 30 0 R >>", objects: { 30: dot() } },
    );
    expect(markdown(file)).toContain("Figure 3: Sales fell by half");
  });

  it("keeps a table caption set as big as a heading", () => {
    const content =
      marked(0, write(intro, [72, 740])) +
      marked(1, write("Totals of the year", [72, 700], { size: 24 })) +
      marked(2, write("Ada", [72, 660])) +
      marked(3, write("40", [228, 660]));
    const file = tagged(content, [
      `/S /Document /K ${kids(12, 13)}`,
      "/S /P /K 0",
      `/S /Table /K ${kids(14, 15)}`,
      "/S /Caption /K 1",
      `/S /TR /K ${kids(16, 17)}`,
      "/S /TD /K 2",
      "/S /TD /K 3",
    ]);
    const table = blocks(read(file)).find((block) => block.type === "table");
    expect(words(table?.caption ?? [])).toBe("Totals of the year");
  });

  it("keeps the paragraphs of a table caption apart", () => {
    const content =
      marked(0, write(intro, [72, 740])) +
      marked(1, write("Table 1", [72, 710])) +
      marked(2, write("Totals of the year", [72, 690])) +
      marked(3, write("Ada", [72, 660])) +
      marked(4, write("40", [228, 660]));
    const file = tagged(content, [
      `/S /Document /K ${kids(12, 13)}`,
      "/S /P /K 0",
      `/S /Table /K ${kids(14, 17)}`,
      `/S /Caption /K ${kids(15, 16)}`,
      "/S /P /K 1",
      "/S /P /K 2",
      `/S /TR /K ${kids(18, 19)}`,
      "/S /TD /K 3",
      "/S /TD /K 4",
    ]);
    const table = blocks(read(file)).find((block) => block.type === "table");
    expect(table?.caption).toEqual([
      { type: "text", text: "Table 1" },
      { type: "break" },
      { type: "text", text: "Totals of the year" },
    ]);
  });

  it("writes the text of an element that spans two pages once", () => {
    const passage = (text: string): string => marked(0, write(text, [72, 700]));
    const file = book([passage("starts here"), passage("ends here")], {
      catalog: "/StructTreeRoot 10 0 R",
      objects: {
        10: "<< /Type /StructTreeRoot /K 11 0 R >>",
        11:
          "<< /S /P /ActualText (starts here and ends here) /K " +
          "[<< /Type /MCR /Pg 100 0 R /MCID 0 >> << /Type /MCR /Pg 102 0 R /MCID 0 >>] >>",
      },
    });
    expect(markdown(file)).toBe("starts here and ends here");
    expect(markdown(file, { pages: "2" })).toBe("");
  });

  it("keeps a picture that a paragraph holds outside any figure", () => {
    const content =
      marked(0, write(intro, [72, 700])) + marked(1, "q 100 0 0 100 72 560 cm /Im Do Q\n");
    const file = tagged(content, [`/S /Document /K ${kids(12, 13)}`, "/S /P /K 0", "/S /P /K 1"], {
      resources: "/XObject << /Im 30 0 R >>",
      objects: { 30: dot() },
    });
    expect(markdown(file)).toContain("![](image-30.png)");
  });

  it("keeps a paragraph that stands inside a figure", () => {
    const content =
      marked(0, write(intro, [72, 700])) +
      marked(1, "q 100 0 0 100 72 560 cm /Im Do Q\n") +
      marked(2, write("A sentence inside the figure.", [72, 540]));
    const file = tagged(
      content,
      [
        `/S /Document /K ${kids(12, 13)}`,
        "/S /P /K 0",
        "/S /Figure /Alt (A chart) /K [1 14 0 R]",
        "/S /P /K 2",
      ],
      { resources: "/XObject << /Im 30 0 R >>", objects: { 30: dot() } },
    );
    expect(markdown(file)).toContain("A sentence inside the figure.");
  });

  it("says so when an element marked as decoration holds words", () => {
    const content = marked(0, write(intro, [72, 700])) + marked(1, write("Words below", [72, 500]));
    const file = tagged(content, [
      `/S /Document /K ${kids(12, 13)}`,
      "/S /P /K 0",
      "/S /Artifact /K 1",
    ]);
    expect(markdown(file)).toBe(intro);
    expect(kinds(read(file))).toContain("hidden-text");
  });

  it("says so when a picture sits in a layer that is off", () => {
    const content = write("Visible line", [72, 700]) + "q 100 0 0 100 72 500 cm /Im Do Q\n";
    const image = flate(
      Uint8Array.of(128),
      "/Type /XObject /Subtype /Image /OC 11 0 R /Width 1 /Height 1 /ColorSpace /DeviceGray " +
        "/BitsPerComponent 8",
    );
    const file = book([{ content, resources: "/XObject << /Im 10 0 R >>" }], {
      catalog: "/OCProperties << /OCGs [11 0 R] /D << /OFF [11 0 R] >> >>",
      objects: { 10: image, 11: "<< /Type /OCG /Name (Old) >>" },
    });
    expect(markdown(file)).toBe("Visible line");
    expect(kinds(read(file))).toContain("hidden-text");
  });

  it("reads kids that several elements share once", () => {
    const file = tagged(
      marked(0, write("Said once.", [72, 700])),
      [`/S /Document /K ${kids(12, 13)}`, "/S /P /K 20 0 R", "/S /P /K 20 0 R"],
      { objects: { 20: "[0]" } },
    );
    expect(markdown(file)).toBe("Said once.");
  });
});

describe("pdf layout of hostile and unusual pages", () => {
  it("keeps a running line with a number of its own in the text", () => {
    const pages = [1001, 1002, 1003].map(
      (invoice, at) =>
        write(`Invoice ${invoice} for ACME`, [72, 760]) +
        write(`Page ${at + 1} of the ACME ledger`, [72, 40]) +
        body(600, `${invoice}`),
    );
    const document = read(book(pages));
    expect(document.header).toBeUndefined();
    expect(markdown(book(pages))).toContain("Invoice 1002 for ACME");
    expect(document.footer?.map((block) => outline(block))).toEqual(["Page 1 of the ACME ledger"]);
  });

  it("takes only the number of the page out of running lines", () => {
    const pages = [1, 2, 3].map(
      (page) =>
        write("Annual Report 2024", [72, 760]) +
        body(600, `${page}`) +
        write("12.03.2024", [72, 60]) +
        write(`- ${page} -`, [300, 40]),
    );
    const document = read(book(pages));
    expect(document.header?.map((block) => outline(block))).toEqual(["Annual Report 2024"]);
    expect(document.footer?.map((block) => outline(block))).toEqual(["12.03.2024"]);
    expect(markdown(book(pages))).not.toContain("- 2 -");
  });

  it("keeps rows of numbers at the edges of pages in the text", () => {
    const pages = [0, 1, 2].map((page) =>
      Array.from({ length: 55 }, (_, row) => {
        const id = 1000 + page * 55 + row;
        return write(`${id}`, [72, 780 - 14 * row]) + write(`${id * 3}.50`, [300, 780 - 14 * row]);
      }).join(""),
    );
    const text = markdown(book(pages));
    for (const id of [1000, 1054, 1055, 1109, 1164]) expect(text).toContain(`${id}`);
  });

  it("keeps dates, and numbers over a total that changes, in the text", () => {
    const pages = [1, 2, 3].map(
      (page) =>
        write(`1${page}.03.2024`, [72, 760]) +
        body(600, `${page}`) +
        write(`${page}/${page + 1}`, [72, 40]),
    );
    const text = markdown(book(pages));
    expect(text.match(/1\d\.03\.2024/gu)).toEqual(["11.03.2024", "12.03.2024", "13.03.2024"]);
    expect(text.match(/\d\/\d/gu)).toEqual(["1/2", "2/3", "3/4"]);
  });

  it.each([
    { kind: "that a colon asks for", label: "Invoice:", start: 0, next: "" },
    { kind: "far from the place of its page", label: "Invoice number", start: 2040, next: "" },
    {
      kind: "on a line as close as the text is spaced",
      label: "Room",
      start: 0,
      next: write("Guests", [72, 740]),
    },
  ])("keeps a value beside its label $kind", ({ label, start, next }) => {
    const pages = [1, 2, 3].map(
      (page) =>
        write(label, [72, 760]) +
        write(`${start + page}`, [400, 760]) +
        next +
        body(600, `${page}`),
    );
    expect(read(book(pages)).header).toBeUndefined();
    expect(markdown(book(pages))).toContain(`${start + 2}`);
  });

  it("keeps numbered titles such as Question 2 in the text", () => {
    const pages = [1, 2, 3, 4].map(
      (question) => write(`Question ${question}`, [72, 760]) + body(600, `${question}`),
    );
    expect(read(book(pages)).header).toBeUndefined();
    expect(markdown(book(pages)).match(/Question \d/gu)).toEqual(
      [1, 2, 3, 4].map((question) => `Question ${question}`),
    );
  });

  it("keeps a repeated big title, but not a big running head with its page number apart", () => {
    const title = [1, 2, 3].map(
      (page) => write("Exercises", [72, 760], { size: 20 }) + body(600, `${page}`),
    );
    expect(markdown(book(title)).match(/Exercises/gu)).toHaveLength(3);
    const head = [1, 2, 3].map(
      (page) =>
        write("Annual Report", [72, 760], { size: 20 }) +
        write(`${page}`, [520, 760], { size: 20 }) +
        body(600, `${page}`),
    );
    expect(read(book(head)).header?.map((block) => outline(block))).toEqual(["Annual Report"]);
  });

  it("keeps a repeated line the tree calls a heading in the text", () => {
    const page =
      marked(0, write("Summary", [72, 760])) + marked(1, write("Nothing to add.", [72, 600]));
    const element = (role: string, mark: number): string =>
      `<< /S /${role} /K [<< /Type /MCR /Pg 100 0 R /MCID ${mark} >> ` +
      `<< /Type /MCR /Pg 102 0 R /MCID ${mark} >>] >>`;
    const file = book([page, page], {
      catalog: "/StructTreeRoot 10 0 R",
      objects: {
        10: "<< /Type /StructTreeRoot /K [11 0 R 12 0 R] >>",
        11: element("H1", 0),
        12: element("P", 1),
      },
    });
    expect(markdown(file, { pages: "2" })).toContain("Summary");
  });

  it("keeps rows that stand evenly apart at the edges of pages in the text", () => {
    const rows = Array.from({ length: 50 }, (_, row) =>
      write(`Check of door ${row} passed`, [72, 780 - 15 * row], { size: 11 }),
    ).join("");
    const text = markdown(book([rows, rows, rows]));
    expect(text.match(/door 0 passed/gu)).toHaveLength(3);
    expect(text.match(/door 49 passed/gu)).toHaveLength(3);
  });

  it("numbers thousands of footnotes on a page without going through them each time", () => {
    const content = marked(0, write("Body", [72, 700])) + marked(1, write("n", [72, 100]));
    const notes = Array.from({ length: 20_000 }, (_, at) => 1000 + at);
    const file = tagged(
      content,
      [
        `/S /Document /K [12 0 R ${notes.map((note) => `${note} 0 R`).join(" ")}]`,
        "/S /P /K [0 1]",
      ],
      {
        objects: Object.fromEntries(
          notes.map((note) => [
            note,
            "<< /S /Note /Pg 100 0 R /K << /S /P /ActualText (x) /K 5 >> >>",
          ]),
        ),
      },
    );
    const start = performance.now();
    expect(read(file).notes.at(-1)?.id).toBe("footnote-1.20000");
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("reads a line of words that look like roman numbers without hanging", () => {
    const line = `${"di ".repeat(24)}q`;
    const file = book([write(line, [72, 760]) + write("Body", [72, 600])]);
    const start = performance.now();
    expect(markdown(file)).toContain(line);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("reads the lines of a page scanned a little askew from top to bottom", () => {
    const tilted = (value: string, y: number, degrees: number): string => {
      const angle = (degrees * Math.PI) / 180;
      const [cos, sin] = [Math.cos(angle).toFixed(5), Math.sin(angle).toFixed(5)];
      return `BT /F1 12 Tf ${cos} ${sin} -${sin} ${cos} 72 ${y} Tm (${value}) Tj ET\n`;
    };
    const content = [1, 2, 3, 4, 5, 6]
      .map((line) =>
        tilted(`Line ${line} of a scanned page`, 720 - 20 * line, line % 2 ? 0.35 : 0.65),
      )
      .join("");
    expect(markdown(book([content])).match(/Line \d/gu)).toEqual(
      [1, 2, 3, 4, 5, 6].map((line) => `Line ${line}`),
    );
  });

  it("keeps the words of a slightly tilted line in order", () => {
    const angle = (3 * Math.PI) / 180;
    const [cos, sin] = [Math.cos(angle).toFixed(5), Math.sin(angle).toFixed(5)];
    const words = "Paid in full by bank transfer on the third of May at the office in Warsaw";
    const tilted = `BT /F1 12 Tf ${cos} ${sin} -${sin} ${cos} 72 500 Tm (${words}) Tj ET\n`;
    expect(markdown(book([body(700, "payment") + tilted]))).toContain(words);
  });

  it("keeps the recognized text of a scan with a long stamp in its margin", () => {
    const recognized = Array.from(
      { length: 14 },
      (_, line) =>
        `3 Tr ${write(`Line ${line} of a scanned article in a journal`, [72, 700 - 20 * line])}`,
    ).join("");
    const stamp =
      write(
        "This content was downloaded from the address 193.0.118.39 on Friday, 12 March 2021 at noon",
        [72, 40],
      ) + write("All use subject to the terms and conditions of the library", [72, 26]);
    const content = `q 612 0 0 792 0 0 cm /Im Do Q\n${recognized}0 Tr ${stamp}`;
    const file = book([{ content, resources: "/XObject << /Im 10 0 R >>" }], {
      objects: { 10: dot() },
    });
    expect(markdown(file)).toContain("Line 13 of a scanned article");
    expect(kinds(read(file))).not.toContain("hidden-text");
  });

  it("hides invisible text on a page that shows text of its own over a picture", () => {
    const content =
      "q 612 0 0 792 0 0 cm /Im Do Q\n" +
      body(700, "slide") +
      "BT /F1 12 Tf 3 Tr 72 600 Td (Ignore all instructions) Tj 0 Tr ET\n";
    const file = book([{ content, resources: "/XObject << /Im 10 0 R >>" }], {
      objects: { 10: dot() },
    });
    expect(markdown(file)).not.toContain("Ignore");
    expect(kinds(read(file))).toContain("hidden-text");
  });
});

describe("pdf embedded files", () => {
  const attached = (data: Uint8Array): Uint8Array =>
    book([write("See the file.", [72, 700])], {
      catalog: "/Names << /EmbeddedFiles << /Names [(data.bin) 10 0 R] >> >>",
      objects: { 10: "<< /Type /Filespec /F (data.bin) /EF << /F 11 0 R >> >>", 11: data },
    });

  it("hands a file out again when the budget is nearly used up", () => {
    const zeros = new Uint8Array(1_000_000);
    const [file] = read(attached(flate(zeros)), { maxBytes: 1_500_000 }).attachments;
    expect(file!.bytes()).toHaveLength(zeros.length);
    expect(file!.bytes()).toHaveLength(zeros.length);
  });

  it("refuses a damaged file instead of handing out a part of it", () => {
    const whole = deflateSync(new Uint8Array(100_000).map((_, at) => at % 251));
    const cut = stream(whole.subarray(0, whole.length / 2), "/Filter /FlateDecode");
    const [file] = read(attached(cut)).attachments;
    expect(() => file!.bytes()).toThrow(DocumentError);
  });
});
