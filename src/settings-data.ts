import {
  type AnyObject,
  type Fixed,
  NOTICE_NO_TIMEOUT,
  NULL_SEM_VER_STRING,
  type Platform,
  PluginContext,
  type ReadonlyTuple,
  type SemVerString,
  type Unchecked,
  cloneAsWritable,
  deepFreeze,
  fixArray,
  fixInSet,
  fixTyped,
  inSet,
  isHomogenousArray,
  launderUnchecked,
  markFixed,
  opaqueOrDefault,
  semVerString,
} from "@polyipseity/obsidian-plugin-library";
import type {
  FontWeight,
  ILinkHandler,
  ILogger,
  IOverviewRulerOptions,
  ITerminalOptions,
  ITheme,
  IWindowOptions,
  IWindowsPty,
} from "@xterm/xterm";
import { omitBy } from "es-toolkit/object";
import { isNil, isPlainObject } from "es-toolkit/predicate";
import type {
  DeepReadonly,
  DeepRequired,
  DeepWritable,
  Opaque,
  OptionalKeys,
  RequiredKeys,
} from "ts-essentials";
import { PluginLocales } from "../assets/locales.js";
import {
  EXPERIMENTS,
  type ExperimentFlags,
  fixExperiments,
} from "./experiments.js";
import { DEFAULT_SUCCESS_EXIT_CODES, PluginUUIDs } from "./magic.js";
import {
  RendererAddon,
  RightClickActionAddon,
} from "./terminal/emulator-addons.js";
import {
  DEFAULT_LINK_HANDLER,
  DEFAULT_LOGGER,
  DEFAULT_OVERVIEW_RULER_OPTIONS,
  DEFAULT_TERMINAL_OPTIONS,
  DEFAULT_THEME,
  DEFAULT_WINDOWS_PTY,
  DEFAULT_WINDOW_OPTIONS,
  PROFILE_PRESETS,
  PROFILE_PRESET_KEYS,
  PROFILE_PRESET_WIN32_EXECUTABLES,
  type ProfilePresetKeys,
} from "./terminal/profile-presets.js";
import { Pseudoterminal } from "./terminal/pseudoterminal.js";

type RequiredWithUndefined<T> = {
  [K in RequiredKeys<T>]: T[K];
} & {
  [K in OptionalKeys<T>]: T[K] | undefined;
};

export interface LocalSettings extends PluginContext.LocalSettings {
  readonly hasUsedIntegratedTerminal: boolean;
  readonly lastReadChangelogVersion: SemVerString;
  /**
   * This device's default profile. Absent in a store that 3.29.0 wrote, until
   * the first start of this version takes it over (`migrateProfileChoice`).
   */
  readonly defaultProfile?: Settings.DefaultProfile;
  /**
   * This device's order of the profiles, as ids. Absent like `defaultProfile`.
   * Profiles it does not name follow in the order of `Settings.profiles`.
   */
  readonly profileOrder?: readonly string[];
}
export namespace LocalSettings {
  export function fix(self0: unknown): Fixed<LocalSettings> {
    const unc = launderUnchecked<LocalSettings>(self0),
      // A new store gets both keys. One that 3.29.0 wrote keeps them absent,
      // so it stays valid and its first start can be told apart.
      fresh = typeof self0 !== "object" || self0 === null;
    return markFixed(self0, {
      ...PluginContext.LocalSettings.fix(self0).value,
      hasUsedIntegratedTerminal: unc.hasUsedIntegratedTerminal === true,
      lastReadChangelogVersion: opaqueOrDefault(
        semVerString,
        String(unc.lastReadChangelogVersion),
        NULL_SEM_VER_STRING,
      ),
      ...(fresh || Object.hasOwn(unc, "defaultProfile")
        ? {
            defaultProfile:
              typeof unc.defaultProfile === "string" && unc.defaultProfile
                ? // Cast: the opaque type only marks a profile id. This store
                  // cannot see the profiles, so readers check that it names one.
                  (unc.defaultProfile as Settings.DefaultProfile)
                : null,
          }
        : {}),
      ...(fresh || Object.hasOwn(unc, "profileOrder")
        ? {
            profileOrder: Array.isArray(unc.profileOrder)
              ? [
                  ...new Set(
                    unc.profileOrder.filter(
                      (id: unknown): id is string => typeof id === "string",
                    ),
                  ),
                ]
              : [],
          }
        : {}),
    });
  }
}

export interface Settings extends PluginContext.Settings {
  readonly language: Settings.DefaultableLanguage;
  readonly addToCommand: boolean;
  readonly addToContextMenu: boolean;
  readonly profiles: Settings.Profiles;
  readonly defaultProfile: Settings.DefaultProfile;

  // options applied to every terminal unless an individual profile overrides them
  readonly terminalOptions: Settings.Profile.TerminalOptions;

  readonly newInstanceBehavior: Settings.NewInstanceBehavior;
  readonly createInstanceNearExistingOnes: boolean;
  readonly focusOnNewInstance: boolean;
  readonly pinNewInstance: boolean;

  readonly rightClickAction: RightClickActionAddon.Action;
  readonly interceptKeysWhenFocused: boolean;
  readonly keymappings: readonly Settings.Keymapping[];
  /**
   * The version of the built-in keymappings `keymappings` was offered, see
   * {@link Settings.addKeymappingDefaults}. None in a data.json from before
   * there were versions.
   */
  readonly keymappingDefaultsVersion?: number;
  readonly macOSOptionKeyPassthrough: boolean;

  readonly openChangelogOnUpdate: boolean;
  readonly hideStatusBar: Settings.HideStatusBarOption;
  readonly showTerminalTabPrefix: boolean;

  /** Program status on terminal tabs (OSC 7501): off, still, or animated. */
  readonly tabStatus: Settings.TabStatus;
  /**
   * Show the logo of the program in a terminal's foreground on its tab, for
   * the programs the plugin has a logo for. Read when a terminal starts:
   * detection runs only in terminals opened while it is on.
   */
  readonly showProgramIcon: boolean;

  /** Experimental features the user turned on. A missing key is off. */
  readonly experiments: ExperimentFlags;
  readonly exposeInternalModules: boolean;
  readonly interceptLogging: boolean;
  readonly preferredRenderer: Settings.PreferredRendererOption;
  readonly prewarmConPty: boolean;
  /**
   * Run ConPTY terminals on the console host that ships with Windows Terminal
   * 1.22 or newer, falling back to the one built into Windows. Windows only.
   */
  readonly windowsTerminalConsoleHost: boolean;
  /**
   * Plugin-level Python interpreter, inherited by Windows integrated profiles
   * with an empty `pythonExecutable`. Empty means auto-discover on every
   * load; the Python check never writes here, since this value syncs.
   */
  readonly pythonExecutable: string;
}
export namespace Settings {
  export type DefaultProfile = Opaque<
    keyof Profiles,
    (typeof PluginUUIDs)["UUID0"]
  > | null;

  /**
   * The built-in keymappings by the version that brought them: version `n` is
   * the entry at `n - 1`. {@link addKeymappingDefaults} offers a list the
   * versions it has not been offered.
   */
  export const KEYMAPPING_DEFAULTS_BY_VERSION: readonly (readonly Keymapping[])[] =
    deepFreeze([
      [
        // Ctrl+P → the command palette on Windows, where PowerShell and cmd.exe
        // do not use the key. bash in WSL and Git Bash lose its history key.
        {
          action: "sendToObsidian",
          actionArg: null,
          alt: false,
          ctrl: true,
          key: "p",
          meta: false,
          platform: "win32",
          shift: false,
        },
        // Command+P → the command palette on macOS. No shell gets Command.
        {
          action: "sendToObsidian",
          actionArg: null,
          alt: false,
          ctrl: false,
          key: "p",
          meta: true,
          platform: "darwin",
          shift: false,
        },
      ],
    ]);
  /** The version of the built-in keymappings. */
  export const KEYMAPPING_DEFAULTS_VERSION =
    KEYMAPPING_DEFAULTS_BY_VERSION.length;

  export const DEFAULT: Settings = deepFreeze({
    addToCommand: true,
    addToContextMenu: true,
    createInstanceNearExistingOnes: true,
    errorNoticeTimeout: NOTICE_NO_TIMEOUT,
    experiments: {},
    exposeInternalModules: true,
    focusOnNewInstance: true,
    hideStatusBar: "focused",
    interceptKeysWhenFocused: true,
    interceptLogging: true,
    keymappings: [
      // Shift+Enter → ESC CR — all platforms.
      // Many TUI apps (e.g., Claude Code) distinguish Shift+Enter from plain
      // Enter; this sends the standard "modified CR" sequence ESC \r (\x1b\r).
      // Remove or override this entry if you need a different behaviour.
      {
        action: "sendEscapeSequence",
        actionArg: "\r",
        alt: false,
        ctrl: false,
        key: "Enter",
        meta: false,
        platform: null,
        shift: true,
      },
      // Page Up → scroll viewport one page up — all platforms.
      {
        action: "scrollPages",
        actionArg: -1,
        alt: false,
        ctrl: false,
        key: "PageUp",
        meta: false,
        platform: null,
        shift: false,
      },
      // Page Down → scroll viewport one page down — all platforms.
      {
        action: "scrollPages",
        actionArg: 1,
        alt: false,
        ctrl: false,
        key: "PageDown",
        meta: false,
        platform: null,
        shift: false,
      },
      // Home → scroll viewport to the top — all platforms.
      {
        action: "scrollToTop",
        actionArg: null,
        alt: false,
        ctrl: false,
        key: "Home",
        meta: false,
        platform: null,
        shift: false,
      },
      // End → scroll viewport to the bottom — all platforms.
      {
        action: "scrollToBottom",
        actionArg: null,
        alt: false,
        ctrl: false,
        key: "End",
        meta: false,
        platform: null,
        shift: false,
      },
      // Option+Left → word backward
      {
        action: "sendEscapeSequence",
        actionArg: "b",
        alt: true,
        ctrl: false,
        key: "ArrowLeft",
        meta: false,
        platform: "darwin",
        shift: false,
      },
      // Option+Right → word forward
      {
        action: "sendEscapeSequence",
        actionArg: "f",
        alt: true,
        ctrl: false,
        key: "ArrowRight",
        meta: false,
        platform: "darwin",
        shift: false,
      },
      // Cmd+Left → beginning of line (Ctrl+A)
      {
        action: "sendHexCode",
        actionArg: "01",
        alt: false,
        ctrl: false,
        key: "ArrowLeft",
        meta: true,
        platform: "darwin",
        shift: false,
      },
      // Cmd+Right → end of line (Ctrl+E)
      {
        action: "sendHexCode",
        actionArg: "05",
        alt: false,
        ctrl: false,
        key: "ArrowRight",
        meta: true,
        platform: "darwin",
        shift: false,
      },
      // Option+Backspace → delete word backward (Ctrl+W)
      {
        action: "sendHexCode",
        actionArg: "17",
        alt: true,
        ctrl: false,
        key: "Backspace",
        meta: false,
        platform: "darwin",
        shift: false,
      },
      // Cmd+Backspace → delete to beginning of line (Ctrl+U)
      {
        action: "sendHexCode",
        actionArg: "15",
        alt: false,
        ctrl: false,
        key: "Backspace",
        meta: true,
        platform: "darwin",
        shift: false,
      },
      // Option+Delete → delete word forward (ESC d)
      {
        action: "sendEscapeSequence",
        actionArg: "d",
        alt: true,
        ctrl: false,
        key: "Delete",
        meta: false,
        platform: "darwin",
        shift: false,
      },
      ...KEYMAPPING_DEFAULTS_BY_VERSION.flat(),
    ],
    keymappingDefaultsVersion: KEYMAPPING_DEFAULTS_VERSION,
    language: "",
    macOSOptionKeyPassthrough: true,
    newInstanceBehavior: "newHorizontalSplit",
    noticeTimeout: 5,
    openChangelogOnUpdate: true,
    showTerminalTabPrefix: false,
    tabStatus: "animated",
    showProgramIcon: true,
    pinNewInstance: true,
    preferredRenderer: "webgl",
    prewarmConPty: true,
    windowsTerminalConsoleHost: true,
    pythonExecutable: "",
    profiles: Object.fromEntries(
      (
        [
          "darwinExternalDefault",
          "darwinIntegratedDefault",
          "developerConsole",
          "linuxExternalDefault",
          "linuxIntegratedDefault",
          "win32ExternalDefault",
          "win32IntegratedDefault",
        ] satisfies readonly (keyof typeof PROFILE_PRESETS)[]
      ).map((key) => [key, PROFILE_PRESETS[key]]),
    ),
    defaultProfile: null,
    rightClickAction: "copyPaste",
    terminalOptions: DEFAULT_TERMINAL_OPTIONS,
  });

  export const DEFAULTABLE_LANGUAGES = deepFreeze([
    "",
    ...PluginLocales.LANGUAGES,
  ]);
  export type DefaultableLanguage = (typeof DEFAULTABLE_LANGUAGES)[number];
  export const NEW_INSTANCE_BEHAVIORS = deepFreeze([
    "replaceTab",
    "newTab",
    "newLeftTab",
    "newLeftSplit",
    "newRightTab",
    "newRightSplit",
    "newHorizontalSplit",
    "newVerticalSplit",
    "newWindow",
  ]);
  export type NewInstanceBehavior = (typeof NEW_INSTANCE_BEHAVIORS)[number];

  export const HIDE_STATUS_BAR_OPTIONS = deepFreeze([
    "never",
    "always",
    "focused",
    "running",
  ]);
  export type HideStatusBarOption = (typeof HIDE_STATUS_BAR_OPTIONS)[number];

  /**
   * Program status on terminal tabs (OSC 7501). `none` shows no status and
   * leaves the program's reports unheard; `still` shows the marks, and
   * nothing moves; `animated` also moves the dots of a working program, pops
   * in a new finish, need of input or error, and slides a new title in.
   */
  export const TAB_STATUSES = deepFreeze(["none", "still", "animated"]);
  export type TabStatus = (typeof TAB_STATUSES)[number];

  export const PREFERRED_RENDERER_OPTIONS = RendererAddon.RENDERER_OPTIONS;
  export type PreferredRendererOption = RendererAddon.RendererOption;

  /**
   * All valid actions for a {@link Keymapping}.
   *
   * - `"ignore"` — suppress the event; send nothing.
   * - `"passthrough"` — yield to xterm.js; the event is processed as if no
   *   mapping matched. Useful for explicitly opting out of a default mapping
   *   for a specific key combination without deleting the default entry.
   * - `"sendToObsidian"` — keep the key from the terminal; while key
   *   interception is on, the focused terminal runs Obsidian's hotkey for it.
   * - `"scrollLines"` — scroll the terminal viewport by the number of lines
   *   given in {@link Keymapping.actionArg} (negative = up, positive = down).
   *   Defaults to 1 if the arg is absent or non-numeric.
   * - `"scrollPages"` — scroll the terminal viewport by the number of pages
   *   given in {@link Keymapping.actionArg} (negative = up, positive = down).
   *   Defaults to 1 if the arg is absent or non-numeric.
   * - `"scrollToBottom"` — scroll the terminal viewport to the bottom.
   * - `"scrollToTop"` — scroll the terminal viewport to the top.
   * - `"sendEscapeSequence"` — send `ESC` followed by {@link Keymapping.actionArg}.
   * - `"sendHexCode"` — send bytes specified as space-separated hex codes in
   *   {@link Keymapping.actionArg} (e.g., `"01 0d"`).
   * - `"sendText"` — send {@link Keymapping.actionArg} as-is, with `\\n`, `\\t`,
   *   `\\e`, and `\\a` interpreted as their control characters.
   */
  export const KEY_MAPPING_ACTIONS = deepFreeze([
    "ignore",
    "passthrough",
    "sendToObsidian",
    "scrollLines",
    "scrollPages",
    "scrollToBottom",
    "scrollToTop",
    "sendEscapeSequence",
    "sendHexCode",
    "sendText",
  ] as const);
  export type KeymappingAction = (typeof KEY_MAPPING_ACTIONS)[number];

  /** Maps action types to their actionArg input type (or null if no arg needed). */
  export const ACTION_ARG_TYPES = deepFreeze({
    ignore: null,
    passthrough: null,
    sendToObsidian: null,
    scrollLines: "number",
    scrollPages: "number",
    scrollToBottom: null,
    scrollToTop: null,
    sendEscapeSequence: "string",
    sendHexCode: "string",
    sendText: "string",
  } as const satisfies Record<KeymappingAction, "number" | "string" | null>);
  export type ActionArgType = (typeof ACTION_ARG_TYPES)[KeymappingAction];

  export function isKeymappingAction(
    value: unknown,
  ): value is KeymappingAction {
    return inSet(KEY_MAPPING_ACTIONS, value);
  }
  export const KEY_MAPPING_PLATFORMS = [
    null,
    ...Pseudoterminal.SUPPORTED_PLATFORMS,
  ] as const;
  export type KeymappingPlatform = (typeof KEY_MAPPING_PLATFORMS)[number];
  export function isKeymappingPlatform(
    value: unknown,
  ): value is KeymappingPlatform {
    return inSet(KEY_MAPPING_PLATFORMS, value);
  }

  /** Represents a single keyboard mapping (singular). Collection of these is `keymappings`. */
  export type Keymapping = {
    readonly key: string;
    readonly ctrl: boolean;
    readonly alt: boolean;
    readonly meta: boolean;
    readonly platform: KeymappingPlatform;
    readonly shift: boolean;
  } & (
    | {
        readonly action:
          | "ignore"
          | "passthrough"
          | "scrollToBottom"
          | "scrollToTop"
          | "sendToObsidian";
        readonly actionArg: null;
      }
    | {
        readonly action: "scrollLines" | "scrollPages";
        readonly actionArg: number;
      }
    | {
        readonly action: "sendEscapeSequence" | "sendHexCode" | "sendText";
        readonly actionArg: string;
      }
  );

  export namespace Keymapping {
    export const DEFAULT: Keymapping = deepFreeze({
      action: "ignore",
      actionArg: null,
      alt: false,
      ctrl: false,
      key: "",
      meta: false,
      platform: null,
      shift: false,
    });

    export function isValidActionArg<
      const T extends (typeof ACTION_ARG_TYPES)[keyof typeof ACTION_ARG_TYPES],
    >(
      type: T,
      value: unknown,
    ): value is T extends null
      ? null
      : T extends "number"
        ? number
        : T extends "string"
          ? string
          : never {
      switch (type) {
        case null:
          return value === null;
        case "number":
          // xterm's scroll methods throw on a number that is not whole.
          return Number.isInteger(value);
        case "string":
          return typeof value === "string";
      }
    }

    export function fix(self0: unknown): Fixed<Keymapping> {
      const unc = launderUnchecked<Keymapping>(self0);

      const action = fixInSet(DEFAULT, unc, "action", KEY_MAPPING_ACTIONS);
      const actionObject = (function () {
        switch (action) {
          case "ignore":
          case "passthrough":
          case "scrollToBottom":
          case "scrollToTop":
          case "sendToObsidian": {
            ACTION_ARG_TYPES[action] satisfies null; // Assert correct type for `actionArg`
            let actionArg = fixTyped(DEFAULT, unc, "actionArg", ["null"]);
            if (!isValidActionArg(ACTION_ARG_TYPES[action], actionArg)) {
              actionArg = null;
            }
            return { action, actionArg };
          }
          case "scrollLines":
          case "scrollPages": {
            ACTION_ARG_TYPES[action] satisfies "number"; // Assert correct type for `actionArg`
            let actionArg = fixTyped(DEFAULT, unc, "actionArg", ["number"]);
            if (!isValidActionArg(ACTION_ARG_TYPES[action], actionArg)) {
              actionArg = 1;
            }
            return { action, actionArg };
          }
          case "sendEscapeSequence":
          case "sendHexCode":
          case "sendText": {
            ACTION_ARG_TYPES[action] satisfies "string"; // Assert correct type for `actionArg`
            let actionArg = fixTyped(DEFAULT, unc, "actionArg", ["string"]);
            if (!isValidActionArg(ACTION_ARG_TYPES[action], actionArg)) {
              actionArg = "";
            }
            return { action, actionArg };
          }
        }
      })();

      return markFixed(self0, {
        ...actionObject,
        alt: fixTyped(DEFAULT, unc, "alt", ["boolean"]),
        ctrl: fixTyped(DEFAULT, unc, "ctrl", ["boolean"]),
        key: fixTyped(DEFAULT, unc, "key", ["string"]),
        meta: fixTyped(DEFAULT, unc, "meta", ["boolean"]),
        platform: fixInSet(DEFAULT, unc, "platform", KEY_MAPPING_PLATFORMS),
        shift: fixTyped(DEFAULT, unc, "shift", ["boolean"]),
      });
    }

    /**
     * Returns `true` when two mappings can conflict at runtime — that is,
     * when they share the same key combination AND their platform restrictions
     * overlap.
     *
     * Two entries with the same key combination but different, non-overlapping
     * platforms (e.g., one `"darwin"` and one `"linux"`) will never both fire
     * for the same event, so they do **not** conflict. An entry with
     * `platform: null` (all platforms) overlaps with every other entry.
     *
     * Use this instead of a plain key-equality check to avoid false positives
     * when detecting duplicates in the keymappings list.
     */
    export function conflictsKey(a: Keymapping, b: Keymapping): boolean {
      return (
        a.key === b.key &&
        a.ctrl === b.ctrl &&
        a.alt === b.alt &&
        a.meta === b.meta &&
        a.shift === b.shift &&
        // Platforms overlap when either entry is all-platform (null) or
        // both entries target the same specific platform.
        (a.platform === null ||
          b.platform === null ||
          a.platform === b.platform)
      );
    }
  }

  /**
   * Offers `settings.keymappings` the built-in keymappings of the versions it
   * was not offered yet, then records the current version.
   *
   * A built-in keymapping goes to the end of the list, so that the user's
   * entries keep coming first, unless the list maps its key already, for an
   * overlapping platform and with any action. An entry that is the built-in
   * one with the action Ignore, which is how a device on 3.29.0 saves an
   * action it does not know, gets the built-in action back in its place.
   *
   * @param settings the settings to change
   * @returns whether the list changed
   */
  export function addKeymappingDefaults(
    settings: DeepWritable<Settings>,
  ): boolean {
    const offered = settings.keymappingDefaultsVersion ?? 0;
    if (offered >= KEYMAPPING_DEFAULTS_VERSION) {
      return false;
    }
    const keymappings = [...settings.keymappings];
    let changed = false;
    for (const mapping of KEYMAPPING_DEFAULTS_BY_VERSION.slice(
      offered,
    ).flat()) {
      const ignored = keymappings.findIndex(
        (entry) =>
          entry.action === "ignore" &&
          entry.platform === mapping.platform &&
          Keymapping.conflictsKey(entry, mapping),
      );
      if (ignored !== -1) {
        keymappings[ignored] = cloneAsWritable(mapping);
        changed = true;
      } else if (
        !keymappings.some((entry) => Keymapping.conflictsKey(entry, mapping))
      ) {
        keymappings.push(cloneAsWritable(mapping));
        changed = true;
      }
    }
    if (changed) {
      settings.keymappings = keymappings;
    }
    settings.keymappingDefaultsVersion = KEYMAPPING_DEFAULTS_VERSION;
    return changed;
  }

  export type Profile =
    | Profile.DeveloperConsole
    | Profile.Empty
    | Profile.External
    | Profile.Integrated
    | Profile.Invalid;
  export type Profiles = Readonly<Record<string, Profile>>;
  export namespace Profile {
    export type Entry = readonly [key: string, value: Profile];
    export const TYPES: readonly [
      "",
      "invalid",
      "developerConsole",
      "external",
      "integrated",
    ] = deepFreeze([
      "",
      "invalid",
      "developerConsole",
      "external",
      "integrated",
    ]);
    export type Type = (typeof TYPES)[number];
    export type Typed<T extends Type> = Profile & { readonly type: T };
    export function defaultOfType<T extends Type>(
      type: T,
      profiles: Profiles,
      platform?: Platform.All,
      order: readonly string[] = [],
    ): Typed<T> | null {
      return defaultEntryOfType(type, profiles, platform, order)?.[1] ?? null;
    }
    export function defaultEntryOfType<T extends Type>(
      type: T,
      profiles: Profiles,
      platform?: Platform.All,
      order: readonly string[] = [],
    ): readonly [string, Typed<T>] | null {
      for (const [key, profile] of orderedEntries(profiles, order)) {
        if (
          isType(type, profile) &&
          (platform === void 0 || isCompatible(profile, platform))
        ) {
          return [key, profile];
        }
      }
      return null;
    }
    /**
     * @param profiles the profiles
     * @param id an id
     * @returns the profile stored under `id`, never a property every object
     *   inherits (`constructor`, `__proto__`, …)
     */
    export function byId(profiles: Profiles, id: string): Profile | null {
      return Object.hasOwn(profiles, id) ? (profiles[id] ?? null) : null;
    }
    /**
     * @param key a preset
     * @returns a copy of the preset that remembers which preset it is, when
     *   it runs a program
     */
    export function fromPreset(
      key: ProfilePresetKeys[number],
    ): DeepWritable<Profile> {
      const value = cloneAsWritable<Profile>(PROFILE_PRESETS[key]);
      return value.type === "external" || value.type === "integrated"
        ? { ...value, preset: key }
        : value;
    }
    /**
     * @param profile a profile
     * @param id the id it is stored under, if known
     * @returns the preset the profile belongs to: its stored `preset`, else
     *   its id. A key counts only if it names a preset of the profile's type.
     */
    export function presetOf(
      profile: Profile,
      id: string | null = null,
    ): ProfilePresetKeys[number] | null {
      const stored: unknown = "preset" in profile ? profile.preset : void 0;
      for (const candidate of [stored, id]) {
        if (
          inSet(PROFILE_PRESET_KEYS, candidate) &&
          PROFILE_PRESETS[candidate].type === profile.type
        ) {
          return candidate;
        }
      }
      return null;
    }
    /**
     * @param profile a profile that runs a program
     * @param id the id it is stored under, if known
     * @param current the platform of this device
     * @returns what the executable reset restores: the executable of the
     *   preset the profile belongs to, for the platform it targets, else that
     *   of the default profile of its type for that platform
     */
    export function defaultExecutable(
      profile: External | Integrated,
      id: string | null,
      current: Platform.All,
    ): string {
      const target = targetPlatform(profile.platforms, current),
        key = presetOf(profile, id);
      if (key === null) {
        return platformDefaultExecutable(profile.type, target);
      }
      // Of the profile's type (presetOf checks it), so it has an executable.
      const preset: Profile = PROFILE_PRESETS[key];
      if (preset.type !== "external" && preset.type !== "integrated") {
        return platformDefaultExecutable(profile.type, target);
      }
      return (
        (target === "win32" ? PROFILE_PRESET_WIN32_EXECUTABLES[key] : void 0) ??
        preset.executable
      );
    }
    /**
     * @param platforms the platforms a profile targets
     * @param current the platform of this device
     * @returns the platform the profile's executable is for
     */
    function targetPlatform(
      platforms: Platforms<Pseudoterminal.SupportedPlatforms[number]>,
      current: Platform.All,
    ): Pseudoterminal.SupportedPlatforms[number] {
      const win = platforms.win32 === true,
        darwin = platforms.darwin === true,
        linux = platforms.linux === true;
      // A profile for both or for neither follows this device.
      if (win === (darwin || linux) ? current === "win32" : win) {
        return "win32";
      }
      if (darwin !== linux) {
        return darwin ? "darwin" : "linux";
      }
      // A device that is neither gets Linux: its defaults, sh and xterm, come
      // from presets made for macOS too.
      return current === "darwin" ? "darwin" : "linux";
    }
    /**
     * @param type a type that runs a program
     * @param platform a platform
     * @returns the executable of the default profile of `type` for `platform`
     */
    function platformDefaultExecutable(
      type: "external" | "integrated",
      platform: Pseudoterminal.SupportedPlatforms[number],
    ): string {
      const defaults =
        type === "external"
          ? {
              darwin: PROFILE_PRESETS.darwinExternalDefault,
              linux: PROFILE_PRESETS.linuxExternalDefault,
              win32: PROFILE_PRESETS.win32ExternalDefault,
            }
          : {
              darwin: PROFILE_PRESETS.darwinIntegratedDefault,
              linux: PROFILE_PRESETS.linuxIntegratedDefault,
              win32: PROFILE_PRESETS.win32IntegratedDefault,
            };
      return defaults[platform].executable;
    }
    /**
     * @param profiles the profiles, in their stored order
     * @param order ids in a device's order
     * @returns the profiles that `order` names, in its order, then the others
     *   in their stored order. Ids of missing profiles and repeats are skipped.
     */
    export function orderedEntries(
      profiles: Profiles,
      order: readonly string[],
    ): Entry[] {
      const ret: Entry[] = [],
        seen = new Set<string>();
      for (const id of order) {
        const profile = seen.has(id) ? null : byId(profiles, id);
        if (profile) {
          seen.add(id);
          ret.push([id, profile]);
        }
      }
      for (const entry of Object.entries(profiles)) {
        if (!seen.has(entry[0])) {
          ret.push(entry);
        }
      }
      return ret;
    }
    export function isCompatible(
      profile: Profile,
      platform: Platform.All,
    ): boolean {
      if (!("platforms" in profile)) {
        return true;
      }
      const platforms = launderUnchecked<AnyObject>(profile.platforms),
        supported = platforms[platform];
      if (typeof supported === "boolean" && supported) {
        return true;
      }
      return false;
    }
    export function isType<T extends Type>(
      type: T,
      profile: Profile,
    ): profile is Typed<T> {
      return profile.type === type;
    }
    export function name(profile: Profile): string {
      const { name: name0 } = profile;
      if (typeof name0 === "string") {
        return name0;
      }
      return "";
    }
    export function info([id, profile]: Entry): {
      readonly id: string;
      readonly name: string;
      readonly nameOrID: string;
      readonly profile: Profile;
    } {
      const name0 = name(profile);
      return Object.freeze({
        id,
        name: name0,
        nameOrID: name0 || id,
        profile,
      });
    }
    export type Platforms<T extends string> = Readonly<
      Partial<Record<T, boolean>>
    >;
    interface Base {
      readonly type: Type;
      readonly name: string;
      readonly followTheme: boolean;
      readonly restoreHistory: boolean;
      readonly rightClickAction: RightClickActionAddon.Action;
      readonly successExitCodes: readonly string[];
      readonly terminalOptions: TerminalOptions;
    }
    export interface Empty extends Base {
      readonly type: "";
    }
    export interface Invalid {
      readonly [_: string]: unknown;
      readonly type: "invalid";
    }
    export interface DeveloperConsole extends Base {
      readonly type: "developerConsole";
    }
    export interface External extends Base {
      readonly type: "external";
      readonly executable: string;
      readonly args: readonly string[];
      readonly environment: readonly (readonly [string, string])[];
      readonly platforms: Platforms<Pseudoterminal.SupportedPlatforms[number]>;
      /** Key of the preset the profile was made from; the executable reset reads it. */
      readonly preset?: string;
    }
    export interface Integrated extends Base {
      readonly type: "integrated";
      readonly executable: string;
      readonly args: readonly string[];
      readonly environment: readonly (readonly [string, string])[];
      readonly platforms: Platforms<Pseudoterminal.SupportedPlatforms[number]>;
      /** Key of the preset the profile was made from; the executable reset reads it. */
      readonly preset?: string;
      /**
       * Python that spawns the pseudoterminal: a command name or a path valid
       * on every platform the profile enables, since it syncs. On Windows an
       * empty value inherits the plugin-level setting; elsewhere it disables
       * Python.
       */
      readonly pythonExecutable: string;
      /** Synced user intent; this device may use ConHost at runtime. */
      readonly win32Backend: Win32Backend;
    }
    /** Windows process and pseudoterminal implementations, in the order the
     * profile editor offers them. */
    export const WIN32_BACKENDS: readonly ["conpty", "legacy"] = deepFreeze([
      "conpty",
      "legacy",
    ]);
    export type Win32Backend = (typeof WIN32_BACKENDS)[number];
    export const DEFAULTS: {
      readonly [key in Type]: DeepRequired<
        Omit<Typed<key>, "preset" | "terminalOptions">
      > &
        Typed<key>;
    } = deepFreeze({
      "": PROFILE_PRESETS.empty,
      developerConsole: {
        followTheme: true,
        name: "",
        restoreHistory: false,
        rightClickAction: "copyPaste",
        successExitCodes: DEFAULT_SUCCESS_EXIT_CODES,
        terminalOptions: DEFAULT_TERMINAL_OPTIONS,
        type: "developerConsole",
      },
      external: {
        args: [],
        environment: [],
        executable: "",
        followTheme: true,
        name: "",
        platforms: {
          darwin: false,
          linux: false,
          win32: false,
        },
        restoreHistory: false,
        rightClickAction: "copyPaste",
        successExitCodes: DEFAULT_SUCCESS_EXIT_CODES,
        terminalOptions: DEFAULT_TERMINAL_OPTIONS,
        type: "external",
      },
      integrated: {
        args: [],
        environment: [],
        executable: "",
        followTheme: true,
        name: "",
        platforms: {
          darwin: false,
          linux: false,
          win32: false,
        },
        pythonExecutable: "",
        restoreHistory: false,
        rightClickAction: "copyPaste",
        successExitCodes: DEFAULT_SUCCESS_EXIT_CODES,
        terminalOptions: DEFAULT_TERMINAL_OPTIONS,
        type: "integrated",
        win32Backend: "conpty",
      },
      invalid: {
        type: "invalid",
      },
    });

    /** Validates and normalises an `environment` field from persisted data.
     *  Each element must be a two-element `[string, string]` array; invalid
     *  elements are silently dropped rather than falling the whole array back
     *  to the default. */
    function fixEnvironment(val: unknown): [string, string][] {
      if (!Array.isArray(val)) {
        return [];
      }
      const result: [string, string][] = [];
      for (const entry of val satisfies readonly unknown[] as readonly unknown[]) {
        if (!Array.isArray(entry)) {
          continue;
        }
        const [k, v] = entry satisfies readonly unknown[] as readonly unknown[];
        if (typeof k !== "string" || typeof v !== "string") {
          continue;
        }
        result.push([k, v]);
      }
      return result;
    }

    export function fix(self0: unknown): Fixed<Profile> {
      const unc = launderUnchecked<Invalid>(self0),
        fixPlatforms = <
          V extends Platforms<Vs[number]>,
          const Vs extends ReadonlyTuple<string>,
        >(
          defaults: V,
          // eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- Unchecked<V> keeps each platform key optional until its value is validated.
          from: Unchecked<V>,
          set: Vs,
        ): Platforms<Vs[number]> => {
          // Both callers pass {} for a missing field or an explicit null.
          if (unc["platforms"] === null || !isPlainObject(from)) {
            return { ...defaults };
          }
          const ret2: Partial<Record<Vs[number], boolean>> = {};
          for (const platform0 of set) {
            const platform: Vs[number] = platform0;
            if (!(platform in from)) {
              continue;
            }
            const value = from[platform];
            ret2[platform] =
              typeof value === "boolean" ? value : defaults[platform];
          }
          return ret2;
        };

      const fixed = markFixed(
        self0,
        ((): DeepWritable<Profile> => {
          const type = inSet(TYPES, unc.type) ? unc.type : "invalid";
          switch (type) {
            case "": {
              return {
                followTheme: fixTyped(DEFAULTS[type], unc, "followTheme", [
                  "boolean",
                ]),
                name: fixTyped(DEFAULTS[type], unc, "name", ["string"]),
                restoreHistory: fixTyped(
                  DEFAULTS[type],
                  unc,
                  "restoreHistory",
                  ["boolean"],
                ),
                rightClickAction: fixInSet(
                  DEFAULTS[type],
                  unc,
                  "rightClickAction",
                  RightClickActionAddon.ACTIONS,
                ),
                successExitCodes: fixArray(
                  DEFAULTS[type],
                  unc,
                  "successExitCodes",
                  ["string"],
                ),
                terminalOptions: fixTerminalOptions(unc["terminalOptions"])
                  .value,
                type,
              } satisfies Typed<typeof type>;
            }
            case "developerConsole": {
              return {
                followTheme: fixTyped(DEFAULTS[type], unc, "followTheme", [
                  "boolean",
                ]),
                name: fixTyped(DEFAULTS[type], unc, "name", ["string"]),
                restoreHistory: fixTyped(
                  DEFAULTS[type],
                  unc,
                  "restoreHistory",
                  ["boolean"],
                ),
                rightClickAction: fixInSet(
                  DEFAULTS[type],
                  unc,
                  "rightClickAction",
                  RightClickActionAddon.ACTIONS,
                ),
                successExitCodes: fixArray(
                  DEFAULTS[type],
                  unc,
                  "successExitCodes",
                  ["string"],
                ),
                terminalOptions: fixTerminalOptions(unc["terminalOptions"])
                  .value,
                type,
              } satisfies Typed<typeof type>;
            }
            case "external": {
              return {
                args: fixArray(DEFAULTS[type], unc, "args", ["string"]),
                environment: fixEnvironment(unc["environment"]),
                executable: fixTyped(DEFAULTS[type], unc, "executable", [
                  "string",
                ]),
                followTheme: fixTyped(DEFAULTS[type], unc, "followTheme", [
                  "boolean",
                ]),
                name: fixTyped(DEFAULTS[type], unc, "name", ["string"]),
                platforms: fixPlatforms(
                  DEFAULTS[type].platforms,
                  unc["platforms"] ?? {},
                  Pseudoterminal.SUPPORTED_PLATFORMS,
                ),
                ...(typeof unc["preset"] === "string"
                  ? { preset: unc["preset"] }
                  : {}),
                restoreHistory: fixTyped(
                  DEFAULTS[type],
                  unc,
                  "restoreHistory",
                  ["boolean"],
                ),
                rightClickAction: fixInSet(
                  DEFAULTS[type],
                  unc,
                  "rightClickAction",
                  RightClickActionAddon.ACTIONS,
                ),
                successExitCodes: fixArray(
                  DEFAULTS[type],
                  unc,
                  "successExitCodes",
                  ["string"],
                ),
                terminalOptions: fixTerminalOptions(unc["terminalOptions"])
                  .value,
                type,
              } satisfies Typed<typeof type>;
            }
            case "integrated": {
              const platforms = fixPlatforms(
                DEFAULTS[type].platforms,
                unc["platforms"] ?? {},
                Pseudoterminal.SUPPORTED_PLATFORMS,
              );
              return {
                args: fixArray(DEFAULTS[type], unc, "args", ["string"]),
                environment: fixEnvironment(unc["environment"]),
                executable: fixTyped(DEFAULTS[type], unc, "executable", [
                  "string",
                ]),
                followTheme: fixTyped(DEFAULTS[type], unc, "followTheme", [
                  "boolean",
                ]),
                name: fixTyped(DEFAULTS[type], unc, "name", ["string"]),
                platforms,
                ...(typeof unc["preset"] === "string"
                  ? { preset: unc["preset"] }
                  : {}),
                // Released Windows-only presets stored python3. Writing
                // win32Backend below makes this inheritance migration one-time.
                pythonExecutable:
                  unc["win32Backend"] === void 0 &&
                  unc["pythonExecutable"] === "python3" &&
                  platforms.win32 === true &&
                  platforms.darwin !== true &&
                  platforms.linux !== true
                    ? ""
                    : fixTyped(DEFAULTS[type], unc, "pythonExecutable", [
                        "string",
                      ]),
                restoreHistory: fixTyped(
                  DEFAULTS[type],
                  unc,
                  "restoreHistory",
                  ["boolean"],
                ),
                rightClickAction: fixInSet(
                  DEFAULTS[type],
                  unc,
                  "rightClickAction",
                  RightClickActionAddon.ACTIONS,
                ),
                successExitCodes: fixArray(
                  DEFAULTS[type],
                  unc,
                  "successExitCodes",
                  ["string"],
                ),
                terminalOptions: fixTerminalOptions(unc["terminalOptions"])
                  .value,
                type,
                // useWin32Conhost (retired) is ignored; a missing
                // win32Backend takes the default.
                win32Backend: fixInSet(
                  DEFAULTS[type],
                  unc,
                  "win32Backend",
                  WIN32_BACKENDS,
                ),
              } satisfies Typed<typeof type>;
            }
            case "invalid": {
              return {
                ...unc,
                type,
              } satisfies Typed<typeof type>;
            }
            // No default
          }
        })(),
      );
      // A value without a known type becomes an invalid profile that keeps
      // every key it has. Only adding `type`, it would pass as unchanged.
      return fixed.value.type === "invalid" && unc.type !== "invalid"
        ? Object.freeze({ valid: false, value: fixed.value })
        : fixed;
    }

    export type TerminalOptions = Omit<
      DeepReadonly<ITerminalOptions>,
      "documentOverride"
    > & { readonly documentOverride: null };
    export namespace TerminalOptions {
      export const FONT_WEIGHTS = deepFreeze([
        "100",
        "200",
        "300",
        "400",
        "500",
        "600",
        "700",
        "800",
        "900",
        "bold",
        "normal",
      ]) satisfies readonly FontWeight[];
    }
    export function fixTerminalOptions(self0: unknown): Fixed<TerminalOptions> {
      const unc = launderUnchecked<TerminalOptions>(self0),
        ret2 = {
          allowProposedApi: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "allowProposedApi",
            ["undefined", "boolean"],
          ),
          allowTransparency: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "allowTransparency",
            ["undefined", "boolean"],
          ),
          altClickMovesCursor: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "altClickMovesCursor",
            ["undefined", "boolean"],
          ),
          convertEol: fixTyped(DEFAULT_TERMINAL_OPTIONS, unc, "convertEol", [
            "undefined",
            "boolean",
          ]),
          cursorBlink: fixTyped(DEFAULT_TERMINAL_OPTIONS, unc, "cursorBlink", [
            "undefined",
            "boolean",
          ]),
          cursorInactiveStyle: fixInSet(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "cursorInactiveStyle",
            [void 0, "bar", "block", "none", "outline", "underline"],
          ),
          cursorStyle: fixInSet(DEFAULT_TERMINAL_OPTIONS, unc, "cursorStyle", [
            void 0,
            "bar",
            "block",
            "underline",
          ]),
          cursorWidth: fixTyped(DEFAULT_TERMINAL_OPTIONS, unc, "cursorWidth", [
            "undefined",
            "number",
          ]),
          customGlyphs: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "customGlyphs",
            ["undefined", "boolean"],
          ),
          disableStdin: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "disableStdin",
            ["undefined", "boolean"],
          ),
          // Do not expose `documentOverride`
          documentOverride: null,
          drawBoldTextInBrightColors: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "drawBoldTextInBrightColors",
            ["undefined", "boolean"],
          ),
          fastScrollSensitivity: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "fastScrollSensitivity",
            ["undefined", "number"],
          ),
          fontFamily: fixTyped(DEFAULT_TERMINAL_OPTIONS, unc, "fontFamily", [
            "undefined",
            "string",
          ]),
          fontSize: fixTyped(DEFAULT_TERMINAL_OPTIONS, unc, "fontSize", [
            "undefined",
            "number",
          ]),
          fontWeight: ((): FontWeight | undefined => {
            const ret = fixTyped(DEFAULT_TERMINAL_OPTIONS, unc, "fontWeight", [
              "undefined",
              "number",
              "string",
            ]);
            return typeof ret === "string"
              ? fixInSet(
                  DEFAULT_TERMINAL_OPTIONS,
                  unc,
                  "fontWeight",
                  TerminalOptions.FONT_WEIGHTS,
                )
              : ret;
          })(),
          fontWeightBold: ((): FontWeight | undefined => {
            const ret = fixTyped(
              DEFAULT_TERMINAL_OPTIONS,
              unc,
              "fontWeightBold",
              ["undefined", "number", "string"],
            );
            return typeof ret === "string"
              ? fixInSet(
                  DEFAULT_TERMINAL_OPTIONS,
                  unc,
                  "fontWeightBold",
                  TerminalOptions.FONT_WEIGHTS,
                )
              : ret;
          })(),
          ignoreBracketedPasteMode: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "ignoreBracketedPasteMode",
            ["undefined", "boolean"],
          ),
          letterSpacing: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "letterSpacing",
            ["undefined", "number"],
          ),
          lineHeight: fixTyped(DEFAULT_TERMINAL_OPTIONS, unc, "lineHeight", [
            "undefined",
            "number",
          ]),
          linkHandler:
            unc.linkHandler === void 0
              ? unc.linkHandler
              : ((): ILinkHandler => {
                  const unc2 = launderUnchecked<ILinkHandler>(unc.linkHandler),
                    ret = {
                      activate: fixTyped(
                        DEFAULT_LINK_HANDLER,
                        unc2,
                        "activate",
                        ["function"],
                      ) as ILinkHandler["activate"],
                      allowNonHttpProtocols: fixTyped(
                        DEFAULT_LINK_HANDLER,
                        unc2,
                        "allowNonHttpProtocols",
                        ["undefined", "boolean"],
                      ),

                      hover: fixTyped(DEFAULT_LINK_HANDLER, unc2, "hover", [
                        "undefined",
                        "function",
                      ]) as ILinkHandler["hover"],

                      leave: fixTyped(DEFAULT_LINK_HANDLER, unc2, "leave", [
                        "undefined",
                        "function",
                      ]) as ILinkHandler["leave"],
                    } satisfies RequiredWithUndefined<ILinkHandler>;
                  return {
                    ...omitBy(ret, (value) => typeof value === "undefined"),
                    activate: ret.activate,
                  };
                })(),
          logLevel: fixInSet(DEFAULT_TERMINAL_OPTIONS, unc, "logLevel", [
            void 0,
            "debug",
            "error",
            "info",
            "off",
            "warn",
          ]),
          logger:
            unc.logger === void 0
              ? unc.logger
              : ((): ILogger => {
                  const unc2 = launderUnchecked<ILogger>(unc.logger),
                    ret = {
                      debug: fixTyped(DEFAULT_LOGGER, unc2, "debug", [
                        "function",
                      ]) as ILogger["debug"],

                      error: fixTyped(DEFAULT_LOGGER, unc2, "error", [
                        "function",
                      ]) as ILogger["error"],

                      info: fixTyped(DEFAULT_LOGGER, unc2, "info", [
                        "function",
                      ]) as ILogger["info"],

                      trace: fixTyped(DEFAULT_LOGGER, unc2, "trace", [
                        "function",
                      ]) as ILogger["trace"],

                      warn: fixTyped(DEFAULT_LOGGER, unc2, "warn", [
                        "function",
                      ]) as ILogger["warn"],
                    } satisfies RequiredWithUndefined<ILogger>;
                  return {
                    ...omitBy(ret, (value) => typeof value === "undefined"),
                    debug: ret.debug,
                    error: ret.error,
                    info: ret.info,
                    trace: ret.trace,
                    warn: ret.warn,
                  };
                })(),
          macOptionClickForcesSelection: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "macOptionClickForcesSelection",
            ["undefined", "boolean"],
          ),
          macOptionIsMeta: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "macOptionIsMeta",
            ["undefined", "boolean"],
          ),
          minimumContrastRatio: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "minimumContrastRatio",
            ["undefined", "number"],
          ),
          overviewRuler:
            unc.overviewRuler === void 0
              ? unc.overviewRuler
              : ((): IOverviewRulerOptions => {
                  const unc2 = launderUnchecked<IOverviewRulerOptions>(
                      unc.overviewRuler,
                    ),
                    ret = {
                      showBottomBorder: fixTyped(
                        DEFAULT_OVERVIEW_RULER_OPTIONS,
                        unc2,
                        "showBottomBorder",
                        ["undefined", "boolean"],
                      ),
                      showTopBorder: fixTyped(
                        DEFAULT_OVERVIEW_RULER_OPTIONS,
                        unc2,
                        "showTopBorder",
                        ["undefined", "boolean"],
                      ),
                      width: fixTyped(
                        DEFAULT_OVERVIEW_RULER_OPTIONS,
                        unc2,
                        "width",
                        ["undefined", "number"],
                      ),
                    } satisfies RequiredWithUndefined<IOverviewRulerOptions>;
                  return omitBy(ret, (value) => typeof value === "undefined");
                })(),
          reflowCursorLine: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "reflowCursorLine",
            ["undefined", "boolean"],
          ),
          rescaleOverlappingGlyphs: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "rescaleOverlappingGlyphs",
            ["undefined", "boolean"],
          ),
          rightClickSelectsWord: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "rightClickSelectsWord",
            ["undefined", "boolean"],
          ),
          screenReaderMode: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "screenReaderMode",
            ["undefined", "boolean"],
          ),
          scrollOnEraseInDisplay: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "scrollOnEraseInDisplay",
            ["undefined", "boolean"],
          ),
          scrollOnUserInput: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "scrollOnUserInput",
            ["undefined", "boolean"],
          ),
          scrollSensitivity: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "scrollSensitivity",
            ["undefined", "number"],
          ),
          scrollback: fixTyped(DEFAULT_TERMINAL_OPTIONS, unc, "scrollback", [
            "undefined",
            "number",
          ]),
          smoothScrollDuration: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "smoothScrollDuration",
            ["undefined", "number"],
          ),
          tabStopWidth: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "tabStopWidth",
            ["undefined", "number"],
          ),
          theme:
            unc.theme === void 0
              ? unc.theme
              : ((): ITheme => {
                  const unc2 = launderUnchecked<ITheme>(unc.theme),
                    ret = {
                      background: fixTyped(DEFAULT_THEME, unc2, "background", [
                        "undefined",
                        "string",
                      ]),
                      black: fixTyped(DEFAULT_THEME, unc2, "black", [
                        "undefined",
                        "string",
                      ]),
                      blue: fixTyped(DEFAULT_THEME, unc2, "blue", [
                        "undefined",
                        "string",
                      ]),
                      brightBlack: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "brightBlack",
                        ["undefined", "string"],
                      ),
                      brightBlue: fixTyped(DEFAULT_THEME, unc2, "brightBlue", [
                        "undefined",
                        "string",
                      ]),
                      brightCyan: fixTyped(DEFAULT_THEME, unc2, "brightCyan", [
                        "undefined",
                        "string",
                      ]),
                      brightGreen: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "brightGreen",
                        ["undefined", "string"],
                      ),
                      brightMagenta: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "brightMagenta",
                        ["undefined", "string"],
                      ),
                      brightRed: fixTyped(DEFAULT_THEME, unc2, "brightRed", [
                        "undefined",
                        "string",
                      ]),
                      brightWhite: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "brightWhite",
                        ["undefined", "string"],
                      ),
                      brightYellow: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "brightYellow",
                        ["undefined", "string"],
                      ),
                      cursor: fixTyped(DEFAULT_THEME, unc2, "cursor", [
                        "undefined",
                        "string",
                      ]),
                      cursorAccent: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "cursorAccent",
                        ["undefined", "string"],
                      ),
                      cyan: fixTyped(DEFAULT_THEME, unc2, "cyan", [
                        "undefined",
                        "string",
                      ]),
                      extendedAnsi:
                        unc2.extendedAnsi === void 0 ||
                        isHomogenousArray(["string"], unc2.extendedAnsi)
                          ? unc2.extendedAnsi
                          : DEFAULT_THEME.extendedAnsi,
                      foreground: fixTyped(DEFAULT_THEME, unc2, "foreground", [
                        "undefined",
                        "string",
                      ]),
                      green: fixTyped(DEFAULT_THEME, unc2, "green", [
                        "undefined",
                        "string",
                      ]),
                      magenta: fixTyped(DEFAULT_THEME, unc2, "magenta", [
                        "undefined",
                        "string",
                      ]),
                      overviewRulerBorder: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "overviewRulerBorder",
                        ["undefined", "string"],
                      ),
                      red: fixTyped(DEFAULT_THEME, unc2, "red", [
                        "undefined",
                        "string",
                      ]),
                      scrollbarSliderBackground: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "scrollbarSliderBackground",
                        ["undefined", "string"],
                      ),
                      scrollbarSliderActiveBackground: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "scrollbarSliderActiveBackground",
                        ["undefined", "string"],
                      ),
                      scrollbarSliderHoverBackground: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "scrollbarSliderHoverBackground",
                        ["undefined", "string"],
                      ),
                      selectionBackground: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "selectionBackground",
                        ["undefined", "string"],
                      ),
                      selectionForeground: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "selectionForeground",
                        ["undefined", "string"],
                      ),
                      selectionInactiveBackground: fixTyped(
                        DEFAULT_THEME,
                        unc2,
                        "selectionInactiveBackground",
                        ["undefined", "string"],
                      ),
                      white: fixTyped(DEFAULT_THEME, unc2, "white", [
                        "undefined",
                        "string",
                      ]),
                      yellow: fixTyped(DEFAULT_THEME, unc2, "yellow", [
                        "undefined",
                        "string",
                      ]),
                    } satisfies RequiredWithUndefined<ITheme>;
                  return omitBy(ret, (value) => typeof value === "undefined");
                })(),
          windowOptions:
            unc.windowOptions === void 0
              ? unc.windowOptions
              : ((): IWindowOptions => {
                  const unc2 = launderUnchecked<IWindowOptions>(
                      unc.windowOptions,
                    ),
                    ret = {
                      fullscreenWin: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "fullscreenWin",
                        ["undefined", "boolean"],
                      ),
                      getCellSizePixels: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "getCellSizePixels",
                        ["undefined", "boolean"],
                      ),
                      getIconTitle: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "getIconTitle",
                        ["undefined", "boolean"],
                      ),
                      getScreenSizeChars: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "getScreenSizeChars",
                        ["undefined", "boolean"],
                      ),
                      getScreenSizePixels: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "getScreenSizePixels",
                        ["undefined", "boolean"],
                      ),
                      getWinPosition: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "getWinPosition",
                        ["undefined", "boolean"],
                      ),
                      getWinSizeChars: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "getWinSizeChars",
                        ["undefined", "boolean"],
                      ),
                      getWinSizePixels: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "getWinSizePixels",
                        ["undefined", "boolean"],
                      ),
                      getWinState: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "getWinState",
                        ["undefined", "boolean"],
                      ),
                      getWinTitle: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "getWinTitle",
                        ["undefined", "boolean"],
                      ),
                      lowerWin: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "lowerWin",
                        ["undefined", "boolean"],
                      ),
                      maximizeWin: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "maximizeWin",
                        ["undefined", "boolean"],
                      ),
                      minimizeWin: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "minimizeWin",
                        ["undefined", "boolean"],
                      ),
                      popTitle: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "popTitle",
                        ["undefined", "boolean"],
                      ),
                      pushTitle: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "pushTitle",
                        ["undefined", "boolean"],
                      ),
                      raiseWin: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "raiseWin",
                        ["undefined", "boolean"],
                      ),
                      refreshWin: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "refreshWin",
                        ["undefined", "boolean"],
                      ),
                      restoreWin: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "restoreWin",
                        ["undefined", "boolean"],
                      ),
                      setWinLines: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "setWinLines",
                        ["undefined", "boolean"],
                      ),
                      setWinPosition: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "setWinPosition",
                        ["undefined", "boolean"],
                      ),
                      setWinSizeChars: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "setWinSizeChars",
                        ["undefined", "boolean"],
                      ),
                      setWinSizePixels: fixTyped(
                        DEFAULT_WINDOW_OPTIONS,
                        unc2,
                        "setWinSizePixels",
                        ["undefined", "boolean"],
                      ),
                    } satisfies RequiredWithUndefined<IWindowOptions>;
                  return omitBy(ret, (value) => typeof value === "undefined");
                })(),
          windowsPty:
            unc.windowsPty === void 0
              ? unc.windowsPty
              : ((): IWindowsPty => {
                  const unc2 = launderUnchecked<IWindowsPty>(unc.windowsPty),
                    ret = {
                      backend: fixInSet(DEFAULT_WINDOWS_PTY, unc2, "backend", [
                        void 0,
                        "conpty",
                        "winpty",
                      ]),
                      buildNumber: fixTyped(
                        DEFAULT_WINDOWS_PTY,
                        unc2,
                        "buildNumber",
                        ["undefined", "number"],
                      ),
                    } satisfies RequiredWithUndefined<IWindowsPty>;
                  return omitBy(ret, (value) => typeof value === "undefined");
                })(),
          wordSeparator: fixTyped(
            DEFAULT_TERMINAL_OPTIONS,
            unc,
            "wordSeparator",
            ["undefined", "string"],
          ),
        } satisfies RequiredWithUndefined<TerminalOptions>;
      return markFixed(self0, {
        ...omitBy(ret2, (value) => typeof value === "undefined"),
        documentOverride: DEFAULT_TERMINAL_OPTIONS.documentOverride,
      });
    }
  }
  /**
   * The stored Program status, or the one the builds before it stood for:
   * their experiment's switch, which was on only for a stored `true`, with
   * their Motion setting (`loop` moved the dots).
   *
   * @param self0 the stored settings, as read
   * @returns the Program status to keep
   */
  function fixTabStatus(self0: unknown): TabStatus {
    // Own keys only, as `fixExperiments` reads them: a stored `__proto__`
    // object makes a laundered copy inherit what it holds.
    const tabStatus = ownValue(self0, "tabStatus");
    if (inSet(TAB_STATUSES, tabStatus)) {
      return tabStatus;
    }
    if (ownValue(ownValue(self0, "experiments"), "tabStatus") === true) {
      return ownValue(self0, "tabStatusAnimation") === "loop"
        ? "animated"
        : "still";
    }
    return DEFAULT.tabStatus;
  }

  /**
   * @param value what was read
   * @param key a key
   * @returns the value `value` itself holds under `key`, or `undefined` when
   *   it holds none (an inherited one included) or is no object
   */
  function ownValue(value: unknown, key: string): unknown {
    if (typeof value !== "object" || value === null) {
      return undefined;
    }
    const own: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
    return own;
  }

  /**
   * The version of the built-in keymappings, as {@link Settings.fix} keeps
   * it. A data.json from before there were versions has none and keeps none,
   * so that it loads unchanged, also on a device that has not updated; the
   * built-in keymappings it lacks are added outside the fixer, by
   * {@link addKeymappingDefaults}. Without a list of its own, the list is the
   * default one, which has every built-in keymapping.
   *
   * A later version comes back to this one when the list holds an action
   * that this version does not know and so loads as Ignore: the later
   * version then offers its built-in keymappings again and gives such an
   * entry its action back, as this version does after 3.29.0.
   *
   * @param unc the settings read
   * @returns the version, or nothing
   */
  function fixKeymappingDefaultsVersion(
    unc: Unchecked<Settings>,
  ): Pick<Settings, "keymappingDefaultsVersion"> {
    const { keymappingDefaultsVersion: version, keymappings } = unc;
    if (
      typeof version === "number" &&
      Number.isSafeInteger(version) &&
      version >= 0
    ) {
      if (
        version > KEYMAPPING_DEFAULTS_VERSION &&
        Array.isArray(keymappings) &&
        keymappings.some(
          (mapping: unknown) =>
            !isKeymappingAction(launderUnchecked<Keymapping>(mapping).action),
        )
      ) {
        return { keymappingDefaultsVersion: KEYMAPPING_DEFAULTS_VERSION };
      }
      return { keymappingDefaultsVersion: version };
    }
    if (!Array.isArray(keymappings)) {
      return { keymappingDefaultsVersion: KEYMAPPING_DEFAULTS_VERSION };
    }
    return version === undefined ? {} : { keymappingDefaultsVersion: 0 };
  }

  export function fix(self0: unknown): Fixed<Settings> {
    const unc = launderUnchecked<Settings>(self0),
      { profiles } = unc,
      entries =
        typeof profiles === "object" && profiles
          ? Object.entries(profiles).map(
              ([id, profile]): readonly [string, Fixed<Profile>] => [
                id,
                Profile.fix(profile),
              ],
            )
          : null,
      fixedProfiles: DeepWritable<Profiles> = entries
        ? Object.fromEntries(entries.map(([id, { value }]) => [id, value]))
        : cloneAsWritable(DEFAULT.profiles);

    const fixed = {
      ...PluginContext.Settings.fix(self0).value,
      addToCommand: fixTyped(DEFAULT, unc, "addToCommand", ["boolean"]),
      addToContextMenu: fixTyped(DEFAULT, unc, "addToContextMenu", ["boolean"]),
      createInstanceNearExistingOnes: fixTyped(
        DEFAULT,
        unc,
        "createInstanceNearExistingOnes",
        ["boolean"],
      ),
      errorNoticeTimeout: fixTyped(DEFAULT, unc, "errorNoticeTimeout", [
        "number",
      ]),
      experiments: fixExperiments(unc["experiments"], EXPERIMENTS),
      exposeInternalModules: fixTyped(DEFAULT, unc, "exposeInternalModules", [
        "boolean",
      ]),
      focusOnNewInstance: fixTyped(DEFAULT, unc, "focusOnNewInstance", [
        "boolean",
      ]),
      hideStatusBar: fixInSet(
        DEFAULT,
        unc,
        "hideStatusBar",
        HIDE_STATUS_BAR_OPTIONS,
      ),
      showTerminalTabPrefix: fixTyped(DEFAULT, unc, "showTerminalTabPrefix", [
        "boolean",
      ]),
      tabStatus: fixTabStatus(self0),
      showProgramIcon: fixTyped(DEFAULT, unc, "showProgramIcon", ["boolean"]),
      interceptKeysWhenFocused: fixTyped(
        DEFAULT,
        unc,
        "interceptKeysWhenFocused",
        ["boolean"],
      ),
      interceptLogging: fixTyped(DEFAULT, unc, "interceptLogging", ["boolean"]),
      keymappings: (() => {
        const { keymappings } = unc;
        if (Array.isArray(keymappings)) {
          return keymappings.map((m: unknown) => Keymapping.fix(m).value);
        }
        return cloneAsWritable(DEFAULT.keymappings);
      })(),
      ...fixKeymappingDefaultsVersion(unc),
      language: fixInSet(DEFAULT, unc, "language", DEFAULTABLE_LANGUAGES),
      macOSOptionKeyPassthrough: fixTyped(
        DEFAULT,
        unc,
        "macOSOptionKeyPassthrough",
        ["boolean"],
      ),
      rightClickAction: fixInSet(
        DEFAULT,
        unc,
        "rightClickAction",
        RightClickActionAddon.ACTIONS,
      ),
      newInstanceBehavior: fixInSet(
        DEFAULT,
        unc,
        "newInstanceBehavior",
        NEW_INSTANCE_BEHAVIORS,
      ),
      noticeTimeout: fixTyped(DEFAULT, unc, "noticeTimeout", ["number"]),
      openChangelogOnUpdate: fixTyped(DEFAULT, unc, "openChangelogOnUpdate", [
        "boolean",
      ]),
      pinNewInstance: fixTyped(DEFAULT, unc, "pinNewInstance", ["boolean"]),
      preferredRenderer: fixInSet(
        DEFAULT,
        unc,
        "preferredRenderer",
        PREFERRED_RENDERER_OPTIONS,
      ),
      prewarmConPty: fixTyped(DEFAULT, unc, "prewarmConPty", ["boolean"]),
      windowsTerminalConsoleHost: fixTyped(
        DEFAULT,
        unc,
        "windowsTerminalConsoleHost",
        ["boolean"],
      ),
      pythonExecutable: fixTyped(DEFAULT, unc, "pythonExecutable", ["string"]),
      profiles: fixedProfiles,
      // defaultProfile will be validated against fixedProfiles
      defaultProfile: ((): Settings.DefaultProfile => {
        const raw = unc.defaultProfile;
        if (isNil(raw)) {
          return null;
        }
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- Intended conversion.
        const rp = String(raw);
        if (rp && Object.hasOwn(fixedProfiles, rp)) {
          return rp as Settings.DefaultProfile;
        }
        return null;
      })(),
      terminalOptions: Settings.Profile.fixTerminalOptions(
        unc["terminalOptions"],
      ).value,
    };
    // The outer markFixed accepts an added type. Keep the profile's verdict.
    if (
      entries?.some(
        ([, result]) => result.value.type === "invalid" && !result.valid,
      )
    ) {
      return Object.freeze({ valid: false, value: fixed });
    }
    // Undo leaves the version unset as an own undefined key.
    if (
      typeof self0 === "object" &&
      self0 !== null &&
      !Array.isArray(self0) &&
      (Object.getPrototypeOf(self0) === Object.prototype ||
        Object.getPrototypeOf(self0) === null) &&
      Object.hasOwn(self0, "keymappingDefaultsVersion") &&
      "keymappingDefaultsVersion" in self0 &&
      self0.keymappingDefaultsVersion === undefined
    ) {
      const { keymappingDefaultsVersion: _version, ...rest } = self0;
      return markFixed(rest, fixed);
    }
    return markFixed(self0, fixed);
  }
}
