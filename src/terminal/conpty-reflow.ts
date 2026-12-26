/**
 * Keeps xterm.js's cursor on the row ConPTY uses after a column change.
 *
 * ConPTY holds its own copy of the screen and no scrollback: in VT mode its
 * buffer is exactly as tall as the window. On a resize it reflows that copy
 * (`TextBuffer::Reflow` in Windows Terminal's `textBuffer.cpp`): rows that no
 * longer fit drop off the top, and when lines unwrap, its cursor moves up and
 * blank rows appear at the bottom. xterm.js reflows its scrollback too and, on
 * a wider terminal, pulls scrollback rows back into view, so its cursor stays
 * on its row. After a pane is narrowed and widened again, the two cursors are
 * rows apart, and ConPTY writes the next output on its own row: over lines the
 * terminal shows. With `cmd.exe` on Windows 11 24H2, the echo of the next
 * command lands on ConPTY's row.
 *
 * Windows Terminal places its viewport after a reflow so that it stays in step
 * with ConPTY. {@link ConPtyReflow} does the same for xterm.js: it replays
 * ConPTY's reflow on a model of its screen ({@link reflowConPtyScreen}) and
 * moves xterm.js's viewport over the rows xterm.js reflowed, so that its
 * cursor lands on ConPTY's row. Rows go back into the scrollback, or come back
 * from it, and blank rows are added or dropped below the cursor; no text
 * changes. xterm.js moves its cursor as if every row it rewrapped were above
 * it, so the cursor is first put back on its text.
 *
 * The console host built into Windows also repaints its screen after a resize,
 * over the rows xterm.js shows. Where ConPTY's top line is only the rest of a
 * line whose start dropped off its top, those rows first go into the
 * scrollback, with ConPTY's line in their place: the whole line stays above
 * the repaint, and the rest ConPTY kept shows once more below it.
 *
 * Moving the viewport needs xterm.js internals: `_core._bufferService` and its
 * normal buffer. Each is checked before use, and the plain resize runs when
 * one is missing.
 */
import type {
  IBuffer,
  IBufferCell,
  IDisposable,
  IMarker,
  Terminal,
} from "@xterm/xterm";

/**
 * The first Windows build whose ConPTY leaves line reflow to the terminal.
 * Below it, xterm.js does not reflow on resize and guesses which lines wrap,
 * because that ConPTY re-sends wrapped lines itself.
 */
export const CONPTY_REFLOW_BUILD_NUMBER = 21376;

/** One glyph of a {@link ConPtyRow}. */
export interface ConPtyGlyph {
  /** Columns the glyph takes: 2 for a wide character. */
  readonly width: 1 | 2;
  /** A space, or a cell never written: ConPTY drops these at a row's end. */
  readonly blank: boolean;
}

/** One row of ConPTY's screen. */
export interface ConPtyRow {
  /** Glyphs from the first column on; columns past them are blank. */
  readonly glyphs: readonly ConPtyGlyph[];
  /** The text goes on in the next row: the row wrapped. */
  readonly wrapForced: boolean;
  /** A wide glyph did not fit in the last column and went to the next row. */
  readonly padded: boolean;
}

/** ConPTY's screen as far as reflowing it needs: text layout and cursor. */
export interface ConPtyScreen {
  readonly columns: number;
  /** All rows of the screen, top to bottom. ConPTY has no scrollback. */
  readonly rows: readonly ConPtyRow[];
  readonly cursorX: number;
  readonly cursorY: number;
}

const BLANK: ConPtyGlyph = Object.freeze({ blank: true, width: 1 });

interface MutableRow {
  readonly glyphs: ConPtyGlyph[];
  wrapForced: boolean;
  padded: boolean;
}

function blankRow(): MutableRow {
  return { glyphs: [], padded: false, wrapForced: false };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Columns ConPTY reflows from a row: `ROW::MeasureRight`. */
function measureRight(row: ConPtyRow, columns: number): number {
  if (row.wrapForced) {
    return row.padded ? columns - 1 : columns;
  }
  let column = 0,
    end = 0;
  for (const glyph of row.glyphs) {
    column += glyph.width;
    if (!glyph.blank) {
      end = column;
    }
  }
  return Math.min(end, columns);
}

/** The glyph starting at `column`, blank past the row's glyphs. */
function glyphsFrom(
  row: ConPtyRow,
  column: number,
): { readonly index: number; readonly column: number } {
  let start = 0;
  for (let index = 0; index < row.glyphs.length; ++index) {
    if (start >= column) {
      return { column: start, index };
    }
    start += row.glyphs[index]?.width ?? 1;
  }
  return { column: Math.max(start, column), index: row.glyphs.length };
}

/**
 * Copy glyphs from `source` columns `[sourceBegin, sourceLimit)` into `target`
 * from column `columnBegin`, as `ROW::CopyTextFrom` does: a glyph that does not
 * fit ends the copy, and the target is then full.
 */
function copyText(
  source: ConPtyRow,
  sourceBegin: number,
  sourceLimit: number,
  target: MutableRow,
  columnBegin: number,
  columns: number,
): { readonly sourceEnd: number; readonly columnEnd: number } {
  if (sourceBegin >= sourceLimit) {
    return { columnEnd: columnBegin, sourceEnd: sourceLimit };
  }
  let { column: sourceColumn, index } = glyphsFrom(source, sourceBegin),
    column = columnBegin;
  while (sourceColumn < sourceLimit) {
    const glyph = source.glyphs[index] ?? BLANK;
    if (column + glyph.width > columns) {
      // `ROW::CopyTextFrom` reports the row full when a glyph is left over.
      target.padded = column < columns;
      return { columnEnd: columns, sourceEnd: sourceColumn };
    }
    target.glyphs.push(glyph);
    column += glyph.width;
    sourceColumn += glyph.width;
    ++index;
  }
  return { columnEnd: column, sourceEnd: sourceColumn };
}

/**
 * ConPTY's screen after it is resized to `columns` by `rows`: a port of
 * `TextBuffer::Reflow` for a buffer exactly as tall as the window.
 *
 * Rows are rewrapped from the top. Trailing blanks of an unwrapped row are
 * dropped, the cursor's row keeps the cells up to the cursor, and when the
 * text needs more rows than there are, the rows at the top drop off, though
 * never the cursor's.
 */
export function reflowConPtyScreen(
  screen: ConPtyScreen,
  columns: number,
  rows: number,
): ConPtyScreen {
  return reflowScreen(screen, columns, rows).screen;
}

/**
 * {@link reflowConPtyScreen}, and whether text below the cursor dropped off the
 * bottom: ConPTY keeps the cursor's row on the screen before any text below it.
 */
function reflowScreen(
  screen: ConPtyScreen,
  columns: number,
  rows: number,
): { readonly screen: ConPtyScreen; readonly cut: boolean } {
  const oldColumns = screen.columns,
    oldRows = screen.rows,
    cursorX = clamp(screen.cursorX, 0, oldColumns - 1),
    cursorY = clamp(screen.cursorY, 0, oldRows.length - 1);
  let lastRowWithText = 0;
  for (let y = oldRows.length - 1; y > 0; --y) {
    const row = oldRows[y];
    if (row && measureRight(row, oldColumns) > 0) {
      lastRowWithText = y;
      break;
    }
  }
  const oldHeight = Math.max(lastRowWithText, cursorY) + 1,
    newRows = Array.from({ length: rows }, blankRow),
    rowAt = (y: number): MutableRow => {
      const index = y % rows;
      return (newRows[index] ??= blankRow());
    };
  let newX = 0,
    newY = 0,
    newYLimit = Infinity,
    newCursorX = 0,
    newCursorY = 0,
    cut = false,
    oldY = 0;
  for (; oldY < oldHeight && newY < newYLimit; ++oldY) {
    const oldRow = oldRows[oldY] ?? blankRow();
    let limit = measureRight(oldRow, oldColumns);
    if (oldY === cursorY) {
      limit = Math.max(limit, cursorX + 1);
    }
    let oldX = 0;
    do {
      if (newX >= columns) {
        rowAt(newY).wrapForced = true;
        newX = 0;
        ++newY;
      }
      if (newY >= rows && newX === 0) {
        // Never write over the cursor's row.
        if (newY >= newYLimit) {
          cut = true;
          break;
        }
        newRows[newY % rows] = blankRow();
      }
      const { columnEnd, sourceEnd } = copyText(
        oldRow,
        oldX,
        limit,
        rowAt(newY),
        newX,
        columns,
      );
      if (oldY === cursorY && cursorX >= oldX) {
        newCursorX = Math.min(cursorX - oldX + newX, columns - 1);
        newCursorY = newY;
        newYLimit = newY + rows;
      }
      oldX = sourceEnd;
      newX = columnEnd;
    } while (oldX < limit);
    if (!oldRow.wrapForced) {
      newX = 0;
      ++newY;
    }
  }
  if (newX !== 0) {
    ++newY;
  }
  let firstRow = 0;
  if (newY > rows) {
    firstRow = newY % rows;
    newCursorY = (newCursorY - firstRow + rows) % rows;
  }
  const rotated = [...newRows.slice(firstRow), ...newRows.slice(0, firstRow)];
  return {
    cut: cut || oldY < oldHeight,
    screen: {
      columns,
      cursorX: newCursorX,
      cursorY: newCursorY,
      rows: rotated.map(({ glyphs, padded, wrapForced }) => ({
        glyphs: [...glyphs],
        padded,
        wrapForced,
      })),
    },
  };
}

/**
 * The model of ConPTY's screen that xterm.js's visible rows give: ConPTY's
 * buffer is the window, and its top row starts a line, as ConPTY has no row
 * above it.
 */
export function readConPtyScreen(
  buffer: IBuffer,
  columns: number,
  rows: number,
): ConPtyScreen {
  const top = buffer.baseY,
    screenRows: ConPtyRow[] = [];
  let cell: IBufferCell | undefined;
  for (let y = 0; y < rows; ++y) {
    const line = buffer.getLine(top + y),
      glyphs: ConPtyGlyph[] = [];
    let lastEmpty = false;
    if (line) {
      for (let x = 0; x < columns; ++x) {
        cell = line.getCell(x, cell);
        if (!cell) {
          break;
        }
        const width = cell.getWidth();
        if (width === 0) {
          continue;
        }
        const chars = cell.getChars();
        lastEmpty = chars === "";
        glyphs.push({
          blank: chars === "" || chars === " ",
          width: width === 2 ? 2 : 1,
        });
      }
    }
    const next = y + 1 < rows ? buffer.getLine(top + y + 1) : void 0,
      wrapForced = next?.isWrapped ?? false,
      nextWide = next?.getCell(0)?.getWidth() === 2;
    screenRows.push({
      glyphs,
      padded: wrapForced && lastEmpty && nextWide,
      wrapForced,
    });
  }
  return {
    columns,
    cursorX: clamp(buffer.cursorX, 0, columns - 1),
    cursorY: clamp(buffer.cursorY, 0, rows - 1),
    rows: screenRows,
  };
}

/**
 * Whether xterm.js reflows on resize with these options while ConPTY runs:
 * the test of xterm.js's `Buffer._isReflowEnabled`.
 */
export function xtermReflowsForConPty(terminal: Terminal): boolean {
  const { windowsPty } = terminal.options,
    buildNumber = windowsPty?.buildNumber;
  return (
    windowsPty?.backend === "conpty" &&
    (!buildNumber || buildNumber >= CONPTY_REFLOW_BUILD_NUMBER)
  );
}

interface XtermLines {
  readonly length: number;
  get: (index: number) => unknown;
  splice: (start: number, deleteCount: number, ...items: unknown[]) => void;
}

interface XtermBuffer {
  ybase: number;
  ydisp: number;
  y: number;
  savedY: number;
  readonly lines: XtermLines;
  getNullCell: () => unknown;
}

interface XtermBufferService {
  readonly isUserScrolling: boolean;
  readonly buffers: { readonly active: unknown; readonly normal: unknown };
  scroll: (eraseAttr: unknown, isWrapped?: boolean) => void;
}

function property(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) {
    return void 0;
  }
  const ret: unknown = Reflect.get(value, key);
  return ret;
}

function isXtermLines(value: unknown): value is XtermLines {
  return (
    typeof property(value, "length") === "number" &&
    typeof property(value, "get") === "function" &&
    typeof property(value, "splice") === "function"
  );
}

function isXtermBuffer(value: unknown): value is XtermBuffer {
  return (
    typeof property(value, "ybase") === "number" &&
    typeof property(value, "ydisp") === "number" &&
    typeof property(value, "y") === "number" &&
    typeof property(value, "savedY") === "number" &&
    typeof property(value, "getNullCell") === "function" &&
    isXtermLines(property(value, "lines"))
  );
}

function isXtermBufferService(value: unknown): value is XtermBufferService {
  const buffers = property(value, "buffers");
  return (
    typeof property(value, "isUserScrolling") === "boolean" &&
    typeof property(value, "scroll") === "function" &&
    typeof buffers === "object" &&
    buffers !== null &&
    "active" in buffers &&
    "normal" in buffers
  );
}

/** xterm.js's buffer service, or `undefined` when its shape is not known. */
function bufferService(terminal: Terminal): XtermBufferService | undefined {
  const service = property(property(terminal, "_core"), "_bufferService");
  return isXtermBufferService(service) ? service : void 0;
}

/** A row that holds nothing: no text and not part of a wrapped line. */
function isEmptyLine(line: unknown): boolean {
  const getTrimmedLength = property(line, "getTrimmedLength");
  return (
    property(line, "isWrapped") === false &&
    typeof getTrimmedLength === "function" &&
    Reflect.apply(getTrimmedLength, line, []) === 0
  );
}

/**
 * Move the visible rows of the normal buffer `shift` rows down the text: into
 * the scrollback when positive, back out of it when negative. The cursor and
 * the saved cursor stay on their text; xterm.js counts the saved cursor's row
 * from the top of the buffer, not of the screen. Returns the rows moved.
 */
function shiftViewport(
  service: XtermBufferService,
  buffer: XtermBuffer,
  rows: number,
  shift: number,
): number {
  if (shift > 0) {
    // As a line feed on the bottom row: rows go into the scrollback, blank
    // rows come in at the bottom, and xterm.js trims and scrolls as it does.
    const eraseAttr = buffer.getNullCell();
    for (let moved = 0; moved < shift; ++moved) {
      const { ybase } = buffer;
      service.scroll(eraseAttr);
      buffer.y = Math.max(buffer.y - 1, 0);
      if (buffer.ybase === ybase) {
        // The scrollback was full and lost its first line: every line moved up.
        buffer.savedY = Math.max(buffer.savedY - 1, 0);
      }
    }
    return shift;
  }
  // Rows come back from the scrollback only for blank rows below the cursor.
  const bottom = buffer.ybase + rows;
  let moved = 0;
  while (
    moved < -shift &&
    moved < buffer.ybase &&
    buffer.y + moved < rows - 1 &&
    isEmptyLine(buffer.lines.get(bottom - 1 - moved))
  ) {
    ++moved;
  }
  if (moved > 0) {
    buffer.lines.splice(bottom - moved, moved);
    const atBottom = buffer.ydisp >= buffer.ybase;
    buffer.ybase -= moved;
    buffer.ydisp =
      atBottom && !service.isUserScrolling
        ? buffer.ybase
        : Math.min(buffer.ydisp, buffer.ybase);
    buffer.y += moved;
    buffer.savedY = Math.min(buffer.savedY, buffer.lines.length - 1);
  }
  return 0 - moved;
}

/** Whether a row of the terminal holds anything, spaces included. */
function hasText(buffer: IBuffer, y: number): boolean {
  return (buffer.getLine(y)?.translateToString(true) ?? "") !== "";
}

/** The text after the line the cursor is on, which xterm.js reflows too. */
interface TextBelowCursor {
  /** Lines from the next one to the last that holds anything. */
  readonly lines: number;
  /** Rows of the cursor's own line below the cursor's row. */
  readonly rows: number;
}

/**
 * The text below the cursor's line, or `undefined` when there is none.
 * xterm.js reflows as if every row it adds or drops were above the cursor, so
 * when text below the cursor wraps differently, the cursor leaves its text.
 * The cursor's own line is not reflowed unless `reflowCursorLine` is set.
 */
function textBelowCursor(buffer: IBuffer): TextBelowCursor | undefined {
  const cursor = buffer.baseY + buffer.cursorY;
  let end = cursor;
  // Stop at the last row: past the end of a full buffer, `getLine` starts over
  // at the top, and this would never end when one line fills the whole buffer.
  while (
    end + 1 < buffer.length &&
    buffer.getLine(end + 1)?.isWrapped === true
  ) {
    ++end;
  }
  let last = buffer.length - 1;
  while (last > end && !hasText(buffer, last)) {
    --last;
  }
  let lines = 0;
  for (let y = end + 1; y <= last; ++y) {
    if (buffer.getLine(y)?.isWrapped === false) {
      ++lines;
    }
  }
  return lines > 0 ? { lines, rows: end - cursor } : void 0;
}

/**
 * The screen row of the cursor's text after a resize, counted up from the last
 * row that holds anything: the lines below it, then the rest of its own line.
 */
function cursorRowAbove(
  buffer: IBuffer,
  below: TextBelowCursor,
): number | undefined {
  let y = buffer.length - 1;
  while (y >= 0 && !hasText(buffer, y)) {
    --y;
  }
  for (let lines = 0; y >= 0; --y) {
    if (buffer.getLine(y)?.isWrapped === false && ++lines === below.lines) {
      return y - 1 - below.rows - buffer.baseY;
    }
  }
  return void 0;
}

/** The column after the last glyph of `row` that is not blank. */
function textEnd(row: ConPtyRow): number {
  let column = 0,
    end = 0;
  for (const glyph of row.glyphs) {
    column += glyph.width;
    if (!glyph.blank) {
      end = column;
    }
  }
  return end;
}

/**
 * The rows of ConPTY's first line when xterm.js shows other text on them, or
 * 0. ConPTY's top row always starts a line: after rows dropped off its top,
 * that line can be the rest of one whose start is gone, while xterm.js still
 * shows the whole line there. A first line that reaches the cursor's row
 * counts as shown.
 */
function topLineMismatch(conPty: ConPtyScreen, shown: ConPtyScreen): number {
  const last = conPty.rows.findIndex((row) => !row.wrapForced);
  if (last < 0 || last >= conPty.cursorY) {
    return 0;
  }
  for (let y = 0; y <= last; ++y) {
    const row = conPty.rows[y],
      shownRow = shown.rows[y];
    if (
      !row ||
      !shownRow ||
      row.wrapForced !== shownRow.wrapForced ||
      textEnd(row) !== textEnd(shownRow)
    ) {
      return last + 1;
    }
  }
  return 0;
}

interface XtermLine {
  isWrapped: boolean;
  readonly clone: () => unknown;
  readonly copyCellsFrom: (
    source: XtermLine,
    sourceColumn: number,
    column: number,
    length: number,
    applyInReverse: boolean,
  ) => void;
}

function isXtermLine(value: unknown): value is XtermLine {
  return (
    typeof property(value, "isWrapped") === "boolean" &&
    typeof property(value, "clone") === "function" &&
    typeof property(value, "copyCellsFrom") === "function"
  );
}

/** A cell of the terminal: a copy of its row, and its column there. */
interface SourceCell {
  readonly line: XtermLine;
  readonly column: number;
}

/**
 * The cells of ConPTY's first line, row by row: the end of the line that
 * the terminal shows on its top `count` rows. `undefined` when the glyphs
 * differ from ConPTY's or include wide ones.
 */
function firstLineCells(
  buffer: IBuffer,
  lines: XtermLines,
  conPty: ConPtyScreen,
  count: number,
): (readonly SourceCell[])[] | undefined {
  const end = buffer.baseY + count - 1;
  if (buffer.getLine(end + 1)?.isWrapped !== false) {
    return void 0;
  }
  let start = end;
  while (start > 0 && buffer.getLine(start)?.isWrapped === true) {
    --start;
  }
  const cells: {
    readonly blank: boolean;
    readonly x: number;
    readonly y: number;
  }[] = [];
  let cell: IBufferCell | undefined;
  for (let y = start; y <= end; ++y) {
    const line = buffer.getLine(y);
    for (let x = 0; line && x < conPty.columns; ++x) {
      cell = line.getCell(x, cell);
      if (cell?.getWidth() !== 1) {
        return void 0;
      }
      const chars = cell.getChars();
      cells.push({ blank: chars === "" || chars === " ", x, y });
    }
  }
  while (cells.at(-1)?.blank === true) {
    cells.pop();
  }
  const conPtyRows = conPty.rows.slice(0, count);
  let index =
    cells.length -
    conPtyRows.reduce((sum, { glyphs }) => sum + glyphs.length, 0);
  if (index < 0) {
    return void 0;
  }
  const copies = new Map<number, XtermLine>(),
    ret: SourceCell[][] = [];
  for (const { glyphs } of conPtyRows) {
    const rowCells: SourceCell[] = [];
    for (const glyph of glyphs) {
      const source = cells[index++];
      if (glyph.width !== 1 || glyph.blank !== source?.blank) {
        return void 0;
      }
      let line = copies.get(source.y);
      if (!line) {
        // A copy: a full scrollback reuses the row it drops for a new one.
        const original = lines.get(source.y),
          copy = isXtermLine(original) ? original.clone() : void 0;
        if (!isXtermLine(copy)) {
          return void 0;
        }
        copies.set(source.y, (line = copy));
      }
      rowCells.push({ column: source.x, line });
    }
    ret.push(rowCells);
  }
  return ret;
}

/**
 * Move the top `count` visible rows of the normal buffer into the scrollback
 * and put ConPTY's first line, `cells`, in their place, or blank rows when
 * unknown. The rows below, the cursor and the saved cursor stay on their text.
 */
function guardTopRows(
  service: XtermBufferService,
  buffer: XtermBuffer,
  rows: number,
  count: number,
  cells: readonly (readonly SourceCell[])[] | undefined,
): void {
  const eraseAttr = buffer.getNullCell(),
    { length } = buffer.lines,
    { savedY, ybase } = buffer;
  for (let moved = 0; moved < count; ++moved) {
    service.scroll(eraseAttr);
  }
  // A full scrollback dropped a line for each row: every line moved up.
  const trimmed = length + count - buffer.lines.length;
  // The rows scrolled in at the bottom are blank: move them to the top.
  const bottom = buffer.ybase + rows,
    top: unknown[] = [];
  for (let y = bottom - count; y < bottom; ++y) {
    top.push(buffer.lines.get(y));
  }
  buffer.lines.splice(bottom - count, count);
  buffer.lines.splice(buffer.ybase, 0, ...top);
  buffer.savedY = Math.max(
    savedY - trimmed + (savedY >= ybase + count ? count : 0),
    0,
  );
  cells?.forEach((rowCells, row) => {
    const line = top[row];
    if (isXtermLine(line)) {
      line.isWrapped = row > 0;
      rowCells.forEach(({ column, line: source }, index) => {
        line.copyCellsFrom(source, column, index, 1, false);
      });
    }
  });
}

/** Two rows with the same layout: glyph widths, blanks and wraps. */
function sameLayout(row: ConPtyRow, other: ConPtyRow): boolean {
  return (
    row.wrapForced === other.wrapForced &&
    row.padded === other.padded &&
    row.glyphs.length === other.glyphs.length &&
    row.glyphs.every((glyph, index) => {
      const otherGlyph = other.glyphs[index];
      return (
        otherGlyph !== void 0 &&
        glyph.blank === otherGlyph.blank &&
        glyph.width === otherGlyph.width
      );
    })
  );
}

/** ConPTY's screen after a resize, and what the terminal showed then. */
interface Carried {
  /** ConPTY's screen. */
  readonly screen: ConPtyScreen;
  /** The terminal's rows, read as a screen. */
  readonly shown: ConPtyScreen;
  /** The terminal's top row: how far output scrolled since. */
  readonly top: IMarker;
  /** The buffer holding the rows: a reset replaces it. */
  readonly buffer: unknown;
  /** Writes parsed by then. */
  readonly writes: number;
}

/** What {@link ConPtyReflow.resize} did, for tests and diagnostics. */
export interface ConPtyReflowResult {
  /** The cursor row ConPTY has after the resize, or `undefined` if unknown. */
  readonly conPtyCursorY: number | undefined;
  /** Rows moved into the scrollback ahead of ConPTY's repaint. */
  readonly guarded: number;
  /** Rows the viewport moved down the text; negative when it moved up. */
  readonly shifted: number;
}

/**
 * Resizes an xterm.js terminal that runs ConPTY so that its cursor ends on the
 * row ConPTY reflows its own cursor to. Every resize it applies must reach
 * ConPTY in the same order: {@link takeSizes} returns them.
 *
 * It carries ConPTY's screen from one resize to the next. ConPTY sends what
 * changes on its screen, so where output since changed a row, it reads that
 * row from xterm.js instead. xterm.js still shows the whole of a line whose
 * start ConPTY already dropped off the top; if output changed those rows, the
 * next resize can end rows off.
 */
export class ConPtyReflow {
  #active = false;
  #writeListener: IDisposable | undefined;
  #carried: Carried | undefined;
  #writes = 0;
  readonly #sizes: (readonly [columns: number, rows: number])[] = [];

  /**
   * Whether ConPTY repaints its screen after a resize, as the console host
   * built into Windows does: it writes its own top line over the rows
   * xterm.js shows there. When that line is only the rest of a line whose
   * start dropped off ConPTY's top, the resize first moves those rows into
   * the scrollback and puts ConPTY's line in their place, so the whole line
   * stays above the repaint.
   */
  public repaints = false;

  public constructor(protected readonly terminal: Terminal) {}

  /** Whether resizes are corrected: set once the ConPTY session runs. */
  public get active(): boolean {
    return this.#active;
  }

  public set active(value: boolean) {
    if (value === this.#active) {
      return;
    }
    this.#active = value;
    this.#forget();
    if (value) {
      this.#writeListener = this.terminal.onWriteParsed(() => {
        ++this.#writes;
      });
    } else {
      this.#writeListener?.dispose();
      this.#writeListener = void 0;
      this.#sizes.length = 0;
    }
  }

  /** Whether {@link resize} corrects the cursor row now. */
  public get correcting(): boolean {
    return this.#active && xtermReflowsForConPty(this.terminal);
  }

  /** Sizes applied since the last call, oldest first, for ConPTY. */
  public takeSizes(): (readonly [columns: number, rows: number])[] {
    return this.#sizes.splice(0);
  }

  /** Forget the model, for when ConPTY may not have taken a size. */
  public invalidate(): void {
    this.#forget();
  }

  /** Resize the terminal and move its viewport to ConPTY's cursor row. */
  public resize(columns: number, rows: number): ConPtyReflowResult {
    const { terminal } = this,
      unchanged = { conPtyCursorY: void 0, guarded: 0, shifted: 0 };
    if (
      !this.correcting ||
      (terminal.cols === columns && terminal.rows === rows)
    ) {
      if (!this.correcting) {
        this.#forget();
      }
      terminal.resize(columns, rows);
      return unchanged;
    }
    this.#sizes.push([columns, rows]);
    const service = bufferService(terminal),
      { buffer } = terminal;
    if (!service || buffer.active !== buffer.normal) {
      // The alternate screen is not reflowed, by either side.
      this.#forget();
      terminal.resize(columns, rows);
      return unchanged;
    }
    const before = this.#conPtyScreen(service.buffers.normal, buffer.normal),
      { cut, screen: after } = reflowScreen(before, columns, rows),
      below = textBelowCursor(buffer.normal);
    terminal.resize(columns, rows);
    const normal = service.buffers.normal;
    let guarded = 0,
      shifted = 0;
    // Where ConPTY dropped text below its cursor, the terminal cannot show
    // ConPTY's rows: its rows stay as xterm.js put them.
    if (!cut && isXtermBuffer(normal) && service.buffers.active === normal) {
      const cursorY = below && cursorRowAbove(buffer.normal, below);
      if (cursorY !== void 0 && cursorY >= 0 && cursorY < rows) {
        // Back on its text: the rows xterm.js reflowed below it moved it.
        normal.y = cursorY;
      }
      shifted = shiftViewport(service, normal, rows, normal.y - after.cursorY);
      if (this.repaints) {
        guarded = topLineMismatch(
          after,
          readConPtyScreen(buffer.normal, columns, rows),
        );
        if (guarded > 0) {
          guardTopRows(
            service,
            normal,
            rows,
            guarded,
            firstLineCells(buffer.normal, normal.lines, after, guarded),
          );
        }
      }
    }
    this.#forget();
    this.#carried = {
      buffer: normal,
      screen: after,
      shown: readConPtyScreen(buffer.normal, columns, rows),
      top: terminal.registerMarker(-buffer.normal.cursorY),
      writes: this.#writes,
    };
    return { conPtyCursorY: after.cursorY, guarded, shifted };
  }

  /**
   * ConPTY's screen now: the one carried from the last resize, where the
   * terminal still shows a row as it did then, moved up by the rows output
   * scrolled; elsewhere the terminal's.
   */
  #conPtyScreen(normal: unknown, buffer: IBuffer): ConPtyScreen {
    const { terminal } = this,
      carried = this.#carried;
    if (
      carried !== void 0 &&
      carried.buffer === normal &&
      carried.screen.columns === terminal.cols &&
      carried.screen.rows.length === terminal.rows
    ) {
      if (carried.writes === this.#writes) {
        return carried.screen;
      }
      const now = readConPtyScreen(buffer, terminal.cols, terminal.rows),
        scrolled = carried.top.isDisposed
          ? -1
          : buffer.baseY - carried.top.line;
      if (scrolled >= 0 && scrolled < terminal.rows) {
        return {
          ...now,
          rows: now.rows.map((row, y) => {
            const then = carried.shown.rows[y + scrolled],
              conPty = carried.screen.rows[y + scrolled];
            return then && conPty && sameLayout(row, then) ? conPty : row;
          }),
        };
      }
      return now;
    }
    return readConPtyScreen(buffer, terminal.cols, terminal.rows);
  }

  #forget(): void {
    this.#carried?.top.dispose();
    this.#carried = void 0;
  }

  public dispose(): void {
    this.active = false;
  }
}
