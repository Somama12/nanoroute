import { AttemptError, NanorouteError, describeError } from "./errors.js";
import { type AttemptSignal, abortReason, createAttemptSignal, raceAbort } from "./internal/abort.js";
import { StatsTracker } from "./internal/stats.js";
import { TEXT_TASKS } from "./request.js";
import type {
  Attempt,
  Availability,
  CallOptions,
  ClassifyOptions,
  ClientConfig,
  ExtractOptions,
  FallbackReason,
  Policy,
  PromptOptions,
  Provider,
  Result,
  RewriteOptions,
  Stats,
  StreamResult,
  SummarizeOptions,
  TaskName,
  TaskRequest,
} from "./types.js";
import { validateOutput } from "./validate.js";

export interface AI {
  summarize(input: string, options?: SummarizeOptions & CallOptions): Promise<Result<string>>;
  rewrite(input: string, options?: RewriteOptions & CallOptions): Promise<Result<string>>;
  extract<T = unknown>(input: string, options: ExtractOptions & CallOptions): Promise<Result<T>>;
  classify<L extends string>(input: string, options: ClassifyOptions<L> & CallOptions): Promise<Result<L>>;
  prompt(input: string, options?: PromptOptions & CallOptions): Promise<Result<string>>;
  /** Run any task request. Useful when the task is chosen at runtime. */
  run(req: TaskRequest, options?: CallOptions): Promise<Result<unknown>>;
  /** Streaming variants for text tasks. Fallback can happen until the first chunk arrives. */
  stream: {
    summarize(input: string, options?: SummarizeOptions & CallOptions): Promise<StreamResult>;
    rewrite(input: string, options?: RewriteOptions & CallOptions): Promise<StreamResult>;
    prompt(input: string, options?: PromptOptions & CallOptions): Promise<StreamResult>;
  };
  /** Availability of every provider for a task (default "prompt"). */
  availability(task?: TaskName): Promise<Record<string, Availability>>;
  /** Download/warm on-device models. In browsers, call from a click or key handler. */
  prepare(opts?: { signal?: AbortSignal; onProgress?: (providerId: string, fraction: number) => void }): Promise<void>;
  stats(): Stats;
  resetStats(): void;
}

const CALL_KEYS = ["policy", "signal", "deviceTimeoutMs", "cloudTimeoutMs", "allowDownload"] as const;

const DEFAULTS = {
  policy: "prefer-device" as Policy,
  deviceTimeoutMs: 20_000,
  cloudTimeoutMs: 60_000,
  availabilityTtlMs: 5 * 60_000,
  /** Non-"available" answers are re-checked sooner: downloads finish, flags flip. */
  negativeTtlMs: 10_000,
};

export function createAI(config: ClientConfig): AI {
  if (!config || !Array.isArray(config.providers) || config.providers.length === 0) {
    throw new TypeError("createAI: `providers` must be a non-empty array");
  }
  const ids = new Set<string>();
  for (const p of config.providers) {
    if (ids.has(p.id)) throw new TypeError(`createAI: duplicate provider id "${p.id}"`);
    ids.add(p.id);
  }

  const stats = new StatsTracker();
  const availabilityCache = new Map<string, { value: Availability; expires: number }>();
  const ttl = config.availabilityTtlMs ?? DEFAULTS.availabilityTtlMs;

  const emit: NonNullable<ClientConfig["onEvent"]> = (event) => {
    try {
      config.onEvent?.(event);
    } catch {
      // A broken telemetry hook must never break a request.
    }
  };

  async function getAvailability(p: Provider, req: TaskRequest): Promise<Availability> {
    const key = `${p.id}\u0000${req.task}`;
    const hit = availabilityCache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    let value: Availability;
    try {
      value = await p.availability(req);
    } catch {
      value = "unavailable";
    }
    availabilityCache.set(key, {
      value,
      expires: Date.now() + (value === "available" ? ttl : DEFAULTS.negativeTtlMs),
    });
    return value;
  }

  function invalidate(p: Provider, req: TaskRequest): void {
    availabilityCache.delete(`${p.id}\u0000${req.task}`);
  }

  function resolveCall(options: CallOptions | undefined) {
    return {
      policy: options?.policy ?? config.policy ?? DEFAULTS.policy,
      signal: options?.signal,
      deviceTimeoutMs: options?.deviceTimeoutMs ?? config.deviceTimeoutMs ?? DEFAULTS.deviceTimeoutMs,
      cloudTimeoutMs: options?.cloudTimeoutMs ?? config.cloudTimeoutMs ?? DEFAULTS.cloudTimeoutMs,
      allowDownload: options?.allowDownload ?? config.allowDownload ?? false,
    };
  }

  function candidates(policy: Policy): Provider[] {
    const device = config.providers.filter((p) => p.location === "device");
    const cloud = config.providers.filter((p) => p.location === "cloud");
    if (policy === "device-only") return device;
    if (policy === "cloud-only") return cloud;
    return [...device, ...cloud];
  }

  /** Decide whether a provider is eligible; returns a skip reason or null. */
  async function screen(
    p: Provider,
    req: TaskRequest,
    allowDownload: boolean,
  ): Promise<{ reason: FallbackReason; detail?: string } | null> {
    try {
      if (!p.supports(req)) return { reason: "unsupported" };
    } catch (err) {
      return { reason: "unsupported", detail: describeError(err) };
    }
    const avail = await getAvailability(p, req);
    const downloadOk = allowDownload && (avail === "downloadable" || avail === "downloading");
    if (avail !== "available" && !downloadOk) {
      // Only mention the state when it adds information (e.g. "downloadable").
      return avail === "unavailable" ? { reason: "unavailable" } : { reason: "unavailable", detail: avail };
    }
    try {
      if (p.fits && !(await p.fits(req))) return { reason: "input-too-large" };
    } catch {
      // If we can't measure, let the attempt decide.
    }
    return null;
  }

  function classify(err: unknown, attempt: AttemptSignal): { reason: FallbackReason; detail: string } {
    if (attempt.timedOut()) return { reason: "timeout", detail: describeError(err) };
    if (err instanceof AttemptError) return { reason: err.reason, detail: err.message };
    return { reason: "error", detail: describeError(err) };
  }

  function record(task: TaskName, attempts: Attempt[], attempt: Attempt): void {
    attempts.push(attempt);
    emit({ type: "attempt", task, attempt });
  }

  function fail(req: TaskRequest, attempts: Attempt[], policy: Policy): never {
    const tried = attempts.map((a) => `${a.provider}: ${a.reason ?? a.outcome}${a.detail ? ` (${a.detail})` : ""}`);
    const message =
      attempts.length === 0
        ? `No providers allowed by policy "${policy}" for task "${req.task}"`
        : `No provider could complete "${req.task}". Tried: ${tried.join("; ")}`;
    stats.record(req.task, "failed", { fellBack: attempts.length > 1 });
    emit({ type: "error", task: req.task, attempts, message });
    throw new NanorouteError(message, attempts);
  }

  function succeed<T>(
    req: TaskRequest,
    p: Provider,
    output: T,
    raw: string,
    startedAt: number,
    attempts: Attempt[],
  ): Result<T> {
    const result: Result<T> = {
      output,
      ranOn: p.location,
      provider: p.id,
      latencyMs: Math.round(now() - startedAt),
      attempts,
    };
    stats.record(req.task, p.location, {
      fellBack: attempts.some((a) => a.outcome === "failed"),
      deviceChars: p.location === "device" ? req.input.length + raw.length : 0,
    });
    const { output: _omit, ...meta } = result;
    emit({ type: "complete", task: req.task, result: meta });
    return result;
  }

  async function execute(req: TaskRequest, options?: CallOptions): Promise<Result<unknown>> {
    const call = resolveCall(options);
    const startedAt = now();
    const attempts: Attempt[] = [];

    for (const p of candidates(call.policy)) {
      throwIfAborted(call.signal);
      const skip = await screen(p, req, call.allowDownload);
      if (skip) {
        record(req.task, attempts, { provider: p.id, location: p.location, outcome: "skipped", ...skip });
        continue;
      }

      const timeout = p.location === "device" ? call.deviceTimeoutMs : call.cloudTimeoutMs;
      const attempt = createAttemptSignal(call.signal, timeout);
      const t0 = now();
      try {
        const raw = await raceAbort(
          p.run(req, { signal: attempt.signal, allowDownload: call.allowDownload }),
          attempt.signal,
        );
        const output = validateOutput(req, raw);
        record(req.task, attempts, {
          provider: p.id,
          location: p.location,
          outcome: "succeeded",
          latencyMs: Math.round(now() - t0),
        });
        return succeed(req, p, output, raw, startedAt, attempts);
      } catch (err) {
        if (call.signal?.aborted) throw abortReason(call.signal);
        const { reason, detail } = classify(err, attempt);
        if (reason === "error" || reason === "unavailable") invalidate(p, req);
        record(req.task, attempts, {
          provider: p.id,
          location: p.location,
          outcome: "failed",
          reason,
          detail,
          latencyMs: Math.round(now() - t0),
        });
      } finally {
        attempt.dispose();
      }
    }
    return fail(req, attempts, call.policy);
  }

  async function executeStream(req: TaskRequest, options?: CallOptions): Promise<StreamResult> {
    if (!TEXT_TASKS.has(req.task)) throw new TypeError(`Streaming is only supported for text tasks, not "${req.task}"`);
    const call = resolveCall(options);
    const startedAt = now();
    const attempts: Attempt[] = [];

    for (const p of candidates(call.policy)) {
      throwIfAborted(call.signal);
      const skip = await screen(p, req, call.allowDownload);
      if (skip) {
        record(req.task, attempts, { provider: p.id, location: p.location, outcome: "skipped", ...skip });
        continue;
      }

      const timeout = p.location === "device" ? call.deviceTimeoutMs : call.cloudTimeoutMs;
      const attempt = createAttemptSignal(call.signal, timeout);
      const ctx = { signal: attempt.signal, allowDownload: call.allowDownload };
      const t0 = now();

      let iterator: AsyncIterator<string> | undefined;
      let first: IteratorResult<string>;
      try {
        const source: AsyncIterable<string> = p.stream
          ? p.stream(req, ctx)
          : (async function* () {
              yield await p.run(req, ctx);
            })();
        iterator = source[Symbol.asyncIterator]();
        // Fallback window: until the first non-empty chunk, any failure moves on to the next provider.
        do {
          first = await raceAbort(iterator.next(), attempt.signal);
        } while (!first.done && first.value === "");
        if (first.done) throw new AttemptError("invalid-output", "Model returned empty text");
      } catch (err) {
        attempt.dispose();
        void iterator?.return?.()?.catch(() => {});
        if (call.signal?.aborted) throw abortReason(call.signal);
        const { reason, detail } = classify(err, attempt);
        if (reason === "error" || reason === "unavailable") invalidate(p, req);
        record(req.task, attempts, {
          provider: p.id,
          location: p.location,
          outcome: "failed",
          reason,
          detail,
          latencyMs: Math.round(now() - t0),
        });
        continue;
      }

      // Committed to this provider. The timeout only bounded time-to-first-chunk.
      attempt.clearTimer();
      record(req.task, attempts, {
        provider: p.id,
        location: p.location,
        outcome: "succeeded",
        latencyMs: Math.round(now() - t0),
      });

      let resolveFinal!: (r: Result<string>) => void;
      let rejectFinal!: (e: unknown) => void;
      const final = new Promise<Result<string>>((res, rej) => {
        resolveFinal = res;
        rejectFinal = rej;
      });
      final.catch(() => {}); // avoid unhandled rejections if the caller never awaits `final`

      const firstChunk = first.value;
      const it = iterator!;
      let consumed = false;
      const textStream: AsyncIterable<string> = {
        [Symbol.asyncIterator]() {
          if (consumed) throw new Error("textStream can only be iterated once");
          consumed = true;
          return (async function* () {
            let full = firstChunk;
            try {
              yield firstChunk;
              while (true) {
                const next = await raceAbort(it.next(), attempt.signal);
                if (next.done) break;
                full += next.value;
                yield next.value;
              }
              const output = validateOutput(req, full) as string;
              resolveFinal(succeed(req, p, output, full, startedAt, attempts));
            } catch (err) {
              stats.record(req.task, "failed", { fellBack: false });
              emit({ type: "error", task: req.task, attempts, message: describeError(err) });
              rejectFinal(err);
              throw err;
            } finally {
              attempt.dispose();
              void it.return?.()?.catch(() => {});
            }
          })();
        },
      };

      return { ranOn: p.location, provider: p.id, textStream, final };
    }
    return fail(req, attempts, call.policy);
  }

  function split<O extends object>(options: (O & CallOptions) | undefined): [O, CallOptions] {
    const taskOptions: Record<string, unknown> = {};
    const callOptions: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(options ?? {})) {
      if ((CALL_KEYS as readonly string[]).includes(k)) callOptions[k] = v;
      else taskOptions[k] = v;
    }
    return [taskOptions as O, callOptions as CallOptions];
  }

  function textRequest(task: "summarize" | "rewrite" | "prompt", input: string, options: object | undefined) {
    assertInput(input);
    const [taskOptions, callOptions] = split(options);
    return [{ task, input, options: taskOptions } as TaskRequest, callOptions] as const;
  }

  return {
    async summarize(input, options) {
      const [req, call] = textRequest("summarize", input, options);
      return (await execute(req, call)) as Result<string>;
    },
    async rewrite(input, options) {
      const [req, call] = textRequest("rewrite", input, options);
      return (await execute(req, call)) as Result<string>;
    },
    async prompt(input, options) {
      const [req, call] = textRequest("prompt", input, options);
      return (await execute(req, call)) as Result<string>;
    },
    async extract<T>(input: string, options: ExtractOptions & CallOptions) {
      assertInput(input);
      const [taskOptions, call] = split<ExtractOptions>(options);
      if (!taskOptions.schema || typeof taskOptions.schema !== "object") {
        throw new TypeError("extract: `schema` is required");
      }
      return (await execute({ task: "extract", input, options: taskOptions }, call)) as Result<T>;
    },
    async classify<L extends string>(input: string, options: ClassifyOptions<L> & CallOptions) {
      assertInput(input);
      const [taskOptions, call] = split<ClassifyOptions<L>>(options);
      if (!Array.isArray(taskOptions.labels) || taskOptions.labels.length < 2) {
        throw new TypeError("classify: `labels` must contain at least 2 labels");
      }
      return (await execute({ task: "classify", input, options: taskOptions }, call)) as Result<L>;
    },
    run(req, options) {
      assertInput(req.input);
      return execute(req, options);
    },
    stream: {
      summarize(input, options) {
        return executeStream(...textRequest("summarize", input, options));
      },
      rewrite(input, options) {
        return executeStream(...textRequest("rewrite", input, options));
      },
      prompt(input, options) {
        return executeStream(...textRequest("prompt", input, options));
      },
    },
    async availability(task = "prompt") {
      const probe = probeRequest(task);
      const entries = await Promise.all(
        config.providers.map(
          async (p) => [p.id, p.supports(probe) ? await getAvailability(p, probe) : "unavailable"] as const,
        ),
      );
      return Object.fromEntries(entries);
    },
    async prepare(opts) {
      await Promise.all(
        config.providers
          .filter((p) => p.location === "device" && p.prepare)
          .map((p) =>
            p.prepare!({
              signal: opts?.signal,
              onProgress: (f) => opts?.onProgress?.(p.id, f),
            }).finally(() => {
              for (const key of availabilityCache.keys())
                if (key.startsWith(`${p.id}\u0000`)) availabilityCache.delete(key);
            }),
          ),
      );
    },
    stats: () => stats.snapshot(),
    resetStats: () => stats.reset(),
  };
}

function probeRequest(task: TaskName): TaskRequest {
  switch (task) {
    case "extract":
      return { task, input: "x", options: { schema: { type: "object" } } };
    case "classify":
      return { task, input: "x", options: { labels: ["a", "b"] } };
    default:
      return { task, input: "x", options: {} } as TaskRequest;
  }
}

function assertInput(input: unknown): void {
  if (typeof input !== "string" || input.trim() === "") throw new TypeError("input must be a non-empty string");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}
