import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { InputError, identifier, integer, object, strict } from './contract.js';
import type { Setup, Strip } from './contract.js';
import { compare } from './compare.js';
import { inspect, tile } from './inspect.js';
import type { Report } from './inspect.js';
import { opticalDiagnostics } from './diagnostics.js';
import { regionEvidence } from './evidence.js';
import { readSetup } from './setup.js';
import { readStrip, setupReference } from './strip.js';
import { ProvenanceRegistry } from './provenance.js';
import type { MaterialClaim } from './provenance.js';
import { readPolicy } from './threshold.js';
import type { ThresholdPolicy, ThresholdProfile } from './threshold.js';
import { buildThresholdProfile, profileHash, profilePayload, canonicalProfileContent, thresholdPipeline } from './threshold-calibration.js';
import { validateStrip } from './validation.js';
import type { ValidationReport } from './validation.js';
import { readReviewLimits, reviewProfile } from './threshold-review.js';
import type { ReviewLimits } from './threshold-review.js';

export class Conflict extends Error {}
export class Missing extends Error {}
export class IntegrityFailure extends Error {}

const pipeline = 'optical-strip-v1';
const schema = 2;

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

interface SavedSetup {
  id: string;
  payload: string;
  hash: string;
}

interface SavedRun {
  id: string;
  setup_id: string;
  setup_hash: string;
  input: string;
  input_hash: string;
  report: string;
  report_hash: string;
  pipeline: string;
}

interface SavedProfile {
  id: string;
  setup_id: string;
  setup_hash: string;
  payload: string;
  hash: string;
  pipeline: string;
}

interface SavedValidation {
  id: string;
  profile_id: string;
  profile_hash: string;
  setup_id: string;
  setup_hash: string;
  acquisition_id: string;
  input: string;
  input_hash: string;
  report: string;
  report_hash: string;
  pipeline: string;
}

function requireDigest(text: string, expected: string, field: string) {
  if (digest(text) !== expected) throw new IntegrityFailure(field + ' 的指纹无法核对');
}

function decodeSetup(row: SavedSetup): Setup {
  requireDigest(row.payload, row.hash, '标定');
  const value = JSON.parse(row.payload) as Setup;
  if (value.id !== row.id) throw new IntegrityFailure('标定身份不一致');
  return value;
}

function decodeRun(row: SavedRun): { strip: Strip; report: Report } {
  requireDigest(row.input, row.input_hash, '片段');
  requireDigest(row.report, row.report_hash, '报告');
  if (row.pipeline !== pipeline) throw new IntegrityFailure('没有与记录匹配的算子版本');
  const strip = JSON.parse(row.input) as Strip;
  const report = JSON.parse(row.report) as Report;
  if (strip.setup !== row.setup_id || report.setup !== row.setup_id ||
      strip.id !== row.id || report.strip !== row.id) {
    throw new IntegrityFailure('留存材料身份不一致');
  }
  return { strip, report };
}

function identity(row: SavedRun) {
  return {
    id: row.id,
    setup: row.setup_id,
    setupHash: row.setup_hash,
    inputHash: row.input_hash,
    reportHash: row.report_hash,
    pipeline: row.pipeline,
  };
}

const createSchema = `
  CREATE TABLE IF NOT EXISTS setups (
    id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    hash TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    setup_id TEXT NOT NULL REFERENCES setups(id),
    setup_hash TEXT NOT NULL,
    input TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    report TEXT NOT NULL,
    report_hash TEXT NOT NULL,
    pipeline TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS runs_setup_id ON runs(setup_id, id);
  CREATE TABLE IF NOT EXISTS threshold_profiles (
    id TEXT PRIMARY KEY,
    setup_id TEXT NOT NULL REFERENCES setups(id),
    setup_hash TEXT NOT NULL,
    payload TEXT NOT NULL,
    hash TEXT NOT NULL,
    pipeline TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS validations (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL REFERENCES threshold_profiles(id),
    profile_hash TEXT NOT NULL,
    setup_id TEXT NOT NULL REFERENCES setups(id),
    setup_hash TEXT NOT NULL,
    acquisition_id TEXT NOT NULL,
    input TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    report TEXT NOT NULL,
    report_hash TEXT NOT NULL,
    pipeline TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS validations_profile_id ON validations(profile_id, id);
  CREATE TABLE IF NOT EXISTS material_claims (
    setup_id TEXT NOT NULL,
    acquisition_id TEXT NOT NULL,
    segment TEXT NOT NULL,
    strip_id TEXT NOT NULL,
    role TEXT NOT NULL,
    extent TEXT NOT NULL,
    PRIMARY KEY (setup_id, acquisition_id, role)
  ) STRICT;
`;

export class InspectionStore {
  private readonly db: DatabaseSync;
  private registry: ProvenanceRegistry | null = null;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
      this.transaction(() => {
        const current = this.db.prepare('PRAGMA user_version').get()?.user_version;
        if (current !== 0 && current !== 1 && current !== schema) {
          throw new IntegrityFailure('无法打开不同版本的报告库');
        }
        this.db.exec(createSchema);
        this.db.exec('PRAGMA user_version = ' + schema);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private provenance(): ProvenanceRegistry {
    if (this.registry) return this.registry;
    const rows = this.db.prepare('SELECT setup_id, acquisition_id, segment, strip_id, role, extent FROM material_claims')
      .all() as { setup_id: string; acquisition_id: string; segment: string; strip_id: string; role: 'calibration' | 'validation'; extent: string }[];
    const claims: MaterialClaim[] = rows.map(row => ({
      setupId: row.setup_id,
      acquisitionId: row.acquisition_id,
      segment: row.segment,
      stripId: row.strip_id,
      role: row.role,
      extent: JSON.parse(row.extent) as MaterialClaim['extent'],
    }));
    this.registry = new ProvenanceRegistry(claims);
    return this.registry;
  }

  private persistClaim(claim: MaterialClaim) {
    this.db.prepare('INSERT INTO material_claims VALUES (?, ?, ?, ?, ?, ?)').run(
      claim.setupId, claim.acquisitionId, claim.segment, claim.stripId, claim.role,
      JSON.stringify(claim.extent),
    );
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private getSetup(input: unknown): SavedSetup {
    const id = identifier(input, 'setup');
    const row = this.db.prepare('SELECT id, payload, hash FROM setups WHERE id = ?').get(id);
    if (!row) throw new Missing('找不到标定 ' + id);
    return row as unknown as SavedSetup;
  }

  register(input: unknown) {
    const setup = readSetup(input);
    const payload = JSON.stringify(setup);
    const hash = digest(payload);
    return this.transaction(() => {
      const result = this.db.prepare('INSERT INTO setups VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
        .run(setup.id, payload, hash);
      const row = this.getSetup(setup.id);
      decodeSetup(row);
      if (row.hash !== hash) throw new Conflict('同一标定标识对应不同内容');
      return { id: setup.id, hash, created: result.changes === 1 };
    });
  }

  setupInfo(id: unknown) {
    const row = this.getSetup(id);
    return { config: decodeSetup(row), hash: row.hash };
  }

  private findRun(id: string): SavedRun | undefined {
    return this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as unknown as SavedRun | undefined;
  }

  private getRun(input: unknown): SavedRun {
    const id = identifier(input, 'strip.id');
    const row = this.findRun(id);
    if (!row) throw new Missing('找不到片段 ' + id);
    return row;
  }

  private validateSetup(row: SavedRun): Setup {
    const setup = this.getSetup(row.setup_id);
    if (setup.hash !== row.setup_hash) throw new IntegrityFailure('报告引用的标定已变更');
    return decodeSetup(setup);
  }

  private existing(row: SavedRun, expectedInputHash: string, expectedSetupHash: string) {
    const { report } = decodeRun(row);
    this.validateSetup(row);
    if (row.input_hash !== expectedInputHash || row.setup_hash !== expectedSetupHash) {
      throw new Conflict('同一片段标识对应不同原始数据或标定');
    }
    return { ...identity(row), report, created: false };
  }

  insert(input: unknown) {
    const setupRow = this.getSetup(setupReference(input));
    const setup = decodeSetup(setupRow);
    const decoded = readStrip(input, setup);
    const payload = JSON.stringify(decoded);
    const hash = digest(payload);
    const initial = this.findRun(decoded.id);
    if (initial) return this.existing(initial, hash, setupRow.hash);
    const result = inspect(setup, decoded).report;
    const report = JSON.stringify(result);
    const reportHash = digest(report);
    return this.transaction(() => {
      const row = this.findRun(decoded.id);
      if (row) return this.existing(row, hash, setupRow.hash);
      const currentSetup = this.getSetup(setup.id);
      decodeSetup(currentSetup);
      if (currentSetup.hash !== setupRow.hash) throw new IntegrityFailure('计算期间标定发生变化');
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(decoded.id, setup.id, setupRow.hash, payload, hash, report, reportHash, pipeline);
      return { ...identity(this.getRun(decoded.id)), report: result, created: true };
    });
  }

  report(input: unknown) {
    const row = this.getRun(input);
    this.validateSetup(row);
    return { ...identity(row), report: decodeRun(row).report };
  }

  private recheck(input: unknown) {
    const row = this.getRun(input);
    const setup = this.validateSetup(row);
    const { strip } = decodeRun(row);
    const result = inspect(setup, strip);
    requireDigest(JSON.stringify(result.report), row.report_hash, '重放报告');
    return { row, setup, strip, result };
  }

  replay(input: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), report: result.report };
  }

  window(input: unknown, stage: string, bounds: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), ...tile(result, stage, bounds) };
  }

  diagnostics(input: unknown, config: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), ...opticalDiagnostics(result, config) };
  }

  evidence(input: unknown, filter: unknown, region: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), ...regionEvidence(result, filter, region) };
  }

  review(input: unknown, candidate: unknown, limits: unknown) {
    const { row, setup, strip } = this.recheck(input);
    const proposal = this.getSetup(candidate);
    return { ...identity(row), candidateHash: proposal.hash, ...compare(setup, decodeSetup(proposal), strip, limits) };
  }

  list(setupValue: unknown, cursorValue: unknown, limitValue: unknown) {
    const setup = this.getSetup(setupValue);
    decodeSetup(setup);
    const cursor = cursorValue === undefined ? '' : identifier(cursorValue, 'cursor');
    const limit = integer(limitValue, 'limit', 1, 100);
    const rows = this.db.prepare(`
      SELECT id, setup_id, setup_hash, input_hash, report_hash, pipeline FROM runs
      WHERE setup_id = ? AND id > ? ORDER BY id LIMIT ?
    `).all(setup.id, cursor, limit + 1) as unknown as SavedRun[];
    const visible = rows.slice(0, limit);
    for (const row of visible) {
      if (row.setup_hash !== setup.hash) throw new IntegrityFailure('目录存在未对应的标定');
    }
    return { items: visible.map(identity), next: rows.length > limit ? visible.at(-1)!.id : null };
  }

  private decodeProfile(row: SavedProfile): ThresholdProfile {
    const value = JSON.parse(row.payload) as ThresholdProfile;
    requireDigest(canonicalProfileContent(value), row.hash, '阈值配置档');
    if (value.id !== row.id) throw new IntegrityFailure('配置档身份不一致');
    if (value.pipeline !== thresholdPipeline) throw new IntegrityFailure('没有与记录匹配的阈值算子版本');
    return value;
  }

  private findProfile(id: string): SavedProfile | undefined {
    return this.db.prepare('SELECT * FROM threshold_profiles WHERE id = ?').get(id) as unknown as SavedProfile | undefined;
  }

  /** 用空白试条构建并冻结分层阈值配置档；冻结后任何新标注都不会改变其中阈值。 */
  freezeProfile(input: unknown) {
    const body = objectBody(input, 'profileRequest', ['id', 'setup', 'strips', 'policy']);
    const setupRow = this.getSetup(body.setup);
    const setup = decodeSetup(setupRow);
    const policy = readPolicy(body.policy);
    const profileId = identifier(body.id, 'profileRequest.id');
    const strips = stripSequence(body.strips, setup);
    const origins = strips.map(strip => strip.origin);
    // 先在事务外做确定性构建；指纹基于规范内容（不含登记时间），同输入重放得到同一指纹。
    const built = buildThresholdProfile({
      id: profileId, setup, setupHash: setupRow.hash, strips, origins, policy, now: new Date(),
    });
    const payload = profilePayload(built.profile);
    const hash = profileHash(built.profile);
    return this.transaction(() => {
      const existing = this.findProfile(profileId);
      if (existing) {
        if (existing.setup_hash !== setupRow.hash) throw new Conflict('同一配置档标识对应不同标定');
        if (existing.hash !== hash) throw new Conflict('同一配置档标识对应不同内容（阈值已冻结，不能改写）');
        return { id: profileId, hash: existing.hash, created: false as const, profile: this.decodeProfile(existing) };
      }
      const registry = this.provenance();
      for (const strip of strips) {
        const claim: MaterialClaim = {
          setupId: setup.id,
          acquisitionId: strip.origin.acquisitionId,
          segment: strip.origin.segment,
          stripId: strip.id,
          role: 'calibration',
          extent: strip.origin.extent,
        };
        const conflicts = registry.check(claim);
        if (conflicts.length) return { conflicts, created: false as const };
      }
      for (const strip of strips) {
        const claim: MaterialClaim = {
          setupId: setup.id,
          acquisitionId: strip.origin.acquisitionId,
          segment: strip.origin.segment,
          stripId: strip.id,
          role: 'calibration',
          extent: strip.origin.extent,
        };
        this.persistClaim(claim);
        registry.add(claim);
      }
      this.db.prepare('INSERT INTO threshold_profiles VALUES (?, ?, ?, ?, ?, ?)')
        .run(profileId, setup.id, setupRow.hash, payload, hash, thresholdPipeline);
      return { id: profileId, hash, created: true as const, profile: built.profile };
    });
  }

  profileInfo(idValue: unknown) {
    const id = identifier(idValue, 'profile');
    const row = this.findProfile(id);
    if (!row) throw new Missing('找不到阈值配置档 ' + id);
    return { id: row.id, setup: row.setup_id, hash: row.hash, profile: this.decodeProfile(row) };
  }

  /** 用冻结配置档检定有标注试条；试算结果不会修改阈值，未匹配区域只供复核。 */
  validate(input: unknown) {
    const body = objectBody(input, 'validationRequest', ['id', 'profile', 'strip']);
    const validationId = identifier(body.id, 'validationRequest.id');
    const profileRow = this.findProfile(identifier(body.profile, 'validationRequest.profile'));
    if (!profileRow) throw new Missing('找不到阈值配置档');
    const profile = this.decodeProfile(profileRow);
    const setupRow = this.getSetup(profile.setupId);
    if (setupRow.hash !== profileRow.setup_hash) throw new IntegrityFailure('配置档引用的标定已变更');
    const setup = decodeSetup(setupRow);
    const strip = readStrip(body.strip, setup);
    if (!strip.origin) throw new InputError('strip.origin', '检定材料必须登记原采集身份与物理范围');
    const origin = strip.origin;
    const payload = JSON.stringify(strip);
    const hash = digest(payload);
    return this.transaction(() => {
      const previous = this.db.prepare('SELECT * FROM validations WHERE id = ?').get(validationId) as unknown as SavedValidation | undefined;
      if (previous) {
        if (previous.input_hash !== hash || previous.profile_hash !== profileRow.hash) {
          throw new Conflict('同一检定标识对应不同材料或配置档');
        }
        return { id: validationId, created: false, report: JSON.parse(previous.report) as ValidationReport };
      }
      const registry = this.provenance();
      const claim: MaterialClaim = {
        setupId: setup.id,
        acquisitionId: origin.acquisitionId,
        segment: origin.segment,
        stripId: strip.id,
        role: 'validation',
        extent: origin.extent,
      };
      const conflicts = registry.check(claim);
      if (conflicts.length) return { conflicts, created: false as const };
      const run = validateStrip(
        setup, setupRow.hash, profile, profileRow.hash, strip,
        origin.acquisitionId, origin.segment,
      );
      const reportPayload = JSON.stringify(run.report);
      const reportHash = digest(reportPayload);
      this.persistClaim(claim);
      registry.add(claim);
      this.db.prepare('INSERT INTO validations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        validationId, profile.id, profileRow.hash, setup.id, setupRow.hash,
        origin.acquisitionId, payload, hash, reportPayload, reportHash, thresholdPipeline,
      );
      return { id: validationId, created: true as const, report: run.report, reportHash };
    });
  }

  private getValidation(idValue: unknown): SavedValidation {
    const id = identifier(idValue, 'validation');
    const row = this.db.prepare('SELECT * FROM validations WHERE id = ?').get(id) as unknown as SavedValidation | undefined;
    if (!row) throw new Missing('找不到检定记录 ' + id);
    return row;
  }

  validationReport(idValue: unknown) {
    const row = this.getValidation(idValue);
    requireDigest(row.report, row.report_hash, '检定报告');
    return { id: row.id, profile: row.profile_id, reportHash: row.report_hash, report: JSON.parse(row.report) as ValidationReport };
  }

  /** 重放检定：重新计算并比对报告指纹，确认每个响应使用的配置档版本未变。 */
  replayValidation(idValue: unknown) {
    const row = this.getValidation(idValue);
    requireDigest(row.input, row.input_hash, '检定材料');
    requireDigest(row.report, row.report_hash, '检定报告');
    const profileRow = this.findProfile(row.profile_id);
    if (!profileRow || profileRow.hash !== row.profile_hash) throw new IntegrityFailure('检定引用的配置档已变更');
    const setupRow = this.getSetup(row.setup_id);
    if (setupRow.hash !== row.setup_hash) throw new IntegrityFailure('检定引用的标定已变更');
    const setup = decodeSetup(setupRow);
    const profile = this.decodeProfile(profileRow);
    const strip = JSON.parse(row.input) as Strip;
    const run = validateStrip(
      setup, setupRow.hash, profile, profileRow.hash, strip, row.acquisition_id, strip.origin!.segment,
    );
    requireDigest(JSON.stringify(run.report), row.report_hash, '重放检定报告');
    return { id: row.id, profile: row.profile_id, reportHash: row.report_hash, report: run.report };
  }

  /** 换标定后复核原阈值的样本支持、留出误报与已知缺陷保留；候选配置档不覆盖原记录。 */
  reviewThresholds(input: unknown) {
    const body = objectBody(input, 'thresholdReview', [
      'profile', 'candidateSetup', 'blankStrips', 'annotatedStrips', 'limits',
    ]);
    const profileRow = this.findProfile(identifier(body.profile, 'thresholdReview.profile'));
    if (!profileRow) throw new Missing('找不到阈值配置档');
    const original = this.decodeProfile(profileRow);
    const originalSetupRow = this.getSetup(original.setupId);
    const originalSetup = decodeSetup(originalSetupRow);
    const candidateSetup = readSetup(body.candidateSetup);
    const candidateRow = this.db.prepare('SELECT id, payload, hash FROM setups WHERE id = ?').get(candidateSetup.id) as
      { id: string; payload: string; hash: string } | undefined;
    const candidateHash = candidateRow ? candidateRow.hash : digest(JSON.stringify(candidateSetup));
    const blanks = stripSequence(body.blankStrips, candidateSetup);
    const annotatedRaw = sequenceBody(body.annotatedStrips, 'thresholdReview.annotatedStrips', 1, 256);
    const annotated = annotatedRaw.map(item => {
      const strip = readStrip(item, candidateSetup);
      if (!strip.origin) throw new InputError('strip.origin', '复核材料必须登记采集身份');
      return { strip, origin: strip.origin };
    });
    const limits: ReviewLimits = readReviewLimits(body);
    const result = reviewProfile({
      original,
      originalSetup,
      candidateSetup,
      candidateSetupHash: candidateHash,
      blankStrips: blanks,
      blankOrigins: blanks.map(strip => strip.origin!),
      annotatedStrips: annotated,
      policy: original.policy,
      limits,
    });
    return result.review;
  }

  listProfiles(setupValue: unknown) {
    const setup = this.getSetup(setupValue);
    decodeSetup(setup);
    const rows = this.db.prepare('SELECT id, setup_id, hash, pipeline FROM threshold_profiles WHERE setup_id = ? ORDER BY id')
      .all(setup.id) as { id: string; setup_id: string; hash: string; pipeline: string }[];
    return { items: rows };
  }

  close() {
    this.db.close();
  }
}

export function portNumber(value: string) {
  if (!/^\d+$/.test(value)) throw new InputError('PORT', '端口格式错误');
  return integer(Number(value), 'PORT', 0, 65535);
}

function objectBody(input: unknown, field: string, allowed: string[]) {
  const body = object(input, field);
  strict(body, field, allowed);
  return body;
}

function sequenceBody(input: unknown, field: string, minimum: number, maximum: number): unknown[] {
  if (!Array.isArray(input) || input.length < minimum || input.length > maximum) {
    throw new InputError(field, '材料数量应在 ' + minimum + ' 至 ' + maximum + ' 之间');
  }
  return input;
}

function stripSequence(input: unknown, setup: Setup): (Strip & { origin: NonNullable<Strip['origin']> })[] {
  const items = sequenceBody(input, 'strips', 1, 256);
  const strips = items.map(item => readStrip(item, setup));
  for (const strip of strips) {
    if (!strip.origin) {
      throw new InputError('strip.origin', '校准材料必须登记原采集身份与物理范围');
    }
  }
  return strips as (Strip & { origin: NonNullable<Strip['origin']> })[];
}
