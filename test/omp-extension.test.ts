import { wireSchema } from "@agntn/tools";
import type { ExtensionRows, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { describe, expect, it, vi } from "vite-plus/test";

/** Compiled OMP injects no TUI barrel, so loading it has to fail the test. */
vi.mock("@oh-my-pi/pi-coding-agent/tui", () => {
  throw new Error("The OMP host does not inject the TUI barrel");
});

import documentsExtension from "../extensions/omp/documents.ts";
import { documentsTools } from "../src/tools.ts";
import { sampleBook, tempFile } from "./fixtures/files.ts";
import {
  ompTestTheme as theme,
  ompToolContext,
  registerOmpExtension,
} from "./fixtures/omp-host.ts";

/**
 * Draws the call line of a tool.
 * @param tool - The registered tool
 * @param args - The arguments of the call
 * @returns {string} The rows, with the theme's calls written out
 */
function callLine(tool: ToolDefinition, args: Readonly<Record<string, unknown>>): string {
  const rows = tool.renderCall?.(args, { expanded: false, isPartial: false }, theme) as
    | ExtensionRows
    | undefined;
  return rows?.render(200).join("\n").trimEnd() ?? "";
}

/** The call line of each tool: which file, never its password. */
const callLines = [
  ["documents_formats", { name: "odt" }, "odt"],
  ["documents_identify", { path: "/home/ada/scan" }, "scan"],
  ["documents_metadata_get", { path: "/a/b.pdf", password: "secret" }, "b.pdf"],
  ["documents_read", { path: "/a/b.pdf", pages: "3-5" }, "b.pdf 3-5"],
  ["documents_attachment_get", { path: "/a/b.pdf", name: "c.png" }, "b.pdf c.png"],
  ["documents_attachments_extract", { path: "b.pdf", directory: "/tmp/out" }, "b.pdf to /tmp/out"],
] as const;

describe("the OMP extension", () => {
  it("registers every tool under the shared schema and asks before the one that writes", async () => {
    const { tools, labels } = await registerOmpExtension(documentsExtension);
    expect(labels).toEqual(["Documents"]);
    expect([...tools.keys()]).toEqual(documentsTools.map((tool) => tool.name));
    for (const tool of documentsTools) {
      expect(tools.get(tool.name)).toMatchObject({
        approval: tool.name === "documents_attachments_extract" ? "write" : "read",
        label: tool.title,
        parameters: wireSchema(tool),
      });
    }
  });

  it("returns the details behind the text and fails a refused call", async () => {
    const host = await registerOmpExtension(documentsExtension);
    const tool = host.tool("documents_read");
    const run = (args: Readonly<Record<string, unknown>>) =>
      tool.execute("call-1", args, undefined, undefined, ompToolContext);

    await expect(run({ path: tempFile("lamps.epub", sampleBook()) })).resolves.toMatchObject({
      details: { format: "epub", pages: 2, losses: [], attachments: [{ name: "red.png" }, {}] },
    });
    await expect(run({ path: "" })).rejects.toThrow("Invalid arguments at /path");
  });

  /** OMP fills every optional field: 0 for a number, a blank for a text. */
  it("reads a document with placeholders in the optional fields", async () => {
    const host = await registerOmpExtension(documentsExtension);
    const path = tempFile("lamps.epub", sampleBook());
    const answer = await host
      .tool("documents_read")
      .execute("call-1", { path, pages: " ", maxChars: 0 }, undefined, undefined, ompToolContext);
    expect(answer).toMatchObject({ details: { pages: 2 } });
  });

  it.each(callLines)("sums up %s with %o", async (name, args, summary) => {
    const definition = (await registerOmpExtension(documentsExtension)).tool(name);
    expect(callLine(definition, args)).toBe(
      `success(status.done) accent(${definition.label}): muted(${summary})`,
    );
  });

  it("draws a call whose arguments still stream in", async () => {
    const { tools } = await registerOmpExtension(documentsExtension);
    for (const definition of tools.values()) {
      expect(callLine(definition, {})).toContain(`accent(${definition.label})`);
      expect(callLine(definition, {})).not.toContain("undefined");
    }
  });
});
