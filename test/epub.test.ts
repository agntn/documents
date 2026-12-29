import { describe, expect, it } from "vite-plus/test";
import { DocumentError, EncryptedError, MalformedError } from "../src/core/errors.ts";
import { blockText, plainText } from "../src/core/inline.ts";
import type { Document } from "../src/core/model.ts";
import { inspect, read } from "../src/epub.ts";
import { bookOf, encryptionOf } from "./fixtures/epub.ts";
import { zipOf } from "./fixtures/zip.ts";

/* The text of each chapter. */
function chaptersOf(document: Document): string[] {
  return document.pages.map((page) => blockText(page.blocks));
}

function lossesOf(document: Document): string[] {
  return document.losses.map((loss) => loss.message);
}

const AES = "http://www.w3.org/2001/04/xmlenc#aes256-cbc";

describe("epub", () => {
  it("uses the chapter media type when scanning past an empty title", () => {
    const head = '<html><head><title/><meta charset="iso-8859-2"/></head><body><p>';
    const data = new Uint8Array([...new TextEncoder().encode(head), 0xb1]);
    const book = bookOf({
      chapters: {},
      manifest: '<item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>',
      spine: '<itemref idref="a"/>',
      files: [{ name: "OEBPS/a.xhtml", data }],
    });
    expect(chaptersOf(read(book))).toEqual(["ą"]);
  });

  it("reads chapters in spine order, titled by the navigation document", () => {
    const book = bookOf({
      chapters: {
        "a.xhtml": "<h1>Start</h1><p>One.</p>",
        "b.xhtml": "<h1>Later</h1><h2>Part</h2><p>Two.</p>",
      },
      nav: '<li><a href="a.xhtml">Chapter A</a></li><li><a href="b.xhtml">Chapter B</a><ol><li><a href="b.xhtml#p">Part</a></li></ol></li>',
    });
    const document = read(book);
    expect(chaptersOf(document)).toEqual(["Start\nOne.", "Later\nPart\nTwo."]);
    expect(document.pages.map((page) => page.title)).toEqual(["Chapter A", "Chapter B"]);
    expect(document.outline).toEqual([
      { title: "Chapter A", level: 1, page: 1 },
      { title: "Chapter B", level: 1, page: 2 },
      { title: "Part", level: 2, page: 2 },
    ]);
    expect(document.metadata.pages).toBe(2);
  });

  it("takes the contents from the NCX, and from headings without one", () => {
    const chapters = { "a.xhtml": "<h1>Alpha</h1>", "b.xhtml": "<h2>Beta</h2>" };
    const ncx =
      '<navPoint><navLabel><text>First</text></navLabel><content src="a.xhtml"/></navPoint>';
    expect(read(bookOf({ chapters, ncx })).outline).toEqual([
      { title: "First", level: 1, page: 1 },
    ]);
    expect(read(bookOf({ chapters })).pages.map((page) => page.title)).toEqual(["Alpha", "Beta"]);
    expect(inspect(bookOf({ chapters })).outline).toEqual([
      { title: "Alpha", level: 1, page: 1 },
      { title: "Beta", level: 2, page: 2 },
    ]);
  });

  it("converts only the chapters asked for and outlines all of them", () => {
    const book = bookOf({ chapters: { "a.xhtml": "<h1>A</h1>", "b.xhtml": "<h1>B</h1>" } });
    const document = read(book, { pages: "2" });
    expect(document.pages.map((page) => page.number)).toEqual([2]);
    expect(document.outline.map((entry) => entry.title)).toEqual(["A", "B"]);
  });

  it("moves a footnote from another chapter into the notes", () => {
    const book = bookOf({
      chapters: {
        "a.xhtml":
          '<p>Claim<a epub:type="noteref" href="notes.xhtml#n1" id="r1"><sup>1</sup></a>.</p>',
        "notes.xhtml":
          '<h1>Notes</h1><aside id="n1" epub:type="footnote"><p><a href="a.xhtml#r1">1</a> Proof.</p></aside>',
      },
    });
    const document = read(book);
    expect(chaptersOf(document)).toEqual(["Claim.", "Notes"]);
    expect(document.pages[0]!.blocks[0]).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "Claim" },
        { type: "note", note: "footnote-1" },
        { type: "text", text: "." },
      ],
    });
    expect(document.notes.map((note) => blockText(note.blocks))).toEqual(["Proof."]);
  });

  it("keeps a note link's text when its target sits inside a hidden passage", () => {
    const book = bookOf({
      chapters: {
        "a.xhtml":
          '<p>Claim<a epub:type="noteref" href="notes.xhtml#n" id="r1">1</a></p>' +
          '<p hidden="hidden"><a epub:type="noteref" href="notes.xhtml#n" id="r2">2</a></p>',
        "notes.xhtml":
          '<aside id="n"><a href="a.xhtml#r1">Back</a>See <a href="a.xhtml#r2">appendix</a>.</aside>',
      },
    });
    expect(read(book).notes.map((note) => blockText(note.blocks))).toEqual(["See appendix."]);
  });

  it("finds the chapter's note even when a template uses the same id", () => {
    const book = bookOf({
      chapters: {
        "a.xhtml": '<p>Claim<a epub:type="noteref" href="notes.xhtml#n">1</a></p>',
        "notes.xhtml":
          '<template><aside id="n">Sample</aside></template><aside id="n">Proof.</aside>',
      },
    });
    const document = read(book);
    expect(document.notes.map((note) => blockText(note.blocks))).toEqual(["Proof."]);
    expect(chaptersOf(document)).toEqual(["Claim", ""]);
  });

  it("drops a list of endnotes left with nothing in it", () => {
    const book = bookOf({
      chapters: {
        "a.xhtml":
          '<p>x<a role="doc-noteref" href="#n">1</a></p><section role="doc-endnotes"><hr/><ol><li id="n">End.</li></ol></section>',
      },
    });
    const document = read(book);
    expect(document.pages[0]!.blocks).toHaveLength(1);
    expect(document.notes.map((note) => blockText(note.blocks))).toEqual(["End."]);
  });

  it("leaves the navigation page in the spine out", () => {
    const book = bookOf({
      chapters: { "a.xhtml": "<p>Text.</p>" },
      nav: '<li><a href="a.xhtml">A</a></li>',
      spine: '<itemref idref="nav"/><itemref idref="c0"/>',
    });
    const document = read(book);
    expect(chaptersOf(document)).toEqual(["Text."]);
    expect(lossesOf(document)).toEqual(["generated table of contents left out"]);
  });

  it("keeps internal links as text and reads HTML entities", () => {
    const book = bookOf({
      chapters: {
        "a.xhtml":
          '<p><a id="x"/>Caf&eacute;&nbsp;<a href="a.xhtml#x">here</a> <a href="https://e.org/">there</a></p>',
      },
    });
    const document = read(book);
    expect(
      plainText(
        document.pages[0]!.blocks[0]!.type === "paragraph"
          ? document.pages[0]!.blocks[0]!.content
          : [],
      ),
    ).toBe("Café\u00A0here there");
    expect(lossesOf(document)).toEqual([
      "1 link inside the document kept as plain text on chapter 1",
    ]);
  });

  it("resolves images against the chapter", () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const book = bookOf({
      chapters: { "text/a.xhtml": '<p><img src="../img/a%20b.png" alt="Map"/></p>' },
      files: [{ name: "OEBPS/img/a b.png", data: png }],
    });
    const document = read(book);
    expect(document.pages[0]!.blocks[0]).toEqual({
      type: "paragraph",
      content: [{ type: "image", attachment: "a b.png", alt: "Map" }],
    });
    expect(document.attachments[0]!.mediaType).toBe("image/png");
    expect(document.attachments[0]!.bytes()).toEqual(png);
  });

  it("reads authors by role, the main title and the ISBN", () => {
    const metadata = `
      <dc:title id="sub">A Subtitle</dc:title><dc:title id="main">The Title</dc:title>
      <meta refines="#main" property="title-type">main</meta>
      <dc:creator id="ed">Ed Itor</dc:creator><meta refines="#ed" property="role">edt</meta>
      <dc:creator id="au">Au Thor</dc:creator><meta refines="#au" property="role">aut</meta>
      <dc:identifier id="uid">urn:uuid:1</dc:identifier>
      <dc:identifier opf:scheme="ISBN">9780000000001</dc:identifier>
      <dc:subject>Fiction, general</dc:subject><dc:language>en</dc:language>
      <meta property="dcterms:modified">2024-05-01T10:00:00Z</meta>`;
    const about = inspect(bookOf({ chapters: { "a.xhtml": "<p>x</p>" }, metadata })).metadata;
    expect(about).toEqual({
      title: "The Title",
      authors: ["Au Thor"],
      identifier: "9780000000001",
      keywords: ["Fiction, general"],
      language: "en",
      modified: "2024-05-01T10:00:00Z",
      pages: 1,
    });
  });

  it("finds a file the manifest names wrongly and reports a missing chapter", () => {
    const book = bookOf({
      chapters: { "a.xhtml": "<p>Here.</p>" },
      manifest:
        '<item id="w" href="Text/b.xhtml" media-type="application/xhtml+xml"/><item id="gone" href="gone.xhtml" media-type="application/xhtml+xml"/>',
      spine: '<itemref idref="c0"/><itemref idref="w"/><itemref idref="gone"/>',
      files: [{ name: "OEBPS/b.xhtml", data: "<html><body><p>Found." }],
    });
    const document = read(book);
    expect(chaptersOf(document)).toEqual(["Here.", "Found."]);
    expect(lossesOf(document)).toEqual([
      "damaged file, read as far as it goes: chapter missing from the archive",
    ]);
  });

  it("skips an encrypted chapter, and refuses a book where all are", () => {
    const chapters = { "a.xhtml": "<p>Open.</p>", "b.xhtml": "<p>Locked.</p>" };
    const one = read(bookOf({ chapters, files: [encryptionOf(["OEBPS/b.xhtml"], AES)] }));
    expect(chaptersOf(one)).toEqual(["Open.", ""]);
    expect(lossesOf(one)).toEqual(["1 encrypted part left out on chapter 2"]);
    expect(one.metadata.encrypted).toBe(true);
    const all = bookOf({
      chapters,
      files: [encryptionOf(["OEBPS/a.xhtml", "OEBPS/b.xhtml"], AES)],
    });
    expect(() => read(all)).toThrow(EncryptedError);
  });

  it("doesn't mind obfuscated fonts", () => {
    const files = [encryptionOf(["OEBPS/font.otf"], "http://www.idpf.org/2008/embedding")];
    const document = read(bookOf({ chapters: { "a.xhtml": "<p>x</p>" }, files }));
    expect(document.losses).toEqual([]);
    expect(document.metadata.encrypted).toBeUndefined();
  });

  it("names pictures and numbers notes the same whatever chapters are read", () => {
    const chapter = (word: string, note: string) =>
      `<p>${word}<a epub:type="noteref" href="../notes.xhtml#${note}">x</a><img src="fig.png" alt="${word}"/></p>`;
    const book = bookOf({
      chapters: {
        "one/a.xhtml": chapter("first", "n1"),
        "two/a.xhtml": chapter("second", "n2"),
        "notes.xhtml": '<ol><li id="n1">Alpha</li><li id="n2">Beta</li></ol>',
      },
      files: [
        { name: "OEBPS/one/fig.png", data: "red" },
        { name: "OEBPS/two/fig.png", data: "blue" },
      ],
    });
    const whole = read(book);
    const part = read(book, { pages: "2" });
    expect(part.pages[0]).toEqual(whole.pages[1]);
    expect(part.attachments.map((file) => file.name)).toEqual(["fig-2.png"]);
    expect(part.notes).toEqual([whole.notes[1]]);
  });

  it("keeps a note where it stands when no chapter read refers to it", () => {
    const book = bookOf({
      chapters: {
        "a.xhtml": '<p>one<a epub:type="noteref" href="n.xhtml#n1">1</a></p>',
        "b.xhtml": '<p>two<a epub:type="noteref" href="n.xhtml#n2">2</a></p>',
        "n.xhtml":
          '<section epub:type="endnotes"><aside id="n1">Alpha</aside><aside id="n2">Beta</aside></section>',
      },
    });
    expect(chaptersOf(read(book, { pages: "3" }))).toEqual(["Alpha\nBeta"]);
    const two = read(book, { pages: "1,3" });
    expect(chaptersOf(two)).toEqual(["one", "Beta"]);
    expect(two.notes.map((note) => blockText(note.blocks))).toEqual(["Alpha"]);
  });

  it("refuses to hand out a picture that doesn't unpack whole", () => {
    const book = bookOf({
      chapters: { "a.xhtml": '<p><img src="fig.png" alt="A"/></p>' },
      files: [{ name: "OEBPS/fig.png", data: "picture", claims: 900 }],
    });
    const [picture] = read(book).attachments;
    expect(() => picture!.bytes()).toThrow(DocumentError);
  });

  it("refuses a ZIP with no package document", () => {
    expect(() => read(zipOf({ mimetype: "application/epub+zip" }))).toThrow(MalformedError);
  });
});
