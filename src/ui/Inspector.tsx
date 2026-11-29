import { useEffect, useRef, useState } from 'react';
import type { UseStudio } from '../state/useStudio';
import type { Rotation } from '../model/types';

export function Inspector({ studio }: { studio: UseStudio }) {
  const layer = studio.selected;
  const [opacityDraft, setOpacityDraft] = useState<number>(layer ? Math.round(layer.opacity * 100) : 100);
  const txOpen = useRef(false);
  useEffect(() => {
    setOpacityDraft(layer ? Math.round(layer.opacity * 100) : 100);
  }, [layer?.id, layer?.opacity]);

  if (!layer) {
    return (
      <section className="panel inspector" aria-label="属性">
        <header className="panel-head">
          <h2>属性</h2>
        </header>
        <p className="empty">在画布或图层列表中选择一层</p>
      </section>
    );
  }

  /**
   * 透明度提交：
   * - 拖动期间只更新草稿值并开一个事务；
   * - 松开/键盘调整时写入正式值，并以事务快照生成“一条”撤销历史。
   */
  const commitOpacity = (v: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(v)));
    setOpacityDraft(clamped);
    if (Math.abs(clamped / 100 - layer.opacity) > 1e-9) {
      studio.setLayerProps(layer.id, { opacity: clamped / 100 }, `透明度 ${clamped}%`);
    }
    if (txOpen.current) {
      txOpen.current = false;
      studio.endTransaction();
    }
  };

  return (
    <section className="panel inspector" aria-label="属性">
      <header className="panel-head">
        <h2>属性</h2>
        <span className="muted">{layer.name}</span>
      </header>
      <div className="field">
        <label>
          水平 X
          <input
            type="number"
            step={1}
            value={layer.x}
            data-testid="prop-x"
            onChange={(e) => {
              const v = Math.round(Number(e.target.value));
              if (Number.isFinite(v)) studio.setLayerProps(layer.id, { x: v }, '整数字段：X');
            }}
          />
        </label>
        <label>
          垂直 Y
          <input
            type="number"
            step={1}
            value={layer.y}
            data-testid="prop-y"
            onChange={(e) => {
              const v = Math.round(Number(e.target.value));
              if (Number.isFinite(v)) studio.setLayerProps(layer.id, { y: v }, '整数字段：Y');
            }}
          />
        </label>
      </div>
      <div className="field">
        <span className="label">旋转（绕左下角）</span>
        <div className="seg" role="group" aria-label="旋转">
          <button onClick={() => studio.rotateLayer(layer.id, -1)} data-testid="rotate-ccw">
            ↺ 90°
          </button>
          <span className="rot-value" data-testid="rotation-value">
            {layer.rotation}°
          </span>
          <button onClick={() => studio.rotateLayer(layer.id, 1)} data-testid="rotate-cw">
            ↻ 90°
          </button>
        </div>
        <div className="rot-presets">
          {([0, 90, 180, 270] as Rotation[]).map((r) => (
            <button
              key={r}
              className={layer.rotation === r ? 'on' : ''}
              onClick={() => studio.setLayerProps(layer.id, { rotation: r }, `设置旋转 ${r}°`)}
            >
              {r}°
            </button>
          ))}
        </div>
      </div>
      <div className="field">
        <span className="label">
          透明度 <b data-testid="opacity-value">{opacityDraft}%</b>
        </span>
        <input
          type="range"
          min={0}
          max={100}
          value={opacityDraft}
          data-testid="opacity-range"
          onChange={(e) => {
            if (!txOpen.current) {
              txOpen.current = true;
              studio.beginTransaction('透明度');
            }
            setOpacityDraft(Number(e.target.value));
          }}
          onPointerUp={(e) => commitOpacity(Number((e.target as HTMLInputElement).value))}
          onKeyUp={(e) => commitOpacity(Number((e.target as HTMLInputElement).value))}
          onBlur={(e) => commitOpacity(Number((e.target as HTMLInputElement).value))}
          onMouseUp={(e) => commitOpacity(Number((e.target as HTMLInputElement).value))}
        />
        <div className="quick-op">
          {[100, 75, 50, 25, 0].map((v) => (
            <button key={v} onClick={() => commitOpacity(v)}>
              {v}%
            </button>
          ))}
        </div>
      </div>
      <div className="field row">
        <label className="check">
          <input
            type="checkbox"
            checked={layer.visible}
            data-testid="prop-visible"
            onChange={(e) =>
              studio.setLayerProps(layer.id, { visible: e.target.checked }, e.target.checked ? '显示图层' : '隐藏图层')
            }
          />
          可见
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={layer.opacity > 0}
            disabled={layer.opacity === 0}
            onChange={(e) =>
              studio.setLayerProps(layer.id, { opacity: e.target.checked ? 1 : 0 }, e.target.checked ? '恢复不透明' : '完全透明')
            }
          />
          参与合成
        </label>
      </div>
      <div className="field">
        <span className="label">素材</span>
        <code className="mono">{layer.srcName}</code>
      </div>
    </section>
  );
}

export function CropPanel({ studio }: { studio: UseStudio }) {
  const { crop, canvasW, canvasH } = studio.doc;
  const isFull = crop.x === 0 && crop.y === 0 && crop.w === canvasW && crop.h === canvasH;
  return (
    <section className="panel crop-panel" aria-label="裁切">
      <header className="panel-head">
        <h2>裁切窗口</h2>
        <span className="muted">预览不改画布</span>
      </header>
      <div className="crop-readout" data-testid="crop-readout">
        <span>
          x {crop.x} · y {crop.y}
        </span>
        <span>
          {crop.w}×{crop.h}
        </span>
      </div>
      <div className="crop-fields">
        {(['x', 'y', 'w', 'h'] as const).map((k) => (
          <label key={k}>
            {k.toUpperCase()}
            <input
              type="number"
              step={1}
              min={0}
              value={crop[k]}
              onChange={(e) => {
                const v = Math.max(0, Math.round(Number(e.target.value)));
                if (!Number.isFinite(v)) return;
                const next = { ...crop, [k]: v };
                if (k === 'w' || k === 'h') next[k] = Math.max(1, v);
                studio.setPreviewCropRect(next);
              }}
            />
          </label>
        ))}
      </div>
      <p className="hint">
        裁切只是改变输出窗口；素材字节保留。点“应用裁切”才会删除窗口外像素（可撤销）。
      </p>
      <div className="panel-tools">
        <button onClick={studio.applyCrop} disabled={isFull} data-testid="crop-apply">
          应用裁切（删去窗口外像素）
        </button>
        <button onClick={studio.resetCrop} data-testid="crop-reset">
          还原整幅
        </button>
      </div>
    </section>
  );
}
