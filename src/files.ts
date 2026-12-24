/** Opens the files a tool call names and writes the ones it takes out of them. Node only. */
import { constants, type Stats } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ToolInputError } from "@agntn/tools";
import { MAX_FILE_BYTES, OUTPUT_DIR_ENV } from "./tool-contract.ts";

/** A file with the name it goes by in an answer. */
export interface Source {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/**
 * Turns down one argument of a call.
 * @param argument - Its name
 * @param problem - What is wrong with it
 * @returns {ToolInputError} The refusal every host shows in its own way
 */
export function refusal(argument: string, problem: string): ToolInputError {
  const line = `${argument}: ${problem}`;
  return new ToolInputError([line], [{ at: `/${argument}`, problem, line }]);
}

export function quoted(path: string): string {
  return JSON.stringify(path);
}

/**
 * Resolves a path as a shell would, `~` included.
 * @param path - As the caller wrote it
 * @returns {string} An absolute path
 */
function fullPath(path: string): string {
  return resolve(path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);
}

function codeOf(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

const OPEN_PROBLEMS: Readonly<Record<string, string>> = {
  EACCES: "can't be opened, permission is missing",
  EISDIR: "is a folder, not a file",
  ENOENT: "does not exist",
  ENOTDIR: "does not exist",
};

/** How a surface names the file argument, and how much of it that surface takes. */
interface OpenOptions {
  /** Default: `path`. */
  readonly argument?: string;
  /** Most bytes. Default: what the tools open. */
  readonly most?: number;
  /** Whether to wait for a pipe, as a shell hands over with `<(…)`. Default: false. */
  readonly pipes?: boolean;
}

/**
 * Reads a file into memory.
 * @param path - Absolute, relative to where the process runs, or behind `~/`
 * @param options - Name of the argument for errors, and the size limit
 * @returns {Promise<Source>} Its bytes
 * @throws {ToolInputError} When there is no such file, or it is too large
 */
export async function openSource(path: string, options: OpenOptions = {}): Promise<Source> {
  const { argument = "path", most = MAX_FILE_BYTES, pipes = false } = options;
  const full = fullPath(path);
  /** Without O_NONBLOCK a named pipe would hang the call until somebody writes to it. */
  const flags = constants.O_RDONLY | (pipes ? 0 : constants.O_NONBLOCK);
  await using file = await open(full, flags).catch((error: unknown) => {
    const problem = OPEN_PROBLEMS[String(codeOf(error))];
    if (problem === undefined) throw error;
    throw refusal(argument, `${quoted(full)} ${problem}`);
  });
  const info = await file.stat();
  const name = basename(full);
  if (pipes && info.isFIFO()) return { name, bytes: new Uint8Array(await file.readFile()) };
  const problem = sizeProblem(info, most);
  if (problem !== undefined) throw refusal(argument, `${quoted(full)} ${problem}`);
  return { name, bytes: await readTo(file, info.size) };
}

function sizeProblem(
  info: Pick<Stats, "isDirectory" | "isFile" | "size">,
  most: number,
): string | undefined {
  if (info.isDirectory()) return "is a folder";
  if (!info.isFile()) return "is no file";
  if (info.size <= most) return undefined;
  const [size, limit] = [info.size, most].map((one) => Math.ceil(one / 1024 ** 2));
  return `has ${size} MB, more than the ${limit} MB this opens`;
}

/**
 * Reads the start of an open file.
 * @param file - The file
 * @param size - Bytes to read, what it had when it was looked at
 * @returns {Promise<Uint8Array>} The bytes, fewer when it got shorter since
 */
async function readTo(file: Readonly<FileHandle>, size: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  let at = 0;
  while (at < size) {
    const { bytesRead } = await file.read(bytes, at, size - at, at);
    if (bytesRead === 0) break;
    at += bytesRead;
  }
  return bytes.subarray(0, at);
}

/** Folders whose files programs run or load by themselves: hidden ones, and those of a system. */
const LOADED_FOLDER =
  /^(?:\..*|library|appdata|startup|launch(?:agents|daemons)|(?:windows)?powershell)$/iu;

function isInside(root: string, path: string): boolean {
  const rest = relative(root, path);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

/**
 * Follows links in the part of a path that exists.
 * @param path - An absolute path
 * @returns {Promise<string>} Where it really leads
 */
async function realFolder(path: string): Promise<string> {
  for (let current = path; ; current = dirname(current)) {
    try {
      return join(await realpath(current), relative(current, path));
    } catch (error) {
      if (codeOf(error) !== "ENOENT" || dirname(current) === current) throw error;
    }
  }
}

/**
 * Finds the folder a tool may write to.
 * @param directory - What the call asks for
 * @returns {Promise<string>} The folder, inside the one the host allows
 * @throws {ToolInputError} When it lies elsewhere, a link included
 */
export async function outputFolder(directory: string): Promise<string> {
  const allowed = process.env[OUTPUT_DIR_ENV]?.trim();
  const root = await realFolder(allowed ? fullPath(allowed) : process.cwd());
  const wanted =
    isAbsolute(directory) || directory.startsWith("~") ? directory : join(root, directory);
  const folder = await realFolder(fullPath(wanted));
  if (!isInside(root, folder)) {
    const way = `choose a folder inside, or let the host set ${OUTPUT_DIR_ENV}`;
    throw refusal("directory", `${quoted(folder)} lies outside ${quoted(root)}, ${way}`);
  }
  const loaded = relative(root, folder)
    .split(sep)
    .find((part) => LOADED_FOLDER.test(part));
  if (loaded === undefined) return folder;
  throw refusal("directory", `programs load files from ${quoted(loaded)}, choose another folder`);
}

/**
 * Lists what stands in a folder that has to be the document's own. There a file of the document
 * could be a script that some program next to it runs. A place the host named may hold anything.
 * @param folder - What `outputFolder` gave
 * @returns {Promise<string[]>} Names in there, none for a new folder and for a place of the host
 * @throws {ToolInputError} When it is a file
 */
export async function entriesToOwn(folder: string): Promise<string[]> {
  if (process.env[OUTPUT_DIR_ENV]?.trim()) return [];
  return readdir(folder).catch((error: unknown) => {
    if (codeOf(error) === "ENOENT") return [];
    throw codeOf(error) === "ENOTDIR" ? notFolder(folder) : error;
  });
}

function notFolder(path: string): ToolInputError {
  return refusal("directory", `${quoted(path)} is a file, choose a folder`);
}

/** What stands under a name already. */
export interface Standing {
  /** Nothing, the same bytes or something else. */
  readonly state: "free" | "same" | "taken";
  /** Bytes of what stands there. */
  readonly size: number;
}

/**
 * Compares a file on disk with what is about to be written.
 * @param path - Where it would go
 * @param bytes - Gives the new content, asked only when the file is there
 * @returns {Promise<Standing>} Whether the name is free
 */
export async function standing(path: string, bytes: () => Uint8Array): Promise<Standing> {
  const info = await lstat(path).catch((error: unknown) => {
    if (codeOf(error) === "ENOTDIR") throw notFolder(dirname(path));
    if (codeOf(error) !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return { state: "free", size: 0 };
  const { size } = info;
  const next = bytes();
  const isSame = info.isFile() && size === next.length && (await readFile(path)).equals(next);
  return { state: isSame ? "same" : "taken", size };
}

/**
 * Writes a new file and never replaces one.
 * @param path - Where it goes, its folder is made when missing
 * @param bytes - The content
 */
export async function writeNew(path: string, bytes: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, { flag: "wx" });
}
