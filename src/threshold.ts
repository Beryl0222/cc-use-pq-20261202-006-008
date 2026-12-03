import { boolean, finite, integer, object, strict } from './contract.js';
import type { Setup } from './contract.js';

export type ViewFamily = 'direct-only' | 'oblique-only' | 'paired';

/** 一个阈值层的完整身份：响应类型 × 参与光路签名 × 回退级别。 */
export interface StratumKey {
  filter: string;
  direction: 'bright' | 'dark';
  /** 参与融合的相机位掩码（按标定相机顺序）。 */
  cameraMask: number;
  family: ViewFamily;
}

export interface ThresholdPolicy {
  /** 弱阈值分位数（在训练格的标准化响应上取）。 */
  weakQuantile: number;
  /** 强阈值分位数。 */
  strongQuantile: number;
  /** 精确层成立所需的最少独立物理试条数。 */
  minimumStrips: number;
  /** 精确层成立所需的最少有效样本格数。 */
  minimumCells: number;
  /** 留出集允许超过弱阈值的格比例（误报预算）。 */
  falseAlarmBudget: number;
  /** 是否允许同光路族回退（不同相机但同为直射/斜射/双路）。 */
  allowFamilyFallback: boolean;
  /** 是否允许同极性全局回退；全局回退永远不会借用另一极性。 */
  allowGlobalFallback: boolean;
  /** 每个层最少保留多少格进入留出集（按试条确定性切分）。 */
  holdoutStripCount: number;
  /** 弱阈值相对强阈值的最小间隔。 */
  minimumMargin: number;
}

export interface StratumRecord {
  key: string;
  filter: string;
  direction: 'bright' | 'dark';
  cameraMask: number;
  family: ViewFamily;
  level: 0 | 1 | 2;
  /** 来源层（回退时指向实际提供样本的层）。 */
  derivedFrom: string | null;
  weak: number;
  strong: number;
  /** 训练集中的独立物理试条数（同一采集只计一次）。 */
  trainingStrips: number;
  /** 训练集中的有效样本格数；完全缺测不计入。 */
  trainingCells: number;
  /** 留出试条数与留出格数。 */
  holdoutStrips: number;
  holdoutCells: number;
  /** 留出集超过弱/强阈值的格数（冻结前的误报证据）。 */
  holdoutWeakExceedances: number;
  holdoutStrongExceedances: number;
  /** 留出集观测到的误报率与预算的比较。 */
  holdoutFalseAlarmRate: number | null;
  withinBudget: boolean;
  /** 该层缺测（无可用响应）的格数，单列且不进入训练样本。 */
  missingCells: number;
}

export interface ThresholdProfile {
  id: string;
  setupId: string;
  setupHash: string;
  pipeline: string;
  createdAt: string;
  policy: ThresholdPolicy;
  strata: StratumRecord[];
  /** 参与校准的物理采集身份。 */
  materials: { acquisitionId: string; segment: string; stripId: string; role: 'calibration' }[];
  /** 校准用到的每个响应类型的总有效格与缺测格。 */
  totals: { filter: string; usableCells: number; missingCells: number; strips: number }[];
  frozen: true;
}

export const defaultPolicy: ThresholdPolicy = {
  weakQuantile: 0.95,
  strongQuantile: 0.99,
  minimumStrips: 2,
  minimumCells: 30,
  falseAlarmBudget: 0.01,
  allowFamilyFallback: true,
  allowGlobalFallback: true,
  holdoutStripCount: 1,
  minimumMargin: 0.25,
};

export function readPolicy(input: unknown): ThresholdPolicy {
  if (input === undefined) return { ...defaultPolicy };
  const data = object(input, 'policy');
  strict(data, 'policy', [
    'weakQuantile', 'strongQuantile', 'minimumStrips', 'minimumCells', 'falseAlarmBudget',
    'allowFamilyFallback', 'allowGlobalFallback', 'holdoutStripCount', 'minimumMargin',
  ]);
  const weakQuantile = finite(data.weakQuantile, 'policy.weakQuantile', 0.5, 0.9999);
  const strongQuantile = finite(data.strongQuantile, 'policy.strongQuantile', weakQuantile, 0.99999);
  return {
    weakQuantile,
    strongQuantile,
    minimumStrips: integer(data.minimumStrips, 'policy.minimumStrips', 1, 1000),
    minimumCells: integer(data.minimumCells, 'policy.minimumCells', 1, 1_000_000),
    falseAlarmBudget: finite(data.falseAlarmBudget, 'policy.falseAlarmBudget', 0, 1),
    allowFamilyFallback: boolean(data.allowFamilyFallback, 'policy.allowFamilyFallback'),
    allowGlobalFallback: boolean(data.allowGlobalFallback, 'policy.allowGlobalFallback'),
    holdoutStripCount: integer(data.holdoutStripCount, 'policy.holdoutStripCount', 0, 100),
    minimumMargin: finite(data.minimumMargin, 'policy.minimumMargin', 0, 1000),
  };
}

/** 依据标定相机顺序把相机位掩码翻译成参与光路族。 */
export function familyOf(setup: Setup, cameraMask: number): ViewFamily {
  let direct = false;
  let oblique = false;
  setup.cameras.forEach((camera, index) => {
    if (!(cameraMask & (1 << index))) return;
    if (camera.view === 'direct') direct = true;
    else oblique = true;
  });
  if (direct && oblique) return 'paired';
  if (direct) return 'direct-only';
  if (oblique) return 'oblique-only';
  return 'direct-only';
}

export function stratumKey(filter: string, cameraMask: number): string {
  return filter + ':mask=' + cameraMask;
}

export function describeKey(setup: Setup, filter: string, cameraMask: number): StratumKey {
  const direction = setup.filters.find(item => item.name === filter)?.direction ?? 'bright';
  return { filter, direction, cameraMask, family: familyOf(setup, cameraMask) };
}

/**
 * 解析一个格应使用的层。回退顺序固定且可追溯：
 * 0 精确（同响应类型、同参与相机位掩码）→
 * 1 同光路族（同为直射单路/斜射单路/双路）→
 * 2 同极性全局（只在同 direction 的层之间，绝不借用另一缺陷极性）→
 * 3 无证据。
 */
export function resolveStratum(
  profile: ThresholdProfile,
  filter: string,
  cameraMask: number,
  family: ViewFamily,
  direction: 'bright' | 'dark',
): { record: StratumRecord; level: 0 | 1 | 2 } | undefined {
  const exact = profile.strata.find(item =>
    item.filter === filter && item.cameraMask === cameraMask && item.level === 0);
  if (exact) return { record: exact, level: 0 };
  const familyLayer = profile.strata.find(item =>
    item.filter === filter && item.family === family && item.level === 1);
  if (familyLayer) return { record: familyLayer, level: 1 };
  const globalLayer = profile.strata.find(item =>
    item.filter === filter && item.direction === direction && item.level === 2);
  if (globalLayer) return { record: globalLayer, level: 2 };
  return undefined;
}

/** 线性插值分位数，输入会被排序但不修改原数组。 */
export function quantile(values: number[], q: number): number {
  if (!values.length) throw new RangeError('空样本无法计算分位数');
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}
