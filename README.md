# nanoroute

[![CI](https://github.com/Somama12/nanoroute/actions/workflows/ci.yml/badge.svg)](https://github.com/Somama12/nanoroute/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/Somama12/nanoroute/blob/main/LICENSE)

**Most AI requests don't need a data center.** nanoroute runs AI tasks on the model already built into the user's browser when it can, and falls back to your cloud model when it can't. You write one line of code.

```ts
const { output, ranOn } = await ai.summarize(email);
// ranOn === "device" → Gemini Nano in Chrome: $0, instant, the text never left the laptop
// ranOn === "cloud"  → your server's model: same API, same result shape
```

| Chrome with Gemini Nano | Safari, Firefox, phones, older laptops |
|---|---|
| ![Demo running on-device](https://raw.githubusercontent.com/Somama12/nanoroute/main/docs/demo-device.png) | ![Demo falling back to the cloud](https://raw.githubusercontent.com/Somama12/nanoroute/main/docs/demo-cloud.png) |

<sub>The included demo app. The on-device screenshot uses Chrome's built-in AI APIs with a simulated model, as in the browser tests.</sub>

## Tested on the real Gemini Nano

All 16 tests in the [live test page](https://somama12.github.io/nanoroute/) pass against Chrome's built-in Gemini Nano (Chrome 157, MacBook Pro, `device-only` policy, so nothing could fall back to the cloud):

| Task | Result | Typical latency |
|---|---|---|
| `classify` (support tickets, sentiment) | 5/5 correct | 160–260 ms |
| `prompt` (short answer) | correct | ~170 ms |
| `rewrite` (tone, custom instructions) | 2/2 | 0.7–0.8 s |
| `extract` (receipt, event invite) | 2/2 exact values | 0.7–1.1 s |
| `summarize` (paragraph, bullets) | 2/2 | 1–2.4 s |
| Streaming | real deltas (42 chunks for a summary) | first chunk well under 1 s |
| Oversized input | correctly routed to the cloud | – |

The very first call took about 57 s because Chrome was still downloading the model. After that, every call ran in about a second or less. The Rewriter API wasn't present in this Chrome (it's still in origin trial), so nanoroute automatically used the Prompt API instead.

Open the test page in your own Chrome to reproduce these numbers.

## Why

- **Lower AI bills.** Every request that runs on the user's device costs you nothing.
- **Private by default.** With `policy: "device-only"`, data is guaranteed never to leave the device.
- **Never worse than cloud-only.** If the local model is missing, too small, slow, or returns a bad answer (invalid JSON, a label you didn't allow), nanoroute retries in the cloud automatically.
- **Secure.** Model API keys stay on your server. The browser never sees them.
- **Small.** About 7 KB minified and gzipped on the client, with zero runtime dependencies. ESM and CommonJS, fully typed.

## Install

```bash
npm install nanoroute-ai
```

Requires Node 20+ on the server. Works in any modern browser; on-device runs happen where a built-in model exists (see [Where it runs](#where-it-runs-today)).

## Quick start

**1. Client.** Create one instance and use it anywhere.

```ts
import { createAI } from "nanoroute-ai";
import { chromeNano } from "nanoroute-ai/chrome";
import { cloud } from "nanoroute-ai/cloud";

export const ai = createAI({
  providers: [chromeNano(), cloud({ endpoint: "/api/ai" })],
});

const { output } = await ai.summarize(articleText, { length: "short" });
```

**2. Server.** One route that keeps your model key secret.

Next.js (`app/api/ai/route.ts`):

```ts
import { createHandler, openaiCompatible } from "nanoroute-ai/server";

export const POST = createHandler({
  model: openaiCompatible({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.NANOROUTE_MODEL! }),
});
```

Express or plain Node:

```ts
import { anthropic, createHandler, toNodeHandler } from "nanoroute-ai/server";

const handler = createHandler({
  model: anthropic({ apiKey: process.env.ANTHROPIC_API_KEY!, model: process.env.NANOROUTE_MODEL! }),
});
app.post("/api/ai", toNodeHandler(handler));
```

Cloudflare Workers, Deno, Bun and Hono can use `handler` directly, since it's a standard `(Request) => Promise<Response>`.

`openaiCompatible` works with any OpenAI-style Chat Completions API: OpenAI, Gemini's OpenAI-compatible endpoint, Groq, Together, Ollama, vLLM. Set `baseURL` to point at it. You always pass the model id yourself; nanoroute never guesses one.

### No server? On-device only

```ts
const ai = createAI({ providers: [chromeNano()] });
```

No API key and no backend: it's free, but the feature only works for users whose browser has a built-in model. Check `await ai.availability()` to decide whether to show it.

## How routing works

```
ai.summarize(text)
  └─ for each provider (on-device first, then cloud):
       1. policy     allowed by "prefer-device" | "device-only" | "cloud-only"?
       2. supports   can this provider do this task?
       3. available  is the model ready right now? (cached)
       4. fits       does the input fit the model's context window?
       5. run        with a timeout
       6. validate   is the output usable? (quality guard)
     any failure → next provider
```

Every result tells you exactly what happened:

```ts
{
  output: "…",
  ranOn: "cloud",
  provider: "cloud",
  latencyMs: 812,
  attempts: [
    { provider: "chrome-nano", location: "device", outcome: "failed", reason: "invalid-output", detail: "…" },
    { provider: "cloud", location: "cloud", outcome: "succeeded", latencyMs: 790 },
  ],
}
```

## API

### Tasks

| Task | Example | `output` |
|---|---|---|
| `summarize` | `ai.summarize(text, { length: "short", format: "bullets" })` | `string` |
| `rewrite` | `ai.rewrite(text, { tone: "more-formal", length: "shorter" })` | `string` |
| `classify` | `ai.classify(text, { labels: ["work", "personal"] })` | one of your labels (typed) |
| `extract` | `ai.extract<Receipt>(text, { schema })` | JSON validated against your schema |
| `prompt` | `ai.prompt(question, { system })` | `string` |

`ai.run(taskRequest)` runs a task chosen at runtime.

The quality guard checks every answer: `classify` must return one of your labels, `extract` must be valid JSON matching the schema (a JSON Schema subset: `type`, `properties`, `required`, `items`, `enum`, `additionalProperties`), and text tasks must be non-empty.

### Streaming

```ts
const s = await ai.stream.summarize(article);
console.log(s.ranOn); // decided before the first chunk arrives
for await (const chunk of s.textStream) render(chunk);
const result = await s.final;
```

Available for `summarize`, `rewrite` and `prompt`. Fallback can happen until the first chunk; after that the stream is committed to that provider and errors reach both `textStream` and `final`.

### Options

Per call, mixed in with the task options:

```ts
await ai.summarize(note, {
  policy: "device-only", // "prefer-device" (default) | "device-only" | "cloud-only"
  deviceTimeoutMs: 10_000, // default 20s per on-device attempt
  cloudTimeoutMs: 30_000, // default 60s per cloud attempt
  signal: controller.signal, // cancel; aborts never fall back
});
```

The same keys can be set as defaults in `createAI({ ... })`, along with `allowDownload`, `availabilityTtlMs` and `onEvent`.

### Model downloads

Chrome may report the model as `downloadable`. nanoroute **never starts a large download on its own**. Offer a button, and call `prepare()` from the click handler (Chrome requires a user gesture):

```ts
button.onclick = () => ai.prepare({ onProgress: (providerId, fraction) => showProgress(fraction) });
```

### Stats and telemetry

```ts
ai.stats(); // { requests, device, cloud, failed, fallbacks, deviceChars, byTask }

createAI({ providers, onEvent: (e) => analytics.track(e.type, e) });
```

nanoroute itself sends nothing anywhere. `onEvent` is a hook for your own analytics.

### Errors

If no provider can complete a request, nanoroute throws `NanorouteError`. Its `attempts` array explains each provider's outcome: `unsupported`, `unavailable`, `input-too-large`, `timeout`, `error` or `invalid-output`.

### Cleanup

`chromeNano()` caches on-device sessions for speed. Call `provider.dispose()` to free them (for example, when a single-page app tears down a feature).

## Server security

`createHandler` is designed to be exposed to the internet:

- The open-ended `prompt` task is **off by default**, so your endpoint can't be used as a free general-purpose chatbot. Enable it with `tasks: [...]`.
- Request bodies are validated. Inputs and bodies are size-capped (`maxInputChars`, default 32,000 characters; `maxBodyBytes`, default 256 KB), even for streamed bodies without a `Content-Length`.
- `authorize(request)` plugs in auth and rate limiting: return `false` for a 401, or any `Response` (for example a 429).
- Upstream errors go to `onError` and are never leaked to clients.
- The cloud client retries once on network errors, 408, 429 and 5xx, honoring short `Retry-After` values.

The handler doesn't set CORS headers. Serve it from the same origin as your app, or add CORS in your framework.

## Where it runs today

| Environment | Built-in model | nanoroute |
|---|---|---|
| Chrome desktop (Windows, macOS, Linux) on capable hardware | Gemini Nano | ✅ on-device via `nanoroute-ai/chrome` |
| Microsoft Edge desktop | Edge's built-in model (same web APIs) | expected to work, not yet verified |
| Safari, Firefox, Chrome on Android/iOS | none exposed to websites | ☁️ cloud fallback |
| iPhone 15 Pro+, Apple silicon Macs (native apps) | Apple Foundation Models | planned (Swift) |
| Recent Android flagships (native apps) | Gemini Nano via ML Kit GenAI | planned (Kotlin) |
| Copilot+ PCs (native apps) | Phi Silica | planned |

Chrome's built-in AI needs a desktop with more than 4 GB of GPU memory, or 16 GB of RAM and 4+ CPU cores, plus about 22 GB of free disk space. The Summarizer API ships in Chrome 138+, and the Prompt API is available to websites in recent Chrome releases. These requirements change often, so check [Chrome's built-in AI docs](https://developer.chrome.com/docs/ai/built-in-apis).

### Trying on-device locally

1. Use desktop Chrome on a machine that meets the requirements above.
2. Open `chrome://on-device-internals` to see whether the model is downloaded.
3. Run the demo (`npm run demo`) and click **Download on-device model** if it's offered.
4. If the APIs still aren't available, enable `chrome://flags/#optimization-guide-on-device-model` and `chrome://flags/#prompt-api-for-gemini-nano`, then restart Chrome.

## Writing a provider

A provider is a small object. This is how new platforms and self-hosted models plug in:

```ts
import type { Provider } from "nanoroute-ai";

const myModel: Provider = {
  id: "my-model",
  location: "device",
  supports: (req) => req.task !== "extract",
  availability: async () => "available",
  run: async (req, { signal }) => callMyModel(req, signal), // return raw text
  // optional: stream, fits, prepare
};
```

Validation, fallback, timeouts, stats and events all come from the core. `buildPrompt(req)` gives you the same prompts every built-in provider uses.

## FAQ

**Do my users need an API key?** No. End users just use your app. Only you (the developer) configure a cloud model key, on your server, and only if you want cloud fallback.

**Does it work in Safari or on phones?** Yes. Everything falls back to your cloud model there. On-device runs happen wherever a built-in model is available.

**Is the on-device output as good as a big cloud model?** No, it's a small model. That's why the quality guard exists, and why `classify`, `extract`, `summarize` and `rewrite` (narrow tasks) are the sweet spot.

**CommonJS?** Yes: `require("nanoroute-ai")` works, as do all subpaths.

## Development

```bash
npm install
npm run check   # lint, typecheck, unit tests, build, package validation
npm run smoke   # pack the package, install it into a fresh project, use it from ESM, CJS and TypeScript
npm run e2e     # drive the demo in a real Chrome (set CHROME_PATH if needed)
npm run demo    # demo at http://localhost:5173
```

The demo uses a mock cloud model unless you copy `examples/web-demo/.env.example` to `.env` and add a key. See [docs/DESIGN.md](https://github.com/Somama12/nanoroute/blob/main/docs/DESIGN.md) for architecture and decisions.

## Roadmap

- [x] v0.1: router, quality guard, streaming, Chrome provider, cloud provider and secure server handler, demo
- [ ] Eval harness: run the same tasks on every provider and publish accuracy and latency per task
- [ ] Translation task (Chrome's Translator API) and grounded `answer` task for RAG
- [ ] Ollama provider for desktop apps and dev tools
- [ ] Swift package (Apple Foundation Models), then Android and Windows

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](https://github.com/Somama12/nanoroute/blob/main/CONTRIBUTING.md). To report a security issue, see [SECURITY.md](https://github.com/Somama12/nanoroute/blob/main/SECURITY.md).

## License

[MIT](https://github.com/Somama12/nanoroute/blob/main/LICENSE) © 2026 Sahil Siddiqui
