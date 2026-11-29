/**
 * 区域稿状态迁移（纯函数，无 React/IO）。
 *
 * 与历史体系配合：这些函数只产出新 DocState，由 useStudio 决定是否压历史。
 * 规则落点：
 * - 种子号在稿内唯一且稳定；同像素不放两个种子；种子不能落在隔离像素；
 * - 改种子位置/增删种子/改隔离笔迹 → 结构签名变化 → 距离作废重求；
 * - 只改颜色/强度/显隐 → 结构签名不变，不重求标签；
 * - 确认快照保留在稿内，结构或源变换变化后标记为过期，须重新确认才替换结果层。
 */
import type { DocState, Layer } from '../model/types';
import type { RegionDraft, RegionPoint, RegionRgba, RegionSeed } from '../model/region';
import { blockedPixelsOf, computeStructureSig, rasterizeStroke } from '../engine/region';

let draftSeq = 0;

export function newDraftId(): string {
  draftSeq += 1;
  return `region-${Date.now().toString(36)}-${draftSeq}`;
}

export function getDraft(doc: DocState, draftId: string | null): RegionDraft | null {
  if (!draftId) return null;
  return doc.regionDrafts.find((d) => d.id === draftId) ?? null;
}

export function getActiveDraft(doc: DocState): RegionDraft | null {
  return getDraft(doc, doc.activeRegionId);
}

/** 结构签名：种子位置/编号 + 隔离笔迹 + 源像素版本；颜色与强度不参与。 */
export function draftStructureSig(draft: RegionDraft): string {
  return computeStructureSig(draft.sourceVersion, draft.seeds, draft.strokes);
}

/** 色表签名：种子颜色/透明标记 + 输出强度；只改填色不重求标签，但需重新确认。 */
export function draftColorSig(draft: RegionDraft): string {
  const part = draft.seeds
    .map((s) => `${s.id}:${s.transparent ? 't' : 'f'}${s.color.r},${s.color.g},${s.color.b},${s.color.a}`)
    .sort()
    .join('|');
  return `${part}@${draft.intensity.toFixed(4)}`;
}

/** 确认是否仍与当前标签结构一致（不一致则结果层需重新确认）。 */
export function isConfirmStructureStale(draft: RegionDraft): boolean {
  return draft.confirm !== null && draft.confirm.structureSig !== draftStructureSig(draft);
}

/** 确认的输出映射是否仍与源层当前平移/旋转一致。 */
export function isConfirmTransformStale(draft: RegionDraft, source: Layer | undefined): boolean {
  if (!draft.confirm || !source) return false;
  return (
    draft.confirm.x !== source.x ||
    draft.confirm.y !== source.y ||
    draft.confirm.rotation !== source.rotation
  );
}

/** 色表/强度是否相对确认时发生变化。 */
export function isConfirmColorStale(draft: RegionDraft): boolean {
  return draft.confirm !== null && draft.confirm.colorSig !== draftColorSig(draft);
}

export function isConfirmStale(doc: DocState, draft: RegionDraft): boolean {
  const source = doc.layers.find((l) => l.id === draft.sourceLayerId);
  return (
    isConfirmStructureStale(draft) ||
    isConfirmTransformStale(draft, source) ||
    isConfirmColorStale(draft)
  );
}

function mutateDraft(doc: DocState, draftId: string, fn: (d: RegionDraft) => RegionDraft): DocState {
  return {
    ...doc,
    regionDrafts: doc.regionDrafts.map((d) => (d.id === draftId ? fn(d) : d)),
  };
}

function blockedSet(draft: RegionDraft): Set<number> {
  return blockedPixelsOf(draft);
}

function occupied(draft: RegionDraft, x: number, y: number): boolean {
  return draft.seeds.some((s) => s.x === x && s.y === y);
}

const PALETTE: RegionRgba[] = [
  { r: 232, g: 78, b: 78, a: 255 },
  { r: 245, g: 169, b: 59, a: 255 },
  { r: 248, g: 224, b: 86, a: 255 },
  { r: 86, g: 196, b: 99, a: 255 },
  { r: 77, g: 171, b: 247, a: 255 },
  { r: 149, g: 107, b: 246, a: 255 },
  { r: 232, g: 121, b: 198, a: 255 },
  { r: 45, g: 212, b: 191, a: 255 },
];

export function defaultSeedColor(seedOrdinal: number): RegionRgba {
  return { ...PALETTE[seedOrdinal % PALETTE.length] };
}

/** 新建区域稿：选择一层作为分析图；源图保持不动。 */
export function createRegionDraft(
  doc: DocState,
  sourceLayer: Layer,
  sourceVersion: string,
): { doc: DocState; draft: RegionDraft } {
  const draft: RegionDraft = {
    id: newDraftId(),
    name: `区域稿 ${doc.regionDrafts.length + 1}（${sourceLayer.name}）`,
    sourceLayerId: sourceLayer.id,
    sourceVersion,
    width: sourceLayer.imgW,
    height: sourceLayer.imgH,
    seeds: [],
    strokes: [],
    intensity: 1,
    visible: true,
    confirm: null,
    resultLayerId: null,
    resultSrcId: null,
    resultSrcSeq: 0,
    nextSeedId: 1,
    nextStrokeSeq: 1,
  };
  const next: DocState = {
    ...doc,
    regionDrafts: [...doc.regionDrafts, draft],
    activeRegionId: draft.id,
  };
  return { doc: next, draft };
}

export function deleteRegionDraft(doc: DocState, draftId: string): DocState {
  const draft = getDraft(doc, draftId);
  let layers = doc.layers;
  if (draft?.resultLayerId) {
    layers = layers.filter((l) => l.id !== draft.resultLayerId);
  }
  const remaining = doc.regionDrafts.filter((d) => d.id !== draftId);
  return {
    ...doc,
    layers,
    regionDrafts: remaining,
    activeRegionId: doc.activeRegionId === draftId ? remaining[remaining.length - 1]?.id ?? null : doc.activeRegionId,
  };
}

export function setActiveRegion(doc: DocState, draftId: string | null): DocState {
  if (draftId !== null && !doc.regionDrafts.some((d) => d.id === draftId)) return doc;
  return { ...doc, activeRegionId: draftId };
}

/** 放置种子；返回 null 表示非法（越界/隔离像素/同像素已有种子）。 */
export function addSeed(
  doc: DocState,
  draftId: string,
  x: number,
  y: number,
  transparent: boolean,
  color?: RegionRgba,
): { doc: DocState; seed: RegionSeed } | null {
  const draft = getDraft(doc, draftId);
  if (!draft) return null;
  if (x < 0 || y < 0 || x >= draft.width || y >= draft.height) return null;
  if (occupied(draft, x, y)) return null;
  if (blockedSet(draft).has(y * draft.width + x)) return null;
  const id = draft.nextSeedId;
  const seed: RegionSeed = {
    id,
    x,
    y,
    transparent,
    color: color ?? defaultSeedColor(draft.seeds.length),
  };
  const next = mutateDraft(doc, draftId, (d) => ({
    ...d,
    seeds: [...d.seeds, seed],
    nextSeedId: d.nextSeedId + 1,
  }));
  return { doc: next, seed };
}

/** 移动种子到新像素格；非法位置返回 null，种子号保持稳定。 */
export function moveSeed(
  doc: DocState,
  draftId: string,
  seedId: number,
  x: number,
  y: number,
): DocState | null {
  const draft = getDraft(doc, draftId);
  if (!draft) return null;
  if (x < 0 || y < 0 || x >= draft.width || y >= draft.height) return null;
  if (draft.seeds.some((s) => s.id !== seedId && s.x === x && s.y === y)) return null;
  if (blockedSet(draft).has(y * draft.width + x)) return null;
  return mutateDraft(doc, draftId, (d) => ({
    ...d,
    seeds: d.seeds.map((s) => (s.id === seedId ? { ...s, x, y } : s)),
  }));
}

export function deleteSeed(doc: DocState, draftId: string, seedId: number): DocState {
  return mutateDraft(doc, draftId, (d) => ({
    ...d,
    seeds: d.seeds.filter((s) => s.id !== seedId),
  }));
}

/** 只改填色（含透明标记）：结构签名不变，不重求标签。 */
export function setSeedColor(
  doc: DocState,
  draftId: string,
  seedId: number,
  patch: Partial<Pick<RegionSeed, 'color' | 'transparent'>>,
): DocState {
  return mutateDraft(doc, draftId, (d) => ({
    ...d,
    seeds: d.seeds.map((s) =>
      s.id === seedId
        ? {
            ...s,
            transparent: patch.transparent ?? s.transparent,
            color: patch.color ? { ...patch.color } : s.color,
          }
        : s,
    ),
  }));
}

/** 追加一段隔离笔迹，返回新文档与笔迹 ID；若会覆盖已有种子则拒绝（种子不允许落在隔离像素）。 */
export function addStroke(
  doc: DocState,
  draftId: string,
  points: RegionPoint[],
): { doc: DocState; strokeId: string; conflictSeed: number | null } | null {
  const draft = getDraft(doc, draftId);
  if (!draft || points.length === 0) return null;
  const blocked = blockedSet(draft);
  // 先把新笔迹栅格化，检查与既有种子的冲突
  const fresh = rasterizeStroke(points, draft.width, draft.height);
  for (const idx of fresh) blocked.add(idx);
  const conflict = draft.seeds.find((s) => blocked.has(s.y * draft.width + s.x));
  if (conflict) {
    const strokeId = `stroke-${draft.nextStrokeSeq}`;
    return { doc, strokeId, conflictSeed: conflict.id };
  }
  const strokeId = `stroke-${draft.nextStrokeSeq}`;
  const next = mutateDraft(doc, draftId, (d) => ({
    ...d,
    nextStrokeSeq: d.nextStrokeSeq + 1,
    strokes: [...d.strokes, { id: strokeId, points: points.map((p) => ({ ...p })) }],
  }));
  return { doc: next, strokeId, conflictSeed: null };
}

/** 删除隔离笔迹：调用方随后重新求区域（结构签名已变）。 */
export function deleteStroke(doc: DocState, draftId: string, strokeId: string): DocState {
  return mutateDraft(doc, draftId, (d) => ({
    ...d,
    strokes: d.strokes.filter((s) => s.id !== strokeId),
  }));
}

export function clearStrokes(doc: DocState, draftId: string): DocState {
  return mutateDraft(doc, draftId, (d) => ({ ...d, strokes: [] }));
}

/** 强度只影响输出 alpha，不重求标签。 */
export function setIntensity(doc: DocState, draftId: string, intensity: number): DocState {
  const v = Math.max(0, Math.min(1, intensity));
  return mutateDraft(doc, draftId, (d) => (d.intensity === v ? d : { ...d, intensity: v }));
}

export function setDraftVisible(doc: DocState, draftId: string, visible: boolean): DocState {
  return mutateDraft(doc, draftId, (d) => ({ ...d, visible }));
}

/**
 * 源层被删除时连带清理区域稿及其结果层。
 */
export function onLayerRemoved(doc: DocState, layerId: string): DocState {
  if (!doc.regionDrafts.some((d) => d.sourceLayerId === layerId || d.resultLayerId === layerId)) {
    return doc;
  }
  const keep = doc.regionDrafts.filter((d) => d.sourceLayerId !== layerId);
  const removedResultIds = new Set(
    doc.regionDrafts.filter((d) => d.sourceLayerId === layerId).map((d) => d.resultLayerId).filter(Boolean),
  );
  const layers = doc.layers.filter((l) => !removedResultIds.has(l.id) && l.id !== layerId);
  const active =
    doc.activeRegionId && keep.some((d) => d.id === doc.activeRegionId)
      ? doc.activeRegionId
      : keep[keep.length - 1]?.id ?? null;
  return { ...doc, layers, regionDrafts: keep, activeRegionId: active };
}

/** 源像素版本变化（素材字节被替换）：旧距离场全部作废，确认标记过期。 */
export function bumpSourceVersion(doc: DocState, srcId: string, sourceVersion: string): DocState {
  if (!doc.regionDrafts.some((d) => d.sourceLayerId === srcId)) return doc;
  return {
    ...doc,
    regionDrafts: doc.regionDrafts.map((d) =>
      d.sourceLayerId === srcId ? { ...d, sourceVersion } : d,
    ),
  };
}

/**
 * 确认：写回快照并挂载/替换该区域稿自己的结果层（同一 layerId，不叠加）。
 * 结果层紧跟源层之后插入，保证压在分析图之上。
 */
export function attachConfirmResult(
  doc: DocState,
  draftId: string,
  snapshot: NonNullable<RegionDraft['confirm']>,
  resultLayer: Layer,
  resultSrcId: string,
): DocState {
  const drafts = doc.regionDrafts.map((d) =>
    d.id === draftId
      ? {
          ...d,
          confirm: { ...snapshot },
          resultLayerId: resultLayer.id,
          resultSrcId,
          resultSrcSeq: d.resultSrcSeq + 1,
        }
      : d,
  );
  const existing = doc.layers.find((l) => l.id === resultLayer.id);
  let layers: Layer[];
  if (existing) {
    layers = doc.layers.map((l) => (l.id === resultLayer.id ? resultLayer : l));
  } else {
    const draft = drafts.find((d) => d.id === draftId)!;
    const srcIndex = doc.layers.findIndex((l) => l.id === draft.sourceLayerId);
    const at = srcIndex < 0 ? doc.layers.length : srcIndex + 1;
    layers = [...doc.layers.slice(0, at), resultLayer, ...doc.layers.slice(at)];
  }
  return { ...doc, layers, regionDrafts: drafts };
}

/** 断开确认（不删层）：用于删除区域稿前的内部场景，一般用 deleteRegionDraft。 */
export function detachConfirmResult(doc: DocState, draftId: string): DocState {
  return {
    ...doc,
    regionDrafts: doc.regionDrafts.map((d) =>
      d.id === draftId ? { ...d, confirm: null, resultLayerId: null } : d,
    ),
  };
}
