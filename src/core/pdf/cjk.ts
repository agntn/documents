/**
 * Text of glyph numbers in Adobe's East Asian collections, for fonts without a map to Unicode. The
 * collections number their characters in the order of the old national standards, which the platform
 * can decode, so no tables are needed.
 */

/** A stretch of glyph numbers that follows one encoding. */
interface Run {
  /** Glyph number of the first character. */
  readonly first: number;
  /** First and last lead byte, or the first and the last character itself. */
  readonly from: number;
  readonly to: number;
  readonly plain?: boolean;
  /** Whether a character an earlier run like this has is left out. */
  readonly unique?: boolean;
  /** Glyph numbers it fills at most. */
  readonly most?: number;
}

interface Collection {
  readonly label: string;
  readonly runs: readonly Run[];
  /** Characters the encoding has and the collection leaves out or puts elsewhere. */
  readonly without: Readonly<RegExp>;
  /** Glyph number and character, where the collection leaves the order of the encoding. */
  readonly moved?: string;
}

const ASCII = { from: 0x20, to: 0x7e, plain: true } as const;

/** Level one of Big5 ends inside a row. What follows it in that row isn't part of the standard. */
const LEVEL_ONE = 5401;

const COLLECTIONS: Readonly<Record<string, Collection>> = {
  Japan1: {
    label: "euc-jp",
    without: /[\u7199\u51DC]/u,
    runs: [
      { first: 1, ...ASCII },
      { first: 231, ...ASCII },
      { first: 327, from: 0xff61, to: 0xff9f, plain: true },
      { first: 633, from: 0xa1, to: 0xa7 },
      { first: 1125, from: 0xb0, to: 0xf4 },
    ],
  },
  GB1: {
    label: "gb18030",
    without: /[\u2170-\u2179\u20AC]/u,
    runs: [
      { first: 1, ...ASCII },
      { first: 96, from: 0xa1, to: 0xa8 },
      { first: 738, from: 0xa9, to: 0xa9 },
      { first: 814, ...ASCII },
      { first: 940, from: 0xb0, to: 0xf7 },
    ],
  },
  CNS1: {
    label: "big5",
    without: /[\u2400-\u243F\u20AC\uFA0C\uFA0D]/u,
    moved:
      "2431\u8004 4308\u92AC 5221\u85A6 5495\u56A8 5550\u7E73 6039\u5209 6134\u6537 8142\u7B3B " +
      "8788\u7B47 8889\u839A 10926\u9325 11073\u5FBB 11361\u87A4 11719\u78FF 12308\u9380 " +
      "12526\u820B 12640\u93A5 12783\u702A 12900\u943C 13585\u9B2E 13641\u7229",
    runs: [
      { first: 1, ...ASCII },
      { first: 99, from: 0xa1, to: 0xa3 },
      { first: 595, from: 0xa4, to: 0xc6, unique: true, most: LEVEL_ONE },
      { first: 5996, from: 0xc9, to: 0xf9, unique: true },
      { first: 13648, ...ASCII },
    ],
  },
  Korea1: {
    label: "euc-kr",
    without: /[\uF900-\uFAFF\u3164]/u,
    runs: [
      { first: 1, ...ASCII },
      { first: 101, from: 0xa1, to: 0xac },
      { first: 1086, from: 0xb0, to: 0xc8 },
      { first: 3436, from: 0xca, to: 0xfd },
      { first: 8094, ...ASCII },
    ],
  },
};

const known = new Map<string, readonly (string | undefined)[]>();

/**
 * Lists the characters of a collection by glyph number.
 * @param ordering - `Japan1`, `GB1`, `CNS1` or `Korea1`
 * @returns {readonly (string | undefined)[] | undefined} Nothing for another collection
 */
export function collectionText(ordering: string): readonly (string | undefined)[] | undefined {
  if (!Object.hasOwn(COLLECTIONS, ordering)) return undefined;
  const ready = known.get(ordering) ?? characters(COLLECTIONS[ordering]!);
  known.set(ordering, ready);
  return ready;
}

function characters({ label, runs, without, moved = "" }: Collection): (string | undefined)[] {
  const exceptions = moved.split(" ").map((one) => [Number.parseInt(one, 10), one.at(-1)] as const);
  const places = new Map(exceptions);
  const elsewhere = new Set(places.values());
  const table: (string | undefined)[] = [];
  const met = new Set<string>();
  for (const run of runs) {
    const { first, unique = false, most = Infinity } = run;
    const taken = runText(label, run)
      .filter((character) => !unique || met.size !== met.add(character).size)
      .filter((character) => !without.test(character) && !elsewhere.has(character));
    let cid = first;
    for (const character of taken) {
      for (; places.has(cid); cid++) table[cid] = places.get(cid);
      if (cid >= first + most) break;
      table[cid++] = character;
    }
  }
  return table;
}

/**
 * Lists the characters of a run in order: the stretch itself, or every cell of its rows.
 * @param label - The encoding of the collection
 * @param run - The stretch
 * @returns {string[]} One per character
 */
function runText(label: string, run: Run): string[] {
  const { from, to, plain } = run;
  if (plain === true) {
    return Array.from({ length: to - from + 1 }, (_, step) => String.fromCodePoint(from + step));
  }
  const decoder = new TextDecoder(label);
  const found: string[] = [];
  for (let lead = from; lead <= to; lead++) {
    for (let trail = label === "big5" ? 0x40 : 0xa1; trail < 0xff; trail++) {
      if (trail === 0x7f) trail = 0xa1;
      const text = decoder.decode(Uint8Array.of(lead, trail));
      if (/^[^\uFFFD\p{Co}]$/u.test(text)) found.push(text);
    }
  }
  return found;
}
