/**
 * Unit tests for `src/terminal/tab-faces.ts`: the program logos a terminal
 * tab shows for the program in its foreground. The data was generated; these
 * check what the icon code and the rules for a tab icon rely on, whatever
 * logo is put in, and that the file's header records where each logo came
 * from, its licence and the decision to ship it.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TAB_FACES } from "../../../src/terminal/tab-faces.js";

/** The source of the module, for its header. */
const SOURCE = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../../../src/terminal/tab-faces.ts",
    ),
    "utf8",
  ),
  /** The doc comment the file begins with. */
  HEADER = /^\/\*\*[\s\S]*?\*\//u.exec(SOURCE)?.[0] ?? "";

const PREFIX = "data:image/svg+xml;base64,",
  /** How the one logo that exists only as a picture is embedded: a WebP. */
  PICTURE_PREFIX = "data:image/webp;base64,",
  cases = Object.entries(TAB_FACES).map(
    ([name, face]) => [name, face] satisfies [string, unknown],
  ),
  /** The logos that are SVG documents: all but the pictures. */
  drawings = cases.filter(([, face]) => face.href.startsWith(PREFIX)),
  /** The logos that are pictures. */
  pictures = cases.filter(([, face]) => face.href.startsWith(PICTURE_PREFIX));

/** The SVG document a face embeds. */
function document(href: string): string {
  return Buffer.from(href.slice(PREFIX.length), "base64").toString("utf8");
}

/** The parts of a WebP file, in order: each part's four-letter name and where its data begins. */
function webpParts(
  file: Buffer,
): readonly { readonly at: number; readonly name: string }[] {
  const parts: { at: number; name: string }[] = [];
  let at = 12;
  while (at + 8 <= file.length) {
    const size = file.readUInt32LE(at + 4);
    parts.push({ at: at + 8, name: file.toString("latin1", at, at + 4) });
    // A part of odd size is followed by one byte of padding.
    at += 8 + size + (size % 2);
  }
  return parts;
}

/**
 * What a logo must not bring. The script that generated the data refused the
 * same; this checks the file it wrote.
 */
const NAMESPACE = "http://www.w3.org/2000/svg",
  /** The addresses a file may name: names of namespaces, from which nothing is fetched. */
  NAMESPACES: readonly string[] = [NAMESPACE, "http://www.w3.org/1999/xlink"],
  UNEXPECTED: readonly (readonly [string, RegExp])[] = [
    [
      // With a namespace prefix or without: `<s:animate>` moves as `<animate>` does.
      "an element that runs, embeds, links or moves",
      /<(?:[\w.-]+:)?(?:script|foreignObject|iframe|image|use|style|animate\w*|set|a)\b/iu,
    ],
    ["a handler", /\son[a-z]+\s*=/iu],
    ["an import", /@import/iu],
  ];

/**
 * What in an SVG document would run, move or load something; nothing, for
 * a still drawing that keeps to itself. An image runs no script and loads
 * nothing in Chromium, so most of this is tidiness. Animation is not: SMIL
 * and CSS animation do run inside an image, where the stylesheet's rule that
 * nothing in a tab icon keeps moving cannot reach.
 */
function unexpected(svg: string): readonly string[] {
  const outside = (
    pattern: RegExp,
    allowed: (target: string) => boolean,
  ): readonly string[] =>
    Array.from(svg.matchAll(pattern), (match) => match[1] ?? "").filter(
      (target) => !allowed(target),
    );
  return [
    ...UNEXPECTED.filter(([, pattern]) => pattern.test(svg)).map(
      ([what]) => what,
    ),
    // The only addresses are names of namespaces; every other reference stays inside the document.
    ...outside(/(https?:\/\/[^"')\s<]+)/gu, (url) => NAMESPACES.includes(url)),
    ...outside(/\bhref\s*=\s*["']([^"']*)/gu, (target) =>
      target.startsWith("#"),
    ),
    ...outside(/url\(\s*["']?([^)"']*)/gu, (target) => target.startsWith("#")),
  ];
}

/**
 * What keeps an SVG document from being read as XML, as far as a rewrite of
 * its text could break it: a tag that does not close or closes another, an
 * attribute twice on one tag, a `<` inside a value, text that is not markup.
 * The build rewrites the files as text; a document that cannot be read
 * draws nothing, and nothing else here would notice.
 */
function malformed(svg: string): readonly string[] {
  const found: string[] = [],
    open: string[] = [],
    tag =
      /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/gu;
  let at = 0;
  for (const match of svg.matchAll(tag)) {
    const [whole, closing = "", name = "", attributes = "", empty = ""] = match,
      between = svg.slice(at, match.index);
    if (/[<>]/u.test(between)) {
      found.push(`not a tag: ${between.slice(0, 40)}`);
    }
    at = match.index + whole.length;
    if (closing) {
      if (open.pop() !== name) {
        found.push(`</${name}> closes nothing`);
      }
      continue;
    }
    const names = Array.from(
      attributes.matchAll(/\s([\w:.-]+)\s*=/gu),
      ([, attribute = ""]) => attribute,
    );
    if (new Set(names).size !== names.length) {
      found.push(`an attribute twice on <${name}>`);
    }
    if (!empty) {
      open.push(name);
    }
  }
  if (/[<>]/u.test(svg.slice(at))) {
    found.push(`not a tag: ${svg.slice(at, at + 40)}`);
  }
  return [...found, ...open.map((name) => `<${name}> is not closed`)];
}

describe("TAB_FACES", () => {
  it("has 58 logos", () => {
    expect(Object.keys(TAB_FACES)).toHaveLength(58);
  });

  it("holds the main coding agents and Obsidian", () => {
    for (const name of [
      "claude",
      "obsidian",
      "openai",
      "githubcopilot",
      "opencode",
      "pi",
      "omp",
      "deepseek",
      "cursor",
      "geminicli",
    ]) {
      expect(Object.keys(TAB_FACES), name).toContain(name);
    }
  });

  it("holds the programs that take over a terminal and have a logo", () => {
    for (const name of [
      // Editors and screens that stay open.
      "vim",
      "neovim",
      "emacs",
      "helix",
      "micro",
      "tmux",
      "htop",
      "btop",
      "lazygit",
      // Runtimes and database clients that give a prompt.
      "node",
      "python",
      "bun",
      "deno",
      "ruby",
      "lua",
      "r",
      "julia",
      "psql",
      "mysql",
      "sqlite",
      "redis",
      "mongosh",
      "duckdb",
      "ollama",
    ]) {
      expect(Object.keys(TAB_FACES), name).toContain(name);
    }
  });

  it("holds the other coding agents", () => {
    for (const name of [
      "grok",
      "vibe",
      "kilocode",
      "roocode",
      "trae",
      "qoder",
      "devin",
      "openhands",
      "junie",
      "codebuddy",
      "kimi",
      "openclaw",
      "commandcode",
      "zencoder",
      "hermes",
      "continue",
    ]) {
      expect(Object.keys(TAB_FACES), name).toContain(name);
    }
  });

  it("gives lazygit, which has no logo of its own, the logo of Git in Git's red", () => {
    const svg = document(TAB_FACES.lazygit.href);
    expect(svg).toMatch(/^<svg fill="#f03c2e"/u);
    // How the one path of Git's logo begins, as simple-icons draws it.
    expect(svg).toContain(
      '<path d="M13.09 23.549a1.54 1.54 0 0 1-2.18 0L.451 13.089',
    );
  });

  it("leaves out what was taken out: a maker's logo stands for its tools, and a shell keeps the terminal's own icon", () => {
    for (const name of [
      // OpenAI and Claude stay for these two.
      "codex",
      "claudecode",
      // Drawn with Grok's logo, so the same icon twice.
      "grokbot",
      "bash",
      "zsh",
      "fish",
      "nushell",
    ]) {
      expect(Object.keys(TAB_FACES), name).not.toContain(name);
    }
  });

  it("gives no two programs the same drawing", () => {
    const shared = Object.entries(TAB_FACES).filter(
      ([name, face]) =>
        Object.entries(TAB_FACES).filter(
          ([other, drawn]) => other !== name && drawn.href === face.href,
        ).length > 0,
    );
    expect(shared.map(([name]) => name)).toEqual([]);
  });

  it("draws Amp as the icon of its app: the cream word on dark green, filling the tile", () => {
    expect(TAB_FACES.amp.fit).toBe("cover");
    const svg = document(TAB_FACES.amp.href);
    expect(svg).toContain("#DFDFC1");
    expect(svg).toContain("#2C3A2A");
  });

  it("draws the portrait of Hermes Agent as large as a logo goes", () => {
    expect(TAB_FACES.hermes).toMatchObject({ fit: "contain", size: 15 });
  });

  it("draws Claude's spark a little more orange, and its rays a little thicker", () => {
    expect(TAB_FACES.claude).toMatchObject({ fit: "contain", size: 14.2 });
    const svg = document(TAB_FACES.claude.href);
    // The orange the logo came in is replaced wherever it stood.
    expect(svg).not.toMatch(/#D97757/iu);
    // Under the shape lies one line of its own colour, which the build draws
    // along its one edge; the shape itself is as it came.
    const lines =
      svg.match(
        /<path fill="none" stroke="#e07240" stroke-width="0.8"[^>]*>/gu,
      ) ?? [];
    expect(lines).toHaveLength(1);
    expect(lines[0]?.match(/z/giu)).toHaveLength(1);
    expect(svg.match(/fill="#e07240" fill-rule="nonzero"/gu)).toHaveLength(1);
    // The drawing's box grew for the line on every side and still begins at
    // 0 0: the drawing is moved in by as much, so the spark stays in the middle.
    expect(svg).toMatch(/^<svg viewBox="0 0 25\.8 25\.8"/u);
    expect(svg).toContain('<g transform="translate(0.9 0.9)">');
  });

  it("draws Continue's mark on the tile's face, without the pale disc it came on", () => {
    expect(TAB_FACES.continue).toMatchObject({ fit: "contain", size: 13.2 });
    const svg = document(TAB_FACES.continue.href);
    // The disc is left out; the mark, in its own dark, is the one shape left.
    expect(svg).not.toMatch(/#F3F3F3/iu);
    expect(svg.match(/<path /gu)).toHaveLength(1);
    expect(svg).toContain('fill="#33333B"');
    // Cut to the mark: 170 of the file's 300 units each way, moved so that
    // the part begins at 0 0.
    expect(svg).toMatch(/^<svg viewBox="0 0 170 170"/u);
    expect(svg).toContain('<g transform="translate(-70 -65)">');
  });

  it("draws tmux, which is one filled block, smaller than the largest a logo goes", () => {
    // What that size comes to on the tile is in `tab-program-icons.spec.ts`.
    expect(TAB_FACES.tmux).toMatchObject({ fit: "contain", size: 13.32 });
  });

  it("draws btop with its own icon, in the box its file gives by width and height", () => {
    const svg = document(TAB_FACES.btop.href);
    // The file has no viewBox of its own: the build makes one of its size.
    expect(svg).toMatch(/^<svg [^>]*viewBox="0 0 90 90"/u);
  });

  it("draws Python in its blue and its yellow, and Bun and tmux in their own colours", () => {
    const python = document(TAB_FACES.python.href);
    expect(python).toContain("#306998");
    expect(python).toContain("#FFD43B");
    // Under each of the two snakes lies a line in the tile's ink, which the
    // build draws. It follows the outer edge alone (one closed subpath), so
    // the eyes, which are holes in the snakes, stay open.
    const lines =
      python.match(
        /<path fill="none" stroke="#16171a" stroke-width="7"[^>]*>/gu,
      ) ?? [];
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.match(/z/giu)).toHaveLength(1);
    }
    expect(
      python.match(/<path fill="url\(#python-original-[ab]\)"/gu),
    ).toHaveLength(2);
    // Bun's cream with its dark outline; tmux's dark screen over its green bar.
    expect(document(TAB_FACES.bun.href)).toContain("#fbf0df");
    const tmux = document(TAB_FACES.tmux.href);
    expect(tmux).toContain("#3c3c3c");
    expect(tmux).toContain("#1bb91f");
  });

  it("keeps the names of its programs short and plain: a part of an icon's id and of a class", () => {
    for (const name of Object.keys(TAB_FACES)) {
      expect(name).toMatch(/^[a-z][a-z0-9]*$/u);
    }
  });

  it("is SVG documents, but for one logo that exists only as a picture", () => {
    expect(drawings.length + pictures.length).toBe(cases.length);
    // GitHub Copilot's logo of 2021, a painted helmet: no collection has it
    // as a drawing. Another picture should be a decision, not an accident.
    expect(pictures.map(([name]) => name)).toEqual(["githubcopilot"]);
  });

  it.each(pictures)(
    "%s is a small still WebP picture, with nothing in it but its pixels",
    (_name, face) => {
      // Nothing a double-quoted attribute cannot hold.
      expect(face.href).toMatch(/^[\w+/=:;,]+$/u);
      const file = Buffer.from(
        face.href.slice(PICTURE_PREFIX.length),
        "base64",
      );
      expect(file.toString("latin1", 0, 4)).toBe("RIFF");
      expect(file.toString("latin1", 8, 12)).toBe("WEBP");
      expect(file.readUInt32LE(4) + 8).toBe(file.length);
      // One frame with see-through pixels: the header that says so, the
      // opacity, the colours. A WebP can hold an animation (`ANIM`, `ANMF`),
      // which would run inside the tab icon, where the stylesheet's rule that
      // nothing there keeps moving cannot reach; and notes on where a file
      // has been (`EXIF`, `XMP `, `ICCP`). None of those.
      const parts = webpParts(file);
      expect(parts.map((part) => part.name)).toEqual(["VP8X", "ALPH", "VP8 "]);
      const header = parts[0]?.at ?? NaN;
      // The header's flags: see-through pixels (0x10) and nothing else, so
      // not the flag for animation (0x02) either.
      expect(file.readUInt8(header)).toBe(0x10);
      // As small as a tab icon needs: wide enough for a 24 px tab at three
      // screen pixels to one, and a few kilobytes in the plugin's one file.
      const wide = file.readUIntLE(header + 4, 3) + 1,
        high = file.readUIntLE(header + 7, 3) + 1;
      expect(wide).toBe(128);
      expect(high).toBeLessThanOrEqual(wide);
      expect(file.length).toBeLessThanOrEqual(16 * 1024);
    },
  );

  it.each(drawings)("%s is an SVG document of its own", (_name, face) => {
    expect(face.href.startsWith(PREFIX)).toBe(true);
    // Nothing a double-quoted attribute cannot hold.
    expect(face.href).toMatch(/^[\w+/=:;,]+$/u);
    const svg = document(face.href);
    expect(svg).toMatch(
      /^<svg [^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*>/u,
    );
    expect(svg).toMatch(/^<svg [^>]*viewBox="0 0 [\d.]+ [\d.]+"/u);
    expect(svg.endsWith("</svg>")).toBe(true);
  });

  it.each(drawings)("%s can be read as XML", (_name, face) => {
    expect(malformed(document(face.href))).toEqual([]);
  });

  it.each(drawings)(
    "%s is sized by its image box and names no colour of the page",
    (_name, face) => {
      const svg = document(face.href),
        [root = ""] = /^<svg [^>]*>/u.exec(svg) ?? [];
      // An `em` size would be read against a font the image does not have.
      expect(root).not.toMatch(/\s(?:width|height|style)=/u);
      // An image inherits no colour: `currentColor` would be black by accident.
      expect(svg).not.toContain("currentColor");
      // An image has no tooltip of its own to add to the tab's.
      expect(svg).not.toContain("<title");
    },
  );

  it.each(drawings)(
    "%s runs nothing, moves nothing and loads nothing",
    (_name, face) => {
      expect(unexpected(document(face.href))).toEqual([]);
    },
  );

  it.each(cases)("%s fits the face of a tile", (_name, face) => {
    if (face.fit === "contain") {
      // Of 24 units; the tile's face is 16.8 wide inside its border.
      expect(face.size).toBeGreaterThanOrEqual(10);
      expect(face.size).toBeLessThanOrEqual(15);
    } else {
      expect(face.fit).toBe("cover");
      expect(face).not.toHaveProperty("size");
    }
  });

  it("has both kinds: marks that stand on the face and icons that fill it", () => {
    const fits = new Set(Object.values(TAB_FACES).map((face) => face.fit));
    expect([...fits].sort()).toEqual(["contain", "cover"]);
  });
});

describe("the header of tab-faces.ts", () => {
  /** The lines that name a logo: `- \`name\`: …`, in order. */
  const lines = [
      ...HEADER.matchAll(/^ \* - `(?<name>[a-z0-9]+)`: (?<rest>.*)$/gmu),
    ],
    /** The collections the files came from: `- owner/name (address), …: licence`. */
    collections = [
      ...HEADER.matchAll(
        /^ \* - (?<name>[\w.-]+(?:\/[\w.-]+)?) \(https?:\/\/[^)]+\)/gmu,
      ),
    ].map((match) => match.groups?.["name"] ?? "");

  it("has one line per logo, in the order of the data", () => {
    expect(lines.map((match) => match.groups?.["name"])).toEqual(
      Object.keys(TAB_FACES),
    );
  });

  it("names, for every logo, a collection that it lists with its licence", () => {
    expect(collections.length).toBeGreaterThan(5);
    for (const match of lines) {
      const rest = match.groups?.["rest"] ?? "";
      expect(
        collections.some((collection) => rest.includes(`. ${collection}, \``)),
        match.groups?.["name"],
      ).toBe(true);
    }
    for (const collection of collections) {
      const listed = HEADER.split("\n").find((line) =>
        line.startsWith(` * - ${collection} (`),
      );
      // Where it was taken from, and what licence it states, or that it states none.
      expect(listed, collection).toMatch(
        /\), (?:at [0-9a-f]+|version [\d.]+|as served on [\d-]+)/u,
      );
      expect(listed, collection).toMatch(
        /: (?:MIT|Apache-2\.0|CC0-1\.0|none stated)\b/u,
      );
    }
  });

  it("records the decision of 2026-11-28 to ship every logo, Amp's and GitHub Copilot's too", () => {
    const text = HEADER.replace(/\s*\n\s*\*\s*/gu, " ");
    expect(text).toContain(
      "The maintainer's decision of 2026-11-28: all 58 logos ship as they are, including `amp` and `githubcopilot`",
    );
    expect(text).toContain("trademarks of their owners");
  });

  it("names no ticket and keeps no word of a logo not yet cleared", () => {
    expect(SOURCE).not.toMatch(/TES-\d+/u);
    expect(HEADER).not.toContain("not cleared");
    expect(HEADER).not.toContain("experiment");
  });
});

describe("the reading of a logo as XML", () => {
  it.each([
    ["a drawing", '<svg viewBox="0 0 1 1"><g><path d="M0 0"/></g></svg>'],
    ["single quotes", "<svg viewBox='0 0 1 1'><path d='M0 0'/></svg>"],
    ["text between tags", '<svg viewBox="0 0 1 1"><desc>a b</desc></svg>'],
  ])("lets %s pass", (_what, svg) => {
    expect(malformed(svg)).toEqual([]);
  });

  it.each([
    [
      "an attribute twice",
      '<svg viewBox="0 0 1 1"><path stroke="#000" d="M0 0" stroke="#fff"/></svg>',
    ],
    [
      "a tag inside a value",
      '<svg viewBox="0 0 1 1" aria-label="a><g transform="b">"><path d="M0 0"/></g></svg>',
    ],
    [
      "an element left open",
      '<svg viewBox="0 0 1 1"><g><path d="M0 0"/></svg>',
    ],
    ["a closing tag too many", '<svg viewBox="0 0 1 1"></g></svg>'],
    ["a value without quotes", '<svg viewBox="0 0 1 1"><path d=M0/></svg>'],
  ])("finds %s", (_what, svg) => {
    expect(malformed(svg)).not.toEqual([]);
  });
});

describe("the check on what a logo brings", () => {
  const still = (inside: string): string =>
    `<svg xmlns="${NAMESPACE}" viewBox="0 0 24 24">${inside}</svg>`;

  it.each([
    ["a gradient of its own", '<path fill="url(#a)" d="M0 0h24v24z"/>'],
    ["a quoted reference", `<path fill='url("#a")' d="M0 0h24v24z"/>`],
    [
      "a mask and a blur",
      '<mask id="m"/><filter id="f"><feGaussianBlur/></filter><g mask="url(#m)" filter="url(#f)"/>',
    ],
    ["a reference by href", '<linearGradient id="b" href="#a"/>'],
    [
      "the name of the xlink namespace",
      '<g xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M0 0"/></g>',
    ],
  ])("lets %s pass", (_what, inside) => {
    expect(unexpected(still(inside))).toEqual([]);
  });

  it.each([
    ["a script", "<script>1</script>"],
    ["a handler", '<path onclick="1" d="M0 0"/>'],
    ["a handler after a line break", '<path\nonload = "1" d="M0 0"/>'],
    ["foreign content", "<foreignObject/>"],
    ["an image inside", '<image href="#a"/>'],
    ["a copy by use", '<use href="#a"/>'],
    [
      "motion by SMIL",
      '<circle r="2"><animate attributeName="r" values="1;2" dur="1s" repeatCount="indefinite"/></circle>',
    ],
    ["a turn by SMIL", '<g><animateTransform type="rotate"/></g>'],
    ["a set", '<set attributeName="r" to="3"/>'],
    [
      "motion under a namespace prefix",
      '<g xmlns:s="http://www.w3.org/2000/svg"><s:animate attributeName="x" values="0;9" dur="1s" repeatCount="indefinite"/></g>',
    ],
    [
      "a stylesheet under a namespace prefix",
      '<g xmlns:s="http://www.w3.org/2000/svg"><s:style>path{animation:a 1s infinite}</s:style></g>',
    ],
    [
      "a script under a namespace prefix",
      '<g xmlns:s="http://www.w3.org/2000/svg"><s:script>1</s:script></g>',
    ],
    [
      "a web address in a note",
      "<metadata>https://example.com/made</metadata>",
    ],
    [
      "motion by a stylesheet",
      "<style>@keyframes a{to{opacity:0}}path{animation:a 1s infinite}</style>",
    ],
    ["an import", `<defs>@import '//example.com/x.css';</defs>`],
    ["a link", `<a href='javascript:1'><path d="M0 0"/></a>`],
    ["an address in double quotes", '<path href="//example.com/x.png"/>'],
    ["an address in single quotes", `<path href='//example.com/x.png'/>`],
    ["an address by xlink", `<path xlink:href='data:image/png;base64,AA'/>`],
    ["a web address", '<path fill="url(https://example.com/a.svg#a)"/>'],
    [
      "a file of another kind",
      `<path fill='url("data:image/png;base64,AA")'/>`,
    ],
  ])("finds %s", (_what, inside) => {
    expect(unexpected(still(inside))).not.toEqual([]);
  });
});
