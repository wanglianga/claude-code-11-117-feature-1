import { useRef, useState } from 'react';
import type { UseStudio } from '../state/useStudio';

export function Toolbar({ studio }: { studio: UseStudio }) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [seed, setSeed] = useState('7');

  const onFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    void studio.importFiles(files);
  };

  return (
    <header className="app-bar">
      <div className="brand">
        <span className="logo" aria-hidden="true" />
        <div>
          <h1>Pixel Lab</h1>
          <p>像素层叠修图台 · 全本地</p>
        </div>
      </div>
      <div className="bar-actions">
        <div
          className={`drop ${dragOver ? 'over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            onFiles(e.dataTransfer.files);
          }}
        >
          <button onClick={() => fileRef.current?.click()} data-testid="import-button">
            导入 PNG
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,.png"
            multiple
            hidden
            data-testid="file-input"
            onChange={(e) => {
              onFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <span className="muted">或拖入</span>
        </div>
        <div className="gen">
          <label className="seed">
            seed
            <input
              value={seed}
              onChange={(e) => setSeed(e.target.value.replace(/[^0-9]/g, '').slice(0, 8))}
              data-testid="seed-input"
              aria-label="生成图层 seed"
            />
          </label>
          <button
            onClick={() => void studio.addGeneratedLayer(seed ? Number(seed) : undefined)}
            data-testid="generate-button"
          >
            生成 RGBA 小图
          </button>
        </div>
        <div className="history">
          <button onClick={studio.undo} disabled={!studio.canUndo} data-testid="undo-button" title="Ctrl/Cmd+Z">
            ↶ 撤销
          </button>
          <button onClick={studio.redo} disabled={!studio.canRedo} data-testid="redo-button" title="Ctrl/Cmd+Shift+Z">
            ↷ 重做
          </button>
          <span className="muted" data-testid="history-count">
            {studio.history.past.length}/{studio.history.future.length}
          </span>
        </div>
        <div className="project">
          <button onClick={() => void studio.loadDemo()} data-testid="demo-button">
            示例工程
          </button>
          <button onClick={() => void studio.newDocument()} data-testid="new-doc-button">
            新建空文档
          </button>
          <button onClick={() => void studio.saveProject()} data-testid="save-project">
            保存工程
          </button>
          <button onClick={() => void studio.restoreProject()} data-testid="restore-project">
            恢复工程
          </button>
          <button
            className="danger ghost"
            onClick={() => {
              if (window.confirm('清空本机 IndexedDB 中的素材与工程？此操作不可撤销。')) {
                void studio.clearEverything();
              }
            }}
            data-testid="clear-button"
          >
            清空本地
          </button>
        </div>
      </div>
    </header>
  );
}
