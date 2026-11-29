// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Drives the REAL content-script glue (src/content.ts) through jsdom and a
// chrome stub, the way Chrome runs it on chatgpt.com. The glue owns two
// decisions the pure Detector cannot: which conversation a signal belongs to,
// and when a new run must be announced to the background (which arms the cap
// alarm from that message). Both were wrong on v0.3.0.

const CONV_A = "aaaaaaaa-1111-2222-3333-444444444444";
const CONV_B = "bbbbbbbb-1111-2222-3333-444444444444";
const LONG_ENOUGH = "A reply that is comfortably longer than one line of agent output.";

interface Sent {
  type?: string;
  taskId?: string;
  signal?: { kind: string; taskId: string };
}

function installChromeStub(sent: Sent[]): void {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: {
        get: async () => ({}),
        set: async () => undefined,
      },
      onChanged: { addListener: () => undefined },
    },
    runtime: {
      sendMessage: async (message: Sent) => {
        sent.push(message);
      },
    },
  };
}

function assistant(text: string): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("data-message-author-role", "assistant");
  el.textContent = text;
  return el;
}

function stopButton(): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("data-testid", "composer-stop-button");
  return el;
}

function turnRoot(): HTMLElement {
  return document.querySelector("main") as HTMLElement;
}

/** Append an assistant turn + the stop button, then let the 600ms debounce run. */
async function startStreaming(text = LONG_ENOUGH): Promise<void> {
  turnRoot().appendChild(assistant(text));
  turnRoot().appendChild(stopButton());
  await vi.advanceTimersByTimeAsync(800);
}

/** Remove the stop button (streaming ends) and let the tick run. */
async function stopStreaming(): Promise<void> {
  turnRoot().querySelector('[data-testid="composer-stop-button"]')?.remove();
  await vi.advanceTimersByTimeAsync(800);
}

function navigate(path: string): void {
  history.pushState({}, "", path);
}

function runStarts(sent: Sent[]): string[] {
  return sent
    .filter((m) => m.type === "run_started")
    .map((m) => m.taskId ?? "");
}

describe("content glue — run identity", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    document.body.innerHTML = "<main></main>";
    navigate(`/c/${CONV_A}`);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("announces every streaming start, so a second run arms its own cap alarm", async () => {
    const sent: Sent[] = [];
    installChromeStub(sent);
    await import("../src/content");
    await vi.advanceTimersByTimeAsync(10);

    await startStreaming();
    await stopStreaming();
    // the user regenerates / continues in the same conversation
    await startStreaming(LONG_ENOUGH + " Again.");

    expect(runStarts(sent)).toEqual([CONV_A, CONV_A]);
  });

  it("re-binds after client-side navigation so alerts name the visible conversation", async () => {
    const sent: Sent[] = [];
    installChromeStub(sent);
    await import("../src/content");
    await vi.advanceTimersByTimeAsync(10);

    await startStreaming();
    await stopStreaming();

    // ChatGPT swaps conversations without reloading the page
    navigate(`/c/${CONV_B}`);
    turnRoot().innerHTML = "";
    turnRoot().appendChild(assistant(LONG_ENOUGH));
    await vi.advanceTimersByTimeAsync(800);
    await startStreaming(LONG_ENOUGH + " B.");

    expect(runStarts(sent)).toEqual([CONV_A, CONV_B]);

    // ...and the completion that follows belongs to B, not to the first one
    await stopStreaming();
    await vi.advanceTimersByTimeAsync(61_000);
    const completed = sent
      .filter((m) => m.signal?.kind === "completed")
      .map((m) => m.signal?.taskId);
    expect(completed.length).toBeGreaterThan(0);
    expect(completed.every((id) => id === CONV_B)).toBe(true);
  });
});
