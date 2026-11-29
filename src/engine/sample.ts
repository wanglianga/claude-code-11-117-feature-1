/**
 * 单像素分解：按层表从底向上复算某个画布像素的 source-over 过程，
 * 供像素查看器展示每一层的源像素、有效 alpha、预乘颜色与累计结果。
 * 与合成实现使用同一语义，但独立成纯函数，便于核对。
 */
import type { Layer } from '../model/types';
import { rotationDims, mapIndex, toByte } from './composite';

export interface Rgba8 {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface Contribution {
  layerId: string;
  name: string;
  visible: boolean;
  opacity: number;
  /** 图层局部坐标；不在包围盒内为 null */
  local: { u: number; v: number } | null;
  /** 素材像素（未旋转）坐标 */
  source: { x: number; y: number } | null;
  rgba: Rgba8 | null;
  /** 该层在此像素的有效 alpha（素材 alpha × 层透明度） */
  effAlpha: number;
  /** 应用该层后的累计预乘颜色与 alpha（归一化） */
  acc: { cr: number; cg: number; cb: number; a: number };
  /** 应用该层后的还原输出（四舍五入） */
  out: Rgba8 | null;
}

export interface PixelBreakdown {
  x: number;
  y: number;
  contributions: Contribution[];
  final: {
    cr: number;
    cg: number;
    cb: number;
    a: number;
    rgba: Rgba8;
  };
}

export interface BreakdownInput {
  layer: Layer;
  data: Uint8ClampedArray;
}

export function breakdownPixel(
  layers: BreakdownInput[],
  x: number,
  y: number,
): PixelBreakdown {
  let cr = 0;
  let cg = 0;
  let cb = 0;
  let a = 0;
  const contributions: Contribution[] = [];
  for (const { layer, data } of layers) {
    const [ow, oh] = rotationDims(layer.imgW, layer.imgH, layer.rotation);
    const u = x - layer.x;
    const v = y - layer.y;
    let local: { u: number; v: number } | null = null;
    let source: { x: number; y: number } | null = null;
    let rgba: Rgba8 | null = null;
    let eff = 0;
    if (u >= 0 && v >= 0 && u < ow && v < oh) {
      local = { u, v };
      const i = mapIndex(u, v, layer.imgW, layer.imgH, layer.rotation);
      source = { x: i % layer.imgW, y: Math.floor(i / layer.imgW) };
      rgba = { r: data[i * 4], g: data[i * 4 + 1], b: data[i * 4 + 2], a: data[i * 4 + 3] };
      if (layer.visible && layer.opacity > 0 && rgba.a !== 0) {
        eff = (rgba.a / 255) * layer.opacity;
        const sr = (rgba.r / 255) * eff;
        const sg = (rgba.g / 255) * eff;
        const sb = (rgba.b / 255) * eff;
        const inv = 1 - eff;
        cr = sr + cr * inv;
        cg = sg + cg * inv;
        cb = sb + cb * inv;
        a = eff + a * inv;
      }
    }
    const out: Rgba8 | null =
      a > 0
        ? { r: toByte(cr / a), g: toByte(cg / a), b: toByte(cb / a), a: toByte(a) }
        : { r: 0, g: 0, b: 0, a: 0 };
    contributions.push({
      layerId: layer.id,
      name: layer.name,
      visible: layer.visible,
      opacity: layer.opacity,
      local,
      source,
      rgba,
      effAlpha: eff,
      acc: { cr, cg, cb, a },
      out,
    });
  }
  return {
    x,
    y,
    contributions,
    final: {
      cr,
      cg,
      cb,
      a,
      rgba:
        a > 0
          ? { r: toByte(cr / a), g: toByte(cg / a), b: toByte(cb / a), a: toByte(a) }
          : { r: 0, g: 0, b: 0, a: 0 },
    },
  };
}
