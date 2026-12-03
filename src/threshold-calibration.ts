import { createHash } from 'node:crypto';
import { InputError } from './contract.js';
import type { Setup, Strip } from './contract.js';
import { inspect } from './inspect.js';
import type { Inspection } from './inspect.js';
import {
  quantile, stratumKey, familyOf,
} from './threshold.js';
import type {
  StratumRecord, ThresholdPolicy, ThresholdProfile, ViewFamily,
} from './threshold.js';
import type { MaterialOrigin } from './provenance.js';

export const thresholdPipeline = 'threshold-profile-v1';

interface CellSample {
  filter: string;
  cameraMask: number;
  score: number;
}

interface StripBundle {
  strip: Strip;
  origin: MaterialOrigin;
  inspection: Inspection;
  samples: CellSample[];
  /** 该试条每个响应类型上完全缺测（无可用响应）的格数；这些格不进入噪声样本。 */
  missing: Map<string, number>;
}

/** 确定性切分：按采集身份排序，最后 holdoutStripCount 条进入留出集，与文件名无关。 */
export function splitStrips<T extends { origin: MaterialOrigin }>(
  bundles: T[], holdout: number,
): { train: T[]; held: T[] } {
  const ordered = [...bundles].sort((a, b) =>
    a.origin.acquisitionId.localeCompare(b.origin.acquisitionId, 'en') ||
    a.origin.segment.localeCompare(b.origin.segment, 'en'));
  const count = Math.min(holdout, Math.max(0, ordered.length - 1));
  return { train: ordered.slice(0, ordered.length - count), held: ordered.slice(ordered.length - count) };
}

function collect(setup: Setup, strip: Strip, origin: MaterialOrigin): StripBundle {
  const inspection = inspect(setup, strip);
  const samples: CellSample[] = [];
  const missing = new Map<string, number>();
  for (const response of inspection.responseObjects) {
    const { field, standardized, filter } = response;
    let missingCount = 0;
    for (let i = 0; i < field.values.length; i++) {
      if (!field.available[i]) {
        // 完全缺测（遮挡、停用、饱和、覆盖不足、双路冲突、背景不足、卷积不可用）不进样本。
        missingCount++;
        continue;
      }
      samples.push({ filter: filter.name, cameraMask: field.cameras[i], score: standardized[i] });
    }
    missing.set(filter.name, missingCount);
  }
  return { strip, origin, inspection, samples, missing };
}

interface RawStratum {
  filter: string;
  cameraMask: number;
  family: ViewFamily;
  direction: StratumRecord['direction'];
  scores: number[];
  strips: Set<string>;
  heldScores: number[];
  heldStrips: Set<string>;
}

function newRaw(setup: Setup, filter: string, cameraMask: number): RawStratum {
  const spec = setup.filters.find(item => item.name === filter)!;
  return {
    filter,
    cameraMask,
    family: familyOf(setup, cameraMask),
    direction: spec.direction,
    scores: [],
    strips: new Set(),
    heldScores: [],
    heldStrips: new Set(),
  };
}

function buildExact(setup: Setup, bundles: StripBundle[], held: StripBundle[]) {
  const strata = new Map<string, RawStratum>();
  const missingByFilter = new Map<string, number>();
  const obtain = (filter: string, mask: number) => {
    const key = stratumKey(filter, mask);
    let raw = strata.get(key);
    if (!raw) {
      raw = newRaw(setup, filter, mask);
      strata.set(key, raw);
    }
    return raw;
  };
  const consume = (bundle: StripBundle, heldOut: boolean) => {
    for (const sample of bundle.samples) {
      const raw = obtain(sample.filter, sample.cameraMask);
      if (heldOut) {
        raw.heldScores.push(sample.score);
        raw.heldStrips.add(bundle.origin.acquisitionId);
      } else {
        raw.scores.push(sample.score);
        raw.strips.add(bundle.origin.acquisitionId);
      }
    }
    for (const [filter, count] of bundle.missing) {
      missingByFilter.set(filter, (missingByFilter.get(filter) ?? 0) + count);
    }
  };
  bundles.forEach(bundle => consume(bundle, false));
  held.forEach(bundle => consume(bundle, true));
  return { strata, missingByFilter };
}

function thresholds(scores: number[], policy: ThresholdPolicy) {
  const weak = quantile(scores, policy.weakQuantile);
  const strong = Math.max(quantile(scores, policy.strongQuantile), weak + policy.minimumMargin);
  return { weak, strong };
}

function holdoutStats(raw: RawStratum, weak: number, strong: number, policy: ThresholdPolicy) {
  const weakExceed = raw.heldScores.filter(score => score >= weak).length;
  const strongExceed = raw.heldScores.filter(score => score >= strong).length;
  const rate = raw.heldScores.length ? weakExceed / raw.heldScores.length : null;
  return {
    holdoutWeakExceedances: weakExceed,
    holdoutStrongExceedances: strongExceed,
    holdoutFalseAlarmRate: rate,
    withinBudget: rate === null || rate <= policy.falseAlarmBudget + 1e-12,
  };
}

function exactRecord(key: string, raw: RawStratum, policy: ThresholdPolicy): StratumRecord | undefined {
  const supported = raw.strips.size >= policy.minimumStrips && raw.scores.length >= policy.minimumCells;
  if (!supported) return undefined;
  const { weak, strong } = thresholds(raw.scores, policy);
  return {
    key,
    filter: raw.filter,
    direction: raw.direction,
    cameraMask: raw.cameraMask,
    family: raw.family,
    level: 0,
    derivedFrom: null,
    weak,
    strong,
    trainingStrips: raw.strips.size,
    trainingCells: raw.scores.length,
    holdoutStrips: raw.heldStrips.size,
    holdoutCells: raw.heldScores.length,
    ...holdoutStats(raw, weak, strong, policy),
    missingCells: 0,
  };
}

function poolRecord(
  filter: string,
  direction: StratumRecord['direction'],
  family: ViewFamily,
  level: 1 | 2,
  members: RawStratum[],
  policy: ThresholdPolicy,
): StratumRecord | undefined {
  const scores = members.flatMap(item => item.scores);
  if (!scores.length) return undefined;
  const strips = new Set(members.flatMap(item => [...item.strips]));
  const heldScores = members.flatMap(item => item.heldScores);
  const heldStrips = new Set(members.flatMap(item => [...item.heldStrips]));
  const { weak, strong } = thresholds(scores, policy);
  const weakExceed = heldScores.filter(score => score >= weak).length;
  const strongExceed = heldScores.filter(score => score >= strong).length;
  const rate = heldScores.length ? weakExceed / heldScores.length : null;
  return {
    key: level === 1 ? `${filter}:family=${family}` : `${filter}:global`,
    filter,
    direction,
    cameraMask: 0,
    family,
    level,
    derivedFrom: members.map(item => stratumKey(item.filter, item.cameraMask)).join('|') || null,
    weak,
    strong,
    trainingStrips: strips.size,
    trainingCells: scores.length,
    holdoutStrips: heldStrips.size,
    holdoutCells: heldScores.length,
    holdoutWeakExceedances: weakExceed,
    holdoutStrongExceedances: strongExceed,
    holdoutFalseAlarmRate: rate,
    withinBudget: rate === null || rate <= policy.falseAlarmBudget + 1e-12,
    missingCells: 0,
  };
}

/**
 * 回退层只从"未被精确层支持"的原始样本构建，同一物理格不会在两层中被重复计入支持；
 * 同族回退与全局回退都保持在同一响应类型（同极性）内，绝不借用另一缺陷极性的样本。
 */
function fallbackRecords(
  setup: Setup,
  exact: Map<string, StratumRecord>,
  raw: Map<string, RawStratum>,
  policy: ThresholdPolicy,
): StratumRecord[] {
  const records: StratumRecord[] = [];
  for (const spec of setup.filters) {
    const filter = spec.name;
    const unsupported = [...raw.values()].filter(item =>
      item.filter === filter && !exact.has(stratumKey(item.filter, item.cameraMask)));
    const families: ViewFamily[] = ['direct-only', 'oblique-only', 'paired'];
    const consumedKeys = new Set<string>();
    if (policy.allowFamilyFallback) {
      for (const family of families) {
        const members = unsupported.filter(item => item.family === family);
        const record = poolRecord(filter, spec.direction, family, 1, members, policy);
        if (!record) continue;
        records.push(record);
        members.forEach(item => consumedKeys.add(stratumKey(item.filter, item.cameraMask)));
      }
    }
    if (policy.allowGlobalFallback) {
      const members = unsupported.filter(item => !consumedKeys.has(stratumKey(item.filter, item.cameraMask)));
      const record = poolRecord(filter, spec.direction, 'paired', 2, members, policy);
      if (record) records.push(record);
    }
  }
  return records;
}

export interface CalibrationInput {
  id: string;
  setup: Setup;
  setupHash: string;
  strips: Strip[];
  origins: MaterialOrigin[];
  policy: ThresholdPolicy;
  now?: Date;
}

export function buildThresholdProfile(input: CalibrationInput): {
  profile: ThresholdProfile;
  inspections: Inspection[];
} {
  if (!input.strips.length) throw new InputError('strips', '校准至少需要一段空白试条');
  if (input.strips.length !== input.origins.length) {
    throw new InputError('strips', '每段试条都要登记采集身份');
  }
  const bundles = input.strips.map((strip, index) => collect(input.setup, strip, input.origins[index]));
  const { train, held } = splitStrips(bundles, input.policy.holdoutStripCount);
  if (!train.length) throw new InputError('policy.holdoutStripCount', '留出试条不能占满全部校准材料');
  const { strata: raw, missingByFilter } = buildExact(input.setup, train, held);
  const exact = new Map<string, StratumRecord>();
  for (const [key, item] of raw) {
    const record = exactRecord(key, item, input.policy);
    if (record) exact.set(key, record);
  }
  const strata = [...exact.values(), ...fallbackRecords(input.setup, exact, raw, input.policy)];
  const totals = input.setup.filters.map(filter => {
    const relevant = [...raw.values()].filter(item => item.filter === filter.name);
    return {
      filter: filter.name,
      usableCells: relevant.reduce((sum, item) => sum + item.scores.length + item.heldScores.length, 0),
      missingCells: missingByFilter.get(filter.name) ?? 0,
      strips: new Set(relevant.flatMap(item => [...item.strips, ...item.heldStrips])).size,
    };
  });
  const profile: ThresholdProfile = {
    id: input.id,
    setupId: input.setup.id,
    setupHash: input.setupHash,
    pipeline: thresholdPipeline,
    createdAt: (input.now ?? new Date(0)).toISOString(),
    policy: input.policy,
    strata,
    materials: bundles.map(bundle => ({
      acquisitionId: bundle.origin.acquisitionId,
      segment: bundle.origin.segment,
      stripId: bundle.strip.id,
      role: 'calibration' as const,
    })),
    totals,
    frozen: true,
  };
  return { profile, inspections: bundles.map(bundle => bundle.inspection) };
}

export function profilePayload(profile: ThresholdProfile): string {
  return JSON.stringify(profile);
}

/** 指纹只覆盖决定阈值的内容，不含登记时间，保证同输入重放得到同一指纹。 */
export function canonicalProfileContent(profile: ThresholdProfile): string {
  const { createdAt, ...content } = profile;
  void createdAt;
  return JSON.stringify(content);
}

export function profileHash(profile: ThresholdProfile): string {
  return createHash('sha256').update(canonicalProfileContent(profile)).digest('hex');
}
