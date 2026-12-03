import type { Camera, Setup, Strip, MaterialOrigin } from '../src/contract.js';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';

export function thresholdCamera(id: string, view: Camera['view'], width: number): Camera {
  return {
    id, view, xOffset: 0, xPitch: 1, yOffset: 0,
    floor: 10, ceiling: 5100, trust: 1,
    columns: Array.from({ length: width }, () => ({ dark: 100, flat: 2100, variance: 1, enabled: true })),
  };
}

/** 三台相机：直射两路（D1、D2）+ 斜射一路（O1），用于构造不同参与光路签名。 */
export function thresholdSetup(): Setup {
  return {
    id: 'Lamp',
    width: 12,
    stride: 10,
    maximumRows: 24,
    cameras: [
      thresholdCamera('D1', 'direct', 12),
      thresholdCamera('D2', 'direct', 12),
      thresholdCamera('O1', 'oblique', 12),
    ],
    background: { radius: 4, minimumPeers: 3, varianceFloor: 1e-6, trimFraction: 0.2 },
    fusion: { disagreement: 0.1, maximumWeight: 1e6, minimumCoverage: 0.4 },
    filters: [
      { name: 'Bright', direction: 'bright', horizontal: [1], vertical: [1], minimumSupport: 0.4, weak: 3, strong: 5, minimumPixels: 2 },
      { name: 'Dark', direction: 'dark', horizontal: [1], vertical: [1], minimumSupport: 0.4, weak: 3, strong: 5, minimumPixels: 2 },
    ],
  };
}

interface BlankOptions {
  id: string;
  acquisition: string;
  rows: number;
  firstTick: number;
  /** 每台相机每格基线计数；用确定性的小幅波动制造可分的亮暗响应分布。 */
  hidden?: Record<string, number[]>;
  disabledCameras?: string[];
  seed: number;
}

function baseline(seed: number, x: number, y: number, cameraIndex: number): number {
  // 确定性伪波动，范围约 ±60 计数，保证空白条带响应有散布但无真实缺陷。
  const wave = Math.sin(seed * 13.37 + x * 1.7 + y * 2.3 + cameraIndex * 0.9) * 45;
  const ripple = Math.cos(seed * 7.1 + x * 0.6 - y * 1.1) * 18;
  return Math.round(1100 + wave + ripple);
}

export function blankStrip(options: BlankOptions): Strip {
  const setup = thresholdSetup();
  const active = setup.cameras.filter(camera => !options.disabledCameras?.includes(camera.id));
  return {
    id: options.id,
    setup: setup.id,
    firstTick: options.firstTick,
    rows: options.rows,
    scans: active.map((camera, cameraIndex) => ({
      camera: camera.id,
      exposure: 1,
      rows: Array.from({ length: options.rows }, (_, y) => ({
        tick: options.firstTick + y * setup.stride,
        counts: Array.from({ length: setup.width }, (_, x) => baseline(options.seed, x, y, cameraIndex)),
        hidden: options.hidden?.[camera.id] ?? [],
      })),
    })),
    truth: [],
  };
}

export function originFor(strip: Strip, setup: Setup, acquisition = strip.id, segment = strip.id): MaterialOrigin {
  return {
    acquisitionId: acquisition,
    segment,
    extent: { x: [0, setup.width], y: [0, strip.rows], firstTick: strip.firstTick, stride: setup.stride },
  };
}

export function withOrigin(strip: Strip, setup: Setup, acquisition = strip.id, segment = strip.id): Strip {
  return { ...strip, origin: originFor(strip, setup, acquisition, segment) };
}

/**
 * 检定条带：一条亮划痕纵向跨过两个支持层。
 * 上半段三台相机都在（双路签名），下半段斜射被遮挡且 D2 停用（单路直射签名）；
 * 再在最底行让所有直射相机也缺测，制造没有阈值证据的段。
 */
export function crossLayerStrip(): Strip {
  const setup = thresholdSetup();
  const rows = 12;
  const firstTick = 500;
  const scratchX = 6;
  const scans = setup.cameras.map((camera, cameraIndex) => ({
    camera: camera.id,
    exposure: 1,
    rows: Array.from({ length: rows }, (_, y) => ({
      tick: firstTick + y * setup.stride,
      counts: Array.from({ length: setup.width }, (_, x) => {
        let value = baseline(99, x, y, cameraIndex);
        if (x === scratchX && y >= 2 && y < 10) value += 900;
        return value;
      }),
      hidden: (() => {
        const hidden: number[] = [];
        // 斜射 O1 在 y=6..11 遮挡，下半段退化为直射单路。
        if (camera.id === 'O1' && y >= 6) hidden.push(...Array.from({ length: setup.width }, (_, x) => x));
        // 最底两行 D1、D2 同时遮挡 → 完全缺测，无阈值证据。
        if ((camera.id === 'D1' || camera.id === 'D2') && y >= 10) hidden.push(...Array.from({ length: setup.width }, (_, x) => x));
        return hidden;
      })(),
    })),
  }));
  return {
    id: 'CrossLayer',
    setup: setup.id,
    firstTick,
    rows,
    scans,
    truth: [
      { id: 'CrossScratch', filter: 'Bright', x: [6, 7], y: [2, 10], minimumOverlap: 0.3 },
      { id: 'EvidenceGap', filter: 'Bright', x: [6, 7], y: [10, 12], minimumOverlap: 0.2 },
    ],
  };
}

export function parsedThresholdSetup(): Setup {
  return readSetup(thresholdSetup());
}

export function parsedBlank(options: BlankOptions): Strip {
  return readStrip(blankStrip(options), parsedThresholdSetup());
}
