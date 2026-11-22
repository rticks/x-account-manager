import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const ICONS_DIR = path.join(ROOT_DIR, 'icons');

/**
 * Computes standard CRC32 for PNG chunk integrity.
 * @param {Buffer} buf
 * @returns {number}
 */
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

/**
 * Builds a single PNG chunk with length, type, data, and CRC32.
 * @param {string} type
 * @param {Buffer} data
 * @returns {Buffer}
 */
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
 * Encodes an RGBA pixel buffer (Uint8Array of length width * height * 4) to PNG.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} rgba
 * @returns {Buffer}
 */
function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Signed distance to a rounded rectangle centered at (cx, cy).
 */
function sdRoundedBox(px, py, cx, cy, halfW, halfH, radius) {
  const r = Math.min(radius, halfW, halfH);
  const dx = Math.abs(px - cx) - (halfW - r);
  const dy = Math.abs(py - cy) - (halfH - r);
  const qx = Math.max(dx, 0);
  const qy = Math.max(dy, 0);
  return Math.hypot(qx, qy) + Math.min(Math.max(dx, dy), 0) - r;
}

/**
 * Exact continuous SDF for a shoulder/torso silhouette (dome top + subtly rounded flat bottom).
 */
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

/**
 * Combined SDF for a single profile silhouette (head + shoulders).
 */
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

function blendPixel(buf, idx, r, g, b, alpha) {
  const a = clamp01(alpha);
  if (a <= 0) return;
  const dstA = buf[idx + 3] / 255;
  const outA = a + dstA * (1 - a);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * a + buf[idx] * dstA * (1 - a)) / outA);
  buf[idx + 1] = Math.round((g * a + buf[idx + 1] * dstA * (1 - a)) / outA);
  buf[idx + 2] = Math.round((b * a + buf[idx + 2] * dstA * (1 - a)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

/**
 * Renders a strictly monochrome (#000000 x #FFFFFF) multi-account icon at size x size,
 * maintaining generous clear space on all sides and avoiding X's trademarked logo.
 * @param {number} size
 * @returns {Uint8Array}
 */
function renderIcon(size) {
  const rgba = new Uint8Array(size * size * 4);
  const s = size;
  const cx = s * 0.5;
  const cy = s * 0.5;
  const half = s * 0.47;
  const corner = s * 0.22;
  const aa = Math.max(0.85, s * 0.015);

  // Back profile (upper-right), kept well inside clear space margins
  const backProfile = {
    cx: s * 0.645,
    headY: s * 0.355,
    headR: s * 0.098,
    topY: s * 0.485,
    bottomY: s * 0.675,
    halfW: s * 0.15,
    topR: s * 0.135,
    botR: s * 0.028,
  };

  // Front primary profile (lower-left)
  const frontProfile = {
    cx: s * 0.405,
    headY: s * 0.405,
    headR: s * 0.116,
    topY: s * 0.555,
    bottomY: s * 0.765,
    halfW: s * 0.185,
    topR: s * 0.16,
    botR: s * 0.034,
  };

  const knockoutPad = Math.max(1.0, s * 0.048);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const idx = (y * size + x) * 4;

      // Pure #000000 rounded background
      const bgDist = sdRoundedBox(px, py, cx, cy, half, half, corner);
      const bgAlpha = clamp01(0.5 - bgDist / aa);
      if (bgAlpha <= 0) continue;

      blendPixel(rgba, idx, 0, 0, 0, bgAlpha);

      const frontDist = sdUserProfile(px, py, frontProfile);
      const backDist = sdUserProfile(px, py, backProfile);
      // Carve a crisp #000000 separation seam between front and back silhouettes
      const carvedBackDist = Math.max(backDist, -(frontDist - knockoutPad));
      const glyphDist = Math.min(frontDist, carvedBackDist);

      const glyphAlpha = clamp01(0.5 - glyphDist / aa) * bgAlpha;
      if (glyphAlpha > 0) {
        blendPixel(rgba, idx, 255, 255, 255, glyphAlpha);
      }
    }
  }

  return rgba;
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
for (const size of [16, 48, 128]) {
  const rgba = renderIcon(size);
  const png = encodePng(size, size, rgba);
  const outPath = path.join(ICONS_DIR, `icon${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}
