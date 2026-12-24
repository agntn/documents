/** Optional content: tells which layers show when the file is opened. */
import type { PdfFile } from "./file.ts";
import { type PdfDict, PdfRef, type PdfValue } from "./objects.ts";

/** The file and the layers it switches off, by object number. */
export interface Layers {
  readonly file: PdfFile;
  readonly hiddenLayers: ReadonlySet<number>;
}

/**
 * Layers one membership may name and parts one expression may have, far past what writers use.
 * Every marked passage asks again, so this is also what one passage can cost.
 */
const MAX_PARTS = 128;

/**
 * Tells whether content of a layer stays away: what `/OC` names, on a form, a picture, an
 * annotation or a marked passage.
 * @param layers - The file and its switched off layers
 * @param layer - A layer, or a membership dictionary with `VE` or `OCGs` and a `P` policy
 * @returns {boolean} Whether nobody sees it
 */
export function isLayerOff(layers: Layers, layer: PdfValue | undefined): boolean {
  if (layer instanceof PdfRef && layers.hiddenLayers.has(layer.number)) return true;
  const dict = layers.file.dict(layer);
  if (!dict) return false;
  const expression = layers.file.list(dict.get("VE"));
  return expression.length > 0 ? !holds(layers, expression) : !membersShow(layers, dict);
}

/**
 * Applies the policy of a membership dictionary to its layers. A plain layer names none.
 * @param layers - The file and its switched off layers
 * @param dict - The membership dictionary
 * @returns {boolean} Whether the content shows
 */
function membersShow(layers: Layers, dict: PdfDict): boolean {
  const { file, hiddenLayers } = layers;
  const members = dict.get("OCGs");
  const list = Array.isArray(file.resolve(members)) ? file.list(members) : [members];
  const on = list
    .slice(0, MAX_PARTS)
    .flatMap((one) => (one instanceof PdfRef ? [!hiddenLayers.has(one.number)] : []));
  if (on.length === 0) return true;
  const policy = file.name(dict.get("P"));
  if (policy === "AllOn") return on.every(Boolean);
  if (policy === "AllOff") return !on.some(Boolean);
  return policy === "AnyOff" ? !on.every(Boolean) : on.some(Boolean);
}

/**
 * Evaluates a visibility expression such as `[/And a [/Not b]]`. What is too large to look at
 * shows.
 * @param layers - The file and its switched off layers
 * @param expression - Operator and operands
 * @returns {boolean} Whether the content shows
 */
function holds(layers: Layers, expression: readonly PdfValue[]): boolean {
  const { file, hiddenLayers } = layers;
  let room = MAX_PARTS;
  const part = (value: PdfValue): boolean => {
    if (room-- <= 0) return true;
    const list = file.resolve(value);
    if (Array.isArray(list)) return whole(list as readonly PdfValue[]);
    return !(value instanceof PdfRef && hiddenLayers.has(value.number));
  };
  const whole = (list: readonly PdfValue[]): boolean => {
    const operator = file.name(list[0]);
    const operands = list.slice(1, MAX_PARTS);
    if (operands.length === 0) return true;
    if (operator === "Not") return !part(operands[0]!);
    return operator === "Or" ? operands.some(part) : operands.every(part);
  };
  return whole(expression);
}
