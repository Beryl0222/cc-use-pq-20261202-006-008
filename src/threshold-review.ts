import { finite, object, strict } from './contract.js';
import type { Setup, Strip } from './contract.js';
import { buildThresholdProfile } from './threshold-calibration.js';
import type { ThresholdPolicy, ThresholdProfile, StratumRecord } from './threshold.js';
import { resolveStratum, familyOf } from './threshold.js';
import { validateStrip } from './validation.js';
import type { MaterialOrigin } from './provenance.js';

export interface ReviewLimits {
  thresholdTolerance: number;
  minimumSupportRatio: number;
  maximumFalseAlarmIncrease: number;
}

export function readReviewLimits(input: unknown): ReviewLimits {
  const body = object(input, 'thresholdReview');
  const limits = object(body.limits, 'limits');
  strict(limits, 'limits', ['thresholdTolerance', 'minimumSupportRatio', 'maximumFalseAlarmIncrease']);
  return {
    thresholdTolerance: finite(limits.thresholdTolerance, 'limits.thresholdTolerance', 0, 1000),
    minimumSupportRatio: finite(limits.minimumSupportRatio, 'limits.minimumSupportRatio', 0, 1),
    maximumFalseAlarmIncrease: finite(limits.maximumFalseAlarmIncrease, 'limits.maximumFalseAlarmIncrease', 0, 1),
  };
}

export interface StratumSupport {
  key: string;
  filter: string;
  cameraMask: number;
  family: string;
  level: number;
  originalWeak: number;
  originalStrong: number;
  originalTrainingCells: number;
  originalTrainingStrips: number;
  /** 原阈值在新标定产生的响应样本上仍能成立的支持情况。 */
  newTrainingCells: number;
  newTrainingStrips: number;
  supportRatio: number;
  supported: boolean;
  weakDrift: number | null;
  strongDrift: number | null;
  withinTolerance: boolean;
  originalWithinBudget: boolean;
  newFalseAlarmRate: number | null;
  falseAlarmIncrease: number | null;
  falseAlarmOk: boolean;
  /** 新标定下这个参与组合是否还存在样本。 */
  stillObserved: boolean;
}

export interface DefectRetention {
  mark: string;
  filter: string;
  original: string;
  review: string;
  retained: boolean;
}

export interface ProfileReview {
  originalProfile: string;
  reviewProfile: string;
  setupBefore: string;
  setupAfter: string;
  strata: StratumSupport[];
  defects: DefectRetention[];
  allSupported: boolean;
  allWithinTolerance: boolean;
  allDefectsRetained: boolean;
}

/**
 * 用新标定重跑同一批空白试条，检查原阈值是否仍受样本支持；
 * 再用冻结原阈值在新标定上重放有标注试条，核对已知缺陷保留与留出误报。
 * 候选配置档不会覆盖原配置档。
 */
export function reviewProfile(options: {
  original: ThresholdProfile;
  originalSetup: Setup;
  candidateSetup: Setup;
  candidateSetupHash: string;
  blankStrips: Strip[];
  blankOrigins: MaterialOrigin[];
  annotatedStrips: { strip: Strip; origin: MaterialOrigin }[];
  policy: ThresholdPolicy;
  limits: ReviewLimits;
  now?: Date;
}): { review: ProfileReview; candidate: ThresholdProfile } {
  const { original, originalSetup, candidateSetup } = options;
  const built = buildThresholdProfile({
    id: original.id + '-review',
    setup: candidateSetup,
    setupHash: options.candidateSetupHash,
    strips: options.blankStrips,
    origins: options.blankOrigins,
    policy: options.policy,
    now: options.now,
  });
  const candidate = built.profile;
  const strata = reviewStrata(originalSetup, candidateSetup, original, candidate, options.limits);
  const defects: DefectRetention[] = [];
  for (const item of options.annotatedStrips) {
    // 同一物理条带分别绑定两份标定身份后重放，原始读数与物理范围保持不变。
    const baselineStrip: Strip = { ...item.strip, setup: originalSetup.id };
    const reviewStrip: Strip = { ...item.strip, setup: candidateSetup.id };
    const baseline = validateStrip(
      originalSetup, original.setupHash, original,
      original.setupHash, baselineStrip, item.origin.acquisitionId, item.origin.segment,
    );
    const reviewed = validateStrip(
      candidateSetup, options.candidateSetupHash, original,
      options.candidateSetupHash, reviewStrip, item.origin.acquisitionId, item.origin.segment,
      { allowSetupMismatch: true },
    );
    for (const [index, group] of baseline.report.responses.entries()) {
      const before = new Map(group.marks.map(mark => [mark.mark, mark.status]));
      for (const mark of reviewed.report.responses[index].marks) {
        const originalStatus = before.get(mark.mark) ?? 'unobservable';
        defects.push({
          mark: mark.mark,
          filter: group.name,
          original: originalStatus,
          review: mark.status,
          retained: originalStatus === 'matched' ? mark.status === 'matched' : true,
        });
      }
    }
  }
  const review: ProfileReview = {
    originalProfile: original.id,
    reviewProfile: candidate.id,
    setupBefore: originalSetup.id,
    setupAfter: candidateSetup.id,
    strata,
    defects,
    allSupported: strata.every(item => item.supported),
    allWithinTolerance: strata.every(item => item.withinTolerance),
    allDefectsRetained: defects.every(item => item.retained),
  };
  return { review, candidate };
}

function reviewStrata(
  originalSetup: Setup,
  candidateSetup: Setup,
  original: ThresholdProfile,
  candidate: ThresholdProfile,
  limits: ReviewLimits,
): StratumSupport[] {
  return original.strata.map(record => {
    const spec = originalSetup.filters.find(item => item.name === record.filter)!;
    const candidateRecord = findCandidateStratum(candidateSetup, candidate, record);
    const newCells = candidateRecord?.trainingCells ?? 0;
    const newStrips = candidateRecord?.trainingStrips ?? 0;
    const supportRatio = record.trainingCells ? newCells / record.trainingCells : 0;
    const weakDrift = candidateRecord ? candidateRecord.weak - record.weak : null;
    const strongDrift = candidateRecord ? candidateRecord.strong - record.strong : null;
    const newRate = candidateRecord?.holdoutFalseAlarmRate ?? null;
    const oldRate = record.holdoutFalseAlarmRate ?? 0;
    const falseAlarmIncrease = newRate === null ? null : Math.max(0, newRate - oldRate);
    return {
      key: record.key,
      filter: record.filter,
      cameraMask: record.cameraMask,
      family: record.family,
      level: record.level,
      originalWeak: record.weak,
      originalStrong: record.strong,
      originalTrainingCells: record.trainingCells,
      originalTrainingStrips: record.trainingStrips,
      newTrainingCells: newCells,
      newTrainingStrips: newStrips,
      supportRatio,
      supported: supportRatio + 1e-12 >= limits.minimumSupportRatio,
      weakDrift,
      strongDrift,
      withinTolerance: weakDrift === null || strongDrift === null ? false :
        Math.abs(weakDrift) <= limits.thresholdTolerance + 1e-12 &&
        Math.abs(strongDrift) <= limits.thresholdTolerance + 1e-12,
      originalWithinBudget: record.withinBudget,
      newFalseAlarmRate: newRate,
      falseAlarmIncrease,
      falseAlarmOk: falseAlarmIncrease === null || falseAlarmIncrease <= limits.maximumFalseAlarmIncrease + 1e-12,
      stillObserved: Boolean(candidateRecord),
    };
  });
}

/** 在候选配置档中按与原层相同的解析规则定位对应层（精确→同族→全局，保持极性）。 */
function findCandidateStratum(
  setup: Setup,
  candidate: ThresholdProfile,
  record: StratumRecord,
): StratumRecord | undefined {
  const spec = setup.filters.find(item => item.name === record.filter);
  if (!spec) return undefined;
  if (record.level === 0) {
    const resolved = resolveStratum(candidate, record.filter, record.cameraMask,
      familyOf(setup, record.cameraMask), spec.direction);
    return resolved?.record;
  }
  if (record.level === 1) {
    return candidate.strata.find(item =>
      item.filter === record.filter && item.level === 1 && item.family === record.family);
  }
  return candidate.strata.find(item => item.filter === record.filter && item.level === 2);
}
