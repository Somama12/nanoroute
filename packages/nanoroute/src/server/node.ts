import type { IncomingMessage, ServerResponse } from "node:http";

type WebHandler = (request: Request) => Promise<Response>;

/**
 * Adapt a Web-standard handler to Node's `http` / Express `(req, res)` signature.
 * If a body parser already ran (Express `express.json()`), its parsed body is reused.
 */
export function toNodeHandler(handler: WebHandler) {
  return async function nodeHandler(req: IncomingMessage & { body?: unknown }, res: ServerResponse): Promise<void> {
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });

    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
        else if (value !== undefined) headers.set(key, value);
      }

      let body: string | undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        if (req.body !== undefined) {
          body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
          headers.delete("content-length");
        } else {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          body = Buffer.concat(chunks).toString("utf8");
        }
      }

      const host = req.headers.host ?? "localhost";
      const request = new Request(new URL(req.url ?? "/", `http://${host}`), {
        method: req.method,
        headers,
        body,
        signal: controller.signal,
      });

      const response = await handler(request);
      res.statusCode = response.status;
      response.headers.forEach((value, key) => res.setHeader(key, value));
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
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { code: "internal_error", message: "Internal error" } }));
      } else {
        res.end();
      }
    }
  };
}
