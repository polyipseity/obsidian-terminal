import {
  AdvancedSettingTab,
  activeSelf,
  cloneAsWritable,
  closeSetting,
  createChildElement,
  deopaque,
  DOMClasses,
  linkSetting,
  openExternal,
  Platform,
  registerSettingsCommands,
  resetButton,
  setSanitizedInnerHTML,
  setTextToEnum,
} from "@polyipseity/obsidian-plugin-library";
import AsyncLock from "async-lock";
import { cloneDeep } from "es-toolkit/object";
import type { Setting } from "obsidian";
import semverLt from "semver/functions/lt.js";
import type { loadDocumentations } from "./documentations.js";
import {
  EXPERIMENTS,
  type Experiment,
  describeExperiments,
  fixExperiments,
  isExperimentEnabled,
} from "./experiments.js";
import type { TerminalPlugin } from "./main.js";
import {
  KeymappingsModal,
  ProfileListModal,
  TerminalOptionsModal,
} from "./modals.js";
import {
  deviceDefaultProfileId,
  deviceProfileEntries,
  resetProfiles,
  saveProfileList,
} from "./profile-choice.js";
import { Settings } from "./settings-data.js";
import { RightClickActionAddon } from "./terminal/emulator-addons.js";
import { CONPTY_HOST_POOL } from "./terminal/pseudoterminal.js";
import {
  PYTHON_DOWNLOADS_URL,
  getWindowsPythonDiagnosis,
  isAutomaticWindowsPythonExecutable,
  isPluginPythonCheckPending,
  invalidateWindowsPythonDiagnosis,
  onPluginPythonDiagnosis,
  pluginPythonStatusKey,
  runPluginPythonCheck,
  onWindowsPythonStateChange,
} from "./terminal/win32-doctor.js";
import { setSettingDesc } from "./utils.js";

export class SettingTab extends AdvancedSettingTab<Settings> {
  #visible = false;
  #unregisterPythonDiagnosis?: () => void;
  #setPythonWidgetsVisible?: (visible: boolean) => void;
  // Stops the redraw that `display()` has pending. Unset once it ran.
  #cancelStyledRedraw?: () => void;

  public constructor(
    protected override readonly context: TerminalPlugin,
    protected readonly docs: loadDocumentations.Loaded,
  ) {
    super(context);
  }

  public override display(): void {
    this.#visible = true;
    this.#setPythonWidgetsVisible?.(true);
    super.display();
    this.#redrawWhenStyled();
  }

  /** Refresh the controls and start Undo from the synced settings. */
  public refreshAfterExternalChange(): void {
    if (this.#visible) super.display();
  }

  /**
   * Obsidian fits a dropdown to its text when its value is set, and once more
   * when the dropdown first shows in a page with Obsidian's styles applied.
   * The rows here are built once and reused, so in a later Settings window
   * only `display()` measures, and that can run before the window's `app.css`
   * applies: the box stays too narrow. Obsidian runs `onNodeInserted` on an
   * animation that `app.css` defines, so the styles have applied by then, and
   * one more update measures again.
   */
  #redrawWhenStyled(): void {
    this.#cancelStyledRedraw?.();
    this.#cancelStyledRedraw = this.containerEl.onNodeInserted(() => {
      // It ran once and unhooked itself. Cancelling it again would take a
      // count from another `onNodeInserted` listener of this element.
      this.#cancelStyledRedraw = void 0;
      this.ui.update();
    }, true);
  }

  public override hide(): void {
    this.#visible = false;
    this.#cancelStyledRedraw?.();
    this.#cancelStyledRedraw = void 0;
    this.#setPythonWidgetsVisible?.(false);
    super.hide();
  }

  protected override onUnload(): void {
    this.#visible = false;
    this.#cancelStyledRedraw?.();
    this.#cancelStyledRedraw = void 0;
    this.#unregisterPythonDiagnosis?.();
    this.#unregisterPythonDiagnosis = void 0;
    this.#setPythonWidgetsVisible = void 0;
    super.onUnload();
  }

  protected override onLoad(): void {
    super.onLoad();
    const {
      containerEl,
      context,
      context: {
        language: { value: i18n },
        localSettings,
        settings,
        version,
      },
      docs,
      ui,
    } = this;
    this.newDescriptionWidget();
    this.newLanguageWidget(
      Settings.DEFAULTABLE_LANGUAGES,
      (language) =>
        language
          ? i18n.t(`language:${language}`)
          : i18n.t("settings.language-default"),
      Settings.DEFAULT,
    );
    ui.newSetting(containerEl, (setting) => {
      setting
        .setName(i18n.t("settings.documentation"))
        .addButton((button) =>
          button
            .setIcon(i18n.t("asset:settings.documentations.donate-icon"))
            .setTooltip(i18n.t("settings.documentations.donate"))
            .setCta()
            .onClick((event) => {
              docs.open("donate", { event });
            }),
        )
        .addButton((button) =>
          button
            .setIcon(i18n.t("asset:settings.documentations.readme-icon"))
            .setTooltip(i18n.t("settings.documentations.readme"))
            .setCta()
            .onClick((event) => {
              docs.open("readme", { event });
              closeSetting(containerEl);
            }),
        )
        .addButton((button) => {
          button
            .setIcon(i18n.t("asset:settings.documentations.changelog-icon"))
            .setTooltip(i18n.t("settings.documentations.changelog"))
            .onClick((event) => {
              docs.open("changelog", { event });
              closeSetting(containerEl);
            });
          if (
            version === null ||
            semverLt(localSettings.value.lastReadChangelogVersion, version)
          ) {
            button.setCta();
          }
        });
    });
    this.newAllSettingsWidget(Settings.DEFAULT, Settings.fix);
    if (deopaque(Platform.CURRENT) === "win32") {
      this.newPythonWidgets();
    }
    ui.newSetting(containerEl, (setting) => {
      setting
        .setName(i18n.t("settings.add-to-command"))
        .addToggle(
          linkSetting(
            () => settings.value.addToCommand,
            async (value) =>
              settings.mutate((settingsM) => {
                settingsM.addToCommand = value;
              }),
            () => {
              this.postMutate();
            },
          ),
        )
        .addExtraButton(
          resetButton(
            i18n.t("asset:settings.add-to-command-icon"),
            i18n.t("settings.reset"),
            async () =>
              settings.mutate((settingsM) => {
                settingsM.addToCommand = Settings.DEFAULT.addToCommand;
              }),
            () => {
              this.postMutate();
            },
          ),
        );
    })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.add-to-context-menu"))
          .addToggle(
            linkSetting(
              () => settings.value.addToContextMenu,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.addToContextMenu = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.add-to-context-menu-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.addToContextMenu =
                    Settings.DEFAULT.addToContextMenu;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.profiles"))
          .setDesc(
            i18n.t("settings.profiles-description", {
              count: Object.keys(settings.value.profiles).length,
              interpolation: { escapeValue: false },
            }),
          )
          .addButton((button) =>
            button
              .setIcon(i18n.t("asset:settings.profiles-edit-icon"))
              .setTooltip(i18n.t("settings.profiles-edit"))
              .onClick(() => {
                const saves = new AsyncLock();
                // Each edit submits the whole list. Compare it to the last
                // list this modal submitted, starting with the one it opened.
                let snapshot = settings.value.profiles;
                new ProfileListModal(
                  context,
                  {
                    defaultProfile: deviceDefaultProfileId(context),
                    entries: deviceProfileEntries(context),
                  },
                  {
                    callback: async (data): Promise<void> =>
                      saves.acquire("profiles", async () => {
                        await saveProfileList(context, data, snapshot);
                        snapshot = Object.fromEntries(data.entries);
                        this.postMutate(true);
                      }),
                    description: (): string =>
                      i18n.t("settings.profile-list.description"),
                  },
                ).open();
              }),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.profiles-icon"),
              i18n.t("settings.reset"),
              async () => resetProfiles(context),
              () => {
                this.postMutate(true);
              },
            ),
          );
      })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.default-profile"))
          .setDesc(i18n.t("settings.default-profile-description"))
          .addDropdown(
            linkSetting(
              (): string => deviceDefaultProfileId(context) ?? "",
              async (value) => {
                if (
                  value !== "" &&
                  !Settings.Profile.byId(settings.value.profiles, value)
                ) {
                  return false;
                }
                return localSettings.mutate((localM) => {
                  // Unfortunately we have to use the empty string as a sentinel value for "no default profile" because the dropdown component doesn't allow null/undefined values. So we have to coerce it back to null here.
                  localM.defaultProfile =
                    value === "" ? null : (value as Settings.DefaultProfile);
                });
              },
              () => {
                this.postMutate(true);
              },
              {
                pre: (dropdown) => {
                  dropdown.addOption(
                    "",
                    i18n.t("components.dropdown.placeholder"),
                  );
                  // One by one: an object would put ids such as "2" first.
                  for (const [id, profile] of deviceProfileEntries(context)) {
                    dropdown.addOption(
                      id,
                      i18n.t(
                        `settings.default-profile-name-${
                          Settings.Profile.isCompatible(
                            profile,
                            Platform.CURRENT,
                          )
                            ? ""
                            : "incompatible"
                        }`,
                        {
                          info: Settings.Profile.info([id, profile]),
                          interpolation: { escapeValue: false },
                        },
                      ),
                    );
                  }
                },
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.default-profile-icon"),
              i18n.t("settings.reset"),
              async () =>
                localSettings.mutate((localM) => {
                  localM.defaultProfile = Settings.DEFAULT.defaultProfile;
                }),
              () => {
                this.postMutate(true);
              },
            ),
          );
      });
    // profile defaults section
    this.newSectionWidget(() => i18n.t("settings.profile-defaults"));
    ui.new(
      () => createChildElement(containerEl, "div"),
      (ele) => {
        ele.classList.add(DOMClasses.SETTING_ITEM);
        ele.textContent = i18n.t("settings.profile-defaults-description");
      },
      (ele) => {
        ele.remove();
      },
    );
    ui.newSetting(containerEl, (setting) => {
      setting
        .setName(i18n.t("settings.terminal-options"))
        .setDesc(i18n.t("settings.terminal-options-description"))
        .addButton((button) =>
          button
            .setIcon(i18n.t("asset:settings.terminal-options-edit-icon"))
            .setTooltip(i18n.t("settings.terminal-options-edit"))
            .onClick(() => {
              new TerminalOptionsModal(
                context,
                settings.value.terminalOptions,
                {
                  callback: async (value): Promise<void> => {
                    await settings.mutate((settingsM) => {
                      settingsM.terminalOptions = value;
                    });
                    this.postMutate();
                  },
                },
              ).open();
            }),
        )
        .addExtraButton(
          resetButton(
            i18n.t("asset:settings.terminal-options-icon"),
            i18n.t("settings.reset"),
            async () =>
              settings.mutate((settingsM) => {
                settingsM.terminalOptions = cloneAsWritable(
                  Settings.DEFAULT.terminalOptions,
                  cloneDeep,
                );
              }),
            () => {
              this.postMutate();
            },
          ),
        );
    });

    // inputs section
    this.newSectionWidget(() => i18n.t("settings.inputs"));
    ui.newSetting(containerEl, (setting) => {
      setting
        .setName(i18n.t("settings.right-click-action"))
        .setDesc(i18n.t("settings.right-click-action-description"))
        .addDropdown(
          linkSetting(
            (): string => settings.value.rightClickAction,
            setTextToEnum(RightClickActionAddon.ACTIONS, async (value) =>
              settings.mutate((settingsM) => {
                settingsM.rightClickAction = value;
              }),
            ),
            () => {
              this.postMutate();
            },
            {
              pre: (dropdown) => {
                dropdown.addOptions(
                  Object.fromEntries(
                    RightClickActionAddon.ACTIONS.map((action) => [
                      action,
                      i18n.t(`settings.right-click-action-options.${action}`),
                    ]),
                  ),
                );
              },
            },
          ),
        )
        .addExtraButton(
          resetButton(
            i18n.t("asset:settings.right-click-action-icon"),
            i18n.t("settings.reset"),
            async () =>
              settings.mutate((settingsM) => {
                settingsM.rightClickAction = Settings.DEFAULT.rightClickAction;
              }),
            () => {
              this.postMutate();
            },
          ),
        );
    })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.intercept-keys-when-focused"))
          .setDesc(
            [
              i18n.t("settings.intercept-keys-when-focused-description"),
              i18n.t(
                "settings.intercept-keys-when-focused-description-send-to-obsidian",
              ),
            ].join(" "),
          )
          .addToggle(
            linkSetting(
              () => settings.value.interceptKeysWhenFocused,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.interceptKeysWhenFocused = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.intercept-keys-when-focused-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.interceptKeysWhenFocused =
                    Settings.DEFAULT.interceptKeysWhenFocused;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.keymappings"))
          .setDesc(
            [
              i18n.t("settings.keymappings-description", {
                count: settings.value.keymappings.length,
                interpolation: { escapeValue: false },
              }),
              i18n.t("settings.keymappings-description-send-to-obsidian"),
            ].join(" "),
          )
          .addButton((button) =>
            button
              .setIcon(i18n.t("asset:settings.keymappings-edit-icon"))
              .setTooltip(i18n.t("settings.keymappings-edit"))
              .onClick(() => {
                new KeymappingsModal(
                  context,
                  settings.value.keymappings,
                  async (data): Promise<void> => {
                    await settings.mutate((settingsM) => {
                      settingsM.keymappings = data;
                    });
                    this.postMutate();
                  },
                ).open();
              }),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.keymappings-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.keymappings = cloneAsWritable(
                    Settings.DEFAULT.keymappings,
                  );
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      })
      // Note: macOSOptionKeyPassthrough is intentionally shown on all platforms
      // (not just darwin) so users can pre-configure the setting before
      // switching to macOS.  The toggle has no effect at runtime on non-macOS
      // platforms (view.ts passes constant(false) for isPassthroughEnabled
      // when Platform.CURRENT !== "darwin").  The setting description explains
      // this behaviour to the user.
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.macOS-option-key-passthrough"))
          .setDesc(i18n.t("settings.macOS-option-key-passthrough-description"))
          .addToggle(
            linkSetting(
              () => settings.value.macOSOptionKeyPassthrough,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.macOSOptionKeyPassthrough = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.macOS-option-key-passthrough-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.macOSOptionKeyPassthrough =
                    Settings.DEFAULT.macOSOptionKeyPassthrough;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      });

    this.newSectionWidget(() => i18n.t("settings.instancing"));
    ui.newSetting(containerEl, (setting) => {
      setting
        .setName(i18n.t("settings.new-instance-behavior"))
        .addDropdown(
          linkSetting(
            (): string => settings.value.newInstanceBehavior,
            setTextToEnum(Settings.NEW_INSTANCE_BEHAVIORS, async (value) =>
              settings.mutate((settingsM) => {
                settingsM.newInstanceBehavior = value;
              }),
            ),
            () => {
              this.postMutate();
            },
            {
              pre: (dropdown) => {
                dropdown.addOptions(
                  Object.fromEntries(
                    Settings.NEW_INSTANCE_BEHAVIORS.map((value) => [
                      value,
                      i18n.t(`settings.new-instance-behaviors.${value}`),
                    ]),
                  ),
                );
              },
            },
          ),
        )
        .addExtraButton(
          resetButton(
            i18n.t("asset:settings.new-instance-behavior-icon"),
            i18n.t("settings.reset"),
            async () =>
              settings.mutate((settingsM) => {
                settingsM.newInstanceBehavior =
                  Settings.DEFAULT.newInstanceBehavior;
              }),
            () => {
              this.postMutate();
            },
          ),
        );
    })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.create-instance-near-existing-ones"))
          .setDesc(
            i18n.t("settings.create-instance-near-existing-ones-description"),
          )
          .addToggle(
            linkSetting(
              () => settings.value.createInstanceNearExistingOnes,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.createInstanceNearExistingOnes = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.create-instance-near-existing-ones-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.createInstanceNearExistingOnes =
                    Settings.DEFAULT.createInstanceNearExistingOnes;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.focus-on-new-instance"))
          .setDesc(i18n.t("settings.focus-on-new-instance-description"))
          .addToggle(
            linkSetting(
              () => settings.value.focusOnNewInstance,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.focusOnNewInstance = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.focus-on-new-instance-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.focusOnNewInstance =
                    Settings.DEFAULT.focusOnNewInstance;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.pin-new-instance"))
          .addToggle(
            linkSetting(
              () => settings.value.pinNewInstance,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.pinNewInstance = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.pin-new-instance-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.pinNewInstance = Settings.DEFAULT.pinNewInstance;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      });

    this.newSectionWidget(() => i18n.t("settings.interface"));
    ui.newSetting(containerEl, (setting) => {
      setting
        .setName(i18n.t("settings.open-changelog-on-update"))
        .addToggle(
          linkSetting(
            () => settings.value.openChangelogOnUpdate,
            async (value) =>
              settings.mutate((settingsM) => {
                settingsM.openChangelogOnUpdate = value;
              }),
            () => {
              this.postMutate();
            },
          ),
        )
        .addExtraButton(
          resetButton(
            i18n.t("asset:settings.open-changelog-on-update-icon"),
            i18n.t("settings.reset"),
            async () =>
              settings.mutate((settingsM) => {
                settingsM.openChangelogOnUpdate =
                  Settings.DEFAULT.openChangelogOnUpdate;
              }),
            () => {
              this.postMutate();
            },
          ),
        );
    })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.hide-status-bar"))
          .addDropdown(
            linkSetting(
              (): string => settings.value.hideStatusBar,
              setTextToEnum(Settings.HIDE_STATUS_BAR_OPTIONS, async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.hideStatusBar = value;
                }),
              ),
              () => {
                this.postMutate();
              },
              {
                pre: (dropdown) => {
                  dropdown.addOptions(
                    Object.fromEntries(
                      Settings.HIDE_STATUS_BAR_OPTIONS.map((value) => [
                        value,
                        i18n.t(`settings.hide-status-bar-options.${value}`),
                      ]),
                    ),
                  );
                },
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.hide-status-bar-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.hideStatusBar = Settings.DEFAULT.hideStatusBar;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.show-terminal-tab-prefix"))
          .addToggle(
            linkSetting(
              () => settings.value.showTerminalTabPrefix,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.showTerminalTabPrefix = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.show-terminal-tab-prefix-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.showTerminalTabPrefix =
                    Settings.DEFAULT.showTerminalTabPrefix;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      })
      .newSetting(containerEl, this.tabStatusSetting())
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.program-icon"))
          .setDesc(i18n.t("settings.program-icon-description"))
          .addToggle(
            linkSetting(
              () => settings.value.showProgramIcon,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.showProgramIcon = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.program-icon-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.showProgramIcon = Settings.DEFAULT.showProgramIcon;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      });
    this.newNoticeTimeoutWidget(Settings.DEFAULT);
    this.newSectionWidget(() => i18n.t("settings.advanced"));
    ui.newSetting(containerEl, (setting) => {
      setSettingDesc(setting, (frag) => {
        createChildElement(frag, "span", (ele) => {
          setSanitizedInnerHTML(
            ele,
            i18n.t("settings.expose-internal-modules-description-HTML"),
          );
        });
      })
        .setName(i18n.t("settings.expose-internal-modules"))
        .addToggle(
          linkSetting(
            () => settings.value.exposeInternalModules,
            async (value) =>
              settings.mutate((settingsM) => {
                settingsM.exposeInternalModules = value;
              }),
            () => {
              this.postMutate();
            },
          ),
        )
        .addExtraButton(
          resetButton(
            i18n.t("asset:settings.expose-internal-modules-icon"),
            i18n.t("settings.reset"),
            async () =>
              settings.mutate((settingsM) => {
                settingsM.exposeInternalModules =
                  Settings.DEFAULT.exposeInternalModules;
              }),
            () => {
              this.postMutate();
            },
          ),
        );
    })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.intercept-logging"))
          .addToggle(
            linkSetting(
              () => settings.value.interceptLogging,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.interceptLogging = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.intercept-logging-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.interceptLogging =
                    Settings.DEFAULT.interceptLogging;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.preferred-renderer"))
          .addDropdown(
            linkSetting(
              (): string => settings.value.preferredRenderer,
              setTextToEnum(
                Settings.PREFERRED_RENDERER_OPTIONS,
                async (value) =>
                  settings.mutate((settingsM) => {
                    settingsM.preferredRenderer = value;
                  }),
              ),
              () => {
                this.postMutate();
              },
              {
                pre: (dropdown) => {
                  dropdown.addOptions(
                    Object.fromEntries(
                      Settings.PREFERRED_RENDERER_OPTIONS.map((type) => [
                        type,
                        i18n.t("settings.preferred-renderer-options", {
                          interpolation: { escapeValue: false },
                          type,
                        }),
                      ]),
                    ),
                  );
                },
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.preferred-renderer-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.preferredRenderer =
                    Settings.DEFAULT.preferredRenderer;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      });
    this.newExperimentalWidgets();
  }

  /** The Program status row: a dropdown of None, Still and Animated. */
  protected tabStatusSetting(): (setting: Setting) => void {
    const {
      context: {
        language: { value: i18n },
        settings,
      },
    } = this;
    return (setting) => {
      setting
        .setName(i18n.t("settings.tab-status"))
        .setDesc(i18n.t("settings.tab-status-description"))
        .addDropdown(
          linkSetting(
            (): string => settings.value.tabStatus,
            setTextToEnum(Settings.TAB_STATUSES, async (value) =>
              settings.mutate((settingsM) => {
                settingsM.tabStatus = value;
              }),
            ),
            () => {
              this.postMutate();
            },
            {
              pre: (dropdown) => {
                dropdown.addOptions(
                  Object.fromEntries(
                    Settings.TAB_STATUSES.map((value) => [
                      value,
                      i18n.t(`settings.tab-status-options.${value}`),
                    ]),
                  ),
                );
              },
            },
          ),
        )
        .addExtraButton(
          resetButton(
            i18n.t("asset:settings.tab-status-icon"),
            i18n.t("settings.reset"),
            async () =>
              settings.mutate((settingsM) => {
                settingsM.tabStatus = Settings.DEFAULT.tabStatus;
              }),
            () => {
              this.postMutate();
            },
          ),
        );
    };
  }

  /** Every registered experiment with its texts, in registry order. */
  protected experimentRows(): readonly Experiment.Row[] {
    const { language } = this.context;
    return describeExperiments(EXPERIMENTS, {
      smoothResize: {
        effect: () =>
          language.value.t(
            "settings.experimental-features.smoothResize.effect",
          ),
        name: () =>
          language.value.t("settings.experimental-features.smoothResize.name"),
        risk: () =>
          language.value.t("settings.experimental-features.smoothResize.risk"),
      },
    });
  }

  /**
   * The Experimental section: nothing when there are no experiments.
   *
   * `rows` is every registered experiment, in registry order: the toggles
   * rewrite the stored flags against this list.
   */
  protected newExperimentalWidgets(
    rows: readonly Experiment.Row[] = this.experimentRows(),
  ): void {
    if (rows.length === 0) {
      return;
    }
    const {
      containerEl,
      context: {
        language: { value: i18n },
        settings,
      },
      ui,
    } = this;
    this.newSectionWidget(() => i18n.t("settings.experimental"));
    for (const row of rows) {
      const { applies, feedback, id, options } = row,
        // Off removes the key: the fixer keeps only a stored `true`.
        set = async (value: boolean): Promise<void> =>
          settings.mutate((settingsM) => {
            settingsM.experiments = fixExperiments(
              { ...settingsM.experiments, [id]: value },
              rows,
            );
          });
      ui.newSetting(containerEl, (setting) => {
        const { settingEl } = setting;
        settingEl.setAttribute("data-experiment", id);
        setSettingDesc(setting, (frag) => {
          createChildElement(frag, "div", (ele) => {
            ele.textContent = row.effect();
          });
          createChildElement(frag, "div", (ele) => {
            ele.textContent = i18n.t("settings.experimental-risk", {
              interpolation: { escapeValue: false },
              risk: row.risk(),
            });
          });
          if (applies !== "live") {
            createChildElement(frag, "div", (ele) => {
              ele.textContent = i18n.t(
                `settings.experimental-applies.${applies}`,
              );
            });
          }
          createChildElement(frag, "a", (ele) => {
            ele.textContent = i18n.t("settings.experimental-feedback");
            ele.href = feedback;
            ele.target = "_blank";
            ele.rel = "noopener noreferrer";
            // The address shows on hover; the click opens it the way the
            // Python download button opens its page.
            ele.addEventListener("click", (event) => {
              event.preventDefault();
              openExternal(activeSelf(ele), feedback);
            });
          });
        })
          .setName(row.name())
          .addToggle(
            linkSetting(
              () => isExperimentEnabled<string>(settings.value, id),
              set,
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.experimental-feature-icon"),
              i18n.t("settings.reset"),
              async () => set(false),
              () => {
                this.postMutate();
              },
            ),
          );
      });
      if (options) {
        // The options of an experiment that was never on are never drawn:
        // this tab is built at plugin load, for every user.
        let drawn = false;
        ui.new(
          () => createChildElement(containerEl, "div"),
          (holder) => {
            holder.setAttribute("data-experiment-options", id);
            const on = isExperimentEnabled<string>(settings.value, id);
            holder.style.display = on ? "" : "none";
            if (on && !drawn) {
              drawn = true;
              try {
                options(holder);
              } catch (error) {
                activeSelf(containerEl).console.error(error);
              }
            }
          },
          (holder) => {
            holder.remove();
          },
        );
      }
    }
  }

  /** Plugin-level Python controls, rendered on Windows only. */
  protected newPythonWidgets(): void {
    const {
      containerEl,
      context,
      context: {
        language: { value: i18n },
        settings,
      },
      ui,
    } = this;
    // UI-local ownership keeps late completions from repainting a moved field.
    let checking = false,
      checkingExplicitly = false,
      disposed = false,
      visible = true,
      hasBeenDisplayed = false,
      repaintQueued = false,
      generation = 0,
      fieldGeneration = 0,
      recheckKey = settings.value.pythonExecutable,
      committedValue: string | undefined,
      fieldMutation = Promise.resolve(),
      pythonInput: HTMLInputElement | undefined;
    const recheck = (includeProfileOverrides = true): void => {
        const configured = settings.value.pythonExecutable;
        if (
          disposed ||
          !visible ||
          (!includeProfileOverrides &&
            !isAutomaticWindowsPythonExecutable(configured))
        )
          return;
        recheckKey = configured;
        committedValue = configured;
        const currentGeneration = ++generation;
        checking = true;
        checkingExplicitly = includeProfileOverrides;
        if (includeProfileOverrides) {
          CONPTY_HOST_POOL.clear();
        } else {
          invalidateWindowsPythonDiagnosis(configured, configured);
        }
        runPluginPythonCheck(context, void 0, void 0, {
          includeProfileOverrides,
          refresh: includeProfileOverrides,
        })
          .catch((error: unknown) => {
            activeSelf(containerEl).console.error(error);
          })
          .finally(() => {
            if (
              disposed ||
              currentGeneration !== generation ||
              settings.value.pythonExecutable !== configured
            )
              return;
            checking = false;
            checkingExplicitly = false;
            ui.update();
          });
        ui.update();
      },
      afterFieldMutation = (callback: () => void): void => {
        // Persistence may settle after another edit or after the tab closes.
        const currentGeneration = fieldGeneration;
        fieldMutation
          .then(() => {
            if (!disposed && visible && currentGeneration === fieldGeneration)
              callback();
          })
          .catch((error: unknown) => {
            activeSelf(containerEl).console.error(error);
          });
      },
      commit = (): void => {
        const value = pythonInput?.value;
        // linkSetting persists on input; commit can arrive before it settles.
        afterFieldMutation(() => {
          if (
            value !== settings.value.pythonExecutable ||
            committedValue === value
          )
            return;
          committedValue = value;
          recheck(false);
        });
      },
      removeCommitListeners = (): void => {
        pythonInput?.removeEventListener("change", commit);
        pythonInput?.removeEventListener("blur", commit);
      },
      repaint = (): void => {
        if (!visible || !hasBeenDisplayed || disposed || repaintQueued) return;
        repaintQueued = true;
        queueMicrotask(() => {
          repaintQueued = false;
          if (visible && !disposed) ui.update();
        });
      };
    // Settings tabs survive hide/show; onUnload only runs at plugin unload.
    this.#setPythonWidgetsVisible = (value): void => {
      visible = value;
      hasBeenDisplayed ||= visible;
      if (visible) return;
      ++generation;
      ++fieldGeneration;
      checking = false;
      checkingExplicitly = false;
      removeCommitListeners();
    };
    ui.finally(() => {
      disposed = true;
      ++generation;
      removeCommitListeners();
    });
    // The load-time check may still be probing when the tab opens; its
    // completion must replace the "checking" status without a reopen.
    this.#unregisterPythonDiagnosis?.();
    this.#unregisterPythonDiagnosis = onPluginPythonDiagnosis(context, repaint);
    ui.finally(onWindowsPythonStateChange(repaint));
    ui.newSetting(containerEl, (setting) => {
      setting
        .setName(i18n.t("settings.python-executable"))
        .setDesc(i18n.t("settings.python-executable-description"))
        .addText(
          linkSetting(
            () => settings.value.pythonExecutable,
            (value) => {
              ++fieldGeneration;
              fieldMutation = settings.mutate((settingsM) => {
                settingsM.pythonExecutable = value;
              });
              return fieldMutation;
            },
            () => {
              this.postMutate();
            },
            {
              post: (component) => {
                removeCommitListeners();
                pythonInput = component.inputEl;
                if (visible && !disposed) {
                  pythonInput.addEventListener("change", commit);
                  pythonInput.addEventListener("blur", commit);
                }
                component.setPlaceholder(
                  i18n.t("settings.python-executable-placeholder"),
                );
              },
            },
          ),
        )
        .addExtraButton(
          resetButton(
            i18n.t("asset:settings.python-executable-icon"),
            i18n.t("settings.reset"),
            async () =>
              settings.mutate((settingsM) => {
                settingsM.pythonExecutable = Settings.DEFAULT.pythonExecutable;
              }),
            () => {
              this.postMutate();
            },
          ),
        );
    })
      .newSetting(containerEl, (setting) => {
        const { pythonExecutable } = settings.value;
        if (recheckKey !== pythonExecutable) {
          recheckKey = pythonExecutable;
          ++generation;
          checking = false;
          checkingExplicitly = false;
          committedValue = void 0;
        }
        const busy =
            checking || isPluginPythonCheckPending(context, pythonExecutable),
          diagnosis = getWindowsPythonDiagnosis(
            pythonExecutable,
            pythonExecutable,
          ),
          notAutomatic =
            !isAutomaticWindowsPythonExecutable(pythonExecutable) &&
            !busy &&
            !diagnosis,
          statusKey = notAutomatic
            ? "not-automatic"
            : !diagnosis && !busy
              ? "unverified"
              : pluginPythonStatusKey(diagnosis, busy, pythonExecutable),
          i18nVariant = busy ? "ing" : "";
        setting.setName(i18n.t("settings.python-status")).setDesc(
          i18n.t(`settings.python-status-${statusKey}`, {
            candidate: diagnosis?.candidate,
            errno: diagnosis?.errno,
            executable: diagnosis?.executable,
            interpolation: { escapeValue: false },
            value: pythonExecutable,
            version: diagnosis?.version,
          }),
        );
        /*
         * The UI records its components once, at plugin load, and later
         * updates only reconfigure them — a conditionally added button
         * would never be recorded. Always add it; toggle visibility.
         */
        setting.addButton((button) => {
          button
            .setIcon(i18n.t("asset:settings.python-download-icon"))
            .setTooltip(i18n.t("settings.python-download"))
            .onClick(() => {
              openExternal(activeSelf(containerEl), PYTHON_DOWNLOADS_URL);
            });
          // Only a settled, definitive failure offers Download.
          const hidden =
            busy ||
            !diagnosis ||
            diagnosis.status === "ok" ||
            !!diagnosis.transient ||
            !!diagnosis.errno;
          button.buttonEl.style.display = hidden ? "none" : "";
          if (!hidden) {
            button.setCta();
          }
        });
        setting.addButton((button) => {
          button
            .setIcon(i18n.t(`asset:settings.python-recheck${i18nVariant}-icon`))
            .setTooltip(i18n.t("settings.python-recheck"))
            .onClick(() => {
              afterFieldMutation(() => {
                // A blur check must not consume an explicit full Recheck.
                if (!checkingExplicitly) recheck();
              });
            });
          if (busy || statusKey === "ok-fallback") {
            button.setCta();
          }
        });
      })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.prewarm-conpty"))
          .setDesc(i18n.t("settings.prewarm-conpty-description"))
          .addToggle(
            linkSetting(
              () => settings.value.prewarmConPty,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.prewarmConPty = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.prewarm-conpty-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.prewarmConPty = Settings.DEFAULT.prewarmConPty;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      })
      .newSetting(containerEl, (setting) => {
        setting
          .setName(i18n.t("settings.windows-terminal-console-host"))
          .setDesc(i18n.t("settings.windows-terminal-console-host-description"))
          .addToggle(
            linkSetting(
              () => settings.value.windowsTerminalConsoleHost,
              async (value) =>
                settings.mutate((settingsM) => {
                  settingsM.windowsTerminalConsoleHost = value;
                }),
              () => {
                this.postMutate();
              },
            ),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:settings.windows-terminal-console-host-icon"),
              i18n.t("settings.reset"),
              async () =>
                settings.mutate((settingsM) => {
                  settingsM.windowsTerminalConsoleHost =
                    Settings.DEFAULT.windowsTerminalConsoleHost;
                }),
              () => {
                this.postMutate();
              },
            ),
          );
      });
  }

  protected override snapshot0(): Partial<Settings> {
    // Undo assigns the snapshot. Name the version of the built-in keymappings
    // even when it is unset, or Undo keeps a version set after the snapshot.
    return {
      keymappingDefaultsVersion: undefined,
      ...this.context.settings.value,
    };
  }
}

export function loadSettings(
  context: TerminalPlugin,
  docs: loadDocumentations.Loaded,
): SettingTab {
  const tab = new SettingTab(context, docs);
  context.addSettingTab(tab);
  registerSettingsCommands(context);
  return tab;
}
