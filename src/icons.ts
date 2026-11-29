import {
  UnnamespacedID,
  addIcon,
  registerIcon,
} from "@polyipseity/obsidian-plugin-library";
import { siLinux, siMacos } from "simple-icons";
import type { TerminalPlugin } from "./main.js";
import type { Settings } from "./settings-data.js";
import type { TabFaceName } from "./terminal/tab-faces.js";
import { isTabStatusShown } from "./terminal/tab-status.js";
import { composeTabIcon, composeTileIcon } from "./terminal/tab-icons.js";
import { composeProgramIcon } from "./terminal/tab-program-icons.js";

/**
 * The registered id of the tab icon with a raised border and the status
 * marks: `terminal:tab-bezel`. Saved layouts name it.
 */
export function bezelIconId(context: TerminalPlugin): string {
  return new UnnamespacedID("tab-bezel").namespaced(context);
}

/**
 * The registered id of the rounded square without marks, the ribbon's icon
 * and a terminal tab's under Program status None: `terminal:tab-tile`.
 * Layouts saved by earlier builds name it too.
 */
export function tileIconId(context: TerminalPlugin): string {
  return new UnnamespacedID("tab-tile").namespaced(context);
}

/**
 * The registered id of a terminal tab's icon under a Program status: the
 * rounded square under None, the one with a raised border, which carries
 * the marks, under Still and Animated.
 */
export function tabIconId(
  context: TerminalPlugin,
  settings: Pick<Settings, "tabStatus">,
): string {
  return isTabStatusShown(settings)
    ? bezelIconId(context)
    : tileIconId(context);
}

/**
 * The registered id of a program's tab icon, its logo on a tile with the
 * marks: `terminal:tab-app-claude`. It is registered only while a tab shows
 * it (`ensureProgramIcon`).
 */
export function programIconId(
  context: TerminalPlugin,
  face: TabFaceName,
): string {
  return new UnnamespacedID(`tab-app-${face}`).namespaced(context);
}

/**
 * The program icons registered for each plugin, by face: what removes each,
 * or `null` for one whose registration failed, which is not tried again
 * until the icons are removed.
 */
const PROGRAM_ICONS = new WeakMap<
  TerminalPlugin,
  Map<TabFaceName, (() => void) | null>
>();

/**
 * The plugins whose unload removed their program icons. Obsidian still asks
 * a view of an unloading plugin for its icon (`unregisterView` saves the
 * layout), after that cleanup ran: such a plugin gets the fallback, and
 * nothing is registered that no one would remove.
 */
const UNLOADED = new WeakSet<TerminalPlugin>();

/**
 * Registers a program's tab icon the first time a tab asks for it, before
 * Obsidian draws it, and gives its id. The logo is in the plugin (a data
 * URI), so this waits for nothing.
 *
 * @param context the plugin; it removes the icons as it unloads
 * @param face the program
 * @param fallback the id to draw instead if the icon cannot be registered,
 *   or once the plugin has unloaded: the terminal's own, so a tab is never
 *   left without an icon
 * @returns the program icon's id, or `fallback`
 */
export function ensureProgramIcon(
  context: TerminalPlugin,
  face: TabFaceName,
  fallback: string,
): string {
  if (UNLOADED.has(context)) {
    return fallback;
  }
  let registered = PROGRAM_ICONS.get(context);
  if (registered === undefined) {
    registered = new Map();
    PROGRAM_ICONS.set(context, registered);
    // Once per plugin: an off and on again of the setting keeps the map.
    context.register(() => {
      UNLOADED.add(context);
      removeProgramIcons(context);
    });
  }
  const known = registered.get(face);
  if (known !== undefined) {
    return known === null ? fallback : programIconId(context, face);
  }
  const id = programIconId(context, face);
  try {
    registered.set(face, addIcon(id, composeProgramIcon(face)));
    return id;
  } catch (error) {
    registered.set(face, null);
    self.console.error(error);
    return fallback;
  }
}

/**
 * Removes every program icon registered for the plugin. Tabs that show one
 * keep their drawing until Obsidian draws them again; the next one to ask
 * for an icon registers it again.
 *
 * @param context the plugin
 */
export function removeProgramIcons(context: TerminalPlugin): void {
  const registered = PROGRAM_ICONS.get(context);
  if (registered === undefined) return;
  const removers = [...registered.values()];
  registered.clear();
  for (const remove of removers) {
    remove?.();
  }
}

export function loadIcons(context: TerminalPlugin): void {
  for (const [key, value] of Object.entries({
    linux: siLinux,
    macos: siMacos,
  })) {
    registerIcon(
      context,
      new UnnamespacedID(key).namespaced(context),
      value.svg,
    );
  }
  registerIcon(context, bezelIconId(context), composeTabIcon());
  registerIcon(context, tileIconId(context), composeTileIcon());
}
