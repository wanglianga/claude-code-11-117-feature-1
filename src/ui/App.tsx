import { useEffect } from 'react';
import type { UseStudio } from '../state/useStudio';
import { Toolbar } from './Toolbar';
import { StageCanvas } from './Stage';
import { LayerPanel } from './LayerPanel';
import { Inspector, CropPanel } from './Inspector';
import { PixelViewer } from './PixelViewer';
import { ExportPanel } from './ExportPanel';
import { RegionPanel } from './RegionPanel';

interface AppProps {
  studio: UseStudio;
  zoom: number;
  setZoom: (z: number) => void;
}

export function App({ studio, zoom, setZoom }: AppProps) {
  const { status } = studio;

  // 键盘快捷键：撤销/重做/删除/方向键平移
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      if (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
      const meta = ev.metaKey || ev.ctrlKey;
      if (meta && ev.key.toLowerCase() === 'z') {
        ev.preventDefault();
        if (ev.shiftKey) studio.redo();
        else studio.undo();
        return;
      }
      if (meta && ev.key.toLowerCase() === 'y') {
        ev.preventDefault();
        studio.redo();
        return;
      }
      const sel = studio.selected;
      if (!sel) return;
      if (ev.key === 'Delete' || ev.key === 'Backspace') {
        ev.preventDefault();
        studio.deleteLayer(sel.id);
        return;
      }
      const step = ev.shiftKey ? 10 : 1;
      const map: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      };
      const d = map[ev.key];
      if (d) {
        ev.preventDefault();
        studio.nudgeLayer(sel.id, d[0], d[1]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [studio]);

  // 测试/自动化钩子：仅暴露只读状态与明确动作，便于 E2E 核对
  useEffect(() => {
    const api = {
      state: () => ({
        revision: studio.revision,
        canvasW: studio.doc.canvasW,
        canvasH: studio.doc.canvasH,
        crop: studio.doc.crop,
        selectedId: studio.doc.selectedId,
        layers: studio.doc.layers.map((l) => ({
          id: l.id,
          name: l.name,
          srcId: l.srcId,
          x: l.x,
          y: l.y,
          rotation: l.rotation,
          opacity: l.opacity,
          visible: l.visible,
        })),
        canUndo: studio.canUndo,
        canRedo: studio.canRedo,
        stageFresh: studio.stageFresh,
        stageStats: studio.stageStats,
        history: {
          past: studio.history.past.map((h) => h.label),
          future: studio.history.future.map((h) => h.label),
        },
      }),
      check: () => studio.runCheck(),
      export: () => studio.exportCurrent(),
      pixel: (x: number, y: number) => studio.pixelAt(x, y),
      ready: () => studio.ready,
      region: {
        mode: () => studio.regionMode,
        setMode: (m: 'multi' | 'fields') => studio.setRegionMode(m),
        active: () => studio.activeRegion,
        create: (sourceLayerId: string) => studio.createRegionDraft(sourceLayerId),
        remove: (id: string) => studio.removeRegionDraft(id),
        select: (id: string | null) => studio.selectRegionDraft(id),
        addSeed: (x: number, y: number, transparent: boolean) => studio.regionAddSeed(x, y, transparent),
        moveSeed: (seedId: number, x: number, y: number) => studio.regionMoveSeed(seedId, x, y),
        deleteSeed: (seedId: number) => studio.regionDeleteSeed(seedId),
        setSeedColor: (seedId: number, patch: unknown) =>
          studio.regionSetSeedColor(seedId, patch as Parameters<UseStudio['regionSetSeedColor']>[1]),
        addStroke: (points: unknown) => studio.regionAddStroke(points as Parameters<UseStudio['regionAddStroke']>[0]),
        deleteStroke: (strokeId: string) => studio.regionDeleteStroke(strokeId),
        clearStrokes: () => studio.regionClearStrokes(),
        setIntensity: (v: number) => studio.regionSetIntensity(v),
        setVisible: (v: boolean) => studio.regionSetVisible(v),
        confirm: () => studio.regionConfirm(),
        solution: (id?: string) => {
          const draftId = id ?? studio.activeRegion?.id;
          if (!draftId) return null;
          const sol = studio.regionSolution(draftId);
          if (!sol) return null;
          return {
            labels: Array.from(sol.labels),
            distances: Array.from(sol.distances),
            stats: sol.stats,
            structureSig: sol.structureSig,
          };
        },
        stats: (id?: string) => {
          const draftId = id ?? studio.activeRegion?.id;
          return draftId ? studio.regionStats(draftId) : null;
        },
        blocked: (id?: string) => {
          const draftId = id ?? studio.activeRegion?.id;
          return draftId ? Array.from(studio.regionBlocked(draftId)) : [];
        },
        labelAt: (x: number, y: number) =>
          studio.activeRegion ? studio.regionLabelAt(studio.activeRegion.id, x, y) : -1,
        distanceAt: (x: number, y: number) =>
          studio.activeRegion ? studio.regionDistanceAt(studio.activeRegion.id, x, y) : -1,
        crossCheck: () => studio.regionCrossCheck(),
        busy: () => studio.regionBusy,
        dropped: () => studio.regionDropped,
      },
      waitReady: () =>
        new Promise<void>((resolve) => {
          if (studio.ready) {
            resolve();
            return;
          }
          const tick = () => {
            if (studio.ready) resolve();
            else setTimeout(tick, 30);
          };
          setTimeout(tick, 30);
        }),
    };
    (window as unknown as { __pixelLab?: typeof api }).__pixelLab = api;
    return () => {
      delete (window as unknown as { __pixelLab?: typeof api }).__pixelLab;
    };
  }, [studio]);

  if (studio.bootError) {
    return (
      <div className="boot-error">
        <h1>启动失败</h1>
        <p>{studio.bootError}</p>
        <p className="muted">请确认浏览器支持 Worker 与 IndexedDB，并在 http(s) 下访问。</p>
      </div>
    );
  }

  return (
    <div className="app">
      <Toolbar studio={studio} />
      {!studio.ready ? (
        <div className="loading">
          <span className="spinner" />
          正在初始化本地素材库…
        </div>
      ) : (
        <main className="workspace">
          <div className="col main-col">
            <StageCanvas studio={studio} zoom={zoom} setZoom={setZoom} />
            <div className="main-lower">
              <CropPanel studio={studio} />
              <PixelViewer studio={studio} />
            </div>
          </div>
          <aside className="col side-col">
            <LayerPanel studio={studio} />
            <RegionPanel studio={studio} />
            <Inspector studio={studio} />
            <ExportPanel studio={studio} />
          </aside>
        </main>
      )}
      {status && (
        <div className={`toast ${status.tone}`} role="status" data-testid="status">
          <span>{status.text}</span>
          <button onClick={studio.dismissStatus} aria-label="关闭提示">
            ×
          </button>
        </div>
      )}
      <footer className="app-foot">
        <span>
          数据只存本机浏览器（IndexedDB）；导出与合成全部在前端完成，无上传、无账号。
        </span>
        <span className="muted">
          快捷键：Ctrl/Cmd+Z 撤销 · Shift 加按重做 · Delete 删层 · 方向键整数平移（Shift ×10）
        </span>
      </footer>
    </div>
  );
}
