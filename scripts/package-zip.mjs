import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const DEFAULT_ROOT = path.resolve(import.meta.dirname, '..');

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

function walkFiles(baseDir, relPrefix) {
  const absDir = path.join(baseDir, relPrefix);
  if (!fs.existsSync(absDir)) return [];

  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const results = [];
  for (const entry of entries) {
    const relPath = path.posix.join(relPrefix, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(baseDir, relPath));
    } else if (entry.isFile()) {
      results.push({
        relPath,
        absPath: path.join(baseDir, ...relPath.split('/')),
      });
    }
  }
  return results;
}

function validateManifest(rootDir) {
  const manifestPath = path.join(rootDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`manifest.json not found at ${manifestPath}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest.version || typeof manifest.version !== 'string') {
    throw new Error('manifest.json must contain a valid string "version"');
  }

  const requiredPaths = [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    ...Object.values(manifest.action?.default_icon || {}),
    ...Object.values(manifest.icons || {}),
  ].filter(Boolean);

  for (const rel of requiredPaths) {
    const target = path.join(rootDir, ...rel.split('/'));
    if (!fs.existsSync(target)) {
      throw new Error(`manifest.json references missing file: ${rel}`);
    }
  }

  return manifest;
}

function encodeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Fixed DOS time/date (2026-01-01 00:00:00) for reproducible archives
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.relPath, 'utf8');
    const raw = fs.readFileSync(entry.absPath);
    const crc = crc32(raw);

    const useDeflate = raw.length > 0;
    const compressed = useDeflate ? zlib.deflateRawSync(raw, { level: 9 }) : raw;
    const method = useDeflate ? 8 : 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Packages only runtime extension files (`manifest.json`, `icons/**`, `src/**`) into a ZIP.
 * @param {{ rootDir?: string, outPath?: string }} [options]
 * @returns {{ outPath: string, version: string, files: string[], bytes: number }}
 */
export function buildExtensionZip({ rootDir = DEFAULT_ROOT, outPath } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const manifest = validateManifest(resolvedRoot);

  const entries = [
    { relPath: 'manifest.json', absPath: path.join(resolvedRoot, 'manifest.json') },
    ...walkFiles(resolvedRoot, 'icons'),
    ...walkFiles(resolvedRoot, 'src'),
  ].sort((a, b) => a.relPath.localeCompare(b.relPath));

  const targetPath = outPath
    ? path.resolve(outPath)
    : path.join(resolvedRoot, 'dist', `x-account-manager-v${manifest.version}.zip`);

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const zipBuffer = encodeZip(entries);
  fs.writeFileSync(targetPath, zipBuffer);

  return {
    outPath: targetPath,
    version: manifest.version,
    files: entries.map((e) => e.relPath),
    bytes: zipBuffer.length,
  };
}

function parseCliOutArg(argv) {
  const idx = argv.indexOf('--out');
  if (idx >= 0 && argv[idx + 1]) {
    return argv[idx + 1];
  }
  return undefined;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const outArg = parseCliOutArg(process.argv.slice(2));
  const res = buildExtensionZip({ outPath: outArg });
  console.log(`Built ${res.outPath} (${res.bytes} bytes, ${res.files.length} files, v${res.version})`);
}
