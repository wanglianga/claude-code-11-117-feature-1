import type { Rect } from '../model/types';

export function isRectEmpty(r: Rect): boolean {
  return r.w <= 0 || r.h <= 0;
}

export function rectArea(r: Rect): number {
  return isRectEmpty(r) ? 0 : r.w * r.h;
}

export function intersectRect(a: Rect, b: Rect): Rect {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  if (x2 <= x1 || y2 <= y1) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function unionRect(a: Rect, b: Rect): Rect {
  if (isRectEmpty(a)) return { ...b };
  if (isRectEmpty(b)) return { ...a };
  const x1 = Math.min(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const x2 = Math.max(a.x + a.w, b.x + b.w);
  const y2 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function rectEquals(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

export function clampRect(r: Rect, w: number, h: number): Rect {
  const x1 = Math.max(0, Math.min(w, r.x));
  const y1 = Math.max(0, Math.min(h, r.y));
  const x2 = Math.max(x1, Math.min(w, r.x + r.w));
  const y2 = Math.max(y1, Math.min(h, r.y + r.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** 以画布为边界的矩形是否完全落在画布内 */
export function containsRect(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h
  );
}
