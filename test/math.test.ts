import { describe, expect, it } from "vite-plus/test";
import { equationOf } from "../src/core/ooxml/math.ts";
import { OFFICE_PREFIXES } from "../src/core/ooxml/package.ts";
import { parseXml } from "../src/core/xml.ts";

const MATH = "http://schemas.openxmlformats.org/officeDocument/2006/math";

function equation(body: string, root = "m:oMath") {
  const node = parseXml(`<${root} xmlns:m="${MATH}">${body}</${root}>`, OFFICE_PREFIXES);
  return equationOf(node!);
}

function latex(body: string): string {
  return equation(body).text;
}

/* A run of math characters. */
function run(text: string, properties = ""): string {
  return `<m:r>${properties && `<m:rPr>${properties}</m:rPr>`}<m:t xml:space="preserve">${text}</m:t></m:r>`;
}

const e = (body: string): string => `<m:e>${body}</m:e>`;

describe("equationOf", () => {
  it("writes fractions, scripts and pre-scripts", () => {
    const fraction = `<m:f><m:num>${run("a")}</m:num><m:den>${run("b+1")}</m:den></m:f>`;
    const power = `<m:sSup>${e(fraction)}<m:sup>${run("2")}</m:sup></m:sSup>`;
    const isotope = `<m:sPre><m:sub>${run("2")}</m:sub><m:sup>${run("4")}</m:sup>${e(run("He"))}</m:sPre>`;
    expect(latex(power + isotope)).toBe("{\\frac{a}{b+1}}^{2}{}_{2}^{4}He");
  });

  it("writes a root with its degree only when it shows one", () => {
    const cube = `<m:rad><m:deg>${run("3")}</m:deg>${e(run("x"))}</m:rad>`;
    const square = `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/>${e(run("y"))}</m:rad>`;
    expect(latex(cube + square)).toBe("\\sqrt[3]{x}\\sqrt{y}");
  });

  it("puts the limits of a sum on the operator", () => {
    const sum = `<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:sub>${run("i=1")}</m:sub><m:sup>${run("n")}</m:sup>${e(run("i"))}</m:nary>`;
    expect(latex(sum)).toBe("\\sum_{i=1}^{n}{i}");
  });

  it("pairs brackets, a missing one as an invisible one", () => {
    const cases = `<m:d><m:dPr><m:begChr m:val="{"/><m:endChr m:val=""/></m:dPr>${e(run("x"))}</m:d>`;
    const two = `<m:d>${e(run("a"))}${e(run("b"))}</m:d>`;
    expect(latex(cases + two)).toBe("\\left\\{ x \\right.\\left( a \\middle| b \\right)");
  });

  it("names functions, typed letter by letter or not", () => {
    const sine = `<m:func><m:fName>${run("s")}${run("i")}${run("n")}</m:fName>${e(run("x"))}</m:func>`;
    const limit = `<m:func><m:fName><m:limLow>${e(run("lim"))}<m:lim>${run("x→0")}</m:lim></m:limLow></m:fName>${e(run("x"))}</m:func>`;
    expect(latex(sine + limit)).toBe("\\sin{x}\\lim_{x\\to0}{x}");
  });

  it("names a function of millions of letters outside the BMP", () => {
    const name = "𝑎".repeat(7_000_000);
    const long = `<m:func><m:fName>${run(name)}</m:fName>${e(run("x"))}</m:func>`;
    expect(latex(long)).toContain("\\operatorname{");
  });

  it("writes accents, bars and braces", () => {
    const hat = `<m:acc>${e(run("y"))}</m:acc>`;
    const vector = `<m:acc><m:accPr><m:chr m:val="\u20D7"/></m:accPr>${e(run("v"))}</m:acc>`;
    const over = `<m:bar><m:barPr><m:pos m:val="top"/></m:barPr>${e(run("z"))}</m:bar>`;
    const brace = `<m:groupChr>${e(run("n"))}</m:groupChr>`;
    expect(latex(hat + vector + over + brace)).toBe("\\hat{y}\\vec{v}\\overline{z}\\underbrace{n}");
  });

  it("lays out matrices and aligned equation arrays", () => {
    const row = (a: string, b: string) => `<m:mr>${e(run(a))}${e(run(b))}</m:mr>`;
    const matrix = `<m:m>${row("a", "b")}${row("c", "d")}</m:m>`;
    const array = `<m:eqArr>${e(run("x&amp;=1"))}${e(run("y&amp;=2"))}</m:eqArr>`;
    expect(latex(matrix + array)).toBe(
      "\\begin{matrix} a & b \\\\ c & d \\end{matrix}\\begin{aligned} x&=1 \\\\ y&=2 \\end{aligned}",
    );
  });

  it("escapes what LaTeX would read as commands", () => {
    const normal = run("50% of $ {x}", "<m:nor/>");
    expect(latex(`${run("a_b#\\")}${normal}`)).toBe(
      "a\\_b\\#\\backslash \\text{50\\% of \\$ \\{x\\}}",
    );
  });

  it("keeps only the characters when a structure is unknown", () => {
    const unknown = `${run("a")}<m:mystery>${e(run("b"))}</m:mystery>`;
    expect(equation(unknown)).toEqual({ type: "math", text: "ab", notation: "text" });
  });

  it("marks a math paragraph as displayed and puts each of its lines in one environment", () => {
    const lines = `<m:oMath>${run("a=1")}</m:oMath><m:oMath>${run("b=2")}</m:oMath>`;
    expect(equation(lines, "m:oMathPara")).toEqual({
      type: "math",
      text: "\\begin{gathered} a=1 \\\\ b=2 \\end{gathered}",
      notation: "latex",
      display: true,
    });
  });

  it("survives nesting as deep as the XML reader allows", () => {
    const deep = `${"<m:box><m:e>".repeat(400)}${run("x")}${"</m:e></m:box>".repeat(400)}`;
    expect(latex(deep)).toBe("x");
  });
});
