#!/usr/bin/env node
/**
 * Consumer smoke test: packs nanoroute-ai exactly as npm would publish it, installs the tarball
 * into a brand-new project, then uses it from ESM, CommonJS and strict TypeScript.
 *
 * Usage: node scripts/smoke-test.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pkgDir = join(root, "packages/nanoroute");
const work = mkdtempSync(join(tmpdir(), "nanoroute-smoke-"));
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

try {
  console.log("• packing");
  run("npm", ["pack", "--pack-destination", work], pkgDir);
  const tarball = readdirSync(work).find((f) => f.endsWith(".tgz"));
  if (!tarball) throw new Error("npm pack produced no tarball");

  const app = join(work, "app");
  run("mkdir", ["-p", app]);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  console.log("• installing tarball into a fresh project");
  run("npm", ["install", "--no-audit", "--no-fund", join(work, tarball), "typescript@5"], app);

  // A realistic end-to-end flow: device provider unavailable (Node has no Chrome AI) → cloud → server → model.
  const scenario = (importLines) => `${importLines}
const model = {
  id: "fake",
  complete: async ({ user, json }) => (json ? '{"total": 42}' : user.includes("Allowed labels") ? "travel" : "cloud answer"),
  async *stream() { yield "streamed "; yield "answer"; },
};
const handler = createHandler({ model, tasks: ["summarize", "classify", "extract", "prompt"] });
const ai = createAI({
  providers: [chromeNano(), cloud({ endpoint: "http://app.local/api/ai", fetch: async (u, i) => handler(new Request(String(u), i)) })],
});
const s = await ai.summarize("Long text");
if (s.output !== "cloud answer" || s.ranOn !== "cloud" || s.attempts[0].outcome !== "skipped") throw new Error("summarize: " + JSON.stringify(s));
const c = await ai.classify("Trip to Kyoto", { labels: ["work", "travel"] });
if (c.output !== "travel") throw new Error("classify");
const e = await ai.extract("receipt", { schema: { type: "object", properties: { total: { type: "number" } }, required: ["total"] } });
if (e.output.total !== 42) throw new Error("extract");
const st = await ai.stream.prompt("hi");
let text = ""; for await (const chunk of st.textStream) text += chunk;
if (text !== "streamed answer") throw new Error("stream");
let threw = false;
try { await ai.summarize("secret", { policy: "device-only" }); } catch (err) { threw = err instanceof NanorouteError; }
if (!threw) throw new Error("device-only should throw NanorouteError");
if (ai.stats().cloud !== 4) throw new Error("stats");
console.log("ok");
`;

  writeFileSync(
    join(app, "esm.mjs"),
    scenario(`import { createAI, NanorouteError } from "nanoroute-ai";
import { chromeNano } from "nanoroute-ai/chrome";
import { cloud } from "nanoroute-ai/cloud";
import { createHandler } from "nanoroute-ai/server";`),
  );
  writeFileSync(
    join(app, "cjs.cjs"),
    `(async () => {
const { createAI, NanorouteError } = require("nanoroute-ai");
const { chromeNano } = require("nanoroute-ai/chrome");
const { cloud } = require("nanoroute-ai/cloud");
const { createHandler } = require("nanoroute-ai/server");
${scenario("").replace(/^\n/, "")}
})().catch((e) => { console.error(e); process.exit(1); });`,
  );

  for (const file of ["esm.mjs", "cjs.cjs"]) {
    const out = run("node", [file], app).trim();
    if (out !== "ok") throw new Error(`${file} failed: ${out}`);
    console.log(`• ${file}: end-to-end ok`);
  }

  // Strict TypeScript consumer, checked under modern and legacy module resolution.
  writeFileSync(
    join(app, "consumer.ts"),
    `import { createAI, type Result, type Provider } from "nanoroute-ai";
import { chromeNano } from "nanoroute-ai/chrome";
import { cloud } from "nanoroute-ai/cloud";
import { createHandler, openaiCompatible, toNodeHandler } from "nanoroute-ai/server";

const ai = createAI({ providers: [chromeNano(), cloud({ endpoint: "/api/ai" })] });
export async function demo(): Promise<void> {
  const label = await ai.classify("x", { labels: ["work", "personal"] as const });
  const typed: "work" | "personal" = label.output;
  const r: Result<{ total: number }> = await ai.extract<{ total: number }>("x", { schema: { type: "object" } });
  const n: number = r.output.total;
  void typed; void n;
}
export const handler = createHandler({ model: openaiCompatible({ apiKey: "k", model: "m" }) });
export const node = toNodeHandler(handler);
export const custom: Provider = { id: "x", location: "device", supports: () => true, availability: async () => "available", run: async () => "hi" };
`,
  );
  for (const moduleResolution of ["bundler", "nodenext", "node10"]) {
    const module = moduleResolution === "nodenext" ? "nodenext" : moduleResolution === "node10" ? "commonjs" : "esnext";
    run(
      join(app, "node_modules/.bin/tsc"),
      [
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "false",
        "--lib",
        "es2022,dom",
        "--target",
        "es2022",
        "--module",
        module,
        "--moduleResolution",
        moduleResolution,
        ...(moduleResolution === "node10" ? ["--ignoreDeprecations", "5.0"] : []),
        "consumer.ts",
      ],
      app,
    );
    console.log(`• TypeScript (${moduleResolution}): types ok`);
  }
  console.log("\nSmoke test passed.");
} finally {
  rmSync(work, { recursive: true, force: true });
}
