/**
 * 合成服务的无环境核心（供 Worker 适配层与单测共用）。
 * 状态：素材表、舞台缓存、上次层表、已呈现区域。
 */
import type { Layer, Rect } from '../model/types';
import type { IsolationStroke, RegionSeed, RegionSolution } from '../model/region';
import {
  blitStageRect,
  compositeFull,
  compositeTiles,
  createStage,
  layerBounds,
  mapIndex,
  tileSizeFor,
  type LayerPixels,
  type Stage,
} from '../engine/composite';
import { diffLayers } from '../engine/diff';
import { cropBytes, decodePng, encodePng } from '../engine/png';
import { blockedPixelsOf, solveRegion } from '../engine/region';
import { referenceComposite, runPixelCheck } from '../engine/verify';

export interface SourceEntry {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface ComposeResult {
  bytes: Uint8ClampedArray;
  presented: Rect;
  mode: 'full' | 'incremental';
  tiles: number;
  durationMs: number;
}

export interface ExportResult {
  png: Uint8Array;
  width: number;
  height: number;
  crop: Rect;
  durationMs: number;
  check: {
    pngBytes: number;
    redecoded: boolean;
    byteIdentical: boolean;
    opaquePixels: number;
    transparentPixels: number;
    partialPixels: number;
    edgeTransparentPixels: number;
    referenceMismatches: number;
    firstMismatch: { x: number; y: number } | null;
    overlapPixels: number;
    fullyTransparent: boolean;
  };
}

export class MissingSourcesError extends Error {
  constructor(public missing: string[]) {
    super(`缺少素材：${missing.join(', ')}`);
  }
}

export class ComposeCore {
  private sources = new Map<string, SourceEntry>();
  private stage: Stage | null = null;
  private stageW = 0;
  private stageH = 0;
  private presented: Rect | null = null;
  private lastLayers: Layer[] | null = null;

  reset(): void {
    this.sources.clear();
    this.stage = null;
    this.stageW = 0;
    this.stageH = 0;
    this.presented = null;
    this.lastLayers = null;
  }

  loadSources(items: Array<{ srcId: string; width: number; height: number; data: ArrayBuffer }>): string[] {
    const ids: string[] = [];
    for (const s of items) {
      this.sources.set(s.srcId, {
        width: s.width,
        height: s.height,
        data: new Uint8ClampedArray(s.data),
      });
      ids.push(s.srcId);
    }
    return ids;
  }

  hasSource(id: string): boolean {
    return this.sources.has(id);
  }

  get sourceCount(): number {
    return this.sources.size;
  }

  private missing(layers: Layer[]): string[] {
    const miss = new Set<string>();
    for (const l of layers) if (!this.sources.has(l.srcId)) miss.add(l.srcId);
    return [...miss];
  }

  private layerPixels(layers: Layer[]): LayerPixels[] {
    const out: LayerPixels[] = [];
    for (const layer of layers) {
      const s = this.sources.get(layer.srcId);
      if (!s) continue;
      if (layer.imgW !== s.width || layer.imgH !== s.height) {
        throw new Error(
          `图层「${layer.name}」记录的尺寸 ${layer.imgW}x${layer.imgH} 与素材 ${s.width}x${s.height} 不符`,
        );
      }
      out.push({ layer, data: s.data });
    }
    return out;
  }

  private ensureStage(w: number, h: number): Stage {
    if (!this.stage || this.stageW !== w || this.stageH !== h) {
      this.stage = createStage(w, h);
      this.stageW = w;
      this.stageH = h;
      this.presented = null;
      this.lastLayers = null;
    }
    return this.stage;
  }

  get stageBytes(): Uint8ClampedArray | null {
    return this.stage ? this.stage.bytes : null;
  }

  private countTiles(w: number, h: number, rect: Rect): number {
    const ts = tileSizeFor(w, h);
    const x0 = Math.floor(Math.max(0, rect.x) / ts);
    const y0 = Math.floor(Math.max(0, rect.y) / ts);
    const x1 = Math.ceil(Math.min(w, rect.x + rect.w) / ts);
    const y1 = Math.ceil(Math.min(h, rect.y + rect.h) / ts);
    return Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  }

  compose(
    width: number,
    height: number,
    layers: Layer[],
    mode: 'auto' | 'full' = 'auto',
  ): ComposeResult {
    const miss = this.missing(layers);
    if (miss.length) throw new MissingSourcesError(miss);
    const t0 = performance.now();
    const st = this.ensureStage(width, height);
    const pixels = this.layerPixels(layers);
    let used: 'full' | 'incremental';
    let presented: Rect;
    if (mode === 'full' || !this.presented || !this.lastLayers) {
      compositeFull(width, height, pixels, st);
      used = 'full';
      presented = { x: 0, y: 0, w: width, h: height };
    } else {
      const dirty = diffLayers(this.lastLayers, layers, width, height);
      presented = compositeTiles(width, height, pixels, st, dirty);
      used = 'incremental';
    }
    this.lastLayers = layers.map((l) => ({ ...l }));
    this.presented = presented;
    const bytes = new Uint8ClampedArray(st.bytes.length);
    bytes.set(st.bytes);
    return {
      bytes,
      presented,
      mode: used,
      tiles: this.countTiles(width, height, presented),
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  check(width: number, height: number, layers: Layer[]) {
    const miss = this.missing(layers);
    if (miss.length || !this.stage) throw new MissingSourcesError(miss);
    return runPixelCheck(width, height, this.layerPixels(layers), this.stage.bytes);
  }

  /**
   * 区域稿分区求解：只读分析图素材的原始 RGBA（不读舞台合成色）。
   * 求解结果是纯派生数据；结构签名变化（种子/笔迹/源像素）后由调用方丢弃旧结果。
   */
  solveRegion(params: {
    draftId: string;
    srcId: string;
    width: number;
    height: number;
    seeds: RegionSeed[];
    strokes: IsolationStroke[];
    mode: 'multi' | 'fields';
    structureSig: string;
  }): RegionSolution {
    const src = this.sources.get(params.srcId);
    if (!src) throw new MissingSourcesError([params.srcId]);
    if (src.width !== params.width || src.height !== params.height) {
      throw new Error(
        `区域稿分析图尺寸不符：素材 ${src.width}x${src.height}，稿 ${params.width}x${params.height}`,
      );
    }
    const blocked = blockedPixelsOf({
      strokes: params.strokes,
      width: params.width,
      height: params.height,
    });
    return solveRegion({
      data: src.data,
      width: params.width,
      height: params.height,
      seeds: params.seeds,
      blocked,
      mode: params.mode,
      draftId: params.draftId,
      structureSig: params.structureSig,
    });
  }

  exportImage(
    doc: { canvasW: number; canvasH: number; layers: Layer[] },
    crop: Rect,
  ): ExportResult {
    const miss = this.missing(doc.layers);
    if (miss.length) throw new MissingSourcesError(miss);
    const t0 = performance.now();
    const W = doc.canvasW;
    const H = doc.canvasH;
    const pixels = this.layerPixels(doc.layers);
    // 冻结：独立舞台，避免交互缓存干扰
    const frozen = createStage(W, H);
    const ts = tileSizeFor(W, H);
    for (let ty = 0; ty < H; ty += ts) {
      for (let tx = 0; tx < W; tx += ts) {
        blitStageRect(frozen, W, H, pixels, {
          x: tx,
          y: ty,
          w: Math.min(ts, W - tx),
          h: Math.min(ts, H - ty),
        });
      }
    }
    const x = Math.max(0, Math.min(W - 1, Math.round(crop.x)));
    const y = Math.max(0, Math.min(H - 1, Math.round(crop.y)));
    const w = Math.max(0, Math.min(W - x, Math.round(crop.w)));
    const h = Math.max(0, Math.min(H - y, Math.round(crop.h)));
    if (w <= 0 || h <= 0) throw new Error('裁切窗口为空，无法导出');
    const rect: Rect = { x, y, w, h };
    const cropped =
      rect.x === 0 && rect.y === 0 && rect.w === W && rect.h === H
        ? frozen.bytes.slice()
        : cropBytes(frozen.bytes, W, rect);
    const png = encodePng(cropped, rect.w, rect.h);
    const rd = decodePng(png);
    let byteIdentical = rd.width === rect.w && rd.height === rect.h && rd.data.length === cropped.length;
    if (byteIdentical) {
      for (let i = 0; i < cropped.length; i++) {
        if (rd.data[i] !== cropped[i]) {
          byteIdentical = false;
          break;
        }
      }
    }
    let opaquePixels = 0;
    let transparentPixels = 0;
    let partialPixels = 0;
    let edgeTransparentPixels = 0;
    for (let yy = 0; yy < h; yy++) {
      for (let xx = 0; xx < w; xx++) {
        const a = rd.data[(yy * w + xx) * 4 + 3];
        if (a === 255) opaquePixels++;
        else if (a === 0) transparentPixels++;
        else partialPixels++;
        if ((xx === 0 || yy === 0 || xx === w - 1 || yy === h - 1) && a === 0) edgeTransparentPixels++;
      }
    }
    const reference = referenceComposite(W, H, pixels);
    let referenceMismatches = 0;
    let firstMismatch: { x: number; y: number } | null = null;
    for (let yy = 0; yy < h; yy++) {
      for (let xx = 0; xx < w; xx++) {
        const gx = rect.x + xx;
        const gy = rect.y + yy;
        const oi = (yy * w + xx) * 4;
        const ri = (gy * W + gx) * 4;
        if (
          rd.data[oi] !== reference[ri] ||
          rd.data[oi + 1] !== reference[ri + 1] ||
          rd.data[oi + 2] !== reference[ri + 2] ||
          rd.data[oi + 3] !== reference[ri + 3]
        ) {
          referenceMismatches++;
          if (!firstMismatch) firstMismatch = { x: gx, y: gy };
        }
      }
    }
    let overlapPixels = 0;
    for (let yy = 0; yy < h; yy++) {
      for (let xx = 0; xx < w; xx++) {
        const gx = rect.x + xx;
        const gy = rect.y + yy;
        let contributors = 0;
        for (const { layer, data } of pixels) {
          if (!layer.visible || layer.opacity <= 0) continue;
          const b = layerBounds(layer, W, H);
          if (gx < b.x || gy < b.y || gx >= b.x + b.w || gy >= b.y + b.h) continue;
          const i = mapIndex(gx - layer.x, gy - layer.y, layer.imgW, layer.imgH, layer.rotation);
          if (data[i * 4 + 3] === 0) continue;
          contributors++;
          if (contributors >= 2) break;
        }
        if (contributors >= 2) overlapPixels++;
      }
    }
    return {
      png,
      width: w,
      height: h,
      crop: rect,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      check: {
        pngBytes: png.length,
        redecoded: true,
        byteIdentical,
        opaquePixels,
        transparentPixels,
        partialPixels,
        edgeTransparentPixels,
        referenceMismatches,
        firstMismatch,
        overlapPixels,
        fullyTransparent: transparentPixels === w * h,
      },
    };
  }
}
