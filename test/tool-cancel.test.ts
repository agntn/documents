import { existsSync } from "node:fs";
import { join } from "node:path";
import { invokeTool } from "@agntn/tools";
import { describe, expect, it, vi } from "vite-plus/test";
import { extractTool, readTool } from "../src/tools.ts";
import { sampleBook, tempFile, tempFolder } from "./fixtures/files.ts";

describe("cancelled calls", () => {
  it("never answers a call cancelled during the executor load", async () => {
    const cancel = new AbortController();
    const path = tempFile("lamps.epub", sampleBook());
    const call = invokeTool(readTool, { path }, { signal: cancel.signal });
    cancel.abort();
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
  });

  it("writes nothing once the call is cancelled", async () => {
    const root = tempFolder();
    vi.stubEnv("DOCUMENTS_OUTPUT_DIR", root);
    const cancel = new AbortController();
    const path = tempFile("lamps.epub", sampleBook());
    const call = invokeTool(extractTool, { path, directory: "out" }, { signal: cancel.signal });
    cancel.abort();
    await expect(call).rejects.toThrow();
    vi.unstubAllEnvs();
    expect(existsSync(join(root, "out"))).toBe(false);
  });
});
