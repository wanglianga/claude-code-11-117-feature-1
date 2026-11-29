/**
 * 主线程 Worker 客户端。所有请求带 reqId；响应按 reqId 与 epoch/revision 双重校验，
 * 晚到的旧结果直接丢弃，因此“连撤销后新分支”不会被旧合成结果覆盖。
 */
import type { CropState, DocState, Layer, Rect } from '../model/types';
import type { CheckResult } from '../engine/verify';
import type { IsolationStroke, RegionSeed, RegionSolveStats } from '../model/region';
import type { ComposeOk, ExportOk, SourcePayload, WorkerPort, WorkerRequest, WorkerResponse } from './protocol';
import { ComposeError } from './protocol';

export interface ComposeOutcome {
  bytes: Uint8ClampedArray;
  presented: Rect;
  mode: 'full' | 'incremental';
  tiles: number;
  durationMs: number;
}

export type CheckOutcome = CheckResult;

export interface RegionSolveOutcome {
  draftId: string;
  labels: Int32Array;
  distances: Int32Array;
  stats: RegionSolveStats;
  structureSig: string;
}

export interface ExportOutcome {
  png: Uint8Array;
  width: number;
  height: number;
  crop: Rect;
  check: ExportOk['check'];
  durationMs: number;
}

interface Pending {
  kind: 'loaded' | 'compose' | 'check' | 'export' | 'region';
  epoch: number;
  revision: number;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

export interface CompositorClientOptions {
  port?: WorkerPort;
}

export class CompositorClient {
  private port: WorkerPort;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private sourcesLoaded = new Set<string>();
  /** 可选的“当前版本”查询：合成/自检结果若已落后于最新状态直接丢弃 */
  private current: (() => { epoch: number; revision: number }) | null = null;

  constructor(opts: CompositorClientOptions = {}) {
    this.port = opts.port ?? createRealPort();
    this.port.onMessage = (msg) => this.handle(msg);
    this.port.onError = (err) => {
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
    };
  }

  setCurrentGetter(fn: (() => { epoch: number; revision: number }) | null): void {
    this.current = fn;
  }

  private stale(msg: { epoch: number; revision: number }): boolean {
    if (!this.current) return false;
    const cur = this.current();
    return msg.epoch !== cur.epoch || msg.revision !== cur.revision;
  }

  private handle(msg: WorkerResponse): void {
    const p = this.pending.get(msg.reqId);
    if (!p) return;
    this.pending.delete(msg.reqId);
    if (msg.type === 'compose') {
      if (p.epoch !== msg.epoch || p.revision !== msg.revision || this.stale(msg)) {
        p.reject(new StaleResult());
        return;
      }
      if (!msg.result.ok) {
        const r = msg.result;
        p.reject(new ComposeError(r.error, r.missing ?? []));
        return;
      }
      const ok = msg.result as ComposeOk;
      p.resolve({
        bytes: new Uint8ClampedArray(ok.bytes),
        presented: ok.presented,
        mode: ok.mode,
        tiles: ok.tiles,
        durationMs: ok.durationMs,
      } satisfies ComposeOutcome);
    } else if (msg.type === 'check') {
      if (p.epoch !== msg.epoch || p.revision !== msg.revision || this.stale(msg)) {
        p.reject(new StaleResult());
        return;
      }
      if (!('checkedPixels' in msg.result)) {
        p.reject(new ComposeError(msg.result.error, msg.result.missing ?? []));
        return;
      }
      p.resolve(msg.result as CheckResult);
    } else if (msg.type === 'export') {
      // 导出使用点击时冻结的快照：即使期间文档已变，也必须交出这次冻结输出，
      // 后续编辑留给下一次导出。因此这里不按“当前版本”丢弃。
      if (!msg.result.ok) {
        p.reject(new ComposeError(msg.result.error, msg.result.missing ?? []));
        return;
      }
      const ok = msg.result as ExportOk;
      p.resolve({
        png: new Uint8Array(ok.png),
        width: ok.width,
        height: ok.height,
        crop: ok.crop,
        check: ok.check,
        durationMs: ok.durationMs,
      } satisfies ExportOutcome);
    } else if (msg.type === 'region-solve') {
      if (p.epoch !== msg.epoch || p.revision !== msg.revision || this.stale(msg)) {
        p.reject(new StaleResult());
        return;
      }
      if (!msg.result.ok) {
        const r = msg.result;
        p.reject(new ComposeError(r.error, r.missing ?? []));
        return;
      }
      const ok = msg.result;
      p.resolve({
        draftId: ok.draftId,
        labels: new Int32Array(ok.labels),
        distances: new Int32Array(ok.distances),
        stats: ok.stats,
        structureSig: ok.structureSig,
      } satisfies RegionSolveOutcome);
    } else if (msg.type === 'loaded') {
      p.resolve(msg.srcIds);
    }
  }

  private nextId(): number {
    this.seq += 1;
    return this.seq;
  }

  private send<R>(req: WorkerRequest, transfer: Transferable[], kind: Pending['kind'], epoch: number, revision: number): Promise<R> {
    const reqId = req.reqId;
    return new Promise<R>((resolve, reject) => {
      this.pending.set(reqId, { kind, epoch, revision, resolve: resolve as (v: unknown) => void, reject });
      this.port.postMessage(req, transfer);
    });
  }

  async loadSources(sources: SourcePayload[]): Promise<void> {
    const fresh = sources.filter((s) => !this.sourcesLoaded.has(s.srcId));
    if (fresh.length === 0) return;
    const reqId = this.nextId();
    const copies = fresh.map((s) => ({
      srcId: s.srcId,
      width: s.width,
      height: s.height,
      data: s.data.slice(),
    }));
    const loaded = await this.send<string[]>(
      { type: 'load-sources', reqId, sources: copies },
      copies.map((c) => c.data),
      'loaded',
      -1,
      -1,
    );
    for (const id of loaded) this.sourcesLoaded.add(id);
  }

  private async ensureLoaded(layers: Layer[]): Promise<void> {
    const missing = [...new Set(layers.map((l) => l.srcId))].filter((id) => !this.sourcesLoaded.has(id));
    if (missing.length) {
      throw new ComposeError(`素材尚未载入：${missing.join(', ')}`, missing);
    }
  }

  /** 补发素材：由上层（IDB 读取）提供完整数据 */
  async compose(
    epoch: number,
    revision: number,
    width: number,
    height: number,
    layers: Layer[],
    mode: 'auto' | 'full' = 'auto',
  ): Promise<ComposeOutcome> {
    await this.ensureLoaded(layers);
    const reqId = this.nextId();
    return this.send<ComposeOutcome>(
      { type: 'compose', reqId, epoch, revision, width, height, layers, mode },
      [],
      'compose',
      epoch,
      revision,
    );
  }

  async check(
    epoch: number,
    revision: number,
    width: number,
    height: number,
    layers: Layer[],
  ): Promise<CheckOutcome> {
    await this.ensureLoaded(layers);
    const reqId = this.nextId();
    return this.send<CheckOutcome>(
      { type: 'check', reqId, epoch, revision, width, height, layers },
      [],
      'check',
      epoch,
      revision,
    );
  }

  async exportImage(
    epoch: number,
    revision: number,
    doc: DocState,
    crop: CropState,
    fileName: string,
  ): Promise<ExportOutcome> {
    await this.ensureLoaded(doc.layers);
    const reqId = this.nextId();
    return this.send<ExportOutcome>(
      { type: 'export', reqId, epoch, revision, doc, crop, fileName },
      [],
      'export',
      epoch,
      revision,
    );
  }

  /**
   * 区域稿分区求解。与合成同样带 (epoch, revision) 守卫：
   * 修订隔离线/移动种子后旧计算晚到会被 StaleResult 拒绝，不会覆盖当前标签。
   */
  async solveRegion(
    epoch: number,
    revision: number,
    params: {
      draftId: string;
      srcId: string;
      width: number;
      height: number;
      seeds: RegionSeed[];
      strokes: IsolationStroke[];
      mode: 'multi' | 'fields';
      structureSig: string;
    },
  ): Promise<RegionSolveOutcome> {
    await this.ensureLoaded([{ srcId: params.srcId } as Layer]);
    const reqId = this.nextId();
    return this.send<RegionSolveOutcome>(
      {
        type: 'region-solve',
        reqId,
        epoch,
        revision,
        draftId: params.draftId,
        srcId: params.srcId,
        width: params.width,
        height: params.height,
        seeds: params.seeds,
        strokes: params.strokes,
        mode: params.mode,
        structureSig: params.structureSig,
      },
      [],
      'region',
      epoch,
      revision,
    );
  }

  terminate(): void {
    this.port.terminate();
  }

  hasSources(layers: Layer[]): boolean {
    return layers.every((l) => this.sourcesLoaded.has(l.srcId));
  }
}

export class StaleResult extends Error {
  constructor() {
    super('stale result discarded');
  }
}

function createRealPort(): WorkerPort {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  const port: WorkerPort = {
    postMessage: (msg, transfer) => worker.postMessage(msg, transfer ?? []),
    terminate: () => worker.terminate(),
    onMessage: null,
    onError: null,
  };
  worker.onmessage = (ev: MessageEvent<WorkerResponse>) => port.onMessage?.(ev.data);
  worker.onerror = (ev) => port.onError?.(new Error(ev.message || '合成 Worker 异常'));
  return port;
}
