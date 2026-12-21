"use strict";

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || "");
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { dosTime: dosTime >>> 0, dosDate: dosDate >>> 0 };
}

function buildZip(entries, options) {
  const list = Array.isArray(entries) ? entries : [];
  const stamp = dosDateTime(options && options.date);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of list) {
    const name = String(entry.name || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!name) continue;
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data == null ? "" : entry.data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(stamp.dosTime, 10);
    local.writeUInt16LE(stamp.dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const localChunk = Buffer.concat([local, nameBuf, data]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(stamp.dosTime, 12);
    central.writeUInt16LE(stamp.dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(localChunk);
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += localChunk.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, eocd]);
}

function parseZip(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || "");
  if (data.length < 22) throw new Error("ZIP 过短");
  let eocd = -1;
  for (let i = data.length - 22; i >= 0 && i >= data.length - 22 - 65535; i -= 1) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("找不到 ZIP 目录");
  const count = data.readUInt16LE(eocd + 10);
  let off = data.readUInt32LE(eocd + 16);
  const files = {};
  for (let i = 0; i < count; i += 1) {
    if (off + 46 > data.length || data.readUInt32LE(off) !== 0x02014b50) {
      throw new Error("ZIP 中央目录损坏");
    }
    const method = data.readUInt16LE(off + 10);
    const size = data.readUInt32LE(off + 20);
    const nameLen = data.readUInt16LE(off + 28);
    const extraLen = data.readUInt16LE(off + 30);
    const commentLen = data.readUInt16LE(off + 32);
    const localOff = data.readUInt32LE(off + 42);
    const name = data.slice(off + 46, off + 46 + nameLen).toString("utf8");
    if (method !== 0) throw new Error(`不支持的压缩方式 ${method}`);
    if (localOff + 30 > data.length || data.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error("ZIP 本地头损坏");
    }
    const localNameLen = data.readUInt16LE(localOff + 26);
    const localExtra = data.readUInt16LE(localOff + 28);
    const start = localOff + 30 + localNameLen + localExtra;
    files[name] = data.slice(start, start + size);
    off += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

module.exports = {
  crc32,
  buildZip,
  parseZip,
};
