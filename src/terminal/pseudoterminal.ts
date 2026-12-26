import {
  Functions,
  Platform,
  ResourceComponent,
  SI_PREFIX_SCALE,
  acquireConditionally,
  activeSelf,
  anyToError,
  asyncFunction,
  attachFunctionSourceMap,
  clear,
  consumeEvent,
  deepFreeze,
  deopaque,
  dynamicRequire,
  getKeyModifiers,
  inSet,
  launderUnchecked,
  lazyInit,
  logFormat,
  notice2,
  printError,
  promisePromise,
  remove,
  replaceAllRegex,
  sleep2,
  toJSONOrString,
  typedKeys,
} from "@polyipseity/obsidian-plugin-library";
import type { IMarker, Terminal } from "@xterm/xterm";
import { type Program, parse } from "acorn";
import inspect, { type Options } from "browser-util-inspect";
import { noop } from "es-toolkit/function";
import { isNil } from "es-toolkit/predicate";
import {
  DEFAULT_ENCODING,
  EXIT_SUCCESS,
  MAX_LOCK_PENDING,
  TERMINAL_CONPTY_HOST_EXIT_WAIT,
  TERMINAL_CONPTY_RESIZE_REPAINT_WINDOW,
  TERMINAL_EXIT_CLEANUP_WAIT,
  TERMINAL_OUTPUT_HIGH_WATER_BYTES,
  TERMINAL_OUTPUT_LOW_WATER_BYTES,
  TERMINAL_OUTPUT_WRITE_SLICE_BYTES,
  TERMINAL_RESIZER_WATCHDOG_WAIT,
  WIN32_EXIT_COMMAND_NOT_FOUND,
  WIN32_EXIT_SHELL_START_FAILED,
  WINDOWS_CMD_PATH,
  WINDOWS_CONHOST_PATH,
} from "../magic.js";
import { spawnPromise, writePromise } from "../utils.js";
import {
  CONTROL_SEQUENCE_INTRODUCER as CSI,
  CursoredText,
  NORMALIZED_LINE_FEED,
  TerminalTextArea,
  normalizeText,
  writePromise as tWritePromise,
} from "./utils.js";

import ansi from "ansi-escape-sequences";
import AsyncLock from "async-lock";
import type { DeveloperConsoleContext } from "obsidian-terminal";
import type { Position } from "source-map";
import type { FileResult } from "tmp-promise";
import type { AsyncOrSync } from "ts-essentials";
import { BUNDLE } from "../imports.js";
import type { TerminalPlugin } from "../main.js";
import type { Log } from "../patch.js";
// Type-only: erased at build, so the value import of `Pseudoterminal` in
// `settings-data.ts` cannot become a runtime cycle.
import type { Settings } from "../settings-data.js";
import { DisposerAddon } from "./emulator-addons.js";
import { applyEnv } from "./environment.js";
import {
  FOREGROUND_FD,
  FOREGROUND_FD_ENVIRONMENT_VARIABLE,
  type ForegroundProgram,
  ForegroundProgramDecoder,
  type ForegroundProgramListener,
} from "./foreground-program.js";
import unixPseudoterminalPy from "./unix_pseudoterminal.py";
import win32ConPtyPy from "./win32_conpty.py";
import win32ResizerPy from "./win32_resizer.py";

// Types only. Mobile builds flag static imports of Node.js built-ins, even
// type-only imports. TypeScript erases this alias.
type PipedChildProcess =
  import("node:child_process").ChildProcessWithoutNullStreams;

const childProcess = dynamicRequire<typeof import("node:child_process")>(
    BUNDLE,
    "node:child_process",
  ),
  crypto = dynamicRequire<typeof import("node:crypto")>(BUNDLE, "node:crypto"),
  fsPromises = dynamicRequire<typeof import("node:fs/promises")>(
    BUNDLE,
    "node:fs/promises",
  ),
  net = dynamicRequire<typeof import("node:net")>(BUNDLE, "node:net"),
  os = dynamicRequire<typeof import("node:os")>(BUNDLE, "node:os"),
  path = dynamicRequire<typeof import("node:path")>(BUNDLE, "node:path"),
  stream = dynamicRequire<typeof import("node:stream")>(BUNDLE, "node:stream"),
  url = dynamicRequire<typeof import("node:url")>(BUNDLE, "node:url"),
  tmpPromise = dynamicRequire<typeof import("tmp-promise")>(
    BUNDLE,
    "tmp-promise",
  );

export interface PausableStream {
  readonly pause: () => void;
  readonly resume: () => void;
}

export interface TerminalOutputBackpressure {
  /** Accounts one chunk given to `Terminal.write`. The promise must settle
   * when xterm has parsed the chunk. */
  readonly track: (chunk: Buffer | string, written: Promise<unknown>) => void;
  /** Stops accounting and resumes every paused source stream. */
  readonly dispose: () => void;
}

/**
 * Bounds the xterm write queue by pausing the source streams while too many
 * written bytes await parsing: pause above `highWaterBytes` of unparsed data,
 * resume below `lowWaterBytes`.
 */
export function createTerminalOutputBackpressure(
  streams: readonly PausableStream[],
  highWaterBytes = TERMINAL_OUTPUT_HIGH_WATER_BYTES,
  lowWaterBytes = TERMINAL_OUTPUT_LOW_WATER_BYTES,
): TerminalOutputBackpressure {
  let disposed = false,
    paused = false,
    pendingBytes = 0;
  const apply = (action: "pause" | "resume"): void => {
    for (const stream0 of streams) {
      try {
        stream0[action]();
      } catch (error) {
        /* @__PURE__ */ self.console.debug(error);
      }
    }
  };
  return {
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      if (paused) {
        paused = false;
        apply("resume");
      }
    },
    track(chunk, written): void {
      if (disposed) {
        return;
      }
      const size = typeof chunk === "string" ? chunk.length : chunk.byteLength;
      pendingBytes += size;
      if (!paused && pendingBytes > highWaterBytes) {
        paused = true;
        apply("pause");
      }
      const drain = (): void => {
        pendingBytes -= size;
        if (!disposed && paused && pendingBytes < lowWaterBytes) {
          paused = false;
          apply("resume");
        }
      };
      written.then(drain, drain);
    },
  };
}

/**
 * Writes one child chunk to xterm in bounded slices.
 *
 * xterm parses each `Terminal.write` chunk as one uninterruptible task and
 * checks its frame budget only between chunks, so the chunk size delivered by
 * the pipe decides renderer long-task length. Bounded slices let the renderer
 * interleave frames with parsing no matter how large the pipe's delivery was.
 * Byte- and code-unit-boundary splits are safe: xterm's streaming decoders
 * carry partial UTF-8 sequences and split surrogates across writes.
 *
 * The returned promise settles after xterm has parsed every slice.
 */
export async function writeTerminalSliced(
  terminal: Terminal,
  chunk: Buffer | string,
  sliceBytes = TERMINAL_OUTPUT_WRITE_SLICE_BYTES,
): Promise<void> {
  const length = typeof chunk === "string" ? chunk.length : chunk.byteLength;
  if (length <= sliceBytes) {
    return tWritePromise(terminal, chunk);
  }
  const writes: Promise<void>[] = [];
  for (let offset = 0; offset < length; offset += sliceBytes) {
    writes.push(
      tWritePromise(
        terminal,
        typeof chunk === "string"
          ? chunk.slice(offset, offset + sliceBytes)
          : chunk.subarray(offset, offset + sliceBytes),
      ),
    );
  }
  await Promise.all(writes);
}

export interface ResizeRepaintWindow {
  /** Restarts the window at the current time. */
  readonly arm: () => void;
  /** True while the window is open. */
  readonly active: () => boolean;
}

/** Tracks the span after a resize in which chunks are written unsliced (see
 * `TERMINAL_CONPTY_RESIZE_REPAINT_WINDOW`). */
export function createResizeRepaintWindow(
  windowSeconds: number,
  now: () => number = monotonicNowMs,
): ResizeRepaintWindow {
  let lastArmMs = Number.NEGATIVE_INFINITY;
  return {
    active: (): boolean => now() - lastArmMs < windowSeconds * SI_PREFIX_SCALE,
    arm: (): void => {
      lastArmMs = now();
    },
  };
}

/** Mirrors a child's stderr to the developer console, best effort. The
 * Python helpers write only failures there. */
export function logChildStderr(child: PipedChildProcess): void {
  try {
    child.stderr.on("data", (chunk: Buffer | string) => {
      self.console.error(chunk.toString(DEFAULT_ENCODING));
    });
  } catch (error) {
    self.console.warn(error);
  }
}

async function clearTerminal(terminal: Terminal, keep = false): Promise<void> {
  const { rows } = terminal;
  await tWritePromise(
    terminal,
    `${
      keep ? NORMALIZED_LINE_FEED.repeat(Math.max(rows - 1, 0)) : ""
    }${ansi.erase.display(keep ? 2 : 3)}${ansi.cursor.position()}`,
  );
}

export interface PipeShellToTerminalOptions {
  /** Output stays out of the terminal until this settles, either way, and is
   * then written in order. */
  readonly holdOutput?: Promise<unknown> | undefined;
  /** While active, chunks bypass write slicing. */
  readonly repaintWindow?: Pick<ResizeRepaintWindow, "active"> | undefined;
  /** Drops the first output chunk unwritten and untracked. */
  readonly skipFirstChunk?: boolean | undefined;
}

/**
 * Wires one spawned shell to a terminal: sliced, backpressured output from
 * `outputs`, keyboard input into `shell.stdin`, and cleanup tied to both the
 * terminal's disposal and `onExit`.
 */
export async function pipeShellToTerminal(
  terminal: Terminal,
  shell: PipedChildProcess,
  outputs: readonly PipedChildProcess["stdout"][],
  onExit: Promise<unknown>,
  options?: PipeShellToTerminalOptions,
): Promise<void> {
  let skipNextChunk = options?.skipFirstChunk ?? false,
    // Chunks read while the output is held, in order, each with what settles
    // its backpressure; `null` once the output is released.
    held: (readonly [Buffer | string, () => void])[] | null =
      options?.holdOutput ? [] : null;
  const repaintWindow = options?.repaintWindow,
    backpressure = createTerminalOutputBackpressure(outputs),
    write = (chunk: Buffer | string): Promise<void> => {
      const sliceBytes =
          (repaintWindow?.active() ?? false)
            ? Number.POSITIVE_INFINITY
            : void 0,
        written = writeTerminalSliced(terminal, chunk, sliceBytes);
      written.catch((error: unknown) => {
        activeSelf(terminal.element).console.error(error);
      });
      return written;
    },
    reader = (chunk: Buffer | string): void => {
      if (skipNextChunk) {
        skipNextChunk = false;
        return;
      }
      if (held) {
        // Counted while held, so a flood pauses the shell until it is written.
        const chunks = held;
        backpressure.track(
          chunk,
          new Promise<void>((resolve) => {
            chunks.push([chunk, resolve]);
          }),
        );
        return;
      }
      backpressure.track(chunk, write(chunk));
    },
    release = (): void => {
      const chunks = held ?? [];
      held = null;
      for (const [chunk, done] of chunks) write(chunk).then(done, done);
    };
  options?.holdOutput?.then(release, release);
  await clearTerminal(terminal, true);
  terminal.loadAddon(
    new DisposerAddon(
      ...outputs.map((output) => (): void => {
        output.removeListener("data", reader);
      }),
      () => {
        // A disposed terminal takes no held output.
        held = null;
      },
      () => {
        backpressure.dispose();
      },
    ),
  );
  for (const output of outputs) {
    output.on("data", reader);
  }
  const writer = terminal.onData((data) => {
    // The terminal drops what its listener returns, so a write that fails
    // because the shell is gone must be caught here.
    writePromise(shell.stdin, data).catch((error: unknown) => {
      /* @__PURE__ */ self.console.debug(error);
    });
  });
  onExit.catch(noop).finally(() => {
    writer.dispose();
  });
}

/** True while the child has neither exited nor been signalled. */
function isRunning(child: {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
}): boolean {
  return child.exitCode === null && child.signalCode === null;
}

export interface Pseudoterminal {
  /** For ConPTY, resolves once authenticated readiness is accepted (including
   * host PID validation), even if the host exits immediately afterward.
   * Rejects if startup fails before that boundary; other backends only expose
   * their process, without ConPTY's startup guarantee. */
  readonly shell?: Promise<PipedChildProcess> | undefined;
  readonly kill: () => AsyncOrSync<void>;
  readonly onExit: Promise<NodeJS.Signals | number>;
  readonly pipe: (terminal: Terminal) => AsyncOrSync<void>;
  readonly resize?: (columns: number, rows: number) => AsyncOrSync<void>;
  /** True when resize resolves once the size is sent to a host that applies it exactly. */
  readonly resizeIsAcknowledged?: boolean;
  /** The host lays out output at the PTY's size, so the grid must stay in step. */
  readonly resizeRepaints?: boolean;
  /** Unix PTYs signal the program only when the window size changes. */
  readonly resizeSignalsChange?: boolean;
  /** The Windows backend in use. A ConHost fallback makes it differ from the
   * profile's, and the emulator must be configured for the one that runs. */
  readonly win32Backend?: Settings.Profile.Win32Backend | undefined;
  /** ConPTY only: the console host the session runs on, once the host is
   * ready. Rejects with {@link shell}. */
  readonly consoleHost?: Promise<ConPtyConsoleHost> | undefined;
  /** ConPTY only: keeps output out of the terminal until `until` settles,
   * either way, then writes it in order. Call it before {@link pipe}. */
  readonly holdOutput?: ((until: Promise<unknown>) => void) | undefined;
  /**
   * Unix only: hears the foreground program whenever it changes. A listener
   * that subscribes late is called once at once with the latest report, if
   * there is one. Returns what unsubscribes it. Reports come only from a
   * terminal spawned with `reportForegroundProgram`, and end when its
   * process exits.
   */
  readonly onForegroundProgram?:
    ((listener: ForegroundProgramListener) => () => void) | undefined;
}

export class RefPsuedoterminal<
  T extends Pseudoterminal,
> implements Pseudoterminal {
  public readonly onExit;
  protected readonly delegate: T;
  readonly #exit = promisePromise<NodeJS.Signals | number>();
  readonly #ref: [number];

  public constructor(delegate: RefPsuedoterminal<T> | T) {
    this.onExit = this.#exit.then(async ({ promise }) => promise);
    if (delegate instanceof RefPsuedoterminal) {
      this.delegate = delegate.delegate;
      this.#ref = delegate.#ref;
    } else {
      this.delegate = delegate;
      this.#ref = [0];
    }
    this.delegate.onExit.then(
      async (ret) => {
        (await this.#exit).resolve(ret);
      },
      async (error: unknown) => {
        (await this.#exit).reject(error);
      },
    );
    ++this.#ref[0];
  }

  public get shell(): Promise<PipedChildProcess> | undefined {
    return this.delegate.shell;
  }

  public get win32Backend(): Settings.Profile.Win32Backend | undefined {
    return this.delegate.win32Backend;
  }

  public get resizeIsAcknowledged(): boolean | undefined {
    return this.delegate.resizeIsAcknowledged;
  }

  public get resizeRepaints(): boolean | undefined {
    return this.delegate.resizeRepaints;
  }

  public get resizeSignalsChange(): boolean | undefined {
    return this.delegate.resizeSignalsChange;
  }

  public get consoleHost(): Promise<ConPtyConsoleHost> | undefined {
    return this.delegate.consoleHost;
  }

  public get holdOutput(): ((until: Promise<unknown>) => void) | undefined {
    const { delegate } = this;
    return delegate.holdOutput?.bind(delegate);
  }

  public get onForegroundProgram():
    ((listener: ForegroundProgramListener) => () => void) | undefined {
    const { delegate } = this;
    return delegate.onForegroundProgram?.bind(delegate);
  }

  public dup(): RefPsuedoterminal<T> {
    return new RefPsuedoterminal(this);
  }

  public async kill(): Promise<void> {
    if (--this.#ref[0] <= 0) {
      await this.delegate.kill();
    } else {
      (await this.#exit).resolve(EXIT_SUCCESS);
    }
  }

  public pipe(terminal: Terminal): AsyncOrSync<void> {
    return this.delegate.pipe(terminal);
  }

  public resize(columns: number, rows: number): AsyncOrSync<void> {
    const { delegate } = this;
    return delegate.resize?.(columns, rows);
  }
}

abstract class PseudoPseudoterminal implements Pseudoterminal {
  public readonly onExit;
  protected readonly terminals: Terminal[] = [];
  protected exited = false;
  readonly #exit = promisePromise<NodeJS.Signals | number>();

  public constructor() {
    this.onExit = this.#exit
      .then(async ({ promise }) => promise)
      .finally(() => {
        this.exited = true;
      })
      .finally(() => {
        clear(this.terminals);
      });
  }

  public async kill(): Promise<void> {
    (await this.#exit).resolve(EXIT_SUCCESS);
  }

  public pipe(terminal: Terminal): AsyncOrSync<void> {
    if (this.exited) {
      throw new Error();
    }
    terminal.loadAddon(
      new DisposerAddon(() => {
        remove(this.terminals, terminal);
      }),
    );
    this.terminals.push(terminal);
  }
}

export class TextPseudoterminal
  extends PseudoPseudoterminal
  implements Pseudoterminal
{
  protected static readonly syncLock = "sync";
  protected readonly lock = new AsyncLock({ maxPending: MAX_LOCK_PENDING });
  #text: string;

  public constructor(text = "") {
    super();
    this.#text = text;
  }

  public get text(): string {
    return this.#text;
  }

  public set text(value: string) {
    this.rewrite(normalizeText((this.#text = value))).catch(
      (error: unknown) => {
        self.console.error(error);
      },
    );
  }

  public override async pipe(terminal: Terminal): Promise<void> {
    await super.pipe(terminal);
    await this.rewrite(normalizeText(this.text), [terminal]);
  }

  protected async rewrite(
    text: string,
    terminals: readonly Terminal[] = this.terminals,
  ): Promise<void> {
    const terminals0 = [...terminals];
    return new Promise((resolve, reject: (reason?: unknown) => void) => {
      this.lock
        .acquire(TextPseudoterminal.syncLock, async () => {
          const writers = terminals0.map(async (terminal) => {
            await clearTerminal(terminal);
            await tWritePromise(terminal, text);
          });
          resolve(Promise.all(writers).then(noop));
          await Promise.allSettled(writers);
        })
        .catch(reject);
    });
  }
}

export class DeveloperConsolePseudoterminal
  extends PseudoPseudoterminal
  implements Pseudoterminal
{
  public static readonly colors = deepFreeze({
    debug: "blue",
    error: "red",
    info: "white",
    warn: "yellow",
  }) satisfies Record<string, ansi.Style>;

  protected static readonly syncLock = "sync";
  protected static readonly contextVar = "$$";
  protected readonly context: DeveloperConsoleContext;

  protected readonly lock = new AsyncLock({ maxPending: MAX_LOCK_PENDING });
  protected readonly buffer = new TerminalTextArea();
  readonly #formatCache = new WeakMap<Log.Event, string>();
  readonly #history = [""];
  #historyIndex = 0;
  readonly #results: unknown[] = [];
  readonly #editors = new Map<
    Terminal,
    DeveloperConsolePseudoterminal.$Editor
  >();

  public constructor(
    protected readonly self0: () => typeof window,
    protected readonly log: Log,
    protected readonly sourceRoot = "",
  ) {
    super();
    const { terminals } = this,
      history = this.#history,
      results = this.#results;
    this.context = Object.seal({
      depth: 0,
      get history() {
        return history.slice(0, -1);
      },
      // Modifiable.
      get results() {
        return results;
      },
      get terminals() {
        return [...terminals];
      },
    });
    this.onExit
      .catch(noop)
      .finally(log.logger.listen(async (event) => this.write([event])))
      .finally(() => {
        new Functions(
          { async: false, settled: true },
          ...[...this.#editors.keys()].map((terminal) => (): void => {
            this.#setEditor(terminal);
          }),
        ).call();
      })
      .finally(() => {
        this.buffer.dispose();
      });
  }

  public override async pipe(terminal: Terminal): Promise<void> {
    await super.pipe(terminal);
    terminal.loadAddon(
      new DisposerAddon(() => {
        this.#setEditor(terminal);
      }),
    );
    const { buffer, lock, terminals } = this;
    let block = false,
      resizing = false;
    const disposer = new Functions(
      { async: false, settled: true },
      ...[
        terminal.onData(async (data) => {
          if (block) {
            block = false;
            return;
          }
          await lock.acquire(
            DeveloperConsolePseudoterminal.syncLock,
            async () => {
              let writing = true;
              const write = buffer
                .write(data)
                .finally(() => {
                  writing = false;
                })
                .then(async () => {
                  this.#history[this.#history.length - 1] = buffer.value.string;
                  await this.syncBuffer(terminals, false);
                });

              // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- The write callbacks clear `writing` while `syncBuffer` is awaited.
              while (writing) {
                await this.syncBuffer(terminals, false);
              }
              await write;
            },
          );
        }),
        terminal.onKey(({ domEvent }) => {
          if (getKeyModifiers(domEvent).length > 0) {
            return;
          }
          function logError(error: unknown): void {
            activeSelf(domEvent).console.error(error);
          }
          const { key } = domEvent;
          switch (key) {
            case "Enter":
              this.eval().catch(logError);
              break;
            case "ArrowUp":
            case "ArrowDown":
              if (
                (this.#history[this.#history.length - 1] ?? "").includes("\n")
              ) {
                return;
              }
              lock
                .acquire(DeveloperConsolePseudoterminal.syncLock, async () => {
                  const { length } = this.#history;
                  if (
                    length <= 0 ||
                    (this.#history[length - 1] ?? "").includes("\n")
                  ) {
                    return;
                  }
                  this.#historyIndex += length + (key === "ArrowDown" ? 1 : -1);
                  this.#historyIndex %= length;
                  const text = this.#history[this.#historyIndex];
                  if (text === void 0) {
                    return;
                  }
                  let writing = true;
                  const write = buffer
                    .setValue(text)
                    .finally(() => {
                      writing = false;
                    })
                    .then(async () => this.syncBuffer(terminals, false));

                  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- The write callbacks clear `writing` while `syncBuffer` is awaited.
                  while (writing) {
                    await this.syncBuffer(terminals, false);
                  }
                  await write;
                })
                .catch(logError);
              break;
            default:
              return;
          }
          block = true;
          consumeEvent(domEvent);
        }),
        terminal.onResize(() => {
          if (resizing) {
            return;
          }
          resizing = true;
          this.syncBuffer([terminal])
            .finally(() => {
              resizing = false;
            })
            .catch((error: unknown) => {
              activeSelf(terminal.element).console.error(error);
            });
        }),
      ].map((disposer0) => (): void => {
        disposer0.dispose();
      }),
    );
    this.onExit.catch(noop).finally(() => {
      disposer.call();
    });
    await this.write(this.log.history, [terminal]);
  }

  protected format(event: Log.Event): string {
    let ret = this.#formatCache.get(event);
    if (ret === void 0) {
      const { colors } = DeveloperConsolePseudoterminal,
        { data, type } = event,
        styles: ansi.Style[] = [];
      switch (type) {
        case "debug":
        case "error":
        case "info":
        case "warn":
          styles.push(colors[type]);
          ret = logFormat(this.options(styles), ...data);
          break;
        case "windowError":
          styles.push(colors.error);
          ret = logFormat(this.options(styles), data.message, data);
          break;
        case "unhandledRejection":
          styles.push(colors.error);
          ret = logFormat(this.options(styles), data.reason, data);
          break;
        // No default
      }
      this.#formatCache.set(
        event,
        (ret = `${ansi.styles(styles)}${ret}${ansi.style.reset}`),
      );
    }
    return ret;
  }

  protected options(styles: readonly ansi.Style[]): Options {
    const {
      context: { depth },
    } = this;
    return deepFreeze({
      customInspect: false,
      depth,
      showHidden: true,
      stylize(str, styleType) {
        const { [styleType]: style } = inspect.styles;
        if (style) {
          const {
            [style]: [apply, undo],
          } = inspect.colors;
          return `${CSI}${String(apply)}m${str}${CSI}${String(undo)}m${ansi.styles(styles)}`;
        }
        return str;
      },
    });
  }

  protected async eval(): Promise<void> {
    const { buffer, context, lock, self0, sourceRoot, terminals } = this,
      results = this.#results,
      self1 = self0(),
      code = await lock.acquire(
        DeveloperConsolePseudoterminal.syncLock,
        async () => {
          const { string: ret } = await buffer.clear(),
            { length } = this.#history;
          this.#history.splice(length - 1, 1, ret, "");
          this.#historyIndex = length;
          await this.syncBuffer(terminals, false);
          return ret;
        },
      );
    self1.console.log(code);
    const ast = ((): Program | null => {
      try {
        return parse(code, {
          allowAwaitOutsideFunction: true,
          allowHashBang: true,
          allowImportExportEverywhere: false,
          allowReserved: true,
          allowReturnOutsideFunction: false,
          allowSuperOutsideMethod: false,
          ecmaVersion: "latest",
          locations: true,
          preserveParens: false,
          ranges: false,
          sourceType: "script",
        });
      } catch (error) {
        self1.console.error(error);
        return null;
      }
    })();
    if (!ast) {
      return;
    }
    const lastStmt = ast.body[ast.body.length - 1],
      codeRet = lastStmt
        ? `${code.slice(0, lastStmt.start)}return [(${code.slice(
            lastStmt.start,
          )})]`
        : "",
      lastStmtLoc = lastStmt?.loc,
      codeRetDeletions: Position[] = [];
    if (lastStmtLoc) {
      const { start, end } = lastStmtLoc;
      let column = 0;
      // eslint-disable-next-line no-empty-pattern -- Iterate once per character; only the count matters.
      for (const {} of "return [(") {
        codeRetDeletions.push({
          column: start.column + column,
          line: start.line,
        });
        ++column;
      }
      if (start.line !== end.line) {
        column = 0;
      }
      // eslint-disable-next-line no-empty-pattern -- Iterate once per character; only the count matters.
      for (const {} of ")]") {
        codeRetDeletions.push({
          column: end.column + column,
          line: end.line,
        });
        ++column;
      }
    }
    async function evaluate(
      script: string,
      deletions: readonly Position[] = [],
    ): Promise<unknown> {
      const ctor = asyncFunction(self1);

      return new ctor(
        DeveloperConsolePseudoterminal.contextVar,
        attachFunctionSourceMap(ctor, script, {
          deletions,
          file: "<stdin>",
          sourceRoot: `${sourceRoot}${sourceRoot && "/"}<stdin>`,
        }),
      )(context);
    }
    const [hasError, ret] = await (async (): Promise<[boolean, unknown]> => {
      if (codeRet) {
        try {
          const ret2: unknown = await evaluate(codeRet, codeRetDeletions);
          if (!Array.isArray(ret2) || ret2.length !== 1) {
            throw new Error(String(ret2));
          }
          return [false, ret2[0]];
        } catch (error) {
          if (!(error instanceof SyntaxError)) {
            self1.console.error(error);
            return [true, error];
          }
          /* @__PURE__ */ self1.console.debug(error);
        }
      }
      try {
        // Cannot grab the result.
        return [false, await evaluate(code)];
      } catch (error) {
        self1.console.error(error);
        return [true, error];
      }
    })();
    results.push(ret);
    if (hasError) {
      return;
    }
    self1.console.log(ret);
  }

  protected async syncBuffer(
    terminals: readonly Terminal[] = this.terminals,
    lock = true,
  ): Promise<void> {
    const terminals0 = [...terminals];
    return new Promise((resolve, reject: (reason?: unknown) => void) => {
      acquireConditionally(
        this.lock,
        DeveloperConsolePseudoterminal.syncLock,
        lock,
        async () => {
          const writers = terminals0.map(async (terminal) => {
            const editor = this.#editors.get(terminal),
              info = await CursoredText.info(
                terminal,
                this.buffer.value,
                editor?.startX,
              ),
              {
                rows,
                buffer: { active },
              } = terminal,
              { baseY } = active,
              startBaseY = editor?.startYMarker?.line ?? baseY,
              lastRenderEndY = editor?.renderEndY ?? 0,
              renderRows = Math.min(info.rows, rows),
              renderStartY = info.rows - renderRows,
              prerenderStartY = startBaseY + lastRenderEndY - baseY,
              skipPreRenderRows = Math.max(-prerenderStartY, 0),
              firstUp = renderRows - 1,
              secondUp = info.rows - 1 - info.cursor[1];
            await tWritePromise(
              terminal,
              `${ansi.cursor.position(
                1 + prerenderStartY + skipPreRenderRows,
                1 + (lastRenderEndY > 0 ? 0 : info.startX),
              )}${ansi.erase.display()}${info.lines
                .slice(lastRenderEndY + skipPreRenderRows, info.rows)
                .join(NORMALIZED_LINE_FEED)}${ansi.cursor.horizontalAbsolute(
                1 + (renderStartY > 0 ? 0 : info.startX),
              )}${
                firstUp > 0 ? ansi.cursor.up(firstUp) : ""
              }${ansi.erase.display()}${info.lines
                .slice(renderStartY, info.rows)
                .join(NORMALIZED_LINE_FEED)}${ansi.cursor.horizontalAbsolute(
                1 + (info.cursor[1] < renderStartY ? 0 : info.cursor[0]),
              )}${secondUp > 0 ? ansi.cursor.up(secondUp) : ""}`,
            );
            if (editor) {
              editor.renderEndY = info.rows - 1;
            }
          });
          resolve(Promise.all(writers).then(noop));
          await Promise.allSettled(writers);
        },
      ).catch(reject);
    });
  }

  protected async write(
    events: readonly Log.Event[],
    terminals: readonly Terminal[] = this.terminals,
    lock = true,
  ): Promise<void> {
    const terminals0 = [...terminals],
      text = `${
        ansi.erase.inLine() +
        normalizeText(
          events.map((event) => this.format(event)).join("\n"),
        ).replace(
          replaceAllRegex(NORMALIZED_LINE_FEED),
          `${NORMALIZED_LINE_FEED}${ansi.erase.inLine()}`,
        )
      }${NORMALIZED_LINE_FEED}`;
    await acquireConditionally(
      this.lock,
      DeveloperConsolePseudoterminal.syncLock,
      lock,
      async () => {
        await Promise.allSettled(
          terminals0.map(async (terminal) => {
            const {
                buffer: { active },
              } = terminal,
              editor = this.#editors.get(terminal),
              { baseY } = active,
              startBaseY = editor?.startYMarker?.line ?? baseY + active.cursorY;
            await tWritePromise(
              terminal,
              `${ansi.cursor.position(
                1 + (startBaseY - baseY),
                1,
              )}${ansi.erase.display()}${text}`,
            );
            this.#setEditor(terminal, {
              close() {
                this.startYMarker?.dispose();
              },
              renderEndY: 0,
              startX: active.cursorX,
              startYMarker: terminal.registerMarker(),
            });
          }),
        );
        await this.syncBuffer(terminals0, false);
      },
    );
  }

  #setEditor(
    terminal: Terminal,
    editor?: DeveloperConsolePseudoterminal.$Editor,
  ): void {
    this.#editors.get(terminal)?.close();
    if (editor) {
      this.#editors.set(terminal, editor);
    } else {
      this.#editors.delete(terminal);
    }
  }
}
export namespace DeveloperConsolePseudoterminal {
  export interface $Editor {
    readonly startX: number;
    readonly startYMarker: IMarker | undefined;
    renderEndY: number;
    readonly close: () => void;
  }
  export class Manager extends ResourceComponent<Manager.Type> {
    public constructor(protected readonly context: TerminalPlugin) {
      super();
    }

    protected override async load0(): Promise<Manager.Type> {
      const {
          context: {
            earlyPatch: { onLoaded },
            manifest: { id },
          },
        } = this,
        { log } = await onLoaded,
        ret = lazyInit(
          () =>
            new RefPsuedoterminal(
              new DeveloperConsolePseudoterminal(
                activeSelf,
                log,
                `plugin:${id}`,
              ),
            ),
        );
      this.register(async () => ret().kill());
      // Cannot use `lazyProxy`, the below `return` accesses `ret.then`
      return ret;
    }
  }
  export namespace Manager {
    export type Type = () => RefPsuedoterminal<DeveloperConsolePseudoterminal>;
  }
}

export interface ShellPseudoterminalArguments {
  readonly executable: string;
  readonly cwd?: URL | string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly environment?: readonly (readonly [string, string])[] | undefined;
  readonly pythonExecutable?: string | undefined;
  /** Pool generation when the opener reads its Python configuration. */
  readonly conPtyPoolGeneration?: number | undefined;
  readonly conPtyRuntimeUnavailable?: (() => boolean) | undefined;
  readonly win32Backend?: Settings.Profile.Win32Backend | undefined;
  readonly columns?: number | undefined;
  readonly rows?: number | undefined;
  /** Unix only: ask the host to report the foreground program. Default: not asked. */
  readonly reportForegroundProgram?: boolean | undefined;
}

/**
 * Quotes one argument so that the C runtime splits it back into the same
 * `argv` entry: unchanged unless it is empty or holds a space, tab, line
 * feed, vertical tab or quote; otherwise in quotes, with every run of
 * backslashes before a quote doubled and the quote escaped, and a trailing
 * run doubled. A port of `quote_argument` in `win32_conpty.py`, so that both
 * Windows backends give a program the same command line.
 */
export function quoteWindowsArgument(argument: string): string {
  if (argument !== "" && !/[ \t\n\v"]/u.test(argument)) return argument;
  let backslashes = 0,
    ret = '"';
  for (const character of argument) {
    if (character === "\\") {
      ++backslashes;
      continue;
    }
    ret +=
      character === '"'
        ? `${"\\".repeat(backslashes * 2 + 1)}"`
        : `${"\\".repeat(backslashes)}${character}`;
    backslashes = 0;
  }
  // Trailing backslashes would otherwise escape the closing quote.
  return `${ret}${"\\".repeat(backslashes * 2)}"`;
}

/** Names of the variables that carry a ConHost launch to its batch file. */
export interface ConHostLaunchVariables {
  readonly arguments: string;
  readonly exitCodeFile: string;
  readonly program: string;
}

export const CONHOST_LAUNCH_VARIABLES: ConHostLaunchVariables = {
    arguments: "OBSIDIAN_TERMINAL_CONHOST_ARGUMENTS",
    exitCodeFile: "OBSIDIAN_TERMINAL_CONHOST_EXIT_CODE_FILE",
    program: "OBSIDIAN_TERMINAL_CONHOST_PROGRAM",
  },
  /**
   * The longest line cmd runs, in UTF-16 code units after percent expansion.
   * cmd has two limits here. A line longer than this fails with "The input
   * line is too long." A variable whose value alone is longer expands to
   * nothing, so the program would start without its arguments. Every value
   * appears whole in the expanded line, so checking the line catches both.
   * Both effects were measured on Windows Server 2025; the boundary itself is
   * the documented limit of cmd.
   */
  CONHOST_LINE_LIMIT = 8191;

export type ConHostRefusal =
  "line-break" | "nul" | "program-quote" | "too-long";

export type ConHostLaunch =
  | {
      readonly type: "launch";
      /** The batch file text: ASCII, and the same for every program. */
      readonly batch: string;
      /** Variables to add to conhost's environment after the profile's. */
      readonly environment: Readonly<Record<string, string>>;
    }
  | { readonly type: "refusal"; readonly reason: ConHostRefusal };

/**
 * The batch file and environment that let conhost start `program` with
 * `args` and write its exit code to `exitCodeFile`, or why it cannot.
 *
 * cmd reads a batch file in the console code page, so the file holds no
 * profile text. The program, the arguments and the exit-code file reach it
 * through the environment and are inserted by percent expansion, which runs
 * once over the whole line before any command on it: the values are never
 * expanded again, and the `set` commands at the start of the line clear the
 * variables before the program starts, so the program does not inherit them.
 * Delayed expansion is off, so `!` is plain text. Node hands the environment
 * to Windows as UTF-8, so a lone surrogate, which only a hand-edited profile
 * can hold, arrives as U+FFFD; ConPTY keeps it.
 *
 * The arguments are quoted as the ConPTY host quotes them. The one parse that
 * still sees them is cmd's split at `&`, `|`, `<`, `>` and parentheses, so a
 * caret escapes each of those and each `^` and `"`; with every quote escaped,
 * cmd never enters its quoted state. Nothing stands between the arguments and
 * the `&` after them: a space there would reach the program. The program
 * path stays in quotes, so cmd never takes it for a built-in command.
 *
 * The exit code is written by a second cmd that `call` starts by its full
 * path. `call` expands `%%ERRORLEVEL%%` once more, after the program has
 * ended, and with it cmd records the code of a `.cmd` program and, after
 * Ctrl+C in the console, exits without asking "Terminate batch job (Y/N)?".
 * A line of its own, or `exit /b`, would ask. `call echo` would first look for
 * an `echo.cmd` or `echo.bat` in the working folder and on `PATH`, and run it.
 * A variable named `ERRORLEVEL` would hide the exit code, so the line clears
 * it too.
 *
 * A `.cmd` or `.bat` program is the exception to ConPTY parity: it parses its
 * own arguments again, which ConPTY's `cmd /c` start does differently.
 *
 * Refused: NUL and line breaks, which a batch line cannot carry; a quote in
 * the program path, which would end its quotes; and a line past
 * {@link CONHOST_LINE_LIMIT}. Windows paths, such as `exitCodeFile`, cannot
 * contain any of these characters.
 */
export function conhostLaunch(
  program: string,
  args: readonly string[],
  exitCodeFile: string,
): ConHostLaunch {
  const texts = [program, ...args];
  if (texts.some((text) => text.includes("\0"))) {
    return { reason: "nul", type: "refusal" };
  }
  if (texts.some((text) => /[\r\n]/u.test(text))) {
    return { reason: "line-break", type: "refusal" };
  }
  if (program.includes('"')) {
    return { reason: "program-quote", type: "refusal" };
  }
  const {
      arguments: argumentsName,
      exitCodeFile: exitCodeFileName,
      program: programName,
    } = CONHOST_LAUNCH_VARIABLES,
    environment: Readonly<Record<string, string>> = {
      [argumentsName]: args
        .map(quoteWindowsArgument)
        .join(" ")
        .replace(/[\^&|<>()"]/gu, "^$&"),
      [exitCodeFileName]: exitCodeFile,
      [programName]: program,
    },
    line = [
      `set "ERRORLEVEL=" & set "${argumentsName}=" & `,
      `set "${exitCodeFileName}=" & set "${programName}=" & `,
      `"%${programName}%"`,
      args.length > 0 ? ` %${argumentsName}%` : "",
      `& >"%${exitCodeFileName}%" call "${WINDOWS_CMD_PATH}" /d /c echo %%ERRORLEVEL%%`,
    ].join(""),
    expanded = line.replace(
      /%%|%([^%]+)%/gu,
      (_match, name: string | undefined) =>
        name === undefined ? "%" : (environment[name] ?? ""),
    );
  if (expanded.length > CONHOST_LINE_LIMIT) {
    return { reason: "too-long", type: "refusal" };
  }
  return {
    batch: `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${line}`,
    environment,
    type: "launch",
  };
}

export class WindowsPseudoterminal implements Pseudoterminal {
  public readonly shell;
  public readonly onExit;
  protected readonly resizer;

  async #closeResizer(): Promise<void> {
    const resizer = await this.resizer.catch(() => null);
    if (!resizer || !isRunning(resizer)) {
      return;
    }
    const exited = new Promise<void>((resolve) => {
      resizer.once("exit", () => {
        resolve();
      });
    });
    resizer.stdin.end();
    const closedGracefully = await Promise.race([
      exited.then(() => true),
      sleep2(self, TERMINAL_RESIZER_WATCHDOG_WAIT).then(() => false),
    ]);
    if (closedGracefully) return;
    resizer.kill();
    const killed = await Promise.race([
      exited.then(() => true),
      sleep2(self, TERMINAL_EXIT_CLEANUP_WAIT).then(() => false),
    ]);
    if (!killed) {
      throw new Error(
        this.context.language.value.t("errors.error-killing-pseudoterminal"),
      );
    }
  }

  public constructor(
    protected readonly context: TerminalPlugin,
    {
      args,
      cwd,
      environment,
      executable,
      pythonExecutable,
    }: ShellPseudoterminalArguments,
  ) {
    const {
        language: { value: i18n },
        settings,
      } = context,
      resizerInitial = (async (): Promise<PipedChildProcess | null> => {
        if (isNil(pythonExecutable)) {
          return null;
        }
        try {
          const [childProcess2, win32ResizerPy2] = await Promise.all([
              childProcess,
              win32ResizerPy,
            ]),
            ret = await spawnPromise(async () =>
              childProcess2.spawn(pythonExecutable, ["-c", win32ResizerPy2], {
                env: await applyEnv(),
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
              }),
            );
          ret.once("exit", (code, signal) => {
            // An ended stdin means the console exited and the resizer was
            // asked to stop: its exit is not a failure.
            if (code !== 0 && !ret.stdin.writableEnded) {
              notice2(
                () =>
                  i18n.t("errors.resizer-exited-unexpectedly", {
                    code: code ?? signal,
                    interpolation: { escapeValue: false },
                  }),
                settings.value.errorNoticeTimeout,
                context,
              );
            }
          });
          logChildStderr(ret);
          // Drain the resizer's prompts so a full stdout pipe cannot block it.
          ret.stdout.resume();
          ret.stdin.on("error", (error: Error) => {
            /* @__PURE__ */ self.console.debug(error);
          });
          return ret;
        } catch (error) {
          self.console.warn(error);
          throw error;
        }
      })(),
      shell = (async (): Promise<
        readonly [PipedChildProcess, FileResult, typeof resizerInitial]
      > => {
        const resizer = await resizerInitial.catch(() => null);
        try {
          const [childProcess2, fsPromises2, tmpPromise2] = await Promise.all([
              childProcess,
              fsPromises,
              tmpPromise,
            ]),
            /*
             * Windows starts the batch file through cmd, which takes `^`, `&`
             * and parentheses in an unquoted path as syntax, and the
             * temporary folder holds the user name. conhost quotes a path
             * only when it holds a space, so the name has one.
             */
            inOutTmp = await tmpPromise2.file({
              discardDescriptor: true,
              postfix: ".bat",
              prefix: "obsidian-terminal conhost",
            });
          try {
            /*
             * conhost starts a batch file, not the program, because
             * `conhost.exe` "helpfully" escapes its arguments.
             *
             * <https://github.com/microsoft/terminal/blob/cb48babe9dfee5c3e830644eb7ee48f4116d3c47/src/host/ConsoleArguments.cpp#L34>
             *
             * The batch file also records the exit code. The command line
             * reaches it through conhost's environment: see `conhostLaunch`.
             */
            const launch = conhostLaunch(executable, args ?? [], inOutTmp.path);
            if (launch.type === "refusal") {
              throw new Error(
                launch.reason === "nul"
                  ? i18n.t("errors.profile-launch-nul")
                  : i18n.t("errors.conhost-cannot-pass", {
                      interpolation: { escapeValue: false },
                      limit: CONHOST_LINE_LIMIT,
                    }),
              );
            }
            await fsPromises2.writeFile(inOutTmp.path, launch.batch, {
              encoding: DEFAULT_ENCODING,
              flag: "w",
            });
            const ret = await spawnPromise(async () =>
              childProcess2.spawn(WINDOWS_CONHOST_PATH, [inOutTmp.path], {
                cwd,
                // Last, so that the profile cannot replace them.
                env: await applyEnv({
                  profile: [
                    ...(environment ?? []),
                    ...Object.entries(launch.environment),
                  ],
                }),
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: !resizer,
              }),
            );
            return [
              ret,
              inOutTmp,
              resizerInitial
                .then(async (resizer0) => {
                  if (resizer0) {
                    try {
                      await writePromise(
                        resizer0.stdin,
                        `${String(ret.pid ?? -1)}\n`,
                      );
                      let watchdog: number | undefined = self.setInterval(
                        () => {
                          if (resizer0.stdin.writableEnded) {
                            stopWatchdog();
                            return;
                          }
                          writePromise(resizer0.stdin, "\n").catch(
                            (error: unknown) => {
                              /* @__PURE__ */ self.console.debug(error);
                              stopWatchdog();
                            },
                          );
                        },
                        TERMINAL_RESIZER_WATCHDOG_WAIT * SI_PREFIX_SCALE,
                      );
                      const stopWatchdog = (): void => {
                        if (watchdog === void 0) return;
                        self.clearInterval(watchdog);
                        watchdog = void 0;
                      };
                      resizer0.once("exit", stopWatchdog);
                      resizer0.once("error", stopWatchdog);
                      resizer0.once("close", stopWatchdog);
                      if (!isRunning(resizer0) || resizer0.stdin.writableEnded)
                        stopWatchdog();
                    } catch (error) {
                      resizer0.kill();
                      throw error;
                    }
                  }
                  return resizer0;
                })
                .catch((error: unknown) => {
                  const error0 = anyToError(error);
                  printError(
                    error0,
                    () => i18n.t("errors.error-spawning-resizer"),
                    context,
                  );
                  throw error0;
                }),
            ];
          } catch (error) {
            await inOutTmp.cleanup();
            throw error;
          }
        } catch (error) {
          // An ended stdin tells the exit handler that the stop was asked for.
          resizer?.stdin.end();
          resizer?.kill();
          throw error;
        }
      })();
    this.resizer = shell.then(async ([, , resizer]) => resizer);
    // Only `resize` and the exit path read it; a failed spawn is reported
    // through `shell` and `onExit`.
    this.resizer.catch(noop);
    this.shell = shell.then(([shell0]) => shell0);
    this.onExit = shell.then(
      async ([shell0, inOutTmp]) =>
        new Promise<NodeJS.Signals | number>((resolve) => {
          shell0.once("exit", (conCode, signal) => {
            resolve(
              (async (): Promise<NodeJS.Signals | number> => {
                let exitCode: NodeJS.Signals | number;
                try {
                  const fsPromises2 = await fsPromises,
                    termCode = parseInt(
                      (
                        await fsPromises2.readFile(inOutTmp.path, {
                          encoding: DEFAULT_ENCODING,
                          flag: "r",
                        })
                      ).trim(),
                      10,
                    );
                  exitCode = isNaN(termCode)
                    ? (conCode ?? signal ?? NaN)
                    : termCode;
                } catch (error) {
                  /* @__PURE__ */ self.console.debug(error);
                  exitCode = conCode ?? signal ?? NaN;
                } finally {
                  (async (): Promise<void> => {
                    await sleep2(self, TERMINAL_EXIT_CLEANUP_WAIT);
                    await inOutTmp.cleanup();
                  })().catch((error: unknown) => {
                    self.console.warn(error);
                  });
                }
                try {
                  await this.#closeResizer();
                } catch (error) {
                  // The exit code is already known; a resizer that ignores
                  // its kill must not turn a clean exit into an error.
                  self.console.warn(error);
                }
                return exitCode;
              })(),
            );
          });
        }),
    );
  }

  public async kill(): Promise<void> {
    if (!(await this.shell).kill()) {
      throw new Error(
        this.context.language.value.t("errors.error-killing-pseudoterminal"),
      );
    }
  }

  public async resize(columns: number, rows: number): Promise<void> {
    const { resizer } = this,
      resizer0 = await resizer;
    if (!resizer0) {
      // Resizer-less ConHost: the console keeps its size.
      return;
    }
    await writePromise(resizer0.stdin, `${String(columns)}x${String(rows)}\n`);
  }

  public async pipe(terminal: Terminal): Promise<void> {
    const shell = await this.shell;
    await pipeShellToTerminal(
      terminal,
      shell,
      [shell.stdout, shell.stderr],
      this.onExit,
      // conhost emits one junk frame while attaching its console.
      { skipFirstChunk: true },
    );
  }
}

class UnixPseudoterminal implements Pseudoterminal {
  static readonly #cmdio = 3;
  public readonly shell;
  public readonly onExit;
  public readonly resizeSignalsChange = true;
  readonly #foregroundListeners = new Set<ForegroundProgramListener>();
  #foregroundProgram: ForegroundProgram | null = null;
  /** Set while no report can come: not asked for at spawn, or the process
   * has exited. */
  #foregroundEnded: boolean;
  #stopForegroundProgram: () => void = noop;

  public constructor(
    protected readonly context: TerminalPlugin,
    {
      args,
      cwd,
      environment,
      executable,
      pythonExecutable,
      reportForegroundProgram,
    }: ShellPseudoterminalArguments,
  ) {
    const { language } = context,
      reportForeground = reportForegroundProgram === true;
    this.#foregroundEnded = !reportForeground;
    this.shell = spawnPromise(async () => {
      if (isNil(pythonExecutable)) {
        throw new Error(
          language.value.t("errors.no-Python-to-spawn-Unix-pseudoterminal"),
        );
      }
      const [childProcess2, unixPseudoterminalPy2] = await Promise.all([
          childProcess,
          unixPseudoterminalPy,
        ]),
        stream2 = reportForeground ? await stream : null,
        child = childProcess2.spawn(
          pythonExecutable,
          ["-c", unixPseudoterminalPy2, executable].concat(args ?? []),
          {
            cwd,
            env: await applyEnv({
              profile: reportForeground
                ? [
                    ...(environment ?? []),
                    [FOREGROUND_FD_ENVIRONMENT_VARIABLE, String(FOREGROUND_FD)],
                  ]
                : environment,
            }),
            stdio: reportForeground
              ? ["pipe", "pipe", "pipe", "pipe", "pipe"]
              : ["pipe", "pipe", "pipe", "pipe"],
            windowsHide: true,
          },
        );
      if (stream2 !== null) {
        this.#watchForegroundProgram(child.stdio[FOREGROUND_FD], stream2);
      }
      return child;
    }).then((ret) => {
      logChildStderr(ret);
      // Input still queued for a proxy that has exited fails with an error
      // event; without a listener that is an uncaught exception.
      ret.stdin.on("error", (error: Error) => {
        /* @__PURE__ */ self.console.debug(error);
      });
      return ret;
    });
    this.onExit = this.shell.then(
      async (shell) =>
        new Promise<NodeJS.Signals | number>((resolve) => {
          shell.once("exit", (code, signal) => {
            resolve(code ?? signal ?? NaN);
          });
        }),
    );
    if (reportForeground) {
      const endForegroundProgram = (): void => {
        this.#endForegroundProgram();
      };
      this.onExit.then(endForegroundProgram, endForegroundProgram);
    }
  }

  public async kill(): Promise<void> {
    if (!(await this.shell).kill()) {
      throw new Error(
        this.context.language.value.t("errors.error-killing-pseudoterminal"),
      );
    }
  }

  public onForegroundProgram(listener: ForegroundProgramListener): () => void {
    if (this.#foregroundEnded) return noop;
    const listeners = this.#foregroundListeners,
      program = this.#foregroundProgram;
    listeners.add(listener);
    if (program !== null) UnixPseudoterminal.#tell(listener, program);
    return () => {
      listeners.delete(listener);
    };
  }

  public async pipe(terminal: Terminal): Promise<void> {
    const shell = await this.shell;
    await pipeShellToTerminal(
      terminal,
      shell,
      [shell.stdout, shell.stderr],
      this.onExit,
    );
  }

  public async resize(columns: number, rows: number): Promise<void> {
    const [shell, stream2] = await Promise.all([this.shell, stream]),
      cmdio = shell.stdio[UnixPseudoterminal.#cmdio];
    if (!(cmdio instanceof stream2.Writable)) {
      throw new TypeError(toJSONOrString(cmdio));
    }
    await writePromise(cmdio, `${String(columns)}x${String(rows)}\n`);
  }

  /** Calls `listener` and keeps what it throws from the other listeners. */
  static #tell(
    listener: ForegroundProgramListener,
    program: ForegroundProgram,
  ): void {
    try {
      listener(program);
    } catch (error) {
      self.console.error(error);
    }
  }

  /**
   * Reads the host's reports from `channel`. The argv can hold secrets, so
   * neither a chunk nor a report is ever logged.
   */
  #watchForegroundProgram(
    channel: unknown,
    stream2: typeof import("node:stream"),
  ): void {
    if (!(channel instanceof stream2.Readable)) return;
    const decoder = new ForegroundProgramDecoder(),
      onData = (chunk: unknown): void => {
        if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) return;
        for (const program of decoder.push(chunk)) {
          this.#reportForegroundProgram(program);
        }
      };
    channel.on("data", onData);
    // Stays until the stream closes, which can be after the exit: an error
    // without a listener is an uncaught exception.
    channel.on("error", (error: Error) => {
      /* @__PURE__ */ self.console.debug(error);
    });
    this.#stopForegroundProgram = (): void => {
      channel.off("data", onData);
    };
  }

  #reportForegroundProgram(program: ForegroundProgram): void {
    if (this.#foregroundEnded) return;
    this.#foregroundProgram = program;
    for (const listener of [...this.#foregroundListeners]) {
      UnixPseudoterminal.#tell(listener, program);
    }
  }

  /** The process is gone, and so is its program: no listener stays. */
  #endForegroundProgram(): void {
    this.#foregroundEnded = true;
    this.#foregroundProgram = null;
    this.#foregroundListeners.clear();
    this.#stopForegroundProgram();
    this.#stopForegroundProgram = noop;
  }
}

/**
 * Environment variable carrying the control-channel authentication token.
 * The token never appears on the command line.
 */
const CONPTY_TOKEN_ENVIRONMENT_VARIABLE = "OBSIDIAN_TERMINAL_CONPTY_TOKEN";

const CONPTY_DEFAULT_COLUMNS = 120,
  CONPTY_DEFAULT_ROWS = 30,
  CONPTY_MAX_DIMENSION = 32_767,
  CONPTY_MAX_CONTROL_LINE = 4096,
  CONPTY_NEWLINE_BYTE = 0x0a,
  CONPTY_PIPE_PREFIX = "\\\\.\\pipe\\obsidian-terminal-conpty-",
  CONPTY_READY_ATTESTATION =
    "create-pseudoconsole+authenticated-control-channel+job-object-assigned";

/** Bounds spawn-to-ready. That span contains a cold interpreter boot, which
 * an antivirus scan of a first-seen source file can stretch far past five
 * seconds on slower machines. */
export const CONPTY_READY_TIMEOUT_MS = 10_000;

/** Ready-timeout multiple that only bounds a channel nobody armed. */
export const CONPTY_UNARMED_READY_TIMEOUT_FACTOR = 3;

/** Seconds an Obsidian quit task waits for `kill()`: the host's exit wait plus
 * a margin for a session still booting. Then Obsidian goes on quitting. */
export const CONPTY_QUIT_TASK_WAIT = TERMINAL_EXIT_CLEANUP_WAIT + 1;

/*
 * Types only. A static `import ... from "node:net"` is rejected on mobile
 * builds; the runtime access goes through `dynamicRequire` above.
 */
type Net = typeof import("node:net");
type Server = ReturnType<Net["createServer"]>;
type Socket = InstanceType<Net["Socket"]>;

export interface ConPtyResizeOp {
  readonly op: "resize";
  readonly columns: number;
  readonly rows: number;
  /** Ack correlation sequence. The host echoes it in a `resized` event. */
  readonly seq?: number | undefined;
}
export interface ConPtyKillOp {
  readonly op: "kill";
}
export interface ConPtyAuthenticateOp {
  readonly op: "authenticate";
  readonly token: string;
}
/** Starts one session on a deferred (pre-booted, authenticated) host. */
export interface ConPtyStartOp {
  readonly op: "start";
  readonly columns: number;
  readonly rows: number;
  readonly cwd: string | null;
  /** Console host spec from {@link conPtyConsoleHostSpec}: `"auto"` finds
   * Windows Terminal's `OpenConsole.exe`. Absent, as before the setting
   * existed, the session runs on the console host built into Windows. */
  readonly consoleHost?: typeof CONPTY_CONSOLE_HOST_AUTO;
  readonly env: Readonly<Record<string, string>>;
  readonly command: readonly string[];
}
export type ConPtyOp =
  ConPtyAuthenticateOp | ConPtyKillOp | ConPtyResizeOp | ConPtyStartOp;

export interface ConPtyHelloEvent {
  readonly childPid: number;
  readonly event: "hello";
  readonly hostPid: number;
  readonly token: string;
}
/** Console host spec that asks the host to find Windows Terminal's
 * `OpenConsole.exe`. */
export const CONPTY_CONSOLE_HOST_AUTO = "auto";
export const CONPTY_CONSOLE_HOST_ENGINES = deepFreeze([
  "conhost",
  "openconsole",
]);
/** Why the host fell back to the console host built into Windows.
 * `exited`: Windows Terminal's console host started but exited before the
 * shell ran. */
export const CONPTY_CONSOLE_HOST_FALLBACKS: readonly [
  "exited",
  "not-found",
  "start-failed",
  "unsupported-os",
] = deepFreeze(["exited", "not-found", "start-failed", "unsupported-os"]);
export type ConPtyConsoleHostFallback =
  (typeof CONPTY_CONSOLE_HOST_FALLBACKS)[number];
/** The console host a session runs on, as its ready event reports it. */
export interface ConPtyConsoleHost {
  /** `openconsole`: an `OpenConsole.exe` at `path`; `conhost`: the console
   * host built into Windows. */
  readonly engine: (typeof CONPTY_CONSOLE_HOST_ENGINES)[number];
  readonly path: string | null;
  /** `null` when no console host was requested or the requested one runs. */
  readonly fallback: ConPtyConsoleHostFallback | null;
  /** Short text for logs. */
  readonly detail: string | null;
}
export interface ConPtyReadyEvent {
  readonly attestation: typeof CONPTY_READY_ATTESTATION;
  readonly childPid: number;
  readonly consoleHost: ConPtyConsoleHost;
  readonly controlChannelAuthenticated: true;
  readonly createPseudoConsole: true;
  readonly event: "ready";
  readonly hostPid: number;
  /** The shell is in the kill-on-close job; its descendants leave it at once
   * and are tracked, not contained, for the end-of-session sweep. */
  readonly jobObjectAssigned: true;
}
export interface ConPtyExitEvent {
  readonly event: "exit";
  readonly code: number;
}
/** Host acknowledgment that `ResizePseudoConsole` completed for `seq`. */
export interface ConPtyResizedEvent {
  readonly event: "resized";
  readonly columns: number;
  readonly rows: number;
  readonly seq: number;
}
/** A deferred host announcing itself before any session exists. */
export interface ConPtyIdleEvent {
  readonly event: "idle";
  readonly hostPid: number;
  readonly token: string;
}
export type ConPtyHostEvent =
  | ConPtyExitEvent
  | ConPtyHelloEvent
  | ConPtyIdleEvent
  | ConPtyReadyEvent
  | ConPtyResizedEvent;

/** Encodes one control operation as an NDJSON line. */
export function encodeConPtyOp(op: ConPtyOp): string {
  return `${JSON.stringify(op)}\n`;
}

interface ConPtyHostEventFields {
  readonly attestation: unknown;
  readonly childPid: unknown;
  readonly consoleHost: unknown;
  readonly event: unknown;
  readonly hostPid: unknown;
  readonly controlChannelAuthenticated: unknown;
  readonly createPseudoConsole: unknown;
  readonly jobObjectAssigned: unknown;
  readonly token: unknown;
  readonly code: unknown;
  readonly columns: unknown;
  readonly rows: unknown;
  readonly seq: unknown;
}

function isConPtyDimension(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= CONPTY_MAX_DIMENSION
  );
}

function isConPtyAckSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isProcessId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 0xffff_ffff
  );
}

interface ConPtyConsoleHostFields {
  readonly detail: unknown;
  readonly engine: unknown;
  readonly fallback: unknown;
  readonly path: unknown;
}

/** Validates the `consoleHost` report of a ready event. */
function parseConPtyConsoleHost(value: unknown): ConPtyConsoleHost | null {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 4
  ) {
    return null;
  }
  const { detail, engine, fallback, path } =
    launderUnchecked<ConPtyConsoleHostFields>(value);
  if (
    !inSet(CONPTY_CONSOLE_HOST_ENGINES, engine) ||
    (fallback !== null && !inSet(CONPTY_CONSOLE_HOST_FALLBACKS, fallback)) ||
    (detail !== null && typeof detail !== "string")
  ) {
    return null;
  }
  if (engine === "openconsole") {
    // The requested console host runs: nothing fell back.
    if (
      typeof path !== "string" ||
      !path ||
      fallback !== null ||
      detail !== null
    ) {
      return null;
    }
    return Object.freeze({ detail, engine, fallback, path });
  }
  if (path !== null) {
    return null;
  }
  return Object.freeze({ detail, engine, fallback, path });
}

/** Parses one NDJSON line sent by the host. Returns `null` when the line is
 * not a known, well-formed event. */
export function parseConPtyHostEvent(line: string): ConPtyHostEvent | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = ((): unknown => {
    try {
      return JSON.parse(trimmed);
    } catch (error) {
      /* @__PURE__ */ self.console.debug(error);
      return null;
    }
  })();
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const {
    attestation,
    childPid,
    code,
    columns,
    consoleHost: consoleHost0,
    controlChannelAuthenticated,
    createPseudoConsole,
    event,
    hostPid,
    jobObjectAssigned,
    rows,
    seq,
    token,
  } = launderUnchecked<ConPtyHostEventFields>(parsed);
  if (event === "hello") {
    if (
      Object.keys(parsed).length !== 4 ||
      typeof token !== "string" ||
      token.length === 0 ||
      !isProcessId(hostPid) ||
      !isProcessId(childPid) ||
      hostPid === childPid
    ) {
      return null;
    }
    return Object.freeze({
      childPid,
      event,
      hostPid,
      token,
    });
  }
  if (event === "ready") {
    const consoleHost = parseConPtyConsoleHost(consoleHost0);
    if (
      Object.keys(parsed).length !== 8 ||
      consoleHost === null ||
      attestation !== CONPTY_READY_ATTESTATION ||
      controlChannelAuthenticated !== true ||
      createPseudoConsole !== true ||
      jobObjectAssigned !== true ||
      !isProcessId(hostPid) ||
      !isProcessId(childPid) ||
      hostPid === childPid
    ) {
      return null;
    }
    return Object.freeze({
      attestation,
      childPid,
      consoleHost,
      controlChannelAuthenticated,
      createPseudoConsole,
      event,
      hostPid,
      jobObjectAssigned,
    });
  }
  if (event === "exit") {
    if (
      Object.keys(parsed).length !== 2 ||
      typeof code !== "number" ||
      !Number.isSafeInteger(code) ||
      code < 0 ||
      code > 0xffff_ffff
    ) {
      return null;
    }
    return Object.freeze({ code, event });
  }
  if (event === "resized") {
    if (
      Object.keys(parsed).length !== 4 ||
      !isConPtyDimension(columns) ||
      !isConPtyDimension(rows) ||
      !isConPtyAckSequence(seq)
    ) {
      return null;
    }
    return Object.freeze({ columns, event, rows, seq });
  }
  if (event === "idle") {
    if (
      Object.keys(parsed).length !== 3 ||
      typeof token !== "string" ||
      token.length === 0 ||
      !isProcessId(hostPid)
    ) {
      return null;
    }
    return Object.freeze({ event, hostPid, token });
  }
  return null;
}

export interface ConPtyLines {
  readonly lines: readonly string[];
  readonly rest: Buffer;
  /** `true` when an unterminated line exceeded `maxLineLength` and was
   * dropped. The caller must treat the peer as broken. */
  readonly overflow: boolean;
}

/** Splits `previous + chunk` into complete NDJSON lines plus the remainder. */
export function splitConPtyLines(
  previous: Buffer,
  chunk: Buffer,
  maxLineLength = CONPTY_MAX_CONTROL_LINE,
): ConPtyLines {
  const lines: string[] = [];
  let rest: Buffer = Buffer.concat([previous, chunk]),
    newline = rest.indexOf(CONPTY_NEWLINE_BYTE);
  while (newline >= 0) {
    if (newline > maxLineLength) {
      return { lines, overflow: true, rest: Buffer.alloc(0) };
    }
    lines.push(
      rest.subarray(0, newline).toString(DEFAULT_ENCODING).replace(/\r$/u, ""),
    );
    rest = rest.subarray(newline + 1);
    newline = rest.indexOf(CONPTY_NEWLINE_BYTE);
  }
  if (rest.length > maxLineLength) {
    return { lines, overflow: true, rest: Buffer.alloc(0) };
  }
  return { lines, overflow: false, rest };
}

/** Clamps a terminal dimension to what ConPTY accepts. */
export function normalizeConPtyDimension(
  value: number | undefined,
  fallback: number,
): number {
  return Math.max(
    1,
    Math.min(
      CONPTY_MAX_DIMENSION,
      Math.trunc(value !== void 0 && isFinite(value) ? value : fallback),
    ),
  );
}

/** A local preparation failure before the ConPTY interpreter was invoked. */
export class ConPtySetupError extends Error {
  public constructor(cause: unknown) {
    super(anyToError(cause).message, { cause });
  }
}

export class ConPtyControlError extends Error {
  /** Set after the startup failure notice is shown, before rejecting shell. */
  public noticeShown = false;

  public constructor(
    public readonly reason:
      "aborted" | "disconnected" | "protocol" | "timeout" | "unauthenticated",
    message?: string,
  ) {
    super(message ?? reason);
  }
}

export interface ConPtyControlChannel {
  /** Named pipe path. The server listens on it before the host spawns. */
  readonly path: string;
  readonly token: string;
  /** Resolves with the validated hello, rejects with a
   * {@link ConPtyControlError}. */
  readonly hello: Promise<ConPtyHelloEvent>;
  /** Resolves only after the authenticated ready event. */
  readonly ready: Promise<ConPtyReadyEvent>;
  /** Exit code reported by the host, or `null` when it never reported one. */
  readonly reportedExitCode: () => number | null;
  /** Tightens the ready deadline to the ready timeout. Called once the host
   * process has spawned, so the work before the spawn is not counted against
   * the host. */
  readonly armReadyDeadline: () => void;
  readonly kill: () => Promise<void>;
  readonly resize: (
    columns: number,
    rows: number,
    seq?: number,
  ) => Promise<void>;
  readonly dispose: () => Promise<void>;
  /** Called for each host `resized` acknowledgment. The acknowledgment marks
   * the host apply, so consumers time repaint handling from it. */
  onResized?: ((event: ConPtyResizedEvent) => void) | undefined;
}

export interface ConPtyControlDependencies {
  readonly createServer: () => Server;
  readonly randomUUID: () => string;
  readonly readyTimeoutMs?: number | undefined;
  /**
   * Builds the listening path from a random identifier. Defaults to a Windows
   * named pipe; tests substitute a Unix socket path.
   */
  readonly pipePath?: ((id: string) => string) | undefined;
  /**
   * Accepts a deferred host: `idle` announcement and authentication first,
   * `hello` and `ready` only after a later {@link ConPtyStartOp}.
   */
  readonly deferred?: boolean | undefined;
}

function defaultPipePath(id: string): string {
  return `${CONPTY_PIPE_PREFIX}${id}`;
}

function monotonicNowMs(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}

async function defaultControlDependencies(): Promise<ConPtyControlDependencies> {
  const [crypto2, net2] = await Promise.all([crypto, net]);
  return {
    createServer: (): Server => net2.createServer(),
    randomUUID: (): string => crypto2.randomUUID(),
  };
}

/**
 * Named-pipe control server for the ConPTY host.
 *
 * The server exists before the host spawns. The first connection must send a
 * hello line carrying the expected token; every other connection is closed.
 * Resizes requested before the host connects are coalesced, latest wins.
 */
export class WindowsNamedPipeControlChannel implements ConPtyControlChannel {
  public readonly path;
  public readonly token;
  public readonly hello;
  public readonly ready;
  /** Resolves when a deferred host has announced itself and been
   * authenticated. Never resolves on a non-deferred channel. */
  public readonly idleAuthenticated: Promise<void>;
  public onResized?: ((event: ConPtyResizedEvent) => void) | undefined;
  #socket: Socket | null = null;
  #pending: ConPtyResizeOp | null = null;
  #disposed = false;
  /** Accepted connections that have not closed yet. `dispose()` destroys
   * them: `server.close()` waits for every accepted connection, so one
   * silent foreign pre-hello connection would wedge pane close forever. */
  readonly #candidates = new Set<Socket>();
  readonly #connection;
  readonly #settleHello;
  readonly #settleReady;
  readonly #settleIdleAuth;
  readonly #deferred: boolean;
  readonly #readyTimeoutMs: number;
  #idleAuthed = false;
  /** Cleared once the current handshake phase has completed: a deadline armed
   * after that would only tear down a healthy channel. */
  #readyDeadline: number | undefined = void 0;
  #exitCode: number | null = null;

  readonly #server: Server;

  private constructor(
    path: string,
    token: string,
    server: Server,
    readyTimeoutMs: number,
    deferred = false,
  ) {
    this.path = path;
    this.token = token;
    this.#server = server;
    this.#deferred = deferred;
    this.#readyTimeoutMs = readyTimeoutMs;
    const connection = promisePromise<Socket>(),
      hello = promisePromise<ConPtyHelloEvent>(),
      ready = promisePromise<ConPtyReadyEvent>(),
      idleAuth = promisePromise();
    this.#connection = connection.then(async ({ promise }) => promise);
    this.#connection.catch(noop);
    this.hello = hello.then(async ({ promise }) => promise);
    this.hello.catch(noop);
    this.ready = ready.then(async ({ promise }) => promise);
    this.ready.catch(noop);
    this.idleAuthenticated = idleAuth.then(async ({ promise }) => promise);
    this.idleAuthenticated.catch(noop);
    this.#settleHello = hello;
    this.#settleReady = ready;
    this.#settleIdleAuth = idleAuth;
    server.on("connection", (candidate) => {
      this.#accept(candidate);
    });
    server.once("error", (error) => {
      this.#fail(new ConPtyControlError("aborted", String(error)));
    });
    this.ready.then(
      async () => {
        const socket = this.#socket,
          { resolve, reject } = await connection;
        if (socket) {
          resolve(socket);
          return;
        }
        reject(new ConPtyControlError("aborted"));
      },
      async (error: unknown) => {
        (await connection).reject(error);
      },
    );
    // The deadline bounds the current handshake phase: spawn to ready on an
    // immediate channel, spawn to idle authentication on a deferred one. It
    // starts as a generous fallback, so a channel its owner never arms still
    // cannot wait on a silent host forever.
    this.#armDeadline(readyTimeoutMs * CONPTY_UNARMED_READY_TIMEOUT_FACTOR);
  }

  /**
   * Tightens the pending deadline to the ready timeout. The owner calls it
   * after the spawn, so source materialization, the environment lookup, and
   * the spawn itself are not charged to the host. It does nothing once the
   * handshake phase has completed.
   */
  public armReadyDeadline(): void {
    if (this.#disposed || this.#readyDeadline === void 0) return;
    this.#armDeadline(this.#readyTimeoutMs);
  }

  #armDeadline(timeoutMs: number): void {
    this.#clearDeadline();
    this.#readyDeadline = self.setTimeout(() => {
      this.#disposed = true;
      this.#socket?.destroy();
      if (this.#server.listening) this.#server.close();
      this.#fail(
        new ConPtyControlError(
          "timeout",
          "The ConPTY host did not complete the ready handshake.",
        ),
      );
    }, timeoutMs);
  }

  #clearDeadline(): void {
    self.clearTimeout(this.#readyDeadline);
    this.#readyDeadline = void 0;
  }

  /** Starts one session on an authenticated deferred host. */
  public async start(op: ConPtyStartOp): Promise<void> {
    const socket = this.#socket;
    if (!this.#deferred) {
      throw new Error("Only a deferred control channel can start a session.");
    }
    if (!this.#idleAuthed || !socket || socket.destroyed) {
      throw new ConPtyControlError(
        "aborted",
        "The deferred host is not authenticated.",
      );
    }
    this.#armDeadline(this.#readyTimeoutMs);
    await writePromise(socket, encodeConPtyOp(op));
  }

  public static async create(
    dependencies?: ConPtyControlDependencies,
  ): Promise<WindowsNamedPipeControlChannel> {
    const dependencies0 = dependencies ?? (await defaultControlDependencies()),
      path = (dependencies0.pipePath ?? defaultPipePath)(
        dependencies0.randomUUID(),
      ),
      /*
       * The token stops blind or accidental connections to a guessed pipe
       * name. The pipe's default DACL makes the same Windows user the trust
       * boundary; this is not isolation from hostile same-user code.
       */
      token = dependencies0.randomUUID(),
      readyTimeoutMs = dependencies0.readyTimeoutMs ?? CONPTY_READY_TIMEOUT_MS;
    if (!isFinite(readyTimeoutMs) || readyTimeoutMs <= 0) {
      throw new RangeError("The ConPTY ready timeout must be positive.");
    }
    const server = dependencies0.createServer(),
      ret = new WindowsNamedPipeControlChannel(
        path,
        token,
        server,
        readyTimeoutMs,
        dependencies0.deferred ?? false,
      );
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
            server.removeListener("listening", onListening);
            reject(error);
          },
          onListening = (): void => {
            server.removeListener("error", onError);
            resolve();
          };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(path);
      });
    } catch (error) {
      await ret.dispose();
      throw error;
    }
    return ret;
  }

  public reportedExitCode(): number | null {
    return this.#exitCode;
  }

  public async resize(
    columns: number,
    rows: number,
    seq?: number,
  ): Promise<void> {
    this.#pending = {
      columns,
      op: "resize",
      rows,
      ...(seq === void 0 ? {} : { seq }),
    };
    await this.#flush(await this.#connection);
  }

  public async kill(): Promise<void> {
    const socket = this.#socket;
    if (!socket || socket.destroyed) {
      return;
    }
    await writePromise(socket, encodeConPtyOp({ op: "kill" }));
  }

  public async dispose(): Promise<void> {
    this.#disposed = true;
    this.#clearDeadline();
    this.#fail(new ConPtyControlError("aborted"));
    this.#socket?.destroy();
    this.#socket = null;
    for (const candidate of this.#candidates) {
      candidate.destroy();
    }
    this.#candidates.clear();
    if (this.#server.listening) {
      await new Promise<void>((resolve) => {
        this.#server.close(() => {
          resolve();
        });
      });
    }
  }

  #accept(candidate: Socket): void {
    if (this.#disposed || this.#socket !== null) {
      candidate.destroy();
      return;
    }
    this.#candidates.add(candidate);
    let buffer: Buffer = Buffer.alloc(0),
      hello: ConPtyHelloEvent | null = null,
      idle = !this.#deferred,
      ready = false;
    const reject = (error: ConPtyControlError): void => {
        candidate.destroy();
        // Only the channel's own connection may fail the handshake: a
        // stray pipe prober must not poison it for the real host.
        if (this.#socket === candidate) this.#fail(error);
      },
      sendAuthenticate = (onAuthenticated?: () => void): void => {
        writePromise(
          candidate,
          encodeConPtyOp({ op: "authenticate", token: this.token }),
        ).then(onAuthenticated, (error: unknown) => {
          reject(
            new ConPtyControlError(
              "aborted",
              `Could not authenticate the ConPTY host: ${String(error)}`,
            ),
          );
        });
      },
      onData = (chunk: Buffer | string): void => {
        const { lines, overflow, rest } = splitConPtyLines(
          buffer,
          typeof chunk === "string"
            ? Buffer.from(chunk, DEFAULT_ENCODING)
            : chunk,
        );
        buffer = rest;
        if (overflow) {
          reject(new ConPtyControlError("unauthenticated", "line too long"));
          return;
        }
        for (const line of lines) {
          const event = parseConPtyHostEvent(line);
          if (!idle) {
            if (
              !event ||
              event.event !== "idle" ||
              event.token !== this.token ||
              this.#socket !== null
            ) {
              reject(new ConPtyControlError("unauthenticated"));
              return;
            }
            idle = true;
            this.#socket = candidate;
            // Stop accepting: exactly one host owns the channel.
            this.#server.close();
            this.#clearDeadline();
            sendAuthenticate(() => {
              this.#succeedIdleAuth();
            });
            continue;
          }
          if (!hello) {
            if (
              !event ||
              event.event !== "hello" ||
              event.token !== this.token ||
              (this.#socket !== null && this.#socket !== candidate)
            ) {
              reject(new ConPtyControlError("unauthenticated"));
              return;
            }
            hello = event;
            this.#socket = candidate;
            this.#server.close();
            this.#succeedHello(event);
            if (!this.#deferred) {
              sendAuthenticate();
            }
            continue;
          }
          if (!ready) {
            if (
              !event ||
              event.event !== "ready" ||
              event.hostPid !== hello.hostPid ||
              event.childPid !== hello.childPid
            ) {
              reject(
                new ConPtyControlError(
                  "protocol",
                  "The ConPTY host returned an invalid ready attestation.",
                ),
              );
              return;
            }
            ready = true;
            this.#clearDeadline();
            this.#succeedReady(event);
            this.#flush(candidate).catch((error: unknown) => {
              /* @__PURE__ */ self.console.debug(error);
            });
            continue;
          }
          if (event?.event === "exit") {
            this.#exitCode = event.code;
          } else if (event?.event === "resized") {
            try {
              this.onResized?.(event);
            } catch (error) {
              /* @__PURE__ */ self.console.debug(error);
            }
          }
        }
      };
    candidate.on("data", onData);
    // Only the owning socket fails the handshake. dispose() sets disposed
    // before destroying it, so a close/error while not disposed is the host
    // dying ("disconnected"), not the user leaving ("aborted"); the circuit
    // breaker ignores aborts.
    candidate.once("error", (error) => {
      /* @__PURE__ */ self.console.debug(error);
      if (!ready && this.#socket === candidate)
        this.#fail(
          new ConPtyControlError(
            this.#disposed ? "aborted" : "disconnected",
            String(error),
          ),
        );
      candidate.destroy();
    });
    candidate.once("close", () => {
      this.#candidates.delete(candidate);
      if (!ready && this.#socket === candidate)
        this.#fail(
          new ConPtyControlError(
            this.#disposed ? "aborted" : "disconnected",
            "The ConPTY control channel closed before readiness.",
          ),
        );
    });
  }

  async #flush(socket: Socket): Promise<void> {
    const pending = this.#pending;
    this.#pending = null;
    if (!pending || socket.destroyed) {
      return;
    }
    await writePromise(socket, encodeConPtyOp(pending));
  }

  #succeedIdleAuth(): void {
    this.#idleAuthed = true;
    this.#settleIdleAuth
      .then(({ resolve }) => {
        resolve();
      })
      .catch(noop);
  }

  #succeedHello(hello: ConPtyHelloEvent): void {
    this.#settleHello
      .then(({ resolve }) => {
        resolve(hello);
      })
      .catch(noop);
  }

  #succeedReady(ready: ConPtyReadyEvent): void {
    this.#settleReady
      .then(({ resolve }) => {
        resolve(ready);
      })
      .catch(noop);
  }

  #fail(error: ConPtyControlError): void {
    for (const settle of [
      this.#settleHello,
      this.#settleReady,
      this.#settleIdleAuth,
    ]) {
      settle
        .then(({ reject }) => {
          reject(error);
        })
        .catch(noop);
    }
  }
}

/** No `cwd`: the host takes the working directory as `--cwd` or in its
 * `start` op, so Node never fails the host spawn over a missing one. */
export interface ConPtySpawnOptions {
  readonly env: NodeJS.ProcessEnv;
}

export interface ConPtyPseudoterminalDependencies {
  readonly createControl: () => Promise<ConPtyControlChannel>;
  /**
   * Writes the host source to a temporary file and returns its path. The host
   * cannot be passed through `python -c`: the source exceeds the 32767
   * character Windows command-line limit.
   */
  readonly materializeSource: (source: string) => Promise<string>;
  readonly source: PromiseLike<string>;
  readonly spawn: (
    executable: string,
    args: readonly string[],
    options: ConPtySpawnOptions,
  ) => Promise<PipedChildProcess>;
  /** Creates a control channel that accepts a deferred (idle) host. */
  readonly createDeferredControl?:
    (() => Promise<WindowsNamedPipeControlChannel>) | undefined;
  /** Spare hosts, keyed by Python executable. */
  readonly pool?: ConPtyHostPool | undefined;
}

/** Longest encoded `start` op sent to a deferred host, in UTF-8 bytes. The
 * host's NDJSON decoder drops longer lines, so an oversized session
 * cold-spawns instead. Kept under the host's 64 KiB cap
 * (`_MAX_CONTROL_LINE_BYTES`). */
const CONPTY_MAX_START_LINE = 49_152;

export interface ConPtySpareHost {
  readonly control: WindowsNamedPipeControlChannel;
  readonly host: PipedChildProcess;
  /** Pool generation the host was acquired from. {@link ConPtyHostPool.release}
   * kills a host from a retired generation instead of re-pooling it. */
  readonly generation: number;
}

interface ConPtySpareEntry {
  readonly control: WindowsNamedPipeControlChannel;
  readonly host: PipedChildProcess;
  /** Set once the spare has completed token authentication. */
  authenticated: boolean;
  /** Exit listener to detach on acquire, when ownership leaves the pool. */
  readonly evict: () => void;
}

/** Disposes a channel in the background; a failure is only debug-logged. */
function disposeControlInBackground(control: ConPtyControlChannel): void {
  control.dispose().catch((error: unknown) => {
    /* @__PURE__ */ self.console.debug(error);
  });
}

/**
 * Keeps one authenticated idle ConPTY host per Python executable.
 *
 * Interpreter startup dominates the ConPTY spawn stage. A spare host boots in
 * the background after each terminal open, so the next open pays only Win32
 * session creation plus the ready handshake. A spare that has not finished
 * authenticating is left alone; the caller cold-spawns instead.
 */
export class ConPtyHostPool {
  readonly #spares = new Map<string, ConPtySpareEntry>();
  /** Interpreters whose spare is still booting, by generation. */
  readonly #booting = new Map<string, number>();
  #disposed = false;
  /** Bumped by {@link clear}: a boot in flight across a bump stands down, and
   * a second `ensureSpare` within one generation does not boot a duplicate. */
  #generation = 0;

  /** Work started before a clear must not refill the new generation. */
  public get generation(): number {
    return this.#generation;
  }

  public acquire(pythonExecutable: string): ConPtySpareHost | null {
    const entry = this.#spares.get(pythonExecutable);
    if (!entry?.authenticated) {
      return null;
    }
    this.#spares.delete(pythonExecutable);
    /*
     * Ownership moves to the caller: the pool's evict must not dispose a
     * control channel it no longer owns — destroying the socket could
     * discard the host's buffered final exit report.
     */
    entry.host.off("exit", entry.evict);
    if (!isRunning(entry.host)) {
      disposeControlInBackground(entry.control);
      return null;
    }
    return {
      control: entry.control,
      generation: this.#generation,
      host: entry.host,
    };
  }

  /**
   * Takes back a spare the caller acquired but never started, so the next
   * open still finds a booted spare. Only a healthy host from the current
   * generation re-pools; anything else is killed, because the user may have
   * opted out while the caller held it.
   */
  public release(pythonExecutable: string, warm: ConPtySpareHost): void {
    const { control, generation, host } = warm;
    if (
      !this.#disposed &&
      generation === this.#generation &&
      !this.#spares.has(pythonExecutable) &&
      isRunning(host)
    ) {
      // The host authenticated before it was acquired.
      this.#insertSpare(pythonExecutable, control, host, true);
      return;
    }
    if (isRunning(host)) {
      host.kill();
    }
    disposeControlInBackground(control);
  }

  /** Registers one spare and its eviction wiring. */
  #insertSpare(
    pythonExecutable: string,
    control: WindowsNamedPipeControlChannel,
    host: PipedChildProcess,
    authenticated: boolean,
  ): ConPtySpareEntry {
    const evict = (): void => {
      if (this.#spares.get(pythonExecutable) === entry) {
        this.#spares.delete(pythonExecutable);
      }
      disposeControlInBackground(control);
    };
    const entry: ConPtySpareEntry = { authenticated, control, evict, host };
    this.#spares.set(pythonExecutable, entry);
    host.once("exit", evict);
    return entry;
  }

  /**
   * Boots a spare host for `pythonExecutable` unless one exists or boots.
   *
   * @param consoleHost console host spec from {@link conPtyConsoleHostSpec}
   *   while the spare spawns. It only lets the idle host look up Windows
   *   Terminal early; the start op still names the console host the session
   *   runs on. `null` spawns the spare as before the setting existed.
   */
  public ensureSpare(
    pythonExecutable: string,
    dependencies: ConPtyPseudoterminalDependencies,
    consoleHost: typeof CONPTY_CONSOLE_HOST_AUTO | null = null,
  ): void {
    const generation = this.#generation;
    if (
      this.#disposed ||
      this.#spares.has(pythonExecutable) ||
      this.#booting.get(pythonExecutable) === generation
    ) {
      return;
    }
    const { createDeferredControl } = dependencies;
    if (!createDeferredControl) {
      return;
    }
    this.#booting.set(pythonExecutable, generation);
    (async (): Promise<void> => {
      const control = await createDeferredControl();
      let host: PipedChildProcess;
      try {
        // The channel owns a listening server and an armed ready-deadline
        // timer, so every pre-adoption failure — source materialization
        // included, not just the spawn — must dispose it.
        const sourceFile = await dependencies.materializeSource(
          await dependencies.source,
        );
        host = await dependencies.spawn(
          pythonExecutable,
          [
            ...CONPTY_PYTHON_FLAGS,
            sourceFile,
            "--defer-session",
            control.path,
            ...(consoleHost === null ? [] : ["--console-host", consoleHost]),
          ],
          {
            env: await applyEnv({
              profile: [[CONPTY_TOKEN_ENVIRONMENT_VARIABLE, control.token]],
            }),
          },
        );
        control.armReadyDeadline();
      } catch (error) {
        await control.dispose();
        throw error;
      }
      if (
        this.#disposed ||
        this.#generation !== generation ||
        this.#spares.has(pythonExecutable)
      ) {
        host.kill();
        await control.dispose();
        return;
      }
      const entry = this.#insertSpare(pythonExecutable, control, host, false);
      control.idleAuthenticated.then(
        () => {
          entry.authenticated = true;
        },
        () => {
          entry.evict();
          if (isRunning(host)) host.kill();
        },
      );
      logChildStderr(host);
    })()
      .catch((error: unknown) => {
        /* @__PURE__ */ self.console.debug(error);
      })
      .finally(() => {
        if (this.#booting.get(pythonExecutable) === generation)
          this.#booting.delete(pythonExecutable);
      });
  }

  /** Kills every spare and invalidates pending refills without retiring the
   * pool. Acquired sessions retain ownership and keep running. */
  public clear(): void {
    this.#generation += 1;
    for (const [key, entry] of [...this.#spares]) {
      this.#spares.delete(key);
      if (isRunning(entry.host)) {
        entry.host.kill();
      }
      disposeControlInBackground(entry.control);
    }
  }

  public dispose(): void {
    this.#disposed = true;
    this.clear();
  }
}

/** Module-level by design: Obsidian re-evaluates `main.js` on every enable,
 * so a pool disposed at unload never outlives its plugin instance. */
export const CONPTY_HOST_POOL = new ConPtyHostPool();

/** Plugins whose unload already disposes {@link CONPTY_HOST_POOL} spares. */
const poolDisposalRegistered = new WeakSet<TerminalPlugin>();

/** Ties the pool's spare hosts to the plugin lifetime, once per plugin. */
export function registerConPtyPoolDisposal(
  context: TerminalPlugin,
  pool: ConPtyHostPool,
): void {
  if (poolDisposalRegistered.has(context)) return;
  poolDisposalRegistered.add(context);
  try {
    context.register(() => {
      pool.dispose();
    });
  } catch (error) {
    self.console.warn(error);
  }
}

const materializedConPtySources = new Map<string, Promise<string>>();

/**
 * Interpreter flags for the ConPTY host spawn.
 *
 * `-I` (isolated: no user site, no `PYTHON*` env) plus `-S` (no `site`
 * import) and `-B` (no bytecode writes) cut interpreter startup. The host is
 * pure standard library, and the child's environment block is unaffected.
 */
const CONPTY_PYTHON_FLAGS = deepFreeze(["-I", "-S", "-B"]);

export const CONPTY_DEPENDENCIES: ConPtyPseudoterminalDependencies = {
  createControl: async () => WindowsNamedPipeControlChannel.create(),
  createDeferredControl: async () =>
    WindowsNamedPipeControlChannel.create({
      ...(await defaultControlDependencies()),
      deferred: true,
    }),
  async materializeSource(source) {
    /*
     * The host source lives at a stable, content-addressed path and is
     * verified once per session. A fresh random temp file per spawn would
     * defeat the antivirus per-file scan cache: both the write and
     * python.exe's open would be rescanned on every terminal open.
     */
    let pending = materializedConPtySources.get(source);
    if (pending) {
      // A temp cleaner may remove the file mid-session; a spawn against a
      // missing file would read as a broken runtime. Check cheaply first.
      const [verified, fsPromises2] = await Promise.all([pending, fsPromises]),
        present = await fsPromises2.access(verified).then(
          () => true,
          () => false,
        );
      if (!present) {
        if (materializedConPtySources.get(source) === pending) {
          materializedConPtySources.delete(source);
        }
        // Another caller may have started repairing it during the access check.
        pending = materializedConPtySources.get(source);
      }
    }
    if (!pending) {
      pending = (async (): Promise<string> => {
        const [crypto2, fsPromises2, os2, path2] = await Promise.all([
            crypto,
            fsPromises,
            os,
            path,
          ]),
          digest = crypto2
            .createHash("sha256")
            .update(source, "utf8")
            .digest("hex")
            .slice(0, 16),
          target = path2.join(
            os2.tmpdir(),
            `obsidian-terminal-conpty-${digest}.py`,
          ),
          existing = await fsPromises2
            .readFile(target, { encoding: DEFAULT_ENCODING })
            .catch(() => null);
        if (existing !== source) {
          const staging = `${target}.${String(process.pid)}.tmp`;
          await fsPromises2.writeFile(staging, source, {
            encoding: DEFAULT_ENCODING,
            flag: "w",
          });
          // Windows scanners can briefly lock either path. Bound the wait to
          // five retries at 50 ms each; other filesystem failures fail fast.
          for (let retries = 0; ; retries++) {
            try {
              await fsPromises2.rename(staging, target);
              break;
            } catch (error) {
              if (
                retries >= 5 ||
                typeof error !== "object" ||
                error === null ||
                !("code" in error) ||
                typeof error.code !== "string" ||
                !["EPERM", "EACCES", "EBUSY"].includes(error.code)
              ) {
                throw error;
              }
              await sleep2(self, 50 / SI_PREFIX_SCALE);
            }
          }
        }
        // The stable file is reused by later sessions; never delete it.
        return target;
      })();
      materializedConPtySources.set(source, pending);
      pending.catch(() => {
        if (materializedConPtySources.get(source) === pending) {
          materializedConPtySources.delete(source);
        }
      });
    }
    return pending;
  },
  pool: CONPTY_HOST_POOL,
  source: win32ConPtyPy,
  async spawn(executable, args, options) {
    const childProcess2 = await childProcess;
    return spawnPromise(async () =>
      childProcess2.spawn(executable, [...args], {
        ...options,
        // Out of libuv's job, which kills the host when the window's process
        // exits: the host then ends its session itself once its pipes close.
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }),
    );
  },
};

/**
 * The console host spec a new ConPTY session asks its host for: `"auto"`
 * finds Windows Terminal's `OpenConsole.exe` while the Windows Terminal
 * console host setting is on, the default. `null` asks for nothing, as
 * earlier releases did: the session runs on the console host built into
 * Windows. Only Windows reaches this: ConPTY runs nowhere else.
 */
export function conPtyConsoleHostSpec(
  settings: Settings,
): typeof CONPTY_CONSOLE_HOST_AUTO | null {
  return settings.windowsTerminalConsoleHost ? CONPTY_CONSOLE_HOST_AUTO : null;
}

/** Logs the console host a session runs on, once per terminal. */
function reportConPtyConsoleHost(report: ConPtyConsoleHost): void {
  // Fallbacks are expected wherever Windows Terminal is missing.
  if (report.fallback === null) {
    self.console.info("ConPTY console host", report);
  } else {
    self.console.debug("ConPTY console host", report);
  }
}

/** One startup attempt: a host process and the channel that controls it. */
interface ConPtySession {
  readonly control: ConPtyControlChannel;
  readonly host: PipedChildProcess;
}

/**
 * ConPTY-backed Windows pseudoterminal.
 *
 * The Python host owns the ConPTY session. Terminal bytes flow over the host's
 * stdin and stdout; resizes and kills flow over a named-pipe control channel
 * that this process serves. The host's exit code is the child's exit code, so
 * no temporary file is needed to recover it.
 */
export class ConPtyPseudoterminal implements Pseudoterminal {
  public readonly shell;
  public readonly onExit;
  public readonly resizeIsAcknowledged = true;
  public readonly resizeRepaints = true;
  /** The console host the session runs on, once the host is ready. */
  public readonly consoleHost: Promise<ConPtyConsoleHost>;
  protected readonly control;
  protected readonly host;
  /** Current attempt changes once when an acquired spare fails before hello. */
  #activeSession: Promise<ConPtySession>;
  readonly #dispose;
  #closing = false;
  #ready = false;
  #resizeSeq = 0;
  /** Set by {@link holdOutput} before {@link pipe} reads it. */
  #outputHold: Promise<unknown> | undefined;
  /** Open while conhost's post-resize repaint frames may still arrive.
   * Chunks inside the window bypass write slicing (see
   * {@link pipeShellToTerminal}). */
  readonly #repaintWindow = createResizeRepaintWindow(
    TERMINAL_CONPTY_RESIZE_REPAINT_WINDOW,
  );

  public constructor(
    protected readonly context: TerminalPlugin,
    {
      args,
      columns,
      cwd,
      environment,
      executable,
      pythonExecutable,
      conPtyPoolGeneration,
      conPtyRuntimeUnavailable,
      rows,
    }: ShellPseudoterminalArguments,
    dependencies: ConPtyPseudoterminalDependencies = CONPTY_DEPENDENCIES,
  ) {
    const { language, settings } = context,
      // Read once: a toggle applies to terminals opened after it.
      consoleHostSpec = conPtyConsoleHostSpec(settings.value),
      pool = dependencies.pool,
      poolGeneration = conPtyPoolGeneration ?? pool?.generation,
      warm = pythonExecutable
        ? (pool?.acquire(pythonExecutable) ?? null)
        : null;
    let spareDisposing: Promise<void> | null = null;
    const disposeSpare = (control0: ConPtyControlChannel): Promise<void> => {
      spareDisposing ??= control0.dispose().catch((error: unknown) => {
        self.console.warn(error);
      });
      return spareDisposing;
    };
    const throwIfClosing = (): void => {
      if (this.#closing) throw new ConPtyControlError("aborted");
    };
    /*
     * The host applies the working directory on both paths, so a missing one
     * is its shell-start exit code. As a spawn option it would fail the host
     * spawn itself, which reads as a broken runtime.
     */
    const hostCwd = async (): Promise<string | null> =>
        cwd === void 0
          ? null
          : typeof cwd === "string"
            ? cwd
            : (await url).fileURLToPath(cwd),
      spawnColdHost = async (interpreter: string): Promise<ConPtySession> => {
        // Track ownership and the invocation boundary across awaited setup.
        let control0: ConPtyControlChannel | null = null,
          invokingHost = false;
        try {
          control0 = await dependencies.createControl();
          // Source materialization and applyEnv (reg query x2 on first use)
          // run concurrently.
          const [sourceFile, env, directory] = await Promise.all([
              dependencies.source.then(async (source) =>
                dependencies.materializeSource(source),
              ),
              applyEnv({
                profile: [
                  ...(environment ?? []),
                  [CONPTY_TOKEN_ENVIRONMENT_VARIABLE, control0.token],
                ],
              }),
              hostCwd(),
            ]),
            hostArgs = [
              ...CONPTY_PYTHON_FLAGS,
              sourceFile,
              normalizeConPtyDimension(
                columns,
                CONPTY_DEFAULT_COLUMNS,
              ).toString(),
              normalizeConPtyDimension(rows, CONPTY_DEFAULT_ROWS).toString(),
              control0.path,
              ...(directory === null ? [] : ["--cwd", directory]),
              ...(consoleHostSpec === null
                ? []
                : ["--console-host", consoleHostSpec]),
              "--",
              executable,
              ...(args ?? []),
            ];
          if (
            hostArgs.some((argument) => argument.includes("\0")) ||
            Object.entries(env).some(
              ([key, value]) => key.includes("\0") || value?.includes("\0"),
            )
          ) {
            throw new Error(language.value.t("errors.profile-launch-nul"));
          }
          throwIfClosing();
          // spawn's own rejection is an interpreter invocation failure.
          invokingHost = true;
          const ret = await dependencies.spawn(interpreter, hostArgs, { env });
          control0.armReadyDeadline();
          logChildStderr(ret);
          return { control: control0, host: ret };
        } catch (error) {
          // Nothing else owns this channel yet; do not leak its server.
          await control0?.dispose().catch((error0: unknown) => {
            self.console.warn(error0);
          });
          if (
            invokingHost ||
            (error instanceof ConPtyControlError && error.reason === "aborted")
          ) {
            throw error;
          }
          throw new ConPtySetupError(error);
        }
      },
      startWarmHost = async (
        warm0: ConPtySpareHost,
      ): Promise<boolean | "declined"> => {
        try {
          const [env, directory] = await Promise.all([
              applyEnv({ profile: environment ?? [] }),
              hostCwd(),
            ]),
            envRecord: Record<string, string> = {};
          for (const [key, value] of Object.entries(env)) {
            if (typeof value === "string") envRecord[key] = value;
          }
          if (
            !executable ||
            [executable, ...(args ?? [])].some((argument) =>
              argument.includes("\0"),
            ) ||
            directory?.includes("\0") ||
            Object.entries(envRecord).some(
              ([key, value]) =>
                !key ||
                key.includes("=") ||
                key.includes("\0") ||
                value.includes("\0"),
            )
          ) {
            // Decline invalid start content and NULs that cannot be passed
            // to a process. Cold setup reports NULs without blaming Python.
            return "declined";
          }
          const startOp: ConPtyStartOp = {
              columns: normalizeConPtyDimension(
                columns,
                CONPTY_DEFAULT_COLUMNS,
              ),
              command: [executable, ...(args ?? [])],
              // No key while the setting is off.
              ...(consoleHostSpec === null
                ? {}
                : { consoleHost: consoleHostSpec }),
              cwd: directory,
              env: envRecord,
              op: "start",
              rows: normalizeConPtyDimension(rows, CONPTY_DEFAULT_ROWS),
            },
            encoded = encodeConPtyOp(startOp);
          if (Buffer.byteLength(encoded, "utf8") > CONPTY_MAX_START_LINE) {
            // The host's decoder would drop the line; cold-spawn instead. The
            // host counts UTF-8 bytes, so a string length would let a
            // non-ASCII environment past this guard and hang the start op.
            return "declined";
          }
          await warm0.control.start(startOp);
          return true;
        } catch (error) {
          /* @__PURE__ */ self.console.debug(error);
          // A failed write can race the host's shell-start exit. Let the
          // pre-hello decision observe that exit before discarding the spare.
          return false;
        }
      },
      initialSession = (async (): Promise<
        ConPtySession & { readonly startFailed?: boolean }
      > => {
        if (!pythonExecutable) {
          throw new Error(
            language.value.t("errors.no-Python-to-spawn-Windows-ConPTY"),
          );
        }
        if (warm) {
          const started = await startWarmHost(warm);
          throwIfClosing();
          if (started === "declined") {
            pool?.release(pythonExecutable, warm);
          } else {
            return {
              control: warm.control,
              host: warm.host,
              startFailed: !started,
            };
          }
        }
        throwIfClosing();
        this.#activeSession = spawnColdHost(pythonExecutable);
        return this.#activeSession;
      })();
    this.#activeSession = warm
      ? Promise.resolve({ control: warm.control, host: warm.host })
      : initialSession;
    const session = initialSession.then(async (started) => {
        if (!warm || started.control !== warm.control) return started;
        // A profile-start failure belongs to this terminal even before hello;
        // only a genuinely dead spare gets another interpreter attempt.
        const greeted =
          !started.startFailed &&
          (await new Promise<boolean>((resolve) => {
            const onExit = (): void => {
                finish(false);
              },
              finish = (value: boolean): void => {
                started.host.off("exit", onExit);
                resolve(value);
              };
            started.host.once("exit", onExit);
            started.control.hello.then(
              () => {
                finish(true);
              },
              () => {
                finish(false);
              },
            );
            started.control.ready.then(
              () => {
                finish(true);
              },
              () => {
                finish(false);
              },
            );
            if (!isRunning(started.host)) finish(false);
          }));
        throwIfClosing();
        if (greeted || !pythonExecutable) return started;
        // A disconnect or failed start write can precede the process exit.
        // Reuse the short exit budget, never another readiness timeout.
        if (isRunning(started.host)) {
          await new Promise<void>((resolve) => {
            const finish = (): void => {
                started.host.off("exit", finish);
                self.clearTimeout(timer);
                resolve();
              },
              timer = self.setTimeout(
                finish,
                TERMINAL_CONPTY_HOST_EXIT_WAIT * SI_PREFIX_SCALE,
              );
            started.host.once("exit", finish);
          });
        }
        throwIfClosing();
        if (
          started.host.exitCode === WIN32_EXIT_COMMAND_NOT_FOUND ||
          started.host.exitCode === WIN32_EXIT_SHELL_START_FAILED
        ) {
          return started;
        }
        started.host.kill();
        await disposeSpare(started.control);
        throwIfClosing();
        this.#activeSession = spawnColdHost(pythonExecutable);
        return this.#activeSession;
      }),
      control: Promise<ConPtyControlChannel> = session.then(
        (session0) => session0.control,
      );
    control.catch(noop);
    if (pool) registerConPtyPoolDisposal(context, pool);
    this.control = control;
    control
      .then((control0) => {
        control0.onResized = (): void => {
          // The acknowledgment marks the host apply; conhost's repaint
          // frames follow it, so keep the unsliced window open from here.
          this.#repaintWindow.arm();
        };
      })
      .catch(noop);
    let disposing: Promise<void> | null = null;
    const dispose = (selected?: ConPtyControlChannel): Promise<void> => {
      disposing ??= (async (): Promise<void> => {
        try {
          const control0 = selected ?? (await control);
          if (warm && control0 === warm.control) await disposeSpare(control0);
          else await control0.dispose();
        } catch (error) {
          self.console.warn(error);
        }
      })();
      return disposing;
    };
    this.#dispose = dispose;
    const host = session.then((session0) => session0.host);
    host.catch(noop);
    this.host = host;
    const hostExit = host.then(
      async (shell) =>
        new Promise<NodeJS.Signals | number>((resolve) => {
          if (!isRunning(shell)) {
            resolve(shell.exitCode ?? shell.signalCode ?? NaN);
            return;
          }
          shell.once("exit", (code, signal) => {
            resolve(code ?? signal ?? NaN);
          });
        }),
    );
    this.onExit = hostExit
      .then(async (exit) => (await control).reportedExitCode() ?? exit)
      .finally(dispose);
    this.onExit.catch(noop);
    // The kill starts ending the session when Obsidian quits. Obsidian may
    // close the window before the task settles; the detached host then ends
    // the console programs the shell left behind on its own. Bounded: a task
    // that hangs or rejects would hold the quit forever.
    const { workspace } = context.app,
      quitHook = workspace.on("quit", (tasks) => {
        tasks.add(async () => {
          await Promise.race([
            this.kill().catch(noop),
            sleep2(self, CONPTY_QUIT_TASK_WAIT),
          ]);
        });
      });
    this.onExit.catch(noop).finally(() => {
      workspace.offref(quitHook);
    });
    this.shell = (async (): Promise<PipedChildProcess> => {
      try {
        const [shell, control0] = await Promise.all([host, control]),
          ready = await Promise.race([
            control0.ready,
            hostExit.then(() => {
              throw new Error(
                language.value.t("errors.conpty-host-exited-before-ready"),
              );
            }),
          ]);
        if (!isProcessId(shell.pid) || ready.hostPid !== shell.pid) {
          throw new ConPtyControlError(
            "protocol",
            "The ConPTY ready host PID does not match the spawned host.",
          );
        }
        this.#ready = true;
        if (consoleHostSpec !== null) {
          try {
            reportConPtyConsoleHost(ready.consoleHost);
          } catch (error) {
            // A report must never fail a terminal that is ready.
            self.console.warn(error);
          }
        }
        return shell;
      } catch (error) {
        const shell = await host.catch(() => null),
          // An abort is the user closing the pane mid-boot, not a failure
          // worth a notice.
          failure =
            error instanceof ConPtyControlError && error.reason !== "aborted"
              ? error
              : null,
          // A host that dies reports its own exit code and the disconnect
          // is only its symptom, so give the exit event a moment to arrive
          // before blaming the handshake.
          hostReportedExit =
            failure?.reason === "disconnected" &&
            (await Promise.race([
              hostExit.then(
                (code) => typeof code === "number",
                () => false,
              ),
              sleep2(self, TERMINAL_CONPTY_HOST_EXIT_WAIT).then(() => false),
            ]));
        if (shell && isRunning(shell)) shell.kill();
        await dispose();
        if (failure && !hostReportedExit) {
          notice2(
            () =>
              language.value.t(
                failure.reason === "timeout"
                  ? "errors.conpty-readiness-timeout"
                  : "errors.conpty-control-unauthenticated",
              ),
            settings.value.errorNoticeTimeout,
            context,
          );
          failure.noticeShown = true;
        }
        throw error;
      }
    })();
    /*
     * `pipe()` gates on the host process only, so nothing is guaranteed to
     * await `shell`. A readiness failure still surfaces through the notice
     * and the host exit above.
     */
    this.shell.catch(noop);
    // After `shell`, `ready` holds the event that passed the host PID check.
    this.consoleHost = this.shell.then(
      async () => (await (await control).ready).consoleHost,
    );
    this.consoleHost.catch(noop);
    // Spare only after ready: earlier competes for CPU, after a failure
    // respawns a broken interpreter. A clear during startup retires this refill.
    this.shell
      .then(() => {
        if (
          pool?.generation === poolGeneration &&
          settings.value.prewarmConPty &&
          pythonExecutable &&
          !(conPtyRuntimeUnavailable?.() ?? false)
        )
          pool?.ensureSpare(
            pythonExecutable,
            dependencies,
            conPtyConsoleHostSpec(settings.value),
          );
      })
      .catch(noop);
  }

  public async kill(): Promise<void> {
    this.#closing = true;
    const session = this.#ready
      ? { host: await this.host, control: await this.control }
      : await this.#activeSession.catch((error: unknown) => {
          // Cold preparation already disposed its channel without spawning.
          if (
            error instanceof ConPtyControlError &&
            error.reason === "aborted"
          ) {
            return null;
          }
          throw error;
        });
    if (!session) return;
    const { host: shell, control } = session;
    if (!this.#ready) {
      if (isRunning(shell) && !shell.kill()) {
        await this.#dispose(control);
        throw new Error(
          this.context.language.value.t("errors.error-killing-pseudoterminal"),
        );
      }
      await this.#dispose(control);
      return;
    }
    try {
      await control.kill();
    } catch (error) {
      self.console.warn(error);
    }
    const exited = await Promise.race([
      this.onExit.then(
        () => true,
        () => true,
      ),
      sleep2(self, TERMINAL_EXIT_CLEANUP_WAIT).then(() => false),
    ]);
    if (exited) {
      return;
    }
    if (!shell.kill()) {
      await this.#dispose();
      throw new Error(
        this.context.language.value.t("errors.error-killing-pseudoterminal"),
      );
    }
  }

  public async resize(columns: number, rows: number): Promise<void> {
    const seq = ++this.#resizeSeq;
    this.#repaintWindow.arm();
    await (
      await this.control
    ).resize(
      normalizeConPtyDimension(columns, CONPTY_DEFAULT_COLUMNS),
      normalizeConPtyDimension(rows, CONPTY_DEFAULT_ROWS),
      seq,
    );
    // Re-arm after the send: the host applies the resize and conhost emits
    // the repaint only after this write reaches the control pipe.
    this.#repaintWindow.arm();
  }

  /** Keeps the session's output out of the terminal until `until` settles,
   * either way, then writes it in order. Call it before {@link pipe}. */
  public holdOutput(until: Promise<unknown>): void {
    this.#outputHold = until;
  }

  public async pipe(terminal: Terminal): Promise<void> {
    // Gate on the selected host, not readiness: nothing arrives before the
    // host resumes the child.
    const shell = await this.host;
    await pipeShellToTerminal(terminal, shell, [shell.stdout], this.onExit, {
      holdOutput: this.#outputHold,
      repaintWindow: this.#repaintWindow,
    });
  }
}

/** Picks the Windows pseudoterminal implementation for a profile backend. */
export function selectWin32Pseudoterminal(
  backend: ShellPseudoterminalArguments["win32Backend"],
): typeof ConPtyPseudoterminal | typeof WindowsPseudoterminal {
  return backend === "conpty" ? ConPtyPseudoterminal : WindowsPseudoterminal;
}

/**
 * Dispatches to the backend named by `win32Backend`. The settings fixer
 * always supplies one; a missing argument only happens for hand-built
 * profiles and reads as ConHost, which runs without Python.
 */
class Win32Pseudoterminal implements Pseudoterminal {
  public readonly shell;
  public readonly onExit;
  public readonly win32Backend: Settings.Profile.Win32Backend;
  public readonly resizeIsAcknowledged;
  public readonly resizeRepaints;
  public readonly consoleHost;
  public readonly holdOutput;
  protected readonly delegate;

  public constructor(
    context: TerminalPlugin,
    args: ShellPseudoterminalArguments,
  ) {
    const Backend = selectWin32Pseudoterminal(args.win32Backend),
      delegate = new Backend(context, args);
    this.win32Backend = Backend === ConPtyPseudoterminal ? "conpty" : "legacy";
    this.delegate = delegate;
    this.resizeIsAcknowledged =
      delegate instanceof ConPtyPseudoterminal && delegate.resizeIsAcknowledged;
    this.resizeRepaints =
      delegate instanceof ConPtyPseudoterminal
        ? delegate.resizeRepaints
        : void 0;
    this.consoleHost =
      delegate instanceof ConPtyPseudoterminal ? delegate.consoleHost : void 0;
    this.holdOutput =
      delegate instanceof ConPtyPseudoterminal
        ? (until: Promise<unknown>): void => {
            delegate.holdOutput(until);
          }
        : void 0;
    this.shell = delegate.shell;
    this.onExit = delegate.onExit;
  }

  public kill(): AsyncOrSync<void> {
    return this.delegate.kill();
  }

  public pipe(terminal: Terminal): AsyncOrSync<void> {
    return this.delegate.pipe(terminal);
  }

  public resize(columns: number, rows: number): AsyncOrSync<void> {
    return this.delegate.resize(columns, rows);
  }
}

export namespace Pseudoterminal {
  export const PLATFORM_PSEUDOTERMINALS = deepFreeze({
    darwin: UnixPseudoterminal,
    linux: UnixPseudoterminal,
    win32: Win32Pseudoterminal,
  });
  export type SupportedPlatforms = readonly ["darwin", "linux", "win32"];
  export const SUPPORTED_PLATFORMS = typedKeys<SupportedPlatforms>()(
    PLATFORM_PSEUDOTERMINALS,
  );
  export const PLATFORM_PSEUDOTERMINAL = inSet(
    SUPPORTED_PLATFORMS,
    Platform.CURRENT,
  )
    ? PLATFORM_PSEUDOTERMINALS[deopaque(Platform.CURRENT)]
    : null;
}
