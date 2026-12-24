import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { LimitError, toText } from "../src/index.ts";
import { read } from "../src/pdf.ts";
import {
  ascii85,
  book,
  type BookSpec,
  flate,
  kinds,
  latin1,
  type Objects,
  objectsOf,
  pageNumber,
  pdf,
  stream,
  write,
} from "./fixtures/pdf.ts";

const said = (bytes: Uint8Array): string => toText(read(bytes)).text.trim();

/* Bytes as the string a content stream is written in here. */
const chars = (data: Uint8Array): string => String.fromCodePoint(...data);

/* One page whose font /T is object 10. */
const typeset = (font: string, content: string, objects: Objects = {}): Uint8Array =>
  book([{ content, fonts: "/T 10 0 R" }], { objects: { 10: font, ...objects } });

const shown = (codes: string, x = 72): string => write(codes, [x, 700], { font: "T" });

const composite = (encoding: string, ordering: string, widths = ""): string =>
  `<< /Type /Font /Subtype /Type0 /BaseFont /Embedded /Encoding ${encoding} ` +
  "/DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Embedded " +
  `/CIDSystemInfo << /Registry (Adobe) /Ordering (${ordering}) /Supplement 0 >> ${widths} >>] >>`;

const simple = (entries: string): string =>
  `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica ${entries} >>`;

/* A map that gives every two byte code the same 256 letters, from a few hundred bytes. */
const hugeMap = (): Uint8Array =>
  flate(`begincmap 1 beginbfrange <0000> <FFFF> <${"0041".repeat(256)}> endbfrange endcmap`);

describe("pdf east asian encodings", () => {
  /* Each map with the glyph number it gives the space or the first Latin sign. */
  const maps = [
    ["GBK-EUC-H", "GB1", 814],
    ["90ms-RKSJ-H", "Japan1", 231],
    ["UniJIS-UCS2-H", "Japan1", 1],
    ["KSC-EUC-H", "Korea1", 8094],
    ["ETen-B5-H", "CNS1", 13648],
  ] as const;

  it.each(maps)("keeps half width words apart in %s", (name, ordering, first) => {
    const widths = `/DW 1000 /W [${first} ${first + 95} 500]`;
    const encode = (word: string): string =>
      name.startsWith("Uni") ? word.replaceAll(/./g, "\0$&") : word;
    const content = shown(encode("abcd")) + shown(encode("efgh"), 99);
    expect(said(typeset(composite(`/${name}`, ordering, widths), content))).toBe("abcd efgh");
  });

  it("reports CNS-EUC as unreadable instead of reading it as Big5", () => {
    const file = typeset(composite("/CNS-EUC-H", "CNS1"), shown("A\xC4\xA1\xA4\xA4"));
    expect(said(file)).toBe("A\uFFFD\uFFFD");
    expect(read(file).losses).toContainEqual(
      expect.objectContaining({ kind: "unmapped-text", count: 2 }),
    );
  });
});

describe("pdf inline images", () => {
  const image = (filter: string, data: Uint8Array, gap = ""): string =>
    `BI /W 2 /H 2 /CS /G /BPC 8 /F /${filter} ID ${chars(data)}${gap}EI\n`;
  const pixels = Uint8Array.of(0, 80, 160, 240);
  const around = (middle: string): Uint8Array =>
    book([write("Before", [72, 700]) + middle + write("After the picture", [72, 500])]);

  it.each([
    ["Flate", "Fl", deflateSync(pixels)],
    ["ASCII85", "A85", ascii85(pixels)],
  ])("goes on after %s data that runs into its EI", (_, filter, data) => {
    expect(said(around(image(filter, data)))).toBe("Before\n\nAfter the picture");
  });

  it("keeps the text between an image that runs into its EI and the next one", () => {
    const data = ascii85(pixels);
    const file = around(
      image("A85", data) + write("Between", [72, 600]) + image("A85", data, "\n"),
    );
    expect(said(file)).toBe("Before\n\nBetween\n\nAfter the picture");
  });

  it("says the page is damaged when an image never ends", () => {
    const file = book([write("Before", [72, 700]) + "BI /W 2 /H 2 /F /Fl ID xxxxxxxx"]);
    expect(kinds(read(file))).toContain("damaged");
  });
});

describe("pdf layers", () => {
  /* Layer 11 shows, layer 12 is off. */
  const layered: BookSpec = {
    catalog: "/OCProperties << /OCGs [11 0 R 12 0 R] /D << /OFF [12 0 R] >> >>",
    objects: { 11: "<< /Type /OCG /Name (on) >>", 12: "<< /Type /OCG /Name (off) >>" },
  };
  const form = (content: string, entries = ""): Uint8Array =>
    stream(
      content,
      "/Type /XObject /Subtype /Form /BBox [0 0 612 792] " +
        `/Resources << /Font << /F1 3 0 R >> /Properties << /Off 12 0 R >> >> ${entries}`,
    );
  const page = (content: string, drawn: Uint8Array, membership = "<< >>"): Uint8Array =>
    book(
      [
        {
          content: write("Visible", [72, 700]) + content,
          resources: "/XObject << /X 10 0 R >> /Properties << /Off 12 0 R /M 13 0 R >>",
        },
      ],
      { ...layered, objects: { ...layered.objects, 10: drawn, 13: membership } },
    );

  it.each([
    ["a form of a layer that is off", "/X Do", "/OC 12 0 R"],
    ["a form drawn inside such a layer", "/OC /Off BDC /X Do EMC", ""],
  ])("counts the text of %s as hidden", (_, content, entries) => {
    const file = page(content, form(write("Secret", [72, 600]), entries));
    expect(said(file)).toBe("Visible");
    expect(kinds(read(file))).toContain("hidden-text");
  });

  it.each([
    ["AllOn with one layer off", "/OCGs [11 0 R 12 0 R] /P /AllOn", false],
    ["AnyOff with its layer on", "/OCGs [11 0 R] /P /AnyOff", false],
    ["AnyOff with its layer off", "/OCGs [12 0 R] /P /AnyOff", true],
    ["AllOff with its layer off", "/OCGs [12 0 R] /P /AllOff", true],
    ["an expression that negates a shown layer", "/VE [/Not 11 0 R]", false],
    ["an expression that wants both layers", "/VE [/And 11 0 R 12 0 R]", false],
  ])("shows a membership of %s as viewers do", (_, membership, visible) => {
    const content = `/OC /M BDC ${write("Layered", [72, 600])}EMC`;
    const file = page(content, form(""), `<< /Type /OCMD ${membership} >>`);
    expect(said(file)).toBe(visible ? "Visible\n\nLayered" : "Visible");
  });

  it("doesn't let a form close a passage of the page", () => {
    const content = `/OC /Off BDC /X Do ${write("Secret", [72, 600])}EMC`;
    expect(said(page(content, form("EMC")))).toBe("Visible");
  });

  it("closes what a form leaves open when the form ends", () => {
    const content = `/X Do ${write("After the form", [72, 600])}`;
    expect(said(page(content, form("/OC /Off BDC")))).toBe("Visible\n\nAfter the form");
  });
});

describe("pdf colors and page units", () => {
  /* Text filled with a color of the space /C, which is what `space` says. */
  const colored = (space: string, color: string): Uint8Array =>
    book([
      {
        content: `${write("Plain", [72, 700])}/C cs ${color} scn ${write("Colored", [72, 600])}`,
        resources: `/ColorSpace << /C ${space} >>`,
      },
    ]);

  it("keeps text in three inks at full strength", () => {
    const space = "[/DeviceN [/Spot1 /Spot2 /Spot3] /DeviceRGB 10 0 R]";
    expect(said(colored(space, "1 1 1"))).toBe("Plain\n\nColored");
  });

  it.each([
    ["a gray profile", "[/ICCBased << /N 1 >>]", "1"],
    ["Lab", "[/Lab << /WhitePoint [0.9505 1 1.089] >>]", "100 0 0"],
  ])("leaves out text that is white in %s", (_, space, color) => {
    const profile = stream("", "/N 1");
    const source = space.includes("ICCBased") ? "[/ICCBased 10 0 R]" : space;
    const file = book(
      [
        {
          content: `${write("Plain", [72, 700])}/C cs ${color} scn ${write("Colored", [72, 600])}`,
          resources: `/ColorSpace << /C ${source} >>`,
        },
      ],
      { objects: { 10: profile } },
    );
    expect(said(file)).toBe("Plain");
    expect(kinds(read(file))).toContain("hidden-text");
  });

  it("measures a page in the units its UserUnit sets", () => {
    const content = write("Twelve points in inches", [1, 9.5], { size: 12 / 72 });
    const file = book([{ content, entries: "/MediaBox [0 0 8.5 11] /UserUnit 72" }]);
    expect(said(file)).toBe("Twelve points in inches");
  });
});

const u32 = (value: number): number[] => [24, 16, 8, 0].map((shift) => (value >>> shift) & 255);

/* A font of a few bytes whose one map claims every character there is. */
const boundless = (): Uint8Array =>
  Uint8Array.from(
    [
      [...u32(0x10000), 0, 1, 0, 0, 0, 0, 0, 0],
      [...latin1("cmap"), ...u32(0), ...u32(28), ...u32(40)],
      [0, 0, 0, 1, 0, 1, 0, 0, ...u32(12)],
      [0, 12, 0, 0, ...u32(28), ...u32(0), ...u32(1), ...u32(0), ...u32(0xffffffff), ...u32(1)],
    ].flat(),
  );

describe("pdf fonts built to exhaust a reader", () => {
  it("reads a bitmap font with hundreds of thousands of widths", () => {
    const font =
      "<< /Type /Font /Subtype /Type3 /FontMatrix [0.001 0 0 0.001 0 0] /FirstChar 65 " +
      `/Widths [${"500 ".repeat(300_000)}] /Encoding << /Differences [65 /a65] >> >>`;
    expect(said(typeset(font, shown("A")))).toBe("A");
  });

  it("reads one glyph name of a compact font whose strings all overlap", () => {
    const [count, size] = [60_000, 1 << 20];
    const data = new Uint8Array(size).fill(120);
    data.set(latin1("uni0105"));
    /* Every other string runs from the end of the name to the end of the data. */
    const offsets = Array.from({ length: count + 1 }, (_, at) => {
      if (at === 0) return 1;
      return at % 2 === 1 ? 8 : size;
    });
    const top = (charset: number): number[] =>
      [charset, charset + 3, charset - 2].flatMap((at, index) => [29, ...u32(at), 15 + index]);
    const head = [1, 0, 4, 1, 0, 1, 1, 1, 2, 65];
    const index = [0, 1, 1, 1, 19];
    const strings = [count >> 8, count & 255, 4, ...offsets.flatMap((offset) => u32(offset))];
    const after = head.length + index.length + top(0).length + strings.length + size;
    /* Character strings, then the charset with string 391 and an encoding of code 65. */
    const tail = [0, 2, 0, 1, 135, 0, 1, 65];
    const program = new Uint8Array(after + tail.length);
    program.set([...head, ...index, ...top(after + 2), ...strings]);
    program.set(data, after - size);
    program.set(tail, after);
    const file = typeset(simple("/FontDescriptor 11 0 R"), shown("A"), {
      11: "<< /Type /FontDescriptor /FontName /Compact /FontFile3 12 0 R >>",
      12: flate(program, "/Subtype /Type1C"),
    });
    expect(said(file)).toBe("ą");
  });

  /* A page may collect about a million objects before it pays, so these take a few seconds. */
  it.each([
    ["path pieces", "0 0 m ".repeat(1_400_000)],
    ["strings in one array", `BT /F1 12 Tf 72 700 Td [${"(a)".repeat(800_000)}] TJ ET`],
  ])(
    "charges a page with over a million %s to maxBytes",
    (_, content) => {
      const file = pdf({ ...objectsOf([""]), [pageNumber(1) + 1]: flate(content) });
      /* Room for the stream twice over and a little more, not for what it makes. */
      expect(() => read(file, { maxBytes: 2 * content.length + 1_000_000 })).toThrow(LimitError);
    },
    60_000,
  );

  it("charges the text of a map to Unicode to maxBytes", () => {
    const file = typeset(simple("/ToUnicode 11 0 R"), shown("A"), { 11: hugeMap() });
    expect(() => read(file, { maxBytes: 4_000_000 })).toThrow(LimitError);
  });

  it("reads a font program once for all fonts that share it, and charges each other one", () => {
    const fonts = Array.from({ length: 4 }, (_, at) => at);
    const content = fonts.map((at) => write("A", [72, 700 - at * 14], { font: `U${at}` }));
    const page = {
      content: content.join(""),
      fonts: fonts.map((at) => `/U${at} ${20 + at} 0 R`).join(" "),
    };
    const using = (programOf: (at: number) => number): Uint8Array =>
      book([page], {
        objects: Object.fromEntries(
          fonts.flatMap((at): [number, Objects[number]][] => [
            [20 + at, simple(`/FontDescriptor ${30 + at} 0 R`)],
            [30 + at, `<< /Type /FontDescriptor /FontFile2 ${40 + programOf(at)} 0 R >>`],
            [40 + at, flate(boundless())],
          ]),
        ),
      });
    const options = { maxBytes: 64_000_000 };
    expect(
      read(
        using(() => 0),
        options,
      ).pages,
    ).toHaveLength(1);
    expect(() =>
      read(
        using((at) => at),
        options,
      ),
    ).toThrow(LimitError);
  });

  it("parses a map that many fonts share only once", () => {
    const fonts = Array.from({ length: 30 }, (_, at) => at);
    const content = fonts.map((at) => write("A", [72, 700 - at * 14], { font: `U${at}` }));
    const file = book(
      [
        {
          content: content.join(""),
          fonts: fonts.map((at) => `/U${at} ${20 + at} 0 R`).join(" "),
        },
      ],
      {
        objects: {
          10: hugeMap(),
          ...Object.fromEntries(fonts.map((at) => [20 + at, simple("/ToUnicode 10 0 R")])),
        },
      },
    );
    expect(read(file, { maxBytes: 100_000_000 }).pages).toHaveLength(1);
  });

  it("reads a map that builds on itself", () => {
    const map = stream(
      "begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange " +
        "1 begincidrange <0041> <0041> 1 endcidrange endcmap",
      "/Type /CMap /UseCMap 11 0 R",
    );
    const font = composite("11 0 R", "Identity").replace(">>] >>", ">>] /ToUnicode 12 0 R >>");
    const unicode = stream("begincmap 1 beginbfchar <0041> <0041> endbfchar endcmap");
    expect(said(typeset(font, shown("\0A"), { 11: map, 12: unicode }))).toBe("A");
  });

  it("stops reading widths when one array is listed again and again", () => {
    const widths = `/W [${"0 11 0 R ".repeat(100_000)}]`;
    const file = typeset(composite("/Identity-H", "Identity", widths), shown("\0A"), {
      11: `[${"500 ".repeat(100_000)}]`,
    });
    expect(kinds(read(file))).toContain("unmapped-text");
  });
});
