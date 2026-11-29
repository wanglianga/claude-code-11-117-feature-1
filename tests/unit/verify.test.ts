import { describe, expect, it } from 'vitest';
import { compareBytes, findGhosts, referenceComposite, runPixelCheck } from '../../src/engine/verify';
import { blitStageRect, compositeFull, createStage } from '../../src/engine/composite';
import { buildDemo } from '../../src/demo/assets';
import type { Layer, LayerInput } from '../../src/model/types';

function toLayers(inputs: LayerInput[]): Layer[] {
  return inputs.map((l, i) => ({
    id: `l${i}`,
    name: l.name,
    srcId: l.srcId,
    srcName: l.srcName,
    imgW: l.imgW,
    imgH: l.imgH,
    x: l.x,
    y: l.y,
    rotation: l.rotation ?? 0,
    opacity: l.opacity ?? 1,
    visible: l.visible ?? true,
  }));
}

function demoPixels() {
  const demo = buildDemo();
  const layers = toLayers(demo.layers);
  return {
    W: demo.canvasW,
    H: demo.canvasH,
    layers,
    pixels: demo.assets.map((a, i) => ({ layer: layers[i], data: a.data })),
  };
}

describe('像素自检：参考实现与残影检测', () => {
  it('参考实现与整布合成逐字节一致', () => {
    const { W, H, layers, pixels } = demoPixels();
    const st = createStage(W, H);
    compositeFull(W, H, pixels, st);
    const ref = referenceComposite(W, H, pixels);
    expect(compareBytes(st.bytes, ref, W, H)).toHaveLength(0);
    expect(runPixelCheck(W, H, pixels, st.bytes).ok).toBe(true);
    void layers;
  });

  it('旧位置不清理时，逐字节对照抓出不一致；清空后漏画时，残影检查抓出透明洞', () => {
    const W = 12;
    const H = 12;
    const W2 = 6;
    const H2 = 6;
    // 一个 4x4 不透明红块
    const block = (): Uint8ClampedArray => {
      const d = new Uint8ClampedArray(W2 * H2 * 4);
      for (let y = 1; y < 5; y++) {
        for (let x = 1; x < 5; x++) {
          const o = (y * W2 + x) * 4;
          d[o] = 220;
          d[o + 3] = 255;
        }
      }
      return d;
    };
    const mkLayer = (x: number, y: number): Layer => ({
      id: 'fg', name: 'fg', srcId: 'fg', srcName: 'fg.png', imgW: W2, imgH: H2, x, y, rotation: 0, opacity: 1, visible: true,
    });
    // 层表现状：前景在 (7,7)
    const current = mkLayer(7, 7);
    const prev = mkLayer(1, 1);
    const st = createStage(W, H);
    // 模拟“错误增量”：先画旧位置，再只画新位置，但不清旧位置
    blitStageRect(st, W, H, [{ layer: prev, data: block() }], { x: 0, y: 0, w: W, h: H });
    blitStageRect(st, W, H, [{ layer: current, data: block() }], { x: 6, y: 6, w: 6, h: 6 });
    const pixels = [{ layer: current, data: block() }];
    const res = runPixelCheck(W, H, pixels, st.bytes);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.kind === 'mismatch')).toBe(true);

    // 另一方向：舞台被清出一个透明洞（漏画），残影检查应抓到
    const holeStage = createStage(W, H);
    blitStageRect(holeStage, W, H, [{ layer: current, data: block() }], { x: 0, y: 0, w: W, h: H });
    // 人为把块中心挖空（模拟“清了却没有重画”）
    const cx = current.x + 3;
    const cy = current.y + 3;
    holeStage.bytes[(cy * W + cx) * 4 + 3] = 0;
    const holeRes = runPixelCheck(W, H, pixels, holeStage.bytes);
    expect(holeRes.ok).toBe(false);
    expect(holeRes.issues.some((i) => i.kind === 'ghost')).toBe(true);
  });

  it('干净的全透明画布无残影', () => {
    const W = 8;
    const H = 8;
    const allTransparent = new Uint8ClampedArray(W * H * 4);
    expect(findGhosts(allTransparent, W, H)).toHaveLength(0);
  });

  it('全不透明像素中的一个透明“洞”被标记为疑似残影', () => {
    const W = 4;
    const H = 4;
    const data = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) data[i * 4 + 3] = 255;
    // 中央 (1,1) 挖空
    data[(1 * W + 1) * 4 + 3] = 0;
    const ghosts = findGhosts(data, W, H);
    expect(ghosts).toHaveLength(1);
    expect(ghosts[0].rect).toMatchObject({ x: 1, y: 1 });
  });

  it('compareBytes 在长度不一致时明确报错', () => {
    const issues = compareBytes(new Uint8ClampedArray(4), new Uint8ClampedArray(8), 1, 1);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/长度/);
  });
});
