/** Puts the shapes of a slide in the order people read them, for PowerPoint and OpenDocument. */

/** Where a shape sits. Any unit, the same for the whole slide. */
export interface Placed<T> {
  readonly item: T;
  /** Absent for a shape without a position, which stays behind the one before it. */
  readonly box?: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
  /** Whether it is the title, which comes first wherever it sits. */
  readonly title?: boolean;
}

type Box = NonNullable<Placed<unknown>["box"]>;

/** Share of the smaller height two shapes must have in common to stand side by side. */
const SAME_ROW = 0.5;

/** How much taller than a row a shape is when it spans several. */
const SPANNING = 1.5;

/** Most shapes looked past from one end, and most tall shapes that hold others, on one slide. */
const MAX_LOOKED = 64;

function sideBySide(a: Box, b: Box): boolean {
  const common = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return common > SAME_ROW * Math.min(a.height, b.height);
}

function bottomOf(box: Box): number {
  return box.top + box.height;
}

function middleOf({ top, height }: Box): number {
  return top + height / 2;
}

/*
 * A shape joins a row when it stands beside the one in it that ends first, so one tall shape
 * can't pull the rows below into its own.
 */
function rowsOf<T>(byTop: readonly Placed<T>[]): Placed<T>[][] {
  const rows: Placed<T>[][] = [];
  let tightest: Box | undefined;
  for (const shape of byTop) {
    const box = shape.box!;
    if (tightest && sideBySide(tightest, box)) {
      rows.at(-1)!.push(shape);
      if (bottomOf(box) < bottomOf(tightest)) tightest = box;
    } else {
      rows.push([shape]);
      tightest = box;
    }
  }
  return rows;
}

/* The first index whose middle passes the test, in a list sorted by middle. */
function firstWhere<T>(
  byMiddle: readonly Placed<T>[],
  passes: (middle: number) => boolean,
): number {
  let from = 0;
  let to = byMiddle.length;
  while (from < to) {
    const at = (from + to) >>> 1;
    if (passes(middleOf(byMiddle[at]!.box!))) to = at;
    else from = at + 1;
  }
  return from;
}

/* Whether a shape keeps between the left and right edges of another. */
function withinEdges(outer: Box, { left, width }: Box): boolean {
  return left >= outer.left && left + width <= outer.left + outer.width;
}

/* Whether a shape lies on another, which makes it that one's content rather than a row. */
function holds(outer: Box, inner: Box): boolean {
  const middle = middleOf(inner);
  return withinEdges(outer, inner) && middle >= outer.top && middle <= bottomOf(outer);
}

/* The first of the shapes that counts, going one way from an index. */
function counted<T>(
  list: readonly Placed<T>[],
  { from, step }: { readonly from: number; readonly step: 1 | -1 },
  counts: (shape: Placed<T>) => boolean,
): Placed<T> | undefined {
  for (let at = from, looked = 0; looked < MAX_LOOKED; at += step, looked++) {
    const shape = list[at];
    if (!shape || counts(shape)) return shape;
  }
  return undefined;
}

/*
 * The uppermost and lowest of the shapes that count with their middle within a shape's height. One
 * between its own left and right edges never counts.
 */
function within<T>(
  byMiddle: readonly Placed<T>[],
  shape: Placed<T>,
  counts: (other: Placed<T>) => boolean = () => true,
): readonly [Placed<T>, Placed<T>] | undefined {
  const box = shape.box!;
  const beside = (other: Placed<T>): boolean => !withinEdges(box, other.box!) && counts(other);
  const from = firstWhere(byMiddle, (middle) => middle >= box.top);
  const to = firstWhere(byMiddle, (middle) => middle > bottomOf(box)) - 1;
  const upper = counted(byMiddle, { from, step: 1 }, beside);
  const lower = counted(byMiddle, { from: to, step: -1 }, beside);
  if (!upper || !lower || middleOf(upper.box!) > bottomOf(box)) return undefined;
  return middleOf(lower.box!) < box.top ? undefined : [upper, lower];
}

/* Whether a shape reaches over two shapes that stand one above the other. */
function spansRows<T>(
  byMiddle: readonly Placed<T>[],
  shape: Placed<T>,
  counts?: (other: Placed<T>) => boolean,
): boolean {
  const ends = within(byMiddle, shape, counts);
  if (!ends) return false;
  const [upper, lower] = [ends[0].box!, ends[1].box!];
  const tall = shape.box!.height > SPANNING * Math.min(upper.height, lower.height);
  return tall && !sideBySide(upper, lower);
}

/*
 * The shapes that go beside rows. What lies on another tall shape is its content, so cards side by
 * side don't count each other's parts.
 */
function tallShapes<T>(byMiddle: readonly Placed<T>[]): Set<Placed<T>> {
  const candidates = new Set(byMiddle.filter((shape) => spansRows(byMiddle, shape)));
  const holders = [...candidates].slice(0, MAX_LOOKED);
  const row = (shape: Placed<T>, other: Placed<T>): boolean =>
    !candidates.has(other) &&
    !holders.some((holder) => holder !== shape && holds(holder.box!, other.box!));
  return new Set(
    [...candidates].filter((shape) => spansRows(byMiddle, shape, (other) => row(shape, other))),
  );
}

/** Rows of shapes, and the tall ones that go before or after each row. */
class Columns<T> {
  readonly #rows: Placed<T>[][];
  readonly #rowOf: ReadonlyMap<Placed<T>, number>;
  readonly #before: Placed<T>[][];
  readonly #after: Placed<T>[][];
  readonly #byMiddle: readonly Placed<T>[];

  constructor(byMiddle: readonly Placed<T>[]) {
    this.#byMiddle = byMiddle;
    this.#rows = rowsOf(byMiddle.toSorted((a, b) => a.box!.top - b.box!.top));
    this.#rowOf = new Map(this.#rows.flatMap((row, at) => row.map((shape) => [shape, at])));
    this.#before = this.#rows.map(() => []);
    this.#after = this.#rows.map(() => []);
  }

  /* A shape on the right of the rows it spans comes after them, any other before. */
  add(tall: Placed<T>): void {
    const [upper, lower] = within(this.#byMiddle, tall) ?? [this.#rows[0]![0]!];
    const last = lower ?? upper!;
    const center = (shape: Placed<T>): number => shape.box!.left + shape.box!.width / 2;
    if (tall.box!.left > (center(upper!) + center(last)) / 2) {
      this.#after[this.#rowOf.get(last)!]!.push(tall);
    } else this.#before[this.#rowOf.get(upper!)!]!.push(tall);
  }

  order(): Placed<T>[] {
    const byLeft = (row: readonly Placed<T>[]): Placed<T>[] =>
      row.toSorted((a, b) => a.box!.left - b.box!.left);
    return this.#rows.flatMap((row, at) => [
      ...byLeft(this.#before[at]!),
      ...byLeft(row),
      ...byLeft(this.#after[at]!),
    ]);
  }
}

/**
 * Sorts shapes: the title, then row by row from the top, left to right inside a row. A shape that
 * spans several rows goes before or after all of them.
 * @param shapes - In file order
 * @returns {T[]} The items in reading order
 */
export function inReadingOrder<T>(shapes: readonly Placed<T>[]): T[] {
  const placed = shapes.filter((shape) => shape.box !== undefined && shape.title !== true);
  const byMiddle = placed.toSorted((a, b) => middleOf(a.box!) - middleOf(b.box!));
  const tall = tallShapes(byMiddle);
  const columns = new Columns(byMiddle.filter((shape) => !tall.has(shape)));
  for (const shape of tall) columns.add(shape);
  const loose = shapes.filter((shape) => shape.box === undefined && shape.title !== true);
  const titles = shapes.filter((shape) => shape.title === true);
  return [...titles, ...columns.order(), ...loose].map((shape) => shape.item);
}
