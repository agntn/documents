import { fileURLToPath } from "node:url";
import { wireSchema } from "@agntn/tools";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vite-plus/test";
import { documentsTools } from "../src/tools.ts";
import { RED, sampleBook, tempFile } from "./fixtures/files.ts";
import { loadPiExtension } from "./fixtures/pi-host.ts";

const extensionPath = fileURLToPath(new URL("../extensions/pi/documents.ts", import.meta.url));

/** A theme that keeps the text, since only the line itself matters here. */
const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Parameters<NonNullable<ToolDefinition["renderCall"]>>[1];

/** One call per summary, and the line Pi draws for it. */
const callLines = [
  ["documents_formats", { name: "odt" }, "List Document Formats odt"],
  ["documents_identify", { path: "/home/ada/scan" }, "Identify Document scan"],
  [
    "documents_metadata_get",
    { path: "/a/b.pdf", password: "secret" },
    "Get Document Metadata b.pdf",
  ],
  ["documents_read", { path: "/a/b.pdf", pages: "3-5" }, "Read Document b.pdf 3-5"],
  ["documents_read", { path: "b.pdf", cursor: "9-000000000000" }, "Read Document b.pdf continued"],
  [
    "documents_attachment_get",
    { path: "/a/b.pdf", name: "c.png" },
    "Show File From Document b.pdf c.png",
  ],
  [
    "documents_attachments_extract",
    { path: "/a/b.pdf", directory: "/tmp/out" },
    "Extract Files From Document b.pdf to /tmp/out",
  ],
] as const;

describe("the Pi extension", () => {
  it("registers every tool under the shared schema", async () => {
    const { tools } = await loadPiExtension(extensionPath);
    expect([...tools.keys()]).toEqual(documentsTools.map((tool) => tool.name));
    for (const tool of documentsTools) {
      expect(tools.get(tool.name)?.parameters).toEqual(wireSchema(tool));
    }
  });

  it("returns the details behind the text and fails a refused call", async () => {
    const host = await loadPiExtension(extensionPath);
    const tool = host.tool("documents_read");
    const run = (args: Readonly<Record<string, unknown>>) =>
      tool.execute("call-1", args, undefined, undefined, host.context);

    await expect(run({ path: tempFile("lamps.epub", sampleBook()) })).resolves.toMatchObject({
      details: { format: "epub", pages: 2, losses: [], attachments: [{ name: "red.png" }, {}] },
    });
    /** Pi records every returned value as a successful call; only a throw fails it. */
    await expect(run({ path: "" })).rejects.toThrow("Invalid arguments at /path");
    await expect(run({ path: "/no/such.pdf" })).rejects.toThrow("does not exist");
  });

  it("shows a picture as a picture", async () => {
    const host = await loadPiExtension(extensionPath);
    const path = tempFile("lamps.epub", sampleBook());
    const { content } = await host
      .tool("documents_attachment_get")
      .execute("call-1", { path, name: "red.png" }, undefined, undefined, host.context);
    expect(content[1]).toEqual({
      type: "image",
      data: Buffer.from(RED).toString("base64"),
      mimeType: "image/png",
    });
  });

  it("sums a call up without the password", async () => {
    const host = await loadPiExtension(extensionPath);
    for (const [name, args, line] of callLines) {
      const drawn = host.tool(name).renderCall?.(args as never, theme, {} as never);
      expect(drawn?.render(200).join("\n").trimEnd()).toBe(line);
    }
  });
});
