import {
  LanguageManager,
  type PluginContext,
  SI_PREFIX_SCALE,
  SettingsManager,
  StatusBarHider,
  StorageSettingsManager,
  createI18n,
  semVerString,
} from "@polyipseity/obsidian-plugin-library";
import AsyncLock from "async-lock";
import { isEqual, isNil, isPlainObject } from "es-toolkit/predicate";
import { type App, Plugin, type PluginManifest } from "obsidian";
import { PluginLocales } from "../assets/locales.js";
import { loadDocumentations } from "./documentations.js";
import { loadIcons } from "./icons.js";
import { MAX_HISTORY, PLUGIN_UNLOAD_DELAY } from "./magic.js";
import { EarlyPatchManager, loadPatch } from "./patch.js";
import { migrateProfileChoice } from "./profile-choice.js";
import { LocalSettings, Settings } from "./settings-data.js";
import { TerminalSettingsManager } from "./settings-manager.js";
import { type SettingTab, loadSettings } from "./settings.js";
import { loadTerminal } from "./terminal/load.js";
import { DeveloperConsolePseudoterminal } from "./terminal/pseudoterminal.js";

export class TerminalPlugin
  extends Plugin
  implements PluginContext<Settings, LocalSettings>
{
  public readonly version;
  public readonly language: LanguageManager;
  public readonly localSettings: StorageSettingsManager<LocalSettings>;
  public readonly settings: SettingsManager<Settings>;
  public readonly developerConsolePTY =
    new DeveloperConsolePseudoterminal.Manager(this);

  public readonly earlyPatch;
  public readonly statusBarHider = new StatusBarHider(this);
  #externalSettingsReads?: AsyncLock;
  #settingTab?: SettingTab;

  public constructor(app: App, manifest: PluginManifest) {
    const earlyPatch = new EarlyPatchManager(app, { maxHistory: MAX_HISTORY });
    earlyPatch.load();
    super(app, manifest);
    this.earlyPatch = earlyPatch;
    try {
      this.version = semVerString(manifest.version);
    } catch (error) {
      self.console.warn(error);
      this.version = null;
    }
    this.language = new LanguageManager(this, async () =>
      createI18n(PluginLocales.RESOURCES, PluginLocales.FORMATTERS, {
        defaultNS: PluginLocales.DEFAULT_NAMESPACE,
        fallbackLng: PluginLocales.FALLBACK_LANGUAGES,
        returnNull: PluginLocales.RETURN_NULL,
        returnEmptyString: PluginLocales.RETURN_EMPTY_STRING,
      }),
    );
    this.localSettings = new StorageSettingsManager(this, LocalSettings.fix);
    this.settings = new TerminalSettingsManager(this, Settings.fix);
  }

  public displayName(unlocalized = false): string {
    return unlocalized
      ? this.language.value.t("name", {
          interpolation: { escapeValue: false },
          lng: PluginLocales.DEFAULT_LANGUAGE,
        })
      : this.language.value.t("name");
  }

  public override async onExternalSettingsChange(): Promise<void> {
    const reads = this.#externalSettingsReads;
    await reads?.acquire("read", async () => {
      const data: unknown = await this.loadData();
      if (reads !== this.#externalSettingsReads || !isPlainObject(data)) return;
      const current = this.settings.value,
        merged = { ...current, ...data };
      // Older devices store the keymappings without their defaults version.
      if (
        Object.hasOwn(data, "keymappings") &&
        !Object.hasOwn(data, "keymappingDefaultsVersion")
      ) {
        delete merged.keymappingDefaultsVersion;
      }
      // The manager backs up rejected input in local storage. Give it only
      // the settings this version understands when reloading a peer's file.
      const next = Settings.fix(merged).value;
      // Give live terminals the complete list in a single read.
      Settings.addKeymappingDefaults(next);
      // An identical file needs no settings mutation or write. Obsidian
      // redraws an open settings tab after this hook. Profile key order
      // supplies the fallback for this device's profile order.
      if (
        isEqual(current, next) &&
        isEqual(Object.keys(current.profiles), Object.keys(next.profiles))
      ) {
        return;
      }
      await this.settings.read(() => next);
      this.#settingTab?.refreshAfterExternalChange();
    });
  }

  public override onload(): void {
    (async (): Promise<void> => {
      const loaded: unknown = await this.loadData(),
        {
          developerConsolePTY,
          earlyPatch,
          language,
          localSettings,
          statusBarHider,
          settings,
        } = this,
        earlyChildren = [earlyPatch, language, localSettings, settings],
        // Placeholder to resolve merge conflicts more easily
        children = [developerConsolePTY, statusBarHider];
      for (const child of earlyChildren) {
        child.unload();
      }
      for (const child of earlyChildren) {
        // Delay unloading since there are unload tasks that cannot be awaited
        this.register(() => {
          const id = self.setTimeout(() => {
            child.unload();
          }, PLUGIN_UNLOAD_DELAY * SI_PREFIX_SCALE);
          child.register(() => {
            self.clearTimeout(id);
          });
        });
        child.load();
      }
      await Promise.all(earlyChildren.map(async (child) => child.onLoaded));
      await migrateProfileChoice(this);
      for (const child of children) {
        this.addChild(child);
      }
      await Promise.all([
        Promise.resolve().then(() => {
          settings.onMutate(
            (settings0) => settings0.interceptLogging,
            (cur) => {
              this.earlyPatch.value.enableLoggingPatch(cur);
            },
          );
          this.earlyPatch.value.enableLoggingPatch(
            settings.value.interceptLogging,
          );
        }),
        Promise.resolve().then(() => {
          loadPatch(this);
        }),
        Promise.resolve().then(() => {
          loadIcons(this);
        }),
        Promise.resolve().then(() => {
          this.#settingTab = loadSettings(
            this,
            loadDocumentations(this, isNil(loaded)),
          );
        }),
        Promise.resolve().then(() => {
          loadTerminal(this);
        }),
        Promise.resolve().then(() => {
          this.register(
            settings.onMutate(
              (settings0) => settings0.hideStatusBar,
              () => {
                statusBarHider.update();
              },
            ),
          );
          statusBarHider.hide(() => settings.value.hideStatusBar === "always");
        }),
      ]);
      this.#externalSettingsReads = new AsyncLock();
      this.register(() => {
        this.#externalSettingsReads = undefined;
        this.#settingTab = undefined;
      });
    })().catch((error: unknown) => {
      self.console.error(error);
    });
  }
}
// Needed for loading
export default TerminalPlugin;
