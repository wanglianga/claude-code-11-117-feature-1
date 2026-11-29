import { useMemo } from 'react';
import type { UseStudio } from '../state/useStudio';
import type { RegionRgba } from '../model/region';
import { draftColorSig, draftStructureSig, getDraft, isConfirmStale } from '../state/region';

function rgbaToHex(c: RegionRgba): string {
  const h = (v: number) => v.toString(16).padStart(2, '0');
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}

function hexToRgba(hex: string, a: number): RegionRgba {
  const n = hex.replace('#', '');
  return {
    r: parseInt(n.slice(0, 2), 16),
    g: parseInt(n.slice(2, 4), 16),
    b: parseInt(n.slice(4, 6), 16),
    a,
  };
}

/**
 * 区域稿面板：选分析图、管理种子/隔离笔迹、切换 multi/fields、
 * 查看距离存量与松弛统计、调强度并确认生成结果层。
 */
export function RegionPanel({ studio }: { studio: UseStudio }) {
  const { doc, activeRegion } = studio;
  const stats = activeRegion ? studio.regionStats(activeRegion.id) : null;
  const sol = activeRegion ? studio.regionSolution(activeRegion.id) : null;
  const blocked = useMemo(
    () => (activeRegion ? studio.regionBlocked(activeRegion.id) : new Set<number>()),
    [studio, activeRegion, doc],
  );

  const sourceLayers = doc.layers.filter((l) => !l.regionDraftId);

  return (
    <section className="panel region-panel" aria-label="区域稿">
      <header className="panel-head">
        <h2>多种子区域稿</h2>
        <span className="muted">{doc.regionDrafts.length} 个稿</span>
      </header>

      <div className="field">
        <span className="label">选择一层作为分析图新建稿（源图保持不动）</span>
        <div className="region-create">
          <select
            data-testid="region-source-select"
            defaultValue=""
            onChange={(e) => {
              const id = e.target.value;
              if (id) studio.createRegionDraft(id);
              e.target.value = '';
            }}
          >
            <option value="">— 选择分析图层 —</option>
            {sourceLayers.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}（{l.imgW}×{l.imgH}）
              </option>
            ))}
          </select>
        </div>
      </div>

      {doc.regionDrafts.length > 0 && (
        <div className="field">
          <span className="label">已有区域稿</span>
          <div className="region-draft-list" data-testid="region-draft-list">
            {doc.regionDrafts.map((d) => (
              <div
                key={d.id}
                className={`region-draft-row ${doc.activeRegionId === d.id ? 'on' : ''}`}
                data-testid={`region-draft-${d.id}`}
              >
                <button
                  className="link"
                  onClick={() => studio.selectRegionDraft(doc.activeRegionId === d.id ? null : d.id)}
                  title={d.name}
                >
                  {d.name}
                </button>
                <span className="muted">{d.seeds.length} 种子 · {d.strokes.length} 笔迹</span>
                <button
                  className="danger ghost small"
                  onClick={() => studio.removeRegionDraft(d.id)}
                  data-testid={`region-delete-${d.id}`}
                >
                  删稿
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeRegion && (
        <>
          <div className="field">
            <span className="label">求解实现（两路标签/距离必须一致）</span>
            <div className="seg" role="group" aria-label="区域求解实现">
              <button
                className={studio.regionMode === 'multi' ? 'on' : ''}
                onClick={() => studio.setRegionMode('multi')}
                data-testid="region-mode-multi"
              >
                多源最短路 multi
              </button>
              <button
                className={studio.regionMode === 'fields' ? 'on' : ''}
                onClick={() => studio.setRegionMode('fields')}
                data-testid="region-mode-fields"
              >
                每种子距离场 fields
              </button>
            </div>
            <div className="region-stats mono small" data-testid="region-stats">
              {studio.regionBusy ? (
                <span className="muted">分区计算中…</span>
              ) : sol ? (
                <>
                  <span>
                    可达 {sol.stats.reached ?? stats?.reached ?? 0} · 不可达{' '}
                    {sol.stats.unreached ?? stats?.unreached ?? 0}
                  </span>
                  <span>
                    距离存量 {stats?.distanceStorage ?? '—'} · 松弛 {stats?.relaxations ?? '—'} · 检查边{' '}
                    {stats?.edgesExamined ?? '—'}
                  </span>
                  {'recomputedFields' in (stats ?? {}) && (
                    <span>本场重算场数 {(stats as { recomputedFields?: number }).recomputedFields}</span>
                  )}
                  <span>耗时 {stats?.durationMs ?? 0}ms</span>
                </>
              ) : (
                <span className="muted">放置种子后开始分区</span>
              )}
              {studio.regionDropped > 0 && (
                <span className="warn" title="晚到的旧分区结果被丢弃次数">
                  丢弃旧分区 {studio.regionDropped}
                </span>
              )}
            </div>
            <button
              className="ghost small"
              onClick={() => {
                const r = studio.regionCrossCheck();
                window.alert(r.ok ? `双路一致：${r.detail}` : `不一致：${r.detail}`);
              }}
              data-testid="region-crosscheck"
            >
              双路对照校验
            </button>
          </div>

          <div className="field">
            <span className="label">种子（编号唯一，同像素不可重复，不可落在隔离像素）</span>
            <table className="region-seed-table" data-testid="region-seed-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>位置</th>
                  <th>类型</th>
                  <th>颜色</th>
                  <th>α</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {activeRegion.seeds.map((s) => (
                  <tr key={s.id} data-testid={`region-seed-${s.id}`}>
                    <td className="mono">{s.id}</td>
                    <td className="mono">
                      ({s.x},{s.y})
                    </td>
                    <td>
                      <label className="check">
                        <input
                          type="checkbox"
                          checked={s.transparent}
                          onChange={(e) =>
                            studio.regionSetSeedColor(s.id, { transparent: e.target.checked })
                          }
                          data-testid={`region-seed-transparent-${s.id}`}
                        />
                        保留透明
                      </label>
                    </td>
                    <td>
                      <input
                        type="color"
                        value={rgbaToHex(s.color)}
                        disabled={s.transparent}
                        onChange={(e) =>
                          studio.regionSetSeedColor(s.id, {
                            color: hexToRgba(e.target.value, s.color.a),
                          })
                        }
                        data-testid={`region-seed-color-${s.id}`}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        max={255}
                        value={s.color.a}
                        disabled={s.transparent}
                        onChange={(e) => {
                          const a = Math.max(0, Math.min(255, Math.round(Number(e.target.value))));
                          if (Number.isFinite(a))
                            studio.regionSetSeedColor(s.id, { color: { ...s.color, a } });
                        }}
                        className="region-alpha-input"
                        data-testid={`region-seed-alpha-${s.id}`}
                      />
                    </td>
                    <td>
                      <button
                        className="danger ghost small"
                        onClick={() => studio.regionDeleteSeed(s.id)}
                        data-testid={`region-seed-delete-${s.id}`}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
                {activeRegion.seeds.length === 0 && (
                  <tr>
                    <td colSpan={6} className="empty">
                      用舞台上的种子工具在像素格中放置
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="field">
            <span className="label">隔离笔迹（阻断所有闭方格与线段相交的像素，格边双侧阻断）</span>
            <ul className="region-stroke-list" data-testid="region-stroke-list">
              {activeRegion.strokes.map((st) => (
                <li key={st.id} data-testid={`region-stroke-${st.id}`}>
                  <code className="mono small">
                    {st.id} · {st.points.length} 点
                  </code>
                  <button
                    className="danger ghost small"
                    onClick={() => studio.regionDeleteStroke(st.id)}
                    data-testid={`region-stroke-delete-${st.id}`}
                  >
                    删除
                  </button>
                </li>
              ))}
              {activeRegion.strokes.length === 0 && <li className="empty">暂无笔迹</li>}
            </ul>
            <button
              className="ghost small"
              onClick={studio.regionClearStrokes}
              disabled={activeRegion.strokes.length === 0}
              data-testid="region-clear-strokes"
            >
              清空全部笔迹
            </button>
            <p className="hint">当前隔离像素数：{blocked.size}</p>
          </div>

          <div className="field">
            <span className="label">
              输出强度 <b data-testid="region-intensity-value">{Math.round(activeRegion.intensity * 100)}%</b>
              （只改填色，不重求标签）
            </span>
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(activeRegion.intensity * 100)}
              data-testid="region-intensity"
              onPointerDown={() => studio.beginTransaction('调整区域强度')}
              onChange={(e) => studio.regionSetIntensity(Number(e.target.value) / 100)}
              onPointerUp={() => studio.endTransaction()}
              onMouseUp={() => studio.endTransaction()}
              onKeyUp={() => studio.endTransaction()}
              onBlur={() => studio.endTransaction()}
            />
            <label className="check">
              <input
                type="checkbox"
                checked={activeRegion.visible}
                onChange={(e) => studio.regionSetVisible(e.target.checked)}
                data-testid="region-visible"
              />
              显示区域稿预览
            </label>
          </div>

          <div className="field">
            <button
              className="primary"
              onClick={() => void studio.regionConfirm()}
              disabled={!sol || activeRegion.seeds.length === 0}
              data-testid="region-confirm"
            >
              {activeRegion.resultLayerId ? '重新确认（替换结果层）' : '确认生成结果层'}
            </button>
            {activeRegion.confirm && (
              <div className="region-confirm-state" data-testid="region-confirm-state">
                {isConfirmStale(doc, activeRegion) ? (
                  <span className="warn">
                    源变换/结构/色表已变化，结果层是旧映射，需重新确认
                    <code className="mono small">
                      {getDraft(doc, activeRegion.id)
                        ? ` 结构${draftStructureSig(activeRegion) === activeRegion.confirm.structureSig ? '' : '(结构过期)'} 色表${
                            draftColorSig(activeRegion) === activeRegion.confirm.colorSig ? '' : '(色表过期)'
                          }`
                        : ''}
                    </code>
                  </span>
                ) : (
                  <span className="ok">结果层与当前源层平移/旋转及标签一致</span>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
