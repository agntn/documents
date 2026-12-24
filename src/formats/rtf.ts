import {
  DocumentFormat,
  type Inspection,
  type InspectOptions,
  type ReadOptions,
} from "../core/format.ts";
import type { Document } from "../core/model.ts";
import { inspect, read } from "../core/rtf/read.ts";

export class Rtf extends DocumentFormat {
  static readonly key = "rtf";

  read(bytes: Uint8Array, options?: ReadOptions): Document {
    return read(bytes, options);
  }

  inspect(bytes: Uint8Array, options?: InspectOptions): Inspection {
    return inspect(bytes, options);
  }
}
