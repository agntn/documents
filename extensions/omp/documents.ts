/** OMP extension with the document tools. */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { registerOmpTools, type OmpRenderers } from "@agntn/tools/omp";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

import type * as DocumentsTools from "../../dist/tools.d.mts";

const sourceModulePath = fileURLToPath(new URL("../../src/tools.ts", import.meta.url));

/**
 * Both specifiers stay literal: compiled OMP resolves bare imports only where it sees them.
 * @returns {Promise<typeof DocumentsTools>} The definitions, from the source in a checkout
 */
function loadTools(): Promise<typeof DocumentsTools> {
  return (
    existsSync(sourceModulePath) ? import("../../src/tools.ts") : import("../../dist/tools.mjs")
  ) as Promise<typeof DocumentsTools>;
}

/**
 * Registers the document tools; the executors load on the first call.
 * @param pi - OMP extension API
 */
export default async function documentsExtension(pi: ExtensionAPI): Promise<void> {
  pi.setLabel("Documents");
  const { documentsTools, callSummaries } = await loadTools();
  const renderers = Object.fromEntries(
    Object.entries(callSummaries).map(([name, describeCall]): [string, OmpRenderers] => [
      name,
      { describeCall },
    ]),
  );
  registerOmpTools(pi, documentsTools, { renderers });
}
