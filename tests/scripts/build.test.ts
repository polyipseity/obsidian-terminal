// @vitest-environment node

import type { BuildOptions } from "esbuild";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";
import * as v from "valibot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Integration tests for scripts/build.mjs — uses mocked esbuild
// to verify top-level behaviour such as writing a metafile and
// calling watch in dev mode.

function createSpawnMock() {
  return vi.fn().mockImplementation(() => {
    const obj = {
      once(event: string, cb: (code: number, signal: null) => void) {
        if (event === "exit")
          setImmediate(() => {
            cb(0, null);
          });
        return obj;
      },
    };
    return obj;
  });
}

/** Set up the identity file and deterministic child-process results. */
async function setupProject(project: string): Promise<void> {
  await fs.writeFile(
    path.join(project, "manifest.json"),
    JSON.stringify({ id: "test-plugin" }),
  );
  vi.doMock("which", () => ({
    __esModule: true,
    default: vi.fn().mockResolvedValue("bunx"),
  }));
  vi.doMock("node:child_process", () => ({
    execFile: vi.fn(),
    spawn: createSpawnMock(),
  }));
}

describe("scripts/build.mjs", () => {
  let cwd: string;
  beforeEach(() => {
    vi.resetModules();
    cwd = process.cwd();
  });
  afterEach(() => {
    process.chdir(cwd);
    process.argv.splice(2, 1);
    vi.restoreAllMocks();
  });

  it("writes metafile and logs errors when rebuild returns errors and metafile", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "build-proj-"));

    const fakeMetafile = { inputs: { "a.js": {} } };
    const fakeError = { text: "err" };
    const rebuildMock = vi.fn().mockResolvedValue({
      errors: [fakeError],
      warnings: [],
      metafile: fakeMetafile,
    });
    const disposeMock = vi.fn();
    vi.doMock("esbuild", () => ({
      analyzeMetafile: vi.fn().mockResolvedValue("ANALYSIS"),
      formatMessages: vi.fn().mockResolvedValue(["formatted error"]),
      context: vi.fn().mockResolvedValue({
        rebuild: rebuildMock,
        dispose: disposeMock,
      }),
    }));

    await setupProject(project);

    const cwd = process.cwd();
    process.chdir(project);

    // Spy on console to prevent noisy test output and assert logged messages
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/build.mjs");
    } finally {
      process.chdir(cwd);
    }

    const esbuild = vi.mocked(await import("esbuild"));

    expect(rebuildMock).toHaveBeenCalled();
    expect(disposeMock).toHaveBeenCalled();
    expect(esbuild.analyzeMetafile).toHaveBeenCalled();
    expect(esbuild.analyzeMetafile).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: expect.anything() satisfies unknown as unknown,
      }),
      expect.anything(),
    );
    expect(esbuild.formatMessages).toHaveBeenCalled();

    // verify the module logged analyzeMetafile output and formatted errors
    expect(logSpy).toHaveBeenCalledWith("ANALYSIS");
    expect(errSpy).toHaveBeenCalledWith("formatted error");

    const mf = v.parse(
      v.pipe(v.string(), v.parseJson()),
      await fs.readFile(path.join(project, "metafile.json"), "utf-8"),
    );
    expect(mf).toEqual(fakeMetafile);
  });

  it("calls watch when argv contains 'dev'", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "build-proj-"));
    process.chdir(project);

    await setupProject(project);

    const watch = vi.fn();
    const context = vi.fn().mockResolvedValue({ watch, dispose: vi.fn() });
    vi.doMock("esbuild", () => ({
      analyzeMetafile: vi.fn(),
      formatMessages: vi.fn(),
      context,
    }));

    process.argv[2] = "dev";

    await import("../../scripts/build.mjs");

    expect(watch).toHaveBeenCalled();

    process.argv.splice(2, 1);
  });

  it("injects the library's popout-safe timers into the build", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "build-proj-"));
    await setupProject(project);
    process.chdir(project);

    const context = vi
      .fn<(options: BuildOptions) => unknown>()
      .mockResolvedValue({ watch: vi.fn() });
    vi.doMock("esbuild", () => ({
      analyzeMetafile: vi.fn(),
      formatMessages: vi.fn(),
      context,
    }));
    process.argv[2] = "dev";

    // Load the build only after esbuild is mocked and dev mode is set.
    await import("../../scripts/build.mjs");

    expect(context.mock.calls[0]?.[0].inject).toEqual([
      "@polyipseity/obsidian-plugin-library/inject",
    ]);
  });

  it("configures esbuild to reject undefined imports", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "build-proj-"));
    await setupProject(project);
    process.chdir(project);
    process.argv[2] = "dev";

    const context = vi.fn().mockResolvedValue({ watch: vi.fn() });
    vi.doMock("esbuild", () => ({
      analyzeMetafile: vi.fn(),
      formatMessages: vi.fn(),
      context,
    }));

    // Import after setting the mock so the script uses this context.
    await import("../../scripts/build.mjs");

    expect(context).toHaveBeenCalledWith(
      expect.objectContaining({
        logOverride: { "import-is-undefined": "error" },
      }),
    );
  });

  it("promotes esbuild's undefined import warning to a build error", async () => {
    vi.doUnmock("esbuild");
    vi.resetModules();
    // Import after clearing the mock to exercise the installed esbuild.
    const { build } = await import("esbuild");
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "build-proj-"));
    const entry = path.join(project, "entry.mjs");
    await fs.writeFile(path.join(project, "dep.mjs"), "export const a = 1;");
    await fs.writeFile(
      entry,
      'import * as d from "./dep.mjs"; export const b = d.missing;',
    );

    const options = {
      entryPoints: [entry],
      bundle: true,
      write: false,
      logLevel: "silent",
    } satisfies BuildOptions;
    await expect(
      build({ ...options, logOverride: { "import-is-undefined": "error" } }),
    ).rejects.toMatchObject({ errors: [{ id: "import-is-undefined" }] });
    const { warnings } = await build(options);
    expect(warnings).toContainEqual(
      expect.objectContaining({ id: "import-is-undefined" }),
    );
  });

  it("rejects undefined imports inside node_modules, where esbuild hides the warning", async () => {
    vi.doUnmock("esbuild");
    vi.resetModules();
    // Import after clearing the mock to exercise the installed esbuild.
    const { build } = await import("esbuild");
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "build-proj-"));
    const entry = path.join(project, "entry.mjs");
    const lib = path.join(project, "node_modules", "lib");
    await fs.mkdir(lib, { recursive: true });
    await fs.writeFile(
      path.join(lib, "package.json"),
      '{"name":"lib","type":"module","exports":"./index.mjs"}',
    );
    await fs.writeFile(path.join(lib, "dep.mjs"), "export const a = 1;");
    await fs.writeFile(
      path.join(lib, "index.mjs"),
      'import * as d from "./dep.mjs"; export const b = d.missing;',
    );
    await fs.writeFile(entry, 'import { b } from "lib"; export { b };');

    const options = {
      entryPoints: [entry],
      bundle: true,
      write: false,
      logLevel: "silent",
    } satisfies BuildOptions;
    await expect(
      build({ ...options, logOverride: { "import-is-undefined": "error" } }),
    ).rejects.toMatchObject({ errors: [{ id: "import-is-undefined" }] });
    const { warnings } = await build(options);
    // esbuild hides this warning inside node_modules, so the build uses an override.
    expect(warnings).not.toContainEqual(
      expect.objectContaining({ id: "import-is-undefined" }),
    );
  });

  it("logs warnings when rebuild returns warnings and no metafile", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    const project = await fs.mkdtemp(path.join(os.tmpdir(), "build-proj-"));
    const fakeWarning = { text: "warn" };

    const fakeMetafile = { inputs: { "a.js": {} } };
    const context = vi.fn().mockResolvedValue({
      rebuild: vi.fn().mockResolvedValue({
        errors: [],
        warnings: [fakeWarning],
        metafile: fakeMetafile,
      }),
      dispose: vi.fn(),
    });

    const formatMessages = vi.fn().mockResolvedValue(["formatted warn"]);
    const analyzeMetafile = vi.fn();

    vi.doMock("esbuild", () => ({
      analyzeMetafile,
      formatMessages,
      context,
    }));

    await setupProject(project);

    process.chdir(project);

    await import("../../scripts/build.mjs");

    const esbuild = vi.mocked(await import("esbuild"));

    expect(esbuild.formatMessages).toHaveBeenCalled();
    // formatMessages should be called with warnings and kind 'warning'
    const calls = esbuild.formatMessages.mock.calls;
    expect(calls.some((c) => c[1].kind === "warning")).toBe(true);

    expect(warnSpy).toHaveBeenCalledWith("formatted warn");
  });

  it("removes existing built files (main + styles) before building", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "build-proj-"));
    const mainFile = path.join(project, "main.js");
    const stylesFile = path.join(project, "styles.css");

    // create stale build artifacts that should be removed
    await fs.writeFile(mainFile, "stale");
    await fs.writeFile(stylesFile, "stale");

    await setupProject(project);

    const fakeMetafile = { inputs: { "a.js": {} } };
    const context = vi.fn().mockResolvedValue({
      rebuild: vi.fn().mockResolvedValue({
        errors: [],
        warnings: [],
        metafile: fakeMetafile,
      }),
      dispose: vi.fn(),
    });
    vi.doMock("esbuild", () => ({
      analyzeMetafile: vi.fn(),
      formatMessages: vi.fn(),
      context,
    }));

    vi.spyOn(console, "log").mockImplementation(() => {});
    const cwd = process.cwd();
    process.chdir(project);
    try {
      await import("../../scripts/build.mjs");
    } finally {
      process.chdir(cwd);
    }

    expect(
      await fs
        .stat(mainFile)
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
    expect(
      await fs
        .stat(stylesFile)
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
  });

  it("logs a warning and continues when removing previous build files fails", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "build-proj-"));

    await setupProject(project);

    // Mock rm to fail while preserving other fs/promises functions (readFile is used by utils.PACKAGE_ID)
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal();
      return Object.assign({}, actual, {
        rm: vi.fn().mockRejectedValue(new Error("boom")),
      });
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    const fakeMetafile = { inputs: { "a.js": {} } };
    const context = vi.fn().mockResolvedValue({
      rebuild: vi.fn().mockResolvedValue({
        errors: [],
        warnings: [],
        metafile: fakeMetafile,
      }),
      dispose: vi.fn(),
    });
    vi.doMock("esbuild", () => ({
      analyzeMetafile: vi.fn(),
      formatMessages: vi.fn(),
      context,
    }));

    const cwd = process.cwd();
    process.chdir(project);
    try {
      await import("../../scripts/build.mjs");
    } finally {
      process.chdir(cwd);
    }

    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to remove previous build output, proceeding anyway:",
      expect.any(Error),
    );
  });
});

function svelteVersions(lock: string): readonly string[] {
  const entries = /"(?:[^"\r\n]+\/)?svelte"\s*:\s*\[\s*"svelte@([^"\s]+)"/g;
  return Array.from(lock.matchAll(entries)).flatMap((match) => match.slice(1));
}

function checkSvelteRuntime(
  pluginLock: string,
  vendorLock: string,
): string | null {
  const pluginVersions = new Set(svelteVersions(pluginLock));
  const vendorVersions = new Set(svelteVersions(vendorLock));
  const [runtime] = pluginVersions;
  const [compiler] = vendorVersions;
  const fix =
    "Move the plugin's svelte range and lockfile together with the vendor's.";
  if (pluginVersions.size !== 1 || runtime === undefined) {
    return `Expected one plugin svelte version, found ${String(pluginVersions.size)}. ${fix}`;
  }
  if (vendorVersions.size !== 1 || compiler === undefined) {
    return `Expected one vendor svelte version, found ${String(vendorVersions.size)}. ${fix}`;
  }
  if (!semver.gte(runtime, compiler)) {
    return `Plugin svelte ${runtime} is older than vendor compiler ${compiler}. ${fix}`;
  }
  return null;
}

describe("bundled Svelte runtime", () => {
  it("resolves one svelte, no older than the vendored library's compiler", async () => {
    const [pluginLock, vendorLock] = await Promise.all([
      fs.readFile(
        fileURLToPath(new URL("../../bun.lock", import.meta.url)),
        "utf8",
      ),
      fs.readFile(
        fileURLToPath(
          new URL(
            "../../vendor/obsidian-plugin-library/bun.lock",
            import.meta.url,
          ),
        ),
        "utf8",
      ),
    ]);
    expect(checkSvelteRuntime(pluginLock, vendorLock)).toBeNull();
  });

  it("resolves the same svelte runtime for the plugin and the vendored library", async () => {
    const pluginRequire = createRequire(
      fileURLToPath(new URL("../../package.json", import.meta.url)),
    );
    const vendorRequire = createRequire(
      await fs.realpath(
        fileURLToPath(
          new URL(
            "../../node_modules/@polyipseity/obsidian-plugin-library/package.json",
            import.meta.url,
          ),
        ),
      ),
    );
    const [pluginRuntime, vendorRuntime] = await Promise.all([
      fs.realpath(pluginRequire.resolve("svelte/package.json")),
      fs.realpath(vendorRequire.resolve("svelte/package.json")),
    ]);
    expect(vendorRuntime).toBe(pluginRuntime);
  });

  it("rejects two distinct svelte versions in the plugin lock", () => {
    const vendorLock = '"svelte": ["svelte@5.59.2"]';
    const pluginLock = `${vendorLock},
      "@polyipseity/obsidian-plugin-library/svelte": ["svelte@5.60.0"]`;
    expect(checkSvelteRuntime(pluginLock, vendorLock)).toContain(
      "Expected one plugin svelte version, found 2",
    );
  });

  it("rejects a plugin svelte older than the vendor compiler", () => {
    const pluginLock = '"svelte": ["svelte@5.56.8"]';
    const vendorLock = '"svelte": ["svelte@5.59.2"]';
    expect(checkSvelteRuntime(pluginLock, vendorLock)).toContain(
      "Plugin svelte 5.56.8 is older than vendor compiler 5.59.2",
    );
  });

  it("ignores packages whose names merely contain svelte", () => {
    const lock = `"eslint-plugin-svelte": ["eslint-plugin-svelte@3.22.0"],
      "svelte-preprocess": ["svelte-preprocess@6.0.3"]`;
    expect(svelteVersions(lock)).toEqual([]);
  });
});
