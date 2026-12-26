import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import {
  type ConPtyGlyph,
  ConPtyReflow,
  type ConPtyRow,
  type ConPtyScreen,
  readConPtyScreen,
  reflowConPtyScreen,
  xtermReflowsForConPty,
} from "../../../src/terminal/conpty-reflow.js";

/** A glyph per character; CJK characters are wide. */
function glyphs(text: string): ConPtyGlyph[] {
  return Array.from(text, (char) => ({
    blank: char === " ",
    width: (char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1,
  }));
}

/** A row from text; `~` at the end marks a row that wraps. */
function row(text: string): ConPtyRow {
  const wrapForced = text.endsWith("~");
  return {
    glyphs: glyphs(wrapForced ? text.slice(0, -1) : text),
    padded: false,
    wrapForced,
  };
}

function screen(
  columns: number,
  rows: readonly string[],
  cursorX: number,
  cursorY: number,
): ConPtyScreen {
  return { columns, cursorX, cursorY, rows: rows.map(row) };
}

/** Each row as its cell count up to the last non-blank, `~` when it wraps. */
function layout(value: ConPtyScreen): string[] {
  return value.rows.map(({ glyphs: rowGlyphs, padded, wrapForced }) => {
    let column = 0,
      end = 0;
    for (const glyph of rowGlyphs) {
      column += glyph.width;
      if (!glyph.blank) {
        end = column;
      }
    }
    return `${String(end)}${padded ? "p" : ""}${wrapForced ? "~" : ""}`;
  });
}

async function write(terminal: Terminal, data: string): Promise<void> {
  await new Promise<void>((resolve) => {
    terminal.write(data, resolve);
  });
}

function conPtyTerminal(columns: number, rows: number): Terminal {
  return new Terminal({
    allowProposedApi: true,
    cols: columns,
    rows,
    scrollback: 1000,
    windowsPty: { backend: "conpty", buildNumber: 26100 },
  });
}

/** Every logical line of the normal buffer, joined across wrapped rows. */
function lines(terminal: Terminal): string[] {
  const { normal } = terminal.buffer,
    ret: string[] = [];
  for (let y = 0; y < normal.length; ++y) {
    const line = normal.getLine(y);
    if (!line) {
      continue;
    }
    const text = line.translateToString(true).trimEnd(),
      last = ret.pop();
    if (line.isWrapped && last !== void 0) {
      ret.push(`${last}${text}`);
    } else {
      ret.push(...(last === void 0 ? [] : [last]), text);
    }
  }
  while (ret.at(-1) === "") {
    ret.pop();
  }
  return ret;
}

describe("reflowConPtyScreen", () => {
  it("moves the cursor up and leaves blank rows when lines unwrap", () => {
    const narrow = screen(
      10,
      ["d".repeat(10) + "~", "ddddd", "e".repeat(10) + "~", "eeeee", "> "],
      2,
      4,
    );

    const wide = reflowConPtyScreen(narrow, 20, 5);

    expect(layout(wide)).toEqual(["15", "15", "1", "0", "0"]);
    expect([wide.cursorX, wide.cursorY]).toEqual([2, 2]);
  });

  it("drops rows off the top when the wrapped text no longer fits", () => {
    const wide = screen(
      20,
      ["b".repeat(15), "c".repeat(15), "d".repeat(15), "e".repeat(15), "> "],
      2,
      4,
    );

    const narrow = reflowConPtyScreen(wide, 10, 5);

    expect(layout(narrow)).toEqual(["10~", "5", "10~", "5", "1"]);
    expect([narrow.cursorX, narrow.cursorY]).toEqual([2, 4]);
  });

  it("drops trailing blanks of an unwrapped row and keeps those of a wrapped one", () => {
    const unwrapped = screen(4, ["ab  ", "cd"], 0, 1),
      wrapped = screen(4, ["ab  ~", "cd"], 0, 1);

    expect(layout(reflowConPtyScreen(unwrapped, 2, 4))).toEqual([
      "2",
      "2",
      "0",
      "0",
    ]);
    expect(layout(reflowConPtyScreen(wrapped, 2, 4))).toEqual([
      "2~",
      "0~",
      "2",
      "0",
    ]);
  });

  it("keeps the cells up to the cursor on the cursor's row", () => {
    const prompt = screen(8, ["C:\\>"], 6, 0);

    const narrow = reflowConPtyScreen(prompt, 4, 3);

    expect(layout(narrow)).toEqual(["4~", "0", "0"]);
    expect([narrow.cursorX, narrow.cursorY]).toEqual([2, 1]);
  });

  it("moves a wide character that does not fit to the next row", () => {
    const wide = screen(6, ["abc\u3042"], 0, 1);

    const narrow = reflowConPtyScreen(wide, 4, 3);

    expect(layout(narrow)).toEqual(["3p~", "2", "0"]);
  });

  it("never writes text below the cursor over the cursor's row", () => {
    const text = screen(4, ["ab", "wxyz", "wxyz"], 2, 0);

    const narrow = reflowConPtyScreen(text, 2, 3);

    expect(layout(narrow)).toEqual(["0", "2~", "2"]);
    expect([narrow.cursorX, narrow.cursorY]).toEqual([0, 0]);
  });

  it("puts the cursor rows above xterm.js's after a narrow and wide drag", () => {
    // The reported case: a full screen of 140-character lines, narrowed to
    // 81 columns and widened back to 152.
    const rows = 59,
      full = screen(
        152,
        [
          ...Array.from({ length: 58 }, () => "x".repeat(140)),
          "C:\\workspace>",
        ],
        13,
        58,
      );

    const back = reflowConPtyScreen(
      reflowConPtyScreen(full, 81, rows),
      152,
      rows,
    );

    expect(back.cursorY).toBe(29);
    expect(layout(back).slice(30)).toEqual(
      Array.from({ length: 29 }, () => "0"),
    );
  });
});

describe("readConPtyScreen", () => {
  it("reads wrapped rows and starts a line at the top row", async () => {
    const terminal = conPtyTerminal(10, 4);
    try {
      // `A` takes rows 0 to 2; the screen starts at its second row.
      await write(terminal, `Z\r\n${"A".repeat(25)}\r\n${"B".repeat(15)}`);

      const model = readConPtyScreen(terminal.buffer.normal, 10, 4);

      expect(
        terminal.buffer.normal.getLine(terminal.buffer.normal.baseY)?.isWrapped,
      ).toBe(true);
      expect(layout(model)).toEqual(["10~", "5", "10~", "5"]);
      expect([model.cursorX, model.cursorY]).toEqual([5, 3]);
    } finally {
      terminal.dispose();
    }
  });

  it("marks wide glyphs and blank cells", async () => {
    const terminal = conPtyTerminal(6, 2);
    try {
      await write(terminal, "a \u3042");

      const [first] = readConPtyScreen(terminal.buffer.normal, 6, 2).rows;

      expect(first?.glyphs.slice(0, 4)).toEqual([
        { blank: false, width: 1 },
        { blank: true, width: 1 },
        { blank: false, width: 2 },
        { blank: true, width: 1 },
      ]);
    } finally {
      terminal.dispose();
    }
  });
});

describe("xtermReflowsForConPty", () => {
  it.each([
    { expected: true, windowsPty: { backend: "conpty", buildNumber: 26100 } },
    { expected: true, windowsPty: { backend: "conpty" } },
    { expected: false, windowsPty: { backend: "conpty", buildNumber: 19045 } },
    { expected: false, windowsPty: { backend: "winpty", buildNumber: 26100 } },
    { expected: false, windowsPty: {} },
  ] as const)("is $expected for $windowsPty", ({ expected, windowsPty }) => {
    const terminal = new Terminal({ allowProposedApi: true, windowsPty });
    try {
      expect(xtermReflowsForConPty(terminal)).toBe(expected);
    } finally {
      terminal.dispose();
    }
  });
});

describe("ConPtyReflow", () => {
  /** Five 15-character lines and a prompt on a 20 by 5 terminal. */
  async function promptAfterLines(): Promise<Terminal> {
    const terminal = conPtyTerminal(20, 5);
    await write(
      terminal,
      `${["a", "b", "c", "d", "e"].map((char) => char.repeat(15)).join("\r\n")}\r\n> `,
    );
    return terminal;
  }

  it("leaves the resize to xterm.js while no ConPTY session runs", async () => {
    const terminal = await promptAfterLines(),
      reflow = new ConPtyReflow(terminal);
    try {
      reflow.resize(10, 5);
      reflow.resize(20, 5);

      // xterm.js pulls the scrollback back: ConPTY's cursor is on row 2.
      expect(terminal.buffer.normal.cursorY).toBe(4);
      expect(reflow.takeSizes()).toEqual([]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("puts the cursor on ConPTY's row after lines unwrap", async () => {
    const terminal = await promptAfterLines(),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      const narrow = reflow.resize(10, 5),
        wide = reflow.resize(20, 5);

      const { normal } = terminal.buffer;
      expect(narrow).toEqual({ conPtyCursorY: 4, guarded: 0, shifted: 0 });
      expect(wide).toEqual({ conPtyCursorY: 2, guarded: 0, shifted: 2 });
      expect([normal.cursorX, normal.cursorY]).toEqual([2, 2]);
      expect(normal.getLine(normal.baseY + 2)?.translateToString(true)).toBe(
        "> ",
      );
      expect(normal.getLine(normal.baseY + 4)?.translateToString(true)).toBe(
        "",
      );
      // No text is lost: the rows went back into the scrollback.
      expect(lines(terminal)).toEqual([
        ...["a", "b", "c", "d", "e"].map((char) => char.repeat(15)),
        ">",
      ]);
      expect(reflow.takeSizes()).toEqual([
        [10, 5],
        [20, 5],
      ]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("brings rows back from the scrollback when ConPTY's cursor moves down", async () => {
    const terminal = await promptAfterLines(),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      reflow.resize(10, 5);
      reflow.resize(20, 5);

      const again = reflow.resize(10, 5);

      const { normal } = terminal.buffer;
      expect(again.conPtyCursorY).toBe(4);
      expect(normal.cursorY).toBe(4);
      expect(normal.getLine(normal.baseY + 4)?.translateToString(true)).toBe(
        "> ",
      );
      expect(normal.getLine(normal.baseY)?.translateToString(true)).toBe(
        "d".repeat(10),
      );
      expect(lines(terminal)).toEqual([
        ...["a", "b", "c", "d", "e"].map((char) => char.repeat(15)),
        ">",
      ]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("follows ConPTY through a drag without losing a line", async () => {
    const rows = 20,
      terminal = conPtyTerminal(60, rows),
      reflow = new ConPtyReflow(terminal),
      text = Array.from(
        { length: 60 },
        (_, index) => `L${String(index).padStart(2, "0")} ${"x".repeat(46)}`,
      );
    await write(terminal, `${text.join("\r\n")}\r\nC:\\>`);
    reflow.active = true;
    let model = readConPtyScreen(terminal.buffer.normal, 60, rows);
    try {
      for (const columns of [
        57, 51, 44, 37, 31, 38, 47, 55, 60, 52, 41, 33, 45, 60,
      ]) {
        model = reflowConPtyScreen(model, columns, rows);
        reflow.resize(columns, rows);

        expect(terminal.buffer.normal.cursorY).toBe(model.cursorY);
      }
      expect(model.cursorY).toBeLessThan(rows - 1);
      expect(lines(terminal)).toEqual([...text, "C:\\>"]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it.each([
    ["nothing", void 0, 4],
    ["output that changes no row", "\x1b[0m", 4],
    // ConPTY clears its top row too: the rest of `A` is gone from it.
    ["output that changes the top row", "\x1b7\x1b[1;1H\x1b[K\x1b8", 3],
  ] as const)(
    "carries ConPTY's screen over %s between resizes",
    async (_what, output, cursorY) => {
      // The screen starts in the middle of `A`. ConPTY has no row above it and
      // reflows the rest of `A` as a line of its own; xterm.js joins it again.
      const terminal = conPtyTerminal(10, 5),
        reflow = new ConPtyReflow(terminal);
      await write(
        terminal,
        `Z\r\nY\r\n${"A".repeat(25)}\r\n${"B".repeat(15)}\r\n> `,
      );
      reflow.active = true;
      try {
        reflow.resize(20, 5);
        if (output !== void 0) {
          await write(terminal, output);
        }

        expect(reflow.resize(10, 5).conPtyCursorY).toBe(cursorY);
        expect(terminal.buffer.normal.cursorY).toBe(cursorY);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it("follows ConPTY's long cut line through a resize after output", async () => {
    // At 100 columns ConPTY's first line is the 81 As it still has, while
    // xterm.js shows the last row of all 101.
    const terminal = conPtyTerminal(10, 10),
      reflow = new ConPtyReflow(terminal);
    await write(terminal, `${"A".repeat(101)}\r\n> `);
    reflow.active = true;
    try {
      reflow.resize(100, 10);
      await write(terminal, "\x1b[0m");

      expect(reflow.resize(10, 10).conPtyCursorY).toBe(9);
      expect(terminal.buffer.normal.cursorY).toBe(9);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("does not move the alternate screen but still records the size", async () => {
    const terminal = await promptAfterLines(),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      await write(terminal, "\x1b[?1049h");

      expect(reflow.resize(10, 5)).toEqual({
        conPtyCursorY: undefined,
        guarded: 0,
        shifted: 0,
      });
      expect(reflow.takeSizes()).toEqual([[10, 5]]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("stops correcting when the terminal no longer runs ConPTY", async () => {
    const terminal = await promptAfterLines(),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      terminal.options.windowsPty = {};

      expect(reflow.correcting).toBe(false);
      reflow.resize(10, 5);
      reflow.resize(20, 5);
      expect(terminal.buffer.normal.cursorY).toBe(4);
      expect(reflow.takeSizes()).toEqual([]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("resizes plainly when xterm.js internals are not as expected", async () => {
    const terminal = await promptAfterLines(),
      reflow = new ConPtyReflow(terminal),
      service: unknown = Reflect.get(
        Reflect.get(terminal, "_core") ?? {},
        "_bufferService",
      );
    // A resize does not scroll, so xterm.js still works without it.
    Object.defineProperty(service, "scroll", {
      configurable: true,
      value: void 0,
    });
    reflow.active = true;
    try {
      expect(reflow.resize(10, 5)).toEqual({
        conPtyCursorY: undefined,
        guarded: 0,
        shifted: 0,
      });
      reflow.resize(20, 5);
      expect(terminal.buffer.normal.cursorY).toBe(4);
      expect(reflow.takeSizes()).toEqual([
        [10, 5],
        [20, 5],
      ]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("forgets the sizes and stops correcting once inactive", async () => {
    const terminal = await promptAfterLines(),
      reflow = new ConPtyReflow(terminal);
    try {
      reflow.active = true;
      reflow.active = true;
      reflow.resize(10, 5);
      reflow.active = false;

      expect(reflow.correcting).toBe(false);
      expect(reflow.takeSizes()).toEqual([]);
      reflow.resize(20, 5);
      expect(terminal.buffer.normal.cursorY).toBe(4);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });
});

describe("ConPtyReflow with the cursor above text", () => {
  /** History lines, then `head`, 15 Xs and `footer`; the cursor on `head`. */
  async function cursorAboveText(
    columns: number,
    history: number,
  ): Promise<Terminal> {
    const terminal = conPtyTerminal(columns, 5);
    await write(
      terminal,
      [
        ...Array.from({ length: history }, (_, index) => `h${String(index)}`),
        "head",
        "X".repeat(15),
        "footer",
      ].join("\r\n"),
    );
    const { normal } = terminal.buffer;
    for (let y = 0; y < terminal.rows; ++y) {
      if (
        normal.getLine(normal.baseY + y)?.translateToString(true) === "head"
      ) {
        await write(terminal, `\x1b[${String(y + 1)};3H`);
      }
    }
    return terminal;
  }

  it.each([
    { from: 20, history: 0, scrollback: "no scrollback", to: 10 },
    { from: 20, history: 30, scrollback: "scrollback", to: 10 },
    { from: 10, history: 0, scrollback: "no scrollback", to: 20 },
    { from: 10, history: 10, scrollback: "scrollback", to: 20 },
  ])(
    "keeps the cursor on its text when the Xs below it rewrap: $from to $to columns, $scrollback",
    async ({ from, history, to }) => {
      const terminal = await cursorAboveText(from, history),
        reflow = new ConPtyReflow(terminal);
      reflow.active = true;
      try {
        const { conPtyCursorY } = reflow.resize(to, 5),
          { normal } = terminal.buffer;

        // The rows line up with ConPTY's, and the cursor is on its text.
        expect(normal.cursorY).toBe(conPtyCursorY);
        expect(
          normal
            .getLine(normal.baseY + normal.cursorY)
            ?.translateToString(true),
        ).toBe("head");
        // ConPTY writes on its own row, which shows `head`.
        await write(terminal, `\x1b[${String((conPtyCursorY ?? 0) + 1)};3H*`);
        expect(lines(terminal).slice(history)).toEqual([
          "he*d",
          "X".repeat(15),
          "footer",
        ]);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it("leaves the rows alone where ConPTY drops text below its cursor", async () => {
    // ConPTY keeps its cursor's row on the screen and drops what no longer
    // fits below it; the terminal has nowhere to put rows below its last one.
    const setUp = async (): Promise<Terminal> => {
        const terminal = conPtyTerminal(20, 5);
        await write(
          terminal,
          `head\r\n${["X", "W", "V"].map((char) => char.repeat(15)).join("\r\n")}\x1b[1;3H`,
        );
        return terminal;
      },
      corrected = await setUp(),
      plain = await setUp(),
      reflow = new ConPtyReflow(corrected);
    reflow.active = true;
    try {
      expect(reflow.resize(10, 5)).toEqual({
        conPtyCursorY: 0,
        guarded: 0,
        shifted: 0,
      });
      plain.resize(10, 5);
      expect(lines(corrected)).toEqual(lines(plain));
      expect(corrected.buffer.normal.cursorY).toBe(plain.buffer.normal.cursorY);
    } finally {
      reflow.dispose();
      corrected.dispose();
      plain.dispose();
    }
  });
});

describe("ConPtyReflow with one line that fills the buffer", () => {
  it.each([
    { change: "wider", columns: 20, rows: 5 },
    { change: "narrower", columns: 8, rows: 5 },
    { change: "taller", columns: 10, rows: 6 },
  ])("ends when the terminal gets $change", async ({ columns, rows }) => {
    const terminal = conPtyTerminal(10, 5),
      reflow = new ConPtyReflow(terminal);
    terminal.options.scrollback = 10;
    // 20 rows of text without a line break, for a buffer of 15: the start of
    // the line is gone, and every row that is left is a wrapped one.
    await write(terminal, "0123456789".repeat(20));
    reflow.active = true;
    try {
      const { normal } = terminal.buffer;
      expect(
        Array.from(
          { length: normal.length },
          (_, y) => normal.getLine(y)?.isWrapped,
        ),
      ).toEqual(Array.from({ length: 15 }, () => true));

      const { conPtyCursorY } = reflow.resize(columns, rows);

      expect([terminal.cols, terminal.rows]).toEqual([columns, rows]);
      expect(normal.cursorY).toBe(conPtyCursorY);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });
});

describe("ConPtyReflow and the saved cursor", () => {
  /** 100 history lines, five 15-character lines and a saved prompt. */
  async function savedPrompt(scrollback: number): Promise<Terminal> {
    const terminal = new Terminal({
      allowProposedApi: true,
      cols: 20,
      rows: 5,
      scrollback,
      windowsPty: { backend: "conpty", buildNumber: 26100 },
    });
    await write(
      terminal,
      `${Array.from({ length: 100 }, (_, index) => `h${String(index)}`).join("\r\n")}\r\n${["a", "b", "c", "d", "e"].map((char) => char.repeat(15)).join("\r\n")}\r\n> \x1b7`,
    );
    return terminal;
  }

  it.each([
    { scrollback: 1000, widths: [10, 20] },
    { scrollback: 1000, widths: [10, 20, 10] },
    { scrollback: 1000, widths: [10, 20, 10, 20] },
    { scrollback: 20, widths: [10, 20] },
  ])(
    "restores it to the prompt after $widths with scrollback $scrollback",
    async ({ scrollback, widths }) => {
      const terminal = await savedPrompt(scrollback),
        reflow = new ConPtyReflow(terminal);
      reflow.active = true;
      try {
        for (const columns of widths) {
          reflow.resize(columns, 5);
        }
        await write(terminal, "\x1b8*");

        expect(lines(terminal).at(-1)).toBe("> *");
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );
});

describe("ConPtyReflow under a console host that repaints", () => {
  /** A glyph that keeps its character, so the repaint can write it. */
  interface TextGlyph extends ConPtyGlyph {
    readonly char: string;
  }

  function isTextGlyph(glyph: ConPtyGlyph): glyph is TextGlyph {
    return "char" in glyph;
  }

  function rowText({ glyphs: rowGlyphs }: ConPtyRow): string {
    return rowGlyphs
      .map((glyph) => (isTextGlyph(glyph) ? glyph.char : " "))
      .join("");
  }

  /** ConPTY's screen with text, from xterm.js's visible rows. */
  function textScreen(terminal: Terminal): ConPtyScreen {
    const { normal } = terminal.buffer,
      rows: ConPtyRow[] = [];
    for (let y = 0; y < terminal.rows; ++y) {
      const line = normal.getLine(normal.baseY + y),
        next = normal.getLine(normal.baseY + y + 1),
        rowGlyphs: TextGlyph[] = [];
      for (let x = 0; x < terminal.cols; ++x) {
        const char = line?.getCell(x)?.getChars() ?? "";
        rowGlyphs.push({ blank: char === "" || char === " ", char, width: 1 });
      }
      rows.push({
        glyphs: rowGlyphs,
        padded: false,
        wrapForced: y + 1 < terminal.rows && (next?.isWrapped ?? false),
      });
    }
    return {
      columns: terminal.cols,
      cursorX: normal.cursorX,
      cursorY: normal.cursorY,
      rows,
    };
  }

  /**
   * What the console host built into Windows writes after a resize: the whole
   * screen when it shrank, else the new columns. A row that wraps runs on into
   * the next, as the terminal wraps it.
   */
  function repaint(screen: ConPtyScreen, oldColumns: number): string {
    const from = screen.columns < oldColumns ? 0 : oldColumns;
    let ret = "",
      wrapped = false;
    screen.rows.forEach((screenRow, y) => {
      if (!wrapped) {
        ret += `\x1b[${String(y + 1)};${String(from + 1)}H`;
      }
      ret += rowText(screenRow).slice(from).trimEnd();
      if (!screenRow.wrapForced) {
        ret += "\x1b[K";
      }
      wrapped = screenRow.wrapForced && from === 0;
    });
    return `${ret}\x1b[${String(screen.cursorY + 1)};${String(screen.cursorX + 1)}H`;
  }

  /** 200 lines of 140 characters and a prompt, dragged as on Windows. */
  async function drag(
    repaints: boolean,
    scrollback = 1000,
  ): Promise<{
    readonly guarded: number;
    readonly lines: readonly string[];
    readonly text: readonly string[];
  }> {
    const rows = 57,
      terminal = new Terminal({
        allowProposedApi: true,
        cols: 152,
        rows,
        scrollback,
        windowsPty: { backend: "conpty", buildNumber: 26100 },
      }),
      reflow = new ConPtyReflow(terminal),
      text = Array.from(
        { length: 200 },
        (_, index) =>
          `L${String(index + 1).padStart(3, "0")} ${"abcdefghij".repeat(14).slice(0, 131)} end`,
      );
    await write(terminal, `> run\r\n${text.join("\r\n")}\r\n\r\n> `);
    reflow.active = true;
    reflow.repaints = repaints;
    let conPty = textScreen(terminal),
      columns = 152,
      guarded = 0;
    try {
      for (const next of [
        143, 134, 126, 117, 107, 97, 86, 83, 91, 100, 109, 118, 127, 135, 146,
        152, 143, 135, 125, 116, 107, 98, 88, 81, 90, 100, 109, 118, 127, 136,
        144, 152,
      ]) {
        guarded += reflow.resize(next, rows).guarded;
        conPty = reflowConPtyScreen(conPty, next, rows);

        expect(terminal.buffer.normal.cursorY).toBe(conPty.cursorY);
        await write(terminal, repaint(conPty, columns));
        columns = next;
      }
      return { guarded, lines: lines(terminal), text };
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  }

  it("loses the line whose start ConPTY dropped when nothing guards it", async () => {
    const { lines: shown, text } = await drag(false);

    expect(text.filter((line) => !shown.includes(line))).toEqual([text[172]]);
  });

  it("keeps every line above the repaint, at the cost of one row", async () => {
    const { guarded, lines: shown, text } = await drag(true);

    expect(text.filter((line) => !shown.includes(line))).toEqual([]);
    expect(guarded).toBe(1);
    // conhost's rest of the line shows below the whole line.
    const rest = shown[shown.indexOf(text[172] ?? "") + 1] ?? "";
    expect(rest).not.toBe("");
    expect(text[172]?.endsWith(rest)).toBe(true);
  });

  it("keeps the lines it still holds when the scrollback is full", async () => {
    const { guarded, lines: shown, text } = await drag(true, 100),
      kept = text.filter((line) => shown.includes(line));

    // Only the oldest lines are gone, as the scrollback drops them.
    expect(kept.length).toBeGreaterThan(50);
    expect(kept).toEqual(text.slice(-kept.length));
    expect(guarded).toBe(1);
  });

  it("puts ConPTY's whole first line in the rows it moves on a widen", async () => {
    // At 20 columns ConPTY's first line is the 35 characters of `a` it kept:
    // two rows, where xterm.js shows the end of all 45.
    const rows = 5,
      terminal = conPtyTerminal(10, rows),
      reflow = new ConPtyReflow(terminal),
      a = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHI";
    await write(terminal, `Z\r\n${a}\r\n> `);
    reflow.active = true;
    reflow.repaints = true;
    const conPty = reflowConPtyScreen(textScreen(terminal), 20, rows);
    try {
      expect(reflow.resize(20, rows).guarded).toBe(2);
      const { normal } = terminal.buffer;
      expect(
        [0, 1].map((y) =>
          normal.getLine(normal.baseY + y)?.translateToString(true),
        ),
      ).toEqual(conPty.rows.slice(0, 2).map(rowText));
      await write(terminal, repaint(conPty, 10));

      // `a` is whole, and the 35 characters follow it once more.
      expect(lines(terminal)).toEqual(["Z", a, a.slice(10), ">"]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("keeps the saved cursor on the prompt when it moves rows", async () => {
    const terminal = conPtyTerminal(10, 5),
      reflow = new ConPtyReflow(terminal);
    await write(
      terminal,
      `Z\r\nY\r\n${"A".repeat(25)}\r\n${"B".repeat(15)}\r\n> \x1b7`,
    );
    reflow.active = true;
    reflow.repaints = true;
    try {
      expect(reflow.resize(20, 5).guarded).toBe(1);
      await write(terminal, "\x1b8*");

      expect(lines(terminal).at(-1)).toBe("> *");
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("keeps both lines through a narrow and two widens", async () => {
    // At 5 columns ConPTY drops the start of `a`; the widen to 7 repaints
    // only the new columns, over the rows that hold ConPTY's rest of `a`.
    const rows = 6,
      terminal = conPtyTerminal(11, rows),
      reflow = new ConPtyReflow(terminal),
      a = "abcdefghijklmnopqrstuvwxy",
      b = "0123456789ABC";
    await write(terminal, `${a}\r\n${b}\r\n> `);
    reflow.active = true;
    reflow.repaints = true;
    let conPty = textScreen(terminal),
      columns = 11;
    try {
      for (const next of [5, 7, 15]) {
        reflow.resize(next, rows);
        conPty = reflowConPtyScreen(conPty, next, rows);

        expect(terminal.buffer.normal.cursorY).toBe(conPty.cursorY);
        await write(terminal, repaint(conPty, columns));
        columns = next;
      }
      const shown = lines(terminal);
      expect(shown.indexOf(a)).toBeGreaterThanOrEqual(0);
      expect(shown.indexOf(b)).toBeGreaterThan(shown.indexOf(a));
      expect(shown.at(-1)).toBe(">");
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("leaves the line that reaches the cursor where it is", async () => {
    const terminal = conPtyTerminal(10, 2),
      reflow = new ConPtyReflow(terminal);
    await write(terminal, "A".repeat(25));
    reflow.active = true;
    reflow.repaints = true;
    try {
      expect(reflow.resize(20, 2).guarded).toBe(0);
      expect(reflow.resize(10, 2).guarded).toBe(0);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });
});
