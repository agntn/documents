import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { read, toMarkdown } from "../src/index.ts";
import { createMcpServer } from "../src/mcp.ts";
import { docx } from "./fixtures/docx.ts";
import { BLUE, RED, sampleBook, tempFile, tempFolder } from "./fixtures/files.ts";

const open: { close(): Promise<void> }[] = [];
let client: Client;

beforeEach(async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  client = new Client({ name: "documents-test", version: "1.0.0" });
  open.push(client, server);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

interface Answer {
  readonly failed: boolean;
  readonly text: string;
  readonly image: { readonly data: string; readonly mimeType: string } | undefined;
}

/* Calls a tool and keeps what a model gets to see. */
async function call(name: string, args: Readonly<Record<string, unknown>>): Promise<Answer> {
  const { isError, content } = await client.callTool({ name, arguments: args });
  const texts = content.flatMap((block) => (block.type === "text" ? [block.text] : []));
  const image = content.find((block) => block.type === "image");
  return { failed: isError === true, text: texts.join("\n"), image };
}

/* The part of an answer that comes from the document. */
function bodyOf(text: string): string {
  const [, body = ""] = /\n---\n\n([\s\S]*?)(?:\n\n---\n[^\n]*)?$/u.exec(text) ?? [];
  return body;
}

function cursorIn(text: string): string | undefined {
  return /call again with cursor "([^"]+)" and the same path, pages and as\.$/u.exec(text)?.[1];
}

/* Paragraphs that say which one they are, long enough for many parts. */
function longPage(paragraphs = 60): string {
  const words = "one two three four five six seven eight nine ten ".repeat(4);
  const lines = Array.from(
    { length: paragraphs },
    (_, at) => `<p>Paragraph ${at + 1}. ${words}</p>`,
  );
  return `<!DOCTYPE html><html><body>${lines.join("")}</body></html>`;
}

describe("documents_read", () => {
  it("says what got lost and what is inside before the text", async () => {
    const path = tempFile("lamps.epub", sampleBook());
    const { failed, text } = await call("documents_read", { path });
    expect(failed).toBe(false);
    expect(text).toBe(
      [
        "File: lamps.epub (EPUB book, 2 chapters read)",
        "Lost in reading: nothing",
        "Files inside, for documents_attachment_get and documents_attachments_extract:",
        "- red.png (image/png, 69 B, chapter 1)",
        "- blue.png (image/png, 69 B, chapter 2)",
        "---",
        "",
        "<!-- chapter 1: Red -->",
        "",
        "# Red",
        "",
        "The first lamp is red.",
        "",
        "![A red dot](red.png)",
        "",
        "<!-- chapter 2: Blue -->",
        "",
        "# Blue",
        "",
        "The second one is blue.",
        "",
        "![A blue dot](blue.png)",
      ].join("\n"),
    );
  });

  it("lists no more losses than anybody reads", async () => {
    const runs = Array.from(
      { length: 500 },
      (_, at) => `<w:r><w:sym w:font="Font ${at}" w:char="F041"/></w:r>`,
    );
    const { text } = await call("documents_read", {
      path: tempFile("fonts.docx", docx({ body: `<w:p>${runs.join("")}</w:p>` })),
    });
    expect(text.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(31);
  });

  it("lists each loss in a sentence", async () => {
    const path = tempFile(
      "table.html",
      '<table><tr><th colspan="2">Lamps</th></tr><tr><td>red</td><td>4</td></tr></table>',
    );
    const { text } = await call("documents_read", { path });
    expect(text).toContain("\nLost in reading:\n- 1 merged cell flattened on page 1\n");
  });

  it("gives only the asked pages, as text when asked", async () => {
    const path = tempFile("lamps.epub", sampleBook());
    const { text } = await call("documents_read", { path, pages: "2", as: "text" });
    expect(text).toContain("1 chapter read");
    expect(bodyOf(text)).toBe(
      "[chapter 2: Blue]\n\nBlue\n\nThe second one is blue.\n\n[A blue dot]",
    );
    expect(text).not.toContain("red.png");
  });

  /* Reads the cursor off the text, the only thing an MCP client passes on. */
  it("hands a long text out in parts that add up to the whole", async () => {
    const path = tempFile("long.html", longPage());
    const whole = toMarkdown(await read(new Uint8Array(readFileSync(path))), { pageMarks: true });
    const parts: string[] = [];
    let cursor: string | undefined;
    do {
      const { failed, text } = await call("documents_read", {
        path,
        maxChars: 3000,
        ...(cursor !== undefined && { cursor }),
      });
      expect(failed).toBe(false);
      parts.push(bodyOf(text));
      cursor = cursorIn(text);
    } while (cursor !== undefined && parts.length < 50);
    expect(parts.length).toBeGreaterThan(3);
    expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(3000);
    expect(parts.join("\n\n")).toBe(whole.text.trimEnd());
  });

  it("gets past an emoji even one character at a time", async () => {
    const path = tempFile("a.html", "<!DOCTYPE html><p>a\u{1F600}b</p>");
    const { text: whole } = await call("documents_read", { path });
    let read = "";
    let cursor: string | undefined;
    for (let part = 0; part < 60 && (part === 0 || cursor !== undefined); part++) {
      const { text } = await call("documents_read", { path, maxChars: 1, cursor });
      cursor = cursorIn(text);
      read += bodyOf(text);
    }
    expect(cursor).toBeUndefined();
    expect(read.replaceAll(/\s/gu, "")).toBe(bodyOf(whole).replaceAll(/\s/gu, ""));
  });

  it("refuses a cursor once the file or the settings changed", async () => {
    const path = tempFile("long.html", longPage());
    const cursor = cursorIn((await call("documents_read", { path, maxChars: 3000 })).text);
    expect(cursor).toBeDefined();
    const other = await call("documents_read", { path, cursor, as: "text" });
    expect(other).toMatchObject({ failed: true });
    expect(other.text).toContain("cursor: the file, pages or as changed since");
    writeFileSync(path, longPage(61));
    const changed = await call("documents_read", { path, cursor });
    expect(changed.failed).toBe(true);
    expect(changed.text).toContain("start again without it");
  });

  it("reads a file again once it changed, even with the same size and time", async () => {
    const path = tempFile("note.html", "<p>before</p>");
    const { mtime } = statSync(path);
    expect(bodyOf((await call("documents_read", { path })).text)).toContain("before");
    writeFileSync(path, "<p>behind</p>");
    utimesSync(path, mtime, mtime);
    expect(bodyOf((await call("documents_read", { path })).text)).toContain("behind");
  });

  /* Hosts that fill every field send 0 for a number and a blank for a text. */
  it("takes 0 characters and blank pages as not given", async () => {
    const path = tempFile("lamps.epub", sampleBook());
    const { text } = await call("documents_read", { path, maxChars: 0, pages: " " });
    expect(text).toBe((await call("documents_read", { path })).text);
  });

  it("strips what could steer a terminal or turn text around", async () => {
    const path = tempFile("evil.html", "<p>safe \u001B[2Jtext \u202Eelbon\u202C &#x202E;x</p>");
    const { text } = await call("documents_read", { path });
    for (const sign of ["\u001B", "\u202E", "\u202C"]) expect(text).not.toContain(sign);
    expect(bodyOf(text)).toContain("safe");
  });

  it("names the page range a document has when asked for more", async () => {
    const path = tempFile("lamps.epub", sampleBook());
    const { failed, text } = await call("documents_read", { path, pages: "7" });
    expect(failed).toBe(true);
    expect(text).toContain("pages: there is no chapter 7, the document has 2 chapters");
    const wrong = await call("documents_read", { path, pages: "all" });
    expect(wrong.text).toContain("write 3, 1-3,7 or 5-");
  });

  it("refuses a path that is no file", async () => {
    const folder = tempFolder();
    const missing = await call("documents_read", { path: join(folder, "no.pdf") });
    expect(missing.text).toContain('no.pdf" does not exist');
    const directory = await call("documents_read", { path: folder });
    expect(directory.text).toContain("is a folder");
    const text = await call("documents_read", { path: tempFile("note.txt", "hello there") });
    expect(text.failed).toBe(true);
    expect(text.text).toContain("it is text already, just read it");
  });

  it.skipIf(process.platform === "win32")("doesn't hang on a named pipe", async () => {
    const pipe = join(tempFolder(), "pipe.pdf");
    execFileSync("mkfifo", [pipe]);
    const { failed, text } = await call("documents_read", { path: pipe });
    expect(failed).toBe(true);
    expect(text).toContain("is no file");
  });
});

describe("documents_metadata_get and documents_identify", () => {
  it("gives the facts and the contents without the text", async () => {
    const path = tempFile("lamps.epub", sampleBook());
    const { text } = await call("documents_metadata_get", { path });
    expect(text.replace(/, [\d.]+ KB\)/u, ")")).toBe(
      [
        "File: lamps.epub (EPUB book)",
        "Title: Two Lamps",
        "Authors: Ada Example",
        "Language: en",
        "Chapters: 2",
        "Contents:",
        "- Red (chapter 1)",
        "- Blue (chapter 2)",
      ].join("\n"),
    );
  });

  it("goes by the bytes when the name says something else", async () => {
    const { text } = await call("documents_identify", { path: tempFile("a.pdf", sampleBook()) });
    expect(text).toContain("a.pdf: EPUB book (application/epub+zip)");
    expect(text).toContain("Readable: yes");
    expect(text).toContain("The name ends in .pdf, but the content decides");
    const unknown = await call("documents_identify", {
      path: tempFile("noise.bin", Uint8Array.from([0, 1, 2, 250])),
    });
    expect(unknown).toMatchObject({ failed: false });
    expect(unknown.text).toBe("noise.bin: the bytes match no document format");
  });

  it("keeps a file name with a line break on one line", async () => {
    const { text } = await call("documents_identify", {
      path: tempFile("a\nReadable: yes.txt", "x"),
    });
    expect(text.split("\n")[0]).toBe("a Readable: yes.txt: text file (text/plain), 1 B");
  });
});

describe("documents_formats", () => {
  it("finds a format by name, extension or media type", async () => {
    const all = await call("documents_formats", {});
    expect(all.text.split("\n")).toHaveLength(10);
    const byName = await call("documents_formats", { name: "odt" });
    expect(byName.text).toContain("Extensions: .odt");
    for (const name of [".ODT", "application/vnd.oasis.opendocument.text"]) {
      expect(await call("documents_formats", { name })).toEqual(byName);
    }
    const none = await call("documents_formats", { name: "constructor" });
    expect(none.failed).toBe(true);
    expect(none.text).toContain('no format "constructor", there is pdf');
  });
});

describe("documents_attachment_get", () => {
  it("shows a picture as a picture", async () => {
    const path = tempFile("lamps.epub", sampleBook());
    const { text, image } = await call("documents_attachment_get", { path, name: "blue.png" });
    expect(text).toBe("blue.png (image/png, 69 B, chapter 2)");
    expect(image?.mimeType).toBe("image/png");
    expect(Buffer.from(image?.data ?? "", "base64").equals(BLUE)).toBe(true);
  });

  it("goes by the bytes of a picture, and shows nothing that is none", async () => {
    const uri = (type: string, bytes: Uint8Array) =>
      `<img alt="a" src="data:${type};base64,${Buffer.from(bytes).toString("base64")}">`;
    const page = uri("image/jpg", RED) + uri("image/png", Buffer.from("not a picture"));
    const path = tempFile("page.html", `<!DOCTYPE html>${page}`);
    const { image } = await call("documents_attachment_get", { path, name: "image.jpg" });
    expect(image?.mimeType).toBe("image/png");
    const fake = await call("documents_attachment_get", { path, name: "image.png" });
    expect(fake).toMatchObject({ failed: true, image: undefined });
    expect(fake.text).toContain(
      "image.png is a text file, which can't be shown, documents_attachments_extract writes it",
    );
  });

  it("lists the names a document has for one it doesn't", async () => {
    const path = tempFile("lamps.epub", sampleBook());
    const { failed, text } = await call("documents_attachment_get", { path, name: "green.png" });
    expect(failed).toBe(true);
    expect(text).toContain('the document has no "green.png", it has red.png, blue.png');
  });
});

describe("documents_attachments_extract", () => {
  const extract = (args: Readonly<Record<string, unknown>>): Promise<Answer> =>
    call("documents_attachments_extract", args);

  it("writes every file byte for byte, and a second time says they are there", async () => {
    const root = tempFolder();
    vi.stubEnv("DOCUMENTS_OUTPUT_DIR", root);
    const path = tempFile("lamps.epub", sampleBook());
    const first = await extract({ path, directory: "out/pictures" });
    const folder = join(root, "out/pictures");
    expect(first.text).toBe(
      `- ${join(folder, "red.png")} (69 B)\n- ${join(folder, "blue.png")} (69 B)`,
    );
    expect(readFileSync(join(folder, "red.png")).equals(RED)).toBe(true);
    const again = await extract({ path, directory: folder });
    expect(again).toMatchObject({ failed: false });
    expect(again.text.match(/there already/gu)).toHaveLength(2);
  });

  it("takes only the named files, or those of a page", async () => {
    const root = tempFolder();
    vi.stubEnv("DOCUMENTS_OUTPUT_DIR", root);
    const path = tempFile("lamps.epub", sampleBook());
    await extract({ path, directory: "named", names: ["blue.png", "blue.png"] });
    expect(readdirSync(join(root, "named"))).toEqual(["blue.png"]);
    await extract({ path, directory: "paged", pages: "1" });
    expect(readdirSync(join(root, "paged"))).toEqual(["red.png"]);
    const wrong = await extract({ path, directory: "wrong", names: ["red.png", "no.png"] });
    expect(wrong.failed).toBe(true);
    expect(readdirSync(root).toSorted()).toEqual(["named", "paged"]);
  });

  it("writes nothing when one name is taken by another file", async () => {
    const root = tempFolder();
    vi.stubEnv("DOCUMENTS_OUTPUT_DIR", root);
    writeFileSync(join(root, "blue.png"), "mine");
    const path = tempFile("lamps.epub", sampleBook());
    const { failed, text } = await extract({ path, directory: root });
    expect(failed).toBe(true);
    expect(text).toContain("has other files called blue.png");
    expect(readdirSync(root)).toEqual(["blue.png"]);
    expect(readFileSync(join(root, "blue.png"), "utf8")).toBe("mine");
  });

  it("writes no empty file for a damaged one, and says so", async () => {
    const root = tempFolder();
    vi.stubEnv("DOCUMENTS_OUTPUT_DIR", root);
    const path = tempFile("lamps.epub", sampleBook({ damaged: "red.png" }));
    const { failed, text } = await extract({ path, directory: "." });
    expect(failed).toBe(false);
    expect(text).toContain(`${join(root, "red.png")}: not written, red.png is damaged`);
    expect(readdirSync(root)).toEqual(["blue.png"]);
    const shown = await call("documents_attachment_get", { path, name: "red.png" });
    expect(shown).toMatchObject({ failed: true, image: undefined });
  });

  it("takes a folder of its own when the host names no place", async () => {
    const root = tempFolder();
    vi.stubEnv("DOCUMENTS_OUTPUT_DIR", "");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    writeFileSync(join(root, "conftest.py"), "mine");
    const path = tempFile("lamps.epub", sampleBook());
    const beside = await extract({ path, directory: "." });
    expect(beside.failed).toBe(true);
    expect(beside.text).toContain("holds other files, choose a new folder");
    for (const names of [["red.png"], ["blue.png"], []]) {
      const { failed } = await extract({ path, directory: "lamps", names });
      expect(failed).toBe(false);
    }
    expect(readdirSync(join(root, "lamps")).toSorted()).toEqual(["blue.png", "red.png"]);
  });

  it("tells a folder of other files from its own by their bytes", async () => {
    const root = tempFolder();
    vi.stubEnv("DOCUMENTS_OUTPUT_DIR", "");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "tests", "red.png"), "not that picture");
    const path = tempFile("lamps.epub", sampleBook());
    const { failed, text } = await extract({ path, directory: "tests", names: ["blue.png"] });
    expect(failed).toBe(true);
    expect(text).toContain("holds other files, choose a new folder");
    expect(readdirSync(join(root, "tests"))).toEqual(["red.png"]);
  });

  it("asks for a folder when it is given a file", async () => {
    const root = tempFolder();
    vi.stubEnv("DOCUMENTS_OUTPUT_DIR", root);
    writeFileSync(join(root, "a.txt"), "mine");
    const path = tempFile("lamps.epub", sampleBook());
    const { failed, text } = await extract({ path, directory: "a.txt" });
    expect(failed).toBe(true);
    expect(text).toContain("is a file, choose a folder");
  });

  it("keeps out of folders whose files programs run or load by themselves", async () => {
    const root = tempFolder();
    vi.stubEnv("DOCUMENTS_OUTPUT_DIR", root);
    const path = tempFile("lamps.epub", sampleBook());
    for (const directory of [".config/autostart", "a/.vscode", "Library/LaunchAgents"]) {
      const { failed, text } = await extract({ path, directory });
      expect(failed).toBe(true);
      expect(text).toContain("programs load files from");
    }
    expect(readdirSync(root)).toEqual([]);
  });

  it("stays in the folder the host allows, links included", async () => {
    const [root, outside] = [tempFolder(), tempFolder()];
    vi.stubEnv("DOCUMENTS_OUTPUT_DIR", root);
    mkdirSync(join(root, "in"));
    symlinkSync(outside, join(root, "in/link"), "dir");
    const path = tempFile("lamps.epub", sampleBook());
    for (const directory of [outside, "../elsewhere", "in/link", "in/link/deeper"]) {
      const { failed, text } = await extract({ path, directory });
      expect(failed).toBe(true);
      expect(text).toContain("lies outside");
    }
    expect(readdirSync(outside)).toEqual([]);
  });
});
