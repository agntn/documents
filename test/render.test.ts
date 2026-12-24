import { describe, expect, it } from "vite-plus/test";
import { LimitError } from "../src/core/errors.ts";
import { toMarkdown, type RenderOptions } from "../src/core/markdown.ts";
import type { Block, Document, Inline, ListItem, Mark, Page } from "../src/core/model.ts";
import { toText } from "../src/core/text.ts";

const run = (text: string, ...marks: readonly Mark[]): Inline => ({
  type: "text",
  text,
  ...(marks.length > 0 && { marks }),
});
const paragraph = (...content: readonly Inline[]): Block => ({ type: "paragraph", content });

const link = (href: string, ...content: readonly Inline[]): Inline => ({
  type: "link",
  href,
  content,
});
const LINE: Inline = { type: "break" };

/* A document made by hand: the model is plain data, no reader needed. */
function documentOf(blocks: readonly Block[], more: Partial<Document> = {}): Document {
  return {
    format: "test",
    metadata: {},
    outline: [],
    notes: [],
    attachments: [],
    losses: [],
    pages: [{ kind: "page", number: 1, blocks }],
    ...more,
  };
}

function markdown(blocks: readonly Block[], options?: RenderOptions): string {
  return toMarkdown(documentOf(blocks), options).text.trimEnd();
}

describe("toMarkdown", () => {
  /* Every expectation here was read back by pandoc as the text and marks on the left. */
  it.each<[string, Inline[], string]>([
    ["marks inside marks", [run("a", "bold"), run("b", "bold", "italic")], "**a*b***"],
    ["spaces outside the marks", [run("bold ", "bold"), run("text")], "**bold** text"],
    [
      "tags where the stars wouldn't close",
      [run("Name:", "bold"), run("Ori")],
      "<strong>Name:</strong>Ori",
    ],
    ["code inside other marks", [run("a|b", "code", "bold")], "**`a|b`**"],
    ["a backtick in code", [run("a`b", "code")], "``a`b``"],
    ["two tildes at the edge of a strike", [run("a~", "strike")], "<del>a\\~</del>"],
    ["a backslash before a mark", [run("a\\", "bold")], "**a\\\\**"],
    ["snake case", [run("snake_case and _x_")], "snake_case and \\_x\\_"],
    ["a product", [run("5 * 3, 5*3")], "5 * 3, 5\\*3"],
    ["a citation, not a link", [run("see [1] and [a](b)")], "see [1] and [a\\](b)"],
    ["an entity as text", [run("&amp; & <b> < 5")], "&amp;amp; & \\<b> < 5"],
    ["superscript", [run("m"), run("2", "superscript")], "m<sup>2</sup>"],
    ["control characters", [run("a\u0007b\u00ADc\nd")], "abc d"],
    ["a path before a mark ends", [run("C:\\temp\\ ", "bold"), run("is")], "**C:\\temp\\\\** is"],
    ["a tilde that would close", [run("~5 ms, not 6~")], "~5 ms, not 6\\~"],
    ["a tilde next to a strike", [run("~5 and "), run("gone", "strike")], "\\~5 and ~~gone~~"],
    ["a star that loses its space", [run("a * ", "bold"), run("b")], "**a \\*** b"],
    [
      "an address that is plain",
      [run("see https://e.com/a_b, or not")],
      "see https://e.com/a_b, or not",
    ],
    [
      "an address with syntax in it",
      [run("(https://en.wikipedia.org/wiki/Foo_(bar)), www.e.com/_x/ or www.e.com/~y")],
      "(<https://en.wikipedia.org/wiki/Foo_(bar)>), [www.e.com/\\_x/](http://www.e.com/_x/) or www.e.com/~y",
    ],
    [
      "an address with a note behind it",
      [run("https://e.com/a"), link("https://b.org", run("b"))],
      "<https://e.com/a>[b](https://b.org)",
    ],
    [
      "an exclamation before a link",
      [run("Wow!"), link("http://a/b", run("c"))],
      "Wow\\![c](http://a/b)",
    ],
    ["breaks at the ends", [LINE, run("a"), LINE, run("b"), LINE], "a\\\nb"],
    [
      "a mark after a sign only some parsers call punctuation",
      [run("5€"), run("(a)", "bold"), run(", 20€")],
      "5€<strong>(a)</strong>, 20€",
    ],
    ["an address of a file server", [run("ftp://h.org/a_b_/c")], "<ftp://h.org/a_b_/c>"],
  ])("keeps %s", (_, content, expected) => {
    expect(markdown([paragraph(...content)])).toBe(expected);
  });

  it.each([
    ["# not a heading", "\\# not a heading"],
    ["1. not a list", "1\\. not a list"],
    ["- not a list", "\\- not a list"],
    ["> not a quote", "\\> not a quote"],
    ["---", "\\---"],
    ["1.5 is fine", "1.5 is fine"],
    ["#tag", "#tag"],
    ["\u00A0* two", "\\* two"],
    ["--- ---", "\\--- ---"],
    ["--- | ---", "\\--- | ---"],
    ["[a]: b", "[a]\\: b"],
  ])("keeps %j a paragraph", (text, expected) => {
    expect(markdown([paragraph(run(text))])).toBe(expected);
  });

  it("writes nested lists and loosens one whose numbers start past 1", () => {
    const item = (text: string, ...nested: readonly Block[]) => ({
      blocks: [paragraph(run(text)), ...nested],
    });
    const inner = (start?: number): Block => ({
      type: "list",
      ordered: true,
      ...(start !== undefined && { start }),
      items: [item("b")],
    });
    const list = (nested: Block): Block => ({
      type: "list",
      ordered: false,
      items: [item("a", nested), item("c")],
    });
    expect(markdown([list(inner())])).toBe("- a\n  1. b\n- c");
    expect(markdown([list(inner(4))])).toBe("- a\n\n  4. b\n\n- c");
  });

  it("keeps the labels other clauses refer to", () => {
    const item = (label: string, text: string) => ({ label, blocks: [paragraph(run(text))] });
    const list: Block = {
      type: "list",
      ordered: true,
      items: [item("(a)", "first"), item("1.2.", "second")],
    };
    expect(markdown([list])).toBe("- (a) first\n- 1.2. second");
    expect(toText(documentOf([list])).text).toBe("(a) first\n1.2. second\n");
  });

  it("writes numbers Markdown can't count as text", () => {
    const item = (text: string, label?: string) => ({
      blocks: [paragraph(run(text))],
      ...(label !== undefined && { label }),
    });
    const list = (start: number, ...items: readonly ListItem[]): Block => ({
      type: "list",
      ordered: true,
      start,
      items,
    });
    expect(markdown([list(-1, item("a"), item("b"))])).toBe("- -1. a\n- 0\\. b");
    expect(markdown([list(1, item("a", "2."), item("b", "1."))])).toBe("- 2\\. a\n- 1\\. b");
  });

  it("keeps two numbered lists inside one item apart", () => {
    const list = (start: number, text: string): Block => ({
      type: "list",
      ordered: true,
      start,
      items: [{ blocks: [paragraph(run(text))] }],
    });
    const outer: Block = {
      type: "list",
      ordered: false,
      items: [{ blocks: [paragraph(run("a")), list(1, "x"), list(5, "y")] }],
    };
    expect(markdown([outer])).toBe("- a\n\n  1. x\n\n  <!-- -->\n\n  5. y");
  });

  it("points an image at its attachment, or at the address it was linked from", () => {
    const image = (from: object): Block => paragraph({ type: "image", alt: "a]b", ...from });
    expect(markdown([image({ attachment: "logo 1.png" })])).toBe("![a\\]b](<logo 1.png>)");
    expect(markdown([image({ href: "https://e.com/x.png" })])).toBe(
      "![a\\]b](https://e.com/x.png)",
    );
  });

  it("keeps two lists in a row apart", () => {
    const list: Block = {
      type: "list",
      ordered: false,
      items: [{ blocks: [paragraph(run("a"))], checked: true }],
    };
    expect(markdown([list, list])).toBe("- [x] a\n\n<!-- -->\n\n- [x] a");
  });

  it("writes tables with pipes, breaks and spans, and counts what it flattened", () => {
    const cell = (...content: readonly Inline[]) => ({ blocks: [paragraph(...content)] });
    const table: Block = {
      type: "table",
      headerRows: 1,
      rows: [
        { cells: [{ ...cell(run("wide")), colSpan: 2 }] },
        { cells: [cell(run("a|b")), cell(run("x"), { type: "break" }, run("y"))] },
      ],
    };
    const { text, losses } = toMarkdown(documentOf([table]));
    expect(text).toBe("| wide |  |\n| --- | --- |\n| a\\|b | x<br>y |\n");
    expect(losses.map(({ message }) => message)).toEqual(["1 merged cell flattened on page 1"]);
  });

  it("escapes every pipe in a cell, wherever it stands", () => {
    const row = (...blocks: readonly Block[]) => ({ cells: [{ blocks }] });
    const table: Block = {
      type: "table",
      rows: [
        row(paragraph(link("http://a/?q=a|b", run("l")))),
        row(paragraph({ type: "image", alt: "a|b", attachment: "c.png" })),
        row(paragraph({ type: "math", text: "|x|", notation: "latex" })),
        row({ type: "code", text: "a|b\n\nc" }),
      ],
    };
    expect(markdown([table]).split("\n").slice(2)).toEqual([
      "| [l](http://a/?q=a\\|b) |",
      "| ![a\\|b](c.png) |",
      "| $\\|x\\|$ |",
      "| `a\\|b`<br><br>`c` |",
    ]);
  });

  it("keeps notes, links and pictures of a table inside a table", () => {
    const inner: Block = {
      type: "table",
      rows: [
        {
          cells: [
            { blocks: [paragraph(run("in"), { type: "note", note: "n" })] },
            { blocks: [paragraph(link("http://a/b", run("docs")))] },
          ],
        },
        { cells: [{ blocks: [paragraph({ type: "image", alt: "sales", attachment: "s.png" })] }] },
      ],
    };
    const document = documentOf([{ type: "table", rows: [{ cells: [{ blocks: [inner] }] }] }], {
      notes: [{ id: "n", kind: "footnote", blocks: [paragraph(run("note"))] }],
    });
    const { text, losses } = toMarkdown(document);
    expect(text).toContain("| in[^1], [docs](http://a/b)<br>![sales](s.png) |");
    expect(text).toContain("[^1]: note");
    expect(losses).toMatchObject([{ kind: "nested-table", count: 1 }]);
    expect(toText(document).text).toBe("in[1] docs [sales]\n\n[1] note\n");
  });

  it("gives a few wide spans no gigabytes of empty cells", () => {
    const cell = (colSpan: number) => ({ blocks: [paragraph(run("a"))], colSpan });
    const table: Block = {
      type: "table",
      rows: [
        { cells: Array.from({ length: 1000 }, () => cell(1000)) },
        ...Array.from({ length: 5000 }, () => ({ cells: [cell(1)] })),
      ],
    };
    expect(markdown([table]).length).toBeLessThan(5_000_000);
  });

  it("counts the empty cells of many wide tables, not only their text", () => {
    const cell = (colSpan: number) => ({ blocks: [paragraph(run("x"))], colSpan });
    const table: Block = {
      type: "table",
      rows: [
        { cells: Array.from({ length: 17 }, () => cell(1000)) },
        ...Array.from({ length: 240 }, () => ({ cells: [cell(1)] })),
      ],
    };
    const document = documentOf(Array.from({ length: 12 }, () => table));
    expect(() => toMarkdown(document)).toThrow(LimitError);
  }, 60_000);

  it("looks at a line of blanks once", () => {
    const text = `-${" ".repeat(200_000)}x`;
    expect(markdown([paragraph(run(text))])).toBe(`\\${text}`);
  });

  it("stops when one text used over and over grows past the limit", () => {
    const long: Block = { type: "code", text: "x".repeat(50_000_000) };
    const document = documentOf([long, long, long]);
    expect(() => toMarkdown(document)).toThrow(LimitError);
    expect(() => toText(document)).toThrow(LimitError);
  });

  it("leaves the header line empty when no row names the columns", () => {
    const table: Block = { type: "table", rows: [{ cells: [{ blocks: [paragraph(run("1"))] }] }] };
    expect(markdown([table])).toBe("|  |\n| --- |\n| 1 |");
  });

  it("numbers footnotes by first use and names who commented", () => {
    const document = documentOf(
      [
        paragraph(
          run("a"),
          { type: "note", note: "f9" },
          { type: "note", note: "k" },
          { type: "note", note: "gone" },
        ),
      ],
      {
        notes: [
          {
            id: "k",
            kind: "comment",
            author: "Ori",
            date: "2026-01-02T03:04:05Z",
            blocks: [paragraph(run("why?"))],
          },
          {
            id: "f9",
            kind: "footnote",
            blocks: [paragraph(run("first")), paragraph(run("second"))],
          },
        ],
      },
    );
    expect(toMarkdown(document).text).toBe(
      "a[^1][^c1]\n\n[^1]: first\n\n    second\n\n[^c1]: Comment by Ori, 2026-01-02: why?\n",
    );
  });

  it("gives a list or a table after an intro a place of its own", () => {
    const list: Block = {
      type: "list",
      ordered: false,
      items: [{ blocks: [paragraph(run("one"))] }, { blocks: [paragraph(run("two"))] }],
    };
    const slide: Page = { kind: "slide", number: 1, blocks: [], speakerNotes: [list] };
    expect(toMarkdown(documentOf([], { pages: [slide] })).text).toBe(
      "> **Notes:**\n>\n> - one\n> - two\n",
    );
    const comment = documentOf([paragraph(run("a"), { type: "note", note: "c" })], {
      notes: [{ id: "c", kind: "comment", author: "Al", blocks: [list] }],
    });
    expect(toMarkdown(comment).text).toBe(
      "a[^c1]\n\n[^c1]: Comment by Al:\n\n    - one\n    - two\n",
    );
  });

  it("escapes link targets and keeps an empty link visible", () => {
    expect(markdown([paragraph(link("https://e.com/a (b)", run("x")))])).toBe(
      "[x](<https://e.com/a (b)>)",
    );
    expect(markdown([paragraph(link("https://e.com"))])).toBe("<https://e.com>");
    expect(markdown([paragraph(link("two.html"))])).toBe("[two.html](two.html)");
  });

  it("writes a link that shows its own address once", () => {
    expect(markdown([paragraph(link("https://e.com/a_b", run("https://e.com/a_b")))])).toBe(
      "<https://e.com/a_b>",
    );
    expect(markdown([paragraph(link("mailto:a@e.com", run("a@e.com")))])).toBe("<a@e.com>");
  });

  it.each([
    ["a bracket in its text", link("http://a/b", run("x] y")), "[x\\] y](http://a/b)"],
    [
      "a character reference in its target",
      link("http://a/?b&#58;c", run("x")),
      "[x](http://a/?b&amp;#58;c)",
    ],
    [
      "syntax in a picture's description",
      { type: "image", alt: "a*b* `c", attachment: "d.png" } as const,
      "![a\\*b\\* \\`c](d.png)",
    ],
  ])("keeps %s", (_, part, expected) => {
    expect(markdown([paragraph(part)])).toBe(expected);
  });

  it("keeps a note whose reference starts a line with a colon", () => {
    const content = [{ type: "note", note: "n" } as const, run(": the text")];
    const document = documentOf([paragraph(...content)], {
      notes: [{ id: "n", kind: "footnote", blocks: [paragraph(run("note"))] }],
    });
    expect(toMarkdown(document).text).toBe("[^1]\\: the text\n\n[^1]: note\n");
  });

  it("keeps a rule inside the item it stands in", () => {
    const rule: Block = { type: "list", ordered: false, items: [{ blocks: [{ type: "rule" }] }] };
    expect(markdown([rule])).toBe("- ***");
  });

  it("marks pages, names sheets and shows running text on request", () => {
    const pages: Page[] = [
      { kind: "sheet", number: 1, title: "Q1 --> x", hidden: true, blocks: [paragraph(run("a"))] },
      {
        kind: "slide",
        number: 2,
        blocks: [],
        speakerNotes: [paragraph(run("smile"))],
      },
    ];
    const document = documentOf([], { pages, header: [paragraph(run("ACME"))] });
    expect(toMarkdown(document, { pageMarks: true, running: true }).text).toBe(
      "<!-- sheet 1 (hidden): Q1 -> x -->\n\n## Q1 --> x\n\na\n\n<!-- slide 2 -->\n\n> **Notes:** smile\n\n<!-- header -->\n\nACME\n",
    );
    expect(toMarkdown(document).losses).toMatchObject([{ kind: "running-header" }]);
  });

  it("passes on what reading had lost", () => {
    const loss = { kind: "macro", count: 1, message: "macros left out" } as const;
    const { losses } = toMarkdown(
      documentOf([paragraph(run("a", "underline"))], { losses: [loss] }),
    );
    expect(losses.map(({ kind }) => kind)).toEqual(["macro", "underline"]);
  });

  it("gives an empty document no text", () => {
    expect(toMarkdown(documentOf([]))).toEqual({ text: "", losses: [] });
  });
});

describe("toText", () => {
  it("writes lists, tables and notes without any markup", () => {
    const document = documentOf(
      [
        { type: "heading", level: 2, content: [run("Title *x*", "bold")] },
        {
          type: "list",
          ordered: true,
          start: 3,
          items: [
            {
              blocks: [
                paragraph(run("c")),
                { type: "list", ordered: false, items: [{ blocks: [paragraph(run("d"))] }] },
              ],
            },
          ],
        },
        {
          type: "table",
          rows: [
            {
              cells: [
                { blocks: [paragraph(run("a"))] },
                { blocks: [paragraph(run("b"), { type: "break" }, run("c"))] },
              ],
            },
          ],
        },
        paragraph(run("end"), { type: "note", note: "n" }),
      ],
      { notes: [{ id: "n", kind: "footnote", blocks: [paragraph(run("note"))] }] },
    );
    expect(toText(document).text).toBe(
      "Title *x*\n\n3. c\n  - d\n\na\tb c\n\nend[1]\n\n[1] note\n",
    );
  });

  it.each<[string, Inline[]]>([
    ["10^6 of them", [run("10"), run("6", "superscript"), run(" of them")]],
    ["10^(6)7", [run("10"), run("6", "superscript"), run("7")]],
    ["2^n steps", [run("2"), run("n", "superscript"), run(" steps")]],
    ["x^(n + 1)", [run("x"), run("n + 1", "superscript")]],
    [
      "the 1st, 2nd",
      [run("the 1"), run("st", "superscript"), run(", 2"), run("nd", "superscript")],
    ],
    ["in 2010^6 people", [run("in 2010"), link("6", run("6", "superscript")), run(" people")]],
    ["1010_2", [run("1010"), run("2", "subscript")]],
    ["x_n, H2O", [run("x"), run("n", "subscript"), run(", H"), run("2", "subscript"), run("O")]],
  ])("writes %j without changing a number", (expected, content) => {
    expect(toText(documentOf([paragraph(...content)])).text).toBe(`${expected}\n`);
  });

  it("tells a done task from an open one, and says that a price was struck", () => {
    const tasks: Block = {
      type: "list",
      ordered: false,
      items: [
        { blocks: [paragraph(run("a"))], checked: true },
        { blocks: [paragraph(run("b"))], checked: false },
      ],
    };
    const price = paragraph(run("5", "strike"), run(" 4"));
    const { text, losses } = toText(documentOf([tasks, price]));
    expect(text).toBe("[x] a\n[ ] b\n\n5 4\n");
    expect(losses).toMatchObject([{ kind: "strike", count: 1 }]);
  });

  it("says when a link target is gone", () => {
    const content: Inline[] = [
      { type: "link", href: "https://e.com", content: [run("here")] },
      { type: "link", href: "https://f.com", content: [run("https://f.com")] },
    ];
    const { losses } = toText(documentOf([paragraph(...content)]));
    expect(losses).toMatchObject([{ kind: "link-target", count: 1 }]);
  });
});
