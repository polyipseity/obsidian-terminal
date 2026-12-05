import {
  type $App,
  type $HotkeyManager,
  type $Workspace,
  type $WorkspaceLeaf,
  DialogModal,
  FindComponent,
  type FindComponent$,
  type Fixed,
  JSON_STRINGIFY_SPACE,
  Platform,
  UnnamespacedID,
  activeSelf,
  addCommand,
  anyToError,
  assignExact,
  awaitCSS,
  basename,
  cloneAsWritable,
  createChildElement,
  deepFreeze,
  deopaque,
  dynamicRequire,
  extname,
  fixTyped,
  instanceOf,
  launderUnchecked,
  linkSetting,
  markFixed,
  newCollaborativeState,
  newHotkeyListener,
  notice2,
  onResize,
  openExternal,
  printError,
  printMalformedData,
  randomNotIn,
  readStateCollaboratively,
  recordViewStateHistory,
  resetButton,
  revealPrivateFilter,
  saveFileAs,
  svelteState,
  updateView,
  useSettings,
  writeStateCollaboratively,
} from "@polyipseity/obsidian-plugin-library";
import type { FitAddon, ITerminalDimensions } from "@xterm/addon-fit";
import type { LigaturesAddon } from "@xterm/addon-ligatures";
import type { SearchAddon } from "@xterm/addon-search";
import type { Unicode11Addon } from "@xterm/addon-unicode11";
import type { WebLinksAddon } from "@xterm/addon-web-links";
import {
  type IDisposable,
  type ITerminalOptions,
  Terminal,
} from "@xterm/xterm";
import { noop, once } from "es-toolkit/function";
import {
  type Command,
  FileSystemAdapter,
  ItemView,
  type KeymapEventListener,
  type Menu,
  Modal,
  Scope,
  View,
  type ViewStateResult,
  type WorkspaceLeaf,
  setIcon,
} from "obsidian";
import { mount, unmount } from "svelte";
import type { DeepWritable } from "ts-essentials";
import {
  isExperimentEnabled,
  whileExperimentEnabled,
  whileSettingsHold,
} from "../experiments.js";
import { ensureProgramIcon, removeProgramIcons, tabIconId } from "../icons.js";
import { BUNDLE } from "../imports.js";
import {
  DEFAULT_ENCODING,
  DEFAULT_SUCCESS_EXIT_CODES,
  DOMClasses2,
} from "../magic.js";
import type { TerminalPlugin } from "../main.js";
import { ProfileModal } from "../modals.js";
import { deviceProfileEntries } from "../profile-choice.js";
import { Settings } from "../settings-data.js";
import {
  AltScreenExitAddon,
  CustomKeyEventHandlerAddon,
  DisposerAddon,
  DragAndDropAddon,
  FollowThemeAddon,
  ProgramStatusAddon,
  RendererAddon,
  RightClickActionAddon,
  SynchronizedOutputScrollAddon,
  VaultFileLinksAddon,
} from "./emulator-addons.js";
import { XtermTerminalEmulator } from "./emulator.js";
import {
  TAB_STATUS_ATTRIBUTES,
  TabStatusPresenter,
  isTabStatusShown,
  needsAttention,
  onWindowFocus,
  tabStatusLook,
  whileTabStatusShown,
  writeAttribute,
  writeTabIcon,
  writeTabIconSize,
} from "./tab-status.js";
import {
  type TerminalBackendOptions,
  applyTerminalOptionDiffShallow,
  consoleHostMayRaiseBuild,
  mergeTerminalOptions,
  parseWin32BuildNumber,
  settleConsoleHostBackendOptions,
} from "./options.js";
import { ProgramFaceTracker } from "./program-face.js";
import { PROFILE_PROPERTIES, openProfile } from "./profile-properties.js";
import {
  CONPTY_READY_TIMEOUT_MS,
  ConPtyControlError,
  type Pseudoterminal,
  TextPseudoterminal,
  conPtyConsoleHostSpec,
} from "./pseudoterminal.js";
import { revealLeafWithoutFlash, tabHeaderOf } from "./reveal.js";
import { writePromise } from "./utils.js";
import { win32ExitCodeKey } from "./win32-doctor.js";

const os = dynamicRequire<typeof import("node:os")>(BUNDLE, "node:os"),
  xtermAddonCanvas = dynamicRequire<typeof import("@xterm/addon-canvas")>(
    BUNDLE,
    "@xterm/addon-canvas",
  ),
  xtermAddonLigatures = dynamicRequire<typeof import("@xterm/addon-ligatures")>(
    BUNDLE,
    "@xterm/addon-ligatures",
  ),
  xtermAddonSearch = dynamicRequire<typeof import("@xterm/addon-search")>(
    BUNDLE,
    "@xterm/addon-search",
  ),
  xtermAddonUnicode11 = dynamicRequire<typeof import("@xterm/addon-unicode11")>(
    BUNDLE,
    "@xterm/addon-unicode11",
  ),
  xtermAddonWebLinks = dynamicRequire<typeof import("@xterm/addon-web-links")>(
    BUNDLE,
    "@xterm/addon-web-links",
  ),
  xtermAddonWebgl = dynamicRequire<typeof import("@xterm/addon-webgl")>(
    BUNDLE,
    "@xterm/addon-webgl",
  );

/** Returns the fitted spawn size, or the terminal's current size as fallback. */
export function fittedSize(
  fit: Pick<FitAddon, "proposeDimensions">,
  terminal: Pick<Terminal, "cols" | "rows">,
): readonly [number, number] {
  const dim = ((): ITerminalDimensions | undefined => {
    try {
      return fit.proposeDimensions();
    } catch (error) {
      /* @__PURE__ */ self.console.debug(error);
      return void 0;
    }
  })();
  if (dim && isFinite(dim.cols) && isFinite(dim.rows)) {
    return [
      Math.max(1, Math.trunc(dim.cols)),
      Math.max(1, Math.trunc(dim.rows)),
    ];
  }
  return [Math.max(1, terminal.cols), Math.max(1, terminal.rows)];
}

/**
 * Backend options for the pseudoterminal that opened. `openProfile` falls
 * back to ConHost when ConPTY is unusable, so the profile's `win32Backend` is
 * only the request. Returns `requested` itself when the pseudoterminal agrees
 * or does not name a backend.
 */
export function settleTerminalBackendOptions(
  requested: TerminalBackendOptions,
  pty: Pseudoterminal | null,
): TerminalBackendOptions {
  const win32Backend = pty?.win32Backend;
  return win32Backend === void 0 || win32Backend === requested.win32Backend
    ? requested
    : deepFreeze({ ...requested, win32Backend });
}

/** Resolves once `promise` settles, either way, or after `timeoutMs`. */
async function settleWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  // Mutable: the timer starts inside the race.
  let timer: number | undefined;
  await Promise.race([
    promise.then(noop, noop),
    new Promise<void>((resolve) => {
      timer = self.setTimeout(resolve, timeoutMs);
    }),
  ]);
  self.clearTimeout(timer);
}

/** This machine's Windows build, read once, or `undefined` off Windows. */
const win32BuildNumber = once(async (): Promise<number | undefined> => {
  if (deopaque(Platform.CURRENT) !== "win32") {
    return void 0;
  }
  try {
    return parseWin32BuildNumber((await os).release());
  } catch (error) {
    /* @__PURE__ */ self.console.debug(error);
    return void 0;
  }
});

const terminalUses = new WeakMap<TerminalView, number>();
// Intentionally mutable so session uses have a strict order even within one tick.
let terminalUseSequence = 0;
// When each terminal last had the keyboard, on the same sequence: a clock that
// is set back would reorder times, but not these marks.
const terminalFocuses = new WeakMap<TerminalView, number>();

function recordTerminalFocus(view: TerminalView): number {
  const mark = ++terminalUseSequence;
  terminalFocuses.set(view, mark);
  return mark;
}

function recordTerminalUse(view: TerminalView): void {
  terminalUses.set(view, ++terminalUseSequence);
}

// Recorded uses start at 1, so 0 means "not used this session".
function terminalUseOf(leaf: WorkspaceLeaf | undefined): number {
  const view = leaf?.view;
  return view instanceof TerminalView ? (terminalUses.get(view) ?? 0) : 0;
}

/**
 * The listener of the focused terminal's scope. A key that the keymappings
 * send to Obsidian runs whatever hotkey Obsidian has for it and is consumed
 * either way, so that it never reaches the shell. Every other key runs only
 * the hotkeys of the commands allowed while a terminal has focus.
 *
 * @param context the plugin
 * @param ids the commands allowed while a terminal has focus
 * @param platform the platform the terminal runs on, as its key handler has it
 * @returns the listener
 */
export function newFocusedKeyListener(
  context: TerminalPlugin,
  ids: ReadonlySet<string>,
  platform: string,
): KeymapEventListener {
  const allowed = newHotkeyListener(context, ids),
    all = newHotkeyListener(context);
  return (evt, ctx) => {
    if (
      CustomKeyEventHandlerAddon.sendsToObsidian(
        context.settings.value.keymappings,
        evt,
        platform,
      )
    ) {
      all(evt, ctx);
      return false;
    }
    const ret: unknown = allowed(evt, ctx);
    return ret;
  };
}

class RenameTerminalModal extends Modal {
  readonly #form = createChildElement(this.contentEl, "form");
  readonly #label = createChildElement(this.#form, "label");
  readonly #input = createChildElement(this.#form, "input");
  readonly #hint = createChildElement(this.#form, "p");
  readonly #buttons = createChildElement(this.#form, "div");
  readonly #rename = createChildElement(this.#buttons, "button");
  readonly #cancel = createChildElement(this.#buttons, "button");
  #focusFrame: number | null = null;
  #closing = false;

  public constructor(
    private readonly context: TerminalPlugin,
    userTitle: string,
    titleGenerated: string,
    submit: (value: string) => void,
    private readonly closed: () => void,
  ) {
    super(context.app);
    const id = activeSelf(this.modalEl).crypto.randomUUID(),
      input = this.#input;
    this.modalEl.classList.add("terminal:rename-modal");
    this.titleEl.id = `terminal-rename-title-${id}`;
    this.modalEl.setAttribute("role", "dialog");
    this.modalEl.setAttribute("aria-modal", "true");
    this.modalEl.setAttribute("aria-labelledby", this.titleEl.id);
    this.#form.classList.add("terminal:rename-form");
    input.classList.add("terminal:rename-input");
    input.id = `terminal-rename-input-${id}`;
    this.#label.htmlFor = input.id;
    this.#label.classList.add("terminal:rename-label-sr");
    input.type = "text";
    input.spellcheck = false;
    input.autocomplete = "off";
    input.maxLength = 256;
    input.value = userTitle;
    this.#hint.classList.add("terminal:rename-hint");
    this.#hint.id = `terminal-rename-hint-${id}`;
    input.setAttribute("aria-describedby", this.#hint.id);
    this.#buttons.classList.add("modal-button-container");
    this.#rename.type = "submit";
    this.#rename.classList.add("mod-cta");
    this.#cancel.type = "button";
    this.updateLabels();
    this.updatePlaceholder(titleGenerated);

    let composing = false;
    input.addEventListener("compositionstart", () => {
      composing = true;
    });
    input.addEventListener("compositionend", () => {
      composing = false;
    });
    // Some IMEs expose only the legacy process key on a boundary keystroke.
    const isComposing = (event: {
      readonly isComposing: boolean;
      readonly keyCode: number;
    }): boolean => composing || event.isComposing || event.keyCode === 229;
    // Obsidian dispatches scope bindings during window capture, before an
    // input listener can stop Escape. Its first matching named binding wins,
    // including when the handler returns undefined to leave the IME alone.
    const parent = this.scope,
      scope = new Scope(parent);
    scope.register([], "Escape", (event) => {
      if (event.defaultPrevented || isComposing(event)) return;
      event.preventDefault();
      this.close();
    });
    if ("tabFocusContainerEl" in parent) {
      scope.tabFocusContainerEl = parent.tabFocusContainerEl;
    }
    this.scope = scope;
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && isComposing(event)) event.stopPropagation();
    });
    // Implicit submission can follow compositionend in the same keydown.
    // Keep the native candidate confirmation and suppress only its submit.
    let composingEnter = false;
    this.#form.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      composingEnter = isComposing(event);
      if (composingEnter) {
        activeSelf(input).setTimeout(() => {
          composingEnter = false;
        }, 0);
      } else if (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        event.preventDefault();
      }
    });
    this.#form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (this.#closing || composingEnter) return;
      submit(input.value.replace(/[\r\n\0]+/g, " ").trim());
      this.close();
    });
    this.#cancel.addEventListener("click", () => {
      this.close();
    });
  }

  public updateLabels(): void {
    const { value: i18n } = this.context.language;
    this.titleEl.textContent = i18n.t("components.terminal.rename-modal.title");
    this.#label.textContent = i18n.t(
      "components.terminal.rename-modal.input-label",
    );
    this.#hint.textContent = i18n.t("components.terminal.rename-modal.hint");
    this.#rename.textContent = i18n.t(
      "components.terminal.rename-modal.rename",
    );
    this.#cancel.textContent = i18n.t(
      "components.terminal.rename-modal.cancel",
    );
  }

  public updatePlaceholder(titleGenerated: string): void {
    this.#input.placeholder =
      titleGenerated ||
      this.context.language.value.t(
        "components.terminal.rename-modal.placeholder-automatic",
      );
  }

  public get closing(): boolean {
    return this.#closing;
  }

  public focusInput(): void {
    if (this.#closing) return;
    this.#input.focus({ preventScroll: true });
    this.#input.select();
  }

  public override onOpen(): void {
    this.focusInput();
    this.#focusFrame = activeSelf(this.modalEl).requestAnimationFrame(() => {
      this.#focusFrame = null;
      if (!this.modalEl.contains(this.modalEl.ownerDocument.activeElement))
        this.focusInput();
    });
  }

  public override close(): void {
    // On mobile onClose runs only after the closing animation finishes.
    this.#closing = true;
    super.close();
  }

  public override onClose(): void {
    if (this.#focusFrame !== null) {
      activeSelf(this.modalEl).cancelAnimationFrame(this.#focusFrame);
      this.#focusFrame = null;
    }
    this.closed();
  }
}

export class EditTerminalModal extends DialogModal {
  protected readonly state;
  #profile: string | null = null;
  /**
   * The id the profile editor gets: the profile the dialog's profile came
   * from. Unlike `state.profileSourceId`, an edit saved in the editor keeps
   * it, so the executable reset still finds a built-in profile's preset.
   */
  #editSourceId: string | null;
  readonly #confirm;
  #confirming = false;

  public constructor(
    protected override readonly context: TerminalPlugin,
    protected readonly protostate: TerminalView.State,
    confirm: (state_: DeepWritable<typeof protostate>) => unknown,
  ) {
    const {
      language: { value: i18n },
    } = context;
    super(context, {
      title: () => i18n.t("components.terminal.edit-modal.title"),
    });
    this.state = cloneAsWritable(protostate);
    this.#editSourceId = protostate.profileSourceId;
    this.#confirm = confirm;
  }

  public override onOpen(): void {
    super.onOpen();
    const {
        context,
        context: {
          settings,
          language: { value: i18n },
          app: {
            vault: { adapter },
          },
        },
        ui,
        protostate,
        state,
      } = this,
      { element: listEl, remover: listElRemover } = useSettings(this.contentEl);
    ui.finally(listElRemover)
      .newSetting(listEl, (setting) => {
        setting
          .setName(i18n.t("components.terminal.edit-modal.working-directory"))
          .addText(
            linkSetting(
              () => state.cwd ?? "",
              (value) => {
                state.cwd = value || null;
              },
              () => {
                this.postMutate();
              },
              {
                post: (component) => {
                  component.setPlaceholder(
                    i18n.t(
                      "components.terminal.edit-modal.working-directory-placeholder",
                    ),
                  );
                },
              },
            ),
          )
          .addButton((button) =>
            button
              .setIcon(
                i18n.t(
                  "asset:components.terminal.edit-modal.root-directory-icon",
                ),
              )
              .setTooltip(
                i18n.t("components.terminal.edit-modal.root-directory"),
              )
              .onClick(() => {
                state.cwd =
                  adapter instanceof FileSystemAdapter
                    ? adapter.getBasePath()
                    : null;
                this.postMutate();
              }),
          )
          .addExtraButton(
            resetButton(
              i18n.t(
                "asset:components.terminal.edit-modal.working-directory-icon",
              ),
              i18n.t("components.terminal.edit-modal.reset"),
              () => {
                state.cwd = protostate.cwd;
              },
              () => {
                this.postMutate();
              },
            ),
          );
      })
      .newSetting(listEl, (setting) => {
        const { profiles } = settings.value,
          unselected = randomNotIn(Object.keys(profiles));
        setting
          .setName(i18n.t("components.terminal.edit-modal.profile"))
          .addDropdown(
            linkSetting(
              () => this.#profile ?? unselected,
              (value) => {
                const profile0 = profiles[value];
                if (!profile0) {
                  this.#profile = null;
                  this.state.profileSourceId = null;
                  this.#editSourceId = null;
                  return;
                }
                this.#profile = value;
                this.state.profile = cloneAsWritable(profile0);
                this.state.profileSourceId = value;
                this.#editSourceId = value;
              },
              () => {
                this.postMutate();
              },
              {
                pre: (component) => {
                  component.addOption(
                    unselected,
                    i18n.t(
                      "components.terminal.edit-modal.profile-placeholder",
                    ),
                  );
                  // One by one: an object would put ids such as "2" first.
                  for (const entry of deviceProfileEntries(context)) {
                    component.addOption(
                      entry[0],
                      i18n.t(
                        `components.terminal.edit-modal.profile-name-${
                          Settings.Profile.isCompatible(
                            entry[1],
                            Platform.CURRENT,
                          )
                            ? ""
                            : "incompatible"
                        }`,
                        {
                          info: Settings.Profile.info(entry),
                          interpolation: { escapeValue: false },
                        },
                      ),
                    );
                  }
                },
              },
            ),
          )
          .addButton((button) =>
            button
              .setIcon(
                i18n.t(
                  "asset:components.terminal.edit-modal.profile-edit-icon",
                ),
              )
              .setTooltip(i18n.t("components.terminal.edit-modal.profile-edit"))
              .onClick(() => {
                new ProfileModal(
                  context,
                  state.profile,
                  (profile0) => {
                    this.#profile = null;
                    state.profile = profile0;
                    state.profileSourceId = null;
                    this.postMutate();
                  },
                  undefined,
                  this.#editSourceId,
                ).open();
              }),
          )
          .addExtraButton(
            resetButton(
              i18n.t("asset:components.terminal.edit-modal.profile-icon"),
              i18n.t("components.terminal.edit-modal.reset"),
              () => {
                this.#profile = null;
                state.profile = cloneAsWritable(protostate.profile);
                state.profileSourceId = protostate.profileSourceId;
                this.#editSourceId = protostate.profileSourceId;
              },
              () => {
                this.postMutate();
              },
            ),
          );
      });
  }

  protected override async confirm(close: () => void): Promise<void> {
    // A second click or Enter while the first one is still at work, as while
    // an external program starts, confirms nothing more.
    if (this.#confirming) {
      return;
    }
    this.#confirming = true;
    try {
      await this.#confirm(cloneAsWritable(this.state));
      await super.confirm(close);
    } finally {
      this.#confirming = false;
    }
  }

  protected postMutate(): void {
    const { modalUI, ui } = this;
    modalUI.update();
    ui.update();
  }
}

interface WindowTitleOwner {
  readonly updateTitle: () => void;
}

/** Both the main workspace and each popout have this private Obsidian method. */
function canUpdateWindowTitle(owner: object): owner is WindowTitleOwner {
  return "updateTitle" in owner && typeof owner.updateTitle === "function";
}

export class TerminalView extends ItemView {
  public static readonly type = new UnnamespacedID(
    DOMClasses2.Namespaced.TERMINAL,
  );

  protected static lastFocusTimes = new Map<TerminalView, number>();
  protected static lastActiveOtherLeaf: WeakRef<WorkspaceLeaf> | null = null;
  protected static lastActiveNoteLeaf: WeakRef<WorkspaceLeaf> | null = null;
  protected static readonly focusedScope = new Scope();

  static #namespacedType: string;
  static #focusedScopeIDs = new Set<string>();
  #rawTitle0 = "";
  #cancelTitleRedraw: (() => void) | null = null;
  // A pending frame can skip this title until Obsidian reads an interim one.
  #titleBeforeFrame: string | null = null;
  #titleRedrawClosed = false;
  readonly #renameMenus = new WeakSet<Menu>();
  #renameDialog: RenameTerminalModal | null = null;
  #emulator0: TerminalView.EMULATOR | null = null;
  #startSmoothResize?: (emulator: TerminalView.EMULATOR) => void;
  #historySaveListeners: readonly IDisposable[] = [];
  #find0:
    readonly [ReturnType<typeof FindComponent>, FindComponent$.Props] | null =
    null;
  #state = TerminalView.State.DEFAULT;
  /**
   * Writes the tab header. There is one only while the tab shows a status:
   * while Program status is not None.
   */
  #tabStatus: TabStatusPresenter | null = null;
  /** The title the tab header was last given, or `null` before its first. */
  #shownTitle: string | null = null;
  /**
   * What the program in the newest terminal of this view reports. There is
   * one only while the tab shows a status.
   */
  #programStatus: ProgramStatusAddon | null = null;
  /**
   * Which logo the tab shows for the program of its newest terminal. There
   * is one only while Program icon is on.
   */
  #programFaces: ProgramFaceTracker<number> | null = null;
  /**
   * The `app` the program of the newest terminal names itself by with OSC
   * 7501, while it runs and the tab shows a status: what a Program icon
   * turned on starts from. The tracker then binds it to the group of
   * `#programAppGroup`, or with none to the group the host reports first.
   * Set only through `#setProgramApp`.
   */
  #programApp: string | null = null;
  /**
   * The host's number of the group `#programApp` belongs to, known only
   * between one tracker's end and the next one's start.
   */
  #programAppGroup: number | null = null;

  public constructor(
    protected readonly context: TerminalPlugin,
    leaf: WorkspaceLeaf,
  ) {
    super(leaf);
    this.navigation = true;
  }

  protected get isFocused(): boolean {
    const { contentEl } = this;
    return contentEl.contains(contentEl.ownerDocument.activeElement);
  }

  /** The terminal has the keyboard and its window is the one in front. */
  protected get isLookedAt(): boolean {
    return this.isFocused && this.contentEl.ownerDocument.hasFocus();
  }

  protected get state(): TerminalView.State {
    return this.#state;
  }

  protected get emulator(): TerminalView.EMULATOR | null {
    return this.#emulator0;
  }

  protected get find():
    readonly [ReturnType<typeof FindComponent>, FindComponent$.Props] | null {
    return this.#find0;
  }

  protected get rawTitle(): string {
    return this.#rawTitle0;
  }

  protected get title(): string {
    const { state } = this;
    if (state.userTitle) {
      return state.userTitle;
    }
    return this.titleGenerated;
  }

  protected get titleGenerated(): string {
    return this.rawTitle || profileTitle(this.context, this.state.profile);
  }

  protected get hidesStatusBar(): boolean {
    const {
      context: { settings },
    } = this;
    switch (settings.value.hideStatusBar) {
      case "focused":
        return this.isFocused;
      case "running":
        return true;
      case "always":
      case "never":
        return false;
      // No default
    }
  }

  protected set state(value: TerminalView.State) {
    const value2 = cloneAsWritable(value),
      previousProfile = this.state.profile;
    let cachedSerial = value2.serial;
    this.#state = Object.defineProperty(value2, "serial", {
      configurable: false,
      enumerable: true,
      get: (): TerminalView.State["serial"] => {
        if (!restoresHistory(value2.profile)) return null;
        cachedSerial = this.emulator?.serialize() ?? cachedSerial;
        return cachedSerial;
      },
    });
    // The current emulator can still produce output while its replacement starts.
    if (restoresHistory(previousProfile) !== restoresHistory(value2.profile)) {
      this.#updateHistorySaveListeners();
    }
    this.#renameDialog?.updatePlaceholder(this.titleGenerated);
    this.redrawHeader();
  }

  protected set emulator(val: TerminalView.EMULATOR | null) {
    const { context: plugin } = this,
      previous = this.#emulator0,
      // Both guards account for test stubs that can lack addons or clearDecorations.
      search =
        previous && "addons" in previous ? previous.addons.search : void 0;
    if (typeof search?.clearDecorations === "function") stopFindSearch(search);
    if (this.find) this.find[1].results = "";
    previous?.close(false).catch((error: unknown) => {
      printError(
        anyToError(error),
        () => plugin.language.value.t("errors.error-killing-pseudoterminal"),
        plugin,
      );
    });
    this.#emulator0 = val;
    this.#updateHistorySaveListeners();
  }

  #updateHistorySaveListeners(): void {
    for (const listener of this.#historySaveListeners) listener.dispose();
    this.#historySaveListeners = [];
    if (this.emulator && restoresHistory(this.state.profile)) {
      const { terminal } = this.emulator,
        { requestSaveLayout } = this.app.workspace;
      this.#historySaveListeners = [
        terminal.onWriteParsed(requestSaveLayout),
        terminal.onResize(requestSaveLayout),
      ];
    }
  }

  protected set find(
    val:
      readonly [ReturnType<typeof FindComponent>, FindComponent$.Props] | null,
  ) {
    if (this.find) {
      if (val === null) stopFindSearch(this.emulator?.addons.search);
      unmount(this.find[0], { outro: true }).catch((error: unknown) => {
        activeSelf(this.contentEl).console.warn(error);
      });
    }
    this.#find0 = val;
  }

  #closeFind(): void {
    const find = this.find;
    if (!find) return;
    stopFindSearch(this.emulator?.addons.search);
    unmount(find[0]).catch((error: unknown) => {
      activeSelf(this.contentEl).console.warn(error);
    });
    this.#find0 = null;
  }

  protected set rawTitle(value: string) {
    if (value === this.#rawTitle0) return;
    // OSC changes only the generated title. A rename masks it completely.
    const before =
      this.#titleRedrawClosed || this.#cancelTitleRedraw || this.state.userTitle
        ? null
        : (this.#shownTitle ?? this.getDisplayText());
    this.#rawTitle0 = value;
    this.#renameDialog?.updatePlaceholder(this.titleGenerated);
    if (before !== null && before !== this.getDisplayText()) {
      this.#titleBeforeFrame = before;
      this.#scheduleTitleRedraw();
    }
  }

  #scheduleTitleRedraw(): void {
    const win = activeSelf(this.contentEl),
      flush = (): void => {
        if (this.#cancelTitleRedraw !== cancel) return;
        cancel();
        const owner = activeSelf(this.contentEl);
        if (owner === win || owner.document.hidden) {
          const before = this.#titleBeforeFrame;
          this.#titleBeforeFrame = null;
          const title = this.getDisplayText();
          if (title !== before) this.#redrawTitle(title);
        } else {
          // The tab moved to another window before its frame came.
          this.#scheduleTitleRedraw();
        }
      },
      frame =
        !win.closed && typeof win.requestAnimationFrame === "function"
          ? win.requestAnimationFrame(flush)
          : null,
      // A deadline in the main window, which outlives popouts: a frame can
      // stall while its window gets none, or vanish when that window closes.
      timer = self.setTimeout(flush, 250),
      cancel = (): void => {
        this.#cancelTitleRedraw = null;
        self.clearTimeout(timer);
        if (frame !== null && !win.closed) win.cancelAnimationFrame(frame);
      };
    this.#cancelTitleRedraw = cancel;
  }

  /** Obsidian takes the caption from the most recent visible leaf in the window. */
  #providesWindowTitle(): boolean {
    const {
        leaf,
        app: { workspace },
      } = this,
      root = leaf.getRoot();
    if (root === workspace.leftSplit || root === workspace.rightSplit) {
      return false;
    }
    return workspace.getMostRecentLeaf(leaf.getContainer()) === leaf;
  }

  /** Refreshes the tab, pane title and owning window without a layout change. */
  #redrawTitle(title: string): void {
    const { workspace } = this.app,
      drawn = revealPrivateFilter<[$WorkspaceLeaf, $Workspace]>()(
        this.context,
        [this.leaf, workspace],
        (leaf, main) => {
          if (
            typeof leaf.updateHeader !== "function" ||
            !("titleEl" in this) ||
            !instanceOf(this.titleEl, Node)
          ) {
            return false;
          }
          // Obsidian formats each window's title from its own selected leaf.
          const owner = this.#providesWindowTitle()
            ? activeSelf(this.contentEl) === self
              ? main
              : leaf.getContainer()
            : null;
          if (owner !== null && !canUpdateWindowTitle(owner)) return false;
          leaf.updateHeader();
          this.titleEl.textContent = title;
          owner?.updateTitle();
          return true;
        },
        () => false,
      );
    if (!drawn) {
      this.redrawHeader();
      return;
    }
    this.#recordShownTitle(title);
  }

  #cancelTitleWork(): void {
    this.#cancelTitleRedraw?.();
    this.#titleBeforeFrame = null;
  }

  /**
   * Gives the tabs whose view is not loaded the icon of the current Program
   * status and its size, as a loaded view has them.
   *
   * Obsidian loads the view of a background tab only when the tab is
   * opened. Until then the tab has this view's type and no view of ours, so
   * nothing has written its header or asked for its icon: it shows the icon
   * saved with the layout (3.28.0 saved Lucide's `terminal`; later builds
   * `terminal:tab-tile` or `terminal:tab-bezel`, whichever Program status
   * then chose), at Obsidian's size, beside tabs that show their icon at
   * `TAB_ICON_SIZE`.
   *
   * @param context the plugin
   */
  public static dressUnloadedTabs(context: TerminalPlugin): void {
    const id = tabIconId(context, context.settings.value);
    for (const leaf of context.app.workspace.getLeavesOfType(
      TerminalView.type.namespaced(context),
    )) {
      const { view } = leaf;
      if (view instanceof TerminalView) {
        // It writes its own header (`onOpen`), and Obsidian draws its icon
        // from `getIcon`.
        continue;
      }
      /*
       * What Obsidian puts in the view's place holds the icon id saved with
       * the layout in `icon`, a public field of `View`. Obsidian draws the
       * tab from it again whenever it updates the header, as for a tab that
       * is pinned, linked or moved, and saves it with the next layout: an
       * icon that is only drawn here would not last. So the id follows too.
       * The object is Obsidian's own: it is written only where it differs.
       */
      if (view.icon !== id) {
        view.icon = id;
      }
      const header = tabHeaderOf(leaf);
      if (!header) {
        continue;
      }
      writeTabIconSize(header);
      const icon = header.querySelector(".workspace-tab-header-inner-icon");
      if (instanceOf(icon, HTMLElement)) {
        // Also where nothing is drawn: an id that is no longer registered
        // leaves the tab without an icon.
        writeTabIcon(icon, id, setIcon);
      }
    }
  }

  /**
   * Takes the size back from the tabs whose view is not loaded, as the
   * plugin unloads: what stays on a header outlives the stylesheet that
   * reads it.
   *
   * @param context the plugin
   */
  public static undressUnloadedTabs(context: TerminalPlugin): void {
    for (const leaf of context.app.workspace.getLeavesOfType(
      TerminalView.type.namespaced(context),
    )) {
      const header = tabHeaderOf(leaf);
      if (header && !(leaf.view instanceof TerminalView)) {
        writeAttribute(header, TAB_STATUS_ATTRIBUTES.size, null);
      }
    }
  }

  public static load(context: TerminalPlugin): void {
    const {
      app: { workspace },
      language: { value: i18n },
    } = context;
    this.#namespacedType = this.type.namespaced(context);
    context.registerView(
      TerminalView.type.namespaced(context),
      (leaf) => new TerminalView(context, leaf),
    );

    /*
     * The tabs whose view is not loaded get their icon and its size when the
     * layout is there, and again whenever it changes: a layout can bring new
     * ones (a saved workspace, a tab moved to another window). Their icon
     * changes when Program status goes from None or to it; between Still and
     * Animated it stays. `onLayoutReady` has no unsubscribe and still fires
     * after the plugin unloads; the flag keeps it from writing on tabs the
     * plugin has left.
     */
    let unloaded = false;
    const dress = (): void => {
      if (!unloaded) {
        TerminalView.dressUnloadedTabs(context);
      }
    };
    workspace.onLayoutReady(dress);
    context.registerEvent(workspace.on("layout-change", dress));
    context.register(
      context.settings.onMutate((value) => isTabStatusShown(value), dress),
    );
    // The logos go as Program icon is turned off; a tab draws its own again.
    context.register(
      context.settings.onMutate(
        (value) => value.showProgramIcon,
        (on) => {
          if (!on) {
            removeProgramIcons(context);
          }
        },
      ),
    );
    context.register(() => {
      unloaded = true;
      TerminalView.undressUnloadedTabs(context);
    });

    // Track the last non-terminal leaf for restoring focus on unfocus
    const track = (leaf: WorkspaceLeaf | null): void => {
      if (leaf && !(leaf.view instanceof TerminalView)) {
        this.lastActiveOtherLeaf = new WeakRef(leaf);
        if (leaf.view.getViewType() === "markdown") {
          this.lastActiveNoteLeaf = new WeakRef(leaf);
        }
      }
    };
    context.registerEvent(workspace.on("active-leaf-change", track));
    // No event announces the leaf that is active already, as when the plugin
    // is enabled or updated in a running app. The callback only writes the
    // two references, so it needs no guard against a plugin unloaded by then.
    workspace.onLayoutReady(() => {
      track(workspace.getActiveViewOfType(View)?.leaf ?? null);
    });

    const withLastFocusedView =
      (
        callback: (checking: boolean, view: TerminalView) => boolean,
        focused: readonly boolean[] = [true],
      ): ((checking: boolean) => boolean) =>
      (checking) => {
        let lastFocusTime = null,
          lastFocus = null;
        for (const [view, time] of this.lastFocusTimes.entries()) {
          if (lastFocusTime !== null && lastFocusTime >= time) {
            continue;
          }
          lastFocusTime = time;
          lastFocus = view;
        }
        if (!lastFocus || !focused.includes(lastFocus.isLookedAt)) {
          return false;
        }
        return callback(checking, lastFocus);
      };
    /*
     * The terminal the user works in: the one that has the keyboard in the
     * window in front, else the one of the active tab, as long as no other
     * terminal had the keyboard since it opened or last had it. A ribbon
     * click or the command palette takes the keyboard but leaves the active
     * tab as it was. A note, also one in another window, is neither. A
     * terminal that only opened takes nothing from the one in use.
     */
    const terminalInUse = (): TerminalView | null => {
      const open = [...this.lastFocusTimes.keys()],
        lookedAt = open.find((view) => view.isLookedAt);
      if (lookedAt) {
        return lookedAt;
      }
      const active = workspace.getActiveViewOfType(TerminalView),
        since = active ? this.lastFocusTimes.get(active) : void 0;
      return since !== void 0 &&
        open.every(
          (view) => view === active || (terminalFocuses.get(view) ?? 0) < since,
        )
        ? active
        : null;
    };
    const withTerminalInUse =
      (
        callback: (checking: boolean, view: TerminalView) => boolean,
      ): ((checking: boolean) => boolean) =>
      (checking) => {
        const view = terminalInUse();
        return view !== null && callback(checking, view);
      };
    addCommand(context, () => i18n.t("commands.focus-on-last-terminal"), {
      checkCallback: withLastFocusedView(
        (checking, view) => {
          if (!checking) {
            view.focus();
          }
          return true;
        },
        [false],
      ),
      // No hotkeys: hotkeys: [],
      icon: i18n.t("asset:commands.focus-on-last-terminal-icon"),
      id: "focus-on-last-terminal",
    });
    const focusedScopeIDs = new Set([
        addCommand(
          context,
          () => i18n.t("commands.toggle-focus-on-last-terminal"),
          {
            checkCallback: withLastFocusedView(
              (checking, view) => {
                if (!checking) {
                  if (view.isLookedAt) {
                    view.unfocus();
                  } else {
                    view.focus();
                  }
                }
                return true;
              },
              [false, true],
            ),
            // Meta + ` does not work well on macOS.
            hotkeys: [
              {
                key: "`",
                modifiers: ["Ctrl", "Shift"],
              },
            ],
            icon: i18n.t("asset:commands.toggle-focus-on-last-terminal-icon"),
            id: "toggle-focus-on-last-terminal",
          },
        ).id,
        addCommand(context, () => i18n.t("commands.unfocus-terminal"), {
          checkCallback: withLastFocusedView((checking, view) => {
            if (!checking) {
              view.unfocus();
            }
            return true;
          }),
          // No hotkeys: hotkeys: [],
          icon: i18n.t("asset:commands.unfocus-terminal-icon"),
          id: "unfocus-terminal",
        }).id,
        addCommand(context, () => i18n.t("commands.clear-terminal"), {
          checkCallback: withTerminalInUse((checking, view) => {
            if (!checking) {
              view.emulator?.terminal.clear();
            }
            return true;
          }),
          hotkeys: [
            {
              key: "k",
              modifiers: ["Mod", "Shift"],
            },
          ],
          icon: i18n.t("asset:commands.clear-terminal-icon"),
          id: "clear-terminal",
        }).id,
        addCommand(context, () => i18n.t("commands.close-terminal"), {
          checkCallback: withTerminalInUse((checking, view) => {
            if (!checking) {
              view.leaf.detach();
            }
            return true;
          }),
          hotkeys: [
            {
              key: "w",
              modifiers: ["Mod", "Shift"],
            },
          ],
          icon: i18n.t("asset:commands.close-terminal-icon"),
          id: "close-terminal",
        }).id,
        addCommand(context, () => i18n.t("commands.find-in-terminal"), {
          checkCallback: withTerminalInUse((checking, view) => {
            if (!checking) {
              view.startFind();
            }
            return true;
          }),
          hotkeys: [
            {
              key: "f",
              modifiers: ["Mod", "Shift"],
            },
          ],
          icon: i18n.t("asset:commands.find-in-terminal-icon"),
          id: "find-in-terminal",
        }).id,
        addCommand(context, () => i18n.t("commands.rename-terminal"), {
          checkCallback: withLastFocusedView(
            (checking, view) => {
              if (!checking) {
                view.openRenameDialog("command");
              }
              return true;
            },
            [false, true],
          ),
          icon: i18n.t("asset:commands.rename-terminal-icon"),
          id: "rename-terminal",
        }).id,
      ]),
      handler = this.focusedScope.register(
        null,
        null,
        newFocusedKeyListener(context, focusedScopeIDs, Platform.CURRENT),
      );
    TerminalView.#focusedScopeIDs = focusedScopeIDs;
    context.register(() => {
      this.focusedScope.unregister(handler);
    });
  }

  /**
   * Keeps the hotkeys of a command working while a terminal has focus and
   * key interception is on.
   *
   * Call it while the plugin loads, after {@link TerminalView.load}. The
   * listener reads the allowed commands when Obsidian next rebuilds its
   * hotkey table, and nothing rebuilds it before the first key is pressed.
   * A change after that takes effect once
   * {@link TerminalView.reloadFocusedHotkeys} has run.
   *
   * @param command a command as Obsidian registered it
   * @param allowed `false` takes the command off the list again, so that its
   * hotkeys go on to the terminal
   */
  public static allowWhileFocused(
    command: Pick<Command, "id">,
    allowed = true,
  ): void {
    if (allowed) TerminalView.#focusedScopeIDs.add(command.id);
    else TerminalView.#focusedScopeIDs.delete(command.id);
  }

  /**
   * Has Obsidian rebuild its hotkey table at the next key, and with it the
   * table the focused terminal's listener reads, so that a change made with
   * {@link TerminalView.allowWhileFocused} applies from that key on.
   *
   * @param context the plugin
   */
  public static reloadFocusedHotkeys(context: TerminalPlugin): void {
    revealPrivateFilter<[$App, $HotkeyManager]>()(
      context,
      [context.app],
      (app) => {
        app.hotkeyManager.baked = false;
      },
      noop,
    );
  }

  public override async setState(
    state: unknown,
    result: ViewStateResult,
  ): Promise<void> {
    const { context: plugin } = this,
      ownState = readStateCollaboratively(
        TerminalView.type.namespaced(plugin),
        state,
      ),
      { value, valid } = TerminalView.State.fix(ownState);
    if (!valid) {
      printMalformedData(plugin, ownState, value);
    }
    await super.setState(state, result);
    const { focus } = value;
    value.focus = false;
    this.state = value;
    this.startEmulator(focus);
    recordViewStateHistory(plugin, result);
  }

  public override getState(): Record<string, unknown> {
    return writeStateCollaboratively(
      super.getState(),
      TerminalView.type.namespaced(this.context),
      this.state,
    );
  }

  public getDisplayText(): string {
    const text = this.context.settings.value.showTerminalTabPrefix
      ? this.context.language.value.t(
          `components.${TerminalView.type.id}.display-name`,
          {
            interpolation: { escapeValue: false },
            title: this.title,
          },
        )
      : this.title;
    if (this.#titleBeforeFrame !== null && text !== this.#titleBeforeFrame) {
      // Activation or another host redraw can display this title before our
      // frame. Returning to the original title must then repaint it.
      this.#titleBeforeFrame = null;
    }
    return text;
  }

  /**
   * The tab's icon: the logo of the program in the terminal while Program
   * icon is on and a program with a logo is there, else the terminal's own.
   * A logo is registered here, before Obsidian draws it; if it cannot be,
   * the terminal's own is drawn instead.
   */
  public override getIcon(): string {
    const { context } = this,
      { value } = context.settings,
      generic = tabIconId(context, value),
      face = value.showProgramIcon ? (this.#programFaces?.face ?? null) : null;
    return face === null ? generic : ensureProgramIcon(context, face, generic);
  }

  public getViewType(): string {
    return TerminalView.#namespacedType;
  }

  public override onPaneMenu(menu: Menu, source: string): void {
    super.onPaneMenu(menu, source);
    const {
      context,
      context: {
        language: { value: i18n },
      },
      leaf,
      app: {
        vault: { adapter },
      },
    } = this;
    menu
      .addSeparator()
      .addItem((item) =>
        item
          .setTitle(i18n.t("components.terminal.menus.clear"))
          .setIcon(i18n.t("asset:components.terminal.menus.clear-icon"))
          .onClick(() => {
            this.emulator?.terminal.clear();
          }),
      )
      .addItem((item) =>
        item
          .setTitle(i18n.t("components.terminal.menus.find"))
          .setIcon(i18n.t("asset:components.terminal.menus.find-icon"))
          .setDisabled(this.find !== null)
          .onClick(() => {
            this.startFind();
          }),
      )
      .addSeparator()
      .addItem((item) =>
        item
          .setTitle(i18n.t("components.terminal.menus.copy"))
          .setIcon(i18n.t("asset:components.terminal.menus.copy-icon"))
          .onClick(async () =>
            TerminalView.spawn(
              context,
              {
                ...this.state,
                focus: context.settings.value.focusOnNewInstance,
              },
              TerminalView.getLeaf(context, this.leaf),
              this.getViewType(),
            ),
          ),
      )
      .addItem((item) =>
        item
          .setTitle(i18n.t("components.terminal.menus.edit"))
          .setIcon(i18n.t("asset:components.terminal.menus.edit-icon"))
          .onClick(() => {
            new EditTerminalModal(context, this.state, async (state) => {
              // A program that opens in its own window replaces this terminal.
              // The tab closes with this terminal's state, so Undo close tab
              // brings the terminal back and does not start the program again.
              if (opensOutside(state.profile)) {
                await TerminalView.spawn(context, state);
                leaf.detach();
                return;
              }
              await TerminalView.spawn(
                context,
                state,
                leaf,
                this.getViewType(),
              );
            }).open();
          }),
      )
      .addItem((item) =>
        item
          .setTitle(i18n.t("components.terminal.menus.restart"))
          .setIcon(i18n.t("asset:components.terminal.menus.restart-icon"))
          .onClick(() => {
            this.startEmulator(true);
          }),
      );
    this.addRenameMenuItem(menu, source === "more-options" ? "pane" : "tab");
    menu.addSeparator().addItem((item) =>
      item
        .setTitle(i18n.t("components.terminal.menus.save-as-HTML"))
        .setIcon(i18n.t("asset:components.terminal.menus.save-as-HTML-icon"))
        .setDisabled(!this.emulator?.addons.serialize)
        .onClick(async () => {
          const ser = this.emulator?.addons.serialize;
          if (!ser) {
            return;
          }
          await saveFileAs(
            context,
            adapter,
            new File(
              [
                ser.serializeAsHTML({
                  includeGlobalBackground: false,
                  onlySelection: false,
                }),
              ],
              `${this.title}.html`,
              { type: `text/html; charset=${DEFAULT_ENCODING};` },
            ),
          );
        }),
    );
  }

  public override onTabMenu(menu: Menu): void {
    super.onTabMenu?.(menu);
    this.addRenameMenuItem(menu, "tab");
  }

  private addRenameMenuItem(menu: Menu, source: "pane" | "tab"): void {
    if (this.#renameMenus.has(menu)) return;
    this.#renameMenus.add(menu);
    const { value: i18n } = this.context.language;
    menu.addItem((item) =>
      item
        .setTitle(i18n.t("components.terminal.menus.rename"))
        .setIcon(i18n.t("asset:components.terminal.menus.rename-icon"))
        .onClick(() => {
          this.openRenameDialog(source);
        }),
    );
  }

  protected focus(): void {
    const { app, leaf, contentEl } = this;
    // The reveal is async: one that throws, or returns nothing as Obsidian
    // before 1.7.2 does, ends up here like any other.
    revealLeafWithoutFlash(app.workspace, leaf).catch((error: unknown) => {
      activeSelf(contentEl).console.error(error);
    });
    // Focus in the same turn, whatever becomes of the reveal: a command that
    // runs right after this one must find the terminal focused.
    this.emulator?.terminal.focus();
  }

  /**
   * Where a clicked vault file opens: the last other leaf if it now holds an
   * unpinned note, then the last active unpinned note, then an unpinned note
   * or empty tab that another tab group shows outside the sidebars, else a
   * new tab. Only leaves of the terminal's own window count: revealing a leaf
   * raises its window, and another window would end up over the terminal's.
   * Never this terminal's leaf, which would unmount the view and end its
   * session.
   */
  protected fileLinkLeaf(): WorkspaceLeaf {
    const {
      app: { workspace },
      leaf,
    } = this;
    const container = leaf.getContainer();
    for (const candidate of [
      TerminalView.lastActiveOtherLeaf,
      TerminalView.lastActiveNoteLeaf,
    ]) {
      const note = candidate?.deref();
      if (
        note &&
        !note.getViewState().pinned &&
        workspace.getLeavesOfType("markdown").includes(note) &&
        note.getContainer() === container
      ) {
        return note;
      }
    }
    // Nothing usable is remembered after a start with the terminal focused,
    // or when the last leaf used holds no note: take what the layout shows
    // outside the sidebars, whose leaves report the main window too.
    const { leftSplit, rightSplit } = workspace;
    for (const type of ["markdown", "empty"]) {
      const shown = workspace.getLeavesOfType(type).find((candidate) => {
        const root = candidate.getRoot();
        return (
          candidate.parent !== leaf.parent &&
          root !== leftSplit &&
          root !== rightSplit &&
          candidate.getContainer() === container &&
          !candidate.getViewState().pinned &&
          // A tab that is not in front of its group has no layout box.
          candidate.view.containerEl.offsetParent !== null
        );
      });
      if (shown) {
        return shown;
      }
    }
    return workspace.getLeaf("tab");
  }

  protected unfocus(): void {
    const {
      app: { workspace },
    } = this;

    // Try to restore focus to the last non-terminal leaf
    const lastActiveOtherLeaf = TerminalView.lastActiveOtherLeaf?.deref();
    if (lastActiveOtherLeaf) {
      if (
        workspace
          .getLeavesOfType(lastActiveOtherLeaf.view.getViewType())
          .includes(lastActiveOtherLeaf)
      ) {
        workspace.setActiveLeaf(lastActiveOtherLeaf, { focus: true });
        return;
      }
      TerminalView.lastActiveOtherLeaf = null;
    }

    // Fallback: just blur the active element
    const {
      contentEl: {
        ownerDocument: { activeElement },
      },
    } = this;
    if (
      instanceOf(activeElement, HTMLElement) ||
      instanceOf(activeElement, SVGElement)
    ) {
      activeElement.blur();
    }
  }

  protected openRenameDialog(
    source: "command" | "pane" | "tab" | "double-click",
  ): void {
    if (this.#renameDialog && !this.#renameDialog.closing) {
      this.#renameDialog.focusInput();
      return;
    }
    const restoreFocus =
      source === "double-click" ||
      source === "pane" ||
      this.isLookedAt ||
      this.app.workspace.getActiveViewOfType(TerminalView) === this;
    const modal = new RenameTerminalModal(
      this.context,
      this.state.userTitle,
      this.titleGenerated,
      (userTitle) => {
        if (
          this.#renameDialog === modal &&
          this.leaf.view === this &&
          userTitle !== this.state.userTitle
        ) {
          const state = cloneAsWritable(this.state);
          state.userTitle = userTitle;
          this.state = state;
        }
      },
      () => {
        if (this.#renameDialog !== modal) return;
        this.#renameDialog = null;
        if (restoreFocus) {
          activeSelf(this.contentEl).queueMicrotask(() => {
            const doc = this.contentEl.ownerDocument,
              focused = doc.activeElement;
            if (
              !this.#renameDialog &&
              this.leaf.view === this &&
              this.contentEl.offsetParent !== null &&
              doc.hasFocus() &&
              (focused === doc.body ||
                modal.containerEl.contains(focused) ||
                this.contentEl.contains(focused))
            ) {
              this.emulator?.terminal.focus();
            }
          });
        }
      },
    );
    modal.shouldRestoreSelection = !restoreFocus;
    this.#renameDialog = modal;
    try {
      modal.open();
    } catch (error) {
      this.#renameDialog = null;
      modal.close();
      throw error;
    }
  }

  private listenForTabRename(): void {
    const {
      leaf,
      app: { workspace },
    } = this;
    // The header can appear after the view opens or change when the tab moves.
    let header: HTMLElement | null = null;
    const rename = (event: MouseEvent): void => {
      const { button, target } = event;
      if (
        button === 0 &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        leaf.view === this &&
        instanceOf(target, Element) &&
        !target.closest(
          ".workspace-tab-header-inner-icon, .tts-mk, .workspace-tab-header-inner-close-button, " +
            ".workspace-tab-header-status-container, .workspace-tab-header-status-icon, " +
            "input, select, textarea, [contenteditable], button, a, [role='button'], .clickable-icon",
        ) &&
        target.closest(".workspace-tab-header-inner-title")
      ) {
        event.preventDefault();
        event.stopPropagation();
        this.openRenameDialog("double-click");
      }
    };
    const attach = (): void => {
      const next = tabHeaderOf(leaf);
      if (next === header) return;
      header?.removeEventListener("dblclick", rename);
      header = next;
      header?.addEventListener("dblclick", rename);
    };
    attach();
    this.registerEvent(workspace.on("layout-change", attach));
    this.register(() => header?.removeEventListener("dblclick", rename));
  }

  public override onunload(): void {
    // Disposing the emulator can reset its title after the view unloads.
    this.#titleRedrawClosed = true;
    this.#cancelTitleWork();
    this.#closeFind();
    super.onunload();
  }

  protected override async onOpen(): Promise<void> {
    this.#titleRedrawClosed = false;
    await super.onOpen();
    const { focusedScope } = TerminalView,
      { context, contentEl, app } = this,
      { language, settings, statusBarHider } = context,
      { value: i18n } = language,
      { keymap } = app;

    this.register(
      language.onChangeLanguage.listen(() => {
        this.#renameDialog?.updatePlaceholder(this.titleGenerated);
        this.redrawHeader();
        this.#renameDialog?.updateLabels();
        if (this.find) {
          this.find[1].i18nt = i18n.t.bind(i18n); // `bind` to preserve the context for potential i18n features that rely on it
        }
      }),
    );

    this.register(() => {
      keymap.popScope(focusedScope);
      TerminalView.lastFocusTimes.delete(this);
    });
    this.registerDomEvent(
      contentEl,
      "focusout",
      () => {
        keymap.popScope(focusedScope);
        statusBarHider.update();
      },
      { passive: true },
    );
    this.registerDomEvent(
      contentEl,
      "focusin",
      () => {
        TerminalView.lastFocusTimes.set(this, recordTerminalFocus(this));
        recordTerminalUse(this);
        if (settings.value.interceptKeysWhenFocused) {
          keymap.pushScope(focusedScope);
        }
        statusBarHider.update();
      },
      { capture: true, passive: true },
    );
    this.listenForTabRename();
    this.register(() => {
      const modal = this.#renameDialog;
      this.#renameDialog = null;
      modal?.close();
    });
    this.showTabIconSize();
    this.register(
      whileExperimentEnabled(settings, "smoothResize", () => {
        let stop: ((resume?: boolean) => void) | undefined;
        this.#startSmoothResize = (emulator) => {
          stop = emulator.startSmoothResize(emulator.addons.renderer);
        };
        if (this.emulator) this.#startSmoothResize(this.emulator);
        return () => {
          this.#startSmoothResize = undefined;
          // A live toggle hands back the final size. A closing view cancels it.
          stop?.(!isExperimentEnabled(settings.value, "smoothResize"));
        };
      }),
    );
    this.register(whileTabStatusShown(settings, () => this.showTabStatus()));
    this.register(
      whileSettingsHold(
        settings,
        (value) => value.showProgramIcon,
        "Program icon on tabs",
        () => this.showProgramIcon(),
      ),
    );
    /*
     * The icon is Obsidian's to draw, from `getIcon`: it changes when Program
     * status goes from None or to it. The gate above hears the same change;
     * whichever is first, Obsidian's redraw writes only the icon, the title
     * and the type, and leaves the status attributes as the gate leaves them.
     */
    this.register(
      settings.onMutate(
        (value) => isTabStatusShown(value),
        () => {
          this.redrawHeader();
        },
      ),
    );
    TerminalView.lastFocusTimes.set(this, ++terminalUseSequence);
    if (this.isFocused && settings.value.interceptKeysWhenFocused) {
      keymap.pushScope(focusedScope);
    }
    this.register(
      settings.onMutate(
        (s) => s.interceptKeysWhenFocused,
        (cur) => {
          keymap.popScope(focusedScope);
          if (cur && this.isFocused) {
            keymap.pushScope(focusedScope);
          }
        },
      ),
    );
    this.register(
      settings.onMutate(
        (s) => s.showTerminalTabPrefix,
        () => {
          this.redrawHeader();
        },
      ),
    );

    this.register(statusBarHider.hide(() => this.hidesStatusBar));
    this.register(() => {
      this.#closeFind();
      this.emulator = null;
    });
  }

  /**
   * Updates the tab header (`updateView`). A title that differs from the one
   * the header had slides in, under Program status Animated
   * (`TabStatusPresenter.titleChanged`): Obsidian has drawn it by the time
   * `updateView` returns. The first title a view gives its tab does not.
   */
  protected redrawHeader(): void {
    this.#cancelTitleWork();
    updateView(this.context, this);
    this.#recordShownTitle(this.getDisplayText());
  }

  #recordShownTitle(title: string): void {
    const before = this.#shownTitle;
    this.#shownTitle = title;
    if (before !== null && title !== before) {
      this.#tabStatus?.titleChanged();
    }
  }

  /**
   * Puts the tab icon's size on this terminal's tab header, whatever Program
   * status says, until the view closes: the header belongs to the leaf and
   * outlives the view.
   */
  protected showTabIconSize(): void {
    const {
        app: { workspace },
        leaf,
      } = this,
      write = (): void => {
        const header = tabHeaderOf(leaf);
        if (header) {
          writeTabIconSize(header);
        }
      };
    write();
    // Obsidian 1.14 keeps a leaf's header for the leaf's life, also when the
    // tab moves to another split or window; this is for one that does not.
    this.registerEvent(workspace.on("layout-change", write));
    this.register(() => {
      const header = tabHeaderOf(leaf);
      if (header) {
        writeAttribute(header, TAB_STATUS_ATTRIBUTES.size, null);
      }
    });
  }

  /**
   * Shows on this terminal's tab what its program reports, from now on.
   *
   * Everything of the feature that belongs to the view starts here and ends
   * in the function this returns: the presenter, its listeners and what it
   * wrote on the tab header (the size stays: `showTabIconSize`). What listens
   * on the terminal itself starts with each terminal (`startEmulator`).
   *
   * @returns takes all of it back
   */
  protected showTabStatus(): () => void {
    // Mutable: a listener that is removed while a change is announced still
    // hears of that change, and must not write on the header that was cleared.
    let stopped = false;
    const { context, contentEl, leaf } = this,
      {
        app: { workspace },
        settings,
      } = context,
      presenter = new TabStatusPresenter({
        header: (): Element | null => tabHeaderOf(leaf),
        look: () => tabStatusLook(settings.value),
        lookedAt: (): boolean => this.isLookedAt,
      }),
      look = (): void => {
        if (this.isLookedAt) {
          this.#programStatus?.markSeen();
          presenter.look();
        }
      },
      // Coming back to the window with the terminal still focused counts as
      // looking at it, in whichever window the tab is by then.
      unfollow = onWindowFocus(contentEl, activeSelf(contentEl), look),
      // A tab moved to another pane or window can come back with a new header.
      layout = workspace.on("layout-change", () => {
        if (!stopped) {
          presenter.render();
        }
      }),
      // Still or Animated: the motion. None stops all of this instead.
      unlisten = settings.onMutate(
        (value) => value.tabStatus,
        () => {
          if (!stopped) {
            presenter.render();
          }
        },
      );
    contentEl.addEventListener("focusin", look, {
      capture: true,
      passive: true,
    });
    this.#tabStatus = presenter;
    presenter.render();
    return (): void => {
      stopped = true;
      contentEl.removeEventListener("focusin", look, { capture: true });
      unfollow();
      workspace.offref(layout);
      unlisten();
      this.#tabStatus = null;
      // The tab header belongs to the leaf and outlives this view.
      presenter.clear();
    };
  }

  /**
   * Shows the logo of the terminal's program on its tab, from now on.
   *
   * What belongs to the view starts here and ends in the function this
   * returns: the face of the tab and its timers. What listens on the
   * terminal itself starts with each terminal (`startEmulator`). The
   * program's own `app`, if it named itself already, is kept: the status
   * tells only of changes. It shows at once where the host never reported,
   * and elsewhere when the host's replayed line names its group.
   *
   * @returns takes all of it back, and draws the tab with its own icon
   */
  protected showProgramIcon(): () => void {
    const tracker = new ProgramFaceTracker({
      clearTimeout: (handle: number): void => {
        self.clearTimeout(handle);
      },
      onChange: (): void => {
        this.redrawHeader();
      },
      setTimeout: (callback: () => void, milliseconds: number): number =>
        self.setTimeout(callback, milliseconds),
    });
    this.#programFaces = tracker;
    tracker.resume(this.#programApp, this.#programAppGroup);
    this.#programAppGroup = null;
    return (): void => {
      const shown = tracker.face,
        group = tracker.nameGroup;
      tracker.dispose();
      if (this.#programFaces === tracker) {
        this.#programFaces = null;
        if (group === undefined) {
          // Not one the next tracker can bind to its group: forgotten until
          // the program's next status.
          this.#setProgramApp(null);
        } else {
          this.#programAppGroup = group;
        }
      }
      if (shown !== null) {
        this.redrawHeader();
      }
    };
  }

  /** Sets `#programApp`; another name forgets the group of the one before. */
  #setProgramApp(app: string | null): void {
    if (app !== this.#programApp) {
      this.#programAppGroup = null;
    }
    this.#programApp = app;
  }

  protected startFind(): void {
    const { context: plugin, contentEl } = this,
      { language } = plugin,
      { value: i18n } = language;
    if (!this.find) {
      const onFind = (
          direction: FindComponent$.Direction,
          params: FindComponent$.Params,
          incremental = false,
        ): void => {
          if (this.find?.[1] !== props) return;
          const finder = this.emulator?.addons.search;
          if (!finder) {
            return;
          }
          const func =
            direction === "next"
              ? finder.findNext.bind(finder)
              : finder.findPrevious.bind(finder);
          let empty = params.findText === "";
          try {
            func(params.findText, {
              caseSensitive: params.caseSensitive,
              decorations: {
                activeMatchColorOverviewRuler: "#00000000",
                matchOverviewRuler: "#00000000",
              },
              incremental,
              regex: params.regex,
              wholeWord: params.wholeWord,
            });
          } catch (error) {
            /* @__PURE__ */ activeSelf(contentEl).console.debug(error);
            empty = true;
          }
          if (empty) props.results = "";
        },
        optional: { anchor?: Element } = {};
      assignExact(optional, "anchor", contentEl.firstElementChild ?? void 0);
      const props = svelteState<FindComponent$.Props>({
        initialFocus: true,
        i18nt: i18n.t.bind(i18n), // `bind` to preserve the context for potential i18n features that rely on it
        onClose: () => {
          if (this.find?.[1] !== props) return;
          this.find = null;
        },
        onFind,
        onParamsChanged: (params: FindComponent$.Params) => {
          if (this.find?.[1] !== props) return;
          stopFindSearch(this.emulator?.addons.search);
          onFind("previous", params);
        },
      });
      this.find = [
        mount(FindComponent, {
          intro: true,
          props,
          target: contentEl,
          ...optional,
        }),
        props,
      ];
    }
    this.find[0].focus();
  }

  protected startEmulator(focus: boolean): void {
    const {
        contentEl,
        context,
        context: {
          language: { onChangeLanguage, value: i18n },
          settings,
        },
        leaf,
        state: { profile, cwd, serial },
      } = this,
      noticeSpawn = (): void => {
        notice2(
          () =>
            i18n.t("notices.spawning-terminal", {
              interpolation: { escapeValue: false },
              title: this.title,
            }),
          settings.value.noticeTimeout,
          context,
        );
      };
    if (!PROFILE_PROPERTIES[profile.type].integratable) {
      void openOutside(context, profile, cwd, this.title);
      leaf.detach();
      return;
    }
    createChildElement(contentEl, "div", (ele) => {
      function warn(error: unknown): void {
        activeSelf(ele).console.warn(error);
      }
      ele.classList.add(TerminalView.type.namespaced(context));
      (async (): Promise<void> => {
        await awaitCSS(ele);
        noticeSpawn();
        // Starts as the profile's request; the opened pseudoterminal settles it.
        let terminalBackendOptions: TerminalBackendOptions = deepFreeze({
          platform: deopaque(Platform.CURRENT),
          win32Backend:
            profile.type === "integrated" ? profile.win32Backend : void 0,
          win32BuildNumber: await win32BuildNumber(),
        });
        const [
            { CanvasAddon },

            { LigaturesAddon },

            { SearchAddon },

            { Unicode11Addon },

            { WebLinksAddon },

            { WebglAddon },
          ] = await Promise.all([
            xtermAddonCanvas,
            xtermAddonLigatures,
            xtermAddonSearch,
            xtermAddonUnicode11,
            xtermAddonWebLinks,
            xtermAddonWebgl,
          ]),
          profileTerminalOptions =
            profile.type === "invalid"
              ? Settings.Profile.DEFAULTS[""].terminalOptions
              : profile.terminalOptions,
          // The live profile's terminal options, or `null` while the profile
          // this terminal opened is gone or invalid.
          liveProfileOptions = (
            settings0: Settings,
          ): Settings.Profile.TerminalOptions | null => {
            const { profileSourceId } = this.state,
              liveProfile =
                profileSourceId !== null
                  ? settings0.profiles[profileSourceId]
                  : null;
            return liveProfile && liveProfile.type !== "invalid"
              ? liveProfile.terminalOptions
              : null;
          },
          customKeyEventHandler = new CustomKeyEventHandlerAddon(
            Platform.CURRENT,
            () => settings.value.keymappings,
            () => settings.value.macOSOptionKeyPassthrough,
            () => terminalBackendOptions.win32Backend === "conpty",
          ),
          emulator = new TerminalView.EMULATOR(
            ele,
            async (terminal, addons0, signal) => {
              if (serial) {
                await writePromise(
                  terminal,
                  i18n.t("components.terminal.restored-history", {
                    datetime: new Date(),
                    interpolation: { escapeValue: false },
                  }),
                );
              }
              // Spawn at the fitted size: a default-sized spawn reflows on
              // the first frame.
              const [columns, rows] = fittedSize(addons0.fit, terminal);
              terminal.resize(columns, rows);
              const ret = await openProfile(context, profile, {
                  columns,
                  cwd: cwd ?? void 0,
                  rows,
                  signal,
                }),
                requested = terminalBackendOptions,
                // Read when called: the options may change while the session
                // starts, and the live update path already applied them.
                currentProfileOptions = (): Settings.Profile.TerminalOptions =>
                  liveProfileOptions(settings.value) ?? profileTerminalOptions,
                merge = (
                  backendOptions: TerminalBackendOptions,
                ): ReturnType<typeof mergeTerminalOptions> =>
                  mergeTerminalOptions(
                    currentProfileOptions(),
                    settings.value.terminalOptions,
                    backendOptions,
                  );
              terminalBackendOptions = settleTerminalBackendOptions(
                requested,
                ret,
              );
              if (terminalBackendOptions !== requested) {
                // A ConHost fallback: nothing has been piped yet, so drop what
                // only ConPTY understands before any output is parsed.
                applyTerminalOptionDiffShallow(
                  terminal,
                  merge(requested),
                  merge(terminalBackendOptions),
                );
              }
              if (ret?.consoleHost) {
                // Windows Terminal's console host reflows like a newer ConPTY
                // than this machine's; later option patches merge with the
                // raised build too.
                const settled = ret.consoleHost.then((consoleHost) => {
                  if (signal.aborted) return;
                  const before = terminalBackendOptions;
                  terminalBackendOptions = settleConsoleHostBackendOptions(
                    before,
                    consoleHost,
                  );
                  if (terminalBackendOptions !== before) {
                    applyTerminalOptionDiffShallow(
                      terminal,
                      merge(before),
                      merge(terminalBackendOptions),
                    );
                  }
                }, noop); // A failed startup is reported with the shell.
                settled.catch(warn);
                if (
                  conPtyConsoleHostSpec(settings.value) !== null &&
                  consoleHostMayRaiseBuild(
                    currentProfileOptions(),
                    settings.value.terminalOptions,
                    terminalBackendOptions,
                  )
                ) {
                  // Output parsed before the raise keeps the older build's
                  // wrap guesses, which a wider terminal joins into one line.
                  // The emulator pipes only after this returns. A report that
                  // never comes releases the output as it is.
                  ret.holdOutput?.(
                    settleWithin(settled, CONPTY_READY_TIMEOUT_MS),
                  );
                }
              }
              if (ret) {
                return ret;
              }
              const pty = new TextPseudoterminal(
                i18n.t("components.terminal.unsupported-profile", {
                  interpolation: { escapeValue: false },
                  profile: JSON.stringify(profile, null, JSON_STRINGIFY_SPACE),
                }),
              );
              pty.onExit.catch(noop).finally(
                onChangeLanguage.listen(() => {
                  pty.text = i18n.t("components.terminal.unsupported-profile", {
                    interpolation: { escapeValue: false },
                    profile: JSON.stringify(
                      profile,
                      null,
                      JSON_STRINGIFY_SPACE,
                    ),
                  });
                }),
              );
              return pty;
            },
            serial ?? void 0,
            mergeTerminalOptions(
              profileTerminalOptions,
              settings.value.terminalOptions,
              terminalBackendOptions,
            ),
            {
              altScreenExit: new AltScreenExitAddon(),
              customKeyEventHandler,
              synchronizedOutputScroll: new SynchronizedOutputScrollAddon(),
              disposer: new DisposerAddon(
                () => {
                  ele.remove();
                },
                () => {
                  this.rawTitle = "";
                },
                ele.onWindowMigrated(() => {
                  emulator.reopen();
                  emulator.resize(false).catch(warn);
                }),
              ),
              dragAndDrop: new DragAndDropAddon(
                context,
                ele,
                profile,
                async (): Promise<unknown> => emulator.pseudoterminal,
              ),
              followTheme: new FollowThemeAddon(context, ele, {
                enabled: (): boolean => {
                  const { profileSourceId } = this.state;
                  if (profileSourceId !== null) {
                    const live = settings.value.profiles[profileSourceId];
                    if (live) {
                      return live.type === "invalid" || live.followTheme;
                    }
                  }
                  return profile.type === "invalid" || profile.followTheme;
                },
              }),
              ligatures: new LigaturesAddon({}),
              renderer: new RendererAddon(
                ele,
                () => new CanvasAddon(),
                () => new WebglAddon(false),
              ),
              rightClickAction: new RightClickActionAddon(
                (): RightClickActionAddon.Action =>
                  settings.value.rightClickAction,
              ),
              search: new SearchAddon(),
              unicode11: new Unicode11Addon(),
              vaultFileLinks: new VaultFileLinksAddon(context, () =>
                this.fileLinkLeaf(),
              ),
              webLinks: new WebLinksAddon(
                (event, uri) => openExternal(activeSelf(event), uri),
                {
                  /*
                  ref: <https://github.com/xtermjs/xterm.js/blob/fb25eb8f79fd223acef90828dc2990bb7e196a1d/addons/addon-web-links/src/WebLinksAddon.ts#L10-L21>

                  const strictUrlRegex = /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\\^<>`]*[^\s"':,.!?{}|\\\^~\[\]`()<>]/;
                  */
                  urlRegex:
                    /(https?|HTTPS?|obsidian|OBSIDIAN):[/]{2}[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>]/,
                },
              ),
            },
          ),
          { pseudoterminal, terminal, addons } = emulator,
          { disposer, renderer, search } = addons;
        this.#startSmoothResize?.(emulator);
        /*
         * What the program reports is heard only while Program status is not
         * None: until then nothing of it is on this terminal, so a report is
         * dropped and the detection query gets no answer.
         */
        // Mutable: the addon comes and goes with the feature.
        let programStatus: ProgramStatusAddon | null = null,
          // Mutable: what a program said of itself after its end is not news.
          exited = false;
        // A new terminal: what the one before it showed is not its program.
        this.#setProgramApp(null);
        this.#programFaces?.reset();
        disposer.push(
          whileTabStatusShown(settings, () => {
            const name = (status: ProgramStatusAddon.Status | null): void => {
              // The logo of the program that names itself by `app`.
              this.#setProgramApp(exited ? null : (status?.app ?? null));
              this.#programFaces?.reported(this.#programApp);
            };
            const addon = new ProgramStatusAddon({
              onChange: (status): void => {
                const presenter = this.#tabStatus;
                if (this.#programStatus !== addon || presenter === null) {
                  // A terminal that was replaced no longer speaks for the tab.
                  return;
                }
                name(status);
                const state = status?.state ?? null;
                presenter.report(state);
                if (
                  state !== null &&
                  needsAttention(state) &&
                  !presenter.unread
                ) {
                  // It arrived while the user was looking: the next one,
                  // even an identical one, is news again.
                  addon.markSeen();
                }
              },
              onPrompt: (): void => {
                if (this.#programStatus !== addon) {
                  return;
                }
                /*
                 * A shell is back: where the host does not report, the
                 * program that named itself has ended, though its Done
                 * stays. Where it reports, a suspended job keeps its name,
                 * and under ssh or a container the tracker drops the name
                 * itself after a short wait; this keeps it until then.
                 */
                if (this.#programFaces?.prompted() ?? true) {
                  this.#setProgramApp(null);
                }
              },
              onRepeat: (status): void => {
                if (this.#programStatus !== addon || this.#tabStatus === null) {
                  return;
                }
                // The program said the same again: still its name, perhaps
                // under another group now. Not news for the tab's status.
                name(status);
              },
              onReport: (): void => {
                if (this.#programStatus !== addon) {
                  return;
                }
                // The program spoke under the group in front now; the frame
                // that announces it in `onChange` or `onRepeat` may come
                // after the host's next line.
                this.#programFaces?.heard();
              },
            });
            terminal.loadAddon(addon);
            // What waits for a frame of a window must not be lost with it.
            const unfollow = ele.onWindowMigrated(() => {
              addon.windowMigrated();
            });
            programStatus = addon;
            // The newest terminal of the view speaks for its tab from here
            // on, and what the one before it reported is not its status.
            this.#programStatus = addon;
            this.#tabStatus?.report(null);
            this.#setProgramApp(null);
            this.#programFaces?.reported(null);
            return (): void => {
              unfollow();
              addon.dispose();
              programStatus = null;
              if (this.#programStatus === addon) {
                this.#programStatus = null;
                this.#tabStatus?.report(null);
                this.#setProgramApp(null);
                this.#programFaces?.reported(null);
              }
            };
          }),
        );
        /*
         * The program in the terminal's foreground, as the PTY host reports
         * it, only while Program icon is on and only from a terminal that was
         * started while it was (`reportForegroundProgram` at spawn). The
         * reports hold the program's argv: they go to the face of the tab and
         * nowhere else.
         */
        disposer.push(
          whileSettingsHold(
            settings,
            (value) => value.showProgramIcon,
            "Program icon on tabs",
            () => {
              // Mutable: the pseudoterminal comes later, and this may stop first.
              let stopped = false,
                off: (() => void) | null = null;
              pseudoterminal.then((pty) => {
                if (stopped) {
                  return;
                }
                off =
                  pty.onForegroundProgram?.((program) => {
                    if (!stopped && this.emulator === emulator) {
                      this.#programFaces?.detected(program);
                    }
                  }) ?? null;
              }, noop);
              return (): void => {
                stopped = true;
                off?.();
                off = null;
              };
            },
          ),
        );
        pseudoterminal
          .then(async (pty0) => ({
            code: await pty0.onExit,
            // Only ConPTY's shell promise records authenticated readiness.
            // Wait for its cleanup to settle before classifying the exit.
            startupFailure:
              pty0.win32Backend === "conpty"
                ? await pty0.shell?.then(
                    () => null,
                    (error: unknown) =>
                      error instanceof ConPtyControlError && error.noticeShown
                        ? "notified"
                        : "unnotified",
                  )
                : null,
          }))
          .then(
            ({ code, startupFailure }) => {
              // The program is gone: it is no longer working or waiting.
              exited = true;
              programStatus?.processExited();
              if (this.emulator === emulator) {
                // Nor is its logo the tab's.
                this.#setProgramApp(null);
                this.#programFaces?.reset();
              }
              // Closing or replacing the view intentionally kills its old PTY.
              // ConPTY owns failures it already announced during startup.
              if (this.emulator !== emulator || startupFailure === "notified") {
                return;
              }
              notice2(
                () => {
                  const key =
                    startupFailure === "unnotified"
                      ? (win32ExitCodeKey(code) ?? "notices.terminal-exited")
                      : "notices.terminal-exited";
                  return i18n.t(key, {
                    code,
                    executable:
                      profile.type === "integrated" ? profile.executable : "",
                    interpolation: { escapeValue: false },
                  });
                },
                (profile.type === "invalid"
                  ? DEFAULT_SUCCESS_EXIT_CODES
                  : profile.successExitCodes
                ).includes(code.toString())
                  ? settings.value.noticeTimeout
                  : settings.value.errorNoticeTimeout,
                context,
              );
            },
            (error: unknown) => {
              if (
                this.emulator !== emulator &&
                error instanceof ConPtyControlError &&
                error.reason === "aborted"
              ) {
                return;
              }
              printError(
                anyToError(error),
                () => i18n.t("errors.error-spawning-terminal"),
                context,
              );
            },
          );
        terminal.unicode.activeVersion = "11";
        terminal.onTitleChange((title) => {
          this.rawTitle = title;
        });

        disposer.push(
          settings.onMutate(
            (s) => {
              const { profileSourceId } = this.state;
              const liveProfile =
                profileSourceId !== null ? s.profiles[profileSourceId] : null;
              return {
                globalOptions: s.terminalOptions,
                profileOptions: liveProfileOptions(s),
                followTheme: liveProfile
                  ? liveProfile.type === "invalid" || liveProfile.followTheme
                  : null,
              };
            },
            (cur, prev) => {
              if (
                cur.globalOptions !== prev.globalOptions ||
                cur.profileOptions !== prev.profileOptions
              ) {
                // When computing the merged options we want to see what
                // xterm actually normalises the object to.  To do that we
                // create short-lived Terminal instances with the merged
                // settings, read back their `.options`, then dispose them
                // immediately in a finally block so there's no residual
                // DOM state.
                const createMergedWith = (
                  profileOpts: Settings.Profile.TerminalOptions,
                  globalOpts: Settings.Profile.TerminalOptions,
                ): ITerminalOptions => {
                  const merged = mergeTerminalOptions(
                    profileOpts,
                    globalOpts,
                    terminalBackendOptions,
                  );
                  const tmp = new Terminal(merged);
                  try {
                    return tmp.options;
                  } finally {
                    tmp.dispose();
                  }
                };

                const prevProfileOpts =
                  prev.profileOptions ?? profileTerminalOptions;
                const curProfileOpts =
                  cur.profileOptions ?? profileTerminalOptions;
                const prevMerged = createMergedWith(
                  prevProfileOpts,
                  prev.globalOptions,
                );
                const curMerged = createMergedWith(
                  curProfileOpts,
                  cur.globalOptions,
                );

                // Only patch the terminal when something actually changed at
                // the *first* level of the merged settings object.  The helper
                // will perform a deep equality check per-key and update/delete
                // values accordingly.
                applyTerminalOptionDiffShallow(terminal, prevMerged, curMerged);
              }
              if (
                cur.followTheme !== prev.followTheme ||
                cur.globalOptions !== prev.globalOptions ||
                cur.profileOptions !== prev.profileOptions
              ) {
                emulator.addons.followTheme.refresh(true);
              }
            },
          ),
        );
        disposer.push(
          settings.onMutate(
            (settings0) => settings0.preferredRenderer,
            (cur) => {
              renderer.use(cur);
            },
          ),
        );
        renderer.use(settings.value.preferredRenderer);
        search.onDidChangeResults((results0) => {
          const find = this.find;
          if (this.emulator !== emulator || !find) return;
          const { resultIndex, resultCount } = results0,
            results =
              resultIndex === -1 && resultCount > 0
                ? i18n.t("components.find.too-many-results", {
                    interpolation: { escapeValue: false },
                    limit: resultCount - 1,
                  })
                : i18n.t("components.find.results", {
                    interpolation: { escapeValue: false },
                    replace: {
                      count: resultCount,
                      index: resultIndex + 1,
                    },
                  });
          find[1].results = results;
        });

        this.emulator = emulator;
        emulator.resize().catch(warn);
        onResize(ele, (ent) => {
          const shown = ent.contentBoxSize.some(
            (size) => size.blockSize > 0 && size.inlineSize > 0,
          );
          renderer.setVisible(shown);
          if (shown) emulator.resize(false).catch(warn);
        });
        if (focus) {
          terminal.focus();
        }
      })().catch((error: unknown) => {
        activeSelf(ele).console.error(error);
      });
    });
  }
}

function stopFindSearch(search: SearchAddon | undefined): void {
  if (!search) return;
  // SearchAddon 0.16 leaves its pending refresh timer running after clearing
  // the cached term. That callback would search for undefined and clear the
  // selection. Cancel it too while this private timer is available.
  const timeout =
    "_highlightTimeout" in search ? search._highlightTimeout : null;
  if (
    timeout !== null &&
    typeof timeout === "object" &&
    "clear" in timeout &&
    typeof timeout.clear === "function"
  ) {
    Reflect.apply(timeout.clear, timeout, []);
  }
  search.clearDecorations();
}

function restoresHistory(profile: Settings.Profile): boolean {
  return profile.type !== "invalid" && profile.restoreHistory;
}

/**
 * What a terminal of the profile is called before the program names it or the
 * user renames it: the profile's name, else the base name of its program when
 * it has a program setting, even an empty one, else its type.
 */
function profileTitle(
  context: TerminalPlugin,
  profile: Settings.Profile,
): string {
  const { name, type } = profile;
  if (typeof name === "string" && name) {
    return name;
  }
  if ("executable" in profile) {
    const { executable } = profile;
    if (typeof executable === "string") {
      return basename(executable, extname(executable));
    }
  }
  return context.language.value.t("components.terminal.name.profile-type", {
    interpolation: { escapeValue: false },
    type,
  });
}

/**
 * Whether the profile's program opens in its own window, outside Obsidian. A
 * type that the plugin does not know does not: it reaches the tab, whose fix
 * turns it into an invalid profile, as before.
 */
function opensOutside(profile: Settings.Profile): boolean {
  return (
    Object.hasOwn(PROFILE_PROPERTIES, profile.type) &&
    !PROFILE_PROPERTIES[profile.type].integratable
  );
}

/**
 * Starts the program of a profile that opens in its own window, after a
 * notice that names it. A failed start is reported; the promise never
 * rejects, and it settles once the program has started.
 */
async function openOutside(
  context: TerminalPlugin,
  profile: Settings.Profile,
  cwd: string | null,
  title: string,
): Promise<void> {
  const {
    language: { value: i18n },
    settings,
  } = context;
  notice2(
    () =>
      i18n.t("notices.spawning-terminal", {
        interpolation: { escapeValue: false },
        title,
      }),
    settings.value.noticeTimeout,
    context,
  );
  try {
    await openProfile(context, profile, { cwd: cwd ?? void 0 });
  } catch (error) {
    printError(
      anyToError(error),
      () => i18n.t("errors.error-spawning-terminal"),
      context,
    );
  }
}

export namespace TerminalView {
  export const EMULATOR = XtermTerminalEmulator<Addons>;
  export type EMULATOR = XtermTerminalEmulator<Addons>;
  export interface Addons {
    readonly altScreenExit: AltScreenExitAddon;
    readonly customKeyEventHandler: CustomKeyEventHandlerAddon;
    readonly disposer: DisposerAddon;
    readonly dragAndDrop: DragAndDropAddon;
    readonly followTheme: FollowThemeAddon;
    readonly ligatures: LigaturesAddon;
    readonly renderer: RendererAddon;
    readonly rightClickAction: RightClickActionAddon;
    readonly search: SearchAddon;
    readonly synchronizedOutputScroll: SynchronizedOutputScrollAddon;
    readonly unicode11: Unicode11Addon;
    readonly vaultFileLinks: VaultFileLinksAddon;
    readonly webLinks: WebLinksAddon;
  }
  export interface State {
    readonly profile: Settings.Profile;
    readonly profileSourceId: string | null;
    readonly cwd: string | null;
    readonly serial: XtermTerminalEmulator.State | null;
    readonly focus: boolean;
    readonly userTitle: string;
  }
  export namespace State {
    export const DEFAULT: State = deepFreeze({
      cwd: null,
      focus: false,
      profile: Settings.Profile.DEFAULTS.invalid,
      profileSourceId: null,
      serial: null,
      userTitle: "",
    });
    export function fix(self0: unknown): Fixed<State> {
      const unc = launderUnchecked<State>(self0);
      return markFixed(self0, {
        cwd: fixTyped(DEFAULT, unc, "cwd", ["string", "null"]),
        focus: fixTyped(DEFAULT, unc, "focus", ["boolean"]),
        profile: Settings.Profile.fix(unc.profile).value,
        profileSourceId: fixTyped(DEFAULT, unc, "profileSourceId", [
          "string",
          "null",
        ]),
        serial:
          unc.serial === null
            ? null
            : XtermTerminalEmulator.State.fix(unc.serial).value,
        userTitle: fixTyped(DEFAULT, unc, "userTitle", ["string"]),
      });
    }
  }
  export function getLeaf(
    context: TerminalPlugin,
    leaf?: WorkspaceLeaf,
  ): WorkspaceLeaf {
    const {
        app: {
          workspace,
          workspace: { leftSplit, rightSplit },
        },
        settings,
      } = context,
      newLeaf = ((): WorkspaceLeaf => {
        if (settings.value.createInstanceNearExistingOnes) {
          const existingLeaves = workspace.getLeavesOfType(
              TerminalView.type.namespaced(context),
            ),
            existingLeaf =
              leaf ??
              existingLeaves.reduce<WorkspaceLeaf | undefined>(
                (latest, candidate) =>
                  terminalUseOf(candidate) > terminalUseOf(latest)
                    ? candidate
                    : latest,
                void 0,
              );
          if (existingLeaf) {
            const root = existingLeaf.getRoot();
            if (root === leftSplit) {
              const ret = workspace.getLeftLeaf(false);
              if (ret !== null) return ret;
            }
            if (root === rightSplit) {
              const ret = workspace.getRightLeaf(false);
              if (ret !== null) return ret;
            }
            workspace.setActiveLeaf(existingLeaf);
            return workspace.getLeaf("tab");
          }
        }
        switch (settings.value.newInstanceBehavior) {
          case "replaceTab":
            return workspace.getLeaf();
          case "newTab":
            return workspace.getLeaf("tab");
          case "newLeftTab":
            return workspace.getLeftLeaf(false) ?? workspace.getLeaf("tab");
          case "newLeftSplit":
            return (
              workspace.getLeftLeaf(true) ??
              workspace.getLeaf("split", "horizontal")
            );
          case "newRightTab":
            return workspace.getRightLeaf(false) ?? workspace.getLeaf("tab");
          case "newRightSplit":
            return (
              workspace.getRightLeaf(true) ??
              workspace.getLeaf("split", "horizontal")
            );
          case "newHorizontalSplit":
            return workspace.getLeaf("split", "horizontal");
          case "newVerticalSplit":
            return workspace.getLeaf("split", "vertical");
          case "newWindow":
            return workspace.getLeaf("window");
          // No default
        }
      })();
    newLeaf.setPinned(settings.value.pinNewInstance);
    return newLeaf;
  }
  export async function spawn(
    context: TerminalPlugin,
    state: State,
    leaf?: WorkspaceLeaf,
    type: string = TerminalView.type.namespaced(context),
  ): Promise<void> {
    const { profile } = state;
    if (!leaf && opensOutside(profile)) {
      // A program that opens in its own window needs no tab. Making one and
      // closing it again would change the shown tab and the active leaf.
      await openOutside(
        context,
        profile,
        state.cwd,
        state.userTitle || profileTitle(context, profile),
      );
      return;
    }
    const { focus } = state,
      {
        app: { workspace },
      } = context,
      target = leaf ?? getLeaf(context);
    await target.setViewState({
      state: newCollaborativeState(
        context,
        new Map([[TerminalView.type, state]]),
      ),
      type,
    });
    const { view } = target;
    // An external profile detaches the leaf while its state is set, so there is nothing to reveal.
    if (
      !(view instanceof TerminalView) ||
      !workspace.getLeavesOfType(type).includes(target)
    ) {
      return;
    }
    await revealLeafWithoutFlash(workspace, target);
    recordTerminalUse(view);
    if (focus) {
      workspace.setActiveLeaf(target, { focus: true });
    } else {
      const activeView = workspace.getActiveViewOfType(View);
      // The reveal hid the active leaf's tab, so the shown terminal becomes the active leaf.
      if (
        activeView !== null &&
        activeView.leaf.parent === target.parent &&
        activeView.containerEl.offsetParent === null
      ) {
        workspace.setActiveLeaf(target);
      }
    }
  }
}
