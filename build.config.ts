import { defineBuildConfig } from "obuild/config";

/** One subpath per format, so a caller that reads only DOCX loads no PDF code. */
export const formatEntries = [
  "docx",
  "epub",
  "html",
  "odp",
  "ods",
  "odt",
  "pdf",
  "pptx",
  "rtf",
  "xlsx",
] as const;

export default defineBuildConfig({
  entries: [
    {
      /** One bundle, so every entry shares the registry and the document that was read last. */
      type: "bundle",
      input: [
        "./src/index.ts",
        "./src/cli.ts",
        "./src/ai.ts",
        "./src/mcp.ts",
        "./src/tools.ts",
        ...formatEntries.map((name) => `./src/${name}.ts`),
      ],
      /** No maps: the JS ones point at the wrong lines, the d.ts ones at a src/ we don't ship. */
      dts: { sourcemap: false },
    },
  ],
});
