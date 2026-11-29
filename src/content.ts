import { Detector, extractObservation, type DetectorConfig } from "./lib/detector";
import { Store } from "./lib/store";
import type { AgentBeaconConfig } from "./types";

// Content script — runs only on chatgpt.com. Wires a MutationObserver on the
// conversation surface to the pure Detector, and forwards typed signals to the
// background service worker. DOM extraction + classification are pure + tested;
// this file is the chrome/DOM glue.

const store = new Store();
const CONFIG_STORAGE_KEY = "agentbeacon.config.v1";

function getConversationRoot(): ParentNode {
  return document.querySelector("main") ?? document.body;
}

function deriveTaskId(): string {
  // ChatGPT conversation URLs look like /c/<uuid>; fall back to a path slug.
  const m = location.pathname.match(/\/c\/([a-f0-9-]+)/i);
  if (m) return m[1];
  const seg = location.pathname.replace(/^\/+/, "").slice(0, 16);
  return `tab-${seg || "default"}`;
}

const DEFAULT_DETECTOR_CONFIG: DetectorConfig = {
  loopTurnDelta: 3,
  completedSettleSec: 60,
  completedCooldownSec: 300,
};
let taskId = deriveTaskId();
let detectorCfg: DetectorConfig = DEFAULT_DETECTOR_CONFIG;
let detector = new Detector(detectorCfg, Date.now(), taskId);
let streaming = false;
let debounce: ReturnType<typeof setTimeout> | null = null;
let confirmTick: ReturnType<typeof setTimeout> | null = null;

function send(message: unknown): void {
  chrome.runtime.sendMessage(message).catch(() => {
    /* service worker may be asleep during quiet periods — best effort */
  });
}

/** ChatGPT navigates client-side, so this script is never re-injected for the
 *  next conversation: re-reading the task id per tick is what keeps alerts and
 *  the cap alarm attached to the conversation actually on screen. */
function rebindIfNavigated(): void {
  const nextTaskId = deriveTaskId();
  if (nextTaskId === taskId) return;
  taskId = nextTaskId;
  detector = new Detector(detectorCfg, Date.now(), taskId);
  streaming = false;
}

function tick(): void {
  rebindIfNavigated();
  const obs = extractObservation(getConversationRoot(), Date.now());
  // Every streaming start is a run: the background arms the cap alarm from it,
  // so a second run in the same conversation must announce itself too (an
  // announcement for a run that is already active keeps its original clock).
  if (obs.isStreaming && !streaming) {
    send({ type: "run_started", taskId });
  }
  streaming = obs.isStreaming;
  for (const signal of detector.observe(obs)) {
    send({ type: "signal", signal });
  }
  // When streaming stops, the DOM usually goes quiet — no further mutations
  // would ever confirm the settle window. Schedule the confirm observation
  // ourselves so "completed" fires after sustained idle, not on the first gap.
  if (confirmTick) clearTimeout(confirmTick);
  if (detector.hasPendingCompletion()) {
    confirmTick = setTimeout(
      tick,
      detector.settleWindowMs() + 250,
    );
  }
}

/** The detector-relevant slice of the config. */
function detectorConfig(cfg: AgentBeaconConfig): DetectorConfig {
  return {
    loopTurnDelta: cfg.loopTurnDelta,
    completedSettleSec: cfg.completedSettleSec,
    completedCooldownSec: cfg.completedCooldownSec,
  };
}

async function init(): Promise<void> {
  const cfg = await store.getConfig();
  detectorCfg = detectorConfig(cfg);
  detector = new Detector(detectorCfg, Date.now(), taskId);

  // Live-update thresholds if the user changes config in the popup.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    const change = changes[CONFIG_STORAGE_KEY];
    if (!change) return;
    const next = change.newValue as AgentBeaconConfig | undefined;
    if (next) {
      detectorCfg = detectorConfig(next);
      detector.updateConfig(detectorCfg);
    }
  });

  const observer = new MutationObserver(() => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(tick, 600);
  });
  observer.observe(getConversationRoot(), {
    childList: true,
    subtree: true,
    characterData: true,
  });
}

void init();
