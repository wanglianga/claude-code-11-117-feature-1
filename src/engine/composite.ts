/**
 * 合成核心（纯函数，无 DOM 依赖，可在 Worker 与 Node 测试中运行）。
 *
 * 颜色语义（编码值域，不宣称线性光）：
 * - 素材字节按 /255 归一化为“编码空间 sRGB”，alpha 同样归一化。
 * - 从下向上逐层 source-over：先计算预乘颜色 C' 与 alpha A'，alpha 不为零时再还原
 *   RGB = C'/A'，为零时 RGB 统一置零。不做任何 gamma/线性转换。
 * - 输出字节采用 Math.round（四舍五入），并夹在 0..255。
 *
 * 采样：目标像素 (X,Y) 即整数格 [X, X+1)，等价于取格中心的最近邻；旋转先做
 * 坐标映射再取素材索引，顺时针 90° 绕左下角。
 */
import type { Layer, Rotation, Rect } from '../model/types';
import { intersectRect, isRectEmpty } from './geometry';

export interface LayerPixels {
  layer: Layer;
  /** 素材原始（未旋转）RGBA，非预乘，长度 imgW*imgH*4 */
  data: Uint8ClampedArray;
}

/** 逐层状态，与 stage 输出同大小（画布宽高）。 */
export interface Stage {
  /** 预乘颜色，归一化，长度 W*H*3 */
  C: Float32Array;
  /** 归一化 alpha，长度 W*H */
  A: Float32Array;
  /** 0..255 取整后的 RGBA，长度 W*H*4 */
  bytes: Uint8ClampedArray;
}

/** 分块尺寸（像素）。文档较小时分块更细，便于局部重算。 */
export function tileSizeFor(w: number, h: number): number {
  const area = w * h;
  if (area <= 32 * 32) return 8;
  if (area <= 64 * 64) return 16;
  if (area <= 256 * 256) return 32;
  return 64;
}

export function rotationDims(w: number, h: number, r: Rotation): [number, number] {
  return r === 90 || r === 270 ? [h, w] : [w, h];
}

export function rotatedBox(layer: Layer): Rect {
  const [ow, oh] = rotationDims(layer.imgW, layer.imgH, layer.rotation);
  return { x: layer.x, y: layer.y, w: ow, h: oh };
}

/**
 * 图层包围盒在画布上的可见区域：可见且透明度 > 0 才有覆盖面。
 * 移出画布或旋转越界时自然得到空矩形。
 */
export function layerBounds(layer: Layer, w: number, h: number): Rect {
  if (!layer.visible || layer.opacity <= 0) return { x: 0, y: 0, w: 0, h: 0 };
  return intersectRect(rotatedBox(layer), { x: 0, y: 0, w, h });
}

/** 不受 visible/opacity 影响的几何覆盖（用于导入居中、选择提示） */
export function layerFootprint(layer: Layer, w: number, h: number): Rect {
  return intersectRect(rotatedBox(layer), { x: 0, y: 0, w, h });
}

export function toByte(v: number): number {
  const x = Math.round(v * 255);
  return x < 0 ? 0 : x > 255 ? 255 : x;
}

export function createStage(w: number, h: number): Stage {
  const n = w * h;
  return { C: new Float32Array(n * 3), A: new Float32Array(n), bytes: new Uint8ClampedArray(n * 4) };
}

/**
 * 矩形 r 内所有像素的“透明”值：C 全为 0、A=0、字节 [0,0,0,0]。
 */
export function clearStageRect(stage: Stage, W: number, H: number, r: Rect): void {
  const x0 = Math.max(0, Math.min(W, r.x));
  const y0 = Math.max(0, Math.min(H, r.y));
  const x1 = Math.max(x0, Math.min(W, r.x + r.w));
  const y1 = Math.max(y0, Math.min(H, r.y + r.h));
  if (x1 <= x0 || y1 <= y0) return;
  const { C, A, bytes } = stage;
  for (let y = y0; y < y1; y++) {
    const row = y * W;
    A.fill(0, row + x0, row + x1);
    C.fill(0, (row + x0) * 3, (row + x1) * 3);
    bytes.fill(0, (row + x0) * 4, (row + x1) * 4);
  }
}

/**
 * 在 rect 范围内，用 layers[0..top] 从底向上重算每个像素的预乘状态与输出字节。
 * 该函数不碰 rect 之外的任何像素——增量合成时旧位置须先 clearStageRect。
 */
export function blitStageRect(
  stage: Stage,
  W: number,
  H: number,
  layers: LayerPixels[],
  rect: Rect,
): void {
  const r = intersectRect(rect, { x: 0, y: 0, w: W, h: H });
  if (isRectEmpty(r)) return;
  const { C, A, bytes } = stage;
  const x0 = r.x;
  const y0 = r.y;
  const x1 = r.x + r.w;
  const y1 = r.y + r.h;

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = y * W + x;
      let cr = 0;
      let cg = 0;
      let cb = 0;
      let a = 0;
      // 从下往上 source-over
      for (let li = 0; li < layers.length; li++) {
        const { layer, data } = layers[li];
        if (!layer.visible || layer.opacity <= 0) continue;
        const [ow, oh] = rotationDims(layer.imgW, layer.imgH, layer.rotation);
        const u = x - layer.x;
        const v = y - layer.y;
        if (u < 0 || v < 0 || u >= ow || v >= oh) continue;
        const i = mapIndex(u, v, layer.imgW, layer.imgH, layer.rotation);
        const ai = data[i * 4 + 3] / 255;
        if (ai === 0) continue;
        const eff = ai * layer.opacity;
        const sr = (data[i * 4] / 255) * eff;
        const sg = (data[i * 4 + 1] / 255) * eff;
        const sb = (data[i * 4 + 2] / 255) * eff;
        const inv = 1 - eff;
        cr = sr + cr * inv;
        cg = sg + cg * inv;
        cb = sb + cb * inv;
        a = eff + a * inv;
      }
      A[p] = a;
      C[p * 3] = cr;
      C[p * 3 + 1] = cg;
      C[p * 3 + 2] = cb;
      const o = p * 4;
      if (a > 0) {
        bytes[o] = toByte(cr / a);
        bytes[o + 1] = toByte(cg / a);
        bytes[o + 2] = toByte(cb / a);
        bytes[o + 3] = toByte(a);
      } else {
        bytes[o] = 0;
        bytes[o + 1] = 0;
        bytes[o + 2] = 0;
        bytes[o + 3] = 0;
      }
    }
  }
}

/**
 * 旋转坐标映射：把图层局部坐标 (u,v)（旋转后包围盒内）映射到素材索引。
 * 顺时针 90° 时，围绕左下角旋转。
 */
export function mapIndex(u: number, v: number, w: number, h: number, r: Rotation): number {
  switch (r) {
    case 0:
      return v * w + u;
    case 90:
      return (h - 1 - u) * w + v;
    case 180:
      return (h - 1 - v) * w + (w - 1 - u);
    case 270:
      return u * w + (w - 1 - v);
  }
}

/** 整布合成：先清空整布，再对所有分块重画。 */
export function compositeFull(
  W: number,
  H: number,
  layers: LayerPixels[],
  stage: Stage,
): void {
  clearStageRect(stage, W, H, { x: 0, y: 0, w: W, h: H });
  const ts = tileSizeFor(W, H);
  for (let ty = 0; ty < H; ty += ts) {
    for (let tx = 0; tx < W; tx += ts) {
      blitStageRect(stage, W, H, layers, {
        x: tx,
        y: ty,
        w: Math.min(ts, W - tx),
        h: Math.min(ts, H - ty),
      });
    }
  }
}

/**
 * 增量合成：对 dirty 区域覆盖到的每个分块，
 * 先清除整块（旧像素清空，避免残影），再用当前层表重算整块。
 * 因此增量结果与整布重画逐字节一致。
 */
export function compositeTiles(
  W: number,
  H: number,
  layers: LayerPixels[],
  stage: Stage,
  dirty: Rect,
): Rect {
  const d = intersectRect(dirty, { x: 0, y: 0, w: W, h: H });
  if (isRectEmpty(d)) return { x: 0, y: 0, w: 0, h: 0 };
  const ts = tileSizeFor(W, H);
  const tx0 = Math.floor(d.x / ts) * ts;
  const ty0 = Math.floor(d.y / ts) * ts;
  const tx1 = Math.ceil((d.x + d.w) / ts) * ts;
  const ty1 = Math.ceil((d.y + d.h) / ts) * ts;
  for (let ty = ty0; ty < ty1; ty += ts) {
    for (let tx = tx0; tx < tx1; tx += ts) {
      const tile = {
        x: tx,
        y: ty,
        w: Math.min(ts, W - tx),
        h: Math.min(ts, H - ty),
      };
      clearStageRect(stage, W, H, tile);
      blitStageRect(stage, W, H, layers, tile);
    }
  }
  return {
    x: tx0,
    y: ty0,
    w: Math.min(tx1, W) - tx0,
    h: Math.min(ty1, H) - ty0,
  };
}
