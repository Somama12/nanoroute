# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

First public release of `nanoroute-ai`.

### Added

- `createAI` client with `summarize`, `rewrite`, `classify`, `extract` and `prompt` tasks, plus `run()` for runtime-chosen tasks.
- Routing policies: `prefer-device`, `device-only`, `cloud-only`.
- Quality guard: label matching for `classify`, JSON Schema subset validation for `extract`, non-empty checks for text tasks. Invalid output falls back to the next provider.
- Streaming for text tasks, with fallback allowed until the first chunk.
- Cached availability checks, per-attempt timeouts, cancellation, stats and an `onEvent` hook.
- `nanoroute-ai/chrome`: Gemini Nano via Chrome's Prompt, Summarizer and Rewriter APIs, with context-window checks, session caching and opt-in model downloads.
- `nanoroute-ai/cloud`: client for your backend with NDJSON streaming and bounded retries.
- `nanoroute-ai/server`: Web-standard handler with request validation, size limits, an auth hook and `prompt` disabled by default; `openaiCompatible` and `anthropic` adapters; `toNodeHandler` for Node and Express.
- ESM and CommonJS builds with type definitions.
- Demo app, unit tests, a packed-package smoke test and browser end-to-end tests.
- Live real-model test page (GitHub Pages). Verified 16/16 on Chrome's built-in Gemini Nano (Chrome 157, macOS).
