/** Pi extension with the document tools. */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { registerPiTools, type PiRenderers } from "@agntn/tools/pi";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import type * as DocumentsTools from "../../dist/tools.d.mts";

const sourceModuleUrl = new URL("../../src/tools.ts", import.meta.url);
const distributionModuleUrl = new URL("../../dist/tools.mjs", import.meta.url);

/**
 * Loads the tool definitions, from the source in a checkout and the build in the package.
 * @returns {Promise<typeof DocumentsTools>} The definitions
 */
function loadTools(): Promise<typeof DocumentsTools> {
  return import(
    existsSync(fileURLToPath(sourceModuleUrl)) ? sourceModuleUrl.href : distributionModuleUrl.href
  ) as Promise<typeof DocumentsTools>;
}

/**
 * Registers the document tools; the executors load on the first call.
 * @param pi - Pi extension API
 */
export default async function documentsExtension(pi: ExtensionAPI): Promise<void> {
  const { documentsTools, callSummaries } = await loadTools();
  const renderers = Object.fromEntries(
    Object.entries(callSummaries).map(([name, describeCall]): [string, PiRenderers] => [
      name,
      { describeCall },
    ]),
  );
  registerPiTools(pi, documentsTools, { renderers, Text });
}
