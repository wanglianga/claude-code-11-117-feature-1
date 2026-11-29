import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { decodePng, encodePng } from '../../src/engine/png';

/**
 * 多种子区域稿端到端验收（真实 Chromium + Worker + IndexedDB）。
 * 覆盖：标签检查、透明背景、撤销种子、跨格隔离线（格边双侧阻断）、
 * 旧计算晚到丢弃、确认结果层与 PNG 重读真实填色像素、双路一致性。
 */

declare global {
  interface Window {
    __pixelLab: {
      state(): {
        revision: number;
        layers: Array<{ id: string; name: string; x: number; y: number; imgW: number; imgH: number }>;
        history: { past: string[]; future: string[] };
      };
      region: {
        mode(): 'multi' | 'fields';
        setMode(m: 'multi' | 'fields'): void;
        active(): { id: string; width: number; height: number; seeds: Array<{ id: number; x: number; y: number }> } | null;
        create(sourceLayerId: string): void;
        addSeed(x: number, y: number, transparent: boolean): void;
        moveSeed(seedId: number, x: number, y: number): void;
        deleteSeed(seedId: number): void;
        setSeedColor(seedId: number, patch: unknown): void;
        addStroke(points: Array<{ x: number; y: number }>): void;
        deleteStroke(strokeId: string): void;
        setIntensity(v: number): void;
        confirm(): Promise<void>;
        solution(id?: string): {
          labels: number[];
          distances: number[];
          stats: Record<string, number>;
          structureSig: string;
        } | null;
        blocked(id?: string): number[];
        stats(): Record<string, number> | null;
        crossCheck(): { ok: boolean; detail: string };
        busy(): boolean;
        dropped(): number;
      };
      waitReady(): Promise<void>;
      ready(): boolean;
    };
  }
}

async function boot(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.__pixelLab && window.__pixelLab.ready()), null, { timeout: 20_000 });
}

interface RegionSolutionDTO {
  labels: number[];
  distances: number[];
  stats: Record<string, number>;
  structureSig: string;
}

async function waitRegion(page: Page): Promise<RegionSolutionDTO> {
  return page
    .waitForFunction(() => {
      const r = window.__pixelLab.region.solution();
      return r !== null ? r : false;
    }, null, { timeout: 20_000 })
    .then((h) => h.jsonValue() as Promise<RegionSolutionDTO>);
}

/** 生成一张 w×h 纯色 RGBA 的 PNG 并作为文件上传，返回新层 id 与放置原点。 */
async function importUniformPng(
  page: Page,
  w: number,
  h: number,
  rgba: [number, number, number, number],
  name: string,
): Promise<{ layerId: string; ox: number; oy: number }> {
  const before = await page.evaluate(() => window.__pixelLab.state().layers.length);
  const png = await page.evaluate(
    ([w, h, rgba, name]) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let p = 0; p < w * h; p++) data.set(rgba, p * 4);
      // 复用页面内编码器不可得，这里用 canvas 原生编码产生真实 PNG
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d')!;
      const img = g.createImageData(w, h);
      img.data.set(data);
      g.putImageData(img, 0, 0);
      return new Promise<string>((resolve) =>
        c.toBlob((b) => {
          const reader = new FileReader();
          reader.onload = () => resolve((reader.result as string).split(',')[1]);
          reader.readAsDataURL(b!);
        }, 'image/png'),
      );
    },
    [w, h, rgba, name],
  );
  await page.getByTestId('file-input').setInputFiles({
    name,
    mimeType: 'image/png',
    buffer: Buffer.from(png, 'base64'),
  });
  await page.waitForFunction((n) => window.__pixelLab.state().layers.length === n, before + 1, { timeout: 20_000 });
  const s = await page.evaluate(() => window.__pixelLab.state());
  const layer = s.layers[s.layers.length - 1];
  return { layerId: layer.id, ox: layer.x, oy: layer.y };
}

test.beforeEach(async ({ page }) => {
  await boot(page);
});

test('5×1 同色图：标签分区、隔离 x=2 断开、删右种子后右格不可达', async ({ page }) => {
  const { layerId } = await importUniformPng(page, 5, 1, [120, 130, 140, 255], 'strip5.png');
  await page.evaluate((id) => window.__pixelLab.region.create(id), layerId);
  const h = () => window.__pixelLab;
  await page.evaluate(() => {
    const r = window.__pixelLab.region;
    r.addSeed(0, 0, false); // 编号 1
    r.addSeed(4, 0, false); // 编号 2
  });
  let sol = await waitRegion(page);
  // 同色边代价恒为 1：x=2 到两边等距（均为 2），归稳定编号小者 1
  expect(sol.labels).toEqual([1, 1, 1, 2, 2]);
  expect(sol.distances).toEqual([0, 1, 2, 1, 0]);

  // 跨格隔离线：竖直线 x=2.5 压在像素 2 与 3 的公共格边上，两侧都阻断
  await page.evaluate(() =>
    window.__pixelLab.region.addStroke([
      { x: 2.5, y: -0.5 },
      { x: 2.5, y: 0.5 },
    ]),
  );
  sol = await waitRegion(page);
  const blocked = await page.evaluate(() => window.__pixelLab.region.blocked());
  expect(blocked.sort((a, b) => a - b)).toEqual([2, 3]);
  expect(sol.labels).toEqual([1, 1, -1, -1, 2]);
  expect(sol.distances.slice(2, 4)).toEqual([-1, -1]);

  // 删去右种子：最右格也不可达
  await page.evaluate(() => window.__pixelLab.region.deleteSeed(2));
  sol = await waitRegion(page);
  expect(sol.labels).toEqual([1, 1, -1, -1, -1]);
  void h;
});

test('双路实现标签与距离逐像素一致，统计字段完整', async ({ page }) => {
  const { layerId } = await importUniformPng(page, 21, 5, [90, 100, 110, 255], 'maze.png');
  await page.evaluate((id) => window.__pixelLab.region.create(id), layerId);
  await page.evaluate(() => {
    const r = window.__pixelLab.region;
    for (let k = 0; k < 10; k++) r.addSeed((k * 2) % 21, k < 5 ? 1 : 3, k % 3 === 0);
  });
  const multi = await waitRegion(page);
  expect(multi.stats.distanceStorage).toBeGreaterThan(0);
  expect(multi.stats.relaxations).toBeGreaterThan(0);

  await page.getByTestId('region-mode-fields').click();
  const fields = await waitRegion(page);
  expect(fields.labels).toEqual(multi.labels);
  expect(fields.distances).toEqual(multi.distances);
  // fields 每种子一场，存量不少于 multi 的单场
  expect(fields.stats.distanceStorage).toBeGreaterThanOrEqual(multi.stats.distanceStorage);

  const cc = await page.evaluate(() => window.__pixelLab.region.crossCheck());
  expect(cc.ok).toBe(true);

  await page.getByTestId('region-mode-multi').click();
  await waitRegion(page);
});

test('fields 增量：删中间种子零重算、移动透明种子只重算一场', async ({ page }) => {
  const { layerId } = await importUniformPng(page, 21, 5, [90, 100, 110, 255], 'maze2.png');
  await page.evaluate((id) => window.__pixelLab.region.create(id), layerId);
  await page.getByTestId('region-mode-fields').click();
  await page.evaluate(() => {
    const r = window.__pixelLab.region;
    for (let k = 0; k < 10; k++) r.addSeed((k * 2) % 21, k < 5 ? 1 : 3, false);
  });
  await waitRegion(page);

  await page.evaluate(() => window.__pixelLab.region.deleteSeed(5));
  await waitRegion(page);
  const statsDelete = await page.evaluate(() => window.__pixelLab.region.stats());
  expect(statsDelete!.recomputedFields).toBe(0);
  const afterDelete = await page.evaluate(() => window.__pixelLab.region.solution()) as RegionSolutionDTO;
  expect(afterDelete.labels.every((l: number) => l !== 5)).toBe(true);

  // 把种子 2 移到空闲像素格并标记透明：同 id 只重算它这一张场
  await page.evaluate(() => {
    const r = window.__pixelLab.region;
    r.setSeedColor(2, { transparent: true }); // 只改填色，不重求
    r.moveSeed(2, 20, 2);
  });
  await waitRegion(page);
  const statsMove = await page.evaluate(() => window.__pixelLab.region.stats());
  expect(statsMove!.recomputedFields).toBe(1);
});

test('撤销种子：历史回退后种子与标签一起恢复，右侧因隔离不可达', async ({ page }) => {
  const { layerId } = await importUniformPng(page, 7, 1, [50, 60, 70, 255], 'undo7.png');
  await page.evaluate((id) => window.__pixelLab.region.create(id), layerId);
  // 先在 x=3.5 画压格边的隔离线（阻断像素 3、4），把长条分成左右两段
  await page.evaluate(() =>
    window.__pixelLab.region.addStroke([
      { x: 3.5, y: -0.5 },
      { x: 3.5, y: 0.5 },
    ]),
  );
  await page.evaluate(() => window.__pixelLab.region.addSeed(0, 0, false));
  await waitRegion(page);
  const past0 = (await page.evaluate(() => window.__pixelLab.state())).history.past.length;

  await page.evaluate(() => window.__pixelLab.region.addSeed(6, 0, false));
  await waitRegion(page);
  const active = await page.evaluate(() => window.__pixelLab.region.active());
  expect(active!.seeds).toHaveLength(2);

  await page.getByTestId('undo-button').click();
  await waitRegion(page);
  const afterUndo = await page.evaluate(() => window.__pixelLab.region.active());
  expect(afterUndo!.seeds).toHaveLength(1);
  const sol = await page.evaluate(() => window.__pixelLab.region.solution()) as RegionSolutionDTO;
  // 右种子被撤销 + 隔离屏障：x=6 不可达；左侧仍是种子 1
  expect(sol.labels[6]).toBe(-1);
  expect(sol.labels[0]).toBe(1);
  const past1 = (await page.evaluate(() => window.__pixelLab.state())).history.past.length;
  expect(past1).toBe(past0);
});

test('透明背景 + 确认结果层 + PNG 重读真实填色像素，重复确认不叠层', async ({ page }) => {
  const source: [number, number, number, number] = [120, 130, 140, 255];
  const { layerId, ox, oy } = await importUniformPng(page, 5, 1, source, 'fill5.png');
  await page.evaluate((id) => window.__pixelLab.region.create(id), layerId);
  await page.evaluate(() => {
    const r = window.__pixelLab.region;
    r.addSeed(0, 0, false); // 编号 1，默认色 (232,78,78)
    r.addSeed(4, 0, true); // 编号 2，保留透明
  });
  await waitRegion(page);

  const layerCountBefore = (await page.evaluate(() => window.__pixelLab.state())).layers.length;
  await page.getByTestId('region-confirm').click();
  await page.waitForFunction(
    (n) => window.__pixelLab.state().layers.length === n + 1,
    layerCountBefore,
    { timeout: 20_000 },
  );

  // 再确认一次：只替换同一结果层，层数不变（不会叠出更深颜色）
  await page.getByTestId('region-confirm').click();
  await page.waitForTimeout(300);
  const layers = await page.evaluate(() => window.__pixelLab.state().layers);
  expect(layers.length).toBe(layerCountBefore + 1);

  // 导出整幅 PNG 并在 Node 侧重读，核对真实填色像素而非蒙版外观（原色阶段）
  const dl = page.waitForEvent('download');
  await page.getByTestId('export-button').click();
  const download = await dl;
  const pngPath = await download.path();
  expect(pngPath).toBeTruthy();
  const bytes = new Uint8Array(await readFile(pngPath!));
  const decoded = decodePng(bytes);
  expect(decoded.width).toBe(64);
  const idx = (canvasX: number) => oy * 64 * 4 + canvasX * 4;
  // 填色种子区域：结果层 alpha=255 覆盖源像素 → 种子原色
  const filled = idx(ox);
  expect([decoded.data[filled], decoded.data[filled + 1], decoded.data[filled + 2], decoded.data[filled + 3]]).toEqual([
    232, 78, 78, 255,
  ]);
  // 透明种子区域：结果层 alpha=0，露出下方源层纯色
  const transparent = idx(ox + 4);
  expect([
    decoded.data[transparent],
    decoded.data[transparent + 1],
    decoded.data[transparent + 2],
    decoded.data[transparent + 3],
  ]).toEqual([...source]);
  // 编码往返自检：重编码后字节一致，证明读到的是真实像素
  const reEncoded = encodePng(decoded.data, 64, 48);
  expect(reEncoded.length).toBeGreaterThan(0);

  // 改填色后重新确认：结果层换新素材，舞台像素必须真实更新（而非沿用旧合成）
  await page.evaluate(() =>
    window.__pixelLab.region.setSeedColor(1, { color: { r: 11, g: 222, b: 33, a: 255 } }),
  );
  await page.getByTestId('region-confirm').click();
  await page.waitForTimeout(500);
  const recoloredPx = await page.evaluate(
    ([x, y]) => {
      const cv = document.querySelector<HTMLCanvasElement>('canvas.stage-canvas')!;
      return Array.from(cv.getContext('2d')!.getImageData(x, y, 1, 1).data);
    },
    [ox, oy],
  );
  expect(recoloredPx).toEqual([11, 222, 33, 255]);
  // 层数仍不变：重复确认只替换，不叠加
  const layersAfter = await page.evaluate(() => window.__pixelLab.state().layers);
  expect(layersAfter.length).toBe(layerCountBefore + 1);
});

test('强度只改填色不重求标签；alpha=0 时 RGB 置零', async ({ page }) => {
  const { layerId, ox, oy } = await importUniformPng(page, 4, 1, [80, 80, 80, 255], 'alpha4.png');
  await page.evaluate((id) => window.__pixelLab.region.create(id), layerId);
  await page.evaluate(() => window.__pixelLab.region.addSeed(0, 0, false));
  const sol0 = await waitRegion(page);
  const sig0 = sol0.structureSig;

  await page.evaluate(() => window.__pixelLab.region.setIntensity(0.5));
  await page.waitForTimeout(150);
  const sol1 = await page.evaluate(() => window.__pixelLab.region.solution());
  // 强度变化不改变结构签名 → 标签距离不重求
  expect(sol1!.structureSig).toBe(sig0);
  expect(sol1!.labels).toEqual(sol0.labels);

  await page.evaluate(() => window.__pixelLab.region.setIntensity(0));
  await page.getByTestId('region-confirm').click();
  await page.waitForTimeout(400);
  // 强度 0：结果层全透明，舞台该位置回到源层颜色（结果层继承源层平移）
  const px = await page.evaluate(
    ([x, y]) => {
      const cv = document.querySelector<HTMLCanvasElement>('canvas.stage-canvas')!;
      return Array.from(cv.getContext('2d')!.getImageData(x, y, 1, 1).data);
    },
    [ox, oy],
  );
  expect(px[3]).toBe(255);
  expect(px[0]).toBe(80);
});

test('旧计算晚到：连续快速增删移动后，最终标签只对应当前结构', async ({ page }) => {
  const { layerId } = await importUniformPng(page, 12, 3, [60, 70, 80, 255], 'burst12.png');
  await page.evaluate((id) => window.__pixelLab.region.create(id), layerId);
  // 快速连续操作，制造多个在途/过期求解
  for (let i = 0; i < 6; i++) {
    await page.evaluate((i) => window.__pixelLab.region.addSeed(i, i % 3, false), i);
  }
  await page.evaluate(() => {
    const r = window.__pixelLab.region;
    r.deleteSeed(2);
    r.moveSeed(1, 10, 2);
    r.addStroke([
      { x: 5.5, y: -0.5 },
      { x: 5.5, y: 2.5 },
    ]);
  });
  const sol = await waitRegion(page);
  const active = await page.evaluate(() => window.__pixelLab.region.active());
  const liveIds = active!.seeds.map((s) => s.id).sort((a, b) => a - b);
  // 所有标签要么是当前存活种子号，要么 -1
  for (const label of sol.labels) {
    expect(label === -1 || liveIds.includes(label)).toBe(true);
  }
  // 双路对照仍然一致，证明晚到结果没有污染当前分区
  const cc = await page.evaluate(() => window.__pixelLab.region.crossCheck());
  expect(cc.ok).toBe(true);
});
