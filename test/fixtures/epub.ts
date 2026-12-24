import { zipOf, type ZipFile } from "./zip.ts";

export interface BookParts {
  /* File name in `OEBPS` to the markup of its body, in spine order. */
  readonly chapters: Readonly<Record<string, string>>;
  /* Elements of the metadata block. */
  readonly metadata?: string;
  /* `li` entries of the navigation document, or nothing for a book without one. */
  readonly nav?: string;
  /* `navPoint` entries of an NCX. */
  readonly ncx?: string;
  /* Extra manifest items. */
  readonly manifest?: string;
  /* Spine entries, when they aren't the chapters. */
  readonly spine?: string;
  /* More files in the archive. */
  readonly files?: readonly ZipFile[];
}

/* An XHTML document the way books write one, with its XML declaration and namespaces. */
export function xhtml(body: string, title = "x"): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>${title}</title></head>
<body>${body}</body></html>`;
}

function opfOf(parts: BookParts, names: readonly string[]): string {
  const items = names.map(
    (name, at) => `<item id="c${at}" href="${name}" media-type="application/xhtml+xml"/>`,
  );
  if (parts.nav !== undefined) {
    items.push(
      '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    );
  }
  if (parts.ncx !== undefined) {
    items.push('<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>');
  }
  const spine = parts.spine ?? names.map((_, at) => `<itemref idref="c${at}"/>`).join("");
  return `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">
${parts.metadata ?? '<dc:title>Book</dc:title><dc:identifier id="uid">urn:uuid:1</dc:identifier>'}
</metadata>
<manifest>${items.join("")}${parts.manifest ?? ""}</manifest>
<spine toc="ncx">${spine}</spine>
</package>`;
}

/* Builds a book from the bodies of its chapters. */
export function bookOf(parts: BookParts): Uint8Array {
  const names = Object.keys(parts.chapters);
  const files: ZipFile[] = [
    { name: "mimetype", data: "application/epub+zip", stored: true },
    {
      name: "META-INF/container.xml",
      data: '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    { name: "OEBPS/content.opf", data: opfOf(parts, names) },
    ...names.map((name) => ({ name: `OEBPS/${name}`, data: xhtml(parts.chapters[name]!) })),
    ...(parts.files ?? []),
  ];
  if (parts.nav !== undefined) {
    const nav = `<nav epub:type="toc"><ol>${parts.nav}</ol></nav>`;
    files.push({ name: "OEBPS/nav.xhtml", data: xhtml(nav) });
  }
  if (parts.ncx !== undefined) {
    const ncx = `<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>${parts.ncx}</navMap></ncx>`;
    files.push({ name: "OEBPS/toc.ncx", data: ncx });
  }
  return zipOf(files);
}

/* A file that lists parts as encrypted with an algorithm. */
export function encryptionOf(uris: readonly string[], algorithm: string): ZipFile {
  const data = uris
    .map(
      (uri) =>
        `<EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><EncryptionMethod Algorithm="${algorithm}"/><CipherData><CipherReference URI="${uri}"/></CipherData></EncryptedData>`,
    )
    .join("");
  return {
    name: "META-INF/encryption.xml",
    data: `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container">${data}</encryption>`,
  };
}
