/**
 * The tab icon of a program: its logo on the tile of a program's logo
 * (`TAB_PROGRAM_TILE`), a square with the raised border of the terminal's
 * own tile around a paper-white face. The logo stands on the face where the
 * prompt would be. The border, the glow around the tile and the marks on
 * its corner are the plugin's own: a mark stands on the corner, over the
 * logo, and the logo stays where it is, whatever the status. When the logo
 * fills the face, its image rounds its own corners to match.
 *
 * The icon follows the rules of `tab-icons.ts`: no `id`, nothing that points
 * at one. A logo is an `<image>` with a data URI (`tab-faces.ts`), a
 * document of its own. Its root has the class `tts`, so the stylesheet's
 * rules of the marks, the glow, the theme and the dimming reach it, and not
 * `tts-set-bezel`, so neither the prompt's green nor the light on the face
 * does: there is neither here.
 */
import { TAB_FACES, type TabFace, type TabFaceName } from "./tab-faces.js";
import {
  TAB_ICON_TILE_BOX,
  TAB_ICON_WRAPPER_ATTRIBUTES,
  tabIconMarks,
  tabIconNumber,
} from "./tab-icons.js";
import { TAB_PROGRAM_TILE } from "./tab-skins.js";

/** The classes of a program icon's root. */
export const PROGRAM_ICON_ROOT_CLASS = "tts tts-set-face";

/**
 * The classes of the logo's image, by how it fits. A cover image also
 * carries the rounding for the face's corners.
 */
export const PROGRAM_ICON_FACE_CLASSES = Object.freeze({
  contain: "tts-face tts-face-mark",
  cover: "tts-face tts-face-icon",
});

/**
 * The part of a tile's width that was face when the logos were given their
 * sizes (`tab-faces.ts`): they were fitted on a white tile with a fine
 * border of 5.6%.
 */
export const PROGRAM_ICON_FACE_MEASURED_ON = 0.888;

/**
 * How much smaller than its size in `tab-faces.ts` a mark is drawn: by as
 * much as the face of the tile is narrower than the face it was fitted on,
 * so it fills the same part of the face.
 */
export const PROGRAM_ICON_FACE_SCALE =
  (1 - 2 * TAB_PROGRAM_TILE.border) / PROGRAM_ICON_FACE_MEASURED_ON;

/** A square in the 24-unit drawing. */
export interface ProgramIconFaceBox {
  readonly x: number;
  readonly y: number;
  readonly size: number;
}

/**
 * The box a logo fills, in 24-unit coordinates. A mark stands around the
 * middle of the tile, as wide as its `size` brought to this tile's face
 * (`PROGRAM_ICON_FACE_SCALE`). An icon with a ground of its own fills the
 * face from the inside of the tile's border. Its image rounds the corners.
 *
 * @param name the program
 * @returns where its image is drawn
 */
export function programIconFaceBox(name: TabFaceName): ProgramIconFaceBox {
  const face: TabFace = TAB_FACES[name],
    { size, x, y } = TAB_ICON_TILE_BOX;
  if (face.fit === "cover") {
    const border = TAB_PROGRAM_TILE.border * size;
    return Object.freeze({
      size: size - 2 * border,
      x: x + border,
      y: y + border,
    });
  }
  // To a fiftieth of a unit: the box then begins on a whole hundredth, which
  // is as fine as the icon writes a number, and the mark stands exactly
  // around the middle.
  const wide = Math.round(face.size * PROGRAM_ICON_FACE_SCALE * 50) / 50;
  return Object.freeze({
    size: wide,
    x: x + (size - wide) / 2,
    y: y + (size - wide) / 2,
  });
}

/**
 * The corner radius of the tile's face, in units: the tile's, less its
 * border. A logo that fills the face uses this radius in its own markup.
 */
export function programIconFaceCorner(): number {
  const { border, radius } = TAB_PROGRAM_TILE;
  return (radius - border) * TAB_ICON_TILE_BOX.size;
}

/**
 * The content to register for a program's tab icon: Obsidian wraps it in
 * `<svg viewBox="0 0 100 100" class="svg-icon …">`. The same for every
 * Program status: without a status on the header, no rule shows a mark.
 *
 * @param name the program
 * @returns the icon: the tile's shadow and images, the logo, and the marks
 */
export function composeProgramIcon(name: TabFaceName): string {
  const num = tabIconNumber,
    { fit, href } = TAB_FACES[name],
    { size, x, y } = TAB_ICON_TILE_BOX,
    corner = TAB_PROGRAM_TILE.radius * size,
    box = programIconFaceBox(name),
    // This SVG presentation attribute rounds the logo wherever the icon is drawn.
    // A stylesheet rule setting clip-path on the image takes precedence.
    clip =
      fit === "cover"
        ? ` clip-path="inset(0 round ${num(programIconFaceCorner())}px)"`
        : "",
    /** The tile's outline, `grow` outside it and `down` below it, as an open tag. */
    shape = (grow: number, down: number): string =>
      `<rect x="${num(x - grow)}" y="${num(y - grow + down)}" width="${num(size + 2 * grow)}" height="${num(size + 2 * grow)}" rx="${num(corner + grow)}"`,
    image = (theme: "dark" | "light"): string =>
      `<image class="tts-skin tts-skin-${theme}" x="${num(x)}" y="${num(y)}" width="${num(size)}" height="${num(size)}" href="${TAB_PROGRAM_TILE[theme]}"/>`;
  return [
    `<g class="${PROGRAM_ICON_ROOT_CLASS}" ${TAB_ICON_WRAPPER_ATTRIBUTES}>`,
    '<g class="tts-t">',
    // The soft shadow a tile stands on, in every theme, as under `bezel`.
    `<g class="tts-skin-drop" stroke="none" fill="black">${shape(0.4, 0.7)} opacity=".06"/>${shape(0, 0.6)} opacity=".12"/></g>`,
    image("dark"),
    image("light"),
    `<image class="${PROGRAM_ICON_FACE_CLASSES[fit]}" x="${num(box.x)}" y="${num(box.y)}" width="${num(box.size)}" height="${num(box.size)}"${clip} href="${href}"/>`,
    "</g>",
    tabIconMarks(),
    "</g>",
  ].join("");
}
