#!/usr/bin/env node
// @ts-check
/**
 * Zero-dependency Nulweld brand asset generator (`og-image.png`, `apple-touch-icon.png`, `favicon.ico`).
 *
 * Generates anti-aliased (4x supersampled) PNG & PNG-in-ICO assets using pure Node.js `node:zlib`
 * with Nulweld's exact flat `#5BA3E6` brand identity and geometric "N" emblem (zero gradients).
 *
 * Usage:
 *   node scripts/generate-brand-assets.mjs [--out apps/demo]
 */

import fs from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

/** @param {Uint8Array} buf */
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * @param {string} type
 * @param {Uint8Array} data
 */
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return out;
}

/**
 * Encode RGBA buffer into PNG bytes using pure Node `deflateSync`.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} rgba
 */
export function encodePng(width, height, rgba) {
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 4);
    raw[rowOff] = 0; // filter type None
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowOff + 1);
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(raw, { level: 9 });
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk('IHDR', ihdr);
  const c2 = pngChunk('IDAT', compressed);
  const c3 = pngChunk('IEND', new Uint8Array(0));
  const total = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) {
    total.set(part, off);
    off += part.length;
  }
  return total;
}

/** @param {number} x @param {number} y @param {Array<[number, number]>} poly */
function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Rounded rectangle SDF <= 0 */
function inRoundedRect(x, y, rx, ry, w, h, r) {
  const cx = rx + w / 2;
  const cy = ry + h / 2;
  const dx = Math.abs(x - cx) - (w / 2 - r);
  const dy = Math.abs(y - cy) - (h / 2 - r);
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return ox * ox + oy * oy <= r * r && dx <= r && dy <= r;
}

/** Exact geometric N polygons from assets/logo-icon.svg in 0..44 space */
const N_POLYS = [
  [
    [2, 8.8],
    [12.2, 24],
    [12.2, 43],
    [2, 43],
  ],
  [
    [2, 1],
    [13.8, 1],
    [42, 43],
    [30.2, 43],
  ],
  [
    [31.8, 1],
    [42, 1],
    [42, 35.2],
    [31.8, 20],
  ],
];

/** Check if local coordinate (0..512) hits the white geometric N */
function hitsEmblemN(lx, ly) {
  const gx = (lx - 96) / 7.2727;
  const gy = (ly - 96) / 7.2727;
  if (gx < 0 || gx > 44 || gy < 0 || gy > 44) return false;
  for (let i = 0; i < N_POLYS.length; i++) {
    if (pointInPoly(gx, gy, N_POLYS[i])) return true;
  }
  return false;
}

/**
 * Blend RGBA color over destination pixel buffer (supports transparent destinations via Porter-Duff `source-over`).
 * @param {Uint8Array} buf
 * @param {number} idx
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {number} a 0..1
 */
function blendPixel(buf, idx, r, g, b, a) {
  if (a <= 0) return;
  if (a >= 1) {
    buf[idx] = r;
    buf[idx + 1] = g;
    buf[idx + 2] = b;
    buf[idx + 3] = 255;
    return;
  }
  const dstA = buf[idx + 3] / 255;
  const outA = a + dstA * (1 - a);
  if (outA <= 0) {
    buf[idx] = 0;
    buf[idx + 1] = 0;
    buf[idx + 2] = 0;
    buf[idx + 3] = 0;
    return;
  }
  buf[idx] = Math.round((r * a + buf[idx] * dstA * (1 - a)) / outA);
  buf[idx + 1] = Math.round((g * a + buf[idx + 1] * dstA * (1 - a)) / outA);
  buf[idx + 2] = Math.round((b * a + buf[idx + 2] * dstA * (1 - a)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

/**
 * Draw 4x-supersampled Nulweld flat rounded badge icon onto RGBA buffer.
 */
function drawBadge(buf, W, H, bx, by, size) {
  const radius = (96 / 512) * size;
  const x0 = Math.max(0, Math.floor(bx - 1));
  const y0 = Math.max(0, Math.floor(by - 1));
  const x1 = Math.min(W - 1, Math.ceil(bx + size + 1));
  const y1 = Math.min(H - 1, Math.ceil(by + size + 1));

  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      let badgeHits = 0;
      let nHits = 0;
      for (let sy = 0; sy < 4; sy++) {
        const y = py + (sy + 0.5) * 0.25;
        const ly = ((y - by) / size) * 512;
        for (let sx = 0; sx < 4; sx++) {
          const x = px + (sx + 0.5) * 0.25;
          if (inRoundedRect(x, y, bx, by, size, size, radius)) {
            badgeHits++;
            const lx = ((x - bx) / size) * 512;
            if (hitsEmblemN(lx, ly)) nHits++;
          }
        }
      }
      if (badgeHits > 0) {
        const idx = (py * W + px) * 4;
        const bgCov = badgeHits / 16;
        // Flat #5BA3E6 (91, 163, 230)
        blendPixel(buf, idx, 91, 163, 230, bgCov);
        if (nHits > 0) {
          blendPixel(buf, idx, 255, 255, 255, nHits / 16);
        }
      }
    }
  }
}

/**
 * Clean geometric stroke font (5x7 vector polyline segments) for razor-sharp
 * anti-aliased editorial text on OG cards with zero external font files.
 * Coordinates are in [0..4] x [0..6].
 */
const GLYPH_STROKES = {
  A: [[[0, 6], [2, 0], [4, 6]], [[0.7, 4], [3.3, 4]]],
  B: [[[0, 0], [0, 6], [2.8, 6], [3.8, 5.2], [3.8, 3.8], [2.8, 3], [0, 3]], [[2.8, 3], [3.6, 2.3], [3.6, 0.8], [2.8, 0], [0, 0]]],
  C: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5]]],
  D: [[[0, 0], [0, 6], [2.5, 6], [4, 4.5], [4, 1.5], [2.5, 0], [0, 0]]],
  E: [[[4, 0], [0, 0], [0, 6], [4, 6]], [[0, 3], [3.2, 3]]],
  F: [[[4, 0], [0, 0], [0, 6]], [[0, 3], [3.2, 3]]],
  G: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3.2, 6], [4, 5], [4, 3.2], [2.2, 3.2]]],
  H: [[[0, 0], [0, 6]], [[4, 0], [4, 6]], [[0, 3], [4, 3]]],
  I: [[[0.8, 0], [3.2, 0]], [[2, 0], [2, 6]], [[0.8, 6], [3.2, 6]]],
  J: [[[3.5, 0], [3.5, 4.8], [2.5, 6], [1, 6], [0, 5]]],
  K: [[[0, 0], [0, 6]], [[4, 0], [0.4, 3.2], [4, 6]]],
  L: [[[0, 0], [0, 6], [4, 6]]],
  M: [[[0, 6], [0, 0], [2, 3.2], [4, 0], [4, 6]]],
  N: [[[0, 6], [0, 0], [4, 6], [4, 0]]],
  O: [[[1, 0], [3, 0], [4, 1], [4, 5], [3, 6], [1, 6], [0, 5], [0, 1], [1, 0]]],
  P: [[[0, 6], [0, 0], [2.8, 0], [4, 1], [4, 2.2], [2.8, 3.2], [0, 3.2]]],
  Q: [[[1, 0], [3, 0], [4, 1], [4, 5], [3, 6], [1, 6], [0, 5], [0, 1], [1, 0]], [[2.6, 4.4], [4.2, 6.2]]],
  R: [[[0, 6], [0, 0], [2.8, 0], [4, 1], [4, 2.2], [2.8, 3.2], [0, 3.2]], [[2.4, 3.2], [4, 6]]],
  S: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 2], [1, 2.9], [3, 3.1], [4, 4], [4, 5], [3, 6], [1, 6], [0, 5]]],
  T: [[[0, 0], [4, 0]], [[2, 0], [2, 6]]],
  U: [[[0, 0], [0, 4.8], [1, 6], [3, 6], [4, 4.8], [4, 0]]],
  V: [[[0, 0], [2, 6], [4, 0]]],
  W: [[[0, 0], [0.8, 6], [2, 2.6], [3.2, 6], [4, 0]]],
  X: [[[0, 0], [4, 6]], [[4, 0], [0, 6]]],
  Y: [[[0, 0], [2, 3], [4, 0]], [[2, 3], [2, 6]]],
  Z: [[[0, 0], [4, 0], [0, 6], [4, 6]]],
  '0': [[[1, 0], [3, 0], [4, 1], [4, 5], [3, 6], [1, 6], [0, 5], [0, 1], [1, 0]], [[0.6, 4.8], [3.4, 1.2]]],
  '1': [[[0.8, 1.2], [2, 0], [2, 6]], [[0.8, 6], [3.4, 6]]],
  '2': [[[0, 1.2], [1, 0], [3, 0], [4, 1], [4, 2.2], [0, 6], [4, 6]]],
  '3': [[[0, 0.8], [1, 0], [3, 0], [4, 1], [4, 2.2], [2.8, 3], [1.6, 3]], [[2.8, 3], [4, 3.8], [4, 5], [3, 6], [1, 6], [0, 5.2]]],
  '4': [[[3.2, 6], [3.2, 0], [0, 4.2], [4, 4.2]]],
  '5': [[[3.8, 0], [0.2, 0], [0.2, 2.6], [2.8, 2.6], [4, 3.6], [4, 5], [3, 6], [1, 6], [0, 5.2]]],
  '6': [[[3.6, 0.6], [2.6, 0], [1, 0], [0, 1.2], [0, 5], [1, 6], [3, 6], [4, 5], [4, 3.8], [3, 2.8], [0, 2.8]]],
  '7': [[[0, 0], [4, 0], [1.4, 6]]],
  '8': [[[1, 0], [3, 0], [4, 1], [4, 2.1], [3, 3], [1, 3], [0, 2.1], [0, 1], [1, 0]], [[1, 3], [0, 3.9], [0, 5], [1, 6], [3, 6], [4, 5], [4, 3.9], [3, 3]]],
  '9': [[[4, 3.2], [1, 3.2], [0, 2.2], [0, 1], [1, 0], [3, 0], [4, 1], [4, 4.8], [3, 6], [1.4, 6], [0.4, 5.4]]],
  '-': [[[0.6, 3], [3.4, 3]]],
  '+': [[[2, 1.2], [2, 4.8]], [[0.4, 3], [3.6, 3]]],
  '.': [[[1.8, 5.5], [2.2, 5.5]]],
  '·': [[[1.8, 3], [2.2, 3]]],
  '&': [[[4, 6], [0.6, 2], [0.6, 0.8], [1.5, 0], [2.6, 0], [3.2, 0.8], [3.2, 1.7], [0.2, 4], [0.2, 5.2], [1.2, 6], [2.8, 6], [4, 4.2]]],
  '*': [[[2, 1], [2, 3.8]], [[0.7, 1.7], [3.3, 3.1]], [[3.3, 1.7], [0.7, 3.1]]],
  '/': [[[3.6, 0], [0.4, 6]]],
  ':': [[[1.8, 1.8], [2.2, 1.8]], [[1.8, 4.8], [2.2, 4.8]]],
};

/** Distance squared from point (px, py) to segment (ax, ay)-(bx, by) */
function distSegSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

/** Draw anti-aliased stroke text onto RGBA buffer */
function drawStrokeText(buf, W, H, text, x, y, scale, strokeRadius, rgb, tracking = 1.65) {
  const upper = text.toUpperCase();
  let curX = x;
  for (let ci = 0; ci < upper.length; ci++) {
    const ch = upper[ci];
    if (ch === ' ') {
      curX += 3.2 * scale;
      continue;
    }
    const strokes = GLYPH_STROKES[ch];
    if (strokes) {
      const gx0 = Math.max(0, Math.floor(curX - strokeRadius - 2));
      const gy0 = Math.max(0, Math.floor(y - strokeRadius - 2));
      const gx1 = Math.min(W - 1, Math.ceil(curX + 4.4 * scale + strokeRadius + 2));
      const gy1 = Math.min(H - 1, Math.ceil(y + 6.4 * scale + strokeRadius + 2));
      const rInner = Math.max(0, strokeRadius - 0.75);
      const rOuter = strokeRadius + 0.75;

      for (let py = gy0; py <= gy1; py++) {
        for (let px = gx0; px <= gx1; px++) {
          let minD2 = Infinity;
          for (let s = 0; s < strokes.length; s++) {
            const poly = strokes[s];
            for (let p = 0; p < poly.length - 1; p++) {
              const ax = curX + poly[p][0] * scale;
              const ay = y + poly[p][1] * scale;
              const bx = curX + poly[p + 1][0] * scale;
              const by = y + poly[p + 1][1] * scale;
              const d2 = distSegSq(px + 0.5, py + 0.5, ax, ay, bx, by);
              if (d2 < minD2) minD2 = d2;
            }
          }
          const d = Math.sqrt(minD2);
          if (d < rOuter) {
            const alpha = d <= rInner ? 1 : 1 - (d - rInner) / (rOuter - rInner);
            blendPixel(buf, (py * W + px) * 4, rgb[0], rgb[1], rgb[2], alpha);
          }
        }
      }
    }
    curX += (4 + tracking) * scale;
  }
}

function drawRoundedPanel(buf, W, H, rx, ry, rw, rh, radius, fillRgb, fillAlpha, borderRgb, borderAlpha) {
  const x0 = Math.max(0, Math.floor(rx - 2));
  const y0 = Math.max(0, Math.floor(ry - 2));
  const x1 = Math.min(W - 1, Math.ceil(rx + rw + 2));
  const y1 = Math.min(H - 1, Math.ceil(ry + rh + 2));
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const inOuter = inRoundedRect(px + 0.5, py + 0.5, rx, ry, rw, rh, radius);
      if (!inOuter) continue;
      const inInner = inRoundedRect(px + 0.5, py + 0.5, rx + 1.5, ry + 1.5, rw - 3, rh - 3, Math.max(1, radius - 1.5));
      const idx = (py * W + px) * 4;
      if (fillAlpha > 0) blendPixel(buf, idx, fillRgb[0], fillRgb[1], fillRgb[2], fillAlpha);
      if (!inInner && borderAlpha > 0) blendPixel(buf, idx, borderRgb[0], borderRgb[1], borderRgb[2], borderAlpha);
    }
  }
}

/**
 * Encode one or more RGBA PNG images into a standard multi-resolution `.ico` container.
 * @param {Array<{ size: number, png: Uint8Array }>} entries
 */
export function encodeIco(entries) {
  const headerSize = 6 + entries.length * 16;
  const totalBytes = entries.reduce((sum, e) => sum + e.png.length, headerSize);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);

  // ICONDIR header: reserved=0, type=1 (ICO), count=entries.length
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, entries.length, true);

  let dataOffset = headerSize;
  for (let i = 0; i < entries.length; i++) {
    const { size, png } = entries[i];
    const dirOff = 6 + i * 16;
    const dimByte = size >= 256 ? 0 : size;
    out[dirOff] = dimByte; // width
    out[dirOff + 1] = dimByte; // height
    out[dirOff + 2] = 0; // color palette count
    out[dirOff + 3] = 0; // reserved
    view.setUint16(dirOff + 4, 1, true); // color planes
    view.setUint16(dirOff + 6, 32, true); // bits per pixel
    view.setUint32(dirOff + 8, png.length, true); // image size in bytes
    view.setUint32(dirOff + 12, dataOffset, true); // image data offset
    out.set(png, dataOffset);
    dataOffset += png.length;
  }
  return out;
}

/**
 * Generate a crisp multi-resolution (16x16 + 32x32) Nulweld favicon.ico
 * featuring the flat `#5BA3E6` rounded badge and white geometric "N" emblem.
 */
export function generateFaviconIco() {
  const sizes = [16, 32];
  const entries = sizes.map((size) => {
    const rgba = new Uint8Array(size * size * 4); // transparent canvas for crisp rounded corners
    drawBadge(rgba, size, size, 0, 0, size);
    return { size, png: encodePng(size, size, rgba) };
  });
  return encodeIco(entries);
}

export function generateAppleTouchIcon() {
  const size = 180;
  const rgba = new Uint8Array(size * size * 4);
  // Apple HIG: full-bleed opaque #5BA3E6 background (iOS applies its own squircle mask)
  for (let i = 0; i < size * size * 4; i += 4) {
    rgba[i] = 91;
    rgba[i + 1] = 163;
    rgba[i + 2] = 230;
    rgba[i + 3] = 255;
  }
  drawBadge(rgba, size, size, 0, 0, size);
  return encodePng(size, size, rgba);
}

export function generateOgImage() {
  const W = 1200;
  const H = 630;
  const rgba = new Uint8Array(W * H * 4);

  // 1. Deep dark editorial background (#161514) with subtle top-right #5BA3E6 ambient glow
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      let r = 22;
      let g = 21;
      let b = 20;

      // Subtle architectural radial highlight behind right side
      const dx = (x - 940) / 520;
      const dy = (y - 180) / 420;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < 1) {
        const glow = (1 - dist) * (1 - dist) * 0.16;
        r = Math.round(r * (1 - glow) + 91 * glow);
        g = Math.round(g * (1 - glow) + 163 * glow);
        b = Math.round(b * (1 - glow) + 230 * glow);
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }

  // 2. Crisp subtle architectural dot grid (every 30px)
  for (let y = 30; y < H; y += 30) {
    for (let x = 30; x < W; x += 30) {
      for (let dy = 0; dy <= 1; dy++) {
        for (let dx = 0; dx <= 1; dx++) {
          const idx = ((y + dy) * W + (x + dx)) * 4;
          blendPixel(rgba, idx, 91, 163, 230, 0.12);
        }
      }
    }
  }

  // 3. Editorial outer frame + inset top #5BA3E6 accent bar
  drawRoundedPanel(rgba, W, H, 42, 42, W - 84, H - 84, 24, [32, 31, 30], 0.9, [59, 58, 57], 1);
  drawRoundedPanel(rgba, W, H, 66, 42, W - 132, 4, 2, [91, 163, 230], 1, [91, 163, 230], 1);

  // 4. Flat #5BA3E6 geometric N brand badge
  drawBadge(rgba, W, H, 96, 108, 92);

  // 5. Wordmark + Headline + Tagline
  drawStrokeText(rgba, W, H, 'NULWELD', 216, 128, 8.2, 4.2, [250, 249, 248], 1.7);
  drawStrokeText(rgba, W, H, 'FULL-STACK WEB.', 96, 246, 9.6, 4.6, [250, 249, 248], 1.5);
  drawStrokeText(rgba, W, H, 'ZERO DEPENDENCIES.', 96, 330, 9.6, 4.6, [91, 163, 230], 1.5);

  drawStrokeText(
    rgba,
    W,
    H,
    'NATIVE TSX & SCSS  ·  SIGNALS  ·  38 NC* UI  ·  ORM  ·  NODE 24 SSR',
    98,
    426,
    2.9,
    1.55,
    [195, 193, 191],
    1.75,
  );

  // 6. Spec metric pills along bottom
  const pills = [
    { label: '0 EXTERNAL DEPS', x: 96, w: 262, accent: [84, 176, 84] },
    { label: '12 PACKAGES', x: 376, w: 212, accent: [91, 163, 230] },
    { label: '775 TOKENS', x: 606, w: 198, accent: [91, 163, 230] },
    { label: 'NODE 24+ ESM', x: 822, w: 226, accent: [210, 208, 206] },
  ];
  for (const pill of pills) {
    drawRoundedPanel(rgba, W, H, pill.x, 488, pill.w, 48, 24, [44, 43, 42], 0.95, pill.accent, 0.65);
    drawStrokeText(rgba, W, H, pill.label, pill.x + 24, 504, 2.55, 1.4, pill.accent, 1.65);
  }

  return encodePng(W, H, rgba);
}

function main() {
  const args = process.argv.slice(2);
  let outRel = 'apps/demo';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out' && args[i + 1]) outRel = args[++i];
    else if (args[i].startsWith('--out=')) outRel = args[i].slice('--out='.length);
  }
  const outDir = path.resolve(REPO_ROOT, outRel);
  fs.mkdirSync(outDir, { recursive: true });

  const ogPng = generateOgImage();
  const touchPng = generateAppleTouchIcon();
  const faviconIco = generateFaviconIco();

  fs.writeFileSync(path.join(outDir, 'og-image.png'), ogPng);
  fs.writeFileSync(path.join(outDir, 'apple-touch-icon.png'), touchPng);
  fs.writeFileSync(path.join(outDir, 'favicon.ico'), faviconIco);
  console.log(`Generated ${path.relative(REPO_ROOT, path.join(outDir, 'og-image.png'))} (${ogPng.length} bytes)`);
  console.log(`Generated ${path.relative(REPO_ROOT, path.join(outDir, 'apple-touch-icon.png'))} (${touchPng.length} bytes)`);
  console.log(`Generated ${path.relative(REPO_ROOT, path.join(outDir, 'favicon.ico'))} (${faviconIco.length} bytes)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main();
}
