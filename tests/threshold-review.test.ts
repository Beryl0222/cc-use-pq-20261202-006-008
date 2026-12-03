import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';
import { thresholdSetup, blankStrip, withOrigin, crossLayerStrip } from './threshold-fixtures.js';
import { buildThresholdProfile } from '../src/threshold-calibration.js';
import { reviewProfile } from '../src/threshold-review.js';
import type { ThresholdPolicy } from '../src/threshold.js';

const policy: ThresholdPolicy = {
  weakQuantile: 0.9,
  strongQuantile: 0.97,
  minimumStrips: 2,
  minimumCells: 20,
  falseAlarmBudget: 0.05,
  allowFamilyFallback: true,
  allowGlobalFallback: true,
  holdoutStripCount: 1,
  minimumMargin: 0.25,
};

const limits = {
  thresholdTolerance: 5,
  minimumSupportRatio: 0.5,
  maximumFalseAlarmIncrease: 0.1,
};

function hashOf(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function materials(setup: ReturnType<typeof readSetup>) {
  const make = (seed: number, disabledCameras: string[] = []) => {
    const raw = blankStrip({
      id: 'B' + seed, acquisition: 'ACQ' + seed, rows: 10, firstTick: seed * 200, seed, disabledCameras,
    });
    const strip = readStrip({ ...raw, setup: setup.id }, setup);
    return withOrigin(strip, setup, 'ACQ' + seed, 'B' + seed);
  };
  const paired = [1, 2, 3, 4].map(seed => make(seed));
  const singles = [5, 6, 7].map(seed => make(seed, ['O1']));
  return [...paired, ...singles];
}

test('换标定后复核报告每层样本支持、阈值漂移与已知缺陷保留', () => {
  const before = readSetup(thresholdSetup());
  const blanks = materials(before);
  const built = buildThresholdProfile({
    id: 'P', setup: before, setupHash: hashOf(before),
    strips: blanks, origins: blanks.map(item => item.origin!), policy,
  });
  const candidate = structuredClone(before);
  candidate.id = 'Lamp2';
  // 改变相机平场，影响响应分布，制造可观测的阈值漂移。
  for (const camera of candidate.cameras) {
    for (const column of camera.columns) column.flat = 2400;
  }
  const candidateSetup = readSetup(candidate);
  const candidateBlanks = materials(candidateSetup);
  const annotated = (() => {
    const strip = withOrigin(
      readStrip({ ...crossLayerStrip(), setup: candidateSetup.id }, candidateSetup),
      candidateSetup, 'ACQ-ANN',
    );
    return [{ strip, origin: strip.origin! }];
  })();
  const result = reviewProfile({
    original: built.profile,
    originalSetup: before,
    candidateSetup,
    candidateSetupHash: hashOf(candidateSetup),
    blankStrips: candidateBlanks,
    blankOrigins: candidateBlanks.map(item => item.origin!),
    annotatedStrips: annotated,
    policy,
    limits,
  });
  const { review } = result;
  assert.equal(review.setupBefore, 'Lamp');
  assert.equal(review.setupAfter, 'Lamp2');
  // 原配置档中的每个层都有对应的新支持统计。
  assert.equal(review.strata.length, built.profile.strata.length);
  for (const stratum of review.strata) {
    assert.equal(typeof stratum.supportRatio, 'number');
    assert.equal(typeof stratum.supported, 'boolean');
    assert.ok(stratum.weakDrift !== null && stratum.strongDrift !== null);
    // 新标定下层身份、极性保持不变。
    const original = built.profile.strata.find(item => item.key === stratum.key)!;
    assert.equal(stratum.filter, original.filter);
  }
  // 缺陷保留条目覆盖标注。
  assert.ok(review.defects.length >= 1);
  // 候选配置档是新对象，不覆盖原配置档。
  assert.notEqual(result.candidate.id, built.profile.id);
  assert.equal(built.profile.id, 'P');
});

test('当新标定导致某层失去样本时，该层标记为不受支持而非静默借用', () => {
  const before = readSetup(thresholdSetup());
  const blanks = materials(before);
  const built = buildThresholdProfile({
    id: 'P', setup: before, setupHash: hashOf(before),
    strips: blanks, origins: blanks.map(item => item.origin!), policy,
  });
  const candidate = structuredClone(before);
  candidate.id = 'Lamp3';
  // 停用斜射相机，使双路签名在新标定下不再出现。
  for (const camera of candidate.cameras) {
    if (camera.view === 'oblique') for (const column of camera.columns) column.enabled = false;
  }
  const candidateSetup = readSetup(candidate);
  const candidateBlanks = materials(candidateSetup);
  const { review } = reviewProfile({
    original: built.profile,
    originalSetup: before,
    candidateSetup,
    candidateSetupHash: hashOf(candidateSetup),
    blankStrips: candidateBlanks,
    blankOrigins: candidateBlanks.map(item => item.origin!),
    annotatedStrips: [],
    policy,
    limits: { ...limits, minimumSupportRatio: 0.9 },
  });
  const paired = review.strata.find(item => item.cameraMask === 7 && item.level === 0)!;
  assert.equal(paired.stillObserved, false);
  assert.equal(paired.supported, false);
  assert.equal(paired.supportRatio, 0);
});
