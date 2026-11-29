import { describe, expect, it } from 'vitest';
import type { DocState, Layer } from '../../src/model/types';
import { fullCanvasDoc } from '../../src/state/studio';
import {
  addSeed,
  addStroke,
  attachConfirmResult,
  clearStrokes,
  createRegionDraft,
  deleteSeed,
  deleteRegionDraft,
  deleteStroke,
  draftColorSig,
  draftStructureSig,
  isConfirmColorStale,
  isConfirmStale,
  isConfirmStructureStale,
  moveSeed,
  setIntensity,
  setSeedColor,
} from '../../src/state/region';

function layer(id: string, w = 5, h = 1): Layer {
  return {
    id,
    name: id,
    srcId: `src-${id}`,
    srcName: `${id}.png`,
    imgW: w,
    imgH: h,
    x: 0,
    y: 0,
    rotation: 0,
    opacity: 1,
    visible: true,
  };
}

function docWithDraft(): { doc: DocState; draftId: string } {
  const src = layer('L');
  const doc = fullCanvasDoc(5, 1, [src]);
  const { doc: d2, draft } = createRegionDraft(doc, src, 'src-L:v1');
  return { doc: d2, draftId: draft.id };
}

describe('区域稿：种子唯一性与隔离约束', () => {
  it('种子号在稿内唯一且稳定递增', () => {
    const { doc, draftId } = docWithDraft();
    const r1 = addSeed(doc, draftId, 0, 0, false)!;
    const r2 = addSeed(r1.doc, draftId, 4, 0, true)!;
    const ids = r2.doc.regionDrafts[0].seeds.map((s) => s.id);
    expect(ids).toEqual([1, 2]);
    // 删除后再放，编号继续递增（稳定、不复用）
    const r3 = deleteSeed(r2.doc, draftId, 1);
    const r4 = addSeed(r3, draftId, 1, 0, false)!;
    expect(r4.doc.regionDrafts[0].seeds.map((s) => s.id)).toEqual([2, 3]);
  });

  it('同像素不放两个种子', () => {
    const { doc, draftId } = docWithDraft();
    const r1 = addSeed(doc, draftId, 2, 0, false)!;
    expect(addSeed(r1.doc, draftId, 2, 0, true)).toBeNull();
  });

  it('种子不能落在隔离像素；隔离笔迹也不能覆盖种子', () => {
    const { doc, draftId } = docWithDraft();
    // 先在 x=3 放种子，再画覆盖 x=3 的笔迹 → 拒绝
    const withSeed = addSeed(doc, draftId, 3, 0, false)!.doc;
    const blocked = addStroke(withSeed, draftId, [
      { x: 2.5, y: -0.5 },
      { x: 2.5, y: 0.5 },
    ]);
    expect(blocked!.conflictSeed).toBe(1);
    expect(blocked!.doc).toBe(withSeed); // 拒绝时文档不变

    // 先隔离 x=1，再在 x=1 放种子 → 拒绝
    const stroked = addStroke(doc, draftId, [
      { x: 0.5, y: -0.5 },
      { x: 0.5, y: 0.5 },
    ])!.doc;
    expect(addSeed(stroked, draftId, 1, 0, false)).toBeNull();
  });

  it('移动种子不能进入隔离像素或其它种子格', () => {
    const { doc, draftId } = docWithDraft();
    const d = addSeed(addSeed(doc, draftId, 0, 0, false)!.doc, draftId, 4, 0, false)!.doc;
    expect(moveSeed(d, draftId, 1, 4, 0)).toBeNull(); // 占用
    // 隔离 x=2
    const blocked = addStroke(d, draftId, [
      { x: 1.5, y: -0.5 },
      { x: 1.5, y: 0.5 },
    ])!.doc;
    expect(moveSeed(blocked, draftId, 1, 2, 0)).toBeNull(); // 隔离像素
    expect(moveSeed(blocked, draftId, 1, 3, 0)).not.toBeNull();
  });

  it('越界坐标拒绝', () => {
    const { doc, draftId } = docWithDraft();
    expect(addSeed(doc, draftId, 5, 0, false)).toBeNull();
    expect(addSeed(doc, draftId, -1, 0, false)).toBeNull();
  });
});

describe('区域稿：结构签名与色表签名分离', () => {
  it('改颜色/强度不改变结构签名（不重求标签），但改变色表签名（需重新确认）', () => {
    const { doc, draftId } = docWithDraft();
    const d = addSeed(doc, draftId, 0, 0, false)!.doc;
    const struct0 = draftStructureSig(d.regionDrafts[0]);
    const colored = setSeedColor(d, draftId, 1, { color: { r: 1, g: 2, b: 3, a: 200 } });
    expect(draftStructureSig(colored.regionDrafts[0])).toBe(struct0);
    expect(draftColorSig(colored.regionDrafts[0])).not.toBe(draftColorSig(d.regionDrafts[0]));
    const intense = setIntensity(d, draftId, 0.4);
    expect(draftStructureSig(intense.regionDrafts[0])).toBe(struct0);
  });

  it('移动种子/改笔迹改变结构签名', () => {
    const { doc, draftId } = docWithDraft();
    const d = addSeed(doc, draftId, 0, 0, false)!.doc;
    const s0 = draftStructureSig(d.regionDrafts[0]);
    const moved = moveSeed(d, draftId, 1, 1, 0)!;
    expect(draftStructureSig(moved.regionDrafts[0])).not.toBe(s0);
    const stroked = addStroke(d, draftId, [{ x: 3.5, y: -0.5 }, { x: 3.5, y: 0.5 }])!.doc;
    expect(draftStructureSig(stroked.regionDrafts[0])).not.toBe(s0);
  });

  it('删除笔迹后隔离像素消失', () => {
    const { doc, draftId } = docWithDraft();
    const stroked = addStroke(doc, draftId, [{ x: 2.5, y: -0.5 }, { x: 2.5, y: 0.5 }])!.doc;
    const strokeId = stroked.regionDrafts[0].strokes[0].id;
    const cleared = deleteStroke(stroked, draftId, strokeId);
    expect(cleared.regionDrafts[0].strokes).toHaveLength(0);
    const clearedAll = clearStrokes(stroked, draftId);
    expect(clearedAll.regionDrafts[0].strokes).toHaveLength(0);
  });
});

describe('区域稿：确认快照过期判定', () => {
  it('结构、源变换、色表任一变化都标记需重新确认', () => {
    const { doc, draftId } = docWithDraft();
    const withSeed = addSeed(doc, draftId, 0, 0, false)!.doc;
    const draft = withSeed.regionDrafts[0];
    const resultLayer: Layer = {
      ...layer('R'),
      id: 'R1',
      name: '结果层',
      srcId: 'region-src',
      regionDraftId: draftId,
    };
    const snapshot = {
      x: 0,
      y: 0,
      rotation: 0 as const,
      intensity: 1,
      structureSig: draftStructureSig(draft),
      colorSig: draftColorSig(draft),
    };
    const confirmed = attachConfirmResult(withSeed, draftId, snapshot, resultLayer, 'rs-1');
    const cd = confirmed.regionDrafts[0];
    expect(isConfirmStale(confirmed, cd)).toBe(false);

    // 色表变化
    const recolored = setSeedColor(confirmed, draftId, 1, { color: { r: 9, g: 9, b: 9, a: 255 } });
    expect(isConfirmColorStale(recolored.regionDrafts[0])).toBe(true);
    expect(isConfirmStale(recolored, recolored.regionDrafts[0])).toBe(true);

    // 结构变化（移动种子）
    const moved = moveSeed(confirmed, draftId, 1, 1, 0)!;
    expect(isConfirmStructureStale(moved.regionDrafts[0])).toBe(true);

    // 源层平移
    const shifted: DocState = {
      ...confirmed,
      layers: confirmed.layers.map((l) => (l.id === 'L' ? { ...l, x: 7 } : l)),
    };
    expect(isConfirmStale(shifted, shifted.regionDrafts[0])).toBe(true);
  });

  it('重复确认只替换同一结果层，不新增层', () => {
    const { doc, draftId } = docWithDraft();
    const withSeed = addSeed(doc, draftId, 0, 0, false)!.doc;
    const draft = withSeed.regionDrafts[0];
    const mk = (id: string) => ({
      ...layer(id),
      id,
      srcId: `src-${id}`,
      regionDraftId: draftId,
    });
    const snap = {
      x: 0,
      y: 0,
      rotation: 0 as const,
      intensity: 1,
      structureSig: draftStructureSig(draft),
      colorSig: draftColorSig(draft),
    };
    const once = attachConfirmResult(withSeed, draftId, snap, mk('R1'), 'rs-1');
    expect(once.layers.map((l) => l.id)).toEqual(['L', 'R1']);
    expect(once.regionDrafts[0].resultSrcId).toBe('rs-1');
    // 同 layerId 再次确认：替换而非叠加，且结果素材 ID 换新（驱动重载/标脏）
    const twice = attachConfirmResult(
      once,
      draftId,
      snap,
      { ...mk('R1'), opacity: 0.5, srcId: 'rs-2' },
      'rs-2',
    );
    expect(twice.layers.map((l) => l.id)).toEqual(['L', 'R1']);
    expect(twice.layers.find((l) => l.id === 'R1')!.opacity).toBe(0.5);
    expect(twice.regionDrafts[0].resultSrcId).toBe('rs-2');
    expect(twice.regionDrafts[0].resultSrcSeq).toBe(2);
  });

  it('删除区域稿连带删除结果层', () => {
    const { doc, draftId } = docWithDraft();
    const withSeed = addSeed(doc, draftId, 0, 0, false)!.doc;
    const draft = withSeed.regionDrafts[0];
    const resultLayer = { ...layer('R1'), regionDraftId: draftId };
    const snap = {
      x: 0,
      y: 0,
      rotation: 0 as const,
      intensity: 1,
      structureSig: draftStructureSig(draft),
      colorSig: draftColorSig(draft),
    };
    const confirmed = attachConfirmResult(withSeed, draftId, snap, resultLayer, 'rs-1');
    const removed = deleteRegionDraft(confirmed, draftId);
    expect(removed.regionDrafts).toHaveLength(0);
    expect(removed.layers.map((l) => l.id)).toEqual(['L']);
    expect(removed.activeRegionId).toBeNull();
  });
});
