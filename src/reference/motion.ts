import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_REFERENCE_MOTION,
  type MotionDirection,
  type MotionPreset,
  type ReferenceFrameAnalysis,
  type ReferenceMotion,
  type TransitionKind,
} from './contract.js';
import { ensureDir, run, sha256 } from '../util.js';

const SAMPLE_WIDTH = 54;
const SAMPLE_HEIGHT = 96;
const SAMPLE_FPS = 8;
const SEARCH_RADIUS = 4;
const SEARCH_STRIDE = 2;
const MAX_STORED_SAMPLES = 32;

type GrayFrame = {
  at: number;
  data: Buffer;
  mean: number;
};

export type MotionWindow = {
  id: string;
  t0: number;
  t1: number;
  frames?: ReferenceFrameAnalysis[];
};

type PairMetric = {
  at: number;
  energy: number;
  shiftX: number;
  shiftY: number;
  lumaDelta: number;
};

type Transition = {
  kind: TransitionKind;
  duration: number;
  confidence: number;
};

function clamp(value: number, low = 0, high = 1) {
  return Math.max(low, Math.min(high, value));
}

function round(value: number) {
  return Number(value.toFixed(4));
}

function readFrames(bytes: Buffer, fps: number): GrayFrame[] {
  const size = SAMPLE_WIDTH * SAMPLE_HEIGHT;
  const count = Math.floor(bytes.length / size);
  const frames: GrayFrame[] = [];
  for (let index = 0; index < count; index++) {
    const data = bytes.subarray(index * size, (index + 1) * size);
    let total = 0;
    for (const value of data) total += value;
    frames.push({
      at: (index + 0.5) / fps,
      data,
      mean: total / size / 255,
    });
  }
  return frames;
}

export async function sampleVideoFrames(source: string, workDir: string) {
  await ensureDir(workDir);
  const output = join(workDir, `motion-${sha256(source).slice(0, 10)}.gray`);
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-i',
    source,
    '-vf',
    `fps=${SAMPLE_FPS},scale=${SAMPLE_WIDTH}:${SAMPLE_HEIGHT}:flags=area,format=gray`,
    '-f',
    'rawvideo',
    output,
  ], { timeout: 5 * 60_000 });
  return readFrames(await fs.readFile(output), SAMPLE_FPS);
}

export async function sampleImageSequence(pattern: string, fps: number, workDir: string, startNumber = 0) {
  await ensureDir(workDir);
  const output = join(workDir, 'motion-sequence.gray');
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-framerate',
    String(fps),
    '-start_number',
    String(startNumber),
    '-i',
    pattern,
    '-vf',
    `scale=${SAMPLE_WIDTH}:${SAMPLE_HEIGHT}:flags=area,format=gray`,
    '-f',
    'rawvideo',
    output,
  ], { timeout: 5 * 60_000 });
  return readFrames(await fs.readFile(output), fps);
}

function energyAt(left: GrayFrame, right: GrayFrame) {
  let total = 0;
  for (let index = 0; index < left.data.length; index++) {
    total += Math.abs(left.data[index]! - right.data[index]!);
  }
  return clamp(total / left.data.length / 255);
}

function bestShift(left: GrayFrame, right: GrayFrame) {
  const marginX = Math.max(6, Math.round(SAMPLE_WIDTH * 0.14));
  const marginY = Math.max(8, Math.round(SAMPLE_HEIGHT * 0.1));
  let best = { x: 0, y: 0, score: Number.POSITIVE_INFINITY };
  for (let dy = -SEARCH_RADIUS; dy <= SEARCH_RADIUS; dy++) {
    for (let dx = -SEARCH_RADIUS; dx <= SEARCH_RADIUS; dx++) {
      let total = 0;
      let samples = 0;
      for (let y = marginY; y < SAMPLE_HEIGHT - marginY; y += SEARCH_STRIDE) {
        const otherY = y + dy;
        if (otherY < 0 || otherY >= SAMPLE_HEIGHT) continue;
        for (let x = marginX; x < SAMPLE_WIDTH - marginX; x += SEARCH_STRIDE) {
          const otherX = x + dx;
          if (otherX < 0 || otherX >= SAMPLE_WIDTH) continue;
          const current = right.data[y * SAMPLE_WIDTH + x]!;
          const previous = left.data[otherY * SAMPLE_WIDTH + otherX]!;
          total += Math.abs(current - previous);
          samples++;
        }
      }
      const score = samples ? total / samples / 255 : Number.POSITIVE_INFINITY;
      if (score < best.score) best = { x: dx, y: dy, score };
    }
  }
  return best;
}

function lkFlow(left: GrayFrame, right: GrayFrame) {
  let a11 = 0;
  let a12 = 0;
  let a22 = 0;
  let b1 = 0;
  let b2 = 0;
  let samples = 0;
  const marginX = 2;
  const marginY = 2;
  for (let y = marginY; y < SAMPLE_HEIGHT - marginY; y++) {
    for (let x = marginX; x < SAMPLE_WIDTH - marginX; x++) {
      const index = y * SAMPLE_WIDTH + x;
      const ix = (right.data[index + 1]! - right.data[index - 1]!) / 510;
      const iy = (right.data[index + SAMPLE_WIDTH]! - right.data[index - SAMPLE_WIDTH]!) / 510;
      const it = (right.data[index]! - left.data[index]!) / 255;
      const gradient = Math.hypot(ix, iy);
      if (gradient < 0.015 || Math.abs(it) < 0.0015) continue;
      const weight = Math.min(1, gradient * 18);
      a11 += ix * ix * weight;
      a12 += ix * iy * weight;
      a22 += iy * iy * weight;
      b1 -= ix * it * weight;
      b2 -= iy * it * weight;
      samples++;
    }
  }
  const determinant = a11 * a22 - a12 * a12;
  if (samples < 40 || Math.abs(determinant) < 1e-7) {
    return { x: 0, y: 0, reliable: false };
  }
  const x = (b1 * a22 - b2 * a12) / determinant;
  const y = (a11 * b2 - a12 * b1) / determinant;
  return {
    x: Math.max(-SEARCH_RADIUS, Math.min(SEARCH_RADIUS, x)),
    y: Math.max(-SEARCH_RADIUS, Math.min(SEARCH_RADIUS, y)),
    reliable: Math.hypot(x, y) < SEARCH_RADIUS * 0.9,
  };
}

function pairMetric(left: GrayFrame, right: GrayFrame): PairMetric {
  const energy = energyAt(left, right);
  const lumaDelta = Math.abs(left.mean - right.mean);
  const translationEvidence = energy >= 0.0015 && lumaDelta < Math.max(0.0025, energy * 0.4);
  const flow = translationEvidence ? lkFlow(left, right) : { x: 0, y: 0, reliable: false };
  const block = translationEvidence ? bestShift(left, right) : { x: 0, y: 0 };
  const shiftX = flow.reliable ? flow.x : translationEvidence ? -block.x : 0;
  const shiftY = flow.reliable ? flow.y : translationEvidence ? -block.y : 0;
  return {
    at: round((left.at + right.at) / 2),
    energy: round(energy),
    shiftX: round(shiftX / SAMPLE_WIDTH),
    shiftY: round(shiftY / SAMPLE_HEIGHT),
    lumaDelta: round(lumaDelta),
  };
}

function directionOf(x: number, y: number): MotionDirection {
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  if (Math.max(ax, ay) < 0.0025) return 'none';
  if (ax > 0.0025 && ay > 0.0025 && Math.min(ax, ay) / Math.max(ax, ay) > 0.6) return 'mixed';
  if (ax >= ay) return x < 0 ? 'left' : 'right';
  return y < 0 ? 'up' : 'down';
}

function presetFor(
  energy: number,
  magnitude: number,
  lumaMotion: number,
  coherence: number,
  direction: MotionDirection,
): MotionPreset {
  if (energy < 0.006 && magnitude < 0.003) return 'hold';
  if (direction === 'left' || direction === 'right') return direction === 'left' ? 'slide-left' : 'slide-right';
  if (direction === 'up' || direction === 'down') return 'rise';
  if (direction === 'mixed') return 'mixed';
  if (lumaMotion >= 0.012) return 'reveal';
  if (energy >= 0.032) return 'push';
  if (coherence < 0.32) return 'mixed';
  return energy >= 0.012 ? 'drift' : 'hold';
}

function storedSamples(metrics: PairMetric[]) {
  if (metrics.length <= MAX_STORED_SAMPLES) return metrics;
  const step = (metrics.length - 1) / (MAX_STORED_SAMPLES - 1);
  return Array.from({ length: MAX_STORED_SAMPLES }, (_, index) => metrics[Math.round(index * step)]!);
}

function transitionAt(frames: GrayFrame[], at: number, duration: number): Transition {
  if (at <= 0.01 || at >= duration - 0.01) {
    return { kind: 'cut', duration: 0, confidence: 1 };
  }
  const window = frames.filter((frame) => frame.at >= at - 0.55 && frame.at <= at + 0.55);
  const before = window.filter((frame) => frame.at < at).at(-1);
  const after = window.filter((frame) => frame.at >= at)[0];
  if (!before || !after) return { kind: 'unknown', duration: 0, confidence: 0.2 };

  const cross = energyAt(before, after);
  const low = window.filter((frame) => frame.mean < 0.018);
  const context = window.filter((frame) => Math.abs(frame.at - at) > 0.14);
  const contextFloor = context.length
    ? Math.min(...context.map((frame) => frame.mean))
    : Math.min(...window.map((frame) => frame.mean));
  const blackDip = low.length > 0 && contextFloor >= 0.025;
  if (blackDip) {
    const times = low.map((frame) => frame.at);
    const start = Math.min(...times);
    const end = Math.max(...times);
    return {
      kind: 'fade',
      duration: round(clamp(Math.max(0.12, end - start + 0.2), 0, 0.8)),
      confidence: clamp(0.62 + low.length * 0.08),
    };
  }

  const elevated = [];
  for (let index = 1; index < window.length; index++) {
    const left = window[index - 1]!;
    const right = window[index]!;
    if (energyAt(left, right) > 0.012) elevated.push(right.at);
  }
  if (elevated.length >= 3 && elevated.length >= 0.25 * 8) {
    const span = Math.max(...elevated) - Math.min(...elevated);
    if (span >= 0.2 && cross < 0.18) {
      return {
        kind: 'dissolve',
        duration: round(clamp(span, 0.2, 0.8)),
        confidence: 0.58,
      };
    }
  }
  return {
    kind: 'cut',
    duration: 0,
    confidence: cross >= 0.025 ? 0.88 : 0.45,
  };
}

function analyzeWindow(frames: GrayFrame[], window: MotionWindow): ReferenceMotion {
  const inner = frames.filter((frame) => frame.at >= window.t0 && frame.at <= window.t1);
  const metrics: PairMetric[] = [];
  for (let index = 1; index < inner.length; index++) {
    metrics.push(pairMetric(inner[index - 1]!, inner[index]!));
  }
  if (!metrics.length) {
    return {
      ...DEFAULT_REFERENCE_MOTION,
      transitionIn: transitionAt(frames, window.t0, frames.at(-1)?.at ?? window.t1).kind,
      transitionOut: transitionAt(frames, window.t1, frames.at(-1)?.at ?? window.t1).kind,
    };
  }

  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const meanEnergy = mean(metrics.map((metric) => metric.energy));
  const meanX = mean(metrics.map((metric) => metric.shiftX));
  const meanY = mean(metrics.map((metric) => metric.shiftY));
  const meanAbsX = mean(metrics.map((metric) => Math.abs(metric.shiftX)));
  const meanAbsY = mean(metrics.map((metric) => Math.abs(metric.shiftY)));
  const lumaMotion = mean(metrics.map((metric) => metric.lumaDelta));
  const magnitude = clamp(Math.hypot(meanAbsX, meanAbsY));
  const resultant = Math.hypot(meanX, meanY);
  const coherence = magnitude < 0.0004 ? 1 : clamp(resultant / magnitude);
  const direction = directionOf(meanX, meanY);
  const energy = clamp(meanEnergy * 5);
  const preset = presetFor(meanEnergy, magnitude, lumaMotion, coherence, direction);
  const transitionIn = transitionAt(frames, window.t0, frames.at(-1)?.at ?? window.t1);
  const transitionOut = transitionAt(frames, window.t1, frames.at(-1)?.at ?? window.t1);

  return {
    preset,
    energy: round(energy),
    direction,
    magnitude: round(magnitude),
    coherence: round(coherence),
    lumaMotion: round(lumaMotion),
    transitionIn: transitionIn.kind,
    transitionOut: transitionOut.kind,
    transitionDuration: round(
      Math.max(
        transitionIn.kind === 'cut' ? 0 : transitionIn.duration,
        transitionOut.kind === 'cut' ? 0 : transitionOut.duration,
      ),
    ),
    confidence: round(
      clamp(
        0.34 +
          Math.min(0.34, metrics.length * 0.035) +
          Math.min(0.18, magnitude * 10) +
          Math.min(0.14, Math.max(transitionIn.confidence, transitionOut.confidence) * 0.14),
      ),
    ),
    samples: storedSamples(metrics).map((metric) => ({
      at: metric.at,
      energy: metric.energy,
      shiftX: metric.shiftX,
      shiftY: metric.shiftY,
      lumaDelta: metric.lumaDelta,
    })),
  };
}

export function motionProfiles(frames: GrayFrame[], windows: MotionWindow[]) {
  return new Map(windows.map((window) => [window.id, analyzeWindow(frames, window)]));
}

export async function analyzeReferenceMotion(source: string, workDir: string, windows: MotionWindow[]) {
  const frames = await sampleVideoFrames(source, workDir);
  return motionProfiles(frames, windows);
}

export function toShotMotion(motion: ReferenceMotion) {
  const transition = (kind: TransitionKind) =>
    kind === 'cut' ? 'cut' as const : 'fade' as const;
  const directional =
    motion.preset === 'slide-left' ||
    motion.preset === 'slide-right' ||
    motion.preset === 'rise' ||
    motion.preset === 'mixed';
  const transitionDuration =
    motion.transitionIn === 'cut' && motion.transitionOut === 'cut'
      ? 0
      : round(clamp(motion.transitionDuration || 0.32, 0.12, 0.6));
  return {
    preset: motion.preset,
    intensity: round(
      clamp(
        motion.energy * 0.7 + motion.magnitude * 14,
        directional ? 0.4 : 0.08,
        1,
      ),
    ),
    duration: round(clamp(0.28 + motion.energy * 0.42, 0.28, 0.7)),
    direction: motion.direction,
    transitionIn: transition(motion.transitionIn),
    transitionOut: transition(motion.transitionOut),
    transitionDuration,
  };
}
