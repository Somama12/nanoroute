import { afterEach, describe, expect, it, vi } from "vitest";
import { createAI } from "../src/index.js";
import { chromeNano } from "../src/providers/chrome.js";
import { collect, fake } from "./helpers.js";

type Globals = Record<string, unknown>;
const G = globalThis as Globals;

function stream(chunks: string[]): ReadableStream<string> {
  return new ReadableStream({
    start(c) {
      chunks.forEach((x) => c.enqueue(x));
      c.close();
    },
  });
}

function installLanguageModel(
  opts: { availability?: string; reply?: string; contextWindow?: number; promptError?: Error } = {},
) {
  const created: Array<{ system?: string }> = [];
  const prompts: Array<{ input: string; constraint?: unknown; omit?: boolean }> = [];
  const makeSession = (system?: string): any => ({
    contextWindow: opts.contextWindow,
    prompt: vi.fn(
      async (input: string, o?: { responseConstraint?: unknown; omitResponseConstraintInput?: boolean }) => {
        prompts.push({ input, constraint: o?.responseConstraint, omit: o?.omitResponseConstraintInput });
        if (opts.promptError) throw opts.promptError;
        return opts.reply ?? "nano reply";
      },
    ),
    promptStreaming: vi.fn(() => stream(["na", "no"])),
    clone: vi.fn(async () => makeSession(system)),
    destroy: vi.fn(),
  });
  G.LanguageModel = {
    availability: vi.fn(async () => opts.availability ?? "available"),
    create: vi.fn(async (o?: { initialPrompts?: Array<{ content: string }>; monitor?: (m: any) => void }) => {
      o?.monitor?.({ addEventListener: (_: string, cb: (e: { loaded: number }) => void) => cb({ loaded: 1 }) });
      const system = o?.initialPrompts?.[0]?.content;
      created.push({ system });
      return makeSession(system);
    }),
  };
  return { created, prompts };
}

afterEach(() => {
  for (const key of ["LanguageModel", "Summarizer", "Rewriter"]) Reflect.deleteProperty(G, key);
});

describe("chromeNano", () => {
  it("reports unavailable when Chrome's APIs are missing (Safari, Firefox, Node)", async () => {
    const p = chromeNano();
    expect(p.supports({ task: "prompt", input: "x", options: {} })).toBe(false);
    expect(await p.availability({ task: "prompt", input: "x", options: {} })).toBe("unavailable");
  });

  it("normalizes legacy availability strings", async () => {
    installLanguageModel({ availability: "after-download" });
    expect(await chromeNano().availability({ task: "prompt", input: "x", options: {} })).toBe("downloadable");
  });

  it("runs classify through the Prompt API with a response constraint", async () => {
    const { prompts } = installLanguageModel({ reply: '"travel"' });
    const ai = createAI({ providers: [chromeNano()] });
    const r = await ai.classify("Trip to Kyoto", { labels: ["work", "travel"] });
    expect(r).toMatchObject({ output: "travel", ranOn: "device", provider: "chrome-nano" });
    expect(prompts[0]?.constraint).toEqual({ type: "string", enum: ["work", "travel"] });
    expect(prompts[0]?.omit).toBe(true);
  });

  it("reuses a base session per system prompt and clones per request", async () => {
    const { created } = installLanguageModel();
    const ai = createAI({ providers: [chromeNano()] });
    await ai.prompt("one");
    await ai.prompt("two");
    expect(created).toHaveLength(1);
  });

  it("uses the Summarizer API for summarize when present", async () => {
    installLanguageModel();
    const summarize = vi.fn(async () => "short summary");
    G.Summarizer = {
      availability: vi.fn(async () => "available"),
      create: vi.fn(async () => ({ summarize, summarizeStreaming: () => stream(["s"]), destroy: vi.fn() })),
    };
    const r = await createAI({ providers: [chromeNano()] }).summarize("long text", {
      format: "bullets",
      length: "short",
    });
    expect(r.output).toBe("short summary");
    expect((G.Summarizer as any).create).toHaveBeenCalledWith(
      expect.objectContaining({ type: "key-points", format: "markdown", length: "short" }),
    );
  });

  it("uses the Prompt API for rewrites with custom instructions", async () => {
    const { prompts } = installLanguageModel({ reply: "rewritten" });
    G.Rewriter = { availability: vi.fn(async () => "available"), create: vi.fn() };
    const r = await createAI({ providers: [chromeNano()] }).rewrite("hey", { instructions: "sound like a pirate" });
    expect(r.output).toBe("rewritten");
    expect((G.Rewriter as any).create).not.toHaveBeenCalled();
    expect(prompts[0]?.input).toContain("pirate");
  });

  it("streams via promptStreaming", async () => {
    installLanguageModel();
    const s = await createAI({ providers: [chromeNano()] }).stream.prompt("hi");
    expect(await collect(s.textStream)).toBe("nano");
  });

  it("routes oversized inputs to the cloud", async () => {
    installLanguageModel({ contextWindow: 100 });
    const nano = chromeNano();
    await nano.prepare!({});
    const cloud = fake({ id: "cloud", location: "cloud", reply: "cloud" });
    const r = await createAI({ providers: [nano, cloud] }).summarize("word ".repeat(500), { policy: "prefer-device" });
    expect(r.ranOn).toBe("cloud");
    expect(r.attempts[0]?.reason).toBe("input-too-large");
  });

  it("treats Chrome's QuotaExceededError as input-too-large and falls back", async () => {
    installLanguageModel({ promptError: new DOMException("too big", "QuotaExceededError") });
    const cloud = fake({ id: "cloud", location: "cloud", reply: '"work"' });
    const r = await createAI({ providers: [chromeNano(), cloud] }).classify("x", { labels: ["work", "fun"] });
    expect(r.ranOn).toBe("cloud");
    expect(r.attempts[0]).toMatchObject({ outcome: "failed", reason: "input-too-large" });
  });

  it("reuses Summarizer instances across calls", async () => {
    const create = vi.fn(async () => ({
      summarize: async () => "s",
      summarizeStreaming: () => stream(["s"]),
      destroy: vi.fn(),
    }));
    G.Summarizer = { availability: vi.fn(async () => "available"), create };
    const ai = createAI({ providers: [chromeNano()] });
    await ai.summarize("a");
    await ai.summarize("b");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("reports download progress from prepare()", async () => {
    installLanguageModel({ availability: "downloadable" });
    const progress: number[] = [];
    await createAI({ providers: [chromeNano()] }).prepare({ onProgress: (_id, f) => progress.push(f) });
    expect(progress).toEqual([1]);
  });
});
