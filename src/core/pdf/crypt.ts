/**
 * The standard security handler. Most encrypted PDFs open with an empty password: the encryption
 * only carries a wish about printing and copying.
 */
import { ecb } from "@agntn/ciphers/aes";
import { md5 } from "@agntn/hashes/md5";
import { sha256, sha384, sha512 } from "@agntn/hashes/sha2";
import { binaryBytes, concatBytes } from "../bytes.ts";
import type { PdfRef } from "./objects.ts";

/** What the `Encrypt` dictionary says, strings as bytes. */
export interface Encryption {
  /** `R`, which picks the way keys are made. */
  readonly revision: number;
  /** Key length in bytes. */
  readonly length: number;
  readonly permissions: number;
  readonly owner: Uint8Array;
  readonly user: Uint8Array;
  readonly ownerKey: Uint8Array;
  readonly userKey: Uint8Array;
  readonly encryptsMetadata: boolean;
  /** First half of the file identifier. */
  readonly id: Uint8Array;
}

/** How one kind of data is encrypted. */
export type Method = "none" | "rc4" | "aes";

const PAD = /* @__PURE__ */ binaryBytes(
  "\u0028\u00BF\u004E\u005E\u004E\u0075\u008A\u0041\u0064\u0000\u004E\u0056\u00FF\u00FA\u0001\u0008\u002E\u002E\u0000\u00B6\u00D0\u0068\u003E\u0080\u002F\u000C\u00A9\u00FE\u0064\u0053\u0069\u007A",
);
/** Mixed into the key of every AES object. */
const SALT = /* @__PURE__ */ binaryBytes("sAlT");

/**
 * Encrypts or decrypts with RC4, which is the same step.
 * @param data - The bytes
 * @param key - 1 to 256 bytes
 * @returns {Uint8Array} As many bytes
 */
function rc4(data: Uint8Array, key: Uint8Array): Uint8Array {
  const table = Uint8Array.from({ length: 256 }, (_, at) => at);
  for (let i = 0, j = 0; i < 256; i++) {
    const kept = table[i]!;
    j = (j + kept + key[i % key.length]!) & 0xff;
    table[i] = table[j]!;
    table[j] = kept;
  }
  const out = new Uint8Array(data.length);
  for (let at = 0, i = 0, j = 0; at < data.length; at++) {
    i = (i + 1) & 0xff;
    const kept = table[i]!;
    j = (j + kept) & 0xff;
    table[i] = table[j]!;
    table[j] = kept;
    out[at] = data[at]! ^ table[(table[i]! + kept) & 0xff]!;
  }
  return out;
}

/**
 * Decrypts AES in CBC mode.
 * @param data - Whole blocks
 * @param key - 16 or 32 bytes
 * @param iv - The block in front of the first one
 * @returns {Uint8Array} The blocks, padding still on
 */
function cbcDecrypt(data: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array {
  const out = ecb(data, key, "decrypt");
  for (let at = 0; at < out.length; at++) out[at]! ^= at < 16 ? iv[at]! : data[at - 16]!;
  return out;
}

function cbcEncrypt(data: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  let before = iv;
  for (let at = 0; at < data.length; at += 16) {
    const block = data.slice(at, at + 16);
    for (let index = 0; index < 16; index++) block[index]! ^= before[index]!;
    before = ecb(block, key, "encrypt");
    out.set(before, at);
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, at) => byte === b[at]);
}

function numberBytes(value: number, count: number): Uint8Array {
  return Uint8Array.from({ length: count }, (_, at) => (value >>> (8 * at)) & 0xff);
}

/**
 * Pads a password to 32 bytes the way old revisions want it.
 * @param password - In Latin-1, which is close enough to PDFDocEncoding for passwords
 * @returns {Uint8Array} 32 bytes
 */
function padded(password: string): Uint8Array {
  return concatBytes([binaryBytes(password.slice(0, 32)), PAD]).slice(0, 32);
}

/**
 * Hashes over and over, on the first bytes only.
 * @param first - The first hash
 * @param times - Rounds after it
 * @param length - Bytes of each hash that go on
 * @returns {Uint8Array} The last one, cut to that length
 */
function rehash(first: Uint8Array, times: number, length: number): Uint8Array {
  let hash = first;
  for (let round = 0; round < times; round++) hash = md5(hash.subarray(0, length));
  return hash.slice(0, length);
}

/**
 * Runs RC4 with the key changed by a counter each time, as revision 3 does.
 * @param data - What to encrypt or decrypt
 * @param key - The key each round starts from
 * @param counters - What each round mixes into it, in order
 * @returns {Uint8Array} The result of the last round
 */
function rounds(data: Uint8Array, key: Uint8Array, counters: readonly number[]): Uint8Array {
  return counters.reduce(
    (out, counter) =>
      rc4(
        out,
        key.map((byte) => byte ^ counter),
      ),
    data,
  );
}

const COUNTERS: readonly number[] = Array.from({ length: 20 }, (_, at) => at);

/**
 * Makes the file key of revisions 2 to 4 from a user password.
 * @param encryption - The dictionary
 * @param password - Already 32 bytes long
 * @returns {Uint8Array | undefined} The key, or nothing when the password is wrong
 */
function keyByUser(encryption: Encryption, password: Uint8Array): Uint8Array | undefined {
  const { revision, length, permissions, owner, user, id, encryptsMetadata } = encryption;
  const plain = revision >= 4 && !encryptsMetadata ? Uint8Array.of(255, 255, 255, 255) : undefined;
  const parts = [password, owner.subarray(0, 32), numberBytes(permissions, 4), id];
  const key = rehash(
    md5(concatBytes(plain ? [...parts, plain] : parts)),
    revision > 2 ? 50 : 0,
    length,
  );
  const check = revision === 2 ? rc4(PAD, key) : rounds(md5(concatBytes([PAD, id])), key, COUNTERS);
  return sameBytes(check, user.subarray(0, check.length)) ? key : undefined;
}

function keyByOwner(encryption: Encryption, password: string): Uint8Array | undefined {
  const { revision, length, owner } = encryption;
  const key = rehash(md5(padded(password)), revision > 2 ? 50 : 0, length);
  const box = owner.slice(0, 32);
  return keyByUser(
    encryption,
    revision === 2 ? rc4(box, key) : rounds(box, key, COUNTERS.toReversed()),
  );
}

/**
 * Hashes a password for revisions 5 and 6. Revision 6 goes on for at least 64 rounds of AES and
 * SHA-2, each picking the next hash by what came out.
 * @param revision - 5 or 6
 * @param input - Password, salt, and the user entry for an owner password
 * @returns {Uint8Array} 32 bytes
 */
function strongHash(
  revision: number,
  input: Readonly<{ password: Uint8Array; salt: Uint8Array; entry: Uint8Array }>,
): Uint8Array {
  const { password, salt, entry } = input;
  let hash = sha256(concatBytes([password, salt, entry]));
  if (revision === 5) return hash;
  for (let round = 1; ; round++) {
    const one = concatBytes([password, hash, entry]);
    const many = concatBytes(Array.from({ length: 64 }, () => one));
    const mixed = cbcEncrypt(many, hash.slice(0, 16), hash.slice(16, 32));
    const rest = mixed.subarray(0, 16).reduce((sum, byte) => sum + byte, 0) % 3;
    hash = [sha256, sha384, sha512][rest]!(mixed);
    if (round >= 64 && mixed.at(-1)! <= round - 32) return hash.slice(0, 32);
  }
}

/**
 * Opens the file key of revisions 5 and 6 with a password.
 * @param encryption - The dictionary
 * @param text - The password
 * @returns {Uint8Array | undefined} The key, or nothing when the password is wrong
 */
function strongKey(encryption: Encryption, text: string): Uint8Array | undefined {
  const { revision, owner, user, ownerKey, userKey } = encryption;
  const password = new TextEncoder().encode(text.normalize("NFKC")).slice(0, 127);
  const entry = user.slice(0, 48);
  const doors = [
    { box: owner, wrapped: ownerKey, entry },
    { box: user, wrapped: userKey, entry: new Uint8Array(0) },
  ];
  for (const door of doors) {
    const check = { password, salt: door.box.slice(32, 40), entry: door.entry };
    if (!sameBytes(strongHash(revision, check), door.box.slice(0, 32))) continue;
    const key = strongHash(revision, { ...check, salt: door.box.slice(40, 48) });
    return cbcDecrypt(door.wrapped.slice(0, 32), key, new Uint8Array(16));
  }
  return undefined;
}

/**
 * Finds the file key a password opens, as user or as owner.
 * @param encryption - The dictionary
 * @param password - Empty for a file that only asks not to be copied
 * @returns {Uint8Array | undefined} The key, or nothing when the password is wrong
 */
export function fileKey(encryption: Encryption, password: string): Uint8Array | undefined {
  if (encryption.revision >= 5) return strongKey(encryption, password);
  return keyByUser(encryption, padded(password)) ?? keyByOwner(encryption, password);
}

/** What one string or stream is decrypted with. */
export interface Lock {
  readonly key: Uint8Array;
  readonly revision: number;
  readonly method: Method;
}

/**
 * Decrypts a string or a stream.
 * @param data - The bytes as the file has them
 * @param lock - File key, revision and method
 * @param ref - The object they belong to
 * @returns {Uint8Array} Plain bytes
 */
export function decrypt(data: Uint8Array, lock: Lock, ref: PdfRef): Uint8Array {
  const { method, revision } = lock;
  if (method === "none") return data;
  const key = revision >= 5 ? lock.key : objectKey(lock, ref);
  if (method === "rc4") return rc4(data, key);
  const blocks = (data.length - 16) & ~15;
  if (blocks < 16) return new Uint8Array(0);
  const plain = cbcDecrypt(data.slice(16, 16 + blocks), key, data.slice(0, 16));
  const pad = plain.at(-1)!;
  return pad >= 1 && pad <= 16 ? plain.subarray(0, plain.length - pad) : plain;
}

function objectKey({ key, method }: Lock, { number, generation }: PdfRef): Uint8Array {
  const parts = [key, numberBytes(number, 3), numberBytes(generation, 2)];
  const hash = md5(concatBytes(method === "aes" ? [...parts, SALT] : parts));
  return hash.slice(0, Math.min(key.length + 5, 16));
}
