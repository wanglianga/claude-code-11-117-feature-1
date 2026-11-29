/**
 * 层表差分：给出“旧层表 → 新层表”在画布上的影响区域。
 * 影响区域之外的像素，增量合成不触碰，因此必须保证计算完整：
 * 位置、旋转、可见性、透明度、素材尺寸变化都计入新旧包围盒；
 * 层序变化计入所有序号变动的图层包围盒。
 * 名称等纯元数据变化不影响像素，不产生脏区。
 */
import type { Layer, Rect } from '../model/types';
import { intersectRect, isRectEmpty } from './geometry';
import { rotatedBox } from './composite';

const PIXEL_FIELDS = ['x', 'y', 'rotation', 'opacity', 'visible', 'imgW', 'imgH', 'srcId'] as const;

function union(a: Rect, b: Rect): Rect {
  if (isRectEmpty(a)) return { ...b };
  if (isRectEmpty(b)) return { ...a };
  const x1 = Math.min(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const x2 = Math.max(a.x + a.w, b.x + b.w);
  const y2 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function clip(r: Rect, w: number, h: number): Rect {
  return intersectRect(r, { x: 0, y: 0, w, h });
}

function pixelEqual(a: Layer, b: Layer): boolean {
  for (const f of PIXEL_FIELDS) {
    if (a[f] !== b[f]) return false;
  }
  return true;
}

export function diffLayers(
  prev: Layer[] | null,
  next: Layer[],
  W: number,
  H: number,
): Rect {
  if (!prev) return { x: 0, y: 0, w: W, h: H };
  let area: Rect = { x: 0, y: 0, w: 0, h: 0 };
  const prevMap = new Map(prev.map((l) => [l.id, l]));
  const nextMap = new Map(next.map((l) => [l.id, l]));

  for (const [id, l] of prevMap) {
    const n = nextMap.get(id);
    if (!n) area = union(area, clip(rotatedBox(l), W, H));
  }
  for (const [id, n] of nextMap) {
    const o = prevMap.get(id);
    if (!o) {
      area = union(area, clip(rotatedBox(n), W, H));
    } else if (!pixelEqual(o, n)) {
      area = union(area, clip(rotatedBox(o), W, H));
      area = union(area, clip(rotatedBox(n), W, H));
    }
  }

  // 层序变化：仅“前后都存在且序号改变”的层需要重算；
  // 增删层本身已按各自包围盒计入，无需再波及未换位的其它层。
  const prevIndex = new Map(prev.map((l, i) => [l.id, i]));
  const nextIndex = new Map(next.map((l, i) => [l.id, i]));
  const shifted: Layer[] = [];
  for (const [id, o] of prevMap) {
    const n = nextMap.get(id);
    if (!n) continue;
    if (prevIndex.get(id) !== nextIndex.get(id)) {
      shifted.push(o);
      shifted.push(n);
    }
  }
  for (const l of shifted) area = union(area, clip(rotatedBox(l), W, H));
  return area;
}
