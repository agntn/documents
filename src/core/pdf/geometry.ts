/** Matrices and boxes. Page space starts at the top left corner, y grows downwards, in points. */

/** An affine transform, in the order PDF writes it. */
export type Matrix = readonly [number, number, number, number, number, number];

export const IDENTITY_MATRIX: Matrix = [1, 0, 0, 1, 0, 0];

/** A rectangle, or a line when it has no width or no height. */
export interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/**
 * Chains two transforms.
 * @param first - Applied first
 * @param second - Applied to its result
 * @returns {Matrix} Both in one
 */
export function multiply(first: Matrix, second: Matrix): Matrix {
  const [a, b, c, d, e, f] = first;
  const [g, h, i, j, k, l] = second;
  return [
    a * g + b * i,
    a * h + b * j,
    c * g + d * i,
    c * h + d * j,
    e * g + f * i + k,
    e * h + f * j + l,
  ];
}

/**
 * Moves a point.
 * @param matrix - The transform
 * @param x - Its first coordinate
 * @param y - Its second coordinate
 * @returns {readonly [number, number]} Where it lands
 */
export function apply(matrix: Matrix, x: number, y: number): readonly [number, number] {
  return [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
}

/**
 * Reads a matrix out of numbers from a file.
 * @param numbers - Six of them
 * @returns {Matrix | undefined} Nothing when there are fewer
 */
export function matrixOf(numbers: readonly number[]): Matrix | undefined {
  const [a, b, c, d, e, f] = numbers;
  return f === undefined ? undefined : [a!, b!, c!, d!, e!, f];
}

/**
 * Finds the upright box around points.
 * @param points - x and y in turns
 * @returns {Box} The smallest box with all of them
 */
export function boxAround(points: readonly number[]): Box {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let at = 0; at + 1 < points.length; at += 2) {
    x0 = Math.min(x0, points[at]!);
    x1 = Math.max(x1, points[at]!);
    y0 = Math.min(y0, points[at + 1]!);
    y1 = Math.max(y1, points[at + 1]!);
  }
  return { x0, y0, x1, y1 };
}

/**
 * Finds the upright box around a transformed rectangle.
 * @param matrix - The transform
 * @param box - The rectangle in its own space
 * @returns {Box} Its box in page space
 */
export function boxOf(matrix: Matrix, box: Box): Box {
  const { x0, y0, x1, y1 } = box;
  return boxAround([
    ...apply(matrix, x0, y0),
    ...apply(matrix, x1, y0),
    ...apply(matrix, x0, y1),
    ...apply(matrix, x1, y1),
  ]);
}

/**
 * Finds the box around two boxes.
 * @param a - One
 * @param b - The other
 * @returns {Box} Both inside
 */
export function union(a: Box, b: Box): Box {
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

/**
 * Tells whether a point lies in a box.
 * @param box - The box
 * @param x - Horizontal position
 * @param y - Vertical position
 * @returns {boolean} True on the edge too
 */
export function contains(box: Box, x: number, y: number): boolean {
  return x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1;
}
