/**
 * Unit tests for `src/terminal/tab-icons.ts`, and checks of the stylesheet
 * that drives the icons, `src/terminal/tab-status.css`. The two are one
 * feature: the tab icon carries the tile and every mark, the stylesheet
 * decides what shows. The tile icon, the ribbon's and a tab's under Program
 * status None, is the terminal in lines alone, with no mark and classes of
 * its own.
 *
 * It also checks `src/terminal/tab-skins.ts`: its raster tiles exist only to
 * be drawn by `tabIconSkinned`, so they are tested where they are drawn.
 *
 * Nothing is rendered here. The icon is read as XML into a tree; the
 * stylesheet is split into rules; and a small selector matcher with the
 * cascade (specificity, then order) says what the rules declare for a part
 * of an icon on a tab in a given state. That is how the tests below ask what
 * a tab shows. happy-dom's own matcher is not used: it reads `:is()` with a
 * descendant inside wrongly (20.11.1) and knows no pseudo-elements. The
 * readers throw on whatever they do not know, so markup or a selector they
 * cannot judge fails the tests instead of passing unread.
 */
import {
  TILE_ICON_CLASSES,
  TAB_ICON_CLASSES,
  TAB_ICON_LINE_TILE,
  TAB_ICON_MARKS,
  TAB_ICON_SIZE,
  TAB_ICON_TILE_BOX,
  TAB_ICON_WRAPPER_ATTRIBUTES,
  composeTileIcon,
  composeTabIcon,
  tabIconNumber,
  tabIconSkinned,
} from "../../../src/terminal/tab-icons.js";
import {
  TAB_STATUS_ATTRIBUTES,
  TAB_STATUS_KEYFRAMES,
  TAB_STATUS_TRANSIENT_TIMEOUTS,
  type TabStatusDisplay,
  type TabStatusMotion,
} from "../../../src/terminal/tab-status.js";
import { describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import {
  composeProgramIcon,
  programIconFaceCorner,
} from "../../../src/terminal/tab-program-icons.js";
import { TAB_SKINS } from "../../../src/terminal/tab-skins.js";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const /** The at-rules of the stylesheet: what must hold of the device for their rules to apply. */
  MOTION = "@media (prefers-reduced-motion: no-preference)",
  HOVER = "@media (hover: hover)",
  /** Whether the browser can make a colour from another (relative colour, Chromium 119 and later). */
  COLOURS = "@supports (color: oklch(from red l c h))",
  /** Between the at-rules a rule sits in, from the outermost. */
  INSIDE = " / ",
  /** How far an icon beside a title is lowered: `--tts-down` on its container. */
  LOWERING = "var(--tts-drop, calc(var(--tab-font-size, 13px) * 0.06))",
  /** The same on the drawing, as a margin above that the one below takes back. */
  CARRIED_TOP = "var(--tts-down, 0px)",
  CARRIED_BOTTOM = "calc(-1 * var(--tts-down, 0px))",
  /** The prompt's colour where the browser can make it: the theme's green, its chroma multiplied in OKLCH. */
  VIVID =
    "oklch(from var(--color-green) l calc(c * var(--tts-prompt-chroma)) h)";

/**
 * What a scene writes on the elements the pointer is on, for `:hover`. The
 * selector reader reads no attribute with a colon in its name, so no rule
 * of the stylesheet can ask for this one.
 */
const POINTER = ":hover";

// ---------- The icon, read as XML ----------

/** An element of the icon, or of the page around it. */
interface Part {
  readonly tag: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly classes: ReadonlySet<string>;
  readonly children: readonly Part[];
}

/** An element with everything it lies in, outermost first. */
type Chain = readonly Part[];

function part(
  tag: string,
  attributes: ReadonlyMap<string, string>,
  children: readonly Part[],
): Part {
  return {
    attributes,
    children,
    classes: new Set(
      (attributes.get("class") ?? "").split(" ").filter(Boolean),
    ),
    tag,
  };
}

/** An element of the page: a `div` with these classes around these children. */
function box(
  classes: string,
  children: readonly Part[],
  attributes: Readonly<Record<string, string>> = {},
): Part {
  return part(
    "div",
    new Map([["class", classes], ...Object.entries(attributes)]),
    children,
  );
}

const XML_TAG =
  /<(?<close>\/)?(?<tag>[A-Za-z][\w.-]*)(?<attributes>(?:\s+[\w:.-]+="[^"<&]*")*)\s*(?<empty>\/)?>/uy;

/**
 * Reads markup as strict XML: one root, every element closed by its own
 * name, attributes in double quotes and named once, and no text. Anything
 * else throws.
 */
function readXml(source: string): Part {
  let cursor = 0;
  const tagAt = (): Readonly<Record<string, string | undefined>> => {
      XML_TAG.lastIndex = cursor;
      const groups = XML_TAG.exec(source)?.groups;
      if (!groups) {
        throw new Error(`no tag at ${String(cursor)}`);
      }
      cursor = XML_TAG.lastIndex;
      return groups;
    },
    element = (): Part => {
      const open = tagAt(),
        tag = open["tag"] ?? "",
        attributes = new Map<string, string>(),
        children: Part[] = [];
      if (open["close"] !== undefined) {
        throw new Error(`</${tag}> closes nothing`);
      }
      for (const match of (open["attributes"] ?? "").matchAll(
        /(?<name>[\w:.-]+)="(?<value>[^"]*)"/gu,
      )) {
        const name = match.groups?.["name"] ?? "";
        if (attributes.has(name)) {
          throw new Error(`<${tag}> names ${name} twice`);
        }
        attributes.set(name, match.groups?.["value"] ?? "");
      }
      if (open["empty"] === undefined) {
        while (!source.startsWith("</", cursor)) {
          children.push(element());
        }
        const close = tagAt();
        if (close["tag"] !== tag || close["attributes"] !== "") {
          throw new Error(`<${tag}> closed by </${close["tag"] ?? ""}>`);
        }
      }
      return part(tag, attributes, children);
    },
    root = element();
  if (cursor !== source.length) {
    throw new Error("more than one root");
  }
  return root;
}

/** The chain itself and that of everything inside its last element. */
function within(chain: Chain): readonly Chain[] {
  const last = chain.at(-1);
  return last
    ? [chain, ...last.children.flatMap((child) => within([...chain, child]))]
    : [];
}

/** Everything of a class at or inside the last element of a chain. */
function parts(chain: Chain, name: string): readonly Chain[] {
  return within(chain).filter((found) => found.at(-1)?.classes.has(name));
}

/** The one of a list that must hold exactly one. */
function one<T>(found: readonly T[], what: string): T {
  const [first, ...rest] = found;
  if (first === undefined || rest.length > 0) {
    throw new Error(`${String(found.length)} of ${what}, not one`);
  }
  return first;
}

/** The last element of a chain. */
function subject(chain: Chain): Part {
  return one(chain.slice(-1), "subject");
}

/** A numeric attribute; `NaN` where it is missing, so that a comparison fails. */
function number(of: Part, name: string): number {
  return Number(of.attributes.get(name) ?? Number.NaN);
}

/** The corners of a path of straight lines (`m`, `M`, `l`, `h`, `v` and their numbers). */
function corners(d: string): readonly (readonly [number, number])[] {
  const found: (readonly [number, number])[] = [];
  let at: readonly [number, number] = [0, 0];
  for (const [, command = "", rest = ""] of d.matchAll(
    /(?<command>[A-Za-z])(?<rest>[^A-Za-z]*)/gu,
  )) {
    const numbers = (rest.match(/-?\d*\.?\d+/gu) ?? []).map(Number);
    if (!/^[MmLlHhVv]$/u.test(command)) {
      throw new Error(`a command this reader does not know: ${command}`);
    }
    const step = /[Hh]/u.test(command) || /[Vv]/u.test(command) ? 1 : 2;
    for (let index = 0; index < numbers.length; index += step) {
      const first = numbers[index] ?? Number.NaN,
        second = numbers[index + 1] ?? Number.NaN,
        relative = command === command.toLowerCase();
      if (/[Hh]/u.test(command)) {
        at = [relative ? at[0] + first : first, at[1]];
      } else if (/[Vv]/u.test(command)) {
        at = [at[0], relative ? at[1] + first : first];
      } else {
        at = relative ? [at[0] + first, at[1] + second] : [first, second];
      }
      found.push(at);
    }
  }
  return found;
}

/** Where a `transform="translate(x y)"` puts an element. */
function place(of: Part): { readonly x: number; readonly y: number } {
  const found = /^translate\((?<x>-?[\d.]+) (?<y>-?[\d.]+)\)$/u.exec(
    of.attributes.get("transform") ?? "",
  )?.groups;
  return { x: Number(found?.["x"]), y: Number(found?.["y"]) };
}

const TAB_ICON = readXml(composeTabIcon()),
  TILE_ICON = readXml(composeTileIcon()),
  /** Both icons, by what they are. */
  ICONS = [
    ["bezel", TAB_ICON],
    ["tile", TILE_ICON],
  ] as const,
  /**
   * Two icons of a program's logo (`tab-program-icons.ts`), one of each fit:
   * a logo with a ground of its own that fills the face (Amp's), and a mark
   * that stands on it (OpenAI's). Their own tests are in
   * `tab-program-icons.spec.ts`; here the stylesheet is asked about them.
   */
  PROGRAM_ICONS = [
    ["cover", readXml(composeProgramIcon("amp"))],
    ["mark", readXml(composeProgramIcon("openai"))],
  ] as const;

/** The tab icon, as a tree. */
function drawn(): Part {
  return TAB_ICON;
}

/** Whether a name is that of a rendered tile. */
function isSkin(name: string): name is keyof typeof TAB_SKINS {
  return name in TAB_SKINS;
}

// ---------- The stylesheet, read as rules ----------

interface Rule {
  readonly selectors: readonly string[];
  readonly body: string;
  /** The at-rules the rule sits in, from the outermost, or an empty string. */
  readonly at: string;
}
interface Registration {
  readonly at: string;
  readonly body: string;
  readonly prelude: string;
}
interface Sheet {
  readonly rules: readonly Rule[];
  readonly keyframes: ReadonlyMap<string, string>;
  readonly registrations: readonly Registration[];
}

const WORKING_HEADER =
    '.workspace-tab-header[data-type="terminal:terminal"][data-terminal-motion="animated"][data-terminal-status="working"]',
  RTL_WORKING_HEADER = `${WORKING_HEADER}:is(.mod-rtl *)`,
  RTL_DOT_SELECTORS = ["before", "after"].map(
    (pseudo) =>
      `${RTL_WORKING_HEADER} .workspace-tab-header-inner-icon::${pseudo}`,
  ),
  RTL_RING_SELECTOR =
    '.workspace-tab-header[data-type="terminal:terminal"][data-terminal-motion="animated"]:is([data-terminal-status="done"], [data-terminal-status="blocked"], [data-terminal-status="error"])[data-terminal-pop]:is(.mod-rtl *) .workspace-tab-header-inner-icon::after';

/** Splits at separators outside parentheses. */
function splitTopLevel(text: string, separator: "," | " "): readonly string[] {
  const found: string[] = [];
  let depth = 0,
    current = "";
  for (const char of text) {
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
    }
    if (char === separator && depth === 0) {
      found.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  found.push(current);
  return found;
}

/** Splits a selector list and puts each selector on one line. */
function splitSelectors(text: string): readonly string[] {
  // Prettier breaks a long `:is(...)` over lines; read it as one line.
  return splitTopLevel(text, ",").map((selector) =>
    selector
      .replace(/\s+/gu, " ")
      .replace(/\( /gu, "(")
      .replace(/ \)/gu, ")")
      .trim(),
  );
}

/** Index of the brace that closes the block opened at `open`. */
function blockEnd(css: string, open: number): number {
  let depth = 0;
  for (let index = open; index < css.length; index++) {
    if (css[index] === "{") {
      depth += 1;
    } else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  throw new Error("unbalanced braces");
}

/** A parser just good enough for a stylesheet without strings holding braces. */
function parse(source: string): Sheet {
  const rules: Rule[] = [],
    keyframes = new Map<string, string>(),
    registrations: Registration[] = [],
    walk = (css: string, at: string): void => {
      let cursor = 0;
      for (;;) {
        const open = css.indexOf("{", cursor);
        if (open < 0) {
          return;
        }
        const close = blockEnd(css, open),
          prelude = css.slice(cursor, open).trim(),
          body = css.slice(open + 1, close);
        if (prelude.startsWith("@keyframes")) {
          keyframes.set(prelude.slice("@keyframes".length).trim(), body);
        } else if (/^@property\b/u.test(prelude)) {
          registrations.push({ at, body, prelude });
        } else if (prelude.startsWith("@")) {
          walk(body, at === "" ? prelude : `${at}${INSIDE}${prelude}`);
        } else {
          rules.push({ at, body, selectors: splitSelectors(prelude) });
        }
        cursor = close + 1;
      }
    };
  walk(source, "");
  return { keyframes, registrations, rules };
}

/**
 * A value on one line with no space just inside a parenthesis: Prettier
 * breaks a long colour function over lines and leaves those spaces.
 */
function tight(value: string): string {
  return value
    .replace(/\s+/gu, " ")
    .replace(/\( /gu, "(")
    .replace(/ \)/gu, ")");
}

/** What a block declares, in the order of the last declaration of each property. */
function declarations(body: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const declaration of body
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const colon = declaration.indexOf(":");
    if (colon < 0 || declaration.includes("!important")) {
      throw new Error(`cannot read "${declaration}"`);
    }
    const property = declaration.slice(0, colon).trim(),
      value = declaration
        .slice(colon + 1)
        .replace(/\s+/gu, " ")
        .trim();
    found.delete(property);
    found.set(property, value);
  }
  return found;
}

type Pseudo = "after" | "before" | null;
type Simple =
  | { readonly kind: "any" }
  | {
      readonly kind: "attribute";
      readonly name: string;
      readonly value: string | null;
    }
  | { readonly kind: "class"; readonly name: string }
  | { readonly kind: "hover" }
  | { readonly kind: "is"; readonly options: readonly Complex[] };
interface Compound {
  /** How it stands to the compound on its left: inside it, or directly inside it. */
  readonly combinator: " " | ">" | null;
  readonly simples: readonly Simple[];
}
interface Complex {
  readonly compounds: readonly Compound[];
  readonly pseudo: Pseudo;
}

const SELECTOR_TOKEN =
  /\s*>\s*|\s+|\.[\w-]+|\[[\w-]+(?:="[^"]*")?\]|::[\w-]+|:[\w-]+|\*/uy;

/**
 * Reads one selector: classes, attributes, `*`, `:is()`, `:hover`, the two
 * combinators and `::before` / `::after` at the end. Anything else throws.
 */
function readSelector(text: string): Complex {
  const compounds: Compound[] = [],
    unread = (): Error => new Error(`cannot read the selector "${text}"`);
  let simples: Simple[] = [],
    combinator: Compound["combinator"] = null,
    pseudo: Pseudo = null,
    cursor = 0;
  while (cursor < text.length) {
    SELECTOR_TOKEN.lastIndex = cursor;
    const token = SELECTOR_TOKEN.exec(text)?.[0];
    // Nothing follows a pseudo-element.
    if (token === undefined || pseudo !== null) {
      throw unread();
    }
    cursor += token.length;
    if (token.trim() === "" || token.trim() === ">") {
      if (simples.length === 0) {
        throw unread();
      }
      compounds.push({ combinator, simples });
      simples = [];
      combinator = token.trim() === ">" ? ">" : " ";
    } else if (token === "::before" || token === "::after") {
      pseudo = token === "::before" ? "before" : "after";
    } else if (token === ":is") {
      const close = text[cursor] === "(" ? blockEndOfParens(text, cursor) : -1;
      if (close < 0) {
        throw unread();
      }
      simples.push({
        kind: "is",
        options: splitSelectors(text.slice(cursor + 1, close)).map(
          readSelector,
        ),
      });
      cursor = close + 1;
    } else if (token === ":hover") {
      simples.push({ kind: "hover" });
    } else if (token === "*") {
      simples.push({ kind: "any" });
    } else if (token.startsWith(".")) {
      simples.push({ kind: "class", name: token.slice(1) });
    } else if (token.startsWith("[")) {
      const found = /^\[(?<name>[\w-]+)(?:="(?<value>[^"]*)")?\]$/u.exec(
        token,
      )?.groups;
      simples.push({
        kind: "attribute",
        name: found?.["name"] ?? "",
        value: found?.["value"] ?? null,
      });
    } else {
      throw unread();
    }
  }
  if (simples.length === 0) {
    throw unread();
  }
  compounds.push({ combinator, simples });
  return { compounds, pseudo };
}

/** Index of the parenthesis that closes the one at `open`, or -1. */
function blockEndOfParens(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "(") {
      depth += 1;
    } else if (text[index] === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

/** Whether the element at `index` of a chain is what the compounds up to `at` select. */
function selects(
  chain: Chain,
  index: number,
  compounds: readonly Compound[],
  at: number = compounds.length - 1,
): boolean {
  const element = chain[index],
    compound = compounds[at];
  if (
    !element ||
    !compound ||
    !compound.simples.every((simple) => holds(chain, index, element, simple))
  ) {
    return false;
  }
  if (at === 0) {
    return true;
  }
  if (compound.combinator === ">") {
    return selects(chain, index - 1, compounds, at - 1);
  }
  for (let up = index - 1; up >= 0; up--) {
    if (selects(chain, up, compounds, at - 1)) {
      return true;
    }
  }
  return false;
}

function holds(
  chain: Chain,
  index: number,
  element: Part,
  simple: Simple,
): boolean {
  switch (simple.kind) {
    case "any":
      return true;
    case "attribute":
      return simple.value === null
        ? element.attributes.has(simple.name)
        : element.attributes.get(simple.name) === simple.value;
    case "class":
      return element.classes.has(simple.name);
    case "hover":
      // Where the scene puts the pointer: on the elements it marks.
      return element.attributes.has(POINTER);
    case "is":
      return simple.options.some(
        (option) =>
          option.pseudo === null && selects(chain, index, option.compounds),
      );
  }
}

/** Specificity: there are no ids and no element names, so classes count and a pseudo-element breaks a tie. */
function weight({ compounds, pseudo }: Complex): number {
  const of = (simple: Simple): number => {
    switch (simple.kind) {
      case "any":
        return 0;
      case "is":
        return Math.max(...simple.options.map(weight));
      case "attribute":
      case "class":
      case "hover":
        return 1000;
    }
  };
  return (
    compounds
      .flatMap((compound) => compound.simples)
      .reduce((sum, simple) => sum + of(simple), 0) + (pseudo === null ? 0 : 1)
  );
}

interface ReadRule {
  readonly at: string;
  readonly selectors: readonly Complex[];
  readonly declarations: ReadonlyMap<string, string>;
}

const css = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../../../src/terminal/tab-status.css",
    ),
    "utf8",
  ),
  source = css.replace(/\/\*[\s\S]*?\*\//gu, ""),
  sheet = parse(source),
  /** The rules in the order of the stylesheet. */
  READ: readonly ReadRule[] = sheet.rules.map((rule) => ({
    at: rule.at,
    declarations: declarations(rule.body),
    selectors: rule.selectors.map(readSelector),
  }));

/** The rule with exactly this selector list. */
function ruleWithSelectors(expected: readonly string[]): Rule {
  const sorted = [...expected].sort();
  return one(
    sheet.rules.filter(
      ({ selectors }) =>
        selectors.length === sorted.length &&
        [...selectors]
          .sort()
          .every((selector, index) => selector === sorted[index]),
    ),
    expected.join(", "),
  );
}

/** Every simple selector of a selector, those inside `:is()` too. */
function simplesOf({ compounds }: Complex): readonly Simple[] {
  return compounds
    .flatMap((compound) => compound.simples)
    .flatMap((simple) =>
      simple.kind === "is"
        ? [simple, ...simple.options.flatMap(simplesOf)]
        : [simple],
    );
}

// ---------- A tab, and what the stylesheet makes of it ----------

/** A terminal tab header with an icon on it. */
interface Scene {
  /**
   * Which icon is drawn: the one with the marks (`bezel`), the rounded
   * square of Program status None and the ribbon (`tile`), which no rule of
   * a status reaches, or a program's logo on its tile with the marks
   * (`PROGRAM_ICONS`: `cover` or `mark`).
   */
  readonly icon: "bezel" | "tile" | (typeof PROGRAM_ICONS)[number][0];
  /** `null`: the program has reported nothing, so no status is written. */
  readonly status: TabStatusDisplay | null;
  /** `null`: Program status None, under which no motion is written. */
  readonly motion: TabStatusMotion | null;
  /** `null`: no size is written. */
  readonly size: number | null;
  /** The state that pops in, while it does. */
  readonly pop: TabStatusDisplay | null;
  /** Whether a new title slides in. */
  readonly title: boolean;
  /** The named split around the tab, if any. */
  readonly split:
    | "mod-left-split"
    | "mod-primary-split"
    | "mod-right-split"
    | "mod-root"
    | "mod-secondary-split"
    | null;
  readonly stacked: boolean;
  readonly light: boolean;
  readonly active: boolean;
  /** Obsidian's interface is right-to-left. */
  readonly rtl: boolean;
  /** The user asked the system for less motion. */
  readonly still: boolean;
  /**
   * The browser cannot make a colour from another (before Chromium 119), so
   * the prompt is the theme's green as it is.
   */
  readonly plainGreen: boolean;
  /**
   * The pointer is on the tab, over its title: the title, the tab's row
   * and everything around them are under it (`:hover`).
   */
  readonly pointer: boolean;
}

/** A tab under Program status Still that has no report yet. */
const PLAIN: Scene = {
  active: false,
  icon: "bezel",
  light: false,
  motion: "still",
  plainGreen: false,
  pointer: false,
  pop: null,
  rtl: false,
  size: TAB_ICON_SIZE,
  split: "mod-root",
  stacked: false,
  status: null,
  still: false,
  title: false,
};

/** Every motion a header can carry; `null` is Program status None. */
const MOTIONS = [null, "still", "animated"] as const;

interface View {
  /** The tab header or its stand-in. */
  readonly header: Chain;
  /** The icon's container, whose two boxes light the dots. */
  readonly container: Chain;
  /** The icon: its root group. */
  readonly icon: Chain;
  /** Obsidian's title element of the tab, or `null` for an icon on no tab. */
  readonly title: Chain | null;
  readonly media: ReadonlySet<string>;
}

/** Builds the page around an icon as Obsidian does for a tab. */
function view(over: Partial<Scene> = {}): View {
  const scene = { ...PLAIN, ...over },
    written = {
      ...(scene.motion === null
        ? {}
        : { [TAB_STATUS_ATTRIBUTES.motion]: scene.motion }),
      ...(scene.size === null
        ? {}
        : { [TAB_STATUS_ATTRIBUTES.size]: String(scene.size) }),
      ...(scene.status === null
        ? {}
        : { [TAB_STATUS_ATTRIBUTES.status]: scene.status }),
      ...(scene.pop === null ? {} : { [TAB_STATUS_ATTRIBUTES.pop]: scene.pop }),
      ...(scene.title ? { [TAB_STATUS_ATTRIBUTES.title]: "" } : {}),
    },
    icon =
      scene.icon === "bezel"
        ? TAB_ICON
        : scene.icon === "tile"
          ? TILE_ICON
          : one(
              PROGRAM_ICONS.filter(([kind]) => kind === scene.icon),
              scene.icon,
            )[1],
    /** On the title and on everything around it, where the pointer is. */
    pointed: Readonly<Record<string, string>> = scene.pointer
      ? { [POINTER]: "" }
      : {},
    svg = part("svg", new Map([["class", "svg-icon"]]), [icon]),
    container = box("workspace-tab-header-inner-icon", [svg]),
    title = box("workspace-tab-header-inner-title", [], pointed),
    inner = box("workspace-tab-header-inner", [container, title], pointed),
    header = box(
      `workspace-tab-header${scene.active ? " is-active" : ""}`,
      [inner],
      { "data-type": "terminal:terminal", ...written, ...pointed },
    ),
    group = scene.stacked
      ? box("workspace-tabs mod-stacked", [header], pointed)
      : null,
    split =
      scene.split === null
        ? null
        : box(scene.split, [group ?? header], pointed),
    body = box(
      `${scene.light ? "theme-light" : "theme-dark"}${scene.rtl ? " mod-rtl" : ""}`,
      [split ?? group ?? header],
      pointed,
    ),
    above = [
      body,
      ...(split ? [split] : []),
      ...(group ? [group] : []),
      header,
    ],
    upTo = [...above, inner, container];
  return {
    container: upTo,
    header: above,
    icon: [...upTo, svg, icon],
    title: [...above, inner, title],
    media: new Set([
      HOVER,
      ...(scene.still ? [] : [MOTION]),
      ...(scene.plainGreen ? [] : [COLOURS]),
    ]),
  };
}

/**
 * What the stylesheet declares for an element (or one of its two boxes):
 * of the rules that select it, the most specific wins, the later of equals.
 */
function declared(
  { media }: View,
  chain: Chain,
  property:
    | string
    | ((declarations: ReadonlyMap<string, string>) => string | undefined),
  pseudo: Pseudo = null,
): string | undefined {
  let won: { readonly value: string; readonly weight: number } | null = null;
  for (const rule of READ) {
    const value =
      typeof property === "string"
        ? rule.declarations.get(property)
        : property(rule.declarations);
    if (
      value === undefined ||
      !(
        rule.at === "" ||
        rule.at.split(INSIDE).every((condition) => media.has(condition))
      )
    ) {
      continue;
    }
    for (const selector of rule.selectors) {
      if (
        selector.pseudo === pseudo &&
        selects(chain, chain.length - 1, selector.compounds) &&
        (won === null || weight(selector) >= won.weight)
      ) {
        won = { value, weight: weight(selector) };
      }
    }
  }
  return won?.value;
}

/** The animation name after the cascade, including names set by the shorthand. */
function animationName(
  on: View,
  pseudo: NonNullable<Pseudo>,
): string | undefined {
  return declared(
    on,
    on.container,
    (properties) => {
      let name: string | undefined;
      for (const [property, value] of properties) {
        if (property === "animation") {
          [name] = value.split(" ");
        } else if (property === "animation-name") {
          name = value;
        }
      }
      return name;
    },
    pseudo,
  );
}

const CSS_NUMBER = String.raw`[+-]?(?:\d*\.)?\d+(?:[eE][+-]?\d+)?`,
  CSS_TIME = new RegExp(`^(?<amount>${CSS_NUMBER})(?<unit>[mM]?[sS])$`, "u"),
  CSS_PERCENT = new RegExp(`^(?<amount>${CSS_NUMBER})%$`, "u");

/** A CSS time in milliseconds. */
function millis(time: string | undefined): number {
  const parts = CSS_TIME.exec(time ?? "")?.groups;
  if (!parts) {
    throw new Error(`cannot read animation time ${JSON.stringify(time)}`);
  }
  const value =
    Number(parts["amount"]) *
    (parts["unit"]?.toLowerCase() === "ms" ? 1 : 1000);
  return value === 0 ? 0 : value;
}

/** The animation duration or delay after the cascade, including shorthand resets. */
function animationTime(
  on: View,
  pseudo: NonNullable<Pseudo>,
  longhand: "animation-duration" | "animation-delay",
): string | undefined {
  // The shorthand's first time is the duration and its second is the delay.
  const index = longhand === "animation-duration" ? 0 : 1;
  return declared(
    on,
    on.container,
    (properties) => {
      let time: string | undefined;
      for (const [property, value] of properties) {
        if (property === "animation") {
          const times = splitTopLevel(value, " ").filter((part) =>
            CSS_TIME.test(part),
          );
          time = times[index] ?? "0s";
        } else if (property === longhand) {
          time = value;
        }
      }
      return time;
    },
    pseudo,
  );
}

/** The name of a declared property matching a pattern, if any. */
function declaredProperty(
  on: View,
  chain: Chain,
  pattern: RegExp,
  pseudo: Pseudo = null,
): string | undefined {
  return declared(
    on,
    chain,
    (properties) => [...properties.keys()].find((name) => pattern.test(name)),
    pseudo,
  );
}

/** Physical offsets or margins in top, right, bottom, left order, after the cascade. */
function physicalSides(
  on: View,
  shorthand: "inset" | "margin",
  pseudo: Pseudo = null,
): readonly (string | undefined)[] {
  return ["top", "right", "bottom", "left"].map((side, index) => {
    const longhand = shorthand === "inset" ? side : `margin-${side}`;
    return declared(
      on,
      on.container,
      (properties) => {
        let value: string | undefined;
        for (const [name, raw] of properties) {
          if (name === longhand) {
            value = raw;
          } else if (name === shorthand) {
            const values = splitTopLevel(raw, " ");
            if (values.length > 4) {
              throw new Error(`cannot read ${shorthand}: ${raw}`);
            }
            const [top, right = top, bottom = top, left = right] = values;
            value = [top, right, bottom, left][index];
          }
        }
        return value;
      },
      pseudo,
    );
  });
}

/** A moving box uses its static position and the margins of its shorthand. */
function expectStaticBoxEdges(on: View, pseudo: Pseudo, label: string): void {
  expect(physicalSides(on, "inset", pseudo), label).toEqual([
    "auto",
    "auto",
    "auto",
    "auto",
  ]);
  for (const property of [
    "inset-block",
    "inset-block-start",
    "inset-block-end",
    "inset-inline",
    "inset-inline-start",
    "inset-inline-end",
    "margin-top",
    "margin-right",
    "margin-bottom",
    "margin-left",
    "margin-block",
    "margin-block-start",
    "margin-block-end",
    "margin-inline",
    "margin-inline-start",
    "margin-inline-end",
  ]) {
    expect(
      declared(on, on.container, property, pseudo),
      `${label} ${property}`,
    ).toBeUndefined();
  }
  expect(
    declaredProperty(on, on.container, /^padding(?:-|$)/u, pseudo),
    `${label} padding`,
  ).toBeUndefined();
}

/** What an element has of an inherited property: its own, or that of the nearest element around it. */
function inherited(
  on: View,
  chain: Chain,
  property: string,
): string | undefined {
  for (let length = chain.length; length > 0; length--) {
    const value = declared(on, chain.slice(0, length), property);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/** Whether an element is drawn: nothing from the page down to it is taken out. */
function shown(on: View, chain: Chain): boolean {
  return chain.every(
    (_element, index) =>
      declared(on, chain.slice(0, index + 1), "display") !== "none",
  );
}

/** Where a tab can be: the root split of a window, or one of the sidebars under either of its names. */
const SPLITS = [
  "mod-root",
  "mod-left-split",
  "mod-primary-split",
  "mod-right-split",
  "mod-secondary-split",
] as const satisfies readonly Scene["split"][];

const TAB_CONTEXTS: readonly Partial<Scene>[] = [
  ...SPLITS.map((split) => ({ split })),
  { split: "mod-root", stacked: true },
  { split: null },
];

const MARKS = ["dot", "eye", "badge", "dots"] as const,
  SYMBOLS = ["check", "moon"] as const;
type Mark = (typeof MARKS)[number];
type MarkSymbol = (typeof SYMBOLS)[number];

/** The chain of a mark of the icon. */
function markOf(on: View, mark: Mark): Chain {
  return one(parts(on.icon, `tts-mk-${mark}`), mark);
}

/** The marks an icon shows, and the symbols on them. */
function showing(on: View): {
  readonly marks: readonly Mark[];
  readonly symbols: readonly MarkSymbol[];
} {
  return {
    marks: MARKS.filter((mark) => shown(on, markOf(on, mark))),
    symbols: SYMBOLS.filter((symbol) =>
      shown(on, one(parts(on.icon, `tts-sym-${symbol}`), symbol)),
    ),
  };
}

/** Whether one of the container's two boxes is there at all. */
function hasBox(on: View, pseudo: Pseudo): boolean {
  return declared(on, on.container, "content", pseudo) !== undefined;
}

/** A length in drawing units. A lowering is accepted only when supplied in those units. */
function units(
  value: string | undefined,
  { down }: { readonly down?: number } = {},
): number {
  const found =
    /^calc\((?<units>-?[\d.]+) \* var\(--tts-u\)(?: (?<sign>[+-]) var\(--tts-down, 0px\))?\)$/u.exec(
      value ?? "",
    )?.groups;
  const length = Number(found?.["units"]),
    sign = found?.["sign"];
  if (sign === undefined) {
    return length;
  }
  if (down === undefined) {
    return Number.NaN;
  }
  return length + (sign === "+" ? down : -down);
}

/** The four physical margins of a moving box, in drawing units. */
function marginUnits(
  on: View,
  pseudo: Pseudo,
  down: number,
): readonly number[] {
  return physicalSides(on, "margin", pseudo).map((value) =>
    units(value, { down }),
  );
}

/** The horizontal centre of a moving box, in drawing units from the left. */
function horizontalCentre(on: View, pseudo: NonNullable<Pseudo>): number {
  const left = marginUnits(on, pseudo, 0)[3] ?? Number.NaN,
    width = units(declared(on, on.container, "width", pseudo));
  return left + width / 2;
}

/** What each status shows. */
interface Shows {
  readonly mark: Mark;
  readonly symbol: MarkSymbol | null;
  /** The colour of the mark, and of the glow where there is one. */
  readonly colour: string;
  readonly glow: boolean;
  /** Idle and seen: the badge is grey and has no ring, as it is not there to be noticed. */
  readonly grey: boolean;
}
const ACCENT = "var(--interactive-accent)",
  RED = "var(--color-red)",
  GREY = "var(--text-faint)",
  /** Every status the presenter can write (`TabStatusPresenter.render`). */
  SHOWS: Readonly<Record<TabStatusDisplay, Shows>> = {
    blocked: {
      colour: RED,
      glow: true,
      mark: "dot",
      grey: false,
      symbol: null,
    },
    done: {
      colour: ACCENT,
      glow: true,
      mark: "dot",
      grey: false,
      symbol: null,
    },
    error: { colour: RED, glow: true, grey: false, mark: "eye", symbol: null },
    idle: {
      colour: GREY,
      glow: false,
      mark: "badge",
      grey: true,
      symbol: "moon",
    },
    seen: {
      colour: GREY,
      glow: false,
      mark: "badge",
      grey: true,
      symbol: "check",
    },
    working: {
      colour: ACCENT,
      glow: true,
      mark: "dots",
      grey: false,
      symbol: null,
    },
  },
  STATUSES = [
    "idle",
    "working",
    "done",
    "seen",
    "blocked",
    "error",
  ] as const satisfies readonly TabStatusDisplay[];

/** The two boxes that light the dots on a working tab under Animated. */
const MOVING = view({ motion: "animated", status: "working" }),
  LIT = {
    height: units(declared(MOVING, MOVING.container, "height", "before")),
    margins: marginUnits(MOVING, "before", 0),
    width: units(declared(MOVING, MOVING.container, "width", "before")),
  };

/** One stop of the keyframes: when, how visible, horizontal shift in box widths and size. */
interface Stop {
  readonly offset: number;
  readonly opacity: number;
  readonly shift: number;
  readonly scale: number;
  readonly properties: readonly string[];
}

function keyframeOffset(selector: string): number {
  const keyword = selector.toLowerCase();
  if (keyword === "from") {
    return 0;
  }
  if (keyword === "to") {
    return 100;
  }
  const offset = Number(CSS_PERCENT.exec(selector)?.groups?.["amount"]);
  if (!(offset >= 0 && offset <= 100)) {
    throw new Error(
      `cannot read keyframe selector ${JSON.stringify(selector)}`,
    );
  }
  return offset === 0 ? 0 : offset;
}

function keyframeStops(frames: string): readonly {
  readonly offset: number;
  readonly properties: ReadonlyMap<string, string>;
}[] {
  return parse(frames)
    .rules.flatMap(({ body, selectors }) => {
      const properties = declarations(body);
      return selectors.map((selector) => ({
        offset: keyframeOffset(selector),
        properties,
      }));
    })
    .sort((left, right) => left.offset - right.offset);
}

function stops(frames: string): readonly Stop[] {
  return keyframeStops(frames).map(({ offset, properties }) => {
    const transform =
      /^translateX\((?<shift>0|-?[\d.]+%)\) scale\((?<scale>[\d.]+)\)$/u.exec(
        properties.get("transform") ?? "",
      )?.groups;
    return {
      offset,
      opacity: Number(properties.get("opacity") ?? Number.NaN),
      properties: [...properties.keys()],
      scale: Number(transform?.["scale"]),
      shift: Number.parseFloat(transform?.["shift"] ?? "") / 100,
    };
  });
}

describe("composeTabIcon", () => {
  it("draws in 24 units, scaled to Obsidian's view box of 100", () => {
    const wrapper = readXml(`<g ${TAB_ICON_WRAPPER_ATTRIBUTES}/>`),
      scale = Number(
        /^scale\((?<scale>[\d.]+)\)$/u.exec(
          wrapper.attributes.get("transform") ?? "",
        )?.groups?.["scale"],
      );
    expect(scale * 24).toBeCloseTo(100, 4);
    // Lines in the text colour, round at their ends, and no fill unless a part asks for one.
    expect(Object.fromEntries(wrapper.attributes)).toMatchObject({
      fill: "none",
      stroke: "currentColor",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    });
  });

  it.each(ICONS)(
    "draws the %s icon as well-formed XML with one root group",
    (_name, root) => {
      expect(root.tag).toBe("g");
      for (const [name, value] of readXml(`<g ${TAB_ICON_WRAPPER_ATTRIBUTES}/>`)
        .attributes) {
        expect(root.attributes.get(name), name).toBe(value);
      }
    },
  );

  it("is the same composite at every Program status: it takes no argument", () => {
    expect(composeTabIcon).toHaveLength(0);
    expect(composeTabIcon()).toBe(composeTabIcon());
    expect(composeTabIcon()).not.toContain("&");
    expect(() => readXml(composeTabIcon())).not.toThrow();
  });

  it("says its drawing, the square with a raised border, and nothing else, on its root", () => {
    expect(drawn().attributes.get("class")).toBe("tts tts-set-bezel");
  });

  it("carries every class the stylesheet relies on", () => {
    const all = within([drawn()]).map((chain) => subject(chain).classes);
    expect(TAB_ICON_CLASSES.length).toBeGreaterThan(0);
    // An entry names one element by all of its classes.
    for (const name of TAB_ICON_CLASSES) {
      expect(
        all.some((classes) =>
          name.split(" ").every((each) => classes.has(each)),
        ),
        name,
      ).toBe(true);
    }
    // Each mark once, and each symbol once on the badge.
    for (const mark of MARKS) {
      expect(parts([drawn()], `tts-mk-${mark}`), mark).toHaveLength(1);
    }
    for (const symbol of SYMBOLS) {
      expect(
        parts(
          one(parts([drawn()], "tts-mk-badge"), "badge"),
          `tts-sym-${symbol}`,
        ),
        symbol,
      ).toHaveLength(1);
    }
  });

  it.each(ICONS)(
    "has nothing in the %s icon that breaks when the icon is cloned",
    (_name, root) => {
      for (const chain of within([root])) {
        const { attributes, tag } = subject(chain);
        // Nothing that is addressed by an id, and nothing that runs or moves.
        expect(tag).not.toMatch(
          /^(?:defs|use|mask|clipPath|linearGradient|radialGradient|pattern|filter|symbol|style|script|set|animate\w*)$/u,
        );
        for (const [name, value] of attributes) {
          expect(name, tag).not.toMatch(/^(?:(?:xml:)?id|style)$/u);
          // No reference, to an id or by `url()`: a data URI in base64 has neither.
          expect(value, `${tag} ${name}`).not.toMatch(/#|url\(/u);
        }
      }
    },
  );

  it("draws the marks over the tile", () => {
    // Later is over: the terminal group, then the marks group, and nothing else.
    expect(
      drawn().children.map((child) => child.attributes.get("class")),
    ).toEqual(["tts-t", "tts-m"]);
    expect(drawn().children.map((child) => child.tag)).toEqual(["g", "g"]);
  });

  it("lays one light on the face, between the tile's images and the prompt and under the marks, with no id and no paint of its own", () => {
    const terminal = one(parts([drawn()], "tts-t"), "terminal"),
      light = subject(one(parts([drawn()], "tts-skin-lift"), "the light"));
    // Over the images, under the prompt: later is over.
    expect(
      subject(terminal).children.map((child) => child.attributes.get("class")),
    ).toEqual([
      "tts-skin-drop",
      "tts-skin tts-skin-dark",
      "tts-skin tts-skin-light",
      "tts-skin-lift",
      "tts-ink",
    ]);
    // In the terminal group, which the marks group is drawn over.
    expect(subject(terminal).children).toContain(light);
    expect(light.tag).toBe("rect");
    expect(light.children).toEqual([]);
    // No id; the wrapper's line taken off, and no fill or strength of its
    // own: the stylesheet gives both, and without it nothing shows.
    expect([...light.attributes.keys()].sort()).toEqual(
      ["class", "height", "rx", "stroke", "width", "x", "y"].sort(),
    );
    expect(light.attributes.get("stroke")).toBe("none");
  });

  it("places nothing of the tile by a transform", () => {
    // The tile, its shadow and its face stand where they are drawn; only the marks are moved to their corner.
    const terminal = one(parts([drawn()], "tts-t"), "terminal");
    for (const chain of within(terminal)) {
      expect([...subject(chain).attributes.keys()]).not.toContain("transform");
    }
  });

  it("shows a prompt of two lines and no image but its tile's", () => {
    const terminal = one(parts([drawn()], "tts-t"), "terminal"),
      prompt = subject(one(parts(terminal, "tts-ink"), "prompt"));
    expect(prompt.children.map((child) => child.tag)).toEqual(["path", "path"]);
    for (const line of prompt.children) {
      expect(line.attributes.get("d")).toMatch(/^[Mm]/u);
    }
    // The only images are the tile's.
    for (const chain of within(terminal).filter(
      (found) => subject(found).tag === "image",
    )) {
      expect(subject(chain).classes.has("tts-skin")).toBe(true);
    }
    // The prompt lies over the tile's image.
    expect(subject(terminal).children.at(-1)).toBe(prompt);
  });

  it.each(ICONS)(
    "paints the %s icon only with currentColor, white and black",
    (_name, root) => {
      const paints = within([root]).flatMap((chain) =>
        ["fill", "stroke"].flatMap((name) => {
          const paint = subject(chain).attributes.get(name);
          return paint === undefined ? [] : [paint];
        }),
      );
      expect(paints.length).toBeGreaterThan(0);
      expect(
        paints.filter(
          (paint) =>
            !["none", "currentColor", "white", "black"].includes(paint),
        ),
      ).toEqual([]);
    },
  );

  it("names no colour in either icon's markup", () => {
    for (const source of [composeTabIcon(), composeTileIcon()]) {
      expect(source).not.toMatch(/\b(?:rgba?|hsla?|color)\(/iu);
    }
  });

  it("wraps the inside of the dot and of the eye in a group of their own, which has no transform to be replaced", () => {
    const pops = parts([drawn()], "tts-mk-pop");
    // One in each mark of a state that asks for the user, and none elsewhere.
    expect(
      pops.map((chain) =>
        [...(chain.at(-2)?.classes ?? [])].filter((name) =>
          /^tts-mk-(?:dot|eye|badge|dots)$/u.test(name),
        ),
      ),
    ).toEqual([["tts-mk-dot"], ["tts-mk-eye"]]);
    for (const chain of pops) {
      const group = subject(chain),
        mark = chain.at(-2);
      expect(group.tag).toBe("g");
      // The mark is placed by its own transform; the group inside has none
      // that a transform of the stylesheet would replace, and nothing else.
      expect([...group.attributes.keys()]).toEqual(["class"]);
      expect(mark?.attributes.get("transform")).toMatch(/^translate\(/u);
      expect(mark?.children).toEqual([group]);
    }
  });
});

describe("composeTileIcon", () => {
  const square = (): Part =>
    one(
      TILE_ICON.children.filter((child) =>
        child.classes.has(TILE_ICON_CLASSES.square),
      ),
      "square",
    );

  it("has a root of its own: no class of the tab icon, so no rule of the tab icon reaches it", () => {
    expect(TILE_ICON.attributes.get("class")).toBe(TILE_ICON_CLASSES.root);
    const classes = within([TILE_ICON]).flatMap((chain) => [
        ...subject(chain).classes,
      ]),
      tabs = new Set(
        within([TAB_ICON]).flatMap((chain) => [...subject(chain).classes]),
      );
    expect(classes.filter((name) => tabs.has(name))).toEqual([]);
    // Not the root of the tab icon, nor a part of it: no mark, symbol or skin.
    expect(
      classes.filter((name) =>
        /^tts(?:$|-(?:set|t|m|mk|sym|skin|ink)(?:-|$))/u.test(name),
      ),
    ).toEqual([]);
    expect([...new Set(classes)].sort()).toEqual(
      [TILE_ICON_CLASSES.root, TILE_ICON_CLASSES.square].sort(),
    );
  });

  it("has no mark and no symbol", () => {
    const source = composeTileIcon();
    expect(source).not.toMatch(/tts-m|tts-sym|<circle|<polyline/u);
    expect(
      within([TILE_ICON])
        .map(subject)
        .map((found) => found.tag),
    ).toEqual(["g", "rect", "g", "path", "path"]);
  });

  it("is a rounded square and a prompt, with no image and no shadow", () => {
    const [tile, prompt, ...more] = TILE_ICON.children;
    expect(more).toEqual([]);
    expect(tile).toBe(square());
    expect(tile?.tag).toBe("rect");
    expect(prompt?.tag).toBe("g");
    expect(prompt?.children.map((line) => line.tag)).toEqual(["path", "path"]);
    expect(composeTileIcon()).not.toMatch(/<image|data:|opacity=/u);
  });

  it("draws the square to its measures, a square with rounded corners and no circle", () => {
    const { radius, size, x, y } = TAB_ICON_LINE_TILE;
    expect(
      ["x", "y", "width", "height", "rx"].map((name) => number(square(), name)),
    ).toEqual([x, y, size, size, radius]);
    expect(radius).toBeGreaterThan(0);
    expect(radius).toBeLessThan(size / 3);
  });

  it("keeps the square's line inside the tile box, where the tab's tile is", () => {
    const { size, x, y } = TAB_ICON_LINE_TILE,
      // The line is the icon's own, as wide as the wrapper says; half of it lies outside the square.
      half =
        Number(
          readXml(`<g ${TAB_ICON_WRAPPER_ATTRIBUTES}/>`).attributes.get(
            "stroke-width",
          ),
        ) / 2;
    expect(half).toBe(1);
    expect(x - half).toBeGreaterThanOrEqual(TAB_ICON_TILE_BOX.x);
    expect(y - half).toBeGreaterThanOrEqual(TAB_ICON_TILE_BOX.y);
    expect(x + size + half).toBeLessThanOrEqual(
      TAB_ICON_TILE_BOX.x + TAB_ICON_TILE_BOX.size,
    );
    expect(y + size + half).toBeLessThanOrEqual(
      TAB_ICON_TILE_BOX.y + TAB_ICON_TILE_BOX.size,
    );
    // And it stands around the same middle, to a tenth of a unit.
    expect(x + size / 2).toBeCloseTo(
      TAB_ICON_TILE_BOX.x + TAB_ICON_TILE_BOX.size / 2,
      1,
    );
    expect(
      Math.abs(
        y + size / 2 - (TAB_ICON_TILE_BOX.y + TAB_ICON_TILE_BOX.size / 2),
      ),
    ).toBeLessThan(0.3);
  });

  it("paints the square and the prompt as the icon's own lines: no paint of their own", () => {
    for (const chain of within([TILE_ICON]).slice(1)) {
      const { attributes } = subject(chain);
      expect(attributes.has("fill")).toBe(false);
      expect(attributes.has("stroke")).toBe(false);
    }
    const [, prompt] = TILE_ICON.children;
    // As wide as the square's line, which is the wrapper's.
    expect(
      prompt === undefined ? Number.NaN : number(prompt, "stroke-width"),
    ).toBe(2);
    expect(square().attributes.has("stroke-width")).toBe(false);
  });

  it("keeps the prompt inside the square, clear of its line", () => {
    const { size, x, y } = TAB_ICON_LINE_TILE,
      [, prompt] = TILE_ICON.children,
      points = (prompt?.children ?? []).flatMap((line) =>
        corners(line.attributes.get("d") ?? ""),
      );
    // A chevron of three corners and an underscore of two.
    expect(points).toHaveLength(5);
    for (const [px, py] of points) {
      // Two units from the middle of the square's line: a line's own half width and the square's, and room between.
      expect(px).toBeGreaterThanOrEqual(x + 2);
      expect(px).toBeLessThanOrEqual(x + size - 2);
      expect(py).toBeGreaterThanOrEqual(y + 2);
      expect(py).toBeLessThanOrEqual(y + size - 2);
    }
  });
});

describe("the marks, to their chosen numbers", () => {
  const icon: Chain = [drawn()],
    /** The mark's own group, which its `transform` places. */
    mark = (name: Mark): Part =>
      subject(one(parts(icon, `tts-mk-${name}`), name)),
    /** What the mark is drawn of: the group that pops in, where it has one. */
    body = (name: Mark): Part => {
      const found = mark(name),
        [inner] = found.children;
      return inner?.classes.has("tts-mk-pop") === true ? inner : found;
    },
    classesOf = (of: Part): readonly (string | undefined)[] =>
      of.children.map((child) => child.attributes.get("class")),
    /** Tolerance for a number written with two decimals. */
    NEAR = 0.011;

  it("puts the dot at (21, 3), 2.9 in radius, in a white ring 1 wide and a hairline 0.3 wide", () => {
    const dot = mark("dot"),
      [edge, ring, ink] = body("dot").children;
    // Painted in this order: the hairline, the ring over it, the dot over both.
    expect(classesOf(body("dot"))).toEqual([
      "tts-mk-edge",
      "tts-mk-ring",
      "tts-mk-ink",
    ]);
    expect(place(dot)).toEqual({ x: 21, y: 3 });
    for (const circle of body("dot").children) {
      expect(circle.tag).toBe("circle");
      // Around the mark's own middle.
      expect([...circle.attributes.keys()].sort()).toEqual(["class", "r"]);
    }
    expect(ink && number(ink, "r")).toBeCloseTo(2.9, 6);
    expect(ring && ink && number(ring, "r") - number(ink, "r")).toBeCloseTo(
      1,
      6,
    );
    expect(edge && ring && number(edge, "r") - number(ring, "r")).toBeCloseTo(
      0.3,
      6,
    );
  });

  it("draws the eye where the dot is: a ring that ends where the dot ends, with a core inside it", () => {
    const dot = mark("dot"),
      eye = mark("eye"),
      [edge, ring, line, core] = body("eye").children,
      [dotEdge, dotRing, dotInk] = body("dot").children;
    expect(classesOf(body("eye"))).toEqual([
      "tts-mk-edge",
      "tts-mk-ring",
      "tts-mk-line",
      "tts-mk-ink",
    ]);
    expect(place(eye)).toEqual(place(dot));
    // The same white ring and hairline as the dot.
    expect(edge?.attributes).toEqual(dotEdge?.attributes);
    expect(ring?.attributes).toEqual(dotRing?.attributes);
    if (!line || !core || !dotInk) {
      throw new Error("the eye lacks a part");
    }
    expect([line.tag, core.tag]).toEqual(["circle", "circle"]);
    const middle = number(line, "r"),
      width = number(line, "stroke-width"),
      outer = middle + width / 2,
      inner = middle - width / 2;
    expect(Math.abs(outer - number(dotInk, "r"))).toBeLessThan(NEAR);
    expect(inner).toBeGreaterThan(0);
    // The core is whole inside the ring, with clear space between them.
    expect(number(core, "r")).toBeGreaterThan(0);
    expect(inner - number(core, "r")).toBeGreaterThan(0.5);
  });

  it("puts the badge at (20.9, 3.1), 4.37 in radius, in a ring 0.7 wide and a hairline 0.3 wide", () => {
    const badge = mark("badge"),
      [edge, ring, ink] = badge.children;
    expect(classesOf(badge)).toEqual([
      "tts-mk-edge",
      "tts-mk-ring",
      "tts-mk-ink",
      "tts-sym",
    ]);
    expect(place(badge)).toEqual({ x: 20.9, y: 3.1 });
    expect(ink && number(ink, "r")).toBeCloseTo(4.37, 6);
    expect(ring && ink && number(ring, "r") - number(ink, "r")).toBeCloseTo(
      0.7,
      6,
    );
    expect(edge && ring && number(edge, "r") - number(ring, "r")).toBeCloseTo(
      0.3,
      6,
    );
  });

  it("draws the check and the moon on the badge, scaled by 0.515, and no bolt", () => {
    const badge = mark("badge"),
      symbols = one(
        badge.children.filter((child) => child.classes.has("tts-sym")),
        "symbols",
      ),
      scale = Number(
        /^scale\((?<scale>[\d.]+)\)$/u.exec(
          symbols.attributes.get("transform") ?? "",
        )?.groups?.["scale"],
      ),
      disc = number(
        one(
          badge.children.filter((child) => child.classes.has("tts-mk-ink")),
          "disc",
        ),
        "r",
      ),
      // The symbols are lines of this width, by the stylesheet.
      on = view(),
      line = Number.parseFloat(
        declared(
          on,
          one(parts(on.icon, "tts-sym"), "symbols"),
          "stroke-width",
        ) ?? "",
      );
    expect(scale).toBe(0.515);
    expect(classesOf(symbols)).toEqual(["tts-sym-check", "tts-sym-moon"]);
    // A working program has three dots and nothing else: no bolt.
    expect(composeTabIcon()).not.toContain("tts-sym-bolt");
    expect(line).toBeGreaterThan(0);
    // The one drawn in lines stays on the disc: no coordinate reaches further
    // from the middle than `reach`, so no point further than its diagonal.
    // (The moon has a transform of its own and is not measured here.)
    for (const drawing of symbols.children.slice(0, 1)) {
      const coordinates = [
          ...(
            drawing.attributes.get("d") ??
            drawing.attributes.get("points") ??
            ""
          ).matchAll(/-?\d*\.?\d+/gu),
        ].map(([text]) => Math.abs(Number(text))),
        reach = Math.max(...coordinates);
      expect(coordinates.length).toBeGreaterThan(5);
      expect(
        (Math.hypot(reach, reach) + line / 2) * scale,
        drawing.attributes.get("class"),
      ).toBeLessThan(disc);
    }
  });

  it("stands the last of the three dots on the dot's centre and the others one and two pitches to its left", () => {
    const dots = mark("dots"),
      circles = dots.children.filter((child) => child.tag === "circle"),
      [first, second, third] = circles.map((circle) => number(circle, "cx"));
    expect(classesOf(dots)).toEqual([
      "tts-mk-edge",
      "tts-mk-ring",
      "tts-mk-ink",
      "tts-mk-ink",
      "tts-mk-ink",
    ]);
    expect(place(dots)).toEqual(place(mark("dot")));
    expect(third).toBe(0);
    expect(second).toBeCloseTo(-4.07, 6);
    expect(first).toBeCloseTo(-8.14, 6);
    for (const circle of circles) {
      // On one line, and at rest 0.8 of a dot 1.51 in radius.
      expect(circle.attributes.has("cy")).toBe(false);
      expect(Math.abs(number(circle, "r") - 1.51 * 0.8)).toBeLessThan(NEAR);
    }
  });

  it("keeps the three dots apart, also when one is lit", () => {
    const circles = mark("dots").children.filter(
        (child) => child.tag === "circle",
      ),
      pitches = circles
        .slice(1)
        .map(
          (circle, index) =>
            number(circle, "cx") - number(circles[index] ?? circle, "cx"),
        );
    expect(pitches).toHaveLength(2);
    for (const pitch of pitches) {
      // At rest, and with both neighbours as large as the box that lights one.
      expect(
        pitch - 2 * Math.max(...circles.map((circle) => number(circle, "r"))),
      ).toBeGreaterThan(0.5);
      expect(pitch - LIT.width).toBeGreaterThan(0.5);
    }
    // A lit dot is 1.1 of a dot 1.51 in radius.
    expect(LIT.width).toBeCloseTo(2 * 1.51 * 1.1, 6);
  });

  it("holds the dots, lit too, inside the white bar, and the bar inside its hairline", () => {
    const dots = mark("dots"),
      [edge, ring] = dots.children,
      centres = dots.children
        .filter((child) => child.tag === "circle")
        .map((circle) => number(circle, "cx"));
    if (!edge || !ring) {
      throw new Error("the dots lack their bar");
    }
    expect([edge.tag, ring.tag]).toEqual(["rect", "rect"]);
    const bar = (of: Part) => ({
        bottom: number(of, "y") + number(of, "height"),
        left: number(of, "x"),
        right: number(of, "x") + number(of, "width"),
        round: number(of, "rx"),
        top: number(of, "y"),
      }),
      white = bar(ring),
      hair = bar(edge);
    // The bar is round at its ends, around the line the dots stand on.
    expect(white.round).toBeCloseTo((white.bottom - white.top) / 2, 6);
    expect(white.top).toBeCloseTo(-white.bottom, 6);
    // A dot whose centre lies between the middles of the two round ends, and
    // which is smaller than they are, is inside the bar. The margin is 1.04
    // around a dot 1.51 in radius.
    expect(Math.min(...centres)).toBeGreaterThanOrEqual(
      white.left + white.round - 1e-6,
    );
    expect(Math.max(...centres)).toBeLessThanOrEqual(
      white.right - white.round + 1e-6,
    );
    expect(white.round - LIT.width / 2).toBeGreaterThan(0.5);
    expect(white.round).toBeCloseTo(1.51 + 1.04, 6);
    // The hairline is 0.3 wide, all the way round.
    expect(white.left - hair.left).toBeCloseTo(0.3, 6);
    expect(hair.right - white.right).toBeCloseTo(0.3, 6);
    expect(white.top - hair.top).toBeCloseTo(0.3, 6);
    expect(hair.bottom - white.bottom).toBeCloseTo(0.3, 6);
    expect(hair.round - white.round).toBeCloseTo(0.3, 6);
  });

  it("draws the dots, their distance and their bar 1.3 times as large as they were chosen", () => {
    // As chosen: a dot 1.16 in radius, 3.13 from one to the next, and a bar
    // that reaches 0.8 past them, so 10.18 by 3.92.
    const { dots } = TAB_ICON_MARKS,
      [edge, ring] = mark("dots").children;
    if (!edge || !ring) {
      throw new Error("the dots lack their bar");
    }
    expect(dots.radius / 1.16).toBeCloseTo(1.3, 2);
    expect(dots.pitch / 3.13).toBeCloseTo(1.3, 2);
    expect(dots.margin / 0.8).toBeCloseTo(1.3, 2);
    expect(number(ring, "width") / 10.18).toBeCloseTo(1.3, 2);
    expect(number(ring, "height") / 3.92).toBeCloseTo(1.3, 2);
    // The hairline is not: it is the one every mark has.
    expect(dots.edge).toBe(TAB_ICON_MARKS.dot.edge);
    // And the whole mark, hairline too, is inside the 24 units of the drawing.
    const at = place(mark("dots")),
      left = at.x + number(edge, "x"),
      top = at.y + number(edge, "y");
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left + number(edge, "width")).toBeLessThanOrEqual(24);
    expect(top + number(edge, "height")).toBeLessThanOrEqual(24);
  });

  it("says in TAB_ICON_MARKS what is drawn", () => {
    const { badge, dot, dots } = TAB_ICON_MARKS,
      radius = (of: Mark, name: string): number =>
        number(
          one(
            body(of).children.filter(
              (child) => child.tag === "circle" && child.classes.has(name),
            ),
            name,
          ),
          "r",
        );
    expect(place(mark("dot"))).toEqual({ x: dot.cx, y: dot.cy });
    expect(radius("dot", "tts-mk-ink")).toBeCloseTo(dot.radius, 6);
    expect(radius("dot", "tts-mk-ring")).toBeCloseTo(dot.radius + dot.ring, 6);
    expect(radius("dot", "tts-mk-edge")).toBeCloseTo(
      dot.radius + dot.ring + dot.edge,
      6,
    );
    expect(place(mark("badge"))).toEqual({ x: badge.cx, y: badge.cy });
    expect(radius("badge", "tts-mk-ink")).toBeCloseTo(badge.radius, 6);
    expect(radius("badge", "tts-mk-ring")).toBeCloseTo(
      badge.radius + badge.ring,
      6,
    );
    expect(radius("badge", "tts-mk-edge")).toBeCloseTo(
      badge.radius + badge.ring + badge.edge,
      6,
    );
    expect(
      one(
        mark("badge").children.filter((child) => child.classes.has("tts-sym")),
        "symbols",
      ).attributes.get("transform"),
    ).toBe(`scale(${String(badge.symbol)})`);
    const [edge, ring, ...circles] = mark("dots").children;
    expect(circles.map((circle) => number(circle, "cx"))).toEqual([
      -2 * dots.pitch,
      -dots.pitch,
      0,
    ]);
    for (const circle of circles) {
      expect(
        Math.abs(number(circle, "r") - dots.radius * dots.rest),
      ).toBeLessThan(0.011);
    }
    expect(ring && number(ring, "rx")).toBeCloseTo(
      dots.radius + dots.margin,
      6,
    );
    expect(edge && number(edge, "rx")).toBeCloseTo(
      dots.radius + dots.margin + dots.edge,
      6,
    );
  });
});

describe("tabIconSkinned", () => {
  const SKINS = Object.entries(TAB_SKINS),
    /** A tile's name, as the name it is. */
    named = (name: string): keyof typeof TAB_SKINS =>
      one(
        Object.keys(TAB_SKINS)
          .filter(isSkin)
          .filter((each) => each === name),
        name,
      ),
    terminalOf = (markup: string): Chain => [readXml(markup)],
    imagesOf = (terminal: Chain): readonly Part[] =>
      within(terminal)
        .map(subject)
        .filter((found) => found.tag === "image");

  it("stands the tab icon on the one rendered tile, and the tile icon on none", () => {
    expect(Object.keys(TAB_SKINS)).toEqual(["bezel"]);
    expect(isSkin("bezel")).toBe(true);
    expect(isSkin("tile")).toBe(false);
    // The tab icon is that tile's drawing, with the marks.
    expect(composeTabIcon()).toContain(tabIconSkinned("bezel").terminal);
    expect(parts([TILE_ICON], "tts-skin")).toEqual([]);
  });

  it("gives the tile a raised border of a tenth of its width", () => {
    for (const [name, skin] of SKINS) {
      expect(skin.border, name).toBe(0.1);
      // The border is what differs between the themes.
      expect(skin.dark, name).not.toBe(skin.light);
    }
  });

  it("has no round tile: every circle was taken out", () => {
    for (const [name, skin] of SKINS) {
      expect(skin.radius, name).toBeGreaterThan(0);
      expect(skin.radius, name).toBeLessThan(0.35);
    }
  });

  it.each(SKINS)(
    "draws the image of %s as wide as the tile box, in the tile box",
    (name, skin) => {
      const terminal = terminalOf(tabIconSkinned(named(name)).terminal),
        images = imagesOf(terminal);
      expect(subject(terminal).attributes.get("class")).toBe("tts-t");
      for (const image of images) {
        expect(number(image, "x")).toBe(TAB_ICON_TILE_BOX.x);
        expect(number(image, "y")).toBe(TAB_ICON_TILE_BOX.y);
        expect(number(image, "width")).toBe(TAB_ICON_TILE_BOX.size);
        expect(number(image, "height")).toBe(TAB_ICON_TILE_BOX.size);
      }
      // An image per theme.
      expect(
        images.map((image) => [
          image.attributes.get("class"),
          image.attributes.get("href"),
        ]),
      ).toEqual([
        ["tts-skin tts-skin-dark", skin.dark],
        ["tts-skin tts-skin-light", skin.light],
      ]);
    },
  );

  it.each(SKINS)(
    "lays a shadow of the shape of %s under its image",
    (name, skin) => {
      const terminal = subject(
          terminalOf(tabIconSkinned(named(name)).terminal),
        ),
        [shadow] = terminal.children,
        middle = TAB_ICON_TILE_BOX.x + TAB_ICON_TILE_BOX.size / 2;
      // First, so under everything else of the tile.
      expect(shadow?.attributes.get("class")).toBe("tts-skin-drop");
      expect(shadow?.children.length).toBeGreaterThan(0);
      for (const shape of shadow?.children ?? []) {
        // A rounded square, no smaller than the tile.
        expect(shape.tag).toBe("rect");
        expect(number(shape, "x") + number(shape, "width") / 2).toBeCloseTo(
          middle,
          6,
        );
        expect(number(shape, "width")).toBeGreaterThanOrEqual(
          TAB_ICON_TILE_BOX.size,
        );
        expect(number(shape, "height")).toBe(number(shape, "width"));
        expect(number(shape, "rx")).toBeGreaterThanOrEqual(
          Math.round(skin.radius * TAB_ICON_TILE_BOX.size * 100) / 100,
        );
        // Soft: mostly transparent.
        expect(number(shape, "opacity")).toBeLessThan(0.5);
      }
    },
  );

  it("draws the prompt on the face, over the tile's image", () => {
    const terminal = terminalOf(tabIconSkinned("bezel").terminal);
    expect(parts(terminal, "tts-ink")).toHaveLength(1);
    expect(subject(terminal).children.at(-1)?.attributes.get("class")).toBe(
      "tts-ink",
    );
  });

  it("measures the face of each tile inside its border on every side, around the tile's middle, and less round than the tile", () => {
    for (const [name, skin] of SKINS) {
      const { inset, radius, size } = skin.face;
      expect(inset, name).toBeGreaterThan(skin.border);
      expect(inset + size, name).toBeLessThan(1 - skin.border);
      // Off the middle by less than a hundredth of the tile.
      expect(Math.abs(inset + size / 2 - 0.5), name).toBeLessThan(0.01);
      expect(radius, name).toBeGreaterThan(0);
      expect(radius, name).toBeLessThan(skin.radius);
    }
  });

  it.each(SKINS)(
    "draws the light of %s as its face: a square with rounded corners, where the face is, around the whole prompt",
    (name, skin) => {
      const terminal = terminalOf(tabIconSkinned(named(name)).terminal),
        light = subject(one(parts(terminal, "tts-skin-lift"), "the light")),
        { size, x, y } = TAB_ICON_TILE_BOX,
        inset = skin.face.inset * size,
        [left, top, width, height, radius] = [
          "x",
          "y",
          "width",
          "height",
          "rx",
        ].map((attribute) => number(light, attribute));
      // To the measures of the face, as the markup rounds them (0.01).
      expect(left).toBeCloseTo(x + inset, 2);
      expect(top).toBeCloseTo(y + inset, 2);
      expect(width).toBeCloseTo(skin.face.size * size, 2);
      expect(height).toBe(width);
      expect(radius).toBeCloseTo(skin.face.radius * size, 2);
      // Inside the tile's image, past its border on every side.
      const border = skin.border * size;
      expect(left).toBeGreaterThan(x + border);
      expect(top).toBeGreaterThan(y + border);
      expect((left ?? 0) + (width ?? 0)).toBeLessThan(x + size - border);
      expect((top ?? 0) + (height ?? 0)).toBeLessThan(y + size - border);
      // Every corner of the prompt, with half its line around it, lies on
      // the light, clear of its rounded corners too.
      const prompt = subject(one(parts(terminal, "tts-ink"), "prompt")),
        half = number(prompt, "stroke-width") / 2,
        points = prompt.children.flatMap((line) =>
          corners(line.attributes.get("d") ?? ""),
        ),
        round = radius ?? 0,
        inside = ([px, py]: readonly [number, number]): number => {
          const cx = Math.min(
              Math.max(px, (left ?? 0) + round),
              (left ?? 0) + (width ?? 0) - round,
            ),
            cy = Math.min(
              Math.max(py, (top ?? 0) + round),
              (top ?? 0) + (height ?? 0) - round,
            );
          return round - Math.hypot(px - cx, py - cy);
        };
      expect(points).toHaveLength(5);
      for (const point of points) {
        expect(inside(point), point.join(" ")).toBeGreaterThanOrEqual(half);
      }
    },
  );

  it("draws every prompt in lines about as wide as Obsidian's own", () => {
    for (const prompt of [
      subject(one(parts([drawn()], "tts-ink"), "prompt")),
      TILE_ICON.children[1],
    ]) {
      const width =
        prompt === undefined ? Number.NaN : number(prompt, "stroke-width");
      expect(width).toBeGreaterThan(1.5);
      expect(width).toBeLessThanOrEqual(2);
    }
  });
});

describe("tab-status.css", () => {
  /** What stands for a real tab header in a selector. */
  const isTab = (simples: readonly Simple[]): boolean => {
      const [first, second] = simples;
      return (
        first?.kind === "class" &&
        first.name === "workspace-tab-header" &&
        second?.kind === "attribute" &&
        second.name === "data-type" &&
        second.value === "terminal:terminal"
      );
    },
    /** The classes of the tab icon's own root element. */
    isIcon = (simples: readonly Simple[]): boolean => {
      const [first] = simples;
      return (
        first?.kind === "class" && ["tts", "tts-set-bezel"].includes(first.name)
      );
    };

  it("uses only the queries for colour, hover and motion", () => {
    expect([...new Set(sheet.rules.map((rule) => rule.at))].sort()).toEqual(
      ["", COLOURS, HOVER, MOTION].sort(),
    );
    expect(sheet.rules.length).toBeGreaterThan(25);
  });

  it("registers the lowering as a length, at the top level", () => {
    const { at, body, prelude } = one(sheet.registrations, "registration");
    expect(at).toBe("");
    expect(prelude).toBe("@property --tts-down");
    expect(declarations(body)).toEqual(
      new Map([
        ["syntax", '"<length>"'],
        ["inherits", "true"],
        ["initial-value", "0px"],
      ]),
    );
  });

  it("declares the lowering only on the icon container beside a title", () => {
    const rules = [
      ...sheet.rules,
      ...[...sheet.keyframes.values()].flatMap((body) => parse(body).rules),
    ];
    expect(
      rules
        .filter((rule) => declarations(rule.body).has("--tts-down"))
        .map(({ at, selectors }) => ({ at, selectors })),
    ).toEqual([
      {
        at: "",
        selectors: [
          '.workspace-tab-header[data-type="terminal:terminal"][data-terminal-size]:is(.mod-root *) .workspace-tab-header-inner-icon',
        ],
      },
    ]);
  });

  it("uses no anchor positioning", () => {
    const properties = [
      "anchor-name",
      "anchor-scope",
      "position-anchor",
      "position-area",
      "inset-area",
      "position-try",
      "position-try-fallbacks",
      "position-try-order",
      "position-visibility",
    ];
    expect(source).not.toMatch(
      new RegExp(`\\b(?:${properties.join("|")})\\s*:`, "iu"),
    );
    expect(source).not.toMatch(/\banchor(?:-size)?\(/iu);
  });

  it("starts every selector at the terminal tab header or at the tab icon", () => {
    for (const rule of READ) {
      for (const selector of rule.selectors) {
        const [start] = selector.compounds;
        expect(
          isTab(start?.simples ?? []) || isIcon(start?.simples ?? []),
          JSON.stringify(selector),
        ).toBe(true);
      }
    }
  });

  it("uses :is(.mod-rtl *) only on the tab headers for the two dot boxes and the ring", () => {
    const selectors = sheet.rules
      .flatMap((rule) => rule.selectors)
      .filter((selector) => selector.includes(".mod-rtl"));
    expect(selectors.sort()).toEqual(
      [...RTL_DOT_SELECTORS, RTL_RING_SELECTOR].sort(),
    );
  });

  it("draws nothing for a preview: no stand-in for a tab header is named", () => {
    expect(css).not.toMatch(/tts-host|tts-pick/u);
  });

  /** The same selector with the pointer on whatever it asks about. */
  const hovering = (compounds: readonly Compound[]): readonly Compound[] =>
      compounds.map((compound) => ({
        ...compound,
        simples: compound.simples
          .filter((simple) => simple.kind !== "hover")
          .map((simple) =>
            simple.kind === "is"
              ? {
                  ...simple,
                  options: simple.options.map((option) => ({
                    ...option,
                    compounds: hovering(option.compounds),
                  })),
                }
              : simple,
          ),
      })),
    /**
     * The rules that select the header of a tab, or something in it, by the
     * header: with these attributes on it, in every place a tab can be, with
     * the icon Obsidian draws for a tab by itself and with the tab icon. A
     * rule that starts at the icon's root styles the icon wherever it is,
     * and is not counted. The at-rules are left out: they can only take
     * rules away.
     */
    selecting = (
      written: Readonly<Record<string, string>>,
    ): readonly ReadRule[] => {
      const found = new Set<ReadRule>();
      for (const split of SPLITS) {
        for (const active of ["", " is-active"]) {
          for (const theme of ["theme-dark", "theme-light"]) {
            for (const icon of [
              part("svg", new Map([["class", "svg-icon lucide-terminal"]]), []),
              part("svg", new Map([["class", "svg-icon"]]), [TAB_ICON]),
            ]) {
              const header = box(`workspace-tab-header${active}`, [], {
                  "data-type": "terminal:terminal",
                  ...written,
                }),
                inner = box("workspace-tab-header-inner", []),
                above = [box(theme, []), box(split, []), header, inner],
                container = [
                  ...above,
                  box("workspace-tab-header-inner-icon", []),
                ],
                chains = [
                  above.slice(0, -1),
                  above,
                  container,
                  ...within([...container, icon]),
                  [...above, box("workspace-tab-header-inner-title", [])],
                ];
              for (const rule of READ) {
                for (const selector of rule.selectors) {
                  const compounds = hovering(selector.compounds);
                  if (
                    !isIcon(selector.compounds[0]?.simples ?? []) &&
                    chains.some((chain) =>
                      selects(chain, chain.length - 1, compounds),
                    )
                  ) {
                    found.add(rule);
                  }
                }
              }
            }
          }
        }
      }
      return [...found];
    };

  it("styles nothing on a terminal tab that carries no attribute of ours, wherever it is and whatever the device", () => {
    // Before the plugin writes the size, Obsidian's own tab is left alone.
    expect(selecting({})).toEqual([]);
    // And the count is of something: the size alone brings rules in.
    expect(
      selecting({ [TAB_STATUS_ATTRIBUTES.size]: String(TAB_ICON_SIZE) }).length,
    ).toBeGreaterThan(0);
  });

  it("matches a header that carries only the size with no rule of a status, only those of the icon's size and place", () => {
    // Program status None, or a program that has reported nothing.
    const sized = selecting({
        [TAB_STATUS_ATTRIBUTES.size]: String(TAB_ICON_SIZE),
      }),
      declared = new Set(
        sized.flatMap((rule) => [...rule.declarations.keys()]),
      );
    expect(sized.length).toBeGreaterThan(0);
    for (const rule of sized) {
      for (const { name } of rule.selectors
        .flatMap(simplesOf)
        .flatMap((simple) => (simple.kind === "attribute" ? [simple] : []))) {
        // A rule may ask for more on another of its selectors, never need it here.
        expect(["data-type", TAB_STATUS_ATTRIBUTES.size]).toContain(name);
      }
    }
    // The size and the place of the icon, and nothing else: no colour, no
    // mark, no fade and nothing that moves.
    expect([...declared].sort()).toEqual(
      [
        "--icon-size",
        "--tts-down",
        "--tts-size",
        "--tts-u",
        "position",
        "top",
      ].sort(),
    );
    // So the same tab, a status written, is matched by more.
    expect(
      selecting({
        [TAB_STATUS_ATTRIBUTES.motion]: "still",
        [TAB_STATUS_ATTRIBUTES.size]: String(TAB_ICON_SIZE),
        [TAB_STATUS_ATTRIBUTES.status]: "done",
      }).length,
    ).toBeGreaterThan(sized.length);
  });

  it("names no class of the tile icon: it is drawn as Obsidian draws its own icons", () => {
    const tile = new Set<string>(Object.values(TILE_ICON_CLASSES));
    expect(
      READ.filter((rule) =>
        rule.selectors
          .flatMap(simplesOf)
          .some((simple) => simple.kind === "class" && tile.has(simple.name)),
      ),
    ).toEqual([]);
  });

  it("names only classes that an icon or a tab has", () => {
    const named = new Set(
        READ.flatMap((rule) => rule.selectors)
          .flatMap(simplesOf)
          .flatMap((simple) => (simple.kind === "class" ? [simple.name] : [])),
      ),
      inIcons = new Set(
        [...ICONS, ...PROGRAM_ICONS].flatMap(([, root]) =>
          within([root]).flatMap((chain) => [...subject(chain).classes]),
        ),
      ),
      /** Obsidian's own. */
      around = [
        "is-active",
        "mod-left-split",
        "mod-primary-split",
        "mod-right-split",
        "mod-root",
        "mod-rtl",
        "mod-secondary-split",
        "svg-icon",
        "theme-light",
        "workspace-tab-header",
        "workspace-tab-header-inner",
        "workspace-tab-header-inner-icon",
        "workspace-tab-header-inner-title",
      ];
    expect(
      [...named].filter((name) => !inIcons.has(name) && !around.includes(name)),
    ).toEqual([]);
  });

  it("knows no attribute and no value that the presenter cannot write", () => {
    const written: Readonly<Record<string, readonly string[]>> = {
        [TAB_STATUS_ATTRIBUTES.motion]: ["still", "animated"],
        // The states that pop in, as the presenter writes them.
        [TAB_STATUS_ATTRIBUTES.pop]: ["blocked", "done", "error"],
        [TAB_STATUS_ATTRIBUTES.size]: [String(TAB_ICON_SIZE)],
        [TAB_STATUS_ATTRIBUTES.status]: STATUSES,
        [TAB_STATUS_ATTRIBUTES.title]: [""],
      },
      asked = READ.flatMap((rule) => rule.selectors)
        .flatMap(simplesOf)
        .flatMap((simple) => (simple.kind === "attribute" ? [simple] : []));
    expect(Object.keys(written).sort()).toEqual(
      Object.values(TAB_STATUS_ATTRIBUTES).sort(),
    );
    expect([...STATUSES].sort()).toEqual(Object.keys(SHOWS).sort());
    expect(asked.length).toBeGreaterThan(20);
    for (const { name, value } of asked) {
      if (name === "data-type") {
        // Obsidian's own: the view type of the tab.
        expect(value).toBe("terminal:terminal");
        continue;
      }
      expect(Object.keys(written), name).toContain(name);
      if (value !== null) {
        expect(written[name], `${name}="${value}"`).toContain(value);
      }
    }
    // And none hides in a place the reader does not look: every mention is one of the five.
    for (const [mention] of css
      .replace(/\/\*[\s\S]*?\*\//gu, "")
      .matchAll(/data-terminal-[\w-]*/gu)) {
      expect(Object.keys(written)).toContain(mention);
    }
  });

  it("asks for no quiet attribute: the grey badge of idle and seen needs none", () => {
    expect(Object.values<string>(TAB_STATUS_ATTRIBUTES).sort()).toEqual([
      "data-terminal-motion",
      "data-terminal-pop",
      "data-terminal-size",
      "data-terminal-status",
      "data-terminal-title-change",
    ]);
    expect(css.replace(/\/\*[\s\S]*?\*\//gu, "")).not.toMatch(
      /quiet|data-terminal-animation/iu,
    );
    // No scene writes one either.
    for (const motion of MOTIONS) {
      for (const status of [null, ...STATUSES]) {
        const { header } = view({ motion, status });
        expect(
          [...subject(header).attributes.keys()].filter((name) =>
            name.startsWith("data-terminal-"),
          ),
        ).toEqual(
          [
            ...(motion === null ? [] : [TAB_STATUS_ATTRIBUTES.motion]),
            TAB_STATUS_ATTRIBUTES.size,
            ...(status === null ? [] : [TAB_STATUS_ATTRIBUTES.status]),
          ].sort(),
        );
      }
    }
  });

  it("takes its colours from the theme, or uses black and white", () => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//gu, "");
    expect(rules).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
    expect(rules).not.toMatch(/\b(?:rgba?|hsla?|color-mix)\(/u);
    // The one colour made from another is made from the theme's green; the
    // other `oklch(` only asks whether the browser can make one.
    expect(rules.match(/\boklch\(/gu)).toHaveLength(2);
    expect(rules).toContain(COLOURS);
    expect(tight(rules)).toContain(VIVID);
  });

  describe("which mark a tab shows", () => {
    it("shows no mark where nothing is around the icon", () => {
      // An icon in a menu or a list: no tab header.
      const icon = drawn(),
        alone: View = {
          container: [],
          header: [],
          icon: [part("svg", new Map([["class", "svg-icon"]]), [icon]), icon],
          media: new Set([HOVER, MOTION]),
          title: null,
        };
      expect(showing(alone)).toEqual({ marks: [], symbols: [] });
      for (const tile of parts(alone.icon, "tts-skin")) {
        expect(declared(alone, tile, "filter")).toBeUndefined();
      }
    });

    it("shows no mark, no symbol and no glow on a tab whose program has reported nothing", () => {
      for (const motion of MOTIONS) {
        const on = view({ motion });
        expect(showing(on), String(motion)).toEqual({
          marks: [],
          symbols: [],
        });
        expect(hasBox(on, "before") || hasBox(on, "after")).toBe(false);
        for (const tile of parts(on.icon, "tts-skin")) {
          expect(declared(on, tile, "filter")).toBeUndefined();
        }
      }
    });

    it.each(STATUSES)("shows the mark of %s, and no other", (status) => {
      const { mark, symbol } = SHOWS[status];
      for (const motion of MOTIONS) {
        expect(showing(view({ motion, status })), String(motion)).toEqual({
          marks: [mark],
          symbols: symbol === null ? [] : [symbol],
        });
      }
    });

    it("says which mark each status has: a dot for done and needs input, an eye for an error, three dots for working, a moon and a check on a grey badge for idle and seen", () => {
      expect(
        Object.fromEntries(
          STATUSES.map((status) => [
            status,
            [SHOWS[status].mark, SHOWS[status].symbol],
          ]),
        ),
      ).toEqual({
        blocked: ["dot", null],
        done: ["dot", null],
        error: ["eye", null],
        idle: ["badge", "moon"],
        seen: ["badge", "check"],
        working: ["dots", null],
      });
    });

    it.each([
      ["idle", "moon"],
      ["seen", "check"],
    ] as const)(
      "always shows %s as a grey badge with a %s, in every scene",
      (status, symbol) => {
        expect(SHOWS[status]).toMatchObject({
          colour: GREY,
          grey: true,
          mark: "badge",
          symbol,
        });
        // Nothing but the status asks for it: no scene has a setting for it.
        for (const motion of MOTIONS) {
          expect(showing(view({ motion, status })), String(motion)).toEqual({
            marks: ["badge"],
            symbols: [symbol],
          });
        }
        for (const over of [
          { light: true },
          { active: true },
          { still: true },
          { size: null },
          { pop: "done" },
          { title: true },
          ...SPLITS.map((split) => ({ split })),
        ] satisfies readonly Partial<Scene>[]) {
          const on = view({ ...over, motion: "animated", status }),
            badge = markOf(on, "badge");
          expect(showing(on), JSON.stringify(over)).toEqual({
            marks: ["badge"],
            symbols: [symbol],
          });
          // Grey, with no light around the tile.
          expect(inherited(on, badge, "--tts-st")).toBe(GREY);
          expect(inherited(on, on.icon, "--tts-glow")).toBeUndefined();
        }
      },
    );

    it("marks both as the settings are at first", () => {
      expect(showing(view({ status: "idle" }))).toEqual({
        marks: ["badge"],
        symbols: ["moon"],
      });
      expect(showing(view({ status: "seen" }))).toEqual({
        marks: ["badge"],
        symbols: ["check"],
      });
    });

    it("gives the grey badge no ring and no hairline, and every other mark both", () => {
      for (const status of STATUSES) {
        const on = view({ status }),
          { grey, mark } = SHOWS[status],
          around = [
            ...parts(markOf(on, mark), "tts-mk-edge"),
            ...parts(markOf(on, mark), "tts-mk-ring"),
          ];
        expect(around, status).toHaveLength(2);
        expect(
          around.map((chain) => shown(on, chain)),
          status,
        ).toEqual(grey ? [false, false] : [true, true]);
        // What is left of a grey badge is its disc.
        expect(
          parts(markOf(on, mark), "tts-mk-ink").every((chain) =>
            shown(on, chain),
          ),
        ).toBe(true);
      }
    });

    it("draws the ring white and the hairline dark in both themes", () => {
      for (const light of [false, true]) {
        const on = view({ light, status: "done" }),
          dot = markOf(on, "dot");
        expect(
          declared(on, one(parts(dot, "tts-mk-ring"), "ring"), "fill"),
        ).toBe("white");
        expect(
          declared(on, one(parts(dot, "tts-mk-edge"), "edge"), "fill"),
        ).toBe("black");
      }
    });
  });

  describe("the colour of a status", () => {
    it.each(STATUSES)("paints the mark of %s in its colour", (status) => {
      const { colour, mark } = SHOWS[status];
      const on = view({ status }),
        inks = parts(markOf(on, mark), "tts-mk-ink"),
        lines = parts(markOf(on, mark), "tts-mk-line");
      expect(inks.length).toBeGreaterThan(0);
      // Every part of a mark that has a colour takes the state's.
      for (const ink of inks) {
        expect(declared(on, ink, "fill")).toBe("var(--tts-st, currentColor)");
        expect(inherited(on, ink, "--tts-st")).toBe(colour);
      }
      for (const line of lines) {
        expect(declared(on, line, "stroke")).toBe(
          "var(--tts-st, currentColor)",
        );
        expect(declared(on, line, "fill")).toBe("none");
      }
      expect(lines).toHaveLength(mark === "eye" ? 1 : 0);
    });

    it("uses the accent for working and done, red for needs input and error, grey for idle and seen", () => {
      expect(
        Object.fromEntries(
          STATUSES.map((status) => [status, SHOWS[status].colour]),
        ),
      ).toEqual({
        blocked: "var(--color-red)",
        done: "var(--interactive-accent)",
        error: "var(--color-red)",
        idle: "var(--text-faint)",
        seen: "var(--text-faint)",
        working: "var(--interactive-accent)",
      });
    });

    it.each(STATUSES)(
      "lights the tile of %s from behind in the colour of its mark, or not at all",
      (status) => {
        const { colour, glow } = SHOWS[status];
        for (const light of [false, true]) {
          const on = view({ light, status }),
            tiles = parts(on.icon, "tts-skin");
          expect(tiles.length).toBeGreaterThan(0);
          for (const tile of tiles) {
            const filter = declared(on, tile, "filter");
            // An image takes no colour: the light is all a state does to it.
            expect(declared(on, tile, "stroke")).toBeUndefined();
            expect(declared(on, tile, "stroke-opacity")).toBeUndefined();
            if (!glow) {
              expect(filter).toBeUndefined();
              continue;
            }
            // A light around the tile's image, of the state's colour and of no other.
            const lights = (filter ?? "").match(
              /drop-shadow\([^()]*(?:\([^()]*\))?[^()]*\)/gu,
            );
            expect(lights?.length).toBeGreaterThan(0);
            expect(lights?.join(" ")).toBe(filter);
            for (const each of lights ?? []) {
              // Around the tile, not to one side of it.
              expect(each).toMatch(
                /^drop-shadow\(0 0 [\d.]+px var\(--tts-glow\)\)$/u,
              );
            }
            expect(inherited(on, tile, "--tts-glow")).toBe(colour);
          }
        }
      },
    );

    it.each(STATUSES)(
      "leaves the tile icon as it is under %s: no rule of a status reaches it",
      (status) => {
        for (const motion of MOTIONS) {
          const on = view({ icon: "tile", motion, status }),
            rest = view({ icon: "tile", motion: null, status: null });
          for (const [index, chain] of within(on.icon).entries()) {
            const before = within(rest.icon)[index] ?? chain;
            for (const property of [
              "display",
              "fill",
              "filter",
              "opacity",
              "stroke",
              "stroke-opacity",
              "transform",
              "animation",
            ]) {
              expect(
                declared(on, chain, property),
                `${String(motion)} ${property}`,
              ).toBe(declared(rest, before, property));
            }
          }
        }
      },
    );

    it("glows for working, done, needs input and error only", () => {
      expect(STATUSES.filter((status) => SHOWS[status].glow).sort()).toEqual([
        "blocked",
        "done",
        "error",
        "working",
      ]);
      // And where no state lights it, nothing names a glow's colour.
      for (const status of [null, "idle", "seen"] as const) {
        const on = view({ status });
        expect(inherited(on, on.icon, "--tts-glow")).toBeUndefined();
      }
    });

    it("lights nothing but the tile's image: no border, no wash, no dashes", () => {
      for (const status of STATUSES) {
        const on = view({ status });
        for (const chain of within(on.icon)) {
          if (!subject(chain).classes.has("tts-skin")) {
            expect(declared(on, chain, "filter")).toBeUndefined();
          }
          for (const property of [
            "stroke-dasharray",
            "stroke-dashoffset",
            "outline",
            "box-shadow",
            "background",
          ]) {
            expect(declared(on, chain, property)).toBeUndefined();
          }
        }
      }
    });
  });

  describe("the tile", () => {
    it("shows one image of the tile in each theme", () => {
      for (const light of [false, true]) {
        const on = view({ light }),
          visible = parts(on.icon, "tts-skin")
            .filter((chain) => shown(on, chain))
            .map((chain) => subject(chain).attributes.get("class"));
        expect(visible).toEqual([
          `tts-skin tts-skin-${light ? "light" : "dark"}`,
        ]);
      }
    });

    it("stands the tile on its shadow in both themes", () => {
      for (const light of [false, true]) {
        const on = view({ light });
        expect(shown(on, one(parts(on.icon, "tts-skin-drop"), "shadow"))).toBe(
          true,
        );
      }
      // The tile icon is lines alone: nothing to cast a shadow, and none is drawn.
      expect(parts([TILE_ICON], "tts-skin-drop")).toHaveLength(0);
    });

    it("draws the prompt in the theme's green made more vivid on the tile with a dark face, and in the text colour on the tile icon", () => {
      for (const light of [false, true]) {
        const on = view({ light }),
          prompt = one(parts(on.icon, "tts-ink"), "prompt"),
          plain = view({ light, plainGreen: true });
        expect(declared(on, prompt, "stroke")).toBe("var(--tts-prompt)");
        // The theme's green with its chroma multiplied: its lightness and
        // its hue stay the green's, so it follows the theme.
        expect(tight(inherited(on, prompt, "--tts-prompt") ?? "")).toBe(VIVID);
        // Where the browser cannot make a colour from another, the green as it is.
        expect(
          inherited(
            plain,
            one(parts(plain.icon, "tts-ink"), "prompt"),
            "--tts-prompt",
          ),
        ).toBe("var(--color-green)");
      }
      // Nothing declared: the icon's own `stroke="currentColor"` holds.
      const lines = view({ icon: "tile" }),
        [, prompt] = lines.icon.at(-1)?.children ?? [];
      expect(prompt?.tag).toBe("g");
      expect(
        prompt === undefined
          ? "no prompt"
          : declared(lines, [...lines.icon, prompt], "stroke"),
      ).toBeUndefined();
    });

    it("makes the green more vivid by one factor, declared once on the icon, and asks for the vivid green only where the browser can make it", () => {
      const factors = READ.filter((rule) =>
          rule.declarations.has("--tts-prompt-chroma"),
        ),
        vivid = READ.filter(
          (rule) =>
            tight(rule.declarations.get("--tts-prompt") ?? "") === VIVID,
        );
      expect(factors).toHaveLength(1);
      expect(vivid).toHaveLength(1);
      for (const rule of [...factors, ...vivid]) {
        expect(rule.selectors.map((selector) => simplesOf(selector))).toEqual([
          [{ kind: "class", name: "tts-set-bezel" }],
        ]);
      }
      expect(factors.map((rule) => rule.at)).toEqual([""]);
      expect(vivid.map((rule) => rule.at)).toEqual([COLOURS]);
      // More vivid, not another colour: a little over the theme's chroma.
      const on = view(),
        factor = Number(inherited(on, on.icon, "--tts-prompt-chroma"));
      expect(factor).toBe(1.2);
      expect(factor).toBeGreaterThan(1);
      expect(factor).toBeLessThan(1.6);
    });

    it("draws the tile icon's square at full strength, as its prompt, in every scene", () => {
      for (const status of [null, ...STATUSES]) {
        for (const light of [false, true]) {
          for (const motion of MOTIONS) {
            const on = view({ icon: "tile", light, motion, status }),
              square = one(parts(on.icon, TILE_ICON_CLASSES.square), "square"),
              [, prompt] = on.icon.at(-1)?.children ?? [],
              label = `${String(status)} ${String(light)} ${String(motion)}`;
            for (const line of [
              square,
              prompt === undefined ? square : [...on.icon, prompt],
            ]) {
              // The icon's own colour and strength: nothing thins, fades
              // or paints a line of it.
              for (const property of [
                "fill",
                "opacity",
                "stroke",
                "stroke-opacity",
              ]) {
                expect(declared(on, line, property), label).toBeUndefined();
              }
            }
          }
        }
      }
    });

    it("is never cut: the only clip is the rounding of a logo that fills the face, to the face's corners", () => {
      const corner = `inset(0 round ${tabIconNumber(programIconFaceCorner())}px)`;
      // Includes declarations inside keyframes and conditional rules.
      expect(css.replace(/\/\*[\s\S]*?\*\//gu, "")).not.toMatch(
        /(?:^|[;{])\s*(?:-webkit-)?(?:clip(?:-path)?|mask(?:-[\w-]+)?)\s*:/iu,
      );
      for (const [icon, root] of [...ICONS, ...PROGRAM_ICONS]) {
        const cut = within([root]).flatMap((chain) => {
          const { tag, attributes } = subject(chain);
          return [...attributes]
            .filter(([key]) => /^(?:clip(?:-path)?|mask(?:-.+)?)$/u.test(key))
            .map(([key, value]) => [tag, attributes.get("class"), key, value]);
        });
        expect(cut, icon).toEqual(
          icon === "cover"
            ? [["image", "tts-face tts-face-icon", "clip-path", corner]]
            : [],
        );
      }
    });

    it("has no dashes anywhere", () => {
      expect(css.replace(/\/\*[\s\S]*?\*\//gu, "")).not.toMatch(
        /stroke-dash|pathLength/u,
      );
      for (const source of [composeTabIcon(), composeTileIcon()]) {
        expect(source).not.toMatch(/stroke-dash|pathLength/u);
      }
    });
  });

  describe("a program's logo on its tile", () => {
    const LOGOS = PROGRAM_ICONS.map(([kind]) => kind),
      /** What the stylesheet does to the tile and the marks of an icon. */
      look = (on: View) => ({
        glow: parts(on.icon, "tts-skin").map((tile) => [
          declared(on, tile, "filter"),
          inherited(on, tile, "--tts-glow"),
        ]),
        marks: showing(on),
        shadow: shown(on, one(parts(on.icon, "tts-skin-drop"), "shadow")),
        tiles: parts(on.icon, "tts-skin")
          .filter((chain) => shown(on, chain))
          .map((chain) => subject(chain).attributes.get("class")),
      });

    it.each(LOGOS)(
      "shows the same marks, glow, shadow and tile image as the terminal's tile, in every state and theme: %s",
      (icon) => {
        for (const light of [false, true]) {
          for (const motion of MOTIONS) {
            for (const status of [null, ...STATUSES]) {
              const label = `${String(light)} ${String(motion)} ${String(status)}`;
              expect(
                look(view({ icon, light, motion, status })),
                label,
              ).toEqual(look(view({ light, motion, status })));
            }
          }
        }
      },
    );

    it.each(LOGOS)(
      "leaves the logo as it is, at its place and size, whatever the tab says: %s",
      (icon) => {
        for (const status of [null, ...STATUSES]) {
          for (const motion of MOTIONS) {
            const on = view({ icon, motion, pointer: true, status }),
              logo = one(parts(on.icon, "tts-face"), "logo");
            expect(shown(on, logo)).toBe(true);
            for (const property of [
              "display",
              "fill",
              "filter",
              "opacity",
              "stroke",
              "transform",
            ]) {
              expect(
                declared(on, logo, property),
                `${String(status)} ${property}`,
              ).toBeUndefined();
            }
          }
        }
      },
    );

    it.each(LOGOS)(
      "has no prompt and no light on its face, so neither the prompt's green nor the pointer's light reaches it: %s",
      (icon) => {
        const on = view({ icon, pointer: true, status: "working" });
        expect(parts(on.icon, "tts-ink")).toHaveLength(0);
        expect(parts(on.icon, "tts-skin-lift")).toHaveLength(0);
        expect(subject(on.icon).classes.has("tts-set-bezel")).toBe(false);
        expect(inherited(on, on.icon, "--tts-prompt")).toBeUndefined();
      },
    );
  });

  describe("the light on the face", () => {
    /** The light of a scene's icon. */
    const lightOf = (on: View): Chain =>
        one(parts(on.icon, "tts-skin-lift"), "the light"),
      /** Every place, theme, motion and status a tab can have. */
      scenes = (over: Partial<Scene> = {}): readonly View[] =>
        SPLITS.flatMap((split) =>
          [false, true].flatMap((light) =>
            MOTIONS.flatMap((motion) =>
              [null, ...STATUSES].map((status) =>
                view({ light, motion, split, status, ...over }),
              ),
            ),
          ),
        ),
      /** How strongly the light shows under the pointer. */
      LIFT = "var(--tts-lift)",
      /** How it fades, where it does. */
      FADE = "opacity 0.15s ease-out";

    it("is not seen at rest, in any place, theme, motion or status", () => {
      for (const on of scenes()) {
        expect(declared(on, lightOf(on), "opacity")).toBe("0");
      }
    });

    it("lights the face while the pointer is on the tab, in every place, theme, motion and status", () => {
      for (const on of scenes({ pointer: true })) {
        expect(declared(on, lightOf(on), "opacity")).toBe(LIFT);
        expect(inherited(on, lightOf(on), "--tts-lift")).toBe("0.16");
      }
    });

    it("lights it on a tab the plugin has not dressed yet, too: the rule asks the tab for nothing", () => {
      const on = view({
        motion: null,
        pointer: true,
        size: null,
        status: null,
      });
      expect(
        [...subject(on.header).attributes.keys()].filter((name) =>
          name.startsWith("data-terminal-"),
        ),
      ).toEqual([]);
      expect(declared(on, lightOf(on), "opacity")).toBe(LIFT);
    });

    it("asks for the pointer as Obsidian does to brighten a tab's icon: on the tab's row, on a device that can hover", () => {
      const lighting = READ.filter(
        (rule) => rule.declarations.get("opacity") === LIFT,
      );
      expect(lighting).toHaveLength(1);
      for (const rule of lighting) {
        expect(rule.at).toBe(HOVER);
        for (const selector of rule.selectors) {
          // From the icon's root, which is the one that has the light.
          expect(selector.compounds[0]?.simples[0]).toEqual({
            kind: "class",
            name: "tts-set-bezel",
          });
          const hovered = simplesOf(selector).flatMap((simple) =>
            simple.kind === "is"
              ? simple.options.map((option) =>
                  option.compounds.map((compound) => compound.simples),
                )
              : [],
          );
          expect(hovered).toEqual([
            [
              [
                { kind: "class", name: "workspace-tab-header-inner" },
                { kind: "hover" },
              ],
              [{ kind: "any" }],
            ],
          ]);
        }
      }
      // Where the device cannot hover, a tap leaves nothing lit.
      const on = view({ pointer: true }),
        touch: View = {
          ...on,
          media: new Set([...on.media].filter((media) => media !== HOVER)),
        };
      expect(declared(touch, lightOf(touch), "opacity")).toBe("0");
    });

    it("is as strong as one value says, and faint", () => {
      const strengths = READ.filter((rule) =>
          rule.declarations.has("--tts-lift"),
        ),
        on = view(),
        strength = Number(inherited(on, lightOf(on), "--tts-lift"));
      expect(strengths).toHaveLength(1);
      expect(strengths.map((rule) => rule.at)).toEqual([""]);
      expect(strength).toBe(0.16);
      expect(strength).toBeGreaterThan(0);
      expect(strength).toBeLessThanOrEqual(0.3);
    });

    it("paints the light in the prompt's colour, lightens what is dark more than what is light, and lets the pointer through", () => {
      for (const on of [...scenes(), ...scenes({ pointer: true })]) {
        const light = lightOf(on);
        expect(declared(on, light, "fill")).toBe("var(--tts-prompt)");
        expect(declared(on, light, "mix-blend-mode")).toBe("screen");
        expect(declared(on, light, "pointer-events")).toBe("none");
        // Nothing else of a light: no line, no glow, no shadow.
        expect(declared(on, light, "stroke")).toBeUndefined();
        expect(declared(on, light, "filter")).toBeUndefined();
        expect(shown(on, light)).toBe(true);
      }
    });

    it("lights nothing of an icon on no tab, and the tile icon has no light", () => {
      const icon = drawn(),
        alone: View = {
          container: [],
          header: [],
          icon: [part("svg", new Map([["class", "svg-icon"]]), [icon]), icon],
          media: new Set([COLOURS, HOVER, MOTION]),
          title: null,
        };
      expect(declared(alone, lightOf(alone), "opacity")).toBe("0");
      expect(declared(alone, lightOf(alone), "transition")).toBeUndefined();
      expect(parts([TILE_ICON], "tts-skin-lift")).toEqual([]);
    });

    it("leaves the prompt, the marks and the glow of a status as they are", () => {
      for (const status of [null, ...STATUSES]) {
        for (const light of [false, true]) {
          const rest = view({ light, status }),
            lit = view({ light, pointer: true, status }),
            label = `${String(status)} ${String(light)}`;
          expect(showing(lit), label).toEqual(showing(rest));
          for (const [index, chain] of within(lit.icon).entries()) {
            if (subject(chain).classes.has("tts-skin-lift")) {
              continue;
            }
            const before = within(rest.icon)[index] ?? chain;
            for (const property of ["display", "fill", "filter", "stroke"]) {
              expect(declared(lit, chain, property), label).toBe(
                declared(rest, before, property),
              );
            }
          }
        }
      }
    });

    it("fades in and out in 0.15 s under Animated where motion is welcome, and comes and goes at once everywhere else", () => {
      for (const motion of MOTIONS) {
        for (const still of [false, true]) {
          for (const pointer of [false, true]) {
            const on = view({ motion, pointer, still, status: "working" });
            expect(
              declared(on, lightOf(on), "transition"),
              `${String(motion)} ${String(still)} ${String(pointer)}`,
            ).toBe(motion === "animated" && !still ? FADE : undefined);
          }
        }
      }
      // A tab whose view is not loaded yet carries no motion: no fade.
      const bare = view({ motion: null, pointer: true, size: null });
      expect(declared(bare, lightOf(bare), "transition")).toBeUndefined();
    });
  });

  describe("motion", () => {
    /** What moves, turns, resizes or fades something over time. */
    const MOVES =
        /^(?:transform(?:-.+)?|translate|rotate|scale|offset(?:-.+)?|animation(?:-.+)?|transition(?:-.+)?|will-change)$/u,
      moving = READ.filter((rule) =>
        [...rule.declarations.keys()].some((property) => MOVES.test(property)),
      ),
      /** What only answers a change: it plays when something else changes, never by itself. */
      ANSWERS = /^transition(?:-.+)?$/u,
      frames = stops(sheet.keyframes.get("tts-dots") ?? ""),
      rtlWorking = view({ motion: "animated", rtl: true, status: "working" }),
      { dots } = TAB_ICON_MARKS;

    /** What a selector asks of the header or its stand-in, as `name=value`. */
    const askedOf = (simples: readonly Simple[]): readonly string[] =>
        simples.flatMap((simple) =>
          simple.kind === "attribute"
            ? [`${simple.name}=${String(simple.value)}`]
            : [],
        ),
      /** The classes a compound names, those in its `:is()` too. */
      classesIn = (simples: readonly Simple[]): readonly string[] =>
        simplesOf({
          compounds: [{ combinator: null, simples }],
          pseudo: null,
        })
          .flatMap((simple) => (simple.kind === "class" ? [simple.name] : []))
          .sort(),
      /**
       * Whether a part moves by itself in a scene: a property that moves is
       * declared on it, other than a transition, which only answers a change.
       */
      moves = (on: View, chain: Chain, pseudo: Pseudo = null): boolean =>
        moving.some((rule) =>
          [...rule.declarations.keys()].some(
            (property) =>
              MOVES.test(property) &&
              !ANSWERS.test(property) &&
              declared(on, chain, property, pseudo) !== undefined,
          ),
        ),
      /** Every part of a scene, and the two boxes of its container, that moves. */
      movingIn = (on: View): readonly string[] => [
        ...within(on.container)
          .filter((chain) => moves(on, chain))
          .map((chain) => [...subject(chain).classes].join(" ")),
        ...(["before", "after"] as const).flatMap((pseudo) =>
          moves(on, on.container, pseudo) ? [`::${pseudo}`] : [],
        ),
        ...(on.title !== null && moves(on, on.title) ? ["title"] : []),
      ],
      /** The keyframes of the mark's own pop; the ring's are the attribute's (`TAB_STATUS_KEYFRAMES.pop`). */
      MARK_POP = "tts-pop",
      popFrames = sheet.keyframes.get(MARK_POP) ?? "",
      ringFrames = sheet.keyframes.get(TAB_STATUS_KEYFRAMES.pop) ?? "",
      /** The statuses a selector names, those inside its `:is()` too. */
      statusesIn = (selector: Complex): readonly (string | null)[] =>
        simplesOf(selector)
          .flatMap((simple) =>
            simple.kind === "attribute" &&
            simple.name === TAB_STATUS_ATTRIBUTES.status
              ? [simple.value]
              : [],
          )
          .sort(),
      POP_STATUSES: readonly ("blocked" | "done" | "error")[] = [
        "done",
        "blocked",
        "error",
      ],
      /** A new mark of a state that asks for the user, as it pops in under Animated. */
      ringing = (
        status: (typeof POP_STATUSES)[number],
        over: Partial<Scene> = {},
      ): View => view({ motion: "animated", pop: status, status, ...over }),
      titleFrames = sheet.keyframes.get(TAB_STATUS_KEYFRAMES.title) ?? "",
      /** The stops of a one-shot animation: when, and what each declares. */
      shots = (
        body: string,
      ): readonly {
        readonly offset: number;
        readonly opacity: number;
        readonly transform: string;
      }[] =>
        Array.from(
          body.matchAll(/(?<offset>[\d.]+)%\s*\{(?<body>[^}]*)\}/gu),
          (match) => {
            const declares = declarations(match.groups?.["body"] ?? "");
            expect([...declares.keys()].sort()).toEqual([
              "opacity",
              "transform",
            ]);
            return {
              offset: Number(match.groups?.["offset"]),
              opacity: Number(declares.get("opacity")),
              transform: declares.get("transform") ?? "",
            };
          },
        );

    it("moves five things only, each under Animated where motion is welcome: the dots' two boxes, the ring and the inside of a new mark, a new title, the light on the face", () => {
      expect(moving.length).toBeGreaterThan(0);
      const kinds = new Set<string>();
      for (const rule of moving) {
        expect(rule.at).toBe(MOTION);
        for (const selector of rule.selectors) {
          const [start, ...rest] = selector.compounds,
            asked = askedOf(start?.simples ?? []),
            last = rest.at(-1)?.simples ?? [];
          expect(asked).toContain(`${TAB_STATUS_ATTRIBUTES.motion}=animated`);
          if (selector.pseudo !== null) {
            // A box of the icon container.
            expect(rest).toHaveLength(1);
            expect(classesIn(last)).toEqual([
              "workspace-tab-header-inner-icon",
            ]);
            if (asked.includes(`${TAB_STATUS_ATTRIBUTES.status}=working`)) {
              // The dots, on a working tab.
              kinds.add("dots");
            } else {
              // The ring of a new mark: only for a state that asks for the
              // user, so never on a working tab, where the dots are.
              kinds.add("ring");
              expect(selector.pseudo).toBe("after");
              expect(asked).toContain(`${TAB_STATUS_ATTRIBUTES.pop}=null`);
              expect(statusesIn(selector)).toEqual([
                "blocked",
                "done",
                "error",
              ]);
            }
          } else if (classesIn(last).includes("tts-skin-lift")) {
            // The light on the face, on a tab: a transition of its opacity
            // and nothing else, so it fades only as the pointer comes or goes.
            kinds.add("lift");
            expect(isTab(start?.simples ?? [])).toBe(true);
            expect(rest).toHaveLength(1);
            expect(classesIn(last)).toEqual(["tts-skin-lift"]);
            expect([...rule.declarations.keys()]).toEqual(["transition"]);
          } else if (asked.includes(`${TAB_STATUS_ATTRIBUTES.pop}=null`)) {
            // A new mark: the group inside the dot or the eye, which has no
            // transform attribute for the stylesheet's to replace.
            kinds.add("pop");
            expect(classesIn(last)).toEqual(["tts-mk-pop"]);
            expect(rest.at(-1)?.combinator).toBe(">");
            expect(classesIn(rest.at(-2)?.simples ?? [])).toEqual([
              "tts-mk-dot",
              "tts-mk-eye",
            ]);
          } else {
            // A new title: Obsidian's title element of a tab.
            kinds.add("title");
            expect(asked).toContain(`${TAB_STATUS_ATTRIBUTES.title}=null`);
            expect(isTab(start?.simples ?? [])).toBe(true);
            expect(rest).toHaveLength(1);
            expect(classesIn(last)).toEqual([
              "workspace-tab-header-inner-title",
            ]);
          }
        }
      }
      expect([...kinds].sort()).toEqual([
        "dots",
        "lift",
        "pop",
        "ring",
        "title",
      ]);
      // Only the light answers a change; everything else plays by itself.
      expect(
        moving
          .filter((rule) =>
            [...rule.declarations.keys()].some((property) =>
              ANSWERS.test(property),
            ),
          )
          .flatMap((rule) => rule.selectors)
          .map((selector) =>
            classesIn(selector.compounds.at(-1)?.simples ?? []),
          ),
      ).toEqual([["tts-skin-lift"]]);
    });

    it("moves nothing at rest, whatever the status and the motion", () => {
      for (const motion of MOTIONS) {
        for (const status of [null, ...STATUSES]) {
          const on = view({ motion, status });
          expect(movingIn(on), `${String(motion)} ${String(status)}`).toEqual(
            motion === "animated" && status === "working"
              ? ["::before", "::after"]
              : [],
          );
        }
      }
    });

    it("pops in only the mark shown, the dot or the eye, under Animated where motion is welcome", () => {
      for (const status of POP_STATUSES) {
        const on = view({ motion: "animated", pop: status, status }),
          { mark } = SHOWS[status],
          popping = parts(on.icon, "tts-mk-pop").filter(
            (chain) => moves(on, chain) && shown(on, chain),
          ),
          group = one(popping, "the group that pops");
        // The one inside the mark the status shows.
        expect(group.at(-2)?.classes.has(`tts-mk-${mark}`)).toBe(true);
        expect(["dot", "eye"]).toContain(mark);
        expect(declared(on, group, "transform-box")).toBe("fill-box");
        expect(declared(on, group, "transform-origin")).toBe("center");
        expect(declared(on, group, "animation")?.split(" ")[0]).toBe(MARK_POP);
        // Nothing else of the icon moves, and the title stays: the ring
        // around the mark is the container's.
        expect(movingIn(on).filter((name) => name !== "tts-mk-pop")).toEqual([
          "::after",
        ]);
        // Not under Still, None or reduced motion.
        for (const over of [
          { motion: "still" },
          { motion: null },
          { still: true },
        ] satisfies readonly Partial<Scene>[]) {
          const off = view({
            motion: "animated",
            pop: status,
            status,
            ...over,
          });
          expect(movingIn(off), JSON.stringify(over)).toEqual([]);
        }
      }
    });

    it("pops a mark in nearly twice its size and faint, shrinks it a little past its size, and settles it, in under half a second", () => {
      const frames = shots(popFrames),
        scales = frames.map((stop) =>
          Number(
            /^scale\((?<scale>[\d.]+)\)$/u.exec(stop.transform)?.groups?.[
              "scale"
            ],
          ),
        ),
        rule = one(
          READ.filter(
            (each) =>
              (each.declarations.get("animation") ?? "").split(" ")[0] ===
              MARK_POP,
          ),
          "the rule that pops",
        ),
        time = millis(rule.declarations.get("animation")?.split(" ")[1]);
      expect(frames.map((stop) => stop.offset)).toEqual(
        [...frames.map((stop) => stop.offset)].sort((a, b) => a - b),
      );
      expect(frames[0]?.offset).toBe(0);
      expect(frames.at(-1)?.offset).toBe(100);
      expect(scales[0]).toBeGreaterThanOrEqual(1.8);
      expect(scales[0]).toBeLessThanOrEqual(2);
      expect(frames[0]?.opacity).toBe(0);
      // Past its size on the way down, then back: a slight overshoot.
      expect(Math.min(...scales)).toBeLessThan(1);
      expect(Math.min(...scales)).toBeGreaterThan(0.85);
      expect(scales.at(-1)).toBe(1);
      expect(frames.at(-1)?.opacity).toBe(1);
      expect(time).toBeGreaterThanOrEqual(350);
      expect(time).toBeLessThanOrEqual(450);
      // The attribute outlasts it: it stays for the ring, which ends later.
      expect(TAB_STATUS_TRANSIENT_TIMEOUTS.pop).toBeGreaterThan(time);
    });

    it("ripples one ring out of a new mark, in its colour, a little after the pop starts, under Animated where motion is welcome", () => {
      for (const status of POP_STATUSES) {
        const on = ringing(status),
          of = (property: string): string | undefined =>
            declared(on, on.container, property, "after"),
          [name, duration, easing, delay, ...more] = (
            of("animation") ?? ""
          ).split(" ");
        expect([hasBox(on, "before"), hasBox(on, "after")], status).toEqual([
          false,
          true,
        ]);
        // Once: no count, so one run.
        expect(name).toBe(TAB_STATUS_KEYFRAMES.pop);
        expect(millis(duration)).toBe(900);
        expect(easing).toBe("ease-out");
        expect(millis(delay)).toBe(150);
        expect(more).toEqual([]);
        // A ring in the colour of the state, and nothing filled.
        expect(of("border")).toBe("calc(2 * var(--tts-u)) solid var(--tts-st)");
        expect(of("border-radius")).toBe("50%");
        expect(of("background")).toBeUndefined();
        expect(of("box-sizing")).toBe("border-box");
        // Not to be seen before it starts or after it ends.
        expect(of("opacity")).toBe("0");
        expect(of("pointer-events")).toBe("none");
        const plain = view({ status });
        expect(inherited(on, on.header, "--tts-st")).toBe(
          inherited(plain, plain.header, "--tts-st"),
        );
        // Not under Still, None or reduced motion, nor without a pop.
        for (const over of [
          { motion: "still" },
          { motion: null },
          { still: true },
          { pop: null },
        ] satisfies readonly Partial<Scene>[]) {
          expect(
            hasBox(ringing(status, over), "after"),
            `${status} ${JSON.stringify(over)}`,
          ).toBe(false);
        }
      }
    });

    it("starts the ring at the mark's outer size around its centre", () => {
      const { cx, cy, edge, radius, ring } = TAB_ICON_MARKS.dot,
        outer = 2 * (radius + ring + edge),
        on = ringing("done"),
        of = (property: string): string | undefined =>
          declared(on, on.container, property, "after"),
        [top = Number.NaN, , , left = Number.NaN] = marginUnits(on, "after", 0),
        width = units(of("width")),
        height = units(of("height"));
      expect(width).toBeCloseTo(outer, 5);
      expect(height).toBe(width);
      expect(left + width / 2).toBeCloseTo(cx, 5);
      expect(top + height / 2).toBeCloseTo(cy, 5);
    });

    it("grows the ring to 2.2 times its size as it fades out, the same in every place", () => {
      expect(shots(ringFrames)).toEqual([
        { offset: 0, opacity: 0.95, transform: "scale(1)" },
        { offset: 100, opacity: 0, transform: "scale(2.2)" },
      ]);
      expect(css).not.toContain("--tts-ping-to");
    });

    it("keeps the ring inside the strip of tabs, which clips 1 px above the tab header, at its largest (measured in Obsidian 1.14.4)", () => {
      const { edge, radius, ring } = TAB_ICON_MARKS.dot,
        end = Number(
          /^scale\((?<scale>[\d.]+)\)$/u.exec(
            shots(ringFrames).at(-1)?.transform ?? "",
          )?.groups?.["scale"],
        ),
        /** The ring's outer radius at its largest, in CSS pixels, on an icon `size` pixels wide. */
        largest = (size: number): number =>
          (radius + ring + edge) * (size / 24) * end;
      // Beside a title the icon is 21 px, and the strip clips 9 px above the
      // mark's centre (measured on a 22 px icon, whose mark sat 0.4 px
      // higher): a ring of 2.64 times lost 1.15 px of its top there, one of
      // 3.13 times 3 px.
      expect(largest(TAB_ICON_SIZE)).toBeCloseTo(8.1, 1);
      expect(largest(TAB_ICON_SIZE)).toBeLessThan(9);
      // In a sidebar the icon is 16 px, and the strip clips 7 px above it.
      expect(largest(16)).toBeLessThan(7);
    });

    it("adds no overflow declaration on a tab in any pop state", () => {
      const properties = ["overflow", "overflow-x", "overflow-y"];
      expect(
        READ.filter(
          (rule) =>
            properties.some((property) => rule.declarations.has(property)) &&
            rule.selectors
              .flatMap(simplesOf)
              .some(
                (simple) =>
                  simple.kind === "attribute" &&
                  simple.name === TAB_STATUS_ATTRIBUTES.pop,
              ),
        ),
      ).toEqual([]);
      for (const status of POP_STATUSES) {
        for (const motion of MOTIONS) {
          for (const context of TAB_CONTEXTS) {
            for (const still of [false, true]) {
              const over = { ...context, motion, still },
                on = ringing(status, over),
                drawing = subject(on.icon.slice(0, -1)),
                label = JSON.stringify({ status, ...over });
              for (const chain of within(on.header)) {
                for (const property of properties) {
                  // Section 8 lets a status mark extend past its SVG in every motion mode.
                  expect(
                    declared(on, chain, property),
                    `${label} ${[...subject(chain).classes].join(" ")} ${property}`,
                  ).toBe(
                    subject(chain) === drawing && property === "overflow"
                      ? "visible"
                      : undefined,
                  );
                }
              }
            }
          }
        }
      }
    });

    it("keeps a pop's attribute until the ring has ended, and not much longer", () => {
      const on = ringing("error"),
        [, duration, , delay] = (
          declared(on, on.container, "animation", "after") ?? ""
        ).split(" "),
        end = millis(delay) + millis(duration);
      expect(TAB_STATUS_TRANSIENT_TIMEOUTS.pop).toBeGreaterThan(end);
      expect(TAB_STATUS_TRANSIENT_TIMEOUTS.pop).toBeLessThan(end + 500);
    });

    it("slides a new title up from below and fades it in, in about a quarter of a second, on a tab under Animated where motion is welcome", () => {
      const frames = shots(titleFrames),
        on = view({ motion: "animated", title: true }),
        title = on.title ?? [],
        animation = declared(on, title, "animation") ?? "",
        time = millis(animation.split(" ")[1]);
      expect(animation.split(" ")[0]).toBe(TAB_STATUS_KEYFRAMES.title);
      expect(time).toBeGreaterThanOrEqual(220);
      expect(time).toBeLessThanOrEqual(260);
      expect(animation).toContain("ease-out");
      expect(TAB_STATUS_TRANSIENT_TIMEOUTS.title).toBeGreaterThan(time);
      expect(TAB_STATUS_TRANSIENT_TIMEOUTS.title).toBeLessThan(time + 500);
      expect(frames.map((stop) => [stop.offset, stop.opacity])).toEqual([
        [0, 0],
        [100, 1],
      ]);
      expect(frames[0]?.transform).toMatch(/^translateY\([1-9]\d*%\)$/u);
      expect(frames.at(-1)?.transform).toBe("translateY(0)");
      expect(movingIn(on)).toEqual(["title"]);
      for (const over of [
        { motion: "still" },
        { motion: null },
        { still: true },
      ] satisfies readonly Partial<Scene>[]) {
        expect(
          movingIn(view({ motion: "animated", title: true, ...over })),
          JSON.stringify(over),
        ).toEqual([]);
      }
    });

    it("has five keyframes rules, and tts-dots changes only transform and opacity", () => {
      const names = [
        "tts-dots",
        "tts-dots-rtl",
        MARK_POP,
        TAB_STATUS_KEYFRAMES.pop,
        TAB_STATUS_KEYFRAMES.title,
      ].sort();
      expect([...sheet.keyframes.keys()].sort()).toEqual(names);
      expect(frames.length).toBeGreaterThan(2);
      for (const stop of frames) {
        // The easing to the next stop is not a change of the box.
        expect(
          stop.properties.filter(
            (property) => property !== "animation-timing-function",
          ),
        ).toEqual(["opacity", "transform"]);
        // A shift along the line of the dots and a size, read in full.
        expect(Number.isNaN(stop.shift) || Number.isNaN(stop.scale)).toBe(
          false,
        );
        expect([0, 1]).toContain(stop.opacity);
      }
      // And the only animations there are, are these.
      const named = new Set(
        READ.flatMap(({ declarations }) => [
          declarations.get("animation")?.split(" ")[0],
          declarations.get("animation-name"),
        ]).filter((name) => name !== undefined),
      );
      expect([...named].sort()).toEqual(names);
    });

    it("allows animation shorthand and longhand properties only in their designated rules", () => {
      const animationRules = sheet.rules.flatMap(({ at, body, selectors }) => {
          const properties = [...declarations(body).keys()].map((property) =>
            property.toLowerCase().replace(/^-webkit-/u, ""),
          );
          return properties
            .filter(
              (property) =>
                property === "animation" || property.startsWith("animation-"),
            )
            .map((property) => ({
              at,
              property,
              selectors: new Set(selectors),
            }));
        }),
        allowed = [
          {
            at: MOTION,
            property: "animation",
            selectors: new Set([
              `${WORKING_HEADER} .workspace-tab-header-inner-icon::before`,
              `${WORKING_HEADER} .workspace-tab-header-inner-icon::after`,
            ]),
          },
          {
            at: MOTION,
            property: "animation",
            selectors: new Set([
              '.workspace-tab-header[data-type="terminal:terminal"][data-terminal-motion="animated"][data-terminal-pop] :is(.tts-mk-dot, .tts-mk-eye) > .tts-mk-pop',
            ]),
          },
          {
            at: MOTION,
            property: "animation",
            selectors: new Set([
              '.workspace-tab-header[data-type="terminal:terminal"][data-terminal-motion="animated"]:is([data-terminal-status="done"], [data-terminal-status="blocked"], [data-terminal-status="error"])[data-terminal-pop] .workspace-tab-header-inner-icon::after',
            ]),
          },
          {
            at: MOTION,
            property: "animation",
            selectors: new Set([
              '.workspace-tab-header[data-type="terminal:terminal"][data-terminal-motion="animated"][data-terminal-title-change] .workspace-tab-header-inner-title',
            ]),
          },
          {
            at: MOTION,
            property: "animation-delay",
            selectors: new Set([
              `${WORKING_HEADER} .workspace-tab-header-inner-icon::after`,
            ]),
          },
          {
            at: MOTION,
            property: "animation-name",
            selectors: new Set(RTL_DOT_SELECTORS),
          },
        ];
      expect(animationRules).toHaveLength(allowed.length);
      expect(animationRules).toEqual(expect.arrayContaining(allowed));
    });

    it("reads signed and exponential CSS times with seconds or milliseconds", () => {
      expect(millis("-384e-2s")).toBe(-3840);
      expect(millis("-3840MS")).toBe(-3840);
      expect(millis("+0.15S")).toBe(150);
      expect(millis("150ms")).toBe(150);
      expect(millis("-0s")).toBe(0);
      for (const time of ["-3.84", "-3.84px", "1m", "", undefined]) {
        expect(() => millis(time), JSON.stringify(time)).toThrow(
          "cannot read animation time",
        );
      }
    });

    it("reads keyframe selector lists and sorts their offsets", () => {
      const offsets = keyframeStops(
        "tO, 4e1%, FROM { opacity: 0; } .5%, +11%, -0% { opacity: 1; }",
      ).map(({ offset }) => offset);
      expect(offsets).toEqual([0, 0, 0.5, 11, 40, 100]);
    });

    it("rejects malformed or out-of-range keyframe selectors", () => {
      for (const selector of [
        "11",
        "11%,",
        "-1%",
        "100.1%",
        "101%",
        "11.%",
        "",
      ]) {
        expect(
          () => keyframeStops(`${selector} { opacity: 1; }`),
          JSON.stringify(selector),
        ).toThrow("cannot read keyframe selector");
      }
    });

    it("mirrors every dot keyframe by reversing only its horizontal shift", () => {
      const ltr = keyframeStops(sheet.keyframes.get("tts-dots") ?? ""),
        rtl = keyframeStops(sheet.keyframes.get("tts-dots-rtl") ?? "");
      expect(rtl).toEqual(
        ltr.map(({ offset, properties }) => ({
          offset,
          properties: new Map(
            [...properties].map(([property, value]) => [
              property,
              property === "transform"
                ? value.replace(
                    /translateX\(-(?<shift>[\d.]+)%\)/gu,
                    "translateX($<shift>%)",
                  )
                : value,
            ]),
          ),
        })),
      );
    });

    it("lights the dots of a working tab under Animated with two boxes", () => {
      const on = view({ motion: "animated", status: "working" });
      expect(showing(on)).toEqual({ marks: ["dots"], symbols: [] });
      expect([hasBox(on, "before"), hasBox(on, "after")]).toEqual([true, true]);
    });

    it("stands the three dots still, all lit and with no box, under Still and None, and where the user asked for less motion", () => {
      const lit = (of: View): readonly (string | undefined)[] =>
        parts(markOf(of, "dots"), "tts-mk-ink").map((chain) =>
          declared(of, chain, "opacity"),
        );
      for (const over of [
        // The user's choice of no motion,
        { motion: "still" },
        { motion: "still", still: true },
        // a header without one (a status is written only under Still
        // or Animated, but a header could carry one from an earlier build),
        { motion: null },
        // and the system's, which goes before a choice of motion.
        { motion: "animated", still: true },
      ] satisfies readonly Partial<Scene>[]) {
        const on = view({ ...over, status: "working" }),
          label = JSON.stringify(over);
        // The same mark as where it moves: three dots, and no badge.
        expect(showing(on), label).toEqual({
          marks: ["dots"],
          symbols: [],
        });
        expect(lit(on), label).toEqual([undefined, undefined, undefined]);
        expect([hasBox(on, "before"), hasBox(on, "after")], label).toEqual([
          false,
          false,
        ]);
        for (const pseudo of ["before", "after"] as const) {
          expect(
            declared(on, on.container, "animation", pseudo),
            label,
          ).toBeUndefined();
        }
      }
      // Where they move, the dots of the icon are faint under the lit ones.
      expect(lit(view({ motion: "animated", status: "working" }))).toEqual([
        "0.3",
        "0.3",
        "0.3",
      ]);
    });

    it.each([
      [
        "working dots",
        RTL_DOT_SELECTORS,
        MOVING,
        "before",
        { "animation-name": "tts-dots-rtl" },
      ],
      ["new-mark ring", [RTL_RING_SELECTOR], ringing("done"), "after", {}],
    ] satisfies readonly (readonly [
      string,
      readonly string[],
      View,
      Pseudo,
      Readonly<Record<string, string>>,
    ])[])(
      "mirrors the %s only in a right-to-left interface where motion is welcome",
      (_label, selectors, on, pseudo, extra) => {
        const rule = ruleWithSelectors(selectors),
          [, right, , left] = physicalSides(on, "margin", pseudo);
        expect(rule.at).toBe(MOTION);
        expect(Object.fromEntries(declarations(rule.body))).toEqual({
          "margin-right": left,
          "margin-left": right,
          ...extra,
        });
      },
    );

    it.each([
      ["first dot box", MOVING, "before", null],
      ["second dot box", MOVING, "after", null],
      ["ring", ringing("done"), "after", null],
      ["right-to-left first dot box", rtlWorking, "before", MOVING],
      ["right-to-left second dot box", rtlWorking, "after", MOVING],
      [
        "right-to-left ring",
        ringing("done", { rtl: true }),
        "after",
        ringing("done"),
      ],
    ] satisfies readonly (readonly [string, View, Pseudo, View | null])[])(
      "fills the 24-unit drawing with the %s margin box",
      (_label, on, pseudo, ltr) => {
        // Lower by one unit so the vertical margins must cancel it out.
        const of = (property: string): string | undefined =>
            declared(on, on.container, property, pseudo),
          [
            top = Number.NaN,
            right = Number.NaN,
            bottom = Number.NaN,
            left = Number.NaN,
          ] = marginUnits(on, pseudo, 1);
        expect(left + units(of("width")) + right).toBeCloseTo(24, 6);
        expect(top + units(of("height")) + bottom).toBeCloseTo(24, 6);
        if (ltr !== null) {
          expect(left).not.toBe(marginUnits(ltr, pseudo, 1)[3]);
        }
      },
    );

    const dotBoxes: readonly NonNullable<Pseudo>[] = ["before", "after"],
      directedDotScenes = TAB_CONTEXTS.flatMap((context) =>
        [false, true].flatMap((rtl) =>
          [false, true].map((active) => ({
            label: `${rtl ? "RTL" : "LTR"} ${JSON.stringify({ ...context, active })}`,
            on: view({
              ...context,
              active,
              motion: "animated",
              rtl,
              status: "working",
            }),
            rtl,
          })),
        ),
      ),
      directedDotBoxes = directedDotScenes.flatMap(({ label, on, rtl }) =>
        dotBoxes.map((pseudo) => ({
          label: `${label} ::${pseudo}`,
          on,
          pseudo,
          rtl,
        })),
      );

    it("uses the matching dot animation in each direction and tab context", () => {
      for (const { label, on, pseudo, rtl } of directedDotBoxes) {
        expect(animationName(on, pseudo), label).toBe(
          rtl ? "tts-dots-rtl" : "tts-dots",
        );
      }
    });

    it("sets z-index: 1 on the shared working dot rule", () => {
      const rule = ruleWithSelectors(
        dotBoxes.map(
          (pseudo) =>
            `${WORKING_HEADER} .workspace-tab-header-inner-icon::${pseudo}`,
        ),
      );
      expect(declarations(rule.body).get("z-index")).toBe("1");
    });

    it.each(["left-to-right", "right-to-left"])(
      "raises both dot boxes above the rest of the tab in every %s tab context",
      (direction) => {
        const rtl = direction === "right-to-left";
        for (const { label, on, pseudo } of directedDotBoxes.filter(
          (box) => box.rtl === rtl,
        )) {
          expect(declared(on, on.container, "z-index", pseudo), label).toBe(
            "1",
          );
        }
      },
    );

    it("keeps stacking-context properties off the working icon container", () => {
      const stackingProperties =
        /^(?:z-index|isolation|contain|opacity|filter|backdrop-filter|will-change|transform|perspective|mix-blend-mode|clip-path|mask|container-type)$/iu;
      for (const { label, on } of directedDotScenes) {
        expect(
          declaredProperty(on, on.container, stackingProperties),
          label,
        ).toBeUndefined();
      }
    });

    it("leaves the ring at its default stacking level in either direction and every tab context", () => {
      for (const status of POP_STATUSES) {
        for (const context of TAB_CONTEXTS) {
          for (const rtl of [false, true]) {
            const on = ringing(status, { ...context, rtl }),
              label = JSON.stringify({ status, ...context, rtl });
            expect(
              declared(on, on.container, "z-index", "after"),
              label,
            ).toBeUndefined();
          }
        }
      }
    });

    it("puts all three lit positions over their matching dots in either direction", () => {
      const drawingWidth = 24,
        lastDot = place(subject(markOf(MOVING, "dots"))).x,
        // One box visits the first, third and second dot in that order.
        pitchesFromLast = [2, 0, 1];
      for (const { on, rtl } of [
        { on: MOVING, rtl: false },
        { on: rtlWorking, rtl: true },
      ]) {
        for (const pseudo of dotBoxes) {
          const name = animationName(on, pseudo) ?? "",
            lit = stops(sheet.keyframes.get(name) ?? "").filter(
              (stop) => stop.opacity === 1,
            );
          expect(lit).toHaveLength(pitchesFromLast.length);
          for (const [index, pitch] of pitchesFromLast.entries()) {
            const dot = lastDot - pitch * dots.pitch,
              centre =
                horizontalCentre(on, pseudo) +
                (lit[index]?.shift ?? Number.NaN) * LIT.width;
            expect(
              centre,
              `${name} ::${pseudo} at lit stop ${String(index + 1)}`,
            ).toBeCloseTo(rtl ? drawingWidth - dot : dot, 4);
          }
        }
      }
    });

    it("centres both dot boxes at 3 units in every right-to-left tab context", () => {
      for (const context of TAB_CONTEXTS) {
        const on = view({
          ...context,
          motion: "animated",
          rtl: true,
          status: "working",
        });
        for (const pseudo of dotBoxes) {
          expect(
            horizontalCentre(on, pseudo),
            `${JSON.stringify(context)} ::${pseudo}`,
          ).toBeCloseTo(3, 6);
        }
      }
    });

    it("centres the ring at 3 units for every new mark in right-to-left tabs", () => {
      for (const status of POP_STATUSES) {
        for (const context of TAB_CONTEXTS) {
          const on = ringing(status, { ...context, rtl: true });
          expect(
            horizontalCentre(on, "after"),
            JSON.stringify({ status, ...context }),
          ).toBeCloseTo(3, 6);
        }
      }
    });

    it("centres the moving boxes at 21 units in every left-to-right tab context", () => {
      for (const context of TAB_CONTEXTS) {
        const on = view({
          ...context,
          motion: "animated",
          rtl: false,
          status: "working",
        });
        for (const pseudo of dotBoxes) {
          expect(
            horizontalCentre(on, pseudo),
            `${JSON.stringify(context)} ::${pseudo}`,
          ).toBeCloseTo(21, 6);
        }
        for (const status of POP_STATUSES) {
          const ring = ringing(status, { ...context, rtl: false });
          expect(
            horizontalCentre(ring, "after"),
            JSON.stringify({ status, ...context }),
          ).toBeCloseTo(21, 6);
        }
      }
    });

    it("takes the moving boxes out of the tab's rounded clip", () => {
      const found = READ.filter(
          (rule) => rule.declarations.get("position") === "static",
        ),
        rule = one(found, "the rule that declares position: static"),
        selector = one(rule.selectors, "its selector"),
        [start, ...more] = selector.compounds;
      expect(rule.at).toBe(MOTION);
      expect([...rule.declarations]).toEqual([["position", "static"]]);
      // The container itself, not one of its boxes, on a real tab header only.
      expect(selector.pseudo).toBeNull();
      expect(isTab(start?.simples ?? [])).toBe(true);
      // Under Animated, where a box moves: the dots of a working program,
      // or the ring of a new mark.
      const [motion, either, ...others] = start?.simples.slice(2) ?? [];
      expect(motion).toEqual({
        kind: "attribute",
        name: TAB_STATUS_ATTRIBUTES.motion,
        value: "animated",
      });
      expect(others).toEqual([]);
      expect(
        either?.kind === "is" ? either.options.map(simplesOf) : either,
      ).toEqual([
        [
          {
            kind: "attribute",
            name: TAB_STATUS_ATTRIBUTES.status,
            value: "working",
          },
        ],
        [{ kind: "attribute", name: TAB_STATUS_ATTRIBUTES.pop, value: null }],
      ]);
      expect(more).toEqual([
        {
          combinator: " ",
          simples: [{ kind: "class", name: "workspace-tab-header-inner-icon" }],
        },
      ]);
      expect(
        simplesOf(selector).filter(
          (simple) => simple.kind === "class" && simple.name.startsWith("tts-"),
        ),
      ).toEqual([]);

      for (const context of TAB_CONTEXTS) {
        const on = view({ ...context, motion: "animated", status: "working" });
        expect(
          declared(on, on.container, "position"),
          JSON.stringify(context),
        ).toBe("static");
      }
      // Nothing above the container is made a frame in its place, or a clip.
      const on = view({ motion: "animated", status: "working" });
      for (
        let length = on.header.length;
        length < on.container.length;
        length++
      ) {
        const chain = on.container.slice(0, length);
        expect(declared(on, chain, "position")).toBeUndefined();
        expect(declared(on, chain, "overflow")).toBeUndefined();
      }
    });

    it("keeps the container the frame of its boxes everywhere else", () => {
      const frame = (over: Partial<Scene>): string | undefined => {
        const on = view(over);
        return declared(on, on.container, "position");
      };
      for (const split of SPLITS) {
        // Reduced motion: no boxes at all.
        expect(
          frame({ motion: "animated", split, status: "working", still: true }),
        ).toBe("relative");
      }
      for (const status of [null, ...STATUSES]) {
        for (const motion of MOTIONS) {
          if (status === "working" && motion === "animated") {
            continue;
          }
          expect(
            frame({ motion, status }),
            `${String(status)} ${String(motion)}`,
          ).toBe("relative");
        }
      }
    });

    it("lowers only the drawing with physical margins while a box moves in the root split", () => {
      const rule = one(
          READ.filter(
            ({ declarations, selectors }) =>
              selectors.some(({ pseudo }) => pseudo === null) &&
              [...declarations.keys()].some((name) =>
                /^margin(?:-|$)/u.test(name),
              ),
          ),
          "the rule that gives an element margins",
        ),
        selector = one(rule.selectors, "the selector that lowers the drawing");
      expect(selector.compounds.at(-1)).toEqual({
        combinator: ">",
        simples: [{ kind: "class", name: "svg-icon" }],
      });
      expect([...rule.declarations]).toEqual([
        ["margin-top", CARRIED_TOP],
        ["margin-bottom", CARRIED_BOTTOM],
      ]);

      const contexts: readonly Partial<Scene>[] = [
          ...TAB_CONTEXTS,
          { size: null, split: "mod-root" },
        ],
        scenes = [
          ...[null, ...STATUSES].map((status) => ({ pop: null, status })),
          ...POP_STATUSES.map((status) => ({ pop: status, status })),
        ];
      for (const context of contexts) {
        for (const { pop, status } of scenes) {
          for (const motion of MOTIONS) {
            for (const still of [false, true]) {
              const scene = { ...context, motion, pop, status, still },
                on = view(scene),
                drawing = on.icon.slice(0, -1),
                lowered =
                  context.split === "mod-root" &&
                  context.size !== null &&
                  !still &&
                  motion === "animated" &&
                  (status === "working" || pop !== null),
                label = JSON.stringify(scene);
              expect(
                declaredProperty(on, on.container, /^margin(?:-|$)/u),
                label,
              ).toBeUndefined();
              expect(declared(on, drawing, "margin-top"), label).toBe(
                lowered ? CARRIED_TOP : undefined,
              );
              expect(declared(on, drawing, "margin-bottom"), label).toBe(
                lowered ? CARRIED_BOTTOM : undefined,
              );
              if (lowered) {
                expect(declared(on, on.container, "--tts-down"), label).toBe(
                  LOWERING,
                );
              }
              for (const property of [
                "inset",
                "position",
                "top",
                "transform",
                "translate",
                "z-index",
              ]) {
                expect(
                  declared(on, drawing, property),
                  `${label} ${property}`,
                ).toBeUndefined();
              }
            }
          }
        }
      }
    });

    it("uses the ring's static position only while a pop plays under Animated", () => {
      const off: readonly Partial<Scene>[] = [
        { pop: null },
        { motion: "still" },
        { motion: null },
        { still: true },
      ];
      for (const status of POP_STATUSES) {
        for (const context of TAB_CONTEXTS) {
          const on = ringing(status, context),
            label = JSON.stringify({ status, ...context });
          expect(declared(on, on.container, "position"), label).toBe("static");
          expect(declared(on, on.container, "position", "after"), label).toBe(
            "absolute",
          );
          expectStaticBoxEdges(on, "after", label);
          expect(physicalSides(on, "margin", "after"), label).toEqual([
            "calc(-1.2 * var(--tts-u) + var(--tts-down, 0px))",
            "calc(-1.2 * var(--tts-u))",
            "calc(16.8 * var(--tts-u) - var(--tts-down, 0px))",
            "calc(16.8 * var(--tts-u))",
          ]);
          for (const over of off) {
            const plain = ringing(status, { ...context, ...over });
            expect(
              declared(plain, plain.container, "position"),
              `${label} ${JSON.stringify(over)}`,
            ).toBe("relative");
          }
        }
      }
    });

    it("places and sizes both dot boxes by their static position in every tab context", () => {
      for (const context of TAB_CONTEXTS) {
        const on = view({ ...context, motion: "animated", status: "working" });
        for (const pseudo of ["before", "after"] as const) {
          const label = `${JSON.stringify(context)} ::${pseudo}`,
            of = (property: string): string | undefined =>
              declared(on, on.container, property, pseudo);
          expect(hasBox(on, pseudo), label).toBe(true);
          expect(of("position"), label).toBe("absolute");
          expectStaticBoxEdges(on, pseudo, label);
          expect(
            declaredProperty(
              on,
              on.container,
              /^border(?!-radius$)(?:-|$)/u,
              pseudo,
            ),
            `${label} border`,
          ).toBeUndefined();
          expect(physicalSides(on, "margin", pseudo), label).toEqual([
            "calc(1.339 * var(--tts-u) + var(--tts-down, 0px))",
            "calc(1.339 * var(--tts-u))",
            "calc(19.339 * var(--tts-u) - var(--tts-down, 0px))",
            "calc(19.339 * var(--tts-u))",
          ]);
          expect(units(of("width")), label).toBe(LIT.width);
          expect(units(of("height")), label).toBe(LIT.height);
        }
      }
    });

    it("moves nothing for any other status, nor without loop", () => {
      for (const status of [null, ...STATUSES]) {
        for (const motion of MOTIONS) {
          if (status === "working" && motion === "animated") {
            continue;
          }
          const on = view({ motion, status });
          expect(
            [hasBox(on, "before"), hasBox(on, "after")],
            `${String(status)} ${String(motion)}`,
          ).toEqual([false, false]);
        }
        // Loop changes no mark, a working program's neither: it only sets
        // those dots moving.
        expect(showing(view({ motion: "animated", status }))).toEqual(
          showing(view({ motion: "still", status })),
        );
      }
    });

    it("puts the two boxes around the last dot's centre, as large as a lit dot", () => {
      const last = place(
          subject(one(parts(MOVING.icon, "tts-mk-dots"), "dots")),
        ),
        [top = Number.NaN, , , left = Number.NaN] = LIT.margins;
      // One unit of the drawing, at whatever size the icon is drawn.
      expect(declared(MOVING, MOVING.container, "--tts-u")).toBe(
        "calc(var(--icon-size) / 24)",
      );
      expect(LIT.width).toBeCloseTo(2 * dots.radius * dots.peak, 6);
      expect(LIT.height).toBe(LIT.width);
      expect(left + LIT.width / 2).toBeCloseTo(last.x, 6);
      expect(top + LIT.height / 2).toBeCloseTo(last.y, 6);
      const boxes: readonly Pseudo[] = ["before", "after"];
      for (const pseudo of boxes) {
        const of = (property: string): string | undefined =>
          declared(MOVING, MOVING.container, property, pseudo);
        // A disc of the state's colour, which takes no click from the tab.
        expect(of("border-radius")).toBe("50%");
        expect(of("background")).toBe("var(--tts-st)");
        expect(inherited(MOVING, MOVING.container, "--tts-st")).toBe(ACCENT);
        expect(of("pointer-events")).toBe("none");
        // Not seen until the animation shows it.
        expect(of("opacity")).toBe("0");
      }
    });

    it("runs a round of 7.68 s for ever, the second box half a round behind the first", () => {
      const round = (pseudo: Pseudo): string | undefined =>
        declared(MOVING, MOVING.container, "animation", pseudo);
      expect(round("before")).toBe("tts-dots 7.68s infinite");
      expect(round("after")).toBe(round("before"));
      expect(millis(animationTime(MOVING, "before", "animation-delay"))).toBe(
        0,
      );
      expect(
        millis(animationTime(MOVING, "after", "animation-delay")),
      ).toBeCloseTo(-3840, 6);
    });

    it("steps a box one and two pitches to the left, and rests it at the size of a dot at rest", () => {
      const pitch = dots.pitch / LIT.width,
        shifts = [...new Set(frames.map((stop) => stop.shift))].sort(
          (left, right) => left - right,
        ),
        scales = [...new Set(frames.map((stop) => stop.scale))].sort(
          (left, right) => left - right,
        );
      // As a part of the box's own width, which is what a percentage in `translateX` is.
      expect(shifts).toHaveLength(3);
      expect(shifts[0]).toBeCloseTo(-2 * pitch, 4);
      expect(shifts[1]).toBeCloseTo(-pitch, 4);
      expect(shifts[2]).toBe(0);
      expect(scales).toHaveLength(2);
      expect(scales[0]).toBeCloseTo(dots.rest / dots.peak, 3);
      expect(scales[1]).toBe(1);
      // At rest a box is as large as the faint dot under it.
      const resting = number(
        one(
          subject(one(parts(MOVING.icon, "tts-mk-dots"), "dots"))
            .children.filter((child) => child.tag === "circle")
            .slice(-1),
          "last dot",
        ),
        "r",
      );
      expect(
        Math.abs(((scales[0] ?? Number.NaN) * LIT.width) / 2 - resting),
      ).toBeLessThan(0.011);
    });

    it("lights a dot at its full size, and steps to another only while the box cannot be seen", () => {
      const lit = frames.filter((stop) => stop.opacity === 1);
      // Each of the three dots once in a round.
      expect(lit.map((stop) => stop.shift).sort()).toEqual(
        [...new Set(frames.map((stop) => stop.shift))].sort(),
      );
      for (const stop of lit) {
        expect(stop.scale).toBe(1);
      }
      for (const stop of frames.filter((each) => each.opacity === 0)) {
        expect(stop.scale).toBeLessThan(1);
      }
      frames.slice(1).forEach((stop, index) => {
        const before = frames[index];
        if (before && before.shift !== stop.shift) {
          expect([before.opacity, stop.opacity], String(stop.offset)).toEqual([
            0, 0,
          ]);
        }
      });
      // A round ends as it begins.
      expect(frames[0]?.offset).toBe(0);
      expect(frames.at(-1)?.offset).toBe(100);
      expect({ ...frames.at(-1), offset: 0, properties: [] }).toEqual({
        ...frames[0],
        properties: [],
      });
    });

    it("interleaves six evenly spaced dot peaks per round in reading order in either direction", () => {
      const drawingWidth = 24,
        lastDot = place(subject(markOf(MOVING, "dots"))).x,
        pitchesFromLast = [2, 1, 0, 2, 1, 0];
      for (const { label, on, rtl } of directedDotScenes) {
        const peaks = dotBoxes
          .flatMap((pseudo) => {
            const duration = millis(
              animationTime(on, pseudo, "animation-duration"),
            );
            expect(duration, `${label} ::${pseudo}`).toBe(7680);
            const name = animationName(on, pseudo) ?? "",
              delay =
                millis(animationTime(on, pseudo, "animation-delay")) / duration,
              centre = horizontalCentre(on, pseudo),
              width = units(declared(on, on.container, "width", pseudo));
            return stops(sheet.keyframes.get(name) ?? "")
              .filter((stop) => stop.opacity === 1)
              .map((stop) => ({
                at: (((stop.offset / 100 + delay) % 1) + 1) % 1,
                centre: centre + stop.shift * width,
              }));
          })
          .sort((left, right) => left.at - right.at);
        expect(peaks, label).toHaveLength(pitchesFromLast.length);
        for (const [index, pitch] of pitchesFromLast.entries()) {
          const peak = peaks[index],
            next = peaks[(index + 1) % peaks.length],
            dot = lastDot - pitch * dots.pitch,
            gap = (next?.at ?? Number.NaN) - (peak?.at ?? Number.NaN),
            at = `${label} peak ${String(index + 1)}`;
          expect(peak?.centre, at).toBeCloseTo(
            rtl ? drawingWidth - dot : dot,
            4,
          );
          // A sixth of a round apart, including the step to the next round.
          expect(((gap % 1) + 1) % 1, at).toBeCloseTo(1 / 6, 2);
        }
      }
    });

    it("leaves the three dots under the boxes faint", () => {
      const inks = parts(markOf(MOVING, "dots"), "tts-mk-ink");
      expect(inks).toHaveLength(3);
      for (const ink of inks) {
        const opacity = Number(declared(MOVING, ink, "opacity"));
        expect(opacity).toBeGreaterThan(0);
        expect(opacity).toBeLessThan(0.5);
      }
    });
  });

  describe("the size and the place of the icon", () => {
    const SIDES = [
      "mod-left-split",
      "mod-primary-split",
      "mod-right-split",
      "mod-secondary-split",
    ] as const;

    it("has one rule of a size, for the one size the plugin writes", () => {
      const sized = READ.flatMap((rule) =>
        rule.selectors.flatMap(simplesOf).flatMap((simple) =>
          simple.kind === "attribute" &&
          simple.name === TAB_STATUS_ATTRIBUTES.size &&
          // Without a value it only asks whether the tab carries a size.
          simple.value !== null
            ? [simple.value]
            : [],
        ),
      );
      expect(sized).toEqual([String(TAB_ICON_SIZE)]);
      expect(TAB_ICON_SIZE).toBe(21);
    });

    it("has no size for a header without the attribute", () => {
      const sizing = READ.filter((rule) => rule.declarations.has("--tts-size"));
      expect(sizing).toHaveLength(1);
      for (const rule of sizing) {
        for (const selector of rule.selectors) {
          expect(
            simplesOf(selector).some(
              (simple) =>
                simple.kind === "attribute" &&
                simple.name === TAB_STATUS_ATTRIBUTES.size &&
                simple.value !== null,
            ),
            JSON.stringify(selector),
          ).toBe(true);
        }
      }
    });

    it("draws the icon at 21 px where the tab has a title, whatever Program status says", () => {
      for (const motion of MOTIONS) {
        for (const status of [null, ...STATUSES]) {
          const on = view({ motion, status });
          expect(inherited(on, on.container, "--tts-size")).toBe("21px");
          // The size is the icon's.
          expect(declared(on, on.container, "--icon-size")).toMatch(
            /^var\(--tts-size, /u,
          );
        }
      }
    });

    it("gives a tab without a size none, and one with a size it does not know Obsidian's and two pixels", () => {
      const tab = view({ size: null }),
        other = view({ size: 18 });
      // Only the plugin writes a size, on every terminal tab it has gone over.
      expect(inherited(tab, tab.container, "--tts-size")).toBeUndefined();
      expect(declared(tab, tab.container, "--icon-size")).toBeUndefined();
      expect(declared(tab, tab.container, "position")).toBeUndefined();
      expect(inherited(other, other.container, "--tts-size")).toBeUndefined();
      expect(declared(other, other.container, "--icon-size")).toBe(
        "var(--tts-size, calc(var(--icon-xs, 14px) + 2px))",
      );
    });

    it("sizes and places the tile icon of Program status None as it does the tab icon, from the header and the container alone", () => {
      const PROPERTIES = [
        "--icon-size",
        "--tts-down",
        "--tts-u",
        "position",
        "top",
      ] as const;
      for (const split of ["mod-root", ...SIDES] as const) {
        // What a tab under None carries: the size, and nothing of a status.
        const tile = view({
            icon: "tile",
            motion: null,
            split,
            status: null,
          }),
          bezel = view({ motion: null, split, status: null }),
          where = split;
        for (const property of PROPERTIES) {
          expect(declared(tile, tile.container, property), where).toBe(
            declared(bezel, bezel.container, property),
          );
        }
        expect(inherited(tile, tile.container, "--tts-size"), where).toBe(
          inherited(bezel, bezel.container, "--tts-size"),
        );
      }
      // Beside a title: 21 px, and a little lower.
      const on = view({ icon: "tile", motion: null, status: null });
      expect(inherited(on, on.container, "--tts-size")).toBe("21px");
      expect(declared(on, on.container, "--icon-size")).toMatch(
        /^var\(--tts-size, /u,
      );
      expect(declared(on, on.container, "top")).toBe("var(--tts-down)");
    });

    it("sets the icon a little lower beside a title, by layout", () => {
      const on = view();
      // Layout, not a transform: the icon stays on whole device pixels.
      expect(declared(on, on.container, "--tts-down")).toBe(LOWERING);
      expect(declared(on, on.container, "top")).toBe("var(--tts-down)");
      expect(declared(on, on.container, "position")).toBe("relative");
    });

    it.each(SIDES)(
      "leaves a tab in a sidebar (%s) at Obsidian's size, and tells the container that size",
      (split) => {
        // Obsidian sets `--icon-size: var(--icon-m)` on the drawing itself
        // there, in a box that cuts off anything larger. The container must
        // agree, or the two boxes are laid out for another size.
        for (const motion of MOTIONS) {
          const on = view({ motion, split });
          expect(declared(on, on.container, "--icon-size")).toBe(
            "var(--icon-m, 16px)",
          );
          expect(declared(on, on.container, "top")).toBeUndefined();
          expect(inherited(on, on.icon, "--tts-down")).toBeUndefined();
          // The boxes are still counted in units of that size.
          expect(declared(on, on.container, "--tts-u")).toBe(
            "calc(var(--icon-size) / 24)",
          );
        }
      },
    );
  });

  describe("an inactive tab", () => {
    it("fades the tile and not the mark, once the tab has a status", () => {
      for (const status of STATUSES) {
        const on = view({ status });
        // The container, which Obsidian fades, stays at full strength.
        for (const property of [
          "--icon-opacity",
          "--icon-opacity-hover",
          "--icon-opacity-active",
        ]) {
          expect(declared(on, on.container, property)).toBe("1");
        }
        // The fade is on the terminal group, and nowhere in the marks.
        expect(
          declared(on, one(parts(on.icon, "tts-t"), "terminal"), "opacity"),
        ).toBe("var(--tts-o, 1)");
        expect(inherited(on, on.icon, "--tts-o")).toBe(
          "var(--icon-opacity, 0.85)",
        );
        expect(
          declared(on, one(parts(on.icon, "tts-m"), "marks"), "opacity"),
        ).toBeUndefined();
        // A mark reaches past the icon's box and is not cut off there.
        expect(declared(on, on.icon.slice(0, -1), "overflow")).toBe("visible");
      }
    });

    it("leaves a tab without a status to Obsidian", () => {
      const on = view();
      expect(declared(on, on.container, "--icon-opacity")).toBeUndefined();
      expect(
        declared(on, one(parts(on.icon, "tts-t"), "terminal"), "opacity"),
      ).toBeUndefined();
      expect(declared(on, on.icon.slice(0, -1), "overflow")).toBeUndefined();
    });

    it("draws the tile of the active tab at the strength Obsidian gives an active tab's icon: full in a sidebar, as the others beside a title", () => {
      for (const split of [
        "mod-primary-split",
        "mod-secondary-split",
        "mod-left-split",
        "mod-right-split",
      ] as const) {
        const on = view({ active: true, split, status: "done" });
        expect(inherited(on, on.icon, "--tts-o"), split).toBe(
          "var(--icon-opacity-active, 1)",
        );
      }
      // Beside a title Obsidian does not brighten the active tab's icon, so
      // the tile must not brighten when a status arrives.
      const on = view({ active: true, status: "done" });
      expect(inherited(on, on.icon, "--tts-o")).toBe(
        "var(--icon-opacity, 0.85)",
      );
    });
  });
});
