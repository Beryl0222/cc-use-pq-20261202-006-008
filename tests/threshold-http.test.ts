import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';
import { createInspectionServer } from '../src/http.js';
import { InspectionStore } from '../src/store.js';
import { thresholdSetup, blankStrip, withOrigin, crossLayerStrip } from './threshold-fixtures.js';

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

function blank(seed: number, disabled: string[] = []) {
  const setup = readSetup(thresholdSetup());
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
}

test('HTTP 冻结配置档、检定、重放与来源冲突的完整流程', async t => {
  const db = new InspectionStore(':memory:');
  const server = createInspectionServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    db.close();
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const post = (path: string, value: unknown) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  });
  const get = (path: string) => fetch(base + path);
  const setup = readSetup(thresholdSetup());
  assert.equal((await post('/setups', setup)).status, 201);
  const strips = [1, 2, 3, 4].map(seed => blank(seed))
    .concat([5, 6, 7].map(seed => blank(seed, ['O1'])));
  const frozen = await post('/profiles', { id: 'P', setup: setup.id, strips, policy });
  assert.equal(frozen.status, 201);
  const frozenBody = await frozen.json() as { hash: string; profile: { strata: unknown[] } };
  assert.ok(frozenBody.profile.strata.length >= 2);
  // 重放同一请求返回 200 且同指纹。
  const again = await post('/profiles', { id: 'P', setup: setup.id, strips, policy });
  assert.equal(again.status, 200);
  assert.equal((await again.json() as { hash: string }).hash, frozenBody.hash);
  // 读取配置档。
  const profileRes = await get('/profiles/P');
  assert.equal(profileRes.status, 200);
  // 同一采集不能再进入检定（即使改名）。
  const dup = withOrigin(readStrip(crossLayerStrip(), setup), setup, 'ACQ1', 'renamed');
  const conflict = await post('/validations', { id: 'V1', profile: 'P', strip: dup });
  assert.equal(conflict.status, 200);
  const conflictBody = await conflict.json() as { conflicts?: unknown[] };
  assert.ok(conflictBody.conflicts && conflictBody.conflicts.length > 0);
  // 全新采集、不相交范围的检定材料被接受。
  const validParsed = readStrip({ ...crossLayerStrip(), id: 'Cross', firstTick: 9000 }, setup);
  const valid = {
    ...validParsed,
    origin: {
      acquisitionId: 'ACQ-VALID',
      segment: 'cross',
      extent: { x: [0, setup.width], y: [900, 912], firstTick: 9000, stride: setup.stride },
    },
  };
  const inserted = await post('/validations', { id: 'V2', profile: 'P', strip: valid });
  assert.equal(inserted.status, 201);
  const insertedBody = await inserted.json() as { report: { frozen: boolean; profile: string } };
  assert.equal(insertedBody.report.frozen, true);
  assert.equal(insertedBody.report.profile, 'P');
  // 重放核对指纹与配置档版本。
  const replay = await get('/validations/V2/replay');
  assert.equal(replay.status, 200);
  const replayBody = await replay.json() as { report: { profileHash: string } };
  assert.equal(replayBody.report.profileHash, frozenBody.hash);
  // 未知配置档返回 404。
  assert.equal((await get('/profiles/missing')).status, 404);
});
