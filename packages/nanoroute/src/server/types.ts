import type { JsonSchema } from "../types.js";

export interface CompletionArgs {
  system: string;
  user: string;
  /** Present for `extract`: the model should return JSON matching this schema. */
  json?: JsonSchema;
  signal: AbortSignal;
}

/**
 * A server-side model backend. Implement this to plug in any model or gateway.
 * Built-ins: `openaiCompatible()` and `anthropic()`.
 */
export interface ModelAdapter {
  readonly id: string;
  complete(args: CompletionArgs): Promise<string>;
  stream?(args: CompletionArgs): AsyncIterable<string>;
}
