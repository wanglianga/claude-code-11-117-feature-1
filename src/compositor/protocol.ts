import type { CheckResult } from '../engine/verify';
import type { IsolationStroke, RegionSeed, RegionSolveStats } from '../model/region';
import type { CropState, DocState, Layer, Rect } from '../model/types';

export interface SourcePayload {
  srcId: string;
  width: number;
  height: number;
  /** 原始非预乘 RGBA 字节 */
  data: ArrayBuffer;
}

export type WorkerRequest =
  | { type: 'load-sources'; reqId: number; sources: SourcePayload[] }
  | {
      type: 'compose';
      reqId: number;
      epoch: number;
      revision: number;
      width: number;
      height: number;
      layers: Layer[];
      /** auto：由 Worker 按上一份层表差分；full：整布重画 */
      mode: 'auto' | 'full';
    }
  | {
      type: 'check';
      reqId: number;
      epoch: number;
      revision: number;
      width: number;
      height: number;
      layers: Layer[];
    }
  | {
      type: 'export';
      reqId: number;
      epoch: number;
      revision: number;
      doc: DocState;
      crop: CropState;
      fileName: string;
    }
  | {
      type: 'region-solve';
      reqId: number;
      epoch: number;
      revision: number;
      draftId: string;
      srcId: string;
      width: number;
      height: number;
      seeds: RegionSeed[];
      strokes: IsolationStroke[];
      mode: 'multi' | 'fields';
      structureSig: string;
    };

export interface ComposeOk {
  ok: true;
  bytes: ArrayBuffer;
  presented: Rect;
  mode: 'full' | 'incremental';
  tiles: number;
  durationMs: number;
}

export interface ExportOk {
  ok: true;
  png: ArrayBuffer;
  width: number;
  height: number;
  crop: Rect;
  check: {
    pngBytes: number;
    redecoded: boolean;
    byteIdentical: boolean;
    opaquePixels: number;
    transparentPixels: number;
    partialPixels: number;
    edgeTransparentPixels: number;
    /** 与独立参考实现不一致的像素数（应为 0） */
    referenceMismatches: number;
    firstMismatch: { x: number; y: number } | null;
    /** 同一像素上有效层数 ≥ 2 的位置数，用于核对重叠 */
    overlapPixels: number;
    /** 全透明画布时此值为 true */
    fullyTransparent: boolean;
  };
  durationMs: number;
}

export type WorkerResponse =
  | { type: 'loaded'; reqId: number; srcIds: string[] }
  | {
      type: 'compose';
      reqId: number;
      epoch: number;
      revision: number;
      result: ComposeOk | { ok: false; error: string; missing?: string[] };
    }
  | {
      type: 'check';
      reqId: number;
      epoch: number;
      revision: number;
      result: CheckResult | { ok: false; error: string; missing?: string[] };
    }
  | {
      type: 'export';
      reqId: number;
      epoch: number;
      revision: number;
      result: ExportOk | { ok: false; error: string; missing?: string[] };
    }
  | {
      type: 'region-solve';
      reqId: number;
      epoch: number;
      revision: number;
      result:
        | {
            ok: true;
            draftId: string;
            labels: ArrayBuffer;
            distances: ArrayBuffer;
            stats: RegionSolveStats;
            structureSig: string;
          }
        | { ok: false; error: string; missing?: string[] };
    };

/** 主线程可见的失败形态；缺素材单独标出以便自动补发 */
export class ComposeError extends Error {
  constructor(
    message: string,
    public missing: string[] = [],
  ) {
    super(message);
  }
}

/** Worker 抽象，便于用假对象在单测中验证“晚到结果作废” */
export interface WorkerPort {
  postMessage(msg: WorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
  onMessage: ((msg: WorkerResponse) => void) | null;
  onError: ((err: Error) => void) | null;
}
