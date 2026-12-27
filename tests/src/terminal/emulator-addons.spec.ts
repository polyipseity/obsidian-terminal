/**
 * Unit tests for `CustomKeyEventHandlerAddon` in `src/terminal/emulator-addons.ts`.
 *
 * Covers:
 * - Option+printable character passthrough (macOS xterm bug #2831 workaround)
 * - Option+non-character keys (arrows, function keys, Enter) now pass through
 *   to xterm when no keymapping matches — the old suppression was a bug
 * - Keymapping actions including the new "passthrough" action
 * - Shift+Enter ESC+CR injection via default keymapping (not hardcoded)
 * - Guard conditions (disposed, platform, setting, modifier combos)
 * - Win32 input mode (DECSET 9001): KEY_EVENT_RECORD encoding, dead-key
 *   composition deferred to the browser, layout-aware virtual keys, and no
 *   key-up record for a key whose key-down record was not sent
 * - VaultFileLinksAddon: which printed paths are links, and how a click opens
 *   the file in the leaf the view picks
 * - SynchronizedOutputScrollAddon: scroll position preservation across DEC 2026
 *   synchronized output blocks via queueMicrotask (xterm.js issue #5801 workaround)
 * - RendererAddon: WebGL context loss, visibility, and release on disposal
 * - RightClickActionAddon: clipboard actions and context menu handling with
 *   mouse tracking and the Shift override
 * - DragAndDropAddon: vault drags (read from Obsidian's drag manager), files
 *   from the system and lists of file URIs (VS Code's own list first) pasted
 *   as absolute paths, one paste per drop (one per path on Windows) and drop
 *   after drop, written for the profile's shell by the real
 *   `dropped-paths.ts`; drags without a usable path, or without one that can
 *   be written for the shell, refused, reported or left untouched
 * - ProgramStatusAddon: OSC 7501 reports, the detection reply, record lifetime
 *   (OSC 133 `A`, process exit, `ESC c`) and coalesced change notifications,
 *   on a parser made for the tests and on a terminal of xterm.js itself
 */
import type { CanvasAddon } from "@xterm/addon-canvas";
import type { WebglAddon } from "@xterm/addon-webgl";
import {
  type ILink,
  type ILinkProvider,
  type IDisposable,
  Terminal,
} from "@xterm/xterm";
import {
  type Mock,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { App, TFile, Vault, Workspace, WorkspaceLeaf } from "obsidian";
import { FileSystemAdapter, Platform as ObsidianPlatform } from "obsidian";
import {
  type PluginContext,
  notice2,
} from "@polyipseity/obsidian-plugin-library";
import { readFile } from "node:fs/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { noop } from "ts-essentials";
import { Settings } from "../../../src/settings-data.js";
import {
  CustomKeyEventHandlerAddon,
  DragAndDropAddon,
  acquireLookup,
  FollowThemeAddon,
  ProgramStatusAddon,
  RendererAddon,
  RightClickActionAddon,
  SynchronizedOutputScrollAddon,
  VaultFileLinksAddon,
} from "../../../src/terminal/emulator-addons.js";
import { DETECTION_REPLY } from "../../../src/terminal/program-status.js";
import { writePromise } from "../../../src/terminal/utils.js";
import { Win32InputMode } from "../../../src/terminal/win32-input-mode.js";
import { microtasks, tick } from "../../support/helpers.js";

/** What `DragAndDropAddon` reads of the result of `stat`. */
interface DragAndDropStats {
  readonly isDirectory: () => boolean;
  readonly isFile: () => boolean;
}

/** What `DragAndDropAddon` reads from module state, set per test. */
interface DragAndDropEnvironment {
  /** Whether `electron` can be required; `false` as on mobile. */
  electron: boolean;
  /** Whether `node:fs/promises` can be required. */
  fileSystem: boolean;
  /** `notice2` of the library: one mock for every copy of the module. */
  readonly notice2: Mock;
  /** Overrides `Platform.CURRENT`; `null` keeps the real one. */
  platform: string | null;
  /** `stat` of `node:fs/promises`, which checks the paths of a URI list. */
  readonly stat: Mock<(path: string) => Promise<DragAndDropStats>>;
  /** Electron's `webUtils`; `undefined` as in Electron before 30. */
  webUtils: { readonly getPathForFile: (file: File) => string } | undefined;
}
const dragAndDropEnvironment = vi.hoisted((): DragAndDropEnvironment => ({
  electron: true,
  fileSystem: true,
  notice2: vi.fn(),
  platform: null,
  stat: vi.fn<(path: string) => Promise<DragAndDropStats>>(),
  webUtils: void 0,
}));

vi.mock("@polyipseity/obsidian-plugin-library", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@polyipseity/obsidian-plugin-library")
    >();
  return {
    ...actual,
    Platform: {
      ...actual.Platform,
      get CURRENT() {
        return dragAndDropEnvironment.platform ?? actual.Platform.CURRENT;
      },
    },
    notice2: dragAndDropEnvironment.notice2,
  };
});

/*
 * `emulator-addons.ts` requires `electron` and `node:fs/promises` once, when
 * the module loads, through the `BUNDLE` map of `src/imports.js`. Entries for
 * them stand in for Electron and the file system; `webUtils` is read at each
 * drop and `stat` is one mock, so tests can change both. Whether a module can
 * be required at all is read when it is required: a test that takes one away
 * loads its own copy of `emulator-addons.ts`.
 */
vi.mock("../../../src/imports.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/imports.js")>();
  return {
    ...actual,
    BUNDLE: new Map([
      ...actual.BUNDLE,
      [
        "electron",
        (): unknown => {
          if (!dragAndDropEnvironment.electron) {
            throw new Error("Cannot find module 'electron'");
          }
          return {
            get webUtils() {
              return dragAndDropEnvironment.webUtils;
            },
          };
        },
      ],
      [
        "node:fs/promises",
        (): unknown => {
          if (!dragAndDropEnvironment.fileSystem) {
            throw new Error("Cannot find module 'node:fs/promises'");
          }
          return { stat: dragAndDropEnvironment.stat };
        },
      ],
    ]),
  };
});

/** Minimal mock Terminal with `input()` and `attachCustomKeyEventHandler()`. */
function createMockTerminal() {
  const inputSpy = vi.fn();
  let handler: ((event: KeyboardEvent) => boolean) | null = null;
  const csiHandlers: Record<
    string,
    Array<(params: (number | number[])[]) => boolean>
  > = {};

  const terminal = {
    input: inputSpy,
    attachCustomKeyEventHandler(fn: (event: KeyboardEvent) => boolean) {
      handler = fn;
    },
    element: document.createElement("div"),
    parser: {
      registerCsiHandler(
        id: { prefix?: string; final: string },
        callback: (params: (number | number[])[]) => boolean,
      ): IDisposable {
        const key = `${id.prefix ?? ""}${id.final}`;
        const bucket = (csiHandlers[key] ??= []);
        bucket.push(callback);
        return {
          dispose: vi.fn(() => {
            const index = bucket.indexOf(callback);
            if (index >= 0) {
              bucket.splice(index, 1);
            }
          }),
        };
      },
    },
  } as unknown as Terminal;

  return {
    terminal: terminal,
    inputSpy,
    getHandler: () => {
      if (!handler) {
        throw new Error("Handler not registered");
      }
      return handler;
    },
    triggerCsi: (prefix: string, final: string, params: number[]) =>
      (csiHandlers[`${prefix}${final}`] ?? []).map((callback) =>
        callback(params),
      ),
  };
}

/** Create a synthetic KeyboardEvent-like object. */
function fakeKeyEvent(
  overrides: Partial<KeyboardEvent> & { key: string },
): KeyboardEvent {
  return {
    type: "keydown",
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    getModifierState: vi.fn().mockReturnValue(false),
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides,
  } as unknown as KeyboardEvent;
}

/** The built-in Shift+Enter → ESC CR mapping (platform-agnostic default). */
const SHIFT_ENTER_MAPPING: Settings.Keymapping = {
  action: "sendEscapeSequence",
  actionArg: "\r",
  alt: false,
  ctrl: false,
  key: "Enter",
  meta: false,
  platform: null,
  shift: true,
};

function privateObject(value: object, key: string): object {
  const member: unknown = Reflect.get(value, key);
  if (member === null || typeof member !== "object")
    throw new Error(`Missing xterm member ${key}`);
  return member;
}

describe("RendererAddon resize paints", () => {
  // Browser frame ids are numeric. Fake timers give happy-dom the same contract.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  function fixture() {
    const terminal = new Terminal(),
      container = document.createElement("div"),
      canvas = document.createElement("canvas"),
      setSize = vi.fn((width: number, height: number) => {
        if (width === canvas.width && height === canvas.height) return;
        canvas.width = width;
        canvas.height = height;
        terminal.refresh(0, terminal.rows - 1);
      }),
      device = { _canvas: canvas, _setCanvasDevicePixelDimensions: setSize },
      event = vi.fn(() => ({ dispose: vi.fn() })),
      canvasAddon = {
        activate: vi.fn(),
        dispose: vi.fn(),
        clearTextureAtlas: vi.fn(),
        onAddTextureAtlasCanvas: event,
        onChangeTextureAtlas: event,
      },
      webgl = {
        ...canvasAddon,
        onContextLoss: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
        onRemoveTextureAtlasCanvas: event,
        _renderer: device,
      },
      webglSupplier = vi.fn(() => webgl),
      renderer = new RendererAddon(container, () => canvasAddon, webglSupplier);
    vi.spyOn(container, "clientWidth", "get").mockReturnValue(100);
    vi.spyOn(container, "clientHeight", "get").mockReturnValue(80);
    terminal.open(container);
    terminal.loadAddon(renderer);
    vi.advanceTimersByTime(16); // Finish the initial paint queued by open().
    return { terminal, renderer, device, setSize, webgl, webglSupplier };
  }

  it.each(["addon-webgl.js", "addon-webgl.mjs"])(
    "%s exposes the WebGL renderer, its context canvas and its device-size hook",
    async (bundle) => {
      const source = await readFile(
        new URL(import.meta.resolve(`@xterm/addon-webgl/lib/${bundle}`)),
        "utf8",
      );
      expect(source).toContain(".setRenderer(this._renderer)");
      expect(source).toContain('this._canvas.getContext("webgl2"');
      expect(source).toContain("this._setCanvasDevicePixelDimensions(");
    },
  );

  it("paints in the same task after each clear and restores xterm's method on disable", () => {
    const { terminal, renderer, device, setSize } = fixture(),
      paint = vi.fn(),
      changed = vi.fn();
    terminal.onRender(paint);
    renderer.use("webgl");
    const stop = renderer.watchResize(changed),
      resized = vi.fn(() => {
        terminal.refresh(0, terminal.rows - 1);
      });
    terminal.onResize(resized);
    try {
      expect(changed).toHaveBeenLastCalledWith("webgl");
      terminal.resize(94, 29);
      expect(paint).toHaveBeenCalledAfter(resized);
      paint.mockClear();
      const request = vi.spyOn(window, "requestAnimationFrame"),
        cancel = vi.spyOn(window, "cancelAnimationFrame");
      device._setCanvasDevicePixelDimensions(321, 201);
      expect(paint).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledExactlyOnceWith(
        request.mock.results[0]?.value,
      );
      expect(cancel).toHaveBeenCalledBefore(paint);
      device._setCanvasDevicePixelDimensions(321, 201);
      expect(paint).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(16);
      expect(paint).toHaveBeenCalledOnce();
      stop();
      expect(device._setCanvasDevicePixelDimensions).toBe(setSize);
      device._setCanvasDevicePixelDimensions(320, 201);
      expect(paint).toHaveBeenCalledOnce();
    } finally {
      terminal.dispose();
    }
  });

  it.each(RendererAddon.RENDERER_OPTIONS)(
    "paints a grid change in %s before resize returns",
    (mode) => {
      const { terminal, renderer } = fixture(),
        paint = vi.fn(),
        debouncer = privateObject(renderService(terminal), "_renderDebouncer"),
        pendingFrame = vi.fn((): unknown =>
          Reflect.get(debouncer, "_animationFrame"),
        ),
        cancel = vi.spyOn(window, "cancelAnimationFrame");
      renderer.use(mode);
      const stop = renderer.watchResize(vi.fn());
      terminal.onResize(pendingFrame);
      terminal.onRender(paint);
      try {
        terminal.resize(92, 26);
        expect(paint).toHaveBeenCalledOnce();
        const id: unknown = pendingFrame.mock.results[0]?.value;
        expect(id).toBeTypeOf("number");
        expect(cancel).toHaveBeenCalledExactlyOnceWith(id);
        expect(cancel).toHaveBeenCalledBefore(paint);
        vi.advanceTimersByTime(16);
        expect(paint).toHaveBeenCalledOnce();
      } finally {
        stop();
        terminal.dispose();
      }
    },
  );

  it("releases the old canvas hook when a lost WebGL context is replaced", () => {
    const { terminal, renderer, device, setSize, webgl, webglSupplier } =
        fixture(),
      changed = vi.fn(),
      secondSize = vi.fn(setSize),
      second = { ...device, _setCanvasDevicePixelDimensions: secondSize },
      stop = renderer.watchResize(changed);
    try {
      renderer.use("webgl");
      expect(device._setCanvasDevicePixelDimensions).not.toBe(setSize);
      webglSupplier.mockReturnValueOnce({ ...webgl, _renderer: second });
      const lost = webgl.onContextLoss.mock.calls[0]?.[0];
      if (!lost) throw new Error("Missing WebGL context-loss listener");
      lost();
      expect(changed.mock.calls).toEqual([["dom"], ["webgl"], ["webgl"]]);
      expect(device._setCanvasDevicePixelDimensions).toBe(setSize);
      expect(second._setCanvasDevicePixelDimensions).not.toBe(secondSize);
    } finally {
      stop();
      terminal.dispose();
    }
    expect(second._setCanvasDevicePixelDimensions).toBe(secondSize);
  });

  function frames(win: Window) {
    const queued = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.spyOn(win, "requestAnimationFrame").mockImplementation((callback) => {
      queued.set(++id, callback);
      return id;
    });
    const cancel = vi
      .spyOn(win, "cancelAnimationFrame")
      .mockImplementation((handle) => {
        queued.delete(handle);
      });
    return {
      cancel,
      run: () => {
        const callbacks = [...queued.values()];
        queued.clear();
        for (const callback of callbacks) callback(16);
      },
    };
  }

  it.each([true, false])(
    "keeps frame IDs in their scheduling window (watching before migration %s)",
    (watching) => {
      const { terminal, renderer } = fixture(),
        frame = document.body.appendChild(document.createElement("iframe")),
        win = frame.contentWindow,
        element = terminal.element;
      if (!win || !element) throw new Error("Missing terminal or pop-out");
      const old = frames(window),
        popout = frames(win),
        unrelated = vi.fn(),
        paint = vi.fn();
      terminal.onRender(paint);
      let stop = watching ? renderer.watchResize(vi.fn()) : noop;
      try {
        terminal.refresh(0, 0); // First ID in the old window.
        const id = win.requestAnimationFrame(unrelated); // Same ID in the pop-out.
        win.document.body.appendChild(element);
        terminal.open(win.document.body);
        if (!watching) stop = renderer.watchResize(vi.fn());
        terminal.resize(95, 25);
        expect(paint).toHaveBeenCalledTimes(watching ? 1 : 0);
        expect(old.cancel.mock.calls).toEqual(watching ? [[id]] : []);
        expect(popout.cancel).not.toHaveBeenCalledWith(id);
        old.run();
        popout.run();
        expect(paint).toHaveBeenCalledOnce();
        expect(unrelated).toHaveBeenCalledOnce();
      } finally {
        stop();
        terminal.dispose();
        frame.remove();
      }
    },
  );

  function renderService(terminal: Terminal): object {
    return privateObject(privateObject(terminal, "_core"), "_renderService");
  }

  function failNextRender(terminal: Terminal, failure: Error): void {
    const debouncer = privateObject(
      renderService(terminal),
      "_renderDebouncer",
    );
    const render = Object.getOwnPropertyDescriptor(
      debouncer,
      "_renderCallback",
    );
    if (!render) throw new Error("Missing xterm render callback");
    Object.defineProperty(debouncer, "_renderCallback", {
      value: () => {
        Object.defineProperty(debouncer, "_renderCallback", render);
        throw failure;
      },
    });
  }

  it("requests a public full-viewport refresh when xterm's queued paint throws", () => {
    const { terminal, renderer } = fixture(),
      stop = renderer.watchResize(vi.fn()),
      refresh = vi.spyOn(terminal, "refresh"),
      paint = vi.fn(),
      failure = new Error("paint interrupted");
    failNextRender(terminal, failure);
    terminal.onRender(paint);
    try {
      terminal.resize(92, 26);
      expect(refresh).toHaveBeenCalledExactlyOnceWith(0, 25);
      vi.advanceTimersByTime(16);
      expect(paint).toHaveBeenCalledOnce();
    } finally {
      stop();
      terminal.dispose();
    }
  });

  it("leaves no queued resize paint after a render failure and terminal disposal", () => {
    const { terminal, renderer } = fixture(),
      debouncer = privateObject(renderService(terminal), "_renderDebouncer"),
      afterDispose = vi.fn(),
      stop = renderer.watchResize(vi.fn()),
      failure = new Error("render failed"),
      debug = vi.spyOn(console, "debug").mockImplementation(vi.fn());
    failNextRender(terminal, failure);
    terminal.resize(92, 26);
    stop();
    terminal.dispose();
    expect(debug).toHaveBeenCalledWith(failure);
    Object.defineProperty(debouncer, "_innerRefresh", { value: afterDispose });
    vi.advanceTimersByTime(100);
    expect(afterDispose).not.toHaveBeenCalled();
  });

  it("skips a canvas paint when xterm did not queue a frame", () => {
    const { terminal, renderer, device } = fixture(),
      paint = vi.fn(),
      refresh = vi.spyOn(terminal, "refresh").mockImplementation(noop);
    renderer.use("webgl");
    const stop = renderer.watchResize(vi.fn());
    terminal.onRender(paint);
    try {
      device._setCanvasDevicePixelDimensions(321, 201);
      expect(refresh).toHaveBeenCalledOnce();
      expect(paint).not.toHaveBeenCalled();
    } finally {
      stop();
      terminal.dispose();
    }
  });

  it("leaves a queued paint on xterm's schedule when the pane is paused", () => {
    const { terminal, renderer } = fixture(),
      service = renderService(terminal),
      stop = renderer.watchResize(vi.fn()),
      paint = vi.fn();
    terminal.onRender(paint);
    try {
      expect(service).toHaveProperty("_isPaused", false);
      terminal.refresh(0, 0);
      Reflect.set(service, "_isPaused", true);
      terminal.resize(91, 24);
      expect(paint).not.toHaveBeenCalled();
      Reflect.set(service, "_isPaused", false);
      vi.advanceTimersByTime(16);
      expect(paint).toHaveBeenCalledOnce();
    } finally {
      stop();
      terminal.dispose();
    }
  });

  it("keeps resized rows buffered until synchronized output ends", async () => {
    const { terminal, renderer } = fixture(),
      stop = renderer.watchResize(vi.fn()),
      paint = vi.fn();
    terminal.onRender(paint);
    try {
      terminal.refresh(0, 0);
      const begin = writePromise(terminal, "\u001b[?2026h");
      await vi.advanceTimersByTimeAsync(1);
      await begin;
      terminal.resize(93, 25);
      expect(paint).not.toHaveBeenCalled();
      const end = writePromise(terminal, "\u001b[?2026l");
      await vi.advanceTimersByTimeAsync(32);
      await end;
      expect(paint).toHaveBeenCalledOnce();
    } finally {
      stop();
      terminal.dispose();
    }
  });

  it("tracks the renderer that loaded, including fallback and replacement", () => {
    const { terminal, renderer, device, setSize, webglSupplier } = fixture(),
      changed = vi.fn(),
      stop = renderer.watchResize(changed);
    try {
      webglSupplier.mockImplementationOnce(() => {
        throw new Error("WebGL unavailable");
      });
      renderer.use("webgl");
      renderer.use("webgl");
      expect(device._setCanvasDevicePixelDimensions).not.toBe(setSize);
      renderer.use("dom");
      expect(changed.mock.calls).toEqual([
        ["dom"],
        ["canvas"],
        ["webgl"],
        ["dom"],
      ]);
      expect(device._setCanvasDevicePixelDimensions).toBe(setSize);
    } finally {
      stop();
      terminal.dispose();
    }
  });

  it("keeps xterm's queued paint when the WebGL canvas hook is unavailable", () => {
    const { terminal, renderer, device, setSize } = fixture(),
      changed = vi.fn();
    Object.freeze(device);
    renderer.use("webgl");
    const stop = renderer.watchResize(changed);
    try {
      expect(changed).toHaveBeenLastCalledWith(undefined);
      expect(device._setCanvasDevicePixelDimensions).toBe(setSize);
      renderer.use("dom");
      expect(changed).toHaveBeenLastCalledWith("dom");
    } finally {
      stop();
      terminal.dispose();
    }
  });

  it("leaves a terminal without a render service on the ordinary path", () => {
    const terminal = new Terminal(),
      renderer = new RendererAddon(
        document.createElement("div"),
        vi.fn(),
        vi.fn(),
      ),
      changed = vi.fn();
    renderer.activate(terminal);
    renderer.watchResize(changed)();
    expect(changed).not.toHaveBeenCalled();
    terminal.dispose();
  });

  it("removes all resize hooks when the first renderer notification throws", () => {
    const { terminal, renderer, device, setSize } = fixture(),
      debouncer = privateObject(renderService(terminal), "_renderDebouncer"),
      failure = new Error("listener failed"),
      changed = vi.fn().mockImplementationOnce(() => {
        throw failure;
      });
    renderer.use("webgl");
    try {
      expect(() => renderer.watchResize(changed)).toThrow(failure);
      expect(Object.hasOwn(terminal, "resize")).toBe(false);
      expect(Object.hasOwn(debouncer, "refresh")).toBe(false);
      expect(Object.hasOwn(debouncer, "addRefreshCallback")).toBe(false);
      expect(device._setCanvasDevicePixelDimensions).toBe(setSize);
      renderer.use("dom");
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      terminal.dispose();
    }
  });

  it("removes both render-debouncer hooks when resize watching stops", () => {
    const { terminal, renderer } = fixture(),
      debouncer = privateObject(renderService(terminal), "_renderDebouncer"),
      stop = renderer.watchResize(vi.fn());
    try {
      expect(Object.hasOwn(debouncer, "refresh")).toBe(true);
      expect(Object.hasOwn(debouncer, "addRefreshCallback")).toBe(true);
      stop();
      expect(Object.hasOwn(debouncer, "refresh")).toBe(false);
      expect(Object.hasOwn(debouncer, "addRefreshCallback")).toBe(false);
    } finally {
      terminal.dispose();
    }
  });

  it("removes both queue hooks when the terminal resize method is read-only", () => {
    const { terminal, renderer } = fixture(),
      debouncer = privateObject(renderService(terminal), "_renderDebouncer"),
      changed = vi.fn(),
      paint = vi.fn();
    Object.defineProperty(terminal, "resize", {
      value: terminal.resize.bind(terminal),
      writable: false,
    });
    terminal.onRender(paint);
    try {
      const stop = renderer.watchResize(changed);
      expect(Object.hasOwn(debouncer, "refresh")).toBe(false);
      expect(Object.hasOwn(debouncer, "addRefreshCallback")).toBe(false);
      expect(changed).not.toHaveBeenCalled();
      terminal.resize(92, 26);
      expect(terminal.cols).toBe(92);
      expect(paint).not.toHaveBeenCalled();
      vi.advanceTimersByTime(16);
      expect(paint).toHaveBeenCalledOnce();
      stop();
    } finally {
      terminal.dispose();
    }
  });
});

describe("CustomKeyEventHandlerAddon", () => {
  let inputSpy: ReturnType<typeof vi.fn>;
  let handler: (event: KeyboardEvent) => boolean;
  let triggerCsi: (
    prefix: string,
    final: string,
    params: number[],
  ) => boolean[];

  /** Helper: activate addon with passthrough enabled and return handler. */
  function setupWin32InputMode(
    getMappings: () => readonly Settings.Keymapping[] = () => [],
  ) {
    return setup(false, getMappings, "win32", () => true);
  }

  function setup(
    isEnabled = true,
    getMappings: () => readonly Settings.Keymapping[] = () => [],
    currentPlatform = "darwin",
    supportsWin32InputMode: () => boolean = () => false,
  ) {
    const mock = createMockTerminal();
    inputSpy = mock.inputSpy;
    const addon = new CustomKeyEventHandlerAddon(
      currentPlatform,
      getMappings,
      () => isEnabled,
      supportsWin32InputMode,
    );
    addon.activate(mock.terminal);
    handler = mock.getHandler();
    triggerCsi = mock.triggerCsi;
    return addon;
  }

  beforeEach(() => {
    setup();
  });

  // === Option+printable passthrough ===

  it("injects composed character on Option+printable", () => {
    const result = handler(fakeKeyEvent({ key: "@", altKey: true }));
    expect(result).toBe(false);
    expect(inputSpy).toHaveBeenCalledWith("@");
  });

  it("suppresses keyup to prevent duplicate character emission", () => {
    const result = handler(
      fakeKeyEvent({ key: "@", altKey: true, type: "keyup" }),
    );
    expect(result).toBe(false);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  // === Option+non-character keys pass through when no mapping matches ===
  // These were previously suppressed (a bug: non-char Option+keys like arrows
  // and function keys are not affected by xterm bug #2831 and should reach
  // xterm normally when no keymapping covers them).

  it("passes through Option+Left to xterm when no mapping matches", () => {
    const result = handler(fakeKeyEvent({ key: "ArrowLeft", altKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("passes through Option+Right to xterm when no mapping matches", () => {
    const result = handler(fakeKeyEvent({ key: "ArrowRight", altKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  // === Windows ConPTY input mode backport ===

  it("encodes Backspace after DECSET 9001 on supported ConPTY terminals", () => {
    setupWin32InputMode();

    expect(triggerCsi("?", "h", [9001])).toEqual([false]);
    expect(handler(fakeKeyEvent({ code: "Backspace", key: "Backspace" }))).toBe(
      false,
    );
    expect(inputSpy).toHaveBeenCalledWith("\x1b[8;14;8;1;0;1_", true);
  });

  it("encodes keyup while Win32 input mode is active", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    handler(fakeKeyEvent({ code: "KeyA", key: "a", keyCode: 65 }));

    expect(
      handler(
        fakeKeyEvent({
          code: "KeyA",
          key: "a",
          type: "keyup",
        }),
      ),
    ).toBe(false);
    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[65;30;97;1;0;1_", true],
      ["\x1b[65;30;97;0;0;1_", true],
    ]);
  });

  it("sends no keyup for a key whose keydown was not sent", () => {
    // Alt+K bound to an Obsidian command: Obsidian takes K's keydown, but its
    // keyup and Alt's still reach the terminal.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    const alt = { altKey: true, code: "AltLeft", key: "Alt", keyCode: 18 };
    dispatch(alt);

    expect(
      dispatch({
        altKey: true,
        code: "KeyK",
        key: "k",
        keyCode: 75,
        type: "keyup",
      }),
    ).toEqual({ cancelled: true, result: false });
    dispatch({ ...alt, altKey: false, type: "keyup" });
    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[18;56;0;1;2;1_", false],
      ["\x1b[18;56;0;0;0;1_", false],
    ]);
  });

  it("sends no keyup for an Alt that went down elsewhere", () => {
    // Alt+Tab back into a focused terminal: only Alt's keyup arrives.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);

    expect(
      dispatch({ code: "AltLeft", key: "Alt", keyCode: 18, type: "keyup" }),
    ).toEqual({ cancelled: true, result: false });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("sends one keyup after a repeated keydown, and no second one", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    const a = { code: "KeyA", key: "a", keyCode: 65 };
    dispatch(a);
    dispatch({ ...a, repeat: true });
    dispatch({ ...a, type: "keyup" });
    dispatch({ ...a, type: "keyup" });

    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[65;30;97;1;0;1_", true],
      ["\x1b[65;30;97;1;0;1_", true],
      ["\x1b[65;30;97;0;0;1_", true],
    ]);
  });

  it("sends no keyup for a key that went down before the mode began", () => {
    setupWin32InputMode();
    const a = { code: "KeyA", key: "a", keyCode: 65 };
    expect(dispatch(a)).toEqual({ cancelled: false, result: true });
    triggerCsi("?", "h", [9001]);

    expect(dispatch({ ...a, type: "keyup" })).toEqual({
      cancelled: true,
      result: false,
    });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("sends the keyup of a key held through DECRST and DECSET 9001", () => {
    // OpenConsole passes a client's `DECRST 9001` through and sets the mode
    // again right after it, often while Enter, q or Ctrl+C is still held.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    const a = { code: "KeyA", key: "a", keyCode: 65 };
    dispatch(a);
    triggerCsi("?", "l", [9001]);
    triggerCsi("?", "h", [9001]);
    inputSpy.mockClear();

    expect(dispatch({ ...a, type: "keyup" })).toEqual({
      cancelled: true,
      result: false,
    });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[65;30;97;0;0;1_",
      true,
    );
  });

  it("forgets a key released while the mode was off", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    const a = { code: "KeyA", key: "a", keyCode: 65 };
    dispatch(a);
    inputSpy.mockClear();
    triggerCsi("?", "l", [9001]);
    expect(dispatch({ ...a, type: "keyup" })).toEqual({
      cancelled: false,
      result: true,
    });
    triggerCsi("?", "h", [9001]);

    // A second keyup of the key finds no entry left behind.
    expect(dispatch({ ...a, type: "keyup" })).toEqual({
      cancelled: true,
      result: false,
    });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("forgets the sent keydowns when the addon is disposed", () => {
    const addon = setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    const a = { code: "KeyA", key: "a", keyCode: 65 };
    dispatch(a);
    addon.dispose();
    // Reactivate the same addon to verify disposal cleared its state.
    const mock = createMockTerminal();
    addon.activate(mock.terminal);
    handler = mock.getHandler();
    inputSpy = mock.inputSpy;
    triggerCsi = mock.triggerCsi;
    triggerCsi("?", "h", [9001]);

    expect(dispatch({ ...a, type: "keyup" })).toEqual({
      cancelled: true,
      result: false,
    });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("keeps the sent keydowns across a repeated DECSET 9001", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    const a = { code: "KeyA", key: "a", keyCode: 65 };
    dispatch(a);
    triggerCsi("?", "h", [9001]);
    inputSpy.mockClear();

    dispatch({ ...a, type: "keyup" });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[65;30;97;0;0;1_",
      true,
    );
  });

  it("ties a key-up to its key-down by `code`, not by virtual key", () => {
    // NumLock changed while the key was held: the virtual key changed, the
    // physical key did not.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch({ code: "Numpad1", key: "1", keyCode: 97 });
    dispatch({ code: "Numpad1", key: "End", keyCode: 35, type: "keyup" });

    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[97;79;49;1;0;1_", true],
      ["\x1b[35;79;0;0;0;1_", true],
    ]);
  });

  it("keeps keys without a `code` apart by their virtual key", () => {
    // Synthetic input (`VK_PACKET`, on-screen keyboards) has no `code`.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    const a = { code: "", key: "a", keyCode: 65 },
      b = { code: "", key: "b", keyCode: 66 };
    dispatch(a);
    dispatch(b);
    dispatch({ ...a, type: "keyup" });
    dispatch({ ...b, type: "keyup" });
    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[65;0;97;1;0;1_", true],
      ["\x1b[66;0;98;1;0;1_", true],
      ["\x1b[65;0;97;0;0;1_", true],
      ["\x1b[66;0;98;0;0;1_", true],
    ]);
    inputSpy.mockClear();

    dispatch({ code: "", key: "c", keyCode: 67, type: "keyup" });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("sends both key-ups of AltGr", () => {
    // Windows delivers AltGr as a Control keydown, then an AltGraph keydown,
    // and releases Control first, while AltGr is still down.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    const control = {
        code: "ControlLeft",
        ctrlKey: true,
        key: "Control",
        keyCode: 17,
      },
      altGraph = {
        altKey: true,
        code: "AltRight",
        ctrlKey: true,
        getModifierState: vi.fn((modifier: string) => modifier === "AltGraph"),
        key: "AltGraph",
        keyCode: 18,
      };
    dispatch(control);
    dispatch(altGraph);
    dispatch({
      ...control,
      altKey: true,
      getModifierState: altGraph.getModifierState,
      type: "keyup",
    });
    dispatch({
      ...altGraph,
      altKey: false,
      ctrlKey: false,
      getModifierState: vi.fn().mockReturnValue(false),
      type: "keyup",
    });

    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[17;29;0;1;8;1_", false],
      ["\x1b[18;56;0;1;265;1_", false],
      ["\x1b[17;29;0;0;9;1_", false],
      ["\x1b[18;56;0;0;256;1_", false],
    ]);
  });

  it.each([
    { code: "ShiftLeft", key: "Shift", keyCode: 16 },
    { code: "ControlLeft", key: "Control", keyCode: 17 },
    { code: "AltLeft", key: "Alt", keyCode: 18 },
    { code: "AltRight", key: "AltGraph", keyCode: 18 },
    { code: "MetaLeft", key: "Meta", keyCode: 91 },
  ])(
    "marks $key-only Win32 records as non-user input",
    ({ code, key, keyCode }) => {
      setupWin32InputMode();
      triggerCsi("?", "h", [9001]);

      expect(handler(fakeKeyEvent({ code, key, keyCode }))).toBe(false);
      expect(inputSpy).toHaveBeenCalledWith(expect.any(String), false);
    },
  );

  it("suppresses keypress without emitting a duplicate Win32 record", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);

    expect(
      handler(fakeKeyEvent({ code: "KeyA", key: "a", type: "keypress" })),
    ).toBe(false);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("stops encoding after DECRST 9001", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);

    expect(triggerCsi("?", "l", [9001])).toEqual([false]);
    expect(handler(fakeKeyEvent({ code: "Backspace", key: "Backspace" }))).toBe(
      true,
    );
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("does not activate for unrelated CSI private modes", () => {
    setupWin32InputMode();

    expect(triggerCsi("?", "h", [1049])).toEqual([false]);
    expect(handler(fakeKeyEvent({ code: "Backspace", key: "Backspace" }))).toBe(
      true,
    );
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("does not register mode handlers off Windows", () => {
    setup(
      false,
      () => [],
      "darwin",
      () => true,
    );

    expect(triggerCsi("?", "h", [9001])).toEqual([]);
    expect(triggerCsi("?", "l", [9001])).toEqual([]);
  });

  // A ConHost fallback is known only after the terminal opened, so the
  // backend is asked when the mode is requested.

  it("ignores DECSET 9001 once the backend is not ConPTY", () => {
    let conpty = true;
    setup(
      false,
      () => [],
      "win32",
      () => conpty,
    );
    conpty = false;

    expect(triggerCsi("?", "h", [9001])).toEqual([false]);
    expect(handler(fakeKeyEvent({ code: "Backspace", key: "Backspace" }))).toBe(
      true,
    );
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("honours DECSET 9001 once the backend is ConPTY", () => {
    let conpty = false;
    setup(
      false,
      () => [],
      "win32",
      () => conpty,
    );
    conpty = true;

    expect(triggerCsi("?", "h", [9001])).toEqual([false]);
    expect(handler(fakeKeyEvent({ code: "Backspace", key: "Backspace" }))).toBe(
      false,
    );
    expect(inputSpy).toHaveBeenCalledWith("\x1b[8;14;8;1;0;1_", true);
  });

  it("keeps user keymappings ahead of active Win32 input mode", () => {
    setup(
      false,
      () => [
        {
          action: "sendText",
          actionArg: "mapped",
          alt: false,
          ctrl: false,
          key: "Backspace",
          meta: false,
          platform: null,
          shift: false,
        },
      ],
      "win32",
      () => true,
    );
    triggerCsi("?", "h", [9001]);

    expect(handler(fakeKeyEvent({ code: "Backspace", key: "Backspace" }))).toBe(
      false,
    );
    expect(inputSpy).toHaveBeenCalledOnce();
    expect(inputSpy).toHaveBeenCalledWith("mapped");
  });

  it("routes a matched passthrough mapping into active Win32 encoding", () => {
    setup(
      false,
      () => [
        {
          action: "passthrough",
          actionArg: null,
          alt: false,
          ctrl: false,
          key: "Backspace",
          meta: false,
          platform: null,
          shift: false,
        },
      ],
      "win32",
      () => true,
    );
    triggerCsi("?", "h", [9001]);

    expect(handler(fakeKeyEvent({ code: "Backspace", key: "Backspace" }))).toBe(
      false,
    );
    expect(inputSpy).toHaveBeenCalledWith("\x1b[8;14;8;1;0;1_", true);
  });

  it("sends the keyup of a key that a passthrough mapping let through", () => {
    setupWin32InputMode(() => [
      {
        action: "passthrough",
        actionArg: null,
        alt: false,
        ctrl: false,
        key: "Backspace",
        meta: false,
        platform: null,
        shift: false,
      },
    ]);
    triggerCsi("?", "h", [9001]);
    const backspace = { code: "Backspace", key: "Backspace", keyCode: 8 };
    dispatch(backspace);
    dispatch({ ...backspace, type: "keyup" });

    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[8;14;8;1;0;1_", true],
      ["\x1b[8;14;8;0;0;1_", true],
    ]);
  });

  // === Dead keys in Win32 input mode ===
  // Chromium on Windows composes dead keys itself: the composed character
  // arrives on the keypress of the key that follows the dead key.

  const DEAD_QUOTE = { code: "Quote", key: "Dead", keyCode: 222 };

  /** Runs the handler on one event and reports whether it was cancelled. */
  function dispatch(overrides: Partial<KeyboardEvent> & { key: string }): {
    cancelled: boolean;
    result: boolean;
  } {
    const preventDefault = vi.fn();
    const result = handler(fakeKeyEvent({ ...overrides, preventDefault }));
    return { cancelled: preventDefault.mock.calls.length > 0, result };
  }

  it("leaves a dead key's keydown to the browser", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);

    expect(dispatch(DEAD_QUOTE)).toEqual({ cancelled: false, result: false });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("sends no keyup for a dead key, whose keydown was left to the browser", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);

    expect(dispatch({ ...DEAD_QUOTE, type: "keyup" })).toEqual({
      cancelled: true,
      result: false,
    });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("defers the key combined with a dead key to its keypress", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);

    expect(dispatch({ code: "KeyE", key: "e", keyCode: 69 })).toEqual({
      cancelled: false,
      result: false,
    });
    expect(inputSpy).not.toHaveBeenCalled();

    // A keypress's `keyCode` is its character, never the virtual key.
    expect(
      dispatch({ code: "KeyE", key: "é", keyCode: 233, type: "keypress" }),
    ).toEqual({ cancelled: true, result: false });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[69;18;233;1;0;1_",
      true,
    );
  });

  it("sends the keyup of the key combined with a dead key", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);
    dispatch({ ...DEAD_QUOTE, type: "keyup" });
    dispatch({ code: "KeyE", key: "e", keyCode: 69 });
    dispatch({ code: "KeyE", key: "é", keyCode: 233, type: "keypress" });
    dispatch({ code: "KeyE", key: "e", keyCode: 69, type: "keyup" });

    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[69;18;233;1;0;1_", true],
      ["\x1b[69;18;101;0;0;1_", true],
    ]);
  });

  it("registers the deferred keydown, not the keypress, for the keyup", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);
    dispatch({ code: "KeyE", key: "e", keyCode: 69 });
    // The keyup belongs to the deferred keydown, whatever the keypress says.
    dispatch({ code: "", key: "é", keyCode: 233, type: "keypress" });
    dispatch({ code: "KeyE", key: "e", keyCode: 69, type: "keyup" });

    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[69;0;233;1;0;1_", true],
      ["\x1b[69;18;101;0;0;1_", true],
    ]);
  });

  it("sends the keyup of a doubled dead key", () => {
    // The second keydown's keypress was its key-down record.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);
    dispatch({ ...DEAD_QUOTE, type: "keyup" });
    dispatch(DEAD_QUOTE);
    dispatch({ code: "Quote", key: "'", keyCode: 39, type: "keypress" });
    inputSpy.mockClear();

    dispatch({ ...DEAD_QUOTE, type: "keyup" });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[222;40;0;0;0;1_",
      true,
    );
  });

  it("sends no keyup for a combined key whose composed character never arrived", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);
    dispatch({ code: "KeyE", key: "e", keyCode: 69 });

    expect(
      dispatch({ code: "KeyE", key: "e", keyCode: 69, type: "keyup" }),
    ).toEqual({ cancelled: true, result: false });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("keeps the layout's virtual key across composition", () => {
    // QWERTZ: the `z` key sits at the `KeyY` position and reports `VK_Z`;
    // the composed keypress reports its character instead.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);
    dispatch({ code: "KeyY", key: "z", keyCode: 90 });

    dispatch({ code: "KeyY", key: "ź", keyCode: 378, type: "keypress" });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[90;21;378;1;0;1_",
      true,
    );
  });

  it("encodes a doubled dead key with the dead key's own virtual key", () => {
    // `'` `'` yields `'` on US-International: the keypress follows the second
    // dead keydown with no character keydown in between.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);
    dispatch({ ...DEAD_QUOTE, type: "keyup" });
    inputSpy.mockClear();
    dispatch(DEAD_QUOTE);

    dispatch({ code: "Quote", key: "'", keyCode: 39, type: "keypress" });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[222;40;39;1;0;1_",
      true,
    );
  });

  it("encodes every character the browser composes from one keydown", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);
    dispatch({ code: "KeyQ", key: "q", keyCode: 81 });

    dispatch({ code: "KeyQ", key: "'", keyCode: 39, type: "keypress" });
    dispatch({ code: "KeyQ", key: "q", keyCode: 113, type: "keypress" });
    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[81;16;39;1;0;1_", true],
      ["\x1b[81;16;113;1;0;1_", true],
    ]);
  });

  it("delivers a dead key released by Space, then encodes the next key", () => {
    // xterm.js #3573: the arrow after `'` + Space must not be swallowed.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);
    dispatch({ code: "Space", key: " ", keyCode: 32 });
    dispatch({ code: "Space", key: "'", keyCode: 39, type: "keypress" });

    expect(
      dispatch({ code: "ArrowLeft", key: "ArrowLeft", keyCode: 37 }),
    ).toEqual({ cancelled: true, result: false });
    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[32;57;39;1;0;1_", true],
      ["\x1b[37;75;0;1;256;1_", true],
    ]);
  });

  it("keeps the dead key pending across a modifier keydown", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);

    expect(
      dispatch({
        code: "ShiftLeft",
        key: "Shift",
        keyCode: 16,
        shiftKey: true,
      }),
    ).toEqual({ cancelled: true, result: false });
    expect(
      dispatch({ code: "KeyE", key: "E", keyCode: 69, shiftKey: true }),
    ).toEqual({ cancelled: false, result: false });
    dispatch({
      code: "KeyE",
      key: "É",
      keyCode: 201,
      shiftKey: true,
      type: "keypress",
    });
    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[16;42;0;1;16;1_", false],
      ["\x1b[69;18;201;1;16;1_", true],
    ]);
  });

  it("does not defer a chord after a dead key", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);

    expect(
      dispatch({ code: "KeyC", ctrlKey: true, key: "c", keyCode: 67 }),
    ).toEqual({ cancelled: true, result: false });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[67;46;3;1;8;1_",
      true,
    );
  });

  it("cancels keydowns again once the composed character arrived", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);
    dispatch({ code: "KeyE", key: "e", keyCode: 69 });
    dispatch({ code: "KeyE", key: "é", keyCode: 233, type: "keypress" });
    inputSpy.mockClear();

    expect(dispatch({ code: "KeyA", key: "a", keyCode: 65 })).toEqual({
      cancelled: true,
      result: false,
    });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[65;30;97;1;0;1_",
      true,
    );
    expect(
      dispatch({ code: "KeyA", key: "a", keyCode: 97, type: "keypress" }),
    ).toEqual({ cancelled: true, result: false });
    expect(inputSpy).toHaveBeenCalledTimes(1);
  });

  it("forgets a pending dead key when the mode ends", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(DEAD_QUOTE);
    triggerCsi("?", "l", [9001]);
    triggerCsi("?", "h", [9001]);

    expect(dispatch({ code: "KeyE", key: "e", keyCode: 69 })).toEqual({
      cancelled: true,
      result: false,
    });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[69;18;101;1;0;1_",
      true,
    );
  });

  it("passes IME composition through while Win32 input mode is active", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);

    expect(
      handler(fakeKeyEvent({ code: "KeyA", isComposing: true, key: "a" })),
    ).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("leaves the keydown that starts an IME composition to the IME", () => {
    // Chromium fires it with `isComposing` false, `keyCode` 229, and the key
    // `Process`; a record for it would precede the composed text.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);

    expect(dispatch({ code: "KeyA", key: "Process", keyCode: 229 })).toEqual({
      cancelled: false,
      result: true,
    });
    expect(
      dispatch({ code: "KeyA", key: "Process", keyCode: 229, type: "keyup" }),
    ).toEqual({ cancelled: false, result: true });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("encodes the composed `å`, whose keypress has keyCode 229", () => {
    const deadRing = { code: "BracketLeft", key: "Dead", keyCode: 221 };
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch(deadRing);
    dispatch({ code: "KeyA", key: "a", keyCode: 65 });

    expect(
      dispatch({ code: "KeyA", key: "å", keyCode: 229, type: "keypress" }),
    ).toEqual({ cancelled: true, result: false });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[65;30;229;1;0;1_",
      true,
    );
  });

  describe("Alt+Numpad composition", () => {
    const alt = { altKey: true, code: "AltLeft", key: "Alt", keyCode: 18 },
      digit = { altKey: true, code: "Numpad0", key: "0", keyCode: 96 },
      character = { code: "AltLeft", key: "é", keyCode: 233, type: "keypress" };

    it.each(
      [
        { numLock: false, releaseFirst: false },
        { numLock: false, releaseFirst: true },
        { numLock: true, releaseFirst: false },
        { numLock: true, releaseFirst: true },
      ].flatMap((scenario) =>
        ["Alt", "é"].map((releaseKey) => ({ ...scenario, releaseKey })),
      ),
    )(
      "delivers Alt+0233 once (NumLock=$numLock, release first=$releaseFirst, release key=$releaseKey)",
      ({ numLock, releaseFirst, releaseKey }) => {
        setupWin32InputMode();
        triggerCsi("?", "h", [9001]);
        const getModifierState = vi.fn(
          (modifier: string) => modifier === "NumLock" && numLock,
        );
        expect(dispatch({ ...alt, getModifierState })).toEqual({
          cancelled: false,
          result: false,
        });
        for (const key of "0233") {
          for (const type of ["keydown", "keyup"]) {
            expect(
              dispatch({
                altKey: true,
                code: `Numpad${key}`,
                getModifierState,
                key,
                keyCode: 96 + Number(key),
                type,
              }),
            ).toEqual({ cancelled: false, result: false });
          }
        }
        const release = {
          ...alt,
          altKey: false,
          getModifierState,
          key: releaseKey,
          type: "keyup",
        };
        if (releaseFirst) {
          expect(dispatch(release)).toEqual({
            cancelled: false,
            result: false,
          });
        }
        expect(dispatch({ ...character, getModifierState })).toEqual({
          cancelled: true,
          result: false,
        });
        if (!releaseFirst) {
          dispatch(release);
        }
        // A duplicate character event must not insert a second character.
        expect(dispatch({ ...character, getModifierState })).toEqual({
          cancelled: true,
          result: false,
        });
        const locks = numLock ? 32 : 0,
          altDown = [`\x1b[18;56;0;1;${String(locks | 2)};1_`, false],
          altUp = [`\x1b[18;56;0;0;${String(locks)};1_`, false],
          composed = [
            `\x1b[0;0;233;1;${String(locks)};1_\x1b[0;0;233;0;${String(locks)};1_`,
            true,
          ];
        expect(inputSpy.mock.calls).toEqual(
          releaseFirst
            ? [altDown, altUp, composed]
            : [altDown, composed, altUp],
        );
      },
    );

    it("uses the OS character and only its lock state, even before the last digit's keyup", () => {
      setupWin32InputMode();
      triggerCsi("?", "h", [9001]);
      dispatch(alt);
      dispatch(digit);
      dispatch({ ...alt, altKey: false, type: "keyup" });
      inputSpy.mockClear();

      dispatch({
        ...character,
        key: "€",
        keyCode: 8364,
        altKey: true,
        ctrlKey: true,
        shiftKey: true,
        metaKey: true,
        getModifierState: vi.fn().mockReturnValue(true),
      });
      dispatch({ ...digit, altKey: false, type: "keyup" });
      dispatch(character);
      expect(inputSpy.mock.calls).toEqual([
        ["\x1b[0;0;8364;1;224;1_\x1b[0;0;8364;0;224;1_", true],
      ]);
    });

    it.each(
      [
        "unrelated keydown",
        "mapped keydown",
        "IME composition",
        "IME start",
        "DECRST",
        "disposal",
      ].flatMap((interruption) =>
        [false, true].map((releaseFirst) => ({ interruption, releaseFirst })),
      ),
    )(
      "forgets a composition after $interruption (released=$releaseFirst)",
      ({ interruption, releaseFirst }) => {
        const addon = setupWin32InputMode(() => [SHIFT_ENTER_MAPPING]);
        triggerCsi("?", "h", [9001]);
        dispatch(alt);
        dispatch(digit);
        if (releaseFirst) {
          dispatch({ ...alt, altKey: false, type: "keyup" });
        }

        switch (interruption) {
          case "unrelated keydown":
            dispatch({ code: "ArrowLeft", key: "ArrowLeft", keyCode: 37 });
            break;
          case "mapped keydown":
            dispatch({
              code: "Enter",
              key: "Enter",
              keyCode: 13,
              shiftKey: true,
            });
            expect(inputSpy).toHaveBeenLastCalledWith("\x1b\r");
            break;
          case "IME composition":
            expect(dispatch({ key: "Process", isComposing: true })).toEqual({
              cancelled: false,
              result: true,
            });
            break;
          case "IME start":
            expect(dispatch({ key: "Process", keyCode: 229 })).toEqual({
              cancelled: false,
              result: true,
            });
            break;
          case "DECRST":
            triggerCsi("?", "l", [9001]);
            triggerCsi("?", "h", [9001]);
            break;
          case "disposal": {
            addon.dispose();
            expect(dispatch(character)).toEqual({
              cancelled: false,
              result: true,
            });
            // Reactivate the same addon to verify disposal cleared its state.
            const mock = createMockTerminal();
            addon.activate(mock.terminal);
            handler = mock.getHandler();
            inputSpy = mock.inputSpy;
            triggerCsi = mock.triggerCsi;
            triggerCsi("?", "h", [9001]);
            break;
          }
        }
        inputSpy.mockClear();
        const reset = interruption === "DECRST" || interruption === "disposal";
        expect(dispatch({ ...digit, altKey: false, type: "keyup" })).toEqual({
          cancelled: reset,
          result: false,
        });
        // An interrupted digit has no down record, so it gets no up record.
        // A mode reset must still forget the held-key suppression state: the
        // keyup then reaches the encoder, which cancels it and sends nothing.
        expect(inputSpy.mock.calls).toEqual([]);
        inputSpy.mockClear();
        dispatch(character);
        expect(inputSpy).not.toHaveBeenCalled();
        dispatch({ code: "KeyA", key: "a", keyCode: 65 });
        expect(inputSpy.mock.calls).toEqual([["\x1b[65;30;97;1;0;1_", true]]);
      },
    );

    it.each([
      { ctrlKey: true },
      { shiftKey: true },
      { metaKey: true },
      {
        getModifierState: vi.fn((modifier: string) => modifier === "AltGraph"),
      },
    ])(
      "does not compose a numpad chord with extra modifiers: %j",
      (modifiers) => {
        setupWin32InputMode();
        triggerCsi("?", "h", [9001]);
        dispatch(alt);
        inputSpy.mockClear();
        expect(dispatch({ ...digit, ...modifiers })).toEqual({
          cancelled: true,
          result: false,
        });
        expect(inputSpy).toHaveBeenCalledOnce();
        inputSpy.mockClear();
        dispatch(character);
        expect(inputSpy).not.toHaveBeenCalled();
      },
    );

    it("keeps ordinary Alt shortcuts and subsequent numpad chords encoded", () => {
      setupWin32InputMode();
      triggerCsi("?", "h", [9001]);
      dispatch(alt);
      const shortcut = { altKey: true, code: "KeyF", key: "f", keyCode: 70 };
      expect(dispatch(shortcut)).toEqual({ cancelled: true, result: false });
      dispatch({ ...shortcut, type: "keyup" });
      dispatch(digit);
      dispatch({ ...digit, type: "keyup" });
      dispatch({ ...alt, altKey: false, type: "keyup" });
      dispatch(character);
      expect(inputSpy.mock.calls).toEqual([
        ["\x1b[18;56;0;1;2;1_", false],
        ["\x1b[70;33;102;1;2;1_", true],
        ["\x1b[70;33;102;0;2;1_", true],
        ["\x1b[96;82;48;1;2;1_", true],
        ["\x1b[96;82;48;0;2;1_", true],
        ["\x1b[18;56;0;0;0;1_", false],
      ]);
    });

    it("registers no key for the synthetic character pair", () => {
      // The pair sends its own key-up; no keyup event belongs to it.
      setupWin32InputMode();
      triggerCsi("?", "h", [9001]);
      dispatch(alt);
      dispatch(digit);
      dispatch({ ...digit, type: "keyup" });
      dispatch({ ...alt, altKey: false, type: "keyup" });
      dispatch(character);
      expect(inputSpy).toHaveBeenLastCalledWith(
        "\x1b[0;0;233;1;0;1_\x1b[0;0;233;0;0;1_",
        true,
      );
      inputSpy.mockClear();

      expect(
        dispatch({ code: "", key: "Unidentified", keyCode: 0, type: "keyup" }),
      ).toEqual({ cancelled: true, result: false });
      expect(inputSpy).not.toHaveBeenCalled();
    });
  });

  // === Clipboard chords in Win32 input mode ===
  // xterm.js has no key for these, so the browser copies or pastes. No default
  // keymapping binds them either.

  const CLIPBOARD_CHORDS = [
    {
      chord: { code: "Insert", key: "Insert", keyCode: 45, shiftKey: true },
      name: "Shift+Insert",
    },
    {
      chord: { code: "Insert", ctrlKey: true, key: "Insert", keyCode: 45 },
      name: "Ctrl+Insert",
    },
    {
      chord: {
        code: "KeyV",
        ctrlKey: true,
        key: "V",
        keyCode: 86,
        shiftKey: true,
      },
      name: "Ctrl+Shift+V",
    },
    {
      chord: {
        code: "KeyC",
        ctrlKey: true,
        key: "C",
        keyCode: 67,
        shiftKey: true,
      },
      name: "Ctrl+Shift+C",
    },
  ];

  it.each(CLIPBOARD_CHORDS)("leaves $name to the browser", ({ chord }) => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);

    expect(dispatch(chord)).toEqual({ cancelled: false, result: true });
    // Key repeat.
    expect(dispatch(chord)).toEqual({ cancelled: false, result: true });
    expect(dispatch({ ...chord, type: "keyup" })).toEqual({
      cancelled: false,
      result: true,
    });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it.each(CLIPBOARD_CHORDS)(
    "sends no keyup for $name after its modifiers were released",
    ({ chord }) => {
      setupWin32InputMode();
      triggerCsi("?", "h", [9001]);
      dispatch(chord);

      expect(
        dispatch({
          ...chord,
          ctrlKey: false,
          key: chord.key.toLowerCase(),
          shiftKey: false,
          type: "keyup",
        }),
      ).toEqual({ cancelled: false, result: true });
      expect(inputSpy).not.toHaveBeenCalled();
    },
  );

  it("encodes the modifiers around a clipboard chord", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    const control = {
        code: "ControlLeft",
        ctrlKey: true,
        key: "Control",
        keyCode: 17,
      },
      shift = {
        code: "ShiftLeft",
        ctrlKey: true,
        key: "Shift",
        keyCode: 16,
        shiftKey: true,
      };

    dispatch(control);
    dispatch(shift);
    dispatch({
      code: "KeyV",
      ctrlKey: true,
      key: "V",
      keyCode: 86,
      shiftKey: true,
    });
    dispatch({ ...shift, shiftKey: false, type: "keyup" });
    dispatch({ ...control, ctrlKey: false, type: "keyup" });

    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[17;29;0;1;8;1_", false],
      ["\x1b[16;42;0;1;24;1_", false],
      ["\x1b[16;42;0;0;8;1_", false],
      ["\x1b[17;29;0;0;0;1_", false],
    ]);
  });

  it("still encodes a plain V, its keyup, and other chords", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);

    expect(dispatch({ code: "KeyV", key: "v", keyCode: 86 })).toEqual({
      cancelled: true,
      result: false,
    });
    expect(
      dispatch({ code: "KeyV", key: "v", keyCode: 86, type: "keyup" }),
    ).toEqual({ cancelled: true, result: false });
    dispatch({ code: "KeyV", ctrlKey: true, key: "v", keyCode: 86 });
    dispatch({ code: "Insert", key: "Insert", keyCode: 45 });
    dispatch({
      code: "Insert",
      ctrlKey: true,
      key: "Insert",
      keyCode: 45,
      shiftKey: true,
    });
    dispatch({
      altKey: true,
      code: "KeyV",
      ctrlKey: true,
      key: "V",
      keyCode: 86,
      shiftKey: true,
    });

    expect(inputSpy.mock.calls).toEqual([
      ["\x1b[86;47;118;1;0;1_", true],
      ["\x1b[86;47;118;0;0;1_", true],
      ["\x1b[86;47;22;1;8;1_", true],
      ["\x1b[45;82;0;1;256;1_", true],
      ["\x1b[45;82;0;1;280;1_", true],
      ["\x1b[86;47;0;1;26;1_", true],
    ]);
  });

  it("encodes the keyup of a key that went down again outside a chord", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    const chord = {
      code: "KeyV",
      ctrlKey: true,
      key: "V",
      keyCode: 86,
      shiftKey: true,
    };
    dispatch(chord);
    // The keyup was lost, for example to a focus change.
    dispatch({ code: "KeyV", key: "v", keyCode: 86 });
    inputSpy.mockClear();

    expect(
      dispatch({ code: "KeyV", key: "v", keyCode: 86, type: "keyup" }),
    ).toEqual({ cancelled: true, result: false });
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(
      "\x1b[86;47;118;0;0;1_",
      true,
    );
  });

  it("follows the layout's virtual key for a clipboard chord", () => {
    // Russian layout: the `V` position types `м` and still reports `VK_V`.
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);

    expect(
      dispatch({
        code: "KeyV",
        ctrlKey: true,
        key: "М",
        keyCode: 86,
        shiftKey: true,
      }),
    ).toEqual({ cancelled: false, result: true });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("forgets a passed-through chord when the mode ends", () => {
    setupWin32InputMode();
    triggerCsi("?", "h", [9001]);
    dispatch({
      code: "KeyV",
      ctrlKey: true,
      key: "V",
      keyCode: 86,
      shiftKey: true,
    });
    triggerCsi("?", "l", [9001]);
    triggerCsi("?", "h", [9001]);

    // Cancelled, so the chord was forgotten; its keydown was never sent, so
    // its keyup sends nothing.
    expect(
      dispatch({ code: "KeyV", key: "v", keyCode: 86, type: "keyup" }),
    ).toEqual({ cancelled: true, result: false });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("passes through Option+Backspace to xterm when no mapping matches", () => {
    const result = handler(fakeKeyEvent({ key: "Backspace", altKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("passes through Option+Delete to xterm when no mapping matches", () => {
    const result = handler(fakeKeyEvent({ key: "Delete", altKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("passes through Option+F5 to xterm when no mapping matches", () => {
    // Regression guard: non-character function keys were incorrectly suppressed
    // before the Stage 2 passthrough bug fix.
    const result = handler(fakeKeyEvent({ key: "F5", altKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  // === Guard conditions ===

  it("passes through dead keys (incomplete composition) to xterm", () => {
    // Dead keys produce key.length > 1; they are not single-char composition
    // events so the passthrough stage does not intercept them.
    const result = handler(fakeKeyEvent({ key: "Dead", altKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("passes through Option+Enter to xterm (not a character composition event)", () => {
    const result = handler(fakeKeyEvent({ key: "Enter", altKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("skips Option handling when passthrough is disabled", () => {
    setup(false);
    const result = handler(fakeKeyEvent({ key: "@", altKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("skips interception when Ctrl or Meta is held", () => {
    const ctrlResult = handler(
      fakeKeyEvent({ key: "l", altKey: true, ctrlKey: true }),
    );
    const metaResult = handler(
      fakeKeyEvent({ key: "l", altKey: true, metaKey: true }),
    );
    expect(ctrlResult).toBe(true);
    expect(metaResult).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("suppresses Option key alone to prevent stray bare ESC", () => {
    const result = handler(fakeKeyEvent({ key: "Alt", altKey: true }));
    expect(result).toBe(false);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  // === Keymapping actions ===

  it("'ignore' action suppresses the event and sends nothing", () => {
    setup(false, () => [
      {
        key: "a",
        alt: false,
        ctrl: true,
        meta: false,
        shift: false,
        platform: null,
        action: "ignore",
        actionArg: null,
      },
    ]);
    const result = handler(fakeKeyEvent({ key: "a", ctrlKey: true }));
    expect(result).toBe(false);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("'passthrough' action yields to xterm (returns true) for both keydown and keyup", () => {
    setup(false, () => [
      {
        key: "a",
        alt: false,
        ctrl: true,
        meta: false,
        shift: false,
        platform: null,
        action: "passthrough",
        actionArg: null,
      },
    ]);
    const keydownResult = handler(fakeKeyEvent({ key: "a", ctrlKey: true }));
    const keyupResult = handler(
      fakeKeyEvent({ key: "a", ctrlKey: true, type: "keyup" }),
    );
    expect(keydownResult).toBe(true);
    expect(keyupResult).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("'sendEscapeSequence' action sends ESC+arg and suppresses the event", () => {
    setup(false, () => [
      {
        key: "b",
        alt: true,
        ctrl: false,
        meta: false,
        shift: false,
        platform: null,
        action: "sendEscapeSequence",
        actionArg: "b",
      },
    ]);
    const result = handler(fakeKeyEvent({ key: "b", altKey: true }));
    expect(result).toBe(false);
    expect(inputSpy).toHaveBeenCalledWith("\x1bb");
  });

  describe("'sendToObsidian' action", () => {
    const sendCtrlF9 = {
        action: "sendToObsidian",
        actionArg: null,
        alt: false,
        ctrl: true,
        key: "F9",
        meta: false,
        platform: null,
        shift: false,
      } as const satisfies Settings.Keymapping,
      ctrlF9 = (type: "keydown" | "keyup" = "keydown"): KeyboardEvent =>
        fakeKeyEvent({ code: "F9", ctrlKey: true, key: "F9", type });

    it("keeps the keydown and the keyup from xterm.js and sends nothing", () => {
      setup(false, () => [sendCtrlF9], "linux");

      expect(handler(ctrlF9())).toBe(false);
      expect(handler(ctrlF9("keyup"))).toBe(false);
      expect(inputSpy).not.toHaveBeenCalled();
    });

    it("sends no Win32 key record for the key while Win32 input mode is active", () => {
      setupWin32InputMode(() => [sendCtrlF9]);
      triggerCsi("?", "h", [9001]);

      expect(handler(ctrlF9())).toBe(false);
      expect(handler(ctrlF9("keyup"))).toBe(false);
      expect(inputSpy).not.toHaveBeenCalled();

      // A key that no mapping takes is still encoded.
      expect(handler(fakeKeyEvent({ code: "KeyA", key: "a" }))).toBe(false);
      expect(inputSpy).toHaveBeenCalledOnce();
    });

    it("sends no Win32 keyup for the chord's key after its modifier was released", () => {
      setupWin32InputMode(() => [sendCtrlF9]);
      triggerCsi("?", "h", [9001]);
      const control = {
        code: "ControlLeft",
        ctrlKey: true,
        key: "Control",
        keyCode: 17,
      };
      handler(fakeKeyEvent(control));
      expect(
        handler(
          fakeKeyEvent({ code: "F9", ctrlKey: true, key: "F9", keyCode: 120 }),
        ),
      ).toBe(false);
      handler(fakeKeyEvent({ ...control, ctrlKey: false, type: "keyup" }));
      // Without Ctrl the keyup no longer matches the mapping.
      expect(
        handler(
          fakeKeyEvent({ code: "F9", key: "F9", keyCode: 120, type: "keyup" }),
        ),
      ).toBe(false);

      expect(inputSpy.mock.calls).toEqual([
        ["\x1b[17;29;0;1;8;1_", false],
        ["\x1b[17;29;0;0;0;1_", false],
      ]);
    });

    it("loses to an earlier mapping of the same key", () => {
      setup(
        false,
        () => [
          { ...sendCtrlF9, action: "sendText", actionArg: "x" },
          sendCtrlF9,
        ],
        "linux",
      );

      expect(handler(ctrlF9())).toBe(false);
      expect(inputSpy).toHaveBeenCalledExactlyOnceWith("x");
    });

    describe("in the built-in keymappings", () => {
      const defaults = (): readonly Settings.Keymapping[] =>
          Settings.DEFAULT.keymappings,
        p = (
          init: Partial<KeyboardEvent> = {},
          type: "keydown" | "keyup" = "keydown",
        ): KeyboardEvent =>
          fakeKeyEvent({ code: "KeyP", key: "p", type, ...init });

      it("keeps Ctrl+P on Windows from the shell", () => {
        setup(false, defaults, "win32");

        expect(handler(p({ ctrlKey: true }))).toBe(false);
        expect(handler(p({ ctrlKey: true }, "keyup"))).toBe(false);
        expect(inputSpy).not.toHaveBeenCalled();
      });

      it("sends no Win32 key record for Ctrl+P, and one for P alone", () => {
        setupWin32InputMode(defaults);
        triggerCsi("?", "h", [9001]);

        expect(handler(p({ ctrlKey: true }))).toBe(false);
        expect(handler(p({ ctrlKey: true }, "keyup"))).toBe(false);
        expect(inputSpy).not.toHaveBeenCalled();

        expect(handler(p())).toBe(false);
        expect(inputSpy).toHaveBeenCalledOnce();
      });

      it("keeps Command+P on macOS from xterm.js and leaves Ctrl+P to the shell", () => {
        setup(false, defaults, "darwin");

        expect(handler(p({ metaKey: true }))).toBe(false);
        expect(handler(p({ metaKey: true }, "keyup"))).toBe(false);
        expect(handler(p({ ctrlKey: true }))).toBe(true);
        expect(inputSpy).not.toHaveBeenCalled();
      });

      it("leaves Ctrl+P on Linux to the shell", () => {
        setup(false, defaults, "linux");

        expect(handler(p({ ctrlKey: true }))).toBe(true);
        expect(handler(p({ metaKey: true }))).toBe(true);
      });
    });
  });

  describe("the rule that matches a key to a mapping", () => {
    const ctrlP = {
        action: "sendToObsidian",
        actionArg: null,
        alt: false,
        ctrl: true,
        key: "p",
        meta: false,
        platform: null,
        shift: false,
      } as const satisfies Settings.Keymapping,
      key = (
        init: Partial<CustomKeyEventHandlerAddon.KeyEvent>,
      ): CustomKeyEventHandlerAddon.KeyEvent => ({
        altKey: false,
        ctrlKey: false,
        key: "p",
        metaKey: false,
        shiftKey: false,
        ...init,
      });

    it("takes the key and every modifier as they are, Shift included", () => {
      const { matches } = CustomKeyEventHandlerAddon;
      expect(matches(ctrlP, key({ ctrlKey: true }), "linux")).toBe(true);
      expect(
        matches(ctrlP, key({ ctrlKey: true, shiftKey: true }), "linux"),
      ).toBe(false);
      expect(
        matches(ctrlP, key({ altKey: true, ctrlKey: true }), "linux"),
      ).toBe(false);
      expect(matches(ctrlP, key({ metaKey: true }), "linux")).toBe(false);
      // Caps Lock: the browser reports "P", which a mapping of "p" misses.
      expect(matches(ctrlP, key({ ctrlKey: true, key: "P" }), "linux")).toBe(
        false,
      );
    });

    it("applies a mapping without a platform everywhere, one with a platform only there", () => {
      const { matches } = CustomKeyEventHandlerAddon,
        darwin = { ...ctrlP, platform: "darwin" } as const;
      for (const platform of ["darwin", "linux", "win32"]) {
        expect(matches(ctrlP, key({ ctrlKey: true }), platform)).toBe(true);
      }
      expect(matches(darwin, key({ ctrlKey: true }), "darwin")).toBe(true);
      expect(matches(darwin, key({ ctrlKey: true }), "win32")).toBe(false);
    });

    it("sends a key to Obsidian only when the first mapping it matches says so", () => {
      const { sendsToObsidian } = CustomKeyEventHandlerAddon,
        pressed = key({ ctrlKey: true }),
        sendText = { ...ctrlP, action: "sendText", actionArg: "x" } as const;
      expect(sendsToObsidian([ctrlP], pressed, "linux")).toBe(true);
      expect(sendsToObsidian([], pressed, "linux")).toBe(false);
      expect(sendsToObsidian([sendText, ctrlP], pressed, "linux")).toBe(false);
      expect(sendsToObsidian([ctrlP, sendText], pressed, "linux")).toBe(true);
      // A mapping for another platform is skipped, as the terminal skips it.
      expect(
        sendsToObsidian(
          [{ ...sendText, platform: "darwin" }, ctrlP],
          pressed,
          "linux",
        ),
      ).toBe(true);
      expect(
        sendsToObsidian([{ ...ctrlP, platform: "darwin" }], pressed, "linux"),
      ).toBe(false);
    });

    it("finds the mapping the terminal takes, on every platform", () => {
      const { sendsToObsidian } = CustomKeyEventHandlerAddon,
        // Every other action that keeps the key types a marker, so that the
        // terminal shows which mapping it took.
        marked = (
          mappings: readonly Settings.Keymapping[],
        ): readonly Settings.Keymapping[] =>
          mappings.map((mapping, index): Settings.Keymapping =>
            mapping.action === "sendToObsidian" ||
            mapping.action === "passthrough"
              ? mapping
              : {
                  ...mapping,
                  action: "sendText",
                  actionArg: `#${String(index)}`,
                },
          ),
        lists = [
          Settings.DEFAULT.keymappings,
          [
            { ...ctrlP, action: "passthrough" },
            ...Settings.DEFAULT.keymappings,
          ],
          [
            { ...ctrlP, action: "ignore", platform: "darwin" },
            { ...ctrlP, ctrl: false, meta: true, platform: "win32" },
            ...Settings.DEFAULT.keymappings,
          ],
        ] as const,
        events = [
          key({ ctrlKey: true }),
          key({ metaKey: true }),
          key({ ctrlKey: true, key: "P" }),
          key({ ctrlKey: true, key: "P", shiftKey: true }),
          key({ altKey: true, ctrlKey: true }),
          key({}),
        ];
      for (const [platform, win32InputMode] of [
        ["android", false],
        ["darwin", false],
        ["ios", false],
        ["linux", false],
        ["unknown", false],
        ["win32", false],
        ["win32", true],
      ] as const) {
        for (const list of lists.map(marked)) {
          if (win32InputMode) {
            setupWin32InputMode(() => list);
            triggerCsi("?", "h", [9001]);
          } else {
            setup(false, () => list, platform);
          }
          for (const event of events) {
            inputSpy.mockClear();
            const kept =
              !handler(fakeKeyEvent({ ...event, code: "KeyP" })) &&
              inputSpy.mock.calls.length === 0;
            expect(
              kept,
              `${platform} ${String(win32InputMode)} ${JSON.stringify(event)}`,
            ).toBe(sendsToObsidian(list, event, platform));
          }
        }
      }
    });
  });

  // === Shift+Enter (now provided via keymapping, not hardcoded) ===

  it("Shift+Enter sends ESC+CR when the default mapping is provided", () => {
    // Passthrough disabled; Shift+Enter is handled by the mapping in Stage 1.
    setup(false, () => [SHIFT_ENTER_MAPPING]);
    const result = handler(fakeKeyEvent({ key: "Enter", shiftKey: true }));
    expect(result).toBe(false);
    expect(inputSpy).toHaveBeenCalledWith("\x1b\r");
  });

  it("Shift+Enter keyup is suppressed when the default mapping is provided", () => {
    setup(false, () => [SHIFT_ENTER_MAPPING]);
    const result = handler(
      fakeKeyEvent({ key: "Enter", shiftKey: true, type: "keyup" }),
    );
    expect(result).toBe(false);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("Shift+Enter passes through when no mapping is configured", () => {
    // With no keymappings and passthrough disabled, Shift+Enter is not handled
    // by either stage and falls through to xterm.
    setup(false);
    const result = handler(fakeKeyEvent({ key: "Enter", shiftKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  // === Platform filtering ===

  it("platform-specific mapping fires on matching platform", () => {
    setup(
      false,
      () => [
        {
          key: "a",
          alt: false,
          ctrl: true,
          meta: false,
          shift: false,
          platform: "darwin",
          action: "sendHexCode",
          actionArg: "01",
        },
      ],
      "darwin",
    );
    const result = handler(fakeKeyEvent({ key: "a", ctrlKey: true }));
    expect(result).toBe(false);
    expect(inputSpy).toHaveBeenCalledWith("\x01");
  });

  it("platform-specific mapping is skipped on a different platform", () => {
    setup(
      false,
      () => [
        {
          key: "a",
          alt: false,
          ctrl: true,
          meta: false,
          shift: false,
          platform: "darwin",
          action: "sendHexCode",
          actionArg: "01",
        },
      ],
      "linux",
    );
    const result = handler(fakeKeyEvent({ key: "a", ctrlKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  // === Disposal ===

  it("returns true (no-op) after dispose()", () => {
    const addon = setup();
    addon.dispose();
    const result = handler(fakeKeyEvent({ key: "@", altKey: true }));
    expect(result).toBe(true);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("removes Win32 mode handlers on dispose()", () => {
    const addon = setupWin32InputMode();

    addon.dispose();

    expect(triggerCsi("?", "h", [9001])).toEqual([]);
    expect(triggerCsi("?", "l", [9001])).toEqual([]);
  });
});

describe("IME composition ordering under Win32 input mode", () => {
  const space = { code: "Space", key: " ", keyCode: 32 },
    enter = { code: "Enter", key: "Enter", keyCode: 13 },
    shiftEnter = { ...enter, shiftKey: true },
    period = { code: "Period", key: ".", keyCode: 190 },
    encoder = new Win32InputMode(),
    sent = vi.fn<(data: string) => void>();
  let host: HTMLElement;
  let terminal: Terminal;
  let textarea: HTMLTextAreaElement;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.body.appendChild(document.createElement("div"));
    terminal = new Terminal();
    sent.mockClear();
    terminal.onData(sent);
  });

  afterEach(() => {
    terminal.dispose();
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function openTerminal({
    activateBeforeOpen = false,
    keymappings = Settings.DEFAULT.keymappings,
    supportsWin32InputMode = true,
  }: {
    readonly activateBeforeOpen?: boolean;
    readonly keymappings?: readonly Settings.Keymapping[];
    readonly supportsWin32InputMode?: boolean;
  } = {}): CustomKeyEventHandlerAddon {
    const addon = new CustomKeyEventHandlerAddon(
      "win32",
      () => keymappings,
      () => false,
      () => supportsWin32InputMode,
    );
    if (!activateBeforeOpen) terminal.open(host);
    terminal.loadAddon(addon);
    terminal.write("\x1b[?9001h");
    vi.advanceTimersByTime(0);
    if (activateBeforeOpen) terminal.open(host);
    if (!terminal.textarea) throw new Error("Missing xterm helper textarea");
    textarea = terminal.textarea;
    return addon;
  }

  function startComposition(data: string): void {
    textarea.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    textarea.dispatchEvent(
      new CompositionEvent("compositionupdate", { bubbles: true, data }),
    );
    textarea.value += data;
  }

  function endComposition(data: string): void {
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data }),
    );
  }

  function commit(data: string): void {
    startComposition(data);
    // Let xterm record the composed range before the IME commits it.
    vi.advanceTimersByTime(0);
    endComposition(data);
  }

  function key(type: string, init: KeyboardEventInit): KeyboardEvent {
    const event = new KeyboardEvent(type, {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    textarea.dispatchEvent(event);
    return event;
  }

  /** Returns the keydown. Synthetic events skip native `<textarea>` editing,
   * so tests check that the keydown is cancelled instead. */
  function press(init: KeyboardEventInit): KeyboardEvent {
    const keydown = key("keydown", init);
    key("keyup", init);
    return keydown;
  }

  function record(type: "keydown" | "keyup", init: KeyboardEventInit): string {
    return encoder.encode(new KeyboardEvent(type, init), type === "keydown");
  }

  it.each([space, enter, period])(
    "sends 깃 before the $code key records",
    (init) => {
      openTerminal();
      startComposition("깃");
      vi.advanceTimersByTime(0);
      key("keydown", {
        ...init,
        key: "Process",
        keyCode: 229,
        isComposing: true,
      });
      endComposition("깃");
      key("keydown", init);
      key("keyup", init);
      vi.runAllTimers();

      expect(sent.mock.calls.flat()).toEqual([
        "깃",
        record("keydown", init),
        record("keyup", init),
      ]);
    },
  );

  it.each([
    { backend: "ConPTY", supportsWin32InputMode: true },
    { backend: "ConHost", supportsWin32InputMode: false },
  ])(
    "sends 동 before Shift+Enter on $backend",
    ({ supportsWin32InputMode }) => {
      openTerminal({ supportsWin32InputMode });
      startComposition("동");
      vi.advanceTimersByTime(0);
      key("keydown", {
        code: "ShiftLeft",
        key: "Shift",
        keyCode: 16,
        shiftKey: true,
        isComposing: true,
      });
      key("keydown", {
        ...shiftEnter,
        key: "Process",
        keyCode: 229,
        isComposing: true,
      });
      endComposition("동");
      const keydown = press(shiftEnter);
      expect(sent).not.toHaveBeenCalled();
      // Uncancelled, the keydown lets the textarea add its own line break to
      // the text that xterm has yet to read.
      expect(keydown.defaultPrevented).toBe(true);
      vi.runAllTimers();

      expect(sent.mock.calls.flat()).toEqual(["동", "\x1b\r"]);
    },
  );

  it("sends the Space records before a later Shift+Enter after a commit", () => {
    openTerminal();
    commit("동");
    press(space);
    press(shiftEnter);
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual([
      "동",
      record("keydown", space),
      record("keyup", space),
      "\x1b\r",
    ]);
  });

  it("keeps text and hex mappings in order with intervening records", () => {
    openTerminal({
      keymappings: [
        ...Settings.DEFAULT.keymappings,
        {
          ...Settings.Keymapping.DEFAULT,
          key: "F1",
          action: "sendText",
          actionArg: "\\n",
        },
        {
          ...Settings.Keymapping.DEFAULT,
          key: "F2",
          action: "sendHexCode",
          actionArg: "01 7f",
        },
      ],
    });
    const input = vi.spyOn(terminal, "input");
    commit("동");
    const f1 = press({ code: "F1", key: "F1", keyCode: 112 });
    press(space);
    const f2 = press({ code: "F2", key: "F2", keyCode: 113 });
    vi.runAllTimers();

    expect(f1.defaultPrevented).toBe(true);
    expect(f2.defaultPrevented).toBe(true);

    expect(sent.mock.calls.flat()).toEqual([
      "동",
      "\n",
      record("keydown", space),
      record("keyup", space),
      "\x01\x7f",
    ]);
    expect(input).toHaveBeenCalledWith("\n");
    expect(input).toHaveBeenCalledWith("\x01\x7f");
  });

  it("keeps mapped output behind the commit when mode reset drops a record", () => {
    openTerminal();
    startComposition("동");
    vi.advanceTimersByTime(0);
    // Let xterm parse the reset before it runs the composition timer.
    terminal.write("\x1b[?9001l");
    endComposition("동");
    key("keydown", space);
    press(shiftEnter);
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["동", "\x1b\r"]);
  });

  it("discards queued mapped output on disposal", () => {
    const addon = openTerminal();
    commit("동");
    press(shiftEnter);
    addon.dispose();
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["동"]);
  });

  it("stops sending mapped output if the addon is disposed during a flush", () => {
    const addon = openTerminal();
    commit("동");
    press(shiftEnter);
    press(shiftEnter);
    terminal.onData((data) => {
      if (data === "\x1b\r") addon.dispose();
    });
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["동", "\x1b\r"]);
  });

  it("sends Shift+Enter synchronously when no commit is pending", () => {
    openTerminal();
    const keydown = key("keydown", shiftEnter);
    expect(sent.mock.calls.flat()).toEqual(["\x1b\r"]);
    expect(keydown.defaultPrevented).toBe(false);
  });

  it("sends both key records synchronously when no commit is pending", () => {
    openTerminal();
    key("keydown", space);
    expect(sent.mock.calls.flat()).toEqual([record("keydown", space)]);
    key("keyup", space);
    expect(sent.mock.calls.flat()).toEqual([
      record("keydown", space),
      record("keyup", space),
    ]);
  });

  it("keeps overlapping key presses in order when the next syllable starts", () => {
    openTerminal();
    commit("브");
    key("keydown", space);
    key("keydown", period);
    startComposition("연");
    key("keyup", space);
    key("keyup", period);
    expect(sent).not.toHaveBeenCalled();
    // The IME finishes the next syllable between xterm's send and the waiting records.
    terminal.onData((data) => {
      if (data === "브") {
        endComposition("연");
        key("keydown", enter);
        press(shiftEnter);
      }
    });
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual([
      "브",
      record("keydown", space),
      record("keydown", period),
      record("keyup", space),
      record("keyup", period),
      "연",
      record("keydown", enter),
      "\x1b\r",
    ]);
  });

  it("sends a late keyup synchronously and only once for a deferred keydown", () => {
    openTerminal();
    commit("동");
    key("keydown", enter);
    vi.runAllTimers();
    expect(sent.mock.calls.flat()).toEqual(["동", record("keydown", enter)]);

    key("keyup", enter);
    key("keyup", enter);
    expect(sent.mock.calls.flat()).toEqual([
      "동",
      record("keydown", enter),
      record("keyup", enter),
    ]);
  });

  it("pairs a queued dead-key character with the keyup of its original key", () => {
    const dead = { code: "Quote", key: "Dead", keyCode: 222 },
      e = { code: "KeyE", key: "e", keyCode: 69 },
      composed = { key: "é", keyCode: 233 };
    openTerminal();
    commit("동");
    key("keydown", dead);
    key("keyup", dead);
    key("keydown", e);
    key("keypress", composed);
    key("keyup", e);
    key("keydown", period);
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual([
      "동",
      encoder.encode(new KeyboardEvent("keypress", composed), true, e.keyCode),
      record("keyup", e),
      record("keydown", period),
    ]);
  });

  it("keeps the Alt+Numpad character pair and modifier records in order", () => {
    const alt = { altKey: true, code: "AltLeft", key: "Alt", keyCode: 18 },
      digit = { altKey: true, code: "Numpad0", key: "0", keyCode: 96 },
      released = { ...alt, altKey: false },
      character = { key: "é" };
    openTerminal();
    const input = vi.spyOn(terminal, "input");
    // happy-dom reports AltGraph for left Alt. This keyboard uses left Alt alone.
    vi.spyOn(KeyboardEvent.prototype, "getModifierState").mockImplementation(
      function (this: KeyboardEvent, modifier: string): boolean {
        return modifier === "Alt" && this.altKey;
      },
    );
    commit("깃");
    key("keydown", alt);
    key("keydown", digit);
    key("keyup", digit);
    key("keypress", { ...character, code: "AltLeft", keyCode: 233 });
    key("keyup", released);
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual([
      "깃",
      record("keydown", alt),
      record("keydown", character) + record("keyup", character),
      record("keyup", released),
    ]);
    expect(input.mock.calls.map(([, wasUserInput]) => wasUserInput)).toEqual([
      false,
      true,
      false,
    ]);
  });

  it("orders the first commit when activated before the terminal opens", () => {
    openTerminal({ activateBeforeOpen: true });
    commit("깃");
    key("keydown", space);
    vi.runAllTimers();
    expect(sent.mock.calls.flat()).toEqual(["깃", record("keydown", space)]);
  });

  it("discards queued records when disposed while xterm finishes the commit", () => {
    const addon = openTerminal();
    commit("동");
    key("keydown", enter);
    key("keyup", enter);
    addon.dispose();
    vi.runAllTimers();
    expect(sent.mock.calls.flat()).toEqual(["동"]);
  });

  it("drops unsent keydowns on mode reset and keeps the new mode behind the commit", () => {
    openTerminal();
    startComposition("브");
    vi.advanceTimersByTime(0);
    // Queue the mode change for xterm to parse before its composition timer.
    terminal.write("\x1b[?9001l\x1b[?9001h", () => {
      key("keyup", space);
      key("keydown", period);
    });
    endComposition("브");
    key("keydown", space);
    vi.runAllTimers();
    expect(sent.mock.calls.flat()).toEqual(["브", record("keydown", period)]);
  });

  it("keeps only previously sent keys still held through a mode reset", () => {
    openTerminal();
    key("keydown", enter);
    key("keydown", period);
    commit("동");
    key("keyup", period);
    key("keydown", space);
    // The program changes mode as soon as it receives the committed text.
    terminal.onData((data) => {
      if (data === "동") terminal.write("\x1b[?9001l\x1b[?9001h");
    });
    vi.runAllTimers();
    key("keyup", space);
    key("keyup", period);
    key("keyup", enter);

    expect(sent.mock.calls.flat()).toEqual([
      record("keydown", enter),
      record("keydown", period),
      "동",
      record("keyup", enter),
    ]);
  });
});

describe("IME text and its order with keys", () => {
  const enter = { code: "Enter", key: "Enter", keyCode: 13 },
    shiftEnter = { ...enter, shiftKey: true },
    optionA = { altKey: true, code: "KeyA", key: "å", keyCode: 65 },
    sent = vi.fn<(data: string) => void>();
  let host: HTMLElement;
  let system: string;
  let terminal: Terminal;
  let textarea: HTMLTextAreaElement;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.body.appendChild(document.createElement("div"));
    terminal = new Terminal();
    sent.mockClear();
    terminal.onData(sent);
  });

  afterEach(() => {
    terminal.dispose();
    host.remove();
    vi.useRealTimers();
  });

  function openTerminal(
    platform: string,
    {
      activateBeforeOpen = false,
      keymappings = Settings.DEFAULT.keymappings,
      optionPassthrough = false,
    }: {
      readonly activateBeforeOpen?: boolean;
      readonly keymappings?: readonly Settings.Keymapping[];
      readonly optionPassthrough?: boolean;
    } = {},
  ): CustomKeyEventHandlerAddon {
    const addon = new CustomKeyEventHandlerAddon(
      platform,
      () => keymappings,
      () => optionPassthrough,
      () => false,
    );
    if (!activateBeforeOpen) terminal.open(host);
    terminal.loadAddon(addon);
    if (activateBeforeOpen) terminal.open(host);
    if (!terminal.textarea) throw new Error("Missing xterm helper textarea");
    textarea = terminal.textarea;
    system = platform;
    return addon;
  }

  function key(
    type: "keydown" | "keyup",
    init: KeyboardEventInit,
  ): KeyboardEvent {
    const event = new KeyboardEvent(type, {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    textarea.dispatchEvent(event);
    return event;
  }

  function composition(type: string, data = ""): void {
    textarea.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
  }

  function rightClick(): void {
    terminal.element?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, button: 2 }),
    );
  }

  // Synthetic events don't edit happy-dom's textarea. Apply each IME edit
  // between beforeinput and input. A cancelled Shift+Enter keydown tells us
  // the browser would suppress its own line break.
  function edit(value: string, init: InputEventInit): void {
    const event = { bubbles: true, composed: true, ...init };
    textarea.dispatchEvent(
      new InputEvent("beforeinput", { ...event, cancelable: true }),
    );
    textarea.value = value;
    textarea.dispatchEvent(new InputEvent("input", event));
  }

  function startComposition(...updates: readonly string[]): void {
    composition("compositionstart");
    for (const data of updates) {
      composition("compositionupdate", data);
      edit(data, {
        data,
        inputType: "insertCompositionText",
        isComposing: true,
      });
    }
    // Let xterm record the composed range before the commit gesture.
    vi.advanceTimersByTime(0);
  }

  function composingEnter(
    keyName: "Enter" | "Process",
    shiftKey: boolean,
  ): void {
    key("keydown", {
      code: "Enter",
      key: keyName,
      keyCode: 229,
      isComposing: true,
      shiftKey,
    });
  }

  const traces = [
    {
      ime: "native Wayland",
      platform: "linux",
      finish(shiftKey: boolean): void {
        if (shiftKey) {
          key("keydown", {
            code: "ShiftLeft",
            key: "Shift",
            keyCode: 16,
            isComposing: true,
            shiftKey,
          });
        }
        composition("compositionupdate", "동");
        composition("compositionend", "동");
      },
    },
    {
      ime: "XWayland with GTK IBus",
      platform: "linux",
      finish(shiftKey: boolean): void {
        composingEnter("Process", shiftKey);
        composition("compositionupdate", "");
        edit("", {
          data: null,
          inputType: "deleteContentBackward",
          isComposing: true,
        });
        composition("compositionend", "");
        edit("동", { data: "동", inputType: "insertText", isComposing: false });
      },
    },
    {
      ime: "macOS",
      platform: "darwin",
      finish(shiftKey: boolean): void {
        composingEnter("Enter", shiftKey);
        composition("compositionend", "동");
        key("keyup", enter);
      },
    },
  ];

  it.each(traces)("sends 동 before mapped Shift+Enter on $ime", (trace) => {
    openTerminal(trace.platform);
    startComposition("ㄷ", "도", "동");
    trace.finish(true);
    const keydown = key("keydown", shiftEnter);
    expect(keydown.defaultPrevented).toBe(true);
    key("keyup", shiftEnter);
    expect(sent).not.toHaveBeenCalled();
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["동", "\x1b\r"]);
  });

  it.each(traces)("sends 동 before plain Enter on $ime", (trace) => {
    openTerminal(trace.platform);
    startComposition("ㄷ", "도", "동");
    trace.finish(false);
    key("keydown", enter);
    key("keyup", enter);
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["동", "\r"]);
  });

  it.each(["linux", "darwin"])(
    "sends idle Shift+Enter synchronously on %s",
    (platform) => {
      openTerminal(platform);
      const keydown = key("keydown", shiftEnter);
      expect(sent.mock.calls.flat()).toEqual(["\x1b\r"]);
      expect(keydown.defaultPrevented).toBe(false);
    },
  );

  it("sends 가 before the Option+a passthrough character on macOS", () => {
    openTerminal("darwin", { optionPassthrough: true });
    startComposition("ㄱ", "가");
    composition("compositionend", "가");
    const keydown = key("keydown", optionA);
    expect(keydown.defaultPrevented).toBe(true);
    key("keyup", optionA);
    expect(sent).not.toHaveBeenCalled();
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["가", "å"]);
  });

  it("sends idle Option+a synchronously on macOS with passthrough enabled", () => {
    openTerminal("darwin", { optionPassthrough: true });
    const keydown = key("keydown", optionA);
    expect(sent.mock.calls.flat()).toEqual(["å"]);
    expect(keydown.defaultPrevented).toBe(false);
  });

  it.each([
    {
      name: "Cmd+Left",
      init: { key: "ArrowLeft", metaKey: true },
      out: "\x01",
    },
    {
      name: "Cmd+Right",
      init: { key: "ArrowRight", metaKey: true },
      out: "\x05",
    },
    {
      name: "Option+Left",
      init: { key: "ArrowLeft", altKey: true },
      out: "\x1bb",
    },
    {
      name: "Option+Right",
      init: { key: "ArrowRight", altKey: true },
      out: "\x1bf",
    },
  ])("sends only 안 composed after $name on macOS", ({ init, out }) => {
    openTerminal("darwin");
    startComposition("커밋 해줘");
    composition("compositionend", "커밋 해줘");
    vi.runAllTimers();
    sent.mockClear();

    const keydown = key("keydown", init);
    expect(sent.mock.calls.flat()).toEqual([out]);
    // So the browser leaves the textarea's caret at the end.
    expect(keydown.defaultPrevented).toBe(true);
    const { value } = textarea;
    composition("compositionstart");
    composition("compositionupdate", "안");
    edit(`${value}안`, {
      data: "안",
      inputType: "insertCompositionText",
      isComposing: true,
    });
    composition("compositionend", "안");
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual([out, "안"]);
  });

  it.each([
    {
      name: "Cmd+Right",
      init: { key: "ArrowRight", keyCode: 39, metaKey: true },
      out: "\x05",
    },
    { name: "Shift+Enter", init: shiftEnter, out: "\x1b\r" },
    {
      name: "Cmd+Backspace",
      init: { key: "Backspace", keyCode: 8, metaKey: true },
      out: "\x15",
    },
    {
      name: "Option+Backspace",
      init: { altKey: true, key: "Backspace", keyCode: 8 },
      out: "\x17",
    },
    {
      name: "Option+Delete",
      init: { altKey: true, key: "Delete", keyCode: 46 },
      out: "\x1bd",
    },
  ])(
    "sends only 안 composed after Cmd+Up, then $name on macOS",
    ({ init, out }) => {
      openTerminal("darwin");
      startComposition("커밋 해줘");
      composition("compositionend", "커밋 해줘");
      vi.runAllTimers();
      sent.mockClear();

      // Cmd+Up has no mapping and xterm sends nothing for it, so the browser
      // moves the caret to the start. happy-dom does not: move it here.
      const unmapped = key("keydown", {
        key: "ArrowUp",
        keyCode: 38,
        metaKey: true,
      });
      expect(unmapped.defaultPrevented).toBe(false);
      textarea.setSelectionRange(0, 0);
      // The line break or deletion that the browser adds for the last four
      // keys is left out. It would happen at the caret too.
      key("keydown", init);
      expect(sent.mock.calls.flat()).toEqual([out]);

      // The IME composes where the caret is now.
      const { selectionStart, value } = textarea;
      composition("compositionstart");
      composition("compositionupdate", "안");
      edit(
        `${value.slice(0, selectionStart)}안${value.slice(selectionStart)}`,
        {
          data: "안",
          inputType: "insertCompositionText",
          isComposing: true,
        },
      );
      composition("compositionend", "안");
      vi.runAllTimers();

      expect(sent.mock.calls.flat()).toEqual([out, "안"]);
    },
  );

  it.each(["darwin", "linux", "win32"])(
    "sends only 안 composed after a copy by right-click, then Home on %s",
    (platform) => {
      openTerminal(platform);
      terminal.write("copied");
      vi.runAllTimers();
      terminal.select(0, 0, "copied".length);
      // xterm puts the selected text into the textarea and selects it there,
      // so that the browser's own menu could copy it.
      rightClick();
      expect(
        textarea.value.slice(textarea.selectionStart, textarea.selectionEnd),
      ).toBe("copied");

      const keydown = key("keydown", { key: "Home", keyCode: 36 });
      // On Linux and Windows the browser would move the caret to the start
      // after the mapping has run. happy-dom does not.
      expect(keydown.defaultPrevented).toBe(true);

      // The IME replaces what is still selected.
      const { selectionEnd, selectionStart, value } = textarea;
      composition("compositionstart");
      composition("compositionupdate", "안");
      edit(`${value.slice(0, selectionStart)}안${value.slice(selectionEnd)}`, {
        data: "안",
        inputType: "insertCompositionText",
        isComposing: true,
      });
      composition("compositionend", "안");
      vi.runAllTimers();

      expect(sent.mock.calls.flat()).toEqual(["안"]);
    },
  );

  it("cancels a mapped caret key that sends nothing", () => {
    openTerminal("darwin");
    const keydown = key("keydown", { key: "Home" });
    expect(sent).not.toHaveBeenCalled();
    expect(keydown.defaultPrevented).toBe(true);
  });

  it("leaves a caret key to the IME while it composes", () => {
    openTerminal("darwin");
    startComposition("안");
    const keydown = key("keydown", {
      isComposing: true,
      key: "ArrowLeft",
      keyCode: 229,
      metaKey: true,
    });
    expect(sent).not.toHaveBeenCalled();
    expect(keydown.defaultPrevented).toBe(false);
  });

  // happy-dom's own setRangeText puts the caret elsewhere than a browser does.
  function replaceText(text: string, start: number, end: number): void {
    const { value } = textarea,
      caret = start + text.length;
    textarea.value = value.slice(0, start) + text + value.slice(end);
    textarea.setSelectionRange(caret, caret);
  }

  /**
   * The keydown of a letter that goes to the input method. On macOS it carries
   * the letter. On native Wayland the page gets no keydown.
   */
  function imeKey(letter: string, isComposing = false): void {
    if (system === "linux") return;
    key("keydown", {
      isComposing,
      key: system === "darwin" ? letter : "Process",
      keyCode: 229,
    });
  }

  // As a browser does: at the caret, in place of the selection. xterm's timers
  // run between two keys of a person who types.
  function composeText(...updates: readonly string[]): void {
    composition("compositionstart");
    const { selectionStart } = textarea;
    let { selectionEnd } = textarea;
    for (const [index, data] of updates.entries()) {
      if (index) imeKey(data.slice(-1), true);
      composition("compositionupdate", data);
      replaceText(data, selectionStart, selectionEnd);
      selectionEnd = selectionStart + data.length;
      vi.advanceTimersByTime(0);
    }
  }

  function compose(first: string, ...more: readonly string[]): void {
    imeKey(first.slice(-1));
    composeText(first, ...more);
  }

  function commit(...updates: readonly [string, ...string[]]): void {
    compose(...updates);
    composition("compositionend", updates.at(-1));
    vi.runAllTimers();
  }

  /** Text without a composition, such as full-width punctuation on Windows. */
  function insert(text: string): void {
    imeKey(text);
    const { selectionEnd, selectionStart } = textarea;
    replaceText(text, selectionStart, selectionEnd);
    vi.runAllTimers();
  }

  // xterm does this on a right-click.
  function selectInTextarea(text: string): void {
    textarea.value = text;
    textarea.select();
  }

  it.each([
    {
      name: "a right-click copy on macOS",
      platform: "darwin",
      move: (): void => {
        selectInTextarea("copied");
      },
    },
    {
      name: "a right-click copy of the same text on macOS",
      platform: "darwin",
      move: (): void => {
        selectInTextarea("안");
      },
    },
    {
      name: "a right-click copy on Windows",
      platform: "win32",
      move: (): void => {
        selectInTextarea("copied");
      },
    },
    {
      name: "a right-click copy on Linux",
      platform: "linux",
      move: (): void => {
        selectInTextarea("copied");
      },
    },
    {
      name: "Cmd+Up on macOS",
      platform: "darwin",
      move: (): void => {
        textarea.setSelectionRange(0, 0);
      },
    },
    {
      name: "Cmd+A on macOS",
      platform: "darwin",
      move: (): void => {
        textarea.select();
      },
    },
    {
      name: "Cmd+Z on macOS",
      platform: "darwin",
      move: (): void => {
        textarea.setSelectionRange(1, 2);
      },
    },
  ])("sends 안녕 composed after $name", ({ move, platform }) => {
    openTerminal(platform);
    commit("ㅋ", "커", "커밋");
    move();
    sent.mockClear();
    commit("ㅇ", "아", "안");
    commit("ㄴ", "녀", "녕");

    expect(sent.mock.calls.flat()).toEqual(["안", "녕"]);
  });

  it("sends 한글 when one key ends a syllable and opens the next", () => {
    openTerminal("darwin");
    commit("ㅋ", "커", "커밋");
    textarea.setSelectionRange(0, 0);
    sent.mockClear();
    compose("ㅎ", "하", "한");
    imeKey("ㄱ", true);
    composition("compositionend", "한");
    composeText("ㄱ", "그", "글");
    composition("compositionend", "글");
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["한", "글"]);
  });

  it.each(["copied", "。"])(
    "sends 。 typed without a composition after a right-click copy of %s",
    (copied) => {
      openTerminal("win32");
      commit("ㅋ", "커", "커밋");
      selectInTextarea(copied);
      sent.mockClear();
      insert("。");

      expect(sent.mock.calls.flat()).toEqual(["。"]);
    },
  );

  it("sends 안 composed after a user's mapping on a key that selects all", () => {
    openTerminal("linux", {
      keymappings: [
        {
          action: "sendHexCode",
          actionArg: "01",
          alt: false,
          ctrl: true,
          key: "a",
          meta: false,
          platform: null,
          shift: false,
        },
      ],
    });
    commit("커밋");
    sent.mockClear();
    const keydown = key("keydown", { ctrlKey: true, key: "a", keyCode: 65 });
    expect(keydown.defaultPrevented).toBe(false);
    textarea.select();
    commit("안");

    expect(sent.mock.calls.flat()).toEqual(["\x01", "안"]);
  });

  it("sends 안 composed over copied text when the addon loads before open", () => {
    openTerminal("darwin", { activateBeforeOpen: true });
    selectInTextarea("copied");
    commit("안");

    expect(sent.mock.calls.flat()).toEqual(["안"]);
  });

  it("sends nothing for an input method key that leaves the copied text", () => {
    openTerminal("darwin");
    selectInTextarea("copied");
    imeKey("ㅇ");
    vi.runAllTimers();

    expect(sent).not.toHaveBeenCalled();
  });

  it("sends all of a composition whose caret is inside it", () => {
    openTerminal("darwin");
    compose("に", "にほん");
    // A Japanese input method puts the caret at the clause it converts.
    textarea.setSelectionRange(1, 1);
    imeKey(" ", true);
    replaceText("日本", 0, 3);
    composition("compositionend", "日本");
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["日本"]);
  });

  // A Japanese input method can leave the caret at the start of the text, or a
  // clause selected.
  it.each([
    {
      copied: "日本",
      end: 0,
      name: "the caret at its start, over the same text",
    },
    { copied: "ab", end: 2, name: "as much selected as was copied" },
  ])("sends 日本 composed with $name", ({ copied, end }) => {
    openTerminal("darwin");
    selectInTextarea(copied);
    compose("に", "日本");
    textarea.setSelectionRange(0, end);
    composition("compositionend", "日本");
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["日本"]);
  });

  it("sends all of an open composition whose caret is at its start on blur", () => {
    openTerminal("darwin");
    selectInTextarea("copied");
    compose("に", "にほん");
    textarea.setSelectionRange(0, 0);
    textarea.dispatchEvent(new FocusEvent("blur"));

    expect(sent.mock.calls.flat()).toEqual(["にほん"]);
  });

  it("sends all of a finished composition whose caret is inside it on blur", () => {
    openTerminal("win32");
    compose("にほんご", "日本語");
    textarea.setSelectionRange(2, 2);
    // A click into another pane ends the composition where its caret is.
    composition("compositionend", "日本語");
    textarea.dispatchEvent(new FocusEvent("blur"));
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["日本語"]);
  });

  // On Linux the menu event comes before xterm's timer, and xterm fills the
  // textarea with the selection.
  describe.each([
    { finish: (): void => undefined, name: "an open" },
    {
      finish: (): void => {
        composition("compositionend", "글");
      },
      name: "a finished",
    },
  ])("on a right-click after $name syllable", ({ finish }) => {
    it.each([
      { length: (): number => 0, name: "nothing", selected: "" },
      { length: (): number => 4, name: "a word", selected: "line" },
      {
        length: (): number => terminal.cols - 2,
        name: "two lines",
        selected: "line\nthird",
      },
    ])(
      "sends it once and keeps the selection of $name",
      ({ length, selected }) => {
        openTerminal("linux");
        terminal.write("first\r\nsecond line\r\nthird line");
        vi.runAllTimers();
        compose("ㄱ", "그", "글");
        if (selected) terminal.select(7, 1, length());
        finish();
        rightClick();
        expect(textarea.value).toBe(selected);
        vi.runAllTimers();

        expect(sent.mock.calls.flat()).toEqual(["글"]);
        expect(terminal.getSelection()).toBe(selected);
      },
    );
  });

  // happy-dom has no layout to scroll in: scroll up behind xterm's back.
  function scrollUp(): Mock<() => void> {
    const core = privateObject(terminal, "_core"),
      scrollToBottom = vi.fn<() => void>();
    Reflect.set(privateObject(core, "buffer"), "ydisp", 0);
    Reflect.set(core, "scrollToBottom", scrollToBottom);
    return scrollToBottom;
  }

  function pasteEvent(text: string): Event {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Reflect.set(event, "clipboardData", { getData: () => text });
    return event;
  }

  it.each([
    {
      leave: (): void => {
        textarea.dispatchEvent(new FocusEvent("blur"));
      },
      name: "the focus leaves",
    },
    { leave: rightClick, name: "a right-click follows" },
  ])("keeps the view and the selection when $name", ({ leave }) => {
    openTerminal("linux");
    terminal.write("shown" + "\r\n".repeat(2 * terminal.rows));
    vi.runAllTimers();
    compose("ㄱ", "그", "글");
    terminal.select(0, 0, "shown".length);
    const scrollToBottom = scrollUp();
    leave();
    vi.runAllTimers();
    expect(sent.mock.calls.flat()).toEqual(["글"]);
    expect(scrollToBottom).not.toHaveBeenCalled();
    expect(terminal.getSelection()).toBe("shown");

    // What is typed next is input of the user again.
    commit("안");
    expect(scrollToBottom).toHaveBeenCalled();
    expect(terminal.hasSelection()).toBe(false);
  });

  it("lets xterm move the textarea to the cursor for the input method", () => {
    openTerminal("darwin");
    textarea.style.width = "77px";
    compose("ㅇ");

    expect(textarea.style.width).not.toBe("77px");
  });

  it("gives xterm its textarea back when disposed", () => {
    const addon = openTerminal("darwin"),
      helper = privateObject(
        privateObject(terminal, "_core"),
        "_compositionHelper",
      );
    expect(Reflect.get(helper, "_textarea")).not.toBe(textarea);
    // Drags are watched since the first composition.
    commit("안");
    sent.mockClear();
    addon.dispose();

    expect(Reflect.get(helper, "_textarea")).toBe(textarea);
    expect(Object.keys(helper)).not.toContain("keydown");
    expect(Object.keys(terminal)).not.toContain("paste");
    commit("ㅇ", "안");
    expect(sent.mock.calls.flat()).toEqual(["안"]);

    sent.mockClear();
    compose("ㅎ");
    textarea.dispatchEvent(new FocusEvent("blur"));
    terminal.focus();
    compose("ㅎ");
    dragEnter();
    expect(textarea.value).toBe("ㅎ");
    rightClick();
    expect(sent).not.toHaveBeenCalled();
    expect(textarea.dispatchEvent(pasteEvent("pasted"))).toBe(true);
    expect(sent.mock.calls.flat()).toEqual(["pasted"]);
  });

  it("does not scroll down when Cmd is pressed without an open syllable", () => {
    openTerminal("darwin");
    terminal.write("\n".repeat(2 * terminal.rows));
    vi.runAllTimers();
    const scrollToBottom = scrollUp();
    key("keydown", { key: "Meta", keyCode: 91, metaKey: true });
    expect(scrollToBottom).not.toHaveBeenCalled();

    // The same check sees the scrolling that a letter causes.
    imeKey("ㅇ");
    expect(scrollToBottom).toHaveBeenCalledOnce();
  });

  // The key events are those of the Korean input method of macOS.
  it("sends 글 once when Cmd+Left follows while it is open", () => {
    openTerminal("darwin");
    compose("ㄱ", "그", "글");
    const left = { code: "ArrowLeft", key: "ArrowLeft", metaKey: true };
    key("keydown", {
      isComposing: true,
      key: "Meta",
      keyCode: 91,
      metaKey: true,
    });
    key("keydown", { ...left, isComposing: true, keyCode: 229 });
    composition("compositionend", "글");
    key("keyup", { ...left, keyCode: 37 });
    key("keydown", { ...left, keyCode: 37 });
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["글", "\x01"]);
  });

  it("sends 글 when Cmd+Tab leaves the terminal while it is open", () => {
    openTerminal("darwin");
    compose("ㄱ", "그", "글");
    key("keydown", {
      isComposing: true,
      key: "Meta",
      keyCode: 91,
      metaKey: true,
    });
    // xterm empties the textarea, which drops the composition without an event.
    textarea.dispatchEvent(new FocusEvent("blur"));
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["글"]);
  });

  // Obsidian hangs in the next eight: xterm's timers run late. On native Wayland
  // a composition starts without a keydown.
  function composeInOneTurn(text: string): void {
    composition("compositionstart");
    const { selectionEnd, selectionStart } = textarea;
    composition("compositionupdate", text);
    replaceText(text, selectionStart, selectionEnd);
  }

  it("sends only 안 when the focus leaves in the turn of its first letter", () => {
    openTerminal("linux");
    textarea.value = "older";
    composeInOneTurn("안");
    textarea.dispatchEvent(new FocusEvent("blur"));
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["안"]);
  });

  it("sends no Backspace after 안 when the focus leaves in its first turn", () => {
    openTerminal("darwin");
    textarea.value = "older";
    imeKey("ㅇ");
    composeInOneTurn("안");
    textarea.dispatchEvent(new FocusEvent("blur"));
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["안"]);
  });

  it("sends 。 once when the focus leaves in the turn it was typed in", () => {
    openTerminal("win32");
    textarea.value = "older";
    imeKey("。");
    replaceText("。", 5, 5);
    textarea.dispatchEvent(new FocusEvent("blur"));
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["。"]);
  });

  it("sends 안 before Enter when both come in one turn", () => {
    openTerminal("linux");
    composeInOneTurn("안");
    composition("compositionend", "안");
    key("keydown", enter);
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["안", "\r"]);
  });

  /** 안 in one turn. `then` runs after xterm's timer for the key, before others. */
  function composeAroundTimer(then: () => void): void {
    openTerminal("darwin");
    imeKey("ㅇ");
    self.setTimeout(then, 0);
    composeInOneTurn("안");
    composition("compositionend", "안");
    vi.runAllTimers();
  }

  it("sends 안 once when Enter comes after the first of xterm's timers", () => {
    composeAroundTimer(() => {
      expect(sent.mock.calls.flat()).toEqual(["안"]);
      key("keydown", enter);
    });

    expect(sent.mock.calls.flat().join("")).toBe("안\r");
  });

  it("sends a digit after 안 when Shift and Enter follow that timer", () => {
    composeAroundTimer(() => {
      imeKey("2");
      replaceText("2", 1, 1);
      key("keydown", { key: "Shift", keyCode: 16, shiftKey: true });
      key("keydown", enter);
    });

    expect(sent.mock.calls.flat()).toEqual(["안", "2", "\r"]);
  });

  it("sends 안 once when a letter comes before all of xterm's timers", () => {
    openTerminal("darwin");
    textarea.value = "older";
    imeKey("ㅇ");
    composeInOneTurn("안");
    composition("compositionend", "안");
    key("keydown", { key: "x", keyCode: 88 });
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["안", "x"]);
  });

  it("leaves a finished syllable to xterm's timer when Cmd follows", () => {
    openTerminal("darwin");
    compose("ㄱ", "그", "글");
    composition("compositionend", "글");
    key("keydown", { key: "Meta", keyCode: 91, metaKey: true });
    expect(sent).not.toHaveBeenCalled();
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["글"]);
  });

  it("sends an open syllable when another app takes the focus, then the next", () => {
    openTerminal("darwin");
    commit("커밋");
    sent.mockClear();
    textarea.setSelectionRange(0, 0);
    compose("ㅎ", "하", "한");
    // No compositionend follows. xterm empties the textarea.
    textarea.dispatchEvent(new FocusEvent("blur"));
    expect(textarea.value).toBe("");
    commit("ㅇ", "안");

    expect(sent.mock.calls.flat()).toEqual(["한", "안"]);
  });

  it("sends a finished syllable once when the focus leaves at the same time", () => {
    openTerminal("darwin");
    compose("ㅎ", "하", "한");
    composition("compositionend", "한");
    textarea.dispatchEvent(new FocusEvent("blur"));
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["한"]);
  });

  /** Over another pane of the window first, as a drag can come. */
  function dragEnter(page = document): void {
    page.body.dispatchEvent(new Event("dragenter", { bubbles: true }));
  }

  // macOS, a file from a window in the background: the focus stays, and the
  // browser does not end the composition by itself.
  it("sends an open syllable when a drag enters, before the dropped path", () => {
    openTerminal("darwin");
    terminal.focus();
    textarea.value = "older";
    compose("ㅎ", "하");
    dragEnter();
    dragEnter();
    expect(sent.mock.calls.flat()).toEqual(["하"]);
    expect(textarea.value).toBe("");
    expect(document.activeElement).toBe(textarea);

    terminal.paste("path");
    commit("ㄴ", "나");
    expect(sent.mock.calls.flat()).toEqual(["하", "path", "나"]);
  });

  it("watches for drags in the window that the terminal has moved to", () => {
    openTerminal("darwin");
    commit("안");
    sent.mockClear();
    const other = document.implementation.createHTMLDocument();
    other.body.append(host);
    terminal.focus();
    compose("ㅎ", "하");
    dragEnter();
    expect(sent).not.toHaveBeenCalled();
    dragEnter(other);
    expect(sent.mock.calls.flat()).toEqual(["하"]);
  });

  it("leaves the focus in another field when a drag enters", () => {
    openTerminal("darwin");
    const field = host.appendChild(document.createElement("input"));
    field.focus();
    // xterm still takes the terminal for composing.
    compose("ㅎ", "하");
    dragEnter();
    expect(document.activeElement).toBe(field);
    expect(sent).not.toHaveBeenCalled();
  });

  // There the focus goes before the drag comes.
  it("leaves an open syllable alone when a drag enters on Linux", () => {
    openTerminal("linux");
    terminal.focus();
    compose("ㅎ", "하");
    dragEnter();
    expect(textarea.value).toBe("하");
    expect(sent).not.toHaveBeenCalled();
  });

  it("leaves the textarea alone when a drag enters without an open syllable", () => {
    openTerminal("darwin");
    terminal.focus();
    commit("한");
    sent.mockClear();
    dragEnter();
    expect(textarea.value).toBe("한");
    expect(sent).not.toHaveBeenCalled();
  });

  // Edit > Paste in the menu bar, and a paste that had to wait. The input method
  // goes on with the syllable after both.
  describe.each([
    {
      name: "the plugin",
      paste: (): void => {
        terminal.paste("pasted");
      },
    },
    {
      name: "the browser",
      paste: (): void => {
        if (textarea.dispatchEvent(pasteEvent("pasted"))) {
          replaceText("pasted", textarea.selectionStart, textarea.selectionEnd);
        }
      },
    },
  ])("when $name pastes", ({ paste }) => {
    beforeEach(() => {
      openTerminal("darwin");
    });

    it("sends a syllable once that goes on after it", () => {
      compose("ㅎ", "하");
      paste();
      expect(textarea.value).toBe("하");

      imeKey("ㄴ", true);
      composition("compositionupdate", "한");
      replaceText("한", 0, 1);
      composition("compositionend", "한");
      vi.runAllTimers();
      expect(sent.mock.calls.flat()).toEqual(["pasted", "한"]);
    });

    it("sends an open syllable when the focus leaves after it", () => {
      compose("ㅎ", "하");
      paste();
      textarea.dispatchEvent(new FocusEvent("blur"));
      expect(sent.mock.calls.flat()).toEqual(["pasted", "하"]);
      expect(textarea.value).toBe("");
    });

    // xterm's timer has not run when the paste comes.
    it("sends a finished syllable before it", () => {
      compose("ㅎ", "하");
      composition("compositionend", "하");
      paste();
      textarea.dispatchEvent(new FocusEvent("blur"));
      vi.runAllTimers();
      expect(sent.mock.calls.flat()).toEqual(["하", "pasted"]);
    });
  });

  it.each([
    { key: "AltGraph", keyCode: 225, platform: "linux" },
    { key: "AudioVolumeUp", keyCode: 175, platform: "win32" },
    { key: "Eisu", keyCode: 0, platform: "darwin" },
    { key: "HangulMode", keyCode: 21, platform: "win32" },
    { key: "KanjiMode", keyCode: 0, platform: "darwin" },
    { key: "NumLock", keyCode: 144, platform: "win32" },
    { key: "Unidentified", keyCode: 252, platform: "win32" },
  ])("sends 글 once when $key arrives while it is open", (init) => {
    openTerminal(init.platform);
    compose("ㄱ", "그");
    key("keydown", { ...init, isComposing: true });
    imeKey("ㄹ", true);
    replaceText("글", 0, 1);
    vi.advanceTimersByTime(0);
    composition("compositionend", "글");
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["글"]);
  });

  // xterm sends the open text at the key, and all of it at the end. On native
  // Wayland no key tells that the composition goes on.
  it("sends all of a composition that goes on after another key", () => {
    openTerminal("linux");
    compose("ㅎ", "하");
    key("keydown", { isComposing: true, key: "F13", keyCode: 124 });
    composition("compositionupdate", "한");
    replaceText("한", 0, 1);
    composition("compositionend", "한");
    vi.runAllTimers();

    expect(sent.mock.calls.flat().at(-1)).toBe("한");
  });

  // A remote desktop can send keys without a name. xterm reads their code.
  it("sends 글 and Enter when an Enter without a name ends it", () => {
    openTerminal("win32");
    compose("ㄱ", "그", "글");
    composition("compositionend", "글");
    key("keydown", { key: "Unidentified", keyCode: 13 });
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["글", "\r"]);
  });

  it("sends nothing when the focus leaves a syllable that Backspace emptied", () => {
    openTerminal("darwin");
    compose("ㅎ", "");
    textarea.dispatchEvent(new FocusEvent("blur"));
    vi.runAllTimers();

    expect(sent).not.toHaveBeenCalled();
  });

  it("counts what is typed as input again after sending a syllable failed", () => {
    openTerminal("darwin");
    const service = privateObject(
        privateObject(terminal, "_core"),
        "coreService",
      ),
      trigger: unknown = Reflect.get(service, "triggerDataEvent");
    compose("ㅎ", "하");
    composition("compositionend", "하");
    Reflect.set(service, "triggerDataEvent", () => {
      throw new Error("failed");
    });
    expect(() => {
      terminal.paste("pasted");
    }).toThrow("failed");
    Reflect.set(service, "triggerDataEvent", trigger);

    // Input of the user clears the selection.
    terminal.write("shown");
    vi.runAllTimers();
    terminal.select(0, 0, "shown".length);
    commit("안");
    expect(sent.mock.calls.flat()).toEqual(["안"]);
    expect(terminal.hasSelection()).toBe(false);
  });

  it("sends only 글 when Cmd alone is pressed before its last letter", () => {
    openTerminal("darwin");
    compose("ㄱ", "그");
    key("keydown", {
      isComposing: true,
      key: "Meta",
      keyCode: 91,
      metaKey: true,
    });
    key("keyup", { isComposing: true, key: "Meta", keyCode: 91 });
    imeKey("ㄹ", true);
    replaceText("글", 0, 1);
    vi.advanceTimersByTime(0);
    composition("compositionend", "글");
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["글"]);
  });

  describe("in screen reader mode", () => {
    // xterm lets the textarea mirror the input line and its cursor.
    beforeEach(() => {
      openTerminal("darwin");
      terminal.options.screenReaderMode = true;
      textarea.value = "git push";
      textarea.setSelectionRange(4, 4);
    });

    it("sends 안녕 composed inside the line and mirrors it there", () => {
      commit("ㅇ", "아", "안");
      commit("ㄴ", "녀", "녕");

      expect(sent.mock.calls.flat()).toEqual(["안", "녕"]);
      expect(textarea.value).toBe("git 안녕push");
      expect(textarea.selectionStart).toBe(6);
    });

    it("sends 안 when the caret moves away and a key follows in the same turn", () => {
      compose("ㅇ", "아", "안");
      composition("compositionend", "안");
      key("keydown", { key: "ArrowLeft", metaKey: true });
      textarea.setSelectionRange(0, 0);
      key("keydown", { key: "Escape", keyCode: 27 });
      vi.runAllTimers();

      // xterm handles Escape at once. The output of Cmd+Left waits for its turn.
      expect(sent.mock.calls.flat()).toEqual(["안", "\x1b", "\x01"]);
    });

    it("sends 。 typed inside the line without a composition", () => {
      insert("。");

      expect(sent.mock.calls.flat()).toEqual(["。"]);
      expect(textarea.value).toBe("git 。push");
    });

    it.each([
      { name: "Cmd+Left", init: { key: "ArrowLeft", metaKey: true } },
      { name: "Cmd+Right", init: { key: "ArrowRight", metaKey: true } },
      { name: "Option+Left", init: { altKey: true, key: "ArrowLeft" } },
      { name: "Option+Right", init: { altKey: true, key: "ArrowRight" } },
    ])("lets the browser move the caret with $name", ({ init }) => {
      const keydown = key("keydown", init);

      expect(sent).toHaveBeenCalledOnce();
      expect(keydown.defaultPrevented).toBe(false);
    });

    it("lets the browser move the caret with Cmd+Left right after a syllable", () => {
      compose("ㄱ", "그", "글");
      composition("compositionend", "글");
      const keydown = key("keydown", { key: "ArrowLeft", metaKey: true });
      expect(keydown.defaultPrevented).toBe(false);
      textarea.setSelectionRange(0, 0);
      vi.runAllTimers();

      expect(sent.mock.calls.flat()).toEqual(["글", "\x01"]);
    });

    it.each(["End", "Home", "PageDown", "PageUp"])(
      "keeps the caret on %s, which only scrolls",
      (name) => {
        const keydown = key("keydown", { key: name });

        expect(sent).not.toHaveBeenCalled();
        expect(keydown.defaultPrevented).toBe(true);
      },
    );
  });

  // No built-in mapping uses these two keys.
  it.each(["ArrowDown", "ArrowUp"])(
    "leaves Cmd+%s, mapped to a text, to the browser only in screen reader mode",
    (name) => {
      openTerminal("darwin", {
        keymappings: [
          {
            action: "sendText",
            actionArg: "sent",
            alt: false,
            ctrl: false,
            key: name,
            meta: true,
            platform: null,
            shift: false,
          },
        ],
      });
      const cancelled = [false, true].map((screenReaderMode) => {
        terminal.options.screenReaderMode = screenReaderMode;
        return key("keydown", { key: name, metaKey: true }).defaultPrevented;
      });

      expect(sent.mock.calls.flat()).toEqual(["sent", "sent"]);
      expect(cancelled).toEqual([true, false]);
    },
  );

  it("discards queued Shift+Enter when disposed before the Linux commit is sent", () => {
    const addon = openTerminal("linux");
    startComposition("동");
    composition("compositionend", "동");
    key("keydown", shiftEnter);
    addon.dispose();
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["동"]);
  });

  it("orders the first Linux commit when the addon loads before open", () => {
    openTerminal("linux", { activateBeforeOpen: true });
    startComposition("동");
    composition("compositionend", "동");
    const keydown = key("keydown", shiftEnter);
    expect(keydown.defaultPrevented).toBe(true);
    vi.runAllTimers();

    expect(sent.mock.calls.flat()).toEqual(["동", "\x1b\r"]);
  });
});

describe("RightClickActionAddon", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setup(
    action: RightClickActionAddon.Action,
    mouseTrackingMode: Terminal["modes"]["mouseTrackingMode"],
  ) {
    const clipboard = {
      readText: vi.fn().mockResolvedValue("clipboard text"),
      writeText: vi.fn().mockResolvedValue(undefined),
    };
    vi.stubGlobal("navigator", { clipboard });
    const terminal = {
      element: document.createElement("div"),
      modes: { mouseTrackingMode },
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue("selected text"),
      clearSelection: vi.fn(),
      paste: vi.fn(),
    };
    const addon = new RightClickActionAddon(() => action);
    // activate takes a full Terminal; the fake supplies only what this addon uses.
    addon.activate(terminal as unknown as Terminal);
    async function rightClick(shiftKey = false) {
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        shiftKey,
      });
      terminal.element.dispatchEvent(event);
      await tick();
      return event;
    }
    return { addon, clipboard, terminal, rightClick };
  }

  it("consumes a right-click without pasting when mouse tracking turns on", async () => {
    const { clipboard, terminal, rightClick } = setup("copyPaste", "none");
    terminal.modes.mouseTrackingMode = "any";
    expect((await rightClick()).defaultPrevented).toBe(true);
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(terminal.paste).not.toHaveBeenCalled();
  });

  it("pastes once on Shift-right-click during mouse tracking", async () => {
    const { terminal, rightClick } = setup("copyPaste", "any");
    const event = await rightClick(true);
    expect(event.defaultPrevented).toBe(true);
    expect(terminal.paste).toHaveBeenCalledExactlyOnceWith("clipboard text");
  });

  it("pastes once on right-click without mouse tracking", async () => {
    const { terminal, rightClick } = setup("copyPaste", "none");
    await rightClick();
    expect(terminal.paste).toHaveBeenCalledExactlyOnceWith("clipboard text");
  });

  it("leaves the xterm selection alone during mouse tracking", async () => {
    const { clipboard, terminal, rightClick } = setup("copyPaste", "any");
    terminal.hasSelection.mockReturnValue(true);
    await rightClick();
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(terminal.clearSelection).not.toHaveBeenCalled();
  });

  it("copies and clears the xterm selection on Shift-right-click", async () => {
    const { clipboard, terminal, rightClick } = setup("copyPaste", "any");
    terminal.hasSelection.mockReturnValue(true);
    await rightClick(true);
    expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith(
      "selected text",
    );
    expect(terminal.clearSelection).toHaveBeenCalledOnce();
    expect(terminal.paste).not.toHaveBeenCalled();
  });

  it("skips the paste action during vt200 mouse tracking", async () => {
    const { clipboard, terminal, rightClick } = setup("paste", "vt200");
    await rightClick();
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(terminal.paste).not.toHaveBeenCalled();
  });

  it("consumes a right-click for the nothing action during mouse tracking", async () => {
    const { clipboard, terminal, rightClick } = setup("nothing", "any");
    expect((await rightClick()).defaultPrevented).toBe(true);
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(terminal.paste).not.toHaveBeenCalled();
  });

  it("preserves the native menu for the default action during mouse tracking", async () => {
    const { clipboard, terminal, rightClick } = setup("default", "any");
    expect((await rightClick()).defaultPrevented).toBe(false);
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(terminal.hasSelection).not.toHaveBeenCalled();
    expect(terminal.getSelection).not.toHaveBeenCalled();
    expect(terminal.clearSelection).not.toHaveBeenCalled();
    expect(terminal.paste).not.toHaveBeenCalled();
  });

  it("removes the contextmenu listener on dispose", async () => {
    const { addon, terminal, rightClick } = setup("paste", "none");
    addon.dispose();
    expect((await rightClick()).defaultPrevented).toBe(false);
    expect(terminal.paste).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// DragAndDropAddon
// ---------------------------------------------------------------------------

describe("DragAndDropAddon", () => {
  const VAULT = "/Users/me/My Vault",
    ESCAPED_VAULT = "/Users/me/My\\ Vault",
    DESKTOP = "/Users/me/Desktop",
    OVER_TYPES = ["dragenter", "dragover"] as const,
    DRAG_TYPES = [...OVER_TYPES, "dragleave", "drop"] as const,
    NOTICE_TIMEOUT = 7,
    // The bed's translator returns the key it is asked for.
    INSERT_PATH = "components.terminal.drag-insert-path",
    NO_PATHS = "notices.drop-no-paths",
    SKIPPED_PATHS = "notices.drop-skipped-paths",
    TYPED_WHILE_WAITING = "notices.drop-typed-while-waiting",
    TEXT = "text/plain",
    URI_LIST = "text/uri-list",
    VSCODE_URI_LIST = "application/vnd.code.uri-list",
    // The class Obsidian 1.14.4 has on the body of its main window while it
    // drags a tab or something out of the vault, and never for a drag that
    // started in another application.
    GRABBING = "is-grabbing",
    // What real pointer drags onto the terminal carried in a Windows 11 guest
    // (VS Code 1.141.0, Edge 155), with the folder the dragged files were in
    // as a path and as VS Code writes it in a URI: lower-case drive letter,
    // encoded colon.
    WINDOWS_FOLDER = "C:\\Users\\janah\\Downloads\\tes-206-dnd",
    VSCODE_FOLDER = "file:///c%3A/Users/janah/Downloads/tes-206-dnd",
    EDGE_FOLDER = "file:///C:/Users/janah/Downloads/tes-206-dnd",
    // The types of a drag out of VS Code's file tree, in the order measured.
    VSCODE_TREE_TYPES = [
      TEXT,
      URI_LIST,
      "resourceurls",
      "codefiles",
      "chromium/x-drag-id",
      "codeeditors",
      VSCODE_URI_LIST,
    ],
    // Those of a link or an image dragged out of a page in Edge.
    EDGE_TYPES = [TEXT, URI_LIST, "text/html", "chromium/x-drag-id"],
    FILE_ON_DISK: DragAndDropStats = {
      isDirectory: () => false,
      isFile: () => true,
    };

  type DragType = (typeof DRAG_TYPES)[number];
  type DiskEntry = "directory" | "file" | "socket";
  type Bed = ReturnType<typeof createBed>;

  interface BedOptions {
    /** `app.dragManager.draggable`: what is dragged out of the vault, if anything. */
    readonly draggable?: unknown;
    /** Private properties of the app, replacing the drag manager made from `draggable`. */
    readonly app?: Readonly<Record<string, unknown>>;
    /** Executable of the profile's shell; zsh by default. */
    readonly executable?: string;
    /** Arguments of the profile's shell; none by default. */
    readonly args?: readonly string[];
    /** Profile of the terminal; an integrated one of the two above by default. */
    readonly profile?: Settings.Profile;
    /** Whether the vault is on the file system. */
    readonly fileSystem?: boolean;
    /** Absolute path of a vault path; under `VAULT` by default. */
    readonly fullPath?: (path: string) => string;
    /** Vault-relative paths the vault does not know. */
    readonly missing?: readonly string[];
    /** The addon of another copy of `emulator-addons.ts`; see `loadAddon`. */
    readonly Addon?: typeof DragAndDropAddon;
    /** The document of the terminal's window; that of the main window by default. */
    readonly document?: Document;
    /** Tells when the terminal has its program; it has it at once by default. */
    readonly attached?: () => PromiseLike<unknown>;
  }

  interface DragInit {
    readonly effectAllowed?: DataTransfer["effectAllowed"];
    readonly files?: readonly File[];
    readonly types?: readonly string[];
    /** The strings of the data transfer, by type. */
    readonly data?: Readonly<Record<string, string>>;
    /** What a `dragleave` enters; `null` outside the window. */
    readonly relatedTarget?: EventTarget | null;
    /** Whether a handler before the terminal's prevents the default. */
    readonly taken?: boolean;
  }

  /** A vault file or folder as the drag manager carries it. */
  function vaultFile(path: string): { readonly path: string } {
    return { path };
  }

  /** The draggable of one vault file. */
  function fileDraggable(path: string): unknown {
    return { file: vaultFile(path), type: "file" };
  }

  /** A file dragged in from the system; `path` is the legacy Electron property. */
  function nativeFile(name: string, path?: string): File {
    return { name, path } as unknown as File;
  }

  /** A drag out of the vault: Obsidian only puts a name or URL in `text/plain`. */
  function vaultDrag(init: DragInit = {}): DragInit {
    return { types: ["text/plain"], ...init };
  }

  /** A drag of files from the system. */
  function nativeDrag(
    files: readonly File[] = [nativeFile("b.png", `${DESKTOP}/b.png`)],
    init: DragInit = {},
  ): DragInit {
    return { files, types: ["Files"], ...init };
  }

  /**
   * A drag of links, which its source describes in `text/uri-list`; a browser
   * writes the link in `text/plain` as well.
   */
  function uriDrag(
    uriList = `file://${DESKTOP}/b.png`,
    init: DragInit = {},
  ): DragInit {
    return {
      data: { [TEXT]: uriList, [URI_LIST]: uriList },
      types: [URI_LIST, TEXT],
      ...init,
    };
  }

  /**
   * A drag out of VS Code, which allows a copy or a move. Its own list holds
   * every dragged item; `text/uri-list`, where it is present, only the first.
   */
  function vscodeDrag(
    types: readonly string[],
    data: Readonly<Record<string, string>>,
  ): DragInit {
    return { data, effectAllowed: "copyMove", types };
  }

  /** A file whose legacy Electron `path` cannot be read. */
  function unreadableFile(name: string): File {
    return Object.defineProperty({ name }, "path", {
      get(): never {
        throw new Error("File.path is gone");
      },
    }) as unknown as File;
  }

  /** A `stat` that is called but has not answered. */
  interface PendingStat {
    /** Answers it; with a file, unless told otherwise. */
    readonly answer: (stats?: DragAndDropStats) => void;
    readonly promise: Promise<DragAndDropStats>;
  }

  // Every `stat` a test left without an answer, for `afterEach` to answer:
  // until it has one, it holds one of the two lookups that all the addons of
  // every copy of `emulator-addons.ts` share, in the tests that follow as
  // well.
  const pendingStats: PendingStat[] = [];

  /** A `stat` that has no answer until the test gives one. */
  function pendingStat(): PendingStat {
    let answer: (stats?: DragAndDropStats) => void = noop;
    const promise = new Promise<DragAndDropStats>((resolve) => {
        answer = (stats = FILE_ON_DISK): void => {
          resolve(stats);
        };
      }),
      pending = { answer, promise };
    pendingStats.push(pending);
    return pending;
  }

  /** Two of them, which is every lookup the addons may have outstanding. */
  function pendingStatsForEverySlot(): readonly PendingStat[] {
    return Array.from({ length: 2 }, pendingStat);
  }

  /** The file URIs of names on the desktop, as a URI list. */
  function desktopUriList(names: readonly string[]): string {
    return names.map((name) => `file://${DESKTOP}/${name}`).join("\r\n");
  }

  /**
   * Loads `emulator-addons.ts` anew: it requires Electron and the file system
   * once, when it loads, so a test that takes one of them away needs a copy
   * of its own. The copy shares the mocks above and the lookups, but not
   * `obsidian`.
   */
  async function loadAddon(): Promise<typeof DragAndDropAddon> {
    vi.resetModules();
    // Imported here, after the test has set what the module can require.
    const { DragAndDropAddon: Addon } =
      await import("../../../src/terminal/emulator-addons.js");
    return Addon;
  }

  /** Sets what is on the disk `stat` looks at; every other path is missing. */
  function onDisk(entries: Readonly<Record<string, DiskEntry>>): void {
    const disk = new Map(Object.entries(entries));
    dragAndDropEnvironment.stat.mockImplementation((path) => {
      const entry = disk.get(path);
      return entry === undefined
        ? Promise.reject(
            Object.assign(new Error(`ENOENT: stat '${path}'`), {
              code: "ENOENT",
            }),
          )
        : Promise.resolve({
            isDirectory: () => entry === "directory",
            isFile: () => entry === "file",
          });
    });
  }

  // Every `terminal.paste` of a test, to check that none pasted nothing.
  const pastes: Mock[] = [],
    // Every addon of a test, disposed after it: one that still waits for the
    // disk then looks nothing more up, and pastes nothing into a later test.
    addons: DragAndDropAddon[] = [],
    // Every element a test has put in the document to take the focus.
    focusables: HTMLElement[] = [],
    // Every pop-out window a test has opened, by the frame that holds it.
    popouts: HTMLIFrameElement[] = [];

  /**
   * A pop-out window: a window of its own, with its own document, timers and
   * focus, next to the main one that the globals `window` and `document`
   * stay. A frame is the second window this environment has.
   *
   * One thing a pop-out of Obsidian has is not here: its own classes. In this
   * environment a node of any window is an instance of the one `Node`, so
   * these tests show nothing about values of another window's classes.
   */
  function popoutWindow(): {
    readonly document: Document;
    /** Closes it, after which its timers never fire. */
    readonly close: () => void;
  } {
    const frame = document.body.appendChild(document.createElement("iframe")),
      { contentDocument } = frame;
    popouts.push(frame);
    if (
      !contentDocument ||
      contentDocument.defaultView === null ||
      contentDocument.defaultView === document.defaultView
    ) {
      throw new Error("no window of its own for the pop-out");
    }
    return {
      close: () => {
        frame.remove();
      },
      document: contentDocument,
    };
  }

  /** The document of a pop-out window (see {@link popoutWindow}). */
  function popoutDocument(): Document {
    return popoutWindow().document;
  }

  /** An element of the window that takes the focus, as the editor of a note does. */
  function focusable(): HTMLElement {
    const input = document.body.appendChild(document.createElement("input"));
    focusables.push(input);
    return input;
  }

  /** Keys of the notices shown so far. */
  function notices(): readonly unknown[] {
    return vi.mocked(notice2).mock.calls.map(([message]) => message());
  }

  /**
   * A terminal as the addon uses it. What is pasted reaches the program as
   * data, as it does in xterm.js, and so does `input`: what the user types,
   * or what the terminal reports by itself. A key that is pressed is told
   * first, then what it sends is data like the rest: that is `press`.
   */
  function fakeTerminal() {
    const listeners = new Set<(data: string) => void>(),
      keys = new Set<() => void>(),
      input = (data: string): void => {
        for (const listener of [...listeners]) {
          listener(data);
        }
      },
      press = (data: string): void => {
        for (const listener of [...keys]) {
          listener();
        }
        input(data);
      },
      focus = vi.fn(),
      paste = vi.fn((data: string): void => {
        input(data);
      }),
      onData = vi.fn((listener: (data: string) => void): IDisposable => {
        listeners.add(listener);
        return {
          dispose: () => {
            listeners.delete(listener);
          },
        };
      }),
      onKey = vi.fn((listener: () => void): IDisposable => {
        keys.add(listener);
        return {
          dispose: () => {
            keys.delete(listener);
          },
        };
      }),
      terminal = { focus, onData, onKey, paste } as unknown as Terminal;
    return { focus, input, keys, listeners, onData, paste, press, terminal };
  }

  /**
   * Activates the addon on the element of a terminal inside a view.
   *
   * @param options - the vault, the profile and the vault drag in flight.
   */
  function createBed(options: BedOptions = {}) {
    const {
        Addon = DragAndDropAddon,
        args = [],
        draggable = null,
        executable = "/bin/zsh",
        // The addon reads no more of an integrated profile than these two.
        profile = {
          ...Settings.Profile.DEFAULTS.integrated,
          args,
          executable,
        },
        fileSystem = true,
        fullPath = (path: string): string => `${VAULT}/${path}`,
        missing = [],
        document: ownerDocument = document,
      } = options,
      // The container of the view, where Obsidian has its own drag handlers.
      view = ownerDocument.createElement("div"),
      element = view.appendChild(ownerDocument.createElement("div")),
      reachedView = vi.fn<(event: Event) => void>(),
      addEventListener = vi.spyOn(element, "addEventListener"),
      removeEventListener = vi.spyOn(element, "removeEventListener"),
      { focus, input, keys, listeners, paste, press, terminal } =
        fakeTerminal(),
      getFullPath = vi.fn(fullPath),
      getAbstractFileByPath = vi.fn((path: string) =>
        missing.includes(path) ? null : vaultFile(path),
      ),
      setAction = vi.fn(),
      dragManager = { draggable, setAction },
      app = {
        ...(options.app ?? { dragManager }),
        vault: {
          adapter: fileSystem
            ? Object.assign(new FileSystemAdapter(), { getFullPath })
            : { getFullPath },
          getAbstractFileByPath,
        },
      } as unknown as App,
      context = {
        app,
        language: { value: { t: vi.fn((key: string) => key) } },
        settings: { value: { noticeTimeout: NOTICE_TIMEOUT } },
      } as unknown as PluginContext,
      addon = new Addon(context, element, profile, options.attached);

    for (const type of DRAG_TYPES) {
      view.addEventListener(type, reachedView);
    }
    pastes.push(paste);
    addons.push(addon);
    addon.activate(terminal);

    return {
      addEventListener,
      addon,
      context,
      dragManager,
      element,
      focus,
      /** What the vault is asked about its files. */
      getAbstractFileByPath,
      getFullPath,
      /** Sends data from the terminal to its program, as typing does. */
      input,
      /** The listeners for a pressed key that are still there. */
      keys,
      /** The listeners for the data of the terminal that are still there. */
      listeners,
      paste,
      /** Presses a key that sends that data. */
      press,
      removeEventListener,
      setAction,
      terminal,
      view,
      /**
       * Dispatches a drag event on the terminal, as the browser does.
       *
       * @param type - type of the event.
       * @param init - its data transfer; `null` leaves it out.
       */
      fire(type: DragType, init: DragInit | null = {}) {
        const event = new Event(type, { bubbles: true, cancelable: true }),
          // A data transfer shows its types during the whole drag, but its
          // files and strings only while the drop is dispatched.
          readable = { now: false },
          getData = vi.fn((format: string) =>
            readable.now ? (init?.data?.[format] ?? "") : "",
          ),
          dataTransfer =
            init === null
              ? null
              : {
                  // A value the addon never sets, to tell when it set none.
                  dropEffect: "move",
                  effectAllowed: init.effectAllowed ?? "all",
                  get files(): readonly File[] {
                    return readable.now ? (init.files ?? []) : [];
                  },
                  getData,
                  types: init.types ?? [],
                };
        Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
        Object.defineProperty(event, "relatedTarget", {
          value: init?.relatedTarget ?? null,
        });
        if (init?.taken ?? false) {
          view.addEventListener(
            type,
            (taken) => {
              taken.preventDefault();
            },
            { capture: true, once: true },
          );
        }
        readable.now = type === "drop";
        element.dispatchEvent(event);
        readable.now = false;
        return {
          dataTransfer,
          event,
          getData,
          /** Whether the event went on to the view's own handlers. */
          reachedView: reachedView.mock.calls.some(([seen]) => seen === event),
        };
      },
    };
  }

  /** Drops on the terminal and waits until the paths are looked up and pasted. */
  async function drop(bed: Bed, init: DragInit | null = {}) {
    const dropped = bed.fire("drop", init);
    await tick();
    return dropped;
  }

  /**
   * Drops a URI list on a terminal of its own, lets the drop's deadline pass
   * and closes the terminal. Nothing of the test holds the addon then: not
   * the beds, nor a mock that was handed one of its listeners.
   *
   * @returns a weak reference to the addon.
   */
  async function lookUpAndClose(): Promise<WeakRef<DragAndDropAddon>> {
    const element = document.createElement("div"),
      context = {
        app: { vault: {} },
        language: { value: { t: (key: string): string => key } },
        settings: { value: { noticeTimeout: NOTICE_TIMEOUT } },
      } as unknown as PluginContext,
      addon = new DragAndDropAddon(context, element),
      listens = (): IDisposable => ({ dispose: noop }),
      terminal = { onData: listens, onKey: listens } as unknown as Terminal,
      event = new Event("drop", { bubbles: true, cancelable: true }),
      uriList = `file://${DESKTOP}/b.png`;
    Object.defineProperty(event, "dataTransfer", {
      value: {
        effectAllowed: "all",
        files: [],
        getData: (type: string): string => (type === URI_LIST ? uriList : ""),
        types: [URI_LIST],
      },
    });
    addon.activate(terminal);
    element.dispatchEvent(event);
    await vi.advanceTimersByTimeAsync(2000);
    addon.dispose();
    return new WeakRef(addon);
  }

  /** Collects every object that nothing reaches, as V8 does when it must. */
  function collectGarbage(): void {
    // V8 gives a script `gc` in a context made after it is told to.
    setFlagsFromString("--expose-gc");
    const gc: unknown = runInNewContext("gc");
    if (!isCallable(gc)) {
      throw new Error("V8 gave no gc");
    }
    gc();
    gc();
  }

  /** Narrows to a function that takes nothing. */
  function isCallable(value: unknown): value is () => void {
    return typeof value === "function";
  }

  /**
   * The lookup slots taken, as every copy of `emulator-addons.ts` counts them
   * on the main window. There are none before the first lookup.
   */
  function lookupsTaken(): number {
    const slots: unknown = Reflect.get(
        self,
        Symbol.for("obsidian-terminal.dropped-path-lookups.v1"),
      ),
      taken: unknown =
        typeof slots === "object" && slots !== null
          ? Reflect.get(slots, "taken")
          : 0;
    if (typeof taken !== "number") {
      throw new Error("no count of the lookup slots");
    }
    return taken;
  }

  /** One drag of each kind the terminal takes: name, bed, data transfer. */
  const TAKEN_DRAGS: readonly (readonly [string, BedOptions, DragInit])[] = [
    [
      "a vault file",
      { draggable: fileDraggable("Assets/photo.png") },
      vaultDrag(),
    ],
    ["files from the system", {}, nativeDrag()],
    ["a URI list", {}, uriDrag()],
    [
      // All an editor tab of VS Code has.
      "a URI list of VS Code's kind",
      {},
      {
        data: { [VSCODE_URI_LIST]: `file://${DESKTOP}/b.png` },
        types: [VSCODE_URI_LIST],
      },
    ],
  ];

  beforeEach(() => {
    dragAndDropEnvironment.platform = "darwin";
    onDisk({});
    // Paths that are left out are reported at these levels.
    vi.spyOn(console, "debug").mockImplementation(noop);
    vi.spyOn(console, "warn").mockImplementation(noop);
  });

  afterEach(async () => {
    for (const paste of pastes.splice(0)) {
      expect(paste).not.toHaveBeenCalledWith("");
    }
    // Nothing of this test may be left in the lookups the addons share: its
    // addons stop looking up, and each `stat` without an answer gets one.
    for (const addon of addons.splice(0)) {
      addon.dispose();
    }
    for (const pending of pendingStats.splice(0)) {
      pending.answer();
    }
    // `tick` needs the real `setImmediate`.
    vi.useRealTimers();
    await tick();
    document.body.classList.remove(GRABBING);
    for (const element of focusables.splice(0)) {
      element.blur();
      element.remove();
    }
    for (const frame of popouts.splice(0)) {
      frame.remove();
    }
    dragAndDropEnvironment.electron = true;
    dragAndDropEnvironment.fileSystem = true;
    dragAndDropEnvironment.platform = null;
    dragAndDropEnvironment.webUtils = void 0;
    dragAndDropEnvironment.stat.mockReset();
    vi.mocked(notice2).mockClear();
    vi.restoreAllMocks();
  });

  // === Listeners and disposal ===

  it("listens for every drag event as soon as it is activated", () => {
    const bed = createBed();

    expect(
      new Set(bed.addEventListener.mock.calls.map(([type]) => type)),
    ).toEqual(new Set(DRAG_TYPES));
  });

  it("takes a drop that comes right after it is activated", async () => {
    const bed = createBed();

    await drop(bed, nativeDrag());

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
  });

  // === A drop before the terminal has its program ===

  // The terminal takes drags from the moment it shows, with its restored
  // history, and its program starts after that. What is pasted in between
  // reaches no program, and the terminal keeps none of it.
  describe("before the terminal has its program", () => {
    /** The program of a terminal, which starts or fails when the test says. */
    function pendingProgram() {
      let start: () => void = noop,
        fail: () => void = noop;
      const program = new Promise<void>((resolve, reject) => {
        start = resolve;
        fail = (): void => {
          reject(new Error("the program did not start"));
        };
      });
      return { attached: vi.fn(async () => program), fail, start };
    }

    it.each(TAKEN_DRAGS)(
      "holds %s until the terminal has it",
      async (_name, options, init) => {
        onDisk({ [`${DESKTOP}/b.png`]: "file" });
        const program = pendingProgram(),
          bed = createBed({ ...options, attached: program.attached });

        await drop(bed, init);

        expect(bed.paste).not.toHaveBeenCalled();
        expect(bed.focus).not.toHaveBeenCalled();
        expect(notices()).toEqual([]);

        program.start();
        await tick();

        expect(bed.paste).toHaveBeenCalledOnce();
        expect(bed.focus).toHaveBeenCalledOnce();
        expect(notices()).toEqual([]);
      },
    );

    it("pastes the drops it held in the order they came", async () => {
      const program = pendingProgram(),
        bed = createBed({ attached: program.attached });

      await drop(bed, nativeDrag([nativeFile("a.png", `${DESKTOP}/a.png`)]));
      await drop(bed, nativeDrag([nativeFile("b.png", `${DESKTOP}/b.png`)]));
      program.start();
      await tick();

      expect(bed.paste.mock.calls).toEqual([
        [`${DESKTOP}/a.png `],
        [`${DESKTOP}/b.png `],
      ]);
    });

    // The view says that the program did not start: that is none of the
    // drop's, which has nothing to add to it.
    it("discards a drop when the program did not start", async () => {
      const program = pendingProgram(),
        error = vi.spyOn(console, "error").mockImplementation(noop),
        bed = createBed({ attached: program.attached });

      await drop(bed, nativeDrag());
      program.fail();
      await tick();

      expect(bed.paste).not.toHaveBeenCalled();
      expect(bed.focus).not.toHaveBeenCalled();
      expect(notices()).toEqual([]);
      expect(error).not.toHaveBeenCalled();
    });

    it("takes the next drop once a terminal has its program after all", async () => {
      const attached = vi
          .fn<() => Promise<void>>()
          .mockRejectedValueOnce(new Error("the program did not start"))
          .mockResolvedValue(),
        bed = createBed({ attached });

      await drop(bed, nativeDrag([nativeFile("a.png", `${DESKTOP}/a.png`)]));
      await drop(bed, nativeDrag([nativeFile("b.png", `${DESKTOP}/b.png`)]));

      expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    });

    // What is typed before the program is there reaches nothing either, but
    // it shows that the user has gone on: the drop is not pasted behind it.
    it("does not paste a drop it held after the user typed", async () => {
      const program = pendingProgram(),
        bed = createBed({ attached: program.attached });

      await drop(bed, nativeDrag());
      bed.input("l");
      program.start();
      await tick();

      expect(bed.paste).not.toHaveBeenCalled();
      expect(notices()).toEqual([TYPED_WHILE_WAITING]);
    });

    it("pastes nothing when it is disposed before the terminal has its program", async () => {
      const program = pendingProgram(),
        bed = createBed({ attached: program.attached });

      await drop(bed, nativeDrag());
      bed.addon.dispose();
      program.start();
      await tick();

      expect(bed.paste).not.toHaveBeenCalled();
      expect(notices()).toEqual([]);
    });

    it("asks for the program at the drop, not when it is made or activated", async () => {
      const attached = vi.fn(async () => Promise.resolve()),
        bed = createBed({ attached });

      expect(attached).not.toHaveBeenCalled();

      await drop(bed, nativeDrag());

      expect(attached).toHaveBeenCalled();
      expect(bed.paste).toHaveBeenCalledOnce();
    });

    // Before the drop, so that the drop finds the answer there; and once, as
    // a drag is over the terminal many times before it is dropped.
    it("asks for the program at the first drag over the terminal, and at no later one", () => {
      const program = pendingProgram(),
        bed = createBed({ attached: program.attached });

      for (const type of [...OVER_TYPES, ...OVER_TYPES]) {
        bed.fire(type, nativeDrag());
      }

      expect(program.attached).toHaveBeenCalledOnce();
    });
  });

  it.each(DRAG_TYPES)("leaves %s untouched after dispose", async (type) => {
    const bed = createBed();

    bed.addon.dispose();
    const fired = bed.fire(type, nativeDrag());
    await tick();

    expect(fired.event.defaultPrevented).toBe(false);
    expect(fired.reachedView).toBe(true);
    expect(fired.dataTransfer?.dropEffect).toBe("move");
    expect(bed.paste).not.toHaveBeenCalled();
  });

  it("pastes nothing for a drop after dispose", async () => {
    const bed = createBed();

    await drop(bed, nativeDrag());
    bed.addon.dispose();
    await drop(bed, nativeDrag());

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
  });

  it("pastes nothing when disposed while dropped files are looked up", async () => {
    const getPathForFile = vi.fn(() => `${DESKTOP}/b.png`),
      bed = createBed();
    dragAndDropEnvironment.webUtils = { getPathForFile };

    bed.fire("drop", nativeDrag());
    bed.addon.dispose();
    await tick();

    expect(bed.paste).not.toHaveBeenCalled();
    expect(bed.focus).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
    // The files of a drop whose terminal is gone are not even asked for a path.
    expect(getPathForFile).not.toHaveBeenCalled();
  });

  it("pastes nothing when disposed while a URI list is checked on disk", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed();

    await drop(bed, uriDrag());
    bed.addon.dispose();
    stat.answer();
    await tick();

    expect(dragAndDropEnvironment.stat).toHaveBeenCalledOnce();
    expect(bed.paste).not.toHaveBeenCalled();
    expect(bed.focus).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
  });

  it("looks nothing up for a drop that waits behind another when disposed", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed();

    await drop(bed, uriDrag());
    await drop(bed, uriDrag(`file://${DESKTOP}/c.png`));
    bed.addon.dispose();
    stat.answer();
    await tick();

    expect(dragAndDropEnvironment.stat.mock.calls).toEqual([
      [`${DESKTOP}/b.png`],
    ]);
    expect(bed.paste).not.toHaveBeenCalled();
  });

  // A paste can set off a callback that closes the terminal.
  it.each<readonly [string, string, string, readonly string[], string]>([
    [
      // Each path is a paste of its own there, and the second is not pasted.
      "the first of two pastes on Windows",
      "win32",
      "cmd.exe",
      ["C:\\Users\\me\\a.png", "C:\\Users\\me\\b.png"],
      "C:\\Users\\me\\a.png ",
    ],
    [
      "the one paste of two paths",
      "darwin",
      "/bin/zsh",
      [`${DESKTOP}/a.png`, `${DESKTOP}/b.png`],
      `${DESKTOP}/a.png ${DESKTOP}/b.png `,
    ],
    [
      "the paste of the only path",
      "darwin",
      "/bin/zsh",
      [`${DESKTOP}/a.png`],
      `${DESKTOP}/a.png `,
    ],
  ])(
    "stops when %s disposes the addon, without focusing the terminal",
    async (_name, platform, executable, paths, pasted) => {
      dragAndDropEnvironment.platform = platform;
      const bed = createBed({ executable });
      bed.paste.mockImplementationOnce(() => {
        bed.addon.dispose();
      });

      await drop(
        bed,
        nativeDrag(paths.map((path) => nativeFile("dropped.png", path))),
      );

      expect(bed.paste.mock.calls).toEqual([[pasted]]);
      expect(bed.focus).not.toHaveBeenCalled();
      expect(notices()).toEqual([]);
    },
  );

  it("removes every listener it added on dispose", () => {
    const bed = createBed();

    bed.addon.dispose();

    expect(
      bed.removeEventListener.mock.calls.map(([type, listener]) => [
        type,
        listener,
      ]),
    ).toEqual(
      expect.arrayContaining(
        bed.addEventListener.mock.calls.map(([type, listener]) => [
          type,
          listener,
        ]),
      ),
    );
    expect(bed.removeEventListener).toHaveBeenCalledTimes(DRAG_TYPES.length);
  });

  it("pastes into the terminal of its last activation only", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed(),
      { focus, paste, terminal } = fakeTerminal();
    pastes.push(paste);

    // A drop that is still looked up on disk when the terminal is replaced
    // belongs to neither terminal by the time it has its answer.
    await drop(bed, uriDrag());
    bed.addon.activate(terminal);
    stat.answer();
    await tick();

    expect(bed.paste).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);

    bed.dragManager.draggable = fileDraggable("a.png");
    bed.fire("dragover", vaultDrag());
    await drop(bed, vaultDrag());

    expect(bed.paste).not.toHaveBeenCalled();
    expect(bed.focus).not.toHaveBeenCalled();
    expect(paste.mock.calls).toEqual([[`${ESCAPED_VAULT}/a.png `]]);
    expect(focus).toHaveBeenCalledOnce();
    // One `dragover` listener is left, not two.
    expect(bed.setAction).toHaveBeenCalledOnce();
    expect(bed.removeEventListener).toHaveBeenCalledTimes(DRAG_TYPES.length);
  });

  it("shows no notice for a drop without a path that is looked up when the terminal is replaced", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed();

    await drop(bed, uriDrag());
    bed.addon.activate(bed.terminal);
    stat.answer({ isDirectory: () => false, isFile: () => false });
    await tick();

    expect(bed.paste).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
  });

  it("looks nothing up for a drop that waits behind another when the terminal is replaced", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed();

    await drop(bed, uriDrag());
    await drop(bed, uriDrag(`file://${DESKTOP}/c.png`));
    bed.addon.activate(bed.terminal);
    stat.answer();
    await tick();

    expect(dragAndDropEnvironment.stat.mock.calls).toEqual([
      [`${DESKTOP}/b.png`],
    ]);
    expect(bed.paste).not.toHaveBeenCalled();
    expect(bed.focus).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
  });

  it.each(DRAG_TYPES)(
    "leaves %s untouched when activated after dispose",
    async (type) => {
      const bed = createBed();

      bed.addon.dispose();
      bed.addEventListener.mockClear();
      bed.addon.activate(bed.terminal);
      const fired = bed.fire(type, nativeDrag());
      await tick();

      expect(bed.addEventListener).not.toHaveBeenCalled();
      expect(fired.event.defaultPrevented).toBe(false);
      expect(fired.reachedView).toBe(true);
      expect(bed.paste).not.toHaveBeenCalled();
    },
  );

  it("logs a failed drop instead of leaving a rejection unhandled", async () => {
    const failure = new Error("terminal is gone"),
      error = vi.spyOn(console, "error").mockImplementation(noop),
      bed = createBed();
    bed.paste.mockImplementation(() => {
      throw failure;
    });

    await drop(bed, nativeDrag());

    expect(error).toHaveBeenCalledExactlyOnceWith(failure);
  });

  // === Drags that are not for the terminal ===

  describe.each<readonly [string, DragInit | null]>([
    ["a text selection", { types: ["text/plain", "text/html"] }],
    // Obsidian drags a tab with an empty `text/plain` and no draggable.
    ["a tab header", { types: ["text/plain"] }],
    ["an empty data transfer", {}],
    ["no data transfer", null],
  ])("with %s dragged", (_name, init) => {
    it.each(DRAG_TYPES)("leaves %s untouched", async (type) => {
      const bed = createBed(),
        fired = bed.fire(type, init);
      await tick();

      expect(fired.event.defaultPrevented).toBe(false);
      expect(fired.reachedView).toBe(true);
      expect(fired.dataTransfer?.dropEffect ?? "move").toBe("move");
      expect(fired.getData).not.toHaveBeenCalled();
      expect(bed.paste).not.toHaveBeenCalled();
      expect(bed.focus).not.toHaveBeenCalled();
      expect(bed.setAction).not.toHaveBeenCalled();
      expect(notices()).toEqual([]);
    });
  });

  // While Obsidian drags a tab, the body of its main window has the class
  // `is-grabbing`. A tab grabbed by an image in its header (the icon of a web
  // page) carries what Chromium adds for the image as well, so nothing but
  // that class tells it from a drag out of another application.
  describe.each<readonly [string, DragInit, readonly string[]]>([
    [
      "the image as a file and a URI",
      {
        data: { [TEXT]: "", [URI_LIST]: "https://example.com/favicon.ico" },
        files: [nativeFile("favicon.ico", "")],
        types: [TEXT, URI_LIST, "text/html", "Files"],
      },
      [],
    ],
    [
      "the image as a URI",
      {
        data: { [TEXT]: "", [URI_LIST]: `file://${DESKTOP}/b.png` },
        types: [TEXT, URI_LIST],
      },
      [`${DESKTOP}/b.png `],
    ],
    [
      "a list of VS Code's kind",
      {
        data: { [TEXT]: "", [VSCODE_URI_LIST]: `file://${DESKTOP}/b.png` },
        types: [TEXT, VSCODE_URI_LIST],
      },
      [`${DESKTOP}/b.png `],
    ],
  ])("with a drag that carries %s", (_name, init, pasted) => {
    it.each(DRAG_TYPES)(
      "leaves %s untouched while Obsidian drags a tab",
      async (type) => {
        document.body.classList.add(GRABBING);
        onDisk({ [`${DESKTOP}/b.png`]: "file" });
        const bed = createBed(),
          fired = bed.fire(type, init);
        await tick();

        expect(fired.event.defaultPrevented).toBe(false);
        expect(fired.reachedView).toBe(true);
        expect(fired.dataTransfer?.dropEffect).toBe("move");
        expect(fired.getData).not.toHaveBeenCalled();
        expect(dragAndDropEnvironment.stat).not.toHaveBeenCalled();
        expect(bed.paste).not.toHaveBeenCalled();
        expect(bed.focus).not.toHaveBeenCalled();
        expect(bed.setAction).not.toHaveBeenCalled();
        expect(notices()).toEqual([]);
      },
    );

    it.each(OVER_TYPES)(
      "accepts %s of the same drag out of another application",
      (type) => {
        const bed = createBed(),
          over = bed.fire(type, init);

        expect(over.event.defaultPrevented).toBe(true);
        expect(over.dataTransfer?.dropEffect).toBe("copy");
      },
    );

    it("takes the drop of the same drag out of another application", async () => {
      onDisk({ [`${DESKTOP}/b.png`]: "file" });
      const bed = createBed(),
        dropped = await drop(bed, init);

      expect(dropped.event.defaultPrevented).toBe(true);
      expect(dropped.reachedView).toBe(false);
      expect(bed.paste.mock.calls).toEqual(pasted.map((text) => [text]));
      expect(notices()).toEqual(pasted.length > 0 ? [] : [NO_PATHS]);
    });
  });

  it("pastes files from another application that come with an empty text/plain", async () => {
    const bed = createBed(),
      dropped = await drop(
        bed,
        nativeDrag([nativeFile("b.png", `${DESKTOP}/b.png`)], {
          data: { [TEXT]: "" },
          types: [TEXT, "Files"],
        }),
      );

    expect(dropped.event.defaultPrevented).toBe(true);
    expect(dropped.getData).not.toHaveBeenCalled();
    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([]);
  });

  // Obsidian's drag manager sets the class for its own drags as well.
  it("still takes a vault drag, which Obsidian marks as it marks a tab", async () => {
    document.body.classList.add(GRABBING);
    const bed = createBed({ draggable: fileDraggable("Assets/photo.png") }),
      over = bed.fire("dragover", vaultDrag()),
      dropped = await drop(bed, vaultDrag());

    expect(over.event.defaultPrevented).toBe(true);
    expect(over.dataTransfer?.dropEffect).toBe("copy");
    expect(bed.setAction).toHaveBeenCalledExactlyOnceWith(INSERT_PATH);
    expect(dropped.event.defaultPrevented).toBe(true);
    expect(bed.paste.mock.calls).toEqual([
      [`${ESCAPED_VAULT}/Assets/photo.png `],
    ]);
  });

  describe("in a pop-out window", () => {
    // Obsidian marks a drag on the body of its main window only.
    it.each(DRAG_TYPES)(
      "leaves %s untouched while Obsidian drags a tab",
      async (type) => {
        document.body.classList.add(GRABBING);
        const bed = createBed({ document: popoutDocument() }),
          fired = bed.fire(type, nativeDrag());
        await tick();

        expect(fired.event.defaultPrevented).toBe(false);
        expect(fired.reachedView).toBe(true);
        expect(bed.paste).not.toHaveBeenCalled();
        expect(notices()).toEqual([]);
      },
    );

    it("takes a drop out of another application", async () => {
      const popout = popoutDocument(),
        bed = createBed({ document: popout });
      // Not where Obsidian marks a drag, so not read.
      popout.body.classList.add(GRABBING);

      await drop(bed, nativeDrag());

      expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    });
  });

  // === Accepting and refusing a drag ===

  // A drag stays over the terminal for as long as the user holds it there,
  // and the event comes many times a second.
  describe("with a thousand vault files dragged", () => {
    const files = Array.from({ length: 1000 }, (_value, index) =>
      vaultFile(`Notes/${String(index)}.md`),
    );

    it.each(OVER_TYPES)(
      "asks the vault on %s about no file after the first it can insert",
      (type) => {
        const bed = createBed({ draggable: { files, type: "files" } }),
          over = bed.fire(type, vaultDrag());

        expect(over.dataTransfer?.dropEffect).toBe("copy");
        expect(bed.getAbstractFileByPath.mock.calls).toEqual([["Notes/0.md"]]);
        expect(bed.getFullPath.mock.calls).toEqual([["Notes/0.md"]]);
      },
    );

    it("goes on past the files it cannot insert to the first it can", () => {
      const bed = createBed({
          draggable: {
            files: [vaultFile("gone.md"), vaultFile("a\tb.md"), ...files],
            type: "files",
          },
          missing: ["gone.md"],
        }),
        over = bed.fire("dragover", vaultDrag());

      expect(over.dataTransfer?.dropEffect).toBe("copy");
      expect(bed.getAbstractFileByPath.mock.calls).toEqual([
        ["gone.md"],
        ["a\tb.md"],
        ["Notes/0.md"],
      ]);
      // No path is made for a file the vault does not know.
      expect(bed.getFullPath.mock.calls).toEqual([["a\tb.md"], ["Notes/0.md"]]);
    });

    it("still pastes every one of them on the drop", async () => {
      const bed = createBed({ draggable: { files, type: "files" } });

      await drop(bed, vaultDrag());

      expect(bed.paste).toHaveBeenCalledOnce();
      expect(bed.getFullPath).toHaveBeenCalledTimes(files.length);
      expect(notices()).toEqual([]);
    });
  });

  describe.each(TAKEN_DRAGS)("with %s dragged", (_name, options, init) => {
    it.each(OVER_TYPES)("accepts the drag as a copy on %s", (type) => {
      const bed = createBed(options),
        over = bed.fire(type, init);

      expect(over.event.defaultPrevented).toBe(true);
      expect(over.dataTransfer?.dropEffect).toBe("copy");
      expect(bed.paste).not.toHaveBeenCalled();
    });

    // Obsidian moves its drag ghost from window-level `dragover` listeners.
    it.each(OVER_TYPES)("lets %s go on to the view and the window", (type) => {
      const bed = createBed(options),
        over = bed.fire(type, init);

      expect(over.reachedView).toBe(true);
    });

    it.each(OVER_TYPES)(
      "leaves %s alone when another handler has answered it",
      (type) => {
        const bed = createBed(options),
          over = bed.fire(type, { ...init, taken: true });

        expect(over.dataTransfer?.dropEffect).toBe("move");
        expect(over.reachedView).toBe(true);
        expect(bed.setAction).not.toHaveBeenCalled();
      },
    );

    it.each<readonly [DataTransfer["effectAllowed"], string]>([
      ["all", "copy"],
      ["copy", "copy"],
      ["copyLink", "copy"],
      ["copyMove", "copy"],
      ["uninitialized", "copy"],
      ["link", "link"],
      ["linkMove", "link"],
      // Never a move: a file manager may delete the source after one.
      ["move", "none"],
      ["none", "none"],
    ])(
      "answers a source allowing %s with the drop effect %s",
      (effectAllowed, dropEffect) => {
        const bed = createBed(options),
          over = bed.fire("dragover", { ...init, effectAllowed });

        expect(over.event.defaultPrevented).toBe(true);
        expect(over.dataTransfer?.dropEffect).toBe(dropEffect);
        expect(over.reachedView).toBe(true);
      },
    );

    it("leaves a drop alone when another handler took it", async () => {
      onDisk({ [`${DESKTOP}/b.png`]: "file" });
      const bed = createBed(options),
        dropped = await drop(bed, { ...init, taken: true });

      expect(dropped.reachedView).toBe(true);
      expect(dropped.getData).not.toHaveBeenCalled();
      expect(bed.paste).not.toHaveBeenCalled();
      expect(bed.focus).not.toHaveBeenCalled();
      expect(notices()).toEqual([]);
    });

    it("pastes on drop and keeps the drop from the view", async () => {
      onDisk({ [`${DESKTOP}/b.png`]: "file" });
      const bed = createBed(options),
        dropped = await drop(bed, init);

      expect(bed.paste).toHaveBeenCalledOnce();
      expect(dropped.event.defaultPrevented).toBe(true);
      expect(dropped.reachedView).toBe(false);
    });

    it("focuses the terminal once after a drop", async () => {
      onDisk({ [`${DESKTOP}/b.png`]: "file" });
      const bed = createBed(options);

      await drop(bed, init);

      expect(bed.focus).toHaveBeenCalledOnce();
    });

    it("shows no notice when everything dropped is inserted", async () => {
      onDisk({ [`${DESKTOP}/b.png`]: "file" });
      const bed = createBed(options);

      await drop(bed, init);

      expect(notices()).toEqual([]);
    });
  });

  // === Label on Obsidian's drag ghost ===

  it.each(OVER_TYPES)(
    "labels Obsidian's drag ghost on %s of a vault file",
    (type) => {
      const bed = createBed({ draggable: fileDraggable("Assets/photo.png") });

      bed.fire(type, vaultDrag());

      expect(bed.setAction).toHaveBeenCalledExactlyOnceWith(INSERT_PATH);
      expect(bed.setAction.mock.contexts).toEqual([bed.dragManager]);
    },
  );

  // In a pop-out window Obsidian does not clear the label itself.
  describe.each<readonly [string, BedOptions, DragInit]>([
    [
      "a vault drag without a path",
      { draggable: { file: null, linktext: "Missing", type: "link" } },
      vaultDrag(),
    ],
    [
      "a vault file from a source that only allows a move",
      { draggable: fileDraggable("Assets/photo.png") },
      vaultDrag({ effectAllowed: "move" }),
    ],
  ])("with %s dragged", (_name, options, init) => {
    it.each(OVER_TYPES)("takes the label off the drag ghost on %s", (type) => {
      const bed = createBed(options);

      bed.fire(type, init);

      expect(bed.setAction).toHaveBeenCalledExactlyOnceWith(null);
      expect(bed.setAction.mock.contexts).toEqual([bed.dragManager]);
    });
  });

  it.each<readonly [string, DragInit]>([
    ["files from the system", nativeDrag()],
    ["a URI list", uriDrag()],
  ])("leaves the drag ghost alone for %s", (_name, init) => {
    const bed = createBed();

    for (const type of [...OVER_TYPES, "dragleave"] as const) {
      bed.fire(type, init);
    }

    expect(bed.setAction).not.toHaveBeenCalled();
  });

  it.each<readonly [string, (bed: Bed) => EventTarget | null]>([
    ["the window", (): null => null],
    ["the view around the terminal", (bed): EventTarget => bed.view],
  ])(
    "takes the label off the drag ghost when a vault drag leaves for %s",
    (_name, entered) => {
      const bed = createBed({ draggable: fileDraggable("Assets/photo.png") });

      bed.fire("dragover", vaultDrag());
      bed.setAction.mockClear();
      const left = bed.fire(
        "dragleave",
        vaultDrag({ relatedTarget: entered(bed) }),
      );

      expect(bed.setAction).toHaveBeenCalledExactlyOnceWith(null);
      expect(bed.setAction.mock.contexts).toEqual([bed.dragManager]);
      expect(left.event.defaultPrevented).toBe(false);
      expect(left.reachedView).toBe(true);
    },
  );

  it.each<readonly [string, (bed: Bed) => EventTarget]>([
    ["the terminal itself", (bed): EventTarget => bed.element],
    [
      "an element inside it",
      (bed): EventTarget =>
        bed.element
          .appendChild(document.createElement("div"))
          .appendChild(document.createElement("canvas")),
    ],
  ])("keeps the label while a vault drag moves on to %s", (_name, entered) => {
    const bed = createBed({ draggable: fileDraggable("Assets/photo.png") });

    bed.fire("dragover", vaultDrag());
    bed.fire("dragleave", vaultDrag({ relatedTarget: entered(bed) }));

    expect(bed.setAction.mock.calls).toEqual([[INSERT_PATH]]);
  });

  it("leaves the drag ghost alone when a vault drag leaves after dispose", () => {
    const bed = createBed({ draggable: fileDraggable("Assets/photo.png") });

    bed.addon.dispose();
    bed.fire("dragleave", vaultDrag());

    expect(bed.setAction).not.toHaveBeenCalled();
  });

  describe.each<readonly [string, Readonly<Record<string, unknown>>]>([
    ["no setAction", {}],
    ["a setAction that is not a function", { setAction: "Insert path" }],
    [
      "a setAction that throws",
      {
        setAction: (): never => {
          throw new Error("no drag ghost");
        },
      },
    ],
  ])("with a drag manager with %s", (_name, labelling) => {
    const app = {
      dragManager: {
        draggable: fileDraggable("Assets/photo.png"),
        ...labelling,
      },
    };

    it("still accepts a vault file", () => {
      const bed = createBed({ app }),
        over = bed.fire("dragover", vaultDrag());

      expect(over.event.defaultPrevented).toBe(true);
      expect(over.dataTransfer?.dropEffect).toBe("copy");
      expect(over.reachedView).toBe(true);
    });

    it("still pastes a dropped vault file", async () => {
      const bed = createBed({ app });

      bed.fire("dragover", vaultDrag());
      bed.fire("dragleave", vaultDrag());
      await drop(bed, vaultDrag());

      expect(bed.paste.mock.calls).toEqual([
        [`${ESCAPED_VAULT}/Assets/photo.png `],
      ]);
    });

    it("still refuses a vault file from a source that only allows a move", () => {
      const bed = createBed({ app }),
        over = bed.fire("dragover", vaultDrag({ effectAllowed: "move" }));

      expect(over.event.defaultPrevented).toBe(true);
      expect(over.dataTransfer?.dropEffect).toBe("none");
    });
  });

  // === Vault drags ===

  it.each<readonly [string, unknown, readonly string[]]>([
    [
      "a file",
      { file: vaultFile("Assets/photo 1.png"), type: "file" },
      ["Assets/photo\\ 1.png"],
    ],
    ["a folder", { file: vaultFile("Assets"), type: "folder" }, ["Assets"]],
    [
      "a multi-selection in drag order, without duplicates",
      {
        files: [
          vaultFile("b.png"),
          vaultFile("Notes/a.md"),
          vaultFile("b.png"),
          vaultFile("Assets"),
        ],
        type: "files",
      },
      ["b.png", "Notes/a.md", "Assets"],
    ],
    [
      "the target of a resolved link",
      {
        file: vaultFile("Assets/photo.png"),
        linktext: "photo.png",
        sourcePath: "Notes/a.md",
        type: "link",
      },
      ["Assets/photo.png"],
    ],
    [
      "the files and folders among bookmarks",
      {
        items: [
          { item: { path: "Notes/a.md", type: "file" } },
          { item: { items: [], title: "Group", type: "group" } },
          { item: { path: "Assets", type: "folder" } },
          { item: { query: "tag:#todo", type: "search" } },
        ],
        type: "bookmarks",
      },
      ["Notes/a.md", "Assets"],
    ],
    [
      "the note of a Bases card",
      { entry: { file: vaultFile("Notes/card.md") }, type: "kanban-card" },
      ["Notes/card.md"],
    ],
  ])(
    "pastes %s dropped out of the vault, in one paste",
    async (_name, draggable, expected) => {
      const bed = createBed({ draggable });

      await drop(bed, vaultDrag());

      expect(bed.paste.mock.calls).toEqual([
        [expected.map((path) => `${ESCAPED_VAULT}/${path} `).join("")],
      ]);
    },
  );

  it("keeps the extension of a note, which the dragged URL lacks", async () => {
    const bed = createBed({ draggable: fileDraggable("Notes/My note.md") }),
      dropped = await drop(
        bed,
        vaultDrag({
          data: {
            [URI_LIST]:
              "obsidian://open?vault=My%20Vault&file=Notes%2FMy%20note",
          },
          types: [TEXT, URI_LIST],
        }),
      );

    expect(bed.paste.mock.calls).toEqual([
      [`${ESCAPED_VAULT}/Notes/My\\ note.md `],
    ]);
    expect(dropped.getData).not.toHaveBeenCalled();
  });

  it("reads the vault drag while the drop is dispatched", async () => {
    const bed = createBed({ draggable: fileDraggable("a.png") });

    bed.fire("drop", vaultDrag());
    // Obsidian clears the draggable in a timer right after the drop.
    bed.dragManager.draggable = null;
    await tick();

    expect(bed.paste.mock.calls).toEqual([[`${ESCAPED_VAULT}/a.png `]]);
  });

  it("reads the drag in flight at each event", async () => {
    const bed = createBed();

    bed.dragManager.draggable = fileDraggable("a.png");
    await drop(bed, vaultDrag());
    bed.dragManager.draggable = null;
    await drop(bed, vaultDrag());

    expect(bed.paste.mock.calls).toEqual([[`${ESCAPED_VAULT}/a.png `]]);
  });

  it("pastes only the vault paths of a vault drag that also carries files", async () => {
    const getPathForFile = vi.fn(() => `${DESKTOP}/b.png`),
      bed = createBed({ draggable: fileDraggable("Assets/photo.png") });
    dragAndDropEnvironment.webUtils = { getPathForFile };

    await drop(bed, nativeDrag());

    expect(bed.paste.mock.calls).toEqual([
      [`${ESCAPED_VAULT}/Assets/photo.png `],
    ]);
    expect(getPathForFile).not.toHaveBeenCalled();
  });

  it("pastes only the vault path of an embedded image", async () => {
    // Chromium adds the dragged image itself as a file without a path.
    dragAndDropEnvironment.webUtils = { getPathForFile: () => "" };
    const bed = createBed({
      draggable: {
        file: vaultFile("Assets/photo.png"),
        linktext: "photo.png",
        sourcePath: "Notes/a.md",
        type: "link",
      },
    });

    await drop(bed, nativeDrag([nativeFile("photo.png")]));

    expect(bed.paste.mock.calls).toEqual([
      [`${ESCAPED_VAULT}/Assets/photo.png `],
    ]);
    expect(notices()).toEqual([]);
  });

  it("leaves out a vault path the vault no longer knows and says so", async () => {
    const bed = createBed({
        draggable: {
          files: [vaultFile("gone.md"), vaultFile("here.md")],
          type: "files",
        },
        // Deleted while it was dragged.
        missing: ["gone.md"],
      }),
      dropped = await drop(bed, vaultDrag());

    expect(bed.paste.mock.calls).toEqual([[`${ESCAPED_VAULT}/here.md `]]);
    expect(dropped.reachedView).toBe(false);
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  it.each<readonly [string, unknown]>([
    [
      "a group and a search among bookmarked files",
      {
        items: [
          { item: { path: "here.md", type: "file" } },
          { item: { items: [], title: "Group", type: "group" } },
          { item: { query: "tag:#todo", type: "search" } },
        ],
        type: "bookmarks",
      },
    ],
    [
      "an entry of a multi-selection that is no file",
      { files: [vaultFile("here.md"), { name: "no path" }], type: "files" },
    ],
  ])(
    "leaves out %s, which have no path, and says so",
    async (_name, draggable) => {
      const bed = createBed({ draggable });

      await drop(bed, vaultDrag());

      expect(bed.paste.mock.calls).toEqual([[`${ESCAPED_VAULT}/here.md `]]);
      expect(notices()).toEqual([SKIPPED_PATHS]);
    },
  );

  it("says nothing of a vault file that was dragged twice", async () => {
    const bed = createBed({
      draggable: {
        files: [vaultFile("here.md"), vaultFile("here.md")],
        type: "files",
      },
    });

    await drop(bed, vaultDrag());

    expect(bed.paste.mock.calls).toEqual([[`${ESCAPED_VAULT}/here.md `]]);
    expect(notices()).toEqual([]);
  });

  it("leaves out a vault file name with a newline and says so", async () => {
    const bed = createBed({
      draggable: {
        files: [vaultFile("Notes/a\nrm -rf ~.md"), vaultFile("Notes/b.md")],
        type: "files",
      },
    });

    await drop(bed, vaultDrag());

    expect(bed.paste.mock.calls).toEqual([[`${ESCAPED_VAULT}/Notes/b.md `]]);
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  it("never pastes a vault file name with a newline", async () => {
    const bed = createBed({
        draggable: fileDraggable("Notes/a\nrm -rf ~.md"),
      }),
      dropped = await drop(bed, vaultDrag());

    expect(bed.paste).not.toHaveBeenCalled();
    expect(bed.focus).not.toHaveBeenCalled();
    expect(dropped.event.defaultPrevented).toBe(true);
    // The file is one of this computer: only its path cannot be written.
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  // === Vault drags without a path that can be written for the shell ===

  // The cursor must not promise an insertion that the drop then declines.
  describe.each<readonly [string, string]>([
    ["a newline", "Notes/a\nrm -rf ~.md"],
    ["a tab", "Notes/a\tb.md"],
  ])("with a vault file whose name has %s dragged", (_name, path) => {
    it.each(OVER_TYPES)(
      "refuses the drag on %s and takes the label off the drag ghost",
      (type) => {
        const bed = createBed({ draggable: fileDraggable(path) }),
          over = bed.fire(type, vaultDrag());

        // Prevented, so that Obsidian does not open the file in this tab.
        expect(over.event.defaultPrevented).toBe(true);
        expect(over.dataTransfer?.dropEffect).toBe("none");
        expect(over.reachedView).toBe(true);
        expect(bed.setAction).toHaveBeenCalledExactlyOnceWith(null);
        expect(bed.paste).not.toHaveBeenCalled();
      },
    );
  });

  it("accepts a multi-selection of which one path can be written, pastes that one and says so", async () => {
    const bed = createBed({
        draggable: {
          // The one that cannot be written comes first.
          files: [vaultFile("Notes/a\nrm -rf ~.md"), vaultFile("Notes/b.md")],
          type: "files",
        },
      }),
      accepted = OVER_TYPES.map((type) => bed.fire(type, vaultDrag()));

    for (const over of accepted) {
      expect(over.event.defaultPrevented).toBe(true);
      expect(over.dataTransfer?.dropEffect).toBe("copy");
    }
    expect(bed.setAction.mock.calls).toEqual([[INSERT_PATH], [INSERT_PATH]]);

    await drop(bed, vaultDrag());

    expect(bed.paste.mock.calls).toEqual([[`${ESCAPED_VAULT}/Notes/b.md `]]);
    expect(bed.focus).toHaveBeenCalledOnce();
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  it("asks the shell of the terminal whether a vault path can be written", () => {
    dragAndDropEnvironment.platform = "win32";
    // `cmd.exe` has no way to write a double quote; PowerShell has one.
    const options: BedOptions = {
        draggable: fileDraggable('say "hi".png'),
        fullPath: (path) => `C:\\Vault\\${path}`,
      },
      cmd = createBed({ ...options, executable: "cmd.exe" }),
      powershell = createBed({ ...options, executable: "powershell.exe" });

    expect(cmd.fire("dragover", vaultDrag()).dataTransfer?.dropEffect).toBe(
      "none",
    );
    expect(cmd.setAction).toHaveBeenCalledExactlyOnceWith(null);
    expect(
      powershell.fire("dragover", vaultDrag()).dataTransfer?.dropEffect,
    ).toBe("copy");
    expect(powershell.setAction).toHaveBeenCalledExactlyOnceWith(INSERT_PATH);
  });

  it("refuses a vault file whose name cmd.exe would expand, and leaves it out of a drop with a notice", async () => {
    dragAndDropEnvironment.platform = "win32";
    const expanded = "%q%&echo INJECTED&rem .txt",
      options: BedOptions = {
        executable: "cmd.exe",
        fullPath: (path) => `C:\\Vault\\${path}`,
      },
      alone = createBed({ ...options, draggable: fileDraggable(expanded) }),
      among = createBed({
        ...options,
        draggable: {
          files: [vaultFile(expanded), vaultFile("a b.md")],
          type: "files",
        },
      });

    expect(alone.fire("dragover", vaultDrag()).dataTransfer?.dropEffect).toBe(
      "none",
    );
    await drop(among, vaultDrag());

    expect(among.paste.mock.calls).toEqual([['"C:\\Vault\\a b.md" ']]);
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  // === Vault drags without a path to insert ===

  describe.each<readonly [string, BedOptions]>([
    [
      "an unresolved link",
      {
        draggable: {
          file: null,
          linktext: "Missing",
          sourcePath: "a.md",
          type: "link",
        },
      },
    ],
    [
      "a heading",
      {
        draggable: {
          file: vaultFile("Notes/a.md"),
          heading: { heading: "Title" },
          type: "heading",
        },
      },
    ],
    [
      "a bookmark group and a bookmarked search",
      {
        draggable: {
          items: [
            { item: { items: [], title: "Group", type: "group" } },
            { item: { query: "tag:#todo", type: "search" } },
          ],
          type: "bookmarks",
        },
      },
    ],
    [
      "a file the vault does not know",
      { draggable: fileDraggable("gone.md"), missing: ["gone.md"] },
    ],
    [
      "a file of a vault that is not on the file system",
      { draggable: fileDraggable("Assets/photo.png"), fileSystem: false },
    ],
  ])("with %s dragged out of the vault", (_name, options) => {
    it.each(OVER_TYPES)(
      "refuses the drag on %s without stopping it",
      (type) => {
        const bed = createBed(options),
          over = bed.fire(type, vaultDrag());

        // Prevented, so that Obsidian does not open the file in this tab.
        expect(over.event.defaultPrevented).toBe(true);
        expect(over.dataTransfer?.dropEffect).toBe("none");
        expect(over.reachedView).toBe(true);
        expect(bed.setAction).not.toHaveBeenCalledWith(INSERT_PATH);
      },
    );

    it.each(OVER_TYPES)(
      "leaves %s alone when another handler has answered it",
      (type) => {
        const bed = createBed(options),
          over = bed.fire(type, vaultDrag({ taken: true }));

        expect(over.dataTransfer?.dropEffect).toBe("move");
        expect(over.reachedView).toBe(true);
        expect(bed.setAction).not.toHaveBeenCalled();
      },
    );

    it("pastes nothing on drop and says so, without letting the drop through", async () => {
      const bed = createBed(options),
        dropped = await drop(bed, vaultDrag());

      expect(bed.paste).not.toHaveBeenCalled();
      expect(bed.focus).not.toHaveBeenCalled();
      expect(dropped.event.defaultPrevented).toBe(true);
      // The drag was the terminal's, with or without a path to insert.
      expect(dropped.reachedView).toBe(false);
      expect(notices()).toEqual([NO_PATHS]);
    });
  });

  // === Files from the system ===

  it("pastes files from the system through webUtils.getPathForFile, in one paste", async () => {
    const files = [nativeFile("shot 1.png"), nativeFile("b.png")],
      getPathForFile = vi.fn((file: File) => `${DESKTOP}/${file.name}`),
      bed = createBed();
    dragAndDropEnvironment.webUtils = { getPathForFile };

    await drop(bed, nativeDrag(files));

    expect(getPathForFile.mock.calls).toEqual([[files[0]], [files[1]]]);
    expect(bed.paste.mock.calls).toEqual([
      [`${DESKTOP}/shot\\ 1.png ${DESKTOP}/b.png `],
    ]);
  });

  it("does not check files from the system on disk", async () => {
    const bed = createBed();

    await drop(bed, nativeDrag());

    expect(bed.paste).toHaveBeenCalledOnce();
    expect(dragAndDropEnvironment.stat).not.toHaveBeenCalled();
  });

  it("does not read a URI list the drag does not have", async () => {
    const bed = createBed(),
      dropped = await drop(bed, nativeDrag());

    expect(dropped.getData).not.toHaveBeenCalled();
  });

  it("falls back to the legacy File.path without webUtils", async () => {
    const bed = createBed();

    await drop(bed, nativeDrag([nativeFile("a b.png", `${DESKTOP}/a b.png`)]));

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/a\\ b.png `]]);
  });

  it("falls back to the legacy File.path when webUtils.getPathForFile throws", async () => {
    dragAndDropEnvironment.webUtils = {
      getPathForFile: (): never => {
        throw new Error("not a file");
      },
    };
    const bed = createBed();

    await drop(bed, nativeDrag([nativeFile("b.png", `${DESKTOP}/b.png`)]));

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([]);
  });

  it("leaves out a file webUtils.getPathForFile throws for and says so", async () => {
    dragAndDropEnvironment.webUtils = {
      getPathForFile: (file: File): string => {
        if (file.name === "blob.png") {
          throw new Error("not a file");
        }
        return `${DESKTOP}/${file.name}`;
      },
    };
    const bed = createBed();

    await drop(bed, nativeDrag([nativeFile("blob.png"), nativeFile("b.png")]));

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  it("takes the legacy File.path of a file webUtils has no path for", async () => {
    dragAndDropEnvironment.webUtils = { getPathForFile: () => "" };
    const bed = createBed();

    await drop(bed, nativeDrag([nativeFile("b.png", `${DESKTOP}/b.png`)]));

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([]);
  });

  it("prefers the path webUtils gives to the legacy File.path", async () => {
    dragAndDropEnvironment.webUtils = {
      getPathForFile: () => `${DESKTOP}/real.png`,
    };
    const bed = createBed();

    await drop(bed, nativeDrag([nativeFile("b.png", `${DESKTOP}/b.png`)]));

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/real.png `]]);
  });

  it.each<readonly [string, DragAndDropEnvironment["webUtils"]]>([
    ["without webUtils", void 0],
    ["with a webUtils that has no path for it", { getPathForFile: () => "" }],
    [
      "with a webUtils that throws for it",
      {
        getPathForFile: (): never => {
          throw new Error("not a file");
        },
      },
    ],
  ])(
    "leaves out a file whose legacy File.path throws, %s, and pastes the others",
    async (_name, webUtils) => {
      dragAndDropEnvironment.webUtils = webUtils;
      const bed = createBed();

      await drop(
        bed,
        nativeDrag([
          nativeFile("a.png", `${DESKTOP}/a.png`),
          unreadableFile("bad.png"),
          nativeFile("b.png", `${DESKTOP}/b.png`),
        ]),
      );

      expect(bed.paste.mock.calls).toEqual([
        [`${DESKTOP}/a.png ${DESKTOP}/b.png `],
      ]);
      expect(notices()).toEqual([SKIPPED_PATHS]);
    },
  );

  it.each<readonly [string, () => void, File]>([
    [
      "an empty path from webUtils",
      (): void => {
        dragAndDropEnvironment.webUtils = { getPathForFile: () => "" };
      },
      nativeFile("image.png"),
    ],
    ["an empty legacy path", noop, nativeFile("image.png", "")],
    ["no path at all", noop, nativeFile("image.png")],
    ["a legacy path that throws", noop, unreadableFile("image.png")],
  ])(
    "pastes nothing for a file with %s, without letting the drop through",
    async (_name, arrange, file) => {
      arrange();
      const bed = createBed(),
        dropped = await drop(bed, nativeDrag([file]));

      expect(bed.paste).not.toHaveBeenCalled();
      expect(bed.focus).not.toHaveBeenCalled();
      // The browser would open the file, and so might a handler further up.
      expect(dropped.event.defaultPrevented).toBe(true);
      expect(dropped.reachedView).toBe(false);
      expect(notices()).toEqual([NO_PATHS]);
    },
  );

  it("leaves out a file without a path among others and says so", async () => {
    const bed = createBed();

    await drop(
      bed,
      nativeDrag([
        nativeFile("image.png"),
        nativeFile("b.png", `${DESKTOP}/b.png`),
      ]),
    );

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  it("never pastes the name of a file from the system with a newline", async () => {
    const bed = createBed();

    await drop(
      bed,
      nativeDrag([
        nativeFile("evil", `${DESKTOP}/a\nrm -rf ~`),
        nativeFile("b.png", `${DESKTOP}/b.png`),
      ]),
    );

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  it("says that a file was left out, not that there was none, when no path can be written", async () => {
    const bed = createBed(),
      dropped = await drop(
        bed,
        nativeDrag([nativeFile("evil", `${DESKTOP}/a\nrm -rf ~`)]),
      );

    expect(bed.paste).not.toHaveBeenCalled();
    expect(bed.focus).not.toHaveBeenCalled();
    expect(dropped.event.defaultPrevented).toBe(true);
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  it("pastes a file dropped twice once, without a notice", async () => {
    const bed = createBed();

    await drop(
      bed,
      nativeDrag([
        nativeFile("b.png", `${DESKTOP}/b.png`),
        nativeFile("b.png", `${DESKTOP}/b.png`),
      ]),
    );

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([]);
  });

  it("still pastes files from the system when the vault is not on the file system", async () => {
    const bed = createBed({ fileSystem: false });

    await drop(bed, nativeDrag());

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
  });

  // === URI lists ===

  it("pastes the files and directories of a URI list, in one paste", async () => {
    onDisk({
      [`${DESKTOP}/a b.png`]: "file",
      [`${DESKTOP}/Shots`]: "directory",
    });
    const bed = createBed();

    await drop(
      bed,
      uriDrag(`file://${DESKTOP}/a%20b.png\r\nfile://${DESKTOP}/Shots\r\n`),
    );

    expect(bed.paste.mock.calls).toEqual([
      [`${DESKTOP}/a\\ b.png ${DESKTOP}/Shots `],
    ]);
    expect(notices()).toEqual([]);
  });

  it("reads the URI list while the drop is dispatched", async () => {
    onDisk({ [`${DESKTOP}/b.png`]: "file" });
    const bed = createBed(),
      // The data transfer answers with an empty string after the dispatch.
      dropped = await drop(bed, uriDrag());

    // The list the drag has, once; `text/plain` is not read.
    expect(dropped.getData.mock.calls).toEqual([[URI_LIST]]);
    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
  });

  it("reads both URI lists of a drag that has two, while the drop is dispatched", async () => {
    onDisk({ [`${DESKTOP}/b.png`]: "file" });
    const bed = createBed(),
      dropped = await drop(bed, {
        // The list of VS Code's kind names nothing, so the other is used.
        data: {
          [URI_LIST]: `file://${DESKTOP}/b.png`,
          [VSCODE_URI_LIST]: "untitled:Untitled-1",
        },
        types: [URI_LIST, VSCODE_URI_LIST],
      });

    expect(new Set(dropped.getData.mock.calls)).toEqual(
      new Set([[URI_LIST], [VSCODE_URI_LIST]]),
    );
    expect(dropped.getData).toHaveBeenCalledTimes(2);
    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([]);
  });

  it("keeps to the list of VS Code's kind when both lists name paths", async () => {
    onDisk({ [`${DESKTOP}/b.png`]: "file", [`${DESKTOP}/c.png`]: "file" });
    const bed = createBed();

    await drop(bed, {
      data: {
        [URI_LIST]: `file://${DESKTOP}/c.png`,
        [VSCODE_URI_LIST]: `file://${DESKTOP}/gone.png\r\nfile://${DESKTOP}/b.png`,
      },
      types: [URI_LIST, VSCODE_URI_LIST],
    });

    // Never merged, and no second try with the other list.
    expect(dragAndDropEnvironment.stat.mock.calls).toEqual([
      [`${DESKTOP}/gone.png`],
      [`${DESKTOP}/b.png`],
    ]);
    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  it("does not take a fragment off a URI of text/uri-list", async () => {
    // A `#` there may as well be part of a name its source did not encode.
    onDisk({ [`${DESKTOP}/b.png`]: "file" });
    const bed = createBed();

    await drop(bed, uriDrag(`file://${DESKTOP}/b.png#L3`));

    expect(dragAndDropEnvironment.stat).not.toHaveBeenCalled();
    expect(bed.paste).not.toHaveBeenCalled();
    expect(notices()).toEqual([NO_PATHS]);
  });

  it.each<readonly [string, () => void]>([
    [
      "is neither a file nor a directory",
      (): void => {
        onDisk({ [`${DESKTOP}/b.png`]: "file", [`${DESKTOP}/gone`]: "socket" });
      },
    ],
    [
      "is missing",
      (): void => {
        onDisk({ [`${DESKTOP}/b.png`]: "file" });
      },
    ],
    [
      "cannot be looked up",
      (): void => {
        dragAndDropEnvironment.stat.mockImplementation((path) => {
          if (path === `${DESKTOP}/gone`) {
            throw new Error("EIO: i/o error");
          }
          return Promise.resolve({
            isDirectory: () => false,
            isFile: () => true,
          });
        });
      },
    ],
  ])(
    "leaves out an entry of a URI list that %s and says so",
    async (_name, arrange) => {
      arrange();
      const bed = createBed();

      await drop(
        bed,
        uriDrag(`file://${DESKTOP}/gone\nfile://${DESKTOP}/b.png`),
      );

      expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
      expect(notices()).toEqual([SKIPPED_PATHS]);
    },
  );

  it("pastes nothing for a URI list of files that are not on disk and says so", async () => {
    const bed = createBed(),
      dropped = await drop(bed, uriDrag());

    expect(bed.paste).not.toHaveBeenCalled();
    expect(bed.focus).not.toHaveBeenCalled();
    expect(dropped.event.defaultPrevented).toBe(true);
    expect(notices()).toEqual([NO_PATHS]);
  });

  it("never looks up a file on a network host", async () => {
    onDisk({ [`${DESKTOP}/b.png`]: "file" });
    const bed = createBed();

    await drop(
      bed,
      uriDrag(`file://server/share/a.png\nfile://${DESKTOP}/b.png`),
    );

    expect(dragAndDropEnvironment.stat.mock.calls).toEqual([
      [`${DESKTOP}/b.png`],
    ]);
    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  it("pastes nothing for a web link, without letting the drop through", async () => {
    const bed = createBed(),
      dropped = await drop(bed, uriDrag("https://example.com/photo.png"));

    expect(bed.paste).not.toHaveBeenCalled();
    expect(dragAndDropEnvironment.stat).not.toHaveBeenCalled();
    // The browser would navigate to the link.
    expect(dropped.event.defaultPrevented).toBe(true);
    expect(dropped.reachedView).toBe(false);
    expect(notices()).toEqual([NO_PATHS]);
  });

  it("pastes the path of an image dragged out of a note in a pop-out window", async () => {
    // Obsidian makes no draggable there: the drag carries the bitmap as a
    // file without a path, and the URL Obsidian serves the image from.
    dragAndDropEnvironment.webUtils = { getPathForFile: () => "" };
    onDisk({ [`${VAULT}/Assets/photo 1.png`]: "file" });
    const bed = createBed();

    await drop(
      bed,
      nativeDrag([nativeFile("photo 1.png")], {
        data: {
          [URI_LIST]: `${ObsidianPlatform.resourcePathPrefix}Users/me/My%20Vault/Assets/photo%201.png?1712345678901`,
        },
        types: ["Files", URI_LIST, "text/html"],
      }),
    );

    expect(bed.paste.mock.calls).toEqual([
      [`${ESCAPED_VAULT}/Assets/photo\\ 1.png `],
    ]);
    expect(notices()).toEqual([]);
  });

  it("does not add the URI list to files from the system that have paths", async () => {
    onDisk({ [`${DESKTOP}/other.png`]: "file" });
    const bed = createBed();

    await drop(
      bed,
      nativeDrag([nativeFile("b.png", `${DESKTOP}/b.png`)], {
        data: { [URI_LIST]: `file://${DESKTOP}/other.png` },
        types: ["Files", URI_LIST],
      }),
    );

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(dragAndDropEnvironment.stat).not.toHaveBeenCalled();
  });

  // === Looking up a URI list on disk, within bounds ===

  it("looks up two paths of a URI list at a time and pastes in list order", async () => {
    const names = Array.from(
        { length: 10 },
        (_value, index) => `${String(index)}.png`,
      ),
      stats: PendingStat[] = [];
    let inFlight = 0,
      mostInFlight = 0;
    dragAndDropEnvironment.stat.mockImplementation(async () => {
      const stat = pendingStat();
      stats.push(stat);
      mostInFlight = Math.max(mostInFlight, ++inFlight);
      try {
        return await stat.promise;
      } finally {
        --inFlight;
      }
    });
    const bed = createBed();

    await drop(bed, uriDrag(desktopUriList(names)));
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(2);
    // Answered from the newest to the oldest, which is not the list order.
    for (let stat = stats.pop(); stat; stat = stats.pop()) {
      stat.answer();
      await tick();
    }

    expect(mostInFlight).toBe(2);
    expect(dragAndDropEnvironment.stat.mock.calls).toEqual(
      names.map((name) => [`${DESKTOP}/${name}`]),
    );
    expect(bed.paste.mock.calls).toEqual([
      [names.map((name) => `${DESKTOP}/${name} `).join("")],
    ]);
    expect(notices()).toEqual([]);
  });

  it("looks up a short URI list all at once", async () => {
    dragAndDropEnvironment.stat.mockReturnValue(pendingStat().promise);
    const bed = createBed();

    await drop(bed, uriDrag(desktopUriList(["a.png", "b.png"])));

    expect(dragAndDropEnvironment.stat.mock.calls).toEqual([
      [`${DESKTOP}/a.png`],
      [`${DESKTOP}/b.png`],
    ]);
  });

  it("stops waiting for the disk two seconds after it starts on a URI list", async () => {
    vi.useFakeTimers();
    const late: PendingStat[] = [];
    dragAndDropEnvironment.stat.mockImplementation((path) => {
      if (path === `${DESKTOP}/1.png`) {
        return Promise.resolve(FILE_ON_DISK);
      }
      const stat = pendingStat();
      late.push(stat);
      return stat.promise;
    });
    const bed = createBed();

    bed.fire(
      "drop",
      uriDrag(
        desktopUriList(["0.png", "1.png", "2.png", "3.png", "4.png", "5.png"]),
      ),
    );
    await vi.advanceTimersByTimeAsync(1999);
    // `1.png` has its answer, and `2.png` took its place; `3.png` waits.
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(3);
    expect(bed.paste).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/1.png `]]);
    expect(bed.focus).toHaveBeenCalledOnce();
    expect(notices()).toEqual([SKIPPED_PATHS]);

    // Late answers are ignored, and nothing more is looked up: `3.png`, which
    // never got a lookup, is not given the ones that come free now.
    for (const stat of late) {
      stat.answer();
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(3);
    expect(dragAndDropEnvironment.stat).not.toHaveBeenCalledWith(
      `${DESKTOP}/3.png`,
    );
    expect(bed.paste).toHaveBeenCalledOnce();
    expect(notices()).toEqual([SKIPPED_PATHS]);
  });

  it("sets no deadline for a URI list that names no path", async () => {
    vi.useFakeTimers();
    const bed = createBed();

    bed.fire("drop", uriDrag("https://example.com/photo.png"));
    await vi.advanceTimersByTimeAsync(0);

    expect(notices()).toEqual([NO_PATHS]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops the deadline once every path of a URI list has its answer", async () => {
    vi.useFakeTimers();
    onDisk({ [`${DESKTOP}/b.png`]: "file" });
    const bed = createBed();

    bed.fire(
      "drop",
      uriDrag(`file://${DESKTOP}/gone\nfile://${DESKTOP}/b.png`),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says there is nothing to insert when the disk has no answer in time", async () => {
    vi.useFakeTimers();
    dragAndDropEnvironment.stat.mockReturnValue(pendingStat().promise);
    const bed = createBed();

    bed.fire("drop", uriDrag());
    await vi.advanceTimersByTimeAsync(2000);

    expect(bed.paste).not.toHaveBeenCalled();
    expect(notices()).toEqual([NO_PATHS]);
  });

  it("takes the next drop once the deadline of a stuck one has passed", async () => {
    vi.useFakeTimers();
    dragAndDropEnvironment.stat.mockImplementation((path) =>
      path === `${DESKTOP}/stuck.png`
        ? pendingStat().promise
        : Promise.resolve(FILE_ON_DISK),
    );
    const bed = createBed();

    bed.fire("drop", uriDrag(`file://${DESKTOP}/stuck.png`));
    bed.fire("drop", uriDrag());
    await vi.advanceTimersByTimeAsync(1999);
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1);
    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([NO_PATHS]);
  });

  // A terminal dragged out of a pop-out keeps its addon, and the pop-out
  // closes with its last tab. A closed window runs none of its timers.
  //
  // The clock of this test is that of the main window alone: it never runs a
  // timer of the pop-out, closed or not, and the timers of a removed frame
  // were seen not to fire by themselves either. So what the test tells is
  // whose timer the deadline is, which is what decides after a close.
  it("stops waiting for the disk after the window the terminal was dropped in has closed", async () => {
    vi.useFakeTimers();
    dragAndDropEnvironment.stat.mockImplementation((path) =>
      path === `${DESKTOP}/stuck.png`
        ? pendingStat().promise
        : Promise.resolve(FILE_ON_DISK),
    );
    const popout = popoutWindow(),
      bed = createBed({ document: popout.document });

    bed.fire("drop", uriDrag(`file://${DESKTOP}/stuck.png`));
    await vi.advanceTimersByTimeAsync(0);
    document.body.appendChild(bed.view);
    popout.close();
    bed.fire("drop", uriDrag());
    await vi.advanceTimersByTimeAsync(2000);
    bed.view.remove();

    // The stuck drop has given up, and the one after it has had its turn.
    expect(notices()).toEqual([NO_PATHS]);
    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
  });

  // === Lookups outstanding, over every drop and every terminal ===

  // The process reads and writes every file on a pool of four threads, those
  // of the vault as well, and a `stat` without an answer holds one of them.
  it("leaves half of the pool the process reads its files with free while no lookup has an answer", async () => {
    vi.useFakeTimers();
    const pool = 4;
    dragAndDropEnvironment.stat.mockImplementation(() => pendingStat().promise);
    const first = createBed(),
      second = createBed();

    // More paths than the pool has threads, over two terminals, and none has
    // an answer: a volume whose server is gone.
    first.fire(
      "drop",
      uriDrag(
        desktopUriList(["0.png", "1.png", "2.png", "3.png", "4.png", "5.png"]),
      ),
    );
    await vi.advanceTimersByTimeAsync(2000);
    second.fire("drop", uriDrag(desktopUriList(["6.png", "7.png"])));
    await vi.advanceTimersByTimeAsync(2000);

    // Every `stat` that was called is still without an answer here.
    expect(dragAndDropEnvironment.stat.mock.calls.length).toBeLessThanOrEqual(
      pool / 2,
    );
    expect(notices()).toEqual([NO_PATHS, NO_PATHS]);
  });

  // A `stat` that has no answer goes on after its drop has stopped waiting,
  // and holds a thread of the process until it has one.
  it("starts no third lookup for the next drop while two have no answer", async () => {
    vi.useFakeTimers();
    dragAndDropEnvironment.stat.mockImplementation(() => pendingStat().promise);
    const bed = createBed();

    bed.fire(
      "drop",
      uriDrag(
        desktopUriList(["0.png", "1.png", "2.png", "3.png", "4.png", "5.png"]),
      ),
    );
    await vi.advanceTimersByTimeAsync(2000);
    bed.fire("drop", uriDrag(desktopUriList(["6.png", "7.png"])));
    await vi.advanceTimersByTimeAsync(2000);

    expect(dragAndDropEnvironment.stat.mock.calls).toEqual(
      ["0.png", "1.png"].map((name) => [`${DESKTOP}/${name}`]),
    );
    expect(bed.paste).not.toHaveBeenCalled();
    // The paths of the second drop never got a lookup, and count as skipped.
    expect(notices()).toEqual([NO_PATHS, NO_PATHS]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("looks up a later drop once the lookups before it have their late answers", async () => {
    vi.useFakeTimers();
    const stuck = pendingStatsForEverySlot();
    for (const { promise } of stuck) {
      dragAndDropEnvironment.stat.mockReturnValueOnce(promise);
    }
    dragAndDropEnvironment.stat.mockResolvedValue(FILE_ON_DISK);
    const names = ["a.png", "b.png", "c.png", "d.png", "e.png"],
      bed = createBed();

    bed.fire("drop", uriDrag(desktopUriList(["0.png", "1.png"])));
    await vi.advanceTimersByTimeAsync(2000);
    expect(notices()).toEqual([NO_PATHS]);
    // The answers come when the drop no longer waits for them.
    for (const stat of stuck) {
      stat.answer();
    }
    await vi.advanceTimersByTimeAsync(0);
    bed.fire("drop", uriDrag(desktopUriList(names)));
    await vi.advanceTimersByTimeAsync(0);

    expect(bed.paste.mock.calls).toEqual([
      [names.map((name) => `${DESKTOP}/${name} `).join("")],
    ]);
    expect(notices()).toEqual([NO_PATHS]);
  });

  it("gives a drop that waits the lookup of the first answer that comes", async () => {
    vi.useFakeTimers();
    const stuck = pendingStatsForEverySlot();
    for (const { promise } of stuck) {
      dragAndDropEnvironment.stat.mockReturnValueOnce(promise);
    }
    dragAndDropEnvironment.stat.mockResolvedValue(FILE_ON_DISK);
    const bed = createBed();

    bed.fire("drop", uriDrag(desktopUriList(["0.png", "1.png"])));
    await vi.advanceTimersByTimeAsync(2000);
    bed.fire("drop", uriDrag(desktopUriList(["a.png", "b.png"])));
    await vi.advanceTimersByTimeAsync(1999);
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(2);

    // One lookup comes free, and the two paths take it in turn.
    stuck[1]?.answer();
    await vi.advanceTimersByTimeAsync(0);

    expect(dragAndDropEnvironment.stat.mock.calls.slice(2)).toEqual([
      [`${DESKTOP}/a.png`],
      [`${DESKTOP}/b.png`],
    ]);
    expect(bed.paste.mock.calls).toEqual([
      [`${DESKTOP}/a.png ${DESKTOP}/b.png `],
    ]);
  });

  it("shares the lookups with the terminals of other addons", async () => {
    vi.useFakeTimers();
    const stuck = pendingStatsForEverySlot();
    for (const { promise } of stuck) {
      dragAndDropEnvironment.stat.mockReturnValueOnce(promise);
    }
    dragAndDropEnvironment.stat.mockResolvedValue(FILE_ON_DISK);
    const first = createBed(),
      second = createBed();

    first.fire("drop", uriDrag(desktopUriList(["0.png", "1.png"])));
    await vi.advanceTimersByTimeAsync(0);
    second.fire("drop", uriDrag());
    await vi.advanceTimersByTimeAsync(1999);
    // The first terminal holds every lookup, so the second one waits.
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(2);
    expect(second.paste).not.toHaveBeenCalled();

    // A lookup comes free when its `stat` answers, and not before: also when
    // the addon it was for is gone by then.
    first.addon.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(2);
    stuck[0]?.answer();
    await vi.advanceTimersByTimeAsync(0);

    expect(dragAndDropEnvironment.stat).toHaveBeenLastCalledWith(
      `${DESKTOP}/b.png`,
    );
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(3);
    expect(second.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(first.paste).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
  });

  it("says there is nothing to insert when every lookup is held by another terminal for too long", async () => {
    vi.useFakeTimers();
    dragAndDropEnvironment.stat.mockImplementation(() => pendingStat().promise);
    const first = createBed(),
      second = createBed();

    first.fire("drop", uriDrag(desktopUriList(["0.png", "1.png"])));
    await vi.advanceTimersByTimeAsync(1000);
    second.fire("drop", uriDrag());
    await vi.advanceTimersByTimeAsync(1999);
    expect(notices()).toEqual([NO_PATHS]);

    // The second drop has its own two seconds.
    await vi.advanceTimersByTimeAsync(1);
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(2);
    expect(second.paste).not.toHaveBeenCalled();
    expect(notices()).toEqual([NO_PATHS, NO_PATHS]);
  });

  it("looks nothing up for a drop whose addon is disposed while it waits for a lookup", async () => {
    vi.useFakeTimers();
    const stuck = pendingStatsForEverySlot();
    for (const { promise } of stuck) {
      dragAndDropEnvironment.stat.mockReturnValueOnce(promise);
    }
    dragAndDropEnvironment.stat.mockResolvedValue(FILE_ON_DISK);
    const first = createBed(),
      second = createBed(),
      third = createBed();

    first.fire("drop", uriDrag(desktopUriList(["0.png", "1.png"])));
    await vi.advanceTimersByTimeAsync(0);
    second.fire("drop", uriDrag(`file://${DESKTOP}/second.png`));
    await vi.advanceTimersByTimeAsync(0);
    second.addon.dispose();
    stuck[0]?.answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(2);

    // The lookup it was handed is free for the next drop.
    third.fire("drop", uriDrag());
    await vi.advanceTimersByTimeAsync(0);

    expect(dragAndDropEnvironment.stat).toHaveBeenLastCalledWith(
      `${DESKTOP}/b.png`,
    );
    expect(third.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(second.paste).not.toHaveBeenCalled();
  });

  // Obsidian evaluates the plugin anew each time it is enabled again, and a
  // `stat` of the copy that ran before still holds its thread until it has
  // an answer.
  it("shares the lookups with the copy of the plugin that ran before it was enabled again", async () => {
    vi.useFakeTimers();
    const stuck = pendingStatsForEverySlot();
    for (const { promise } of stuck) {
      dragAndDropEnvironment.stat.mockReturnValueOnce(promise);
    }
    dragAndDropEnvironment.stat.mockResolvedValue(FILE_ON_DISK);
    // Each copy is loaded on its own, after `vi.resetModules` (see
    // `loadAddon`), as enabling the plugin evaluates its module anew.
    const before = createBed({ Addon: await loadAddon() });

    before.fire("drop", uriDrag(desktopUriList(["0.png", "1.png"])));
    await vi.advanceTimersByTimeAsync(2000);
    expect(notices()).toEqual([NO_PATHS]);
    // The plugin is disabled, and enabled again.
    before.addon.dispose();
    const after = createBed({ Addon: await loadAddon() });
    expect(after.addon).not.toBeInstanceOf(before.addon.constructor);
    after.fire("drop", uriDrag());
    await vi.advanceTimersByTimeAsync(1999);
    // Both lookups of the copy before are still without an answer.
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(2);
    expect(after.paste).not.toHaveBeenCalled();

    // The answer gives the lookup back to the drop of the copy now running.
    stuck[0]?.answer();
    await vi.advanceTimersByTimeAsync(0);

    expect(dragAndDropEnvironment.stat).toHaveBeenCalledTimes(3);
    expect(dragAndDropEnvironment.stat).toHaveBeenLastCalledWith(
      `${DESKTOP}/b.png`,
    );
    expect(after.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(notices()).toEqual([NO_PATHS]);
  });

  // A `stat` on a volume that never answers is never let go of: what waits
  // for it stays as long. That must not be the terminal, nor the plugin that
  // ran it, once it is closed or the plugin disabled.
  it("keeps nothing of a terminal that is gone in a lookup without an answer", async () => {
    vi.useFakeTimers();
    dragAndDropEnvironment.stat.mockReturnValue(pendingStat().promise);

    const addon = await lookUpAndClose();
    expect(dragAndDropEnvironment.stat).toHaveBeenCalledOnce();
    // A weak reference keeps its target to the end of the task it is read
    // in, and so do timers that are not real.
    vi.useRealTimers();
    await tick();
    collectGarbage();

    expect(addon.deref()).toBeUndefined();
  });

  // A lookup gives its slot back once. Giving it back again would let a
  // third lookup run, or hand one slot to two lookups in line.
  it("counts a slot that is given back twice as given back once", async () => {
    const slot = await acquireLookup(new Promise(noop)),
      taken = lookupsTaken();

    slot?.();
    slot?.();

    expect(lookupsTaken()).toBe(taken - 1);
  });

  it("hands a slot that is given back twice to one lookup in line", async () => {
    const never = new Promise(noop),
      held = [await acquireLookup(never), await acquireLookup(never)];
    let giveUp: () => void = noop;
    const deadline = new Promise<void>((resolve) => {
        giveUp = resolve;
      }),
      waiting = Promise.all([acquireLookup(never), acquireLookup(deadline)]);

    held[0]?.();
    held[0]?.();
    giveUp();
    const [granted, refused] = await waiting;
    // Every slot of the test goes back before anything is checked, so that
    // the tests after it have them whatever happens here.
    for (const release of [held[1], granted, refused]) {
      release?.();
    }

    expect(granted).toBeTypeOf("function");
    expect(refused).toBeNull();
    expect(lookupsTaken()).toBe(0);
  });

  // === Focus after a drop ===

  it("leaves the focus where it went while a URI list was looked up", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed(),
      note = focusable();

    await drop(bed, uriDrag());
    // The disk is slow, and the user goes on to write in a note.
    note.focus();
    stat.answer();
    await tick();

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(bed.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(note);
  });

  it("focuses the terminal when the focus was elsewhere at the drop and has not moved since", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed(),
      note = focusable();

    note.focus();
    expect(document.activeElement).toBe(note);
    await drop(bed, uriDrag());
    stat.answer();
    await tick();

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    expect(bed.focus).toHaveBeenCalledOnce();
  });

  it("leaves the focus where it went while an earlier drop was looked up", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed(),
      note = focusable();

    await drop(bed, uriDrag());
    // Files from the system need no lookup, but wait their turn.
    await drop(bed, nativeDrag([nativeFile("c.png", `${DESKTOP}/c.png`)]));
    note.focus();
    stat.answer();
    await tick();

    expect(bed.paste.mock.calls).toEqual([
      [`${DESKTOP}/b.png `],
      [`${DESKTOP}/c.png `],
    ]);
    expect(bed.focus).not.toHaveBeenCalled();
  });

  it("reads the focus of the window the terminal is in", async () => {
    const bed = createBed({ document: popoutDocument() }),
      note = focusable();

    bed.fire("drop", nativeDrag());
    // In the main window, which is not where the terminal is.
    note.focus();
    await tick();

    expect(bed.focus).toHaveBeenCalledOnce();
  });

  // === Input while a drop waits ===

  // The paths of a URI list are pasted once they are looked up. What the
  // user types meanwhile changes the command line they were dropped on:
  // after Enter, they would go to the program that runs by then.
  it.each<readonly [string, string]>([
    ["Enter", "\r"],
    ["a letter", "x"],
    ["an arrow key", "\u001b[A"],
    ["a paste of the user", "\u001b[200~text\u001b[201~"],
    // Keys whose data start as a report of the terminal does.
    ["Alt and [", "\u001b["],
    ["Alt and ]", "\u001b]"],
    ["Alt, Shift and P", "\u001bP"],
    ["F3", "\u001bOR"],
    ["a key as the kitty protocol writes it", "\u001b[97;5u"],
    ["a key as the Windows console writes it", "\u001b[65;30;97;1;0;1_"],
    [
      "Insert as the Windows console writes it, a key without a character",
      "\u001b[45;82;0;1;256;1_",
    ],
    [
      "a record of Caps Lock that carries a character",
      "\u001b[20;58;97;1;128;1_",
    ],
    // In one write, the letter that comes with Shift is still typed.
    [
      "Shift and a letter as the Windows console writes them",
      "\u001b[16;42;0;1;16;1_\u001b[65;30;65;1;16;1_",
    ],
    // A character composed with Alt and the numpad is sent as a key that
    // goes down and comes up, in one go.
    [
      "a character composed with Alt and the numpad as the Windows console writes it",
      "\u001b[0;0;233;1;0;1_\u001b[0;0;233;0;0;1_",
    ],
  ])(
    "pastes nothing of a drop when %s reaches the terminal while it waits, and says so",
    async (_name, data) => {
      const stat = pendingStat();
      dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
      const bed = createBed();

      await drop(bed, uriDrag());
      bed.input(data);
      stat.answer();
      await tick();

      expect(bed.paste).not.toHaveBeenCalled();
      expect(bed.focus).not.toHaveBeenCalled();
      expect(notices()).toEqual([TYPED_WHILE_WAITING]);
    },
  );

  // A key is input whatever it sends. F3 with Shift, Alt or Control sends
  // the bytes of a cursor position, which the terminal reports by itself as
  // well (see the reports below): the terminal says that a key was pressed.
  it.each<readonly [string, string]>([
    ["Shift and F3", "\u001b[1;2R"],
    ["Control and F3", "\u001b[1;5R"],
  ])(
    "pastes nothing of a drop when %s is pressed while it waits, though the key sends the bytes of a report",
    async (_name, data) => {
      const stat = pendingStat();
      dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
      const bed = createBed();

      await drop(bed, uriDrag());
      bed.press(data);
      stat.answer();
      await tick();

      expect(bed.paste).not.toHaveBeenCalled();
      expect(notices()).toEqual([TYPED_WHILE_WAITING]);
    },
  );

  // In the input mode of the Windows console, which ConPTY asks for, the
  // terminal sends a record for each key that goes down and for each that
  // comes up, and the fourth field tells which. Releasing a key types
  // nothing, as releasing Shift or Control after a drag does. The records
  // are those the key handler writes (see its tests above).
  it.each<readonly [string, string]>([
    ["Shift is released", "\u001b[16;42;0;0;0;1_"],
    ["Control is released", "\u001b[17;29;0;0;0;1_"],
    ["Shift is released with Control held", "\u001b[16;42;0;0;8;1_"],
    ["a letter is released", "\u001b[65;30;97;0;0;1_"],
    // One record for each half of the character.
    [
      "a key of a character beyond 16 bits is released",
      "\u001b[0;0;55357;0;0;1_\u001b[0;0;56832;0;0;1_",
    ],
    // Pressing a modifier by itself types nothing either. Outside that input
    // mode, xterm.js sends nothing for it at all.
    ["Shift is pressed by itself", "\u001b[16;42;0;1;16;1_"],
    ["Control is pressed by itself", "\u001b[17;29;0;1;8;1_"],
    ["Alt is pressed by itself", "\u001b[18;56;0;1;2;1_"],
    ["Shift is pressed by itself with Control held", "\u001b[16;42;0;1;24;1_"],
    ["the Windows key is pressed by itself", "\u001b[91;0;0;1;256;1_"],
    // The lock keys and the menu key type nothing either; the records are
    // those of the real app.
    ["Caps Lock is pressed by itself", "\u001b[20;58;0;1;128;1_"],
    ["the menu key is pressed by itself", "\u001b[93;0;0;1;256;1_"],
    [
      "the menu key is pressed by itself with Caps Lock on",
      "\u001b[93;0;0;1;384;1_",
    ],
    ["Num Lock is pressed by itself", "\u001b[144;69;0;1;0;1_"],
    ["Scroll Lock is pressed by itself", "\u001b[145;70;0;1;0;1_"],
    ["Shift is pressed by itself with Caps Lock on", "\u001b[16;42;0;1;144;1_"],
  ])(
    "still pastes a drop when %s while it waits, as the Windows console writes it",
    async (_name, data) => {
      const stat = pendingStat();
      dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
      const bed = createBed();

      await drop(bed, uriDrag());
      bed.input(data);
      stat.answer();
      await tick();

      expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
      expect(notices()).toEqual([]);
    },
  );

  it("pastes nothing of a drop that waits behind another when input reaches the terminal", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed();

    await drop(bed, uriDrag());
    await drop(bed, nativeDrag([nativeFile("c.png", `${DESKTOP}/c.png`)]));
    bed.input("\r");
    stat.answer();
    await tick();

    expect(bed.paste).not.toHaveBeenCalled();
    expect(notices()).toEqual([TYPED_WHILE_WAITING, TYPED_WHILE_WAITING]);
  });

  it("still pastes a drop that comes after the input", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed();

    await drop(bed, uriDrag());
    bed.input("ls\r");
    await drop(bed, nativeDrag([nativeFile("c.png", `${DESKTOP}/c.png`)]));
    stat.answer();
    await tick();

    expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/c.png `]]);
    expect(notices()).toEqual([TYPED_WHILE_WAITING]);
  });

  it("says that there is nothing to insert, not that something was left out, when a drop without a path saw input", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed();

    await drop(bed, uriDrag());
    bed.input("\r");
    stat.answer({ isDirectory: () => false, isFile: () => false });
    await tick();

    expect(notices()).toEqual([NO_PATHS]);
  });

  // The terminal sends its program data of its own as well, by the way of
  // what is typed. A program that asked for it is told when the terminal
  // gains or loses the focus, which a click on the terminal sets off, and so
  // does the drop. A program gets an answer to what it asks the terminal,
  // which a shell does as it starts and a full-screen program all the time.
  // And a program that follows the pointer is told where it is and what its
  // buttons do, which is no typing either. The data are those xterm.js sends.
  it.each<readonly [string, string]>([
    ["that it gains the focus", "\u001b[I"],
    ["that it loses the focus", "\u001b[O"],
    ["its device attributes", "\u001b[?1;2c"],
    ["its secondary device attributes", "\u001b[>0;276;0c"],
    ["its status", "\u001b[0n"],
    ["the cursor position", "\u001b[1;1R"],
    // The bytes Shift and F3 send, here with no key pressed.
    ["the cursor position in the second column", "\u001b[1;2R"],
    ["the cursor position with a question mark", "\u001b[?12;40R"],
    ["a private mode", "\u001b[?2026;2$y"],
    ["a mode", "\u001b[4;2$y"],
    ["the size of its window", "\u001b[4;600;800t"],
    ["the size of a cell", "\u001b[6;17;8t"],
    ["its size in cells", "\u001b[8;24;80t"],
    ["a colour", "\u001b]11;rgb:0000/0000/0000\u001b\\"],
    ["a colour of the palette", "\u001b]4;1;rgb:cdcd/0000/0000\u001b\\"],
    ["a setting, as a string", "\u001bP1$r0m\u001b\\"],
    ["the program status reply", DETECTION_REPLY],
    ["a move of the pointer", "\u001b[<35;10;5M"],
    ["a button of the pointer going down", "\u001b[<0;10;5M"],
    ["a button of the pointer going up", "\u001b[<0;10;5m"],
    ["the wheel of the pointer", "\u001b[<64;10;5M"],
  ])(
    "does not take what the terminal reports of %s for input",
    async (_name, report) => {
      const stat = pendingStat();
      dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
      const bed = createBed();
      bed.focus.mockImplementation(() => {
        bed.input("\u001b[I");
      });

      await drop(bed, uriDrag());
      await drop(bed, nativeDrag([nativeFile("c.png", `${DESKTOP}/c.png`)]));
      bed.input(report);
      stat.answer();
      await tick();

      expect(bed.paste.mock.calls).toEqual([
        [`${DESKTOP}/b.png `],
        [`${DESKTOP}/c.png `],
      ]);
      expect(notices()).toEqual([]);
    },
  );

  it("stops listening for input on dispose, and when the terminal is replaced", () => {
    const bed = createBed(),
      next = fakeTerminal();

    expect(bed.listeners.size).toBe(1);
    expect(bed.keys.size).toBe(1);
    bed.addon.activate(next.terminal);
    expect(bed.listeners.size).toBe(0);
    expect(bed.keys.size).toBe(0);
    expect(next.listeners.size).toBe(1);
    expect(next.keys.size).toBe(1);
    bed.addon.dispose();
    expect(next.listeners.size).toBe(0);
    expect(next.keys.size).toBe(0);
  });

  // The tests above say what the terminal sends. Here xterm.js sends it: the
  // answers to a program and the input of the user reach the addon as they
  // do in the plugin, by the one event xterm.js has for both.
  describe("on a terminal of xterm.js", () => {
    const opened: {
      readonly host: HTMLElement;
      readonly terminal: Terminal;
    }[] = [];

    afterEach(() => {
      for (const { host, terminal } of opened.splice(0)) {
        terminal.dispose();
        host.remove();
      }
    });

    /**
     * Opens a terminal of xterm.js that takes the drops of a bed, with a URI
     * list dropped on it that still waits for the disk.
     */
    async function waitingDrop() {
      const stat = pendingStat();
      dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
      const bed = createBed(),
        host = document.body.appendChild(document.createElement("div")),
        terminal = new Terminal(),
        sent: string[] = [];
      opened.push({ host, terminal });
      terminal.open(host);
      terminal.onData((data) => {
        sent.push(data);
      });
      bed.addon.activate(terminal);
      const paste = vi.spyOn(terminal, "paste");

      await drop(bed, uriDrag());

      return {
        /** Lets the disk answer, with which the drop stops waiting. */
        answer: async (): Promise<void> => {
          stat.answer();
          await tick();
        },
        paste,
        /** What the terminal has sent to its program. */
        sent,
        terminal,
        /** Writes output of the program to the terminal, and waits for it. */
        write: async (output: string): Promise<void> =>
          new Promise((resolve) => {
            terminal.write(output, resolve);
          }),
      };
    }

    it("pastes a drop that waited while the terminal answered its program", async () => {
      const { answer, paste, sent, write } = await waitingDrop();

      // The program asks for the cursor position, for the device attributes
      // and for a mode, as a shell does when it draws its prompt.
      await write("\u001b[6n\u001b[c\u001b[?2026$p");
      await answer();

      expect(sent).toEqual([
        "\u001b[1;1R",
        "\u001b[?1;2c",
        "\u001b[?2026;2$y",
        `${DESKTOP}/b.png `,
      ]);
      expect(paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
      expect(notices()).toEqual([]);
    });

    it("pastes nothing of a drop that waited while the user typed", async () => {
      const { answer, paste, sent, terminal } = await waitingDrop();

      terminal.input("x");
      await answer();

      expect(sent).toEqual(["x"]);
      expect(paste).not.toHaveBeenCalled();
      expect(notices()).toEqual([TYPED_WHILE_WAITING]);
    });

    // Shift and F3 send what the terminal reports for a cursor in its first
    // row. The bytes do not tell the key from the report; that the terminal
    // says a key was pressed does.
    it("pastes nothing of a drop that waited while the user pressed a key that sends the bytes of a report", async () => {
      const { answer, paste, sent, terminal } = await waitingDrop();

      terminal.textarea?.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "F3",
          keyCode: 114,
          shiftKey: true,
        }),
      );
      await answer();

      expect(sent).toEqual(["\u001b[1;2R"]);
      expect(paste).not.toHaveBeenCalled();
      expect(notices()).toEqual([TYPED_WHILE_WAITING]);
    });
  });

  // === Drops one after another ===

  // The paste of the first drop is data to the terminal as well, and is not
  // taken for input of the user.
  it("pastes a drop that needs no lookup after an earlier one that does", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed();

    await drop(bed, uriDrag());
    bed.dragManager.draggable = fileDraggable("a.png");
    await drop(bed, vaultDrag());
    bed.dragManager.draggable = null;
    await drop(bed, nativeDrag([nativeFile("c.png", `${DESKTOP}/c.png`)]));
    expect(bed.paste).not.toHaveBeenCalled();
    stat.answer();
    await tick();

    expect(bed.paste.mock.calls).toEqual([
      [`${DESKTOP}/b.png `],
      [`${ESCAPED_VAULT}/a.png `],
      [`${DESKTOP}/c.png `],
    ]);
  });

  it("shows the notice of each drop in drop order", async () => {
    const stat = pendingStat();
    dragAndDropEnvironment.stat.mockReturnValue(stat.promise);
    const bed = createBed({
      draggable: {
        files: [vaultFile("gone.md"), vaultFile("here.md")],
        type: "files",
      },
      missing: ["gone.md"],
    });

    // A vault drag wins over the URI list it carries, so the draggable is
    // taken away for the first drop.
    const { draggable } = bed.dragManager;
    bed.dragManager.draggable = null;
    await drop(bed, uriDrag());
    bed.dragManager.draggable = draggable;
    await drop(bed, vaultDrag());
    stat.answer({ isDirectory: () => false, isFile: () => false });
    await tick();

    expect(notices()).toEqual([NO_PATHS, SKIPPED_PATHS]);
  });

  it("still takes a drop after one that failed", async () => {
    const failure = new Error("terminal is busy"),
      error = vi.spyOn(console, "error").mockImplementation(noop),
      bed = createBed();
    bed.paste.mockImplementationOnce(() => {
      throw failure;
    });

    await drop(bed, nativeDrag());
    await drop(bed, nativeDrag([nativeFile("c.png", `${DESKTOP}/c.png`)]));

    expect(error).toHaveBeenCalledExactlyOnceWith(failure);
    expect(bed.paste.mock.calls).toEqual([
      [`${DESKTOP}/b.png `],
      [`${DESKTOP}/c.png `],
    ]);
  });

  // === Drags out of VS Code and Edge, as measured on Windows ===

  describe("on Windows, with PowerShell", () => {
    /** Sets up the disk of the measured drags and a PowerShell terminal. */
    function createWindowsBed(): Bed {
      dragAndDropEnvironment.platform = "win32";
      // VS Code has no files in its data transfer; Edge has one for an image.
      dragAndDropEnvironment.webUtils = { getPathForFile: () => "" };
      onDisk({
        [`${WINDOWS_FOLDER}\\.obsidian\\workspace.json`]: "file",
        [`${WINDOWS_FOLDER}\\Images\\photo space.jpg`]: "file",
        [`${WINDOWS_FOLDER}\\Images\\photo.png`]: "file",
        [`${WINDOWS_FOLDER}\\Images\\second.png`]: "file",
        [`${WINDOWS_FOLDER}\\Notes`]: "directory",
        [`${WINDOWS_FOLDER}\\Notes\\Plain.md`]: "file",
        [`${WINDOWS_FOLDER}\\manifest.fixtures.json`]: "file",
      });
      return createBed({ executable: "powershell.exe" });
    }

    it.each<readonly [string, DragInit, readonly string[]]>([
      [
        "a file of VS Code's tree",
        vscodeDrag(VSCODE_TREE_TYPES, {
          [TEXT]: `${WINDOWS_FOLDER}\\Images\\photo.png`,
          [URI_LIST]: `${VSCODE_FOLDER}/Images/photo.png`,
          [VSCODE_URI_LIST]: `${VSCODE_FOLDER}/Images/photo.png`,
        }),
        [`${WINDOWS_FOLDER}\\Images\\photo.png `],
      ],
      [
        "a file of VS Code's tree with a space in its name",
        vscodeDrag(VSCODE_TREE_TYPES, {
          [TEXT]: `${WINDOWS_FOLDER}\\Images\\photo space.jpg`,
          [URI_LIST]: `${VSCODE_FOLDER}/Images/photo%20space.jpg`,
          [VSCODE_URI_LIST]: `${VSCODE_FOLDER}/Images/photo%20space.jpg`,
        }),
        [`'${WINDOWS_FOLDER}\\Images\\photo space.jpg' `],
      ],
      [
        // `text/uri-list` has only the first of them.
        "two files of VS Code's tree, each on its own",
        vscodeDrag(VSCODE_TREE_TYPES, {
          [TEXT]: `${WINDOWS_FOLDER}\\Images\\photo.png\r\n${WINDOWS_FOLDER}\\Images\\second.png`,
          [URI_LIST]: `${VSCODE_FOLDER}/Images/photo.png`,
          [VSCODE_URI_LIST]: `${VSCODE_FOLDER}/Images/photo.png\r\n${VSCODE_FOLDER}/Images/second.png`,
        }),
        [
          `${WINDOWS_FOLDER}\\Images\\photo.png `,
          `${WINDOWS_FOLDER}\\Images\\second.png `,
        ],
      ],
      [
        "a folder and a file of VS Code's tree, each on its own",
        vscodeDrag(VSCODE_TREE_TYPES, {
          [TEXT]: `${WINDOWS_FOLDER}\\manifest.fixtures.json\r\n${WINDOWS_FOLDER}\\Notes`,
          [URI_LIST]: `${VSCODE_FOLDER}/Notes`,
          [VSCODE_URI_LIST]: `${VSCODE_FOLDER}/Notes\r\n${VSCODE_FOLDER}/manifest.fixtures.json`,
        }),
        [
          `${WINDOWS_FOLDER}\\Notes `,
          `${WINDOWS_FOLDER}\\manifest.fixtures.json `,
        ],
      ],
      [
        // No `text/uri-list` and no `text/plain` at all.
        "an editor tab of VS Code",
        vscodeDrag(
          [
            "resourceurls",
            "chromium/x-drag-id",
            "codeeditors",
            VSCODE_URI_LIST,
          ],
          { [VSCODE_URI_LIST]: `${VSCODE_FOLDER}/Notes/Plain.md` },
        ),
        [`${WINDOWS_FOLDER}\\Notes\\Plain.md `],
      ],
      [
        // The place of the match comes as a fragment, in both lists.
        "a match in VS Code's search results",
        vscodeDrag(
          [
            TEXT,
            URI_LIST,
            "resourceurls",
            "chromium/x-drag-id",
            "codeeditors",
            VSCODE_URI_LIST,
          ],
          {
            [TEXT]: `${WINDOWS_FOLDER}\\.obsidian\\workspace.json`,
            [URI_LIST]: `${VSCODE_FOLDER}/.obsidian/workspace.json#251%2C29-251%2C34`,
            [VSCODE_URI_LIST]: `${VSCODE_FOLDER}/.obsidian/workspace.json#251%2C29-251%2C34`,
          },
        ),
        [`${WINDOWS_FOLDER}\\.obsidian\\workspace.json `],
      ],
      [
        "a link to a file in a page of Edge",
        {
          data: {
            [TEXT]: `${EDGE_FOLDER}/Notes/Plain.md`,
            [URI_LIST]: `${EDGE_FOLDER}/Notes/Plain.md`,
          },
          effectAllowed: "all",
          types: EDGE_TYPES,
        },
        [`${WINDOWS_FOLDER}\\Notes\\Plain.md `],
      ],
      [
        // The image itself comes as a file without a path.
        "an image of a file in a page of Edge",
        {
          data: {
            [TEXT]: `${EDGE_FOLDER}/Images/photo.png`,
            [URI_LIST]: `${EDGE_FOLDER}/Images/photo.png`,
          },
          effectAllowed: "all",
          files: [nativeFile("photo.png", "")],
          types: [...EDGE_TYPES, "Files"],
        },
        [`${WINDOWS_FOLDER}\\Images\\photo.png `],
      ],
    ])("pastes %s", async (_name, init, expected) => {
      const bed = createWindowsBed(),
        entered = bed.fire("dragenter", init),
        over = bed.fire("dragover", init),
        dropped = await drop(bed, init);

      for (const accepted of [entered, over]) {
        expect(accepted.event.defaultPrevented).toBe(true);
        expect(accepted.dataTransfer?.dropEffect).toBe("copy");
      }
      expect(bed.paste.mock.calls).toEqual(expected.map((text) => [text]));
      expect(bed.focus).toHaveBeenCalledOnce();
      expect(dropped.event.defaultPrevented).toBe(true);
      expect(dropped.reachedView).toBe(false);
      expect(notices()).toEqual([]);
    });

    it.each<readonly [string, DragInit]>([
      [
        "an untitled editor tab of VS Code",
        vscodeDrag(["codeeditors", VSCODE_URI_LIST, "chromium/x-drag-id"], {
          [VSCODE_URI_LIST]: "untitled:Untitled-1",
        }),
      ],
      [
        "a link to a web page in a page of Edge",
        {
          data: {
            [TEXT]: "https://example.com/some%20path/page?x=1&y=2#frag",
            [URI_LIST]: "https://example.com/some%20path/page?x=1&y=2#frag",
          },
          effectAllowed: "all",
          types: EDGE_TYPES,
        },
      ],
    ])(
      "pastes nothing for %s and says so, without letting the drop through",
      async (_name, init) => {
        const bed = createWindowsBed(),
          dropped = await drop(bed, init);

        expect(bed.paste).not.toHaveBeenCalled();
        expect(bed.focus).not.toHaveBeenCalled();
        expect(dragAndDropEnvironment.stat).not.toHaveBeenCalled();
        // VS Code would open the tab in a window of its own all the same, and
        // the browser would follow the link.
        expect(dropped.event.defaultPrevented).toBe(true);
        expect(dropped.reachedView).toBe(false);
        expect(notices()).toEqual([NO_PATHS]);
      },
    );
  });

  // === Without Electron or a file system ===

  describe("where Electron cannot be required, as on mobile", () => {
    it("pastes a file from the system by its legacy File.path", async () => {
      dragAndDropEnvironment.electron = false;
      const bed = createBed({ Addon: await loadAddon() });

      await drop(bed, nativeDrag([nativeFile("b.png", `${DESKTOP}/b.png`)]));

      expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
      expect(notices()).toEqual([]);
    });

    it("pastes nothing for a file without a path and says so", async () => {
      dragAndDropEnvironment.electron = false;
      const bed = createBed({ Addon: await loadAddon() }),
        dropped = await drop(bed, nativeDrag([nativeFile("image.png")]));

      expect(bed.paste).not.toHaveBeenCalled();
      expect(dropped.event.defaultPrevented).toBe(true);
      expect(notices()).toEqual([NO_PATHS]);
    });
  });

  describe("where the file system cannot be required", () => {
    it("leaves out every entry of a URI list and says so", async () => {
      dragAndDropEnvironment.fileSystem = false;
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        const bed = createBed({ Addon: await loadAddon() }),
          dropped = await drop(
            bed,
            uriDrag(desktopUriList(["a.png", "b.png"])),
          );
        // Node reports a rejection nobody handled after the microtasks of a tick.
        await tick();

        expect(bed.paste).not.toHaveBeenCalled();
        expect(dragAndDropEnvironment.stat).not.toHaveBeenCalled();
        expect(dropped.event.defaultPrevented).toBe(true);
        expect(notices()).toEqual([NO_PATHS]);
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });

    it("still pastes files from the system", async () => {
      dragAndDropEnvironment.fileSystem = false;
      const bed = createBed({ Addon: await loadAddon() });

      await drop(bed, nativeDrag());

      expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    });
  });

  // === One paste for a drop, or one for each path ===

  // One paste is how Claude Code tells several escaped paths apart. Measured
  // on macOS with zsh: one paste of fifty-seven paths was read whole.
  it.each<readonly [string, string, string]>([
    ["macOS", "darwin", "/bin/zsh"],
    ["Linux", "linux", "/bin/bash"],
  ])(
    "pastes several paths as one paste on %s",
    async (_name, platform, executable) => {
      dragAndDropEnvironment.platform = platform;
      const numbers = Array.from({ length: 19 }, (_value, index) =>
          String(index),
        ),
        bed = createBed({ executable });

      await drop(
        bed,
        nativeDrag(
          numbers.map((number) =>
            nativeFile("shot.png", `${DESKTOP}/shot ${number}.png`),
          ),
        ),
      );

      expect(bed.paste.mock.calls).toEqual([
        [numbers.map((number) => `${DESKTOP}/shot\\ ${number}.png `).join("")],
      ]);
      expect(bed.focus).toHaveBeenCalledOnce();
      expect(notices()).toEqual([]);
    },
  );

  describe("with a drop longer than a line of the terminal driver", () => {
    // Sixteen paths of 249 bytes and one more: 4095 bytes in all. A shell
    // without a line editor reads its line through the terminal driver, which
    // on Linux keeps 4095 bytes of it and discards the rest without a sign.
    // With `rm -r -- ` typed before, the line would end in the slash after
    // the folder of `note.txt`, and Enter would run it.
    const names = [
        ...Array.from(
          { length: 16 },
          (_value, index) =>
            `f${String(index).padStart(2, "0")}-${"a".repeat(240)}`,
        ),
        `${"D".repeat(80)}/note.txt`,
      ],
      paths = names.map((name) => `/tmp/${name}`),
      bytes = (text: string): number => new TextEncoder().encode(text).length;

    function longDrop(
      platform: string,
      executable: string,
      options: BedOptions = {},
    ): Bed {
      dragAndDropEnvironment.platform = platform;
      return createBed({
        draggable: { files: names.map(vaultFile), type: "files" },
        executable,
        fullPath: (path) => `/tmp/${path}`,
        ...options,
      });
    }

    /**
     * Expects one paste of the first paths that fit a line of the terminal
     * driver, each whole, and the notice that some were left out.
     *
     * @param line - the bytes the driver has for a line.
     */
    function expectFirstPathsOfLine(bed: Bed, line: number): void {
      expect(bed.paste).toHaveBeenCalledOnce();
      const pasted = String(bed.paste.mock.calls[0]?.[0]),
        words = pasted.trimEnd().split(" ");
      // 256 bytes of the line are left for what is typed before the drop.
      expect(bytes(pasted)).toBeLessThanOrEqual(line - 256);
      expect(pasted.endsWith(" ")).toBe(true);
      expect(words.length).toBeGreaterThan(0);
      expect(words).toEqual(paths.slice(0, words.length));
      // The next path would not have fitted.
      expect(bytes(`${pasted}${String(paths[words.length])} `)).toBeGreaterThan(
        line - 256,
      );
      expect(notices()).toEqual([SKIPPED_PATHS]);
    }

    it.each<readonly [string, string, string, number]>([
      ["dash as sh on Linux", "linux", "/bin/sh", 4096],
      ["dash on Linux", "linux", "/usr/bin/dash", 4096],
      ["dash on macOS", "darwin", "/bin/dash", 1024],
    ])(
      "pastes only the first paths that fit the line into %s, each whole, and says that some were left out",
      async (_name, platform, executable, line) => {
        const bed = longDrop(platform, executable);

        await drop(bed, vaultDrag());

        expectFirstPathsOfLine(bed, line);
      },
    );

    // The terminal shows before its program has started. A drop from then is
    // pasted the moment the program is there, when a shell has not set up
    // its line editor yet: it still reads its line through the terminal
    // driver, as dash does at any time.
    describe("that came before the terminal had its program", () => {
      /**
       * Makes a terminal whose program starts when the test says, and a
       * clock: the timers of the main window run before the program is
       * there, as they do while a drop waits for it.
       */
      function lateProgram(platform: string, executable: string) {
        vi.useFakeTimers();
        let started: () => void = noop;
        const program = new Promise<void>((resolve) => {
          started = resolve;
        });
        return {
          bed: longDrop(platform, executable, {
            attached: async () => program,
          }),
          start: async (): Promise<void> => {
            await vi.advanceTimersByTimeAsync(0);
            started();
            await vi.advanceTimersByTimeAsync(0);
          },
        };
      }

      it.each<readonly [string, string, string, number]>([
        ["zsh on macOS", "darwin", "/bin/zsh", 1024],
        ["bash on Linux", "linux", "/bin/bash", 4096],
        ["an unknown program on Linux", "linux", "", 4096],
      ])(
        "pastes only the first paths that fit the line into %s, each whole, and says that some were left out",
        async (_name, platform, executable, line) => {
          const { bed, start } = lateProgram(platform, executable);

          bed.fire("drop", vaultDrag());
          await start();

          expectFirstPathsOfLine(bed, line);
        },
      );

      // What counts is that the terminal had no program when the drop came,
      // not how long the drop then waited for one: here the program is there
      // in the task of the drop, before the window has run a timer.
      it("bounds a drop whose program is there before a timer has run", async () => {
        let started: () => void = noop;
        const program = new Promise<void>((resolve) => {
            started = resolve;
          }),
          bed = longDrop("darwin", "/bin/zsh", {
            attached: async () => program,
          });

        bed.fire("drop", vaultDrag());
        started();
        await tick();

        expectFirstPathsOfLine(bed, 1024);
      });

      it("bounds a drop that waits behind another one from before the program as well", async () => {
        const { bed, start } = lateProgram("darwin", "/bin/zsh"),
          { draggable } = bed.dragManager;

        bed.dragManager.draggable = null;
        bed.fire("drop", nativeDrag());
        bed.dragManager.draggable = draggable;
        bed.fire("drop", vaultDrag());
        await start();

        expect(bed.paste).toHaveBeenCalledTimes(2);
        expect(bed.paste.mock.calls[0]).toEqual([`${DESKTOP}/b.png `]);
        expect(bytes(String(bed.paste.mock.calls[1]?.[0]))).toBeLessThanOrEqual(
          1024 - 256,
        );
        expect(notices()).toEqual([SKIPPED_PATHS]);
      });

      // The drops that were held are pasted one after the other when the
      // program is there, into the one line that the terminal driver has:
      // they have its room between them, not each for itself.
      describe("with several drops held", () => {
        /** The text that is pasted for some of the long paths. */
        function text(from: number, to: number): string {
          return paths
            .slice(from, to)
            .map((path) => `${path} `)
            .join("");
        }

        /** Drops some of the long paths, each of 250 bytes as it is pasted. */
        function dropPaths(bed: Bed, from: number, to: number): void {
          bed.dragManager.draggable = {
            files: names.slice(from, to).map(vaultFile),
            type: "files",
          };
          bed.fire("drop", vaultDrag());
        }

        it("pastes no more than one line of all of them, each path whole, and says what a drop leaves out", async () => {
          const { bed, start } = lateProgram("darwin", "/bin/zsh");

          // 500 bytes each: one fits the 768 bytes of a line, two do not.
          dropPaths(bed, 0, 2);
          dropPaths(bed, 2, 4);
          await start();

          const pasted = bed.paste.mock.calls.map(([paste]) => paste);
          expect(pasted).toEqual([text(0, 2), text(2, 3)]);
          expect(bytes(pasted.join(""))).toBeLessThanOrEqual(1024 - 256);
          expect(notices()).toEqual([SKIPPED_PATHS]);
        });

        it("pastes nothing of a drop for which the line has no room left, and says so", async () => {
          const { bed, start } = lateProgram("darwin", "/bin/zsh");

          dropPaths(bed, 0, 3);
          dropPaths(bed, 3, 4);
          await start();

          const pasted = bed.paste.mock.calls.map(([paste]) => paste);
          expect(pasted).toEqual([text(0, 3)]);
          expect(bytes(pasted.join(""))).toBeLessThanOrEqual(1024 - 256);
          expect(notices()).toEqual([SKIPPED_PATHS]);
        });

        // The line is that of the driver, whoever reads it.
        it("counts what it pasted for the line on Linux as well", async () => {
          const { bed, start } = lateProgram("linux", "/bin/bash");

          // 3750 of the 3840 bytes of a line, and 500 more.
          dropPaths(bed, 0, 15);
          dropPaths(bed, 15, 17);
          await start();

          expect(bed.paste.mock.calls).toEqual([[text(0, 15)]]);
          expect(notices()).toEqual([SKIPPED_PATHS]);
        });

        it("gives a drop that finds the program there no part of that line", async () => {
          const { bed, start } = lateProgram("darwin", "/bin/zsh");

          dropPaths(bed, 0, 3);
          await start();
          dropPaths(bed, 3, 17);
          await vi.advanceTimersByTimeAsync(0);

          expect(bed.paste.mock.calls).toEqual([[text(0, 3)], [text(3, 17)]]);
          expect(notices()).toEqual([]);
        });
      });

      it("pastes every path of the next drop, which finds the program there", async () => {
        const { bed, start } = lateProgram("darwin", "/bin/zsh"),
          { draggable } = bed.dragManager;

        bed.dragManager.draggable = null;
        bed.fire("drop", nativeDrag());
        await start();
        bed.dragManager.draggable = draggable;
        bed.fire("drop", vaultDrag());
        await vi.advanceTimersByTimeAsync(0);

        expect(bed.paste.mock.calls).toEqual([
          [`${DESKTOP}/b.png `],
          [paths.map((path) => `${path} `).join("")],
        ]);
        expect(notices()).toEqual([]);
      });

      // A drag is over the terminal before it is dropped, and the terminal
      // is asked for its program when the first one is: the answer of a
      // terminal that has its program is there when the drop comes.
      it("pastes every path of a drop whose drag found the program there", async () => {
        const bed = longDrop("darwin", "/bin/zsh", {
          attached: async () => Promise.resolve(),
        });

        bed.fire("dragenter", vaultDrag());
        await tick();
        await drop(bed, vaultDrag());

        expect(bed.paste.mock.calls).toEqual([
          [paths.map((path) => `${path} `).join("")],
        ]);
        expect(notices()).toEqual([]);
      });

      it("pastes every path of a drop whose program came while its drag was over the terminal", async () => {
        const { bed, start } = lateProgram("darwin", "/bin/zsh");

        bed.fire("dragover", vaultDrag());
        await start();
        bed.fire("drop", vaultDrag());
        await vi.advanceTimersByTimeAsync(0);

        expect(bed.paste.mock.calls).toEqual([
          [paths.map((path) => `${path} `).join("")],
        ]);
        expect(notices()).toEqual([]);
      });

      it("bounds a drop whose drag was over a terminal that still has no program", async () => {
        const { bed, start } = lateProgram("darwin", "/bin/zsh");

        bed.fire("dragover", vaultDrag());
        bed.fire("drop", vaultDrag());
        await start();

        expectFirstPathsOfLine(bed, 1024);
      });

      // Only an answer that has come tells that the terminal has its
      // program. A drop that no drag over the terminal came before, which a
      // pointer cannot make, has none, and is taken for one from before the
      // program: it then errs on the side of fewer paths.
      it("bounds a drop that no drag came before, whose terminal has not answered yet", async () => {
        const bed = longDrop("darwin", "/bin/zsh", {
          attached: async () => Promise.resolve(),
        });

        await drop(bed, vaultDrag());

        expectFirstPathsOfLine(bed, 1024);
      });

      // Windows has no terminal driver that cuts a line.
      it("pastes every path on Windows", async () => {
        const { bed, start } = lateProgram("win32", "powershell.exe");

        bed.fire("drop", vaultDrag());
        await start();

        expect(bed.paste.mock.calls).toEqual(paths.map((path) => [`${path} `]));
        expect(notices()).toEqual([]);
      });
    });

    it.each<readonly [string, string, string]>([
      ["bash on Linux", "linux", "/bin/bash"],
      ["zsh on macOS", "darwin", "/bin/zsh"],
      // bash there, which edits its line itself.
      ["sh on macOS", "darwin", "/bin/sh"],
      ["an unknown program on Linux", "linux", ""],
    ])(
      "pastes every path at once into %s",
      async (_name, platform, executable) => {
        const bed = longDrop(platform, executable);

        await drop(bed, vaultDrag());

        expect(bed.paste.mock.calls).toEqual([
          [paths.map((path) => `${path} `).join("")],
        ]);
        expect(notices()).toEqual([]);
      },
    );

    // The drop stops at the first path that does not fit the line. So the
    // first path a drag can insert decides whether its drop inserts anything,
    // and the cursor must not promise what the drop then declines.
    describe("whose first path alone is longer than the line", () => {
      // 780 bytes under `/tmp`: more than the 768 that dash on macOS has.
      const LONG = `${"a".repeat(255)}/${"b".repeat(255)}/${"c".repeat(255)}/long.md`;

      /** A drag of vault files over a terminal on macOS. */
      function drag(executable: string, ...files: readonly string[]): Bed {
        return longDrop("darwin", executable, {
          draggable: { files: files.map(vaultFile), type: "files" },
        });
      }

      it.each<readonly [string, readonly string[]]>([
        ["that path alone", [LONG]],
        ["a short path after it", [LONG, "short.md"]],
        ["a path that cannot be written before it", ["a\tb.md", LONG]],
      ])(
        "refuses the drag of %s into dash, and its drop inserts nothing",
        async (_name, files) => {
          const bed = drag("/bin/dash", ...files);

          for (const type of OVER_TYPES) {
            expect(bed.fire(type, vaultDrag()).dataTransfer?.dropEffect).toBe(
              "none",
            );
          }
          expect(bed.setAction.mock.calls).toEqual([[null], [null]]);

          await drop(bed, vaultDrag());

          expect(bed.paste).not.toHaveBeenCalled();
          expect(notices()).toEqual([SKIPPED_PATHS]);
        },
      );

      it("accepts the drag of a short path before it into dash, and its drop inserts that one", async () => {
        const bed = drag("/bin/dash", "short.md", LONG);

        expect(bed.fire("dragover", vaultDrag()).dataTransfer?.dropEffect).toBe(
          "copy",
        );
        expect(bed.setAction).toHaveBeenCalledExactlyOnceWith(INSERT_PATH);

        await drop(bed, vaultDrag());

        expect(bed.paste.mock.calls).toEqual([["/tmp/short.md "]]);
        expect(notices()).toEqual([SKIPPED_PATHS]);
      });

      it("accepts the drag of that path into zsh, and its drop inserts it", async () => {
        const bed = drag("/bin/zsh", LONG);

        expect(bed.fire("dragover", vaultDrag()).dataTransfer?.dropEffect).toBe(
          "copy",
        );

        await drop(bed, vaultDrag());

        expect(bed.paste.mock.calls).toEqual([[`/tmp/${LONG} `]]);
        expect(notices()).toEqual([]);
      });
    });
  });

  // Claude Code tells quoted paths apart only when each is a paste of its own.
  it("pastes several paths as one paste each on Windows", async () => {
    dragAndDropEnvironment.platform = "win32";
    const numbers = Array.from({ length: 19 }, (_value, index) =>
        String(index),
      ),
      bed = createBed({ executable: "powershell.exe" });

    await drop(
      bed,
      nativeDrag(
        numbers.map((number) =>
          nativeFile("shot.png", `C:\\Users\\me\\Desktop\\shot ${number}.png`),
        ),
      ),
    );

    expect(bed.paste.mock.calls).toEqual(
      numbers.map((number) => [
        `'C:\\Users\\me\\Desktop\\shot ${number}.png' `,
      ]),
    );
    expect(bed.focus).toHaveBeenCalledOnce();
    expect(notices()).toEqual([]);
  });

  it.each<readonly [string, string, string, string, string]>([
    [
      "macOS",
      "darwin",
      "/bin/zsh",
      `${DESKTOP}/shot 1.png`,
      `${DESKTOP}/shot\\ 1.png `,
    ],
    [
      "Linux",
      "linux",
      "/bin/bash",
      "/home/me/shot 1.png",
      "/home/me/shot\\ 1.png ",
    ],
    [
      "Windows",
      "win32",
      "powershell.exe",
      "C:\\Users\\me\\Desktop\\shot 1.png",
      "'C:\\Users\\me\\Desktop\\shot 1.png' ",
    ],
    [
      "Windows under WSL, as the Linux path",
      "win32",
      "C:\\Windows\\System32\\wsl.exe",
      "C:\\Users\\me\\Desktop\\shot 1.png",
      "/mnt/c/Users/me/Desktop/shot\\ 1.png ",
    ],
  ])(
    "pastes a single path as one paste of that path on %s",
    async (_name, platform, executable, path, pasted) => {
      dragAndDropEnvironment.platform = platform;
      const bed = createBed({ executable });

      await drop(bed, nativeDrag([nativeFile("shot 1.png", path)]));

      expect(bed.paste.mock.calls).toEqual([[pasted]]);
      expect(bed.focus).toHaveBeenCalledOnce();
      expect(notices()).toEqual([]);
    },
  );

  // === Quoting for the shell of the profile ===

  // The pastes of two paths: one off Windows, and one for each path on it.
  it.each<readonly [string, string, string, string, readonly string[]]>([
    [
      "zsh on macOS",
      "darwin",
      "/bin/zsh",
      "/Users/me/Vault/",
      ["/Users/me/Vault/Assets/photo\\ 1.png /Users/me/Vault/b.png "],
    ],
    [
      "an unknown program on Linux",
      "linux",
      "",
      "/home/me/Vault/",
      ["/home/me/Vault/Assets/photo\\ 1.png /home/me/Vault/b.png "],
    ],
    [
      "PowerShell on Windows",
      "win32",
      "powershell",
      "C:\\Users\\me\\Vault\\",
      [
        "'C:\\Users\\me\\Vault\\Assets\\photo 1.png' ",
        "C:\\Users\\me\\Vault\\b.png ",
      ],
    ],
    [
      "Command Prompt",
      "win32",
      "C:\\Windows\\System32\\cmd.exe",
      "C:\\Users\\me\\Vault\\",
      [
        '"C:\\Users\\me\\Vault\\Assets\\photo 1.png" ',
        "C:\\Users\\me\\Vault\\b.png ",
      ],
    ],
    [
      "Git Bash",
      "win32",
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Users\\me\\Vault\\",
      [
        "'C:\\Users\\me\\Vault\\Assets\\photo 1.png' ",
        "'C:\\Users\\me\\Vault\\b.png' ",
      ],
    ],
    [
      "WSL, as Linux paths",
      "win32",
      "C:\\Windows\\System32\\wsl.exe",
      "C:\\Users\\me\\Vault\\",
      [
        "/mnt/c/Users/me/Vault/Assets/photo\\ 1.png ",
        "/mnt/c/Users/me/Vault/b.png ",
      ],
    ],
    [
      "an unknown program on Windows",
      "win32",
      "",
      "C:\\Users\\me\\Vault\\",
      [
        '"C:\\Users\\me\\Vault\\Assets\\photo 1.png" ',
        "C:\\Users\\me\\Vault\\b.png ",
      ],
    ],
  ])(
    "writes vault paths for %s",
    async (_name, platform, executable, root, pastes) => {
      dragAndDropEnvironment.platform = platform;
      const bed = createBed({
        draggable: {
          files: [vaultFile("Assets/photo 1.png"), vaultFile("b.png")],
          type: "files",
        },
        executable,
        fullPath: (path) =>
          root + (platform === "win32" ? path.replaceAll("/", "\\") : path),
      });

      await drop(bed, vaultDrag());

      expect(bed.paste.mock.calls).toEqual(pastes.map((paste) => [paste]));
    },
  );

  it("writes a file URI on Windows as a drive path for the shell", async () => {
    dragAndDropEnvironment.platform = "win32";
    onDisk({ "C:\\Users\\me\\My Pictures\\a.png": "file" });
    const bed = createBed({ executable: "pwsh.exe" });

    await drop(bed, uriDrag("file:///C:/Users/me/My%20Pictures/a.png"));

    expect(bed.paste.mock.calls).toEqual([
      ["'C:\\Users\\me\\My Pictures\\a.png' "],
    ]);
  });

  it("writes files from the system on Windows for the shell", async () => {
    dragAndDropEnvironment.platform = "win32";
    const bed = createBed({ executable: "C:\\Windows\\System32\\cmd.exe" });

    await drop(
      bed,
      nativeDrag([nativeFile("a b.png", "C:\\Users\\me\\Desktop\\a b.png")]),
    );

    expect(bed.paste.mock.calls).toEqual([
      ['"C:\\Users\\me\\Desktop\\a b.png" '],
    ]);
  });

  // nushell reads a backslash outside quotes as a character of the name.
  it("writes a path with a space in quotes for nushell", async () => {
    const bed = createBed({ executable: "/opt/homebrew/bin/nu" });

    await drop(bed, nativeDrag([nativeFile("b c.png", `${DESKTOP}/b c.png`)]));

    expect(bed.paste.mock.calls).toEqual([[`'${DESKTOP}/b c.png' `]]);
  });

  it("writes the Linux path for the launcher of a WSL distribution", async () => {
    dragAndDropEnvironment.platform = "win32";
    const bed = createBed({ executable: "ubuntu2404.exe" });

    await drop(
      bed,
      nativeDrag([nativeFile("a `b`.md", "C:\\Users\\me\\vault\\a `b`.md")]),
    );

    expect(bed.paste.mock.calls).toEqual([
      ["/mnt/c/Users/me/vault/a\\ \\`b\\`.md "],
    ]);
  });

  // === What the profile says beyond its shell ===

  describe("in a WSL terminal", () => {
    const WSL = "C:\\Windows\\System32\\wsl.exe",
      // The same name in two distributions, as Explorer gives the files.
      DEBIAN = "\\\\wsl.localhost\\Debian\\home\\me\\a.md",
      UBUNTU = "\\\\wsl.localhost\\Ubuntu\\home\\me\\a.md",
      both = nativeDrag([
        nativeFile("a.md", DEBIAN),
        nativeFile("a.md", UBUNTU),
      ]);

    beforeEach(() => {
      dragAndDropEnvironment.platform = "win32";
    });

    it.each<readonly [string, readonly string[]]>([
      ["-d", ["-d", "Ubuntu"]],
      ["--distribution", ["--cd", "~", "--distribution", "ubuntu"]],
    ])(
      "leaves out a file of another distribution than the one %s names, and says so",
      async (_name, args) => {
        const bed = createBed({ args, executable: WSL });

        await drop(bed, both);

        // In the Ubuntu of the terminal, `/home/me/a.md` is another file than
        // the one that was dragged out of Debian.
        expect(bed.paste.mock.calls).toEqual([["/home/me/a.md "]]);
        expect(notices()).toEqual([SKIPPED_PATHS]);
      },
    );

    // `wsl.exe ~ -d Ubuntu` starts the shell of Ubuntu in its home directory.
    it.each<readonly [string, string]>([
      ["its present name", "\\\\wsl.localhost"],
      ["its older name", "\\\\wsl$"],
    ])(
      "leaves out a file of another distribution, on the share under %s, when `~` comes before the option",
      async (_name, share) => {
        const bed = createBed({
          args: ["~", "-d", "Ubuntu"],
          executable: WSL,
        });

        await drop(
          bed,
          nativeDrag([
            nativeFile("a.md", `${share}\\Debian\\home\\me\\a.md`),
            nativeFile("b.md", `${share}\\Ubuntu\\home\\me\\b.md`),
          ]),
        );

        expect(bed.paste.mock.calls).toEqual([["/home/me/b.md "]]);
        expect(notices()).toEqual([SKIPPED_PATHS]);
      },
    );

    it("refuses the drag of a vault that is in another distribution", () => {
      const bed = createBed({
        args: ["-d", "Ubuntu"],
        draggable: fileDraggable("a.md"),
        executable: WSL,
        fullPath: (path) => `\\\\wsl.localhost\\Debian\\home\\me\\${path}`,
      });

      expect(bed.fire("dragover", vaultDrag()).dataTransfer?.dropEffect).toBe(
        "none",
      );
      expect(bed.setAction).toHaveBeenCalledExactlyOnceWith(null);
    });

    it.each<readonly [string, DragInit, string]>([
      [
        "a URI list",
        uriDrag("file:///C:/Users/me/My%20Pictures/a.png"),
        "/mnt/c/Users/me/My\\ Pictures/a.png ",
      ],
      [
        // Visual Studio Code writes the drive in lower case, with `%3A`.
        "a URI list of VS Code's kind",
        vscodeDrag([VSCODE_URI_LIST], {
          [VSCODE_URI_LIST]: "file:///c%3A/Users/me/My%20Pictures/a.png",
        }),
        "/mnt/c/Users/me/My\\ Pictures/a.png ",
      ],
    ])(
      "writes the Linux path of a file on a drive that comes as %s",
      async (_name, init, pasted) => {
        onDisk({ "C:\\Users\\me\\My Pictures\\a.png": "file" });
        const bed = createBed({ executable: WSL });

        await drop(bed, init);

        expect(bed.paste.mock.calls).toEqual([[pasted]]);
        expect(notices()).toEqual([]);
      },
    );

    // Known limit. An editor names a file of the distribution by a URI with
    // the share as its host, or with a scheme of its own. A URI with a host
    // is a network location, which is never looked up. The same file dragged
    // out of Explorer comes as a file of the system, and is inserted.
    it.each<readonly [string, DragInit]>([
      [
        "the share of the distribution as its host",
        uriDrag("file://wsl.localhost/Ubuntu/home/me/a.png"),
      ],
      [
        "the share under its older name as its host",
        uriDrag("file://wsl$/Ubuntu/home/me/a.png"),
      ],
      [
        "that share in a list of VS Code's kind",
        vscodeDrag([VSCODE_URI_LIST], {
          [VSCODE_URI_LIST]: "file://wsl.localhost/Ubuntu/home/me/a.png",
        }),
      ],
      [
        "the scheme of an editor that runs in the distribution",
        vscodeDrag([VSCODE_URI_LIST], {
          [VSCODE_URI_LIST]: "vscode-remote://wsl%2Bubuntu/home/me/a.png",
        }),
      ],
    ])(
      "inserts nothing for a file of a distribution that comes as a URI with %s, and looks nothing up",
      async (_name, init) => {
        const bed = createBed({ args: ["-d", "Ubuntu"], executable: WSL });

        await drop(bed, init);

        expect(bed.paste).not.toHaveBeenCalled();
        expect(dragAndDropEnvironment.stat).not.toHaveBeenCalled();
        expect(notices()).toEqual([NO_PATHS]);
      },
    );

    // Known limit. Without the option `wsl.exe` runs the default
    // distribution, whose name the profile does not tell.
    it("takes a file of any distribution for one of the terminal's when the profile names none", async () => {
      const bed = createBed({ executable: WSL });

      await drop(bed, both);

      // Two files, and one path in the distribution of the terminal.
      expect(bed.paste.mock.calls).toEqual([
        ["/home/me/a.md "],
        ["/home/me/a.md "],
      ]);
      expect(notices()).toEqual([]);
    });
  });

  // The developer console reads JavaScript, where a path is a string.
  it.each<readonly [string, string, string, string]>([
    ["macOS", "darwin", `${DESKTOP}/My Note.md`, `"${DESKTOP}/My Note.md" `],
    [
      "Windows",
      "win32",
      "C:\\Users\\me\\My Note.md",
      '"C:\\\\Users\\\\me\\\\My Note.md" ',
    ],
  ])(
    "writes a path for the developer console on %s as a string of JavaScript",
    async (_name, platform, path, pasted) => {
      dragAndDropEnvironment.platform = platform;
      const bed = createBed({
        profile: Settings.Profile.DEFAULTS.developerConsole,
      });

      await drop(bed, nativeDrag([nativeFile("My Note.md", path)]));

      expect(bed.paste.mock.calls).toEqual([[pasted]]);
      expect(notices()).toEqual([]);
    },
  );

  // So do the prompts of node and python, which a profile can start as its
  // program: the escapes of a shell are no string to them.
  it.each<readonly [string, string, string, string, string]>([
    [
      "python3 on macOS",
      "darwin",
      "/usr/bin/python3",
      `${DESKTOP}/My Note.md`,
      `"${DESKTOP}/My Note.md" `,
    ],
    [
      "node on Linux",
      "linux",
      "/usr/bin/node",
      "/home/me/My Note.md",
      '"/home/me/My Note.md" ',
    ],
    [
      "python on Windows",
      "win32",
      "C:\\Python313\\python.exe",
      "C:\\Users\\me\\My Note.md",
      '"C:\\\\Users\\\\me\\\\My Note.md" ',
    ],
  ])(
    "writes a path for %s as a string, as for the developer console",
    async (_name, platform, executable, path, pasted) => {
      dragAndDropEnvironment.platform = platform;
      const bed = createBed({ executable });

      await drop(bed, nativeDrag([nativeFile("My Note.md", path)]));

      expect(bed.paste.mock.calls).toEqual([[pasted]]);
      expect(notices()).toEqual([]);
    },
  );

  it.each<Settings.Profile["type"]>(["", "invalid"])(
    "writes a path for a profile of type %j, which names no program, as for an unknown one",
    async (type) => {
      const bed = createBed({ profile: Settings.Profile.DEFAULTS[type] });

      await drop(
        bed,
        nativeDrag([nativeFile("b c.png", `${DESKTOP}/b c.png`)]),
      );

      expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b\\ c.png `]]);
    },
  );

  it("writes a path as for an unknown program without a profile", async () => {
    const bed = createBed(),
      { paste, terminal } = fakeTerminal(),
      addon = new DragAndDropAddon(bed.context, bed.element);
    pastes.push(paste);
    addons.push(addon);
    bed.addon.dispose();
    addon.activate(terminal);

    await drop(bed, nativeDrag([nativeFile("b c.png", `${DESKTOP}/b c.png`)]));

    expect(paste.mock.calls).toEqual([[`${DESKTOP}/b\\ c.png `]]);
  });

  // === Notices ===

  it("shows its notices as the plugin's other notices are shown", async () => {
    const bed = createBed();

    await drop(bed, nativeDrag([nativeFile("image.png")]));

    expect(notice2).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
      NOTICE_TIMEOUT,
      bed.context,
    );
  });

  // === Obsidian without the private drag manager ===

  describe.each<readonly [string, Readonly<Record<string, unknown>>]>([
    ["no drag manager", {}],
    ["a null drag manager", { dragManager: null }],
    ["a drag manager that is not an object", { dragManager: "manager" }],
    ["a drag manager without a draggable", { dragManager: {} }],
    ["an undefined draggable", { dragManager: { draggable: void 0 } }],
  ])("in an app with %s", (_name, app) => {
    it.each(DRAG_TYPES)(
      "leaves %s of a vault drag untouched without throwing",
      async (type) => {
        const bed = createBed({ app }),
          fired = bed.fire(type, vaultDrag());
        await tick();

        expect(fired.event.defaultPrevented).toBe(false);
        expect(fired.reachedView).toBe(true);
        expect(bed.paste).not.toHaveBeenCalled();
      },
    );

    it("still pastes files from the system", async () => {
      const bed = createBed({ app });

      await drop(bed, nativeDrag());

      expect(bed.paste.mock.calls).toEqual([[`${DESKTOP}/b.png `]]);
    });
  });
});

describe("FollowThemeAddon", () => {
  // Colours are `rgb(…)` / `rgba(…)` only: happy-dom does not normalise hex
  // or names, which the addon cannot read.
  const PRIMARY = "rgb(10, 20, 30)",
    TEXT = "rgb(200, 210, 220)",
    ACCENT = "rgb(120, 60, 255)",
    PANE = "rgb(40, 50, 60)",
    OTHER_PANE = "rgb(70, 80, 90)",
    // A colour of a syntax that the addon cannot parse, as `color-mix` gives.
    UNREADABLE = "color(srgb 0.1 0.2 0.3)",
    // The variables of the light theme, after a switch from the dark one.
    LIGHT_PRIMARY = "rgb(250, 250, 250)",
    LIGHT_TEXT = "rgb(30, 30, 30)",
    // The classes Obsidian puts on `body` for its light and dark themes.
    THEME_CLASSES = ["theme-dark", "theme-light"] as const,
    VARIABLES = [
      "--background-primary",
      "--background-secondary",
      "--interactive-accent",
      "--text-normal",
    ] as const;

  /** A pane of the workspace and its `.view-content`, which paints nothing. */
  interface Pane {
    readonly content: HTMLElement;
    readonly element: HTMLElement;
  }

  /** What a test drives: the addon, its terminal, and the stubbed workspace. */
  interface Bed {
    readonly addon: FollowThemeAddon;
    /** Calls `app.setAccentColor`, which the addon has patched. */
    readonly accent: (color: string) => void;
    /** Runs the handlers of the workspace event `name` still registered. */
    readonly fire: (name: string) => void;
    /** Tells the addon that its element moved to the window it is in now. */
    readonly migrate: () => void;
    readonly offref: Mock<(ref: object) => void>;
    readonly on: Mock<(name: string, callback: () => void) => object>;
    readonly onWindowMigrated: Mock<
      (follower: (win: Window) => unknown) => () => void
    >;
    /** Every ref `on` returned, in order. */
    readonly refs: readonly object[];
    readonly terminal: Terminal;
    /** Every function `onWindowMigrated` returned, in order. */
    readonly unfollows: readonly Mock<() => void>[];
  }

  // Every addon a test made, disposed after it.
  const addons: FollowThemeAddon[] = [],
    // Every element a test put in the main document, removed after it.
    placed: HTMLElement[] = [],
    // Every relay to a pop-out window a test started, stopped after it.
    relays: MutationObserver[] = [];

  /** Sets the theme variables of a window on its `body`. */
  function setVariables(
    body: HTMLElement,
    variables: Readonly<Record<string, string>>,
  ): void {
    for (const [name, value] of Object.entries(variables)) {
      body.style.setProperty(name, value);
    }
  }

  /** A pane painted `color` (none for `""`), put in `parent`. */
  function pane(color: string, parent: HTMLElement = document.body): Pane {
    const doc = parent.ownerDocument,
      element = parent.appendChild(doc.createElement("div")),
      content = element.appendChild(doc.createElement("div"));
    element.style.backgroundColor = color;
    content.classList.add("view-content");
    if (parent === document.body) {
      placed.push(element);
    }
    return { content, element };
  }

  /** The element of a terminal view, put in `parent`. */
  function terminalElement(parent: HTMLElement): HTMLElement {
    const element = parent.appendChild(
      parent.ownerDocument.createElement("div"),
    );
    element.classList.add("terminal:terminal");
    if (parent === document.body) {
      placed.push(element);
    }
    return element;
  }

  /** A window of its own in a frame, as a pop-out window is. */
  function popoutDocument(parent: HTMLElement): Document {
    const frame = parent.appendChild(document.createElement("iframe")),
      { contentDocument } = frame;
    if (
      !contentDocument ||
      contentDocument.defaultView === null ||
      contentDocument.defaultView === document.defaultView
    ) {
      throw new Error("no window of its own for the pop-out");
    }
    return contentDocument;
  }

  /**
   * Gives `popout` the classes and `--*` properties of the main window's
   * `body`, now and after every change to them, as Obsidian does for a pop-out
   * window: through a `MutationObserver`, so a change reaches the pop-out a
   * microtask after it was made. Obsidian makes the change and fires
   * `css-change` at once, so its handlers run before the pop-out has it.
   */
  function relayBody(popout: Document): void {
    const copy = (): void => {
        const { className, style } = document.body;
        popout.body.className = className;
        for (let index = 0; index < style.length; index++) {
          const name = style.item(index);
          if (name.startsWith("--")) {
            popout.body.style.setProperty(name, style.getPropertyValue(name));
          }
        }
      },
      observer = new MutationObserver(copy);
    observer.observe(document.body, {
      attributeFilter: ["class", "style"],
      attributes: true,
    });
    relays.push(observer);
    copy();
  }

  /**
   * Switches the main window to the light theme as `app.changeTheme` does:
   * its classes and variables change, then `css-change` fires at once.
   */
  function switchToLight(bed: Bed): void {
    setVariables(document.body, {
      "--background-primary": LIGHT_PRIMARY,
      "--text-normal": LIGHT_TEXT,
    });
    document.body.classList.replace("theme-dark", "theme-light");
    bed.fire("css-change");
  }

  /**
   * A terminal in a pop-out window whose `body` Obsidian relays from the main
   * window, which is on the dark theme.
   */
  function popoutTerminal(options: FollowThemeAddon.Options = {}): Bed {
    document.body.classList.add("theme-dark");
    const popout = popoutDocument(pane("").content);
    relayBody(popout);
    return createBed(terminalElement(pane("", popout.body).content), options);
  }

  /**
   * Makes the main window compute a `background-color: var(…)` whose
   * variable is unset as Chromium does, transparent; happy-dom gives `""`.
   * This is how the addon resolves a variable that is not set.
   */
  function computeUnsetVariablesAsChromium(): void {
    const original = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (element, pseudo) => {
        const style = original(element, pseudo);
        return element instanceof HTMLElement &&
          element.style.backgroundColor.startsWith("var(") &&
          style.backgroundColor === ""
          ? new Proxy(style, {
              get: (styles, key): unknown =>
                key === "backgroundColor"
                  ? "rgba(0, 0, 0, 0)"
                  : Reflect.get(styles, key, styles),
            })
          : style;
      },
    );
  }

  /**
   * Makes the main window report `raw` as the computed background of
   * `target`, as a browser that serialises it so would; every other element
   * and property reads as before.
   */
  function serializeBackground(target: HTMLElement, raw: string): void {
    const original = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (element, pseudo) => {
        const style = original(element, pseudo);
        return element === target
          ? new Proxy(style, {
              get: (styles, key): unknown =>
                key === "backgroundColor"
                  ? raw
                  : Reflect.get(styles, key, styles),
            })
          : style;
      },
    );
  }

  /**
   * Activates an addon for `element` on a stubbed workspace. Obsidian gives
   * every element `onWindowMigrated`; happy-dom does not, so it is stubbed.
   */
  function createBed(
    element: HTMLElement,
    options: FollowThemeAddon.Options = {},
    terminalOptions: { readonly allowTransparency?: boolean } = {},
  ): Bed {
    const handlers = new Map<
        object,
        { readonly callback: () => void; readonly name: string }
      >(),
      refs: object[] = [],
      on = vi.fn((name: string, callback: () => void): object => {
        // Told apart by `index` too: matchers compare refs by their fields.
        const ref = { index: refs.length, name };
        handlers.set(ref, { callback, name });
        refs.push(ref);
        return ref;
      }),
      offref = vi.fn((ref: object): void => {
        handlers.delete(ref);
      }),
      followers = new Set<(win: Window) => unknown>(),
      unfollows: Mock<() => void>[] = [],
      onWindowMigrated = vi.fn(
        (follower: (win: Window) => unknown): (() => void) => {
          followers.add(follower);
          const unfollow = vi.fn((): void => {
            followers.delete(follower);
          });
          unfollows.push(unfollow);
          return unfollow;
        },
      ),
      app = { setAccentColor: vi.fn(), workspace: { offref, on } },
      context = {
        app,
        language: { value: { t: vi.fn(() => "") } },
      } as unknown as PluginContext,
      terminal = {
        options: { theme: {}, ...terminalOptions },
      } as unknown as Terminal,
      addon = new FollowThemeAddon(context, element, options);
    Object.assign(element, { onWindowMigrated });
    addons.push(addon);
    addon.activate(terminal);
    return {
      accent: (color): void => {
        app.setAccentColor(color);
      },
      addon,
      fire: (name): void => {
        for (const handler of [...handlers.values()]) {
          if (handler.name === name) {
            handler.callback();
          }
        }
      },
      migrate: (): void => {
        const win = element.ownerDocument.defaultView;
        if (win === null) {
          throw new Error("the element is in no window");
        }
        for (const follower of [...followers]) {
          follower(win);
        }
      },
      offref,
      on,
      onWindowMigrated,
      refs,
      terminal,
      unfollows,
    };
  }

  beforeEach(() => {
    setVariables(document.body, {
      "--background-primary": PRIMARY,
      "--interactive-accent": ACCENT,
      "--text-normal": TEXT,
    });
  });

  afterEach(() => {
    for (const addon of addons.splice(0)) {
      addon.dispose();
    }
    for (const relay of relays.splice(0)) {
      relay.disconnect();
    }
    for (const element of placed.splice(0)) {
      element.remove();
    }
    for (const name of VARIABLES) {
      document.body.style.removeProperty(name);
    }
    document.body.classList.remove(...THEME_CLASSES);
    vi.restoreAllMocks();
  });

  describe("refresh", () => {
    it("is callable after activate", () => {
      expect(FollowThemeAddon.prototype).toHaveProperty("refresh");
      expect(typeof FollowThemeAddon.prototype.refresh).toBe("function");
    });
  });

  it("takes the background of the pane it sits in", () => {
    const bed = createBed(terminalElement(pane(PANE).content));

    expect(bed.terminal.options.theme?.background).toBe(PANE);
  });

  it("falls back to --background-primary when no ancestor paints one", () => {
    const bed = createBed(terminalElement(pane("").content));

    expect(bed.terminal.options.theme?.background).toBe(PRIMARY);
  });

  it("skips ancestors that paint nothing", () => {
    const outer = pane(PANE),
      transparent = pane("transparent", outer.content),
      clear = pane("rgba(0, 0, 0, 0)", transparent.content),
      bed = createBed(terminalElement(clear.content));

    expect(bed.terminal.options.theme?.background).toBe(PANE);
  });

  it("blends a translucent pane over the opaque one behind it", () => {
    const base = pane("rgb(200, 100, 0)"),
      layer = pane("rgba(0, 0, 0, 0.5)", base.content),
      bed = createBed(terminalElement(layer.content));

    expect(bed.terminal.options.theme?.background).toBe("rgb(100, 50, 0)");
  });

  it("blends translucent panes from the opaque one outward", () => {
    // Black over the base first, then white over that: the reverse order
    // would give rgb(64, 64, 64).
    const base = pane("rgb(0, 0, 0)"),
      outer = pane("rgba(0, 0, 0, 0.5)", base.content),
      inner = pane("rgba(255, 255, 255, 0.5)", outer.content),
      bed = createBed(terminalElement(inner.content));

    expect(bed.terminal.options.theme?.background).toBe("rgb(128, 128, 128)");
  });

  it("blends a translucent pane when the terminal does not allow transparency", () => {
    const base = pane("rgb(200, 100, 0)"),
      layer = pane("rgba(0, 0, 0, 0.5)", base.content),
      bed = createBed(
        terminalElement(layer.content),
        {},
        { allowTransparency: false },
      );

    // xterm drops the alpha then, so the blend is what the user sees.
    expect(bed.terminal.options.theme?.background).toBe("rgb(100, 50, 0)");
  });

  it("keeps a translucent pane see-through when the terminal allows transparency", () => {
    setVariables(document.body, {
      "--background-primary": "rgba(10, 20, 30, 0.5)",
    });
    const base = pane("rgb(200, 100, 0)"),
      layer = pane("rgba(0, 0, 0, 0.5)", base.content),
      bed = createBed(
        terminalElement(layer.content),
        {},
        { allowTransparency: true },
      );

    expect(bed.terminal.options.theme?.background).toBe(
      "rgba(10, 20, 30, 0.5)",
    );
  });

  it("reads painted panes without adding elements to the document", () => {
    const base = pane(PANE),
      layer = pane("rgba(0, 0, 0, 0.5)", base.content),
      bed = createBed(terminalElement(layer.content)),
      before = bed.terminal.options.theme,
      appendChild = vi.spyOn(document.body, "appendChild");

    bed.fire("layout-change");

    expect(appendChild).not.toHaveBeenCalled();
    expect(bed.terminal.options.theme).toBe(before);
  });

  it("still reads a pane colour serialised another way", () => {
    const where = pane(PANE),
      element = terminalElement(where.content);
    serializeBackground(where.element, "rgb(40,50,60)");
    const bed = createBed(element),
      appendChild = vi.spyOn(document.body, "appendChild");

    expect(bed.terminal.options.theme?.background).toBe(PANE);

    // Read by the browser, through an element of its own.
    bed.fire("layout-change");

    expect(appendChild).toHaveBeenCalled();
  });

  it("keeps today's value when nothing behind is opaque", () => {
    const outer = pane("rgba(0, 0, 0, 0.5)"),
      inner = pane("rgba(0, 0, 0, 0.5)", outer.content),
      bed = createBed(terminalElement(inner.content));

    expect(bed.terminal.options.theme?.background).toBe(PRIMARY);
  });

  it("writes nothing while the window's stylesheets have not loaded", () => {
    // Before `app.css` applies, no pane is painted and the variables are
    // unset: Chromium resolves the background to transparent.
    document.body.style.removeProperty("--background-primary");
    document.body.style.removeProperty("--text-normal");
    computeUnsetVariablesAsChromium();
    const bed = createBed(terminalElement(pane("").content));

    expect(bed.terminal.options.theme).toEqual({});
  });

  it("writes nothing while the background variable is unset, even with a foreground", () => {
    // A theme's `<style>` applies at once and may set the foreground, while
    // the background variable still waits for `app.css`.
    document.body.style.removeProperty("--background-primary");
    computeUnsetVariablesAsChromium();
    const bed = createBed(terminalElement(pane("").content));

    expect(bed.terminal.options.theme).toEqual({});

    setVariables(document.body, { "--background-primary": PRIMARY });
    bed.fire("layout-change");

    expect(bed.terminal.options.theme?.background).toBe(PRIMARY);
    expect(bed.terminal.options.theme?.foreground).toBe(TEXT);
  });

  it("writes a transparent background a theme sets, as before", () => {
    // `transparent` as Chromium computes it; happy-dom keeps the keyword.
    setVariables(document.body, { "--background-primary": "rgba(0, 0, 0, 0)" });
    const bed = createBed(terminalElement(pane("").content));

    expect(bed.terminal.options.theme?.background).toBe("rgba(0, 0, 0, 0)");
    expect(bed.terminal.options.theme?.foreground).toBe(TEXT);
  });

  it("uses the variable when the caller names one", () => {
    setVariables(document.body, { "--background-secondary": "rgb(1, 2, 3)" });
    const bed = createBed(terminalElement(pane(PANE).content), {
      bgVar: "--background-secondary",
    });

    expect(bed.terminal.options.theme?.background).toBe("rgb(1, 2, 3)");
  });

  it("follows the tab to another pane on layout-change", () => {
    const from = pane(PANE),
      to = pane(OTHER_PANE),
      element = terminalElement(from.content),
      bed = createBed(element),
      before = bed.terminal.options.theme;

    to.content.appendChild(element);

    expect(bed.terminal.options.theme).toBe(before);

    bed.fire("layout-change");
    const after = bed.terminal.options.theme;

    expect(after?.background).toBe(OTHER_PANE);
    expect(after).not.toBe(before);

    bed.fire("layout-change");

    expect(bed.terminal.options.theme).toBe(after);
  });

  it("reads only the background on a layout change that keeps it", () => {
    const bed = createBed(terminalElement(pane(PANE).content)),
      before = bed.terminal.options.theme,
      getComputedStyle = vi.spyOn(window, "getComputedStyle"),
      // Foreground and accent are read on `body`; this background is not.
      readBody = (): boolean =>
        getComputedStyle.mock.calls.some(
          ([target]) => target === document.body,
        );

    bed.fire("layout-change");

    expect(readBody()).toBe(false);
    expect(bed.terminal.options.theme).toBe(before);

    bed.fire("css-change");

    expect(readBody()).toBe(true);
  });

  it("tries again on the next layout change after a read before styles loaded", () => {
    const element = terminalElement(pane(PANE).content),
      bed = createBed(element),
      to = pane("");
    document.body.style.removeProperty("--background-primary");
    computeUnsetVariablesAsChromium();
    to.content.appendChild(element);
    bed.fire("layout-change");

    expect(bed.terminal.options.theme?.background).toBe(PANE);

    to.element.style.backgroundColor = OTHER_PANE;
    bed.fire("layout-change");

    expect(bed.terminal.options.theme?.background).toBe(OTHER_PANE);
  });

  it("derives the theme again on a layout change after refresh(true)", () => {
    // Mutable: whether Follow theme is on, as the profile says.
    let followed = true;
    const bed = createBed(terminalElement(pane(PANE).content), {
      enabled: () => followed,
    });
    followed = false;
    bed.addon.refresh(true);
    // While Follow theme is off, the view gives back the profile's theme.
    Object.assign(bed.terminal.options, { theme: {} });
    followed = true;

    bed.fire("layout-change");
    const after = bed.terminal.options.theme;

    expect(after?.background).toBe(PANE);

    bed.fire("layout-change");

    expect(bed.terminal.options.theme).toBe(after);
  });

  it("still follows css-change", () => {
    const where = pane(PANE),
      bed = createBed(terminalElement(where.content));

    where.element.style.backgroundColor = OTHER_PANE;
    bed.fire("css-change");

    expect(bed.terminal.options.theme?.background).toBe(OTHER_PANE);
  });

  it("picks the cursor against the pane, not the main area", () => {
    setVariables(document.body, {
      "--background-primary": "rgb(255, 255, 255)",
      "--interactive-accent": "rgb(30, 30, 30)",
      "--text-normal": "rgb(230, 230, 230)",
    });
    const inPane = createBed(terminalElement(pane("rgb(20, 20, 20)").content)),
      inMain = createBed(terminalElement(document.body));

    // The accent fails 3:1 on the dark pane; the text passes.
    expect(inPane.terminal.options.theme?.cursor).toBe("rgb(230, 230, 230)");
    expect(inPane.terminal.options.theme?.selectionBackground).not.toBe(
      inMain.terminal.options.theme?.selectionBackground,
    );
  });

  it("does nothing while Follow theme is off", () => {
    const getComputedStyle = vi.spyOn(window, "getComputedStyle"),
      bed = createBed(terminalElement(pane(PANE).content), {
        enabled: () => false,
      });

    bed.fire("layout-change");

    expect(bed.terminal.options.theme).toEqual({});
    expect(getComputedStyle).not.toHaveBeenCalled();
  });

  it("stops listening on dispose", () => {
    const where = pane(PANE),
      bed = createBed(terminalElement(where.content)),
      refs = new Map(
        bed.on.mock.calls.map(([name], index) => [
          name,
          bed.on.mock.results[index]?.value,
        ]),
      );

    bed.addon.dispose();

    expect([...refs.keys()]).toEqual(
      expect.arrayContaining(["css-change", "layout-change"]),
    );
    expect(bed.offref.mock.calls).toEqual(
      expect.arrayContaining([
        [refs.get("css-change")],
        [refs.get("layout-change")],
      ]),
    );

    const written = bed.terminal.options.theme;
    where.element.style.backgroundColor = OTHER_PANE;
    bed.fire("css-change");
    bed.fire("layout-change");

    expect(bed.terminal.options.theme).toBe(written);
  });

  it("stops listening for every activation on dispose", () => {
    const bed = createBed(terminalElement(pane(PANE).content));
    bed.addon.activate(bed.terminal);

    bed.addon.dispose();

    expect(bed.on.mock.calls.map(([name]) => name).sort()).toEqual([
      "css-change",
      "css-change",
      "layout-change",
      "layout-change",
    ]);
    expect(bed.offref).toHaveBeenCalledTimes(4);
    for (const ref of bed.refs) {
      expect(bed.offref.mock.calls.some(([removed]) => removed === ref)).toBe(
        true,
      );
    }
    expect(bed.unfollows).toHaveLength(2);
    for (const unfollow of bed.unfollows) {
      expect(unfollow).toHaveBeenCalledOnce();
    }
  });

  it("reads styles through the element's own window", () => {
    const popout = popoutDocument(pane(PANE).content);
    setVariables(popout.body, {
      "--background-primary": "rgb(5, 6, 7)",
      "--text-normal": TEXT,
    });
    const element = terminalElement(pane(OTHER_PANE, popout.body).content),
      mainWindow = vi.spyOn(window, "getComputedStyle"),
      created = vi.spyOn(popout, "createElement"),
      bed = createBed(element);

    expect(bed.terminal.options.theme?.background).toBe(OTHER_PANE);
    expect(mainWindow).not.toHaveBeenCalled();
    // The unset accent needs a div to resolve its variable. RGB parsing uses spans.
    for (const tag of ["div", "span"]) {
      expect(
        created.mock.results.some(
          (result) =>
            result.type === "return" &&
            result.value.localName === tag &&
            result.value.ownerDocument === popout,
        ),
      ).toBe(true);
    }
  });

  it("keeps an unparseable background colour out of the pop-out's body", () => {
    const popout = popoutDocument(pane("").content),
      element = terminalElement(popout.body);
    setVariables(popout.body, {
      "--background-primary": "1px",
      "--interactive-accent": ACCENT,
      "--text-normal": TEXT,
    });
    const created = vi.spyOn(popout, "createElement"),
      changes = new MutationObserver(noop);
    changes.observe(popout.body, { childList: true, subtree: true });
    try {
      const bed = createBed(element, { bgVar: "--background-primary" });
      expect(created.mock.calls.map(([tag]) => tag)).toContain("span");
      expect(bed.terminal.options.theme).toEqual({});
      expect(changes.takeRecords()).toEqual([]);
    } finally {
      changes.disconnect();
    }
  });

  it("reads the theme again when the terminal moves to another window", () => {
    const element = terminalElement(pane(PANE).content),
      bed = createBed(element),
      popout = popoutDocument(pane("").content);
    setVariables(popout.body, {
      "--background-primary": "rgb(5, 6, 7)",
      "--interactive-accent": ACCENT,
      "--text-normal": TEXT,
    });
    pane(OTHER_PANE, popout.body).content.appendChild(element);

    bed.migrate();

    expect(bed.terminal.options.theme?.background).toBe(OTHER_PANE);
  });

  it("follows a theme switch in a pop-out window once Obsidian relays it there", async () => {
    const bed = popoutTerminal();

    expect(bed.terminal.options.theme?.background).toBe(PRIMARY);

    switchToLight(bed);
    await microtasks();

    expect(bed.terminal.options.theme?.background).toBe(LIGHT_PRIMARY);
    expect(bed.terminal.options.theme?.foreground).toBe(LIGHT_TEXT);
  });

  it("follows an accent colour in a pop-out window once Obsidian relays it there", async () => {
    // Bright enough on the dark background to be the cursor.
    const accent = "rgb(255, 200, 0)",
      bed = popoutTerminal();

    expect(bed.terminal.options.theme?.cursor).toBe(ACCENT);

    setVariables(document.body, { "--interactive-accent": accent });
    bed.accent(accent);
    await microtasks();

    expect(bed.terminal.options.theme?.cursor).toBe(accent);
  });

  it("writes nothing after dispose for a switch in a pop-out window", async () => {
    const bed = popoutTerminal(),
      written = bed.terminal.options.theme;

    switchToLight(bed);
    bed.addon.dispose();
    await microtasks();

    expect(bed.terminal.options.theme).toBe(written);
  });

  it("falls back when a pane colour cannot be read", () => {
    const outer = pane(PANE),
      unreadable = pane("", outer.content),
      element = terminalElement(unreadable.content);
    serializeBackground(unreadable.element, UNREADABLE);
    const bed = createBed(element);

    // Not skipped: the layer it cannot read may be opaque.
    expect(bed.terminal.options.theme?.background).toBe(PRIMARY);
  });
});

describe("RendererAddon", () => {
  let Addon: typeof RendererAddon;
  beforeEach(async () => {
    vi.resetModules();
    // Load a fresh class because its loss history outlives every pane in a test.
    const addons = await import("../../../src/terminal/emulator-addons.js");
    Addon = addons.RendererAddon;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function canvasRenderer() {
    return {
      activate: vi.fn<CanvasAddon["activate"]>(),
      clearTextureAtlas: vi.fn(),
      dispose: vi.fn(),
      onAddTextureAtlasCanvas: vi.fn<CanvasAddon["onAddTextureAtlasCanvas"]>(),
      onChangeTextureAtlas: vi.fn<CanvasAddon["onChangeTextureAtlas"]>(),
    };
  }

  function setup() {
    const terminal = new Terminal(),
      container = document.createElement("div"),
      element = container.appendChild(document.createElement("div")),
      width = vi.spyOn(container, "clientWidth", "get").mockReturnValue(100),
      height = vi.spyOn(container, "clientHeight", "get").mockReturnValue(80),
      canvas = vi.fn(canvasRenderer),
      loseContext = vi.fn(),
      isContextLost = vi.fn(() => false),
      getExtension = vi.fn((name: string) =>
        name === "WEBGL_lose_context" ? { loseContext } : null,
      ),
      getContext = vi.fn((kind: string) =>
        kind === "webgl2" ? { getExtension, isContextLost } : null,
      ),
      afterAttach = vi.fn<(surface: HTMLCanvasElement) => void>(),
      removeSurface = vi.fn((surface: HTMLCanvasElement) => {
        surface.remove();
      }),
      onContextLoss = vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
      webgl = vi.fn(() => {
        const surface = Object.assign(document.createElement("canvas"), {
          getContext,
        });
        return {
          ...canvasRenderer(),
          activate: vi.fn(() => {
            element.appendChild(surface);
            afterAttach(surface);
          }),
          dispose: vi.fn(() => {
            removeSurface(surface);
          }),
          onContextLoss,
          onRemoveTextureAtlasCanvas:
            vi.fn<WebglAddon["onRemoveTextureAtlasCanvas"]>(),
        } satisfies WebglAddon;
      }),
      addon = new Addon(container, canvas, webgl),
      loss = (): void => {
        const listener = onContextLoss.mock.lastCall?.[0];
        if (!listener) throw new Error("No WebGL loss listener");
        listener();
      };
    // The inner xterm element can keep its size when the observed container collapses.
    vi.spyOn(element, "clientWidth", "get").mockReturnValue(100);
    vi.spyOn(element, "clientHeight", "get").mockReturnValue(80);
    // Use xterm's real addon manager and its reverse disposal order.
    vi.spyOn(terminal, "element", "get").mockReturnValue(element);
    onTestFinished(() => {
      terminal.dispose();
    });
    terminal.loadAddon(addon);
    return {
      addon,
      afterAttach,
      canvas,
      element,
      getContext,
      getExtension,
      height,
      isContextLost,
      loseContext,
      loss,
      onContextLoss,
      removeSurface,
      terminal,
      webgl,
      width,
    };
  }

  it.each<"width" | "height">(["width", "height"])(
    "waits for the next show when the container has zero %s before the resize notification",
    (dimension) => {
      const bed = setup();
      bed.addon.use("webgl");
      bed.addon.setVisible(true);
      bed[dimension].mockReturnValue(0);
      bed.loss();
      expect(bed.webgl).toHaveBeenCalledOnce();
      expect(bed.addon.renderer).toBe(bed.canvas.mock.results[0]?.value);

      bed[dimension].mockReturnValue(100);
      bed.addon.setVisible(true);
      bed.addon.setVisible(true);
      expect(bed.webgl).toHaveBeenCalledTimes(2);
      expect(bed.addon.renderer).toBe(bed.webgl.mock.results[1]?.value);

      bed.addon.setVisible(false);
      bed.addon.setVisible(true);
      expect(bed.webgl).toHaveBeenCalledTimes(2);
      expect(bed.addon.renderer).toBe(bed.webgl.mock.results[1]?.value);
    },
  );

  it("retries a visible loss at once, and a second loss after two quiet minutes", () => {
    vi.useFakeTimers();
    const { addon, canvas, loss, webgl } = setup();
    addon.use("webgl");
    loss(); // The first ResizeObserver notification has not arrived yet.
    expect(webgl).toHaveBeenCalledTimes(2);
    expect(canvas).not.toHaveBeenCalled();

    addon.setVisible(true);
    vi.advanceTimersByTime(119_999);
    loss();
    addon.setVisible(true);
    expect(webgl).toHaveBeenCalledTimes(2);
    expect(addon.renderer).toBe(canvas.mock.results[0]?.value);

    // Ordinary resizes do not retry; the end of the two minutes does.
    vi.advanceTimersByTime(119_999);
    addon.setVisible(true);
    expect(webgl).toHaveBeenCalledTimes(2);
    expect(addon.renderer).toBe(canvas.mock.results[0]?.value);
    vi.advanceTimersByTime(1);
    expect(webgl).toHaveBeenCalledTimes(3);
    expect(addon.renderer).toBe(webgl.mock.results[2]?.value);

    addon.setVisible(false);
    addon.setVisible(true);
    expect(webgl).toHaveBeenCalledTimes(3);
    expect(addon.renderer).toBe(webgl.mock.results[2]?.value);
    loss();
    expect(webgl).toHaveBeenCalledTimes(4);
  });

  it("retries a pane in view whose context keeps being lost once every two minutes", () => {
    vi.useFakeTimers();
    const { addon, canvas, loss, webgl } = setup();
    addon.use("webgl");
    addon.setVisible(true);
    loss();
    expect(webgl).toHaveBeenCalledTimes(2);
    for (let round = 0; round < 5; ++round) {
      vi.advanceTimersByTime(1_000);
      loss();
      expect(addon.renderer).toBe(canvas.mock.results.at(-1)?.value);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(119_999);
      expect(webgl).toHaveBeenCalledTimes(2 + round);
      vi.advanceTimersByTime(1);
      expect(webgl).toHaveBeenCalledTimes(3 + round);
      expect(addon.renderer).toBe(webgl.mock.results.at(-1)?.value);
    }
  });

  function visibleWebglPane() {
    const pane = setup();
    pane.addon.use("webgl");
    pane.addon.setVisible(true);
    return pane;
  }

  function contextPool(count = 0) {
    type Pane = ReturnType<typeof setup>;
    const panes: Pane[] = [],
      live = new Set<Pane>(),
      losses: Pane[] = [];
    let capacity = 16;

    function evictOverflow(): void {
      // Deleting the visited element keeps a Set iteration going.
      for (const oldest of live) {
        if (live.size <= capacity) return;
        const renderer = oldest.addon.renderer;
        live.delete(oldest);
        // Chromium evicts now. xterm reports the loss three seconds later if
        // the same renderer is still attached.
        self.setTimeout(() => {
          if (oldest.addon.renderer === renderer) {
            losses.push(oldest);
            // Fail promptly on a retry loop instead of at the final counts.
            expect(losses.length).toBeLessThan(64);
            const allocations = oldest.webgl.mock.calls.length;
            oldest.loss();
            // A pane that does not retry at once falls back to canvas.
            if (oldest.webgl.mock.calls.length === allocations) {
              expect(oldest.addon.renderer).toBe(
                oldest.canvas.mock.results.at(-1)?.value,
              );
            }
          }
        }, 3_000);
      }
    }

    function addPane(shown = true): Pane {
      const pane = setup();
      panes.push(pane);
      pane.isContextLost.mockImplementation(() => !live.has(pane));
      pane.afterAttach.mockImplementation(() => {
        live.add(pane);
        evictOverflow();
      });
      pane.loseContext.mockImplementation(() => {
        live.delete(pane);
      });
      if (!shown) pane.height.mockReturnValue(0);
      pane.addon.use("webgl");
      pane.addon.setVisible(shown);
      return pane;
    }

    for (let i = 0; i < count; ++i) addPane();
    return {
      addOutsideContext(slots = 1): void {
        capacity = 16 - slots;
        evictOverflow();
      },
      addPane,
      get allocations(): number {
        return panes.reduce(
          (sum, pane) => sum + pane.webgl.mock.calls.length,
          0,
        );
      },
      get fallen(): Pane[] {
        return panes.filter(
          (pane) =>
            pane.addon.renderer === pane.canvas.mock.results.at(-1)?.value,
        );
      },
      live,
      losses,
      panes,
      releaseOutsideContext(): void {
        capacity = 16;
      },
      get releases(): number {
        return panes.reduce(
          (sum, pane) => sum + pane.loseContext.mock.calls.length,
          0,
        );
      },
    };
  }

  it.each([false, true])(
    "handles an eviction by an outside context on show before xterm reports it (outside context stays=%s)",
    (stays) => {
      vi.useFakeTimers();
      const pool = contextPool(16),
        [pane, oldestShown] = pool.panes;
      if (!pane || !oldestShown) throw new Error("Missing panes");
      pane.height.mockReturnValue(0);
      pane.addon.setVisible(false);
      const lateLoss = pane.onContextLoss.mock.lastCall?.[0],
        subscription = pane.onContextLoss.mock.results[0];
      if (!lateLoss || subscription?.type !== "return") {
        throw new Error("Missing WebGL loss listener");
      }
      // Another WebGL user in the window takes a slot, and Chromium evicts
      // the oldest context. No pane of the plugin can make room for it.
      pool.addOutsideContext();
      if (!stays) pool.releaseOutsideContext();

      vi.advanceTimersByTime(1_000);
      expect(pool.losses).toHaveLength(0);
      expect(pool.live.has(pane)).toBe(false);
      expect(pane.addon.renderer).toBe(pane.webgl.mock.results[0]?.value);
      pane.height.mockReturnValue(80);
      pane.addon.setVisible(true);
      const replacement = pane.addon.renderer;
      expect(replacement).toBe(pane.webgl.mock.results[1]?.value);
      expect(pool.allocations).toBe(17);
      expect(subscription.value.dispose).toHaveBeenCalledOnce();

      vi.advanceTimersByTime(2_000);
      // Exercise a callback captured before the old subscription was disposed.
      lateLoss();
      expect(pane.addon.renderer).toBe(replacement);
      expect(pool.allocations).toBe(17);

      vi.advanceTimersByTime(1_000);
      if (stays) {
        // The replacement was one context too many beside the outside one,
        // so the oldest pane, in view, lost its context and waits on canvas.
        expect(pool.losses).toEqual([oldestShown]);
        expect(oldestShown.addon.renderer).toBe(
          oldestShown.canvas.mock.results[0]?.value,
        );
      } else expect(pool.losses).toHaveLength(0);
      vi.advanceTimersByTime(600_000);
      expect(pane.addon.renderer).toBe(replacement);
      expect(pool.allocations).toBe(17);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([false, true])(
    "gives a pane shown during another pane's quiet window WebGL at once after its context was dropped (reported=%s)",
    (reported) => {
      vi.useFakeTimers();
      const pool = contextPool(),
        other = pool.addPane(),
        pane = pool.addPane();
      show(pane, false);
      other.loss();
      // Chromium drops the hidden pane's context.
      pool.live.delete(pane);
      vi.advanceTimersByTime(reported ? 3_000 : 1_000);
      if (reported) pane.loss();
      show(pane, true);
      expect(pane.webgl).toHaveBeenCalledTimes(2);
      expect(pane.addon.renderer).toBe(pane.webgl.mock.results[1]?.value);
      expect(pool.live.has(pane)).toBe(true);
      vi.advanceTimersByTime(600_000);
      expect(pool.allocations).toBe(4);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("keeps a healthy WebGL renderer on show and skips probes on ordinary resizes", () => {
    vi.useFakeTimers();
    const pane = contextPool().addPane(false);
    pane.height.mockReturnValue(80);
    pane.addon.setVisible(true);
    pane.addon.setVisible(true);
    expect(pane.isContextLost).toHaveBeenCalledOnce();
    expect(pane.webgl).toHaveBeenCalledOnce();
    expect(pane.canvas).not.toHaveBeenCalled();
    expect(pane.addon.renderer).toBe(pane.webgl.mock.results[0]?.value);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("warns and keeps the current renderer when the WebGL context probe throws", () => {
    const pane = setup(),
      error = new Error("WebGL context unavailable"),
      warn = vi.spyOn(console, "warn").mockImplementation(noop);
    pane.addon.use("webgl");
    pane.getContext.mockImplementationOnce(() => {
      throw error;
    });
    pane.addon.setVisible(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith(error);
    expect(pane.webgl).toHaveBeenCalledOnce();
    expect(pane.canvas).not.toHaveBeenCalled();
    expect(pane.addon.renderer).toBe(pane.webgl.mock.results[0]?.value);
  });

  it("restarts one of 17 visible panes when an outside context takes a slot after two quiet minutes", () => {
    vi.useFakeTimers();
    const pool = contextPool(17);
    vi.advanceTimersByTime(3_000);
    expect(pool.losses).toHaveLength(1);
    expect(pool.fallen).toHaveLength(1);
    expect(pool.live.size).toBe(16);

    vi.advanceTimersByTime(120_001);
    expect(vi.getTimerCount()).toBe(0);
    // The outside context leaves 15 slots. One pane retries with 15 surviving
    // plugin contexts, then its neighbor sees the recent loss and falls back.
    pool.addOutsideContext();
    vi.advanceTimersByTime(6_000);
    expect(pool.losses).toHaveLength(3);
    const restarted = pool.panes.filter(
      (pane) => pane.webgl.mock.calls.length > 1,
    );
    expect(restarted).toHaveLength(1);
    expect(pool.fallen).toHaveLength(2);
    expect(pool.live.size).toBe(15);

    vi.advanceTimersByTime(600_000);
    expect(pool.allocations).toBe(18);
    expect(pool.releases).toBe(3);
    expect(pool.losses).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);

    pool.releaseOutsideContext();
    const [returning, waiting] = pool.fallen;
    if (!returning || !waiting) throw new Error("Missing fallen panes");
    returning.addon.setVisible(false);
    returning.addon.setVisible(true);
    vi.advanceTimersByTime(120_000);
    expect(pool.live.size).toBe(16);
    expect(pool.live.has(returning)).toBe(true);
    expect(waiting.addon.renderer).toBe(waiting.canvas.mock.results[0]?.value);
    expect(pool.losses).toHaveLength(3);

    // The pool sustained 16 plugin contexts. The waiter can take the slot
    // released by the returning pane when it closes.
    returning.terminal.dispose();
    expect(pool.live.size).toBe(15);
    vi.advanceTimersByTime(120_000);
    expect(waiting.addon.renderer).toBe(waiting.webgl.mock.results[1]?.value);
    expect(pool.live.has(waiting)).toBe(true);
    expect(pool.live.size).toBe(16);

    vi.advanceTimersByTime(120_000);
    expect(pool.allocations).toBe(20);
    expect(pool.releases).toBe(4);
    expect(pool.losses).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("settles 20 visible panes and stays idle after showing a fallen pane", () => {
    vi.useFakeTimers();
    const pool = contextPool(20);
    // The four oldest fall back without retrying while 16 contexts survive.
    vi.advanceTimersByTime(3_000);
    expect(pool.losses).toHaveLength(4);
    expect(pool.fallen).toHaveLength(4);
    expect(pool.live.size).toBe(16);
    vi.advanceTimersByTime(120_000);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(480_000);
    expect(pool.allocations).toBe(20);
    expect(pool.losses).toHaveLength(4);

    const [returning] = pool.fallen;
    if (!returning) throw new Error("Missing fallen pane");
    returning.addon.setVisible(false);
    returning.addon.setVisible(true);
    expect(returning.webgl).toHaveBeenCalledTimes(2);
    expect(returning.addon.renderer).toBe(
      returning.webgl.mock.results[1]?.value,
    );
    // The returning pane takes a seventeenth slot, so exactly one other pane
    // falls back without allocating a replacement.
    vi.advanceTimersByTime(3_000);
    expect(pool.losses).toHaveLength(5);
    expect(pool.fallen).toHaveLength(4);
    expect(pool.live.size).toBe(16);

    vi.advanceTimersByTime(600_000);
    expect(pool.allocations).toBe(21);
    expect(pool.releases).toBe(5);
    expect(pool.losses).toHaveLength(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  type Pane = ReturnType<typeof setup>;

  function show(pane: Pane, shown: boolean): void {
    pane.height.mockReturnValue(shown ? 80 : 0);
    pane.addon.setVisible(shown);
  }

  /**
   * Opens tabs in one tab group, 300 ms apart. Each new tab is shown, and the
   * one before it is hidden only after the new tab has its renderer, as when
   * the resize notification of the tab switch comes later.
   */
  function openTabs(pool: ReturnType<typeof contextPool>, count: number) {
    const tabs: Pane[] = [];
    for (let i = 0; i < count; ++i) {
      const previous = tabs.at(-1);
      tabs.push(pool.addPane());
      if (previous) show(previous, false);
      vi.advanceTimersByTime(300);
    }
    return tabs;
  }

  /** Shows `next` in place of `current` in the same tab group. */
  function switchTab(current: Pane, next: Pane): void {
    show(next, true);
    show(current, false);
  }

  it("keeps the pane in view on WebGL while twenty tabs open beside it", () => {
    vi.useFakeTimers();
    const pool = contextPool(),
      keeper = pool.addPane(),
      tabs = openTabs(pool, 20);
    vi.advanceTimersByTime(600_000);
    // Each of the last five tabs took the slot of the tab hidden longest.
    expect(pool.losses).toHaveLength(0);
    expect(keeper.webgl).toHaveBeenCalledOnce();
    expect(keeper.addon.renderer).toBe(keeper.webgl.mock.results[0]?.value);
    expect(pool.fallen).toEqual(tabs.slice(0, 5));
    expect(pool.live.size).toBe(16);
    expect(pool.allocations).toBe(21);
    expect(pool.releases).toBe(5);
    expect(vi.getTimerCount()).toBe(0);

    // A tab that gave its slot up gets WebGL back when shown, from the tab
    // hidden longest now. The yields started no quiet window.
    const [first] = tabs,
      last = tabs.at(-1);
    if (!first || !last) throw new Error("Missing tabs");
    switchTab(last, first);
    expect(first.addon.renderer).toBe(first.webgl.mock.results[1]?.value);
    expect(pool.fallen).toEqual([...tabs.slice(1, 6)]);
    keeper.loss();
    expect(keeper.webgl).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(600_000);
    expect(pool.losses).toHaveLength(0);
    expect(pool.live.size).toBe(16);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows every tab of a sweep through twenty tabs on WebGL without an eviction", () => {
    vi.useFakeTimers();
    const pool = contextPool(),
      tabs = openTabs(pool, 20),
      [first] = tabs,
      last = tabs.at(-1);
    if (!first || !last) throw new Error("Missing tabs");
    switchTab(last, first);
    let current = first;
    for (const tab of tabs.slice(1)) {
      switchTab(current, tab);
      current = tab;
      vi.advanceTimersByTime(1_000);
      expect(tab.addon.renderer).toBe(tab.webgl.mock.results.at(-1)?.value);
      expect(pool.live.has(tab)).toBe(true);
    }
    vi.advanceTimersByTime(600_000);
    expect(pool.losses).toHaveLength(0);
    expect(pool.live.size).toBe(16);
    // Sweeping 20 tabs in order through 16 slots misses every time: each
    // visit builds a renderer, and the tab hidden longest gives its slot up.
    expect(pool.allocations).toBe(40);
    expect(pool.releases).toBe(24);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never yields with sixteen terminals or fewer", () => {
    vi.useFakeTimers();
    const pool = contextPool(),
      tabs = openTabs(pool, 16);
    let [current] = tabs.slice(-1);
    for (let round = 0; round < 2; ++round) {
      for (const tab of tabs) {
        if (!current) throw new Error("Missing tab");
        switchTab(current, tab);
        current = tab;
        vi.advanceTimersByTime(1_000);
      }
    }
    expect(pool.fallen).toHaveLength(0);
    expect(pool.allocations).toBe(16);
    expect(pool.releases).toBe(0);
    expect(pool.losses).toHaveLength(0);
  });

  it("starts a terminal opened hidden at a full pool on canvas until shown", () => {
    vi.useFakeTimers();
    const pool = contextPool(),
      tabs = openTabs(pool, 16),
      hidden = pool.addPane(false);
    expect(hidden.webgl).not.toHaveBeenCalled();
    expect(hidden.addon.renderer).toBe(hidden.canvas.mock.results[0]?.value);
    expect(pool.releases).toBe(0);

    const last = tabs.at(-1);
    if (!last) throw new Error("Missing tab");
    switchTab(last, hidden);
    expect(hidden.addon.renderer).toBe(hidden.webgl.mock.results[0]?.value);
    expect(pool.fallen).toEqual(tabs.slice(0, 1));
    vi.advanceTimersByTime(600_000);
    expect(pool.losses).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("takes the slot of the hidden pane shown least recently", () => {
    vi.useFakeTimers();
    const pool = contextPool(16),
      [older, newer, pending] = pool.panes;
    if (!older || !newer || !pending) throw new Error("Missing panes");
    show(newer, false);
    vi.advanceTimersByTime(1_000);
    show(pending, false);
    vi.advanceTimersByTime(1_000);
    show(older, false);
    // Shown again, before its resize notification.
    pending.height.mockReturnValue(80);

    pool.addPane();
    expect(pool.fallen).toEqual([newer]);
    pool.addPane();
    expect(pool.fallen).toEqual([older, newer]);
    // The holders left are in view, so Chromium evicts the oldest, as before.
    pool.addPane();
    expect(pool.fallen).toEqual([older, newer]);
    vi.advanceTimersByTime(3_000);
    expect(pool.losses).toEqual([pending]);
  });

  it("takes the oldest context among panes never shown", () => {
    vi.useFakeTimers();
    const pool = contextPool();
    for (let i = 0; i < 16; ++i) pool.addPane(false);
    pool.addPane();
    pool.addPane();
    expect(pool.fallen).toEqual(pool.panes.slice(0, 2));
    expect(pool.losses).toHaveLength(0);
  });

  it("takes the slot of a hidden pane whose context is live, not of one already dropped", () => {
    vi.useFakeTimers();
    const pool = contextPool(16),
      [dropped] = pool.panes,
      live = pool.panes.at(-1);
    if (!dropped || !live) throw new Error("Missing panes");
    show(dropped, false);
    vi.advanceTimersByTime(10);
    show(live, false);
    // An outside context makes Chromium drop the oldest context, which xterm
    // reports three seconds later.
    pool.addOutsideContext();
    vi.advanceTimersByTime(1_000);
    pool.addPane();
    expect(live.addon.renderer).toBe(live.canvas.mock.results[0]?.value);
    expect(dropped.addon.renderer).toBe(dropped.webgl.mock.results[0]?.value);
    expect(pool.live.size).toBe(15);
    vi.advanceTimersByTime(600_000);
    expect(pool.losses).toEqual([dropped]);
    expect(pool.fallen).toEqual([dropped, live]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("takes a hidden pane's slot for the pane in view when the quiet window ends", () => {
    vi.useFakeTimers();
    const pool = contextPool(),
      keeper = pool.addPane(),
      tabs = Array.from({ length: 15 }, () => pool.addPane(false)),
      [lost, next] = tabs;
    if (!lost || !next) throw new Error("Missing tabs");
    lost.loss();
    keeper.loss();
    expect(keeper.addon.renderer).toBe(keeper.canvas.mock.results[0]?.value);
    // Two more hidden terminals take the freed slots, so the pool is full.
    pool.addPane(false);
    pool.addPane(false);
    expect(pool.live.size).toBe(16);

    vi.advanceTimersByTime(119_999);
    expect(keeper.webgl).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(keeper.addon.renderer).toBe(keeper.webgl.mock.results[1]?.value);
    expect(next.addon.renderer).toBe(next.canvas.mock.results[0]?.value);
    vi.advanceTimersByTime(600_000);
    expect(pool.losses).toHaveLength(0);
    expect(pool.live.size).toBe(16);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a limit learned from an outside context until no pane holds WebGL", () => {
    vi.useFakeTimers();
    const pool = contextPool(16),
      [first, second] = pool.panes,
      hiddenHolders = pool.panes.slice(2, 5);
    if (!first || !second) throw new Error("Missing panes");
    show(first, false);
    pool.addOutsideContext();
    show(first, true);
    vi.advanceTimersByTime(3_000);
    // The replacement was one context too many beside the outside one.
    expect(pool.losses).toEqual([second]);
    pool.releaseOutsideContext();

    for (const pane of hiddenHolders) show(pane, false);
    vi.advanceTimersByTime(240_000);
    // The pane on canvas takes a hidden pane's slot, not the free one: no
    // pane allocates past the learned 15, so the limit does not rise.
    expect(second.addon.renderer).toBe(second.webgl.mock.results[1]?.value);
    expect(pool.fallen).toEqual(hiddenHolders.slice(0, 1));
    expect(pool.live.size).toBe(15);
    expect(pool.losses).toEqual([second]);

    for (const pane of pool.panes) pane.terminal.dispose();
    const releases = pool.releases;
    for (let i = 0; i < 16; ++i) pool.addPane();
    expect(pool.live.size).toBe(16);
    expect(pool.releases).toBe(releases);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { learned: true, msAfterRetry: 3_000 },
    { learned: false, msAfterRetry: 5_001 },
  ])(
    "learns a limit only from a loss reported soon after a retry (msAfterRetry=$msAfterRetry)",
    ({ learned, msAfterRetry }) => {
      vi.useFakeTimers();
      const pool = contextPool(),
        first = pool.addPane(),
        retrying = pool.addPane(),
        hidden = pool.addPane();
      first.loss();
      vi.advanceTimersByTime(1_000);
      retrying.loss();
      show(hidden, false);
      vi.advanceTimersByTime(119_000);
      expect(retrying.addon.renderer).toBe(
        retrying.webgl.mock.results[1]?.value,
      );

      // Two of 16 slots stay taken after this loss.
      vi.advanceTimersByTime(msAfterRetry);
      hidden.loss();
      const opened = pool.addPane(false);
      if (learned) {
        expect(opened.webgl).not.toHaveBeenCalled();
        expect(opened.addon.renderer).toBe(
          opened.canvas.mock.results[0]?.value,
        );
      } else {
        expect(opened.addon.renderer).toBe(opened.webgl.mock.results[0]?.value);
        expect(pool.live.size).toBe(3);
      }
    },
  );

  it("learns the limit left by several outside contexts and settles", () => {
    vi.useFakeTimers();
    const pool = contextPool(11);
    pool.addOutsideContext(6);
    vi.advanceTimersByTime(600_000);
    expect(pool.live.size).toBe(10);
    expect(pool.fallen).toHaveLength(1);
    expect(pool.losses).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(600_000);
    expect(pool.losses).toHaveLength(4);
  });

  it("wakes a pane in view waiting for a slot when a holder is hidden", () => {
    vi.useFakeTimers();
    const pool = contextPool(),
      keeper = pool.addPane(),
      neighbor = pool.addPane(false);
    neighbor.loss();
    keeper.loss();
    // Sixteen terminals in view hold every slot.
    const holders = Array.from({ length: 16 }, () => pool.addPane()),
      [leaving] = holders;
    if (!leaving) throw new Error("Missing holder");
    vi.advanceTimersByTime(120_000);
    expect(keeper.addon.renderer).toBe(keeper.canvas.mock.results[0]?.value);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(30_000);
    show(leaving, false);
    // The waiting pane keeps the deadline of its next check.
    vi.advanceTimersByTime(89_999);
    expect(keeper.webgl).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(keeper.addon.renderer).toBe(keeper.webgl.mock.results[1]?.value);
    expect(leaving.addon.renderer).toBe(leaving.canvas.mock.results[0]?.value);
    vi.advanceTimersByTime(600_000);
    expect(pool.losses).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rechecks a full pool after a slot is freed", () => {
    vi.useFakeTimers();
    const pool = contextPool(17),
      [subject] = pool.panes;
    if (!subject) throw new Error("Missing first pane");
    vi.advanceTimersByTime(3_000);
    expect(subject.addon.renderer).toBe(subject.canvas.mock.results[0]?.value);
    vi.advanceTimersByTime(120_000);
    expect(pool.live.size).toBe(16);
    expect(subject.webgl).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(30_000);
    const [leaving] = pool.live;
    if (!leaving) throw new Error("Missing live pane");
    leaving.addon.use("canvas");
    vi.advanceTimersByTime(89_999);
    expect(subject.webgl).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(subject.addon.renderer).toBe(subject.webgl.mock.results[1]?.value);
    expect(pool.live.has(subject)).toBe(true);
    vi.advanceTimersByTime(240_000);
    // The voluntary release made room, so the retry evicts zero other panes.
    expect(pool.losses).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("allows a retry once fewer than 16 other panes hold WebGL contexts", () => {
    vi.useFakeTimers();
    const subject = visibleWebglPane(),
      changing = visibleWebglPane();
    for (let i = 0; i < 15; ++i) visibleWebglPane();
    subject.loss();
    expect(subject.webgl).toHaveBeenCalledOnce();
    expect(subject.addon.renderer).toBe(subject.canvas.mock.results[0]?.value);

    subject.addon.setVisible(false);
    subject.addon.setVisible(true);
    changing.addon.use("canvas");
    subject.loss();
    expect(subject.webgl).toHaveBeenCalledTimes(3);
    expect(subject.addon.renderer).toBe(subject.webgl.mock.results[2]?.value);
  });

  it("remembers a hidden pane's loss for two minutes even if every pane closes", () => {
    vi.useFakeTimers();
    const neighbor = visibleWebglPane();
    neighbor.height.mockReturnValue(0);
    neighbor.loss();
    neighbor.terminal.dispose();

    vi.advanceTimersByTime(119_999);
    const subject = visibleWebglPane();
    subject.loss();
    expect(subject.webgl).toHaveBeenCalledOnce();
    expect(subject.addon.renderer).toBe(subject.canvas.mock.results[0]?.value);

    subject.addon.setVisible(false);
    subject.addon.setVisible(true);
    // The subject's own loss must not erase the neighbor's timestamp.
    subject.loss();
    expect(subject.webgl).toHaveBeenCalledTimes(2);
    expect(subject.addon.renderer).toBe(subject.canvas.mock.results[1]?.value);

    vi.advanceTimersByTime(1);
    subject.addon.setVisible(false);
    subject.addon.setVisible(true);
    // Only the subject's own losses are recent now.
    subject.loss();
    expect(subject.webgl).toHaveBeenCalledTimes(4);
    expect(subject.addon.renderer).toBe(subject.webgl.mock.results[3]?.value);
  });

  function loseHiddenPane(): void {
    const neighbor = visibleWebglPane();
    neighbor.height.mockReturnValue(0);
    neighbor.loss();
  }

  function visiblePaneOnFallback(msSinceNeighborLoss = 0) {
    vi.useFakeTimers();
    const pane = visibleWebglPane();
    loseHiddenPane();
    vi.advanceTimersByTime(msSinceNeighborLoss);
    pane.loss();
    expect(pane.addon.renderer).toBe(pane.canvas.mock.results[0]?.value);
    return pane;
  }

  it.each([false, true])(
    "retries two minutes after the latest other-pane loss (loss while waiting=%s)",
    (anotherLoss) => {
      const pane = visiblePaneOnFallback(30_000);
      vi.advanceTimersByTime(30_000);
      if (anotherLoss) loseHiddenPane();
      vi.advanceTimersByTime(anotherLoss ? 119_999 : 59_999);
      expect(pane.webgl).toHaveBeenCalledOnce();

      vi.advanceTimersByTime(1);
      expect(pane.webgl).toHaveBeenCalledTimes(2);
      expect(pane.addon.renderer).toBe(pane.webgl.mock.results[1]?.value);
    },
  );

  it.each([true, false])(
    "defers a hidden pane until its next show (resize delivered=%s)",
    (notified) => {
      const pane = visiblePaneOnFallback();
      pane.height.mockReturnValue(0);
      if (notified) {
        pane.addon.setVisible(false);
        expect(vi.getTimerCount()).toBe(0);
      }

      vi.advanceTimersByTime(120_000);
      expect(pane.webgl).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      pane.height.mockReturnValue(80);
      pane.addon.setVisible(true);
      pane.addon.setVisible(true);
      expect(pane.webgl).toHaveBeenCalledTimes(2);
      expect(pane.addon.renderer).toBe(pane.webgl.mock.results[1]?.value);
    },
  );

  it.each<"canvas" | "dom" | "webgl" | "dispose" | "close">([
    "canvas",
    "dom",
    "webgl",
    "dispose",
    "close",
  ])("cancels the visible pane's deferred retry on %s", (action) => {
    const pane = visiblePaneOnFallback();
    if (action === "dispose") pane.addon.dispose();
    else if (action === "close") pane.terminal.dispose();
    else pane.addon.use(action);

    const selected = pane.addon.renderer;
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(240_000);
    expect(pane.webgl).toHaveBeenCalledTimes(action === "webgl" ? 2 : 1);
    expect(pane.addon.renderer).toBe(selected);
  });

  it.each([
    { healthyMs: 119_999, renewed: false },
    { healthyMs: 120_000, renewed: true },
  ])(
    "renews a successful deferred retry only after two healthy minutes (healthyMs=$healthyMs)",
    ({ healthyMs, renewed }) => {
      const pane = visiblePaneOnFallback();
      vi.advanceTimersByTime(120_000);
      expect(pane.addon.renderer).toBe(pane.webgl.mock.results[1]?.value);

      vi.advanceTimersByTime(healthyMs);
      pane.loss();
      if (renewed) {
        expect(pane.webgl).toHaveBeenCalledTimes(3);
        expect(pane.addon.renderer).toBe(pane.webgl.mock.results[2]?.value);
      } else {
        expect(pane.webgl).toHaveBeenCalledTimes(2);
        expect(pane.addon.renderer).toBe(pane.canvas.mock.results[1]?.value);
        // The replacement was lost too, so the next retry waits two minutes.
        vi.advanceTimersByTime(119_999);
        expect(pane.webgl).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(1);
        expect(pane.addon.renderer).toBe(pane.webgl.mock.results[2]?.value);
      }
    },
  );

  it("renews the retry when a healthy WebGL renderer is hidden and shown", () => {
    const { addon, loss, webgl } = setup();
    addon.use("webgl");
    loss();
    addon.setVisible(false);
    addon.setVisible(true);
    expect(webgl).toHaveBeenCalledTimes(2);

    loss();
    expect(webgl).toHaveBeenCalledTimes(3);
  });

  it("retries a later loss after the replacement has been healthy for two minutes", () => {
    vi.useFakeTimers();
    const { addon, canvas, loss, webgl } = setup();
    addon.use("webgl");
    addon.setVisible(true);
    loss();
    expect(webgl).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(120_000);
    expect(webgl).toHaveBeenCalledTimes(2);
    loss();
    expect(webgl).toHaveBeenCalledTimes(3);
    expect(addon.renderer).toBe(webgl.mock.results[2]?.value);

    loss();
    expect(webgl).toHaveBeenCalledTimes(3);
    expect(addon.renderer).toBe(canvas.mock.results[0]?.value);
  });

  // A fallback replaces the timer with a deferred retry: see "keeps being lost".
  it.each<"hide" | "canvas" | "dispose" | "close">([
    "hide",
    "canvas",
    "dispose",
    "close",
  ])("cancels the replacement's stability timer on %s", (action) => {
    const { addon, loss, terminal } = setup();
    addon.use("webgl");
    addon.setVisible(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    loss();
    expect(vi.getTimerCount()).toBe(1);

    const actions = {
      canvas: () => {
        addon.use("canvas");
      },
      close: () => {
        terminal.dispose();
      },
      dispose: () => {
        addon.dispose();
      },
      hide: () => {
        addon.setVisible(false);
      },
    };
    actions[action]();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("restarts the stability timer when WebGL is selected during recovery", () => {
    const { addon, loss } = setup();
    addon.use("webgl");
    addon.setVisible(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    loss();
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(60_000);
    addon.use("webgl");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])(
    "keeps the canvas fallback across shows after WebGL allocation fails (recovering=%s)",
    (recovering) => {
      const { addon, canvas, loss, webgl } = setup();
      if (recovering) addon.use("webgl");
      vi.spyOn(console, "warn").mockImplementation(noop);
      webgl.mockImplementationOnce(() => {
        throw new Error("WebGL unavailable");
      });
      if (recovering) loss();
      else addon.use("webgl");
      expect(addon.renderer).toBe(canvas.mock.results[0]?.value);

      addon.setVisible(false);
      addon.setVisible(true);
      addon.setVisible(false);
      addon.setVisible(true);
      expect(webgl).toHaveBeenCalledTimes(recovering ? 2 : 1);
      expect(addon.renderer).toBe(canvas.mock.results[0]?.value);
    },
  );

  it("keeps the canvas fallback across shows when the deferred WebGL supplier throws", () => {
    const { addon, canvas, height, loss, webgl } = setup();
    addon.use("webgl");
    height.mockReturnValue(0);
    loss();
    expect(webgl).toHaveBeenCalledOnce();
    expect(addon.renderer).toBe(canvas.mock.results[0]?.value);

    vi.spyOn(console, "warn").mockImplementation(noop);
    webgl.mockImplementationOnce(() => {
      throw new Error("WebGL unavailable");
    });
    height.mockReturnValue(80);
    addon.setVisible(false);
    addon.setVisible(true);
    expect(webgl).toHaveBeenCalledTimes(2);
    expect(addon.renderer).toBe(canvas.mock.results[1]?.value);

    addon.setVisible(false);
    addon.setVisible(true);
    expect(webgl).toHaveBeenCalledTimes(2);
    expect(addon.renderer).toBe(canvas.mock.results[1]?.value);
  });

  it("removes and releases the partial WebGL canvas when activation throws on show", () => {
    const {
      addon,
      afterAttach,
      canvas,
      element,
      getContext,
      height,
      loseContext,
      loss,
      removeSurface,
      webgl,
    } = setup();
    vi.spyOn(console, "warn").mockImplementation(noop);
    addon.use("webgl");
    height.mockReturnValue(0);
    loss();
    expect(loseContext).toHaveBeenCalledOnce();
    loseContext.mockClear();

    afterAttach.mockImplementationOnce(() => {
      throw new Error("WebGL activation failed after attaching the canvas");
    });
    // addon-webgl keeps no renderer to dispose when its constructor throws.
    removeSurface.mockImplementationOnce(noop);
    height.mockReturnValue(80);
    addon.setVisible(true);
    const surface = afterAttach.mock.lastCall?.[0];
    if (!surface) throw new Error("Missing WebGL canvas");
    expect(element.contains(surface)).toBe(false);
    expect(loseContext).toHaveBeenCalledOnce();
    expect(getContext.mock.contexts.at(-1)).toBe(surface);
    expect(addon.renderer).toBe(canvas.mock.results[1]?.value);

    addon.setVisible(false);
    addon.setVisible(true);
    expect(webgl).toHaveBeenCalledTimes(2);
    expect(addon.renderer).toBe(canvas.mock.results[1]?.value);
    expect(loseContext).toHaveBeenCalledOnce();
  });

  it.each<"canvas" | "dom">(["canvas", "dom"])(
    "honors the %s preference at startup and after a deferred retry",
    (preference) => {
      const { addon, height, loss, webgl } = setup();
      addon.use(preference);
      addon.setVisible(true);
      expect(webgl).not.toHaveBeenCalled();

      addon.use("webgl");
      height.mockReturnValue(0);
      loss();
      addon.use(preference);
      const selected = addon.renderer;
      height.mockReturnValue(80);
      loss(); // A stale notification from the discarded WebGL provider.
      addon.setVisible(true);
      expect(addon.renderer).toBe(selected);
      expect(webgl).toHaveBeenCalledOnce();
    },
  );

  it.each<"close" | "canvas" | "dom">(["close", "canvas", "dom"])(
    "releases only the WebGL renderer's context on %s",
    (action) => {
      const {
          addon,
          element,
          getContext,
          getExtension,
          loseContext,
          terminal,
        } = setup(),
        other = document.createElement("canvas"),
        otherContext = vi.spyOn(other, "getContext");
      element.appendChild(other);
      addon.use("webgl");

      if (action === "close") terminal.dispose();
      else addon.use(action);

      expect(getContext).toHaveBeenCalledWith("webgl2");
      expect(getExtension).toHaveBeenCalledExactlyOnceWith(
        "WEBGL_lose_context",
      );
      expect(loseContext).toHaveBeenCalledOnce();
      expect(otherContext).not.toHaveBeenCalled();

      addon.dispose();
      expect(loseContext).toHaveBeenCalledOnce();
      expect(otherContext).not.toHaveBeenCalled();
    },
  );

  it("releases the context and switches to canvas when WebGL disposal throws", () => {
    const { addon, canvas, element, loseContext, removeSurface } = setup();
    vi.spyOn(console, "warn").mockImplementation(noop);
    addon.use("webgl");
    const surface = element.querySelector("canvas");
    if (!surface) throw new Error("Missing WebGL canvas");
    removeSurface.mockImplementationOnce(() => {
      throw new Error("WebGL disposal failed");
    });

    addon.use("canvas");
    expect(loseContext).toHaveBeenCalledOnce();
    expect(element.contains(surface)).toBe(false);
    expect(addon.renderer).toBe(canvas.mock.results[0]?.value);
  });

  it("warns and switches to canvas when reading the old WebGL context throws", () => {
    const { addon, canvas, getContext } = setup(),
      error = new Error("WebGL context unavailable"),
      warn = vi.spyOn(console, "warn").mockImplementation(noop);
    addon.use("webgl");
    getContext.mockImplementationOnce(() => {
      throw error;
    });

    addon.use("canvas");
    expect(warn).toHaveBeenCalledExactlyOnceWith(error);
    expect(addon.renderer).toBe(canvas.mock.results[0]?.value);
  });

  it("can close during fallback and ignore a later show and stale loss", () => {
    const { addon, getExtension, height, loss, webgl } = setup();
    getExtension.mockReturnValue(null);
    height.mockReturnValue(0);
    addon.use("webgl");
    loss();
    addon.dispose();
    height.mockReturnValue(80);
    addon.setVisible(true);
    loss();
    expect(addon.renderer).toBeNull();
    expect(webgl).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// SynchronizedOutputScrollAddon
// ---------------------------------------------------------------------------

/**
 * Minimal mock Terminal for SynchronizedOutputScrollAddon tests.
 *
 * Captures CSI handlers registered via `parser.registerCsiHandler()` keyed by
 * `"<prefix><final>"` so tests can fire them directly, simulating xterm.js
 * dispatching the DEC 2026 begin/end synchronized-output sequences.
 */
function createSyncMockTerminal(
  initialViewportY = 0,
  initialBaseY = 0,
): {
  terminal: Terminal;
  scrollToBottomSpy: ReturnType<typeof vi.fn>;
  scrollToLineSpy: ReturnType<typeof vi.fn>;
  setBuffer: (viewportY: number, baseY: number) => void;
  triggerCsi: (prefix: string, final: string, params: number[]) => boolean[];
} {
  const handlers: Record<
    string,
    Array<(params: { [index: number]: number }) => boolean>
  > = {};

  const scrollToBottomSpy = vi.fn();
  const scrollToLineSpy = vi.fn();

  let viewportY = initialViewportY;
  let baseY = initialBaseY;

  const terminal = {
    parser: {
      registerCsiHandler(
        id: { prefix?: string; final: string },
        handler: (params: { [index: number]: number }) => boolean,
      ): IDisposable {
        const key = `${id.prefix ?? ""}${id.final}`;
        const bucket = (handlers[key] ??= []);
        bucket.push(handler);
        return { dispose: vi.fn() };
      },
    },
    buffer: {
      get active() {
        return { viewportY, baseY };
      },
    },
    scrollToBottom: scrollToBottomSpy,
    scrollToLine: scrollToLineSpy,
  } as unknown as Terminal;

  return {
    terminal,
    scrollToBottomSpy,
    scrollToLineSpy,
    setBuffer(vY: number, bY: number) {
      viewportY = vY;
      baseY = bY;
    },
    triggerCsi(prefix: string, final: string, params: number[]): boolean[] {
      const key = `${prefix}${final}`;
      return (handlers[key] ?? []).map((h) =>
        h(params as unknown as { [index: number]: number }),
      );
    },
  };
}

describe("SynchronizedOutputScrollAddon", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls scrollToBottom() after sync block when user was at bottom", async () => {
    // viewportY == baseY → at bottom
    const { terminal, scrollToBottomSpy, triggerCsi } = createSyncMockTerminal(
      10,
      10,
    );
    const addon = new SynchronizedOutputScrollAddon();
    addon.activate(terminal);

    // Begin sync block
    triggerCsi("?", "h", [2026]);
    // End sync block
    triggerCsi("?", "l", [2026]);

    expect(scrollToBottomSpy).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(scrollToBottomSpy).toHaveBeenCalledOnce();
  });

  it("calls scrollToLine() with delta-adjusted position when user was scrolled up", async () => {
    // viewportY(5) < baseY(10) → scrolled up 5 lines from bottom page
    const mock = createSyncMockTerminal(5, 10);
    const addon = new SynchronizedOutputScrollAddon();
    addon.activate(mock.terminal);

    // Begin sync; simulate ED2 growing baseY by 20 during the block
    mock.triggerCsi("?", "h", [2026]);
    mock.setBuffer(30, 30); // after ED2 + redraw: baseY grew from 10 → 30
    mock.triggerCsi("?", "l", [2026]);

    await Promise.resolve();
    // Expected: viewportY 5 + delta(20) = 25, clamped to baseY(30)
    expect(mock.scrollToLineSpy).toHaveBeenCalledWith(25);
    expect(mock.scrollToBottomSpy).not.toHaveBeenCalled();
  });

  it("clamps restored viewportY to [0, baseY]", async () => {
    // viewportY(3) < baseY(5) → scrolled up
    const mock = createSyncMockTerminal(3, 5);
    const addon = new SynchronizedOutputScrollAddon();
    addon.activate(mock.terminal);

    mock.triggerCsi("?", "h", [2026]);
    // baseY shrinks (unlikely but defensive): 5 → 0
    mock.setBuffer(0, 0);
    mock.triggerCsi("?", "l", [2026]);

    await Promise.resolve();
    // vY(3) + delta(-5) = -2 → clamped to 0
    expect(mock.scrollToLineSpy).toHaveBeenCalledWith(0);
  });

  it("only snapshots scroll state at the outermost sync block entry (nested blocks)", async () => {
    // At bottom
    const mock = createSyncMockTerminal(10, 10);
    const addon = new SynchronizedOutputScrollAddon();
    addon.activate(mock.terminal);

    // Outer begin
    mock.triggerCsi("?", "h", [2026]);
    // Inner begin (depth becomes 2 — state must NOT be re-snapshotted here)
    mock.setBuffer(5, 10); // simulate state change before inner begin
    mock.triggerCsi("?", "h", [2026]);
    // Inner end (depth back to 1 — must NOT restore yet)
    mock.triggerCsi("?", "l", [2026]);
    await Promise.resolve();
    expect(mock.scrollToBottomSpy).not.toHaveBeenCalled();

    // Outer end (depth back to 0 — must restore now)
    mock.setBuffer(10, 10);
    mock.triggerCsi("?", "l", [2026]);
    await Promise.resolve();
    // Original snapshot was atBottom=true (viewportY 10 >= baseY 10)
    expect(mock.scrollToBottomSpy).toHaveBeenCalledOnce();
  });

  it("ignores ?2026l without a preceding ?2026h", async () => {
    const { terminal, scrollToBottomSpy, scrollToLineSpy, triggerCsi } =
      createSyncMockTerminal(0, 0);
    const addon = new SynchronizedOutputScrollAddon();
    addon.activate(terminal);

    // End without begin — must be a no-op
    triggerCsi("?", "l", [2026]);
    await Promise.resolve();
    expect(scrollToBottomSpy).not.toHaveBeenCalled();
    expect(scrollToLineSpy).not.toHaveBeenCalled();
  });

  it("does not interfere with unrelated CSI ?h/?l sequences", async () => {
    const { terminal, scrollToBottomSpy, scrollToLineSpy, triggerCsi } =
      createSyncMockTerminal(10, 10);
    const addon = new SynchronizedOutputScrollAddon();
    addon.activate(terminal);

    // ?1049h / ?1049l are alt-screen sequences — must be ignored
    triggerCsi("?", "h", [1049]);
    triggerCsi("?", "l", [1049]);
    await Promise.resolve();
    expect(scrollToBottomSpy).not.toHaveBeenCalled();
    expect(scrollToLineSpy).not.toHaveBeenCalled();
  });

  it("returns false from both handlers so xterm processes sequences normally", () => {
    // Capture return values by overriding triggerCsi to return them
    const returnVals: boolean[] = [];
    const origHandlers: Record<
      string,
      Array<(params: { [index: number]: number }) => boolean>
    > = {};
    const patchedTerminal = {
      buffer: { active: { baseY: 0, viewportY: 0 } },
      scrollToBottom: vi.fn(),
      scrollToLine: vi.fn(),
      parser: {
        registerCsiHandler(
          id: { prefix?: string; final: string },
          handler: (params: { [index: number]: number }) => boolean,
        ): IDisposable {
          const key = `${id.prefix ?? ""}${id.final}`;
          const bucket = (origHandlers[key] ??= []);
          bucket.push(handler);
          return { dispose: vi.fn() };
        },
      },
    } as unknown as Terminal;

    const addon = new SynchronizedOutputScrollAddon();
    addon.activate(patchedTerminal);

    const fakeParams = [2026] as unknown as { [index: number]: number };
    for (const h of origHandlers["?h"] ?? []) {
      returnVals.push(h(fakeParams));
    }
    for (const h of origHandlers["?l"] ?? []) {
      returnVals.push(h(fakeParams));
    }
    expect(returnVals).toEqual([false, false]);
  });
});

// ---------------------------------------------------------------------------
// VaultFileLinksAddon
// ---------------------------------------------------------------------------

// The shared Obsidian mock declares `TFile` as an interface only. The addon
// narrows with `instanceof TFile`, which needs a class at run time.
const { MockTFile } = vi.hoisted(() => ({
  MockTFile: class TFile {
    public path = "";
  },
}));
vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<typeof import("obsidian")>()),
  TFile: MockTFile,
}));

describe("VaultFileLinksAddon", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Mock file returned by getAbstractFileByPath. */
  const MOCK_FILE: TFile = Object.assign(new MockTFile(), {
    basename: "test",
    extension: "md",
    name: "test.md",
    parent: null,
    path: "test.md",
    stat: { ctime: 0, mtime: 0, size: 0 },
    vault: {} as Vault,
  });

  /**
   * Creates a VaultFileLinksAddon test bed. Its vault has no `getFileByPath`,
   * like the vault of an Obsidian before 1.5.7.
   *
   * @param fileExists - Whether getAbstractFileByPath should return a TFile or null.
   */
  function createBed(fileExists = true): {
    provideLinks: (lineText: string) => ILink[] | undefined;
    getAbstractFileByPath: ReturnType<typeof vi.fn>;
    openFile: ReturnType<typeof vi.fn>;
    readonly revealLeaf: ReturnType<typeof vi.fn>;
    readonly getLeavesOfType: ReturnType<typeof vi.fn>;
    readonly leaf: WorkspaceLeaf;
    readonly fileLeaf: ReturnType<typeof vi.fn>;
    disposable: IDisposable;
    addon: VaultFileLinksAddon;
  } {
    const getAbstractFileByPath = vi.fn(() => (fileExists ? MOCK_FILE : null));
    const vault = { getAbstractFileByPath } as unknown as Vault;

    const revealLeaf = vi.fn().mockResolvedValue(undefined);
    const openFile = vi.fn().mockResolvedValue(undefined);
    const leaf = {
      openFile,
      view: { getViewType: (): string => "markdown" },
    } as unknown as WorkspaceLeaf;
    // Obsidian lists the open leaves by view type; a closed one is not listed.
    const getLeavesOfType = vi.fn(() => [leaf]);
    const workspace = { getLeavesOfType, revealLeaf } as unknown as Workspace;
    const fileLeaf = vi.fn(() => leaf);

    const app = { vault, workspace } as unknown as App;
    const context = { app } as unknown as PluginContext;

    const addon = new VaultFileLinksAddon(context, fileLeaf);

    let capturedProvider: ILinkProvider | undefined;
    const disposable = { dispose: vi.fn() };
    const registerLinkProvider = vi.fn((p: ILinkProvider) => {
      capturedProvider = p;
      return disposable;
    });

    const getLine = vi.fn();
    const terminal = {
      registerLinkProvider,
      buffer: { active: { getLine } },
      element: document.createElement("div"),
    } as unknown as Terminal;

    addon.activate(terminal);

    function provideLinks(lineText: string): ILink[] | undefined {
      let result: ILink[] | undefined;
      const line = { translateToString: vi.fn(() => lineText) };
      getLine.mockReturnValue(line);
      capturedProvider?.provideLinks(1, (links) => {
        result = links;
      });
      return result;
    }

    return {
      provideLinks,
      getAbstractFileByPath,
      openFile,
      revealLeaf,
      getLeavesOfType,
      leaf,
      fileLeaf,
      disposable,
      addon,
    };
  }

  // --- Parenthesized links ---

  it("finds parenthesized .md links", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("See (test.md) for details");
    expect(links).toHaveLength(1);
    expect(links?.[0]?.text).toBe("test.md");
  });

  it("finds parenthesized .md links with spaces", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("Open (my notes/file.md) here");
    expect(links).toHaveLength(1);
    expect(links?.[0]?.text).toBe("my notes/file.md");
  });

  it("filters bare sub-matches inside parenthesized paths", () => {
    const { provideLinks } = createBed();
    // The bare regex would match "notes/file.md" as a sub-path, but it falls
    // inside paren range of "my notes/file.md", so only 1 link is produced.
    const links = provideLinks("(my notes/file.md)");
    expect(links).toHaveLength(1);
    expect(links?.[0]?.text).toBe("my notes/file.md");
  });

  it("ignores parenthesized text without .md extension", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("(test.txt)");
    expect(links).toHaveLength(0);
  });

  // --- Bare links ---

  it("finds bare .md links after whitespace", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("see docs/file.md for info");
    expect(links).toHaveLength(1);
    expect(links?.[0]?.text).toBe("docs/file.md");
  });

  it("finds bare .md links at line start", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("file.md is here");
    expect(links).toHaveLength(1);
    expect(links?.[0]?.text).toBe("file.md");
  });

  it("finds bare .md links after an opening quote", () => {
    const { provideLinks } = createBed();
    const links = provideLinks('read "docs/file.md" here');
    expect(links).toHaveLength(1);
    expect(links?.[0]?.text).toBe("docs/file.md");
  });

  it("does not include preceding space or quote in link text", () => {
    const { provideLinks } = createBed();
    const withSpace = provideLinks("see docs/file.md now");
    expect(withSpace).toHaveLength(1);
    expect(withSpace?.[0]?.text).toBe("docs/file.md");

    const withQuote = provideLinks('"docs/file.md"');
    expect(withQuote).toHaveLength(1);
    expect(withQuote?.[0]?.text).toBe("docs/file.md");
  });

  // --- Multiple links ---

  it("finds multiple parenthesized links on one line", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("(a.md) and (b.md)");
    expect(links).toHaveLength(2);
    expect(links?.[0]?.text).toBe("a.md");
    expect(links?.[1]?.text).toBe("b.md");
  });

  it("finds mixed bare and parenthesized links", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("(a.md) and b.md");
    expect(links).toHaveLength(2);
    expect(links?.[0]?.text).toBe("a.md");
    expect(links?.[1]?.text).toBe("b.md");
  });

  // --- No-match cases ---

  it("returns empty array for a line with no .md links", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("Just some plain text");
    expect(links).toHaveLength(0);
  });

  it("returns empty array for empty line", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("");
    expect(links).toHaveLength(0);
  });

  // --- File resolution ---

  it("calls getAbstractFileByPath for each matched link", () => {
    const { provideLinks, getAbstractFileByPath } = createBed();
    provideLinks("(a.md) and (b.md)");
    expect(getAbstractFileByPath).toHaveBeenCalledTimes(2);
    expect(getAbstractFileByPath).toHaveBeenCalledWith("a.md");
    expect(getAbstractFileByPath).toHaveBeenCalledWith("b.md");
  });

  it("links a file on a vault without getFileByPath", () => {
    // `Vault.getFileByPath` is new in Obsidian 1.5.7; the manifest allows 1.4.11.
    const { provideLinks } = createBed();
    const links = provideLinks("see notes/todo.md");
    expect(links).toHaveLength(1);
    expect(links?.[0]?.text).toBe("notes/todo.md");
  });

  it("omits a path that names a folder", () => {
    const { provideLinks, getAbstractFileByPath } = createBed();
    // A folder is an abstract file that is not a TFile.
    getAbstractFileByPath.mockReturnValue({ children: [], path: "dir.md" });
    expect(provideLinks("(dir.md)")).toHaveLength(0);
  });

  it("omits links whose files do not exist", () => {
    const { provideLinks } = createBed(false);
    const links = provideLinks("(test.md)");
    expect(links).toHaveLength(0);
  });

  // --- Activation ---

  /** Resolves after the opener's promise chain has run to its end. */
  const settled = (): Promise<void> =>
    new Promise((resolve) => {
      setImmediate(resolve);
    });

  it("waits for the leaf to be revealed before opening the file focused in it", async () => {
    const { provideLinks, openFile, revealLeaf, leaf } = createBed();
    const reveal = Promise.withResolvers<undefined>();
    revealLeaf.mockReturnValueOnce(reveal.promise);
    const links = provideLinks("(test.md)");
    expect(links).toHaveLength(1);

    links?.[0]?.activate(new MouseEvent("click"), "test.md");
    expect(revealLeaf).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(openFile).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(openFile).not.toHaveBeenCalled();

    reveal.resolve(undefined);
    await settled();
    expect(openFile).toHaveBeenCalledExactlyOnceWith(MOCK_FILE, {
      active: true,
    });
  });

  it("supports a void-returning revealLeaf", async () => {
    const { provideLinks, openFile, revealLeaf } = createBed();
    revealLeaf.mockReturnValueOnce(undefined);

    provideLinks("(test.md)")?.[0]?.activate(
      new MouseEvent("click"),
      "test.md",
    );

    await settled();
    expect(openFile).toHaveBeenCalledExactlyOnceWith(MOCK_FILE, {
      active: true,
    });
  });

  it("removes the reveal flash from the tab of the note it opens", async () => {
    const { provideLinks, openFile, revealLeaf, leaf } = createBed();
    // Obsidian keeps the leaf's tab header in `tabHeaderEl` and flashes it on reveal.
    const header = document.createElement("div");
    header.className = "workspace-tab-header";
    Object.assign(leaf, { tabHeaderEl: header });
    // A note that is still loading keeps the reveal pending.
    const reveal = Promise.withResolvers<undefined>();
    revealLeaf.mockImplementationOnce((): unknown => {
      header.classList.add("is-flashing");
      return reveal.promise;
    });

    provideLinks("(test.md)")?.[0]?.activate(
      new MouseEvent("click"),
      "test.md",
    );
    expect(revealLeaf).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(header.className).toBe("workspace-tab-header");

    reveal.resolve(undefined);
    await vi.waitFor(() => {
      expect(openFile).toHaveBeenCalledOnce();
    });
    expect(header.className).toBe("workspace-tab-header");
  });

  it("logs to console.error without opening the file when revealLeaf rejects", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(vi.fn());
    const { provideLinks, openFile, revealLeaf } = createBed();
    const error = new Error("reveal failed");
    revealLeaf.mockRejectedValueOnce(error);

    provideLinks("(test.md)")?.[0]?.activate(
      new MouseEvent("click"),
      "test.md",
    );

    await settled();
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(error);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("logs to console.error without throwing when revealLeaf throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(vi.fn());
    const { provideLinks, openFile, revealLeaf } = createBed();
    const error = new Error("reveal failed");
    revealLeaf.mockImplementationOnce(() => {
      throw error;
    });
    const link = provideLinks("(test.md)")?.[0];
    if (!link) throw new Error("Missing vault file link");

    expect(() => {
      link.activate(new MouseEvent("click"), "test.md");
    }).not.toThrow();

    await settled();
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(error);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("logs to console.error without throwing when fileLeaf throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(vi.fn());
    const { provideLinks, fileLeaf, revealLeaf, openFile } = createBed();
    const error = new Error("target failed");
    fileLeaf.mockImplementationOnce(() => {
      throw error;
    });
    const link = provideLinks("(test.md)")?.[0];
    if (!link) throw new Error("Missing vault file link");

    expect(() => {
      link.activate(new MouseEvent("click"), "test.md");
    }).not.toThrow();

    await settled();
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(error);
    expect(revealLeaf).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("opens nothing in a leaf closed while it was being revealed", async () => {
    const { provideLinks, openFile, revealLeaf, getLeavesOfType } = createBed();
    const reveal = Promise.withResolvers<undefined>();
    revealLeaf.mockReturnValueOnce(reveal.promise);
    const link = provideLinks("(test.md)")?.[0];
    if (!link) throw new Error("Missing vault file link");

    link.activate(new MouseEvent("click"), "test.md");
    getLeavesOfType.mockReturnValue([]);
    reveal.resolve(undefined);
    await settled();

    expect(openFile).not.toHaveBeenCalled();
    expect(getLeavesOfType).toHaveBeenLastCalledWith("markdown");
  });

  it("asks fileLeaf for a target on every click, not once", () => {
    const { provideLinks, fileLeaf } = createBed();
    const link = provideLinks("(test.md)")?.[0];
    link?.activate(new MouseEvent("click"), "test.md");
    link?.activate(new MouseEvent("click"), "test.md");
    expect(fileLeaf).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["middle", 1],
    ["secondary", 2],
  ])("opens nothing on the %s mouse button", async (_name, button) => {
    // xterm activates a link on any button, so a paste click lands here too.
    const { provideLinks, fileLeaf, revealLeaf, openFile } = createBed();
    const link = provideLinks("(test.md)")?.[0];
    if (!link) throw new Error("Missing vault file link");

    link.activate(new MouseEvent("mouseup", { button }), "test.md");
    await settled();

    expect(fileLeaf).not.toHaveBeenCalled();
    expect(revealLeaf).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("logs to console.error when openFile rejects", async () => {
    const consoleError = vi.fn();
    vi.spyOn(console, "error").mockImplementation(consoleError);
    const { provideLinks, openFile } = createBed();
    openFile.mockRejectedValueOnce(new Error("fail"));

    provideLinks("(test.md)")?.[0]?.activate(
      new MouseEvent("click"),
      "test.md",
    );

    await settled();
    expect(consoleError).toHaveBeenCalled();
  });

  // --- Disposal ---

  it("dispose() disposes the registered link provider", () => {
    const disposer = { dispose: vi.fn() };
    const registerLinkProvider = vi.fn(() => disposer);
    const terminal = {
      registerLinkProvider,
      buffer: { active: { getLine: vi.fn() } },
      element: document.createElement("div"),
    } as unknown as Terminal;

    const getAbstractFileByPath = vi.fn();
    const vault = { getAbstractFileByPath } as unknown as Vault;
    const app = { vault, workspace: {} as Workspace } as unknown as App;
    const context = { app } as unknown as PluginContext;
    const addon = new VaultFileLinksAddon(context, vi.fn());
    addon.activate(terminal);

    addon.dispose();
    expect(disposer.dispose).toHaveBeenCalled();
  });

  // --- Link range x-coordinates ---

  it("computes correct x-range for link at line start", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("(file.md)");
    expect(links).toHaveLength(1);
    // `(` is column 1, `f` starts at column 2.
    expect(links?.[0]?.range.start.x).toBe(2);
    // `(` + `file.md` = 8 visual columns (all ASCII).
    expect(links?.[0]?.range.end.x).toBe(8);
  });

  it("computes correct x-range for link after ASCII text", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("see (file.md) here");
    expect(links).toHaveLength(1);
    // `see ` is 4 columns, `(` is column 5, `f` starts at column 6.
    expect(links?.[0]?.range.start.x).toBe(6);
    // `see (file.md` = 12 visual columns (all ASCII).
    expect(links?.[0]?.range.end.x).toBe(12);
  });

  it("accounts for double-width characters in x-range", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("中文(content.md)");
    expect(links).toHaveLength(1);
    // `中` = 2 columns, `文` = 2 columns, `(` = 1 column → `f` at column 6.
    expect(links?.[0]?.range.start.x).toBe(6);
    // `content.md` = 10 chars, all ASCII, adds 10 columns past `(`.
    expect(links?.[0]?.range.end.x).toBe(15);
  });

  it("x-range end minus start plus one equals path visual length", () => {
    const { provideLinks } = createBed();
    const links = provideLinks("(abc.md)");
    expect(links).toHaveLength(1);
    // "abc.md" is 6 ASCII chars, each 1 column wide.
    expect(
      (links?.[0]?.range.end.x ?? 0) - (links?.[0]?.range.start.x ?? 0) + 1,
    ).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// ProgramStatusAddon
// ---------------------------------------------------------------------------

/**
 * Minimal mock Terminal for ProgramStatusAddon tests.
 *
 * Captures the OSC and ESC handlers registered on `parser` so tests can fire
 * them directly, as xterm.js does when the sequence arrives, and returns what
 * each handler returned.
 */
function createStatusMockTerminal(): {
  terminal: Terminal;
  inputSpy: ReturnType<typeof vi.fn>;
  triggerOsc: (ident: number, payload: string) => boolean[];
  triggerEsc: (final: string) => boolean[];
} {
  const oscHandlers: Record<number, Array<(data: string) => boolean>> = {};
  const escHandlers: Record<string, Array<() => boolean>> = {};
  const inputSpy = vi.fn();
  const register = <T>(bucket: T[], handler: T): IDisposable => {
    bucket.push(handler);
    return {
      dispose: vi.fn(() => {
        const index = bucket.indexOf(handler);
        if (index >= 0) {
          bucket.splice(index, 1);
        }
      }),
    };
  };

  const terminal = {
    // The addon schedules on this element's window, which is the global one.
    element: document.createElement("div"),
    input: inputSpy,
    parser: {
      registerOscHandler(
        ident: number,
        handler: (data: string) => boolean,
      ): IDisposable {
        return register((oscHandlers[ident] ??= []), handler);
      },
      registerEscHandler(
        id: { final: string },
        handler: () => boolean,
      ): IDisposable {
        return register((escHandlers[id.final] ??= []), handler);
      },
    },
  } as unknown as Terminal;

  return {
    terminal,
    inputSpy,
    triggerOsc: (ident, payload) =>
      [...(oscHandlers[ident] ?? [])].map((handler) => handler(payload)),
    triggerEsc: (final) =>
      [...(escHandlers[final] ?? [])].map((handler) => handler()),
  };
}

describe("ProgramStatusAddon", () => {
  const base64 = (text: string): string =>
    Buffer.from(text, "utf8").toString("base64");

  // Animation frames are a hand-driven queue and only the timeout pair is
  // faked. Vitest's fake timers can fake `requestAnimationFrame` too; mixing
  // both would leave it unclear which one a test is driving.
  let frames: Map<number, FrameRequestCallback>;
  let nextFrameHandle: number;
  let requestFrame: ReturnType<typeof vi.fn>;
  let cancelFrame: ReturnType<typeof vi.fn>;
  /** Runs what waits for a frame: of the main window, or of `queue`. */
  const runFrame = (queue = frames): void => {
    const due = [...queue.values()];
    queue.clear();
    for (const callback of due) {
      callback(0);
    }
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    frames = new Map();
    nextFrameHandle = 1;
    requestFrame = vi.fn((callback: FrameRequestCallback): number => {
      const handle = nextFrameHandle++;
      frames.set(handle, callback);
      return handle;
    });
    cancelFrame = vi.fn((handle: number): void => {
      frames.delete(handle);
    });
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("cancelAnimationFrame", cancelFrame);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function createBed() {
    const mock = createStatusMockTerminal();
    const onChange =
      vi.fn<(status: ProgramStatusAddon.Status | null) => void>();
    const addon = new ProgramStatusAddon({ onChange });
    addon.activate(mock.terminal);
    return {
      ...mock,
      addon,
      onChange,
      report: (payload: string): boolean[] => mock.triggerOsc(7501, payload),
    };
  }

  it("has no status before anything is reported, or before activation", () => {
    const onChange = vi.fn();
    const idle = new ProgramStatusAddon({ onChange });
    expect(idle.status).toBeNull();
    expect(() => {
      idle.processExited();
      idle.markSeen();
      idle.dispose();
    }).not.toThrow();

    const { addon } = createBed();
    expect(addon.status).toBeNull();
    runFrame();
    vi.runAllTimers();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("sets the status from a report and marks the sequence handled", () => {
    const { addon, report, inputSpy } = createBed();

    expect(
      report(
        `state=blocked:kind=permission:app=terraform:progress=40:msg=${base64("Apply 3 to add?")}`,
      ),
    ).toEqual([true]);

    expect(addon.status).toStrictEqual({
      app: "terraform",
      kind: "permission",
      message: "Apply 3 to add?",
      progress: 40,
      state: "blocked",
      title: null,
    });
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("passes title and message through displayText", () => {
    const { addon, report } = createBed();

    report(
      `state=working:title=${base64("safe‮gnp.exe")}:msg=${base64("a​b c")}`,
    );
    expect(addon.status?.title).toBe("safegnp.exe");
    expect(addon.status?.message).toBe("ab c");

    // Text made only of invisible characters is no text.
    report(`state=working:msg=${base64("​‮")}`);
    expect(addon.status?.message).toBeNull();
  });

  it("keeps markup in a message as literal text", () => {
    const { addon, report } = createBed();
    const html = '<img src=x onerror="alert(1)"> **bold**';

    report(`state=blocked:msg=${base64(html)}`);

    expect(addon.status?.message).toBe(html);
  });

  it("takes app from the nearest ancestor record", () => {
    const { addon, report } = createBed();

    report("state=idle:app=deploy");
    report("state=working:id=eu/west");

    expect(addon.status?.state).toBe("working");
    expect(addon.status?.app).toBe("deploy");
  });

  it("replaces the record on every report and removes it on clear", () => {
    const { addon, report } = createBed();

    report(`state=blocked:kind=auth:msg=${base64("Password")}`);
    report("state=working");
    expect(addon.status).toStrictEqual({
      app: null,
      kind: null,
      message: null,
      progress: null,
      state: "working",
      title: null,
    });

    report("state=clear");
    expect(addon.status).toBeNull();
  });

  it("changes nothing on a report the protocol rejects", () => {
    const { addon, report, onChange } = createBed();
    report("state=working:app=brew");
    runFrame();
    onChange.mockClear();
    requestFrame.mockClear();

    const rejected = [
      "state=thinking",
      "state=done:msg=a",
      `state=done:msg=${base64("a\nb")}`,
      "state=done:id=a b",
      `state=done:app=${"a".repeat(33)}`,
      `state=done:msg=${"A".repeat(5000)}`,
    ];
    for (const payload of rejected) {
      expect(report(payload), payload).toEqual([true]);
    }

    expect(addon.status?.state).toBe("working");
    expect(addon.status?.app).toBe("brew");
    expect(requestFrame).not.toHaveBeenCalled();
    runFrame();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("answers the detection query with the fixed reply, as non-user input", () => {
    const { addon, report, inputSpy, onChange } = createBed();

    expect(report("?")).toEqual([true]);

    expect(inputSpy).toHaveBeenCalledOnce();
    expect(inputSpy).toHaveBeenCalledWith(DETECTION_REPLY, false);
    expect(addon.status).toBeNull();
    runFrame();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("writes nothing back for a report", () => {
    const { report, inputSpy } = createBed();

    report("state=working");
    report("state=clear");
    report("state=nonsense");

    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("drops working and blocked at OSC 133;A, keeps done and error", () => {
    const { addon, report, triggerOsc } = createBed();
    report("state=working");
    report("state=blocked:id=a");
    report("state=done:id=b");
    report("state=error:id=c");
    expect(addon.status?.state).toBe("blocked");

    // Returns false so xterm.js and other handlers still see the sequence.
    expect(triggerOsc(133, "A")).toEqual([false]);
    expect(addon.status?.state).toBe("error");

    report("state=clear:id=c");
    expect(addon.status?.state).toBe("done");

    report("state=blocked");
    expect(triggerOsc(133, "A;aid=1")).toEqual([false]);
    expect(addon.status?.state).toBe("done");
  });

  it("leaves records alone at the other OSC 133 marks", () => {
    const { addon, report, triggerOsc } = createBed();
    report("state=working");

    for (const payload of ["B", "C", "D;0", "", "P;k=A"]) {
      expect(triggerOsc(133, payload), payload).toEqual([false]);
    }

    expect(addon.status?.state).toBe("working");
  });

  describe("onPrompt", () => {
    /** A bed whose owner also hears of prompts, with the order of the calls. */
    function createPromptBed() {
      const mock = createStatusMockTerminal(),
        calls: string[] = [],
        onChange = vi.fn((status: ProgramStatusAddon.Status | null) => {
          calls.push(`status ${status?.state ?? "none"} ${status?.app ?? ""}`);
        }),
        onPrompt = vi.fn(() => {
          calls.push("prompt");
        }),
        addon = new ProgramStatusAddon({ onChange, onPrompt });
      addon.activate(mock.terminal);
      return {
        ...mock,
        addon,
        calls,
        onChange,
        onPrompt,
        report: (payload: string): boolean[] => mock.triggerOsc(7501, payload),
      };
    }

    it("tells of a prompt after a kept Done in the next frame, and keeps the record and its status", () => {
      // tracker-probe-2.ts A: the record a finished program leaves.
      const { addon, calls, onPrompt, report, triggerOsc } = createPromptBed();
      report("state=done:app=codex");
      runFrame();
      expect(triggerOsc(133, "A")).toEqual([false]);
      expect(onPrompt).not.toHaveBeenCalled();
      runFrame();
      expect(calls).toEqual(["status done codex", "prompt"]);
      expect(addon.status).toMatchObject({ app: "codex", state: "done" });
    });

    it("tells the prompt after the status it follows, when both come in one frame", () => {
      const { calls, report, triggerOsc } = createPromptBed();
      report("state=done:app=claude");
      triggerOsc(133, "A");
      runFrame();
      expect(calls).toEqual(["status done claude", "prompt"]);
    });

    it("forgets a prompt that a report follows in the same frame", () => {
      const { calls, report, triggerOsc } = createPromptBed();
      report("state=done:app=claude");
      runFrame();
      triggerOsc(133, "A");
      report("state=working:app=codex");
      runFrame();
      expect(calls).toEqual(["status done claude", "status working codex"]);
    });

    it("says nothing of a prompt with no record, and asks for no frame", () => {
      const { calls, triggerOsc } = createPromptBed();
      triggerOsc(133, "A");
      expect(requestFrame).not.toHaveBeenCalled();
      runFrame();
      expect(calls).toEqual([]);
    });

    it("leaves a prompt that dropped the only record to the status", () => {
      const { calls, report, triggerOsc } = createPromptBed();
      report("state=working:app=claude");
      runFrame();
      triggerOsc(133, "A");
      runFrame();
      expect(calls).toEqual(["status working claude", "status none "]);
    });

    it("tells once per prompt, and not at the other marks", () => {
      const { onPrompt, report, triggerOsc } = createPromptBed();
      report("state=error:app=cargo");
      runFrame();
      for (const payload of ["B", "C", "D;0", "", "P;k=A"]) {
        triggerOsc(133, payload);
      }
      runFrame();
      expect(onPrompt).not.toHaveBeenCalled();
      triggerOsc(133, "A");
      triggerOsc(133, "A;aid=1");
      runFrame();
      runFrame();
      expect(onPrompt).toHaveBeenCalledOnce();
      triggerOsc(133, "A");
      runFrame();
      expect(onPrompt).toHaveBeenCalledTimes(2);
    });

    it("asks for no frame at a prompt after a kept record when nobody listens for prompts", () => {
      const { report, triggerOsc } = createBed();
      report("state=done:app=claude");
      runFrame();
      requestFrame.mockClear();
      triggerOsc(133, "A");
      expect(requestFrame).not.toHaveBeenCalled();
    });

    it("says nothing after it is disposed", () => {
      const { addon, onPrompt, report, triggerOsc } = createPromptBed();
      report("state=done:app=claude");
      runFrame();
      triggerOsc(133, "A");
      addon.dispose();
      runFrame();
      expect(onPrompt).not.toHaveBeenCalled();
    });
  });

  describe("onReport", () => {
    it("tells of each report as it is parsed, before the frame that announces it", () => {
      const calls: string[] = [],
        mock = createStatusMockTerminal(),
        addon = new ProgramStatusAddon({
          onChange: (status) => {
            calls.push(`status ${status?.state ?? "none"}`);
          },
          onReport: () => {
            calls.push("report");
          },
        });
      addon.activate(mock.terminal);
      mock.triggerOsc(7501, "state=working:app=claude");
      expect(calls).toEqual(["report"]);
      // The same again changes nothing shown, and is still a report.
      mock.triggerOsc(7501, "state=working:app=claude");
      mock.triggerOsc(7501, "state=done:app=claude");
      expect(calls).toEqual(["report", "report", "report"]);
      runFrame();
      expect(calls).toEqual(["report", "report", "report", "status done"]);
    });

    it("says nothing of a query, a clear, a prompt or a reset", () => {
      const onReport = vi.fn(),
        mock = createStatusMockTerminal(),
        addon = new ProgramStatusAddon({ onChange: vi.fn(), onReport });
      addon.activate(mock.terminal);
      mock.triggerOsc(7501, "?");
      mock.triggerOsc(7501, "state=clear");
      mock.triggerOsc(133, "A");
      mock.triggerEsc("c");
      expect(onReport).not.toHaveBeenCalled();
      expect(addon.status).toBeNull();
    });
  });

  describe("onRepeat", () => {
    /** A bed whose owner also hears of prompts and repeats, in order. */
    function createRepeatBed() {
      const mock = createStatusMockTerminal(),
        calls: string[] = [],
        onChange = vi.fn((status: ProgramStatusAddon.Status | null) => {
          calls.push(`status ${status?.state ?? "none"} ${status?.app ?? ""}`);
        }),
        onPrompt = vi.fn(() => {
          calls.push("prompt");
        }),
        onRepeat = vi.fn((status: ProgramStatusAddon.Status | null) => {
          calls.push(`repeat ${status?.state ?? "none"} ${status?.app ?? ""}`);
        }),
        addon = new ProgramStatusAddon({ onChange, onPrompt, onRepeat }),
        report = (payload: string): boolean[] => mock.triggerOsc(7501, payload),
        /** Done, a frame, the same again, a frame. */
        repeat = (): void => {
          report("state=done:app=claude");
          runFrame();
          report("state=done:app=claude");
          runFrame();
        };
      addon.activate(mock.terminal);
      return { ...mock, addon, calls, onChange, onRepeat, repeat, report };
    }

    it("tells of a report that leaves the status as announced, in place of onChange", () => {
      const { calls, repeat } = createRepeatBed();
      repeat();
      expect(calls).toEqual(["status done claude", "repeat done claude"]);
    });

    it("tells once for several identical reports in one frame", () => {
      const { calls, report } = createRepeatBed();
      report("state=done:app=claude");
      runFrame();
      report("state=done:app=claude");
      report("state=done:app=claude");
      report("state=done:app=claude");
      runFrame();
      runFrame();
      expect(calls).toEqual(["status done claude", "repeat done claude"]);
    });

    it("tells of a report of a record that does not show, with the status that shows", () => {
      const { calls, report } = createRepeatBed();
      report("state=done:app=claude");
      runFrame();
      // Idle is less urgent than Done: the record shown stays Done.
      report("id=a:state=idle");
      runFrame();
      expect(calls).toEqual(["status done claude", "repeat done claude"]);
    });

    it("leaves a forced renotify to onChange", () => {
      const { addon, calls, onChange, onRepeat, report, repeat } =
        createRepeatBed();
      repeat();
      expect(onRepeat).toHaveBeenCalledOnce();
      addon.markSeen();
      report("state=done:app=claude");
      runFrame();
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(onRepeat).toHaveBeenCalledOnce();
      expect(calls).toEqual([
        "status done claude",
        "repeat done claude",
        "status done claude",
      ]);
    });

    it("comes before the prompt of the same frame", () => {
      const { calls, report, triggerOsc } = createRepeatBed();
      report("state=done:app=claude");
      runFrame();
      report("state=done:app=claude");
      triggerOsc(133, "A");
      runFrame();
      expect(calls).toEqual([
        "status done claude",
        "repeat done claude",
        "prompt",
      ]);
    });

    it("is all that follows a prompt and a report in one frame", () => {
      const { calls, report, triggerOsc } = createRepeatBed();
      report("state=done:app=claude");
      runFrame();
      triggerOsc(133, "A");
      report("state=done:app=claude");
      runFrame();
      expect(calls).toEqual(["status done claude", "repeat done claude"]);
    });

    it("says nothing of a report parsed after the process ended", () => {
      const { addon, onRepeat, report, repeat } = createRepeatBed();
      repeat();
      expect(onRepeat).toHaveBeenCalledOnce();
      addon.processExited();
      report("state=done:app=claude");
      runFrame();
      vi.runAllTimers();
      expect(onRepeat).toHaveBeenCalledOnce();
    });

    it("says nothing once disposed", () => {
      const { addon, onRepeat, report, repeat } = createRepeatBed();
      repeat();
      expect(onRepeat).toHaveBeenCalledOnce();
      report("state=done:app=claude");
      addon.dispose();
      runFrame();
      vi.runAllTimers();
      expect(onRepeat).toHaveBeenCalledOnce();
    });

    it("says nothing when the status changed", () => {
      const { calls, onRepeat, report } = createRepeatBed();
      report("state=working:app=claude");
      runFrame();
      report("state=done:app=claude");
      runFrame();
      expect(onRepeat).not.toHaveBeenCalled();
      expect(calls).toEqual(["status working claude", "status done claude"]);
    });
  });

  it("drops working and blocked when the process exits, keeps done and error", () => {
    const { addon, report } = createBed();
    report("state=working");
    report("state=blocked:id=a");
    report("state=done:id=b");
    report("state=error:id=c");

    addon.processExited();

    expect(addon.status?.state).toBe("error");
    report("state=clear:id=c");
    expect(addon.status?.state).toBe("done");
    report("state=clear:id=b");
    expect(addon.status).toBeNull();
  });

  it("clears every record on ESC c and lets xterm reset", () => {
    const { addon, report, triggerEsc } = createBed();
    report("state=done");
    report("state=error:id=a");
    report("state=working:id=b");

    expect(triggerEsc("c")).toEqual([false]);

    expect(addon.status).toBeNull();
  });

  it("shows the more urgent of two records: blocked > error > working > done > idle", () => {
    const order = ["blocked", "error", "working", "done", "idle"] as const;
    for (const [rank, urgent] of order.entries()) {
      for (const calm of order.slice(rank + 1)) {
        const first = createBed();
        first.report(`state=${urgent}:id=a`);
        first.report(`state=${calm}:id=b`);
        expect(first.addon.status?.state, `${urgent} then ${calm}`).toBe(
          urgent,
        );

        const second = createBed();
        second.report(`state=${calm}:id=b`);
        second.report(`state=${urgent}:id=a`);
        expect(second.addon.status?.state, `${calm} then ${urgent}`).toBe(
          urgent,
        );
      }
    }
  });

  it("coalesces a burst of reports into one onChange per animation frame", () => {
    const { addon, report, onChange } = createBed();
    const seen: (ProgramStatusAddon.Status | null)[] = [];
    onChange.mockImplementation(() => {
      seen.push(addon.status);
    });

    report("state=working:progress=1");
    report("state=working:progress=2");
    report("state=blocked:kind=question");
    expect(onChange).not.toHaveBeenCalled();
    expect(requestFrame).toHaveBeenCalledOnce();

    runFrame();
    expect(onChange).toHaveBeenCalledOnce();
    const expected = {
      app: null,
      kind: "question",
      message: null,
      progress: null,
      state: "blocked",
      title: null,
    };
    expect(onChange).toHaveBeenCalledWith(expected);
    // What onChange receives is what the getter returns at that moment.
    expect(seen).toStrictEqual([expected]);

    report("state=clear");
    runFrame();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(null);
    vi.runAllTimers();
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("does not call onChange for an identical status", () => {
    const { report, onChange, triggerOsc, triggerEsc, addon } = createBed();
    report("state=done:app=cargo");
    runFrame();
    expect(onChange).toHaveBeenCalledOnce();

    // The same report again, and a less urgent record beneath it.
    report("state=done:app=cargo");
    report("state=idle:id=child");
    runFrame();
    // A burst that ends where it started.
    report("state=working:app=cargo");
    report("state=done:app=cargo");
    runFrame();
    // Lifetime events that remove nothing visible.
    triggerOsc(133, "A");
    addon.processExited();
    runFrame();
    expect(onChange).toHaveBeenCalledOnce();

    // Each field counts.
    report("state=done:app=brew");
    runFrame();
    expect(onChange).toHaveBeenCalledTimes(2);
    report(`state=done:app=brew:msg=${base64("Upgraded")}`);
    runFrame();
    expect(onChange).toHaveBeenCalledTimes(3);
    report(`state=done:app=brew:msg=${base64("Upgraded")}:title=QQ==`);
    runFrame();
    expect(onChange).toHaveBeenCalledTimes(4);

    triggerEsc("c");
    triggerEsc("c");
    runFrame();
    expect(onChange).toHaveBeenCalledTimes(5);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("notifies on progress and kind changes alone", () => {
    const { report, onChange } = createBed();
    report("state=blocked:progress=10");
    runFrame();
    report("state=blocked:progress=11");
    runFrame();
    report("state=blocked:progress=11:kind=auth");
    runFrame();
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it("uses a timer instead of an animation frame while the document is hidden", () => {
    const { report, onChange } = createBed();
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);

    report("state=working");
    report("state=done");
    expect(requestFrame).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();

    vi.runAllTimers();
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.calls[0]?.[0]?.state).toBe("done");
  });

  it("uses a timer when requestAnimationFrame is unavailable", () => {
    const { report, onChange } = createBed();
    vi.stubGlobal("requestAnimationFrame", undefined);

    report("state=working");
    expect(onChange).not.toHaveBeenCalled();

    vi.runAllTimers();
    expect(onChange).toHaveBeenCalledOnce();
  });

  /** A window of its own, as a pop-out is: its frames run only when told to. */
  function createWindow() {
    const queued = new Map<number, FrameRequestCallback>(),
      win = {
        cancelAnimationFrame: vi.fn((handle: number): void => {
          queued.delete(handle);
        }),
        clearTimeout: vi.fn<(handle: number) => void>(),
        closed: false,
        document: { hidden: false },
        requestAnimationFrame: vi.fn(
          (callback: FrameRequestCallback): number => {
            const handle = ++handles;
            queued.set(handle, callback);
            return handle;
          },
        ),
        setTimeout: vi.fn<(callback: () => void, delay: number) => number>(),
      };
    // Mutable: counts the requests, so that no handle is given out twice.
    let handles = 0;
    return {
      /** Puts the terminal's element into this window. */
      hold: (terminal: Terminal): void => {
        Object.assign(terminal, {
          element: { ownerDocument: { defaultView: win } },
        });
      },
      runFrame: (): void => {
        runFrame(queued);
      },
      win,
    };
  }

  it("takes a waiting notification along when it is told that the terminal changed its window", () => {
    const { addon, report, onChange, terminal } = createBed(),
      popout = createWindow(),
      main = createWindow();
    popout.hold(terminal);
    report("state=working");
    expect(popout.win.requestAnimationFrame).toHaveBeenCalledOnce();

    // The tab is dragged back and the pop-out closes: its frame never comes.
    main.hold(terminal);
    addon.windowMigrated();
    expect(popout.win.cancelAnimationFrame).toHaveBeenCalledExactlyOnceWith(1);
    expect(main.win.requestAnimationFrame).toHaveBeenCalledOnce();
    main.runFrame();
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.calls[0]?.[0]?.state).toBe("working");

    // Nothing waits any more: a second move asks nobody.
    popout.hold(terminal);
    addon.windowMigrated();
    expect(popout.win.requestAnimationFrame).toHaveBeenCalledOnce();
  });

  it("asks the terminal's window again at the next report when it had asked another", () => {
    const { report, onChange, terminal } = createBed(),
      popout = createWindow(),
      main = createWindow();
    popout.hold(terminal);
    report("state=working");

    main.hold(terminal);
    report("state=done");
    expect(popout.win.cancelAnimationFrame).toHaveBeenCalledExactlyOnceWith(1);
    main.runFrame();
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.calls[0]?.[0]?.state).toBe("done");
    // The terminal follows its program from here on.
    report("state=error");
    main.runFrame();
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("does not go on waiting for a window that has closed", () => {
    const { report, terminal } = createBed(),
      popout = createWindow();
    popout.hold(terminal);
    report("state=working");
    report("state=working:progress=10");
    // One request while the window is open, however many reports.
    expect(popout.win.requestAnimationFrame).toHaveBeenCalledOnce();

    popout.win.closed = true;
    report("state=done");
    expect(popout.win.cancelAnimationFrame).toHaveBeenCalledExactlyOnceWith(1);
    expect(popout.win.requestAnimationFrame).toHaveBeenCalledTimes(2);
  });

  it("keeps done and error when the user has seen them", () => {
    const { addon, report, onChange } = createBed();
    report("state=done");
    report("state=error:id=a");
    runFrame();

    addon.markSeen();
    runFrame();
    vi.runAllTimers();

    expect(addon.status?.state).toBe("error");
    report("state=clear:id=a");
    expect(addon.status?.state).toBe("done");
    // Looking is not a change of status.
    expect(onChange).toHaveBeenCalledOnce();
  });

  it("announces the next report after the user looked, even an identical one", () => {
    const { addon, report, onChange } = createBed();
    report("state=done");
    runFrame();
    expect(onChange).toHaveBeenCalledOnce();

    addon.markSeen();
    report("state=done");
    runFrame();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1]?.[0]?.state).toBe("done");

    // Only once per look.
    report("state=done");
    runFrame();
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("drops a working report that is parsed after the exit", () => {
    const { addon, report, onChange } = createBed();
    report("state=working");
    runFrame();
    addon.processExited();
    runFrame();
    expect(onChange).toHaveBeenLastCalledWith(null);
    onChange.mockClear();

    // The last output of the program, parsed when its exit was handled
    // already: nothing comes after it that could take the mark off again.
    report("state=working");
    report("state=blocked:id=ask");
    report("state=idle:id=rest");
    runFrame();
    vi.runAllTimers();
    expect(addon.status).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps a done that is parsed after the exit", () => {
    const { addon, report, onChange } = createBed();
    report("state=working");
    runFrame();
    addon.processExited();

    report("state=done");
    runFrame();
    expect(addon.status?.state).toBe("done");
    expect(onChange.mock.lastCall?.[0]?.state).toBe("done");
    report("state=error:id=tests");
    runFrame();
    expect(addon.status?.state).toBe("error");
  });

  it("does not announce a seen done again for a working report that is parsed after the exit", () => {
    const { addon, report, onChange } = createBed();
    report("state=done:id=build");
    runFrame();
    addon.markSeen();
    addon.processExited();

    report("state=working");
    runFrame();
    expect(addon.status?.state).toBe("done");
    expect(onChange).toHaveBeenCalledOnce();
  });

  it("does not announce a seen done again for a report of another record", () => {
    const { addon, report, onChange } = createBed();
    report("state=done:id=a");
    runFrame();
    expect(onChange).toHaveBeenCalledOnce();

    addon.markSeen();
    // Record `a` still wins: nothing finished, and the tab shows the same.
    report("state=idle:id=b");
    runFrame();
    expect(addon.status?.state).toBe("done");
    expect(onChange).toHaveBeenCalledOnce();

    // A second done of the record that shows is news, as before.
    report("state=done:id=a");
    runFrame();
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("touches the terminal only when it is loaded: three handlers, and each goes on dispose", () => {
    const mock = createStatusMockTerminal(),
      osc = vi.spyOn(mock.terminal.parser, "registerOscHandler"),
      esc = vi.spyOn(mock.terminal.parser, "registerEscHandler"),
      addon = new ProgramStatusAddon({ onChange: vi.fn() });
    // Made, not loaded: the terminal has not heard of it.
    expect(osc).not.toHaveBeenCalled();
    expect(esc).not.toHaveBeenCalled();

    addon.activate(mock.terminal);
    expect(osc.mock.calls.map(([ident]) => ident)).toEqual([7501, 133]);
    expect(esc.mock.calls.map(([id]) => id)).toEqual([{ final: "c" }]);

    // One answer per handler that is there: the report is taken, the other
    // two are left for whoever else listens.
    expect(mock.triggerOsc(7501, "state=idle")).toEqual([true]);
    expect(mock.triggerOsc(133, "A")).toEqual([false]);
    expect(mock.triggerEsc("c")).toEqual([false]);

    addon.dispose();
    expect(mock.triggerOsc(7501, "state=idle")).toEqual([]);
    expect(mock.triggerOsc(133, "A")).toEqual([]);
    expect(mock.triggerEsc("c")).toEqual([]);
    expect(osc).toHaveBeenCalledTimes(2);
    expect(esc).toHaveBeenCalledOnce();
  });

  it("knows nothing of what the addon before it on the same terminal was told", () => {
    const { addon, terminal, report, onChange, inputSpy } = createBed();
    report("state=working");
    report("state=done:id=a");
    runFrame();
    expect(onChange).toHaveBeenCalledOnce();
    addon.dispose();
    // Nobody listens in between: no status is kept and the query gets no reply.
    expect(report("state=error")).toEqual([]);
    expect(report("?")).toEqual([]);
    expect(inputSpy).not.toHaveBeenCalled();

    const next = new ProgramStatusAddon({ onChange });
    next.activate(terminal);
    expect(next.status).toBeNull();
    runFrame();
    vi.runAllTimers();
    expect(onChange).toHaveBeenCalledOnce();

    report("?");
    expect(inputSpy).toHaveBeenCalledExactlyOnceWith(DETECTION_REPLY, false);
    next.dispose();
  });

  /*
   * The cases above hand the addon a parser made for them. These load it on
   * a terminal of xterm.js itself: what that parser hands a handler, where a
   * reply goes, and that the addon comes off a running terminal and a new
   * one goes on.
   */
  describe("on a real xterm terminal", () => {
    const sequence = (payload: string): string =>
      `\u001b]7501;${payload}\u001b\\`;

    function openTerminal() {
      const terminal = new Terminal(),
        host = document.body.appendChild(document.createElement("div")),
        replies: string[] = [],
        changes: (string | null)[] = [];
      // A terminal that was never opened has no element, and the addon asks
      // the window of its element for a frame.
      Object.defineProperty(terminal, "element", { get: () => host });
      terminal.onData((data) => replies.push(data));
      return {
        changes,
        load: (): ProgramStatusAddon => {
          const addon = new ProgramStatusAddon({
            onChange: (status) => changes.push(status?.state ?? null),
          });
          terminal.loadAddon(addon);
          return addon;
        },
        /** The terminal parses what it was given in a later task: this is it. */
        parse: (): void => {
          vi.runAllTimers();
          runFrame();
        },
        replies,
        terminal,
      };
    }

    it("answers the query, stops when disposed, and lets a second addon take over", () => {
      const { changes, load, parse, replies, terminal } = openTerminal(),
        first = load();
      terminal.write(sequence("?"));
      parse();
      expect(replies).toEqual([DETECTION_REPLY]);
      // Ended by BEL instead of ST.
      terminal.write("\u001b]7501;?\u0007");
      parse();
      expect(replies).toEqual([DETECTION_REPLY, DETECTION_REPLY]);

      first.dispose();
      first.dispose();
      terminal.write(sequence("?") + sequence("state=working"));
      parse();
      expect(replies).toHaveLength(2);
      expect(changes).toEqual([]);

      load();
      terminal.write(sequence("state=working"));
      parse();
      expect(changes).toEqual(["working"]);
      // A full reset still resets the terminal, and drops every record.
      terminal.write("\u001bc");
      parse();
      expect(changes).toEqual(["working", null]);
      expect(() => {
        terminal.dispose();
      }).not.toThrow();
    });

    it("drops a working report that the terminal parses after the exit", () => {
      const { changes, load, parse, terminal } = openTerminal(),
        addon = load();
      // The last output of the process waits to be parsed when its exit is
      // handled.
      terminal.write(sequence("state=working"));
      addon.processExited();
      parse();
      expect(addon.status).toBeNull();
      expect(changes).toEqual([]);
      terminal.dispose();
    });

    it("does not announce a seen done again for a report of another record", () => {
      const { changes, load, parse, terminal } = openTerminal(),
        addon = load();
      terminal.write(sequence("state=done:id=a"));
      parse();
      expect(changes).toEqual(["done"]);

      addon.markSeen();
      terminal.write(sequence("state=idle:id=b"));
      parse();
      expect(addon.status?.state).toBe("done");
      expect(changes).toEqual(["done"]);
      terminal.dispose();
    });
  });

  it("stops everything on dispose", () => {
    const { addon, report, onChange, triggerOsc, triggerEsc, inputSpy } =
      createBed();
    report("state=working");
    expect(requestFrame).toHaveBeenCalledOnce();

    addon.dispose();

    // The pending notification is cancelled, not merely ignored.
    expect(cancelFrame).toHaveBeenCalledOnce();
    expect(frames.size).toBe(0);
    // Every parser handler is gone.
    expect(report("state=done")).toEqual([]);
    expect(report("?")).toEqual([]);
    expect(triggerOsc(133, "A")).toEqual([]);
    expect(triggerEsc("c")).toEqual([]);
    // Late calls from the owner schedule nothing.
    addon.processExited();
    addon.markSeen();
    runFrame();
    vi.runAllTimers();
    expect(requestFrame).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("cancels a pending timer on dispose", () => {
    const { addon, report, onChange } = createBed();
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    report("state=working");
    expect(vi.getTimerCount()).toBe(1);

    addon.dispose();

    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(onChange).not.toHaveBeenCalled();
  });
});
