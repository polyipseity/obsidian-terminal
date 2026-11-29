/**
 * Unit tests for `src/terminal/program-names.ts`: which logo the program in a
 * terminal's foreground gets, from the argv the PTY host reports or from the
 * `app` key a program reports with OSC 7501.
 */
import { describe, expect, it } from "vitest";
import {
  PROGRAM_APP_ALIASES,
  PROGRAM_NAMES,
  PROGRAM_WRAPPERS,
  isShellProgram,
  normalizeProgramName,
  resolveProgramFace,
  resolveReportedApp,
} from "../../../src/terminal/program-names.js";
import { TAB_FACES } from "../../../src/terminal/tab-faces.js";

const FACES = Object.keys(TAB_FACES),
  /** Every entry with a program, by its face. */
  MAPPED = Object.entries(PROGRAM_NAMES).flatMap(([face, entry]) =>
    entry === null ? [] : [[face, entry] as const],
  );

describe("PROGRAM_NAMES", () => {
  it("has an entry for every face and for nothing else", () => {
    expect(Object.keys(PROGRAM_NAMES).sort()).toEqual([...FACES].sort());
  });

  it("leaves exactly Gemini, Windsurf and Zencoder to OSC 7501", () => {
    expect(
      Object.entries(PROGRAM_NAMES)
        .filter(([, entry]) => entry === null)
        .map(([face]) => face)
        .sort(),
    ).toEqual(["gemini", "windsurf", "zencoder"]);
  });

  it("gives no name and no package to two faces", () => {
    const owners = new Map<string, Set<string>>();
    for (const [face, entry] of MAPPED) {
      for (const key of [...entry.names, ...(entry.packages ?? [])]) {
        const set = owners.get(key) ?? new Set<string>();
        set.add(face);
        owners.set(key, set);
      }
    }
    expect(
      [...owners].filter(([, faces]) => faces.size > 1).map(([key]) => key),
    ).toEqual([]);
  });

  it("matches no pattern of one face with a name of another", () => {
    for (const [face, entry] of MAPPED) {
      if (!entry.pattern) continue;
      for (const [other, names] of MAPPED) {
        if (other === face) continue;
        for (const name of names.names) {
          expect(entry.pattern.test(name), `${face} ${name}`).toBe(false);
        }
      }
    }
  });

  it("writes every name as `normalizeProgramName` gives it, and every package in lowercase without a version", () => {
    for (const [face, entry] of MAPPED) {
      expect(entry.names.length, face).toBeGreaterThan(0);
      for (const name of entry.names) {
        expect(normalizeProgramName(name), face).toBe(name);
      }
      for (const spec of entry.packages ?? []) {
        expect(spec, face).toBe(spec.toLowerCase());
        expect(spec.indexOf("@", 1), face).toBe(-1);
      }
    }
  });

  it("anchors every pattern at both ends", () => {
    for (const [face, entry] of MAPPED) {
      if (!entry.pattern) continue;
      expect(entry.pattern.source, face).toMatch(/^\^.*\$$/u);
    }
  });

  it.each([
    "sh",
    "bash",
    "zsh",
    "fish",
    "dash",
    "ash",
    "ksh",
    "mksh",
    "tcsh",
    "csh",
    "pwsh",
    "powershell",
    "nu",
    "xonsh",
    "elvish",
    "cmd",
    "busybox",
  ])("names no shell, nor makes one a wrapper: %s", (shell) => {
    for (const [, entry] of MAPPED) {
      expect(entry.names).not.toContain(shell);
      expect(entry.pattern?.test(shell) ?? false).toBe(false);
    }
    expect(Object.keys(PROGRAM_WRAPPERS)).not.toContain(shell);
  });

  it.each([
    "agent",
    "openai",
    "mariadb",
    "py",
    "ds",
    "cli",
    "pi-coding-agent",
    "cursor",
    "kiro",
    "antigravity",
    "trae",
    "windsurf",
    "code",
    "git",
    "gh",
  ])(
    "leaves a name that is too generic, or a launcher, unmapped: %s",
    (name) => {
      expect(resolveProgramFace([name])).toBeNull();
    },
  );
});

describe("PROGRAM_WRAPPERS", () => {
  it("are the runtimes and launchers that run another program", () => {
    expect(Object.keys(PROGRAM_WRAPPERS).sort()).toEqual(
      [
        "bun",
        "bunx",
        "caffeinate",
        "command",
        "deno",
        "doas",
        "env",
        "exec",
        "lua",
        "luajit",
        "nice",
        "nohup",
        "node",
        "nodejs",
        "npx",
        "pipx",
        "pnpm",
        "ruby",
        "sudo",
        "time",
        "uv",
        "uvx",
        "yarn",
      ].sort(),
    );
  });

  it("skips the subcommands that come before the program", () => {
    expect(
      Object.fromEntries(
        Object.entries(PROGRAM_WRAPPERS)
          .filter(([, wrapper]) => wrapper.skip.length > 0)
          .map(([name, wrapper]) => [name, [...wrapper.skip].sort()]),
      ),
    ).toEqual({
      bun: ["run", "x"],
      deno: ["run"],
      pipx: ["run"],
      pnpm: ["dlx", "exec"],
      uv: ["run", "tool"],
      yarn: ["dlx", "exec"],
    });
  });

  it("skips the value of the options that take one", () => {
    expect(
      Object.fromEntries(
        Object.entries(PROGRAM_WRAPPERS)
          .filter(([, wrapper]) => wrapper.values !== undefined)
          .map(([name, wrapper]) => [name, [...(wrapper.values ?? [])].sort()]),
      ),
    ).toEqual({
      doas: ["-u"],
      env: ["-u"],
      nice: ["-n"],
      node: ["--require", "-r"],
      nodejs: ["--require", "-r"],
      npx: ["--package", "-p"],
      sudo: ["-g", "-u"],
      uv: ["--from", "--python", "--with"],
      uvx: ["--from", "--python", "--with"],
    });
  });
});

describe("normalizeProgramName", () => {
  it.each([
    ["claude", "claude"],
    ["/opt/homebrew/bin/codex", "codex"],
    ["C:\\Program Files\\nodejs\\node.exe", "node"],
    ["-zsh", "zsh"],
    ["/x/Python.app/Contents/MacOS/Python", "python"],
    ["nvim.EXE", "nvim"],
    ["npx.cmd", "npx"],
    // A script keeps its extension, but one of an installed package.
    ["cli.js", "cli.js"],
    ["./scripts/amp.js", "amp.js"],
    ["manage.py", "manage.py"],
    ["/x/lib/node_modules/@openai/codex/bin/codex.js", "codex"],
    ["/x/node_modules/x/x.mjs", "x"],
    ["node_modules/x/x.cjs", "x"],
    ["/usr/lib/python3/dist-packages/x/tool.py", "tool"],
    ["/x/node_modules_old/x/tool.js", "tool.js"],
    // One extension, one dash.
    ["/x/site-packages/a.py.py", "a.py"],
    ["a.exe.exe", "a.exe"],
    ["--x", "-x"],
    ["@scope/name", "name"],
    ["", ""],
  ])("reads %j as %j", (token, name) => {
    expect(normalizeProgramName(token)).toBe(name);
  });
});

describe("resolveProgramFace", () => {
  it.each([
    // The programs of the acceptance criteria.
    [["claude"], "claude"],
    [["node", "/opt/homebrew/bin/codex"], "openai"],
    [["codex"], "openai"],
    [["node", "/opt/homebrew/bin/pi"], "pi"],
    [["pi"], "pi"],
    [["lazygit"], "lazygit"],
    [["node"], "node"],
    [["node", "server.js"], "node"],
    // Through Python's framework launcher, and with `-m`.
    [["/x/Python.app/Contents/MacOS/Python", "/x/bin/vibe"], "vibe"],
    [["/x/Python.app/Contents/MacOS/Python", "-c", "print(1)"], "python"],
    [["python3.12", "-m", "kimi_cli"], "kimi"],
    [["python3", "-m", "http.server"], "python"],
    [["python3", "-m"], "python"],
    [["pypy3", "-u", "/x/bin/hermes"], "hermes"],
    [["ipython"], "python"],
    // Through a package runner, behind its runtime. `npx` is a Node script, so
    // the host's first read gives `node …/npx`; npm then renames the process
    // to `npm` and `npm exec`, which name nothing, and the tracker keeps the
    // face of the first read (program-face.spec.ts, "npx").
    [
      ["node", "/opt/homebrew/opt/node/bin/npx", "@anthropic-ai/claude-code"],
      "claude",
    ],
    [
      [
        "node",
        "/opt/homebrew/bin/npx",
        "-y",
        "@anthropic-ai/claude-code@latest",
      ],
      "claude",
    ],
    [["node", "/opt/homebrew/opt/node/bin/npx", "-c", "sleep 2"], "node"],
    [["bunx", "@google/gemini-cli@0.9.1"], "geminicli"],
    [["uvx", "kimi-cli"], "kimi"],
    [["uv", "run", "vibe"], "vibe"],
    [["uv", "tool", "run", "openhands"], "openhands"],
    [["bun", "x", "@oh-my-pi/pi-coding-agent"], "omp"],
    [["bun", "/x/.bun/bin/omp"], "omp"],
    [["deno", "run", "-A", "/x/main.ts"], "deno"],
    [["pnpm", "dlx", "@continuedev/cli"], "continue"],
    [["node", "/x/bin/npm", "run", "dev"], "node"],
    // Launchers of no face of their own.
    [["env", "FOO=1", "nvim"], "neovim"],
    // What the host sends in place of NAME=value.
    [["env", "_=", "nvim"], "neovim"],
    [["uvx", "--from", "_=", "openhands"], "openhands"],
    // What the host sends in place of an option with a "=".
    [["node", "-=", "claude"], "claude"],
    [["node", "-=", "/x/bin/cline"], "cline"],
    [["python3", "-=", "-m", "vibe"], "vibe"],
    [["sudo", "nvim", "x"], "neovim"],
    [["nohup", "nice", "htop"], "htop"],
    [["env", "node", "/x/bin/pi"], "pi"],
    [["node", "--inspect", "/x/bin/cline"], "cline"],
    [["node", "-e", "1"], "node"],
    [["ruby", "-e", "1"], "ruby"],
    // Names as they are written.
    [["Emacs"], "emacs"],
    [["emacs-29.1"], "emacs"],
    [["R"], "r"],
    [["nvim.exe"], "neovim"],
    [["lua5.4"], "lua"],
    [["ruby3.3"], "ruby"],
    [["gemini"], "geminicli"],
    [["cursor-agent"], "cursor"],
    [["kiro-cli"], "kiro"],
    [["agy"], "antigravity"],
    [["obsidian"], "obsidian"],
    [["sqlite3"], "sqlite"],
    [["redis-cli"], "redis"],
    [["psql", "-U", "x"], "psql"],
    // A script that is known wins over its runtime; one that is not leaves it.
    [["node", "/x/@kilocode/cli"], "node"],
    [["node", "/x/bin/kilo"], "kilocode"],
    // A package's own script keeps its name without its extension.
    [["node", "/x/lib/node_modules/@openai/codex/bin/codex.js"], "openai"],
    // The user's own script that shares a program's name is its runtime's.
    [["python3", "view.py"], "python"],
    [["python", "pi.py"], "python"],
    [["python", "micro.py"], "python"],
    [["node", "r.js"], "node"],
    [["node", "goose.js"], "node"],
    [["node", "./scripts/amp.js"], "node"],
    [["node", "--require", "./claude.js", "server.js"], "node"],
    // The value of an option the wrapper lists is not the program.
    [["sudo", "-u", "postgres", "psql"], "psql"],
    [["uv", "run", "--with", "x", "vibe"], "vibe"],
    [["nice", "-n", "10", "htop"], "htop"],
    [["env", "-u", "HOME", "nvim"], "neovim"],
    [["node", "--require", "pi", "x.js"], "node"],
    [["python3", "-X", "dev", "-m", "vibe"], "vibe"],
    [["npx", "-p", "@anthropic-ai/claude-code", "claude"], "claude"],
  ] as const)("reads %j as %s", (argv, face) => {
    expect(resolveProgramFace(argv)).toBe(face);
  });

  it.each([
    [["-zsh"]],
    [["zsh", "-i"]],
    [["bash", "build.sh"]],
    [["ls"]],
    [["ls", "-la"]],
    [["git", "status"]],
    [["sudo"]],
    [["sudo", "-u"]],
    [["doas", "-u", "pi", "ls"]],
    // An option the wrapper does not list: its value is read as the program.
    [["sudo", "-D", "/tmp", "psql"]],
    [["sleep", "5"]],
    [["cmd"]],
    [["cli"]],
    [["agent"]],
    [["cursor"]],
    [["env"]],
    [["env", "FOO=1"]],
    // What the host sends in place of an assignment of another name.
    [["env", "=", "nvim"]],
    [["env", "_="]],
    [["npx", "-y", "cowsay"]],
    // What the host reads of `npx` once npm has renamed the process.
    [["npm", "", "", "", ""]],
    [["npm exec", "", "", "", ""]],
    [[]],
  ] as const)("finds no logo for %j", (argv) => {
    expect(resolveProgramFace(argv)).toBeNull();
  });

  it("looks at three words at most", () => {
    expect(resolveProgramFace(["env", "sudo", "nice", "nvim"])).toBeNull();
    expect(resolveProgramFace(["env", "node", "sudo", "nvim"])).toBe("node");
    expect(resolveProgramFace(["env", "sudo", "nvim"])).toBe("neovim");
  });

  it("reads the host's placeholders as the items they stand for", () => {
    expect(resolveProgramFace(["env", "_=", "claude"])).toBe(
      resolveProgramFace(["env", "FOO=bar", "claude"]),
    );
    expect(resolveProgramFace(["env", "=", "claude"])).toBe(
      resolveProgramFace(["env", "a.b=1", "claude"]),
    );
    expect(resolveProgramFace(["node", "-=", "/x/claude"])).toBe(
      resolveProgramFace(["node", "--inspect=0", "/x/claude"]),
    );
  });

  it.each([
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
    "valueOf",
    "prototype",
  ])("knows nothing of %s, a name the object prototype has", (name) => {
    expect(resolveProgramFace([name])).toBeNull();
    expect(resolveProgramFace(["node", name])).toBe("node");
    expect(resolveProgramFace([name, "nvim"])).toBeNull();
    expect(resolveProgramFace(["python", "-m", name])).toBe("python");
  });

  it("reaches every face that has names, by each of them", () => {
    for (const [face, entry] of MAPPED) {
      for (const name of entry.names) {
        expect(resolveProgramFace([name]), name).toBe(face);
      }
      for (const spec of entry.packages ?? []) {
        expect(resolveProgramFace(["npx", spec]), spec).toBe(face);
      }
    }
  });

  it("neither changes nor keeps the argv it is given", () => {
    const argv = Object.freeze(["node", "/x/bin/pi"]);
    expect(resolveProgramFace(argv)).toBe("pi");
    expect(argv).toEqual(["node", "/x/bin/pi"]);
  });
});

describe("resolveReportedApp", () => {
  it.each(FACES)("takes the face id %s as it is", (face) => {
    expect(resolveReportedApp(face)).toBe(face);
  });

  it.each([
    ["codex", "openai"],
    ["nvim", "neovim"],
    ["CLAUDE", "claude"],
    ["Claude", "claude"],
    ["copilot", "githubcopilot"],
    ["hx", "helix"],
  ] as const)("reads %s as %s", (app, face) => {
    expect(resolveReportedApp(app)).toBe(face);
  });

  it("gives Gemini's face for app=gemini, though a detected gemini executable is Gemini CLI", () => {
    expect(resolveReportedApp("gemini")).toBe("gemini");
    expect(resolveProgramFace(["gemini"])).toBe("geminicli");
  });

  it.each([
    ["claude-code", "claude"],
    ["Claude-Code", "claude"],
    ["codex-cli", "openai"],
    ["gemini-cli", "geminicli"],
    ["github-copilot", "githubcopilot"],
    ["GitHub-Copilot", "githubcopilot"],
  ] as const)("reads the long name %s as %s", (app, face) => {
    expect(resolveReportedApp(app)).toBe(face);
  });

  it("reads the last part of each package as its face, where one face alone has it", () => {
    const bases = new Map<string, Set<string>>();
    for (const [face, entry] of MAPPED) {
      for (const spec of entry.packages ?? []) {
        const base = spec.slice(spec.lastIndexOf("/") + 1),
          faces = bases.get(base) ?? new Set<string>();
        faces.add(face);
        bases.set(base, faces);
      }
    }
    const shared: string[] = [];
    for (const [base, faces] of bases) {
      const [face] = faces;
      if (faces.size === 1) {
        expect(resolveReportedApp(base), base).toBe(face);
      } else {
        shared.push(base);
        expect(resolveReportedApp(base), base).toBeNull();
      }
    }
    // Continue's and Kilo Code's `cli`; pi's and oh-my-pi's `pi-coding-agent`.
    expect(shared.sort()).toEqual(["cli", "pi-coding-agent"]);
  });

  it("knows only long names that are no executable's", () => {
    for (const [alias, face] of Object.entries(PROGRAM_APP_ALIASES)) {
      expect(resolveProgramFace([alias]), alias).toBeNull();
      expect(resolveReportedApp(alias), alias).toBe(face);
    }
  });

  it("detects no executable by a long name or a package's last part", () => {
    for (const app of [
      "claude-code",
      "codex-cli",
      "gemini-cli",
      "github-copilot",
    ]) {
      expect(resolveProgramFace([app]), app).toBeNull();
    }
  });

  it.each([
    "nope",
    "",
    "constructor",
    "__proto__",
    "toString",
    "bash",
    "cli",
    "pi-coding-agent",
  ])("finds nothing for %j", (app) => {
    expect(resolveReportedApp(app)).toBeNull();
  });
});

describe("isShellProgram", () => {
  it.each([
    [["bash"]],
    [["bash", "--norc", "--noprofile"]],
    [["-zsh"]],
    [["/bin/zsh", "-i"]],
    [["zsh", "-f", "-i"]],
    [["fish"]],
    [["sh"]],
    [["dash"]],
    [["ksh"]],
    [["mksh"]],
    [["tcsh"]],
    [["-csh"]],
    [["nu"]],
    [["pwsh"]],
    [["pwsh.exe", "-NoLogo"]],
    [["powershell"]],
    [["xonsh"]],
    [["elvish"]],
    // A script a shell runs is the shell's, as the host sees it.
    [["/bin/sh", "/x/launcher"]],
  ] as const)("takes %j for a shell", (argv) => {
    expect(isShellProgram(argv)).toBe(true);
  });

  it.each([
    [[]],
    [["claude"]],
    [["node", "/x/bin/pi"]],
    [["env", "bash"]],
    [["bashtop"]],
    [["shellcheck"]],
    [["npm exec"]],
    [[""]],
  ] as const)("takes %j for no shell", (argv) => {
    expect(isShellProgram(argv)).toBe(false);
  });

  it("finds no logo for any shell", () => {
    for (const shell of ["bash", "zsh", "fish", "sh", "pwsh", "nu", "xonsh"]) {
      expect(resolveProgramFace([shell]), shell).toBeNull();
    }
  });
});
