/** Writes presentation MathML, as web pages, books and OpenDocument use it, as LaTeX. */
import { elements, textOf, type XmlElement, type XmlNode } from "./xml.ts";

/** LaTeX for one element, or nothing when it has no LaTeX form. */
type Written = string | undefined;

function commands(words: string): Readonly<Record<string, string>> {
  const list = words.split(" ");
  const pairs: [string, string][] = [];
  for (let at = 0; at + 1 < list.length; at += 2) pairs.push([list[at]!, `\\${list[at + 1]!}`]);
  return Object.fromEntries(pairs);
}

/** Greek letters and their commands. */
export const GREEK: Readonly<Record<string, string>> = commands(
  "α alpha β beta γ gamma δ delta ε varepsilon ϵ epsilon ζ zeta η eta θ theta ϑ vartheta " +
    "ι iota κ kappa λ lambda μ mu µ mu ν nu ξ xi π pi ϖ varpi ρ rho ϱ varrho σ sigma " +
    "ς varsigma τ tau υ upsilon φ varphi ϕ phi χ chi ψ psi ω omega Γ Gamma Δ Delta ∆ Delta " +
    "Θ Theta Λ Lambda Ξ Xi Π Pi Σ Sigma Υ Upsilon Φ Phi Ψ Psi Ω Omega",
);

/** Operators, relations, arrows and other signs LaTeX has a command for. */
export const SIGNS: Readonly<Record<string, string>> = {
  ...commands(
    "± pm ∓ mp × times ÷ div ⋅ cdot · cdot ∗ ast ∘ circ ∙ bullet ⊕ oplus ⊗ otimes ⊙ odot " +
      "∪ cup ∩ cap ∨ vee ∧ wedge ¬ neg ∖ setminus ≤ leq ≥ geq ≠ neq ≈ approx ≡ equiv ∼ sim " +
      "≃ simeq ≅ cong ∝ propto ≪ ll ≫ gg ≺ prec ≻ succ ∈ in ∉ notin ∋ ni ⊂ subset " +
      "⊃ supset ⊆ subseteq ⊇ supseteq ⊥ perp ∥ parallel ∣ mid → to ← leftarrow " +
      "↔ leftrightarrow ⇒ Rightarrow ⇐ Leftarrow ⇔ Leftrightarrow ↦ mapsto ↑ uparrow " +
      "↓ downarrow ⟶ longrightarrow ⟵ longleftarrow ⟹ Longrightarrow ⟺ Longleftrightarrow " +
      "∞ infty ∂ partial ∇ nabla ∀ forall ∃ exists ∄ nexists ∅ emptyset ∑ sum ∏ prod " +
      "∐ coprod ∫ int ∬ iint ∭ iiint ∮ oint ⋃ bigcup ⋂ bigcap ⋁ bigvee ⋀ bigwedge " +
      "⨁ bigoplus ⨂ bigotimes ⨀ bigodot √ surd ∠ angle △ triangle … ldots ⋯ cdots ⋮ vdots " +
      "⋱ ddots ℏ hbar ℓ ell ℜ Re ℑ Im ℵ aleph ⟨ langle ⟩ rangle ⌊ lfloor ⌋ rfloor " +
      "⌈ lceil ⌉ rceil",
  ),
  "‖": "\\|",
};

/** Characters that need more than a command in math mode. */
export const MATH_TEXT: Readonly<Record<string, string>> = {
  "\\": "\\backslash ",
  "{": "\\{",
  "}": "\\}",
  $: "\\$",
  "&": "\\&",
  "#": "\\#",
  "%": "\\%",
  _: "\\_",
  "^": "\\text{\\textasciicircum}",
  "~": "\\sim ",
  "−": "-",
  "\u2013": "-",
  "′": "'",
  "″": "''",
  "‴": "'''",
  "°": "^{\\circ}",
  ℝ: "\\mathbb{R}",
  ℕ: "\\mathbb{N}",
  ℤ: "\\mathbb{Z}",
  ℚ: "\\mathbb{Q}",
  ℂ: "\\mathbb{C}",
  "\u00A0": "~",
  "\u2009": "\\,",
  "\u2003": "\\quad ",
  "\u205F": "\\:",
  "\u200B": "",
  "\u2061": "",
  "\u2062": "",
  "\u2063": "",
  "\u2064": "",
};

/** Characters `\text{}` needs written another way. */
export const PLAIN_TEXT: Readonly<Record<string, string>> = {
  "\\": "\\textbackslash{}",
  "{": "\\{",
  "}": "\\}",
  $: "\\$",
  "&": "\\&",
  "#": "\\#",
  "%": "\\%",
  _: "\\_",
  "^": "\\textasciicircum{}",
  "~": "\\textasciitilde{}",
};

/** Function names LaTeX sets upright by their own command. */
export const FUNCTIONS: ReadonlySet<string> = new Set(
  (
    "arccos arcsin arctan arg cos cosh cot coth csc deg det dim exp gcd hom inf ker lg lim " +
    "liminf limsup ln log max min Pr sec sin sinh sup tan tanh"
  ).split(" "),
);

/** Operators whose limits stand under and over them. */
const LIMITS = new Set("∑ ∏ ∐ ∫ ∬ ∭ ∮ ⋃ ⋂ ⋁ ⋀ ⨁ ⨂ ⨀ lim max min sup inf".split(" "));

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
  "‖": "\\|",
  "∥": "\\|",
  "⌊": "\\lfloor ",
  "⌋": "\\rfloor ",
  "⌈": "\\lceil ",
  "⌉": "\\rceil ",
  "⟨": "\\langle ",
  "⟩": "\\rangle ",
  "〈": "\\langle ",
  "〉": "\\rangle ",
};

/** Matrix environment for the pair of fences around a table. */
const MATRICES: Readonly<Record<string, string>> = {
  "()": "pmatrix",
  "[]": "bmatrix",
  "{}": "Bmatrix",
  "||": "vmatrix",
  "‖‖": "Vmatrix",
  "∥∥": "Vmatrix",
  "{": "cases",
};

/** Accents above, short and stretched. */
const OVER: Readonly<Record<string, readonly [string, string]>> = {
  "¯": ["\\bar", "\\overline"],
  "‾": ["\\bar", "\\overline"],
  "―": ["\\bar", "\\overline"],
  "^": ["\\hat", "\\widehat"],
  ˆ: ["\\hat", "\\widehat"],
  "~": ["\\tilde", "\\widetilde"],
  "˜": ["\\tilde", "\\widetilde"],
  "∼": ["\\tilde", "\\widetilde"],
  "→": ["\\vec", "\\overrightarrow"],
  "⃗": ["\\vec", "\\overrightarrow"],
  "⇀": ["\\vec", "\\overrightarrow"],
  "←": ["\\overleftarrow", "\\overleftarrow"],
  "↔": ["\\overleftrightarrow", "\\overleftrightarrow"],
  "˙": ["\\dot", "\\dot"],
  ".": ["\\dot", "\\dot"],
  "¨": ["\\ddot", "\\ddot"],
  ˇ: ["\\check", "\\check"],
  "˘": ["\\breve", "\\breve"],
  "´": ["\\acute", "\\acute"],
  "`": ["\\grave", "\\grave"],
  "⏞": ["\\overbrace", "\\overbrace"],
  "︷": ["\\overbrace", "\\overbrace"],
};

/** Marks below. */
const UNDER: Readonly<Record<string, string>> = {
  _: "\\underline",
  "̲": "\\underline",
  "¯": "\\underline",
  "‾": "\\underline",
  "―": "\\underline",
  "→": "\\underrightarrow",
  "←": "\\underleftarrow",
  "⏟": "\\underbrace",
  "︸": "\\underbrace",
};

/** Ways `menclose` draws around its content, by notation. */
const ENCLOSURES: Readonly<Record<string, string>> = {
  box: "\\boxed",
  roundedbox: "\\boxed",
  circle: "\\boxed",
  top: "\\overline",
  bottom: "\\underline",
  radical: "\\sqrt",
  updiagonalstrike: "\\cancel",
  downdiagonalstrike: "\\bcancel",
  horizontalstrike: "\\hcancel",
};

const VARIANTS: Readonly<Record<string, string>> = {
  normal: "\\mathrm",
  bold: "\\mathbf",
  "bold-italic": "\\boldsymbol",
  "double-struck": "\\mathbb",
  script: "\\mathcal",
  "bold-script": "\\mathcal",
  fraktur: "\\mathfrak",
  "sans-serif": "\\mathsf",
  monospace: "\\mathtt",
};

/** Elements that only group or style what they hold. */
const GROUPS = new Set(["math", "mrow", "mstyle", "mpadded", "mtd"]);

const RENDERERS: Readonly<Record<string, (node: XmlElement) => Written>> = {
  mi: identifier,
  mn: (node) => styled(node, symbols(token(node))),
  mo: operator,
  mtext: (node) => text(token(node)),
  ms: (node) => text(`"${token(node)}"`),
  mspace: space,
  mfrac: fraction,
  msqrt: (node) => wrapped("\\sqrt", rowOf(node.children)),
  mroot: root,
  msub: (node) => scripts(node, "_"),
  msup: (node) => scripts(node, "^"),
  msubsup: (node) => scripts(node, "_^"),
  mmultiscripts: multiscripts,
  munder: (node) => underOver(node, "under"),
  mover: (node) => underOver(node, "over"),
  munderover: (node) => underOver(node, "both"),
  mfenced: fenced,
  mtable: (node) => matrix(node, "matrix"),
  menclose: enclosed,
  mphantom: (node) => wrapped("\\phantom", rowOf(node.children)),
  maction: action,
  semantics: semantic,
};

/**
 * Writes one `math` element as LaTeX. A TeX annotation inside `semantics` wins.
 * @param math - The element, its names without a prefix
 * @returns {string | undefined} LaTeX, or nothing for a structure without one
 */
export function latexOf(math: XmlElement): string | undefined {
  const annotation = texOf(wholeSemantics(math));
  if (annotation !== undefined) return annotation;
  const tex = rowOf(math.children)
    ?.replaceAll(/(\\[A-Za-z]+) (?![A-Za-z])/gu, "$1")
    .trim();
  return tex === "" ? undefined : tex;
}

function wholeSemantics(math: XmlElement): XmlElement | undefined {
  let at = math;
  for (;;) {
    const inside = elements(at);
    const [only] = inside;
    if (inside.length !== 1 || !only) return undefined;
    if (only.name === "semantics") return only;
    if (!GROUPS.has(only.name)) return undefined;
    at = only;
  }
}

function texOf(semantics: XmlElement | undefined): string | undefined {
  const annotation = elements(semantics, "annotation").find((node) =>
    /^(?:application\/)?(?:x-)?(?:la)?tex$/iu.test(node.attributes["encoding"] ?? ""),
  );
  const tex = annotation && textOf(annotation).trim();
  return tex === "" ? undefined : tex;
}

function render(node: XmlElement): Written {
  if (GROUPS.has(node.name)) return rowOf(node.children);
  return Object.hasOwn(RENDERERS, node.name) ? RENDERERS[node.name]!(node) : undefined;
}

function rowOf(nodes: readonly XmlNode[]): Written {
  const parts: XmlElement[] = [];
  for (const node of nodes) {
    if (typeof node !== "string") parts.push(node);
    else if (node.trim() !== "") return undefined;
  }
  const fenced = fencedTable(parts);
  if (fenced) return fenced.tex;
  return joined(parts);
}

function joined(parts: readonly XmlElement[]): Written {
  let tex = "";
  for (const part of parts) {
    const written = render(part);
    if (written === undefined) return undefined;
    tex += written;
  }
  return tex;
}

function fenceText(node: XmlElement | undefined): string | undefined {
  return node?.name === "mo" ? token(node) : undefined;
}

function fencedTable(parts: readonly XmlElement[]): { readonly tex: Written } | undefined {
  const [open, table, close] = parts;
  if (parts.length < 2 || parts.length > 3 || table?.name !== "mtable") return undefined;
  const pair = `${fenceText(open) ?? "?"}${close ? (fenceText(close) ?? "?") : ""}`;
  return Object.hasOwn(MATRICES, pair) ? { tex: matrix(table, MATRICES[pair]!) } : undefined;
}

function token(node: XmlElement): string {
  return textOf(node)
    .replaceAll(/[ \t\n\r]+/gu, " ")
    .replaceAll(/^ | $/gu, "");
}

function symbol(char: string): string {
  if (Object.hasOwn(MATH_TEXT, char)) return MATH_TEXT[char]!;
  if (Object.hasOwn(GREEK, char)) return `${GREEK[char]!} `;
  return Object.hasOwn(SIGNS, char) ? `${SIGNS[char]!} ` : char;
}

function symbols(characters: string): string {
  let tex = "";
  for (const char of characters) tex += symbol(char);
  return tex;
}

function text(characters: string): string {
  let tex = "";
  for (const char of characters) {
    tex += Object.hasOwn(PLAIN_TEXT, char) ? PLAIN_TEXT[char]! : char;
  }
  return tex === "" ? "" : `\\text{${tex}}`;
}

function styled(node: XmlElement, tex: string): string {
  const variant = node.attributes["mathvariant"] ?? "";
  return Object.hasOwn(VARIANTS, variant) ? `${VARIANTS[variant]!}{${tex}}` : tex;
}

function identifier(node: XmlElement): string {
  const name = token(node);
  if (FUNCTIONS.has(name)) return `\\${name} `;
  const tex = symbols(name);
  if (Array.from(name).length < 2) return styled(node, tex);
  return node.attributes["mathvariant"] === undefined ? `\\mathrm{${tex}}` : styled(node, tex);
}

function operator(node: XmlElement): string {
  const name = token(node);
  if (FUNCTIONS.has(name)) return `\\${name} `;
  return /^\p{L}{2,}$/u.test(name) ? `\\operatorname{${name}}` : symbols(name);
}

function space(node: XmlElement): string {
  if (node.attributes["linebreak"] === "newline") return "\\\\ ";
  const width = node.attributes["width"] ?? "0";
  return Number.parseFloat(width) === 0 ? "" : "\\ ";
}

function wrapped(command: string, content: Written): Written {
  return content === undefined ? undefined : `${command}{${content}}`;
}

function parts(node: XmlElement, count: number): readonly string[] | undefined {
  const inside = elements(node);
  if (inside.length !== count) return undefined;
  const written: string[] = [];
  for (const part of inside) {
    const tex = render(part);
    if (tex === undefined) return undefined;
    written.push(tex);
  }
  return written;
}

function fraction(node: XmlElement): Written {
  const [numerator, denominator] = parts(node, 2) ?? [];
  if (denominator === undefined) return undefined;
  if (Number.parseFloat(node.attributes["linethickness"] ?? "1") === 0) {
    return `{${numerator} \\atop ${denominator}}`;
  }
  if (node.attributes["bevelled"] === "true") return `{${numerator}}/{${denominator}}`;
  return `\\frac{${numerator}}{${denominator}}`;
}

function root(node: XmlElement): Written {
  const [base, index] = parts(node, 2) ?? [];
  return index === undefined ? undefined : `\\sqrt[{${index}}]{${base}}`;
}

function isAtom(node: XmlElement): boolean {
  if (node.name === "mrow" || node.name === "mstyle") {
    const inside = elements(node);
    return inside.length === 1 && isAtom(inside[0]!);
  }
  if (node.name === "mn") return true;
  if (node.name !== "mi" && node.name !== "mo") return false;
  const name = token(node);
  return Array.from(name).length === 1 || FUNCTIONS.has(name);
}

function base(node: XmlElement, tex: string): string {
  return isAtom(node) && tex !== "" ? tex : `{${tex}}`;
}

function superscript(tex: string): string {
  return /^'+$/u.test(tex) ? tex : `^{${tex}}`;
}

function scripts(node: XmlElement, marks: "_" | "^" | "_^"): Written {
  const written = parts(node, marks.length + 1);
  if (!written) return undefined;
  const [first, second, third] = written as readonly [string, string, string?];
  const head = base(elements(node)[0]!, first);
  if (marks === "^") return head + superscript(second);
  return third === undefined ? `${head}_{${second}}` : `${head}_{${second}}${superscript(third)}`;
}

function script(node: XmlElement | undefined): Written {
  return !node || node.name === "none" ? "" : render(node);
}

function pairs(scripts: readonly XmlElement[], before: string): Written {
  let tex = before;
  for (let at = 0; at < scripts.length; at += 2) {
    const low = script(scripts[at]);
    const high = script(scripts[at + 1]);
    if (low === undefined || high === undefined) return undefined;
    tex += `${at > 0 ? "{}" : ""}${low && `_{${low}}`}${high && superscript(high)}`;
  }
  return tex;
}

function multiscripts(node: XmlElement): Written {
  const [first, ...rest] = elements(node);
  const tex = first && render(first);
  if (first === undefined || tex === undefined) return undefined;
  const split = rest.findIndex((part) => part.name === "mprescripts");
  const after = split === -1 ? rest : rest.slice(0, split);
  const before = split === -1 ? "" : pairs(rest.slice(split + 1), "{}");
  if (before === undefined) return undefined;
  return pairs(after, `${before}${base(first, tex)}`);
}

function sole(node: XmlElement | undefined): string {
  if (!node) return "";
  if (node.name === "mrow" || node.name === "mstyle") {
    const inside = elements(node);
    return inside.length === 1 ? sole(inside[0]) : "";
  }
  return node.name === "mo" || node.name === "mi" ? token(node) : "";
}

function isBraced(node: XmlElement): boolean {
  if (node.name !== "mover" && node.name !== "munder") return false;
  return /^[⏞⏟︷︸]$/u.test(sole(elements(node)[1]));
}

function accented(node: XmlElement, tex: string, mark: XmlElement): Written {
  const accent = sole(mark);
  if (Object.hasOwn(OVER, accent)) {
    return `${OVER[accent]![isAtom(node) ? 0 : 1]}{${tex}}`;
  }
  const over = render(mark);
  return over === undefined ? undefined : `\\overset{${over}}{${tex}}`;
}

function marked(tex: string, mark: XmlElement): Written {
  const accent = sole(mark);
  if (Object.hasOwn(UNDER, accent)) return `${UNDER[accent]!}{${tex}}`;
  const under = render(mark);
  return under === undefined ? undefined : `\\underset{${under}}{${tex}}`;
}

interface Marks {
  readonly lower: XmlElement | undefined;
  readonly upper: XmlElement | undefined;
}

function underOver(node: XmlElement, side: "under" | "over" | "both"): Written {
  const [first, ...marks] = elements(node);
  if (!first || marks.length !== (side === "both" ? 2 : 1)) return undefined;
  const tex = render(first);
  if (tex === undefined) return undefined;
  const lower = side === "over" ? undefined : marks[0];
  const upper = side === "under" ? undefined : marks.at(-1);
  if (hasLimits(first)) return limited(base(first, tex), lower, upper);
  return stacked(first, tex, { lower, upper });
}

function stacked(node: XmlElement, tex: string, { lower, upper }: Marks): Written {
  const over = upper ? accented(node, tex, upper) : tex;
  return lower && over !== undefined ? marked(over, lower) : over;
}

function hasLimits(node: XmlElement): boolean {
  return LIMITS.has(sole(node)) || node.attributes["movablelimits"] === "true" || isBraced(node);
}

function limited(
  head: string,
  lower: XmlElement | undefined,
  upper: XmlElement | undefined,
): Written {
  const low = lower ? render(lower) : "";
  const high = upper ? render(upper) : "";
  if (low === undefined || high === undefined) return undefined;
  return `${head}${low && `_{${low}}`}${high && superscript(high)}`;
}

function fenced(node: XmlElement): Written {
  const open = node.attributes["open"] ?? "(";
  const close = node.attributes["close"] ?? ")";
  const inside = elements(node);
  const [only] = inside;
  const pair = `${open}${close}`;
  if (inside.length === 1 && only?.name === "mtable" && Object.hasOwn(MATRICES, pair)) {
    return matrix(only, MATRICES[pair]!);
  }
  const content = separated(
    inside,
    Array.from((node.attributes["separators"] ?? ",").replaceAll(" ", "")),
  );
  return content === undefined ? undefined : fences(open, content, close);
}

function separated(nodes: readonly XmlElement[], separators: readonly string[]): Written {
  let tex = "";
  for (const [at, part] of nodes.entries()) {
    const written = render(part);
    if (written === undefined) return undefined;
    if (at > 0) tex += symbols(separators[Math.min(at, separators.length) - 1] ?? "");
    tex += written;
  }
  return tex;
}

function fences(open: string, content: string, close: string): string {
  if (!Object.hasOwn(DELIMITERS, open) || !Object.hasOwn(DELIMITERS, close)) {
    return `${symbols(open)}${content}${symbols(close)}`;
  }
  return `\\left${DELIMITERS[open]!}${content}\\right${DELIMITERS[close]!}`;
}

function tableRow(node: XmlElement): Written {
  if (node.name !== "mtr" && node.name !== "mlabeledtr") return undefined;
  const cells = elements(node).slice(node.name === "mlabeledtr" ? 1 : 0);
  let tex = "";
  for (const [at, cell] of cells.entries()) {
    const written = render(cell);
    if (written === undefined) return undefined;
    tex += at === 0 ? written : ` & ${written}`;
  }
  return tex;
}

function matrix(node: XmlElement, environment: string): Written {
  let tex = "";
  for (const [at, part] of elements(node).entries()) {
    const written = tableRow(part);
    if (written === undefined) return undefined;
    tex += at === 0 ? written : ` \\\\ ${written}`;
  }
  return `\\begin{${environment}} ${tex} \\end{${environment}}`;
}

function enclosed(node: XmlElement): Written {
  const content = rowOf(node.children);
  if (content === undefined) return undefined;
  const notations = (node.attributes["notation"] ?? "longdiv").split(/\s+/u);
  if (notations.includes("longdiv")) return `\\overline{){${content}}}`;
  return notations.reduce(
    (tex, notation) =>
      Object.hasOwn(ENCLOSURES, notation) ? `${ENCLOSURES[notation]!}{${tex}}` : tex,
    content,
  );
}

function action(node: XmlElement): Written {
  const inside = elements(node);
  const chosen = inside[Number(node.attributes["selection"] ?? 1) - 1] ?? inside[0];
  return chosen ? render(chosen) : undefined;
}

function semantic(node: XmlElement): Written {
  const [first] = elements(node);
  return texOf(node) ?? (first ? render(first) : undefined);
}
