import type { RunRecord } from "./run-registry";

// MV3 service workers are killed after ~30s idle and cold-restart on the next
// event — the cap alarm at t+capThresholdMin always outlives the worker that
// scheduled it. RunRecords therefore persist to chrome.storage.session, which
// survives service-worker restarts and is auto-cleared on browser close:
// exactly the lifetime of an agent run. The 'storage' permission already
// covers it; the local fallback keeps tests and older Chrome working.

export const RUNS_KEY = "agentbeacon.runs.v1";

export interface RunsStorageLike {
  get(keys?: string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

function defaultStorage(): RunsStorageLike {
  const areas = chrome.storage as unknown as Record<
    string,
    RunsStorageLike | undefined
  >;
  return areas.session ?? (chrome.storage.local as unknown as RunsStorageLike);
}

/** Persists the cap-tripwire's run records across service-worker restarts. */
export class RunStore {
  /** Every mutation rewrites the whole record map, so two in-flight updates
   *  would both start from the same snapshot and the later write would erase
   *  the earlier one. The background hands each message its own detached async
   *  job, so that race is normal traffic, not a rare interleaving — serialise
   *  the read-modify-write inside the module that owns the map. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly storage: RunsStorageLike = defaultStorage()) {}

  startRun(rec: RunRecord): Promise<void> {
    return this.exclusive(async () => {
      const all = await this.readAll();
      const existing = all[rec.taskId];
      // An *active* record wins (a re-sent run_started from a tab reload must
      // not reset the elapsed-time clock); a completed one belongs to a run
      // that is over, so the conversation starting again replaces it — keeping
      // it would leave `completed: true` on the new run and silence its
      // cap_warning forever.
      if (existing && !existing.completed) return;
      all[rec.taskId] = rec;
      await this.writeAll(all);
    });
  }

  markCompleted(taskId: string): Promise<void> {
    return this.exclusive(async () => {
      const all = await this.readAll();
      const rec = all[taskId];
      if (!rec) return;
      rec.completed = true;
      await this.writeAll(all);
    });
  }

  async get(taskId: string): Promise<RunRecord | undefined> {
    return (await this.readAll())[taskId];
  }

  private exclusive<T>(op: () => Promise<T>): Promise<T> {
    const run = this.tail.then(op, op);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readAll(): Promise<Record<string, RunRecord>> {
    const rec = await this.storage.get([RUNS_KEY]);
    return (rec[RUNS_KEY] as Record<string, RunRecord> | undefined) ?? {};
  }

  private async writeAll(all: Record<string, RunRecord>): Promise<void> {
    await this.storage.set({ [RUNS_KEY]: all });
  }
}
