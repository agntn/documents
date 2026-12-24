/** Comments on a slide, in the old `p:cmLst` or the threaded form of Microsoft 365. */
import { isoDate } from "../../metadata.ts";
import type { Block, Note } from "../../model.ts";
import { child, elements, textOf, type XmlElement } from "../../xml.ts";
import type { OfficePackage } from "../package.ts";
import type { SlideContext } from "./context.ts";
import { decoded, proseBlocks } from "./text.ts";

/* The threaded form lives in namespaces of its own, so it is matched by local name. */
function local(node: XmlElement): string {
  return node.name.slice(node.name.indexOf(":") + 1);
}

/**
 * Reads who wrote the comments of the presentation.
 * @param office - The package
 * @returns {ReadonlyMap<string, string>} Names by author id
 */
export function authorsOf(office: OfficePackage): ReadonlyMap<string, string> {
  const parts = [
    ...office.related(office.main, "commentAuthors"),
    ...office.related(office.main, "authors"),
  ];
  return new Map(
    parts
      .flatMap((relation) => elements(office.xml(relation.target)))
      .map((author) => [author.attributes["id"] ?? "", author.attributes["name"] ?? ""]),
  );
}

function bodyOf(comment: XmlElement, context: SlideContext): Block[] {
  const threaded = elements(comment).find((node) => local(node) === "txBody");
  if (threaded) return proseBlocks(threaded, {}, context);
  const written = textOf(child(comment, "p:text"));
  const readable = decoded(written);
  if (readable !== written) context.reading.losses.add("unmapped-text", { page: context.page });
  return readable
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((text) => ({ type: "paragraph", content: [{ type: "text", text }] }));
}

/* A comment followed by its replies. */
function threadOf(comment: XmlElement): XmlElement[] {
  const replies = elements(comment)
    .filter((node) => local(node) === "replyLst")
    .flatMap((list) => elements(list));
  return [comment, ...replies];
}

/**
 * Reads the comments of a slide, replies after the comment they answer.
 * @param context - Of the slide
 * @returns {Note[]} Ids are `comment-<slide>-<count>`
 */
export function commentsOf(context: SlideContext): Note[] {
  const relations = context.office.related(context.part, "comments");
  const owned = relations.filter((relation) => context.claim(relation.target));
  const found = owned.flatMap((relation) => {
    const own = { ...context, part: relation.target };
    return elements(context.office.xml(relation.target))
      .filter((node) => local(node) === "cm")
      .flatMap(threadOf)
      .map((comment) => ({ comment, blocks: bodyOf(comment, own) }))
      .filter(({ blocks }) => blocks.length > 0);
  });
  return found.map(({ comment, blocks }, at) => {
    const { authorId = "", dt, created } = comment.attributes;
    const author = context.authors.get(authorId);
    const date = isoDate(dt ?? created);
    return {
      id: `comment-${context.page}-${at + 1}`,
      kind: "comment",
      ...(author && { author }),
      ...(date && { date }),
      blocks,
    };
  });
}
