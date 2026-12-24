import { deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { EncryptedError, LimitError, MalformedError, type Note } from "../src/index.ts";
import { inspect, read } from "../src/pdf.ts";
import {
  ascii85,
  asciiHex,
  blocks,
  book,
  type Body,
  ENCRYPTED,
  flate,
  join,
  kinds,
  latin1,
  lines,
  lzw,
  markdown,
  neighbors,
  objectsOf,
  packedPdf,
  pageNumber,
  pdf,
  pngPredicted,
  predicted,
  runLength,
  stream,
  write,
} from "./fixtures/pdf.ts";

const hello = (value: string): string => write(value, [72, 700]);

/* A one page file whose content stream is exactly this object. */
const withContent = (content: Body): Uint8Array =>
  pdf({ ...objectsOf([""]), [pageNumber(1) + 1]: content });

interface Picture {
  readonly width: number;
  readonly height: number;
  readonly pixels: number[][];
}

/* The data of a PNG by the names of its chunks. */
function chunksOf(png: Uint8Array): ReadonlyMap<string, Uint8Array> {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks = new Map<string, Uint8Array>();
  for (let at = 8; at < png.length;) {
    const length = view.getUint32(at);
    const name = String.fromCodePoint(...png.subarray(at + 4, at + 8));
    const before = chunks.get(name) ?? new Uint8Array();
    chunks.set(name, join([before, png.subarray(at + 8, at + 8 + length)]));
    at += 12 + length;
  }
  return chunks;
}

/* The rows of a PNG with their filters undone. */
function unfiltered(
  data: Uint8Array,
  shape: { readonly row: number; readonly step: number },
): Uint8Array {
  const { row } = shape;
  const raw = inflateSync(data);
  const out = new Uint8Array((raw.length / (row + 1)) * row);
  for (let at = 0; at < out.length; at++) {
    const start = Math.floor(at / row) * (row + 1);
    out[at] = raw[start + 1 + (at % row)]! + predicted(raw[start]!, neighbors(out, at, shape));
  }
  return out;
}

/* The pixels of a PNG: each as its channels from 0 to 255, palettes looked up. */
function decodePng(png: Uint8Array): Picture {
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks = chunksOf(png);
  const head = chunks.get("IHDR")!;
  const [width, height] = [head[3]!, head[7]!];
  const [depth, color] = [head[8]!, head[9]!];
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color]!;
  const row = Math.ceil((width * channels * depth) / 8);
  const step = Math.max(1, (channels * depth) >> 3);
  const lineData = unfiltered(chunks.get("IDAT")!, { row, step });
  const palette = chunks.get("PLTE");
  const pixels = Array.from({ length: width * height }, (_, index) => {
    const [x, y] = [index % width, Math.floor(index / width)];
    const samples = Array.from({ length: channels }, (_, channel) => {
      const bit = (x * channels + channel) * depth;
      return (lineData[y * row + (bit >> 3)]! >> (8 - depth - (bit % 8))) & ((1 << depth) - 1);
    });
    if (color === 3) return [...palette!.subarray(samples[0]! * 3, samples[0]! * 3 + 3)];
    return samples.map((sample) => (sample * 255) / ((1 << depth) - 1));
  });
  return { width, height, pixels };
}

describe("pdf files", () => {
  it("shows the text of the last save of a file that was updated in place", () => {
    const before = book([hello("Draft version")]);
    const tail = String.fromCodePoint(...before.subarray(-40));
    const previous = /startxref\n(\d+)/.exec(tail)![1]!;
    const content = pageNumber(1) + 1;
    const object = join([
      latin1(`${content} 0 obj\n`),
      stream(hello("Final version")),
      latin1("\nendobj\n"),
    ]);
    const offset = String(before.length).padStart(10, "0");
    const update =
      `xref\n${content} 1\n${offset} 00000 n \ntrailer\n` +
      `<< /Size ${content + 1} /Root 1 0 R /Prev ${previous} >>\n` +
      `startxref\n${before.length + object.length}\n%%EOF\n`;
    const document = read(join([before, object, latin1(update)]));
    expect(blocks(document)).toEqual([
      { type: "paragraph", content: [{ type: "text", text: "Final version" }] },
    ]);
    expect(kinds(document)).not.toContain("damaged");
  });

  it("reads a file with a cross-reference stream and objects packed in an object stream", () => {
    const file = packedPdf(objectsOf([hello("Packed away")]));
    const document = read(file);
    expect(markdown(file)).toBe("Packed away");
    expect(kinds(document)).not.toContain("damaged");
  });

  it("rebuilds a file whose offsets are all wrong and says it was damaged", () => {
    const file = book([hello("Still here")]);
    const header = latin1("%PDF-1.7\n");
    const shifted = join([header, latin1("% a mail gateway added this\n"), file.subarray(9)]);
    expect(markdown(shifted)).toBe("Still here");
    expect(kinds(read(shifted))).toContain("damaged");
  });

  it("gives what is left of a cut off file", () => {
    const file = book([hello("First page survives"), hello("Second page is lost")]);
    const cut = String.fromCodePoint(...file).indexOf("Second page");
    const document = read(file.subarray(0, cut));
    expect(markdown(file.subarray(0, cut))).toContain("First page survives");
    expect(kinds(document)).toContain("damaged");
  });

  it("refuses a file that is no PDF at all", () => {
    const note = latin1("Dear Sir, please find the report attached.\n".repeat(40));
    expect(() => read(note)).toThrow(MalformedError);
  });

  it("reads each page once when the page tree loops back on itself", () => {
    const objects = {
      ...objectsOf([hello("Only once")]),
      2: `<< /Type /Pages /Kids [2 0 R ${pageNumber(1)} 0 R 2 0 R] /Count 3 >>`,
    };
    const document = read(pdf(objects));
    expect(document.pages).toHaveLength(1);
    expect(document.metadata.pages).toBe(1);
  });

  it("stops a form that draws itself and says something was cut", () => {
    const form = stream(
      `${hello("Echo")}1 0 0 1 0 -20 cm /Again Do`,
      "/Type /XObject /Subtype /Form /BBox [0 0 612 792] " +
        "/Resources << /Font << /F1 3 0 R >> /XObject << /Again 10 0 R >> >>",
    );
    const file = book([{ content: "/Again Do", resources: "/XObject << /Again 10 0 R >>" }], {
      objects: { 10: form },
    });
    const document = read(file);
    expect(markdown(file)).toContain("Echo");
    expect(kinds(document)).toContain("truncated");
  });

  it("stops at maxBytes when a small file unpacks to much more", () => {
    const file = withContent(flate(`${hello("bomb")}${" ".repeat(4_000_000)}`));
    expect(file.length).toBeLessThan(10_000);
    expect(() => read(file, { maxBytes: 1_000_000 })).toThrow(LimitError);
  });
});

describe("pdf filters", () => {
  const report = Array.from(
    { length: 50 },
    (_, row) => `Row ${row + 1} of the ledger balances: ${"=".repeat(20)} ${row * 7}`,
  );
  const content = latin1(lines(report, [72, 740], { size: 10 }));
  const columns = 32;
  const padded = new Uint8Array(Math.ceil(content.length / columns) * columns).fill(32);
  padded.set(content);

  const packings: readonly (readonly [string, Body])[] = [
    [
      "Flate with PNG predictors",
      stream(
        deflateSync(pngPredicted(padded, columns)),
        `/Filter /FlateDecode /DecodeParms << /Predictor 15 /Columns ${columns} >>`,
      ),
    ],
    ["LZW", stream(lzw(content), "/Filter /LZWDecode")],
    ["ASCII85", stream(ascii85(content), "/Filter /ASCII85Decode")],
    ["ASCIIHex", stream(asciiHex(content), "/Filter /ASCIIHexDecode")],
    ["RunLength", stream(runLength(content), "/Filter /RunLengthDecode")],
    [
      "ASCII85 around Flate",
      stream(ascii85(deflateSync(content)), "/Filter [/ASCII85Decode /FlateDecode]"),
    ],
  ];

  it.each(packings)("reads text packed with %s", (_, packed) => {
    const document = read(withContent(packed));
    const text = markdown(withContent(packed));
    expect(text).toBe(markdown(withContent(stream(content))));
    expect(text).toContain(`Row 1 of the ledger balances: ${"=".repeat(20)} 0`);
    expect(text).toContain(`Row 50 of the ledger balances: ${"=".repeat(20)} 343`);
    expect(kinds(document)).not.toContain("damaged");
  });
});

describe("pdf encryption", { timeout: 60_000 }, () => {
  const files = [
    ["AES-256", ENCRYPTED.aes256],
    ["AES-128", ENCRYPTED.aes128],
    ["RC4", ENCRYPTED.rc4128],
  ] as const;
  const bytes = (base64: string): Uint8Array => latin1(atob(base64));
  const caught = (run: () => unknown): unknown => {
    try {
      run();
    } catch (error) {
      return error;
    }
    return undefined;
  };

  it.each(files)("opens %s with the user password or the owner password", (_, base64) => {
    for (const password of ["user", "owner"]) {
      const document = read(bytes(base64), { password });
      expect(markdown(bytes(base64), { password })).toBe("Secret meeting at noon");
      expect(document.metadata).toMatchObject({ title: "Plan", encrypted: true });
    }
  });

  it.each(files)("asks for the password of %s, and rejects a wrong one", (_, base64) => {
    for (const open of [read, inspect]) {
      const missing = caught(() => open(bytes(base64)));
      const wrong = caught(() => open(bytes(base64), { password: "guess" }));
      expect(missing).toBeInstanceOf(EncryptedError);
      expect(missing).toMatchObject({ reason: "password-needed" });
      expect(wrong).toMatchObject({ reason: "password-wrong" });
    }
  });

  it("opens a file with an empty user password without asking", () => {
    expect(markdown(bytes(ENCRYPTED.emptyPassword))).toBe("Secret meeting at noon");
    expect(read(bytes(ENCRYPTED.emptyPassword)).metadata.encrypted).toBe(true);
  });
});

describe("pdf scans", () => {
  /* A page with nothing on it but one picture. */
  const scan = (image: Body, more: Readonly<Record<number, Body>> = {}): Uint8Array => {
    const content = "q 612 0 0 792 0 0 cm /Im Do Q";
    const page = { content, fonts: false, resources: "/XObject << /Im 10 0 R >>" } as const;
    return book([page], { objects: { 10: image, ...more } });
  };
  const header = (width: number, height: number, rest: string): string =>
    `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} ${rest}`;
  const rgb = "/ColorSpace /DeviceRGB /BitsPerComponent 8";
  const picture = (file: Uint8Array): Picture => {
    const [attachment] = read(file).attachments;
    expect(attachment).toMatchObject({ mediaType: "image/png", role: "image", page: 1 });
    return decodePng(attachment!.bytes());
  };

  it("says that a page with only a picture has no text, and keeps the picture", () => {
    const file = scan(flate(Uint8Array.of(9, 9, 9), header(1, 1, rgb)));
    const document = read(file);
    expect(kinds(document)).toContain("no-text-layer");
    expect(blocks(document)).toMatchObject([
      { type: "paragraph", content: [{ type: "image", attachment: "image-10.png" }] },
    ]);
    expect(inspect(file).losses.map((loss) => loss.kind)).toContain("no-text-layer");
  });

  it("tells a scan from a page of text even when a font is declared", () => {
    const image = { 10: flate(Uint8Array.of(9, 9, 9), header(1, 1, rgb)) };
    const resources = "/XObject << /Im 10 0 R >>";
    const draw = "q 612 0 0 792 0 0 cm /Im Do Q\n";
    const losses = (content: string): string[] => {
      const file = book([{ content, resources }], { objects: image });
      expect(kinds(read(file)).includes("no-text-layer")).toBe(
        inspect(file).losses.some((loss) => loss.kind === "no-text-layer"),
      );
      return inspect(file).losses.map((loss) => loss.message);
    };
    expect(losses(draw)).toEqual(["no text layer, only pictures on page 1"]);
    expect(losses(draw + write("A caption", [72, 700]))).toEqual([]);
  });

  /* Every sample counts from the one a pixel before it. */
  const differences = (row: readonly number[], colors: number, bits: number): number[] =>
    row.map((value, at) => (value - (row[at - colors] ?? 0)) & (2 ** bits - 1));
  const packedRow = (row: readonly number[], bits: number): number[] => {
    const text = row.map((value) => value.toString(2).padStart(bits, "0")).join("");
    return (text.padEnd(Math.ceil(text.length / 8) * 8, "0").match(/.{8}/gu) ?? []).map((byte) =>
      Number.parseInt(byte, 2),
    );
  };

  it.each([
    [1, "Gray"],
    [2, "Gray"],
    [4, "Gray"],
    [8, "RGB"],
    [16, "RGB"],
  ] as const)("undoes the TIFF predictor on samples of %i bits", (bits, space) => {
    const colors = space === "RGB" ? 3 : 1;
    const [width, height] = [5, 3];
    const rows = Array.from({ length: height }, (_, y) =>
      Array.from({ length: width * colors }, (__, x) => (x * 7919 + y * 104_729) % 2 ** bits),
    );
    const entries = `/ColorSpace /Device${space} /BitsPerComponent ${bits}`;
    const predictor = `/DecodeParms << /Predictor 2 /Colors ${colors} /BitsPerComponent ${bits} /Columns ${width} >>`;
    const plain = rows.flatMap((row) => packedRow(row, bits));
    const coded = rows.flatMap((row) => packedRow(differences(row, colors, bits), bits));
    const [expected] = read(scan(flate(Uint8Array.from(plain), header(5, 3, entries)))).attachments;
    const image = flate(Uint8Array.from(coded), header(5, 3, `${entries} ${predictor}`));
    const [found] = read(scan(image)).attachments;
    expect(coded).not.toEqual(plain);
    expect(found!.bytes()).toEqual(expected!.bytes());
  });

  it("gives a picture whose palette is written in itself", () => {
    const image = flate(Uint8Array.of(1), header(1, 1, "/ColorSpace 11 0 R /BitsPerComponent 8"));
    const file = scan(image, { 11: "[/Indexed 11 0 R 1 <000000FFFFFF>]" });
    expect(picture(file)).toMatchObject({ width: 1, height: 1 });
  });

  it("turns an 8-bit color picture into a PNG with the same pixels", () => {
    const data = Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255, 250, 128, 7);
    expect(picture(scan(flate(data, header(2, 2, rgb))))).toEqual({
      width: 2,
      height: 2,
      pixels: [
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
        [250, 128, 7],
      ],
    });
  });

  it("turns a black and white picture into a PNG with the same pixels", () => {
    const data = Uint8Array.of(0b1010_1010, 0b1100_0000, 0b0101_0101, 0b0000_0000);
    const gray = "/ColorSpace /DeviceGray /BitsPerComponent 1";
    const { width, height, pixels } = picture(scan(flate(data, header(10, 2, gray))));
    expect([width, height]).toEqual([10, 2]);
    expect(pixels.map(([value]) => (value === 255 ? 1 : value)).join("")).toBe(
      "1010101011" + "0101010100",
    );
  });

  it("keeps the colors of a picture with a palette", () => {
    const space = "/ColorSpace [/Indexed /DeviceRGB 2 <C00000 00C000 0000C0>] /BitsPerComponent 8";
    const { pixels } = picture(scan(flate(Uint8Array.of(2, 0, 1, 2), header(2, 2, space))));
    expect(pixels).toEqual([
      [0, 0, 192],
      [192, 0, 0],
      [0, 192, 0],
      [0, 0, 192],
    ]);
  });

  it("keeps the soft mask of a picture as transparency", () => {
    const image = flate(
      Uint8Array.of(10, 20, 30, 40, 50, 60),
      header(2, 1, `${rgb} /SMask 11 0 R`),
    );
    const mask = flate(
      Uint8Array.of(255, 64),
      header(2, 1, "/ColorSpace /DeviceGray /BitsPerComponent 8"),
    );
    expect(picture(scan(image, { 11: mask })).pixels).toEqual([
      [10, 20, 30, 255],
      [40, 50, 60, 64],
    ]);
  });

  it("passes a JPEG through byte for byte", () => {
    const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 0xff, 0xd9);
    const file = scan(stream(jpeg, header(1, 1, `${rgb} /Filter /DCTDecode`)));
    const [attachment] = read(file).attachments;
    expect(attachment).toMatchObject({ name: "image-10.jpg", mediaType: "image/jpeg" });
    expect(attachment!.bytes()).toEqual(jpeg);
  });
});

describe("pdf annotations and forms", () => {
  /* One page with this text and these annotations, numbered from object 10. */
  const annotated = (content: string, annotations: readonly string[]): Uint8Array => {
    const objects = Object.fromEntries(annotations.map((value, at) => [at + 10, value]));
    const refs = annotations.map((_, at) => `${at + 10} 0 R`).join(" ");
    return book([{ content, entries: `/Annots [${refs}]` }], { objects });
  };
  const link = (rect: string, target: string): string =>
    `<< /Type /Annot /Subtype /Link /Rect [${rect}] ${target} >>`;
  const field = (rect: string, rest: string): string =>
    `<< /Type /Annot /Subtype /Widget /Rect [${rect}] /F 4 ${rest} >>`;

  it("puts a web link on the words it covers", () => {
    const target = "/A << /S /URI /URI (https://example.com/) >>";
    const file = annotated(hello("See our site now"), [link("96 696 136 712", target)]);
    expect(markdown(file)).toBe("See [our site](https://example.com/) now");
  });

  it("keeps the words of a link inside the document and reports the lost jump", () => {
    const target = `/Dest [${pageNumber(1)} 0 R /Fit]`;
    const file = annotated(hello("See chapter two"), [link("96 696 170 712", target)]);
    expect(markdown(file)).toBe("See chapter two");
    expect(kinds(read(file))).toContain("internal-link");
  });

  it("gives a comment as a note with its author and date", () => {
    const comment =
      "<< /Type /Annot /Subtype /Text /Rect [164 698 182 716] /T (Ada Lovelace) " +
      "/CreationDate (D:20240305101500Z) /Contents (Check this figure) >>";
    const document = read(annotated(hello("Revenue rose 4%"), [comment]));
    const [note] = document.notes;
    expect(note).toMatchObject<Partial<Note>>({
      kind: "comment",
      author: "Ada Lovelace",
      date: "2024-03-05T10:15:00Z",
      blocks: [{ type: "paragraph", content: [{ type: "text", text: "Check this figure" }] }],
    });
    expect(blocks(document)).toMatchObject([
      { content: [{ text: "Revenue rose 4%" }, { type: "note", note: note!.id }] },
    ]);
  });

  it("reads what was typed into a form, and ticked and empty check boxes", () => {
    const content =
      hello("Name:") + write("Subscribe", [90, 660]) + write("Print copies", [90, 630]);
    const file = annotated(content, [
      field("120 696 300 712", "/FT /Tx /T (name) /V (Jan Kowalski)"),
      field("72 658 84 670", "/FT /Btn /T (news) /V /Yes /AS /Yes"),
      field("72 628 84 640", "/FT /Btn /T (paper) /V /Off /AS /Off"),
    ]);
    const text = markdown(file);
    expect(text).toContain("Name: Jan Kowalski");
    expect(text).toContain("\u2612 Subscribe");
    expect(text).toContain("\u2610 Print copies");
  });

  it("leaves a typed password out", () => {
    const file = annotated(hello("Login:") + write("Password:", [72, 660]), [
      field("120 696 300 712", "/FT /Tx /T (user) /V (ada)"),
      field("140 656 300 672", "/FT /Tx /Ff 8192 /T (secret) /V (hunter2)"),
    ]);
    expect(markdown(file)).toContain("Login: ada");
    expect(markdown(file)).not.toContain("hunter2");
  });

  it("gives a file attached to the document with its bytes", () => {
    const file = book([hello("See the attached data")], {
      catalog: "/Names << /EmbeddedFiles << /Names [(data.csv) 10 0 R] >> >>",
      objects: {
        10: "<< /Type /Filespec /F (data.csv) /UF (data.csv) /EF << /F 11 0 R >> >>",
        11: flate("a,b\n1,2\n", "/Type /EmbeddedFile /Subtype /text#2Fcsv"),
      },
    });
    const [attachment] = read(file).attachments;
    expect(attachment).toMatchObject({ name: "data.csv", mediaType: "text/csv", role: "file" });
    expect(new TextDecoder().decode(attachment!.bytes())).toBe("a,b\n1,2\n");
  });
});

describe("pdf document data", () => {
  const info =
    "<< /Title (Annual plan) /Author (Ada Lovelace) /CreationDate (D:20240102030405+01'00') " +
    "/ModDate (D:20240203040506Z) >>";
  const report = (
    more: { readonly catalog?: string; readonly objects?: Readonly<Record<number, Body>> } = {},
  ): Uint8Array =>
    book(
      [
        write("Summary", [72, 740], { size: 20, font: "F2" }) +
          lines(["Sales grew in every region this year.", "Costs stayed level."], [72, 700]),
        write("Sales by region", [72, 740], { size: 16, font: "F2" }) +
          lines(["The north leads with a third of all sales.", "The south follows."], [72, 700]),
        write("Outlook", [72, 740], { size: 16, font: "F2" }) +
          lines(["We expect the same next year.", "No new risks were found."], [72, 700]),
      ],
      {
        catalog: `/Lang (pl-PL) ${more.catalog ?? ""}`,
        trailer: "/Info 10 0 R",
        objects: { 10: info, ...more.objects },
      },
    );

  it("gives the title, author, dates and language of the file", () => {
    expect(read(report()).metadata).toMatchObject({
      title: "Annual plan",
      authors: ["Ada Lovelace"],
      created: "2024-01-02T03:04:05+01:00",
      modified: "2024-02-03T04:05:06Z",
      language: "pl-PL",
      pages: 3,
    });
  });

  it("takes the title, authors and language from XMP when there is no Info", () => {
    const xmp =
      '<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
      '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">' +
      '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Field notes</rdf:li></rdf:Alt></dc:title>' +
      "<dc:creator><rdf:Seq><rdf:li>Ann Nowak</rdf:li><rdf:li>Bo Lee</rdf:li></rdf:Seq></dc:creator>" +
      "<dc:language><rdf:Bag><rdf:li>de</rdf:li></rdf:Bag></dc:language>" +
      "</rdf:Description></rdf:RDF></x:xmpmeta>";
    const file = book([hello("Notes")], {
      catalog: "/Metadata 10 0 R",
      objects: { 10: stream(xmp, "/Type /Metadata /Subtype /XML") },
    });
    expect(read(file).metadata).toMatchObject({
      title: "Field notes",
      authors: ["Ann Nowak", "Bo Lee"],
      language: "de",
    });
  });

  it("gives the bookmarks with their levels and pages", () => {
    const [first, third] = [pageNumber(1), pageNumber(3)];
    const file = report({
      catalog: "/Outlines 11 0 R",
      objects: {
        11: "<< /Type /Outlines /First 12 0 R /Last 13 0 R >>",
        12: `<< /Title (Start) /Parent 11 0 R /Next 13 0 R /Dest [${first} 0 R /Fit] >>`,
        13: `<< /Title (Plans) /Parent 11 0 R /First 14 0 R /Dest [${third} 0 R /Fit] >>`,
        14: `<< /Title (Risks) /Parent 13 0 R /A << /S /GoTo /D [${third} 0 R /XYZ 0 700 0] >> >>`,
      },
    });
    expect(read(file).outline).toEqual([
      { title: "Start", level: 1, page: 1 },
      { title: "Plans", level: 1, page: 3 },
      { title: "Risks", level: 2, page: 3 },
    ]);
  });

  it("shows the page numbers printed in the file, such as iv", () => {
    const file = report({ catalog: "/PageLabels << /Nums [0 << /S /r /St 4 >> 1 << /S /D >>] >>" });
    expect(read(file).pages.map(({ number, label }) => [number, label])).toEqual([
      [1, "iv"],
      [2, "1"],
      [3, "2"],
    ]);
  });

  it("reads one page exactly as a full read does", () => {
    const [full, part] = [read(report()), read(report(), { pages: "2" })];
    expect(part.pages).toEqual([full.pages[1]]);
    expect(part.pages[0]!.blocks[0]).toMatchObject({ type: "heading", level: 2 });
    expect(part.metadata.pages).toBe(3);
  });

  it("tells the same about a file from inspect as from read", () => {
    const file = report({
      catalog: "/Outlines 11 0 R",
      objects: {
        11: "<< /Type /Outlines /First 12 0 R >>",
        12: `<< /Title (Outlook) /Parent 11 0 R /Dest [${pageNumber(3)} 0 R /Fit] >>`,
      },
    });
    const [{ metadata, outline }, full] = [inspect(file), read(file)];
    expect(metadata).toEqual(full.metadata);
    expect(outline).toEqual(full.outline);
    expect(metadata).toMatchObject({ title: "Annual plan", pages: 3 });
  });
});

/* A catalog packed into an object stream, encrypted with an empty user password. */
const ENCRYPTED_PACKED =
  "JVBERi0xLjcKJeLjz9MKNiAwIG9iago8PCAvVHlwZSAvT2JqU3RtIC9OIDQgL0ZpcnN0IDIwIC9MZW5ndGggMjYxID4+" +
  "CnN0cmVhbQpTGnXO0JUEPxgUzw3Jwhpy4SIrDNi1hE65I4oQ9w4xokwDGJqYfehVYiBvzdBhRthnuK1dzUBDyo6hkLz0" +
  "S9XdP4WGbgOkl48ysHDkzhJztYqn9LUULGG9ZaWdoaAipBiRUWeBBBIGXlroTdxzLRMFcN6Iatib2HUduDYKZCwyxssB" +
  "QFmiHh4WzfebNS/8dMBXv4WKUtrRckIrE2/+m6DkGuBVGFC8E7OmmRZqN1R5EJQvkmzJLp6IQS4BR0bvW+AfdBnSZmu/" +
  "CS4vjnDB9TW2ssOFn4Qn19UMrq+WRIxQ9xzcrn+MwUVOQ8fK+qiweiKBE2d9RkaVoC0Lwh+7P8xQem56XPIKZW5kc3Ry" +
  "ZWFtCmVuZG9iago0IDAgb2JqCjw8ICAvTGVuZ3RoIDU1ID4+CnN0cmVhbQqBB+z8AVh84IPVDob/FQZ83eU0kHKmWHr7" +
  "bmdcBc2wdxHFb8fmtDlFC0zGoHmUHZMi+PVk8nBPCmVuZHN0cmVhbQplbmRvYmoKNyAwIG9iago8PCAvRmlsdGVyIC9T" +
  "dGFuZGFyZCAvViAyIC9SIDMgL0xlbmd0aCAxMjggL1AgLTQgL08gPDM2NDUxYmQzOWQ3NTNiN2MxZDEwOTIyYzI4ZTY2" +
  "NjVhYTRmMzM1M2ZiMDM0OGI1MzY4OTNlM2IxZGI1YzU3OWI+IC9VIDxmMzViYzk0ODRlMmUzMGNlN2NhNDMzOTFiM2Vm" +
  "N2ZjYzAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwPiA+PgplbmRvYmoKOCAwIG9iago8PCAvVHlwZSAvWFJl" +
  "ZiAvU2l6ZSA5IC9XIFsxIDIgMl0gL1Jvb3QgMSAwIFIgL0VuY3J5cHQgNyAwIFIgL0lEIFs8MDEyMzQ1Njc4OWFiY2Rl" +
  "ZjAxMjM0NTY3ODlhYmNkZWY+IDwwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZj5dIC9MZW5ndGggNDUgPj4K" +
  "c3RyZWFtCgAAAAAAAgAGAAACAAYAAQIABgACAQFkAAACAAYAAwEADwAAAQHOAAABAp0AAAplbmRzdHJlYW0KZW5kb2Jq" +
  "CnN0YXJ0eHJlZgo2NjkKJSVFT0YK";

/* The same, where streams aren't encrypted except the content, which names the crypt filter. */
const ENCRYPTED_NAMED =
  "JVBERi0xLjcKJeLjz9MKNiAwIG9iago8PCAvVHlwZSAvT2JqU3RtIC9OIDQgL0ZpcnN0IDIwIC9MZW5ndGggMjYxID4+" +
  "CnN0cmVhbQoxIDAgMiAzNCAzIDc2IDUgMTg2IDw8IC9UeXBlIC9DYXRhbG9nIC9QYWdlcyAyIDAgUiA+PiA8PCAvVHlw" +
  "ZSAvUGFnZXMgL0tpZHMgWzMgMCBSXSAvQ291bnQgMSA+PiA8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDIgMCBSIC9NZWRp" +
  "YUJveCBbMCAwIDYxMiA3OTJdIC9Db250ZW50cyA0IDAgUiAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GIDUgMCBSID4+" +
  "ID4+ID4+IDw8IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9UeXBlMSAvQmFzZUZvbnQgL0hlbHZldGljYSA+PiAKZW5kc3Ry" +
  "ZWFtCmVuZG9iago0IDAgb2JqCjw8IC9GaWx0ZXIgL0NyeXB0IC9EZWNvZGVQYXJtcyA8PCAvVHlwZSAvQ3J5cHRGaWx0" +
  "ZXJEZWNvZGVQYXJtcyAvTmFtZSAvU3RkQ0YgPj4gL0xlbmd0aCA1NSA+PgpzdHJlYW0KgQfs/AFYfOCD1Q6G/xUGfN3l" +
  "NJByplh6+25nXAXNsHcRxW/H5rQ5RQtMxqB5lB2TIvj1ZPJwTwplbmRzdHJlYW0KZW5kb2JqCjcgMCBvYmoKPDwgL0Zp" +
  "bHRlciAvU3RhbmRhcmQgL1YgNCAvUiA0IC9MZW5ndGggMTI4IC9DRiA8PCAvU3RkQ0YgPDwgL0NGTSAvVjIgL0xlbmd0" +
  "aCAxNiAvQXV0aEV2ZW50IC9Eb2NPcGVuID4+ID4+IC9TdG1GIC9JZGVudGl0eSAvU3RyRiAvU3RkQ0YgL1AgLTQgL08g" +
  "PDM2NDUxYmQzOWQ3NTNiN2MxZDEwOTIyYzI4ZTY2NjVhYTRmMzM1M2ZiMDM0OGI1MzY4OTNlM2IxZGI1YzU3OWI+IC9V" +
  "IDxmMzViYzk0ODRlMmUzMGNlN2NhNDMzOTFiM2VmN2ZjYzAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwPiA+" +
  "PgplbmRvYmoKOCAwIG9iago8PCAvVHlwZSAvWFJlZiAvU2l6ZSA5IC9XIFsxIDIgMl0gL1Jvb3QgMSAwIFIgL0VuY3J5" +
  "cHQgNyAwIFIgL0lEIFs8MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY+IDwwMTIzNDU2Nzg5YWJjZGVmMDEy" +
  "MzQ1Njc4OWFiY2RlZj5dIC9MZW5ndGggNDUgPj4Kc3RyZWFtCgAAAAAAAgAGAAACAAYAAQIABgACAQFkAAACAAYAAwEA" +
  "DwAAAQIaAAABA0UAAAplbmRzdHJlYW0KZW5kb2JqCnN0YXJ0eHJlZgo4MzcKJSVFT0YK";

/* A file without a table: the catalog, one page and whatever follows. */
const loose = (more: Body): Uint8Array =>
  join([
    latin1(
      "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n" +
        "2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj\n3 0 obj << /Type /Page >> endobj\n",
    ),
    typeof more === "string" ? latin1(more) : more,
    latin1("\ntrailer << /Root 1 0 R >>\n"),
  ]);

describe("pdf damage", () => {
  const text = lines(
    Array.from({ length: 40 }, (_, row) => `Row ${row + 1} of the ledger, ${row * 7}`),
    [72, 740],
    { size: 10 },
  );

  it("reports a stream that broke off, but not one whose checksum alone is off", () => {
    const whole = deflateSync(text);
    const cut = withContent(stream(whole.subarray(0, whole.length >> 1), "/Filter /FlateDecode"));
    expect(markdown(cut)).toContain("Row 1 of the ledger");
    expect(kinds(read(cut))).toContain("damaged");

    /* Corrupt data can look finished long before the stream is. */
    const tail = new Uint8Array(200).fill(7);
    const early = withContent(stream(join([whole, tail]).fill(7, whole.length - 4), "/Filter /Fl"));
    expect(kinds(read(early))).toContain("damaged");

    const off = Uint8Array.from(whole);
    off[off.length - 1] = off.at(-1)! ^ 1;
    for (const packed of [off, whole.subarray(0, -4)]) {
      const file = withContent(stream(packed, "/Filter /FlateDecode"));
      expect(markdown(file)).toContain("Row 40 of the ledger");
      expect(kinds(read(file))).not.toContain("damaged");
    }
  });

  it("opens an encrypted file whose catalog sits in an object stream", () => {
    const file = latin1(atob(ENCRYPTED_PACKED));
    expect(markdown(file)).toBe("Text of an encrypted file");
  });

  it("unlocks before it unpacks the object streams of a file with a broken table", () => {
    const file = latin1(atob(ENCRYPTED_PACKED).replace("startxref\n669", "startxref\n999999"));
    expect(markdown(file)).toBe("Text of an encrypted file");
    expect(kinds(read(file))).toContain("damaged");
  });

  it("decrypts a stream that names a crypt filter of the document", () => {
    expect(markdown(latin1(atob(ENCRYPTED_NAMED)))).toBe("Text of an encrypted file");
  });
});

describe("pdf page and name trees", () => {
  const two = [write("Alpha", [72, 400]), write("Beta", [72, 400])];
  const listed = (kids: string, spec: Readonly<Record<number, Body>> = {}): Uint8Array =>
    pdf({ ...objectsOf(two), 2: `<< /Type /Pages /Kids [${kids}] >>`, ...spec });
  const [first, second] = [`${pageNumber(1)} 0 R`, `${pageNumber(2)} 0 R`];

  it("counts a page listed twice as two pages", () => {
    const document = read(listed(`${first} ${second} ${first}`));
    expect(document.metadata.pages).toBe(3);
    expect(markdown(listed(`${first} ${second} ${first}`)).match(/Alpha|Beta/gu)).toEqual([
      "Alpha",
      "Beta",
      "Alpha",
    ]);
  });

  it("reads only so many pages listed again, and says so", () => {
    const document = read(listed(`${first} `.repeat(10_005)));
    expect(document.metadata.pages).toBe(10_001);
    expect(document.losses).toContainEqual(
      expect.objectContaining({ kind: "truncated", count: 4 }),
    );
  });

  it("walks an array of kids once, however many nodes share it", () => {
    const nodes = Array.from({ length: 20_000 }, (_, at) => at + 1000);
    const shared = Object.fromEntries(
      nodes.map((node) => [node, "<< /Type /Pages /Kids 7 0 R >>"]),
    );
    const kids = `[${nodes.map((node) => `${node} 0 R`).join(" ")} ${first}]`;
    const file = listed("7 0 R", { ...shared, 2: "<< /Type /Pages /Kids 7 0 R >>", 7: kids });
    expect(markdown(file)).toBe("Alpha");
  });

  it("walks an array of a name tree once, however many nodes share it", () => {
    const nodes = Array.from({ length: 20_000 }, (_, at) => at + 1000);
    const shared = Object.fromEntries(nodes.map((node) => [node, "<< /Kids 7 0 R >>"]));
    const file = pdf({
      ...objectsOf([hello("Alpha")], { catalog: "/PageLabels << /Kids 7 0 R >>" }),
      ...shared,
      7: `[${nodes.map((node) => `${node} 0 R`).join(" ")}]`,
    });
    expect(markdown(file)).toBe("Alpha");
  });

  it("takes a list of kids longer than a call takes arguments", () => {
    const file = book([hello("Alpha")], {
      catalog: `/PageLabels << /Kids [${"10 0 R ".repeat(200_000)}] >>`,
      objects: { 10: "<< /Nums [0 << /P (A-) /S /D >>] >>" },
    });
    expect(read(file).pages[0]).toMatchObject({ label: "A-1" });
  });

  it("survives a destination that wraps itself", () => {
    const file = book([hello("Alpha")], {
      catalog: "/Outlines << /First 10 0 R >>",
      objects: { 10: "<< /Title (Loop) /Dest 11 0 R >>", 11: "<< /D 11 0 R >>" },
    });
    expect(read(file).outline).toEqual([{ title: "Loop", level: 1 }]);
  });
});

describe("pdf hostile structures", () => {
  /* Each of these takes quadratic time when a broken object runs on to the end of the file. */
  const openers = ["[", "(", "<", "<<", "%", "<<>>stream\n"];

  it.each(openers)("ends every unclosed %s where the next object starts", (opener) => {
    const objects = Array.from({ length: 30_000 }, (_, at) => `${at + 10} 0 obj${opener} `);
    const file = loose(objects.join(""));
    expect(read(file).metadata.pages).toBe(1);
  });

  it("ends every unclosed trailer where the next one starts", () => {
    expect(read(loose("trailer(".repeat(30_000))).metadata.pages).toBe(1);
  });

  it("passes over any number of stray closing marks", () => {
    const file = withContent(stream(`${"> ".repeat(100_000)}${hello("Still read")}`));
    expect(markdown(file)).toBe("Still read");
  });

  /* A few kilobytes of file that unpack to a few megabytes and hundreds of thousands of objects. */
  const bombs: readonly (readonly [string, () => Uint8Array])[] = [
    [
      "an object stream of names",
      () => {
        const packed = flate(`10 0 [${"/A ".repeat(400_000)}]`, "/Type /ObjStm /N 1 /First 5");
        return loose(join([latin1("11 0 obj\n"), packed, latin1("\nendobj")]));
      },
    ],
    [
      "an XMP packet of empty elements",
      () => {
        const xmp = flate(`<x>${"<a/>".repeat(400_000)}</x>`, "/Type /Metadata /Subtype /XML");
        return book([""], { catalog: "/Metadata 10 0 R", objects: { 10: xmp } });
      },
    ],
  ];

  it.each(bombs)("charges %s for the memory its objects take", (_, build) => {
    expect(() => read(build(), { maxBytes: 10_000_000 })).toThrow(LimitError);
  });

  it("charges a string each time it is decoded, however few objects hold it", () => {
    const marks = Array.from({ length: 100 }, (_, at) => at + 200);
    const items = marks.map((mark): [number, string] => [
      mark,
      `<< /Title 10 0 R ${mark < 299 ? `/Next ${mark + 1} 0 R` : ""} >>`,
    ]);
    const file = book([hello("Alpha")], {
      catalog: "/Outlines << /First 200 0 R >>",
      objects: { ...Object.fromEntries(items), 10: `(${"long title ".repeat(2000)})` },
    });
    expect(() => read(file, { maxBytes: 1_000_000 })).toThrow(LimitError);
  });

  it("follows a chain of lengths only so far", () => {
    const chain = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, at) => [
        at + 1000,
        `<< /Length ${at + 1001} 0 R >>\nstream\n${hello("Linked")}\nendstream`,
      ]),
    );
    const objects = objectsOf([""]);
    const page = String(objects[pageNumber(1)]).replace(`${pageNumber(1) + 1} 0 R`, "1000 0 R");
    expect(markdown(pdf({ ...objects, ...chain, [pageNumber(1)]: page }))).toBe("Linked");
  });
});

describe("pdf files and pictures handed out", () => {
  const picture = (entries: string, data: Body, more: Readonly<Record<number, Body>> = {}) => {
    const image = stream(data, `/Type /XObject /Subtype /Image ${entries}`);
    const content = "q 612 0 0 792 0 0 cm /Im Do Q";
    const page = { content, fonts: false, resources: "/XObject << /Im 10 0 R >>" } as const;
    return book([page], { objects: { 10: image, ...more } });
  };
  const bytesOf = (file: Uint8Array, maxBytes?: number): (() => Uint8Array) => {
    const [attachment] = read(file, maxBytes === undefined ? {} : { maxBytes }).attachments;
    return attachment!.bytes;
  };

  it("refuses a picture whose data is far too short for its size", () => {
    const entries = "/Width 16384 /Height 16384 /ColorSpace /DeviceRGB /BitsPerComponent 8";
    expect(bytesOf(picture(entries, ""))).toThrow(MalformedError);
  });

  it("refuses a picture with more inks than a PDF may have", () => {
    const space = `[/DeviceN [${"/Ink ".repeat(40)}] /DeviceGray 11 0 R]`;
    const entries = "/Width 2 /Height 1 /BitsPerComponent 8 /ColorSpace 12 0 R";
    const file = picture(entries, "x".repeat(80), { 11: "<< >>", 12: space });
    expect(bytesOf(file)).toThrow(MalformedError);
  });

  const inverted =
    "/Width 1000 /Height 1000 /ColorSpace /DeviceGray /BitsPerComponent 1 " +
    "/Decode [1 0] /Filter /FlateDecode";
  const bits = deflateSync(new Uint8Array(125_000));

  it("charges a picture to maxBytes before it converts it", () => {
    expect(bytesOf(picture(inverted, bits), 1_000_000)).toThrow(LimitError);
  });

  it("charges a picture once, however often it is asked for", () => {
    const bytes = bytesOf(picture(inverted, bits), 3_000_000);
    expect(bytes()).toEqual(bytes());
    expect(bytes()).toEqual(bytes());
  });

  const attached = (data: Uint8Array): Uint8Array =>
    book([hello("See the file")], {
      catalog: "/Names << /EmbeddedFiles << /Names [(a) 10 0 R] >> >>",
      objects: {
        10: "<< /Type /Filespec /F (ledger.txt) /EF << /F 11 0 R >> >>",
        11: stream(data, "/Type /EmbeddedFile /Filter /FlateDecode"),
      },
    });
  const ledger = latin1("0123456789".repeat(20_000));

  it("unpacks an embedded file as often as asked on the budget of once", () => {
    const bytes = bytesOf(attached(deflateSync(ledger)), 300_000);
    for (let round = 0; round < 3; round++) expect(bytes()).toEqual(ledger);
  });

  it("refuses to hand out a part of a damaged embedded file as the whole", () => {
    const packed = deflateSync(ledger);
    const bytes = bytesOf(attached(packed.subarray(0, packed.length >> 1)));
    expect(bytes).toThrow(MalformedError);
  });
});
