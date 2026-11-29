import { useCallback, useEffect, useRef, useState } from 'react';
import type { DocState, Layer } from '../model/types';
import type { RegionPoint } from '../model/region';
import type { UseStudio } from '../state/useStudio';
import { rotatedBox } from '../engine/composite';
import { clampRect, isRectEmpty } from '../engine/geometry';
import {
  canvasInsideLayer,
  canvasToSourceLocal,
  sourceLocalToCanvas,
  sourcePixelToCanvas,
} from '../engine/region';

interface StageProps {
  studio: UseStudio;
  zoom: number;
  setZoom: (z: number) => void;
}

type StageTool = 'select' | 'crop' | 'seed' | 'seed-transparent' | 'isolate' | 'move-seed';

type DragState =
  | { kind: 'none' }
  | {
      kind: 'layer';
      id: string;
      startX: number;
      startY: number;
      originX: number;
      originY: number;
      moved: boolean;
    }
  | {
      kind: 'crop';
      startX: number;
      startY: number;
      base: DocState['crop'];
      moved: boolean;
    }
  | {
      kind: 'stroke';
      points: RegionPoint[];
    }
  | {
      kind: 'move-seed';
      seedId: number;
      moved: boolean;
    };

const MIN_ZOOM = 1;
const MAX_ZOOM = 24;

function layerAt(doc: DocState, x: number, y: number): Layer | null {
  for (let i = doc.layers.length - 1; i >= 0; i--) {
    const l = doc.layers[i];
    if (!l.visible || l.opacity <= 0) continue;
    const b = rotatedBox(l);
    if (x >= b.x && y >= b.y && x < b.x + b.w && y < b.y + b.h) return l;
  }
  return null;
}

export function StageCanvas({ studio, zoom, setZoom }: StageProps) {
  const { doc, stageBytes, stageFresh, revision, activeRegion } = studio;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const regionOverlayRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<DragState>({ kind: 'none' });
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [spacePan, setSpacePan] = useState(false);
  const panRef = useRef<{ px: number; py: number; sl: number; st: number } | null>(null);
  const [tool, setTool] = useState<StageTool>('select');
  const [outline, setOutline] = useState(true);
  /** 正在绘制但尚未提交的隔离笔迹（局部坐标），仅用于叠加层即时反馈 */
  const [liveStroke, setLiveStroke] = useState<RegionPoint[] | null>(null);

  const W = doc.canvasW;
  const H = doc.canvasH;
  const sourceLayer = activeRegion
    ? doc.layers.find((l) => l.id === activeRegion.sourceLayerId) ?? null
    : null;
  const isRegionTool = tool !== 'select' && tool !== 'crop';

  // 绘制像素：按整数倍放大，禁用平滑
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    cv.width = W;
    cv.height = H;
    cv.style.width = `${W * zoom}px`;
    cv.style.height = `${H * zoom}px`;
    ctx.imageSmoothingEnabled = false;
    // 画布尺寸切换（如应用裁切）后，旧尺寸的字节一律不画，等待新合成
    if (!stageBytes || stageBytes.length !== W * H * 4) {
      ctx.clearRect(0, 0, W, H);
      return;
    }
    const img = new ImageData(new Uint8ClampedArray(stageBytes), W, H);
    ctx.putImageData(img, 0, 0);
  }, [stageBytes, W, H, zoom]);

  // 区域稿预览叠加：标签色表渲染结果按源层当前变换上屏（不写入图层）
  const regionBytes = activeRegion ? studio.regionOverlay(activeRegion.id) : null;
  const regionSolution = activeRegion ? studio.regionSolution(activeRegion.id) : null;
  const blockedSet = activeRegion ? studio.regionBlocked(activeRegion.id) : new Set<number>();
  useEffect(() => {
    const cv = regionOverlayRef.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    cv.width = W * zoom;
    cv.height = H * zoom;
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.imageSmoothingEnabled = false;
    if (!activeRegion || !sourceLayer) return;

    // 1) 分区填色预览（画布尺寸字节，放大上屏）
    if (regionBytes && regionBytes.length === W * H * 4 && activeRegion.visible) {
      const tmp = document.createElement('canvas');
      tmp.width = W;
      tmp.height = H;
      tmp.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(regionBytes), W, H), 0, 0);
      ctx.drawImage(tmp, 0, 0, W, H, 0, 0, W * zoom, H * zoom);
    }

    // 2) 隔离像素：斜纹标记
    ctx.strokeStyle = 'rgba(255, 89, 116, 0.95)';
    ctx.lineWidth = 1;
    for (const idx of blockedSet) {
      const sx = idx % activeRegion.width;
      const sy = (idx - sx) / activeRegion.width;
      const c = sourcePixelToCanvas(sourceLayer, sx, sy);
      if (!c) continue;
      const px = c.u * zoom;
      const py = c.v * zoom;
      ctx.strokeRect(px + 0.5, py + 0.5, zoom - 1, zoom - 1);
      ctx.beginPath();
      ctx.moveTo(px + 2, py + zoom - 2);
      ctx.lineTo(px + zoom - 2, py + 2);
      ctx.stroke();
    }

    // 3) 已提交笔迹折线（局部坐标→画布）
    ctx.strokeStyle = 'rgba(255, 138, 158, 0.9)';
    ctx.lineWidth = Math.max(1, zoom * 0.12);
    for (const st of activeRegion.strokes) {
      drawLocalPolyline(ctx, sourceLayer, st.points, zoom);
    }
    // 正在拖出的笔迹
    if (liveStroke && liveStroke.length > 0) {
      ctx.strokeStyle = 'rgba(255, 209, 102, 0.95)';
      drawLocalPolyline(ctx, sourceLayer, liveStroke, zoom);
    }

    // 4) 种子：编号圆点；透明种子用空心描边
    for (const seed of activeRegion.seeds) {
      const c = sourcePixelToCanvas(sourceLayer, seed.x, seed.y);
      if (!c) continue;
      const cx = (c.u + 0.5) * zoom;
      const cy = (c.v + 0.5) * zoom;
      const r = Math.max(3, zoom * 0.42);
      const label = regionSolution?.labels[seed.y * activeRegion.width + seed.x] === seed.id;
      if (seed.transparent) {
        ctx.fillStyle = 'rgba(20, 24, 32, 0.85)';
        ctx.strokeStyle = '#9ad7ff';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        const col = seed.color;
        ctx.fillStyle = `rgba(${col.r},${col.g},${col.b},0.92)`;
        ctx.strokeStyle = '#10131a';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.fillStyle = '#fff';
      ctx.font = `${Math.max(8, Math.min(13, zoom))}px ui-monospace, monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(seed.id), cx, cy + 0.5);
      if (!label && regionSolution) {
        // 种子自身格被隔离或不可达时给一个警示小三角
        ctx.fillStyle = 'rgba(255,89,116,0.95)';
        ctx.beginPath();
        ctx.moveTo(cx + r, cy - r);
        ctx.lineTo(cx + r + 5, cy - r);
        ctx.lineTo(cx + r, cy - r + 5);
        ctx.closePath();
        ctx.fill();
      }
    }
  }, [
    activeRegion,
    sourceLayer,
    regionBytes,
    regionSolution,
    blockedSet,
    liveStroke,
    W,
    H,
    zoom,
    doc,
  ]);

  function drawLocalPolyline(
    ctx: CanvasRenderingContext2D,
    layer: Layer,
    points: RegionPoint[],
    z: number,
  ): void {
    if (points.length === 0) return;
    ctx.beginPath();
    points.forEach((p, i) => {
      const c = sourceLocalToCanvas(layer, p.x, p.y);
      const cx = (c.x + 0.5) * z;
      const cy = (c.y + 0.5) * z;
      if (i === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    });
    ctx.stroke();
  }

  // 叠加层：层边界、选择框、裁切窗口、指针高亮
  useEffect(() => {
    const cv = overlayRef.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    cv.width = W * zoom;
    cv.height = H * zoom;
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.imageSmoothingEnabled = false;

    if (outline) {
      ctx.lineWidth = 1;
      for (const l of doc.layers) {
        const b = rotatedBox(l);
        if (isRectEmpty(b)) continue;
        ctx.strokeStyle = l.id === doc.selectedId ? 'rgba(255,209,102,0.95)' : 'rgba(150,190,255,0.35)';
        ctx.setLineDash(l.id === doc.selectedId ? [4, 3] : [2, 4]);
        ctx.strokeRect(b.x * zoom + 0.5, b.y * zoom + 0.5, b.w * zoom - 1, b.h * zoom - 1);
      }
      ctx.setLineDash([]);
    }

    // 分析图包围盒高亮
    if (activeRegion && sourceLayer) {
      const b = rotatedBox(sourceLayer);
      ctx.strokeStyle = 'rgba(120, 230, 255, 0.9)';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([6, 3]);
      ctx.strokeRect(b.x * zoom + 0.5, b.y * zoom + 0.5, b.w * zoom - 1, b.h * zoom - 1);
      ctx.setLineDash([]);
    }

    if (doc.crop.x !== 0 || doc.crop.y !== 0 || doc.crop.w !== W || doc.crop.h !== H) {
      const c = doc.crop;
      ctx.fillStyle = 'rgba(4, 8, 16, 0.55)';
      ctx.fillRect(0, 0, cv.width, c.y * zoom);
      ctx.fillRect(0, (c.y + c.h) * zoom, cv.width, cv.height - (c.y + c.h) * zoom);
      ctx.fillRect(0, c.y * zoom, c.x * zoom, c.h * zoom);
      ctx.fillRect((c.x + c.w) * zoom, c.y * zoom, cv.width - (c.x + c.w) * zoom, c.h * zoom);
      ctx.strokeStyle = 'rgba(120,230,255,0.95)';
      ctx.lineWidth = 0.75;
      ctx.strokeRect(c.x * zoom + 0.5, c.y * zoom + 0.5, c.w * zoom - 1, c.h * zoom - 1);
      ctx.beginPath();
      ctx.moveTo(c.x * zoom - 6, c.y * zoom + 0.5);
      ctx.lineTo(c.x * zoom + 6, c.y * zoom + 0.5);
      ctx.moveTo(c.x * zoom + 0.5, c.y * zoom - 6);
      ctx.lineTo(c.x * zoom + 0.5, c.y * zoom + 6);
      ctx.strokeStyle = 'rgba(120,230,255,0.95)';
      ctx.stroke();
    }

    if (cursor) {
      const px = Math.floor(cursor.x) * zoom;
      const py = Math.floor(cursor.y) * zoom;
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1;
      ctx.strokeRect(px + 0.5, py + 0.5, zoom - 1, zoom - 1);
    }
  }, [doc, zoom, W, H, cursor, outline, activeRegion, sourceLayer]);

  const toCanvas = useCallback(
    (clientX: number, clientY: number) => {
      const cv = canvasRef.current;
      if (!cv) return { x: 0, y: 0 };
      const r = cv.getBoundingClientRect();
      return {
        x: (clientX - r.left) / zoom,
        y: (clientY - r.top) / zoom,
      };
    },
    [zoom],
  );

  /** 画布坐标 → 分析图局部坐标；区域稿工具下无效位置返回 null */
  const toLocal = useCallback(
    (cx: number, cy: number): RegionPoint | null => {
      if (!activeRegion || !sourceLayer) return null;
      const local = canvasToSourceLocal(sourceLayer, cx, cy);
      if (!local) return null;
      return {
        x: Math.max(-0.5, Math.min(activeRegion.width - 0.5, local.x)),
        y: Math.max(-0.5, Math.min(activeRegion.height - 0.5, local.y)),
      };
    },
    [activeRegion, sourceLayer],
  );

  const onPointerDown = useCallback(
    (ev: React.PointerEvent) => {
      const cv = canvasRef.current;
      if (!cv) return;
      const { x, y } = toCanvas(ev.clientX, ev.clientY);
      if (spacePan || ev.button === 1) {
        const wrap = wrapRef.current;
        if (!wrap) return;
        panRef.current = { px: ev.clientX, py: ev.clientY, sl: wrap.scrollLeft, st: wrap.scrollTop };
        cv.setPointerCapture(ev.pointerId);
        return;
      }
      if (ev.button !== 0) return;
      cv.setPointerCapture(ev.pointerId);
      const px = Math.floor(x);
      const py = Math.floor(y);

      // 区域稿工具
      if (isRegionTool) {
        if (!activeRegion || !sourceLayer) {
          studio.dismissStatus();
          return;
        }
        const local = toLocal(x, y);
        if (!local) return;
        if (tool === 'seed' || tool === 'seed-transparent') {
          const gx = Math.round(local.x);
          const gy = Math.round(local.y);
          studio.regionAddSeed(gx, gy, tool === 'seed-transparent');
          return;
        }
        if (tool === 'isolate') {
          dragRef.current = { kind: 'stroke', points: [local] };
          setLiveStroke([local]);
          return;
        }
        if (tool === 'move-seed') {
          const gx = Math.round(local.x);
          const gy = Math.round(local.y);
          const hit = activeRegion.seeds.find((s) => s.x === gx && s.y === gy);
          if (hit) {
            dragRef.current = { kind: 'move-seed', seedId: hit.id, moved: false };
          }
          return;
        }
      }

      if (tool === 'crop') {
        dragRef.current = {
          kind: 'crop',
          startX: px,
          startY: py,
          base: { ...doc.crop },
          moved: false,
        };
        studio.setPreviewCropRect({ x: px, y: py, w: 1, h: 1 });
        return;
      }
      const hit = layerAt(doc, px, py);
      if (hit) {
        studio.selectLayer(hit.id);
        dragRef.current = {
          kind: 'layer',
          id: hit.id,
          startX: px,
          startY: py,
          originX: hit.x,
          originY: hit.y,
          moved: false,
        };
      } else {
        studio.selectLayer(null);
      }
    },
    [doc, studio, toCanvas, toLocal, tool, spacePan, isRegionTool, activeRegion, sourceLayer],
  );

  const onPointerMove = useCallback(
    (ev: React.PointerEvent) => {
      const cv = canvasRef.current;
      if (!cv) return;
      if (panRef.current) {
        const wrap = wrapRef.current;
        if (wrap) {
          wrap.scrollLeft = panRef.current.sl - (ev.clientX - panRef.current.px);
          wrap.scrollTop = panRef.current.st - (ev.clientY - panRef.current.py);
        }
        return;
      }
      const { x, y } = toCanvas(ev.clientX, ev.clientY);
      const px = Math.floor(x);
      const py = Math.floor(y);
      if (px >= 0 && py >= 0 && px < W && py < H) setCursor({ x, y });
      else setCursor(null);

      const d = dragRef.current;
      if (d.kind === 'layer') {
        if (!d.moved) {
          if (px === d.startX && py === d.startY) return;
          studio.beginTransaction('移动图层');
          d.moved = true;
        }
        studio.moveLayerTo(d.id, d.originX + (px - d.startX), d.originY + (py - d.startY));
      } else if (d.kind === 'crop') {
        d.moved = true;
        const x0 = Math.min(d.startX, px);
        const y0 = Math.min(d.startY, py);
        const x1 = Math.max(d.startX, px) + 1;
        const y1 = Math.max(d.startY, py) + 1;
        studio.setPreviewCropRect(clampRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, W, H));
      } else if (d.kind === 'stroke') {
        const local = toLocal(x, y);
        if (!local) return;
        const last = d.points[d.points.length - 1];
        // 仅在局部坐标发生实质变化时追加点，避免零长段
        if (!last || Math.abs(last.x - local.x) > 1e-6 || Math.abs(last.y - local.y) > 1e-6) {
          d.points.push(local);
          setLiveStroke([...d.points]);
        }
      } else if (d.kind === 'move-seed') {
        const local = toLocal(x, y);
        if (!local) return;
        const gx = Math.round(local.x);
        const gy = Math.round(local.y);
        const cur = activeRegion?.seeds.find((s) => s.id === d.seedId);
        if (cur && (cur.x !== gx || cur.y !== gy)) {
          if (!d.moved) d.moved = true;
          studio.regionMoveSeed(d.seedId, gx, gy);
        }
      }
    },
    [studio, toCanvas, toLocal, W, H, activeRegion],
  );

  const finishDrag = useCallback(() => {
    const d = dragRef.current;
    dragRef.current = { kind: 'none' };
    panRef.current = null;
    if (d.kind === 'layer' && d.moved) studio.endTransaction();
    if (d.kind === 'stroke' && d.points.length > 0) {
      studio.regionAddStroke(d.points);
      setLiveStroke(null);
    }
  }, [studio]);

  const onPointerUp = useCallback(
    (ev: React.PointerEvent) => {
      const cv = canvasRef.current;
      if (cv && cv.hasPointerCapture(ev.pointerId)) cv.releasePointerCapture(ev.pointerId);
      finishDrag();
    },
    [finishDrag],
  );

  const onDoubleClick = useCallback(
    (ev: React.MouseEvent) => {
      if (isRegionTool) return;
      const { x, y } = toCanvas(ev.clientX, ev.clientY);
      const hit = layerAt(doc, Math.floor(x), Math.floor(y));
      if (hit) studio.rotateLayer(hit.id, 1);
    },
    [doc, studio, toCanvas, isRegionTool],
  );

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.code === 'Space' && !spacePan) {
        const t = ev.target as HTMLElement | null;
        if (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
        setSpacePan(true);
      }
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.code === 'Space') setSpacePan(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [spacePan]);

  const cursorPixel = cursor
    ? {
        x: Math.max(0, Math.min(W - 1, Math.floor(cursor.x))),
        y: Math.max(0, Math.min(H - 1, Math.floor(cursor.y))),
      }
    : null;

  const localCursor = useCallback((): { x: number; y: number } | null => {
    if (!cursor || !activeRegion || !sourceLayer) return null;
    const local = canvasToSourceLocal(sourceLayer, cursor.x, cursor.y);
    if (!local) return null;
    return { x: Math.round(local.x), y: Math.round(local.y) };
  }, [cursor, activeRegion, sourceLayer]);

  const onCursorPixel = useCallback(
    (x: number, y: number) => {
      studio.setProbePixel(x, y);
    },
    [studio],
  );

  useEffect(() => {
    if (cursorPixel) onCursorPixel(cursorPixel.x, cursorPixel.y);
  }, [cursorPixel?.x, cursorPixel?.y, onCursorPixel]);

  const toolButton = (t: StageTool, id: string, label: string, title: string) => (
    <button
      className={tool === t ? 'on' : ''}
      onClick={() => setTool(t)}
      data-testid={id}
      title={title}
    >
      {label}
    </button>
  );

  const localAtCursor = localCursor();

  return (
    <section className="stage-panel" aria-label="画布">
      <div className="stage-toolbar">
        <div className="seg" role="group" aria-label="工具">
          {toolButton('select', 'tool-select', '选择', '选择 / 拖动图层')}
          {toolButton('crop', 'tool-crop', '裁切', '拖出裁切窗口（预览，不删源像素）')}
          <span className="seg-divider" aria-hidden="true" />
          {toolButton('seed', 'tool-region-seed', '填色种子', '在像素格放置填色种子')}
          {toolButton('seed-transparent', 'tool-region-seed-t', '透明种子', '放置保留透明种子（同样参与竞争）')}
          {toolButton('move-seed', 'tool-region-move', '移动种子', '拖动种子到其它像素格')}
          {toolButton('isolate', 'tool-region-isolate', '隔离笔', '补画禁止经过的像素（跨格线段双侧阻断）')}
        </div>
        <label className="check">
          <input type="checkbox" checked={outline} onChange={(e) => setOutline(e.target.checked)} />
          层边界
        </label>
        <div className="zoom">
          <button onClick={() => setZoom(Math.max(MIN_ZOOM, zoom - 1))} title="缩小">−</button>
          <span data-testid="zoom-label">{zoom}×</span>
          <button onClick={() => setZoom(Math.min(MAX_ZOOM, zoom + 1))} title="放大">＋</button>
        </div>
        <div className="stage-meta">
          <span>
            画布 {W}×{H}
          </span>
          <span className={stageFresh ? 'fresh' : 'stale'} data-testid="stage-fresh">
            {stageFresh ? '已呈现' : '合成中'} · r{revision}
          </span>
          <span>
            {studio.stageStats.mode === '-' ? '—' : studio.stageStats.mode === 'full' ? '整布' : '增量'} ·{' '}
            {studio.stageStats.tiles} 块 · {studio.stageStats.durationMs}ms
          </span>
          {studio.stageStats.lastDropped > 0 && (
            <span className="muted" title="晚到旧结果被丢弃的次数">
              丢弃旧结果 {studio.stageStats.lastDropped}
            </span>
          )}
        </div>
      </div>
      {isRegionTool && (
        <div className="region-hint" data-testid="region-hint">
          {activeRegion ? (
            <span>
              区域稿工具作用于「{activeRegion.name}」
              {localAtCursor && canvasInsideLayer(sourceLayer!, cursor!.x, cursor!.y)
                ? ` · 局部像素 (${localAtCursor.x}, ${localAtCursor.y})`
                : ' · 移入分析图区域'}
              {studio.regionBusy ? ' · 分区计算中…' : ''}
            </span>
          ) : (
            <span className="warn">尚未选择区域稿：先在右侧面板选择一层作为分析图新建稿</span>
          )}
        </div>
      )}
      <div
        className={`stage-scroll ${spacePan ? 'panning' : ''}`}
        ref={wrapRef}
        data-testid="stage-scroll"
      >
        <div className="stage-grid">
          <canvas ref={regionOverlayRef} className="stage-overlay region-overlay" />
          <canvas ref={overlayRef} className="stage-overlay" />
          <canvas
            ref={canvasRef}
            className="stage-canvas"
            data-testid="stage"
            data-revision={revision}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onPointerLeave={() => setCursor(null)}
            onDoubleClick={onDoubleClick}
            style={{ cursor: spacePan ? 'grab' : tool === 'crop' || isRegionTool ? 'crosshair' : 'default' }}
          />
        </div>
      </div>
      <div className="stage-foot">
        <span data-testid="cursor-pos">
          {cursorPixel ? `(${cursorPixel.x}, ${cursorPixel.y})` : '移入画布查看像素'}
          {localAtCursor && activeRegion ? ` · 稿内 (${localAtCursor.x}, ${localAtCursor.y})` : ''}
        </span>
        <span className="muted">
          空格+拖动平移 · 双击图层顺时针旋转 · 种子落在整数像素格中心，隔离笔按闭方格相交阻断
        </span>
      </div>
    </section>
  );
}
