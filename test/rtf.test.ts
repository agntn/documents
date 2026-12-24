import { describe, expect, it } from "vite-plus/test";
import { LimitError, MalformedError } from "../src/core/errors.ts";
import { plainText } from "../src/core/inline.ts";
import type { Block, Document } from "../src/core/model.ts";
import { inspect, read } from "../src/rtf.ts";

/* One byte per character, so tests can put raw code page bytes in. */
const bytes = (text: string): Uint8Array =>
  Uint8Array.from(text, (character) => character.codePointAt(0)! & 0xff);

/* A file with a Western code page around the body. */
const rtf = (body: string): Uint8Array => bytes(`{\\rtf1\\ansi\\deff0 ${body}}`);

const blocksOf = (document: Document): readonly Block[] =>
  document.pages.flatMap((page) => page.blocks);

/* The text of every block of a list of blocks, lists and tables included. */
const textsOf = (blocks: readonly Block[]): string[] =>
  blocks.flatMap((block) => {
    if (block.type === "paragraph" || block.type === "heading") return [plainText(block.content)];
    if (block.type === "quote") return textsOf(block.blocks);
    if (block.type === "list") return block.items.flatMap((item) => textsOf(item.blocks));
    if (block.type === "code") return [block.text];
    if (block.type !== "table") return [];
    return block.rows.flatMap((row) => row.cells.flatMap((cell) => textsOf(cell.blocks)));
  });

const lossesOf = (document: Document): string[] => document.losses.map((loss) => loss.kind);

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

const cell = (text: string, spans: object = {}) => ({ blocks: [paragraph(text)], ...spans });

describe("rtf text", () => {
  it("decodes each font in its own code page", () => {
    const document = read(
      bytes(
        "{\\rtf1\\ansi\\ansicpg1250\\deff0{\\fonttbl{\\f0 Arial;}{\\f1\\fcharset204 Arial;}" +
          "{\\f2\\fcharset0 Arial;}}\\pard Za\\'bf\\'f3\\'b3\\'e6\\par\\f1 \\'cf\\'f0\\'e8\\par" +
          "\\f2 \\'e9t\\'e9\\par}",
      ),
    );
    expect(textsOf(blocksOf(document))).toEqual(["Zażółć", "При", "été"]);
  });

  it("joins a double-byte character written as an escape and a plain byte", () => {
    const document = read(
      rtf("{\\fonttbl{\\f0\\fcharset128 MS Mincho;}}\\pard\\f0 \\'93\\'fa\\'83A\\par"),
    );
    expect(textsOf(blocksOf(document))).toEqual(["日ア"]);
  });

  it("skips the fallback of \\u by the \\uc of the group", () => {
    const document = read(
      rtf("\\pard{\\uc2\\u26085\\'93\\'fa\\u26412\\'96\\'7b}\\u233?x \\uc0\\u8212 y\\par"),
    );
    expect(textsOf(blocksOf(document))).toEqual(["日本éx —y"]);
  });

  it("puts together surrogate pairs and negative code points", () => {
    const document = read(rtf("\\pard \\u-10179?\\u-8704? \\u-3?\\par"));
    expect(textsOf(blocksOf(document))).toEqual(["😀 \uFFFD"]);
  });

  it("maps symbol fonts and reports glyphs without Unicode", () => {
    const document = read(
      rtf(
        "{\\fonttbl{\\f0 Arial;}{\\f1\\fcharset2 Symbol;}{\\f2\\fcharset2 Webdings;}}" +
          "\\pard\\f1 abg\\u-3913?\\f2 q\\par",
      ),
    );
    expect(textsOf(blocksOf(document))).toEqual(["αβγ•\uFFFD"]);
    expect(lossesOf(document)).toEqual(["unmapped-text"]);
  });

  it("reads \\mac and \\pc bytes", () => {
    const mac = read(bytes("{\\rtf1\\mac \\pard \\'8a\\par}"));
    const pc = read(bytes("{\\rtf1\\pc \\pard \\'84\\par}"));
    expect([...textsOf(blocksOf(mac)), ...textsOf(blocksOf(pc))]).toEqual(["ä", "ä"]);
  });

  it("keeps direct marks and drops what the paragraph style gives", () => {
    const document = read(
      rtf(
        "{\\stylesheet{\\s1\\b heading 1;}{\\*\\cs5\\v Hidden Char;}}" +
          "\\pard\\s1\\b Title {\\i part}\\par\\pard\\plain {\\ul u}{\\ulnone  n }{\\sub 2}" +
          "{\\cs5  secret}{\\deleted  gone}{\\revised  new}\\par",
      ),
    );
    expect(blocksOf(document)).toEqual([
      {
        type: "heading",
        level: 1,
        content: [
          { type: "text", text: "Title " },
          { type: "text", text: "part", marks: ["italic"] },
        ],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "u", marks: ["underline"] },
          { type: "text", text: " n " },
          { type: "text", text: "2", marks: ["subscript"] },
          { type: "text", text: " new" },
        ],
      },
    ]);
    expect(lossesOf(document)).toEqual(["hidden-text", "deleted-text"]);
  });

  it("turns styles into headings, quotes and code", () => {
    const document = read(
      rtf(
        "{\\stylesheet{\\s1 Title;}{\\s2 Block Quotation;}{\\s3 Preformatted Text;}}" +
          "\\pard\\s1 T\\par\\pard\\outlinelevel7 Deep\\par\\pard\\s2 q1\\par q2\\par" +
          "\\pard\\s3   x = 1\\par\\par y\\par",
      ),
    );
    expect(blocksOf(document)).toEqual([
      { type: "heading", level: 1, content: [{ type: "text", text: "T" }] },
      { type: "heading", level: 6, content: [{ type: "text", text: "Deep" }] },
      { type: "quote", blocks: [paragraph("q1"), paragraph("q2")] },
      { type: "code", text: "  x = 1\n\ny" },
    ]);
    expect(document.outline.map((entry) => entry.title)).toEqual(["T", "Deep"]);
  });
});

/* Two lists of the list table: `\ls1` numbered, `\ls2` restarting it at 7. */
const LISTS =
  "{\\*\\listtable{\\list{\\listlevel\\levelnfc0\\levelstartat1{\\leveltext\\'02\\'00.;}}" +
  "{\\listlevel\\levelnfc4\\levelstartat1{\\leveltext\\'03(\\'01);}}\\listid9}}" +
  "{\\*\\listoverridetable{\\listoverride\\listid9\\ls1}" +
  "{\\listoverride\\listid9{\\lfolevel\\listoverridestartat\\levelstartat7}\\ls2}}";

/* Each run of a paragraph as its text and marks. */
const runsOf = (block: Block | undefined): [string, ...string[]][] =>
  block?.type === "paragraph"
    ? block.content.flatMap((part) =>
        part.type === "text" ? [[part.text, ...(part.marks ?? [])] as [string, ...string[]]] : [],
      )
    : [];

describe("rtf raised and lowered text", () => {
  it("reads the \\up and \\dn that writers shrink as superscript and subscript", () => {
    const document = read(
      rtf(
        "\\pard 10{{\\*\\updnprop10000}\\up8\\fs19 6} H{{\\*\\updnprop8000}\\dn2 2}O " +
          "x\\up6\\fs14 n\\up0\\fs24  y\\par",
      ),
    );
    expect(runsOf(blocksOf(document)[0])).toEqual([
      ["10"],
      ["6", "superscript"],
      [" H"],
      ["2", "subscript"],
      ["O x"],
      ["n", "superscript"],
      [" y"],
    ]);
  });

  it("leaves a small shift at full size as kerning and ends a large one at \\nosupersub", () => {
    const document = read(rtf("\\pard a{\\up2 b}{\\dn4 c}\\up8 d\\nosupersub  e\\par"));
    expect(runsOf(blocksOf(document)[0])).toEqual([["abc"], ["d", "superscript"], [" e"]]);
  });
});

describe("rtf lists", () => {
  it("numbers from the list table when there is no \\listtext", () => {
    const document = read(
      rtf(`${LISTS}\\pard\\ls1 a\\par\\ls1\\ilvl1 b\\par\\ls1\\ilvl0 c\\par\\ls2 d\\par`),
    );
    expect(blocksOf(document)).toEqual([
      {
        type: "list",
        ordered: true,
        items: [
          {
            blocks: [
              paragraph("a"),
              { type: "list", ordered: true, items: [{ blocks: [paragraph("b")], label: "(a)" }] },
            ],
          },
          { blocks: [paragraph("c")] },
        ],
      },
      { type: "list", ordered: true, start: 7, items: [{ blocks: [paragraph("d")] }] },
    ]);
  });

  it("takes the visible marker from \\listtext and never as text", () => {
    const document = read(
      rtf(
        "\\pard\\ls1{\\listtext 1.2.\\tab}one\\par\\pard\\ls2{\\listtext \\bullet\\tab}dot\\par" +
          "\\pard\\outlinelevel0\\ls1{\\listtext 3.\\tab}Head\\par",
      ),
    );
    expect(blocksOf(document)).toEqual([
      {
        type: "list",
        ordered: true,
        start: 2,
        items: [{ blocks: [paragraph("one")], label: "1.2." }],
      },
      { type: "list", ordered: false, items: [{ blocks: [paragraph("dot")] }] },
      { type: "heading", level: 1, content: [{ type: "text", text: "3. Head" }] },
    ]);
  });

  it("reads \\pn lists as WordPad writes them", () => {
    const document = read(
      rtf(
        "{\\fonttbl{\\f0 Arial;}{\\f1\\fcharset2 Symbol;}}" +
          "\\pard{\\pntext\\f1\\'b7\\tab}{\\*\\pn\\pnlvlblt\\pnf1{\\pntxtb\\'b7}}a\\par" +
          "{\\pntext\\f1\\'b7\\tab}b\\par\\pard{\\*\\pn\\pnlvlbody\\pnstart3\\pnlcltr{\\pntxta)}}c\\par d\\par",
      ),
    );
    expect(blocksOf(document)).toMatchObject([
      { type: "list", ordered: false, items: [{}, {}] },
      { type: "list", ordered: true, start: 3, items: [{ label: "c)" }, { label: "d)" }] },
    ]);
  });
});

describe("rtf tables", () => {
  it("merges cells and works spans out from the edges", () => {
    const row = (def: string, content: string) => `\\trowd${def}\\pard\\intbl ${content}\\row`;
    const document = read(
      rtf(
        row("\\trhdr\\clmgf\\cellx1000\\clmrg\\cellx2000\\cellx3000", "A\\cell\\cell B\\cell") +
          row("\\clvmgf\\cellx1000\\cellx3000", "C\\cell D\\cell") +
          row("\\clvmrg\\cellx1000\\cellx2000\\cellx3000", "\\cell E\\cell F\\cell"),
      ),
    );
    expect(blocksOf(document)).toEqual([
      {
        type: "table",
        headerRows: 1,
        rows: [
          { cells: [cell("A", { colSpan: 2 }), cell("B")] },
          { cells: [cell("C", { rowSpan: 2 }), cell("D", { colSpan: 2 })] },
          { cells: [cell("E"), cell("F")] },
        ],
      },
    ]);
  });

  it("nests a table by \\itap and closes it before the outer cell goes on", () => {
    const document = read(
      rtf(
        "\\trowd\\cellx2000\\pard\\intbl out\\par\\pard\\intbl\\itap2 in\\nestcell" +
          "{\\*\\nesttableprops\\trowd\\cellx1000\\nestrow}{\\nonesttables\\par}" +
          "\\pard\\intbl after\\cell\\row\\pard end\\par",
      ),
    );
    expect(blocksOf(document)).toEqual([
      {
        type: "table",
        rows: [
          {
            cells: [
              {
                blocks: [
                  paragraph("out"),
                  { type: "table", rows: [{ cells: [cell("in")] }] },
                  paragraph("after"),
                ],
              },
            ],
          },
        ],
      },
      paragraph("end"),
    ]);
  });
});

describe("rtf pages, margins and notes", () => {
  it("splits pages at hard breaks, \\pagebb and new sections", () => {
    const body =
      "\\pard one\\page\\par\\pard two\\par\\sect\\sectd\\sbknone three\\par" +
      "\\sect\\sectd four\\par\\pard\\pagebb five\\par";
    expect(read(rtf(body)).pages.map((page) => textsOf(page.blocks))).toEqual([
      ["one"],
      ["two", "three"],
      ["four"],
      ["five"],
    ]);
    const picked = read(rtf(body), { pages: "3" });
    expect([picked.metadata.pages, textsOf(blocksOf(picked))]).toEqual([4, ["four"]]);
  });

  it("keeps each header once and drops one that only numbers the page", () => {
    const section = (page: number) =>
      "{\\header\\pard Head\\par}{\\footer\\pard - {\\field{\\*\\fldinst PAGE }" +
      `{\\fldrslt ${page}}} -\\par}{\\footerr\\pard Page {\\field{\\*\\fldinst PAGE}` +
      `{\\fldrslt ${page}}}\\par}`;
    const document = read(rtf(`${section(1)}a\\par\\sect ${section(2)}b\\par`));
    expect(document.header).toEqual([paragraph("Head")]);
    expect(document.footer).toEqual([paragraph("Page 1")]);
  });

  it("hangs footnotes, endnotes and comments where they stand", () => {
    const document = read(
      rtf(
        "\\pard a{\\super\\chftn}{\\*\\footnote\\chftn\\pard\\plain Foot.}" +
          " b{\\footnote\\ftnalt\\pard End.}" +
          " c{\\*\\atnid AL}{\\*\\atnauthor Alan}\\chatn{\\*\\annotation{\\*\\atndate 1203973022}" +
          "\\pard Why?}\\par",
      ),
    );
    expect(blocksOf(document)).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a" },
          { type: "note", note: "footnote-1" },
          { type: "text", text: " b" },
          { type: "note", note: "endnote-2" },
          { type: "text", text: " c" },
          { type: "note", note: "comment-3" },
        ],
      },
    ]);
    expect(document.notes).toEqual([
      { id: "footnote-1", kind: "footnote", blocks: [paragraph("Foot.")] },
      { id: "endnote-2", kind: "endnote", blocks: [paragraph("End.")] },
      {
        id: "comment-3",
        kind: "comment",
        author: "Alan",
        date: "2024-03-05T14:30:00",
        blocks: [paragraph("Why?")],
      },
    ]);
  });
});

describe("rtf fields and objects", () => {
  it("links hyperlinks, keeps anchors as text and leaves a table of contents out", () => {
    const document = read(
      rtf(
        '\\pard{\\field{\\*\\fldinst {HYPERLINK "http://a.example/x" \\\\l "s"}}{\\fldrslt {\\ul site}}}' +
          ' and {\\field{\\*\\fldinst HYPERLINK \\\\l "here"}{\\fldrslt there}}\\par' +
          '{\\field{\\*\\fldinst TOC \\\\o "1-3"}{\\fldrslt \\pard Intro 1\\par Rest 2\\par}}\\par',
      ),
    );
    expect(blocksOf(document)).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "link", href: "http://a.example/x#s", content: [{ type: "text", text: "site" }] },
          { type: "text", text: " and there" },
        ],
      },
    ]);
    expect(lossesOf(document)).toEqual(["internal-link", "contents"]);
  });

  it("shows symbols, check boxes and drop-downs that have no result", () => {
    const document = read(
      rtf(
        '\\pard{\\field{\\*\\fldinst SYMBOL 183 \\\\f "Symbol"}{\\fldrslt}} ' +
          "{\\field{\\*\\fldinst FORMCHECKBOX {\\*\\formfield{\\fftype1\\ffres25\\ffdefres1}}}" +
          "{\\fldrslt}} {\\field{\\*\\fldinst FORMDROPDOWN {\\*\\formfield{\\fftype2\\ffres1" +
          "{\\*\\ffl Red}{\\*\\ffl Green}}}}{\\fldrslt}}\\par",
      ),
    );
    expect(textsOf(blocksOf(document))).toEqual(["• ☒ Green"]);
  });

  it("gives picture bytes lazily from hex and \\bin, with the shape's description", () => {
    const document = read(
      rtf(
        "\\pard{\\*\\shppict{\\pict{\\*\\picprop{\\sp{\\sn wzDescription}{\\sv A dot}}}\\pngblip\n" +
          "89504e47\n0d0a}}{\\nonshppict{\\pict\\wmetafile8 00}}" +
          "{\\pict\\jpegblip\\bin4 \xFF\xD8}{}\\par",
      ),
    );
    expect(document.attachments.map(({ name, mediaType }) => [name, mediaType])).toEqual([
      ["image1.png", "image/png"],
      ["image2.jpg", "image/jpeg"],
    ]);
    expect([...document.attachments[0]!.bytes()]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    expect([...document.attachments[1]!.bytes()]).toEqual([0xff, 0xd8, 0x7d, 0x7b]);
    expect(blocksOf(document)).toMatchObject([
      {
        content: [
          { type: "image", attachment: "image1.png", alt: "A dot" },
          { type: "image", attachment: "image2.jpg" },
        ],
      },
    ]);
    expect(lossesOf(document)).toEqual(["image-without-alt"]);
  });

  it("stores a picture used twice once", () => {
    const picture = "{\\pict\\pngblip 8950}";
    const document = read(rtf(`\\pard ${picture}\\par${picture}\\par`));
    expect(document.attachments).toHaveLength(1);
  });

  it("puts a text box after its paragraph and reports drawings, objects and equations", () => {
    const document = read(
      rtf(
        "\\pard Anchor{\\shp{\\*\\shpinst{\\sp{\\sn shapeType}{\\sv 202}}{\\shptxt\\pard Boxed\\par}}" +
          "{\\shprslt Old}} text\\par{\\shp{\\*\\shpinst{\\sp{\\sn shapeType}{\\sv 20}}}}" +
          "{\\object\\objemb{\\*\\objclass Excel.Sheet.12}{\\*\\objdata 0105}{\\result \\pard Preview\\par}}" +
          "\\pard{\\mmath{\\*\\moMath{\\mf{\\mfPr{\\mctrlPr\\i}}{\\mnum{\\mr a}}{\\mden{\\mr 2}}}}}\\par",
      ),
    );
    expect(blocksOf(document)).toEqual([
      paragraph("Anchor text"),
      paragraph("Boxed"),
      paragraph("Preview"),
      { type: "paragraph", content: [{ type: "math", text: "a/2", notation: "text" }] },
    ]);
    expect(lossesOf(document)).toEqual(["drawing", "object", "equation"]);
  });
});

describe("rtf from other writers", () => {
  it("reads the text of WordArt and LibreOffice shapes from their property", () => {
    const document = read(
      rtf("\\pard A{\\shp{\\*\\shpinst{\\sp{\\sn gtextUNICODE}{\\sv In the shape}}}}\\par"),
    );
    expect(textsOf(blocksOf(document))).toEqual(["A", "In the shape"]);
    expect(lossesOf(document)).toEqual([]);
  });

  it("reads TextEdit line separators and pictures kept next to the file", () => {
    const document = read(
      rtf("\\pard one\\uc0\\u8232 two\\par{{\\NeXTGraphic a.png \\width9 }\\'ac}\\par"),
    );
    expect(blocksOf(document)).toEqual([
      {
        type: "paragraph",
        content: [{ type: "text", text: "one" }, { type: "break" }, { type: "text", text: "two" }],
      },
      { type: "paragraph", content: [{ type: "image", href: "a.png" }] },
    ]);
    expect(lossesOf(document)).toEqual(["image-without-alt"]);
  });
});

describe("rtf input that multiplies", () => {
  /* The timed cases take seconds with quadratic code and far less than the timeout without. */
  const cells = Array.from({ length: 1024 }, (_, at) => `\\cellx${at * 100}`).join("");

  it("keeps tens of thousands of distinct headers without comparing each with each", () => {
    const headers = Array.from({ length: 40_000 }, (_, at) => `{\\header h${at}}`).join("");
    expect(read(rtf(`${headers}x`)).header).toHaveLength(40_000);
  });

  it("reads a row definition once for all the rows that reuse it", () => {
    const document = read(rtf(`\\trowd${cells}\\pard\\intbl ${"a\\cell\\row ".repeat(40_000)}`));
    expect(blocksOf(document)).toMatchObject([{ type: "table" }]);
  });

  it("reads a style name once, however many paragraphs have the style", () => {
    const name = "x".repeat(1_000_000);
    const document = read(
      rtf(`{\\stylesheet{\\s1 ${name};}}\\pard\\s1 ${"a\\par ".repeat(20_000)}`),
    );
    expect(blocksOf(document)).toHaveLength(20_000);
  });

  it("cuts long list affixes and level texts, which every item repeats", () => {
    const long = "x".repeat(10_000);
    const table =
      `{\\*\\listtable{\\list{\\listlevel\\levelnfc0{\\leveltext\\u9000 ?${long};}}\\listid1}}` +
      "{\\*\\listoverridetable{\\listoverride\\listid1\\ls1}}";
    const document = read(
      rtf(`${table}\\pard\\ls1 a\\par\\pard{\\*\\pn\\pnlvlbody\\pndec{\\pntxtb ${long}}}b\\par`),
    );
    const labels = blocksOf(document).flatMap((block) =>
      block.type === "list" ? block.items.map((item) => item.label?.length) : [],
    );
    expect(labels).toEqual([255, 65]);
  });

  it("charges tiny paragraphs for the memory they take, not only their bytes", () => {
    const tiny = rtf("x\\par ".repeat(10_000));
    const long = rtf("x abc ".repeat(10_000));
    expect(() => read(tiny, { maxBytes: 200_000 })).toThrow(LimitError);
    expect(blocksOf(read(long, { maxBytes: 200_000 }))).toHaveLength(1);
  });

  it("charges a link target to the limit for every paragraph it covers", () => {
    const href = `http://a.example/${"x".repeat(1000)}`;
    const link =
      `\\pard{\\field{\\*\\fldinst HYPERLINK "${href}"}` + `{\\fldrslt ${"a\\par ".repeat(100)}}}`;
    expect(() => read(rtf(link), { maxBytes: 20_000 })).toThrow(LimitError);
  });

  it("joins notes and text boxes nested past eight deep to the one around them", () => {
    const notes = read(rtf(`\\pard a${"{\\footnote ".repeat(20)}deep${"}".repeat(20)}\\par`));
    const boxes = read(
      rtf(`\\pard a${"{\\shp{\\*\\shpinst{\\shptxt ".repeat(20)}in${"}}}".repeat(20)}\\par`),
    );
    expect(notes.notes).toHaveLength(8);
    expect(notes.notes.flatMap((note) => textsOf(note.blocks))).toContain("deep");
    expect(textsOf(blocksOf(boxes))).toContain("in");
    expect(lossesOf(boxes)).toEqual([]);
  });
});

describe("rtf metadata and damage", () => {
  const info =
    "{\\info{\\upr{\\title Plain}{\\*\\ud{\\title \\u379?\\u243?\\u322?w}}}" +
    "{\\author Ada; Bob}{\\doccomm Notes}{\\keywords a, b}{\\creatim\\yr2024\\mo5\\dy6\\hr7\\min8}}" +
    "{\\*\\generator Riched20;}";

  it("reads \\info, the Unicode copy over the plain one", () => {
    const body = `${info}\\pard\\outlinelevel0 Head\\par`;
    const answer = inspect(rtf(body));
    expect(answer.metadata).toEqual({
      title: "Żółw",
      authors: ["Ada", "Bob"],
      description: "Notes",
      keywords: ["a", "b"],
      created: "2024-05-06T07:08:00",
      generator: "Riched20",
      pages: 1,
    });
    expect(answer.outline).toEqual([{ title: "Head", level: 1, page: 1 }]);
  });

  it("gives what a cut off file holds and says it is damaged", () => {
    const document = read(bytes("{\\rtf1\\ansi\\pard Kept\\par{\\b half\\'"));
    expect(textsOf(blocksOf(document))).toEqual(["Kept", "half"]);
    expect(lossesOf(document)).toEqual(["damaged"]);
  });

  it("reads past an extra brace and stops at garbage after the end", () => {
    const extra = read(bytes("{\\rtf1\\pard a}\\par b\\par}"));
    const garbage = read(bytes("{\\rtf1\\pard a\\par}junk \u0001"));
    const clean = read(bytes("{\\rtf1\\pard a\\par}\r\n\u0000"));
    expect([textsOf(blocksOf(extra)), lossesOf(extra)]).toEqual([["a", "b"], ["damaged"]]);
    expect([textsOf(blocksOf(garbage)), lossesOf(garbage)]).toEqual([["a"], ["damaged"]]);
    expect(lossesOf(clean)).toEqual([]);
  });

  it("refuses a file that is not RTF", () => {
    expect(() => read(bytes("{\\html1 x}"))).toThrow(MalformedError);
  });

  it("holds up against deep nesting, huge numbers and endless rows", () => {
    const deep = read(rtf(`\\pard ${"{".repeat(100_000)}x${"}".repeat(100_000)}\\par`));
    const huge = read(
      rtf(
        `\\trowd${"\\cellx9".repeat(5000)}\\pard\\intbl\\itap999999999 a\\nestcell\\nestrow` +
          "{\\pict\\pngblip\\bin999999999 00}",
      ),
    );
    const quotes = read(rtf(`\\pard ${"\\'".repeat(100_000)}y\\par`));
    expect(textsOf(blocksOf(deep))).toEqual(["x"]);
    expect(textsOf(blocksOf(quotes))).toEqual(["y"]);
    expect(lossesOf(huge)).toContain("damaged");
    expect(textsOf(blocksOf(huge))).toContain("a");
  });
});
