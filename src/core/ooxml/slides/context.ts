import type { Reading } from "../../format.ts";
import type { OfficePackage, Relationship } from "../package.ts";
import type { Inheritance } from "./placeholders.ts";

/** What every shape of one slide is read with. */
export interface SlideContext {
  readonly office: OfficePackage;
  readonly reading: Reading;
  /** The part whose relationships the `r:id` attributes name. */
  readonly part: string;
  /** Number of the slide. */
  readonly page: number;
  readonly inheritance: Inheritance;
  /** Names of the comment authors by their id. */
  readonly authors: ReadonlyMap<string, string>;
  /** Takes a part only one slide may own, such as its notes. False when another one has it. */
  readonly claim: (part: string) => boolean;
}

const indexes = new WeakMap<readonly Relationship[], ReadonlyMap<string, Relationship>>();

/**
 * Follows a relationship by its id in constant time, however many a part has.
 * @param office - The package
 * @param part - The part that holds the id
 * @param id - The id, if there was one
 * @returns {Relationship | undefined} Where it leads
 */
export function relationOf(
  office: OfficePackage,
  part: string,
  id: string | undefined,
): Relationship | undefined {
  if (!id) return undefined;
  const relations = office.relationships(part);
  let index = indexes.get(relations);
  if (!index) {
    index = new Map(relations.map((one) => [one.id, one]));
    indexes.set(relations, index);
  }
  return index.get(id);
}
