import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { build } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";
import { sampleBook, tempFile } from "./fixtures/files.ts";
import { ompToolContext, registerOmpExtension } from "./fixtures/omp-host.ts";
import { loadPiExtension } from "./fixtures/pi-host.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  readonly version: string;
  readonly files: readonly string[];
  readonly dependencies: Readonly<Record<string, string>>;
  readonly exports: Readonly<Record<string, unknown>>;
};

const READER = ["inspect", "read"];

/** What each entry exports at runtime. */
const ENTRIES: Readonly<Record<string, readonly string[]>> = {
  "@agntn/documents": [
    "DocumentError",
    "DocumentFormat",
    "EncryptedError",
    "InvalidOptionError",
    "LimitError",
    "MalformedError",
    "UnsupportedFormatError",
    "create",
    "formats",
    "has",
    "identify",
    "info",
    "inspect",
    "read",
    "register",
    "toMarkdown",
    "toText",
    "version",
  ],
  "@agntn/documents/ai": ["documentsAiTools"],
  "@agntn/documents/docx": READER,
  "@agntn/documents/epub": READER,
  "@agntn/documents/html": READER,
  "@agntn/documents/mcp": ["createMcpServer"],
  "@agntn/documents/odp": READER,
  "@agntn/documents/ods": READER,
  "@agntn/documents/odt": READER,
  "@agntn/documents/pdf": READER,
  "@agntn/documents/pptx": READER,
  "@agntn/documents/rtf": READER,
  "@agntn/documents/xlsx": READER,
};

/** Static and dynamic import specifiers in the built ESM. */
const IMPORT_SPECIFIER = /(?<![\w:.])(?:from|import)\s*\(?\s*["']([^"']+)["']/gu;

/** Package part of a bare specifier, `@scope/name` or `name`; relative paths do not match. */
const PACKAGE_NAME = /^(?:@[^/.][^/]*\/)?[^/.][^/]*/u;

/**
 * Collects the bare specifiers a built entry reaches through relative imports.
 * @param entry - Built file to start from
 * @returns {Set<string>} The specifiers
 */
function reachedFrom(entry: string): Set<string> {
  const specifiers = new Set<string>();
  const visited = new Set<string>();
  const walk = (file: string): void => {
    if (visited.has(file)) return;
    visited.add(file);
    for (const [, specifier = ""] of readFileSync(file, "utf8").matchAll(IMPORT_SPECIFIER)) {
      if (specifier.startsWith(".")) walk(resolve(dirname(file), specifier));
      else specifiers.add(specifier);
    }
  };
  walk(entry);
  return specifiers;
}

describe("the built package", () => {
  it("lists an entry for every export", () => {
    const names = Object.keys(manifest.exports).map((path) =>
      path === "." ? "@agntn/documents" : `@agntn/documents${path.slice(1)}`,
    );
    expect(names.toSorted()).toEqual(Object.keys(ENTRIES).toSorted());
  });

  it.each(Object.entries(ENTRIES))(
    "exports exactly the documented names from %s",
    async (name, exported) => {
      const entry = (await import(name)) as Readonly<Record<string, unknown>>;
      expect(Object.keys(entry).toSorted()).toEqual([...exported].toSorted());
    },
  );

  it("carries its own version", async () => {
    const { version } = await import("@agntn/documents");
    expect(version).toBe(manifest.version);
  });

  it("declares exactly the packages the built files import", () => {
    const dist = join(root, "dist");
    const files = readdirSync(dist, { recursive: true, encoding: "utf8" }).filter((file) =>
      /\.m[jt]s$/u.test(file),
    );
    const names = files
      .flatMap((file) => [...readFileSync(join(dist, file), "utf8").matchAll(IMPORT_SPECIFIER)])
      .flatMap(([, specifier = ""]) => PACKAGE_NAME.exec(specifier)?.[0] ?? [])
      .filter((name) => !name.startsWith("node:"));
    expect(new Set(names)).toEqual(new Set(Object.keys(manifest.dependencies)));
  });

  it("runs the library in a browser, so no entry reaches a Node module", () => {
    const reached = reachedFrom(fileURLToPath(import.meta.resolve("@agntn/documents")));
    expect(reached.size).toBeGreaterThan(1);
    expect([...reached].filter((specifier) => specifier.startsWith("node:"))).toEqual([]);
  });

  /** The bundler drops comments, so the license of the glyph list travels in a file. */
  it("ships the license of the glyph list it contains", () => {
    expect(manifest.files).toContain("licenses");
    const notice = readFileSync(join(root, "licenses/adobe-glyph-list.txt"), "utf8");
    expect(notice).toContain("Copyright 2002, 2010, 2015 Adobe Systems Incorporated");
    expect(notice).toContain("END OF TERMS AND CONDITIONS");
  });
});

/** What an app gets for one import: the packages in its first download, and our files there. */
interface FirstLoad {
  readonly packages: readonly string[];
  readonly files: readonly string[];
}

/**
 * Builds an app that imports one export and tells what it has to download before it runs.
 * @param name - Export the app imports and logs
 * @param from - Entry the export comes from
 * @returns {Promise<FirstLoad>} What the entry chunk and everything it imports statically hold
 */
async function firstLoad(name: string, from: string): Promise<FirstLoad> {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "entry",
        enforce: "pre",
        resolveId: (id) => (id === "entry" ? "\0entry" : null),
        load: (id) =>
          id === "\0entry" ? `import { ${name} } from "${from}"; console.log(${name});` : null,
      },
    ],
    build: { write: false, minify: false, rollupOptions: { input: "entry" } },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const chunks = outputs.flatMap((output) =>
    "output" in output ? output.output.filter((one) => one.type === "chunk") : [],
  );
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk] as const));
  const reached = new Set(chunks.filter((chunk) => chunk.isEntry));
  for (const chunk of reached) {
    for (const file of chunk.imports) {
      const next = byName.get(file);
      if (next) reached.add(next);
    }
  }
  const modules = [...reached].flatMap((chunk) => chunk.moduleIds);
  const packages = modules.flatMap(
    (id) => /^.*\/node_modules\/(@agntn\/[^/]+)\//u.exec(id)?.[1] ?? [],
  );
  const files = modules.flatMap((id) => /\/dist\/_chunks\/([^/]+)\.mjs$/u.exec(id)?.[1] ?? []);
  return { packages: [...new Set(packages)].toSorted(), files };
}

describe("an app importing one export", () => {
  it.each([
    ["docx", ["@agntn/compressions", "@agntn/hashes"]],
    ["html", ["@agntn/encodings"]],
    ["pdf", ["@agntn/ciphers", "@agntn/compressions", "@agntn/hashes"]],
    ["xlsx", ["@agntn/compressions", "@agntn/hashes"]],
  ])("downloads only what %s needs", async (format, packages) => {
    const load = await firstLoad("read", `@agntn/documents/${format}`);
    expect(load.packages).toEqual(expect.arrayContaining(packages));
    expect(load.files).toContain(format);
    const others = ["docx", "pdf", "pptx", "xlsx"].filter((other) => other !== format);
    expect(load.files.filter((file) => others.includes(file))).toEqual([]);
  });

  it("downloads no reader before the first document", async () => {
    const { files } = await firstLoad("read", "@agntn/documents");
    expect(files).toContain("zip");
    const readers = ["docx", "epub", "html", "odp", "ods", "odt", "pdf", "pptx", "rtf", "xlsx"];
    expect(files.filter((file) => readers.includes(file))).toEqual([]);
  });
});

describe("the extensions with only the files npm ships", () => {
  /**
   * Copies what npm ships next to the installed dependencies and hands the copy to a check.
   * @param check - What to do with the copy
   */
  const withPackage = async (check: (copy: string) => Promise<void>): Promise<void> => {
    const copy = mkdtempSync(join(tmpdir(), "documents-files-"));
    try {
      for (const entry of [...manifest.files, "package.json"]) {
        cpSync(join(root, entry), join(copy, entry), { recursive: true });
      }
      symlinkSync(join(root, "node_modules"), join(copy, "node_modules"), "dir");
      await check(copy);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  };
  const name = "documents_read";
  const args = (): { path: string } => ({ path: tempFile("lamps.epub", sampleBook()) });
  const answer = { details: { format: "epub", pages: 2 } };

  it("runs a tool in Pi", async () => {
    await withPackage(async (copy) => {
      const host = await loadPiExtension(join(copy, "extensions/pi/documents.ts"));
      await expect(
        host.tool(name).execute("packed", args(), undefined, undefined, host.context),
      ).resolves.toMatchObject(answer);
    });
  });

  it("runs a tool in OMP", async () => {
    await withPackage(async (copy) => {
      const url = pathToFileURL(join(copy, "extensions/omp/documents.ts")).href;
      const extension = (await import(/* @vite-ignore */ url)) as {
        readonly default: (pi: ExtensionAPI) => Promise<void>;
      };
      const host = await registerOmpExtension(extension.default);
      await expect(
        host.tool(name).execute("packed", args(), undefined, undefined, ompToolContext),
      ).resolves.toMatchObject(answer);
    });
  });
});
