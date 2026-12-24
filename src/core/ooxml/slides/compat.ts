/** Reads past `mc:AlternateContent`, the way Office files offer newer content with a fallback. */
import { child, elements, type XmlElement } from "../../xml.ts";

/** Namespaces a choice may require. Anything else, such as VML, takes the fallback. */
const READABLE: Readonly<Record<string, true>> = {
  a14: true,
  a15: true,
  a16: true,
  p14: true,
  p15: true,
  p16: true,
  aink: true,
  psez: true,
  cx: true,
  cx1: true,
  cx2: true,
  cx3: true,
  cx4: true,
  cx5: true,
  cx6: true,
  cx7: true,
  cx8: true,
};

/**
 * Reads a boolean attribute.
 * @param value - Its text, if it is there
 * @returns {boolean} True for `1` and `true`
 */
export function isOn(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

function branchOf(node: XmlElement): XmlElement | undefined {
  const choice = elements(node, "mc:Choice").find((one) =>
    (one.attributes["Requires"] ?? "")
      .trim()
      .split(/\s+/u)
      .every((prefix) => Object.hasOwn(READABLE, prefix)),
  );
  return choice ?? child(node, "mc:Fallback");
}

/**
 * Lists the elements inside another, each `mc:AlternateContent` replaced by one branch of it.
 * @param parent - The outer element
 * @returns {XmlElement[]} In document order
 */
export function contentOf(parent: XmlElement | undefined): XmlElement[] {
  const content: XmlElement[] = [];
  const waiting = elements(parent).toReversed();
  for (let node = waiting.pop(); node; node = waiting.pop()) {
    if (node.name !== "mc:AlternateContent") content.push(node);
    else for (const inner of elements(branchOf(node)).toReversed()) waiting.push(inner);
  }
  return content;
}
