/** Collects the text of a destination, and reads `\info`. */
import { definedOnly, splitAuthors, splitKeywords } from "../metadata.ts";
import type { Metadata } from "../model.ts";
import type { RtfContext } from "./context.ts";
import type { Destination, Group } from "./group.ts";

/** Takes all the text of a group, groups inside included. */
export class Capture implements Destination {
  readonly #done: (text: string, group: Group) => void;
  #text = "";

  constructor(done: (text: string, group: Group) => void) {
    this.#done = done;
  }

  opens(_word: string, _group: Group): boolean {
    return false;
  }

  text(text: string): void {
    this.#text += text;
  }

  close(group: Group): void {
    this.#done(this.#text, group);
  }
}

const FIELDS: Readonly<Record<string, (text: string) => Metadata>> = {
  title: (text) => ({ title: text }),
  subject: (text) => ({ subject: text }),
  doccomm: (text) => ({ description: text }),
  author: (text) => ({ authors: splitAuthors(text) }),
  keywords: (text) => ({ keywords: splitKeywords(text) }),
};

/** `\creatim` and `\revtim`: a local date and time in separate words. */
class Time implements Destination {
  readonly #done: (date: string | undefined) => void;
  readonly #parts = new Map<string, number>();

  constructor(done: (date: string | undefined) => void) {
    this.#done = done;
  }

  opens(): boolean {
    return false;
  }

  word(word: string, param: number | undefined): boolean {
    this.#parts.set(word, param ?? 0);
    return true;
  }

  close(): void {
    const [year, month, day, hour, minute, second] = ["yr", "mo", "dy", "hr", "min", "sec"].map(
      (part) => this.#parts.get(part) ?? 0,
    );
    this.#done(isoTime([year!, month!, day!], [hour!, minute!, second!]));
  }
}

export function isoTime(
  [year, month, day]: readonly [number, number, number],
  time: readonly [number, number, number],
): string | undefined {
  const dated = year >= 1 && year <= 9999 && month >= 1 && month <= 12 && day >= 1 && day <= 31;
  if (!dated || [23, 59, 59].some((most, at) => time[at]! > most)) return undefined;
  const [hour, minute, second] = time.map((value) => `${value}`.padStart(2, "0"));
  const date = [`${year}`.padStart(4, "0"), month, day]
    .map((value) => `${value}`.padStart(2, "0"))
    .join("-");
  return `${date}T${hour}:${minute}:${second}`;
}

export class InfoDestination implements Destination {
  readonly #context: RtfContext;

  constructor(context: RtfContext) {
    this.#context = context;
  }

  opens(word: string, group: Group): boolean {
    if (word === "creatim" || word === "revtim") {
      const field = word === "creatim" ? "created" : "modified";
      group.become(new Time((date) => this.#set(definedOnly({ [field]: date }))));
      return true;
    }
    if (!Object.hasOwn(FIELDS, word)) return false;
    group.become(
      new Capture((text) => {
        if (text.trim() !== "") this.#set(FIELDS[word]!(text.trim()));
      }),
    );
    return true;
  }

  #set(fields: Readonly<Metadata>): void {
    this.#context.about = { ...this.#context.about, ...fields };
  }
}
