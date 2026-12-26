import type { ITerminalAddon, Terminal } from "@xterm/xterm";
import {
  ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { Server } from "node:net";
import { PassThrough } from "node:stream";
import { App } from "obsidian";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { TerminalPlugin } from "../../../src/main.js";
import { DisposerAddon } from "../../../src/terminal/emulator-addons.js";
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
import { tick } from "../../support/helpers.js";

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
