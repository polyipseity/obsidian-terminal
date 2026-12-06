import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SANITIZED_ENV_KEYS,
  SANITIZED_ENV_PREFIXES,
  applyEnv,
  expandWindowsVars,
  invalidateSystemPath,
  mergePathEntries,
  parseDarwinPathHelper,
  parseEtcEnvironment,
  parseGetconfOutput,
  parseWindowsRegistryPath,
} from "../../../src/terminal/environment.js";

const discovery = vi.hoisted(() => ({
  readFile: vi.fn(),
}));

vi.mock("@polyipseity/obsidian-plugin-library", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@polyipseity/obsidian-plugin-library")
    >();
  return {
    ...actual,
    Platform: { ...actual.Platform, CURRENT: "linux" },
    dynamicRequire: vi.fn((_bundle: unknown, name: string) => {
      if (name === "node:fs/promises") return { readFile: discovery.readFile };
      if (name === "node:process") return { env: {} };
      return {};
    }),
  };
});

vi.mock("../../../src/utils.js", () => ({
  spawnPromise: vi.fn().mockRejectedValue(new Error("getconf unavailable")),
}));

beforeEach(() => {
  discovery.readFile
    .mockReset()
    .mockResolvedValue('PATH="/usr/local/bin:/usr/bin"');
  invalidateSystemPath();
});

// ── macOS: path_helper output ────────────────────────────────────────────

describe("parseDarwinPathHelper", () => {
  it("parses standard path_helper -s output", () => {
    const output = `PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"; export PATH;\n`;
    expect(parseDarwinPathHelper(output)).toEqual([
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]);
  });

  it("parses output with Homebrew and custom paths.d entries", () => {
    const output = `PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/Library/Apple/usr/bin:/Library/Frameworks/Mono.framework/Versions/Current/Commands"; export PATH;\n`;
    expect(parseDarwinPathHelper(output)).toEqual([
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
      "/opt/homebrew/bin",
      "/Library/Apple/usr/bin",
      "/Library/Frameworks/Mono.framework/Versions/Current/Commands",
    ]);
  });

  it("returns empty array for empty PATH", () => {
    const output = `PATH=""; export PATH;\n`;
    expect(parseDarwinPathHelper(output)).toEqual([]);
  });

  it("returns empty array for unexpected output", () => {
    expect(parseDarwinPathHelper("some error message")).toEqual([]);
    expect(parseDarwinPathHelper("")).toEqual([]);
  });

  it("handles single entry", () => {
    const output = `PATH="/usr/bin"; export PATH;\n`;
    expect(parseDarwinPathHelper(output)).toEqual(["/usr/bin"]);
  });
});

// ── Linux: /etc/environment ──────────────────────────────────────────────

describe("parseEtcEnvironment", () => {
  it("parses quoted PATH from Ubuntu/Debian /etc/environment", () => {
    const content = `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin"\n`;
    expect(parseEtcEnvironment(content)).toEqual([
      "/usr/local/sbin",
      "/usr/local/bin",
      "/usr/sbin",
      "/usr/bin",
      "/sbin",
      "/bin",
      "/usr/games",
      "/usr/local/games",
      "/snap/bin",
    ]);
  });

  it("parses unquoted PATH", () => {
    const content = `PATH=/usr/local/bin:/usr/bin:/bin\n`;
    expect(parseEtcEnvironment(content)).toEqual([
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ]);
  });

  it("extracts PATH when other env vars are present", () => {
    const content = `LANG=en_US.UTF-8\nPATH="/usr/local/bin:/usr/bin"\nLOGNAME=foo\n`;
    expect(parseEtcEnvironment(content)).toEqual([
      "/usr/local/bin",
      "/usr/bin",
    ]);
  });

  it("returns empty array when PATH is missing", () => {
    const content = `LANG=en_US.UTF-8\nLOGNAME=foo\n`;
    expect(parseEtcEnvironment(content)).toEqual([]);
  });

  it("returns empty array for empty string", () => {
    expect(parseEtcEnvironment("")).toEqual([]);
  });

  it("handles PATH at the first line", () => {
    const content = `PATH="/usr/bin:/bin"\nLANG=en_US.UTF-8\n`;
    expect(parseEtcEnvironment(content)).toEqual(["/usr/bin", "/bin"]);
  });
});

// ── Linux: getconf PATH fallback ─────────────────────────────────────────

describe("parseGetconfOutput", () => {
  it("parses standard getconf PATH output", () => {
    expect(parseGetconfOutput("/usr/bin:/bin\n")).toEqual(["/usr/bin", "/bin"]);
  });

  it("handles trailing newline and spaces", () => {
    expect(parseGetconfOutput("  /usr/bin:/bin  \n")).toEqual([
      "/usr/bin",
      "/bin",
    ]);
  });

  it("returns empty array for blank output", () => {
    expect(parseGetconfOutput("")).toEqual([]);
    expect(parseGetconfOutput("  \n")).toEqual([]);
  });
});

// ── Windows: registry query output ───────────────────────────────────────

describe("parseWindowsRegistryPath", () => {
  it("parses REG_EXPAND_SZ system PATH", () => {
    const output = `
HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment
    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;%SystemRoot%;%SystemRoot%\\System32\\Wbem;%SYSTEMROOT%\\System32\\WindowsPowerShell\\v1.0\\;C:\\Program Files\\Git\\cmd
`;
    expect(parseWindowsRegistryPath(output)).toEqual([
      "%SystemRoot%\\system32",
      "%SystemRoot%",
      "%SystemRoot%\\System32\\Wbem",
      "%SYSTEMROOT%\\System32\\WindowsPowerShell\\v1.0\\",
      "C:\\Program Files\\Git\\cmd",
    ]);
  });

  it("parses REG_SZ user PATH", () => {
    const output = `
HKEY_CURRENT_USER\\Environment
    Path    REG_SZ    C:\\Users\\dev\\AppData\\Local\\Programs\\Python\\Python311\\;C:\\Users\\dev\\.cargo\\bin
`;
    expect(parseWindowsRegistryPath(output)).toEqual([
      "C:\\Users\\dev\\AppData\\Local\\Programs\\Python\\Python311\\",
      "C:\\Users\\dev\\.cargo\\bin",
    ]);
  });

  it("handles PATH (case-insensitive key) with REG_EXPAND_SZ", () => {
    const output = `
HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment
    PATH    REG_EXPAND_SZ    C:\\Windows\\system32;C:\\Windows
`;
    expect(parseWindowsRegistryPath(output)).toEqual([
      "C:\\Windows\\system32",
      "C:\\Windows",
    ]);
  });

  it("returns empty array for empty/error output", () => {
    expect(parseWindowsRegistryPath("")).toEqual([]);
    expect(
      parseWindowsRegistryPath(
        "ERROR: The system was unable to find the specified registry key or value.",
      ),
    ).toEqual([]);
  });

  it("returns empty array when Path key is absent", () => {
    const output = `
HKEY_CURRENT_USER\\Environment
    TEMP    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Temp
`;
    expect(parseWindowsRegistryPath(output)).toEqual([]);
  });
});

describe("expandWindowsVars", () => {
  const env = {
    SystemRoot: "C:\\Windows",
    SYSTEMROOT: "C:\\Windows",
    USERPROFILE: "C:\\Users\\dev",
  };

  it("expands %SystemRoot% variables", () => {
    expect(expandWindowsVars("%SystemRoot%\\system32", env)).toBe(
      "C:\\Windows\\system32",
    );
  });

  it("expands multiple variables in one string", () => {
    expect(expandWindowsVars("%SystemRoot%\\%USERPROFILE%", env)).toBe(
      "C:\\Windows\\C:\\Users\\dev",
    );
  });

  it("leaves unknown variables as empty strings", () => {
    expect(expandWindowsVars("%UNKNOWN_VAR%\\bin", env)).toBe("\\bin");
  });

  it("returns string unchanged when no variables", () => {
    expect(expandWindowsVars("C:\\Program Files\\Git\\cmd", env)).toBe(
      "C:\\Program Files\\Git\\cmd",
    );
  });
});

// ── PATH merging logic ───────────────────────────────────────────────────

describe("mergePathEntries", () => {
  it("appends missing entries", () => {
    expect(
      mergePathEntries(["/usr/bin"], ["/usr/bin", "/usr/local/bin"], false),
    ).toEqual(["/usr/bin", "/usr/local/bin"]);
  });

  it("preserves order of existing entries", () => {
    expect(mergePathEntries(["/a", "/b"], ["/c", "/a"], false)).toEqual([
      "/a",
      "/b",
      "/c",
    ]);
  });

  it("handles case-insensitive dedup on Windows", () => {
    expect(
      mergePathEntries(
        ["C:\\Windows\\System32"],
        ["c:\\windows\\system32", "C:\\New"],
        true,
      ),
    ).toEqual(["C:\\Windows\\System32", "C:\\New"]);
  });

  it("returns current entries unchanged when system is empty", () => {
    expect(mergePathEntries(["/usr/bin"], [], false)).toEqual(["/usr/bin"]);
  });

  it("returns system entries when current is empty", () => {
    expect(mergePathEntries([], ["/usr/bin", "/bin"], false)).toEqual([
      "/usr/bin",
      "/bin",
    ]);
  });
});

// ── env sanitization ─────────────────────────────────────────────────────

function shouldSanitize(key: string): boolean {
  return (
    SANITIZED_ENV_KEYS.has(key) ||
    SANITIZED_ENV_PREFIXES.some((p) => key.startsWith(p))
  );
}

describe("env key sanitization", () => {
  it("strips TMUX", () => {
    expect(shouldSanitize("TMUX")).toBe(true);
  });
  it("strips STY", () => {
    expect(shouldSanitize("STY")).toBe(true);
  });
  it("strips TERM_PROGRAM", () => {
    expect(shouldSanitize("TERM_PROGRAM")).toBe(true);
  });
  it("strips TERM_PROGRAM_VERSION", () => {
    expect(shouldSanitize("TERM_PROGRAM_VERSION")).toBe(true);
  });
  it("strips VSCODE_ prefixed keys", () => {
    expect(shouldSanitize("VSCODE_GIT_ASKPASS_NODE")).toBe(true);
    expect(shouldSanitize("VSCODE_IPC_HOOK")).toBe(true);
  });
  it("strips ZED_ prefixed keys", () => {
    expect(shouldSanitize("ZED_TERM")).toBe(true);
  });
  it("keeps PATH", () => {
    expect(shouldSanitize("PATH")).toBe(false);
  });
  it("keeps HOME", () => {
    expect(shouldSanitize("HOME")).toBe(false);
  });
  it("keeps TERM", () => {
    expect(shouldSanitize("TERM")).toBe(false);
  });
  it("keeps SHELL", () => {
    expect(shouldSanitize("SHELL")).toBe(false);
  });
});

// ── profile environment variables ──────────────────────────────────────────

describe("applyEnv profile option", () => {
  it.each(["default", "external"] as const)(
    "omits empty names in %s mode without changing other entries",
    async (fixed) => {
      const base = { "": "inherited", VALID: "old" },
        profile: readonly (readonly [string, string])[] = [
          ["", ""],
          ["", "ignored"],
          ["VALID", "kept"],
          ["EMPTY_VALUE", ""],
          ["A=B", "1"],
        ],
        result = await applyEnv({ base, fixed, profile });
      expect(Object.keys(result)).not.toContain("");
      expect(result).toMatchObject({
        VALID: "kept",
        EMPTY_VALUE: "",
        "A=B": "1",
      });
      expect(base).toEqual({ "": "inherited", VALID: "old" });
      expect(profile[0]).toEqual(["", ""]);
    },
  );

  it("merges parsed entries onto the env, overriding existing keys", async () => {
    const result = await applyEnv({
      base: { FOO: "old" },
      profile: [
        ["FOO", "new"],
        ["BAR", "baz"],
      ],
    });
    expect(result["FOO"]).toBe("new");
    expect(result["BAR"]).toBe("baz");
  });

  it("leaves relevant keys unchanged when there are no entries", async () => {
    const result = await applyEnv({
      base: { FOO: "old" },
      profile: [],
    });
    expect(result["FOO"]).toBe("old");
    expect(result["BAR"]).toBeUndefined();
  });

  it("applies the user's value regardless of existing key case on the current platform", async () => {
    // On any platform the user-defined value must end up in the result.
    // On Windows the old lower-case key would additionally be removed first;
    // on other platforms both keys may coexist in the object.
    const result = await applyEnv({
      base: { foo: "old" },
      profile: [["FOO", "new"]],
    });
    expect(result["FOO"]).toBe("new");
  });
});

describe("applyEnv fixed option", () => {
  it("uses default fixed capabilities when omitted", async () => {
    const result = await applyEnv({ base: {} });
    expect(result["COLORTERM"]).toBe("truecolor");
  });

  it("supports external fixed mode", async () => {
    const result = await applyEnv({ base: {}, fixed: "external" });
    expect(result["COLORTERM"]).toBeUndefined();
  });
});

describe("applyEnv system PATH order", () => {
  it("restores canonical order when inherited PATH has the same entries", async () => {
    const result = await applyEnv({
      base: { PATH: "/usr/bin:/usr/local/bin" },
    });
    expect(result["PATH"]).toBe("/usr/local/bin:/usr/bin");
  });

  it("appends unique inherited entries after the canonical system entries", async () => {
    const result = await applyEnv({
      base: { PATH: "/custom/bin:/usr/bin:/usr/local/bin:/custom/bin" },
    });
    expect(result["PATH"]).toBe("/usr/local/bin:/usr/bin:/custom/bin");
  });

  it("keeps an already canonical PATH", async () => {
    const result = await applyEnv({
      base: { PATH: "/usr/local/bin:/usr/bin" },
    });
    expect(result["PATH"]).toBe("/usr/local/bin:/usr/bin");
  });

  it("adds system entries when inherited PATH is absent", async () => {
    const result = await applyEnv({ base: {} });
    expect(result["PATH"]).toBe("/usr/local/bin:/usr/bin");
  });

  it.each(["", "LANG=en_US.UTF-8"])(
    "preserves inherited PATH when discovery returns no PATH (%j)",
    async (content) => {
      discovery.readFile.mockResolvedValue(content);
      const inherited = ":/custom/bin:/custom/bin:";
      const result = await applyEnv({ base: { PATH: inherited } });
      expect(result["PATH"]).toBe(inherited);
    },
  );

  it("leaves PATH absent when system discovery fails", async () => {
    discovery.readFile.mockRejectedValue(new Error("no /etc/environment"));
    const result = await applyEnv({ base: {} });
    expect(result).not.toHaveProperty("PATH");
  });

  it("preserves the user's profile PATH override", async () => {
    const result = await applyEnv({
      base: { PATH: "/usr/bin:/usr/local/bin" },
      profile: [["PATH", "/profile/bin"]],
    });
    expect(result["PATH"]).toBe("/profile/bin");
  });
});
