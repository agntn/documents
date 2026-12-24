/** Reads the comments of a sheet, threaded ones over their legacy copies. */
import { InlineBuilder } from "../../inline.ts";
import { isoDate } from "../../metadata.ts";
import type { Inline, Note } from "../../model.ts";
import { cellAddress } from "../../sheet.ts";
import { child, elements, textOf, type XmlElement } from "../../xml.ts";
import type { OfficePackage, Relationship } from "../package.ts";
import type { Placement } from "./layout.ts";
import type { Relations } from "./relations.ts";
import { addLines, richText, shown, unescaped } from "./strings.ts";

/** A comment before it gets its id, with the address of its cell. */
interface Draft {
  readonly ref: string;
  readonly author?: string;
  readonly date?: string;
  readonly content: readonly Inline[];
}

function legacy(pkg: OfficePackage, relation: Relationship | undefined): Draft[] {
  const root = relation && pkg.xml(relation.target);
  const authors = elements(child(root, "x:authors"), "x:author").map((node) => textOf(node));
  return elements(child(root, "x:commentList"), "x:comment").map((node) => {
    const author = authors[Number(node.attributes["authorId"])]?.trim();
    const content = richText(child(node, "x:text"));
    return { ref: node.attributes["ref"] ?? "", ...(author && { author }), content };
  });
}

function named(parent: XmlElement | undefined, name: string): XmlElement[] {
  return elements(parent).filter((node) => node.name.slice(node.name.indexOf(":") + 1) === name);
}

/**
 * Reads the names of the people who write threaded comments.
 * @param pkg - The workbook
 * @returns {ReadonlyMap<string, string>} Display name by person id
 */
export function persons(pkg: OfficePackage): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const relation of pkg.related(pkg.main, "person")) {
    for (const { attributes } of named(pkg.xml(relation.target), "person")) {
      names.set(attributes["id"] ?? "", attributes["displayName"] ?? "");
    }
  }
  return names;
}

function threadedDraft(node: XmlElement, people: ReadonlyMap<string, string>): Draft {
  const line = new InlineBuilder();
  addLines(line, unescaped(textOf(named(node, "text")[0])));
  const author = people.get(node.attributes["personId"] ?? "");
  const date = isoDate(node.attributes["dT"]);
  const about = { ...(author && { author }), ...(date && { date }) };
  return { ref: node.attributes["ref"] ?? "", ...about, content: shown(line) };
}

function threaded(
  pkg: OfficePackage,
  relation: Relationship | undefined,
  people: ReadonlyMap<string, string>,
): Draft[] {
  const root = relation && pkg.xml(relation.target);
  return named(root, "threadedComment").map((node) => threadedDraft(node, people));
}

/** Where the comments of one sheet come from. */
export interface CommentSource {
  readonly pkg: OfficePackage;
  readonly relations: Relations;
  /** Names of the people who write threads. */
  readonly people: ReadonlyMap<string, string>;
}

/**
 * Reads the comments of one sheet as notes.
 * @param source - The workbook
 * @param part - The sheet
 * @param page - Its number, part of each note's id
 * @returns {{ notes: Note[]; placements: Placement[] }} The notes and the cell each hangs on
 */
export function sheetComments(
  source: CommentSource,
  part: string,
  page: number,
): { notes: Note[]; placements: Placement[] } {
  const { pkg, relations, people } = source;
  const threads = threaded(pkg, relations.of(part, "threadedComment").found, people);
  const answered = new Set(threads.map(({ ref }) => ref));
  const copies = legacy(pkg, relations.of(part, "comments").found);
  const drafts = [...threads, ...copies.filter(({ ref }) => !answered.has(ref))];
  const notes: Note[] = [];
  const placements: Placement[] = [];
  for (const { ref, content, ...about } of drafts) {
    const [column, row] = cellAddress(ref) ?? [];
    if (column === undefined || row === undefined || content.length === 0) continue;
    const id = `comment-${page}-${notes.length + 1}`;
    notes.push({ id, kind: "comment", ...about, blocks: [{ type: "paragraph", content }] });
    placements.push({ row, column, notes: [{ type: "note", note: id }] });
  }
  return { notes, placements };
}
