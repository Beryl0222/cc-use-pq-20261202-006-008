import type { Filter } from './contract.js';
import { createField, Reason } from './field.js';
import type { Field } from './field.js';
import type { Response } from './response.js';

export interface Rectangle {
  x: [number, number];
  y: [number, number];
}

export interface Span {
  row: number;
  start: number;
  end: number;
}

export interface Region {
  id: string;
  filter: string;
  bounds: Rectangle;
  pixels: number;
  strongPixels: number;
  cameraMask: number;
  peak: { x: number; y: number; score: number };
  center: { x: number; y: number };
  meanSupport: number;
  spans: Span[];
}

interface Component {
  spans: Span[];
  pixels: number;
  strong: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  top: number;
  support: number;
  cameraMask: number;
  sumX: number;
  sumY: number;
}

function runs(sorted: number[], width: number): Span[] {
  const spans: Span[] = [];
  for (const index of sorted) {
    const row = Math.floor(index / width);
    const x = index % width;
    const previous = spans.at(-1);
    if (previous?.row === row && previous.end === x) {
      previous.end++;
    } else {
      spans.push({ row, start: x, end: x + 1 });
    }
  }
  return spans;
}

function visit(response: Response, start: number, visited: Uint8Array, queue: Int32Array): Component {
  const { field, standardized, filter } = response;
  const width = field.width;
  const size = field.values.length;
  let end = 1;
  let strong = 0;
  let x0 = width;
  let x1 = 0;
  let y0 = field.rows;
  let y1 = 0;
  let top = start;
  let support = 0;
  let cameraMask = 0;
  let sumX = 0;
  let sumY = 0;
  function enqueue(index: number) {
    if (visited[index] || !field.available[index] || standardized[index] < filter.weak) return;
    visited[index] = 1;
    queue[end++] = index;
  }
  queue[0] = start;
  visited[start] = 1;
  for (let head = 0; head < end; head++) {
    const index = queue[head];
    const x = index % width;
    const y = Math.floor(index / width);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x + 1);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y + 1);
    sumX += x + 0.5;
    sumY += y + 0.5;
    cameraMask |= field.cameras[index];
    support += field.coverage[index];
    if (standardized[index] >= filter.strong) strong++;
    if (standardized[index] > standardized[top] ||
        (standardized[index] === standardized[top] && index < top)) top = index;
    if (x > 0) enqueue(index - 1);
    if (x + 1 < width) enqueue(index + 1);
    if (index >= width) enqueue(index - width);
    if (index + width < size) enqueue(index + width);
  }
  const sorted = Array.from(queue.subarray(0, end)).sort((a, b) => a - b);
  return { spans: runs(sorted, width), pixels: end, strong, x0, x1, y0, y1, top, support, cameraMask, sumX, sumY };
}

export function labelRegions(response: Response): Region[] {
  const { field, standardized, filter } = response;
  const visited = new Uint8Array(field.values.length);
  const queue = new Int32Array(field.values.length);
  const regions: Region[] = [];
  for (let start = 0; start < field.values.length; start++) {
    if (visited[start] || !field.available[start] || standardized[start] < filter.weak) continue;
    const shape = visit(response, start, visited, queue);
    if (shape.strong === 0 || shape.pixels < filter.minimumPixels) continue;
    regions.push({
      id: filter.name + '-' + start,
      filter: filter.name,
      bounds: { x: [shape.x0, shape.x1], y: [shape.y0, shape.y1] },
      pixels: shape.pixels,
      strongPixels: shape.strong,
      cameraMask: shape.cameraMask,
      peak: {
        x: shape.top % field.width,
        y: Math.floor(shape.top / field.width),
        score: standardized[shape.top],
      },
      center: { x: shape.sumX / shape.pixels, y: shape.sumY / shape.pixels },
      meanSupport: shape.support / shape.pixels,
      spans: shape.spans,
    });
  }
  return regions;
}

export function intersection(region: Pick<Region, 'bounds' | 'spans'>, rect: Rectangle): number {
  if (region.bounds.x[1] <= rect.x[0] || region.bounds.x[0] >= rect.x[1] ||
      region.bounds.y[1] <= rect.y[0] || region.bounds.y[0] >= rect.y[1]) return 0;
  return region.spans.reduce((sum, span) => {
    if (span.row < rect.y[0] || span.row >= rect.y[1]) return sum;
    return sum + Math.max(0, Math.min(span.end, rect.x[1]) - Math.max(span.start, rect.x[0]));
  }, 0);
}

/** 逐格阈值判定结果。unsupported 表示该格没有可适用的阈值证据，既不通过也不算普通漏检。 */
export type ThresholdCell = 'strong' | 'weak' | 'below' | 'unsupported';

export interface ThresholdLayer {
  /** 该格实际使用的阈值层键（filter:signature）。 */
  key: string;
  /** 回退级别：0 精确参与光路，1 同光路族回退，2 同极性全局回退，3 无证据。 */
  level: 0 | 1 | 2 | 3;
  cell: ThresholdCell;
}

export interface ThresholdComponent {
  id: string;
  filter: string;
  bounds: Rectangle;
  pixels: number;
  strongPixels: number;
  unsupportedPixels: number;
  cameraMask: number;
  peak: { x: number; y: number; score: number };
  meanSupport: number;
  spans: Span[];
  /** 组件包围盒内没有阈值证据的格，按行给出。 */
  unsupportedSpans: Span[];
  /** 每格使用的层键与回退级别。 */
  layers: { key: string; level: number; strong: number; weak: number }[];
  confirmed: boolean;
}

interface ThresholdVisitor extends Component {
  unsupported: number;
  layerKeys: Map<string, { level: number; strong: number; weak: number }>;
}

/**
 * 按逐格弱/强阈值标注四连通组件。unsupported 格不参与连通，也不计入噪声样本；
 * 组件内出现的 unsupported 格单独保留，供跨层证据不足报告。
 */
export function labelThresholdRegions(
  response: Response,
  layers: ThresholdLayer[],
  minimumPixels: number,
): ThresholdComponent[] {
  const { field, standardized, filter } = response;
  const width = field.width;
  const size = field.values.length;
  const visited = new Uint8Array(size);
  const queue = new Int32Array(size);
  const output: ThresholdComponent[] = [];
  const active = (index: number) => {
    const kind = layers[index]?.cell;
    return kind === 'weak' || kind === 'strong';
  };
  for (let start = 0; start < size; start++) {
    if (visited[start] || !active(start)) continue;
    let end = 1;
    let strong = 0;
    let unsupported = 0;
    let x0 = width;
    let x1 = 0;
    let y0 = field.rows;
    let y1 = 0;
    let top = start;
    let support = 0;
    let cameraMask = 0;
    let sumX = 0;
    let sumY = 0;
    const layerKeys = new Map<string, { level: number; strong: number; weak: number }>();
    function enqueue(index: number) {
      if (visited[index] || !active(index)) return;
      visited[index] = 1;
      queue[end++] = index;
    }
    queue[0] = start;
    visited[start] = 1;
    for (let head = 0; head < end; head++) {
      const index = queue[head];
      const x = index % width;
      const y = Math.floor(index / width);
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x + 1);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y + 1);
      sumX += x + 0.5;
      sumY += y + 0.5;
      cameraMask |= field.cameras[index];
      support += field.coverage[index];
      const layer = layers[index];
      const entry = layerKeys.get(layer.key) ?? { level: layer.level, strong: 0, weak: 0 };
      if (layer.cell === 'strong') {
        strong++;
        entry.strong++;
      } else {
        entry.weak++;
      }
      layerKeys.set(layer.key, entry);
      if (standardized[index] > standardized[top] ||
          (standardized[index] === standardized[top] && index < top)) top = index;
      if (x > 0) enqueue(index - 1);
      if (x + 1 < width) enqueue(index + 1);
      if (index >= width) enqueue(index - width);
      if (index + width < size) enqueue(index + width);
    }
    const sorted = Array.from(queue.subarray(0, end)).sort((a, b) => a - b);
    const spans = runs(sorted, width);
    const covered = new Uint8Array(size);
    for (const span of spans) covered.fill(1, span.row * width + span.start, span.row * width + span.end);
    const unsupportedCells: number[] = [];
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const index = y * width + x;
        if (covered[index]) continue;
        unsupported++;
        unsupportedCells.push(index);
      }
    }
    if (end < minimumPixels) continue;
    output.push({
      id: filter.name + '-' + start,
      filter: filter.name,
      bounds: { x: [x0, x1], y: [y0, y1] },
      pixels: end,
      strongPixels: strong,
      unsupportedPixels: unsupported,
      cameraMask,
      peak: { x: top % width, y: Math.floor(top / width), score: standardized[top] },
      meanSupport: support / end,
      spans,
      unsupportedSpans: runs(unsupportedCells, width),
      layers: [...layerKeys].map(([key, value]) => ({ key, ...value })),
      confirmed: strong > 0,
    });
  }
  return output;
}

/** 生成一个与响应网格同形的原因位字段，标记完全没有阈值证据的格。 */
export function unsupportedField(response: Response, layers: ThresholdLayer[]): Field {
  const field = createField(response.field.width, response.field.rows);
  for (let i = 0; i < field.values.length; i++) {
    if (layers[i]?.cell === 'unsupported') {
      field.reason[i] = Reason.Filter;
      field.available[i] = 0;
    } else if (response.field.available[i]) {
      field.available[i] = 1;
    }
  }
  return field;
}
