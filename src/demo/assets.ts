/**
 * 示例素材与代码生成的小图。全部为代码产生的 RGBA 字节：
 * 蓝底、人物、半透明红层。红层与蓝底重叠处用于验证
 * “移开/隐藏红层后露出下面的蓝像素”。
 */
import type { LayerInput } from '../model/types';

export interface GeneratedAsset {
  name: string;
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

function makeCanvas(w: number, h: number): Uint8ClampedArray {
  return new Uint8ClampedArray(w * h * 4);
}

function setPx(
  data: Uint8ClampedArray,
  w: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): void {
  const o = (y * w + x) * 4;
  data[o] = r;
  data[o + 1] = g;
  data[o + 2] = b;
  data[o + 3] = a;
}

function fillRect(
  data: Uint8ClampedArray,
  w: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): void {
  for (let y = y0; y < y0 + rh; y++) {
    for (let x = x0; x < x0 + rw; x++) {
      setPx(data, w, x, y, r, g, b, a);
    }
  }
}

export const BLUE_BG = { r: 32, g: 80, b: 216, a: 255 } as const;
export const RED_OVERLAY = { r: 220, g: 30, b: 40, a: 128 } as const;

/** 64x48 蓝底，带 1px 深色边框 */
export function makeBlueBackground(w = 64, h = 48): GeneratedAsset {
  const data = makeCanvas(w, h);
  fillRect(data, w, 0, 0, w, h, BLUE_BG.r, BLUE_BG.g, BLUE_BG.b, BLUE_BG.a);
  for (let x = 0; x < w; x++) {
    setPx(data, w, x, 0, 16, 40, 140);
    setPx(data, w, x, h - 1, 16, 40, 140);
  }
  for (let y = 0; y < h; y++) {
    setPx(data, w, 0, y, 16, 40, 140);
    setPx(data, w, w - 1, y, 16, 40, 140);
  }
  return { name: '蓝底', width: w, height: h, data };
}

/** 12x18 像素小人，透明背景 */
export function makeCharacter(w = 12, h = 18): GeneratedAsset {
  const data = makeCanvas(w, h);
  // 头发
  fillRect(data, w, 3, 1, 6, 2, 58, 40, 30);
  // 脸
  fillRect(data, w, 4, 3, 4, 4, 240, 190, 140);
  setPx(data, w, 5, 4, 30, 30, 40);
  setPx(data, w, 7, 4, 30, 30, 40);
  // 上衣
  fillRect(data, w, 3, 7, 6, 5, 40, 170, 220);
  // 手臂
  fillRect(data, w, 1, 7, 2, 5, 240, 190, 140);
  fillRect(data, w, 9, 7, 2, 5, 240, 190, 140);
  // 腰带/腿
  fillRect(data, w, 3, 12, 6, 2, 60, 70, 110);
  fillRect(data, w, 3, 14, 2, 4, 30, 40, 90);
  fillRect(data, w, 7, 14, 2, 4, 30, 40, 90);
  return { name: '人物', width: w, height: h, data };
}

/** 20x14 半透明红条，左下角留 4x4 不透明标记，便于观察旋转 */
export function makeRedOverlay(w = 20, h = 14): GeneratedAsset {
  const data = makeCanvas(w, h);
  fillRect(data, w, 0, 0, w, h, RED_OVERLAY.r, RED_OVERLAY.g, RED_OVERLAY.b, RED_OVERLAY.a);
  fillRect(data, w, 0, 0, 4, 4, 255, 230, 90, 210);
  return { name: '半透明红层', width: w, height: h, data };
}

/** 确定性伪随机生成层：透明边、半透明菱形、左上双标记像素 */
export function makeGeneratedLayer(seed: number, w = 16, h = 16): GeneratedAsset {
  const data = makeCanvas(w, h);
  let state = (seed * 2654435761 + 0x9e3779b9) >>> 0;
  const next = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  const hue = next() % 360;
  const [r, g, b] = hslToRgb(hue / 360, 0.62, 0.55);
  const cx = w / 2 - 0.5;
  const cy = h / 2 - 0.5;
  const rad = Math.min(w, h) / 2 - 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = Math.abs(x - cx) + Math.abs(y - cy);
      if (d <= rad) {
        const a = d <= rad - 3 ? 220 : 130;
        setPx(data, w, x, y, r, g, b, a);
      }
    }
  }
  setPx(data, w, 1, 1, 255, 255, 255, 255);
  setPx(data, w, 2, 1, 0, 0, 0, 255);
  return { name: `生成图层 ${seed}`, width: w, height: h, data };
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h * 12) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

export interface DemoSourceSet {
  assets: Array<GeneratedAsset & { srcId: string }>;
  layers: LayerInput[];
  canvasW: number;
  canvasH: number;
  selectedId?: string;
}

/**
 * 示例工程：蓝底（内缩 4px，露出透明边）+ 人物 + 半透明红层。
 * 红层位于右下，既压在蓝底上，也越出画布右下角被裁切；
 * 移开/隐藏红层后，同一像素应露出下面的蓝底或透明画布。
 */
export function buildDemo(): DemoSourceSet {
  const assets = [
    { srcId: 'demo-blue', ...makeBlueBackground(56, 40) },
    { srcId: 'demo-character', ...makeCharacter(12, 18) },
    { srcId: 'demo-red', ...makeRedOverlay(20, 14) },
  ];
  const layers: LayerInput[] = [
    {
      name: '蓝底',
      srcId: 'demo-blue',
      srcName: '蓝底.png',
      imgW: 56,
      imgH: 40,
      x: 4,
      y: 4,
      rotation: 0,
      opacity: 1,
      visible: true,
    },
    {
      name: '人物',
      srcId: 'demo-character',
      srcName: '人物.png',
      imgW: 12,
      imgH: 18,
      x: 22,
      y: 16,
      rotation: 0,
      opacity: 1,
      visible: true,
    },
    {
      name: '半透明红层',
      srcId: 'demo-red',
      srcName: '半透明红层.png',
      imgW: 20,
      imgH: 14,
      x: 46,
      y: 32,
      rotation: 0,
      opacity: 1,
      visible: true,
    },
  ];
  return { assets, layers, canvasW: 64, canvasH: 48 };
}
