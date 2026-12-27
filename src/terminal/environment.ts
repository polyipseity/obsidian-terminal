import {
  Platform,
  deopaque,
  dynamicRequire,
  lazyInit,
} from "@polyipseity/obsidian-plugin-library";
import { BUNDLE } from "../imports.js";
import {
  DEFAULT_PYTHONIOENCODING,
  TERM_PROGRAM,
  TERM_PROGRAM_VERSION,
} from "../magic.js";
import { spawnPromise } from "../utils.js";

const childProcess = dynamicRequire<typeof import("node:child_process")>(
    BUNDLE,
    "node:child_process",
  ),
  fsPromises = dynamicRequire<typeof import("node:fs/promises")>(
    BUNDLE,
    "node:fs/promises",
  ),
  process = dynamicRequire<typeof import("node:process")>(
    BUNDLE,
    "node:process",
  );

export const SANITIZED_ENV_KEYS: ReadonlySet<string> = new Set([
  "TMUX",
  "TMUX_PANE",
  "STY",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
]);
export const SANITIZED_ENV_PREFIXES: readonly string[] = ["VSCODE_", "ZED_"];

/** Fixed environment variables applied to all spawned processes.
 *
 *  Terminal/UI capabilities:
 *  - `COLORTERM: "truecolor"`: advertises true-color (24-bit) support; tools like
 *    Claude Code, neovim, and many TUIs probe this to enable full-color output.
 *  - `TERM: "xterm-256color"`: indicates 256-color xterm-compatible terminal support
 *    for Unix/Linux shells and terminal applications.
 *  - `TERM_PROGRAM`: identifies this as obsidian-terminal,
 *    replacing parent terminal identification (e.g., "iTerm", "vscode").
 *  - `TERM_PROGRAM_VERSION`: version identifier for compatibility checks.
 *
 *  Encoding:
 *  - `PYTHONIOENCODING`: ensures Python UTF-8 output with safe fallback handling.
 */
export const FIXED_ENV: Readonly<Record<string, string>> = {
  COLORTERM: "truecolor",
  PYTHONIOENCODING: DEFAULT_PYTHONIOENCODING,
  TERM: "xterm-256color",
  TERM_PROGRAM,
  TERM_PROGRAM_VERSION,
};

/** Fixed environment variables for external terminal emulators.
 *
 *  Currently empty as a placeholder. External terminals should use
 *  the system's inherited environment without plugin-specific overrides.
 */
export const FIXED_ENV_EXTERNAL: Readonly<Record<string, string>> = {};

/** Environment for system PATH discovery on macOS.
 *  Empty PATH ensures path_helper returns only system entries. */
export const DARWIN_PATH_HELPER_ENV: Readonly<Record<string, string>> = {
  PATH: "",
};

/** Options for {@link applyEnv}. */
export interface ApplyEnvOptions {
  /** Base environment to start from. Defaults to `process.env` if not provided. */
  base?: NodeJS.ProcessEnv;
  /** User-defined profile environment variable entries to apply. */
  profile?: readonly (readonly [string, string])[];
  /** Fixed variable mode. `"default"` applies terminal capabilities. */
  fixed?: "default" | "external";
}

/** Parses the output of `/usr/libexec/path_helper -s` on macOS.
 *  Output format: `PATH="entry1:entry2:..."; export PATH;` */
export function parseDarwinPathHelper(output: string): string[] {
  const match = output.match(/PATH="([^"]*)"/);
  return match?.[1]?.split(":").filter(Boolean) ?? [];
}

/** Parses a `PATH` entry from `/etc/environment` (Debian/Ubuntu/PAM-based distros). */
export function parseEtcEnvironment(content: string): string[] {
  const match = content.match(/^PATH="?([^"\n]*)"?/m);
  return match?.[1]?.split(":").filter(Boolean) ?? [];
}

/** Parses the output of `getconf PATH` (POSIX fallback). */
export function parseGetconfOutput(output: string): string[] {
  return output.trim().split(":").filter(Boolean);
}

/** Parses `PATH` entries from `reg query` output on Windows.
 *  Handles both `REG_SZ` and `REG_EXPAND_SZ` value types. */
export function parseWindowsRegistryPath(output: string): string[] {
  const match = output.match(/Path\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)/i);
  return match?.[1]?.trim().split(";").filter(Boolean) ?? [];
}

/** Expands `%VAR%` patterns in a Windows path string using the given environment. */
export function expandWindowsVars(
  path: string,
  env: NodeJS.ProcessEnv,
): string {
  return path.replace(/%([^%]+)%/g, (_, key: string) => env[key] ?? "");
}

/** Merges `additional` PATH entries into `base`, skipping duplicates.
 *  The `base` entries retain their original order and priority.
 *  Entries from `additional` that aren't already in `base` are appended.
 *  When `caseInsensitive` is `true` (Windows), comparison folds to lower-case. */
export function mergePathEntries(
  base: readonly string[],
  additional: readonly string[],
  caseInsensitive: boolean,
): string[] {
  const entries = [...base];
  const entrySet = caseInsensitive
    ? new Set(entries.map((e) => e.toLowerCase()))
    : new Set(entries);
  for (const entry of additional) {
    const check = caseInsensitive ? entry.toLowerCase() : entry;
    if (!entrySet.has(check)) {
      entries.push(entry);
      entrySet.add(check);
    }
  }
  return entries;
}

/** Lazily resolves the canonical system PATH on first call.
 *
 *  GUI apps (Obsidian via Finder / Start Menu) often inherit a minimal PATH
 *  that is missing entries the user expects in a terminal, or has the wrong
 *  entry order.  We cache the canonical system PATH until an explicit recheck
 *  invalidates it, using it as the base for the PTY environment and appending
 *  any unique inherited entries.
 *  This ensures the canonical ordering (e.g. /usr/local/bin before /usr/bin
 *  on macOS) is respected.  Linux mostly keeps the inherited order instead
 *  (see `sanitizeEnv`).
 *
 *  - macOS:   /usr/libexec/path_helper -s  (reads /etc/paths + /etc/paths.d/*)
 *  - Linux:   reads /etc/environment (the PAM default)
 *  - Windows: reg query of the System + User PATH from the registry */
let getSystemPath = lazyInit(() => resolveSystemPath()),
  systemPathGeneration = 0;

/** Generation of the PATH cache; reading it never resolves the environment. */
export function getSystemPathGeneration(): number {
  return systemPathGeneration;
}

/** Makes the next environment read resolve PATH again after an install. */
export function invalidateSystemPath(): void {
  systemPathGeneration++;
  getSystemPath = lazyInit(() => resolveSystemPath());
}

/** Starts system PATH resolution off the spawn path. Startup checks and
 * spawns share the pending work and result until explicit invalidation. */
export function warmSystemPath(): void {
  getSystemPath().catch((error: unknown) => {
    /* @__PURE__ */ self.console.debug(error);
  });
}

async function resolveSystemPath(): Promise<string[]> {
  const platform = deopaque(Platform.CURRENT);
  const process2 = await process;
  try {
    if (platform === "darwin") {
      // path_helper reads /etc/paths and /etc/paths.d/* (SIP-protected).
      // Call with empty PATH so it returns only system entries, not whatever
      // Obsidian inherited.
      const childProcess2 = await childProcess;
      const output = await execToString(
        childProcess2,
        "/usr/libexec/path_helper",
        ["-s"],
        DARWIN_PATH_HELPER_ENV,
      );
      return parseDarwinPathHelper(output);
    }
    if (platform === "linux") {
      // Try /etc/environment first (Debian/Ubuntu/PAM-based distros)
      const [childProcess2, fsPromises2] = await Promise.all([
        childProcess,
        fsPromises,
      ]);
      try {
        const content = await fsPromises2.readFile("/etc/environment", "utf-8");
        const entries = parseEtcEnvironment(content);
        if (entries.length > 0) {
          return entries;
        }
      } catch {
        // File doesn't exist (Arch, Alpine, Fedora, etc.) — try next
      }
      // Fall back to getconf PATH (POSIX, always available)
      try {
        const output = await execToString(
          childProcess2,
          "getconf",
          ["PATH"],
          process2.env,
        );
        const entries = parseGetconfOutput(output);
        if (entries.length > 0) {
          return entries;
        }
      } catch {
        // getconf not available
      }
      return [];
    }
    if (platform === "win32") {
      // Merge System and User PATH from the registry
      const childProcess2 = await childProcess;
      const [systemOut, userOut] = await Promise.all([
        execToString(
          childProcess2,
          "reg",
          [
            "query",
            "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
            "/v",
            "Path",
          ],
          process2.env,
        ).catch(() => ""),
        execToString(
          childProcess2,
          "reg",
          ["query", "HKCU\\Environment", "/v", "Path"],
          process2.env,
        ).catch(() => ""),
      ]);
      return [
        ...parseWindowsRegistryPath(systemOut),
        ...parseWindowsRegistryPath(userOut),
      ].map((p) => expandWindowsVars(p, process2.env));
    }
  } catch {
    // If anything fails, the shell's own init files will still rebuild PATH.
  }
  return [];
}

async function execToString(
  cp: typeof import("node:child_process"),
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const proc = await spawnPromise(() =>
    cp.spawn(cmd, args, {
      env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      windowsHide: true,
    }),
  );
  return new Promise((resolve) => {
    let out = "";
    proc.stdout.on("data", (chunk: Buffer | string) => {
      out += chunk.toString();
    });
    proc.once("close", () => {
      resolve(out);
    });
  });
}

/** Merges `[key, value]` pairs into an environment.
 *
 *  On Windows (and any platform where environment variable names are
 *  case-insensitive), any existing key in `env` that matches an incoming
 *  key case-insensitively is removed *before* the new entries are applied.
 *  This is necessary because Node.js lexicographically sorts env keys and
 *  passes only the first case-insensitive match to the child process; without
 *  the removal the new value could be shadowed.
 *
 *  Returns the same `env` object with the entries applied on top. */
function mergeEnvPairs(
  env: NodeJS.ProcessEnv,
  pairs: readonly (readonly [string, string])[],
): NodeJS.ProcessEnv {
  if (pairs.length === 0) {
    return env;
  }
  if (Platform.CURRENT === "win32") {
    const upperKeys = new Set(pairs.map(([k]) => k.toUpperCase()));
    for (const key of Object.keys(env)) {
      if (upperKeys.has(key.toUpperCase())) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- Remove the case-colliding key from the plain env record.
        delete env[key];
      }
    }
  }
  for (const [key, value] of pairs) {
    // The settings editor can leave an unfinished, empty-named row.
    if (key === "") continue;
    env[key] = value;
  }
  return env;
}

/** The key `env` names `PATH` by, whatever its case; `Path` when absent. */
export function pathEnvKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "Path";
}

async function sanitizeEnv(
  base: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (
      key === "" ||
      SANITIZED_ENV_KEYS.has(key) ||
      SANITIZED_ENV_PREFIXES.some((p) => key.startsWith(p))
    ) {
      continue;
    }
    env[key] = value;
  }
  // Use the canonical system PATH as the base, then append any unique
  // inherited entries.  This ensures correct ordering (/usr/local/bin
  // before /usr/bin on macOS) is preserved from path_helper, rather than
  // letting the GUI app's accidental launch-time order take priority.
  //
  // On Linux that order is no accident: Obsidian inherits the PATH of the
  // user's session, where the user's own folders often come first on purpose.
  // Ubuntu's ~/.profile puts ~/.local/bin in front, so that a program there
  // wins over the system's.  Linux therefore keeps the rule of 3.30.1 and
  // older: replace the PATH only if merging makes it longer.  The rule is
  // crude, as an entry listed twice can hide a missing system entry.  But a
  // stricter one would move the user's folders behind the system's more often.
  const isWin = Platform.CURRENT === "win32";
  const sep = isWin ? ";" : ":";
  const pathKey = isWin ? pathEnvKey(env) : "PATH";
  const currentPath = env[pathKey] ?? "";
  const entries = currentPath.split(sep).filter(Boolean);
  const systemEntries = await getSystemPath();
  const merged = mergePathEntries(systemEntries, entries, isWin);
  if (
    Platform.CURRENT === "linux"
      ? merged.length > entries.length
      : systemEntries.length > 0
  ) {
    env[pathKey] = merged.join(sep);
  }
  return env;
}

/** Applies environment transformations: sanitization, fixed vars, and user profile.
 *
 *  Combines sanitizing (removing terminal/IDE environment leakage), applying
 *  fixed capabilities (COLORTERM, TERM, PYTHONIOENCODING), and merging user-defined
 *  profile variables into a single operation.
 *
 *  @param options sanitization and environment configuration
 *  @returns sanitized and augmented environment */
export async function applyEnv(
  options: ApplyEnvOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const base = options.base ?? (await process).env;
  const env = await sanitizeEnv(base);
  const fixedEnv =
    options.fixed === "external" ? FIXED_ENV_EXTERNAL : FIXED_ENV;
  mergeEnvPairs(env, Object.entries(fixedEnv));
  mergeEnvPairs(env, options.profile ?? []);
  return env;
}
