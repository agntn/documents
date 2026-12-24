/** Finds what a book encrypts. Obfuscated fonts are no lock; everything else is. */
import { parsePart, type PartSource } from "../parts.ts";
import { descendants, type XmlElement } from "../xml.ts";
import { named } from "./package.ts";

/** Ways to scramble a font that any reader undoes. */
const OBFUSCATION = new Set([
  "http://www.idpf.org/2008/embedding",
  "http://ns.adobe.com/pdf/enc#RC",
]);

function uriOf(data: XmlElement): string | undefined {
  const reference = named(named(data, "CipherData")[0], "CipherReference")[0];
  return reference?.attributes["URI"];
}

function decoded(uri: string): string {
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}

/**
 * Lists the files a book encrypts, from `META-INF/encryption.xml`.
 * @param source - The book
 * @returns {Set<string>} Paths inside the archive
 */
export function encryptedParts(source: PartSource): Set<string> {
  const root = parsePart(source, "META-INF/encryption.xml");
  const found = new Set<string>();
  for (const data of descendants(root, "enc:EncryptedData")) {
    const algorithm = named(data, "EncryptionMethod")[0]?.attributes["Algorithm"] ?? "";
    const uri = uriOf(data);
    if (uri !== undefined && !OBFUSCATION.has(algorithm)) {
      found.add(decoded(uri.replace(/^\/+/u, "")));
    }
  }
  return found;
}
