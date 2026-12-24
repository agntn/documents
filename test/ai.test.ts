import { describe, expect, it } from "vite-plus/test";
import { documentsAiTools } from "../src/ai.ts";
import { documentsTools } from "../src/tools.ts";
import { sampleBook, tempFile } from "./fixtures/files.ts";

const options = { toolCallId: "call-1", messages: [], context: undefined as never };

describe("the AI SDK tools", () => {
  it("answer under the names MCP uses", async () => {
    expect(Object.keys(documentsAiTools)).toEqual(documentsTools.map((tool) => tool.name));
    const path = tempFile("lamps.epub", sampleBook());
    const answer = await documentsAiTools.documents_read.execute?.({ path }, options);
    expect(answer).toMatchObject({
      format: "epub",
      pages: 2,
      attachments: [{ name: "red.png" }, { name: "blue.png" }],
      text: expect.stringContaining("The first lamp is red.") as unknown,
    });
  });

  it("ask before they write to disk, and only then", () => {
    const asking = Object.entries(documentsAiTools)
      .filter(([, tool]) => tool.needsApproval === true)
      .map(([name]) => name);
    expect(asking).toEqual(["documents_attachments_extract"]);
  });
});
