import { type IBufferLine, Terminal } from "@xterm/xterm";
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

  it.each([
    {
      // Nothing is left of the menu on ConPTY, so nothing has to scroll.
      below: [" ".repeat(29), " ".repeat(29)],
      cursorY: 6,
      how: "a menu below it was written over with spaces",
      menu: [],
      typed: 40,
    },
    {
      // The rows of the menu end after their text and do not wrap.
      below: ["dir1  dir2".padEnd(29), "dir3".padEnd(29)],
      cursorY: 5,
      how: "the rows of a menu below it are filled up with spaces",
      menu: ["dir1  dir2", "dir3"],
      typed: 40,
    },
    {
      // It stays on one row.
      below: [" ".repeat(29), " ".repeat(29)],
      cursorY: 5,
      how: "a menu below a short one was written over with spaces",
      menu: [],
      typed: 3,
    },
    {
      // ConPTY takes two rows of one line of spaces for one more row.
      below: [" ".repeat(45)],
      cursorY: 5,
      how: "one line of spaces over two rows is below a short one",
      menu: [],
      typed: 3,
    },
    {
      // The space at the end of a row belongs to a line that goes on.
      below: [`${"B".repeat(29)} \u6f22\u5b57`],
      cursorY: 5,
      how: "a line below it goes on behind a space",
      menu: [`${"B".repeat(29)} \u6f22\u5b57`],
      typed: 40,
    },
  ])(
    "keeps PowerShell's command on ConPTY's rows when $how",
    async ({ below, cursorY, menu, typed }) => {
      const terminal = conPtyTerminal(30, 8),
        reflow = new ConPtyReflow(terminal),
        { normal } = terminal.buffer,
        history = Array.from({ length: 10 }, (_, index) => `h${String(index)}`),
        command = `> ${"x".repeat(typed)}`;
      reflow.active = true;
      try {
        await write(terminal, [...history, command, ...below].join("\r\n"));
        // The last two rows of the screen are below the command.
        await write(terminal, `\x1b[6;${String((command.length % 30) + 1)}H`);

        expect(reflow.resize(20, 8).conPtyCursorY).toBe(cursorY);
        expect([normal.cursorX, normal.cursorY]).toEqual([
          command.length % 20,
          cursorY,
        ]);
        expect(lines(terminal)).toEqual([...history, command, ...menu]);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it.each([
    { how: "a long command", menu: "", typed: 25 },
    { how: "a long command with a menu below", menu: "dir", typed: 25 },
    { how: "a short command", menu: "", typed: 3 },
  ])(
    "keeps the color of a bar below $how although it holds only spaces",
    async ({ menu, typed }) => {
      const terminal = conPtyTerminal(20, 6),
        reflow = new ConPtyReflow(terminal),
        { normal } = terminal.buffer;
      reflow.active = true;
      try {
        await write(
          terminal,
          `> ${"x".repeat(typed)}\r\n\x1b[44m${menu.padEnd(19)}\x1b[m\x1b[1;5H`,
        );
        const command = typed > 18 ? 2 : 1;

        reflow.resize(15, 6);
        const bar = normal.getLine(command);
        expect(bar?.translateToString(true)).toBe(menu);
        expect(
          Array.from({ length: 15 }, (_, x) => bar?.getCell(x)?.getBgColor()),
        ).toEqual(Array<number>(15).fill(4));
        expect(normal.getLine(command + 1)?.isWrapped).toBe(false);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it.each([
    {
      command: "> cmd",
      steps: [
        // The menu's 60 cells take three rows. Two rows are gone from the top.
        { cursor: [5, 2], joined: [false, false, true, true], size: [20, 6] },
        // Its last row did not go on, so 40 cells are left.
        { cursor: [5, 2], joined: [false, false, false, false], size: [40, 6] },
      ],
    },
    {
      command: `> ${"x".repeat(25)}`,
      steps: [
        { cursor: [7, 2], joined: [true, false, true, true], size: [20, 6] },
        {
          cursor: [27, 1],
          joined: [false, false, false, false],
          size: [40, 6],
        },
      ],
    },
  ])(
    "keeps $command on ConPTY's row where Windows PowerShell closed a menu",
    async ({ command, steps }) => {
      const terminal = conPtyTerminal(30, 8),
        reflow = new ConPtyReflow(terminal),
        { normal } = terminal.buffer,
        history = Array.from({ length: 10 }, (_, index) => `h${String(index)}`),
        below = (y: number): IBufferLine | undefined =>
          normal.getLine(normal.baseY + normal.cursorY + y);
      reflow.active = true;
      try {
        // It writes one run of spaces over the three rows of the menu. ConPTY
        // counts the first two as full, as they go on in the next one.
        await write(
          terminal,
          `${[...history, command, " ".repeat(90)].join("\r\n")}\x1b[5;3H\x1b[5;${String(command.length + 1)}H`,
        );

        for (const {
          cursor,
          joined,
          size: [columns = 0, rows = 0],
        } of steps) {
          expect(reflow.resize(columns, rows).conPtyCursorY).toBe(cursor[1]);
          expect([normal.cursorX, normal.cursorY]).toEqual(cursor);
          expect(lines(terminal)).toEqual([...history, command]);
          expect(joined.map((_, y) => below(y)?.isWrapped)).toEqual(joined);
          // What is printed there next must not end in spaces.
          expect(
            joined
              .slice(1)
              .map((_, y) => below(y + 1)?.translateToString(true)),
          ).toEqual(["", "", ""]);
        }
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it.each([
    {
      // xterm.js drops the last rows for the ones it adds, also those it has
      // just moved text to. So the blank row must not stay in the text's line.
      columns: 10,
      cursor: [7, 1],
      more: [],
      name: "the last text",
      rows: 4,
    },
    {
      // Here it must: it would take a row that ConPTY does not have.
      columns: 15,
      cursor: [12, 1],
      more: ["b"],
      name: "text with more below",
      rows: 5,
    },
  ])(
    "keeps $name below a long command when spaces go on from it",
    async ({ columns, cursor, more, rows }) => {
      const terminal = conPtyTerminal(20, rows),
        reflow = new ConPtyReflow(terminal),
        { normal } = terminal.buffer,
        command = `> ${"x".repeat(25)}`,
        text = "a".repeat(20);
      reflow.active = true;
      try {
        await write(
          terminal,
          `${[command, `${text}${" ".repeat(20)}`, ...more].join("\r\n")}\x1b[2;8H`,
        );

        expect(reflow.resize(columns, rows).conPtyCursorY).toBe(cursor[1]);
        expect([normal.cursorX, normal.cursorY]).toEqual(cursor);
        expect(lines(terminal)).toEqual([command, text, ...more]);
        expect(normal.length).toBe(5);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it("keeps the command whole when ConPTY shows only its last row", async () => {
    const terminal = conPtyTerminal(20, 5),
      reflow = new ConPtyReflow(terminal),
      { normal } = terminal.buffer,
      command = `> ${"x".repeat(15)}`;
    reflow.active = true;
    try {
      // Windows PowerShell closed a menu of three rows with one run of spaces.
      // ConPTY counts the first two as full. At 10 columns they push the command
      // up until only its last row is left on the screen.
      await write(
        terminal,
        `${command}\r\n${" ".repeat(60)}\x1b[1;3H\x1b[1;18H`,
      );

      expect(reflow.resize(10, 5).conPtyCursorY).toBe(0);
      expect([normal.cursorX, normal.cursorY]).toEqual([7, 0]);
      expect(lines(terminal)).toEqual([command]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("keeps the command whole when the cursor is on the first of its new rows", async () => {
    const terminal = conPtyTerminal(20, 5),
      reflow = new ConPtyReflow(terminal),
      { normal } = terminal.buffer,
      command = `> ${"x".repeat(15)}`;
    reflow.active = true;
    try {
      // As in PowerShell after some presses of the left arrow key.
      await write(terminal, `out\r\n${command}\x1b[2;3H\x1b[2;18H\x1b[2;6H`);

      expect(reflow.resize(10, 5).conPtyCursorY).toBe(1);
      expect([normal.cursorX, normal.cursorY]).toEqual([5, 1]);
      expect(lines(terminal)).toEqual(["out", command]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it.each([
    {
      columns: [20, 10],
      name: "keeps ConPTY's row for spaces that end a full line below",
      shown: ["xxxxxxx ", "a".repeat(10), "a".repeat(10), " ", "b"],
      text: `> ${"x".repeat(25)}\r\n${"a".repeat(20)}${" ".repeat(20)}\r\nb\x1b[2;8H`,
    },
    {
      columns: [10, 20],
      name: "keeps ConPTY's row for such spaces in a wider pane",
      shown: [`> ${"x".repeat(15)} `, "a".repeat(20), " ", "b", "", ""],
      text: `> ${"x".repeat(15)}\r\n${"a".repeat(20)}${" ".repeat(5)}\r\nb\x1b[2;8H`,
    },
    {
      columns: [20, 10],
      name: "keeps ConPTY's row for such spaces in the cursor's line",
      shown: ["x".repeat(10), "x".repeat(10), " ", "b", ""],
      text: `${"x".repeat(20)}${" ".repeat(20)}\r\nb\x1b[1;6H`,
    },
    {
      columns: [20, 10],
      name: "leaves an empty row between text empty",
      shown: ["x".repeat(10), "xxxxxxx ", "a", "", "b"],
      text: `> ${"x".repeat(25)}\r\na\r\n\r\nb\x1b[2;8H`,
    },
    {
      columns: [20, 10],
      name: "keeps typed spaces before the cursor when text is below",
      shown: [
        "> xxxxxxxx",
        "x".repeat(10),
        "xxxxxxx   ",
        " ".repeat(6),
        "a",
        "",
      ],
      text: `\x1b[?25l> ${"x".repeat(25)}${" ".repeat(8)}\r\na\x1b[2;16H\x1b[?25h`,
    },
  ])("$name", async ({ columns: [from = 0, to = 0], shown, text }) => {
    const rows = shown.length,
      terminal = conPtyTerminal(from, rows),
      reflow = new ConPtyReflow(terminal),
      { normal } = terminal.buffer;
    reflow.active = true;
    try {
      await write(terminal, text);
      const { conPtyCursorY } = reflow.resize(to, rows);

      expect(normal.cursorY).toBe(conPtyCursorY);
      expect(
        Array.from({ length: rows }, (_, y) =>
          normal.getLine(normal.baseY + y)?.translateToString(true),
        ),
      ).toEqual(shown);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("leaves blank rows below a line that starts in the scrollback alone", async () => {
    const terminal = conPtyTerminal(10, 4),
      reflow = new ConPtyReflow(terminal),
      { normal } = terminal.buffer;
    reflow.active = true;
    try {
      // The terminal does not rewrap this line as ConPTY does, so no row below
      // it can be told by ConPTY's rows.
      await write(terminal, `h0\r\n${"a".repeat(23)}\r\n\r\n\x1b[1;4H`);
      reflow.resize(6, 4);

      expect(
        Array.from(
          { length: normal.length },
          (_, y) => normal.getLine(y)?.isWrapped,
        ),
      ).toEqual([false, false, true, true, false, false]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it.each([
    {
      command: "> cmd",
      joined: [false, false, false, true, false, true, false],
      move: "\x1b[3A\r\x1b[5C",
      name: "a program moved the cursor by relative moves",
      repaints: false,
    },
    {
      command: "> cmd",
      joined: [false, false, false, true, false, true, false],
      move: "\x1b[1;6H",
      name: "text stands below the cursor",
      repaints: false,
    },
    {
      command: `> ${"x".repeat(25)}`,
      joined: [false, true, false, false, true, false, true],
      move: "\x1b[1;6H",
      name: "the console host draws its rows again",
      repaints: true,
    },
  ])(
    "does not join the rows of two lines when $name",
    async ({ command, joined, move, repaints }) => {
      const terminal = conPtyTerminal(20, 7),
        reflow = new ConPtyReflow(terminal);
      reflow.active = true;
      reflow.repaints = repaints;
      try {
        // The spaces after "b" take a row here, but none on ConPTY.
        await write(
          terminal,
          `${command}\r\na\r\nb${" ".repeat(17)}\r\n${"x".repeat(40)}\x1b[1K\x1b[A\x1b[1K${move}`,
        );
        reflow.resize(15, 7);

        expect(terminal.buffer.normal.cursorY).toBe(0);
        expect(
          Array.from(
            { length: 7 },
            (_, y) => terminal.buffer.normal.getLine(y)?.isWrapped,
          ),
        ).toEqual(joined);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it("leaves rows of spaces alone where ConPTY drops the end of the cursor's line", async () => {
    const terminal = conPtyTerminal(20, 5),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      await write(terminal, `${"a".repeat(60)}\r\n${" ".repeat(15)}\x1b[1;6H`);
      reflow.resize(10, 5);

      expect(terminal.buffer.normal.getLine(3)?.translateToString(true)).toBe(
        " ".repeat(10),
      );
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("ends the row of a menu after its text when the scrollback is full", async () => {
    const terminal = conPtyTerminal(20, 5),
      reflow = new ConPtyReflow(terminal),
      { normal } = terminal.buffer,
      command = `> ${"x".repeat(25)}`;
    terminal.options.scrollback = 2;
    reflow.active = true;
    try {
      // The first row that is left is the rest of a line. xterm.js gives it for
      // the row after the last one, too.
      await write(
        terminal,
        `${"a".repeat(70)}\r\nh1\r\nh2\r\n${command}\r\n${"dir".padEnd(19)}\x1b[4;8H`,
      );
      expect(normal.getLine(normal.length)?.isWrapped).toBe(true);

      expect(reflow.resize(15, 5).conPtyCursorY).toBe(3);
      expect([normal.cursorX, normal.cursorY]).toEqual([12, 3]);
      expect(lines(terminal).slice(-4)).toEqual(["h1", "h2", command, "dir"]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it.each([
    {
      below: ["bar", ""],
      how: "goes up from the cursor",
      move: "\x1b[2A\x1b[6G",
    },
    {
      below: ["bar", "more"],
      how: "has text below them",
      move: "\x1b[2;3H\x1b[2;6H",
    },
    {
      below: ["more", "bar"],
      how: "has text above them",
      move: "\x1b[2;3H\x1b[2;6H",
    },
  ])(
    "leaves blank rows below a short line as they are when the program $how",
    async ({ below, move }) => {
      const terminal = conPtyTerminal(20, 5),
        reflow = new ConPtyReflow(terminal),
        { normal } = terminal.buffer,
        // A colored bar without text.
        bar = `\x1b[44m${" ".repeat(10)}\x1b[m`,
        y = 2 + below.indexOf("bar");
      reflow.active = true;
      try {
        await write(
          terminal,
          `h\r\n> cmd\r\n${below.join("\r\n").replace("bar", bar)}${move}`,
        );
        expect([normal.cursorX, normal.cursorY]).toEqual([5, 1]);

        reflow.resize(15, 5);
        expect(normal.getLine(y)?.translateToString(true)).toBe(" ".repeat(10));
        expect(normal.getLine(y)?.getCell(5)?.getBgColor()).toBe(4);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it.each([
    { below: [15, 15, 15], head: "head", line: "a short line" },
    { below: [15, 5, 15], head: "H".repeat(15), line: "a line that wraps" },
  ])(
    "leaves the rows alone where ConPTY drops text below its cursor on $line",
    async ({ below, head }) => {
      // ConPTY keeps its cursor's row on the screen and drops what no longer
      // fits below it; the terminal has nowhere to put rows below its last one.
      const corrected = conPtyTerminal(20, 5),
        plain = conPtyTerminal(20, 5),
        reflow = new ConPtyReflow(corrected),
        text = `${head}\r\n${below.map((length) => "X".repeat(length)).join("\r\n")}\x1b[1;3H`;
      reflow.active = true;
      await write(corrected, text);
      await write(plain, text);
      try {
        expect(reflow.resize(10, 5)).toEqual({
          conPtyCursorY: 0,
          guarded: 0,
          shifted: 0,
        });
        plain.resize(10, 5);
        expect(lines(corrected)).toEqual(lines(plain));
        expect(corrected.buffer.normal.cursorY).toBe(
          plain.buffer.normal.cursorY,
        );
      } finally {
        reflow.dispose();
        corrected.dispose();
        plain.dispose();
      }
    },
  );
});

/**
 * A shell with text typed at its prompt, on a console like ConPTY's: as tall as
 * the window, without a scrollback. Each method returns the bytes it writes.
 * For a resize `cmd.exe` takes its cursor to the start of its input, and writes
 * the input again after it. PowerShell leaves its cursor where it is, and
 * writes its input again with the next key. It hides the cursor to write.
 */
class ShellAtPrompt {
  #typed = "";
  /** The lines above the prompt that are still on the console. */
  #above: readonly string[];

  public constructor(
    private readonly shell: "cmd.exe" | "PowerShell",
    private readonly prompt: string,
    output: readonly string[],
    private columns: number,
    private rows: number,
  ) {
    this.#above = output.slice(1 - rows);
  }

  /** A move to where the console has the cursor. */
  public cursor(): string {
    return this.#moveTo((this.prompt + this.#typed).length);
  }

  public type(text: string): string {
    const start = this.prompt.length,
      from = this.shell === "cmd.exe" ? start + this.#typed.length : start;
    this.#typed += text;
    const bytes = this.#draw(from);
    return this.shell === "cmd.exe" ? bytes : `\x1b[?25l${bytes}\x1b[?25h`;
  }

  public resize(columns: number, rows: number): string {
    this.columns = columns;
    this.rows = rows;
    const { length } = this.prompt + this.#typed;
    if (this.shell === "PowerShell") {
      this.#fit(length + 1);
      return "";
    }
    this.#fit(length);
    return `${this.#moveTo(this.prompt.length)}\x1b[J${this.#draw(this.prompt.length)}`;
  }

  #rowsOf(cells: number): number {
    return Math.max(1, Math.ceil(cells / this.columns));
  }

  /** The row the prompt starts on. */
  #promptRow(): number {
    return this.#above.reduce(
      (sum, line) => sum + this.#rowsOf(line.length),
      0,
    );
  }

  /** Rows drop off the top until the prompt's line of `cells` cells fits. */
  #fit(cells: number): void {
    while (this.#promptRow() + this.#rowsOf(cells) > this.rows) {
      const [top = "", ...rest] = this.#above;
      this.#above =
        top.length > this.columns ? [top.slice(this.columns), ...rest] : rest;
    }
  }

  /** A move to a cell of the prompt's line. */
  #moveTo(cell: number): string {
    const row = this.#promptRow() + Math.floor(cell / this.columns);
    return `\x1b[${String(row + 1)};${String((cell % this.columns) + 1)}H`;
  }

  /** Write the prompt's line from a cell on, and leave the cursor after it. */
  #draw(from: number): string {
    const line = this.prompt + this.#typed,
      start = this.#moveTo(from);
    this.#fit(line.length + 1);
    return `${start}${line.slice(from)}${
      // The cursor goes to the next row when the text ends at the edge.
      line.length % this.columns === 0 ? " \r" : ""
    }${this.cursor()}`;
  }
}

describe("ConPtyReflow with a long command at the prompt", () => {
  const PROMPT = "C:\\V1>",
    // Without spaces: `lines` drops one at the end of a wrapped row.
    COMMAND = ".\\build.cmd/target:everything/mode:release",
    /** Every fourth line is long enough to wrap in a narrow pane. */
    OUTPUT = Array.from({ length: 20 }, (_, index) =>
      `output ${String(index).padStart(2, "0")}`.padEnd(
        index % 4 === 0 ? 33 : 9,
        ".",
      ),
    ),
    COLUMNS = 60,
    ROWS = 8,
    LAST_ROW = "the prompt on the last row",
    TALLER = "blank rows below the prompt",
    ONE_STEP = { drag: [25], how: "in one step" },
    STEPS = { drag: [55, 49, 44, 37, 31, 25], how: "in several steps" },
    BACK = { drag: [44, 25, 38, 60], how: "and back" },
    /** Newer versions of ConPTY ask for the cursor when PowerShell does. */
    ASKED = "PowerShell, which asks for the cursor",
    SHELLS = ["cmd.exe", "PowerShell", ASKED] as const;

  interface Prompt {
    readonly reflow: ConPtyReflow;
    readonly shell: ShellAtPrompt;
    readonly terminal: Terminal;
    /** Resize the terminal, then ConPTY, and take what the shell writes. */
    readonly resize: (columns: number, rows?: number) => Promise<void>;
    readonly type: (text: string) => Promise<void>;
  }

  /** The output and the prompt; for {@link TALLER} the pane then grows. */
  async function shellAtPrompt(
    name: (typeof SHELLS)[number],
    start: string,
    { path = PROMPT, scrollback = 1000 } = {},
  ): Promise<Prompt> {
    const terminal = conPtyTerminal(COLUMNS, ROWS),
      reflow = new ConPtyReflow(terminal),
      shell = new ShellAtPrompt(
        name === "cmd.exe" ? name : "PowerShell",
        path,
        OUTPUT,
        COLUMNS,
        ROWS,
      ),
      rows = start === TALLER ? ROWS + 4 : ROWS,
      reports: string[] = [],
      resize = async (columns: number, height = rows): Promise<void> => {
        reflow.resize(columns, height);
        await write(terminal, shell.resize(columns, height));
      },
      type = async (text: string): Promise<void> => {
        if (name === ASKED) {
          await write(terminal, "\x1b[6n");
          // ConPTY goes on from the terminal's cursor: it has to be its own.
          expect(reports.pop()?.replace("R", "H")).toBe(shell.cursor());
          await write(terminal, shell.cursor());
        }
        await write(terminal, shell.type(text));
      };
    terminal.onData((data) => {
      reports.push(data);
    });
    terminal.options.scrollback = scrollback;
    reflow.active = true;
    await write(terminal, `${OUTPUT.join("\r\n")}\r\n${path}`);
    if (rows > ROWS) {
      reflow.resize(COLUMNS, rows);
      shell.resize(COLUMNS, rows);
    }
    return { reflow, resize, shell, terminal, type };
  }

  function dispose({ reflow, terminal }: Prompt): void {
    reflow.dispose();
    terminal.dispose();
  }

  it.each(
    SHELLS.flatMap((name) =>
      [LAST_ROW, TALLER].flatMap((start) =>
        [ONE_STEP, STEPS, BACK].map((drag) => ({ name, start, ...drag })),
      ),
    ),
  )(
    "keeps the output and the command whole: $name, $start, narrowed $how",
    async ({ drag, name, start }) => {
      const prompt = await shellAtPrompt(name, start),
        { resize, terminal, type } = prompt;
      try {
        await type(COMMAND);
        for (const columns of drag) {
          await resize(columns);
        }

        expect(lines(terminal)).toEqual([...OUTPUT, `${PROMPT}${COMMAND}`]);
        await type("!");
        expect(lines(terminal)).toEqual([...OUTPUT, `${PROMPT}${COMMAND}!`]);
        await resize(20);
        await type("?");
        expect(lines(terminal)).toEqual([...OUTPUT, `${PROMPT}${COMMAND}!?`]);
      } finally {
        dispose(prompt);
      }
    },
  );

  it.each(
    SHELLS.flatMap((name) =>
      [LAST_ROW, TALLER].flatMap((start) =>
        [
          { drag: [48], how: "in one step" },
          { drag: [24], how: "in one step to two rows" },
          { drag: [50, 49, 48], how: "in several steps" },
        ].map((drag) => ({ name, start, ...drag })),
      ),
    ),
  )(
    "keeps the command whole at a width it fills exactly: $name, $start, $how",
    async ({ drag, name, start }) => {
      const prompt = await shellAtPrompt(name, start),
        { resize, terminal, type } = prompt,
        line = `${PROMPT}${COMMAND}`;
      expect(line).toHaveLength(48);
      try {
        await type(COMMAND);
        for (const columns of drag) {
          await resize(columns);
        }

        expect(lines(terminal)).toEqual([...OUTPUT, line]);
        await type("!");
        expect(lines(terminal)).toEqual([...OUTPUT, `${line}!`]);
      } finally {
        dispose(prompt);
      }
    },
  );

  it.each(SHELLS)(
    "knows the command's line again after a full-screen program: %s",
    async (name) => {
      const prompt = await shellAtPrompt(name, LAST_ROW),
        { resize, terminal, type } = prompt;
      try {
        await type(COMMAND);
        await write(terminal, "\x1b[?1049h\x1b[2J\x1b[2;3Hmenu\r\n\x1b[?1049l");
        await resize(25);

        await type("!");
        expect(lines(terminal)).toEqual([...OUTPUT, `${PROMPT}${COMMAND}!`]);
      } finally {
        dispose(prompt);
      }
    },
  );

  it.each(["PowerShell", ASKED] as const)(
    "keeps the command whole at that width after a cursor key: %s",
    async (name) => {
      const prompt = await shellAtPrompt(name, LAST_ROW),
        { resize, shell, terminal, type } = prompt;
      try {
        await type(COMMAND);
        // Home, then End: PowerShell shows the cursor for both moves.
        await write(terminal, `\x1b[${String(ROWS)};7H`);
        await write(terminal, shell.cursor());
        await resize(48);
        await type("!");

        expect(lines(terminal)).toEqual([...OUTPUT, `${PROMPT}${COMMAND}!`]);
      } finally {
        dispose(prompt);
      }
    },
  );

  it.each([48, 24])(
    "keeps the command whole when cmd.exe wrote nothing before the pane got %i columns",
    async (columns) => {
      const prompt = await shellAtPrompt("cmd.exe", LAST_ROW),
        { reflow, resize, shell, terminal, type } = prompt;
      try {
        await type(COMMAND);
        reflow.resize(50, ROWS);
        shell.resize(50, ROWS);
        await resize(columns);

        expect(lines(terminal)).toEqual([...OUTPUT, `${PROMPT}${COMMAND}`]);
      } finally {
        dispose(prompt);
      }
    },
  );

  it("keeps the command whole when the pane gets lower at that width", async () => {
    const prompt = await shellAtPrompt("cmd.exe", LAST_ROW),
      { resize, terminal, type } = prompt,
      line = `${PROMPT}${COMMAND}`;
    try {
      await type(COMMAND);
      await resize(line.length);
      await resize(line.length, ROWS - 2);

      expect(lines(terminal)).toEqual([...OUTPUT, line]);
    } finally {
      dispose(prompt);
    }
  });

  it.each(SHELLS)(
    "keeps the newest output when the scrollback is full: %s",
    async (name) => {
      const prompt = await shellAtPrompt(name, TALLER, { scrollback: 10 }),
        { resize, terminal, type } = prompt;
      try {
        await type(COMMAND);
        await resize(25);
        await type("!");

        const kept = lines(terminal);
        expect(kept.length).toBeLessThan(OUTPUT.length);
        // The top of the scrollback can be the rest of a line.
        expect(kept.slice(1)).toEqual(
          [...OUTPUT, `${PROMPT}${COMMAND}!`].slice(1 - kept.length),
        );
      } finally {
        dispose(prompt);
      }
    },
  );

  it.each(SHELLS)(
    "keeps the output and what is typed later whole at an empty prompt: %s",
    async (name) => {
      const prompt = await shellAtPrompt(name, LAST_ROW),
        { resize, terminal, type } = prompt;
      try {
        for (const columns of STEPS.drag) {
          await resize(columns);
        }
        await type("dir");

        expect(lines(terminal)).toEqual([...OUTPUT, `${PROMPT}dir`]);
      } finally {
        dispose(prompt);
      }
    },
  );

  it.each([
    {
      clear: "\x1b[4;3H\x1b[K\x1b[5;1H\x1b[K\x1b[4;3H",
      cursorY: 3,
      name: "cmd.exe",
      typed: 25,
    },
    {
      clear: "\x1b[3;3H\x1b[K\x1b[4;1H\x1b[K\x1b[E\x1b[K\x1b[3;3H",
      cursorY: 1,
      name: "cmd.exe",
      typed: 45,
    },
    {
      clear: `\x1b[?25l\x1b[4;3H${" ".repeat(25)}\x1b[4;3H`,
      cursorY: 3,
      name: "PowerShell",
      typed: 25,
    },
  ])(
    "gives $name's line the rows ConPTY does after $typed characters are deleted",
    async ({ clear, cursorY, typed }) => {
      const terminal = conPtyTerminal(20, 5),
        reflow = new ConPtyReflow(terminal);
      reflow.active = true;
      try {
        await write(
          terminal,
          `h0\r\nh1\r\na\r\nb\r\nc\r\n> ${"x".repeat(typed)}${clear}`,
        );

        // ConPTY still has a full row for each one the text went on from.
        expect(reflow.resize(10, 5)).toMatchObject({ conPtyCursorY: cursorY });
        const { normal } = terminal.buffer;
        expect([normal.cursorX, normal.cursorY]).toEqual([2, cursorY]);
        expect(lines(terminal)).toEqual(["h0", "h1", "a", "b", "c", ">"]);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it.each([
    {
      clear: "",
      cursorY: 3,
      how: "fills the new width",
      size: 18,
      whole: ["h0", "h1", "C:\\Users\\me\\Vault>dir"],
    },
    {
      clear: "",
      cursorY: 4,
      how: "fills two rows",
      size: 9,
      whole: ["h0", "h1", "C:\\Users\\me\\Vault>dir"],
    },
    {
      clear: "\x1b[1;1H\x1b[2J",
      cursorY: 1,
      how: "fills the new width after the screen was cleared",
      size: 18,
      whole: ["C:\\Users\\me\\Vault>dir"],
    },
    {
      // F7 lists the last commands below the prompt until Escape.
      clear: "",
      cursorY: 3,
      how: "fills the new width after a list was open below it",
      list: "\x1b7\x1b[?25l\x1b[3;19H\r\n\x1b[K 0: dir\x1b[4;30H\x1b8\x1b[?25h\x1b[4;1H\x1b[K\x1b[3;19H",
      size: 18,
      whole: ["h0", "h1", "C:\\Users\\me\\Vault>dir"],
    },
    {
      clear: "",
      cursorY: 3,
      how: "fills the new width after a menu below it was written over",
      list: "\x1b[4;1H 0: dir\x1b[4;1H       \x1b[3;19H",
      size: 18,
      whole: ["h0", "h1", "C:\\Users\\me\\Vault>dir"],
    },
  ])(
    "gives cmd.exe's cursor the row after an empty prompt that $how",
    async ({ clear, cursorY, list = "", size, whole }) => {
      const terminal = conPtyTerminal(30, 5),
        reflow = new ConPtyReflow(terminal),
        prompt = clear === "" ? "3" : "1",
        row = String(cursorY + 1);
      reflow.active = true;
      try {
        await write(
          terminal,
          `h0\r\nh1\r\n${clear}C:\\Users\\me\\Vault>${list}\x1b[${prompt};19Hx\x1b[${prompt};19H \x1b[${prompt};19H`,
        );

        expect(reflow.resize(size, 5).conPtyCursorY).toBe(cursorY);
        const { normal } = terminal.buffer;
        expect([normal.cursorX, normal.cursorY]).toEqual([0, cursorY]);

        await write(
          terminal,
          `\x1b[${row};1H\x1b[J\x1b[${row};1Hdir\x1b[${row};4H`,
        );
        reflow.resize(30, 5);

        expect(lines(terminal)).toEqual(whole);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it.each([
    {
      cursor: [3, 1],
      how: "one row",
      row: 4,
      size: 6,
      text: `a\r\nb\r\nc\r\n> ${"x".repeat(19)}\x1b[5;3H\x1b[K\x1b[6;1H\x1b[K\x1b[5;3H`,
      whole: ["h0", "h1", "a", "b", "c", "> y"],
      widths: [9, 4],
    },
    {
      cursor: [3, 0],
      how: "more rows than the screen has at the last width",
      row: 2,
      size: 6,
      text: `a\r\nb\r\nc\r\n> ${"x".repeat(40)}\x1b[4;3H\x1b[K\x1b[5;1H\x1b[K\x1b[E\x1b[K\x1b[4;3H`,
      whole: ["h0", "h1", "a", "b", "c", "> y"],
      widths: [9, 4],
    },
    {
      cursor: [5, 3],
      how: "two rows after a prompt that wraps",
      row: 5,
      size: 8,
      text: `a\r\nC:\\Vault1>${"x".repeat(40)}\x1b[4;11H\x1b[K\x1b[5;1H\x1b[K\x1b[E\x1b[K\x1b[4;11H`,
      whole: ["h0", "h1", "a", "C:\\Vault1>y"],
      widths: [8, 6],
    },
  ])(
    "keeps deleted rows below the command as ConPTY does: $how",
    async ({
      cursor,
      row,
      size,
      text,
      whole,
      widths: [first = 0, last = 0],
    }) => {
      const terminal = conPtyTerminal(20, size),
        reflow = new ConPtyReflow(terminal);
      reflow.active = true;
      try {
        await write(terminal, `h0\r\nh1\r\n${text}`);
        reflow.resize(first, size);
        // The first key after a resize clears what is below the prompt.
        const at = `\x1b[${String(row)};`;
        await write(terminal, `${at}3H\x1b[J${at}3Hy${at}4H`);

        expect(reflow.resize(last, size).conPtyCursorY).toBe(cursor[1]);
        const { normal } = terminal.buffer;
        expect([normal.cursorX, normal.cursorY]).toEqual(cursor);
        expect(lines(terminal)).toEqual(whole);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it("keeps an empty prompt and what is typed next together at each width", async () => {
    const terminal = conPtyTerminal(30, 5),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      await write(
        terminal,
        `h0\r\nC:\\Vault1>${"x".repeat(25)}\x1b[2;11H\x1b[K\x1b[3;1H\x1b[K\x1b[2;11H`,
      );
      reflow.resize(10, 5);
      reflow.resize(30, 5);
      await write(terminal, "\x1b[2;11Hdir");

      expect(lines(terminal)).toEqual(["h0", "C:\\Vault1>dir"]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it.each([
    {
      columns: 28,
      cursorY: 2,
      how: "a move with the cursor hidden, before the prompt",
      text: "h0\r\nh1\r\n\x1b[?25l\x1b[3;5H\x1b[?25h\rC:\\Users\\me\\Vault>\x1b[3;19Hgit status\x1b[3;29H",
    },
    {
      columns: 10,
      cursorY: 1,
      how: "its end was deleted",
      text: `h0\r\n> \x1b[2;3H${"x".repeat(25)}\x1b[2;28H\x1b[2;11H\x1b[K\x1b[2;11H`,
    },
    {
      columns: 10,
      cursorY: 3,
      how: "a list was open below it and the cursor went to its start and end",
      text: "h0\r\nh1\r\nC:\\V1>\x1b[3;7H0123456789abcd\x1b[3;21H\x1b7\x1b[?25l\x1b[3;21H\r\n\x1b[K 0: dir\x1b[4;30H\x1b8\x1b[?25h\x1b[4;1H\x1b[K\x1b[3;21H\x1b[3;7H\x1b[3;21H",
    },
  ])(
    "needs no cell for cmd.exe's cursor behind a command that fills the width after $how",
    async ({ columns, cursorY, text }) => {
      const terminal = conPtyTerminal(30, 5),
        reflow = new ConPtyReflow(terminal);
      reflow.active = true;
      try {
        await write(terminal, text);

        expect(reflow.resize(columns, 5).conPtyCursorY).toBe(cursorY);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it("gives cmd.exe's cursor a row at each width that an empty prompt fills", async () => {
    const terminal = conPtyTerminal(30, 6),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      await write(
        terminal,
        "h0\r\nC:\\Users\\me\\Vault>\x1b[2;19Hx\x1b[2;19H \x1b[2;19H",
      );
      expect(reflow.resize(9, 6).conPtyCursorY).toBe(3);
      await write(
        terminal,
        "\x1b[4;1H\x1b[J\x1b[4;1Hx\x1b[4;2H\x1b[4;1H \x1b[4;1H",
      );

      expect(reflow.resize(6, 6).conPtyCursorY).toBe(4);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  // `cmd.exe` writes the line itself, from the start of the input, and the
  // console host's line editor writes nothing until the next key.
  it.each([
    { how: "the first name", input: ".\\b\x1b[8;10H\x1b[8;7H" },
    { how: "a name at an empty prompt", input: "" },
    {
      before: "\x1b[8;1H\x1b[J",
      how: "a name at a prompt on a cleared screen",
      input: "",
    },
    {
      how: "the next name, with blanks over the last one",
      input: `${"x".repeat(54)}\x1b[8;7H\x1b7\x1b[8;7H${" ".repeat(34)}\x1b[9;1H${" ".repeat(20)}\x1b8`,
    },
    {
      how: "a name after a longer command was deleted",
      input: `${"x".repeat(54)}\x1b[8;7H.\\b\x1b[K\x1b[9;1H\x1b[K\x1b[8;10H\x1b[8;7H`,
    },
    {
      columns: 35,
      how: "a name that fills the new width",
      input: ".\\b\x1b[8;10H\x1b[8;7H",
      row: 7,
    },
    {
      // The cursor waits behind the last column. `cmd.exe` moves it onto that
      // column and writes over the end of the prompt.
      how: "a name at a prompt that fills its row",
      input: "",
      prompt: `${"p".repeat(39)}>`,
      start: 39,
    },
  ])(
    "keeps a command whole that Tab completed to $how",
    async ({
      before = "",
      columns = 25,
      input,
      prompt = PROMPT,
      row = 8,
      start = 6,
    }) => {
      const terminal = conPtyTerminal(40, 9),
        reflow = new ConPtyReflow(terminal),
        command = ".\\build.cmd/target:everything",
        output = OUTPUT.slice(-7),
        move = (cells: number): string => `\x1b[8;${String(cells + 1)}H`,
        again = move(start % columns);
      reflow.active = true;
      try {
        await write(
          terminal,
          `${output.join("\r\n")}\r\n${before}${prompt}${move(start)}${input}${command}`,
        );
        expect(reflow.resize(columns, 9).conPtyCursorY).toBe(row);

        // The line editor draws it again on ConPTY's rows.
        await write(terminal, `${again}\x1b[J${again}${command}`);
        expect(lines(terminal)).toEqual([
          ...output,
          `${prompt.slice(0, start)}${command}`,
        ]);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it("keeps a command whole that Tab completed after an earlier resize", async () => {
    const terminal = conPtyTerminal(40, 9),
      reflow = new ConPtyReflow(terminal),
      command = ".\\build.cmd/target:everything",
      output = OUTPUT.slice(-7);
    reflow.active = true;
    try {
      await write(
        terminal,
        `${output.join("\r\n")}\r\n${PROMPT}\x1b[8;7H.\\b\x1b[8;10H`,
      );
      reflow.resize(36, 9);
      await write(terminal, "\x1b[8;7H\x1b[J\x1b[8;7H.\\b\x1b[8;10H");
      await write(terminal, `\x1b[8;7H${command}`);
      expect(reflow.resize(25, 9).conPtyCursorY).toBe(8);

      await write(terminal, `\x1b[8;7H\x1b[J\x1b[8;7H${command}`);
      expect(lines(terminal)).toEqual([...output, `${PROMPT}${command}`]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("knows an empty prompt with wide characters at each width", async () => {
    const terminal = conPtyTerminal(30, 5),
      reflow = new ConPtyReflow(terminal),
      prompt = "C:\\Users\\\u592a\u90ce>";
    reflow.active = true;
    try {
      await write(
        terminal,
        `h0\r\nh1\r\n${prompt}\x1b[3;15Hx\x1b[3;15H \x1b[3;15H`,
      );
      // The second wide character does not fit at the end of the first row.
      reflow.resize(12, 5);
      await write(
        terminal,
        "\x1b[4;4H\x1b[J\x1b[4;4Hx\x1b[4;5H\x1b[4;4H \x1b[4;4H",
      );

      // The prompt fills the row, and the cursor stands on the next one.
      expect(reflow.resize(14, 5).conPtyCursorY).toBe(3);
      await write(terminal, "\x1b[4;1H\x1b[J\x1b[4;1Hdir\x1b[4;4H");
      expect(lines(terminal)).toEqual(["h0", "h1", `${prompt}dir`]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("leaves a blank row alone where ConPTY has a row the terminal lost", async () => {
    const text = `${"0123456789".repeat(4)}01234`,
      terminal = conPtyTerminal(10, 6),
      reflow = new ConPtyReflow(terminal);
    terminal.options.scrollback = 1;
    reflow.active = true;
    try {
      await write(
        terminal,
        `h0\r\nh1\r\nh2\r\nh3\r\n${text}\x1b[?25l\x1b[6;6H`,
      );
      reflow.resize(20, 6);
      // xterm.js drops the last output row and keeps two blank rows.
      reflow.resize(10, 6);

      expect(lines(terminal)).toEqual([text]);
      const { normal } = terminal.buffer;
      expect(normal.getLine(normal.length - 1)?.isWrapped).toBe(false);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("gives up the blank rows below the prompt after a command", async () => {
    const terminal = conPtyTerminal(20, 8),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      await write(terminal, `${`${"o".repeat(30)}\r\n`.repeat(8)}> `);
      reflow.resize(40, 8);
      await write(terminal, `\x1b[5;3H${"x".repeat(36)}\x1b[5;39H`);
      reflow.resize(35, 8);
      await write(terminal, "\r\n> ");

      // ConPTY: two rows for each of two lines and the command, and the prompt.
      expect(reflow.resize(29, 8).conPtyCursorY).toBe(7);
      const { normal } = terminal.buffer;
      expect([normal.cursorX, normal.cursorY]).toEqual([2, 7]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it.each([
    {
      how: "at the top of the screen",
      text: `${"x".repeat(110)}\x1b[1;1H\x1b[K\x1b[1;1Hnew\x1b[2;1H\x1b[J`,
      whole: ["x".repeat(20), "new"],
    },
    {
      how: "with the whole screen",
      text: `h0\r\n${"x".repeat(30)}\r\x1b[2J\x1b[3;1Hnew`,
      whole: ["", "", "new"],
    },
    {
      how: "and the rows move up",
      text: `h0\r\n${"x".repeat(90)}\x1b[5;1H\x1b[Kout\r\nnew\r\x1b[1;1H`,
      whole: ["x".repeat(80), "out", "new"],
    },
    {
      how: "and text follows",
      text: `${"x".repeat(30)}\x1b[2;1H\x1b[Knew\x1b[1;1H`,
      whole: ["x".repeat(20), "new"],
    },
    {
      how: "and text follows, back to its start",
      text: `${"x".repeat(30)}\x1b[2;1H\x1b[Knew\r\x1b[1;1H`,
      whole: ["x".repeat(20), "new"],
    },
    {
      how: "and the line above ends",
      text: `${"x".repeat(30)}\x1b[2;1H\x1b[K\x1b[1;1H\r\n\x1b[2;1Hnew`,
      whole: ["x".repeat(20), "new"],
    },
    {
      how: "and the line above ends before the next move by row and column",
      text: `${"x".repeat(30)}\x1b[2;1H\x1b[K\x1b[A\r\n\x1b[2;1Hnew`,
      whole: ["x".repeat(20), "new"],
    },
    {
      how: "and a row is inserted there",
      next: "\x1b[3;1Hnew",
      text: `${"x".repeat(30)}\x1b[2;1H\x1b[K\x1b[L\x1b[1;1H`,
      whole: ["x".repeat(20), "", "new"],
    },
    {
      how: "when the terminal no longer runs ConPTY",
      text: `${"x".repeat(30)}\x1b[2;1H\x1b[K\x1b[1;1H\x1b[2;1Hnew`,
      whole: ["x".repeat(20), "new"],
      windowsPty: {},
    },
    {
      columns: 10,
      how: "and the pane gets narrower",
      next: "\x1b[1;1H\x1b[3;1Hnew",
      text: `${"x".repeat(30)}\x1b[2;1H\x1b[K`,
      whole: ["x".repeat(20), "new"],
    },
    {
      how: "by a console host that repaints",
      repaints: true,
      text: `${"x".repeat(30)}\x1b[2;1H\x1b[K\x1b[1;1H\x1b[2;1Hnew`,
      whole: ["x".repeat(20), "new"],
    },
  ])(
    "starts a line where a row is cleared $how",
    async ({
      columns = 20,
      next = "",
      repaints = false,
      text,
      whole,
      windowsPty,
    }) => {
      const terminal = conPtyTerminal(20, 5),
        reflow = new ConPtyReflow(terminal);
      terminal.options.scrollback = 1;
      if (windowsPty) {
        terminal.options.windowsPty = windowsPty;
      }
      reflow.active = true;
      reflow.repaints = repaints;
      try {
        await write(terminal, text);
        reflow.resize(columns, 5);
        await write(terminal, next);

        expect(lines(terminal)).toEqual(whole);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it("keeps the command whole when the pane passes the prompt's own width", async () => {
    const prompt = await shellAtPrompt("cmd.exe", LAST_ROW, {
        path: "C:\\Users\\me\\Vault>",
      }),
      { resize, terminal, type } = prompt,
      line = `C:\\Users\\me\\Vault>${COMMAND}`;
    try {
      await type(COMMAND);
      for (const columns of [30, 18, 15, 60]) {
        await resize(columns);

        expect(lines(terminal)).toEqual([...OUTPUT, line]);
      }
    } finally {
      dispose(prompt);
    }
  });

  it("gives the cursor a row above the text below a command that fills the width", async () => {
    const terminal = conPtyTerminal(20, 6),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      await write(
        terminal,
        `h0\r\nh1\r\nh2\r\nh3\r\n${"x".repeat(12)}\r\nmenu 1\r\nmenu 2\x1b[?25l\x1b[4;13H`,
      );

      // ConPTY: h2, h3, the command, the cursor's row and the menu.
      expect(reflow.resize(12, 6)).toMatchObject({ conPtyCursorY: 3 });
      const { normal } = terminal.buffer;
      expect([normal.cursorX, normal.cursorY]).toEqual([0, 3]);
      expect(
        [2, 3, 4, 5].map((y) =>
          normal
            .getLine(normal.baseY + y)
            ?.translateToString(true)
            .trimEnd(),
        ),
      ).toEqual(["x".repeat(12), "", "menu 1", "menu 2"]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it.each([
    {
      cursor: [2, 3],
      how: "on a screen that is not full yet",
      size: [12, 6],
      start: [20, 6],
      text: `h0\r\nh1\r\nh2\r\nh3\r\n> ${"0123456789".repeat(3)}\x1b[5;3H`,
      whole: ["h0", "h1", "h2", "h3", `> ${"0123456789".repeat(3)}`],
    },
    {
      cursor: [0, 2],
      how: "on such a screen after all of it was deleted",
      size: [9, 3],
      start: [20, 3],
      text: `h0\r\nC:\\Users\\me\\Vault>${"x".repeat(10)}\x1b[2;19H\x1b[K\x1b[3;1H\x1b[K\x1b[2;19H`,
      whole: ["h0", "C:\\Users\\me\\Vault>"],
    },
    {
      cursor: [6, 2],
      how: "above a menu when the pane gets lower",
      size: [12, 6],
      start: [20, 9],
      text: `h0\r\nh1\r\nh2\r\n${"x".repeat(30)}\r\nmenu 1\r\nmenu 2\r\nmenu 3\x1b[5;11H`,
      whole: ["h0", "h1", "h2", "x".repeat(30), "menu 1", "menu 2", "menu 3"],
    },
    {
      cursor: [6, 2],
      how: "above a menu when the scrollback is full",
      scrollback: 10,
      size: [12, 6],
      start: [20, 9],
      text: `${"a line of output\r\n".repeat(30)}${"x".repeat(30)}\r\nmenu 1\r\nmenu 2\r\nmenu 3\x1b[6;11H`,
      whole: [
        ...Array<string>(5).fill("a line of output"),
        "x".repeat(30),
        "menu 1",
        "menu 2",
        "menu 3",
      ],
    },
    {
      cursor: [4, 2],
      how: "above a menu after its last row was deleted",
      size: [12, 8],
      start: [20, 8],
      text: `h0\r\nh1\r\n${"x".repeat(21)}\r\nmenu 1\r\nmenu 2\x1b[?25l\x1b[4;1H \x1b[3;5H`,
      whole: ["h0", "h1", "x".repeat(20), "menu 1", "menu 2"],
    },
    {
      cursor: [4, 2],
      how: "above a menu after that when the pane gets lower",
      size: [20, 7],
      start: [20, 8],
      text: `h0\r\nh1\r\n${"x".repeat(21)}\r\nmenu 1\r\nmenu 2\x1b[?25l\x1b[4;1H \x1b[3;5H`,
      whole: ["h0", "h1", "x".repeat(20), "menu 1", "menu 2"],
    },
    {
      cursor: [0, 1],
      how: "below its prompt after all of it was deleted",
      size: [10, 5],
      start: [20, 5],
      text: `C:\\V1>\r\n${"x".repeat(30)}\x1b[2;1H\x1b[K\x1b[3;1H\x1b[K\x1b[2;1H`,
      whole: ["C:\\V1>"],
    },
    {
      cursor: [2, 0],
      how: "after all of it was deleted, without a scrollback",
      scrollback: 0,
      size: [3, 5],
      start: [20, 5],
      text: `h0\r\nh1\r\nh2\r\n> ${"x".repeat(25)}\x1b[4;3H\x1b[K\x1b[5;1H\x1b[K\x1b[4;3H`,
      whole: [">"],
    },
    {
      cursor: [7, 4],
      how: "when it is longer than the buffer",
      scrollback: 0,
      size: [8, 5],
      start: [20, 5],
      text: `${"0123456789".repeat(5)}01234\x1b[?25l\x1b[3;16H`,
      whole: [`${"0123456789".repeat(5)}01234`.slice(16)],
    },
    {
      cursor: [1, 1],
      how: "when it is longer than the buffer, with the cursor inside",
      scrollback: 0,
      size: [8, 5],
      start: [20, 5],
      text: `${"0123456789".repeat(5)}01234\x1b[?25l\x1b[2;6H`,
      whole: [`${"0123456789".repeat(5)}01234`.slice(16)],
    },
  ])(
    "keeps the rows around the command as ConPTY has them, $how",
    async ({ cursor, scrollback = 1000, size, start, text, whole }) => {
      const [startColumns = 0, startRows = 0] = start,
        [columns = 0, rows = 0] = size,
        terminal = conPtyTerminal(startColumns, startRows),
        reflow = new ConPtyReflow(terminal);
      terminal.options.scrollback = scrollback;
      reflow.active = true;
      try {
        await write(terminal, text);

        expect(reflow.resize(columns, rows).conPtyCursorY).toBe(cursor[1]);
        const { normal } = terminal.buffer;
        expect([normal.cursorX, normal.cursorY]).toEqual(cursor);
        expect(lines(terminal)).toEqual(whole);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it("keeps as much output as ConPTY without a scrollback", async () => {
    const prompt = await shellAtPrompt("cmd.exe", LAST_ROW, { scrollback: 0 }),
      { resize, terminal, type } = prompt,
      line = `${PROMPT}${COMMAND}`;
    try {
      await type(COMMAND);
      await resize(line.length);
      await resize(line.length / 2);

      // Two rows of the command, the cursor's row, and five rows of output.
      expect(lines(terminal)).toEqual([...OUTPUT.slice(-4), line]);
    } finally {
      dispose(prompt);
    }
  });

  it.each([
    { blue: true, end: "\x1b[44m \x1b[m\x1b[?25l", name: "a colored space" },
    // The cursor stands on the second one, which its cell takes the place of.
    {
      at: 6,
      blue: true,
      end: "\x1b[44m  \x1b[m\x1b[?25l",
      name: "the color under the cursor",
    },
    { blue: false, end: "\u00a0", name: "a no-break space" },
  ])("keeps $name at the end of the command", async ({ at = 5, blue, end }) => {
    const terminal = conPtyTerminal(20, 5),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      await write(terminal, `\x1b[1;1H${"x".repeat(15)}${end}\x1b[1;17H`);
      reflow.resize(10, 5);

      const cell = terminal.buffer.normal.getLine(1)?.getCell(at);
      expect(end).toContain(cell?.getChars());
      expect(cell?.getChars()).toHaveLength(1);
      expect(cell?.isBgPalette()).toBe(blue);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("keeps the cursor on the screen when its line ends above it", async () => {
    const terminal = conPtyTerminal(10, 3),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      // ConPTY no longer has the start of the cursor's line, so the terminal
      // rewraps it to more rows, without blank rows to bring them back for.
      await write(
        terminal,
        `h0\r\n${"x".repeat(19)}\r\n${"y".repeat(13)}\x1b[?25l\x1b[1;10H`,
      );
      reflow.resize(9, 4);
      reflow.resize(8, 3);

      expect(terminal.buffer.normal.cursorY).toBe(0);
      expect(lines(terminal).at(-1)).toBe("y".repeat(13));
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("keeps a wide character at the end of the command", async () => {
    const text = `${"x".repeat(12)}\u6f22`,
      terminal = conPtyTerminal(20, 5),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      await write(terminal, `\x1b[1;1H${text}\x1b[1;15H`);
      reflow.resize(10, 5);

      expect(lines(terminal)).toEqual([text]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it.each(["", "\x1b[?25l"])(
    "keeps the cursor on its character inside the command: %j",
    async (hide) => {
      const prompt = await shellAtPrompt("cmd.exe", LAST_ROW),
        { reflow, terminal, type } = prompt,
        column = `${PROMPT}${COMMAND}`.indexOf("y") + 1;
      try {
        await type(COMMAND);
        await write(terminal, `${hide}\x1b[${String(ROWS)};${String(column)}H`);
        reflow.resize(25, ROWS);

        const { normal } = terminal.buffer;
        expect(
          normal
            .getLine(normal.baseY + normal.cursorY)
            ?.getCell(normal.cursorX)
            ?.getChars(),
        ).toBe("y");
      } finally {
        dispose(prompt);
      }
    },
  );

  it.each([
    { typed: "", when: "before" },
    { typed: "!", when: "while it is inactive" },
  ])("does not go by a cursor that was placed $when", async ({ typed }) => {
    const prompt = await shellAtPrompt("cmd.exe", LAST_ROW),
      { reflow, resize, terminal, type } = prompt;
    try {
      await type(COMMAND);
      await resize(COLUMNS - 1);
      reflow.active = false;
      expect(terminal.markers).toEqual([]);
      if (typed) {
        await type(typed);
      }
      reflow.active = true;
      reflow.resize(25, ROWS);

      // xterm.js cuts the line it leaves to the shell.
      expect(lines(terminal).at(-1)).toBe(`${PROMPT}${COMMAND}`.slice(0, 25));
    } finally {
      dispose(prompt);
    }
  });

  it("does not go by the last move once ConPTY dropped text below it", async () => {
    // The terminal's cursor is no longer on its text then.
    const byRowAndColumn = "\x1b[1;3H",
      fromTheCursor = "\x1b[A\r\x1b[2C",
      results: unknown[] = [];
    for (const move of [byRowAndColumn, fromTheCursor]) {
      const terminal = conPtyTerminal(17, 3),
        reflow = new ConPtyReflow(terminal);
      reflow.active = true;
      try {
        await write(terminal, `$\r\n${"x".repeat(13)}${move}`);
        reflow.resize(6, 3);
        reflow.resize(5, 3);

        const { cursorX, cursorY } = terminal.buffer.normal;
        results.push({ cursorX, cursorY, lines: lines(terminal) });
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    }
    expect(results[0]).toEqual(results[1]);
  });

  it.each([
    { report: 6, restart: true, when: "a session ended on a question" },
    { report: 5, restart: false, when: "another report" },
  ])("goes by the next move after $when", async ({ report, restart }) => {
    const prompt = await shellAtPrompt("PowerShell", LAST_ROW),
      { reflow, terminal } = prompt,
      line = `${PROMPT}${COMMAND}`;
    try {
      await write(terminal, `\x1b[${String(report)}n`);
      if (restart) {
        reflow.active = false;
        reflow.active = true;
      }
      await write(
        terminal,
        `${COMMAND}\x1b[?25l\x1b[${String(ROWS)};${String(line.length + 1)}H`,
      );
      reflow.resize(25, ROWS);

      expect(lines(terminal)).toEqual([...OUTPUT, line]);
    } finally {
      dispose(prompt);
    }
  });

  it.each(["the host repaints", "xterm.js does not tell that it is shown"])(
    "gives the cursor a cell after the text when %s",
    async (when) => {
      const prompt = await shellAtPrompt("cmd.exe", TALLER),
        { reflow, terminal, type } = prompt,
        service: unknown = Reflect.get(
          Reflect.get(terminal, "_core") ?? {},
          "coreService",
        );
      try {
        if (typeof service !== "object" || service === null) {
          throw new Error("no core service");
        }
        if (when === "the host repaints") {
          reflow.repaints = true;
        } else {
          Reflect.set(service, "isCursorHidden", void 0);
        }
        await type(COMMAND);

        // The command fills the row, and the cursor stands on the next one.
        expect(reflow.resize(48, ROWS + 4)).toMatchObject({
          conPtyCursorY: ROWS,
        });
      } finally {
        dispose(prompt);
      }
    },
  );

  it.each([
    { how: "after one move", moves: "\x1b[2;16H" },
    { how: "after a move to its start", moves: "\x1b[2;1H\x1b[2;16H" },
  ])(
    "gives the cursor its cell on a row without text $how",
    async ({ moves }) => {
      const terminal = conPtyTerminal(20, 5),
        reflow = new ConPtyReflow(terminal);
      reflow.active = true;
      try {
        await write(terminal, moves);

        // ConPTY rewraps the 16 columns up to its cursor to two rows.
        expect(reflow.resize(10, 5)).toMatchObject({ conPtyCursorY: 2 });
        const { normal } = terminal.buffer;
        expect([normal.cursorX, normal.cursorY]).toEqual([5, 2]);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it.each([
    {
      how: "after ConPTY asked for the cursor and put it back",
      text: `\r\n$ ${COMMAND}\x1b[6n\x1b[8;45H`,
    },
    {
      how: "after a move to the start of the line",
      text: `\r\n\x1b[8;1H$ ${COMMAND}`,
    },
    {
      how: "after a move to the start of the line, where the cursor stood",
      text: `\r\n\x1b[8;1H\x1b[8;50H12:00\r$ ${COMMAND}`,
    },
    {
      how: "after a move back to the start of the line",
      text: `\r\n   \x1b[8;4H\x1b[8;1H$ ${COMMAND}`,
    },
    {
      how: "after moves to the right end of the row and back",
      text: `\r\n\x1b[8;30H26 Dec\x1b[8;50H12:00\r$ ${COMMAND}`,
    },
    {
      how: "after moves to two fields side by side",
      text: `\r\n\x1b[8;30H26 Dec \x1b[8;37H12:00\r$ ${COMMAND}`,
    },
    {
      how: "after the line that such moves edited was cleared",
      text: `\r\n     \x1b[8;6H\r\x1b[K$ ${COMMAND}`,
    },
    {
      how: "from before the place where such moves edited the line",
      text: `\r\n${" ".repeat(47)}\x1b[8;48H|\x1b[8;50H12:00\r$ ${COMMAND}`,
    },
    {
      how: "after a move to that column in the row above",
      text: `\r\n$ ${COMMAND}\x1b[7;45H\x1b[B`,
    },
    {
      how: "after a move straight up to that line",
      text: `\r\n\r\n     \x1b[7;6H\r$ ${COMMAND}`,
    },
    {
      how: "after a move to that cell of the screen a row earlier",
      text: `\x1b[8;45H\r\n$ ${COMMAND}`,
    },
    {
      how: "after a move to that cell of the screen and the next-line control",
      text: `\x1b[8;45H\x1bE$ ${COMMAND}`,
    },
    {
      // xterm.js takes the row object it drops at the top for the new row.
      how: "after such a move when the scrollback is full",
      scrollback: 5,
      text: `\x1b[8;45H\r\n${OUTPUT.slice(-12).join("\r\n")}\r\n$ ${COMMAND}`,
    },
  ])(
    "leaves the line to a program that goes up from the cursor, $how",
    async ({ scrollback = 1000, text: atPrompt }) => {
      const text = `${OUTPUT.join("\r\n")}${atPrompt}`,
        terminal = conPtyTerminal(COLUMNS, ROWS),
        plain = conPtyTerminal(COLUMNS, ROWS),
        reflow = new ConPtyReflow(terminal);
      terminal.options.scrollback = plain.options.scrollback = scrollback;
      reflow.active = true;
      try {
        await write(terminal, text);
        await write(plain, text);

        reflow.resize(25, ROWS);
        plain.resize(25, ROWS);

        expect(lines(terminal)).toEqual(lines(plain));
        await write(terminal, `\r\x1b[J$ ${COMMAND}`);
        expect(lines(terminal).slice(-8)).toEqual([
          ...OUTPUT.slice(-7),
          `$ ${COMMAND}`,
        ]);
      } finally {
        reflow.dispose();
        terminal.dispose();
        plain.dispose();
      }
    },
  );

  it("leaves a line whose start ConPTY dropped to xterm.js", async () => {
    const text = `h0\r\nh1\r\n${"x".repeat(95)}\x1b[3;16H`,
      terminal = conPtyTerminal(20, 3),
      plain = conPtyTerminal(20, 3),
      reflow = new ConPtyReflow(terminal);
    reflow.active = true;
    try {
      await write(terminal, text);
      await write(plain, text);

      reflow.resize(10, 3);
      plain.resize(10, 3);

      expect(lines(terminal)).toEqual(lines(plain));
      expect(terminal.buffer.normal.cursorY).toBe(plain.buffer.normal.cursorY);
    } finally {
      reflow.dispose();
      terminal.dispose();
      plain.dispose();
    }
  });

  it("changes xterm.js's option for the resize alone", async () => {
    const prompt = await shellAtPrompt("PowerShell", LAST_ROW),
      { resize, terminal, type } = prompt,
      during: unknown[] = [];
    terminal.onResize(() => {
      during.push(terminal.options.reflowCursorLine);
    });
    try {
      await type(COMMAND);
      await resize(25);

      expect(during).toEqual([true]);
      expect(terminal.options.reflowCursorLine).toBe(false);
    } finally {
      dispose(prompt);
    }
  });

  it("leaves the line to xterm.js when its options are not as expected", async () => {
    const prompt = await shellAtPrompt("PowerShell", LAST_ROW),
      { resize, terminal, type } = prompt,
      options: unknown = Reflect.get(
        Reflect.get(Reflect.get(terminal, "_core") ?? {}, "optionsService") ??
          {},
        "rawOptions",
      );
    try {
      await type(COMMAND);
      if (typeof options !== "object" || options === null) {
        throw new Error("no options");
      }
      Reflect.set(options, "reflowCursorLine", void 0);
      await resize(25);

      expect(lines(terminal).at(-1)).toBe(`${PROMPT}${COMMAND}`.slice(0, 25));
    } finally {
      dispose(prompt);
    }
  });
});

describe("ConPtyReflow while the terminal is saved", () => {
  /** Which rows of the screen belong to the line above them. */
  function joined(terminal: Terminal): boolean[] {
    const { normal } = terminal.buffer;
    return Array.from(
      { length: terminal.rows },
      (_, y) => normal.getLine(normal.baseY + y)?.isWrapped === true,
    );
  }

  /** A line of four rows; the ones in `blank` hold nothing. */
  async function blankRows(
    terminal: Terminal,
    blank: readonly number[] = [2, 3],
  ): Promise<void> {
    await write(
      terminal,
      `${"x".repeat(35)}${blank.map((y) => `\x1b[${String(y + 1)};1H\x1b[10X`).join("")}\x1b[4;1H`,
    );
  }

  it.each([
    { blank: [2, 3], saved: [false, true, false, false, false] },
    { blank: [3], saved: [false, true, true, false, false] },
    // Text after a blank row, too.
    { blank: [1], saved: [false, false, false, true, false] },
  ])(
    "takes the blank rows $blank out of their line",
    async ({ blank, saved }) => {
      const terminal = conPtyTerminal(10, 5),
        reflow = new ConPtyReflow(terminal);
      try {
        await blankRows(terminal, blank);
        expect(joined(terminal)).toEqual([false, true, true, true, false]);

        expect(reflow.withoutJoinedBlankRows(() => joined(terminal))).toEqual(
          saved,
        );
        expect(joined(terminal)).toEqual([false, true, true, true, false]);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it.each([
    // The row above it is not full then, for the serialize addon.
    { start: "an empty cell", stays: false, write: "\x1b[X" },
    { start: "a space", stays: true, write: " " },
  ])("looks at how a row starts: $start", async ({ stays, write: text }) => {
    const terminal = conPtyTerminal(10, 5),
      reflow = new ConPtyReflow(terminal);
    try {
      await write(terminal, `${"x".repeat(35)}\x1b[3;1H${text}`);

      expect(reflow.withoutJoinedBlankRows(() => joined(terminal))).toEqual([
        false,
        true,
        stays,
        true,
        false,
      ]);
      expect(joined(terminal)).toEqual([false, true, true, true, false]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("joins them again when saving fails", async () => {
    const terminal = conPtyTerminal(10, 5),
      reflow = new ConPtyReflow(terminal);
    try {
      await blankRows(terminal);

      expect(() =>
        reflow.withoutJoinedBlankRows(() => {
          throw new Error("save");
        }),
      ).toThrow("save");
      expect(joined(terminal)).toEqual([false, true, true, true, false]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("leaves the rows alone in a terminal without ConPTY", async () => {
    const terminal = new Terminal({
        allowProposedApi: true,
        cols: 10,
        rows: 5,
      }),
      reflow = new ConPtyReflow(terminal);
    try {
      await blankRows(terminal);

      expect(reflow.withoutJoinedBlankRows(() => joined(terminal))).toEqual([
        false,
        true,
        true,
        true,
        false,
      ]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });
});

describe("ConPtyReflow without a scrollback", () => {
  it("keeps the first row when the cursor stands below a command that fills its row", async () => {
    const terminal = conPtyTerminal(20, 5),
      reflow = new ConPtyReflow(terminal),
      command = `> ${"x".repeat(18)}`;
    terminal.options.scrollback = 0;
    reflow.active = true;
    try {
      // The cursor's row is blank, but it is part of the command's line.
      await write(
        terminal,
        `1\r\n2\r\n3\r\n\x1b[?25l${command} \x1b[5;1H\x1b[?25h`,
      );
      reflow.resize(19, 5);

      expect(lines(terminal)).toEqual(["1", "2", "3", command]);
      expect([
        terminal.buffer.normal.cursorX,
        terminal.buffer.normal.cursorY,
      ]).toEqual([1, 4]);
    } finally {
      reflow.dispose();
      terminal.dispose();
    }
  });

  it("keeps the rows xterm.js keeps", async () => {
    const text = `\r\n\r\n${"A".repeat(30)}\r\nhead\r\nfooter\x1b[4;3H`,
      terminal = conPtyTerminal(30, 7),
      plain = conPtyTerminal(30, 7),
      reflow = new ConPtyReflow(terminal);
    terminal.options.scrollback = plain.options.scrollback = 0;
    reflow.active = true;
    try {
      await write(terminal, text);
      await write(plain, text);

      reflow.resize(6, 7);
      plain.resize(6, 7);

      expect(lines(terminal)).toEqual(lines(plain));
      expect(lines(terminal)).toContain("head");
      expect(terminal.buffer.normal.baseY).toBe(0);
      expect(terminal.buffer.normal.viewportY).toBe(0);
    } finally {
      reflow.dispose();
      terminal.dispose();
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

  it.each([
    { drag: [25], how: "one step" },
    { drag: [55, 42, 31, 25], how: "several steps" },
  ])(
    "keeps the output above a long command in $how",
    async ({ drag: widths }) => {
      const text = Array.from(
          { length: 20 },
          (_, index) => `L${String(index)}`,
        ),
        command = `>${"abcdefghij".repeat(5)}`,
        terminal = conPtyTerminal(60, 8),
        reflow = new ConPtyReflow(terminal);
      reflow.active = true;
      reflow.repaints = true;
      try {
        await write(terminal, `${text.join("\r\n")}\r\n${command}`);
        let conPty = textScreen(terminal),
          columns = 60;
        for (const next of widths) {
          reflow.resize(next, 8);
          conPty = reflowConPtyScreen(conPty, next, 8);
          await write(terminal, repaint(conPty, columns));
          columns = next;
        }

        expect(lines(terminal)).toEqual([...text, command]);
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

  it.each([
    { command: "> cmd", name: "a short command" },
    { command: `> ${"x".repeat(30)}`, name: "a long command" },
  ])(
    "leaves rows of spaces below $name to the host, which writes them again",
    async ({ command }) => {
      // Lines would come back from the scrollback for empty rows, and the host
      // would write its screen over them.
      const terminal = conPtyTerminal(40, 8),
        reflow = new ConPtyReflow(terminal),
        { normal } = terminal.buffer;
      reflow.active = true;
      reflow.repaints = true;
      try {
        await write(
          terminal,
          `${command}\r\n${" ".repeat(20)}\x1b[1;3H\x1b[1;${String(command.length + 1)}H`,
        );
        reflow.resize(25, 8);

        expect(
          normal.getLine(normal.cursorY + 1)?.translateToString(true),
        ).toBe(" ".repeat(20));
      } finally {
        reflow.dispose();
        terminal.dispose();
      }
    },
  );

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
