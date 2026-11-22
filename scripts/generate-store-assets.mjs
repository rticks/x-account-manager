import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const STORE_DIR = path.join(ROOT_DIR, 'store');

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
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

/**
 * Encodes an opaque 24-bit RGB buffer (color type 2, no alpha channel) as required by Chrome Web Store.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} rgb
 * @returns {Buffer}
 */
function encodeRgbPng(width, height, rgb) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type 2: Truecolor RGB (NO alpha)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sdRoundedBox(px, py, cx, cy, halfW, halfH, radius) {
  const r = Math.min(radius, halfW, halfH);
  const dx = Math.abs(px - cx) - (halfW - r);
  const dy = Math.abs(py - cy) - (halfH - r);
  const qx = Math.max(dx, 0);
  const qy = Math.max(dy, 0);
  return Math.hypot(qx, qy) + Math.min(Math.max(dx, dy), 0) - r;
}

function sdShoulders(px, py, cx, topY, bottomY, halfW, topR, botR) {
  const pad = Math.max(topR, botR) + 4;
  const topBox = sdRoundedBox(
    px,
    py,
    cx,
    (topY + bottomY + pad) * 0.5,
    halfW,
    (bottomY + pad - topY) * 0.5,
    topR
  );
  const botBox = sdRoundedBox(
    px,
    py,
    cx,
    (topY - pad + bottomY) * 0.5,
    halfW,
    (bottomY - (topY - pad)) * 0.5,
    botR
  );
  return Math.max(topBox, botBox);
}

function sdUserProfile(px, py, profile) {
  const headDist = Math.hypot(px - profile.cx, py - profile.headY) - profile.headR;
  const shoulderDist = sdShoulders(
    px,
    py,
    profile.cx,
    profile.topY,
    profile.bottomY,
    profile.halfW,
    profile.topR,
    profile.botR
  );
  return Math.min(headDist, shoulderDist);
}

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function mixRgb(buf, idx, r, g, b, alpha) {
  const a = clamp01(alpha);
  if (a <= 0) return;
  buf[idx] = Math.round(r * a + buf[idx] * (1 - a));
  buf[idx + 1] = Math.round(g * a + buf[idx + 1] * (1 - a));
  buf[idx + 2] = Math.round(b * a + buf[idx + 2] * (1 - a));
}

/**
 * Generates a 440x280 opaque 24-bit RGB promo tile with strictly monochrome (#000000 / #FFFFFF) emblem.
 */
function renderPromoSmall(width = 440, height = 280) {
  const rgb = new Uint8Array(width * height * 3); // initialized to pure #000000
  const cx = width * 0.5;
  const cy = height * 0.5;
  const s = 176;
  const ox = cx - s * 0.5;
  const oy = cy - s * 0.5;
  const aa = 1.4;

  const backProfile = {
    cx: ox + s * 0.645,
    headY: oy + s * 0.355,
    headR: s * 0.098,
    topY: oy + s * 0.485,
    bottomY: oy + s * 0.675,
    halfW: s * 0.15,
    topR: s * 0.135,
    botR: s * 0.028,
  };

  const frontProfile = {
    cx: ox + s * 0.405,
    headY: oy + s * 0.405,
    headR: s * 0.116,
    topY: oy + s * 0.555,
    bottomY: oy + s * 0.765,
    halfW: s * 0.185,
    topR: s * 0.16,
    botR: s * 0.034,
  };

  const knockoutPad = s * 0.048;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const idx = (y * width + x) * 3;

      // Subtle monochrome rounded frame around center emblem
      const cardDist = sdRoundedBox(px, py, cx, cy, 86, 86, 36);
      const borderAlpha = clamp01(0.5 - (Math.abs(cardDist) - 0.75) / aa);
      if (borderAlpha > 0) {
        mixRgb(rgb, idx, 42, 46, 50, borderAlpha);
      }

      const frontDist = sdUserProfile(px, py, frontProfile);
      const backDist = sdUserProfile(px, py, backProfile);
      const carvedBackDist = Math.max(backDist, -(frontDist - knockoutPad));
      const glyphDist = Math.min(frontDist, carvedBackDist);

      const glyphAlpha = clamp01(0.5 - glyphDist / aa);
      if (glyphAlpha > 0) {
        mixRgb(rgb, idx, 255, 255, 255, glyphAlpha);
      }
    }
  }

  return rgb;
}

fs.mkdirSync(STORE_DIR, { recursive: true });
const rgb = renderPromoSmall(440, 280);
const png = encodeRgbPng(440, 280, rgb);
const outPath = path.join(STORE_DIR, 'promo-small-440x280.png');
fs.writeFileSync(outPath, png);
console.log(`Generated ${outPath} (${png.length} bytes)`);
