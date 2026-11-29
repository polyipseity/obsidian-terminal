/**
 * The foreground program of a terminal, as the Unix PTY host reports it.
 *
 * When asked at spawn, the host (`unix_pseudoterminal.py`) writes one JSON
 * line to descriptor {@link FOREGROUND_FD} whenever the program in the
 * terminal's foreground changes: `{"v":1,"argv":["node","/x/bin/pi"],"g":1}`
 * for a program, `{"v":1,"argv":[]}` when the shell is back in front. The
 * argv is raw: at most {@link FOREGROUND_LIMITS}.`items` items of at most
 * `itemLength` characters each. The host sends `_=`, `=` or `-=` in place of
 * an item with a `=`, so no byte after a `=` arrives; it sends `[]` when
 * argv[0] has a `=`, and ends the argv at an item of only whitespace. A
 * program that writes its title past its argv area, over its environment,
 * can still leave the end of a value that has no `=` in an item.
 * `g` numbers the foreground process group: the same number is the same
 * program, which may have changed its argv (a process title, `npm` after
 * `npx`), and a new number a new one. A group whose argv cannot be read has
 * its number and no argv. `g` is optional: a line without it is read as a
 * group of its own.
 *
 * Argv can hold secrets (`mysql -pSECRET`), so nothing here logs, stores or
 * rethrows what it reads: a line that does not parse is dropped silently, as
 * the error of `JSON.parse` would quote it.
 *
 * Pure: no stream, no timer, no Node module.
 */

/**
 * What is in the foreground of a terminal. Empty `argv` and no `group`: the
 * shell.
 */
export interface ForegroundProgram {
  readonly argv: readonly string[];
  /**
   * The host's number for the foreground process group, from 1; never its
   * id. Absent on the shell's line.
   */
  readonly group?: number;
}

/** Hears the foreground program of a terminal. */
export type ForegroundProgramListener = (program: ForegroundProgram) => void;

/** What a report may hold, and how long a line the decoder keeps. */
export interface ForegroundLimits {
  /** Argv items: argv[0] and the four after it. */
  readonly items: 5;
  /** Characters (code points) in one item, as the host cuts them. */
  readonly itemLength: 128;
  /** Characters of a line not yet ended. Every valid line is shorter. */
  readonly lineBytes: 8192;
}

/** The descriptor of the host that carries the reports, host to plugin only. */
export const FOREGROUND_FD = 4;

/** Asks the host for the reports; its value is {@link FOREGROUND_FD}. */
export const FOREGROUND_FD_ENVIRONMENT_VARIABLE =
  "OBSIDIAN_TERMINAL_FOREGROUND_FD";

/**
 * Five items of 128 characters, each one escaped as a surrogate pair
 * (12 bytes per character), are 7680 bytes of JSON plus its frame and a
 * group number of at most 16 digits, so a valid line never reaches
 * `lineBytes`. The lines are ASCII: a character is a byte.
 */
export const FOREGROUND_LIMITS: ForegroundLimits = Object.freeze({
  itemLength: 128,
  items: 5,
  lineBytes: 8192,
});

/** The version of the line format this parser reads. */
const FOREGROUND_MESSAGE_VERSION = 1;

/** `Array.isArray` narrows `unknown` to `any[]`; this keeps the items `unknown`. */
function isArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/**
 * True for a string of at most `itemLength` code points. The host cuts code
 * points, and a character outside the Basic Multilingual Plane is two UTF-16
 * units here.
 */
function isArgvItem(value: unknown): value is string {
  if (typeof value !== "string") return false;
  // Never more code points than UTF-16 units.
  if (value.length <= FOREGROUND_LIMITS.itemLength) return true;
  let count = 0;
  for (const _character of value) {
    if (++count > FOREGROUND_LIMITS.itemLength) return false;
  }
  return true;
}

/** The argv of a report, or `null` if it is not one. */
function argvOf(argv: unknown): string[] | null {
  if (!isArray(argv) || argv.length > FOREGROUND_LIMITS.items) return null;
  const ret: string[] = [];
  for (const item of argv) {
    if (!isArgvItem(item)) return null;
    ret.push(item);
  }
  return ret;
}

/** True for a group number: a whole number from 1 that a double holds exactly. */
function isGroupNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** The report a parsed line holds, or `null` if it holds none. */
function reportOf(value: unknown): ForegroundProgram | null {
  if (
    typeof value !== "object" ||
    value === null ||
    !("v" in value) ||
    value.v !== FOREGROUND_MESSAGE_VERSION ||
    !("argv" in value)
  ) {
    return null;
  }
  const argv = argvOf(value.argv);
  if (argv === null) return null;
  if (!("g" in value)) return Object.freeze({ argv: Object.freeze(argv) });
  const { g } = value;
  return isGroupNumber(g)
    ? Object.freeze({ argv: Object.freeze(argv), group: g })
    : null;
}

/**
 * Parses one line without its newline. Anything but a version 1 report with
 * an argv of at most 5 strings of at most 128 characters, and, if it has a
 * `g`, a whole number from 1, gives `null`. The result and its argv are
 * frozen.
 */
export function parseForegroundProgram(line: string): ForegroundProgram | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    // The error quotes the line, which can hold argv: never log it.
    return null;
  }
  return reportOf(value);
}

/**
 * Splits the reports out of the chunks a stream gives. A line longer than
 * `lineBytes` is dropped up to its newline, and the line after it is read.
 */
export class ForegroundProgramDecoder {
  readonly #decoder = new TextDecoder();
  #partial = "";
  /** True while the rest of an overlong line is being skipped. */
  #skipping = false;

  public push(chunk: Uint8Array | string): readonly ForegroundProgram[] {
    const text =
        typeof chunk === "string"
          ? chunk
          : this.#decoder.decode(chunk, { stream: true }),
      ret: ForegroundProgram[] = [];
    let start = 0;
    for (
      let end = text.indexOf("\n");
      end !== -1;
      end = text.indexOf("\n", start)
    ) {
      const line = `${this.#partial}${text.slice(start, end)}`,
        skipping = this.#skipping;
      start = end + 1;
      this.#partial = "";
      this.#skipping = false;
      if (skipping || line.length > FOREGROUND_LIMITS.lineBytes) continue;
      const program = parseForegroundProgram(line);
      if (program !== null) ret.push(program);
    }
    if (!this.#skipping) {
      const partial = `${this.#partial}${text.slice(start)}`;
      if (partial.length > FOREGROUND_LIMITS.lineBytes) {
        this.#partial = "";
        this.#skipping = true;
      } else {
        this.#partial = partial;
      }
    }
    return ret;
  }
}
