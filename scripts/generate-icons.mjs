/**
 * Zero-dependency PNG icon generator for Codeforces Friend Graph.
 * Renders anti-aliased RGBA PNG icons at 16, 32, 48, 96, and 128 px
 * into src/icons/.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, "..", "src", "icons");
const SIZES = [16, 32, 48, 96, 128];

const COLORS = {
  bg: [0x0d, 0x11, 0x17, 255],
  border: [0x30, 0x36, 0x3d, 255],
  amber: [0xd2, 0x99, 0x22, 255],
  blue: [0x58, 0xa6, 0xff, 255],
  red: [0xf8, 0x51, 0x49, 255],
  green: [0x3f, 0xb9, 0x50, 255],
  line: [0xe6, 0xed, 0xf3, 215],
  transparent: [0, 0, 0, 0],
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function roundedRectSDF(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - hw + r;
  const dy = Math.abs(py - cy) - hh + r;
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - r;
}

function segmentDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq === 0 ? 0 : clamp((wx * vx + wy * vy) / lenSq, 0, 1);
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function blendPixel(dst, src, coverage) {
  const sa = (src[3] / 255) * clamp(coverage, 0, 1);
  if (sa <= 0) return;
  const da = dst[3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  dst[0] = (src[0] * sa + dst[0] * da * (1 - sa)) / outA;
  dst[1] = (src[1] * sa + dst[1] * da * (1 - sa)) / outA;
  dst[2] = (src[2] * sa + dst[2] * da * (1 - sa)) / outA;
  dst[3] = outA * 255;
}

function renderSample(nx, ny) {
  // Coordinates are normalized to a 128x128 design grid.
  const px = nx * 128;
  const py = ny * 128;
  const out = [0, 0, 0, 0];

  const cardDist = roundedRectSDF(px, py, 64, 64, 60, 60, 24);
  if (cardDist > 1.2) return out;

  const cardCov = clamp(0.6 - cardDist, 0, 1);
  blendPixel(out, COLORS.bg, cardCov);

  // Subtle card border.
  const borderCov = clamp(1 - Math.abs(cardDist + 2) / 2.2, 0, 1) * cardCov;
  blendPixel(out, COLORS.border, borderCov);

  // Three Codeforces-inspired bars.
  const bars = [
    { x: 24, y: 56, w: 18, h: 44, r: 5, color: COLORS.amber },
    { x: 55, y: 34, w: 18, h: 66, r: 5, color: COLORS.blue },
    { x: 86, y: 48, w: 18, h: 52, r: 5, color: COLORS.red },
  ];

  for (const b of bars) {
    const d = roundedRectSDF(px, py, b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, b.r);
    if (d < 1.2) {
      blendPixel(out, b.color, clamp(0.6 - d, 0, 1));
    }
  }

  // Graph connecting lines above the bars.
  const edge1 = segmentDist(px, py, 33, 42, 64, 22);
  const edge2 = segmentDist(px, py, 64, 22, 95, 35);
  blendPixel(out, COLORS.line, clamp(2.2 - edge1, 0, 1));
  blendPixel(out, COLORS.line, clamp(2.2 - edge2, 0, 1));

  // Graph nodes (dark fill with colored ring).
  const nodes = [
    { x: 33, y: 42, r: 7.5, color: COLORS.amber },
    { x: 64, y: 22, r: 8.5, color: COLORS.green },
    { x: 95, y: 35, r: 7.5, color: COLORS.red },
  ];

  for (const n of nodes) {
    const dist = Math.hypot(px - n.x, py - n.y);
    if (dist < n.r + 1.5) {
      blendPixel(out, n.color, clamp(n.r + 0.6 - dist, 0, 1));
      const innerR = n.r - 3.6;
      if (dist < innerR + 1.0) {
        blendPixel(out, COLORS.bg, clamp(innerR + 0.6 - dist, 0, 1));
      }
    }
  }

  return out;
}

// CRC32 table for valid PNG chunks.
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePNG(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const samples = size <= 32 ? 4 : 2; // Supersampling for crisp edges.

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // Filter type: None
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const nx = (x + (sx + 0.5) / samples) / size;
          const ny = (y + (sy + 0.5) / samples) / size;
          const s = renderSample(nx, ny);
          const sa = s[3] / 255;
          r += s[0] * sa;
          g += s[1] * sa;
          b += s[2] * sa;
          a += sa;
        }
      }
      const total = samples * samples;
      const outA = a / total;
      const idx = rowStart + 1 + x * 4;
      if (outA > 0) {
        raw[idx] = Math.round(clamp(r / a, 0, 255));
        raw[idx + 1] = Math.round(clamp(g / a, 0, 255));
        raw[idx + 2] = Math.round(clamp(b / a, 0, 255));
        raw[idx + 3] = Math.round(clamp(outA * 255, 0, 255));
      }
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const filePath = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(filePath, encodePNG(size));
  console.log(`Generated ${path.relative(process.cwd(), filePath)}`);
}
