/**
 * 纯 TS 的 PNG 编解码（8 位 RGBA，非隔行）。
 * 由 fflate 负责 zlib/deflate，可在浏览器、Worker 与 Node 中确定性运行，
 * 便于“写出后再读回逐字节校验”。
 */
import { unzlibSync, zlibSync } from 'fflate';
import type { Rect } from '../model/types';

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}


function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32Into(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out, 4, 8 + data.length);
  writeU32Into(out, 8 + data.length, crc);
  return out;
}

function writeU32Into(arr: Uint8Array, at: number, v: number): void {
  arr[at] = (v >>> 24) & 0xff;
  arr[at + 1] = (v >>> 16) & 0xff;
  arr[at + 2] = (v >>> 8) & 0xff;
  arr[at + 3] = v & 0xff;
}

export function encodePng(
  bytes: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  if (width <= 0 || height <= 0) throw new Error(`非法 PNG 尺寸 ${width}x${height}`);
  if (bytes.length !== width * height * 4) {
    throw new Error(`PNG 字节长度不匹配：期望 ${width * height * 4}，实际 ${bytes.length}`);
  }
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const o = y * (stride + 1);
    raw[o] = 0; // filter: None
    raw.set(bytes.subarray(y * stride, y * stride + stride), o + 1);
  }
  const idat = zlibSync(raw, { level: 6 });

  const ihdr = new Uint8Array(13);
  writeU32Into(ihdr, 0, width);
  writeU32Into(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const parts = [
    new Uint8Array(SIGNATURE),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export interface DecodedPng {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** 只接受 8 位 RGBA、非隔行 PNG；其余明确报错，不做有损转换。 */
export function decodePng(png: Uint8Array): DecodedPng {
  for (let i = 0; i < SIGNATURE.length; i++) {
    if (png[i] !== SIGNATURE[i]) throw new Error('不是 PNG 文件');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let sawIhdr = false;
  const idat: Uint8Array[] = [];
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  while (off + 8 <= png.length) {
    const len = view.getUint32(off);
    const type = String.fromCharCode(png[off + 4], png[off + 5], png[off + 6], png[off + 7]);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > png.length) throw new Error('PNG 数据截断');
    if (type === 'IHDR') {
      if (len !== 13) throw new Error('IHDR 长度异常');
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = png[dataStart + 8];
      colorType = png[dataStart + 9];
      interlace = png[dataStart + 12];
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idat.push(png.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }
  if (!sawIhdr || width === 0 || height === 0) throw new Error('PNG 缺少有效 IHDR');
  if (bitDepth !== 8) throw new Error(`仅支持 8 位 PNG，实际 ${bitDepth} 位`);
  if (colorType !== 6) throw new Error(`仅支持 RGBA PNG（色型 6），实际色型 ${colorType}`);
  if (interlace !== 0) throw new Error('不支持隔行 PNG');
  if (idat.length === 0) throw new Error('PNG 缺少 IDAT');

  const total = idat.reduce((s, p) => s + p.length, 0);
  const z = new Uint8Array(total);
  let zo = 0;
  for (const p of idat) {
    z.set(p, zo);
    zo += p.length;
  }
  const raw = unzlibSync(z);
  const stride = width * 4;
  if (raw.length !== (stride + 1) * height) throw new Error('PNG 解压后长度异常');

  const out = new Uint8ClampedArray(stride * height);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1);
    const filter = raw[base];
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[base + 1 + x];
      const a = x >= 4 ? cur[x - 4] : 0;
      const b = prev[x];
      const c = x >= 4 ? prev[x - 4] : 0;
      let v: number;
      switch (filter) {
        case 0:
          v = rawByte;
          break;
        case 1:
          v = rawByte + a;
          break;
        case 2:
          v = rawByte + b;
          break;
        case 3:
          v = rawByte + ((a + b) >>> 1);
          break;
        case 4:
          v = rawByte + paeth(a, b, c);
          break;
        default:
          throw new Error(`未知 PNG 过滤类型 ${filter}`);
      }
      cur[x] = v & 0xff;
    }
    out.set(cur, y * stride);
    prev.set(cur);
  }
  return { width, height, data: out };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 从整幅字节中按矩形裁剪出新的字节数组（用于导出窗口） */
export function cropBytes(
  src: Uint8ClampedArray,
  srcW: number,
  rect: Rect,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rect.w * rect.h * 4);
  for (let y = 0; y < rect.h; y++) {
    const s = ((rect.y + y) * srcW + rect.x) * 4;
    out.set(src.subarray(s, s + rect.w * 4), y * rect.w * 4);
  }
  return out;
}
