/**
 * 多种子区域稿引擎（纯函数，无 DOM/Worker 依赖，单测与 Worker 共用）。
 *
 * 分区规则（与题面严格对应）：
 * - 像素 (x,y) 的中心为整数点 (x,y)，闭方格 [x-0.5,x+0.5]×[y-0.5,y+0.5]。
 * - 隔离笔笔迹是局部坐标系折线；一段线段阻断所有“闭方格与该线段相交”的像素，
 *   线段压在格边上时格边两侧像素都阻断（闭区间相交，含端点/共边）。
 * - 未隔离像素按四邻连接；边代价 = 1 + 源图两端 RGBA 四通道绝对差的最大值
 *   （通道为 0..255 整数），因此边代价恒为正整数。
 * - 每个可达像素取“从各种子到它的最小总路径代价”的胜选种子；
 *   同值归稳定种子号较小者；没有任何种子可达的像素标签为 -1（不填）。
 * - 保留透明的种子与填色种子完全同等参与竞争，只是其区域输出透明。
 *
 * 两种求解实现必须得到同一份标签与距离：
 * - multi：全部种子进同一次多源 Dijkstra，一份距离场，首次访问量/存量较少；
 *   删种子后受影响区域要整体重算。
 * - fields：每个种子各自保存一张距离场，存量随种子数增长；删种子只需用
 *   其余距离场重新选胜者，移动种子只重算该场。
 * 修改隔离线或源像素后结构签名变化，旧距离场全部作废，不能复用。
 */
import type { RegionDraft, RegionPoint, RegionSeed, RegionSolution, RegionSolveStats } from '../model/region';
import type { Layer, Rotation } from '../model/types';
import { mapIndex, rotationDims } from './composite';

export const NO_LABEL = -1;
const INF = 0x7fffffff;
/** 几何闭区间比较容差：压在格边（含浮点误差）时两侧都算相交 */
const EPS = 1e-9;

export interface RegionGrid {
  /** 源图原始 RGBA（非预乘），长度 w*h*4；分析只读本字节，不读屏幕合成色 */
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface SolveInput extends RegionGrid {
  seeds: RegionSeed[];
  /** 被隔离像素的线性索引集合（y*w+x） */
  blocked: Set<number>;
  mode: 'multi' | 'fields';
  draftId: string;
  structureSig: string;
}

/* ------------------------------ 几何：隔离阻断 ------------------------------ */

/**
 * 闭方格 [xmin,xmax]×[ymin,ymax] 与线段 p0→p1 是否相交（含接触、共边、共点）。
 * 用 slab（梁友栋）裁剪求线段落在方格闭区间内的参数 t∈[0,1] 是否存在。
 */
export function segmentIntersectsClosedSquare(
  p0: RegionPoint,
  p1: RegionPoint,
  xmin: number,
  ymin: number,
  xmax: number,
  ymax: number,
): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  // X 轴 slab
  if (Math.abs(dx) < EPS) {
    if (p0.x < xmin - EPS || p0.x > xmax + EPS) return false;
  } else {
    let ta = (xmin - p0.x) / dx;
    let tb = (xmax - p0.x) / dx;
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta - EPS);
    t1 = Math.min(t1, tb + EPS);
    if (t0 > t1 + EPS) return false;
  }
  // Y 轴 slab
  if (Math.abs(dy) < EPS) {
    if (p0.y < ymin - EPS || p0.y > ymax + EPS) return false;
  } else {
    let ta = (ymin - p0.y) / dy;
    let tb = (ymax - p0.y) / dy;
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta - EPS);
    t1 = Math.min(t1, tb + EPS);
    if (t0 > t1 + EPS) return false;
  }
  return t1 >= t0 - EPS;
}

/**
 * 把一段线段栅格化为“所有闭方格与之相交”的像素线性索引。
 * 候选范围由线段端点包围盒精确推出，再逐格做闭区间相交判定。
 */
export function rasterizeSegment(
  p0: RegionPoint,
  p1: RegionPoint,
  w: number,
  h: number,
  out: Set<number>,
): void {
  const minX = Math.min(p0.x, p1.x);
  const maxX = Math.max(p0.x, p1.x);
  const minY = Math.min(p0.y, p1.y);
  const maxY = Math.max(p0.y, p1.y);
  // 像素 x 的方格 [x-0.5,x+0.5] 与线段包围盒相交 ⇒ x∈[minX-0.5, maxX+0.5]
  const x0 = Math.max(0, Math.ceil(minX - 0.5 - EPS));
  const x1 = Math.min(w - 1, Math.floor(maxX + 0.5 + EPS));
  const y0 = Math.max(0, Math.ceil(minY - 0.5 - EPS));
  const y1 = Math.min(h - 1, Math.floor(maxY + 0.5 + EPS));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (
        segmentIntersectsClosedSquare(p0, p1, x - 0.5, y - 0.5, x + 0.5, y + 0.5)
      ) {
        out.add(y * w + x);
      }
    }
  }
}

/** 整条折线（逐段）栅格化为隔离像素集合；单点笔迹阻断该像素自身方格。 */
export function rasterizeStroke(points: RegionPoint[], w: number, h: number): Set<number> {
  const out = new Set<number>();
  if (points.length === 0) return out;
  if (points.length === 1) {
    const p = points[0];
    const x = Math.round(p.x);
    const y = Math.round(p.y);
    if (x >= 0 && y >= 0 && x < w && y < h) out.add(y * w + x);
    return out;
  }
  for (let k = 0; k < points.length - 1; k++) {
    rasterizeSegment(points[k], points[k + 1], w, h, out);
  }
  return out;
}

/** 汇总稿内全部隔离笔迹 → 隔离像素集合。删除笔迹后重新调用即重新求区域。 */
export function blockedPixelsOf(draft: Pick<RegionDraft, 'strokes' | 'width' | 'height'>): Set<number> {
  const blocked = new Set<number>();
  for (const s of draft.strokes) {
    for (const idx of rasterizeStroke(s.points, draft.width, draft.height)) blocked.add(idx);
  }
  return blocked;
}

/* -------------------------------- 边代价 -------------------------------- */

/** 边代价 = 1 + 两端 RGBA 四通道绝对差的最大值（正整数，1..256）。 */
export function edgeCost(data: Uint8ClampedArray, i: number, j: number): number {
  const a = i * 4;
  const b = j * 4;
  let d = Math.abs(data[a] - data[b]);
  d = Math.max(d, Math.abs(data[a + 1] - data[b + 1]));
  d = Math.max(d, Math.abs(data[a + 2] - data[b + 2]));
  d = Math.max(d, Math.abs(data[a + 3] - data[b + 3]));
  return 1 + d;
}

/* -------------------------------- 二叉堆 -------------------------------- */

interface HeapNode {
  i: number;
  d: number;
  s: number;
}

/** 按 (距离, 种子号) 排序的最小二叉堆：同距离时小编号种子先出堆。 */
class MinHeap {
  private a: HeapNode[] = [];

  get size(): number {
    return this.a.length;
  }

  push(node: HeapNode): void {
    const a = this.a;
    a.push(node);
    let k = a.length - 1;
    while (k > 0) {
      const parent = (k - 1) >> 1;
      if (this.less(a[k], a[parent])) {
        [a[k], a[parent]] = [a[parent], a[k]];
        k = parent;
      } else break;
    }
  }

  pop(): HeapNode | undefined {
    const a = this.a;
    if (a.length === 0) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let k = 0;
      for (;;) {
        const l = k * 2 + 1;
        const r = l + 1;
        let best = k;
        if (l < a.length && this.less(a[l], a[best])) best = l;
        if (r < a.length && this.less(a[r], a[best])) best = r;
        if (best === k) break;
        [a[k], a[best]] = [a[best], a[k]];
        k = best;
      }
    }
    return top;
  }

  private less(x: HeapNode, y: HeapNode): boolean {
    if (x.d !== y.d) return x.d < y.d;
    return x.s < y.s;
  }
}

/* ------------------------------ 共用 Dijkstra ------------------------------ */

const NEIGHBOR = [
  [0, -1],
  [-1, 0],
  [1, 0],
  [0, 1],
];

interface Counters {
  relaxations: number;
  edgesExamined: number;
  tieRelabels: number;
}

function validSeed(seed: RegionSeed, w: number, h: number, blocked: Set<number>): boolean {
  if (seed.x < 0 || seed.y < 0 || seed.x >= w || seed.y >= h) return false;
  return !blocked.has(seed.y * w + seed.x);
}

/**
 * 单源 Dijkstra：写入调用方给定的 dist 数组（其它位置保持 INF），
 * 返回该场的有限条目数。透明种子与填色种子走完全相同的路径计算。
 */
export function dijkstraSingle(
  grid: RegionGrid,
  seed: RegionSeed,
  blocked: Set<number>,
  dist: Int32Array,
  counters: Counters,
): number {
  const { data, width: w, height: h } = grid;
  const n = w * h;
  const start = seed.y * w + seed.x;
  if (!validSeed(seed, w, h, blocked)) return 0;
  const heap = new MinHeap();
  dist[start] = 0;
  heap.push({ i: start, d: 0, s: seed.id });
  let finite = 0;
  while (heap.size > 0) {
    const node = heap.pop()!;
    if (node.d !== dist[node.i]) continue; // 旧条目
    finite++;
    const x = node.i % w;
    const y = (node.i - x) / w;
    for (const [dx, dy] of NEIGHBOR) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const j = ny * w + nx;
      if (blocked.has(j)) continue;
      counters.edgesExamined++;
      const nd = node.d + edgeCost(data, node.i, j);
      if (nd < dist[j]) {
        dist[j] = nd;
        counters.relaxations++;
        heap.push({ i: j, d: nd, s: seed.id });
      }
    }
  }
  void n;
  return finite;
}

/* -------------------------------- 多源实现 -------------------------------- */

function solveMulti(input: SolveInput): RegionSolution {
  const { data, width: w, height: h, seeds, blocked, draftId, structureSig } = input;
  const n = w * h;
  const dist = new Int32Array(n).fill(INF);
  const labels = new Int32Array(n).fill(NO_LABEL);
  const heap = new MinHeap();
  const counters: Counters = { relaxations: 0, edgesExamined: 0, tieRelabels: 0 };
  // 编号排序后入堆：初始状态即满足“同距离小编号优先”
  const starts = [...seeds].filter((s) => validSeed(s, w, h, blocked)).sort((a, b) => a.id - b.id);
  for (const s of starts) {
    const idx = s.y * w + s.x;
    if (dist[idx] === 0) continue; // 同像素不放两个种子由模型保证，这里双保险
    dist[idx] = 0;
    labels[idx] = s.id;
    heap.push({ i: idx, d: 0, s: s.id });
  }
  let reached = 0;
  while (heap.size > 0) {
    const node = heap.pop()!;
    if (node.d !== dist[node.i] || labels[node.i] !== node.s) continue; // 过期条目
    reached++;
    const x = node.i % w;
    const y = (node.i - x) / w;
    for (const [dx, dy] of NEIGHBOR) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const j = ny * w + nx;
      if (blocked.has(j)) continue;
      counters.edgesExamined++;
      const nd = node.d + edgeCost(data, node.i, j);
      if (nd < dist[j]) {
        dist[j] = nd;
        labels[j] = node.s;
        counters.relaxations++;
        heap.push({ i: j, d: nd, s: node.s });
      } else if (nd === dist[j] && labels[j] !== NO_LABEL && node.s < labels[j]) {
        // 等距平局归稳定编号小者；改标签后必须重新入堆，把小编号传播给邻区
        labels[j] = node.s;
        counters.tieRelabels++;
        heap.push({ i: j, d: nd, s: node.s });
      }
    }
  }
  let unreached = 0;
  let distanceStorage = 0;
  for (let p = 0; p < n; p++) {
    if (dist[p] === INF) {
      dist[p] = -1;
      unreached++;
    } else {
      distanceStorage++;
    }
  }
  const stats: RegionSolveStats = {
    mode: 'multi',
    reached,
    unreached,
    distanceStorage,
    relaxations: counters.relaxations,
    edgesExamined: counters.edgesExamined,
    tieRelabels: counters.tieRelabels,
    durationMs: 0,
  };
  return { draftId, labels, distances: dist, stats, structureSig };
}

/* ------------------------------ 每种子距离场 ------------------------------ */

function solveFields(input: SolveInput): RegionSolution {
  const { width: w, height: h, seeds, blocked, draftId, structureSig } = input;
  const n = w * h;
  const active = [...seeds].filter((s) => validSeed(s, w, h, blocked)).sort((a, b) => a.id - b.id);
  const fields: { seed: RegionSeed; dist: Int32Array; finite: number }[] = [];
  const counters: Counters = { relaxations: 0, edgesExamined: 0, tieRelabels: 0 };
  for (const seed of active) {
    const dist = new Int32Array(n).fill(INF);
    const finite = dijkstraSingle(input, seed, blocked, dist, counters);
    fields.push({ seed, dist, finite });
  }
  const labels = new Int32Array(n).fill(NO_LABEL);
  const winner = new Int32Array(n).fill(INF);
  let reached = 0;
  let distanceStorage = 0;
  for (const f of fields) {
    distanceStorage += f.finite;
    for (let p = 0; p < n; p++) {
      const d = f.dist[p];
      if (d === INF) continue;
      if (d < winner[p] || (d === winner[p] && f.seed.id < labels[p])) {
        winner[p] = d;
        labels[p] = f.seed.id;
      }
    }
  }
  let unreached = 0;
  for (let p = 0; p < n; p++) {
    if (winner[p] === INF) {
      winner[p] = -1;
      unreached++;
    } else {
      reached++;
    }
  }
  const stats: RegionSolveStats = {
    mode: 'fields',
    reached,
    unreached,
    distanceStorage,
    relaxations: counters.relaxations,
    edgesExamined: counters.edgesExamined,
    tieRelabels: 0,
    durationMs: 0,
  };
  return { draftId, labels, distances: winner, stats, structureSig };
}

/* --------------------------------- 求解入口 --------------------------------- */

export function solveRegion(input: SolveInput): RegionSolution {
  const t0 = now();
  const sol = input.mode === 'fields' ? solveFields(input) : solveMulti(input);
  sol.stats.durationMs = Math.round((now() - t0) * 100) / 100;
  return sol;
}

/** 两种实现都跑一遍并断言标签/距离完全一致（测试与调试用）。 */
export function solveBothAndCheck(input: SolveInput): { multi: RegionSolution; fields: RegionSolution } {
  const multi = solveRegion({ ...input, mode: 'multi' });
  const fields = solveRegion({ ...input, mode: 'fields' });
  for (let p = 0; p < input.width * input.height; p++) {
    if (multi.labels[p] !== fields.labels[p] || multi.distances[p] !== fields.distances[p]) {
      throw new Error(
        `两种最短路实现结果不一致 @${p}: multi=(${multi.labels[p]},${multi.distances[p]}) fields=(${fields.labels[p]},${fields.distances[p]})`,
      );
    }
  }
  return { multi, fields };
}

/* --------------------------- 距离场增量：删/移种子 --------------------------- */

/**
 * fields 模式的增量重选胜者：传入“当前仍有效的各场”，直接重新选胜者。
 * 删除一个种子时只需丢掉它那张场，不必重算其它场；移动种子时只重算该场后
 * 调用本函数。透明种子的场与其它场同等参与。
 */
export function selectWinnerFromFields(
  w: number,
  h: number,
  fields: Array<{ seedId: number; dist: Int32Array }>,
  structureSig: string,
  draftId: string,
): RegionSolution {
  const n = w * h;
  const labels = new Int32Array(n).fill(NO_LABEL);
  const winner = new Int32Array(n).fill(INF);
  const ordered = [...fields].sort((a, b) => a.seedId - b.seedId);
  let reached = 0;
  let distanceStorage = 0;
  for (const f of ordered) {
    for (let p = 0; p < n; p++) {
      const d = f.dist[p];
      if (d === INF || d < 0) continue;
      distanceStorage++;
      if (d < winner[p] || (d === winner[p] && f.seedId < labels[p])) {
        winner[p] = d;
        labels[p] = f.seedId;
      }
    }
  }
  let unreached = 0;
  for (let p = 0; p < n; p++) {
    if (winner[p] === INF) {
      winner[p] = -1;
      unreached++;
    } else reached++;
  }
  return {
    draftId,
    labels,
    distances: winner,
    stats: {
      mode: 'fields',
      reached,
      unreached,
      distanceStorage,
      relaxations: 0,
      edgesExamined: 0,
      tieRelabels: 0,
      durationMs: 0,
    },
    structureSig,
  };
}

/** 单种子距离场：供 fields 增量存储在“新增/移动一个种子”时只重算该场。 */
export function solveSingleField(
  grid: RegionGrid,
  seed: RegionSeed,
  blocked: Set<number>,
): { dist: Int32Array; finite: number; relaxations: number; edgesExamined: number } {
  const dist = new Int32Array(grid.width * grid.height).fill(INF);
  const counters: Counters = { relaxations: 0, edgesExamined: 0, tieRelabels: 0 };
  const finite = dijkstraSingle(grid, seed, blocked, dist, counters);
  return {
    dist,
    finite,
    relaxations: counters.relaxations,
    edgesExamined: counters.edgesExamined,
  };
}

/* -------------------------------- 结果层渲染 -------------------------------- */

function nonnegativeRound(v: number): number {
  const r = Math.round(v);
  return r < 0 ? 0 : r > 255 ? 255 : r;
}

/**
 * 标签按色表转为新 RGBA 层（源层不改）：
 * - 不可达(-1) 与透明种子区域：[0,0,0,0]；
 * - 输出 alpha = 非负四舍五入(种子颜色 alpha × 强度)；
 * - 结果 alpha 为 0 时 RGB 统一置零，否则 RGB 取种子颜色原值。
 * 重复确认对同一标签/色表得到同一字节，不会叠出更深颜色。
 */
export function renderRegionLayer(
  labels: Int32Array,
  seeds: RegionSeed[],
  intensity: number,
  w: number,
  h: number,
): Uint8ClampedArray {
  const byId = new Map<number, RegionSeed>();
  for (const s of seeds) byId.set(s.id, s);
  const out = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    const label = labels[p];
    if (label === NO_LABEL) continue;
    const seed = byId.get(label);
    if (!seed || seed.transparent) continue;
    const alpha = nonnegativeRound((seed.color.a / 255) * intensity * 255);
    const o = p * 4;
    if (alpha === 0) {
      out[o] = 0;
      out[o + 1] = 0;
      out[o + 2] = 0;
      out[o + 3] = 0;
      continue;
    }
    out[o] = seed.color.r;
    out[o + 1] = seed.color.g;
    out[o + 2] = seed.color.b;
    out[o + 3] = alpha;
  }
  return out;
}

/** 结构签名：只包含影响标签/距离的要素；改颜色、改强度不在其中（不重求标签）。 */
export function computeStructureSig(
  sourceVersion: string,
  seeds: RegionSeed[],
  strokes: RegionDraft['strokes'],
): string {
  return `${computeSourceSig(sourceVersion)}#${computeSeedSig(seeds)}#${computeStrokeSig(strokes)}`;
}

/** 源像素签名：源版本变化即旧距离场全部作废。 */
export function computeSourceSig(sourceVersion: string): string {
  return sourceVersion;
}

/** 种子签名：仅编号与像素位置（颜色/透明标记不影响标签）。 */
export function computeSeedSig(seeds: RegionSeed[]): string {
  return seeds
    .map((s) => `${s.id}@${s.x},${s.y}`)
    .sort()
    .join('|');
}

/** 隔离笔迹签名：笔迹几何变化即所有距离场作废。 */
export function computeStrokeSig(strokes: RegionDraft['strokes']): string {
  return strokes
    .map((s) => `${s.id}:${s.points.map((p) => `${p.x},${p.y}`).join('>')}`)
    .sort()
    .join('|');
}

/* ------------------------------ 结果层画布定位 ------------------------------ */

/**
 * 分析图源像素 (x,y)（未旋转局部坐标）→ 画布上该像素格左上角的整数画布坐标。
 * 与 mapIndex 互逆，用于在舞台叠加层画种子/隔离标记。
 */
export function sourcePixelToCanvas(layer: Layer, x: number, y: number): { u: number; v: number } | null {
  const w = layer.imgW;
  const h = layer.imgH;
  if (x < 0 || y < 0 || x >= w || y >= h) return null;
  let u: number;
  let v: number;
  switch (layer.rotation) {
    case 0:
      u = x;
      v = y;
      break;
    case 90:
      u = h - 1 - y;
      v = x;
      break;
    case 180:
      u = w - 1 - x;
      v = h - 1 - y;
      break;
    case 270:
      u = y;
      v = w - 1 - x;
      break;
  }
  return { u: layer.x + u, v: layer.y + v };
}

/**
 * 画布坐标（可为小数）→ 分析图未旋转局部像素坐标（小数）。
 * 整数像素格 (x,y) 中心为 (x,y)；返回值四舍五入即种子所在格，
 * 保留小数则供隔离笔做跨格线段几何。
 */
export function canvasToSourceLocal(
  layer: Layer,
  canvasX: number,
  canvasY: number,
): { x: number; y: number } | null {
  const [ow, oh] = rotationDims(layer.imgW, layer.imgH, layer.rotation);
  const u = canvasX - layer.x;
  const v = canvasY - layer.y;
  if (u < -0.5 || v < -0.5 || u > ow - 0.5 || v > oh - 0.5) return null;
  const w = layer.imgW;
  const h = layer.imgH;
  switch (layer.rotation) {
    case 0:
      return { x: u, y: v };
    case 90:
      // mapIndex: i=(h-1-u)*w+v ⇒ x=v, y=h-1-u
      return { x: v, y: h - 1 - u };
    case 180:
      return { x: w - 1 - u, y: h - 1 - v };
    case 270:
      // mapIndex: i=u*w+(w-1-v) ⇒ x=w-1-v, y=u
      return { x: w - 1 - v, y: u };
  }
}

/** 画布整数坐标是否落在图层旋转后包围盒内。 */
export function canvasInsideLayer(layer: Layer, canvasX: number, canvasY: number): boolean {
  const [ow, oh] = rotationDims(layer.imgW, layer.imgH, layer.rotation);
  const u = canvasX - layer.x;
  const v = canvasY - layer.y;
  return u >= 0 && v >= 0 && u < ow && v < oh;
}

/** 局部（可为小数）坐标 → 画布（小数）坐标，canvasToSourceLocal 的逆变换。 */
export function sourceLocalToCanvas(
  layer: Layer,
  lx: number,
  ly: number,
): { x: number; y: number } {
  const w = layer.imgW;
  const h = layer.imgH;
  let u: number;
  let v: number;
  switch (layer.rotation) {
    case 0:
      u = lx;
      v = ly;
      break;
    case 90:
      u = h - 1 - ly;
      v = lx;
      break;
    case 180:
      u = w - 1 - lx;
      v = h - 1 - ly;
      break;
    case 270:
      u = ly;
      v = w - 1 - lx;
      break;
  }
  return { x: layer.x + u, y: layer.y + v };
}

/**
 * 把与分析图同尺寸的局部 RGBA 字节，按“确认时源层的平移与直角旋转”
 * 摆放到画布坐标系，生成可直接作为素材/舞台叠加的画布尺寸字节。
 * 源层之后再改平移/旋转不影响已确认结果；需要重新确认才会更新映射。
 */
export function placeLocalOnCanvas(
  local: Uint8ClampedArray,
  imgW: number,
  imgH: number,
  rotation: Rotation,
  ox: number,
  oy: number,
  canvasW: number,
  canvasH: number,
): Uint8ClampedArray {
  const [ow, oh] = rotationDims(imgW, imgH, rotation);
  const out = new Uint8ClampedArray(canvasW * canvasH * 4);
  for (let v = 0; v < oh; v++) {
    for (let u = 0; u < ow; u++) {
      const cx = ox + u;
      const cy = oy + v;
      if (cx < 0 || cy < 0 || cx >= canvasW || cy >= canvasH) continue;
      const i = mapIndex(u, v, imgW, imgH, rotation);
      const lo = i * 4;
      const co = (cy * canvasW + cx) * 4;
      out[co] = local[lo];
      out[co + 1] = local[lo + 1];
      out[co + 2] = local[lo + 2];
      out[co + 3] = local[lo + 3];
    }
  }
  return out;
}

/* ---------------------------------- 计时 ---------------------------------- */

const now: () => number =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? () => performance.now()
    : () => Date.now();
