/** What Word, Excel and PowerPoint files share: parts, the relations between them, properties. */
import { EncryptedError, MalformedError } from "../errors.ts";
import type { Reading } from "../format.ts";
import { definedOnly, isoDate, splitAuthors, splitKeywords } from "../metadata.ts";
import type { Metadata } from "../model.ts";
import { hasOleStream, isOle } from "../ole.ts";
import { findPart, parsePart, type PartSource } from "../parts.ts";
import { child, elements, textOf, type XmlElement, type XmlPrefixes, XmlReader } from "../xml.ts";
import { Zip } from "../zip.ts";

const TRANSITIONAL = "http://schemas.openxmlformats.org";
const STRICT = "http://purl.oclc.org/ooxml";

/** Prefixes the readers match on. Strict files name the same things under other URIs. */
export const OFFICE_PREFIXES: XmlPrefixes = {
  [`${TRANSITIONAL}/wordprocessingml/2006/main`]: "w",
  [`${STRICT}/wordprocessingml/main`]: "w",
  [`${TRANSITIONAL}/spreadsheetml/2006/main`]: "x",
  [`${STRICT}/spreadsheetml/main`]: "x",
  [`${TRANSITIONAL}/presentationml/2006/main`]: "p",
  [`${STRICT}/presentationml/main`]: "p",
  [`${TRANSITIONAL}/drawingml/2006/main`]: "a",
  [`${STRICT}/drawingml/main`]: "a",
  [`${TRANSITIONAL}/drawingml/2006/chart`]: "c",
  [`${STRICT}/drawingml/chart`]: "c",
  [`${TRANSITIONAL}/drawingml/2006/diagram`]: "dgm",
  [`${STRICT}/drawingml/diagram`]: "dgm",
  [`${TRANSITIONAL}/drawingml/2006/picture`]: "pic",
  [`${STRICT}/drawingml/picture`]: "pic",
  [`${TRANSITIONAL}/drawingml/2006/spreadsheetDrawing`]: "xdr",
  [`${STRICT}/drawingml/spreadsheetDrawing`]: "xdr",
  [`${TRANSITIONAL}/drawingml/2006/wordprocessingDrawing`]: "wp",
  [`${STRICT}/drawingml/wordprocessingDrawing`]: "wp",
  [`${TRANSITIONAL}/officeDocument/2006/relationships`]: "r",
  [`${STRICT}/officeDocument/relationships`]: "r",
  [`${TRANSITIONAL}/officeDocument/2006/math`]: "m",
  [`${STRICT}/officeDocument/math`]: "m",
  [`${TRANSITIONAL}/officeDocument/2006/extended-properties`]: "ep",
  [`${STRICT}/officeDocument/extendedProperties`]: "ep",
  [`${TRANSITIONAL}/markup-compatibility/2006`]: "mc",
  [`${TRANSITIONAL}/package/2006/metadata/core-properties`]: "cp",
  [`${TRANSITIONAL}/package/2006/relationships`]: "rel",
  "http://purl.org/dc/elements/1.1/": "dc",
  "http://purl.org/dc/terms/": "dcterms",
  "http://schemas.microsoft.com/office/drawing/2008/diagram": "dsp",
  "http://schemas.microsoft.com/office/drawing/2010/main": "a14",
  "http://schemas.microsoft.com/office/drawing/2014/chartex": "cx",
  "http://schemas.microsoft.com/office/word/2010/wordml": "w14",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas": "wpc",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup": "wpg",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingShape": "wps",
  "http://schemas.microsoft.com/office/word/2012/wordml": "w15",
  "urn:schemas-microsoft-com:office:office": "o",
  "urn:schemas-microsoft-com:vml": "v",
  "http://schemas.microsoft.com/office/drawing/2017/decorative": "adec",
  "http://schemas.microsoft.com/office/powerpoint/2018/8/main": "p188",
};

/** A link from one part to another, or out of the file. */
export interface Relationship {
  readonly id: string;
  /** Last word of its type, such as `image`, `hyperlink` or `styles`. */
  readonly type: string;
  /** Path of a part, or the URL when `external`. */
  readonly target: string;
  readonly external: boolean;
}

/** An Office file open for reading. */
export class OfficePackage {
  readonly zip: Zip;
  /** Path of the part everything starts from. */
  readonly main: string;
  readonly #reading: Reading;
  readonly #source: PartSource;
  readonly #relations = new Map<string, readonly Relationship[]>();
  readonly #byId = new Map<string, ReadonlyMap<string, Relationship>>();

  /**
   * @param bytes - The file
   * @param reading - Limits, losses and attachments of this read
   * @param usual - Where the main part is when nothing points at it
   * @throws {MalformedError} When there is no main part
   * @throws {EncryptedError} When Office locked the file with a password
   */
  constructor(bytes: Uint8Array, reading: Reading, usual: string) {
    if (isOle(bytes) && hasOleStream(bytes, "EncryptedPackage")) {
      const options = { format: reading.format, reason: "unsupported" } as const;
      throw new EncryptedError("the file has a password, save it without one first", options);
    }
    this.#reading = reading;
    this.zip = new Zip(bytes, reading.budget, reading.losses);
    this.#source = { zip: this.zip, prefixes: OFFICE_PREFIXES, losses: reading.losses };
    this.main = this.related("", "officeDocument")[0]?.target ?? usual;
    if (!this.zip.has(this.main)) {
      throw new MalformedError(`${usual} is missing`, { format: reading.format });
    }
  }

  /**
   * Reads a part as a tree.
   * @param part - Its path
   * @returns {XmlElement | undefined} The root, or nothing when it is missing
   */
  xml(part: string): XmlElement | undefined {
    return parsePart(this.#source, part);
  }

  /**
   * Opens a part for walking, for one too big to hold as a tree.
   * @param part - Its path
   * @returns {XmlReader | undefined} A reader at its start, or nothing when it is missing
   */
  reader(part: string): XmlReader | undefined {
    const bytes = this.zip.read(part);
    return bytes && new XmlReader(bytes, OFFICE_PREFIXES);
  }

  /**
   * Lists where a part points.
   * @param part - Its path, empty for the package itself
   * @returns {readonly Relationship[]} Its relationships in file order
   */
  relationships(part: string): readonly Relationship[] {
    const known = this.#relations.get(part);
    if (known) return known;
    const slash = part.lastIndexOf("/") + 1;
    const file = `${part.slice(0, slash)}_rels/${part.slice(slash)}.rels`;
    const root = this.zip.has(file) ? this.xml(file) : undefined;
    const relations = elements(root, "rel:Relationship").map((node) => this.#relation(part, node));
    this.#relations.set(part, relations);
    return relations;
  }

  /**
   * Follows a relationship by its id, as `r:id` and `r:embed` name it.
   * @param part - The part that holds the id
   * @param id - The id, if there was one
   * @returns {Relationship | undefined} Where it leads
   */
  relation(part: string, id: string | undefined): Relationship | undefined {
    if (id === undefined) return undefined;
    const known = this.#byId.get(part);
    if (known) return known.get(id);
    const index = new Map(this.relationships(part).map((one) => [one.id, one] as const));
    this.#byId.set(part, index);
    return index.get(id);
  }

  /**
   * Lists the parts of one type a part points at.
   * @param part - Its path, empty for the package itself
   * @param type - Last word of the relationship type
   * @returns {Relationship[]} Only parts that exist
   */
  related(part: string, type: string): Relationship[] {
    return this.relationships(part).filter(
      (one) => one.type === type && !one.external && this.zip.has(one.target),
    );
  }

  /**
   * Adds a part to the attachments. It unpacks when somebody asks for the bytes.
   * @param part - Its path
   * @param page - Page that shows it
   * @returns {string | undefined} Its name, or nothing when the part is missing
   */
  attach(part: string, page?: number): string | undefined {
    if (!this.zip.has(part)) return undefined;
    const size = this.zip.size(part);
    return this.#reading.attachments.add({
      key: part,
      name: part,
      ...(size !== undefined && { size }),
      ...(page !== undefined && { page }),
      bytes: () => this.zip.extract(part),
    });
  }

  /**
   * Reads the document properties.
   * @returns {Metadata} What the file says about itself
   */
  metadata(): Metadata {
    const core = this.#properties("core-properties", "docProps/core.xml");
    const app = this.#properties("extended-properties", "docProps/app.xml");
    const text = (root: XmlElement | undefined, name: string): string | undefined =>
      textOf(child(root, name)).trim() || undefined;
    const author = text(core, "dc:creator");
    const keywords = splitKeywords(text(core, "cp:keywords") ?? "");
    const generator = [text(app, "ep:Application"), text(app, "ep:AppVersion")].filter(Boolean);
    return definedOnly({
      title: text(core, "dc:title"),
      authors: author === undefined ? undefined : splitAuthors(author),
      subject: text(core, "dc:subject"),
      description: text(core, "dc:description"),
      keywords: keywords.length === 0 ? undefined : keywords,
      language: text(core, "dc:language"),
      created: isoDate(text(core, "dcterms:created")),
      modified: isoDate(text(core, "dcterms:modified")),
      generator: generator.join(" ") || undefined,
    });
  }

  /**
   * Reads a number from the application properties, such as `Pages` or `Slides`.
   * @param name - Its name without a prefix
   * @returns {number | undefined} A positive count
   */
  count(name: string): number | undefined {
    const app = this.#properties("extended-properties", "docProps/app.xml");
    const value = Number(textOf(child(app, `ep:${name}`)));
    return Number.isInteger(value) && value > 0 ? value : undefined;
  }

  #properties(type: string, usual: string): XmlElement | undefined {
    const part = this.related("", type)[0]?.target ?? usual;
    return this.zip.has(part) ? this.xml(part) : undefined;
  }

  #relation(part: string, { attributes }: XmlElement): Relationship {
    const target = attributes["Target"] ?? "";
    const external = attributes["TargetMode"] === "External";
    return {
      id: attributes["Id"] ?? "",
      type: (attributes["Type"] ?? "").split("/").at(-1) ?? "",
      target: external ? target : (findPart(this.zip, part, target) ?? target),
      external,
    };
  }
}
