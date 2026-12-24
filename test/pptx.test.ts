import { describe, expect, it } from "vite-plus/test";
import { EncryptedError, LimitError, MalformedError } from "../src/core/errors.ts";
import type { Block, Document, Inline } from "../src/core/model.ts";
import { inspect, read } from "../src/pptx.ts";
import {
  type FixtureSlide,
  p,
  partOf,
  pb,
  pptxOf,
  r,
  relsOf,
  sp,
  title,
  xfrm,
} from "./fixtures/pptx.ts";
import { zipOf } from "./fixtures/zip.ts";

/* The text of a paragraph or a heading, links as `text<href>`, images as `[alt]`. */
function inline(content: readonly Inline[]): string {
  return content
    .map((part) => {
      if (part.type === "text" || part.type === "math") return part.text;
      if (part.type === "link") return `${inline(part.content)}<${part.href}>`;
      if (part.type === "image") return `[${part.alt ?? ""}]`;
      return part.type === "break" ? "\n" : `^${part.note}`;
    })
    .join("");
}

/* One line per paragraph, list items with their marker, table rows with `|`. */
function lines(blocks: readonly Block[], indent = ""): string[] {
  return blocks.flatMap((block): string[] => {
    if (block.type === "paragraph") return [indent + inline(block.content)];
    if (block.type === "heading") return [`${indent}# ${inline(block.content)}`];
    if (block.type === "table") {
      return block.rows.map((row) => {
        const cells = row.cells.map((cell) => lines(cell.blocks).join(" "));
        return `${indent}| ${cells.join(" | ")}`;
      });
    }
    if (block.type !== "list") return [];
    return block.items.flatMap((item, at) => {
      const number = block.ordered ? (item.label ?? `${(block.start ?? 1) + at}.`) : "-";
      const [first = "", ...rest] = lines(item.blocks, `${indent}  `);
      return [`${indent}${number} ${first.trimStart()}`, ...rest];
    });
  });
}

function deckOf(...shapes: readonly string[]): Document {
  return read(pptxOf({ slides: shapes.map((one) => ({ shapes: one })) }));
}

function slideLines(document: Document, at = 0): string[] {
  return lines(document.pages[at]?.blocks ?? []);
}

function kinds(document: Document): string[] {
  return document.losses.map((loss) => loss.kind);
}

function picture(properties: string, blip = 'r:embed="rIdImage"', at = 0): string {
  return `<p:pic><p:nvPicPr><p:cNvPr id="4" name="Picture" ${properties}</p:cNvPr><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip ${blip}/></p:blipFill><p:spPr>${xfrm([0, at, 100, 100])}</p:spPr></p:pic>`;
}

const IMAGE = ["rIdImage", "image", "../media/image1.png"] as const;
const MEDIA = { "ppt/media/image1.png": "png" };

function frame(uri: string, content: string, at = 2000): string {
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="Frame"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>${xfrm([0, at, 4000, 1000], "p:xfrm")}<a:graphic><a:graphicData uri="${uri}">${content}</a:graphicData></a:graphic></p:graphicFrame>`;
}

const TABLE = "http://schemas.openxmlformats.org/drawingml/2006/table";
const CHART = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const DIAGRAM = "http://schemas.openxmlformats.org/drawingml/2006/diagram";

const C = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';

function literal(points: string, tag = "c:val"): string {
  return `<${tag}><c:strLit>${points}</c:strLit></${tag}>`;
}

function point(at: number, value: string): string {
  return `<c:pt idx="${at}"><c:v>${value}</c:v></c:pt>`;
}

/* A deck of one slide that shows one chart made of the given series. */
function chartDeck(series: string, title = ""): Uint8Array {
  const chart = partOf(
    "c:chartSpace",
    `<c:chart>${title}<c:plotArea><c:barChart>${series}</c:barChart></c:plotArea></c:chart>`,
    C,
  );
  const shapes = frame(CHART, `<c:chart xmlns:c="${CHART}" r:id="rId1"/>`);
  const rels = [["rId1", "chart", "../charts/chart1.xml"] as const];
  return pptxOf({ slides: [{ shapes, rels }], parts: { "ppt/charts/chart1.xml": chart } });
}

function cell(text: string, attributes = ""): string {
  return `<a:tc ${attributes}><a:txBody><a:bodyPr/>${p(text)}</a:txBody></a:tc>`;
}

describe("slides", () => {
  it("follows the slide list, flags hidden slides and titles every slide in the outline", () => {
    const slides: FixtureSlide[] = [
      { shapes: title("First") },
      { shapes: title("Second"), attributes: 'show="0"' },
    ];
    const presentation = partOf(
      "p:presentation",
      '<p:sldIdLst><p:sldId id="1" r:id="rId2"/><p:sldId id="2" r:id="rId1"/></p:sldIdLst>',
    );
    const document = read(pptxOf({ slides, parts: { "ppt/presentation.xml": presentation } }), {
      pages: "1",
    });
    expect(document.pages.map((page) => [page.number, page.hidden, lines(page.blocks)])).toEqual([
      [1, true, ["# Second"]],
    ]);
    expect(document.outline).toEqual([
      { title: "Second", level: 1, page: 1 },
      { title: "First", level: 1, page: 2 },
    ]);
    expect(document.metadata.pages).toBe(2);
  });

  it("inspects without reading the slides' text", () => {
    const result = inspect(pptxOf({ slides: [{ shapes: title("Plan") + sp({ text: p("b") }) }] }));
    expect(result.outline).toEqual([{ title: "Plan", level: 1, page: 1 }]);
  });

  it("keeps a slide whose part is missing as an empty page", () => {
    const parts = { "ppt/_rels/presentation.xml.rels": relsOf([["rId2", "slide", "gone.xml"]]) };
    const slides = [{ shapes: title("A") }, { shapes: title("B") }];
    const document = read(pptxOf({ slides, parts }));
    expect(document.pages.map((page) => page.blocks.length)).toEqual([0, 0]);
    expect(kinds(document)).toEqual(["damaged"]);
  });

  it("asks for a password when the file is encrypted", () => {
    const bytes = new Uint8Array(2048);
    bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    bytes.set(new TextEncoder().encode("EncryptedPackage".replaceAll(/\B/gu, "\0")), 1024);
    expect(() => read(bytes)).toThrow(EncryptedError);
  });

  it("refuses a file without a presentation", () => {
    expect(() => read(zipOf({ "ppt/other.xml": "<x/>" }))).toThrow(MalformedError);
  });
});

describe("reading order", () => {
  it("puts the title first and then reads rows from the top, left to right", () => {
    const shapes = [
      sp({ at: [5000, 4000, 1000, 500], text: p("bottom right") }),
      sp({ at: [5000, 2000, 1000, 500], text: p("top right") }),
      sp({ at: [0, 2100, 1000, 500], text: p("top left") }),
      title("Heading"),
    ].join("");
    expect(slideLines(deckOf(shapes))).toEqual([
      "# Heading",
      "top left",
      "top right",
      "bottom right",
    ]);
  });

  it("takes the place of a placeholder from its layout", () => {
    const shapes = [
      sp({ ph: 'idx="3"', text: pb("layout right", "<a:buNone/>") }),
      sp({ at: [0, 2000, 1000, 3000], text: p("own left") }),
    ].join("");
    expect(slideLines(deckOf(shapes))).toEqual(["own left", "layout right"]);
  });

  it("reads a group as one block, its shapes in the group's own coordinates", () => {
    const group = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="9" name="Group"/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/><a:chOff x="90000" y="90000"/><a:chExt cx="100" cy="100"/></a:xfrm></p:grpSpPr>${sp({ at: [90000, 90060, 100, 10], text: p("lower") })}${sp({ at: [90000, 90000, 100, 10], text: p("upper") })}</p:grpSp>`;
    const shapes = sp({ at: [0, 500, 100, 10], text: p("below the group") }) + group;
    expect(slideLines(deckOf(shapes))).toEqual(["upper", "lower", "below the group"]);
  });

  it("keeps a tall shape from pulling the rows beside it into one", () => {
    const shapes = [
      sp({ at: [0, 1000, 100, 9000], text: p("sidebar") }),
      sp({ at: [6000, 1200, 100, 500], text: p("one") }),
      sp({ at: [4000, 3000, 100, 500], text: p("two") }),
      sp({ at: [2000, 5000, 100, 500], text: p("three") }),
    ].join("");
    expect(slideLines(deckOf(shapes))).toEqual(["sidebar", "one", "two", "three"]);
  });

  it("reads a tall sidebar on the right after the rows it spans", () => {
    const shapes = [
      sp({ at: [7000, 1000, 2000, 6000], text: p("side") }),
      sp({ at: [0, 1200, 6000, 800], text: p("one") }),
      sp({ at: [0, 3000, 6000, 800], text: p("two") }),
      sp({ at: [0, 5000, 6000, 800], text: p("three") }),
    ].join("");
    expect(slideLines(deckOf(shapes))).toEqual(["one", "two", "three", "side"]);
  });

  it("keeps cards side by side, each with what lies on it", () => {
    const shapes = [0, 1, 2]
      .map((at) => {
        const left = at * 3000;
        return [
          sp({ at: [left, 1500, 2800, 4500], text: p(`card ${at + 1}`) }),
          sp({ at: [left + 200, 1700, 600, 500], text: p(`no ${at + 1}`) }),
          sp({ at: [left + 200, 5300, 1500, 500], text: p(`price ${at + 1}`) }),
        ].join("");
      })
      .join("");
    expect(slideLines(deckOf(shapes))).toEqual([
      "card 1",
      "no 1",
      "card 2",
      "no 2",
      "card 3",
      "no 3",
      "price 1",
      "price 2",
      "price 3",
    ]);
  });

  it("keeps a heading with its long body beside a tall shape on the right", () => {
    const shapes = [
      sp({ at: [500, 1500, 4000, 500], text: p("heading") }),
      sp({ at: [500, 2100, 4000, 3900], text: p("body") }),
      sp({ at: [5000, 1500, 3500, 4500], text: p("right") }),
    ].join("");
    expect(slideLines(deckOf(shapes))).toEqual(["heading", "body", "right"]);
  });

  it("takes the first choice it can read, else the fallback", () => {
    const choice = (requires: string) =>
      `<mc:AlternateContent><mc:Choice Requires="${requires}">${sp({ text: p("choice") })}</mc:Choice><mc:Fallback>${sp({ text: p("fallback") })}</mc:Fallback></mc:AlternateContent>`;
    expect(slideLines(deckOf(choice("a14")))).toEqual(["choice"]);
    expect(slideLines(deckOf(choice("v")))).toEqual(["fallback"]);
  });
});

describe("text", () => {
  it("bullets body placeholders by the master and leaves text boxes and subtitles plain", () => {
    const shapes = [
      sp({ ph: 'idx="1"', text: p("point") + pb("deeper", "", 1) }),
      sp({ ph: 'type="subTitle" idx="2"', at: [0, 6000, 1, 1], text: p("sub") }),
      sp({ at: [0, 8000, 1, 1], text: p("boxed") }),
    ].join("");
    expect(slideLines(deckOf(shapes))).toEqual(["- point", "  - deeper", "sub", "boxed"]);
  });

  it("numbers each level on its own and restarts after a plain paragraph", () => {
    const auto = (type: string, start = "") => `<a:buAutoNum type="${type}" ${start}/>`;
    const text = [
      pb("one", auto("arabicPeriod", 'startAt="3"')),
      pb("sub", auto("alphaLcParenR"), 1),
      pb("two", auto("arabicPeriod", 'startAt="3"')),
      `<a:p><a:pPr>${auto("arabicPeriod", 'startAt="3"')}</a:pPr></a:p>`,
      pb("three", auto("arabicPeriod", 'startAt="3"')),
      pb("plain", "<a:buNone/>"),
      pb("again", auto("romanUcParenBoth")),
    ].join("");
    expect(slideLines(deckOf(sp({ text })))).toEqual([
      "3. one",
      "  a) sub",
      "4. two",
      "5. three",
      "plain",
      "(I) again",
    ]);
  });

  it("keeps marks, line breaks, fields and links, and names lost slide jumps", () => {
    const runs = [
      r("b", 'b="1" u="sng" strike="sngStrike"'),
      r("2", 'baseline="-25000"'),
      "<a:br/>",
      '<a:fld id="{1}" type="datetime"><a:t>2026</a:t></a:fld>',
      r("site", 'u="sng"', '<a:hlinkClick r:id="rIdWeb"/>'),
      r(" more", "", '<a:hlinkClick r:id="rIdWeb"/>'),
      r("jump", "", '<a:hlinkClick r:id="rIdSlide" action="ppaction://hlinksldjump"/>'),
    ].join("");
    const slide: FixtureSlide = {
      shapes: sp({ text: p(runs) }),
      rels: [
        ["rIdWeb", "hyperlink", "https://example.com/", "external"],
        ["rIdSlide", "slide", "slide1.xml"],
      ],
    };
    const document = read(pptxOf({ slides: [slide] }));
    const [paragraph] = document.pages[0]!.blocks;
    expect(paragraph).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "b", marks: ["bold", "underline", "strike"] },
        { type: "text", text: "2", marks: ["subscript"] },
        { type: "break" },
        { type: "text", text: "2026" },
        {
          type: "link",
          href: "https://example.com/",
          content: [{ type: "text", text: "site more" }],
        },
        { type: "text", text: "jump" },
      ],
    });
    expect(kinds(document)).toEqual(["internal-link"]);
  });

  it("maps symbol fonts to Unicode and reports private characters no font explains", () => {
    const runs = [
      r("\uF0E0", "", '<a:sym typeface="Wingdings"/>'),
      r("ab", "", '<a:latin typeface="Symbol"/>'),
      r("\uE123"),
    ].join("");
    const document = deckOf(sp({ text: p(runs) }));
    expect(slideLines(document)).toEqual(["\u2192\u03B1\u03B2\uFFFD"]);
    expect(kinds(document)).toEqual(["unmapped-text"]);
  });

  it("writes math from the newer choice, not the fallback picture", () => {
    const math = `<mc:AlternateContent><mc:Choice Requires="a14">${sp({ text: p("<a14:m><m:oMath><m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den></m:f></m:oMath></a14:m>") })}</mc:Choice><mc:Fallback>${picture(">")}</mc:Fallback></mc:AlternateContent>`;
    const document = deckOf(math);
    expect(document.pages[0]!.blocks).toEqual([
      { type: "paragraph", content: [{ type: "math", text: "\\frac{a}{b}", notation: "latex" }] },
    ]);
    expect(document.attachments).toEqual([]);
  });

  it("leaves out hidden shapes and names them", () => {
    const document = deckOf(
      sp({ properties: 'hidden="1"', text: p("secret") }) + sp({ text: p("shown") }),
    );
    expect(slideLines(document)).toEqual(["shown"]);
    expect(kinds(document)).toEqual(["hidden-text"]);
  });
});

describe("tables, pictures and frames", () => {
  it("keeps spans and the header row of a table and clamps absurd spans", () => {
    const table = frame(
      TABLE,
      `<a:tbl><a:tblPr firstRow="1"/><a:tblGrid><a:gridCol w="1"/><a:gridCol w="1"/></a:tblGrid><a:tr h="1">${cell("wide", 'gridSpan="999999999"')}${cell("", 'hMerge="1"')}</a:tr><a:tr h="1">${cell("tall", 'rowSpan="2"')}${cell("x")}</a:tr><a:tr h="1">${cell("", 'vMerge="1"')}${cell("y")}</a:tr></a:tbl>`,
    );
    const [block] = deckOf(table).pages[0]!.blocks;
    expect(block).toMatchObject({
      type: "table",
      headerRows: 1,
      rows: [{ cells: [{ colSpan: 2 }] }, { cells: [{ rowSpan: 2 }, {}] }, { cells: [{}] }],
    });
    expect(lines([block!])).toEqual(["| wide", "| tall | x", "| y"]);
  });

  it("describes pictures, forgives decorative ones and links the ones outside the file", () => {
    const decorative =
      '><a:extLst><a:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}"><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst>';
    const shapes = [
      picture('descr="A cat">'),
      picture(decorative, 'r:embed="rIdImage"', 200),
      picture(">", 'r:link="rIdWeb"', 400),
    ].join("");
    const slide = {
      shapes,
      rels: [IMAGE, ["rIdWeb", "image", "https://example.com/a.png", "external"] as const],
    };
    const document = read(pptxOf({ slides: [slide], parts: MEDIA }));
    expect(document.pages[0]!.blocks).toEqual([
      { type: "paragraph", content: [{ type: "image", attachment: "image1.png", alt: "A cat" }] },
      { type: "paragraph", content: [{ type: "image", attachment: "image1.png" }] },
      { type: "paragraph", content: [{ type: "image", href: "https://example.com/a.png" }] },
    ]);
    expect(document.losses).toMatchObject([{ kind: "image-without-alt", count: 1 }]);
  });

  it("names a video as lost media", () => {
    const video = picture(">").replace(
      "<p:nvPr/>",
      '<p:nvPr><a:videoFile r:link="rIdVideo"/></p:nvPr>',
    );
    const document = deckOf(video);
    expect(document.pages[0]!.blocks).toEqual([]);
    expect(kinds(document)).toEqual(["media"]);
  });

  it("reads a chart as its saved values, dates formatted, and names an empty one", () => {
    const cache = (format: string, values: string) =>
      `<c:numRef><c:numCache><c:formatCode>${format}</c:formatCode>${values}</c:numCache></c:numRef>`;
    const chart = partOf(
      "c:chartSpace",
      `<c:chart><c:plotArea><c:barChart><c:ser><c:tx><c:v>Sales</c:v></c:tx><c:cat>${cache("yyyy-mm-dd", '<c:pt idx="0"><c:v>45000</c:v></c:pt>')}</c:cat><c:val>${cache("General", '<c:pt idx="0"><c:v>7</c:v></c:pt>')}</c:val></c:ser></c:barChart></c:plotArea></c:chart>`,
      'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"',
    );
    const reference = (id: string) =>
      frame(CHART, `<c:chart xmlns:c="${CHART}" r:id="${id}"/>`, id === "rId1" ? 0 : 5000);
    const slide: FixtureSlide = {
      shapes: reference("rId1") + reference("rId2"),
      rels: [
        ["rId1", "chart", "../charts/chart1.xml"],
        ["rId2", "chart", "../charts/chart2.xml"],
      ],
    };
    const empty = partOf("c:chartSpace", "", 'xmlns:c="x"');
    const parts = { "ppt/charts/chart1.xml": chart, "ppt/charts/chart2.xml": empty };
    const document = read(pptxOf({ slides: [slide], parts }));
    expect(slideLines(document)).toEqual(["|  | Sales", "| 2023-03-15 | 7"]);
    expect(kinds(document)).toEqual(["chart"]);
  });

  it("lists SmartArt by its hierarchy, else by its drawing, else names it lost", () => {
    const point = (id: string, text: string, type = "node") =>
      `<dgm:pt modelId="${id}" type="${type}"><dgm:t>${p(text)}</dgm:t></dgm:pt>`;
    const link = (from: string, to: string, at: number) =>
      `<dgm:cxn srcId="${from}" destId="${to}" srcOrd="${at}"/>`;
    const data = partOf(
      "dgm:dataModel",
      `<dgm:ptLst>${point("0", "", "doc")}${point("b", "second")}${point("a", "first")}${point("c", "under first")}</dgm:ptLst><dgm:cxnLst>${link("0", "b", 1)}${link("0", "a", 0)}${link("a", "c", 0)}${link("c", "a", 0)}</dgm:cxnLst>`,
      `xmlns:dgm="${DIAGRAM}"`,
    );
    const drawing = partOf(
      "dsp:drawing",
      `<dsp:spTree><dsp:sp><dsp:txBody>${p("drawn")}</dsp:txBody></dsp:sp></dsp:spTree>`,
      'xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram"',
    );
    const reference = (id: string) =>
      frame(DIAGRAM, `<dgm:relIds xmlns:dgm="${DIAGRAM}" r:dm="${id}"/>`);
    const rels = [["rId1", "diagramData", "../diagrams/data1.xml"] as const];
    const slides: FixtureSlide[] = [
      { shapes: reference("rId1"), rels },
      {
        shapes: reference("rIdNone"),
        rels: [["rId2", "diagramDrawing", "../diagrams/drawing1.xml"]],
      },
      { shapes: reference("rIdNone") },
    ];
    const parts = { "ppt/diagrams/data1.xml": data, "ppt/diagrams/drawing1.xml": drawing };
    const document = read(pptxOf({ slides, parts }));
    expect(slideLines(document, 0)).toEqual(["- first", "  - under first", "- second"]);
    expect(slideLines(document, 1)).toEqual(["- drawn"]);
    expect(document.losses).toMatchObject([{ kind: "drawing", pages: [3] }]);
  });

  it("keeps the preview of an embedded object and names the object", () => {
    const object = `<mc:AlternateContent><mc:Choice Requires="v"><p:oleObj progId="Excel.Sheet.12" r:id="rId9"><p:embed/></p:oleObj></mc:Choice><mc:Fallback><p:oleObj progId="Excel.Sheet.12" r:id="rId9"><p:embed/>${picture('descr="Budget sheet">')}</p:oleObj></mc:Fallback></mc:AlternateContent>`;
    const shapes = frame("http://schemas.openxmlformats.org/presentationml/2006/ole", object);
    const document = read(pptxOf({ slides: [{ shapes, rels: [IMAGE] }], parts: MEDIA }));
    expect(slideLines(document)).toEqual(["[Budget sheet]"]);
    expect(document.losses).toMatchObject([{ kind: "object", detail: "Excel.Sheet.12" }]);
  });
});

describe("charts", () => {
  const value = literal(point(0, "1"));

  it("drops series past 255 and says so", () => {
    const document = read(chartDeck(`<c:ser>${value}</c:ser>`.repeat(300)));
    const [table] = document.pages[0]!.blocks;
    expect(table?.type === "table" && table.rows[0]!.cells).toHaveLength(256);
    expect(kinds(document)).toEqual(["truncated"]);
  });

  it("drops points past 1000 and says so", () => {
    const document = read(chartDeck(`<c:ser>${literal(point(1000, "2") + point(0, "1"))}</c:ser>`));
    expect(slideLines(document)).toEqual(["|  | Series 1", "|  | 1"]);
    expect(kinds(document)).toEqual(["truncated"]);
  });

  it("joins the levels of multi-level categories", () => {
    const level = (points: string) => `<c:lvl>${points}</c:lvl>`;
    const categories = `<c:cat><c:multiLvlStrRef><c:multiLvlStrCache>${level(point(0, "Q1") + point(1, "Q2") + point(2, "Q1"))}${level(point(0, "2023") + point(2, "2024"))}</c:multiLvlStrCache></c:multiLvlStrRef></c:cat>`;
    const values = literal(point(0, "1") + point(1, "2") + point(2, "3"));
    const document = read(chartDeck(`<c:ser>${categories}${values}</c:ser>`));
    expect(slideLines(document)).toEqual([
      "|  | Series 1",
      "| 2023 Q1 | 1",
      "| 2023 Q2 | 2",
      "| 2024 Q1 | 3",
    ]);
  });

  it("reads a title linked to a cell", () => {
    const title = `<c:title><c:tx><c:strRef><c:f>S!A1</c:f><c:strCache>${point(0, "Sales 2024")}</c:strCache></c:strRef></c:tx></c:title>`;
    const [table] = read(chartDeck(`<c:ser>${value}</c:ser>`, title)).pages[0]!.blocks;
    expect(table).toMatchObject({ caption: [{ type: "text", text: "Sales 2024" }] });
  });

  it("keeps axis titles in the caption and bubble sizes in a column", () => {
    const axis = `<c:valAx><c:title><c:tx><c:rich><a:p>${r("EUR")}</a:p></c:rich></c:tx></c:title></c:valAx>`;
    const series = `<c:ser>${value}${literal(point(0, "55"), "c:bubbleSize")}</c:ser>`;
    const [table] = read(chartDeck(`${series}</c:barChart>${axis}<c:barChart>`)).pages[0]!.blocks;
    expect(table).toMatchObject({ caption: [{ type: "text", text: "EUR" }] });
    expect(lines([table!])).toEqual(["|  | Series 1 | Series 1 size", "|  | 1 | 55"]);
  });

  it("charges the gaps between points to the size limit", () => {
    const sparse = `<c:ser>${literal(point(999, "1"))}</c:ser>`;
    expect(() => read(chartDeck(sparse), { maxBytes: 200_000 })).toThrow(LimitError);
  });
});

describe("what a slide shows without text", () => {
  it("names lines, freeforms and ink as drawings, not empty boxes or placeholders", () => {
    const geometry = (inside: string, properties = "") =>
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="S" ${properties}/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${inside}</p:spPr></p:sp>`;
    const connector = `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="4" name="Arrow"/></p:nvCxnSpPr><p:spPr/></p:cxnSp>`;
    const shapes = [
      connector,
      geometry("<a:custGeom/>"),
      geometry('<a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>'),
      '<p:contentPart r:id="rInk"/>',
      geometry('<a:prstGeom prst="rect"/><a:noFill/><a:ln><a:noFill/></a:ln>'),
      sp({ ph: 'idx="1"' }),
    ].join("");
    expect(deckOf(shapes).losses).toMatchObject([{ kind: "drawing", count: 4 }]);
  });

  it("keeps the picture set as a slide's background", () => {
    const background =
      '<p:cSld><p:bg><p:bgPr><a:blipFill><a:blip r:embed="rIdImage"/></a:blipFill></p:bgPr></p:bg><p:spTree/></p:cSld>';
    const parts = {
      ...MEDIA,
      "ppt/slides/slide1.xml": partOf("p:sld", background),
    };
    const document = read(pptxOf({ slides: [{ shapes: "", rels: [IMAGE] }], parts }));
    expect(document.pages[0]!.blocks).toEqual([
      { type: "paragraph", content: [{ type: "image", attachment: "image1.png" }] },
    ]);
    expect(kinds(document)).toEqual(["image-without-alt"]);
  });

  it("gives fixed text of layouts and masters once, unless the slide hides it", () => {
    const fixed = (text: string, top: number) => sp({ at: [0, top, 100, 100], text: p(text) });
    const layout = partOf(
      "p:sldLayout",
      `<p:cSld><p:spTree>${fixed("from the layout", 6_000_000)}</p:spTree></p:cSld>`,
    );
    const master = partOf(
      "p:sldMaster",
      `<p:cSld><p:spTree>${fixed("from the master", 0)}${sp({ ph: 'type="title"', text: p("Click to add title") })}</p:spTree></p:cSld>`,
    );
    const parts = {
      "ppt/slideLayouts/slideLayout1.xml": layout,
      "ppt/slideMasters/slideMaster1.xml": master,
    };
    const slides = [{ shapes: title("A") }, { shapes: title("B") }];
    const document = read(pptxOf({ slides, parts }));
    expect(lines(document.header ?? [])).toEqual(["from the master"]);
    expect(lines(document.footer ?? [])).toEqual(["from the layout"]);
    expect(slideLines(document)).toEqual(["# A"]);
    const hidden = [{ shapes: title("A"), attributes: 'showMasterSp="0"' }];
    const without = read(pptxOf({ slides: hidden, parts }));
    expect([without.header, without.footer]).toEqual([undefined, undefined]);
  });
});

function layoutWith(shapes: string): Record<string, string> {
  const layout = partOf("p:sldLayout", `<p:cSld><p:spTree>${shapes}</p:spTree></p:cSld>`);
  return { "ppt/slideLayouts/slideLayout1.xml": layout };
}

describe("what layouts draw", () => {
  it("drops page numbering around a number field", () => {
    const field = '<a:fld id="{3}" type="slidenum"><a:t>‹#›</a:t></a:fld>';
    const numbering = sp({
      at: [0, 6_000_000, 100, 100],
      text: `<a:p>${r("Slide ")}${field}${r(" of 9")}</a:p>`,
    });
    const named = sp({ at: [0, 6_100_000, 100, 100], text: `<a:p>${r("ACME ")}${field}</a:p>` });
    const parts = layoutWith(numbering + named);
    const document = read(pptxOf({ slides: [{ shapes: title("T") }], parts }));
    expect(lines(document.footer ?? [])).toEqual(["ACME"]);
  });

  it("keeps the text of a table and names pictures that are more than decoration", () => {
    const table = frame(TABLE, `<a:tbl><a:tr h="1">${cell("terms apply")}</a:tr></a:tbl>`);
    const decorative =
      '><a:extLst><a:ext uri="x"><adec:decorative xmlns:adec="urn:adec" val="1"/></a:ext></a:extLst>';
    const backdrop = picture(">").replace('cx="100" cy="100"', 'cx="9144000" cy="6858000"');
    const parts = layoutWith(table + picture(">") + picture(decorative) + backdrop);
    const document = read(pptxOf({ slides: [{ shapes: title("T") }], parts }));
    expect(document.header).toMatchObject([{ type: "table" }]);
    expect(lines(document.header ?? [])).toEqual(["| terms apply"]);
    expect(document.losses).toMatchObject([{ kind: "drawing", count: 1 }]);
  });
});

describe("notes, footers and comments", () => {
  it("keeps only the speaker's own text and a footer once, without slide numbers", () => {
    const footer = sp({ ph: 'type="ftr" idx="11"', text: p("ACME internal") });
    const number = sp({
      ph: 'type="sldNum" idx="12"',
      text: p('<a:fld id="{2}" type="slidenum"><a:t>1</a:t></a:fld>'),
    });
    const notes = partOf(
      "p:notes",
      `<p:cSld><p:spTree>${sp({ ph: 'type="sldImg"' })}${sp({ ph: 'type="body" idx="1"', text: p("say this") })}${number}</p:spTree></p:cSld>`,
    );
    const slide = (rels: FixtureSlide["rels"] = []): FixtureSlide => ({
      shapes: title("T") + footer + number,
      rels,
    });
    const slides = [slide([["rId1", "notesSlide", "../notesSlides/notesSlide1.xml"]]), slide()];
    const parts = { "ppt/notesSlides/notesSlide1.xml": notes };
    const document = read(pptxOf({ slides, parts }));
    expect(slideLines(document)).toEqual(["# T"]);
    expect(lines(document.pages[0]!.speakerNotes ?? [])).toEqual(["say this"]);
    expect(lines(document.footer ?? [])).toEqual(["ACME internal"]);
  });

  it("hangs old and threaded comments at the end of their slide", () => {
    const old = partOf(
      "p:cmLst",
      '<p:cm authorId="0" dt="2026-01-02T03:04:05" idx="1"><p:text>old one</p:text></p:cm>',
    );
    const body = (text: string) => `<p188:txBody><a:bodyPr/>${p(text)}</p188:txBody>`;
    const threaded = partOf(
      "p188:cmLst",
      `<p188:cm authorId="{G}" created="2026-03-04T05:06:07Z">${body("question")}<p188:replyLst><p188:reply authorId="0">${body("answer")}</p188:reply></p188:replyLst></p188:cm>`,
      'xmlns:p188="http://schemas.microsoft.com/office/powerpoint/2018/8/main"',
    );
    const parts = {
      "ppt/comments/comment1.xml": old,
      "ppt/comments/modern1.xml": threaded,
      "ppt/commentAuthors.xml": partOf("p:cmAuthorLst", '<p:cmAuthor id="0" name="Ann"/>'),
      "ppt/authors.xml": partOf(
        "p188:authorLst",
        '<p188:author id="{G}" name="Bea"/>',
        'xmlns:p188="http://schemas.microsoft.com/office/powerpoint/2018/8/main"',
      ),
    };
    const slide: FixtureSlide = {
      shapes: title("T"),
      rels: [
        ["rId1", "comments", "../comments/comment1.xml"],
        ["rId2", "comments", "../comments/modern1.xml"],
      ],
    };
    const rels = [
      ["rIdA", "commentAuthors", "commentAuthors.xml"],
      ["rIdB", "authors", "authors.xml"],
    ] as const;
    const document = read(pptxOf({ slides: [slide], parts, rels }));
    expect(slideLines(document)).toEqual(["# T", "^comment-1-1^comment-1-2^comment-1-3"]);
    expect(document.notes.map((note) => [note.author, note.date, lines(note.blocks)])).toEqual([
      ["Ann", "2026-01-02T03:04:05", ["old one"]],
      ["Bea", "2026-03-04T05:06:07Z", ["question"]],
      ["Ann", undefined, ["answer"]],
    ]);
  });

  it("gives a notes part that two slides share to the first one only", () => {
    const notes = partOf(
      "p:notes",
      `<p:cSld><p:spTree>${sp({ ph: 'type="body" idx="1"', text: p("once") })}</p:spTree></p:cSld>`,
    );
    const slide = {
      shapes: title("T"),
      rels: [["rId1", "notesSlide", "../notesSlides/notesSlide1.xml"] as const],
    };
    const parts = { "ppt/notesSlides/notesSlide1.xml": notes };
    const document = read(pptxOf({ slides: [slide, slide], parts }));
    expect(document.pages.map((page) => lines(page.speakerNotes ?? []))).toEqual([["once"], []]);
    expect(kinds(document)).toEqual(["damaged"]);
  });

  it("names macros", () => {
    const document = read(
      pptxOf({ slides: [{ shapes: title("M") }], parts: { "ppt/vbaProject.bin": "vba" } }),
    );
    expect(kinds(document)).toEqual(["macro"]);
  });
});
