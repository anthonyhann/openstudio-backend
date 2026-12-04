import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { ProjectStore } from '../project-store.js';
import { ensureDir, now, sha256, writeJson } from '../util.js';
import type {
  TemplateDocument,
  TemplateDriver,
  TemplateDriverContext,
  TemplateInspect,
  TemplatePlan,
} from './contract.js';
import { NativeTemplateDriver } from './native.js';
import { OpenMotionTemplateDriver } from './openmotion.js';
import { evaluateTemplateFit } from '../template-ranking.js';
import {
  deleteTemplateLibraryEntry,
  listTemplateLibrary,
  saveTemplateLibraryEntry,
} from './library.js';

const nativeDriver = new NativeTemplateDriver();
const openMotionDriver = new OpenMotionTemplateDriver();

function driverFor(templateId: string): TemplateDriver {
  if (/^openmotion:/.test(templateId)) return openMotionDriver;
  if (templateId.startsWith('native:')) return nativeDriver;
  if (templateId.startsWith('motiongit:')) {
    throw Object.assign(new Error('MotionGit execution requires the official helper and is not implemented yet'), {
      statusCode: 409,
    });
  }
  throw Object.assign(new Error('template not found'), { statusCode: 404 });
}

export async function importMotionTemplateLibrary(document: TemplateDocument) {
  const inspect = await openMotionDriver.inspect({
    templateId: 'openmotion:doc',
    document,
  });
  if (inspect.status !== 'ready') {
    throw Object.assign(new Error(inspect.issues.find((issue) => issue.severity === 'error')?.message ?? 'Motion.md has no usable visual mapping'), {
      statusCode: 409,
    });
  }
  const entry = await saveTemplateLibraryEntry(document, inspect);
  return { entry, inspect };
}

export async function readTemplateLibrary() {
  return listTemplateLibrary();
}

export async function removeTemplateLibraryEntry(id: string) {
  return deleteTemplateLibraryEntry(id);
}

async function context(store: ProjectStore, projectId: string) {
  const [manifest, timeline, script] = await Promise.all([
    store.readManifest(projectId),
    store.readTimeline(projectId),
    store.readScript(projectId),
  ]);
  return {
    store,
    projectId,
    manifest,
    timeline,
    script,
  } satisfies TemplateDriverContext;
}

export function templatePlanHash(plan: TemplatePlan) {
  const { id: _id, createdAt: _createdAt, ...stable } = plan;
  return sha256(JSON.stringify(stable));
}

export async function inspectTemplate(
  store: ProjectStore,
  projectId: string,
  input: { templateId: string; document?: TemplateDocument },
): Promise<TemplateInspect> {
  await store.readManifest(projectId);
  return driverFor(input.templateId).inspect(input);
}

export async function planTemplate(
  store: ProjectStore,
  projectId: string,
  input: {
    templateId: string;
    baseRevision: string;
    document?: TemplateDocument;
  },
) {
  const project = await context(store, projectId);
  if (project.manifest.currentRevision !== input.baseRevision) {
    throw Object.assign(new Error('revision conflict'), {
      statusCode: 409,
      currentRevision: project.manifest.currentRevision,
    });
  }
  return driverFor(input.templateId).plan({
    templateId: input.templateId,
    baseRevision: input.baseRevision,
    document: input.document,
    context: project,
  });
}

export async function prepareTemplate(
  store: ProjectStore,
  projectId: string,
  input: {
    templateId: string;
    baseRevision: string;
    document?: TemplateDocument;
  },
) {
  const project = await context(store, projectId);
  if (project.manifest.currentRevision !== input.baseRevision) {
    throw Object.assign(new Error('revision conflict'), {
      statusCode: 409,
      currentRevision: project.manifest.currentRevision,
    });
  }
  const fit = await evaluateTemplateFit(store, projectId, input.templateId, {
    document: input.document,
  });
  if (fit.status === 'blocked') {
    const hardCodes = new Set([
      'title-overflow',
      'body-overflow',
      'caption-overflow',
      'on-screen-overflow',
      'shot-too-short',
      'shot-too-long',
      'list-too-many-items',
      'list-item-too-long',
      'aspect-unsupported',
    ]);
    const errors = fit.issues
      .filter((issue) => issue.severity === 'error' && hardCodes.has(issue.code))
      .map((issue) => issue.message);
    if (errors.length) {
      throw Object.assign(
        new Error(`template capacity hard filter blocked this candidate: ${errors.slice(0, 6).join('；')}`),
        { statusCode: 409, code: 'TEMPLATE_CAPACITY_BLOCKED', issues: fit.issues },
      );
    }
  }
  const driver = driverFor(input.templateId);
  const plan = await driver.plan({
    templateId: input.templateId,
    baseRevision: input.baseRevision,
    document: input.document,
    context: project,
  });
  if (plan.status !== 'ready') {
    throw Object.assign(new Error(plan.summary || 'template plan is blocked'), {
      statusCode: 409,
    });
  }
  const prepared = await driver.prepare({ plan, context: project });
  const planHash = templatePlanHash(plan);
  const root = store.path(projectId, '.studio', 'templates');
  const sourceHash = plan.sourceHash;
  if (input.document && sourceHash) {
    const sourceFile = join(root, 'sources', `${sourceHash}.md`);
    await ensureDir(join(root, 'sources'));
    await fs.writeFile(sourceFile, input.document.content, { mode: 0o600 });
  }
  await ensureDir(join(root, 'plans'));
  await writeJson(join(root, 'plans', `${plan.id}.json`), {
    schema: 'openstudio.template-plan-record/1',
    planHash,
    plan,
    preparedAt: now(),
  });
  const candidate = await store.createCandidate(projectId, {
    baseRevision: input.baseRevision,
    script: project.script,
    timeline: prepared.timeline,
    shotIds: prepared.timeline.shots.map((shot) => shot.id),
    origin: 'template',
    templateBinding: {
      templateId: input.templateId,
      adapter: driver.adapter,
      planHash,
      ...(sourceHash ? { sourceHash } : {}),
    },
  });
  return {
    plan,
    candidate,
    snapshot: await store.snapshot(projectId),
  };
}
