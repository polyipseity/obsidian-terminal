import type { ITerminalAddon, Terminal } from "@xterm/xterm";
import {
  ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { Server } from "node:net";
import { PassThrough } from "node:stream";
import { App } from "obsidian";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  whileExperimentEnabled,
  type ExperimentSettings,
} from "../../../src/experiments.js";
import { TerminalPlugin } from "../../../src/main.js";
import {
  DisposerAddon,
  RendererAddon,
} from "../../../src/terminal/emulator-addons.js";
import { XtermTerminalEmulator } from "../../../src/terminal/emulator.js";
import * as environment from "../../../src/terminal/environment.js";
import {
  ConPtyControlError,
  ConPtyHostPool,
  ConPtyPseudoterminal,
  type Pseudoterminal,
  RefPsuedoterminal,
  WindowsNamedPipeControlChannel,
} from "../../../src/terminal/pseudoterminal.js";
import { writePromise } from "../../../src/terminal/utils.js";
import { microtasks, tick } from "../../support/helpers.js";

// ConPTY consumes the plugin's context; plugin loading and UI setup are outside
// this lifecycle test and would eagerly load unrelated rendering addons.
vi.mock("../../../src/main.js", () => ({
  TerminalPlugin: class {
    // A ConPTY terminal registers its quit hook here.
    public readonly app = {
      workspace: { offref: vi.fn(), on: vi.fn(() => ({})) },
    };

    public readonly register = vi.fn();
    public readonly language = { value: { t: vi.fn((key: string) => key) } };
    public readonly settings = {
      value: { errorNoticeTimeout: 0, prewarmConPty: false },
    };
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
});

class TestAddon implements ITerminalAddon {
  public activate(_terminal: Terminal): void {}
  public dispose(): void {}
}

interface StubDimensions {
  readonly cols: number;
  readonly rows: number;
}
type StubAddons = {
  readonly fit: TestAddon & {
    readonly proposeDimensions: () => StubDimensions | undefined;
  };
  readonly serialize: TestAddon & { readonly serialize: () => string };
};

function stubAddons(
  proposeDimensions: () => StubDimensions | undefined = (): undefined =>
    undefined,
  fit: TestAddon = new TestAddon(),
): StubAddons {
  return {
    fit: Object.assign(fit, { proposeDimensions }),
    serialize: Object.assign(new TestAddon(), { serialize: (): string => "" }),
  };
}

describe("Smooth resize", () => {
  type Backend = "conpty" | "conhost" | "unix";
  const backends: readonly Backend[] = ["conpty", "conhost", "unix"],
    smoothBackends: readonly Backend[] = ["conpty", "unix"];
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    try {
      await close?.();
    } finally {
      close = undefined;
      vi.useRealTimers();
    }
  });

  function openSession(
    on: boolean,
    backend: Backend = "conpty",
    options: {
      readonly conPtyBuildNumber?: number;
      readonly pipe?: () => Promise<void>;
      readonly resizable?: boolean;
      readonly webglHook?: boolean;
    } = {},
  ) {
    vi.useFakeTimers();
    let size = { cols: 80, rows: 24 },
      enabled = on;
    const changed = vi.fn<() => void>(),
      exit = Promise.withResolvers<number>(),
      event = vi.fn(() => ({ dispose: vi.fn() })),
      canvas = {
        activate: vi.fn(),
        dispose: vi.fn(),
        clearTextureAtlas: vi.fn(),
        onAddTextureAtlasCanvas: event,
        onChangeTextureAtlas: event,
      },
      pixels = document.createElement("canvas"),
      device = {
        _canvas: pixels,
        _setCanvasDevicePixelDimensions:
          vi.fn<(width: number, height: number) => void>(),
      },
      webgl = {
        ...canvas,
        ...(options.webglHook === false ? {} : { _renderer: device }),
        onContextLoss: event,
        onRemoveTextureAtlasCanvas: event,
      },
      container = document.createElement("div"),
      renderer = new RendererAddon(
        container,
        () => canvas,
        () => webgl,
      ),
      resize = vi
        .fn<(cols: number, rows: number) => Promise<void>>()
        .mockResolvedValue(undefined),
      emulator = new XtermTerminalEmulator(
        container,
        vi.fn((): Pseudoterminal => ({
          kill: vi.fn(() => {
            exit.resolve(0);
          }),
          onExit: exit.promise,
          pipe: options.pipe ?? vi.fn().mockResolvedValue(undefined),
          ...(options.resizable === false ? {} : { resize }),
          resizeIsAcknowledged: backend === "conpty",
          ...(backend === "conpty"
            ? { resizeRepaints: true, win32Backend: "conpty" }
            : {}),
          ...(backend === "unix" ? { resizeSignalsChange: true } : {}),
        })),
        undefined,
        backend === "conpty"
          ? {
              windowsPty: {
                backend: "conpty",
                buildNumber: options.conPtyBuildNumber ?? 26_100,
              },
            }
          : undefined,
        { ...stubAddons(() => size), renderer },
      ),
      enable = vi.spyOn(emulator, "startSmoothResize"),
      redraw = vi.spyOn(renderer, "watchResize"),
      subscribe = vi.fn(emulator.terminal.onResize),
      settings: ExperimentSettings<"smoothResize"> = {
        get value(): ExperimentSettings<"smoothResize">["value"] {
          return { experiments: enabled ? { smoothResize: true } : {} };
        },
        onMutate(accessor, callback) {
          changed.mockImplementation(() => {
            callback(accessor(settings.value));
          });
          return vi.fn(() => {
            changed.mockReset();
          });
        },
      };
    device._setCanvasDevicePixelDimensions.mockImplementation(
      (width, height) => {
        if (pixels.width === width && pixels.height === height) return;
        pixels.width = width;
        pixels.height = height;
        emulator.terminal.refresh(0, emulator.terminal.rows - 1);
      },
    );
    // xterm exposes this event as a getter. Keep its real subscription behind the spy.
    Object.defineProperty(emulator.terminal, "onResize", {
      configurable: true,
      value: subscribe,
    });
    const dispose = whileExperimentEnabled(settings, "smoothResize", () =>
      emulator.startSmoothResize(renderer),
    );
    close = async () => {
      await emulator.close(false);
      dispose();
    };
    return {
      emulator,
      resize,
      enable,
      redraw,
      subscribe,
      renderer,
      device,
      disable() {
        enabled = false;
        changed();
      },
      report(cols: number, rows = 24, required = true) {
        size = { cols, rows };
        return emulator.resize(required);
      },
    };
  }

  async function write(terminal: Terminal, data: string): Promise<void> {
    const parsed = writePromise(terminal, data);
    await vi.advanceTimersByTimeAsync(1);
    await parsed;
  }

  async function enterAlternate(terminal: Terminal): Promise<void> {
    await write(terminal, "\u001b[?1049h");
    expect(terminal.buffer.active.type).toBe("alternate");
  }

  it.each([false, true])(
    "runs the same width drag with the experiment set to %s",
    async (on) => {
      const session = openSession(on);
      await session.emulator.pseudoterminal;
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      const mid = session.report(90),
        last = session.report(100);
      expect(session.emulator.terminal.cols).toBe(80);
      await vi.advanceTimersByTimeAsync(100);
      expect(session.emulator.terminal.cols).toBe(100);
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [100, 24],
      ]);
      await vi.advanceTimersByTimeAsync(49);
      const repeat = session.report(100);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [100, 24],
      ]);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([mid, last, repeat]);
      expect(session.enable).toHaveBeenCalledTimes(on ? 1 : 0);
      expect(session.redraw).toHaveBeenCalledTimes(on ? 1 : 0);
      if (!on) expect(session.subscribe).not.toHaveBeenCalled();
    },
  );

  it.each([
    { screen: "normal", build: 26_100 },
    { screen: "alternate", build: 26_100 },
  ])(
    "queues every $screen grid size on ConPTY build $build, including across disable",
    async ({ screen, build }) => {
      const session = openSession(true, "conpty", { conPtyBuildNumber: build }),
        { terminal } = session.emulator,
        pending = Promise.withResolvers<undefined>(),
        grids: number[] = [];
      await session.emulator.pseudoterminal;
      if (screen === "alternate") await enterAlternate(terminal);
      await session.report(80);
      terminal.onResize(({ cols }) => {
        grids.push(cols);
      });
      session.resize.mockReturnValueOnce(pending.promise);
      const first = session.report(70);
      await vi.advanceTimersByTimeAsync(100);
      const second = session.report(60);
      await vi.advanceTimersByTimeAsync(100);
      session.disable();
      const third = session.report(80);
      await vi.advanceTimersByTimeAsync(100);
      try {
        expect(grids).toEqual([70, 60, 80]);
        expect(session.resize.mock.calls).toEqual([
          [80, 24],
          [70, 24],
        ]);
      } finally {
        pending.resolve(undefined);
      }
      await Promise.all([first, second, third]);
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [70, 24],
        [60, 24],
        [80, 24],
      ]);
    },
  );

  it.each([19_045, 26_100])(
    "writes uncorrected ConPTY fits directly after opening on build %i",
    async (conPtyBuildNumber) => {
      const session = openSession(true, "conpty", { conPtyBuildNumber }),
        { terminal } = session.emulator,
        pending = Promise.withResolvers<undefined>(),
        grids: number[] = [];
      await session.emulator.pseudoterminal;
      await enterAlternate(terminal);
      await session.report(80);
      terminal.options.windowsPty = { backend: "conpty", buildNumber: 19_045 };
      terminal.onResize(({ cols }) => {
        grids.push(cols);
      });
      session.resize.mockReturnValueOnce(pending.promise);
      const first = session.report(70);
      try {
        await vi.advanceTimersByTimeAsync(100);
        const second = session.report(60);
        await vi.advanceTimersByTimeAsync(100);
        session.disable();
        const third = session.report(80);
        await vi.advanceTimersByTimeAsync(100);

        expect(grids).toEqual([70, 60, 80]);
        expect(session.resize.mock.calls).toEqual([
          [80, 24],
          [70, 24],
          [60, 24],
          [80, 24],
        ]);
        await Promise.all([second, third]);
      } finally {
        pending.resolve(undefined);
      }
      await first;
    },
  );

  it.each([
    { from: 26_100, to: 19_045 },
    { from: 19_045, to: 26_100 },
  ])(
    "preserves smooth ConPTY resize order when build $from changes to $to",
    async ({ from, to }) => {
      const session = openSession(true, "conpty", { conPtyBuildNumber: from }),
        { terminal } = session.emulator,
        writing90 = Promise.withResolvers<undefined>(),
        writing100 = Promise.withResolvers<undefined>();
      await session.emulator.pseudoterminal;
      await session.report(80);
      session.resize.mockImplementation((cols) => {
        if (cols === 90) return writing90.promise;
        if (cols === 100) return writing100.promise;
        return Promise.resolve();
      });

      const first = session.report(90);
      await vi.advanceTimersByTimeAsync(100);
      const second = session.report(100);
      await vi.advanceTimersByTimeAsync(100);
      expect(terminal.cols).toBe(100);
      terminal.options.windowsPty = { backend: "conpty", buildNumber: to };
      const third = session.report(110);
      await vi.advanceTimersByTimeAsync(100);

      writing90.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      const fourth = session.report(120);
      await vi.advanceTimersByTimeAsync(100);
      writing100.resolve(undefined);
      await Promise.all([first, second, third, fourth]);

      expect.soft(session.resize.mock.calls).toEqual([
        [80, 24],
        [90, 24],
        [100, 24],
        [110, 24],
        [120, 24],
      ]);
      expect(session.resize.mock.calls.at(-1)).toEqual([
        terminal.cols,
        terminal.rows,
      ]);
    },
  );

  it("paints ConPTY's corrected viewport before a smooth resize returns", async () => {
    const session = openSession(true),
      { terminal } = session.emulator;
    await session.emulator.pseudoterminal;
    await session.report(20, 5);
    await write(
      terminal,
      `${["a", "b", "c", "d", "e"].map((char) => char.repeat(15)).join("\r\n")}\r\n> `,
    );
    const narrow = session.report(10, 5);
    await vi.advanceTimersByTimeAsync(200);
    await narrow;
    const paint = vi.fn(() => terminal.buffer.normal.cursorY);
    terminal.onRender(paint);

    const wide = session.report(20, 5);
    expect(paint).toHaveBeenCalledOnce();
    expect(paint).toHaveLastReturnedWith(2);
    await wide;
  });

  it("sends the latest width with a row change on the 100 ms rhythm", async () => {
    const session = openSession(true);
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const width = session.report(90);
    await vi.advanceTimersByTimeAsync(20);
    const height = session.report(95, 30);
    await vi.advanceTimersByTimeAsync(79);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([width, height]);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [95, 30],
    ]);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize).toHaveBeenCalledTimes(2);
  });

  it("holds the alternate-screen PTY until 150 ms after the last WebGL grid change", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator;
    session.renderer.use("webgl");
    await enterAlternate(terminal);
    await vi.advanceTimersByTimeAsync(16);
    await session.report(80);
    const painted = vi.fn(() => [terminal.cols, session.device._canvas.width]),
      resized = vi.fn(() => {
        terminal.refresh(0, terminal.rows - 1);
      });
    terminal.onResize(resized);
    terminal.onRender(painted);
    const first = session.report(90);
    expect(terminal.cols).toBe(90);
    expect(painted).toHaveBeenCalledAfter(resized);
    painted.mockClear();
    session.device._setCanvasDevicePixelDimensions(321, 201);
    expect(painted).toHaveBeenCalledOnce();
    expect(painted).toHaveLastReturnedWith([90, 321]);
    await vi.advanceTimersByTimeAsync(100);
    const second = session.report(100);
    expect(terminal.cols).toBe(100);
    await vi.advanceTimersByTimeAsync(100);
    const third = session.report(110);
    expect(terminal.cols).toBe(110);
    await vi.advanceTimersByTimeAsync(149);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([first, second, third]);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [110, 24],
    ]);
  });

  it.each(smoothBackends)(
    "sends normal-screen columns on the 100 ms rhythm with %s",
    async (backend) => {
      const session = openSession(true, backend),
        { terminal } = session.emulator;
      await session.emulator.pseudoterminal;
      await session.report(80);
      for (const cols of [90, 100, 110]) {
        const current = session.report(cols);
        await vi.advanceTimersByTimeAsync(99);
        expect(terminal.cols).toBe(backend === "unix" ? cols : cols - 10);
        expect(session.resize).toHaveBeenLastCalledWith(cols - 10, 24);
        await vi.advanceTimersByTimeAsync(1);
        await current;
        expect(terminal.cols).toBe(cols);
        expect(session.resize).toHaveBeenLastCalledWith(cols, 24);
      }
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [90, 24],
        [100, 24],
        [110, 24],
      ]);
    },
  );

  it("sends rows 100 ms apart during a drag and finishes at its last height", async () => {
    const session = openSession(true, "unix");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const start = self.performance.now(),
      writes: (StubDimensions & { readonly time: number })[] = [],
      reports: Promise<void>[] = [];
    session.resize.mockImplementation((cols, rows) => {
      writes.push({ time: self.performance.now() - start, cols, rows });
      return Promise.resolve();
    });
    for (let rows = 25; rows <= 31; rows++) {
      if (rows > 25) await vi.advanceTimersByTimeAsync(40);
      reports.push(session.report(80, rows));
    }
    await vi.advanceTimersByTimeAsync(10);
    expect(writes).toEqual([
      { time: 100, cols: 80, rows: 27 },
      { time: 200, cols: 80, rows: 29 },
    ]);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all(reports);
    expect(writes).toEqual([
      { time: 100, cols: 80, rows: 27 },
      { time: 200, cols: 80, rows: 29 },
      { time: 300, cols: 80, rows: 31 },
    ]);
  });

  it("flushes a held Unix width when the program leaves the alternate screen", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator;
    await enterAlternate(terminal);
    await session.report(80);
    const width = session.report(94);
    await vi.advanceTimersByTimeAsync(20);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
    await write(terminal, "\u001b[?1049l");
    expect(terminal.buffer.active.type).toBe("normal");
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [94, 24],
    ]);
    await width;
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "keeps ConPTY in step after alternate-screen exit (xterm already resized: %s)",
    async (gridMoved) => {
      const session = openSession(true),
        { terminal } = session.emulator;
      await enterAlternate(terminal);
      await session.report(80);
      await vi.advanceTimersByTimeAsync(19);
      const fit = session.report(100, 30);
      // xterm can change the grid independently while the reported fit is queued.
      if (gridMoved) terminal.resize(100, 30);
      await write(terminal, "\u001b[?1049l");
      expect(terminal.buffer.active.type).toBe("normal");
      for (let ms = 0; ms <= 100; ++ms) {
        expect(session.resize.mock.calls.at(-1)).toEqual([
          terminal.cols,
          terminal.rows,
        ]);
        await vi.advanceTimersByTimeAsync(1);
      }
      await fit;
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [100, 30],
      ]);
    },
  );

  it("restores the Unix rows immediately when the shell returns during a redraw", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator;
    await enterAlternate(terminal);
    await session.report(80);
    const away = session.report(70),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(151);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
    ]);
    await write(terminal, "\u001b[?1049l");
    expect(terminal.buffer.active.type).toBe("normal");
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
      [80, 24],
    ]);
    await Promise.all([away, back]);
    await vi.advanceTimersByTimeAsync(250);
    expect(session.resize).toHaveBeenCalledTimes(3);
  });

  it.each(backends)(
    "handles repeated reports at a settled size with %s",
    async (backend) => {
      const session = openSession(true, backend);
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      const repeat = session.report(80);
      await vi.advanceTimersByTimeAsync(99);
      expect(session.resize.mock.calls).toEqual([[80, 24]]);
      await vi.advanceTimersByTimeAsync(1);
      await repeat;
      expect(session.resize.mock.calls).toEqual(
        backend === "conpty"
          ? [[80, 24]]
          : [
              [80, 24],
              [80, 24],
            ],
      );
    },
  );

  it.each([false, true])(
    "returns to the original width on the alternate screen with ConPTY (option %s)",
    async (on) => {
      const session = openSession(on),
        { terminal } = session.emulator;
      await enterAlternate(terminal);
      await session.report(80);
      await write(terminal, `\u001b[H${"X".repeat(80)}`);
      const grid = [[terminal.cols, terminal.rows]],
        gridTimes: number[] = [],
        writeTimes: number[] = [];
      terminal.onResize(({ cols, rows }) => {
        grid.push([cols, rows]);
        gridTimes.push(self.performance.now());
      });
      session.resize.mockImplementation(() => {
        writeTimes.push(self.performance.now());
        return Promise.resolve();
      });
      for (const cols of [70, 60, 70, 80]) {
        const fit = session.report(cols);
        await vi.advanceTimersByTimeAsync(110);
        await fit;
      }
      expect(session.resize.mock.calls).toEqual(grid);
      expect(writeTimes).toEqual(gridTimes);
      expect(grid).toEqual([
        [80, 24],
        [70, 24],
        [60, 24],
        [70, 24],
        [80, 24],
      ]);
    },
  );

  it.each<Backend>(["unix", "conhost"])(
    "returns to the original width on the alternate screen with %s",
    async (backend) => {
      const session = openSession(true, backend);
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      const away = session.report(70);
      expect(session.emulator.terminal.cols).toBe(
        backend === "conhost" ? 80 : 70,
      );
      const back = session.report(80);
      if (backend === "conhost") {
        expect(session.redraw).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(99);
        expect(session.resize.mock.calls).toEqual([[80, 24]]);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all([away, back]);
        await vi.advanceTimersByTimeAsync(250);
        expect(session.resize.mock.calls).toEqual([
          [80, 24],
          [80, 24],
        ]);
        return;
      }
      await vi.advanceTimersByTimeAsync(149);
      expect(session.resize.mock.calls).toEqual([[80, 24]]);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.resize.mock.calls[1]).toEqual([80, 23]);
      await vi.advanceTimersByTimeAsync(59);
      expect(session.resize).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([away, back]);
      expect(session.resize.mock.calls.at(-1)).toEqual([80, 24]);
      expect(session.resize).toHaveBeenCalledTimes(3);
    },
  );

  it("restores the latest grid even when the temporary write is still pending at one row", async () => {
    const session = openSession(true, "unix"),
      pending = Promise.withResolvers<undefined>();
    await enterAlternate(session.emulator.terminal);
    await session.report(80, 1);
    session.resize.mockReturnValueOnce(pending.promise);
    const away = session.report(90, 1),
      back = session.report(80, 1);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize).toHaveBeenLastCalledWith(80, 2);
    const next = session.report(92, 3);
    await vi.advanceTimersByTimeAsync(60);
    await Promise.all([away, back, next]);
    expect(session.resize.mock.calls).toEqual([
      [80, 1],
      [80, 2],
      [92, 3],
    ]);
    pending.resolve(undefined);
  });

  it("waits 250 ms between Unix redraw writes when a program prints during the width hold", async () => {
    const session = openSession(true, "unix");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const away = session.report(70),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(99);
    await write(session.emulator.terminal, "progress");
    await vi.advanceTimersByTimeAsync(50);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
    ]);
    await vi.advanceTimersByTimeAsync(249);
    expect(session.resize).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([away, back]);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
      [80, 24],
    ]);
  });

  it("avoids a temporary Unix height when xterm reflows the normal screen", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator;
    await session.report(80);
    const away = session.report(70);
    expect(terminal.cols).toBe(70);
    const back = session.report(80);
    expect(terminal.cols).toBe(80);
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([away, back]);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
  });

  it("restores the visible Unix grid while a trailing canvas resize is queued", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator;
    await enterAlternate(terminal);
    await session.report(80);
    const away = session.report(70),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize).toHaveBeenLastCalledWith(80, 23);
    session.renderer.use("canvas");
    const current = session.report(91, 26),
      trailing = session.report(95, 29);
    await vi.advanceTimersByTimeAsync(60);
    expect(terminal.cols).toBe(91);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
      [91, 26],
    ]);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([away, back, current, trailing]);
    expect(terminal.cols).toBe(95);
    expect(session.resize).toHaveBeenLastCalledWith(95, 29);
  });

  it("signals again if a second drag ends at the temporary Unix height", async () => {
    const session = openSession(true, "unix");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const away = session.report(90),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(150);
    const next = session.report(80, 23);
    await vi.advanceTimersByTimeAsync(149);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
    ]);
    await vi.advanceTimersByTimeAsync(61);
    await Promise.all([away, back, next]);
    expect(session.resize.mock.calls.slice(2)).toEqual([
      [80, 22],
      [80, 23],
    ]);
  });

  it.each(["disable", "close"])(
    "cleans up a half-finished Unix redraw on %s",
    async (action) => {
      const session = openSession(true, "unix");
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      const away = session.report(90),
        back = session.report(80);
      await vi.advanceTimersByTimeAsync(150);
      if (action === "disable") session.disable();
      else {
        await close?.();
        close = undefined;
      }
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all([away, back]);
      expect(session.resize.mock.calls).toEqual(
        action === "disable"
          ? [
              [80, 24],
              [80, 23],
              [80, 24],
            ]
          : [
              [80, 24],
              [80, 23],
            ],
      );
    },
  );

  it.each([
    { action: "disable", gap: 60 },
    { action: "disable", gap: 250 },
    { action: "close", gap: 0 },
  ])(
    "handles $action before the temporary Unix height is sent (redraw gap $gap ms)",
    async ({ action, gap }) => {
      const session = openSession(true, "unix"),
        { terminal } = session.emulator;
      await enterAlternate(terminal);
      // Entering the alternate screen itself counts as parsed output.
      await vi.advanceTimersByTimeAsync(150);
      await session.report(80);
      const away = session.report(70),
        back = session.report(80);
      await vi.advanceTimersByTimeAsync(50);
      if (gap === 250) await write(terminal, "progress");
      expect(session.resize.mock.calls).toEqual([[80, 24]]);
      if (action === "disable") {
        session.disable();
        expect(session.resize.mock.calls).toEqual([
          [80, 24],
          [80, 23],
        ]);
        await vi.advanceTimersByTimeAsync(gap - 1);
        expect(session.resize).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(session.resize).toHaveBeenLastCalledWith(80, 24);
      } else {
        await close?.();
        close = undefined;
      }
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all([away, back]);
      expect(session.resize.mock.calls).toEqual(
        action === "disable"
          ? [
              [80, 24],
              [80, 23],
              [80, 24],
            ]
          : [[80, 24]],
      );
    },
  );

  it("cancels the Unix restore when the terminal closes after a live disable", async () => {
    const session = openSession(true, "unix");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const away = session.report(70),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(150);
    session.disable();
    await close?.();
    close = undefined;
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([away, back]);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
    ]);
  });

  it("redraws a Unix grid that lands on the temporary height after disable", async () => {
    const session = openSession(true, "unix");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const away = session.report(70),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize).toHaveBeenLastCalledWith(80, 23);
    session.disable();
    const shorter = session.report(80, 23);
    await vi.advanceTimersByTimeAsync(59);
    expect(session.resize).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.resize).toHaveBeenLastCalledWith(80, 22);
    await vi.advanceTimersByTimeAsync(59);
    expect(session.resize).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([away, back, shorter]);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
      [80, 22],
      [80, 23],
    ]);
  });

  it("restores the ordinary resize method, acknowledgment and grid timing on disable", async () => {
    const session = openSession(true),
      { terminal } = session.emulator;
    await enterAlternate(terminal);
    await session.report(80);
    const settled = session.report(90);
    await vi.advanceTimersByTimeAsync(150);
    await settled;
    expect(Object.hasOwn(terminal, "resize")).toBe(true);
    session.disable();
    expect(Object.hasOwn(terminal, "resize")).toBe(false);
    await session.report(90);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
    ]);
    const next = session.report(100);
    await vi.advanceTimersByTimeAsync(99);
    expect(terminal.cols).toBe(90);
    expect(session.resize).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(terminal.cols).toBe(100);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
      [100, 24],
    ]);
  });

  it("keeps the canvas grid at 100 ms and discards a trailing canvas size after switching to DOM", async () => {
    const session = openSession(true, "unix");
    session.renderer.use("canvas");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const first = session.report(90),
      second = session.report(100);
    expect(session.emulator.terminal.cols).toBe(80);
    await vi.advanceTimersByTimeAsync(99);
    expect(session.emulator.terminal.cols).toBe(80);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.emulator.terminal.cols).toBe(100);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
    const next = session.report(110),
      trailing = session.report(115);
    expect(session.emulator.terminal.cols).not.toBe(115);
    session.renderer.use("dom");
    const dom = session.report(120);
    expect(session.emulator.terminal.cols).toBe(120);
    await vi.advanceTimersByTimeAsync(150);
    await Promise.all([first, second, next, trailing, dom]);
    expect(session.emulator.terminal.cols).toBe(120);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [120, 24],
    ]);
  });

  it("uses the ordinary grid and PTY rhythm if the WebGL internals are missing", async () => {
    const session = openSession(true, "unix", { webglHook: false });
    session.renderer.use("webgl");
    // Alternate-screen WebGL would otherwise fit the grid immediately.
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const width = session.report(90);
    await vi.advanceTimersByTimeAsync(99);
    expect(session.emulator.terminal.cols).toBe(80);
    await vi.advanceTimersByTimeAsync(1);
    await width;
    expect(session.emulator.terminal.cols).toBe(90);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
    ]);
  });

  it("a trailing ordinary resize cannot overwrite a newer experimental size", async () => {
    const session = openSession(false);
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const older = session.report(90);
    session.emulator.startSmoothResize(session.renderer);
    const newer = session.report(100);
    await vi.advanceTimersByTimeAsync(150);
    await Promise.all([older, newer]);
    expect(session.emulator.terminal.cols).toBe(100);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [100, 24],
    ]);
  });

  it("does not nudge Unix rows when an ordinary width lands after enabling smooth resize", async () => {
    const session = openSession(false, "unix"),
      { terminal } = session.emulator;
    await enterAlternate(terminal);
    await session.report(80);
    const ordinary = session.report(90);
    expect(terminal.cols).toBe(80);
    session.emulator.startSmoothResize(session.renderer);
    await vi.advanceTimersByTimeAsync(100);
    await ordinary;
    expect(terminal.cols).toBe(90);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
    ]);
    const repeat = session.report(90);
    await vi.advanceTimersByTimeAsync(500);
    await repeat;
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
      [90, 24],
    ]);
  });

  it.each(backends)(
    "fits the grid while %s piping is pending and delivers only its last size",
    async (backend) => {
      const piped = Promise.withResolvers<undefined>(),
        session = openSession(true, backend, {
          pipe: vi.fn(() => piped.promise),
        }),
        { terminal } = session.emulator,
        fit = vi.spyOn(terminal, "resize");
      await microtasks();
      const first = session.report(90),
        firstWidth = terminal.cols,
        last = session.report(101, 28);
      try {
        expect(firstWidth).toBe(90);
        await vi.advanceTimersByTimeAsync(200);
        expect([terminal.cols, terminal.rows]).toEqual([101, 28]);
        expect(session.resize).not.toHaveBeenCalled();
      } finally {
        piped.resolve(undefined);
      }
      await Promise.all([first, last]);
      await vi.advanceTimersByTimeAsync(200);
      expect(session.resize.mock.calls).toEqual([[101, 28]]);
      if (backend === "conhost")
        expect(fit.mock.calls).toEqual([
          [90, 24],
          [101, 28],
        ]);
    },
  );

  it("discards a queued grid fit when the terminal closes during startup", async () => {
    const piped = Promise.withResolvers<undefined>(),
      session = openSession(true, "unix", { pipe: vi.fn(() => piped.promise) }),
      fit = vi.spyOn(session.emulator.terminal, "resize");
    await microtasks();
    const first = session.report(90),
      trailing = session.report(101),
      closing = close?.();
    piped.resolve(undefined);
    await closing;
    close = undefined;
    expect(fit.mock.calls).toEqual([[90, 24]]);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([first, trailing]);
    expect(fit.mock.calls).toEqual([[90, 24]]);
    expect(session.resize).not.toHaveBeenCalled();
  });

  it("rejects required reports and settles optional ones when the PTY fails to start", async () => {
    const debug = vi.spyOn(self.console, "debug").mockImplementation(vi.fn()),
      piped = Promise.withResolvers<undefined>(),
      error = new Error("pipe failed"),
      session = openSession(true, "unix", { pipe: vi.fn(() => piped.promise) }),
      required = expect(session.report(90)).rejects.toBe(error),
      optional = expect(
        session.report(100, 24, false),
      ).resolves.toBeUndefined();
    piped.reject(error);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([required, optional]);
    expect(debug).toHaveBeenCalledWith(error);
    debug.mockClear();
    // Reports can keep arriving after a failed launch, including a mixed batch.
    await session.report(102, 25, false);
    expect(debug).toHaveBeenCalledWith(error);
    expect(session.emulator.terminal.cols).toBe(102);
    expect(session.emulator.terminal.rows).toBe(25);
    const laterRequired = expect(session.report(110)).rejects.toBe(error),
      laterOptional = session.report(110, 24, false);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([laterRequired, laterOptional]);
    expect(session.emulator.terminal.cols).toBe(110);
    expect(session.resize).not.toHaveBeenCalled();
  });

  it("keeps smooth resize stopped after the first renderer notification fails", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator,
      error = new Error("listener failed"),
      debug = vi.spyOn(console, "debug").mockImplementation(vi.fn());
    const dispose = vi.fn();
    session.subscribe.mockReturnValueOnce({ dispose });
    Object.defineProperty(terminal, "onWriteParsed", {
      value: vi.fn(terminal.onWriteParsed).mockImplementationOnce(() => {
        throw error;
      }),
    });
    await session.emulator.pseudoterminal;
    expect(debug).toHaveBeenCalledWith(error);
    session.disable();
    expect(dispose).toHaveBeenCalledOnce();
    session.renderer.use("dom");
    // A notification already captured by the renderer must also be inert.
    session.redraw.mock.calls[0]?.[0]("dom");
    await enterAlternate(terminal);
    const lead = session.report(80),
      trailing = session.report(95);
    expect(terminal.cols).toBe(80);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([lead, trailing]);
    expect(terminal.cols).toBe(95);
    expect(session.subscribe).toHaveBeenCalledOnce();
  });

  it("rejects every queued report when xterm cannot apply the canvas grid", async () => {
    const session = openSession(true, "unix"),
      error = new Error("grid resize failed");
    session.renderer.use("canvas");
    await session.report(80);
    vi.spyOn(session.emulator.terminal, "resize").mockImplementationOnce(() => {
      throw error;
    });
    const required = expect(session.report(90)).rejects.toBe(error),
      optional = expect(session.report(100, 24, false)).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([required, optional]);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
    expect(session.emulator.terminal.cols).toBe(80);
  });

  it("settles an alternate-screen drag immediately when the PTY has no resize method", async () => {
    const session = openSession(true, "unix", { resizable: false }),
      { terminal } = session.emulator,
      pty = await session.emulator.pseudoterminal,
      getResize = vi.fn<() => undefined>();
    Object.defineProperty(pty, "resize", { get: getResize });
    await enterAlternate(terminal);
    await session.report(92, 28);
    const settled = vi.fn(),
      reports = Promise.all([session.report(80, 28), session.report(92, 28)]);
    void reports.then(settled);
    await microtasks();
    expect(settled).toHaveBeenCalledOnce();
    expect(getResize).toHaveReturnedWith(undefined);
    expect([terminal.cols, terminal.rows]).toEqual([92, 28]);
    const checks = getResize.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(getResize).toHaveBeenCalledTimes(checks);
  });

  it.each([true, false])(
    "retries after an ordinary ConHost write fails (required %s)",
    async (required) => {
      const session = openSession(true, "conhost"),
        error = new Error("ConHost resize failed");
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      session.resize.mockRejectedValueOnce(error);
      const report = session.report(90, 24, required),
        outcome = required
          ? expect(report).rejects.toBe(error)
          : expect(report).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(100);
      await outcome;
      const retry = session.report(90);
      await vi.advanceTimersByTimeAsync(100);
      await retry;
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [90, 24],
        [90, 24],
      ]);
    },
  );

  it.each([true, false])(
    "matches ordinary resize acknowledgements with the option off (older write rejects first: %s)",
    async (rejectFirst) => {
      const session = openSession(false, "conpty", {
          conPtyBuildNumber: 19_045,
        }),
        older = Promise.withResolvers<undefined>(),
        newer = Promise.withResolvers<undefined>(),
        error = new Error("older resize failed"),
        writes = [
          [90, 24],
          [100, 24],
        ];
      await session.emulator.pseudoterminal;
      session.resize
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(newer.promise);
      const first = session.report(90, 24, false);
      await vi.advanceTimersByTimeAsync(150);
      const second = session.report(100, 24, false);
      await vi.advanceTimersByTimeAsync(150);
      expect(session.resize.mock.calls).toEqual(writes);
      if (rejectFirst) {
        older.reject(error);
        newer.resolve(undefined);
      } else {
        newer.resolve(undefined);
        older.reject(error);
      }
      await Promise.all([first, second]);
      await session.report(100, 24, false);
      expect(session.resize.mock.calls).toEqual(
        rejectFirst ? writes : [...writes, [100, 24]],
      );
    },
  );

  it.each([
    { order: "before", outcome: "succeeds" },
    { order: "before", outcome: "fails" },
    { order: "after", outcome: "succeeds" },
    { order: "after", outcome: "fails" },
  ])(
    "matches main with the option off when a queued resize $outcome $order a direct resize",
    async ({ order, outcome }) => {
      const session = openSession(false),
        { terminal } = session.emulator,
        queuedWrite = Promise.withResolvers<undefined>(),
        directWrite = Promise.withResolvers<undefined>(),
        error = new Error("queued resize failed"),
        writes = [
          [90, 24],
          [100, 24],
        ];
      await session.emulator.pseudoterminal;
      session.resize
        .mockReturnValueOnce(queuedWrite.promise)
        .mockReturnValueOnce(directWrite.promise);
      const queued = session.report(90).catch((error0: unknown) => error0);
      await vi.advanceTimersByTimeAsync(150);
      expect(session.resize.mock.calls).toEqual([[90, 24]]);

      terminal.options.windowsPty = { backend: "conpty", buildNumber: 19_045 };
      const direct = session.report(100);
      await vi.advanceTimersByTimeAsync(150);
      expect(session.resize.mock.calls).toEqual(writes);

      const settleQueued = async (): Promise<void> => {
        if (outcome === "fails") queuedWrite.reject(error);
        else queuedWrite.resolve(undefined);
        expect(await queued).toBe(outcome === "fails" ? error : undefined);
      };
      if (order === "before") await settleQueued();
      directWrite.resolve(undefined);
      await direct;
      if (order === "after") await settleQueued();

      const repeat = session.report(100);
      await vi.advanceTimersByTimeAsync(150);
      await repeat;
      // Main records the queued size on success and forgets it on failure.
      // A direct write still pending at either event can confirm its size.
      expect(session.resize.mock.calls).toEqual(
        order === "after" ? [...writes, [100, 24]] : writes,
      );
    },
  );

  it("forgets the PTY size when the grid resize fails, with the option off", async () => {
    const session = openSession(false, "conpty", { conPtyBuildNumber: 19_045 }),
      error = new Error("grid resize failed");
    await session.emulator.pseudoterminal;
    await session.report(90, 24, false);
    await vi.advanceTimersByTimeAsync(150);
    vi.spyOn(session.emulator.terminal, "resize").mockImplementationOnce(() => {
      throw error;
    });
    await expect(session.report(100, 24, false)).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize.mock.calls).toEqual([[90, 24]]);
    await session.report(90, 24, false);
    await vi.advanceTimersByTimeAsync(150);
    // The ordinary path sends the size again after any failure.
    expect(session.resize.mock.calls).toEqual([
      [90, 24],
      [90, 24],
    ]);
  });

  it("waits for a failed ConPTY write before retrying and acknowledges the retry", async () => {
    const session = openSession(true),
      pending = Promise.withResolvers<undefined>(),
      error = new Error("old size failed");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    session.resize.mockReturnValueOnce(pending.promise);
    const first = expect(session.report(90)).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(150);
    const retry = session.report(90);
    await vi.advanceTimersByTimeAsync(100);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
    ]);
    pending.reject(error);
    await first;
    await retry;
    await session.report(90);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
      [90, 24],
    ]);
  });

  it.each(smoothBackends)(
    "reports a failed %s write to required callers and retries the current size",
    async (backend) => {
      const session = openSession(true, backend),
        error = new Error("resize failed");
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      session.resize.mockRejectedValueOnce(error);
      const required = expect(session.report(90)).rejects.toBe(error),
        optional = session.report(90, 24, false);
      await vi.advanceTimersByTimeAsync(150);
      await Promise.all([required, optional]);
      const retry = session.report(90);
      await vi.advanceTimersByTimeAsync(100);
      await retry;
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [90, 24],
        [90, 24],
      ]);
    },
  );
});

describe("XtermTerminalEmulator history snapshots", () => {
  function open(restored?: XtermTerminalEmulator.State) {
    const emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill: vi.fn(),
          onExit: Promise.resolve(0),
          pipe: vi.fn(),
        })),
        restored,
        { cols: 12, rows: 3, scrollback: 4 },
      ),
      { terminal } = emulator,
      addon = emulator.addons.serialize,
      freshData = addon.serialize.bind(addon),
      serialize = vi.spyOn(addon, "serialize");
    onTestFinished(async () => emulator.close());

    function snapshot(): XtermTerminalEmulator.State {
      const state = emulator.serialize(),
        { normal } = terminal.buffer;
      expect(state).toEqual({
        columns: terminal.cols,
        data: freshData({ excludeAltBuffer: true, excludeModes: true }),
        rows: terminal.rows,
        scrollLine: normal.viewportY === normal.baseY ? -1 : normal.viewportY,
      });
      expect(Object.isFrozen(state)).toBe(true);
      expect(emulator.serialize()).toBe(state);
      return state;
    }

    return { emulator, terminal, snapshot, serialize };
  }

  it("restores nothing below the prompt after a long command was deleted on Windows", async () => {
    const prompt = "C:\\V1>";
    function openConPty(restored?: XtermTerminalEmulator.State) {
      const exit = Promise.withResolvers<number>(),
        emulator = new XtermTerminalEmulator(
          document.createElement("div"),
          vi.fn((): Pseudoterminal => ({
            kill: vi.fn(() => {
              exit.resolve(0);
            }),
            // Rows are kept as ConPTY has them while the session runs.
            onExit: exit.promise,
            pipe: vi.fn().mockResolvedValue(undefined),
            win32Backend: "conpty",
          })),
          restored,
          {
            cols: 20,
            rows: 6,
            windowsPty: { backend: "conpty", buildNumber: 26_100 },
          },
        );
      onTestFinished(async () => emulator.close(false));
      return emulator;
    }
    function shown({ buffer, rows }: Terminal): (string | undefined)[] {
      return Array.from({ length: rows }, (_, y) =>
        buffer.normal.getLine(y)?.translateToString(true),
      );
    }
    const emulator = openConPty(),
      { terminal } = emulator;
    await emulator.pseudoterminal;

    // `cmd.exe` writes three rows, and clears them from the prompt on.
    await writePromise(
      terminal,
      `out\r\n${prompt}\x1b[2;7H${"x".repeat(45)}\x1b[4;12H`,
    );
    await writePromise(
      terminal,
      "\x1b[2;7H\x1b[K\x1b[3;1H\x1b[K\x1b[E\x1b[K\x1b[2;7H",
    );
    expect(terminal.buffer.normal.getLine(3)?.isWrapped).toBe(true);

    const restored = openConPty(emulator.serialize());
    await restored.pseudoterminal;
    expect(shown(restored.terminal)).toEqual(["out", prompt, "", "", "", ""]);
    expect(shown(terminal)).toEqual(shown(restored.terminal));
  });

  it("only walks scrollback for terminals that changed between saves", async () => {
    const idle = open(),
      busy = open();
    await writePromise(idle.terminal, "idle history");
    const saved = idle.snapshot();
    idle.terminal.select(0, 0, 4);
    for (const text of ["first\r", "other\r"]) {
      await writePromise(busy.terminal, text);
      expect(busy.snapshot().data).toContain(text.trim());
      expect(idle.snapshot()).toBe(saved);
    }
    expect(idle.serialize).toHaveBeenCalledExactlyOnceWith({
      excludeAltBuffer: true,
      excludeModes: true,
    });
    expect(busy.serialize).toHaveBeenCalledTimes(2);
  });

  it("reuses the saved history snapshot once replay finishes", async () => {
    const { emulator, snapshot, serialize } = open({
      columns: 12,
      rows: 3,
      scrollLine: -1,
      data: "restored\r",
    });
    expect(emulator.serialize().data).toBe("");
    expect(serialize).toHaveBeenCalledTimes(1);
    await emulator.pseudoterminal;
    expect(snapshot().data).toContain("restored");
    expect(serialize).toHaveBeenCalledTimes(2);
  });

  it("matches fresh history through trimming, buffer switches, reflow and scrolling", async () => {
    // Give xterm measurable cells so its real viewport can scroll in happy-dom.
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(256);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(16);
    const { terminal, snapshot, serialize } = open();
    await writePromise(terminal, "0\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n");
    const full = snapshot();
    await writePromise(terminal, "7\r\n");
    expect(snapshot().data).not.toBe(full.data);

    // The normal cursor ends where it started in both mixed-buffer writes.
    await writePromise(terminal, "first\r\x1b[?1049h");
    const entered = snapshot();
    await writePromise(terminal, "alt\r\nscreen\r\noutput\r\n");
    expect(snapshot()).toBe(entered);
    expect(serialize).toHaveBeenCalledTimes(3);
    await writePromise(terminal, "\x1b[?1049lother\r\x1b[?1049h");
    expect(snapshot().data).toContain("other");
    await writePromise(terminal, "\x1b[?1049l");
    snapshot();

    await writePromise(terminal, "a wrapped history line\r\n");
    snapshot();
    terminal.resize(8, 4);
    expect(snapshot().columns).toBe(8);
    terminal.scrollToTop();
    expect(snapshot().scrollLine).toBe(0);
    terminal.scrollToBottom();
    expect(snapshot().scrollLine).toBe(-1);
    expect(serialize).toHaveBeenCalledTimes(9);
  });

  it("refreshes history when increasing scrollback clamps the cursor on a full row", async () => {
    const { terminal, snapshot } = open(),
      { normal } = terminal.buffer,
      row = { baseY: 0, cursorY: 0, length: 3 };
    await writePromise(terminal, "abcdefghijkl");
    const before = snapshot();
    expect(normal).toMatchObject({ ...row, cursorX: 12 });

    terminal.options.scrollback = 5;
    expect(normal).toMatchObject({ ...row, cursorX: 11 });
    expect(snapshot().data).not.toBe(before.data);
  });

  it("drops cleared rows when only the cursor row changes", async () => {
    const { terminal, snapshot } = open(),
      { normal } = terminal.buffer;
    await writePromise(terminal, "a\r\nb\r\nc");
    const before = snapshot();
    expect(before.scrollLine).toBe(-1);
    expect(before.data).toContain("a");
    expect(normal).toMatchObject({
      baseY: 0,
      length: 3,
      cursorX: 1,
      cursorY: 2,
    });

    terminal.clear();
    expect(normal).toMatchObject({
      baseY: 0,
      length: 3,
      cursorX: 1,
      cursorY: 0,
    });
    const after = snapshot();
    expect(after.scrollLine).toBe(-1);
    expect(after.data).not.toContain("a");
    expect(after.data).toContain("c");
  });

  it("drops cleared scrollback while the viewport stays pinned to the bottom", async () => {
    const { terminal, snapshot } = open(),
      { normal } = terminal.buffer;
    // Home the cursor on the first visible row so clear() leaves it in place.
    await writePromise(
      terminal,
      "0\r\nold one\r\nold two\r\n3\r\n4\r\nkeep\r\n6\r\n7\x1b[H",
    );
    const before = snapshot();
    expect(normal).toMatchObject({
      baseY: 4,
      length: 7,
      cursorX: 0,
      cursorY: 0,
    });
    expect(before.scrollLine).toBe(-1);
    expect(before.data).toContain("old one");
    expect(before.data).toContain("old two");

    terminal.clear();
    expect(normal).toMatchObject({
      baseY: 0,
      length: 3,
      cursorX: 0,
      cursorY: 0,
    });
    const after = snapshot();
    expect(after).not.toBe(before);
    expect(after.scrollLine).toBe(-1);
    expect(after.data).not.toContain("old");
    expect(after.data).toContain("keep");
  });

  it.each([
    ["foreground", "\x1b[31m", "\x1b[39m"],
    ["background", "\x1b[44m", "\x1b[49m"],
    ["curly underline", "\x1b[4:3m", "\x1b[24m"],
    [
      "open OSC 8 link",
      "\x1b]8;id=test;https://example.org\x07",
      "\x1b]8;;\x07",
    ],
  ])(
    "tracks the shared cursor style (%s) while ignoring alternate-screen text",
    async (_style, apply, clear) => {
      const { terminal, snapshot, serialize } = open();
      await writePromise(terminal, "shell\x1b[?1049h");
      const shell = snapshot();
      await writePromise(terminal, `${apply}text`);
      const styled = snapshot();
      expect(styled.data).not.toBe(shell.data);
      // The redraw returns to the same attributes before the next save.
      await writePromise(terminal, `${clear}plain${apply}styled`);
      expect(snapshot()).toBe(styled);
      await writePromise(terminal, "\x1b[?1049l");
      expect(snapshot()).toEqual(shell);
      expect(serialize).toHaveBeenCalledTimes(3);
    },
  );

  it("tracks the changed hyperlink underline after restoring the alternate-screen cursor", async () => {
    const { terminal, snapshot } = open();
    await writePromise(
      terminal,
      "shell\x1b[?1049h\x1b]8;id=a;https://example.org\x07\x1b7",
    );
    const linked = snapshot();
    // Restoring the cursor restores fg and bg, but leaves the link closed.
    await writePromise(terminal, "\x1b]8;;\x07\x1b8");
    expect(snapshot().data).not.toBe(linked.data);
  });

  it.each(["normal", "alternate"])(
    "drops the last normal row after shrinking and growing with the %s buffer active",
    async (buffer) => {
      const { terminal, snapshot } = open(),
        { cols, rows } = terminal;
      await writePromise(terminal, "top\r\n\r\nbelow\x1b[2A");
      if (buffer === "alternate") await writePromise(terminal, "\x1b[?1049h");
      expect(terminal.buffer.active.type).toBe(buffer);
      const before = snapshot();
      expect(before.data).toContain("below");

      terminal.resize(cols, rows - 1);
      terminal.resize(cols, rows);
      const after = snapshot();
      expect(after).not.toBe(before);
      expect(after.data).not.toContain("below");
    },
  );

  it("refreshes after a synchronous reset with identical cursor and buffer dimensions", async () => {
    const { terminal, snapshot } = open();
    await writePromise(terminal, "erase me\r");
    expect(snapshot().data).toContain("erase me");
    terminal.reset();
    expect(snapshot().data).toBe("");
  });

  it("observes an in-place edit in the callback of a non-empty write before onWriteParsed fires", async () => {
    const { emulator, terminal, snapshot } = open();
    await writePromise(terminal, "first\r");
    const before = snapshot(),
      during = await new Promise<XtermTerminalEmulator.State>((resolve) => {
        terminal.write("other\r", () => {
          resolve(emulator.serialize());
        });
      });
    expect(during.data).not.toBe(before.data);
    expect(during).toEqual(snapshot());
  });

  it("detects normal scrollback trimmed by a live option change on the alternate screen", async () => {
    const { terminal, snapshot } = open();
    await writePromise(
      terminal,
      "one\r\ntwo\r\nthree\r\nfour\r\nfive\x1b[?1049h",
    );
    expect(snapshot().data).toContain("one");
    terminal.options.scrollback = 0;
    expect(snapshot().data).not.toContain("one");
  });
});

describe("XtermTerminalEmulator lifecycle", () => {
  it.each([
    {
      description: "restores a mid-page scroll position",
      scrollLine: (baseY: number): number => baseY - 2,
      expectedLine: (baseY: number): number => baseY - 2,
    },
    {
      description: "restores the bottom sentinel to the bottom",
      scrollLine: (): number => XtermTerminalEmulator.State.SCROLL_LINE_BOTTOM,
      expectedLine: (baseY: number): number => baseY,
    },
    {
      description: "clamps a scroll position beyond the buffer",
      scrollLine: (baseY: number): number => baseY + 1,
      expectedLine: (baseY: number): number => baseY,
    },
  ])("$description", async ({ scrollLine, expectedLine }) => {
    const baseY = 92;
    const state: XtermTerminalEmulator.State = {
        columns: 80,
        data: Array.from(
          { length: 101 },
          (_, line) => `${String(line)}\r\n`,
        ).join(""),
        rows: 10,
        scrollLine: scrollLine(baseY),
      },
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((terminal: Terminal): Pseudoterminal => {
          expect(terminal.buffer.active.baseY).toBe(baseY);
          return {
            kill: vi.fn(),
            onExit: Promise.resolve(0),
            pipe: vi.fn(),
          };
        }),
        state,
        undefined,
        stubAddons(),
      );
    const scrollToLine = vi.spyOn(emulator.terminal, "scrollToLine"),
      scrollToBottom = vi.spyOn(emulator.terminal, "scrollToBottom");
    try {
      await emulator.pseudoterminal;
      expect(emulator.terminal.buffer.active.baseY).toBe(baseY);
      if (
        scrollLine(baseY) === XtermTerminalEmulator.State.SCROLL_LINE_BOTTOM
      ) {
        expect(scrollToBottom).toHaveBeenCalledOnce();
      } else {
        expect(scrollToLine).toHaveBeenCalledWith(expectedLine(baseY));
      }
    } finally {
      await emulator.close(false);
    }
  });

  it("waits for piping before exposing or resizing the pseudoterminal", async () => {
    const created = Promise.withResolvers<Pseudoterminal>(),
      piped = Promise.withResolvers<undefined>(),
      pipeStarted = Promise.withResolvers<undefined>(),
      pseudoterminal: Pseudoterminal = {
        kill: vi.fn(),
        onExit: Promise.resolve(0),
        pipe: vi.fn(() => {
          pipeStarted.resolve(undefined);
          return piped.promise;
        }),
        resize: vi.fn().mockResolvedValue(undefined),
      };
    const emulator = new XtermTerminalEmulator(
      document.createElement("div"),
      vi.fn(() => created.promise),
      undefined,
      undefined,
      stubAddons(() => ({ cols: 80, rows: 24 })),
    );
    const ready = vi.fn(),
      resized = emulator.resize(true);
    void emulator.pseudoterminal.then(ready);
    try {
      // A pre-session resize must wait for the pseudoterminal instead of
      // reaching a backend that does not exist yet.
      await tick();
      expect(pseudoterminal.resize).not.toHaveBeenCalled();
      created.resolve(pseudoterminal);
      await pipeStarted.promise;
      await tick();
      expect(ready).not.toHaveBeenCalled();
      expect(pseudoterminal.resize).not.toHaveBeenCalled();
      piped.resolve(undefined);
      await resized;
      expect(ready).toHaveBeenCalledWith(pseudoterminal);
      expect(pseudoterminal.resize).toHaveBeenCalledWith(80, 24);
    } finally {
      created.resolve(pseudoterminal);
      piped.resolve(undefined);
      await resized;
      await emulator.close(false);
    }
  });

  it.each([true, false])(
    "kills while piping is pending and joins piping before disposal (required: %s)",
    async (mustClosePseudoterminal) => {
      const pipeStarted = Promise.withResolvers<undefined>(),
        piped = Promise.withResolvers<undefined>(),
        exit = Promise.withResolvers<number>(),
        element = document.body.appendChild(document.createElement("div")),
        lateAddon = new TestAddon(),
        disposeLateAddon = vi.spyOn(lateAddon, "dispose"),
        kill = vi.fn(),
        emulator = new XtermTerminalEmulator(
          element,
          vi.fn((): Pseudoterminal => ({
            kill,
            onExit: exit.promise,
            pipe: vi.fn(async (terminal: Terminal) => {
              pipeStarted.resolve(undefined);
              await piped.promise;
              terminal.loadAddon(lateAddon);
            }),
          })),
          undefined,
          undefined,
          stubAddons(),
        );
      await pipeStarted.promise;
      const dispose = vi.spyOn(emulator.terminal, "dispose"),
        settled = vi.fn(),
        closing = emulator.close(mustClosePseudoterminal);
      void closing.then(settled);
      try {
        expect(element.isConnected).toBe(false);
        await tick();
        expect(kill).toHaveBeenCalledOnce();
        expect(dispose).not.toHaveBeenCalled();

        piped.resolve(undefined);
        await tick();
        expect(dispose).toHaveBeenCalledOnce();
        expect(disposeLateAddon).toHaveBeenCalledOnce();
        expect(settled).not.toHaveBeenCalled();
      } finally {
        piped.resolve(undefined);
        exit.resolve(0);
        await closing;
        element.remove();
      }
    },
  );

  it.each(["aborted", "returned", "failed"])(
    "aborts a pending factory and handles its %s result",
    async (result) => {
      const created = Promise.withResolvers<Pseudoterminal>(),
        factory = vi.fn(
          (_terminal: Terminal, _addons: unknown, _signal?: AbortSignal) =>
            created.promise,
        ),
        kill = vi.fn(),
        emulator = new XtermTerminalEmulator(
          document.createElement("div"),
          factory,
          undefined,
          undefined,
          stubAddons(),
        );
      await tick();
      const signal = factory.mock.calls[0]?.[2],
        dispose = vi.spyOn(emulator.terminal, "dispose"),
        closing = emulator.close(true),
        outcome = closing.catch((error: unknown) => error),
        error = new Error("factory failed during close");
      try {
        expect(signal?.aborted).toBe(true);
      } finally {
        if (result === "returned") {
          created.resolve({ kill, onExit: Promise.resolve(0), pipe: vi.fn() });
        } else {
          created.reject(
            result === "aborted" ? new ConPtyControlError("aborted") : error,
          );
        }
        await outcome;
      }
      if (result === "failed") await expect(closing).rejects.toBe(error);
      else await expect(closing).resolves.toBeUndefined();
      expect(kill).toHaveBeenCalledTimes(result === "returned" ? 1 : 0);
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  it("aborts a warm ConPTY before hello without starting a cold host", async () => {
    // Keep the real control promises, but avoid opening a native pipe or process.
    const server = new Server();
    vi.spyOn(server, "listen").mockImplementation(() => {
      server.emit("listening");
      return server;
    });
    vi.spyOn(environment, "applyEnv").mockResolvedValue({});
    const control = await WindowsNamedPipeControlChannel.create({
        createServer: vi.fn(() => server),
        randomUUID: vi.fn(() => "emulator-test"),
        deferred: true,
      }),
      start = vi.spyOn(control, "start").mockResolvedValue(undefined),
      stdin = new PassThrough(),
      stdout = new PassThrough(),
      stderr = new PassThrough(),
      host = Object.assign(new ChildProcess(), {
        stdin,
        stdout,
        stderr,
        stdio: [
          stdin,
          stdout,
          stderr,
          null,
          null,
        ] satisfies ChildProcessWithoutNullStreams["stdio"],
      }),
      killHost = vi.spyOn(host, "kill").mockImplementation(() => {
        // Model the process exit observed after an early termination request.
        Object.defineProperty(host, "signalCode", { value: "SIGTERM" });
        host.emit("exit", null, "SIGTERM");
        return true;
      }),
      pool = new ConPtyHostPool(),
      context = new TerminalPlugin(new App(), {
        id: "emulator-test",
        name: "Emulator test",
        version: "0.0.0",
        minAppVersion: "1.4.11",
        description: "Emulator lifecycle test",
        author: "test",
      }),
      dependencies = {
        // A regression must fail promptly instead of hanging in a cold handshake.
        createControl: vi
          .fn()
          .mockRejectedValue(new Error("unexpected cold host")),
        materializeSource: vi.fn().mockResolvedValue("test-host.py"),
        source: Promise.resolve("test host"),
        spawn: vi.fn().mockResolvedValue(host),
        pool,
      };
    vi.spyOn(pool, "acquire").mockReturnValue({ control, host, generation: 0 });
    const pty = new ConPtyPseudoterminal(
        context,
        { executable: "cmd.exe", pythonExecutable: "test-python" },
        dependencies,
      ),
      kill = vi.spyOn(pty, "kill"),
      pipe = vi.spyOn(pty, "pipe"),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn(() => new RefPsuedoterminal(pty)),
        undefined,
        undefined,
        stubAddons(),
      );
    await tick();
    const closing = emulator.close();
    try {
      expect(start).toHaveBeenCalledOnce();
      expect(pipe).toHaveBeenCalledOnce();
      await tick();
      expect(kill).toHaveBeenCalledOnce();
      await closing;
      await expect(emulator.pseudoterminal).rejects.toMatchObject({
        reason: "aborted",
      });
      await expect(pty.shell).rejects.toMatchObject({ reason: "aborted" });
      await expect(pty.onExit).rejects.toMatchObject({ reason: "aborted" });
      expect(killHost).toHaveBeenCalled();
      expect(dependencies.createControl).not.toHaveBeenCalled();
      expect(dependencies.spawn).not.toHaveBeenCalled();
    } finally {
      await control.dispose();
      await closing.catch(vi.fn());
      pool.dispose();
      host.stdin.destroy();
      host.stdout.destroy();
      host.stderr.destroy();
    }
  });

  it("disposes after a pending pipe rejects during close", async () => {
    const pipeStarted = Promise.withResolvers<undefined>(),
      piped = Promise.withResolvers<undefined>(),
      kill = vi.fn(),
      error = new Error("pipe failed"),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill,
          onExit: Promise.resolve(0),
          pipe: vi.fn(() => {
            pipeStarted.resolve(undefined);
            return piped.promise;
          }),
        })),
        undefined,
        undefined,
        stubAddons(),
      );
    await pipeStarted.promise;
    const dispose = vi.spyOn(emulator.terminal, "dispose"),
      closing = emulator.close(false);
    try {
      piped.reject(error);
      await expect(emulator.pseudoterminal).rejects.toBe(error);
      await closing;
      expect(kill).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      piped.reject(error);
      await closing;
    }
  });

  it.each([true, false])(
    "handles a kill failure (required: %s)",
    async (mustClosePseudoterminal) => {
      vi.spyOn(console, "debug").mockImplementation(vi.fn());
      const piped = Promise.withResolvers<undefined>(),
        pipeStarted = Promise.withResolvers<undefined>(),
        pipe = vi.fn(() => {
          pipeStarted.resolve(undefined);
          return piped.promise;
        }),
        kill = vi.fn().mockRejectedValue(new Error("seeded kill failure")),
        pseudoterminal: Pseudoterminal = {
          kill,
          onExit: new Promise<number>(() => {}),
          pipe,
        },
        factory = vi.fn(() => pseudoterminal),
        addons = stubAddons(),
        emulator = new XtermTerminalEmulator(
          document.createElement("div"),
          factory,
          undefined,
          undefined,
          addons,
        );

      await pipeStarted.promise;
      const dispose = vi.spyOn(emulator.terminal, "dispose"),
        closing = emulator.close(mustClosePseudoterminal),
        outcome = closing.catch((error: unknown) => error);
      try {
        await tick();
        expect(kill).toHaveBeenCalledOnce();
        expect(dispose).not.toHaveBeenCalled();
      } finally {
        piped.resolve(undefined);
        await outcome;
      }
      if (mustClosePseudoterminal)
        await expect(closing).rejects.toThrow("seeded kill failure");
      else await expect(closing).resolves.toBeUndefined();

      expect(factory).toHaveBeenCalledWith(
        expect.anything(),
        emulator.addons,
        expect.any(AbortSignal),
      );
      expect(pipe).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  it("detaches during startup but lets piping finish before disposal", async () => {
    let resolvePty = (_pty: Pseudoterminal): void => {};
    const element = document.body.appendChild(document.createElement("div")),
      emulator = new XtermTerminalEmulator(
        element,
        () =>
          new Promise<Pseudoterminal>((resolve) => {
            resolvePty = resolve;
          }),
        undefined,
        undefined,
        stubAddons(),
      );
    // Start the asynchronous factory, leaving its result pending.
    await Promise.resolve();
    const dispose = vi.spyOn(emulator.terminal, "dispose"),
      pipe = vi.fn(() => {
        expect(dispose).not.toHaveBeenCalled();
      }),
      kill = vi.fn(),
      closing = emulator.close();
    try {
      expect(element.isConnected).toBe(false);
      expect(dispose).not.toHaveBeenCalled();
    } finally {
      resolvePty({ kill, onExit: Promise.resolve(0), pipe });
      await closing;
      element.remove();
    }
    expect(pipe).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("closes cleanly after the pseudoterminal factory fails", async () => {
    const emulator = new XtermTerminalEmulator(
      document.createElement("div"),
      vi.fn(() => {
        throw new Error("factory failed");
      }),
      undefined,
      undefined,
      stubAddons(),
    );
    const dispose = vi.spyOn(emulator.terminal, "dispose");

    await expect(emulator.pseudoterminal).rejects.toThrow("factory failed");
    await emulator.close(false);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "detaches before kill settles and disposes before exit (required: %s)",
    async (mustClosePseudoterminal) => {
      let resolveKill = (): void => {},
        resolveExit = (_exit: number): void => {};
      const killed = new Promise<void>((resolve) => {
          resolveKill = resolve;
        }),
        onExit = new Promise<number>((resolve) => {
          resolveExit = resolve;
        }),
        element = document.body.appendChild(document.createElement("div")),
        disposer = new DisposerAddon(() => {
          element.remove();
        }),
        kill = vi.fn(() => killed),
        emulator = new XtermTerminalEmulator(
          element,
          vi.fn((): Pseudoterminal => ({
            kill,
            onExit,
            pipe: vi.fn(),
          })),
          undefined,
          undefined,
          { ...stubAddons(), disposer },
        );

      await emulator.pseudoterminal;
      const dispose = vi.spyOn(emulator.terminal, "dispose"),
        disposeAddon = vi.spyOn(disposer, "dispose"),
        settled = vi.fn(),
        closing = emulator.close(mustClosePseudoterminal);
      void closing.then(settled);
      try {
        expect(element.isConnected).toBe(false);
        await Promise.resolve();
        expect(kill).toHaveBeenCalledOnce();
        expect(dispose).not.toHaveBeenCalled();

        resolveKill();
        await vi.waitFor(() => {
          expect(dispose).toHaveBeenCalledOnce();
        });
        expect(disposeAddon).toHaveBeenCalledOnce();
        expect(settled).not.toHaveBeenCalled();
      } finally {
        resolveKill();
        resolveExit(0);
        await closing;
        element.remove();
      }
      expect(settled).toHaveBeenCalledOnce();
    },
  );

  it("applies each xterm resize before sending it to the PTY", async () => {
    const order: string[] = [],
      resize = vi.fn(() => {
        order.push("pty");
        return Promise.resolve();
      }),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill: vi.fn(),
          onExit: Promise.resolve(0),
          pipe: vi.fn(),
          resize,
        })),
        undefined,
        undefined,
        stubAddons(() => ({ cols: 132, rows: 43 })),
      );
    await emulator.pseudoterminal;
    const xtermResize = vi
      .spyOn(emulator.terminal, "resize")
      .mockImplementation(() => {
        order.push("xterm");
      });
    vi.useFakeTimers();
    try {
      const resizing = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      await resizing;

      expect(xtermResize).toHaveBeenCalledWith(132, 43);
      expect(resize).toHaveBeenCalledWith(132, 43);
      expect(order).toEqual(["xterm", "pty"]);
    } finally {
      vi.useRealTimers();
      await emulator.close(false);
    }
  });

  it("coalesces resize requests down to the applied sizes", async () => {
    const dimensions: readonly {
        readonly cols: number;
        readonly rows: number;
      }[] = [
        { cols: 80, rows: 24 },
        { cols: 100, rows: 30 },
        { cols: 132, rows: 43 },
      ],
      resize = vi.fn().mockResolvedValue(undefined);
    let dimensionIndex = 0;
    const emulator = new XtermTerminalEmulator(
      document.createElement("div"),
      vi.fn((): Pseudoterminal => ({
        kill: vi.fn(),
        onExit: Promise.resolve(0),
        pipe: vi.fn(),
        resize,
      })),
      undefined,
      undefined,
      stubAddons(() => dimensions[dimensionIndex]),
    );
    await emulator.pseudoterminal;
    const xtermResize = vi
      .spyOn(emulator.terminal, "resize")
      .mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const first = emulator.resize();
      dimensionIndex = 1;
      const second = emulator.resize();
      dimensionIndex = 2;
      const third = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([first, second, third]);

      // The throttle drops the middle request; the trailing size still lands.
      expect(xtermResize.mock.calls).toEqual([
        [80, 24],
        [132, 43],
      ]);
      expect(resize).toHaveBeenLastCalledWith(132, 43);
    } finally {
      vi.useRealTimers();
      await emulator.close(false);
    }
  });

  it("repeats identical PTY sizes without resize acknowledgment", async () => {
    const resize = vi.fn().mockResolvedValue(undefined),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill: vi.fn(),
          onExit: Promise.resolve(0),
          pipe: vi.fn(),
          resize,
        })),
        undefined,
        undefined,
        stubAddons(() => ({ cols: 80, rows: 24 })),
      );
    await emulator.pseudoterminal;
    vi.useFakeTimers();
    try {
      for (let count = 0; count < 2; ++count) {
        const resizing = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await resizing;
      }
      expect(resize.mock.calls).toEqual([
        [80, 24],
        [80, 24],
      ]);
    } finally {
      vi.useRealTimers();
      await emulator.close(false);
    }
  });

  it.each([
    { cols: 100, rows: 24 },
    { cols: 80, rows: 30 },
  ])("skips unchanged PTY sizes and sends $cols by $rows", async (changed) => {
    const dimensions = vi.fn(() => ({ cols: 80, rows: 24 })),
      resize = vi.fn().mockResolvedValue(undefined),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill: vi.fn(),
          onExit: Promise.resolve(0),
          pipe: vi.fn(),
          resize,
          resizeIsAcknowledged: true,
        })),
        undefined,
        undefined,
        stubAddons(dimensions),
      );
    await emulator.pseudoterminal;
    vi.useFakeTimers();
    try {
      for (let count = 0; count < 2; ++count) {
        const resizing = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await resizing;
      }
      expect(resize.mock.calls).toEqual([[80, 24]]);

      dimensions.mockReturnValue(changed);
      const resizing = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      await resizing;
      expect(resize.mock.calls).toEqual([
        [80, 24],
        [changed.cols, changed.rows],
      ]);
    } finally {
      vi.useRealTimers();
      await emulator.close(false);
    }
  });

  it.each([true, false])(
    "forgets the last PTY size after rejection and retries (required: %s)",
    async (required) => {
      vi.spyOn(console, "debug").mockImplementation(vi.fn());
      const dimensions = vi.fn(() => ({ cols: 80, rows: 24 })),
        resize = vi.fn().mockResolvedValue(undefined),
        emulator = new XtermTerminalEmulator(
          document.createElement("div"),
          vi.fn((): Pseudoterminal => ({
            kill: vi.fn(),
            onExit: Promise.resolve(0),
            pipe: vi.fn(),
            resize,
            resizeIsAcknowledged: true,
          })),
          undefined,
          undefined,
          stubAddons(dimensions),
        );
      await emulator.pseudoterminal;
      vi.useFakeTimers();
      try {
        const first = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await first;

        const error = new Error("resize failed");
        resize.mockRejectedValueOnce(error);
        dimensions.mockReturnValue({ cols: 100, rows: 30 });
        const failed = emulator
          .resize(required)
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await failed).toBe(required ? error : undefined);

        // A failed resize may have partially applied, invalidating the old size.
        dimensions.mockReturnValue({ cols: 80, rows: 24 });
        const restored = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await restored;
        dimensions.mockReturnValue({ cols: 100, rows: 30 });
        const retry = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await retry;
        const repeated = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await repeated;
        expect(resize.mock.calls).toEqual([
          [80, 24],
          [100, 30],
          [80, 24],
          [100, 30],
        ]);
      } finally {
        vi.useRealTimers();
        await emulator.close(false);
      }
    },
  );

  it("sends a return to the previous size while another PTY resize is pending", async () => {
    const dimensions = vi.fn(() => ({ cols: 80, rows: 24 })),
      resize = vi.fn().mockResolvedValue(undefined),
      pending = Promise.withResolvers<undefined>(),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill: vi.fn(),
          onExit: Promise.resolve(0),
          pipe: vi.fn(),
          resize,
          resizeIsAcknowledged: true,
        })),
        undefined,
        undefined,
        stubAddons(dimensions),
      );
    await emulator.pseudoterminal;
    vi.useFakeTimers();
    try {
      const first = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      await first;

      resize.mockReturnValueOnce(pending.promise);
      dimensions.mockReturnValue({ cols: 100, rows: 30 });
      const delayed = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      dimensions.mockReturnValue({ cols: 80, rows: 24 });
      const restored = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      await restored;
      expect(resize.mock.calls).toEqual([
        [80, 24],
        [100, 30],
        [80, 24],
      ]);

      // A late completion cannot replace the most recently sent size.
      pending.resolve(undefined);
      await delayed;
      dimensions.mockReturnValue({ cols: 100, rows: 30 });
      for (let count = 0; count < 2; ++count) {
        const resizing = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await resizing;
      }
      expect(resize.mock.calls).toEqual([
        [80, 24],
        [100, 30],
        [80, 24],
        [100, 30],
      ]);
    } finally {
      pending.resolve(undefined);
      vi.useRealTimers();
      await emulator.close(false);
    }
  });
});

describe("XtermTerminalEmulator on ConPTY", () => {
  const conPtyOptions = {
    windowsPty: { backend: "conpty", buildNumber: 26100 },
  } as const;

  function conPtyEmulator(
    dimensions: () => StubDimensions,
    resize: Pseudoterminal["resize"],
    win32Backend: Pseudoterminal["win32Backend"] = "conpty",
    consoleHost?: Pseudoterminal["consoleHost"],
    exit = Promise.withResolvers<number>(),
  ): XtermTerminalEmulator<StubAddons> {
    return new XtermTerminalEmulator(
      document.createElement("div"),
      vi.fn((): Pseudoterminal => ({
        consoleHost,
        // The shell runs until the terminal kills it.
        kill: vi.fn(() => {
          exit.resolve(0);
        }),
        onExit: exit.promise,
        pipe: vi.fn(),
        resize,
        resizeIsAcknowledged: true,
        win32Backend,
      })),
      undefined,
      conPtyOptions,
      stubAddons(dimensions),
    );
  }

  async function resized(
    emulator: XtermTerminalEmulator<StubAddons>,
    required = true,
  ): Promise<unknown> {
    const resizing = emulator.resize(required).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    return resizing;
  }

  it("sends ConPTY every size the terminal took, one after another", async () => {
    const dimensions = vi.fn(() => ({ cols: 100, rows: 24 })),
      pending = Promise.withResolvers<undefined>(),
      resize = vi
        .fn<NonNullable<Pseudoterminal["resize"]>>()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue(undefined),
      emulator = conPtyEmulator(dimensions, resize);
    await emulator.pseudoterminal;
    vi.useFakeTimers();
    try {
      const first = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      dimensions.mockReturnValue({ cols: 60, rows: 24 });
      const second = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      dimensions.mockReturnValue({ cols: 90, rows: 24 });
      const third = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);

      // ConPTY reflows at every size: none is skipped or sent early.
      expect(emulator.terminal.cols).toBe(90);
      expect(resize.mock.calls).toEqual([[100, 24]]);
      pending.resolve(undefined);
      await Promise.all([first, second, third]);
      expect(resize.mock.calls).toEqual([
        [100, 24],
        [60, 24],
        [90, 24],
      ]);
    } finally {
      pending.resolve(undefined);
      vi.useRealTimers();
      await emulator.close(false);
    }
  });

  describe("while the pane is dragged", () => {
    /**
     * Drag it from 100 to 60 columns. Every other resize of the terminal takes
     * longer. The PTY's throttle starts after it, so it is not due yet when the
     * next one is done sooner. Returns whether each call succeeded.
     */
    async function drag(
      resize: (columns: number) => Promise<void>,
      took: (columns: number, close: () => Promise<void>) => void,
    ): Promise<readonly boolean[]> {
      const dimensions = vi.fn(() => ({ cols: 100, rows: 24 })),
        emulator = conPtyEmulator(dimensions, resize);
      await emulator.pseudoterminal;
      let closed: Promise<void> | undefined,
        slow = false;
      const close = (): Promise<void> => (closed ??= emulator.close(false)),
        calls: Promise<boolean>[] = [];
      vi.useFakeTimers();
      try {
        emulator.terminal.onResize(({ cols }) => {
          took(cols, close);
          slow = !slow;
          vi.setSystemTime(Date.now() + (slow ? 15 : 1));
        });
        for (let cols = 99; cols >= 60; --cols) {
          dimensions.mockReturnValue({ cols, rows: 24 });
          calls.push(
            emulator.resize().then(
              () => true,
              () => false,
            ),
          );
          await vi.advanceTimersByTimeAsync(10);
        }
        await vi.advanceTimersByTimeAsync(1_000);
        return await Promise.all(calls);
      } finally {
        vi.useRealTimers();
        await close();
      }
    }

    it("sends ConPTY each size before the terminal takes the next one", async () => {
      const order: string[] = [],
        taken: number[] = [];
      const done = await drag(
        (columns) => {
          order.push(`ConPTY ${String(columns)}`);
          return Promise.resolve();
        },
        (columns) => {
          taken.push(columns);
          order.push(`terminal ${String(columns)}`);
        },
      );

      expect(done).not.toContain(false);
      expect(taken.at(-1)).toBe(60);
      expect(order).toEqual(
        taken.flatMap((columns) => [
          `terminal ${String(columns)}`,
          `ConPTY ${String(columns)}`,
        ]),
      );
    });

    it("reports a size that ConPTY refused, though it took the next one", async () => {
      const sent: number[] = [];
      const done = await drag((columns) => {
        sent.push(columns);
        return sent.length === 2
          ? Promise.reject(new Error("refused"))
          : Promise.resolve();
      }, vi.fn());

      expect(sent.at(-1)).toBe(60);
      expect(done).toContain(false);
    });

    // The PTY's throttle is not due until later, and only once.
    it("sends the last size once when the terminal closes before the PTY's turn", async () => {
      const sent: number[] = [];
      await drag(
        (columns) => {
          sent.push(columns);
          return new Promise((resolve) => {
            self.setTimeout(resolve, columns === 60 ? 300 : 0);
          });
        },
        (columns, close) => {
          if (columns === 60) {
            void close();
          }
        },
      );

      expect(sent.filter((columns) => columns === 60)).toHaveLength(1);
    });
  });

  it.each([true, false])(
    "catches ConPTY up after a failed resize (required: %s)",
    async (required) => {
      vi.spyOn(console, "debug").mockImplementation(vi.fn());
      const dimensions = vi.fn(() => ({ cols: 100, rows: 24 })),
        error = new Error("resize failed"),
        resize = vi
          .fn<NonNullable<Pseudoterminal["resize"]>>()
          .mockRejectedValueOnce(error)
          .mockResolvedValue(undefined),
        emulator = conPtyEmulator(dimensions, resize);
      await emulator.pseudoterminal;
      vi.useFakeTimers();
      try {
        expect(await resized(emulator, required)).toBe(
          required ? error : undefined,
        );
        // The terminal keeps its size; ConPTY gets it on the next resize.
        expect(await resized(emulator)).toBeUndefined();
        expect(await resized(emulator)).toBeUndefined();
        expect(resize.mock.calls).toEqual([
          [100, 24],
          [100, 24],
        ]);
      } finally {
        vi.useRealTimers();
        await emulator.close(false);
      }
    },
  );

  it.each([
    { cursorY: 2, win32Backend: "conpty" },
    { cursorY: 4, win32Backend: "legacy" },
  ] as const)(
    "puts the cursor on row $cursorY after a narrow and wide drag on $win32Backend",
    async ({ cursorY, win32Backend }) => {
      const dimensions = vi.fn(() => ({ cols: 20, rows: 5 })),
        resize = vi.fn().mockResolvedValue(undefined),
        emulator = conPtyEmulator(dimensions, resize, win32Backend),
        { terminal } = emulator;
      await emulator.pseudoterminal;
      vi.useFakeTimers();
      try {
        await resized(emulator);
        await new Promise<void>((resolve) => {
          terminal.write(
            `${["a", "b", "c", "d", "e"].map((char) => char.repeat(15)).join("\r\n")}\r\n> `,
            resolve,
          );
          void vi.advanceTimersByTimeAsync(100);
        });
        dimensions.mockReturnValue({ cols: 10, rows: 5 });
        await resized(emulator);
        dimensions.mockReturnValue({ cols: 20, rows: 5 });
        await resized(emulator);

        // ConPTY's cursor is on row 2: the next line it writes goes there.
        expect(terminal.buffer.normal.cursorY).toBe(cursorY);
        expect(
          terminal.buffer.normal
            .getLine(terminal.buffer.normal.baseY + cursorY)
            ?.translateToString(true),
        ).toBe("> ");
      } finally {
        vi.useRealTimers();
        await emulator.close(false);
      }
    },
  );

  it.each([
    { engine: "conhost", top: "A".repeat(15) },
    { engine: "openconsole", top: "AAAAA" },
  ] as const)(
    "moves a line ConPTY cut short off the top row only on conhost: $engine",
    async ({ engine, top }) => {
      const dimensions = vi.fn(() => ({ cols: 20, rows: 5 })),
        resize = vi.fn().mockResolvedValue(undefined),
        emulator = conPtyEmulator(
          dimensions,
          resize,
          "conpty",
          Promise.resolve({ detail: null, engine, fallback: null, path: null }),
        ),
        { terminal } = emulator;
      await emulator.pseudoterminal;
      vi.useFakeTimers();
      try {
        await resized(emulator);
        await new Promise<void>((resolve) => {
          terminal.write(
            `Z\r\nY\r\n${"A".repeat(25)}\r\n${"B".repeat(15)}\r\n> `,
            resolve,
          );
          void vi.advanceTimersByTimeAsync(100);
        });
        dimensions.mockReturnValue({ cols: 10, rows: 5 });
        await resized(emulator);
        dimensions.mockReturnValue({ cols: 20, rows: 5 });
        await resized(emulator);

        // ConPTY's top line is the last 15 As: its repaint would write them
        // over the row. On conhost the whole line is above it already, and
        // the row holds ConPTY's 15 As.
        const { normal } = terminal.buffer;
        expect(normal.getLine(normal.baseY)?.translateToString(true)).toBe(top);
        expect(normal.getLine(normal.baseY - 1)?.translateToString(true)).toBe(
          engine === "conhost" ? "AAAAA" : "A".repeat(20),
        );
        expect(normal.cursorY).toBe(2);
      } finally {
        vi.useRealTimers();
        await emulator.close(false);
      }
    },
  );

  it("resizes as xterm.js does once the shell exited", async () => {
    const dimensions = vi.fn(() => ({ cols: 20, rows: 5 })),
      resize = vi.fn().mockResolvedValue(undefined),
      exit = Promise.withResolvers<number>(),
      emulator = conPtyEmulator(
        dimensions,
        resize,
        "conpty",
        Promise.resolve({
          detail: null,
          engine: "conhost",
          fallback: null,
          path: null,
        }),
        exit,
      ),
      { terminal } = emulator;
    await emulator.pseudoterminal;
    exit.resolve(0);
    await exit.promise;
    vi.useFakeTimers();
    try {
      await resized(emulator);
      await new Promise<void>((resolve) => {
        terminal.write(
          `Z\r\nY\r\n${"A".repeat(25)}\r\n${"B".repeat(15)}\r\n> `,
          resolve,
        );
        void vi.advanceTimersByTimeAsync(100);
      });
      dimensions.mockReturnValue({ cols: 10, rows: 5 });
      await resized(emulator);
      dimensions.mockReturnValue({ cols: 20, rows: 5 });
      await resized(emulator);

      // No ConPTY reflows or repaints: the rows stay where xterm.js put them.
      const { normal } = terminal.buffer;
      expect(normal.getLine(normal.baseY)?.translateToString(true)).toBe("Y");
      expect(normal.cursorY).toBe(4);
    } finally {
      vi.useRealTimers();
      await emulator.close(false);
    }
  });
});
