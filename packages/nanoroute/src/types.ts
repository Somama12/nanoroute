/**
 * Public and provider-facing types for nanoroute.
 */

export type TaskName = "summarize" | "rewrite" | "extract" | "classify" | "prompt";

/** Tasks whose output is free text and can be streamed. */
export type TextTaskName = "summarize" | "rewrite" | "prompt";

export type Location = "device" | "cloud";

/**
 * Where a request is allowed to run.
 * - `prefer-device` (default): on-device when possible, cloud otherwise.
 * - `device-only`: never leave the device; fail if no local model can do it.
 * - `cloud-only`: skip on-device models entirely.
 */
export type Policy = "prefer-device" | "device-only" | "cloud-only";

export type Availability = "available" | "downloadable" | "downloading" | "unavailable";

/** A minimal JSON Schema subset used by `extract` for validation. */
export interface JsonSchema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: ReadonlyArray<string | number | boolean | null>;
  description?: string;
  additionalProperties?: boolean;
}

export interface SummarizeOptions {
  length?: "short" | "medium" | "long";
  format?: "paragraph" | "bullets";
  /** Background that helps the model, e.g. "This is a customer support email." */
  context?: string;
}

export interface RewriteOptions {
  tone?: "more-formal" | "as-is" | "more-casual";
  length?: "shorter" | "as-is" | "longer";
  /** Free-form extra guidance, e.g. "Keep it under 3 sentences." */
  instructions?: string;
  context?: string;
}

export interface ExtractOptions {
  schema: JsonSchema;
  instructions?: string;
}

export interface ClassifyOptions<L extends string = string> {
  labels: readonly L[];
  instructions?: string;
}

export interface PromptOptions {
  system?: string;
}

/** A normalized, serializable description of one task. Providers receive this. */
export type TaskRequest =
  | { task: "summarize"; input: string; options: SummarizeOptions }
  | { task: "rewrite"; input: string; options: RewriteOptions }
  | { task: "extract"; input: string; options: ExtractOptions }
  | { task: "classify"; input: string; options: ClassifyOptions }
  | { task: "prompt"; input: string; options: PromptOptions };

export interface RunContext {
  signal: AbortSignal;
  /** Whether the provider may start a model download for this call. */
  allowDownload: boolean;
}

/**
 * A place a task can run. Implement this to add a platform
 * (e.g. a future Apple or Windows bridge, or a self-hosted model).
 */
export interface Provider {
  readonly id: string;
  readonly location: Location;
  /** Cheap, synchronous check: can this provider attempt this task at all? */
  supports(req: TaskRequest): boolean;
  /** Is the underlying model ready for this task on this device right now? */
  availability(req: TaskRequest): Promise<Availability>;
  /** Optional: does the input fit the model's context window? Defaults to true. */
  fits?(req: TaskRequest): Promise<boolean> | boolean;
  /** Run the task and return raw text. Validation and parsing happen in core. */
  run(req: TaskRequest, ctx: RunContext): Promise<string>;
  /** Stream raw text deltas. Only needed for text tasks. */
  stream?(req: TaskRequest, ctx: RunContext): AsyncIterable<string>;
  /** Optional: download/warm the model. Call from a user gesture in browsers. */
  prepare?(opts: { signal?: AbortSignal; onProgress?: (fraction: number) => void }): Promise<void>;
}

export type FallbackReason =
  | "unsupported"
  | "unavailable"
  | "input-too-large"
  | "error"
  | "timeout"
  | "invalid-output";

export interface Attempt {
  provider: string;
  location: Location;
  outcome: "skipped" | "failed" | "succeeded";
  reason?: FallbackReason;
  detail?: string;
  latencyMs?: number;
}

export interface Result<T> {
  output: T;
  ranOn: Location;
  provider: string;
  latencyMs: number;
  /** Every provider considered, in order, with why it was skipped or failed. */
  attempts: Attempt[];
}

export interface StreamResult {
  ranOn: Location;
  provider: string;
  /** Text deltas. Iterate once. */
  textStream: AsyncIterable<string>;
  /** Resolves with the full text when the stream completes. */
  final: Promise<Result<string>>;
}

export interface CallOptions {
  policy?: Policy;
  signal?: AbortSignal;
  /** Per-attempt timeout for on-device providers (ms). */
  deviceTimeoutMs?: number;
  /** Per-attempt timeout for cloud providers (ms). */
  cloudTimeoutMs?: number;
  allowDownload?: boolean;
}

export type NanorouteEvent =
  | { type: "attempt"; task: TaskName; attempt: Attempt }
  | { type: "complete"; task: TaskName; result: Omit<Result<unknown>, "output"> }
  | { type: "error"; task: TaskName; attempts: Attempt[]; message: string };

export interface ClientConfig {
  /** Providers in priority order within each location. */
  providers: Provider[];
  policy?: Policy;
  /** Default 20s. Small local models can be slow on first token. */
  deviceTimeoutMs?: number;
  /** Default 60s. */
  cloudTimeoutMs?: number;
  /** Let on-device providers start model downloads. Default false. */
  allowDownload?: boolean;
  /** How long to cache "available" results (ms). Default 5 minutes. */
  availabilityTtlMs?: number;
  onEvent?: (event: NanorouteEvent) => void;
}

export interface Stats {
  requests: number;
  device: number;
  cloud: number;
  failed: number;
  fallbacks: number;
  /** Rough count of input+output characters that did not go to the cloud. */
  deviceChars: number;
  byTask: Partial<Record<TaskName, { device: number; cloud: number; failed: number }>>;
}
