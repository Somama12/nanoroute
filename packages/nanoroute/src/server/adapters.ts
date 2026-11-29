import { sseData, upstreamError } from "./sse.js";
import type { CompletionArgs, ModelAdapter } from "./types.js";

export interface OpenAICompatibleOptions {
  apiKey: string;
  /** Model name, e.g. the one your provider documents. Required: nanoroute never guesses model ids. */
  model: string;
  /**
   * Base URL of any OpenAI-compatible Chat Completions API
   * (OpenAI, Gemini's OpenAI-compatible endpoint, Groq, Together, Ollama, vLLM, ...).
   * Default "https://api.openai.com/v1".
   */
  baseURL?: string;
  temperature?: number;
  maxTokens?: number;
  /** Send `response_format: { type: "json_object" }` for extract. Enable only if your provider supports it. */
  jsonMode?: boolean;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

export function openaiCompatible(options: OpenAICompatibleOptions): ModelAdapter {
  if (!options?.apiKey) throw new TypeError("openaiCompatible: `apiKey` is required");
  if (!options.model) throw new TypeError("openaiCompatible: `model` is required");
  const baseURL = (options.baseURL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const doFetch = (...args: Parameters<typeof fetch>) => (options.fetch ?? globalThis.fetch)(...args);

  function body(args: CompletionArgs, stream: boolean) {
    return JSON.stringify({
      model: options.model,
      messages: [
        { role: "system", content: args.system },
        { role: "user", content: args.user },
      ],
      ...(options.temperature !== undefined && { temperature: options.temperature }),
      ...(options.maxTokens !== undefined && { max_tokens: options.maxTokens }),
      ...(args.json && options.jsonMode && { response_format: { type: "json_object" } }),
      ...(stream && { stream: true }),
    });
  }

  function request(args: CompletionArgs, stream: boolean) {
    return doFetch(`${baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}`, ...options.headers },
      body: body(args, stream),
      signal: args.signal,
    });
  }

  return {
    id: `openai-compatible:${options.model}`,
    async complete(args) {
      const res = await request(args, false);
      if (!res.ok) throw await upstreamError("OpenAI-compatible", res);
      const json = (await res.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
      const content = json.choices?.[0]?.message?.content;
      if (typeof content !== "string") throw new Error("OpenAI-compatible API returned no message content");
      return content;
    },
    async *stream(args) {
      const res = await request(args, true);
      if (!res.ok) throw await upstreamError("OpenAI-compatible", res);
      for await (const data of sseData(res)) {
        if (data === "[DONE]") return;
        const event = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string | null } }> };
        const text = event.choices?.[0]?.delta?.content;
        if (text) yield text;
      }
    },
  };
}

export interface AnthropicOptions {
  apiKey: string;
  /** Model name from Anthropic's docs. Required: nanoroute never guesses model ids. */
  model: string;
  /** Default 1024. */
  maxTokens?: number;
  temperature?: number;
  /** Default "https://api.anthropic.com". */
  baseURL?: string;
  /** Default "2023-06-01". */
  apiVersion?: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

export function anthropic(options: AnthropicOptions): ModelAdapter {
  if (!options?.apiKey) throw new TypeError("anthropic: `apiKey` is required");
  if (!options.model) throw new TypeError("anthropic: `model` is required");
  const baseURL = (options.baseURL ?? "https://api.anthropic.com").replace(/\/+$/, "");
  const doFetch = (...args: Parameters<typeof fetch>) => (options.fetch ?? globalThis.fetch)(...args);

  function request(args: CompletionArgs, stream: boolean) {
    return doFetch(`${baseURL}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": options.apiVersion ?? "2023-06-01",
        ...options.headers,
      },
      body: JSON.stringify({
        model: options.model,
        max_tokens: options.maxTokens ?? 1024,
        system: args.system,
        messages: [{ role: "user", content: args.user }],
        ...(options.temperature !== undefined && { temperature: options.temperature }),
        ...(stream && { stream: true }),
      }),
      signal: args.signal,
    });
  }

  return {
    id: `anthropic:${options.model}`,
    async complete(args) {
      const res = await request(args, false);
      if (!res.ok) throw await upstreamError("Anthropic", res);
      const json = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
      const text = (json.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
      return text;
    },
    async *stream(args) {
      const res = await request(args, true);
      if (!res.ok) throw await upstreamError("Anthropic", res);
      for await (const data of sseData(res)) {
        const event = JSON.parse(data) as {
          type: string;
          delta?: { type?: string; text?: string };
          error?: { message?: string };
        };
        if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) {
          yield event.delta.text;
        } else if (event.type === "error") {
          throw new Error(`Anthropic stream error: ${event.error?.message ?? "unknown"}`);
        } else if (event.type === "message_stop") {
          return;
        }
      }
    },
  };
}
