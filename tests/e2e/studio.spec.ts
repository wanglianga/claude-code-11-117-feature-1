import { expect, test, type Page } from '@playwright/test';

/**
 * 端到端验收：真实 Chromium 中的 Canvas、Worker、IndexedDB 与下载。
 * 所有断言都基于页面对外暴露的只读钩子 window.__pixelLab（仅用于核对，不参与业务逻辑）。
 */

interface StateLayer {
  id: string;
  name: string;
  srcId: string;
  x: number;
  y: number;
  rotation: number;
  opacity: number;
  visible: boolean;
}

interface PixelLabState {
  revision: number;
  canvasW: number;
  canvasH: number;
  crop: { x: number; y: number; w: number; h: number; confirmed: boolean };
  selectedId: string | null;
  layers: StateLayer[];
  canUndo: boolean;
  canRedo: boolean;
  stageFresh: boolean;
  stageStats: { mode: string; tiles: number; revision: number };
  history: { past: string[]; future: string[] };
}

declare global {
  interface Window {
    __pixelLab: {
      state(): PixelLabState;
      check(): Promise<void>;
      export(): Promise<void>;
      pixel(x: number, y: number): unknown;
      ready(): boolean;
      waitReady(): Promise<void>;
    };
  }
}

async function state(page: Page): Promise<PixelLabState> {
  return page.evaluate(() => window.__pixelLab.state());
}

async function waitFresh(page: Page, revision?: number): Promise<PixelLabState> {
  return page.waitForFunction(
    (rev) => {
      const hook = window.__pixelLab;
      if (!hook || !hook.ready()) return false;
      const s = hook.state();
      if (!s.stageFresh) return false;
      if (typeof rev === 'number' && s.revision < rev) return false;
      return s;
    },
    revision,
    { timeout: 20_000 },
  ).then((h) => h.jsonValue() as Promise<PixelLabState>);
}

async function boot(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(
    () => {
      const hook = window.__pixelLab;
      return Boolean(hook && hook.ready());
    },
    null,
    { timeout: 20_000 },
  );
}

async function canvasPixel(page: Page, x: number, y: number): Promise<number[]> {
  return page.evaluate(
    ([px, py]) => {
      const cv = document.querySelector<HTMLCanvasElement>('canvas.stage-canvas');
      if (!cv) throw new Error('没有舞台画布');
      const ctx = cv.getContext('2d')!;
      return Array.from(ctx.getImageData(px, py, 1, 1).data);
    },
    [x, y],
  );
}

async function stagePoint(page: Page, x: number, y: number): Promise<{ x: number; y: number }> {
  // 把画布像素坐标换算成页面坐标（使用 getBoundingClientRect + 缩放比）
  return page.evaluate(
    ([px, py]) => {
      const cv = document.querySelector<HTMLCanvasElement>('canvas.stage-canvas');
      if (!cv) throw new Error('没有舞台画布');
      const r = cv.getBoundingClientRect();
      const zoom = r.width / cv.width;
      return { x: r.left + (px + 0.5) * zoom, y: r.top + (py + 0.5) * zoom };
    },
    [x, y],
  );
}

async function dragByPixels(page: Page, fromX: number, fromY: number, dx: number, dy: number): Promise<void> {
  const start = await stagePoint(page, fromX, fromY);
  const zoom = await page.evaluate(() => {
    const cv = document.querySelector<HTMLCanvasElement>('canvas.stage-canvas')!;
    return cv.getBoundingClientRect().width / cv.width;
  });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  // 分几步移动，确保指针事件逐次触发
  const steps = 4;
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(start.x + (dx * zoom * i) / steps, start.y + (dy * zoom * i) / steps);
  }
  await page.mouse.up();
}

test.beforeEach(async ({ page }) => {
  await boot(page);
  await waitFresh(page);
});

test('初始示例：3 层，红层压在蓝底上，自检通过', async ({ page }) => {
  const s = await state(page);
  expect(s.canvasW).toBe(64);
  expect(s.canvasH).toBe(48);
  expect(s.layers.map((l) => l.name)).toEqual(['蓝底', '人物', '半透明红层']);
  const red = s.layers[2];
  const withRed = await canvasPixel(page, red.x + 6, red.y + 7);
  // 红层半透明叠在蓝底上：不是纯红也不是纯蓝
  expect(withRed[3]).toBe(255);
  expect(withRed[0]).toBeGreaterThan(32);
  expect(withRed[2]).toBeLessThan(216);

  await page.getByTestId('check-button').click();
  await expect(page.getByTestId('check-result')).toHaveAttribute('data-ok', 'true');
});

test('隐藏红层露出蓝底，撤销恢复；隐藏后自检无残影', async ({ page }) => {
  const s0 = await state(page);
  const red = s0.layers[2];
  const x = red.x + 6;
  const y = red.y + 7;
  const before = await canvasPixel(page, x, y);

  await page.getByTestId('layer-vis-半透明红层').click();
  const s1 = await waitFresh(page);
  expect(s1.layers[2].visible).toBe(false);
  const hidden = await canvasPixel(page, x, y);
  expect(hidden).toEqual([32, 80, 216, 255]);
  expect(hidden).not.toEqual(before);

  await page.getByTestId('check-button').click();
  await expect(page.getByTestId('check-result')).toHaveAttribute('data-ok', 'true');

  await page.getByTestId('undo-button').click();
  const s2 = await waitFresh(page);
  expect(s2.layers[2].visible).toBe(true);
  const restored = await canvasPixel(page, x, y);
  expect(restored).toEqual(before);
});

test('拖动红层：旧位置露出蓝底，新位置变红；自检无残影', async ({ page }) => {
  const s0 = await state(page);
  const red = s0.layers[2];
  const oldX = red.x + 6;
  const oldY = red.y + 7;
  const before = await canvasPixel(page, oldX, oldY);

  await dragByPixels(page, red.x + 6, red.y + 7, -30, -20);
  const s1 = await waitFresh(page);
  const moved = s1.layers[2];
  expect(moved.x).toBe(red.x - 30);
  expect(moved.y).toBe(red.y - 20);
  expect(s1.history.past.at(-1)).toContain('移动');

  const after = await canvasPixel(page, oldX, oldY);
  expect(after).toEqual([32, 80, 216, 255]);
  expect(after).not.toEqual(before);

  // 新位置确实有红层叠加
  const newPx = await canvasPixel(page, moved.x + 6, moved.y + 7);
  expect(newPx).not.toEqual([32, 80, 216, 255]);

  await page.getByTestId('check-button').click();
  await expect(page.getByTestId('check-result')).toHaveAttribute('data-ok', 'true');
});

test('整数平移：方向键每次 1 像素，连续按键合并为一条历史', async ({ page }) => {
  const s0 = await state(page);
  const red = s0.layers[2];
  await page.getByTestId(`layer-row-半透明红层`).click();
  const hist0 = s0.history.past.length;
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('ArrowLeft');
    await waitFresh(page);
  }
  const s1 = await waitFresh(page);
  expect(s1.layers[2].x).toBe(red.x - 3);
  // 450ms 合并窗口内追加的按键应归并为一条历史
  expect(s1.history.past.length).toBeLessThanOrEqual(hist0 + 1);
});

test('旋转 90° 后自检通过，两次旋转回到 180°（不改变位置锚点）', async ({ page }) => {
  await page.getByTestId('layer-row-半透明红层').click();
  await page.getByTestId('rotate-cw').click();
  let s = await waitFresh(page);
  expect(s.layers[2].rotation).toBe(90);
  await page.getByTestId('check-button').click();
  await expect(page.getByTestId('check-result')).toHaveAttribute('data-ok', 'true');

  await page.getByTestId('rotate-cw').click();
  s = await waitFresh(page);
  expect(s.layers[2].rotation).toBe(180);
  expect(s.layers[2].x).toBe(46);

  // 旋转越界：直接把层移到画布外，自检仍通过，且画布只剩其它层
  await page.getByTestId('prop-x').fill('200');
  s = await waitFresh(page);
  expect(s.layers[2].x).toBe(200);
  await page.getByTestId('check-button').click();
  await expect(page.getByTestId('check-result')).toHaveAttribute('data-ok', 'true');
});

test('层序与透明度：置底后红层被蓝底盖住；透明度 0 等同于不参与', async ({ page }) => {
  await page.getByTestId('layer-row-半透明红层').click();
  await page.getByTestId('layer-bottom').click();
  let s = await waitFresh(page);
  expect(s.layers[0].name).toBe('半透明红层');
  const red = s.layers[0];
  // 红层在最底、被蓝底完全遮住
  const px = await canvasPixel(page, red.x + 6, red.y + 7);
  expect(px).toEqual([32, 80, 216, 255]);
  await page.getByTestId('check-button').click();
  await expect(page.getByTestId('check-result')).toHaveAttribute('data-ok', 'true');

  await page.getByTestId('opacity-range').fill('0');
  await page.keyboard.press('Tab');
  s = await waitFresh(page);
  const off = s.layers[0];
  expect(off.opacity).toBe(0);
  await page.getByTestId('check-button').click();
  await expect(page.getByTestId('check-result')).toHaveAttribute('data-ok', 'true');
});

test('裁切：预览不改画布；应用后画布收缩，撤销恢复；导出尺寸跟随窗口', async ({ page }) => {
  // 预览窗口
  await page.getByTestId('crop-apply').scrollIntoViewIfNeeded();
  const wInput = page.locator('.crop-fields input').nth(2);
  const hInput = page.locator('.crop-fields input').nth(3);
  await wInput.fill('30');
  await hInput.fill('20');
  let s = await waitFresh(page);
  expect(s.canvasW).toBe(64);
  expect(s.crop).toMatchObject({ x: 0, y: 0, w: 30, h: 20 });
  // 预览不产生历史
  expect(s.history.past).toHaveLength(0);

  await page.getByTestId('crop-apply').click();
  s = await waitFresh(page);
  expect(s.canvasW).toBe(30);
  expect(s.canvasH).toBe(20);
  expect(s.crop).toMatchObject({ x: 0, y: 0, w: 30, h: 20, confirmed: false });

  // 导出应遵循 30x20
  const dl1 = page.waitForEvent('download');
  await page.getByTestId('export-button').click();
  const d1 = await dl1;
  expect(d1.suggestedFilename()).toMatch(/^pixel-lab-\d{8}T\d{6}\.png$/);
  await expect(page.getByTestId('export-report')).toContainText('30×20');

  // 撤销裁切
  await page.getByTestId('undo-button').click();
  s = await waitFresh(page);
  expect(s.canvasW).toBe(64);
  expect(s.canvasH).toBe(48);
});

test('导出：PNG 读回逐字节一致、参考差异 0、边缘/透明/重叠统计可用', async ({ page }) => {
  const dl = page.waitForEvent('download');
  await page.getByTestId('export-button').click();
  await dl;
  const checklist = page.getByTestId('export-checklist');
  await expect(checklist).toContainText('PNG 读回逐字节一致：是');
  await expect(checklist).toContainText('与参考实现差异像素：0');
  await expect(checklist).toContainText(/层重叠像素 [1-9]/);
  // PNG 预览图应可渲染（image 元素有自然尺寸）
  const dims = await page.evaluate(() => {
    const img = document.querySelector<HTMLImageElement>('img[data-testid="export-preview"]');
    return img ? { w: img.naturalWidth, h: img.naturalHeight } : null;
  });
  expect(dims).toEqual({ w: 64, h: 48 });
});

test('导出全透明：所有层隐藏后导出，统计为整幅透明', async ({ page }) => {
  const s = await state(page);
  for (const l of s.layers) {
    await page.getByTestId(`layer-vis-${l.name}`).click();
    await waitFresh(page);
  }
  const dl = page.waitForEvent('download');
  await page.getByTestId('export-button').click();
  await dl;
  const report = page.getByTestId('export-report');
  await expect(report).toContainText('不透明 0');
  await expect(report).toContainText('整幅全透明');
});

test('连撤销后新分支：重做被清空，晚到的旧合成不会覆盖新状态', async ({ page }) => {
  const s0 = await state(page);
  const red = s0.layers[2];
  // 移动 → 隐藏 → 撤销（回到移动后的状态）→ 再移动（新分支）
  await dragByPixels(page, red.x + 6, red.y + 7, -10, 0);
  await waitFresh(page);
  await page.getByTestId('layer-vis-半透明红层').click();
  await waitFresh(page);
  await page.getByTestId('undo-button').click();
  let s = await waitFresh(page);
  expect(s.canRedo).toBe(true);
  expect(s.layers[2].visible).toBe(true);

  await dragByPixels(page, red.x - 10 + 6, red.y + 7, 0, 8);
  s = await waitFresh(page);
  expect(s.canRedo).toBe(false);
  expect(s.layers[2].y).toBe(red.y + 8);
  // 舞台与层表同步（校验已呈现版本号等于当前版本号）
  expect(s.stageStats.revision).toBe(s.revision);
  if (s.stageStats.mode !== 'full') {
    expect(s.stageStats.tiles).toBeLessThan((s.canvasW / 8 + 1) * (s.canvasH / 8 + 1));
  }
});

test('IndexedDB 工程恢复：刷新页面后层表、裁切窗口与历史一致', async ({ page }) => {
  await page.getByTestId('layer-row-半透明红层').click();
  await page.getByTestId('rotate-cw').click();
  await waitFresh(page);
  await page.getByTestId('prop-y').fill('20');
  const before = await waitFresh(page);

  // 自动保存防抖 400ms
  await page.waitForTimeout(900);
  await boot(page);
  const after = await waitFresh(page);
  expect(after.layers[2].rotation).toBe(90);
  expect(after.layers[2].y).toBe(20);
  expect(after.layers.map((l) => l.name)).toEqual(before.layers.map((l) => l.name));
  // 恢复的历史仍可撤销
  expect(after.canUndo).toBe(true);
});

test('导入 PNG 与生成 RGBA 小图：均成为新层且自检通过', async ({ page }) => {
  const before = await state(page);
  // 用页面内代码生成一张 PNG 并作为文件上传（PNG 源自本应用编码器）
  const pngBase64 = await page.evaluate(async () => {
    // 浏览器原生 toBlob 生成 PNG，再作为“外部导入文件”
    const c = document.createElement('canvas');
    c.width = 6;
    c.height = 4;
    const g = c.getContext('2d')!;
    g.fillStyle = 'rgb(20, 200, 90)';
    g.fillRect(0, 0, 6, 2);
    g.fillStyle = 'rgba(0, 0, 0, 0)';
    g.fillRect(0, 2, 6, 2);
    const blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), 'image/png'));
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (const b of buf) s += String.fromCharCode(b);
    return btoa(s);
  });
  const fileInput = page.getByTestId('file-input');
  await fileInput.setInputFiles({
    name: 'imported.png',
    mimeType: 'image/png',
    buffer: Buffer.from(pngBase64, 'base64'),
  });
  // 导入是异步的（解码 + IDB 写入）：等层数增长而不是只看 stageFresh
  await page.waitForFunction(
    (n) => window.__pixelLab.state().layers.length === n,
    before.layers.length + 1,
    { timeout: 20_000 },
  );
  let s = await waitFresh(page);
  expect(s.layers.at(-1)!.name).toBe('imported');

  await page.getByTestId('seed-input').fill('42');
  await page.getByTestId('generate-button').click();
  await page.waitForFunction(
    (n) => window.__pixelLab.state().layers.length === n,
    before.layers.length + 2,
    { timeout: 20_000 },
  );
  s = await waitFresh(page);
  expect(s.layers.at(-1)!.name).toContain('42');

  await page.getByTestId('check-button').click();
  await expect(page.getByTestId('check-result')).toHaveAttribute('data-ok', 'true');
});

test('像素查看器：默认观测点位于红层内部，移开红层后输出变为蓝底', async ({ page }) => {
  const probe = await page.getByTestId('probe-point').innerText();
  const m = /\((\d+),\s*(\d+)\)/.exec(probe);
  expect(m).toBeTruthy();
  const px = Number(m![1]);
  const py = Number(m![2]);
  const s = await state(page);
  const red = s.layers[2];
  expect(px).toBeGreaterThanOrEqual(red.x);
  expect(px).toBeLessThan(red.x + 20);

  const outBefore = await page.getByTestId('pv-output').innerText();
  expect(outBefore).not.toBe('32, 80, 216, 255');
  await page.getByTestId('layer-vis-半透明红层').click();
  await waitFresh(page);
  await expect(page.getByTestId('pv-output')).toHaveText('32, 80, 216, 255');
  await expect(page.locator('.pv-check')).toContainText('本像素重算与舞台一致');
});

test('连续拖动：单飞合并请求，最终状态与层表一致且自检通过', async ({ page }) => {
  const s0 = await state(page);
  const red = s0.layers[2];
  const start = await stagePoint(page, red.x + 6, red.y + 7);
  const zoom = await page.evaluate(() => {
    const cv = document.querySelector<HTMLCanvasElement>('canvas.stage-canvas')!;
    return cv.getBoundingClientRect().width / cv.width;
  });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  // 快速连续移动 40 步（每步 1px），远超合成吞吐
  for (let i = 1; i <= 40; i++) {
    await page.mouse.move(start.x - i * zoom, start.y);
  }
  await page.mouse.up();
  const s1 = await waitFresh(page);
  expect(s1.layers[2].x).toBe(red.x - 40);
  expect(s1.stageStats.revision).toBe(s1.revision);
  // 最终画面与参考实现一致（增量路径正确清除旧位置）
  await page.getByTestId('check-button').click();
  await expect(page.getByTestId('check-result')).toHaveAttribute('data-ok', 'true');
  // 拖动只产生一条历史
  expect(s1.history.past.filter((l) => l.includes('移动')).length).toBe(1);
});

test('导出冻结：导入/生成新层后导出仍只在下一张 PNG 中体现', async ({ page }) => {
  // 先改一次并撤销：验证历史与导出互不干扰
  await page.getByTestId('layer-row-半透明红层').click();
  await page.getByTestId('rotate-cw').click();
  await waitFresh(page);
  await page.getByTestId('undo-button').click();
  const s = await waitFresh(page);
  expect(s.layers[2].rotation).toBe(0);

  const dl1 = page.waitForEvent('download');
  await page.getByTestId('export-button').click();
  const first = await dl1;
  expect(first.suggestedFilename()).toMatch(/^pixel-lab-/);

  // 导出记录 64x48；随后新增层并再次导出，尺寸不变但内容应为新状态
  await page.getByTestId('generate-button').click();
  await waitFresh(page);
  const dl2 = page.waitForEvent('download');
  await page.getByTestId('export-button').click();
  await dl2;
  await expect(page.getByTestId('export-report')).toContainText('64×48');
  await expect(page.getByTestId('export-checklist')).toContainText('与参考实现差异像素：0');
});
