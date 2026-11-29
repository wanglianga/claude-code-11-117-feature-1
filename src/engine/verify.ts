/**
 * 像素自检：把合成结果与“独立参考实现”逐字节对照。
 * 自检独立于增量路径：始终从层表整布重算，且与舞台缓存比对，
 * 因而既能抓合成错误，也能抓增量残影。
 */
import type { Rect } from '../model/types';
import { layerBounds } from './composite';
import type { LayerPixels } from './composite';

export interface CheckIssue {
  kind: 'mismatch' | 'ghost';
  message: string;
  rect: Rect;
}

export interface CheckResult {
  ok: boolean;
  width: number;
  height: number;
  checkedPixels: number;
  issueCount: number;
  issues: CheckIssue[];
  /** 参与比对的层数 */
  layerCount: number;
  durationMs: number;
}

/**
 * 参考合成：仅按层表从底到顶、逐像素计算，完全独立于分块与缓存。
 * opacity、旋转、越界判定与主实现保持同一语义。
 */
export function referenceComposite(
  W: number,
  H: number,
  layers: LayerPixels[],
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let cr = 0;
      let cg = 0;
      let cb = 0;
      let a = 0;
      for (const { layer, data } of layers) {
        if (!layer.visible || layer.opacity <= 0) continue;
        const b = layerBounds(layer, W, H);
        if (x < b.x || y < b.y || x >= b.x + b.w || y >= b.y + b.h) continue;
        const [ow] = layer.rotation === 90 || layer.rotation === 270
          ? [layer.imgH, layer.imgW]
          : [layer.imgW, layer.imgH];
        const u = x - layer.x;
        const v = y - layer.y;
        if (u < 0 || v < 0 || u >= ow) continue;
        const i = refMapIndex(u, v, layer.imgW, layer.imgH, layer.rotation);
        const ai = data[i * 4 + 3] / 255;
        if (ai === 0) continue;
        const eff = ai * layer.opacity;
        const inv = 1 - eff;
        cr = (data[i * 4] / 255) * eff + cr * inv;
        cg = (data[i * 4 + 1] / 255) * eff + cg * inv;
        cb = (data[i * 4 + 2] / 255) * eff + cb * inv;
        a = eff + a * inv;
      }
      const o = (y * W + x) * 4;
      if (a > 0) {
        const r = Math.round((cr / a) * 255);
        const g = Math.round((cg / a) * 255);
        const bb = Math.round((cb / a) * 255);
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = bb;
        out[o + 3] = Math.round(a * 255);
      }
      // a === 0 时保持 [0,0,0,0]
    }
  }
  return out;
}

function refMapIndex(u: number, v: number, w: number, h: number, r: number): number {
  if (r === 0) return v * w + u;
  if (r === 90) return (h - 1 - u) * w + v;
  if (r === 180) return (h - 1 - v) * w + (w - 1 - u);
  return u * w + (w - 1 - v);
}

/** 逐字节对照两个相同尺寸的 RGBA 缓冲区 */
export function compareBytes(
  actual: Uint8ClampedArray,
  expected: Uint8ClampedArray,
  W: number,
  H: number,
  maxIssues = 16,
): CheckIssue[] {
  if (actual.length !== expected.length) {
    return [
      {
        kind: 'mismatch',
        message: `长度不一致：实际 ${actual.length} vs 期望 ${expected.length}`,
        rect: { x: 0, y: 0, w: W, h: H },
      },
    ];
  }
  const issues: CheckIssue[] = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      if (
        actual[o] !== expected[o] ||
        actual[o + 1] !== expected[o + 1] ||
        actual[o + 2] !== expected[o + 2] ||
        actual[o + 3] !== expected[o + 3]
      ) {
        const px = (i: number) => `${actual[i]},${actual[i + 1]},${actual[i + 2]},${actual[i + 3]}`;
        const ex = `${expected[o]},${expected[o + 1]},${expected[o + 2]},${expected[o + 3]}`;
        issues.push({
          kind: 'mismatch',
          message: `(${x},${y}) 实际 [${px(o)}] ≠ 期望 [${ex}]`,
          rect: { x, y, w: 1, h: 1 },
        });
        if (issues.length >= maxIssues) return issues;
      }
    }
  }
  return issues;
}

/**
 * “漏画”残影检查（另一方向的残影）：
 * 舞台缓存中出现被 8 个不透明像素完全包围的透明像素，意味着某块被清空后未重画，
 * 属于增量合成中“只清了旧块、没算新内容”的典型错误。
 * 反方向（旧位置残留不透明像素）由逐字节对照直接抓出。
 */
export function findGhosts(
  stageBytes: Uint8ClampedArray,
  W: number,
  H: number,
  maxIssues = 8,
): CheckIssue[] {
  const issues: CheckIssue[] = [];
  const at = (x: number, y: number) => stageBytes[(y * W + x) * 4 + 3];
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      if (at(x, y) !== 0) continue;
      let ring = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          if (at(x + dx, y + dy) > 0) ring++;
        }
      }
      // 全透明像素被完全不透明的环包围，意味着可能存在未清除的旧块
      if (ring === 8) {
        issues.push({
          kind: 'ghost',
          message: `(${x},${y}) 透明像素被 8 个不透明像素包围，疑似残影`,
          rect: { x, y, w: 1, h: 1 },
        });
        if (issues.length >= maxIssues) return issues;
      }
    }
  }
  return issues;
}

export function runPixelCheck(
  W: number,
  H: number,
  layers: LayerPixels[],
  stageBytes: Uint8ClampedArray,
): CheckResult {
  const t0 = performance.now();
  const expected = referenceComposite(W, H, layers);
  const mismatches = compareBytes(stageBytes, expected, W, H);
  // 逐字节对照是权威判据：一致即无残影。
  // 仅在已经不一致时补做“透明洞”定位，避免把合法的 1px 透明内孔误报为残影。
  const ghosts = mismatches.length > 0 ? findGhosts(stageBytes, W, H) : [];
  const issues = [...mismatches, ...ghosts];
  return {
    ok: issues.length === 0,
    width: W,
    height: H,
    checkedPixels: W * H,
    issueCount: issues.length,
    issues,
    layerCount: layers.length,
    durationMs: Math.round((performance.now() - t0) * 100) / 100,
  };
}
