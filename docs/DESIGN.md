# nanoroute design

Package: [`nanoroute-ai`](https://www.npmjs.com/package/nanoroute-ai). Entry points: `nanoroute-ai` (core), `nanoroute-ai/chrome`, `nanoroute-ai/cloud`, `nanoroute-ai/server`.

## Problem

AI compute is scarce and expensive, yet most everyday requests (summarize this, tag that, rewrite this email) are small tasks. Meanwhile, browsers and operating systems now ship small language models on the device: Gemini Nano in Chrome and Android, Apple's on-device foundation model, and Phi Silica on Copilot+ PCs. Each has a different API, different hardware requirements, and different quality. Developers who want "on-device when possible, cloud otherwise" must handle detection, routing, fallback and validation per platform.

nanoroute is one API across those models, with automatic, validated fallback to a cloud model.

## Goals

1. One call (`ai.summarize(text)`) that runs locally when possible and in the cloud otherwise.
2. The same result shape, and an honest report of where it ran and why.
3. Never worse than cloud-only: failures and bad local output fall back automatically.
4. Private by policy: `device-only` must never send data off the device.
5. Secure by default: no model keys in clients; the server endpoint is safe to expose.
6. Small and dependency-free on the client.

Non-goals for v0.1: chat sessions and memory, tool calling, multimodal input, non-web platforms.

## Architecture

```
Public API (createAI) ── task functions, streaming, stats, events
   │
Router ── policy → supports → availability (cached) → fits → run with timeout → validate
   │
Providers ── chromeNano (device), cloud (HTTP client) ── future: apple, android, windows
                                  │
                         Server handler (nanoroute/server) ── validation, limits, auth hook
                                  │
                         Model adapters ── openaiCompatible, anthropic, custom
```

## Key decisions

**Task-based API, not just raw prompts.** Because the router knows what is being asked, it can decide per task (classification is safe on a 2B model; open-ended reasoning isn't), use dedicated platform APIs (Chrome's Summarizer and Rewriter), and validate output meaningfully. `prompt` exists as an escape hatch.

**Providers return raw text; core validates.** One quality guard for every provider keeps behavior consistent: `classify` must return an allowed label, `extract` must parse as JSON and match the schema, text tasks must be non-empty. Invalid output is a fallback reason, just like an error.

**Prompts are shared.** `buildPrompt()` is used by on-device providers and by the server, so every model gets identical instructions and results are comparable in evals.

**Cloud calls go through the developer's server.** The `cloud` provider posts a structured task to the developer's endpoint, and the server builds the prompt and calls the model. Keys stay server-side, and because the server only accepts structured tasks (with `prompt` disabled by default), the endpoint can't be abused as a general chatbot.

**Streaming commits on the first chunk.** Fallback is possible until the first non-empty chunk arrives; the timeout bounds time-to-first-chunk. After that, errors surface to the caller on both `textStream` and `final`. This keeps latency low without hiding partial-output failures.

**No surprise downloads.** On-device models may need a large download. nanoroute only downloads when the developer opts in (`allowDownload`) or calls `prepare()` from a user gesture.

**Availability is cached.** "available" is cached for 5 minutes; other states for 10 seconds, so a finished download is picked up quickly. Errors invalidate the cache for that provider.

**Telemetry is a hook, not a service.** `onEvent` and `stats()` give developers the data; nanoroute sends nothing anywhere.

## Wire protocol (client ↔ server)

```
POST /api/ai
{ "task": "summarize", "input": "...", "options": { ... }, "stream": false }

200 { "output": "..." }
4xx/5xx { "error": { "code": "...", "message": "..." } }

stream: true → application/x-ndjson
{"type":"delta","text":"..."}
{"type":"done"}            or   {"type":"error","message":"..."}
```

## Risks

- **Coverage.** Only newer, higher-end devices have built-in models; cloud fallback carries much of the traffic for now.
- **Quality variance.** Different local models behave differently on the same prompt. The v0.2 eval harness exists to measure this per task.
- **Platform churn.** Built-in AI APIs are new and change often. All access is feature-detected, legacy availability strings and quota property names are normalized, and Chrome's `QuotaExceededError` is mapped to an `input-too-large` fallback. Edge implements the same web APIs with its own model, so the Chrome provider is expected to work there too.
- **Platform competition.** Google and Microsoft offer routing within their own stacks. nanoroute's position is the cross-platform layer.

## Roadmap

- v0.2: eval harness (`eval/`): run a fixed task suite on every provider, report accuracy, latency and validity per task.
- v0.3: routing rules informed by eval data; optional PII redaction before cloud calls.
- v0.4+: native providers for Apple (Swift), Android (Kotlin) and Windows, sharing the same task definitions and wire protocol.
