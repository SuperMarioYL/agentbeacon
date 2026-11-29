import { describe, it, expect } from "vitest";
import { RunStore, RUNS_KEY, type RunsStorageLike } from "../src/lib/run-store";
import { RunRegistry } from "../src/lib/run-registry";

function fakeStorage(): RunsStorageLike & { dump(): Record<string, unknown> } {
  let data: Record<string, unknown> = {};
  return {
    async get(keys) {
      const out: Record<string, unknown> = {};
      for (const k of keys ?? []) if (k in data) out[k] = data[k];
      return out;
    },
    async set(items) {
      data = { ...data, ...items };
    },
    dump() {
      return data;
    },
  };
}

describe("RunStore", () => {
  it("persists a started run and reads it back from a fresh instance", async () => {
    const storage = fakeStorage();
    await new RunStore(storage).startRun({
      taskId: "task-1",
      startMs: 1000,
      completed: false,
    });
    // a cold-restarted service worker reads through a NEW RunStore
    const revived = await new RunStore(storage).get("task-1");
    expect(revived).toBeDefined();
    expect(revived?.startMs).toBe(1000);
    expect(revived?.completed).toBe(false);
  });

  it("marks completion durably", async () => {
    const storage = fakeStorage();
    const a = new RunStore(storage);
    await a.startRun({ taskId: "task-1", startMs: 1000, completed: false });
    await a.markCompleted("task-1");
    const revived = await new RunStore(storage).get("task-1");
    expect(revived?.completed).toBe(true);
  });

  it("does not reset the clock on a duplicate run_started (tab reload)", async () => {
    const storage = fakeStorage();
    const a = new RunStore(storage);
    await a.startRun({ taskId: "task-1", startMs: 1000, completed: false });
    await a.startRun({ taskId: "task-1", startMs: 999_999, completed: false });
    const revived = await new RunStore(storage).get("task-1");
    expect(revived?.startMs).toBe(1000);
  });

  it("stores records under the versioned key", async () => {
    const storage = fakeStorage();
    await new RunStore(storage).startRun({
      taskId: "task-1",
      startMs: 1000,
      completed: false,
    });
    expect(storage.dump()[RUNS_KEY]).toBeDefined();
  });

  it("keeps both records when two runs start at once", async () => {
    // The background gives every message its own detached async job, so two
    // startRun calls in flight at the same time are normal traffic.
    const storage = fakeStorage();
    const rs = new RunStore(storage);
    await Promise.all([
      rs.startRun({ taskId: "tab-a", startMs: 1000, completed: false }),
      rs.startRun({ taskId: "tab-b", startMs: 1000, completed: false }),
    ]);
    const all = storage.dump()[RUNS_KEY] as Record<string, unknown>;
    expect(Object.keys(all).sort()).toEqual(["tab-a", "tab-b"]);
  });

  it("does not let a completion erase a run started at the same moment", async () => {
    const storage = fakeStorage();
    const rs = new RunStore(storage);
    await rs.startRun({ taskId: "tab-a", startMs: 1000, completed: false });
    await Promise.all([
      rs.markCompleted("tab-a"),
      rs.startRun({ taskId: "tab-b", startMs: 2000, completed: false }),
    ]);
    // read through a fresh instance — the state a cold-restarted worker sees
    const revived = new RunStore(storage);
    expect((await revived.get("tab-a"))?.completed).toBe(true);
    expect(await revived.get("tab-b")).toBeDefined();
  });

  it("starts a new record when the conversation runs again after completing", async () => {
    const storage = fakeStorage();
    const rs = new RunStore(storage);
    await rs.startRun({ taskId: "conv-1", startMs: 1000, completed: false });
    await rs.markCompleted("conv-1");
    // the user regenerates / continues: the same conversation starts a new run
    await rs.startRun({
      taskId: "conv-1",
      startMs: 4 * 60 * 60_000,
      completed: false,
    });
    const rec = await rs.get("conv-1");
    expect(rec?.startMs).toBe(4 * 60 * 60_000);
    expect(rec?.completed).toBe(false);
  });
});

describe("cap tripwire across a service-worker restart", () => {
  it("a run started by one worker still warns after a cold restart", async () => {
    const storage = fakeStorage();
    // worker incarnation #1: the run starts and the worker later dies
    const registry1 = new RunRegistry();
    const rec = registry1.startRun("task-1", 1000);
    await new RunStore(storage).startRun(rec);

    // worker incarnation #2 (alarm fired): fresh in-memory registry,
    // hydrates the persisted record before evaluating
    const registry2 = new RunRegistry();
    expect(registry2.evaluateCapWarning("task-1", 1000 + 240 * 60_000, 240)).toBeNull();
    const persisted = await new RunStore(storage).get("task-1");
    expect(persisted).toBeDefined();
    registry2.hydrate(persisted!);
    const signal = registry2.evaluateCapWarning(
      "task-1",
      1000 + 240 * 60_000,
      240,
    );
    expect(signal).not.toBeNull();
    expect(signal?.kind).toBe("cap_warning");
    if (signal?.kind === "cap_warning") {
      expect(signal.elapsedMin).toBe(240);
    }
  });

  it("a completed run never warns, even after restart", async () => {
    const storage = fakeStorage();
    const registry1 = new RunRegistry();
    const rec = registry1.startRun("task-1", 1000);
    await new RunStore(storage).startRun(rec);
    registry1.markCompleted("task-1");
    await new RunStore(storage).markCompleted("task-1");

    const registry2 = new RunRegistry();
    const persisted = await new RunStore(storage).get("task-1");
    registry2.hydrate(persisted!);
    expect(
      registry2.evaluateCapWarning("task-1", 1000 + 300 * 60_000, 240),
    ).toBeNull();
  });
});
