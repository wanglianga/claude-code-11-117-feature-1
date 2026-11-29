/**
 * 文档模型：坐标一律为整数画布像素。
 * layers 数组顺序即叠放顺序：索引 0 在最底层，末尾在最上层。
 */
import type { RegionDraft } from './region';

export type Rotation = 0 | 90 | 180 | 270;

/** full：整布重画；incremental：只重算与变化相交的分块 */
export type CompositeMode = 'full' | 'incremental';

export type EditorTool = 'select' | 'crop';

export interface Layer {
  id: string;
  name: string;
  srcId: string;
  srcName: string;
  /** 素材原始像素尺寸（未旋转） */
  imgW: number;
  imgH: number;
  /** 旋转后图层包围盒左上角，画布整数坐标 */
  x: number;
  y: number;
  /** 直角旋转，顺时针 */
  rotation: Rotation;
  /** 0..1 */
  opacity: number;
  visible: boolean;
  /** 区域稿结果层：记录所属区域稿 ID，普通层无此字段 */
  regionDraftId?: string;
}

/** 裁切窗口（输出窗口）。confirmed=false 时仅是预览窗口，不改画布与素材。 */
export interface CropState {
  x: number;
  y: number;
  w: number;
  h: number;
  confirmed: boolean;
}

export interface DocState {
  canvasW: number;
  canvasH: number;
  layers: Layer[];
  selectedId: string | null;
  crop: CropState;
  /** 多种子区域稿；结果层以普通 Layer 形式存在于 layers 中并以 regionDraftId 关联 */
  regionDrafts: RegionDraft[];
  /** 当前激活的区域稿 ID（舞台工具作用对象）；null 表示未在编辑区域稿 */
  activeRegionId: string | null;
}

export interface ProjectMeta {
  format: 'pixel-lab-project';
  version: 1;
  savedAt: string;
  doc: DocState;
}

export interface SourceMeta {
  id: string;
  name: string;
  w: number;
  h: number;
  createdAt: string;
}

export interface PixelSource {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayerInput {
  name: string;
  srcId: string;
  srcName: string;
  imgW: number;
  imgH: number;
  x: number;
  y: number;
  rotation?: Rotation;
  opacity?: number;
  visible?: boolean;
}

export const EMPTY_RECT: Rect = { x: 0, y: 0, w: 0, h: 0 };
