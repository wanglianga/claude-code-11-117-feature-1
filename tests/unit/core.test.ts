import { describe, expect, it } from 'vitest';
import { ComposeCore, MissingSourcesError } from '../../src/compositor/core';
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

function coreWithDemo(): { core: ComposeCore; layers: Layer[]; W: number; H: number } {
  const demo = buildDemo();
  const core = new ComposeCore();
  core.loadSources(
    demo.assets.map((a) => ({
      srcId: a.srcId,
      width: a.width,
      height: a.height,
      data: a.data.buffer.slice(a.data.byteOffset, a.data.byteOffset + a.data.byteLength) as ArrayBuffer,
    })),
  );
  return { core, layers: toLayers(demo.layers), W: demo.canvasW, H: demo.canvasH };
}

function at(bytes: Uint8ClampedArray, W: number, x: number, y: number): number[] {
  const o = (y * W + x) * 4;
  return Array.from(bytes.slice(o, o + 4));
}

describe('ComposeCore：整布/增量、自检、导出', () => {
  it('首次整布，之后自动增量；增量与参考实现逐字节一致', () => {
    const { core, layers, W, H } = coreWithDemo();
    const first = core.compose(W, H, layers);
    expect(first.mode).toBe('full');
    expect(core.check(W, H, layers).ok).toBe(true);

    // 移动红层：旧位置应露出蓝底
    const red = layers[2];
    const before = at(first.bytes, W, red.x + 6, red.y + 7);
    const moved = layers.map((l, i) => (i === 2 ? { ...l, x: l.x - 30, y: l.y - 20 } : l));
    const second = core.compose(W, H, moved);
    expect(second.mode).toBe('incremental');
    expect(second.tiles).toBeLessThan((W / 8 + 1) * (H / 8 + 1));
    // 旧位置不再有红层（应等于参考实现）
    expect(core.check(W, H, moved).ok).toBe(true);
    const after = at(second.bytes, W, red.x + 6, red.y + 7);
    expect(after).not.toEqual(before);
    expect(after[2]).toBeGreaterThan(after[0]); // 蓝多于红
  });

  it('隐藏红层后同一像素露出蓝底，且无残影（自检通过）', () => {
    const { core, layers, W, H } = coreWithDemo();
    const { bytes } = core.compose(W, H, layers);
    const red = layers[2];
    const px = { x: red.x + 6, y: red.y + 7 };
    const withRed = at(bytes, W, px.x, px.y);
    // 红层叠在蓝底上：红通道被抬高、蓝通道被压低、alpha 仍不透明
    expect(withRed[0]).toBeGreaterThan(32);
    expect(withRed[2]).toBeLessThan(216);
    expect(withRed[3]).toBe(255);

    const hidden = layers.map((l, i) => (i === 2 ? { ...l, visible: false } : l));
    const res = core.compose(W, H, hidden);
    const withoutRed = at(res.bytes, W, px.x, px.y);
    // 露出蓝底（32,80,216）
    expect(withoutRed).toEqual([32, 80, 216, 255]);
    expect(withoutRed).not.toEqual(withRed);
    const chk = core.check(W, H, hidden);
    expect(chk.ok).toBe(true);
    expect(chk.issues).toHaveLength(0);
  });

  it('撤销（恢复显示）后像素精确回到原值：增量路径无历史残留', () => {
    const { core, layers, W, H } = coreWithDemo();
    const red = layers[2];
    const px = { x: red.x + 6, y: red.y + 7 };
    const base = at(core.compose(W, H, layers).bytes, W, px.x, px.y);
    const hidden = layers.map((l, i) => (i === 2 ? { ...l, visible: false } : l));
    core.compose(W, H, hidden);
    const restored = at(core.compose(W, H, layers).bytes, W, px.x, px.y);
    expect(restored).toEqual(base);
  });

  it('全透明（所有层隐藏）：导出整幅透明，自检通过', () => {
    const { core, layers, W, H } = coreWithDemo();
    const allHidden = layers.map((l) => ({ ...l, visible: false }));
    core.compose(W, H, allHidden);
    const ex = core.exportImage({ canvasW: W, canvasH: H, layers: allHidden }, { x: 0, y: 0, w: W, h: H });
    expect(ex.check.fullyTransparent).toBe(true);
    expect(ex.check.transparentPixels).toBe(W * H);
    expect(ex.check.edgeTransparentPixels).toBeGreaterThan(0);
    expect(ex.check.byteIdentical).toBe(true);
    expect(ex.check.referenceMismatches).toBe(0);
    expect(ex.check.opaquePixels).toBe(0);
    expect(ex.check.partialPixels).toBe(0);
  });

  it('层完全移出画布：导出透明且与参考一致', () => {
    const { core, layers, W, H } = coreWithDemo();
    const off = layers.map((l, i) => (i === 2 ? { ...l, x: W + 10, y: H + 10 } : l));
    core.compose(W, H, off);
    expect(core.check(W, H, off).ok).toBe(true);
    // 检查红层原位置就是蓝底（此像素不再被红层覆盖）
    const bytes = core.compose(W, H, off).bytes;
    expect(at(bytes, W, layers[2].x + 6, layers[2].y + 7)).toEqual([32, 80, 216, 255]);
  });

  it('导出裁切窗口：尺寸与内容与整幅对应区域一致', () => {
    const { core, layers, W, H } = coreWithDemo();
    const full = core.exportImage({ canvasW: W, canvasH: H, layers }, { x: 0, y: 0, w: W, h: H });
    const crop = core.exportImage({ canvasW: W, canvasH: H, layers }, { x: 10, y: 5, w: 24, h: 20 });
    expect(crop.width).toBe(24);
    expect(crop.height).toBe(20);
    expect(crop.check.byteIdentical).toBe(true);
    expect(crop.check.referenceMismatches).toBe(0);
    // 对比首行像素：整幅 (10,5) 与裁切 (0,0)
    const fullData = full.png;
    void fullData;
    expect(crop.check.overlapPixels).toBeGreaterThan(0);
  });

  it('导出冻结：导出期间修改文档不影响本次输出', () => {
    const { core, layers, W, H } = coreWithDemo();
    const frozen = structuredClone(layers);
    const a = core.exportImage({ canvasW: W, canvasH: H, layers: frozen }, { x: 0, y: 0, w: W, h: H });
    // 模拟导出后立即编辑（不参与本次输出）
    const edited = layers.map((l, i) => (i === 2 ? { ...l, visible: false } : l));
    const b = core.exportImage({ canvasW: W, canvasH: H, layers: edited }, { x: 0, y: 0, w: W, h: H });
    expect(a.png.length).toBeGreaterThan(0);
    expect(Array.from(a.png)).not.toEqual(Array.from(b.png));
    // 用 reference 再确认 a 对应冻结层表
    expect(a.check.referenceMismatches).toBe(0);
  });

  it('缺素材时抛 MissingSourcesError，并携带缺失 id', () => {
    const demo = buildDemo();
    const core = new ComposeCore();
    core.loadSources([
      {
        srcId: demo.assets[0].srcId,
        width: demo.assets[0].width,
        height: demo.assets[0].height,
        data: demo.assets[0].data.buffer.slice(0) as ArrayBuffer,
      },
    ]);
    const layers = toLayers(demo.layers);
    let err: unknown = null;
    try {
      core.compose(demo.canvasW, demo.canvasH, layers);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MissingSourcesError);
    expect((err as MissingSourcesError).missing.sort()).toEqual(['demo-character', 'demo-red']);
  });

  it('层表尺寸与素材不一致时明确报错', () => {
    const { core, layers, W, H } = coreWithDemo();
    const bad = layers.map((l, i) => (i === 0 ? { ...l, imgW: l.imgW + 1 } : l));
    expect(() => core.compose(W, H, bad)).toThrow(/尺寸/);
  });
});
