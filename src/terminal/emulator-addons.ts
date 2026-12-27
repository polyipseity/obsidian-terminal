import {
  Functions,
  Platform,
  type PluginContext,
  activeSelf,
  consumeEvent,
  deepFreeze,
  deopaque,
  dynamicRequire,
  instanceOf,
  isNonNil,
  notice2,
  revealPrivateFilter,
} from "@polyipseity/obsidian-plugin-library";
import type { CanvasAddon } from "@xterm/addon-canvas";
import type { WebglAddon } from "@xterm/addon-webgl";
import type {
  IDisposable,
  ILink,
  ITerminalAddon,
  ITheme,
  Terminal,
} from "@xterm/xterm";
import { once } from "es-toolkit/function";
import { eastAsianWidth } from "get-east-asian-width";
import { around } from "monkey-around";
import {
  FileSystemAdapter,
  Platform as ObsidianPlatform,
  TFile,
  type WorkspaceLeaf,
} from "obsidian";
import { type AsyncOrSync, noop } from "ts-essentials";
import { BUNDLE } from "../imports.js";
import { DOMClasses2 } from "../magic.js";
import type { Settings } from "../settings-data.js";
import { createDetachedElement } from "../utils.js";
import type { $App } from "../@types/obsidian.js";
import {
  type DroppedPathOptions,
  type DroppedPaths,
  type ShellGrammar,
  droppedPathPastes,
  formatDroppedPath,
  formatDroppedPaths,
  lineByteLimit,
  shellGrammar,
  ttyLineByteLimit,
  uriListPaths,
  vaultDragPaths,
  vaultDragSkipped,
  wslDistribution,
} from "./dropped-paths.js";
import {
  DETECTION_REPLY,
  type Kind,
  ProgramStatusStore,
  type State,
  displayText,
  parseProgramStatus,
} from "./program-status.js";
import { revealLeafWithoutFlash } from "./reveal.js";
import { Win32InputMode, isWin32ClipboardChord } from "./win32-input-mode.js";

const electron = dynamicRequire<typeof import("electron")>(BUNDLE, "electron"),
  fsPromises = dynamicRequire<typeof import("node:fs/promises")>(
    BUNDLE,
    "node:fs/promises",
  );
// Prevent unhandled rejections from `dynamicRequire` in tests.
/* @__PURE__ */ electron.catch(noop);
/* @__PURE__ */ fsPromises.catch(noop);

// How many paths of dropped URI lists are looked up on disk at a time, over
// every drop on every terminal. What counts is a `stat` that has not answered,
// also when its drop no longer waits for it: it holds a thread of the pool the
// process reads its files with, and a volume that never answers keeps it.
// That pool has four threads, which Obsidian reads and saves notes with, so
// the lookups take half of it at most.
const LOOKUPS = 2,
  // Where the slots are kept. Obsidian evaluates the plugin anew each time it
  // is enabled again, and a `stat` of the copy that ran before still holds
  // its thread until it answers. So the slots are not in this module but on
  // the main window, which every copy runs in. The key names the shape of
  // `LookupSlots`. Slots of another shape need a key of their own, and must
  // take over the count kept under this one before they hand out a slot:
  // the lookups of a copy before them may still hold theirs.
  LOOKUP_SLOTS = Symbol.for("obsidian-terminal.dropped-path-lookups.v1");

/** The {@link LOOKUPS} slots, which every copy of this module shares. */
interface LookupSlots {
  /**
   * The lookups in line for a slot, oldest first; each is called when a slot
   * is handed to it. Mutable: lookups join and leave it.
   */
  readonly line: (() => void)[];
  /** The slots taken. Mutable: counted up and down as they are. */
  taken: number;
}

/** Narrows what is kept under {@link LOOKUP_SLOTS} to the slots. */
function isLookupSlots(value: unknown): value is LookupSlots {
  return (
    typeof value === "object" &&
    value !== null &&
    "line" in value &&
    Array.isArray(value.line) &&
    "taken" in value &&
    typeof value.taken === "number"
  );
}

/**
 * Returns the slots that every copy of this module shares, made by the first
 * to ask. They hold a count and the lookups in line, and a lookup leaves the
 * line by its drop's deadline at the latest: nothing in them grows from one
 * copy to the next, nor keeps a terminal there past that deadline.
 */
function lookupSlots(): LookupSlots {
  // `self` is the main window here, as for the deadline of `#onDisk`.
  const kept: unknown = Reflect.get(self, LOOKUP_SLOTS);
  if (isLookupSlots(kept)) {
    return kept;
  }
  const slots: LookupSlots = { line: [], taken: 0 };
  Reflect.set(self, LOOKUP_SLOTS, slots);
  return slots;
}

/**
 * Takes one of the {@link LOOKUPS} slots, waiting in line for one until
 * `deadline` settles.
 *
 * Exported for its tests, which give a slot back more than once.
 *
 * @returns what gives the slot back to the slots it was taken from, which a
 * copy of this module enabled since shares; `null` if no slot was taken.
 * Only its first call gives the slot back: a second one would hand a slot
 * nobody gave up to the next lookup in line, or count one too few taken.
 */
export async function acquireLookup(
  deadline: Promise<unknown>,
): Promise<(() => void) | null> {
  const slots = lookupSlots(),
    release = once((): void => {
      releaseLookup(slots);
    });
  if (slots.taken < LOOKUPS) {
    ++slots.taken;
    return release;
  }
  let grant: () => void = noop;
  const slot = new Promise<void>((resolve) => {
    grant = resolve;
  });
  slots.line.push(grant);
  await Promise.race([slot, deadline]);
  // `releaseLookup` takes the lookup it hands a slot to out of the line, so
  // one that is still in it has seen the deadline come first.
  const index = slots.line.indexOf(grant);
  if (index === -1) {
    return release;
  }
  slots.line.splice(index, 1);
  return null;
}

/** Gives a slot back: to the lookup that has waited longest, if one waits. */
function releaseLookup(slots: LookupSlots): void {
  const next = slots.line.shift();
  if (next) {
    next();
  } else {
    --slots.taken;
  }
}

/**
 * Tells whether a path is a file or a directory on disk, and gives its slot
 * back once `stat` has answered, which can be long after the drop stopped
 * waiting for it, the terminal went away, or the plugin was enabled again.
 * A `stat` that never answers keeps what waits for it, so this holds only
 * the path and `release`, and nothing of a terminal or of the plugin.
 *
 * @param path - absolute path.
 * @param release - gives back the slot the lookup holds.
 * @returns `false` as well for a path that could not be looked up.
 */
async function statOnDisk(path: string, release: () => void): Promise<boolean> {
  try {
    const stats = await (await fsPromises).stat(path);
    return stats.isFile() || stats.isDirectory();
  } catch (error) {
    // Missing, unreadable, or no file system to ask: not a path to insert.
    /* @__PURE__ */ self.console.debug(error);
    return false;
  } finally {
    release();
  }
}

export class DisposerAddon extends Functions implements ITerminalAddon {
  public constructor(...args: readonly (() => void)[]) {
    super({ async: false, settled: true }, ...args);
  }

  public activate(_terminal: Terminal): void {
    // Noop
  }

  public dispose(): void {
    this.call();
  }
}

/** What a drop keeps of the moment it came, for when its paths are known. */
interface Drop {
  /** `DragAndDropAddon.#activation` at the drop, which says whose it is. */
  readonly activation: number;
  /** What had the focus in the terminal's window. */
  readonly focused: Element | null;
  /** `DragAndDropAddon.#input` at the drop, which says what was typed since. */
  readonly input: number;
  readonly terminal: Terminal;
}

/**
 * Inserts the paths of what is dropped onto the terminal: files and folders
 * dragged out of the vault, files dragged in from other applications, and
 * lists of file URIs. Every other drag is left to Obsidian.
 */
export class DragAndDropAddon implements ITerminalAddon {
  // Values of `DataTransfer.effectAllowed` that let a drop be a copy.
  static readonly #COPY_EFFECTS: ReadonlySet<string> = new Set([
    "all",
    "copy",
    "copyLink",
    "copyMove",
    "uninitialized",
  ]);

  // Values that let it be a link, but not a copy.
  static readonly #LINK_EFFECTS: ReadonlySet<string> = new Set([
    "link",
    "linkMove",
  ]);

  // Class Obsidian has on the body of its main window while it drags
  // something of its own, from wherever the drag started: a tab header once
  // the pointer has moved, and whatever its drag manager carries. A drag out
  // of another application never sets it.
  static readonly #GRABBING = "is-grabbing";

  // The standard type for a list of URIs. A source may put only the first of
  // several dragged files there: VS Code does.
  static readonly #URI_LIST = "text/uri-list";

  // VS Code's own type, in lower case as a data transfer lists its types. It
  // holds every dragged file and folder, and is the only type with a path on
  // the drag of an editor tab.
  static readonly #VSCODE_URI_LIST = "application/vnd.code.uri-list";

  // How long a drop waits for the paths of a URI list to be looked up on
  // disk, in milliseconds.
  static readonly #LOOKUP_DEADLINE = 2000;

  // The character every report of the terminal starts with.
  static readonly #ESCAPE = "\u001b";

  // What follows it in a report that is a control sequence, each as xterm.js
  // writes it. `[I` and `[O` tell that the terminal gained or lost the focus,
  // which a click on the terminal sets off, and so does the focus a drop
  // gives it. Then the answers to what a program asks: the status of the
  // terminal, its device attributes, the cursor position or a mode, and its
  // size. Last what the pointer does, for a program that follows it. F3 with
  // Shift, Alt or Control sends the bytes of a cursor position as well, which
  // these bytes cannot tell from one: a key is told as one (see `activate`).
  static readonly #REPORT_SEQUENCE =
    /^\[(?:[IO]|0n|[?>][\d;]*c|\??\d+;\d+(?:R|\$y)|[468];\d+;\d+t|<\d+;\d+;\d+[Mm])$/u;

  // What follows it in an answer that is a string: a colour, or a setting.
  // The string has an end, which the key that sends as much as its start
  // (Alt and `]`) has not.
  static readonly #REPORT_STRING = /^[\]P]/u;

  // What follows it in a record of the input mode of the Windows console,
  // which ConPTY asks for, when the record is of a key that types nothing:
  // one that comes up, whose fourth field (key down) is 0, or Shift,
  // Control, Alt, a Windows key, the menu key, Caps Lock, Num Lock or Scroll
  // Lock going down, whose first field (virtual key) is 16, 17, 18, 91, 92,
  // 93, 20, 144 or 145 and whose third (character) is 0.
  static readonly #WIN32_UNTYPED_KEY =
    /^\[(?:\d+;\d+;\d+;0|(?:16|17|18|20|91|92|93|144|145);\d+;0;1);\d+;\d+_$/u;

  readonly #disposer = new Functions({ async: false, settled: true });
  // Set by `dispose()`: nothing would remove listeners added after it.
  #disposed = false;
  // Counts the calls of `activate()` and `dispose()`. What a drop has queued
  // is for the terminal it came in on, and is discarded once the count has
  // moved on: that terminal is replaced or gone.
  #activation = 0;
  // What the terminal has said of its program: `null` until it is asked,
  // which the first drag over it does, then `false` until it answers that it
  // has one. A drop reads this as it comes (see `#program`).
  #attached: boolean | null = null;
  // Settles when every drop so far is done with the terminal.
  #drops: Promise<void> = Promise.resolve();
  // The bytes pasted so far of the drops that were held for the program.
  // They are pasted in a row once the program is there, into the one line
  // the terminal driver has: its room is for all of them together.
  #heldBytes = 0;
  // Counts the input the terminal has sent to its program, and the keys
  // pressed in it. A drop that had to wait is not pasted once the count has
  // moved on: the command line is no longer the one the paths were dropped
  // on.
  #input = 0;
  // Set while a drop is pasted, which the terminal sends as data as well.
  #pasting = false;

  /**
   * @param context - plugin whose vault, language and settings are used.
   * @param element - element of the terminal, which receives the drags.
   * @param profile - profile the terminal runs, which decides how paths are
   * written; `null` if unknown.
   * @param attached - gives a promise that is fulfilled once the terminal has
   * its program, which what is pasted then reaches, and rejected if it gets
   * none. It is asked when a drag first comes over the terminal and at each
   * drop, never before. Left out, the terminal is taken to have its program
   * from the start.
   */
  public constructor(
    protected readonly context: PluginContext,
    protected readonly element: HTMLElement,
    protected readonly profile: Settings.Profile | null = null,
    protected readonly attached: (() => PromiseLike<unknown>) | null = null,
  ) {}

  /**
   * Tells whose drag this is from what every drag event can read; the data
   * itself is readable only in `drop`.
   *
   * @returns `vault` for a drag out of the vault, `native` for files from the
   * system, `uri` for a list of URIs, and `null` for a drag that is not for
   * the terminal (text selection, tab header...).
   */
  static #kind(
    event: DragEvent,
    draggable: unknown,
  ): "native" | "uri" | "vault" | null {
    if (isNonNil(draggable)) {
      return "vault";
    }
    // A drag Obsidian manages itself without a vault file in it is a tab on
    // its way to be docked. The types do not tell: a tab grabbed by an image
    // in its header (the icon of a web viewer) carries that image as a file
    // and a URI. The global `document` is read on purpose: the class is on
    // the body of the main window, also when the terminal is in a pop-out.
    // eslint-disable-next-line eslint-comments/no-restricted-disable -- Allow the main-document lookup below.
    // eslint-disable-next-line obsidianmd/prefer-active-doc -- Obsidian places the drag marker on the main document body even when the terminal is in a pop-out, so activeDocument would look in the wrong body.
    if (document.body.classList.contains(DragAndDropAddon.#GRABBING)) {
      return null;
    }
    const types = event.dataTransfer?.types ?? [];
    if (types.includes("Files")) {
      return "native";
    }
    return types.includes(DragAndDropAddon.#VSCODE_URI_LIST) ||
      types.includes(DragAndDropAddon.#URI_LIST)
      ? "uri"
      : null;
  }

  /**
   * Picks the drop effect for a source, `none` refusing the drag. It is never
   * `move`: a file manager may delete the source after a move, and inserting
   * a path takes nothing away.
   */
  static #dropEffect(effectAllowed: string): "copy" | "link" | "none" {
    if (DragAndDropAddon.#COPY_EFFECTS.has(effectAllowed)) {
      return "copy";
    }
    return DragAndDropAddon.#LINK_EFFECTS.has(effectAllowed) ? "link" : "none";
  }

  /**
   * Returns the string a data transfer has for a type, which is readable only
   * while the drop is dispatched; `null` if the drag does not have that type.
   */
  static #data(dataTransfer: DataTransfer | null, type: string): string | null {
    return dataTransfer !== null && dataTransfer.types.includes(type)
      ? dataTransfer.getData(type)
      : null;
  }

  /** Narrows to a path that names something: a string that is not empty. */
  static #pathOrNull(path: unknown): string | null {
    return typeof path === "string" && path !== "" ? path : null;
  }

  /**
   * Tells whether data the terminal sends to its program is a report of the
   * terminal itself. It is data like what is typed, by the one event the
   * terminal has for both, but nothing the user typed: a shell asks the
   * terminal as it starts and a full-screen program all the time, and after
   * a drop the pointer is over the terminal, where each move of it is told
   * to a program that follows it.
   */
  static #isReport(data: string): boolean {
    const escape = DragAndDropAddon.#ESCAPE;
    if (!data.startsWith(escape)) {
      return false;
    }
    const report = data.slice(escape.length);
    return (
      DragAndDropAddon.#REPORT_SEQUENCE.test(report) ||
      (DragAndDropAddon.#REPORT_STRING.test(report) &&
        report.endsWith(`${escape}\\`))
    );
  }

  /**
   * Tells whether data the terminal sends to its program is a key that types
   * nothing, in the input mode of the Windows console: one record, or two for
   * a character beyond 16 bits. Releasing a key types nothing, as releasing
   * Shift or Control after a drag does, and neither does pressing a modifier
   * by itself, for which xterm.js sends nothing outside that mode. Neither
   * does pressing Caps Lock, Num Lock, Scroll Lock or the menu key by itself.
   * `CustomKeyEventHandlerAddon` writes these records itself, so xterm.js
   * tells no key for them, nor for the records of a key that types.
   */
  static #isUntypedWin32Key(data: string): boolean {
    const [before, ...records] = data.split(DragAndDropAddon.#ESCAPE);
    return (
      before === "" &&
      records.length > 0 &&
      records.every((record) =>
        DragAndDropAddon.#WIN32_UNTYPED_KEY.test(record),
      )
    );
  }

  public activate(terminal: Terminal): void {
    if (this.#disposed) {
      // Nothing would remove listeners added now.
      return;
    }
    // A second activation replaces the first, whose listeners would go on
    // pasting into the terminal they were added for.
    this.#removeListeners();
    const activation = ++this.#activation,
      { element } = this,
      over = (event: DragEvent): void => {
        this.#over(event);
      },
      leave = (event: DragEvent): void => {
        this.#leave(event);
      },
      drop = (event: DragEvent): void => {
        this.#drop(terminal, activation, event);
      },
      input = terminal.onData((data) => {
        if (
          !this.#pasting &&
          !DragAndDropAddon.#isReport(data) &&
          !DragAndDropAddon.#isUntypedWin32Key(data)
        ) {
          ++this.#input;
        }
      }),
      // A key is input whatever it sends, and the terminal tells each one
      // that sends something before it sends it: the bytes of a report
      // (see `#REPORT_SEQUENCE`) are then no report.
      key = terminal.onKey(() => {
        ++this.#input;
      });
    // The listeners are added in `activate` itself, with nothing awaited
    // before them: the terminal takes drags from the moment it shows. A drop
    // that comes before its program does is held (see `#program`).
    this.#disposer.push(
      () => {
        input.dispose();
      },
      () => {
        key.dispose();
      },
      () => {
        element.removeEventListener("dragenter", over);
      },
      () => {
        element.removeEventListener("dragover", over);
      },
      () => {
        element.removeEventListener("dragleave", leave);
      },
      () => {
        element.removeEventListener("drop", drop);
      },
    );
    element.addEventListener("drop", drop);
    element.addEventListener("dragleave", leave);
    element.addEventListener("dragover", over);
    element.addEventListener("dragenter", over);
  }

  public dispose(): void {
    this.#disposed = true;
    ++this.#activation;
    this.#removeListeners();
  }

  #removeListeners(): void {
    this.#disposer.call();
    // Emptied, so that listeners are not removed again at the next call.
    this.#disposer.length = 0;
  }

  /**
   * Tells whether a drop of that activation still has its terminal: neither
   * `activate()` nor `dispose()` has run since. Asked again wherever the
   * answer can have changed: a paste may dispose the addon.
   */
  #isCurrent(activation: number): boolean {
    return activation === this.#activation;
  }

  /**
   * Handles `dragenter` and `dragover`: accepting the drag there is what makes
   * the terminal a drop target. The event keeps propagating in every case,
   * because Obsidian moves its drag ghost from window-level `dragover`
   * listeners.
   */
  #over(event: DragEvent): void {
    if (this.#attached === null) {
      // Asked ahead of the drop, which then finds the answer of a terminal
      // that has its program (see `#program`).
      void this.#program();
    }
    if (event.defaultPrevented) {
      // Another handler has answered this drag.
      return;
    }
    const { dataTransfer } = event,
      draggable = this.#draggable(),
      kind = DragAndDropAddon.#kind(event, draggable);
    if (kind === null) {
      // Untouched, so that a tab can still be docked over the terminal.
      return;
    }
    // A vault drag without a path to insert (heading, unresolved link,
    // bookmark group...) is refused like a source that only allows a move.
    // So is one with no path that can be written for the shell (a name with
    // a tab or a newline): the cursor must not promise an insertion that the
    // drop then declines with a notice.
    const effect =
      kind === "vault" && !this.#insertsVaultPath(draggable)
        ? "none"
        : DragAndDropAddon.#dropEffect(
            dataTransfer?.effectAllowed ?? "uninitialized",
          );
    // Refusing prevents the default as well: Obsidian's own handlers on the
    // view skip a prevented event, and would otherwise open the dragged file
    // in this tab when Shift (macOS) or Alt is held, replacing the terminal.
    event.preventDefault();
    if (dataTransfer) {
      dataTransfer.dropEffect = effect;
    }
    if (kind === "vault") {
      // A refused drag loses the label an earlier `dragover` gave it.
      this.#labelDragGhost(effect !== "none");
    }
  }

  /**
   * Handles `dragleave`: a vault drag that leaves the terminal loses the
   * label of its drag ghost. Obsidian does not clear the label in a pop-out
   * window, where it would stay on the ghost wherever the drag goes next.
   */
  #leave(event: DragEvent): void {
    const { relatedTarget } = event;
    if (
      instanceOf(relatedTarget, Node) &&
      this.element.contains(relatedTarget)
    ) {
      // The drag only moved from one part of the terminal to another.
      return;
    }
    if (isNonNil(this.#draggable())) {
      this.#labelDragGhost(false);
    }
  }

  #drop(terminal: Terminal, activation: number, event: DragEvent): void {
    if (event.defaultPrevented) {
      // Another handler took the drop.
      return;
    }
    const { dataTransfer } = event,
      // Obsidian clears the draggable in a timer right after the drop, and
      // the strings of a data transfer are readable only while the drop is
      // dispatched, so everything is read here, before anything is awaited.
      draggable = this.#draggable(),
      kind = DragAndDropAddon.#kind(event, draggable);
    if (kind === null) {
      // Left as it is: Obsidian docks a tab from window-level listeners.
      return;
    }
    // Keeps the browser from opening a dropped file or link, and Obsidian
    // from opening a vault file in this tab. The drop goes no further in any
    // case: the drag is the terminal's, also when it has no path to insert.
    event.preventDefault();
    event.stopPropagation();
    const drop: Drop = {
      activation,
      focused: this.element.ownerDocument.activeElement,
      input: this.#input,
      terminal,
    };
    if (kind === "vault") {
      // A vault drag never falls back on the other sources: what a browser
      // adds to it (the bitmap of a dragged image) is not what was dragged.
      const dropped = this.#vaultPaths(draggable);
      this.#afterEarlierDrops((held) => {
        this.#insert(drop, dropped, held);
      });
      return;
    }
    const files = Array.from(dataTransfer?.files ?? []),
      vscodeUriList =
        DragAndDropAddon.#data(
          dataTransfer,
          DragAndDropAddon.#VSCODE_URI_LIST,
        ) ?? "",
      uriList =
        DragAndDropAddon.#data(dataTransfer, DragAndDropAddon.#URI_LIST) ?? "";
    this.#afterEarlierDrops(async (held) => {
      if (!this.#isCurrent(activation)) {
        // Nothing is looked up for a terminal that is replaced or gone.
        return;
      }
      this.#insert(
        drop,
        await this.#externalPaths(files, vscodeUriList, uriList, activation),
        held,
      );
    });
  }

  /**
   * Runs the rest of a drop once the drops before it are done, so that paths
   * reach the terminal in the order they were dropped: without this, a vault
   * drop would paste ahead of an earlier URI list still looked up on disk.
   *
   * @param rest - is told whether the drop was held for the program of the
   * terminal (see `#program`), and is not called if the terminal got none.
   */
  #afterEarlierDrops(rest: (held: boolean) => AsyncOrSync<void>): void {
    // Asked now, at the drop: by the time the drops before it are done, the
    // program may be there that this drop came too early for.
    const program = this.#program();
    this.#drops = this.#drops
      .then(async () => {
        const state = await program;
        if (state !== "none") {
          await rest(state === "late");
        }
      })
      .catch((error: unknown) => {
        // Logged here, so that a drop that fails does not stop the next ones.
        activeSelf(this.element).console.error(error);
      });
  }

  /**
   * Waits until the terminal has its program. The terminal shows before its
   * program has started, with the history it had, and what is pasted in
   * between reaches no program: the terminal keeps none of it.
   *
   * @returns `there` if the terminal has said that it has its program by the
   * time this is called, and `late` if it says so later: a drop that was
   * held for it is pasted the moment the program is there, before a shell
   * has set up its line editor (see `ttyLineByteLimit`). `none` if it got
   * none: the drop is then discarded without a word, as the view has said
   * that the program did not start, or the terminal was closed.
   */
  async #program(): Promise<"late" | "none" | "there"> {
    const { attached } = this;
    if (attached === null) {
      // Nothing to ask: the terminal has its program from the start.
      this.#attached = true;
      return "there";
    }
    // Read before the terminal is asked: what counts is whether it had its
    // program when this was called, not how soon after it got one, and a
    // promise does not tell whether it is settled. So only an answer that
    // has come before tells that the program is there: to the drag that is
    // now dropped, or to a drop before it. Without one the terminal is taken
    // to have no program yet.
    const there = this.#attached ?? false;
    this.#attached = there;
    try {
      await attached();
    } catch {
      return "none";
    }
    this.#attached = true;
    return there ? "there" : "late";
  }

  /**
   * Pastes the dropped paths, and says so when some or all of the dropped
   * items could not become one.
   *
   * @param held - whether the drop was held for the program of the terminal.
   */
  #insert(drop: Drop, dropped: DroppedPaths, held: boolean): void {
    const { activation, focused, input, terminal } = drop;
    if (!this.#isCurrent(activation)) {
      // The terminal was replaced or went away while the drop waited.
      return;
    }
    if (dropped.paths.length === 0) {
      this.#notice("notices.drop-no-paths");
      return;
    }
    if (input !== this.#input) {
      // The user typed while the drop waited for its paths or for the drops
      // before it. After Enter the paths would go to whatever runs by now.
      this.#notice("notices.drop-typed-while-waiting");
      return;
    }
    const platform = deopaque(Platform.CURRENT),
      { texts, skipped } = formatDroppedPaths(
        dropped.paths,
        ...this.#writing(platform, held),
      );
    if (held) {
      this.#heldBytes += new TextEncoder().encode(texts.join("")).length;
    }
    // One paste for all the paths, but one per path on Windows. One paste is
    // how Claude Code reads several escaped paths, and a shell reads it in
    // one go. Quoted, as most shells on Windows need them, Claude Code reads
    // them only when each is its own paste.
    for (const paste of droppedPathPastes(texts, platform)) {
      // Asked again each time: what a paste sets off may dispose the addon.
      if (!this.#isCurrent(activation)) {
        return;
      }
      this.#paste(terminal, paste);
    }
    if (!this.#isCurrent(activation)) {
      return;
    }
    // Not when the focus has moved since the drop: a drop that was slow to
    // look up must not take it back from where the user went on to work.
    if (
      texts.length > 0 &&
      this.element.ownerDocument.activeElement === focused
    ) {
      terminal.focus();
    }
    // Also when no path could be written for the shell: the dropped items
    // had paths then, and the other notice says that none was found.
    if (dropped.skipped + skipped > 0) {
      this.#notice("notices.drop-skipped-paths");
    }
  }

  /**
   * Pastes a text. The terminal sends it to its program as data, like what
   * is typed, so it is marked as not being input of the user.
   */
  #paste(terminal: Terminal, text: string): void {
    this.#pasting = true;
    try {
      terminal.paste(text);
    } finally {
      this.#pasting = false;
    }
  }

  /**
   * Tells whether a drop of a vault drag inserts a path: whether the drag
   * carries a file that the vault knows, at a path the shell of the terminal
   * has a way to write, and whether that path fits what one drop may paste.
   * It stops at the first such file, as it is asked at every `dragover` and
   * a drag can carry a thousand files.
   */
  #insertsVaultPath(draggable: unknown): boolean {
    const { vault } = this.context.app,
      { adapter } = vault;
    if (!(adapter instanceof FileSystemAdapter)) {
      return false;
    }
    const writing = this.#writing(deopaque(Platform.CURRENT));
    for (const path of vaultDragPaths(draggable)) {
      if (vault.getAbstractFileByPath(path) !== null) {
        const fullPath = adapter.getFullPath(path);
        if (formatDroppedPath(fullPath, ...writing) !== null) {
          // The first path the drop writes. A drop stops at the first path
          // that does not fit: if it is this one, nothing is pasted.
          return formatDroppedPaths([fullPath], ...writing).texts.length > 0;
        }
      }
    }
    return false;
  }

  /**
   * Tells how a path is written for what the terminal runs: the grammar its
   * program reads, and what the profile says beyond that.
   *
   * @param held - whether the paths are of a drop that was held for the
   * program: no shell has a line editor yet when they are pasted.
   */
  #writing(
    platform: Platform.All,
    held = false,
  ): readonly [ShellGrammar, DroppedPathOptions] {
    const { profile } = this;
    if (profile?.type === "developerConsole") {
      return ["javascript", {}];
    }
    // Only an integrated profile names the program in the terminal.
    const [executable, args] =
      profile?.type === "integrated"
        ? [profile.executable, profile.args]
        : ["", []];
    return [
      shellGrammar(executable, platform),
      {
        distribution: wslDistribution(args),
        maxBytes: held
          ? this.#heldBytesLeft(platform)
          : lineByteLimit(executable, platform),
      },
    ];
  }

  /**
   * Tells how many bytes a drop that was held for the program may paste:
   * what the drops held before it have left of a line of the terminal
   * driver (see `ttyLineByteLimit`). `null` for no limit.
   */
  #heldBytesLeft(platform: Platform.All): number | null {
    const line = ttyLineByteLimit(platform);
    return line === null ? null : Math.max(line - this.#heldBytes, 0);
  }

  #notice(
    key:
      | "notices.drop-no-paths"
      | "notices.drop-skipped-paths"
      | "notices.drop-typed-while-waiting",
  ): void {
    const {
      context,
      context: { language, settings },
    } = this;
    notice2(() => language.value.t(key), settings.value.noticeTimeout, context);
  }

  /**
   * Returns the paths of a drag from outside the vault. The first source that
   * names a path wins, and the sources are never merged: a drag that carries
   * several describes the same items in each.
   */
  async #externalPaths(
    files: readonly File[],
    vscodeUriList: string,
    uriList: string,
    activation: number,
  ): Promise<DroppedPaths> {
    const native = await this.#nativePaths(files);
    if (native.paths.length > 0) {
      return native;
    }
    // An image dragged out of a web page, or out of a note in a pop-out
    // window, comes as a bitmap without a path, next to the URI it is served
    // from. VS Code gives no files at all.
    const options = {
        platform: deopaque(Platform.CURRENT),
        resourcePrefix: ObsidianPlatform.resourcePathPrefix,
      },
      // VS Code percent-encodes a `#` in a name, and adds the place of a
      // search match as a fragment, which is not part of the path.
      vscode = uriListPaths(vscodeUriList, { ...options, fragments: true });
    return this.#onDisk(
      vscode.paths.length > 0
        ? vscode
        : uriListPaths(uriList, { ...options, fragments: false }),
      activation,
    );
  }

  /**
   * Returns the paths of files dragged in from the system (Finder, Explorer,
   * Files...). They are not checked: the system handed them over, and a
   * `stat` on a slow network volume must not hold up a drop.
   */
  async #nativePaths(files: readonly File[]): Promise<DroppedPaths> {
    let webUtils: (typeof import("electron"))["webUtils"] = void 0;
    try {
      ({ webUtils } = await electron);
    } catch (error) {
      // Expected outside Electron; `File.path` is used if available.
      /* @__PURE__ */ activeSelf(this.element).console.debug(error);
    }
    const paths = files
      .map((file) => this.#nativePath(file, webUtils))
      .filter(isNonNil);
    return { paths, skipped: files.length - paths.length };
  }

  /**
   * Returns the path of a file from the system; `null` for a `File` that is
   * not a file on disk, such as an image dragged out of a web page. Whatever
   * a `File` throws stays here, so that the other dropped files keep theirs.
   */
  #nativePath(
    file: File,
    webUtils: (typeof import("electron"))["webUtils"],
  ): string | null {
    const { console } = activeSelf(this.element);
    // `webUtils.getPathForFile()` is in Electron 30 and later.
    if (webUtils) {
      try {
        const path = DragAndDropAddon.#pathOrNull(
          webUtils.getPathForFile(file),
        );
        if (path !== null) {
          return path;
        }
      } catch (error) {
        /* @__PURE__ */ console.warn(error);
      }
    }
    try {
      // eslint-disable-next-line eslint-comments/no-restricted-disable -- Need to suppress no-deprecated (see below)
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- Intentional fallback for Electron versions without `webUtils.getPathForFile`.
      return DragAndDropAddon.#pathOrNull(file.path);
    } catch (error) {
      // A getter that is being removed may throw instead of returning nothing.
      /* @__PURE__ */ console.debug(error);
      return null;
    }
  }

  /**
   * Leaves out the paths of a URI list that are not files or directories on
   * disk. Unlike files from the system, a URI list is text the drag source
   * chose, so nothing in it is pasted unverified. Network hosts are refused
   * by `uriListPaths`, before anything is looked up.
   *
   * The lookup is bounded, because a list can name a thousand paths, and a
   * path on a volume that does not answer would hold up this drop and the
   * ones after it: a few paths at a time, and one deadline for all of them.
   * A path without an answer by then counts as skipped, as does one whose
   * lookup could not start, the slots being held by lookups without answer.
   */
  async #onDisk(
    listed: DroppedPaths,
    activation: number,
  ): Promise<DroppedPaths> {
    const { paths, skipped } = listed;
    if (paths.length === 0) {
      return listed;
    }
    const found = new Set<number>(),
      // One iterator for all the loops below, so each path is taken once.
      entries = paths.entries();
    let expired = false,
      timer: number | undefined;
    // The timer is one of the main window, not of the window the terminal is
    // in: a terminal can be moved out of a pop-out window, which then closes,
    // and a closed window runs none of its timers. The deadline would never
    // come, and a lookup without answer would hold up every later drop.
    const deadline = new Promise<false>((resolve) => {
        timer = self.setTimeout(() => {
          expired = true;
          resolve(false);
        }, DragAndDropAddon.#LOOKUP_DEADLINE);
      }),
      // Nobody waits for an answer after the deadline, nor once the terminal
      // is replaced or gone.
      awaited = (): boolean => !expired && this.#isCurrent(activation),
      lookUp = async (): Promise<void> => {
        for (const [index, path] of entries) {
          if (!awaited()) {
            // No lookup starts for an answer nobody waits for.
            return;
          }
          // The deadline answers for a path that has no answer by then, and
          // the late answer is ignored.
          if (
            await Promise.race([
              this.#isOnDisk(path, deadline, awaited),
              deadline,
            ])
          ) {
            found.add(index);
          }
        }
      };
    // No more paths of one drop in line for a slot than there are slots, so
    // that a long list does not keep the drop on another terminal waiting.
    await Promise.all(
      Array.from({ length: Math.min(paths.length, LOOKUPS) }, lookUp),
    );
    // Every path has its answer, or the deadline has passed.
    self.clearTimeout(timer);
    const onDisk = paths.filter((_path, index) => found.has(index));
    return { paths: onDisk, skipped: skipped + paths.length - onDisk.length };
  }

  /**
   * Tells whether a path is a file or a directory on disk, once one of the
   * {@link LOOKUPS} slots is free to ask.
   *
   * @param path - absolute path.
   * @param deadline - settles when the drop stops waiting for a slot.
   * @param awaited - tells whether the drop still waits for the answer.
   * @returns `false` as well for a path that was not looked up.
   */
  async #isOnDisk(
    path: string,
    deadline: Promise<unknown>,
    awaited: () => boolean,
  ): Promise<boolean> {
    const release = await acquireLookup(deadline);
    if (release === null) {
      return false;
    }
    if (!awaited()) {
      // The slot came free as the drop gave up.
      release();
      return false;
    }
    // Returned, not awaited: this call is then done, and what waits for the
    // `stat` holds nothing of this addon (see `statOnDisk`).
    return statOnDisk(path, release);
  }

  /**
   * Returns Obsidian's drag manager, which is not part of its API; `null`
   * without one, and vault drags are then ignored (other drops still work).
   */
  #dragManager(): object | null {
    const { app } = this.context;
    if (!("dragManager" in app)) {
      return null;
    }
    const { dragManager } = app;
    return typeof dragManager === "object" ? dragManager : null;
  }

  /**
   * Returns what is being dragged out of the vault (file explorer, search,
   * backlinks, bookmarks, links...); `null` or `undefined` outside such a drag.
   */
  #draggable(): unknown {
    const dragManager = this.#dragManager();
    return dragManager !== null && "draggable" in dragManager
      ? dragManager.draggable
      : null;
  }

  /**
   * Shows what a drop will do next to Obsidian's drag ghost, as Obsidian's own
   * drop targets do, or takes that label off again. Obsidian clears the label
   * before every `dragover`, but only in its main window.
   *
   * @param insertable - whether a drop here inserts a path.
   */
  #labelDragGhost(insertable: boolean): void {
    const dragManager = this.#dragManager();
    if (dragManager === null || !("setAction" in dragManager)) {
      return;
    }
    const { setAction } = dragManager;
    if (typeof setAction !== "function") {
      return;
    }
    const label = insertable
      ? this.context.language.value.t("components.terminal.drag-insert-path")
      : null;
    try {
      Reflect.apply(setAction, dragManager, [label]);
    } catch (error) {
      // The label is a nicety of a private API: the drag goes on without it.
      /* @__PURE__ */ activeSelf(this.element).console.debug(error);
    }
  }

  /**
   * Returns the absolute paths of the vault files and folders in a vault
   * drag. A path the vault does not know (a file deleted during the drag)
   * counts as skipped, as does what the drag carries besides files (a group
   * among bookmarks), and a vault that is not on the file system has none.
   */
  #vaultPaths(draggable: unknown): DroppedPaths {
    const { vault } = this.context.app,
      { adapter } = vault,
      dragged = vaultDragPaths(draggable),
      entries = dragged.length + vaultDragSkipped(draggable);
    if (!(adapter instanceof FileSystemAdapter)) {
      return { paths: [], skipped: entries };
    }
    const paths = dragged
      .filter((path) => vault.getAbstractFileByPath(path) !== null)
      .map((path) => adapter.getFullPath(path));
    return { paths, skipped: entries - paths.length };
  }
}

export namespace FollowThemeAddon {
  export interface Options {
    /**
     * Whether the addon should apply changes.
     * Default: always true
     */
    readonly enabled?: () => boolean;

    /**
     * When set, this variable is used as the background. Default: the
     * background of the pane the terminal sits in, falling back to
     * `--background-primary`.
     */
    readonly bgVar?: string;

    /**
     * CSS custom properties to read. If a value is itself another var(), we
     * resolve it by delegating to the browser.
     */
    readonly fgVar?: string; // Default: --text-normal
    readonly accentVar?: string; // Default: --interactive-accent

    /**
     * Selection overlay alpha. 0..1
     * Default: 0.3
     */
    readonly selectionAlpha?: number;

    /**
     * Min contrast for cursor vs background. If accent cannot reach this,
     * fall back to the best of white/black/foreground.
     * Default: 3
     */
    readonly minCursorContrast?: number;
  }

  export interface RGBA {
    readonly red: number;
    readonly green: number;
    readonly blue: number;
    readonly alpha: number;
  }
}
export class FollowThemeAddon implements ITerminalAddon {
  // -------------------------------------------------------------------------
  // Constants (removed magic numbers) — kept as private static class fields
  // -------------------------------------------------------------------------

  // CSS variable defaults
  static readonly #DEFAULT_BG_VAR = "--background-primary";
  static readonly #DEFAULT_FG_VAR = "--text-normal";
  static readonly #DEFAULT_ACCENT_VAR = "--interactive-accent";

  // Color constants
  static readonly #COLOR_ALPHA_OPAQUE = 1;
  static readonly #COLOR_ALPHA_MIN = 0;
  static readonly #COLOR_ALPHA_MAX = 1;

  // Computed `background-color` values of an element that paints nothing
  static readonly #UNPAINTED_BACKGROUNDS: ReadonlySet<string> = new Set([
    "",
    "transparent",
    "rgba(0, 0, 0, 0)",
  ]);

  // A computed sRGB colour as Chromium serialises it
  static readonly #COMPUTED_RGB_REGEX =
    /^(?<fn>rgba?)\((?<red>\d+(?:\.\d+)?), (?<green>\d+(?:\.\d+)?), (?<blue>\d+(?:\.\d+)?)(?:, (?<alpha>\d+(?:\.\d+)?))?\)$/u;

  static readonly #COLOR_CHANNEL_MAX = 255;

  static readonly #COLOR_BLACK: FollowThemeAddon.RGBA = {
    alpha: 1,
    blue: 0,
    green: 0,
    red: 0,
  };

  static readonly #COLOR_WHITE: FollowThemeAddon.RGBA = {
    alpha: 1,
    blue: 255,
    green: 255,
    red: 255,
  };

  // Selection alpha default
  static readonly #DEFAULT_SELECTION_ALPHA = 0.3;

  // Cursor contrast default (WCAG-ish practical threshold)
  static readonly #DEFAULT_MIN_CURSOR_CONTRAST = 3;

  // WCAG relative luminance constants (sRGB -> linear)
  static readonly #SRGB_THRESHOLD = 0.03928;
  static readonly #SRGB_DIVISOR = 12.92;
  static readonly #SRGB_A = 0.055;
  static readonly #SRGB_GAMMA = 2.4;
  static readonly #SRGB_FACTOR = 1.055;

  // WCAG luminance coefficients
  static readonly #LUM_COEFF_R = 0.2126;
  static readonly #LUM_COEFF_G = 0.7152;
  static readonly #LUM_COEFF_B = 0.0722;

  // WCAG contrast epsilon
  static readonly #CONTRAST_EPSILON = 0.05;

  // Number formatting for rgba alpha output
  static readonly #RGBA_ALPHA_DECIMALS = 3;

  // -------------------------------------------------------------------------
  // Instance fields
  // -------------------------------------------------------------------------

  readonly #disposer = new Functions({ async: false, settled: true });
  #lastThemeKey = "";
  // The resolved background the theme in effect was derived from
  #lastBackground: string | null = null;
  #terminal: Terminal | null = null;

  public constructor(
    protected readonly context: PluginContext,
    protected readonly element: HTMLElement,
    protected readonly opts: FollowThemeAddon.Options = {},
  ) {}

  // -------------------------------------------------------------------------
  // Static methods (declared before private instance methods)
  // -------------------------------------------------------------------------

  /**
   * Resolves a CSS custom property to its final computed color string,
   * even if it is defined via nested var() indirections.
   */
  static #resolveCssColor(
    varName: string,
    attachTo: HTMLElement,
  ): string | null {
    const doc = attachTo.ownerDocument,
      view = doc.defaultView,
      computed = view?.getComputedStyle(attachTo),
      raw = computed?.getPropertyValue(varName) ?? "";

    // Explicitly check for non-empty string and no var() indirection
    if (raw !== "" && !raw.includes("var(")) {
      return raw;
    }

    // Robust path: let the browser resolve var(...) into a concrete color
    const probe = createDetachedElement(doc, "div");
    probe.classList.add(DOMClasses2.COLOR_PROBE);
    probe.style.backgroundColor = `var(${varName})`;
    const resolved = ((): string => {
      attachTo.appendChild(probe);
      try {
        return view?.getComputedStyle(probe).backgroundColor ?? "";
      } finally {
        probe.remove();
      }
    })();

    return resolved === "" ? null : resolved;
  }

  /**
   * Parses `rgb(r, g, b)` / `rgba(r, g, b, a)` exactly as a computed sRGB
   * colour is serialised, without touching the DOM. Any other syntax, or a
   * number out of range, gives `null`.
   */
  static #parseComputedRgb(raw: string): FollowThemeAddon.RGBA | null {
    const groups = FollowThemeAddon.#COMPUTED_RGB_REGEX.exec(raw)?.groups;
    if (groups === undefined) {
      return null;
    }
    const alphaText = groups["alpha"],
      color: FollowThemeAddon.RGBA = {
        alpha:
          alphaText === undefined
            ? FollowThemeAddon.#COLOR_ALPHA_OPAQUE
            : Number(alphaText),
        blue: Number(groups["blue"]),
        green: Number(groups["green"]),
        red: Number(groups["red"]),
      };
    if (
      (groups["fn"] === "rgba") !== (alphaText !== undefined) ||
      color.alpha > FollowThemeAddon.#COLOR_ALPHA_MAX ||
      [color.red, color.green, color.blue].some(
        (channel) => channel > FollowThemeAddon.#COLOR_CHANNEL_MAX,
      )
    ) {
      return null;
    }
    return color;
  }

  static #toCss(color: FollowThemeAddon.RGBA): string {
    const red = Math.round(color.red),
      green = Math.round(color.green),
      blue = Math.round(color.blue);

    if (color.alpha === FollowThemeAddon.#COLOR_ALPHA_OPAQUE) {
      return `rgb(${String(red)}, ${String(green)}, ${String(blue)})`;
    }

    const alpha = Number(
      color.alpha.toFixed(FollowThemeAddon.#RGBA_ALPHA_DECIMALS),
    );

    return `rgba(${String(red)}, ${String(green)}, ${String(blue)}, ${String(alpha)})`;
  }

  /** WCAG relative luminance of sRGB color */
  static #lum(color: FollowThemeAddon.RGBA): number {
    const toLin = (chan: number): number => {
        const normalized = chan / 255;
        return normalized <= FollowThemeAddon.#SRGB_THRESHOLD
          ? normalized / FollowThemeAddon.#SRGB_DIVISOR
          : ((normalized + FollowThemeAddon.#SRGB_A) /
              FollowThemeAddon.#SRGB_FACTOR) **
              FollowThemeAddon.#SRGB_GAMMA;
      },
      redLin = toLin(color.red),
      greenLin = toLin(color.green),
      blueLin = toLin(color.blue);

    return (
      FollowThemeAddon.#LUM_COEFF_R * redLin +
      FollowThemeAddon.#LUM_COEFF_G * greenLin +
      FollowThemeAddon.#LUM_COEFF_B * blueLin
    );
  }

  /** Contrast ratio per WCAG between two colors */
  static #contrast(
    colorA: FollowThemeAddon.RGBA,
    colorB: FollowThemeAddon.RGBA,
  ): number {
    const lumA = FollowThemeAddon.#lum(colorA),
      lumB = FollowThemeAddon.#lum(colorB),
      [hi, lo] = lumA >= lumB ? [lumA, lumB] : [lumB, lumA];
    return (
      (hi + FollowThemeAddon.#CONTRAST_EPSILON) /
      (lo + FollowThemeAddon.#CONTRAST_EPSILON)
    );
  }

  /** Alpha blend: result = (1 - alpha) * base + alpha * top */
  static #mix(
    top: FollowThemeAddon.RGBA,
    base: FollowThemeAddon.RGBA,
    alpha: number,
  ): FollowThemeAddon.RGBA {
    const clamped = Math.min(
      FollowThemeAddon.#COLOR_ALPHA_MAX,
      Math.max(FollowThemeAddon.#COLOR_ALPHA_MIN, alpha),
    );

    return {
      alpha: FollowThemeAddon.#COLOR_ALPHA_OPAQUE, // Selection is opaque
      blue: base.blue * (1 - clamped) + top.blue * clamped,
      green: base.green * (1 - clamped) + top.green * clamped,
      red: base.red * (1 - clamped) + top.red * clamped,
    };
  }

  /** Pick color with highest contrast vs bg */
  static #bestOf(
    candidates: readonly FollowThemeAddon.RGBA[],
    bg: FollowThemeAddon.RGBA,
  ): FollowThemeAddon.RGBA {
    return candidates.reduce((best, current) => {
      const bestC = FollowThemeAddon.#contrast(best, bg),
        curC = FollowThemeAddon.#contrast(current, bg);
      return curC > bestC ? current : best;
    });
  }

  /** First candidate that meets min contrast, else null */
  static #bestMeetingContrast(
    candidates: FollowThemeAddon.RGBA[],
    bg: FollowThemeAddon.RGBA,
    min: number,
  ): FollowThemeAddon.RGBA | null {
    for (const color of candidates) {
      if (FollowThemeAddon.#contrast(color, bg) >= min) {
        return color;
      }
    }
    return null;
  }

  static #themeKey(theme: ITheme): string {
    return JSON.stringify({
      background: theme.background ?? null,
      cursor: theme.cursor ?? null,
      foreground: theme.foreground ?? null,
      selectionBackground: theme.selectionBackground ?? null,
    });
  }

  // -------------------------------------------------------------------------
  // Public members BEFORE private instance members (member-ordering)
  // -------------------------------------------------------------------------

  public activate(terminal: Terminal): void {
    this.#terminal = terminal;
    this.#update();

    const {
        app,
        app: { workspace },
      } = this.context,
      // Arrow closure captures the addon's `this` lexically so that
      // the patched function (where `this` is the app) can still reach
      // the private #update method without aliasing `this`.
      doUpdate = (): void => {
        this.#update();
      },
      // After Obsidian changes the styles of its main window
      doFollow = (): void => {
        this.#updateOnceRelayed();
      },
      // Keep in sync with app CSS/theme changes (`css-change`, no throttling),
      // with tabs moving between panes (`layout-change`), which can put the
      // terminal on another background, and with moves to another window.
      // Obsidian runs `onWindowMigrated` on an animation that `app.css`
      // defines, so the new window's styles have applied by then.
      // Obsidian already takes care of system-level theme changes
      cssRef = workspace.on("css-change", doFollow),
      layoutRef = workspace.on("layout-change", () => {
        this.#updateIfMoved();
      }),
      unfollow = this.element.onWindowMigrated(doUpdate);
    this.#disposer.push(() => {
      workspace.offref(cssRef);
      workspace.offref(layoutRef);
      unfollow();
    });

    revealPrivateFilter<[$App]>()(
      this.context,
      [app],
      (app2) => {
        // Patch app.setAccentColor to invoke #update after it runs
        const unpatchSetAccent = around(app2, {
          setAccentColor(next) {
            return function patched(
              this: typeof app,
              ...args: Parameters<typeof next>
            ): ReturnType<typeof next> {
              next.apply(this, args);
              doFollow();
            };
          },
        });
        this.#disposer.push(unpatchSetAccent);
      },
      noop,
    );
  }

  public refresh(force = false): void {
    if (force) {
      this.#lastThemeKey = "";
      this.#lastBackground = null;
    }
    this.#update();
  }

  public dispose(): void {
    this.#disposer.call();
    this.#terminal = null;
  }

  // -------------------------------------------------------------------------
  // Private instance methods (after public members)
  // -------------------------------------------------------------------------

  /**
   * The terminal to theme, or `null` before activation, after disposal and
   * while the addon is not enabled.
   */
  #target(): Terminal | null {
    const terminal = this.#terminal;
    // When provided, only apply if enabled() returns true
    if (
      terminal === null ||
      (typeof this.opts.enabled === "function" && !this.opts.enabled())
    ) {
      return null;
    }
    return terminal;
  }

  /**
   * Derives the theme and writes it when it changed. `background` is the
   * resolved background, when the caller has resolved it already.
   */
  #update(background?: string): void {
    const terminal = this.#target();
    if (terminal === null) {
      return;
    }

    const resolved = background ?? this.#resolveBackground(),
      next = this.#computeTheme(resolved);
    if (next === null) {
      return;
    }
    // Only a background that a theme was derived from counts as applied
    this.#lastBackground = resolved;

    // No-op if unchanged
    const key = FollowThemeAddon.#themeKey(next);
    if (key === this.#lastThemeKey) {
      return;
    }
    this.#lastThemeKey = key;

    // Ensure a new object so the terminal notices the change
    terminal.options.theme = {
      ...(terminal.options.theme ?? {}),
      background: next.background,
      cursor: next.cursor,
      foreground: next.foreground,
      selectionBackground: next.selectionBackground,
    };
  }

  /**
   * After Obsidian changes the styles of its main window (theme classes and
   * variables on `body`, the theme's and snippets' `<style>` elements):
   * derives the theme once the terminal's window has the change.
   *
   * Obsidian makes the change in the main window and fires `css-change` (or
   * returns from `setAccentColor`) at once. A pop-out window gets the change
   * a microtask later, from a `MutationObserver` that Obsidian keeps for it,
   * so its styles still hold the old values while the event runs. The
   * observer's callback is queued by the change itself, before the event
   * fires, so a microtask queued here runs after it, and before the next
   * frame.
   */
  #updateOnceRelayed(): void {
    // The main window, which the plugin runs in, has the change already.
    if (this.element.ownerDocument.defaultView === window) {
      this.#update();
      return;
    }
    queueMicrotask(() => {
      this.#update();
    });
  }

  /**
   * On a layout change, which can move the terminal to a pane of another
   * background and changes nothing else of the theme: resolves the
   * background alone, and derives the rest only when the background differs
   * from the one the theme in effect was derived from.
   */
  #updateIfMoved(): void {
    if (this.#target() === null) {
      return;
    }
    const background = this.#resolveBackground();
    if (background !== this.#lastBackground) {
      this.#update(background);
    }
  }

  /**
   * Derive an xterm theme from the host: the background from `bgStr`, as
   * {@link #resolveBackground} gives it, and foreground and accent from CSS
   * variables on `body`. Returns `null` if nothing useful is computed: no
   * background, or a transparent one because the background variable is
   * unset on `body`, which is a window whose stylesheets have not loaded
   * yet. A theme that sets the variable to a transparent colour is written.
   */
  #computeTheme(bgStr: string): {
    readonly background: string;
    readonly cursor: string;
    readonly foreground: string;
    readonly selectionBackground: string;
  } | null {
    const doc = this.element.ownerDocument,
      { defaultView: view, body } = doc;

    if (view === null) {
      return null;
    }

    const fgVar = this.opts.fgVar ?? FollowThemeAddon.#DEFAULT_FG_VAR,
      accentVar = this.opts.accentVar ?? FollowThemeAddon.#DEFAULT_ACCENT_VAR,
      // Resolve CSS variables to final, computed css color strings
      fgVarStr = FollowThemeAddon.#resolveCssColor(fgVar, body)?.trim() ?? "",
      accentStr =
        FollowThemeAddon.#resolveCssColor(accentVar, body)?.trim() ?? "",
      computedBodyColor = view.getComputedStyle(body).color,
      bg = this.#toRGBA(bgStr);
    if (bg === null) {
      // Cannot theme without background
      return null;
    }
    if (
      bg.alpha <= FollowThemeAddon.#COLOR_ALPHA_MIN &&
      view
        .getComputedStyle(body)
        .getPropertyValue(this.opts.bgVar ?? FollowThemeAddon.#DEFAULT_BG_VAR)
        .trim() === ""
    ) {
      // Transparent only because the background variable is unset: the
      // window's stylesheets have not loaded (a `layout-change` in a pop-out
      // window just opened), even if a theme's `<style>` already set the
      // foreground. Written, it would leave the terminal see-through.
      return null;
    }

    const explicitFg =
        this.#toRGBA(fgVarStr) ?? this.#toRGBA(computedBodyColor),
      autoFg = FollowThemeAddon.#bestOf(
        [FollowThemeAddon.#COLOR_BLACK, FollowThemeAddon.#COLOR_WHITE],
        bg,
      ),
      fg = explicitFg ?? autoFg,
      // Cursor: try accent first but ensure minimum contrast
      minCursorContrast =
        this.opts.minCursorContrast ??
        FollowThemeAddon.#DEFAULT_MIN_CURSOR_CONTRAST,
      cursorCandidates = [
        this.#toRGBA(accentStr),
        fg,
        FollowThemeAddon.#COLOR_BLACK,
        FollowThemeAddon.#COLOR_WHITE,
      ].filter(isNonNil),
      cursor =
        FollowThemeAddon.#bestMeetingContrast(
          cursorCandidates,
          bg,
          minCursorContrast,
        ) ?? FollowThemeAddon.#bestOf(cursorCandidates, bg),
      // Selection: overlay high-contrast color over background
      alpha = Math.min(
        1,
        Math.max(
          0,
          this.opts.selectionAlpha ?? FollowThemeAddon.#DEFAULT_SELECTION_ALPHA,
        ),
      ),
      overlayBase = FollowThemeAddon.#bestOf(
        [FollowThemeAddon.#COLOR_BLACK, FollowThemeAddon.#COLOR_WHITE],
        bg,
      ),
      selection = FollowThemeAddon.#mix(overlayBase, bg, alpha);

    return {
      background: FollowThemeAddon.#toCss(bg),
      cursor: FollowThemeAddon.#toCss(cursor),
      foreground: FollowThemeAddon.#toCss(fg),
      selectionBackground: FollowThemeAddon.#toCss(selection),
    };
  }

  /**
   * The background the terminal is painted on. Obsidian paints panes by
   * class (sidebars with `--background-secondary`) without remapping
   * `--background-primary` inside them, so the painted colour is read.
   *
   * Walks from the terminal's element up to `<html>`, reading the computed
   * `background-color` of each element. Elements that paint nothing are
   * skipped; translucent ones are kept and blended, from the base outward,
   * over the first opaque one. The result is that opaque colour, which is
   * what the user sees behind the terminal while xterm drops the alpha.
   * Computed `rgb(…)` / `rgba(…)` values are parsed as they are, without
   * adding an element to the document; any other syntax goes through the
   * browser.
   *
   * Falls back to `bgVar` (default `--background-primary`) resolved on
   * `body`, as before and passed on verbatim, when the caller names a
   * variable, when nothing behind the terminal is opaque, when a colour on
   * the way cannot be parsed (it may be opaque, so it is not skipped), when
   * the element is not in a window, or when the walk meets a translucent pane
   * while the terminal allows transparency (a see-through terminal stays
   * see-through). A transparent colour in a syntax that cannot be parsed
   * (`color(srgb … / 0)`, `oklch(… / 0)`) is not recognised as painting
   * nothing, so it also ends in the fallback.
   */
  #resolveBackground(): string {
    const {
        element,
        opts: { bgVar },
      } = this,
      { defaultView: view, body } = element.ownerDocument,
      fallback = (): string =>
        FollowThemeAddon.#resolveCssColor(
          bgVar ?? FollowThemeAddon.#DEFAULT_BG_VAR,
          body,
        )?.trim() ?? "";
    if (bgVar !== undefined || view === null || !element.isConnected) {
      return fallback();
    }

    const seeThrough = this.#terminal?.options.allowTransparency === true,
      // Mutable: translucent layers met on the way up, nearest first.
      layers: FollowThemeAddon.RGBA[] = [];
    // Mutable: the walk's cursor, from the terminal's element up.
    let current: HTMLElement | null = element;
    while (current !== null) {
      const raw = view.getComputedStyle(current).backgroundColor;
      current = current.parentElement;
      if (FollowThemeAddon.#UNPAINTED_BACKGROUNDS.has(raw)) {
        continue;
      }
      const color =
        FollowThemeAddon.#parseComputedRgb(raw) ?? this.#toRGBA(raw);
      if (color === null) {
        return fallback();
      }
      if (color.alpha >= FollowThemeAddon.#COLOR_ALPHA_OPAQUE) {
        return FollowThemeAddon.#toCss(
          layers.reduceRight(
            (behind, layer) =>
              FollowThemeAddon.#mix(layer, behind, layer.alpha),
            color,
          ),
        );
      }
      if (color.alpha > FollowThemeAddon.#COLOR_ALPHA_MIN) {
        if (seeThrough) {
          return fallback();
        }
        layers.push(color);
      }
    }
    return fallback();
  }

  // --- Color utilities (WCAG aware) ----------------------------------------

  /** Parse any CSS color the browser understands into RGBA, or null */
  #toRGBA(input: string | null | undefined): FollowThemeAddon.RGBA | null {
    const doc = this.element.ownerDocument,
      view = doc.defaultView;
    if (!view) {
      return null;
    }

    const span = createDetachedElement(doc, "span");
    // A fresh element has an empty `color`; assigning the input tests whether the browser can parse it.
    span.style.color = input ?? "";

    if (span.style.color === "") {
      return null;
    }

    const colorStr = ((): string => {
        doc.body.appendChild(span);
        try {
          return view.getComputedStyle(span).color;
        } finally {
          span.remove();
        }
      })(),
      // Extract numeric channels with named groups
      RGBA_REGEX =
        /rgba?\s*\(\s*(?<red>\d+(?:\.\d+)?)\s*,\s*(?<green>\d+(?:\.\d+)?)\s*,\s*(?<blue>\d+(?:\.\d+)?)\s*(?:,\s*(?<alpha>\d+(?:\.\d+)?)\s*)?\)/iu,
      match = RGBA_REGEX.exec(colorStr);

    if (!match?.groups) {
      return null;
    }

    const red = Number(match.groups["red"]),
      green = Number(match.groups["green"]),
      blue = Number(match.groups["blue"]),
      hasAlpha = match.groups["alpha"] !== undefined,
      alpha = hasAlpha
        ? Number(match.groups["alpha"])
        : FollowThemeAddon.#COLOR_ALPHA_OPAQUE;

    if (Number.isNaN(red) || Number.isNaN(green) || Number.isNaN(blue)) {
      return null;
    }
    return { alpha, blue, green, red };
  }
}

function privateMember(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

interface ResizePaintDebouncer {
  readonly _animationFrame?: number;
  readonly _coreBrowserService: {
    readonly window: Pick<Window, "cancelAnimationFrame">;
  };
  _innerRefresh(): void;
  addRefreshCallback(callback: FrameRequestCallback): number;
  refresh(
    start: number | undefined,
    end: number | undefined,
    rows: number,
  ): void;
}

function isResizePaintDebouncer(value: unknown): value is ResizePaintDebouncer {
  const frame = privateMember(value, "_animationFrame"),
    browser = privateMember(value, "_coreBrowserService");
  return (
    (frame === undefined || typeof frame === "number") &&
    typeof privateMember(value, "_innerRefresh") === "function" &&
    typeof privateMember(value, "refresh") === "function" &&
    typeof privateMember(value, "addRefreshCallback") === "function" &&
    typeof privateMember(
      privateMember(browser, "window"),
      "cancelAnimationFrame",
    ) === "function"
  );
}

/** Flush only xterm's queued paint, respecting hidden panes and synchronized output.
 * Revisit both hooks when upgrading past xterm 6.0 and WebGL 0.19 (xterm.js#5529). */
function queuedResizePaint(terminal: Terminal) {
  const service = privateMember(
      privateMember(terminal, "_core"),
      "_renderService",
    ),
    debouncer = privateMember(service, "_renderDebouncer");
  if (!isResizePaintDebouncer(debouncer)) return undefined;

  // Both entry points request a frame only when none is pending. A coalesced
  // refresh after a window change still belongs to the window that queued it.
  // A frame already pending at installation has no known owner; let xterm run it.
  let owner: Pick<Window, "cancelAnimationFrame"> | undefined;
  const rememberWindow =
    <Args extends unknown[], Result>(next: (...args: Args) => Result) =>
    (...args: Args): Result => {
      if (debouncer._animationFrame === undefined)
        owner = debouncer._coreBrowserService.window;
      return next.call(debouncer, ...args);
    };
  let unhookRefresh: () => void = noop,
    unhookCallback: () => void;
  try {
    unhookRefresh = around(debouncer, { refresh: rememberWindow });
    unhookCallback = around(debouncer, { addRefreshCallback: rememberWindow });
  } catch {
    unhookRefresh();
    return undefined;
  }
  return {
    paint: (): void => {
      const pending = debouncer._animationFrame,
        win = owner;
      if (
        pending === undefined ||
        !win ||
        privateMember(service, "_isPaused") === true
      )
        return;
      win.cancelAnimationFrame(pending);
      try {
        debouncer._innerRefresh();
      } catch (error) {
        activeSelf(terminal.element).console.debug(error);
        terminal.refresh(0, terminal.rows - 1);
      }
    },
    stop: (): void => {
      unhookRefresh();
      unhookCallback();
    },
  };
}

interface WebglCanvasRenderer {
  readonly _canvas: { readonly width: number; readonly height: number };
  _setCanvasDevicePixelDimensions(width: number, height: number): void;
}

function hasCanvasResize(value: unknown): value is WebglCanvasRenderer {
  const canvas = privateMember(value, "_canvas");
  return (
    typeof privateMember(value, "_setCanvasDevicePixelDimensions") ===
      "function" &&
    typeof privateMember(canvas, "width") === "number" &&
    typeof privateMember(canvas, "height") === "number"
  );
}

function watchWebglCanvas(
  addon: WebglAddon,
  paint: () => void,
): (() => void) | undefined {
  const renderer = privateMember(addon, "_renderer");
  if (!hasCanvasResize(renderer)) return undefined;
  try {
    const canvas = renderer._canvas;
    return around(renderer, {
      _setCanvasDevicePixelDimensions: (next) =>
        function (this: WebglCanvasRenderer, width, height) {
          const beforeWidth = canvas.width,
            beforeHeight = canvas.height;
          next.call(this, width, height);
          if (canvas.width !== beforeWidth || canvas.height !== beforeHeight)
            paint();
        },
    });
  } catch {
    // A read-only method can still serve xterm's ordinary queued paint.
    return undefined;
  }
}

interface WebglLoss {
  readonly pane: WeakRef<RendererAddon>;
  readonly at: number;
  /** Latest loss in a pane distinct from this one. */
  readonly otherPaneAt: number;
}

interface WebglRetry {
  readonly pane: WeakRef<RendererAddon>;
  readonly at: number;
}

export class RendererAddon implements ITerminalAddon {
  // Give a full round of 16 context evictions at xterm's 3 s restore timeout
  // time to settle before any visible pane earns another immediate retry.
  static readonly #WEBGL_STABILITY_MS = 120_000;
  // Chromium allows 16 contexts per renderer process on desktop.
  static readonly #WEBGL_CONTEXT_LIMIT = 16;
  // xterm reports a context loss 3 s after Chromium evicts the context. A loss
  // reported later than this after a retry was not caused by that retry.
  static readonly #RETRY_EVICTION_REPORT_MS = 5_000;
  // A retry can evict another pane's context. Share only the accounting,
  // so a loss in any window is visible without retaining the terminal DOM.
  static readonly #liveWebglPanes = new Set<WeakRef<RendererAddon>>();
  static #lastLoss: WebglLoss | null = null;
  // An outside context can leave fewer than 16 slots. A neighbor losing WebGL
  // just after a retry allocated is evidence that the slot was occupied.
  static #deferredCapacity: number = RendererAddon.#WEBGL_CONTEXT_LIMIT;
  static #lastRetry: WebglRetry | null = null;
  static readonly #waitingForCapacity = new Set<WeakRef<RendererAddon>>();

  public renderer: CanvasAddon | WebglAddon | null = null;
  readonly #pane = new WeakRef<RendererAddon>(this);
  #terminal: Terminal | null = null;
  #rendererChanged?: () => void;
  // A shown pane gets one immediate retry per burst of context losses.
  #visibility: "hidden" | "shown" | "retried" = "hidden";
  // When the pane was last hidden, or made if it has not been shown yet. At a
  // full pool, the hidden pane with the earliest time yields its context.
  #lastShownAt = performance.now();
  // Canvas waits for a retry; a replacement WebGL renderer waits for stability.
  #recoveryTimer: number | null = null;
  #nextCapacityCheck = 0;
  // A deferred retry is consumed by the next WebGL attempt or renderer choice.
  #retryWebglOnShow = false;
  #webglCanvases: readonly HTMLCanvasElement[] = [];
  #contextLossListener: IDisposable | null = null;

  public constructor(
    protected readonly container: HTMLElement,
    protected readonly canvasSupplier: () => CanvasAddon,
    protected readonly webglSupplier: () => WebglAddon,
  ) {}

  /** Installs both resize paints and reports the renderer that actually loaded.
   * An unsupported private layout selects the ordinary resize path. */
  public watchResize(
    changed: (mode: RendererAddon.RendererOption | undefined) => void,
    paintResize?: (paint: () => void) => void,
  ): () => void {
    const terminal = this.#terminal,
      queue = terminal && queuedResizePaint(terminal);
    if (!terminal || !queue) return noop;
    const paint = (): void => {
      if (paintResize) paintResize(queue.paint);
      else queue.paint();
    };
    let unhook: (() => void) | undefined,
      mode: RendererAddon.RendererOption | undefined;
    const attach = (): void => {
      unhook?.();
      unhook = undefined;
      const addon = this.renderer;
      if (addon && "onContextLoss" in addon) {
        unhook = watchWebglCanvas(addon, paint);
        mode = unhook ? "webgl" : undefined;
      } else {
        mode = addon ? "canvas" : "dom";
      }
      changed(mode);
    };
    // xterm can queue more work after firing onResize. Flush after resize returns.
    let unhookGrid: () => void;
    try {
      unhookGrid = around(terminal, {
        resize: (next) =>
          function (this: Terminal, cols, rows) {
            const oldCols = this.cols,
              oldRows = this.rows;
            next.call(this, cols, rows);
            if (
              mode !== undefined &&
              (this.cols !== oldCols || this.rows !== oldRows)
            )
              paint();
          },
      });
    } catch {
      queue.stop();
      return noop;
    }
    try {
      attach();
    } catch (error) {
      unhookGrid();
      unhook?.();
      queue.stop();
      throw error;
    }
    this.#rendererChanged = attach;
    return () => {
      this.#rendererChanged = undefined;
      unhookGrid();
      unhook?.();
      queue.stop();
    };
  }

  public use(renderer: RendererAddon.RendererOption): void {
    this.#retryWebglOnShow = false;
    this.#load(renderer);
    RendererAddon.#capacityChanged();
  }

  public setVisible(visible: boolean): void {
    if (!visible) {
      this.#cancelRecovery();
      if (this.#visibility === "hidden") return;
      this.#visibility = "hidden";
      this.#lastShownAt = performance.now();
      // A pane in view that waits for a slot can now take this one.
      if (RendererAddon.#liveWebglPanes.has(this.#pane)) {
        RendererAddon.#capacityChanged();
      }
    } else if (this.#visibility === "hidden") {
      this.#visibility = "shown";
      if (this.#hasLostWebglContext()) this.#onContextLoss(true);
      else if (this.#retryWebglOnShow) this.#load("webgl");
    }
  }

  public activate(terminal: Terminal): void {
    this.#terminal = terminal;
  }

  public dispose(): void {
    this.#terminal = null;
    this.#visibility = "hidden";
    this.#retryWebglOnShow = false;
    this.#disposeRenderer();
    RendererAddon.#capacityChanged();
  }

  #load(renderer: RendererAddon.RendererOption): void {
    const term = this.#terminal;
    if (!term) {
      return;
    }
    const { element } = term;
    this.#disposeRenderer();
    switch (renderer) {
      case "dom":
        break;
      case "canvas":
        try {
          const renderer0 = this.canvasSupplier();
          term.loadAddon((this.renderer = renderer0));
          break;
        } catch (error) {
          activeSelf(element).console.warn(error);
          this.#load("dom");
          return;
        }
        break;
      case "webgl": {
        this.#retryWebglOnShow = false;
        if (!RendererAddon.#makeRoom(this)) {
          // Every slot is taken and the pane is not in view: it would only
          // make Chromium evict another context. It takes one when shown.
          this.#load("canvas");
          this.#retryWebglOnShow = true;
          return;
        }
        try {
          const renderer0 = this.webglSupplier(),
            previous = new Set(element?.querySelectorAll("canvas"));
          try {
            term.loadAddon((this.renderer = renderer0));
          } finally {
            // addon-webgl 0.19 exposes its 2D atlas. Keep its rendering
            // canvases while attached, since xterm can dispose them first.
            this.#webglCanvases = Array.from(
              element?.querySelectorAll("canvas") ?? [],
            ).filter((canvas) => !previous.has(canvas));
          }
          RendererAddon.#lastRetry = null;
          RendererAddon.#liveWebglPanes.add(this.#pane);
          this.#contextLossListener = renderer0.onContextLoss(() => {
            if (this.renderer === renderer0) this.#onContextLoss();
          });
          if (this.#visibility === "retried") {
            // A stable replacement earns another retry for a later loss.
            this.#recoveryTimer = self.setTimeout(() => {
              this.#recoveryTimer = null;
              this.#visibility = "shown";
            }, RendererAddon.#WEBGL_STABILITY_MS);
          }
        } catch (error) {
          activeSelf(element).console.warn(error);
          this.#load("canvas");
          return;
        }
        break;
      }
      // No default
    }
    // Explicit switches and context recovery both replace the watched renderer.
    try {
      this.#rendererChanged?.();
    } catch (error) {
      activeSelf(element).console.debug(error);
    }
  }

  #otherPaneLossAt(): number {
    const previous = RendererAddon.#lastLoss;
    return previous?.pane === this.#pane
      ? previous.otherPaneAt
      : (previous?.at ?? Number.NEGATIVE_INFINITY);
  }

  #hasSize(): boolean {
    return this.container.clientWidth > 0 && this.container.clientHeight > 0;
  }

  /**
   * Frees a slot for a pane about to allocate a WebGL context when every slot
   * is taken: the hidden pane shown least recently switches to canvas, and
   * takes a slot back the same way when it is shown again. Below the limit,
   * nothing yields. A pane that has just been shown or hidden may not have
   * had its resize notification yet, so its size decides too.
   *
   * @returns whether the pane may allocate now: `false` for a pane not in
   * view at a full pool, which would only make Chromium evict another.
   *
   * A limit learned below 16 from an outside context stays until no pane
   * holds WebGL: with hidden panes yielding, no pane allocates past it, so
   * nothing shows that the slot came free. It rises earlier only when more
   * panes than the limit are in view and one of them releases its context.
   * Not probed for: Chromium evicts the context that drew least recently,
   * often an idle terminal in view.
   */
  static #makeRoom(pane: RendererAddon): boolean {
    if (this.#liveWebglPanes.size < this.#deferredCapacity) return true;
    if (pane.#visibility === "hidden" && !pane.#hasSize()) return false;
    // With every holder in view, Chromium evicts its oldest context, as
    // before: the quiet window keeps that from starting a loop.
    const holder = this.#leastRecentlyShownHolder(pane);
    if (holder !== null) holder.#yieldWebgl();
    return true;
  }

  /**
   * Returns the hidden pane holding a WebGL context that was shown least
   * recently, other than `except`; the oldest context among equals. `null`
   * if every holder is in view. A context that Chromium has already dropped
   * frees no slot, so its pane is skipped until xterm reports the loss.
   */
  static #leastRecentlyShownHolder(
    except: RendererAddon | null,
  ): RendererAddon | null {
    let found: RendererAddon | null = null;
    // The set keeps allocation order, so a tie goes to the oldest context.
    for (const ref of this.#liveWebglPanes) {
      const pane = ref.deref();
      if (
        pane !== undefined &&
        pane !== except &&
        pane.#visibility === "hidden" &&
        (found === null || pane.#lastShownAt < found.#lastShownAt) &&
        !pane.#hasSize() &&
        !pane.#hasLostWebglContext()
      ) {
        found = pane;
      }
    }
    return found;
  }

  /**
   * Gives the context up for a pane in view. Not a loss: it starts no quiet
   * window, and the pane gets WebGL back on its next show.
   */
  #yieldWebgl(): void {
    this.#load("canvas");
    this.#retryWebglOnShow = true;
  }

  #hasLostWebglContext(): boolean {
    // xterm waits three seconds for restoration. Once a loss is handled,
    // #onContextLoss removes the pane before setVisible can probe it again.
    if (!RendererAddon.#liveWebglPanes.has(this.#pane)) return false;
    return this.#webglCanvases.some((canvas) => {
      try {
        return canvas.getContext("webgl2")?.isContextLost() === true;
      } catch (error) {
        activeSelf(canvas).console.warn(error);
        return false;
      }
    });
  }

  /**
   * @param onShow - The loss was found as the pane was shown. Like a show
   * after a loss reported while hidden, it retries without waiting for the
   * quiet window.
   */
  #onContextLoss(onShow = false): void {
    const at = performance.now(),
      otherPaneAt = this.#otherPaneLossAt(),
      live = RendererAddon.#liveWebglPanes,
      lastRetry = RendererAddon.#lastRetry,
      retry =
        lastRetry !== null &&
        at - lastRetry.at <= RendererAddon.#RETRY_EVICTION_REPORT_MS
          ? lastRetry.pane.deref()
          : undefined;
    live.delete(this.#pane);
    if (retry && retry !== this && retry.#visibility === "retried") {
      RendererAddon.#deferredCapacity = Math.min(
        RendererAddon.#deferredCapacity,
        live.size,
      );
    }
    RendererAddon.#lastRetry = null;
    RendererAddon.#lastLoss = { at, otherPaneAt, pane: this.#pane };
    // A tab can switch before its resize notification arrives.
    this.setVisible(this.#hasSize());
    const quietIn = otherPaneAt + RendererAddon.#WEBGL_STABILITY_MS - at;
    if (
      this.#visibility === "shown" &&
      (onShow || quietIn <= 0) &&
      (live.size < RendererAddon.#WEBGL_CONTEXT_LIMIT ||
        RendererAddon.#leastRecentlyShownHolder(this) !== null)
    ) {
      this.#retryWebgl("immediate");
    } else {
      this.#retryWebglOnShow = true;
      this.#load("canvas");
      if (this.#visibility !== "hidden" && this.renderer) {
        // Retry when the quiet window ends. After a full pool, or a lost
        // replacement, wait two minutes at least: one retry per two minutes.
        this.#scheduleDeferredRetry(
          this.#visibility === "retried" || quietIn <= 0
            ? Math.max(quietIn, RendererAddon.#WEBGL_STABILITY_MS)
            : quietIn,
        );
      }
    }
    RendererAddon.#capacityChanged();
  }

  #retryWebgl(when: "immediate" | "deferred"): void {
    this.#visibility = "retried";
    this.#load("webgl");
    const live = RendererAddon.#liveWebglPanes;
    // Watch retries at the known limit and timed attempts to reclaim a slot.
    // The next WebGL allocation or release invalidates the observation.
    if (
      live.has(this.#pane) &&
      (when === "deferred" || live.size >= RendererAddon.#deferredCapacity)
    ) {
      RendererAddon.#lastRetry = { at: performance.now(), pane: this.#pane };
    }
  }

  #scheduleDeferredRetry(delay: number): void {
    this.#recoveryTimer = self.setTimeout(() => {
      this.#recoveryTimer = null;
      if (this.#hasLostWebglContext()) {
        this.#onContextLoss();
        return;
      }
      if (this.#visibility === "hidden" || !this.#retryWebglOnShow) return;
      if (!this.#hasSize()) {
        this.setVisible(false);
        return;
      }
      const now = performance.now(),
        quietIn =
          this.#otherPaneLossAt() + RendererAddon.#WEBGL_STABILITY_MS - now;
      if (quietIn > 0) this.#scheduleDeferredRetry(Math.max(1_000, quietIn));
      else if (
        RendererAddon.#liveWebglPanes.size >= RendererAddon.#deferredCapacity &&
        RendererAddon.#leastRecentlyShownHolder(this) === null
      ) {
        // Nothing can change this decision until capacity changes. Keep the
        // next check's deadline without waking every idle pane to count again.
        this.#nextCapacityCheck = now + RendererAddon.#WEBGL_STABILITY_MS;
        RendererAddon.#waitingForCapacity.add(this.#pane);
      } else this.#retryWebgl("deferred");
    }, delay);
  }

  static #capacityChanged(): void {
    const live = this.#liveWebglPanes.size;
    if (live === 0) {
      this.#deferredCapacity = this.#WEBGL_CONTEXT_LIMIT;
      this.#lastRetry = null;
    }
    if (
      this.#waitingForCapacity.size === 0 ||
      (live >= this.#deferredCapacity &&
        this.#leastRecentlyShownHolder(null) === null)
    ) {
      return;
    }
    for (const ref of this.#waitingForCapacity) {
      this.#waitingForCapacity.delete(ref);
      const pane = ref.deref();
      if (pane) {
        pane.#scheduleDeferredRetry(
          Math.max(1_000, pane.#nextCapacityCheck - performance.now()),
        );
      }
    }
  }

  #cancelRecovery(): void {
    RendererAddon.#waitingForCapacity.delete(this.#pane);
    if (this.#recoveryTimer !== null) {
      self.clearTimeout(this.#recoveryTimer);
      this.#recoveryTimer = null;
    }
  }

  #disposeRenderer(): void {
    this.#cancelRecovery();
    const { renderer } = this,
      canvases = this.#webglCanvases;
    this.renderer = null;
    this.#contextLossListener?.dispose();
    this.#contextLossListener = null;
    const live = RendererAddon.#liveWebglPanes;
    if (live.delete(this.#pane)) {
      // An explicit switch or close frees a slot, including one above a
      // previously observed limit if the outside owner has since gone away.
      RendererAddon.#deferredCapacity = Math.min(
        RendererAddon.#WEBGL_CONTEXT_LIMIT,
        Math.max(RendererAddon.#deferredCapacity, live.size + 1),
      );
      RendererAddon.#lastRetry = null;
    }
    this.#webglCanvases = [];
    try {
      renderer?.dispose();
    } catch (error) {
      activeSelf(this.container).console.warn(error);
    } finally {
      for (const canvas of canvases) {
        // xterm leaves its rendering surfaces attached when disposal fails,
        // and addon-webgl when its renderer failed to activate.
        canvas.remove();
        try {
          canvas
            .getContext("webgl2")
            ?.getExtension("WEBGL_lose_context")
            ?.loseContext();
        } catch (error) {
          activeSelf(canvas).console.warn(error);
        }
      }
    }
  }
}
export namespace RendererAddon {
  export const RENDERER_OPTIONS: readonly ["dom", "canvas", "webgl"] =
    deepFreeze(["dom", "canvas", "webgl"]);
  export type RendererOption = (typeof RENDERER_OPTIONS)[number];
}

export class RightClickActionAddon implements ITerminalAddon {
  readonly #disposer = new Functions({ async: false, settled: true });

  public constructor(
    protected readonly action: () => RightClickActionAddon.Action = () =>
      "default",
  ) {}

  public activate(terminal: Terminal): void {
    const { element } = terminal;
    if (!element) {
      throw new Error();
    }
    const contextMenuListener = (ev: MouseEvent): void => {
      const action = this.action();
      if (action === "default") {
        return;
      }
      // The program receives mouse reports and may handle the click itself.
      // Shift forces the plugin action. Outside macOS, xterm skips Shift-click reports.
      if (terminal.modes.mouseTrackingMode !== "none" && !ev.shiftKey) {
        consumeEvent(ev);
        return;
      }
      (async (): Promise<void> => {
        switch (action) {
          case "nothing":
            // How to send right click to the terminal?
            break;
          // @ts-expect-error: fallthrough
          case "copyPaste":
            if (terminal.hasSelection()) {
              await activeSelf(element).navigator.clipboard.writeText(
                terminal.getSelection(),
              );
              terminal.clearSelection();
              break;
            }
          // eslint-disable-next-line no-fallthrough -- `copyPaste` without a selection intentionally falls through to paste.
          case "paste":
            terminal.paste(
              await activeSelf(element).navigator.clipboard.readText(),
            );
            break;
        }
      })().catch((error: unknown) => {
        activeSelf(element).console.error(error);
      });
      consumeEvent(ev);
    };
    this.#disposer.push(() => {
      element.removeEventListener("contextmenu", contextMenuListener);
    });
    element.addEventListener("contextmenu", contextMenuListener);
  }

  public dispose(): void {
    this.#disposer.call();
  }
}
export namespace RightClickActionAddon {
  export const ACTIONS = deepFreeze([
    "copyPaste",
    "default",
    "nothing",
    "paste",
  ]);
  export type Action = (typeof ACTIONS)[number];
}

/** What xterm.js 6.0 uses internally to find the text of an input method. */
interface CompositionHelper {
  readonly _compositionPosition: { end: number; start: number };
  _coreService: {
    triggerDataEvent(data: string, wasUserInput?: boolean): void;
  };
  readonly _dataAlreadySent: string;
  readonly _isSendingComposition: boolean;
  _textarea: Pick<HTMLTextAreaElement, "style" | "value">;
  readonly isComposing: boolean;
  compositionstart(): void;
  keydown(event: KeyboardEvent): boolean;
}

function isCompositionHelper(
  value: unknown,
  textarea: HTMLTextAreaElement,
): value is CompositionHelper {
  const position = privateMember(value, "_compositionPosition");
  return (
    privateMember(value, "_textarea") === textarea &&
    typeof privateMember(position, "end") === "number" &&
    typeof privateMember(position, "start") === "number" &&
    typeof privateMember(
      privateMember(value, "_coreService"),
      "triggerDataEvent",
    ) === "function" &&
    typeof privateMember(value, "_dataAlreadySent") === "string" &&
    typeof privateMember(value, "_isSendingComposition") === "boolean" &&
    typeof privateMember(value, "isComposing") === "boolean" &&
    typeof privateMember(value, "compositionstart") === "function" &&
    typeof privateMember(value, "keydown") === "function"
  );
}

const SILENT_KEYS: ReadonlySet<string> = new Set([
  "AltGraph",
  "AudioVolumeDown",
  "AudioVolumeMute",
  "AudioVolumeUp",
  "Eisu",
  "HangulMode",
  "KanjiMode",
  "Meta",
  "NumLock",
]);

/**
 * Whether a key types nothing, but xterm.js takes it for the end of a
 * composition. It would send the open text now, and a second time when it ends:
 * Cmd (xterm.js#6244), the input source keys of a Japanese Mac keyboard
 * (xterm.js#5778), the key that Windows voice typing sends in the middle of a
 * sentence (xterm.js#6398), and keys that an input method leaves alone.
 */
function isSilentKey(event: KeyboardEvent): boolean {
  if (SILENT_KEYS.has(event.key)) return true;
  // Voice typing. Other keys without a name can type, such as Enter from a remote
  // desktop.
  // eslint-disable-next-line eslint-comments/no-restricted-disable -- Need to suppress no-deprecated (see below)
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- Only the code tells this key from others without a name.
  return event.key === "Unidentified" && event.keyCode === 252;
}

/**
 * Let xterm.js send the text of an input method as it is typed: from the
 * textarea's caret, once, and before xterm.js drops it.
 *
 * xterm.js 6.0 sends what was added at the end of the textarea's value. An
 * input method types at the caret and replaces the selection, and both can be
 * elsewhere: Cmd+Up on macOS moves the caret to the start, a copy by
 * right-click replaces the value with the copied text and selects it, and in
 * screen reader mode the textarea mirrors the input line with its cursor. So
 * xterm.js does not get to see the text after the caret. The textarea itself is
 * left alone, because the input method and the screen reader read it too.
 *
 * Check this when upgrading xterm.js. The betas of its next version find
 * compositions at the caret (xterm.js#5698), but not text without one, such as
 * full-width punctuation. They still send a composition twice after the keys
 * above and drop an open one on blur.
 */
function fixInputMethodText(
  terminal: Terminal,
  textarea: HTMLTextAreaElement,
  platform: string,
): () => void {
  const { element } = terminal,
    helper = privateMember(
      privateMember(terminal, "_core"),
      "_compositionHelper",
    );
  if (!isCompositionHelper(helper, textarea)) return noop;

  /** The textarea before the input method typed. */
  let before = { end: 0, start: 0, value: "" },
    /**
     * What xterm.js gets to see after text has gone out early, until the next key
     * or composition.
     */
    kept: string | null = null;
  const remember = (): void => {
      const { selectionEnd: end, selectionStart: start, value } = textarea;
      before = { end, start, value };
      kept = null;
    },
    /** Whether xterm.js has text of a composition that it has not sent. */
    hasText = (): boolean => helper.isComposing || helper._isSendingComposition;
  const unhook = around(helper, {
    compositionstart: (next) => (): void => {
      remember();
      next.call(helper);
      watchDrags();
    },
    keydown: (next) => (event) => {
      // The text after a composition stays the same until xterm.js has sent it.
      if (!hasText()) {
        remember();
        return next.call(helper, event);
      }
      if (isSilentKey(event)) return false;
      // Most other keys make xterm.js send the text now. When Obsidian hangs, the
      // timer that notes the end of the text may not have run, and the timer of an
      // earlier key may have sent a finished text already or find it later.
      const { _compositionPosition: position, isComposing } = helper,
        { start } = position;
      position.end = helper._textarea.value.length;
      position.start += helper._dataAlreadySent.length;
      const result = next.call(helper, event);
      if (hasText()) position.start = start;
      else if (!isComposing) kept = before.value.substring(0, before.start);
      return result;
    },
  });
  helper._textarea = {
    style: textarea.style,
    get value(): string {
      if (kept !== null) return kept;
      const { selectionEnd, selectionStart, value } = textarea,
        typed =
          value !== before.value ||
          selectionStart !== before.start ||
          selectionEnd !== before.end,
        // What is typed replaces the selection.
        after = before.value.length - (typed ? before.end : before.start);
      return value.substring(0, value.length - after);
    },
  };
  // xterm.js empties the textarea when it loses the focus and when it pastes, and
  // fills it with the selection on a right-click. The focus and the click end an
  // open composition, often without a compositionend, and the text of a finished
  // one may still wait for xterm.js's timer.
  const send = (): void => {
    const { _coreService: service } = helper;
    // Not as input of the user, which scrolls to the bottom and clears the
    // selection: the click is about what is shown and selected now.
    helper._coreService = {
      triggerDataEvent: (data): void => {
        // Backspace can have emptied the composition.
        if (data) service.triggerDataEvent(data);
      },
    };
    try {
      // A key that xterm.js does not expect in a composition makes it send the
      // text now.
      helper.keydown(new KeyboardEvent("keydown"));
    } finally {
      helper._coreService = service;
    }
    // xterm.js's timer for the last key can still look for what was typed. Let it
    // find text without a composition, and nothing of one that is sent now.
    kept = before.value.substring(0, before.start);
  };
  // On macOS, a drag from a window in the background puts the input method and the
  // page out of step, and the page is not told: the next key would replace the open
  // text, or bring it back behind the dropped path. Give the focus away and take it
  // back. That ends the composition, and `send` runs on blur. On other systems the
  // focus goes first.
  let page = textarea.ownerDocument;
  const onDragEnter = (): void => {
      // Never take the focus from another field.
      if (!helper.isComposing || page.activeElement !== textarea) return;
      terminal.blur();
      terminal.focus();
    },
    // Listen on the whole page, because the drag can come over another pane first.
    // The terminal can have moved to another window since its last composition.
    watchDrags = (): void => {
      page.removeEventListener("dragenter", onDragEnter, true);
      if (platform !== "darwin") return;
      page = textarea.ownerDocument;
      page.addEventListener("dragenter", onDragEnter, true);
    },
    unhookPaste = around(terminal, {
      paste: (next) => (data) => {
        if (!helper.isComposing) {
          send();
          next.call(terminal, data);
          return;
        }
        // The input method goes on with an open composition after a paste. Leave
        // it alone, and give xterm.js a value of its own to empty.
        Object.defineProperty(textarea, "value", {
          configurable: true,
          value: textarea.value,
          writable: true,
        });
        try {
          next.call(terminal, data);
        } finally {
          Reflect.deleteProperty(textarea, "value");
        }
      },
    }),
    onPaste = (event: ClipboardEvent): void => {
      const text = event.clipboardData?.getData("text/plain");
      if (!helper.isComposing || text === undefined) {
        send();
        return;
      }
      // Neither the browser nor xterm.js may change the textarea now.
      event.preventDefault();
      event.stopImmediatePropagation();
      terminal.paste(text);
    };
  textarea.addEventListener("blur", send, true);
  textarea.addEventListener("paste", onPaste, true);
  element?.addEventListener("contextmenu", send, true);
  return () => {
    textarea.removeEventListener("blur", send, true);
    textarea.removeEventListener("paste", onPaste, true);
    element?.removeEventListener("contextmenu", send, true);
    page.removeEventListener("dragenter", onDragEnter, true);
    unhookPaste();
    unhook();
    helper._textarea = textarea;
  };
}

/** Key output waiting for xterm to send the text of one IME commit. */
interface PendingComposition {
  readonly timer: number;
  /** Keymapping and Option passthrough strings, plus Win32 record callbacks,
   * in event order. A Win32 mode reset keeps only the strings. */
  inputs: (string | ((target: Terminal | null) => void))[];
}

/**
 * Unified custom key event handler addon that consolidates all key interception.
 *
 * Events fired during IME composition pass through to the input method.
 * Other events follow this pipeline (in priority order):
 *
 * 1. **Keymappings** — the user-defined (and built-in default) ordered list
 *    from `Settings.keymappings` is checked; the first match wins:
 *    - `"ignore"` — suppress the event, send nothing.
 *    - `"passthrough"` — yield to xterm.js as if no mapping matched; useful
 *      for explicitly opting out of a default mapping for a specific combo.
 *    - `"sendToObsidian"` — suppress the event; the key is Obsidian's.
 *    - `"sendEscapeSequence"` / `"sendHexCode"` / `"sendText"` — fire the
 *      configured output and suppress the event.
 *    Each mapping can be restricted to a specific platform via its `platform`
 *    field; `null` means all platforms.
 *
 * 2. **Win32 input mode** — when active, encode unmatched keys for ConPTY.
 *
 * 3. **macOS Option key passthrough** (enabled by `isPassthroughEnabled`):
 *    xterm.js issue #2831 — when `macOptionIsMeta` is `false`, xterm still
 *    fires ESC sequences for single-character Option+key events on macOS.
 *    When passthrough is enabled this stage intercepts those events, re-emits
 *    the browser-composed character (e.g., Option+2 → `@` on Finnish
 *    keyboards) via `terminal.input()`, and returns `false` to prevent xterm
 *    from also sending an ESC sequence.
 *    Internal rules of this stage (not user-configurable because they are
 *    correctness rules of the workaround, not preferences):
 *    - Option key alone → suppressed (prevents a stray bare ESC).
 *    - Option + single-character key → re-emit composed char, suppress event.
 *    - All other Option+key (Enter, function keys, arrows not covered by a
 *      mapping, etc.) → passed through to xterm unchanged.
 *
 * On every platform, the addon waits for xterm to send a pending IME commit,
 * then sends its own key output to the PTY in event order. When a mapping or
 * Option passthrough queues text, cancelling the keydown keeps the textarea
 * from adding its own character or line break to the commit. A mapped arrow
 * key, Home, End, PageUp or PageDown is cancelled even when nothing is pending,
 * unless it is passed through or left to Obsidian. In screen reader mode it is
 * not cancelled either if its mapping sends something to the shell: there the
 * textarea mirrors the input line, and its caret has to move too. xterm does not
 * need the caret at the end: see `fixInputMethodText`.
 *
 * ConPTY terminals can activate Win32 input mode with `DECSET 9001`. The
 * mode handlers are registered on Windows and honoured only while the
 * effective backend is ConPTY: `supportsWin32InputMode` is asked
 * when the mode is requested, because a ConHost fallback is known only after
 * the terminal opened. While active, unmatched keydown and keyup events use
 * Win32 `KEY_EVENT_RECORD` sequences. Dead keys are the exception: the browser
 * composes them, and cancelling a dead key's keydown or the keydown of the
 * character it combines with discards the composed character (UI Events
 * §Dead keys; xterm.js #3430). Both keydowns are left to the browser, and the
 * `keypress` carrying the composed character becomes the keydown record, as
 * Windows Terminal turns character events into key events. That record reuses
 * the deferred keydown's virtual key, so it keeps the layout's identity. Two
 * more kinds of key stay unencoded and go to the browser: the keydown that
 * starts an IME composition (`isImeKeyEvent`) and the clipboard chords
 * (`isWin32ClipboardChord`). A key-up record is sent only for a key whose
 * key-down record was sent, tracked by physical key, so a keydown that
 * Obsidian or a keymapping consumed sends neither.
 */
export class CustomKeyEventHandlerAddon implements ITerminalAddon {
  /** Keys whose default action moves the caret of xterm's textarea. */
  static readonly #CARET_KEYS: ReadonlySet<string> = new Set([
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "ArrowUp",
    "End",
    "Home",
    "PageDown",
    "PageUp",
  ]);

  readonly #disposer = new Functions({ async: false, settled: true });
  #terminal: Terminal | null = null;
  #win32InputMode: Win32InputMode | null = null;
  #win32InputModeActive = false;
  /** `pending` after a dead key's keydown; `composing` once the character
   * keydown it combines with was deferred to its keypress. */
  #deadKey: "composing" | "none" | "pending" = "none";
  /** Virtual key of the deferred keydown, reused by its keypresses. */
  #deadKeyVirtualKey = 0;
  /** Id of the deferred keydown, registered by its keypresses. */
  #deadKeyId = "";
  /** Alt starts a candidate; numpad digits await the OS character, which may
   * arrive before or after Alt's keyup. Never derive it from the digits. */
  #altNumpad: "alt" | "composing" | "none" | "released" = "none";
  /** Suppress each participating digit's keyup, even after completion or
   * interruption. Mode reset and disposal clear this held-key tracking. */
  readonly #altNumpadCodes = new Set<string>();
  /** `code`s of the clipboard chord keys whose keydown went to the browser. */
  readonly #clipboardChordCodes = new Set<string>();
  /** Keys whose key-down record was sent and whose key-up was not yet: a
   * key-up is sent only for these. By physical key, see `win32KeyId`. A
   * key held through `DECRST 9001` and `DECSET 9001` keeps its entry; a
   * keyup while the mode is off removes it. Only disposal clears it. */
  readonly #win32SentKeyDowns = new Set<string>();
  readonly #pendingCompositions: PendingComposition[] = [];

  public constructor(
    protected readonly currentPlatform: string,
    protected readonly getKeymappings: () => readonly Settings.Keymapping[],
    protected readonly isPassthroughEnabled: () => boolean,
    protected readonly supportsWin32InputMode: () => boolean,
  ) {}

  public activate(terminal: Terminal): void {
    this.#terminal = terminal;
    terminal.attachCustomKeyEventHandler((event) => this.#handleEvent(event));
    this.#watchComposition(terminal);
    if (this.currentPlatform === "win32") {
      this.#registerWin32InputModeHandlers(terminal);
    }
  }

  public dispose(): void {
    this.#disposer.call();
    this.#disposer.length = 0;
    this.#terminal = null;
    this.#win32InputMode = null;
    for (const { inputs, timer } of this.#pendingCompositions) {
      self.clearTimeout(timer);
      inputs.length = 0;
    }
    this.#pendingCompositions.length = 0;
    this.#resetWin32InputMode();
    this.#win32SentKeyDowns.clear();
  }

  #handleEvent(event: KeyboardEvent): boolean {
    const terminal = this.#terminal;

    // Guard: addon uninitialized or disposed
    if (!terminal) {
      return true;
    }

    // A key released while Win32 input mode is off has no key-up left to
    // send once the mode is back. The id is the one `#encodeWin32` uses.
    const win32InputMode = this.#win32InputMode;
    if (
      event.type === "keyup" &&
      !this.#win32InputModeActive &&
      win32InputMode
    ) {
      this.#win32SentKeyDowns.delete(
        win32KeyId(event, win32InputMode.virtualKey(event)),
      );
    }

    // Block during IME composition so the input method operates unimpeded.
    if (event.isComposing) {
      this.#altNumpad = "none";
      return true;
    }

    // --- Stage 1: keymappings ---
    // Walk the ordered list; first match wins.
    for (const mapping of this.getKeymappings()) {
      if (this.#matches(event, mapping)) {
        // In active Win32 input mode, passthrough means bypass the mapping and
        // continue into Win32 encoding. Returning true here would expose the
        // event to xterm.js 6.x's legacy keyboard encoder.
        if (mapping.action === "passthrough" && this.#win32InputModeActive) {
          break;
        }
        this.#altNumpad = "none";
        if (event.type === "keydown") {
          return this.#fire(terminal, mapping, event);
        }
        // For keyup: only suppress if the action is not passthrough.
        // Passthrough should let both keydown and keyup reach xterm.
        if (mapping.action === "passthrough") {
          return true;
        }
        // Suppress keyup for all other actions so xterm never sees this event.
        return false;
      }
    }

    // --- Stage 2: Windows ConPTY Win32 input mode ---
    if (this.#win32InputModeActive && this.#win32InputMode) {
      return this.#encodeWin32(this.#win32InputMode, event);
    }

    // --- Stage 3: macOS Option key passthrough ---
    // Workaround for xterm.js issue #2831: even with macOptionIsMeta: false,
    // xterm fires ESC sequences for single-character Option+key events on macOS.
    // When passthrough is enabled we intercept those events, re-emit the
    // browser-composed character, and block xterm from processing them.

    // Only active when explicitly enabled on macOS.
    if (this.currentPlatform !== "darwin" || !this.isPassthroughEnabled()) {
      return true;
    }

    // Only relevant for Option+key. Events that also carry Cmd or Ctrl are not
    // affected by the Option-composition bug and should reach xterm normally.
    if (!event.altKey || event.metaKey || event.ctrlKey) {
      return true;
    }

    // Option key alone: suppress to prevent a stray bare ESC sequence that
    // some xterm builds fire for the modifier press/release itself.
    if (event.key === "Alt") {
      return false;
    }

    // Single-character keys (e.g., Option+2 → '@' on Finnish keyboard):
    // re-emit the browser-composed character and suppress the original event.
    // Both keydown and keyup are suppressed to avoid duplicate output.
    if (event.key.length === 1) {
      if (event.type === "keydown") {
        this.#sendKeyText(terminal, event.key, event);
      }
      return false;
    }

    // All other Option+key events (Enter, function keys, arrows not matched by
    // a keymapping, etc.): pass through to xterm unchanged.
    // These multi-character key names are not subject to the #2831 composition
    // bug, so xterm can handle them correctly without interception.
    return true;
  }

  /**
   * Win32 input mode. Dead keys defer to the browser: neither the dead key's
   * keydown nor the keydown of the character key it combines with is cancelled
   * or encoded, and the keypress carrying the composed character becomes the
   * keydown record, with the deferred keydown's virtual key. Alt+Numpad also
   * leaves its keydowns to the browser, but replaces the digits with one
   * synthetic character down/up pair once the OS supplies the character. A
   * keyup reaches the terminal only if its key's keydown record was sent.
   * The event is cancelled either way.
   */
  #encodeWin32(mode: Win32InputMode, event: KeyboardEvent): boolean {
    const { type } = event,
      virtualKey = mode.virtualKey(event),
      isAltRelease =
        type === "keyup" &&
        (event.code === "AltLeft" ||
          event.code === "AltRight" ||
          virtualKey === 18);
    if (mode.isImeKeyEvent(event)) {
      this.#altNumpad = "none";
      return true;
    }
    // Returning false bypasses xterm.js 6 without cancelling native input.
    let preserveDefault = false;
    if (type === "keydown") {
      const altOnly =
        event.altKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.getModifierState("AltGraph");
      if (event.key === "Alt" && altOnly) {
        this.#altNumpad = "alt";
        preserveDefault = true;
      } else if (
        (this.#altNumpad === "alt" || this.#altNumpad === "composing") &&
        altOnly &&
        /^Numpad[0-9]$/u.test(event.code)
      ) {
        this.#altNumpad = "composing";
        this.#altNumpadCodes.add(event.code);
        // This composition owns the character, not a previous dead key.
        this.#deadKey = "none";
        this.#deadKeyVirtualKey = 0;
        this.#deadKeyId = "";
        event.stopPropagation();
        return false;
      } else {
        this.#altNumpad = "none";
        this.#altNumpadCodes.delete(event.code);
      }
      if (event.key === "Dead") {
        this.#deadKey = "pending";
      } else if (this.#deadKey === "composing") {
        // The composed character's keypresses precede the next keydown.
        this.#deadKey = "none";
      } else if (
        this.#deadKey === "pending" &&
        isWin32ComposableKeyEvent(event)
      ) {
        this.#deadKey = "composing";
      }
      if (event.key === "Dead" || this.#deadKey === "composing") {
        // Cancelling either keydown discards the composition; the browser
        // delivers the result on the keypress, whose `keyCode` is the
        // character, so the key's identity is kept here.
        this.#deadKeyVirtualKey = virtualKey;
        this.#deadKeyId = win32KeyId(event, virtualKey);
        event.stopPropagation();
        return false;
      }
      if (isWin32ClipboardChord(event, virtualKey)) {
        this.#clipboardChordCodes.add(event.code);
        return true;
      }
      this.#clipboardChordCodes.delete(event.code);
    } else if (type === "keyup" && this.#altNumpadCodes.delete(event.code)) {
      event.stopPropagation();
      return false;
    } else if (isAltRelease) {
      preserveDefault = this.#altNumpad !== "none";
      this.#altNumpad = this.#altNumpad === "composing" ? "released" : "none";
    } else if (
      type === "keyup" &&
      this.#clipboardChordCodes.delete(event.code)
    ) {
      // The application never saw this key go down. The modifiers may be up
      // already, so the chord is recognized by its key alone.
      return true;
    }
    if (type === "keydown" || type === "keyup") {
      // Alt's release may carry the OS-composed character in `key`, even
      // after its keypress. Only the synthetic pair delivers that character.
      // Copy fields explicitly: DOM KeyboardEvent getters are not enumerable.
      const keyEvent = isAltRelease
        ? {
            altKey: event.altKey,
            code: event.code,
            ctrlKey: event.ctrlKey,
            getModifierState: (modifier: string): boolean =>
              event.getModifierState(modifier),
            key: "Alt",
            keyCode: virtualKey,
            metaKey: event.metaKey,
            shiftKey: event.shiftKey,
            type,
          }
        : event;
      this.#sendWin32(
        mode.encode(keyEvent, type === "keydown"),
        !isAltRelease && !isWin32ModifierKeyOnlyEvent(event),
        win32KeyId(event, virtualKey),
        type === "keydown",
      );
    } else if (
      type === "keypress" &&
      (this.#altNumpad === "composing" || this.#altNumpad === "released") &&
      Array.from(event.key).length === 1 &&
      !(event.altKey && /^Numpad[0-9]$/u.test(event.code))
    ) {
      this.#altNumpad = "none";
      const character = {
        altKey: false,
        code: "",
        ctrlKey: false,
        getModifierState: (modifier: string): boolean =>
          ["NumLock", "CapsLock", "ScrollLock"].includes(modifier) &&
          event.getModifierState(modifier),
        key: event.key,
        keyCode: 0,
        metaKey: false,
        shiftKey: false,
        type: "keypress",
      };
      this.#sendWin32(
        mode.encode(character, true) + mode.encode(character, false),
        true,
      );
    } else if (type === "keypress" && this.#deadKey !== "none") {
      // Only a deferred keydown still produces keypresses, one per composed
      // character (`'` then `q` yields two on US-International). The record
      // stands for the deferred keydown, so that key's keyup balances it.
      this.#sendWin32(
        mode.encode(event, true, this.#deadKeyVirtualKey),
        true,
        this.#deadKeyId,
      );
    }
    // A cancelled keydown produces no keypress, and a cancelled keypress
    // inserts nothing, so xterm.js sends no duplicate legacy input.
    if (!preserveDefault) {
      event.preventDefault();
    }
    event.stopPropagation();
    return false;
  }

  #sendWin32(
    data: string,
    wasUserInput: boolean,
    keyId?: string,
    keyDown = true,
  ): void {
    const write = (target: Terminal | null): void => {
      if (keyId !== undefined) {
        if (keyDown) {
          if (target) this.#win32SentKeyDowns.add(keyId);
        } else if (!this.#win32SentKeyDowns.delete(keyId)) {
          return;
        }
      }
      target?.input(data, wasUserInput);
    };
    const pending = this.#pendingCompositions.at(-1);
    if (pending) pending.inputs.push(write);
    else write(this.#terminal);
  }

  #sendKeyText(terminal: Terminal, data: string, event: KeyboardEvent): void {
    const pending = this.#pendingCompositions.at(-1);
    // A key handled by xterm before the timer can go out with the syllable
    // ahead of queued input.
    if (pending) {
      // xterm reads the committed text from the textarea when its timer runs,
      // with everything typed after it. Cancelling the keydown suppresses its
      // keypress and the textarea's own edit (Enter's line break, a typed
      // character, Backspace), so only the queued output follows the text.
      // A caret key edits nothing, so `#fire` alone decides about cancelling it.
      if (!CustomKeyEventHandlerAddon.#CARET_KEYS.has(event.key)) {
        event.preventDefault();
      }
      pending.inputs.push(data);
    } else {
      terminal.input(data);
    }
  }

  #watchComposition(terminal: Terminal): void {
    const { textarea } = terminal;
    if (!textarea) {
      // open() creates the textarea and installs xterm's composition listeners.
      const restore = around(terminal, {
        open: (open) => (parent) => {
          open.call(terminal, parent);
          restore();
          this.#watchComposition(terminal);
        },
      });
      this.#disposer.push(restore);
      return;
    }

    const onEnd = (): void => {
      // xterm's compositionend listener registered its zero-delay timer first.
      // An empty compositionend can still be followed by committed text.
      // A new compositionstart can precede both timers and leaves both intact.
      // If two commits precede xterm's first timer, it sends both texts
      // together before the intervening queued input.
      const pending: PendingComposition = {
        inputs: [],
        timer: self.setTimeout(() => {
          while (pending.inputs.length) {
            const input = pending.inputs.shift();
            if (typeof input === "string") terminal.input(input);
            else input?.(terminal);
          }
          if (this.#pendingCompositions[0] === pending) {
            this.#pendingCompositions.shift();
          }
        }, 0),
      };
      this.#pendingCompositions.push(pending);
    };
    textarea.addEventListener("compositionend", onEnd);
    this.#disposer.push(
      () => {
        textarea.removeEventListener("compositionend", onEnd);
      },
      fixInputMethodText(terminal, textarea, this.currentPlatform),
    );
  }

  #registerWin32InputModeHandlers(terminal: Terminal): void {
    const setHandler = terminal.parser.registerCsiHandler(
        { final: "h", prefix: "?" },
        (params) => {
          if (
            params.some((parameter) => parameter === 9001) &&
            this.supportsWin32InputMode()
          ) {
            this.#win32InputMode ??= new Win32InputMode();
            this.#win32InputModeActive = true;
          }
          // Preserve xterm.js processing for this and every unrelated mode.
          return false;
        },
      ),
      resetHandler = terminal.parser.registerCsiHandler(
        { final: "l", prefix: "?" },
        (params) => {
          if (params.some((parameter) => parameter === 9001)) {
            this.#resetWin32InputMode();
          }
          return false;
        },
      );

    this.#disposer.push(
      () => {
        setHandler.dispose();
      },
      () => {
        resetHandler.dispose();
      },
    );
  }

  #resetWin32InputMode(): void {
    this.#win32InputModeActive = false;
    // Drop unsent records, including their keydowns. A queued keyup still
    // releases a previously sent key. A new DECSET can use the same pending
    // composition, so its timer stays until xterm has delivered the text.
    for (const pending of this.#pendingCompositions) {
      pending.inputs = pending.inputs.filter((input) => {
        if (typeof input === "string") return true;
        input(null);
        return false;
      });
    }
    this.#deadKey = "none";
    this.#deadKeyVirtualKey = 0;
    this.#deadKeyId = "";
    this.#clipboardChordCodes.clear();
    this.#altNumpad = "none";
    this.#altNumpadCodes.clear();
  }

  #matches(event: KeyboardEvent, mapping: Settings.Keymapping): boolean {
    return CustomKeyEventHandlerAddon.matches(
      mapping,
      event,
      this.currentPlatform,
    );
  }

  /**
   * Execute the action configured for a matched mapping. Returns `true` if
   * the event should be passed through to xterm after firing the action, or
   * `false` if the event should be suppressed.
   */
  #fire(
    terminal: Terminal,
    mapping: Settings.Keymapping,
    event: KeyboardEvent,
  ): boolean {
    switch (mapping.action) {
      case "ignore":
        // Suppress the event, send nothing.
        break;
      case "passthrough":
        // Yield to xterm.js as if no mapping matched.
        return true;
      case "sendToObsidian":
        // Suppress the event, send nothing. With key interception on, the
        // focused terminal's listener (`newFocusedKeyListener` in view.ts)
        // has run Obsidian's hotkey for the key and kept the keydown from
        // xterm.js. This case keeps the key from the shell when it gets here
        // all the same: with interception off and no Obsidian hotkey on it.
        return false;
      case "scrollLines": {
        // actionArg is a number; scroll that many lines (negative = up).
        terminal.scrollLines(mapping.actionArg);
        break;
      }
      case "scrollPages": {
        // actionArg is a number; scroll that many pages (negative = up).
        terminal.scrollPages(mapping.actionArg);
        break;
      }
      case "scrollToBottom":
        terminal.scrollToBottom();
        break;
      case "scrollToTop":
        terminal.scrollToTop();
        break;
      case "sendEscapeSequence":
        // Send ESC (\x1b) followed by actionArg.
        this.#sendKeyText(terminal, "\x1b" + mapping.actionArg, event);
        break;
      case "sendHexCode": {
        // actionArg is space-separated hex bytes, e.g. "01 0d".
        const chars = mapping.actionArg
          .trim()
          .split(/\s+/)
          .map((token) => parseInt(token, 16))
          .filter((n) => !isNaN(n))
          .map((n) => String.fromCharCode(n))
          .join("");
        if (chars) {
          this.#sendKeyText(terminal, chars, event);
        }
        break;
      }
      case "sendText": {
        // actionArg is sent as-is; escape sequences \\n, \\t, \\e, \\a are
        // interpreted as their corresponding control characters.
        const text = mapping.actionArg
          .replace(/\\n/g, "\n")
          .replace(/\\t/g, "\t")
          .replace(/\\e/g, "\x1b")
          .replace(/\\a/g, "\x07");
        this.#sendKeyText(terminal, text, event);
        break;
      }
      // No default
    }
    // xterm.js does not cancel a key that is kept from it, so the browser would
    // still move the textarea's caret. Only screen reader mode needs that: there
    // the textarea mirrors the input line, so its caret follows a key that the
    // shell gets and stays for every other one.
    const reachesShell =
      mapping.action === "sendEscapeSequence" ||
      mapping.action === "sendHexCode" ||
      mapping.action === "sendText";
    if (
      CustomKeyEventHandlerAddon.#CARET_KEYS.has(event.key) &&
      !(reachesShell && terminal.options.screenReaderMode)
    ) {
      event.preventDefault();
    }
    return false;
  }
}

export namespace CustomKeyEventHandlerAddon {
  /** What a keymapping is matched against: the key and its modifiers. */
  export interface KeyEvent {
    readonly key: string;
    readonly altKey: boolean;
    readonly ctrlKey: boolean;
    readonly metaKey: boolean;
    readonly shiftKey: boolean;
  }

  /**
   * Whether a keymapping applies to a key on a platform: the key and every
   * modifier must be the same, and a mapping with a platform applies only
   * there.
   *
   * @param mapping a keymapping
   * @param event the key
   * @param platform the platform the terminal runs on
   * @returns whether the mapping applies
   */
  export function matches(
    mapping: Settings.Keymapping,
    event: KeyEvent,
    platform: string,
  ): boolean {
    // Skip mappings that don't match the current platform
    if (mapping.platform !== null && mapping.platform !== platform) {
      return false;
    }
    return (
      event.key === mapping.key &&
      event.ctrlKey === mapping.ctrl &&
      event.altKey === mapping.alt &&
      event.metaKey === mapping.meta &&
      event.shiftKey === mapping.shift
    );
  }

  /**
   * Whether the terminal leaves a key to Obsidian: the first keymapping that
   * applies to it, as the terminal finds it, is Send to Obsidian.
   *
   * @param mappings the keymappings, in order
   * @param event the key
   * @param platform the platform the terminal runs on
   * @returns whether the key is Obsidian's
   */
  export function sendsToObsidian(
    mappings: readonly Settings.Keymapping[],
    event: KeyEvent,
    platform: string,
  ): boolean {
    return (
      mappings.find((mapping) => matches(mapping, event, platform))?.action ===
      "sendToObsidian"
    );
  }
}

/**
 * Whether the browser combines this key with a pending dead key: an
 * unmodified character key. Chords get no character event on Windows, and
 * modifier and navigation keys leave the dead key pending, as the OS does.
 */
function isWin32ComposableKeyEvent(event: KeyboardEvent): boolean {
  return (
    event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey
  );
}

/**
 * The physical key, which ties a key-up to its key-down. The virtual key can
 * differ between the two (NumLock or Shift on the numpad, a layout switch).
 * Keys without a `code` fall back to the virtual key: two such keys with the
 * same virtual key held at once share one entry, so the second key-up is not
 * sent. No `code` starts with `#`, so the two never collide.
 */
function win32KeyId(event: KeyboardEvent, virtualKey: number): string {
  return event.code || `#${String(virtualKey)}`;
}

/** Keep modifier-only records from changing xterm's user-input state. */
function isWin32ModifierKeyOnlyEvent(event: KeyboardEvent): boolean {
  const { key } = event;
  return (
    key === "Alt" ||
    key === "AltGraph" ||
    key === "Control" ||
    key === "ContextMenu" ||
    key === "Meta" ||
    key === "Shift"
  );
}

/**
 * Addon that scrolls to bottom when alt-screen mode exits.
 *
 * This ensures that after full-screen TUIs (e.g., Claude Code, vim, less)
 * close and exit alt-screen mode, the normal buffer is displayed at the bottom
 * of the viewport rather than at a possibly stale scroll position.
 */
export class AltScreenExitAddon implements ITerminalAddon {
  readonly #disposer = new Functions({ async: false, settled: true });

  public activate(terminal: Terminal): void {
    // Register a CSI handler for "?1049l" (alt-screen exit sequence).
    // When this sequence is received, schedule a scrollToBottom() via setTimeout(0)
    // to defer the scroll until after xterm has finished processing the buffer switch.
    const handler = terminal.parser.registerCsiHandler(
      { prefix: "?", final: "l" },
      (params) => {
        if (params[0] === 1049) {
          window.setTimeout(() => {
            terminal.scrollToBottom();
          }, 0);
        }
        // Return false so xterm still processes the sequence normally.
        return false;
      },
    );
    this.#disposer.push(() => {
      handler.dispose();
    });
  }

  public dispose(): void {
    this.#disposer.call();
  }
}

/**
 * Addon that preserves the scroll position across DEC 2026 synchronized output
 * blocks (begin: `\x1b[?2026h`, end: `\x1b[?2026l`).
 *
 * AI coding agents (e.g., pi, Claude Code) use synchronized output with ED2
 * (`\x1b[2J`) inside each block to atomically redraw their TUI. xterm.js 6.x
 * buffers row renders during the block but does not guard `ydisp`; when the
 * buffer is full and the user is scrolled up, `Buffer.scroll()` walks `ydisp`
 * toward 0 on each scroll call — the render at block-end sees this drifted
 * value and paints "topmost content" for one frame (scroll yank).
 *
 * This addon addresses that by saving `viewportY` and `baseY` at block entry
 * (`\x1b[?2026h`) and restoring the equivalent position at block exit
 * (`\x1b[?2026l`) via `queueMicrotask`, which fires after all synchronous
 * processing in the current task but before the next animation frame — so the
 * ydisp correction lands before xterm's buffered render fires and no visible
 * flash occurs.
 *
 * Workaround for xterm.js issue #5801 (fixed in upstream 7.x, not yet
 * available in the 6.x release line used by this plugin).
 */
export class SynchronizedOutputScrollAddon implements ITerminalAddon {
  readonly #disposer = new Functions({ async: false, settled: true });

  public activate(terminal: Terminal): void {
    let syncDepth = 0;
    let savedViewportY = 0;
    let savedBaseY = 0;
    let savedAtBottom = false;

    // Register handler for ?2026h (begin synchronized output).
    // On the outermost entry, snapshot the current scroll state so it can be
    // restored when the block ends.
    const beginHandler = terminal.parser.registerCsiHandler(
      { prefix: "?", final: "h" },
      (params) => {
        if (params[0] === 2026) {
          if (syncDepth === 0) {
            const { active } = terminal.buffer;
            savedViewportY = active.viewportY;
            savedBaseY = active.baseY;
            savedAtBottom = active.viewportY >= active.baseY;
          }
          syncDepth++;
        }
        // Return false so xterm still processes the sequence normally.
        return false;
      },
    );

    // Register handler for ?2026l (end synchronized output).
    // On the outermost exit, restore the saved scroll position after a tick so
    // that xterm has finished applying the buffered output.
    const endHandler = terminal.parser.registerCsiHandler(
      { prefix: "?", final: "l" },
      (params) => {
        if (params[0] === 2026 && syncDepth > 0) {
          syncDepth--;
          if (syncDepth === 0) {
            const vY = savedViewportY;
            const bY = savedBaseY;
            const atBottom = savedAtBottom;
            queueMicrotask(() => {
              if (atBottom) {
                terminal.scrollToBottom();
              } else {
                const { active } = terminal.buffer;
                // Adjust for baseY growth: content writes during the block push
                // old screen rows into scrollback, incrementing baseY. Preserve
                // the user's distance from the top of scrollback by shifting
                // viewportY by the same delta.
                const delta = active.baseY - bY;
                terminal.scrollToLine(
                  Math.min(Math.max(0, vY + delta), active.baseY),
                );
              }
            });
          }
        }
        // Return false so xterm still processes the sequence normally.
        return false;
      },
    );

    this.#disposer.push(() => {
      beginHandler.dispose();
      endHandler.dispose();
    });
  }

  public dispose(): void {
    this.#disposer.call();
  }
}

/** A notification of `ProgramStatusAddon` that waits for a frame or a timer. */
interface PendingNotification {
  readonly cancel: () => void;
  readonly window: Window;
}

/**
 * Addon that keeps what the program inside the terminal reports about itself
 * through the Program Status Protocol (OSC 7501): idle, working, done, needs
 * input or failed, with an optional message.
 *
 * Reports are validated by `parseProgramStatus` and held in a
 * `ProgramStatusStore`; nothing from a rejected report is applied. The only
 * bytes ever sent back are the fixed detection reply. The addon never touches
 * the DOM: the owner reads `status`, or is told through `onChange`, and
 * decides how to show it.
 *
 * Record lifetime follows the protocol: a new shell prompt (OSC 133 `A`) and
 * process exit drop Working and Needs input, a full reset (`ESC c`) drops
 * every record, and Done and Error stay.
 *
 * There is no switch on the addon: it listens from the moment it is loaded
 * on a terminal until it is disposed, and a terminal without it drops every
 * report and leaves the detection query unanswered. Whoever turns the
 * feature off disposes the addon, and what it was told goes with it.
 */
export class ProgramStatusAddon implements ITerminalAddon {
  readonly #disposer = new Functions({ async: false, settled: true });
  readonly #store = new ProgramStatusStore();
  #terminal: Terminal | null = null;
  /** The status `onChange` was last called with. */
  #notified: ProgramStatusAddon.Status | null = null;
  /**
   * The scheduled notification, when there is one: how to cancel it, and the
   * window that was asked for it.
   */
  #pending: PendingNotification | null = null;
  /** The user has looked since the last report. */
  #seen = false;
  /** A report arrived after the user looked: notify even if nothing differs. */
  #renotify = false;
  /**
   * A new shell prompt began after the last report, while a record was
   * kept, and `onPrompt` has not been told.
   */
  #prompted = false;
  /** A report was accepted since the last frame. */
  #reported = false;
  /** The process has ended. A restarted terminal gets a new addon. */
  #exited = false;
  #disposed = false;

  public constructor(protected readonly options: ProgramStatusAddon.Options) {}

  static #same(
    left: ProgramStatusAddon.Status | null,
    right: ProgramStatusAddon.Status | null,
  ): boolean {
    if (left === null || right === null) {
      return left === right;
    }
    return (
      left.state === right.state &&
      left.kind === right.kind &&
      left.progress === right.progress &&
      left.app === right.app &&
      left.title === right.title &&
      left.message === right.message
    );
  }

  static #text(text: string | null): string | null {
    if (text === null) {
      return null;
    }
    const shown = displayText(text);
    return shown === "" ? null : shown;
  }

  /** The most urgent live record, or `null`. */
  public get status(): ProgramStatusAddon.Status | null {
    const record = this.#store.mostUrgent();
    if (record === null) {
      return null;
    }
    return {
      app: this.#store.appOf(record),
      kind: record.kind,
      message: ProgramStatusAddon.#text(record.msg),
      progress: record.progress,
      state: record.state,
      title: ProgramStatusAddon.#text(record.title),
    };
  }

  public activate(terminal: Terminal): void {
    this.#terminal = terminal;
    const reportHandler = terminal.parser.registerOscHandler(
        7501,
        (payload) => {
          const result = parseProgramStatus(payload);
          if (result.type === "query") {
            // The only bytes ever written back; nothing in them comes from
            // a report.
            terminal.input(DETECTION_REPLY, false);
          } else if (this.#store.apply(result)) {
            if (result.type === "report") {
              // What the program says now is newer than the prompt before it.
              this.#prompted = false;
              this.options.onReport?.();
              // Every report is told at the frame, also one that changes
              // nothing shown; output parsed after the end is not.
              if (!this.#exited) {
                this.#reported = true;
              }
            }
            if (this.#exited) {
              // Output the process left behind, parsed after its end: it is
              // not working or waiting, and nothing follows to say so.
              this.#store.dropTransient();
            }
            // Only a report of the record that shows is news of it: one of
            // another record leaves what the user has seen as it was.
            if (
              result.type === "report" &&
              this.#seen &&
              this.#store.mostUrgent() === result.record
            ) {
              this.#seen = false;
              this.#renotify = true;
            }
            this.#schedule();
          }
          // Handled either way: xterm.js has nothing to do with OSC 7501.
          return true;
        },
      ),
      // OSC 133 `A` marks a new shell prompt: the program that was working
      // or waiting is gone. A record kept past it (Done, Error) is still
      // shown, and `onPrompt` hears of the prompt in the same frame.
      promptHandler = terminal.parser.registerOscHandler(133, (payload) => {
        if (payload.startsWith("A")) {
          const dropped = this.#store.dropTransient();
          if (
            this.options.onPrompt !== undefined &&
            this.#store.mostUrgent() !== null
          ) {
            this.#prompted = true;
          }
          if (dropped || this.#prompted) {
            this.#schedule();
          }
        }
        // Return false so anything else can still see the sequence.
        return false;
      }),
      // A full reset (`ESC c`, RIS) removes every record. A soft reset
      // (DECSTR) must not, and has no handler here.
      resetHandler = terminal.parser.registerEscHandler({ final: "c" }, () => {
        if (this.#store.reset()) {
          this.#schedule();
        }
        // Return false so xterm still performs the reset.
        return false;
      });
    this.#disposer.push(
      () => {
        reportHandler.dispose();
      },
      () => {
        promptHandler.dispose();
      },
      () => {
        resetHandler.dispose();
      },
    );
  }

  /**
   * The process ended: drop Working and Needs input, also from what is
   * still to be parsed of its output.
   */
  public processExited(): void {
    this.#exited = true;
    if (this.#store.dropTransient()) {
      this.#schedule();
    }
  }

  /**
   * The user looked at the tab. Does not remove Done or Error: records and
   * `status` stay as they are. The next report of the record that shows is
   * announced through `onChange` even when it leaves `status` identical, so
   * a second Done after the first was seen is not lost.
   */
  public markSeen(): void {
    this.#seen = true;
  }

  /**
   * The terminal is in another window now. A notification that waits for the
   * window it left is asked of the new one: the old window may close, and a
   * closed window runs neither its animation frames nor its timers.
   */
  public windowMigrated(): void {
    if (this.#pending !== null) {
      this.#schedule();
    }
  }

  public dispose(): void {
    this.#disposed = true;
    this.#pending?.cancel();
    this.#pending = null;
    this.#disposer.call();
    this.#terminal = null;
  }

  /**
   * Coalesces notifications: any number of changes before the next animation
   * frame end in one `onChange` call, and in none if the visible status ends
   * where it started. A hidden document gets no animation frames, so it uses
   * a timer instead. A request made of a window that the terminal has left,
   * or that has closed, is made again.
   */
  #schedule(): void {
    if (this.#disposed) {
      return;
    }
    const win = activeSelf(this.#terminal?.element),
      pending = this.#pending,
      flush = (): void => {
        this.#pending = null;
        this.#flush();
      };
    if (pending !== null) {
      if (pending.window === win && !win.closed) {
        return;
      }
      pending.cancel();
    }
    if (
      typeof win.requestAnimationFrame === "function" &&
      !win.document.hidden
    ) {
      const handle = win.requestAnimationFrame(flush);
      this.#pending = {
        cancel: (): void => {
          win.cancelAnimationFrame(handle);
        },
        window: win,
      };
    } else {
      const handle = win.setTimeout(flush, 0);
      this.#pending = {
        cancel: (): void => {
          win.clearTimeout(handle);
        },
        window: win,
      };
    }
  }

  #flush(): void {
    const { status } = this,
      forced = this.#renotify && status !== null,
      prompted = this.#prompted,
      reported = this.#reported;
    this.#renotify = false;
    this.#prompted = false;
    this.#reported = false;
    if (forced || !ProgramStatusAddon.#same(this.#notified, status)) {
      this.#notified = status;
      this.options.onChange(status);
    } else if (reported) {
      this.options.onRepeat?.(status);
    }
    // After the status: the prompt came after every report it holds.
    if (prompted) {
      this.options.onPrompt?.();
    }
  }
}
export namespace ProgramStatusAddon {
  export interface Options {
    /**
     * Called after the visible status changed. Coalesced: at most once per
     * animation frame. One exception to "changed": the first report of the
     * record that shows after `markSeen()` is announced even when it leaves
     * the status identical.
     */
    readonly onChange: (status: Status | null) => void;
    /**
     * Called when the shell marked a new prompt (OSC 133 `A`) after the
     * last report, while a record is kept: the program that made it has
     * ended, though Done and Error stay shown. In the frame of `onChange`
     * and after it, so the status it follows is the one announced; a report
     * after the prompt in the same frame cancels it. Not a status change:
     * `onChange` is not called for it.
     */
    readonly onPrompt?: (() => void) | undefined;
    /**
     * Called at the frame in place of `onChange` when a report was accepted
     * since the last frame and the status is as last announced: the program
     * said it again. Before `onPrompt`. Not after the process ended. Not a
     * status change.
     */
    readonly onRepeat?: ((status: Status | null) => void) | undefined;
    /**
     * Called as a report is parsed, before the frame that announces it: the
     * owner can note what was true when the program spoke. `onChange` or
     * `onRepeat` follows each report at the next frame, except after the
     * process ended. Not for a query, a clear or a prompt.
     */
    readonly onReport?: (() => void) | undefined;
  }
  export interface Status {
    readonly state: State;
    readonly kind: Kind | null;
    readonly progress: number | null;
    /** Inherited from the nearest ancestor record when the record has none. */
    readonly app: string | null;
    /** Already passed through `displayText`. */
    readonly title: string | null;
    /** Already passed through `displayText`. */
    readonly message: string | null;
  }
}

// Detects vault-relative .md file paths in the terminal and opens them in
// Obsidian's viewer on click, instead of the system default application.
//
// Supports two path formats that appear in terminal output:
//   1. Parenthesized (may contain spaces): (wiki/goals/My File.md)
//   2. Bare paths (no spaces):             wiki/some/file.md
export class VaultFileLinksAddon implements ITerminalAddon {
  readonly #disposer = new Functions({ async: false, settled: true });

  // Parenthesized paths: (path/to/file.md) — spaces inside are allowed
  static readonly #PAREN_REGEX = /\(([^)\n]+\.md)\)/g;

  // Bare space-free paths: path/to/file.md
  static readonly #BARE_REGEX =
    /(?:^|[\s"'])([^\s"'()[\]{}<>|\\:]+\.md)(?=[\s"'()[\]{}<>|\\:,;]|$)/gm;

  public constructor(
    protected readonly context: PluginContext,
    protected readonly fileLeaf: () => WorkspaceLeaf,
  ) {}

  public activate(terminal: Terminal): void {
    const {
      context: { app },
      fileLeaf,
    } = this;
    const open = (file: TFile): void => {
      (async (): Promise<void> => {
        const leaf = fileLeaf();
        // Reveal first: a leaf in a collapsed sidebar cannot take focus.
        await revealLeafWithoutFlash(app.workspace, leaf);
        // A tab closed during the wait is detached and would show nothing.
        const listed = app.workspace.getLeavesOfType(leaf.view.getViewType());
        if (!listed.includes(leaf)) return;
        await leaf.openFile(file, { active: true });
      })().catch((error: unknown) => {
        activeSelf(terminal.element).console.error(error);
      });
    };

    const disposable = terminal.registerLinkProvider({
      provideLinks: (
        bufferLineNumber: number,
        callback: (links: ILink[] | undefined) => void,
      ): void => {
        const line = terminal.buffer.active.getLine(bufferLineNumber - 1);
        if (!line) {
          callback([]);
          return;
        }

        const lineText = line.translateToString(true);
        const { links: parenLinks, ranges: parenRanges } =
          VaultFileLinksAddon.#processParenLinks(
            lineText,
            bufferLineNumber,
            app,
            open,
          );
        const bareLinks = VaultFileLinksAddon.#processBareLinks(
          lineText,
          bufferLineNumber,
          app,
          open,
          parenRanges,
        );
        callback([...parenLinks, ...bareLinks]);
      },
    });

    this.#disposer.push(() => {
      disposable.dispose();
    });
  }

  public dispose(): void {
    this.#disposer.call();
  }

  /** Converts a string character index to a 0-based visual terminal column,
   * counting double-width (CJK and ambiguous-width) characters as 2 columns. */
  static visualColumn(text: string, charIndex: number): number {
    let col = 0;
    for (let i = 0; i < charIndex && i < text.length;) {
      const cp = text.codePointAt(i) ?? 0;
      col += eastAsianWidth(cp, { ambiguousAsWide: true });
      i += cp > 0xffff ? 2 : 1;
    }
    return col;
  }

  static makeLink(
    lineText: string,
    filePath: string,
    textStart: number,
    bufferLineNumber: number,
    app: PluginContext["app"],
    open: (file: TFile) => void,
  ): ILink | null {
    // `Vault.getFileByPath` needs Obsidian 1.5.7, newer than `minAppVersion`.
    const file = app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) return null;
    const startX = this.visualColumn(lineText, textStart) + 1;
    const endX = this.visualColumn(lineText, textStart + filePath.length);
    return {
      range: {
        end: { x: endX, y: bufferLineNumber },
        start: { x: startX, y: bufferLineNumber },
      },
      text: filePath,

      activate(event: MouseEvent, _text: string): void {
        // xterm activates a link on any button; a paste click must not open it.
        if (event.button !== 0) return;
        open(file);
      },
    };
  }

  static #processParenLinks(
    lineText: string,
    bufferLineNumber: number,
    app: PluginContext["app"],
    open: (file: TFile) => void,
  ): {
    links: readonly ILink[];
    ranges: readonly { readonly start: number; readonly end: number }[];
  } {
    const links: ILink[] = [];
    const ranges: { readonly start: number; readonly end: number }[] = [];
    for (const match of lineText.matchAll(this.#PAREN_REGEX)) {
      if (!match[1]) continue;
      const link = this.makeLink(
        lineText,
        match[1],
        match.index + 1,
        bufferLineNumber,
        app,
        open,
      );
      if (link) links.push(link);
      ranges.push({
        start: match.index + 1,
        end: match.index + 1 + match[1].length,
      });
    }
    return { links, ranges };
  }

  static #processBareLinks(
    lineText: string,
    bufferLineNumber: number,
    app: PluginContext["app"],
    open: (file: TFile) => void,
    parenRanges: readonly { readonly start: number; readonly end: number }[],
  ): readonly ILink[] {
    const links: ILink[] = [];
    for (const match of lineText.matchAll(this.#BARE_REGEX)) {
      if (!match[1]) continue;
      const prefixLen = match[0].length - match[1].length;
      const bareStart = match.index + prefixLen;
      const bareEnd = bareStart + match[1].length;
      if (parenRanges.some((r) => bareStart >= r.start && bareEnd <= r.end))
        continue;
      const link = this.makeLink(
        lineText,
        match[1],
        bareStart,
        bufferLineNumber,
        app,
        open,
      );
      if (link) links.push(link);
    }
    return links;
  }
}
