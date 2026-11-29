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
import { CompositorClient, StaleResult, type CheckOutcome, type ExportOutcome } from '../compositor/client';
import { ComposeError, type SourcePayload } from '../compositor/protocol';
import type { LayerPixels } from '../engine/composite';
import { breakdownPixel, type PixelBreakdown } from '../engine/sample';
import { encodePng } from '../engine/png';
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
          const { decodePngInBrowser } = await import('../platform/browser');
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
      const { downloadBlob, bytesToBlob } = await import('../platform/browser');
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
  };
}

export type { LayerPixels };
