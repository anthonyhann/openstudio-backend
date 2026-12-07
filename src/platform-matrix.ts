import { z } from 'zod';
import {
  filmAspectSchema,
  platformSchema,
  type FilmAspect,
  type Platform,
  type ProjectManifest,
} from './contract.js';
import { PLATFORM_PRESETS } from './content.js';
import { buildPreflight } from './preflight.js';
import type { ProjectStore } from './project-store.js';
import { now } from './util.js';

const PLATFORMS: Platform[] = ['douyin', 'bilibili', 'channels', 'xiaohongshu', 'x', 'youtube'];

const TARGETS: Record<Platform, { preferred: FilmAspect; supported: FilmAspect[] }> = {
  douyin: { preferred: '9:16', supported: ['9:16'] },
  bilibili: { preferred: '16:9', supported: ['16:9', '9:16'] },
  channels: { preferred: '9:16', supported: ['9:16'] },
  xiaohongshu: { preferred: '9:16', supported: ['9:16'] },
  x: { preferred: '16:9', supported: ['16:9', '1:1'] },
  youtube: { preferred: '16:9', supported: ['16:9', '9:16'] },
};

const matrixIssueSchema = z.object({
  code: z.string().min(1),
  severity: z.enum(['info', 'warning', 'error']),
  detail: z.string().min(1),
});

const matrixProjectSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  aspect: filmAspectSchema,
  revision: z.string().min(1),
  current: z.boolean(),
  renderReady: z.boolean(),
  coverReady: z.boolean(),
  signed: z.boolean(),
  predictionReady: z.boolean(),
  packageReady: z.boolean(),
});

const matrixPlatformSchema = z.object({
  platform: platformSchema,
  preferredAspect: filmAspectSchema,
  supportedAspects: z.array(filmAspectSchema).min(1),
  status: z.enum([
    'ready',
    'review',
    'needs-project',
    'needs-render',
    'needs-cover',
    'needs-signoff',
    'needs-prediction',
    'needs-gate',
  ]),
  projectId: z.string().nullable(),
  projectTitle: z.string().nullable(),
  aspect: filmAspectSchema.nullable(),
  revision: z.string().nullable(),
  renderHash: z.string().nullable(),
  coverHash: z.string().nullable(),
  preset: z.object({
    aspect: z.string(),
    titleLimit: z.number().int().positive(),
    maxSeconds: z.number().positive(),
  }),
  issues: z.array(matrixIssueSchema).default([]),
  variantAction: z
    .object({
      aspect: filmAspectSchema,
      label: z.string().min(1),
    })
    .optional(),
});

export const platformMatrixReportSchema = z.object({
  schema: z.literal('openstudio.platform-matrix/1'),
  rootProjectId: z.string().min(1),
  sourceProjectId: z.string().min(1),
  generatedAt: z.string(),
  projects: z.array(matrixProjectSchema),
  platforms: z.array(matrixPlatformSchema),
  missingAspects: z.array(filmAspectSchema),
  summary: z.object({
    platforms: z.number().int().nonnegative(),
    ready: z.number().int().nonnegative(),
    needsProject: z.number().int().nonnegative(),
    needsWork: z.number().int().nonnegative(),
  }),
});
export type PlatformMatrixReport = z.infer<typeof platformMatrixReportSchema>;

async function family(store: ProjectStore, id: string) {
  const source = await store.readManifest(id);
  const rootProjectId = source.lineage?.rootProjectId ?? source.id;
  const summaries = await store.list();
  const projects: ProjectManifest[] = [];
  for (const summary of summaries) {
    try {
      const manifest = await store.readManifest(summary.id);
      if (
        manifest.id === rootProjectId ||
        manifest.lineage?.rootProjectId === rootProjectId
      ) {
        projects.push(manifest);
      }
    } catch {
      // A broken project is omitted rather than guessed.
    }
  }
  const order: Record<FilmAspect, number> = { '9:16': 0, '16:9': 1, '1:1': 2 };
  return {
    source,
    rootProjectId,
    projects: projects.sort(
      (a, b) =>
        order[a.format.aspect] - order[b.format.aspect] ||
        a.createdAt.localeCompare(b.createdAt),
    ),
  };
}

function firstBlocker(preflight: Awaited<ReturnType<typeof buildPreflight>>) {
  const codes = preflight.blockers.map((blocker) => blocker.code);
  if (codes.includes('render:missing')) return 'needs-render' as const;
  if (codes.includes('cover:unselected')) return 'needs-cover' as const;
  if (codes.includes('signoff:missing')) return 'needs-signoff' as const;
  if (codes.includes('prediction:missing-or-stale')) return 'needs-prediction' as const;
  if (codes.some((code) => code.startsWith('gate:'))) return 'needs-gate' as const;
  return null;
}

export async function buildPlatformMatrix(store: ProjectStore, id: string) {
  const { source, rootProjectId, projects } = await family(store, id);
  const preflights = new Map<string, Awaited<ReturnType<typeof buildPreflight>>>();
  for (const project of projects) {
    try {
      preflights.set(project.id, await buildPreflight(store, project.id));
    } catch {
      // The project remains in the family with unready status.
    }
  }
  const projectSummaries = projects.map((project) => {
    const preflight = preflights.get(project.id);
    return {
      id: project.id,
      title: project.title,
      aspect: project.format.aspect,
      revision: project.currentRevision,
      current: project.id === id,
      renderReady: Boolean(preflight?.render?.outputHash),
      coverReady: Boolean(preflight?.cover.selected),
      signed: Boolean(preflight?.signoff),
      predictionReady: Boolean(preflight?.prediction.current),
      packageReady: Boolean(preflight?.readyForPackage),
    };
  });

  const platforms = PLATFORMS.map((platform) => {
    const target = TARGETS[platform];
    const candidates = projects.filter((project) =>
      target.supported.includes(project.format.aspect),
    );
    const preferredProject = candidates.find(
      (item) => item.format.aspect === target.preferred,
    );
    const preferredMissing = !preferredProject;
    const project =
      preferredProject ??
      candidates[0] ??
      null;
    const preset = PLATFORM_PRESETS[platform];
    if (!project) {
      return {
        platform,
        preferredAspect: target.preferred,
        supportedAspects: target.supported,
        status: 'needs-project' as const,
        projectId: null,
        projectTitle: null,
        aspect: null,
        revision: null,
        renderHash: null,
        coverHash: null,
        preset,
        issues: [{
          code: 'project-aspect-missing',
          severity: 'warning' as const,
          detail: `需要 ${target.preferred} 派生工程`,
        }],
        variantAction: {
          aspect: target.preferred,
          label: `创建 ${target.preferred} 派生工程`,
        },
      };
    }
    const preflight = preflights.get(project.id);
    if (!preflight) {
      return {
        platform,
        preferredAspect: target.preferred,
        supportedAspects: target.supported,
        status: 'needs-gate' as const,
        projectId: project.id,
        projectTitle: project.title,
        aspect: project.format.aspect,
        revision: project.currentRevision,
        renderHash: null,
        coverHash: null,
        preset,
        issues: [{
          code: 'project-unreadable',
          severity: 'error' as const,
          detail: '工程无法读取，不能进入发布矩阵',
        }],
      };
    }
    const platformCheck = preflight.platformMatrix.find((item) => item.platform === platform);
    const issues = [...(platformCheck?.issues ?? [])];
    if (preferredMissing) {
      issues.push({
        code: 'preferred-aspect-missing',
        severity: 'warning',
        detail: `平台推荐 ${target.preferred}；当前使用 ${project.format.aspect} 回退版本。`,
      });
    }
    const blocker = firstBlocker(preflight);
    const status =
      preflight.readyForPackage
        ? issues.some((issue) => issue.severity === 'warning')
          ? ('review' as const)
          : ('ready' as const)
        : blocker ?? ('needs-gate' as const);
    for (const item of preflight.blockers) {
      issues.push({
        code: item.code,
        severity: 'warning',
        detail: item.detail,
      });
    }
    return {
      platform,
      preferredAspect: target.preferred,
      supportedAspects: target.supported,
      status,
      projectId: project.id,
      projectTitle: project.title,
      aspect: project.format.aspect,
      revision: project.currentRevision,
      renderHash: preflight.render?.outputHash ?? null,
      coverHash: preflight.cover.selectedHash ?? null,
      preset,
      issues,
      ...(preferredMissing
        ? {
            variantAction: {
              aspect: target.preferred,
              label: `创建 ${target.preferred} 派生工程`,
            },
          }
        : {}),
    };
  });

  const missingAspects = [...new Set(
    platforms
      .filter(
        (item) =>
          item.status === 'needs-project' ||
          item.issues.some((issue) => issue.code === 'preferred-aspect-missing'),
      )
      .map((item) => item.preferredAspect),
  )];
  return platformMatrixReportSchema.parse({
    schema: 'openstudio.platform-matrix/1',
    rootProjectId,
    sourceProjectId: source.id,
    generatedAt: now(),
    projects: projectSummaries,
    platforms,
    missingAspects,
    summary: {
      platforms: platforms.length,
      ready: platforms.filter((item) => item.status === 'ready').length,
      needsProject: platforms.filter((item) => item.status === 'needs-project').length,
      needsWork: platforms.filter((item) =>
        ['needs-render', 'needs-cover', 'needs-signoff', 'needs-prediction', 'needs-gate', 'review'].includes(item.status),
      ).length,
    },
  });
}
