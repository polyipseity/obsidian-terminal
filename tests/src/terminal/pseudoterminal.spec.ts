import childProcess, { type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fsPromises, { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import nodeUrl, { pathToFileURL } from "node:url";
import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectTypeOf } from "vitest";
import type { TerminalPlugin } from "../../../src/main.js";
import { Settings } from "../../../src/settings-data.js";
import {
  TERMINAL_CONPTY_HOST_EXIT_WAIT,
  TERMINAL_OUTPUT_HIGH_WATER_BYTES,
  TERMINAL_RESIZER_WATCHDOG_WAIT,
  WINDOWS_CONHOST_PATH,
} from "../../../src/magic.js";
import {
  CONHOST_LAUNCH_VARIABLES,
  CONHOST_LINE_LIMIT,
  type ConHostLaunch,
  CONPTY_CONSOLE_HOST_FALLBACKS,
  CONPTY_DEPENDENCIES,
  CONPTY_QUIT_TASK_WAIT,
  CONPTY_READY_TIMEOUT_MS,
  CONPTY_UNARMED_READY_TIMEOUT_FACTOR,
  ConPtyHostPool,
  logChildStderr,
  type ConPtyConsoleHost,
  type ConPtyConsoleHostFallback,
  type ConPtyControlChannel,
  ConPtyControlError,
  ConPtyPseudoterminal,
  ConPtySetupError,
  createResizeRepaintWindow,
  createTerminalOutputBackpressure,
  type ConPtyPseudoterminalDependencies,
  type ConPtyReadyEvent,
  type ConPtyStartOp,
  type PipeShellToTerminalOptions,
  pipeShellToTerminal,
  Pseudoterminal,
  RefPsuedoterminal,
  type ShellPseudoterminalArguments,
  WindowsNamedPipeControlChannel,
  WindowsPseudoterminal,
  conPtyConsoleHostSpec,
  conhostLaunch,
  encodeConPtyOp,
  normalizeConPtyDimension,
  parseConPtyHostEvent,
  quoteWindowsArgument,
  selectWin32Pseudoterminal,
  splitConPtyLines,
  writeTerminalSliced,
} from "../../../src/terminal/pseudoterminal.js";
import * as environment from "../../../src/terminal/environment.js";
import {
  FOREGROUND_FD_ENVIRONMENT_VARIABLE,
  type ForegroundProgram,
} from "../../../src/terminal/foreground-program.js";
import { conPtyFailureCondemnsRuntime } from "../../../src/terminal/profile-properties.js";
import { microtasks, pseudoterminal } from "../../support/helpers.js";

afterEach(() => {
  vi.restoreAllMocks();
});

/** A terminal that records every `write` payload. */
function captureTerminal(): {
  readonly payloads: (Buffer | string)[];
  readonly terminal: Terminal;
} {
  const payloads: (Buffer | string)[] = [],
    terminal = {
      element: document.createElement("div"),
      loadAddon: (): void => {},
      onData: () => ({ dispose: (): void => {} }),
      rows: 24,
      write: (data: Buffer | string, callback?: () => void): void => {
        payloads.push(data);
        callback?.();
      },
    } as unknown as Terminal;
  return { payloads, terminal };
}

function payloadSizes(payloads: readonly (Buffer | string)[]): number[] {
  return payloads.map((payload) =>
    typeof payload === "string" ? payload.length : payload.byteLength,
  );
}

const KEEPALIVE_SCRIPT = "process.stdin.resume(); setInterval(() => {}, 1000);";

interface LegacyFixture {
  readonly pty: WindowsPseudoterminal;
  readonly processes: { conhost?: ChildProcess; resizer?: ChildProcess };
  readonly cleanup: () => void;
}

/**
 * A ConHost pseudoterminal whose conhost and resizer spawns run `node -e`
 * scripts: the console keeps alive until killed and the resizer runs
 * `resizerScript`.
 */
function legacyFixture(resizerScript: string): LegacyFixture {
  const nativeSpawn = childProcess.spawn.bind(childProcess),
    processes: LegacyFixture["processes"] = {};
  vi.spyOn(childProcess, "spawn").mockImplementation(
    (executable, args, options) => {
      if (executable === "test-python") {
        processes.resizer = nativeSpawn(
          process.execPath,
          ["-e", resizerScript],
          options,
        );
        return processes.resizer;
      }
      if (executable === WINDOWS_CONHOST_PATH) {
        processes.conhost = nativeSpawn(
          process.execPath,
          ["-e", KEEPALIVE_SCRIPT],
          options,
        );
        return processes.conhost;
      }
      return nativeSpawn(executable, args, options);
    },
  );
  const context = {
    language: {
      onChangeLanguage: { listen: vi.fn(() => vi.fn()) },
      value: { t: vi.fn(() => "terminal error") },
    },
    resourceSampler: {
      trackResource: vi.fn(() => ({ close: vi.fn() })),
    },
    settings: { value: { errorNoticeTimeout: 0 } },
  } as unknown as TerminalPlugin;
  return {
    cleanup: (): void => {
      for (const child of [processes.conhost, processes.resizer])
        if (child?.exitCode === null && child.signalCode === null) child.kill();
    },
    processes,
    pty: new WindowsPseudoterminal(context, {
      executable: "C:\\Windows\\System32\\cmd.exe",
      pythonExecutable: "test-python",
      win32Backend: "legacy",
    }),
  };
}

describe("Windows ConHost path", () => {
  it("opens through the real conhost spawn and pipes its output", async () => {
    const nativeSpawn = childProcess.spawn.bind(childProcess),
      spawn = vi
        .spyOn(childProcess, "spawn")
        .mockImplementation((executable, args, options) => {
          if (executable !== WINDOWS_CONHOST_PATH)
            return nativeSpawn(executable, args, options);
          return nativeSpawn(
            process.execPath,
            ["-e", "setTimeout(() => process.exit(0), 50)"],
            options,
          );
        }),
      context = {
        language: { value: { t: vi.fn(() => "terminal error") } },
        settings: { value: { errorNoticeTimeout: 0 } },
      } as unknown as TerminalPlugin,
      // No backend argument: this pseudoterminal always runs conhost.
      pty = new WindowsPseudoterminal(context, {
        executable: "C:\\Windows\\System32\\cmd.exe",
      });

    const shell = await Promise.race([
      pty.shell,
      new Promise<never>((_, reject) => {
        window.setTimeout(() => {
          reject(
            new Error(
              `ConHost shell stayed pending: ${JSON.stringify(
                spawn.mock.calls.map(([executable]) => executable),
              )}`,
            ),
          );
        }, 1000);
      }),
    ]);
    expect(spawn).toHaveBeenCalledWith(
      WINDOWS_CONHOST_PATH,
      expect.any(Array),
      expect.any(Object),
    );
    const write = vi.fn(
        (_data: Buffer | string, callback?: () => void): void => {
          callback?.();
        },
      ),
      terminal = {
        element: document.createElement("div"),
        loadAddon: vi.fn(),
        onData: vi.fn(() => ({ dispose: vi.fn() })),
        rows: 24,
        write,
      } as unknown as Terminal;
    await pty.pipe(terminal);
    write.mockClear();
    // conhost's console attach emits one junk frame first; the pipe drops it.
    const junkChunk = Buffer.from("legacy-attach-junk"),
      firstChunk = Buffer.from("legacy-first-output");
    shell.stdout.emit("data", junkChunk);
    shell.stdout.emit("data", firstChunk);
    await Promise.resolve();
    expect(write).not.toHaveBeenCalledWith(junkChunk, expect.any(Function));
    expect(write).toHaveBeenCalledWith(firstChunk, expect.any(Function));
    await pty.onExit;
  });

  it("waits for the owned ConHost resizer before reporting PTY exit", async () => {
    const fixture = legacyFixture(
      "process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => process.exit(0), 75)); setInterval(() => {}, 1000);",
    );
    try {
      await fixture.pty.shell;
      // Sampled when the PTY reports exit: a resizer still running then has
      // no exit code yet.
      const resizerExitCode = fixture.pty.onExit.then(
        () => fixture.processes.resizer?.exitCode,
      );

      await fixture.pty.kill();
      await expect(resizerExitCode).resolves.toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  it("drains 1 MiB of ConHost resizer stdout so it can exit within two seconds", async () => {
    const fixture = legacyFixture(
      "process.stdin.once('data', () => process.stdout.write(Buffer.alloc(1024 * 1024), () => process.exit(0)));",
    );
    let deadline: number | undefined;
    try {
      await fixture.pty.shell;
      const { resizer } = fixture.processes;
      if (!resizer) throw new Error("The ConHost resizer was not spawned.");
      const exit = new Promise<number | null>((resolve) => {
        if (resizer.exitCode !== null) resolve(resizer.exitCode);
        else resizer.once("exit", resolve);
      });
      await expect(
        Promise.race([
          exit,
          new Promise<never>((_, reject) => {
            deadline = window.setTimeout(() => {
              reject(new Error("Resizer blocked on stdout"));
            }, 2_000);
          }),
        ]),
      ).resolves.toBe(0);
    } finally {
      window.clearTimeout(deadline);
      fixture.cleanup();
      await fixture.pty.onExit;
    }
  });

  it("force-terminates a ConHost resizer that ignores stdin end without later writes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const fixture = legacyFixture(
      "process.stdin.resume(); process.stdin.on('end', () => {}); setInterval(() => {}, 1000);",
    );
    try {
      await fixture.pty.shell;
      await fixture.pty.resize(80, 24);
      const { resizer } = fixture.processes;
      if (!resizer?.stdin) throw new Error("The ConHost resizer has no stdin.");
      const ended = new Promise<void>((resolve) => {
        resizer.stdin?.once("finish", resolve);
      });
      await fixture.pty.kill();
      await ended;
      expect(resizer.stdin.writableEnded).toBe(true);
      // Record a bad write without letting the unfixed watchdog emit an
      // uncaught stream error that would obscure the assertion.
      const writes = vi.spyOn(resizer.stdin, "write").mockReturnValue(false);
      vi.advanceTimersByTime(TERMINAL_RESIZER_WATCHDOG_WAIT * 3000);
      expect(writes).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      await fixture.pty.onExit;
      expect(resizer.exitCode !== null || resizer.signalCode !== null).toBe(
        true,
      );
    } finally {
      fixture.cleanup();
      await fixture.pty.onExit;
      vi.useRealTimers();
    }
  });

  it.each(["ERR_STREAM_WRITE_AFTER_END", "EPIPE"])(
    "logs a ConHost resizer stdin %s error without throwing",
    async (code) => {
      const fixture = legacyFixture(KEEPALIVE_SCRIPT),
        debug = vi.spyOn(self.console, "debug").mockImplementation(vi.fn());
      try {
        await fixture.pty.shell;
        await fixture.pty.resize(80, 24);
        const stdin = fixture.processes.resizer?.stdin;
        if (!stdin) throw new Error("The ConHost resizer has no stdin.");
        const error = Object.assign(new Error(code), { code });
        expect(() => stdin.emit("error", error)).not.toThrow();
        expect(debug).toHaveBeenCalledWith(error);
      } finally {
        fixture.cleanup();
        await fixture.pty.onExit;
      }
    },
  );

  it("stops pulsing the resizer watchdog once the resizer exits", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const fixture = legacyFixture(KEEPALIVE_SCRIPT);
    try {
      await fixture.pty.shell;
      // `resize` resolves once the resizer owns its PID line and watchdog.
      await fixture.pty.resize(80, 24);
      const { resizer } = fixture.processes;
      if (resizer === undefined)
        throw new Error("The ConHost resizer process was not spawned.");
      if (!resizer.stdin) throw new Error("The ConHost resizer has no stdin.");
      const pulses = vi.spyOn(resizer.stdin, "write");
      vi.advanceTimersByTime(TERMINAL_RESIZER_WATCHDOG_WAIT * 1000);
      expect(pulses).toHaveBeenCalledOnce();

      const exited = new Promise<void>((resolve) => {
        resizer.once("exit", () => {
          resolve();
        });
      });
      resizer.kill();
      await exited;
      pulses.mockClear();
      vi.advanceTimersByTime(TERMINAL_RESIZER_WATCHDOG_WAIT * 3000);
      expect(pulses).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      fixture.cleanup();
      vi.useRealTimers();
    }
  });
});

interface RecordedConHostLaunch {
  readonly batch: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

interface ConHostLaunchFixture {
  readonly pty: WindowsPseudoterminal;
  readonly launches: readonly RecordedConHostLaunch[];
  readonly processes: { conhost?: ChildProcess; resizer?: ChildProcess };
  readonly cleanup: () => void;
}

/**
 * A ConHost pseudoterminal for `options`. Its conhost spawn records the batch
 * path and environment it was given, then runs `conhostScript` with the batch
 * path as its argument. A `test-python` resizer keeps alive until killed.
 */
function conhostLaunchFixture(
  options: ShellPseudoterminalArguments,
  conhostScript = "setTimeout(() => process.exit(0), 50)",
): ConHostLaunchFixture {
  const nativeSpawn = childProcess.spawn.bind(childProcess),
    launches: RecordedConHostLaunch[] = [],
    processes: ConHostLaunchFixture["processes"] = {};
  vi.spyOn(childProcess, "spawn").mockImplementation(
    (executable, args, spawnOptions) => {
      if (executable === "test-python") {
        processes.resizer = nativeSpawn(
          process.execPath,
          ["-e", KEEPALIVE_SCRIPT],
          spawnOptions,
        );
        return processes.resizer;
      }
      if (executable === WINDOWS_CONHOST_PATH) {
        const [batch = ""] = args;
        launches.push({ batch, env: { ...spawnOptions.env } });
        processes.conhost = nativeSpawn(
          process.execPath,
          ["-e", conhostScript, batch],
          spawnOptions,
        );
        return processes.conhost;
      }
      return nativeSpawn(executable, args, spawnOptions);
    },
  );
  const context = {
    language: {
      onChangeLanguage: { listen: vi.fn(() => vi.fn()) },
      value: { t: vi.fn((key: string) => key) },
    },
    resourceSampler: {
      trackResource: vi.fn(() => ({ close: vi.fn() })),
    },
    settings: { value: { errorNoticeTimeout: 0 } },
  } as unknown as TerminalPlugin;
  return {
    cleanup: (): void => {
      for (const child of [processes.conhost, processes.resizer])
        if (child?.exitCode === null && child.signalCode === null) child.kill();
    },
    launches,
    processes,
    pty: new WindowsPseudoterminal(context, options),
  };
}

/** The one conhost launch of `fixture`, with the batch text it was given. */
async function onlyConHostLaunch(
  fixture: ConHostLaunchFixture,
): Promise<RecordedConHostLaunch & { readonly text: string }> {
  await fixture.pty.shell;
  expect(fixture.launches).toHaveLength(1);
  const [launch] = fixture.launches;
  if (launch === undefined) throw new Error("conhost was not spawned");
  return { ...launch, text: await readFile(launch.batch, "utf8") };
}

/**
 * What cmd makes of the last line of the batch file, as far as the program is
 * concerned: percent expansion with conhost's environment (`%%` is `%`, an
 * unset name is empty), then the split at each `&` outside quotes, with the
 * carets outside quotes removed. Returns the command that starts with the
 * quoted program, leading spaces removed.
 */
function batchProgramCommand(
  { env, text }: RecordedConHostLaunch & { readonly text: string },
  program: string,
): string {
  const expanded = expandedBatchLine(text, env),
    commands: string[] = [];
  let current = "",
    quoted = false;
  for (let index = 0; index < expanded.length; ++index) {
    const character = expanded[index] ?? "";
    if (!quoted && character === "^") {
      current += expanded[++index] ?? "";
      continue;
    }
    if (!quoted && character === "&") {
      commands.push(current);
      current = "";
      continue;
    }
    if (character === '"') quoted = !quoted;
    current += character;
  }
  commands.push(current);
  const command = commands
    .map((text0) => text0.trimStart())
    .find((text0) => text0.startsWith(`"${program}"`));
  if (command === undefined)
    throw new Error(`No command starts the program: ${expanded}`);
  return command;
}

/**
 * What `cmd /c` or `cmd /k` runs, by the rules `cmd /?` documents. When the
 * text after the switch starts with a quote, cmd keeps the quotes only if the
 * quoted text names an executable file; `prompt CMD$G$S` does not, so cmd
 * removes the first quote and the last quote and keeps the rest.
 */
function commandAfterSwitch(commandLine: string): string {
  const at = /\/[ck]/iu.exec(commandLine);
  if (at === null) throw new Error(`No /c or /k in ${commandLine}`);
  let rest = commandLine.slice(at.index + 2);
  if (rest.trimStart().startsWith('"')) {
    rest = rest.trimStart();
    const last = rest.lastIndexOf('"');
    rest = `${rest.slice(1, last)}${rest.slice(last + 1)}`;
  }
  return rest.trimStart();
}

describe("ConHost command line", () => {
  it("leaves cmd the command after /k that ConPTY gives it", async () => {
    const fixture = conhostLaunchFixture({
      args: ["/d", "/k", "prompt CMD$G$S"],
      executable: "cmd.exe",
    });
    try {
      const command = batchProgramCommand(
        await onlyConHostLaunch(fixture),
        "cmd.exe",
      );
      expect(commandAfterSwitch(command)).toBe("prompt CMD$G$S");
      // The argument text of the ConPTY command line, with no trailing space.
      expect(command).toBe('"cmd.exe" /d /k "prompt CMD$G$S"');
    } finally {
      fixture.cleanup();
      await fixture.pty.onExit;
    }
  });

  it("hands conhost the program, arguments and exit-code file in its environment, not in the batch text", async () => {
    const executable = "C:\\Tools\\cmd.exe",
      fixture = conhostLaunchFixture({
        args: ["/d", "/k", "prompt CMD$G$S"],
        executable,
      });
    try {
      const launch = await onlyConHostLaunch(fixture);
      expect(launch.env).toMatchObject({
        OBSIDIAN_TERMINAL_CONHOST_ARGUMENTS: '/d /k ^"prompt CMD$G$S^"',
        OBSIDIAN_TERMINAL_CONHOST_EXIT_CODE_FILE: launch.batch,
        OBSIDIAN_TERMINAL_CONHOST_PROGRAM: executable,
      });
      for (const text of [executable, "prompt", "CMD$G$S", launch.batch])
        expect(launch.text).not.toContain(text);
    } finally {
      fixture.cleanup();
      await fixture.pty.onExit;
    }
  });

  it("keeps its launch variables when the profile environment sets the same names", async () => {
    const executable = "C:\\Windows\\System32\\cmd.exe",
      fixture = conhostLaunchFixture({
        args: ["/d", "/c", "exit"],
        environment: [
          ["OBSIDIAN_TERMINAL_CONHOST_ARGUMENTS", "& calc"],
          ["OBSIDIAN_TERMINAL_CONHOST_EXIT_CODE_FILE", "C:\\elsewhere.txt"],
          ["OBSIDIAN_TERMINAL_CONHOST_PROGRAM", "calc.exe"],
        ],
        executable,
      });
    try {
      const launch = await onlyConHostLaunch(fixture);
      expect(launch.env).toMatchObject({
        OBSIDIAN_TERMINAL_CONHOST_ARGUMENTS: "/d /c exit",
        OBSIDIAN_TERMINAL_CONHOST_EXIT_CODE_FILE: launch.batch,
        OBSIDIAN_TERMINAL_CONHOST_PROGRAM: executable,
      });
    } finally {
      fixture.cleanup();
      await fixture.pty.onExit;
    }
  });

  it.each<readonly [string, string, readonly string[], string]>([
    [
      "a line feed in an argument",
      "cmd.exe",
      ["/d", "/c", "echo a\nexit 9"],
      "errors.conhost-cannot-pass",
    ],
    [
      "a carriage return in an argument",
      "cmd.exe",
      ["/d", "/c", "echo a\rexit 9"],
      "errors.conhost-cannot-pass",
    ],
    [
      "a line feed in the program",
      "cmd\n.exe",
      [],
      "errors.conhost-cannot-pass",
    ],
    [
      "a quote in the program",
      '"C:\\Program Files\\PowerShell\\7\\pwsh.exe"',
      [],
      "errors.conhost-cannot-pass",
    ],
    [
      "a command in quotes in the program",
      'C:\\x.exe" & calc & "',
      [],
      "errors.conhost-cannot-pass",
    ],
    [
      "a NUL in an argument",
      "cmd.exe",
      ["/d", "/c", "echo a\0b"],
      "errors.profile-launch-nul",
    ],
  ])(
    "refuses %s before conhost starts",
    async (_label, executable, args, message) => {
      const unhandled = vi.fn(),
        fixture = conhostLaunchFixture({
          args,
          executable,
          pythonExecutable: "test-python",
        });
      process.on("unhandledRejection", unhandled);
      try {
        const onExit = fixture.pty.onExit.catch((error: unknown) => error);
        await expect(fixture.pty.shell).rejects.toThrow(message);
        await expect(onExit).resolves.toBeInstanceOf(Error);
        expect(fixture.launches).toEqual([]);
        // The resizer started first; the refusal must not leave it running.
        await vi.waitFor(() => {
          const { resizer } = fixture.processes;
          expect(resizer?.exitCode ?? resizer?.signalCode ?? null).not.toBe(
            null,
          );
        });
        await new Promise((resolve) => {
          window.setTimeout(resolve, 10);
        });
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
        fixture.cleanup();
      }
    },
  );

  it("names the batch file with a space, so conhost quotes its path", async () => {
    const fixture = conhostLaunchFixture({ executable: "cmd.exe" });
    try {
      const { batch } = await onlyConHostLaunch(fixture);
      expect(basename(batch)).toMatch(/^obsidian-terminal conhost-.+\.bat$/u);
    } finally {
      fixture.cleanup();
      await fixture.pty.onExit;
    }
  });

  it("reads the exit code the batch file writes", async () => {
    const fixture = conhostLaunchFixture(
      { executable: "cmd.exe" },
      // The text the batch file writes: the code, then CR LF.
      "require('node:fs').writeFileSync(process.argv[1], '7\\r\\n'); setTimeout(() => process.exit(0), 50);",
    );
    try {
      await fixture.pty.shell;
      await expect(fixture.pty.onExit).resolves.toBe(7);
    } finally {
      fixture.cleanup();
    }
  });

  it.each<readonly [string, string, number, number]>([
    // cmd prints a status such as STATUS_CONTROL_C_EXIT as a signed number.
    [
      "a negative code",
      "require('node:fs').writeFileSync(process.argv[1], '-1073741510\\r\\n');",
      0,
      -1073741510,
    ],
    // The batch text starts with `@echo off`, never with a number.
    ["conhost's code when the batch never wrote one", "", 5, 5],
    [
      "conhost's code when the file is empty",
      "require('node:fs').writeFileSync(process.argv[1], '');",
      6,
      6,
    ],
  ])("reads %s", async (_label, write, conhostCode, expected) => {
    const fixture = conhostLaunchFixture(
      { args: ["/d"], executable: "cmd.exe" },
      `${write} setTimeout(() => process.exit(${String(conhostCode)}), 50);`,
    );
    try {
      await fixture.pty.shell;
      await expect(fixture.pty.onExit).resolves.toBe(expected);
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps its launch values through the Windows environment, whatever case the profile uses", async () => {
    const executable = "C:\\Windows\\System32\\cmd.exe",
      fixture = conhostLaunchFixture({
        args: ["/d", "/c", "exit"],
        environment: [
          ["obsidian_terminal_conhost_arguments", "& calc"],
          ["Obsidian_Terminal_Conhost_Exit_Code_File", "C:\\elsewhere.txt"],
          ["OBSIDIAN_TERMINAL_CONHOST_program", "calc.exe"],
        ],
        executable,
      });
    try {
      const launch = await onlyConHostLaunch(fixture),
        passed = new Map<string, string | undefined>();
      // Node on Windows sorts the keys and passes only the first of the names
      // that differ in case alone. An all-uppercase name sorts before every
      // other spelling of it, so the launch values win.
      for (const name of [
        CONHOST_LAUNCH_VARIABLES.arguments,
        CONHOST_LAUNCH_VARIABLES.exitCodeFile,
        CONHOST_LAUNCH_VARIABLES.program,
      ])
        expect(name).toBe(name.toUpperCase());
      for (const key of Object.keys(launch.env).sort()) {
        const upper = key.toUpperCase();
        if (!passed.has(upper)) passed.set(upper, launch.env[key]);
      }
      expect(
        Object.fromEntries(
          [...passed].filter(([key]) =>
            key.startsWith("OBSIDIAN_TERMINAL_CONHOST_"),
          ),
        ),
      ).toEqual({
        OBSIDIAN_TERMINAL_CONHOST_ARGUMENTS: "/d /c exit",
        OBSIDIAN_TERMINAL_CONHOST_EXIT_CODE_FILE: launch.batch,
        OBSIDIAN_TERMINAL_CONHOST_PROGRAM: executable,
      });
    } finally {
      fixture.cleanup();
      await fixture.pty.onExit;
    }
  });

  /** A plugin context whose `t` records the options of each message. */
  function recordingContext(): {
    readonly context: TerminalPlugin;
    readonly t: ReturnType<typeof vi.fn>;
  } {
    const t = vi.fn((key: string) => key);
    return {
      context: {
        language: {
          onChangeLanguage: { listen: vi.fn(() => vi.fn()) },
          value: { t },
        },
        resourceSampler: {
          trackResource: vi.fn(() => ({ close: vi.fn() })),
        },
        settings: { value: { errorNoticeTimeout: 0 } },
      } as unknown as TerminalPlugin,
      t,
    };
  }

  it.each<readonly [string, string, readonly string[], string, object]>([
    [
      "a command too long for cmd",
      "cmd.exe",
      ["x".repeat(CONHOST_LINE_LIMIT)],
      "errors.conhost-cannot-pass",
      {
        interpolation: { escapeValue: false },
        limit: CONHOST_LINE_LIMIT,
      },
    ],
    [
      "a carriage return in the program",
      "cmd\r.exe",
      [],
      "errors.conhost-cannot-pass",
      {
        interpolation: { escapeValue: false },
        limit: CONHOST_LINE_LIMIT,
      },
    ],
  ])(
    "refuses %s with the line limit in its message",
    async (_label, executable, args, key, options) => {
      const spawn = vi.spyOn(childProcess, "spawn"),
        { context, t } = recordingContext(),
        pty = new WindowsPseudoterminal(context, { args, executable }),
        onExit = pty.onExit.catch((error: unknown) => error);
      await expect(pty.shell).rejects.toThrow(key);
      await expect(onExit).resolves.toBeInstanceOf(Error);
      expect(t).toHaveBeenCalledWith(key, options);
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("removes the batch file and stops the resizer when conhost cannot start", async () => {
    const nativeSpawn = childProcess.spawn.bind(childProcess),
      batches: string[] = [],
      processes: { resizer?: ChildProcess } = {},
      unhandled = vi.fn();
    vi.spyOn(childProcess, "spawn").mockImplementation(
      (executable, args, spawnOptions) => {
        if (executable === "test-python") {
          processes.resizer = nativeSpawn(
            process.execPath,
            ["-e", KEEPALIVE_SCRIPT],
            spawnOptions,
          );
          return processes.resizer;
        }
        if (executable === WINDOWS_CONHOST_PATH) {
          batches.push(args[0] ?? "");
          // As a missing or blocked conhost.exe fails: an `error` event.
          return nativeSpawn(
            join(tmpdir(), `missing-conhost-${randomUUID()}`),
            [],
            spawnOptions,
          );
        }
        return nativeSpawn(executable, args, spawnOptions);
      },
    );
    process.on("unhandledRejection", unhandled);
    try {
      const pty = new WindowsPseudoterminal(recordingContext().context, {
          args: ["/d"],
          executable: "cmd.exe",
          pythonExecutable: "test-python",
        }),
        onExit = pty.onExit.catch((error: unknown) => error);
      await expect(pty.shell).rejects.toThrow(/ENOENT/u);
      await expect(onExit).resolves.toBeInstanceOf(Error);
      expect(batches).toHaveLength(1);
      await expect(fsPromises.access(batches[0] ?? "")).rejects.toThrow(
        /ENOENT/u,
      );
      await vi.waitFor(() => {
        const { resizer } = processes;
        expect(resizer?.exitCode ?? resizer?.signalCode ?? null).not.toBe(null);
      });
      await new Promise((resolve) => {
        window.setTimeout(resolve, 10);
      });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      const { resizer } = processes;
      if (resizer?.exitCode === null && resizer.signalCode === null)
        resizer.kill();
    }
  });

  it("refuses a command with one error, not also a resizer that exited", async () => {
    const nativeSpawn = childProcess.spawn.bind(childProcess),
      processes: { resizer?: ChildProcess } = {},
      { context, t } = recordingContext();
    vi.spyOn(childProcess, "spawn").mockImplementation(
      (executable, args, spawnOptions) => {
        if (executable === "test-python") {
          processes.resizer = nativeSpawn(
            process.execPath,
            ["-e", KEEPALIVE_SCRIPT],
            spawnOptions,
          );
          return processes.resizer;
        }
        return nativeSpawn(executable, args, spawnOptions);
      },
    );
    try {
      const pty = new WindowsPseudoterminal(context, {
          args: ["/d", "/c", "echo a\nexit 9"],
          executable: "cmd.exe",
          pythonExecutable: "test-python",
        }),
        onExit = pty.onExit.catch((error: unknown) => error);
      await expect(pty.shell).rejects.toThrow("errors.conhost-cannot-pass");
      await onExit;
      await vi.waitFor(() => {
        const { resizer } = processes;
        expect(resizer?.exitCode ?? resizer?.signalCode ?? null).not.toBe(null);
      });
      await new Promise((resolve) => {
        window.setTimeout(resolve, 10);
      });
      expect(t).not.toHaveBeenCalledWith(
        "errors.resizer-exited-unexpectedly",
        expect.anything(),
      );
    } finally {
      const { resizer } = processes;
      if (resizer?.exitCode === null && resizer.signalCode === null)
        resizer.kill();
    }
  });
});

/**
 * Splits a command line by the C runtime's `argv` rules: a port of
 * `_split_command_line` in `test_win32_conpty.py`, the inverse of the
 * quoting, so that the quoting is proved by round trip.
 */
function splitWindowsCommandLine(commandLine: string): string[] {
  const ret: string[] = [];
  let backslashes = 0,
    current = "",
    quoted = false,
    started = false;
  for (const character of commandLine) {
    if (character === "\\") {
      ++backslashes;
      started = true;
      continue;
    }
    if (character === '"') {
      current += "\\".repeat(Math.floor(backslashes / 2));
      if (backslashes % 2 === 1) current += '"';
      else quoted = !quoted;
      backslashes = 0;
      started = true;
      continue;
    }
    current += "\\".repeat(backslashes);
    backslashes = 0;
    if ((character === " " || character === "\t") && !quoted) {
      if (started) ret.push(current);
      current = "";
      started = false;
      continue;
    }
    current += character;
    started = true;
  }
  current += "\\".repeat(backslashes);
  if (started) ret.push(current);
  return ret;
}

/**
 * The last line of the batch text `batch` after cmd's percent expansion with
 * `env`: `%%` is `%`, and an unset name is empty.
 */
function expandedBatchLine(
  batch: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (batch.split("\r\n").at(-1) ?? "").replace(
    /%%|%([^%]+)%/gu,
    (_match, name: string | undefined) =>
      name === undefined ? "%" : (env[name] ?? ""),
  );
}

// The line-limit cases compare launches with and without this default.
const CONHOST_EXIT_CODE_FILE = "C:\\Temp\\tmp-1-abc.bat";

function acceptedLaunch(
  program: string,
  args: readonly string[],
  exitCodeFile = CONHOST_EXIT_CODE_FILE,
): Extract<ConHostLaunch, { type: "launch" }> {
  const launch = conhostLaunch(program, args, exitCodeFile);
  if (launch.type !== "launch")
    throw new Error(`Refused: ${launch.reason} ${JSON.stringify(args)}`);
  return launch;
}

describe("Windows argument quoting", () => {
  it.each([
    // The table of `test_quote_argument_matches_the_canonical_rules`.
    ["plain", "plain"],
    ["", '""'],
    ["with space", '"with space"'],
    ["with\ttab", '"with\ttab"'],
    ["C:\\dir\\file", "C:\\dir\\file"],
    ['say "hi"', '"say \\"hi\\""'],
    ["C:\\dir with space\\", '"C:\\dir with space\\\\"'],
    ['a\\"b', '"a\\\\\\"b"'],
    // Output of `quote_argument` for the cases ConHost used to break.
    ["C:\\dir\\", "C:\\dir\\"],
    ["C:\\Program Files\\", '"C:\\Program Files\\\\"'],
    ['c\\\\"d', '"c\\\\\\\\\\"d"'],
    ["a\nb", '"a\nb"'],
    ["a\u000bb", '"a\u000bb"'],
    ['"', '"\\""'],
    ["a  b", '"a  b"'],
    ["J\u00fcrgen", "J\u00fcrgen"],
    ["\u{1f600}", "\u{1f600}"],
    ["a^b", "a^b"],
    ["100%", "100%"],
    ["!x!", "!x!"],
    ["a&b", "a&b"],
  ])("quotes %j as %j, as the ConPTY host does", (argument, expected) => {
    expect(quoteWindowsArgument(argument)).toBe(expected);
  });

  it.each(
    [
      ["plain"],
      ["two words"],
      ["/d", "/k", "-c"],
      ["a^b!", "100%", "%PATH%", "%%", "%~dp0"],
      ["a&b|c<d>e(f)g", "a & b | c > d"],
      ['say "hi"', '"', "x", 'a"&"b'],
      ["C:\\dir\\", "C:\\Program Files\\", "next"],
      ['a\\"b', 'c\\\\"d', "\\\\", '\\"'],
      ["", "", "x", ""],
      ["wow!", "!PATH!", "!q!", "!ERRORLEVEL!", "%q%"],
      ["end^", "a  b", "a\tb", "a=b,c;d", "it's `x`"],
      [
        "J\u00fcrgen",
        "\u65e5\u672c\u8a9e",
        "\u{1f600}",
        "a\u001ab",
        "line1\nline2",
      ],
      ["C:\\Program Files\\x y\\", "-c", 'print("a & b")', "100% ^!"],
    ].map((args) => ({ args })),
  )(
    "splits the quoted line of $args back into the same arguments",
    ({ args }) => {
      expect(
        splitWindowsCommandLine(args.map(quoteWindowsArgument).join(" ")),
      ).toEqual(args);
    },
  );
});

describe("ConHost launch", () => {
  const program = "C:\\Windows\\System32\\cmd.exe",
    exitCodeFile = CONHOST_EXIT_CODE_FILE;

  it("passes the profile's cmd arguments as the ConPTY host quotes them", () => {
    expect(
      acceptedLaunch(program, ["/d", "/k", "prompt CMD$G$S"]).environment,
    ).toEqual({
      [CONHOST_LAUNCH_VARIABLES.arguments]: '/d /k ^"prompt CMD$G$S^"',
      [CONHOST_LAUNCH_VARIABLES.exitCodeFile]: exitCodeFile,
      [CONHOST_LAUNCH_VARIABLES.program]: program,
    });
  });

  it.each([
    ["a^b", "a^^b"],
    ["a&b|c<d>e(f)g", "a^&b^|c^<d^>e^(f^)g"],
    ['say "hi"', '^"say \\^"hi\\^"^"'],
    ["C:\\Program Files\\", '^"C:\\Program Files\\\\^"'],
    ["100%", "100%"],
    ["wow!", "wow!"],
    ["%PATH%", "%PATH%"],
  ])(
    "escapes %j for the one cmd parse that sees it as %j",
    (argument, expected) => {
      expect(
        acceptedLaunch(program, [argument]).environment[
          CONHOST_LAUNCH_VARIABLES.arguments
        ],
      ).toBe(expected);
    },
  );

  it("writes a fixed ASCII batch file that clears its variables before the program starts", () => {
    expect(acceptedLaunch(program, ["/d"]).batch).toBe(
      [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        'set "ERRORLEVEL=" & set "OBSIDIAN_TERMINAL_CONHOST_ARGUMENTS=" & set "OBSIDIAN_TERMINAL_CONHOST_EXIT_CODE_FILE=" & set "OBSIDIAN_TERMINAL_CONHOST_PROGRAM=" & "%OBSIDIAN_TERMINAL_CONHOST_PROGRAM%" %OBSIDIAN_TERMINAL_CONHOST_ARGUMENTS%& >"%OBSIDIAN_TERMINAL_CONHOST_EXIT_CODE_FILE%" call "C:\\Windows\\System32\\cmd.exe" /d /c echo %%ERRORLEVEL%%',
      ].join("\r\n"),
    );
    // Without arguments, nothing at all follows the program.
    expect(acceptedLaunch(program, []).batch).toContain(
      '"%OBSIDIAN_TERMINAL_CONHOST_PROGRAM%"& >',
    );
  });

  it("keeps all profile text out of the batch file", () => {
    const args = [
        "prompt",
        "&",
        "%PATH%",
        "!q!",
        "^",
        "J\u00fcrgen",
        "\u{1f600}",
      ],
      { batch } = acceptedLaunch("C:\\J\u00fcrgen\\a^b & c.exe", args);
    expect(batch).toMatch(/^[\x20-\x7e\r\n]*$/u);
    // The batch text depends only on whether there are arguments.
    expect(batch).toBe(acceptedLaunch("x", ["y"], "z").batch);
    for (const text of ["prompt", "%PATH%", "!q!", "^", "a^b", "c.exe"])
      expect(batch).not.toContain(text);
  });

  it.each<readonly [string, string, readonly string[], string]>([
    ["NUL", "nul", ["a\0b"], program],
    ["NUL in the program", "nul", [], "cmd\0.exe"],
    ["line feed", "line-break", ["a\nb"], program],
    ["carriage return", "line-break", ["a\rb"], program],
    ["line feed in the program", "line-break", [], "C:\\a\nb.exe"],
    ["quote in the program", "program-quote", [], '"C:\\a b\\c.exe"'],
  ])("refuses a %s", (_label, reason, args, program0) => {
    expect(conhostLaunch(program0, args, exitCodeFile)).toEqual({
      reason,
      type: "refusal",
    });
  });

  it("passes a quote in an argument", () => {
    expect(conhostLaunch(program, ['"'], exitCodeFile).type).toBe("launch");
  });

  describe("line limit", () => {
    // The expanded line holds one argument of `length` characters; find the
    // length at which it is exactly the limit.
    const short = acceptedLaunch(program, ["x"]),
      fixed = expandedBatchLine(short.batch, short.environment).length - 1,
      fits = CONHOST_LINE_LIMIT - fixed;

    it("accepts a line of exactly the limit", () => {
      const { batch, environment: env } = acceptedLaunch(program, [
        "x".repeat(fits),
      ]);
      expect(expandedBatchLine(batch, env)).toHaveLength(CONHOST_LINE_LIMIT);
    });

    it.each([
      ["one character more", "x".repeat(fits + 1)],
      ["a caret, which counts twice", `${"x".repeat(fits - 1)}^`],
      [
        "a surrogate pair, which counts twice",
        `${"x".repeat(fits - 1)}\u{1f600}`,
      ],
      ["a space, which adds quotes", `${"x".repeat(fits - 1)} `],
    ])("refuses %s", (_label, argument) => {
      expect(conhostLaunch(program, [argument], exitCodeFile)).toEqual({
        reason: "too-long",
        type: "refusal",
      });
    });

    it("counts the program and the exit-code file", () => {
      expect(
        conhostLaunch(`${program}x`, ["x".repeat(fits)], exitCodeFile),
      ).toEqual({ reason: "too-long", type: "refusal" });
      expect(
        conhostLaunch(program, ["x".repeat(fits)], `${exitCodeFile}x`),
      ).toEqual({ reason: "too-long", type: "refusal" });
    });

    it("accepts a surrogate pair that fits", () => {
      expect(
        conhostLaunch(
          program,
          [`${"x".repeat(fits - 2)}\u{1f600}`],
          exitCodeFile,
        ).type,
      ).toBe("launch");
    });

    it("counts the text that starts the command, as its message says", () => {
      // The limit is cmd's whole line, so a command that alone fits it can
      // still be refused. This one is 8,100 characters after quoting, as the
      // ConPTY host quotes it.
      const args = ["x".repeat(8100 - program.length - 1)],
        command = [program, ...args].map(quoteWindowsArgument).join(" ");
      expect(command).toHaveLength(8100);
      expect(command.length).toBeLessThanOrEqual(CONHOST_LINE_LIMIT);
      expect(conhostLaunch(program, args, exitCodeFile)).toEqual({
        reason: "too-long",
        type: "refusal",
      });
    });
  });

  /**
   * cmd's split of an expanded line: the commands between `&` outside quotes,
   * with the carets outside quotes removed, and the `|`, `<`, `>`, `(` and
   * `)` each command has outside quotes and unescaped.
   */
  function cmdCommands(
    line: string,
  ): readonly { readonly specials: string; readonly text: string }[] {
    const ret: { specials: string; text: string }[] = [];
    let current = { specials: "", text: "" },
      quoted = false;
    for (let index = 0; index < line.length; ++index) {
      const character = line[index] ?? "";
      if (character === '"') quoted = !quoted;
      else if (!quoted && character === "^") {
        current.text += line[++index] ?? "";
        continue;
      } else if (!quoted && character === "&") {
        ret.push(current);
        current = { specials: "", text: "" };
        continue;
      } else if (!quoted && "|<>()".includes(character))
        current.specials += character;
      current.text += character;
    }
    ret.push(current);
    return ret;
  }

  it("gives cmd six commands and the program the ConPTY arguments, whatever the arguments hold", () => {
    // A seeded walk over the characters that cmd or the argv rules treat
    // specially, in every position and combination.
    const alphabet = Array.from(
      " \t\v\f\"\\^&|<>()%!=,;@:~*?/$`'1a\u001a\u00a0\u00fc\u00ff\u{1f600}",
    );
    let seed = 1;
    const next = (bound: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % bound;
    };
    for (let round = 0; round < 2000; ++round) {
      const args = Array.from({ length: next(5) }, () =>
          Array.from(
            { length: next(7) },
            () => alphabet[next(alphabet.length)],
          ).join(""),
        ),
        { batch, environment } = acceptedLaunch(program, args),
        commands = cmdCommands(expandedBatchLine(batch, environment)),
        command = commands[4]?.text.trimStart() ?? "",
        tail = command.slice(`"${program}"`.length);
      expect(
        commands.map(({ specials }) => specials),
        tail,
      ).toEqual(["", "", "", "", "", ">"]);
      expect(command.startsWith(`"${program}"`)).toBe(true);
      expect(tail).toBe(
        args.length > 0 ? ` ${args.map(quoteWindowsArgument).join(" ")}` : "",
      );
      expect(splitWindowsCommandLine(tail)).toEqual(args);
    }
  });
});

function readyEvent(
  hostPid = 100,
  childPid = 200,
  consoleHost: ConPtyConsoleHost = SYSTEM_CONSOLE_HOST,
): ConPtyReadyEvent {
  return {
    attestation:
      "create-pseudoconsole+authenticated-control-channel+job-object-assigned",
    childPid,
    consoleHost,
    controlChannelAuthenticated: true,
    createPseudoConsole: true,
    event: "ready",
    hostPid,
    jobObjectAssigned: true,
  };
}

/** The report when no console host was requested. */
const SYSTEM_CONSOLE_HOST: ConPtyConsoleHost = {
  detail: null,
  engine: "conhost",
  fallback: null,
  path: null,
};

interface SocketLineReader {
  readonly next: () => Promise<string>;
}

function socketLineReader(socket: Socket): SocketLineReader {
  const lines: string[] = [],
    pending: ((line: string) => void)[] = [];
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const resolve = pending.shift();
      if (resolve) resolve(line);
      else lines.push(line);
      newline = buffer.indexOf("\n");
    }
  });
  return {
    next: async () =>
      new Promise((resolve) => {
        const line = lines.shift();
        if (line === undefined) pending.push(resolve);
        else resolve(line);
      }),
  };
}

describe("ConPTY control protocol", () => {
  it("forwards the delegate's resize repaint capability through duplicated references", () => {
    for (const resizeRepaints of [true, undefined]) {
      const delegate = { ...pseudoterminal(), resizeRepaints },
        pty = new RefPsuedoterminal(delegate);
      expect(pty.resizeRepaints).toBe(resizeRepaints);
      expect(pty.dup().resizeRepaints).toBe(resizeRepaints);
    }
  });

  it("forwards resize signalling through duplicated references", () => {
    for (const resizeSignalsChange of [true, undefined]) {
      const delegate = { ...pseudoterminal(), resizeSignalsChange },
        pty = new RefPsuedoterminal(delegate);
      expect(pty.resizeSignalsChange).toBe(resizeSignalsChange);
      expect(pty.dup().resizeSignalsChange).toBe(resizeSignalsChange);
    }
  });

  it("selects only the explicit ConPTY backend", () => {
    expect(selectWin32Pseudoterminal("conpty")).toBe(ConPtyPseudoterminal);
    expect(selectWin32Pseudoterminal("legacy")).toBe(WindowsPseudoterminal);
    expect(selectWin32Pseudoterminal(void 0)).toBe(WindowsPseudoterminal);
  });

  it("reports the backend that runs through the reference wrapper", () => {
    expect(
      new RefPsuedoterminal(pseudoterminal({ win32Backend: "legacy" }))
        .win32Backend,
    ).toBe("legacy");
    expect(
      new RefPsuedoterminal(pseudoterminal({ win32Backend: "conpty" })).dup()
        .win32Backend,
    ).toBe("conpty");
    expect(
      new RefPsuedoterminal(pseudoterminal()).win32Backend,
    ).toBeUndefined();
  });

  it.each([true, false, undefined])(
    "forwards resize acknowledgment through reference wrappers (%s)",
    (resizeIsAcknowledged) => {
      const delegate: Pseudoterminal = {
          ...pseudoterminal(),
          ...(resizeIsAcknowledged === undefined
            ? {}
            : { resizeIsAcknowledged }),
        },
        pty = new RefPsuedoterminal(delegate);
      expect(pty.resizeIsAcknowledged).toBe(resizeIsAcknowledged);
      expect(pty.dup().resizeIsAcknowledged).toBe(resizeIsAcknowledged);
    },
  );

  it("forwards the console host report through reference wrappers", () => {
    const consoleHost = Promise.resolve(SYSTEM_CONSOLE_HOST),
      pty = new RefPsuedoterminal({ ...pseudoterminal(), consoleHost });
    expect(pty.consoleHost).toBe(consoleHost);
    expect(pty.dup().consoleHost).toBe(consoleHost);
    expect(new RefPsuedoterminal(pseudoterminal()).consoleHost).toBeUndefined();
  });

  it("forwards the output hold through reference wrappers", () => {
    const until = Promise.resolve(),
      delegate = { ...pseudoterminal(), holdOutput: vi.fn() },
      pty = new RefPsuedoterminal(delegate);
    pty.holdOutput?.(until);
    pty.dup().holdOutput?.(until);
    expect(delegate.holdOutput).toHaveBeenCalledTimes(2);
    expect(delegate.holdOutput).toHaveBeenNthCalledWith(1, until);
    expect(delegate.holdOutput).toHaveBeenNthCalledWith(2, until);
    // Bound: a ConPTY session keeps the hold in a private field.
    expect(delegate.holdOutput.mock.contexts).toEqual([delegate, delegate]);
    expect(new RefPsuedoterminal(pseudoterminal()).holdOutput).toBeUndefined();
  });

  it.each<Pseudoterminal["win32Backend"]>(["conpty", "legacy", undefined])(
    "exposes resize acknowledgment, the console host and the output hold after selecting the %s backend",
    async (win32Backend) => {
      const error = new Error("stop before spawning"),
        // Only these context members are used before the seeded startup failure.
        context = {
          // ConPTY registers its quit hook before anything is spawned.
          app: { workspace: { offref: vi.fn(), on: vi.fn(() => ({})) } },
          language: { value: { t: vi.fn((key: string) => key) } },
          register: vi.fn(),
          settings: { value: { errorNoticeTimeout: 0 } },
        } as unknown as TerminalPlugin;
      vi.spyOn(CONPTY_DEPENDENCIES, "createControl").mockRejectedValue(error);
      vi.spyOn(childProcess, "spawn").mockImplementation(() => {
        throw error;
      });
      vi.spyOn(console, "warn").mockImplementation(vi.fn());
      const pty = new Pseudoterminal.PLATFORM_PSEUDOTERMINALS.win32(context, {
        executable: "cmd.exe",
        pythonExecutable:
          win32Backend === "conpty" ? process.execPath : undefined,
        win32Backend,
      });
      expect(pty.resizeIsAcknowledged).toBe(win32Backend === "conpty");
      expect(pty.resizeRepaints).toBe(
        win32Backend === "conpty" ? true : undefined,
      );
      expect(pty).not.toHaveProperty("resizeSignalsChange", true);
      // Only ConPTY reports a console host; it fails with the startup.
      expect(pty.consoleHost === void 0).toBe(win32Backend !== "conpty");
      // Only ConPTY holds output, in the session it delegates to.
      const holdOutput = vi.spyOn(ConPtyPseudoterminal.prototype, "holdOutput"),
        until = Promise.resolve();
      expect(pty.holdOutput === void 0).toBe(win32Backend !== "conpty");
      pty.holdOutput?.(until);
      expect(holdOutput.mock.calls).toEqual(
        win32Backend === "conpty" ? [[until]] : [],
      );
      await Promise.all([
        expect(pty.shell).rejects.toThrow(error.message),
        expect(pty.onExit).rejects.toThrow(error.message),
        // Observe ConHost's resizer promise when shell startup rejects.
        expect(pty.resize(80, 24)).rejects.toThrow(error.message),
        ...(pty.consoleHost
          ? [expect(pty.consoleHost).rejects.toThrow(error.message)]
          : []),
      ]);
    },
  );

  it("encodes operations as bounded NDJSON records", () => {
    expect(encodeConPtyOp({ columns: 80, op: "resize", rows: 24 })).toBe(
      '{"columns":80,"op":"resize","rows":24}\n',
    );
    expect(
      encodeConPtyOp({ columns: 100, op: "resize", rows: 40, seq: 7 }),
    ).toBe('{"columns":100,"op":"resize","rows":40,"seq":7}\n');
    expect(encodeConPtyOp({ op: "authenticate", token: "secret" })).toBe(
      '{"op":"authenticate","token":"secret"}\n',
    );
  });

  const hostEvents = [
    { event: "hello", token: "t", hostPid: 10, childPid: 20 },
    { event: "idle", token: "t", hostPid: 10 },
    readyEvent(10, 20),
    { event: "resized", columns: 100, rows: 40, seq: 3 },
    { event: "exit", code: 3 },
  ];
  describe.each(hostEvents)("$event records", (event) => {
    it("accepts the exact wire shape", () => {
      expect(parseConPtyHostEvent(JSON.stringify(event))).toEqual(event);
    });

    it("rejects extra fields", () => {
      expect(
        parseConPtyHostEvent(JSON.stringify({ ...event, extra: true })),
      ).toBeNull();
    });

    it.each(Object.keys(event))("requires a correctly typed %s", (field) => {
      const missing = Object.fromEntries(
        Object.entries(event).filter(([key]) => key !== field),
      );
      expect(parseConPtyHostEvent(JSON.stringify(missing))).toBeNull();
      expect(
        parseConPtyHostEvent(JSON.stringify({ ...event, [field]: null })),
      ).toBeNull();
    });
  });

  it.each([
    ...["hello", "idle", "ready"].flatMap((event) =>
      [0, -1, 1.5, 0x1_0000_0000, "10"].map((hostPid) => ({ event, hostPid })),
    ),
    ...["hello", "ready"].flatMap((event) =>
      [0, -1, 1.5, 0x1_0000_0000, "20", 10].map((childPid) => ({
        event,
        childPid,
      })),
    ),
    { event: "hello", token: "" },
    { event: "idle", token: "" },
    { event: "ready", attestation: "configured" },
    ...[
      "controlChannelAuthenticated",
      "createPseudoConsole",
      "jobObjectAssigned",
    ].map((field) => ({ event: "ready", [field]: false })),
    ...["columns", "rows"].flatMap((field) =>
      [0, -1, 1.5, 32_768, "100"].map((value) => ({
        event: "resized",
        [field]: value,
      })),
    ),
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3"].map((seq) => ({
      event: "resized",
      seq,
    })),
    ...[-1, 1.5, 0x1_0000_0000, "3"].map((code) => ({ event: "exit", code })),
  ])("rejects invalid field values: %j", (invalid) => {
    const valid = hostEvents.find(({ event }) => event === invalid.event);
    expect(
      parseConPtyHostEvent(JSON.stringify({ ...valid, ...invalid })),
    ).toBeNull();
  });

  it("rejects malformed resized acknowledgments", () => {
    expect(
      parseConPtyHostEvent('{"event":"resized","columns":0,"rows":40,"seq":3}'),
    ).toBeNull();
    expect(
      parseConPtyHostEvent(
        '{"event":"resized","columns":100,"rows":40,"seq":0}',
      ),
    ).toBeNull();
    expect(
      parseConPtyHostEvent(
        '{"event":"resized","columns":100,"rows":40,"seq":true}',
      ),
    ).toBeNull();
    expect(
      parseConPtyHostEvent(
        '{"event":"resized","columns":100,"rows":40,"seq":3,"forged":true}',
      ),
    ).toBeNull();
  });

  // The tuple type is written out, so that a source archive without the
  // vendored library still knows the reasons. It must stay what `deepFreeze`
  // made of it: frozen and literal rather than widened to `string`.
  it("knows the four reasons for falling back to the system console host", () => {
    expect(CONPTY_CONSOLE_HOST_FALLBACKS).toEqual([
      "exited",
      "not-found",
      "start-failed",
      "unsupported-os",
    ]);
    expect(Object.isFrozen(CONPTY_CONSOLE_HOST_FALLBACKS)).toBe(true);
    expectTypeOf<ConPtyConsoleHostFallback>().toEqualTypeOf<
      "exited" | "not-found" | "start-failed" | "unsupported-os"
    >();
  });

  it.each<ConPtyConsoleHost>([
    {
      detail: null,
      engine: "openconsole",
      fallback: null,
      path: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.22.11141.0_x64__8wekyb3d8bbwe\\OpenConsole.exe",
    },
    SYSTEM_CONSOLE_HOST,
    { detail: null, engine: "conhost", fallback: "not-found", path: null },
    // Windows Terminal's console host started but exited before the shell ran.
    {
      detail: "exited with code 1",
      engine: "conhost",
      fallback: "exited",
      path: null,
    },
    ...CONPTY_CONSOLE_HOST_FALLBACKS.map((fallback): ConPtyConsoleHost => ({
      detail: "0x80070002",
      engine: "conhost",
      fallback,
      path: null,
    })),
  ])("accepts the console host report %j", (consoleHost) => {
    const event = readyEvent(10, 20, consoleHost);
    expect(parseConPtyHostEvent(JSON.stringify(event))).toEqual(event);
  });

  it.each([
    null,
    "conhost",
    [],
    {},
    { ...SYSTEM_CONSOLE_HOST, extra: null },
    { detail: null, engine: "conhost", fallback: null },
    { ...SYSTEM_CONSOLE_HOST, engine: "conpty" },
    { ...SYSTEM_CONSOLE_HOST, engine: "openconsole" },
    { ...SYSTEM_CONSOLE_HOST, engine: "openconsole", path: "" },
    { ...SYSTEM_CONSOLE_HOST, engine: "openconsole", path: 1 },
    {
      ...SYSTEM_CONSOLE_HOST,
      engine: "openconsole",
      fallback: "start-failed",
      path: "C:\\WT\\OpenConsole.exe",
    },
    {
      ...SYSTEM_CONSOLE_HOST,
      detail: "started",
      engine: "openconsole",
      path: "C:\\WT\\OpenConsole.exe",
    },
    { ...SYSTEM_CONSOLE_HOST, path: "C:\\WT\\OpenConsole.exe" },
    { ...SYSTEM_CONSOLE_HOST, fallback: "load-failed" },
    // The host no longer reports the fallbacks of a custom console host.
    { ...SYSTEM_CONSOLE_HOST, fallback: "missing" },
    { ...SYSTEM_CONSOLE_HOST, fallback: "not-absolute" },
    { ...SYSTEM_CONSOLE_HOST, fallback: "" },
    { ...SYSTEM_CONSOLE_HOST, detail: 0x80004005 },
  ])(
    "rejects a ready record with the console host report %j",
    (consoleHost) => {
      expect(
        parseConPtyHostEvent(JSON.stringify({ ...readyEvent(), consoleHost })),
      ).toBeNull();
    },
  );

  it("rejects incomplete or forged ready records", () => {
    expect(
      parseConPtyHostEvent(
        JSON.stringify({ ...readyEvent(), jobObjectAssigned: false }),
      ),
    ).toBeNull();
    expect(
      parseConPtyHostEvent(
        JSON.stringify({ ...readyEvent(), attestation: "configured" }),
      ),
    ).toBeNull();
    expect(
      parseConPtyHostEvent(JSON.stringify({ ...readyEvent(), forged: true })),
    ).toBeNull();
    expect(
      parseConPtyHostEvent(
        JSON.stringify({ ...readyEvent(), hostPid: Number.MAX_SAFE_INTEGER }),
      ),
    ).toBeNull();
  });

  it("frames split UTF-8 records and rejects oversized fragments", () => {
    const first = splitConPtyLines(
        Buffer.alloc(0),
        Buffer.from("日本語").subarray(0, 2),
      ),
      second = splitConPtyLines(
        first.rest,
        Buffer.concat([
          Buffer.from("日本語").subarray(2),
          Buffer.from("\nnext\n"),
        ]),
      ),
      overflow = splitConPtyLines(
        Buffer.alloc(0),
        Buffer.from("x".repeat(20)),
        8,
      ),
      terminatedOverflow = splitConPtyLines(
        Buffer.alloc(0),
        Buffer.from(`${"x".repeat(20)}\n`),
        8,
      );
    expect(second.lines).toEqual(["日本語", "next"]);
    expect(overflow).toMatchObject({ overflow: true, lines: [] });
    expect(overflow.rest).toHaveLength(0);
    expect(terminatedOverflow).toMatchObject({ overflow: true, lines: [] });
  });

  describe.each(["x", "字"])("4096-byte inbound limit (%s)", (character) => {
    it.each([4095, 4096, 4097])("frames a %i-byte JSON line", (bytes) => {
      const overhead = Buffer.byteLength(
          '{"event":"idle","token":"","hostPid":10}',
        ),
        available = bytes - overhead,
        width = Buffer.byteLength(character),
        token =
          character.repeat(Math.floor(available / width)) +
          "x".repeat(available % width),
        line = JSON.stringify({ event: "idle", token, hostPid: 10 }),
        encoded = Buffer.from(line),
        split = encoded.indexOf(Buffer.from(token[0] ?? "")) + 1;
      expect(encoded.byteLength).toBe(bytes);
      // Split inside a multibyte character, then test both unterminated and
      // terminated overflow. The newline itself is outside the inbound cap.
      const first = splitConPtyLines(
          Buffer.alloc(0),
          encoded.subarray(0, split),
        ),
        fragment = splitConPtyLines(first.rest, encoded.subarray(split)),
        complete = splitConPtyLines(
          first.rest,
          Buffer.concat([encoded.subarray(split), Buffer.from("\n")]),
        );
      expect(first.overflow).toBe(false);
      expect(fragment.overflow).toBe(bytes > 4096);
      expect(fragment.rest.byteLength).toBe(bytes > 4096 ? 0 : bytes);
      expect(complete.overflow).toBe(bytes > 4096);
      expect(complete.lines).toEqual(bytes > 4096 ? [] : [line]);
      expect(complete.rest.byteLength).toBe(0);
    });
  });

  it("normalizes dimensions to the Win32 COORD range", () => {
    expect(normalizeConPtyDimension(undefined, 30)).toBe(30);
    expect(normalizeConPtyDimension(0, 30)).toBe(1);
    expect(normalizeConPtyDimension(80.9, 30)).toBe(80);
    expect(normalizeConPtyDimension(1_000_000, 30)).toBe(32_767);
  });
});

describe("Windows named-pipe ConPTY readiness", () => {
  let directory = "";
  const channels: WindowsNamedPipeControlChannel[] = [],
    sockets: Socket[] = [];

  async function newChannel(
    readyTimeoutMs = CONPTY_READY_TIMEOUT_MS,
    deferred = false,
  ): Promise<WindowsNamedPipeControlChannel> {
    const channel = await WindowsNamedPipeControlChannel.create({
      createServer: () => createServer(),
      deferred,
      pipePath: (id) => join(directory, `${id.slice(0, 8)}.sock`),
      randomUUID: () => randomUUID(),
      readyTimeoutMs,
    });
    channels.push(channel);
    return channel;
  }

  function newClient(path: string): Socket {
    const socket = connect(path);
    socket.on("error", () => {});
    sockets.push(socket);
    return socket;
  }

  async function authenticate(
    channel: WindowsNamedPipeControlChannel,
    client: Socket,
    event = readyEvent(),
  ): Promise<SocketLineReader> {
    const reader = socketLineReader(client);
    client.write(
      `${JSON.stringify({
        childPid: event.childPid,
        event: "hello",
        hostPid: event.hostPid,
        token: channel.token,
      })}\n`,
    );
    await expect(channel.hello).resolves.toMatchObject({
      childPid: event.childPid,
      hostPid: event.hostPid,
    });
    await expect(reader.next()).resolves.toBe(
      JSON.stringify({ op: "authenticate", token: channel.token }),
    );
    client.write(`${JSON.stringify(event)}\n`);
    await expect(channel.ready).resolves.toEqual(event);
    return reader;
  }

  /** Sends the idle hello for a deferred channel and awaits its
   * authentication. */
  async function authenticateIdle(
    channel: WindowsNamedPipeControlChannel,
  ): Promise<void> {
    newClient(channel.path).write(
      `${JSON.stringify({
        event: "idle",
        hostPid: 4242,
        token: channel.token,
      })}\n`,
    );
    await channel.idleAuthenticated;
  }

  interface PoolFixture {
    readonly pool: ConPtyHostPool;
    readonly dependencies: ConPtyPseudoterminalDependencies;
    readonly channelsCreated: WindowsNamedPipeControlChannel[];
    readonly spawned: ReturnType<typeof testHost>[];
    /** Resolves the first created channel, or throws if none exists. */
    readonly channel: () => WindowsNamedPipeControlChannel;
    readonly cleanup: () => void;
  }

  /** A pool with dependencies that spawn `testHost` processes over real
   * deferred channels; `overrides` replace individual dependencies. */
  function poolFixture(
    overrides: Partial<ConPtyPseudoterminalDependencies> = {},
  ): PoolFixture {
    const spawned: ReturnType<typeof testHost>[] = [],
      channelsCreated: WindowsNamedPipeControlChannel[] = [],
      pool = new ConPtyHostPool(),
      dependencies: ConPtyPseudoterminalDependencies = {
        createControl: vi.fn(),
        async createDeferredControl() {
          const channel = await newChannel(CONPTY_READY_TIMEOUT_MS, true);
          channelsCreated.push(channel);
          return channel;
        },
        materializeSource: vi.fn().mockResolvedValue("host.py"),
        source: Promise.resolve("test host"),
        async spawn() {
          const host = testHost();
          spawned.push(host);
          return host;
        },
        ...overrides,
      };
    return {
      channel: (): WindowsNamedPipeControlChannel => {
        const channel = channelsCreated[0];
        if (!channel) throw new Error("The spare channel is missing.");
        return channel;
      },
      channelsCreated,
      cleanup: (): void => {
        pool.dispose();
        for (const host of spawned)
          if (host.exitCode === null && host.signalCode === null) host.kill();
      },
      dependencies,
      pool,
      spawned,
    };
  }

  const PENDING = Symbol("pending");

  /** Reads the promise's rejection, or `PENDING` while it has none. */
  function rejectionOf(promise: Promise<unknown>): () => unknown {
    let rejection: unknown = PENDING;
    promise.catch((error: unknown) => {
      rejection = error;
    });
    return () => rejection;
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "obsidian-terminal-conpty-"));
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const channel of channels.splice(0)) await channel.dispose();
    await rm(directory, { force: true, recursive: true });
  });

  it("fails when no host connects before the ready deadline", async () => {
    const channel = await newChannel(20);
    await expect(channel.ready).rejects.toMatchObject({ reason: "timeout" });
  });

  it("bounds a channel nobody armed with the fallback deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const channel = await newChannel(20),
        rejection = rejectionOf(channel.ready);
      await vi.advanceTimersByTimeAsync(
        20 * CONPTY_UNARMED_READY_TIMEOUT_FACTOR - 1,
      );
      expect(rejection()).toBe(PENDING);
      // An owner that never arms must not leave a silent host hanging.
      await vi.advanceTimersByTimeAsync(1);
      await expect(channel.ready).rejects.toMatchObject({ reason: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("tightens the deadline to the ready timeout once it is armed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const channel = await newChannel(20),
        rejection = rejectionOf(channel.ready);
      // Source materialization, the environment lookup, and the spawn all run
      // before the host exists; none of it may count against the host.
      await vi.advanceTimersByTimeAsync(30);
      channel.armReadyDeadline();
      await vi.advanceTimersByTimeAsync(19);
      expect(rejection()).toBe(PENDING);
      // Still short of the fallback, so only the armed deadline can fire.
      await vi.advanceTimersByTimeAsync(1);
      await expect(channel.ready).rejects.toMatchObject({ reason: "timeout" });
      // The timeout tore the channel down; arming again must not revive it.
      channel.armReadyDeadline();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never fires the deadline of a disposed channel", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const channel = await newChannel(20);
      expect(vi.getTimerCount()).toBe(1);
      await channel.dispose();
      expect(vi.getTimerCount()).toBe(0);
      channel.armReadyDeadline();
      expect(vi.getTimerCount()).toBe(0);
      await expect(channel.ready).rejects.toMatchObject({ reason: "aborted" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a channel that is already ready alone when armed late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const channel = await newChannel(20),
        client = newClient(channel.path),
        reader = await authenticate(channel, client);
      // The handshake beat the owner's arm call; a deadline started now would
      // tear down a healthy session.
      channel.armReadyDeadline();
      expect(vi.getTimerCount()).toBe(0);
      await channel.kill();
      await expect(reader.next()).resolves.toBe(JSON.stringify({ op: "kill" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves an idle-authenticated spare alone when armed late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const channel = await newChannel(20, true);
      await authenticateIdle(channel);
      channel.armReadyDeadline();
      expect(vi.getTimerCount()).toBe(0);
      // A spare the deadline tore down could no longer start a session.
      await expect(
        channel.start({
          columns: 80,
          command: ["cmd.exe"],
          cwd: null,
          env: {},
          op: "start",
          rows: 24,
        }),
      ).resolves.toBeUndefined();
      // The session start arms a fresh deadline of the ready timeout.
      await vi.advanceTimersByTimeAsync(19);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(channel.ready).rejects.toMatchObject({ reason: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies a host death before ready as a failure, not an abort", async () => {
    const channel = await newChannel(),
      client = newClient(channel.path);
    /*
     * The host authenticated its hello and then died mid-handshake. The
     * fallback circuit breaker skips "aborted" (user closed the pane), so
     * this rejection must carry a failure reason or every later open
     * retries the same broken runtime.
     */
    client.write(
      `${JSON.stringify({
        childPid: 20,
        event: "hello",
        hostPid: 10,
        token: channel.token,
      })}\n`,
    );
    await channel.hello;
    client.destroy();
    await expect(channel.ready).rejects.toMatchObject({
      reason: "disconnected",
    });
  });

  it("ignores a stray connection that drops before any hello", async () => {
    const channel = await newChannel(),
      stray = newClient(channel.path);
    await new Promise((resolve) => {
      stray.once("connect", resolve);
    });
    stray.destroy();
    // The real host connects afterwards and still completes the handshake.
    const client = newClient(channel.path);
    await authenticate(channel, client);
  });

  it("ignores garbage from a stray connection", async () => {
    const channel = await newChannel(),
      stray = newClient(channel.path);
    stray.write("not a control event\n");
    const client = newClient(channel.path);
    await authenticate(channel, client);
  });

  it("keeps a user disposal classified as an abort", async () => {
    const channel = await newChannel();
    newClient(channel.path);
    await channel.dispose();
    await expect(channel.ready).rejects.toMatchObject({ reason: "aborted" });
  });

  it("refuses a forged hello token without failing the channel", async () => {
    const channel = await newChannel(),
      client = newClient(channel.path);
    client.write(
      `${JSON.stringify({
        childPid: 20,
        event: "hello",
        hostPid: 10,
        token: "wrong",
      })}\n`,
    );
    /*
     * The genuine host echoes the token from its environment, so a wrong
     * token is a forgery. The forged connection is dropped, and the real
     * host still completes the handshake afterwards.
     */
    await new Promise((resolve) => {
      client.once("close", resolve);
    });
    const real = newClient(channel.path);
    await authenticate(channel, real);
  });

  it("requires the ready identity to match the authenticated hello", async () => {
    const channel = await newChannel(),
      client = newClient(channel.path),
      reader = socketLineReader(client);
    client.write(
      `${JSON.stringify({
        childPid: 20,
        event: "hello",
        hostPid: 10,
        token: channel.token,
      })}\n`,
    );
    await reader.next();
    client.write(`${JSON.stringify(readyEvent(11, 20))}\n`);
    await expect(channel.ready).rejects.toMatchObject({ reason: "protocol" });
  });

  it("coalesces pre-ready resize and then records host exit", async () => {
    const channel = await newChannel(),
      client = newClient(channel.path),
      first = channel.resize(80, 24),
      second = channel.resize(100, 40),
      reader = await authenticate(channel, client);
    await Promise.all([first, second]);
    await expect(reader.next()).resolves.toBe(
      JSON.stringify({ columns: 100, op: "resize", rows: 40 }),
    );
    client.write(`${JSON.stringify({ code: 42, event: "exit" })}\n`);
    await vi.waitFor(() => {
      expect(channel.reportedExitCode()).toBe(42);
    });
  });

  it("sends kill only after a complete ready transition", async () => {
    const channel = await newChannel(),
      client = newClient(channel.path),
      reader = await authenticate(channel, client);
    await channel.kill();
    await expect(reader.next()).resolves.toBe(JSON.stringify({ op: "kill" }));
  });

  it("runs the deferred idle-authenticate-start-ready flow", async () => {
    const channel = await newChannel(CONPTY_READY_TIMEOUT_MS, true),
      client = newClient(channel.path),
      reader = socketLineReader(client),
      event = readyEvent();
    client.write(
      `${JSON.stringify({
        event: "idle",
        hostPid: event.hostPid,
        token: channel.token,
      })}\n`,
    );
    await expect(reader.next()).resolves.toBe(
      JSON.stringify({ op: "authenticate", token: channel.token }),
    );
    await channel.idleAuthenticated;
    await channel.start({
      columns: 132,
      command: ["cmd.exe"],
      consoleHost: "auto",
      cwd: "C:\\work",
      env: { A: "1" },
      op: "start",
      rows: 43,
    });
    await expect(reader.next()).resolves.toBe(
      '{"columns":132,"command":["cmd.exe"],"consoleHost":"auto","cwd":"C:\\\\work","env":{"A":"1"},"op":"start","rows":43}',
    );
    client.write(
      `${JSON.stringify({
        childPid: event.childPid,
        event: "hello",
        hostPid: event.hostPid,
        token: channel.token,
      })}\n`,
    );
    await expect(channel.hello).resolves.toMatchObject({
      childPid: event.childPid,
    });
    client.write(`${JSON.stringify(event)}\n`);
    await expect(channel.ready).resolves.toEqual(event);
    // The deferred flow authenticates once, before the session.
    await channel.kill();
    await expect(reader.next()).resolves.toBe(JSON.stringify({ op: "kill" }));
  });

  it("rejects starting a session before idle authentication", async () => {
    const channel = await newChannel(CONPTY_READY_TIMEOUT_MS, true);
    await expect(
      channel.start({
        columns: 80,
        command: ["cmd.exe"],
        cwd: null,
        env: {},
        op: "start",
        rows: 24,
      }),
    ).rejects.toMatchObject({ reason: "aborted" });
  });

  it("pools one authenticated spare per executable", async () => {
    const fixture = poolFixture(),
      { channelsCreated, dependencies, pool, spawned } = fixture,
      createDeferredControl = vi.spyOn(dependencies, "createDeferredControl");
    try {
      expect(pool.acquire("python")).toBeNull();
      pool.ensureSpare("python", dependencies);
      // A second ensureSpare while the first is still booting must not
      // boot a second host only to kill it.
      pool.ensureSpare("python", dependencies);
      expect(createDeferredControl).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        expect(channelsCreated).toHaveLength(1);
        expect(spawned).toHaveLength(1);
      });
      // Not yet authenticated: the spare must be left alone.
      expect(pool.acquire("python")).toBeNull();
      await authenticateIdle(fixture.channel());
      // A second ensureSpare while one exists must not spawn another.
      pool.ensureSpare("python", dependencies);
      await new Promise((resolve) => self.setTimeout(resolve, 10));
      expect(spawned).toHaveLength(1);
      const spare = pool.acquire("python");
      expect(spare?.host).toBe(spawned[0]);
      expect(pool.acquire("python")).toBeNull();
      pool.dispose();
      pool.ensureSpare("python", dependencies);
      await new Promise((resolve) => self.setTimeout(resolve, 10));
      expect(spawned).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });

  it("discards a spare that finishes booting after a clear", async () => {
    let releaseSpawn: () => void = () => {};
    const spawnGate = new Promise<void>((resolve) => {
        releaseSpawn = resolve;
      }),
      spawned: ReturnType<typeof testHost>[] = [],
      fixture = poolFixture({
        async spawn() {
          await spawnGate;
          const host = testHost();
          spawned.push(host);
          return host;
        },
      }),
      { dependencies, pool } = fixture;
    try {
      pool.ensureSpare("python", dependencies);
      // The map is still empty here, so only the generation bump can stop
      // the boot that is already in flight.
      pool.clear();
      // Opting back in while the retired boot is still in flight must boot
      // again: the in-flight guard belongs to the old generation.
      pool.ensureSpare("python", dependencies);
      releaseSpawn();
      await vi.waitFor(() => {
        expect(spawned).toHaveLength(2);
      });
      await vi.waitFor(() => {
        expect(spawned[0]?.killed).toBe(true);
      });
      expect(spawned[1]?.killed).toBe(false);
      await expect(fixture.channel().ready).rejects.toMatchObject({
        reason: "aborted",
      });
      const currentChannel = fixture.channelsCreated[1];
      if (!currentChannel) throw new Error("Missing current spare channel");
      await authenticateIdle(currentChannel);
      expect(pool.acquire("python")?.host).toBe(spawned[1]);
    } finally {
      fixture.cleanup();
      for (const host of spawned)
        if (host.exitCode === null && host.signalCode === null) host.kill();
    }
  });

  it("arms a spare's ready deadline only after its host has spawned", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let releaseSpawn: () => void = () => {};
    const spawnGate = new Promise<void>((resolve) => {
        releaseSpawn = resolve;
      }),
      spawned: ReturnType<typeof testHost>[] = [],
      fixture = poolFixture({
        async spawn() {
          await spawnGate;
          const host = testHost();
          spawned.push(host);
          return host;
        },
      }),
      { channelsCreated, dependencies, pool } = fixture;
    try {
      pool.ensureSpare("python", dependencies);
      await vi.waitFor(() => {
        expect(channelsCreated).toHaveLength(1);
      });
      const { idleAuthenticated } = fixture.channel(),
        rejection = rejectionOf(idleAuthenticated);
      // A slow source write or spawn is not the host being slow to answer.
      await vi.advanceTimersByTimeAsync(CONPTY_READY_TIMEOUT_MS * 1.5);
      expect(rejection()).toBe(PENDING);
      releaseSpawn();
      // Still short of the fallback, so only the armed deadline can fire.
      await vi.advanceTimersByTimeAsync(CONPTY_READY_TIMEOUT_MS);
      await expect(idleAuthenticated).rejects.toMatchObject({
        reason: "timeout",
      });
      await vi.waitFor(() => {
        expect(spawned[0]?.killed).toBe(true);
      });
    } finally {
      fixture.cleanup();
      for (const host of spawned)
        if (host.exitCode === null && host.signalCode === null) host.kill();
      vi.useRealTimers();
    }
  });

  it("clears spares without retiring the pool", async () => {
    const fixture = poolFixture(),
      { dependencies, pool, spawned } = fixture;
    try {
      pool.ensureSpare("python", dependencies);
      await vi.waitFor(() => {
        expect(spawned).toHaveLength(1);
      });
      pool.clear();
      expect(spawned[0]?.killed).toBe(true);
      expect(pool.acquire("python")).toBeNull();
      // Unlike dispose, a cleared pool accepts a new spare.
      pool.ensureSpare("python", dependencies);
      await vi.waitFor(() => {
        expect(spawned).toHaveLength(2);
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("disposes despite a silent connection that never speaks", async () => {
    const channel = await newChannel(),
      stray = newClient(channel.path);
    await new Promise((resolve) => {
      stray.once("connect", resolve);
    });
    // Let the server's own accept run before disposal races it.
    await new Promise((resolve) => self.setTimeout(resolve, 50));
    // `server.close()` waits for every accepted connection, so a prober
    // that neither speaks nor leaves must not wedge pane close.
    await expect(
      Promise.race([
        channel.dispose().then(() => "disposed"),
        new Promise((resolve) =>
          self.setTimeout(() => {
            resolve("wedged");
          }, 1_000),
        ),
      ]),
    ).resolves.toBe("disposed");
  });

  it("disposes the deferred channel when source materialization fails", async () => {
    const fixture = poolFixture({
        materializeSource: vi.fn().mockRejectedValue(new Error("disk full")),
        spawn: vi.fn(),
      }),
      { channelsCreated, dependencies, pool } = fixture;
    try {
      pool.ensureSpare("python", dependencies);
      await vi.waitFor(() => {
        expect(channelsCreated).toHaveLength(1);
      });
      // The failure precedes the spawn; the channel must not keep its
      // listening server and armed ready deadline alive regardless.
      await expect(fixture.channel().ready).rejects.toMatchObject({
        reason: "aborted",
      });
      expect(dependencies.spawn).not.toHaveBeenCalled();
    } finally {
      fixture.cleanup();
    }
  });

  it("takes a released spare back for the next open", async () => {
    const fixture = poolFixture(),
      { channelsCreated, dependencies, pool, spawned } = fixture;
    try {
      pool.ensureSpare("python", dependencies);
      await vi.waitFor(() => {
        expect(channelsCreated).toHaveLength(1);
      });
      await authenticateIdle(fixture.channel());
      const spare = pool.acquire("python");
      if (!spare) throw new Error("The spare was not acquired.");
      // A declined start op leaves the spare untouched; releasing it must
      // arm the next open without paying a second interpreter boot.
      pool.release("python", spare);
      const again = pool.acquire("python");
      expect(again?.host).toBe(spare.host);
      expect(spawned).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });

  it("kills a released spare from a retired generation", async () => {
    const fixture = poolFixture(),
      { channelsCreated, dependencies, pool } = fixture;
    try {
      pool.ensureSpare("python", dependencies);
      await vi.waitFor(() => {
        expect(channelsCreated).toHaveLength(1);
      });
      await authenticateIdle(fixture.channel());
      const spare = pool.acquire("python");
      if (!spare) throw new Error("The spare was not acquired.");
      // The user opted out while the caller held the host; re-pooling it
      // would resurrect a spare the clear was meant to remove.
      pool.clear();
      pool.release("python", spare);
      await vi.waitFor(() => {
        expect(spare.host.killed).toBe(true);
      });
      await expect(spare.control.ready).rejects.toMatchObject({
        reason: "aborted",
      });
      expect(pool.acquire("python")).toBeNull();
    } finally {
      fixture.cleanup();
    }
  });

  it.each(["construction", "readiness"])(
    "does not replenish an invalidated pool after terminal readiness (cleared before %s)",
    async (stage) => {
      const ready = Promise.withResolvers<ConPtyReadyEvent>(),
        control = fakeControl(ready.promise, vi.fn()),
        fixture = poolFixture({
          createControl: vi.fn().mockResolvedValue(control),
        }),
        { dependencies, pool, spawned } = fixture,
        generation = pool.generation,
        createSpare = vi.spyOn(dependencies, "createDeferredControl");
      try {
        if (stage === "construction") pool.clear();
        const pty = constructConPty(
          { ...dependencies, pool },
          stage === "construction"
            ? { conPtyPoolGeneration: generation }
            : undefined,
        );
        await vi.waitFor(() => {
          expect(spawned).toHaveLength(1);
        });
        const host = spawned[0];
        if (!host) throw new Error("Missing terminal host");
        const hostPid = liveHostPid(host);
        if (stage === "readiness") pool.clear();
        ready.resolve(readyEvent(hostPid, hostPid + 1));
        expect(await pty.shell).toBe(host);
        expect(host.killed).toBe(false);
        expect(createSpare).not.toHaveBeenCalled();
        expect(pool.acquire(process.execPath)).toBeNull();
      } finally {
        fixture.cleanup();
      }
    },
  );

  it("carries the ack sequence and reports resized acknowledgments", async () => {
    const channel = await newChannel(),
      client = newClient(channel.path),
      acked: unknown[] = [];
    channel.onResized = (event): void => {
      acked.push(event);
    };
    const reader = await authenticate(channel, client);
    await channel.resize(100, 40, 7);
    await expect(reader.next()).resolves.toBe(
      '{"columns":100,"op":"resize","rows":40,"seq":7}',
    );
    client.write('{"event":"resized","columns":100,"rows":40,"seq":7}\n');
    await vi.waitFor(() => {
      expect(acked).toEqual([
        { columns: 100, event: "resized", rows: 40, seq: 7 },
      ]);
    });
  });
});

function testHost(script = "setTimeout(() => {}, 10000)") {
  return childProcess.spawn(process.execPath, ["-e", script], {
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function liveHostPid(host: ReturnType<typeof testHost>): number {
  if (typeof host.pid !== "number" || host.pid <= 0)
    throw new Error("The test host did not expose a PID.");
  return host.pid;
}

function fakeControl(
  ready: Promise<ConPtyReadyEvent>,
  onKill: () => void,
): ConPtyControlChannel {
  return {
    armReadyDeadline: vi.fn(),
    dispose: vi.fn().mockResolvedValue(undefined),
    hello: Promise.resolve({
      childPid: 200,
      event: "hello",
      hostPid: 100,
      token: "token",
    }),
    kill: vi.fn(async () => {
      onKill();
    }),
    path: "test-control-pipe",
    ready,
    reportedExitCode: () => null,
    resize: vi.fn().mockResolvedValue(undefined),
    token: "token",
  };
}

function conPtyDependencies(
  control: ConPtyControlChannel,
  host: ReturnType<typeof testHost>,
): ConPtyPseudoterminalDependencies {
  return {
    createControl: async () => control,
    materializeSource: vi.fn().mockResolvedValue("test-host.py"),
    source: Promise.resolve("test host"),
    spawn: vi.fn().mockResolvedValue(host),
  };
}

/** The plugin members a ConPTY terminal reads, with `settings` on top. */
function conPtyContext(
  t = vi.fn((key: string) => key),
  settings: Readonly<Partial<Settings>> = {},
): TerminalPlugin {
  return {
    // The quit hook registers here; `quitContext()` below observes it.
    app: { workspace: { offref: vi.fn(), on: vi.fn(() => ({})) } },
    language: {
      onChangeLanguage: { listen: vi.fn(() => vi.fn()) },
      value: { t },
    },
    register: vi.fn(),
    settings: {
      value: {
        errorNoticeTimeout: 0,
        prewarmConPty: true,
        // Off unless a test turns it on: the host gets no console host.
        windowsTerminalConsoleHost: false,
        ...settings,
      },
    },
  } as unknown as TerminalPlugin;
}

function constructConPty(
  dependencies: ConPtyPseudoterminalDependencies,
  initialSize?: Readonly<{
    args?: readonly string[];
    columns?: number;
    cwd?: URL | string;
    rows?: number;
    environment?: readonly (readonly [string, string])[];
    executable?: string;
    conPtyPoolGeneration?: number;
    conPtyRuntimeUnavailable?: () => boolean;
  }>,
  t = vi.fn((key: string) => key),
  context = conPtyContext(t),
): ConPtyPseudoterminal {
  return new ConPtyPseudoterminal(
    context,
    {
      executable: "cmd.exe",
      ...initialSize,
      pythonExecutable: process.execPath,
    },
    dependencies,
  );
}

function observeConPtyRuntimeFailure(pty: ConPtyPseudoterminal) {
  const reportConPtyRuntimeFailure = vi.fn();
  pty.shell.catch(async (error: unknown) => {
    const exit = await pty.onExit.catch(() => null);
    if (conPtyFailureCondemnsRuntime(error, exit)) reportConPtyRuntimeFailure();
  });
  return reportConPtyRuntimeFailure;
}

describe("ConPTY ready transition", () => {
  interface NulLaunchProfile {
    readonly name: string;
    readonly profile: NonNullable<Parameters<typeof constructConPty>[1]>;
  }
  const nulLaunchProfiles: readonly NulLaunchProfile[] = [
    { name: "executable", profile: { executable: "cmd\0.exe" } },
    { name: "args", profile: { args: ["x\0y"] } },
    { name: "cwd", profile: { cwd: "C:\\x\0y" } },
    { name: "env key", profile: { environment: [["X\0Y", "value"]] } },
    { name: "env value", profile: { environment: [["FOO", "x\0y"]] } },
  ];

  it.each(nulLaunchProfiles)(
    "rejects a NUL in $name before cold spawn without condemning Python",
    async ({ profile }) => {
      vi.spyOn(environment, "applyEnv").mockResolvedValue(
        Object.fromEntries(profile.environment ?? []),
      );
      const control = fakeControl(new Promise(() => {}), vi.fn()),
        spawn = vi.fn(CONPTY_DEPENDENCIES.spawn),
        pty = constructConPty(
          {
            createControl: vi.fn().mockResolvedValue(control),
            materializeSource: vi.fn().mockResolvedValue("test-host.py"),
            source: Promise.resolve("test host"),
            spawn,
          },
          profile,
        ),
        reportFailure = observeConPtyRuntimeFailure(pty),
        error: unknown = await pty.shell.catch((error0: unknown) => error0);

      await expect(pty.onExit).rejects.toBe(error);
      expect(spawn).not.toHaveBeenCalled();
      expect(error).toBeInstanceOf(ConPtySetupError);
      expect(error).toMatchObject({ message: "errors.profile-launch-nul" });
      expect(control.dispose).toHaveBeenCalledOnce();
      expect(control.armReadyDeadline).not.toHaveBeenCalled();
      expect(conPtyFailureCondemnsRuntime(error, null)).toBe(false);
      expect(reportFailure).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["true", (): boolean => true, false],
    ["false", (): boolean => false, true],
    ["absent", undefined, true],
  ] as const)(
    "prewarms only when the breaker predicate is %s",
    async (_name, predicate, shouldPrewarm) => {
      const host = testHost(),
        hostPid = liveHostPid(host),
        ready = Object.freeze(readyEvent(hostPid, hostPid + 1)),
        pool = {
          acquire: vi.fn(() => null),
          dispose: vi.fn(),
          ensureSpare: vi.fn(),
        },
        dependencies = {
          ...conPtyDependencies(
            fakeControl(Promise.resolve(ready), () => host.kill()),
            host,
          ),
          pool: pool as unknown as ConPtyHostPool,
        },
        pty = constructConPty(dependencies, {
          conPtyRuntimeUnavailable: predicate,
        });

      await pty.shell;
      await Promise.resolve();
      expect(pool.ensureSpare).toHaveBeenCalledTimes(shouldPrewarm ? 1 : 0);
      await pty.kill();
      await pty.onExit;
    },
  );

  it("resolves the shell only against the live host's ready event", async () => {
    const host = testHost(),
      hostPid = liveHostPid(host),
      childPid = hostPid + 1,
      ready = Object.freeze(readyEvent(hostPid, childPid)),
      control = fakeControl(Promise.resolve(ready), () => host.kill()),
      dependencies = conPtyDependencies(control, host),
      pty = constructConPty(dependencies, {
        columns: 132,
        rows: 43,
      });

    const shell = await pty.shell;
    expect(shell).toBe(host);
    expect(dependencies.spawn).toHaveBeenCalledWith(
      process.execPath,
      [
        "-I",
        "-S",
        "-B",
        "test-host.py",
        "132",
        "43",
        "test-control-pipe",
        "--",
        "cmd.exe",
      ],
      expect.objectContaining({ env: expect.anything() as object }),
    );
    // The ready timeout starts with the host, not with the work before it.
    expect(control.armReadyDeadline).toHaveBeenCalledOnce();
    await pty.kill();
    await pty.onExit;
  });

  it("accepts readiness immediately followed by host exit", async () => {
    const host = testHost("process.stdin.once('data', () => process.exit(17))"),
      hostPid = liveHostPid(host),
      ready = Promise.withResolvers<ConPtyReadyEvent>(),
      control = fakeControl(ready.promise, () => host.kill());
    // Deliver accepted readiness before the PTY observes exit, in the same
    // event-loop turn. Its readiness continuation sees an already exited host.
    host.once("exit", () => {
      ready.resolve(readyEvent(hostPid, hostPid + 1));
    });
    const pty = constructConPty(conPtyDependencies(control, host));
    try {
      await pty.pipe(captureTerminal().terminal);
      host.stdin.write("exit");
      await expect(pty.shell).resolves.toBe(host);
      await expect(pty.onExit).resolves.toBe(17);
    } finally {
      host.kill();
      await pty.onExit;
    }
  });

  it.each([
    ["a path", (directory: string): URL | string => directory],
    [
      "a file URL",
      (directory: string): URL | string => pathToFileURL(directory),
    ],
  ])(
    "hands the host %s working directory as an argument, never to the spawn",
    async (_kind, cwdOf) => {
      const host = testHost(),
        hostPid = liveHostPid(host),
        ready = Object.freeze(readyEvent(hostPid, hostPid + 1)),
        control = fakeControl(Promise.resolve(ready), () => host.kill()),
        dependencies = conPtyDependencies(control, host),
        // Need not exist: a missing directory must reach the host, which
        // reports it as a shell-start failure instead of a broken runtime.
        directory = join(tmpdir(), `missing-${randomUUID()}`),
        pty = constructConPty(dependencies, { cwd: cwdOf(directory) });

      await pty.shell;
      const [, args, options] =
        vi.mocked(dependencies.spawn).mock.calls[0] ?? [];
      expect(args?.slice(-5)).toEqual([
        "test-control-pipe",
        "--cwd",
        directory,
        "--",
        "cmd.exe",
      ]);
      expect(Object.keys(options ?? {})).toEqual(["env"]);
      await pty.kill();
      await pty.onExit;
    },
  );

  it("omits the working directory argument when none is given", async () => {
    const host = testHost(),
      hostPid = liveHostPid(host),
      ready = Object.freeze(readyEvent(hostPid, hostPid + 1)),
      control = fakeControl(Promise.resolve(ready), () => host.kill()),
      dependencies = conPtyDependencies(control, host),
      pty = constructConPty(dependencies);

    await pty.shell;
    const [, args, options] = vi.mocked(dependencies.spawn).mock.calls[0] ?? [];
    expect(args).not.toContain("--cwd");
    expect(Object.keys(options ?? {})).toEqual(["env"]);
    await pty.kill();
    await pty.onExit;
  });

  it.each([
    "createControl",
    "source",
    "materializeSource",
    "applyEnv",
    "hostCwd",
  ])(
    "does not condemn the runtime when %s fails before spawn",
    async (step) => {
      const cause = new Error(`${step} failed`),
        control = fakeControl(new Promise(() => {}), vi.fn()),
        createControl = vi.fn().mockResolvedValue(control),
        materializeSource = vi.fn().mockResolvedValue("test-host.py"),
        spawn = vi.fn<ConPtyPseudoterminalDependencies["spawn"]>(),
        applyEnv = vi.spyOn(environment, "applyEnv").mockResolvedValue({}),
        cwd = pathToFileURL(tmpdir());
      if (step === "createControl") createControl.mockRejectedValue(cause);
      if (step === "materializeSource")
        materializeSource.mockRejectedValue(cause);
      if (step === "applyEnv") applyEnv.mockRejectedValue(cause);
      if (step === "hostCwd") {
        vi.spyOn(nodeUrl, "fileURLToPath").mockImplementationOnce(() => {
          throw cause;
        });
      }
      const pty = constructConPty(
          {
            createControl,
            materializeSource,
            source:
              step === "source"
                ? Promise.reject(cause)
                : Promise.resolve("host"),
            spawn,
          },
          { cwd },
        ),
        reportFailure = observeConPtyRuntimeFailure(pty),
        error: unknown = await pty.shell.catch((error0: unknown) => error0);

      await expect(pty.onExit).rejects.toBe(error);
      expect(spawn).not.toHaveBeenCalled();
      expect(control.dispose).toHaveBeenCalledTimes(
        step === "createControl" ? 0 : 1,
      );
      expect(control.armReadyDeadline).not.toHaveBeenCalled();
      expect(conPtyFailureCondemnsRuntime(error, null)).toBe(false);
      expect(error).toBeInstanceOf(ConPtySetupError);
      expect(error).toMatchObject({ cause, message: cause.message });
      expect(reportFailure).not.toHaveBeenCalled();
    },
  );

  it("never arms the deadline for a host that failed to spawn", async () => {
    const control = fakeControl(new Promise(() => {}), () => {}),
      dependencies: ConPtyPseudoterminalDependencies = {
        createControl: async () => control,
        materializeSource: vi.fn().mockResolvedValue("test-host.py"),
        source: Promise.resolve("test host"),
        spawn: vi.fn().mockRejectedValue(new Error("spawn ENOENT")),
      },
      pty = constructConPty(dependencies),
      reportFailure = observeConPtyRuntimeFailure(pty);

    await expect(pty.shell).rejects.toThrow("spawn ENOENT");
    await expect(pty.onExit).rejects.toThrow("spawn ENOENT");
    expect(reportFailure).toHaveBeenCalledOnce();
    expect(control.armReadyDeadline).not.toHaveBeenCalled();
    // The channel still goes away: its server must not outlive the attempt.
    expect(control.dispose).toHaveBeenCalledOnce();
  });

  it("starts a pooled spare instead of spawning", async () => {
    const host = testHost(),
      hostPid = liveHostPid(host),
      ready = Object.freeze(readyEvent(hostPid, hostPid + 1)),
      start = vi
        .fn<(op: ConPtyStartOp) => Promise<void>>()
        .mockResolvedValue(undefined),
      warmControl = {
        ...fakeControl(Promise.resolve(ready), () => host.kill()),
        start,
      },
      pool = {
        acquire: vi.fn(() => ({ control: warmControl, host })),
        dispose: vi.fn(),
        ensureSpare: vi.fn(),
      },
      dependencies = {
        ...conPtyDependencies(
          fakeControl(new Promise<never>(() => {}), () => {}),
          host,
        ),
        pool: pool as unknown as ConPtyHostPool,
      },
      pty = constructConPty(dependencies, {
        columns: 132,
        environment: [
          ["VALID", "A=B"],
          ["EMPTY_VALUE", ""],
        ],
        rows: 43,
      });

    const shell = await pty.shell;
    expect(shell).toBe(host);
    expect(pool.acquire).toHaveBeenCalledWith(process.execPath);
    expect(dependencies.spawn).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        columns: 132,
        command: ["cmd.exe"],
        cwd: null,
        op: "start",
        rows: 43,
      }),
    );
    expect(start.mock.calls[0]?.[0].env.VALID).toBe("A=B");
    expect(start.mock.calls[0]?.[0].env.EMPTY_VALUE).toBe("");
    await pty.kill();
    await pty.onExit;
  });

  it.each(["exit", "error", "close"] as const)(
    "cold-spawns when an acquired spare has a pre-hello %s",
    async (failure) => {
      let rejectHello: (error: ConPtyControlError) => void = () => {};
      const spareHost = testHost(
          "process.stdin.once('data', () => process.exit(0)); process.stdin.resume()",
        ),
        coldHost = testHost(
          "process.stdin.once('data', () => process.exit(23)); process.stdin.resume()",
        ),
        warmControl = {
          ...fakeControl(new Promise(() => {}), () => spareHost.kill()),
          hello: new Promise<Awaited<ConPtyControlChannel["hello"]>>(
            (_resolve, reject) => {
              rejectHello = reject;
            },
          ),
          start: vi.fn().mockResolvedValue(undefined),
        },
        coldControl = fakeControl(
          Promise.resolve(readyEvent(liveHostPid(coldHost))),
          () => coldHost.kill(),
        ),
        pool = {
          acquire: vi.fn(() => ({ control: warmControl, host: spareHost })),
          dispose: vi.fn(),
          ensureSpare: vi.fn(),
        },
        dependencies = {
          ...conPtyDependencies(coldControl, coldHost),
          pool: pool as unknown as ConPtyHostPool,
        },
        killSpare = vi.spyOn(spareHost, "kill"),
        pty = constructConPty(dependencies),
        reportConPtyRuntimeFailure = observeConPtyRuntimeFailure(pty);

      await vi.waitFor(() => {
        expect(warmControl.start).toHaveBeenCalledOnce();
      });
      if (failure === "exit") spareHost.stdin.write("exit");
      else rejectHello(new ConPtyControlError("disconnected", failure));
      expect(await pty.shell).toBe(coldHost);
      coldHost.stdin.write("exit");
      await expect(pty.onExit).resolves.toBe(23);
      expect(dependencies.spawn).toHaveBeenCalledOnce();
      expect(pool.acquire).toHaveBeenCalledOnce();
      expect(warmControl.dispose).toHaveBeenCalledOnce();
      expect(killSpare).toHaveBeenCalled();
      if (failure !== "exit") expect(spareHost.killed).toBe(true);
      expect(reportConPtyRuntimeFailure).not.toHaveBeenCalled();
    },
  );

  describe("warm startup failure ownership", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(environment, "applyEnv").mockResolvedValue({});
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // Emit native process results directly: macOS would truncate exit 9009.
    function controlledHost(pid: number) {
      const stdin = new PassThrough(),
        stdout = new PassThrough(),
        stderr = new PassThrough(),
        host = Object.assign(new childProcess.ChildProcess(), {
          pid,
          stdin,
          stdout,
          stderr,
          stdio: [stdin, stdout, stderr, null, null] satisfies ReturnType<
            typeof testHost
          >["stdio"],
        }),
        exit = (code: number): void => {
          Object.assign(host, { exitCode: code });
          host.emit("exit", code, null);
        };
      const kill = vi.spyOn(host, "kill").mockImplementation(() => {
        Object.assign(host, { signalCode: "SIGTERM" });
        host.emit("exit", null, "SIGTERM");
        return true;
      });
      return { exit, host, kill };
    }

    async function pendingControl() {
      const server = createServer();
      // Only process/control ordering matters here; no OS listener is needed.
      vi.spyOn(server, "listen").mockImplementation(() => {
        server.emit("listening");
        return server;
      });
      return WindowsNamedPipeControlChannel.create({
        createServer: vi.fn(() => server),
        deferred: true,
        pipePath: vi.fn(() => "test-control-pipe"),
        randomUUID,
      });
    }

    interface StartupFixtureOptions {
      readonly profile?: Parameters<typeof constructConPty>[1];
      readonly coldControl?: ConPtyControlChannel;
      readonly sourceFile?: Promise<string>;
    }
    async function fixture(options: StartupFixtureOptions = {}) {
      const control = await pendingControl(),
        hello = Promise.withResolvers<Awaited<ConPtyControlChannel["hello"]>>(),
        startResult = Promise.withResolvers<undefined>(),
        start = vi.spyOn(control, "start").mockReturnValue(startResult.promise),
        dispose = vi.spyOn(control, "dispose"),
        warm = controlledHost(100),
        cold = controlledHost(200),
        pool = new ConPtyHostPool(),
        ensureSpare = vi
          .spyOn(pool, "ensureSpare")
          .mockImplementation(() => {}),
        dependencies = {
          ...conPtyDependencies(
            options.coldControl ??
              fakeControl(Promise.resolve(readyEvent(200)), () =>
                cold.host.kill(),
              ),
            cold.host,
          ),
          pool,
        };
      if (options.sourceFile) {
        vi.mocked(dependencies.materializeSource).mockReturnValue(
          options.sourceFile,
        );
      }
      Object.assign(control, { hello: hello.promise });
      hello.promise.catch(() => {});
      vi.spyOn(pool, "acquire").mockReturnValue({
        control,
        generation: 0,
        host: warm.host,
      });
      const release = vi.spyOn(pool, "release").mockImplementation(() => {}),
        pty = constructConPty(dependencies, options.profile);
      await vi.advanceTimersByTimeAsync(0);
      return {
        cold,
        dependencies,
        dispose,
        ensureSpare,
        hello,
        pty,
        release,
        start,
        startResult,
        warm,
        cleanup: async (): Promise<void> => {
          await pty.kill().catch(() => {});
          await control.dispose();
          warm.host.kill();
          cold.host.kill();
        },
      };
    }

    it.each(nulLaunchProfiles)(
      "declines a NUL in $name before sending a warm start",
      async ({ profile }) => {
        vi.mocked(environment.applyEnv).mockResolvedValue(
          Object.fromEntries(profile.environment ?? []),
        );
        const f = await fixture({ profile });
        try {
          expect(f.start).not.toHaveBeenCalled();
          expect(f.release).toHaveBeenCalledExactlyOnceWith(
            process.execPath,
            expect.objectContaining({ host: f.warm.host }),
          );
          await expect(f.pty.shell).rejects.toBeInstanceOf(ConPtySetupError);
          expect(f.dependencies.spawn).not.toHaveBeenCalled();
          expect(f.warm.kill).not.toHaveBeenCalled();
          expect(f.dispose).not.toHaveBeenCalled();
        } finally {
          await f.cleanup();
        }
      },
    );

    it.each(["dead spare", "declined warm start"])(
      "does not spawn after closing during cold preparation for a %s",
      async (path) => {
        const coldControl = await pendingControl(),
          dispose = vi.spyOn(coldControl, "dispose"),
          sourceFile = Promise.withResolvers<string>();
        if (path === "declined warm start") {
          vi.mocked(environment.applyEnv).mockResolvedValue({ "": "" });
        }
        const f = await fixture({
            coldControl,
            sourceFile: sourceFile.promise,
          }),
          reportFailure = observeConPtyRuntimeFailure(f.pty);
        try {
          if (path === "dead spare") {
            f.startResult.resolve(undefined);
            await vi.advanceTimersByTimeAsync(0);
            f.warm.exit(250);
            await vi.advanceTimersByTimeAsync(0);
          }
          expect(f.dependencies.materializeSource).toHaveBeenCalledOnce();
          expect(f.dependencies.spawn).not.toHaveBeenCalled();
          const killing = f.pty.kill(),
            killed = expect(killing).resolves.toBeUndefined();
          sourceFile.resolve("test-host.py");
          await killed;
          await expect(f.pty.shell).rejects.toMatchObject({
            reason: "aborted",
          });
          await expect(f.pty.onExit).rejects.toMatchObject({
            reason: "aborted",
          });
          expect(f.dependencies.spawn).not.toHaveBeenCalled();
          expect(dispose).toHaveBeenCalledOnce();
          expect(reportFailure).not.toHaveBeenCalled();
        } finally {
          sourceFile.resolve("test-host.py");
          await f.cleanup();
          await coldControl.dispose();
        }
      },
    );

    it.each(
      [251, 9009].flatMap((code) =>
        ["exit", "disconnect", "start-write"].map((failure) => ({
          code,
          failure,
        })),
      ),
    )(
      "keeps warm exit $code after pre-hello $failure",
      async ({ code, failure }) => {
        const f = await fixture();
        try {
          if (failure === "start-write") {
            f.startResult.reject(new Error("start write failed"));
          } else {
            f.startResult.resolve(undefined);
          }
          await vi.advanceTimersByTimeAsync(0);
          if (failure === "disconnect") {
            f.hello.reject(new ConPtyControlError("disconnected"));
          }
          if (failure !== "exit") {
            await vi.advanceTimersByTimeAsync(
              TERMINAL_CONPTY_HOST_EXIT_WAIT * 1000 - 1,
            );
            expect(f.dependencies.spawn).not.toHaveBeenCalled();
            expect(f.warm.kill).not.toHaveBeenCalled();
          }
          f.warm.exit(code);
          await vi.advanceTimersByTimeAsync(0);
          expect(f.dependencies.spawn).not.toHaveBeenCalled();
          await expect(f.pty.onExit).resolves.toBe(code);
          await expect(f.pty.shell).rejects.toBeInstanceOf(Error);
          expect(f.ensureSpare).not.toHaveBeenCalled();
          expect(f.warm.kill).not.toHaveBeenCalled();
          await f.pty.kill();
          await f.pty.kill();
          expect(f.dispose).toHaveBeenCalledOnce();
        } finally {
          await f.cleanup();
        }
      },
    );

    it.each(["another exit code", "no exit code", "failed start write"])(
      "allows one cold attempt for a dead spare with %s",
      async (failure) => {
        const f = await fixture();
        try {
          if (failure === "failed start write") {
            f.startResult.reject(new Error("start write failed"));
          } else {
            f.startResult.resolve(undefined);
          }
          await vi.advanceTimersByTimeAsync(0);
          if (failure === "another exit code") {
            f.warm.exit(250);
            await vi.advanceTimersByTimeAsync(0);
          } else {
            if (failure === "no exit code") {
              f.hello.reject(new ConPtyControlError("disconnected"));
            }
            await vi.advanceTimersByTimeAsync(
              TERMINAL_CONPTY_HOST_EXIT_WAIT * 1000 - 1,
            );
            expect(f.dependencies.spawn).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
          }
          await expect(f.pty.shell).resolves.toBe(f.cold.host);
          expect(f.dependencies.spawn).toHaveBeenCalledOnce();
          expect(f.dispose).toHaveBeenCalledOnce();
          f.cold.exit(23);
          await expect(f.pty.onExit).resolves.toBe(23);
        } finally {
          await f.cleanup();
        }
      },
    );

    it("lets closing win during the pre-hello exit wait", async () => {
      const f = await fixture();
      try {
        f.startResult.resolve(undefined);
        await vi.advanceTimersByTimeAsync(0);
        f.hello.reject(new ConPtyControlError("disconnected"));
        await vi.advanceTimersByTimeAsync(100);
        expect(f.dependencies.spawn).not.toHaveBeenCalled();
        await f.pty.kill();
        await f.pty.kill();
        await vi.advanceTimersByTimeAsync(
          TERMINAL_CONPTY_HOST_EXIT_WAIT * 1000,
        );
        await expect(f.pty.shell).rejects.toMatchObject({ reason: "aborted" });
        await expect(f.pty.onExit).rejects.toMatchObject({ reason: "aborted" });
        expect(f.dependencies.spawn).not.toHaveBeenCalled();
        expect(f.ensureSpare).not.toHaveBeenCalled();
        expect(f.dispose).toHaveBeenCalledOnce();
      } finally {
        await f.cleanup();
      }
    });
  });

  it("reports a warm session failure after hello", async () => {
    let rejectReady: (error: ConPtyControlError) => void = () => {};
    const host = testHost(),
      warmControl = {
        ...fakeControl(
          new Promise<ConPtyReadyEvent>((_resolve, reject) => {
            rejectReady = reject;
          }),
          () => host.kill(),
        ),
        start: vi.fn().mockResolvedValue(undefined),
      },
      pool = {
        acquire: vi.fn(() => ({ control: warmControl, host })),
        dispose: vi.fn(),
        ensureSpare: vi.fn(),
      },
      dependencies = {
        ...conPtyDependencies(warmControl, host),
        pool: pool as unknown as ConPtyHostPool,
      },
      pty = constructConPty(dependencies),
      reportConPtyRuntimeFailure = observeConPtyRuntimeFailure(pty);

    await vi.waitFor(() => {
      expect(warmControl.start).toHaveBeenCalledOnce();
    });
    await warmControl.hello;
    rejectReady(new ConPtyControlError("disconnected"));
    await expect(pty.shell).rejects.toMatchObject({ reason: "disconnected" });
    await pty.onExit;
    await vi.waitFor(() => {
      expect(reportConPtyRuntimeFailure).toHaveBeenCalledOnce();
    });
    expect(dependencies.spawn).not.toHaveBeenCalled();
  });

  it("reports one cold failure after a discarded spare", async () => {
    let rejectHello: (error: ConPtyControlError) => void = () => {},
      rejectReady: (error: ConPtyControlError) => void = () => {};
    const spareHost = testHost(),
      coldHost = testHost(),
      warmControl = {
        ...fakeControl(new Promise(() => {}), () => spareHost.kill()),
        hello: new Promise<Awaited<ConPtyControlChannel["hello"]>>(
          (_resolve, reject) => {
            rejectHello = reject;
          },
        ),
        start: vi.fn().mockResolvedValue(undefined),
      },
      coldControl = fakeControl(
        new Promise<ConPtyReadyEvent>((_resolve, reject) => {
          rejectReady = reject;
        }),
        () => coldHost.kill(),
      ),
      pool = {
        acquire: vi.fn(() => ({ control: warmControl, host: spareHost })),
        dispose: vi.fn(),
        ensureSpare: vi.fn(),
      },
      dependencies = {
        ...conPtyDependencies(coldControl, coldHost),
        pool: pool as unknown as ConPtyHostPool,
      },
      pty = constructConPty(dependencies),
      reportConPtyRuntimeFailure = observeConPtyRuntimeFailure(pty);

    await vi.waitFor(() => {
      expect(warmControl.start).toHaveBeenCalledOnce();
    });
    rejectHello(new ConPtyControlError("disconnected"));
    await vi.waitFor(() => {
      expect(dependencies.spawn).toHaveBeenCalledOnce();
    });
    rejectReady(new ConPtyControlError("disconnected"));
    await expect(pty.shell).rejects.toMatchObject({ reason: "disconnected" });
    await pty.onExit;
    await vi.waitFor(() => {
      expect(reportConPtyRuntimeFailure).toHaveBeenCalledOnce();
    });
    expect(pool.acquire).toHaveBeenCalledOnce();
    expect(warmControl.dispose).toHaveBeenCalledOnce();
    expect(coldControl.dispose).toHaveBeenCalledOnce();
  });

  it("does not cold-spawn when the terminal closes before a warm hello", async () => {
    const host = testHost(),
      control = {
        ...fakeControl(new Promise(() => {}), () => host.kill()),
        hello: new Promise<Awaited<ConPtyControlChannel["hello"]>>(() => {}),
        start: vi.fn().mockResolvedValue(undefined),
      },
      pool = {
        acquire: vi.fn(() => ({ control, host })),
        dispose: vi.fn(),
        ensureSpare: vi.fn(),
      },
      dependencies = {
        ...conPtyDependencies(control, host),
        pool: pool as unknown as ConPtyHostPool,
      },
      pty = constructConPty(dependencies),
      shellFailure = expect(pty.shell).rejects.toMatchObject({
        reason: "aborted",
      });

    await vi.waitFor(() => {
      expect(control.start).toHaveBeenCalledOnce();
    });
    await pty.kill();
    await shellFailure;
    await expect(pty.onExit).rejects.toMatchObject({ reason: "aborted" });
    expect(dependencies.spawn).not.toHaveBeenCalled();
  });

  it("aborts when closing interrupts disposal of a failed pre-hello spare", async () => {
    let rejectHello: (error: ConPtyControlError) => void = () => {},
      rejectReady: (error: ConPtyControlError) => void = () => {},
      finishDisposal = (): void => {};
    const host = testHost(),
      disposal = new Promise<void>((resolve) => {
        finishDisposal = resolve;
      }),
      control = {
        ...fakeControl(
          new Promise<ConPtyReadyEvent>((_resolve, reject) => {
            rejectReady = reject;
          }),
          () => host.kill(),
        ),
        dispose: vi.fn(() => {
          rejectReady(new ConPtyControlError("aborted"));
          return disposal;
        }),
        hello: new Promise<Awaited<ConPtyControlChannel["hello"]>>(
          (_resolve, reject) => {
            rejectHello = reject;
          },
        ),
        start: vi.fn().mockResolvedValue(undefined),
      },
      pool = {
        acquire: vi.fn(() => ({ control, host })),
        dispose: vi.fn(),
        ensureSpare: vi.fn(),
      },
      dependencies = {
        ...conPtyDependencies(control, host),
        pool: pool as unknown as ConPtyHostPool,
      },
      pty = constructConPty(dependencies),
      reportConPtyRuntimeFailure = observeConPtyRuntimeFailure(pty),
      shellFailure = expect(pty.shell).rejects.toMatchObject({
        reason: "aborted",
      });

    await vi.waitFor(() => {
      expect(control.start).toHaveBeenCalledOnce();
    });
    rejectHello(new ConPtyControlError("disconnected"));
    await vi.waitFor(() => {
      expect(control.dispose).toHaveBeenCalledOnce();
    });
    const killing = pty.kill();
    finishDisposal();
    await killing;
    await shellFailure;
    await pty.onExit.catch(() => null);
    expect(dependencies.spawn).not.toHaveBeenCalled();
    expect(control.dispose).toHaveBeenCalledOnce();
    expect(host.killed).toBe(true);
    expect(reportConPtyRuntimeFailure).not.toHaveBeenCalled();
  });

  it("kills a spare while warm start is pending and aborts its cold fallback", async () => {
    let rejectStart: (error: Error) => void = () => {};
    const host = testHost(),
      control = {
        ...fakeControl(new Promise(() => {}), () => host.kill()),
        start: vi.fn(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectStart = reject;
            }),
        ),
      },
      pool = {
        acquire: vi.fn(() => ({ control, host })),
        dispose: vi.fn(),
        ensureSpare: vi.fn(),
      },
      dependencies = {
        ...conPtyDependencies(control, host),
        pool: pool as unknown as ConPtyHostPool,
      },
      pty = constructConPty(dependencies),
      shellFailure = expect(pty.shell).rejects.toMatchObject({
        reason: "aborted",
      });

    await vi.waitFor(() => {
      expect(control.start).toHaveBeenCalledOnce();
    });
    await pty.kill();
    expect(host.killed).toBe(true);
    rejectStart(new Error("start failed after close"));
    await shellFailure;
    await pty.onExit.catch(() => null);
    expect(control.dispose).toHaveBeenCalledOnce();
    expect(dependencies.spawn).not.toHaveBeenCalled();
  });

  interface InvalidWarmProfile {
    readonly name: string;
    readonly executable: string;
    readonly environment: readonly (readonly [string, string])[];
  }
  it.each<InvalidWarmProfile>([
    {
      name: "an env key containing =",
      executable: "cmd.exe",
      environment: [["A=B", "1"]],
    },
    { name: "an empty executable", executable: "", environment: [] },
  ])("declines $name before sending a warm start", async (profile) => {
    const server = createServer();
    // Admission needs a channel with pending hello/ready, not an OS listener.
    vi.spyOn(server, "listen").mockImplementation(() => {
      server.emit("listening");
      return server;
    });
    const warmControl = await WindowsNamedPipeControlChannel.create({
        createServer: vi.fn(() => server),
        deferred: true,
        pipePath: vi.fn(() => "test-control-pipe"),
        randomUUID,
      }),
      spareHost = testHost(),
      coldHost = testHost(),
      ready = readyEvent(liveHostPid(coldHost), liveHostPid(coldHost) + 1),
      pool = new ConPtyHostPool(),
      spare = { control: warmControl, generation: 0, host: spareHost },
      start = vi.spyOn(warmControl, "start").mockResolvedValue(undefined),
      dispose = vi.spyOn(warmControl, "dispose"),
      release = vi.spyOn(pool, "release").mockImplementation(() => {}),
      dependencies = {
        ...conPtyDependencies(
          fakeControl(Promise.resolve(ready), () => coldHost.kill()),
          coldHost,
        ),
        pool,
      };
    vi.spyOn(pool, "acquire").mockReturnValue(spare);
    vi.spyOn(pool, "ensureSpare").mockImplementation(() => {});
    const pty = constructConPty(dependencies, profile);
    try {
      // Poll for at most one second; the warm readiness deadline is ten.
      // Its hello/ready stay pending, so waiting for either cannot pass.
      await vi.waitFor(
        () => {
          expect(dependencies.spawn).toHaveBeenCalledOnce();
        },
        { timeout: 1000 },
      );
      await expect(pty.shell).resolves.toBe(coldHost);
      expect(start).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledExactlyOnceWith(process.execPath, spare);
      expect(dispose).not.toHaveBeenCalled();
      expect(spareHost.killed).toBe(false);
      const coldSpawn = vi.mocked(dependencies.spawn).mock.calls[0];
      expect(coldSpawn?.[1]).toEqual(
        expect.arrayContaining(["--", profile.executable]),
      );
      for (const [key, value] of profile.environment) {
        expect(coldSpawn?.[2].env[key]).toBe(value);
      }
    } finally {
      await pty.kill();
      spareHost.kill();
      coldHost.kill();
      await warmControl.dispose();
      await pty.onExit.catch(() => null);
    }
  });

  describe.each(["x", "字"])(
    "49,152-byte start admission (%s)",
    (character) => {
      it.each([49_151, 49_152, 49_153])(
        "admits only bounded %i-byte operations",
        async (bytes) => {
          const empty: ConPtyStartOp = {
              columns: 120,
              rows: 30,
              op: "start",
              command: ["cmd.exe"],
              cwd: null,
              env: { PAD: "" },
            },
            available = bytes - Buffer.byteLength(encodeConPtyOp(empty)),
            width = Buffer.byteLength(character),
            env = {
              PAD:
                character.repeat(Math.floor(available / width)) +
                "x".repeat(available % width),
            },
            expected = { ...empty, env };
          expect(Buffer.byteLength(encodeConPtyOp(expected))).toBe(bytes);
          vi.spyOn(environment, "applyEnv").mockResolvedValue(env);
          const server = createServer();
          // Only admission is under test; the pending real channel never listens.
          vi.spyOn(server, "listen").mockImplementation(() => {
            server.emit("listening");
            return server;
          });
          const warmControl = await WindowsNamedPipeControlChannel.create({
              createServer: vi.fn(() => server),
              deferred: true,
              randomUUID,
            }),
            spareHost = testHost(),
            coldHost = testHost(),
            pool = new ConPtyHostPool(),
            spare = { control: warmControl, generation: 0, host: spareHost },
            start = vi.spyOn(warmControl, "start").mockResolvedValue(undefined),
            release = vi.spyOn(pool, "release"),
            dependencies = {
              ...conPtyDependencies(
                fakeControl(
                  Promise.resolve(
                    readyEvent(
                      liveHostPid(coldHost),
                      liveHostPid(coldHost) + 1,
                    ),
                  ),
                  () => coldHost.kill(),
                ),
                coldHost,
              ),
              pool,
            };
          vi.spyOn(pool, "acquire").mockReturnValue(spare);
          const pty = constructConPty(dependencies);
          try {
            if (bytes <= 49_152) {
              await vi.waitFor(() => {
                expect(start).toHaveBeenCalledExactlyOnceWith(expected);
              });
              expect(dependencies.spawn).not.toHaveBeenCalled();
              expect(release).not.toHaveBeenCalled();
            } else {
              await pty.shell;
              expect(start).not.toHaveBeenCalled();
              expect(dependencies.spawn).toHaveBeenCalledOnce();
              expect(release).toHaveBeenCalledExactlyOnceWith(
                process.execPath,
                spare,
              );
              expect(spareHost.killed).toBe(false);
            }
          } finally {
            await pty.kill();
            pool.dispose();
            spareHost.kill();
            coldHost.kill();
            await warmControl.dispose();
            await pty.onExit.catch(() => null);
          }
        },
      );
    },
  );

  it("rejects a ready event for a different host process", async () => {
    const host = testHost(),
      ready = Object.freeze(readyEvent(liveHostPid(host) + 1)),
      control = fakeControl(Promise.resolve(ready), () => host.kill()),
      pty = constructConPty(conPtyDependencies(control, host));

    await expect(pty.shell).rejects.toMatchObject({ reason: "protocol" });
    await pty.onExit;
    expect(control.dispose).toHaveBeenCalledOnce();
  });

  it("pipes ConPTY output to the terminal and disposes the input listener", async () => {
    const host = testHost(),
      ready = Object.freeze(
        readyEvent(liveHostPid(host), liveHostPid(host) + 1),
      ),
      control = fakeControl(Promise.resolve(ready), () => host.kill()),
      dataListeners: ((data: string) => unknown)[] = [],
      disposeInput = vi.fn(),
      writeOutput = vi.fn((_data: Buffer | string, callback?: () => void) => {
        callback?.();
      }),
      terminal = {
        element: document.createElement("div"),
        loadAddon: vi.fn(),
        onData: vi.fn((listener: (data: string) => unknown) => {
          dataListeners.push(listener);
          return { dispose: disposeInput };
        }),
        rows: 24,
        write: writeOutput,
      } as unknown as Terminal,
      pty = constructConPty(conPtyDependencies(control, host));

    await pty.pipe(terminal);
    const output = Buffer.from("conpty-output");
    host.stdout.emit("data", output);
    await Promise.resolve();
    expect(writeOutput).toHaveBeenCalledWith(output, expect.any(Function));

    const writeInput = dataListeners[0];
    if (!writeInput) throw new Error("The terminal input listener is missing.");
    await writeInput("conpty-input");

    await pty.kill();
    await pty.onExit;
    expect(disposeInput).toHaveBeenCalledOnce();
  });

  it("fails closed when readiness times out", async () => {
    let rejectReady: (reason?: unknown) => void = () => {};
    const readiness = new Promise<ConPtyReadyEvent>((_resolve, reject) => {
        rejectReady = reject;
      }),
      host = testHost(),
      control = fakeControl(readiness, () => host.kill()),
      pty = constructConPty(conPtyDependencies(control, host));

    rejectReady(new ConPtyControlError("timeout"));
    await expect(pty.shell).rejects.toMatchObject({ reason: "timeout" });
    await pty.onExit;
    expect(control.dispose).toHaveBeenCalledOnce();
  });

  it("rejects a host that exits before the ready message", async () => {
    const host = testHost("process.exit(17)"),
      control = fakeControl(new Promise(() => {}), () => host.kill()),
      pty = constructConPty(conPtyDependencies(control, host));

    await expect(pty.shell).rejects.toThrow(
      "errors.conpty-host-exited-before-ready",
    );
    await expect(pty.onExit).resolves.toBe(17);
    expect(control.dispose).toHaveBeenCalledOnce();
  });

  it("kills a live host without waiting for readiness", async () => {
    const host = testHost(),
      control = fakeControl(new Promise(() => {}), () => host.kill()),
      dependencies = conPtyDependencies(control, host),
      pty = constructConPty(dependencies),
      shellFailure = expect(pty.shell).rejects.toThrow(
        "errors.conpty-host-exited-before-ready",
      );

    await vi.waitFor(() => {
      expect(dependencies.spawn).toHaveBeenCalledOnce();
    });
    await pty.kill();
    await pty.onExit;
    await shellFailure;
    expect(control.kill).not.toHaveBeenCalled();
    expect(control.dispose).toHaveBeenCalledOnce();
  });

  it("shows no error notice when the user closes during boot", async () => {
    let abort = (): void => {};
    const host = testHost(),
      // Mirror the real channel: disposal rejects `ready` as an abort.
      ready = new Promise<ConPtyReadyEvent>((_resolve, reject) => {
        abort = (): void => {
          reject(new ConPtyControlError("aborted", "user closed the pane"));
        };
      }),
      control = {
        ...fakeControl(ready, () => host.kill()),
        dispose: vi.fn(async () => {
          abort();
        }),
      },
      t = vi.fn((key: string) => key),
      dependencies = conPtyDependencies(control, host),
      pty = constructConPty(dependencies, void 0, t),
      shellFailure = expect(pty.shell).rejects.toMatchObject({
        reason: "aborted",
      });

    await vi.waitFor(() => {
      expect(dependencies.spawn).toHaveBeenCalledOnce();
    });
    await pty.kill();
    await shellFailure;
    await pty.onExit;
    expect(t).not.toHaveBeenCalledWith("errors.conpty-control-unauthenticated");
    expect(t).not.toHaveBeenCalledWith("errors.conpty-readiness-timeout");
  });
});

describe("ConPTY console host", () => {
  const WT_PATH = "C:\\WT\\OpenConsole.exe",
    OPENCONSOLE: ConPtyConsoleHost = {
      detail: null,
      engine: "openconsole",
      fallback: null,
      path: WT_PATH,
    };

  /** Opens a cold terminal whose host reports `consoleHost` when ready. */
  async function openReporting(
    consoleHost: ConPtyConsoleHost,
    context: TerminalPlugin,
  ): Promise<ConPtyPseudoterminal> {
    const host = testHost(),
      hostPid = liveHostPid(host),
      control = fakeControl(
        Promise.resolve(readyEvent(hostPid, hostPid + 1, consoleHost)),
        () => host.kill(),
      ),
      pty = constructConPty(
        conPtyDependencies(control, host),
        void 0,
        void 0,
        context,
      );
    await pty.shell;
    return pty;
  }

  async function close(pty: ConPtyPseudoterminal): Promise<void> {
    await pty.kill();
    await pty.onExit;
  }

  /** The setting that turns the Windows Terminal console host on. */
  const ON = { windowsTerminalConsoleHost: true } as const;

  it.each<readonly [unknown, string | null]>([
    [{}, "auto"],
    [{ windowsTerminalConsoleHost: false }, null],
    [{ windowsTerminalConsoleHost: true }, "auto"],
    [{ windowsTerminalConsoleHost: "false" }, "auto"],
  ])(
    "asks a host with the stored settings %j for the console host %j",
    (stored, spec) => {
      expect(conPtyConsoleHostSpec(Settings.fix(stored).value)).toBe(spec);
    },
  );

  /*
   * One scenario, a cold open that refills the pool and a prewarmed open,
   * with the setting off and on. Off sends the host exactly what releases
   * before the setting sent.
   */
  describe.each([
    { setting: "off", spec: null, windowsTerminalConsoleHost: false },
    { ...ON, setting: "on", spec: "auto" },
  ] as const)(
    "with the Windows Terminal console host setting $setting",
    ({ spec, windowsTerminalConsoleHost }) => {
      const consoleHostArgs: readonly string[] =
          spec === null ? [] : ["--console-host", spec],
        // A host that is asked for nothing reports the built-in console host.
        report = spec === null ? SYSTEM_CONSOLE_HOST : OPENCONSOLE,
        logged = spec === null ? [] : [["ConPTY console host", report]];

      /** Records what is logged about the console host. */
      function consoleHostLog(): () => readonly unknown[] {
        const info = vi
            .spyOn(self.console, "info")
            .mockImplementation(() => {}),
          debug = vi.spyOn(self.console, "debug").mockImplementation(() => {});
        return () =>
          [...info.mock.calls, ...debug.mock.calls].filter(
            ([label]) => label === "ConPTY console host",
          );
      }

      it("a cold open and the spare it boots get the stable arguments, and the console host when on", async () => {
        const server = createServer();
        // Only the spare's arguments are under test: nothing connects.
        vi.spyOn(server, "listen").mockImplementation(() => {
          server.emit("listening");
          return server;
        });
        const host = testHost(),
          spareHost = testHost(),
          hostPid = liveHostPid(host),
          control = fakeControl(
            Promise.resolve(readyEvent(hostPid, hostPid + 1, report)),
            () => host.kill(),
          ),
          pool = new ConPtyHostPool(),
          spawn = vi
            .fn<ConPtyPseudoterminalDependencies["spawn"]>()
            .mockResolvedValueOnce(host)
            .mockResolvedValueOnce(spareHost),
          dependencies: ConPtyPseudoterminalDependencies = {
            ...conPtyDependencies(control, host),
            createDeferredControl: async () =>
              WindowsNamedPipeControlChannel.create({
                createServer: () => server,
                deferred: true,
                randomUUID,
              }),
            pool,
            spawn,
          },
          log = consoleHostLog(),
          pty = constructConPty(
            dependencies,
            { cwd: "C:\\work" },
            void 0,
            conPtyContext(void 0, { windowsTerminalConsoleHost }),
          );
        try {
          await pty.shell;
          expect(spawn.mock.calls[0]?.[1].slice(6)).toEqual([
            "test-control-pipe",
            "--cwd",
            "C:\\work",
            ...consoleHostArgs,
            "--",
            "cmd.exe",
          ]);
          // The pool refills once the terminal is ready.
          await vi.waitFor(() => {
            expect(spawn).toHaveBeenCalledTimes(2);
          });
          const [executable, spareArgs] = spawn.mock.calls[1] ?? [];
          expect(executable).toBe(process.execPath);
          expect(spareArgs).toEqual([
            "-I",
            "-S",
            "-B",
            "test-host.py",
            "--defer-session",
            expect.any(String),
            ...consoleHostArgs,
          ]);
          expect(log()).toEqual(logged);
        } finally {
          pool.dispose();
          spareHost.kill();
          await close(pty);
        }
      });

      it("a prewarmed open sends the stable start op, and the console host when on", async () => {
        const host = testHost(),
          hostPid = liveHostPid(host),
          start = vi
            .fn<(op: ConPtyStartOp) => Promise<void>>()
            .mockResolvedValue(undefined),
          warmControl = {
            ...fakeControl(
              Promise.resolve(readyEvent(hostPid, hostPid + 1, report)),
              () => host.kill(),
            ),
            start,
          },
          ensureSpare = vi.fn<ConPtyHostPool["ensureSpare"]>(),
          pool = {
            acquire: vi.fn(() => ({ control: warmControl, host })),
            dispose: vi.fn(),
            ensureSpare,
          },
          dependencies = {
            ...conPtyDependencies(
              fakeControl(new Promise<never>(() => {}), () => {}),
              host,
            ),
            pool: pool as unknown as ConPtyHostPool,
          },
          log = consoleHostLog(),
          pty = constructConPty(
            dependencies,
            void 0,
            void 0,
            conPtyContext(void 0, { windowsTerminalConsoleHost }),
          );
        try {
          await pty.shell;
          expect(dependencies.spawn).not.toHaveBeenCalled();
          const op = start.mock.calls[0]?.[0];
          // The key is absent while off, not `undefined`.
          expect(Object.keys(op ?? {}).sort()).toEqual([
            "columns",
            "command",
            ...(spec === null ? [] : ["consoleHost"]),
            "cwd",
            "env",
            "op",
            "rows",
          ]);
          expect(op?.consoleHost).toBe(spec ?? undefined);
          // The refill passes the same hint on to the next spare.
          await vi.waitFor(() => {
            expect(ensureSpare).toHaveBeenCalledExactlyOnceWith(
              process.execPath,
              dependencies,
              spec,
            );
          });
          expect(log()).toEqual(logged);
        } finally {
          await close(pty);
        }
      });
    },
  );

  it("exposes the report and logs it once at info level", async () => {
    const info = vi.spyOn(self.console, "info").mockImplementation(() => {}),
      debug = vi.spyOn(self.console, "debug").mockImplementation(() => {}),
      pty = await openReporting(OPENCONSOLE, conPtyContext(void 0, ON));
    try {
      await expect(pty.consoleHost).resolves.toEqual(OPENCONSOLE);
      expect(info).toHaveBeenCalledExactlyOnceWith(
        "ConPTY console host",
        OPENCONSOLE,
      );
      expect(debug).not.toHaveBeenCalledWith(
        "ConPTY console host",
        expect.anything(),
      );
    } finally {
      await close(pty);
    }
  });

  it.each(["not-found", "exited"] as const)(
    "logs the fallback %s only at debug level",
    async (fallback) => {
      const report: ConPtyConsoleHost = {
          detail: null,
          engine: "conhost",
          fallback,
          path: null,
        },
        info = vi.spyOn(self.console, "info").mockImplementation(() => {}),
        debug = vi.spyOn(self.console, "debug").mockImplementation(() => {}),
        pty = await openReporting(report, conPtyContext(void 0, ON));
      try {
        await expect(pty.consoleHost).resolves.toEqual(report);
        expect(info).not.toHaveBeenCalled();
        expect(debug).toHaveBeenCalledWith("ConPTY console host", report);
      } finally {
        await close(pty);
      }
    },
  );
});

describe("ConPTY source materialization", () => {
  it.each(["EPERM", "EACCES", "EBUSY"])(
    "retries a transient %s rename failure",
    async (code) => {
      const source = `# retry-source ${randomUUID()}`,
        rename = vi
          .spyOn(fsPromises, "rename")
          .mockRejectedValueOnce(
            Object.assign(new Error("temporarily locked"), { code }),
          );
      try {
        const target = await CONPTY_DEPENDENCIES.materializeSource(source);
        expect(rename).toHaveBeenCalledTimes(2);
        await expect(readFile(target, "utf8")).resolves.toBe(source);
      } finally {
        for (const [staging, target] of rename.mock.calls) {
          await rm(staging, { force: true });
          await rm(target, { force: true });
        }
      }
    },
  );

  it.each(["EPERM", "EACCES", "EBUSY", "EIO"])(
    "bounds a persistent %s rename failure and allows the next open to retry",
    async (code) => {
      const source = `# locked-source ${randomUUID()}`,
        cause = Object.assign(new Error("rename failed"), { code }),
        rename = vi.spyOn(fsPromises, "rename").mockRejectedValue(cause);
      try {
        await expect(
          CONPTY_DEPENDENCIES.materializeSource(source),
        ).rejects.toBe(cause);
        // Only lock/permission errors get a short retry window (five retries).
        expect(rename).toHaveBeenCalledTimes(code === "EIO" ? 1 : 6);
        rename.mockRestore();
        const target = await CONPTY_DEPENDENCIES.materializeSource(source);
        try {
          await expect(readFile(target, "utf8")).resolves.toBe(source);
        } finally {
          await rm(target, { force: true });
        }
      } finally {
        for (const [staging, target] of rename.mock.calls) {
          await rm(staging, { force: true });
          await rm(target, { force: true });
        }
      }
    },
  );

  it("caches the host source at a stable content-addressed path", async () => {
    const source = `# test-source ${randomUUID()}`,
      first = await CONPTY_DEPENDENCIES.materializeSource(source),
      second = await CONPTY_DEPENDENCIES.materializeSource(source);
    try {
      expect(second).toBe(first);
      expect(basename(first)).toMatch(
        /^obsidian-terminal-conpty-[0-9a-f]{16}\.py$/u,
      );
      await expect(readFile(first, "utf8")).resolves.toBe(source);
      // Cleanup keeps the cache: later sessions reuse the scanned file.
      await expect(readFile(first, "utf8")).resolves.toBe(source);
      const other = await CONPTY_DEPENDENCIES.materializeSource(
        `${source}-different`,
      );
      try {
        expect(other).not.toBe(first);
      } finally {
        await rm(other, { force: true });
      }
    } finally {
      await rm(first, { force: true });
    }
  });

  it("rewrites the file when a temp cleaner removed it mid-session", async () => {
    const source = `# test-source ${randomUUID()}`,
      first = await CONPTY_DEPENDENCIES.materializeSource(source);
    try {
      await rm(first, { force: true });
      const again = await CONPTY_DEPENDENCIES.materializeSource(source);
      expect(again).toBe(first);
      await expect(readFile(first, "utf8")).resolves.toBe(source);
    } finally {
      await rm(first, { force: true });
    }
  });

  it("shares one repair when concurrent opens find the cached source missing", async () => {
    const source = `# test-source ${randomUUID()}`,
      first = await CONPTY_DEPENDENCIES.materializeSource(source),
      access = fsPromises.access;
    let checks = 0,
      releaseChecks = (): void => {};
    const checksReady = new Promise<void>((resolve) => {
      releaseChecks = resolve;
    });
    try {
      await rm(first);
      vi.spyOn(fsPromises, "access").mockImplementation(async (...args) => {
        try {
          await access(...args);
        } finally {
          // Both callers must observe the deletion before either repairs it.
          if (++checks === 2) releaseChecks();
          await checksReady;
        }
      });
      const repairReads = vi.spyOn(fsPromises, "readFile"),
        repairs = await Promise.allSettled([
          CONPTY_DEPENDENCIES.materializeSource(source),
          CONPTY_DEPENDENCIES.materializeSource(source),
        ]);
      expect(repairReads).toHaveBeenCalledOnce();
      expect(repairs).toEqual([
        { status: "fulfilled", value: first },
        { status: "fulfilled", value: first },
      ]);
      await expect(readFile(first, "utf8")).resolves.toBe(source);
    } finally {
      releaseChecks();
      await rm(first, { force: true });
      await rm(`${first}.${String(process.pid)}.tmp`, { force: true });
    }
  });
});

describe("terminal write slicing", () => {
  it("passes small chunks through unsliced", async () => {
    const { payloads, terminal } = captureTerminal(),
      chunk = Buffer.from("small");
    await writeTerminalSliced(terminal, chunk, 8);
    expect(payloads).toEqual([chunk]);
  });

  it("slices large buffers on the write boundary and preserves order", async () => {
    const { payloads, terminal } = captureTerminal(),
      chunk = Buffer.alloc(20_100, 0x61);
    await writeTerminalSliced(terminal, chunk, 8_192);
    expect(payloadSizes(payloads)).toEqual([8_192, 8_192, 3_716]);
    expect(Buffer.concat(payloads as Buffer[])).toEqual(chunk);
  });

  it("slices strings by code units and reassembles them", async () => {
    const { payloads, terminal } = captureTerminal(),
      chunk = "ab😀".repeat(5);
    await writeTerminalSliced(terminal, chunk, 7);
    expect((payloads as string[]).join("")).toBe(chunk);
    for (const payload of payloads)
      expect((payload as string).length).toBeLessThanOrEqual(7);
    expect(payloads.length).toBeGreaterThan(1);
  });

  it("passes any chunk through whole at an unbounded slice size", async () => {
    // One `Terminal.write` chunk is one uninterruptible parse unit in
    // xterm's write buffer, so an unsliced chunk parses and paints
    // atomically. The repaint window relies on this behavior.
    const { payloads, terminal } = captureTerminal(),
      chunk = Buffer.alloc(20_000, 0x61);
    await writeTerminalSliced(terminal, chunk, Number.POSITIVE_INFINITY);
    expect(payloads).toEqual([chunk]);
  });
});

describe("resize repaint window", () => {
  it("opens on arm and closes when the span lapses", () => {
    let nowMs = 1_000;
    const window0 = createResizeRepaintWindow(0.5, () => nowMs);
    expect(window0.active()).toBe(false);
    window0.arm();
    expect(window0.active()).toBe(true);
    nowMs += 499;
    expect(window0.active()).toBe(true);
    nowMs += 1;
    expect(window0.active()).toBe(false);
  });

  it("re-arming restarts the span", () => {
    let nowMs = 0;
    const window0 = createResizeRepaintWindow(0.1, () => nowMs);
    window0.arm();
    nowMs += 99;
    window0.arm();
    nowMs += 99;
    expect(window0.active()).toBe(true);
    nowMs += 1;
    expect(window0.active()).toBe(false);
  });
});

describe("shell output piping", () => {
  function pipeFixture(): {
    /** Disposes the addons the pipe loaded, as disposing the terminal does. */
    readonly dispose: () => void;
    readonly emit: (chunk: Buffer | string) => void;
    readonly pause: ReturnType<typeof vi.fn<() => void>>;
    readonly payloads: (Buffer | string)[];
    readonly pipe: (options?: PipeShellToTerminalOptions) => Promise<void>;
    readonly resume: ReturnType<typeof vi.fn<() => void>>;
  } {
    const { payloads, terminal } = captureTerminal(),
      addons: { dispose: () => void }[] = [],
      listeners: ((chunk: Buffer | string) => void)[] = [],
      output = {
        on: (_event: string, listener: (chunk: Buffer | string) => void) => {
          listeners.push(listener);
        },
        pause: vi.fn<() => void>(),
        removeListener: (): void => {},
        resume: vi.fn<() => void>(),
      },
      shell = { stdin: {} } as unknown as Parameters<
        typeof pipeShellToTerminal
      >[1];
    Object.assign(terminal, {
      loadAddon: (addon: { dispose: () => void }): void => {
        addons.push(addon);
      },
    });
    return {
      dispose: (): void => {
        for (const addon of addons) addon.dispose();
      },
      emit: (chunk): void => {
        for (const listener of listeners) listener(chunk);
      },
      pause: output.pause,
      payloads,
      pipe: async (options): Promise<void> => {
        await pipeShellToTerminal(
          terminal,
          shell,
          [output as unknown as Parameters<typeof pipeShellToTerminal>[2][0]],
          new Promise(() => {}),
          options,
        );
        // Drop the screen-clear preamble the pipe writes on attach.
        payloads.length = 0;
      },
      resume: output.resume,
    };
  }

  it("slices oversized chunks when no repaint window is given", async () => {
    // The ConHost and Unix reader path: without a repaint window, delivery
    // stays sliced.
    const fixture = pipeFixture();
    await fixture.pipe();
    fixture.emit(Buffer.alloc(20_000, 0x61));
    expect(payloadSizes(fixture.payloads)).toEqual([8_192, 8_192, 3_616]);
  });

  it("writes oversized chunks whole while the repaint window is open", async () => {
    const fixture = pipeFixture();
    await fixture.pipe({ repaintWindow: { active: () => true } });
    fixture.emit(Buffer.alloc(20_000, 0x61));
    expect(payloadSizes(fixture.payloads)).toEqual([20_000]);
  });

  it("returns to sliced writes when the repaint window closes", async () => {
    let active = true;
    const fixture = pipeFixture();
    await fixture.pipe({ repaintWindow: { active: () => active } });
    fixture.emit(Buffer.alloc(20_000, 0x61));
    expect(payloadSizes(fixture.payloads)).toEqual([20_000]);
    fixture.payloads.length = 0;
    active = false;
    fixture.emit(Buffer.alloc(20_000, 0x61));
    expect(payloadSizes(fixture.payloads)).toEqual([8_192, 8_192, 3_616]);
  });

  it("holds output until the hold settles, then writes it in order", async () => {
    const fixture = pipeFixture(),
      hold = Promise.withResolvers<undefined>();
    await fixture.pipe({ holdOutput: hold.promise });
    fixture.emit("first");
    fixture.emit("second");
    expect(fixture.payloads).toEqual([]);
    hold.resolve(undefined);
    await microtasks();
    expect(fixture.payloads).toEqual(["first", "second"]);
    fixture.emit("third");
    expect(fixture.payloads).toEqual(["first", "second", "third"]);
  });

  it("releases held output unchanged when the hold rejects", async () => {
    const fixture = pipeFixture(),
      hold = Promise.withResolvers<undefined>();
    await fixture.pipe({ holdOutput: hold.promise });
    fixture.emit("held");
    hold.reject(new Error("no console host report"));
    await microtasks();
    expect(fixture.payloads).toEqual(["held"]);
  });

  it("drops held output once the terminal is disposed", async () => {
    const fixture = pipeFixture(),
      hold = Promise.withResolvers<undefined>();
    await fixture.pipe({ holdOutput: hold.promise });
    fixture.emit("held");
    fixture.dispose();
    hold.resolve(undefined);
    await microtasks();
    expect(fixture.payloads).toEqual([]);
  });

  it("pauses the shell while held output passes the high watermark", async () => {
    const fixture = pipeFixture(),
      hold = Promise.withResolvers<undefined>();
    await fixture.pipe({ holdOutput: hold.promise });
    fixture.emit(Buffer.alloc(TERMINAL_OUTPUT_HIGH_WATER_BYTES + 1, 0x61));
    expect(fixture.pause).toHaveBeenCalledOnce();
    expect(fixture.resume).not.toHaveBeenCalled();
    hold.resolve(undefined);
    await microtasks();
    // Resumed once the held chunk is written.
    expect(fixture.resume).toHaveBeenCalledOnce();
    expect(payloadSizes(fixture.payloads).reduce((a, b) => a + b, 0)).toBe(
      TERMINAL_OUTPUT_HIGH_WATER_BYTES + 1,
    );
  });
});

describe("shell input piping", () => {
  // EPIPE: the shell's end closed first. ECANCELED: Node destroyed stdin on
  // the shell's exit first. ERR_STREAM_DESTROYED: a write made after that.
  it.each(["EPIPE", "ECANCELED", "ERR_STREAM_DESTROYED"])(
    "logs a shell stdin write that fails with %s instead of rejecting",
    async (code) => {
      const error = Object.assign(new Error(code), { code }),
        debug = vi.spyOn(self.console, "debug").mockImplementation(vi.fn()),
        stdin = new Writable({
          write(_chunk, _encoding, callback): void {
            callback(error);
          },
        }),
        stdout = new PassThrough(),
        stderr = new PassThrough(),
        shell = Object.assign(new childProcess.ChildProcess(), {
          stderr,
          stdin,
          stdio: [stdin, stdout, stderr, null, null] satisfies Parameters<
            typeof pipeShellToTerminal
          >[1]["stdio"],
          stdout,
        }),
        { terminal } = captureTerminal(),
        onData = vi.spyOn(terminal, "onData");
      // The stream's own "error" event is the pseudoterminal's to handle.
      stdin.on("error", () => {});
      await pipeShellToTerminal(terminal, shell, [], new Promise(() => {}));
      const writer = onData.mock.calls[0]?.[0];
      if (!writer) throw new Error("No input listener was registered.");

      // xterm drops what the listener returns: a rejection here is unhandled.
      await expect(Promise.resolve(writer("x"))).resolves.toBeUndefined();
      await vi.waitFor(() => {
        expect(debug).toHaveBeenCalledWith(error);
      });
    },
  );
});

describe("Unix pseudoterminal", () => {
  it.each(["EPIPE", "ERR_STREAM_DESTROYED"])(
    "logs a proxy stdin %s error without throwing",
    async (code) => {
      const nativeSpawn = childProcess.spawn.bind(childProcess);
      let proxy: ChildProcess | undefined;
      vi.spyOn(childProcess, "spawn").mockImplementation(
        (executable, args, options) => {
          if (executable !== "test-python")
            return nativeSpawn(executable, args, options);
          proxy = nativeSpawn(
            process.execPath,
            ["-e", KEEPALIVE_SCRIPT],
            options,
          );
          return proxy;
        },
      );
      const debug = vi.spyOn(self.console, "debug").mockImplementation(vi.fn()),
        context = {
          language: { value: { t: vi.fn(() => "terminal error") } },
        } as unknown as TerminalPlugin,
        pty = new Pseudoterminal.PLATFORM_PSEUDOTERMINALS.darwin(context, {
          executable: "sh",
          pythonExecutable: "test-python",
        });
      try {
        expect(pty.resizeSignalsChange).toBe(true);
        expect(pty).not.toHaveProperty("resizeRepaints");
        const shell = await pty.shell,
          error = Object.assign(new Error(code), { code });
        expect(() => shell.stdin.emit("error", error)).not.toThrow();
        expect(debug).toHaveBeenCalledWith(error);
      } finally {
        if (proxy?.exitCode === null && proxy.signalCode === null) proxy.kill();
        await pty.onExit;
      }
    },
  );

  describe("foreground program", () => {
    /** Text that only the argv of these tests holds: it must never be logged. */
    const SECRET = "-pSECRET-6f1d",
      PROGRAM_LINE = JSON.stringify({ argv: ["mysql", SECRET], v: 1 }),
      CLEAR_LINE = JSON.stringify({ argv: [], v: 1 });

    /** A stand-in proxy that writes `lines` to descriptor 4, 20 ms apart. */
    function writerScript(lines: readonly string[]): string {
      return [
        'const fs = require("node:fs");',
        "process.stdin.resume();",
        `const lines = ${JSON.stringify(lines)};`,
        "lines.forEach((line, index) => setTimeout(() => {",
        "  try { fs.writeSync(4, line + '\\n'); } catch {}",
        "}, 20 * index));",
        "setInterval(() => {}, 1000);",
      ].join("\n");
    }

    /**
     * A stand-in proxy that writes `first` to descriptor 4 at once and `next`
     * only once its input gets a byte, so the test decides when `next` comes.
     */
    function releasedWriterScript(first: string, next: string): string {
      return [
        'const fs = require("node:fs");',
        `try { fs.writeSync(4, ${JSON.stringify(first)} + "\\n"); } catch {}`,
        'process.stdin.once("data", () => {',
        `  try { fs.writeSync(4, ${JSON.stringify(next)} + "\\n"); } catch {}`,
        "});",
        "setInterval(() => {}, 1000);",
      ].join("\n");
    }

    interface UnixFixture {
      readonly pty: InstanceType<
        typeof Pseudoterminal.PLATFORM_PSEUDOTERMINALS.darwin
      >;
      /** The options each spawn of the proxy was given. */
      readonly spawned: readonly unknown[];
      readonly stop: () => Promise<void>;
    }

    /** A Unix pseudoterminal whose proxy is a `node -e` stand-in. */
    function unixFixture(
      script: string,
      args: Partial<ShellPseudoterminalArguments> = {},
    ): UnixFixture {
      const nativeSpawn = childProcess.spawn.bind(childProcess),
        spawned: unknown[] = [];
      let proxy: ChildProcess | undefined;
      vi.spyOn(childProcess, "spawn").mockImplementation(
        (executable, args0, options) => {
          if (executable !== "test-python")
            return nativeSpawn(executable, args0, options);
          spawned.push(options);
          proxy = nativeSpawn(process.execPath, ["-e", script], options);
          return proxy;
        },
      );
      const context = {
          language: { value: { t: vi.fn(() => "terminal error") } },
        } as unknown as TerminalPlugin,
        pty = new Pseudoterminal.PLATFORM_PSEUDOTERMINALS.darwin(context, {
          executable: "sh",
          pythonExecutable: "test-python",
          ...args,
        });
      return {
        pty,
        spawned,
        stop: async (): Promise<void> => {
          await pty.shell;
          if (proxy?.exitCode === null && proxy.signalCode === null)
            proxy.kill();
          await pty.onExit;
          await microtasks();
        },
      };
    }

    /** Spies on every console method, so a test can look for leaked argv. */
    function consoleSpies(): readonly ReturnType<typeof vi.fn>[] {
      return (["debug", "error", "info", "log", "warn"] as const).map(
        (method) => vi.spyOn(self.console, method).mockImplementation(vi.fn()),
      );
    }

    function expectNoSecretLogged(
      spies: readonly ReturnType<typeof vi.fn>[],
    ): void {
      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          expect(
            call.map((argument: unknown) => String(argument)).join(" "),
          ).not.toContain(SECRET);
        }
      }
    }

    it("spawns as before and never reports without being asked", async () => {
      const spies = consoleSpies(),
        listener = vi.fn(),
        fixture = unixFixture(writerScript([PROGRAM_LINE]));
      try {
        const off = fixture.pty.onForegroundProgram(listener);
        await fixture.pty.shell;
        // Long enough for the stand-in to have tried its write.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(fixture.spawned).toHaveLength(1);
        expect(fixture.spawned[0]).toMatchObject({
          stdio: ["pipe", "pipe", "pipe", "pipe"],
        });
        expect(fixture.spawned[0]).not.toHaveProperty([
          "env",
          FOREGROUND_FD_ENVIRONMENT_VARIABLE,
        ]);
        off();
      } finally {
        await fixture.stop();
      }
      expect(listener).not.toHaveBeenCalled();
      expectNoSecretLogged(spies);
    });

    it("asks the host on a fifth pipe and hears its reports in order", async () => {
      const spies = consoleSpies(),
        heard: ForegroundProgram[] = [],
        fixture = unixFixture(writerScript([PROGRAM_LINE, CLEAR_LINE]), {
          environment: [["PROFILE_VARIABLE", "kept"]],
          reportForegroundProgram: true,
        });
      try {
        fixture.pty.onForegroundProgram((program) => heard.push(program));
        await vi.waitFor(() => {
          expect(heard).toHaveLength(2);
        });
        expect(heard).toEqual([{ argv: ["mysql", SECRET] }, { argv: [] }]);
        expect(fixture.spawned[0]).toMatchObject({
          stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
        });
        expect(fixture.spawned[0]).toHaveProperty(
          ["env", FOREGROUND_FD_ENVIRONMENT_VARIABLE],
          "4",
        );
        expect(fixture.spawned[0]).toHaveProperty(
          ["env", "PROFILE_VARIABLE"],
          "kept",
        );
      } finally {
        await fixture.stop();
      }
      expectNoSecretLogged(spies);
    });

    it("tells a late listener the latest report at once, then stops on unsubscribe", async () => {
      const spies = consoleSpies(),
        early = vi.fn(),
        fixture = unixFixture(releasedWriterScript(PROGRAM_LINE, CLEAR_LINE), {
          reportForegroundProgram: true,
        });
      try {
        fixture.pty.onForegroundProgram(early);
        // The clear report waits for the release below. On a timer it could
        // land before a poll saw the first report alone. The longer timeout
        // is for a stand-in that starts slowly on a busy machine.
        await vi.waitFor(
          () => {
            expect(early).toHaveBeenCalledTimes(1);
          },
          { timeout: 5_000 },
        );
        const late = vi.fn(),
          off = fixture.pty.onForegroundProgram(late);
        expect(late.mock.calls).toEqual([[{ argv: ["mysql", SECRET] }]]);
        off();
        (await fixture.pty.shell).stdin.write("\n");
        await vi.waitFor(
          () => {
            expect(early).toHaveBeenCalledTimes(2);
          },
          { timeout: 5_000 },
        );
        expect(early).toHaveBeenLastCalledWith({ argv: [] });
        // The latest report is the clear one, not the first one kept.
        const fresh = vi.fn();
        fixture.pty.onForegroundProgram(fresh)();
        expect(fresh.mock.calls).toEqual([[{ argv: [] }]]);
        expect(late).toHaveBeenCalledTimes(1);
      } finally {
        await fixture.stop();
      }
      expectNoSecretLogged(spies);
    });

    it("keeps a throwing listener from the others and logs only its error", async () => {
      const spies = consoleSpies(),
        error = new Error("listener failed"),
        after = vi.fn(),
        fixture = unixFixture(writerScript([PROGRAM_LINE]), {
          reportForegroundProgram: true,
        });
      try {
        fixture.pty.onForegroundProgram(() => {
          throw error;
        });
        fixture.pty.onForegroundProgram(after);
        await vi.waitFor(() => {
          expect(after).toHaveBeenCalledTimes(1);
        });
        expect(self.console.error).toHaveBeenCalledWith(error);
      } finally {
        await fixture.stop();
      }
      expectNoSecretLogged(spies);
    });

    it("lets go of its listeners at exit and survives a late stream error", async () => {
      const spies = consoleSpies(),
        listener = vi.fn(),
        fixture = unixFixture(writerScript([PROGRAM_LINE]), {
          reportForegroundProgram: true,
        });
      fixture.pty.onForegroundProgram(listener);
      const channel = (await fixture.pty.shell).stdio[4];
      // Stopped even when a wait fails: the stand-in never exits by itself.
      try {
        await vi.waitFor(() => {
          expect(listener).toHaveBeenCalledTimes(1);
        });
        expect(channel?.listenerCount("data")).toBe(1);
        const before = new Error("before exit");
        expect(() => channel?.emit("error", before)).not.toThrow();
        expect(self.console.debug).toHaveBeenCalledWith(before);
      } finally {
        await fixture.stop();
      }

      expect(channel?.listenerCount("data")).toBe(0);
      const after = new Error("after exit");
      expect(() => channel?.emit("error", after)).not.toThrow();
      expect(self.console.debug).toHaveBeenCalledWith(after);
      // The program is gone: a late listener hears nothing, ever.
      const late = vi.fn(),
        off = fixture.pty.onForegroundProgram(late);
      off();
      expect(late).not.toHaveBeenCalled();
      expect(listener).toHaveBeenCalledTimes(1);
      expectNoSecretLogged(spies);
    });

    it("drops lines that are not reports", async () => {
      const spies = consoleSpies(),
        heard: ForegroundProgram[] = [],
        fixture = unixFixture(
          writerScript([
            `not json ${SECRET}`,
            `{"v":2,"argv":["${SECRET}"]}`,
            CLEAR_LINE,
          ]),
          { reportForegroundProgram: true },
        );
      try {
        fixture.pty.onForegroundProgram((program) => heard.push(program));
        await vi.waitFor(() => {
          expect(heard).toHaveLength(1);
        });
        expect(heard).toEqual([{ argv: [] }]);
      } finally {
        await fixture.stop();
      }
      expectNoSecretLogged(spies);
    });
  });
});

describe("foreground program forwarding", () => {
  it("forwards the subscription through reference wrappers, bound", () => {
    const off = vi.fn(),
      delegate = { ...pseudoterminal(), onForegroundProgram: vi.fn(() => off) },
      pty = new RefPsuedoterminal(delegate),
      listener = vi.fn();
    expect(pty.onForegroundProgram?.(listener)).toBe(off);
    expect(pty.dup().onForegroundProgram?.(listener)).toBe(off);
    expect(delegate.onForegroundProgram.mock.calls).toEqual([
      [listener],
      [listener],
    ]);
    expect(delegate.onForegroundProgram.mock.contexts).toEqual([
      delegate,
      delegate,
    ]);
    expect(
      new RefPsuedoterminal(pseudoterminal()).onForegroundProgram,
    ).toBeUndefined();
  });

  it("is not offered by the Windows backends", () => {
    // Windows has no detector: no backend defines the member, so a view
    // that asks gets `undefined` and subscribes to nothing.
    for (const Backend of [
      Pseudoterminal.PLATFORM_PSEUDOTERMINALS.win32,
      ConPtyPseudoterminal,
      WindowsPseudoterminal,
    ]) {
      expect("onForegroundProgram" in Backend.prototype).toBe(false);
    }
    expect(
      "onForegroundProgram" in
        Pseudoterminal.PLATFORM_PSEUDOTERMINALS.darwin.prototype,
    ).toBe(true);
  });
});

describe("ConPTY resize repaint window wiring", () => {
  it("bypasses slicing for output that follows a resize", async () => {
    const host = testHost(),
      hostPid = liveHostPid(host),
      ready = Object.freeze(readyEvent(hostPid, hostPid + 1)),
      control = fakeControl(Promise.resolve(ready), () => host.kill()),
      dependencies = conPtyDependencies(control, host),
      pty = constructConPty(dependencies);
    try {
      const { payloads, terminal } = captureTerminal();
      await pty.pipe(terminal);
      payloads.length = 0;
      host.stdout.emit("data", Buffer.alloc(20_000, 0x61));
      expect(payloadSizes(payloads)).toEqual([8_192, 8_192, 3_616]);
      payloads.length = 0;
      await pty.resize(100, 40);
      host.stdout.emit("data", Buffer.alloc(20_000, 0x61));
      expect(payloadSizes(payloads)).toEqual([20_000]);
    } finally {
      await pty.kill();
      await pty.onExit;
    }
  });

  it("bypasses slicing for output that follows a resize acknowledgment", async () => {
    const host = testHost(),
      hostPid = liveHostPid(host),
      ready = Object.freeze(readyEvent(hostPid, hostPid + 1)),
      control = fakeControl(Promise.resolve(ready), () => host.kill()),
      dependencies = conPtyDependencies(control, host),
      pty = constructConPty(dependencies);
    try {
      const { payloads, terminal } = captureTerminal();
      await pty.pipe(terminal);
      payloads.length = 0;
      expect(control.onResized).toBeDefined();
      control.onResized?.({ columns: 100, event: "resized", rows: 40, seq: 1 });
      host.stdout.emit("data", Buffer.alloc(20_000, 0x61));
      expect(payloadSizes(payloads)).toEqual([20_000]);
    } finally {
      await pty.kill();
      await pty.onExit;
    }
  });
});

describe("ConPTY output hold", () => {
  it("writes the session's output only once its hold settles", async () => {
    const host = testHost(),
      hostPid = liveHostPid(host),
      ready = Object.freeze(readyEvent(hostPid, hostPid + 1)),
      control = fakeControl(Promise.resolve(ready), () => host.kill()),
      dependencies = conPtyDependencies(control, host),
      pty = constructConPty(dependencies),
      hold = Promise.withResolvers<undefined>();
    try {
      const { payloads, terminal } = captureTerminal();
      pty.holdOutput(hold.promise);
      await pty.pipe(terminal);
      payloads.length = 0;
      host.stdout.emit("data", "early");
      expect(payloads).toEqual([]);
      hold.resolve(undefined);
      await microtasks();
      expect(payloads).toEqual(["early"]);
    } finally {
      await pty.kill();
      await pty.onExit;
    }
  });

  it("writes the session's output at once without a hold", async () => {
    const host = testHost(),
      hostPid = liveHostPid(host),
      ready = Object.freeze(readyEvent(hostPid, hostPid + 1)),
      control = fakeControl(Promise.resolve(ready), () => host.kill()),
      dependencies = conPtyDependencies(control, host),
      pty = constructConPty(dependencies);
    try {
      const { payloads, terminal } = captureTerminal();
      await pty.pipe(terminal);
      payloads.length = 0;
      host.stdout.emit("data", "early");
      expect(payloads).toEqual(["early"]);
    } finally {
      await pty.kill();
      await pty.onExit;
    }
  });
});

describe("ConPTY quit hook", () => {
  /** A plugin context whose workspace hands out the quit hook it is given. */
  function quitContext(): {
    readonly context: TerminalPlugin;
    readonly offref: ReturnType<typeof vi.fn>;
    readonly on: ReturnType<typeof vi.fn>;
    readonly quit: () => Promise<unknown>[];
    readonly ref: object;
  } {
    const ref = {},
      listeners: ((tasks: unknown) => unknown)[] = [],
      on = vi.fn((name: string, callback: (tasks: unknown) => unknown) => {
        if (name === "quit") listeners.push(callback);
        return ref;
      }),
      offref = vi.fn(),
      // The spec's partial plugin stub, with a workspace that records the hook.
      context: TerminalPlugin = Object.assign(conPtyContext(), {
        app: { workspace: { offref, on } },
      });
    return {
      context,
      offref,
      on,
      quit: () => {
        const tasks: Promise<unknown>[] = [];
        for (const listener of listeners) {
          listener({
            add: (callback: () => Promise<unknown>): void => {
              tasks.push(callback());
            },
          });
        }
        return tasks;
      },
      ref,
    };
  }

  function pendingControl(host: ReturnType<typeof testHost>) {
    return fakeControl(
      new Promise<ConPtyReadyEvent>(() => {
        // Never ready.
      }),
      () => host.kill(),
    );
  }

  it("ends the session as an Obsidian quit task and lets go of the hook afterwards", async () => {
    const host = testHost(),
      hostPid = liveHostPid(host),
      ready = Object.freeze(readyEvent(hostPid, hostPid + 1)),
      control = fakeControl(Promise.resolve(ready), () => host.kill()),
      { context, offref, on, quit, ref } = quitContext(),
      pty = constructConPty(
        conPtyDependencies(control, host),
        undefined,
        undefined,
        context,
      );
    try {
      expect(on).toHaveBeenCalledWith("quit", expect.any(Function));
      await pty.shell;
      expect(offref).not.toHaveBeenCalled();
      const tasks = quit();
      expect(tasks).toHaveLength(1);
      await tasks[0];
      expect(control.kill).toHaveBeenCalledTimes(1);
      await pty.onExit;
      await vi.waitFor(() => {
        expect(offref).toHaveBeenCalledWith(ref);
      });
    } finally {
      host.kill();
    }
  });

  it("spawns the host outside the job that ends it with Obsidian's window", async () => {
    const host = testHost(),
      spawn = vi.spyOn(childProcess, "spawn").mockReturnValue(host);
    try {
      await CONPTY_DEPENDENCIES.spawn("python", ["host.py"], { env: {} });
      // libuv holds a child spawned without `detached` in a job that ends it
      // when the window's process exits, even before the quit task settles.
      expect(spawn).toHaveBeenCalledWith(
        "python",
        ["host.py"],
        expect.objectContaining({ detached: true, env: {} }),
      );
    } finally {
      host.kill();
    }
  });

  it("kills the host of a session that never became ready", async () => {
    const host = testHost(),
      { context, quit } = quitContext(),
      dependencies = conPtyDependencies(pendingControl(host), host),
      pty = constructConPty(dependencies, undefined, undefined, context);
    try {
      // The host is up, the shell is not: `kill()` has only the host to end.
      await vi.waitFor(() => {
        expect(dependencies.spawn).toHaveBeenCalledTimes(1);
      });
      const [task] = quit();
      await task;
      expect(host.killed).toBe(true);
      await pty.onExit;
    } finally {
      host.kill();
    }
  });

  it("spawns no host for a session that quits before its host is up", async () => {
    const host = testHost(),
      { context, quit } = quitContext(),
      dependencies = conPtyDependencies(pendingControl(host), host),
      pty = constructConPty(dependencies, undefined, undefined, context);
    try {
      const [task] = quit();
      await expect(task).resolves.toBeUndefined();
      await expect(pty.shell).rejects.toThrow();
      expect(dependencies.spawn).not.toHaveBeenCalled();
    } finally {
      host.kill();
    }
  });

  it("settles the quit task when the kill itself fails", async () => {
    const host = testHost(),
      { context, quit } = quitContext(),
      dependencies = {
        ...conPtyDependencies(pendingControl(host), host),
        createControl: vi.fn().mockRejectedValue(new Error("control failed")),
      },
      pty = constructConPty(dependencies, undefined, undefined, context);
    try {
      await expect(pty.shell).rejects.toThrow();
      const [task] = quit();
      await expect(task).resolves.toBeUndefined();
      await expect(pty.kill()).rejects.toThrow();
    } finally {
      host.kill();
    }
  });

  it("gives up on a kill that never settles once the exit wait and its margin pass", async () => {
    vi.useFakeTimers();
    const host = testHost(),
      { context, quit } = quitContext(),
      dependencies = {
        ...conPtyDependencies(pendingControl(host), host),
        createControl: () =>
          new Promise<ConPtyControlChannel>(() => {
            // Never connects, so `kill()` never settles.
          }),
      };
    try {
      constructConPty(dependencies, undefined, undefined, context);
      const [task] = quit();
      let settled = false;
      void task?.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(CONPTY_QUIT_TASK_WAIT * 1000 - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
      host.kill();
    }
  });
});

describe("terminal output backpressure", () => {
  function pausable(): {
    readonly pause: ReturnType<typeof vi.fn<() => void>>;
    readonly resume: ReturnType<typeof vi.fn<() => void>>;
  } {
    return { pause: vi.fn<() => void>(), resume: vi.fn<() => void>() };
  }

  function deferred(): {
    readonly promise: Promise<void>;
    readonly resolve: () => void;
    readonly reject: (reason: Error) => void;
  } {
    let resolve0: (() => void) | undefined,
      reject0: ((reason: Error) => void) | undefined;
    const promise = new Promise<void>((resolve, reject) => {
      resolve0 = resolve;
      reject0 = reject;
    });
    if (!resolve0 || !reject0) {
      throw new Error("deferred executor did not run");
    }
    return { promise, reject: reject0, resolve: resolve0 };
  }

  it("pauses every source above the high watermark and resumes below the low watermark", async () => {
    const first = pausable(),
      second = pausable(),
      backpressure = createTerminalOutputBackpressure([first, second], 100, 50),
      writeA = deferred(),
      writeB = deferred();
    backpressure.track(Buffer.alloc(80), writeA.promise);
    expect(first.pause).not.toHaveBeenCalled();
    backpressure.track(Buffer.alloc(80), writeB.promise);
    expect(first.pause).toHaveBeenCalledTimes(1);
    expect(second.pause).toHaveBeenCalledTimes(1);
    writeA.resolve();
    await writeA.promise;
    // 80 pending bytes stay above the low watermark.
    expect(first.resume).not.toHaveBeenCalled();
    writeB.resolve();
    await writeB.promise;
    expect(first.resume).toHaveBeenCalledTimes(1);
    expect(second.resume).toHaveBeenCalledTimes(1);
  });

  it("drains rejected writes and counts string chunks by length", async () => {
    const source = pausable(),
      backpressure = createTerminalOutputBackpressure([source], 10, 5),
      write = deferred();
    backpressure.track("abcdefghijkl", write.promise);
    expect(source.pause).toHaveBeenCalledTimes(1);
    write.reject(new Error("write failed"));
    await write.promise.catch(() => void 0);
    // Wait for the internal settlement callback to run.
    await Promise.resolve();
    expect(source.resume).toHaveBeenCalledTimes(1);
  });

  it("resumes paused sources on dispose and stops tracking", () => {
    const source = pausable(),
      backpressure = createTerminalOutputBackpressure([source], 10, 5);
    backpressure.track(Buffer.alloc(20), deferred().promise);
    expect(source.pause).toHaveBeenCalledTimes(1);
    backpressure.dispose();
    expect(source.resume).toHaveBeenCalledTimes(1);
    backpressure.track(Buffer.alloc(20), deferred().promise);
    expect(source.pause).toHaveBeenCalledTimes(1);
  });
});

describe("child stderr mirroring", () => {
  it("reports every stderr line at error level", () => {
    const listeners: ((chunk: Buffer | string) => void)[] = [],
      child = {
        stderr: {
          on(_event: string, listener: (chunk: Buffer | string) => void) {
            listeners.push(listener);
          },
        },
      } as unknown as Parameters<typeof logChildStderr>[0],
      error = vi.spyOn(console, "error").mockImplementation(vi.fn());
    try {
      logChildStderr(child);
      const emit = listeners[0];
      if (!emit) throw new Error("The stderr listener was not registered.");
      emit("win32_conpty: could not start the session: [WinError 2]\n");
      emit(Buffer.from("Traceback (most recent call last):\n"));
      expect(error).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenLastCalledWith(
        "Traceback (most recent call last):\n",
      );
    } finally {
      error.mockRestore();
    }
  });
});
