import { NanorouteError, type Policy, type Result, createAI } from "nanoroute-ai";
import { chromeNano } from "nanoroute-ai/chrome";
import { cloud } from "nanoroute-ai/cloud";

const ai = createAI({
  providers: [chromeNano(), cloud({ endpoint: "/api/ai" })],
  onEvent: (e) => console.debug("[nanoroute]", e),
});

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = $<HTMLTextAreaElement>("input");
const output = $("output");
const where = $("where");
const latency = $("latency");
const attemptsEl = $("attempts");
const policy = $<HTMLSelectElement>("policy");
const availEl = $("avail");
const downloadBtn = $<HTMLButtonElement>("download");
const buttons = [...document.querySelectorAll<HTMLButtonElement>("button[data-task]")];

async function refreshAvailability() {
  const status = (await ai.availability("prompt"))["chrome-nano"];
  availEl.textContent = status ?? "unavailable";
  availEl.className = `badge ${status === "available" ? "device" : "off"}`;
  downloadBtn.hidden = !(status === "downloadable" || status === "downloading");
}

downloadBtn.addEventListener("click", async () => {
  downloadBtn.disabled = true;
  try {
    // prepare() must run inside a user gesture: Chrome only downloads models after one.
    await ai.prepare({
      onProgress: (_id, f) => {
        downloadBtn.textContent = `Downloading… ${Math.round(f * 100)}%`;
      },
    });
  } finally {
    downloadBtn.disabled = false;
    downloadBtn.textContent = "Download on-device model";
    await refreshAvailability();
  }
});

function show(meta: Pick<Result<unknown>, "ranOn" | "provider" | "latencyMs" | "attempts">) {
  where.textContent = meta.ranOn === "device" ? "on-device · $0" : "cloud";
  where.className = `badge ${meta.ranOn}`;
  latency.textContent = `${meta.provider} · ${meta.latencyMs} ms`;
  const fallbacks = meta.attempts.filter((a) => a.outcome !== "succeeded");
  attemptsEl.textContent = fallbacks.length
    ? `Skipped: ${fallbacks.map((a) => `${a.provider} (${a.reason}${a.detail ? `: ${a.detail}` : ""})`).join(", ")}`
    : "";
  const s = ai.stats();
  $("s-total").textContent = String(s.requests);
  $("s-device").textContent = String(s.device);
  $("s-cloud").textContent = String(s.cloud);
  $("s-pct").textContent = s.requests ? `${Math.round((s.device / s.requests) * 100)}%` : "0%";
}

function setBusy(busy: boolean) {
  for (const b of buttons) b.disabled = busy;
}

async function runTask(task: string) {
  const text = input.value.trim();
  if (!text) return;
  const opts = { policy: policy.value as Policy };
  setBusy(true);
  output.classList.remove("error");
  output.textContent = "";
  where.textContent = "routing…";
  where.className = "badge off";
  try {
    if (task === "summarize") {
      const s = await ai.stream.summarize(text, { ...opts, length: "short" });
      where.textContent = s.ranOn === "device" ? "on-device · $0" : "cloud";
      where.className = `badge ${s.ranOn}`;
      for await (const chunk of s.textStream) output.textContent += chunk;
      show(await s.final);
    } else if (task === "rewrite") {
      const r = await ai.rewrite(text, { ...opts, tone: "more-formal" });
      output.textContent = r.output;
      show(r);
    } else if (task === "classify") {
      const r = await ai.classify(text, { ...opts, labels: ["status update", "request", "complaint", "spam"] });
      output.textContent = `Label: ${r.output}`;
      show(r);
    } else if (task === "extract") {
      const r = await ai.extract(text, {
        ...opts,
        schema: {
          type: "object",
          properties: {
            sender: { type: "string" },
            deadline: { type: "string", description: "When replies are due" },
            risk: { type: "string", description: "Main risk mentioned" },
          },
          required: ["sender", "deadline", "risk"],
        },
      });
      output.textContent = JSON.stringify(r.output, null, 2);
      show(r);
    }
  } catch (err) {
    output.classList.add("error");
    output.textContent = err instanceof NanorouteError ? err.message : String(err);
    where.textContent = "failed";
    where.className = "badge off";
  } finally {
    setBusy(false);
    void refreshAvailability();
  }
}

for (const b of buttons) b.addEventListener("click", () => runTask(b.dataset.task!));
void refreshAvailability();
