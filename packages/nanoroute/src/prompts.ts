import type { TaskRequest } from "./types.js";

export interface BuiltPrompt {
  system: string;
  user: string;
}

const LENGTH_WORDS = {
  short: "in 1-2 sentences",
  medium: "in one short paragraph (about 3-5 sentences)",
  long: "in a few paragraphs covering every important point",
} as const;

const BULLET_COUNTS = { short: "3", medium: "3-5", long: "5-8" } as const;

/**
 * Turn a task request into a system + user prompt.
 * Shared by on-device providers and the server so every model sees the same instructions.
 */
export function buildPrompt(req: TaskRequest): BuiltPrompt {
  switch (req.task) {
    case "summarize": {
      const length = req.options.length ?? "medium";
      const shape =
        req.options.format === "bullets"
          ? `as ${BULLET_COUNTS[length]} concise bullet points, each starting with "- "`
          : LENGTH_WORDS[length];
      return {
        system: [
          "You summarize text accurately and concisely.",
          "Only use information present in the text. Do not add opinions or new facts.",
          "Reply with the summary only, no preamble.",
        ].join(" "),
        user: withContext(req.options.context, `Summarize the following text ${shape}.\n\nText:\n${req.input}`),
      };
    }
    case "rewrite": {
      const asks: string[] = [];
      if (req.options.tone === "more-formal") asks.push("make the tone more formal");
      if (req.options.tone === "more-casual") asks.push("make the tone more casual");
      if (req.options.length === "shorter") asks.push("make it shorter");
      if (req.options.length === "longer") asks.push("make it longer");
      if (req.options.instructions) asks.push(req.options.instructions.trim());
      const goal = asks.length > 0 ? asks.join("; ") : "improve clarity and flow";
      return {
        system: [
          "You rewrite text while preserving its meaning and key details.",
          "Reply with the rewritten text only, no preamble or quotes.",
        ].join(" "),
        user: withContext(req.options.context, `Rewrite the following text: ${goal}.\n\nText:\n${req.input}`),
      };
    }
    case "extract": {
      return {
        system: [
          "You extract structured data from text.",
          "Reply with a single JSON value that matches the given JSON Schema.",
          "Use null for values that are not present in the text. Do not invent data.",
          "Reply with JSON only: no markdown, no code fences, no explanation.",
        ].join(" "),
        user: [
          req.options.instructions ? `Instructions: ${req.options.instructions.trim()}\n` : "",
          `JSON Schema:\n${JSON.stringify(req.options.schema)}\n\nText:\n${req.input}`,
        ].join(""),
      };
    }
    case "classify": {
      const labels = req.options.labels.map((l) => `- ${l}`).join("\n");
      return {
        system: [
          "You classify text into exactly one of the allowed labels.",
          "Reply with the label only, exactly as written, nothing else.",
        ].join(" "),
        user: [
          req.options.instructions ? `Instructions: ${req.options.instructions.trim()}\n` : "",
          `Allowed labels:\n${labels}\n\nText:\n${req.input}`,
        ].join(""),
      };
    }
    case "prompt": {
      return {
        system: req.options.system?.trim() || "You are a helpful assistant.",
        user: req.input,
      };
    }
  }
}

function withContext(context: string | undefined, body: string): string {
  return context?.trim() ? `Context: ${context.trim()}\n\n${body}` : body;
}
