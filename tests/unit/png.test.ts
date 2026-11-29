import { describe, expect, it } from 'vitest';
import { cropBytes, decodePng, encodePng } from '../../src/engine/png';

function pattern(w: number, h: number): Uint8ClampedArray {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      d[o] = (x * 17) & 255;
      d[o + 1] = (y * 31) & 255;
      d[o + 2] = (x * y) & 255;
      d[o + 3] = (x + y) % 7 === 0 ? 0 : x % 2 === 0 ? 255 : 128;
    }
  }
  return d;
}

describe('PNG 编解码（8 位 RGBA 非隔行）', () => {
  it('编码 → 解码逐字节一致（含透明与半透明）', () => {
    const w = 13;
    const h = 9;
    const src = pattern(w, h);
    const png = encodePng(src, w, h);
    expect(Array.from(png.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const back = decodePng(png);
    expect(back.width).toBe(w);
    expect(back.height).toBe(h);
    expect(Array.from(back.data)).toEqual(Array.from(src));
  });

  it('全透明图像可编解码，字节全 0', () => {
    const w = 5;
    const h = 4;
    const src = new Uint8ClampedArray(w * h * 4);
    const back = decodePng(encodePng(src, w, h));
    expect(Array.from(back.data)).toEqual(Array.from(src));
  });

  it('1x1 尺寸边界', () => {
    const src = new Uint8ClampedArray([7, 8, 9, 10]);
    const back = decodePng(encodePng(src, 1, 1));
    expect(Array.from(back.data)).toEqual([7, 8, 9, 10]);
  });

  it('裁剪字节与原始区域一致', () => {
    const w = 10;
    const h = 6;
    const src = pattern(w, h);
    const sub = cropBytes(src, w, { x: 3, y: 2, w: 4, h: 3 });
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 4; x++) {
        const so = ((2 + y) * w + (3 + x)) * 4;
        const oo = (y * 4 + x) * 4;
        expect(Array.from(sub.slice(oo, oo + 4))).toEqual(Array.from(src.slice(so, so + 4)));
      }
    }
  });

  it('长度不匹配时明确报错', () => {
    expect(() => encodePng(new Uint8ClampedArray(3), 2, 2)).toThrow(/长度/);
    expect(() => encodePng(new Uint8ClampedArray(0), 0, 0)).toThrow(/尺寸/);
  });

  it('非法 PNG 明确报错', () => {
    expect(() => decodePng(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]))).toThrow(/PNG/);
  });
});
