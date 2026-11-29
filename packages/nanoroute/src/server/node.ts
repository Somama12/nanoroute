type WebHandler = (request: Request) => Promise<Response>;

/**
 * The parts of Node's `IncomingMessage` this adapter uses. Declared structurally so that
 * nanoroute's types don't require `@types/node` (e.g. for Cloudflare Workers or Deno users).
 */
export interface NodeLikeRequest extends AsyncIterable<Uint8Array | string> {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  /** Set by body parsers such as `express.json()`. */
  body?: unknown;
  destroy?(): void;
}

/** The parts of Node's `ServerResponse` this adapter uses. */
export interface NodeLikeResponse {
  statusCode: number;
  readonly headersSent: boolean;
  readonly writableFinished: boolean;
  setHeader(name: string, value: string): unknown;
  write(chunk: Uint8Array): unknown;
  end(chunk?: string): unknown;
  on(event: "close", listener: () => void): unknown;
}

export interface NodeHandlerOptions {
  /** Stop reading request bodies past this many bytes (responds 413). Default 1 MB. */
  maxBodyBytes?: number;
}

/**
 * Adapt a Web-standard handler to Node's `http` / Express `(req, res)` signature.
 * If a body parser already ran (Express `express.json()`), its parsed body is reused.
 */
export function toNodeHandler(handler: WebHandler, options: NodeHandlerOptions = {}) {
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const encoder = new TextEncoder();

  function sendJson(res: NodeLikeResponse, status: number, code: string, message: string): void {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: { code, message } }));
  }

  return async function nodeHandler(req: NodeLikeRequest, res: NodeLikeResponse): Promise<void> {
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });

    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const v of value) headers.append(key, v);
        } else if (value !== undefined) {
          headers.set(key, value);
        }
      }

      let body: string | undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        if (req.body !== undefined) {
          body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
          headers.delete("content-length");
        } else {
          const chunks: Uint8Array[] = [];
          let size = 0;
          for await (const chunk of req) {
            const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
            size += bytes.byteLength;
            if (size > maxBodyBytes) {
              sendJson(res, 413, "payload_too_large", "Request body is too large");
              req.destroy?.();
              return;
            }
            chunks.push(bytes);
          }
          const all = new Uint8Array(size);
          let offset = 0;
          for (const c of chunks) {
            all.set(c, offset);
            offset += c.byteLength;
          }
          body = new TextDecoder().decode(all);
        }
      }

      const host = typeof req.headers.host === "string" ? req.headers.host : "localhost";
      const request = new Request(new URL(req.url ?? "/", `http://${host}`), {
        method: req.method,
        headers,
        body,
        signal: controller.signal,
      });

      const response = await handler(request);
      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      if (!response.body) {
        res.end();
        return;
      }
      const reader = response.body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
    } catch {
      if (!res.headersSent) sendJson(res, 500, "internal_error", "Internal error");
      else res.end();
    }
  };
}
