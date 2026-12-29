import { describe, expect, it } from "vite-plus/test";
import type { Block, Document, Table } from "../src/core/model.ts";
import { blockText } from "../src/core/inline.ts";
import { inspect, read } from "../src/core/ooxml/xlsx.ts";
import { LimitError, MalformedError } from "../src/core/errors.ts";
import { drawingOf, relationships, sheetData, xlsxOf } from "./fixtures/xlsx.ts";

const textOf = (document: Document, page = 0): string =>
  blockText(document.pages[page]?.blocks ?? []);

const tables = (blocks: readonly Block[]): Table[] =>
  blocks.filter((block): block is Table => block.type === "table");

const losses = (document: Document): string[] => document.losses.map(({ message }) => message);

/* One sheet with these rows and whatever else the test needs. */
const oneSheet = (xml: string, more: Partial<Parameters<typeof xlsxOf>[0]> = {}): Document =>
  read(xlsxOf({ sheets: [{ name: "One", xml }], ...more }));

describe("xlsx sheets", () => {
  const book = xlsxOf({
    sheets: [
      { name: "Shown", xml: sheetData([["a"]]) },
      { name: "Secret", xml: sheetData([["b"]]), state: "hidden" },
      { name: "Deeper", xml: sheetData([["c"]]), state: "veryHidden" },
    ],
  });

  it("keeps hidden sheets and flags them", () => {
    const document = read(book);
    expect(document.pages.map(({ title, hidden }) => [title, hidden])).toEqual([
      ["Shown", undefined],
      ["Secret", true],
      ["Deeper", true],
    ]);
  });

  it("reads only the sheets asked for, and still lists every name", () => {
    const document = read(book, { pages: "3" });
    expect(document.pages.map(({ number }) => number)).toEqual([3]);
    expect(document.outline.map(({ title }) => title)).toEqual(["Shown", "Secret", "Deeper"]);
  });

  it("inspects names and counts without reading cells", () => {
    const { metadata, outline } = inspect(book);
    expect(metadata.pages).toBe(3);
    expect(outline[1]).toEqual({ title: "Secret", level: 1, page: 2 });
  });

  it("rejects a ZIP without a workbook", () => {
    expect(() =>
      read(new Uint8Array([80, 75, 5, 6, ...Array.from({ length: 18 }, () => 0)])),
    ).toThrow(MalformedError);
  });
});

describe("xlsx cells", () => {
  it("shows each cell type as Excel does", () => {
    const xml = `<sheetData><row r="1">
      <c r="A1" t="s"><v>0</v></c><c r="B1" t="b"><v>1</v></c><c r="C1" t="e"><v>#DIV/0!</v></c>
      <c r="D1" t="str"><f>A1&amp;"!"</f><v>rich!</v></c><c r="E1" t="d"><v>2026-01-31</v></c>
      <c r="F1" s="1"><v>0.125</v></c><c r="G1" s="2"><v>45000.5</v></c><c r="H1" s="3"><v>1234.5</v></c>
      </row></sheetData>`;
    const shared = [
      '<r><t>plain </t></r><r><rPr><b/><vertAlign val="superscript"/></rPr><t>bold</t></r><rPh sb="0" eb="1"><t>ignored</t></rPh>',
    ];
    const document = oneSheet(xml, { shared, formats: [10, 22, "#,##0.00 [$zł-415]"] });
    const [table] = tables(document.pages[0]!.blocks);
    const texts = table!.rows[0]!.cells.map((cell) => blockText(cell.blocks));
    expect(texts).toEqual([
      "plain bold",
      "TRUE",
      "#DIV/0!",
      "rich!",
      "2026-01-31",
      "12.50%",
      "2023-03-15 12:00",
      "1,234.50 zł",
    ]);
    expect(table!.rows[0]!.cells[0]!.blocks).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "plain " },
          { type: "text", text: "bold", marks: ["bold", "superscript"] },
        ],
      },
    ]);
  });

  it("puts cells without addresses right after the one before", () => {
    const xml = `<sheetData><row r="4"><c r="B4"><v>1</v></c><c><v>2</v></c></row>
      <row><c><v>3</v></c></row></sheetData>`;
    const [table] = tables(oneSheet(xml).pages[0]!.blocks);
    expect(table!.caption).toEqual([{ type: "text", text: "A4:C5" }]);
    expect(textOf(oneSheet(xml))).toBe("\t1\t2\n3");
  });

  it("counts a styled empty cell as no cell", () => {
    const xml = `<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="Z1" s="1"/></row>
      <row r="9"><c r="A9" s="1"/></row></sheetData>`;
    expect(oneSheet(xml, { formats: [2] }).pages[0]!.blocks).toMatchObject([
      { caption: [{ text: "A1:A1" }] },
    ]);
  });

  it("shows a formula without a result as itself and says so", () => {
    const document = oneSheet(
      '<sheetData><row><c><f>SUM(A2:A3)</f></c><c t="str"><f>""</f><v></v></c></row></sheetData>',
    );
    expect(textOf(document)).toBe("=SUM(A2:A3)");
    expect(losses(document)).toEqual(["1 formula without a saved result on sheet 1"]);
  });

  it("reads HYPERLINK formulas and links by relationship, not places in the workbook", () => {
    const xml = `<sheetData><row r="1">
      <c r="A1" t="str"><f>HYPERLINK("https://example.com/x","the ""site""")</f><v>the "site"</v></c>
      <c r="B1" t="inlineStr"><is><t>docs</t></is></c><c r="C1" t="inlineStr"><is><t>here</t></is></c>
      </row></sheetData><hyperlinks><hyperlink ref="B1" r:id="rId1" location="part"/>
      <hyperlink ref="C1" location="'One'!A9"/></hyperlinks>`;
    const document = read(
      xlsxOf({
        sheets: [
          { name: "One", xml, links: [["rId1", "hyperlink", "https://example.org/d", "External"]] },
        ],
      }),
    );
    const [table] = tables(document.pages[0]!.blocks);
    expect(table!.rows[0]!.cells.map((cell) => cell.blocks[0])).toMatchObject([
      { content: [{ type: "link", href: "https://example.com/x" }] },
      { content: [{ type: "link", href: "https://example.org/d#part" }] },
      { content: [{ type: "text", text: "here" }] },
    ]);
    expect(losses(document)).toEqual(["1 link inside the document kept as plain text on sheet 1"]);
  });

  it("keeps a late timestamp on its own day in the built-in short date format", () => {
    const xml = '<sheetData><row><c s="1"><v>45000.999998</v></c></row></sheetData>';
    expect(textOf(oneSheet(xml, { formats: [14] }))).toBe("2023-03-15");
  });

  it.each([
    ["1900-01-01", "1900-01-01 00:00"],
    ["1900-02-28T12:30:00Z", "1900-02-28 12:30"],
    ["1900-03-01", "1900-03-01 00:00"],
  ])("keeps the calendar date of %s across Excel's extra leap day", (value, expected) => {
    const xml = `<sheetData><row><c t="d" s="1"><v>${value}</v></c></row></sheetData>`;
    expect(textOf(oneSheet(xml, { formats: [22] }))).toBe(expected);
  });

  it.each([
    "2026-04-15T12:15:00+02:00",
    "2026-04-15T00:00:00-03:30",
    "2025-02-29",
    "2026-04-31T12:30:00Z",
    "TBD",
    "Z",
  ])("keeps %s as text when a date format would invent a date", (value) => {
    const xml = `<sheetData><row><c t="d" s="1"><v>${value}</v></c></row></sheetData>`;
    expect(textOf(oneSheet(xml, { formats: [22] }))).toBe(value);
  });

  it("still formats a leap day and a time without a date", () => {
    const xml = `<sheetData><row>
      <c t="d" s="1"><v>2024-02-29T13:05:00Z</v></c>
      <c t="d" s="2"><v>13:05:00</v></c>
      </row></sheetData>`;
    const [table] = tables(oneSheet(xml, { formats: [22, 18] }).pages[0]!.blocks);
    expect(table!.rows[0]!.cells.map((cell) => blockText(cell.blocks))).toEqual([
      "2024-02-29 13:05",
      "1:05 PM",
    ]);
  });

  it("leaves early ISO dates in the 1904 calendar alone", () => {
    const xml = '<sheetData><row><c t="d" s="1"><v>1904-02-28</v></c></row></sheetData>';
    expect(textOf(oneSheet(xml, { formats: [14], date1904: true }))).toBe("1904-02-28");
  });

  it("counts dates from 1904 when the workbook does", () => {
    const xml = '<sheetData><row><c s="1"><v>1</v></c></row></sheetData>';
    expect(textOf(oneSheet(xml, { formats: [14], date1904: true }))).toBe("1904-01-02");
  });

  it("leaves out a number its format hides and says so", () => {
    const xml = '<sheetData><row><c s="1"><v>5</v></c><c><v>6</v></c></row></sheetData>';
    const document = oneSheet(xml, { formats: [";;;"] });
    expect(tables(document.pages[0]!.blocks)).toMatchObject([{ caption: [{ text: "B1:B1" }] }]);
    expect(losses(document)).toEqual(["1 hidden passage left out on sheet 1"]);
  });
});

describe("xlsx hostile formulas", () => {
  it("shows a formula too long for Excel as text instead of parsing it", () => {
    const formula = `HYPERLINK("${"a".repeat(9_000_000)}")`;
    const document = oneSheet(`<sheetData><row><c><f>${formula}</f></c></row></sheetData>`);
    expect(textOf(document).startsWith('=HYPERLINK("aaa')).toBe(true);
    expect(losses(document)).toEqual(["1 formula without a saved result on sheet 1"]);
  });
});

describe("xlsx layout", () => {
  it("spans merged cells and drops what they cover", () => {
    const xml = `${sheetData([
      ["title", "covered"],
      ["a", "b"],
    ])}<mergeCells><mergeCell ref="A1:B1"/></mergeCells>`;
    const document = oneSheet(xml);
    const [table] = tables(document.pages[0]!.blocks);
    expect(table!.rows[0]!.cells).toMatchObject([{ colSpan: 2 }]);
    expect(textOf(document)).toBe("title\na\tb");
    expect(losses(document)).toEqual(["1 hidden passage left out on sheet 1"]);
  });

  it("cuts an absurd merge down to the filled sheet", () => {
    const xml = `${sheetData([["x"], ["", "y"]])}<mergeCells><mergeCell ref="A1:XFD1048576"/></mergeCells>`;
    const [table] = tables(oneSheet(xml).pages[0]!.blocks);
    expect(table!.rows[0]!.cells).toMatchObject([{ colSpan: 64, rowSpan: 64 }]);
  });

  it.each([
    ['<tableParts><tablePart r:id="rId1"/></tableParts>', "table part"],
    ['<autoFilter ref="A1:B2"/>', "filter"],
    [
      '<sheetViews><sheetView><pane ySplit="1" state="frozen"/></sheetView></sheetViews>',
      "frozen row",
    ],
  ])("names the header row from a %s (%s)", (extra) => {
    const rows = sheetData([
      ["name", "n"],
      ["a", 1],
    ]);
    const document = read(
      xlsxOf({
        sheets: [
          {
            name: "One",
            xml: `${extra.startsWith("<sheetViews") ? extra + rows : rows + extra}`,
            links: [["rId1", "table", "../tables/table1.xml"]],
          },
        ],
        parts: {
          "xl/tables/table1.xml":
            '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ref="A1:B2"/>',
        },
      }),
    );
    expect(tables(document.pages[0]!.blocks)).toMatchObject([{ headerRows: 1 }]);
  });

  it("prefers a comment thread over its legacy copy", () => {
    const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const threaded = "http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments";
    const document = read(
      xlsxOf({
        sheets: [
          {
            name: "One",
            xml: sheetData([["x"]]),
            links: [
              ["rId1", "comments", "../comments1.xml"],
              ["rId2", "threadedComment", "../threadedComments/threadedComment1.xml"],
            ],
          },
        ],
        related: [["rPerson", "person", "persons/person.xml"]],
        parts: {
          "xl/comments1.xml": `<comments xmlns="${main}"><authors><author>tc={1}</author><author>Ola</author></authors>
            <commentList><comment ref="A1" authorId="0"><text><t>[Threaded comment] copy</t></text></comment>
            <comment ref="C3" authorId="1"><text><r><t>legacy only</t></r></text></comment></commentList></comments>`,
          "xl/threadedComments/threadedComment1.xml": `<ThreadedComments xmlns="${threaded}">
            <threadedComment ref="A1" dT="2026-01-02T03:04:05.00" personId="{p}"><text>first</text></threadedComment>
            <threadedComment ref="A1" personId="{p}" parentId="{1}"><text>reply</text></threadedComment>
            </ThreadedComments>`,
          "xl/persons/person.xml": `<personList xmlns="${threaded}"><person displayName="Jan" id="{p}"/></personList>`,
        },
      }),
    );
    expect(
      document.notes.map(({ author, date, blocks }) => [author, date, blockText(blocks)]),
    ).toEqual([
      ["Jan", "2026-01-02T03:04:05.00", "first"],
      ["Jan", undefined, "reply"],
      ["Ola", undefined, "legacy only"],
    ]);
    const [first, second] = tables(document.pages[0]!.blocks);
    expect(first!.rows[0]!.cells[0]!.blocks).toMatchObject([
      { content: [{ text: "x" }, { note: "comment-1-1" }, { note: "comment-1-2" }] },
    ]);
    expect(second!.caption).toEqual([{ type: "text", text: "C3:C3" }]);
  });

  it("keeps print headers that say something", () => {
    const xml = `${sheetData([["x"]])}<headerFooter>
      <oddHeader>&amp;L&amp;"Arial,Bold"&amp;12Quarterly &amp;&amp; more&amp;C&amp;A</oddHeader>
      <oddFooter>&amp;CPage &amp;P of &amp;N&amp;R Confidential - &amp;D</oddFooter></headerFooter>`;
    const document = oneSheet(xml);
    expect(blockText(document.header ?? [])).toBe("Quarterly & more");
    expect(blockText(document.footer ?? [])).toBe("Confidential");
  });
});

describe("xlsx number formats and limits", () => {
  it("puts text through the text section of its format", () => {
    const cell = (style: number, text: string): string =>
      `<c t="inlineStr" s="${style}"><is><t>${text}</t></is></c>`;
    const xml = `<sheetData><row>${cell(1, "Bob")}${cell(2, "hey")}${cell(3, "secret")}${cell(4, "5")}
      </row></sheetData>`;
    const formats = ['"Mr. "@', '0;0;0;"note: "@', ";;;", '#,##0 "szt."'];
    const document = oneSheet(xml, { formats });
    expect(textOf(document)).toBe("Mr. Bob\tnote: hey\t\t5");
    expect(losses(document)).toEqual(["1 hidden passage left out on sheet 1"]);
  });

  it("gives a comment the same id whatever sheets are read", () => {
    const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const comments = `<comments xmlns="${main}"><commentList>
      <comment ref="A1"><text><t>note</t></text></comment></commentList></comments>`;
    const sheet = (name: string, at: number) => ({
      name,
      xml: sheetData([["x"]]),
      links: [["rId1", "comments", `../comments${at}.xml`] as const],
    });
    const book = xlsxOf({
      sheets: [sheet("One", 1), sheet("Two", 2)],
      parts: { "xl/comments1.xml": comments, "xl/comments2.xml": comments },
    });
    expect(read(book).notes.map(({ id }) => id)).toEqual(["comment-1-1", "comment-2-1"]);
    expect(read(book, { pages: "2" }).notes.map(({ id }) => id)).toEqual(["comment-2-1"]);
  });

  it("charges a shared string of many runs each time it is shown", () => {
    const runs = "<r><t>a</t></r><r><rPr><b/></rPr><t>b</t></r>".repeat(1000);
    const xml = `<sheetData>${'<row><c t="s"><v>0</v></c></row>'.repeat(100)}</sheetData>`;
    const book = xlsxOf({ sheets: [{ name: "One", xml }], shared: [runs] });
    expect(() => read(book, { maxBytes: 1_000_000 })).toThrow(LimitError);
  });

  it("leaves out sheets past ten thousand and says so", () => {
    const list = Array.from({ length: 10_001 }, (_, at) => `<sheet name="s${at}"/>`).join("");
    const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const book = xlsxOf({
      sheets: [{ name: "One", xml: "" }],
      parts: { "xl/workbook.xml": `<workbook xmlns="${main}"><sheets>${list}</sheets></workbook>` },
    });
    const { metadata, losses: lost } = inspect(book);
    expect(metadata.pages).toBe(10_000);
    expect(lost.map(({ kind }) => kind)).toEqual(["damaged"]);
  });
});

describe("xlsx drawings and extras", () => {
  const anchor = (row: number, shape: string): string =>
    `<xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:row>${row}</xdr:row></xdr:from>${shape}</xdr:twoCellAnchor>`;
  const drawing = drawingOf(
    anchor(
      9,
      `<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="1" name="t"/></xdr:nvSpPr><xdr:txBody>
        <a:p><a:r><a:rPr b="1"/><a:t>boxed</a:t></a:r></a:p></xdr:txBody></xdr:sp>`,
    ) +
      anchor(
        1,
        `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="p" descr="A red box"/></xdr:nvPicPr>
          <xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic>`,
      ) +
      anchor(
        20,
        `<xdr:graphicFrame><a:graphic><a:graphicData><c:chart r:id="rId2"/></a:graphicData></a:graphic></xdr:graphicFrame>`,
      ) +
      anchor(30, "<xdr:cxnSp/>"),
  );
  const chart = `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart>
    <c:plotArea><c:barChart><c:ser><c:cat><c:numRef><c:numCache><c:formatCode>yyyy-mm-dd</c:formatCode>
    <c:pt idx="0"><c:v>45000</c:v></c:pt></c:numCache></c:numRef></c:cat>
    <c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>7</c:v></c:pt></c:numCache></c:numRef></c:val>
    </c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`;
  const book = xlsxOf({
    sheets: [
      {
        name: "One",
        xml: `${sheetData([["x"]])}<drawing r:id="rId1"/>`,
        links: [["rId1", "drawing", "../drawings/drawing1.xml"]],
      },
    ],
    parts: {
      "xl/drawings/drawing1.xml": drawing,
      "xl/drawings/_rels/drawing1.xml.rels": relationships([
        ["rId1", "image", "../media/image1.png"],
        ["rId2", "chart", "../charts/chart1.xml"],
      ]),
      "xl/media/image1.png": "png",
      "xl/charts/chart1.xml": chart,
      "xl/vbaProject.bin": "vba",
    },
  });

  it("puts pictures, text boxes and charts after the cells, top to bottom", () => {
    const document = read(book);
    expect(document.pages[0]!.blocks.slice(1)).toMatchObject([
      { content: [{ type: "image", attachment: "image1.png", alt: "A red box" }] },
      { content: [{ type: "text", text: "boxed", marks: ["bold"] }] },
      { type: "table" },
    ]);
    expect(blockText(document.pages[0]!.blocks.slice(3))).toBe("\tSeries 1\n2023-03-15\t7");
    expect(losses(document)).toEqual(["macros left out", "1 drawing left out on sheet 1"]);
  });

  it("says when a chart is too long to keep whole", () => {
    const points = Array.from({ length: 1001 }, (_, at) => `<c:pt idx="${at}"><c:v>1</c:v></c:pt>`);
    const long = chart.replace(
      /<c:val>.*<\/c:val>/su,
      `<c:val><c:numLit>${points.join("")}</c:numLit></c:val>`,
    );
    const document = read(
      xlsxOf({
        sheets: [
          {
            name: "One",
            xml: `${sheetData([["x"]])}<drawing r:id="rId1"/>`,
            links: [["rId1", "drawing", "../drawings/drawing1.xml"]],
          },
        ],
        parts: {
          "xl/drawings/drawing1.xml": drawing,
          "xl/drawings/_rels/drawing1.xml.rels": relationships([
            ["rId2", "chart", "../charts/chart1.xml"],
          ]),
          "xl/charts/chart1.xml": long,
        },
      }),
    );
    expect(document.losses.map(({ kind }) => kind)).toContain("truncated");
  });

  it("says when a sheet's drawing is missing", () => {
    const document = read(
      xlsxOf({
        sheets: [
          {
            name: "One",
            xml: `${sheetData([["x"]])}<drawing r:id="rId1"/>`,
            links: [["rId1", "drawing", "../drawings/gone.xml"]],
          },
        ],
      }),
    );
    expect(document.losses.map(({ kind }) => kind)).toEqual(["damaged"]);
  });

  it("gives what a cut off sheet still holds", () => {
    const document = oneSheet(
      '<sheetData><row><c><v>1</v></c></row><row><c><v>2</v></c></row><row><c t="inline',
    );
    expect(textOf(document)).toBe("1\n2");
    expect(document.losses.map(({ kind }) => kind)).toEqual(["damaged"]);
  });

  it("cuts a sheet at a million cells and counts the rows left out", { timeout: 60_000 }, () => {
    const row = `<row>${"<c><v>1</v></c>".repeat(1000)}</row>`;
    const document = oneSheet(`<sheetData>${row.repeat(1003)}</sheetData>`);
    expect(tables(document.pages[0]!.blocks)[0]!.rows).toHaveLength(1000);
    expect(losses(document)).toEqual(["3 items past the limit left out on sheet 1: rows"]);
  });
});
