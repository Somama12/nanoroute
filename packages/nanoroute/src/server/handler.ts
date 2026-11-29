import { buildPrompt } from "../prompts.js";
import { RequestValidationError, TEXT_TASKS, parseTaskRequest } from "../request.js";
import type { TaskName, TaskRequest } from "../types.js";
import type { ModelAdapter } from "./types.js";

export interface HandlerOptions {
  /** The model that serves cloud requests. */
  model: ModelAdapter;
  /**
   * Tasks this endpoint accepts. Default: everything except "prompt",
   * so your endpoint can't be used as a free general-purpose chatbot.
   */
  tasks?: readonly TaskName[];
  /** Reject inputs longer than this many characters. Default 32,000. */
  maxInputChars?: number;
  /** Reject request bodies larger than this many bytes. Default 256 KB. */
  maxBodyBytes?: number;
  /** Upstream model timeout in ms. Default 60s. */
  timeoutMs?: number;
  /**
   * Authenticate / rate-limit. Return true to allow, false for 401,
   * or a Response to send as-is (e.g. a 429).
   */
  authorize?: (request: Request) => boolean | Response | Promise<boolean | Response>;
  /** Called for every accepted request (logging, metering). */
  onRequest?: (info: { task: TaskName; inputChars: number; stream: boolean; request: Request }) => void;
  /** Called when the upstream model fails. The client only sees a generic message. */
  onError?: (error: unknown, info: { task: TaskName }) => void;
}

const DEFAULT_TASKS: readonly TaskName[] = ["summarize", "rewrite", "extract", "classify"];

/**
 * Create a Web-standard request handler: `(request: Request) => Promise<Response>`.
 * Works as-is in Next.js route handlers, Cloudflare Workers, Deno, Bun, Hono, and
 * in Node/Express via `toNodeHandler`.
 */
export function createHandler(options: HandlerOptions): (request: Request) => Promise<Response> {
  if (!options?.model) throw new TypeError("createHandler: `model` is required");
  const allowed = new Set(options.tasks ?? DEFAULT_TASKS);
  const maxInputChars = options.maxInputChars ?? 32_000;
  const maxBodyBytes = options.maxBodyBytes ?? 256 * 1024;
  const timeoutMs = options.timeoutMs ?? 60_000;

  return async function handle(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return error(405, "method_not_allowed", "Use POST", { allow: "POST" });
    }

    if (options.authorize) {
      const verdict = await options.authorize(request);
      if (verdict instanceof Response) return verdict;
      if (!verdict) return error(401, "unauthorized", "Unauthorized");
    }

    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > maxBodyBytes) return error(413, "payload_too_large", "Request body is too large");

    let raw: string | null;
    try {
      raw = await readBodyCapped(request, maxBodyBytes);
    } catch {
      return error(400, "bad_request", "Could not read request body");
    }
    if (raw === null) return error(413, "payload_too_large", "Request body is too large");

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return error(400, "bad_request", "Body must be valid JSON");
    }

    let req: TaskRequest;
    try {
      req = parseTaskRequest(body);
    } catch (err) {
      if (err instanceof RequestValidationError) return error(400, "invalid_request", err.message);
      throw err;
    }

    if (!allowed.has(req.task))
      return error(403, "task_not_allowed", `Task "${req.task}" is not enabled on this endpoint`);
    if (req.input.length > maxInputChars) {
      return error(413, "input_too_large", `Input exceeds ${maxInputChars} characters`);
    }

    const stream = (body as { stream?: unknown }).stream === true;
    if (stream && !TEXT_TASKS.has(req.task)) {
      return error(400, "invalid_request", "Streaming is only supported for text tasks");
    }

    options.onRequest?.({ task: req.task, inputChars: req.input.length, stream, request });

    const { system, user } = buildPrompt(req);
    const json = req.task === "extract" ? req.options.schema : undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("Upstream timeout", "TimeoutError")), timeoutMs);
    const onClientAbort = () => controller.abort(request.signal.reason);
    request.signal?.addEventListener?.("abort", onClientAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      request.signal?.removeEventListener?.("abort", onClientAbort);
    };
    const args = { system, user, json, signal: controller.signal };

    if (!stream) {
      try {
        const output = await options.model.complete(args);
        return Response.json({ output }, { headers: { "cache-control": "no-store" } });
      } catch (err) {
        options.onError?.(err, { task: req.task });
        return error(controller.signal.aborted ? 504 : 502, "upstream_error", "Model request failed");
      } finally {
        cleanup();
      }
    }

    const model = options.model;
    const encoder = new TextEncoder();
    const line = (obj: unknown) => encoder.encode(`${JSON.stringify(obj)}\n`);
    const body$ = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        try {
          if (model.stream) {
            for await (const text of model.stream(args)) {
              if (text) ctrl.enqueue(line({ type: "delta", text }));
            }
          } else {
            ctrl.enqueue(line({ type: "delta", text: await model.complete(args) }));
          }
          ctrl.enqueue(line({ type: "done" }));
        } catch (err) {
          options.onError?.(err, { task: req.task });
          ctrl.enqueue(line({ type: "error", message: "Model request failed" }));
        } finally {
          cleanup();
          ctrl.close();
        }
      },
      cancel() {
        controller.abort();
        cleanup();
      },
    });

    return new Response(body$, {
      headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" },
    });
  };
}

/** Read the body as UTF-8, stopping early (null) once it exceeds `max` bytes, even without Content-Length. */
async function readBodyCapped(request: Request, max: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

function error(status: number, code: string, message: string, headers?: Record<string, string>): Response {
  return Response.json({ error: { code, message } }, { status, headers: { "cache-control": "no-store", ...headers } });
}
