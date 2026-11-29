import { useEffect, useMemo, useRef } from 'react';
import type { UseStudio } from '../state/useStudio';
import { rotatedBox } from '../engine/composite';

interface PixelViewerProps {
  studio: UseStudio;
}

const SWATCH = 46;

function fmt(n: number, digits = 3): string {
  return n.toFixed(digits);
}

/**
 * 像素查看器：默认观测“半透明红层左缘”的一个像素——该处红层与蓝底重叠，
 * 版面同时给出每层的素材像素、有效 alpha、预乘颜色与累计结果。
 */
export function PixelViewer({ studio }: PixelViewerProps) {
  const { doc, stageBytes, probe } = studio;
  const swatchRef = useRef<HTMLCanvasElement | null>(null);

  // 默认观测点：顶层图层内部的一个重叠像素（避开左上 4x4 标记），
  // 这样移开/隐藏该层后，同一像素正好露出下面的内容。
  // 依赖层 ID 序列而非 visible/opacity：隐藏该层时观测点保持不变。
  const layerKey = doc.layers.map((l) => l.id).join('|');
  const defaultPoint = useMemo(() => {
    const top = [...doc.layers].reverse().find((l) => l.visible && l.opacity > 0);
    if (top) {
      const b = rotatedBox(top);
      if (b.w > 6 && b.h > 6) {
        return {
          x: Math.max(0, Math.min(doc.canvasW - 1, b.x + 6)),
          y: Math.max(0, Math.min(doc.canvasH - 1, b.y + 7)),
        };
      }
      if (b.w > 0 && b.h > 0) {
        return {
          x: Math.max(0, Math.min(doc.canvasW - 1, b.x + Math.floor(b.w / 2))),
          y: Math.max(0, Math.min(doc.canvasH - 1, b.y + Math.floor(b.h / 2))),
        };
      }
    }
    return { x: Math.floor(doc.canvasW / 2), y: Math.floor(doc.canvasH / 2) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layerKey, doc.canvasW, doc.canvasH]);

  const point = probe ?? defaultPoint;
  const breakdown = useMemo(
    () => studio.pixelAt(point.x, point.y),
    // pixelAt 为稳定回调；文档与观测点变化时刷新
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [doc, point.x, point.y],
  );

  // 叠加层这一行的分解（用于像素查看器对比“移开后露出”）
  const stageColor = useMemo(() => {
    if (!stageBytes || stageBytes.length !== doc.canvasW * doc.canvasH * 4) return null;
    const o = (point.y * doc.canvasW + point.x) * 4;
    return {
      r: stageBytes[o],
      g: stageBytes[o + 1],
      b: stageBytes[o + 2],
      a: stageBytes[o + 3],
    };
  }, [stageBytes, point.x, point.y, doc.canvasW]);

  useEffect(() => {
    const cv = swatchRef.current;
    if (!cv) return;
    cv.width = SWATCH;
    cv.height = SWATCH;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, SWATCH, SWATCH);
    if (stageBytes && stageBytes.length === doc.canvasW * doc.canvasH * 4) {
      const tmp = document.createElement('canvas');
      tmp.width = doc.canvasW;
      tmp.height = doc.canvasH;
      const tctx = tmp.getContext('2d');
      if (tctx) {
        tctx.putImageData(new ImageData(new Uint8ClampedArray(stageBytes), doc.canvasW, doc.canvasH), 0, 0);
        ctx.imageSmoothingEnabled = false;
        for (let sy = 0; sy < SWATCH; sy += 8) {
          for (let sx = 0; sx < SWATCH; sx += 8) {
            ctx.fillStyle = ((sx + sy) / 8) % 2 === 0 ? '#2a303c' : '#222732';
            ctx.fillRect(sx, sy, 8, 8);
          }
        }
        // 以观测点为中心放大 4 倍
        const half = SWATCH / 8;
        ctx.drawImage(
          tmp,
          point.x - half,
          point.y - half,
          half * 2,
          half * 2,
          0,
          0,
          SWATCH,
          SWATCH,
        );
        ctx.strokeStyle = 'rgba(255,255,255,0.9)';
        ctx.strokeRect(SWATCH / 2 - 4 + 0.5, SWATCH / 2 - 4 + 0.5, 8, 8);
      }
    }
  }, [stageBytes, point.x, point.y, doc.canvasW, doc.canvasH]);

  const rgbaCss = (r: number, g: number, b: number, a: number) =>
    `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;

  return (
    <section className="panel pixel-viewer" aria-label="像素查看器">
      <header className="panel-head">
        <h2>像素查看器</h2>
        <span className="muted" data-testid="probe-point">
          ({point.x}, {point.y})
        </span>
      </header>
      <div className="pv-top">
        <canvas ref={swatchRef} className="pv-swatch" width={SWATCH} height={SWATCH} aria-label="像素放大" />
        <div className="pv-final">
          <div className="pv-row">
            <span>输出</span>
            <span className="sw" style={{ background: stageColor ? rgbaCss(stageColor.r, stageColor.g, stageColor.b, stageColor.a) : 'transparent' }} />
            <code data-testid="pv-output">
              {stageColor ? `${stageColor.r}, ${stageColor.g}, ${stageColor.b}, ${stageColor.a}` : '—'}
            </code>
          </div>
          <div className="pv-row">
            <span>归一化</span>
            <code>
              {stageColor
                ? `${fmt(stageColor.r / 255)}, ${fmt(stageColor.g / 255)}, ${fmt(stageColor.b / 255)}, α ${fmt(stageColor.a / 255)}`
                : '—'}
            </code>
          </div>
          <button
            className="link"
            onClick={() => studio.setProbePixel(defaultPoint.x, defaultPoint.y)}
            title="回到红层左缘默认观测点"
          >
            回到默认观测点
          </button>
        </div>
      </div>
      <table className="pv-table" data-testid="pv-table">
        <thead>
          <tr>
            <th>层（底→顶）</th>
            <th>素材像素</th>
            <th>有效 α</th>
            <th>累计预乘 C′ / A′</th>
          </tr>
        </thead>
        <tbody>
          {(breakdown?.contributions ?? []).map((c) => {
            const outStr = c.out ? `${c.out.r},${c.out.g},${c.out.b},${c.out.a}` : '—';
            return (
              <tr key={c.layerId} className={!c.visible ? 'dim' : ''}>
                <td>
                  <span className="dot" style={{ background: c.rgba ? rgbaCss(c.rgba.r, c.rgba.g, c.rgba.b, c.rgba.a) : 'transparent' }} />
                  {c.name}
                  {!c.visible && <em>(隐藏)</em>}
                </td>
                <td className="mono">
                  {c.rgba
                    ? `${c.rgba.r},${c.rgba.g},${c.rgba.b},${c.rgba.a}${c.source ? ` @${c.source.x},${c.source.y}` : ''}`
                    : '不在覆盖范围'}
                </td>
                <td className="mono">{c.effAlpha ? fmt(c.effAlpha) : '0'}</td>
                <td className="mono">
                  {fmt(c.acc.cr)},{fmt(c.acc.cg)},{fmt(c.acc.cb)} / {fmt(c.acc.a)}
                  <br />
                  <span className="muted">→ {outStr}</span>
                </td>
              </tr>
            );
          })}
          {(!breakdown || breakdown.contributions.length === 0) && (
            <tr>
              <td colSpan={4} className="empty">
                暂无图层
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <p className="hint">
        颜色按编码空间归一化 RGB 与 alpha 计算：先出预乘 C′、A′，α≠0 时再还原 RGB，α=0 时 RGB 统一置零；
        字节 Math.round。移动鼠标可切换观测像素。
      </p>
      {breakdown && (
        <details>
          <summary>本像素逐层重算（与舞台输出交叉核对）</summary>
          <div className="mono small">
            {JSON.stringify(
              {
                point,
                final: breakdown.final,
                stage: stageColor,
                layers: breakdown.contributions.map((c) => ({
                  name: c.name,
                  effAlpha: +c.effAlpha.toFixed(6),
                  acc: {
                    cr: +c.acc.cr.toFixed(6),
                    cg: +c.acc.cg.toFixed(6),
                    cb: +c.acc.cb.toFixed(6),
                    a: +c.acc.a.toFixed(6),
                  },
                })),
              },
              null,
              2,
            )}
          </div>
        </details>
      )}
      {breakdown && stageColor && (
        <p className="pv-check">
          {breakdown.final.rgba.r === stageColor.r &&
          breakdown.final.rgba.g === stageColor.g &&
          breakdown.final.rgba.b === stageColor.b &&
          breakdown.final.rgba.a === stageColor.a ? (
            <span className="ok">本像素重算与舞台一致</span>
          ) : (
            <span className="bad">本像素重算与舞台不一致</span>
          )}
        </p>
      )}
    </section>
  );
}
