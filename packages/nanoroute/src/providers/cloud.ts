/**
 * Cloud provider (client side). Talks to YOUR backend, which runs `createHandler`
 * from `nanoroute/server`. Model API keys never reach the browser.
 *
 * Wire protocol (JSON over HTTP POST):
 *   request:  { task, input, options, stream? }
 *   response: { output }                      when stream is false
 *             NDJSON lines when stream is true:
 *               { "type": "delta", "text": "..." }
 *               { "type": "done" }
 *               { "type": "error", "message": "..." }
 *   errors:   non-2xx with { error: { code, message } }
 */
import { AttemptError } from "../errors.js";
import type { Provider, RunContext, TaskName, TaskRequest } from "../types.js";

export interface CloudOptions {
  /** Your backend route, e.g. "/api/ai". */
  endpoint: string | URL;
  /** Provider id used in results and stats. Default "cloud". */
  id?: string;
  /** Extra headers (e.g. auth). A function is called per request. */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Restrict which tasks are sent to the cloud. Default: all. */
  tasks?: readonly TaskName[];
  /** Custom fetch (testing, SSR, proxies). Default: global fetch. */
  fetch?: typeof fetch;
  /** Retries for network errors, 408, 429 and 5xx responses. Default 1. */
  retries?: number;
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Delay before retry `attempt` (0-based), honoring a short Retry-After. */
function backoff(attempt: number, res?: Response): number {
  const retryAfter = Number(res?.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 2000);
  return 250 * 2 ** attempt + Math.random() * 100;
}

export function cloud(options: CloudOptions): Provider {
  if (!options?.endpoint) throw new TypeError("cloud: `endpoint` is required");
  const id = options.id ?? "cloud";
  const allowed = options.tasks ? new Set(options.tasks) : undefined;
  const doFetch = (...args: Parameters<typeof fetch>) => (options.fetch ?? globalThis.fetch)(...args);

  const retries = Math.max(0, options.retries ?? 1);

  async function post(req: TaskRequest, ctx: RunContext, stream: boolean): Promise<Response> {
    const extra = typeof options.headers === "function" ? await options.headers() : options.headers;
    const init: RequestInit = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: stream ? "application/x-ndjson" : "application/json",
        ...extra,
      },
      body: JSON.stringify({ task: req.task, input: req.input, options: req.options, stream }),
      signal: ctx.signal,
    };

    let res: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await doFetch(options.endpoint, init);
      } catch (err) {
        // Network failure (offline, DNS, reset). Aborts are not retried.
        if (ctx.signal.aborted || attempt >= retries) throw err;
        await sleep(backoff(attempt), ctx.signal);
        continue;
      }
      if (res.ok || !RETRYABLE.has(res.status) || attempt >= retries) break;
      await res.body?.cancel().catch(() => {});
      await sleep(backoff(attempt, res), ctx.signal);
    }

    if (!res.ok) {
      let message = `${res.status} ${res.statusText}`.trim();
      try {
        const body = (await res.json()) as { error?: { message?: string } };
        if (body?.error?.message) message = `${res.status}: ${body.error.message}`;
      } catch {
        // non-JSON error body
      }
      throw new AttemptError("error", `Cloud endpoint returned ${message}`);
    }
    return res;
  }

  return {
    id,
    location: "cloud",
    supports: (req) => !allowed || allowed.has(req.task),
    availability: async () => "available",

    async run(req, ctx) {
      const res = await post(req, ctx, false);
      const body = (await res.json()) as { output?: unknown };
      if (typeof body?.output !== "string") throw new AttemptError("error", "Cloud endpoint returned no output");
      return body.output;
    },

    async *stream(req, ctx) {
      const res = await post(req, ctx, true);
      if (!res.body) throw new AttemptError("error", "Cloud endpoint returned an empty stream");
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      let done = false;
      try {
        while (!done) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += chunk.value;
          for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            const event = JSON.parse(line) as { type: string; text?: string; message?: string };
            if (event.type === "delta" && event.text) yield event.text;
            else if (event.type === "error") throw new AttemptError("error", event.message ?? "Cloud stream failed");
            else if (event.type === "done") {
              done = true;
              break;
            }
          }
        }
        if (!done) throw new AttemptError("error", "Cloud stream ended unexpectedly");
      } finally {
        reader.cancel().catch(() => {});
      }
    },
  };
}
