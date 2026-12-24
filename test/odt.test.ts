import { describe, expect, it } from "vite-plus/test";

import { EncryptedError, LimitError, MalformedError } from "../src/core/errors.ts";
import { blockText } from "../src/core/inline.ts";
import type { Block } from "../src/core/model.ts";
import { inspect, read } from "../src/odt.ts";
import { odfFiles, odt, type OdfParts } from "./fixtures/odf.ts";
import { zipOf } from "./fixtures/zip.ts";

/* Blocks of every page in order. */
function blocksOf(text: string, parts?: OdfParts): readonly Block[] {
  return read(odt(text, parts)).pages.flatMap((page) => page.blocks);
}

function textOf(text: string, parts?: OdfParts): string {
  return blockText(blocksOf(text, parts));
}

const STYLES = `
  <style:style style:name="Source_20_Text" style:family="text"/>
  <style:style style:name="Strong" style:family="text">
    <style:text-properties fo:font-weight="bold"/></style:style>
  <style:style style:name="Loud" style:family="text" style:parent-style-name="Strong">
    <style:text-properties fo:font-style="italic"/></style:style>
  <style:style style:name="Quotations" style:family="paragraph"/>
  <style:style style:name="Title" style:family="paragraph"/>
  <style:style style:name="Preformatted_20_Text" style:family="paragraph"/>`;

const LIST_STYLES = `
  <text:list-style style:name="L1">
    <text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/>
    <text:list-level-style-number text:level="2" style:num-format="a" style:num-prefix="(" style:num-suffix=")"/>
  </text:list-style>
  <text:list-style style:name="B1"><text:list-level-style-bullet text:level="1"/></text:list-style>`;

function item(text: string, attributes = ""): string {
  return `<text:list-item${attributes}><text:p>${text}</text:p></text:list-item>`;
}

function list(items: string, attributes = 'text:style-name="L1"'): string {
  return `<text:list ${attributes}>${items}</text:list>`;
}

describe("odt text", () => {
  it("collapses white space and keeps the spaces elements stand for", () => {
    const text = `<text:p>
      a  <text:span> b</text:span> <text:s text:c="2"/>c<text:tab/>d<text:line-break/> e
    </text:p>`;
    expect(textOf(text)).toBe("a b   c\td\n e");
  });

  it("takes marks from character styles and their parents, and code only from Source Text", () => {
    const text = `<text:p><text:span text:style-name="Loud">x</text:span><text:span
      text:style-name="Source_20_Text">y()</text:span><text:span text:style-name="Mono">z</text:span></text:p>`;
    const automatic = `<style:style style:name="Mono" style:family="text">
      <style:text-properties style:font-name="Courier New"/></style:style>`;
    expect(blocksOf(text, { styles: STYLES, automatic })).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "x", marks: ["bold", "italic"] },
          { type: "text", text: "y()", marks: ["code"] },
          { type: "text", text: "z" },
        ],
      },
    ]);
  });

  it("reads quote, code and title styles, direct formatting of a paragraph included", () => {
    const text = `<text:p text:style-name="Title">T</text:p>
      <text:p text:style-name="Quotations">q1</text:p><text:p text:style-name="Quotations">q2</text:p>
      <text:p text:style-name="Preformatted_20_Text">if x:</text:p>
      <text:p text:style-name="Preformatted_20_Text"><text:s text:c="4"/>y</text:p>
      <text:p text:style-name="P1">all bold</text:p>`;
    const automatic = `<style:style style:name="P1" style:family="paragraph">
      <style:text-properties fo:font-weight="bold"/></style:style>`;
    expect(blocksOf(text, { styles: STYLES, automatic })).toEqual([
      { type: "heading", level: 1, content: [{ type: "text", text: "T" }] },
      {
        type: "quote",
        blocks: [
          { type: "paragraph", content: [{ type: "text", text: "q1" }] },
          { type: "paragraph", content: [{ type: "text", text: "q2" }] },
        ],
      },
      { type: "code", text: "if x:\n    y" },
      { type: "paragraph", content: [{ type: "text", text: "all bold", marks: ["bold"] }] },
    ]);
  });

  it("numbers headings by the outline style", () => {
    const styles = `<text:outline-style style:name="Outline">
      <text:outline-level-style text:level="1" style:num-format="1" style:num-suffix="."/>
      <text:outline-level-style text:level="2" style:num-format="1" text:display-levels="2"/>
    </text:outline-style>`;
    const text = `<text:h text:outline-level="1">A</text:h><text:h text:outline-level="2">B</text:h>
      <text:h text:outline-level="2" text:is-list-header="true">C</text:h><text:h text:outline-level="1">D</text:h>`;
    expect(read(odt(text, { styles })).outline.map((entry) => entry.title)).toEqual([
      "1. A",
      "1.1 B",
      "C",
      "2. D",
    ]);
  });

  it("gives no number to a heading that switches numbering off, and keeps counting", () => {
    const styles = `<text:outline-style style:name="Outline">
      <text:outline-level-style text:level="1" style:num-format="1" style:num-suffix="."/></text:outline-style>`;
    const automatic = `<style:style style:name="P1" style:family="paragraph" style:list-style-name=""/>`;
    const text = `<text:h>Intro</text:h><text:h text:style-name="P1">Preface</text:h><text:h>Next</text:h>`;
    const document = read(odt(text, { styles, automatic }));
    expect(document.outline.map((entry) => entry.title)).toEqual([
      "1. Intro",
      "Preface",
      "2. Next",
    ]);
  });

  it("charges the spaces a few bytes ask for against the size limit", () => {
    const text = `<text:p>${'<text:s text:c="999999999"/>'.repeat(100)}</text:p>`;
    expect(() => read(odt(text), { maxBytes: 50_000 })).toThrow(LimitError);
  });

  it("maps symbol fonts and replaces private-use characters", () => {
    const automatic = `<style:style style:name="S" style:family="text">
      <style:text-properties style:font-name="Wingdings"/></style:style>`;
    const text = `<text:p><text:span text:style-name="S">&#xF0FC;</text:span> &#xE000;</text:p>`;
    const document = read(odt(text, { automatic }));
    expect(blockText(document.pages[0]!.blocks)).toBe("\u2713 \uFFFD");
    expect(document.losses.map((loss) => loss.kind)).toEqual(["unmapped-text"]);
  });

  it("keeps links that leave the document and drops anchors with a loss", () => {
    const text = `<text:p><text:a xlink:href="https://example.com/">out</text:a> <text:a
      xlink:href="#Chapter|outline">in</text:a></text:p>`;
    const document = read(odt(text));
    expect(document.pages[0]!.blocks).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "link", href: "https://example.com/", content: [{ type: "text", text: "out" }] },
          { type: "text", text: " in" },
        ],
      },
    ]);
    expect(document.losses.map((loss) => loss.kind)).toEqual(["internal-link"]);
  });
});

describe("odt lists", () => {
  it("continues numbering and labels levels that are no plain number", () => {
    const nested = `<text:list-item><text:p>b</text:p>${list(item("sub"), "")}</text:list-item>`;
    const text =
      list(item("a", ' text:start-value="3"') + nested) +
      "<text:p>between</text:p>" +
      list(item("c"), 'text:style-name="L1" text:continue-numbering="true"');
    expect(blocksOf(text, { automatic: LIST_STYLES })).toMatchObject([
      {
        type: "list",
        ordered: true,
        start: 3,
        items: [
          { blocks: [{ type: "paragraph" }] },
          { blocks: [{ type: "paragraph" }, { ordered: true, items: [{ label: "(a)" }] }] },
        ],
      },
      { type: "paragraph" },
      { type: "list", start: 5, items: [{}] },
    ]);
  });

  it("nests a deeper list that LibreOffice writes on its own, as it does for Word files", () => {
    const hollow = `<text:list-item>${list(item("inner"), "")}</text:list-item>`;
    const text =
      list(item("one"), 'xml:id="x" text:style-name="L1"') +
      list(hollow) +
      list(item("two"), 'text:continue-list="x" text:style-name="L1"');
    expect(blocksOf(text, { automatic: LIST_STYLES })).toMatchObject([
      { type: "list", items: [{ blocks: [{}, { type: "list" }] }, {}] },
    ]);
  });

  it("counts from 0 where the list starts there", () => {
    const automatic = `<text:list-style style:name="Z"><text:list-level-style-number text:level="1"
      style:num-format="1" style:num-suffix="." text:start-value="0"/></text:list-style>`;
    const text = list(item("zero") + item("one"), 'text:style-name="Z"');
    expect(blocksOf(text, { automatic })).toMatchObject([
      { type: "list", ordered: true, start: 0, items: [{}, {}] },
    ]);
    expect(JSON.stringify(blocksOf(text, { automatic }))).not.toContain("label");
  });

  it("reads box bullets as a task list", () => {
    const automatic = ["☐", "☒"]
      .map(
        (box, at) =>
          `<text:list-style style:name="C${at}"><text:list-level-style-bullet text:level="1" text:bullet-char="${box}"/></text:list-style>`,
      )
      .join("");
    const text =
      list(item("todo"), 'text:style-name="C0"') + list(item("done"), 'text:style-name="C1"');
    expect(blocksOf(text, { automatic })).toMatchObject([
      { type: "list", ordered: false, items: [{ checked: false }, { checked: true }] },
    ]);
  });

  it("puts a deeper list written on its own under the deepest open item", () => {
    const hollow = (inner: string): string => `<text:list-item>${inner}</text:list-item>`;
    const second = list(hollow(list(item("b"), "")));
    const third = list(hollow(list(hollow(list(item("c"), "")), "")));
    const text = list(item("a")) + second + third;
    const [block] = blocksOf(text, { automatic: LIST_STYLES });
    expect(block).toMatchObject({
      items: [{ blocks: [{}, { items: [{ blocks: [{}, { type: "list" }] }] }] }],
    });
  });

  it("joins lines of code inside a list item", () => {
    const code = '<text:p text:style-name="Preformatted_20_Text">';
    const text = list(
      `<text:list-item><text:p>item</text:p>${code}line 1</text:p>${code}line 2</text:p></text:list-item>`,
    );
    expect(blocksOf(text, { automatic: LIST_STYLES, styles: STYLES })).toMatchObject([
      { type: "list", items: [{ blocks: [{}, { type: "code", text: "line 1\nline 2" }] }] },
    ]);
  });

  it("keeps a list header apart and reads bullets as unordered", () => {
    const header = "<text:list-header><text:p>Head</text:p></text:list-header>";
    const text = list(header + item("x"), 'text:style-name="B1"');
    expect(blocksOf(text, { automatic: LIST_STYLES })).toMatchObject([
      { type: "paragraph" },
      { type: "list", ordered: false, items: [{}] },
    ]);
  });
});

describe("odt notes and changes", () => {
  it("moves footnotes and comments to notes with a reference in place", () => {
    const text = `<text:p>a<text:note text:note-class="footnote"><text:note-citation>1</text:note-citation>
      <text:note-body><text:p>foot</text:p></text:note-body></text:note><office:annotation>
      <dc:creator>Carol</dc:creator><dc:date>2025-02-03T10:00:00</dc:date><text:p>why</text:p>
      </office:annotation>b</text:p>`;
    const document = read(odt(text));
    expect(document.pages[0]!.blocks).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a" },
          { type: "note", note: "footnote-1" },
          { type: "note", note: "comment-2" },
          { type: "text", text: "b" },
        ],
      },
    ]);
    expect(document.notes).toMatchObject([
      { id: "footnote-1", kind: "footnote" },
      { id: "comment-2", kind: "comment", author: "Carol", date: "2025-02-03T10:00:00" },
    ]);
  });

  it("leaves out deletions, the table of contents and hidden text, each with a loss", () => {
    const text = `<text:tracked-changes><text:changed-region><text:deletion>
      <text:p>gone</text:p></text:deletion></text:changed-region></text:tracked-changes>
      <text:table-of-content><text:index-body><text:p>Contents</text:p></text:index-body></text:table-of-content>
      <text:p>kept<text:change text:change-id="c"/><text:span text:style-name="H">secret</text:span></text:p>
      <text:section text:display="none"><text:p>also secret</text:p></text:section>
      <text:alphabetical-index><text:index-body><text:p>apple, 1</text:p></text:index-body></text:alphabetical-index>`;
    const automatic = `<style:style style:name="H" style:family="text">
      <style:text-properties text:display="none"/></style:style>`;
    const document = read(odt(text, { automatic }));
    expect(blockText(document.pages[0]!.blocks)).toBe("kept\napple, 1");
    expect(document.losses.map(({ kind, count }) => [kind, count])).toEqual([
      ["contents", 1],
      ["deleted-text", 1],
      ["hidden-text", 2],
    ]);
  });
});

describe("odt pages", () => {
  const automatic = `<style:style style:name="B" style:family="paragraph">
    <style:paragraph-properties fo:break-before="page"/></style:style>
    <style:style style:name="M" style:family="paragraph" style:master-page-name="Land"/>`;
  const masters = `<style:master-page style:name="Standard">
    <style:header><text:p>Head</text:p></style:header>
    <style:footer><text:p>Page <text:page-number>1</text:page-number></text:p></style:footer></style:master-page>
    <style:master-page style:name="Land"><style:header><text:p>Wide</text:p></style:header></style:master-page>
    <style:master-page style:name="Unused"><style:header><text:p>Never</text:p></style:header></style:master-page>`;
  const text = `<text:p text:style-name="M">one</text:p><text:p>two<text:soft-page-break/> still</text:p>
    <text:p>three</text:p><text:p text:style-name="B">four</text:p>`;

  it("breaks before styles that ask and at soft page breaks, and reads only the pages asked", () => {
    const bytes = odt(text, { automatic, masters });
    expect(read(bytes).pages.map((page) => blockText(page.blocks))).toEqual([
      "one\ntwo still",
      "three",
      "four",
    ]);
    const picked = read(bytes, { pages: "3" });
    expect(picked.pages.map((page) => page.number)).toEqual([3]);
    expect(picked.metadata.pages).toBe(3);
  });

  it("takes headers of the master pages in use and leaves out page numbers", () => {
    const document = read(odt(text, { automatic, masters }));
    expect(blockText(document.header ?? [])).toBe("Wide");
    expect(document.footer).toBeUndefined();
  });

  it("trusts the saved page count only when the layout breaks were saved", () => {
    const meta = `<meta:document-statistic meta:page-count="7"/>`;
    expect(inspect(odt("<text:p>a</text:p>", { meta })).metadata.pages).toBe(1);
    const soft = "<text:p>a</text:p><text:soft-page-break/><text:p>b</text:p>";
    expect(inspect(odt(soft, { meta })).metadata.pages).toBe(7);
  });
});

describe("odt tables and frames", () => {
  it("keeps header rows and spans, skipping covered cells", () => {
    const text = `<table:table><table:table-header-rows><table:table-row>
      <table:table-cell><text:p>h</text:p></table:table-cell><table:table-cell/></table:table-row>
      </table:table-header-rows><table:table-row><table:table-cell table:number-columns-spanned="2"
      table:number-rows-spanned="9"><text:p>m</text:p></table:table-cell><table:covered-table-cell/>
      </table:table-row></table:table>`;
    expect(blocksOf(text)).toMatchObject([
      {
        type: "table",
        headerRows: 1,
        rows: [{ cells: [{}, {}] }, { cells: [{ colSpan: 2 }] }],
      },
    ]);
  });

  it("writes out the empty rows a row span covers", () => {
    const text = `<table:table><table:table-row><table:table-cell table:number-rows-spanned="3"><text:p>A</text:p>
      </table:table-cell><table:table-cell><text:p>B1</text:p></table:table-cell></table:table-row>
      <table:table-row table:number-rows-repeated="2"><table:covered-table-cell/><table:table-cell/></table:table-row>
      <table:table-row><table:table-cell><text:p>A4</text:p></table:table-cell></table:table-row></table:table>`;
    const [table] = blocksOf(text);
    expect(table?.type === "table" && table.rows.length).toBe(4);
  });

  it("limits the cells rows and columns multiply to, not only each repeat", () => {
    const row = `<table:table-row table:number-rows-repeated="1000"><table:table-cell
      table:number-columns-repeated="1000"><text:p>x</text:p></table:table-cell></table:table-row>`;
    const [table] = blocksOf(`<table:table>${row}</table:table>`);
    const cells =
      table?.type === "table" ? table.rows.reduce((sum, { cells }) => sum + cells.length, 0) : 0;
    expect(cells).toBeLessThan(200_000);
  });

  it("caps absurd repeats", () => {
    const text = `<table:table><table:table-row table:number-rows-repeated="999999999">
      <table:table-cell table:number-columns-repeated="999999999"><text:p>x</text:p></table:table-cell>
      </table:table-row></table:table>`;
    const document = read(odt(text));
    const [table] = document.pages[0]!.blocks;
    expect(table?.type === "table" && table.rows.length).toBeLessThanOrEqual(1000);
    expect(document.losses.map((loss) => loss.kind)).toEqual(["truncated"]);
  });

  it("reads pictures, text boxes after their paragraph, formulas and charts", () => {
    const chart = `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
      xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
      xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:chart><chart:chart>
      <chart:title><text:p>Sales</text:p></chart:title><table:table><table:table-row>
      <table:table-cell><text:p>Jan</text:p></table:table-cell></table:table-row></table:table>
      </chart:chart></office:chart></office:body></office:document-content>`;
    const formula = `<math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mfrac><mi>a</mi><mn>2</mn></mfrac>
      <annotation encoding="StarMath 5.0">a over 2</annotation></semantics></math>`;
    const text = `<text:p>see<draw:frame><draw:image xlink:href="Pictures/a.png"/><svg:desc>A dot</svg:desc></draw:frame><draw:frame>
      <draw:text-box><text:p>boxed</text:p></draw:text-box></draw:frame></text:p>
      <text:p><draw:frame><draw:object xlink:href="./Object 1"/></draw:frame></text:p>
      <draw:frame><draw:object xlink:href="./Object 2"/></draw:frame>
      <draw:frame><draw:object-ole xlink:href="./Object 3"/></draw:frame>
      <text:p><draw:frame><draw:image xlink:href="Pictures/a.png"/></draw:frame></text:p>`;
    const extra = {
      "Pictures/a.png": "png",
      "Object 1/content.xml": formula,
      "Object 2/content.xml": chart,
    };
    const document = read(odt(text, { extra }));
    expect(document.pages[0]!.blocks).toMatchObject([
      {
        type: "paragraph",
        content: [{ text: "see" }, { type: "image", attachment: "a.png", alt: "A dot" }],
      },
      { type: "paragraph", content: [{ text: "boxed" }] },
      { type: "paragraph", content: [{ type: "math", text: "\\frac{a}{2}", display: true }] },
      { type: "table", caption: [{ text: "Sales" }] },
      { type: "paragraph", content: [{ type: "image", attachment: "a.png" }] },
    ]);
    expect(document.attachments.map((file) => [file.name, file.mediaType])).toEqual([
      ["a.png", "image/png"],
    ]);
    expect(document.losses.map((loss) => loss.kind)).toEqual(["object", "image-without-alt"]);
  });

  it("shows the text of drawn shapes and reports bare ones as drawings", () => {
    const text = `<text:p><draw:line><text:p/></draw:line><draw:custom-shape><text:p>in shape</text:p></draw:custom-shape>x</text:p>
      <dr3d:scene xmlns:dr3d="urn:oasis:names:tc:opendocument:xmlns:dr3d:1.0"/>`;
    const document = read(odt(text));
    expect(blockText(document.pages[0]!.blocks)).toBe("x\nin shape");
    expect(document.losses).toMatchObject([{ kind: "drawing", count: 2 }]);
  });

  it("links a picture wrapped in a link, and reports what no link can hold", () => {
    const image = `<draw:frame><draw:image xlink:href="Pictures/a.png"/><svg:desc>logo</svg:desc></draw:frame>`;
    const table = `<draw:frame><table:table><table:table-row><table:table-cell><text:p>t</text:p>
      </table:table-cell></table:table-row></table:table></draw:frame>`;
    const text = `<draw:a xlink:href="https://example.com/">${image}</draw:a>
      <draw:a xlink:href="https://example.com/">${table}</draw:a>`;
    const document = read(odt(text, { extra: { "Pictures/a.png": "png" } }));
    expect(document.pages[0]!.blocks).toMatchObject([
      {
        type: "paragraph",
        content: [{ type: "link", href: "https://example.com/", content: [{ type: "image" }] }],
      },
      { type: "table" },
    ]);
    expect(document.losses).toMatchObject([{ kind: "link-target", count: 1 }]);
  });

  it("writes a ruby reading in parentheses after its base", () => {
    const text = `<text:p><text:ruby><text:ruby-base>漢字</text:ruby-base><text:ruby-text>かんじ</text:ruby-text></text:ruby></text:p>`;
    expect(textOf(text)).toBe("漢字(かんじ)");
  });

  it("reads a chart once however often frames name it, so its table is not multiplied", () => {
    const chart = `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
      xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
      xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:chart><chart:chart><table:table>
      <table:table-row><table:table-cell><text:p>x</text:p></table:table-cell></table:table-row></table:table>
      </chart:chart></office:chart></office:body></office:document-content>`;
    const frame = `<text:p><draw:frame><draw:object xlink:href="./Object 1"/></draw:frame></text:p>`;
    const document = read(odt(frame + frame, { extra: { "Object 1/content.xml": chart } }));
    expect(document.pages[0]!.blocks).toMatchObject([{ type: "table" }]);
    expect(document.losses).toMatchObject([{ kind: "object", count: 1 }]);
  });

  it("stops at a chart that embeds itself", () => {
    const chart = `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
      xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
      xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
      xmlns:xlink="http://www.w3.org/1999/xlink"><office:body><office:chart><chart:chart><table:table><table:table-row>
      <table:table-cell><text:p>x</text:p><draw:frame><draw:object xlink:href="./Object 1"/></draw:frame></table:table-cell>
      </table:table-row></table:table></chart:chart></office:chart></office:body></office:document-content>`;
    const text = `<text:p><draw:frame><draw:object xlink:href="./Object 1"/></draw:frame></text:p>`;
    const document = read(odt(text, { extra: { "Object 1/content.xml": chart } }));
    expect(document.losses.map((loss) => loss.kind)).toEqual(["object"]);
  });
});

describe("odt damage", () => {
  it("refuses an encrypted package", () => {
    const manifest = `<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
      <manifest:file-entry manifest:full-path="content.xml"><manifest:encryption-data/></manifest:file-entry>
      </manifest:manifest>`;
    const bytes = odt("", { extra: { "META-INF/manifest.xml": manifest } });
    expect(() => read(bytes)).toThrow(EncryptedError);
  });

  it("refuses a package without a text body", () => {
    expect(() => read(zipOf({ "word/document.xml": "<a/>" }))).toThrow(MalformedError);
  });

  it("reads what a cut off content.xml still has", () => {
    const files = odfFiles("<office:text><text:p>first</text:p><text:p>seco");
    const content = files["content.xml"]!;
    files["content.xml"] = content.slice(0, content.indexOf("seco") + 4);
    const document = read(zipOf(files));
    expect(blockText(document.pages[0]!.blocks)).toBe("first\nseco");
    expect(document.losses.map((loss) => loss.kind)).toContain("damaged");
  });

  it("stops at nesting no document has", () => {
    const deep = "<text:span>".repeat(2000);
    expect(() => read(odt(`<text:p>${deep}`))).toThrow(MalformedError);
  });
});
