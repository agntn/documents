import { describe, expect, it } from "vite-plus/test";
import { inspect, read } from "../src/core/ooxml/docx.ts";
import { LimitError } from "../src/core/errors.ts";
import { blockText } from "../src/core/inline.ts";
import type { Block, Document } from "../src/core/model.ts";
import { cell, docx, field, item, level, p, part, r, row } from "./fixtures/docx.ts";

function blocks(document: Document): Block[] {
  return document.pages.flatMap((page) => [...page.blocks]);
}

function losses(document: Document): string[] {
  return document.losses.map((loss) => loss.kind);
}

const text = (document: Document): string => blockText(blocks(document));

/* A paragraph style as Word writes it. */
function style(id: string, name: string, inner = ""): string {
  return `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${inner}</w:style>`;
}

const otherStyle = (markup: string, type: string): string =>
  markup.replace('w:type="paragraph"', `w:type="${type}"`);

const styled = (content: string, id: string): string => p(content, `<w:pStyle w:val="${id}"/>`);

const paragraph = (content: string): Block => ({
  type: "paragraph",
  content: [{ type: "text", text: content }],
});

describe("docx styles", () => {
  const styles =
    style("Nagwek1", "heading 1") +
    style("Tytu", "Title") +
    style("Autor", "Author", '<w:basedOn w:val="Tytu"/>') +
    style("Rozdzial", "Chapter", '<w:basedOn w:val="Poziom2"/>') +
    style(
      "Poziom2",
      "Level two",
      '<w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:basedOn w:val="Rozdzial"/>',
    ) +
    style("Cytat", "Quote") +
    style("Kod", "HTML Preformatted") +
    otherStyle(style("Verbatim", "Verbatim Char"), "character") +
    otherStyle(style("Strong", "Strong", "<w:rPr><w:b/></w:rPr>"), "character");

  it("finds headings by localized style names and by outline level along the style chain", () => {
    const body =
      styled(r("Doc"), "Tytu") +
      styled(r("Ann"), "Autor") +
      styled(r("One"), "Nagwek1") +
      styled(r("Two"), "Rozdzial");
    const document = read(docx({ body, styles }));
    expect(document.outline).toEqual([
      { title: "Doc", level: 1, page: 1 },
      { title: "One", level: 1, page: 1 },
      { title: "Two", level: 2, page: 1 },
    ]);
  });

  it("takes marks from direct formatting and character styles, and lets them switch off", () => {
    const body = p(
      r("a", '<w:rStyle w:val="Strong"/>') +
        r("b", '<w:rStyle w:val="Strong"/><w:b w:val="0"/>') +
        r("c", '<w:i/><w:u w:val="single"/><w:dstrike/>') +
        r("2", '<w:vertAlign w:val="superscript"/>') +
        r("x", '<w:rStyle w:val="Verbatim"/>'),
    );
    expect(blocks(read(docx({ body, styles })))).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a", marks: ["bold"] },
          { type: "text", text: "b" },
          { type: "text", text: "c", marks: ["italic", "underline", "strike"] },
          { type: "text", text: "2", marks: ["superscript"] },
          { type: "text", text: "x", marks: ["code"] },
        ],
      },
    ]);
  });

  it("joins quoted paragraphs and lines of code, blank lines and spaces kept", () => {
    const body =
      styled(r("To be"), "Cytat") +
      styled(r("or not"), "Cytat") +
      styled(r("  if x:"), "Kod") +
      styled("", "Kod") +
      styled("<w:r><w:tab/><w:t>y()</w:t></w:r>", "Kod") +
      styled("", "Kod") +
      p(r("end"));
    expect(blocks(read(docx({ body, styles })))).toEqual([
      { type: "quote", blocks: [paragraph("To be"), paragraph("or not")] },
      { type: "code", text: "  if x:\n\n\ty()" },
      paragraph("end"),
    ]);
  });

  it("leaves hidden text out, from a run or from its style", () => {
    const body =
      p(r("seen ") + r("secret", "<w:vanish/>") + r("and more secret", "<w:vanish/>")) +
      styled(r("internal note"), "Ukryte");
    const hidden = style("Ukryte", "Hidden", "<w:rPr><w:vanish/></w:rPr>");
    const document = read(docx({ body, styles: hidden }));
    expect(text(document)).toBe("seen");
    expect(document.losses).toMatchObject([{ kind: "hidden-text", count: 2 }]);
  });
});

describe("docx lists", () => {
  const numbering =
    `<w:abstractNum w:abstractNumId="0">${level(0, "decimal", "%1.")}${level(1, "lowerLetter", "(%2)")}</w:abstractNum>` +
    `<w:abstractNum w:abstractNumId="1">${level(0, "upperRoman", "§ %1")}${level(1, "decimal", "%1.%2").replace("</w:lvl>", "<w:isLgl/></w:lvl>")}</w:abstractNum>` +
    `<w:abstractNum w:abstractNumId="2">${level(0, "bullet", "•")}</w:abstractNum>` +
    '<w:abstractNum w:abstractNumId="3"><w:numStyleLink w:val="Outline"/></w:abstractNum>' +
    `<w:abstractNum w:abstractNumId="4"><w:styleLink w:val="Outline"/>${level(0, "decimalZero", "%1)").replace("</w:lvl>", '<w:pStyle w:val="Numbered"/></w:lvl>')}</w:abstractNum>` +
    '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
    '<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>' +
    '<w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>' +
    '<w:num w:numId="4"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/></w:lvlOverride></w:num>' +
    '<w:num w:numId="5"><w:abstractNumId w:val="3"/></w:num>';

  it("nests lists, restarts deeper levels and names markers that aren't plain numbers", () => {
    const body =
      item("one", 1) + item("a", 1, 1) + item("b", 1, 1) + item("two", 1) + item("a again", 1, 1);
    expect(blocks(read(docx({ body, numbering })))).toEqual([
      {
        type: "list",
        ordered: true,
        items: [
          {
            blocks: [
              paragraph("one"),
              {
                type: "list",
                ordered: true,
                items: [
                  { blocks: [paragraph("a")], label: "(a)" },
                  { blocks: [paragraph("b")], label: "(b)" },
                ],
              },
            ],
          },
          {
            blocks: [
              paragraph("two"),
              {
                type: "list",
                ordered: true,
                items: [{ blocks: [paragraph("a again")], label: "(a)" }],
              },
            ],
          },
        ],
      },
    ]);
  });

  it("writes legal numbering in digits, keeps a section sign and continues after a gap", () => {
    const body = item("Scope", 2) + item("Terms", 2, 1) + p(r("between")) + item("Price", 2);
    expect(blocks(read(docx({ body, numbering })))).toMatchObject([
      {
        type: "list",
        items: [{ label: "§ I", blocks: [{}, { items: [{ label: "1.1" }] }] }],
      },
      paragraph("between"),
      { type: "list", start: 2, items: [{ label: "§ II" }] },
    ]);
  });

  it("restarts at a start override, follows a numbering style and reads bullets", () => {
    const styles =
      otherStyle(
        style("Outline", "Outline", '<w:pPr><w:numPr><w:numId w:val="5"/></w:numPr></w:pPr>'),
        "numbering",
      ) + style("Numbered", "Numbered", '<w:pPr><w:numPr><w:numId w:val="5"/></w:numPr></w:pPr>');
    const body =
      item("x", 1) +
      item("five", 4) +
      item("six", 1) +
      item("dot", 3) +
      styled(r("styled"), "Numbered") +
      item("off", 0);
    expect(blocks(read(docx({ body, numbering, styles })))).toMatchObject([
      { type: "list", items: [{}] },
      { type: "list", start: 5, items: [{}, {}] },
      { type: "list", ordered: false, items: [{}] },
      { type: "list", items: [{ label: "01)" }] },
      paragraph("off"),
    ]);
  });

  it("puts the number of a numbered heading in front of its text", () => {
    const styles = style(
      "H",
      "heading 2",
      '<w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr>',
    );
    const document = read(docx({ body: styled(r("Terms"), "H"), styles, numbering }));
    expect(blocks(document)).toEqual([
      { type: "heading", level: 2, content: [{ type: "text", text: "§ I Terms" }] },
    ]);
  });
});

describe("docx pages", () => {
  const rendered = "<w:r><w:lastRenderedPageBreak/><w:t>next</w:t></w:r>";
  const pageBreak = '<w:r><w:br w:type="page"/></w:r>';

  it("counts a written break and the one Word records after it once", () => {
    const body = p(r("first") + pageBreak) + p(rendered) + p(rendered);
    const document = read(docx({ body }));
    expect(document.metadata.pages).toBe(3);
    expect(document.pages.map((page) => blockText([...page.blocks]))).toEqual([
      "first",
      "next",
      "next",
    ]);
  });

  it("starts pages at pageBreakBefore and at sections that ask for one", () => {
    const section = (type: string): string => `<w:sectPr><w:type w:val="${type}"/></w:sectPr>`;
    const body =
      p(r("a"), "<w:pageBreakBefore/>") +
      p(r("b"), "<w:pageBreakBefore/>") +
      p(r("c"), section("nextPage")) +
      p(r("d"), section("nextPage")) +
      p(r("e")) +
      section("continuous");
    const document = read(docx({ body }));
    expect(document.pages.map((page) => blockText([...page.blocks]))).toEqual([
      "a",
      "b\nc",
      "d\ne",
    ]);
  });

  it("reads only the pages asked for, with their notes and losses", () => {
    const footnotes = part(
      "w:footnotes",
      '<w:footnote w:id="1">' +
        p(r("first note")) +
        "</w:footnote>" +
        '<w:footnote w:id="2">' +
        p(r("second note")) +
        "</w:footnote>",
    );
    const reference = (id: number): string => `<w:r><w:footnoteReference w:id="${id}"/></w:r>`;
    const body =
      p(r("one") + reference(1) + pageBreak) + p(r("two") + reference(2) + r("x", "<w:vanish/>"));
    const parts = [{ name: "footnotes.xml", type: "footnotes", content: footnotes }];
    const document = read(docx({ body, parts }), { pages: "2" });
    expect(document.pages.map((page) => page.number)).toEqual([2]);
    expect(document.notes.map((note) => note.id)).toEqual(["footnote-2"]);
    expect(document.losses).toMatchObject([{ kind: "hidden-text", pages: [2] }]);
  });

  it("gives a page count only when the file backs it", () => {
    const app =
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Pages>1</Pages></Properties>';
    expect(read(docx({ body: p(r("a")), app })).metadata.pages).toBe(1);
    expect(read(docx({ body: p(r("a")) })).metadata.pages).toBeUndefined();
    expect(
      read(docx({ body: p(r("a")), app: app.replace(">1<", ">9<") })).metadata.pages,
    ).toBeUndefined();
  });
});

describe("docx fields and links", () => {
  it("keeps results, makes hyperlinks and keeps internal references as text", () => {
    const body = p(
      field('HYPERLINK "https://example.org/a" \\o "tip"', r("site")) +
        r(" ") +
        field("REF _Ref1 \\h", r("Clause 4")) +
        r(" on ") +
        field('DATE \\@ "d MMMM"', r("1 May")) +
        `<w:hyperlink w:anchor="top">${r(" up")}</w:hyperlink>` +
        `<w:hyperlink r:id="rId9">${r(" out")}</w:hyperlink>` +
        '<w:fldSimple w:instr=" AUTHOR ">' +
        r(" Ann") +
        "</w:fldSimple>",
    );
    const document = read(docx({ body, links: { rId9: "https://example.org/b" } }));
    expect(blocks(document)).toEqual([
      {
        type: "paragraph",
        content: [
          {
            type: "link",
            href: "https://example.org/a",
            content: [{ type: "text", text: "site" }],
          },
          { type: "text", text: " Clause 4 on 1 May up" },
          {
            type: "link",
            href: "https://example.org/b",
            content: [{ type: "text", text: " out" }],
          },
          { type: "text", text: " Ann" },
        ],
      },
    ]);
    expect(document.losses).toMatchObject([{ kind: "internal-link", count: 2 }]);
  });

  it("leaves a generated table of contents out, its page breaks still counted", () => {
    const toc =
      p(r("Before")) +
      p(
        '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> TOC \\o </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
          field("PAGEREF _Toc1", r("Intro 1")),
      ) +
      p(
        '<w:r><w:br w:type="page"/></w:r>' +
          r("Outro 2") +
          '<w:r><w:fldChar w:fldCharType="end"/></w:r>',
      ) +
      p(r("After"));
    const sdt = `<w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val="Table of Contents"/></w:docPartObj></w:sdtPr><w:sdtContent>${p(r("Contents"))}</w:sdtContent></w:sdt>`;
    const document = read(docx({ body: toc + sdt }));
    expect(text(document)).toBe("Before\nAfter");
    expect(document.metadata.pages).toBe(2);
    expect(document.losses).toMatchObject([{ kind: "contents", count: 2 }]);
  });

  it("shows form fields and check boxes as their value", () => {
    const box = (state: string): string =>
      `<w:ffData><w:checkBox><w:default w:val="0"/>${state}</w:checkBox></w:ffData>`;
    const dropdown =
      '<w:ffData><w:ddList><w:result w:val="1"/><w:listEntry w:val="red"/><w:listEntry w:val="green"/></w:ddList></w:ffData>';
    const control = `<w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val="1"/></w14:checkbox></w:sdtPr><w:sdtContent>${r("☐")}</w:sdtContent></w:sdt>`;
    const body = p(
      field("FORMCHECKBOX", "", box("<w:checked/>")) +
        field("FORMCHECKBOX", "", box("")) +
        field("FORMDROPDOWN", "", dropdown) +
        control,
    );
    expect(text(read(docx({ body })))).toBe("☒☐green☒");
  });

  it("does not let a field that never ends hide the rest of the file", () => {
    const body =
      p(
        '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> TOC </w:instrText></w:r>',
      ) + p(r("still here"));
    expect(text(read(docx({ body })))).toBe("still here");
  });
});

describe("docx characters and changes", () => {
  it("reads special characters and symbol fonts, and reports the unknown ones", () => {
    const body = p(
      '<w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:noBreakHyphen/><w:t>c</w:t><w:br/><w:sym w:font="Wingdings" w:char="F0FC"/><w:sym w:font="Symbol" w:char="F061"/></w:r>' +
        r("\uF062", '<w:rFonts w:ascii="Symbol"/>') +
        '<w:r><w:sym w:font="Webdings" w:char="F0AA"/></w:r>',
    );
    const document = read(docx({ body }));
    expect(text(document)).toBe("a\tb\u2011c\n✓αβ\uFFFD");
    expect(losses(document)).toEqual(["unmapped-text"]);
  });

  it("keeps insertions and moved text at its new place, and leaves deletions out", () => {
    const body =
      p(
        r("kept ") +
          `<w:ins>${r("added ")}</w:ins><w:del><w:r><w:delText>gone</w:delText></w:r></w:del>`,
      ) +
      p(`<w:moveFrom>${r("moved")}</w:moveFrom>`) +
      p(`<w:moveTo>${r("moved")}</w:moveTo>`) +
      p(r("joined "), "<w:rPr><w:del/></w:rPr>") +
      p(r("together"));
    const document = read(docx({ body }));
    expect(text(document)).toBe("kept added\nmoved\njoined together");
    expect(document.losses).toMatchObject([{ kind: "deleted-text", count: 1 }]);
  });

  it("reads one branch of alternate content, so a text box appears once", () => {
    const box = `<w:txbxContent>${p(r("In the box"))}</w:txbxContent>`;
    const choice = `<mc:Choice Requires="wps"><w:drawing><wp:anchor><wp:docPr id="1" name="Box"/><a:graphic><a:graphicData><wps:wsp><wps:txbx>${box}</wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice>`;
    const fallback = `<mc:Fallback><w:pict><v:shape><v:textbox>${box}</v:textbox></v:shape></w:pict></mc:Fallback>`;
    const body = p(
      r("Anchor") + `<w:r><mc:AlternateContent>${choice}${fallback}</mc:AlternateContent></w:r>`,
    );
    expect(blocks(read(docx({ body })))).toEqual([paragraph("Anchor"), paragraph("In the box")]);
  });

  it("writes equations as LaTeX", () => {
    const fraction =
      "<m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f>";
    const body =
      p(r("Half: ") + `<m:oMath>${fraction}</m:oMath>`) +
      `<m:oMathPara><m:oMath>${fraction}</m:oMath></m:oMathPara>`;
    expect(blocks(read(docx({ body })))).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Half: " },
          { type: "math", text: "\\frac{1}{2}", notation: "latex" },
        ],
      },
      {
        type: "paragraph",
        content: [{ type: "math", text: "\\frac{1}{2}", notation: "latex", display: true }],
      },
    ]);
  });
});

describe("docx tables", () => {
  it("reads spans, merges, header rows, a gap before and controls around cells", () => {
    const table =
      "<w:tbl>" +
      row(cell("Name", '<w:gridSpan w:val="2"/>') + cell("Total"), "<w:tblHeader/>") +
      row(cell("tall", '<w:vMerge w:val="restart"/>') + cell("x") + cell("1")) +
      row(
        cell("", "<w:vMerge/>") +
          `<w:sdt><w:sdtContent>${cell("y")}</w:sdtContent></w:sdt>` +
          cell("2"),
      ) +
      row(cell("wide", '<w:hMerge w:val="restart"/>') + cell("", "<w:hMerge/>") + cell("3")) +
      row(cell("late"), '<w:gridBefore w:val="2"/>') +
      row(cell("deleted"), "<w:del/>") +
      "</w:tbl>";
    const document = read(docx({ body: table }));
    const filled = (content: string) => ({ blocks: [paragraph(content)] });
    expect(blocks(document)).toEqual([
      {
        type: "table",
        headerRows: 1,
        rows: [
          { cells: [{ ...filled("Name"), colSpan: 2 }, filled("Total")] },
          { cells: [{ ...filled("tall"), rowSpan: 2 }, filled("x"), filled("1")] },
          { cells: [filled("y"), filled("2")] },
          { cells: [{ ...filled("wide"), colSpan: 2 }, filled("3")] },
          { cells: [{ blocks: [], colSpan: 2 }, filled("late")] },
        ],
      },
    ]);
    expect(losses(document)).toEqual(["deleted-text"]);
  });

  it("caps an absurd span", () => {
    const table = `<w:tbl>${row(cell("a", '<w:gridSpan w:val="999999999"/>'))}</w:tbl>`;
    expect(blocks(read(docx({ body: table })))).toMatchObject([
      { rows: [{ cells: [{ colSpan: 1000 }] }] },
    ]);
  });
});

describe("docx objects and parts", () => {
  const picture = (properties: string): string =>
    `<w:r><w:drawing><wp:inline>${properties}<a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="img"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  const image = { name: "media/image1.png", type: "image", content: "PNG", id: "img" };

  it("attaches pictures with their description, and asks for none on decorative ones", () => {
    const decorative =
      '<wp:docPr id="2" name="b"><a:extLst><a:ext><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst></wp:docPr>';
    const body =
      p(picture('<wp:docPr id="1" name="a" descr="A cat"/>')) +
      p(picture(decorative)) +
      p(picture('<wp:docPr id="3" name="c"/>'));
    const document = read(docx({ body, parts: [image] }));
    expect(blocks(document).map((block) => block.type === "paragraph" && block.content[0])).toEqual(
      [
        { type: "image", attachment: "image1.png", alt: "A cat" },
        { type: "image", attachment: "image1.png" },
        { type: "image", attachment: "image1.png" },
      ],
    );
    expect(document.attachments.map((one) => [one.name, one.mediaType])).toEqual([
      ["image1.png", "image/png"],
    ]);
    expect(document.losses).toMatchObject([{ kind: "image-without-alt", count: 1 }]);
  });

  it("reads charts as tables and reports objects, shapes, macros and imported chunks", () => {
    const chart = part(
      "c:chartSpace",
      '<c:chart><c:plotArea><c:barChart><c:ser><c:cat><c:strLit><c:pt idx="0"><c:v>May</c:v></c:pt></c:strLit></c:cat><c:val><c:numLit><c:pt idx="0"><c:v>7</c:v></c:pt></c:numLit></c:val></c:ser></c:barChart></c:plotArea></c:chart>',
    );
    const body =
      p(
        '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData><c:chart r:id="chart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>',
      ) +
      p(
        '<w:r><w:object><v:shape><v:imagedata r:id="img"/></v:shape><o:OLEObject/></w:object></w:r>',
      ) +
      p("<w:r><w:pict><v:line/></w:pict></w:r>") +
      p('<w:r><w:pict><v:rect o:hr="t"/></w:pict></w:r>') +
      '<w:altChunk r:id="chunk"/>';
    const parts = [
      { name: "charts/chart1.xml", type: "chart", content: chart, id: "chart" },
      image,
      { name: "vbaProject.bin", type: "vbaProject", content: "x" },
    ];
    const document = read(docx({ body, parts }));
    expect(blocks(document).map((block) => block.type)).toEqual(["table", "paragraph", "rule"]);
    expect(text(document)).toContain("May\t7");
    expect(losses(document).toSorted()).toEqual([
      "drawing",
      "image-without-alt",
      "macro",
      "object",
      "object",
    ]);
  });

  it("reads the texts of a SmartArt diagram from its data", () => {
    const data = part(
      "dgm:dataModel",
      '<dgm:ptLst><dgm:pt type="doc"/><dgm:pt><dgm:t><a:p><a:r><a:t>Plan</a:t></a:r></a:p></dgm:t></dgm:pt><dgm:pt type="pres"><dgm:t><a:p><a:r><a:t>layout</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst>',
    );
    const body = p(
      '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData><dgm:relIds r:dm="data"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>',
    );
    const document = read(
      docx({
        body,
        parts: [{ name: "diagrams/data1.xml", type: "diagramData", content: data, id: "data" }],
      }),
    );
    expect(blocks(document)).toEqual([paragraph("Plan")]);
  });

  it("reads footnotes and comments, separators aside", () => {
    const footnotes = part(
      "w:footnotes",
      `<w:footnote w:id="-1" w:type="separator">${p("<w:r><w:separator/></w:r>")}</w:footnote><w:footnote w:id="1">${p("<w:r><w:footnoteRef/></w:r><w:r><w:tab/><w:t>See it.</w:t></w:r>")}</w:footnote>`,
    );
    const comments = part(
      "w:comments",
      `<w:comment w:id="0" w:author="Bob" w:date="2024-03-04T10:11:12Z">${p(r("Why?"))}</w:comment>`,
    );
    const body = p(
      r("Text") +
        '<w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:commentReference w:id="0"/></w:r>',
    );
    const parts = [
      { name: "footnotes.xml", type: "footnotes", content: footnotes },
      { name: "comments.xml", type: "comments", content: comments },
    ];
    const document = read(docx({ body, parts }));
    expect(document.notes).toEqual([
      { id: "footnote-1", kind: "footnote", blocks: [paragraph("See it.")] },
      {
        id: "comment-0",
        kind: "comment",
        author: "Bob",
        date: "2024-03-04T10:11:12Z",
        blocks: [paragraph("Why?")],
      },
    ]);
  });

  it("keeps each distinct header and footer once and drops a bare page number", () => {
    const header = (content: string): string => part("w:hdr", p(content));
    const reference = (kind: string, id: string): string =>
      `<w:${kind}Reference w:type="default" r:id="${id}"/>`;
    const body =
      p(r("a"), `<w:sectPr>${reference("header", "h1")}${reference("footer", "f1")}</w:sectPr>`) +
      p(r("b")) +
      `<w:sectPr>${reference("header", "h2")}${reference("footer", "f2")}</w:sectPr>`;
    const parts = [
      { name: "header1.xml", type: "header", content: header(r("Acme")), id: "h1" },
      { name: "header2.xml", type: "header", content: header(r("Acme")), id: "h2" },
      {
        name: "footer1.xml",
        type: "footer",
        content: header(r("- ") + field("PAGE", r("3")) + r(" -")),
        id: "f1",
      },
      {
        name: "footer2.xml",
        type: "footer",
        content: header(r("Draft ") + field("PAGE", r("3"))),
        id: "f2",
      },
    ];
    const document = read(docx({ body, parts }));
    expect(document.header).toEqual([paragraph("Acme")]);
    expect(document.footer).toEqual([paragraph("Draft 3")]);
  });

  it("takes the language of the styles when the properties have none", () => {
    const styles =
      '<w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="pl-PL"/></w:rPr></w:rPrDefault></w:docDefaults>';
    const core =
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Umowa</dc:title></cp:coreProperties>';
    const document = inspect(docx({ body: p(r("x")), styles, core }));
    expect(document.metadata).toEqual({ title: "Umowa", language: "pl-PL" });
  });
});

describe("docx damage", () => {
  it("refuses a file without a body and reads a cut off one as far as it goes", () => {
    expect(() => read(docx({ body: p(r("x")) }).subarray(0, 100))).toThrow();
    const bytes = docx({ body: p(r("start")) + "<w:p><w:r><w:t>cut" });
    const document = read(bytes);
    expect(text(document)).toBe("start\ncut");
    expect(losses(document)).toContain("damaged");
  });

  it("survives deeply nested tables", () => {
    const deep =
      "<w:tbl><w:tr><w:tc>".repeat(200) + p(r("deep")) + "</w:tc></w:tr></w:tbl>".repeat(200);
    expect(text(read(docx({ body: deep })))).toBe("deep");
  });
});

describe("docx page breaks inside a table of contents", () => {
  it("still counts the page Word recorded inside the part left out", () => {
    const mark = (type: string): string => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`;
    const entry = (content: string): string => p(content);
    const body =
      p(r("cover"), "<w:pageBreakBefore/>") +
      p('<w:r><w:br w:type="page"/></w:r>') +
      entry(
        mark("begin") +
          "<w:r><w:instrText> TOC </w:instrText></w:r>" +
          mark("separate") +
          r("Intro 1"),
      ) +
      entry("<w:r><w:lastRenderedPageBreak/><w:t>Scope 2</w:t></w:r>" + mark("end")) +
      p(r("after"));
    const document = read(docx({ body }));
    expect(document.metadata.pages).toBe(3);
    expect(document.pages.map((page) => blockText([...page.blocks]))).toEqual([
      "cover",
      "",
      "after",
    ]);
  });
});

const complex = (instruction: string): string =>
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instruction} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;

describe("docx fields without a result", () => {
  it("shows what MACROBUTTON and SYMBOL draw and reports EQ", () => {
    const body =
      p(r("To: ") + complex("MACROBUTTON NoMacro [Click here and type name]")) +
      p(complex('SYMBOL 169 \\f "Times"') + complex('SYMBOL 252 \\f "Wingdings"')) +
      p(complex("SYMBOL 128")) +
      p(r("Half: ") + complex("EQ \\f(1,2)")) +
      p(`<w:fldSimple w:instr=" MACROBUTTON Go Press here "/>`);
    const document = read(docx({ body }));
    expect(text(document)).toBe("To: [Click here and type name]\n©✓\n€\nHalf:\nPress here");
    expect(losses(document)).toEqual(["equation"]);
  });

  it("reads an instruction with an open quote once", () => {
    const body = p(field(`HYPERLINK "${'\\"'.repeat(100_000)}`, r("still here")));
    expect(text(read(docx({ body })))).toBe("still here");
  });
});

describe("docx fields that save no result", () => {
  it("records a formula, and keeps the words a button has outside the instruction", () => {
    const loose =
      '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> MACROBUTTON X </w:instrText></w:r>' +
      r("[Click me]") +
      '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
    const body =
      p(r("T: ") + complex("REF x")) +
      p(r("A: ") + '<w:fldSimple w:instr=" AUTHOR "/>' + complex('XE "index"')) +
      p(r("M: ") + loose);
    const document = read(docx({ body }));
    expect(text(document)).toBe("T:\nA:\nM: [Click me]");
    expect(document.losses).toMatchObject([{ kind: "formula", count: 2 }]);
  });

  it.each([
    ["Page ", " of "],
    ["Strona ", " z "],
    ["- ", " / "],
  ])("drops a footer that is only %j and %j around page fields", (before, between) => {
    const numbers = complex("PAGE") + r(between) + complex("NUMPAGES");
    const footer = part("w:ftr", p(r(before) + numbers));
    const body = p(r("x")) + '<w:sectPr><w:footerReference w:type="default" r:id="f"/></w:sectPr>';
    const parts = [{ name: "footer1.xml", type: "footer", content: footer, id: "f" }];
    const document = read(docx({ body, parts }));
    expect(document.footer).toBeUndefined();
    expect(document.losses).toEqual([]);
  });

  it("reads millions of escapes in one instruction", () => {
    const body = p(field(`HYPERLINK "${'\\"'.repeat(5_000_000)}"`, r("still here")));
    expect(text(read(docx({ body })))).toBe("still here");
  });
});

describe("docx bullets that mean something else", () => {
  const bullet = (id: number, mark: string): string =>
    `<w:abstractNum w:abstractNumId="${id}">${level(0, "bullet", mark)}</w:abstractNum>`;
  const numbering =
    `<w:abstractNum w:abstractNumId="1">${level(0, "decimal", "%1.")}</w:abstractNum>` +
    bullet(2, " ") +
    bullet(3, "☐") +
    bullet(4, "☒") +
    [1, 2, 3, 4]
      .map((id) => `<w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`)
      .join("");

  it("goes on with the item before under a blank bullet", () => {
    const body = item("first", 1) + item("more of first", 2) + item("second", 1);
    expect(blocks(read(docx({ body, numbering })))).toEqual([
      {
        type: "list",
        ordered: true,
        items: [
          { blocks: [paragraph("first"), paragraph("more of first")] },
          { blocks: [paragraph("second")] },
        ],
      },
    ]);
  });

  it("makes one task list of box bullets", () => {
    const body = item("todo", 3) + item("done", 4);
    expect(blocks(read(docx({ body, numbering })))).toEqual([
      {
        type: "list",
        ordered: false,
        items: [
          { blocks: [paragraph("todo")], checked: false },
          { blocks: [paragraph("done")], checked: true },
        ],
      },
    ]);
  });
});

describe("docx links on pictures", () => {
  const image = { name: "media/image1.png", type: "image", content: "PNG", id: "img" };
  const picture = (outer: string, inner: string): string =>
    `<w:r><w:drawing><wp:inline><wp:docPr id="1" name="i" descr="logo">${outer}</wp:docPr><a:graphic><a:graphicData><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="i">${inner}</pic:cNvPr></pic:nvPicPr><pic:blipFill><a:blip r:embed="img"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  const linked = (href: string): Block => ({
    type: "paragraph",
    content: [
      {
        type: "link",
        href,
        content: [{ type: "image", attachment: "image1.png", alt: "logo" }],
      },
    ],
  });

  it("wraps the picture in the link of the drawing or of the picture itself", () => {
    const click = '<a:hlinkClick r:id="rL"/>';
    const body = p(picture(click, "")) + p(picture("", click));
    const links = { rL: "https://example.com/" };
    expect(blocks(read(docx({ body, links, parts: [image] })))).toEqual([
      linked("https://example.com/"),
      linked("https://example.com/"),
    ]);
  });

  it("reports a picture link that stays inside the document", () => {
    const body = p(picture('<a:hlinkClick r:id="rL"/>', ""));
    const document = read(docx({ body, links: { rL: "#mark" }, parts: [image] }));
    expect(losses(document)).toEqual(["internal-link"]);
  });
});

describe("docx charts", () => {
  const points = (values: readonly string[], code = ""): string =>
    `<c:numLit>${code && `<c:formatCode>${code}</c:formatCode>`}${values.map((value, at) => `<c:pt idx="${at}"><c:v>${value}</c:v></c:pt>`).join("")}</c:numLit>`;
  const chartOf = (categories: string, values: string): Uint8Array => {
    const content = part(
      "c:chartSpace",
      `<c:chart><c:plotArea><c:barChart><c:ser><c:cat>${categories}</c:cat><c:val>${values}</c:val></c:ser></c:barChart></c:plotArea></c:chart>`,
    );
    const body = p(
      '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData><c:chart r:id="chart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>',
    );
    return docx({
      body,
      parts: [{ name: "charts/chart1.xml", type: "chart", content, id: "chart" }],
    });
  };

  it("writes dates and percentages as the chart formats them", () => {
    const document = read(chartOf(points(["45292"], "yyyy-mm-dd"), points(["0.25"], "0%")));
    expect(text(document)).toContain("2024-01-01\t25%");
  });

  it("reports the points it cuts", () => {
    const many = Array.from({ length: 1200 }, () => "1");
    const document = read(chartOf(points(many), points(many)));
    expect(document.losses).toMatchObject([{ kind: "truncated", detail: "chart" }]);
  });
});

describe("docx readings and parts", () => {
  it("puts a ruby reading after its base and reports subdocuments and content parts", () => {
    const ruby = `<w:r><w:ruby><w:rt>${r("kan")}</w:rt><w:rubyBase>${r("漢")}</w:rubyBase></w:ruby></w:r>`;
    const body = p(ruby) + p('<w:subDoc r:id="s"/>') + p('<w:r><w:contentPart r:id="x"/></w:r>');
    const document = read(docx({ body }));
    expect(text(document)).toBe("漢(kan)");
    expect(document.losses.map((loss) => loss.detail)).toEqual(["subdocument", "content part"]);
  });
});

describe("docx work that multiplies", () => {
  const header = (
    content: string,
  ): { name: string; type: string; content: string; id: string } => ({
    name: "header1.xml",
    type: "header",
    content: part("w:hdr", content),
    id: "h",
  });
  const sections = (ids: readonly string[]): string =>
    `<w:sectPr>${ids.map((id) => `<w:headerReference w:type="default" r:id="${id}"/>`).join("")}</w:sectPr>`;

  it("checks a header of long text and many page numbers once through", () => {
    const number = '<w:fldSimple w:instr=" PAGE "><w:r><w:t>3</w:t></w:r></w:fldSimple>';
    const content = p(r("a".repeat(1_000_000)) + number.repeat(5000));
    const document = read(docx({ body: p(r("a")) + sections(["h"]), parts: [header(content)] }));
    expect(document.header).toHaveLength(1);
  });

  it("reads a header once however its path is spelled", () => {
    const content = p(
      '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData><a:blip r:embed="none"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>' +
        r("Acme"),
    );
    const bytes = docx({
      body: p(r("a")) + sections(["h", "other"]),
      parts: [header(content)],
      aliases: [{ name: "HEADER1.xml", type: "header", id: "other" }],
    });
    expect(read(bytes).losses).toMatchObject([{ kind: "damaged", count: 1 }]);
  });

  it("stops a diagram named over and over at the size limit", () => {
    const data = part(
      "dgm:dataModel",
      `<dgm:ptLst><dgm:pt><dgm:t><a:p><a:r><a:t>${"x".repeat(10_000)}</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst>`,
    );
    const drawing =
      '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData><dgm:relIds r:dm="data"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
    const parts = [{ name: "diagrams/data1.xml", type: "diagramData", content: data, id: "data" }];
    const bytes = docx({ body: p(drawing.repeat(500)), parts });
    expect(() => read(bytes, { maxBytes: 2_000_000 })).toThrow(LimitError);
  });

  it("stops one long address shared by many links at the size limit", () => {
    const body = p(`<w:hyperlink r:id="long">${r("x")}</w:hyperlink>`.repeat(500));
    const bytes = docx({ body, links: { long: `https://example.com/${"a".repeat(10_000)}` } });
    expect(() => read(bytes, { maxBytes: 2_000_000 })).toThrow(LimitError);
  });

  it("reads each style and abstract list once", () => {
    const junk = "<w:x/>".repeat(50_000);
    const styles =
      `<w:style w:type="paragraph" w:styleId="base">${junk}<w:name w:val="base"/></w:style>` +
      Array.from(
        { length: 2000 },
        (_, at) =>
          `<w:style w:type="paragraph" w:styleId="s${at}"><w:basedOn w:val="base"/></w:style>`,
      ).join("");
    const numbering =
      `<w:abstractNum w:abstractNumId="0">${junk}${level(0, "decimal", "%1.")}</w:abstractNum>` +
      Array.from(
        { length: 2000 },
        (_, at) => `<w:num w:numId="${at + 1}"><w:abstractNumId w:val="0"/></w:num>`,
      ).join("");
    const body = Array.from({ length: 2000 }, (_, at) =>
      p(r("x"), `<w:pStyle w:val="s${at}"/><w:numPr><w:numId w:val="${at + 1}"/></w:numPr>`),
    ).join("");
    expect(read(docx({ body, styles, numbering })).pages).toHaveLength(1);
  });
});
