/**
 * Unit tests for `src/terminal/view.ts` — tab names, opening, and placement.
 *
 * Covers:
 * - `TerminalView.State` defaults and `fix()`
 * - `getDisplayText`
 * - `spawn` reveal and focus rules
 * - `getLeaf` session-usage anchoring
 * - `fileLinkLeaf`: the leaf a clicked vault file link opens in
 * - Copy and edit pane-menu entries
 * - `focus` reveal ordering and failure handling
 * - Program status on the tab under Still and Animated, and nothing of it
 *   under None but the icon's size; the tab's icon under each Program status
 * - `dressUnloadedTabs` and `undressUnloadedTabs`: the icon and size of tabs
 *   whose view is not loaded
 */
import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import * as library from "@polyipseity/obsidian-plugin-library";
import { readStateCollaboratively } from "@polyipseity/obsidian-plugin-library";
import {
  App,
  ButtonComponent,
  DropdownComponent,
  ExtraButtonComponent,
  Menu,
  Modal,
  Setting,
  TextComponent,
  View,
  WorkspaceLeaf,
  getIcon as registeredIcon,
  setIcon,
} from "obsidian";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { flushSync, tick as svelteTick, unmount } from "svelte";
import {
  afterEach,
  beforeEach,
  describe,
  it,
  expect,
  onTestFinished,
  vi,
} from "vitest";
import { PluginLocales } from "../../../assets/locales.js";
import type { TerminalPlugin } from "../../../src/main.js";
import {
  TERMINAL_CONPTY_HOST_EXIT_WAIT,
  WINDOWS_CMD_PATH,
} from "../../../src/magic.js";
import { ensureProgramIcon, tabIconId } from "../../../src/icons.js";
import { Settings } from "../../../src/settings-data.js";
import { ProgramStatusAddon } from "../../../src/terminal/emulator-addons.js";
import * as environment from "../../../src/terminal/environment.js";
import { mergeTerminalOptions } from "../../../src/terminal/options.js";
import * as profileProperties from "../../../src/terminal/profile-properties.js";
import { PROFILE_PRESETS } from "../../../src/terminal/profile-presets.js";
import released328 from "../../fixtures/data-3.28.0.json" with { type: "json" };
import { DETECTION_REPLY } from "../../../src/terminal/program-status.js";
import type {
  ForegroundProgram,
  ForegroundProgramListener,
} from "../../../src/terminal/foreground-program.js";
import {
  PROGRAM_FACE_DWELL_MILLISECONDS,
  PROGRAM_NAME_PROMPT_MILLISECONDS,
} from "../../../src/terminal/program-face.js";
import { TabStatusPresenter } from "../../../src/terminal/tab-status.js";
import {
  CONPTY_READY_TIMEOUT_MS,
  ConPtyControlError,
  ConPtyPseudoterminal,
  RefPsuedoterminal,
  type ConPtyConsoleHost,
  type ConPtyControlChannel,
  type ConPtyPseudoterminalDependencies,
  type ConPtyReadyEvent,
  type Pseudoterminal,
  pipeShellToTerminal,
} from "../../../src/terminal/pseudoterminal.js";
import { spawnTerminal } from "../../../src/terminal/spawn.js";
import {
  EditTerminalModal,
  TerminalView,
  fittedSize,
  newFocusedKeyListener,
  settleTerminalBackendOptions,
} from "../../../src/terminal/view.js";
import { Keymap as MockKeymap } from "../../mocks/obsidian.js";
import { microtasks, pseudoterminal, tick } from "../../support/helpers.js";

const platform = vi.hoisted(() => ({ windows: false }));
// Vitest resolves Svelte's server entry even in happy-dom. Use the real
// browser entry for both the view's mount and the component's onMount.
vi.mock("svelte", () =>
  vi.importActual(
    new URL("./src/index-client.js", import.meta.resolve("svelte/package.json"))
      .href,
  ),
);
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
        return platform.windows ? "win32" : actual.Platform.CURRENT;
      },
    },
  };
});

vi.mock("obsidian", async () => {
  // The shared mock has no base View; ItemView supplies its leaf contract here.
  const actual = await vi.importActual<typeof import("obsidian")>("obsidian");
  return {
    ...actual,
    View: actual.ItemView,
    Menu: vi.fn(function () {
      return new RecordedMenu();
    }),
    // Watched: the tabs whose view is not loaded get their icon through it.
    setIcon: vi.fn<typeof actual.setIcon>(),
  };
});

/*
 * The two classes of the tab status feature are watched as they are made:
 * while the feature is off, neither may be. They work as they do in the app:
 * an object made by `new` on a mock gets the prototype of the mock, so each
 * mock is a plain function that hands back an object of the real class.
 */
vi.mock("../../../src/terminal/emulator-addons.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../src/terminal/emulator-addons.js")
    >();
  return {
    ...actual,
    ProgramStatusAddon: vi.fn(function make(
      ...args: ConstructorParameters<typeof actual.ProgramStatusAddon>
    ) {
      return new actual.ProgramStatusAddon(...args);
    }),
  };
});
vi.mock("../../../src/terminal/tab-status.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../src/terminal/tab-status.js")
    >();
  return {
    ...actual,
    TabStatusPresenter: vi.fn(function make(
      ...args: ConstructorParameters<typeof actual.TabStatusPresenter>
    ) {
      return new actual.TabStatusPresenter(...args);
    }),
  };
});

/*
 * Mock `src/imports.js` — the BUNDLE map provides lazy `require()` loaders for
 * xterm addon packages that are not built/available in the test environment.
 * Replacing the map entries with no-op factories prevents unhandled rejections
 * from `dynamicRequire`.
 */
vi.mock("../../../src/imports.js", () => {
  class DummyAddon {
    public readonly onDidChangeResults = vi.fn();
  }
  const dummy = (): Record<string, unknown> => ({
    CanvasAddon: DummyAddon,
    LigaturesAddon: DummyAddon,
    SearchAddon: DummyAddon,
    Unicode11Addon: DummyAddon,
    WebLinksAddon: DummyAddon,
    WebglAddon: DummyAddon,
  });
  const entries: Array<[string, () => Record<string, unknown>]> = [
    ["@xterm/addon-canvas", dummy],
    ["@xterm/addon-fit", dummy],
    ["@xterm/addon-ligatures", dummy],
    ["@xterm/addon-search", dummy],
    ["@xterm/addon-serialize", dummy],
    ["@xterm/addon-unicode11", dummy],
    ["@xterm/addon-web-links", dummy],
    ["@xterm/addon-webgl", dummy],
    ["@xterm/xterm", dummy],
    ["tmp-promise", dummy],
  ];
  return {
    BUNDLE: new Map(entries),
    MODULES: entries.map(([key]) => key),
  };
});

// Fixtures supply only the host API used here; this boundary cast bridges the
// intentionally partial plugin stub to the full plugin type.
function makeTerminalContext(overrides: Partial<Settings> = {}) {
  const app = new App();
  const settings = { ...Settings.DEFAULT, ...overrides };
  const context = {
    id: "terminal",
    app,
    settings: { value: settings, onMutate: vi.fn(() => vi.fn()) },
    language: {
      value: { t: vi.fn((key: string) => key) },
      onChangeLanguage: { listen: vi.fn(() => vi.fn()) },
    },
    statusBarHider: { hide: vi.fn(() => vi.fn()), update: vi.fn() },
    // What the plugin takes back as it unloads, as a program's logo.
    register: vi.fn(),
  } as unknown as TerminalPlugin;
  const { workspace } = app;
  const next = makeTerminalLeaf(context).leaf;
  return {
    context,
    settings,
    workspace,
    next,
    allocate: vi.spyOn(workspace, "getLeaf").mockReturnValue(next),
    reveal: vi.spyOn(workspace, "revealLeaf"),
    activate: vi.spyOn(workspace, "setActiveLeaf"),
  };
}

const terminalViews: TerminalView[] = [];

function makeTerminalLeaf(context: TerminalPlugin) {
  const leaf = new WorkspaceLeaf();
  const view = new TerminalView(context, leaf);
  view.app = context.app;
  // Obsidian gives every element this; the test DOM does not.
  Object.assign(view.contentEl, { onWindowMigrated: vi.fn(() => vi.fn()) });
  view.load();
  terminalViews.push(view);
  // Call matchers compare arguments structurally; the id keeps two mock leaves
  // in the same state from matching each other.
  Object.assign(leaf, { view, id: terminalViews.length });
  vi.spyOn(view, "getViewType").mockReturnValue(
    TerminalView.type.namespaced(context),
  );
  return { leaf, view, setViewState: vi.spyOn(leaf, "setViewState") };
}

function deferred() {
  // The promise executor assigns the resolver synchronously.
  let resolve!: (value: undefined) => void;
  const promise = new Promise<undefined>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

afterEach(() => {
  for (const view of terminalViews.splice(0)) view.unload();
  vi.restoreAllMocks();
});

describe("hotkeys while a terminal has focus", () => {
  type Command = ReturnType<typeof library.addCommand>;
  interface Hotkey {
    readonly modifiers: readonly string[];
    readonly key: string;
  }
  interface CompiledHotkey {
    readonly modifiers: string;
    readonly key: string;
  }

  // `Mod` stays symbolic: the table and the pressed key are compiled alike.
  const compile = (modifiers: readonly string[]): string =>
      [...modifiers].sort((left, right) => left.localeCompare(right)).join(","),
    // Stands in for `Keymap.isMatch`.
    isMatch = (hotkey: CompiledHotkey, pressed: CompiledHotkey): boolean =>
      hotkey.modifiers === pressed.modifiers && hotkey.key === pressed.key;

  /**
   * The hotkey table of Obsidian 1.14.4. Every change marks it stale, the
   * user-assigned keys are handed out as a copy, and `bake` lists them before
   * the default keys of the commands the user did not rebind.
   */
  class HotkeyTable {
    public defaultKeys: Record<string, readonly Hotkey[]> = {};
    public baked = false;
    public bakedHotkeys: readonly CompiledHotkey[] = [];
    public bakedIds: readonly string[] = [];
    readonly #customKeys = new Map<string, readonly Hotkey[]>();

    public get customKeys(): Record<string, readonly Hotkey[]> {
      return Object.fromEntries(this.#customKeys);
    }

    public addDefaultHotkeys(id: string, keys: readonly Hotkey[]): void {
      this.defaultKeys[id] = keys;
      this.baked = false;
    }

    public setHotkeys(id: string, keys: readonly Hotkey[]): void {
      this.#customKeys.set(id, keys);
      this.baked = false;
    }

    public removeHotkeys(id: string): void {
      this.#customKeys.delete(id);
      this.baked = false;
    }

    public bake(): void {
      if (this.baked) return;
      this.baked = true;
      const entries = [
        ...this.#customKeys,
        ...Object.entries(this.defaultKeys).filter(
          ([id]) => !this.#customKeys.has(id),
        ),
      ].flatMap(([id, keys]) => keys.map((key) => ({ id, key })));
      this.bakedIds = entries.map(({ id }) => id);
      this.bakedHotkeys = entries.map(({ key: { key, modifiers } }) => ({
        key,
        modifiers: compile(modifiers),
      }));
    }
  }

  // The focused scope is protected; a subclass hands it to the tests.
  class ScopeView extends TerminalView {
    public static readonly scope = ScopeView.focusedScope;
  }

  // Runs the real `TerminalView.load` and the library's real hotkey listener
  // against the Obsidian parts both of them reach for.
  function loadView(overrides: Partial<Settings> = {}) {
    const { context } = makeTerminalContext(overrides),
      hotkeys = new HotkeyTable(),
      registry = new Map<string, Command>(),
      // Obsidian runs the check with `false` and reports success unless it throws.
      executeCommand = vi.fn((command: Command): boolean => {
        command.checkCallback?.(false);
        return true;
      }),
      // The mock `Scope` cannot take the catch-all `null, null` the view registers.
      register = vi.spyOn(ScopeView.scope, "register").mockReturnValue({
        key: null,
        modifiers: null,
        scope: ScopeView.scope,
      });
    Object.assign(context.app, {
      commands: {
        executeCommand,
        findCommand: (id: string): Command | undefined => registry.get(id),
      },
      hotkeyManager: hotkeys,
      keymap: { constructor: { isMatch } },
    });
    Object.assign(context, {
      // `Plugin.addCommand` prefixes the id; the table learns the default keys.
      addCommand: (command: Command): Command => {
        command.id = `terminal:${command.id}`;
        registry.set(command.id, command);
        if (command.hotkeys?.length) {
          hotkeys.addDefaultHotkeys(command.id, command.hotkeys);
        }
        return command;
      },
      register: vi.fn(),
      registerEvent: vi.fn(),
      registerView: vi.fn(),
    });
    TerminalView.load(context);
    // Spying again hands back the same spy, so a second load in one test
    // finds its own listener in the last call.
    const listener = register.mock.lastCall?.[2];
    if (!listener) throw new Error("Missing focused-scope listener");
    return {
      context,
      executeCommand,
      listener,
      // The user's own hotkey and no default one, as on an opening command.
      addBoundCommand: (id: string, hotkey: Hotkey) => {
        const check = vi.fn((_checking: boolean): boolean => true),
          command = library.addCommand(context, () => id, {
            checkCallback: check,
            id,
          });
        hotkeys.setHotkeys(command.id, [hotkey]);
        return { check, command };
      },
      // Hands back what the listener answers Obsidian: after `false` Obsidian
      // consumes the key, after `undefined` the key goes on to the terminal.
      press: (
        modifiers: readonly string[],
        key: string,
        init: KeyboardEventInit = {},
      ): unknown =>
        listener(new KeyboardEvent("keydown", { key, ...init }), {
          key,
          modifiers: compile(modifiers),
          vkey: key,
        }),
      hotkeys,
    };
  }

  it("leaves the hotkey of a command outside the list to the terminal", () => {
    const { addBoundCommand, executeCommand, press } = loadView(),
      { check } = addBoundCommand("open-terminal.external.root", {
        key: "t",
        modifiers: ["Alt", "Ctrl"],
      });

    expect(press(["Ctrl", "Alt"], "t")).toBeUndefined();

    expect(executeCommand).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it("leaves a key that no hotkey matches to the terminal", () => {
    const { executeCommand, press } = loadView();

    expect(press(["Ctrl"], "r")).toBeUndefined();

    expect(executeCommand).not.toHaveBeenCalled();
  });

  it("runs the user-assigned hotkey of a command added with allowWhileFocused", () => {
    const { addBoundCommand, executeCommand, press } = loadView(),
      { check, command } = addBoundCommand("open-terminal.external.root", {
        key: "t",
        modifiers: ["Alt", "Ctrl"],
      });
    TerminalView.allowWhileFocused(command);

    // The key ran a command, so it must not reach the shell as well.
    expect(press(["Ctrl", "Alt"], "t")).toBe(false);

    expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command);
    expect(check).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("keeps the terminal's own hotkeys and lets no other command through", () => {
    const { addBoundCommand, executeCommand, press } = loadView();
    TerminalView.allowWhileFocused(
      addBoundCommand("open-terminal.external.root", {
        key: "t",
        modifiers: ["Alt", "Ctrl"],
      }).command,
    );
    addBoundCommand("command-palette", { key: "p", modifiers: ["Mod"] });

    expect(press(["Mod"], "p")).toBeUndefined();
    expect(executeCommand).not.toHaveBeenCalled();

    expect(press(["Mod", "Shift"], "k")).toBe(false);
    expect(executeCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "terminal:clear-terminal" }),
    );
  });

  describe("while a key is held", () => {
    // Windows sends 31 key repeats while a key is held for about 1.5 s.
    const REPEATS = 31;

    /**
     * Hands the listener of the last `loadView` one key-down, as Obsidian does.
     * Spying again hands back the spy that caught the listener.
     */
    function send(
      modifiers: readonly string[],
      key: string,
      repeat: boolean,
    ): unknown {
      const listener = vi.spyOn(ScopeView.scope, "register").mock.lastCall?.[2];
      if (!listener) throw new Error("Missing focused-scope listener");
      return listener(new KeyboardEvent("keydown", { key, repeat }), {
        key,
        modifiers: compile(modifiers),
        vkey: key,
      });
    }

    // The first key-down, then one key-down with `repeat` set per key repeat.
    function hold(modifiers: readonly string[], key: string): unknown[] {
      return [
        send(modifiers, key, false),
        ...Array.from({ length: REPEATS }, () => send(modifiers, key, true)),
      ];
    }

    const consumed = Array<unknown>(REPEATS + 1).fill(false),
      passedOn = Array<unknown>(REPEATS + 1).fill(undefined);

    it.each([
      ["Clear terminal", "clear-terminal", ["Mod", "Shift"], "k"],
      ["Close terminal", "close-terminal", ["Mod", "Shift"], "w"],
      ["Find in terminal", "find-in-terminal", ["Mod", "Shift"], "f"],
      [
        "Toggle focus on last terminal",
        "toggle-focus-on-last-terminal",
        ["Ctrl", "Shift"],
        "`",
      ],
    ] as const)(
      "runs %s once and lets none of its repeats reach the shell",
      (_name, id, modifiers, key) => {
        const { executeCommand } = loadView();

        expect(hold(modifiers, key)).toStrictEqual(consumed);

        expect(executeCommand).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: `terminal:${id}` }),
        );
      },
    );

    it("runs an opening hotkey once and lets none of its repeats reach the shell", () => {
      const { addBoundCommand, executeCommand } = loadView(),
        { check, command } = addBoundCommand("open-terminal.integrated.root", {
          key: "H",
          modifiers: ["Mod", "Shift"],
        });
      TerminalView.allowWhileFocused(command);

      expect(hold(["Mod", "Shift"], "H")).toStrictEqual(consumed);

      expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command);
      expect(check).toHaveBeenCalledExactlyOnceWith(false);
    });

    it("consumes repeats without their key-down, as in the terminal the key opened, and runs nothing", () => {
      const { addBoundCommand, executeCommand } = loadView(),
        { check, command } = addBoundCommand("open-terminal.integrated.root", {
          key: "H",
          modifiers: ["Mod", "Shift"],
        });
      TerminalView.allowWhileFocused(command);

      expect(
        Array.from({ length: REPEATS }, () =>
          send(["Mod", "Shift"], "H", true),
        ),
      ).toStrictEqual(consumed.slice(1));

      expect(executeCommand).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
    });

    it.each([
      ["a letter", [], "x"],
      ["Ctrl+H, a Backspace to the shell", ["Ctrl"], "h"],
      ["Backspace", [], "Backspace"],
    ] as const)(
      "lets every repeat of %s reach the shell when no hotkey has it",
      (_name, modifiers, key) => {
        const { executeCommand } = loadView();

        expect(hold(modifiers, key)).toStrictEqual(passedOn);

        expect(executeCommand).not.toHaveBeenCalled();
      },
    );

    it("lets every repeat of a hotkey outside the list reach the shell", () => {
      const { addBoundCommand, executeCommand } = loadView(),
        { check } = addBoundCommand("editor:toggle-bold", {
          key: "b",
          modifiers: ["Mod"],
        });

      expect(hold(["Mod"], "b")).toStrictEqual(passedOn);

      expect(executeCommand).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
    });

    it("matches each repeat by its own modifiers", () => {
      const { executeCommand } = loadView();

      expect(send(["Mod", "Shift"], "k", false)).toBe(false);
      // Shift comes up while K stays down: the repeats are Mod+K.
      expect(send(["Mod"], "k", true)).toBeUndefined();
      expect(send(["Mod"], "k", true)).toBeUndefined();

      expect(executeCommand).toHaveBeenCalledOnce();
    });

    it("runs a repeatable command again on each repeat", () => {
      const { addBoundCommand, executeCommand } = loadView(),
        { check, command } = addBoundCommand("open-terminal.external.root", {
          key: "t",
          modifiers: ["Alt", "Ctrl"],
        });
      Object.assign(command, { repeatable: true });
      TerminalView.allowWhileFocused(command);

      expect(hold(["Ctrl", "Alt"], "t")).toStrictEqual(consumed);

      expect(executeCommand).toHaveBeenCalledTimes(REPEATS + 1);
      expect(check).toHaveBeenCalledTimes(REPEATS + 1);
    });

    it("does not run a command that failed again on its repeats, nor pass them on", () => {
      const { executeCommand } = loadView();
      // Obsidian answers `false` when the command threw.
      executeCommand.mockReturnValueOnce(false);

      expect(hold(["Mod", "Shift"], "k")).toStrictEqual([
        undefined,
        ...consumed.slice(1),
      ]);

      expect(executeCommand).toHaveBeenCalledOnce();
    });
  });

  it("forgets the commands of an earlier load", () => {
    const hotkey = { key: "t", modifiers: ["Alt", "Ctrl"] },
      earlier = loadView();
    TerminalView.allowWhileFocused(
      earlier.addBoundCommand("open-terminal.external.root", hotkey).command,
    );
    const { addBoundCommand, executeCommand, press } = loadView(),
      { check } = addBoundCommand("open-terminal.external.root", hotkey);

    press(["Ctrl", "Alt"], "t");

    expect(executeCommand).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it("leaves the key of a command taken off the list to the terminal once the hotkey table is stale", () => {
    const { addBoundCommand, executeCommand, press } = loadView(),
      { check, command } = addBoundCommand("open-terminal.integrated.root", {
        key: "r",
        modifiers: ["Ctrl"],
      });
    TerminalView.allowWhileFocused(command);
    expect(press(["Ctrl"], "r")).toBe(false);

    TerminalView.allowWhileFocused(command, false);
    // Any change of a hotkey marks the table stale.
    addBoundCommand("command-palette", { key: "p", modifiers: ["Mod"] });

    expect(press(["Ctrl"], "r")).toBeUndefined();
    expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command);
    expect(check).toHaveBeenCalledOnce();
  });

  it("leaves the key of a command taken off the list to the terminal once the hotkeys reload", () => {
    const { addBoundCommand, context, executeCommand, press } = loadView(),
      { command } = addBoundCommand("open-terminal.integrated.root", {
        key: "r",
        modifiers: ["Ctrl"],
      });
    TerminalView.allowWhileFocused(command);
    expect(press(["Ctrl"], "r")).toBe(false);

    // The table baked at the first key still holds the command.
    TerminalView.allowWhileFocused(command, false);
    expect(press(["Ctrl"], "r")).toBe(false);

    TerminalView.reloadFocusedHotkeys(context);
    expect(press(["Ctrl"], "r")).toBeUndefined();
    expect(executeCommand).toHaveBeenCalledTimes(2);

    // Allowed again, the key runs the command again.
    TerminalView.allowWhileFocused(command);
    TerminalView.reloadFocusedHotkeys(context);
    expect(press(["Ctrl"], "r")).toBe(false);
    expect(executeCommand).toHaveBeenCalledTimes(3);
    expect(executeCommand).toHaveBeenLastCalledWith(command);
  });

  it("leaves the repeats of a held key to the terminal once its command left the list", () => {
    const { addBoundCommand, context, executeCommand, listener, press } =
        loadView(),
      { command } = addBoundCommand("open-terminal.integrated.root", {
        key: "r",
        modifiers: ["Ctrl"],
      }),
      repeat = (): unknown =>
        listener(new KeyboardEvent("keydown", { key: "r", repeat: true }), {
          key: "r",
          modifiers: compile(["Ctrl"]),
          vkey: "r",
        });
    TerminalView.allowWhileFocused(command);
    press(["Ctrl"], "r");

    TerminalView.allowWhileFocused(command, false);
    TerminalView.reloadFocusedHotkeys(context);

    expect(press(["Ctrl"], "r")).toBeUndefined();
    expect(repeat()).toBeUndefined();
    expect(repeat()).toBeUndefined();
    expect(executeCommand).toHaveBeenCalledOnce();
  });

  it("gives the keys back to a terminal hotkey once a command on them left the list", () => {
    const { addBoundCommand, context, executeCommand, press } = loadView(),
      { command } = addBoundCommand("open-terminal.integrated.root", {
        key: "k",
        modifiers: ["Mod", "Shift"],
      });
    TerminalView.allowWhileFocused(command);
    // The user's key comes before the default key of Clear terminal.
    expect(press(["Mod", "Shift"], "k")).toBe(false);
    expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command);

    TerminalView.allowWhileFocused(command, false);
    TerminalView.reloadFocusedHotkeys(context);

    expect(press(["Mod", "Shift"], "k")).toBe(false);
    expect(executeCommand).toHaveBeenCalledTimes(2);
    expect(executeCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "terminal:clear-terminal" }),
    );
  });

  it("ignores taking a command off the list that is not on it", () => {
    const { addBoundCommand, context, executeCommand, press } = loadView(),
      { command } = addBoundCommand("open-terminal.external.root", {
        key: "t",
        modifiers: ["Alt", "Ctrl"],
      });
    TerminalView.allowWhileFocused(command);

    TerminalView.allowWhileFocused(
      { id: "terminal:open-terminal.select.root" },
      false,
    );
    TerminalView.reloadFocusedHotkeys(context);

    expect(press(["Ctrl", "Alt"], "t")).toBe(false);
    expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command);
  });

  it("marks Obsidian's hotkey table stale to reload the hotkeys", () => {
    const { context } = makeTerminalContext(),
      hotkeyManager = { baked: true };
    Object.assign(context.app, { hotkeyManager });

    TerminalView.reloadFocusedHotkeys(context);

    expect(hotkeyManager.baked).toBe(false);
  });

  it("reloads nothing and warns without a hotkey table", () => {
    const { context } = makeTerminalContext(),
      warn = vi.spyOn(self.console, "warn").mockImplementation(() => {});
    vi.spyOn(self.console, "debug").mockImplementation(() => {});

    expect(() => {
      TerminalView.reloadFocusedHotkeys(context);
    }).not.toThrow();

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "errors.private-API-changed",
      expect.any(TypeError),
    );
  });

  it("warns and changes nothing when the hotkey table refuses the reload", () => {
    const { context } = makeTerminalContext(),
      hotkeyManager = Object.freeze({ baked: true }),
      warn = vi.spyOn(self.console, "warn").mockImplementation(() => {});
    vi.spyOn(self.console, "debug").mockImplementation(() => {});
    Object.assign(context.app, { hotkeyManager });

    // A settings change runs the reload; it must not fail that change.
    expect(() => {
      TerminalView.reloadFocusedHotkeys(context);
    }).not.toThrow();

    expect(hotkeyManager.baked).toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "errors.private-API-changed",
      expect.any(TypeError),
    );
  });

  it("leaves the default hotkey of a command off the list to the terminal", () => {
    const { context, executeCommand, press } = loadView(),
      // Registered with a default key, as the integrated current-directory
      // command is with Mod+Shift+H.
      command = library.addCommand(context, () => "open", {
        checkCallback: vi.fn((_checking: boolean): boolean => true),
        hotkeys: [{ key: "H", modifiers: ["Mod", "Shift"] }],
        id: "open-terminal.integrated.root",
      });
    TerminalView.allowWhileFocused(command);
    expect(press(["Mod", "Shift"], "H")).toBe(false);

    TerminalView.allowWhileFocused(command, false);
    TerminalView.reloadFocusedHotkeys(context);
    expect(press(["Mod", "Shift"], "H")).toBeUndefined();

    TerminalView.allowWhileFocused(command);
    TerminalView.reloadFocusedHotkeys(context);
    expect(press(["Mod", "Shift"], "H")).toBe(false);
    expect(executeCommand).toHaveBeenCalledTimes(2);
    expect(executeCommand).toHaveBeenLastCalledWith(command);
  });

  it("leaves the key to the terminal when the command leaves the list before the first key", () => {
    const { addBoundCommand, executeCommand, press } = loadView(),
      { check, command } = addBoundCommand("open-terminal.integrated.root", {
        key: "r",
        modifiers: ["Ctrl"],
      });
    TerminalView.allowWhileFocused(command);
    TerminalView.allowWhileFocused(command, false);

    expect(press(["Ctrl"], "r")).toBeUndefined();
    expect(executeCommand).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it.each([
    ["one that reads every hotkey", undefined],
    ["one with a list of its own", new Set(["other-plugin:command"])],
  ])(
    "applies a change of the list beside another hotkey listener, %s",
    (_name, ids) => {
      const { addBoundCommand, context, executeCommand, press } = loadView(),
        { command } = addBoundCommand("open-terminal.integrated.root", {
          key: "r",
          modifiers: ["Ctrl"],
        }),
        // Another listener of the library patches the same table later.
        other = library.newHotkeyListener(context, ids),
        pressOther = (): unknown =>
          other(new KeyboardEvent("keydown", { key: "r" }), {
            key: "r",
            modifiers: compile(["Ctrl"]),
            vkey: "r",
          });
      TerminalView.allowWhileFocused(command);
      expect(press(["Ctrl"], "r")).toBe(false);

      TerminalView.allowWhileFocused(command, false);
      TerminalView.reloadFocusedHotkeys(context);
      expect(press(["Ctrl"], "r")).toBeUndefined();
      // The other listener keeps its own table.
      expect(pressOther()).toBe(ids ? undefined : false);

      TerminalView.allowWhileFocused(command);
      TerminalView.reloadFocusedHotkeys(context);
      expect(press(["Ctrl"], "r")).toBe(false);
      expect(executeCommand).toHaveBeenCalledTimes(ids ? 2 : 3);
    },
  );

  it("honours a command allowed after a bake only once the hotkey table is stale again", () => {
    const { addBoundCommand, executeCommand, press } = loadView(),
      { command } = addBoundCommand("open-terminal.external.root", {
        key: "t",
        modifiers: ["Alt", "Ctrl"],
      });

    // The first key bakes the table, without the command.
    press(["Ctrl", "Alt"], "t");
    expect(executeCommand).not.toHaveBeenCalled();

    TerminalView.allowWhileFocused(command);
    press(["Ctrl", "Alt"], "t");
    expect(executeCommand).not.toHaveBeenCalled();

    // Any change of a hotkey marks the table stale.
    addBoundCommand("command-palette", { key: "p", modifiers: ["Mod"] });
    press(["Ctrl", "Alt"], "t");
    expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command);
  });

  describe("a key mapped to Send to Obsidian", () => {
    // For every platform, so that the tests do not depend on the one they
    // run on. `Mod` is Ctrl outside macOS.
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
      ctrl = { ctrlKey: true } as const,
      palette = { key: "p", modifiers: ["Mod"] } as const;

    it("runs the Obsidian hotkey of the key and keeps the key from the terminal", () => {
      const { addBoundCommand, executeCommand, press } = loadView({
          keymappings: [ctrlP],
        }),
        { check, command } = addBoundCommand("command-palette:open", palette);

      expect(press(["Mod"], "p", ctrl)).toBe(false);

      expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command);
      expect(check).toHaveBeenCalledExactlyOnceWith(false);
    });

    it("leaves the key to the terminal when no mapping sends it", () => {
      const { addBoundCommand, executeCommand, press } = loadView({
        keymappings: [],
      });
      addBoundCommand("command-palette:open", palette);

      expect(press(["Mod"], "p", ctrl)).toBeUndefined();
      expect(executeCommand).not.toHaveBeenCalled();
    });

    it("keeps a key that no Obsidian hotkey takes from the terminal", () => {
      const { executeCommand, press } = loadView({
        keymappings: [{ ...ctrlP, key: "F9" }],
      });

      expect(press(["Mod"], "F9", ctrl)).toBe(false);
      expect(executeCommand).not.toHaveBeenCalled();
    });

    it("keeps the key from the terminal when Obsidian runs nothing for it", () => {
      const { addBoundCommand, executeCommand, press } = loadView({
          keymappings: [ctrlP],
        }),
        { command } = addBoundCommand("command-palette:open", palette);
      executeCommand.mockReturnValue(false);

      expect(press(["Mod"], "p", ctrl)).toBe(false);
      expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command);
    });

    it("keeps the repeats of a held key from the terminal without running the command again", () => {
      const { addBoundCommand, executeCommand, press } = loadView({
        keymappings: [ctrlP],
      });
      addBoundCommand("command-palette:open", palette);

      expect(press(["Mod"], "p", ctrl)).toBe(false);
      expect(press(["Mod"], "p", { ...ctrl, repeat: true })).toBe(false);
      expect(press(["Mod"], "p", { ...ctrl, repeat: true })).toBe(false);
      expect(executeCommand).toHaveBeenCalledOnce();
    });

    it("leaves the key to an earlier mapping of it", () => {
      const { addBoundCommand, executeCommand, press } = loadView({
        keymappings: [{ ...ctrlP, action: "sendText", actionArg: "x" }, ctrlP],
      });
      addBoundCommand("command-palette:open", palette);

      expect(press(["Mod"], "p", ctrl)).toBeUndefined();
      expect(executeCommand).not.toHaveBeenCalled();
    });

    it("skips a mapping for another platform, as the terminal does", () => {
      const other = library.Platform.CURRENT === "win32" ? "darwin" : "win32",
        { addBoundCommand, executeCommand, press } = loadView({
          keymappings: [{ ...ctrlP, platform: other }],
        });
      addBoundCommand("command-palette:open", palette);

      expect(press(["Mod"], "p", ctrl)).toBeUndefined();
      expect(executeCommand).not.toHaveBeenCalled();
    });

    it("leaves a key typed with Caps Lock to the terminal's own hotkeys", () => {
      const { addBoundCommand, executeCommand, press } = loadView({
        keymappings: [ctrlP],
      });
      addBoundCommand("command-palette:open", palette);

      // Obsidian matches its hotkey by the key's code; the mapping takes the
      // character, which Caps Lock makes "P". As in 3.29.0, the palette's
      // hotkey does not run.
      expect(press(["Mod"], "p", { ...ctrl, key: "P" })).toBeUndefined();
      expect(executeCommand).not.toHaveBeenCalled();
    });

    it("follows the keymappings as they are when the key is pressed", () => {
      const { addBoundCommand, context, executeCommand, press } = loadView({
        keymappings: [],
      });
      addBoundCommand("command-palette:open", palette);
      expect(press(["Mod"], "p", ctrl)).toBeUndefined();

      // A change of the settings replaces their value, as `mutate` does.
      Object.assign(context.settings, {
        value: { ...context.settings.value, keymappings: [ctrlP] },
      });

      expect(press(["Mod"], "p", ctrl)).toBe(false);
      expect(executeCommand).toHaveBeenCalledOnce();
    });

    it("keeps the terminal's own hotkeys and its list of other commands", () => {
      const { addBoundCommand, executeCommand, hotkeys, press } = loadView({
          keymappings: [ctrlP],
        }),
        { command } = addBoundCommand("command-palette:open", palette),
        other = addBoundCommand("open-terminal.external.root", {
          key: "t",
          modifiers: ["Alt", "Ctrl"],
        });

      expect(press(["Mod"], "p", ctrl)).toBe(false);
      expect(press(["Ctrl", "Alt"], "t")).toBeUndefined();
      expect(press(["Mod", "Shift"], "k")).toBe(false);
      // Obsidian's own table still holds every hotkey, also once a change
      // made it stale and both listeners baked it again.
      expect(hotkeys.bakedIds).toContain(other.command.id);
      addBoundCommand("command-palette:toggle", {
        key: "y",
        modifiers: ["Mod"],
      });
      expect(press(["Mod"], "p", ctrl)).toBe(false);
      expect(press(["Ctrl", "Alt"], "t")).toBeUndefined();
      expect(hotkeys.bakedIds).toEqual(
        expect.arrayContaining([command.id, other.command.id]),
      );

      expect(executeCommand.mock.calls).toEqual([
        [command],
        [expect.objectContaining({ id: "terminal:clear-terminal" })],
        [command],
      ]);
      expect(other.check).not.toHaveBeenCalled();
    });

    it("runs a hotkey that Obsidian has for the key by default", () => {
      const { context, executeCommand, press } = loadView({
          keymappings: [ctrlP],
        }),
        // A core command: its key is a default one, which the user kept.
        command = library.addCommand(context, () => "palette", {
          callback: vi.fn(),
          hotkeys: [{ key: "p", modifiers: ["Mod"] }],
          id: "command-palette:open",
        });

      expect(press(["Mod"], "p", ctrl)).toBe(false);
      expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command);
    });

    it("runs a terminal command whose key it takes once", () => {
      const { executeCommand, press } = loadView({
        keymappings: [{ ...ctrlP, key: "K", shift: true }],
      });

      expect(
        press(["Mod", "Shift"], "k", {
          ctrlKey: true,
          key: "K",
          shiftKey: true,
        }),
      ).toBe(false);
      expect(executeCommand).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: "terminal:clear-terminal" }),
      );
    });

    it("keeps the key from the terminal when its command throws", () => {
      const { addBoundCommand, executeCommand, press } = loadView({
          keymappings: [ctrlP],
        }),
        warn = vi.spyOn(self.console, "warn").mockImplementation(() => {});
      vi.spyOn(self.console, "debug").mockImplementation(() => {});
      addBoundCommand("command-palette:open", palette);
      executeCommand.mockImplementation(() => {
        throw new Error("the command failed");
      });

      expect(press(["Mod"], "p", ctrl)).toBe(false);
      expect(executeCommand).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalled();
    });

    it("takes both of its changes off Obsidian's hotkey table at unload", () => {
      const { addBoundCommand, context, hotkeys, press } = loadView({
        keymappings: [ctrlP],
      });
      addBoundCommand("command-palette:open", palette);
      expect(press(["Mod"], "p", ctrl)).toBe(false);

      // The bed's `register` is a mock already, which spying hands back.
      for (const [dispose] of vi.spyOn(context, "register").mock.calls) {
        dispose();
      }
      // A stale table bakes once, as Obsidian's own, without hiding the
      // user's keys of the commands outside the focused list.
      const { command } = addBoundCommand("command-palette:toggle", {
          key: "y",
          modifiers: ["Mod"],
        }),
        removed = vi.spyOn(hotkeys, "removeHotkeys"),
        baked = vi.spyOn(HotkeyTable.prototype, "bake");
      hotkeys.bake();

      expect(removed).not.toHaveBeenCalled();
      expect(baked).toHaveBeenCalledOnce();
      expect(Object.hasOwn(hotkeys, "bake")).toBe(false);
      expect(hotkeys.bakedIds).toContain(command.id);
    });
  });

  describe("the built-in palette keys", () => {
    afterEach(() => {
      platform.windows = false;
    });

    it("open the palette from a focused terminal on Windows", () => {
      platform.windows = true;
      const { addBoundCommand, executeCommand, press } = loadView(),
        { command } = addBoundCommand("command-palette:open", {
          key: "p",
          modifiers: ["Mod"],
        });

      expect(press(["Mod"], "p", { ctrlKey: true })).toBe(false);
      expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command);
    });

    // The listener as `TerminalView.load` makes it, for any platform: the
    // test runs on one only.
    function listenerOn(platform0: string) {
      const { addBoundCommand, context, executeCommand } = loadView(),
        { command: palette } = addBoundCommand("command-palette:open", {
          key: "p",
          modifiers: ["Mod"],
        }),
        listener = newFocusedKeyListener(context, new Set(), platform0);
      return {
        executeCommand,
        palette,
        press: (init: KeyboardEventInit): unknown =>
          listener(new KeyboardEvent("keydown", { key: "p", ...init }), {
            key: "p",
            modifiers: compile(["Mod"]),
            vkey: "p",
          }),
      };
    }

    it.each([
      ["win32", { ctrlKey: true }, { metaKey: true }],
      ["darwin", { metaKey: true }, { ctrlKey: true }],
    ] as const)(
      "send the palette key on %s to Obsidian and no other",
      (platform0, palette, other) => {
        const listener = listenerOn(platform0);

        expect(listener.press(other)).toBeUndefined();
        expect(listener.executeCommand).not.toHaveBeenCalled();
        expect(listener.press(palette)).toBe(false);
        expect(listener.executeCommand).toHaveBeenCalledExactlyOnceWith(
          listener.palette,
        );
      },
    );

    it("send no key to Obsidian on Linux", () => {
      const listener = listenerOn("linux");

      expect(listener.press({ ctrlKey: true })).toBeUndefined();
      expect(listener.press({ metaKey: true })).toBeUndefined();
      expect(listener.executeCommand).not.toHaveBeenCalled();
    });

    it.each(["android", "ios", "unknown"])(
      "send no key to Obsidian on %s",
      (platform0) => {
        const listener = listenerOn(platform0);

        expect(listener.press({ ctrlKey: true })).toBeUndefined();
        expect(listener.press({ metaKey: true })).toBeUndefined();
        expect(listener.executeCommand).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["win32", { ctrlKey: true }],
      ["darwin", { metaKey: true }],
    ] as const)(
      "take the palette key on %s with exactly its modifier",
      (platform0, palette) => {
        const listener = listenerOn(platform0);

        for (const init of [
          { ...palette, key: "P", shiftKey: true },
          { ...palette, shiftKey: true },
          { ...palette, altKey: true },
          { ...palette, ctrlKey: true, metaKey: true },
          // Caps Lock
          { ...palette, key: "P" },
        ]) {
          expect(listener.press(init)).toBeUndefined();
        }
        expect(listener.executeCommand).not.toHaveBeenCalled();

        // Held: the palette opens once, and no repeat reaches the shell.
        expect(listener.press(palette)).toBe(false);
        expect(listener.press({ ...palette, repeat: true })).toBe(false);
        expect(listener.executeCommand).toHaveBeenCalledExactlyOnceWith(
          listener.palette,
        );
      },
    );
  });
});

describe("src/terminal/view.ts", () => {
  describe("exit notices", () => {
    const exitCodes: readonly Awaited<Pseudoterminal["onExit"]>[] = [
      1,
      "SIGTERM",
      0,
    ];
    class TestView extends TerminalView {
      public override startEmulator(focus: boolean): void {
        super.startEmulator(focus);
      }

      public stopEmulator(): void {
        this.emulator = null;
      }

      public createConPty(
        dependencies: ConPtyPseudoterminalDependencies,
      ): ConPtyPseudoterminal {
        return new ConPtyPseudoterminal(
          this.context,
          { executable: "cmd.exe", pythonExecutable: "python" },
          dependencies,
        );
      }
    }

    afterEach(() => {
      platform.windows = false;
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    async function startView(
      ...ptys: readonly Promise<Pseudoterminal>[]
    ): Promise<TestView> {
      platform.windows = true;
      const pending = ptys.values();
      vi.spyOn(library, "awaitCSS").mockImplementation(async (element) => {
        Object.assign(element, { onWindowMigrated: vi.fn() });
      });
      vi.spyOn(library, "notice2").mockImplementation(vi.fn());
      vi.spyOn(library, "onResize").mockImplementation(vi.fn());
      vi.spyOn(TerminalView, "EMULATOR").mockImplementation(
        function (_element, _factory, _state, _options, addons) {
          const pty = pending.next().value;
          if (!pty) throw new Error("Missing test pseudoterminal");
          // Only the view-facing emulator surface is needed; rendering belongs
          // to emulator.spec.ts. Keep the actual addon callbacks from the view.
          return {
            addons,
            close: vi.fn(async () => {
              const opened = await pty.catch(() => null);
              await opened?.kill();
            }),
            pseudoterminal: pty,
            resize: vi.fn().mockResolvedValue(undefined),
            terminal: {
              unicode: {},
              onWriteParsed: vi.fn(),
              onResize: vi.fn(),
              onTitleChange: vi.fn(),
            },
          } as unknown as TerminalView.EMULATOR;
        },
      );
      const context = {
          // A ConPTY terminal registers its quit hook here.
          app: { workspace: { offref: vi.fn(), on: vi.fn(() => ({})) } },
          language: { value: { t: vi.fn((key: string) => key) } },
          settings: { value: Settings.DEFAULT, onMutate: vi.fn() },
        } as unknown as ConstructorParameters<typeof TerminalView>[0],
        view = new TestView(context, new WorkspaceLeaf());
      view.startEmulator(false);
      await tick();
      // The spawn notice proves that setup completed before exercising exits.
      expect(library.notice2).toHaveBeenCalledOnce();
      vi.mocked(library.notice2).mockClear();
      return view;
    }

    it("forwards the emulator factory's abort signal into openProfile", async () => {
      const exit = Promise.withResolvers<number>(),
        view = await startView(
          Promise.resolve({ ...pseudoterminal(), onExit: exit.promise }),
        ),
        call = vi.mocked(TerminalView.EMULATOR).mock.calls[0];
      if (!call?.[4]) throw new Error("Missing emulator factory or addons");
      const [, factory, , , addons] = call,
        controller = new AbortController(),
        terminal = new Terminal(),
        aborted = new ConPtyControlError("aborted"),
        open = vi
          .spyOn(profileProperties, "openProfile")
          .mockRejectedValue(aborted);
      try {
        controller.abort();
        await expect(
          factory(
            terminal,
            {
              ...addons,
              fit: new FitAddon(),
              serialize: new SerializeAddon(),
            },
            controller.signal,
          ),
        ).rejects.toBe(aborted);
        expect(open).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ signal: controller.signal }),
        );
      } finally {
        terminal.dispose();
        view.stopEmulator();
        exit.resolve(0);
      }
    });

    it("shows and resizes the terminal when any observed content box has area", async () => {
      const exit = Promise.withResolvers<number>(),
        view = await startView(
          Promise.resolve({ ...pseudoterminal(), onExit: exit.promise }),
        );
      try {
        const emulator = view["emulator"],
          registration = vi.mocked(library.onResize).mock.calls[0];
        if (!emulator || !registration)
          throw new Error("Missing emulator or resize observer");
        const [target, observeResize] = registration,
          setVisible = vi.spyOn(emulator.addons.renderer, "setVisible"),
          resize = vi.spyOn(emulator, "resize").mockClear(),
          hidden = { blockSize: 0, inlineSize: 0 },
          shown = { blockSize: 80, inlineSize: 100 },
          report = (contentBoxSize: readonly ResizeObserverSize[]): void => {
            observeResize({
              borderBoxSize: [],
              contentBoxSize,
              contentRect: target.getBoundingClientRect(),
              devicePixelContentBoxSize: [],
              target,
            });
          };

        report([hidden]);
        expect(setVisible).toHaveBeenCalledExactlyOnceWith(false);
        expect(resize).not.toHaveBeenCalled();

        report([{ blockSize: 0, inlineSize: 100 }]);
        report([{ blockSize: 80, inlineSize: 0 }]);
        expect(setVisible.mock.calls).toEqual([[false], [false], [false]]);
        expect(resize).not.toHaveBeenCalled();
        setVisible.mockClear();

        report([shown]);
        expect(setVisible).toHaveBeenCalledExactlyOnceWith(true);
        expect(resize).toHaveBeenCalledExactlyOnceWith(false);
        expect(setVisible).toHaveBeenCalledBefore(resize);

        report([hidden, shown]);
        expect(setVisible.mock.calls).toEqual([[true], [true]]);
        expect(resize.mock.calls).toEqual([[false], [false]]);
      } finally {
        view.stopEmulator();
        exit.resolve(0);
      }
    });

    it("opens vault file links outside the terminal's own leaf", async () => {
      const exit = Promise.withResolvers<number>(),
        view = await startView(
          Promise.resolve({ ...pseudoterminal(), onExit: exit.promise }),
        ),
        addons = vi.mocked(TerminalView.EMULATOR).mock.calls[0]?.[4];
      try {
        if (!addons) throw new Error("Missing emulator factory or addons");
        view.app = new App();
        // Clicking a link in the terminal makes it the active leaf.
        view.app.workspace.setActiveLeaf(view.leaf);
        expect(addons.vaultFileLinks["fileLeaf"]()).not.toBe(view.leaf);
        // The addon asks the view's picker, which answers a remembered note.
        const note = new WorkspaceLeaf();
        vi.spyOn(view.app.workspace, "getLeavesOfType").mockReturnValue([note]);
        TerminalView["lastActiveNoteLeaf"] = new WeakRef(note);
        expect(addons.vaultFileLinks["fileLeaf"]()).toBe(note);
      } finally {
        TerminalView["lastActiveNoteLeaf"] = null;
        view.stopEmulator();
        exit.resolve(0);
      }
    });

    const startupExits = [
      [9009, "errors.win32-exit-9009"],
      [251, "errors.win32-exit-251"],
      [0xc0000142, "errors.win32-exit-c0000142"],
      [-1073741502, "errors.win32-exit-c0000142"],
    ] satisfies readonly (readonly [number, string])[];

    function expectExitNotice(key: string): void {
      expect(library.notice2).toHaveBeenCalledOnce();
      expect(vi.mocked(library.notice2).mock.calls[0]?.[0]()).toBe(key);
    }

    async function startConPtyView() {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(environment, "applyEnv").mockResolvedValue({});
      const opened = Promise.withResolvers<Pseudoterminal>(),
        view = await startView(opened.promise),
        ready = Promise.withResolvers<ConPtyReadyEvent>(),
        stdin = new PassThrough(),
        stdout = new PassThrough(),
        stderr = new PassThrough(),
        host = Object.assign(new ChildProcess(), {
          pid: 100,
          stdin,
          stdout,
          stderr,
          stdio: [stdin, stdout, stderr, null, null] satisfies Awaited<
            ReturnType<ConPtyPseudoterminalDependencies["spawn"]>
          >["stdio"],
        }),
        control: ConPtyControlChannel = {
          armReadyDeadline: vi.fn(),
          dispose: vi.fn(async () => {
            ready.reject(new ConPtyControlError("aborted"));
          }),
          hello: Promise.resolve({
            childPid: 200,
            event: "hello",
            hostPid: 100,
            token: "token",
          }),
          kill: vi.fn().mockResolvedValue(undefined),
          path: "test-control-pipe",
          ready: ready.promise,
          reportedExitCode: vi.fn(() => null),
          resize: vi.fn().mockResolvedValue(undefined),
          token: "token",
        };
      vi.spyOn(host, "kill").mockImplementation(() => {
        Object.assign(host, { signalCode: "SIGTERM" });
        host.emit("exit", null, "SIGTERM");
        return true;
      });
      const pty = view.createConPty({
        createControl: vi.fn().mockResolvedValue(control),
        materializeSource: vi.fn().mockResolvedValue("test-host.py"),
        source: Promise.resolve("test host"),
        spawn: vi.fn().mockResolvedValue(host),
      });
      // ShellPseudoterminal normally supplies the selected backend tag.
      opened.resolve(
        Object.assign(pty, {
          win32Backend: "conpty",
        } satisfies Pick<Pseudoterminal, "win32Backend">),
      );
      await tick();
      return { host, pty, ready, view };
    }

    it.each([
      ["timeout", "errors.conpty-readiness-timeout"],
      ["unauthenticated", "errors.conpty-control-unauthenticated"],
      ["protocol", "errors.conpty-control-unauthenticated"],
      ["disconnected", "errors.conpty-control-unauthenticated"],
    ] satisfies readonly (readonly [ConPtyControlError["reason"], string])[])(
      "announces a ConPTY %s startup failure exactly once",
      async (reason, key) => {
        const { pty, ready } = await startConPtyView();
        ready.reject(new ConPtyControlError(reason));
        await vi.advanceTimersByTimeAsync(
          TERMINAL_CONPTY_HOST_EXIT_WAIT * library.SI_PREFIX_SCALE,
        );
        await expect(pty.shell).rejects.toMatchObject({ reason });
        await expect(pty.onExit).resolves.toBe("SIGTERM");
        await tick();
        expectExitNotice(key);
      },
    );

    it.each([251, 9009])(
      "announces only the ConPTY startup hint after disconnect and exit %s",
      async (code) => {
        const { host, pty, ready } = await startConPtyView();
        ready.reject(new ConPtyControlError("disconnected"));
        await tick();
        // Emit the native result directly: macOS would truncate exit 9009.
        Object.assign(host, { exitCode: code });
        host.emit("exit", code, null);
        await expect(pty.shell).rejects.toMatchObject({
          reason: "disconnected",
        });
        await expect(pty.onExit).resolves.toBe(code);
        await tick();
        expectExitNotice(`errors.win32-exit-${code.toString()}`);
      },
    );

    it("keeps an intentional ConPTY startup close silent", async () => {
      const { pty, view } = await startConPtyView();
      view.stopEmulator();
      await expect(pty.onExit).resolves.toBe("SIGTERM");
      await expect(pty.shell).rejects.toBeInstanceOf(Error);
      await tick();
      expect(library.notice2).not.toHaveBeenCalled();
    });

    it.each(startupExits)(
      "reports generic exit %s after ConPTY readiness",
      async (code) => {
        const host = spawn(process.execPath, ["-e", ""], { stdio: "pipe" });
        await once(host, "close");
        const exit = Promise.withResolvers<number>();
        await startView(
          Promise.resolve({
            ...pseudoterminal({ win32Backend: "conpty" }),
            shell: Promise.resolve(host),
            onExit: exit.promise,
          }),
        );
        exit.resolve(code);
        await tick();
        expectExitNotice("notices.terminal-exited");
      },
    );

    it.each(startupExits)(
      "keeps the startup hint for ConPTY exit %s before readiness",
      async (code, key) => {
        const exit = Promise.withResolvers<number>(),
          shell =
            Promise.withResolvers<
              Awaited<NonNullable<Pseudoterminal["shell"]>>
            >();
        await startView(
          Promise.resolve({
            ...pseudoterminal({ win32Backend: "conpty" }),
            shell: shell.promise,
            onExit: exit.promise,
          }),
        );
        shell.promise.catch(() => undefined);
        // Exit can arrive before readiness rejection finishes its cleanup.
        exit.resolve(code);
        await tick();
        shell.reject(new Error("host exited before ready"));
        await tick();
        expectExitNotice(key);
      },
    );

    it.each([
      { name: "ConHost", win32Backend: "legacy" },
      { name: "unknown backend", win32Backend: undefined },
      { name: "ConPTY without startup state", win32Backend: "conpty" },
    ] satisfies readonly {
      readonly name: string;
      readonly win32Backend: Pseudoterminal["win32Backend"];
    }[])("reports generic notices for $name", async ({ win32Backend }) => {
      for (const [code] of startupExits) {
        const exit = Promise.withResolvers<number>();
        await startView(
          Promise.resolve({
            ...pseudoterminal({ win32Backend }),
            onExit: exit.promise,
          }),
        );
        exit.resolve(code);
        await tick();
        expectExitNotice("notices.terminal-exited");
        vi.mocked(library.notice2).mockClear();
      }
    });

    it.each(["close", "restart"])(
      "suppresses a startup failure settled after %s",
      async (action) => {
        const exit = Promise.withResolvers<number>(),
          shell =
            Promise.withResolvers<
              Awaited<NonNullable<Pseudoterminal["shell"]>>
            >(),
          view = await startView(
            Promise.resolve({
              ...pseudoterminal({ win32Backend: "conpty" }),
              shell: shell.promise,
              onExit: exit.promise,
            }),
            new Promise<Pseudoterminal>(() => undefined),
          );
        exit.resolve(9009);
        await tick();
        if (action === "close") view.stopEmulator();
        else {
          view.startEmulator(false);
          await tick();
          vi.mocked(library.notice2).mockClear();
        }
        shell.reject(new Error("host exited before ready"));
        await tick();
        expect(library.notice2).not.toHaveBeenCalled();
      },
    );

    it.each(exitCodes)(
      "does not report exit %s after an intentional close",
      async (code) => {
        const exit = Promise.withResolvers<Awaited<Pseudoterminal["onExit"]>>(),
          pty = {
            ...pseudoterminal(),
            kill: vi.fn(() => {
              exit.resolve(code);
            }),
            onExit: exit.promise,
          },
          view = await startView(Promise.resolve(pty));
        view.stopEmulator();
        await tick();
        expect(pty.kill).toHaveBeenCalledOnce();
        expect(library.notice2).not.toHaveBeenCalled();
      },
    );

    it("does not report a terminal closed before its spawn finishes", async () => {
      const spawned = Promise.withResolvers<Pseudoterminal>(),
        exit = Promise.withResolvers<number>(),
        view = await startView(spawned.promise);
      view.stopEmulator();
      spawned.resolve({
        ...pseudoterminal(),
        onExit: exit.promise,
        kill: vi.fn(() => {
          exit.resolve(1);
        }),
      });
      await tick();
      expect(library.notice2).not.toHaveBeenCalled();
    });

    it("does not report the old terminal's exit after restarting", async () => {
      const oldExit = Promise.withResolvers<number>(),
        newExit = Promise.withResolvers<number>(),
        oldPty = {
          ...pseudoterminal(),
          onExit: oldExit.promise,
          kill: vi.fn(() => {
            oldExit.resolve(1);
          }),
        },
        view = await startView(
          Promise.resolve(oldPty),
          Promise.resolve({ ...pseudoterminal(), onExit: newExit.promise }),
        );
      view.startEmulator(false);
      await tick();
      expect(oldPty.kill).toHaveBeenCalledOnce();
      // Restart announces the new spawn but must not announce the old exit.
      expect(library.notice2).toHaveBeenCalledOnce();
      vi.mocked(library.notice2).mockClear();
      newExit.resolve(1);
      await tick();
      expect(library.notice2).toHaveBeenCalledOnce();
    });

    it("keeps reporting actual spawn errors", async () => {
      const spawned = Promise.withResolvers<Pseudoterminal>(),
        error = new Error("spawn failed");
      vi.spyOn(library, "printError").mockImplementation(vi.fn());
      await startView(spawned.promise);
      spawned.reject(error);
      await tick();
      expect(library.printError).toHaveBeenCalledWith(
        error,
        expect.any(Function),
        expect.anything(),
      );
    });

    it.each([
      { state: "closed", reason: "aborted", report: false },
      { state: "replaced", reason: "aborted", report: false },
      { state: "active", reason: "aborted", report: true },
      { state: "closed", reason: "disconnected", report: true },
    ] satisfies readonly {
      readonly state: "closed" | "replaced" | "active";
      readonly reason: ConPtyControlError["reason"];
      readonly report: boolean;
    }[])(
      "handles a $reason startup error from a $state emulator",
      async ({ state, reason, report }) => {
        const spawned = Promise.withResolvers<Pseudoterminal>(),
          error = new ConPtyControlError(reason),
          printError = vi
            .spyOn(library, "printError")
            .mockImplementation(vi.fn()),
          view = await startView(
            spawned.promise,
            Promise.resolve(pseudoterminal()),
          );
        if (state === "closed") view.stopEmulator();
        else if (state === "replaced") {
          view.startEmulator(false);
          await tick();
        }
        spawned.reject(error);
        await tick();
        if (report) {
          expect(printError).toHaveBeenCalledWith(
            error,
            expect.any(Function),
            expect.anything(),
          );
        } else expect(printError).not.toHaveBeenCalled();
      },
    );

    it.each(exitCodes)("reports spontaneous exit %s", async (code) => {
      const exit = Promise.withResolvers<Awaited<Pseudoterminal["onExit"]>>();
      await startView(
        Promise.resolve({ ...pseudoterminal(), onExit: exit.promise }),
      );
      exit.resolve(code);
      await tick();
      expect(library.notice2).toHaveBeenCalledOnce();
    });
  });

  describe("paths dropped on the terminal", () => {
    class TestView extends TerminalView {
      public start(profile: Settings.Profile): void {
        this.state = { ...this.state, profile };
        this.startEmulator(false);
      }
    }
    const integrated = Settings.Profile.DEFAULTS.integrated;

    afterEach(() => {
      platform.windows = false;
    });

    /**
     * Starts a view of a profile on Windows, drops one file from the system
     * on the element of its terminal, and returns what its drag and drop
     * addon pastes, then and later: the addon the view made, of the real
     * class.
     *
     * @param program - the pseudoterminal of the emulator; there by default.
     */
    async function pastesOfDrop(
      profile: Settings.Profile,
      path: string,
      program: Promise<Pseudoterminal> = Promise.resolve({
        ...pseudoterminal(),
        onExit: new Promise<never>(() => {}),
      }),
    ): Promise<readonly (readonly unknown[])[]> {
      platform.windows = true;
      vi.spyOn(console, "debug").mockImplementation(vi.fn());
      vi.spyOn(library, "awaitCSS").mockImplementation(async (element) => {
        Object.assign(element, { onWindowMigrated: vi.fn() });
      });
      vi.spyOn(library, "notice2").mockImplementation(vi.fn());
      vi.spyOn(library, "onResize").mockImplementation(vi.fn());
      vi.spyOn(library, "updateView").mockImplementation(vi.fn());
      vi.spyOn(TerminalView, "EMULATOR").mockImplementation(
        function (_element, _factory, _state, _options, addons) {
          // Only what the view reads of its emulator; the addons are its own.
          return {
            addons,
            close: vi.fn().mockResolvedValue(undefined),
            pseudoterminal: program,
            resize: vi.fn().mockResolvedValue(undefined),
            terminal: {
              unicode: {},
              onWriteParsed: vi.fn(),
              onResize: vi.fn(),
              onTitleChange: vi.fn(),
            },
          } as unknown as TerminalView.EMULATOR;
        },
      );
      const context = {
          app: new App(),
          language: { value: { t: vi.fn((key: string) => key) } },
          settings: { value: Settings.DEFAULT, onMutate: vi.fn() },
        } as unknown as ConstructorParameters<typeof TerminalView>[0],
        paste = vi.fn();
      new TestView(context, new WorkspaceLeaf()).start(profile);
      await vi.waitFor(() => {
        expect(TerminalView.EMULATOR).toHaveBeenCalledOnce();
      });
      const [element, , , , addons] =
        vi.mocked(TerminalView.EMULATOR).mock.calls[0] ?? [];
      if (!element || !addons) throw new Error("Missing emulator arguments");
      // The terminal as the addon uses it: the emulator is not the real one.
      addons.dragAndDrop.activate({
        focus: vi.fn(),
        onData: vi.fn(() => ({ dispose: vi.fn() })),
        onKey: vi.fn(() => ({ dispose: vi.fn() })),
        paste,
      } as unknown as Terminal);

      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", {
        value: { files: [{ name: "file", path }], types: ["Files"] },
      });
      element.dispatchEvent(drop);
      await tick();
      return paste.mock.calls;
    }

    it.each<readonly [string, Settings.Profile, string, readonly string[]]>([
      [
        "the shell of an integrated profile",
        { ...integrated, executable: "powershell.exe" },
        "C:\\Users\\me\\a b.png",
        ["'C:\\Users\\me\\a b.png' "],
      ],
      [
        "the Linux path of a WSL profile",
        { ...integrated, args: ["-d", "Debian"], executable: "wsl.exe" },
        "\\\\wsl.localhost\\Debian\\home\\me\\a.md",
        ["/home/me/a.md "],
      ],
      [
        "the distribution that the arguments of a WSL profile name",
        { ...integrated, args: ["-d", "Ubuntu"], executable: "wsl.exe" },
        "\\\\wsl.localhost\\Debian\\home\\me\\a.md",
        [],
      ],
      [
        "the developer console",
        Settings.Profile.DEFAULTS.developerConsole,
        "C:\\Users\\me\\a b.png",
        ['"C:\\\\Users\\\\me\\\\a b.png" '],
      ],
      [
        "a profile that names no program",
        Settings.Profile.DEFAULTS[""],
        "C:\\Users\\me\\a b.png",
        ['"C:\\Users\\me\\a b.png" '],
      ],
    ])("are written for %s", async (_name, profile, path, pastes) => {
      expect(await pastesOfDrop(profile, path)).toEqual(
        pastes.map((paste) => [paste]),
      );
    });

    // Until then nothing reads what the terminal is given.
    it("are pasted once the emulator has its pseudoterminal, not before", async () => {
      const program = Promise.withResolvers<Pseudoterminal>(),
        pastes = await pastesOfDrop(
          { ...integrated, executable: "powershell.exe" },
          "C:\\Users\\me\\a.png",
          program.promise,
        );

      expect(pastes).toEqual([]);

      program.resolve({
        ...pseudoterminal(),
        onExit: new Promise<never>(() => {}),
      });
      await tick();

      expect(pastes).toEqual([["C:\\Users\\me\\a.png "]]);
    });
  });

  describe("fittedSize", () => {
    const terminal = { cols: 80, rows: 24 };

    it("uses the fit proposal for the pseudoterminal spawn size", () => {
      expect(
        fittedSize(
          { proposeDimensions: () => ({ cols: 132, rows: 43 }) },
          terminal,
        ),
      ).toEqual([132, 43]);
    });

    it("normalizes fractional and zero-cell proposals", () => {
      expect(
        fittedSize(
          { proposeDimensions: () => ({ cols: 100.9, rows: 0.4 }) },
          terminal,
        ),
      ).toEqual([100, 1]);
    });

    it("falls back when the fit proposal is unavailable or invalid", () => {
      expect(fittedSize({ proposeDimensions: () => void 0 }, terminal)).toEqual(
        [80, 24],
      );
      expect(
        fittedSize(
          { proposeDimensions: () => ({ cols: NaN, rows: 10 }) },
          terminal,
        ),
      ).toEqual([80, 24]);
    });

    it("falls back when the fit addon throws", () => {
      expect(
        fittedSize(
          {
            proposeDimensions: () => {
              throw new Error("not opened");
            },
          },
          terminal,
        ),
      ).toEqual([80, 24]);
    });
  });

  describe("settleTerminalBackendOptions", () => {
    const requested = {
      platform: "win32",
      win32Backend: "conpty",
      win32BuildNumber: 19_045,
    } as const;

    it("takes the backend of a ConHost fallback", () => {
      const settled = settleTerminalBackendOptions(
        requested,
        pseudoterminal({ win32Backend: "legacy" }),
      );

      expect(settled).toEqual({ ...requested, win32Backend: "legacy" });
      expect(Object.isFrozen(settled)).toBe(true);
    });

    it("reads a backend exposed through a getter, as a wrapper does", () => {
      class Wrapper implements Pseudoterminal {
        public readonly kill = (): void => {};
        public readonly onExit = Promise.resolve(0);
        public readonly pipe = (): void => {};
        public get win32Backend(): "legacy" {
          return "legacy";
        }
      }

      expect(
        settleTerminalBackendOptions(requested, new Wrapper()).win32Backend,
      ).toBe("legacy");
    });

    it("keeps the request when the pseudoterminal agrees", () => {
      expect(
        settleTerminalBackendOptions(
          requested,
          pseudoterminal({ win32Backend: "conpty" }),
        ),
      ).toBe(requested);
    });

    it("keeps the request when the pseudoterminal names no backend", () => {
      expect(settleTerminalBackendOptions(requested, null)).toBe(requested);
      expect(settleTerminalBackendOptions(requested, pseudoterminal({}))).toBe(
        requested,
      );
      expect(
        settleTerminalBackendOptions(
          requested,
          pseudoterminal({ win32Backend: void 0 }),
        ),
      ).toBe(requested);
    });

    it("stops a later settings change from re-applying the ConPTY hint", () => {
      // The live-update path merges the changed settings with the settled
      // options, not with the profile's request.
      const settled = settleTerminalBackendOptions(
          requested,
          pseudoterminal({ win32Backend: "legacy" }),
        ),
        changed = { documentOverride: null, fontSize: 14 };

      expect(
        mergeTerminalOptions({ documentOverride: null }, changed, requested)
          .windowsPty,
      ).toEqual({ backend: "conpty", buildNumber: 19_045 });
      expect(
        mergeTerminalOptions({ documentOverride: null }, changed, settled)
          .windowsPty,
      ).toBeUndefined();
    });
  });

  describe("TerminalView.State", () => {
    describe("State.DEFAULT", () => {
      it("includes userTitle set to empty string", () => {
        expect(TerminalView.State.DEFAULT).toHaveProperty("userTitle");
        expect(TerminalView.State.DEFAULT.userTitle).toBe("");
      });

      it("preserves existing default fields", () => {
        expect(TerminalView.State.DEFAULT).toHaveProperty("cwd", null);
        expect(TerminalView.State.DEFAULT).toHaveProperty("focus", false);
        expect(TerminalView.State.DEFAULT).toHaveProperty("profile");
        expect(TerminalView.State.DEFAULT).toHaveProperty("serial", null);
      });
    });

    describe("State.fix()", () => {
      it("preserves a valid userTitle string", () => {
        const input = {
          profile: Settings.Profile.DEFAULTS.integrated,
          cwd: null,
          serial: null,
          focus: false,
          userTitle: "My Custom Terminal",
        };
        const fixed = TerminalView.State.fix(input);
        expect(fixed.value.userTitle).toBe("My Custom Terminal");
      });

      it("coerces missing userTitle to empty string", () => {
        const input = {
          profile: Settings.Profile.DEFAULTS.integrated,
          cwd: null,
          serial: null,
          focus: false,
        };
        const fixed = TerminalView.State.fix(input);
        expect(fixed.value.userTitle).toBe("");
      });

      it("coerces non-string userTitle to empty string", () => {
        const input = {
          profile: Settings.Profile.DEFAULTS.integrated,
          cwd: null,
          serial: null,
          focus: false,
          userTitle: 42,
        };
        const fixed = TerminalView.State.fix(input);
        expect(fixed.value.userTitle).toBe("");
      });

      it("coerces boolean userTitle to empty string", () => {
        const input = {
          profile: Settings.Profile.DEFAULTS.integrated,
          cwd: null,
          serial: null,
          focus: false,
          userTitle: true,
        };
        const fixed = TerminalView.State.fix(input);
        expect(fixed.value.userTitle).toBe("");
      });

      it("coerces null userTitle to empty string", () => {
        const input = {
          profile: Settings.Profile.DEFAULTS.integrated,
          cwd: null,
          serial: null,
          focus: false,
          userTitle: null,
        };
        const fixed = TerminalView.State.fix(input);
        expect(fixed.value.userTitle).toBe("");
      });

      it("preserves empty string userTitle", () => {
        const input = {
          profile: Settings.Profile.DEFAULTS.integrated,
          cwd: null,
          serial: null,
          focus: false,
          userTitle: "",
        };
        const fixed = TerminalView.State.fix(input);
        // Empty string is a valid string — should be preserved
        expect(fixed.value.userTitle).toBe("");
      });

      it("does not affect other state fields when userTitle is present", () => {
        const input = {
          profile: Settings.Profile.DEFAULTS.external,
          cwd: "/home/user",
          serial: null,
          focus: true,
          userTitle: "dev server",
        };
        const fixed = TerminalView.State.fix(input);
        expect(fixed.value.cwd).toBe("/home/user");
        expect(fixed.value.userTitle).toBe("dev server");
      });

      it("restores a state saved before some of its keys existed without a report", () => {
        // An older version's tab: no title, no profile source, no scroll
        // line, and a profile without its Windows backend.
        const profile: Record<string, unknown> = {
          ...Settings.Profile.DEFAULTS.integrated,
        };
        Reflect.deleteProperty(profile, "win32Backend");
        const fixed = TerminalView.State.fix({
          cwd: "/home/user",
          focus: false,
          profile,
          serial: { columns: 80, data: "$ ", rows: 24 },
        });
        expect(fixed.valid).toBe(true);
        expect(fixed.value).toMatchObject({
          cwd: "/home/user",
          profileSourceId: null,
          serial: { columns: 80, data: "$ ", rows: 24 },
          userTitle: "",
        });
      });

      it("still reports a state value it replaces or drops", () => {
        const state = {
          cwd: null,
          focus: false,
          profile: Settings.Profile.DEFAULTS.integrated,
          profileSourceId: null,
          serial: null,
          userTitle: "",
        };
        expect(TerminalView.State.fix(state).valid).toBe(true);
        for (const change of [
          { focus: "x" },
          { serial: { columns: "80", data: "", rows: 1, scrollLine: -1 } },
          { later: true },
        ]) {
          expect(TerminalView.State.fix({ ...state, ...change }).valid).toBe(
            false,
          );
        }
      });
    });
  });

  describe("saving terminal history in the layout", () => {
    const serial = { columns: 80, rows: 24, data: "scrollback", scrollLine: 3 };

    function setup() {
      const { context, workspace } = makeTerminalContext({ tabStatus: "none" }),
        { view } = makeTerminalLeaf(context),
        type = TerminalView.type.namespaced(context),
        requestSaveLayout = vi.fn(),
        serialize = vi.fn(() => serial),
        stylesReady = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      vi.spyOn(library, "awaitCSS").mockImplementation(async (element) => {
        Object.assign(element, { onWindowMigrated: vi.fn() });
        await stylesReady();
      });
      Object.assign(workspace, { requestSaveLayout });
      vi.spyOn(library, "updateView").mockImplementation(vi.fn());
      vi.spyOn(library, "notice2").mockImplementation(vi.fn());
      vi.spyOn(library, "onResize").mockImplementation(vi.fn());
      vi.spyOn(TerminalView, "EMULATOR").mockImplementation(
        function (_element, _factory, _state, options, addons) {
          // Exercise real xterm events without opening a shell or rendering.
          const terminal = new Terminal(options);
          terminal.loadAddon(new Unicode11Addon());
          Object.assign(this, {
            addons,
            close: vi.fn(async () => {
              terminal.dispose();
            }),
            pseudoterminal: new Promise<never>(() => {}),
            resize: vi.fn(async () => {
              terminal.resize(terminal.cols + 1, terminal.rows);
            }),
            serialize,
            terminal,
          });
        },
      );
      return {
        requestSaveLayout,
        serialize,
        stylesReady,
        view,
        setProfile: (
          profile: Settings.Profile,
          incomingSerial: TerminalView.State["serial"] = null,
        ) =>
          view.setState(
            {
              [type]: {
                ...TerminalView.State.DEFAULT,
                profile,
                serial: incomingSerial,
              },
            },
            { history: false },
          ),
        // A layout save reads the enumerable serial getter through JSON.
        savedState: (): unknown =>
          readStateCollaboratively(
            type,
            JSON.parse(JSON.stringify(view.getState())),
          ),
      };
    }

    async function checkEvents(
      terminal: Terminal,
      requestSaveLayout: ReturnType<typeof vi.fn>,
      restoreHistory: boolean,
    ): Promise<void> {
      requestSaveLayout.mockClear();
      await new Promise<void>((resolve) => {
        terminal.write("output", resolve);
      });
      expect(requestSaveLayout).toHaveBeenCalledTimes(restoreHistory ? 1 : 0);
      terminal.resize(terminal.cols + 1, terminal.rows);
      expect(requestSaveLayout).toHaveBeenCalledTimes(restoreHistory ? 2 : 0);
    }

    it.each([false, true])(
      "applies restoreHistory=%s while replacing the emulator",
      async (restoreHistory) => {
        const {
            requestSaveLayout,
            savedState,
            serialize,
            setProfile,
            stylesReady,
            view,
          } = setup(),
          profile = { ...Settings.Profile.DEFAULTS.integrated, restoreHistory };
        await setProfile({ ...profile, restoreHistory: !restoreHistory });
        await tick();
        const first = view["emulator"];
        expect.assert(first);
        expect(savedState()).toMatchObject({
          serial: restoreHistory ? null : serial,
        });
        expect(serialize).toHaveBeenCalledTimes(restoreHistory ? 0 : 1);
        await checkEvents(first.terminal, requestSaveLayout, !restoreHistory);

        const styles = deferred();
        stylesReady.mockReturnValueOnce(styles.promise);
        await setProfile(profile);
        expect(view["emulator"]).toBe(first);
        await checkEvents(first.terminal, requestSaveLayout, restoreHistory);
        styles.resolve(undefined);
        await tick();

        const second = view["emulator"];
        expect.assert(second && second !== first);
        serialize.mockClear();
        expect(savedState()).toMatchObject({
          serial: restoreHistory ? serial : null,
        });
        expect(serialize).toHaveBeenCalledTimes(restoreHistory ? 1 : 0);
        await checkEvents(second.terminal, requestSaveLayout, restoreHistory);
        view["emulator"] = null;
        expect(savedState()).toMatchObject({
          serial: restoreHistory ? serial : null,
        });
        expect(serialize).toHaveBeenCalledTimes(restoreHistory ? 1 : 0);
      },
    );

    it("skips serialization and layout saves for an invalid profile", async () => {
      const { requestSaveLayout, savedState, serialize, setProfile, view } =
        setup();
      await setProfile({
        ...Settings.Profile.DEFAULTS.invalid,
        restoreHistory: true,
      });
      await tick();
      const emulator = view["emulator"];
      expect.assert(emulator);
      expect(savedState()).toMatchObject({ serial: null });
      expect(serialize).not.toHaveBeenCalled();
      await checkEvents(emulator.terminal, requestSaveLayout, false);
      view["emulator"] = null;
    });

    it.each([true, false])(
      "requests a layout save on the first fit only when history is on (restoreHistory=%s)",
      async (restoreHistory) => {
        const { requestSaveLayout, setProfile, view } = setup(),
          resize = vi.spyOn(Terminal.prototype, "resize");
        await setProfile({
          ...Settings.Profile.DEFAULTS.integrated,
          restoreHistory,
        });
        await tick();
        expect(resize).toHaveBeenCalledOnce();
        expect(requestSaveLayout).toHaveBeenCalledTimes(restoreHistory ? 1 : 0);
        view["emulator"] = null;
      },
    );

    it("ignores writes from the replaced emulator while its close is pending", async () => {
      const { requestSaveLayout, setProfile, view } = setup(),
        profile = {
          ...Settings.Profile.DEFAULTS.integrated,
          restoreHistory: true,
        };
      await setProfile(profile);
      await tick();
      const first = view["emulator"];
      expect.assert(first);
      const closing = deferred(),
        close = vi.spyOn(first, "close").mockImplementationOnce(async () => {
          await closing.promise;
          first.terminal.dispose();
        });
      try {
        await setProfile({ ...profile, name: "replacement" });
        await tick();
        const second = view["emulator"];
        expect.assert(second && second !== first);
        expect(close).toHaveBeenCalledOnce();
        requestSaveLayout.mockClear();
        await new Promise<void>((resolve) => {
          first.terminal.write("late output", resolve);
        });
        expect(requestSaveLayout).not.toHaveBeenCalled();
      } finally {
        closing.resolve(undefined);
        view["emulator"] = null;
      }
    });

    it.each([true, false])(
      "passes the previous emulator's scrollback with history on and undefined with history off (restoreHistory=%s)",
      async (restoreHistory) => {
        const { setProfile, view } = setup(),
          profile = Settings.Profile.DEFAULTS.integrated;
        await setProfile({ ...profile, restoreHistory: true });
        await tick();
        await setProfile(
          { ...profile, restoreHistory },
          { ...serial, data: "incoming" },
        );
        await tick();
        const replacement = vi.mocked(TerminalView.EMULATOR).mock.calls[1];
        expect.assert(replacement);
        // With history on, this records 3.30.1's behaviour: the running
        // emulator's output wins over an incoming serial. It is not a rule.
        expect(replacement[2]).toEqual(restoreHistory ? serial : undefined);
        view["emulator"] = null;
      },
    );
  });

  describe("getDisplayText", () => {
    it("returns title directly when showTerminalTabPrefix is disabled", async () => {
      const { WorkspaceLeaf } = await import("obsidian");
      const mockI18n = { t: vi.fn((key: string) => key) };
      const mockContext = {
        language: { value: mockI18n },
        settings: { value: { showTerminalTabPrefix: false } },
      } as unknown as ConstructorParameters<typeof TerminalView>[0];
      const leaf = new WorkspaceLeaf();
      const view = new TerminalView(mockContext, leaf);

      const result = view.getDisplayText();
      expect(mockI18n.t).toHaveBeenCalledWith(
        "components.terminal.name.profile-type",
        expect.any(Object),
      );
      expect(result).toBe("components.terminal.name.profile-type");
    });

    it("returns localized display-name when showTerminalTabPrefix is enabled", async () => {
      const { WorkspaceLeaf } = await import("obsidian");
      const mockI18n = { t: vi.fn((key: string) => key) };
      const mockContext = {
        language: { value: mockI18n },
        settings: { value: { showTerminalTabPrefix: true } },
      } as unknown as ConstructorParameters<typeof TerminalView>[0];
      const leaf = new WorkspaceLeaf();
      const view = new TerminalView(mockContext, leaf);

      const result = view.getDisplayText();
      expect(mockI18n.t).toHaveBeenCalledWith(
        "components.terminal.display-name",
        expect.objectContaining({ title: expect.any(String) as unknown }),
      );
      expect(result).toBe("components.terminal.display-name");
    });
  });
});

it("focuses the search box on the first Find and refocuses it on the next Find", async ({
  onTestFinished,
}) => {
  const { context } = makeTerminalContext();
  const { view } = makeTerminalLeaf(context);
  // Keep the slide transition idle so teardown can unmount it mid-animation.
  vi.spyOn(Element.prototype, "animate").mockReturnValue(new Animation());
  document.body.append(view.contentEl);
  onTestFinished(async () => {
    const find = view["find"];
    if (find) await unmount(find[0]);
    view.contentEl.remove();
  });

  view["startFind"]();
  await svelteTick();
  const input = view.contentEl.querySelector(".document-search-input");
  expect.assert(input instanceof HTMLInputElement);
  expect(document.activeElement).toBe(input);

  input.blur();
  expect(document.activeElement).not.toBe(input);
  view["startFind"]();
  expect(document.activeElement).toBe(input);
});

describe("closing terminal Find", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function pressKey(input: HTMLInputElement, key: string): void {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  }

  async function typeQuery(
    input: HTMLInputElement,
    query: string,
  ): Promise<void> {
    input.value = query;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await svelteTick();
  }

  async function setupFind() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Element.prototype, "animate").mockImplementation(() => {
      // Let Svelte finish the outro after same-turn input has been handled.
      const animation = new Animation();
      queueMicrotask(() => {
        animation.finish();
      });
      return animation;
    });
    const { context } = makeTerminalContext();
    const { view } = makeTerminalLeaf(context);
    const finishClose = deferred();
    onTestFinished(async () => {
      view.unload();
      finishClose.resolve(undefined);
      await finishClose.promise;
      view.contentEl.remove();
    });

    await view["onOpen"]();
    document.body.append(view.contentEl);
    vi.spyOn(library, "awaitCSS").mockImplementation(async (element) => {
      Object.assign(element, { onWindowMigrated: vi.fn(() => vi.fn()) });
    });
    vi.spyOn(library, "notice2").mockImplementation(vi.fn());
    vi.spyOn(library, "onResize").mockImplementation(vi.fn());
    // Keep the view's listener and disposer wiring, with no shell to start.
    vi.spyOn(TerminalView, "EMULATOR").mockImplementation(
      function (element, _factory, _state, _options, addons) {
        if (!addons) throw new Error("Missing terminal view addons");
        const terminal = new Terminal({ allowProposedApi: true });
        const search = new SearchAddon();
        terminal.open(element);
        terminal.loadAddon(new Unicode11Addon());
        terminal.loadAddon(search);
        Object.assign(this, {
          addons: { ...addons, search },
          close: vi.fn(async () => {
            element.remove();
            await finishClose.promise;
            search.dispose();
            addons.disposer.dispose();
            terminal.dispose();
          }),
          pseudoterminal: new Promise<never>(() => {}),
          resize: vi.fn().mockResolvedValue(undefined),
          terminal,
        });
      },
    );

    async function startEmulator(): Promise<TerminalView.EMULATOR> {
      view["startEmulator"](false);
      await tick();
      const emulator = view["emulator"];
      expect.assert(emulator);
      return emulator;
    }

    const emulator = await startEmulator();
    const {
      terminal,
      addons: { search },
    } = emulator;

    function write(data: string, target = terminal): void {
      target.write(data);
      vi.advanceTimersByTime(0);
    }

    async function openFind(): Promise<HTMLInputElement> {
      view["startFind"]();
      await svelteTick();
      const input = view.contentEl.querySelector(".document-search-input");
      expect.assert(input instanceof HTMLInputElement);
      return input;
    }

    write("match manual");
    const input = await openFind();
    await typeQuery(input, "match");
    expect(terminal.getSelection()).toBe("match");
    const find = view["find"];
    expect.assert(find);
    return {
      emulator,
      find,
      finishClose,
      input,
      openFind,
      search,
      startEmulator,
      terminal,
      view,
      write,
    };
  }

  it.for([
    { path: "the close button", pendingWrite: false },
    { path: "Escape", pendingWrite: true },
    { path: "view unload", pendingWrite: true },
  ])(
    "stops refreshing search matches after $path",
    async ({ path, pendingWrite }) => {
      const { input, search, terminal, view, write } = await setupFind();
      expect(terminal.markers.length).toBeGreaterThan(0);

      const findPrevious = vi.spyOn(search, "findPrevious");
      write("\r\noutput with Find open");
      vi.advanceTimersByTime(200);
      expect(findPrevious).toHaveBeenCalledOnce();
      findPrevious.mockClear();

      terminal.select(6, 0, 6);
      expect(terminal.getSelection()).toBe("manual");
      if (pendingWrite) write("\r\noutput just before closing Find");
      const clearDecorations = vi.spyOn(search, "clearDecorations");
      if (path === "view unload") {
        view.contentEl.remove();
        view.unload();
        expect.soft(view.contentEl.contains(input)).toBe(false);
      } else if (path === "Escape") {
        pressKey(input, "Escape");
      } else {
        const close = view.contentEl.querySelector(
          ".document-search-close-button",
        );
        expect.assert(close instanceof HTMLButtonElement);
        close.click();
      }

      if (path === "view unload") {
        // #closeFind and the emulator setter each stop the search.
        expect.soft(clearDecorations).toHaveBeenCalledTimes(2);
      } else {
        expect.soft(clearDecorations).toHaveBeenCalledExactlyOnceWith();
      }
      // Give an already queued refresh time to fire before any further writes.
      vi.advanceTimersByTime(200);
      write("\r\noutput after closing Find");
      vi.advanceTimersByTime(200);

      expect.soft(findPrevious).not.toHaveBeenCalled();
      expect.soft(terminal.getSelection()).toBe("manual");
      expect(terminal.markers).toHaveLength(0);
    },
  );

  it("selects a match again after reopening Find", async () => {
    const { input, openFind, terminal } = await setupFind();
    terminal.select(6, 0, 6);
    pressKey(input, "Escape");
    // Svelte 5.59 removes a component unmounted with `outro` a few microtasks
    // after `tick()`, still before the next frame.
    await svelteTick();
    await microtasks();
    expect(input.isConnected).toBe(false);
    expect(terminal.getSelection()).toBe("manual");

    const reopenedInput = await openFind();
    await typeQuery(reopenedInput, "match");
    expect(terminal.getSelection()).toBe("match");
  });

  it("ignores input from the outgoing Find bar after reopening", async () => {
    const { input, search, terminal, view } = await setupFind();
    const outgoing = view["find"];
    expect.assert(outgoing);

    pressKey(input, "Escape");
    expect(view["find"]).toBeNull();
    expect(input.isConnected).toBe(true);

    view["startFind"]();
    const reopened = view["find"];
    expect.assert(reopened);
    expect(reopened).not.toBe(outgoing);
    // Initialize the new bar before the outgoing animation's microtasks run.
    flushSync();
    expect(input.isConnected).toBe(true);
    const reopenedInput = Array.from(
      view.contentEl.querySelectorAll(".document-search-input"),
    ).find((candidate) => candidate !== input);
    expect.assert(reopenedInput instanceof HTMLInputElement);

    pressKey(input, "Escape");
    expect(view["find"]).toBe(reopened);
    expect(reopenedInput.isConnected).toBe(true);
    expect(document.activeElement).toBe(reopenedInput);

    terminal.select(6, 0, 6);
    const clearDecorations = vi.fn(search.clearDecorations.bind(search));
    const findNext = vi.fn(search.findNext.bind(search));
    const findPrevious = vi.fn(search.findPrevious.bind(search));
    Object.assign(search, { clearDecorations, findNext, findPrevious });

    // A bar is open, so only the identity check stops the old bar's Enter.
    pressKey(input, "Enter");
    const typing = typeQuery(input, "mat");
    // Svelte pauses outgoing effects, so exercise the stale callback directly.
    const { onParamsChanged } = outgoing[1];
    expect.assert(onParamsChanged);
    onParamsChanged({
      caseSensitive: false,
      findText: input.value,
      regex: false,
      wholeWord: false,
    });
    await typing;

    expect.soft(clearDecorations).not.toHaveBeenCalled();
    expect.soft(findNext).not.toHaveBeenCalled();
    expect.soft(findPrevious).not.toHaveBeenCalled();
    expect(terminal.getSelection()).toBe("manual");
  });

  it("ignores Enter while Find is sliding out after Escape", async () => {
    const { input, search, terminal, write } = await setupFind();
    const findNext = vi.spyOn(search, "findNext");
    const findPrevious = vi.spyOn(search, "findPrevious");
    terminal.select(6, 0, 6);

    pressKey(input, "Escape");
    expect(document.activeElement).toBe(input);
    pressKey(input, "Enter");
    await svelteTick();
    write("\r\noutput after the Find outro");
    vi.advanceTimersByTime(200);

    expect.soft(findNext).not.toHaveBeenCalled();
    expect.soft(findPrevious).not.toHaveBeenCalled();
    expect(terminal.getSelection()).toBe("manual");
  });

  it("cancels the pending refresh when the query is cleared", async () => {
    const { input, search, terminal, write } = await setupFind();
    write("\r\noutput before clearing the query");
    vi.advanceTimersByTime(100);
    await typeQuery(input, "");
    expect(terminal.getSelection()).toBe("");
    terminal.select(6, 0, 6);
    const findPrevious = vi.spyOn(search, "findPrevious");

    vi.advanceTimersByTime(100);
    expect.soft(findPrevious).not.toHaveBeenCalled();
    expect(terminal.getSelection()).toBe("manual");
  });

  it("stops the replaced emulator's pending Find refresh and clears its decorations", async () => {
    const { search, startEmulator, terminal, write } = await setupFind();
    expect(terminal.markers.length).toBeGreaterThan(0);
    terminal.select(6, 0, 6);
    const findPrevious = vi.spyOn(search, "findPrevious");
    write("\r\noutput just before replacement");

    await startEmulator();
    expect.soft(terminal.markers).toHaveLength(0);
    vi.advanceTimersByTime(200);
    write("\r\noutput after replacement");
    vi.advanceTimersByTime(200);

    expect.soft(findPrevious).not.toHaveBeenCalled();
    expect(terminal.getSelection()).toBe("manual");
  });

  it("clearing the emulator while Find is open stops the pending refresh", async () => {
    const { find, search, terminal, view, write } = await setupFind();
    expect(find[1].results).toBe("components.find.results");
    expect(terminal.markers.length).toBeGreaterThan(0);
    terminal.select(6, 0, 6);
    expect(terminal.getSelection()).toBe("manual");
    const findPrevious = vi.spyOn(search, "findPrevious");
    write("\r\noutput just before clearing the emulator");

    view["emulator"] = null;
    expect.soft(find[1].results).toBe("");
    expect.soft(terminal.markers).toHaveLength(0);

    vi.advanceTimersByTime(201);
    expect.soft(findPrevious).not.toHaveBeenCalled();
    expect(terminal.getSelection()).toBe("manual");
  });

  it("ignores a Find results event from the replaced emulator", async () => {
    const { find, search, startEmulator } = await setupFind();
    await startEmulator();
    const resultsBeforeEvent = find[1].results;

    const onResults = vi.fn();
    search.onDidChangeResults(onResults);
    search.findNext("match", {
      decorations: {
        activeMatchColorOverviewRuler: "#00000000",
        matchOverviewRuler: "#00000000",
      },
    });

    expect(onResults).toHaveBeenCalledExactlyOnceWith({
      resultCount: 1,
      resultIndex: 0,
    });
    expect(find[1].results).toBe(resultsBeforeEvent);
  });

  it("ignores results from the current add-on after Find closes", async () => {
    const { emulator, find, input, search, view } = await setupFind();
    pressKey(input, "Escape");
    expect(view["find"]).toBeNull();
    expect(view["emulator"]).toBe(emulator);
    // Give the outgoing props a value distinct from the stubbed results text.
    find[1].results = "";

    const onResults = vi.fn();
    search.onDidChangeResults(onResults);
    expect(() => {
      search.findNext("match", {
        decorations: {
          activeMatchColorOverviewRuler: "#00000000",
          matchOverviewRuler: "#00000000",
        },
      });
      // xterm rethrows listener errors on a zero-delay timer.
      vi.advanceTimersByTime(0);
    }).not.toThrow();

    expect(onResults).toHaveBeenCalledExactlyOnceWith({
      resultCount: 1,
      resultIndex: 0,
    });
    expect(find[1].results).toBe("");
  });

  it("keeps the new emulator's Find results when the old emulator disposes", async () => {
    const { emulator, find, finishClose, input, startEmulator, write } =
      await setupFind();
    const close = vi.spyOn(emulator, "close");
    const dispose = vi.spyOn(emulator.addons.disposer, "dispose");
    const replacement = await startEmulator();
    write("new match", replacement.terminal);
    await typeQuery(input, "new");
    expect(find[1].results).toBe("components.find.results");
    expect(dispose).not.toHaveBeenCalled();

    const closing = close.mock.results[0];
    expect.assert(closing?.type === "return");
    finishClose.resolve(undefined);
    await closing.value;

    expect(dispose).toHaveBeenCalledOnce();
    expect(find[1].results).toBe("components.find.results");
  });

  it("resets Find results synchronously when replacing the emulator", async () => {
    const { emulator, find, startEmulator, view } = await setupFind();
    expect(find[1].results).toBe("components.find.results");
    const close = emulator.close.bind(emulator);
    const resultsAtClose = vi.fn(() => find[1].results);
    vi.spyOn(emulator, "close").mockImplementationOnce(async (mustClose) => {
      resultsAtClose();
      await close(mustClose);
    });

    expect(await startEmulator()).not.toBe(emulator);

    expect(resultsAtClose).toHaveReturnedWith("");
    expect(view["find"]).toBe(find);
    expect(find[1].results).toBe("");
  });
});

describe("TerminalView focus", () => {
  // Only the emulator surface that `focus` and the emulator setter touch.
  function makeEmulator(focus = vi.fn()) {
    const emulator = {
      close: vi.fn().mockResolvedValue(undefined),
      terminal: { focus },
    };
    return { emulator: emulator as unknown as TerminalView.EMULATOR, focus };
  }

  function makeBed() {
    const { context, workspace, reveal } = makeTerminalContext();
    const { leaf, view } = makeTerminalLeaf(context);
    const { emulator, focus } = makeEmulator();
    view["emulator"] = emulator;
    return { workspace, reveal, leaf, view, focusTerminal: focus };
  }

  it("asks for the reveal and focuses the terminal without waiting for it", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(vi.fn());
    const { reveal, leaf, view, focusTerminal } = makeBed();
    const revealed = deferred();
    reveal.mockReturnValue(revealed.promise);

    view["focus"]();
    // The reveal is still pending and the terminal already has focus.
    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(focusTerminal).toHaveBeenCalledOnce();
    expect(reveal).toHaveBeenCalledBefore(focusTerminal);

    revealed.resolve(undefined);
    await tick();
    expect(focusTerminal).toHaveBeenCalledOnce();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("supports a void-returning revealLeaf", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(vi.fn());
    const { workspace, leaf, view, focusTerminal } = makeBed();
    // Obsidian before 1.7.2 returned void from revealLeaf.
    const reveal = vi.fn<() => void>();
    Object.assign(workspace, { revealLeaf: reveal });

    expect(() => {
      view["focus"]();
    }).not.toThrow();

    expect(focusTerminal).toHaveBeenCalledOnce();
    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    await tick();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("logs to console.error and still focuses the terminal when revealLeaf rejects", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(vi.fn());
    const { reveal, view, focusTerminal } = makeBed();
    const failure = new Error("reveal failed");
    reveal.mockRejectedValueOnce(failure);

    view["focus"]();

    expect(focusTerminal).toHaveBeenCalledOnce();
    await tick();
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it("logs to console.error and still focuses the terminal when revealLeaf throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(vi.fn());
    const { reveal, view, focusTerminal } = makeBed();
    const failure = new Error("reveal failed");
    reveal.mockImplementationOnce(() => {
      throw failure;
    });

    expect(() => {
      view["focus"]();
    }).not.toThrow();

    expect(focusTerminal).toHaveBeenCalledOnce();
    await tick();
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it("stays quiet when the view unloads before the reveal settles", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(vi.fn());
    const { reveal, view, focusTerminal } = makeBed();
    // `onOpen` registers the cleanup that drops the emulator on unload.
    await view["onOpen"]();
    const revealed = deferred();
    reveal.mockReturnValue(revealed.promise);

    view["focus"]();
    view.unload();
    expect(view["emulator"]).toBeNull();
    revealed.resolve(undefined);
    await tick();

    expect(focusTerminal).toHaveBeenCalledOnce();
    expect(consoleError).not.toHaveBeenCalled();
  });

  describe("through the commands", () => {
    afterEach(() => {
      document.body.replaceChildren();
    });

    it.each(["focus-on-last-terminal", "toggle-focus-on-last-terminal"])(
      "has the terminal focused when %s returns",
      async (id) => {
        const { context, reveal } = makeTerminalContext();
        const addCommand = vi.fn<TerminalPlugin["addCommand"]>(
          (command) => command,
        );
        Object.assign(context, {
          addCommand,
          register: vi.fn(),
          registerEvent: vi.fn(),
          registerView: vi.fn(),
        });
        vi.spyOn(library, "newHotkeyListener").mockReturnValue(vi.fn());
        vi.spyOn(TerminalView["focusedScope"], "register").mockImplementation(
          vi.fn(),
        );
        TerminalView.load(context);
        const { leaf, view } = makeTerminalLeaf(context);
        // `onOpen` makes the view the last focused terminal.
        await view["onOpen"]();
        // A note holds the keyboard; the terminal's textarea can take it.
        const note = document.createElement("textarea");
        const textarea = document.createElement("textarea");
        view.contentEl.append(textarea);
        document.body.append(note, view.contentEl);
        note.focus();
        view["emulator"] = makeEmulator(
          vi.fn(() => {
            textarea.focus();
          }),
        ).emulator;
        // The reveal is still pending when the command returns.
        reveal.mockReturnValue(deferred().promise);
        const command = addCommand.mock.calls
          .map(([registered]) => registered)
          .find((registered) => registered.id === id);

        expect(command?.checkCallback?.(true)).toBe(true);
        command?.checkCallback?.(false);

        expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
        expect(view["isFocused"]).toBe(true);
      },
    );
  });

  /*
   * A ribbon click or the command palette takes the keyboard away from the
   * terminal but leaves its tab the active one. The terminal used last is
   * still the one the user works in: Clear, Close and Find are offered for
   * it and act on it. From a note, or for a terminal other than the one used
   * last, they are not.
   */
  describe("from a palette opened away from the terminal", () => {
    // The leaf Obsidian made active last, which `getActiveViewOfType` reads.
    let active: WorkspaceLeaf | null = null;
    afterEach(() => {
      document.body.replaceChildren();
      platform.windows = false;
      active = null;
    });

    function activate(context: TerminalPlugin, leaf: WorkspaceLeaf): void {
      active = leaf;
      context.app.workspace.setActiveLeaf(leaf);
    }

    const ACTING = [
      "clear-terminal",
      "close-terminal",
      "find-in-terminal",
    ] as const;

    function loadCommands(overrides: Partial<Settings> = {}) {
      listenForFocus();
      const { context, workspace } = makeTerminalContext(overrides);
      const addCommand = vi.fn<TerminalPlugin["addCommand"]>(
        (command) => command,
      );
      Object.assign(context, {
        addCommand,
        register: vi.fn(),
        registerEvent: vi.fn(),
        registerView: vi.fn(),
      });
      vi.spyOn(library, "newHotkeyListener").mockReturnValue(vi.fn());
      vi.spyOn(TerminalView["focusedScope"], "register").mockImplementation(
        vi.fn(),
      );
      // Obsidian answers from the active leaf; the mock answers null always.
      vi.spyOn(workspace, "getActiveViewOfType").mockImplementation((type) => {
        const view: unknown = active?.view;
        return view instanceof type ? view : null;
      });
      TerminalView.load(context);
      const command = (id: string) => {
        const found = addCommand.mock.calls
          .map(([registered]) => registered)
          .find((registered) => registered.id === id);
        if (!found?.checkCallback) throw new Error(`No command ${id}`);
        return found.checkCallback;
      };
      return { command, context, workspace };
    }

    async function openTerminal(
      context: TerminalPlugin,
      into: Document = document,
    ) {
      const { leaf, view } = makeTerminalLeaf(context);
      // `onOpen` makes the view the last focused terminal.
      await view["onOpen"]();
      const clear = vi.fn(),
        detach = vi.fn(),
        startFind = vi.fn(),
        textarea = into.createElement("textarea");
      Object.assign(leaf, { detach });
      // `startFind` is protected, so `vi.spyOn` cannot name it.
      view["startFind"] = startFind;
      const { emulator } = makeEmulator();
      Object.assign(emulator.terminal, { clear });
      view["emulator"] = emulator;
      view.contentEl.append(textarea);
      into.body.append(view.contentEl);
      return {
        clear,
        detach,
        leaf,
        startFind,
        view,
        // How many times Clear, Close or Find reached this terminal.
        acted(): number {
          return (
            clear.mock.calls.length +
            detach.mock.calls.length +
            startFind.mock.calls.length
          );
        },
        // Typing in a terminal focuses it and makes its leaf the active one.
        use(): void {
          textarea.focus();
          activate(context, leaf);
        },
      };
    }

    function openPalette(): HTMLInputElement {
      const palette = document.createElement("div");
      palette.className = "modal-container";
      const input = document.createElement("input");
      palette.append(input);
      document.body.append(palette);
      input.focus();
      return input;
    }

    function clickIntoNote(context: TerminalPlugin): void {
      const note = new WorkspaceLeaf(),
        editor = document.createElement("textarea");
      document.body.append(editor);
      editor.focus();
      activate(context, note);
    }

    /*
     * The mock's `registerDomEvent` drops the listener. Obsidian keeps it, and
     * the view's `focusin` listener is what records a use of the terminal, so
     * `loadCommands` calls this before any terminal opens.
     */
    function listenForFocus(): void {
      vi.spyOn(TerminalView.prototype, "registerDomEvent").mockImplementation(
        (
          el: Document | HTMLElement | Window,
          type: string,
          callback: (this: HTMLElement, event: Event) => unknown,
          options?: AddEventListenerOptions | boolean,
        ) => {
          el.addEventListener(type, callback, options);
        },
      );
    }

    it.each(ACTING)(
      "offers %s for the terminal used last while its tab is active",
      async (id) => {
        const { command, context } = loadCommands();
        const terminal = await openTerminal(context);
        terminal.use();
        openPalette();
        expect(terminal.view["isFocused"]).toBe(false);

        expect(command(id)(true)).toBe(true);
      },
    );

    it("clears, closes and finds in the terminal used last when chosen", async () => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      openPalette();

      command("clear-terminal")(false);
      command("find-in-terminal")(false);
      command("close-terminal")(false);

      expect(terminal.clear).toHaveBeenCalledOnce();
      expect(terminal.startFind).toHaveBeenCalledOnce();
      expect(terminal.detach).toHaveBeenCalledOnce();
    });

    it.each([
      { windows: false, interceptKeysWhenFocused: true },
      { windows: false, interceptKeysWhenFocused: false },
      { windows: true, interceptKeysWhenFocused: true },
      { windows: true, interceptKeysWhenFocused: false },
    ])(
      "clears from the palette on Windows: $windows, intercepting keys: $interceptKeysWhenFocused",
      async ({ windows, interceptKeysWhenFocused }) => {
        platform.windows = windows;
        const { command, context } = loadCommands({ interceptKeysWhenFocused });
        const terminal = await openTerminal(context);
        terminal.use();
        openPalette();

        expect(command("clear-terminal")(true)).toBe(true);
        command("clear-terminal")(false);
        expect(terminal.clear).toHaveBeenCalledOnce();
      },
    );

    it("offers them in a palette opened by a key from the focused terminal", async () => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      // The palette takes the keyboard while it lists the commands...
      const input = openPalette();
      for (const id of ACTING) expect(command(id)(true)).toBe(true);
      // ...and gives it back to the terminal when it closes.
      input.blur();
      terminal.use();
      command("clear-terminal")(false);

      expect(terminal.clear).toHaveBeenCalledOnce();
    });

    it("runs the Clear hotkey while the terminal's tab is active and nothing has the keyboard", async () => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      // A ribbon click and Escape leave the keyboard on the page itself.
      openPalette().blur();
      expect(document.activeElement).toBe(document.body);

      command("clear-terminal")(false);

      expect(terminal.clear).toHaveBeenCalledOnce();
    });

    it("offers them for a terminal restored as the active tab before anyone typed in it", async () => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      // The layout comes back with this tab active and nothing focused.
      activate(context, terminal.leaf);
      openPalette();

      for (const id of ACTING) expect(command(id)(true)).toBe(true);
      command("clear-terminal")(false);
      expect(terminal.clear).toHaveBeenCalledOnce();
    });

    it("clears the terminal that Toggle focus left as the active tab with no other tab to go back to", async () => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      TerminalView["lastActiveOtherLeaf"] = null;

      command("toggle-focus-on-last-terminal")(false);
      expect(terminal.view["isFocused"]).toBe(false);
      expect(command("unfocus-terminal")(true)).toBe(false);

      command("clear-terminal")(false);
      expect(terminal.clear).toHaveBeenCalledOnce();
    });

    it.each(ACTING)("neither offers nor runs %s from a note", async (id) => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      clickIntoNote(context);

      expect(command(id)(true)).toBe(false);
      command(id)(false);
      expect(terminal.acted()).toBe(0);
    });

    it.each(ACTING)(
      "neither offers nor runs %s from a palette opened over a note",
      async (id) => {
        const { command, context } = loadCommands();
        const terminal = await openTerminal(context);
        terminal.use();
        clickIntoNote(context);
        openPalette();

        expect(command(id)(true)).toBe(false);
        command(id)(false);
        expect(terminal.acted()).toBe(0);
      },
    );

    it("keeps Unfocus terminal to a terminal that has the keyboard", async () => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      expect(command("unfocus-terminal")(true)).toBe(true);
      openPalette();
      expect(command("unfocus-terminal")(true)).toBe(false);
      openPalette().blur();
      expect(command("unfocus-terminal")(true)).toBe(false);
    });

    it.each([
      "focus-on-last-terminal",
      "toggle-focus-on-last-terminal",
      "rename-terminal",
    ])("still offers %s from the palette", async (id) => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      openPalette();

      expect(command(id)(true)).toBe(true);
    });

    it("offers nothing while no terminal was opened in this session", async () => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      TerminalView["lastFocusTimes"].clear();
      openPalette();

      for (const id of ACTING) {
        expect(command(id)(true)).toBe(false);
        command(id)(false);
      }
      expect(terminal.acted()).toBe(0);
    });

    it("does not act on another terminal than the one used last", async () => {
      const { command, context } = loadCommands();
      const shown = await openTerminal(context),
        used = await openTerminal(context);
      used.use();
      // A click on a tab header makes a leaf active without focusing it.
      activate(context, shown.leaf);
      openPalette();

      for (const id of ACTING) {
        expect(command(id)(true)).toBe(false);
        command(id)(false);
      }
      expect(shown.acted() + used.acted()).toBe(0);
    });

    it("offers them for the terminal in use after another one opened behind it", async () => {
      const { command, context } = loadCommands();
      const inUse = await openTerminal(context);
      inUse.use();
      // Opened in another split with neither the keyboard nor the active tab,
      // as with Focus on new instance off.
      const behind = await openTerminal(context);
      openPalette();

      for (const id of ACTING) expect(command(id)(true)).toBe(true);
      command("clear-terminal")(false);
      expect(inUse.clear).toHaveBeenCalledOnce();
      expect(behind.acted()).toBe(0);
    });

    it("clears the terminal that has the keyboard after another one opened behind it", async () => {
      const { command, context } = loadCommands();
      const inUse = await openTerminal(context);
      inUse.use();
      const behind = await openTerminal(context);
      expect(inUse.view["isLookedAt"]).toBe(true);

      // Its hotkey, as the focused terminal's scope runs it.
      command("clear-terminal")(false);
      expect(inUse.clear).toHaveBeenCalledOnce();
      expect(behind.acted()).toBe(0);
    });

    it("follows the terminal used last when the clock went back between two uses", async () => {
      const { command, context } = loadCommands();
      const earlier = await openTerminal(context),
        later = await openTerminal(context);
      earlier.use();
      // The system clock is set back, by hand or by a time sync.
      let now = Date.now() - 60_000;
      vi.spyOn(Date, "now").mockImplementation(() => ++now);
      later.use();
      openPalette();

      for (const id of ACTING) expect(command(id)(true)).toBe(true);
      command("clear-terminal")(false);
      expect(later.clear).toHaveBeenCalledOnce();
      expect(earlier.acted()).toBe(0);
    });

    it("does not act on a closed terminal whose leaf is still the active one", async () => {
      const { command, context } = loadCommands();
      const older = await openTerminal(context),
        closed = await openTerminal(context);
      older.use();
      closed.use();
      openPalette();
      closed.view.unload();
      expect(TerminalView["lastFocusTimes"].has(closed.view)).toBe(false);

      for (const id of ACTING) {
        expect(command(id)(true)).toBe(false);
        command(id)(false);
      }
      expect(older.acted() + closed.acted()).toBe(0);
    });

    it("moves on to the terminal used before once the one used last closes and its tab takes over", async () => {
      const { command, context } = loadCommands();
      const older = await openTerminal(context),
        closed = await openTerminal(context);
      older.use();
      closed.use();
      openPalette();
      closed.view.unload();
      // Obsidian shows the neighbour tab; the keyboard stays outside every leaf.
      activate(context, older.leaf);

      for (const id of ACTING) expect(command(id)(true)).toBe(true);
      command("clear-terminal")(false);
      expect(older.clear).toHaveBeenCalledOnce();
      expect(closed.acted()).toBe(0);
    });

    it("acts on the terminal typed in last, not on the one opened last", async () => {
      const { command, context } = loadCommands();
      const typedIn = await openTerminal(context),
        openedLast = await openTerminal(context);
      openedLast.use();
      typedIn.use();
      openPalette();

      for (const id of ACTING) expect(command(id)(true)).toBe(true);
      command("clear-terminal")(false);
      expect(typedIn.clear).toHaveBeenCalledOnce();
      expect(openedLast.acted()).toBe(0);
    });

    it("needs the keyboard in the terminal when another kind of view is active", async () => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      // A sidebar view, such as the file explorer, became the active leaf.
      activate(context, new WorkspaceLeaf());
      expect(command("clear-terminal")(true)).toBe(true);
      openPalette();
      expect(command("clear-terminal")(true)).toBe(false);
    });

    it("acts on the terminal that has the keyboard when another kind of view is active", async () => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      activate(context, new WorkspaceLeaf());

      command("clear-terminal")(false);
      command("find-in-terminal")(false);
      command("close-terminal")(false);
      expect(terminal.acted()).toBe(3);
    });

    it("does not throw when the terminal used last has no emulator", async () => {
      const { command, context } = loadCommands();
      const terminal = await openTerminal(context);
      terminal.use();
      terminal.view["emulator"] = null;
      openPalette();

      expect(() => command("clear-terminal")(false)).not.toThrow();
    });

    describe("in a pop-out window", () => {
      function popOut(): Document {
        const popout = document.implementation.createHTMLDocument("pop-out");
        // The window in front is the main one.
        vi.spyOn(popout, "hasFocus").mockReturnValue(false);
        return popout;
      }

      it("restores the note selection after renaming the last focused pop-out terminal", async () => {
        const { command, context } = loadCommands();
        const terminal = await openTerminal(context, popOut());
        terminal.use();
        clickIntoNote(context);
        expect(terminal.view["isFocused"]).toBe(true);
        const opened = vi.spyOn(Modal.prototype, "open");
        expect(command("rename-terminal")(false)).toBe(true);
        const modal = opened.mock.contexts[0];
        if (!(modal instanceof Modal)) throw new Error("Missing rename dialog");
        expect(modal.shouldRestoreSelection).toBe(true);
      });

      // Obsidian moves the active leaf into a window when it gets the focus, so
      // a click on the main window's ribbon does not reach this state.
      it("follows the active tab across windows", async () => {
        const { command, context } = loadCommands();
        const terminal = await openTerminal(context, popOut());
        terminal.use();
        openPalette();

        for (const id of ACTING) expect(command(id)(true)).toBe(true);
        command("clear-terminal")(false);
        expect(terminal.clear).toHaveBeenCalledOnce();
      });

      it.each(ACTING)(
        "neither offers nor runs %s from a note in the main window",
        async (id) => {
          const { command, context } = loadCommands();
          const terminal = await openTerminal(context, popOut());
          terminal.use();
          clickIntoNote(context);
          // The pop-out still remembers its focused element.
          expect(terminal.view["isFocused"]).toBe(true);

          expect(command(id)(true)).toBe(false);
          command(id)(false);
          expect(terminal.acted()).toBe(0);
        },
      );

      it("toggles the focus to it from a note in the main window", async () => {
        const { command, context } = loadCommands();
        const terminal = await openTerminal(context, popOut());
        terminal.use();
        clickIntoNote(context);
        // `focus` and `unfocus` are protected, so `vi.spyOn` cannot name them.
        const focus = vi.fn(),
          unfocus = vi.fn();
        terminal.view["focus"] = focus;
        terminal.view["unfocus"] = unfocus;

        command("toggle-focus-on-last-terminal")(false);
        expect({
          focus: focus.mock.calls.length,
          unfocus: unfocus.mock.calls.length,
        }).toEqual({ focus: 1, unfocus: 0 });
      });

      it("offers Focus on last terminal, not Unfocus terminal, from a note in the main window", async () => {
        const { command, context } = loadCommands();
        const terminal = await openTerminal(context, popOut());
        terminal.use();
        clickIntoNote(context);
        // The pop-out still remembers its focused element.
        expect(terminal.view["isFocused"]).toBe(true);

        expect(command("focus-on-last-terminal")(true)).toBe(true);
        expect(command("unfocus-terminal")(true)).toBe(false);
      });

      // `focus` and `unfocus` are protected, so `vi.spyOn` cannot name them.
      function watchFocus(view: TerminalView) {
        const focus = vi.fn(),
          unfocus = vi.fn();
        view["focus"] = focus;
        view["unfocus"] = unfocus;
        return () => ({
          focus: focus.mock.calls.length,
          unfocus: unfocus.mock.calls.length,
        });
      }

      it("unfocuses a pop-out terminal that has the keyboard in the window in front", async () => {
        const { command, context } = loadCommands();
        const popout = document.implementation.createHTMLDocument("pop-out"),
          terminal = await openTerminal(context, popout);
        terminal.use();
        // The pop-out is the window in front; the main one is behind it.
        vi.spyOn(document, "hasFocus").mockReturnValue(false);
        const calls = watchFocus(terminal.view);

        expect(command("unfocus-terminal")(true)).toBe(true);
        expect(command("focus-on-last-terminal")(true)).toBe(false);
        expect(command("rename-terminal")(true)).toBe(true);
        command("toggle-focus-on-last-terminal")(false);
        expect(calls()).toEqual({ focus: 0, unfocus: 1 });
      });

      it("toggles the focus to a main-window terminal from a note in a pop-out window", async () => {
        const { command, context } = loadCommands();
        const terminal = await openTerminal(context);
        terminal.use();
        // The pop-out comes to the front, and a note in it takes the keyboard.
        const popout = document.implementation.createHTMLDocument("pop-out"),
          editor = popout.createElement("textarea");
        popout.body.append(editor);
        editor.focus();
        vi.spyOn(document, "hasFocus").mockReturnValue(false);
        activate(context, new WorkspaceLeaf());
        // The main window still remembers its focused element.
        expect(terminal.view["isFocused"]).toBe(true);
        const calls = watchFocus(terminal.view);

        expect(command("focus-on-last-terminal")(true)).toBe(true);
        expect(command("unfocus-terminal")(true)).toBe(false);
        expect(command("rename-terminal")(true)).toBe(true);
        command("toggle-focus-on-last-terminal")(false);
        expect(calls()).toEqual({ focus: 1, unfocus: 0 });
      });

      it("toggles the focus to the pop-out terminal used last, not to a main-window one used before", async () => {
        const { command, context } = loadCommands();
        const before = await openTerminal(context),
          last = await openTerminal(context, popOut());
        before.use();
        last.use();
        clickIntoNote(context);
        const beforeCalls = watchFocus(before.view),
          lastCalls = watchFocus(last.view);

        command("toggle-focus-on-last-terminal")(false);
        command("focus-on-last-terminal")(false);

        expect({ before: beforeCalls(), last: lastCalls() }).toEqual({
          before: { focus: 0, unfocus: 0 },
          last: { focus: 2, unfocus: 0 },
        });
      });

      it.each(ACTING)(
        "neither offers nor runs %s for a main-window terminal from a note in a pop-out window",
        async (id) => {
          const { command, context } = loadCommands();
          const terminal = await openTerminal(context);
          terminal.use();
          // The pop-out comes to the front, and a note in it takes the keyboard.
          const popout = document.implementation.createHTMLDocument("pop-out"),
            editor = popout.createElement("textarea");
          popout.body.append(editor);
          editor.focus();
          vi.spyOn(document, "hasFocus").mockReturnValue(false);
          activate(context, new WorkspaceLeaf());
          // The main window still remembers its focused element.
          expect(terminal.view["isFocused"]).toBe(true);

          expect(command(id)(true)).toBe(false);
          command(id)(false);
          expect(terminal.acted()).toBe(0);
        },
      );

      it("offers and runs them from a palette in the pop-out window over its terminal", async () => {
        const { command, context } = loadCommands();
        const popout = document.implementation.createHTMLDocument("pop-out"),
          terminal = await openTerminal(context, popout);
        terminal.use();
        // The pop-out is the window in front, and its palette has the keyboard.
        vi.spyOn(document, "hasFocus").mockReturnValue(false);
        const input = popout.createElement("input");
        popout.body.append(input);
        input.focus();
        expect(terminal.view["isFocused"]).toBe(false);

        for (const id of ACTING) expect(command(id)(true)).toBe(true);
        command("clear-terminal")(false);
        command("find-in-terminal")(false);
        command("close-terminal")(false);
        expect(terminal.acted()).toBe(3);
      });

      it("reaches neither terminal from the tab of a main-window terminal while a pop-out terminal was used last", async () => {
        const { command, context } = loadCommands();
        const shown = await openTerminal(context),
          used = await openTerminal(context, popOut());
        used.use();
        // A click on a tab header in the main window makes its leaf active.
        activate(context, shown.leaf);
        expect(used.view["isFocused"]).toBe(true);

        for (const id of ACTING) {
          expect(command(id)(true)).toBe(false);
          command(id)(false);
        }
        expect(shown.acted() + used.acted()).toBe(0);
      });

      it("follows the keyboard in the pop-out window in front when another kind of view is active", async () => {
        const { command, context } = loadCommands();
        const popout = document.implementation.createHTMLDocument("pop-out"),
          terminal = await openTerminal(context, popout);
        terminal.use();
        // The main window is behind it, and a sidebar view is the active leaf.
        vi.spyOn(document, "hasFocus").mockReturnValue(false);
        activate(context, new WorkspaceLeaf());

        command("clear-terminal")(false);
        expect(terminal.clear).toHaveBeenCalledOnce();
      });
    });
  });
});

describe("TerminalView.spawn", () => {
  describe.each([true, false])("with focus=%s", (focus) => {
    it.each(Settings.NEW_INSTANCE_BEHAVIORS)(
      "reveals the allocated terminal for %s regardless of focus intent",
      async (newInstanceBehavior) => {
        const { context, workspace, reveal, activate, allocate } =
          makeTerminalContext({
            createInstanceNearExistingOnes: false,
            newInstanceBehavior,
          });
        const main = makeTerminalLeaf(context);
        const left = makeTerminalLeaf(context);
        const right = makeTerminalLeaf(context);
        const target = newInstanceBehavior.startsWith("newLeft")
          ? left
          : newInstanceBehavior.startsWith("newRight")
            ? right
            : main;
        allocate.mockReturnValue(main.leaf);
        vi.spyOn(workspace, "getLeftLeaf").mockReturnValue(left.leaf);
        vi.spyOn(workspace, "getRightLeaf").mockReturnValue(right.leaf);
        vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([target.leaf]);

        await TerminalView.spawn(context, {
          ...TerminalView.State.DEFAULT,
          focus,
        });

        expect(target.setViewState).toHaveBeenCalledOnce();
        expect(reveal).toHaveBeenCalledExactlyOnceWith(target.leaf);
        expect(activate.mock.calls).toEqual(
          focus ? [[target.leaf, { focus: true }]] : [],
        );
      },
    );

    it("uses state.focus when the setting disagrees", async () => {
      const { context, workspace, reveal, activate } = makeTerminalContext({
        focusOnNewInstance: !focus,
      });
      const { leaf } = makeTerminalLeaf(context);
      vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);

      await TerminalView.spawn(
        context,
        { ...TerminalView.State.DEFAULT, focus },
        leaf,
      );

      expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
      expect(activate.mock.calls).toEqual(
        focus ? [[leaf, { focus: true }]] : [],
      );
    });
  });

  it("waits for setViewState before revealing and for reveal before activating", async () => {
    const { context, workspace, reveal, activate } = makeTerminalContext();
    const { leaf, setViewState } = makeTerminalLeaf(context);
    const stateReady = deferred();
    const revealed = deferred();
    const state = { ...TerminalView.State.DEFAULT, focus: true };
    setViewState.mockReturnValue(stateReady.promise);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);
    reveal.mockReturnValue(revealed.promise);

    const opening = TerminalView.spawn(context, state, leaf);
    // setState can consume the caller's focus intent before its promise settles.
    state.focus = false;
    expect(setViewState).toHaveBeenCalledOnce();
    expect(reveal).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();

    stateReady.resolve(undefined);
    await stateReady.promise;
    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(activate).not.toHaveBeenCalled();

    revealed.resolve(undefined);
    await opening;
    expect(activate).toHaveBeenCalledExactlyOnceWith(leaf, { focus: true });
  });

  it("reveals without requesting keyboard focus when state.focus is false", async () => {
    const { context, workspace, reveal, activate } = makeTerminalContext();
    const { leaf, setViewState } = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);

    await TerminalView.spawn(
      context,
      { ...TerminalView.State.DEFAULT, focus: false },
      leaf,
    );

    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(activate).not.toHaveBeenCalled();
    expect(setViewState.mock.calls[0]?.[0]).not.toHaveProperty("active");
  });

  it("activates the revealed terminal without focus when it replaced the active tab", async () => {
    const { context, workspace, activate } = makeTerminalContext();
    const { leaf } = makeTerminalLeaf(context);
    const active = makeTerminalLeaf(context);
    const parent = {};
    Object.assign(leaf, { parent });
    Object.assign(active.leaf, { parent });
    Object.assign(active.view, {
      containerEl: { offsetParent: null },
    });
    const getActiveViewOfType = vi
      .spyOn(workspace, "getActiveViewOfType")
      .mockReturnValue(active.view);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);

    await TerminalView.spawn(
      context,
      { ...TerminalView.State.DEFAULT, focus: false },
      leaf,
    );

    expect(activate.mock.calls).toEqual([[leaf]]);
    expect(getActiveViewOfType).toHaveBeenCalledExactlyOnceWith(View);
  });

  it("leaves the active leaf alone when its tab is still shown", async () => {
    const { context, workspace, reveal, activate } = makeTerminalContext();
    const { leaf } = makeTerminalLeaf(context);
    const active = makeTerminalLeaf(context);
    const parent = {};
    Object.assign(leaf, { parent });
    Object.assign(active.leaf, { parent });
    Object.assign(active.view, {
      containerEl: { offsetParent: document.body },
    });
    vi.spyOn(workspace, "getActiveViewOfType").mockReturnValue(active.view);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);

    await TerminalView.spawn(
      context,
      { ...TerminalView.State.DEFAULT, focus: false },
      leaf,
    );

    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(activate).not.toHaveBeenCalled();
  });

  it("leaves the active leaf alone when it is in another tab group", async () => {
    const { context, workspace, reveal, activate } = makeTerminalContext();
    const { leaf } = makeTerminalLeaf(context);
    const active = makeTerminalLeaf(context);
    Object.assign(leaf, { parent: {} });
    Object.assign(active.leaf, { parent: {} });
    Object.assign(active.view, {
      containerEl: { offsetParent: null },
    });
    vi.spyOn(workspace, "getActiveViewOfType").mockReturnValue(active.view);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);

    await TerminalView.spawn(
      context,
      { ...TerminalView.State.DEFAULT, focus: false },
      leaf,
    );

    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(activate).not.toHaveBeenCalled();
  });

  it("leaves the active leaf alone when no view is active", async () => {
    const { context, workspace, activate } = makeTerminalContext();
    const { leaf } = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getActiveViewOfType").mockReturnValue(null);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);

    await TerminalView.spawn(
      context,
      { ...TerminalView.State.DEFAULT, focus: false },
      leaf,
    );

    expect(activate).not.toHaveBeenCalled();
  });

  it("reveals an explicit destination without allocating another leaf", async () => {
    const { context, workspace, allocate, reveal } = makeTerminalContext();
    const { leaf } = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);
    const left = vi.spyOn(workspace, "getLeftLeaf");
    const right = vi.spyOn(workspace, "getRightLeaf");

    await TerminalView.spawn(context, TerminalView.State.DEFAULT, leaf);

    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(allocate).not.toHaveBeenCalled();
    expect(left).not.toHaveBeenCalled();
    expect(right).not.toHaveBeenCalled();
  });

  it("preserves collaborative state and the requested type without active", async () => {
    const { context, workspace, reveal } = makeTerminalContext();
    const { leaf, setViewState } = makeTerminalLeaf(context);
    const type = "terminal:custom-view";
    const state = {
      ...TerminalView.State.DEFAULT,
      cwd: "/workspace",
      profile: Settings.Profile.DEFAULTS.integrated,
      profileSourceId: "shell",
      userTitle: "Build",
      focus: true,
    };
    vi.spyOn(workspace, "getLeavesOfType").mockImplementation(
      (requestedType) => (requestedType === type ? [leaf] : []),
    );

    await TerminalView.spawn(context, state, leaf, type);

    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    const request = setViewState.mock.calls[0]?.[0];
    expect(request).toEqual({
      state: { [TerminalView.type.namespaced(context)]: state },
      type,
    });
    expect(
      readStateCollaboratively(
        TerminalView.type.namespaced(context),
        request?.state,
      ),
    ).toBe(state);
    expect(request).not.toHaveProperty("active");
  });

  it("propagates reveal failure without activating or recording the open", async () => {
    const { context, workspace, next, reveal, activate } = makeTerminalContext({
      createInstanceNearExistingOnes: true,
    });
    const used = makeTerminalLeaf(context);
    const failed = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([
      used.leaf,
      failed.leaf,
    ]);
    await TerminalView.spawn(context, TerminalView.State.DEFAULT, used.leaf);
    const failure = new Error("reveal failed");
    reveal.mockRejectedValueOnce(failure);

    await expect(
      TerminalView.spawn(
        context,
        { ...TerminalView.State.DEFAULT, focus: true },
        failed.leaf,
      ),
    ).rejects.toBe(failure);

    expect(TerminalView.getLeaf(context)).toBe(next);
    expect(activate).toHaveBeenCalledExactlyOnceWith(used.leaf);
  });

  it("propagates setViewState failure without revealing, activating, or recording the open", async () => {
    const { context, workspace, next, allocate, reveal, activate } =
      makeTerminalContext({
        createInstanceNearExistingOnes: true,
        newInstanceBehavior: "newWindow",
      });
    const { leaf, setViewState } = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);
    const failure = new Error("setViewState failed");
    setViewState.mockRejectedValueOnce(failure);

    await expect(
      TerminalView.spawn(
        context,
        { ...TerminalView.State.DEFAULT, focus: true },
        leaf,
      ),
    ).rejects.toBe(failure);

    expect(reveal).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(TerminalView.getLeaf(context)).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("window");
  });

  it("skips reveal when setViewState detached the terminal", async () => {
    const { context, workspace, reveal, activate } = makeTerminalContext();
    const { leaf, setViewState } = makeTerminalLeaf(context);
    const leaves = vi
      .spyOn(workspace, "getLeavesOfType")
      .mockReturnValue([leaf]);
    setViewState.mockImplementation(() => {
      leaves.mockReturnValue([]);
      return Promise.resolve();
    });

    await TerminalView.spawn(
      context,
      { ...TerminalView.State.DEFAULT, focus: true },
      leaf,
    );

    expect(reveal).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  it("skips reveal when setViewState leaves a non-terminal view", async () => {
    const { context, workspace, reveal, activate } = makeTerminalContext();
    const { leaf, setViewState } = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);
    setViewState.mockImplementation(() => {
      Object.assign(leaf, { view: {} });
      return Promise.resolve();
    });

    await TerminalView.spawn(
      context,
      { ...TerminalView.State.DEFAULT, focus: true },
      leaf,
    );

    expect(reveal).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  it("supports a void-returning revealLeaf", async () => {
    const { context, workspace, activate } = makeTerminalContext();
    const { leaf } = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);
    // Obsidian before 1.7.2 returned void from revealLeaf.
    const reveal = vi.fn<() => void>();
    Object.assign(workspace, { revealLeaf: reveal });

    await TerminalView.spawn(
      context,
      { ...TerminalView.State.DEFAULT, focus: true },
      leaf,
    );

    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(activate).toHaveBeenCalledExactlyOnceWith(leaf, { focus: true });
  });
});

describe("TerminalView.spawn of a profile that opens outside Obsidian", () => {
  const external = {
    ...Settings.Profile.DEFAULTS.external,
    executable: "/usr/bin/true",
    name: "Stand-in",
    platforms: { darwin: true, linux: true, win32: true },
  };

  afterEach(() => {
    platform.windows = false;
  });

  // Watches every way the workspace could make, move, pin or show a leaf.
  function bed(overrides: Partial<Settings> = {}) {
    const made = makeTerminalContext(overrides),
      { workspace } = made;
    return {
      ...made,
      left: vi.spyOn(workspace, "getLeftLeaf"),
      right: vi.spyOn(workspace, "getRightLeaf"),
      pin: vi.spyOn(WorkspaceLeaf.prototype, "setPinned"),
      notice: vi.spyOn(library, "notice2").mockImplementation(vi.fn()),
      report: vi.spyOn(library, "printError").mockImplementation(vi.fn()),
      open: vi.spyOn(profileProperties, "openProfile").mockResolvedValue(null),
    };
  }
  type Bed = ReturnType<typeof bed>;

  function opening(
    overrides: Partial<TerminalView.State> = {},
  ): TerminalView.State {
    return {
      ...TerminalView.State.DEFAULT,
      cwd: "/vault",
      profile: external,
      ...overrides,
    };
  }

  // The spies of `bed` that watch the leaves.
  function leafSpies({ allocate, left, right, activate, reveal, pin }: Bed) {
    return [allocate, left, right, activate, reveal, pin];
  }

  function expectNoLeaf(spies: Bed): void {
    for (const spy of leafSpies(spies)) expect(spy).not.toHaveBeenCalled();
  }

  // The opening notice names the program by this title.
  function expectNoticeTitle(spies: Bed, title: string): void {
    const { t } = spies.context.language.value;
    vi.mocked(t).mockClear();
    const [message] = spies.notice.mock.calls[0] ?? [];
    message?.();
    expect(t).toHaveBeenCalledExactlyOnceWith("notices.spawning-terminal", {
      interpolation: { escapeValue: false },
      title,
    });
  }

  // Two terminal tabs: "second" opened last, then the user went back to "first".
  async function twoTabs(spies: Bed) {
    const { context, workspace } = spies,
      first = makeTerminalLeaf(context),
      second = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([
      first.leaf,
      second.leaf,
    ]);
    await TerminalView.spawn(context, TerminalView.State.DEFAULT, second.leaf);
    await TerminalView.spawn(context, TerminalView.State.DEFAULT, first.leaf);
    for (const spy of leafSpies(spies)) spy.mockClear();
    return { first, second };
  }

  it.each(Settings.NEW_INSTANCE_BEHAVIORS)(
    "opens the program once and makes no leaf for %s",
    async (newInstanceBehavior) => {
      const spies = bed({
        createInstanceNearExistingOnes: false,
        newInstanceBehavior,
      });

      await TerminalView.spawn(spies.context, opening());

      expectNoLeaf(spies);
      expect(spies.open).toHaveBeenCalledExactlyOnceWith(
        spies.context,
        external,
        { cwd: "/vault" },
      );
    },
  );

  describe.each([false, true])("on Windows: %s", (windows) => {
    it("leaves the terminal used last in front and the one to open next to", async () => {
      platform.windows = windows;
      const spies = bed({ createInstanceNearExistingOnes: true }),
        { first } = await twoTabs(spies);

      await TerminalView.spawn(spies.context, opening());

      expectNoLeaf(spies);
      expect(spies.open).toHaveBeenCalledOnce();
      // The next terminal still opens next to "first", the one used last.
      TerminalView.getLeaf(spies.context);
      expect(spies.activate).toHaveBeenCalledExactlyOnceWith(first.leaf);
    });
  });

  it.each(["leftSplit", "rightSplit"] as const)(
    "makes no sidebar leaf when the terminal used last is in the %s",
    async (side) => {
      const spies = bed({ createInstanceNearExistingOnes: true }),
        { first } = await twoTabs(spies);
      Object.assign(first.leaf, { getRoot: () => spies.workspace[side] });

      await TerminalView.spawn(spies.context, opening());

      expectNoLeaf(spies);
      expect(spies.open).toHaveBeenCalledOnce();
    },
  );

  it("does not bring forward a pop-out window that holds the terminal used last", async () => {
    const spies = bed({ createInstanceNearExistingOnes: true }),
      { first } = await twoTabs(spies),
      popout = {};
    Object.assign(first.leaf, {
      getContainer: () => popout,
      getRoot: () => popout,
    });

    await TerminalView.spawn(spies.context, opening());

    expectNoLeaf(spies);
    expect(spies.open).toHaveBeenCalledOnce();
  });

  it("moves no focus when the opening asks for focus", async () => {
    const spies = bed({ focusOnNewInstance: true, pinNewInstance: true });

    await TerminalView.spawn(spies.context, opening({ focus: true }));

    expectNoLeaf(spies);
    expect(spies.open).toHaveBeenCalledOnce();
  });

  it.each([
    ["its name", { name: "Stand-in" }, "", "Stand-in"],
    ["its program without a name", { name: "" }, "", "true"],
    [
      "a Windows program without a name",
      { executable: "C:\\Windows\\System32\\cmd.exe", name: "" },
      "",
      "cmd",
    ],
    [
      "a macOS app without a name",
      {
        executable: "/System/Applications/Utilities/Terminal.app",
        name: "",
      },
      "",
      "Terminal",
    ],
    ["the title the user gave", { name: "Stand-in" }, "Build box", "Build box"],
    [
      "a name with markup, unescaped",
      { name: "Git & <Bash>" },
      "",
      "Git & <Bash>",
    ],
  ])(
    "names the program by %s in the opening notice",
    async (_, profile, userTitle, title) => {
      const spies = bed({ noticeTimeout: 7 });

      await TerminalView.spawn(
        spies.context,
        opening({ profile: { ...external, ...profile }, userTitle }),
      );

      expect(spies.notice).toHaveBeenCalledExactlyOnceWith(
        expect.any(Function),
        7,
        spies.context,
      );
      expectNoticeTitle(spies, title);
    },
  );

  it("shows the notice before the program starts", async () => {
    const spies = bed();

    await TerminalView.spawn(spies.context, opening());

    expect(spies.notice).toHaveBeenCalledBefore(spies.open);
  });

  it("settles once the program has started", async () => {
    const spies = bed(),
      started = deferred();
    spies.open.mockReturnValue(started.promise.then(() => null));
    let settled = false;

    const spawning = TerminalView.spawn(spies.context, opening()).then(() => {
      settled = true;
    });
    await tick();

    expect(spies.open).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    started.resolve(undefined);
    await spawning;
    expect(settled).toBe(true);
  });

  it.each([
    [null, undefined],
    ["/vault", "/vault"],
    ["C:\\Users\\Jane Doe\\Vault ü", "C:\\Users\\Jane Doe\\Vault ü"],
  ])("starts the program in %j", async (cwd, expected) => {
    const spies = bed();

    await TerminalView.spawn(spies.context, opening({ cwd }));

    expect(spies.open).toHaveBeenCalledExactlyOnceWith(
      spies.context,
      external,
      { cwd: expected },
    );
  });

  it.each([new Error("spawn /bin/sh ENOENT"), "not an error"])(
    "reports a failed start once and still settles: %s",
    async (failure) => {
      const spies = bed(),
        { t } = spies.context.language.value;
      spies.open.mockRejectedValue(failure);

      await expect(
        TerminalView.spawn(spies.context, opening()),
      ).resolves.toBeUndefined();
      await tick();

      expect(spies.report).toHaveBeenCalledOnce();
      const [error, message, context] = spies.report.mock.calls[0] ?? [];
      expect(error).toBeInstanceOf(Error);
      if (failure instanceof Error) expect(error).toBe(failure);
      expect(context).toBe(spies.context);
      vi.mocked(t).mockClear();
      message?.();
      expect(t).toHaveBeenCalledExactlyOnceWith(
        "errors.error-spawning-terminal",
      );
      expectNoLeaf(spies);
    },
  );

  // On its way to the program, 3.29.0 sent the profile through the state's
  // fix, which this path skips. Every external profile the settings can hold
  // must therefore come out of that fix as it went in.
  it("starts each external profile the settings can hold as they hold it", async () => {
    const spies = bed(),
      externalOf = (
        profiles: readonly Settings.Profile[],
      ): readonly Settings.Profile[] =>
        profiles.filter(({ type }) => type === "external"),
      held = (data: unknown): readonly Settings.Profile[] =>
        externalOf(Object.values(Settings.fix(data).value.profiles)),
      groups = [
        externalOf(Object.values(PROFILE_PRESETS)),
        // Saved by 3.28.0, and by 3.29.0 (its defaults, written and read back).
        held(released328),
        held(JSON.parse(JSON.stringify(Settings.DEFAULT))),
      ],
      profiles = groups.flat();
    for (const group of groups) expect(group).not.toHaveLength(0);

    for (const profile of profiles) {
      expect(
        TerminalView.State.fix({ ...TerminalView.State.DEFAULT, profile }).value
          .profile,
      ).toStrictEqual(profile);
      spawnTerminal(spies.context, profile, { cwd: "/vault" });
    }
    await tick();

    expect(spies.open.mock.calls.map(([, profile]) => profile)).toEqual(
      profiles,
    );
    expectNoLeaf(spies);
  });

  it("opens the program from a command without a leaf or a logged error", async () => {
    const spies = bed(),
      logged = vi.spyOn(self.console, "error").mockImplementation(vi.fn());
    spies.open.mockRejectedValue(new Error("no shell"));

    // The profile it came from is gone from the settings; the copy still opens.
    spawnTerminal(spies.context, external, {
      cwd: "/vault",
      profileSourceId: "deleted",
    });
    await tick();

    expect(spies.open).toHaveBeenCalledExactlyOnceWith(
      spies.context,
      external,
      { cwd: "/vault" },
    );
    expect(spies.report).toHaveBeenCalledOnce();
    expect(logged).not.toHaveBeenCalled();
    expectNoLeaf(spies);
  });

  it("opens the program the user picked in the edit dialog without a leaf", async () => {
    const spies = bed(),
      close = vi.fn(),
      confirmations: Promise<void>[] = [];
    vi.spyOn(EditTerminalModal.prototype, "open").mockImplementation(function (
      this: EditTerminalModal,
    ) {
      // The user switches the dialog to the external profile and confirms.
      Object.assign(this["state"], { profile: external });
      confirmations.push(this["confirm"](close));
    });

    spawnTerminal(spies.context, Settings.Profile.DEFAULTS.integrated, {
      cwd: "/vault",
      edit: true,
    });
    await Promise.all(confirmations);

    expect(spies.open).toHaveBeenCalledExactlyOnceWith(
      spies.context,
      external,
      { cwd: "/vault" },
    );
    expect(close).toHaveBeenCalledOnce();
    expectNoLeaf(spies);
  });

  it("still puts the program's state into a leaf the caller gives", async () => {
    const spies = bed(),
      { leaf, setViewState } = makeTerminalLeaf(spies.context),
      type = TerminalView.type.namespaced(spies.context),
      state = opening(),
      leaves = vi
        .spyOn(spies.workspace, "getLeavesOfType")
        .mockReturnValue([leaf]);
    // The view opens the program and closes its tab while the state is set.
    setViewState.mockImplementation(() => {
      leaves.mockReturnValue([]);
      return Promise.resolve();
    });

    await TerminalView.spawn(spies.context, state, leaf, type);

    expect(setViewState).toHaveBeenCalledExactlyOnceWith({
      state: { [type]: state },
      type,
    });
    expect(spies.open).not.toHaveBeenCalled();
    expectNoLeaf(spies);
  });

  it.each(["", "developerConsole", "integrated", "invalid"] as const)(
    "still opens a %j profile in a new leaf",
    async (profileType) => {
      const spies = bed({
          createInstanceNearExistingOnes: false,
          newInstanceBehavior: "newTab",
        }),
        setViewState = vi.spyOn(spies.next, "setViewState");

      await TerminalView.spawn(
        spies.context,
        opening({ profile: Settings.Profile.DEFAULTS[profileType] }),
      );

      expect(spies.allocate).toHaveBeenCalledExactlyOnceWith("tab");
      expect(setViewState).toHaveBeenCalledOnce();
      expect(spies.open).not.toHaveBeenCalled();
    },
  );

  it("opens a profile of a type it does not know in a new leaf, as 3.29.0 did", async () => {
    const spies = bed({
        createInstanceNearExistingOnes: false,
        newInstanceBehavior: "newTab",
      }),
      setViewState = vi.spyOn(spies.next, "setViewState"),
      // A state that did not come through the settings' fix, for example from
      // another plugin; the leaf's own fix turns it into an invalid profile.
      unknownType = {
        ...external,
        type: "externalTerminal",
      } as unknown as Settings.Profile;

    await expect(
      TerminalView.spawn(spies.context, opening({ profile: unknownType })),
    ).resolves.toBeUndefined();

    expect(spies.allocate).toHaveBeenCalledExactlyOnceWith("tab");
    expect(setViewState).toHaveBeenCalledOnce();
    expect(spies.open).not.toHaveBeenCalled();
  });

  it("opens two programs for two runs, also at once", async () => {
    const spies = bed();

    await Promise.all([
      TerminalView.spawn(spies.context, opening()),
      TerminalView.spawn(spies.context, opening({ cwd: "/other" })),
    ]);
    await TerminalView.spawn(spies.context, opening());

    expect(spies.open.mock.calls.map(([, , options]) => options)).toEqual([
      { cwd: "/vault" },
      { cwd: "/other" },
      { cwd: "/vault" },
    ]);
    expect(spies.notice).toHaveBeenCalledTimes(3);
    expectNoLeaf(spies);
  });

  describe("a tab restored with the program's state", () => {
    function restore(spies: Bed, state: TerminalView.State) {
      const leaf = new WorkspaceLeaf(),
        detach = vi.fn(),
        view = new TerminalView(spies.context, leaf);
      Object.assign(leaf, { detach });
      view.app = spies.context.app;
      Object.defineProperty(view, "state", { value: state });
      return { detach, view };
    }

    it("opens the program once and closes the tab", async () => {
      const spies = bed(),
        { detach, view } = restore(spies, opening({ userTitle: "Restored" }));

      view["startEmulator"](false);
      await tick();

      expect(spies.open).toHaveBeenCalledExactlyOnceWith(
        spies.context,
        external,
        { cwd: "/vault" },
      );
      expect(detach).toHaveBeenCalledOnce();
      expect(view.contentEl.childElementCount).toBe(0);
      expectNoticeTitle(spies, "Restored");
    });

    it("reports a failed start once and still closes the tab", async () => {
      const spies = bed(),
        { detach, view } = restore(spies, opening());
      spies.open.mockRejectedValue(new Error("no shell"));

      view["startEmulator"](false);
      await tick();

      expect(spies.report).toHaveBeenCalledOnce();
      expect(detach).toHaveBeenCalledOnce();
    });
  });

  describe("the tab title of a terminal", () => {
    interface Shown {
      readonly profile: Settings.Profile;
      readonly userTitle?: string;
      readonly rawTitle?: string;
    }

    function titleOf({
      profile,
      userTitle = "",
      rawTitle = "",
    }: Shown): string {
      const { context } = makeTerminalContext({
          showTerminalTabPrefix: false,
        }),
        view = new TerminalView(context, new WorkspaceLeaf());
      Object.defineProperty(view, "state", {
        value: { ...TerminalView.State.DEFAULT, profile, userTitle },
      });
      Object.defineProperty(view, "rawTitle", { value: rawTitle });
      return view.getDisplayText();
    }

    it.each<readonly [string, Shown, string]>([
      [
        "the profile's name",
        { profile: { ...external, name: "Stand-in" } },
        "Stand-in",
      ],
      [
        "the program's base name",
        {
          profile: {
            ...Settings.Profile.DEFAULTS.integrated,
            executable: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
            name: "",
          },
        },
        "pwsh",
      ],
      [
        "the type for a profile without a program",
        { profile: Settings.Profile.DEFAULTS.developerConsole },
        "components.terminal.name.profile-type",
      ],
      [
        "the program's own title",
        {
          profile: { ...external, name: "Stand-in" },
          rawTitle: "vim notes.md",
        },
        "vim notes.md",
      ],
      [
        "the user's title over the program's",
        {
          profile: { ...external, name: "Stand-in" },
          rawTitle: "vim notes.md",
          userTitle: "Build box",
        },
        "Build box",
      ],
    ])("is %s", (_, shown, expected) => {
      expect(titleOf(shown)).toBe(expected);
    });
  });
});

describe("closing the tab of a program that opens outside Obsidian", () => {
  const external = {
    ...Settings.Profile.DEFAULTS.external,
    executable: "/usr/bin/true",
  };

  // A terminal that runs an integrated shell; its pane menu's Edit switches it
  // to the external profile, or to the profile given, and confirms, as many
  // times as given before the first confirmation is done.
  function editToExternal(profile: Settings.Profile = external, confirms = 1) {
    const { context, workspace } = makeTerminalContext(),
      { leaf, view, setViewState } = makeTerminalLeaf(context),
      type = TerminalView.type.namespaced(context),
      // What Obsidian keeps for Undo close tab: the view's state at the close.
      closed: unknown[] = [],
      close = vi.fn(),
      confirmations: Promise<void>[] = [];
    vi.spyOn(library, "notice2").mockImplementation(vi.fn());
    const report = vi.spyOn(library, "printError").mockImplementation(vi.fn()),
      open = vi.spyOn(profileProperties, "openProfile").mockResolvedValue(null),
      leaves = vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]),
      // A local, so that the assertions need no unbound method.
      detach = vi.fn(() => {
        closed.push(readStateCollaboratively(type, view.getState()));
        leaves.mockReturnValue([]);
      });
    Object.assign(workspace, { requestUpdateLayout: vi.fn() });
    Object.assign(leaf, { detach, updateHeader: vi.fn() });
    // Obsidian hands a state of the leaf's own view type to that view.
    setViewState.mockImplementation(async ({ state }) =>
      view.setState(state, { history: false }),
    );
    view["state"] = {
      ...TerminalView.State.DEFAULT,
      cwd: "/vault",
      profile: Settings.Profile.DEFAULTS.integrated,
    };
    vi.spyOn(EditTerminalModal.prototype, "open").mockImplementation(function (
      this: EditTerminalModal,
    ) {
      Object.assign(this["state"], { profile });
      for (let count = 0; count < confirms; ++count) {
        confirmations.push(this["confirm"](close));
      }
    });
    return {
      close,
      closed,
      context,
      detach,
      open,
      report,
      setViewState,
      async edit(): Promise<void> {
        terminalPaneActions(view).get("components.terminal.menus.edit")?.();
        await Promise.all(confirmations);
        await tick();
      },
    };
  }

  // The tab closed once, after the program was started, with the shell's own
  // state: Undo close tab brings the shell back and starts no program.
  function expectClosedWithShell({
    closed,
    detach,
    open,
  }: ReturnType<typeof editToExternal>): void {
    expect(detach).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledBefore(detach);
    expect(closed).toEqual([
      expect.objectContaining({
        cwd: "/vault",
        profile: expect.objectContaining({ type: "integrated" }) as unknown,
      }),
    ]);
  }

  it("leaves no closed tab that starts the program again after the pane menu's Edit", async () => {
    const edited = editToExternal();

    await edited.edit();

    expect(edited.open).toHaveBeenCalledExactlyOnceWith(
      edited.context,
      external,
      { cwd: "/vault" },
    );
    expect(edited.close).toHaveBeenCalledOnce();
    expectClosedWithShell(edited);
  });

  it("starts the program once when the dialog is confirmed again while it starts", async () => {
    // A double click on the confirm button, or Enter pressed twice.
    const edited = editToExternal(external, 2);

    await edited.edit();

    expect({
      close: edited.close.mock.calls.length,
      open: edited.open.mock.calls.length,
    }).toEqual({ close: 1, open: 1 });
    expectClosedWithShell(edited);
  });

  it("switches the tab to an integrated profile once when the dialog is confirmed again", async () => {
    const edited = editToExternal(
      { ...Settings.Profile.DEFAULTS.integrated, name: "Second shell" },
      2,
    );

    await edited.edit();

    expect({
      close: edited.close.mock.calls.length,
      setViewState: edited.setViewState.mock.calls.length,
    }).toEqual({ close: 1, setViewState: 1 });
    expect(edited.open).not.toHaveBeenCalled();
    expect(edited.detach).not.toHaveBeenCalled();
  });

  it("closes the edited terminal with its own state when the program fails to start", async () => {
    const edited = editToExternal();
    edited.open.mockRejectedValue(new Error("spawn /bin/sh ENOENT"));

    await edited.edit();

    expect(edited.report).toHaveBeenCalledOnce();
    expect(edited.close).toHaveBeenCalledOnce();
    expectClosedWithShell(edited);
  });

  it("hands a profile of a type it does not know to the edited tab, as 3.29.0 did", async () => {
    const edited = editToExternal({
      ...external,
      type: "externalTerminal",
    } as unknown as Settings.Profile);

    await edited.edit();

    // The tab's own fix turns the state into an invalid profile.
    expect(edited.close).toHaveBeenCalledOnce();
    expect(edited.setViewState).toHaveBeenCalledOnce();
    expect(edited.detach).not.toHaveBeenCalled();
  });
});

describe("EditTerminalModal", () => {
  it("can be confirmed again after a confirmation that failed", async () => {
    const { context } = makeTerminalContext(),
      close = vi.fn(),
      callback = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error("failed"))
        .mockResolvedValue(),
      modal = new EditTerminalModal(
        context,
        TerminalView.State.DEFAULT,
        callback,
      );

    await expect(modal["confirm"](close)).rejects.toThrow("failed");
    expect(close).not.toHaveBeenCalled();
    await modal["confirm"](close);

    expect(callback).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
  });

  /*
   * The dialog with the close that the library hands to `confirm` from its
   * button and its Enter handler. That close is private; `cancel` gets the
   * same one, so a first Escape caught here gives it.
   */
  async function openDialog(callback: () => Promise<void>) {
    const { Modal } = await import("obsidian"),
      { context } = makeTerminalContext(),
      modal = new EditTerminalModal(
        context,
        TerminalView.State.DEFAULT,
        callback,
      );
    let close = (): void => {
      throw new Error("No close");
    };
    vi.spyOn(
      modal as unknown as { cancel: (close_: () => void) => unknown },
      "cancel",
    ).mockImplementationOnce((close_) => {
      close = close_;
    });
    modal.close();
    const closed = vi.spyOn(Modal.prototype, "close");
    return {
      closed,
      async press(): Promise<void> {
        await modal["confirm"](close);
      },
    };
  }

  it("closes once and runs its callback once for more presses while the first is at work", async () => {
    let finish = (): void => {};
    const callback = vi.fn(
        async () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
      dialog = await openDialog(callback);

    const first = dialog.press();
    await dialog.press();
    await dialog.press();
    // The later presses return at once and leave the dialog open.
    expect(dialog.closed).not.toHaveBeenCalled();
    finish();
    await first;

    expect(callback).toHaveBeenCalledOnce();
    expect(dialog.closed).toHaveBeenCalledOnce();
  });

  it("guards each dialog on its own", async () => {
    const finishers: (() => void)[] = [];
    const callback = vi.fn(
        async () =>
          new Promise<void>((resolve) => {
            finishers.push(resolve);
          }),
      ),
      one = await openDialog(callback),
      two = await openDialog(callback);

    const pressed = [one.press(), two.press()];
    await tick();
    for (const finish of finishers) finish();
    await Promise.all(pressed);

    expect(callback).toHaveBeenCalledTimes(2);
  });
});

describe("TerminalView reveal flash", () => {
  const FLASH = "is-flashing";

  // Obsidian keeps the leaf's tab header in `tabHeaderEl` and flashes it on reveal.
  function makeTabbedLeaf(context: TerminalPlugin) {
    const made = makeTerminalLeaf(context);
    const header = document.createElement("div");
    Object.assign(made.leaf, { tabHeaderEl: header });
    return { ...made, header };
  }

  // Replaces `revealLeaf` with one that flashes the tab as Obsidian does.
  // The returned promise resolves once it has been called.
  function flashOnReveal(
    workspace: App["workspace"],
    header: HTMLElement,
    returnsPromise: boolean,
  ): Promise<undefined> {
    const called = deferred();
    const reveal = vi.fn<() => Promise<void> | undefined>(() => {
      header.classList.add(FLASH);
      called.resolve(undefined);
      return returnsPromise ? Promise.resolve() : undefined;
    });
    Object.assign(workspace, { revealLeaf: reveal });
    return called.promise;
  }

  it("removes the flash from the tab of a terminal it opens", async () => {
    const { context, workspace, reveal } = makeTerminalContext();
    const { leaf, header } = makeTabbedLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);
    reveal.mockImplementation(() => {
      header.classList.add(FLASH);
      return Promise.resolve();
    });

    await TerminalView.spawn(context, TerminalView.State.DEFAULT, leaf);

    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(header.classList.contains(FLASH)).toBe(false);
  });

  it("removes the flash from the tab of a terminal it focuses", () => {
    const { context, reveal } = makeTerminalContext();
    const { leaf, view, header } = makeTabbedLeaf(context);
    // The reveal stays pending, as for a view that is still loading.
    reveal.mockImplementation(() => {
      header.classList.add(FLASH);
      return deferred().promise;
    });

    view["focus"]();

    expect(reveal).toHaveBeenCalledExactlyOnceWith(leaf);
    expect(header.classList.contains(FLASH)).toBe(false);
  });

  describe.each([
    { returns: "a resolved promise", returnsPromise: true },
    // Obsidian before 1.7.2 returned void from revealLeaf.
    { returns: "nothing", returnsPromise: false },
  ])("when revealLeaf returns $returns", ({ returnsPromise }) => {
    it("removes the flash of a terminal it opens before another task runs", async () => {
      const { context, workspace } = makeTerminalContext();
      const { leaf, header } = makeTabbedLeaf(context);
      vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([leaf]);
      const revealed = flashOnReveal(workspace, header, returnsPromise);

      const opened = TerminalView.spawn(
        context,
        TerminalView.State.DEFAULT,
        leaf,
      );
      await revealed;
      await microtasks();

      expect(header.classList.contains(FLASH)).toBe(false);
      await opened;
    });

    it("removes the flash of a terminal it focuses before another task runs", async () => {
      const { context, workspace } = makeTerminalContext();
      const { view, header } = makeTabbedLeaf(context);
      const revealed = flashOnReveal(workspace, header, returnsPromise);

      view["focus"]();
      await revealed;
      await microtasks();

      expect(header.classList.contains(FLASH)).toBe(false);
    });
  });
});

describe("TerminalView.getLeaf session usage", () => {
  it("chooses the last successfully opened terminal instead of traversal order", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const { context, workspace, next, allocate, activate } =
      makeTerminalContext({
        createInstanceNearExistingOnes: true,
      });
    const first = makeTerminalLeaf(context);
    const second = makeTerminalLeaf(context);
    const hidden = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([
      first.leaf,
      second.leaf,
      hidden.leaf,
    ]);

    for (const target of [second, first, second]) {
      await TerminalView.spawn(
        context,
        TerminalView.State.DEFAULT,
        target.leaf,
      );
      activate.mockClear();
      allocate.mockClear();

      expect(TerminalView.getLeaf(context)).toBe(next);
      expect(activate).toHaveBeenCalledExactlyOnceWith(target.leaf);
      expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
    }
  });

  it("chooses the last focused terminal", async () => {
    const { context, workspace, next, activate } = makeTerminalContext({
      createInstanceNearExistingOnes: true,
    });
    const first = makeTerminalLeaf(context);
    const second = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([
      first.leaf,
      second.leaf,
    ]);
    await TerminalView.spawn(context, TerminalView.State.DEFAULT, first.leaf);
    await TerminalView.spawn(context, TerminalView.State.DEFAULT, second.leaf);
    const events = vi.spyOn(first.view, "registerDomEvent");
    await first.view["onOpen"]();
    const focusin = events.mock.calls.find(([, type]) => type === "focusin");
    expect(focusin).toBeDefined();
    focusin?.[2].call(first.view.contentEl, new FocusEvent("focusin"));

    expect(TerminalView.getLeaf(context)).toBe(next);
    expect(activate).toHaveBeenCalledExactlyOnceWith(first.leaf);
  });

  it("uses the next most recently used terminal after the latest closes", async () => {
    const { context, workspace, next, activate } = makeTerminalContext({
      createInstanceNearExistingOnes: true,
    });
    const oldest = makeTerminalLeaf(context);
    const previous = makeTerminalLeaf(context);
    const latest = makeTerminalLeaf(context);
    const unused = makeTerminalLeaf(context);
    const leaves = vi
      .spyOn(workspace, "getLeavesOfType")
      .mockReturnValue([oldest.leaf, previous.leaf, latest.leaf, unused.leaf]);
    for (const target of [oldest, previous, latest]) {
      await TerminalView.spawn(
        context,
        TerminalView.State.DEFAULT,
        target.leaf,
      );
    }
    leaves.mockReturnValue([oldest.leaf, previous.leaf, unused.leaf]);

    expect(TerminalView.getLeaf(context)).toBe(next);
    expect(activate).toHaveBeenCalledExactlyOnceWith(previous.leaf);
  });

  it("uses newInstanceBehavior when terminals exist but none was used this session", () => {
    const { context, workspace, next, allocate, activate } =
      makeTerminalContext({
        createInstanceNearExistingOnes: true,
        newInstanceBehavior: "newWindow",
      });
    const unused = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([unused.leaf]);

    expect(TerminalView.getLeaf(context)).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("window");
    expect(activate).not.toHaveBeenCalled();
  });

  it("does not make a terminal an anchor during onOpen", async () => {
    const { context, workspace, next, allocate, activate } =
      makeTerminalContext({
        createInstanceNearExistingOnes: true,
        newInstanceBehavior: "newWindow",
      });
    const restored = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([restored.leaf]);

    await restored.view["onOpen"]();

    expect(TerminalView.getLeaf(context)).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("window");
    expect(activate).not.toHaveBeenCalled();
  });

  it("makes it an anchor once its focusin listener runs", async () => {
    const { context, workspace, next, activate } = makeTerminalContext({
      createInstanceNearExistingOnes: true,
      newInstanceBehavior: "newWindow",
    });
    const restored = makeTerminalLeaf(context);
    const unused = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([
      restored.leaf,
      unused.leaf,
    ]);
    const events = vi.spyOn(restored.view, "registerDomEvent");
    await restored.view["onOpen"]();
    const focusin = events.mock.calls.find(([, type]) => type === "focusin");
    expect(focusin).toBeDefined();
    focusin?.[2].call(restored.view.contentEl, new FocusEvent("focusin"));

    expect(TerminalView.getLeaf(context)).toBe(next);
    expect(activate).toHaveBeenCalledExactlyOnceWith(restored.leaf);
  });

  it("does not inherit usage when a leaf receives a different terminal view", async () => {
    const { context, workspace, next, allocate, activate } =
      makeTerminalContext({
        createInstanceNearExistingOnes: true,
        newInstanceBehavior: "newWindow",
      });
    const target = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([target.leaf]);
    await TerminalView.spawn(context, TerminalView.State.DEFAULT, target.leaf);
    Object.assign(target.leaf, {
      view: new TerminalView(context, target.leaf),
    });

    expect(TerminalView.getLeaf(context)).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("window");
    expect(activate).not.toHaveBeenCalled();
  });

  it("remembers a revealed open when keyboard focus is disabled", async () => {
    const { context, workspace, next, activate } = makeTerminalContext({
      createInstanceNearExistingOnes: true,
      focusOnNewInstance: false,
    });
    const opened = makeTerminalLeaf(context);
    const hidden = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([
      opened.leaf,
      hidden.leaf,
    ]);

    await TerminalView.spawn(
      context,
      { ...TerminalView.State.DEFAULT, focus: false },
      opened.leaf,
    );

    expect(TerminalView.getLeaf(context)).toBe(next);
    expect(activate).toHaveBeenCalledExactlyOnceWith(opened.leaf);
  });

  it("preserves an explicit anchor ahead of session candidates", async () => {
    const { context, workspace, next, activate } = makeTerminalContext({
      createInstanceNearExistingOnes: true,
    });
    const used = makeTerminalLeaf(context);
    const explicit = makeTerminalLeaf(context);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([used.leaf]);
    await TerminalView.spawn(context, TerminalView.State.DEFAULT, used.leaf);

    expect(TerminalView.getLeaf(context, explicit.leaf)).toBe(next);
    expect(activate).toHaveBeenCalledExactlyOnceWith(explicit.leaf);
  });

  it("ignores session candidates when near-existing placement is disabled", async () => {
    const { context, workspace, next, allocate, activate } =
      makeTerminalContext({
        createInstanceNearExistingOnes: false,
        newInstanceBehavior: "newWindow",
      });
    const used = makeTerminalLeaf(context);
    const leaves = vi
      .spyOn(workspace, "getLeavesOfType")
      .mockReturnValue([used.leaf]);
    await TerminalView.spawn(context, TerminalView.State.DEFAULT, used.leaf);
    leaves.mockClear();

    expect(TerminalView.getLeaf(context, used.leaf)).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("window");
    expect(leaves).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  describe.each([true, false])("with pinNewInstance=%s", (pinNewInstance) => {
    describe.each(["Left", "Right"] as const)("in the %s sidebar", (side) => {
      it("preserves pinNewInstance and sidebar null fallbacks", () => {
        const { context, settings, workspace, next, allocate, activate } =
          makeTerminalContext({
            createInstanceNearExistingOnes: true,
            pinNewInstance,
          });
        const anchor = makeTerminalLeaf(context);
        vi.spyOn(anchor.leaf, "getRoot").mockReturnValue(
          side === "Left" ? workspace.leftSplit : workspace.rightSplit,
        );
        const sidebar = vi
          .spyOn(workspace, `get${side}Leaf`)
          .mockReturnValue(next);
        const pin = vi.spyOn(next, "setPinned");

        expect(TerminalView.getLeaf(context, anchor.leaf)).toBe(next);
        expect(sidebar).toHaveBeenCalledExactlyOnceWith(false);
        expect(activate).not.toHaveBeenCalled();
        expect(allocate).not.toHaveBeenCalled();

        sidebar.mockReturnValue(null);
        expect(TerminalView.getLeaf(context, anchor.leaf)).toBe(next);
        expect(activate).toHaveBeenCalledExactlyOnceWith(anchor.leaf);
        expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");

        settings.createInstanceNearExistingOnes = false;
        for (const split of [false, true]) {
          settings.newInstanceBehavior = `new${side}${split ? "Split" : "Tab"}`;
          allocate.mockClear();
          sidebar.mockClear();
          expect(TerminalView.getLeaf(context)).toBe(next);
          expect(sidebar).toHaveBeenCalledExactlyOnceWith(split);
          expect(allocate.mock.calls).toEqual(
            split ? [["split", "horizontal"]] : [["tab"]],
          );
        }
        expect(pin.mock.calls).toEqual(Array(4).fill([pinNewInstance]));
      });
    });
  });
});

// Record the callbacks that the view registers with the host menu.
class RecordedMenu {
  readonly actions = new Map<string, () => unknown>();
  readonly addSeparator = vi.fn(() => this);
  readonly addItem = vi.fn(
    (setup: (item: ReturnType<typeof this.makeItem>) => unknown) => {
      setup(this.makeItem());
      return this;
    },
  );

  private makeItem() {
    let title = "";
    const item = {
      setTitle: vi.fn((value: string) => {
        title = value;
        return item;
      }),
      setIcon: vi.fn().mockReturnThis(),
      setDisabled: vi.fn().mockReturnThis(),
      onClick: vi.fn((callback: () => unknown) => {
        if (this.actions.has(title))
          throw new Error(`Duplicate menu item: ${title}`);
        this.actions.set(title, callback);
        return item;
      }),
    };
    return item;
  }
}

function terminalMenuActions(build: (menu: Menu) => void) {
  const menu = new Menu();
  build(menu);
  if (!(menu instanceof RecordedMenu))
    throw new Error("Expected the mock menu");
  return menu.actions;
}

function terminalPaneActions(view: TerminalView) {
  return terminalMenuActions((menu) => {
    view.onPaneMenu(menu, "tab-header");
  });
}

/**
 * What a mock that registers listeners was called with, for the listeners
 * that are still registered: what such a mock returns removes its listener.
 */
function listenersOf<Call>(mock: {
  readonly calls: readonly Call[];
  readonly results: readonly {
    readonly type: string;
    readonly value?: unknown;
  }[];
}): Call[] {
  return mock.calls.filter((_call, index) => {
    const removed = mock.results[index];
    return !(
      removed?.type === "return" &&
      vi.isMockFunction(removed.value) &&
      removed.value.mock.calls.length > 0
    );
  });
}

/**
 * Changes settings the way one `settings.mutate` announces them: the new
 * value first, then every listener whose accessor reads something else than
 * before, in the order they were registered. The list is the one from before
 * the first call, as the library's emitter takes it: a listener that an
 * earlier one removes still hears of this change.
 */
function mutateSettings(
  context: TerminalPlugin,
  patch: Partial<Settings>,
): void {
  const { settings } = context,
    before = settings.value,
    listening = listenersOf(vi.mocked(settings).onMutate.mock);
  Object.assign(settings, { value: { ...before, ...patch } });
  for (const [accessor, changed] of listening) {
    const prev = accessor(before),
      cur = accessor(settings.value);
    if (!isDeepStrictEqual(cur, prev)) {
      changed(cur, prev, settings.value);
    }
  }
}

/** Chooses a Program status, as the selector of its row does. */
function setTabStatus(
  context: TerminalPlugin,
  tabStatus: Settings.TabStatus,
): void {
  mutateSettings(context, { tabStatus });
}

/**
 * The icon of a terminal tab under each Program status: the rounded square
 * without marks under None, the one with a raised border under the others.
 */
const TAB_ICONS = {
    animated: "terminal:tab-bezel",
    none: "terminal:tab-tile",
    still: "terminal:tab-bezel",
  } as const satisfies Readonly<Record<Settings.TabStatus, string>>,
  BEZEL_ICON = TAB_ICONS.still,
  TILE_ICON = TAB_ICONS.none;

describe("program status on the tab", () => {
  const ATTRIBUTES = [
    "data-terminal-motion",
    "data-terminal-size",
    "data-terminal-status",
  ];
  interface Handler {
    readonly dispose: ReturnType<typeof vi.fn<() => void>>;
    readonly key: number | string;
    readonly run: (payload: string) => boolean;
  }

  // Animation frames are a hand-driven queue, as in emulator-addons.spec.ts.
  let frames: Map<number, FrameRequestCallback>, nextFrame: number;
  const runFrames = (): void => {
    const due = [...frames.values()];
    frames.clear();
    for (const callback of due) callback(0);
  };

  beforeEach(() => {
    frames = new Map();
    nextFrame = 1;
    vi.stubGlobal(
      "requestAnimationFrame",
      (callback: FrameRequestCallback): number => {
        const handle = nextFrame++;
        frames.set(handle, callback);
        return handle;
      },
    );
    vi.stubGlobal("cancelAnimationFrame", (handle: number): void => {
      frames.delete(handle);
    });
    vi.mocked(ProgramStatusAddon).mockClear();
    vi.mocked(TabStatusPresenter).mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /**
   * One terminal, opened as the app opens it: a view on a leaf that has a
   * tab header, and an emulator whose parser keeps what is registered on it.
   * Everything a test asserts about is watched from before the view opens.
   */
  async function openTerminal(
    tabStatus: Settings.TabStatus = "none",
    {
      made = makeTerminalContext({ tabStatus }),
      settings = {},
    }: {
      /** The plugin to open it in, for several terminals of one plugin. */
      readonly made?: ReturnType<typeof makeTerminalContext>;
      readonly settings?: Partial<Settings>;
    } = {},
  ) {
    const { context, workspace } = made;
    Object.assign(context.settings, {
      value: { ...context.settings.value, tabStatus, ...settings },
    });
    const { leaf, view } = makeTerminalLeaf(context),
      header = document.createElement("div"),
      requestSaveLayout = vi.fn<() => void>(),
      /** Whether each icon Obsidian drew was registered when it drew it. */
      registeredWhenDrawn: boolean[] = [],
      // As Obsidian does: it draws the icon the view names.
      updateHeader = vi.fn<() => string>(() => {
        const id = view.getIcon();
        registeredWhenDrawn.push(registeredIcon(id) !== null);
        return id;
      }),
      /** Who hears the program in the terminal's foreground, as the PTY host reports it. */
      foregroundListeners = new Set<ForegroundProgramListener>(),
      // Mutable: the host's last line, the shell's too, kept with no listener
      // as `UnixPseudoterminal` keeps it.
      foreground: { last: ForegroundProgram | null } = { last: null },
      // Mutable: a test that sets `on` has a new listener hear that line, as
      // `UnixPseudoterminal` does. Off by default: the restart test shares
      // the listeners of two terminals.
      replay: { on: boolean } = { on: false },
      onForegroundProgram = vi.fn((listener: ForegroundProgramListener) => {
        foregroundListeners.add(listener);
        if (replay.on && foreground.last !== null) {
          listener(foreground.last);
        }
        return vi.fn(() => {
          foregroundListeners.delete(listener);
        });
      }),
      /** The PTY host reports `program` as in the foreground. */
      report = (program: ForegroundProgram): void => {
        foreground.last = program;
        for (const listener of [...foregroundListeners]) {
          listener(program);
        }
      },
      /** The icons the tab was drawn with, since the last `mockClear`. */
      drawn = (): readonly string[] =>
        updateHeader.mock.results.flatMap((result) =>
          result.type === "return" ? [result.value] : [],
        ),
      stopResize = vi.fn(),
      startSmoothResize = vi.fn(() => stopResize),
      registered: Handler[] = [],
      register = (key: Handler["key"], run: Handler["run"]): Handler => {
        const handler: Handler = {
          dispose: vi.fn(() => {
            registered.splice(registered.indexOf(handler), 1);
          }),
          key,
          run,
        };
        registered.push(handler);
        return handler;
      },
      parser = {
        registerEscHandler: vi.fn(
          (id: { readonly final: string }, run: () => boolean) =>
            register(id.final, run),
        ),
        registerOscHandler: vi.fn((ident: number, run: Handler["run"]) =>
          register(ident, run),
        ),
      },
      terminal = {
        element: document.createElement("div"),
        input: vi.fn<(data: string, wasUserInput: boolean) => void>(),
        // As xterm does: loading an addon activates it on the terminal.
        loadAddon: vi.fn(function load(
          this: unknown,
          addon: { readonly activate: (on: unknown) => void },
        ): void {
          addon.activate(this);
        }),
        onResize: vi.fn(),
        onTitleChange: vi.fn<(listener: (title: string) => void) => void>(),
        onWriteParsed: vi.fn<(listener: () => void) => void>(),
        parser,
        unicode: {},
      },
      exit = Promise.withResolvers<number>(),
      // Mutable: a test that sets `until` keeps a closing terminal alive.
      closing: { until: Promise<void> | null } = { until: null },
      listen = vi.spyOn(window, "addEventListener"),
      unlisten = vi.spyOn(window, "removeEventListener"),
      follow = vi.fn((_follower: (win: Window) => void) => vi.fn()),
      // The same for the terminal's own element, which the emulator follows.
      moved = vi.fn((_follower: (win: object) => void) => vi.fn()),
      lookedAt = vi
        .spyOn(
          // The getter is protected; a test says whether the user looks.
          view as unknown as { readonly isLookedAt: boolean },
          "isLookedAt",
          "get",
        )
        .mockReturnValue(false),
      count = (spy: typeof listen | typeof unlisten, type: string): number =>
        spy.mock.calls.filter(([name]) => name === type).length,
      registerEvent = vi.spyOn(view, "registerEvent");
    Object.assign(leaf, { tabHeaderEl: header, updateHeader });
    Object.assign(workspace, {
      requestSaveLayout,
      requestUpdateLayout: vi.fn(),
    });
    Object.assign(view.contentEl, { onWindowMigrated: follow });
    vi.spyOn(library, "awaitCSS").mockImplementation(async (element) => {
      Object.assign(element, { onWindowMigrated: moved });
    });
    vi.spyOn(library, "notice2").mockImplementation(vi.fn());
    vi.spyOn(library, "onResize").mockImplementation(vi.fn());
    vi.spyOn(TerminalView, "EMULATOR").mockImplementation(
      function (_element, _factory, _state, _options, addons) {
        // Only the view-facing surface, as in the exit notices above.
        return {
          addons,
          // As the emulator does: its addons go when the program is gone.
          close: vi.fn(async () => {
            await closing.until;
            addons?.disposer.dispose();
          }),
          pseudoterminal: Promise.resolve({
            ...pseudoterminal(),
            onExit: exit.promise,
            onForegroundProgram,
          }),
          reopen: vi.fn(),
          resize: vi.fn().mockResolvedValue(undefined),
          startSmoothResize,
          terminal,
        } as unknown as TerminalView.EMULATOR;
      },
    );
    vi.mocked(TerminalView.EMULATOR).mockClear();

    await view["onOpen"]();
    view["startEmulator"](false);
    await tick();
    expect(TerminalView.EMULATOR).toHaveBeenCalledOnce();

    return {
      closing,
      context,
      /** The PTY host reports this argv as the foreground program's. */
      detect: (...argv: string[]): void => {
        report({ argv });
      },
      /** The same, with the number the host gives the process group. */
      detectIn: (group: number, ...argv: string[]): void => {
        report({ argv, group });
      },
      drawn,
      foregroundListeners,
      made,
      onForegroundProgram,
      registeredWhenDrawn,
      exit,
      follow,
      header,
      lookedAt,
      /**
       * Moves the terminal to another window, as dragging its tab there
       * does: its element is in that window, then whoever follows it hears.
       */
      moveTo: (win: object): void => {
        Object.assign(terminal, {
          element: { ownerDocument: { defaultView: win } },
        });
        for (const [follower] of listenersOf(moved.mock)) {
          follower(win);
        }
      },
      /** Sends an OSC sequence to the terminal; one answer per handler. */
      osc: (ident: number, payload: string): readonly boolean[] =>
        registered
          .filter(({ key }) => key === ident)
          .map(({ run }) => run(payload)),
      parser,
      registered,
      registerEvent,
      replay,
      requestSaveLayout,
      startSmoothResize,
      stopResize,
      /**
       * What the feature has done and left behind. Asked the same way in
       * every state, so that "nothing" under None is measured with what
       * measures "everything" under Still and Animated.
       */
      state: () => ({
        addons: vi.mocked(ProgramStatusAddon).mock.calls.length,
        attributes: header
          .getAttributeNames()
          .filter((name) => name.startsWith("data-terminal-"))
          .sort(),
        focusListeners: count(listen, "focus") - count(unlisten, "focus"),
        handlers: registered.map(({ key }) => key),
        icon: view.getIcon(),
        presenters: vi.mocked(TabStatusPresenter).mock.calls.length,
        registrations:
          parser.registerOscHandler.mock.calls.length +
          parser.registerEscHandler.mock.calls.length,
        replies: terminal.input.mock.calls.length,
        terminalFollowers: moved.mock.calls.length,
        windowFollowers: follow.mock.calls.length,
      }),
      terminal,
      /** One xterm write: parse the OSC title, then notify write listeners. */
      title: (title: string): void => {
        for (const [listener] of terminal.onTitleChange.mock.calls) {
          listener(title);
        }
        for (const [listener] of terminal.onWriteParsed.mock.calls) listener();
      },
      updateHeader,
      view,
      workspace,
    };
  }

  it.each([false, true])(
    "applies Smooth resize to an open terminal and its replacement (initially %s)",
    async (on) => {
      const { context, view, startSmoothResize, stopResize } =
        await openTerminal("none", {
          settings: { experiments: on ? { smoothResize: true } : {} },
        });
      expect(startSmoothResize).toHaveBeenCalledTimes(on ? 1 : 0);
      if (!on) mutateSettings(context, { experiments: { smoothResize: true } });
      expect(startSmoothResize).toHaveBeenCalledOnce();
      mutateSettings(context, { experiments: {} });
      expect(stopResize).toHaveBeenCalledExactlyOnceWith(true);
      mutateSettings(context, { experiments: { smoothResize: true } });
      view["startEmulator"](false);
      await tick();
      expect(startSmoothResize).toHaveBeenCalledTimes(3);
      view.unload();
      expect(stopResize).toHaveBeenLastCalledWith(false);
    },
  );

  /** The listeners of the motion: their accessors read Program status itself. */
  function motionListeners(context: TerminalPlugin): number {
    const probe = {
      ...Settings.DEFAULT,
      tabStatus: "animated",
    } satisfies Settings;
    return vi
      .mocked(context.settings)
      .onMutate.mock.calls.filter(
        ([accessor]) => accessor(probe) === "animated",
      ).length;
  }

  /** What `state()` says of a terminal under None: the size and the tile icon, and nothing of the feature. */
  const UNTOUCHED = {
      addons: 0,
      attributes: ["data-terminal-size"],
      focusListeners: 0,
      handlers: [],
      icon: TILE_ICON,
      presenters: 0,
      registrations: 0,
      replies: 0,
      // The emulator's own, which reopens the terminal in its new window.
      terminalFollowers: 1,
      windowFollowers: 0,
    },
    /** And of one it shows on, before any program has reported. */
    SHOWING = {
      addons: 1,
      attributes: ["data-terminal-motion", "data-terminal-size"],
      focusListeners: 1,
      handlers: [7501, 133, "c"],
      icon: BEZEL_ICON,
      presenters: 1,
      registrations: 3,
      replies: 0,
      terminalFollowers: 2,
      windowFollowers: 1,
    };

  it("does nothing under None: no handler, no reply, no listener, no attribute but the size, and the tile icon", async () => {
    const opened = await openTerminal(),
      { context, header, lookedAt, osc, state, title, view, workspace } =
        opened;
    expect(state()).toEqual(UNTOUCHED);
    expect(header.getAttribute("data-terminal-size")).toBe("21");

    // A program that reports, asks and names itself is not heard.
    expect(osc(7501, "state=working")).toEqual([]);
    expect(osc(7501, "?")).toEqual([]);
    expect(osc(133, "A")).toEqual([]);
    view["state"] = TerminalView.State.DEFAULT;
    title("vim");
    // The user comes and goes, the layout changes, the program ends.
    lookedAt.mockReturnValue(true);
    view.contentEl.dispatchEvent(new FocusEvent("focusin"));
    window.dispatchEvent(new Event("focus"));
    workspace.trigger("layout-change");
    opened.exit.resolve(0);
    await tick();
    runFrames();

    expect(state()).toEqual(UNTOUCHED);
    expect(header.getAttributeNames()).toEqual(["data-terminal-size"]);
    expect(frames.size).toBe(0);
    // Nor does anything wait for the motion to change.
    expect(motionListeners(context)).toBe(0);
  });

  it.each(["still", "animated"] as const)(
    "does all of it under %s: the handlers, the reply, the listeners, the attributes and the icon with the marks",
    async (tabStatus) => {
      const { header, osc, state, terminal } = await openTerminal(tabStatus);
      expect(state()).toEqual(SHOWING);
      // It is told where to report changes, prompts, repeats and reports as
      // they are parsed, and nothing else: it has no switch.
      expect(
        Object.keys(vi.mocked(ProgramStatusAddon).mock.calls[0]?.[0] ?? {}),
      ).toEqual(["onChange", "onPrompt", "onRepeat", "onReport"]);
      expect(header.getAttribute("data-terminal-size")).toBe("21");
      expect(header.getAttribute("data-terminal-motion")).toBe(tabStatus);

      expect(osc(7501, "?")).toEqual([true]);
      expect(terminal.input).toHaveBeenCalledExactlyOnceWith(
        DETECTION_REPLY,
        false,
      );
      expect(osc(7501, "state=working")).toEqual([true]);
      runFrames();
      expect(header.getAttribute("data-terminal-status")).toBe("working");
      expect(header.getAttributeNames().sort()).toEqual(ATTRIBUTES);
    },
  );

  it.each(Settings.TAB_STATUSES)(
    "carries the size under %s from the moment the view opens to the moment it goes",
    async (tabStatus) => {
      const { context, header, registerEvent, view, workspace } =
        await openTerminal(tabStatus);
      expect(header.getAttribute("data-terminal-size"), tabStatus).toBe("21");
      // Taken off by someone else: the next layout change puts it back.
      header.removeAttribute("data-terminal-size");
      workspace.trigger("layout-change");
      expect(header.getAttribute("data-terminal-size"), tabStatus).toBe("21");
      // A change of Program status leaves it alone.
      for (const other of Settings.TAB_STATUSES) {
        setTabStatus(context, other);
        expect(header.getAttribute("data-terminal-size"), other).toBe("21");
      }
      // The header belongs to the leaf and outlives the view.
      view.unload();
      await tick();
      expect(header.getAttributeNames(), tabStatus).toEqual([]);
      // Obsidian takes back what the view registered as it unloads; the
      // mock's `Component` does not, so the test does it.
      for (const [ref] of registerEvent.mock.calls) workspace.offref(ref);
      workspace.trigger("layout-change");
      expect(header.getAttributeNames(), tabStatus).toEqual([]);
    },
  );

  it("starts on an open terminal when turned from None, and takes everything back when turned to None", async () => {
    const { context, drawn, header, osc, registered, state, updateHeader } =
      await openTerminal();
    expect(state()).toEqual(UNTOUCHED);
    updateHeader.mockClear();

    setTabStatus(context, "still");
    // Applied when the change of the settings has been announced: no frame,
    // no timer and no new terminal is needed.
    expect(state()).toEqual(SHOWING);
    // Obsidian draws the tab again, once, with the icon that has the marks.
    expect(drawn()).toEqual([BEZEL_ICON]);
    const handlers = [...registered];
    expect(osc(7501, "state=blocked")).toEqual([true]);
    runFrames();
    expect(header.getAttribute("data-terminal-status")).toBe("blocked");
    // One more report is on its way when the user turns the feature off.
    osc(7501, "state=error");
    expect(frames.size).toBe(1);

    setTabStatus(context, "none");
    expect(frames.size).toBe(0);
    runFrames();
    await tick();
    for (const handler of handlers) {
      expect(handler.dispose).toHaveBeenCalledOnce();
    }
    // As a terminal the feature never touched, but for what was made once.
    expect(state()).toEqual({
      ...UNTOUCHED,
      addons: 1,
      presenters: 1,
      registrations: 3,
      terminalFollowers: 2,
      windowFollowers: 1,
    });
    expect(header.getAttributeNames()).toEqual(["data-terminal-size"]);
    // And once more, with the rounded square.
    expect(drawn()).toEqual([BEZEL_ICON, TILE_ICON]);
    expect(osc(7501, "state=working")).toEqual([]);
    expect(osc(7501, "?")).toEqual([]);

    // On again: a new start, which knows nothing of what was reported.
    setTabStatus(context, "animated");
    expect(state()).toEqual({
      ...SHOWING,
      addons: 2,
      presenters: 2,
      registrations: 6,
      terminalFollowers: 3,
      windowFollowers: 2,
    });
    runFrames();
    expect(header.hasAttribute("data-terminal-status")).toBe(false);
    expect(header.getAttribute("data-terminal-motion")).toBe("animated");
    expect(drawn()).toEqual([BEZEL_ICON, TILE_ICON, BEZEL_ICON]);
  });

  it("draws the tab again with the rounded square when Animated turns to None", async () => {
    const { context, drawn, updateHeader } = await openTerminal("animated");
    updateHeader.mockClear();
    setTabStatus(context, "none");
    expect(drawn()).toEqual([TILE_ICON]);
  });

  it("changes only the motion between Still and Animated: nothing restarts, and what was reported stays", async () => {
    const { context, header, osc, state, updateHeader } =
      await openTerminal("still");
    expect(motionListeners(context)).toBe(1);
    osc(7501, "state=working");
    runFrames();
    setTabStatus(context, "animated");
    expect(header.getAttribute("data-terminal-motion")).toBe("animated");
    expect(header.getAttribute("data-terminal-status")).toBe("working");
    setTabStatus(context, "still");
    expect(header.getAttribute("data-terminal-motion")).toBe("still");
    expect(header.getAttribute("data-terminal-status")).toBe("working");
    expect(state()).toEqual({ ...SHOWING, attributes: ATTRIBUTES });
    // The icon is the same in both: Obsidian has nothing to draw again.
    expect(updateHeader).not.toHaveBeenCalled();
  });

  it("writes nothing on an open terminal's tab in the change that turns Animated to None", async () => {
    const { context, header, osc } = await openTerminal("animated");
    osc(7501, "state=done");
    runFrames();
    expect(header.getAttribute("data-terminal-pop")).toBe("done");

    // The listener of the motion hears the same change, after the gate.
    setTabStatus(context, "none");
    expect(header.getAttributeNames()).toEqual(["data-terminal-size"]);
  });

  it("writes nothing for a layout change that is announced while Program status goes to None", async () => {
    const { context, header, workspace } = await openTerminal("still");
    // Obsidian calls the listeners an event had when it began: taking one
    // back does not keep it from being called for that event.
    vi.spyOn(workspace, "offref").mockReturnValue();

    setTabStatus(context, "none");
    workspace.trigger("layout-change");
    expect(header.getAttributeNames()).toEqual(["data-terminal-size"]);
  });

  it.each(["still", "animated"] as const)(
    "pops a new finish, need of input or error in under Animated only: %s",
    async (tabStatus) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { header, osc } = await openTerminal(tabStatus),
        pop = (): string | null => header.getAttribute("data-terminal-pop");
      osc(7501, "state=working");
      runFrames();
      expect(pop()).toBeNull();
      for (const state of ["done", "blocked", "error"] as const) {
        osc(7501, `state=${state}`);
        runFrames();
        expect(header.getAttribute("data-terminal-status")).toBe(state);
        expect(pop(), `${tabStatus} ${state}`).toBe(
          tabStatus === "animated" ? state : null,
        );
        vi.runAllTimers();
        expect(pop()).toBeNull();
      }
    },
  );

  describe("OSC title redraws", () => {
    let originalDocumentTitle: string;

    beforeEach(() => {
      originalDocumentTitle = document.title;
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      });
    });

    afterEach(() => {
      document.title = originalDocumentTitle;
    });

    async function openTitles(tabStatus: Settings.TabStatus = "none") {
      const opened = await openTerminal(tabStatus, {
        settings: { showTerminalTabPrefix: false },
      });
      const { header, view, workspace } = opened,
        mainRoot = view.leaf.getContainer(),
        tabText = document.createElement("span"),
        titleEl = document.createElement("div"),
        hidden = new Set<WorkspaceLeaf>(),
        requestUpdateLayout = vi.fn(),
        getMostRecentLeaf = vi.fn<typeof workspace.getMostRecentLeaf>(
          (root) =>
            opened.made.activate.mock.calls.findLast(
              ([leaf]) =>
                !hidden.has(leaf) && (!root || leaf.getRoot() === root),
            )?.[0] ?? null,
        ),
        updateTitle = vi.fn(() => {
          document.title =
            getMostRecentLeaf(mainRoot)?.view.getDisplayText() ?? "";
        });
      header.append(tabText);
      Object.assign(view, { titleEl });
      vi.spyOn(view.leaf, "getRoot").mockImplementation(() =>
        view.leaf.getContainer(),
      );
      vi.spyOn(opened.made.next, "getRoot").mockReturnValue(mainRoot);
      Object.assign(workspace, {
        getMostRecentLeaf,
        requestUpdateLayout,
        rootSplit: mainRoot,
        updateTitle,
      });
      vi.spyOn(workspace, "getActiveViewOfType").mockImplementation((type) => {
        const activeView = opened.made.activate.mock.calls.at(-1)?.[0].view;
        return activeView instanceof type ? activeView : null;
      });
      workspace.setActiveLeaf(view.leaf);
      opened.updateHeader.mockImplementation(() => {
        tabText.textContent = view.getDisplayText();
        return tabText.textContent;
      });
      return {
        ...opened,
        getMostRecentLeaf,
        // Selecting another tab during a drag changes visibility without activation.
        selectTab: (selected: WorkspaceLeaf, previous: WorkspaceLeaf): void => {
          hidden.add(previous);
          hidden.delete(selected);
        },
        requestUpdateLayout,
        tabText,
        titleEl,
        updateTitle,
      };
    }

    function noteTab(view: TerminalView, title: string): WorkspaceLeaf {
      class NoteView extends View {
        getViewType(): string {
          return "markdown";
        }
        getDisplayText(): string {
          return title;
        }
      }
      const leaf = new WorkspaceLeaf(),
        root = view.leaf.getContainer();
      leaf.view = new NoteView(leaf);
      vi.spyOn(leaf, "getRoot").mockReturnValue(root);
      vi.spyOn(leaf, "getContainer").mockReturnValue(root);
      return leaf;
    }

    function moveToPopout(view: TerminalView) {
      const iframe = document.createElement("iframe");
      document.body.append(iframe);
      const popout = iframe.contentWindow;
      expect.assert(popout);
      const ownerDocument = popout.document,
        mainRoot = view.leaf.getContainer(),
        frame = vi.spyOn(popout, "requestAnimationFrame").mockReturnValue(1),
        updateTitle = vi.fn((): void => {
          popout.document.title =
            view.app.workspace
              .getMostRecentLeaf(popoutRoot)
              ?.view.getDisplayText() ?? "";
        }),
        popoutRoot = Object.assign({}, mainRoot, { updateTitle });
      vi.spyOn(view.leaf, "getContainer").mockImplementation(() =>
        view.contentEl.ownerDocument === ownerDocument ? popoutRoot : mainRoot,
      );
      popout.document.body.append(view.contentEl);
      return { iframe, popout, frame, updateTitle };
    }

    it("redraws once when the shell repeats a title on the next prompt", async () => {
      const { drawn, title } = await openTitles();
      title("shell");
      runFrames();
      title("shell");
      runFrames();
      expect(drawn()).toEqual(["shell"]);
    });

    it("draws the last of 100 titles in one frame", async () => {
      const { drawn, title } = await openTitles();
      for (let i = 1; i <= 100; i++) title(String(i));
      expect(drawn()).toEqual([]);
      expect(frames.size).toBe(1);
      runFrames();
      vi.advanceTimersByTime(500);
      expect(drawn()).toEqual(["100"]);
    });

    it("keeps a custom title through 100 OSC changes over ten frames", async () => {
      const {
        requestSaveLayout,
        requestUpdateLayout,
        title,
        updateHeader,
        view,
      } = await openTitles();
      view["state"] = { ...TerminalView.State.DEFAULT, userTitle: "Build" };
      updateHeader.mockClear();
      requestUpdateLayout.mockClear();
      for (let frame = 0; frame < 10; frame++) {
        for (let event = 0; event < 10; event++) {
          title(`${String(frame)}/${String(event)}`);
        }
        expect(frames.size).toBe(0);
        runFrames();
      }
      vi.advanceTimersByTime(2000);
      expect(view.getDisplayText()).toBe("Build");
      expect(view["rawTitle"]).toBe("9/9");
      expect(updateHeader).not.toHaveBeenCalled();
      expect(requestUpdateLayout).not.toHaveBeenCalled();
      // Restore history is off here (the default): parsed writes request no save, and titles add none.
      expect(requestSaveLayout).not.toHaveBeenCalled();
    });

    it("updates the active tab and window each frame and requests no layout save with history off", async () => {
      const {
        drawn,
        requestSaveLayout,
        requestUpdateLayout,
        tabText,
        title,
        titleEl,
        updateTitle,
      } = await openTitles();
      title("starting");
      title("build");
      expect(drawn()).toEqual([]);
      expect(updateTitle).not.toHaveBeenCalled();
      expect(requestSaveLayout).not.toHaveBeenCalled();
      runFrames();
      expect([
        tabText.textContent,
        titleEl.textContent,
        document.title,
      ]).toEqual(["build", "build", "build"]);
      vi.advanceTimersByTime(500);
      title("testing");
      title("done");
      expect(document.title).toBe("build");
      runFrames();
      expect([
        tabText.textContent,
        titleEl.textContent,
        document.title,
      ]).toEqual(["done", "done", "done"]);
      expect(drawn()).toEqual(["build", "done"]);
      expect(updateTitle).toHaveBeenCalledTimes(2);
      expect(requestSaveLayout).not.toHaveBeenCalled();
      vi.advanceTimersByTime(3000);
      expect(requestSaveLayout).not.toHaveBeenCalled();
      expect(requestUpdateLayout).not.toHaveBeenCalled();
    });

    it("draws ten titles per second for five seconds without requesting a layout", async () => {
      const { drawn, requestSaveLayout, requestUpdateLayout, title, titleEl } =
          await openTitles(),
        titles = Array.from({ length: 50 }, (_, index) => String(index + 1));
      for (const text of titles) {
        title(text);
        expect(frames.size).toBe(1);
        runFrames();
        vi.advanceTimersByTime(100);
      }
      expect(drawn()).toEqual(titles);
      expect(titleEl.textContent).toBe("50");
      expect(document.title).toBe("50");
      expect(requestSaveLayout).not.toHaveBeenCalled();
      vi.advanceTimersByTime(3000);
      expect(requestUpdateLayout).not.toHaveBeenCalled();
      expect(requestSaveLayout).not.toHaveBeenCalled();
    });

    it("updates an inactive tab without changing the window title", async () => {
      const {
        requestUpdateLayout,
        tabText,
        title,
        titleEl,
        updateTitle,
        workspace,
        made,
      } = await openTitles();
      workspace.setActiveLeaf(made.next);
      title("background");
      runFrames();
      expect([tabText.textContent, titleEl.textContent]).toEqual([
        "background",
        "background",
      ]);
      expect(updateTitle).not.toHaveBeenCalled();
      expect(requestUpdateLayout).not.toHaveBeenCalled();
    });

    it("updates the caption when a drag selects the background terminal tab of an active note", async () => {
      const {
          requestUpdateLayout,
          selectTab,
          title,
          updateTitle,
          view,
          workspace,
        } = await openTitles(),
        note = noteTab(view, "Project notes");
      selectTab(note, view.leaf);
      workspace.setActiveLeaf(note);
      updateTitle();
      expect(document.title).toBe("Project notes");
      updateTitle.mockClear();

      selectTab(view.leaf, note);
      title("building");
      runFrames();
      expect(workspace.activeLeaf).toBe(note);
      expect(document.title).toBe("building");
      expect(updateTitle).toHaveBeenCalledOnce();
      expect(requestUpdateLayout).not.toHaveBeenCalled();
    });

    it("keeps the caption on a more recent visible note when the active note is hidden", async () => {
      const {
          requestUpdateLayout,
          selectTab,
          tabText,
          title,
          titleEl,
          updateTitle,
          view,
          workspace,
        } = await openTitles(),
        visibleNote = noteTab(view, "Release notes"),
        activeNote = noteTab(view, "Checklist");
      workspace.setActiveLeaf(visibleNote);
      selectTab(activeNote, view.leaf);
      workspace.setActiveLeaf(activeNote);
      selectTab(view.leaf, activeNote);
      updateTitle();
      expect(document.title).toBe("Release notes");
      updateTitle.mockClear();

      title("compiling");
      runFrames();
      expect([tabText.textContent, titleEl.textContent]).toEqual([
        "compiling",
        "compiling",
      ]);
      expect(updateTitle).not.toHaveBeenCalled();
      expect(document.title).toBe("Release notes");
      expect(requestUpdateLayout).not.toHaveBeenCalled();
    });

    it("updates a focused right-sidebar terminal's tab and pane without changing the caption", async () => {
      const {
        getMostRecentLeaf,
        requestUpdateLayout,
        tabText,
        title,
        titleEl,
        updateTitle,
        view,
        workspace,
      } = await openTitles();
      vi.spyOn(view.leaf, "getRoot").mockReturnValue(workspace.rightSplit);
      title("sidebar build");
      runFrames();
      expect([tabText.textContent, titleEl.textContent]).toEqual([
        "sidebar build",
        "sidebar build",
      ]);
      expect(updateTitle).not.toHaveBeenCalled();
      expect(getMostRecentLeaf).not.toHaveBeenCalled();
      expect(requestUpdateLayout).not.toHaveBeenCalled();
    });

    it("restores the window caption after activation displays an intermediate title", async () => {
      const { made, requestUpdateLayout, title, updateTitle, view, workspace } =
        await openTitles();
      title("shell");
      runFrames();
      expect(document.title).toBe("shell");

      workspace.setActiveLeaf(made.next);
      title("build");
      workspace.setActiveLeaf(view.leaf);
      // When a tab is activated, Obsidian reads its current display text.
      updateTitle();
      expect(document.title).toBe("build");
      title("shell");
      runFrames();
      expect(document.title).toBe("shell");
      expect(requestUpdateLayout).not.toHaveBeenCalled();
    });

    it.for(["another window", "a hidden note in the popout"])(
      "updates the selected popout tab's window title while %s has focus",
      async (focus, { onTestFinished }) => {
        const {
            made,
            requestUpdateLayout,
            selectTab,
            tabText,
            title,
            updateTitle,
            view,
            workspace,
          } = await openTitles(),
          {
            frame,
            iframe,
            popout,
            updateTitle: updatePopoutTitle,
          } = moveToPopout(view);
        onTestFinished(() => {
          iframe.remove();
          view.contentEl.remove();
        });
        workspace.setActiveLeaf(view.leaf);
        if (focus === "another window") {
          workspace.setActiveLeaf(made.next);
        } else {
          const note = noteTab(view, "Popout notes");
          selectTab(note, view.leaf);
          workspace.setActiveLeaf(note);
          selectTab(view.leaf, note);
        }
        title("popout build");
        expect(frame).toHaveBeenCalledOnce();
        frame.mock.calls[0]?.[0](0);
        expect(tabText.textContent).toBe("popout build");
        expect(popout.document.title).toBe("popout build");
        expect(updatePopoutTitle).toHaveBeenCalledOnce();
        expect(updateTitle).not.toHaveBeenCalled();
        expect(requestUpdateLayout).not.toHaveBeenCalled();
      },
    );

    it("uses the full redraw if the active window has no title updater", async () => {
      const { drawn, requestUpdateLayout, title, titleEl, workspace } =
        await openTitles();
      Object.assign(workspace, { updateTitle: undefined });
      title("fallback");
      runFrames();
      expect(drawn()).toEqual(["fallback"]);
      expect(titleEl.textContent).toBe("fallback");
      expect(requestUpdateLayout).toHaveBeenCalledOnce();
    });

    it("returns the new display text before drawing the header", async () => {
      const { drawn, title, view } = await openTitles();
      title("vim");
      expect(view.getDisplayText()).toBe("vim");
      expect(drawn()).toEqual([]);
      runFrames();
      expect(drawn()).toEqual(["vim"]);
    });

    it("draws the title by the deadline when no frame comes", async () => {
      const { drawn, title } = await openTitles();
      title("vim");
      vi.advanceTimersByTime(249);
      expect(drawn()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(drawn()).toEqual(["vim"]);
      runFrames();
      vi.advanceTimersByTime(500);
      expect(drawn()).toEqual(["vim"]);
    });

    it.for(["closed", "missing requestAnimationFrame"])(
      "uses the main-window deadline when the popout cannot supply frames (%s)",
      async (reason, { onTestFinished }) => {
        const { drawn, requestUpdateLayout, title, view } = await openTitles(),
          { frame, iframe, popout } = moveToPopout(view);
        onTestFinished(() => {
          Object.assign(popout, { closed: false });
          iframe.remove();
          view.contentEl.remove();
        });
        if (reason === "closed") {
          // The view still belongs to the old window while its tab migrates.
          Object.assign(popout, { closed: true });
        } else {
          Object.assign(popout, { requestAnimationFrame: undefined });
        }
        title("working");
        title("done");
        expect(frame).not.toHaveBeenCalled();
        expect(frames.size).toBe(0);
        vi.advanceTimersByTime(249);
        expect(drawn()).toEqual([]);
        vi.advanceTimersByTime(1);
        expect(drawn()).toEqual(["done"]);
        expect(requestUpdateLayout).not.toHaveBeenCalled();
      },
    );

    it.for([true, false])(
      "draws a migrated tab in a hidden main window or waits for its frame (hidden %s)",
      async (hidden, { onTestFinished }) => {
        const { drawn, title, view } = await openTitles(),
          { frame, iframe } = moveToPopout(view);
        onTestFinished(() => {
          iframe.remove();
          view.contentEl.remove();
        });
        title("working");
        vi.advanceTimersByTime(200);
        title("done");
        vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
        document.body.append(view.contentEl);
        expect(frame).toHaveBeenCalledOnce();
        frame.mock.calls[0]?.[0](0);
        expect(drawn()).toEqual(hidden ? ["done"] : []);
        expect(frames.size).toBe(hidden ? 0 : 1);
        runFrames();
        expect(drawn()).toEqual(["done"]);
        vi.advanceTimersByTime(2000);
        expect(vi.getTimerCount()).toBe(0);
        expect(frames.size).toBe(0);
        expect(drawn()).toEqual(["done"]);
      },
    );

    it("uses the popout's frame and recovers a pending title when that window closes", async ({
      onTestFinished,
    }) => {
      const { drawn, title, view, updateTitle } = await openTitles(),
        {
          frame,
          iframe,
          popout,
          updateTitle: updatePopoutTitle,
        } = moveToPopout(view);
      onTestFinished(() => {
        iframe.remove();
        view.contentEl.remove();
      });
      title("popout");
      runFrames();
      expect(drawn()).toEqual([]);
      expect(frame).toHaveBeenCalledOnce();
      frame.mock.calls[0]?.[0](0);
      expect(drawn()).toEqual(["popout"]);
      expect(popout.document.title).toBe("popout");
      expect(updatePopoutTitle).toHaveBeenCalledOnce();
      expect(updateTitle).not.toHaveBeenCalled();

      title("back in main");
      expect(frame).toHaveBeenCalledTimes(2);
      const cancelFrame = vi.spyOn(popout, "cancelAnimationFrame");
      document.body.append(view.contentEl);
      iframe.remove();
      expect(popout.closed).toBe(true);
      vi.advanceTimersByTime(250);
      expect(cancelFrame).not.toHaveBeenCalled();
      expect(drawn()).toEqual(["popout"]);
      expect(frames.size).toBe(1);
      runFrames();
      expect(drawn()).toEqual(["popout", "back in main"]);
      expect(document.title).toBe("back in main");
      expect(updateTitle).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(2000);
      expect(frames.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(drawn()).toEqual(["popout", "back in main"]);
      title("next prompt");
      runFrames();
      expect(drawn()).toEqual(["popout", "back in main", "next prompt"]);
      expect(document.title).toBe("next prompt");
    });

    it("cancels the frame and fallback on close, including late emulator cleanup", async () => {
      const { drawn, title, view } = await openTitles();
      title("vim");
      view.unload();
      await tick();
      expect(frames.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      runFrames();
      vi.advanceTimersByTime(500);
      expect(drawn()).toEqual([]);
    });

    it("calls titleChanged once per change of the shown title", async () => {
      const { title, updateHeader, view } = await openTitles("animated");
      const presenter = vi.mocked(TabStatusPresenter).mock.results.at(-1);
      expect.assert(presenter?.type === "return");
      const changed = vi.spyOn(presenter.value, "titleChanged");
      view["state"] = TerminalView.State.DEFAULT;
      title("compiling");
      title("done");
      title("done");
      runFrames();
      expect(changed).toHaveBeenCalledOnce();
      updateHeader.mockClear();
      title("compiling");
      title("done");
      // Saving the layout can read the title that is still on the tab.
      expect(view.getDisplayText()).toBe("done");
      runFrames();
      expect(changed).toHaveBeenCalledOnce();
      expect(updateHeader).not.toHaveBeenCalled();
      title("shell");
      runFrames();
      expect(changed).toHaveBeenCalledTimes(2);
    });

    it("uses a synchronous profile redraw to show a pending title", async () => {
      const { drawn, requestSaveLayout, requestUpdateLayout, title, view } =
        await openTitles();
      title("starting");
      runFrames();
      title("shell");
      expect(drawn()).toEqual(["starting"]);
      expect(frames.size).toBe(1);
      view["state"] = {
        ...view["state"],
        profile: { ...Settings.Profile.DEFAULTS.integrated, name: "Build" },
      };
      expect(drawn()).toEqual(["starting", "shell"]);
      expect(requestUpdateLayout).toHaveBeenCalledOnce();
      expect(frames.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      runFrames();
      vi.advanceTimersByTime(2000);
      expect(drawn()).toEqual(["starting", "shell"]);
      expect(requestSaveLayout).not.toHaveBeenCalled();
    });
  });

  it.each(Settings.TAB_STATUSES)(
    "slides a new title in under Animated only, and never the first title a tab is drawn with: %s",
    async (tabStatus) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { header, title, updateHeader, view } =
          await openTerminal(tabStatus),
        sliding = (): boolean =>
          header.hasAttribute("data-terminal-title-change");
      // The first title the view gives its tab, as when Obsidian sets its state.
      view["state"] = TerminalView.State.DEFAULT;
      expect(updateHeader).toHaveBeenCalled();
      expect(sliding(), tabStatus).toBe(false);
      updateHeader.mockClear();

      // The program names itself: the header is drawn again, with the new title.
      title("vim");
      runFrames();
      expect(updateHeader).toHaveBeenCalledOnce();
      expect(sliding(), tabStatus).toBe(tabStatus === "animated");
      vi.runAllTimers();
      expect(sliding()).toBe(false);

      // The same title again is no change.
      title("vim");
      runFrames();
      expect(sliding()).toBe(false);
      // A rename is one.
      title("htop");
      runFrames();
      expect(sliding(), tabStatus).toBe(tabStatus === "animated");
      vi.runAllTimers();
      expect(sliding()).toBe(false);
    },
  );

  it("shows a finish as unread until the user looks, by coming to the terminal or back to its window", async () => {
    const { header, lookedAt, osc, view } = await openTerminal("still"),
      status = (): string | null => header.getAttribute("data-terminal-status");
    osc(7501, "state=done");
    runFrames();
    expect(status()).toBe("done");

    // Focus without looking (the window is behind another) changes nothing.
    view.contentEl.dispatchEvent(new FocusEvent("focusin"));
    expect(status()).toBe("done");
    lookedAt.mockReturnValue(true);
    view.contentEl.dispatchEvent(new FocusEvent("focusin"));
    expect(status()).toBe("seen");

    // Looked at while it arrives: seen at once, and the next one is news.
    osc(7501, "state=done");
    runFrames();
    expect(status()).toBe("seen");
    lookedAt.mockReturnValue(false);
    osc(7501, "state=done");
    runFrames();
    expect(status()).toBe("done");
    lookedAt.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    expect(status()).toBe("seen");
  });

  it("drops working when the program ends, and everything when the terminal closes", async () => {
    const { exit, header, osc, registered, state, view } =
      await openTerminal("still");
    osc(7501, "state=working");
    runFrames();
    expect(header.getAttribute("data-terminal-status")).toBe("working");

    exit.resolve(0);
    await tick();
    runFrames();
    expect(header.hasAttribute("data-terminal-status")).toBe(false);

    osc(7501, "state=error");
    runFrames();
    expect(header.getAttribute("data-terminal-status")).toBe("error");
    const handlers = [...registered];
    view.unload();
    await tick();
    // The header belongs to the leaf and outlives the view.
    expect(header.getAttributeNames()).toEqual([]);
    expect(state()).toMatchObject({ focusListeners: 0, handlers: [] });
    for (const handler of handlers) {
      expect(handler.dispose).toHaveBeenCalledOnce();
    }
  });

  it("lets the terminal that replaced another speak for the tab alone", async () => {
    const { closing, header, osc, registered, view } =
        await openTerminal("still"),
      status = (): string | null => header.getAttribute("data-terminal-status"),
      gone = deferred();
    osc(7501, "state=done");
    runFrames();
    expect(status()).toBe("done");
    const [before] = registered;

    // A restart: the new terminal is there before the old program is gone.
    closing.until = gone.promise;
    view["startEmulator"](false);
    await tick();
    expect(registered.map(({ key }) => key)).toEqual([
      ...SHOWING.handlers,
      ...SHOWING.handlers,
    ]);
    // What the program before it reported is not the new one's status.
    expect(status()).toBeNull();
    registered[3]?.run("state=working");
    runFrames();
    expect(status()).toBe("working");

    // The last words of the old program, and its end, change nothing.
    before?.run("state=error");
    runFrames();
    expect(status()).toBe("working");
    gone.resolve(undefined);
    await tick();
    runFrames();
    expect(registered.map(({ key }) => key)).toEqual(SHOWING.handlers);
    expect(status()).toBe("working");
  });

  it("stops following its window when the view closes or Program status goes to None", async () => {
    const { context, follow, view } = await openTerminal("still"),
      unfollow = (): ReturnType<typeof vi.fn> | undefined => {
        const last = follow.mock.results.at(-1);
        return last?.type === "return" ? last.value : undefined;
      };
    expect(follow).toHaveBeenCalledOnce();
    expect(unfollow()).not.toHaveBeenCalled();
    setTabStatus(context, "none");
    expect(unfollow()).toHaveBeenCalledOnce();

    setTabStatus(context, "animated");
    expect(follow).toHaveBeenCalledTimes(2);
    expect(unfollow()).not.toHaveBeenCalled();
    view.unload();
    expect(unfollow()).toHaveBeenCalledOnce();
  });

  it("takes a status that waits for a frame along when the terminal moves to another window, until Program status goes to None", async () => {
    const { context, header, moveTo, osc } = await openTerminal("still"),
      queued: FrameRequestCallback[] = [],
      // A window with frames of its own, as a pop-out or the main window is.
      other = {
        cancelAnimationFrame: vi.fn<(handle: number) => void>(),
        closed: false,
        document: { hidden: false },
        requestAnimationFrame: vi.fn((callback: FrameRequestCallback) =>
          queued.push(callback),
        ),
      };
    osc(7501, "state=working");
    expect(frames.size).toBe(1);

    // The tab is dragged to the other window before that frame comes, and
    // the window it left may close without ever running it.
    moveTo(other);
    expect(frames.size).toBe(0);
    for (const callback of queued) callback(0);
    expect(header.getAttribute("data-terminal-status")).toBe("working");

    setTabStatus(context, "none");
    moveTo(window);
    expect(other.requestAnimationFrame).toHaveBeenCalledOnce();
    expect(frames.size).toBe(0);
  });
  describe("the program's logo", () => {
    const DWELL = PROGRAM_FACE_DWELL_MILLISECONDS,
      WAIT = PROGRAM_NAME_PROMPT_MILLISECONDS,
      CLAUDE = "terminal:tab-app-claude",
      LAZYGIT = "terminal:tab-app-lazygit",
      SECRET = "hunter2-secret";

    /** A terminal with Program icon on or off, on the fake timers of the dwell. */
    async function openWithLogo(
      tabStatus: Settings.TabStatus = "still",
      showProgramIcon = true,
      made?: ReturnType<typeof makeTerminalContext>,
    ) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const opened = await openTerminal(tabStatus, {
        ...(made === undefined ? {} : { made }),
        settings: { showProgramIcon },
      });
      return opened;
    }

    /** What `addIcon` was asked to register, by id. */
    const addedIds = (add: {
      readonly mock: { readonly calls: readonly (readonly unknown[])[] };
    }): readonly unknown[] => add.mock.calls.map((call) => call[0]);

    it.each([false, true])(
      "with Program icon %s: off is the terminal's icon and nothing of the feature, on is the program's logo",
      async (on) => {
        const add = vi.spyOn(library, "addIcon"),
          { detect, onForegroundProgram, osc, view } = await openWithLogo(
            "still",
            on,
          );
        detect("lazygit");
        vi.advanceTimersByTime(DWELL);
        expect(view.getIcon()).toBe(on ? LAZYGIT : BEZEL_ICON);
        osc(7501, "state=working:app=claude");
        runFrames();
        expect(view.getIcon()).toBe(on ? CLAUDE : BEZEL_ICON);
        if (on) {
          expect(onForegroundProgram).toHaveBeenCalledOnce();
          expect(addedIds(add)).toEqual([LAZYGIT, CLAUDE]);
        } else {
          // Not asked, not drawn, not waited for.
          expect(onForegroundProgram).not.toHaveBeenCalled();
          expect(add).not.toHaveBeenCalled();
          expect(vi.getTimerCount()).toBe(0);
        }
      },
    );

    it("shows a detected program only after the dwell, and the terminal's icon again at once when the shell is back", async () => {
      const { detect, drawn, updateHeader, view } = await openWithLogo();
      updateHeader.mockClear();
      detect("node", "/opt/homebrew/bin/codex");
      vi.advanceTimersByTime(DWELL - 1);
      expect(view.getIcon()).toBe(BEZEL_ICON);
      expect(updateHeader).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(drawn()).toEqual(["terminal:tab-app-openai"]);
      detect();
      expect(drawn()).toEqual(["terminal:tab-app-openai", BEZEL_ICON]);
    });

    it("never changes the tab for a short or an unknown program", async () => {
      const { detect, updateHeader, view } = await openWithLogo();
      updateHeader.mockClear();
      for (const argv of [["ls"], ["git", "status"], ["sleep", "0.1"]]) {
        detect(...argv);
        vi.advanceTimersByTime(DWELL * 4);
        detect();
      }
      detect("lazygit");
      vi.advanceTimersByTime(DWELL - 50);
      detect();
      vi.runAllTimers();
      expect(updateHeader).not.toHaveBeenCalled();
      expect(view.getIcon()).toBe(BEZEL_ICON);
    });

    it("registers a logo before Obsidian draws it, and draws the terminal's icon when it cannot be registered", async () => {
      const add = vi.spyOn(library, "addIcon"),
        error = vi.spyOn(self.console, "error").mockImplementation(() => {}),
        { detect, drawn, registeredWhenDrawn, updateHeader, view } =
          await openWithLogo();
      updateHeader.mockClear();
      registeredWhenDrawn.splice(0);
      detect("claude");
      vi.advanceTimersByTime(DWELL);
      expect(drawn()).toEqual([CLAUDE]);
      expect(registeredWhenDrawn).toEqual([true]);
      expect(add).toHaveBeenCalledOnce();

      add.mockImplementationOnce(() => {
        throw new TypeError("not XML");
      });
      detect("lazygit");
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe(BEZEL_ICON);
      expect(drawn().at(-1)).toBe(BEZEL_ICON);
      expect(error).toHaveBeenCalledOnce();
    });

    it("lets what a program names itself by win over the program detected", async () => {
      const { detect, osc, view } = await openWithLogo();
      detect("tmux");
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe("terminal:tab-app-tmux");
      osc(7501, "state=working:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      osc(7501, "state=working:app=nope");
      runFrames();
      expect(view.getIcon()).toBe("terminal:tab-app-tmux");
    });

    it("shows a detected program's logo under Program status None too, with no status on the header", async () => {
      const add = vi.spyOn(library, "addIcon"),
        { detect, header, osc, view } = await openWithLogo("none");
      detect("claude");
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe(CLAUDE);
      expect(add.mock.calls[0]?.[1]).toContain('class="tts tts-set-face"');
      expect(header.getAttributeNames()).toEqual(["data-terminal-size"]);
      // A program's own name is not heard under None.
      expect(osc(7501, "state=working:app=openai")).toEqual([]);
      expect(view.getIcon()).toBe(CLAUDE);
    });

    it("goes back to the terminal's icon when the program exits, and stays there for a status kept after it", async () => {
      const { exit, osc, view } = await openWithLogo();
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      exit.resolve(0);
      await tick();
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      // The finished record stays, and frames come; a late word too.
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
    });

    it("never shows a name whose status is announced after the shell's line", async () => {
      const { detect, osc, view } = await openWithLogo();
      // The program's last word and its exit come in one frame.
      osc(7501, "state=done:app=claude");
      detect();
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
    });

    it("drops the name when its program's group leaves, though its Done stays", async () => {
      const { detect, detectIn, osc, view } = await openWithLogo();
      detectIn(1, "node", "./my-agent.js");
      vi.advanceTimersByTime(DWELL);
      osc(7501, "state=working:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      osc(7501, "state=done:app=claude");
      detect();
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      // A nested shell, then a new program that does not name itself.
      detectIn(2, "bash", "--norc");
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      detectIn(3, "htop");
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe("terminal:tab-app-htop");
    });

    it("shows the name again when the job comes back with fg, a prompt between", async () => {
      const { detect, detectIn, osc, view } = await openWithLogo();
      detectIn(1, "node", "./my-agent.js");
      // Done: an agent's resting state, which a prompt keeps.
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      // Ctrl-Z: the shell is back and marks its prompt.
      detect();
      osc(133, "A");
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      detectIn(1, "node", "./my-agent.js");
      expect(view.getIcon()).toBe(CLAUDE);
    });

    it("drops the name at the shell's next prompt where the host never reports, and keeps it dropped when Program icon comes back", async () => {
      const { context, osc, view } = await openWithLogo();
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      osc(133, "A");
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      mutateSettings(context, { showProgramIcon: false });
      mutateSettings(context, { showProgramIcon: true });
      expect(view.getIcon()).toBe(BEZEL_ICON);
    });

    it("gives a status announced after the next group's line to the group it was said under", async () => {
      // REVIEWPROBE-1: `agent; sleep 100`, with the agent's Done flushed late.
      const { detectIn, osc, view } = await openWithLogo();
      detectIn(1, "node", "./my-agent.js");
      vi.advanceTimersByTime(DWELL);
      osc(7501, "state=working:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      // No frame runs between them, as in a covered window.
      osc(7501, "state=done:app=claude");
      detectIn(2, "sleep", "100");
      expect(view.getIcon()).toBe(BEZEL_ICON);
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      // The agent's own job again, with fg.
      detectIn(1, "node", "./my-agent.js");
      expect(view.getIcon()).toBe(CLAUDE);
    });

    it("drops the name of a status and the prompt after it that come in one frame", async () => {
      const { osc, view } = await openWithLogo();
      osc(7501, "state=done:app=claude");
      osc(133, "A");
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
    });

    it("drops the name at a prompt that came while Program icon was off", async () => {
      const { context, osc, view } = await openWithLogo();
      osc(7501, "state=done:app=claude");
      runFrames();
      mutateSettings(context, { showProgramIcon: false });
      osc(133, "A");
      runFrames();
      mutateSettings(context, { showProgramIcon: true });
      expect(view.getIcon()).toBe(BEZEL_ICON);
    });

    it("keeps Node.js for npx through npm's renames of its process", async () => {
      const { detectIn, view } = await openWithLogo();
      detectIn(1, "node", "/opt/homebrew/opt/node/bin/npx", "-c", "sleep 2");
      vi.advanceTimersByTime(51);
      detectIn(1, "npm", "", "", "");
      vi.advanceTimersByTime(50);
      detectIn(1, "npm exec", "", "", "");
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe("terminal:tab-app-node");
    });

    it("draws the terminal's icon and registers nothing once the plugin's unload ran, last registered first", async () => {
      const add = vi.spyOn(library, "addIcon"),
        { detect, made, view } = await openWithLogo();
      detect("claude");
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe(CLAUDE);
      expect(add).toHaveBeenCalledOnce();
      // Obsidian's `Component.unload` pops what the plugin registered.
      const unloads = vi
        .mocked(made.context)
        .register.mock.calls.map(([callback]) => callback);
      for (const callback of unloads.reverse()) {
        callback();
      }
      expect(registeredIcon(CLAUDE)).toBeNull();
      // `unregisterView` then saves the layout: the view's icon is asked.
      expect(view.getIcon()).toBe(BEZEL_ICON);
      expect(add).toHaveBeenCalledOnce();
      expect(registeredIcon(CLAUDE)).toBeNull();
    });

    it("shows nothing of the terminal before a restart: the new one starts with the terminal's icon", async () => {
      const { closing, detect, foregroundListeners, view } =
          await openWithLogo(),
        gone = deferred();
      detect("claude");
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe(CLAUDE);

      closing.until = gone.promise;
      view["startEmulator"](false);
      await tick();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      // Both still listen; only the new terminal speaks for the tab.
      expect(foregroundListeners.size).toBe(2);
      const [old] = foregroundListeners;
      old?.({ argv: ["lazygit"] });
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe(BEZEL_ICON);
      gone.resolve(undefined);
      await tick();
      expect(foregroundListeners.size).toBe(1);
      detect("lazygit");
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe(LAZYGIT);
    });

    it("draws the terminal's icon at once when Program icon is turned off, stops listening, and starts again from the program's own name when turned on", async () => {
      const {
        context,
        detectIn,
        drawn,
        foregroundListeners,
        osc,
        replay,
        updateHeader,
        view,
      } = await openWithLogo();
      replay.on = true;
      detectIn(1, "lazygit");
      vi.advanceTimersByTime(DWELL);
      osc(7501, "state=working:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      updateHeader.mockClear();

      mutateSettings(context, { showProgramIcon: false });
      expect(drawn()).toEqual([BEZEL_ICON]);
      expect(foregroundListeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      detectIn(1, "lazygit");
      vi.runAllTimers();
      expect(view.getIcon()).toBe(BEZEL_ICON);

      // On again: the name the program gave is there as soon as the host's
      // replayed line puts its group in front.
      mutateSettings(context, { showProgramIcon: true });
      await tick();
      expect(view.getIcon()).toBe(CLAUDE);
      expect(drawn().at(-1)).toBe(CLAUDE);
      expect(foregroundListeners.size).toBe(1);
    });

    it("shows a found program's logo again after Program icon goes off and on", async () => {
      const { context, detectIn, replay, view } = await openWithLogo();
      replay.on = true;
      detectIn(1, "lazygit");
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe(LAZYGIT);
      mutateSettings(context, { showProgramIcon: false });
      mutateSettings(context, { showProgramIcon: true });
      await tick();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe(LAZYGIT);
    });

    it("does not give a name to the program that followed it, after off and on", async () => {
      const {
        context,
        detect,
        detectIn,
        drawn,
        osc,
        replay,
        updateHeader,
        view,
      } = await openWithLogo();
      replay.on = true;
      detectIn(1, "node", "./my-agent.js");
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      // The agent exits; its Done stays past the prompt.
      detect();
      osc(133, "A");
      runFrames();
      detectIn(2, "htop");
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe("terminal:tab-app-htop");
      updateHeader.mockClear();

      mutateSettings(context, { showProgramIcon: false });
      mutateSettings(context, { showProgramIcon: true });
      await tick();
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe("terminal:tab-app-htop");
      expect(drawn()).not.toContain(CLAUDE);
    });

    it("the same with no prompt mark, the program gone while off", async () => {
      const { context, detectIn, drawn, osc, replay, updateHeader, view } =
        await openWithLogo();
      replay.on = true;
      detectIn(1, "node", "./my-agent.js");
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      updateHeader.mockClear();

      mutateSettings(context, { showProgramIcon: false });
      detectIn(2, "htop");
      mutateSettings(context, { showProgramIcon: true });
      await tick();
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe("terminal:tab-app-htop");
      expect(drawn()).not.toContain(CLAUDE);
    });

    it("shows a suspended job's name with fg after off and on", async () => {
      const { context, detect, detectIn, osc, replay, view } =
        await openWithLogo();
      replay.on = true;
      detectIn(1, "node", "./my-agent.js");
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      // Ctrl-Z: the shell is back.
      detect();
      mutateSettings(context, { showProgramIcon: false });
      mutateSettings(context, { showProgramIcon: true });
      await tick();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      detectIn(1, "node", "./my-agent.js");
      expect(view.getIcon()).toBe(CLAUDE);
    });

    it("drops the name at a prompt under ssh, though its Done stays", async () => {
      const { context, detectIn, osc, replay, view } = await openWithLogo();
      replay.on = true;
      detectIn(1, "ssh", "host");
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      // The remote shell marks its prompt; ssh stays in front.
      osc(133, "A");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      vi.advanceTimersByTime(WAIT);
      expect(view.getIcon()).toBe(BEZEL_ICON);
      mutateSettings(context, { showProgramIcon: false });
      mutateSettings(context, { showProgramIcon: true });
      await tick();
      expect(view.getIcon()).toBe(BEZEL_ICON);
    });

    it("shows a name given before the program was found, from its next identical status", async () => {
      const { detect, detectIn, osc, view } = await openWithLogo();
      detect();
      osc(7501, "state=working:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      detectIn(1, "node", "./my-agent.js");
      // The same status, now under the program's group: nothing it shows
      // changes, and it still names the program.
      osc(7501, "state=working:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
    });

    it("keeps the name under ssh when the program says the same again inside the wait", async () => {
      const { detectIn, osc, view } = await openWithLogo();
      detectIn(1, "ssh", "host");
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      osc(133, "A");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      vi.advanceTimersByTime(WAIT - 1);
      osc(7501, "state=done:app=claude");
      runFrames();
      vi.advanceTimersByTime(WAIT);
      expect(view.getIcon()).toBe(CLAUDE);
    });

    it("shows the name again where the host never reports, when the program says the same after a prompt", async () => {
      const { osc, view } = await openWithLogo();
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
      osc(133, "A");
      runFrames();
      expect(view.getIcon()).toBe(BEZEL_ICON);
      osc(7501, "state=done:app=claude");
      runFrames();
      expect(view.getIcon()).toBe(CLAUDE);
    });

    it("keeps one icon for 60 s of a title that changes every 100 ms, and registers it once", async () => {
      const add = vi.spyOn(library, "addIcon"),
        { detect, drawn, title, updateHeader } = await openWithLogo("animated");
      detect("claude");
      vi.advanceTimersByTime(DWELL);
      updateHeader.mockClear();
      for (let step = 0; step < 600; step++) {
        title(`${"⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[step % 10] ?? ""} Claude Code`);
        if (step % 20 === 0) {
          detect("claude");
        }
        runFrames();
        vi.advanceTimersByTime(100);
      }
      expect(new Set(drawn())).toEqual(new Set([CLAUDE]));
      expect(drawn().length).toBeGreaterThan(0);
      expect(addedIds(add)).toEqual([CLAUDE]);
    });

    it("slides no title in for a change of the icon alone", async () => {
      const { detect, drawn, header, title, view } =
          await openWithLogo("animated"),
        sliding = (): boolean =>
          header.hasAttribute("data-terminal-title-change");
      // The first title the view gives its tab.
      view["state"] = TerminalView.State.DEFAULT;
      detect("claude");
      vi.advanceTimersByTime(DWELL);
      expect(drawn().at(-1)).toBe(CLAUDE);
      expect(sliding()).toBe(false);
      detect();
      expect(drawn().at(-1)).toBe(BEZEL_ICON);
      expect(sliding()).toBe(false);
      // A new title still slides in.
      title("vim");
      runFrames();
      expect(sliding()).toBe(true);
    });

    it("never puts the argv anywhere but the face: no log, no header, no title", async () => {
      const spies = (["debug", "error", "info", "log", "warn"] as const).map(
          (method) => vi.spyOn(self.console, method),
        ),
        { detect, header, view } = await openWithLogo("animated");
      detect("mysql", `-p${SECRET}`);
      vi.advanceTimersByTime(DWELL);
      detect("claude", SECRET);
      vi.advanceTimersByTime(DWELL);
      expect(view.getIcon()).toBe(CLAUDE);
      for (const spy of spies) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
      }
      expect(header.outerHTML).not.toContain(SECRET);
      expect(view.getDisplayText()).not.toContain(SECRET);
      expect(JSON.stringify(view.getState())).not.toContain(SECRET);
    });

    it("leaves nothing behind after 20 terminals opened and closed: no listener, no timer, one registration per logo, and every one removed as the plugin unloads", async () => {
      const add = vi.spyOn(library, "addIcon"),
        made = makeTerminalContext({ tabStatus: "still" }),
        listeners: number[] = [],
        timers: number[] = [];
      for (let cycle = 0; cycle < 20; cycle++) {
        const { detect, foregroundListeners, osc, view } = await openWithLogo(
          "still",
          true,
          made,
        );
        detect(cycle % 2 === 0 ? "claude" : "lazygit");
        vi.advanceTimersByTime(DWELL);
        osc(7501, "state=working:app=claude");
        runFrames();
        detect("nvim");
        view.unload();
        await tick();
        runFrames();
        listeners.push(foregroundListeners.size);
        timers.push(vi.getTimerCount());
      }
      expect(listeners).toEqual(Array.from({ length: 20 }, () => 0));
      expect(timers).toEqual(Array.from({ length: 20 }, () => 0));
      expect([...addedIds(add)].sort()).toEqual([CLAUDE, LAZYGIT]);
      // The plugin unloads: what it registered goes.
      expect(registeredIcon(CLAUDE)).not.toBeNull();
      const unloads = vi.mocked(made.context).register.mock.calls;
      expect(unloads).toHaveLength(1);
      for (const [callback] of unloads) {
        callback();
      }
      for (const id of [CLAUDE, LAZYGIT]) {
        expect(registeredIcon(id), id).toBeNull();
      }
    });
  });
});

describe("TerminalView.dressUnloadedTabs", () => {
  /**
   * A tab whose view Obsidian has not loaded yet: the leaf answers to the
   * terminal's type (`getLeavesOfType` is mocked to say so), its header has
   * that type, and its view is not a `TerminalView` but what Obsidian puts
   * in its place, which holds the icon id saved with the layout.
   *
   * @param saved that id, or `null` when the layout has none
   * @param drawn whether its icon is on the tab; an id that is no longer
   *   registered draws nothing
   */
  function unloadedTab(
    saved: string | null = "lucide-terminal",
    drawn = saved !== null,
  ) {
    const leaf = new WorkspaceLeaf(),
      header = document.createElement("div"),
      icon = header
        .appendChild(document.createElement("div"))
        .appendChild(document.createElement("div")),
      view = {
        getIcon(): string {
          return this.icon || "lucide-file";
        },
        icon: saved ?? "",
      };
    header.setAttribute("data-type", "terminal:terminal");
    icon.className = "workspace-tab-header-inner-icon";
    if (saved !== null && drawn) {
      drawIcon(icon, saved);
    }
    Object.assign(leaf, { tabHeaderEl: header, view });
    return { leaf, header, icon, view };
  }

  /**
   * What Obsidian does whenever it updates a tab's header, as when the tab
   * is pinned, linked or moved: it draws the icon its view names.
   */
  function redraw(tab: ReturnType<typeof unloadedTab>): void {
    setIcon(tab.icon, tab.view.getIcon());
  }

  /** Draws an icon as Obsidian does: in place of the one before it, marked with its id. */
  function drawIcon(parent: HTMLElement, id: string): void {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.classList.add("svg-icon", id);
    parent.replaceChildren(svg);
  }

  afterEach(() => {
    // The mock belongs to the module: what a test made it do would stay.
    vi.mocked(setIcon).mockReset();
  });

  function loadedTab(context: TerminalPlugin) {
    const made = makeTerminalLeaf(context),
      header = document.createElement("div");
    Object.assign(made.leaf, { tabHeaderEl: header });
    return { ...made, header };
  }

  it.each(Settings.TAB_STATUSES)(
    "writes the size of 21 px on a tab whose view is not loaded, under %s",
    (tabStatus) => {
      const { context, workspace } = makeTerminalContext({ tabStatus }),
        first = unloadedTab(),
        second = unloadedTab(),
        listed = vi
          .spyOn(workspace, "getLeavesOfType")
          .mockReturnValue([first.leaf, second.leaf]);

      TerminalView.dressUnloadedTabs(context);

      expect(listed).toHaveBeenCalledExactlyOnceWith(
        TerminalView.type.namespaced(context),
      );
      expect(first.header.getAttribute("data-terminal-size")).toBe("21");
      expect(second.header.getAttribute("data-terminal-size")).toBe("21");
      // The size and no other attribute: the tab shows no status.
      expect(first.header.getAttributeNames()).toEqual([
        "data-type",
        "data-terminal-size",
      ]);
    },
  );

  /** Every icon a layout can have saved a terminal tab with, and none. */
  const SAVED = [
    ["3.28.0's terminal icon", "lucide-terminal"],
    ["the rounded square", "terminal:tab-tile"],
    ["the icon with a raised border", "terminal:tab-bezel"],
    ["an icon of another kind", "lucide-file"],
    ["no icon", null],
  ] as const;

  it.each(SAVED)(
    "brings a tab saved with %s to the icon of the current Program status",
    (_what, saved) => {
      for (const tabStatus of Settings.TAB_STATUSES) {
        const { context, workspace } = makeTerminalContext({ tabStatus }),
          tab = unloadedTab(saved),
          id = TAB_ICONS[tabStatus];
        vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([tab.leaf]);
        vi.mocked(setIcon).mockClear();

        TerminalView.dressUnloadedTabs(context);

        expect(tab.view.icon, tabStatus).toBe(id);
        // Drawn where another icon, or none, is on the tab.
        expect(vi.mocked(setIcon).mock.calls, tabStatus).toEqual(
          saved === id ? [] : [[tab.icon, id]],
        );
      }
    },
  );

  it.each([
    ["drawn", true],
    ["no longer registered", false],
  ] as const)(
    "brings a tab saved with a program's logo, %s, to the terminal's icon of the current Program status",
    (_what, drawn) => {
      for (const tabStatus of Settings.TAB_STATUSES) {
        const { context, workspace } = makeTerminalContext({ tabStatus }),
          tab = unloadedTab("terminal:tab-app-claude", drawn),
          id = TAB_ICONS[tabStatus];
        vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([tab.leaf]);
        vi.mocked(setIcon).mockClear();

        TerminalView.dressUnloadedTabs(context);

        // The next layout it is saved with names the terminal's icon.
        expect(tab.view.icon, tabStatus).toBe(id);
        expect(vi.mocked(setIcon).mock.calls, tabStatus).toEqual([
          [tab.icon, id],
        ]);
        redraw(tab);
        expect(vi.mocked(setIcon).mock.calls.at(-1), tabStatus).toEqual([
          tab.icon,
          id,
        ]);
      }
    },
  );

  it.each(Settings.TAB_STATUSES)(
    "leaves an icon that is already the one of %s, and writes nothing on a view that names it",
    (tabStatus) => {
      const { context, workspace } = makeTerminalContext({ tabStatus }),
        tab = unloadedTab(tabIconId(context, { tabStatus })),
        before = tab.icon.firstElementChild;
      expect(tab.view.icon).toBe(TAB_ICONS[tabStatus]);
      vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([tab.leaf]);
      vi.mocked(setIcon).mockClear();
      // Not even written with what it holds: the view is Obsidian's.
      Object.freeze(tab.view);

      expect(() => {
        TerminalView.dressUnloadedTabs(context);
      }).not.toThrow();

      expect(setIcon).not.toHaveBeenCalled();
      expect(tab.icon.firstElementChild).toBe(before);
    },
  );

  it.each(Settings.TAB_STATUSES)(
    "keeps the icon of %s on a never-opened tab that Obsidian draws again",
    (tabStatus) => {
      const { context, workspace } = makeTerminalContext({ tabStatus }),
        tab = unloadedTab("lucide-terminal"),
        id = TAB_ICONS[tabStatus];
      vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([tab.leaf]);
      vi.mocked(setIcon).mockImplementation(drawIcon);

      TerminalView.dressUnloadedTabs(context);
      redraw(tab);

      expect(tab.view.icon).toBe(id);
      expect(vi.mocked(setIcon).mock.lastCall).toEqual([tab.icon, id]);
    },
  );

  it("gives a never-opened tab its icon back when the saved one is no longer registered", () => {
    const { context, workspace } = makeTerminalContext({ tabStatus: "none" }),
      tab = unloadedTab("terminal:tab-gone", false);
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([tab.leaf]);
    vi.mocked(setIcon).mockClear();

    TerminalView.dressUnloadedTabs(context);

    expect(tab.view.icon).toBe(TILE_ICON);
    expect(vi.mocked(setIcon).mock.calls).toEqual([[tab.icon, TILE_ICON]]);
  });

  it("names the icon also for a never-opened tab whose header cannot be reached", () => {
    const { context, workspace } = makeTerminalContext({ tabStatus: "none" }),
      saved = unloadedTab("terminal:tab-bezel"),
      other = unloadedTab("lucide-file");
    // As on an Obsidian that keeps the tab header under another name.
    Object.assign(saved.leaf, { tabHeaderEl: undefined });
    Object.assign(other.leaf, { tabHeaderEl: undefined });
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([
      saved.leaf,
      other.leaf,
    ]);
    vi.mocked(setIcon).mockClear();

    TerminalView.dressUnloadedTabs(context);

    expect(saved.view.icon).toBe(TILE_ICON);
    expect(other.view.icon).toBe(TILE_ICON);
    expect(setIcon).not.toHaveBeenCalled();
  });

  it.each(Settings.TAB_STATUSES)(
    "draws nothing on a loaded terminal's tab under %s, and leaves its header to the view",
    (tabStatus) => {
      const { context, workspace } = makeTerminalContext({ tabStatus }),
        loaded = loadedTab(context),
        unloaded = unloadedTab(),
        id = TAB_ICONS[tabStatus];
      loaded.header
        .appendChild(document.createElement("div"))
        .classList.add("workspace-tab-header-inner-icon");
      vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([
        loaded.leaf,
        unloaded.leaf,
      ]);
      vi.mocked(setIcon).mockClear();

      TerminalView.dressUnloadedTabs(context);

      // The loaded tab's icon is Obsidian's to draw, from the view's
      // `getIcon`, and its size is the view's to write.
      expect(vi.mocked(setIcon).mock.calls).toEqual([[unloaded.icon, id]]);
      expect(loaded.header.getAttributeNames()).toEqual([]);
      expect(loaded.view.getIcon()).toBe(id);
      expect(unloaded.header.getAttribute("data-terminal-size")).toBe("21");
    },
  );

  it("writes the size on a header that has no icon element", () => {
    const { context, workspace } = makeTerminalContext(),
      tab = unloadedTab();
    tab.header.replaceChildren();
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([tab.leaf]);
    vi.mocked(setIcon).mockClear();

    expect(() => {
      TerminalView.dressUnloadedTabs(context);
      TerminalView.dressUnloadedTabs(context);
    }).not.toThrow();
    expect(tab.header.getAttribute("data-terminal-size")).toBe("21");
    expect(setIcon).not.toHaveBeenCalled();
  });

  it("skips a leaf that has no tab header", () => {
    const { context, workspace } = makeTerminalContext(),
      bare = new WorkspaceLeaf(),
      tab = unloadedTab();
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([bare, tab.leaf]);

    expect(() => {
      TerminalView.dressUnloadedTabs(context);
    }).not.toThrow();
    expect(tab.header.hasAttribute("data-terminal-size")).toBe(true);
    expect(() => {
      TerminalView.undressUnloadedTabs(context);
    }).not.toThrow();
    expect(tab.header.hasAttribute("data-terminal-size")).toBe(false);
  });

  it("takes the size back from the tabs whose view is not loaded when told to, and only from them", () => {
    const { context, workspace } = makeTerminalContext({ tabStatus: "none" }),
      loaded = loadedTab(context),
      unloaded = unloadedTab();
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([
      loaded.leaf,
      unloaded.leaf,
    ]);
    TerminalView.dressUnloadedTabs(context);
    loaded.header.setAttribute("data-terminal-size", "21");

    TerminalView.undressUnloadedTabs(context);

    expect(unloaded.header.getAttributeNames()).toEqual(["data-type"]);
    // What the loaded view wrote is its own to take back.
    expect(loaded.header.getAttribute("data-terminal-size")).toBe("21");
    // The id stays: a registered icon of ours, which Obsidian draws as any.
    expect(unloaded.view.icon).toBe(TILE_ICON);
  });

  /** Runs the loader on a context that keeps what it registers. */
  function loadViews(overrides: Partial<Settings> = {}) {
    const made = makeTerminalContext(overrides),
      { context, workspace } = made,
      ready: (() => void)[] = [],
      disposers: (() => void)[] = [],
      on = vi.spyOn(workspace, "on"),
      offref = vi.spyOn(workspace, "offref"),
      // The spy is typed by one overload of `on`; any name is a word here.
      layoutChange: string = "layout-change",
      layoutListeners = (): number =>
        on.mock.calls.filter(([name]) => name === layoutChange).length -
        offref.mock.calls.length;
    Object.assign(workspace, {
      onLayoutReady: vi.fn((callback: () => void) => {
        ready.push(callback);
      }),
    });
    Object.assign(context, {
      addCommand: vi.fn((command: object) => command),
      displayName: vi.fn(() => "Terminal"),
      register: vi.fn((dispose: () => void) => {
        disposers.push(dispose);
      }),
      registerEvent: vi.fn(),
      registerView: vi.fn(),
    });
    // The rest of the loader registers commands and a key handler; the
    // shared mocks have no hotkey manager and no handler-less scope.
    vi.spyOn(library, "newHotkeyListener").mockReturnValue(vi.fn());
    vi.spyOn(TerminalView["focusedScope"], "register").mockReturnValue({
      key: null,
      modifiers: null,
      scope: TerminalView["focusedScope"],
    });
    vi.spyOn(TerminalView["focusedScope"], "unregister").mockReturnValue();
    TerminalView.load(context);
    return { ...made, disposers, layoutListeners, ready };
  }

  it("removes the programs' logos when Program icon is turned off and as the plugin unloads, and at no other change", () => {
    const { context, disposers } = loadViews({ tabStatus: "still" }),
      removers: ReturnType<typeof vi.fn>[] = [],
      add = vi.spyOn(library, "addIcon").mockImplementation(() => {
        const remove = vi.fn();
        removers.push(remove);
        return remove;
      });
    expect(ensureProgramIcon(context, "claude", BEZEL_ICON)).toBe(
      "terminal:tab-app-claude",
    );
    expect(add).toHaveBeenCalledOnce();
    mutateSettings(context, { tabStatus: "none" });
    mutateSettings(context, { tabStatus: "animated" });
    expect(removers[0]).not.toHaveBeenCalled();

    mutateSettings(context, { showProgramIcon: false });
    expect(removers[0]).toHaveBeenCalledOnce();
    mutateSettings(context, { showProgramIcon: true });
    expect(removers[0]).toHaveBeenCalledOnce();

    ensureProgramIcon(context, "claude", BEZEL_ICON);
    for (const dispose of disposers) dispose();
    expect(removers.map((remove) => remove.mock.calls.length)).toEqual([1, 1]);
  });

  it.each(Settings.TAB_STATUSES)(
    "goes over the tabs when the layout is ready and whenever it changes, under %s",
    (tabStatus) => {
      const { layoutListeners, ready, workspace } = loadViews({ tabStatus }),
        tab = unloadedTab(),
        later = unloadedTab("lucide-file"),
        listed = vi
          .spyOn(workspace, "getLeavesOfType")
          .mockReturnValue([tab.leaf]),
        size = (header: Element): string | null =>
          header.getAttribute("data-terminal-size"),
        id = TAB_ICONS[tabStatus];
      vi.mocked(setIcon).mockClear();

      // Nothing before the layout is there: there are no tabs to go over yet.
      expect(size(tab.header)).toBeNull();
      expect(layoutListeners()).toBe(1);
      for (const callback of ready) callback();
      expect(size(tab.header)).toBe("21");
      expect(vi.mocked(setIcon).mock.calls).toEqual([[tab.icon, id]]);

      // A tab that arrives later, unloaded as well.
      listed.mockReturnValue([tab.leaf, later.leaf]);
      workspace.trigger("layout-change");
      expect(size(later.header)).toBe("21");
      expect(later.view.icon).toBe(id);
    },
  );

  it("draws the icon of the new Program status on never-opened tabs when it goes from None or to it, and not between Still and Animated", () => {
    const { context, ready, workspace } = loadViews({ tabStatus: "none" }),
      tab = unloadedTab(),
      listed = vi
        .spyOn(workspace, "getLeavesOfType")
        .mockReturnValue([tab.leaf]),
      none = { ...Settings.DEFAULT, tabStatus: "none" } satisfies Settings,
      probe = { ...Settings.DEFAULT, tabStatus: "animated" } satisfies Settings,
      // The listeners that hear Program status: their accessors read it.
      hearing = vi
        .mocked(context.settings)
        .onMutate.mock.calls.filter(
          ([accessor]) => accessor(probe) !== accessor(none),
        );
    // One, and it asks only whether a status shows.
    expect(hearing).toHaveLength(1);
    expect(hearing[0]?.[0](probe)).toBe(true);
    expect(hearing[0]?.[0](none)).toBe(false);
    for (const callback of ready) callback();
    expect(tab.view.icon).toBe(TILE_ICON);

    for (const [tabStatus, drawn] of [
      ["still", [[tab.icon, BEZEL_ICON]]],
      ["animated", []],
      ["still", []],
      ["none", [[tab.icon, TILE_ICON]]],
      ["animated", [[tab.icon, BEZEL_ICON]]],
      ["none", [[tab.icon, TILE_ICON]]],
    ] as const) {
      vi.mocked(setIcon).mockClear();
      listed.mockClear();
      mutateSettings(context, { tabStatus });
      expect(vi.mocked(setIcon).mock.calls, tabStatus).toEqual(drawn);
      expect(tab.view.icon, tabStatus).toBe(TAB_ICONS[tabStatus]);
      // Between Still and Animated the tabs are not even looked at.
      expect(listed.mock.calls.length, tabStatus).toBe(drawn.length);
      expect(tab.header.getAttribute("data-terminal-size"), tabStatus).toBe(
        "21",
      );
    }
  });

  it("takes the size back when the plugin unloads, and a late layout-ready or a change of Program status writes nothing", () => {
    const { context, disposers, ready, workspace } = loadViews({
        tabStatus: "still",
      }),
      tab = unloadedTab();
    vi.spyOn(workspace, "getLeavesOfType").mockReturnValue([tab.leaf]);
    for (const callback of ready) callback();
    expect(tab.header.getAttribute("data-terminal-size")).toBe("21");

    for (const dispose of disposers) dispose();
    expect(tab.header.hasAttribute("data-terminal-size")).toBe(false);
    vi.mocked(setIcon).mockClear();
    for (const callback of ready) callback();
    mutateSettings(context, { tabStatus: "none" });
    expect(tab.header.hasAttribute("data-terminal-size")).toBe(false);
    expect(setIcon).not.toHaveBeenCalled();
  });
});

describe("TerminalView pane menu", () => {
  describe.each([false, true])("with source focus=%s", (sourceFocus) => {
    it("copy passes the current focus setting without mutating the source state", async () => {
      const { context, settings } = makeTerminalContext({
        focusOnNewInstance: sourceFocus,
      });
      const source = makeTerminalLeaf(context);
      const target = makeTerminalLeaf(context);
      const sourceState = Object.freeze({
        ...TerminalView.State.DEFAULT,
        focus: sourceFocus,
        cwd: "/workspace",
        userTitle: "Source",
      });
      Object.defineProperty(source.view, "state", { value: sourceState });
      const allocate = vi
        .spyOn(TerminalView, "getLeaf")
        .mockReturnValue(target.leaf);
      const spawn = vi.spyOn(TerminalView, "spawn").mockResolvedValue();
      const actions = terminalPaneActions(source.view);
      settings.focusOnNewInstance = !sourceFocus;

      await actions.get("components.terminal.menus.copy")?.();

      expect(spawn).toHaveBeenCalledExactlyOnceWith(
        context,
        { ...sourceState, focus: !sourceFocus },
        target.leaf,
        source.view.getViewType(),
      );
      expect(allocate).toHaveBeenCalledExactlyOnceWith(context, source.leaf);
    });
  });

  it("edit keeps its existing focus intent", async () => {
    const { context } = makeTerminalContext({ focusOnNewInstance: true });
    const { leaf, view } = makeTerminalLeaf(context);
    const sourceState = Object.freeze({
      ...TerminalView.State.DEFAULT,
      focus: false,
      userTitle: "Source",
    });
    Object.defineProperty(view, "state", { value: sourceState });
    const spawn = vi.spyOn(TerminalView, "spawn").mockResolvedValue();
    const confirmations: Promise<void>[] = [];
    vi.spyOn(EditTerminalModal.prototype, "open").mockImplementation(function (
      this: EditTerminalModal,
    ) {
      confirmations.push(this["confirm"](vi.fn()));
    });

    terminalPaneActions(view).get("components.terminal.menus.edit")?.();
    await Promise.all(confirmations);

    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      context,
      sourceState,
      leaf,
      view.getViewType(),
    );
  });
});

describe("EditTerminalModal profile dropdown", () => {
  it("lists the profiles in this device's order, ids such as 2 and 10 too", () => {
    const profile = Settings.Profile.DEFAULTS.integrated;
    const profiles = {
      first: profile,
      second: profile,
      third: profile,
      2: profile,
      10: profile,
    };
    const { context } = makeTerminalContext({ profiles });
    Object.assign(context, {
      localSettings: { value: { profileOrder: ["third", "10", "first", "2"] } },
    });
    // The mock row ignores its dropdown and keeps its buttons in the array
    // it was made with; this one hands both out.
    class DropdownRow extends Setting {
      public override addButton(
        configure: (button: ButtonComponent) => unknown,
      ): this {
        configure(new ButtonComponent(this.settingEl));
        return this;
      }

      public override addDropdown(
        configure: (dropdown: DropdownComponent) => unknown,
      ): this {
        configure(new DropdownComponent(this.settingEl));
        return this;
      }
    }
    vi.spyOn(library.UpdatableUI.prototype, "newSetting").mockImplementation(
      function (this: library.UpdatableUI, element, configure) {
        configure(new DropdownRow(element));
        return this;
      },
    );
    // Obsidian adds the options of an object in its key order.
    vi.spyOn(DropdownComponent.prototype, "addOptions").mockImplementation(
      function (this: DropdownComponent, options) {
        for (const [id, name] of Object.entries(options)) {
          this.addOption(id, name);
        }
        return this;
      },
    );
    const addOption = vi.spyOn(DropdownComponent.prototype, "addOption");

    const modal = new EditTerminalModal(
      context,
      TerminalView.State.DEFAULT,
      vi.fn(),
    );
    // The mock modal has no key scope; the dialog registers Enter there.
    Object.assign(modal, { scope: { register: vi.fn(), unregister: vi.fn() } });
    modal.open();

    expect(
      addOption.mock.calls
        .map(([id]) => id)
        .filter((id) => Object.hasOwn(profiles, id)),
    ).toEqual(["third", "10", "first", "2", "second"]);
  });
});

describe("EditTerminalModal profile editor id", () => {
  const SOURCE = "win32ExternalDefault",
    OTHER = "linuxExternalDefault",
    // The terminal's own copy of the source profile, its executable cleared.
    protostate = {
      ...TerminalView.State.DEFAULT,
      profile: { ...PROFILE_PRESETS.win32ExternalDefault, executable: "" },
      profileSourceId: SOURCE,
    } satisfies TerminalView.State;

  /** A row that hands out its controls and its fields' change callbacks. */
  class EditRow extends Setting {
    public override readonly settingEl = document.createElement("div");
    public override readonly nameEl = document.createElement("div");
    public override readonly descEl = document.createElement("div");
    public readonly buttons: ButtonComponent[] = [];
    public readonly extraButtons: ExtraButtonComponent[] = [];
    public readonly changes: ((value: string) => unknown)[] = [];

    public override setName(name: string | DocumentFragment): this {
      this.nameEl.replaceChildren(name);
      return this;
    }

    public override setDesc(description: string | DocumentFragment): this {
      this.descEl.replaceChildren(description);
      return this;
    }

    // The shared mock keeps click handlers private; its button element is
    // pressed here, as the real control's is.
    public override addButton(
      configure: (button: ButtonComponent) => unknown,
    ): this {
      const button = Object.assign(new ButtonComponent(this.settingEl), {
        buttonEl: document.createElement("button"),
      });
      vi.spyOn(button, "onClick").mockImplementation((callback) => {
        button.buttonEl.onclick = callback;
        return button;
      });
      this.buttons.push(button);
      configure(button);
      return this;
    }

    public override addExtraButton(
      configure: (button: ExtraButtonComponent) => unknown,
    ): this {
      const button = new ExtraButtonComponent(this.settingEl);
      this.extraButtons.push(button);
      configure(button);
      return this;
    }

    // As Obsidian's fields: setting a value is not a change of the user's.
    public override addText(configure: (text: TextComponent) => unknown): this {
      const text = new TextComponent(this.settingEl);
      vi.spyOn(text, "onChange").mockImplementation((callback) => {
        this.changes.push(callback);
        return text;
      });
      configure(text);
      return this;
    }

    public override addDropdown(
      configure: (dropdown: DropdownComponent) => unknown,
    ): this {
      const dropdown = Object.assign(new DropdownComponent(this.settingEl), {
        selectEl: document.createElement("select"),
      });
      vi.spyOn(dropdown, "onChange").mockImplementation((callback) => {
        this.changes.push(callback);
        return dropdown;
      });
      configure(dropdown);
      return this;
    }
  }

  /** The dialog on `protostate`, with the profile editor it opens. */
  function openDialog() {
    const { context } = makeTerminalContext({
      profiles: {
        [OTHER]: PROFILE_PRESETS.linuxExternalDefault,
        [SOURCE]: PROFILE_PRESETS.win32ExternalDefault,
      },
    });
    Object.assign(context, { localSettings: { value: { profileOrder: [] } } });
    // The latest row of each name; a profile editor opened again replaces
    // the rows of the one before.
    const rows = new Map<string, EditRow>();
    vi.spyOn(library.UpdatableUI.prototype, "newSetting").mockImplementation(
      function (this: library.UpdatableUI, element, configure) {
        const row = new EditRow(element);
        configure(row);
        rows.set(row.nameEl.textContent, row);
        return this;
      },
    );
    const confirm = vi.fn<(state: TerminalView.State) => void>(),
      modal = new EditTerminalModal(context, protostate, confirm);
    // The mock modal has no key scope; the dialog registers Enter there.
    Object.assign(modal, { scope: { register: vi.fn(), unregister: vi.fn() } });
    modal.open();
    const row = (name: string): EditRow => {
        const found = rows.get(name);
        if (!found) throw new Error(`Row missing: ${name}`);
        return found;
      },
      control = <T>(value: T | undefined, what: string): T => {
        if (value === void 0) throw new Error(`Missing: ${what}`);
        return value;
      },
      profileRow = (): EditRow => row("components.terminal.edit-modal.profile"),
      executableRow = (): EditRow =>
        row("components.profile.external.executable");
    return {
      /** Picks a profile in the dialog's dropdown. */
      async pick(id: string): Promise<void> {
        await control(profileRow().changes[0], "profile dropdown")(id);
      },
      /** Presses the dialog's profile reset button. */
      async resetProfile(): Promise<void> {
        control(
          profileRow().extraButtons[0],
          "profile reset",
        ).extraSettingsEl.click();
        await microtasks();
      },
      /** Opens the profile editor and types an executable, which saves. */
      async editAndSave(executable: string): Promise<void> {
        control(profileRow().buttons[0], "profile edit").buttonEl.click();
        await control(
          executableRow().changes[0],
          "executable field",
        )(executable);
      },
      /** Opens the profile editor and presses its executable reset. */
      async editAndResetExecutable(): Promise<void> {
        control(profileRow().buttons[0], "profile edit").buttonEl.click();
        control(
          executableRow().extraButtons[0],
          "executable reset",
        ).extraSettingsEl.click();
        await microtasks();
      },
      /** The executable of the profile the dialog confirms. */
      async confirmedExecutable(): Promise<unknown> {
        await modal["confirm"](vi.fn());
        const profile = confirm.mock.lastCall?.[0].profile;
        return profile && "executable" in profile ? profile.executable : null;
      },
    };
  }

  it("passes the terminal's source profile id to the profile editor", async () => {
    const dialog = openDialog();
    await dialog.editAndResetExecutable();
    expect(await dialog.confirmedExecutable()).toBe(WINDOWS_CMD_PATH);
  });

  it("passes the source id again after an edit is saved, so a cleared win32ExternalDefault resets to cmd", async () => {
    const dialog = openDialog();
    await dialog.editAndSave("wt");
    await dialog.editAndSave("");
    await dialog.editAndResetExecutable();
    expect(await dialog.confirmedExecutable()).toBe(WINDOWS_CMD_PATH);
  });

  it("passes the id of a profile picked in the dropdown, also after an edit is saved", async () => {
    const dialog = openDialog();
    await dialog.pick(OTHER);
    await dialog.editAndSave("");
    await dialog.editAndResetExecutable();
    expect(await dialog.confirmedExecutable()).toBe(
      PROFILE_PRESETS.linuxExternalDefault.executable,
    );
  });

  it("passes the starting id again after the profile reset button, also after an edit is saved", async () => {
    const dialog = openDialog();
    await dialog.pick(OTHER);
    await dialog.resetProfile();
    await dialog.editAndSave("wt");
    await dialog.editAndResetExecutable();
    expect(await dialog.confirmedExecutable()).toBe(WINDOWS_CMD_PATH);
  });
});

describe("TerminalView file link leaf", () => {
  function makeBed() {
    const { context, workspace, next, allocate } = makeTerminalContext();
    const terminal = makeTerminalLeaf(context);
    const note = new WorkspaceLeaf();
    const notes: WorkspaceLeaf[] = [];
    const empties: WorkspaceLeaf[] = [];
    const leaves = new Map([
      ["markdown", notes],
      ["empty", empties],
      [TerminalView.type.namespaced(context), [terminal.leaf]],
    ]);
    // Real Obsidian lists leaves by the type of the view they host now.
    vi.spyOn(workspace, "getLeavesOfType").mockImplementation(
      (type) => leaves.get(type) ?? [],
    );
    const lastActive = (leaf: WorkspaceLeaf): void => {
      TerminalView["lastActiveOtherLeaf"] = new WeakRef(leaf);
    };
    const lastActiveNote = (leaf: WorkspaceLeaf): void => {
      TerminalView["lastActiveNoteLeaf"] = new WeakRef(leaf);
    };
    // A leaf's parent is its tab group. Obsidian hides the tabs that are not
    // in front, and a hidden element has no offset parent.
    const place = (leaf: WorkspaceLeaf, tabs: object, shown = true): void => {
      Object.assign(leaf, { parent: tabs });
      Object.assign(leaf.view, {
        containerEl: { offsetParent: shown ? document.body : null },
      });
    };
    // A pop-out window is another container; only its identity matters.
    const moveToWindow = (leaf: WorkspaceLeaf, container: object): void => {
      Object.assign(leaf, { getContainer: () => container });
    };
    const viewType = (leaf: WorkspaceLeaf, type: string): void => {
      Object.assign(leaf.view, {
        getViewType: vi.fn().mockReturnValue(type),
        leaf,
      });
    };
    const pin = (leaf: WorkspaceLeaf): void => {
      vi.spyOn(leaf, "getViewState").mockReturnValue({
        pinned: true,
        state: {},
        type: "markdown",
      });
    };
    // Registers the workspace handlers of the plugin, as its start does.
    const load = (): void => {
      Object.assign(context, {
        addCommand: vi.fn<TerminalPlugin["addCommand"]>((command) => command),
        register: vi.fn(),
        registerEvent: vi.fn(),
        registerView: vi.fn(),
      });
      vi.spyOn(library, "newHotkeyListener").mockReturnValue(vi.fn());
      vi.spyOn(TerminalView["focusedScope"], "register").mockImplementation(
        vi.fn(),
      );
      TerminalView.load(context);
    };
    return {
      context,
      workspace,
      terminal,
      note,
      notes,
      empties,
      lastActive,
      lastActiveNote,
      place,
      moveToWindow,
      viewType,
      pin,
      load,
      next,
      allocate,
    };
  }

  afterEach(() => {
    TerminalView["lastActiveOtherLeaf"] = null;
    TerminalView["lastActiveNoteLeaf"] = null;
  });

  it("reuses the last active note", () => {
    const { terminal, note, notes, lastActive, allocate } = makeBed();
    notes.push(note);
    lastActive(note);

    expect(terminal.view["fileLinkLeaf"]()).toBe(note);
    expect(allocate).not.toHaveBeenCalled();
  });

  it("reuses the last active note when a non-note leaf was active after it", () => {
    const { terminal, note, notes, lastActive, lastActiveNote, allocate } =
      makeBed();
    notes.push(note);
    lastActiveNote(note);
    lastActive(new WorkspaceLeaf());

    expect(terminal.view["fileLinkLeaf"]()).toBe(note);
    expect(allocate).not.toHaveBeenCalled();
  });

  it("prefers the last other leaf when it now hosts a note", () => {
    const { terminal, note, notes, lastActive, lastActiveNote, allocate } =
      makeBed();
    const other = new WorkspaceLeaf();
    lastActiveNote(note);
    lastActive(other);
    notes.push(note, other);

    expect(terminal.view["fileLinkLeaf"]()).toBe(other);
    expect(allocate).not.toHaveBeenCalled();
  });

  it("opens a new tab when the remembered note is pinned", () => {
    const {
      terminal,
      note,
      notes,
      lastActive,
      lastActiveNote,
      pin,
      next,
      allocate,
    } = makeBed();
    notes.push(note);
    lastActiveNote(note);
    lastActive(new WorkspaceLeaf());
    pin(note);

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });

  it("opens a new tab when the remembered note was closed", () => {
    const { terminal, note, lastActive, lastActiveNote, next, allocate } =
      makeBed();
    lastActiveNote(note);
    lastActive(new WorkspaceLeaf());

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });

  it("remembers only non-terminal markdown leaves as the last active note", () => {
    const { workspace, terminal, note, viewType, load } = makeBed();
    viewType(note, "markdown");
    const other = new WorkspaceLeaf();
    viewType(other, "file-explorer");
    load();

    workspace.trigger("active-leaf-change", note);
    expect(TerminalView["lastActiveOtherLeaf"]?.deref()).toBe(note);
    expect(TerminalView["lastActiveNoteLeaf"]?.deref()).toBe(note);

    workspace.trigger("active-leaf-change", other);
    expect(TerminalView["lastActiveOtherLeaf"]?.deref()).toBe(other);
    expect(TerminalView["lastActiveNoteLeaf"]?.deref()).toBe(note);

    workspace.trigger("active-leaf-change", terminal.leaf);
    expect(TerminalView["lastActiveOtherLeaf"]?.deref()).toBe(other);
    expect(TerminalView["lastActiveNoteLeaf"]?.deref()).toBe(note);
  });

  it("opens a clicked file in the note used before a sidebar pane and the terminal", () => {
    const { workspace, terminal, note, notes, viewType, load, allocate } =
      makeBed();
    viewType(note, "markdown");
    notes.push(note);
    const explorer = new WorkspaceLeaf();
    viewType(explorer, "file-explorer");
    load();

    workspace.trigger("active-leaf-change", note);
    workspace.trigger("active-leaf-change", explorer);
    workspace.trigger("active-leaf-change", terminal.leaf);

    expect(terminal.view["fileLinkLeaf"]()).toBe(note);
    expect(allocate).not.toHaveBeenCalled();
  });

  it("opens a clicked file in the note that was active when the plugin loaded", () => {
    // Enabling or updating the plugin in a running app fires no event for it.
    const { workspace, terminal, note, notes, viewType, load, allocate } =
      makeBed();
    viewType(note, "markdown");
    notes.push(note);
    vi.spyOn(workspace, "getActiveViewOfType").mockReturnValue(note.view);
    load();

    expect(terminal.view["fileLinkLeaf"]()).toBe(note);
    expect(allocate).not.toHaveBeenCalled();
  });

  it("reuses a note shown in another tab group when none is remembered", () => {
    // As after a restart with the terminal focused: no other leaf was active.
    const { terminal, note, notes, place, allocate } = makeBed();
    place(terminal.leaf, {});
    place(note, {});
    notes.push(note);

    expect(terminal.view["fileLinkLeaf"]()).toBe(note);
    expect(allocate).not.toHaveBeenCalled();
  });

  it("reuses an empty tab shown in another tab group when no note is", () => {
    const { terminal, note, notes, empties, place, allocate } = makeBed();
    const empty = new WorkspaceLeaf();
    place(terminal.leaf, {});
    place(note, {}, false);
    place(empty, {});
    notes.push(note);
    empties.push(empty);

    expect(terminal.view["fileLinkLeaf"]()).toBe(empty);
    expect(allocate).not.toHaveBeenCalled();
  });

  it("prefers a shown note to a shown empty tab", () => {
    const { terminal, note, notes, empties, place } = makeBed();
    const empty = new WorkspaceLeaf();
    place(terminal.leaf, {});
    place(empty, {});
    place(note, {});
    empties.push(empty);
    notes.push(note);

    expect(terminal.view["fileLinkLeaf"]()).toBe(note);
  });

  it("opens a new tab when the only other note is behind another tab", () => {
    const { terminal, note, notes, place, next, allocate } = makeBed();
    place(terminal.leaf, {});
    place(note, {}, false);
    notes.push(note);

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });

  it("opens a new tab when the only other note shares the terminal's tab group", () => {
    // Stacked tabs show every leaf of the group at once.
    const { terminal, note, notes, place, next, allocate } = makeBed();
    const tabs = {};
    place(terminal.leaf, tabs);
    place(note, tabs);
    notes.push(note);

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });

  it("opens a new tab when the only shown note is pinned", () => {
    const { terminal, note, notes, place, pin, next, allocate } = makeBed();
    place(terminal.leaf, {});
    place(note, {});
    notes.push(note);
    pin(note);

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });

  it.each(["left", "right"] as const)(
    "opens a new tab when the only shown note is in the %s sidebar",
    (side) => {
      // A note kept in a sidebar is reused only after it was the active leaf.
      const { workspace, terminal, note, notes, place, next, allocate } =
        makeBed();
      place(terminal.leaf, {});
      place(note, {});
      notes.push(note);
      vi.spyOn(note, "getRoot").mockReturnValue(workspace[`${side}Split`]);

      expect(terminal.view["fileLinkLeaf"]()).toBe(next);
      expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
    },
  );

  it("opens a new tab when the remembered note is in another window", () => {
    // Revealing a leaf raises its window, here over the terminal's own.
    const { terminal, note, notes, lastActive, moveToWindow, next, allocate } =
      makeBed();
    notes.push(note);
    lastActive(note);
    moveToWindow(terminal.leaf, {});

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });

  it("reuses the remembered note of the pop-out window the terminal is in", () => {
    const { terminal, note, notes, lastActive, moveToWindow, allocate } =
      makeBed();
    const popout = {};
    notes.push(note);
    lastActive(note);
    moveToWindow(terminal.leaf, popout);
    moveToWindow(note, popout);

    expect(terminal.view["fileLinkLeaf"]()).toBe(note);
    expect(allocate).not.toHaveBeenCalled();
  });

  it("opens a new tab when the only shown note is in another window", () => {
    const { terminal, note, notes, place, moveToWindow, next, allocate } =
      makeBed();
    place(terminal.leaf, {});
    place(note, {});
    notes.push(note);
    moveToWindow(note, {});

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });

  it("opens a new tab when no other leaf was active", () => {
    const { terminal, next, allocate } = makeBed();

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });

  it("opens a new tab when the last other leaf now hosts this terminal", () => {
    // "Replace tab" turns the previously active empty leaf into the terminal.
    const { terminal, lastActive, next, allocate } = makeBed();
    lastActive(terminal.leaf);

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });

  it("opens a new tab when the last active note was closed", () => {
    const { terminal, note, lastActive, next, allocate } = makeBed();
    lastActive(note);

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });

  it("opens a new tab instead of replacing a pinned note", () => {
    const { terminal, note, notes, lastActive, pin, next, allocate } =
      makeBed();
    notes.push(note);
    pin(note);
    lastActive(note);

    expect(terminal.view["fileLinkLeaf"]()).toBe(next);
    expect(allocate).toHaveBeenCalledExactlyOnceWith("tab");
  });
});

/*
 * Last in the file: these tests load view.ts afresh, because it reads the
 * machine's Windows build once per module load and the tests above have
 * read it already.
 */
describe("ConPTY reflow on Windows Terminal's console host", () => {
  const OPENCONSOLE: ConPtyConsoleHost = {
      detail: null,
      engine: "openconsole",
      fallback: null,
      path: "C:\\WT\\OpenConsole.exe",
    },
    CONHOST: ConPtyConsoleHost = {
      detail: null,
      engine: "conhost",
      fallback: "not-found",
      path: null,
    },
    WINDOWS_10 = "10.0.19045",
    PROFILE_ID = "conpty";

  afterEach(() => {
    platform.windows = false;
  });

  /** The text on the terminal's rows, empty rows left out. */
  function rowsOf(terminal: Terminal): string[] {
    const { active } = terminal.buffer,
      rows: string[] = [];
    for (let row = 0; row < active.length; row++) {
      const text = active.getLine(row)?.translateToString(true) ?? "";
      if (text) rows.push(text);
    }
    return rows;
  }

  /** Waits until xterm.js parsed everything written to it so far. */
  async function parsed(terminal: Terminal): Promise<void> {
    await new Promise<void>((resolve) => {
      terminal.write("", resolve);
    });
  }

  /**
   * Opens a view of an integrated ConPTY profile on a machine whose OS
   * release is `release`, and waits for its session to report `consoleHost`,
   * unless the report is a promise still pending.
   *
   * @returns the terminal and the pseudoterminal the view opened, the shell's
   * output, and ways to change the global and the profile's terminal options
   * as the settings tab does
   */
  async function open({
    columns,
    consoleHost,
    globalOptions = {},
    profileOptions = {},
    release = WINDOWS_10,
    settings: settingsOverride = {},
    windows = true,
  }: {
    /** The terminal's width when the session opens. */
    readonly columns?: number;
    readonly consoleHost: ConPtyConsoleHost | Promise<ConPtyConsoleHost>;
    readonly globalOptions?: Partial<Settings.Profile.TerminalOptions>;
    readonly profileOptions?: Partial<Settings.Profile.TerminalOptions>;
    readonly release?: string;
    readonly settings?: Partial<Settings>;
    readonly windows?: boolean;
  }) {
    platform.windows = windows;
    vi.spyOn(os, "release").mockReturnValue(release);
    vi.resetModules();
    // The fresh modules share this file's library, so its spies reach them.
    vi.doMock("@polyipseity/obsidian-plugin-library", () => library);
    // Fresh modules: view.ts caches the Windows build it reads first.
    const [{ TerminalView: View }, profiles, options] = await Promise.all([
      import("../../../src/terminal/view.js"),
      import("../../../src/terminal/profile-properties.js"),
      import("../../../src/terminal/options.js"),
    ]);
    class TestView extends View {
      public start(profile: Settings.Profile): void {
        this.state = { ...this.state, profile, profileSourceId: PROFILE_ID };
        this.startEmulator(false);
      }
    }
    vi.spyOn(library, "awaitCSS").mockImplementation(async (element) => {
      Object.assign(element, { onWindowMigrated: vi.fn() });
    });
    vi.spyOn(library, "notice2").mockImplementation(vi.fn());
    vi.spyOn(library, "onResize").mockImplementation(vi.fn());
    vi.spyOn(library, "updateView").mockImplementation(vi.fn());
    // Watched: an option patch that leaves `windowsPty` equal assigns none, so
    // only the merge shows which build the view keeps.
    const merge = vi.spyOn(options, "mergeTerminalOptions"),
      report = Promise.resolve(consoleHost),
      // The session pipes its shell's output as ConPTY does, held while the
      // view asks for it.
      holdOutput = vi.fn<(until: Promise<unknown>) => void>(),
      stdout = new PassThrough(),
      shell = { stdin: new PassThrough() } as unknown as Parameters<
        typeof pipeShellToTerminal
      >[1];
    vi.spyOn(profiles, "openProfile").mockResolvedValue(
      new RefPsuedoterminal({
        ...pseudoterminal({ win32Backend: "conpty" }),
        consoleHost: report,
        holdOutput,
        onExit: new Promise<never>(() => {}),
        pipe: async (terminal: Terminal): Promise<void> => {
          await pipeShellToTerminal(
            terminal,
            shell,
            [stdout],
            new Promise<never>(() => {}),
            { holdOutput: holdOutput.mock.calls.at(-1)?.[0] },
          );
        },
      }),
    );
    // The emulator's terminal is real, so its options are what xterm.js uses.
    const made: { terminal?: Terminal } = {},
      emulator = vi
        .spyOn(View, "EMULATOR")
        .mockImplementation(
          function (_element, _factory, _state, options, addons) {
            const terminal = new Terminal(options);
            terminal.loadAddon(new Unicode11Addon());
            made.terminal = terminal;
            return {
              addons: { ...addons, followTheme: { refresh: vi.fn() } },
              close: vi.fn().mockResolvedValue(undefined),
              pseudoterminal: new Promise<never>(() => {}),
              resize: vi.fn().mockResolvedValue(undefined),
              terminal,
            } as unknown as TerminalView.EMULATOR;
          },
        ),
      { integrated } = Settings.Profile.DEFAULTS,
      profile = {
        ...integrated,
        platforms: { win32: true },
        terminalOptions: { ...integrated.terminalOptions, ...profileOptions },
      },
      onMutate = vi.fn<
        (
          accessor: (value: Settings) => unknown,
          callback: (current: unknown, previous: unknown) => unknown,
        ) => () => void
      >(() => vi.fn()),
      // Mutable: a settings change replaces the value, as the manager does.
      settings: { value: Settings; readonly onMutate: typeof onMutate } = {
        onMutate,
        value: {
          ...Settings.DEFAULT,
          profiles: { [PROFILE_ID]: profile },
          tabStatus: "none",
          terminalOptions: {
            ...Settings.DEFAULT.terminalOptions,
            ...globalOptions,
          },
          ...settingsOverride,
        },
      },
      context = {
        app: new App(),
        language: { value: { t: vi.fn((key: string) => key) } },
        settings,
      } as unknown as ConstructorParameters<typeof View>[0],
      view = new TestView(context, new WorkspaceLeaf());
    // History-enabled profiles request a layout save on parse and resize.
    Object.assign(view.app.workspace, { requestSaveLayout: vi.fn() });
    view.start(profile);
    await vi.waitFor(() => {
      expect(emulator).toHaveBeenCalledOnce();
    });
    const [, factory, , , addons] = emulator.mock.calls[0] ?? [],
      { terminal } = made;
    if (!factory || !addons || !terminal)
      throw new Error("Missing emulator arguments");
    if (columns !== void 0) terminal.resize(columns, terminal.rows);
    const pty = await factory(
      terminal,
      { ...addons, fit: new FitAddon(), serialize: new SerializeAddon() },
      new AbortController().signal,
    );
    // A pending report stays pending; the test settles it.
    if (!(consoleHost instanceof Promise)) await report;
    await microtasks();
    /** Replaces the settings and runs the view's terminal options handler. */
    const change = async (
      update: (previous: Settings) => Settings,
    ): Promise<void> => {
      const previous = settings.value,
        current = update(previous);
      settings.value = current;
      for (const [accessor, callback] of onMutate.mock.calls) {
        const before = accessor(previous);
        if (
          typeof before === "object" &&
          before !== null &&
          "globalOptions" in before
        )
          await callback(accessor(current), before);
      }
    };
    return {
      holdOutput,
      merge,
      /** Writes `data` as the shell's output; waits until xterm.js parsed
       * what reached it. */
      output: async (data: string): Promise<void> => {
        stdout.emit("data", data);
        await parsed(terminal);
      },
      pty,
      /** Replaces the global terminal options. */
      setGlobalOptions: async (
        terminalOptions: Settings.Profile.TerminalOptions,
      ): Promise<void> => {
        await change((previous) => ({ ...previous, terminalOptions }));
      },
      /** Replaces the terminal options of the profile the view opened. */
      setProfileOptions: async (
        terminalOptions: Settings.Profile.TerminalOptions,
      ): Promise<void> => {
        await change((previous) => ({
          ...previous,
          profiles: {
            ...previous.profiles,
            [PROFILE_ID]: { ...profile, terminalOptions },
          },
        }));
      },
      terminal,
    };
  }

  it("reflows on a Windows 10 build", async () => {
    const { terminal } = await open({ consoleHost: OPENCONSOLE });
    expect(terminal.options.windowsPty).toEqual({
      backend: "conpty",
      buildNumber: 21_376,
    });
  });

  it.each([
    { name: "the console host built into Windows", consoleHost: CONHOST },
    {
      name: "a build that already reflows",
      consoleHost: OPENCONSOLE,
      release: "10.0.26100",
    },
  ])("keeps the machine's build on $name", async (options) => {
    const { terminal } = await open(options),
      [, , build] = (options.release ?? WINDOWS_10).split(".");
    expect(terminal.options.windowsPty).toEqual({
      backend: "conpty",
      buildNumber: Number(build),
    });
  });

  it("keeps a build number set in the profile's terminal options", async () => {
    const { terminal } = await open({
      consoleHost: OPENCONSOLE,
      profileOptions: { windowsPty: { buildNumber: 18_363 } },
    });
    expect(terminal.options.windowsPty).toEqual({
      backend: "conpty",
      buildNumber: 18_363,
    });
  });

  it("keeps reflowing through a later change of the terminal options", async () => {
    const { merge, setGlobalOptions, terminal } = await open({
      consoleHost: OPENCONSOLE,
    });
    merge.mockClear();
    await setGlobalOptions({
      ...Settings.DEFAULT.terminalOptions,
      fontSize: 20,
    });
    expect(terminal.options.fontSize).toBe(20);
    expect(terminal.options.windowsPty).toEqual({
      backend: "conpty",
      buildNumber: 21_376,
    });
    // The patch merges the old and the new options with the raised build.
    expect(merge).toHaveBeenCalledTimes(2);
    for (const [, , backendOptions] of merge.mock.calls)
      expect(backendOptions).toMatchObject({ win32BuildNumber: 21_376 });
  });

  it("reflows once a build number set in the terminal options is removed", async () => {
    const { setGlobalOptions, terminal } = await open({
      consoleHost: OPENCONSOLE,
      globalOptions: { windowsPty: { buildNumber: 18_363 } },
    });
    expect(terminal.options.windowsPty).toEqual({
      backend: "conpty",
      buildNumber: 18_363,
    });
    await setGlobalOptions(Settings.DEFAULT.terminalOptions);
    expect(terminal.options.windowsPty).toEqual({
      backend: "conpty",
      buildNumber: 21_376,
    });
  });

  it.each([
    {
      name: "adds a build number",
      from: {},
      to: { windowsPty: { buildNumber: 18_363 } },
      build: 18_363,
    },
    {
      name: "removes a build number",
      from: { windowsPty: { buildNumber: 18_363 } },
      to: {},
      build: 21_376,
    },
  ])(
    "settles with the current options after a profile change that $name while the report is pending",
    async ({ from, to, build }) => {
      const report = Promise.withResolvers<ConPtyConsoleHost>(),
        { integrated } = Settings.Profile.DEFAULTS,
        { setProfileOptions, terminal } = await open({
          consoleHost: report.promise,
          profileOptions: from,
        });
      await setProfileOptions({ ...integrated.terminalOptions, ...to });
      report.resolve(OPENCONSOLE);
      await report.promise;
      await microtasks();
      expect(terminal.options.windowsPty).toEqual({
        backend: "conpty",
        buildNumber: build,
      });
    },
  );

  it("writes early output after raising the build, so a full row and the next stay apart", async () => {
    // xterm.js guesses that a full row followed by a line feed wraps while
    // the build is below 21376, and a wider terminal then joins the two.
    const report = Promise.withResolvers<ConPtyConsoleHost>(),
      { holdOutput, output, pty, terminal } = await open({
        columns: 10,
        consoleHost: report.promise,
      });
    expect(holdOutput).toHaveBeenCalledOnce();
    await pty.pipe(terminal);
    await output("abcdefghij\r\nKLM\r\n");
    expect(rowsOf(terminal)).toEqual([]);
    report.resolve(OPENCONSOLE);
    await report.promise;
    await microtasks();
    await parsed(terminal);
    expect(terminal.options.windowsPty).toEqual({
      backend: "conpty",
      buildNumber: 21_376,
    });
    terminal.resize(20, terminal.rows);
    expect(rowsOf(terminal)).toEqual(["abcdefghij", "KLM"]);
  });

  it.each([
    { name: "a Windows 11 build", release: "10.0.26100" },
    {
      name: "the console host setting off",
      settings: { windowsTerminalConsoleHost: false },
    },
    {
      name: "a build number in the profile's terminal options",
      profileOptions: { windowsPty: { buildNumber: 18_363 } },
    },
  ])("writes early output at once with $name", async (options) => {
    const { holdOutput, output, pty, terminal } = await open({
      ...options,
      columns: 10,
      consoleHost: new Promise<never>(() => {}),
    });
    await pty.pipe(terminal);
    await output("abcdefghij\r\nKLM\r\n");
    expect(holdOutput).not.toHaveBeenCalled();
    expect(rowsOf(terminal)).toEqual(["abcdefghij", "KLM"]);
  });

  it("writes held output unchanged when the session fails before its report", async () => {
    const report = Promise.withResolvers<ConPtyConsoleHost>(),
      { output, pty, terminal } = await open({
        columns: 10,
        consoleHost: report.promise,
      });
    await pty.pipe(terminal);
    await output("abcdefghij\r\nKLM\r\n");
    expect(rowsOf(terminal)).toEqual([]);
    report.reject(new Error("The ConPTY host exited before ready."));
    await expect(report.promise).rejects.toThrow("exited before ready");
    await microtasks();
    await parsed(terminal);
    expect(terminal.options.windowsPty).toEqual({
      backend: "conpty",
      buildNumber: 19_045,
    });
    expect(rowsOf(terminal)).toEqual(["abcdefghij", "KLM"]);
  });

  it("releases held output when no report comes within the ready timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { holdOutput } = await open({
          consoleHost: new Promise<never>(() => {}),
        }),
        until = holdOutput.mock.calls[0]?.[0];
      if (!until) throw new Error("The view held no output.");
      let released = false;
      until.then(
        () => {
          released = true;
        },
        () => {
          released = true;
        },
      );
      await vi.advanceTimersByTimeAsync(CONPTY_READY_TIMEOUT_MS - 1);
      expect(released).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(released).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sets no Windows hint off Windows", async () => {
    const { terminal } = await open({
      consoleHost: OPENCONSOLE,
      windows: false,
    });
    expect(terminal.options.windowsPty).toEqual({});
  });
});

describe("double-clicking a terminal tab title to rename it", () => {
  function child(parent: Element, className: string): HTMLElement {
    const el = document.createElement("span");
    el.className = className;
    parent.append(el);
    return el;
  }

  async function openTab(headerReady = true) {
    const { context, workspace } = makeTerminalContext({
        showTerminalTabPrefix: false,
        tabStatus: "none",
      }),
      { leaf, view } = makeTerminalLeaf(context),
      header = document.createElement("div"),
      title = child(header, "workspace-tab-header-inner-title"),
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Called below with the actual modal receiver.
      open = Modal.prototype.open,
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Called below with the actual modal receiver.
      close = Modal.prototype.close,
      opened = vi.spyOn(Modal.prototype, "open").mockImplementation(function (
        this: Modal,
      ) {
        // The shared Modal handles lifecycle but leaves its DOM detached.
        this.modalEl.append(this.titleEl, this.contentEl);
        this.containerEl.append(this.modalEl);
        document.body.append(this.containerEl);
        const { keymap } = this.app;
        keymap.pushScope(this.scope);
        if (keymap instanceof MockKeymap) {
          this.containerEl.addEventListener(
            "keydown",
            (event) => {
              keymap.onKeyEvent(event);
            },
            { capture: true },
          );
        }
        open.call(this);
      });
    const closed = vi
      .spyOn(Modal.prototype, "close")
      .mockImplementation(function (this: Modal) {
        this.app.keymap.popScope(this.scope);
        this.containerEl.remove();
        close.call(this);
      });
    Object.assign(leaf, { updateHeader: vi.fn() });
    Object.assign(workspace, { requestUpdateLayout: vi.fn() });
    Object.assign(context.language, {
      onChangeLanguage: new library.EventEmitterLite<readonly [string]>(),
    });
    title.textContent = "Terminal";
    if (headerReady) Object.assign(leaf, { tabHeaderEl: header });
    await view["onOpen"]();
    return { context, header, leaf, opened, closed, title, view, workspace };
  }

  function click(
    target: Element,
    type = "dblclick",
    init: MouseEventInit = {},
  ): MouseEvent {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    target.dispatchEvent(event);
    return event;
  }

  function renameByDoubleClick(title: Element, view: TerminalView): void {
    expect(click(title).defaultPrevented).toBe(true);
    controls().input.value = "Build";
    pressEnter();
    expect(view["state"].userTitle).toBe("Build");
  }

  it("opens one dialog for the title, including a double-click while it is open", async () => {
    const { opened, title } = await openTab();
    click(child(title, "label"));
    expect(opened).toHaveBeenCalledOnce();
    click(title);
    expect(opened).toHaveBeenCalledOnce();
  });

  it("lets a single click reach tab activation", async () => {
    const { header, opened, title, view } = await openTab(),
      activate = vi.fn(),
      tabs = document.createElement("div");
    tabs.append(header);
    tabs.addEventListener("click", activate);
    expect(click(title, "click").defaultPrevented).toBe(false);
    expect(activate).toHaveBeenCalledOnce();
    expect(opened).not.toHaveBeenCalled();
    renameByDoubleClick(title, view);
  });

  it.each([
    { button: 1 },
    { button: 2 },
    { altKey: true },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
  ])("ignores a title double-click with %j", async (init) => {
    const { opened, title, view } = await openTab();
    expect(click(title, "dblclick", init).defaultPrevented).toBe(false);
    expect(opened).not.toHaveBeenCalled();
    renameByDoubleClick(title, view);
  });

  it.each([
    ["span", "workspace-tab-header-inner-icon"],
    ["span", "tts-mk tts-mk-badge"],
    ["span", "workspace-tab-header-inner-close-button"],
    ["span", "workspace-tab-header-status-container"],
    ["span", "workspace-tab-header-status-icon"],
    ["span", "clickable-icon"],
    ["button", ""],
    ["a", ""],
    ["span", "", "button"],
  ])(
    "ignores a double-click inside %s %s %s",
    async (tag, className, role = "") => {
      const { opened, title, view } = await openTab();
      // Even if a theme or another plugin nests the control inside the title.
      const control = document.createElement(tag);
      control.className = className;
      if (role) control.setAttribute("role", role);
      title.append(control);
      expect(click(child(control, "glyph")).defaultPrevented).toBe(false);
      expect(opened).not.toHaveBeenCalled();
      renameByDoubleClick(title, view);
    },
  );

  it.each(["input", "select", "textarea", "[contenteditable]"])(
    "leaves double-clicks on %s to the control",
    async (selector) => {
      const { title, view, opened } = await openTab();
      const editable = selector === "[contenteditable]";
      const control = document.createElement(editable ? "span" : selector);
      title.append(control);
      if (editable) control.setAttribute("contenteditable", "");
      expect(
        click(editable ? child(control, "inner") : control).defaultPrevented,
      ).toBe(false);
      expect(opened).not.toHaveBeenCalled();
      renameByDoubleClick(title, view);
    },
  );

  it("leaves a non-terminal tab untouched when a leaf changes view", async () => {
    const { header, leaf, opened, title, view } = await openTab(),
      onDoubleClick = vi.fn(),
      tabs = document.createElement("div");
    tabs.append(header);
    tabs.addEventListener("dblclick", onDoubleClick);
    leaf.view = new WorkspaceLeaf().view;
    expect(click(title).defaultPrevented).toBe(false);
    expect(onDoubleClick).toHaveBeenCalledOnce();
    expect(opened).not.toHaveBeenCalled();
    leaf.view = view;
    renameByDoubleClick(title, view);
  });

  it("handles the title that Obsidian redraws", async () => {
    const { header, opened, title } = await openTab();
    header.replaceChildren();
    click(child(header, title.className));
    expect(opened).toHaveBeenCalledOnce();
  });

  it("attaches when a restored tab receives its header", async () => {
    const { header, leaf, opened, title, view, workspace } =
      await openTab(false);
    click(title);
    expect(opened).not.toHaveBeenCalled();
    Object.assign(leaf, { tabHeaderEl: header });
    workspace.trigger("layout-change");
    renameByDoubleClick(title, view);
    expect(opened).toHaveBeenCalledOnce();
  });

  it("moves the listener when the leaf receives a different header", async () => {
    const { leaf, opened, title, view, workspace } = await openTab(),
      next = document.createElement("div");
    Object.assign(leaf, { tabHeaderEl: next });
    workspace.trigger("layout-change");
    expect(click(title).defaultPrevented).toBe(false);
    expect(opened).not.toHaveBeenCalled();
    renameByDoubleClick(child(next, title.className), view);
    expect(opened).toHaveBeenCalledOnce();
  });

  it("removes the listener when the terminal view closes", async () => {
    const { opened, title, view } = await openTab();
    view.unload();
    click(title);
    expect(opened).not.toHaveBeenCalled();
    view.load();
    await view["onOpen"]();
    renameByDoubleClick(title, view);
  });

  it("stops a handled title double-click before it reaches the tab strip", async () => {
    const { header, opened, title, view } = await openTab(),
      tabs = document.createElement("div"),
      onDoubleClick = vi.fn();
    tabs.append(header);
    tabs.addEventListener("dblclick", onDoubleClick);
    renameByDoubleClick(title, view);
    expect(opened).toHaveBeenCalledOnce();
    expect(onDoubleClick).not.toHaveBeenCalled();
  });

  it("lets an excluded icon double-click reach the tab strip", async () => {
    const { header, opened, title, view } = await openTab(),
      tabs = document.createElement("div"),
      onDoubleClick = vi.fn();
    tabs.append(header);
    tabs.addEventListener("dblclick", onDoubleClick);
    const event = click(child(title, "workspace-tab-header-inner-icon"));
    expect(onDoubleClick).toHaveBeenCalledExactlyOnceWith(event);
    expect(opened).not.toHaveBeenCalled();
    renameByDoubleClick(title, view);
  });

  it("lets the tab strip receive both title clicks before rename", async () => {
    const { header, opened, title, view } = await openTab(),
      tabs = document.createElement("div"),
      onClick = vi.fn();
    tabs.append(header);
    tabs.addEventListener("click", onClick);
    const first = click(title, "click"),
      second = click(title, "click");
    expect(onClick.mock.calls).toEqual([[first], [second]]);
    expect(opened).not.toHaveBeenCalled();
    renameByDoubleClick(title, view);
    expect(opened).toHaveBeenCalledOnce();
  });

  function controls() {
    const modal = document.querySelector('[role="dialog"]'),
      input = modal?.querySelector("input"),
      form = input?.form,
      rename = form?.querySelector<HTMLButtonElement>('button[type="submit"]'),
      cancel = form?.querySelector<HTMLButtonElement>('button[type="button"]');
    if (!modal || !input || !form || !rename || !cancel)
      throw new Error("Missing rename form");
    return { modal, form, input, rename, cancel };
  }

  // Synthetic key events do not perform Chromium's implicit form submission
  // or keyboard activation of the focused button in happy-dom.
  function pressEnter(init: KeyboardEventInit = {}): void {
    const target = document.activeElement;
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      ...init,
    });
    if (!target?.dispatchEvent(event)) return;
    if (target instanceof HTMLInputElement) target.form?.requestSubmit();
    if (target instanceof HTMLButtonElement) target.click();
  }

  it("labels the native form and selects the bare custom title on open", async () => {
    const { context, title, view } = await openTab();
    Object.assign(context.language, {
      value: await library.createI18n(
        PluginLocales.RESOURCES,
        PluginLocales.FORMATTERS,
        { lng: "en", fallbackLng: "en" },
      ),
    });
    Object.assign(context.settings.value, { showTerminalTabPrefix: true });
    view["state"] = { ...view["state"], userTitle: "Build" };
    view["rawTitle"] = "shell";
    click(title);
    const { modal, form, input, rename, cancel } = controls();
    expect(modal.getAttribute("aria-modal")).toBe("true");
    expect(modal.querySelector(".setting-item")).toBeNull();
    expect(
      modal.querySelector(".modal-button-container")?.children,
    ).toHaveLength(2);
    expect(
      Array.from(form.querySelectorAll(".modal-button-container > button")),
    ).toEqual([rename, cancel]);
    expect(rename.classList.contains("mod-cta")).toBe(true);
    expect([rename.textContent, cancel.textContent]).toEqual([
      "Rename",
      "Cancel",
    ]);
    expect(
      document.getElementById(modal.getAttribute("aria-labelledby") ?? "")
        ?.textContent,
    ).toBe("Rename terminal");
    expect(
      document.getElementById(input.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toBe("Leave blank to use the automatic name.");
    expect(input.hasAttribute("aria-label")).toBe(false);
    const label = form.querySelector("label");
    expect(label?.htmlFor).toBe(input.id);
    expect(label?.textContent).toBe("Terminal name");
    expect(label?.classList.contains("terminal:rename-label-sr")).toBe(true);
    expect([
      input.type,
      input.spellcheck,
      input.autocomplete,
      input.maxLength,
    ]).toEqual(["text", false, "off", 256]);
    expect(input.placeholder).toBe("shell");
    expect(document.activeElement).toBe(input);
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual([
      "Build",
      0,
      5,
    ]);
  });

  it.each([true, false])(
    "refocuses next frame only when focus left the modal (%s)",
    async (outside) => {
      const { title, view } = await openTab(),
        frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
      view["state"] = { ...view["state"], userTitle: "Build" };
      click(title);
      const { input, cancel } = controls();
      input.setSelectionRange(2, 3);
      if (outside) input.blur();
      else cancel.focus();
      expect(frame).toHaveBeenCalledOnce();
      frame.mock.calls[0]?.[0](0);
      expect(document.activeElement).toBe(outside ? input : cancel);
      expect([input.selectionStart, input.selectionEnd]).toEqual(
        outside ? [0, 5] : [2, 3],
      );
    },
  );

  it("keeps draft and selection during OSC and language changes", async () => {
    const { context, title, view } = await openTab();
    click(title);
    const { input, rename } = controls();
    expect(input.value).toBe("");
    input.value = "draft";
    input.setSelectionRange(1, 3);
    view["rawTitle"] = "running";
    expect(input.placeholder).toBe("running");
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual([
      "draft",
      1,
      3,
    ]);
    // An unnamed integrated profile with no executable has no generated name.
    view["state"] = {
      ...view["state"],
      profile: {
        ...Settings.Profile.DEFAULTS.integrated,
        name: "",
        executable: "",
      },
    };
    view["rawTitle"] = "";
    expect(input.placeholder).toBe(
      "components.terminal.rename-modal.placeholder-automatic",
    );
    Object.assign(context.language, {
      value: { t: vi.fn((key: string) => `translated ${key}`) },
    });
    await context.language.onChangeLanguage.emit("de");
    expect(input.form?.querySelector("label")?.textContent).toBe(
      "translated components.terminal.rename-modal.input-label",
    );
    expect(rename.textContent).toBe(
      "translated components.terminal.rename-modal.rename",
    );
    expect(input.placeholder).toBe(
      "translated components.terminal.rename-modal.placeholder-automatic",
    );
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual([
      "draft",
      1,
      3,
    ]);
  });

  it("shows a new profile name immediately in the open rename dialog while the program title is empty", async () => {
    const { title, view } = await openTab();
    view["state"] = {
      ...view["state"],
      profile: { ...Settings.Profile.DEFAULTS.integrated, name: "Shell" },
    };
    click(title);
    const { input } = controls();
    expect(view["rawTitle"]).toBe("");
    expect(input.placeholder).toBe("Shell");
    view["state"] = {
      ...view["state"],
      profile: { ...Settings.Profile.DEFAULTS.integrated, name: "Build" },
    };
    expect(input.placeholder).toBe("Build");
  });

  it("submits a trimmed name and restores automatic naming for a blank value", async () => {
    const { title, view } = await openTab();
    view["rawTitle"] = "shell";
    click(title);
    controls().input.value = "  Build  ";
    pressEnter();
    expect(view.getDisplayText()).toBe("Build");
    click(title);
    controls().input.value = "   ";
    pressEnter();
    expect(view["state"].userTitle).toBe("");
    expect(view.getDisplayText()).toBe("shell");
  });

  it("normalizes runs of CR, LF and NUL before writing", async () => {
    const { title, view } = await openTab();
    click(title);
    // Text inputs strip CR/LF on assignment. Supply the raw submit value.
    vi.spyOn(controls().input, "value", "get").mockReturnValue(
      " a\r\n\0b\nc\0d ",
    );
    pressEnter();
    expect(view["state"].userTitle).toBe("a b c d");
  });

  it("skips an unchanged title", async () => {
    const { title, view } = await openTab();
    view["state"] = { ...view["state"], userTitle: "Build" };
    const before = view["state"];
    click(title);
    controls().input.value = " Build ";
    pressEnter();
    expect(view["state"]).toBe(before);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each(["Escape", "Cancel", "Enter on Cancel"])(
    "%s closes without a write",
    async (gesture) => {
      const { title, view } = await openTab(),
        before = view["state"];
      click(title);
      const { input, cancel, modal } = controls();
      input.value = "discard";
      if (gesture === "Escape")
        input.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      else if (gesture === "Cancel") cancel.click();
      else {
        cancel.focus();
        pressEnter();
      }
      expect(modal.isConnected).toBe(false);
      expect(view["state"]).toBe(before);
    },
  );

  it.each([
    { isComposing: true },
    { keyCode: 229 },
    { altKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { metaKey: true },
  ])("ignores Enter with %j", async (init) => {
    const { title, view } = await openTab();
    click(title);
    const { input, modal } = controls();
    input.value = "draft";
    pressEnter(init);
    expect(modal.isConnected).toBe(true);
    expect(view["state"].userTitle).toBe("");
    pressEnter();
    expect(view["state"].userTitle).toBe("draft");
  });

  it("ignores a modified Enter on the Rename button", async () => {
    const { title, view } = await openTab();
    click(title);
    const { input, rename, modal } = controls();
    input.value = "draft";
    rename.focus();
    pressEnter({ shiftKey: true });
    expect(modal.isConnected).toBe(true);
    expect(view["state"].userTitle).toBe("");
    pressEnter();
    expect(view["state"].userTitle).toBe("draft");
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "lets the IME handle Escape with %j",
    async (init) => {
      const { title } = await openTab();
      click(title);
      const { input, modal } = controls(),
        bubble = vi.fn();
      modal.addEventListener("keydown", bubble);
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        ...init,
      });
      input.dispatchEvent(event);
      expect(modal.isConnected).toBe(true);
      expect(bubble).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    },
  );

  it("guards the first matching Escape binding throughout composition", async () => {
    const { title, closed } = await openTab();
    click(title);
    const { input, cancel, modal } = controls();
    input.dispatchEvent(new Event("compositionstart"));
    cancel.focus();
    const escape = () =>
      cancel.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    const accepted = escape();
    expect(modal.isConnected).toBe(true);
    expect(accepted).toBe(true);
    expect(closed).not.toHaveBeenCalled();
    input.dispatchEvent(new Event("compositionend"));
    expect(escape()).toBe(false);
    expect(closed).toHaveBeenCalledOnce();
  });

  it.each(["compositionstart", "isComposing", "keyCode"])(
    "lets Enter commit a candidate and ignores its implicit submit (%s)",
    async (signal) => {
      const { title, view } = await openTab();
      click(title);
      const { input, form, modal } = controls();
      if (signal === "compositionstart")
        input.dispatchEvent(new Event("compositionstart"));
      const key = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        isComposing: signal === "isComposing",
        keyCode: signal === "keyCode" ? 229 : 13,
      });
      expect(input.dispatchEvent(key)).toBe(true);
      // Chromium may finish composition before attempting implicit submission.
      input.value = "候補";
      input.dispatchEvent(new Event("compositionend"));
      form.requestSubmit();
      expect(modal.isConnected).toBe(true);
      expect(view["state"].userTitle).toBe("");
      pressEnter();
      expect(view["state"].userTitle).toBe("候補");
    },
  );

  it("keeps Escape and Enter inside an active IME composition", async () => {
    const { title, view } = await openTab();
    click(title);
    const { input, modal } = controls();
    input.value = "draft";
    input.dispatchEvent(new Event("compositionstart"));
    pressEnter();
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(modal.isConnected).toBe(true);
    expect(view["state"].userTitle).toBe("");
    input.dispatchEvent(new Event("compositionend"));
    pressEnter();
    expect(view["state"].userTitle).toBe("draft");
  });

  it("focuses the same field on re-entry", async () => {
    const { title, opened } = await openTab();
    click(title);
    const { input, cancel } = controls();
    cancel.focus();
    click(title);
    expect(opened).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(input);
  });

  it("can reopen after the host throws from open", async () => {
    const { view, opened } = await openTab();
    opened.mockImplementationOnce(() => {
      throw new Error("open failed");
    });
    expect(() => {
      view["openRenameDialog"]("command");
    }).toThrow("open failed");
    view["openRenameDialog"]("command");
    expect(controls().input).toBe(document.activeElement);
  });

  it("closes on unload and ignores a stale submit after reopening", async () => {
    const { title, view } = await openTab(),
      before = view["state"];
    click(title);
    const stale = controls();
    stale.input.value = "discard";
    view.unload();
    expect(stale.modal.isConnected).toBe(false);
    view.load();
    await view["onOpen"]();
    click(title);
    const current = controls();
    stale.form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(view["state"]).toBe(before);
    expect(current.modal.isConnected).toBe(true);
  });

  it("ignores a submit during the host's closing animation", async () => {
    const { title, view } = await openTab(),
      before = view["state"];
    click(title);
    const { input, cancel, form } = controls();
    input.value = "discard";
    vi.spyOn(Modal.prototype, "close").mockImplementationOnce(vi.fn());
    cancel.click();
    form.requestSubmit();
    expect(view["state"]).toBe(before);
  });

  it("opens a fresh dialog during animated close and keeps it after the old onClose", async () => {
    const { opened, title, view } = await openTab();
    click(title);
    const old = opened.mock.contexts[0];
    if (!(old instanceof Modal)) throw new Error("Missing closing modal");
    vi.spyOn(Modal.prototype, "close").mockImplementationOnce(vi.fn());
    controls().cancel.click();
    click(title);
    expect(opened).toHaveBeenCalledTimes(2);
    old.app.keymap.popScope(old.scope);
    old.containerEl.remove();
    old.onClose();
    renameByDoubleClick(title, view);
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it("discards a submit if the leaf has switched views", async () => {
    const { title, view, leaf } = await openTab(),
      before = view["state"];
    click(title);
    const { input, modal } = controls();
    input.value = "discard";
    leaf.view = new WorkspaceLeaf().view;
    pressEnter();
    expect(view["state"]).toBe(before);
    expect(modal.isConnected).toBe(false);
  });

  it.each(["hidden tab", "visible tab", "more-options"])(
    "opens Rename through the %s menu callback",
    async (source) => {
      const { view, opened } = await openTab();
      const actions = terminalMenuActions((menu) => {
        // WorkspaceLeaf builds a hidden tab's menu without calling onPaneMenu.
        if (source !== "more-options") view.onTabMenu(menu);
        if (source !== "hidden tab")
          view.onPaneMenu(
            menu,
            source === "more-options" ? source : "tab-header",
          );
      });
      actions.get("components.terminal.menus.rename")?.();
      const modal = opened.mock.contexts[0];
      if (!(modal instanceof Modal))
        throw new Error("Rename menu item did not open a dialog");
      expect(modal.shouldRestoreSelection).toBe(source !== "more-options");
    },
  );

  it("preserves the host modal's Tab focus container", async () => {
    const { title, opened } = await openTab();
    click(title);
    const modal = opened.mock.contexts[0];
    if (!(modal instanceof Modal)) throw new Error("Missing modal");
    expect(modal.scope.tabFocusContainerEl).toBe(modal.containerEl);
  });

  it("caps the rename dialog width with the theme's dialog maximum", () => {
    const css = readFileSync(
      join(import.meta.dirname, "../../../src/terminal/view.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\.terminal\\:rename-modal\s*\{\s*width: min\(var\(--dialog-width, 440px\), var\(--dialog-max-width, 90vw\)\)/u,
    );
  });

  it.each(["editor", "window"])(
    "skips queued focus restore when focus moves to another %s",
    async (target) => {
      const { view, title } = await openTab();
      const focus = vi.fn();
      Object.defineProperty(view, "emulator", {
        value: { terminal: { focus } },
        writable: true,
      });
      Object.defineProperty(view.contentEl, "offsetParent", {
        value: document.body,
      });
      click(title);
      controls().cancel.click();
      const editor = document.createElement("input");
      document.body.append(editor);
      if (target === "editor") editor.focus();
      vi.spyOn(document, "hasFocus").mockReturnValue(target === "editor");
      await Promise.resolve();
      expect(focus).not.toHaveBeenCalled();
      editor.remove();
    },
  );

  it.each(["focused", "active", "double-click", "hidden", "replaced"])(
    "restores focus for a visible terminal when invoked from %s",
    async (source) => {
      const { view, leaf, title, workspace, opened } = await openTab(),
        focus = vi.fn();
      Object.defineProperty(view, "emulator", {
        value: { terminal: { focus } },
        writable: true,
      });
      Object.defineProperty(view.contentEl, "offsetParent", {
        value: source === "hidden" ? null : document.body,
      });
      if (source === "focused") {
        document.body.append(view.contentEl);
        view.contentEl.tabIndex = 0;
        view.contentEl.focus();
      }
      if (source === "active")
        vi.spyOn(workspace, "getActiveViewOfType").mockReturnValue(view);
      if (["focused", "active"].includes(source))
        view["openRenameDialog"]("command");
      else click(title);
      const modal = opened.mock.contexts[0];
      if (!(modal instanceof Modal)) throw new Error("Missing modal");
      expect(modal.shouldRestoreSelection).toBe(false);
      if (source === "replaced") leaf.view = new WorkspaceLeaf().view;
      controls().cancel.click();
      await Promise.resolve();
      expect(focus).toHaveBeenCalledTimes(
        ["focused", "active", "double-click"].includes(source) ? 1 : 0,
      );
      view.contentEl.remove();
    },
  );
});
