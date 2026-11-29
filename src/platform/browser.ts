/**
 * 平台相关的少量 IO：项目内所有颜色计算均在文档编码空间完成，
 * 浏览器画布仅用于把已算好的 RGBA 字节上屏/导出，禁止再做二次合成。
 */

export type Rgba = [number, number, number, number];

export interface DecodedSource {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  /** 便于展示的原始 PNG 字节（不参与合成） */
  png: Uint8Array;
}

export interface Point {
  x: number;
  y: number;
}

/** 浏览器：用画布把 PNG 解码成 RGBA 字节（原生 libpng 完成，字节不改动） */
export async function decodePngInBrowser(file: Blob): Promise<DecodedSource> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const bitmap = await createImageBitmap(new Blob([buf], { type: 'image/png' }), {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('2D canvas 不可用');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return {
      data: new Uint8ClampedArray(img.data),
      width: canvas.width,
      height: canvas.height,
      png: buf,
    };
  } finally {
    bitmap.close();
  }
}

/** 把文档字节按整数倍缩放绘制到画布（用于舞台预览），关闭平滑以保证像素边界 */
export function paintScaled(
  ctx: CanvasRenderingContext2D,
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  scale: number,
): void {
  const img = new ImageData(new Uint8ClampedArray(src), sw, sh);
  const tmp = document.createElement('canvas');
  tmp.width = sw;
  tmp.height = sh;
  const tctx = tmp.getContext('2d');
  if (!tctx) throw new Error('2D canvas 不可用');
  tctx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, sw * scale, sh * scale);
  ctx.drawImage(tmp, 0, 0, sw, sh, 0, 0, sw * scale, sh * scale);
}

export function bytesToBlob(bytes: Uint8Array, type = 'image/png'): Blob {
  return new Blob([bytes.slice().buffer as ArrayBuffer], { type });
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** FNV-1a over bytes：用于测试钩子比对舞台字节 */
export function hashBytes(bytes: Uint8ClampedArray | Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function bytesToDataUrl(bytes: Uint8Array, type = 'image/png'): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunk)));
  }
  return `data:${type};base64,${btoa(bin)}`;
}
