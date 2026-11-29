/**
 * 每种子距离场的主线程增量存储（fields 模式）。
 *
 * 与无状态 Worker 的“整稿全量求解”互补，这里保留每个种子各自的距离场：
 * - 新增种子：只算这一张场；
 * - 移动种子：只重算该种子那张场，其它场不动；
 * - 删除种子：直接丢掉该场，用其余场重新选胜者，不再做任何松弛；
 * - 修改隔离线或源像素（笔迹签名/源版本变化）：所有旧场作废，整体重算。
 *
 * 距离场由 engine/region 的同一份 Dijkstra（solveSingleField）产生，
 * 因此与 Worker 全量 multi/fields 求解得到同一标签与距离（单测对照保证）。
 */
import type { RegionDraft, RegionSeed, RegionSolution, RegionSolveStats } from '../model/region';
import { selectWinnerFromFields, solveSingleField, type RegionGrid } from '../engine/region';

interface FieldEntry {
  seedId: number;
  dist: Int32Array;
  finite: number;
  relaxations: number;
  edgesExamined: number;
}

interface StoreEntry {
  sourceVersion: string;
  strokeSig: string;
  width: number;
  height: number;
  fields: Map<number, FieldEntry>;
}

export interface FieldStoreStats extends RegionSolveStats {
  /** 本次操作实际重算的场数：删种子为 0，移动/新增为对应场数，结构失效为全部 */
  recomputedFields: number;
}

export interface SyncOptions {
  /** 源像素版本：变化则所有旧场作废 */
  sourceVersion: string;
  /** 隔离笔迹签名：变化则所有旧场作废 */
  strokeSig: string;
  /** 本次求解结果要携带的整体结构签名（含种子），供上层做版本守卫 */
  structureSig: string;
}

export class RegionFieldStore {
  private entries = new Map<string, StoreEntry>();

  /**
   * 按当前稿同步距离场。grid/blocked 由调用方从源字节与笔迹算出。
   * 返回本次操作统计，以及从各场重新选胜者得到的 solution。
   */
  sync(
    draft: RegionDraft,
    grid: RegionGrid,
    blocked: Set<number>,
    opts: SyncOptions,
  ): { solution: RegionSolution; stats: FieldStoreStats } {
    const existing = this.entries.get(draft.id);
    const globalInvalidated =
      !existing ||
      existing.sourceVersion !== opts.sourceVersion ||
      existing.strokeSig !== opts.strokeSig ||
      existing.width !== draft.width ||
      existing.height !== draft.height;

    let entry: StoreEntry;
    let recomputedFields = 0;
    let relaxations = 0;
    let edgesExamined = 0;
    let distanceStorage = 0;

    if (globalInvalidated) {
      // 源像素/隔离线变化或首次：旧距离场全部作废，不能复用
      entry = {
        sourceVersion: opts.sourceVersion,
        strokeSig: opts.strokeSig,
        width: draft.width,
        height: draft.height,
        fields: new Map(),
      };
      for (const seed of draft.seeds) {
        if (blocked.has(seed.y * draft.width + seed.x)) continue;
        const f = solveSingleField(grid, seed, blocked);
        entry.fields.set(seed.id, { seedId: seed.id, ...f });
        recomputedFields++;
        relaxations += f.relaxations;
        edgesExamined += f.edgesExamined;
      }
      this.entries.set(draft.id, entry);
    } else {
      entry = existing;
      const wanted = new Map(draft.seeds.map((s) => [s.id, s]));
      // 删除的种子：直接丢场，不做任何重算
      for (const id of [...entry.fields.keys()]) {
        if (!wanted.has(id)) entry.fields.delete(id);
      }
      // 新增或被移动的种子：只重算它这一张场
      for (const seed of draft.seeds) {
        if (blocked.has(seed.y * draft.width + seed.x)) {
          entry.fields.delete(seed.id);
          continue;
        }
        const prev = entry.fields.get(seed.id);
        if (!prev || this.originMismatch(prev, seed, grid.width)) {
          const f = solveSingleField(grid, seed, blocked);
          entry.fields.set(seed.id, { seedId: seed.id, ...f });
          recomputedFields++;
          relaxations += f.relaxations;
          edgesExamined += f.edgesExamined;
        }
      }
      entry.sourceVersion = opts.sourceVersion;
      entry.strokeSig = opts.strokeSig;
    }

    for (const f of entry.fields.values()) distanceStorage += f.finite;
    const solution = selectWinnerFromFields(
      draft.width,
      draft.height,
      [...entry.fields.values()].map((f) => ({ seedId: f.seedId, dist: f.dist })),
      opts.structureSig,
      draft.id,
    );
    const stats: FieldStoreStats = {
      ...solution.stats,
      mode: 'fields',
      relaxations,
      edgesExamined,
      distanceStorage,
      recomputedFields,
    };
    return { solution, stats };
  }

  private originMismatch(field: FieldEntry, seed: RegionSeed, w: number): boolean {
    return field.dist[seed.y * w + seed.x] !== 0;
  }

  /** 显式作废（删除区域稿等）。 */
  invalidate(draftId: string): void {
    this.entries.delete(draftId);
  }

  fieldCount(draftId: string): number {
    return this.entries.get(draftId)?.fields.size ?? 0;
  }
}
