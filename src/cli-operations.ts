/** What the commands of `cli-commands.ts` do, loaded on their first call. */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sanitizeText, type Static, type ToolResult } from "@agntn/tools";
import type {
  identifyCommandSchema,
  metadataCommandSchema,
  readCommandSchema,
  showCommandSchema,
} from "./cli-commands.ts";
import { DocumentError, InvalidOptionError, LimitError } from "./core/errors.ts";
import type { ReadOptions } from "./core/format.ts";
import { toMarkdown } from "./core/markdown.ts";
import type { Attachment, Document, Loss } from "./core/model.ts";
import { inspect, read } from "./core/read.ts";
import { toText } from "./core/text.ts";
import { openSource, refusal, type Source } from "./files.ts";
import {
  type ExtractDetails,
  identifySource,
  type IdentifyDetails,
  type MetadataDetails,
  metadataAnswer,
  writeAttachments,
} from "./tool-operations.ts";

/** Settings the commands share. */
interface Opening {
  readonly pages?: string | undefined;
  readonly password?: string | undefined;
  readonly maxBytes?: number | undefined;
}

/**
 * Opens the file argument.
 * @param file - A path, or `-` for stdin
 * @returns {Promise<Source>} Its bytes
 */
async function sourceOf(file: string): Promise<Source> {
  if (file !== "-") return openSource(file, { argument: "file", most: Infinity, pipes: true });
  return { name: "stdin", bytes: new Uint8Array(readFileSync(0)) };
}

function optionsOf({ pages, password, maxBytes }: Opening): ReadOptions {
  return {
    ...(pages !== undefined && { pages }),
    ...(password !== undefined && { password }),
    ...(maxBytes !== undefined && { maxBytes }),
  };
}

/**
 * Names the flag where the library names its option.
 * @param error - What the reader threw
 * @returns {unknown} What to print
 */
function explained(error: unknown): unknown {
  if (error instanceof InvalidOptionError) {
    return refusal(error.option, error.message.slice(error.option.length + 2));
  }
  if (error instanceof LimitError) {
    return new DocumentError(error.message.replace("raise maxBytes", "raise --max-bytes"));
  }
  return error;
}

async function open(file: string, opening: Opening): Promise<Document> {
  const { bytes } = await sourceOf(file);
  return read(bytes, optionsOf(opening)).catch((error: unknown) => {
    throw explained(error);
  });
}

/** A document as JSON holds it: files inside without their bytes. */
type PlainDocument = Omit<Document, "attachments" | "losses"> & {
  readonly attachments: readonly Omit<Attachment, "bytes">[];
  readonly losses: readonly Loss[];
};

/**
 * Prints a document. What got lost goes to stderr, so a pipe gets the text and nothing else.
 * @param input - The command line
 * @returns {Promise<ToolResult<PlainDocument>>} The text, and the document model for `--json`
 */
export async function readCommand(
  input: Readonly<Static<typeof readCommandSchema>>,
): Promise<ToolResult<PlainDocument>> {
  const document = await open(input.file, input);
  const render = input.as === "text" ? toText : toMarkdown;
  const { text, losses } = render(document, {
    pageMarks: input.marks === true,
    running: input.running === true,
  });
  for (const { message } of losses) process.stderr.write(`${sanitizeText(`lost: ${message}`)}\n`);
  /** A terminal obeys what a pipe only passes on. */
  const shown = process.stdout.isTTY ? sanitizeText(text) : text;
  const attachments = document.attachments.map(({ bytes: _bytes, ...rest }) => rest);
  return {
    content: text === "" ? [] : [{ type: "text", text: shown }],
    details: { ...document, attachments, losses },
  };
}

/**
 * Prints what a document says about itself.
 * @param input - The command line
 * @returns {Promise<ToolResult<MetadataDetails>>} Metadata and table of contents
 */
export async function metadataCommand(
  input: Readonly<Static<typeof metadataCommandSchema>>,
): Promise<ToolResult<MetadataDetails>> {
  const source = await sourceOf(input.file);
  const found = await inspect(source.bytes, optionsOf(input)).catch((error: unknown) => {
    throw explained(error);
  });
  return metadataAnswer(source, found);
}

/**
 * Prints what a file is.
 * @param input - The command line
 * @returns {Promise<ToolResult<IdentifyDetails>>} Its format
 */
export async function identifyCommand(
  input: Readonly<Static<typeof identifyCommandSchema>>,
): Promise<ToolResult<IdentifyDetails>> {
  return identifySource(await sourceOf(input.file));
}

/**
 * Writes one file from inside a document to stdout.
 * @param input - The command line
 * @returns {Promise<ToolResult<null>>} Nothing left to print
 */
export async function showCommand(
  input: Readonly<Static<typeof showCommandSchema>>,
): Promise<ToolResult<null>> {
  const document = await open(input.file, input);
  const found = document.attachments.find(({ name }) => name === input.name);
  if (!found) {
    const names = document.attachments.map(({ name }) => name).join(", ");
    throw refusal("name", names === "" ? "the document has no files inside" : `it has ${names}`);
  }
  const isTerminal = process.stdout.isTTY;
  if (isTerminal && !found.mediaType.startsWith("text/")) {
    throw new DocumentError(`${found.name} is ${found.mediaType}, redirect it to a file`);
  }
  try {
    const bytes = found.bytes();
    process.stdout.write(isTerminal ? sanitizeText(new TextDecoder().decode(bytes)) : bytes);
  } catch (error) {
    throw explained(error);
  }
  return { content: [], details: null };
}

/**
 * Writes files from inside a document to a folder. One that fails goes to stderr and fails the
 * command, the others are written all the same.
 * @param input - The command line
 * @returns {Promise<ToolResult<ExtractDetails>>} What was written where
 */
export async function extractCommand(
  input: Opening & {
    readonly file: string;
    readonly directory?: string | undefined;
    readonly names?: readonly string[] | undefined;
  },
): Promise<ToolResult<ExtractDetails>> {
  const document = await open(input.file, input);
  const folder = resolve(input.directory ?? ".");
  const result = await writeAttachments(document, {
    folder,
    names: input.names,
    explain: explained,
    unlimited: true,
  });
  const failed = result.details.files.filter(({ state }) => state === "failed");
  if (failed.length === 0 || result.isError === true) return result;
  for (const { path, problem } of failed) {
    process.stderr.write(`${sanitizeText(`${path}: not written, ${problem}`)}\n`);
  }
  process.exitCode = 1;
  return result;
}
