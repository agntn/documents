/** What every package of XML parts needs: paths that stay inside it, and parts as trees. */
import type { LossLog } from "./losses.ts";
import { type XmlElement, type XmlPrefixes, XmlReader } from "./xml.ts";
import type { Zip } from "./zip.ts";

/**
 * Resolves a reference one part makes to another.
 * @param from - Path of the part that holds the reference
 * @param target - The reference, relative or from the root, a fragment allowed
 * @returns {string} Path inside the archive, never above its root
 */
export function resolvePart(from: string, target: string): string {
  const path = target.replace(/[?#].*$/su, "");
  const folder = path.startsWith("/") ? [] : from.split("/").slice(0, -1);
  const steps: string[] = [];
  for (const step of [...folder, ...path.split("/")]) {
    if (step === "..") steps.pop();
    else if (step !== "" && step !== ".") steps.push(step);
  }
  return steps.join("/");
}

/**
 * Finds a referenced part, whose name may be percent-encoded in the reference.
 * @param zip - The archive
 * @param from - Path of the part that holds the reference
 * @param target - The reference
 * @returns {string | undefined} Its path, or nothing when the archive has no such part
 */
export function findPart(zip: Zip, from: string, target: string): string | undefined {
  const path = resolvePart(from, target);
  if (zip.has(path)) return path;
  try {
    const decoded = decodeURIComponent(path);
    return zip.has(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/** Where to read a part from and how. */
export interface PartSource {
  readonly zip: Zip;
  readonly prefixes: XmlPrefixes;
  readonly losses: LossLog;
}

/**
 * Reads a part as a tree. Broken markup gives what comes before the break and goes to the losses.
 * @param source - The archive, its namespaces and the loss log
 * @param name - Path inside the archive
 * @returns {XmlElement | undefined} The root, or nothing when the part is missing or empty
 */
export function parsePart(source: PartSource, name: string): XmlElement | undefined {
  const bytes = source.zip.read(name);
  if (!bytes) return undefined;
  const reader = new XmlReader(bytes, source.prefixes);
  let root: XmlElement | undefined;
  while (!root && reader.next()) {
    if (reader.kind === "open") root = reader.element(source.zip.budget);
  }
  if (reader.damaged || !root) source.losses.add("damaged", { detail: name });
  return root;
}
