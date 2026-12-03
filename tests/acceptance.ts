import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { material, configuration } from './fixtures.js';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';
import { thresholdSetup, blankStrip, crossLayerStrip } from './threshold-fixtures.js';

const thresholdPolicy = {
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

function thresholdBlanks() {
  const setup = readSetup(thresholdSetup());
  const make = (seed: number, disabled: string[] = []) => {
    const raw = blankStrip({
      id: 'B' + seed, acquisition: 'ACQ' + seed, rows: 10, firstTick: seed * 200, seed, disabledCameras: disabled,
    });
    const strip = readStrip(raw, setup);
    return {
      ...strip,
      origin: {
        acquisitionId: 'ACQ' + seed,
        segment: 'B' + seed,
        extent: { x: [0, setup.width], y: [seed * 10, seed * 10 + 10], firstTick: seed * 200, stride: setup.stride },
      },
    };
  };
  return [1, 2, 3, 4].map(seed => make(seed)).concat([5, 6, 7].map(seed => make(seed, ['O1'])));
}

const app = spawn(process.execPath, ['dist/src/server.js'], {
  env: { ...process.env, PORT: '0', FILM_DB: ':memory:' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const closed = once(app, 'close');
const lines = createInterface({ input: app.stdout! });
const timeout = setTimeout(() => app.kill('SIGKILL'), 15_000);
try {
  const startup = await Promise.race([
    once(lines, 'line').then(([line]) => line as string),
    closed.then(() => { throw new Error('服务器提前退出'); }),
  ]);
  const url = startup.match(/http:\/\/127\.0\.0\.1:\d+$/)?.[0];
  assert.ok(url, startup);
  for (const [route, input] of [['setups', configuration()], ['runs', material()]] as const) {
    const response: Response = await fetch(url + '/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
    assert.equal(response.status, 201);
    await response.json();
  }
  const report = await fetch(url + '/runs/Strip/replay');
  assert.equal(report.status, 200);
  const replay = await report.json() as {
    report: { responses: { measurement: { matched: number; unobservable: number } }[] };
  };
  assert.equal(replay.report.responses[0].measurement.matched, 1);
  assert.equal(replay.report.responses[0].measurement.unobservable, 1);
  assert.equal(replay.report.responses[1].measurement.matched, 1);
  console.log('已重放一段双光路合成线扫，确认亮划痕、暗划痕及眩光无法判定区。');

  // 分层阈值：登记换灯标定 → 冻结配置档 → 来源冲突拦截 → 跨层检定 → 带版本重放。
  const lampSetup = readSetup(thresholdSetup());
  const setupRes = await fetch(url + '/setups', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(lampSetup),
  });
  assert.equal(setupRes.status, 201);
  const strips = thresholdBlanks();
  const freezeRes = await fetch(url + '/profiles', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'LampProfile', setup: lampSetup.id, strips, policy: thresholdPolicy }),
  });
  assert.equal(freezeRes.status, 201);
  const frozen = await freezeRes.json() as {
    hash: string; profile: { strata: { level: number; filter: string }[] };
  };
  assert.ok(frozen.profile.strata.some(item => item.level === 0), '应含精确层');
  // 改名但同一采集的材料被拦截，不能进入检定。
  const reused = { ...strips[0], id: 'RenamedStrip' };
  const blocked = await fetch(url + '/validations', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'Blocked', profile: 'LampProfile', strip: reused }),
  });
  const blockedBody = await blocked.json() as { conflicts?: unknown[] };
  assert.ok(blockedBody.conflicts && blockedBody.conflicts.length > 0);
  // 全新采集的跨层划痕检定，完全缺测段不补成通过。
  const cross = readStrip({ ...crossLayerStrip(), id: 'Cross', firstTick: 9000 }, lampSetup);
  const validationStrip = {
    ...cross,
    origin: {
      acquisitionId: 'ACQ-VALID',
      segment: 'cross',
      extent: { x: [0, lampSetup.width], y: [900, 912], firstTick: 9000, stride: lampSetup.stride },
    },
  };
  const validateRes = await fetch(url + '/validations', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'CrossValidation', profile: 'LampProfile', strip: validationStrip }),
  });
  assert.equal(validateRes.status, 201);
  const validationReplay = await (await fetch(url + '/validations/CrossValidation/replay')).json() as {
    report: {
      profileHash: string;
      responses: {
        name: string;
        cellsWithoutEvidence: number;
        marks: { mark: string; status: string }[];
      }[];
    };
  };
  assert.equal(validationReplay.report.profileHash, frozen.hash);
  const bright = validationReplay.report.responses.find(item => item.name === 'Bright')!;
  assert.ok(bright.cellsWithoutEvidence > 0, '完全缺测格应保留为无阈值证据');
  assert.ok(bright.marks.some(mark => mark.status === 'unobservable'));
  console.log('已重放分层阈值校准与跨层检定：来源冲突被拦截，缺测段保留证据不足语义，重放确认配置档版本。');
} finally {
  lines.close();
  app.kill('SIGTERM');
  await closed;
  clearTimeout(timeout);
}
