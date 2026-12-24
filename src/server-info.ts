import type { McpServerInfo } from "@agntn/tools/mcp";
import { version } from "./version.ts";

/** What an MCP client shows next to the server. */
export const serverInfo = {
  name: "documents",
  version,
  description:
    "Files in, Markdown out: PDF, Word, Excel, PowerPoint, OpenDocument, EPUB, RTF and HTML. Every answer starts with what didn't make it. Nothing leaves the machine, and a scan stays a picture.",
} satisfies McpServerInfo;
