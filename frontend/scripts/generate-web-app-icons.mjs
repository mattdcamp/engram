/**
 * Rasterize the icons the installable web app (v2, `/manifest.webmanifest`)
 * needs, from the same brand mark as `generate-brand-assets.mjs`:
 *
 *   - icon-192.png, icon-512.png   the dark app icon as it is (squircle, transparent
 *                                  corners): desktop windows, the install dialog
 *   - maskable-192.png, -512.png   full-bleed square, mark inside the central 80%
 *                                  circle, for Android launchers that cut their own shape
 *   - apple-touch-icon.png         180px, opaque full-bleed square (iOS rounds the
 *                                  corners itself and shows transparency as black)
 *
 * Outputs under `frontend/public/brand/web/`, served at `/brand/web/`.
 * Idempotent: re-run after the mark changes (`npm run brand:web`).
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import sharp from "sharp";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BRAND_DIR = join(__dirname, "..", "public", "brand");
const OUT = join(BRAND_DIR, "web");

const CYAN = "#5eead4";
const MAGENTA = "#ff3d7f";
const BG0 = "#05070c";

/** The primary mark (arcs, read-line, node) in its 64-unit box; geometry as in render-svg-sources.mjs. */
const MARK = `
  <path d="M 32 8 A 24 24 0 1 0 32 56" fill="none" stroke="${CYAN}" stroke-width="2.5" stroke-linecap="round"/>
  <path d="M 32 16 A 16 16 0 1 0 32 48" fill="none" stroke="${CYAN}" stroke-width="2.5" stroke-linecap="round" opacity="0.78"/>
  <path d="M 32 24 A 8 8 0 1 0 32 40" fill="none" stroke="${CYAN}" stroke-width="2.5" stroke-linecap="round" opacity="0.55"/>
  <line x1="32" y1="32" x2="56" y2="32" stroke="${MAGENTA}" stroke-width="2.5" stroke-linecap="round"/>
  <circle cx="56" cy="32" r="3.5" fill="${MAGENTA}"/>
  <circle cx="56" cy="32" r="6.5" fill="${MAGENTA}" opacity="0.18"/>`;

/**
 * A full-bleed square: the app icon's background with no corner cut, and the
 * mark's 64-unit box at `markShare` of the side. At 0.56 the box's corners sit
 * inside the maskable safe zone (a circle of 40% radius), so no launcher shape
 * can cut the mark.
 */
function fullBleedSvg(markShare) {
  const size = 1024;
  const box = size * markShare;
  const at = (size - box) / 2;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
  <defs>
    <radialGradient id="bg" cx="30%" cy="20%" r="80%">
      <stop offset="0%" stop-color="#102031"/>
      <stop offset="60%" stop-color="${BG0}"/>
      <stop offset="100%" stop-color="#02030a"/>
    </radialGradient>
  </defs>
  <rect width="${size}" height="${size}" fill="url(#bg)"/>
  <svg x="${at}" y="${at}" width="${box}" height="${box}" viewBox="0 0 64 64">${MARK}
  </svg>
</svg>
`;
}

async function png(svg, size, { opaque = false } = {}) {
  let image = sharp(Buffer.from(svg)).resize(size, size);
  if (opaque) image = image.flatten({ background: BG0 }).removeAlpha();
  return image.png({ compressionLevel: 9 }).toBuffer();
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const appIcon = readFileSync(join(BRAND_DIR, "sources", "app-icon-dark.svg"), "utf8");
  const maskable = fullBleedSvg(0.56);
  const touch = fullBleedSvg(0.64);

  const outputs = [
    ["icon-192.png", await png(appIcon, 192)],
    ["icon-512.png", await png(appIcon, 512)],
    ["maskable-192.png", await png(maskable, 192, { opaque: true })],
    ["maskable-512.png", await png(maskable, 512, { opaque: true })],
    ["apple-touch-icon.png", await png(touch, 180, { opaque: true })],
  ];
  for (const [name, buffer] of outputs) {
    writeFileSync(join(OUT, name), buffer);
    console.log(`  · brand/web/${name}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
