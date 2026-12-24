export interface DocumentErrorOptions {
  /** Registry key, once the format is known. */
  readonly format?: string;
  readonly cause?: unknown;
}

/** Base of everything this package throws on purpose. */
export class DocumentError extends Error {
  /** Registry key, once the format is known. */
  readonly format: string | undefined;

  constructor(message: string, options: DocumentErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DocumentError";
    this.format = options.format;
  }
}

/** A file no registered format reads. */
export class UnsupportedFormatError extends DocumentError {
  constructor(message: string, options: DocumentErrorOptions = {}) {
    super(message, options);
    this.name = "UnsupportedFormatError";
  }
}

/** A file too damaged to give anything back. */
export class MalformedError extends DocumentError {
  constructor(message: string, options: DocumentErrorOptions = {}) {
    super(message, options);
    this.name = "MalformedError";
  }
}

/** A file that opens with a password, or not here at all. */
export class EncryptedError extends DocumentError {
  /** What would help. */
  readonly reason: "password-needed" | "password-wrong" | "unsupported";

  constructor(
    message: string,
    options: DocumentErrorOptions & { readonly reason: EncryptedError["reason"] },
  ) {
    super(message, options);
    this.name = "EncryptedError";
    this.reason = options.reason;
  }
}

/** A file that unpacks to more than `maxBytes`. */
export class LimitError extends DocumentError {
  constructor(message: string, options: DocumentErrorOptions = {}) {
    super(message, options);
    this.name = "LimitError";
  }
}

/** An option with a value it can't have. */
export class InvalidOptionError extends DocumentError {
  /** Name of the option. */
  readonly option: string;

  constructor(option: string, message: string) {
    super(`${option}: ${message}`);
    this.name = "InvalidOptionError";
    this.option = option;
  }
}
