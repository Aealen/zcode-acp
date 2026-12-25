// 将仓库根的 ACP 核心（zcode-acp.cjs / resolve-zcode.cjs / model-value.cjs）与 cindy-plugin/ 宿主包装
// 打成包内同层扁平布局的 .cindy 压缩包（零依赖纯 Node）。包内 require('./...') 与根目录一致。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.join(HERE, 'cindy-plugin');
const CORE_FILES = ['zcode-acp.cjs', 'resolve-zcode.cjs', 'model-value.cjs'];

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

// Read back a packed .cindy archive: parse the end-of-central-directory record,
// walk every central directory entry, inflate its payload and verify CRC32 and
// byte length. Returns { files, sha256 } or throws on any mismatch.
function verifyCindyPackage(filePath) {
  const buf = fs.readFileSync(filePath);
  const minEocd = 22;
  if (buf.length < minEocd) throw new Error('file is too small to be a zip archive');
  let eocdPos = -1;
  const scanStart = Math.max(0, buf.length - minEocd - 0xffff);
  for (let i = buf.length - minEocd; i >= scanStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + minEocd + commentLen === buf.length) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos < 0) throw new Error('end of central directory record not found');
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const centralSize = buf.readUInt32LE(eocdPos + 12);
  const centralOffset = buf.readUInt32LE(eocdPos + 16);
  if (centralOffset + centralSize > buf.length) {
    throw new Error('central directory extends past end of file');
  }

  let pos = centralOffset;
  const names = [];
  for (let index = 0; index < totalEntries; index++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`central directory header #${index} is invalid`);
    }
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > buf.length) throw new Error(`central directory header #${index} is truncated`);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos = headerEnd;

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`local file header for ${name} is invalid`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    if (localOffset + 30 + localNameLen > buf.length) {
      throw new Error(`local file header for ${name} is truncated`);
    }
    const localName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8');
    if (localName !== name) {
      throw new Error(`name mismatch for ${name}: local header says ${localName}`);
    }
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw new Error(`compressed data for ${name} extends past end of file`);
    const compressed = buf.subarray(dataStart, dataEnd);

    let raw;
    if (method === 0) {
      raw = Buffer.from(compressed);
    } else if (method === 8) {
      raw = zlib.inflateRawSync(compressed);
    } else {
      throw new Error(`unsupported compression method ${method} for ${name}`);
    }
    if (raw.length !== uncompSize) {
      throw new Error(`size mismatch for ${name}: expected ${uncompSize}, got ${raw.length}`);
    }
    const actualCrc = crc32(raw);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC32 mismatch for ${name}: expected ${expectedCrc.toString(16)}, got ${actualCrc.toString(16)}`,
      );
    }
    names.push(name);
  }
  if (pos !== centralOffset + centralSize) {
    throw new Error('central directory size does not match its entries');
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { files: names.length, sha256 };
}

const cliArgs = process.argv.slice(2);
const verifyIndex = cliArgs.indexOf('--verify');
if (verifyIndex >= 0) {
  const target = cliArgs[verifyIndex + 1];
  if (!target) {
    console.error('Usage: node pack-cindy.mjs --verify <file.cindy>');
    process.exit(1);
  }
  const targetPath = path.resolve(process.cwd(), target);
  try {
    const { files: count, sha256 } = verifyCindyPackage(targetPath);
    console.log(`VERIFY OK ${count} files`);
    console.log(`SHA-256: ${sha256}`);
    process.exit(0);
  } catch (err) {
    console.error(`VERIFY FAILED: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(SRC_DIR, 'ghost.json'), 'utf8'));
const OUT_FILE = path.join(HERE, `${manifest.id}-${manifest.version}.cindy`);

function walkFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else if (entry.isFile()) out.push({ rel, full });
  }
  return out;
}

const files = [
  ...CORE_FILES.map((name) => ({ rel: name, full: path.join(HERE, name) })),
  ...walkFiles(SRC_DIR),
];
const localParts = [];
const centralParts = [];
let offset = 0;

for (const file of files) {
  const nameBuf = Buffer.from(file.rel, 'utf8');
  const raw = fs.readFileSync(file.full);
  const comp = zlib.deflateRawSync(raw);
  const crc = crc32(raw);

  // Valid DOS time/date (2026-12-14 00:00:00)
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (12 << 5) | 14;

  // Local file header (30 bytes + name)
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(0x0800, 6); // UTF-8 flag
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt16LE(dosTime, 10);
  local.writeUInt16LE(dosDate, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  nameBuf.copy(local, 30);

  localParts.push(local, comp);

  // Central directory header (46 bytes + name)
  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x0314, 4); // version made by (Unix, 2.0)
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(dosTime, 12);
  central.writeUInt16LE(dosDate, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(comp.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
  central.writeUInt32LE(offset, 42);
  nameBuf.copy(central, 46);

  centralParts.push(central);
  offset += local.length + comp.length;
}

const centralBuf = Buffer.concat(centralParts);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(0, 4);
eocd.writeUInt16LE(0, 6);
eocd.writeUInt16LE(files.length, 8);
eocd.writeUInt16LE(files.length, 10);
eocd.writeUInt32LE(centralBuf.length, 12);
eocd.writeUInt32LE(offset, 16);
eocd.writeUInt16LE(0, 20);

const zipBuf = Buffer.concat([...localParts, centralBuf, eocd]);
fs.writeFileSync(OUT_FILE, zipBuf);
const sha = crypto.createHash('sha256').update(zipBuf).digest('hex');

console.log(`Packed ${OUT_FILE}`);
console.log(`Files (${files.length}):`, files.map((f) => f.rel).join(', '));
console.log(`Size: ${zipBuf.length} bytes, SHA-256: ${sha}`);
