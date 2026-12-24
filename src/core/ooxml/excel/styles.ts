/** Finds the number format of each cell style. */
import { child, elements, type XmlElement } from "../../xml.ts";
import { compileFormat, type Formatter, textFormat } from "./numbers.ts";

/** ISO dates for the built-in formats whose look the computer's language picks. */
const DATE = "yyyy-mm-dd";
const DATE_TIME = "yyyy-mm-dd hh:mm";

/** The formats a file uses by number without writing them out. */
const BUILTIN: Readonly<Record<number, string>> = {
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  5: '"$"#,##0_);\\("$"#,##0\\)',
  6: '"$"#,##0_);[Red]\\("$"#,##0\\)',
  7: '"$"#,##0.00_);\\("$"#,##0.00\\)',
  8: '"$"#,##0.00_);[Red]\\("$"#,##0.00\\)',
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  12: "# ?/?",
  13: "# ??/??",
  14: DATE,
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: DATE_TIME,
  27: DATE,
  28: DATE,
  29: DATE,
  30: DATE,
  31: DATE,
  32: "hh:mm",
  33: "hh:mm:ss",
  34: "hh:mm",
  35: "hh:mm:ss",
  36: DATE,
  37: "#,##0_);\\(#,##0\\)",
  38: "#,##0_);[Red]\\(#,##0\\)",
  39: "#,##0.00_);\\(#,##0.00\\)",
  40: "#,##0.00_);[Red]\\(#,##0.00\\)",
  41: '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)',
  42: '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)',
  44: '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)',
  45: "mm:ss",
  46: "[h]:mm:ss",
  47: "mm:ss.0",
  48: "##0.0E+0",
  49: "@",
  50: DATE,
  51: DATE,
  52: DATE,
  53: DATE,
  54: DATE,
  55: "hh:mm",
  56: "hh:mm:ss",
  57: DATE,
  58: DATE,
};

/** The number formats of a workbook, each read once. */
export class Styles {
  readonly #date1904: boolean;
  readonly #codes = new Map<string, string>();
  readonly #ids: readonly string[];
  readonly #formatters = new Map<string, Formatter>();
  readonly #texts = new Map<string, readonly (string | undefined)[] | null>();

  /**
   * @param root - `x:styleSheet`, if the workbook has one
   * @param date1904 - Whether dates count from 1904
   */
  constructor(root: XmlElement | undefined, date1904: boolean) {
    this.#date1904 = date1904;
    for (const { attributes } of elements(child(root, "x:numFmts"), "x:numFmt")) {
      this.#codes.set(attributes["numFmtId"] ?? "", attributes["formatCode"] ?? "");
    }
    this.#ids = elements(child(root, "x:cellXfs"), "x:xf").map(
      ({ attributes }) => attributes["numFmtId"] ?? "0",
    );
  }

  /**
   * Tells whether a style shows numbers in the General format.
   * @param style - The `s` of a cell
   * @returns {boolean} True without a number format of its own
   */
  general(style: number): boolean {
    return (this.#ids[style] ?? "0") === "0";
  }

  /**
   * Gives the writer of a cell style.
   * @param style - The `s` of a cell
   * @returns {Formatter} Writes numbers as the style shows them
   */
  formatter(style: number): Formatter {
    const id = this.#ids[style] ?? "0";
    let formatter = this.#formatters.get(id);
    if (!formatter) {
      formatter = compileFormat(this.#code(id), this.#date1904);
      this.#formatters.set(id, formatter);
    }
    return formatter;
  }

  /**
   * Gives what a cell style does with text.
   * @param style - The `s` of a cell
   * @returns {readonly (string | undefined)[] | undefined} Pieces around the text, `undefined`
   * standing for it, or nothing when text shows as it is
   */
  text(style: number): readonly (string | undefined)[] | undefined {
    const id = this.#ids[style] ?? "0";
    let pieces = this.#texts.get(id);
    if (pieces === undefined) {
      pieces = textFormat(this.#code(id)) ?? null;
      this.#texts.set(id, pieces);
    }
    return pieces ?? undefined;
  }

  #code(id: string): string {
    return this.#codes.get(id) ?? BUILTIN[Number(id)] ?? "General";
  }
}
