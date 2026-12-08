import { promises as fs } from 'node:fs';
import { basename, extname, join } from 'node:path';
import cors from '@fastify/cors';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type HTTPMethods,
} from 'fastify';
import type { CoverSelection, GateId, Platform, Signoff, Timeline } from './contract.js';
import { CONTRACT_VERSION, gateIdSchema, platformSchema, stageSchema, timelineSchema } from './contract.js';
import { decodePayload } from './decode.js';
import { extractBrand } from './brand.js';
import {
  appendRetro,
  createPrediction,
  createPublishPackage,
  readPublishPackage,
  recordPublish,
} from './content.js';
import { coverHash, generateCovers, updateCover } from './covers.js';
import { filmHtml, normalizeScript } from './film.js';
import { recordOwnerSignoff, runAllGates, runGate } from './gates.js';
import { applyOperations, type OperationRequest, type StudioOperation } from './operations.js';
import { type ProjectStore } from './project-store.js';
import { renderFilm, renderStills } from './render.js';
import { listTemplates } from './templates.js';
import {
  ensureDir,
  hashFile,
  inside,
  now,
  readJsonOrNull,
  uid,
  writeJson,
} from './util.js';
import { importVoice, listVoiceCatalog, refreshVoiceTakeAsr, synthesizeVoice } from './voice.js';
import { providerStatuses } from './voice-providers.js';
import {
  applyPronunciationLexicon,
  normalizePronunciationLexicon,
  pronunciationSpeechHash,
} from './pronunciation.js';
import { setSecret, type SecretName } from './secrets.js';
import { TaskQueue, defaultTaskFile } from './task-queue.js';
import { analyzeReference, importReference, readReferenceReport } from './reference/analyze.js';
import { planReferenceReplica, readReplicaPlan } from './reference/plan.js';
import {
  buildReferenceStructureReport,
  readReferenceStructureReport,
  writeReferenceStructureReport,
} from './reference/structure.js';
import { replicaPlanHash } from './reference/hash.js';
import {
  assertReferenceCandidateApproved,
  compareReferenceFidelity,
  signoffReferenceFidelity,
} from './reference/fidelity.js';
import { publicAgentConfig, updateAgentConfig } from './agent/config.js';
import { generateAgentStoryboard, readAgentRuns } from './agent/storyboard.js';
import { generateAgentNativeShot } from './agent/native-shot.js';
import {
  importMotionTemplateLibrary,
  inspectTemplate,
  planTemplate,
  prepareTemplate,
  readTemplateLibrary,
  removeTemplateLibraryEntry,
} from './template-drivers/service.js';
import { collectDiagnostics } from './diagnostics.js';
import { createOpenApiDocument } from './openapi.js';
import { recommendTemplates } from './template-ranking.js';
import { autoFitTemplate } from './template-auto-fit.js';
import { applyNativeShot, autoNativeShot } from './native-shot-service.js';
import { buildPreflight } from './preflight.js';
import { buildPlatformMatrix } from './platform-matrix.js';
import {
  createFamilyPublishPackage,
  readLatestFamilyPackage,
} from './platform-package.js';
import { asrStatus, triggerAsrModelDownload } from './asr.js';
import {
  createVoiceboxClone,
  triggerVoiceboxModelDownload,
  voiceboxStatus,
} from './voicebox.js';
import {
  getStoryboardTemplate,
  getStylePack,
  listStoryboardTemplates,
  listStylePacks,
  recommendStylePacks,
} from './style-packs/service.js';
import { inspectCanvasImport } from './custom-film/import.js';
import {
  analyzeDiagnosis,
  importDiagnosis,
  readDiagnosis,
} from './diagnosis/analyze.js';
import { generateDiagnosisExports } from './diagnosis/export.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.vtt': 'text/vtt; charset=utf-8',
  '.pdf': 'application/pdf',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function fitFilmPreviewHtml(html: string) {
  if (html.includes('__OPENSTUDIO_PREVIEW_FIT__')) return html;
  return html.replace(
    '</body>',
    `<script>
(() => {
  if (window.__OPENSTUDIO_PREVIEW_FIT__ || window.__OPENSTUDIO_RENDER__) return;
  const params = new URLSearchParams(location.search);
  if (!params.get('preview_id')) return;
  window.__OPENSTUDIO_PREVIEW_FIT__ = true;
  const fit = () => {
    const stage = document.getElementById('stage');
    if (!stage) return;
    const width = stage.offsetWidth;
    const height = stage.offsetHeight;
    if (!width || !height) return;
    const scale = Math.min(window.innerWidth / width, window.innerHeight / height);
    stage.style.position = 'absolute';
    stage.style.transformOrigin = 'top left';
    stage.style.transform = 'scale(' + scale + ')';
    stage.style.left = ((window.innerWidth - width * scale) / 2) + 'px';
    stage.style.top = ((window.innerHeight - height * scale) / 2) + 'px';
  };
  fit();
  window.addEventListener('resize', fit);
  if (document.fonts?.ready) document.fonts.ready.then(fit);
})();
</script></body>`,
  );
}

type AppOptions = {
  store: ProjectStore;
  token?: string;
  tasks?: TaskQueue;
};

function human(actor?: string) {
  return { kind: 'human' as const, id: actor?.trim() || 'owner' };
}

function agent(actor?: string) {
  return { kind: 'agent' as const, id: actor?.trim() || 'agent' };
}

const MAX_RETRY_BODY_BYTES = 64 * 1024;

function taskRetry(request: FastifyRequest, body: unknown) {
  let serialized = '';
  try {
    serialized = JSON.stringify(body ?? {});
  } catch {
    return undefined;
  }
  if (!serialized || Buffer.byteLength(serialized) > MAX_RETRY_BODY_BYTES) return undefined;
  const url = new URL(request.url, 'http://local');
  url.searchParams.delete('token');
  return {
    method: request.method,
    url: `${url.pathname}${url.search}`,
    body,
  };
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { store } = options;
  const token = options.token ?? process.env.OPENSTUDIO_TOKEN ?? 'dev-local-token';
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 * 1024 });
  const tasks =
    options.tasks ??
    new TaskQueue({
      file: process.env.NODE_ENV === 'test' ? undefined : defaultTaskFile(),
    });
  await tasks.init();
  await app.register(cors, {
    origin: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'content-type',
      'x-openstudio-token',
      'x-openstudio-filename',
    ],
  });
  const referenceBodyLimit = 512 * 1024 * 1024;
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: referenceBodyLimit },
    (_request, body, done) => done(null, body),
  );
  app.addContentTypeParser(
    /^video\//,
    { parseAs: 'buffer', bodyLimit: referenceBodyLimit },
    (_request, body, done) => done(null, body),
  );

  app.addHook('onRequest', async (request, reply) => {
    const path = request.raw.url ?? '';
    if (path.startsWith('/api/v1/health')) return;
    const query = new URL(path, 'http://local').searchParams.get('token');
    const given = request.headers['x-openstudio-token'] ?? request.headers.authorization?.replace(/^Bearer\s+/i, '') ?? query;
    if (given !== token) return reply.code(401).send({ error: 'unauthorized' });
  });

  app.setErrorHandler((error: unknown, _request, reply) => {
    const value = error as {
      statusCode?: number;
      message?: string;
      code?: string;
      hint?: string;
      currentRevision?: string;
      conflicts?: unknown[];
    };
    const status = Number(value.statusCode ?? 500);
    reply.code(status >= 400 && status < 600 ? status : 500).send({
      error: value.message ?? String(error),
      ...(value.currentRevision
        ? { currentRevision: value.currentRevision }
        : {}),
      ...(value.conflicts ? { conflicts: value.conflicts } : {}),
      ...(value.code ? { code: value.code } : {}),
      ...(value.hint ? { hint: value.hint } : {}),
    });
  });

  app.get('/api/v1/health', async () => ({
    ok: true,
    product: 'OpenStudio',
    contractVersion: CONTRACT_VERSION,
    features: ['projects', 'operations', 'candidates', 'agent', 'voice', 'voice-runtime', 'voice-clones', 'voice-lexicon', 'asr', 'style-packs', 'templates', 'template-library', 'template-ranking', 'native-shot', 'format-variants', 'platform-matrix', 'custom-film', 'canvas-import', 'diagnosis', 'reference', 'reference-structure', 'render', 'covers', 'gates', 'content', 'publish', 'events', 'diagnostics', 'openapi'],
    chrome: process.env.OPENSTUDIO_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    voiceProviders: ['voicebox', 'openfilm providers', 'mock in test'],
  }));

  app.get('/api/v1/tasks', async () => tasks.status());

  app.post('/api/v1/tasks/:taskId/retry', async (request) => {
    const { taskId } = request.params as { taskId: string };
    const record = tasks.get(taskId);
    if (!record) throw Object.assign(new Error('task not found'), { statusCode: 404 });
    if (record.state !== 'interrupted' && record.state !== 'failed') {
      throw Object.assign(
        new Error(`task is ${record.state}; only interrupted or failed tasks can be retried`),
        { statusCode: 409, code: 'TASK_NOT_RETRYABLE' },
      );
    }
    if (!record.retry) {
      throw Object.assign(
        new Error('this task was created without a replayable request descriptor'),
        { statusCode: 409, code: 'TASK_NOT_REPLAYABLE' },
      );
    }
    await tasks.markRetried(taskId);
    const response = await app.inject({
      method: record.retry.method as HTTPMethods,
      url: record.retry.url,
      headers: {
        'x-openstudio-token': token,
        ...(record.retry.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(record.retry.body === undefined ? {} : { payload: record.retry.body as object }),
    });
    let payload: unknown = response.body;
    try {
      payload = response.body ? JSON.parse(response.body) : null;
    } catch {
      // Keep the raw text for non-JSON error responses.
    }
    if (response.statusCode >= 400) {
      const detail =
        payload && typeof payload === 'object' && 'error' in payload
          ? String((payload as { error: unknown }).error)
          : String(payload).slice(0, 300);
      throw Object.assign(new Error(`task retry failed: ${detail}`), {
        statusCode: response.statusCode,
        code: 'TASK_RETRY_FAILED',
      });
    }
    return { retriedTaskId: taskId, response: payload };
  });

  app.get('/api/v1/openapi.json', async () => createOpenApiDocument());

  app.get('/api/v1/diagnostics', async () => collectDiagnostics(store, tasks));

  app.post(
    '/api/v1/projects/:id/reference/import',
    { bodyLimit: referenceBodyLimit },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!Buffer.isBuffer(request.body)) {
        throw Object.assign(new Error('send the reference video as application/octet-stream or video/*'), {
          statusCode: 400,
        });
      }
      const query = request.query as { filename?: string; force?: string };
      const headerFilename = request.headers['x-openstudio-filename'] as string | undefined;
      let filename = headerFilename ?? query.filename ?? 'reference.mp4';
      if (headerFilename) {
        try {
          filename = decodeURIComponent(headerFilename);
        } catch {
          // Keep the raw header when it is not URI-encoded.
        }
      }
      return reply.code(201).send(
        await importReference(store, id, {
          filename,
          bytes: request.body,
          force: query.force === '1' || query.force === 'true',
        }),
      );
    },
  );

  app.post('/api/v1/projects/:id/reference/analyze', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      threshold?: number;
      minShotSeconds?: number;
      force?: boolean;
    };
    return tasks.run(
      'reference-analysis',
      () =>
        analyzeReference(store, id, {
          threshold: body.threshold,
          minShotSeconds: body.minShotSeconds,
          force: body.force,
        }),
      { retry: taskRetry(request, body) },
    );
  });

  app.get('/api/v1/projects/:id/reference', async (request) => {
    const { id } = request.params as { id: string };
    return store.readReference(id);
  });

  app.get('/api/v1/projects/:id/reference/report', async (request) => {
    const { id } = request.params as { id: string };
    const report = await readReferenceReport(store, id);
    if (!report) throw Object.assign(new Error('reference has not been analyzed'), { statusCode: 404 });
    return report;
  });

  app.post('/api/v1/projects/:id/reference/plan', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      createCandidate?: boolean;
      force?: boolean;
    };
    return planReferenceReplica(store, id, {
      baseRevision: body.baseRevision,
      createCandidate: body.createCandidate,
      force: body.force,
    });
  });

  app.get('/api/v1/projects/:id/reference/plan', async (request) => {
    const { id } = request.params as { id: string };
    const plan = await readReplicaPlan(store, id);
    if (!plan) throw Object.assign(new Error('reference replica plan has not been created'), { statusCode: 404 });
    return plan;
  });

  app.get('/api/v1/projects/:id/reference/structure-report', async (request) => {
    const { id } = request.params as { id: string };
    const state = await store.readReference(id);
    if (!state.plan || !state.analysis) {
      throw Object.assign(new Error('reference structure report is not available'), { statusCode: 404 });
    }
    const planHash = replicaPlanHash(state.plan);
    if (
      state.structure &&
      state.structure.planSha256 === planHash &&
      state.structure.projectRevision === state.plan.projectRevision
    ) {
      return state.structure;
    }
    return writeReferenceStructureReport(
      store,
      id,
      buildReferenceStructureReport(state.plan, state.analysis, now()),
    );
  });

  app.post('/api/v1/projects/:id/reference/compare', async (request) => {
    const { id } = request.params as { id: string };
    return tasks.run(
      'reference-comparison',
      () => compareReferenceFidelity(store, id),
      { retry: taskRetry(request, {}) },
    );
  });

  app.get('/api/v1/projects/:id/reference/fidelity', async (request) => {
    const { id } = request.params as { id: string };
    return (await store.readReference(id)).fidelity;
  });

  app.post('/api/v1/projects/:id/reference/signoff', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { statement?: string; actorId?: string };
    if (!body.statement?.trim()) {
      throw Object.assign(new Error('statement required'), { statusCode: 400 });
    }
    return signoffReferenceFidelity(store, id, {
      statement: body.statement.trim(),
      actorId: body.actorId,
    });
  });

  app.get('/api/v1/projects', async () => ({ projects: await store.list() }));

  app.post('/api/v1/projects', async (request, reply) => {
    const body = (request.body ?? {}) as {
      title?: string;
      script?: string;
      actor?: string;
      format?: { aspect?: '9:16' | '16:9' | '1:1'; width?: number; height?: number; fps?: number };
    };
    const snapshot = await store.create({
      title: body.title,
      script: body.script,
      actor: human(body.actor),
      ...(body.format ? { format: body.format } : {}),
    });
    return reply.code(201).send(snapshot);
  });

  app.post('/api/v1/projects/:id/variants', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      aspect?: '9:16' | '16:9' | '1:1';
      title?: string;
      actor?: string;
      kind?: 'human' | 'agent';
    };
    if (!body.baseRevision || !body.aspect) {
      throw Object.assign(new Error('baseRevision and aspect required'), { statusCode: 400 });
    }
    if (!['9:16', '16:9', '1:1'].includes(body.aspect)) {
      throw Object.assign(new Error('aspect must be 9:16, 16:9 or 1:1'), { statusCode: 400 });
    }
    return store.createFormatVariant(id, {
      baseRevision: body.baseRevision,
      aspect: body.aspect,
      title: body.title,
      actor: body.kind === 'agent' ? agent(body.actor) : human(body.actor),
    });
  });

  app.get('/api/v1/projects/:id', async (request) => {
    const { id } = request.params as { id: string };
    return store.snapshot(id);
  });

  app.post(
    '/api/v1/projects/:id/custom-film',
    { bodyLimit: 160 * 1024 * 1024 },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as {
        baseRevision?: string;
        html?: string;
        timeline?: unknown;
        driver?: string;
        files?: Array<{ path?: string; base64?: string }>;
        actor?: string;
      };
      if (!body.baseRevision || !body.html || !body.timeline) {
        throw Object.assign(new Error('baseRevision, html and timeline are required'), {
          statusCode: 400,
        });
      }
      const files = (body.files ?? []).map((file) => {
        if (!file.path || !file.base64) {
          throw Object.assign(new Error('custom film files require path and base64'), {
            statusCode: 400,
          });
        }
        return { path: file.path, bytes: decodePayload(file.base64, 100 * 1024 * 1024) };
      });
      return store.installCustomFilm(id, {
        baseRevision: body.baseRevision,
        html: body.html,
        timeline: body.timeline as Timeline,
        files,
        ...(body.driver ? { driver: body.driver } : {}),
        actor: human(body.actor),
      });
    },
  );

  app.get('/api/v1/projects/:id/events', async (request, reply) => {
    const { id } = request.params as { id: string };
    await store.readManifest(id);
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    });
    reply.raw.write('retry: 2000\n\n');
    reply.raw.write(
      `data: ${JSON.stringify({ type: 'stream.ready', projectId: id, at: now() })}\n\n`,
    );
    const listener = (event: { projectId?: string }) => {
      if (event.projectId !== id) return;
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    store.events.on('studio', listener);
    const heartbeat = setInterval(() => {
      reply.raw.write(': keepalive\n\n');
    }, 15_000);
    const close = () => {
      clearInterval(heartbeat);
      store.events.off('studio', listener);
    };
    request.raw.once('close', close);
    reply.raw.once('close', close);
    return reply;
  });

  app.post('/api/v1/projects/:id/script', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      script?: string;
      title?: string;
      baseRevision?: string;
      actor?: string;
      kind?: 'human' | 'agent';
      intent?: string;
    };
    if (!body.baseRevision) throw Object.assign(new Error('baseRevision required'), { statusCode: 400 });
    if (body.script === undefined && body.title === undefined) throw new Error('script or title required');
    return store.mutate(id, {
      baseRevision: body.baseRevision,
      actor: body.kind === 'agent' ? agent(body.actor) : human(body.actor),
      intent: body.intent ?? 'update script',
      mutation: {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.script !== undefined ? { script: normalizeScript(body.script) } : {}),
      },
    });
  });

  app.post('/api/v1/projects/:id/undo', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { baseRevision?: string; actor?: string };
    if (!body.baseRevision) throw Object.assign(new Error('baseRevision required'), { statusCode: 400 });
    return store.undo(id, {
      baseRevision: body.baseRevision,
      actor: human(body.actor),
    });
  });

  app.post('/api/v1/operations', async (request) => {
    const body = (request.body ?? {}) as Partial<OperationRequest> & { ops?: StudioOperation[] };
    if (!body.projectId || !body.baseRevision || !body.intent || !Array.isArray(body.ops)) {
      throw Object.assign(new Error('projectId, baseRevision, intent and ops are required'), { statusCode: 400 });
    }
    return applyOperations(store, {
      projectId: body.projectId,
      baseRevision: body.baseRevision,
      scope: body.scope === 'candidate' ? 'candidate' : 'direct',
      actor: body.actor?.kind === 'agent' ? agent(body.actor.id) : human(body.actor?.id),
      intent: body.intent,
      ops: body.ops,
    });
  });

  app.post('/api/v1/projects/:id/timeline', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      timeline?: unknown;
      actor?: string;
      kind?: 'human' | 'agent';
      intent?: string;
    };
    if (!body.baseRevision) throw Object.assign(new Error('baseRevision required'), { statusCode: 400 });
    const timeline = timelineSchema.parse(body.timeline) as Timeline;
    return store.mutate(id, {
      baseRevision: body.baseRevision,
      actor: body.kind === 'agent' ? agent(body.actor) : human(body.actor),
      intent: body.intent ?? 'update timeline',
      mutation: { timeline },
    });
  });

  app.post('/api/v1/projects/:id/freeze', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { baseRevision?: string; actor?: string };
    if (!body.baseRevision) throw Object.assign(new Error('baseRevision required'), { statusCode: 400 });
    return store.freezeScript(id, {
      baseRevision: body.baseRevision,
      actor: human(body.actor),
    });
  });

  app.post('/api/v1/projects/:id/stage', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { baseRevision?: string; stage?: string; actor?: string };
    if (!body.baseRevision || !body.stage) throw Object.assign(new Error('baseRevision and stage required'), { statusCode: 400 });
    return store.mutate(id, {
      baseRevision: body.baseRevision,
      actor: human(body.actor),
      intent: `set stage ${body.stage}`,
      mutation: { stage: stageSchema.parse(body.stage) },
    });
  });

  app.post('/api/v1/projects/:id/brand', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { baseRevision?: string; brand?: Record<string, unknown>; actor?: string };
    if (!body.baseRevision || !body.brand) throw new Error('baseRevision and brand required');
    return store.mutate(id, {
      baseRevision: body.baseRevision,
      actor: human(body.actor),
      intent: 'update brand kit',
      mutation: { brand: body.brand },
    });
  });

  app.post('/api/v1/projects/:id/brand/extract', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { baseRevision?: string; url?: string };
    if (!body.baseRevision || !body.url) throw new Error('baseRevision and url required');
    const baseRevision = body.baseRevision;
    const url = body.url;
    return tasks.run(
      'brand-extract',
      () => extractBrand(store, id, { baseRevision, url }),
      { retry: taskRetry(request, body) },
    );
  });

  app.post('/api/v1/projects/:id/locks', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      actor?: string;
      kind?: 'human' | 'agent';
      locks?: {
        shots?: string[];
        tracks?: string[];
        elements?: string[];
        covers?: string[];
      };
    };
    if (!body.baseRevision || !body.locks) throw new Error('baseRevision and locks required');
    if (body.kind === 'agent') {
      throw Object.assign(new Error('agents may propose locks but cannot change them'), { statusCode: 403 });
    }
    const manifest = await store.readManifest(id);
    return store.mutate(id, {
      baseRevision: body.baseRevision,
      actor: human(body.actor),
      intent: 'update locks',
      mutation: {
        locks: {
          shots: body.locks.shots ?? manifest.locks.shots,
          tracks: body.locks.tracks ?? manifest.locks.tracks,
          elements: body.locks.elements ?? manifest.locks.elements,
          covers: body.locks.covers ?? manifest.locks.covers,
        },
      },
    });
  });

  app.get('/api/v1/voice/catalog', async () => ({ voices: await listVoiceCatalog() }));

  app.get('/api/v1/voice/runtime', async () => {
    const [voicebox, asr] = await Promise.all([voiceboxStatus(), asrStatus()]);
    return {
      schema: 'openstudio.voice-runtime/1',
      voicebox,
      asr,
      generatedAt: now(),
    };
  });

  app.post('/api/v1/voice/runtime/voicebox/model', async (request, reply) => {
    const body = (request.body ?? {}) as { modelName?: string; consent?: boolean };
    if (!body.modelName?.trim()) {
      throw Object.assign(new Error('modelName is required'), { statusCode: 400 });
    }
    const result = await triggerVoiceboxModelDownload({
      modelName: body.modelName.trim(),
      consent: body.consent === true,
    });
    return reply.code(result.status === 'ready' ? 200 : 202).send(result);
  });

  app.post('/api/v1/voice/runtime/asr/model', async (request, reply) => {
    const body = (request.body ?? {}) as { consent?: boolean };
    if (body.consent !== true) {
      throw Object.assign(
        new Error('Explicit consent is required before downloading the local ASR model.'),
        { statusCode: 409, code: 'ASR_MODEL_CONSENT_REQUIRED' },
      );
    }
    const download = await triggerAsrModelDownload();
    return reply.code(download?.status === 'complete' ? 200 : 202).send({
      status: download?.status ?? 'downloading',
      download,
    });
  });

  app.post('/api/v1/voice/clones', { bodyLimit: 80 * 1024 * 1024 }, async (request, reply) => {
    const body = (request.body ?? {}) as {
      name?: string;
      referenceText?: string;
      filename?: string;
      audioBase64?: string;
      consent?: boolean;
    };
    if (!body.name?.trim() || !body.referenceText?.trim() || !body.filename || !body.audioBase64) {
      throw Object.assign(
        new Error('name, referenceText, filename and audioBase64 are required'),
        { statusCode: 400 },
      );
    }
    const result = await tasks.run('voice-clone', () =>
      createVoiceboxClone({
        name: body.name!,
        referenceText: body.referenceText!,
        filename: body.filename!,
        bytes: decodePayload(body.audioBase64!),
        consent: body.consent === true,
      }),
    );
    return reply.code(201).send(result);
  });

  app.get('/api/v1/voice/providers', async () => ({ providers: await providerStatuses() }));

  app.put('/api/v1/voice/providers/:provider/key', async (request) => {
    const { provider } = request.params as { provider: string };
    const body = (request.body ?? {}) as { key?: string; region?: string };
    const secrets: Record<string, SecretName> = {
      elevenlabs: 'ELEVENLABS_API_KEY',
      inworld: 'INWORLD_API_KEY',
      cartesia: 'CARTESIA_API_KEY',
      doubao: 'DOUBAO_TTS_API_KEY',
      azure: 'AZURE_SPEECH_KEY',
      google: 'GOOGLE_TTS_API_KEY',
      openfilm: 'OPENFILM_ACCOUNT_KEY',
    };
    const name = secrets[provider];
    if (!name) throw Object.assign(new Error('unknown voice provider'), { statusCode: 404 });
    if (body.key === undefined) throw Object.assign(new Error('key is required'), { statusCode: 400 });
    await setSecret(name, body.key);
    if (provider === 'azure' && body.region !== undefined) {
      await setSecret('AZURE_SPEECH_REGION', body.region);
    }
    return { providers: await providerStatuses() };
  });

  app.get('/api/v1/templates', async () => listTemplates());

  app.get('/api/v1/style-packs', async (request) => {
    const query = request.query as {
      q?: string;
      family?: string;
      source?: string;
      tier?: string;
      nativeLook?: string;
      limit?: string;
    };
    return listStylePacks({
      q: query.q,
      family: query.family,
      source: query.source,
      tier: query.tier,
      nativeLook: query.nativeLook,
      limit: query.limit ? Number(query.limit) : undefined,
    });
  });

  app.get('/api/v1/style-packs/storyboard-templates', async () => listStoryboardTemplates());

  app.get('/api/v1/style-packs/storyboard-templates/:id', async (request) => {
    const { id } = request.params as { id: string };
    return getStoryboardTemplate(decodeURIComponent(id));
  });

  app.post('/api/v1/style-packs/recommend', async (request) => {
    const body = (request.body ?? {}) as {
      text?: string;
      aspect?: '9:16' | '16:9' | '1:1';
      limit?: number;
      templateId?: string;
    };
    if (body.aspect && !['9:16', '16:9', '1:1'].includes(body.aspect)) {
      throw Object.assign(new Error('aspect must be 9:16, 16:9 or 1:1'), { statusCode: 400 });
    }
    return recommendStylePacks({
      text: body.text,
      aspect: body.aspect,
      limit: body.limit,
      templateId: body.templateId,
    });
  });

  app.get('/api/v1/style-packs/:id', async (request) => {
    const { id } = request.params as { id: string };
    return getStylePack(decodeURIComponent(id));
  });

  app.post(
    '/api/v1/custom-film/inspect',
    { bodyLimit: 80 * 1024 * 1024 },
    async (request) => {
      const body = (request.body ?? {}) as {
        files?: Array<{ path?: string; base64?: string }>;
        entry?: string;
        root?: string;
      };
      return inspectCanvasImport(body);
    },
  );

  app.get('/api/v1/templates/library', async () => ({ templates: await readTemplateLibrary() }));

  app.post('/api/v1/templates/library/import', async (request) => {
    const body = (request.body ?? {}) as {
      motionDoc?: { filename?: string; content?: string };
    };
    if (!body.motionDoc?.content) {
      throw Object.assign(new Error('motionDoc filename and content required'), { statusCode: 400 });
    }
    return importMotionTemplateLibrary({
      filename: body.motionDoc.filename ?? 'motion.md',
      content: body.motionDoc.content,
    });
  });

  app.delete('/api/v1/templates/library/:id', async (request) => {
    const { id } = request.params as { id: string };
    return removeTemplateLibraryEntry(id);
  });

  app.get('/api/v1/projects/:id/templates/recommendations', async (request) => {
    const { id } = request.params as { id: string };
    const query = request.query as { source?: string; stylePackId?: string };
    const source =
      query.source === 'plan' || query.source === 'timeline'
        ? query.source
        : 'auto';
    return recommendTemplates(store, id, {
      source,
      ...(query.stylePackId ? { stylePackId: query.stylePackId } : {}),
    });
  });

  app.post('/api/v1/projects/:id/templates/auto-fit', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { baseRevision?: string; templateId?: string };
    if (!body.baseRevision) {
      throw Object.assign(new Error('baseRevision required'), { statusCode: 400 });
    }
    return autoFitTemplate(store, id, {
      baseRevision: body.baseRevision,
      ...(body.templateId ? { templateId: body.templateId } : {}),
    });
  });

  app.post('/api/v1/projects/:id/shots/:shotId/native-shot/auto', async (request) => {
    const { id, shotId } = request.params as { id: string; shotId: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      actor?: string;
      kind?: 'human' | 'agent';
      stylePackId?: string;
    };
    if (!body.baseRevision) {
      throw Object.assign(new Error('baseRevision required'), { statusCode: 400 });
    }
    return autoNativeShot(store, id, {
      baseRevision: body.baseRevision,
      shotId,
      actor: body.kind === 'agent' ? agent(body.actor) : human(body.actor),
      stylePackId: body.stylePackId,
    });
  });

  app.post('/api/v1/projects/:id/shots/:shotId/native-shot', async (request) => {
    const { id, shotId } = request.params as { id: string; shotId: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      spec?: unknown;
      actor?: string;
      kind?: 'human' | 'agent';
    };
    if (!body.baseRevision || body.spec === undefined) {
      throw Object.assign(new Error('baseRevision and spec required'), { statusCode: 400 });
    }
    return applyNativeShot(store, id, {
      baseRevision: body.baseRevision,
      shotId,
      spec: body.spec,
      actor: body.kind === 'agent' ? agent(body.actor) : human(body.actor),
    });
  });

  app.post('/api/v1/projects/:id/templates/inspect', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      templateId?: string;
      motionDoc?: { filename?: string; content?: string };
    };
    const templateId = body.templateId?.trim() || 'openmotion:doc';
    return inspectTemplate(store, id, {
      templateId,
      ...(body.motionDoc
        ? {
            document: {
              filename: body.motionDoc.filename ?? 'motion.md',
              content: body.motionDoc.content ?? '',
            },
          }
        : {}),
    });
  });

  app.post('/api/v1/projects/:id/templates/plan', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      templateId?: string;
      baseRevision?: string;
      motionDoc?: { filename?: string; content?: string };
    };
    if (!body.baseRevision) throw Object.assign(new Error('baseRevision required'), { statusCode: 400 });
    return planTemplate(store, id, {
      templateId: body.templateId?.trim() || 'openmotion:doc',
      baseRevision: body.baseRevision,
      ...(body.motionDoc
        ? {
            document: {
              filename: body.motionDoc.filename ?? 'motion.md',
              content: body.motionDoc.content ?? '',
            },
          }
        : {}),
    });
  });

  app.post('/api/v1/projects/:id/templates/prepare', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      templateId?: string;
      baseRevision?: string;
      motionDoc?: { filename?: string; content?: string };
    };
    if (!body.baseRevision) throw Object.assign(new Error('baseRevision required'), { statusCode: 400 });
    return prepareTemplate(store, id, {
      templateId: body.templateId?.trim() || 'openmotion:doc',
      baseRevision: body.baseRevision,
      ...(body.motionDoc
        ? {
            document: {
              filename: body.motionDoc.filename ?? 'motion.md',
              content: body.motionDoc.content ?? '',
            },
          }
        : {}),
    });
  });

  app.get('/api/v1/agent/config', async () => publicAgentConfig());

  app.put('/api/v1/agent/config', async (request) => {
    const body = (request.body ?? {}) as {
      baseUrl?: string;
      model?: string;
      apiKey?: string;
    };
    if (body.baseUrl === undefined && body.model === undefined && body.apiKey === undefined) {
      throw Object.assign(new Error('baseUrl, model or apiKey required'), { statusCode: 400 });
    }
    return updateAgentConfig(body);
  });

  app.get('/api/v1/projects/:id/agent/runs', async (request) => {
    const { id } = request.params as { id: string };
    return { runs: await readAgentRuns(store, id) };
  });

  app.post('/api/v1/projects/:id/agent/storyboard', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      instructions?: string;
      mode?: 'treatment' | 'resegment';
      stylePackId?: string;
      storyboardTemplateId?: string;
    };
    if (!body.baseRevision) throw Object.assign(new Error('baseRevision required'), { statusCode: 400 });
    if (body.mode !== undefined && body.mode !== 'treatment' && body.mode !== 'resegment') {
      throw Object.assign(new Error('mode must be treatment or resegment'), { statusCode: 400 });
    }
    return tasks.run(
      'agent-storyboard',
      () =>
        generateAgentStoryboard(store, id, {
          baseRevision: body.baseRevision!,
          instructions: body.instructions,
          mode: body.mode,
          stylePackId: body.stylePackId,
          storyboardTemplateId: body.storyboardTemplateId,
        }),
      { retry: taskRetry(request, body) },
    );
  });

  app.post('/api/v1/projects/:id/agent/native-shot', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      shotId?: string;
      instructions?: string;
      stylePackId?: string;
    };
    if (!body.baseRevision || !body.shotId) {
      throw Object.assign(new Error('baseRevision and shotId required'), { statusCode: 400 });
    }
    return tasks.run(
      'agent-native-shot',
      () =>
        generateAgentNativeShot(store, id, {
          baseRevision: body.baseRevision!,
          shotId: body.shotId!,
          instructions: body.instructions,
          stylePackId: body.stylePackId,
        }),
      { retry: taskRetry(request, body) },
    );
  });

  app.get('/api/v1/projects/:id/voice/lexicon', async (request) => {
    const { id } = request.params as { id: string };
    const voice = await store.readVoice(id);
    return {
      lexicon: voice.lexicon,
      hash: voice.lexiconHash,
      affectedTakes: voice.takes
        .filter((take) => {
          if (take.voiceTemplateId.startsWith('imported:')) return false;
          return applyPronunciationLexicon(take.text, voice.lexicon).text !== (take.spokenText ?? take.text);
        })
        .map((take) => take.id),
    };
  });

  app.put('/api/v1/projects/:id/voice/lexicon', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      lexicon?: unknown;
      actor?: string;
      kind?: 'human' | 'agent';
    };
    if (!body.baseRevision || body.lexicon === undefined) {
      throw Object.assign(new Error('baseRevision and lexicon required'), { statusCode: 400 });
    }
    const lexicon = normalizePronunciationLexicon(body.lexicon);
    const before = await store.readVoice(id);
    const affectedTakes = before.takes
      .filter((take) => {
        if (take.voiceTemplateId.startsWith('imported:')) return false;
        const spoken = applyPronunciationLexicon(take.text, lexicon).text;
        return spoken !== (take.spokenText ?? take.text);
      })
      .map((take) => take.id);
    const snapshot = await store.setPronunciationLexicon(id, {
      baseRevision: body.baseRevision,
      actor: body.kind === 'agent' ? agent(body.actor) : human(body.actor),
      lexicon,
    });
    return { snapshot, lexicon, hash: snapshot.voice.lexiconHash, affectedTakes };
  });

  app.post('/api/v1/projects/:id/voice/lexicon/preview', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { text?: string; lexicon?: unknown };
    if (body.text === undefined || body.lexicon === undefined) {
      throw Object.assign(new Error('text and lexicon required'), { statusCode: 400 });
    }
    await store.readManifest(id);
    const lexicon = normalizePronunciationLexicon(body.lexicon);
    const applied = applyPronunciationLexicon(body.text, lexicon);
    return {
      original: body.text,
      spokenText: applied.text,
      replacements: applied.replacements,
      hash: pronunciationSpeechHash(lexicon),
    };
  });

  app.post('/api/v1/projects/:id/voice/synthesize', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      text?: string;
      voiceTemplateId?: string;
      actor?: string;
      kind?: 'human' | 'agent';
    };
    if (!body.baseRevision || !body.text || !body.voiceTemplateId) {
      throw Object.assign(new Error('baseRevision, text and voiceTemplateId required'), { statusCode: 400 });
    }
    const baseRevision = body.baseRevision;
    const text = body.text;
    const voiceTemplateId = body.voiceTemplateId;
    return tasks.run(
      'voice-synthesis',
      () =>
        synthesizeVoice(store, id, {
          baseRevision,
          text,
          voiceTemplateId,
          actor: body.kind === 'agent' ? agent(body.actor) : human(body.actor),
        }),
      { retry: taskRetry(request, body) },
    );
  });

  app.post('/api/v1/projects/:id/voice/import', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      text?: string;
      filename?: string;
      audioBase64?: string;
      actor?: string;
    };
    if (!body.baseRevision || !body.text || !body.filename || !body.audioBase64) {
      throw Object.assign(new Error('baseRevision, text, filename and audioBase64 required'), { statusCode: 400 });
    }
    const baseRevision = body.baseRevision;
    const text = body.text;
    const filename = body.filename;
    const audioBase64 = body.audioBase64;
    return tasks.run('voice-import', () =>
      importVoice(store, id, {
        baseRevision,
        text,
        filename,
        bytes: decodePayload(audioBase64),
        actor: human(body.actor),
      }),
    );
  });

  app.post('/api/v1/projects/:id/voice/takes/:takeId/approve', async (request) => {
    const { id, takeId } = request.params as { id: string; takeId: string };
    return store.approveVoiceTake(id, takeId);
  });

  app.post('/api/v1/projects/:id/voice/takes/:takeId/asr', async (request) => {
    const { id, takeId } = request.params as { id: string; takeId: string };
    return tasks.run(
      'voice-asr',
      () => refreshVoiceTakeAsr(store, id, takeId),
      { retry: taskRetry(request, {}) },
    );
  });

  app.post('/api/v1/projects/:id/previews', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { times?: number[] };
    return tasks.run(
      'template-preview',
      () => renderStills(store, id, body.times),
      { retry: taskRetry(request, body) },
    );
  });

  app.post('/api/v1/projects/:id/previews/review', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { actorId?: string; actor?: string; kind?: 'human' | 'agent' };
    if (body.kind === 'agent') {
      throw Object.assign(new Error('preview review is a human gate'), { statusCode: 403 });
    }
    const manifest = await store.readManifest(id);
    const previews = await store.readPreviews(id);
    if (previews.files.length < 3) {
      throw Object.assign(new Error('generate at least three preview stills before reviewing'), { statusCode: 409 });
    }
    const stillHashes = await Promise.all(previews.files.map((file) => hashFile(store.path(id, file))));
    const review = await store.recordPreviewReview(id, {
      reviewed: true,
      actorId: body.actorId?.trim() || body.actor?.trim() || 'owner',
      revision: manifest.currentRevision,
      stillHashes,
      at: now(),
    });
    return { review, snapshot: await store.snapshot(id) };
  });

  app.post('/api/v1/projects/:id/render', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { fps?: number };
    return tasks.run(
      'render-film',
      () => renderFilm(store, id, { fps: body.fps }),
      { retry: taskRetry(request, body) },
    );
  });

  app.get('/api/v1/projects/:id/render', async (request) => {
    const { id } = request.params as { id: string };
    return { render: await store.readRender(id) };
  });

  app.get('/api/v1/projects/:id/covers', async (request) => {
    const { id } = request.params as { id: string };
    return store.readCovers(id);
  });

  app.post('/api/v1/projects/:id/covers', async (request) => {
    const { id } = request.params as { id: string };
    return {
      covers: await tasks.run(
        'cover-generation',
        () => generateCovers(store, id),
        { retry: taskRetry(request, {}) },
      ),
    };
  });

  app.post('/api/v1/projects/:id/covers/:coverId', async (request) => {
    const { id, coverId } = request.params as { id: string; coverId: string };
    const body = (request.body ?? {}) as {
      title?: string;
      subtitle?: string;
      lookId?: string;
      at?: number;
      evidence?: string;
    };
    return tasks.run(
      'cover-generation',
      () => updateCover(store, id, coverId, body),
      { retry: taskRetry(request, body) },
    );
  });

  app.post('/api/v1/projects/:id/covers/select', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      main?: string;
      byPlatform?: Partial<Record<Platform, string>>;
      actorId?: string;
    };
    if (!body.main) throw Object.assign(new Error('main cover id required'), { statusCode: 400 });
    const manifest = await store.readManifest(id);
    const render = await store.readRender(id);
    if (!render?.outputHash) throw Object.assign(new Error('render before selecting a cover'), { statusCode: 409 });
    const covers = await store.readCovers(id);
    const main = covers.variants.find((variant) => variant.id === body.main);
    if (!main) throw Object.assign(new Error('main cover not found'), { statusCode: 404 });
    if (main.projectRevision !== manifest.currentRevision || main.renderHash !== render.outputHash) {
      throw Object.assign(new Error('main cover is stale for the current cut; regenerate it first'), { statusCode: 409 });
    }
    if (!main.checks?.passed) throw Object.assign(new Error('main cover did not pass its checks'), { statusCode: 409 });
    const byPlatform = Object.fromEntries(
      Object.entries(body.byPlatform ?? {})
        .filter((entry): entry is [Platform, string] => platformSchema.safeParse(entry[0]).success && typeof entry[1] === 'string')
        .map(([platform, id]) => [platform, id]),
    );
    for (const id of Object.values(byPlatform)) {
      if (!covers.variants.some((variant) => variant.id === id && variant.checks?.passed)) {
        throw Object.assign(new Error(`cover ${id} did not pass its checks`), { statusCode: 409 });
      }
      const variant = covers.variants.find((item) => item.id === id)!;
      if (variant.projectRevision !== manifest.currentRevision || variant.renderHash !== render.outputHash) {
        throw Object.assign(new Error(`cover ${id} is stale for the current cut; regenerate it first`), { statusCode: 409 });
      }
    }
    const selectionBase = {
      main: body.main,
      byPlatform,
    };
    const selection: CoverSelection = {
      ...selectionBase,
      approvedBy: body.actorId ?? 'owner',
      approvedAt: now(),
      boundRevision: manifest.currentRevision,
      boundRenderHash: render.outputHash,
      boundCoverHash: coverHash(selectionBase as CoverSelection, covers.variants),
    };
    return store.selectCover(id, selection);
  });

  app.post('/api/v1/projects/:id/gates/run-all', async (request) => {
    const { id } = request.params as { id: string };
    return { gates: await runAllGates(store, id) };
  });

  app.post('/api/v1/projects/:id/gates/:gate/run', async (request) => {
    const { id, gate } = request.params as { id: string; gate: string };
    return runGate(store, id, gateIdSchema.parse(gate) as GateId);
  });

  app.post('/api/v1/projects/:id/gates/:gate/signoff', async (request) => {
    const { id, gate } = request.params as { id: string; gate: string };
    gateIdSchema.parse(gate);
    const body = (request.body ?? {}) as { statement?: string; actorId?: string; gateRunId?: string };
    if (!body.statement) throw Object.assign(new Error('statement required'), { statusCode: 400 });
    return recordOwnerSignoff(store, id, {
      statement: body.statement,
      actorId: body.actorId,
      gateRunId: body.gateRunId ?? uid(),
    });
  });

  app.post('/api/v1/projects/:id/candidates', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      baseRevision?: string;
      shotIds?: string[];
      script?: string;
      timeline?: Timeline;
    };
    if (!body.baseRevision) throw Object.assign(new Error('baseRevision required'), { statusCode: 400 });
    return store.createCandidate(id, {
      baseRevision: body.baseRevision,
      shotIds: body.shotIds,
      script: body.script,
      timeline: body.timeline,
    });
  });

  app.post('/api/v1/projects/:id/candidates/:candidateId/accept', async (request) => {
    const { id, candidateId } = request.params as { id: string; candidateId: string };
    const candidate = (await store.readCandidates(id)).find((item) => item.id === candidateId);
    if (!candidate) throw Object.assign(new Error('candidate not found'), { statusCode: 404 });
    await assertReferenceCandidateApproved(store, id, candidate);
    return store.acceptCandidate(id, candidateId);
  });

  app.post('/api/v1/projects/:id/candidates/:candidateId/reject', async (request) => {
    const { id, candidateId } = request.params as { id: string; candidateId: string };
    return store.rejectCandidate(id, candidateId);
  });

  app.post('/api/v1/projects/:id/content/predict', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      rubricVersion?: string;
      confidence?: string;
      prediction?: Record<string, unknown>;
    };
    if (!body.rubricVersion || !body.confidence || !body.prediction) {
      throw Object.assign(new Error('rubricVersion, confidence and prediction required'), { statusCode: 400 });
    }
    return createPrediction(store, id, {
      rubricVersion: body.rubricVersion,
      confidence: body.confidence,
      prediction: body.prediction,
    });
  });

  app.post('/api/v1/projects/:id/content/publish', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { platform?: string; url?: string; publishedAt?: string };
    if (!body.platform || !body.url) throw Object.assign(new Error('platform and url required'), { statusCode: 400 });
    const result = await recordPublish(store, id, {
      platform: body.platform,
      url: body.url,
      publishedAt: body.publishedAt ?? now(),
    });
    store.emitEvent(id, 'content.published', { platform: body.platform, url: body.url });
    return result;
  });

  app.post('/api/v1/projects/:id/content/retro', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { retro?: Record<string, unknown> };
    if (!body.retro) throw Object.assign(new Error('retro required'), { statusCode: 400 });
    const result = await appendRetro(store, id, body.retro);
    store.emitEvent(id, 'content.retro', { predictionId: result.id });
    return result;
  });

  app.post('/api/v1/projects/:id/publish/package', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { platforms?: string[] };
    const platforms = (body.platforms ?? [])
      .map((platform) => platformSchema.safeParse(platform))
      .filter((result): result is { success: true; data: Platform } => result.success)
      .map((result) => result.data);
    return createPublishPackage(store, id, { platforms });
  });

  app.get('/api/v1/projects/:id/publish/package', async (request) => {
    const { id } = request.params as { id: string };
    return { package: await readPublishPackage(store, id) };
  });

  app.get('/api/v1/projects/:id/preflight', async (request) => {
    const { id } = request.params as { id: string };
    return buildPreflight(store, id);
  });

  app.get('/api/v1/projects/:id/platform-matrix', async (request) => {
    const { id } = request.params as { id: string };
    return buildPlatformMatrix(store, id);
  });

  app.get('/api/v1/projects/:id/platform-matrix/package', async (request) => {
    const { id } = request.params as { id: string };
    return { package: await readLatestFamilyPackage(store, id) };
  });

  app.post('/api/v1/projects/:id/platform-matrix/package', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { platforms?: Platform[] };
    return createFamilyPublishPackage(store, id, {
      platforms: Array.isArray(body.platforms)
        ? body.platforms.filter((platform): platform is Platform =>
            ['douyin', 'bilibili', 'channels', 'xiaohongshu', 'x', 'youtube'].includes(platform),
          )
        : undefined,
    });
  });

  app.get('/api/v1/projects/:id/export/video', async (request, reply) => {
    const { id } = request.params as { id: string };
    const render = await store.readRender(id);
    if (!render?.output) throw Object.assign(new Error('no render'), { statusCode: 404 });
    return sendFile(store.path(id, render.output), reply, request);
  });

  app.get('/api/v1/projects/:id/diagnosis', async (request) => {
    const { id } = request.params as { id: string };
    return readDiagnosis(store, id);
  });

  app.post(
    '/api/v1/projects/:id/diagnosis/import',
    { bodyLimit: 512 * 1024 * 1024 },
    async (request) => {
      const { id } = request.params as { id: string };
      const query = request.query as { force?: string };
      const filename = decodeURIComponent(
        String(request.headers['x-openstudio-filename'] ?? 'short-film.mp4'),
      );
      const bytes = request.body as Buffer;
      if (!Buffer.isBuffer(bytes) || !bytes.length) {
        throw Object.assign(new Error('short-film upload is empty'), { statusCode: 400 });
      }
      return importDiagnosis(store, id, {
        filename,
        bytes,
        force: query.force === '1',
      });
    },
  );

  app.post('/api/v1/projects/:id/diagnosis/analyze', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      threshold?: number;
      minShotSeconds?: number;
      force?: boolean;
      useAgent?: boolean;
      formats?: Array<'pdf' | 'pptx' | 'mp3'>;
    };
    const formats = body.formats?.length ? body.formats : undefined;
    if (formats && formats.some((format) => !['pdf', 'pptx', 'mp3'].includes(format))) {
      throw Object.assign(new Error('formats must contain pdf, pptx or mp3'), { statusCode: 400 });
    }
    return tasks.run(
      'short-film-diagnosis',
      () =>
        analyzeDiagnosis(store, id, {
          threshold: body.threshold,
          minShotSeconds: body.minShotSeconds,
          force: body.force,
          useAgent: body.useAgent,
          formats,
        }),
      { retry: taskRetry(request, body) },
    );
  });

  app.post('/api/v1/projects/:id/diagnosis/exports', async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      formats?: Array<'pdf' | 'pptx' | 'mp3'>;
    };
    const formats: Array<'pdf' | 'pptx' | 'mp3'> = body.formats?.length
      ? body.formats
      : ['pdf', 'pptx', 'mp3'];
    if (formats.some((format) => !['pdf', 'pptx', 'mp3'].includes(format))) {
      throw Object.assign(new Error('formats must contain pdf, pptx or mp3'), { statusCode: 400 });
    }
    return tasks.run(
      'diagnosis-exports',
      async () => {
        const state = await readDiagnosis(store, id);
        if (!state.report) {
          throw Object.assign(new Error('run diagnosis analysis first'), { statusCode: 409 });
        }
        const exports = await generateDiagnosisExports(store, id, state.report, formats);
        const report = { ...state.report, exports };
        await writeJson(store.path(id, 'diagnosis', 'report.json'), report);
        store.emitEvent(id, 'diagnosis.updated', {
          action: 'exported',
          sourceSha256: report.sourceSha256,
          exports: exports.status,
        });
        return readDiagnosis(store, id);
      },
      { retry: taskRetry(request, body) },
    );
  });

  app.get('/api/v1/projects/:id/preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const timeline = await store.readTimeline(id);
    if (timeline.custom) {
      let html = await fs.readFile(store.path(id, timeline.custom.entry), 'utf8');
      for (const relative of Object.keys(timeline.custom.assetHashes)) {
        if (!/\.(png|jpe?g|webp|gif|svg)$/i.test(relative)) continue;
        const file = store.path(id, relative);
        if (!(await fs.stat(file).catch(() => null))) continue;
        const mime = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
        const dataUrl = `data:${mime};base64,${(await fs.readFile(file)).toString('base64')}`;
        html = html.split(relative).join(dataUrl);
      }
      if (!html.includes('__OPENSTUDIO_PREVIEW_BRIDGE__')) {
        const fallbackFps = Math.max(1, Number(timeline.fps) || 30);
        html = html.replace(
          '</body>',
          `<script>
(() => {
  if (window.__OPENSTUDIO_PREVIEW_BRIDGE__ || window.__OPENSTUDIO_RENDER__) return;
  const params = new URLSearchParams(location.search);
  const previewId = params.get('preview_id');
  if (!previewId) return;
  const fps = Math.max(1, Number(params.get('fps')) || ${fallbackFps});
  let currentTime = Number(params.get('t') || 0);
  let playing = params.get('paused') !== '1';
  let last = performance.now();
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const film = () => window.film;
  const duration = () => Math.max(0, Number(film()?.duration || window.DEMO?.duration || window.END) || 0);
  const draw = (value) => {
    currentTime = clamp(Number(value) || 0, 0, Math.max(0, duration() - .0001));
    if (film() && typeof film().frame === 'function') film().frame(currentTime);
    else if (typeof window.renderAt === 'function') window.renderAt(currentTime);
    else if (typeof window.seek === 'function') window.seek(currentTime);
  };
  const send = () => {
    parent.postMessage({
      channel: 'openstudio-preview',
      id: previewId,
      type: 'state',
      currentTime,
      duration: duration(),
      playing,
      fps,
    }, '*');
  };
  const play = () => {
    if (currentTime >= duration() - .001) currentTime = 0;
    playing = true;
    last = performance.now();
    send();
  };
  const pause = () => {
    playing = false;
    send();
  };
  const seek = (value) => {
    playing = false;
    draw(value);
    send();
  };
  window.addEventListener('message', (event) => {
    if (event.source !== parent) return;
    const message = event.data;
    if (!message || message.channel !== 'openstudio-preview' || message.id !== previewId) return;
    if (message.action === 'play') play();
    else if (message.action === 'pause') pause();
    else if (message.action === 'seek') seek(message.time);
    else if (message.action === 'step') seek(currentTime + (Number(message.delta) || 0) / fps);
  });
  window.__openstudioPreview = {
    play,
    pause,
    seek,
    state: () => ({ currentTime, duration: duration(), playing, fps }),
  };
  window.__OPENSTUDIO_PREVIEW_BRIDGE__ = true;
  draw(currentTime);
  send();
  const loop = (now) => {
    if (!playing) {
      last = now;
      requestAnimationFrame(loop);
      return;
    }
    const next = currentTime + (now - last) / 1000;
    last = now;
    if (next >= duration()) {
      currentTime = Math.max(0, duration() - .0001);
      playing = false;
      draw(currentTime);
      send();
      requestAnimationFrame(loop);
      return;
    }
    currentTime = next;
    draw(currentTime);
    send();
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
})();
</script></body>`,
        );
      }
      html = fitFilmPreviewHtml(html);
      reply.header('content-type', MIME['.html']!);
      return reply.send(html);
    }
    reply.header('content-Type', MIME['.html']!);
    return reply.send(fitFilmPreviewHtml(filmHtml(timeline)));
  });

  app.get('/api/v1/projects/:id/media/*', async (request, reply) => {
    const { id } = request.params as { id: string; '*': string };
    const rel = (request.params as { '*': string })['*'];
    const file = join(store.projectDir(id), rel);
    if (!inside(store.projectDir(id), file)) throw Object.assign(new Error('path escapes project'), { statusCode: 403 });
    return sendFile(file, reply, request);
  });

  return app;
}

async function sendFile(path: string, reply: FastifyReply, request?: FastifyRequest) {
  const stat = await fs.stat(path).catch(() => null);
  if (!stat?.isFile()) return reply.code(404).send({ error: 'file not found' });
  const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
  const query = (request?.query ?? {}) as { download?: string };
  if (query.download === '1') {
    const filename = basename(path).replace(/["\\\r\n]/g, '');
    reply.header('content-disposition', `attachment; filename="${filename}"`);
  }
  const range = request?.headers.range;
  if (range && (type.startsWith('video/') || type.startsWith('audio/'))) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Number(match[2]) : stat.size - 1;
      if (start <= end && start < stat.size) {
        reply.code(206);
        reply.header('content-range', `bytes ${start}-${Math.min(end, stat.size - 1)}/${stat.size}`);
        reply.header('accept-ranges', 'bytes');
        reply.header('content-length', String(Math.min(end, stat.size - 1) - start + 1));
        reply.header('content-type', type);
        const stream = (await import('node:fs')).createReadStream(path, { start, end: Math.min(end, stat.size - 1) });
        return reply.send(stream);
      }
    }
  }
  if (type.startsWith('video/') || type.startsWith('audio/')) {
    reply.header('accept-ranges', 'bytes');
  }
  reply.header('content-length', String(stat.size));
  reply.header('content-type', type);
  return reply.send((await import('node:fs')).createReadStream(path));
}
