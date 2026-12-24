/** Writes Office Math (OMML), which Word and PowerPoint share, as LaTeX. */
import { FUNCTIONS, GREEK, MATH_TEXT, PLAIN_TEXT, SIGNS } from "../mathml.ts";
import type { Equation } from "../model.ts";
import { child, elements, textOf, type XmlElement } from "../xml.ts";

/** What the text of a run means where it stands. */
interface Context {
  /** Inside the name of a function, such as `sin`. */
  readonly name?: boolean;
  /** Directly in a row of an equation array, where `&` aligns. */
  readonly align?: boolean;
}

type Renderer = (node: XmlElement, context: Context) => string;

/** Every `m:` element the writer knows. Any other one makes the equation plain characters. */
const KNOWN = new Set(
  (
    "oMath oMathPara r t f num den sSup sSub sSubSup sPre sup sub rad deg nary d func fName " +
    "acc bar limLow limUpp lim groupChr m mr eqArr box borderBox phant e"
  )
    .split(" ")
    .map((name) => `m:${name}`),
);

/** `\left` and `\right` take only these. */
const DELIMITERS: Readonly<Record<string, string>> = {
  "": ".",
  "(": "(",
  ")": ")",
  "[": "[",
  "]": "]",
  "{": "\\{",
  "}": "\\}",
  "|": "|",
  "∣": "|",
  "│": "|",
  "‖": "\\|",
  "∥": "\\|",
  "⌊": "\\lfloor",
  "⌋": "\\rfloor",
  "⌈": "\\lceil",
  "⌉": "\\rceil",
  "⟨": "\\langle",
  "⟩": "\\rangle",
  "〈": "\\langle",
  "〉": "\\rangle",
  "⟦": "\\llbracket",
  "⟧": "\\rrbracket",
  "/": "/",
};

const BIG_OPERATORS: Readonly<Record<string, string>> = {
  "∑": "\\sum",
  "∏": "\\prod",
  "∐": "\\coprod",
  "∫": "\\int",
  "∬": "\\iint",
  "∭": "\\iiint",
  "∮": "\\oint",
  "⋃": "\\bigcup",
  "⋂": "\\bigcap",
  "⋁": "\\bigvee",
  "⋀": "\\bigwedge",
  "⨁": "\\bigoplus",
  "⨂": "\\bigotimes",
  "⨀": "\\bigodot",
};

const ACCENTS: Readonly<Record<string, string>> = {
  "\u0300": "\\grave",
  "\u0301": "\\acute",
  "\u0302": "\\hat",
  "^": "\\hat",
  "\u0303": "\\tilde",
  "~": "\\tilde",
  "\u0304": "\\bar",
  "¯": "\\bar",
  "\u0305": "\\overline",
  "\u0306": "\\breve",
  "\u0307": "\\dot",
  "\u0308": "\\ddot",
  "\u030C": "\\check",
  "\u20D6": "\\overleftarrow",
  "\u20D7": "\\vec",
  "→": "\\vec",
  "\u20DB": "\\dddot",
  "\u20E1": "\\overleftrightarrow",
};

const SCRIPTS: Readonly<Record<string, string>> = {
  "double-struck": "\\mathbb",
  script: "\\mathcal",
  fraktur: "\\mathfrak",
  "sans-serif": "\\mathsf",
  monospace: "\\mathtt",
};

const STYLES: Readonly<Record<string, string>> = {
  p: "\\mathrm",
  b: "\\mathbf",
  bi: "\\boldsymbol",
};

/** Math italic and the like stand for the plain letter. */
const STYLED_LETTER = /^[\u{1D400}-\u{1D7FF}\u210E]$/u;

const lookup = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

function property(node: XmlElement, group: string, name: string): string | undefined {
  return child(node, group, name)?.attributes["m:val"];
}

function isOn(node: XmlElement, group: string, name: string): boolean {
  const found = child(node, group, name);
  if (!found) return false;
  return !["0", "off", "false"].includes(found.attributes["m:val"] ?? "");
}

function joined(pieces: readonly string[]): string {
  const out: string[] = [];
  let last = "";
  for (const piece of pieces) {
    if (piece === "") continue;
    if (/\\[A-Za-z]+$/u.test(last.slice(-32)) && /^[A-Za-z]/u.test(piece)) out.push(" ");
    out.push(piece);
    last = piece;
  }
  return out.join("");
}

function look(run: XmlElement): string | undefined {
  if (run.name !== "m:r" || child(run, "w:br")) return undefined;
  const nor = isOn(run, "m:rPr", "m:nor");
  return `${nor}|${property(run, "m:rPr", "m:scr")}|${property(run, "m:rPr", "m:sty")}`;
}

function mergedRuns(parts: readonly XmlElement[]): XmlElement[] {
  const groups: { look: string | undefined; runs: XmlElement[] }[] = [];
  for (const part of parts) {
    const own = look(part);
    const last = groups.at(-1);
    if (own !== undefined && last?.look === own) last.runs.push(part);
    else groups.push({ look: own, runs: [part] });
  }
  return groups.map(({ runs }) => {
    const first = runs[0]!;
    if (runs.length === 1) return first;
    const texts = runs.flatMap((run) => elements(run, "m:t"));
    return { ...first, children: [...elements(first, "m:rPr"), ...texts] };
  });
}

function childrenOf(node: XmlElement | undefined, context: Context): string {
  return joined(mergedRuns(elements(node)).map((part) => render(part, context)));
}

function argument(node: XmlElement, name: string, context: Context = {}): string {
  return childrenOf(child(node, name), context);
}

function render(node: XmlElement, context: Context): string {
  if (node.name.endsWith("Pr") || node.name === "w:del" || node.name === "w:moveFrom") return "";
  const renderer = lookup(RENDERERS, node.name);
  if (renderer) return renderer(node, context);
  if (node.name === "mc:AlternateContent") {
    return childrenOf(child(node, "mc:Choice") ?? child(node, "mc:Fallback"), context);
  }
  return childrenOf(node, context);
}

function symbol(char: string, align: boolean): string {
  if (char === "&") return align ? "&" : "\\&";
  const plain = STYLED_LETTER.test(char) ? char.normalize("NFKC") : char;
  return lookup(MATH_TEXT, plain) ?? lookup(GREEK, plain) ?? lookup(SIGNS, plain) ?? plain;
}

function symbols(text: string, align: boolean): string {
  return joined(Array.from(text, (char) => symbol(char, align)));
}

function styled(text: string, math: string, run: XmlElement): string {
  if (!/[\p{L}\p{N}]/u.test(text)) return math;
  const script = lookup(SCRIPTS, property(run, "m:rPr", "m:scr") ?? "");
  const style = property(run, "m:rPr", "m:sty") ?? "";
  const inner = script ? `${script}{${math}}` : math;
  if (style === "p" && (script || !/\p{L}/u.test(text))) return inner;
  const weight = lookup(STYLES, style);
  return weight ? `${weight}{${inner}}` : inner;
}

function namedOperator(text: string, run: XmlElement, context: Context): string | undefined {
  const word = text.trim();
  /** `^\p{L}+$` would overflow the stack on a long run of letters beyond the BMP. */
  if (context.name && word !== "" && !/\P{L}/u.test(word) && !FUNCTIONS.has(word)) {
    return `\\operatorname{${word}}`;
  }
  /** A name typed as one run is the function, as `sin` from LibreOffice. */
  const whole =
    context.name === true ||
    property(run, "m:rPr", "m:sty") === "p" ||
    elements(run, "m:t").length === 1;
  return whole && FUNCTIONS.has(word) ? `\\${word}` : undefined;
}

function mathRun(run: XmlElement, context: Context): string {
  const text = elements(run)
    .filter((part) => part.name === "m:t" || part.name === "w:t")
    .map(textOf)
    .join("");
  if (text === "") return "";
  if (run.name === "w:r" || isOn(run, "m:rPr", "m:nor")) {
    return `\\text{${Array.from(text, (char) => lookup(PLAIN_TEXT, char) ?? char).join("")}}`;
  }
  const operator = namedOperator(text, run, context);
  if (operator) return operator;
  return styled(text, symbols(text, context.align === true), run);
}

function atom(base: string): string {
  const simple =
    /^(?:[A-Za-z0-9]+|\\[A-Za-z]+|.)$/su.test(base) ||
    (base.startsWith("\\left") && /\\right(?:\\[A-Za-z]+|\\?.)$/u.test(base.slice(-16)));
  return simple ? base : `{${base}}`;
}

function fraction(node: XmlElement): string {
  const top = argument(node, "m:num");
  const bottom = argument(node, "m:den");
  const type = property(node, "m:fPr", "m:type");
  if (type === "noBar") return `\\genfrac{}{}{0pt}{}{${top}}{${bottom}}`;
  if (type === "lin" || type === "skw") return `{${top}}/{${bottom}}`;
  return `\\frac{${top}}{${bottom}}`;
}

function scripted(node: XmlElement, context: Context): string {
  const base = atom(argument(node, "m:e", context));
  const sub = child(node, "m:sub");
  const sup = child(node, "m:sup");
  const below = sub ? `_{${childrenOf(sub, {})}}` : "";
  const above = sup ? `^{${childrenOf(sup, {})}}` : "";
  return `${base}${below}${above}`;
}

function preScripted(node: XmlElement): string {
  const sub = argument(node, "m:sub");
  const sup = argument(node, "m:sup");
  const below = sub === "" ? "" : `_{${sub}}`;
  const above = sup === "" ? "" : `^{${sup}}`;
  return joined([`{}${below}${above}`, argument(node, "m:e")]);
}

function radical(node: XmlElement): string {
  const degree = argument(node, "m:deg");
  const hidden = isOn(node, "m:radPr", "m:degHide") || degree === "";
  const inside = argument(node, "m:e");
  if (hidden) return `\\sqrt{${inside}}`;
  return `\\sqrt[${degree.includes("]") ? `{${degree}}` : degree}]{${inside}}`;
}

function placement(node: XmlElement, operator: string): string {
  const where = property(node, "m:naryPr", "m:limLoc");
  const integral = operator.endsWith("int");
  if (integral && where === "undOvr") return "\\limits";
  return !integral && where === "subSup" ? "\\nolimits" : "";
}

function limit(node: XmlElement, name: "sub" | "sup"): string {
  if (isOn(node, "m:naryPr", `m:${name}Hide`)) return "";
  const text = argument(node, `m:${name}`);
  if (text === "") return "";
  return `${name === "sub" ? "_" : "^"}{${text}}`;
}

function nary(node: XmlElement): string {
  const char = property(node, "m:naryPr", "m:chr") ?? "∫";
  const known = lookup(BIG_OPERATORS, char);
  const operator = known ?? `\\mathop{${symbols(char, false)}}\\limits`;
  const place = known ? placement(node, known) : "";
  const limits = limit(node, "sub") + limit(node, "sup");
  const inside = argument(node, "m:e");
  const operand = /^\\[A-Za-z]+$/u.test(inside) ? inside : `{${inside}}`;
  return joined([`${operator}${place}${limits}`, operand]);
}

function delimited(node: XmlElement): string {
  const open = property(node, "m:dPr", "m:begChr") ?? "(";
  const close = property(node, "m:dPr", "m:endChr") ?? ")";
  const separator = property(node, "m:dPr", "m:sepChr") ?? "│";
  const parts = elements(node, "m:e").map((part) => childrenOf(part, {}));
  const left = lookup(DELIMITERS, open);
  const right = lookup(DELIMITERS, close);
  if (left === undefined || right === undefined) {
    const between = symbols(separator, false);
    const inside = parts.flatMap((part, at) => (at === 0 ? [part] : [between, part]));
    return joined([symbols(open, false), ...inside, symbols(close, false)]);
  }
  const bar = lookup(DELIMITERS, separator);
  const middle = bar === undefined ? symbols(separator, false) : ` \\middle${bar} `;
  return `\\left${left} ${parts.join(middle)} \\right${right}`;
}

function functionOf(node: XmlElement): string {
  const name = argument(node, "m:fName", { name: true });
  const inside = argument(node, "m:e");
  if (inside === "") return name;
  return joined([name, inside.startsWith("\\left") ? inside : `{${inside}}`]);
}

function accent(node: XmlElement): string {
  const char = property(node, "m:accPr", "m:chr") ?? "\u0302";
  const inside = argument(node, "m:e");
  if (char === "\u033F") return `\\overline{\\overline{${inside}}}`;
  const command = lookup(ACCENTS, char);
  return command ? `${command}{${inside}}` : `\\overset{${symbols(char, false)}}{${inside}}`;
}

function bar(node: XmlElement): string {
  const command = property(node, "m:barPr", "m:pos") === "top" ? "\\overline" : "\\underline";
  return `${command}{${argument(node, "m:e")}}`;
}

const ABOVE = { mark: "⏞", brace: "\\overbrace", script: "^", set: "\\overset" };
const BELOW = { mark: "⏟", brace: "\\underbrace", script: "_", set: "\\underset" };

function limitPlaced(node: XmlElement, context: Context): string {
  const base = argument(node, "m:e", context);
  const text = argument(node, "m:lim");
  const { mark, brace, script, set } = node.name === "m:limUpp" ? ABOVE : BELOW;
  if (text === mark) return `${brace}{${base}}`;
  const scripts =
    /^\\(?:lim|liminf|limsup|max|min|sup|inf|det|gcd|Pr)$/u.test(base) ||
    base.startsWith(brace) ||
    base.startsWith("\\operatorname");
  return scripts ? `${base}${script}{${text}}` : `${set}{${text}}{${base}}`;
}

function stretched(char: string, top: boolean): string | undefined {
  if (char === "⏞" && top) return "\\overbrace";
  if (char === "⏟" && !top) return "\\underbrace";
  if (char === "→") return top ? "\\overrightarrow" : "\\underrightarrow";
  if (char === "←") return top ? "\\overleftarrow" : "\\underleftarrow";
  return undefined;
}

function groupCharacter(node: XmlElement): string {
  const char = property(node, "m:groupChrPr", "m:chr") ?? "⏟";
  const top = property(node, "m:groupChrPr", "m:pos") === "top";
  const inside = argument(node, "m:e");
  const command = stretched(char, top);
  if (command) return `${command}{${inside}}`;
  return `${top ? "\\overset" : "\\underset"}{${symbols(char, false)}}{${inside}}`;
}

function matrix(node: XmlElement): string {
  const rows = elements(node, "m:mr").map((row) =>
    elements(row, "m:e")
      .map((cell) => childrenOf(cell, {}))
      .join(" & "),
  );
  return `\\begin{matrix} ${rows.join(" \\\\ ")} \\end{matrix}`;
}

function equationArray(node: XmlElement): string {
  const rows = elements(node, "m:e").map((row) => childrenOf(row, { align: true }));
  const environment = rows.some((row) => /(?:^|[^\\])&/u.test(row)) ? "aligned" : "gathered";
  return `\\begin{${environment}} ${rows.join(" \\\\ ")} \\end{${environment}}`;
}

function phantom(node: XmlElement): string {
  const shown = !child(node, "m:phantPr", "m:show") || isOn(node, "m:phantPr", "m:show");
  const inside = argument(node, "m:e");
  return shown ? inside : `\\phantom{${inside}}`;
}

const RENDERERS: Readonly<Record<string, Renderer>> = {
  "m:r": mathRun,
  "w:r": mathRun,
  "m:f": fraction,
  "m:sSup": scripted,
  "m:sSub": scripted,
  "m:sSubSup": scripted,
  "m:sPre": preScripted,
  "m:rad": radical,
  "m:nary": nary,
  "m:d": delimited,
  "m:func": functionOf,
  "m:acc": accent,
  "m:bar": bar,
  "m:limLow": limitPlaced,
  "m:limUpp": limitPlaced,
  "m:groupChr": groupCharacter,
  "m:m": matrix,
  "m:eqArr": equationArray,
  "m:borderBox": (node) => `\\boxed{${argument(node, "m:e")}}`,
  "m:phant": phantom,
};

function understood(node: XmlElement): boolean {
  return elements(node).every((part) => {
    if (part.name.endsWith("Pr")) return true;
    if (part.name.startsWith("m:") && !KNOWN.has(part.name)) return false;
    return understood(part);
  });
}

function characters(node: XmlElement): string {
  if (node.name === "w:del" || node.name === "w:moveFrom") return "";
  if (node.name === "m:t" || node.name === "w:t") return textOf(node);
  return elements(node).map(characters).join("");
}

function linesOf(math: XmlElement): XmlElement[][] {
  const lines: XmlElement[][] = [[]];
  for (const part of elements(math)) {
    lines.at(-1)?.push(part);
    if (part.name === "m:r" && child(part, "w:br")) lines.push([]);
  }
  return lines;
}

/**
 * Reads an equation.
 * @param node - `m:oMath`, or `m:oMathPara` for one on a line of its own
 * @returns {Equation} LaTeX, or only the characters when a part of it is unknown
 */
export function equationOf(node: XmlElement): Equation {
  const display = node.name === "m:oMathPara";
  const shown = display ? { display } : {};
  if (!understood(node)) {
    return { type: "math", text: characters(node).trim(), notation: "text", ...shown };
  }
  const maths = display ? elements(node, "m:oMath") : [node];
  const lines = maths
    .flatMap(linesOf)
    .map((parts) => joined(parts.map((part) => render(part, {}))).trim())
    .filter((line) => line !== "");
  const text =
    lines.length > 1
      ? `\\begin{gathered} ${lines.join(" \\\\ ")} \\end{gathered}`
      : (lines[0] ?? "");
  return { type: "math", text, notation: "latex", ...shown };
}
