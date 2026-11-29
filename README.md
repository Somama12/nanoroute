# nanoroute

**Most AI requests don't need a data center.** nanoroute runs AI tasks on the model already built into the user's device when it can, and falls back to your cloud model when it can't. You write one line of code.

```ts
const { output, ranOn } = await ai.summarize(email);
// ranOn === "device"  → Gemini Nano in Chrome, $0, data never left the laptop
// ranOn === "cloud"   → your server's model, same API, same result shape
```

- **Private by default.** `policy: "device-only"` guarantees data never leaves the device.
- **Validated fallback.** If the local model errors, times out, or returns bad output (invalid JSON, a label that doesn't exist), nanoroute retries on the cloud automatically.
- **No API keys in the browser.** Cloud calls go through a small handler on your server.
- **Tiny.** The client SDK is about 8 KB gzipped, with zero runtime dependencies.

> Status: v0.1, early. Web only (Chrome's built-in Gemini Nano + any cloud model). Apple, Android and Windows providers are on the roadmap.

## How it works

```
your app ──► ai.summarize() ──► router ──► on-device model (Gemini Nano in Chrome)
                                   │            │ unavailable / too long / failed / bad output
                                   │            ▼
                                   └──────► cloud provider ──► your server ──► OpenAI / Claude / Gemini / ...
```

For every request the router checks, in order: the **policy**, whether the provider **supports** the task, whether the model is **available** right now, whether the input **fits** its context window. Then it **runs with a timeout** and **validates** the output. Any failure moves on to the next provider. See [docs/DESIGN.md](docs/DESIGN.md).

## Quick start

### 1. Client

```ts
import { createAI } from "nanoroute";
import { chromeNano } from "nanoroute/chrome";
import { cloud } from "nanoroute/cloud";

export const ai = createAI({
  providers: [chromeNano(), cloud({ endpoint: "/api/ai" })],
});
```

### 2. Server (keeps your model key secret)

Next.js route handler (`app/api/ai/route.ts`):

```ts
import { createHandler, openaiCompatible } from "nanoroute/server";

export const POST = createHandler({
  model: openaiCompatible({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.NANOROUTE_MODEL! }),
});
```

Express / Node:

```ts
import { createHandler, anthropic, toNodeHandler } from "nanoroute/server";

app.post(
  "/api/ai",
  toNodeHandler(createHandler({ model: anthropic({ apiKey: process.env.ANTHROPIC_API_KEY!, model: process.env.NANOROUTE_MODEL! }) })),
);
```

`openaiCompatible` works with any OpenAI-style Chat Completions API: OpenAI, Gemini's OpenAI-compatible endpoint, Groq, Together, Ollama, vLLM. Set `baseURL` accordingly. You always pass the model id explicitly.

The handler works anywhere that speaks Web `Request`/`Response`: Next.js, Cloudflare Workers, Deno, Bun, Hono.

## API

Every task returns `Result<T>`:

```ts
{ output: T; ranOn: "device" | "cloud"; provider: string; latencyMs: number; attempts: Attempt[] }
```

| Task | Example | Output |
|---|---|---|
| `summarize` | `ai.summarize(text, { length: "short", format: "bullets" })` | `string` |
| `rewrite` | `ai.rewrite(text, { tone: "more-formal", length: "shorter" })` | `string` |
| `classify` | `ai.classify(text, { labels: ["work", "personal"] })` | one of your labels (typed) |
| `extract` | `ai.extract<Receipt>(text, { schema })` | JSON matching your schema |
| `prompt` | `ai.prompt(question, { system })` | `string` |

### Streaming

```ts
const s = await ai.stream.summarize(article);
console.log(s.ranOn); // decided before the first chunk
for await (const chunk of s.textStream) render(chunk);
const { latencyMs } = await s.final;
```

Fallback can happen until the first chunk arrives. After that, the stream is committed to that provider.

### Per-call options

```ts
await ai.summarize(medicalNote, {
  policy: "device-only",   // "prefer-device" (default) | "device-only" | "cloud-only"
  deviceTimeoutMs: 10_000, // per-attempt timeouts
  signal: controller.signal,
});
```

### Model downloads

Chrome may report the model as `downloadable`. nanoroute **never starts a download on its own**. Offer a button and call `prepare()` from the click handler:

```ts
button.onclick = () => ai.prepare({ onProgress: (id, fraction) => showProgress(fraction) });
```

### Stats and telemetry

```ts
ai.stats(); // { requests, device, cloud, failed, fallbacks, deviceChars, byTask }

createAI({ providers, onEvent: (e) => analytics.track(e.type, e) });
```

### Errors

When nothing can complete a request, nanoroute throws `NanorouteError` with an `attempts` array explaining each provider's outcome (`unsupported`, `unavailable`, `input-too-large`, `timeout`, `error`, `invalid-output`).

## Server security

`createHandler` is built to be exposed to the internet:

- The open-ended `prompt` task is **off by default**, so your endpoint can't be used as a free chatbot. Enable it with `tasks: [...]`.
- Request bodies are validated, and input and body sizes are capped (`maxInputChars`, `maxBodyBytes`).
- `authorize(request)` lets you plug in auth and rate limiting (return `false` for 401 or any `Response`, e.g. a 429).
- Upstream errors are logged through `onError` and never leaked to clients.

## Writing a provider

A provider is a small object. This is how future platforms (and self-hosted models) plug in:

```ts
import type { Provider } from "nanoroute";

const myProvider: Provider = {
  id: "my-model",
  location: "device",
  supports: (req) => req.task !== "extract",
  availability: async () => "available",
  run: async (req, { signal }) => callMyModel(req, signal), // return raw text
  // optional: stream, fits, prepare
};
```

Validation, fallback, timeouts, stats and events all come from the core. Providers only produce text.

## Where on-device models exist today

| Platform | Built-in model | nanoroute |
|---|---|---|
| Chrome desktop (Windows, macOS, Linux) on capable hardware | Gemini Nano | ✅ `nanoroute/chrome` |
| iPhone 15 Pro+, Apple silicon Macs and iPads | Apple Foundation Models | planned (Swift) |
| Recent Android flagships | Gemini Nano (ML Kit GenAI) | planned (Kotlin) |
| Copilot+ PCs | Phi Silica | planned |

Check each vendor's docs for current requirements; they change often.

## Development

```bash
npm install
npm run check   # typecheck + tests + build
npm run demo    # demo at http://localhost:5173 (copy examples/web-demo/.env.example to .env for a real model)
```

Open the demo in Chrome with built-in AI enabled to see on-device runs. In other browsers, everything falls back to the cloud.

## Roadmap

- [x] v0.1: core router, quality guard, streaming, Chrome provider, cloud provider + server handler, demo
- [ ] v0.2: eval harness: same tasks on every provider, publish quality/latency per task
- [ ] v0.3: per-task routing rules learned from eval results; PII redaction before cloud
- [ ] v0.4+: Swift package (Apple), Kotlin (Android), Windows

## License

[MIT](LICENSE) © 2026 Sahil Siddiqui
