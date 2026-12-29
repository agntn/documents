/**
 * Footnotes a page or a book marks with `epub:type="noteref"` or `role="doc-noteref"`. The body
 * of a note leaves its place for the notes when something being read refers to it.
 */
import type { Block, Note } from "../model.ts";
import type { XmlElement, XmlNode } from "../xml.ts";
import { declarations, isHidden } from "./style.ts";

/** A place in a document: its path inside a book, empty for a page, and an element id. */
export type Anchor = readonly [path: string, id: string];

/** Where documents come from and how a link leads into them. */
export interface NoteSources {
  readonly load: (path: string) => XmlElement | undefined;
  /** Resolves a link from one document, nothing for a link that leaves them. */
  readonly locate: (href: string, from: string) => Anchor | undefined;
}

/** The body of one note. */
export interface Body {
  readonly element: XmlElement;
  readonly path: string;
  readonly kind: Note["kind"];
  /** Where it starts in its document. */
  readonly order: number;
}

/** A reference a reader would see, and the document it is in. */
interface Reference {
  readonly element: XmlElement;
  readonly path: string;
}

/** Elements a note marker may sit on inside the paragraph that is the note. */
const INLINE = new Set("a b em font i small span strong sup".split(" "));
/** Elements that can't be a note: a link to one is a plain link. */
const NEVER = new Set("#root body h1 h2 h3 h4 h5 h6 head html".split(" "));
/** Elements whose content never turns into text with footnote marks. */
const UNWALKED = new Set(
  (
    "applet audio canvas colgroup embed frame iframe math object picture rp rt rtc script " +
    "select style svg textarea title video"
  ).split(" "),
);

function tokensOf(element: XmlElement, name: string): readonly string[] {
  return (element.attributes[name] ?? "").toLowerCase().split(/\s+/u);
}

/**
 * Tells whether a link is a footnote reference.
 * @param element - The element
 * @returns {boolean} True for `a` with the noteref type or role
 */
export function isNoteReference(element: XmlElement): boolean {
  if (element.name !== "a") return false;
  return (
    tokensOf(element, "epub:type").includes("noteref") ||
    tokensOf(element, "role").includes("doc-noteref")
  );
}

function isNoteContainer(element: XmlElement): boolean {
  return (
    tokensOf(element, "epub:type").some((type) => /^(?:foot|end|rear)notes$/u.test(type)) ||
    tokensOf(element, "role").includes("doc-endnotes") ||
    tokensOf(element, "class").includes("footnotes")
  );
}

function isEndnote(element: XmlElement): boolean {
  return tokensOf(element, "epub:type").some((type) => /^(?:end|rear)notes?$/u.test(type));
}

function isUnseen(element: XmlElement): boolean {
  return UNWALKED.has(element.name) || isHidden(element, declarations(element));
}

function noteChildren(element: XmlElement): XmlElement[] {
  return element.children.filter(
    (node): node is XmlElement => typeof node !== "string" && node.name !== "template",
  );
}

function* all(root: XmlElement): Generator<XmlElement, void> {
  const waiting = [root];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    yield next;
    const inside = noteChildren(next);
    for (let at = inside.length - 1; at >= 0; at--) waiting.push(inside[at]!);
  }
}

/** Ids, parents and positions of one document, gathered when first asked for. */
class NoteIndex {
  readonly root: XmlElement;
  #ids: Map<string, XmlElement> | undefined;
  readonly #parents = new Map<XmlElement, XmlElement>();
  /** Place of each element in document order, and of the last element inside it. */
  readonly #order = new Map<XmlElement, number>();
  readonly #last = new Map<XmlElement, number>();
  /** Elements marked as endnotes, with everything inside them. */
  readonly #endnotes = new Set<XmlElement>();
  readonly #holders = new Map<XmlElement, XmlElement>();

  constructor(root: XmlElement) {
    this.root = root;
  }

  find(id: string): XmlElement | undefined {
    return this.#gathered().get(id);
  }

  parent(element: XmlElement): XmlElement | undefined {
    this.#gathered();
    return this.#parents.get(element);
  }

  order(element: XmlElement): number {
    this.#gathered();
    return this.#order.get(element) ?? 0;
  }

  contains(outer: XmlElement, inner: XmlElement): boolean {
    const at = this.order(inner);
    return this.order(outer) <= at && at <= (this.#last.get(outer) ?? 0);
  }

  isEndnote(element: XmlElement): boolean {
    this.#gathered();
    return this.#endnotes.has(element);
  }

  #gathered(): Map<string, XmlElement> {
    if (this.#ids) return this.#ids;
    this.#ids = new Map();
    for (const element of all(this.root)) this.#gather(element);
    for (const element of [...this.#order.keys()].toReversed()) {
      const child = noteChildren(element).at(-1);
      this.#last.set(element, child ? this.#last.get(child)! : this.#order.get(element)!);
    }
    return this.#ids;
  }

  #gather(element: XmlElement): void {
    const ids = this.#ids!;
    const { attributes, name } = element;
    const id = attributes["id"] ?? (name === "a" ? attributes["name"] : undefined);
    if (id !== undefined && !ids.has(id)) ids.set(id, element);
    this.#order.set(element, this.#order.size);
    const parent = this.#parents.get(element);
    if (isEndnote(element) || (parent && this.#endnotes.has(parent))) this.#endnotes.add(element);
    for (const child of noteChildren(element)) this.#parents.set(child, element);
  }

  holder(element: XmlElement): XmlElement {
    const known = this.#holders.get(element);
    if (known) return known;
    const climbed: XmlElement[] = [];
    let at = element;
    while (INLINE.has(at.name) && !this.#holders.has(at)) {
      const parent = this.parent(at);
      if (!parent || NEVER.has(parent.name)) break;
      climbed.push(at);
      at = parent;
    }
    const found = this.#holders.get(at) ?? (INLINE.has(at.name) ? element : at);
    for (const passed of climbed) this.#holders.set(passed, found);
    this.#holders.set(element, found);
    return found;
  }

  *chain(element: XmlElement): Generator<XmlElement, void> {
    for (let at: XmlElement | undefined = element; at; at = this.parent(at)) yield at;
  }
}

/** What stands between an element and the note body around it, or the root. */
interface Around {
  readonly body: Body | undefined;
  readonly unseen: boolean;
}

/** Which notes refer to which, once every document is scanned. */
interface Graph {
  /** Bodies referred to from the text of each document, in order. */
  readonly outside: ReadonlyMap<string, readonly Body[]>;
  /** Bodies referred to from each body. */
  readonly inside: ReadonlyMap<Body, readonly Body[]>;
  /** Bodies of each document, in order. */
  readonly located: ReadonlyMap<string, readonly Body[]>;
}

function reach({ outside, inside, located }: Graph, paths: readonly string[]): Set<Body> {
  const moved = new Set<Body>();
  const kept = new Set<Body>();
  const queue: Body[] = [];
  let done = 0;
  const take = (bodies: readonly Body[]): void => {
    for (const body of bodies) {
      if (!moved.has(body) && !kept.has(body)) queue.push(body);
      if (!kept.has(body)) moved.add(body);
    }
  };
  const follow = (): void => {
    while (done < queue.length) take(inside.get(queue[done++]!) ?? []);
  };
  for (const path of paths) take(outside.get(path) ?? []);
  follow();
  for (const path of paths) {
    for (const body of located.get(path) ?? []) {
      if (moved.has(body)) continue;
      kept.add(body);
      take(inside.get(body) ?? []);
      follow();
    }
  }
  return moved;
}

function grouped<K>(pairs: readonly (readonly [K, Body])[]): Map<K, Body[]> {
  const groups = Map.groupBy(pairs, ([key]) => key);
  return new Map([...groups].map(([key, found]) => [key, found.map(([, body]) => body)]));
}

/** Tells whether an element shows anything besides note bodies and rules. */
class Emptiness {
  readonly #bodies: ReadonlySet<XmlElement>;
  readonly #known = new Map<XmlElement, boolean>();

  constructor(bodies: ReadonlySet<XmlElement>) {
    this.#bodies = bodies;
  }

  of(element: XmlElement): boolean {
    let empty = this.#known.get(element);
    if (empty === undefined) {
      empty = element.children.every((node) => this.#isNothing(node));
      this.#known.set(element, empty);
    }
    return empty;
  }

  #isNothing(node: XmlNode): boolean {
    if (typeof node === "string") return node.trim() === "";
    if (this.#bodies.has(node) || node.name === "hr" || node.name === "template") return true;
    return node.name !== "img" && this.of(node);
  }
}

/** Collects the footnotes of one document or one book. */
export class Footnotes {
  readonly #sources: NoteSources;
  readonly #indexes = new Map<string, NoteIndex | undefined>();
  /** Reference element to the body it points at. */
  readonly #targets = new Map<XmlElement, Body>();
  readonly #references: Reference[] = [];
  readonly #bodies = new Map<XmlElement, Body>();
  /** Ids of the references to each body and of their parents, which a backlink points at. */
  readonly #callers = new Map<Body, Set<string>>();
  readonly #ids = new Map<Body, string>();
  /** What stands around the elements walked over so far. */
  readonly #surroundings = new Map<XmlElement, Around>();
  #graph: Graph | undefined;

  constructor(sources: NoteSources) {
    this.#sources = sources;
  }

  /**
   * Finds the footnote references of one document and the bodies they point at. Every document
   * is scanned before the first `select`.
   * @param path - The document
   */
  scan(path: string): void {
    const index = this.#index(path);
    if (!index) return;
    for (const element of all(index.root)) {
      if (isNoteReference(element)) this.#resolve(element, path, index);
    }
  }

  /**
   * Picks the notes that reading some documents gives. Note ids don't depend on the choice.
   * @param paths - The documents being read, in order
   * @returns {NoteSelection} What moves into the notes
   */
  select(paths: readonly string[]): NoteSelection {
    const graph = this.#built();
    const moved = reach(graph, paths);
    const gone = new Set([...moved].map((body) => body.element));
    const emptiness = new Emptiness(gone);
    const checked = new Set<XmlElement>();
    for (const { element, path } of moved) {
      for (const holder of this.#index(path)!.chain(element)) {
        if (checked.has(holder)) break;
        checked.add(holder);
        if (isNoteContainer(holder) && emptiness.of(holder)) gone.add(holder);
      }
    }
    return new NoteSelection(this, { moved, gone });
  }

  /**
   * Gives the body a reference points at.
   * @param reference - A link
   * @returns {object | undefined} The body with its note id, nothing for an ordinary link
   */
  target(reference: XmlElement): { readonly body: Body; readonly id: string } | undefined {
    const body = this.#targets.get(reference);
    return body && { body, id: this.#ids.get(body)! };
  }

  /**
   * Tells whether a link inside a note only leads back to where the note was referred to.
   * @param element - An element of the note
   * @param body - The note
   * @returns {boolean} True for backlinks
   */
  isBacklink(element: XmlElement, body: Body): boolean {
    if (element.name !== "a") return false;
    if (tokensOf(element, "role").includes("doc-backlink")) return true;
    if (tokensOf(element, "class").some((name) => /^footnote-?back(?:ref)?$/u.test(name)))
      return true;
    const href = element.attributes["href"];
    const target = href === undefined ? undefined : this.#sources.locate(href, body.path);
    return (
      target !== undefined && (this.#callers.get(body)?.has(`${target[0]}#${target[1]}`) ?? false)
    );
  }

  #addCaller(body: Body, path: string, id: string | undefined): void {
    if (id === undefined) return;
    let callers = this.#callers.get(body);
    if (!callers) {
      callers = new Set();
      this.#callers.set(body, callers);
    }
    callers.add(`${path}#${id}`);
  }

  #built(): Graph {
    if (this.#graph) return this.#graph;
    const fromText: [string, Body][] = [];
    const fromBody: [Body, Body][] = [];
    for (const { element, path } of this.#references) {
      const index = this.#index(path)!;
      const { body, unseen } = this.#around(element, index);
      if (unseen) continue;
      const target = this.#targets.get(element)!;
      this.#addCaller(target, path, element.attributes["id"]);
      this.#addCaller(target, path, index.parent(element)?.attributes["id"]);
      if (body) fromBody.push([body, target]);
      else fromText.push([path, target]);
    }
    const located = grouped([...this.#bodies.values()].map((body) => [body.path, body] as const));
    for (const bodies of located.values()) bodies.sort((a, b) => a.order - b.order);
    this.#graph = { outside: grouped(fromText), inside: grouped(fromBody), located };
    const met = reach(this.#graph, [...new Set(this.#references.map(({ path }) => path))]);
    for (const body of [...met, ...this.#bodies.values()]) {
      if (!this.#ids.has(body)) this.#ids.set(body, `${body.kind}-${this.#ids.size + 1}`);
    }
    return this.#graph;
  }

  #around(start: XmlElement, index: NoteIndex): Around {
    const known = this.#surroundings;
    const passed: XmlElement[] = [];
    let found: Around = { body: undefined, unseen: false };
    for (const element of index.chain(start)) {
      const body = element === start ? undefined : this.#bodies.get(element);
      const remembered = body ? { body, unseen: false } : known.get(element);
      if (remembered) {
        found = remembered;
        break;
      }
      passed.push(element);
    }
    for (let at = passed.length - 1; at >= 0; at--) {
      const element = passed[at]!;
      found = { body: found.body, unseen: found.unseen || isUnseen(element) };
      if (!this.#bodies.has(element)) known.set(element, found);
    }
    return found;
  }

  #index(path: string): NoteIndex | undefined {
    if (this.#indexes.has(path)) return this.#indexes.get(path);
    const root = this.#sources.load(path);
    const index = root && new NoteIndex(root);
    this.#indexes.set(path, index);
    return index;
  }

  #targetOf(
    reference: XmlElement,
    from: string,
  ): { element: XmlElement; path: string } | undefined {
    const href = reference.attributes["href"];
    const anchor = href === undefined ? undefined : this.#sources.locate(href, from);
    if (!anchor) return undefined;
    const [path, id] = anchor;
    const target = this.#index(path);
    const found = target?.find(id);
    if (!target || !found) return undefined;
    const element = target.holder(found);
    if (NEVER.has(element.name) || element.children.length === 0) return undefined;
    return { element, path };
  }

  #resolve(reference: XmlElement, from: string, index: NoteIndex): void {
    const target = this.#targetOf(reference, from);
    if (!target) return;
    if (target.path === from && index.contains(target.element, reference)) return;
    const body = this.#bodyOf(target.element, target.path);
    this.#targets.set(reference, body);
    this.#references.push({ element: reference, path: from });
  }

  #bodyOf(element: XmlElement, path: string): Body {
    let body = this.#bodies.get(element);
    if (!body) {
      const index = this.#index(path)!;
      const kind = index.isEndnote(element) ? "endnote" : "footnote";
      body = { element, path, kind, order: index.order(element) };
      this.#bodies.set(element, body);
    }
    return body;
  }
}

/** The notes of one reading: what leaves its place, and the marks that lead there. */
export class NoteSelection {
  readonly #footnotes: Footnotes;
  readonly #moved: ReadonlySet<Body>;
  /** Note bodies and lists of notes left without anything else. */
  readonly #gone: ReadonlySet<XmlElement>;
  /** Bodies in the order they were first referred to, with their id and the page that did. */
  readonly #queue: (readonly [Body, string, number])[] = [];
  readonly #queued = new Set<Body>();

  constructor(
    footnotes: Footnotes,
    { moved, gone }: { readonly moved: ReadonlySet<Body>; readonly gone: ReadonlySet<XmlElement> },
  ) {
    this.#footnotes = footnotes;
    this.#moved = moved;
    this.#gone = gone;
  }

  /**
   * Gives the note a reference points at.
   * @param element - A link
   * @param page - The page it is on
   * @returns {string | undefined} The note id, nothing for an ordinary link
   */
  reference(element: XmlElement, page: number): string | undefined {
    const target = this.#footnotes.target(element);
    if (!target || !this.#moved.has(target.body)) return undefined;
    if (!this.#queued.has(target.body)) {
      this.#queued.add(target.body);
      this.#queue.push([target.body, target.id, page]);
    }
    return target.id;
  }

  /**
   * Tells whether an element is shown in a note instead of where it stands.
   * @param element - Any element
   * @returns {boolean} True for moved note bodies
   */
  moved(element: XmlElement): boolean {
    return this.#gone.has(element);
  }

  /**
   * Converts the bodies of every note referred to, notes referred to from notes included.
   * @param convert - Turns the content of one body into blocks
   * @returns {Note[]} In the order of their first reference
   */
  notes(convert: (body: NoteBody) => Block[]): Note[] {
    const notes: Note[] = [];
    for (let at = 0; at < this.#queue.length; at++) {
      const [body, id, page] = this.#queue[at]!;
      const blocks = convert({
        nodes: body.element.children,
        path: body.path,
        page,
        backlink: (element) => this.#footnotes.isBacklink(element, body),
      });
      notes.push({ id, kind: body.kind, blocks });
    }
    return notes;
  }
}

/** What converting one note body takes. */
export interface NoteBody {
  readonly nodes: readonly XmlNode[];
  readonly path: string;
  readonly page: number;
  readonly backlink: (element: XmlElement) => boolean;
}
