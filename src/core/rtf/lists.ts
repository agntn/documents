/** Reads the list tables of Word 97 and the `\pn` groups of Word 95 and WordPad. */
import type { RtfContext } from "./context.ts";
import { Capture } from "./info.ts";
import type { Destination, Group, OldNumbering } from "./group.ts";
import { clampStart, type LevelFormat } from "./numbering.ts";

class Level implements Destination {
  readonly #out: (level: LevelFormat) => void;
  #format = 0;
  #start = 1;
  #template = "";
  #keepCounting = false;

  constructor(out: (level: LevelFormat) => void) {
    this.#out = out;
  }

  opens(word: string, group: Group): boolean {
    if (word !== "leveltext") return false;
    group.become(new Capture((text) => (this.#template = text.slice(0, MAX_TEMPLATE))));
    return true;
  }

  word(word: string, param: number | undefined): boolean {
    if (word === "levelnfc" || word === "levelnfcn") this.#format = param ?? 0;
    else if (word === "levelstartat") this.#start = clampStart(param);
    else if (word === "levelnorestart") this.#keepCounting = param !== 0;
    else return false;
    return true;
  }

  close(): void {
    this.#out({
      format: this.#format,
      start: this.#start,
      template: this.#template,
      keepCounting: this.#keepCounting,
    });
  }
}

class List implements Destination {
  readonly #context: RtfContext;
  readonly #levels: LevelFormat[] = [];
  #id: number | undefined;

  constructor(context: RtfContext) {
    this.#context = context;
  }

  opens(word: string, group: Group): boolean {
    if (word !== "listlevel") return false;
    group.become(
      new Level((level) => {
        this.#levels.push(level);
        this.#context.hold();
      }),
    );
    return true;
  }

  word(word: string, param: number | undefined): boolean {
    if (word !== "listid") return false;
    this.#id = param;
    return true;
  }

  close(): void {
    if (this.#id === undefined) return;
    this.#context.numbering.lists.set(this.#id, this.#levels);
    this.#context.hold();
  }
}

export class ListTable implements Destination {
  readonly #context: RtfContext;

  constructor(context: RtfContext) {
    this.#context = context;
  }

  opens(word: string, group: Group): boolean {
    if (word !== "list") return false;
    group.become(new List(this.#context));
    return true;
  }
}

/** `\lfolevel`: restarts one level of a list for one `\ls`. */
class LevelOverride implements Destination {
  readonly #out: (start: number) => void;
  #restart = false;
  #start: number | undefined;

  constructor(out: (start: number) => void) {
    this.#out = out;
  }

  opens(word: string, group: Group): boolean {
    if (word !== "listlevel") return false;
    group.become(new Level((level) => (this.#start = level.start)));
    return true;
  }

  word(word: string, param: number | undefined): boolean {
    if (word === "listoverridestartat") this.#restart = true;
    else if (word === "levelstartat") this.#start = clampStart(param);
    else return false;
    return true;
  }

  close(): void {
    if (this.#restart && this.#start !== undefined) this.#out(this.#start);
  }
}

class Override implements Destination {
  readonly #context: RtfContext;
  readonly #starts = new Map<number, number>();
  #level = 0;
  #list: number | undefined;
  #ls: number | undefined;

  constructor(context: RtfContext) {
    this.#context = context;
  }

  opens(word: string, group: Group): boolean {
    if (word !== "lfolevel") return false;
    const level = this.#level++;
    group.become(
      new LevelOverride((start) => {
        this.#starts.set(level, start);
        this.#context.hold();
      }),
    );
    return true;
  }

  word(word: string, param: number | undefined): boolean {
    if (word === "listid") this.#list = param;
    else if (word === "ls") this.#ls = param;
    else return false;
    return true;
  }

  close(): void {
    if (this.#ls === undefined) return;
    this.#context.numbering.overrides.set(this.#ls, { list: this.#list, starts: this.#starts });
    this.#context.hold();
  }
}

export class OverrideTable implements Destination {
  readonly #context: RtfContext;

  constructor(context: RtfContext) {
    this.#context = context;
  }

  opens(word: string, group: Group): boolean {
    if (word !== "listoverride") return false;
    group.become(new Override(this.#context));
    return true;
  }
}

/** Longest level text and `\pn` affix kept, as each item of a list repeats them. */
const MAX_TEMPLATE = 256;
const MAX_AFFIX = 64;

/** `\pn` number formats as `\levelnfc` counts them. */
const PN_FORMATS: Readonly<Record<string, number>> = {
  pndec: 0,
  pnucrm: 1,
  pnlcrm: 2,
  pnucltr: 3,
  pnlcltr: 4,
  pnord: 5,
};

/** `{\*\pn ...}`: sets the list of the paragraph around it. */
export class PnDestination implements Destination {
  readonly #numbering: OldNumbering = {
    level: 0,
    bullet: false,
    continued: false,
    format: 0,
    start: 1,
    before: "",
    after: "",
  };

  opens(word: string, group: Group): boolean {
    if (word !== "pntxtb" && word !== "pntxta") return false;
    const side = word === "pntxtb" ? "before" : "after";
    group.become(new Capture((text) => (this.#numbering[side] = text.slice(0, MAX_AFFIX))));
    return true;
  }

  word(word: string, param: number | undefined): boolean {
    if (Object.hasOwn(PN_FORMATS, word)) this.#numbering.format = PN_FORMATS[word]!;
    else if (word === "pnstart") this.#numbering.start = clampStart(param);
    else return this.#level(word, param);
    return true;
  }

  close(group: Group): void {
    if (group.parent) group.parent.editParagraph().pn = this.#numbering;
  }

  #level(word: string, param: number | undefined): boolean {
    if (word === "pnlvlblt") this.#numbering.bullet = true;
    else if (word === "pnlvlcont") this.#numbering.continued = true;
    else if (word === "pnlvl") this.#numbering.level = Math.max((param ?? 1) - 1, 0);
    else return word === "pnlvlbody";
    return true;
  }
}
