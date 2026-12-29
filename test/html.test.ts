import { describe, expect, it } from "vite-plus/test";
import { LimitError } from "../src/core/errors.ts";
import { blockText } from "../src/core/inline.ts";
import type { Block, Document } from "../src/core/model.ts";
import { inspect, read } from "../src/html.ts";

function readText(markup: string): Document {
  return read(new TextEncoder().encode(markup));
}

function blocksOf(markup: string): readonly Block[] {
  return readText(markup).pages[0]!.blocks;
}

function textsOf(markup: string): string[] {
  return blocksOf(markup).map((block) => blockText([block]));
}

function lossesOf(markup: string): string[] {
  return readText(markup).losses.map((loss) => loss.message);
}

function paragraph(text: string): Block {
  return { type: "paragraph", content: [{ type: "text", text }] };
}

describe("html", () => {
  it("lays out blocks and inline content as a browser does", () => {
    expect(textsOf("<div>\n  A\n  <b> B </b> C<p>D</p>E <br> F</div>")).toEqual([
      "A B C",
      "D",
      "E\nF",
    ]);
  });

  it("closes what the tags imply", () => {
    expect(textsOf("<p>a<p>b<ul><li>c<li>d</ul><table><tr><td>e<td>f<tr><td>g</table>")).toEqual([
      "a",
      "b",
      "c\nd",
      "e\tf\ng",
    ]);
  });

  it("loses no text to misnested or stray tags", () => {
    expect(blocksOf("<p><b><i>x</b>y</i></span>z</p>")).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "x", marks: ["bold", "italic"] },
          { type: "text", text: "y", marks: ["italic"] },
          { type: "text", text: "z" },
        ],
      },
    ]);
  });

  it("keeps the text after a quote that never closes", () => {
    const document = readText('<p><a href="x>Lost?</a> Still here</p>');
    expect(blockText(document.pages[0]!.blocks)).toContain("Still here");
    expect(document.losses.map((loss) => loss.kind)).toContain("damaged");
  });

  it("leaves hidden content out and says so", () => {
    const markup =
      '<p hidden>a</p><p style="display: none">b</p><p style="visibility:hidden">c</p><template><p>d</p></template><div style="display:none"></div><p>e</p>';
    expect(textsOf(markup)).toEqual(["e"]);
    expect(lossesOf(markup)).toEqual(["4 hidden passages left out on page 1"]);
  });

  it("numbers lists as written, with letters as labels and a jump as a new list", () => {
    expect(blocksOf('<ol start="3" type="a"><li>x<li value="7">y</ol>')).toMatchObject([
      {
        type: "list",
        ordered: true,
        start: 3,
        items: [{ label: "c." }, { label: "g." }],
      },
    ]);
    expect(blocksOf('<ol><li>one<li value="5">five</ol>')).toMatchObject([
      { items: [{}] },
      { start: 5, items: [{}] },
    ]);
    expect(blocksOf("<ol reversed><li>b<li>a</ol>")).toMatchObject([
      { start: 2, items: [{ label: "2." }, { label: "1." }] },
    ]);
  });

  it("starts a reversed list without counting items removed from the layout", () => {
    const markup =
      '<ol reversed><li>two<li hidden value="8">gone<li style="display:none">gone<li>one</ol>';
    expect(blocksOf(markup)).toMatchObject([
      { start: 2, items: [{ label: "2." }, { label: "1." }] },
    ]);
    expect(lossesOf(markup)).toEqual(["2 hidden passages left out on page 1"]);
  });

  it("counts invisible list items without reading their text", () => {
    const markup = '<ol reversed><li>three<li style="visibility:hidden">secret<li>one</ol>';
    expect(blocksOf(markup)).toMatchObject([
      { start: 3, items: [{ label: "3." }, { label: "1." }] },
    ]);
    expect(textsOf(markup).join("")).not.toContain("secret");
    expect(lossesOf(markup)).toEqual(["1 hidden passage left out on page 1"]);
    expect(
      blocksOf('<ol><li>one<li style="visibility:hidden" value="6">secret<li>seven</ol>'),
    ).toMatchObject([{ items: [{}] }, { start: 7, items: [{}] }]);
  });

  it("keeps siblings after an invisible item outside its marker", () => {
    const markup =
      '<ol><li>one</li><li style="visibility:hidden" value="6">secret</li>' +
      "<div>visible sibling</div><ul><li>nested</li></ul><li>seven</li></ol>";
    expect(blocksOf(markup)).toMatchObject([
      { type: "list", items: [{}] },
      paragraph("visible sibling"),
      { type: "list", ordered: false, items: [{}] },
      { type: "list", start: 7, items: [{}] },
    ]);
  });

  it("skips disabled options and groups when a drop-down has no selection", () => {
    const markup =
      "<p>City: <select><option disabled>Choose<optgroup disabled><option>Paris</optgroup>" +
      '<optgroup><option label="">Rome<option>Berlin</optgroup></select></p>' +
      "<p>Next: <select><option disabled>Unavailable</select></p>";
    expect(textsOf(markup)).toEqual(["City: Rome", "Next:"]);
    expect(readText(markup).losses).toMatchObject([{ kind: "hidden-text", count: 4 }]);
  });

  it("keeps explicit selections and disabled rows in open lists", () => {
    const options = "<option selected>First<option disabled selected>Last";
    expect(textsOf(`<p><select>${options}</select></p>`)).toEqual(["Last"]);
    for (const mode of ["multiple", 'size="2"']) {
      expect(textsOf(`<p><select ${mode}>${options}</select></p>`)).toEqual(["First\nLast"]);
    }
  });

  it("reads check boxes of a task list", () => {
    expect(
      blocksOf('<ul><li><input type="checkbox" checked> done<li><input type="checkbox">open</ul>'),
    ).toEqual([
      {
        type: "list",
        ordered: false,
        items: [
          { blocks: [paragraph("done")], checked: true },
          { blocks: [paragraph("open")], checked: false },
        ],
      },
    ]);
  });

  it("keeps a nested list LibreOffice puts straight into a list", () => {
    expect(blocksOf('<ol><ol type="a"><li>sub</li></ol></ol>')).toMatchObject([
      { type: "list", items: [{ label: "a." }] },
    ]);
  });

  it("reads header rows, spans, captions and the rows a zero span covers", () => {
    const markup =
      '<table><caption>Cap</caption><tr><th>A<th>B</tr><tr><td rowspan="0">x<td colspan="9999999">y<tr><td>z</table>';
    expect(blocksOf(markup)).toMatchObject([
      {
        type: "table",
        headerRows: 1,
        caption: [{ text: "Cap" }],
        rows: [
          { cells: [{}, {}] },
          { cells: [{ rowSpan: 2 }, { colSpan: 1000 }] },
          { cells: [{}] },
        ],
      },
    ]);
  });

  it("extends a zero rowspan to the end of its group, not into the next month", () => {
    for (const zero of ["00", " +0", "0rows"]) {
      const markup =
        `<table><tbody><tr><td rowspan="${zero}" colspan="00">May<td>5<tr><td>6</tbody>` +
        '<tbody><tr><td rowspan="invalid">June<td rowspan="-1">7<tr><td>July<td>8</tbody></table>';
      expect(blocksOf(markup)).toEqual([
        {
          type: "table",
          rows: [
            { cells: [{ blocks: [paragraph("May")], rowSpan: 2 }, { blocks: [paragraph("5")] }] },
            { cells: [{ blocks: [paragraph("6")] }] },
            { cells: [{ blocks: [paragraph("June")] }, { blocks: [paragraph("7")] }] },
            { cells: [{ blocks: [paragraph("July")] }, { blocks: [paragraph("8")] }] },
          ],
        },
      ]);
    }
  });

  it("keeps preformatted text and its language", () => {
    expect(blocksOf('<pre><code class="language-js">\nlet a\n  = 1;\n</code></pre>')).toEqual([
      { type: "code", text: "let a\n  = 1;", language: "js" },
    ]);
  });

  it("keeps links that leave the page and reports the others", () => {
    const markup =
      '<p><a href="https://e.org/?a=1&copy=2">out</a> <a href="#top">in</a> <a href="javascript:x()">run</a></p>';
    expect(blocksOf(markup)).toEqual([
      {
        type: "paragraph",
        content: [
          {
            type: "link",
            href: "https://e.org/?a=1&copy=2",
            content: [{ type: "text", text: "out" }],
          },
          { type: "text", text: " in run" },
        ],
      },
    ]);
    expect(lossesOf(markup)).toEqual([
      "1 link inside the document kept as plain text on page 1",
      "1 link target left out on page 1",
    ]);
  });

  it("leaves out the sign that only links a heading to itself", () => {
    const heading = (sign: string): string =>
      `<h2 id="use">Usage<a class="headerlink" href="#use">${sign}</a></h2>`;
    expect(textsOf(heading("\u00B6") + heading("\u200B"))).toEqual(["Usage", "Usage"]);
    expect(lossesOf(heading("\u00B6"))).toEqual([]);
    expect(textsOf('<p>See <a href="#one">#</a>1</p>')).toEqual(["See #1"]);
  });

  it("takes a percent sign at the end of a data: URI as it stands", () => {
    const [drawing] = readText('<p><img alt="a" src="data:image/svg+xml,a%"></p>').attachments;
    expect(new TextDecoder().decode(drawing?.bytes())).toBe("a%");
  });

  it("stores a data: image and reports one without a description", () => {
    const document = readText('<p><img src="data:image/png;base64,iVBORw0KGgo="></p>');
    expect(document.attachments.map(({ name, size }) => [name, size])).toEqual([["image.png", 8]]);
    expect(document.attachments[0]!.bytes()).toEqual(
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    expect(document.losses.map((loss) => loss.kind)).toEqual(["image-without-alt"]);
  });

  it("reports drawings, media and embedded objects, keeping a titled drawing", () => {
    const markup =
      '<svg><path d="M0 0"/></svg><video><p>no video</p></video><iframe>x</iframe><p><svg><title>Star</title></svg></p>';
    expect(blocksOf(markup)).toEqual([
      { type: "paragraph", content: [{ type: "image", alt: "Star" }] },
    ]);
    expect(lossesOf(markup)).toEqual([
      "1 drawing left out on page 1",
      "1 video or sound left out on page 1",
      "1 embedded object left out on page 1",
    ]);
  });

  it("writes MathML as LaTeX without repeating KaTeX glyphs", () => {
    const markup =
      '<p><span class="katex"><span class="katex-mathml"><math><semantics><mi>x</mi><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">x2</span></span></p>';
    expect(blocksOf(markup)).toEqual([
      { type: "paragraph", content: [{ type: "math", text: "x^2", notation: "latex" }] },
    ]);
  });

  it("moves pandoc footnotes into the notes", () => {
    const markup =
      '<p>a<a href="#fn1" id="fnref1" role="doc-noteref"><sup>1</sup></a></p><section role="doc-endnotes"><hr><ol><li id="fn1"><p>Note.<a href="#fnref1" role="doc-backlink">↩︎</a></p></li></ol></section>';
    const document = readText(markup);
    expect(document.pages[0]!.blocks).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a" },
          { type: "note", note: "footnote-1" },
        ],
      },
    ]);
    expect(document.notes).toEqual([
      { id: "footnote-1", kind: "footnote", blocks: [paragraph("Note.")] },
    ]);
    expect(document.losses).toEqual([]);
  });

  it("honors inline styles that Google Docs writes", () => {
    const markup =
      '<b style="font-weight:normal"><p><span style="font-weight:700">bold</span> plain</p></b>';
    expect(blocksOf(markup)).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "bold", marks: ["bold"] },
          { type: "text", text: " plain" },
        ],
      },
    ]);
  });

  it("ignores charset lookalikes before the page declares its encoding", () => {
    for (const prefix of [
      '<meta data-charset="windows-1252">',
      '<meta name="description" content="charset=windows-1252">',
      '<div title="<meta charset=windows-1252>"></div>',
      '<script>const example = "<meta charset=windows-1252>"</script>',
    ]) {
      expect(textsOf(`${prefix}<meta charset=utf-8><p>Łódź ąę €`)).toEqual(["Łódź ąę €"]);
    }
  });

  it("trusts a UTF-16 byte order mark but reads a UTF-16 meta label as UTF-8", () => {
    const marked = Buffer.from("\uFEFF<meta charset=utf-8><p>Łódź", "utf16le");
    expect(blockText(read(marked).pages[0]!.blocks)).toBe("Łódź");
    expect(textsOf("<meta charset=utf-16><p>Łódź")).toEqual(["Łódź"]);
  });

  it("reads a charset after an empty SVG or XHTML title", () => {
    for (const prefix of ["<svg><title/></svg>", '<?xml version="1.0"?><html><head><title/>']) {
      const head = `${prefix}<meta charset="iso-8859-2"/><p>`;
      const bytes = new Uint8Array([...new TextEncoder().encode(head), 0xb1]);
      expect(blockText(read(bytes).pages[0]!.blocks)).toBe("ą");
    }
    expect(textsOf("<title/><meta charset=windows-1252></title><p>Łódź")).toEqual(["Łódź"]);
  });

  it("uses a later content-type declaration after an unknown charset", () => {
    const head =
      '<meta charset=unknown><meta content="text/html; charset=iso-8859-2" http-equiv="Content-Type">';
    const bytes = new Uint8Array([...new TextEncoder().encode(`${head}<p>`), 0xb1]);
    expect(blockText(read(bytes).pages[0]!.blocks)).toBe("ą");
  });

  it("decodes by the declared character set, or windows-1252 when UTF-8 doesn't fit", () => {
    const latin2 = new Uint8Array([
      ...new TextEncoder().encode('<meta charset="iso-8859-2"><p>'),
      0xb1,
    ]);
    const windows = new Uint8Array([...new TextEncoder().encode("<p>"), 0x93, 0x78, 0x94]);
    expect(blockText(read(latin2).pages[0]!.blocks)).toBe("ą");
    expect(blockText(read(windows).pages[0]!.blocks)).toBe("“x”");
  });

  it("leaves template titles and authors out of page metadata", () => {
    const template =
      '<template><title>Card</title><meta name="author" content="Sample"></template>';
    const page = `<head>${template}<title>Atlas</title><meta name="author" content="Jo"></head>`;
    expect(readText(page).metadata).toMatchObject({ title: "Atlas", authors: ["Jo"] });

    const fallback = `<head><meta property="og:title" content="Map"></head><body>${template}</body>`;
    expect(inspect(new TextEncoder().encode(fallback)).metadata).toEqual({
      title: "Map",
      pages: 1,
    });
  });

  it("reads what the page says about itself", () => {
    const markup =
      '<html lang="pl"><head><title>T&amp;C</title><meta name="author" content="A; B"><meta name="keywords" content="x, y"><meta property="article:published_time" content="2024-01-02"></head><body><h2>H</h2></body></html>';
    expect(inspect(new TextEncoder().encode(markup))).toMatchObject({
      metadata: {
        title: "T&C",
        authors: ["A", "B"],
        keywords: ["x", "y"],
        language: "pl",
        created: "2024-01-02",
        pages: 1,
      },
      outline: [{ title: "H", level: 2, page: 1 }],
    });
  });

  it("takes the words of a drawing once however deep its text nests", () => {
    expect(textsOf(`<svg>${"<text>".repeat(100)}word</svg>`)).toEqual(["word"]);
  });

  it("gives the title of a drawing to its first picture only", () => {
    expect(blocksOf('<svg><title>Map</title><image href="a"/><image href="b"/></svg>')).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "image", href: "a", alt: "Map" },
          { type: "image", href: "b" },
        ],
      },
    ]);
  });

  it("counts each repeat of a link around many blocks against the size limit", () => {
    const markup = `<a href="https://e.org/${"x".repeat(1000)}">${"<p>y</p>".repeat(100)}</a>`;
    expect(() => read(new TextEncoder().encode(markup), { maxBytes: 50_000 })).toThrow(LimitError);
  });

  it("stops markup made of tiny elements at the size limit, not the same length of text", () => {
    const tiny = new TextEncoder().encode(`<p>${"<b>x</b>y".repeat(20_000)}`);
    const plain = new TextEncoder().encode(`<p>${"x".repeat(tiny.length - 3)}`);
    expect(() => read(tiny, { maxBytes: 1_000_000 })).toThrow(LimitError);
    expect(read(plain, { maxBytes: 1_000_000 }).pages[0]!.blocks).toHaveLength(1);
  });

  it("reads a table with any amount of text between its rows", () => {
    const [before, table] = textsOf(`<table>${"x<br>".repeat(200_000)}<tr><td>cell</table>`);
    expect(before!.length).toBeGreaterThan(200_000);
    expect(table).toBe("cell");
  });

  it("leaves a footnote mark as text when its only target is in a template", () => {
    const markup =
      '<p>Claim<a role="doc-noteref" href="#n">1</a></p>' +
      '<template><aside id="n">Sample</aside></template>';
    const page = readText(markup);
    expect(page.notes).toEqual([]);
    expect(blockText(page.pages[0]!.blocks)).toBe("Claim1");
  });

  it("ignores the template itself as a target and as leftover endnote content", () => {
    const markup =
      '<p>A<a role="doc-noteref" href="#card">1</a><a role="doc-noteref" href="#n">2</a></p>' +
      '<section role="doc-endnotes"><hr><aside id="n">Proof.</aside>' +
      '<template id="card"><p>Sample</p></template></section>';
    const page = readText(markup);
    expect(page.notes.map((note) => blockText(note.blocks))).toEqual(["Proof."]);
    expect(page.pages[0]!.blocks).toHaveLength(1);
  });

  it("keeps the words of a note link to a paragraph with a hidden mark", () => {
    const markup =
      '<p id="claim">Claim<a role="doc-noteref" href="#n">1</a></p>' +
      '<p id="methods">Methods<a hidden role="doc-noteref" href="#n">2</a></p>' +
      '<aside id="n">Details: <a href="#methods">methodology</a>.' +
      '<a href="#claim">Back</a><a role="doc-backlink" href="#methods">Return</a></aside>';
    expect(readText(markup).notes.map((note) => blockText(note.blocks))).toEqual([
      "Details: methodology.",
    ]);
  });

  it("keeps a note in place when only a hidden mark refers to it", () => {
    const markup = '<p>a<a role="doc-noteref" href="#n" hidden>1</a></p><aside id="n">Kept</aside>';
    expect(textsOf(markup)).toEqual(["a", "Kept"]);
  });

  it("flattens nesting past 500 levels and keeps the text", () => {
    const markup = `${"<div>".repeat(20_000)}deep${"<b>".repeat(20_000)}bold`;
    expect(textsOf(markup).join("")).toBe("deepbold");
  });
});
