import type { Location, Stats, TaskName } from "../types.js";

export class StatsTracker {
  private s: Stats = emptyStats();

  record(task: TaskName, outcome: Location | "failed", opts: { fellBack: boolean; deviceChars?: number }): void {
    const s = this.s;
    s.requests++;
    const byTask = s.byTask[task] ?? { device: 0, cloud: 0, failed: 0 };
    s.byTask[task] = byTask;
    byTask[outcome]++;
    if (outcome === "failed") s.failed++;
    else s[outcome]++;
    if (opts.fellBack) s.fallbacks++;
    if (opts.deviceChars) s.deviceChars += opts.deviceChars;
  }

  snapshot(): Stats {
    return structuredClone(this.s);
  }

  reset(): void {
    this.s = emptyStats();
  }
}

function emptyStats(): Stats {
  return { requests: 0, device: 0, cloud: 0, failed: 0, fallbacks: 0, deviceChars: 0, byTask: {} };
}
