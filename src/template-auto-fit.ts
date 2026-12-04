import { z } from 'zod';
import type { ProjectStore } from './project-store.js';
import type { Shot, Timeline } from './contract.js';
import { capacityForLook, evaluateShotCapacity, visibleChars } from './capacity.js';
import { nativeLookSchema } from './reference/contract.js';
import { clockSeconds, now, sha256, uid, writeJson } from './util.js';
import {
  recommendTemplates,
  type TemplateRecommendation,
} from './template-ranking.js';

export const autoFitIssueSchema = z.object({
  code: z.string().min(1),
  severity: z.enum(['warning', 'error']),
  shotId: z.string().optional(),
  message: z.string().min(1),
});
export type AutoFitIssue = z.infer<typeof autoFitIssueSchema>;

export const autoFitSplitSchema = z.object({
  sourceShotId: z.string().min(1),
  childShotIds: z.array(z.string()).min(1),
  split: z.boolean(),
  before: z.object({
    status: z.enum(['fit', 'tight', 'overflow']),
    duration: z.number().positive(),
    chars: z.object({
      title: z.number().int().nonnegative(),
      body: z.number().int().nonnegative(),
      caption: z.number().int().nonnegative(),
      onScreen: z.number().int().nonnegative(),
    }),
  }),
  after: z.object({
    statuses: z.array(z.enum(['fit', 'tight', 'overflow'])),
    maxChars: z.number().int().nonnegative(),
    maxDuration: z.number().nonnegative(),
  }),
});
export type AutoFitSplit = z.infer<typeof autoFitSplitSchema>;

export const templateAutoFitReportSchema = z.object({
  schema: z.literal('openstudio.template-auto-fit/1'),
  projectId: z.string().min(1),
  projectRevision: z.string().min(1),
  templateId: z.string().min(1),
  templateName: z.string().min(1),
  adapter: z.enum(['native', 'motiongit', 'openmotion']),
  look: nativeLookSchema.optional(),
  status: z.enum(['ready', 'blocked']),
  score: z.number().min(0).max(100),
  createdAt: z.string(),
  before: z.object({
    shots: z.number().int().nonnegative(),
    duration: z.number().nonnegative(),
    overflowShots: z.number().int().nonnegative(),
  }),
  after: z.object({
    shots: z.number().int().nonnegative(),
    duration: z.number().nonnegative(),
    splitShots: z.number().int().nonnegative(),
  }),
  splits: z.array(autoFitSplitSchema),
  issues: z.array(autoFitIssueSchema).default([]),
  warnings: z.array(z.string()).default([]),
  candidateId: z.string().optional(),
  planHash: z.string().optional(),
});
export type TemplateAutoFitReport = z.infer<typeof templateAutoFitReportSchema>;

const MIN_SHOT_SECONDS = 1.2;
const MAX_NATIVE_SHOTS = 20;
const CAPACITY_CODES = new Set([
  'title-overflow',
  'body-overflow',
  'caption-overflow',
  'on-screen-overflow',
  'shot-too-short',
  'shot-too-long',
  'list-too-many-items',
  'list-item-too-long',
]);
const ACCENT: Record<Shot['look'], string> = {
  signal: '#ff7a45',
  editorial: '#ffb34d',
  paper: '#d8562a',
  terminal: '#5eead4',
};

function normalized(value: string) {
  return value.replace(/\s+/gu, '');
}

function splitUnits(value: string) {
  return (
    value
      .replace(/\r\n/g, '\n')
      .replace(/\s+/gu, ' ')
      .trim()
      .match(/[^。！？!?；;，,、：:\n]+[。！？!?；;，,、：:]?/gu) ?? [value.trim()]
  ).filter(Boolean);
}

function hardSplit(value: string, limit: number) {
  const chars = Array.from(value);
  const chunks: string[] = [];
  for (let index = 0; index < chars.length; index += limit) {
    const chunk = chars.slice(index, index + limit).join('').trim();
    if (chunk) chunks.push(chunk);
  }
  return chunks;
}

function splitForCapacity(text: string, limit: number) {
  const chunks: string[] = [];
  let current = '';
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };
  for (const unit of splitUnits(text)) {
    if (visibleChars(unit) > limit) {
      flush();
      chunks.push(...hardSplit(unit, limit));
      continue;
    }
    if (current && visibleChars(current + unit) > limit) flush();
    current += unit;
  }
  flush();
  return chunks;
}

function copyForChunk(
  chunk: string,
  profile: ReturnType<typeof capacityForLook>,
  layout: Shot['layout'],
) {
  const chars = Array.from(chunk);
  const sentenceEnd = chunk.search(/[。！？!?]/u);
  let cut =
    sentenceEnd >= 0 && sentenceEnd + 1 <= profile.maxTitleChars
      ? sentenceEnd + 1
      : Math.min(profile.maxTitleChars, Math.max(6, Math.ceil(chars.length * 0.36)));
  cut = Math.max(1, Math.min(cut, chars.length));
  const title = chars.slice(0, cut).join('').trim() || chunk.slice(0, profile.maxTitleChars);
  let body = chars.slice(cut).join('').trim();
  if (
    visibleChars(title) + visibleChars(body) > profile.maxOnScreenChars ||
    visibleChars(body) > profile.maxBodyChars
  ) {
    body = '';
  }
  let nextLayout = layout;
  if (nextLayout === 'list') {
    const items = body
      .split(/[；;\n]+/u)
      .map((item) => item.trim())
      .filter(Boolean);
    if (
      !body ||
      items.length > profile.maxListItems ||
      items.some((item) => visibleChars(item) > profile.maxListItemChars)
    ) {
      nextLayout = 'statement';
    }
  }
  return {
    title,
    body,
    layout: nextLayout,
  };
}

function allocateDurations(chunks: string[], total: number) {
  if (chunks.length === 0) return null;
  if (total + 0.0001 < MIN_SHOT_SECONDS * chunks.length) return null;
  const weights = chunks.map((chunk) => Math.max(1, visibleChars(chunk)));
  const weightTotal = weights.reduce((sum, value) => sum + value, 0);
  const free = Math.max(0, total - MIN_SHOT_SECONDS * chunks.length);
  const durations = weights.map((weight) => MIN_SHOT_SECONDS + free * (weight / weightTotal));
  const rounded: number[] = [];
  let cursor = 0;
  for (let index = 0; index < durations.length; index++) {
    const end =
      index === durations.length - 1
        ? total
        : clockSeconds(cursor + durations[index]!);
    const duration = end - cursor;
    if (duration + 0.002 < MIN_SHOT_SECONDS) return null;
    rounded.push(duration);
    cursor = end;
  }
  if (Math.abs(cursor - total) > 0.002) return null;
  return rounded;
}

function blockedReport(
  base: Omit<
    TemplateAutoFitReport,
    'schema' | 'status' | 'after' | 'splits' | 'issues' | 'warnings' | 'candidateId' | 'planHash'
  >,
  recommendation: TemplateRecommendation | null,
  issues: AutoFitIssue[],
): TemplateAutoFitReport {
  return {
    schema: 'openstudio.template-auto-fit/1',
    ...base,
    ...(recommendation?.look ? { look: recommendation.look } : {}),
    status: 'blocked',
    after: {
      shots: base.before.shots,
      duration: base.before.duration,
      splitShots: 0,
    },
    splits: [],
    issues,
    warnings: [],
  };
}

export async function autoFitTemplate(
  store: ProjectStore,
  id: string,
  input: { baseRevision: string; templateId?: string },
) {
  const manifest = await store.readManifest(id);
  if (manifest.currentRevision !== input.baseRevision) {
    throw Object.assign(new Error('revision conflict'), {
      statusCode: 409,
      currentRevision: manifest.currentRevision,
    });
  }
  const timeline = await store.readTimeline(id);
  if (timeline.custom) {
    throw Object.assign(new Error('automatic template fitting is not available for custom film projects'), {
      statusCode: 409,
    });
  }
  const ranking = await recommendTemplates(store, id, { source: 'timeline' });
  const repairable = ranking.blocked.filter(
    (item) =>
      Boolean(item.capacity) &&
      item.issues.every(
        (issue) => issue.severity !== 'error' || CAPACITY_CODES.has(issue.code),
      ),
  );
  const recommendation = input.templateId
    ? [...ranking.eligible, ...ranking.blocked].find((item) => item.templateId === input.templateId) ?? null
    : ranking.eligible[0] ?? repairable[0] ?? null;
  const base = {
    projectId: id,
    projectRevision: manifest.currentRevision,
    templateId: recommendation?.templateId ?? input.templateId ?? 'none',
    templateName: recommendation?.name ?? input.templateId ?? 'no eligible template',
    adapter: recommendation?.adapter ?? ('native' as const),
    score: recommendation?.score ?? 0,
    createdAt: now(),
    before: {
      shots: timeline.shots.length,
      duration: timeline.duration,
      overflowShots: recommendation
        ? recommendation.shots.filter((shot) => shot.status === 'overflow').length
        : ranking.summary.overflowShots,
    },
  };
  if (!recommendation) {
    return {
      report: blockedReport(base, null, [{
        code: 'no-eligible-template',
        severity: 'error',
        message: '没有通过画幅和容量硬过滤的模板；请先处理文案或拆镜。',
      }]),
      candidate: null,
      snapshot: await store.snapshot(id),
    };
  }
  const repairableBlocked =
    recommendation.status === 'blocked' &&
    Boolean(recommendation.capacity) &&
    recommendation.issues.every(
      (issue) => issue.severity !== 'error' || CAPACITY_CODES.has(issue.code),
    );
  if ((recommendation.status === 'blocked' && !repairableBlocked) || !recommendation.capacity) {
    return {
      report: blockedReport(
        base,
        recommendation,
        recommendation.issues.length
          ? recommendation.issues
          : [{
              code: 'template-not-eligible',
              severity: 'error',
              message: `${recommendation.name} 未通过硬过滤。`,
            }],
      ),
      candidate: null,
      snapshot: await store.snapshot(id),
    };
  }

  const profile = capacityForLook(recommendation.look ?? 'signal', recommendation.capacity.source);
  const issues: AutoFitIssue[] = [];
  const warnings: string[] = [];
  const splits: AutoFitSplit[] = [];
  const shots: Shot[] = [];
  const usedIds = new Set(timeline.shots.map((shot) => shot.id));
  const accent = recommendation.look ? ACCENT[recommendation.look] : timeline.shots[0]?.accent ?? ACCENT.signal;
  const chunkLimit = Math.min(profile.maxCaptionChars, profile.maxBodyChars);

  for (const shot of timeline.shots) {
    const before = evaluateShotCapacity(shot, profile);
    if (before.status !== 'overflow') {
      const next: Shot = {
        ...shot,
        look: recommendation.look ?? shot.look,
        accent,
      };
      shots.push(next);
      splits.push({
        sourceShotId: shot.id,
        childShotIds: [shot.id],
        split: false,
        before: {
          status: before.status,
          duration: shot.t1 - shot.t0,
          chars: before.chars,
        },
        after: {
          statuses: [before.status],
          maxChars: before.chars.onScreen,
          maxDuration: shot.t1 - shot.t0,
        },
      });
      continue;
    }
    if (!shot.caption.trim()) {
      issues.push({
        code: 'missing-caption',
        severity: 'error',
        shotId: shot.id,
        message: `${shot.id} 容量溢出但没有逐字稿，无法安全拆镜`,
      });
      continue;
    }
    const chunks = splitForCapacity(shot.caption, chunkLimit);
    if (
      chunks.length <= 1 ||
      normalized(chunks.join('')) !== normalized(shot.caption)
    ) {
      issues.push({
        code: 'split-preservation-failed',
        severity: 'error',
        shotId: shot.id,
        message: `${shot.id} 无法在保留逐字稿的前提下拆分`,
      });
      continue;
    }
    const durations = allocateDurations(chunks, shot.t1 - shot.t0);
    if (!durations) {
      issues.push({
        code: 'insufficient-time',
        severity: 'error',
        shotId: shot.id,
        message: `${shot.id} 只有 ${(shot.t1 - shot.t0).toFixed(2)}s，拆成 ${chunks.length} 镜后每镜不足 ${MIN_SHOT_SECONDS}s`,
      });
      continue;
    }
    const childIds: string[] = [];
    let cursor = shot.t0;
    const afterStatuses: Array<'fit' | 'tight' | 'overflow'> = [];
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!;
      let childId = `${shot.id}${String.fromCharCode(97 + index)}`;
      let collision = 1;
      while (usedIds.has(childId)) {
        childId = `${shot.id}-${index + 1}-${collision++}`;
      }
      usedIds.add(childId);
      const copy = copyForChunk(chunk, profile, shot.layout);
      const duration = durations[index]!;
      const t0 = cursor;
      const t1 = index === chunks.length - 1 ? shot.t1 : clockSeconds(cursor + duration);
      cursor = t1;
      const child: Shot = {
        ...shot,
        id: childId,
        t0,
        t1,
        kicker: `${shot.kicker} · ${String.fromCharCode(65 + index)}`,
        title: copy.title,
        body: copy.body,
        caption: chunk,
        layout: copy.layout,
        look: recommendation.look ?? shot.look,
        accent,
      };
      const fit = evaluateShotCapacity(child, profile);
      afterStatuses.push(fit.status);
      if (fit.status === 'overflow') {
        issues.push({
          code: 'split-still-overflow',
          severity: 'error',
          shotId: childId,
          message: `${childId} 拆分后仍超出容量：${fit.issues
            .filter((issue) => issue.severity === 'error')
            .map((issue) => issue.message)
            .join('；')}`,
        });
      }
      childIds.push(childId);
      shots.push(child);
    }
    splits.push({
      sourceShotId: shot.id,
      childShotIds: childIds,
      split: true,
      before: {
        status: before.status,
        duration: shot.t1 - shot.t0,
        chars: before.chars,
      },
      after: {
        statuses: afterStatuses,
        maxChars: Math.max(...chunks.map((chunk) => visibleChars(chunk))),
        maxDuration: Math.max(...durations),
      },
    });
    warnings.push(`${shot.id} 拆成 ${chunks.length} 镜，逐字稿未删改。`);
  }

  if (shots.length > MAX_NATIVE_SHOTS) {
    issues.push({
      code: 'shot-count-overflow',
      severity: 'error',
      message: `自动适配后 ${shots.length} 镜，超过 G3 上限 ${MAX_NATIVE_SHOTS} 镜`,
    });
  }
  const finalDuration = shots.at(-1)?.t1 ?? 0;
  if (Math.abs(finalDuration - timeline.duration) > 0.002) {
    issues.push({
      code: 'duration-drift',
      severity: 'error',
      message: `自动适配后时长 ${finalDuration}s 与原时间线 ${timeline.duration}s 不一致`,
    });
  }
  const splitShots = splits.filter((item) => item.split).length;
  const reportBase = {
    schema: 'openstudio.template-auto-fit/1' as const,
    projectId: id,
    projectRevision: manifest.currentRevision,
    templateId: recommendation.templateId,
    templateName: recommendation.name,
    adapter: recommendation.adapter,
    ...(recommendation.look ? { look: recommendation.look } : {}),
    score: recommendation.score,
    createdAt: now(),
    before: base.before,
    after: {
      shots: shots.length,
      duration: finalDuration,
      splitShots,
    },
    splits,
    issues,
    warnings,
  };
  if (issues.some((issue) => issue.severity === 'error')) {
    const report = templateAutoFitReportSchema.parse({
      ...reportBase,
      status: 'blocked',
    });
    await writeJson(
      store.path(id, '.studio', 'templates', `autofit-${uid()}.json`),
      report,
    );
    return { report, candidate: null, snapshot: await store.snapshot(id) };
  }

  const nextTimeline: Timeline = {
    ...timeline,
    duration: clockSeconds(finalDuration),
    shots,
  };
  const planHash = sha256(
    JSON.stringify({
      templateId: recommendation.templateId,
      projectRevision: manifest.currentRevision,
      shots: shots.map((shot) => ({
        id: shot.id,
        t0: shot.t0,
        t1: shot.t1,
        title: shot.title,
        body: shot.body,
        caption: shot.caption,
        layout: shot.layout,
        look: shot.look,
      })),
    }),
  );
  const candidate = await store.createCandidate(id, {
    baseRevision: manifest.currentRevision,
    timeline: nextTimeline,
    shotIds: shots.map((shot) => shot.id),
    origin: 'template',
    templateBinding: {
      templateId: recommendation.templateId,
      adapter: recommendation.adapter,
      planHash,
    },
  });
  const report = templateAutoFitReportSchema.parse({
    ...reportBase,
    status: 'ready',
    candidateId: candidate.id,
    planHash,
  });
  await writeJson(
    store.path(id, '.studio', 'templates', `autofit-${uid()}.json`),
    report,
  );
  store.emitEvent(id, 'template.updated', {
    action: 'autofit',
    templateId: recommendation.templateId,
    candidateId: candidate.id,
    splits: splitShots,
  });
  return {
    report,
    candidate,
    snapshot: await store.snapshot(id),
  };
}
