# Contributing to nanoroute

Thanks for your interest! Bug reports, ideas and pull requests are all welcome.

## Getting started

```bash
git clone https://github.com/Somama12/nanoroute.git
cd nanoroute
npm install
npm run check
```

Requires Node 20 or later.

## Project layout

```
packages/nanoroute/   the nanoroute-ai package
  src/client.ts       router, policies, fallback, streaming
  src/validate.ts     quality guard
  src/prompts.ts      prompts shared by every provider
  src/providers/      chrome (on-device) and cloud (client) providers
  src/server/         request handler, model adapters, Node adapter
  test/               unit tests (vitest)
examples/web-demo/    demo app and browser end-to-end tests
scripts/              packed-package smoke test
docs/DESIGN.md        architecture and decisions
```

## Before opening a pull request

1. Add or update tests for your change.
2. Run `npm run check` (lint, typecheck, tests, build, package validation).
3. If you touched packaging or exports, run `npm run smoke`.
4. If you touched the Chrome provider or the demo, run `npm run e2e`.
5. Add a line to `CHANGELOG.md` under "Unreleased".

Formatting and linting use [Biome](https://biomejs.dev). Run `npx biome check --write .` to fix most issues automatically.

## Adding a provider

Providers implement the `Provider` interface in `src/types.ts`. They only produce raw text; validation, fallback, timeouts and stats live in the core. Use `buildPrompt()` so every model receives the same instructions. Include tests with a mocked platform API, as `test/chrome.test.ts` does.

## Reporting bugs

Please include your browser and version, OS, the task and options you called, and the `attempts` array from the result or error.
