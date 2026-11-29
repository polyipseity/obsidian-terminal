/**
 * Unit tests for `src/terminal/foreground-program.ts`: the lines the Unix PTY
 * host writes on its foreground descriptor, and their decoder.
 */
import { describe, expect, it } from "vitest";
import {
  FOREGROUND_FD,
  FOREGROUND_FD_ENVIRONMENT_VARIABLE,
  FOREGROUND_LIMITS,
  ForegroundProgramDecoder,
  parseForegroundProgram,
} from "../../../src/terminal/foreground-program.js";

const PROGRAM_LINE = '{"v":1,"argv":["node","/opt/homebrew/bin/pi"]}',
  CLEAR_LINE = '{"v":1,"argv":[]}';

describe("foreground program constants", () => {
  it("names descriptor 4 and the variable the host reads", () => {
    expect(FOREGROUND_FD).toBe(4);
    expect(FOREGROUND_FD_ENVIRONMENT_VARIABLE).toBe(
      "OBSIDIAN_TERMINAL_FOREGROUND_FD",
    );
    expect(FOREGROUND_LIMITS).toEqual({
      itemLength: 128,
      items: 5,
      lineBytes: 8192,
    });
    expect(Object.isFrozen(FOREGROUND_LIMITS)).toBe(true);
  });
});

describe("parseForegroundProgram", () => {
  it("reads a program line", () => {
    expect(parseForegroundProgram(PROGRAM_LINE)).toEqual({
      argv: ["node", "/opt/homebrew/bin/pi"],
    });
  });

  it("reads a clear line as an empty argv", () => {
    expect(parseForegroundProgram(CLEAR_LINE)).toEqual({ argv: [] });
  });

  it("freezes the result and its argv", () => {
    const program = parseForegroundProgram(PROGRAM_LINE);
    expect(program).not.toBeNull();
    expect(Object.isFrozen(program)).toBe(true);
    expect(Object.isFrozen(program?.argv)).toBe(true);
  });

  it.each([
    ["invalid JSON", '{"v":1,"argv":['],
    ["an empty line", ""],
    ["another version", '{"v":2,"argv":["node"]}'],
    ["no version", '{"argv":["node"]}'],
    ["a version as text", '{"v":"1","argv":["node"]}'],
    ["no argv", '{"v":1}'],
    ["an argv that is not an array", '{"v":1,"argv":"node"}'],
    ["an argv that is an object", '{"v":1,"argv":{"0":"node"}}'],
    ["a number item", '{"v":1,"argv":["node",1]}'],
    ["a null item", '{"v":1,"argv":[null]}'],
    [
      "six items",
      JSON.stringify({ argv: ["a", "b", "c", "d", "e", "f"], v: 1 }),
    ],
    ["a 129-character item", JSON.stringify({ argv: ["x".repeat(129)], v: 1 })],
    ["an array", "[1]"],
    ["a number", "1"],
    ["null", "null"],
  ])("gives null for %s", (_name, line) => {
    expect(parseForegroundProgram(line)).toBeNull();
  });

  it("takes five items of 128 characters", () => {
    const argv = Array.from({ length: 5 }, () => "y".repeat(128));
    expect(parseForegroundProgram(JSON.stringify({ argv, v: 1 }))).toEqual({
      argv,
    });
  });

  it("counts the characters the host counts, not UTF-16 units", () => {
    // The host cuts code points; each of these is two UTF-16 units.
    const item = "\u{1F600}".repeat(128);
    expect(
      parseForegroundProgram(JSON.stringify({ argv: [item], v: 1 })),
    ).toEqual({ argv: [item] });
    expect(
      parseForegroundProgram(JSON.stringify({ argv: [`${item}x`], v: 1 })),
    ).toBeNull();
  });

  it("reads the escapes the host writes", () => {
    // `json.dumps` with `ensure_ascii` escapes everything outside ASCII.
    expect(
      parseForegroundProgram(
        '{"v":1,"argv":["caf\\u00e9","\\ud83d\\ude00","a\\"b\\\\c"]}',
      ),
    ).toEqual({ argv: ["café", "\u{1F600}", 'a"b\\c'] });
  });

  it("reads the group number the host puts last, also on a line with no argv", () => {
    const program = parseForegroundProgram('{"v":1,"argv":["npm exec"],"g":3}');
    expect(program).toStrictEqual({ argv: ["npm exec"], group: 3 });
    expect(Object.isFrozen(program)).toBe(true);
    expect(parseForegroundProgram('{"v":1,"argv":[],"g":1}')).toStrictEqual({
      argv: [],
      group: 1,
    });
    expect(
      parseForegroundProgram(
        `{"v":1,"argv":["x"],"g":${String(Number.MAX_SAFE_INTEGER)}}`,
      ),
    ).toStrictEqual({ argv: ["x"], group: Number.MAX_SAFE_INTEGER });
  });

  it("reads a line without a group number as before, with no group", () => {
    expect(parseForegroundProgram(PROGRAM_LINE)).toStrictEqual({
      argv: ["node", "/opt/homebrew/bin/pi"],
    });
    expect(parseForegroundProgram(CLEAR_LINE)).toStrictEqual({ argv: [] });
  });

  it.each([
    ["zero", "0"],
    ["a negative number", "-1"],
    ["a fraction", "1.5"],
    ["text", '"1"'],
    ["null", "null"],
    ["true", "true"],
    ["an array", "[1]"],
    ["an object", '{"n":1}'],
    ["a number past what a double holds exactly", "9007199254740992"],
    ["an exponent past it", "1e300"],
  ])("gives null for a group number that is %s", (_name, group) => {
    expect(
      parseForegroundProgram(`{"v":1,"argv":["vim"],"g":${group}}`),
    ).toBeNull();
  });

  it("keeps the longest valid line with a group number under the line limit", () => {
    const item = "\u{1F600}".repeat(FOREGROUND_LIMITS.itemLength),
      line = JSON.stringify({
        argv: Array.from({ length: FOREGROUND_LIMITS.items }, () => item),
        g: Number.MAX_SAFE_INTEGER,
        v: 1,
      }).replace(/[\u{10000}-\u{10FFFF}]/gu, "\\ud83d\\ude00");
    expect(line.length).toBeLessThan(FOREGROUND_LIMITS.lineBytes);
    expect(new ForegroundProgramDecoder().push(`${line}\n`)).toHaveLength(1);
  });
});

describe("ForegroundProgramDecoder", () => {
  const encoder = new TextEncoder();

  it("reads a line split over three chunks once", () => {
    const decoder = new ForegroundProgramDecoder();
    expect(decoder.push(PROGRAM_LINE.slice(0, 5))).toEqual([]);
    expect(decoder.push(PROGRAM_LINE.slice(5, 20))).toEqual([]);
    expect(decoder.push(`${PROGRAM_LINE.slice(20)}\n`)).toEqual([
      { argv: ["node", "/opt/homebrew/bin/pi"] },
    ]);
    expect(decoder.push("")).toEqual([]);
  });

  it("reads two lines in one chunk as two reports, in order", () => {
    const decoder = new ForegroundProgramDecoder();
    expect(decoder.push(`${PROGRAM_LINE}\n${CLEAR_LINE}\n`)).toEqual([
      { argv: ["node", "/opt/homebrew/bin/pi"] },
      { argv: [] },
    ]);
  });

  it("reads byte chunks, also when a chunk ends inside a character", () => {
    const decoder = new ForegroundProgramDecoder(),
      // The host sends ASCII; a stray raw character must still decode.
      bytes = encoder.encode('{"v":1,"argv":["é"]}\n'),
      cut = bytes.indexOf(0xc3) + 1;
    expect(decoder.push(bytes.subarray(0, cut))).toEqual([]);
    expect(decoder.push(bytes.subarray(cut))).toEqual([{ argv: ["é"] }]);
  });

  it("drops lines that do not parse and reads the ones around them", () => {
    const decoder = new ForegroundProgramDecoder();
    expect(
      decoder.push(
        `${CLEAR_LINE}\nnot json\n{"v":2,"argv":[]}\n${PROGRAM_LINE}\n`,
      ),
    ).toEqual([{ argv: [] }, { argv: ["node", "/opt/homebrew/bin/pi"] }]);
  });

  it("discards a partial line over 8 KiB and reads the next line", () => {
    const decoder = new ForegroundProgramDecoder(),
      long = "z".repeat(FOREGROUND_LIMITS.lineBytes);
    expect(decoder.push(long)).toEqual([]);
    expect(decoder.push("zz")).toEqual([]);
    // The tail of the dropped line, which alone would parse.
    expect(decoder.push(`${CLEAR_LINE}\n${PROGRAM_LINE}\n`)).toEqual([
      { argv: ["node", "/opt/homebrew/bin/pi"] },
    ]);
  });

  it("discards a whole line over 8 KiB in one chunk", () => {
    const decoder = new ForegroundProgramDecoder(),
      padded = `${" ".repeat(FOREGROUND_LIMITS.lineBytes)}${CLEAR_LINE}`;
    expect(decoder.push(`${padded}\n${PROGRAM_LINE}\n`)).toEqual([
      { argv: ["node", "/opt/homebrew/bin/pi"] },
    ]);
  });

  it("keeps a partial line of exactly 8 KiB", () => {
    const decoder = new ForegroundProgramDecoder(),
      padded = `${" ".repeat(FOREGROUND_LIMITS.lineBytes - CLEAR_LINE.length)}${CLEAR_LINE}`;
    expect(decoder.push(padded)).toEqual([]);
    expect(decoder.push("\n")).toEqual([{ argv: [] }]);
  });
});
