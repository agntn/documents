/** Finds tables by the lines drawn around their cells. */
import { type Box, union } from "./geometry.ts";

/** A cell between the lines. */
export interface GridCell {
  readonly box: Box;
  readonly row: number;
  readonly column: number;
  readonly rowSpan: number;
  readonly colSpan: number;
}

/** A ruled table without its text. */
export interface Grid {
  readonly box: Box;
  readonly rows: number;
  readonly columns: number;
  /** Row by row. A merged cell stands where it starts. */
  readonly cells: readonly GridCell[];
}

/** Lines this close, in points, are one, and lines this far apart still touch. */
const SAME = 2;
const TOUCH = 3;
/** Pairs of lines compared. A map or a plot has more, and is no table. */
const MAX_PAIRS = 2_000_000;
const MAX_COLUMNS = 64;
const MAX_ROWS = 512;

/** A line without its thickness: where it is across, and from where to where it runs. */
interface Stroke {
  readonly at: number;
  readonly from: number;
  readonly to: number;
}

/**
 * Joins lines drawn in pieces, one per cell or one per dash.
 * @param strokes - Lines of one direction
 * @returns {Stroke[]} Whole lines
 */
export function joined(strokes: readonly Stroke[]): Stroke[] {
  const out: Stroke[] = [];
  let level: Stroke[] = [];
  const close = (): void => {
    let last: Stroke | undefined;
    for (const stroke of level.sort((a, b) => a.from - b.from)) {
      if (last && stroke.from <= last.to + TOUCH) {
        last = { ...last, to: Math.max(last.to, stroke.to) };
        out[out.length - 1] = last;
      } else {
        last = stroke;
        out.push(stroke);
      }
    }
    level = [];
  };
  for (const stroke of strokes.toSorted((a, b) => a.at - b.at)) {
    if (level.length > 0 && stroke.at - level[0]!.at > SAME) close();
    level.push(stroke);
  }
  close();
  return out;
}

/**
 * Splits lines by direction and joins their pieces.
 * @param rules - Lines on the page
 * @returns {{ flat: Stroke[]; upright: Stroke[] }} Whole lines
 */
export function strokesOf(rules: readonly Box[]): { flat: Stroke[]; upright: Stroke[] } {
  const isFlat = (rule: Box): boolean => rule.x1 - rule.x0 >= rule.y1 - rule.y0;
  return {
    flat: joined(
      rules.filter((rule) => isFlat(rule)).map((one) => ({ at: one.y0, from: one.x0, to: one.x1 })),
    ),
    upright: joined(
      rules
        .filter((rule) => !isFlat(rule))
        .map((one) => ({ at: one.x0, from: one.y0, to: one.y1 })),
    ),
  };
}

/**
 * Finds ruled tables: lines that cross each other and leave at least two rows and two columns.
 * @param rules - Lines on the page
 * @returns {Grid[]} From top to bottom
 */
export function gridsOf(rules: readonly Box[]): Grid[] {
  const { flat, upright } = strokesOf(rules);
  if (flat.length * upright.length > MAX_PAIRS) return [];
  return groupsOf(flat, upright)
    .flatMap((group) => gridOf(group.flat, group.upright) ?? [])
    .sort((a, b) => a.box.y0 - b.box.y0);
}

interface Group {
  readonly flat: Stroke[];
  readonly upright: Stroke[];
}

/**
 * Groups lines that touch, directly or over others.
 * @param flat - Horizontal lines
 * @param upright - Vertical lines
 * @returns {Group[]} One for each drawing of crossing lines
 */
function groupsOf(flat: readonly Stroke[], upright: readonly Stroke[]): Group[] {
  const parent = Array.from({ length: flat.length + upright.length }, (_, at) => at);
  const root = (at: number): number => {
    let top = at;
    while (parent[top] !== top) top = parent[top]!;
    parent[at] = top;
    return top;
  };
  for (const [index, line] of flat.entries()) {
    for (const [other, post] of upright.entries()) {
      if (crosses(line, post)) parent[root(index)] = root(flat.length + other);
    }
  }
  const groups = new Map<number, Group>();
  const groupAt = (at: number): Group => {
    const group = groups.get(root(at)) ?? { flat: [], upright: [] };
    groups.set(root(at), group);
    return group;
  };
  for (const [index, line] of flat.entries()) groupAt(index).flat.push(line);
  for (const [index, post] of upright.entries()) groupAt(flat.length + index).upright.push(post);
  return [...groups.values()];
}

function crosses(line: Stroke, post: Stroke): boolean {
  return (
    post.at >= line.from - TOUCH &&
    post.at <= line.to + TOUCH &&
    line.at >= post.from - TOUCH &&
    line.at <= post.to + TOUCH
  );
}

function gridOf(flat: readonly Stroke[], upright: readonly Stroke[]): Grid | undefined {
  if (flat.length < 2 || upright.length === 0) return undefined;
  const xs = edges(upright, flat);
  const ys = edges(flat, upright);
  const [columns, rows] = [xs.length - 1, ys.length - 1];
  if (columns < 2 || rows < 2 || columns > MAX_COLUMNS || rows > MAX_ROWS) return undefined;
  const cells = merged({ xs, ys, flat, upright });
  return {
    box: { x0: xs[0]!, y0: ys[0]!, x1: xs[columns]!, y1: ys[rows]! },
    rows,
    columns,
    cells,
  };
}

/**
 * Lists the positions of lines, and the ends of the lines that cross them when a side is open.
 * @param strokes - Lines of one direction
 * @param others - Lines of the other
 * @returns {number[]} Ascending, each once
 */
function edges(strokes: readonly Stroke[], others: readonly Stroke[]): number[] {
  const all = strokes.map((stroke) => stroke.at).sort((a, b) => a - b);
  const first = Math.min(...others.map((other) => other.from));
  const last = Math.max(...others.map((other) => other.to));
  if (first < all[0]! - 2 * TOUCH) all.unshift(first);
  if (last > all.at(-1)! + 2 * TOUCH) all.push(last);
  return all.filter((at, index) => index === 0 || at - all[index - 1]! > TOUCH);
}

interface Mesh {
  readonly xs: readonly number[];
  readonly ys: readonly number[];
  readonly flat: readonly Stroke[];
  readonly upright: readonly Stroke[];
}

/**
 * Tells whether a line covers most of a stretch.
 * @param strokes - Lines of one direction
 * @param at - Where the line has to be
 * @param stretch - From where to where
 * @returns {boolean} True for six tenths of it
 */
function covers(
  strokes: readonly Stroke[],
  at: number,
  stretch: readonly [number, number],
): boolean {
  const [from, to] = stretch;
  let covered = 0;
  for (const stroke of strokes) {
    if (Math.abs(stroke.at - at) > TOUCH) continue;
    covered += Math.max(0, Math.min(stroke.to, to) - Math.max(stroke.from, from));
  }
  return covered >= 0.6 * (to - from);
}

/**
 * Joins the cells that no line keeps apart.
 * @param mesh - Lines and their positions
 * @returns {GridCell[]} Row by row
 */
function merged(mesh: Mesh): GridCell[] {
  const { xs, ys, flat, upright } = mesh;
  const [columns, rows] = [xs.length - 1, ys.length - 1];
  const taken = new Uint8Array(rows * columns);
  const cells: GridCell[] = [];
  const openRight = (row: number, column: number): boolean =>
    column < columns && !covers(upright, xs[column]!, [ys[row]!, ys[row + 1]!]);
  const openBelow = (row: number, column: number): boolean =>
    row < rows && !covers(flat, ys[row]!, [xs[column]!, xs[column + 1]!]);
  for (let place = 0; place < taken.length; place++) {
    if (taken[place] === 1) continue;
    const [row, column] = [Math.floor(place / columns), place % columns];
    let right = column + 1;
    while (openRight(row, right) && taken[row * columns + right] === 0) right++;
    const span = Array.from({ length: right - column }, (_, step) => column + step);
    let below = row + 1;
    while (span.every((one) => openBelow(below, one) && taken[below * columns + one] === 0))
      below++;
    for (let at = row; at < below; at++) taken.fill(1, at * columns + column, at * columns + right);
    const box = { x0: xs[column]!, y0: ys[row]!, x1: xs[right]!, y1: ys[below]! };
    cells.push({ box, row, column, rowSpan: below - row, colSpan: right - column });
  }
  return cells;
}

/** Horizontal lines of one width above each other, as a table in a book has them. */
export interface RuledBand {
  readonly box: Box;
  /** Heights of the lines, from the top. */
  readonly lines: readonly number[];
}

/**
 * Finds tables that only have horizontal lines.
 * @param rules - Lines on the page
 * @returns {RuledBand[]} Two or more lines each
 */
export function ruledBands(rules: readonly Box[]): RuledBand[] {
  const { flat, upright } = strokesOf(rules);
  const bands: { box: Box; lines: number[] }[] = [];
  for (const line of flat) {
    if (line.to - line.from < 40 || upright.some((post) => crosses(line, post))) continue;
    const box = { x0: line.from, y0: line.at, x1: line.to, y1: line.at };
    const same = bands.findLast(
      (band) =>
        Math.abs(band.box.x0 - line.from) <= TOUCH && Math.abs(band.box.x1 - line.to) <= TOUCH,
    );
    if (same) {
      same.lines.push(line.at);
      same.box = union(same.box, box);
    } else bands.push({ box, lines: [line.at] });
  }
  return bands.filter((band) => band.lines.length > 1);
}
