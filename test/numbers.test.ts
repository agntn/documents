import { describe, expect, it } from "vite-plus/test";
import { formatValue } from "../src/core/ooxml/excel/numbers.ts";

/* Expected texts are what LibreOffice gives for the same cells, or Excel where the two differ. */
const shows = (rows: readonly (readonly [number, string, string])[]): void => {
  for (const [value, code, text] of rows) {
    expect(formatValue(value, code), `${value} as ${code}`).toBe(text);
  }
};

describe("formatValue", () => {
  it("writes General within eleven characters", () => {
    shows([
      [1 / 3, "General", "0.333333333"],
      [0.1 + 0.2, "General", "0.3"],
      [123456789012, "General", "1.23457E+11"],
      [-1234567.891234, "General", "-1234567.891"],
      [0.000012345678, "General", "1.23457E-05"],
      [1e-9, "General", "0.000000001"],
      [99999999999.5, "General", "1E+11"],
    ]);
  });

  it("rounds half away from zero on fifteen digits", () => {
    shows([
      [1.005, "0.00", "1.01"],
      [2.5, "0", "3"],
      [-0.001, "0.00", "-0.00"],
      [1e21, "0", "1000000000000000000000"],
    ]);
  });

  it("places digits, commas, percent and literals", () => {
    shows([
      [5551234, "000-0000", "555-1234"],
      [1234567, '0.0,,"M"', "1.2M"],
      [1234567, "#,##0,", "1,235"],
      [5, "0,000", "0,005"],
      [0.5, "#.##", ".5"],
      [1, "0.##", "1."],
      [0.1234, "0.00%", "12.34%"],
      [1234.5, "#,##0.00 [$zł-415]", "1,234.50 zł"],
      [1234.5, "$#,##0.00", "$1,234.50"],
      [5, '0 "km"', "5 km"],
    ]);
  });

  it("follows sections, colors, conditions and accounting padding", () => {
    shows([
      [-5, "$#,##0", "-$5"],
      [-5, "0_);(0)", "(5)"],
      [-1234, "#,##0;[Red]-#,##0", "-1,234"],
      [0, '#,##0.00;(#,##0.00);"-"', "-"],
      [150, '[>=100]"big";"small"', "big"],
      [-5, '[<0]"neg "0;0', "neg 5"],
      [-5000, '[>=1000]#,##0,"K";[<=-1000]-#,##0,"K";0', "-5K"],
      [0, '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)', " $-   "],
      [5, ";;;", ""],
      [-7.5, "@", "-7.5"],
    ]);
  });

  it("writes scientific and fraction formats", () => {
    shows([
      [12345, "0.00E+00", "1.23E+04"],
      [-12345, "##0.0E+0", "-12.3E+3"],
      [0.00012345, "##0.0E+0", "123.5E-6"],
      [0.3, "# ?/?", " 2/7"],
      [3.14159, "# ??/??", "3 14/99"],
      [0.375, "# ?/8", " 3/8"],
      [5, "# ?/?", "5    "],
    ]);
  });

  it("shows dates and times, minutes told apart from months", () => {
    shows([
      [45000.75, "yyyy-mm-dd", "2023-03-15"],
      [45000.75, "d/m/yy h:mm", "15/3/23 18:00"],
      [45000.75, "dddd, mmmm d, yyyy", "Wednesday, March 15, 2023"],
      [45000.4383, "h:mm:ss AM/PM", "10:31:09 AM"],
      [1.5, "[h]:mm:ss", "36:00:00"],
      [1.5, "[mm]:ss", "2160:00"],
      [0.0012345, "mm:ss.000", "01:46.661"],
      [45000.5, "[$-409]d\\-mmm\\-yy;@", "15-Mar-23"],
      [45000.3, "[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy", "2023-03-15"],
    ]);
  });

  it("keeps the calendar day until midnight when the format hides the time", () => {
    shows([
      [45000.999998, "dddd, mmmm d, yyyy", "Wednesday, March 15, 2023"],
      [45001, "yyyy-mm-dd", "2023-03-16"],
      [59.999998, "yyyy-mm-dd", "1900-02-28"],
      [60.999998, "yyyy-mm-dd", "1900-02-29"],
      [2958465.999998, "yyyy-mm-dd", "9999-12-31"],
      [1.999998, "[h]:mm:ss", "48:00:00"],
    ]);
    expect(formatValue(0.999998, "yyyy-mm-dd", true)).toBe("1904-01-01");
  });

  it("keeps Excel's 1900 leap day and counts 1904 workbooks", () => {
    shows([
      [60, "yyyy-mm-dd dddd", "1900-02-29 Wednesday"],
      [61, "yyyy-mm-dd dddd", "1900-03-01 Thursday"],
    ]);
    expect(formatValue(0, "yyyy-mm-dd", true)).toBe("1904-01-01");
  });

  it("names months and days in the language of the locale id", () => {
    shows([
      [45519, "[$-415]d mmmm yyyy", "15 sierpnia 2024"],
      [45519, "[$-415]mmmm", "sierpień"],
      [45519, "[$-pl-PL]dddd", "czwartek"],
      [45519, "[$-407]mmmm", "August"],
      [45519, "[$-C0A]d mmmm", "15 agosto"],
      [45519, "[$-9999]d mmmm", "15 August"],
    ]);
  });

  it("shortens a month to letters where the language would give a number", () => {
    shows([
      [45307, "[$-427]d mmm yyyy", "16 sau 2024"],
      [45307, "[$-402]d mmm yyyy", "16 яну 2024"],
    ]);
  });

  it("gives the plain number for a code or a date it can't write", () => {
    shows([
      [5.5, '0.00;"x', "5.5"],
      [5.5, "[h", "5.5"],
      [5.5, "0 yyyy", "5.5"],
      [-1, "yyyy-mm-dd", "-1"],
      [5.5, "0".repeat(100_000), "5.5"],
      [5.5, "0;0;0;0;0", "5.5"],
    ]);
  });
});
