/**
 * Unit tests for `src/terminal/tab-program-icons.ts`: a program's logo on
 * the tile of a program's logo, with the marks, as it is registered for a
 * tab. What the stylesheet does with it is asked in `tab-icons.spec.ts`;
 * here, what the icon is made of, and the one rule of `tab-status.css` that
 * is about a logo.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addIcon } from "@polyipseity/obsidian-plugin-library";
import { describe, expect, it } from "vitest";
import {
  TAB_FACES,
  type TabFaceName,
} from "../../../src/terminal/tab-faces.js";
import {
  TAB_ICON_TILE_BOX,
  TAB_ICON_WRAPPER_ATTRIBUTES,
  composeTabIcon,
  tabIconMarks,
  tabIconNumber,
} from "../../../src/terminal/tab-icons.js";
import {
  PROGRAM_ICON_FACE_CLASSES,
  PROGRAM_ICON_FACE_MEASURED_ON,
  PROGRAM_ICON_FACE_SCALE,
  PROGRAM_ICON_ROOT_CLASS,
  composeProgramIcon,
  programIconFaceBox,
  programIconFaceCorner,
} from "../../../src/terminal/tab-program-icons.js";
import {
  TAB_PROGRAM_TILE,
  TAB_SKINS,
} from "../../../src/terminal/tab-skins.js";

const FACES = Object.keys(TAB_FACES).filter(
    (name): name is TabFaceName => name in TAB_FACES,
  ),
  css = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../../../src/terminal/tab-status.css",
    ),
    "utf8",
  )
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/\s+/gu, " "),
  /** Every rule of the stylesheet: its selectors and what it declares, each as one line. */
  rules = [...css.matchAll(/(?<selectors>[^{}]+)\{(?<body>[^{}]*)\}/gu)].map(
    (match) => ({
      body: (match.groups?.["body"] ?? "").trim(),
      selectors: (match.groups?.["selectors"] ?? "").trim(),
    }),
  ),
  border = TAB_PROGRAM_TILE.border * TAB_ICON_TILE_BOX.size,
  middle = {
    x: TAB_ICON_TILE_BOX.x + TAB_ICON_TILE_BOX.size / 2,
    y: TAB_ICON_TILE_BOX.y + TAB_ICON_TILE_BOX.size / 2,
  };

/** The class the stylesheet addresses an image by: the last of those it is given. */
const FACE = {
  contain: PROGRAM_ICON_FACE_CLASSES.contain.split(" ").at(-1) ?? "",
  cover: PROGRAM_ICON_FACE_CLASSES.cover.split(" ").at(-1) ?? "",
};

const XML_TAG =
  /<(?<close>\/)?(?<tag>[A-Za-z][\w.-]*)(?<attributes>(?:\s+[\w:.-]+="[^"<&]*")*)\s*(?<empty>\/)?>/uy;

/**
 * The elements of markup read as strict XML, outermost first: one root,
 * every element closed by its own name, attributes in double quotes, no
 * `&`, no text. Anything else throws.
 */
function readXml(source: string): readonly {
  readonly tag: string;
  readonly attributes: string;
}[] {
  const found: { readonly tag: string; readonly attributes: string }[] = [],
    open: string[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    XML_TAG.lastIndex = cursor;
    const groups = XML_TAG.exec(source)?.groups;
    if (!groups) throw new Error(`no tag at ${String(cursor)}`);
    cursor = XML_TAG.lastIndex;
    const tag = groups["tag"] ?? "";
    if (groups["close"] !== undefined) {
      if (open.pop() !== tag) throw new Error(`</${tag}> closes nothing`);
      continue;
    }
    if (open.length === 0 && found.length > 0) throw new Error("two roots");
    found.push({ attributes: groups["attributes"] ?? "", tag });
    if (groups["empty"] === undefined) open.push(tag);
  }
  if (open.length > 0) throw new Error(`<${open.join(">, <")}> not closed`);
  return found;
}

/** The numbers of a tag's attributes, by name. */
function numbers(tag: string): Readonly<Record<string, number>> {
  return Object.fromEntries(
    [...tag.matchAll(/\s(?<name>[a-z]+)="(?<value>-?[\d.]+)"/gu)].map(
      (match) => [
        match.groups?.["name"] ?? "",
        Number(match.groups?.["value"]),
      ],
    ),
  );
}

/** The logo's image tag in an icon. */
function logoOf(icon: string): string {
  return /<image class="tts-face [^>]*\/>/u.exec(icon)?.[0] ?? "";
}

describe("composeProgramIcon", () => {
  it("draws all 58 logos", () => {
    expect(FACES).toHaveLength(58);
  });

  it.each(FACES)("%s can be read as strict XML", (name) => {
    expect(() => readXml(composeProgramIcon(name))).not.toThrow();
  });

  it.each(FACES)(
    "%s names no id and points at none, and has no `&` for the library's XML reader",
    (name) => {
      const icon = composeProgramIcon(name);
      for (const banned of ["id=", "<defs", "<use", "url(#", "&"]) {
        expect(icon, banned).not.toContain(banned);
      }
    },
  );

  it.each(FACES)(
    "%s is registered by the library's reader as it is",
    (name) => {
      // The library parses the content as XML and throws on an error.
      expect(() => {
        addIcon(`terminal:test-${name}`, composeProgramIcon(name))();
      }).not.toThrow();
    },
  );

  it.each(FACES)(
    "%s is the tile's shadow and two images, then the logo, then the marks",
    (name) => {
      const icon = composeProgramIcon(name),
        elements = readXml(icon),
        classes = elements.map(
          ({ attributes }) =>
            /class="(?<c>[^"]*)"/u.exec(attributes)?.groups?.["c"],
        );
      expect(
        icon.startsWith(
          `<g class="${PROGRAM_ICON_ROOT_CLASS}" ${TAB_ICON_WRAPPER_ATTRIBUTES}>`,
        ),
      ).toBe(true);
      expect(PROGRAM_ICON_ROOT_CLASS).toBe("tts tts-set-face");
      expect(classes.slice(0, 3)).toEqual([
        PROGRAM_ICON_ROOT_CLASS,
        "tts-t",
        "tts-skin-drop",
      ]);
      const dark = icon.indexOf(`href="${TAB_PROGRAM_TILE.dark}"`),
        light = icon.indexOf(`href="${TAB_PROGRAM_TILE.light}"`),
        logo = icon.indexOf('<image class="tts-face '),
        marks = icon.indexOf(tabIconMarks());
      expect(dark).toBeGreaterThan(0);
      expect(light).toBeGreaterThan(dark);
      // Over the tile's images, inside the terminal group, so it dims with
      // the tile; under the marks, which stand over it.
      expect(logo).toBeGreaterThan(light);
      expect(marks).toBeGreaterThan(logo);
      expect(icon.slice(logo, marks)).toMatch(/^<image [^>]*\/><\/g>$/u);
      expect(icon.endsWith(`${tabIconMarks()}</g>`)).toBe(true);
      expect(
        classes.filter((each) => each?.startsWith("tts-skin ") ?? false),
      ).toEqual(["tts-skin tts-skin-dark", "tts-skin tts-skin-light"]);
      expect(icon.match(/<image class="tts-face /gu)).toHaveLength(1);
      expect(logoOf(icon)).toContain(`href="${TAB_FACES[name].href}"`);
      expect(logoOf(icon)).toContain(
        `class="${PROGRAM_ICON_FACE_CLASSES[TAB_FACES[name].fit]}"`,
      );
    },
  );

  it.each(FACES)(
    "%s has no prompt, no light on its face and nothing that paints or moves the logo",
    (name) => {
      const icon = composeProgramIcon(name),
        logo = logoOf(icon);
      expect(icon).not.toContain("tts-skin-lift");
      expect(icon).not.toContain("tts-ink");
      expect(icon).not.toContain("tts-set-bezel");
      expect(logo).not.toMatch(/\b(?:fill|stroke|transform|opacity)=/u);
    },
  );

  it("stands on the tile of a program's logo: the border and the corners of the terminal's own", () => {
    expect(TAB_PROGRAM_TILE.border).toBe(TAB_SKINS.bezel.border);
    expect(TAB_PROGRAM_TILE.radius).toBe(TAB_SKINS.bezel.radius);
    expect(TAB_PROGRAM_TILE.dark).not.toBe(TAB_SKINS.bezel.dark);
    expect(TAB_PROGRAM_TILE.light).not.toBe(TAB_SKINS.bezel.light);
    for (const href of [TAB_PROGRAM_TILE.dark, TAB_PROGRAM_TILE.light]) {
      expect(href).toMatch(/^data:image\/webp;base64,[\w+/=]+$/u);
    }
    // The terminal's own tab icon is not changed by it.
    expect(composeTabIcon()).not.toContain(TAB_PROGRAM_TILE.dark);
  });

  it("draws the tile's shadow as the terminal's tile has it", () => {
    const shadow = (icon: string): string =>
      /<g class="tts-skin-drop"[^>]*>(?:<rect [^>]*\/>)+<\/g>/u.exec(
        icon,
      )?.[0] ?? "";
    expect(shadow(composeProgramIcon("claude"))).not.toBe("");
    expect(shadow(composeProgramIcon("claude"))).toBe(shadow(composeTabIcon()));
  });

  it("gives the same icon each time", () => {
    for (const name of FACES) {
      expect(composeProgramIcon(name)).toBe(composeProgramIcon(name));
    }
  });

  it("gives every logo an icon of its own", () => {
    expect(new Set(FACES.map(composeProgramIcon)).size).toBe(FACES.length);
  });
});

describe("programIconFaceBox", () => {
  it.each(FACES.filter((name) => TAB_FACES[name].fit === "cover"))(
    "fills the face of %s, an icon with a ground of its own, up to the border",
    (name) => {
      const box = programIconFaceBox(name),
        drawn = numbers(logoOf(composeProgramIcon(name)));
      expect(box.x).toBeCloseTo(TAB_ICON_TILE_BOX.x + border, 6);
      expect(box.y).toBeCloseTo(TAB_ICON_TILE_BOX.y + border, 6);
      expect(box.size).toBeCloseTo(TAB_ICON_TILE_BOX.size - 2 * border, 6);
      expect(drawn["x"]).toBeCloseTo(box.x, 2);
      expect(drawn["width"]).toBeCloseTo(box.size, 2);
      expect(drawn["height"]).toBe(drawn["width"]);
    },
  );

  it.each(FACES.filter((name) => TAB_FACES[name].fit === "contain"))(
    "stands %s, a mark, around the middle of the tile, as wide as its size brought to this tile's face",
    (name) => {
      const face = TAB_FACES[name],
        box = programIconFaceBox(name),
        drawn = numbers(logoOf(composeProgramIcon(name)));
      expect(
        Math.abs(
          box.size -
            (face.fit === "contain"
              ? face.size * PROGRAM_ICON_FACE_SCALE
              : NaN),
        ),
      ).toBeLessThanOrEqual(0.0101);
      // To a fiftieth of a unit, so that it stands exactly around the middle.
      expect(Math.round(box.size * 100) % 2).toBe(0);
      expect(box.x + box.size / 2).toBeCloseTo(middle.x, 6);
      expect(box.y + box.size / 2).toBeCloseTo(middle.y, 6);
      // Inside the face, clear of the border.
      expect(box.size).toBeLessThan(TAB_ICON_TILE_BOX.size - 2 * border);
      expect(drawn["x"]).toBeCloseTo(box.x, 2);
      expect(drawn["y"]).toBeCloseTo(box.y, 2);
      expect(drawn["width"]).toBeCloseTo(box.size, 2);
      expect(drawn["height"]).toBe(drawn["width"]);
    },
  );

  it("draws tmux, which is all straight edges, 12 units wide from 6 to 18", () => {
    const box = programIconFaceBox("tmux");
    expect(box.size).toBe(12);
    expect(box.x).toBe(6);
    expect(box.x + box.size).toBe(18);
  });
});

describe("PROGRAM_ICON_FACE_SCALE", () => {
  it("draws a mark smaller by as much as the face is narrower than the one it was fitted on", () => {
    expect(PROGRAM_ICON_FACE_MEASURED_ON).toBeCloseTo(1 - 2 * 0.056, 6);
    expect(PROGRAM_ICON_FACE_SCALE).toBeCloseTo(
      (1 - 2 * TAB_PROGRAM_TILE.border) / PROGRAM_ICON_FACE_MEASURED_ON,
      6,
    );
    expect(PROGRAM_ICON_FACE_SCALE).toBeGreaterThan(0.89);
    expect(PROGRAM_ICON_FACE_SCALE).toBeLessThan(0.91);
  });
});

describe("programIconFaceCorner", () => {
  it("is the tile's corner radius less its border, about 3.05 units", () => {
    expect(programIconFaceCorner()).toBeCloseTo(
      (TAB_PROGRAM_TILE.radius - TAB_PROGRAM_TILE.border) *
        TAB_ICON_TILE_BOX.size,
      6,
    );
    expect(tabIconNumber(programIconFaceCorner())).toBe("3.05");
    expect(programIconFaceCorner()).toBeLessThan(
      TAB_PROGRAM_TILE.radius * TAB_ICON_TILE_BOX.size,
    );
  });

  it("is what the stylesheet rounds an icon that fills the face to", () => {
    const found = rules.filter(
      (each) => each.selectors === `.tts .${FACE.cover}`,
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.body).toBe(
      `clip-path: inset(0 round ${tabIconNumber(programIconFaceCorner())}px);`,
    );
  });
});

describe("a logo in the stylesheet", () => {
  it("is addressed only by the classes the icon gives it, and by one rule", () => {
    expect(FACE).toEqual({ contain: "tts-face-mark", cover: "tts-face-icon" });
    const given = Object.values(PROGRAM_ICON_FACE_CLASSES).flatMap((classes) =>
        classes.split(" "),
      ),
      addressed = [...new Set(css.match(/\.tts-face[\w-]*/gu))];
    expect(addressed).toEqual([`.${FACE.cover}`]);
    for (const name of addressed) {
      expect(given.map((each) => `.${each}`)).toContain(name);
    }
    expect(
      rules
        .filter((each) => /\.tts-face|tts-set-face/u.test(each.selectors))
        .map((each) => each.selectors),
    ).toEqual([`.tts .${FACE.cover}`]);
    expect(css).not.toContain("--tts-face");
  });
});
