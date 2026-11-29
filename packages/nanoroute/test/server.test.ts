import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createAI } from "../src/index.js";
import { cloud } from "../src/providers/cloud.js";
import { type ModelAdapter, anthropic, createHandler, openaiCompatible, toNodeHandler } from "../src/server/index.js";
import { collect } from "./helpers.js";

function echoModel(
  overrides: Partial<ModelAdapter> = {},
): ModelAdapter & { seen: Array<{ system: string; user: string }> } {
  const seen: Array<{ system: string; user: string }> = [];
  return {
    id: "echo",
    seen,
    async complete(args) {
      seen.push(args);
      return args.json ? '{"total": 42}' : "cloud says hi";
    },
    async *stream(args) {
      seen.push(args);
      yield "cloud ";
      yield "says hi";
    },
    ...overrides,
  };
}

const post = (body: unknown, init: RequestInit = {}) =>
  new Request("http://test/api/ai", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...init,
  });

describe("createHandler", () => {
  it("serves a task", async () => {
    const model = echoModel();
    const res = await createHandler({ model })(
      post({ task: "summarize", input: "text", options: { length: "short" } }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ output: "cloud says hi" });
    expect(model.seen[0]?.user).toContain("text");
  });

  it("blocks the open-ended prompt task by default", async () => {
    const res = await createHandler({ model: echoModel() })(post({ task: "prompt", input: "write my essay" }));
    expect(res.status).toBe(403);
    const ok = await createHandler({ model: echoModel(), tasks: ["prompt"] })(post({ task: "prompt", input: "hi" }));
    expect(ok.status).toBe(200);
  });

  it("validates requests and limits", async () => {
    const h = createHandler({ model: echoModel(), maxInputChars: 5, maxBodyBytes: 500 });
    expect((await h(new Request("http://t", { method: "GET" }))).status).toBe(405);
    expect((await h(post({ task: "summarize" }))).status).toBe(400);
    expect((await h(post({ task: "summarize", input: "too long" }))).status).toBe(413);
    expect((await h(post({ task: "summarize", input: "x".repeat(600) }))).status).toBe(413);
    const bad = await h(new Request("http://t", { method: "POST", body: "{nope" }));
    expect(bad.status).toBe(400);
  });

  it("supports authorize returning false or a Response", async () => {
    const denied = createHandler({ model: echoModel(), authorize: () => false });
    expect((await denied(post({ task: "summarize", input: "x" }))).status).toBe(401);
    const limited = createHandler({ model: echoModel(), authorize: () => new Response("slow down", { status: 429 }) });
    expect((await limited(post({ task: "summarize", input: "x" }))).status).toBe(429);
  });

  it("hides upstream error details from clients", async () => {
    const onError = vi.fn();
    const model = echoModel({
      complete: async () => {
        throw new Error("secret upstream detail");
      },
    });
    const res = await createHandler({ model, onError })(post({ task: "summarize", input: "x" }));
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain("secret");
    expect(onError).toHaveBeenCalled();
  });

  it("streams NDJSON", async () => {
    const res = await createHandler({ model: echoModel() })(post({ task: "summarize", input: "x", stream: true }));
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    const lines = (await res.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([{ type: "delta", text: "cloud " }, { type: "delta", text: "says hi" }, { type: "done" }]);
  });
});

describe("cloud provider <-> handler (end to end)", () => {
  function wire(model: ModelAdapter = echoModel()) {
    const handler = createHandler({ model, tasks: ["summarize", "extract", "classify", "prompt"] });
    const fetchViaHandler: typeof fetch = async (input, init) => handler(new Request(String(input), init));
    return cloud({ endpoint: "http://app.test/api/ai", fetch: fetchViaHandler });
  }

  it("falls back from an unavailable device to the cloud through the real protocol", async () => {
    const ai = createAI({
      providers: [
        {
          id: "dev",
          location: "device",
          supports: () => true,
          availability: async () => "unavailable",
          run: async () => "never",
        },
        wire(),
      ],
    });
    const r = await ai.summarize("long article");
    expect(r).toMatchObject({ output: "cloud says hi", ranOn: "cloud", provider: "cloud" });

    const e = await ai.extract<{ total: number }>("receipt", {
      schema: { type: "object", properties: { total: { type: "number" } }, required: ["total"] },
    });
    expect(e.output.total).toBe(42);
  });

  it("streams end to end", async () => {
    const ai = createAI({ providers: [wire()] });
    const s = await ai.stream.prompt("hi");
    expect(await collect(s.textStream)).toBe("cloud says hi");
    expect((await s.final).ranOn).toBe("cloud");
  });

  it("turns a mid-stream upstream failure into an error", async () => {
    const model = echoModel({
      async *stream() {
        yield "partial";
        throw new Error("upstream died");
      },
    });
    const ai = createAI({ providers: [wire(model)] });
    const s = await ai.stream.summarize("x");
    await expect(collect(s.textStream)).rejects.toThrow(/Model request failed/);
  });

  it("forwards custom headers", async () => {
    const seen: Headers[] = [];
    const provider = cloud({
      endpoint: "http://app.test/api/ai",
      headers: async () => ({ authorization: "Bearer user-token" }),
      fetch: async (input, init) => {
        seen.push(new Headers(init?.headers));
        return Response.json({ output: "ok" });
      },
    });
    await createAI({ providers: [provider] }).summarize("x");
    expect(seen[0]?.get("authorization")).toBe("Bearer user-token");
  });
});

describe("toNodeHandler", () => {
  it("serves the handler over a real Node HTTP server", async () => {
    const server = createServer(toNodeHandler(createHandler({ model: echoModel() })));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const ai = createAI({ providers: [cloud({ endpoint: `http://127.0.0.1:${port}/api/ai` })] });
      expect((await ai.summarize("x")).output).toBe("cloud says hi");
      const s = await ai.stream.summarize("x");
      expect(await collect(s.textStream)).toBe("cloud says hi");
    } finally {
      server.close();
    }
  });
});

describe("model adapters", () => {
  const sse = (events: string[]) =>
    new Response(events.map((e) => `data: ${e}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  const args = { system: "sys", user: "usr", signal: new AbortController().signal };

  it("openaiCompatible: complete + stream + request shape", async () => {
    const calls: Array<{ url: string; body: any; headers: Headers }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ url: String(input), body, headers: new Headers(init?.headers) });
      if (body.stream) {
        return sse([
          JSON.stringify({ choices: [{ delta: { content: "Hel" } }] }),
          JSON.stringify({ choices: [{ delta: { content: "lo" } }] }),
          "[DONE]",
        ]);
      }
      return Response.json({ choices: [{ message: { content: "Hello" } }] });
    };
    const m = openaiCompatible({ apiKey: "k", model: "m", baseURL: "https://example.test/v1/", fetch: fetchMock });
    expect(await m.complete(args)).toBe("Hello");
    expect(await collect(m.stream!(args))).toBe("Hello");
    expect(calls[0]?.url).toBe("https://example.test/v1/chat/completions");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer k");
    expect(calls[0]?.body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "usr" },
    ]);
  });

  it("anthropic: complete + stream + request shape", async () => {
    const calls: Array<{ url: string; body: any; headers: Headers }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ url: String(input), body, headers: new Headers(init?.headers) });
      if (body.stream) {
        return sse([
          JSON.stringify({ type: "message_start" }),
          JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Hi " } }),
          JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "there" } }),
          JSON.stringify({ type: "message_stop" }),
        ]);
      }
      return Response.json({ content: [{ type: "text", text: "Hi there" }] });
    };
    const m = anthropic({ apiKey: "k", model: "m", fetch: fetchMock });
    expect(await m.complete(args)).toBe("Hi there");
    expect(await collect(m.stream!(args))).toBe("Hi there");
    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]?.headers.get("x-api-key")).toBe("k");
    expect(calls[0]?.body).toMatchObject({ model: "m", system: "sys", max_tokens: 1024 });
  });

  it("surfaces upstream HTTP errors", async () => {
    const m = openaiCompatible({
      apiKey: "k",
      model: "m",
      fetch: async () => new Response("rate limited", { status: 429 }),
    });
    await expect(m.complete(args)).rejects.toThrow(/429/);
  });

  it("requires an explicit model id", () => {
    expect(() => openaiCompatible({ apiKey: "k", model: "" })).toThrow(/model/);
    expect(() => anthropic({ apiKey: "k", model: "" })).toThrow(/model/);
  });
});

describe("hardening", () => {
  it("retries a 503 once, then succeeds", async () => {
    let calls = 0;
    const provider = cloud({
      endpoint: "http://x/api/ai",
      fetch: async () => (++calls === 1 ? new Response("busy", { status: 503 }) : Response.json({ output: "ok" })),
    });
    const r = await createAI({ providers: [provider] }).summarize("x");
    expect(r.output).toBe("ok");
    expect(calls).toBe(2);
  });

  it("retries network errors but not client errors", async () => {
    let net = 0;
    const flaky = cloud({
      endpoint: "http://x/api/ai",
      fetch: async () => {
        if (++net === 1) throw new TypeError("fetch failed");
        return Response.json({ output: "ok" });
      },
    });
    expect((await createAI({ providers: [flaky] }).summarize("x")).output).toBe("ok");

    let bad = 0;
    const invalid = cloud({
      endpoint: "http://x/api/ai",
      fetch: async () => {
        bad++;
        return Response.json({ error: { message: "nope" } }, { status: 400 });
      },
    });
    await expect(createAI({ providers: [invalid] }).summarize("x")).rejects.toThrow(/400: nope/);
    expect(bad).toBe(1);
  });

  it("caps streamed request bodies that have no Content-Length", async () => {
    const big = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 10; i++) c.enqueue(new TextEncoder().encode("x".repeat(100)));
        c.close();
      },
    });
    const req = new Request("http://t", { method: "POST", body: big, duplex: "half" } as RequestInit);
    const res = await createHandler({ model: echoModel(), maxBodyBytes: 500 })(req);
    expect(res.status).toBe(413);
  });

  it("toNodeHandler rejects oversized bodies with 413", async () => {
    const server = createServer(toNodeHandler(createHandler({ model: echoModel() }), { maxBodyBytes: 100 }));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/ai`, {
        method: "POST",
        body: JSON.stringify({ task: "summarize", input: "x".repeat(500) }),
      });
      expect(res.status).toBe(413);
    } finally {
      server.close();
    }
  });
});

describe("toNodeHandler with a body parser (Express)", () => {
  it("reuses req.body that express.json() already parsed", async () => {
    const written: Uint8Array[] = [];
    let status = 0;
    const res = {
      statusCode: 0,
      headersSent: false,
      writableFinished: false,
      setHeader() {},
      write(chunk: Uint8Array) {
        written.push(chunk);
      },
      end() {
        status = res.statusCode;
      },
      on() {},
    };
    const req = {
      method: "POST",
      url: "/api/ai",
      headers: { host: "app.test", "content-type": "application/json", "content-length": "999" },
      body: { task: "summarize", input: "parsed already" },
      async *[Symbol.asyncIterator]() {},
    };
    await toNodeHandler(createHandler({ model: echoModel() }))(req, res);
    expect(status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(written[0]))).toEqual({ output: "cloud says hi" });
  });
});
