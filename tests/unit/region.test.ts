import { describe, expect, it } from 'vitest';
import type { RegionDraft, RegionSeed } from '../../src/model/region';
import {
  NO_LABEL,
  blockedPixelsOf,
  computeSeedSig,
  computeSourceSig,
  computeStrokeSig,
  computeStructureSig,
  edgeCost,
  placeLocalOnCanvas,
  rasterizeSegment,
  rasterizeStroke,
  renderRegionLayer,
  segmentIntersectsClosedSquare,
  solveBothAndCheck,
  solveRegion,
  type RegionGrid,
} from '../../src/engine/region';
import { RegionFieldStore } from '../../src/state/regionController';

function uniformGrid(w: number, h: number, rgba = [120, 130, 140, 255]): RegionGrid {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    data[p * 4] = rgba[0];
    data[p * 4 + 1] = rgba[1];
    data[p * 4 + 2] = rgba[2];
    data[p * 4 + 3] = rgba[3];
  }
  return { data, width: w, height: h };
}

function seed(id: number, x: number, y: number, transparent = false): RegionSeed {
  return { id, x, y, transparent, color: { r: 10 * id, g: 20 * id, b: 30 * id, a: 255 } };
}

function labelsOf(sol: { labels: Int32Array }): number[] {
  return Array.from(sol.labels);
}

describe('隔离几何：闭方格相交（含格边双侧阻断）', () => {
  it('线段穿过方格内部判定相交', () => {
    // 从 (0,0) 到 (2,0)，应穿过像素 0、1、2 的闭方格
    const set = new Set<number>();
    rasterizeSegment({ x: 0, y: 0 }, { x: 2, y: 0 }, 5, 1, set);
    expect([...set].sort((a, b) => a - b)).toEqual([0, 1, 2]);
  });

  it('压在格边上的线段阻断两侧像素', () => {
    // 水平线 y=0.5 正是像素 y=0 与 y=1 的公共格边
    const set = new Set<number>();
    rasterizeSegment({ x: 1, y: 0.5 }, { x: 3, y: 0.5 }, 5, 3, set);
    const xs = [...set].map((i) => i % 5);
    const ys = [...set].map((i) => Math.floor(i / 5));
    expect(xs.sort((a, b) => a - b)).toEqual([1, 1, 2, 2, 3, 3]);
    expect(new Set(ys)).toEqual(new Set([0, 1])); // 上下两侧都被阻断
  });

  it('竖直线压在格边上同样双侧阻断', () => {
    const set = new Set<number>();
    rasterizeSegment({ x: 1.5, y: 0 }, { x: 1.5, y: 2 }, 4, 3, set);
    // 格边 x=1.5 是像素 x=1 与 x=2 的公共边
    const cols = new Set([...set].map((i) => i % 4));
    expect(cols).toEqual(new Set([1, 2]));
  });

  it('仅端点接触也算相交（闭区间）', () => {
    // 线段端点 (0.5,0) 正好是像素 0 闭方格的右边
    expect(segmentIntersectsClosedSquare({ x: 0.5, y: 0 }, { x: 0.5, y: 2 }, 0 - 0.5, -0.5, 0 + 0.5, 0.5)).toBe(true);
  });

  it('对角线跨多格，每个相交格都被阻断', () => {
    const set = new Set<number>();
    rasterizeSegment({ x: 0, y: 0 }, { x: 3, y: 3 }, 4, 4, set);
    // 主对角线经过 (0,0)(1,1)(2,2)(3,3)，且在格角接触相邻格
    expect(set.has(0)).toBe(true);
    expect(set.has(5)).toBe(true);
    expect(set.has(10)).toBe(true);
    expect(set.has(15)).toBe(true);
  });

  it('单点笔迹阻断该像素自身方格', () => {
    const set = rasterizeStroke([{ x: 2, y: 1 }], 4, 3);
    expect([...set]).toEqual([1 * 4 + 2]);
  });
});

describe('边代价：1 + RGBA 四通道绝对差最大值', () => {
  it('同色边代价为 1；最大通道差决定增量', () => {
    const data = new Uint8ClampedArray(2 * 4);
    data.set([10, 20, 30, 40], 0);
    data.set([15, 20, 40, 40], 4); // 差 5,0,10,0 → max 10
    expect(edgeCost(data, 0, 1)).toBe(11);
    const same = new Uint8ClampedArray(8);
    same.set([7, 7, 7, 7], 0);
    same.set([7, 7, 7, 7], 4);
    expect(edgeCost(same, 0, 1)).toBe(1);
  });
});

describe('题面 5×1 同色主用例', () => {
  const grid = uniformGrid(5, 1);
  const seeds = [seed(10, 0, 0), seed(20, 4, 0)];

  it('编号 10 在 x=0、编号 20 在 x=4 → 标签 10,10,10,20,20', () => {
    const sol = solveRegion({
      ...grid,
      seeds,
      blocked: new Set(),
      mode: 'multi',
      draftId: 'd',
      structureSig: 's',
    });
    expect(labelsOf(sol)).toEqual([10, 10, 10, 20, 20]);
    // 同色边代价恒为 1：距离应为 0,1,2,1,0
    expect(Array.from(sol.distances)).toEqual([0, 1, 2, 1, 0]);
  });

  it('隔离 x=2 后中间透明、两边不连', () => {
    const blocked = new Set<number>([2]);
    const sol = solveRegion({
      ...grid,
      seeds,
      blocked,
      mode: 'multi',
      draftId: 'd',
      structureSig: 's2',
    });
    expect(labelsOf(sol)).toEqual([10, 10, NO_LABEL, 20, 20]);
    expect(sol.distances[2]).toBe(-1);
  });

  it('删去右种子后右两格不可达', () => {
    const blocked = new Set<number>([2]);
    const sol = solveRegion({
      ...grid,
      seeds: [seed(10, 0, 0)],
      blocked,
      mode: 'multi',
      draftId: 'd',
      structureSig: 's3',
    });
    expect(labelsOf(sol)).toEqual([10, 10, NO_LABEL, NO_LABEL, NO_LABEL]);
  });

  it('multi 与 fields 两路标签和距离完全一致', () => {
    const { multi, fields } = solveBothAndCheck({
      ...grid,
      seeds,
      blocked: new Set<number>([2]),
      mode: 'multi',
      draftId: 'd',
      structureSig: 's4',
    });
    expect(labelsOf(multi)).toEqual(labelsOf(fields));
    expect(Array.from(multi.distances)).toEqual(Array.from(fields.distances));
    // multi 一份距离场，存量不大于 fields 每种子一场
    expect(multi.stats.distanceStorage).toBeLessThanOrEqual(fields.stats.distanceStorage);
  });
});

describe('平局归稳定编号小者；透明种子参与竞争且不被邻区侵入', () => {
  it('等距像素归编号小的种子', () => {
    const grid = uniformGrid(3, 1);
    const sol = solveRegion({
      ...grid,
      seeds: [seed(30, 0, 0), seed(20, 2, 0)], // 编号小的在右
      blocked: new Set(),
      mode: 'multi',
      draftId: 'd',
      structureSig: 't',
    });
    // 中间 x=1 到两边距离都为 1，归小编号 20
    expect(labelsOf(sol)).toEqual([30, 20, 20]);
  });

  it('透明种子获胜区域输出透明，且不能先排除它让邻区侵入', () => {
    const grid = uniformGrid(5, 1);
    const t = seed(7, 2, 0, true); // 中间透明种子
    const a = seed(3, 0, 0, false);
    const b = seed(9, 4, 0, false);
    const sol = solveRegion({
      ...grid,
      seeds: [a, t, b],
      blocked: new Set(),
      mode: 'multi',
      draftId: 'd',
      structureSig: 'tr',
    });
    // x=2 归透明种子 7；x=1 到 3 与 7 距离 1，到 3 距离 1 → 编号 3 与 7 比，3 更小
    expect(labelsOf(sol)).toEqual([3, 3, 7, 7, 9]);
    const rendered = renderRegionLayer(sol.labels, [a, t, b], 1, 5, 1);
    // 透明种子区域与不可达区域都是 [0,0,0,0]
    const o = 2 * 4;
    expect([rendered[o], rendered[o + 1], rendered[o + 2], rendered[o + 3]]).toEqual([0, 0, 0, 0]);
    // 若错误地先排除透明种子，x=3 会被 9 独占但 x=2 会被 3/9 瓜分；这里 x=2 必须仍是透明
    expect(sol.labels[2]).toBe(7);
  });
});

describe('结果层渲染：alpha 四舍五入与零 alpha 置零 RGB', () => {
  it('强度缩放 alpha 后非负四舍五入；alpha=0 时 RGB 置零', () => {
    const seeds = [seed(1, 0, 0, false)];
    seeds[0].color = { r: 200, g: 100, b: 50, a: 255 };
    const labels = Int32Array.from([1, 1, 1]);
    const full = renderRegionLayer(labels, seeds, 1, 3, 1);
    expect(full[3]).toBe(255);
    const half = renderRegionLayer(labels, seeds, 0.5, 3, 1);
    expect(half[3]).toBe(Math.round(255 * 0.5)); // 128
    // 低强度：255*0.001=0.255 → 四舍五入 0
    const nearZero = renderRegionLayer(labels, seeds, 0.001, 3, 1);
    expect(nearZero[3]).toBe(0);
    expect([nearZero[0], nearZero[1], nearZero[2]]).toEqual([0, 0, 0]);
    // 不可达像素保持全 0
    const gap = Int32Array.from([1, NO_LABEL, 1]);
    const g = renderRegionLayer(gap, seeds, 1, 3, 1);
    expect(Array.from(g.subarray(4, 8))).toEqual([0, 0, 0, 0]);
  });

  it('重复渲染同输入得到同字节，不会叠深', () => {
    const seeds = [seed(1, 0, 0, false)];
    const labels = Int32Array.from([1, 1]);
    const a = renderRegionLayer(labels, seeds, 0.7, 2, 1);
    const b = renderRegionLayer(labels, seeds, 0.7, 2, 1);
    expect(Array.from(a)).toEqual(Array.from(b));
  });
});

describe('结果层画布定位：采用确认时源层平移与直角旋转', () => {
  const local = new Uint8ClampedArray(2 * 2 * 4);
  local.set([10, 20, 30, 255], 0); // (0,0)
  local.set([40, 50, 60, 128], 12); // (1,1)
  const W = 4;
  const H = 4;

  it('rotation=0 按平移摆放', () => {
    const out = placeLocalOnCanvas(local, 2, 2, 0, 1, 1, W, H);
    const o = ((1 + 0) * W + (1 + 0)) * 4;
    expect([out[o], out[o + 1], out[o + 2], out[o + 3]]).toEqual([10, 20, 30, 255]);
  });

  it('rotation=90 时局部 (0,0) 出现在旋转后包围盒左下角对应位置', () => {
    const out = placeLocalOnCanvas(local, 2, 2, 90, 0, 0, W, H);
    // mapIndex(0,1,2,2,90)=(2-1-0)*2+1=3 ⇒ 源 (1,0)；反过来局部(0,0) 在画布 (u=1,v=0)
    const o = (0 * W + 1) * 4;
    expect([out[o], out[o + 1], out[o + 2], out[o + 3]]).toEqual([10, 20, 30, 255]);
  });

  it('越出画布的部分被裁掉，不写越界字节', () => {
    const out = placeLocalOnCanvas(local, 2, 2, 0, 3, 3, W, H);
    // 仅 (3,3) 落在 4x4 内
    const o = (3 * W + 3) * 4;
    expect([out[o], out[o + 1], out[o + 2], out[o + 3]]).toEqual([10, 20, 30, 255]);
  });
});

describe('细缝与长走廊：十种子反复删除/移动，记录存量与松弛', () => {
  // 构造 21×5 网格：上下两条横向长走廊，中间留若干 1px 细缝连接
  function mazeGrid(): RegionGrid {
    const w = 21;
    const h = 5;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let p = 0; p < w * h; p++) data[p * 4 + 3] = 255;
    // 中间一行（y=2）用高色差像素制造“墙感”，但留 3 条细缝
    for (let x = 0; x < w; x++) {
      const isGap = x === 5 || x === 10 || x === 15;
      const i = (2 * w + x) * 4;
      if (!isGap) {
        data[i] = 250;
        data[i + 1] = 250;
        data[i + 2] = 250;
      }
    }
    return { data, width: w, height: h };
  }

  const grid = mazeGrid();
  const seeds: RegionSeed[] = [];
  for (let k = 0; k < 10; k++) {
    const x = (k * 2) % 21;
    const y = k < 5 ? 1 : 3;
    seeds.push(seed(k + 1, x, y));
  }

  it('十种子分区完整，两路一致，且输出统计字段', () => {
    const { multi, fields } = solveBothAndCheck({
      ...grid,
      seeds,
      blocked: new Set(),
      mode: 'multi',
      draftId: 'maze',
      structureSig: 'm1',
    });
    const reachable = multi.stats.reached + multi.stats.unreached;
    expect(reachable).toBe(grid.width * grid.height);
    expect(multi.stats.relaxations).toBeGreaterThan(0);
    expect(fields.stats.relaxations).toBeGreaterThanOrEqual(multi.stats.relaxations);
    expect(fields.stats.distanceStorage).toBeGreaterThanOrEqual(multi.stats.distanceStorage);
  });

  it('fields 增量存储：删中间种子零重算，移动透明种子只重算一场，改隔离线全部作废', () => {
    const store = new RegionFieldStore();
    const draft = {
      id: 'maze',
      name: 'm',
      sourceLayerId: 'L',
      sourceVersion: 'v1',
      width: grid.width,
      height: grid.height,
      seeds,
      strokes: [],
      intensity: 1,
      visible: true,
      confirm: null,
      resultLayerId: null,
      resultSrcId: null,
      resultSrcSeq: 0,
      nextSeedId: 11,
      nextStrokeSeq: 1,
    } as RegionDraft;
    const sig1 = computeStructureSig('v1', draft.seeds, []);
    const first = store.sync({ ...draft }, grid, new Set(), {
      sourceVersion: computeSourceSig('v1'),
      strokeSig: computeStrokeSig([]),
      structureSig: sig1,
    });
    expect(first.stats.recomputedFields).toBe(10);
    const labelsBefore = Array.from(first.solution.labels);

    // 删除中间种子 5：不重算任何场
    const seedsAfterDelete = draft.seeds.filter((s) => s.id !== 5);
    const afterDelete = store.sync(
      { ...draft, seeds: seedsAfterDelete },
      grid,
      new Set(),
      {
        sourceVersion: computeSourceSig('v1'),
        strokeSig: computeStrokeSig([]),
        structureSig: computeStructureSig('v1', seedsAfterDelete, []),
      },
    );
    expect(afterDelete.stats.recomputedFields).toBe(0);
    expect(afterDelete.solution.labels.some((l) => l === 5)).toBe(false);
    expect(store.fieldCount('maze')).toBe(9);

    // 把种子 3 改为透明并移动到不同像素格：只重算它这一场
    const moved = draft.seeds
      .map((s) => (s.id === 3 ? { ...s, x: 3, y: 1, transparent: true } : s))
      .filter((s) => s.id !== 5);
    const afterMove = store.sync(
      { ...draft, seeds: moved },
      grid,
      new Set(),
      {
        sourceVersion: computeSourceSig('v1'),
        strokeSig: computeStrokeSig([]),
        structureSig: computeStructureSig('v1', moved, []),
      },
    );
    expect(afterMove.stats.recomputedFields).toBe(1);
    // 标签仍是合法种子号或 -1
    for (const l of afterMove.solution.labels) {
      expect(l === -1 || moved.some((s) => s.id === l)).toBe(true);
    }

    // 修改隔离线：笔迹签名变化，所有旧场作废重算
    const stroke = [{ id: 'stroke-1', points: [{ x: 7.5, y: 1.5 }, { x: 7.5, y: 2.5 }] }];
    const blocked = new Set<number>([2 * grid.width + 7]);
    const sigStroke = computeStructureSig('v1', moved, stroke);
    const afterStroke = store.sync(
      { ...draft, seeds: moved, strokes: stroke },
      grid,
      blocked,
      {
        sourceVersion: computeSourceSig('v1'),
        strokeSig: computeStrokeSig(stroke),
        structureSig: sigStroke,
      },
    );
    expect(afterStroke.stats.recomputedFields).toBe(9);
    // 被隔离像素不可达
    expect(afterStroke.solution.labels[2 * grid.width + 7]).toBe(NO_LABEL);
    // 与全量 fields 求解逐像素一致
    const full = solveRegion({
      ...grid,
      seeds: moved,
      blocked,
      mode: 'fields',
      draftId: 'maze',
      structureSig: sigStroke,
    });
    expect(Array.from(afterStroke.solution.labels)).toEqual(Array.from(full.labels));
    expect(Array.from(afterStroke.solution.distances)).toEqual(Array.from(full.distances));
    void labelsBefore;
    void computeSeedSig;
  });

  it('源像素版本变化后旧距离场全部作废', () => {
    const store = new RegionFieldStore();
    const draft = {
      id: 'maze2',
      name: 'm',
      sourceLayerId: 'L',
      sourceVersion: 'v1',
      width: grid.width,
      height: grid.height,
      seeds: seeds.slice(0, 4),
      strokes: [],
      intensity: 1,
      visible: true,
      confirm: null,
      resultLayerId: null,
      resultSrcId: null,
      resultSrcSeq: 0,
      nextSeedId: 5,
      nextStrokeSeq: 1,
    } as RegionDraft;
    store.sync({ ...draft }, grid, new Set(), {
      sourceVersion: computeSourceSig('v1'),
      strokeSig: computeStrokeSig([]),
      structureSig: computeStructureSig('v1', draft.seeds, []),
    });
    const grid2 = uniformGrid(grid.width, grid.height, [1, 2, 3, 255]);
    const out = store.sync(
      { ...draft, sourceVersion: 'v2' },
      grid2,
      new Set(),
      {
        sourceVersion: computeSourceSig('v2'),
        strokeSig: computeStrokeSig([]),
        structureSig: computeStructureSig('v2', draft.seeds, []),
      },
    );
    expect(out.stats.recomputedFields).toBe(4);
  });
});

describe('blockedPixelsOf 汇总多条笔迹，删笔迹后重新求区域', () => {
  it('两条笔迹的阻断像素取并集，删除后只剩另一条', () => {
    const draft = {
      width: 5,
      height: 2,
      strokes: [
        { id: 'a', points: [{ x: 1, y: 0 }, { x: 1, y: 1 }] },
        { id: 'b', points: [{ x: 3, y: 0 }, { x: 3, y: 1 }] },
      ],
    };
    const both = blockedPixelsOf(draft);
    expect(both.size).toBeGreaterThan(0);
    const onlyA = blockedPixelsOf({ ...draft, strokes: draft.strokes.slice(0, 1) });
    expect(onlyA.size).toBeLessThan(both.size);
    for (const idx of onlyA) expect(both.has(idx)).toBe(true);
  });
});
