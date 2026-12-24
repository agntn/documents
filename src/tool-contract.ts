/** Names and limits the tool schemas share with their executors. Loads no parser. */

/** What `documents_read` writes. */
export const RENDERINGS = ["markdown", "text"] as const;

/** Characters one answer of `documents_read` holds unless asked otherwise. */
export const DEFAULT_CHARS = 20_000;
/** Most characters one answer holds. */
export const MAX_CHARS = 100_000;

/** Largest file the tools open. */
export const MAX_FILE_BYTES = 256 * 1024 * 1024;
/** Bytes a file may unpack to in a tool call. */
export const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;

/** Largest picture an answer carries. Written as base64 it stays under the 5 MB hosts take. */
export const MAX_IMAGE_BYTES = 3_750_000;

/** Files one call of `documents_attachments_extract` names. */
export const MAX_NAMES = 200;
/** Files one call writes. */
export const MAX_WRITTEN = 2000;

/** Most bytes one call writes. A small file can hold thousands of big ones. */
export const MAX_WRITTEN_BYTES = 4 * 1024 ** 3;

/** How long one call goes on with the next file, in milliseconds. */
export const MAX_WRITE_TIME = 60_000;

/** Where a document goes on: the position, then the print of the file and the settings. */
export const CURSOR_PATTERN = "^[0-9]{1,10}-[0-9a-f]{12}$";

/** Environment variable with the one folder the tools write to. Default: where they run. */
export const OUTPUT_DIR_ENV = "DOCUMENTS_OUTPUT_DIR";
