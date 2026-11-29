import { RunRegistry, capRemainingMs } from "./lib/run-registry";
import { RunStore } from "./lib/run-store";
import { Store } from "./lib/store";
import { dispatchSignal, signalMessage } from "./lib/webhook";
import type { AgentRunSignal } from "./types";

// MV3 service worker. Owns the cap-tripwire (chrome.alarms) and dispatches
// signals from the content script to the configured IM channels. The run-state
// decisions live in RunRegistry (pure, unit-tested); the records ALSO persist
// to chrome.storage.session via RunStore because this worker is killed after
// ~30s idle and cold-restarted by the very alarm that needs the state.

const store = new Store();
const runStore = new RunStore();
const runs = new RunRegistry();
const CAP_ALARM_PREFIX = "cap:";

async function handleSignal(signal: AgentRunSignal): Promise<void> {
  const cfg = await store.getConfig();
  if (signal.kind === "completed") {
    // The run finished — no cap warning is needed; cancel the pending alarm.
    runs.markCompleted(signal.taskId);
    await runStore.markCompleted(signal.taskId);
    await chrome.alarms.clear(CAP_ALARM_PREFIX + signal.taskId);
  }
  await dispatchSignal(signal, cfg);
  console.log(`[AgentBeacon] ${signal.kind} · ${signalMessage(signal)}`);
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === "run_started" && typeof msg.taskId === "string") {
    const tabId = sender.tab?.id;
    void (async () => {
      const cfg = await store.getConfig();
      const now = Date.now();
      // The content script re-announces a run whenever streaming restarts, and
      // this worker may be a cold restart that never saw the run. Seed the
      // decision logic from the persisted record first so an *active* run keeps
      // its original start time; startRun then only replaces a completed one.
      const persisted = await runStore.get(msg.taskId);
      if (persisted) runs.hydrate(persisted);
      const rec = runs.startRun(msg.taskId, now, tabId);
      await runStore.startRun(rec);
      await chrome.alarms.clear(CAP_ALARM_PREFIX + msg.taskId);
      if (cfg.capThresholdMin > 0) {
        chrome.alarms.create(CAP_ALARM_PREFIX + msg.taskId, {
          delayInMinutes: Math.max(
            capRemainingMs(rec.startMs, cfg.capThresholdMin, now) / 60000,
            1 / 60,
          ),
        });
      }
    })();
    return false;
  }
  if (msg?.type === "signal" && msg.signal) {
    void handleSignal(msg.signal as AgentRunSignal);
    return false;
  }
  return false;
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm.name.startsWith(CAP_ALARM_PREFIX)) return;
  const taskId = alarm.name.slice(CAP_ALARM_PREFIX.length);
  // This worker may have been cold-restarted by the alarm itself — rehydrate
  // the persisted run record before evaluating, or the tripwire is a no-op.
  const persisted = await runStore.get(taskId);
  if (persisted) runs.hydrate(persisted);
  const cfg = await store.getConfig();
  const signal = runs.evaluateCapWarning(
    taskId,
    Date.now(),
    cfg.capThresholdMin,
  );
  if (signal) {
    await dispatchSignal(signal, cfg);
    console.log(`[AgentBeacon] ${signal.kind} · ${signalMessage(signal)}`);
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  // Persist defaults so a fresh install has a known-good config shape on disk.
  const cfg = await store.getConfig();
  await store.saveConfig(cfg);
});
