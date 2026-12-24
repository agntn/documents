import { describe, expect, it } from "vite-plus/test";
import {
  create,
  DocumentFormat,
  formats,
  has,
  identify,
  info,
  type Inspection,
  read,
  register,
  UnsupportedFormatError,
} from "../src/index.ts";
import type { Document } from "../src/core/model.ts";
import { zipOf } from "./fixtures/zip.ts";

const text = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, "latin1"));

/* An Office package that says in its content types what it is. */
const office = (type: string): Uint8Array =>
  zipOf({
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/main.xml" ContentType="application/vnd.${type}.main+xml"/></Types>`,
  });

/* A container that starts with its media type, as OpenDocument and EPUB files do. */
const typed = (mimetype: string): Uint8Array => zipOf({ mimetype });

/* The start of an OLE file with one stream name in its directory. */
function ole(stream: string): Uint8Array {
  const bytes = new Uint8Array(2048);
  bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  bytes.set(Buffer.from(stream, "utf16le"), 1024);
  return bytes;
}

const OPENDOCUMENT = "application/vnd.oasis.opendocument";
const OFFICE = "openxmlformats-officedocument";

describe("identify", () => {
  it.each([
    ["pdf", text("%PDF-1.7\n")],
    ["pdf", text("mail header\r\n%PDF-1.4\n1 0 obj\n<<>>")],
    ["rtf", text(String.raw`{\rtf1\ansi hello}`)],
    ["docx", office(`${OFFICE}.wordprocessingml.document`)],
    ["docx", office("ms-word.document.macroEnabled")],
    ["xlsx", office(`${OFFICE}.spreadsheetml.sheet`)],
    ["pptx", office(`${OFFICE}.presentationml.slideshow`)],
    ["docx", zipOf({ "word/document.xml": "<w/>" })],
    ["odt", typed(`${OPENDOCUMENT}.text`)],
    ["ods", typed(`${OPENDOCUMENT}.spreadsheet`)],
    ["odp", typed(`${OPENDOCUMENT}.presentation-template`)],
    ["epub", typed("application/epub+zip")],
    ["html", text("<!-- saved --><!DOCTYPE html><title>x</title>")],
    ["html", text("<div class='mail'>Hello</div>")],
    ["html", text("<form><input></form>")],
    [
      "rtf",
      text(String.raw`
{\rtf1 hello}`),
    ],
    ["html", text(`<!-- ${"licence ".repeat(3000)} --><!DOCTYPE html><title>x</title>`)],
    ["html", text("<!doctype html><title>What %PDF-1.4 means</title>")],
    ["pdf", text("<br /><b>Warning</b>: x\n%PDF-1.4\n1 0 obj\nstartxref\n9\n%%EOF")],
  ])("tells %s from its bytes", (format, bytes) => {
    expect(identify(bytes)).toMatchObject({ format, readable: true });
  });

  it("names the exact variant of a format", () => {
    const template = identify(typed(`${OPENDOCUMENT}.text-template`));
    expect(template?.mediaType).toBe(`${OPENDOCUMENT}.text-template`);
    const macros = identify(office("ms-word.document.macroEnabled"));
    expect(macros?.mediaType).toBe("application/vnd.ms-word.document.macroEnabled.12");
  });

  it.each([
    ["doc", ole("WordDocument"), "save it as DOCX first"],
    ["xls", ole("Workbook"), "save it as XLSX first"],
    ["ppt", ole("PowerPoint Document"), "save it as PPTX first"],
    ["xlsb", office("ms-excel.sheet.binary.macroEnabled"), "save it as XLSX first"],
    ["iwork", zipOf({ "Index/Document.iwa": "x" }), "export it as PDF"],
    ["fodt", text('<?xml version="1.0"?><office:document xmlns:office="x">'), "save it as ODT"],
    ["postscript", text("%!PS-Adobe-3.0"), "ps2pdf"],
    ["png", text("\u0089PNG\r\n\u001A\n"), "run OCR"],
    ["zip", zipOf({ "notes.txt": "hello" }), "unpack it first"],
    ["text", text("just a note"), "it is text already"],
    ["text", text("What does %PDF-1.4 mean?"), "it is text already"],
    ["text", text("Notes:\n%PDF-1.4 is the header\n%%EOF"), "it is text already"],
    ["gzip", text("\u001F\u008B\b"), "unpack it first"],
  ])("says what to do with %s, which nothing here reads", (format, bytes, hint) => {
    const found = identify(bytes);
    expect(found).toMatchObject({ format, readable: false });
    expect(found?.hint).toContain(hint);
  });

  it("knows nothing about other bytes", () => {
    expect(identify(Uint8Array.from([0, 1, 2, 3, 250, 251]))).toBeUndefined();
    expect(identify(new Uint8Array(0))).toBeUndefined();
  });
});

describe("read", () => {
  it("finds the format by itself and turns down what it can't read", async () => {
    const document = await read(text("<h1>Hello</h1>"));
    expect(document.format).toBe("html");
    const old = read(ole("WordDocument"));
    await expect(old).rejects.toBeInstanceOf(UnsupportedFormatError);
    await expect(old).rejects.toThrow("save it as DOCX first");
    await expect(read(new Uint8Array(3))).rejects.toBeInstanceOf(UnsupportedFormatError);
  });

  it("says that Office locked a file with a password", async () => {
    const locked = read(ole("EncryptedPackage"));
    await expect(locked).rejects.toMatchObject({ name: "EncryptedError", reason: "unsupported" });
    await expect(locked).rejects.toThrow("save it without the password");
  });

  it("takes the caller's word for the format", async () => {
    const plain = text("no markup at all");
    await expect(read(plain)).rejects.toThrow("it is text already");
    const document = await read(plain, { format: "html" });
    expect(JSON.stringify(document.pages)).toContain("no markup at all");
    await expect(read(plain, { format: "nope" })).rejects.toThrow('no format "nope", there is pdf');
  });
});

/* A format of its own, one line per page. */
class Lines extends DocumentFormat {
  static readonly key = "lines";

  override read(bytes: Uint8Array): Document {
    const pages = new TextDecoder()
      .decode(bytes.subarray(6))
      .split("\n")
      .map((line, at) => ({
        kind: "page" as const,
        number: at + 1,
        blocks: [{ type: "paragraph" as const, content: [{ type: "text" as const, text: line }] }],
      }));
    const empty = { outline: [], notes: [], attachments: [], losses: [] };
    return { format: "lines", metadata: {}, pages, ...empty };
  }

  override inspect(): Inspection {
    return { format: "lines", metadata: {}, outline: [], losses: [] };
  }
}

describe("the registry", () => {
  it("describes every format without loading it", () => {
    expect(formats()).toHaveLength(10);
    for (const name of formats()) {
      const about = info(name);
      expect(about?.extensions[0]).toBe(`.${name}`);
      expect(about?.reads).not.toHaveLength(0);
    }
    expect(info("toString")).toBeUndefined();
    expect(has("doc")).toBe(false);
  });

  it("loads the reader each entry promises", async () => {
    for (const name of formats()) {
      const format = await create(name);
      expect((format.constructor as { readonly key?: string }).key).toBe(name);
    }
  });

  it("reads a format somebody registered, before its own ones", async () => {
    register(Lines, {
      label: "Lines",
      mediaTypes: ["text/x-lines"],
      extensions: [".lines"],
      pageKind: "page",
      reads: ["one page per line"],
      limits: [],
      matches: (bytes) => new TextDecoder().decode(bytes.subarray(0, 6)) === "LINES\n",
    });
    const document = await read(text("LINES\none\ntwo"));
    expect([document.format, document.pages.length]).toEqual(["lines", 2]);
    expect(formats().at(-1)).toBe("lines");
  });
});
