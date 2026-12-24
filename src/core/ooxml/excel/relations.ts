/** Looks up relationships by id and type, indexing each part once however often it is read. */
import type { OfficePackage, Relationship } from "../package.ts";

interface Targets {
  /** The first one whose part is in the file. */
  found?: Relationship;
  /** The first one whose part is missing. */
  missing?: Relationship;
}

interface Index {
  readonly byId: ReadonlyMap<string, Relationship>;
  readonly byType: ReadonlyMap<string, Readonly<Targets>>;
}

function indexOf(pkg: OfficePackage, part: string): Index {
  const byId = new Map<string, Relationship>();
  const byType = new Map<string, Targets>();
  for (const relation of pkg.relationships(part)) {
    if (!byId.has(relation.id)) byId.set(relation.id, relation);
    if (relation.external) continue;
    const targets = byType.get(relation.type) ?? {};
    byType.set(relation.type, targets);
    targets[pkg.zip.has(relation.target) ? "found" : "missing"] ??= relation;
  }
  return { byId, byType };
}

/** The relationships of a package. */
export class Relations {
  readonly #pkg: OfficePackage;
  readonly #parts = new Map<string, Index>();

  /** @param pkg - The package */
  constructor(pkg: OfficePackage) {
    this.#pkg = pkg;
  }

  /**
   * Follows a relationship by its id.
   * @param part - The part that holds the id
   * @param id - The id, if there was one
   * @returns {Relationship | undefined} Where it leads
   */
  get(part: string, id: string | undefined): Relationship | undefined {
    return id === undefined ? undefined : this.#index(part).byId.get(id);
  }

  /**
   * Gives the parts of one type a part points at, of which Excel has one each.
   * @param part - The part
   * @param type - Last word of the relationship type
   * @returns {{ readonly found?: Relationship; readonly missing?: Relationship }} The first that
   * is there and the first that is not
   */
  of(part: string, type: string): Readonly<Targets> {
    return this.#index(part).byType.get(type) ?? {};
  }

  #index(part: string): Index {
    let index = this.#parts.get(part);
    if (!index) {
      index = indexOf(this.#pkg, part);
      this.#parts.set(part, index);
    }
    return index;
  }
}
