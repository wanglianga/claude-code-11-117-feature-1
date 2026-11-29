import { useEffect, useId, useState } from 'react';
import type { UseStudio } from '../state/useStudio';
import { bytesToDataUrl } from '../platform/browser';

export function ExportPanel({ studio }: { studio: UseStudio }) {
  const report = studio.exportReport;
  const [preview, setPreview] = useState<string | null>(null);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const testid = useId();

  useEffect(() => {
    if (!report) {
      setPreview(null);
      return;
    }
    setPreview(bytesToDataUrl(report.png));
    setDims({ w: report.width, h: report.height });
    void testid;
  }, [report, testid]);

  const check = report?.check;
  return (
    <section className="panel export-panel" aria-label="导出">
      <header className="panel-head">
        <h2>导出与校验</h2>
        <span className="muted">{studio.exporting ? '导出中…' : '冻结当下状态'}</span>
      </header>
      <p className="hint">
        导出会冻结点击时的层表与裁切窗口；随后的编辑留到下次导出。PNG 写出后立即读回，
        核对边缘、透明、重叠与逐字节一致。
      </p>
      <div className="panel-tools">
        <button
          className="primary"
          onClick={() => void studio.exportCurrent()}
          disabled={studio.exporting}
          data-testid="export-button"
        >
          {studio.exporting ? '导出中…' : '导出 PNG'}
        </button>
        <button onClick={() => void studio.runCheck()} disabled={studio.checking} data-testid="check-button">
          {studio.checking ? '自检中…' : '像素自检（参考实现对照）'}
        </button>
      </div>

      {studio.checkResult && (
        <div
          className={`check-box ${studio.checkResult.ok ? 'ok' : 'bad'}`}
          data-testid="check-result"
          data-ok={studio.checkResult.ok ? 'true' : 'false'}
        >
          <strong>{studio.checkResult.ok ? '自检通过' : '自检发现问题'}</strong>
          <span>
            {studio.checkResult.width}×{studio.checkResult.height} · {studio.checkResult.layerCount} 层 ·{' '}
            {studio.checkResult.checkedPixels} 像素 · {studio.checkResult.durationMs}ms
          </span>
          {studio.checkResult.issues.slice(0, 6).map((iss, i) => (
            <div key={i} className="issue">
              [{iss.kind}] {iss.message}
            </div>
          ))}
        </div>
      )}

      {report && (
        <div className="export-report" data-testid="export-report">
          <div className="export-head">
            <span>
              已冻结导出 <b>{report.width}×{report.height}</b>
            </span>
            <span className="muted" data-testid="export-filename">
              {report.fileName}
            </span>
          </div>
          <div className="export-grid">
            <figure>
              {preview ? (
                <img src={preview} alt="导出 PNG 预览" data-testid="export-preview" width={report.width} height={report.height} />
              ) : (
                <div className="thumb-empty" style={{ width: report.width, height: report.height }} />
              )}
              <figcaption>
                {dims ? `${dims.w}×${dims.h}` : ''} · {check?.pngBytes ?? 0} 字节
              </figcaption>
            </figure>
            <ul className="checklist" data-testid="export-checklist">
              <li className={check?.byteIdentical ? 'ok' : 'bad'}>
                PNG 读回逐字节一致：{check?.byteIdentical ? '是' : '否'}
              </li>
              <li className={check?.referenceMismatches === 0 ? 'ok' : 'bad'}>
                与参考实现差异像素：{check?.referenceMismatches ?? '—'}
                {check?.firstMismatch ? `（首个 (${check.firstMismatch.x},${check.firstMismatch.y})）` : ''}
              </li>
              <li>
                不透明 {check?.opaquePixels ?? 0} · 半透明 {check?.partialPixels ?? 0} · 透明{' '}
                {check?.transparentPixels ?? 0}
              </li>
              <li>
                边缘透明像素 {check?.edgeTransparentPixels ?? 0}
                {check?.fullyTransparent ? '（整幅全透明）' : ''}
              </li>
              <li>层重叠像素 {check?.overlapPixels ?? 0}</li>
              <li className="muted">耗时 {report.durationMs}ms</li>
            </ul>
          </div>
          <details>
            <summary>PNG 头部校验（前 4096 字节 base64，用于独立复核）</summary>
            <code className="mono small break">{report.base64.slice(0, 160)}…</code>
          </details>
        </div>
      )}
    </section>
  );
}
