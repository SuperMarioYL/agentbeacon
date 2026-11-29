import type { AgentRunSignal } from "../types";

export interface RunRecord {
  taskId: string;
  startMs: number;
  completed: boolean;
  tabId?: number;
}

/** Owns the per-task run-state needed by the cap tripwire: when a run started,
 *  whether it has completed, and whether enough time has elapsed to warn. Pure
 *  logic — the background service worker wires it to chrome.alarms. */
export class RunRegistry {
  private readonly runs = new Map<string, RunRecord>();

  startRun(taskId: string, startMs: number, tabId?: number): RunRecord {
    const existing = this.runs.get(taskId);
    // An *active* run wins, so a duplicate run_started (tab reload) cannot
    // reset the elapsed-time clock. A completed run is over: the conversation
    // running again gets a fresh record, otherwise its completed flag would
    // suppress every cap warning it will ever produce.
    if (existing && !existing.completed) return existing;
    const rec: RunRecord = { taskId, startMs, completed: false, tabId };
    this.runs.set(taskId, rec);
    return rec;
  }

  /** Seed a record persisted by an earlier service-worker incarnation, so the
   *  in-memory decision logic can evaluate a run it never saw start. */
  hydrate(rec: RunRecord): void {
    if (!this.runs.has(rec.taskId)) {
      this.runs.set(rec.taskId, rec);
    }
  }

  get(taskId: string): RunRecord | undefined {
    return this.runs.get(taskId);
  }

  markCompleted(taskId: string): void {
    const rec = this.runs.get(taskId);
    if (rec) rec.completed = true;
  }

  isActive(taskId: string): boolean {
    const r = this.runs.get(taskId);
    return !!r && !r.completed;
  }

  /** Returns a cap_warning signal if the run is still active and past the
   *  threshold, otherwise null (run unknown, finished, or not yet due). */
  evaluateCapWarning(
    taskId: string,
    nowMs: number,
    thresholdMin: number,
  ): AgentRunSignal | null {
    const rec = this.runs.get(taskId);
    if (!rec || rec.completed) return null;
    if (capRemainingMs(rec.startMs, thresholdMin, nowMs) > 0) return null;
    return {
      kind: "cap_warning",
      taskId,
      elapsedMin: round1((nowMs - rec.startMs) / 60000),
      thresholdMin,
    };
  }

  clear(taskId: string): void {
    this.runs.delete(taskId);
  }

  size(): number {
    return this.runs.size;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Milliseconds until a run's cap warning is due, measured from the record's
 *  own start: ≤ 0 means already due. The alarm schedule and
 *  evaluateCapWarning share this definition, so re-announcing a run (a resumed
 *  run re-sends run_started) cannot postpone the warning past its threshold. */
export function capRemainingMs(
  startMs: number,
  thresholdMin: number,
  nowMs: number,
): number {
  return startMs + thresholdMin * 60000 - nowMs;
}
