import { describe, expect, it } from "vite-plus/test";

import { blockText } from "../src/core/inline.ts";
import type { Table } from "../src/core/model.ts";
import { inspect, read } from "../src/ods.ts";
import { cell, ods, type OdfParts, row } from "./fixtures/odf.ts";

function sheet(rows: string, name = "S", attributes = ""): string {
  return `<table:table table:name="${name}"${attributes}>${rows}</table:table>`;
}

function tables(rows: string, parts?: OdfParts): Table[] {
  return read(ods(sheet(rows), parts)).pages[0]!.blocks.filter((block) => block.type === "table");
}

/* Each row as its cell texts. */
function grid(table: Table): string[][] {
  return table.rows.map(({ cells }) => cells.map(({ blocks }) => blockText(blocks)));
}

describe("ods cells", () => {
  it("shows the text the program showed, not the raw value", () => {
    const rows = row(
      `<table:table-cell office:value-type="percentage" office:value="0.5"><text:p>50%</text:p></table:table-cell>`,
      `<table:table-cell office:value-type="float" office:value="3"/>`,
    );
    expect(grid(tables(rows)[0]!)).toEqual([["50%", "3"]]);
  });

  it("repeats cells and rows with content, never the empty million LibreOffice writes", () => {
    const rows = `<table:table-row table:number-rows-repeated="2">
        <table:table-cell table:number-columns-repeated="3" office:value-type="string"><text:p>x</text:p></table:table-cell>
        <table:table-cell table:number-columns-repeated="16000"/></table:table-row>
      <table:table-row table:number-rows-repeated="1048000">
        <table:table-cell table:number-columns-repeated="16384"/></table:table-row>`;
    const [table] = tables(rows);
    expect(grid(table!)).toEqual([
      ["x", "x", "x"],
      ["x", "x", "x"],
    ]);
    expect(table!.caption).toEqual([{ type: "text", text: "A1:C2" }]);
  });

  it("cuts a sheet that repeats past the cell limit", () => {
    const rows = `<table:table-row table:number-rows-repeated="1048576">
      <table:table-cell table:number-columns-repeated="16384" office:value-type="string"><text:p>x</text:p></table:table-cell>
      </table:table-row>`;
    const document = read(ods(sheet(rows)));
    const [table] = document.pages[0]!.blocks;
    expect(table?.type === "table" && table.rows.length).toBe(61);
    expect(document.losses).toMatchObject([{ kind: "truncated", count: 1048576 - 61 }]);
  });

  it("keeps merged cells, links and comments", () => {
    const rows = row(
      `<table:table-cell table:number-columns-spanned="2" office:value-type="string">
        <office:annotation><dc:creator>Dana</dc:creator><text:p>Check</text:p></office:annotation>
        <text:p><text:a xlink:href="https://example.org/">link</text:a></text:p></table:table-cell>`,
      "<table:covered-table-cell/>",
      cell("end"),
    );
    const document = read(ods(sheet(rows)));
    expect(document.pages[0]!.blocks).toMatchObject([
      {
        rows: [
          {
            cells: [
              {
                colSpan: 2,
                blocks: [{ content: [{ type: "link" }, { type: "note", note: "comment-1-1" }] }],
              },
              {},
            ],
          },
        ],
      },
    ]);
    expect(document.notes).toMatchObject([{ author: "Dana" }]);
  });

  it("gives a comment the same id whichever sheets are read", () => {
    const commented = (name: string): string =>
      sheet(
        row(
          `<table:table-cell><office:annotation><text:p>${name}</text:p></office:annotation></table:table-cell>`,
        ),
        name,
      );
    const bytes = ods(commented("A") + commented("B"));
    expect(read(bytes, { pages: "2" }).notes).toEqual([read(bytes).notes[1]]);
  });

  it("shows a formula without a saved result, with a loss", () => {
    const rows = row(
      cell("a"),
      `<table:table-cell table:formula="of:=SUM([.A1:.A2])"/>`,
      `<table:table-cell table:formula="of:=&quot;&quot;"><text:p/></table:table-cell>`,
    );
    const document = read(ods(sheet(rows)));
    expect(blockText(document.pages[0]!.blocks)).toContain("=SUM(A1:A2)");
    expect(document.losses).toMatchObject([{ kind: "formula", count: 1 }]);
  });

  it("names the columns from header rows and database ranges", () => {
    const rows = `<table:table-header-rows>${row(cell("Name"))}</table:table-header-rows>${row(cell("a"))}`;
    expect(tables(rows)[0]!.headerRows).toBe(1);
    const ranged = `${sheet(row(cell("k")) + row(cell("v")), "My Sheet")}
      <table:database-ranges><table:database-range table:target-range-address="'My Sheet'.A1:'My Sheet'.A2"/>
      </table:database-ranges>`;
    expect(read(ods(ranged)).pages[0]!.blocks).toMatchObject([{ headerRows: 1 }]);
  });
});

describe("ods sheets", () => {
  const automatic = `<style:style style:name="off" style:family="table">
    <style:table-properties table:display="false"/></style:style>`;
  const book =
    sheet(row(cell("one")), "First") +
    sheet(row(cell("two")), "Hidden", ' table:style-name="off"') +
    sheet("", "Empty");

  it("marks hidden sheets and lists every sheet while reading only those asked", () => {
    const document = read(ods(book, { automatic }), { pages: "2" });
    expect(document.pages).toMatchObject([{ number: 2, title: "Hidden", hidden: true }]);
    expect(document.outline.map((entry) => entry.title)).toEqual(["First", "Hidden", "Empty"]);
    expect(document.metadata.pages).toBe(3);
  });

  it("links what a HYPERLINK formula shows", () => {
    const rows = row(
      `<table:table-cell table:formula='of:=HYPERLINK("https://e.com";"l""nk")' office:value-type="string"><text:p>go</text:p></table:table-cell>`,
      `<table:table-cell table:formula='of:=HYPERLINK([.A1])' office:value-type="string"><text:p>ref</text:p></table:table-cell>`,
    );
    const document = read(ods(sheet(rows)));
    expect(tables(rows)[0]!.rows[0]!.cells).toMatchObject([
      { blocks: [{ content: [{ type: "link", href: "https://e.com" }] }] },
      { blocks: [{ content: [{ type: "text", text: "ref" }] }] },
    ]);
    expect(document.losses).toMatchObject([{ kind: "link-target", count: 1 }]);
  });

  it("leaves out the cells cached from linked workbooks and DDE links", () => {
    const linked = sheet(row(cell("cached")), "'file:///tmp/x.ods'#$S1");
    const dde = `<table:dde-links><table:dde-link><office:dde-source/>${sheet(row(cell("dde")))}</table:dde-link></table:dde-links>`;
    const document = read(ods(sheet(row(cell("own")), "Main") + linked + dde));
    expect(document.pages.map((page) => page.title)).toEqual(["Main"]);
  });

  it("inspects the sheet names", () => {
    expect(inspect(ods(book)).outline).toHaveLength(3);
  });

  it("refuses a sheet that isn't there", () => {
    expect(() => read(ods(book), { pages: "4" })).toThrow("there is no sheet 4");
  });

  it("puts shapes after the tables", () => {
    const rows = `<table:shapes><draw:rect><text:p>shape words</text:p></draw:rect></table:shapes>${row(cell("x"))}`;
    expect(blockText(read(ods(sheet(rows))).pages[0]!.blocks)).toBe("x\nshape words");
  });

  it("keeps print header words and leaves out field codes such as LibreOffice's default", () => {
    const masters = `<style:master-page style:name="Default">
      <style:header><text:p><text:sheet-name>???</text:sheet-name></text:p></style:header>
      <style:footer><text:p>Page <text:page-number>1</text:page-number></text:p></style:footer>
      </style:master-page><style:master-page style:name="R"><style:header><style:region-left>
      <text:p>ACME</text:p></style:region-left></style:header></style:master-page>`;
    const automatic = `<style:style style:name="t" style:family="table" style:master-page-name="R"/>`;
    const plain = read(ods(sheet(row(cell("x"))), { masters }));
    expect([plain.header, plain.footer]).toEqual([undefined, undefined]);
    const named = read(
      ods(sheet(row(cell("x")), "S", ' table:style-name="t"'), { masters, automatic }),
    );
    expect(blockText(named.header ?? [])).toBe("ACME");
  });

  it("reads a cut off sheet as far as it goes", () => {
    const document = read(ods(`<table:table table:name="S">${row(cell("kept"))}<table:table-row>`));
    expect(blockText(document.pages[0]!.blocks)).toBe("kept");
    expect(document.losses.map((loss) => loss.kind)).toContain("damaged");
  });
});
