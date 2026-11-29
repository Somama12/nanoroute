/**
 * On-device provider for Chrome's built-in AI (Gemini Nano).
 *
 * Uses the dedicated Summarizer / Rewriter APIs when a task maps cleanly onto them,
 * and the Prompt API (`LanguageModel`) for everything else. All access is feature-detected,
 * so importing this module is safe in any browser, in workers, and on the server.
 *
 * Chrome docs: https://developer.chrome.com/docs/ai/built-in-apis
 */
import { AttemptError } from "../errors.js";
import { buildPrompt } from "../prompts.js";
import type { Availability, Provider, RunContext, TaskRequest } from "../types.js";

export interface ChromeNanoOptions {
  /** Provider id used in results and stats. Default "chrome-nano". */
  id?: string;
  /** Use the Summarizer/Rewriter task APIs when they fit. Default true. */
  useTaskApis?: boolean;
  /** Language of inputs and outputs, as a BCP 47 tag. Default "en". */
  language?: string;
  /**
   * Conservative token budget for input if the browser doesn't report one.
   * Requests estimated above ~90% of this are routed elsewhere. Default 4000.
   */
  maxInputTokens?: number;
  /** Max cached base sessions (one per distinct system prompt). Default 8. */
  maxCachedSessions?: number;
}

// ---- Minimal structural types for Chrome's built-in AI globals -----------------------

interface LMSession {
  prompt(
    input: string,
    opts?: { signal?: AbortSignal; responseConstraint?: unknown; omitResponseConstraintInput?: boolean },
  ): Promise<string>;
  promptStreaming(input: string, opts?: { signal?: AbortSignal }): ReadableStream<string> | AsyncIterable<string>;
  clone?(opts?: { signal?: AbortSignal }): Promise<LMSession>;
  destroy(): void;
  /** Current name for the context size. */
  contextWindow?: number;
  /** Older name, still seen in some Chrome versions. */
  inputQuota?: number;
}
interface Monitor {
  addEventListener(type: "downloadprogress", cb: (e: { loaded: number; total?: number }) => void): void;
}
interface LanguageModelStatic {
  availability(opts?: object): Promise<Availability>;
  create(opts?: {
    initialPrompts?: Array<{ role: "system" | "user" | "assistant"; content: string }>;
    expectedInputs?: Array<{ type: "text"; languages?: string[] }>;
    expectedOutputs?: Array<{ type: "text"; languages?: string[] }>;
    monitor?: (m: Monitor) => void;
    signal?: AbortSignal;
  }): Promise<LMSession>;
}
interface SummarizerInstance {
  summarize(input: string, opts?: { context?: string; signal?: AbortSignal }): Promise<string>;
  summarizeStreaming(
    input: string,
    opts?: { context?: string; signal?: AbortSignal },
  ): ReadableStream<string> | AsyncIterable<string>;
  destroy(): void;
}
interface SummarizerStatic {
  availability(opts?: object): Promise<Availability>;
  create(opts?: object): Promise<SummarizerInstance>;
}
interface RewriterInstance {
  rewrite(input: string, opts?: { context?: string; signal?: AbortSignal }): Promise<string>;
  rewriteStreaming(
    input: string,
    opts?: { context?: string; signal?: AbortSignal },
  ): ReadableStream<string> | AsyncIterable<string>;
  destroy(): void;
}
interface RewriterStatic {
  availability(opts?: object): Promise<Availability>;
  create(opts?: object): Promise<RewriterInstance>;
}

/** Chrome throws QuotaExceededError when the input doesn't fit the context window. */
function asAttemptError(err: unknown): unknown {
  const name = (err as { name?: string } | null)?.name;
  if (name === "QuotaExceededError") {
    return new AttemptError("input-too-large", "Input exceeds the on-device model's context window");
  }
  return err;
}

function g(): { LanguageModel?: LanguageModelStatic; Summarizer?: SummarizerStatic; Rewriter?: RewriterStatic } {
  return globalThis as never;
}

const NORMALIZE: Record<string, Availability> = {
  available: "available",
  readily: "available",
  downloadable: "downloadable",
  "after-download": "downloadable",
  downloading: "downloading",
  unavailable: "unavailable",
  no: "unavailable",
};

function normalize(value: unknown): Availability {
  return (typeof value === "string" && NORMALIZE[value]) || "unavailable";
}

/** Rough token estimate (~4 chars/token for English). Deliberately conservative. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

async function* iterate(stream: ReadableStream<string> | AsyncIterable<string>): AsyncGenerator<string> {
  if (Symbol.asyncIterator in stream) {
    yield* stream as AsyncIterable<string>;
    return;
  }
  const reader = (stream as ReadableStream<string>).getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

export function chromeNano(options: ChromeNanoOptions = {}): Provider & { dispose(): void } {
  const id = options.id ?? "chrome-nano";
  const language = options.language ?? "en";
  const useTaskApis = options.useTaskApis ?? true;
  const fallbackBudget = options.maxInputTokens ?? 4000;
  const maxCached = Math.max(1, options.maxCachedSessions ?? 8);

  const lmOptions = {
    expectedInputs: [{ type: "text" as const, languages: [language] }],
    expectedOutputs: [{ type: "text" as const, languages: [language] }],
  };

  let reportedQuota: number | undefined;
  const baseSessions = new Map<string, Promise<LMSession>>();
  const taskInstances = new Map<string, Promise<SummarizerInstance | RewriterInstance>>();

  /** Summarizer/Rewriter instances are reusable across calls with the same options; creating them is slow. */
  function taskInstance<T extends SummarizerInstance | RewriterInstance>(
    key: string,
    create: () => Promise<T>,
  ): Promise<T> {
    let pending = taskInstances.get(key);
    if (!pending) {
      if (taskInstances.size >= maxCached) {
        const [oldestKey, oldest] = taskInstances.entries().next().value!;
        taskInstances.delete(oldestKey);
        oldest.then((i) => i.destroy()).catch(() => {});
      }
      pending = create();
      taskInstances.set(key, pending);
      pending.catch(() => taskInstances.delete(key));
    }
    return pending as Promise<T>;
  }

  function summarizer(req: Extract<TaskRequest, { task: "summarize" }>): Promise<SummarizerInstance> {
    const opts = summarizerOptions(req);
    return taskInstance(`s:${JSON.stringify(opts)}`, () => g().Summarizer!.create(opts));
  }

  function rewriter(req: Extract<TaskRequest, { task: "rewrite" }>): Promise<RewriterInstance> {
    const opts = rewriterOptions(req);
    return taskInstance(`r:${JSON.stringify(opts)}`, () => g().Rewriter!.create(opts));
  }

  /** Which Chrome API handles this request. */
  function route(req: TaskRequest): "summarizer" | "rewriter" | "prompt" {
    if (!useTaskApis) return "prompt";
    if (req.task === "summarize" && g().Summarizer) return "summarizer";
    if (req.task === "rewrite" && g().Rewriter && !req.options.instructions) return "rewriter";
    return "prompt";
  }

  function summarizerOptions(req: Extract<TaskRequest, { task: "summarize" }>) {
    return {
      type: req.options.format === "bullets" ? "key-points" : "tldr",
      format: req.options.format === "bullets" ? "markdown" : "plain-text",
      length: req.options.length ?? "medium",
      expectedInputLanguages: [language],
      outputLanguage: language,
    };
  }

  function rewriterOptions(req: Extract<TaskRequest, { task: "rewrite" }>) {
    return {
      tone: req.options.tone ?? "as-is",
      length: req.options.length ?? "as-is",
      format: "as-is",
      expectedInputLanguages: [language],
      outputLanguage: language,
    };
  }

  function responseConstraint(req: TaskRequest): unknown {
    if (req.task === "extract") return req.options.schema;
    if (req.task === "classify") return { type: "string", enum: [...req.options.labels] };
    return undefined;
  }

  async function baseSession(system: string, signal: AbortSignal): Promise<LMSession> {
    const LM = g().LanguageModel;
    if (!LM) throw new Error("Chrome Prompt API (LanguageModel) is not available");
    let pending = baseSessions.get(system);
    if (!pending) {
      if (baseSessions.size >= maxCached) {
        const [oldestKey, oldest] = baseSessions.entries().next().value!;
        baseSessions.delete(oldestKey);
        oldest.then((s) => s.destroy()).catch(() => {});
      }
      // Not tied to the request signal: the base session is shared across requests.
      pending = LM.create({ ...lmOptions, initialPrompts: [{ role: "system", content: system }] });
      baseSessions.set(system, pending);
      pending.then(
        (s) => {
          reportedQuota = s.contextWindow ?? s.inputQuota ?? reportedQuota;
        },
        () => baseSessions.delete(system),
      );
    }
    const base = await pending;
    if (signal.aborted) throw signal.reason;
    return base;
  }

  /** A fresh conversation per request so requests never leak into each other. */
  async function session(system: string, signal: AbortSignal): Promise<LMSession> {
    const base = await baseSession(system, signal);
    if (base.clone) return base.clone({ signal });
    const LM = g().LanguageModel!;
    return LM.create({ ...lmOptions, initialPrompts: [{ role: "system", content: system }], signal });
  }

  async function runInner(req: TaskRequest, ctx: RunContext): Promise<string> {
    const via = route(req);
    const context = (req.options as { context?: string }).context;
    if (via === "summarizer") {
      const s = await summarizer(req as Extract<TaskRequest, { task: "summarize" }>);
      return s.summarize(req.input, { context, signal: ctx.signal });
    }
    if (via === "rewriter") {
      const r = await rewriter(req as Extract<TaskRequest, { task: "rewrite" }>);
      return r.rewrite(req.input, { context, signal: ctx.signal });
    }
    const { system, user } = buildPrompt(req);
    const s = await session(system, ctx.signal);
    try {
      const constraint = responseConstraint(req);
      // The prompt already describes the schema/labels, so don't spend context on it twice.
      return await s.prompt(
        user,
        constraint
          ? { signal: ctx.signal, responseConstraint: constraint, omitResponseConstraintInput: true }
          : { signal: ctx.signal },
      );
    } finally {
      s.destroy();
    }
  }

  async function* streamInner(req: TaskRequest, ctx: RunContext): AsyncGenerator<string> {
    const via = route(req);
    const context = (req.options as { context?: string }).context;
    if (via === "summarizer") {
      const s = await summarizer(req as Extract<TaskRequest, { task: "summarize" }>);
      yield* iterate(s.summarizeStreaming(req.input, { context, signal: ctx.signal }));
      return;
    }
    if (via === "rewriter") {
      const r = await rewriter(req as Extract<TaskRequest, { task: "rewrite" }>);
      yield* iterate(r.rewriteStreaming(req.input, { context, signal: ctx.signal }));
      return;
    }
    const { system, user } = buildPrompt(req);
    const s = await session(system, ctx.signal);
    try {
      yield* iterate(s.promptStreaming(user, { signal: ctx.signal }));
    } finally {
      s.destroy();
    }
  }

  return {
    id,
    location: "device",

    supports(req) {
      if (route(req) !== "prompt") return true;
      return Boolean(g().LanguageModel);
    },

    async availability(req) {
      try {
        switch (route(req)) {
          case "summarizer":
            return normalize(
              await g().Summarizer!.availability(summarizerOptions(req as Extract<TaskRequest, { task: "summarize" }>)),
            );
          case "rewriter":
            return normalize(
              await g().Rewriter!.availability(rewriterOptions(req as Extract<TaskRequest, { task: "rewrite" }>)),
            );
          case "prompt": {
            const LM = g().LanguageModel;
            return LM ? normalize(await LM.availability(lmOptions)) : "unavailable";
          }
        }
      } catch {
        return "unavailable";
      }
    },

    fits(req) {
      const { system, user } = buildPrompt(req);
      const budget = reportedQuota ?? fallbackBudget;
      return estimateTokens(system + user) <= budget * 0.9;
    },

    run(req: TaskRequest, ctx: RunContext): Promise<string> {
      return runInner(req, ctx).catch((err) => {
        throw asAttemptError(err);
      });
    },

    async *stream(req: TaskRequest, ctx: RunContext): AsyncGenerator<string> {
      try {
        yield* streamInner(req, ctx);
      } catch (err) {
        throw asAttemptError(err);
      }
    },

    async prepare({ signal, onProgress } = {}) {
      const LM = g().LanguageModel;
      if (!LM) return;
      const s = await LM.create({
        ...lmOptions,
        signal,
        monitor(m) {
          m.addEventListener("downloadprogress", (e) => onProgress?.(e.total ? e.loaded / e.total : e.loaded));
        },
      });
      reportedQuota = s.contextWindow ?? s.inputQuota ?? reportedQuota;
      s.destroy();
    },

    /** Free all cached on-device sessions (e.g. when your component unmounts). */
    dispose() {
      for (const pending of baseSessions.values()) pending.then((s) => s.destroy()).catch(() => {});
      for (const pending of taskInstances.values()) pending.then((i) => i.destroy()).catch(() => {});
      baseSessions.clear();
      taskInstances.clear();
    },
  };
}
