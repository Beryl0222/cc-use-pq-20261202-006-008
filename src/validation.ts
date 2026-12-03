import { inspect } from './inspect.js';
import type { Inspection } from './inspect.js';
import { intersection, labelThresholdRegions } from './regions.js';
import type { ThresholdComponent, ThresholdLayer } from './regions.js';
import { familyOf, resolveStratum } from './threshold.js';
import type { ThresholdProfile } from './threshold.js';
import type { Response as FilterResponse } from './response.js';
import type { Setup, Strip, TruthMark } from './contract.js';

export interface CellDecision {
  x: number;
  y: number;
  score: number | null;
  cell: ThresholdLayer['cell'];
  layerKey: string | null;
  fallbackLevel: 0 | 1 | 2 | 3;
  cameraMask: number;
  profileId: string;
  profileHash: string;
}

export interface ValidationMark {
  mark: string;
  /**
   * matched：有阈值证据的组件与标注匹配；
   * missed：标注区域可观察但没有任何确认组件；
   * evidence-insufficient：标注区域内存在没有阈值证据的格，结论不能补成通过或普通漏检；
   * unobservable：半数以上格不可观察。
   */
  status: 'matched' | 'missed' | 'evidence-insufficient' | 'unobservable';
  component: string | null;
  overlap: number | null;
  availablePixels: number;
  unsupportedPixels: number;
  totalPixels: number;
}

export interface FalseAlarmCount {
  layerKey: string;
  fallbackLevel: number;
  weakCells: number;
  strongCells: number;
  unsupportedCells: number;
}

export interface ResponseValidation {
  name: string;
  direction: 'bright' | 'dark';
  components: ThresholdComponent[];
  /** 没有与任何标注匹配的确认组件（人工复核候选），不回改冻结阈值。 */
  unmatchedComponents: string[];
  /** 只越过弱阈值、没有强阈值种子的弱格岛：不能当作已确认误报。 */
  unconfirmedComponents: string[];
  falseAlarms: FalseAlarmCount[];
  cellsWithoutEvidence: number;
  marks: ValidationMark[];
  measurement: {
    annotated: number;
    observable: number;
    matched: number;
    missed: number;
    evidenceInsufficient: number;
    unobservable: number;
    recall: number | null;
  };
}

export interface ValidationReport {
  kind: 'threshold-validation';
  profile: string;
  profileHash: string;
  profilePipeline: string;
  setup: string;
  setupHash: string;
  strip: string;
  acquisitionId: string;
  segment: string;
  frozen: true;
  grid: { width: number; rows: number; firstTick: number; stride: number };
  responses: ResponseValidation[];
}

export interface ValidationRun {
  inspection: Inspection;
  layersByResponse: Map<string, ThresholdLayer[]>;
  report: ValidationReport;
}

function buildLayers(
  setup: Setup,
  responses: FilterResponse[],
  profile: ThresholdProfile,
): Map<string, ThresholdLayer[]> {
  const result = new Map<string, ThresholdLayer[]>();
  for (const response of responses) {
    const { field, standardized, filter } = response;
    const spec = setup.filters.find(item => item.name === filter.name)!;
    const layers: ThresholdLayer[] = new Array(field.values.length);
    for (let i = 0; i < field.values.length; i++) {
      if (!field.available[i]) {
        layers[i] = { key: 'unavailable', level: 3, cell: 'unsupported' };
        continue;
      }
      const mask = field.cameras[i];
      const resolved = resolveStratum(profile, filter.name, mask, familyOf(setup, mask), spec.direction);
      if (!resolved) {
        layers[i] = { key: 'no-evidence', level: 3, cell: 'unsupported' };
        continue;
      }
      const score = standardized[i];
      const cell: ThresholdLayer['cell'] = score >= resolved.record.strong ? 'strong'
        : score >= resolved.record.weak ? 'weak' : 'below';
      layers[i] = { key: resolved.record.key, level: resolved.level, cell };
    }
    result.set(filter.name, layers);
  }
  return result;
}

function validateMarks(
  truth: TruthMark[],
  filter: string,
  components: ThresholdComponent[],
  layers: ThresholdLayer[],
  width: number,
): ValidationMark[] {
  const marks = truth.filter(mark => mark.filter === filter);
  // 直接用线性计数，保持证据不足与可观察格的判定显式。
  const countInRect = (rect: TruthMark, predicate: (index: number) => boolean) => {
    let count = 0;
    for (let y = rect.y[0]; y < rect.y[1]; y++) {
      for (let x = rect.x[0]; x < rect.x[1]; x++) {
        if (predicate(y * width + x)) count++;
      }
    }
    return count;
  };
  return marks.map(mark => {
    const total = (mark.x[1] - mark.x[0]) * (mark.y[1] - mark.y[0]);
    const available = countInRect(mark, i => layers[i].cell !== 'unsupported');
    const unsupportedCells = countInRect(mark, i => layers[i].cell === 'unsupported');
    if (available < Math.ceil(total / 2)) {
      return {
        mark: mark.id, status: 'unobservable', component: null, overlap: null,
        availablePixels: available, unsupportedPixels: unsupportedCells, totalPixels: total,
      };
    }
    let best: { component: ThresholdComponent; overlap: number } | undefined;
    for (const component of components) {
      // 只有含强阈值种子的确认组件才能匹配标注；纯弱格岛不是已确认报警。
      if (!component.confirmed) continue;
      const pixels = intersection(component, mark);
      if (!pixels) continue;
      const overlap = pixels / (total + component.pixels - pixels);
      if (overlap + 1e-12 >= mark.minimumOverlap && (!best || overlap > best.overlap)) {
        best = { component, overlap };
      }
    }
    if (best) {
      return {
        mark: mark.id, status: 'matched', component: best.component.id, overlap: best.overlap,
        availablePixels: available, unsupportedPixels: unsupportedCells, totalPixels: total,
      };
    }
    if (unsupportedCells > 0) {
      return {
        mark: mark.id, status: 'evidence-insufficient', component: null, overlap: null,
        availablePixels: available, unsupportedPixels: unsupportedCells, totalPixels: total,
      };
    }
    return {
      mark: mark.id, status: 'missed', component: null, overlap: null,
      availablePixels: available, unsupportedPixels: 0, totalPixels: total,
    };
  });
}

function falseAlarmBreakdown(layers: ThresholdLayer[]): FalseAlarmCount[] {
  const map = new Map<string, FalseAlarmCount>();
  layers.forEach(layer => {
    if (layer.cell === 'below') return;
    const key = layer.key + '@' + layer.level;
    let entry = map.get(key);
    if (!entry) {
      entry = { layerKey: layer.key, fallbackLevel: layer.level, weakCells: 0, strongCells: 0, unsupportedCells: 0 };
      map.set(key, entry);
    }
    if (layer.cell === 'strong') entry.strongCells++;
    else if (layer.cell === 'weak') entry.weakCells++;
    else entry.unsupportedCells++;
  });
  return [...map.values()].sort((a, b) => a.layerKey.localeCompare(b.layerKey));
}

export function validateStrip(
  setup: Setup,
  setupHash: string,
  profile: ThresholdProfile,
  profileHashValue: string,
  strip: Strip,
  acquisitionId: string,
  segment: string,
  options: { allowSetupMismatch?: boolean } = {},
): ValidationRun {
  if (profile.setupId !== setup.id && !options.allowSetupMismatch) {
    throw new Error('阈值配置档与标定不匹配');
  }
  const inspection = inspect(setup, strip);
  const layersByResponse = buildLayers(setup, inspection.responseObjects, profile);
  const responses: ResponseValidation[] = inspection.report.responses.map((group, index) => {
    const spec = setup.filters.find(item => item.name === group.name)!;
    const layers = layersByResponse.get(group.name)!;
    const components = labelThresholdRegions(
      inspection.responseObjects[index],
      layers,
      spec.minimumPixels,
    );
    const marks = validateMarks(strip.truth, group.name, components, layers, setup.width);
    const matchedIds = new Set(marks.filter(mark => mark.component).map(mark => mark.component!));
    const matched = marks.filter(mark => mark.status === 'matched').length;
    const missed = marks.filter(mark => mark.status === 'missed').length;
    const evidenceInsufficient = marks.filter(mark => mark.status === 'evidence-insufficient').length;
    const unobservable = marks.filter(mark => mark.status === 'unobservable').length;
    const observable = matched + missed + evidenceInsufficient;
    return {
      name: group.name,
      direction: spec.direction,
      components,
      unmatchedComponents: components
        .filter(component => component.confirmed && !matchedIds.has(component.id))
        .map(component => component.id),
      unconfirmedComponents: components
        .filter(component => !component.confirmed)
        .map(component => component.id),
      falseAlarms: falseAlarmBreakdown(layers),
      cellsWithoutEvidence: layers.filter(layer => layer.cell === 'unsupported').length,
      marks,
      measurement: {
        annotated: marks.length,
        observable,
        matched,
        missed,
        evidenceInsufficient,
        unobservable,
        recall: observable === 0 ? null : matched / observable,
      },
    };
  });
  const report: ValidationReport = {
    kind: 'threshold-validation',
    profile: profile.id,
    profileHash: profileHashValue,
    profilePipeline: profile.pipeline,
    setup: setup.id,
    setupHash,
    strip: strip.id,
    acquisitionId,
    segment,
    frozen: true,
    grid: { width: setup.width, rows: strip.rows, firstTick: strip.firstTick, stride: setup.stride },
    responses,
  };
  return { inspection, layersByResponse, report };
}

export function decisionWindow(run: ValidationRun, filter: string, left: number, top: number, width: number, height: number): CellDecision[] {
  const layers = run.layersByResponse.get(filter);
  if (!layers) throw new Error('没有这一响应类型');
  const response = run.inspection.responseObjects.find(item => item.filter.name === filter)!;
  const output: CellDecision[] = [];
  for (let y = top; y < top + height; y++) {
    for (let x = left; x < left + width; x++) {
      const i = y * response.field.width + x;
      const layer = layers[i];
      output.push({
        x,
        y,
        score: response.standardized[i],
        cell: layer.cell,
        layerKey: layer.level === 3 ? null : layer.key,
        fallbackLevel: layer.level,
        cameraMask: response.field.cameras[i],
        profileId: run.report.profile,
        profileHash: run.report.profileHash,
      });
    }
  }
  return output;
}
