import { inspect, read } from "../core/html/html.ts";
import {
  DocumentFormat,
  type Inspection,
  type InspectOptions,
  type ReadOptions,
} from "../core/format.ts";
import type { Document } from "../core/model.ts";

export class Html extends DocumentFormat {
  static readonly key = "html";

  read(bytes: Uint8Array, options?: ReadOptions): Document {
    return read(bytes, options);
  }

  inspect(bytes: Uint8Array, options?: InspectOptions): Inspection {
    return inspect(bytes, options);
  }
}
