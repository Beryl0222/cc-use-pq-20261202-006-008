import { integer, identifier, object, strict, InputError } from './contract.js';
import type { Setup, Strip, MaterialOrigin, PhysicalExtent } from './contract.js';

export type { MaterialOrigin, PhysicalExtent };

/**
 * 物理试条的采集身份与物理范围。
 * acquisitionId 标识原始采集（与文件名、片段标识无关）；
 * extent 以统一网格的闭开区间登记物理覆盖，供相交检测使用。
 */
export interface MaterialClaim {
  setupId: string;
  acquisitionId: string;
  segment: string;
  stripId: string;
  role: 'calibration' | 'validation';
  extent: PhysicalExtent;
}

export interface ProvenanceConflict {
  code: 'duplicate-acquisition' | 'overlapping-extent' | 'role-reuse';
  against: string;
  role: 'calibration' | 'validation';
  detail: string;
}

export class ProvenanceError extends Error {
  constructor(public readonly conflicts: ProvenanceConflict[]) {
    super('材料身份或物理范围冲突：' + conflicts.map(item => item.detail).join('；'));
    this.name = 'ProvenanceError';
  }
}

const segmentPattern = /^[A-Za-z0-9_.-]{1,63}$/;

/** 未显式声明来源时，沿用片段标识作为采集身份并覆盖整个登记网格。 */
export function readOrigin(input: unknown, strip: Strip, setup: Setup): MaterialOrigin {
  if (input === undefined) {
    return {
      acquisitionId: strip.id,
      segment: strip.id,
      extent: {
        x: [0, setup.width],
        y: [0, strip.rows],
        firstTick: strip.firstTick,
        stride: setup.stride,
      },
    };
  }
  const data = object(input, 'strip.origin');
  strict(data, 'strip.origin', ['acquisitionId', 'segment', 'extent']);
  const acquisitionId = identifier(data.acquisitionId, 'strip.origin.acquisitionId');
  const segment = data.segment;
  if (typeof segment !== 'string' || !segmentPattern.test(segment)) {
    throw new InputError('strip.origin.segment', '片段标识须为 1 至 63 个字母数字、点、下划线或连字符');
  }
  const extentInput = object(data.extent, 'strip.origin.extent');
  strict(extentInput, 'strip.origin.extent', ['x', 'y', 'firstTick', 'stride']);
  // extent 表达膜卷上的物理范围，可超出本条带的网格索引，用于跨窗口的相交检测。
  const x = readRange(extentInput.x, 'strip.origin.extent.x', -1_000_000, 1_000_000);
  const y = readRange(extentInput.y, 'strip.origin.extent.y', -1_000_000, 1_000_000);
  const firstTick = integer(extentInput.firstTick, 'strip.origin.extent.firstTick', -1e12, 1e12);
  const stride = integer(extentInput.stride, 'strip.origin.extent.stride', 1, 1_000_000);
  return { acquisitionId, segment, extent: { x, y, firstTick, stride } };
}

function readRange(value: unknown, field: string, minimum: number, maximum: number): [number, number] {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new InputError(field, '应为两个整数的闭开区间');
  }
  const start = integer(value[0], field + '[0]', minimum, maximum);
  const end = integer(value[1], field + '[1]', minimum, maximum);
  if (start >= end) throw new InputError(field, '区间必须非空且左闭右开');
  return [start, end];
}

export function extentsIntersect(a: PhysicalExtent, b: PhysicalExtent): boolean {
  return a.x[0] < b.x[1] && b.x[0] < a.x[1] && a.y[0] < b.y[1] && b.y[0] < a.y[1];
}

/**
 * 按标定隔离的材料登记处。同一物理采集（无论改文件名或片段标识）只能登记一次；
 * 物理范围相交的不同采集不能同时进入同一角色流程；已用于校准的材料不得再用于检定。
 */
export class ProvenanceRegistry {
  private readonly claims = new Map<string, MaterialClaim[]>();

  constructor(initial: MaterialClaim[] = []) {
    for (const claim of initial) this.add(claim);
  }

  private list(setupId: string): MaterialClaim[] {
    let items = this.claims.get(setupId);
    if (!items) {
      items = [];
      this.claims.set(setupId, items);
    }
    return items;
  }

  add(claim: MaterialClaim): void {
    const conflicts = this.check(claim);
    if (conflicts.length) throw new ProvenanceError(conflicts);
    this.list(claim.setupId).push(cloneClaim(claim));
  }

  check(claim: MaterialClaim): ProvenanceConflict[] {
    const conflicts: ProvenanceConflict[] = [];
    for (const existing of this.list(claim.setupId)) {
      if (existing.acquisitionId === claim.acquisitionId) {
        conflicts.push({
          code: 'duplicate-acquisition',
          against: existing.stripId,
          role: existing.role,
          detail: `采集 ${claim.acquisitionId} 已由片段 ${existing.stripId} 登记（${existing.role}），改名或换片段标识不构成新材料`,
        });
      }
      if (extentsIntersect(existing.extent, claim.extent)) {
        conflicts.push({
          code: 'overlapping-extent',
          against: existing.stripId,
          role: existing.role,
          detail: `与片段 ${existing.stripId} 的物理范围相交：x[${existing.extent.x}] y[${existing.extent.y}]`,
        });
      }
      if (existing.acquisitionId === claim.acquisitionId && existing.role !== claim.role) {
        conflicts.push({
          code: 'role-reuse',
          against: existing.stripId,
          role: existing.role,
          detail: `材料已用于 ${existing.role}，不能再进入 ${claim.role}`,
        });
      }
    }
    return conflicts;
  }

  claimsFor(setupId: string): MaterialClaim[] {
    return this.list(setupId).map(cloneClaim);
  }

  toJSON(): MaterialClaim[] {
    return [...this.claims.values()].flat().map(cloneClaim);
  }
}

function cloneClaim(claim: MaterialClaim): MaterialClaim {
  return {
    ...claim,
    extent: { ...claim.extent, x: [...claim.extent.x] as [number, number], y: [...claim.extent.y] as [number, number] },
  };
}
