/**
 * 文档状态迁移（纯函数，无 React/IO）。历史、裁切、层序与选择都在这里定义，
 * 保证层表、预览、导出、工程快照使用同一份状态。
 */
import type { CropState, DocState, Layer, Rect } from '../model/types';
import { clampRect, isRectEmpty } from '../engine/geometry';
import { rotatedBox } from '../engine/composite';
import { onLayerRemoved } from './region';

export interface SnapshotDoc {
  doc: DocState;
  label: string;
}

export interface HistoryState {
  past: SnapshotDoc[];
  future: SnapshotDoc[];
}

export const HISTORY_LIMIT = 60;

export function cloneDoc(doc: DocState): DocState {
  return {
    canvasW: doc.canvasW,
    canvasH: doc.canvasH,
    layers: doc.layers.map((l) => ({ ...l })),
    selectedId: doc.selectedId,
    crop: { ...doc.crop },
    regionDrafts: doc.regionDrafts.map((d) => ({
      ...d,
      seeds: d.seeds.map((s) => ({ ...s, color: { ...s.color } })),
      strokes: d.strokes.map((s) => ({ ...s, points: s.points.map((p) => ({ ...p })) })),
      confirm: d.confirm ? { ...d.confirm } : null,
    })),
    activeRegionId: doc.activeRegionId,
  };
}

export function cloneLayers(layers: Layer[]): Layer[] {
  return layers.map((l) => ({ ...l }));
}

function trimHistory(past: SnapshotDoc[]): SnapshotDoc[] {
  return past.length > HISTORY_LIMIT ? past.slice(past.length - HISTORY_LIMIT) : past;
}

export interface CommitResult {
  doc: DocState;
  history: HistoryState;
  label: string;
}

/** 提交一次可撤销编辑：压入旧状态，清空重做分支。 */
export function commit(prevDoc: DocState, history: HistoryState, next: DocState, label: string): CommitResult {
  return {
    doc: next,
    history: {
      past: trimHistory([...history.past, { doc: cloneDoc(prevDoc), label }]),
      future: [],
    },
    label,
  };
}

export function undoState(
  current: DocState,
  history: HistoryState,
): { doc: DocState; history: HistoryState; label: string } | null {
  const prev = history.past[history.past.length - 1];
  if (!prev) return null;
  return {
    doc: cloneDoc(prev.doc),
    history: {
      past: history.past.slice(0, -1),
      future: trimHistory([{ doc: cloneDoc(current), label: prev.label }, ...history.future]),
    },
    label: prev.label,
  };
}

export function redoState(
  current: DocState,
  history: HistoryState,
): { doc: DocState; history: HistoryState; label: string } | null {
  const next = history.future[0];
  if (!next) return null;
  return {
    doc: cloneDoc(next.doc),
    history: {
      past: trimHistory([...history.past, { doc: cloneDoc(current), label: next.label }]),
      future: history.future.slice(1),
    },
    label: next.label,
  };
}

export function fullCanvasDoc(width: number, height: number, layers: Layer[] = []): DocState {
  return {
    canvasW: width,
    canvasH: height,
    layers,
    selectedId: layers.length ? layers[layers.length - 1].id : null,
    crop: { x: 0, y: 0, w: width, h: height, confirmed: false },
    regionDrafts: [],
    activeRegionId: null,
  };
}

export function cropIsFull(doc: DocState): boolean {
  const c = doc.crop;
  return c.x === 0 && c.y === 0 && c.w === doc.canvasW && c.h === doc.canvasH;
}

/** 预览窗口（未确认）只影响视图/导出窗口，不改画布与素材。 */
export function setPreviewCrop(doc: DocState, rect: Rect): DocState {
  const r = clampRect(
    { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) },
    doc.canvasW,
    doc.canvasH,
  );
  if (isRectEmpty(r)) return doc;
  const crop: CropState = { ...r, confirmed: false };
  return { ...doc, crop };
}

/**
 * 应用裁切（“删去窗口外源像素”）：画布收缩为窗口区域，层坐标随之平移；
 * 窗口重置为整幅，之后只能在本画布内再预览裁切（无法扩回已删区域）。
 */
export function applyCrop(doc: DocState, history: HistoryState, label = '应用裁切（删去窗口外像素）'): CommitResult {
  const rect = clampRect(doc.crop, doc.canvasW, doc.canvasH);
  if (isRectEmpty(rect)) {
    return { doc, history, label: '裁切窗口为空，未执行' };
  }
  if (rect.x === 0 && rect.y === 0 && rect.w === doc.canvasW && rect.h === doc.canvasH) {
    const reset: DocState = { ...doc, crop: { x: 0, y: 0, w: doc.canvasW, h: doc.canvasH, confirmed: false } };
    return { doc: reset, history, label: '裁切窗口是整幅，无需应用' };
  }
  const next: DocState = {
    ...doc,
    canvasW: rect.w,
    canvasH: rect.h,
    layers: doc.layers.map((l) => ({ ...l, x: l.x - rect.x, y: l.y - rect.y })),
    crop: { x: 0, y: 0, w: rect.w, h: rect.h, confirmed: false },
  };
  return commit(doc, history, next, label);
}

export function resetCrop(doc: DocState): DocState {
  return { ...doc, crop: { x: 0, y: 0, w: doc.canvasW, h: doc.canvasH, confirmed: false } };
}

/** 层序：delta=+1 上移（更靠近顶层），-1 下移 */
export function reorderLayer(doc: DocState, id: string, delta: number): DocState | null {
  const idx = doc.layers.findIndex((l) => l.id === id);
  if (idx < 0) return null;
  const target = idx + delta;
  if (target < 0 || target >= doc.layers.length) return null;
  const layers = cloneLayers(doc.layers);
  const [layer] = layers.splice(idx, 1);
  layers.splice(target, 0, layer);
  return { ...doc, layers };
}

export function moveLayerToEdge(doc: DocState, id: string, edge: 'top' | 'bottom'): DocState | null {
  const idx = doc.layers.findIndex((l) => l.id === id);
  if (idx < 0) return null;
  const target = edge === 'top' ? doc.layers.length - 1 : 0;
  if (idx === target) return null;
  const layers = cloneLayers(doc.layers);
  const [layer] = layers.splice(idx, 1);
  layers.splice(target, 0, layer);
  return { ...doc, layers };
}

export function patchLayer(doc: DocState, id: string, patch: Partial<Layer>): DocState {
  return { ...doc, layers: doc.layers.map((l) => (l.id === id ? { ...l, ...patch } : l)) };
}

export function removeLayer(doc: DocState, id: string): DocState {
  const layers = doc.layers.filter((l) => l.id !== id);
  if (layers.length === doc.layers.length) return doc;
  const selectedId = doc.selectedId === id ? layers[layers.length - 1]?.id ?? null : doc.selectedId;
  const next: DocState = { ...doc, layers, selectedId };
  // 连带清理以该层为分析图的区域稿及其结果层
  return onLayerRemoved(next, id);
}

export type RotateDir = 1 | -1;

/** 直角旋转：保持包围盒左上角不动，层内像素按顺时针/逆时针重排。 */
export function rotateLayerState(doc: DocState, id: string, dir: RotateDir): DocState {
  const layer = doc.layers.find((l) => l.id === id);
  if (!layer) return doc;
  const rotation = (((layer.rotation + dir * 90) % 360) + 360) % 360;
  return patchLayer(doc, id, { rotation: rotation as Layer['rotation'] });
}

/** 选中图层之后的层（顶层优先）用于点击选择 */
export function hitTest(doc: DocState, x: number, y: number): string | null {
  for (let i = doc.layers.length - 1; i >= 0; i--) {
    const l = doc.layers[i];
    if (!l.visible || l.opacity <= 0) continue;
    const b = rotatedBox(l);
    if (x >= b.x && y >= b.y && x < b.x + b.w && y < b.y + b.h) return l.id;
  }
  return null;
}

/** 画布内所有像素的全透明判定（导出校验的“全透明”同源） */
export function canvasIsEmpty(doc: DocState): boolean {
  return doc.layers.every((l) => !l.visible || l.opacity <= 0 || isRectEmpty(rotatedBox(l)));
}
