import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';
import {
  thresholdSetup, blankStrip, withOrigin, crossLayerStrip,
} from './threshold-fixtures.js';
import { buildThresholdProfile, splitStrips } from '../src/threshold-calibration.js';
import { profileHash } from '../src/threshold-calibration.js';
import { validateStrip, decisionWindow } from '../src/validation.js';
import { quantile, resolveStratum, familyOf } from '../src/threshold.js';
import { ProvenanceRegistry, ProvenanceError, extentsIntersect } from '../src/provenance.js';
import { InspectionStore, Conflict } from '../src/store.js';

const policy = {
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

function setup() {
  return readSetup(thresholdSetup());
}

function hashOf(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function blankBundle(seed: number, disabledCameras: string[] = []) {
  const config = setup();
  const id = 'Blank' + seed;
  const raw = blankStrip({
    id, acquisition: 'ACQ' + seed, rows: 10, firstTick: seed * 200, seed, disabledCameras,
  });
  const strip = readStrip(raw, config);
  // 每条试条登记互不相交的纵向物理范围，模拟膜卷上的不同物理区段。
  const origin = {
    acquisitionId: 'ACQ' + seed,
    segment: id,
    extent: {
      x: [0, config.width] as [number, number],
      y: [seed * 10, seed * 10 + 10] as [number, number],
      firstTick: seed * 200,
      stride: config.stride,
    },
  };
  return { ...strip, origin };
}

function makeProfile(overrides: Partial<typeof policy> = {}, blanks?: ReturnType<typeof blankBundle>[]) {
  const config = setup();
  // 默认同时包含双路与直射单光路（O1 停用）材料，使两种参与签名都有阈值证据；
  // 单光路给足三条，留出一条后训练集仍满足 minimumStrips。
  const materials = blanks ?? [
    ...[1, 2, 3, 4].map(seed => blankBundle(seed)),
    ...[5, 6, 7].map(seed => blankBundle(seed, ['O1'])),
  ];
  const effective = { ...policy, ...overrides };
  return buildThresholdProfile({
    id: 'Profile1',
    setup: config,
    setupHash: hashOf(config),
    strips: materials,
    origins: materials.map(item => item.origin!),
    policy: effective,
  }).profile;
}

test('校准按响应类型与参与光路分层，缺测格不计入噪声样本', () => {
  const config = setup();
  // 三条单路直射条带（斜射停用），留出一条后训练集仍满足 minimumStrips=2。
  const blanks = [1, 2, 3, 4].map(seed => blankBundle(seed));
  const singles = [5, 6, 7].map(seed => blankBundle(seed, ['O1']));
  const profile = makeProfile({}, [...blanks, ...singles]);
  const bright = profile.strata.filter(item => item.filter === 'Bright');
  const paired = bright.find(item => item.level === 0 && item.cameraMask === 7)!;
  assert.ok(paired, '双路（D1|D2|O1=mask7）应有精确层');
  assert.ok(paired.trainingCells >= 20);
  assert.ok(paired.weak > 0 && paired.strong >= paired.weak);
  // 直射单光路（mask3）形成独立精确层，不与双路共用阈值。
  const direct = bright.find(item => item.level === 0 && item.cameraMask === 3)!;
  assert.ok(direct, '直射单光路应有独立精确层');
  assert.notEqual(direct.key, paired.key);
  // 亮、暗极性各自独立，暗划痕不会借用亮层。
  for (const record of profile.strata) {
    const spec = config.filters.find(item => item.name === record.filter)!;
    assert.equal(record.direction, spec.direction);
  }
  assert.equal(profile.totals.find(item => item.filter === 'Bright')!.missingCells, 0);
  assert.equal(profile.frozen, true);
});

test('完全缺测被排除在低噪声样本之外，并在 totals 中单列', () => {
  const config = setup();
  // 三台相机在相同三列整段遮挡 → 这些格在所有响应上完全缺测。
  const hiddenColumns = [0, 1, 2];
  const hidden = { D1: hiddenColumns, D2: hiddenColumns, O1: hiddenColumns };
  const raw = blankStrip({ id: 'H', acquisition: 'ACQH', rows: 10, firstTick: 0, seed: 3, hidden });
  const hiddenParsed = readStrip(raw, config);
  const strip = {
    ...hiddenParsed,
    origin: {
      acquisitionId: 'ACQH',
      segment: 'H',
      extent: { x: [0, config.width] as [number, number], y: [200, 210] as [number, number], firstTick: 0, stride: config.stride },
    },
  };
  const materials = [0, 1, 2, 3].map(seed => blankBundle(seed + 1)).concat(strip);
  const profile = makeProfile({ minimumCells: 1, minimumStrips: 1 }, materials);
  const total = profile.totals.find(item => item.filter === 'Bright')!;
  // 有效格与缺测格之和等于全部网格（每个响应类型）。
  const grid = config.width * 10 * materials.length;
  assert.equal(total.usableCells + total.missingCells, grid);
  assert.ok(total.missingCells >= 3 * 10, '至少三列十行完全缺测');
});

test('同相机缺测与跨相机重叠不会被误算成多个独立试条', () => {
  const config = setup();
  const first = blankBundle(1);
  // 改文件名和片段标识，但保留同一 acquisitionId。
  const renamed: typeof first = {
    ...first,
    id: 'Renamed',
    origin: { ...first.origin!, segment: 'renamed-segment' },
  };
  const registry = new ProvenanceRegistry();
  registry.add({
    setupId: config.id, acquisitionId: first.origin!.acquisitionId, segment: first.origin!.segment,
    stripId: first.id, role: 'calibration', extent: first.origin!.extent,
  });
  const conflicts = registry.check({
    setupId: config.id, acquisitionId: renamed.origin!.acquisitionId, segment: renamed.origin!.segment,
    stripId: renamed.id, role: 'calibration', extent: renamed.origin!.extent,
  });
  assert.ok(conflicts.some(item => item.code === 'duplicate-acquisition'));
  // 物理范围相交但采集不同 → 相交冲突。
  const overlapping = registry.check({
    setupId: config.id, acquisitionId: 'OTHER', segment: 'x', stripId: 's2', role: 'calibration',
    extent: { ...first.origin!.extent, x: [2, 6] },
  });
  assert.ok(overlapping.some(item => item.code === 'overlapping-extent'));
  assert.equal(extentsIntersect(
    { x: [0, 4], y: [0, 4], firstTick: 0, stride: 10 },
    { x: [4, 8], y: [0, 4], firstTick: 0, stride: 10 },
  ), false);
  assert.throws(() => registry.add({
    setupId: config.id, acquisitionId: 'X', segment: 'x', stripId: 's3', role: 'validation',
    extent: first.origin!.extent,
  }), ProvenanceError);
});

test('留出切分按采集身份确定性排序，与输入顺序和文件名无关', () => {
  const make = (seed: number) => ({
    origin: {
      acquisitionId: 'ACQ' + seed,
      segment: 's',
      extent: { x: [0, 1] as [number, number], y: [0, 1] as [number, number], firstTick: 0, stride: 10 },
    },
  });
  const bundles = [3, 1, 2].map(make);
  const a = splitStrips(bundles, 1);
  const b = splitStrips([...bundles].reverse(), 1);
  assert.deepEqual(a.held.map(item => item.origin.acquisitionId), b.held.map(item => item.origin.acquisitionId));
  assert.equal(a.held[0].origin.acquisitionId, 'ACQ3');
});

test('低样本层按精确→同光路族→同极性全局回退，且绝不借用另一极性', () => {
  // 双路材料建立精确层；只给一条单路材料，达不到 minimumStrips 而触发回退。
  const paired = [1, 2, 3, 4].map(seed => blankBundle(seed));
  const single = blankBundle(8, ['O1']);
  // 关闭留出，使那一条单路材料进入训练池但仍因 minimumStrips=2 无法成立精确层。
  const withFamily = makeProfile(
    { minimumStrips: 2, minimumCells: 20, holdoutStripCount: 0 }, [...paired, single],
  );
  const config = setup();
  const spec = config.filters.find(item => item.name === 'Bright')!;
  const directBit = config.cameras.findIndex(camera => camera.id === 'D1');
  const familyResolved = resolveStratum(withFamily, 'Bright', 1 << directBit, familyOf(config, 1 << directBit), spec.direction);
  assert.ok(familyResolved && familyResolved.level >= 1, '单路签名应通过回退得到阈值');
  const noFallback = makeProfile(
    { allowFamilyFallback: false, allowGlobalFallback: false, holdoutStripCount: 0 }, [...paired, single],
  );
  const none = resolveStratum(noFallback, 'Bright', 1 << directBit, familyOf(config, 1 << directBit), spec.direction);
  assert.equal(none, undefined, '关闭全部回退后低样本签名应无证据');
  // 暗响应只能解析到暗层，无法借用亮层。
  const darkSpec = config.filters.find(item => item.name === 'Dark')!;
  const darkResolved = resolveStratum(withFamily, 'Dark', 7, familyOf(config, 7), darkSpec.direction);
  assert.ok(darkResolved?.record.filter === 'Dark');
  assert.ok(withFamily.strata.filter(item => item.filter === 'Dark').every(item => item.direction === 'dark'));
});

test('冻结阈值不受检定材料的人工标注或未匹配区域影响', () => {
  const profile = makeProfile();
  const before = profileHash(profile);
  const config = setup();
  const strip = withOrigin(readStrip(crossLayerStrip(), config), config, 'ACQ-CROSS');
  const run1 = validateStrip(config, hashOf(config), profile, before, strip, 'ACQ-CROSS', 'CrossLayer');
  // 增加、删除标注都不应改变配置档指纹或任何阈值。
  const altered: typeof strip = {
    ...strip,
    truth: [...strip.truth, { id: 'Extra', filter: 'Bright', x: [0, 2], y: [0, 2], minimumOverlap: 0.1 }],
  };
  const run2 = validateStrip(config, hashOf(config), profile, before, altered, 'ACQ-CROSS', 'CrossLayer');
  assert.equal(profileHash(profile), before);
  for (const [i, response] of run1.report.responses.entries()) {
    assert.deepEqual(
      response.components.map(item => [item.id, item.strongPixels]),
      run2.report.responses[i].components.map(item => [item.id, item.strongPixels]),
    );
  }
});

test('跨层划痕按整体区域报告，并保留每段使用的阈值层与回退级别', () => {
  const profile = makeProfile();
  const config = setup();
  const strip = withOrigin(readStrip(crossLayerStrip(), config), config, 'ACQ-CROSS');
  const run = validateStrip(config, hashOf(config), profile, 'h', strip, 'ACQ-CROSS', 'CrossLayer');
  const bright = run.report.responses.find(item => item.name === 'Bright')!;
  // 上半段双路 mask=7、下半段直射单光路 mask=3，两段各有阈值证据时合并为一个整体区域。
  const scratch = bright.components.find(item => item.confirmed && item.bounds.x[0] === 6)!;
  assert.ok(scratch, '应报告跨两层的整体划痕区域');
  const keys = scratch.layers.map(item => item.key);
  assert.ok(keys.some(key => key.includes('mask=7')), '上半段使用双路精确层');
  assert.ok(keys.some(key => key.includes('mask=3')), '下半段使用直射单路层');
  const levels = new Set(scratch.layers.map(item => item.level));
  assert.ok(levels.has(0));
  // 完全缺测段（最底两行）没有阈值证据，不补成通过也不算普通漏检。
  const gap = bright.marks.find(item => item.mark === 'EvidenceGap')!;
  assert.equal(gap.status, 'unobservable');
  assert.ok(gap.unsupportedPixels > 0);
  const window = decisionWindow(run, 'Bright', 6, 4, 1, 7);
  assert.equal(window[0].cell, 'strong');
  assert.equal(window[0].layerKey, 'Bright:mask=7');
  const bottom = window[window.length - 1];
  assert.equal(bottom.cell, 'unsupported');
  assert.equal(bottom.layerKey, null);
  assert.equal(bottom.fallbackLevel, 3);
  assert.equal(window[0].profileId, 'Profile1');
});

test('阈值证据部分缺失的标注判为 evidence-insufficient，而非普通漏检或通过', () => {
  const profile = makeProfile();
  const config = setup();
  const base = crossLayerStrip();
  // 标注跨越证据边界：y8-9 有阈值证据、y10-11 完全缺测（4 格中 2 格可观察，达到半数）。
  const partial: typeof base = {
    ...base,
    truth: [{ id: 'Partial', filter: 'Bright', x: [6, 7], y: [8, 12], minimumOverlap: 0.9 }],
  };
  const strip = withOrigin(readStrip(partial, config), config, 'ACQ-PARTIAL');
  const run = validateStrip(config, hashOf(config), profile, 'h', strip, 'ACQ-PARTIAL', 'Partial');
  const mark = run.report.responses[0].marks.find(item => item.mark === 'Partial')!;
  assert.equal(mark.status, 'evidence-insufficient');
  assert.ok(mark.unsupportedPixels >= 2);
  assert.ok(mark.availablePixels >= 2);
  assert.equal(mark.component, null);
});

test('分位数计算与确定性留出误报统计可复现', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([1, 2, 3, 4], 0), 1);
  const profile = makeProfile();
  for (const record of profile.strata) {
    if (record.holdoutCells > 0) {
      assert.equal(record.holdoutFalseAlarmRate, record.holdoutWeakExceedances / record.holdoutCells);
      assert.equal(typeof record.withinBudget, 'boolean');
    }
  }
});

test('store 拒绝同一物理试条进入校准与检定，冻结后重算得到同一配置档', t => {
  const root = mkdtempSync(join(tmpdir(), 'film-threshold-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new InspectionStore(join(root, 'threshold.db'));
  const config = thresholdSetup();
  store.register(config);
  const blanks = [1, 2, 3, 4].map(seed => blankBundle(seed))
    .concat([5, 6].map(seed => blankBundle(seed, ['O1'])));
  const request = {
    id: 'P',
    setup: config.id,
    strips: blanks,
    policy,
  };
  const frozen = store.freezeProfile(request);
  assert.equal(frozen.created, true);
  if (!frozen.created) throw new Error('应成功冻结');
  const again = store.freezeProfile(request);
  assert.equal(again.created, false);
  assert.equal('hash' in again ? again.hash : '', frozen.hash);
  // 校准用过的采集不能再进入检定（即使改了片段文件名）。
  const crossParsed = readStrip(crossLayerStrip(), readSetup(config));
  const cross = {
    ...crossParsed,
    origin: {
      acquisitionId: 'ACQ1',
      segment: 'renamed-cross',
      extent: { x: [0, config.width], y: [500, 512], firstTick: 5000, stride: config.stride },
    },
  };
  const rejected = store.validate({ id: 'V1', profile: 'P', strip: cross });
  assert.ok('conflicts' in rejected && rejected.conflicts && rejected.conflicts.length > 0);
  assert.ok(rejected.conflicts.some(item => item.code === 'role-reuse' || item.code === 'duplicate-acquisition'));
  // 改用全新采集且范围不相交，检定通过。
  const validParsed = readStrip({ ...crossLayerStrip(), id: 'Cross2', firstTick: 9000 }, readSetup(config));
  const valid = {
    ...validParsed,
    origin: {
      acquisitionId: 'ACQ-VALID',
      segment: 'cross2',
      extent: { x: [0, config.width], y: [900, 912], firstTick: 9000, stride: config.stride },
    },
  };
  const inserted = store.validate({ id: 'V2', profile: 'P', strip: valid });
  if (!inserted.created || !('report' in inserted)) throw new Error('检定应成功');
  const replayed = store.replayValidation('V2');
  assert.deepEqual(replayed.report, inserted.report);
  assert.equal(replayed.report.profile, 'P');
  assert.equal(replayed.report.frozen, true);
  store.close();
});

test('同标识配置档内容变化返回冲突，检定标识复用也拒绝', t => {
  const root = mkdtempSync(join(tmpdir(), 'film-threshold-conflict-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new InspectionStore(join(root, 'c.db'));
  const config = setup();
  store.register(thresholdSetup());
  const blanks = [1, 2, 3, 4].map(seed => blankBundle(seed))
    .concat([5, 6].map(seed => blankBundle(seed, ['O1'])));
  const request = {
    id: 'P', setup: config.id,
    strips: blanks, policy,
  };
  store.freezeProfile(request);
  const different = { ...request, policy: { ...policy, weakQuantile: 0.8 } };
  assert.throws(() => store.freezeProfile(different), Conflict);
  store.close();
});
