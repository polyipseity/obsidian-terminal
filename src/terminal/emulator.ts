import {
  type Fixed,
  SI_PREFIX_SCALE,
  activeSelf,
  asyncDebounce,
  deepFreeze,
  dynamicRequire,
  dynamicRequireLazy,
  fixTyped,
  importable,
  launderUnchecked,
  markFixed,
} from "@polyipseity/obsidian-plugin-library";
import type {
  ITerminalInitOnlyOptions,
  ITerminalOptions,
  Terminal,
} from "@xterm/xterm";
import get from "es-toolkit/compat/get";
import { noop, throttle } from "es-toolkit/function";
import type { AsyncOrSync } from "ts-essentials";
import { BUNDLE } from "../imports.js";
import {
  TERMINAL_EMULATOR_RESIZE_WAIT,
  TERMINAL_PTY_RESIZE_WAIT,
} from "../magic.js";
import { spawnPromise } from "../utils.js";
import { ConPtyReflow } from "./conpty-reflow.js";
import { applyEnv } from "./environment.js";
import { ConPtyControlError, type Pseudoterminal } from "./pseudoterminal.js";
import { writePromise } from "./utils.js";

// Types only. Mobile builds flag static imports of Node.js built-ins, even
// type-only imports. TypeScript erases this alias.
type ChildProcessByStdio<
  I extends null | import("node:stream").Writable,
  O extends null | import("node:stream").Readable,
  E extends null | import("node:stream").Readable,
> = import("node:child_process").ChildProcessByStdio<I, O, E>;

const childProcess = dynamicRequire<typeof import("node:child_process")>(
    BUNDLE,
    "node:child_process",
  ),
  xterm = dynamicRequireLazy<typeof import("@xterm/xterm")>(
    BUNDLE,
    "@xterm/xterm",
  ),
  xtermAddonFit = dynamicRequireLazy<typeof import("@xterm/addon-fit")>(
    BUNDLE,
    "@xterm/addon-fit",
  ),
  xtermAddonSerialize = dynamicRequireLazy<
    typeof import("@xterm/addon-serialize")
  >(BUNDLE, "@xterm/addon-serialize");

export const SUPPORTS_EXTERNAL_TERMINAL_EMULATOR = importable(
  BUNDLE,
  "node:child_process",
);

export interface ExternalTerminalSpawnOptions {
  readonly cwd?: string | undefined;
  readonly environment?: readonly (readonly [string, string])[] | undefined;
}

/** An addons.serialize override must depend only on state covered by the cache key. */
interface HistorySnapshot {
  readonly state: XtermTerminalEmulator.State;
  readonly baseY: number;
  readonly length: number;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly writeKey: string;
}

/**
 * An unknown xterm representation falls back to fresh serialization.
 * Do not call serialize() synchronously from an empty chunk's write callback
 * or from an xterm event listener during reset().
 */
function historyWriteKey(terminal: Terminal): string | undefined {
  const core: unknown = get(terminal, ["_core"]);
  if (terminal.buffer.active.type === "normal") {
    // A non-empty chunk still counts as pending during its write callback,
    // so the callback sees fresh output before onWriteParsed fires.
    return get(core, ["_writeBuffer", "_pendingData"]) === 0
      ? "normal"
      : undefined;
  }
  // SerializeAddon 0.14 appends the current SGR even with both exclusions.
  // These attributes are shared by the normal and alternate screens.
  const attrs: unknown = get(core, ["_inputHandler", "_curAttrData"]),
    fg: unknown = get(attrs, ["fg"]),
    bg: unknown = get(attrs, ["bg"]),
    extended: unknown = get(attrs, ["extended", "ext"]);
  return typeof fg === "number" &&
    typeof bg === "number" &&
    typeof extended === "number"
    ? `${String(fg)}/${String(bg)}/${String(extended)}`
    : undefined;
}

export async function spawnExternalTerminalEmulator(
  executable: string,
  args?: readonly string[],
  options: ExternalTerminalSpawnOptions = {},
): Promise<ChildProcessByStdio<null, null, null>> {
  const { cwd, environment } = options;
  const childProcess2 = await childProcess;
  const ret = await spawnPromise(async () =>
    childProcess2.spawn(executable, args ?? [], {
      cwd,
      detached: true,
      env: await applyEnv({ fixed: "external", profile: environment }),
      shell: true,
      stdio: ["ignore", "ignore", "ignore"],
    }),
  );
  try {
    ret.unref();
  } catch (error) {
    self.console.warn(error);
  }
  return ret;
}

export class XtermTerminalEmulator<A> {
  public static readonly type = "xterm-256color";
  public readonly terminal;
  public readonly addons;
  public readonly pseudoterminal;

  protected readonly resizeEmulator = asyncDebounce(
    throttle(
      (
        resolve: (value: AsyncOrSync<void>) => void,
        reject: (reason?: unknown) => void,
        columns: number,
        rows: number,
      ) => {
        try {
          this.#conPtyReflow.resize(columns, rows);
          resolve();
        } catch (error) {
          reject(error);
        }
      },
      TERMINAL_EMULATOR_RESIZE_WAIT * SI_PREFIX_SCALE,
    ),
  );

  protected readonly resizePTY = asyncDebounce(
    throttle(
      (
        resolve: (value: AsyncOrSync<void>) => void,
        _reject: (reason?: unknown) => void,
        columns: number,
        rows: number,
        mustResizePseudoterminal: boolean,
        xtermReady: Promise<void>,
      ) => {
        resolve(
          (async (): Promise<void> => {
            try {
              // The xterm resize lands before the backend resize.
              await xtermReady;
              const pty = await this.pseudoterminal;
              if (pty.resize && this.#conPtyReflow.correcting) {
                await this.#resizeConPty(pty);
              } else if (
                pty.resize &&
                (pty.resizeIsAcknowledged !== true ||
                  this.#lastPTYSize?.[0] !== columns ||
                  this.#lastPTYSize[1] !== rows)
              ) {
                const generation = ++this.#ptyResizeGeneration;
                // A pending size change invalidates the previous size.
                this.#lastPTYSize = void 0;
                await pty.resize(columns, rows);
                if (generation === this.#ptyResizeGeneration) {
                  this.#lastPTYSize = [columns, rows];
                }
              }
            } catch (error) {
              this.#lastPTYSize = void 0;
              if (mustResizePseudoterminal) {
                throw error;
              }
              /* @__PURE__ */ activeSelf(this.terminal.element).console.debug(
                error,
              );
            }
          })(),
        );
      },
      TERMINAL_PTY_RESIZE_WAIT * SI_PREFIX_SCALE,
    ),
  );

  #running = true;
  #snapshot: HistorySnapshot | undefined;
  #lastPTYSize: readonly [columns: number, rows: number] | undefined;
  #ptyResizeGeneration = 0;
  readonly #conPtyReflow: ConPtyReflow;
  /** ConPTY resizes, one after another. */
  #conPtyResizes: Promise<void> = Promise.resolve();
  readonly #opening = new AbortController();
  readonly #opened: Promise<Pseudoterminal>;
  readonly #ptyExit: Promise<void>;

  public constructor(
    protected readonly element: HTMLElement,
    pseudoterminal: (
      terminal: Terminal,
      addons: XtermTerminalEmulator<A>["addons"],
      signal: AbortSignal,
    ) => AsyncOrSync<Pseudoterminal>,
    state?: XtermTerminalEmulator.State,
    options?: ITerminalInitOnlyOptions & ITerminalOptions,
    addons?: A,
  ) {
    this.terminal = new xterm.Terminal(options);
    this.terminal.open(element);
    const { terminal } = this;
    const invalidate = (): void => {
        this.#snapshot = undefined;
      },
      invalidateNormal = (): void => {
        if (this.#snapshot && terminal.buffer.active.type === "normal") {
          invalidate();
        }
      };
    terminal.onWriteParsed(invalidateNormal);
    // Shrinking can discard lines below the cursor even if the cached size is restored.
    terminal.onResize(invalidate);
    // Includes reset() and switches in the middle of a single parsed write.
    terminal.buffer.onBufferChange(invalidate);
    this.#conPtyReflow = new ConPtyReflow(terminal);

    const addons0 = Object.assign(
      {
        fit: new xtermAddonFit.FitAddon(),
        serialize: new xtermAddonSerialize.SerializeAddon(),
      },
      addons,
    );
    for (const addon of Object.values(addons0)) {
      terminal.loadAddon(addon);
    }
    this.addons = addons0;
    let write = Promise.resolve();
    if (state) {
      terminal.resize(state.columns, state.rows);
      write = writePromise(terminal, state.data).then(() => {
        // Restore scroll position after data is written
        // If user was at bottom, restore auto-scroll behavior
        if (
          state.scrollLine === XtermTerminalEmulator.State.SCROLL_LINE_BOTTOM
        ) {
          terminal.scrollToBottom();
          return;
        }
        // User was scrolled up - restore exact position with bounds checking
        const { active } = terminal.buffer,
          safeScrollLine = Math.min(
            Math.max(0, state.scrollLine),
            active.baseY,
          );
        terminal.scrollToLine(safeScrollLine);
      });
    }
    this.#opened = write.then(() =>
      pseudoterminal(terminal, addons0, this.#opening.signal),
    );
    this.pseudoterminal = this.#opened.then(async (pty0) => {
      await pty0.pipe(terminal);
      if (this.#running) {
        // ConPTY's screen now follows the terminal's.
        this.#conPtyReflow.active = pty0.win32Backend === "conpty";
      }
      void pty0.consoleHost?.then(({ engine }) => {
        if (this.#conPtyReflow.active) {
          // The console host built into Windows repaints after every resize.
          this.#conPtyReflow.repaints = engine === "conhost";
        }
      }, noop);
      return pty0;
    });
    this.pseudoterminal.catch(noop);
    // Observe exit even when aborted piping prevents public PTY readiness.
    this.#ptyExit = this.#opened
      .then(async (pty0) => {
        await pty0.onExit;
      })
      .finally(() => {
        this.#running = false;
        // ConPTY is gone: nothing repaints or reflows the screen any more.
        this.#conPtyReflow.active = false;
        this.#conPtyReflow.repaints = false;
      })
      .catch(noop);
  }

  public async close(mustClosePseudoterminal = true): Promise<void> {
    this.#opening.abort();
    // Detach immediately, even while PTY startup or termination is pending.
    this.element.remove();
    let pseudoterminalCloseFailed = false;
    let pseudoterminalCloseError: unknown;
    try {
      if (this.#running) {
        // Startup cancellation must not wait for pipe() to select a session.
        // A cancelled factory leaves no PTY to kill.
        let pty: Pseudoterminal | undefined;
        try {
          pty = await this.#opened;
        } catch (error) {
          if (!(
            error instanceof ConPtyControlError && error.reason === "aborted"
          )) {
            throw error;
          }
        }
        // Keep actual kill failures outside the factory cancellation handler.
        await pty?.kill();
      }
    } catch (error) {
      pseudoterminalCloseFailed = true;
      pseudoterminalCloseError = error;
      if (!mustClosePseudoterminal)
        /* @__PURE__ */ activeSelf(this.terminal.element).console.debug(error);
    }
    // Piping may still attach listeners and addons; join it before disposal.
    await this.pseudoterminal.catch(noop);
    this.#conPtyReflow.dispose();
    // Dispose outer addons before xterm.
    for (const addon of Object.values(this.addons).reverse()) {
      try {
        addon.dispose();
      } catch (error) {
        /* @__PURE__ */ activeSelf(this.terminal.element).console.debug(error);
      }
    }
    try {
      this.terminal.dispose();
    } catch (error) {
      /* @__PURE__ */ activeSelf(this.terminal.element).console.debug(error);
    }
    if (mustClosePseudoterminal && pseudoterminalCloseFailed)
      throw pseudoterminalCloseError;
    // A child may ignore termination, so dispose before waiting for its exit.
    if (!pseudoterminalCloseFailed) await this.#ptyExit;
  }

  public async resize(mustResizePseudoterminal = true): Promise<void> {
    const { addons, resizeEmulator, resizePTY } = this,
      { fit } = addons,
      dim = fit.proposeDimensions();
    if (dim) {
      const { cols, rows } = dim;
      if (isFinite(cols) && isFinite(rows)) {
        const xtermReady = resizeEmulator(cols, rows);
        await Promise.all([
          xtermReady,
          resizePTY(cols, rows, mustResizePseudoterminal, xtermReady),
        ]);
      }
    }
  }

  /**
   * Send ConPTY every size the terminal took, in the order it took them.
   * ConPTY reflows its screen at each size, and the terminal moved its cursor
   * to the row ConPTY puts its own on, so ConPTY must take the same steps.
   */
  async #resizeConPty(pty: Pseudoterminal): Promise<void> {
    const run = this.#conPtyResizes.then(async () => {
      const reflow = this.#conPtyReflow,
        sizes = reflow.takeSizes(),
        { cols, rows } = this.terminal,
        last = sizes.at(-1) ?? this.#lastPTYSize;
      if (last?.[0] !== cols || last[1] !== rows) {
        // ConPTY missed a size, after a failed resize: it jumps to this one.
        sizes.push([cols, rows]);
        reflow.invalidate();
      }
      for (const [columns, rows0] of sizes) {
        ++this.#ptyResizeGeneration;
        this.#lastPTYSize = void 0;
        try {
          await pty.resize?.(columns, rows0);
        } catch (error) {
          reflow.invalidate();
          throw error;
        }
        this.#lastPTYSize = [columns, rows0];
      }
    });
    this.#conPtyResizes = run.catch(noop);
    await run;
  }

  public reopen(): void {
    const { element, terminal } = this;
    // Unnecessary: terminal.element?.remove()
    terminal.open(element);
  }

  public serialize(): XtermTerminalEmulator.State {
    const { terminal } = this,
      { cols: columns, rows, buffer } = terminal,
      { baseY, length, cursorX, cursorY, viewportY } = buffer.normal,
      scrollLine =
        viewportY === baseY
          ? XtermTerminalEmulator.State.SCROLL_LINE_BOTTOM
          : viewportY,
      writeKey = historyWriteKey(terminal),
      cached = this.#snapshot;
    if (
      cached &&
      cached.state.columns === columns &&
      cached.state.rows === rows &&
      cached.state.scrollLine === scrollLine &&
      cached.baseY === baseY &&
      cached.length === length &&
      cached.cursorX === cursorX &&
      cached.cursorY === cursorY &&
      cached.writeKey === writeKey
    ) {
      return cached.state;
    }

    const state = deepFreeze({
      columns,
      data: this.addons.serialize.serialize({
        excludeAltBuffer: true,
        excludeModes: true,
      }),
      rows,
      scrollLine,
    });
    this.#snapshot =
      writeKey === undefined
        ? undefined
        : { state, baseY, length, cursorX, cursorY, writeKey };
    return state;
  }
}
export namespace XtermTerminalEmulator {
  export interface State {
    readonly columns: number;
    readonly rows: number;
    readonly data: string;

    /** Line number, or {@link State.SCROLL_LINE_BOTTOM} to pin to the bottom. */
    readonly scrollLine: number;
  }
  export namespace State {
    export const SCROLL_LINE_BOTTOM = -1;
    export const DEFAULT: State = deepFreeze({
      columns: 1,
      data: "",
      rows: 1,
      scrollLine: SCROLL_LINE_BOTTOM,
    });
    export function fix(self0: unknown): Fixed<State> {
      const unc = launderUnchecked<State>(self0);
      return markFixed(self0, {
        columns: fixTyped(DEFAULT, unc, "columns", ["number"]),
        data: fixTyped(DEFAULT, unc, "data", ["string"]),
        rows: fixTyped(DEFAULT, unc, "rows", ["number"]),
        scrollLine: fixTyped(DEFAULT, unc, "scrollLine", ["number"]),
      });
    }
  }
}
