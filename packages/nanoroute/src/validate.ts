import { AttemptError } from "./errors.js";
import type { JsonSchema, TaskRequest } from "./types.js";

/**
 * The quality guard. Turns raw model text into a typed output, or throws
 * `AttemptError("invalid-output")` so the router can fall back.
 */
export function validateOutput(req: TaskRequest, raw: string): unknown {
  switch (req.task) {
    case "summarize":
    case "rewrite":
    case "prompt": {
      const text = raw.trim();
      if (!text) throw new AttemptError("invalid-output", "Model returned empty text");
      return text;
    }
    case "classify":
      return matchLabel(raw, req.options.labels);
    case "extract": {
      const value = parseJsonLoose(raw);
      const problems = checkSchema(value, req.options.schema, "$");
      if (problems.length > 0) {
        throw new AttemptError("invalid-output", `Output does not match schema: ${problems.slice(0, 3).join("; ")}`);
      }
      return value;
    }
  }
}

/** Find which allowed label the model meant. Strict first, then tolerant. */
export function matchLabel(raw: string, labels: readonly string[]): string {
  const cleaned = raw
    .trim()
    .replace(/^["'`*\s]+|["'`*.\s]+$/g, "")
    .replace(/^(label|category|answer)\s*:\s*/i, "")
    .trim();
  const lower = cleaned.toLowerCase();

  const exact = labels.find((l) => l.toLowerCase() === lower);
  if (exact !== undefined) return exact;

  // Tolerate a short sentence that mentions exactly one label as a whole word.
  const mentioned = labels.filter((l) =>
    new RegExp(`(^|[^\\p{L}\\p{N}_-])${escapeRegExp(l.toLowerCase())}($|[^\\p{L}\\p{N}_-])`, "u").test(lower),
  );
  if (mentioned.length === 1 && cleaned.length <= 80) return mentioned[0]!;

  throw new AttemptError("invalid-output", `Output "${truncate(raw, 60)}" is not one of the allowed labels`);
}

/** Parse JSON that may be wrapped in code fences or surrounded by stray text. */
export function parseJsonLoose(raw: string): unknown {
  const text = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [fenced?.[1], text, sliceOuterJson(text)].filter((c): c is string => Boolean(c?.trim()));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate.trim());
    } catch {
      // try the next candidate
    }
  }
  throw new AttemptError("invalid-output", `Output is not valid JSON: "${truncate(text, 60)}"`);
}

function sliceOuterJson(text: string): string | undefined {
  const starts = [text.indexOf("{"), text.indexOf("[")].filter((i) => i >= 0);
  if (starts.length === 0) return undefined;
  const start = Math.min(...starts);
  const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  return end > start ? text.slice(start, end + 1) : undefined;
}

/** Validate a value against the supported JSON Schema subset. Returns a list of problems. */
export function checkSchema(value: unknown, schema: JsonSchema, path: string): string[] {
  const problems: string[] = [];

  if (schema.enum && !schema.enum.some((e) => e === value)) {
    problems.push(`${path} must be one of ${JSON.stringify(schema.enum)}`);
    return problems;
  }

  if (!schema.type) return problems;

  // `null` is accepted for optional (non-required) object properties; see the object branch.
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") problems.push(`${path} must be a string`);
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) problems.push(`${path} must be a number`);
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) problems.push(`${path} must be an integer`);
      break;
    case "boolean":
      if (typeof value !== "boolean") problems.push(`${path} must be a boolean`);
      break;
    case "null":
      if (value !== null) problems.push(`${path} must be null`);
      break;
    case "array":
      if (!Array.isArray(value)) {
        problems.push(`${path} must be an array`);
      } else if (schema.items) {
        value.forEach((item, i) => problems.push(...checkSchema(item, schema.items!, `${path}[${i}]`)));
      }
      break;
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        problems.push(`${path} must be an object`);
        break;
      }
      const obj = value as Record<string, unknown>;
      const required = new Set(schema.required ?? []);
      for (const key of required) {
        if (!(key in obj)) problems.push(`${path}.${key} is required`);
      }
      for (const [key, propSchema] of Object.entries(schema.properties ?? {})) {
        if (!(key in obj)) continue;
        const v = obj[key];
        if (v === null && !required.has(key)) continue;
        problems.push(...checkSchema(v, propSchema, `${path}.${key}`));
      }
      if (schema.additionalProperties === false && schema.properties) {
        for (const key of Object.keys(obj)) {
          if (!(key in schema.properties)) problems.push(`${path}.${key} is not allowed`);
        }
      }
      break;
    }
  }
  return problems;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}
