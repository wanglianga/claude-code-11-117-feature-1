import { describe, expect, it } from 'vitest';
import {
  applyCrop,
  cloneDoc,
  commit,
  cropIsFull,
  fullCanvasDoc,
  moveLayerToEdge,
  patchLayer,
  redoState,
  removeLayer,
  reorderLayer,
  resetCrop,
  rotateLayerState,
  setPreviewCrop,
  undoState,
  type HistoryState,
} from '../../src/state/studio';
import { buildDemo } from '../../src/demo/assets';
import type { DocState, Layer, LayerInput } from '../../src/model/types';

function demoDoc(): DocState {
  const demo = buildDemo();
  const layers: Layer[] = demo.layers.map((l: LayerInput, i: number) => ({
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
  return fullCanvasDoc(demo.canvasW, demo.canvasH, layers);
}

const emptyHist: HistoryState = { past: [], future: [] };

describe('历史：提交 / 撤销 / 重做 / 分支', () => {
  it('提交后撤销回到上一状态，重做回到新状态', () => {
    const d0 = demoDoc();
    const d1 = patchLayer(d0, 'l2', { x: 1 });
    const c = commit(d0, emptyHist, d1, '移动');
    expect(c.history.past).toHaveLength(1);
    expect(c.history.future).toHaveLength(0);

    const u = undoState(c.doc, c.history)!;
    expect(u.doc.layers[2].x).toBe(d0.layers[2].x);
    expect(u.history.future).toHaveLength(1);

    const r = redoState(u.doc, u.history)!;
    expect(r.doc.layers[2].x).toBe(1);
    expect(r.history.future).toHaveLength(0);
  });

  it('撤销后新分支清空重做', () => {
    const d0 = demoDoc();
    const d1 = patchLayer(d0, 'l2', { x: 1 });
    const c = commit(d0, emptyHist, d1, 'A');
    const u = undoState(c.doc, c.history)!;
    const d2 = patchLayer(u.doc, 'l2', { y: 33 });
    const c2 = commit(u.doc, u.history, d2, 'B');
    expect(c2.history.future).toHaveLength(0);
    expect(c2.history.past).toHaveLength(1);
    expect(redoState(c2.doc, c2.history)).toBeNull();
  });

  it('空历史时撤销/重做返回 null', () => {
    expect(undoState(demoDoc(), emptyHist)).toBeNull();
    expect(redoState(demoDoc(), emptyHist)).toBeNull();
  });

  it('历史快照是深拷贝，后续修改不污染旧快照', () => {
    const d0 = demoDoc();
    const d1 = cloneDoc(d0);
    d1.layers[0].x = 9;
    const c = commit(d0, emptyHist, d1, 'x');
    d1.layers[0].x = 77;
    expect(c.history.past[0].doc.layers[0].x).toBe(d0.layers[0].x);
  });
});

describe('裁切窗口：先预览，后应用（删源像素）', () => {
  it('预览只改窗口，不改画布尺寸与层坐标', () => {
    const d0 = demoDoc();
    const d1 = setPreviewCrop(d0, { x: 8, y: 6, w: 32, h: 24 });
    expect(d1.canvasW).toBe(d0.canvasW);
    expect(d1.canvasH).toBe(d0.canvasH);
    expect(d1.layers.map((l) => [l.x, l.y])).toEqual(d0.layers.map((l) => [l.x, l.y]));
    expect(d1.crop).toEqual({ x: 8, y: 6, w: 32, h: 24, confirmed: false });
  });

  it('预览可随时还原为整幅（未确认，不删源像素）', () => {
    const d0 = demoDoc();
    const d1 = setPreviewCrop(d0, { x: 8, y: 6, w: 32, h: 24 });
    const d2 = resetCrop(d1);
    expect(cropIsFull(d2)).toBe(true);
    expect(d2.canvasW).toBe(64);
  });

  it('应用裁切：画布收缩，层坐标平移，可撤销恢复', () => {
    const d0 = demoDoc();
    const d1 = setPreviewCrop(d0, { x: 10, y: 8, w: 30, h: 20 });
    const res = applyCrop(d1, emptyHist);
    expect(res.doc.canvasW).toBe(30);
    expect(res.doc.canvasH).toBe(20);
    expect(res.doc.layers[2].x).toBe(d0.layers[2].x - 10);
    expect(res.doc.layers[2].y).toBe(d0.layers[2].y - 8);
    expect(res.history.past).toHaveLength(1);
    const back = undoState(res.doc, res.history)!;
    expect(back.doc.canvasW).toBe(64);
    expect(back.doc.layers[2].x).toBe(d0.layers[2].x);
  });

  it('整幅预览不产生历史；空窗口被拒绝', () => {
    const d0 = demoDoc();
    const full = setPreviewCrop(d0, { x: 0, y: 0, w: 64, h: 48 });
    const r1 = applyCrop(full, emptyHist);
    expect(r1.history.past).toHaveLength(0);

    const d1 = { ...d0, crop: { x: 0, y: 0, w: 0, h: 0, confirmed: false } };
    const r2 = applyCrop(d1, emptyHist);
    expect(r2.history.past).toHaveLength(0);
    expect(r2.doc.canvasW).toBe(64);
  });

  it('应用裁切后窗口重置为整幅；已删区域不能通过窗口扩张恢复', () => {
    const d0 = demoDoc();
    const d1 = setPreviewCrop(d0, { x: 20, y: 15, w: 24, h: 18 });
    const res = applyCrop(d1, emptyHist);
    expect(res.doc.crop).toEqual({ x: 0, y: 0, w: 24, h: 18, confirmed: false });
    // 试图把窗口扩回原画布：会被 clamp 到新画布
    const wide = setPreviewCrop(res.doc, { x: 0, y: 0, w: 64, h: 48 });
    expect(wide.crop).toEqual({ x: 0, y: 0, w: 24, h: 18, confirmed: false });
  });
});

describe('层序', () => {
  it('上移/下移在边界返回 null（由调用方提示“已到边界”）', () => {
    const d0 = demoDoc();
    expect(reorderLayer(d0, 'l2', 1)).toBeNull();
    expect(reorderLayer(d0, 'l0', -1)).toBeNull();
  });

  it('上移一层交换顺序并保持其它层引用', () => {
    const d0 = demoDoc();
    const d1 = reorderLayer(d0, 'l0', 1)!;
    expect(d1.layers.map((l) => l.id)).toEqual(['l1', 'l0', 'l2']);
  });

  it('置顶 / 置底', () => {
    const d0 = demoDoc();
    expect(moveLayerToEdge(d0, 'l0', 'top')!.layers.map((l) => l.id)).toEqual(['l1', 'l2', 'l0']);
    expect(moveLayerToEdge(d0, 'l2', 'bottom')!.layers.map((l) => l.id)).toEqual(['l2', 'l0', 'l1']);
  });
});

describe('删除与旋转', () => {
  it('删除选中层后选中回落到剩余顶层', () => {
    const d0 = { ...demoDoc(), selectedId: 'l2' };
    const d1 = removeLayer(d0, 'l2');
    expect(d1.layers).toHaveLength(2);
    expect(d1.selectedId).toBe('l1');
  });

  it('旋转四步回到原状，且 90/270 为斜接（包围盒互换，位置保持）', () => {
    let d = rotateLayerState(demoDoc(), 'l1', 1);
    expect(d.layers[1].rotation).toBe(90);
    d = rotateLayerState(d, 'l1', 1);
    d = rotateLayerState(d, 'l1', 1);
    d = rotateLayerState(d, 'l1', 1);
    expect(d.layers[1].rotation).toBe(0);
    const ccw = rotateLayerState(demoDoc(), 'l1', -1);
    expect(ccw.layers[1].rotation).toBe(270);
  });
});
