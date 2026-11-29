/**
 * Real-model test suite for nanoroute-ai. Runs in the browser against Chrome's built-in Gemini Nano.
 * Device tests use policy "device-only", so they can only pass if the on-device model actually works.
 */
import { NanorouteError, type Provider, type Result, createAI } from "nanoroute-ai";
import { chromeNano } from "nanoroute-ai/chrome";

type Check = (output: unknown) => boolean;
interface Row {
  name: string;
  pass: boolean;
  ranOn?: string;
  provider?: string;
  latencyMs?: number;
  output?: string;
  attempts?: string;
  error?: string;
  note?: string;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const g = globalThis as Record<string, any>;

// ---- Environment ---------------------------------------------------------------------------

const lmOptions = {
  expectedInputs: [{ type: "text", languages: ["en"] }],
  expectedOutputs: [{ type: "text", languages: ["en"] }],
};
const summarizerOptions = {
  type: "tldr",
  format: "plain-text",
  length: "short",
  expectedInputLanguages: ["en"],
  outputLanguage: "en",
};

async function probe(): Promise<Record<string, string>> {
  const avail = async (api: string, opts: object) => {
    if (typeof g[api]?.availability !== "function") return "missing";
    try {
      return String(await g[api].availability(opts));
    } catch (e) {
      return `error: ${(e as Error).message}`;
    }
  };
  const chrome = /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? "not Chrome";
  return {
    browser: `${/Edg\//.test(navigator.userAgent) ? "Edge" : "Chrome"} ${chrome}`,
    platform: (navigator as any).userAgentData?.platform ?? navigator.platform,
    "Prompt API (LanguageModel)": await avail("LanguageModel", lmOptions),
    "Summarizer API": await avail("Summarizer", summarizerOptions),
    "Rewriter API": await avail("Rewriter", {}),
  };
}

async function renderEnv() {
  const env = await probe();
  $("env").innerHTML = Object.entries(env)
    .map(([k, v]) => {
      const cls = v === "available" ? "ok" : v === "downloadable" || v === "downloading" ? "warn" : "bad";
      const cell = k === "browser" || k === "platform" ? v : `<span class="badge ${cls}">${v}</span>`;
      return `<tr><th style="width: 240px">${k}</th><td>${cell}</td></tr>`;
    })
    .join("");
  $("download").hidden = !Object.values(env).some((v) => v === "downloadable" || v === "downloading");
  return env;
}

$("download").addEventListener("click", async () => {
  const btn = $<HTMLButtonElement>("download");
  btn.disabled = true;
  const monitor = (m: any) =>
    m.addEventListener("downloadprogress", (e: any) => {
      btn.textContent = `Downloading… ${Math.round((e.total ? e.loaded / e.total : e.loaded) * 100)}%`;
    });
  try {
    if (g.LanguageModel) (await g.LanguageModel.create({ ...lmOptions, monitor })).destroy();
    if (g.Summarizer) (await g.Summarizer.create({ ...summarizerOptions, monitor })).destroy();
  } catch (e) {
    btn.textContent = `Download failed: ${(e as Error).message}`;
  } finally {
    btn.disabled = false;
    await renderEnv();
  }
});

// ---- Test cases ----------------------------------------------------------------------------

const nano = chromeNano();
const device = createAI({ providers: [nano], policy: "device-only", deviceTimeoutMs: 90_000, allowDownload: true });

const mockCloud: Provider = {
  id: "mock-cloud",
  location: "cloud",
  supports: () => true,
  availability: async () => "available",
  run: async () => "mock cloud answer",
};
const hybrid = createAI({ providers: [chromeNano({ id: "chrome-nano-2" }), mockCloud], deviceTimeoutMs: 90_000 });

const ARTICLE =
  "The city council voted 7-2 on Tuesday to approve a new bike lane network covering 40 miles of downtown streets. " +
  "Construction will begin in March and finish by the end of next year, at a cost of $18 million funded mostly by a federal grant. " +
  "Supporters say the lanes will cut traffic deaths and encourage commuting by bike, while two council members argued the plan " +
  "removes too much street parking for local businesses. The mayor said the city will add 300 new parking spaces in two garages to compensate.";

const SUPPORT = ["billing", "shipping", "technical issue", "cancellation"] as const;
const classifyCases: Array<[string, string]> = [
  ["I was charged twice for my subscription this month, please refund one of the charges.", "billing"],
  ["My order still hasn't arrived and the tracking number hasn't updated in five days.", "shipping"],
  ["The app crashes every time I try to upload a photo from my iPhone.", "technical issue"],
  ["Please close my account. I don't want to keep my membership after this month.", "cancellation"],
];

const tests: Array<{ name: string; run: () => Promise<Result<unknown>>; check: Check; note?: string }> = [
  {
    name: "summarize · short paragraph",
    run: () => device.summarize(ARTICLE, { length: "short" }),
    check: (o) => typeof o === "string" && o.length > 20 && o.length < ARTICLE.length,
  },
  {
    name: "summarize · bullets",
    run: () => device.summarize(ARTICLE, { format: "bullets", length: "short" }),
    check: (o) => typeof o === "string" && /^\s*[-*•]/m.test(o),
  },
  {
    name: "rewrite · more formal",
    run: () => device.rewrite("hey, can't make it tmrw, something came up. can we move it?", { tone: "more-formal" }),
    check: (o) => typeof o === "string" && o.length > 15,
  },
  {
    name: "rewrite · custom instructions (Prompt API)",
    run: () =>
      device.rewrite("Our server will be down Saturday from 2 to 4 AM for maintenance.", {
        instructions: "Make it friendly and add a short apology",
      }),
    check: (o) => typeof o === "string" && /saturday/i.test(o),
  },
  ...classifyCases.map(([text, expected]) => ({
    name: `classify · ${expected}`,
    run: () => device.classify(text, { labels: SUPPORT }),
    check: (o: unknown) => o === expected,
  })),
  {
    name: "classify · sentiment",
    run: () =>
      device.classify("Absolutely love the new update, everything feels so much faster!", {
        labels: ["positive", "negative", "neutral"],
      }),
    check: (o) => o === "positive",
  },
  {
    name: "extract · receipt",
    run: () =>
      device.extract(
        "TRADER JOE'S #552\n4021 Hillsboro Pike, Nashville TN\n11/14/2026 6:42 PM\nBANANAS 0.99\nGREEK YOGURT 5.49\nCOFFEE 8.99\nSALMON 7.99\nSUBTOTAL 23.46\nTAX 0.01\nTOTAL $23.47\nVISA ****4417",
        {
          schema: {
            type: "object",
            properties: { store: { type: "string" }, date: { type: "string" }, total: { type: "number" } },
            required: ["store", "date", "total"],
          },
        },
      ),
    check: (o: any) => o?.total === 23.47 && /trader joe/i.test(o?.store ?? ""),
  },
  {
    name: "extract · event",
    run: () =>
      device.extract("Hey! Want to grab lunch with Sam next Thursday at 12:30 at Pinewood Social?", {
        schema: {
          type: "object",
          properties: {
            who: { type: "string" },
            day: { type: "string" },
            time: { type: "string" },
            place: { type: "string" },
          },
          required: ["who", "day", "time", "place"],
        },
      }),
    check: (o: any) => /pinewood/i.test(o?.place ?? "") && /12:30/.test(o?.time ?? ""),
  },
  {
    name: "prompt · simple question",
    run: () => device.prompt("What is the capital of France? Answer with one word."),
    check: (o) => typeof o === "string" && /paris/i.test(o),
  },
  {
    name: "summarize · second call (cached session)",
    run: () => device.summarize(ARTICLE, { length: "short" }),
    check: (o) => typeof o === "string" && o.length > 20,
    note: "compare latency with the first summarize",
  },
  {
    name: "routing · oversized input → cloud",
    run: () => hybrid.summarize("This sentence is filler text for a very long document. ".repeat(900)),
    check: () => true,
    note: "expects ranOn=cloud with reason input-too-large",
  },
];

// ---- Streaming checks ----------------------------------------------------------------------

async function streamTest(name: string, start: () => Promise<any>): Promise<Row> {
  const t0 = performance.now();
  try {
    const s = await start();
    const chunks: string[] = [];
    for await (const c of s.textStream) chunks.push(c);
    const final = await s.final;
    // If Chrome sent cumulative text instead of deltas, later chunks would repeat earlier ones.
    const cumulative = chunks.length > 2 && chunks.slice(1).every((c, i) => c.startsWith(chunks[i]!));
    return {
      name,
      pass: s.ranOn === "device" && final.output.length > 0 && !cumulative,
      ranOn: s.ranOn,
      provider: s.provider,
      latencyMs: Math.round(performance.now() - t0),
      output: final.output,
      note: `${chunks.length} chunks, ${cumulative ? "CUMULATIVE (bug)" : "deltas"}`,
    };
  } catch (e) {
    return failRow(name, e, t0);
  }
}

function failRow(name: string, e: unknown, t0: number): Row {
  return {
    name,
    pass: false,
    latencyMs: Math.round(performance.now() - t0),
    error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
    attempts: e instanceof NanorouteError ? describeAttempts(e.attempts) : undefined,
  };
}

function describeAttempts(attempts: Result<unknown>["attempts"]): string {
  return attempts
    .map((a) => `${a.provider}: ${a.outcome}${a.reason ? ` (${a.reason}${a.detail ? `: ${a.detail}` : ""})` : ""}`)
    .join("; ");
}

// ---- Runner --------------------------------------------------------------------------------

const rows: Row[] = [];
let env: Record<string, string> = {};

function show(text: unknown): string {
  const s = typeof text === "string" ? text : JSON.stringify(text);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

function render() {
  $("results").innerHTML = rows
    .map((r, i) => {
      const badge = r.pass ? '<span class="badge ok">pass</span>' : '<span class="badge bad">fail</span>';
      const detail = r.error
        ? `${r.error}${r.attempts ? `\n${r.attempts}` : ""}`
        : `${r.output ?? ""}${r.note ? `\n— ${r.note}` : ""}${r.attempts ? `\n${r.attempts}` : ""}`;
      return `<tr><td>${i + 1}</td><td>${r.name}</td><td>${badge}</td><td>${r.ranOn ?? "–"}</td><td>${r.latencyMs ?? ""}</td><td class="out">${escapeHtml(detail)}</td></tr>`;
    })
    .join("");
  const passed = rows.filter((r) => r.pass).length;
  $("summary").textContent = `${passed}/${rows.length} passed`;
  const report = { env, passed, total: rows.length, stats: device.stats(), rows };
  $("json").textContent = JSON.stringify(report, null, 2);
  document.title = `nanoroute test: ${passed}/${rows.length}`;
}

function escapeHtml(s: string) {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
}

$("run").addEventListener("click", async () => {
  const runBtn = $<HTMLButtonElement>("run");
  runBtn.disabled = true;
  rows.length = 0;
  device.resetStats();
  env = await renderEnv();
  for (const t of tests) {
    $("summary").textContent = `Running: ${t.name}…`;
    const t0 = performance.now();
    try {
      const r = await t.run();
      const pass = t.check(r.output);
      const expectCloud = t.name.startsWith("routing");
      const routedOk = !expectCloud || (r.ranOn === "cloud" && r.attempts.some((a) => a.reason === "input-too-large"));
      rows.push({
        name: t.name,
        pass: pass && routedOk,
        ranOn: r.ranOn,
        provider: r.provider,
        latencyMs: r.latencyMs,
        output: show(r.output),
        note: t.note,
        attempts: r.attempts.length > 1 || r.ranOn === "cloud" ? describeAttempts(r.attempts) : undefined,
      });
    } catch (e) {
      rows.push({ ...failRow(t.name, e, t0), note: t.note });
    }
    render();
  }
  $("summary").textContent = "Running: streaming…";
  rows.push(await streamTest("stream · summarize", () => device.stream.summarize(ARTICLE, { length: "short" })));
  render();
  rows.push(
    await streamTest("stream · prompt", () => device.stream.prompt("List three primary colors, comma separated.")),
  );
  render();
  runBtn.disabled = false;
  $<HTMLButtonElement>("copy").disabled = false;
});

$("copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("json").textContent ?? "");
  $("copy").textContent = "Copied ✓";
  setTimeout(() => {
    $("copy").textContent = "Copy results";
  }, 1500);
});

void renderEnv().then((e) => {
  env = e;
});
