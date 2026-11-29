import { describe, expect, it } from 'vitest';
import {
  blitStageRect,
  compositeFull,
  compositeTiles,
  createStage,
  layerBounds,
  mapIndex,
  rotationDims,
  rotatedBox,
  tileSizeFor,
  toByte,
} from '../../src/engine/composite';
import type { Layer } from '../../src/model/types';

function rgba(r: number, g: number, b: number, a: number): number[] {
  return [r, g, b, a];
}

function solidLayer(id: string, w: number, h: number, color: [number, number, number, number], extra: Partial<Layer> = {}): { layer: Layer; data: Uint8ClampedArray } {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = color[0];
    data[i * 4 + 1] = color[1];
    data[i * 4 + 2] = color[2];
    data[i * 4 + 3] = color[3];
  }
  const layer: Layer = {
    id,
    name: id,
    srcId: `${id}-src`,
    srcName: `${id}.png`,
    imgW: w,
    imgH: h,
    x: 0,
    y: 0,
    rotation: 0,
    opacity: 1,
    visible: true,
    ...extra,
  };
  return { layer, data };
}

function px(stage: ReturnType<typeof createStage>, W: number, x: number, y: number): number[] {
  const o = (y * W + x) * 4;
  return Array.from(stage.bytes.slice(o, o + 4));
}

describe('颜色语义：编码空间、预乘 source-over、四舍五入', () => {
  it('单层不透明：字节保持原值', () => {
    const W = 4;
    const H = 2;
    const st = createStage(W, H);
    const l = solidLayer('a', W, H, [32, 80, 216, 255]);
    compositeFull(W, H, [l], st);
    expect(px(st, W, 0, 0)).toEqual(rgba(32, 80, 216, 255));
    expect(px(st, W, 3, 1)).toEqual(rgba(32, 80, 216, 255));
  });

  it('半透明红盖不透明蓝：先预乘再还原，与手算一致', () => {
    // 蓝 (32,80,216,255) 底；红 (220,30,40,128) 顶
    const W = 1;
    const H = 1;
    const st = createStage(W, H);
    const blue = solidLayer('blue', 1, 1, [32, 80, 216, 255]);
    const red = solidLayer('red', 1, 1, [220, 30, 40, 128]);
    compositeFull(W, H, [blue, red], st);
    const aTop = 128 / 255;
    // 预乘：Cr = (220/255)*aTop + (32/255)*(1-aTop)
    const cr = (220 / 255) * aTop + (32 / 255) * (1 - aTop);
    const cg = (30 / 255) * aTop + (80 / 255) * (1 - aTop);
    const cb = (40 / 255) * aTop + (216 / 255) * (1 - aTop);
    const expected = [
      Math.round((cr / 1) * 255),
      Math.round((cg / 1) * 255),
      Math.round((cb / 1) * 255),
      255,
    ];
    expect(px(st, W, 0, 0)).toEqual(expected);
    // 确认为合成色，而非任一源色
    expect(px(st, W, 0, 0)).not.toEqual(rgba(220, 30, 40, 255));
    expect(px(st, W, 0, 0)).not.toEqual(rgba(32, 80, 216, 255));
  });

  it('半透明层叠在透明底上：A = 源 α，RGB 还原为源色', () => {
    const W = 1;
    const H = 1;
    const st = createStage(W, H);
    const red = solidLayer('red', 1, 1, [200, 10, 20, 128]);
    compositeFull(W, H, [red], st);
    // A=128/255，C'=(200/255)*A，还原 = 200
    expect(px(st, W, 0, 0)).toEqual([200, 10, 20, 128]);
    expect(st.A[0]).toBeCloseTo(128 / 255, 6);
  });

  it('层透明度参与有效 alpha；不透明底之上叠加乘法', () => {
    const W = 1;
    const st = createStage(W, 1);
    const blue = solidLayer('blue', 1, 1, [0, 0, 255, 255]);
    const white = solidLayer('w', 1, 1, [255, 255, 255, 255], { opacity: 0.25 });
    compositeFull(W, 1, [blue, white], st);
    // eff = 1*0.25：R = 255*0.25 = 63.75 → 64；B = 255*0.75 + 255*0.25 = 255
    expect(px(st, W, 0, 0)).toEqual([64, 64, 255, 255]);
  });

  it('alpha 为 0 时 RGB 统一为 0（不保留未预乘色）', () => {
    const W = 2;
    const st = createStage(W, 1);
    const hidden = solidLayer('h', 2, 1, [200, 100, 50, 0]);
    const invisible = solidLayer('inv', 2, 1, [10, 20, 30, 255], { visible: false });
    const zero = solidLayer('zero', 2, 1, [1, 2, 3, 255], { opacity: 0 });
    compositeFull(W, 1, [hidden, invisible, zero], st);
    expect(px(st, W, 0, 0)).toEqual([0, 0, 0, 0]);
    expect(st.A[0]).toBe(0);
    expect(st.C[0]).toBe(0);
  });

  it('字节四舍五入使用 Math.round：0.5 进位', () => {
    // 0.5/255 归一化 * 255 = 0.5 → Math.round = 1
    expect(toByte(0.5 / 255)).toBe(1);
    expect(toByte(0.4999 / 255)).toBe(0);
    expect(toByte(1)).toBe(255);
    expect(toByte(-1)).toBe(0);
    expect(toByte(2)).toBe(255);
  });

  it('直接改动前景层后，旧位置必须被清除（否则露出残影）', () => {
    const W = 6;
    const H = 1;
    const st = createStage(W, H);
    const bg = solidLayer('bg', W, H, [0, 0, 200, 255]);
    const fgAt0 = solidLayer('fg', 2, 1, [255, 0, 0, 255], { x: 0, y: 0 });
    compositeFull(W, H, [bg, fgAt0], st);
    expect(px(st, W, 0, 0)).toEqual([255, 0, 0, 255]);

    const fgAt4 = solidLayer('fg', 2, 1, [255, 0, 0, 255], { x: 4, y: 0 });
    const dirty = { x: 0, y: 0, w: W, h: H };
    compositeTiles(W, H, [bg, fgAt4], st, dirty);
    // 旧位置回到蓝底
    expect(px(st, W, 0, 0)).toEqual([0, 0, 200, 255]);
    expect(px(st, W, 4, 0)).toEqual([255, 0, 0, 255]);
  });
});

describe('旋转与越界', () => {
  const w = 3;
  const h = 2;
  // 素材：i = v*w+u，颜色编码 (10*u, 10*v, i)
  const mk = (): Uint8ClampedArray => {
    const d = new Uint8ClampedArray(w * h * 4);
    for (let v = 0; v < h; v++) {
      for (let u = 0; u < w; u++) {
        const i = v * w + u;
        d[i * 4] = u * 10;
        d[i * 4 + 1] = v * 10;
        d[i * 4 + 2] = i;
        d[i * 4 + 3] = 255;
      }
    }
    return d;
  };

  it('旋转后的包围盒尺寸互换', () => {
    expect(rotationDims(3, 2, 0)).toEqual([3, 2]);
    expect(rotationDims(3, 2, 90)).toEqual([2, 3]);
    expect(rotationDims(3, 2, 180)).toEqual([3, 2]);
    expect(rotationDims(3, 2, 270)).toEqual([2, 3]);
    const layer: Layer = { id: 'x', name: 'x', srcId: 's', srcName: 's', imgW: 3, imgH: 2, x: 5, y: 7, rotation: 90, opacity: 1, visible: true };
    expect(rotatedBox(layer)).toEqual({ x: 5, y: 7, w: 2, h: 3 });
  });

  it('顺时针 90°：绕左下角旋转，坐标映射可逆且覆盖完整', () => {
    const seen = new Set<number>();
    const [ow, oh] = rotationDims(w, h, 90);
    for (let v = 0; v < oh; v++) {
      for (let u = 0; u < ow; u++) {
        const i = mapIndex(u, v, w, h, 90);
        expect(i).toBeGreaterThanOrEqual(0);
        expect(i).toBeLessThan(w * h);
        seen.add(i);
      }
    }
    expect(seen.size).toBe(w * h);
  });

  it('顺时针 90°：围绕左下角，素材左下角→旋转后左上角，素材左上角→旋转后右上角', () => {
    const [ow, oh] = rotationDims(w, h, 90);
    const find = (sourceIdx: number) => {
      for (let v = 0; v < oh; v++) {
        for (let u = 0; u < ow; u++) {
          if (mapIndex(u, v, w, h, 90) === sourceIdx) return [u, v];
        }
      }
      throw new Error(`未找到源像素 ${sourceIdx}`);
    };
    // 素材左下角 (u=0, v=h-1) 索引 (h-1)*w
    expect(find((h - 1) * w)).toEqual([0, 0]);
    // 素材左上角 (0,0) → 旋转后右上角 (ow-1, 0)
    expect(find(0)).toEqual([ow - 1, 0]);
    // 素材右上角 (w-1,0) → 旋转后右下角
    expect(find(w - 1)).toEqual([ow - 1, oh - 1]);
  });

  it('180°/270° 映射亦为双射', () => {
    for (const r of [180, 270] as const) {
      const [ow, oh] = rotationDims(w, h, r);
      const seen = new Set<number>();
      for (let v = 0; v < oh; v++) for (let u = 0; u < ow; u++) seen.add(mapIndex(u, v, w, h, r));
      expect(seen.size).toBe(w * h);
    }
  });

  it('旋转越界：包围盒移出画布 → 可见区域为空，合成不残留', () => {
    const layer: Layer = { id: 'x', name: 'x', srcId: 's', srcName: 's', imgW: 3, imgH: 2, x: 100, y: 100, rotation: 90, opacity: 1, visible: true };
    expect(layerBounds(layer, 10, 10)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    const st = createStage(10, 10);
    compositeFull(10, 10, [{ layer, data: mk() }], st);
    for (let i = 0; i < 10 * 10; i++) {
      expect(st.bytes[i * 4 + 3]).toBe(0);
    }
  });

  it('旋转贴边时按画布裁切，不溢出到画布外', () => {
    const W = 4;
    const H = 4;
    const layer: Layer = { id: 'x', name: 'x', srcId: 's', srcName: 's', imgW: 3, imgH: 2, x: 3, y: 3, rotation: 90, opacity: 1, visible: true };
    // 包围盒 2x3，从 (3,3) 起只 1x1 可见
    expect(layerBounds(layer, W, H)).toEqual({ x: 3, y: 3, w: 1, h: 1 });
    const st = createStage(W, H);
    compositeFull(W, H, [{ layer, data: mk() }], st);
    // (0,0) 处旋转后局部坐标 u=0,v=0 → i=(h-1-0)*w+0=3 → 色 (0,10,3)
    expect(px(st, W, 3, 3)).toEqual([0, 10, 3, 255]);
    // 画布其余像素透明
    expect(px(st, W, 0, 0)).toEqual([0, 0, 0, 0]);
  });
});

describe('整布 vs 增量：逐字节一致', () => {
  const W = 64;
  const H = 48;
  const bg = solidLayer('bg', W, H, [32, 80, 216, 255]);
  const fg = solidLayer('fg', 12, 10, [220, 30, 40, 160], { x: 10, y: 12 });

  it('移动、旋转、隐藏、透明度变化后，分块增量与整布重画一致', () => {
    const full = createStage(W, H);
    const inc = createStage(W, H);
    const seqs: Array<{ layers: Array<{ layer: Layer; data: Uint8ClampedArray }>; dirty: { x: number; y: number; w: number; h: number } }> = [];

    let layers = [bg, fg];
    compositeFull(W, H, layers, full);
    compositeFull(W, H, layers, inc);
    expect(Array.from(inc.bytes)).toEqual(Array.from(full.bytes));

    // 1) 移动前景
    const moved = solidLayer('fg', 12, 10, [220, 30, 40, 160], { x: 40, y: 30 });
    const prevLayers = layers;
    layers = [bg, moved];
    const dirtyMove = { x: 10, y: 12, w: 42, h: 28 };
    compositeFull(W, H, layers, full);
    compositeTiles(W, H, layers, inc, dirtyMove);
    expect(Array.from(inc.bytes)).toEqual(Array.from(full.bytes));
    void prevLayers;
    seqs.push({ layers, dirty: dirtyMove });

    // 2) 旋转前景
    const rotated = solidLayer('fg', 12, 10, [220, 30, 40, 160], { x: 40, y: 30, rotation: 90 });
    layers = [bg, rotated];
    const dirtyRot = { x: 40, y: 30, w: 12, h: 12 };
    compositeFull(W, H, layers, full);
    compositeTiles(W, H, layers, inc, dirtyRot);
    expect(Array.from(inc.bytes)).toEqual(Array.from(full.bytes));

    // 3) 隐藏前景（脏区只算旧位置）
    const hidden = solidLayer('fg', 12, 10, [220, 30, 40, 160], { x: 40, y: 30, rotation: 90, visible: false });
    layers = [bg, hidden];
    const dirtyHide = { x: 40, y: 30, w: 10, h: 12 };
    compositeFull(W, H, layers, full);
    compositeTiles(W, H, layers, inc, dirtyHide);
    expect(Array.from(inc.bytes)).toEqual(Array.from(full.bytes));

    // 4) 恢复并改透明度
    const fade = solidLayer('fg', 12, 10, [220, 30, 40, 160], { x: 40, y: 30, rotation: 90, opacity: 0.4 });
    layers = [bg, fade];
    compositeFull(W, H, layers, full);
    compositeTiles(W, H, layers, inc, dirtyHide);
    expect(Array.from(inc.bytes)).toEqual(Array.from(full.bytes));
    expect(seqs.length).toBe(1);
  });

  it('分块尺寸按画布面积自适应，且不小于 8', () => {
    expect(tileSizeFor(32, 32)).toBe(8);
    expect(tileSizeFor(64, 64)).toBe(16);
    expect(tileSizeFor(256, 256)).toBe(32);
    expect(tileSizeFor(512, 512)).toBe(64);
  });

  it('blit 只写目标矩形，不触碰矩形外像素', () => {
    const st = createStage(8, 8);
    const base = solidLayer('base', 8, 8, [1, 2, 3, 255]);
    blitStageRect(st, 8, 8, [base], { x: 0, y: 0, w: 8, h: 8 });
    const before = Array.from(st.bytes);
    const red = solidLayer('r', 8, 8, [255, 0, 0, 255]);
    blitStageRect(st, 8, 8, [red], { x: 2, y: 2, w: 3, h: 3 });
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const o = (y * 8 + x) * 4;
        if (x >= 2 && x < 5 && y >= 2 && y < 5) {
          expect(Array.from(st.bytes.slice(o, o + 4))).toEqual([255, 0, 0, 255]);
        } else {
          expect(Array.from(st.bytes.slice(o, o + 4))).toEqual(before.slice(o, o + 4));
        }
      }
    }
  });
});
