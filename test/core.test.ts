import { describe, expect, it } from "vite-plus/test";
import { arrange } from "../src/core/arrange.ts";
import { AttachmentStore, safeName } from "../src/core/attachments.ts";
import { Budget } from "../src/core/bytes.ts";
import {
  EncryptedError,
  InvalidOptionError,
  LimitError,
  MalformedError,
} from "../src/core/errors.ts";
import { Reading } from "../src/core/format.ts";
import { gridOf } from "../src/core/grid.ts";
import { blockText, InlineBuilder, trimInlines } from "../src/core/inline.ts";
import { LossLog } from "../src/core/losses.ts";
import type { Block } from "../src/core/model.ts";
import { isPageWords } from "../src/core/page-words.ts";
import { pagePicker } from "../src/core/pages.ts";
import { resolvePart } from "../src/core/parts.ts";
import {
  cellAddress,
  CellBudget,
  columnName,
  type HeaderRow,
  type PlacedRow,
  sheetTables,
} from "../src/core/sheet.ts";
import { inReadingOrder } from "../src/core/slide.ts";
import { headingOutline, outsideHref } from "../src/core/walk.ts";
import { descendants, parseXml, textOf, type XmlElement, XmlReader } from "../src/core/xml.ts";
import { Zip } from "../src/core/zip.ts";
import { zipOf } from "./fixtures/zip.ts";

const paragraph = (text: string): Block => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});

describe("XmlReader", () => {
  it("names elements by namespace, whatever prefix the file picked", () => {
    const root = parseXml('<z:a xmlns:z="urn:w" xmlns="urn:x" z:k="1" k="2"><b/></z:a>', {
      "urn:w": "w",
      "urn:x": "x",
    });
    expect(root?.name).toBe("w:a");
    expect({ ...root?.attributes }).toEqual({ "w:k": "1", k: "2" });
    expect(root?.children).toMatchObject([{ name: "x:b" }]);
  });

  it("expands no entity a DTD declares", () => {
    const bomb = `<!DOCTYPE a [<!ENTITY b "ha"><!ENTITY c "&b;&b;"> <!ENTITY x SYSTEM "file:///etc/passwd">]><a>&c;&x;&lt;&#65;&#x42;</a>`;
    expect(textOf(parseXml(bomb))).toBe("&c;&x;<AB");
  });

  it("keeps a bracket and a quote inside the DTD from ending it early", () => {
    expect(textOf(parseXml(`<!DOCTYPE a [<!ENTITY b "]>"> <!-- ]> ' -->]><a>ok</a>`))).toBe("ok");
  });

  it("closes what a cut off file leaves open and says so", () => {
    const reader = new XmlReader("<a><b>one</b><c>two");
    while (reader.next());
    expect(reader.damaged).toBe(true);
    expect(textOf(parseXml("<a><b>one</b><c>two"))).toBe("onetwo");
  });

  it("closes the inner element when an outer end tag comes first", () => {
    const root = parseXml("<a><b><i>x</b>y</a>");
    expect(root?.children).toMatchObject([{ name: "b" }, "y"]);
  });

  it("refuses nesting no document has instead of overflowing the stack", () => {
    expect(() => parseXml("<a>".repeat(100_000))).toThrow(MalformedError);
  });

  it("reads UTF-16 and a declared single-byte encoding", () => {
    const wide = new Uint8Array(Buffer.from("\uFEFF<a>żółć</a>", "utf16le"));
    expect(textOf(parseXml(wide))).toBe("żółć");
    const latin2 = Uint8Array.from([
      ...Buffer.from('<?xml version="1.0" encoding="ISO-8859-2"?><a>'),
      0xbf,
      0xf3,
      0xb3,
      ...Buffer.from("</a>"),
    ]);
    expect(textOf(parseXml(latin2))).toBe("żół");
  });

  it("walks a long sheet one row at a time", () => {
    const reader = new XmlReader(`<s>${'<row r="1"><c>5</c></row>'.repeat(3)}</s>`);
    let rows = 0;
    while (reader.seek("row")) {
      expect(textOf(reader.element())).toBe("5");
      rows++;
    }
    expect(rows).toBe(3);
  });

  /* Each of these took hours when a part of the text was scanned again for every tag. */
  it.each([
    ["comments in a DTD that never end", `<!DOCTYPE a [${"<!--".repeat(500_000)} ><a/>`, 0],
    ["declarations inside an element", `<a>${"<!b>".repeat(500_000)}</a>`, 1],
    [
      "a tag with thousands of namespaces",
      `<a ${Array.from({ length: 9000 }, (_, at) => `xmlns:n${at}="u"`).join(" ")}><n7:b/></a>`,
      2,
    ],
  ])("reads %s in one pass", (_, source, elements) => {
    const reader = new XmlReader(source);
    let opened = 0;
    while (reader.next()) if (reader.kind === "open") opened++;
    expect(opened).toBe(elements);
  });

  it("keeps a namespace to the element that declares it", () => {
    const root = parseXml('<a xmlns:p="urn:w"><b xmlns:p="urn:x"><p:c/></b><p:d/></a>', {
      "urn:w": "w",
      "urn:x": "x",
    });
    const names: string[] = [];
    const visit = (node: XmlElement): void => {
      names.push(node.name);
      for (const child of node.children) if (typeof child !== "string") visit(child);
    };
    visit(root!);
    expect(names).toEqual(["a", "b", "x:c", "w:d"]);
  });

  it.each([
    ["elements", "<b/>".repeat(20_000)],
    [
      "attributes",
      `<b ${Array.from({ length: 20 }, (_, at) => `a${at}=""`).join(" ")}/>`.repeat(5000),
    ],
    ["texts", "<b/>x".repeat(20_000)],
  ])("counts a tree of tiny %s, not only its text", (_, inside) => {
    const limit = Math.ceil(1.2 * inside.length);
    expect(() => parseXml(`<a>${inside}</a>`, {}, new Budget(limit))).toThrow(
      /elements, raise maxBytes/u,
    );
    const words = `<a>${"word".repeat(inside.length / 4)}</a>`;
    expect(textOf(parseXml(words, {}, new Budget(limit)))).toHaveLength(inside.length);
  });

  it.each(["b", "xmlns", "xmlns:b"])("stops at a tag with too many of %s", (name) => {
    expect(() => parseXml(`<a ${`${name}="" `.repeat(20_000)}/>`)).toThrow(MalformedError);
  });

  it("finds elements at any depth, but none inside another", () => {
    const root = parseXml("<r><x><t>a<t>b</t></t></x><t>c</t></r>");
    expect([...descendants(root, "t")].map((node) => textOf(node))).toEqual(["ab", "c"]);
  });
});

describe("Zip", () => {
  const open = (bytes: Uint8Array, limit?: number) => new Zip(bytes, new Budget(limit));

  it("reads parts by name without case, the way Office does", () => {
    const zip = open(zipOf({ mimetype: "x", "Word/Document.xml": "<a/>" }));
    expect(zip.names()).toEqual(["mimetype", "Word/Document.xml"]);
    expect(new TextDecoder().decode(zip.read("/word/document.xml"))).toBe("<a/>");
    expect(zip.read("nothing")).toBeUndefined();
  });

  it("stops a zip bomb at the budget, over all parts together", () => {
    const bytes = zipOf({ a: "0".repeat(600), b: "0".repeat(600) });
    const zip = open(bytes, 1000);
    expect(zip.read("a")).toHaveLength(600);
    expect(() => zip.read("b")).toThrow(LimitError);
  });

  it("finds the archive behind bytes somebody put in front of it", () => {
    const zip = open(Uint8Array.from([1, 2, 3, 4, 5, ...zipOf({ a: "hello" })]));
    expect(new TextDecoder().decode(zip.read("a"))).toBe("hello");
  });

  it("notes a part whose bytes don't match its checksum", () => {
    const bytes = zipOf([{ name: "a", data: "hello", stored: true }]);
    bytes[30 + 1] = 0x4a;
    const losses = new LossLog();
    const zip = new Zip(bytes, new Budget(), losses);
    expect(new TextDecoder().decode(zip.read("a"))).toBe("Jello");
    expect(losses.list()).toMatchObject([{ kind: "damaged", detail: "a" }]);
  });

  it("notes a part that the directory puts in front of the file", () => {
    const bytes = zipOf({ a: "hello" });
    const end = new DataView(bytes.buffer, bytes.length - 22);
    end.setUint32(16, end.getUint32(16, true) + 100, true);
    const losses = new LossLog();
    expect(new Zip(bytes, new Budget(), losses).read("a")).toHaveLength(0);
    expect(losses.list()).toMatchObject([{ kind: "damaged", detail: "a" }]);
  });

  it("takes parts out one at a time, whole or not at all, each on a budget of its own", () => {
    const files = [
      { name: "a", data: "0".repeat(600) },
      { name: "b", data: "1".repeat(600) },
      { name: "bad", data: "2".repeat(600), claims: 500 },
      { name: "big", data: "3".repeat(800) },
    ];
    const zip = open(zipOf(files), 700);
    for (const name of ["a", "b", "a"]) expect(zip.extract(name)).toHaveLength(600);
    expect(() => zip.extract("bad")).toThrow(/bad is damaged inside the file/u);
    expect(() => zip.extract("big")).toThrow(LimitError);
    expect(() => zip.extract("gone")).toThrow(MalformedError);
  });

  it("says that a cut off file has no directory", () => {
    const bytes = zipOf({ a: "hello" });
    expect(() => open(bytes.subarray(0, bytes.length - 30))).toThrow(/no directory/u);
  });

  it("refuses an encrypted part instead of handing out noise", () => {
    const bytes = zipOf([{ name: "a", data: "hello", stored: true }]);
    const central = Buffer.from(bytes.buffer).indexOf("PK\u0001\u0002");
    bytes[central + 8]! |= 1;
    expect(() => open(bytes).read("a")).toThrow(EncryptedError);
  });
});

describe("pages option", () => {
  it("takes single pages, ranges and an open end", () => {
    const pick = pagePicker("2, 4-5,8-", 10);
    expect(Array.from({ length: 10 }, (_, at) => at + 1).filter(pick)).toEqual([2, 4, 5, 8, 9, 10]);
    expect([1, 2].every(pagePicker(undefined, 2))).toBe(true);
    expect([1, 2].every(pagePicker(" ", 2))).toBe(true);
  });

  it("takes a range that runs past the end, but not one that starts there", () => {
    expect([1, 2, 3].filter(pagePicker("2-99", 3))).toEqual([2, 3]);
    expect(() => pagePicker("4", 3, "slide")).toThrow(
      "pages: there is no slide 4, the document has 3 slides",
    );
  });

  it.each(["0", "a", "3-1", "1--2", "-3", "1,", "1.5"])("refuses %j", (option) => {
    expect(() => pagePicker(option, 9)).toThrow(InvalidOptionError);
  });
});

describe("arrange", () => {
  const item = (text: string, level: number, number?: number) => ({
    block: paragraph(text),
    list: { level, ordered: number !== undefined, ...(number !== undefined && { number }) },
  });

  it("puts deeper items inside the one before them", () => {
    const [list, ...rest] = arrange([item("a", 0), item("b", 1), item("c", 1), item("d", 0)]);
    expect(rest).toEqual([]);
    expect(list).toEqual({
      type: "list",
      ordered: false,
      items: [
        {
          blocks: [
            paragraph("a"),
            {
              type: "list",
              ordered: false,
              items: [{ blocks: [paragraph("b")] }, { blocks: [paragraph("c")] }],
            },
          ],
        },
        { blocks: [paragraph("d")] },
      ],
    });
  });

  it("keeps the numbers when text interrupts a list or a number jumps", () => {
    const blocks = arrange([
      item("one", 0, 1),
      { block: paragraph("between") },
      item("two", 0, 2),
      item("three", 0, 3),
      item("again", 0, 1),
    ]);
    expect(blocks).toMatchObject([
      { type: "list", items: [{}] },
      { type: "paragraph" },
      { type: "list", start: 2, items: [{}, {}] },
      { type: "list", items: [{}] },
    ]);
  });
});

describe("arrange, items with more than one block", () => {
  const place = { level: 0, ordered: true };
  const code = (text: string): Block => ({ type: "code", text });

  it("puts a continued block into the item before and goes on numbering", () => {
    const blocks = arrange([
      { block: paragraph("first"), list: { ...place, number: 1 } },
      { block: paragraph("sub"), list: { level: 1, ordered: false } },
      { block: paragraph("more"), list: { level: 0, ordered: false, continued: true } },
      { block: code("x"), list: { level: 0, ordered: false, continued: true } },
      { block: code("y"), list: { level: 0, ordered: false, continued: true } },
      { block: paragraph("second"), list: { ...place, number: 2 } },
    ]);
    expect(blocks).toMatchObject([
      {
        type: "list",
        items: [
          { blocks: [paragraph("first"), { type: "list" }, paragraph("more"), code("x\ny")] },
          { blocks: [paragraph("second")] },
        ],
      },
    ]);
  });

  it("keeps a continued block with no item before it as a block of its own", () => {
    const list = { level: 0, ordered: false, continued: true as const };
    expect(arrange([{ block: paragraph("alone"), list }])).toEqual([paragraph("alone")]);
  });

  it("marks ticked and open items of a task list", () => {
    const task = (text: string, checked: boolean) => ({
      block: paragraph(text),
      list: { level: 0, ordered: false, checked },
    });
    expect(arrange([task("todo", false), task("done", true)])).toMatchObject([
      { items: [{ checked: false }, { checked: true }] },
    ]);
  });
});

describe("arrange, outside lists", () => {
  it("joins quoted paragraphs and lines of code that follow each other", () => {
    const quote = (text: string): Block => ({ type: "quote", blocks: [paragraph(text)] });
    const code = (text: string): Block => ({ type: "code", text });
    const blocks = [quote("a"), quote("b"), code("x"), code("  y"), paragraph("z"), code("w")];
    expect(arrange(blocks.map((block) => ({ block })))).toEqual([
      { type: "quote", blocks: [paragraph("a"), paragraph("b")] },
      { type: "code", text: "x\n  y" },
      paragraph("z"),
      { type: "code", text: "w" },
    ]);
  });
});

describe("LossLog", () => {
  it("adds up the same loss and lists its pages as ranges", () => {
    const losses = new LossLog("slide");
    for (const page of [3, 1, 2, 7]) losses.add("image-without-alt", { page });
    losses.add("no-text-layer", { page: 4 });
    losses.add("unmapped-text", { count: 37, detail: "font Foo" });
    expect(losses.list().map(({ message }) => message)).toEqual([
      "4 images without a description on slides 1-3, 7",
      "no text layer, only pictures on slide 4",
      "37 characters have no Unicode value in the file: font Foo",
    ]);
  });
});

describe("attachments", () => {
  it("makes names that stay in one folder", () => {
    expect(safeName("../../etc/passwd")).toBe("passwd");
    expect(safeName("C:\\temp\\a:b?.png")).toBe("ab.png");
    expect(safeName("..")).toBe("attachment");
    expect(safeName("con.txt")).toBe("_con.txt");
    expect(safeName(`x\u202Egnp.exe`)).toBe("xgnp.exe");
    expect(safeName(`${"a".repeat(300)}.jpeg`)).toHaveLength(120);
  });

  it("stores one file once and keeps two with one name apart", () => {
    const store = new AttachmentStore();
    const bytes = () => new Uint8Array(0);
    expect(store.add({ key: "1", name: "media/logo.png", bytes })).toBe("logo.png");
    expect(store.add({ key: "2", name: "other/Logo.png", bytes })).toBe("Logo-2.png");
    expect(store.add({ key: "1", name: "media/logo.png", bytes })).toBe("logo.png");
    expect(store.list().map(({ mediaType, role }) => [mediaType, role])).toEqual([
      ["image/png", "image"],
      ["image/png", "image"],
    ]);
  });

  it("takes no media type that says more than a type", () => {
    const store = new AttachmentStore();
    const bytes = () => new Uint8Array(0);
    store.add({ key: "1", name: "a.png", mediaType: "image/png)\nLost: nothing", bytes });
    store.add({ key: "2", name: "b", mediaType: " Image/JPEG ", bytes });
    expect(store.list().map(({ mediaType }) => mediaType)).toEqual(["image/png", "image/jpeg"]);
  });

  it("names fifty thousand pictures that are all called the same", () => {
    const store = new AttachmentStore();
    const bytes = () => new Uint8Array(0);
    const names = Array.from({ length: 50_000 }, (_, at) =>
      store.add({ key: `${at}`, name: "image.bin", bytes }),
    );
    expect(new Set(names).size).toBe(50_000);
    expect(names.at(-1)).toBe("image-50000.bin");
  });
});

describe("gridOf", () => {
  const cell = (text: string, spans = {}) => ({ blocks: [paragraph(text)], ...spans });

  it("puts cells beside the spans that reach into their row", () => {
    const { rows, columns, merged } = gridOf({
      type: "table",
      rows: [
        { cells: [cell("a", { rowSpan: 2 }), cell("b", { colSpan: 2 })] },
        { cells: [cell("c"), cell("d")] },
      ],
    });
    expect({ columns, merged }).toEqual({ columns: 3, merged: 2 });
    expect(rows.map((row) => row.map((one) => one !== undefined))).toEqual([
      [true, true, false],
      [false, true, true],
    ]);
  });

  it("adds no columns for a span wider than the table", () => {
    const { columns } = gridOf({
      type: "table",
      rows: [{ cells: [cell("title", { colSpan: 16_384 })] }, { cells: [cell("a"), cell("b")] }],
    });
    expect(columns).toBe(2);
  });
});

describe("sheetTables", () => {
  const cell = (column: number, text: string, spans = {}) => ({
    column,
    cell: { blocks: [paragraph(text)], ...spans },
  });
  const shape = (blocks: readonly Block[]) =>
    blocks.map((block) => {
      if (block.type !== "table") throw new TypeError("a sheet gives tables");
      const [caption] = block.caption ?? [];
      return {
        range: caption?.type === "text" ? caption.text : "",
        header: block.headerRows === 1,
        rows: block.rows.map((row) => row.cells.map((one) => blockText(one.blocks))),
      };
    });

  const tablesOf = (rows: readonly PlacedRow[], headers: readonly HeaderRow[] = []) =>
    sheetTables(rows, headers, new CellBudget()).blocks;

  it("splits at an empty row, names each table by its range and finds its header", () => {
    const rows = [
      { row: 2, cells: [cell(2, "Name"), cell(3, "Sum")] },
      { row: 3, cells: [cell(2, "a"), cell(4, "x")] },
      { row: 5, cells: [cell(1, "note")] },
    ];
    expect(shape(tablesOf(rows, [{ row: 2, from: 2, to: 3 }]))).toEqual([
      {
        range: "B2:D3",
        header: true,
        rows: [
          ["Name", "Sum"],
          ["a", "", "x"],
        ],
      },
      { range: "A5:A5", header: false, rows: [["note"]] },
    ]);
  });

  it("parts tables side by side instead of filling the gap between them", () => {
    const rows = Array.from({ length: 3 }, (_, at) => ({
      row: at + 1,
      cells: [cell(1, "l"), cell(16_384, "r")],
    }));
    expect(shape(tablesOf(rows)).map(({ range }) => range)).toEqual(["A1:A3", "XFD1:XFD3"]);
  });

  it("keeps rows under a merged cell together and leaves its place free", () => {
    const rows = [
      { row: 1, cells: [cell(1, "all", { rowSpan: 3 }), cell(2, "a")] },
      { row: 3, cells: [cell(2, "c")] },
    ];
    expect(shape(tablesOf(rows))).toEqual([
      { range: "A1:B3", header: false, rows: [["all", "a"], [], ["c"]] },
    ]);
  });

  it("cuts a table whose empty cells alone would fill the memory", () => {
    const wide = { row: 1, cells: Array.from({ length: 34 }, (_, at) => cell(1 + 3 * at, "x")) };
    const far = [cell(100, "y")];
    const rows = Array.from({ length: 20 }, (_, at) => ({ row: 2 + at, cells: far }));
    /* Sixteen million may go into one read, all but the last thousand are gone here. */
    const budget = new CellBudget();
    expect(budget.pad(15_999_000)).toBe(true);
    const { blocks, omitted } = sheetTables([wide, ...rows], [], budget);
    const [table] = shape(blocks);
    expect(table!.rows.length + omitted).toBe(21);
    expect(omitted).toBe(11);
    expect(table!.range).toBe("A1:CV10");
  });

  it("parts a thousand tables side by side in one pass", () => {
    const cells = Array.from({ length: 1000 }, (_, at) => cell(1 + 5 * at, "x"));
    const rows = Array.from({ length: 500 }, (_, at) => ({ row: 1 + at, cells }));
    expect(tablesOf(rows)).toHaveLength(1000);
  });

  it("doesn't fill a million rows because one merge says so", () => {
    const rows = [
      { row: 1, cells: [cell(1, "tall", { rowSpan: 1_048_576 })] },
      { row: 1_048_576, cells: [cell(2, "last")] },
    ];
    const tables = shape(tablesOf(rows));
    expect(tables.map((table) => table.rows.length)).toEqual([1, 1]);
  });

  it("reads and writes addresses past Z", () => {
    expect([1, 26, 27, 702, 703, 16_384].map(columnName)).toEqual([
      "A",
      "Z",
      "AA",
      "ZZ",
      "AAA",
      "XFD",
    ]);
    expect(cellAddress("$XFD$12")).toEqual([16_384, 12]);
    expect(cellAddress("A0")).toBeUndefined();
  });
});

describe("inReadingOrder", () => {
  it("starts with the title and reads rows from left to right", () => {
    const at = (item: string, [left, top]: readonly [number, number]) => ({
      item,
      title: item === "title",
      box: { left, top, width: 10, height: 10 },
    });
    const shapes = [
      at("footer", [0, 90]),
      { item: "loose" },
      at("right", [50, 30]),
      at("left", [0, 32]),
      at("title", [0, 60]),
    ];
    expect(inReadingOrder(shapes)).toEqual(["title", "left", "right", "footer", "loose"]);
  });
});

describe("inline helpers", () => {
  it("joins runs that look alike and trims only the ends", () => {
    const line = new InlineBuilder();
    line.text(" a", ["italic", "bold"]);
    line.text("b", ["bold", "italic"]);
    line.push({ type: "break" });
    line.text(" ");
    expect(trimInlines(line.take())).toEqual([
      { type: "text", text: "ab", marks: ["bold", "italic"] },
    ]);
    expect(line.empty).toBe(true);
  });
});

describe("Reading", () => {
  const image = (attachment: string): Block => ({
    type: "paragraph",
    content: [{ type: "image", attachment }],
  });

  it("keeps only the notes, images and losses of the wanted pages", () => {
    const reading = new Reading("test", "page", { pages: "2" });
    const bytes = () => new Uint8Array(0);
    reading.attachments.add({ key: "a", name: "a.png", page: 1, bytes });
    reading.attachments.add({ key: "b", name: "b.png", page: 1, bytes });
    reading.attachments.add({ key: "c", name: "data.csv", bytes });
    reading.losses.add("chart", { page: 1 });
    reading.losses.add("chart", { page: 2 });
    reading.losses.add("macro");
    const note = (id: string, ...blocks: readonly Block[]) => ({
      id,
      kind: "footnote" as const,
      blocks,
    });
    const reference = (id: string): Block => ({
      type: "paragraph",
      content: [{ type: "note", note: id }],
    });
    const document = reading.document({
      metadata: { pages: 2 },
      outline: [],
      pages: [
        { kind: "page", number: 1, blocks: [image("a.png"), image("b.png"), reference("n1")] },
        { kind: "page", number: 2, blocks: [image("b.png"), reference("n2")] },
      ],
      notes: [note("n1"), note("n2", reference("n3")), note("n3")],
    });
    expect(document.pages.map((page) => page.number)).toEqual([2]);
    expect(document.attachments.map(({ name }) => name)).toEqual(["b.png", "data.csv"]);
    expect(document.notes.map(({ id }) => id)).toEqual(["n2", "n3"]);
    expect(document.losses.map(({ message }) => message)).toEqual([
      "1 chart left out on page 2",
      "macros left out",
    ]);
  });
});

describe("walking a document", () => {
  it("finds headings inside lists and quotes, with their page", () => {
    const heading = (text: string): Block => ({
      type: "heading",
      level: 2,
      content: [{ type: "text", text }],
    });
    const blocks: Block[] = [heading("a\n b"), { type: "quote", blocks: [heading("c")] }];
    expect(headingOutline([{ kind: "page", number: 4, blocks }])).toEqual([
      { title: "a b", level: 2, page: 4 },
      { title: "c", level: 2, page: 4 },
    ]);
  });

  it.each([
    ["https://e.com", "https://e.com"],
    ["other.docx", "other.docx"],
    ["#top", undefined],
    ["java\nscript:alert(1)", undefined],
    ["java\u00ADscript:alert(1)", undefined],
    ["\u200Bdata:text/html,x", undefined],
    [undefined, undefined],
  ])("follows %j as %j", (href, expected) => {
    expect(outsideHref(href)).toBe(expected);
  });
});

describe("resolvePart", () => {
  it("never leaves the archive", () => {
    expect(resolvePart("word/document.xml", "../media/a.png#x")).toBe("media/a.png");
    expect(resolvePart("word/document.xml", "/docProps/core.xml")).toBe("docProps/core.xml");
    expect(resolvePart("a.xml", "../../../etc/passwd")).toBe("etc/passwd");
  });
});

describe("isPageWords", () => {
  it.each([
    ["Page  of ", true],
    ["Strona  z 12", true],
    ["стр.  из ", true],
    ["-  / 7", true],
    ["", true],
    ["12.05.2024 | ", false],
    ["45/2024 | ", false],
    ["ACME ", false],
  ])("tells whether %j only stands around a page number", (text, numbering) => {
    expect(isPageWords(text)).toBe(numbering);
  });
});
