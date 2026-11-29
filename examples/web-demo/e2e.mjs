#!/usr/bin/env node
/**
 * Browser end-to-end test for the demo, using a real Chrome via playwright-core.
 *
 * Scenarios:
 *  1. No built-in AI (like Safari/Firefox): every task runs in the cloud.
 *  2. Simulated Gemini Nano (injected Chrome AI APIs): tasks run on-device.
 *  3. On-device model returns a bad label: quality guard falls back to the cloud.
 *  4. device-only policy with no local model: the request fails without touching the cloud.
 *
 * Usage: npm run e2e  (from the repo root; builds the SDK first)
 * Set CHROME_PATH to use a specific Chrome binary.
 */
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const here = new URL(".", import.meta.url).pathname;
const chromePath =
  process.env.CHROME_PATH ??
  [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find(existsSync);
if (!chromePath) throw new Error("Chrome not found. Set CHROME_PATH.");

// Injected into the page before it loads: a fake Chrome built-in AI that answers instantly.
const fakeNano = ({ classifyReply }) => {
  const stream = (chunks) =>
    new ReadableStream({
      start(c) {
        for (const x of chunks) c.enqueue(x);
        c.close();
      },
    });
  const session = () => ({
    contextWindow: 6000,
    prompt: async (input) => {
      if (input.includes("Allowed labels")) return classifyReply;
      if (input.includes("JSON Schema"))
        return '{"sender":"Priya","deadline":"Thursday noon","risk":"payments migration"}';
      return "nano: formal rewrite";
    },
    promptStreaming: () => stream(["nano ", "answer"]),
    clone: async () => session(),
    destroy() {},
  });
  self.LanguageModel = { availability: async () => "available", create: async () => session() };
  self.Summarizer = {
    availability: async () => "available",
    create: async () => ({
      summarize: async () => "nano summary",
      summarizeStreaming: () => stream(["nano ", "summary"]),
      destroy() {},
    }),
  };
};

const server = await createServer({
  root: here,
  configFile: `${here}vite.config.ts`,
  logLevel: "error",
  server: { port: 0 },
});
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: chromePath, headless: true });
let failures = 0;

async function scenario(name, init, fn) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  if (init) await page.addInitScript(fakeNano, init);
  try {
    await page.goto(url);
    await fn(page);
    if (errors.length) throw new Error(`page errors: ${errors.join("; ")}`);
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures++;
    console.log(`  ✗ ${name}\n    ${err.message}`);
  } finally {
    await page.close();
  }
}

async function click(page, task) {
  await page.click(`button[data-task="${task}"]`);
  await page.waitForFunction(() => ![...document.querySelectorAll("button[data-task]")].some((b) => b.disabled));
  return {
    badge: (await page.textContent("#where")).trim(),
    output: (await page.textContent("#output")).trim(),
    attempts: (await page.textContent("#attempts")).trim(),
  };
}

function expect(cond, message) {
  if (!cond) throw new Error(message);
}

console.log(`nanoroute demo e2e (${url}, Chrome ${browser.version()})`);

await scenario("no built-in AI: all tasks run in the cloud", null, async (page) => {
  await page.waitForFunction(() => document.querySelector("#avail").textContent !== "checking…");
  expect((await page.textContent("#avail")) === "unavailable", "availability badge should say unavailable");
  const s = await click(page, "summarize");
  expect(s.badge === "cloud" && s.output.startsWith("[mock cloud model]"), `summarize: ${JSON.stringify(s)}`);
  const r = await click(page, "rewrite");
  expect(r.badge === "cloud" && r.output.length > 0, `rewrite: ${JSON.stringify(r)}`);
  const c = await click(page, "classify");
  expect(c.badge === "cloud" && c.output === "Label: status update", `classify: ${JSON.stringify(c)}`);
  const e = await click(page, "extract");
  expect(e.badge === "cloud" && JSON.parse(e.output).sender === "(mock value)", `extract: ${JSON.stringify(e)}`);
  expect((await page.textContent("#s-cloud")) === "4", "stats should count 4 cloud requests");
  expect((await page.textContent("#s-pct")) === "0%", "nothing stayed local");
});

await scenario("simulated Gemini Nano: tasks run on-device", { classifyReply: "request" }, async (page) => {
  await page.waitForFunction(() => document.querySelector("#avail").textContent === "available");
  const s = await click(page, "summarize");
  expect(s.badge === "on-device · $0" && s.output === "nano summary", `summarize: ${JSON.stringify(s)}`);
  const c = await click(page, "classify");
  expect(c.badge === "on-device · $0" && c.output === "Label: request", `classify: ${JSON.stringify(c)}`);
  const e = await click(page, "extract");
  expect(e.badge === "on-device · $0" && JSON.parse(e.output).sender === "Priya", `extract: ${JSON.stringify(e)}`);
  expect((await page.textContent("#s-pct")) === "100%", "everything should have stayed local");
});

await scenario("bad on-device answer falls back to the cloud", { classifyReply: "banana" }, async (page) => {
  await page.waitForFunction(() => document.querySelector("#avail").textContent === "available");
  const c = await click(page, "classify");
  expect(c.badge === "cloud" && c.output === "Label: status update", `classify: ${JSON.stringify(c)}`);
  expect(c.attempts.includes("invalid-output"), `attempts should explain the fallback: ${c.attempts}`);
});

await scenario("device-only with no local model fails instead of using the cloud", null, async (page) => {
  await page.selectOption("#policy", "device-only");
  const s = await click(page, "summarize");
  expect(s.badge === "failed" && s.output.includes("No provider could complete"), `summarize: ${JSON.stringify(s)}`);
  expect((await page.textContent("#s-cloud")) === "0", "cloud must not be used");
});

await browser.close();
await server.close();
if (failures) {
  console.log(`\n${failures} scenario(s) failed`);
  process.exit(1);
}
console.log("\nAll browser scenarios passed.");
