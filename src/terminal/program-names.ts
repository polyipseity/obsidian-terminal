/**
 * Which logo (`tab-faces.ts`) a program in a terminal's foreground gets.
 *
 * The PTY host reports the raw argv of the foreground process group's
 * leader (`foreground-program.ts`): `["claude"]`, `["node",
 * "/opt/homebrew/bin/pi"]`, `["/…/Python.app/Contents/MacOS/Python",
 * "/…/bin/vibe"]`. For a script started through its shebang the kernel
 * passes the path the shell ran, so the script's basename is its command's
 * name, and one table of names serves both places: the executable, and the
 * script behind a runtime or a launcher (a wrapper).
 *
 * A program can also name itself with the `app` key of OSC 7501
 * (`resolveReportedApp`): a face's id, or a name of this table.
 *
 * Every word looked up here comes from a terminal, so the tables are maps:
 * no name reaches `Object.prototype`. Nothing here logs or keeps an argv.
 */
import { TAB_FACES, type TabFaceName } from "./tab-faces.js";

/** The names of one program, by which it is found in an argv. */
export interface ProgramNames {
  /** Normalized executable or script names (`normalizeProgramName`). */
  readonly names: readonly string[];
  /** Tried on the normalized name after `names`. Anchored at both ends. */
  readonly pattern?: RegExp;
  /** Package specs after a package runner (`npx`, `bunx`, `uvx`), lowercase, without version. */
  readonly packages?: readonly string[];
}

/**
 * One entry per face, with where its names come from. `null`: deliberately
 * unmapped, reachable only by OSC 7501.
 *
 * Left out on purpose: shells (`bash build.sh` is not a program of a face);
 * launchers of an app that exit at once (`cursor`, `kiro`, `antigravity`,
 * `trae`, `windsurf`); names too generic to stand for one program (`agent`,
 * `cli`, `ds`, `py`, and Command Code's `cmd`, which is the Windows shell);
 * `openai`, the Python SDK's command, and `mariadb`, a brand of its own;
 * `gh copilot`, which would need its first argument read.
 */
export const PROGRAM_NAMES: Readonly<Record<TabFaceName, ProgramNames | null>> =
  Object.freeze({
    // Agents and AI tools.
    amp: {
      // npm @sourcegraph/amp bin `amp`; ~/.amp/bin/amp.
      names: ["amp"],
      packages: ["@sourcegraph/amp"],
    },
    antigravity: {
      // antigravity.google/docs/cli/install: `agy`. `antigravity` is the IDE's launcher.
      names: ["agy"],
    },
    claude: {
      // npm @anthropic-ai/claude-code bin `claude`; brew cask claude-code.
      names: ["claude"],
      packages: ["@anthropic-ai/claude-code"],
    },
    cline: {
      // npm cline bin `cline`.
      names: ["cline"],
      packages: ["cline"],
    },
    codebuddy: {
      // npm @tencent-ai/codebuddy-code bin `cbc`, `codebuddy`, `codebuddy-code`.
      names: ["cbc", "codebuddy", "codebuddy-code"],
      packages: ["@tencent-ai/codebuddy-code"],
    },
    commandcode: {
      // npm command-code bin `cmdc`, `commandcode`, `command-code` (not its `cmd`).
      names: ["cmdc", "command-code", "commandcode"],
      packages: ["command-code"],
    },
    continue: {
      // npm @continuedev/cli bin `cn`.
      names: ["cn"],
      packages: ["@continuedev/cli"],
    },
    cursor: {
      // brew cask cursor-cli binary `cursor-agent`. `cursor` is the IDE's launcher.
      names: ["cursor-agent"],
    },
    deepseek: {
      // Community CLIs only (npm deepseek-tui, deepseek-cli): `deepseek`.
      names: ["deepseek"],
    },
    devin: {
      // brew cask devin-cli binary `devin`; docs.devin.ai/cli.
      names: ["devin"],
    },
    // The executable `gemini` is Gemini CLI's.
    gemini: null,
    geminicli: {
      // npm @google/gemini-cli bin `gemini`; brew formula gemini-cli.
      names: ["gemini"],
      packages: ["@google/gemini-cli"],
    },
    githubcopilot: {
      // npm @github/copilot bin `copilot`; brew cask copilot-cli.
      names: ["copilot"],
      packages: ["@github/copilot"],
    },
    goose: {
      // block/goose download_cli.sh installs `goose`; brew formula block-goose-cli.
      names: ["goose"],
    },
    grok: {
      // docs.x.ai (x.ai/cli/install.sh): `grok`; npm @xai-official/grok bin `grok`.
      names: ["grok"],
      packages: ["@xai-official/grok"],
    },
    hermes: {
      // NousResearch/hermes-agent pyproject.toml scripts `hermes`, `hermes-agent`.
      names: ["hermes", "hermes-agent"],
    },
    junie: {
      // npm @jetbrains/junie bin `junie`.
      names: ["junie"],
      packages: ["@jetbrains/junie", "@jetbrains/junie-cli"],
    },
    kilocode: {
      // npm @kilocode/cli bin `kilo`, `kilocode`.
      names: ["kilo", "kilocode"],
      packages: ["@kilocode/cli"],
    },
    kimi: {
      // MoonshotAI/kimi-cli pyproject.toml scripts `kimi`, `kimi-cli`; npm @moonshot-ai/kimi-code bin `kimi`.
      names: ["kimi", "kimi-cli"],
      packages: ["@moonshot-ai/kimi-code", "kimi-cli"],
    },
    kiro: {
      // brew cask kiro-cli binary `kiro-cli`. `kiro` is the IDE's launcher.
      names: ["kiro-cli"],
    },
    obsidian: {
      // /Applications/Obsidian.app/Contents/MacOS/obsidian-cli, linked as `obsidian`.
      names: ["obsidian", "obsidian-cli"],
    },
    ollama: {
      // brew formula ollama.
      names: ["ollama"],
    },
    omp: {
      // npm @oh-my-pi/pi-coding-agent bin `omp`; ~/.bun/bin/omp.
      names: ["omp"],
      packages: ["@oh-my-pi/pi-coding-agent"],
    },
    openai: {
      // npm @openai/codex bin `codex`; brew cask codex.
      names: ["codex"],
      packages: ["@openai/codex"],
    },
    openclaw: {
      // npm openclaw bin `openclaw`.
      names: ["openclaw"],
      packages: ["openclaw"],
    },
    opencode: {
      // npm opencode-ai bin `opencode`; brew formula opencode.
      names: ["opencode"],
      packages: ["opencode-ai"],
    },
    openhands: {
      // docs.openhands.dev CLI installation: `uv tool install openhands`, run `openhands`.
      names: ["openhands"],
      packages: ["openhands", "openhands-ai"],
    },
    pi: {
      // npm @mariozechner/pi-coding-agent and @earendil-works/pi-coding-agent bin `pi`.
      names: ["pi"],
      packages: [
        "@earendil-works/pi-coding-agent",
        "@mariozechner/pi-coding-agent",
      ],
    },
    qoder: {
      // npm @qoder-ai/qodercli bin `qoder`, `qodercli`.
      names: ["qoder", "qodercli"],
      packages: ["@qoder-ai/qodercli"],
    },
    qwen: {
      // npm @qwen-code/qwen-code bin `qwen`; brew formula qwen-code.
      names: ["qwen"],
      packages: ["@qwen-code/qwen-code"],
    },
    roocode: {
      // RooCodeInc/Roo-Code apps/cli/package.json bin `roo`.
      names: ["roo"],
    },
    trae: {
      // docs.trae.cn: `traecli`; bytedance/trae-agent pyproject.toml script `trae-cli`.
      names: ["trae-cli", "traecli"],
    },
    vibe: {
      // mistralai/mistral-vibe pyproject.toml script `vibe`; brew formula mistral-vibe.
      names: ["vibe"],
      packages: ["mistral-vibe"],
    },
    // No terminal agent: `windsurf` launches the editor.
    windsurf: null,
    // No verified command of its own: the CLI ships inside the IDE plugins.
    zencoder: null,

    // Editors, a multiplexer, monitors and git.
    btop: {
      // brew formula btop.
      names: ["btop"],
    },
    emacs: {
      // brew formula emacs; Emacs.app's binary is `Emacs`.
      names: ["emacs", "emacs-nox", "emacsclient"],
      pattern: /^emacs-[0-9.]+$/u,
    },
    helix: {
      // brew formula helix (binary `hx`); Arch packages it as `helix`.
      names: ["helix", "hx"],
    },
    htop: {
      // brew formula htop.
      names: ["htop"],
    },
    lazygit: {
      // brew formula lazygit.
      names: ["lazygit"],
    },
    micro: {
      // brew formula micro.
      names: ["micro"],
    },
    neovim: {
      // brew formula neovim (binary `nvim`).
      names: ["nvim"],
    },
    tmux: {
      // brew formula tmux.
      names: ["tmux"],
    },
    vim: {
      // brew formula vim; vim(1).
      names: ["gvim", "mvim", "rvim", "vi", "view", "vim", "vimdiff"],
    },

    // Runtimes and their prompts.
    bun: {
      // ~/.bun/bin/bun; `bunx` is a link to it.
      names: ["bun", "bunx"],
    },
    deno: {
      // brew formula deno.
      names: ["deno"],
    },
    julia: {
      // brew formula julia.
      names: ["julia"],
    },
    lua: {
      // brew formulae lua, luajit; Debian's lua5.4.
      names: ["lua", "luajit"],
      pattern: /^lua(?:jit)?-?[0-9]+(?:\.[0-9]+)*$/u,
    },
    node: {
      // Node.js; `nodejs` is Debian's old name.
      names: ["node", "nodejs"],
    },
    python: {
      // macOS framework builds report …/Python.app/Contents/MacOS/Python.
      names: ["bpython", "ipython", "ipython3", "ptpython", "python"],
      pattern: /^(?:python|pypy)[0-9]*(?:\.[0-9]+)*t?$/u,
    },
    r: {
      // brew formula r (the command is `R`).
      names: ["r", "radian", "rscript"],
    },
    ruby: {
      // brew formula ruby.
      names: ["irb", "pry", "ruby"],
      pattern: /^ruby[0-9.]+$/u,
    },

    // Database clients.
    duckdb: {
      // brew formula duckdb.
      names: ["duckdb"],
    },
    mongosh: {
      // npm mongosh bin `mongosh`; `mongo` is the legacy shell.
      names: ["mongo", "mongosh"],
      packages: ["mongosh"],
    },
    mysql: {
      // brew formula mysql-client; mycli.
      names: ["mycli", "mysql"],
    },
    psql: {
      // brew formula postgresql (bin `psql`); pgcli.
      names: ["pgcli", "psql"],
    },
    redis: {
      // brew formula redis.
      names: ["iredis", "redis-cli", "redis-server"],
    },
    sqlite: {
      // brew formula sqlite (binary `sqlite3`).
      names: ["litecli", "sqlite", "sqlite3"],
    },
  });

/** How a wrapper is read: what follows it before the program it runs. */
export interface ProgramWrapper {
  /** Words after the wrapper that are not the program: `run`, `exec`, `x`, `dlx`, `tool`. */
  readonly skip: readonly string[];
  /** Options whose value is the next word, as `-u` in `sudo -u postgres psql`. */
  readonly values?: readonly string[];
  /** `-m <module>` names the program. */
  readonly module?: true;
}

const NO_SKIP: readonly string[] = Object.freeze([]);

/** Node's options whose value is the next word. */
const NODE_VALUES: readonly string[] = Object.freeze(["-r", "--require"]);

/** uv's options whose value is the next word. */
const UV_VALUES: readonly string[] = Object.freeze([
  "--from",
  "--python",
  "--with",
]);

/**
 * Programs that run another, by their normalized name. Python's names are
 * wrappers too, through the `python` entry's names and pattern
 * (`python3.12`, `Python`, `pypy3`), with `-m`.
 */
export const PROGRAM_WRAPPERS: Readonly<Record<string, ProgramWrapper>> =
  Object.freeze({
    bun: { skip: ["run", "x"] },
    bunx: { skip: NO_SKIP },
    caffeinate: { skip: NO_SKIP },
    command: { skip: NO_SKIP },
    deno: { skip: ["run"] },
    doas: { skip: NO_SKIP, values: ["-u"] },
    env: { skip: NO_SKIP, values: ["-u"] },
    exec: { skip: NO_SKIP },
    lua: { skip: NO_SKIP },
    luajit: { skip: NO_SKIP },
    nice: { skip: NO_SKIP, values: ["-n"] },
    nohup: { skip: NO_SKIP },
    node: { skip: NO_SKIP, values: NODE_VALUES },
    nodejs: { skip: NO_SKIP, values: NODE_VALUES },
    npx: { skip: NO_SKIP, values: ["-p", "--package"] },
    pipx: { skip: ["run"] },
    pnpm: { skip: ["dlx", "exec"] },
    ruby: { skip: NO_SKIP },
    sudo: { skip: NO_SKIP, values: ["-g", "-u"] },
    time: { skip: NO_SKIP },
    uv: { skip: ["run", "tool"], values: UV_VALUES },
    uvx: { skip: NO_SKIP, values: UV_VALUES },
    yarn: { skip: ["dlx", "exec"] },
  });

/** How a name that resolves to the `python` face is read. */
const PYTHON_WRAPPER: ProgramWrapper = Object.freeze({
  module: true,
  skip: NO_SKIP,
  values: Object.freeze(["-W", "-X"]),
});

/** How many words of an argv are looked up: a wrapper, a wrapper, a program. */
const ROUNDS = 3;

/** The extensions of an executable, taken off any name. */
const EXECUTABLE_EXTENSIONS = /\.(?:exe|cmd)$/u;

/**
 * The extensions of a script, taken off only inside an installed package:
 * there a file is a package's own command (`…/node_modules/@openai/codex/bin/codex.js`),
 * elsewhere it is the user's own script (`node r.js`, `python view.py`).
 */
const SCRIPT_EXTENSIONS = /\.(?:js|mjs|cjs|py)$/u;

/** A path through a directory of installed packages. */
const PACKAGE_DIRECTORY =
  /(?:^|[/\\])(?:node_modules|site-packages|dist-packages)[/\\]/u;

/**
 * `NAME=value`, as `env` takes it. The PTY host sends `_=` in its place, which
 * this must keep matching, and `=` for other names, which it must not match.
 * The `-=` it sends for an option with a `=` is read as an option before this
 * is tried.
 */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

/** The options after which no program follows, only code. */
const CODE_OPTIONS: ReadonlySet<string> = new Set(["-c", "-e", "-p"]);

/** Every face's id. */
const FACE_IDS: ReadonlySet<string> = new Set(Object.keys(TAB_FACES));

/** Whether `value` is the id of a face. */
function isTabFaceName(value: string): value is TabFaceName {
  return FACE_IDS.has(value);
}

/** Every face with its entry, in the order of `TAB_FACES`. */
function entries(): readonly (readonly [TabFaceName, ProgramNames | null])[] {
  return Object.keys(TAB_FACES)
    .filter(isTabFaceName)
    .map((face): readonly [TabFaceName, ProgramNames | null] => [
      face,
      PROGRAM_NAMES[face],
    ]);
}

/**
 * Names an OSC 7501 `app` may give that no executable has: a program's
 * long name. The last part of every package in the table is one too
 * (`claude-code`, `gemini-cli`), where one face alone has it: `cli` and
 * `pi-coding-agent` are two programs' packages and name neither.
 */
export const PROGRAM_APP_ALIASES: Readonly<Record<string, TabFaceName>> =
  Object.freeze({
    // Codex CLI, its name written out.
    "codex-cli": "openai",
    // GitHub Copilot, its name written out.
    "github-copilot": "githubcopilot",
  });

/** The last part of a package spec: `@scope/name` is `name`. */
function packageBase(spec: string): string {
  return spec.slice(spec.lastIndexOf("/") + 1);
}

/**
 * The lookups, built once. A name or a package under two faces is a
 * mistake in the table: it throws here, as the module loads.
 */
const LOOKUP = ((): {
  readonly apps: ReadonlyMap<string, TabFaceName>;
  readonly names: ReadonlyMap<string, TabFaceName>;
  readonly packages: ReadonlyMap<string, TabFaceName>;
  readonly patterns: readonly (readonly [RegExp, TabFaceName])[];
  readonly wrappers: ReadonlyMap<string, ProgramWrapper>;
} => {
  const names = new Map<string, TabFaceName>(),
    packages = new Map<string, TabFaceName>(),
    patterns: (readonly [RegExp, TabFaceName])[] = [],
    // Mutable: a base two faces share is dropped, as `null`.
    bases = new Map<string, TabFaceName | null>(),
    add = (
      map: Map<string, TabFaceName>,
      key: string,
      face: TabFaceName,
    ): void => {
      const other = map.get(key);
      if (other !== undefined && other !== face) {
        throw new Error(`"${key}" names both ${other} and ${face}`);
      }
      map.set(key, face);
    };
  for (const [face, entry] of entries()) {
    if (entry === null) continue;
    for (const name of entry.names) add(names, name, face);
    for (const spec of entry.packages ?? []) {
      add(packages, spec, face);
      const base = packageBase(spec),
        other = bases.get(base);
      bases.set(base, other === undefined || other === face ? face : null);
    }
    if (entry.pattern) patterns.push([entry.pattern, face]);
  }
  const apps = new Map<string, TabFaceName>();
  for (const [base, face] of bases) {
    // A base that is another face's name is that face's, as it is looked up first.
    if (face !== null && (names.get(base) ?? face) === face) {
      apps.set(base, face);
    }
  }
  for (const [alias, face] of Object.entries(PROGRAM_APP_ALIASES)) {
    add(apps, alias, face);
  }
  return {
    apps,
    names,
    packages,
    patterns,
    wrappers: new Map(Object.entries(PROGRAM_WRAPPERS)),
  };
})();

/**
 * A word of an argv as the tables name programs: its basename on `/` and
 * `\`, lowercase, one leading `-` off (a login shell's `-zsh`), and one of
 * `.exe .cmd` off. One of `.js .mjs .cjs .py` comes off only for a file
 * inside `node_modules`, `site-packages` or `dist-packages`, so a script of
 * the user's that shares a program's name keeps its extension and names no
 * program.
 *
 * @param token an argv word
 * @returns the name to look up
 */
export function normalizeProgramName(token: string): string {
  const base = token.slice(
      Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\")) + 1,
    ),
    name = base.toLowerCase().replace(/^-/u, "");
  if (EXECUTABLE_EXTENSIONS.test(name)) {
    return name.replace(EXECUTABLE_EXTENSIONS, "");
  }
  return PACKAGE_DIRECTORY.test(token)
    ? name.replace(SCRIPT_EXTENSIONS, "")
    : name;
}

/** The shells, by their normalized names. None is in the table or a wrapper. */
const SHELL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "csh",
  "dash",
  "elvish",
  "fish",
  "ksh",
  "mksh",
  "nu",
  "powershell",
  "pwsh",
  "sh",
  "tcsh",
  "xonsh",
  "zsh",
]);

/**
 * Whether a detected argv is a shell's: its first word names one, as
 * `bash`, `/bin/zsh`, a login shell's `-zsh` or `pwsh.exe`. A script that a
 * shell runs (`sh /x/launcher`) is the shell's too. An empty argv is not.
 *
 * @param argv the argv, raw, as the host reports it
 * @returns whether a shell is in front
 */
export function isShellProgram(argv: readonly string[]): boolean {
  const first = argv[0];
  return first !== undefined && SHELL_NAMES.has(normalizeProgramName(first));
}

/** A package spec without its version: `@scope/name@1.2` is `@scope/name`. */
function packageOf(token: string): string {
  const lower = token.toLowerCase(),
    at = lower.indexOf("@", 1);
  return at === -1 ? lower : lower.slice(0, at);
}

/** The face of a normalized name, by its names first and then the patterns. */
function faceOfName(name: string): TabFaceName | null {
  const named = LOOKUP.names.get(name);
  if (named !== undefined) return named;
  for (const [pattern, face] of LOOKUP.patterns) {
    if (pattern.test(name)) return face;
  }
  return null;
}

/**
 * The face of a detected argv.
 *
 * Up to three words are looked up, each after the one before it if that
 * was a wrapper (`node`, `npx`, `env`, `sudo`, Python, …). After a wrapper,
 * options, `NAME=value` and the wrapper's own words (`run`, `x`) are
 * skipped, and so is the value of an option the wrapper lists in `values`;
 * Python's `-m` names the module, and `-c`, `-e` or `-p` mean code
 * follows. A wrapper that has a face of its own (`node`, `python`, `bun`,
 * `deno`, `ruby`, `lua`) is the answer when nothing behind it is known, so
 * `node server.js` shows Node.js and a known script always wins over its
 * runtime.
 *
 * @param argv the argv, raw, as the host reports it
 * @returns the face, or `null` for a miss, a shell or an empty argv
 */
export function resolveProgramFace(
  argv: readonly string[],
): TabFaceName | null {
  let fallback: TabFaceName | null = null,
    index = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const token = argv[index];
    if (token === undefined) return fallback;
    const packaged = LOOKUP.packages.get(packageOf(token));
    if (packaged !== undefined) return packaged;
    const name = normalizeProgramName(token),
      found = faceOfName(name),
      wrapper =
        LOOKUP.wrappers.get(name) ??
        (found === "python" ? PYTHON_WRAPPER : null);
    if (wrapper === null) return found ?? fallback;
    fallback ??= found;
    for (index++; index < argv.length; index++) {
      const next = argv[index] ?? "";
      if (next.startsWith("-")) {
        if (wrapper.module === true && next === "-m") {
          const module = argv[index + 1];
          return (
            (module === undefined
              ? null
              : faceOfName(normalizeProgramName(module.replace(/_/gu, "-")))) ??
            fallback
          );
        }
        if (wrapper.values?.includes(next) === true) {
          index++;
          continue;
        }
        if (CODE_OPTIONS.has(next)) return fallback;
        continue;
      }
      if (ASSIGNMENT.test(next) || wrapper.skip.includes(next.toLowerCase())) {
        continue;
      }
      break;
    }
  }
  return fallback;
}

/**
 * The face of an OSC 7501 `app` key: a face's id, as it is, or else a name
 * of the table, as a detected executable would be read, or a program's long
 * name ({@link PROGRAM_APP_ALIASES}, and the last part of its package). So
 * `app=codex` and `app=codex-cli` show OpenAI's logo, `app=claude-code`
 * Claude's, and `app=gemini` Gemini's, while a detected executable `gemini`
 * shows Gemini CLI's.
 *
 * @param app what the program named itself
 * @returns the face, or `null`
 */
export function resolveReportedApp(app: string): TabFaceName | null {
  const key = app.toLowerCase();
  if (isTabFaceName(key)) return key;
  return resolveProgramFace([key]) ?? LOOKUP.apps.get(key) ?? null;
}
