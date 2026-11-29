import { describe, it, expect } from "vitest";
import { RunRegistry, capRemainingMs } from "../src/lib/run-registry";

const MIN = 60_000;

describe("RunRegistry", () => {
  it("starts a run and reports it active", () => {
    const r = new RunRegistry();
    const rec = r.startRun("t1", 0, 5);
    expect(rec.taskId).toBe("t1");
    expect(rec.tabId).toBe(5);
    expect(r.isActive("t1")).toBe(true);
    expect(r.size()).toBe(1);
  });

  it("is idempotent for a duplicate startRun", () => {
    const r = new RunRegistry();
    r.startRun("t1", 100, 1);
    const second = r.startRun("t1", 200, 2); // must not reset startMs
    expect(second.startMs).toBe(100);
    expect(r.size()).toBe(1);
  });

  it("returns null before the cap threshold", () => {
    const r = new RunRegistry();
    r.startRun("t1", 0);
    expect(r.evaluateCapWarning("t1", 100 * MIN, 240)).toBeNull();
  });

  it("emits a cap_warning once past the threshold", () => {
    const r = new RunRegistry();
    r.startRun("t1", 0);
    const warn = r.evaluateCapWarning("t1", 250 * MIN, 240);
    expect(warn).not.toBeNull();
    if (warn && warn.kind === "cap_warning") {
      expect(warn.taskId).toBe("t1");
      expect(warn.elapsedMin).toBe(250);
      expect(warn.thresholdMin).toBe(240);
    }
  });

  it("suppresses the warning once the run is completed", () => {
    const r = new RunRegistry();
    r.startRun("t1", 0);
    r.markCompleted("t1");
    expect(r.evaluateCapWarning("t1", 999 * MIN, 240)).toBeNull();
    expect(r.isActive("t1")).toBe(false);
  });

  it("returns null for an unknown task", () => {
    const r = new RunRegistry();
    expect(r.evaluateCapWarning("nope", 999 * MIN, 1)).toBeNull();
  });

  it("clears a run", () => {
    const r = new RunRegistry();
    r.startRun("t1", 0);
    r.clear("t1");
    expect(r.size()).toBe(0);
    expect(r.get("t1")).toBeUndefined();
  });

  it("starts a new run when the previous one already completed", () => {
    const r = new RunRegistry();
    r.startRun("conv-1", 0);
    r.markCompleted("conv-1");
    // the user regenerates in the same conversation hours later
    const again = r.startRun("conv-1", 4 * 60 * MIN);
    expect(again.startMs).toBe(4 * 60 * MIN);
    expect(again.completed).toBe(false);
    expect(r.size()).toBe(1);
    // ...and that re-run gets its own cap warning
    const warn = r.evaluateCapWarning("conv-1", 10 * 60 * MIN, 240);
    expect(warn?.kind).toBe("cap_warning");
    if (warn?.kind === "cap_warning") expect(warn.elapsedMin).toBe(360);
  });

  it("reports the cap countdown from the record's start", () => {
    expect(capRemainingMs(0, 240, 0)).toBe(240 * MIN);
    expect(capRemainingMs(0, 240, 100 * MIN)).toBe(140 * MIN);
    expect(capRemainingMs(0, 240, 300 * MIN)).toBeLessThan(0);
    // a resumed run re-announced at 200 min is still due after 40 min
    const resumedAt = 200 * MIN;
    expect(capRemainingMs(0, 240, resumedAt) / MIN).toBe(40);
  });
});
