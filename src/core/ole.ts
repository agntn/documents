/** Looks into OLE files: Office wrote them until 2007, and still wraps a file with a password in one. */

const SIGNATURE: readonly number[] = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function hasAt(bytes: Uint8Array, part: readonly number[], at: number): boolean {
  return part.every((byte, index) => bytes[at + index] === byte);
}

/**
 * Tells whether a file is an OLE container.
 * @param bytes - The file
 * @returns {boolean} Whether it starts with the signature
 */
export function isOle(bytes: Uint8Array): boolean {
  return hasAt(bytes, SIGNATURE, 0);
}

/**
 * Looks for a stream by its name, which the directory holds in UTF-16.
 * @param bytes - An OLE file
 * @param name - The name, plain ASCII
 * @returns {boolean} Whether it is anywhere in the file
 */
export function hasOleStream(bytes: Uint8Array, name: string): boolean {
  const wide = Array.from(name).flatMap((letter) => [letter.codePointAt(0)!, 0]);
  let at = bytes.indexOf(wide[0]!);
  while (at !== -1) {
    if (hasAt(bytes, wide, at)) return true;
    at = bytes.indexOf(wide[0]!, at + 1);
  }
  return false;
}
