import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vite-plus/test";
import { documentsTools } from "../src/tools.ts";
import { version } from "../src/version.ts";
import { BLUE, sampleBook, tempFile, tempFolder } from "./fixtures/files.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const switches = new Set([
  "CI",
  "FORCE_COLOR",
  "NO_COLOR",
  "NODE_DISABLE_COLORS",
  "TEST",
  "DOCUMENTS_DIST",
]);
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !switches.has(key))),
  TERM: "xterm-256color",
};

/**
 * Runs the CLI from its source.
 * @param args - Words after the bin
 * @param input - What it reads from stdin
 * @returns {{ code: number | null; stderr: string; stdout: string }} How it ended
 */
function run(
  args: readonly string[],
  input = "",
): { code: number | null; stderr: string; stdout: string } {
  const { status, stderr, stdout } = spawnSync(process.execPath, ["src/cli.ts", ...args], {
    cwd: root,
    encoding: "utf8",
    env,
    input,
  });
  return { code: status, stderr, stdout };
}

/* The first words of a command that opens a file. */
const book = (): string => tempFile("lamps.epub", sampleBook());

describe("the documents CLI", () => {
  it("lists a command per tool, without colors in a pipe", () => {
    const { code, stdout } = run(["--help"]);
    expect(code).toBe(0);
    for (const command of ["formats", "identify", "metadata", "read", "show", "extract", "mcp"]) {
      expect(stdout).toMatch(new RegExp(`^ {2}${command} {2,}\\S`, "mu"));
    }
    expect(stdout).not.toContain("\u001B");
    expect(run(["--version"]).stdout).toBe(`${version}\n`);
  });

  it("prints the text alone and says on stderr what got lost", () => {
    const html =
      '<p>Lamps</p><table><tr><td colspan="2">red</td></tr><tr><td>a</td><td>b</td></tr></table>';
    const path = tempFile("table.html", html);
    const given = run(["read", path]);
    expect(given.code).toBe(0);
    expect(given.stdout).toMatch(/^Lamps\n\n\|/u);
    expect(given.stderr).toBe("lost: 1 merged cell flattened on page 1\n");
    /* A path alone reads it too, and `-` takes the file from stdin. */
    expect(run([path])).toEqual(given);
    expect(run(["read", "-"], html)).toEqual(given);
  });

  it("reads pages as text and marks them when asked", () => {
    const path = book();
    expect(run(["read", path, "--pages", "2", "--as", "text"]).stdout).toBe(
      "Blue\n\nThe second one is blue.\n\n[A blue dot]\n",
    );
    expect(run([path, "--marks"]).stdout).toMatch(/^<!-- chapter 1: Red -->\n/u);
  });

  it("gives the document model as JSON, without the bytes of the files inside", () => {
    const { stdout } = run(["read", book(), "--json"]);
    const { format, metadata, attachments } = JSON.parse(stdout) as {
      readonly format: string;
      readonly metadata: Readonly<Record<string, unknown>>;
      readonly attachments: readonly Readonly<Record<string, unknown>>[];
    };
    expect([format, metadata["title"]]).toEqual(["epub", "Two Lamps"]);
    expect(attachments.map(({ name }) => name)).toEqual(["red.png", "blue.png"]);
    expect(Object.keys(attachments[0]!)).not.toContain("bytes");
  });

  it("writes one file from inside to a pipe, byte for byte", () => {
    const { status, stdout } = spawnSync(
      process.execPath,
      ["src/cli.ts", "show", book(), "blue.png"],
      { cwd: root, env },
    );
    expect(status).toBe(0);
    expect(stdout.equals(BLUE)).toBe(true);
  });

  it("extracts the named files into any folder and replaces none", () => {
    const [path, folder] = [book(), tempFolder()];
    const first = run(["extract", path, "red.png", "-d", folder]);
    expect(first).toMatchObject({ code: 0, stdout: `- ${join(folder, "red.png")} (69 B)\n` });
    writeFileSync(join(folder, "blue.png"), "mine");
    const second = run(["extract", path, "-d", folder]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain("has other files called blue.png");
    expect(readFileSync(join(folder, "blue.png"), "utf8")).toBe("mine");
  });

  it("fails when one file inside is damaged, and still writes the others", () => {
    const path = tempFile("lamps.epub", sampleBook({ damaged: "red.png" }));
    const folder = tempFolder();
    const { code, stderr } = run(["extract", path, "-d", folder]);
    expect(code).toBe(1);
    expect(stderr).toBe(
      `${join(folder, "red.png")}: not written, red.png is damaged inside the file\n`,
    );
    expect(readdirSync(folder)).toEqual(["blue.png"]);
  });

  it("reads what a shell hands over as a pipe with a name", () => {
    const script = '"$0" src/cli.ts read <(cat "$1") --pages 1 --as text';
    const { status, stdout } = spawnSync("bash", ["-c", script, process.execPath, book()], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    expect([status, stdout]).toEqual([0, "Red\n\nThe first lamp is red.\n\n[A red dot]\n"]);
  });

  it("reads past the limit of the tools with a flag", () => {
    const path = book();
    const small = run(["read", path, "--max-bytes", "100"]);
    expect(small.code).toBe(1);
    expect(small.stderr).toMatch(/^the file unpacks to more than 100 bytes, raise --max-bytes/u);
    expect(run(["metadata", path, "--max-bytes", "100000"]).stdout).toContain("Title: Two Lamps");
  });

  it.each([
    [
      ["read", "/no/such.pdf"],
      /^Invalid arguments at <FILE>: "\/no\/such\.pdf" does not exist\n$/u,
    ],
    [["identify"], /FILE/u],
    [["formats", "doc"], /no format "doc", there is pdf/u],
  ])("refuses %o without a stack trace", (args, message) => {
    const { code, stdout, stderr } = run(args);
    expect([code, stdout]).toEqual([1, ""]);
    expect(stderr).toMatch(message);
    expect(stderr).not.toContain("    at ");
  });
});

/**
 * A hook that writes the module URLs the child loaded to a file on exit; stderr would cut them.
 * @param file - Where to write them
 * @returns {string} The hook as a data URL for `--import`
 */
function recordLoads(file: string): string {
  return `data:text/javascript,${encodeURIComponent(`
  import { writeFileSync } from "node:fs";
  import { registerHooks } from "node:module";
  const loaded = [];
  registerHooks({
    load(url, context, nextLoad) {
      loaded.push(url);
      return nextLoad(url, context);
    },
  });
  process.on("exit", () => writeFileSync(${JSON.stringify(file)}, JSON.stringify(loaded)));
`)}`;
}

const initialize = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "documents-test", version: "1.0.0" },
  },
})}\n`;

/**
 * Runs `mcp` from a built bin, answers one initialize request and tells where the server came
 * from. stdin closes after the request, so the server exits on its own.
 * @param base - Package root the bin sits in
 * @param extraEnv - Environment on top of the shared one
 * @returns {{ code: number | null; from: string; name?: string }} The exit code, where the server
 *   came from and its name in the reply
 */
function serve(
  base: string,
  extraEnv: Readonly<Record<string, string>> = {},
): { code: number | null; from: string; name?: string } {
  const record = mkdtempSync(join(tmpdir(), "documents-loaded-"));
  const file = join(record, "loaded.json");
  try {
    const { status, stdout } = spawnSync(
      process.execPath,
      ["--import", recordLoads(file), join(base, "dist/cli.mjs"), "mcp"],
      { encoding: "utf8", env: { ...env, ...extraEnv }, input: initialize, timeout: 20_000 },
    );
    const urls = JSON.parse(readFileSync(file, "utf8")) as string[];
    const source = urls.includes(pathToFileURL(join(base, "src/mcp.ts")).href);
    const name = /"serverInfo":\{"name":"([^"]+)"/u.exec(stdout)?.[1];
    return { code: status, from: source ? "source" : "bundle", name };
  } finally {
    rmSync(record, { recursive: true, force: true });
  }
}

/**
 * Connects a client to the `mcp` command of a built bin.
 * @param base - Package root the bin sits in
 * @param session - The protocol a client opens with and the environment of the server
 * @returns {Promise<Client>} The connected client
 */
async function connect(
  base: string,
  session: {
    readonly mode: "legacy" | { readonly pin: string };
    readonly env?: Readonly<Record<string, string>>;
  },
): Promise<Client> {
  const client = new Client(
    { name: "documents-test", version: "1.0.0" },
    { versionNegotiation: { mode: session.mode } },
  );
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(base, "dist/cli.mjs"), "mcp"],
      env: { ...env, ...session.env },
      stderr: "ignore",
    }),
  );
  return client;
}

/** Both builds of `documents mcp`, each met by a 2026 client and by a 2025 one. */
const sessions = [
  { client: "2026", from: "source", env: {}, mode: { pin: "2026-07-28" }, era: /^2026-07-28$/u },
  {
    client: "2026",
    from: "bundle",
    env: { DOCUMENTS_DIST: "1" },
    mode: { pin: "2026-07-28" },
    era: /^2026-07-28$/u,
  },
  { client: "2025", from: "source", env: {}, mode: "legacy", era: /^2025-/u },
  {
    client: "2025",
    from: "bundle",
    env: { DOCUMENTS_DIST: "1" },
    mode: "legacy",
    era: /^2025-/u,
  },
] as const;

const asked = { name: "documents_formats", arguments: { name: "pdf" } };

/** What every call gets once `src/` changed under the server. */
const refused = {
  isError: true,
  content: [{ text: "src/ changed under this server, restart it to load the new code" }],
};

/** The line of that executor that starts its work, for a copy to put code in front of. */
const firstStep = "  const all = formats()";

/**
 * Serves a checkout copy of the package and hands a client of it to a check.
 * @param check - What to do with the copy and the client
 * @param patches - Rewrites of files under `src/`, keyed by their path there
 */
async function inCheckout(
  check: (
    checkout: string,
    client: Readonly<Pick<Client, "callTool" | "listTools">>,
  ) => Promise<void>,
  patches: Readonly<Record<string, (source: string) => string>> = {},
): Promise<void> {
  const checkout = mkdtempSync(join(tmpdir(), "documents-cli-"));
  try {
    for (const entry of ["dist", "src", "package.json"]) {
      cpSync(join(root, entry), join(checkout, entry), { recursive: true });
    }
    symlinkSync(join(root, "node_modules"), join(checkout, "node_modules"), "dir");
    for (const [file, patch] of Object.entries(patches)) {
      const path = join(checkout, "src", file);
      const source = readFileSync(path, "utf8");
      const patched = patch(source);
      if (patched === source) throw new Error(`the patch of ${file} changed nothing`);
      writeFileSync(path, patched);
    }
    const client = await connect(checkout, { mode: "legacy" });
    try {
      await check(checkout, client);
    } finally {
      await client.close();
    }
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}

describe.skipIf(!existsSync(join(root, "dist/cli.mjs")))("documents mcp from the bin", () => {
  it("serves the live source in a checkout and the bundle on request", () => {
    expect(serve(root)).toEqual({ code: 0, from: "source", name: "documents" });
    expect(serve(root, { DOCUMENTS_DIST: "1" })).toEqual({
      code: 0,
      from: "bundle",
      name: "documents",
    });
  });

  it.each(sessions)(
    "answers a $client client from the $from",
    async ({ env: extra, mode, era }) => {
      const client = await connect(root, { mode, env: extra });
      try {
        expect(client.getNegotiatedProtocolVersion()).toMatch(era);
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name)).toEqual(documentsTools.map((tool) => tool.name));
        const answer = await client.callTool(asked);
        expect(answer.isError).not.toBe(true);
        expect(JSON.stringify(answer.content)).toContain("Extensions: .pdf");
      } finally {
        await client.close();
      }
    },
  );

  it("keeps the bundle when Node is told to strip no types", () => {
    expect(serve(root, { NODE_OPTIONS: "--no-strip-types" })).toMatchObject({
      code: 0,
      from: "bundle",
    });
  });

  it.each(sessions.filter(({ client }) => client === "2026"))(
    "keeps a 2026 session after a bare notification, from the $from",
    ({ env: extra }) => {
      const meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "documents-test", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      };
      const lines = [
        { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } },
        { jsonrpc: "2.0", method: "notifications/roots/list_changed", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { ...asked, _meta: meta } },
      ];
      const { stdout } = spawnSync(process.execPath, [join(root, "dist/cli.mjs"), "mcp"], {
        encoding: "utf8",
        env: { ...env, ...extra },
        input: lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
        timeout: 20_000,
      });
      const replies = stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { readonly id?: unknown });
      expect(replies.find((reply) => reply.id === 2)).toMatchObject({
        result: { resultType: "complete" },
      });
    },
  );

  it("keeps the bundle when the package sits under node_modules", () => {
    /** Node refuses to strip types there, so a copy that ships `src` still takes the bundle. */
    const cache = join(root, "node_modules/.cache");
    mkdirSync(cache, { recursive: true });
    const nested = mkdtempSync(join(cache, "documents-cli-"));
    try {
      for (const entry of ["dist", "src", "package.json"]) {
        cpSync(join(root, entry), join(nested, entry), { recursive: true });
      }
      expect(serve(nested)).toMatchObject({ code: 0, from: "bundle" });
    } finally {
      rmSync(nested, { recursive: true, force: true });
    }
  });

  it("refuses every call after a pull, before the tool runs", async () => {
    await inCheckout(
      async (checkout, client) => {
        await client.listTools();
        writeFileSync(join(checkout, "src/pulled.ts"), "export {};\n");
        for (const call of [asked, { name: "documents_added", arguments: {} }]) {
          expect(await client.callTool(call)).toMatchObject(refused);
        }
        expect(existsSync(join(checkout, "ran"))).toBe(false);
      },
      {
        "tool-operations.ts": (source) =>
          `import { writeFileSync } from "node:fs";\n${source.replace(
            firstStep,
            `  writeFileSync(new URL("../ran", import.meta.url), "");\n${firstStep}`,
          )}`,
      },
    );
  });

  it("refuses after a pull that lands while src/ is still loading", async () => {
    await inCheckout(
      async (_checkout, client) => {
        expect(await client.callTool(asked)).toMatchObject(refused);
      },
      {
        "tool-contract.ts": (source) =>
          `import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("./pulled.ts", import.meta.url), "export {};\\n");\n${source}`,
      },
    );
  });

  /** A lazy import may have read the pulled tree, so even an answer isn't trusted. */
  it("refuses what a call returns once a pull lands while it runs", async () => {
    await inCheckout(
      async (_checkout, client) => {
        expect(await client.callTool(asked)).toMatchObject(refused);
      },
      {
        "tool-operations.ts": (source) =>
          `import { writeFileSync } from "node:fs";\n${source.replace(
            firstStep,
            `  writeFileSync(new URL("./pulled.ts", import.meta.url), "export {};\\n");\n${firstStep}`,
          )}`,
      },
    );
  });
});
