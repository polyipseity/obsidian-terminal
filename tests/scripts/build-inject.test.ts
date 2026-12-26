/**
 * Tests the timer globals `../../scripts/build.mjs` injects into the bundle
 * with esbuild's `inject` option for `@polyipseity/obsidian-plugin-library/inject`.
 * These integration tests use a real xterm `Terminal`. They live separately
 * from `build.test.ts` because that file mocks esbuild.
 */
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type TimerShim = typeof import("@polyipseity/obsidian-plugin-library/inject");

function windowTimers() {
  const {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame,
    cancelAnimationFrame,
  } = globalThis;
  return {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame,
    cancelAnimationFrame,
  };
}

const realTimers = windowTimers();
const waitOptions = { interval: 5, timeout: 1_000 };

class PopoutWindow extends EventTarget {
  readonly #pending = new Map<number, () => void>();
  #nextTimerId: number;
  #closed = false;

  public constructor(
    nextTimerId = 1,
    private readonly timers = realTimers,
  ) {
    super();
    this.#nextTimerId = nextTimerId;
  }

  public get closed(): boolean {
    return this.#closed;
  }

  public setTimeout<Args extends readonly unknown[]>(
    callback: (...args: Args) => void,
    delay = 0,
    ...args: Args
  ): number {
    if (this.closed) return 0;
    const id = this.#nextTimerId++;
    const handle = this.timers.setTimeout(() => {
      this.#pending.delete(id);
      callback(...args);
    }, delay);
    this.#pending.set(id, () => {
      this.timers.clearTimeout(handle);
    });
    return id;
  }

  public clearTimeout(id: number): void {
    this.#pending.get(id)?.();
    this.#pending.delete(id);
  }

  public setInterval<Args extends readonly unknown[]>(
    callback: (...args: Args) => void,
    delay = 0,
    ...args: Args
  ): number {
    if (this.closed) return 0;
    const id = this.#nextTimerId++;
    const handle = this.timers.setInterval(callback, delay, ...args);
    this.#pending.set(id, () => {
      this.timers.clearInterval(handle);
    });
    return id;
  }

  public clearInterval(id: number): void {
    this.clearTimeout(id);
  }

  public requestAnimationFrame(callback: FrameRequestCallback): number {
    if (this.closed) return 0;
    const id = this.#nextTimerId++;
    const handle = this.timers.requestAnimationFrame((timestamp) => {
      this.#pending.delete(id);
      callback(timestamp);
    });
    this.#pending.set(id, () => {
      this.timers.cancelAnimationFrame(handle);
    });
    return id;
  }

  public cancelAnimationFrame(id: number): void {
    this.clearTimeout(id);
  }

  public close(
    pagehide: "before-close" | "after-close" | false = "after-close",
  ): void {
    if (this.closed) return;
    if (pagehide === "before-close") this.dispatchEvent(new Event("pagehide"));
    this.#closed = true;
    if (pagehide === "after-close") this.dispatchEvent(new Event("pagehide"));
    for (const cancel of this.#pending.values()) cancel();
    this.#pending.clear();
  }
}

function focusWindow(window: typeof self | PopoutWindow): void {
  Object.defineProperty(self, "activeWindow", {
    configurable: true,
    value: window,
  });
}

function stubWindowTimers(inject: TimerShim, timers = realTimers): void {
  // Keep the shim's native window methods separate from the globals esbuild
  // would replace in the xterm bundle.
  vi.stubGlobal("self", {
    ...timers,
    closed: false,
    performance: globalThis.performance,
  });
  focusWindow(self);
  for (const [name, shim] of Object.entries<unknown>(inject)) {
    if (Object.hasOwn(timers, name) && typeof shim === "function") {
      vi.stubGlobal(name, shim);
    }
  }
}

describe("emulator with Obsidian's injected timers", () => {
  let inject: TimerShim;
  let popout: PopoutWindow | undefined;
  let terminal: Terminal | undefined;

  beforeEach(async () => {
    vi.resetModules();
    // Load a fresh shim after the reset so each case has its own timers and sweeper.
    inject = await import("@polyipseity/obsidian-plugin-library/inject");
  });

  afterEach(() => {
    try {
      popout?.close();
      focusWindow(self);
      terminal?.dispose();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      popout = undefined;
      terminal = undefined;
    }
  });

  it("keeps writing after the popout that scheduled the write closes", async () => {
    stubWindowTimers(inject);
    const term = new Terminal();
    terminal = term;
    popout = new PopoutWindow();
    focusWindow(popout);

    const flood = Array.from(
      { length: 20_000 },
      (_, i) => `line ${String(i)}\r\n`,
    ).join("");
    term.write(flood);
    popout.close();
    focusWindow(self);

    const afterWrite = vi.fn();
    term.write("after\r\n", afterWrite);
    await vi.waitFor(() => {
      expect(
        afterWrite,
        "the post-flood write callback should run",
      ).toHaveBeenCalled();
      const { active } = term.buffer;
      const lines = Array.from({ length: active.length }, (_, i) =>
        active.getLine(i)?.translateToString(true),
      );
      expect(lines).toContain("after");
    }, waitOptions);
  });

  it.each<"after-close" | "before-close">(["after-close", "before-close"])(
    "keeps writing after a single-write popout closes (pagehide: %s)",
    async (pagehide) => {
      vi.useFakeTimers();
      const timers = windowTimers();
      stubWindowTimers(inject, timers);
      terminal = new Terminal();
      popout = new PopoutWindow(1, timers);
      focusWindow(popout);

      terminal.write("before\r\n");
      popout.close(pagehide);
      focusWindow(self);

      const afterWrite = vi.fn();
      terminal.write("after", afterWrite);
      await vi.advanceTimersByTimeAsync(999);
      expect(
        afterWrite,
        "the post-close write callback should run before the sweep",
      ).toHaveBeenCalledOnce();
      expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe(
        "after",
      );
    },
  );

  it("resumes xterm writes after the sweep finds a popout closed without pagehide", async () => {
    vi.useFakeTimers();
    const timers = windowTimers();
    stubWindowTimers(inject, timers);
    const term = new Terminal();
    terminal = term;
    popout = new PopoutWindow(1, timers);
    focusWindow(popout);

    term.write("a");
    popout.close(false);
    focusWindow(self);
    const afterWrite = vi.fn();
    term.write("b", afterWrite);

    await vi.advanceTimersByTimeAsync(999);
    expect(afterWrite).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(afterWrite).toHaveBeenCalledOnce();
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("ab");
  });

  // The second fake ID also equals the first shim handle, so forwarding that
  // handle directly to the main window would cancel its timer.
  it.each([1, 0x80000000])(
    "clearTimeout on a popout handle cancels the popout timer, not a main-window timer (ID %i)",
    (firstId) => {
      vi.useFakeTimers();
      const timers = windowTimers();
      stubWindowTimers(inject, timers);
      const main = new PopoutWindow(firstId, timers);
      vi.spyOn(self, "clearTimeout").mockImplementation((id) => {
        if (typeof id === "number") main.clearTimeout(id);
      });
      const delay = 20;
      const mainFired = vi.fn();
      const popoutFired = vi.fn();
      const mainId = main.setTimeout(mainFired, delay);

      try {
        popout = new PopoutWindow(mainId, timers);
        const popoutTimeout = vi.spyOn(popout, "setTimeout");
        const popoutClear = vi.spyOn(popout, "clearTimeout");
        focusWindow(popout);
        const popoutHandle = setTimeout(popoutFired, delay);
        expect(popoutTimeout).toHaveReturnedWith(mainId);
        clearTimeout(popoutHandle);
        expect(popoutClear).toHaveBeenCalledExactlyOnceWith(
          popoutTimeout.mock.results[0]?.value,
        );

        vi.advanceTimersByTime(delay);
        expect
          .soft(popoutFired, "the canceled popout timer should stay canceled")
          .not.toHaveBeenCalled();
        expect(
          mainFired,
          "the unrelated main-window timer should fire",
        ).toHaveBeenCalledOnce();
      } finally {
        main.close();
      }
    },
  );

  it("a shim setTimeout still runs when the active window is already closed", async () => {
    stubWindowTimers(inject);
    popout = new PopoutWindow();
    popout.close();
    focusWindow(popout);

    const fired = vi.fn();
    const { setTimeout: shimSetTimeout } = inject;
    shimSetTimeout(fired);
    await vi.waitFor(() => {
      expect(
        fired,
        "the shim timeout should fire despite the closed popout",
      ).toHaveBeenCalledOnce();
    }, waitOptions);
  });
});
