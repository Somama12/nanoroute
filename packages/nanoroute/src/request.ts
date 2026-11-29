import type { JsonSchema, TaskName, TaskRequest } from "./types.js";

export const TASKS: readonly TaskName[] = ["summarize", "rewrite", "extract", "classify", "prompt"];
export const TEXT_TASKS: ReadonlySet<TaskName> = new Set(["summarize", "rewrite", "prompt"]);

export class RequestValidationError extends Error {
  override readonly name = "RequestValidationError";
}

const MAX_LABELS = 100;
const MAX_LABEL_CHARS = 100;
const MAX_OPTION_CHARS = 4_000;
const MAX_SCHEMA_CHARS = 20_000;

/**
 * Validate an untrusted value (e.g. a JSON request body) and return a clean TaskRequest.
 * Unknown option fields are dropped. Throws RequestValidationError with a readable message.
 */
export function parseTaskRequest(value: unknown): TaskRequest {
  if (!isRecord(value)) throw new RequestValidationError("Request must be a JSON object");
  const { task, input } = value;
  const options = value.options === undefined ? {} : value.options;

  if (typeof task !== "string" || !(TASKS as readonly string[]).includes(task)) {
    throw new RequestValidationError(`"task" must be one of: ${TASKS.join(", ")}`);
  }
  if (typeof input !== "string" || input.trim() === "") {
    throw new RequestValidationError('"input" must be a non-empty string');
  }
  if (!isRecord(options)) throw new RequestValidationError('"options" must be an object');

  switch (task as TaskName) {
    case "summarize":
      return {
        task: "summarize",
        input,
        options: {
          length: oneOf(options.length, ["short", "medium", "long"], "options.length"),
          format: oneOf(options.format, ["paragraph", "bullets"], "options.format"),
          context: optString(options.context, "options.context"),
        },
      };
    case "rewrite":
      return {
        task: "rewrite",
        input,
        options: {
          tone: oneOf(options.tone, ["more-formal", "as-is", "more-casual"], "options.tone"),
          length: oneOf(options.length, ["shorter", "as-is", "longer"], "options.length"),
          instructions: optString(options.instructions, "options.instructions"),
          context: optString(options.context, "options.context"),
        },
      };
    case "extract": {
      if (!isRecord(options.schema)) throw new RequestValidationError('"options.schema" must be a JSON Schema object');
      if (JSON.stringify(options.schema).length > MAX_SCHEMA_CHARS) {
        throw new RequestValidationError('"options.schema" is too large');
      }
      return {
        task: "extract",
        input,
        options: {
          schema: options.schema as JsonSchema,
          instructions: optString(options.instructions, "options.instructions"),
        },
      };
    }
    case "classify": {
      const labels = options.labels;
      if (
        !Array.isArray(labels) ||
        labels.length < 2 ||
        labels.length > MAX_LABELS ||
        !labels.every((l) => typeof l === "string" && l.trim() !== "" && l.length <= MAX_LABEL_CHARS)
      ) {
        throw new RequestValidationError(`"options.labels" must be 2-${MAX_LABELS} non-empty strings`);
      }
      if (new Set(labels).size !== labels.length) throw new RequestValidationError('"options.labels" must be unique');
      return {
        task: "classify",
        input,
        options: { labels: labels as string[], instructions: optString(options.instructions, "options.instructions") },
      };
    }
    case "prompt":
      return { task: "prompt", input, options: { system: optString(options.system, "options.system") } };
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], name: string): T | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string" && (allowed as readonly string[]).includes(v)) return v as T;
  throw new RequestValidationError(`"${name}" must be one of: ${allowed.join(", ")}`);
}

function optString(v: unknown, name: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.length > MAX_OPTION_CHARS) {
    throw new RequestValidationError(`"${name}" must be a string of at most ${MAX_OPTION_CHARS} characters`);
  }
  return v;
}
