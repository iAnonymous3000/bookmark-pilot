#!/usr/bin/env node
/**
 * Zero-dependency PNG icon generator for Bookmark Pilot.
 * Renders crisp 2x supersampled anti-aliased PNG icons at 16x16, 48x48, and 128x128.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 48, 128];
const OUT_DIR = path.resolve(import.meta.dirname, '..', 'icons');

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function blendOver(dst, r, g, b, a) {
  const srcA = clamp(a, 0, 1);
  const invA = 1 - srcA;
  return [
    r * srcA + dst[0] * invA,
    g * srcA + dst[1] * invA,
    b * srcA + dst[2] * invA,
    clamp(srcA + dst[3] * invA, 0, 1)
  ];
}

// Signed distance to rounded rectangle centered at (cx, cy) with half-extents (hx, hy) and corner radius r
function sdRoundedBox(px, py, cx, cy, hx, hy, r) {
  const qx = Math.abs(px - cx) - hx + r;
  const qy = Math.abs(py - cy) - hy + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// Signed distance to a 4-point sparkle star centered at (cx, cy)
function sdSparkle(px, py, cx, cy, radius) {
  const dx = Math.abs(px - cx) / radius;
  const dy = Math.abs(py - cy) / radius;
  // Superellipse with exponent 0.6 gives a crisp 4-point AI sparkle
  const val = Math.pow(dx, 0.58) + Math.pow(dy, 0.58) - 1;
  return val * radius * 0.45;
}

function samplePixel(nx, ny) {
  let col = [0, 0, 0, 0];

  // 1. Rounded square background with Brave-inspired warm coral-to-violet gradient
  const bgDist = sdRoundedBox(nx, ny, 0.5, 0.5, 0.455, 0.455, 0.215);
  if (bgDist < 0.02) {
    const t = clamp(nx * 0.65 + ny * 0.55 - 0.1, 0, 1);
    // Warm Brave flame orange (#FF4A1C) -> vibrant magenta-coral (#D91F5A) -> deep violet (#6C2BD9)
    let r, g, b;
    if (t < 0.55) {
      const k = t / 0.55;
      r = 255 * (1 - k) + 228 * k;
      g = 82 * (1 - k) + 36 * k;
      b = 28 * (1 - k) + 92 * k;
    } else {
      const k = (t - 0.55) / 0.45;
      r = 228 * (1 - k) + 114 * k;
      g = 36 * (1 - k) + 46 * k;
      b = 92 * (1 - k) + 216 * k;
    }
    // Subtle top sheen
    const sheen = clamp(1 - ny * 2.2, 0, 1) * 26;
    const alpha = clamp(0.5 - bgDist * 45, 0, 1);
    col = blendOver(col, clamp(r + sheen, 0, 255), clamp(g + sheen, 0, 255), clamp(b + sheen, 0, 255), alpha);
  }

  // 2. Crisp white bookmark ribbon silhouette centered slightly left-bottom
  const bx = 0.47;
  const topY = 0.22;
  const botY = 0.79;
  const halfW = 0.205;
  const notchY = 0.635;

  const inRect = sdRoundedBox(nx, ny, bx, (topY + botY) / 2, halfW, (botY - topY) / 2, 0.055);
  // Bottom triangular cutout for bookmark ribbon tail
  const notchSlope = (botY - notchY) / halfW;
  const notchBoundary = notchY + Math.abs(nx - bx) * notchSlope;
  const cutDist = notchBoundary - ny; // negative inside the bottom cutout triangle
  const ribbonDist = Math.max(inRect, -cutDist);

  if (ribbonDist < 0.02) {
    const alpha = clamp(0.5 - ribbonDist * 55, 0, 1);
    col = blendOver(col, 255, 255, 255, alpha * 0.97);
  }

  // 3. Bright golden-white AI sparkle at top-right corner of the bookmark
  const sparkleDist = sdSparkle(nx, ny, 0.73, 0.30, 0.165);
  if (sparkleDist < 0.02) {
    const alpha = clamp(0.5 - sparkleDist * 65, 0, 1);
    col = blendOver(col, 255, 244, 194, alpha);
  }

  // Tiny secondary sparkle
  const miniDist = sdSparkle(nx, ny, 0.80, 0.47, 0.068);
  if (miniDist < 0.02) {
    const alpha = clamp(0.5 - miniDist * 80, 0, 1);
    col = blendOver(col, 255, 255, 255, alpha * 0.9);
  }

  return col;
}

function renderIcon(size) {
  const ss = size <= 16 ? 4 : 3; // supersampling grid for clean anti-aliasing
  const rgba = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const nx = (x + (sx + 0.5) / ss) / size;
          const ny = (y + (sy + 0.5) / ss) / size;
          const [sr, sg, sb, sa] = samplePixel(nx, ny);
          r += sr * sa;
          g += sg * sa;
          b += sb * sa;
          a += sa;
        }
      }
      const samples = ss * ss;
      const outA = a / samples;
      const idx = (y * size + x) * 4;
      if (outA > 0.001) {
        rgba[idx] = Math.round(clamp(r / a, 0, 255));
        rgba[idx + 1] = Math.round(clamp(g / a, 0, 255));
        rgba[idx + 2] = Math.round(clamp(b / a, 0, 255));
        rgba[idx + 3] = Math.round(clamp(outA * 255, 0, 255));
      }
    }
  }
  return encodePNG(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = renderIcon(size);
  const outPath = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${size}x${size}, ${png.length} bytes)`);
}
