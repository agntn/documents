/**
 * The commands as a shell wants them: the text alone on stdout with the losses on stderr, files from
 * stdin, bytes to a pipe, any folder to write to. Each takes the place of the tool command with its
 * name.
 */

import { defineTool, lazy, Type, type TObject, type TProperties } from "@agntn/tools";
import { extractTool, readTool } from "./tools.ts";

const loadOperations = /* @__PURE__ */ lazy(() => import("./cli-operations.ts"));

function closed<T extends TProperties>(properties: T): TObject<T> {
  return Type.Object(properties, { additionalProperties: false });
}

const file = Type.String({ minLength: 1, description: "File, or - for stdin" });
const opening = {
  password: Type.Optional(Type.String({ description: "Password of an encrypted PDF" })),
  maxBytes: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: "Most bytes the file may unpack to (default 268435456)",
    }),
  ),
};
const { pages, as } = readTool.input.properties;

export const readCommandSchema = closed({
  file,
  pages,
  as,
  marks: Type.Optional(Type.Boolean({ description: "Put a mark in front of every page" })),
  running: Type.Optional(
    Type.Boolean({ description: "Add the running header and footer once, at the end" }),
  ),
  ...opening,
});

const readCommand = defineTool({
  name: "documents_read",
  title: "Read Document",
  description: "Read a document as Markdown or text, with what got lost on stderr",
  effect: "read",
  input: readCommandSchema,
  cli: { command: "read", positional: ["file"], plain: ["file"], verbatim: true },
  execute: async (input, { signal }) => (await loadOperations(signal)).readCommand(input),
});

export const metadataCommandSchema = closed({ file, ...opening });

const metadataCommand = defineTool({
  name: "documents_metadata_get",
  title: "Get Document Metadata",
  description: "Title, authors, dates, page count and table of contents",
  effect: "read",
  input: metadataCommandSchema,
  cli: { command: "metadata", positional: ["file"], plain: ["file"] },
  execute: async (input, { signal }) => (await loadOperations(signal)).metadataCommand(input),
});

export const identifyCommandSchema = closed({ file });

const identifyCommand = defineTool({
  name: "documents_identify",
  title: "Identify Document",
  description: "What a file is, told from its bytes",
  effect: "read",
  input: identifyCommandSchema,
  cli: { command: "identify", positional: ["file"], plain: ["file"] },
  execute: async (input, { signal }) => (await loadOperations(signal)).identifyCommand(input),
});

export const showCommandSchema = closed({
  file,
  name: Type.String({ minLength: 1, description: "Name of the file inside, as extract lists it" }),
  ...opening,
});

const showCommand = defineTool({
  name: "documents_attachment_get",
  title: "Show File From Document",
  description: "Write one file from inside a document to stdout",
  effect: "read",
  input: showCommandSchema,
  cli: { command: "show", positional: ["file", "name"], plain: ["file"], json: false },
  execute: async (input, { signal }) => (await loadOperations(signal)).showCommand(input),
});

const extractCommandSchema = closed({
  file,
  names: extractTool.input.properties.names,
  directory: Type.Optional(
    Type.String({ minLength: 1, description: "Folder to write to (default: this one)" }),
  ),
  pages,
  ...opening,
});

const extractCommand = defineTool({
  name: "documents_attachments_extract",
  title: "Extract Files From Document",
  description: "Write the files inside a document to a folder, all or the named ones",
  effect: "write",
  idempotent: true,
  input: extractCommandSchema,
  cli: {
    command: "extract",
    positional: ["file"],
    rest: "names",
    plain: ["file"],
    short: { directory: "d" },
  },
  execute: async (input, { signal }) => (await loadOperations(signal)).extractCommand(input),
});

/** The commands that replace the generated ones. */
export const cliCommands = [
  readCommand,
  metadataCommand,
  identifyCommand,
  showCommand,
  extractCommand,
];
