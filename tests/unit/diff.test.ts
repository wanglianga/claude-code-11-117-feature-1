import { describe, expect, it } from 'vitest';
import { diffLayers } from '../../src/engine/diff';
import type { Layer } from '../../src/model/types';

const W = 32;
const H = 24;

function layer(id: string, extra: Partial<Layer> = {}): Layer {
  return {
    id,
    name: id,
    srcId: 's',
    srcName: 's.png',
    imgW: 4,
    imgH: 3,
    x: 0,
    y: 0,
    rotation: 0,
    opacity: 1,
    visible: true,
    ...extra,
  };
}

describe('层表差分（影响区域）', () => {
  it('N 为 null → 整布', () => {
    expect(diffLayers(null, [layer('a')], W, H)).toEqual({ x: 0, y: 0, w: W, h: H });
  });

  it('无变化 → 空区域', () => {
    const a = layer('a', { x: 4, y: 4 });
    expect(diffLayers([a], [{ ...a }], W, H)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
  });

  it('纯名称变化不影响像素', () => {
    const a = layer('a', { x: 4, y: 4 });
    const b = { ...a, name: '改名' };
    expect(diffLayers([a], [b], W, H)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
  });

  it('移动 = 旧位置 ∪ 新位置', () => {
    const a = layer('a', { x: 0, y: 0 });
    const b = layer('a', { x: 20, y: 10 });
    expect(diffLayers([a], [b], W, H)).toEqual({ x: 0, y: 0, w: 24, h: 13 });
  });

  it('旋转计入新旧包围盒（尺寸互换）', () => {
    const a = layer('a', { x: 4, y: 4, imgW: 6, imgH: 2 });
    const b = { ...a, rotation: 90 as const };
    // 旧 6x2，新 2x6
    expect(diffLayers([a], [b], W, H)).toEqual({ x: 4, y: 4, w: 6, h: 6 });
  });

  it('隐藏图层：只计入旧包围盒', () => {
    const a = layer('a', { x: 4, y: 4 });
    const b = { ...a, visible: false };
    expect(diffLayers([a], [b], W, H)).toEqual({ x: 4, y: 4, w: 4, h: 3 });
  });

  it('透明度 0：只计入旧包围盒', () => {
    const a = layer('a', { x: 4, y: 4 });
    const b = { ...a, opacity: 0 };
    expect(diffLayers([a], [b], W, H)).toEqual({ x: 4, y: 4, w: 4, h: 3 });
  });

  it('层序变化：所有序号变化图层的包围盒都计入', () => {
    const a = layer('a', { x: 0, y: 0 });
    const b = layer('b', { x: 20, y: 10 });
    const d = diffLayers([a, b], [b, a], W, H);
    expect(d).toEqual({ x: 0, y: 0, w: 24, h: 13 });
  });

  it('删层 / 加层计入相应包围盒', () => {
    const a = layer('a', { x: 0, y: 0 });
    const b = layer('b', { x: 20, y: 10 });
    expect(diffLayers([a, b], [a], W, H)).toEqual({ x: 20, y: 10, w: 4, h: 3 });
    expect(diffLayers([a], [a, b], W, H)).toEqual({ x: 20, y: 10, w: 4, h: 3 });
  });

  it('越界包围盒被裁到画布', () => {
    const a = layer('a', { x: 28, y: 20 });
    const b = layer('a', { x: 28, y: 20, visible: false });
    expect(diffLayers([a], [b], W, H)).toEqual({ x: 28, y: 20, w: 4, h: 3 });
  });

  it('完全移出画布：空区域的图不产生脏区', () => {
    const a = layer('a', { x: 100, y: 100 });
    const b = layer('a', { x: 100, y: 100, visible: false });
    expect(diffLayers([a], [b], W, H)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
  });
});
