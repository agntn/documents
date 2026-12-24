/** `@agntn/documents/ai`: the same tools MCP, Pi, OMP and the CLI read, for the Vercel AI SDK. */

import { toAiTools, type AiTools } from "@agntn/tools/ai";
import { documentsTools } from "./tools.ts";

/** Every document tool under its MCP name. Its executor loads on the first call. */
export const documentsAiTools: AiTools<typeof documentsTools> =
  /* @__PURE__ */ toAiTools(documentsTools);
