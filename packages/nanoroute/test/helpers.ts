import type { Availability, Location, Provider, RunContext, TaskRequest } from "../src/types.js";

export interface FakeOptions {
  id: string;
  location: Location;
  availability?: Availability;
  /** Return value, or a function of the request. */
  reply?: string | ((req: TaskRequest) => string);
  /** Throw this instead of replying. */
  error?: Error;
  /** Delay before replying, in ms (respects abort). */
  delayMs?: number;
  /** Stream chunks; if set, `stream` is implemented. */
  chunks?: string[];
  /** Throw after yielding this many chunks. */
  failAfterChunks?: number;
  supports?: (req: TaskRequest) => boolean;
  fits?: boolean;
}

export function fake(opts: FakeOptions): Provider & { calls: TaskRequest[] } {
  const calls: TaskRequest[] = [];
  const wait = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => {
        clearTimeout(t);
        reject(signal.reason);
      });
    });

  const provider: Provider & { calls: TaskRequest[] } = {
    id: opts.id,
    location: opts.location,
    calls,
    supports: opts.supports ?? (() => true),
    availability: async () => opts.availability ?? "available",
    fits: () => opts.fits ?? true,
    async run(req: TaskRequest, ctx: RunContext) {
      calls.push(req);
      if (opts.delayMs) await wait(opts.delayMs, ctx.signal);
      if (opts.error) throw opts.error;
      const r = opts.reply ?? "ok";
      return typeof r === "function" ? r(req) : r;
    },
  };

  if (opts.chunks) {
    provider.stream = async function* (req: TaskRequest, ctx: RunContext) {
      calls.push(req);
      if (opts.delayMs) await wait(opts.delayMs, ctx.signal);
      if (opts.error) throw opts.error;
      let i = 0;
      for (const c of opts.chunks!) {
        if (opts.failAfterChunks !== undefined && i === opts.failAfterChunks) throw new Error("stream broke");
        yield c;
        i++;
      }
    };
  }
  return provider;
}

export async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const c of stream) out += c;
  return out;
}
