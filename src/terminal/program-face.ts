/**
 * Which logo a terminal's tab shows, from what the terminal says of its
 * program: the program the PTY host finds in the foreground
 * (`foreground-program.ts`), and the `app` a program names itself by with
 * OSC 7501.
 *
 * What the program names itself wins; then the program found in the
 * foreground; then none, and the tab shows the terminal's own icon.
 *
 * A program found in the foreground shows only once it has stayed there for
 * {@link PROGRAM_FACE_DWELL_MILLISECONDS}, so `ls` or `git status` never
 * make the icon blink. The wait is for the logo, not for the argv: a
 * program that starts through `env` and `node` and then sets its title is
 * the same logo three times and waits once. Going back to the terminal's
 * icon is at once, and so is a logo a program names itself by: a program
 * that says so is not a short command.
 *
 * The host numbers each foreground process group. Within one group the
 * argv may change without the program changing: a process title, or `npm
 * exec` after `node …/npx`. There a logo gives way only to another logo,
 * and an argv of no logo keeps the one shown, or the one that waits, except
 * a shell's: a program that execs a shell (`exec bash`) has ended. A new
 * group of no logo, or the shell, takes the logo away at once.
 *
 * The `app` a program names itself by belongs to the group that was in
 * front when it was said, and shows only while that group is in front and
 * is not a shell: not after the program has ended, even when its status is
 * announced a frame later; not under a nested shell; again when the same
 * job comes back with `fg`. An `app` said before the host's first line
 * belongs to the first group it reports. A terminal whose host never
 * reports (Windows, or a terminal opened while Program icon was off) keeps
 * the `app` until the shell marks a new prompt (OSC 133 `A`) or the process
 * exits. Where the host reports, a prompt drops the `app` of the group in
 * front if that group is no shell (ssh, a container, tmux) and no line of
 * another front follows within {@link PROGRAM_NAME_PROMPT_MILLISECONDS}: the
 * prompt is then a remote shell's, under the program that named itself.
 *
 * Pure but for the timer it is given: it knows nothing of the view.
 */
import type { ForegroundProgram } from "./foreground-program.js";
import {
  isShellProgram,
  resolveProgramFace,
  resolveReportedApp,
} from "./program-names.js";
import type { TabFaceName } from "./tab-faces.js";

/** How long a program found in the foreground waits before its logo shows. */
export const PROGRAM_FACE_DWELL_MILLISECONDS = 250;

/**
 * How long a prompt waits for the host to say that a shell took the
 * foreground: the host reports a nested shell 50 ms and a poll after the
 * prompt, the terminal's own shell in the same turn.
 */
export const PROGRAM_NAME_PROMPT_MILLISECONDS = 250;

export interface ProgramFaceTrackerOptions<H = unknown> {
  /** Called when the face changes, with the new one; `null` is the terminal's icon. */
  readonly onChange: (face: TabFaceName | null) => void;
  readonly setTimeout: (callback: () => void, milliseconds: number) => H;
  readonly clearTimeout: (handle: H) => void;
}

/**
 * Who is in front, as the host last said: `null` before its first line, the
 * shell, or a process group by its number. A line without a number is a
 * group of its own, numbered below zero here.
 */
type Front = number | "shell" | null;

/** What a program named itself by, and the front it was said under. */
interface ReportedApp {
  readonly face: TabFaceName;
  readonly front: Front;
}

/** The face of one tab, as its terminal's program changes. */
export class ProgramFaceTracker<H = unknown> {
  /** The face of the program found in the foreground, once it stayed. */
  #stable: TabFaceName | null = null;
  /** The face that waits to become `#stable`, and its timer. */
  #pending: { readonly face: TabFaceName; readonly handle: H } | null = null;
  /** What the program names itself by, and under which front. */
  #app: ReportedApp | null = null;
  /** The front of the last status heard, until it is announced. */
  #heard: { readonly front: Front } | null = null;
  /** The timer that drops what the program named itself by, after a prompt. */
  #drop: { readonly handle: H } | null = null;
  #front: Front = null;
  /** Whether the group in front is a shell by its argv: a nested one. */
  #frontIsShell = false;
  /** The number the next line without one gets, counting down from -1. */
  #unnumbered = 0;
  #shown: TabFaceName | null = null;
  #disposed = false;

  public constructor(
    protected readonly options: ProgramFaceTrackerOptions<H>,
  ) {}

  /** The face the tab shows now; `null` is the terminal's icon. */
  public get face(): TabFaceName | null {
    return this.#shown;
  }

  /**
   * The group what the program named itself by belongs to, for the tracker
   * after this one: the host's number; `null` before the host's first line;
   * `undefined` with no name, while a prompt is about to drop it, or for a
   * front the host gave no number (the shell, a line without one).
   */
  public get nameGroup(): number | null | undefined {
    const app = this.#app;
    if (app === null || this.#drop !== null) return undefined;
    const { front } = app;
    if (front === null) return null;
    return typeof front === "number" && front > 0 ? front : undefined;
  }

  /**
   * The PTY host reports the program in the foreground. The shell's line
   * (no argv, no group) takes the logo away at once, and so does a new
   * group whose argv names no logo. In the same group, an argv of no logo
   * changes nothing, except a shell's (`exec bash`): it takes the logo
   * away, shown or waiting.
   */
  public detected(program: ForegroundProgram): void {
    if (this.#disposed) return;
    const { argv, group } = program,
      front: Front =
        group ?? (argv.length === 0 ? "shell" : --this.#unnumbered),
      same = typeof front === "number" && front === this.#front,
      face = resolveProgramFace(argv);
    // The job left the foreground: suspended or ended, it keeps its name.
    if (!same) this.#cancelDrop();
    if (this.#front === null) {
      // Said before the host spoke: it is the first front's.
      if (this.#app?.front === null) {
        this.#app = { face: this.#app.face, front };
      }
      if (this.#heard?.front === null) {
        this.#heard = { front };
      }
    }
    this.#front = front;
    this.#frontIsShell = front === "shell" || isShellProgram(argv);
    if (face === null) {
      if (!same || this.#frontIsShell) {
        this.#cancel();
        this.#stable = null;
      }
    } else if (face === this.#stable) {
      this.#cancel();
    } else if (this.#pending?.face !== face) {
      this.#cancel();
      const handle = this.options.setTimeout(() => {
        if (this.#disposed || this.#pending?.handle !== handle) return;
        this.#pending = null;
        this.#stable = face;
        this.#update();
      }, PROGRAM_FACE_DWELL_MILLISECONDS);
      this.#pending = { face, handle };
    }
    this.#update();
  }

  /**
   * A program's OSC 7501 status was parsed now. What `reported` announces
   * of it later, at the next frame, belongs to the front of now: the host
   * may have reported the next program in between.
   */
  public heard(): void {
    if (this.#disposed) return;
    this.#heard = { front: this.#front };
  }

  /**
   * What the program says of itself, new or said again: the `app` of its
   * OSC 7501 status, or `null` with no status or no `app`. It belongs to
   * the front when the last status was heard, or with none heard since the
   * last call, to the front of now. One the table does not know leaves the
   * program found in the foreground.
   */
  public reported(app: string | null): void {
    if (this.#disposed) return;
    this.#cancelDrop();
    const face = app === null ? null : resolveReportedApp(app),
      heard = this.#heard;
    this.#heard = null;
    this.#app =
      face === null
        ? null
        : { face, front: heard === null ? this.#front : heard.front };
    this.#update();
  }

  /**
   * The shell marked a new prompt (OSC 133 `A`) after the last status. In a
   * terminal whose host has not reported, the program that named itself is
   * gone. Where the host reports, the front tells: under a shell, or with a
   * name of another group, a job that the user suspended keeps its name for
   * `fg`. With the name's own group in front and no shell, the prompt is a
   * remote shell's (ssh, a container) or came before the host's line of the
   * terminal's shell: the name goes after
   * {@link PROGRAM_NAME_PROMPT_MILLISECONDS}, unless a line of another front
   * or a status comes first.
   *
   * @returns whether what the program named itself by was dropped now, or
   *   there was none
   */
  public prompted(): boolean {
    if (this.#disposed) return true;
    const app = this.#app;
    if (app === null) return true;
    if (this.#front === null) {
      this.#app = null;
      this.#update();
      return true;
    }
    if (!this.#frontIsShell && app.front === this.#front) {
      this.#cancelDrop();
      const handle = this.options.setTimeout(() => {
        if (this.#disposed || this.#drop?.handle !== handle) return;
        this.#drop = null;
        this.#app = null;
        this.#update();
      }, PROGRAM_NAME_PROMPT_MILLISECONDS);
      this.#drop = { handle };
    }
    return false;
  }

  /**
   * What the program named itself by under the tracker before this one: its
   * `app`, and the host's number of its group, or `null` where it was not
   * bound to one. With a number it shows once the host reports that group in
   * front; with `null`, at once, and it belongs to the first group reported.
   */
  public resume(app: string | null, group: number | null): void {
    if (this.#disposed) return;
    this.#cancelDrop();
    const face = app === null ? null : resolveReportedApp(app);
    this.#heard = null;
    this.#app = face === null ? null : { face, front: group };
    this.#update();
  }

  /** The terminal's process exited, or another terminal took its place. */
  public reset(): void {
    if (this.#disposed) return;
    this.#cancel();
    this.#cancelDrop();
    this.#stable = null;
    this.#app = null;
    this.#heard = null;
    this.#front = null;
    this.#frontIsShell = false;
    this.#update();
  }

  /** Stops the timers. Every later call does nothing. */
  public dispose(): void {
    this.#cancel();
    this.#cancelDrop();
    this.#disposed = true;
  }

  /** The face the program named itself by, if its front is in front now. */
  #appFace(): TabFaceName | null {
    const app = this.#app;
    if (app === null) return null;
    if (app.front === null) return this.#front === null ? app.face : null;
    return app.front === this.#front &&
      typeof app.front === "number" &&
      !this.#frontIsShell
      ? app.face
      : null;
  }

  #cancel(): void {
    const pending = this.#pending;
    if (pending === null) return;
    this.#pending = null;
    this.options.clearTimeout(pending.handle);
  }

  #cancelDrop(): void {
    const drop = this.#drop;
    if (drop === null) return;
    this.#drop = null;
    this.options.clearTimeout(drop.handle);
  }

  #update(): void {
    const face = this.#appFace() ?? this.#stable;
    if (face === this.#shown) return;
    this.#shown = face;
    this.options.onChange(face);
  }
}
