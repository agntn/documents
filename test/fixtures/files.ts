import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { onTestFinished } from "vite-plus/test";
import { type ZipFile, zipOf } from "./zip.ts";

/* A folder that lasts as long as the test. */
export function tempFolder(): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "documents-test-")));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/* Writes a file into a folder of its own and gives its path. */
export function tempFile(name: string, data: string | Uint8Array): string {
  const path = join(tempFolder(), name);
  writeFileSync(path, data);
  return path;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
}

/* A PNG of one pixel. */
export function pngOf([red, green, blue]: readonly [number, number, number]): Uint8Array {
  const head = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from("\u0089PNG\r\n\u001A\n", "latin1"),
      pngChunk("IHDR", head),
      pngChunk("IDAT", deflateSync(Uint8Array.of(0, red, green, blue))),
      pngChunk("IEND", new Uint8Array(0)),
    ]),
  );
}

export const RED: Uint8Array = pngOf([255, 0, 0]);
export const BLUE: Uint8Array = pngOf([0, 0, 255]);

function chapter(title: string, body: string): string {
  return `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
}

/* A book with two chapters, a picture in each. The size of a damaged part is a lie. */
export function sampleBook({ damaged }: { readonly damaged?: string } = {}): Uint8Array {
  const files: ZipFile[] = [
    { name: "mimetype", data: "application/epub+zip", stored: true },
    {
      name: "META-INF/container.xml",
      data: '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    {
      name: "book.opf",
      data: '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Two Lamps</dc:title><dc:creator>Ada Example</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/><item id="b" href="two.xhtml" media-type="application/xhtml+xml"/><item id="r" href="red.png" media-type="image/png"/><item id="u" href="blue.png" media-type="image/png"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
    },
    {
      name: "one.xhtml",
      data: chapter(
        "Red",
        '<p>The first lamp is red.</p><p><img src="red.png" alt="A red dot"/></p>',
      ),
    },
    {
      name: "two.xhtml",
      data: chapter(
        "Blue",
        '<p>The second one is blue.</p><p><img src="blue.png" alt="A blue dot"/></p>',
      ),
    },
    { name: "red.png", data: RED },
    { name: "blue.png", data: BLUE },
  ];
  return zipOf(files.map((file) => (file.name === damaged ? { ...file, claims: 7 } : file)));
}
