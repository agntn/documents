import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMcpServer } from "../src/mcp.ts";
import { documentsTools } from "../src/tools.ts";
import { version } from "../src/version.ts";

async function connected(): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client({ name: "documents-test", version: "1.0.0" });
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe("the MCP server", () => {
  it("lists every tool offline, and only one that writes", async () => {
    const client = await connected();
    expect(client.getServerVersion()).toMatchObject({ name: "documents", version });
    const { tools } = await client.listTools();
    expect(tools.map(({ name, annotations }) => [name, annotations?.readOnlyHint])).toEqual([
      ["documents_formats", true],
      ["documents_identify", true],
      ["documents_metadata_get", true],
      ["documents_read", true],
      ["documents_attachment_get", true],
      ["documents_attachments_extract", false],
    ]);
    for (const { annotations, title, inputSchema } of tools) {
      expect(annotations).toMatchObject({ title, openWorldHint: false });
      expect(inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  /* An MCP client sees the descriptions alone, so what they name has to exist. */
  it("names no tool outside its own list and warns that a password stays in the transcript", async () => {
    const own = new Set<string>(documentsTools.map((tool) => tool.name));
    const { tools } = await (await connected()).listTools();
    const named = JSON.stringify(documentsTools).match(/\b[a-z]+_[a-z]+(?:_[a-z]+)*\b/gu) ?? [];
    expect(named.filter((name) => !own.has(name))).toEqual([]);
    const passwords = tools.flatMap(
      ({ inputSchema }) => inputSchema.properties?.["password"] ?? [],
    );
    expect(passwords).toHaveLength(4);
    for (const field of passwords) {
      expect(JSON.stringify(field)).toContain("It enters the transcript");
    }
  });

  it("names the argument it refuses and the ones it takes", async () => {
    const client = await connected();
    const typo = await client.callTool({
      name: "documents_read",
      arguments: { path: "/a.pdf", page: "3" },
    });
    expect(typo.isError).toBe(true);
    expect(JSON.stringify(typo.content)).toMatch(/unknown property.*page.*pages/u);
  });
});
