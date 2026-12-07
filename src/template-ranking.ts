import { z } from 'zod';
import type { Shot, Timeline } from './contract.js';
import { now } from './util.js';
import type { ProjectStore } from './project-store.js';
import {
  capacityForLook,
  evaluateShotCapacity,
  type CapacityProfile,
} from './capacity.js';
import { nativeLookSchema } from './reference/contract.js';
import { replicaPlanHash } from './reference/hash.js';
import { listTemplates, type TemplateInfo } from './templates.js';
import { OpenMotionTemplateDriver } from './template-drivers/openmotion.js';
import { readTemplateLibraryRecord } from './template-drivers/library.js';
import type { TemplateDocument } from './template-drivers/contract.js';
import { getStylePack } from './style-packs/service.js';

type Look = Shot['look'];
type Layout = Shot['layout'];
type RankingSource = 'auto' | 'timeline' | 'plan';

export const templateFitIssueSchema = z.object({
  code: z.string().min(1),
  severity: z.enum(['warning', 'error']),
  shotId: z.string().optional(),
  message: z.string().min(1),
});
export type TemplateFitIssue = z.infer<typeof templateFitIssueSchema>;

export const templateCapacityProfileSchema = z.object({
  source: z.enum(['declared', 'derived', 'unknown']),
  minShotSeconds: z.number().positive(),
  maxShotSeconds: z.number().positive(),
  maxTitleChars: z.number().int().positive(),
  maxBodyChars: z.number().int().positive(),
  maxCaptionChars: z.number().int().positive(),
  maxOnScreenChars: z.number().int().positive(),
  maxListItems: z.number().int().positive(),
  maxListItemChars: z.number().int().positive(),
});

export const templateShotFitSchema = z.object({
  shotId: z.string().min(1),
  title: z.string(),
  duration: z.number().nonnegative(),
  chars: z.object({
    title: z.number().int().nonnegative(),
    body: z.number().int().nonnegative(),
    caption: z.number().int().nonnegative(),
    onScreen: z.number().int().nonnegative(),
  }),
  usage: z.object({
    title: z.number().nonnegative(),
    body: z.number().nonnegative(),
    caption: z.number().nonnegative(),
    onScreen: z.number().nonnegative(),
    duration: z.number().nonnegative(),
  }),
  status: z.enum(['fit', 'tight', 'overflow']),
  issues: z.array(templateFitIssueSchema).default([]),
});
export type TemplateShotFit = z.infer<typeof templateShotFitSchema>;

export const templateScoresSchema = z.object({
  semantic: z.number().min(0).max(1),
  visual: z.number().min(0).max(1),
  capacity: z.number().min(0).max(1),
  structure: z.number().min(0).max(1),
  history: z.number().min(0).max(1),
});

export const templateRecommendationSchema = z.object({
  templateId: z.string().min(1),
  name: z.string().min(1),
  adapter: z.enum(['native', 'motiongit', 'openmotion']),
  look: nativeLookSchema.optional(),
  status: z.enum(['eligible', 'blocked']),
  rank: z.number().int().positive().optional(),
  score: z.number().min(0).max(100),
  scores: templateScoresSchema,
  reasons: z.array(z.string()).default([]),
  issues: z.array(templateFitIssueSchema).default([]),
  capacity: templateCapacityProfileSchema.optional(),
  shots: z.array(templateShotFitSchema).default([]),
});
export type TemplateRecommendation = z.infer<typeof templateRecommendationSchema>;

export const templateRankingReportSchema = z.object({
  schema: z.literal('openstudio.template-ranking/1'),
  projectId: z.string().min(1),
  projectRevision: z.string().min(1),
  source: z.enum(['timeline', 'reference-plan']),
  sourceRevision: z.string().min(1),
  sourcePlanHash: z.string().optional(),
  sourceWarnings: z.array(z.string()).default([]),
  aspect: z.enum(['9:16', '16:9', '1:1']),
  shotCount: z.number().int().nonnegative(),
  generatedAt: z.string(),
  summary: z.object({
    recommendedTemplateId: z.string().nullable(),
    eligible: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    overflowShots: z.number().int().nonnegative(),
    topReasons: z.array(z.string()).default([]),
  }),
  eligible: z.array(templateRecommendationSchema),
  blocked: z.array(templateRecommendationSchema),
});
export type TemplateRankingReport = z.infer<typeof templateRankingReportSchema>;

export type RankingShot = {
  id: string;
  title: string;
  body: string;
  caption: string;
  layout: Layout;
  look: Look;
  duration: number;
  t0: number;
  t1: number;
  referenceShotIds?: string[];
  lookScores?: Array<{ look: Look; score: number }>;
};

type TemplateCandidate = {
  info: TemplateInfo;
  look?: Look;
  capacity?: CapacityProfile;
  structure: number;
  issues: TemplateFitIssue[];
  reason?: string;
};

const LOOK_KEYWORDS: Record<Look, string[]> = {
  signal: ['观点', '判断', '结论', '证据', '真相', '关键', '错误', '为什么', '必须', 'hook'],
  editorial: ['故事', '人物', '情绪', '经历', '那年', '曾经', '选择', '成长', '叙事', '感受'],
  paper: ['方法', '步骤', '清单', '如何', '怎么', '教程', '知识', '拆解', '笔记', '框架'],
  terminal: ['工具', '流程', '技术', '代码', '模型', '参数', '实测', '复盘', '系统', 'agent', 'api', '数据'],
};

const LOOK_LAYOUTS: Record<Look, Layout[]> = {
  signal: ['statement', 'evidence'],
  editorial: ['statement', 'quote'],
  paper: ['statement', 'list', 'quote'],
  terminal: ['evidence', 'list'],
};

const LOOK_SIMILARITY: Record<Look, Record<Look, number>> = {
  signal: { signal: 1, terminal: 0.65, editorial: 0.45, paper: 0.2 },
  editorial: { signal: 0.55, editorial: 1, paper: 0.4, terminal: 0.2 },
  paper: { signal: 0.25, editorial: 0.55, paper: 1, terminal: 0.2 },
  terminal: { signal: 0.6, editorial: 0.2, paper: 0.25, terminal: 1 },
};

function clamp01(value: number) {
  return Math.max(0, Math.min(1, value));
}

function average(values: number[]) {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function visibleLower(value: string) {
  return value.toLowerCase().replace(/\s+/gu, '');
}

function planTimelineShots(
  plan: NonNullable<Awaited<ReturnType<ProjectStore['readReference']>>['plan']>,
): RankingShot[] {
  return plan.shots.map((shot) => ({
    id: shot.targetShotId,
    title: shot.script.title,
    body: shot.script.body,
    caption: shot.script.caption,
    layout: shot.visual.layout,
    look: shot.visual.look,
    duration: shot.target.duration,
    t0: shot.target.t0,
    t1: shot.target.t1,
    referenceShotIds: shot.referenceShotIds,
    lookScores: shot.visual.lookScores,
  }));
}

function timelineRankingShots(timeline: Timeline): RankingShot[] {
  return timeline.shots.map((shot) => ({
    id: shot.id,
    title: shot.title,
    body: shot.body,
    caption: shot.caption,
    layout: shot.layout,
    look: shot.look,
    duration: shot.t1 - shot.t0,
    t0: shot.t0,
    t1: shot.t1,
    ...(shot.reference ? { referenceShotIds: shot.reference.referenceShotIds } : {}),
  }));
}

async function rankingShots(store: ProjectStore, id: string, source: RankingSource) {
  const [manifest, timeline, reference] = await Promise.all([
    store.readManifest(id),
    store.readTimeline(id),
    store.readReference(id),
  ]);
  const candidates = await store.readCandidates(id);
  const planCandidate = reference.plan?.candidateId
    ? candidates.find((candidate) => candidate.id === reference.plan!.candidateId)
    : null;
  const planCurrent = Boolean(
    reference.plan && reference.plan.projectRevision === manifest.currentRevision,
  );
  const accepted = Boolean(
    planCandidate?.status === 'accepted' &&
      planCandidate.acceptedRevision === manifest.currentRevision,
  );
  const usePlan =
    source === 'plan' ||
    (source === 'auto' && Boolean(reference.plan && planCurrent && !accepted));
  if (source === 'plan' && !reference.plan) {
    throw Object.assign(new Error('a reference plan is required for this ranking source'), {
      statusCode: 409,
    });
  }
  const warnings: string[] = [];
  if (reference.plan && !planCurrent && usePlan) {
    warnings.push('reference plan is bound to an older revision; ranking it for inspection only');
  }
  if (accepted && source === 'auto') {
    warnings.push('accepted reference plan is already represented by the current timeline');
  }
  return {
    manifest,
    timeline,
    reference,
    source: usePlan ? ('reference-plan' as const) : ('timeline' as const),
    shots: usePlan && reference.plan
      ? planTimelineShots(reference.plan)
      : timelineRankingShots(timeline),
    planHash: usePlan && reference.plan
      ? replicaPlanHash(reference.plan)
      : undefined,
    warnings,
  };
}

async function templateCandidates(
  store: ProjectStore,
  id: string,
  shots: RankingShot[],
  document?: TemplateDocument,
): Promise<TemplateCandidate[]> {
  const catalog = await listTemplates();
  const driver = new OpenMotionTemplateDriver();
  const timeline = await store.readTimeline(id);
  const history = new Map<Look, number>();
  for (const shot of timeline.shots) history.set(shot.look, (history.get(shot.look) ?? 0) + 1);

  return Promise.all(
    catalog.templates.map(async (info) => {
      if (info.adapter === 'native') {
        const look = info.look;
        const capacity = look ? capacityForLook(look) : undefined;
        return {
          info,
          look,
          capacity,
          structure: 0.84,
          issues: [],
        } satisfies TemplateCandidate;
      }
      if (info.id === 'openmotion:doc' && !document) {
        return {
          info,
          structure: 0.2,
          issues: [{
            code: 'template-source-required',
            severity: 'error',
            message: '需要提供 Motion.md 源文件后才能评估容量和结构',
          }],
        } satisfies TemplateCandidate;
      }
      if (info.adapter === 'motiongit') {
        return {
          info,
          structure: 0.2,
          issues: [{
            code: 'template-capacity-unknown',
            severity: 'error',
            message: 'MotionGit 包未公开 schema；无法硬过滤镜头容量',
          }],
        } satisfies TemplateCandidate;
      }
      try {
        const templateDocument = info.id === 'openmotion:doc'
          ? document
          : info.id.startsWith('openmotion:om-')
            ? (await readTemplateLibraryRecord(info.id)).document
            : undefined;
        if (!templateDocument) {
          return {
            info,
            structure: 0.2,
            issues: [{
              code: 'template-source-required',
              severity: 'error',
              message: '模板没有可读取的 Motion.md 源文件',
            }],
          } satisfies TemplateCandidate;
        }
        const inspect = await driver.inspect({ templateId: info.id, document: templateDocument });
        if (inspect.status !== 'ready') {
          return {
            info,
            structure: 0.2,
            issues: inspect.issues.map((issue) => ({
              code: issue.code,
              severity: issue.severity,
              message: issue.message,
            })),
          } satisfies TemplateCandidate;
        }
        const lookCounts = new Map<Look, number>();
        for (const segment of inspect.segments) {
          lookCounts.set(segment.visual.look, (lookCounts.get(segment.visual.look) ?? 0) + 1);
        }
        const look = [...lookCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        const capacity = look ? capacityForLook(look, 'derived') : undefined;
        const segmentCount = inspect.segments.length;
        const structure = segmentCount <= 0
          ? 0.2
          : segmentCount >= shots.length
            ? 0.92
            : 0.55 + 0.3 * (segmentCount / Math.max(1, shots.length));
        const issues: TemplateFitIssue[] = [];
        if (segmentCount > 0 && segmentCount < shots.length) {
          issues.push({
            code: 'template-segments-repeat',
            severity: 'warning',
            message: `模板只有 ${segmentCount} 段，会循环覆盖 ${shots.length} 镜`,
          });
        }
        return {
          info,
          look,
          capacity,
          structure,
          issues,
          reason: `${inspect.segments.length} segments`,
        } satisfies TemplateCandidate;
      } catch (error) {
        return {
          info,
          structure: 0.2,
          issues: [{
            code: 'template-inspect-failed',
            severity: 'error',
            message: error instanceof Error ? error.message : String(error),
          }],
        } satisfies TemplateCandidate;
      }
    }),
  );
}

function shotFit(shot: RankingShot, capacity: CapacityProfile): TemplateShotFit {
  const result = evaluateShotCapacity(shot, capacity);
  return {
    shotId: shot.id,
    title: shot.title,
    duration: shot.duration,
    chars: result.chars,
    usage: result.usage,
    status: result.status,
    issues: result.issues.map((issue) => ({
      code: issue.code,
      severity: issue.severity,
      ...(issue.shotId ? { shotId: issue.shotId } : {}),
      message: issue.message,
    })),
  };
}

function semanticScore(look: Look, shots: RankingShot[]) {
  const keywords = LOOK_KEYWORDS[look];
  let hitShots = 0;
  let layoutHits = 0;
  for (const shot of shots) {
    const text = visibleLower(`${shot.title}${shot.body}${shot.caption}`);
    if (keywords.some((keyword) => text.includes(keyword))) hitShots++;
    if (LOOK_LAYOUTS[look].includes(shot.layout)) layoutHits++;
  }
  const keywordRatio = shots.length ? hitShots / shots.length : 0;
  const layoutRatio = shots.length ? layoutHits / shots.length : 0;
  const hookBonus = Boolean(shots[0]) && (look === 'signal' || look === 'editorial') ? 0.04 : 0;
  return clamp01(0.32 + keywordRatio * 0.46 + layoutRatio * 0.18 + hookBonus);
}

function visualScore(look: Look, shots: RankingShot[]) {
  const values = shots.map((shot) => {
    if (shot.lookScores?.length) {
      const score = shot.lookScores.find((item) => item.look === look)?.score;
      if (typeof score === 'number') return score;
    }
    return LOOK_SIMILARITY[look][shot.look] ?? 0.2;
  });
  return clamp01(average(values));
}

function capacityScore(fits: TemplateShotFit[], shots: RankingShot[]) {
  const fitScores = fits.map((fit) => {
    if (fit.status === 'overflow') return 0;
    const worst = Math.max(fit.usage.title, fit.usage.body, fit.usage.caption, fit.usage.onScreen);
    const duration = shots.find((shot) => shot.id === fit.shotId)?.duration ?? fit.duration;
    const durationFit = duration < 1.2 || duration > 8
      ? 0
      : 1 - Math.abs(duration - 4.6) / 3.4 * 0.18;
    return clamp01((1 - worst) * 0.8 + durationFit * 0.2);
  });
  return clamp01(average(fitScores));
}

function historyScore(look: Look | undefined, history: Map<Look, number>, total: number) {
  if (!look || total <= 0) return 0.5;
  return clamp01(0.45 + 0.55 * ((history.get(look) ?? 0) / total));
}

function recommendationFor(
  candidate: TemplateCandidate,
  shots: RankingShot[],
  history: Map<Look, number>,
  totalHistory: number,
  aspect: '9:16' | '16:9' | '1:1',
  stylePack?: { id: string; name: string; nativeLook: Look; accent: string } | null,
): TemplateRecommendation {
  const issues = [...candidate.issues];
  if (!candidate.info.aspect.includes(aspect)) {
    issues.push({
      code: 'aspect-unsupported',
      severity: 'error',
      message: `模板声明 ${candidate.info.aspect.join(' / ')}，当前工程为 ${aspect}`,
    });
  }
  if (candidate.info.status !== 'ready') {
    issues.push({
      code: 'template-not-ready',
      severity: 'error',
      message: `模板状态为 ${candidate.info.status}`,
    });
  }
  if (candidate.capacity?.source === 'unknown') {
    issues.push({
      code: 'template-capacity-unknown',
      severity: 'error',
      message: '模板没有声明容量，不能直接进入生成',
    });
  }
  const fits = candidate.capacity
    ? shots.map((shot) => shotFit(shot, candidate.capacity!))
    : shots.map((shot) => ({
        shotId: shot.id,
        title: shot.title,
        duration: shot.duration,
        chars: { title: 0, body: 0, caption: 0, onScreen: 0 },
        usage: { title: 0, body: 0, caption: 0, onScreen: 0, duration: 0 },
        status: 'overflow' as const,
        issues: [{
          code: 'template-capacity-unknown',
          severity: 'error' as const,
          shotId: shot.id,
          message: `无法检查 ${shot.id} 的容量`,
        }],
      }));
  for (const fit of fits) issues.push(...fit.issues);
  const look = candidate.look;
  const styleMatch = Boolean(stylePack && look === stylePack.nativeLook);
  const semantic = clamp01((look ? semanticScore(look, shots) : 0.3) + (styleMatch ? 0.12 : 0));
  const visual = clamp01((look ? visualScore(look, shots) : 0.3) + (styleMatch ? 0.18 : 0));
  const capacity = capacityScore(fits, shots);
  const structure = candidate.structure;
  const historyValue = historyScore(look, history, totalHistory);
  const styleBonus = styleMatch ? 18 : 0;
  const score = Math.min(
    100,
    Math.round(
      (semantic * 0.32 + visual * 0.24 + capacity * 0.2 + structure * 0.14 + historyValue * 0.1) *
        100 +
        styleBonus,
    ),
  );
  const hasError = issues.some((issue) => issue.severity === 'error');
  const reasons: string[] = [];
  if (styleMatch && stylePack) {
    reasons.push(`风格包「${stylePack.name}」匹配 ${candidate.info.name}`);
  }
  if (look) {
    const keywordHits = shots.filter((shot) =>
      LOOK_KEYWORDS[look].some((keyword) =>
        visibleLower(`${shot.title}${shot.body}${shot.caption}`).includes(keyword),
      ),
    ).length;
    if (keywordHits) reasons.push(`${keywordHits} 镜命中「${look}」语义线索`);
    reasons.push(`视觉匹配 ${Math.round(visual * 100)}%`);
    const used = history.get(look) ?? 0;
    if (used) reasons.push(`当前片已有 ${used} 镜使用该风格`);
  }
  if (candidate.capacity) {
    const tight = fits.filter((fit) => fit.status !== 'fit').length;
    reasons.push(tight ? `${tight} 镜容量偏紧` : '镜头容量在安全范围内');
  }
  if (candidate.reason) reasons.push(candidate.reason);
  return {
    templateId: candidate.info.id,
    name: candidate.info.name,
    adapter: candidate.info.adapter,
    ...(look ? { look } : {}),
    status: hasError ? 'blocked' : 'eligible',
    score,
    scores: {
      semantic: Number(semantic.toFixed(3)),
      visual: Number(visual.toFixed(3)),
      capacity: Number(capacity.toFixed(3)),
      structure: Number(structure.toFixed(3)),
      history: Number(historyValue.toFixed(3)),
    },
    reasons: reasons.slice(0, 4),
    issues: issues.slice(0, 40),
    ...(candidate.capacity ? { capacity: candidate.capacity } : {}),
    shots: fits,
  };
}

export async function recommendTemplates(
  store: ProjectStore,
  id: string,
  options: { source?: RankingSource; document?: TemplateDocument; stylePackId?: string } = {},
): Promise<TemplateRankingReport> {
  const stylePack = options.stylePackId
    ? await getStylePack(options.stylePackId)
    : null;
  const context = await rankingShots(store, id, options.source ?? 'auto');
  const candidates = await templateCandidates(store, id, context.shots, options.document);
  const timeline = context.timeline;
  const history = new Map<Look, number>();
  for (const shot of timeline.shots) history.set(shot.look, (history.get(shot.look) ?? 0) + 1);
  const recommendations = candidates.map((candidate) =>
    recommendationFor(
      candidate,
      context.shots,
      history,
      timeline.shots.length,
      context.manifest.format.aspect,
      stylePack
        ? {
            id: stylePack.id,
            name: stylePack.name,
            nativeLook: stylePack.nativeLook,
            accent: stylePack.accent,
          }
        : null,
    ),
  );
  recommendations.sort((a, b) => b.score - a.score);
  const eligible = recommendations
    .filter((item) => item.status === 'eligible')
    .map((item, index) => ({ ...item, rank: index + 1 }));
  const blocked = recommendations.filter((item) => item.status === 'blocked');
  const capacityCodes = new Set([
    'title-overflow',
    'body-overflow',
    'caption-overflow',
    'on-screen-overflow',
    'shot-too-short',
    'shot-too-long',
    'list-too-many-items',
    'list-item-too-long',
  ]);
  const overflowShots = new Set(
    recommendations.flatMap((item) =>
      item.issues
        .filter(
          (issue) =>
            issue.severity === 'error' &&
            Boolean(issue.shotId) &&
            capacityCodes.has(issue.code),
        )
        .map((issue) => issue.shotId!),
    ),
  );
  return templateRankingReportSchema.parse({
    schema: 'openstudio.template-ranking/1',
    projectId: context.manifest.id,
    projectRevision: context.manifest.currentRevision,
    source: context.source,
    sourceRevision: context.source === 'reference-plan'
      ? context.reference.plan?.projectRevision ?? context.manifest.currentRevision
      : context.manifest.currentRevision,
    ...(context.planHash ? { sourcePlanHash: context.planHash } : {}),
    sourceWarnings: context.warnings,
    aspect: context.manifest.format.aspect,
    shotCount: context.shots.length,
    generatedAt: now(),
    summary: {
      recommendedTemplateId: eligible[0]?.templateId ?? null,
      eligible: eligible.length,
      blocked: blocked.length,
      overflowShots: overflowShots.size,
      topReasons: eligible[0]?.reasons.slice(0, 3) ?? [],
    },
    eligible,
    blocked,
  });
}

export async function evaluateTemplateFit(
  store: ProjectStore,
  id: string,
  templateId: string,
  input: { document?: TemplateDocument; shots?: RankingShot[] } = {},
): Promise<TemplateRecommendation> {
  const context = await rankingShots(store, id, 'timeline');
  const shots = input.shots ?? context.shots;
  const candidates = await templateCandidates(store, id, shots, input.document);
  const candidate = candidates.find((item) => item.info.id === templateId);
  if (!candidate) {
    throw Object.assign(new Error('template not found'), { statusCode: 404 });
  }
  const history = new Map<Look, number>();
  for (const shot of context.timeline.shots) history.set(shot.look, (history.get(shot.look) ?? 0) + 1);
  return recommendationFor(
    candidate,
    shots,
    history,
    context.timeline.shots.length,
    context.manifest.format.aspect,
  );
}

