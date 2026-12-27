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
 * ConPTY also reflows the line its cursor is on. xterm.js leaves that line to
 * the shell, which writes it again: `cmd.exe` and PowerShell on ConPTY's rows,
 * so when a long command takes more rows there than here, it lands on the lines
 * above it. Where the cursor was placed by row and column, as those two do,
 * xterm.js reflows its line as well. Programs that go up from the cursor by the
 * rows they wrote, as Bash does, need their line the way they left it.
 *
 * This needs xterm.js internals: `_core._bufferService` with its normal buffer,
 * `_core.optionsService` and `_core.coreService`. Each is checked before use,
 * and a resize goes without what a missing one is for.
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

/** ConPTY's screen after a resize. */
interface ReflowedScreen {
  readonly screen: ConPtyScreen;
  /**
   * Text below the cursor dropped off the bottom: ConPTY keeps the cursor's
   * row on the screen before any text below it.
   */
  readonly cut: boolean;
  /** Rows of the cursor's line above the cursor, those off the top included. */
  readonly lineRows: number;
}

/** {@link reflowConPtyScreen}, and what became of the text at the cursor. */
function reflowScreen(
  screen: ConPtyScreen,
  columns: number,
  rows: number,
): ReflowedScreen {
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
    lineY = 0,
    lineRows = 0,
    cut = false,
    oldY = 0;
  for (; oldY < oldHeight && newY < newYLimit; ++oldY) {
    const oldRow = oldRows[oldY] ?? blankRow();
    if (oldRows[oldY - 1]?.wrapForced !== true) {
      lineY = newY;
    }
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
          cut = textEnd(oldRow) > oldX;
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
        lineRows = newY - lineY;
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
    cut: cut || oldRows.slice(oldY).some((row) => textEnd(row) > 0),
    lineRows,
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

/** Whether ConPTY drops a cell with these characters at the end of a line. */
function isBlank(chars: string): boolean {
  return chars === "" || chars === " ";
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
          blank: isBlank(chars),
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
  x: number;
  y: number;
  savedY: number;
  readonly lines: XtermLines;
  getNullCell: (attributes?: unknown) => unknown;
  getWhitespaceCell: (attributes?: unknown) => unknown;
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
    typeof property(value, "x") === "number" &&
    typeof property(value, "y") === "number" &&
    typeof property(value, "savedY") === "number" &&
    typeof property(value, "getNullCell") === "function" &&
    typeof property(value, "getWhitespaceCell") === "function" &&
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

interface XtermOptions {
  reflowCursorLine: boolean;
}

function isXtermOptions(value: unknown): value is XtermOptions {
  return typeof property(value, "reflowCursorLine") === "boolean";
}

/**
 * The options as xterm.js's buffer reads them, or `undefined` when their shape
 * is not known. Changing one through `terminal.options` instead makes the
 * renderer start over.
 */
function xtermOptions(terminal: Terminal): XtermOptions | undefined {
  const service = property(property(terminal, "_core"), "optionsService"),
    options = property(service, "rawOptions");
  return isXtermOptions(options) ? options : void 0;
}

/** A row without text. */
function isBlankLine(line: unknown): boolean {
  const getTrimmedLength = property(line, "getTrimmedLength");
  return (
    typeof getTrimmedLength === "function" &&
    Reflect.apply(getTrimmedLength, line, []) === 0
  );
}

/** A row that holds nothing: no text and not part of a wrapped line. */
function isEmptyLine(line: unknown): boolean {
  return property(line, "isWrapped") === false && isBlankLine(line);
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

/** What a row of the terminal holds, spaces included. */
function rowText(buffer: IBuffer, y: number): string {
  return buffer.getLine(y)?.translateToString(true) ?? "";
}

/** Whether a row of the terminal holds anything, spaces included. */
function hasText(buffer: IBuffer, y: number): boolean {
  return rowText(buffer, y) !== "";
}

/** The last row that holds anything, or -1. */
function lastTextRow(buffer: IBuffer): number {
  let y = buffer.length - 1;
  while (y >= 0 && !hasText(buffer, y)) {
    --y;
  }
  return y;
}

/** The last row of the line the cursor is on. */
function cursorLineEnd(buffer: IBuffer): number {
  let y = buffer.baseY + buffer.cursorY;
  // Stop at the last row: past the end of a full buffer, `getLine` starts over
  // at the top, and this would never end when one line fills the whole buffer.
  while (y + 1 < buffer.length && buffer.getLine(y + 1)?.isWrapped === true) {
    ++y;
  }
  return y;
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
  const cursor = buffer.baseY + buffer.cursorY,
    end = cursorLineEnd(buffer),
    last = lastTextRow(buffer);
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
  for (let y = lastTextRow(buffer), lines = 0; y >= 0; --y) {
    if (buffer.getLine(y)?.isWrapped === false && ++lines === below.lines) {
      return y - 1 - below.rows - buffer.baseY;
    }
  }
  return void 0;
}

/** Rows of a line above its row `row` of the screen, from buffer row `top` on. */
function lineRowsAbove(buffer: IBuffer, row: number, top = 0): number {
  const end = buffer.baseY + row;
  let y = end;
  while (y > top && buffer.getLine(y)?.isWrapped === true) {
    --y;
  }
  return end - y;
}

/** The same for ConPTY's cursor on its screen, whose top row starts a line. */
function conPtyLineRowsAboveCursor({ cursorY, rows }: ConPtyScreen): number {
  let y = cursorY;
  while (rows[y - 1]?.wrapForced === true) {
    --y;
  }
  return cursorY - y;
}

/** Whether the cursor's line takes more than one row. */
function cursorLineWraps({ cursorY, rows }: ConPtyScreen): boolean {
  return (
    rows[cursorY]?.wrapForced === true || rows[cursorY - 1]?.wrapForced === true
  );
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
 * The screen with a cursor past the end of its line moved back onto the last
 * glyph, so that the line is reflowed without a cell for the cursor.
 */
function cursorOnText(screen: ConPtyScreen): ConPtyScreen {
  const { cursorX, cursorY, rows } = screen,
    row = rows[cursorY];
  if (!row || row.wrapForced || cursorX < textEnd(row)) {
    return screen;
  }
  let y = cursorY,
    end = textEnd(row);
  while (end === 0 && rows[y - 1]?.wrapForced === true) {
    // The text fills its last row, and the cursor stands on the next one.
    const above = rows[--y];
    end = above ? textEnd(above) : 0;
  }
  return end > 0 ? { ...screen, cursorX: end - 1, cursorY: y } : screen;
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
  readonly replaceCells: (start: number, end: number, cell: unknown) => void;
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
    typeof property(value, "replaceCells") === "function" &&
    typeof property(value, "clone") === "function" &&
    typeof property(value, "copyCellsFrom") === "function"
  );
}

/**
 * End a row after its text, as ConPTY does to reflow it: without the spaces
 * PowerShell clears deleted text with, but with at least `cells` cells. Returns
 * how many it has then. The cells after that hold nothing but their colors.
 */
function trimRow(
  buffer: IBuffer,
  internal: XtermBuffer,
  y: number,
  cells: number,
): number | undefined {
  const row = buffer.getLine(y),
    line = internal.lines.get(y);
  if (!row || !isXtermLine(line)) {
    return void 0;
  }
  let text = row.length;
  while (text > 0) {
    const cell = row.getCell(text - 1);
    if (cell?.getWidth() !== 1 || !isBlank(cell.getChars())) {
      break;
    }
    --text;
  }
  const end = clamp(cells, text, row.length);
  if (end > text) {
    // The spaces before this one stay as they are.
    const last = internal.getWhitespaceCell(row.getCell(end - 1));
    line.replaceCells(end - 1, end, last);
  }
  for (let x = end; x < row.length; ++x) {
    line.replaceCells(x, x + 1, internal.getNullCell(row.getCell(x)));
  }
  return end;
}

/**
 * How many cells a row keeps at least when it is trimmed. ConPTY gives a blank
 * row at the end of a line a row of its own, also when the text before it fills
 * the new rows exactly; xterm.js does if it holds a cell. That matters when
 * there is text below it.
 */
function minCells(line: XtermLine, textBelow: boolean): number {
  return textBelow && line.isWrapped ? 1 : 0;
}

/**
 * {@link trimRow} for the cursor's line: it ends after its text, or after the
 * cursor's cell when the cursor stands past the text and `cursorCell` is set.
 * Blank rows after that leave the line, as they could push its text out of a
 * full buffer; {@link joinBlankRows} takes them back.
 */
function trimCursorLine(
  buffer: IBuffer,
  internal: XtermBuffer,
  cursorCell: boolean,
): void {
  let y = cursorLineEnd(buffer);
  const textBelow = lastTextRow(buffer) > y,
    cursor = buffer.baseY + buffer.cursorY;
  for (; ; --y) {
    const line = internal.lines.get(y);
    if (!isXtermLine(line)) {
      return;
    }
    const cells = cursorCell && y === cursor ? buffer.cursorX + 1 : 0,
      end = trimRow(
        buffer,
        internal,
        y,
        Math.max(cells, minCells(line, textBelow)),
      );
    if (end !== 0 || !line.isWrapped) {
      return;
    }
    line.isWrapped = false;
  }
}

/** Whether the rows below the cursor's line hold nothing but spaces. */
function blankBelowCursor(buffer: IBuffer): boolean {
  const end = cursorLineEnd(buffer);
  let y = lastTextRow(buffer);
  while (y > end && !/[^ ]/u.test(rowText(buffer, y))) {
    --y;
  }
  return y <= end;
}

/**
 * {@link trimRow} for the rows below the cursor's line. PowerShell fills the
 * rows of a menu up with spaces, and Windows PowerShell writes spaces over a
 * menu it closes. Blank rows at the end leave their line, as xterm.js adds and
 * takes away rows for a longer one; {@link joinBlankRows} takes them back.
 */
function trimRowsBelow(buffer: IBuffer, internal: XtermBuffer): void {
  const end = cursorLineEnd(buffer);
  let atEnd = true,
    goesOn = false;
  for (let y = buffer.length - 1; y > end; --y) {
    const line = internal.lines.get(y);
    if (!isXtermLine(line)) {
      return;
    }
    // A row that goes on in the next one is full, also on ConPTY.
    atEnd =
      !goesOn &&
      trimRow(buffer, internal, y, minCells(line, !atEnd)) === 0 &&
      atEnd;
    if (atEnd) {
      line.isWrapped = false;
    }
    goesOn = line.isWrapped;
  }
}

/**
 * Resize with xterm.js reflowing the cursor's line too, as ConPTY does, and
 * return the first row of that line, or -1 when it is no longer in the buffer.
 * `cursorCell` is {@link trimCursorLine}'s.
 */
function resizeWithCursorLine(
  terminal: Terminal,
  internal: XtermBuffer,
  options: XtermOptions,
  columns: number,
  rows: number,
  cursorCell: boolean,
): number {
  const { normal } = terminal.buffer,
    { reflowCursorLine } = options,
    first = internal.lines.get(
      normal.baseY + normal.cursorY - lineRowsAbove(normal, normal.cursorY),
    );
  trimCursorLine(normal, internal, cursorCell);
  // xterm.js drops rows below its cursor as if they were blank.
  internal.y = lastTextRow(normal) - internal.ybase;
  options.reflowCursorLine = true;
  try {
    terminal.resize(columns, rows);
  } finally {
    options.reflowCursorLine = reflowCursorLine;
  }
  // xterm.js adds and drops rows after the first one of a line.
  let start = internal.lines.length - 1;
  while (start >= 0 && internal.lines.get(start) !== first) {
    --start;
  }
  return start;
}

/** Join the blank rows after the last text to a line where ConPTY's are. */
function joinBlankRows(
  buffer: IBuffer,
  internal: XtermBuffer,
  { rows }: ConPtyScreen,
): void {
  const { ybase } = internal;
  for (let y = lastTextRow(buffer) + 1 - ybase; y < rows.length; ++y) {
    const line = internal.lines.get(ybase + y);
    if (rows[y - 1]?.wrapForced === true && isXtermLine(line)) {
      line.isWrapped = true;
    }
  }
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
      cells.push({ blank: isBlank(cell.getChars()), x, y });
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

/** A place in a line of the terminal. */
interface LinePlace {
  /** The first row of the line on the screen. */
  readonly line: XtermLine | undefined;
  /** The cells before the place, from that row on. */
  readonly cells: number;
}

/** Where a move by row and column put the cursor. */
interface PlacedCursor extends LinePlace {
  /** The fewest cells before such a move on that line: the prompt's length. */
  readonly start: number;
  /**
   * The first such move on that line went to where the cursor stood already,
   * behind the prompt: the program edits the line from there on.
   */
  readonly edited: boolean;
  /** This move went further than that, so to typed text or behind it. */
  readonly typed: boolean;
  /** The program hid the cursor for this move or for one before it. */
  readonly hidden: boolean;
}

/** Rows that an erase from the cursor on is about to take out of their line. */
interface ClearedRows {
  /** The cursor's row for it. */
  readonly row: XtermLine;
  readonly rows: readonly XtermLine[];
}

/** Whether the cursor is hidden, or `true` when xterm.js does not tell. */
function cursorHidden(terminal: Terminal): boolean {
  const service = property(property(terminal, "_core"), "coreService");
  return property(service, "isCursorHidden") !== false;
}

/** A row or column of a cursor move, counted from 0; the move counts from 1. */
function moveTarget(parameter: unknown, count: number): number {
  return clamp(typeof parameter === "number" ? parameter : 1, 1, count) - 1;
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
 *
 * It watches cursor moves to know how the program finds its line again after a
 * resize: by ConPTY's rows when the last move named a row and a column, as at
 * the prompts of `cmd.exe` and PowerShell, or from the cursor up.
 *
 * It also keeps a line in one piece when the shell clears its later rows, as
 * ConPTY does. xterm.js starts a new line at a row that is cleared whole.
 */
export class ConPtyReflow {
  #active = false;
  #listeners: readonly IDisposable[] = [];
  #carried: Carried | undefined;
  #writes = 0;
  /** The program's last move by row and column, until a line feed or clear. */
  #placed: PlacedCursor | undefined;
  /**
   * ConPTY asked where the cursor is, as newer versions do when a program wants
   * to know after a resize. It then moves the cursor to the answer by row and
   * column itself, whatever moves the program makes.
   */
  #asked = false;
  #cleared: ClearedRows | undefined;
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
      this.#listeners = this.#listen();
    } else {
      this.#listeners.forEach((listener) => {
        listener.dispose();
      });
      this.#listeners = [];
      this.#placed = void 0;
      this.#asked = false;
      this.#sizes.length = 0;
    }
  }

  #listen(): readonly IDisposable[] {
    const { terminal } = this,
      { parser } = terminal;
    return [
      terminal.onWriteParsed(() => {
        ++this.#writes;
      }),
      terminal.onLineFeed(() => {
        const { buffer } = terminal;
        if (buffer.active === buffer.normal) {
          this.#placed = void 0;
          this.#cleared = void 0;
        }
      }),
      parser.registerCsiHandler({ final: "n" }, ([report]) => {
        this.#asked = report === 6;
        return false;
      }),
      parser.registerCsiHandler({ final: "H" }, ([row, column]) => {
        const { cols, rows } = terminal,
          { active, normal } = terminal.buffer;
        this.#rejoinCleared();
        if (!this.#asked && active === normal) {
          const x = moveTarget(column, cols),
            y = moveTarget(row, rows),
            place = this.#placeInLine(x, y),
            { cells, line } = place,
            last = this.#placed,
            same = last?.line === line ? last : void 0,
            start = Math.min(same?.start ?? cells, cells);
          this.#placed = {
            ...place,
            edited:
              start > 0 &&
              (same?.edited ??
                (x === Math.min(normal.cursorX, cols - 1) &&
                  y === normal.cursorY)),
            // PowerShell does not hide it again for a cursor key.
            hidden:
              cursorHidden(terminal) ||
              this.#placedCursor(normal)?.hidden === true,
            start,
            typed: cells > start,
          };
        }
        this.#asked = false;
        return false;
      }),
      ...["J", "K"].map((final) =>
        parser.registerCsiHandler({ final }, ([mode]) => {
          const { active, normal } = terminal.buffer;
          if (active === normal) {
            this.#cleared =
              mode === 0 ? this.#rowsToClear(final === "J") : void 0;
            // A line that is cleared from its start on is a new one.
            if (
              mode === 2 ||
              (mode === 0 &&
                this.#placed &&
                normal.cursorX === 0 &&
                this.#placeInLine(0, normal.cursorY).cells === 0)
            ) {
              this.#placed = void 0;
            }
          }
          return false;
        }),
      ),
      // `cmd.exe` leaves a row it cleared with this move or the one above.
      parser.registerCsiHandler({ final: "E" }, () => {
        this.#rejoinCleared();
        return false;
      }),
    ];
  }

  /**
   * The rows that an erase from the cursor on takes out of their line here, but
   * not in ConPTY: the cursor's when it is at the start of one, and with
   * `below` the ones after it in its line. A host that repaints writes its
   * lines again anyway.
   */
  #rowsToClear(below: boolean): ClearedRows | undefined {
    const { repaints, terminal } = this,
      { cursorX, cursorY } = terminal.buffer.normal;
    if (repaints || (cursorX > 0 && !below) || !this.correcting) {
      return void 0;
    }
    const row = this.#screenRow(cursorY),
      rows: XtermLine[] = [];
    // ConPTY's top row starts a line.
    if (row?.isWrapped === true && cursorX === 0 && cursorY > 0) {
      rows.push(row);
    }
    for (let y = cursorY + 1; below && y < terminal.rows; ++y) {
      const next = this.#screenRow(y);
      if (next?.isWrapped !== true) {
        break;
      }
      rows.push(next);
    }
    return row && rows.length > 0 ? { row, rows } : void 0;
  }

  /** Put the rows that were just cleared back in their line, as in ConPTY. */
  #rejoinCleared(): void {
    const cleared = this.#cleared;
    this.#cleared = void 0;
    if (
      !cleared ||
      cleared.row !== this.#screenRow(this.terminal.buffer.normal.cursorY)
    ) {
      return;
    }
    for (const row of cleared.rows) {
      if (!isEmptyLine(row)) {
        break;
      }
      row.isWrapped = true;
    }
  }

  /** A row of the normal screen as xterm.js's buffer holds it. */
  #screenRow(y: number): XtermLine | undefined {
    const buffer = bufferService(this.terminal)?.buffers.normal,
      line = isXtermBuffer(buffer)
        ? buffer.lines.get(buffer.ybase + y)
        : void 0;
    return isXtermLine(line) ? line : void 0;
  }

  /** The place of a cell of the normal screen in its line. */
  #placeInLine(x: number, y: number): LinePlace {
    const { normal } = this.terminal.buffer,
      // Not further up: one line can fill the whole scrollback.
      lineRows = lineRowsAbove(normal, y, normal.baseY);
    return {
      cells: lineRows * this.terminal.cols + x,
      line: this.#screenRow(y - lineRows),
    };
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

  /**
   * Save the terminal while no row that starts with an empty cell, or that comes
   * after a blank one, is part of the line above it. The serialize addon cannot
   * save such a row: it leaves a `-` on the screen or loses the row.
   */
  public withoutJoinedBlankRows<T>(save: () => T): T {
    const { terminal } = this,
      buffer = bufferService(terminal)?.buffers.normal,
      joined: XtermLine[] = [];
    if (isXtermBuffer(buffer) && xtermReflowsForConPty(terminal)) {
      const { lines } = buffer;
      for (let y = 1; y < lines.length; ++y) {
        const line = lines.get(y);
        if (
          property(line, "isWrapped") === true &&
          (terminal.buffer.normal.getLine(y)?.getCell(0)?.getChars() === "" ||
            isBlankLine(lines.get(y - 1))) &&
          isXtermLine(line)
        ) {
          line.isWrapped = false;
          joined.push(line);
        }
      }
    }
    try {
      return save();
    } finally {
      joined.forEach((line) => {
        line.isWrapped = true;
      });
    }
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
    const { normal } = service.buffers,
      options = xtermOptions(terminal),
      before = this.#conPtyScreen(normal, buffer.normal),
      placed = this.#placedCursor(buffer.normal),
      // PowerShell hides the cursor to write its line. The console host's own
      // line editor, as at `cmd.exe`'s prompt, does not: during a resize, its
      // cursor stands at the start of the input. Behind typed text, it needs no
      // cell then. A host that repaints writes for both in the same way.
      from =
        placed?.typed === true && !placed.hidden && !this.repaints
          ? cursorOnText(before)
          : before,
      { cut, lineRows, screen: after } = reflowScreen(from, columns, rows),
      cursorX = after.cursorX + (from === before ? 0 : 1),
      // ConPTY can have dropped every row of the line but the cursor's.
      wraps = lineRows > 0 || cursorLineWraps(before) || cursorLineWraps(after);
    let below: TextBelowCursor | undefined,
      joins = false,
      lineStart: number | undefined;
    if (
      options &&
      isXtermBuffer(normal) &&
      !cut &&
      // A host that repaints shows the line by its own rows in any case.
      (placed || this.repaints) &&
      wraps &&
      lineRowsAbove(buffer.normal, buffer.normal.cursorY) ===
        conPtyLineRowsAboveCursor(before)
    ) {
      if (!this.repaints) {
        trimRowsBelow(buffer.normal, normal);
      }
      lineStart = resizeWithCursorLine(
        terminal,
        normal,
        options,
        columns,
        rows,
        from === before,
      );
    } else {
      if (
        placed &&
        !cut &&
        // Rows could come back from the scrollback for the blank ones, and a
        // host that repaints would write over them.
        !this.repaints &&
        isXtermBuffer(normal) &&
        blankBelowCursor(buffer.normal)
      ) {
        trimRowsBelow(buffer.normal, normal);
        // A line that wraps does not have ConPTY's rows here, nor do those below.
        joins = !wraps;
      }
      below = textBelowCursor(buffer.normal);
      terminal.resize(columns, rows);
    }
    if (isXtermBuffer(normal)) {
      // Without a scrollback, xterm.js can put the screen past the last row.
      normal.ybase = clamp(normal.lines.length - rows, 0, normal.ybase);
      normal.ydisp = Math.min(normal.ydisp, normal.ybase);
    }
    let guarded = 0,
      shifted = 0;
    // Where ConPTY dropped text below its cursor, the terminal cannot show
    // ConPTY's rows: its rows stay as xterm.js put them.
    if (!cut && isXtermBuffer(normal) && service.buffers.active === normal) {
      if (lineStart !== void 0) {
        // xterm.js reflowed the line as ConPTY did, but not the cursor on it.
        // Without its start, the line fills both screens from the top.
        normal.x = cursorX;
        normal.y =
          lineStart < 0 ? after.cursorY : lineStart + lineRows - normal.ybase;
      } else {
        const cursorY = below && cursorRowAbove(buffer.normal, below);
        if (cursorY !== void 0 && cursorY >= 0 && cursorY < rows) {
          // Back on its text: the rows xterm.js reflowed below it moved it.
          normal.y = cursorY;
        }
      }
      shifted = shiftViewport(service, normal, rows, normal.y - after.cursorY);
      // It can be above the screen when there are no blank rows to give up.
      normal.y = clamp(normal.y, 0, rows - 1);
      if (
        !this.repaints &&
        (lineStart !== void 0 || joins) &&
        normal.y === after.cursorY
      ) {
        joinBlankRows(buffer.normal, normal, after);
      }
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
    // The cursor is on the same text: the next resize goes by the same move.
    this.#placed =
      placed && !cut
        ? {
            ...placed,
            ...this.#placeInLine(buffer.normal.cursorX, buffer.normal.cursorY),
            start: Infinity,
          }
        : void 0;
    this.#forget();
    this.#carried = {
      buffer: normal,
      screen: { ...after, cursorX },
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

  /**
   * The last move by row and column, if the cursor still stands there, or if it
   * stands behind the prompt of a line that is edited with such moves:
   * `cmd.exe` writes the line that Tab completes without another move.
   */
  #placedCursor({ cursorX, cursorY }: IBuffer): PlacedCursor | undefined {
    const placed = this.#placed,
      { cells, line } = this.#placeInLine(cursorX, cursorY);
    if (!placed || placed.line !== line) {
      return void 0;
    }
    if (placed.cells === cells) {
      return placed;
    }
    return placed.edited && cells > placed.start
      ? { ...placed, typed: true }
      : void 0;
  }

  #forget(): void {
    this.#carried?.top.dispose();
    this.#carried = void 0;
    this.#cleared = void 0;
  }

  public dispose(): void {
    this.active = false;
  }
}
