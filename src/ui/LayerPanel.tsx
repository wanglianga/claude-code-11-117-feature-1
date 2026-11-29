import { useEffect, useRef } from 'react';
import type { UseStudio } from '../state/useStudio';
import type { Layer } from '../model/types';

function Thumb({ studio, srcId }: { studio: UseStudio; srcId: string }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    studio.drawSourceThumb(cv, srcId, 28);
  }, [studio, srcId]);
  return <canvas ref={ref} className="layer-thumb" aria-hidden="true" />;
}

function LayerRow({
  studio,
  layer,
  index,
}: {
  studio: UseStudio;
  layer: Layer;
  index: number;
}) {
  const selected = studio.doc.selectedId === layer.id;
  return (
    <li
      className={`layer-row ${selected ? 'selected' : ''} ${layer.visible ? '' : 'hidden'}`}
      data-testid={`layer-row-${layer.name}`}
      onClick={() => studio.selectLayer(layer.id)}
    >
      <button
        className={`eye ${layer.visible ? 'on' : 'off'}`}
        title={layer.visible ? '隐藏图层' : '显示图层'}
        aria-label={layer.visible ? `隐藏 ${layer.name}` : `显示 ${layer.name}`}
        data-testid={`layer-vis-${layer.name}`}
        onClick={(ev) => {
          ev.stopPropagation();
          studio.setLayerProps(layer.id, { visible: !layer.visible }, layer.visible ? '隐藏图层' : '显示图层');
        }}
      >
        {layer.visible ? '◉' : '○'}
      </button>
      <Thumb studio={studio} srcId={layer.srcId} />
      <div className="layer-info">
        <span className="layer-name" title={layer.name}>
          {layer.name}
        </span>
        <span className="layer-sub">
          {layer.imgW}×{layer.imgH} · ({layer.x},{layer.y}) · {layer.rotation}° ·{' '}
          {Math.round(layer.opacity * 100)}%
        </span>
      </div>
      <span className="layer-index" title="层序（0 为最底）">
        {index}
      </span>
    </li>
  );
}

export function LayerPanel({ studio }: { studio: UseStudio }) {
  const { doc } = studio;
  const selected = studio.selected;
  const rows = [...doc.layers].map((l, i) => ({ l, i })).reverse();
  return (
    <section className="panel layers-panel" aria-label="图层">
      <header className="panel-head">
        <h2>图层</h2>
        <span className="muted" data-testid="layer-count">
          {doc.layers.length} 层 · 顶层在上
        </span>
      </header>
      <ul className="layer-list" data-testid="layer-list">
        {rows.length === 0 && <li className="empty">暂无图层：导入 PNG 或生成小图</li>}
        {rows.map(({ l, i }) => (
          <LayerRow key={l.id} studio={studio} layer={l} index={i} />
        ))}
      </ul>
      <div className="panel-tools">
        <button disabled={!selected} onClick={() => selected && studio.reorder(selected.id, 1)} data-testid="layer-up">
          上移
        </button>
        <button disabled={!selected} onClick={() => selected && studio.reorder(selected.id, -1)} data-testid="layer-down">
          下移
        </button>
        <button disabled={!selected} onClick={() => selected && studio.toEdge(selected.id, 'top')} data-testid="layer-top">
          置顶
        </button>
        <button
          disabled={!selected}
          onClick={() => selected && studio.toEdge(selected.id, 'bottom')}
          data-testid="layer-bottom"
        >
          置底
        </button>
        <button
          className="danger"
          disabled={!selected}
          onClick={() => selected && studio.deleteLayer(selected.id)}
          data-testid="layer-delete"
        >
          删除
        </button>
      </div>
    </section>
  );
}
