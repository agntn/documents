/** Runs the drawing commands of a page and notes what lands where. */
import { concatBytes } from "../bytes.ts";
import { type ColorSpace, colorSpace, isWhite } from "./color.ts";
import type { PdfFile, PdfPage } from "./file.ts";
import { type FontLook, type Glyph, PdfFont } from "./fonts.ts";
import {
  apply,
  type Box,
  boxAround,
  boxOf,
  IDENTITY_MATRIX,
  type Matrix,
  matrixOf,
  multiply,
} from "./geometry.ts";
import { isLayerOff, type Layers } from "./layers.ts";
import { asOne, unseenWhite, type WhiteChar, withUnderscores } from "./letters.ts";
import { Lexer } from "./lexer.ts";
import {
  EMPTY_DICT,
  type PdfDict,
  PdfKeyword,
  PdfName,
  PdfStream,
  PdfString,
  type PdfValue,
  textString,
} from "./objects.ts";

/** A character where it was drawn. */
export interface Char {
  readonly text: string;
  /** Start of its baseline. */
  readonly x: number;
  readonly y: number;
  /** Its own width, without the spacing a file adds between letters. */
  readonly width: number;
  /** Height of the letters, about one em. */
  readonly size: number;
  /** Direction of the line in degrees, 0 to the right, 90 downwards. */
  readonly turn: number;
  readonly font: FontLook;
  /** Marked content it belongs to, which the structure tree refers to. */
  readonly mark: number | undefined;
  /** Whether the file calls it decoration, such as a running header. */
  readonly artifact: boolean;
  /** Notes that hang on it. */
  readonly notes?: readonly string[];
}

/** A picture where it was drawn. */
export interface DrawnImage {
  readonly stream: PdfStream;
  readonly box: Box;
  readonly mark: number | undefined;
  readonly alt: string | undefined;
  /** Whether the file calls it decoration. */
  readonly artifact: boolean;
}

/** Everything one page draws. */
export interface PageContent {
  readonly width: number;
  readonly height: number;
  readonly chars: readonly Char[];
  /** Text drawn invisibly, as scanners write what they recognized. */
  readonly ghosts: readonly Char[];
  readonly images: readonly DrawnImage[];
  /** Horizontal and vertical lines. */
  readonly rules: readonly Box[];
  /** Curves and slanted lines, which make up drawings. */
  readonly strokes: number;
  /** Characters without a Unicode value. */
  readonly unmapped: number;
  /** Passages nobody can see on the page. */
  readonly hidden: number;
  /** Characters, pictures and forms past what one page may hold. */
  readonly cut: number;
  /** Inline images whose end is gone, and the rest of their stream with it. */
  readonly damaged: number;
}

/** What stays the same between the pages of a file. */
export interface DrawContext extends Layers {
  readonly fonts: WeakMap<PdfDict, PdfFont>;
}

/** Characters one page may draw. A dense page has about 10000. */
const MAX_CHARS = 400_000;
const MAX_RULES = 20_000;
const MAX_IMAGES = 5000;
/** Forms inside forms. */
const MAX_DEPTH = 12;
/** Times one page may draw a form. */
const MAX_FORMS = 20_000;
/** Nested `q`. */
const MAX_STATES = 512;
/** Areas remembered to tell white text on white from white text on a dark box. */
const MAX_AREAS = 2000;
/** Thickest box that counts as a line, in points. */
const LINE_WIDTH = 3;
/** Longest line that can be an underscore, in points. */
const SHORT_LINE = 12;
/** Text below this size can't be read, in points. */
const TINY = 0.6;
/** What a collected thing costs: a segment of a path is the unit, an object is four of them. */
const SEGMENT = 1;
const OBJECT = 4;
/** What a page may collect before it pays for more: a million objects, past any dense drawing. */
const FREE = OBJECT * (1 << 20);
/** Collected between two charges. */
const BATCH = OBJECT * 4096;
/** Marks of a form count apart from those of its page. */
export const FORM_MARKS = 2 ** 20;

/** Settings that `q` keeps and `Q` brings back. */
interface State {
  readonly ctm: Matrix;
  readonly font: PdfFont | undefined;
  readonly size: number;
  readonly charSpace: number;
  readonly wordSpace: number;
  readonly scale: number;
  readonly leading: number;
  readonly rise: number;
  /** Whether text is drawn at all: mode 3 and full transparency leave no trace. */
  readonly invisible: boolean;
  readonly transparent: boolean;
  /** What the numbers of the fill color mean, and whether they paint it white. */
  readonly space: ColorSpace;
  readonly white: boolean;
  /** Whether letters get an outline, which shows even when their inside is white. */
  readonly outlined: boolean;
}

const START: State = {
  ctm: IDENTITY_MATRIX,
  font: undefined,
  size: 0,
  charSpace: 0,
  wordSpace: 0,
  scale: 1,
  leading: 0,
  rise: 0,
  invisible: false,
  transparent: false,
  space: "gray",
  white: false,
  outlined: false,
};

/** A marked passage that is still open. */
interface Passage {
  readonly mark: number | undefined;
  readonly artifact: boolean;
  readonly off: boolean;
  readonly alt: string | undefined;
  /** Text the file wants read in place of what is drawn. */
  readonly actual: string | undefined;
  /** Characters drawn before it. */
  readonly from: number;
}

/** Text nobody sees has no look: scanners put it in whatever font is at hand. */
const PLAIN: FontLook = { bold: false, italic: false, mono: false };

/** A passage without any settings. */
const OPEN_PASSAGE: Passage = {
  mark: undefined,
  artifact: false,
  off: false,
  alt: undefined,
  actual: undefined,
  from: 0,
};

interface Subpath {
  readonly points: number[];
  curved: boolean;
  closed: boolean;
}

/** A piece of a path, as painting reads it. */
interface Outline {
  readonly points: readonly number[];
  readonly curved: boolean;
  readonly closed: boolean;
}

/** What the glyphs of one string share. */
interface TextLine {
  /** From text space to the page. */
  readonly matrix: Matrix;
  readonly font: PdfFont;
  readonly size: number;
  readonly scale: number;
  readonly rise: number;
  /** How long a unit of text space gets along the line. */
  readonly stretch: number;
  /** Height of the letters on the page. */
  readonly height: number;
  readonly turn: number;
  readonly passage: Passage;
}

/** Short names inline images use. */
const INLINE_KEYS: Readonly<Record<string, string>> = {
  BPC: "BitsPerComponent",
  CS: "ColorSpace",
  D: "Decode",
  DP: "DecodeParms",
  F: "Filter",
  H: "Height",
  I: "Interpolate",
  IM: "ImageMask",
  L: "Length",
  W: "Width",
};
const INLINE_VALUES: Readonly<Record<string, string>> = {
  CCF: "CCITTFaxDecode",
  CMYK: "DeviceCMYK",
  DCT: "DCTDecode",
  G: "DeviceGray",
  RGB: "DeviceRGB",
};

type Handler = (self: Interpreter, operands: readonly PdfValue[]) => void;

const at = (operands: readonly PdfValue[], index: number): number => {
  const value = operands[index];
  return typeof value === "number" ? value : 0;
};

/** Runs content streams. */
export class Interpreter {
  readonly #context: DrawContext;
  readonly #width: number;
  readonly #height: number;
  readonly #chars: Char[] = [];
  readonly #ghosts: Char[] = [];
  readonly #images: DrawnImage[] = [];
  readonly #rules: Box[] = [];
  /** White characters, until the page is done. */
  readonly #white: WhiteChar[] = [];
  readonly #areas: Box[] = [];
  /** Lines short enough to be an underscore. */
  readonly #dashes: Box[] = [];
  #strokes = 0;
  #unmapped = 0;
  #hidden = 0;
  /** Whether the last character was hidden, so that a passage counts once. */
  #hiding = false;
  /** The last character kept, to tell a line that runs off the page from text put beside it. */
  #kept: Char | undefined;

  #resources: PdfDict = EMPTY_DICT;
  #state: State;
  #states: State[] = [];
  #passages: Passage[] = [];
  #path: Subpath[] = [];
  #text: Matrix = IDENTITY_MATRIX;
  #line: Matrix = IDENTITY_MATRIX;
  #depth = 0;
  #forms = 0;
  #cut = 0;
  #damaged = 0;
  /** What the page has collected, when the next charge is due, and what it has paid. */
  #collected = 0;
  #due = FREE;
  #paid = 0;
  /** Passages that belong to the streams around the one at hand, which it can't close. */
  #floor = 0;
  /** Added to the marks of the form at hand. */
  #marks = 0;

  constructor(context: DrawContext, page: PdfPage) {
    this.#context = context;
    const [left, bottom, right, top] = page.box;
    const turned = page.rotate % 180 !== 0;
    const unit = userUnit(page);
    this.#width = unit * (turned ? top - bottom : right - left);
    this.#height = unit * (turned ? right - left : top - bottom);
    this.#state = { ...START, ctm: pageMatrix(page) };
  }

  /**
   * Runs one stream of commands.
   * @param bytes - Unpacked commands
   * @param resources - What its names refer to
   */
  run(bytes: Uint8Array, resources: PdfDict): void {
    const outer = this.#resources;
    this.#resources = resources;
    const lexer = new Lexer(bytes, 0, false);
    lexer.keep = () => this.#collect(OBJECT);
    const operands: PdfValue[] = [];
    for (let token = lexer.read(); token !== undefined; token = lexer.read()) {
      if (!(token instanceof PdfKeyword)) {
        if (operands.length < 64) operands.push(token);
        continue;
      }
      if (token.value === "BI") this.#inlineImage(lexer);
      else if (Object.hasOwn(Interpreter.#handlers, token.value)) {
        Interpreter.#handlers[token.value]!(this, operands);
      }
      operands.length = 0;
    }
    this.#resources = outer;
  }

  /**
   * Draws a form inside a box of the page, as annotations are drawn.
   * @param form - The appearance
   * @param rect - Where it goes, in page units before rotation
   * @param mark - What the structure tree calls it
   */
  appearance(form: PdfStream, rect: readonly number[], mark?: number): void {
    const { file } = this.#context;
    const own = matrixOf(file.numbers(form.dict.get("Matrix"))) ?? IDENTITY_MATRIX;
    const [a = 0, b = 0, c = 0, d = 0] = file.numbers(form.dict.get("BBox"));
    const from = boxOf(own, { x0: a, y0: b, x1: c, y1: d });
    const to = boxAround(rect);
    const wide = from.x1 - from.x0;
    const high = from.y1 - from.y0;
    if (!(wide > 0 && high > 0)) return;
    const [sx, sy] = [(to.x1 - to.x0) / wide, (to.y1 - to.y0) / high];
    const fit: Matrix = [sx, 0, 0, sy, to.x0 - from.x0 * sx, to.y0 - from.y0 * sy];
    const before = this.#state;
    this.#state = { ...START, ctm: multiply(fit, before.ctm) };
    this.#passages = [{ ...OPEN_PASSAGE, mark }];
    this.#form(form);
    this.#passages = [];
    this.#state = before;
  }

  /**
   * Gives what was drawn.
   * @returns {PageContent} The page
   */
  finish(): PageContent {
    /** Past the cap the areas are incomplete, and white text may well lie on one of them. */
    const unseen = unseenWhite(this.#areas.length < MAX_AREAS ? this.#white : [], this.#areas);
    this.#hidden += unseen.passages;
    const chars =
      unseen.chars.size === 0 ? this.#chars : this.#chars.filter((char) => !unseen.chars.has(char));
    return {
      width: this.#width,
      height: this.#height,
      chars: withUnderscores(chars, this.#dashes),
      ghosts: this.#ghosts,
      images: this.#images,
      rules: this.#rules,
      strokes: this.#strokes,
      unmapped: this.#unmapped,
      hidden: this.#hidden,
      cut: this.#cut,
      damaged: this.#damaged,
    };
  }

  static readonly #handlers: Readonly<Record<string, Handler>> = {
    q: (self) => {
      if (self.#states.length < MAX_STATES) self.#states.push(self.#state);
    },
    Q: (self) => {
      self.#state = self.#states.pop() ?? self.#state;
    },
    cm: (self, operands) => {
      const matrix = matrixOf(operands.map((_, index) => at(operands, index)));
      if (matrix) self.#set({ ctm: multiply(matrix, self.#state.ctm) });
    },
    gs: (self, operands) => self.#graphicsState(operands[0]),
    BT: (self) => {
      self.#text = IDENTITY_MATRIX;
      self.#line = IDENTITY_MATRIX;
    },
    Tc: (self, operands) => self.#set({ charSpace: at(operands, 0) }),
    Tw: (self, operands) => self.#set({ wordSpace: at(operands, 0) }),
    Tz: (self, operands) => self.#set({ scale: at(operands, 0) / 100 }),
    TL: (self, operands) => self.#set({ leading: at(operands, 0) }),
    Ts: (self, operands) => self.#set({ rise: at(operands, 0) }),
    Tr: (self, operands) => {
      const mode = at(operands, 0);
      const outlined = mode === 1 || mode === 2 || mode === 5 || mode === 6;
      self.#set({ invisible: mode === 3 || mode === 7, outlined });
    },
    Tf: (self, operands) => {
      const [name] = operands;
      const entry = name instanceof PdfName ? self.#resource("Font", name.value) : undefined;
      self.#set({ font: self.#font(entry), size: at(operands, 1) });
    },
    Td: (self, operands) => self.#move(at(operands, 0), at(operands, 1)),
    TD: (self, operands) => {
      self.#set({ leading: -at(operands, 1) });
      self.#move(at(operands, 0), at(operands, 1));
    },
    Tm: (self, operands) => {
      const matrix = matrixOf(operands.map((_, index) => at(operands, index)));
      if (!matrix) return;
      self.#text = matrix;
      self.#line = matrix;
    },
    "T*": (self) => self.#move(0, -self.#state.leading),
    Tj: (self, operands) => self.#show(operands[0]),
    TJ: (self, operands) => self.#showAll(operands[0]),
    "'": (self, operands) => {
      self.#move(0, -self.#state.leading);
      self.#show(operands[0]);
    },
    '"': (self, operands) => {
      self.#set({ wordSpace: at(operands, 0), charSpace: at(operands, 1) });
      self.#move(0, -self.#state.leading);
      self.#show(operands[2]);
    },
    g: (self, operands) => self.#set({ space: "gray", white: isWhite("gray", operands) }),
    rg: (self, operands) => self.#set({ space: "rgb", white: isWhite("rgb", operands) }),
    k: (self, operands) => self.#set({ space: "cmyk", white: isWhite("cmyk", operands) }),
    cs: (self, operands) => self.#colorSpace(operands[0]),
    sc: (self, operands) => self.#set({ white: isWhite(self.#state.space, operands) }),
    scn: (self, operands) => self.#set({ white: isWhite(self.#state.space, operands) }),
    BMC: (self, operands) => self.#begin(operands[0], undefined),
    BDC: (self, operands) => self.#begin(operands[0], operands[1]),
    EMC: (self) => self.#end(),
    Do: (self, operands) => self.#draw(operands[0]),
    m: (self, operands) => {
      const start = apply(self.#state.ctm, at(operands, 0), at(operands, 1));
      self.#path.push({ points: [...start], curved: false, closed: false });
      self.#collect(OBJECT);
    },
    l: (self, operands) => self.#lineTo(operands, 0, false),
    c: (self, operands) => self.#lineTo(operands, 4, true),
    v: (self, operands) => self.#lineTo(operands, 2, true),
    y: (self, operands) => self.#lineTo(operands, 2, true),
    h: (self) => self.#close(),
    re: (self, operands) => self.#rectangle(operands),
    S: (self) => self.#paint(true, false),
    s: (self) => {
      self.#close();
      self.#paint(true, false);
    },
    f: (self) => self.#paint(false, true),
    F: (self) => self.#paint(false, true),
    "f*": (self) => self.#paint(false, true),
    B: (self) => self.#paint(true, true),
    "B*": (self) => self.#paint(true, true),
    b: (self) => {
      self.#close();
      self.#paint(true, true);
    },
    "b*": (self) => {
      self.#close();
      self.#paint(true, true);
    },
    n: (self) => {
      self.#path = [];
    },
    sh: (self) => self.#cover({ x0: 0, y0: 0, x1: self.#width, y1: self.#height }),
  };

  #set(change: Partial<State>): void {
    this.#state = { ...this.#state, ...change };
  }

  /**
   * Counts what the page keeps, which a small stream can make millions of, and charges what is past
   * an ordinary page to the budget a batch at a time.
   * @param cost - In segments
   */
  #collect(cost: number): void {
    this.#collected += cost;
    if (this.#collected < this.#due) return;
    this.#due = this.#collected + BATCH;
    const objects = (this.#collected - FREE) / OBJECT;
    this.#paid = this.#context.file.budget.hold(objects, 0, this.#paid);
  }

  #resource(kind: string, name: string): PdfValue | undefined {
    return this.#context.file.dict(this.#resources.get(kind))?.get(name);
  }

  #colorSpace(operand: PdfValue | undefined): void {
    const named =
      operand instanceof PdfName ? this.#resource("ColorSpace", operand.value) : undefined;
    /** The first color of every space is black. */
    this.#set({ space: colorSpace(this.#context.file, named ?? operand), white: false });
  }

  #font(value: PdfValue | undefined): PdfFont | undefined {
    const { file, fonts } = this.#context;
    const dict = file.dict(value);
    if (!dict) return undefined;
    const font = fonts.get(dict) ?? new PdfFont(file, dict);
    fonts.set(dict, font);
    return font;
  }

  #graphicsState(name: PdfValue | undefined): void {
    const { file } = this.#context;
    if (!(name instanceof PdfName)) return;
    const settings = file.dict(this.#resource("ExtGState", name.value));
    if (!settings) return;
    const alpha = file.number(settings.get("ca"));
    if (alpha !== undefined) this.#set({ transparent: alpha === 0 });
    const [font, size] = file.list(settings.get("Font"));
    if (font !== undefined) this.#set({ font: this.#font(font), size: file.number(size) ?? 0 });
  }

  #move(x: number, y: number): void {
    this.#line = multiply([1, 0, 0, 1, x, y], this.#line);
    this.#text = this.#line;
  }

  #showAll(value: PdfValue | undefined): void {
    if (!Array.isArray(value)) return;
    const { size, scale, font } = this.#state;
    for (const item of value as readonly PdfValue[]) {
      if (typeof item !== "number") this.#show(item);
      else if (font?.vertical === true) this.#advance(0, (-item / 1000) * size);
      else this.#advance((-item / 1000) * size * scale, 0);
    }
  }

  #advance(x: number, y: number): void {
    const [a, b, c, d, e, f] = this.#text;
    this.#text = [a, b, c, d, e + x * a + y * c, f + x * b + y * d];
  }

  #show(value: PdfValue | undefined): void {
    const { font, charSpace, wordSpace } = this.#state;
    if (!(value instanceof PdfString) || !font) return;
    const line = this.#textLine(font);
    const { size, scale } = line;
    /** How far the pen is from where the string began. Vertical writing runs down. */
    let moved = 0;
    for (const glyph of font.glyphs(value.raw)) {
      this.#place(charAt(line, glyph, moved));
      const extra = charSpace + (glyph.space ? wordSpace : 0);
      moved += font.vertical ? extra - size : glyph.width * size * scale + extra * scale;
    }
    this.#advance(font.vertical ? 0 : moved, font.vertical ? moved : 0);
  }

  #textLine(font: PdfFont): TextLine {
    const { size, scale, rise, ctm } = this.#state;
    const matrix = multiply(this.#text, ctm);
    const across = font.vertical ? [-matrix[2], -matrix[3]] : [matrix[0], matrix[1]];
    return {
      matrix,
      font,
      size,
      scale,
      rise,
      stretch: Math.hypot(across[0]!, across[1]!),
      height: Math.abs(size) * Math.hypot(matrix[2], matrix[3]) * font.em,
      turn: degrees(across[0]! * size, across[1]! * size),
      passage: this.#passages.at(-1) ?? OPEN_PASSAGE,
    };
  }

  #place(char: Char): void {
    if (this.#chars.length + this.#ghosts.length >= MAX_CHARS) return void this.#cut++;
    const blank = char.text.trim() === "";
    if (this.#isUnseen(char)) return this.#countHidden(blank);
    if (char.text === "\uFFFD") {
      if (this.#state.font?.drawing === true) return void this.#strokes++;
      this.#unmapped++;
    }
    this.#kept = char;
    if (!blank) this.#hiding = false;
    this.#keep(char, blank);
  }

  /**
   * Tells whether a character is in a layer that is off, off the page or too small to read.
   * @param char - The character
   * @returns {boolean} Whether nobody can see it
   */
  #isUnseen(char: Char): boolean {
    return this.#passages.at(-1)?.off === true || this.#isOutside(char) || char.size < TINY;
  }

  /**
   * Counts a passage nobody can see once, however many characters it has.
   * @param blank - Whether the character at hand is white space, which starts no passage
   */
  #countHidden(blank: boolean): void {
    if (this.#hiding || blank) return;
    this.#hidden++;
    this.#hiding = true;
  }

  #keep(char: Char, blank: boolean): void {
    this.#collect(OBJECT);
    const { invisible, transparent, white, outlined } = this.#state;
    if (invisible || transparent) return void this.#ghosts.push({ ...char, font: PLAIN });
    if (white && !outlined && !blank) {
      this.#white.push({ char, at: this.#chars.length, areas: this.#areas.length });
    }
    this.#chars.push(char);
  }

  /**
   * Tells whether a character lies off the page, and isn't the end of a line that started on it.
   * @param char - The character
   * @returns {boolean} True for text put beside the page
   */
  #isOutside(char: Char): boolean {
    const { x, y, size } = char;
    if (x >= -2 && y >= -2 && x <= this.#width + 2 && y <= this.#height + 2) return false;
    const last = this.#kept;
    if (!last) return true;
    const reach = Math.max(size, last.size);
    if (Math.abs(last.y - y) > 0.8 * reach) return true;
    const gap = x - last.x - last.width;
    return gap < -reach || gap > 3 * reach;
  }

  #begin(tag: PdfValue | undefined, properties: PdfValue | undefined): void {
    const { file } = this.#context;
    const above = this.#passages.at(-1) ?? OPEN_PASSAGE;
    const name = file.name(tag);
    const raw =
      properties instanceof PdfName ? this.#resource("Properties", properties.value) : properties;
    const dict = file.dict(raw) ?? EMPTY_DICT;
    const mark = file.number(dict.get("MCID"));
    this.#collect(OBJECT);
    this.#passages.push({
      mark: mark === undefined ? above.mark : this.#marks + mark,
      artifact: above.artifact || name === "Artifact",
      off: above.off || (name === "OC" && isLayerOff(this.#context, raw)),
      alt: file.text(dict.get("Alt")) ?? above.alt,
      actual: actualText(file.resolve(dict.get("ActualText"))),
      from: this.#chars.length,
    });
  }

  #end(): void {
    if (this.#passages.length <= this.#floor) return;
    const passage = this.#passages.pop();
    if (passage?.actual === undefined) return;
    const drawn = this.#chars.splice(passage.from);
    if (drawn.length === 0) return;
    this.#unmapped -= drawn.filter((char) => char.text === "\uFFFD").length;
    if (passage.actual !== "") this.#chars.push(asOne(drawn, passage.actual));
  }

  #draw(name: PdfValue | undefined): void {
    const { file } = this.#context;
    const stream =
      name instanceof PdfName ? file.stream(this.#resource("XObject", name.value)) : undefined;
    if (!stream) return;
    const off = isLayerOff(this.#context, stream.dict.get("OC"));
    const type = file.name(stream.dict.get("Subtype"));
    if (type === "Image") this.#enclosed(off, () => this.#image(stream));
    /** A form in a layer that is off still runs, so that the text it holds counts as hidden. */
    if (type === "Form") this.#form(stream, off);
  }

  #image(stream: PdfStream): void {
    if (this.#passages.at(-1)?.off === true) return void this.#hidden++;
    const box = boxOf(this.#state.ctm, { x0: 0, y0: 0, x1: 1, y1: 1 });
    this.#cover(box);
    if (this.#images.length >= MAX_IMAGES) return void this.#cut++;
    const passage = this.#passages.at(-1);
    const { mark, alt, artifact } = passage ?? OPEN_PASSAGE;
    this.#images.push({ stream, box, mark, alt, artifact });
  }

  #form(stream: PdfStream, off = false): void {
    if (this.#depth >= MAX_DEPTH || this.#forms++ >= MAX_FORMS) return void this.#cut++;
    const { file } = this.#context;
    const { bytes } = file.data(stream);
    /** Forms drawing forms cost something each time, or a small file could draw forever. */
    file.budget.spend(256 + bytes.length);
    const [before, states, marks, text, line] = [
      this.#state,
      this.#states,
      this.#marks,
      this.#text,
      this.#line,
    ];
    const own = matrixOf(file.numbers(stream.dict.get("Matrix"))) ?? IDENTITY_MATRIX;
    this.#set({ ctm: multiply(own, before.ctm) });
    this.#states = [];
    if (stream.dict.has("StructParents") && stream.ref)
      this.#marks = stream.ref.number * FORM_MARKS;
    this.#depth++;
    const resources = file.dict(stream.dict.get("Resources")) ?? this.#resources;
    this.#enclosed(off, () => this.run(bytes, resources));
    this.#depth--;
    this.#state = before;
    this.#states = states;
    this.#marks = marks;
    this.#text = text;
    this.#line = line;
  }

  /**
   * Draws a stream inside another: what it leaves open closes with it, and it closes nothing else.
   * @param off - Whether it sits in a layer that is off
   * @param draw - Runs it
   */
  #enclosed(off: boolean, draw: () => void): void {
    const [open, floor] = [this.#passages.length, this.#floor];
    if (off) {
      const above = this.#passages.at(-1) ?? OPEN_PASSAGE;
      this.#passages.push({ ...above, off: true, actual: undefined });
    }
    this.#floor = this.#passages.length;
    draw();
    while (this.#passages.length > this.#floor) this.#end();
    this.#passages.length = open;
    this.#floor = floor;
  }

  #inlineImage(lexer: Lexer): void {
    const dict = inlineDict(lexer);
    const start = lexer.at + 1;
    const found = inlineEnd(lexer.bytes, start, this.#inlineLength(dict));
    if (found === undefined) this.#damaged++;
    const end = found ?? lexer.bytes.length;
    lexer.at = end + 2;
    const space = dict.get("ColorSpace");
    const named = space instanceof PdfName ? this.#resource("ColorSpace", space.value) : undefined;
    if (named !== undefined) dict.set("ColorSpace", named);
    this.#image(new PdfStream(dict, lexer.bytes.subarray(start, Math.max(start, end))));
  }

  /**
   * Computes how long the data of an inline image is, when nothing packs it.
   * @param dict - Its settings
   * @returns {number} Bytes, or the length it states, or 0 when unknown
   */
  #inlineLength(dict: PdfDict): number {
    const { file } = this.#context;
    const stated = file.number(dict.get("Length"));
    if (stated !== undefined || dict.has("Filter")) return stated ?? 0;
    const width = file.number(dict.get("Width")) ?? 0;
    const bits = file.number(dict.get("BitsPerComponent")) ?? 1;
    const name = file.name(dict.get("ColorSpace"));
    const colors = name === "DeviceRGB" ? 3 : name === "DeviceCMYK" ? 4 : 1;
    return Math.ceil((width * bits * colors) / 8) * (file.number(dict.get("Height")) ?? 0);
  }

  #lineTo(operands: readonly PdfValue[], index: number, curved: boolean): void {
    const path = this.#path.at(-1);
    if (!path) return;
    path.points.push(...apply(this.#state.ctm, at(operands, index), at(operands, index + 1)));
    this.#collect(SEGMENT);
    path.curved ||= curved;
  }

  #close(): void {
    const path = this.#path.at(-1);
    if (path) path.closed = true;
  }

  #rectangle(operands: readonly PdfValue[]): void {
    const { ctm } = this.#state;
    const [x, y, w, h] = [at(operands, 0), at(operands, 1), at(operands, 2), at(operands, 3)];
    this.#collect(OBJECT);
    this.#path.push({
      points: [
        ...apply(ctm, x, y),
        ...apply(ctm, x + w, y),
        ...apply(ctm, x + w, y + h),
        ...apply(ctm, x, y + h),
      ],
      curved: false,
      closed: true,
    });
  }

  #paint(stroke: boolean, fill: boolean): void {
    const paths = this.#path;
    this.#path = [];
    if (this.#passages.at(-1)?.off === true) return;
    for (const path of paths) {
      if (path.curved) this.#strokes++;
      else if (stroke) this.#stroke(path);
      if (fill) this.#fill(path);
    }
  }

  #stroke({ points, closed }: Outline): void {
    const corners = closed ? [...points, points[0]!, points[1]!] : points;
    for (let index = 0; index + 3 < corners.length; index += 2) {
      const box = boxAround(corners.slice(index, index + 4));
      if (box.x1 - box.x0 < 0.6 || box.y1 - box.y0 < 0.6) this.#rule(box);
      else this.#strokes++;
    }
  }

  #fill({ points, curved }: Outline): void {
    const box = boxAround(points);
    const thin = Math.min(box.x1 - box.x0, box.y1 - box.y0) <= LINE_WIDTH;
    if (thin && !curved) this.#rule(box);
    else if (!this.#state.white) this.#cover(box);
    if (!curved && points.length > 10) this.#strokes++;
  }

  #rule({ x0, y0, x1, y1 }: Box): void {
    if (x1 - x0 < SHORT_LINE && y1 - y0 < 1 && this.#dashes.length < MAX_AREAS) {
      this.#dashes.push({ x0, y0, x1, y1 });
    }
    if (this.#rules.length >= MAX_RULES || Math.max(x1 - x0, y1 - y0) < 4) return;
    const flat = x1 - x0 >= y1 - y0;
    const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
    this.#rules.push(flat ? { x0, y0: y, x1, y1: y } : { x0: x, y0, x1: x, y1 });
  }

  #cover(box: Box): void {
    if (this.#passages.at(-1)?.off !== true && this.#areas.length < MAX_AREAS) {
      this.#areas.push(box);
    }
  }
}

/**
 * Puts a glyph where the pen is.
 * @param line - What its string shares
 * @param glyph - The glyph
 * @param moved - How far the pen went from the start of the string
 * @returns {Char} The character on the page
 */
function charAt(line: TextLine, glyph: Glyph, moved: number): Char {
  const { matrix, font, size, scale, rise, stretch, height, turn, passage } = line;
  const [x, y] = font.vertical ? apply(matrix, rise, moved) : apply(matrix, moved, rise);
  const own = font.vertical ? size : glyph.width * size * scale;
  return {
    text: glyph.text ?? "\uFFFD",
    x,
    y,
    width: Math.abs(own) * stretch,
    size: height,
    turn,
    font,
    mark: passage.mark,
    artifact: passage.artifact,
  };
}

/**
 * Reads the settings in front of the data of an inline image, under their full names.
 * @param lexer - Behind `BI`
 * @returns {Map<string, PdfValue>} The dictionary, with the lexer at `ID`
 */
function inlineDict(lexer: Lexer): Map<string, PdfValue> {
  const dict = new Map<string, PdfValue>();
  for (
    let key = lexer.read();
    key !== undefined && !(key instanceof PdfKeyword);
    key = lexer.read()
  ) {
    if (!(key instanceof PdfName)) continue;
    const value = lexer.value();
    dict.set(
      Object.hasOwn(INLINE_KEYS, key.value) ? INLINE_KEYS[key.value]! : key.value,
      value instanceof PdfName && Object.hasOwn(INLINE_VALUES, value.value)
        ? new PdfName(INLINE_VALUES[value.value]!)
        : value,
    );
  }
  return dict;
}

function actualText(value: PdfValue): string | undefined {
  return value instanceof PdfString ? textString(value.raw).replaceAll("\0", "") : undefined;
}

/**
 * Finds the direction of a line, in whole degrees from 0 to 359.
 * @param x - How far it goes right
 * @param y - How far it goes down
 * @returns {number} Its angle
 */
function degrees(x: number, y: number): number {
  if (y === 0 && x > 0) return 0;
  return (Math.round((Math.atan2(y, x) * 180) / Math.PI) + 360) % 360;
}

/**
 * Turns PDF space, which starts at the bottom left, into page space as the reader sees it.
 * @param page - The page
 * @returns {Matrix} The transform
 */
export function pageMatrix(page: PdfPage): Matrix {
  const unit = userUnit(page);
  return multiply(turnedMatrix(page), [unit, 0, 0, unit, 0, 0]);
}

/**
 * Reads how large one unit of the page is.
 * @param page - The page
 * @returns {number} Points: 1 unless `UserUnit` says otherwise, 75000 at most
 */
function userUnit(page: PdfPage): number {
  const unit = page.dict.get("UserUnit");
  return typeof unit === "number" && unit > 0 ? Math.min(unit, 75_000) : 1;
}

function turnedMatrix(page: PdfPage): Matrix {
  const [left, bottom, right, top] = page.box;
  switch (page.rotate) {
    case 90:
      return [0, 1, 1, 0, -bottom, -left];
    case 180:
      return [-1, 0, 0, 1, right, -bottom];
    case 270:
      return [0, -1, -1, 0, top, right];
    default:
      return [1, 0, 0, -1, -left, top];
  }
}

/**
 * Finds the `EI` that ends an inline image: a word of its own, with commands and not data behind.
 * Packed data of unknown length may run right into it, so the first one that does counts when
 * none stands alone before the next image.
 * @param bytes - The stream
 * @param start - First byte of the data
 * @param length - Length of the data, 0 when unknown
 * @returns {number | undefined} Position of `EI`, or nothing
 */
function inlineEnd(bytes: Uint8Array, start: number, length: number): number | undefined {
  let attached: number | undefined;
  for (let place = start + length; place < bytes.length; place++) {
    if (attached !== undefined && beginsImage(bytes, place)) return attached;
    if (!endsImage(bytes, place)) continue;
    if (length > 0 || place === start || bytes[place - 1]! <= 32) return place;
    attached ??= place;
  }
  return attached;
}

/**
 * Tells whether `BI` stands there as a word, the start of another inline image. It has to see
 * every one the lexer would, so that images without a lone `EI` are each searched once.
 * @param bytes - The stream
 * @param at - Where to look
 * @returns {boolean} True between white space, delimiters or the edges
 */
function beginsImage(bytes: Uint8Array, at: number): boolean {
  if (bytes[at] !== 0x42 || bytes[at + 1] !== 0x49) return false;
  return [bytes[at - 1], bytes[at + 2]].every(
    (byte = 32) => byte <= 32 || "()<>[]{}/%".includes(String.fromCodePoint(byte)),
  );
}

/**
 * Tells whether `EI` ends a word there, with commands and not data behind it.
 * @param bytes - The stream
 * @param at - Where to look
 * @returns {boolean} True before white space and printable ASCII, and at the end of the stream
 */
function endsImage(bytes: Uint8Array, at: number): boolean {
  if (bytes[at] !== 0x45 || bytes[at + 1] !== 0x49) return false;
  const behind = bytes.subarray(at + 2, at + 12);
  if ((behind[0] ?? 32) > 32) return false;
  return behind.every((byte) => (byte >= 32 && byte < 127) || (byte >= 9 && byte <= 13));
}

/** Something drawn over the page, such as the value of a form field. */
export interface Overlay {
  readonly form: PdfStream;
  /** Its corners in the space of the file. */
  readonly rect: readonly number[];
  /** What the structure tree calls it: minus the object number of the annotation. */
  readonly mark: number | undefined;
}

/**
 * Joins the streams a page is written in.
 * @param file - The PDF
 * @param page - The page
 * @returns {Uint8Array} Its operators
 */
export function pageBytes(file: PdfFile, page: PdfPage): Uint8Array {
  const contents = page.dict.get("Contents");
  const streams = file.stream(contents) ? [contents] : file.list(contents);
  const parts = streams.flatMap((part) => {
    const stream = file.stream(part);
    return stream ? [file.data(stream).bytes, Uint8Array.of(10)] : [];
  });
  return concatBytes(parts);
}

/**
 * Runs a page with the filled in fields and stamps on it.
 * @param context - File, fonts and layers
 * @param page - The page
 * @param annotations - Appearances to draw, with the box each goes in
 * @returns {PageContent} What it draws
 */
export function drawPage(
  context: DrawContext,
  page: PdfPage,
  annotations: readonly Overlay[] = [],
): PageContent {
  const { file } = context;
  const interpreter = new Interpreter(context, page);
  const bytes = pageBytes(file, page);
  file.budget.spend(bytes.length);
  interpreter.run(bytes, page.resources);
  for (const { form, rect, mark } of annotations) interpreter.appearance(form, rect, mark);
  return interpreter.finish();
}
