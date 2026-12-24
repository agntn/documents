import { describe, expect, it } from "vite-plus/test";

import { blockText } from "../src/core/inline.ts";
import { inspect, read } from "../src/odp.ts";
import { odp } from "./fixtures/odf.ts";

/* A text frame at a place, with the role of a placeholder when given. */
function frame(text: string, { x = 1, y = 1, role = "" } = {}): string {
  const kind = role === "" ? "" : ` presentation:class="${role}"`;
  return `<draw:frame${kind} svg:x="${x}cm" svg:y="${y}cm" svg:width="4cm" svg:height="2cm">
    <draw:text-box><text:p>${text}</text:p></draw:text-box></draw:frame>`;
}

function page(shapes: string, attributes = ""): string {
  return `<draw:page${attributes}>${shapes}</draw:page>`;
}

describe("odp", () => {
  it("reads the title first, then shapes row by row from the top", () => {
    const slide = page(
      frame("below", { y: 10 }) +
        frame("right", { x: 8, y: 4 }) +
        `<draw:g>${frame("left", { x: 1, y: 4.2 })}</draw:g>` +
        frame("Title", { y: 12, role: "title" }),
    );
    const [first] = read(odp(slide)).pages;
    expect(first!.blocks[0]).toEqual({
      type: "heading",
      level: 1,
      content: [{ type: "text", text: "Title" }],
    });
    expect(blockText(first!.blocks)).toBe("Title\nleft\nright\nbelow");
  });

  it("keeps speaker notes, hidden slides and titles of every slide", () => {
    const automatic = `<style:style style:name="h" style:family="drawing-page">
      <style:drawing-page-properties presentation:visibility="hidden"/></style:style>`;
    const notes = `<presentation:notes><draw:page-thumbnail/>${frame("say this", { role: "notes" })}
      ${frame("7", { role: "page-number" })}</presentation:notes>`;
    const bytes = odp(
      page(frame("One", { role: "title" }) + notes) +
        page(frame("Two", { role: "title" }), ' draw:style-name="h"'),
      { automatic },
    );
    const document = read(bytes);
    expect(blockText(document.pages[0]!.speakerNotes ?? [])).toBe("say this");
    expect(document.pages[1]!.hidden).toBe(true);
    expect(inspect(bytes).outline).toEqual([
      { title: "One", level: 1, page: 1 },
      { title: "Two", level: 1, page: 2 },
    ]);
  });

  it("names slides the same whether they are read, skipped or inspected", () => {
    const grouped = page(`<draw:g>${frame("Grouped", { role: "title" })}</draw:g>`);
    const prompt = page(
      `<draw:frame presentation:class="title" presentation:placeholder="true">
        <draw:text-box><text:p>Click to add title</text:p></draw:text-box></draw:frame>`,
    );
    const shaped = page(
      `<draw:custom-shape presentation:class="title"><text:p>Shape title</text:p></draw:custom-shape>`,
    );
    const bytes = odp(grouped + prompt + shaped);
    const outline = [
      { title: "Grouped", level: 1, page: 1 },
      { title: "Shape title", level: 1, page: 3 },
    ];
    expect(read(bytes).outline).toEqual(outline);
    expect(read(bytes, { pages: "2" }).outline).toEqual(outline);
    expect(inspect(bytes).outline).toEqual(outline);
  });

  it("links a picture where it stands, by a wrapping link or a click action", () => {
    const image = (desc: string, extra = "", y = 1): string =>
      `<draw:frame svg:x="1cm" svg:y="${y}cm" svg:width="2cm" svg:height="2cm">
        <draw:image xlink:href="Pictures/a.png"/>${extra}<svg:desc>${desc}</svg:desc></draw:frame>`;
    const click = `<office:event-listeners><presentation:event-listener presentation:action="show"
      xlink:href="https://click.test/"/></office:event-listeners>`;
    const slide = page(
      frame("below", { y: 9 }) +
        `<draw:a xlink:href="https://wrap.test/">${image("first")}</draw:a>` +
        image("second", click, 4),
    );
    const document = read(odp(slide, { extra: { "Pictures/a.png": "png" } }));
    expect(document.pages[0]!.blocks).toMatchObject([
      { content: [{ type: "link", href: "https://wrap.test/", content: [{ alt: "first" }] }] },
      { content: [{ type: "link", href: "https://click.test/", content: [{ alt: "second" }] }] },
      { content: [{ text: "below" }] },
    ]);
  });

  it("leaves out header and footer frames, saying so when they held words", () => {
    const slide = page(frame("body") + frame("Confidential", { role: "footer" }));
    const document = read(odp(slide));
    expect(blockText(document.pages[0]!.blocks)).toBe("body");
    expect(document.losses.map((loss) => loss.kind)).toEqual(["running-header"]);
  });

  it("numbers the lists of one text box as one, as Impress shows them", () => {
    const automatic = `<text:list-style style:name="L">
      <text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/></text:list-style>`;
    const list = (text: string): string =>
      `<text:list text:style-name="L"><text:list-item><text:p>${text}</text:p></text:list-item></text:list>`;
    const slide = page(
      `<draw:frame><draw:text-box>${list("a")}${list("b")}</draw:text-box></draw:frame>`,
    );
    const [block, ...rest] = read(odp(slide, { automatic })).pages[0]!.blocks;
    expect(block).toMatchObject({ type: "list", items: [{}, {}] });
    expect(rest).toEqual([]);
  });

  it("counts through a whole text box, a bullet starting over", () => {
    const automatic = `<text:list-style style:name="L">
      <text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/></text:list-style>
      <text:list-style style:name="B"><text:list-level-style-bullet text:level="1" text:bullet-char="*"/></text:list-style>`;
    const list = (text: string, style = "L"): string =>
      `<text:list text:style-name="${style}"><text:list-item><text:p>${text}</text:p></text:list-item></text:list>`;
    const box = `${list("a")}<text:p>note</text:p>${list("b")}${list("x", "B")}${list("c")}`;
    const slide = page(`<draw:frame><draw:text-box>${box}</draw:text-box></draw:frame>`);
    const blocks = read(odp(slide, { automatic })).pages[0]!.blocks;
    expect(blocks).toMatchObject([
      { type: "list" },
      { type: "paragraph" },
      { type: "list", start: 2 },
      { type: "list", ordered: false },
      { type: "list" },
    ]);
    expect(blocks[4]).not.toHaveProperty("start");
  });

  it("keeps a comment in a title out of the outline", () => {
    const title = `Second<office:annotation><text:p>c</text:p></office:annotation>`;
    expect(inspect(odp(page(frame(title, { role: "title" })))).outline).toEqual([
      { title: "Second", level: 1, page: 1 },
    ]);
  });

  it("reads tables and reports video, comments at the end of the slide", () => {
    const table = `<draw:frame><table:table><table:table-row><table:table-cell><text:p>c</text:p></table:table-cell>
      </table:table-row></table:table><draw:image xlink:href="Pictures/preview.svm"/></draw:frame>`;
    const video = `<draw:frame><draw:plugin xlink:href="../movie.mp4"/></draw:frame>`;
    const comment = `<office:annotation><dc:creator>E</dc:creator><text:p>note</text:p></office:annotation>`;
    const document = read(odp(page(comment + table + video)));
    expect(document.pages[0]!.blocks).toMatchObject([
      { type: "table" },
      { type: "paragraph", content: [{ type: "note" }] },
    ]);
    expect(document.losses.map((loss) => loss.kind)).toEqual(["media"]);
  });
});
