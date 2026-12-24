import { describe, expect, it } from "vite-plus/test";
import { latexOf } from "../src/core/mathml.ts";
import { parseXml } from "../src/core/xml.ts";

function latex(markup: string): string | undefined {
  return latexOf(parseXml(`<math>${markup}</math>`)!);
}

describe("mathml", () => {
  it("writes fractions, roots and scripts", () => {
    expect(
      latex(
        "<mfrac><mrow><mo>−</mo><mi>b</mi></mrow><mrow><mn>2</mn><mi>a</mi></mrow></mfrac><msqrt><msup><mi>x</mi><mn>2</mn></msup></msqrt><msubsup><mi>y</mi><mn>0</mn><mo>′</mo></msubsup>",
      ),
    ).toBe("\\frac{-b}{2a}\\sqrt{x^{2}}y_{0}'");
  });

  it("separates commands from the letters after them", () => {
    expect(latex("<mi>α</mi><mi>x</mi><mo>≤</mo><mi>sin</mi><mi>θ</mi>")).toBe(
      "\\alpha x\\leq\\sin\\theta",
    );
  });

  it("puts limits under and over large operators, accents on the rest", () => {
    expect(
      latex(
        "<munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>n</mi></munderover>",
      ),
    ).toBe("\\sum_{i=1}^{n}");
    expect(
      latex(
        "<mover><mi>x</mi><mo>¯</mo></mover><mover><mrow><mi>a</mi><mi>b</mi></mrow><mo>→</mo></mover>",
      ),
    ).toBe("\\bar{x}\\overrightarrow{ab}");
  });

  it("writes a fenced table as a matrix", () => {
    const table =
      "<mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>0</mn></mtd></mtr><mtr><mtd><mn>0</mn></mtd><mtd><mn>1</mn></mtd></mtr></mtable>";
    expect(latex(`<mrow><mo>[</mo>${table}<mo>]</mo></mrow>`)).toBe(
      "\\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}",
    );
    expect(latex(`<mfenced open="{" close="">${table}</mfenced>`)).toBe(
      "\\begin{cases} 1 & 0 \\\\ 0 & 1 \\end{cases}",
    );
  });

  it("escapes characters LaTeX would read as commands", () => {
    expect(latex("<mtext>50% of $x_1</mtext><mo>{</mo>")).toBe("\\text{50\\% of \\$x\\_1}\\{");
  });

  it("takes a TeX annotation over the markup", () => {
    expect(
      latex(
        '<semantics><mrow><mi>y</mi></mrow><annotation encoding="application/x-tex">\\gamma</annotation></semantics>',
      ),
    ).toBe("\\gamma");
  });

  it("gives nothing for a structure it can't write", () => {
    expect(latex("<mrow><mi>x</mi><mstack/></mrow>")).toBeUndefined();
    expect(latex("<mfrac><mi>x</mi></mfrac>")).toBeUndefined();
    expect(latex("")).toBeUndefined();
  });
});
