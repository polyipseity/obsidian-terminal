# AGENTS.md — AI Coding Agent Guide

This guide provides clear, actionable instructions for AI coding agents working in the current codebase. Follow these rules for productivity, accuracy, and maintainability.

## 1. Architecture Overview

- **Plugin Structure:**
  - Core logic in `src/` (entry: `src/main.ts`, class: `Plugin`).
- **Settings & Localization:**
  - Settings: `src/settings.ts`, `src/settings-data.ts`
  - Localization: `assets/locales.ts`, per-locale JSON in `assets/locales/`
- **Build System:**
  - Custom scripts in `scripts/` (not webpack/rollup)
  - Main: `scripts/build.mjs`, Install: `scripts/obsidian-install.mjs`
- **External Library:**
  - Uses `@polyipseity/obsidian-plugin-library` for context, i18n, settings, UI

## 2. Developer Workflows

> **Note:** Prefer `bun` for development workflows.

- **Setup**
  - `bun install` — install dependencies and set up Git hooks (preferred).

- **Build & Install**
  - `bun run build` — production build (runs checks then builds).
  - `bun run build:dev` — development/watch build without checks.
  - `bun run obsidian:install <vault>` — build and install the plugin to a vault.
  - `bun run obsidian:install:force <vault>` — build and install without checks.

### Agent quick-start (AI agents)

- Quick commands (exact):
  - `bun install` — install dependencies (preferred)
  - `bun run build:dev` — development / watch build
  - `bun run build` — production build (runs checks then builds)
  - `bun x vitest run "tests/**/*.spec.{js,ts,mjs}"` — run Vitest unit tests
  - `bun run test` — run the full Pytest and Vitest suite

- Read first: `AGENTS.md`, `src/main.ts`, `src/settings-data.ts`, `src/settings.ts`, `src/terminal/load.ts`, `assets/locales.ts`, `scripts/build.mjs`, `vitest.config.mts`
- Note: `scripts/obsidian-install.mjs` now fails gracefully when `manifest.json` is missing or invalid and prints a concise error message rather than emitting a full stack trace. This makes local tests and CI logs cleaner and eases assertions for failure cases.
  - `bun run check` — TypeScript, ESLint, Markdown, Prettier, Ruff, and Ty checks.
  - `bun run format` — ESLint, Markdown, Prettier, and Ruff fixes, then Ty.

  - Python environment / `uv` usage: Run `uv sync` locally to install the default `dev` group; CI should use `uv sync --locked`. The Python repository checks use synchronous standard-library filesystem and subprocess APIs, so they need no AnyIO plugin or event-loop extras. This keeps the full suite compatible with Python 3.9; pytest-xdist still runs test modules in parallel. Windows CI verifies these repository checks on Python 3.9 and 3.14. Avoid `--all-extras` / `--dev` flags.

- **Versioning**
  - Use `changesets` for PRs; the `version` lifecycle script is configured (`node scripts/version.mjs`).

- **Releases**
  - Pushing a tag `X.Y.Z` equal to the version in `manifest.json` starts `.github/workflows/release.yml` in the repository that receives the tag, at the tagged commit. The job runs in `polyipseity/obsidian-terminal`. Any other repository skips it unless its repository variable `RELEASE_ON_TAG` is `true`; set that on a fork only to rehearse a release.
  - Before it builds, the run reads the release state and requires a `## X.Y.Z` section in `CHANGELOG.md` for a new draft. It then builds, attests `main.js`, `manifest.json`, and `styles.css`, and drafts a release titled with the tag. It never publishes.
  - Order: push the tag, wait until the run has succeeded, then publish the draft. Obsidian cannot download the version before that. Publish only when the run is green and the draft lists the three files: a failed run can leave a draft with files missing, and publishing during a run can let an upload replace published files.
  - Do not create the release by hand before the run. A release that is already published keeps its files, and the run then builds and attests nothing.
  - A failed run can be re-run: an existing draft gets the three files again. Fallback by hand when the run cannot pass: `bun run build`, then `gh release upload X.Y.Z main.js manifest.json styles.css --clobber` and publish if the run left a draft, otherwise `gh release create X.Y.Z main.js manifest.json styles.css --title X.Y.Z --notes-file <notes>`. Files released by hand have no attestation.
  - The steps that call `gh` are in `scripts/draft-release.sh`. `tests/scripts/draft-release.test.ts` runs them against a stub `gh` and checks the order of the workflow's steps. It needs `bash`, `jq`, and `awk`, and is skipped on Windows.

- **Localization**
  - Add locales by copying `assets/locales/en/translation.json` and updating `assets/locales/*/language.json` as needed. See `assets/locales/README.md` for conventions.

---

## Scripts (package.json) 🔧

Quick reference for scripts in `package.json`. Use `bun` (preferred).

- `build` — runs `check` then `build:force`.
- `build:force` — runs `node scripts/build.mjs` (internal build implementation).
- `build:dev` — runs `build:force` in dev mode (`bun run build:force -- dev`).
- `obsidian:install` — runs `build` then `node scripts/obsidian-install.mjs` (install to vault).
- `obsidian:install:force` — runs `build:force` then `node scripts/obsidian-install.mjs`.
- `check` — runs `check:tsc`, `check:eslint`, `check:md`, `check:prettier`, then `check:py`.
- `check:tsc` — `tsc --noEmit`.
- `check:eslint` — `eslint --cache --max-warnings=0`.
- `check:md` — `markdownlint-cli2`.
- `check:prettier` — checks the `package.json` Prettier globs.
- `check:py` — locked Ruff lint, Ruff format, and Ty checks.
- `format` — runs `format:eslint`, `format:md`, `format:prettier`, then `format:py`.
- `format:eslint` — `eslint --cache --fix`.
- `format:md` — `markdownlint-cli2 --fix`.
- `format:prettier` — writes the `package.json` Prettier globs.
- `format:py` — locked Ruff fixes and formatting, then Ty.
- `test` — runs `test:py` then `test:vitest`.
- `test:py` — `uv run --locked pytest`.
- `test:vitest` — `vitest run --coverage`.
- `commitlint` — `commitlint --from=origin/main --to=HEAD`.
- `prepare` — runs `prek install` to set up Git hooks.
- `version` — version lifecycle script (`node scripts/version.mjs`).

> CI tip: Use `bun install --frozen-lockfile` in CI for deterministic installs.

## Testing ✅

- **Test runners:** Pytest for Python and Vitest for TypeScript/JavaScript.
- **Test file conventions and meaning:**
  - `*.spec.{ts,js,mjs}` — **Unit tests (BDD-style)**: prefer a Behavior-Driven mindset; tests describe what the code should do, focus on small, isolated units, and should be fast and hermetic
  - `*.test.{ts,js,mjs}` — **Integration tests (TDD-style)**: prefer a Test-Driven mindset for integration verification; tests exercise multiple units or real integrations (filesystem, build, etc.).

  > Note: In JavaScript the extensions `*.spec` and `*.test` are tooling-equivalent; this project adopts the **semantic distinction** above to encourage appropriate test design (BDD for `spec`, TDD/integration for `test`).

**Test path guidance:** When referencing package scripts from tests, prefer relative paths that resolve to the package-local `scripts/` directory (for example, `../../scripts/...` from `tests/scripts`) instead of using repository-root `scripts/` paths. This keeps tests package-scoped, hermetic, and easier to run in isolation.

- **Config:** Minimal config is in `vitest.config.mts` and includes both `*.spec.*` and `*.test.*` globs; add inline comments to that file if you change test behavior or providers.

### Vitest / `vi` best practices (tests) ✅

- Prefer `vi.fn()` for spies and stubs instead of inline functions so tests can inspect calls and reset behavior easily.
  - For async behavior, prefer `vi.fn().mockResolvedValue(x)` or `vi.fn().mockRejectedValue(err)` over `() => Promise.resolve()` / `() => Promise.reject()` to make intent explicit and improve readability.
- Use `vi.doMock` / `vi.mock` with `vi.resetModules()` to isolate module-level mocks. When restoring spies/mocks between tests use `vi.restoreAllMocks()` (commonly in an `afterEach`).
- Use `vi.spyOn()` to observe calls to global objects (console, process) rather than reassigning globals directly.
- For timer-based tests, prefer `vi.useFakeTimers()` and `vi.runAllTimers()` / `vi.advanceTimersByTime()` to make assertions deterministic.
- Prefer `vi.mocked(...)` for typed module mocks where available to access typed members and avoid `any` casts.

These conventions improve test clarity, make failures easier to diagnose, and keep suites hermetic and parallelizable.

Helpful local resources:

- `tests/README.md` — Examples and recommended patterns for `vi` usage (async stubs, fake timers, spying globals).

- **Run locally:**
  - Full (default): `bun run test` — runs Pytest, then Vitest with coverage.
  - Python-only: `bun run test:py`.
  - Vitest-only: `bun run test:vitest`.
  - Unit-only (Vitest CLI): `bun x vitest run "tests/**/*.spec.{js,ts,mjs}" --coverage` — fast, good for PR iteration.
  - Integration-only (Vitest CLI): `bun x vitest run "tests/**/*.test.{js,ts,mjs}" --coverage` — use for longer-running integration suites.
  - Interactive / watch: `bun run test:watch`.
  - Native Windows ConPTY host: `uv run --locked pytest tests/src/terminal/test_win32_conpty.py`.

  > **Agent note — vitest CLI:** `vitest` without a subcommand defaults to interactive/watch mode. **Agents must never run Vitest in watch mode**; always use `vitest run <options>` or add the `--run` option so tests execute non-interactively (example: `bun x vitest --run "tests/**/*.spec.{js,ts,mjs}"`).

- **Git hooks & CI:**
  - Pre-push: Prek pre-push hook (configured in `prek.toml`) runs `bun run test` — failing tests will block pushes.
  - CI: CI jobs run the full test suite (both unit and integration). If adding slow or flaky integration tests, mark them clearly (folder or filename) and justify in the PR description; prefer to keep the default suite fast.

- **Guidelines for agents & contributors:**
  - Unit tests must be deterministic and hermetic; mock external dependencies and avoid network I/O.
  - Integration tests may use fixtures or local resources but must be isolated and documented.
  - Keep tests small and focused — single assertion / behavior per test where reasonable.
  - Test file structure: follow a **one test file per source file** convention. Place tests so they mirror the source directory structure under `tests/` for both unit (spec) tests and integration (test) suites. Name tests after the source file, e.g., `src/utils/foo.js` -> `tests/utils/foo.spec.js` (unit and integration). Only split a test across multiple files if a single test file would be unreasonably large; document the reason in the test file header.
  - When changing test infra (adding coverage providers, changing runtimes, or altering hooks), update `AGENTS.md` with rationale and practical instructions so other agents can follow the new workflow.

- **PR checklist (for agents):**
  1. Add/modify tests to cover behavior changes and follow the **one test file per source file** convention.
  2. Run `bun x vitest run "tests/**/*.spec.{js,ts,mjs}"` for fast verification.
  3. Run `bun run test` for the full Pytest and Vitest suite.
  4. Keep tests parallelizable and idempotent.
  5. Document any infrastructure changes in `AGENTS.md`.

If you need help designing a test or mocking a dependency, ask for a short example to be added to `tests/fixtures/`.

### Windows backend tests

Run the ConPTY host and ConHost resizer tests on native Windows:

```powershell
uv run --locked pytest tests/src/terminal/test_win32_conpty.py tests/src/terminal/test_win32_resizer.py
```

The TypeScript contract suite runs the shipped client against the real Python host
on cold and pooled paths. Native cases skip explicitly off Windows; the host-source
loading check runs on every platform. Check out submodules
recursively, then build the vendor **before** installing the root dependencies:
Bun copies the `file:` dependency into its store, so `dist` must already exist.

```powershell
cd vendor/obsidian-plugin-library
bun install --frozen-lockfile --ignore-scripts
bun run build:force
cd ../..
bun install --frozen-lockfile --ignore-scripts
uv run --locked --python 3.9 bun x vitest run tests/src/terminal/pseudoterminal.test.ts
uv run --locked --python 3.14 bun x vitest run tests/src/terminal/pseudoterminal.test.ts
```

Vitest resolves the Obsidian mock with `fileURLToPath` so native Windows drive
paths work. For platform-free framing and admission checks, run
`bun x vitest run tests/src/terminal/pseudoterminal.spec.ts`.

The `windows-native` job on `windows-2025` for Python 3.9 and 3.14 runs the pytest
suites and `pseudoterminal.test.ts`, and checks `bun run clean` with files present
and already gone. The Linux `build` job runs
`pseudoterminal.spec.ts` with the rest of the Vitest suite.
The Windows job caches the vendored library's `dist` by submodule commit and skips
the vendor install and build on a hit. The Linux job still builds the vendor: ESLint
lints `vendor/` with the vendor's own config, which needs the vendor's `node_modules`.

## 3. Coding Conventions

**TypeScript Types:**

- **Default to `readonly`.** All TypeScript properties, interfaces, function parameters, and variables must be `readonly` by default. Only use mutable types when mutation is explicitly required and documented.
- Do **not** use the TypeScript `any` type. Prefer `unknown` over `any`. When accepting unknown inputs, validate or use type guards to narrow `unknown` before use. If `any` is truly unavoidable, document the reason and add tests that assert safety.
- **Never use `as` casting.** Avoid `value as Foo` in production code — prefer safe alternatives such as:
  - runtime type guards (e.g. `function isFoo(v: unknown): v is Foo`) and narrowing checks;
  - explicit generics / factory functions that preserve typing;
  - returning `unknown` from untrusted boundaries and narrowing at the call site.
    If a single `as` cast is unavoidable add a comment explaining why, and add a unit test that exercises the runtime assumptions.
- **Make code type-checking friendly.** Prefer explicit types for exported APIs (return types and parameter types), keep public interfaces small and well-typed, prefer discriminated unions for runtime branching, and avoid deeply inferred/complex anonymous types at package boundaries. This makes `tsc` errors actionable and helps downstream consumers.
- **Prefer `interface` for object shapes:** Prefer `interface Foo { ... }` rather than `type Foo = { ... }` for object-shaped declarations when possible. Interfaces are typically better for incremental TypeScript performance (caching and declaration merging) and work well with extension and declaration merging patterns.
- When you need union, mapped, or conditional types, `type` aliases remain appropriate. Document non-trivial type-level logic with a brief comment so readers understand the intent and tradeoffs.

Example:

```ts
// preferred for object shapes
interface Settings {
  readonly openChangelogOnUpdate: boolean;
  readonly noticeTimeout: number;
}

// prefer a type guard over `as` casting
function isSettings(v: unknown): v is Settings {
  return (
    typeof v === "object" &&
    v !== null &&
    "openChangelogOnUpdate" in v &&
    typeof (v as any).openChangelogOnUpdate === "boolean"
  );
}

// acceptable use of `type` for advanced type composition
type JsonValue = string | number | boolean | null | JsonObject | JsonArray;
```

**Commit Messages:**

- All commit messages **must** follow the Conventional Commits standard.
- **Header should be ≤ 72 characters (use 72 as a human-friendly buffer; tooling still accepts up to 100).**
- **Body lines must be hard-wrapped at 100 characters** (enforced by commitlint/prek). Prefer 72 for messages intended for humans.
- See `.agents/instructions/commit-message.instructions.md` for up-to-date rules, examples, and a short agent-oriented summary.
- Run `bun run commitlint` locally to validate message format before pushing; prek will run checks on `prepare`/pre-push as configured.

  **Example (compliant):**

  ```text
  refactor(eslint): remove @eslint/compat, eslintrc, js; update Prettier rules

  - Removed @eslint/compat, @eslint/eslintrc, @eslint/js from config and lockfiles
  - Updated Prettier to v3 and adjusted markdownlint config for new plugin
  - Cleaned up ESLint overrides and Svelte linting comments

  Refs: lint config modernization
  ```

  **Lifecycle:** Register/unload all major managers in `Plugin.onload()`

### Experimental features

A feature that is not finished ships behind a toggle in the `Experimental` settings section, off by default. The registry is `EXPERIMENTS` in `src/experiments.ts`.

- **Add:** one entry in `EXPERIMENTS` (`id`, `feedback`, `applies`), its texts in `SettingTab.experimentRows()` (`src/settings.ts`), and `settings.experimental-features.<id>.{name,effect,risk}` in `assets/locales/en/translation.json`. Then run `node scripts/sync-locale-keys.mjs`: `tsc` fails until every locale file has the new keys. Never reuse an id.
- **Gate:** feature code asks `isExperimentEnabled(settings.value, id)` and puts everything that registers a listener, starts a process or draws inside `whileExperimentEnabled(settings, id, start)`. Register the function it returns with the owner (`context.register(...)`, or `this.register(...)` in a view). `start` and the function it returns are synchronous and never call `settings.mutate`. Only `src/experiments.ts`, `src/settings-data.ts` and `src/settings.ts` touch `settings.experiments`; `tests/src/experiments.test.ts` scans `src/` for it.
- **Off means off:** with the flag off the plugin behaves as the stable release. Each experiment has a test that runs one scenario with the flag off and on, and asserts that off calls none of the feature's code. While off, an experiment may register inert assets and undo what it left in a saved layout, and nothing else.
- **Options:** an experiment's own options are ordinary settings with their own fixers. Their rows are drawn by the `options` drawer of its `experimentRows()` entry and are shown only while it is on. Turning it off keeps their values.
- **Graduate or remove:** delete the entry from `EXPERIMENTS`. The compiler lists every gate and text to remove, and `Settings.fix` drops the stored flag. Delete the `settings.experimental-features.<id>` keys from `assets/locales/en/translation.json` and run `node scripts/sync-locale-keys.mjs`, which removes them from the other locale files; the compiler does not list them. The changeset says the feature is no longer experimental.

## 4. Integration Points

- **Obsidian API:** Peer dependency, entry/manifest must match plugin requirements
- **@polyipseity/obsidian-plugin-library:** Central for context, i18n, settings, UI, utils
- **External Translations:** Some from `polyipseity/obsidian-plugin-library`

## 5. Key Files & Directories

- `src/main.ts` — Plugin entry, lifecycle, context
- `src/settings.ts` / `src/settings-data.ts` — Settings UI/data
- `assets/locales.ts` / `assets/locales/` — Localization logic/files
- `scripts/build.mjs` / `scripts/obsidian-install.mjs` — Build/install scripts
- `README.md` / `assets/locales/README.md` — Contributor/translation instructions
- `.agents/instructions/` — Task/file-specific instructions
- `.agents/skills/` — Agent skills for specialized workflows

**Python version:** Runtime requirement is 3.9 or above. For development we use 3.9 (e.g. `.python-versions`, Ty in `pyproject.toml`; rationale: macOS ships 3.9 by default). When changing the minimum version, update: `README.md` (badge + install step), `src/magic.ts` (`PYTHON_REQUIREMENTS.Python.version`), `pyproject.toml` (`requires-python`). When changing the dev version, update `.python-versions`.

> **Never use `.github/copilot-instructions.md`. All agent instructions must be in `AGENTS.md` and referenced from here.**

## 6. Example Patterns

**Build Script Usage:**

```sh
# Preferred
bun run obsidian:install D:/path/to/vault
```

**Localization Reference:**

```json
"welcome": "Welcome, {{user}}!"
```

Use as: `i18n.t("welcome", { user: "Alice" })`

## 7. Agent Instructions Policy

- **Always use `AGENTS.md` for all agent instructions and guidelines.**
- For a one‑page quick reference, see `.github/instructions/workspace-instructions.md` (short agent quick‑start).
- Do NOT use `.github/copilot-instructions.md` in this project.
- All coding standards, workflow rules, and agent skills must be documented and referenced from `AGENTS.md` only.

### Imports & module-loading policy 🔗

- **Always use top-level static imports** for modules and types where possible. Use `import` and `import type` at the top of the file (immediately following any brief file-level documentation header). Placing imports at the top helps TypeScript and tools perform accurate static analysis and keeps dependency graphs consistent.
- **Placement rule (explicit):** imports should be placed **before any other executable code** in the file. They may appear after a short file-level doc-comment or header but not after code that executes at module load time.
- **Dynamic imports:** use `await import(...)` only when necessary (for example, to isolate a module under test after `vi.resetModules()` or to load resources conditionally at runtime). When you use a dynamic import in tests or runtime code, add a short comment explaining why the dynamic import is required.
- **Testing note:** tests may legitimately import modules dynamically to reset module cache, apply mocks, or mock resource imports. Prefer keeping `import type` (type-only imports) at the top of test files when types are required by the test.
- **Avoid reassignment of imported bindings.** If you need to replace a function on an imported module for tests, prefer mutating the module object (e.g., `Object.assign(lib, { fn: myFn })`) rather than reassigning the imported binding itself.
- **Document exceptions:** If you must deviate from these rules, add a brief justification in a code comment or the test file header so reviewers can understand the rationale.

- **Python modules & `__all__`:** Every Python module in this repository must declare a top-level `__all__` tuple (even if empty). Use a `tuple` (not a `list`) and place the assignment after top-level imports. Do not attempt to hide imported names by aliasing them with a leading underscore; explicit `__all__` controls the public surface. When changing module exports, add or update tests (see `tests/test_module_exports.py`) to reflect the new public API.

Example (imports and types):

```ts
/** File header doc comment allowed here */
import type { Settings } from "../src/settings-data.js"; // type-only import at top
import { loadSettings } from "../src/settings.js"; // runtime import at top

// Avoid placing executable logic (e.g., side-effects) above imports.
```

Example (dynamic import justified in a test):

```ts
// Necessary for isolation after we set up mocks
const { loadDocumentations } = await import("../../src/documentations.js");
```

- **Template merge guidance:** This repository is a template and its instruction files under `.agents/instructions/` may be periodically merged into repositories created from this template. For downstream repositories, prefer making minimal edits to template instruction files and, whenever practical, add a new repo-specific instruction file (for example, `.agents/instructions/<your-repo>.instructions.md`) to capture local overrides. Keeping template files minimally changed reduces merge conflicts when pulling upstream template changes; when a template file must be edited, document the rationale and link to a short issue or PR in your repository.

### Linked Instructions & Skills

- [.agents/instructions/typescript.instructions.md](./.agents/instructions/typescript.instructions.md) — TypeScript standards
- [.agents/instructions/localization.instructions.md](./.agents/instructions/localization.instructions.md) — Localization rules
- [.agents/instructions/github-references.instructions.md](./.agents/instructions/github-references.instructions.md) — GitHub issue/PR referencing conventions
- [.agents/instructions/commit-message.instructions.md](./.agents/instructions/commit-message.instructions.md) — Commit message convention
- [.agents/skills/plugin-testing/SKILL.md](./.agents/skills/plugin-testing/SKILL.md) — Plugin testing skill
- [.agents/skills/code-review/SKILL.md](./.agents/skills/code-review/SKILL.md) — Code review skill
- [.agents/instructions/agents.instructions.md](.agents/instructions/agents.instructions.md) — AI agent quick rules

---

## 8. For AI Coding Agents 🤖 🔍

This section contains concise, actionable rules and project-specific examples to help AI agents be productive immediately.

- **Always prefer `bun`** for all package-manager commands (install, run, exec, etc.).
- Read this file first. When in doubt, follow concrete examples in `src/`, `scripts/`, and `tests/` rather than generic advice.
- Start by inspecting `src/main.ts`, `src/settings-data.ts`, and `assets/locales.ts` to learn core patterns: Manager classes (LanguageManager, SettingsManager), `.fix()` validators, and `PluginLocales` usage.
- Settings pattern: always prefer `.fix()` functions (see `Settings.fix`/`LocalSettings.fix`) to validate/normalize external inputs before persisting or mutating settings.
- I18n: use `createI18n(PluginLocales.RESOURCES, ...)` and `language.value.t(...)` for translations. Never hardcode translatable strings—use existing translation keys in `assets/locales/`.
- Build/Dev pattern: `scripts/build.mjs` uses esbuild `context()`; pass `dev` as `argv[2]` to enable watch mode. Tests mock esbuild in `tests/scripts/build.test.ts`.
- xterm font workaround: `scripts/xterm-canvas-font.mjs` trims the canvas font strings of `@xterm/addon-canvas` and `@xterm/addon-webgl` at build time, because Chromium 150 (Obsidian 1.15) ignores a canvas font that starts with a space. The build fails when a bundle does not have exactly two such strings; after an xterm upgrade, check whether upstream fixed it and remove the plugin if so.
- Svelte runtime coupling: the vendored library's `dist` is compiled by the library's own Svelte and imports its helpers from the plugin's Svelte. `scripts/build.mjs` fails on esbuild's `import-is-undefined`, and `tests/scripts/build.test.ts` checks that `bun.lock` resolves one `svelte`, no older than the one in `vendor/obsidian-plugin-library/bun.lock`, and that the plugin and the installed library resolve `svelte` to the same path. When the vendor's Svelte moves, move the plugin's `svelte` range and lockfile in the same change.
- Script behavior: `scripts/obsidian-install.mjs` exits 1 with a short error message when `manifest.json` is missing. Mirror error changes in `tests/scripts/obsidian-install.spec.ts`.
- Test conventions: `*.spec.*` = unit (fast, isolated); `*.test.*` = integration (may use filesystem or child processes). Follow the one-test-file-per-source-file convention and place tests under `tests/` mirroring `src/`.
- Formatting & linting: run `bun run format` and `bun run check` before committing. CI uses `bun install`.
- Commit rules for agents: use Conventional Commits; run `bun run commitlint` locally when appropriate. Keep headers ≤100 chars and wrap bodies at 100 chars.
- Localization rule for agents: when adding text keys, update `assets/locales/en/translation.json` first and add tests or localization notes. Follow `.agents/instructions/localization.instructions.md`.
- PR checklist: run the code review skill (`.agents/skills/code-review/SKILL.md`) for structured change assessment.

> Note: Keep suggestions and changes small and well-scoped. Prefer to add tests first for behavioral changes and follow the test naming conventions above.

## 9. Vendor submodule

The library `@polyipseity/obsidian-plugin-library` is vendored as a git **submodule** at `vendor/obsidian-plugin-library/` (see `.gitmodules`). A **sibling** checkout also exists at `../obsidian-plugin-library/` in the monorepo — same remote, different history. Do not confuse them. When asked to commit to "the vendor submodule", the target is `vendor/obsidian-plugin-library` only; verify with `git -C vendor/obsidian-plugin-library rev-parse --show-toplevel` (must end in `vendor/obsidian-plugin-library`) before any git write. See `.agents/instructions/submodule.instructions.md` for the full boundary rule.

---

For unclear or incomplete sections, provide feedback to improve this guide for future agents.
