/**
 * 多种子区域稿模型。
 *
 * 坐标约定：种子与隔离笔迹都存放在“分析图局部像素坐标系”内——
 * 像素 (x,y) 的中心为整数点 (x,y)，其闭方格为
 * [x-0.5,x+0.5] × [y-0.5,y+0.5]。源图本身保持不动，
 * 区域稿只保存种子、笔迹、源像素版本、色表与确认映射，不保存源字节。
 */
import type { Rotation } from './types';

export interface RegionRgba {
  r: number;
  g: number;
  b: number;
  /** 0..255 整数 */
  a: number;
}

export interface RegionPoint {
  x: number;
  y: number;
}

/** 带稳定编号的种子。transparent=true 表示“保留透明”种子，同样参与分区竞争。 */
export interface RegionSeed {
  /** 稿内唯一稳定编号（正整数），同值平局时编号小者胜 */
  id: number;
  /** 局部像素整数坐标 */
  x: number;
  y: number;
  /** true：该区域输出透明；false：按 color 输出 */
  transparent: boolean;
  /** 区域色表条目；transparent 为 true 时不参与着色 */
  color: RegionRgba;
}

/** 隔离笔笔迹：局部坐标系下的折线，逐段阻断与其相交的闭像素方格。 */
export interface IsolationStroke {
  id: string;
  points: RegionPoint[];
}

/** 确认时记录的源层变换快照（平移 + 直角旋转）。 */
export interface RegionConfirmSnapshot {
  x: number;
  y: number;
  rotation: Rotation;
  intensity: number;
  /** 确认时标签对应的结构版本（种子/笔迹/源像素版本的签名） */
  structureSig: string;
  /** 确认时色表与强度的签名；只改填色也需重新确认才替换结果层 */
  colorSig: string;
}

/**
 * 区域稿。labels/distances 是派生计算结果，不进文档、不进历史，
 * 由 Worker 按 (epoch, revision) 守卫异步求解，晚到结果作废。
 */
export interface RegionDraft {
  id: string;
  name: string;
  /** 作为分析图的图层 ID */
  sourceLayerId: string;
  /** 源像素版本：srcId + 字节哈希，源像素变化即旧距离场全部作废 */
  sourceVersion: string;
  /** 分析图局部尺寸（= 源素材尺寸，不受旋转影响） */
  width: number;
  height: number;
  seeds: RegionSeed[];
  strokes: IsolationStroke[];
  /** 预览/输出强度 0..1，只改填色，不触发重求标签 */
  intensity: number;
  /** 区域稿开关：关闭后其结果层一并隐藏 */
  visible: boolean;
  /** 确认快照；null 表示尚未确认（没有结果层） */
  confirm: RegionConfirmSnapshot | null;
  /** 该区域稿自己的结果层 ID（确认后存在，重复确认只替换不新增） */
  resultLayerId: string | null;
  /** 结果层当前素材 ID（每次确认换新，保证 Worker 重载与差分标脏） */
  resultSrcId: string | null;
  /** 结果素材序号，用于生成确定性的唯一 srcId */
  resultSrcSeq: number;
  /** 下一个稳定种子号 */
  nextSeedId: number;
  /** 下一个笔迹 ID 序号 */
  nextStrokeSeq: number;
}

/** 一次分区求解的算法统计（题面要求记录距离存量与松弛边次数）。 */
export interface RegionSolveStats {
  mode: 'multi' | 'fields';
  /** 至少被一个种子到达的像素数（首次访问量） */
  reached: number;
  /** 不可达像素数 */
  unreached: number;
  /** 距离存量：multi 为一份距离场的有限条目数；fields 为各场有限条目数之和 */
  distanceStorage: number;
  /** 真正改写距离或标签的松弛次数 */
  relaxations: number;
  /** 检查过的邻边总数（含未改写） */
  edgesExamined: number;
  /** 平局改标签次数（仅 multi 统计） */
  tieRelabels: number;
  durationMs: number;
}

export interface RegionSolution {
  draftId: string;
  /** 每个像素的胜选种子号；-1 表示无任何种子可达，不填 */
  labels: Int32Array;
  /** 每个像素的最小总路径代价（整数）；-1 表示不可达 */
  distances: Int32Array;
  stats: RegionSolveStats;
  /** 求解依据的结构签名，过期即不可复用 */
  structureSig: string;
}
