/**
 * 编辑器编排：单一状态源 + 合成请求版本号。
 *
 * 一致性规则：
 * - 每次文档变化 revision+1；所有合成/自检/导出请求带 (epoch, revision)。
 * - 客户端只接受与“当前” (epoch, revision) 相符的结果，晚到旧结果直接丢弃；
 *   因此连撤销后新分支不会被旧结果覆盖。
 * - 舞台画布用 putImageData 直接写字节；浏览器不做二次合成/色彩转换。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DocState,
  Layer,
  LayerInput,
  ProjectMeta,
  SourceMeta,
} from '../model/types';
import type {
  RegionDraft,
  RegionPoint,
  RegionSeed,
  RegionSolution,
  RegionSolveStats,
} from '../model/region';
import { CompositorClient, StaleResult, type CheckOutcome, type ExportOutcome, type RegionSolveOutcome } from '../compositor/client';
import { ComposeError, type SourcePayload } from '../compositor/protocol';
import type { LayerPixels } from '../engine/composite';
import { breakdownPixel, type PixelBreakdown } from '../engine/sample';
import { encodePng } from '../engine/png';
import {
  blockedPixelsOf,
  computeSourceSig,
  computeStrokeSig,
  placeLocalOnCanvas,
  renderRegionLayer,
  solveBothAndCheck,
} from '../engine/region';
import { bytesToBlob, decodePngInBrowser, downloadBlob, hashBytes } from '../platform/browser';
import {
  addSeed as addSeedState,
  addStroke as addStrokeState,
  attachConfirmResult as attachConfirmResultDoc,
  createRegionDraft as createDraftState,
  deleteRegionDraft as deleteDraftState,
  deleteSeed as deleteSeedState,
  deleteStroke as deleteStrokeState,
  clearStrokes as clearStrokesState,
  draftColorSig,
  draftStructureSig,
  getDraft,
  moveSeed as moveSeedState,
  setActiveRegion as setActiveRegionState,
  setDraftVisible as setDraftVisibleState,
  setIntensity as setIntensityState,
  setSeedColor as setSeedColorState,
} from './region';
import { RegionFieldStore, type FieldStoreStats } from './regionController';
import {
  applyCrop as applyCropState,
  cloneDoc,
  commit,
  fullCanvasDoc,
  moveLayerToEdge,
  patchLayer,
  redoState,
  removeLayer,
  reorderLayer,
  resetCrop as resetCropState,
  rotateLayerState,
  setPreviewCrop,
  undoState,
  type HistoryState,
  type RotateDir,
} from './studio';
import { buildDemo, makeGeneratedLayer, type GeneratedAsset } from '../demo/assets';
import {
  clearAll as clearIdb,
  getAllSources,
  getProject,
  putProject,
  putSource,
  type StoredSource,
} from '../persistence/idb';

export interface ExportReport extends ExportOutcome {
  fileName: string;
  savedAt: number;
  base64: string;
}

export interface ComposerStats {
  mode: 'full' | 'incremental' | '-';
  tiles: number;
  durationMs: number;
  revision: number;
  pending: number;
  lastDropped: number;
}

export interface StudioStatus {
  tone: 'info' | 'ok' | 'warn' | 'error';
  text: string;
}

export interface UseStudio {
  ready: boolean;
  bootError: string | null;
  doc: DocState;
  history: HistoryState;
  canUndo: boolean;
  canRedo: boolean;
  /** Canvas 版本：每次文档变化 +1（即使绘制失败也会变化，保证重试） */
  revision: number;
  stageBytes: Uint8ClampedArray | null;
  stageStats: ComposerStats;
  status: StudioStatus | null;
  sources: SourceMeta[];
  busy: boolean;
  selected: Layer | null;
  exporting: boolean;
  exportReport: ExportReport | null;
  checkResult: CheckOutcome | null;
  checking: boolean;
  /** 当前 revision 是否已经呈现到舞台 */
  stageFresh: boolean;
  /** 拖动/滑块过程中抑制“每次移动都撤回一条历史” */
  beginTransaction(label: string): void;
  endTransaction(): void;
  selectLayer(id: string | null): void;
  setSelected: (id: string | null) => void;
  moveLayerBy(id: string, dx: number, dy: number): void;
  /** 方向键平移：连续按键合并为一条历史 */
  nudgeLayer(id: string, dx: number, dy: number): void;
  moveLayerTo(id: string, x: number, y: number): void;
  setLayerProps(id: string, patch: Partial<Layer>, label?: string): void;
  rotateLayer(id: string, dir: RotateDir): void;
  reorder(id: string, delta: number): void;
  toEdge(id: string, edge: 'top' | 'bottom'): void;
  deleteLayer(id: string): void;
  setPreviewCropRect(rect: { x: number; y: number; w: number; h: number }): void;
  resetCrop(): void;
  applyCrop(): void;
  undo(): void;
  redo(): void;
  importFiles(files: FileList | File[]): Promise<void>;
  addGeneratedLayer(seed?: number): Promise<void>;
  loadDemo(): Promise<void>;
  newDocument(): Promise<void>;
  saveProject(): Promise<void>;
  restoreProject(): Promise<void>;
  clearEverything(): Promise<void>;
  runCheck(): Promise<void>;
  exportCurrent(): Promise<void>;
  pixelAt(x: number, y: number): PixelBreakdown | null;
  /** 像素查看器指针位置（画布坐标） */
  probe: { x: number; y: number } | null;
  setProbePixel(x: number, y: number): void;
  drawSourceThumb(canvas: HTMLCanvasElement, srcId: string, size: number): boolean;
  dismissStatus(): void;
  /** 测试/调试：强制整布重画 */
  forceFull(): void;
  lastExport: ExportReport | null;
  /* ------------------------------ 多种子区域稿 ------------------------------ */
  regionMode: 'multi' | 'fields';
  setRegionMode(mode: 'multi' | 'fields'): void;
  regionBusy: boolean;
  regionDropped: number;
  activeRegion: RegionDraft | null;
  regionSolution(draftId: string): RegionSolution | null;
  regionStats(draftId: string): RegionSolveStats | FieldStoreStats | null;
  regionBlocked(draftId: string): Set<number>;
  regionLabelAt(draftId: string, x: number, y: number): number;
  regionDistanceAt(draftId: string, x: number, y: number): number;
  /** 实时预览叠加（画布尺寸字节，跟随源层当前变换，不写入图层） */
  regionOverlay(draftId: string): Uint8ClampedArray | null;
  createRegionDraft(sourceLayerId: string): void;
  removeRegionDraft(draftId: string): void;
  selectRegionDraft(draftId: string | null): void;
  regionAddSeed(x: number, y: number, transparent: boolean): void;
  regionMoveSeed(seedId: number, x: number, y: number): void;
  regionDeleteSeed(seedId: number): void;
  regionSetSeedColor(seedId: number, patch: Partial<Pick<RegionSeed, 'color' | 'transparent'>>): void;
  regionAddStroke(points: RegionPoint[]): void;
  regionDeleteStroke(strokeId: string): void;
  regionClearStrokes(): void;
  regionSetIntensity(intensity: number): void;
  regionSetVisible(visible: boolean): void;
  regionConfirm(): void;
  regionCrossCheck(): { ok: boolean; detail: string };
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function generatedAssetToSource(a: GeneratedAsset): StoredSource {
  const id = uid('src');
  const buf = new ArrayBuffer(a.data.length);
  new Uint8ClampedArray(buf).set(a.data);
  const png = encodePng(a.data, a.width, a.height);
  const pngBuf = new ArrayBuffer(png.length);
  new Uint8Array(pngBuf).set(png);
  return {
    id,
    name: `${a.name}.png`,
    w: a.width,
    h: a.height,
    createdAt: new Date().toISOString(),
    data: buf,
    png: pngBuf,
  };
}

function layerFromInput(input: LayerInput): Layer {
  return {
    id: uid('layer'),
    name: input.name,
    srcId: input.srcId,
    srcName: input.srcName,
    imgW: input.imgW,
    imgH: input.imgH,
    x: input.x,
    y: input.y,
    rotation: input.rotation ?? 0,
    opacity: input.opacity ?? 1,
    visible: input.visible ?? true,
  };
}

export function useStudio(): UseStudio {
  const clientRef = useRef<CompositorClient | null>(null);
  const sourcesRef = useRef(new Map<string, SourcePayload>());
  const metaRef = useRef(new Map<string, SourceMeta>());
  const revisionRef = useRef(0);
  const epochRef = useRef(1);
  const docRef = useRef<DocState>(fullCanvasDoc(64, 48));
  const historyRef = useRef<HistoryState>({ past: [], future: [] });
  const txRef = useRef<{ label: string; snapshot: DocState } | null>(null);
  const latestApplied = useRef(0);
  const droppedRef = useRef(0);
  const inflightRef = useRef(false);
  const stageBytesRef = useRef<Uint8ClampedArray | null>(null);
  const pendingRevRef = useRef<number | null>(null);
  const pendingEpochRef = useRef<number | null>(null);
  /** 舞台字节当前对应的“像素相关”签名：裁切窗口等不影响像素的变化不触发重画 */
  const stageSigRef = useRef<string>('');
  const sigOf = (d: DocState) =>
    JSON.stringify([
      d.canvasW,
      d.canvasH,
      d.layers.map((l) => [l.id, l.srcId, l.imgW, l.imgH, l.x, l.y, l.rotation, l.opacity, l.visible]),
    ]);

  const [ready, setReady] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [doc, setDoc] = useState<DocState>(docRef.current);
  const [history, setHistory] = useState<HistoryState>(historyRef.current);
  const [revision, setRevision] = useState(0);
  const [stageBytes, setStageBytes] = useState<Uint8ClampedArray | null>(null);
  const [stageFresh, setStageFresh] = useState(false);
  const [status, setStatus] = useState<StudioStatus | null>(null);
  const [sources, setSources] = useState<SourceMeta[]>([]);
  const [busy, setBusy] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [exportReport, setExportReport] = useState<ExportReport | null>(null);
  const [checkResult, setCheckResult] = useState<CheckOutcome | null>(null);
  const [checking, setChecking] = useState(false);
  const [stageStats, setStageStats] = useState<ComposerStats>({
    mode: '-',
    tiles: 0,
    durationMs: 0,
    revision: 0,
    pending: 0,
    lastDropped: 0,
  });
  const [forceFullTick, setForceFullTick] = useState(0);
  const forceFullRef = useRef(false);
  const [probe, setProbe] = useState<{ x: number; y: number } | null>(null);

  /* -------------------------------- 区域稿状态 -------------------------------- */
  const [regionMode, setRegionModeState] = useState<'multi' | 'fields'>('multi');
  const regionModeRef = useRef<'multi' | 'fields'>('multi');
  const [regionBusy, setRegionBusy] = useState(false);
  const [regionDropped, setRegionDropped] = useState(0);
  const regionDroppedRef = useRef(0);
  const [regionTick, setRegionTick] = useState(0);
  /** 每个稿最近一次求解结果（按结构签名校验，过期不读） */
  const solutionsRef = useRef(new Map<string, RegionSolution>());
  const statsRef = useRef(new Map<string, RegionSolveStats | FieldStoreStats>());
  const fieldStoreRef = useRef(new RegionFieldStore());
  /** 最近一次已求解的 (模式, 签名)，避免选择变化等无关更新重复请求 Worker */
  const lastSolvedRef = useRef(new Map<string, string>());
  const regionSeqRef = useRef(0);

  const say = useCallback((tone: StudioStatus['tone'], text: string) => {
    setStatus({ tone, text });
  }, []);

  /** 提交新文档（带历史）；返回新 revision */
  const pushDoc = useCallback(
    (next: DocState, label: string, opts: { history?: boolean } = {}) => {
      const prev = docRef.current;
      const useHistory = opts.history !== false;
      if (useHistory) {
        const res = commit(prev, historyRef.current, next, label);
        historyRef.current = res.history;
        setHistory(res.history);
      }
      docRef.current = next;
      setDoc(next);
      revisionRef.current += 1;
      setRevision(revisionRef.current);
      latestApplied.current = 0;
      setStageFresh(false);
    },
    [],
  );

  /** 无历史即时更新（拖拽中的实时位置） */
  const setDocLive = useCallback((next: DocState) => {
    docRef.current = next;
    setDoc(next);
    revisionRef.current += 1;
    setRevision(revisionRef.current);
    latestApplied.current = 0;
    setStageFresh(false);
  }, []);

  const refreshSourceMeta = useCallback(() => {
    setSources([...metaRef.current.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
  }, []);

  const ensureWorker = useCallback(() => {
    if (clientRef.current) return clientRef.current;
    const client = new CompositorClient();
    client.setCurrentGetter(() => ({ epoch: epochRef.current, revision: revisionRef.current }));
    clientRef.current = client;
    return client;
  }, []);

  /** 打开/重载文档：新世代，历史清空 */
  const openDocument = useCallback(
    (next: DocState, label: string, restoredHistory?: HistoryState) => {
      epochRef.current += 1;
      historyRef.current = restoredHistory ?? { past: [], future: [] };
      setHistory(historyRef.current);
      docRef.current = next;
      setDoc(next);
      revisionRef.current += 1;
      setRevision(revisionRef.current);
      latestApplied.current = 0;
      setStageFresh(false);
      // 画布尺寸可能变化：清掉旧字节，避免按新尺寸读取旧数据
      stageBytesRef.current = null;
      stageSigRef.current = '';
      setStageBytes(null);
      setCheckResult(null);
      setExportReport(null);
      droppedRef.current = 0;
      say('info', label);
    },
    [say],
  );

  const registerSources = useCallback(
    async (items: StoredSource[], client: CompositorClient) => {
      const payloads: SourcePayload[] = [];
      for (const s of items) {
        const buf = s.data;
        const data = new Uint8ClampedArray(buf);
        sourcesRef.current.set(s.id, { srcId: s.id, width: s.w, height: s.h, data: data.buffer });
        metaRef.current.set(s.id, { id: s.id, name: s.name, w: s.w, h: s.h, createdAt: s.createdAt });
        payloads.push({ srcId: s.id, width: s.w, height: s.h, data: data.buffer.slice(0) });
      }
      await client.loadSources(payloads);
      refreshSourceMeta();
    },
    [refreshSourceMeta],
  );

  /**
   * 合成循环（单飞 + 排队合并）：
   * - 同一时刻只允许一个合成在途；拖拽期间 revision 快速递增时，
   *   不排队全部版本，只记录“最新待合成版本”，在途结束后再发一次；
   * - 客户端按 (epoch, revision) 守卫，晚到结果不会覆盖新状态。
   */
  useEffect(() => {
    if (!ready) return;
    const client = ensureWorker();
    let cancelled = false;
    const myRev = revision;
    const myEpoch = epochRef.current;
    const sig = sigOf(docRef.current);
    if (sig === stageSigRef.current && stageBytesRef.current && !forceFullRef.current) {
      // 像素没有变化（如仅改裁切窗口/选择）：不必重画，舞台已是最新
      latestApplied.current = myRev;
      setStageFresh(true);
      setStageStats((s) => ({ ...s, revision: myRev, pending: 0 }));
      return () => {
        cancelled = true;
      };
    }
    if (!inflightRef.current) {
      inflightRef.current = true;
      setStageStats((s) => ({ ...s, pending: 1 }));
    } else {
      pendingRevRef.current = myRev;
      pendingEpochRef.current = myEpoch;
      setStageStats((s) => ({ ...s, pending: 2 }));
      return () => {
        cancelled = true;
      };
    }
    const mode = forceFullRef.current ? 'full' : 'auto';
    forceFullRef.current = false;
    const run = async () => {
      let rev = myRev;
      let epoch = myEpoch;
      let useMode: 'auto' | 'full' = mode;
      for (;;) {
        const currentDoc = docRef.current;
        // 每次迭代都按“实际参与合成的文档”计算签名，保证签名与舞台字节严格对应
        const requestSig = sigOf(currentDoc);
        try {
          const out = await client.compose(epoch, rev, currentDoc.canvasW, currentDoc.canvasH, currentDoc.layers, useMode);
          if (cancelled) return;
          if (rev >= latestApplied.current) {
            latestApplied.current = rev;
            // 该字节对应的层表签名：用请求发出时的文档签名（同一版本下像素等价）
            stageSigRef.current = requestSig;
            stageBytesRef.current = out.bytes;
            setStageBytes(out.bytes);
            setStageFresh(rev === revisionRef.current);
            setStageStats({
              mode: out.mode,
              tiles: out.tiles,
              durationMs: out.durationMs,
              revision: rev,
              pending: pendingRevRef.current !== null ? 2 : 0,
              lastDropped: droppedRef.current,
            });
          }
        } catch (err) {
          if (cancelled) return;
          if (err instanceof StaleResult) {
            droppedRef.current += 1;
            setStageStats((s) => ({ ...s, lastDropped: droppedRef.current }));
          } else if (err instanceof ComposeError && err.missing.length) {
            // 自动补发缺失素材后重试（例如工程恢复时）
            const missing = err.missing
              .map((id) => sourcesRef.current.get(id))
              .filter((x): x is SourcePayload => Boolean(x));
            if (missing.length) {
              try {
                await client.loadSources(missing.map((m) => ({ ...m, data: m.data.slice(0) })));
                useMode = 'full';
                continue;
              } catch {
                /* fallthrough */
              }
            }
            say('error', `合成失败：${err.message}`);
          } else {
            say('error', `合成失败：${err instanceof Error ? err.message : String(err)}`);
          }
        }
        // 看看是否有更新的待合成版本
        if (pendingRevRef.current === null) break;
        rev = pendingRevRef.current;
        epoch = pendingEpochRef.current ?? epoch;
        pendingRevRef.current = null;
        pendingEpochRef.current = null;
        useMode = 'auto';
        if (rev <= latestApplied.current) break;
      }
      inflightRef.current = false;
      setStageStats((s) => ({ ...s, pending: 0 }));
      setBusy(false);
    };
    void run();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision, ready, forceFullTick]);

  // 自动保存工程快照（防抖）
  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => {
      const meta: ProjectMeta = {
        format: 'pixel-lab-project',
        version: 1,
        savedAt: new Date().toISOString(),
        doc: cloneDoc(docRef.current),
      };
      void putProject({
        key: 'project',
        meta,
        history: {
          past: historyRef.current.past.map((h) => ({ doc: h.doc, label: h.label })),
          future: historyRef.current.future.map((h) => ({ doc: h.doc, label: h.label })),
        },
      }).catch(() => {
        /* 存储不可用时静默降级，不阻塞编辑 */
      });
    }, 400);
    return () => clearTimeout(t);
  }, [doc, history, ready]);

  // 初始化：恢复工程，否则加载示例
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const client = ensureWorker();
        const stored = await getProject();
        const allSources = await getAllSources();
        if (cancelled) return;
        await registerSources(allSources, client);
        if (stored && stored.meta?.doc && stored.meta.doc.layers.length > 0) {
          const restoredDoc = stored.meta.doc;
          const missing = restoredDoc.layers.some((l) => !metaRef.current.has(l.srcId));
          if (!missing) {
            const restoredHistory: HistoryState = {
              past: stored.history?.past ?? [],
              future: stored.history?.future ?? [],
            };
            openDocument(restoredDoc, `已恢复上次工程（${restoredDoc.layers.length} 层）`, restoredHistory);
            setReady(true);
            return;
          }
        }
        // 首次使用：载入示例
        const demo = buildDemo();
        const stored2: StoredSource[] = demo.assets.map((a) => ({
          id: a.srcId,
          name: `${a.name}.png`,
          w: a.width,
          h: a.height,
          createdAt: new Date(2026, 0, 1).toISOString(),
          data: (() => {
            const b = new ArrayBuffer(a.data.length);
            new Uint8ClampedArray(b).set(a.data);
            return b;
          })(),
          png: (() => {
            const p = encodePng(a.data, a.width, a.height);
            const b = new ArrayBuffer(p.length);
            new Uint8Array(b).set(p);
            return b;
          })(),
        }));
        // 示例素材也写入 IDB，使“刷新/恢复工程”可用
        await Promise.all(stored2.map((s) => putSource(s)));
        await registerSources(stored2, client);
        if (cancelled) return;
        const layers = demo.layers.map(layerFromInput);
        const d = fullCanvasDoc(demo.canvasW, demo.canvasH, layers);
        d.selectedId = layers[layers.length - 1]?.id ?? null;
        openDocument(d, '已载入示例：蓝底 + 人物 + 半透明红层');
        setReady(true);
      } catch (err) {
        if (cancelled) return;
        setBootError(err instanceof Error ? err.message : String(err));
        setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => {
      setBusy(false);
    }, 50);
    return () => clearTimeout(t);
  }, [ready, revision]);

  const beginTransaction = useCallback((label: string) => {
    if (txRef.current) return;
    txRef.current = { label, snapshot: cloneDoc(docRef.current) };
    void label;
  }, []);

  const endTransaction = useCallback(() => {
    const tx = txRef.current;
    if (!tx) return;
    txRef.current = null;
    const current = docRef.current;
    const changed = JSON.stringify(tx.snapshot) !== JSON.stringify(current);
    if (!changed) return;
    const res = commit(tx.snapshot, historyRef.current, current, tx.label);
    historyRef.current = res.history;
    setHistory(res.history);
  }, []);

  const selectLayer = useCallback((id: string | null) => {
    if (docRef.current.selectedId === id) return;
    const next = { ...docRef.current, selectedId: id };
    docRef.current = next;
    setDoc(next);
  }, []);

  const moveLayerTo = useCallback(
    (id: string, x: number, y: number) => {
      const d = docRef.current;
      const layer = d.layers.find((l) => l.id === id);
      if (!layer || (layer.x === x && layer.y === y)) return;
      setDocLive(patchLayer(d, id, { x, y }));
    },
    [setDocLive],
  );

  const moveLayerBy = useCallback(
    (id: string, dx: number, dy: number) => {
      const layer = docRef.current.layers.find((l) => l.id === id);
      if (!layer) return;
      moveLayerTo(id, layer.x + dx, layer.y + dy);
    },
    [moveLayerTo],
  );

  const nudgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nudgeLayer = useCallback(
    (id: string, dx: number, dy: number) => {
      const layer = docRef.current.layers.find((l) => l.id === id);
      if (!layer) return;
      if (!txRef.current) beginTransaction('方向键平移');
      moveLayerTo(id, layer.x + dx, layer.y + dy);
      if (nudgeTimer.current) clearTimeout(nudgeTimer.current);
      nudgeTimer.current = setTimeout(() => {
        endTransaction();
        nudgeTimer.current = null;
      }, 450);
    },
    [beginTransaction, endTransaction, moveLayerTo],
  );

  const setLayerProps = useCallback(
    (id: string, patch: Partial<Layer>, label = '修改图层') => {
      pushDoc(patchLayer(docRef.current, id, patch), label);
    },
    [pushDoc],
  );

  const rotateLayer = useCallback(
    (id: string, dir: RotateDir) => {
      pushDoc(rotateLayerState(docRef.current, id, dir), dir > 0 ? '顺时针旋转 90°' : '逆时针旋转 90°');
    },
    [pushDoc],
  );

  const reorder = useCallback(
    (id: string, delta: number) => {
      const next = reorderLayer(docRef.current, id, delta);
      if (!next) {
        say('warn', '层序已到边界');
        return;
      }
      pushDoc(next, delta > 0 ? '上移一层' : '下移一层');
    },
    [pushDoc, say],
  );

  const toEdge = useCallback(
    (id: string, edge: 'top' | 'bottom') => {
      const next = moveLayerToEdge(docRef.current, id, edge);
      if (!next) {
        say('warn', '层序已到边界');
        return;
      }
      pushDoc(next, edge === 'top' ? '置顶' : '置底');
    },
    [pushDoc, say],
  );

  const deleteLayer = useCallback(
    (id: string) => {
      const d = docRef.current;
      const layer = d.layers.find((l) => l.id === id);
      if (!layer) return;
      pushDoc(removeLayer(d, id), `删除图层「${layer.name}」`);
    },
    [pushDoc],
  );

  const setPreviewCropRect = useCallback(
    (rect: { x: number; y: number; w: number; h: number }) => {
      const next = setPreviewCrop(docRef.current, rect);
      if (next === docRef.current) return;
      setDocLive(next);
    },
    [setDocLive],
  );

  const resetCrop = useCallback(() => {
    pushDoc(resetCropState(docRef.current), '还原裁切窗口');
  }, [pushDoc]);

  const applyCrop = useCallback(() => {
    const res = applyCropState(docRef.current, historyRef.current);
    if (res.doc === docRef.current) {
      say('warn', res.label);
      return;
    }
    epochRef.current += 1; // 画布尺寸变化，旧舞台缓存全部作废
    historyRef.current = res.history;
    setHistory(res.history);
    docRef.current = res.doc;
    setDoc(res.doc);
    revisionRef.current += 1;
    setRevision(revisionRef.current);
    latestApplied.current = 0;
    setStageFresh(false);
    stageBytesRef.current = null;
    stageSigRef.current = '';
    setStageBytes(null);
    say('ok', `已应用裁切：画布 ${res.doc.canvasW}×${res.doc.canvasH}`);
  }, [say]);

  const undo = useCallback(() => {
    const res = undoState(docRef.current, historyRef.current);
    if (!res) {
      say('info', '没有可撤销的步骤');
      return;
    }
    historyRef.current = res.history;
    setHistory(res.history);
    docRef.current = res.doc;
    setDoc(res.doc);
    revisionRef.current += 1;
    setRevision(revisionRef.current);
    latestApplied.current = 0;
    setStageFresh(false);
    say('info', `撤销：${res.label}`);
  }, [say]);

  const redo = useCallback(() => {
    const res = redoState(docRef.current, historyRef.current);
    if (!res) {
      say('info', '没有可重做的步骤');
      return;
    }
    historyRef.current = res.history;
    setHistory(res.history);
    docRef.current = res.doc;
    setDoc(res.doc);
    revisionRef.current += 1;
    setRevision(revisionRef.current);
    latestApplied.current = 0;
    setStageFresh(false);
    say('info', `重做：${res.label}`);
  }, [say]);

  const importFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      const client = ensureWorker();
      const added: StoredSource[] = [];
      for (const file of list) {
        if (!/\.png$/i.test(file.name)) {
          say('warn', `跳过「${file.name}」：仅支持 PNG`);
          continue;
        }
        try {
          const decoded = await decodePngInBrowser(file);
          const bytes = new Uint8Array(decoded.png);
          const dataBuf = decoded.data.buffer.slice(0) as ArrayBuffer;
          const pngBuf = bytes.buffer.slice(0) as ArrayBuffer;
          const src: StoredSource = {
            id: uid('src'),
            name: file.name,
            w: decoded.width,
            h: decoded.height,
            createdAt: new Date().toISOString(),
            data: dataBuf,
            png: pngBuf,
          };
          await putSource(src);
          added.push(src);
        } catch (err) {
          say('error', `导入「${file.name}」失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (added.length === 0) return;
      await registerSources(added, client);
      // 空文档则按第一张素材建画布，否则直接叠加居中
      let d = docRef.current;
      const isBlank =
        d.layers.length === 0 && d.canvasW === 64 && d.canvasH === 48 && d.selectedId === null;
      if (isBlank && added.length === 1) {
        d = fullCanvasDoc(added[0].w, added[0].h, []);
      }
      const layers = [...d.layers];
      for (const s of added) {
        layers.push(
          layerFromInput({
            name: s.name.replace(/\.png$/i, ''),
            srcId: s.id,
            srcName: s.name,
            imgW: s.w,
            imgH: s.h,
            x: Math.floor((d.canvasW - s.w) / 2),
            y: Math.floor((d.canvasH - s.h) / 2),
          }),
        );
      }
      const next: DocState = {
        ...d,
        layers,
        selectedId: layers[layers.length - 1].id,
      };
      const label = isBlank ? '新建文档并导入 PNG' : `导入 ${added.length} 个 PNG`;
      if (isBlank) {
        epochRef.current += 1;
        openDocument(next, label);
      } else {
        pushDoc(next, label);
      }
      say('ok', `${label}：${added.map((a) => a.name).join('、')}`);
    },
    [ensureWorker, openDocument, pushDoc, registerSources, say],
  );

  const addGeneratedLayer = useCallback(
    async (seed?: number) => {
      const client = ensureWorker();
      const s = seed ?? Math.floor(Math.random() * 1_000_000);
      const asset = makeGeneratedLayer(s);
      const stored = generatedAssetToSource(asset);
      await putSource(stored);
      await registerSources([stored], client);
      const d = docRef.current;
      const maxW = Math.min(16, d.canvasW);
      const maxH = Math.min(16, d.canvasH);
      const layer = layerFromInput({
        name: asset.name,
        srcId: stored.id,
        srcName: stored.name,
        imgW: asset.width,
        imgH: asset.height,
        x: Math.floor((d.canvasW - maxW) / 2) + (s % 9) - 4,
        y: Math.floor((d.canvasH - maxH) / 2) + ((s >> 3) % 9) - 4,
      });
      pushDoc({ ...d, layers: [...d.layers, layer], selectedId: layer.id }, `新增生成图层（seed ${s}）`);
      say('ok', `已生成图层 seed=${s}（${asset.width}×${asset.height}）`);
    },
    [ensureWorker, pushDoc, registerSources, say],
  );

  const loadDemo = useCallback(async () => {
    const client = ensureWorker();
    const demo = buildDemo();
    const stored: StoredSource[] = [];
    for (const a of demo.assets) {
      const buf = new ArrayBuffer(a.data.length);
      new Uint8ClampedArray(buf).set(a.data);
      const png = encodePng(a.data, a.width, a.height);
      const pngBuf = new ArrayBuffer(png.length);
      new Uint8Array(pngBuf).set(png);
      stored.push({
        id: a.srcId,
        name: `${a.name}.png`,
        w: a.width,
        h: a.height,
        createdAt: new Date(2026, 0, 1).toISOString(),
        data: buf,
        png: pngBuf,
      });
    }
    await Promise.all(stored.map((s) => putSource(s)));
    await registerSources(stored, client);
    const layers = demo.layers.map(layerFromInput);
    const d = fullCanvasDoc(demo.canvasW, demo.canvasH, layers);
    d.selectedId = layers[layers.length - 1]?.id ?? null;
    openDocument(d, '已载入示例：蓝底 + 人物 + 半透明红层');
    say('ok', '示例工程已载入');
  }, [ensureWorker, openDocument, registerSources, say]);

  const newDocument = useCallback(async () => {
    const d = fullCanvasDoc(64, 48, []);
    openDocument(d, '已新建空文档（64×48）');
    say('info', '空文档：可直接导入 PNG 或生成小图作为图层');
  }, [openDocument, say]);

  const saveProject = useCallback(async () => {
    const meta: ProjectMeta = {
      format: 'pixel-lab-project',
      version: 1,
      savedAt: new Date().toISOString(),
      doc: cloneDoc(docRef.current),
    };
    try {
      await putProject({
        key: 'project',
        meta,
        history: {
          past: historyRef.current.past.map((h) => ({ doc: h.doc, label: h.label })),
          future: historyRef.current.future.map((h) => ({ doc: h.doc, label: h.label })),
        },
      });
      say('ok', `工程已保存（${meta.savedAt}）`);
    } catch (err) {
      say('error', `保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [say]);

  const restoreProject = useCallback(async () => {
    try {
      const client = ensureWorker();
      const stored = await getProject();
      if (!stored) {
        say('warn', '没有找到已保存的工程');
        return;
      }
      const loaded = await getAllSources();
      await registerSources(loaded, client);
      const missing = stored.meta.doc.layers.filter((l) => !metaRef.current.has(l.srcId));
      if (missing.length) {
        say('error', `工程引用的素材缺失：${missing.map((l) => l.srcName).join('、')}`);
        return;
      }
      const restoredHistory: HistoryState = {
        past: stored.history?.past ?? [],
        future: stored.history?.future ?? [],
      };
      openDocument(stored.meta.doc, `已恢复工程（${stored.meta.savedAt}）`, restoredHistory);
      say('ok', '工程已恢复：层表、历史与预览同源');
    } catch (err) {
      say('error', `恢复失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [ensureWorker, openDocument, registerSources, say]);

  const clearEverything = useCallback(async () => {
    try {
      await clearIdb();
      sourcesRef.current.clear();
      metaRef.current.clear();
      setSources([]);
      setCheckResult(null);
      setExportReport(null);
      const d = fullCanvasDoc(64, 48, []);
      openDocument(d, '已清空本地数据与画布');
      // 重新载入示例，便于继续验证
      setTimeout(() => {
        void loadDemo();
      }, 30);
      say('warn', '已清除 IndexedDB 中的素材与工程');
    } catch (err) {
      say('error', `清空失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [loadDemo, openDocument, say]);

  const runCheck = useCallback(async () => {
    const client = ensureWorker();
    setChecking(true);
    const myRev = revisionRef.current;
    const myEpoch = epochRef.current;
    const d = docRef.current;
    try {
      const res = await client.check(myEpoch, myRev, d.canvasW, d.canvasH, d.layers);
      if (myRev !== revisionRef.current || myEpoch !== epochRef.current) {
        say('warn', '像素自检结果已过期，请重试');
        return;
      }
      setCheckResult(res);
      if (res.ok) say('ok', `像素自检通过：${res.checkedPixels} 像素逐字节一致，无残影`);
      else say('error', `像素自检发现 ${res.issueCount} 处问题`);
    } catch (err) {
      say('error', `像素自检失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setChecking(false);
    }
  }, [ensureWorker, say]);

  const exportCurrent = useCallback(async () => {
    const client = ensureWorker();
    setExporting(true);
    const myEpoch = epochRef.current;
    const myRev = revisionRef.current;
    // 冻结当时状态：拷贝文档，导出期间后续编辑不影响本次输出
    const frozen: DocState = cloneDoc(docRef.current);
    const crop = { ...frozen.crop };
    try {
      const out = await client.exportImage(myEpoch, myRev, frozen, crop, 'pixel-lab.png');
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
      const fileName = `pixel-lab-${stamp}.png`;
      const b64 = btoa(String.fromCharCode(...out.png.subarray(0, Math.min(out.png.length, 4096))));
      setExportReport({
        ...out,
        fileName,
        savedAt: Date.now(),
        base64: b64,
      });
      downloadBlob(bytesToBlob(out.png), fileName);
      const c = out.check;
      if (c.byteIdentical && c.referenceMismatches === 0) {
        const tail =
          myRev === revisionRef.current
            ? ''
            : '；导出期间的新编辑未包含在本次输出，留到下次导出';
        say(
          'ok',
          `已导出 ${out.width}×${out.height}（${c.pngBytes} 字节），PNG 读回逐字节一致；不透明 ${c.opaquePixels} / 半透明 ${c.partialPixels} / 透明 ${c.transparentPixels}，层重叠 ${c.overlapPixels} 像素${tail}`,
        );
      } else {
        say('error', `导出校验未通过：读回一致=${c.byteIdentical}，参考差异=${c.referenceMismatches}`);
      }
    } catch (err) {
      if (err instanceof StaleResult) {
        say('warn', '导出结果因文档已变更被丢弃，请重试');
      } else {
        say('error', `导出失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setExporting(false);
    }
  }, [ensureWorker, say]);

  const pixelAt = useCallback(
    (x: number, y: number): PixelBreakdown | null => {
      const d = docRef.current;
      if (x < 0 || y < 0 || x >= d.canvasW || y >= d.canvasH) return null;
      const input: Array<{ layer: Layer; data: Uint8ClampedArray }> = [];
      for (const layer of d.layers) {
        const src = sourcesRef.current.get(layer.srcId);
        if (!src) continue;
        // 复用缓存视图（不复制字节）；分解函数只读取
        input.push({ layer, data: new Uint8ClampedArray(src.data) });
      }
      return breakdownPixel(input, x, y);
    },
    [],
  );

  const drawSourceThumb = useCallback((canvas: HTMLCanvasElement, srcId: string, size: number): boolean => {
    const src = sourcesRef.current.get(srcId);
    if (!src) return false;
    const data = new Uint8ClampedArray(src.data);
    const tmp = document.createElement('canvas');
    tmp.width = src.width;
    tmp.height = src.height;
    const tctx = tmp.getContext('2d');
    if (!tctx) return false;
    tctx.putImageData(new ImageData(data, src.width, src.height), 0, 0);
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, size, size);
    const k = Math.min(size / src.width, size / src.height);
    const dw = Math.max(1, Math.floor(src.width * k));
    const dh = Math.max(1, Math.floor(src.height * k));
    ctx.drawImage(tmp, Math.floor((size - dw) / 2), Math.floor((size - dh) / 2), dw, dh);
    return true;
  }, []);

  const forceFull = useCallback(() => {
    forceFullRef.current = true;
    setForceFullTick((t) => t + 1);
  }, []);

  /* ============================ 多种子区域稿编排 ============================ */

  const setRegionMode = useCallback((mode: 'multi' | 'fields') => {
    regionModeRef.current = mode;
    setRegionModeState(mode);
    // 切换算法：清空已求解标记，按同一稿重跑，验证两路结果一致
    lastSolvedRef.current.clear();
    setRegionTick((t) => t + 1);
  }, []);

  const sourceVersionOf = useCallback((srcId: string): string => {
    const src = sourcesRef.current.get(srcId);
    if (!src) return `missing:${srcId}`;
    return `${srcId}:${src.width}x${src.height}:${hashBytes(new Uint8ClampedArray(src.data))}`;
  }, []);

  const regionSolution = useCallback((draftId: string): RegionSolution | null => {
    const sol = solutionsRef.current.get(draftId) ?? null;
    const draft = getDraft(docRef.current, draftId);
    if (!sol || !draft) return sol;
    // 只接受与当前结构签名一致的解，旧计算晚到/结构已变时一律视为无解
    return sol.structureSig === draftStructureSig(draft) ? sol : null;
  }, []);

  const regionStats = useCallback(
    (draftId: string): RegionSolveStats | FieldStoreStats | null => {
      const draft = getDraft(docRef.current, draftId);
      const sol = solutionsRef.current.get(draftId);
      if (!draft || !sol || sol.structureSig !== draftStructureSig(draft)) {
        return statsRef.current.get(draftId) ?? null;
      }
      return statsRef.current.get(draftId) ?? null;
    },
    [],
  );

  const regionBlocked = useCallback((draftId: string): Set<number> => {
    const draft = getDraft(docRef.current, draftId);
    return draft ? blockedPixelsOf(draft) : new Set<number>();
  }, []);

  const regionLabelAt = useCallback(
    (draftId: string, x: number, y: number): number => {
      const sol = regionSolution(draftId);
      const draft = getDraft(docRef.current, draftId);
      if (!sol || !draft || x < 0 || y < 0 || x >= draft.width || y >= draft.height) return -1;
      return sol.labels[y * draft.width + x];
    },
    [regionSolution],
  );

  const regionDistanceAt = useCallback(
    (draftId: string, x: number, y: number): number => {
      const sol = regionSolution(draftId);
      const draft = getDraft(docRef.current, draftId);
      if (!sol || !draft || x < 0 || y < 0 || x >= draft.width || y >= draft.height) return -1;
      return sol.distances[y * draft.width + x];
    },
    [regionSolution],
  );

  /** 实时预览：标签→局部 RGBA→按源层“当前”变换摆到画布；不写入任何图层。 */
  const regionOverlay = useCallback(
    (draftId: string): Uint8ClampedArray | null => {
      const d = docRef.current;
      const draft = getDraft(d, draftId);
      const sol = regionSolution(draftId);
      if (!draft || !sol || !draft.visible) return null;
      const source = d.layers.find((l) => l.id === draft.sourceLayerId);
      if (!source) return null;
      const local = renderRegionLayer(sol.labels, draft.seeds, draft.intensity, draft.width, draft.height);
      return placeLocalOnCanvas(
        local,
        draft.width,
        draft.height,
        source.rotation,
        source.x,
        source.y,
        d.canvasW,
        d.canvasH,
      );
    },
    [regionSolution],
  );

  /** 区域稿分析图素材：稿存的是图层 id，需经层表取 srcId 再查素材表。 */
  const draftSourcePayload = useCallback((draft: RegionDraft) => {
    const layer = docRef.current.layers.find((l) => l.id === draft.sourceLayerId);
    if (!layer) return null;
    const payload = sourcesRef.current.get(layer.srcId);
    return payload ? { layer, payload } : null;
  }, []);

  /**
   * 求解调度：multi 走 Worker（带 epoch/revision 守卫，旧计算晚到丢弃）；
   * fields 走主线程增量距离场（删种子零重算、移动只重算该场）。
   * 两条路对同一稿必须得到同一标签与距离，regionCrossCheck 会核对。
   */
  const scheduleRegionSolve = useCallback(() => {
    const d = docRef.current;
    const draft = getDraft(d, d.activeRegionId);
    if (!draft) return;
    const sig = draftStructureSig(draft);
    const cacheKey = `${regionModeRef.current}:${sig}`;
    if (lastSolvedRef.current.get(draft.id) === cacheKey && solutionsRef.current.has(draft.id)) {
      return; // 当前模式与结构已求解，颜色/强度变化不重求
    }
    const resolved = draftSourcePayload(draft);
    if (!resolved) {
      say('error', '区域稿分析图素材缺失，无法分区');
      return;
    }
    const { layer: sourceLayer, payload: srcPayload } = resolved;
    const grid = { data: new Uint8ClampedArray(srcPayload.data), width: draft.width, height: draft.height };
    const blocked = blockedPixelsOf(draft);
    regionSeqRef.current += 1;
    const mySeq = regionSeqRef.current;

    if (regionModeRef.current === 'fields') {
      setRegionBusy(true);
      // 让 busy 状态先渲染，再同步计算（小图足够快，且保持纯函数可单测）
      setTimeout(() => {
        if (mySeq !== regionSeqRef.current) return; // 已有更新的调度
        const { solution, stats } = fieldStoreRef.current.sync(draft, grid, blocked, {
          sourceVersion: computeSourceSig(draft.sourceVersion),
          strokeSig: computeStrokeSig(draft.strokes),
          structureSig: sig,
        });
        if (mySeq !== regionSeqRef.current) return;
        if (solution.structureSig === draftStructureSig(docRef.current.regionDrafts.find((x) => x.id === draft.id) ?? draft)) {
          solutionsRef.current.set(draft.id, solution);
          statsRef.current.set(draft.id, stats);
          lastSolvedRef.current.set(draft.id, `fields:${sig}`);
          setRegionBusy(false);
          setRegionTick((t) => t + 1);
        }
      }, 0);
      return;
    }

    // multi：Worker 多源 Dijkstra
    const myEpoch = epochRef.current;
    const myRev = revisionRef.current;
    setRegionBusy(true);
    const client = ensureWorker();
    client
      .solveRegion(myEpoch, myRev, {
        draftId: draft.id,
        srcId: sourceLayer.srcId,
        width: draft.width,
        height: draft.height,
        seeds: draft.seeds.map((s) => ({ ...s, color: { ...s.color } })),
        strokes: draft.strokes.map((s) => ({ id: s.id, points: s.points.map((p) => ({ ...p })) })),
        mode: 'multi',
        structureSig: sig,
      })
      .then((out: RegionSolveOutcome) => {
        if (mySeq !== regionSeqRef.current) return;
        const cur = getDraft(docRef.current, draft.id);
        if (!cur || draftStructureSig(cur) !== out.structureSig) return; // 结构已变，丢弃
        solutionsRef.current.set(draft.id, {
          draftId: out.draftId,
          labels: out.labels,
          distances: out.distances,
          stats: out.stats,
          structureSig: out.structureSig,
        });
        statsRef.current.set(draft.id, out.stats);
        lastSolvedRef.current.set(draft.id, `multi:${sig}`);
        setRegionBusy(false);
        setRegionTick((t) => t + 1);
      })
      .catch((err: unknown) => {
        if (mySeq !== regionSeqRef.current) return;
        setRegionBusy(false);
        if (err instanceof StaleResult) {
          regionDroppedRef.current += 1;
          setRegionDropped(regionDroppedRef.current);
          return; // 旧计算晚到，按守卫丢弃
        }
        if (err instanceof ComposeError && err.missing.length) {
          say('error', `区域稿缺少素材：${err.missing.join('、')}`);
          return;
        }
        say('error', `区域分区失败：${err instanceof Error ? err.message : String(err)}`);
      });
  }, [draftSourcePayload, ensureWorker, say]);

  // 文档变化后（结构签名相关）自动重求当前激活稿
  useEffect(() => {
    if (!ready) return;
    scheduleRegionSolve();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, ready, regionMode]);

  const activeRegion = useMemo(
    () => getDraft(doc, doc.activeRegionId),
    [doc, regionTick],
  );

  const createRegionDraft = useCallback(
    (sourceLayerId: string) => {
      const d = docRef.current;
      const source = d.layers.find((l) => l.id === sourceLayerId);
      if (!source) {
        say('warn', '请先选择一个图层作为分析图');
        return;
      }
      const version = sourceVersionOf(source.srcId);
      const res = createDraftState(d, source, version);
      pushDoc(res.doc, '新建区域稿（选择分析图）');
      fieldStoreRef.current.invalidate(res.draft.id);
      say('info', `已基于「${source.name}」新建区域稿，可放置种子与隔离笔迹`);
    },
    [pushDoc, say, sourceVersionOf],
  );

  const removeRegionDraft = useCallback(
    (draftId: string) => {
      const d = docRef.current;
      const draft = getDraft(d, draftId);
      if (!draft) return;
      pushDoc(deleteDraftState(d, draftId), `删除区域稿「${draft.name}」`);
      solutionsRef.current.delete(draftId);
      statsRef.current.delete(draftId);
      lastSolvedRef.current.delete(draftId);
      fieldStoreRef.current.invalidate(draftId);
    },
    [pushDoc],
  );

  const selectRegionDraft = useCallback(
    (draftId: string | null) => {
      const next = setActiveRegionState(docRef.current, draftId);
      if (next === docRef.current) return;
      docRef.current = next;
      setDoc(next);
      setRegionTick((t) => t + 1);
    },
    [],
  );

  const regionAddSeed = useCallback(
    (x: number, y: number, transparent: boolean) => {
      const d = docRef.current;
      const draft = getDraft(d, d.activeRegionId);
      if (!draft) return;
      const res = addSeedState(d, draft.id, x, y, transparent);
      if (!res) {
        say('warn', '该像素格不可放种子（越界、已有种子或为隔离像素）');
        return;
      }
      pushDoc(res.doc, transparent ? '放置保留透明种子' : '放置填色种子');
    },
    [pushDoc, say],
  );

  const regionMoveSeed = useCallback(
    (seedId: number, x: number, y: number) => {
      const d = docRef.current;
      const draft = getDraft(d, d.activeRegionId);
      if (!draft) return;
      const next = moveSeedState(d, draft.id, seedId, x, y);
      if (!next) {
        say('warn', '种子无法移动到该像素格');
        return;
      }
      pushDoc(next, `移动种子 #${seedId}`);
    },
    [pushDoc, say],
  );

  const regionDeleteSeed = useCallback(
    (seedId: number) => {
      const d = docRef.current;
      const draft = getDraft(d, d.activeRegionId);
      if (!draft) return;
      pushDoc(deleteSeedState(d, draft.id, seedId), `删除种子 #${seedId}`);
    },
    [pushDoc],
  );

  const regionSetSeedColor = useCallback(
    (seedId: number, patch: Partial<Pick<RegionSeed, 'color' | 'transparent'>>) => {
      const d = docRef.current;
      const draft = getDraft(d, d.activeRegionId);
      if (!draft) return;
      // 只改填色：不重求标签，因此不经过 pushDoc 的结构变更路径，但仍保留撤销历史
      pushDoc(setSeedColorState(d, draft.id, seedId, patch), patch.transparent !== undefined ? '切换种子透明属性' : '修改区域颜色');
    },
    [pushDoc],
  );

  const regionAddStroke = useCallback(
    (points: RegionPoint[]) => {
      const d = docRef.current;
      const draft = getDraft(d, d.activeRegionId);
      if (!draft || points.length === 0) return;
      const res = addStrokeState(d, draft.id, points);
      if (!res) return;
      if (res.conflictSeed !== null) {
        say('warn', `隔离笔迹会覆盖种子 #${res.conflictSeed}，已拒绝；请先移开或删除该种子`);
        return;
      }
      pushDoc(res.doc, '补画隔离笔迹');
    },
    [pushDoc, say],
  );

  const regionDeleteStroke = useCallback(
    (strokeId: string) => {
      const d = docRef.current;
      const draft = getDraft(d, d.activeRegionId);
      if (!draft) return;
      pushDoc(deleteStrokeState(d, draft.id, strokeId), '删除隔离笔迹（重新求区域）');
    },
    [pushDoc],
  );

  const regionClearStrokes = useCallback(() => {
    const d = docRef.current;
    const draft = getDraft(d, d.activeRegionId);
    if (!draft || draft.strokes.length === 0) return;
    pushDoc(clearStrokesState(d, draft.id), '清空隔离笔迹');
  }, [pushDoc]);

  const regionSetIntensity = useCallback(
    (intensity: number) => {
      const d = docRef.current;
      const draft = getDraft(d, d.activeRegionId);
      if (!draft) return;
      const next = setIntensityState(d, draft.id, intensity);
      if (next === d) return;
      // 强度只改输出 alpha：即时刷新不压历史，由面板在松手时写历史
      docRef.current = next;
      setDoc(next);
      setRegionTick((t) => t + 1);
    },
    [],
  );

  const regionSetVisible = useCallback(
    (visible: boolean) => {
      const d = docRef.current;
      const draft = getDraft(d, d.activeRegionId);
      if (!draft) return;
      pushDoc(setDraftVisibleState(d, draft.id, visible), visible ? '显示区域稿' : '隐藏区域稿');
    },
    [pushDoc],
  );

  /**
   * 确认：用当前标签/色表/强度渲染局部 RGBA，按“确认时源层的平移与直角旋转”
   * 生成或替换该区域稿自己的结果层。重复确认只替换同一层，不会叠加变深。
   */
  const regionConfirm = useCallback(async () => {
    const d = docRef.current;
    const draft = getDraft(d, d.activeRegionId);
    if (!draft) return;
    const sol = regionSolution(draft.id);
    if (!sol) {
      say('warn', '分区尚未算出，稍候再确认');
      return;
    }
    const source = d.layers.find((l) => l.id === draft.sourceLayerId);
    if (!source) {
      say('error', '分析图图层已不存在，无法确认');
      return;
    }
    const local = renderRegionLayer(sol.labels, draft.seeds, draft.intensity, draft.width, draft.height);
    const png = encodePng(local, draft.width, draft.height);
    // 每次确认用唯一 srcId：保证 Worker 重新载入字节、层表差分把结果层标脏，
    // 重复确认才能真正“替换”而非沿用旧合成。
    const resultSrcId = `region-src-${draft.id}-${draft.resultSrcSeq + 1}`;
    const dataBuf = new ArrayBuffer(local.length);
    new Uint8ClampedArray(dataBuf).set(local);
    const pngBuf = new ArrayBuffer(png.length);
    new Uint8Array(pngBuf).set(png);
    const stored = {
      id: resultSrcId,
      name: `${draft.name}-结果.png`,
      w: draft.width,
      h: draft.height,
      createdAt: new Date().toISOString(),
      data: dataBuf,
      png: pngBuf,
    };
    await putSource(stored);
    const client = ensureWorker();
    await client.loadSources([
      { srcId: resultSrcId, width: draft.width, height: draft.height, data: dataBuf.slice(0) },
    ]);
    sourcesRef.current.set(resultSrcId, {
      srcId: resultSrcId,
      width: draft.width,
      height: draft.height,
      data: dataBuf.slice(0),
    });
    metaRef.current.set(resultSrcId, {
      id: resultSrcId,
      name: stored.name,
      w: draft.width,
      h: draft.height,
      createdAt: stored.createdAt,
    });
    // 注：旧版结果素材保留在本地（与“素材字节留存、撤销可恢复”的哲学一致），
    // 撤销确认时历史快照里的结果层仍能取到它当时的素材。
    refreshSourceMeta();

    const layerId = draft.resultLayerId ?? uid('rlayer');
    const resultLayer: Layer = {
      id: layerId,
      name: `${draft.name} · 结果层`,
      srcId: resultSrcId,
      srcName: stored.name,
      imgW: draft.width,
      imgH: draft.height,
      // 采用确认时源层的平移与直角旋转；源层之后再改须重新确认
      x: source.x,
      y: source.y,
      rotation: source.rotation,
      opacity: 1,
      visible: true,
      regionDraftId: draft.id,
    };
    const snapshot = {
      x: source.x,
      y: source.y,
      rotation: source.rotation,
      intensity: draft.intensity,
      structureSig: draftStructureSig(draft),
      colorSig: draftColorSig(draft),
    };
    const next = attachConfirmResultDoc(docRef.current, draft.id, snapshot, resultLayer, resultSrcId);
    pushDoc(next, draft.resultLayerId ? '重新确认区域稿（替换结果层）' : '确认区域稿（生成结果层）');
    say('ok', '已生成/替换区域稿结果层，源层未改动');
  }, [ensureWorker, pushDoc, refreshSourceMeta, regionSolution, say]);

  /** 两路实现交叉核对：同稿分别用 multi 与 fields 全量求解，标签/距离必须完全一致。 */
  const regionCrossCheck = useCallback((): { ok: boolean; detail: string } => {
    const d = docRef.current;
    const draft = getDraft(d, d.activeRegionId);
    if (!draft) return { ok: false, detail: '没有激活的区域稿' };
    const resolved = draftSourcePayload(draft);
    if (!resolved) return { ok: false, detail: '分析图素材缺失' };
    const { payload: src } = resolved;
    // 直接用引擎双路求解（不依赖 Worker），保证对照独立于缓存
    const blocked = blockedPixelsOf(draft);
    try {
      const { multi, fields } = solveBothAndCheck({
        data: new Uint8ClampedArray(src.data),
        width: draft.width,
        height: draft.height,
        seeds: draft.seeds,
        blocked,
        mode: 'multi',
        draftId: draft.id,
        structureSig: draftStructureSig(draft),
      });
      const okStorage = multi.stats.distanceStorage <= fields.stats.distanceStorage;
      return {
        ok: true,
        detail: `标签/距离逐像素一致；multi 存量 ${multi.stats.distanceStorage}、松弛 ${multi.stats.relaxations}；fields 存量 ${fields.stats.distanceStorage}、松弛 ${fields.stats.relaxations}；存量关系 ${okStorage ? '成立' : '异常'}`,
      };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }, [draftSourcePayload]);

  const selected = useMemo(
    () => doc.layers.find((l) => l.id === doc.selectedId) ?? null,
    [doc],
  );

  return {
    ready,
    bootError,
    doc,
    history,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    revision,
    stageBytes,
    stageStats,
    status,
    sources,
    busy,
    selected,
    exporting,
    exportReport,
    checkResult,
    checking,
    stageFresh,
    beginTransaction,
    endTransaction,
    selectLayer,
    setSelected: selectLayer,
    moveLayerBy,
    nudgeLayer,
    moveLayerTo,
    setLayerProps,
    rotateLayer,
    reorder,
    toEdge,
    deleteLayer,
    setPreviewCropRect,
    resetCrop,
    applyCrop,
    undo,
    redo,
    importFiles,
    addGeneratedLayer,
    loadDemo,
    newDocument,
    saveProject,
    restoreProject,
    clearEverything,
    runCheck,
    exportCurrent,
    pixelAt,
    probe,
    setProbePixel: (x: number, y: number) =>
      setProbe((p) => (p && p.x === x && p.y === y ? p : { x, y })),
    drawSourceThumb,
    dismissStatus: () => setStatus(null),
    forceFull,
    lastExport: exportReport,
    regionMode,
    setRegionMode,
    regionBusy,
    regionDropped,
    activeRegion,
    regionSolution,
    regionStats,
    regionBlocked,
    regionLabelAt,
    regionDistanceAt,
    regionOverlay,
    createRegionDraft,
    removeRegionDraft,
    selectRegionDraft,
    regionAddSeed,
    regionMoveSeed,
    regionDeleteSeed,
    regionSetSeedColor,
    regionAddStroke,
    regionDeleteStroke,
    regionClearStrokes,
    regionSetIntensity,
    regionSetVisible,
    regionConfirm,
    regionCrossCheck,
  };
}

export type { LayerPixels };
