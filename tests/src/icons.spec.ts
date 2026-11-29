/**
 * Unit tests for `src/icons.ts`: icon ids and what gets registered at load.
 */
import {
  type MockInstance,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  bezelIconId,
  ensureProgramIcon,
  loadIcons,
  programIconId,
  removeProgramIcons,
  tabIconId,
  tileIconId,
} from "../../src/icons.js";
import type { TerminalPlugin } from "../../src/main.js";
import { Settings } from "../../src/settings-data.js";
import { TAB_FACES } from "../../src/terminal/tab-faces.js";
import {
  composeTabIcon,
  composeTileIcon,
} from "../../src/terminal/tab-icons.js";
import { composeProgramIcon } from "../../src/terminal/tab-program-icons.js";
import { addIcon, registerIcon } from "@polyipseity/obsidian-plugin-library";

vi.mock("@polyipseity/obsidian-plugin-library", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@polyipseity/obsidian-plugin-library")
  >()),
  addIcon: vi.fn(() => vi.fn()),
  registerIcon: vi.fn(),
}));

// `UnnamespacedID.namespaced` reads only the manifest id; a whole plugin is
// not needed to name an icon, so the context is a stand-in (as in other specs).
const context = { id: "terminal" } as unknown as TerminalPlugin;

describe("bezelIconId", () => {
  it("keeps the id that saved layouts name: terminal:tab-bezel", () => {
    expect(bezelIconId(context)).toBe("terminal:tab-bezel");
  });
});

describe("tileIconId", () => {
  it("names the rounded square terminal:tab-tile, as earlier builds saved it", () => {
    expect(tileIconId(context)).toBe("terminal:tab-tile");
    expect(tileIconId(context)).not.toBe(bezelIconId(context));
  });
});

describe("tabIconId", () => {
  it.each([
    ["none", "terminal:tab-tile"],
    ["still", "terminal:tab-bezel"],
    ["animated", "terminal:tab-bezel"],
  ] as const)(
    "is the icon a terminal tab shows under %s: %s",
    (tabStatus, id) => {
      expect(tabIconId(context, { tabStatus })).toBe(id);
    },
  );

  it("covers every Program status", () => {
    expect(
      Settings.TAB_STATUSES.map((tabStatus) =>
        tabIconId(context, { tabStatus }),
      ),
    ).toEqual([
      tileIconId(context),
      bezelIconId(context),
      bezelIconId(context),
    ]);
  });
});

describe("loadIcons", () => {
  beforeEach(() => {
    vi.mocked(registerIcon).mockClear();
  });

  it("registers the tab icon and the tile icon, with the composed content", () => {
    loadIcons(context);
    expect(registerIcon).toHaveBeenCalledWith(
      context,
      "terminal:tab-bezel",
      composeTabIcon(),
    );
    expect(registerIcon).toHaveBeenCalledWith(
      context,
      "terminal:tab-tile",
      composeTileIcon(),
    );
  });

  it("registers exactly these and the platform icons", () => {
    loadIcons(context);
    const ids = vi.mocked(registerIcon).mock.calls.map((call) => call[1]);
    expect(ids).toEqual([
      "terminal:linux",
      "terminal:macos",
      "terminal:tab-bezel",
      "terminal:tab-tile",
    ]);
    // One drawing for the ribbon and for a tab under None.
    expect(ids).not.toContain("terminal:ribbon");
  });
});

describe("programIconId", () => {
  it("names a program's icon after its logo: terminal:tab-app-claude", () => {
    expect(programIconId(context, "claude")).toBe("terminal:tab-app-claude");
    expect(programIconId(context, "openai")).toBe("terminal:tab-app-openai");
  });

  it("gives every logo an id of its own, none of them the terminal's", () => {
    const all = new Set(
      Object.keys(TAB_FACES)
        .filter((face): face is keyof typeof TAB_FACES => face in TAB_FACES)
        .map((face) => programIconId(context, face)),
    );
    expect(all.size).toBe(58);
    expect(all.has(bezelIconId(context))).toBe(false);
    expect(all.has(tileIconId(context))).toBe(false);
  });
});

describe("ensureProgramIcon and removeProgramIcons", () => {
  const FALLBACK = "terminal:tab-bezel";
  /** A plugin of its own for each test: the registry is kept per plugin. */
  function plugin() {
    const unloads: (() => void)[] = [],
      register = vi.fn((callback: () => void) => {
        unloads.push(callback);
      });
    return {
      context: { id: "terminal", register } as unknown as TerminalPlugin,
      register,
      unload: (): void => {
        for (const callback of unloads.splice(0)) callback();
      },
    };
  }
  /** What `addIcon` returned for each call: the removers. */
  const removers = (): readonly MockInstance[] =>
    vi
      .mocked(addIcon)
      .mock.results.flatMap((result) =>
        result.type === "return" && vi.isMockFunction(result.value)
          ? [result.value]
          : [],
      );

  beforeEach(() => {
    vi.mocked(addIcon).mockClear();
    vi.mocked(registerIcon).mockClear();
  });

  it("registers a logo's icon once, however often it is asked, and gives its id in the same tick", () => {
    const { context } = plugin();
    for (let time = 0; time < 5; time++) {
      const id = ensureProgramIcon(context, "claude", FALLBACK);
      expect(typeof id).toBe("string");
      expect(id).toBe("terminal:tab-app-claude");
    }
    expect(addIcon).toHaveBeenCalledExactlyOnceWith(
      "terminal:tab-app-claude",
      composeProgramIcon("claude"),
    );
    expect(registerIcon).not.toHaveBeenCalled();
  });

  it("registers each logo on its own, only when it is asked for", () => {
    const { context } = plugin();
    ensureProgramIcon(context, "claude", FALLBACK);
    ensureProgramIcon(context, "lazygit", FALLBACK);
    ensureProgramIcon(context, "claude", FALLBACK);
    expect(vi.mocked(addIcon).mock.calls.map(([id]) => id)).toEqual([
      "terminal:tab-app-claude",
      "terminal:tab-app-lazygit",
    ]);
  });

  it("gives the fallback when the icon cannot be registered, and does not try again until the icons are removed", () => {
    const { context } = plugin(),
      error = vi.spyOn(self.console, "error").mockImplementation(() => {});
    vi.mocked(addIcon).mockImplementationOnce(() => {
      throw new TypeError("not XML");
    });
    expect(ensureProgramIcon(context, "amp", FALLBACK)).toBe(FALLBACK);
    expect(ensureProgramIcon(context, "amp", FALLBACK)).toBe(FALLBACK);
    expect(addIcon).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
    removeProgramIcons(context);
    expect(ensureProgramIcon(context, "amp", FALLBACK)).toBe(
      "terminal:tab-app-amp",
    );
    expect(addIcon).toHaveBeenCalledTimes(2);
  });

  it("removes every icon once, and registers again when asked again", () => {
    const { context } = plugin();
    ensureProgramIcon(context, "claude", FALLBACK);
    ensureProgramIcon(context, "node", FALLBACK);
    removeProgramIcons(context);
    for (const remove of removers()) {
      expect(remove).toHaveBeenCalledOnce();
    }
    removeProgramIcons(context);
    for (const remove of removers()) {
      expect(remove).toHaveBeenCalledOnce();
    }
    ensureProgramIcon(context, "claude", FALLBACK);
    expect(addIcon).toHaveBeenCalledTimes(3);
  });

  it("removes them as the plugin unloads, with one callback however often they were removed before", () => {
    const { context, register, unload } = plugin();
    ensureProgramIcon(context, "claude", FALLBACK);
    removeProgramIcons(context);
    ensureProgramIcon(context, "claude", FALLBACK);
    ensureProgramIcon(context, "python", FALLBACK);
    expect(register).toHaveBeenCalledOnce();
    unload();
    for (const remove of removers()) {
      expect(remove).toHaveBeenCalledOnce();
    }
  });

  it("gives the fallback and registers nothing after the plugin's unload ran, last registered first", () => {
    const unloads: (() => void)[] = [],
      context = {
        id: "terminal",
        register: vi.fn((callback: () => void) => {
          unloads.push(callback);
        }),
      } as unknown as TerminalPlugin,
      // Obsidian unregisters the view first in what it registered: it runs last.
      view = vi.fn(() => ensureProgramIcon(context, "claude", FALLBACK));
    unloads.push(() => {
      // `unregisterView` saves the layout: the view's icon is asked again.
      view();
    });
    expect(view()).toBe("terminal:tab-app-claude");
    expect(addIcon).toHaveBeenCalledOnce();

    // Obsidian's `Component.unload`: the last callback registered runs first.
    while (unloads.length > 0) unloads.pop()?.();

    expect(removers()[0]).toHaveBeenCalledOnce();
    expect(view).toHaveLastReturnedWith(FALLBACK);
    expect(ensureProgramIcon(context, "lazygit", FALLBACK)).toBe(FALLBACK);
    expect(addIcon).toHaveBeenCalledOnce();
    expect(unloads).toHaveLength(0);
  });

  it("registers again after Program icon went off and on, before the unload", () => {
    const { context, register } = plugin();
    ensureProgramIcon(context, "claude", FALLBACK);
    // Program icon off: the view removes the icons; on again: a tab asks.
    removeProgramIcons(context);
    expect(ensureProgramIcon(context, "claude", FALLBACK)).toBe(
      "terminal:tab-app-claude",
    );
    expect(addIcon).toHaveBeenCalledTimes(2);
    expect(register).toHaveBeenCalledOnce();
  });

  it("does nothing for a plugin that registered none", () => {
    const { context, register } = plugin();
    removeProgramIcons(context);
    expect(register).not.toHaveBeenCalled();
    expect(addIcon).not.toHaveBeenCalled();
  });

  it("keeps the icons of two plugins apart", () => {
    const first = plugin(),
      second = plugin();
    ensureProgramIcon(first.context, "claude", FALLBACK);
    ensureProgramIcon(second.context, "claude", FALLBACK);
    expect(addIcon).toHaveBeenCalledTimes(2);
    removeProgramIcons(first.context);
    const [one, two] = removers();
    expect(one).toHaveBeenCalledOnce();
    expect(two).not.toHaveBeenCalled();
  });

  it("leaves loadIcons as it was: it registers no program icon", () => {
    loadIcons(context);
    expect(addIcon).not.toHaveBeenCalled();
    expect(vi.mocked(registerIcon).mock.calls).toHaveLength(4);
  });
});
