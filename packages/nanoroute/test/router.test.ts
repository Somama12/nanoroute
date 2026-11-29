import { describe, expect, it, vi } from "vitest";
import { NanorouteError, type NanorouteEvent, createAI } from "../src/index.js";
import { collect, fake } from "./helpers.js";

describe("routing", () => {
  it("runs on device when the local model is available", async () => {
    const device = fake({ id: "dev", location: "device", reply: "local summary" });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "cloud summary" });
    const ai = createAI({ providers: [device, cloud] });

    const r = await ai.summarize("some long text");
    expect(r.output).toBe("local summary");
    expect(r.ranOn).toBe("device");
    expect(r.provider).toBe("dev");
    expect(cloud.calls).toHaveLength(0);
  });

  it("falls back to cloud when the device model is unavailable", async () => {
    const device = fake({ id: "dev", location: "device", availability: "unavailable" });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "cloud summary" });
    const ai = createAI({ providers: [device, cloud] });

    const r = await ai.summarize("text");
    expect(r.ranOn).toBe("cloud");
    expect(r.attempts[0]).toMatchObject({
      provider: "dev",
      outcome: "skipped",
      reason: "unavailable",
    });
    expect(device.calls).toHaveLength(0);
  });

  it("does not use a downloadable model unless downloads are allowed", async () => {
    const device = fake({ id: "dev", location: "device", availability: "downloadable", reply: "local" });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "cloud" });

    expect((await createAI({ providers: [device, cloud] }).summarize("t")).ranOn).toBe("cloud");
    expect((await createAI({ providers: [device, cloud], allowDownload: true }).summarize("t")).ranOn).toBe("device");
  });

  it("skips providers whose context window is too small", async () => {
    const device = fake({ id: "dev", location: "device", fits: false });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "cloud" });
    const r = await createAI({ providers: [device, cloud] }).summarize("t");
    expect(r.ranOn).toBe("cloud");
    expect(r.attempts[0]?.reason).toBe("input-too-large");
  });

  it("skips providers that don't support the task", async () => {
    const device = fake({ id: "dev", location: "device", supports: (req) => req.task !== "extract" });
    const cloud = fake({ id: "cloud", location: "cloud", reply: '{"a":1}' });
    const r = await createAI({ providers: [device, cloud] }).extract("t", { schema: { type: "object" } });
    expect(r.ranOn).toBe("cloud");
    expect(r.attempts[0]?.reason).toBe("unsupported");
  });

  it("falls back when the device model throws", async () => {
    const device = fake({ id: "dev", location: "device", error: new Error("GPU lost") });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "ok" });
    const r = await createAI({ providers: [device, cloud] }).summarize("t");
    expect(r.ranOn).toBe("cloud");
    expect(r.attempts[0]).toMatchObject({ outcome: "failed", reason: "error", detail: "GPU lost" });
  });

  it("falls back when the device model times out", async () => {
    const device = fake({ id: "dev", location: "device", delayMs: 200, reply: "slow" });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "fast" });
    const r = await createAI({ providers: [device, cloud], deviceTimeoutMs: 20 }).summarize("t");
    expect(r.output).toBe("fast");
    expect(r.attempts[0]?.reason).toBe("timeout");
  });

  it("respects device-only policy and never calls the cloud", async () => {
    const device = fake({ id: "dev", location: "device", availability: "unavailable" });
    const cloud = fake({ id: "cloud", location: "cloud" });
    const ai = createAI({ providers: [device, cloud] });
    await expect(ai.summarize("private notes", { policy: "device-only" })).rejects.toBeInstanceOf(NanorouteError);
    expect(cloud.calls).toHaveLength(0);
  });

  it("respects cloud-only policy", async () => {
    const device = fake({ id: "dev", location: "device" });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "c" });
    const r = await createAI({ providers: [device, cloud], policy: "cloud-only" }).summarize("t");
    expect(r.ranOn).toBe("cloud");
    expect(device.calls).toHaveLength(0);
  });

  it("throws NanorouteError with every attempt when nothing works", async () => {
    const device = fake({ id: "dev", location: "device", error: new Error("boom") });
    const cloud = fake({ id: "cloud", location: "cloud", error: new Error("503") });
    const err = await createAI({ providers: [device, cloud] })
      .summarize("t")
      .catch((e) => e);
    expect(err).toBeInstanceOf(NanorouteError);
    expect(err.attempts.map((a: { provider: string }) => a.provider)).toEqual(["dev", "cloud"]);
  });

  it("propagates caller aborts instead of falling back", async () => {
    const device = fake({ id: "dev", location: "device", delayMs: 500 });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "c" });
    const controller = new AbortController();
    const p = createAI({ providers: [device, cloud] }).summarize("t", { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("user cancelled")), 10);
    await expect(p).rejects.toThrow("user cancelled");
    expect(cloud.calls).toHaveLength(0);
  });

  it("does not pass call options to providers as task options", async () => {
    const device = fake({ id: "dev", location: "device" });
    await createAI({ providers: [device] }).summarize("t", {
      length: "short",
      policy: "device-only",
      deviceTimeoutMs: 999,
    });
    expect(device.calls[0]?.options).toEqual({ length: "short" });
  });
});

describe("quality guard", () => {
  it("falls back when classify output is not an allowed label", async () => {
    const device = fake({ id: "dev", location: "device", reply: "I think it is a recipe or maybe travel" });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "travel" });
    const r = await createAI({ providers: [device, cloud] }).classify("Trip to Kyoto", {
      labels: ["work", "recipe", "travel"],
    });
    expect(r.output).toBe("travel");
    expect(r.attempts[0]).toMatchObject({ provider: "dev", outcome: "failed", reason: "invalid-output" });
  });

  it("accepts a tolerant classify match on device", async () => {
    const device = fake({ id: "dev", location: "device", reply: '"Travel".' });
    const r = await createAI({ providers: [device] }).classify("Trip", { labels: ["work", "travel"] as const });
    expect(r.output).toBe("travel");
  });

  it("falls back when extract output breaks the schema", async () => {
    const schema = {
      type: "object" as const,
      properties: { amount: { type: "number" as const }, store: { type: "string" as const } },
      required: ["amount", "store"],
    };
    const device = fake({ id: "dev", location: "device", reply: '{"amount":"twelve"}' });
    const cloud = fake({ id: "cloud", location: "cloud", reply: '```json\n{"amount":12.5,"store":"Kroger"}\n```' });
    const r = await createAI({ providers: [device, cloud] }).extract<{ amount: number; store: string }>("receipt", {
      schema,
    });
    expect(r.output).toEqual({ amount: 12.5, store: "Kroger" });
    expect(r.ranOn).toBe("cloud");
  });

  it("falls back on empty text", async () => {
    const device = fake({ id: "dev", location: "device", reply: "   " });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "real" });
    expect((await createAI({ providers: [device, cloud] }).rewrite("t")).output).toBe("real");
  });
});

describe("streaming", () => {
  it("streams from the device", async () => {
    const device = fake({ id: "dev", location: "device", chunks: ["Hel", "lo"] });
    const s = await createAI({ providers: [device] }).stream.summarize("t");
    expect(s.ranOn).toBe("device");
    expect(await collect(s.textStream)).toBe("Hello");
    expect((await s.final).output).toBe("Hello");
  });

  it("falls back before the first chunk", async () => {
    const device = fake({ id: "dev", location: "device", chunks: ["x"], error: new Error("no session") });
    const cloud = fake({ id: "cloud", location: "cloud", chunks: ["from ", "cloud"] });
    const s = await createAI({ providers: [device, cloud] }).stream.prompt("hi", { policy: "prefer-device" });
    expect(s.ranOn).toBe("cloud");
    expect(await collect(s.textStream)).toBe("from cloud");
    const final = await s.final;
    expect(final.attempts.map((a) => a.outcome)).toEqual(["failed", "succeeded"]);
  });

  it("falls back when the first chunk is too slow", async () => {
    const device = fake({ id: "dev", location: "device", chunks: ["late"], delayMs: 200 });
    const cloud = fake({ id: "cloud", location: "cloud", chunks: ["fast"] });
    const s = await createAI({ providers: [device, cloud], deviceTimeoutMs: 20 }).stream.summarize("t");
    expect(s.ranOn).toBe("cloud");
    expect(await collect(s.textStream)).toBe("fast");
  });

  it("surfaces mid-stream failures on both the stream and `final`", async () => {
    const device = fake({ id: "dev", location: "device", chunks: ["a", "b", "c"], failAfterChunks: 1 });
    const s = await createAI({ providers: [device] }).stream.summarize("t");
    await expect(collect(s.textStream)).rejects.toThrow("stream broke");
    await expect(s.final).rejects.toThrow("stream broke");
  });

  it("uses run() as a single chunk for providers without streaming", async () => {
    const cloud = fake({ id: "cloud", location: "cloud", reply: "whole answer" });
    const s = await createAI({ providers: [cloud] }).stream.rewrite("t");
    expect(await collect(s.textStream)).toBe("whole answer");
  });

  it("run() executes runtime-chosen task requests", async () => {
    const ai = createAI({ providers: [fake({ id: "d", location: "device", reply: '{"ok":true}' })] });
    const r = await ai.run({ task: "extract", input: "x", options: { schema: { type: "object" } } });
    expect(r.output).toEqual({ ok: true });
  });
});

describe("stats, events, availability", () => {
  it("tracks where requests ran", async () => {
    const device = fake({ id: "dev", location: "device", reply: "ok" });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "ok" });
    const ai = createAI({ providers: [device, cloud] });
    await ai.summarize("12345");
    await ai.summarize("t", { policy: "cloud-only" });
    const s = ai.stats();
    expect(s).toMatchObject({ requests: 2, device: 1, cloud: 1, failed: 0 });
    expect(s.deviceChars).toBe(7);
    expect(s.byTask.summarize).toEqual({ device: 1, cloud: 1, failed: 0 });
    ai.resetStats();
    expect(ai.stats().requests).toBe(0);
  });

  it("emits events and survives a throwing hook", async () => {
    const events: NanorouteEvent["type"][] = [];
    const ai = createAI({
      providers: [fake({ id: "dev", location: "device" })],
      onEvent: (e) => {
        events.push(e.type);
        throw new Error("telemetry down");
      },
    });
    await ai.summarize("t");
    expect(events).toEqual(["attempt", "complete"]);
  });

  it("caches availability", async () => {
    const device = fake({ id: "dev", location: "device" });
    const spy = vi.spyOn(device, "availability");
    const ai = createAI({ providers: [device] });
    await ai.summarize("a");
    await ai.summarize("b");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await ai.availability("summarize")).toEqual({ dev: "available" });
  });

  it("validates configuration and inputs", () => {
    expect(() => createAI({ providers: [] })).toThrow();
    const p = fake({ id: "same", location: "device" });
    expect(() => createAI({ providers: [p, p] })).toThrow(/duplicate/);
    const ai = createAI({ providers: [p] });
    return expect(ai.summarize("  ")).rejects.toThrow(/non-empty/);
  });
});

describe("robustness", () => {
  it("falls back when a provider's stream() throws synchronously", async () => {
    const broken = fake({ id: "dev", location: "device" });
    broken.stream = () => {
      throw new Error("sync boom");
    };
    const cloud = fake({ id: "cloud", location: "cloud", chunks: ["ok"] });
    const s = await createAI({ providers: [broken, cloud] }).stream.summarize("t");
    expect(s.ranOn).toBe("cloud");
    expect(await collect(s.textStream)).toBe("ok");
  });

  it("falls back when availability() throws", async () => {
    const device = fake({ id: "dev", location: "device" });
    device.availability = async () => {
      throw new Error("probe failed");
    };
    const cloud = fake({ id: "cloud", location: "cloud", reply: "c" });
    expect((await createAI({ providers: [device, cloud] }).summarize("t")).ranOn).toBe("cloud");
  });
});

describe("misbehaving providers", () => {
  it("skips a provider whose supports() throws", async () => {
    const weird = fake({ id: "dev", location: "device" });
    weird.supports = () => {
      throw new Error("bad provider");
    };
    const cloud = fake({ id: "cloud", location: "cloud", reply: "c" });
    const r = await createAI({ providers: [weird, cloud] }).summarize("t");
    expect(r.ranOn).toBe("cloud");
    expect(r.attempts[0]).toMatchObject({ outcome: "skipped", reason: "unsupported", detail: "bad provider" });
  });
});

describe("attempt details", () => {
  it("explains why a downloadable model was skipped", async () => {
    const device = fake({ id: "dev", location: "device", availability: "downloadable" });
    const cloud = fake({ id: "cloud", location: "cloud", reply: "c" });
    const r = await createAI({ providers: [device, cloud] }).summarize("t");
    expect(r.attempts[0]).toMatchObject({ reason: "unavailable", detail: "downloadable" });
  });
});
