import { z } from 'zod';
import type { ProjectStore } from '../project-store.js';
import { readJsonOrNull, writeJson } from '../util.js';
import type { ReferenceAnalysis, ReferenceShot, ReplicaPlan, ReplicaPlanShot } from './contract.js';
import { nativeLayoutSchema, nativeLookSchema } from './contract.js';
import { referenceLayoutFor } from './layout.js';
import { replicaPlanHash } from './hash.js';

export const referenceStructureIssueSchema = z.object({
  code: z.string().min(1),
  severity: z.enum(['warning', 'error']),
  message: z.string().min(1),
});
export type ReferenceStructureIssue = z.infer<typeof referenceStructureIssueSchema>;

export const referenceStructureShotSchema = z.object({
  targetShotId: z.string().min(1),
  referenceShotIds: z.array(z.string()).min(1),
  reference: z.object({
    t0: z.number().nonnegative(),
    t1: z.number().positive(),
    duration: z.number().positive(),
    cutConfidence: z.number().min(0).max(1),
    textBlockCount: z.number().int().nonnegative(),
    alignment: z.enum(['left', 'center', 'right', 'mixed', 'none']),
    textDensity: z.number().min(0).max(1),
    faceCount: z.number().int().nonnegative(),
    motionPreset: z.string(),
    motionDirection: z.string(),
    motionEnergy: z.number().min(0).max(1),
    motionConfidence: z.number().min(0).max(1),
    transitionIn: z.string(),
    transitionOut: z.string(),
  }),
  target: z.object({
    t0: z.number().nonnegative(),
    t1: z.number().positive(),
    duration: z.number().positive(),
    look: nativeLookSchema,
    layout: nativeLayoutSchema,
    charCount: z.number().int().nonnegative(),
    charsPerSecond: z.number().nonnegative(),
    titleChars: z.number().int().nonnegative(),
    bodyChars: z.number().int().nonnegative(),
    captionChars: z.number().int().nonnegative(),
  }),
  timing: z.object({
    ratio: z.number().nonnegative(),
    delta: z.number().nonnegative(),
    status: z.enum(['match', 'review', 'conflict']),
  }),
  structure: z.object({
    expectedLayout: nativeLayoutSchema,
    layoutScore: z.number().min(0).max(1),
    motionScore: z.number().min(0).max(1),
    copyScore: z.number().min(0).max(1),
    cutScore: z.number().min(0).max(1),
    score: z.number().min(0).max(1),
    status: z.enum(['match', 'review', 'conflict']),
    reasons: z.array(z.string()).default([]),
  }),
  issues: z.array(referenceStructureIssueSchema).default([]),
});
export type ReferenceStructureShot = z.infer<typeof referenceStructureShotSchema>;

export const referenceStructureReportSchema = z.object({
  schema: z.literal('openstudio.reference-structure/1'),
  projectRevision: z.string().min(1),
  sourceSha256: z.string().length(64),
  planSha256: z.string().length(64),
  createdAt: z.string(),
  status: z.enum(['pass', 'review', 'fail']),
  summary: z.object({
    shotCount: z.number().int().nonnegative(),
    referenceShotCount: z.number().int().nonnegative(),
    matched: z.number().int().nonnegative(),
    review: z.number().int().nonnegative(),
    conflict: z.number().int().nonnegative(),
    meanScore: z.number().min(0).max(1),
    durationDeltaRatio: z.number().nonnegative(),
    overflowShots: z.number().int().nonnegative(),
    groupedShots: z.number().int().nonnegative(),
    motionMatchRate: z.number().min(0).max(1),
    layoutMatchRate: z.number().min(0).max(1),
  }),
  shots: z.array(referenceStructureShotSchema).min(1),
  findings: z.array(z.string()).default([]),
  recommendations: z.array(z.string()).default([]),
});
export type ReferenceStructureReport = z.infer<typeof referenceStructureReportSchema>;

function round(value: number, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clamp01(value: number) {
  return Math.max(0, Math.min(1, value));
}

function average(values: number[]) {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function visibleChars(value: string) {
  return Array.from(value.replace(/\s+/gu, '')).length;
}

function layoutCompatibility(expected: ReplicaPlanShot['visual']['layout'], target: ReplicaPlanShot['visual']['layout']) {
  if (expected === target) return 1;
  const compatible = new Set([
    'statement:evidence',
    'evidence:statement',
    'statement:list',
    'list:statement',
    'statement:quote',
    'quote:statement',
  ]);
  return compatible.has(`${expected}:${target}`) ? 0.62 : 0.25;
}

function representativeShot(planShot: ReplicaPlanShot, analysis: ReferenceAnalysis) {
  const shots = planShot.referenceShotIds
    .map((shotId) => analysis.shots.find((shot) => shot.id === shotId))
    .filter((shot): shot is ReferenceShot => Boolean(shot));
  return {
    representative: [...shots].sort((a, b) => b.duration - a.duration)[0] ?? null,
    count: shots.length,
  };
}

function structureShot(
  planShot: ReplicaPlanShot,
  analysis: ReferenceAnalysis,
  sourceDuration: number,
): ReferenceStructureShot {
  const { representative, count } = representativeShot(planShot, analysis);
  const reference = representative ?? analysis.shots[0]!;
  const expectedLayout = referenceLayoutFor(reference);
  const target = planShot.target;
  const copyChars = visibleChars(planShot.script.caption);
  const titleChars = visibleChars(planShot.script.title);
  const bodyChars = visibleChars(planShot.script.body);
  const captionChars = copyChars;
  const charsPerSecond = copyChars / Math.max(0.001, target.duration);
  const timingRatio = target.duration / Math.max(0.001, sourceDuration);
  const timingDelta = Math.abs(1 - timingRatio);
  const timingStatus = timingDelta <= 0.12 ? 'match' : timingDelta <= 0.28 ? 'review' : 'conflict';
  const layoutScore = clamp01(
    layoutCompatibility(expectedLayout, planShot.visual.layout) * 0.8 +
      (planShot.visual.alignment === 'none' ? 0.7 : 0.9) * 0.2,
  );
  const planned = planShot.visual.motion;
  const transitionScore = (referenceValue: string, plannedValue: string) =>
    referenceValue === 'unknown'
      ? 0.5
      : referenceValue === plannedValue
        ? 1
        : plannedValue === 'fade'
          ? 0.5
          : 0;
  const motionScore = clamp01(
    (planned.sourcePreset === reference.motion.preset || planned.preset === reference.motion.preset ? 0.4 : 0) +
      (planned.direction === reference.motion.direction || reference.motion.direction === 'none' ? 0.2 : 0) +
      transitionScore(reference.motion.transitionIn, planned.transitionIn) * 0.12 +
      transitionScore(reference.motion.transitionOut, planned.transitionOut) * 0.12 +
      reference.motion.confidence * 0.16,
  );
  const copyScore = planShot.capacity.overflow
    ? 0.15
    : clamp01(1 - Math.max(0, charsPerSecond - 4.5) / 4);
  const cutScore = reference.cutConfidence;
  const score = clamp01(
    (timingStatus === 'match' ? 1 : timingStatus === 'review' ? 0.55 : 0.15) * 0.24 +
      layoutScore * 0.2 +
      motionScore * 0.2 +
      copyScore * 0.24 +
      cutScore * 0.12,
  );
  const status = planShot.capacity.overflow
    ? 'conflict'
    : score >= 0.78
      ? 'match'
      : score >= 0.55
        ? 'review'
        : 'conflict';
  const issues: ReferenceStructureIssue[] = [];
  if (timingStatus === 'conflict') {
    issues.push({
      code: 'timing-conflict',
      severity: 'error',
      message: `${planShot.targetShotId} 目标时长是参考组的 ${(timingRatio * 100).toFixed(0)}%`,
    });
  }
  if (planShot.capacity.overflow) {
    issues.push({
      code: 'copy-capacity',
      severity: 'error',
      message: `${planShot.targetShotId} 文案预计 ${planShot.capacity.estimatedSeconds.toFixed(2)}s，超过分配时长`,
    });
  }
  if (reference.motion.confidence < 0.45) {
    issues.push({
      code: 'motion-low-confidence',
      severity: 'warning',
      message: `${planShot.targetShotId} 参考运动置信度只有 ${reference.motion.confidence.toFixed(2)}`,
    });
  }
  if (planShot.visual.layout !== expectedLayout) {
    issues.push({
      code: 'layout-remap',
      severity: 'warning',
      message: `${planShot.targetShotId} 从参考 ${expectedLayout} 映射为 ${planShot.visual.layout}`,
    });
  }
  if (count > 1) {
    issues.push({
      code: 'grouped-reference',
      severity: 'warning',
      message: `${planShot.targetShotId} 合并了 ${count} 个参考镜头，关键帧要按组检查`,
    });
  }
  if (reference.motion.transitionIn === 'dissolve' || reference.motion.transitionOut === 'dissolve') {
    issues.push({
      code: 'dissolve-not-rendered',
      severity: 'warning',
      message: `${planShot.targetShotId} 的叠化在确定性渲染中只能近似为淡入淡出`,
    });
  }
  return {
    targetShotId: planShot.targetShotId,
    referenceShotIds: planShot.referenceShotIds,
    reference: {
      t0: planShot.source.t0,
      t1: planShot.source.t1,
      duration: planShot.source.duration,
      cutConfidence: reference.cutConfidence,
      textBlockCount: reference.layout.textBlockCount,
      alignment: reference.layout.alignment,
      textDensity: reference.layout.textDensity,
      faceCount: reference.layout.faceCount,
      motionPreset: reference.motion.preset,
      motionDirection: reference.motion.direction,
      motionEnergy: reference.motion.energy,
      motionConfidence: reference.motion.confidence,
      transitionIn: reference.motion.transitionIn,
      transitionOut: reference.motion.transitionOut,
    },
    target: {
      t0: target.t0,
      t1: target.t1,
      duration: target.duration,
      look: planShot.visual.look,
      layout: planShot.visual.layout,
      charCount: copyChars,
      charsPerSecond: round(charsPerSecond),
      titleChars,
      bodyChars,
      captionChars,
    },
    timing: {
      ratio: round(timingRatio),
      delta: round(timingDelta),
      status: timingStatus,
    },
    structure: {
      expectedLayout,
      layoutScore: round(layoutScore),
      motionScore: round(motionScore),
      copyScore: round(copyScore),
      cutScore: round(cutScore),
      score: round(score),
      status,
      reasons: [
        `时长比 ${(timingRatio * 100).toFixed(0)}%`,
        `版式 ${expectedLayout} → ${planShot.visual.layout}`,
        `运动 ${reference.motion.preset} → ${planned.preset}`,
        `文案 ${charsPerSecond.toFixed(2)} 字/秒`,
      ],
    },
    issues,
  };
}

export function buildReferenceStructureReport(
  plan: ReplicaPlan,
  analysis: ReferenceAnalysis,
  createdAt: string,
): ReferenceStructureReport {
  const shots = plan.shots.map((planShot) =>
    structureShot(
      planShot,
      analysis,
      planShot.source.duration,
    ),
  );
  const matched = shots.filter((shot) => shot.structure.status === 'match').length;
  const review = shots.filter((shot) => shot.structure.status === 'review').length;
  const conflict = shots.filter((shot) => shot.structure.status === 'conflict').length;
  const overflowShots = shots.filter((shot) =>
    shot.issues.some((issue) => issue.code === 'copy-capacity'),
  ).length;
  const groupedShots = shots.filter((shot) => shot.referenceShotIds.length > 1).length;
  const meanScore = average(shots.map((shot) => shot.structure.score));
  const durationDeltaRatio = average(shots.map((shot) => shot.timing.delta));
  const motionMatchRate = shots.filter((shot) =>
    shot.reference.motionPreset === plan.shots.find((item) => item.targetShotId === shot.targetShotId)?.visual.motion.sourcePreset
  ).length / Math.max(1, shots.length);
  const layoutMatchRate = shots.filter(
    (shot) => shot.structure.expectedLayout === shot.target.layout,
  ).length / Math.max(1, shots.length);
  const status = conflict > 0 ? 'fail' : review > 0 ? 'review' : 'pass';
  const findings: string[] = [];
  if (groupedShots) findings.push(`${groupedShots} 个目标镜合并了多个参考镜。`);
  if (overflowShots) findings.push(`${overflowShots} 个镜头容量溢出，必须拆句或延长时长。`);
  if (motionMatchRate < 0.8) findings.push(`运动预设匹配率 ${(motionMatchRate * 100).toFixed(0)}%。`);
  if (layoutMatchRate < 0.8) findings.push(`版式匹配率 ${(layoutMatchRate * 100).toFixed(0)}%。`);
  if (!findings.length) findings.push('结构、节奏、容量和运动关系均在当前阈值内。');
  const recommendations = shots
    .filter((shot) => shot.structure.status !== 'match')
    .flatMap((shot) => shot.issues.map((issue) => `${issue.message}；建议回看 ${shot.targetShotId}。`))
    .slice(0, 8);
  return {
    schema: 'openstudio.reference-structure/1',
    projectRevision: plan.projectRevision,
    sourceSha256: plan.sourceSha256,
    planSha256: replicaPlanHash(plan),
    createdAt,
    status,
    summary: {
      shotCount: shots.length,
      referenceShotCount: analysis.shots.length,
      matched,
      review,
      conflict,
      meanScore: round(meanScore),
      durationDeltaRatio: round(durationDeltaRatio),
      overflowShots,
      groupedShots,
      motionMatchRate: round(motionMatchRate),
      layoutMatchRate: round(layoutMatchRate),
    },
    shots,
    findings,
    recommendations,
  };
}

export async function writeReferenceStructureReport(
  store: ProjectStore,
  id: string,
  report: ReferenceStructureReport,
) {
  await writeJson(store.path(id, 'reference', 'structure-report.json'), report);
  return report;
}

export async function readReferenceStructureReport(store: ProjectStore, id: string) {
  const value = await readJsonOrNull<unknown>(
    store.path(id, 'reference', 'structure-report.json'),
  );
  return value ? referenceStructureReportSchema.parse(value) : null;
}
