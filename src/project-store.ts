import { promises as fs } from 'node:fs';
import { EventEmitter } from 'node:events';
import { dirname, join, resolve } from 'node:path';
import {
  type Candidate,
  type ContentPrediction,
  type CoverSelection,
  type CoverVariant,
  type GateRun,
  type OperationReceipt,
  type PreviewReview,
  type ProjectManifest,
  type ProjectSnapshot,
  type PronunciationLexicon,
  type RenderResult,
  type Signoff,
  type Stage,
  type Timeline,
  type VoiceTake,
  type VoiceTemplate,
  candidateSchema,
  coverSelectionSchema,
  coverVariantSchema,
  gateRunSchema,
  projectManifestSchema,
  renderResultSchema,
  signoffSchema,
  timelineSchema,
  voiceTakeSchema,
} from './contract.js';
import { PROJECT_SCHEMA } from './contract.js';
import { filmHtml, normalizeScript, retimeTimeline, timelineFromScript, validateTimeline } from './film.js';
import {
  applyPronunciationLexicon,
  EMPTY_PRONUNCIATION_LEXICON,
  normalizePronunciationLexicon,
  pronunciationSpeechHash,
} from './pronunciation.js';
import {
  referenceAnalysisSchema,
  referenceFidelityReportSchema,
  referenceFidelitySignoffSchema,
  replicaPlanSchema,
  referenceSourceSchema,
  type ReferenceState,
} from './reference/contract.js';
import { referenceStructureReportSchema } from './reference/structure.js';
import { recoverProjectTransactions, writeProjectTransaction } from './project-transaction.js';
import {
  copyTree,
  ensureDir,
  exists,
  inside,
  now,
  readJson,
  readJsonOrNull,
  readText,
  run,
  sha256,
  uid,
  writeJson,
} from './util.js';

export type ProjectSummary = {
  id: string;
  title: string;
  stage: Stage;
  updatedAt: string;
  path: string;
};

type ProjectIndex = {
  projects: ProjectSummary[];
};

type Mutation = {
  title?: string;
  stage?: Stage;
  script?: string;
  timeline?: Timeline;
  brand?: Record<string, unknown>;
  voice?: {
    selectedVoiceId?: string | null;
    takes?: VoiceTake[];
    lexicon?: PronunciationLexicon;
  };
  locks?: ProjectManifest['locks'];
  frozen?: Partial<ProjectManifest['frozen']>;
};

type UndoState = {
  title: string;
  stage: Stage;
  locks: ProjectManifest['locks'];
  frozen: ProjectManifest['frozen'];
  script: string;
  timeline: Timeline;
  brand: Record<string, unknown>;
  voice: {
    takes: VoiceTake[];
    selectedVoiceId: string | null;
    lexicon: PronunciationLexicon;
  };
};

const DEFAULT_SCRIPT = `这是 OpenStudio 的第一条口播。

把脚本放进来，Agent 会先拆结构，再用实测配音时间重排分镜。

模板先选，代码只兜底。封面不是附属品，而是终渲后的独立生产节点。

所有签位、证据和版本都留在这一个工程容器里。`;

const DEFAULT_BRAND = (title: string) => ({
  schema: 'openstudio.brand/1',
  status: 'draft',
  name: title,
  handle: '',
  logo: '',
  colors: {
    accent: '#ff7a45',
    background: '#0b0d12',
    foreground: '#f6f2ea',
  },
  fonts: {
    title: 'PingFang SC',
    body: 'PingFang SC',
  },
  safe: { top: 0.06, bottom: 0.14, left: 0.06, right: 0.06 },
  rights: { source: 'manual', confirmed: false },
  updatedAt: now(),
});

export class ProjectStore {
  readonly root: string;
  readonly events = new EventEmitter();
  private recoveryDone = false;

  constructor(root = process.env.OPENSTUDIO_DATA_DIR ?? join(process.env.HOME ?? process.cwd(), '.openstudio', 'projects')) {
    this.root = resolve(root);
  }

  private indexFile() {
    return join(this.root, 'index.json');
  }

  async init() {
    await ensureDir(this.root);
    if (!(await exists(this.indexFile()))) await writeJson(this.indexFile(), { projects: [] });
    if (this.recoveryDone) return;
    const entries = await fs.readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
      await recoverProjectTransactions(join(this.root, entry.name));
    }
    this.recoveryDone = true;
  }

  async list(): Promise<ProjectSummary[]> {
    await this.init();
    const index = await readJson<ProjectIndex>(this.indexFile(), { projects: [] });
    return index.projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  projectDir(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('invalid project id');
    const dir = join(this.root, id);
    if (!inside(this.root, dir)) throw new Error('invalid project path');
    return dir;
  }

  path(id: string, ...parts: string[]) {
    return join(this.projectDir(id), ...parts);
  }

  emitEvent(projectId: string, type: string, payload: Record<string, unknown> = {}) {
    this.events.emit('studio', {
      type,
      projectId,
      at: now(),
      ...payload,
    });
  }

  private async touchIndex(manifest: ProjectManifest) {
    await this.init();
    const index = await readJson<ProjectIndex>(this.indexFile(), { projects: [] });
    const summary: ProjectSummary = {
      id: manifest.id,
      title: manifest.title,
      stage: manifest.stage,
      updatedAt: manifest.updatedAt,
      path: this.projectDir(manifest.id),
    };
    const projects = index.projects.filter((p) => p.id !== manifest.id);
    projects.push(summary);
    await writeJson(this.indexFile(), { projects });
  }

  async create(input: {
    title?: string;
    script?: string;
    actor?: { kind: 'human' | 'agent'; id: string };
    format?: { aspect?: '9:16' | '16:9' | '1:1'; width?: number; height?: number; fps?: number };
    lineage?: ProjectManifest['lineage'];
  }) {
    await this.init();
    const id = uid();
    const dir = this.projectDir(id);
    await ensureDir(dir);
    const title = (input.title ?? '未命名口播').trim().slice(0, 120) || '未命名口播';
    const script = normalizeScript(input.script ?? DEFAULT_SCRIPT);
    const aspect = input.format?.aspect ?? '9:16';
    const width = input.format?.width ?? (aspect === '16:9' ? 1920 : aspect === '1:1' ? 1080 : 1080);
    const height = input.format?.height ?? (aspect === '16:9' ? 1080 : aspect === '1:1' ? 1080 : 1920);
    const fps = input.format?.fps ?? 30;
    const timeline = timelineFromScript(title, script, { aspect, width, height, fps });
    const at = now();
    const manifest: ProjectManifest = {
      schema: PROJECT_SCHEMA,
      id,
      title,
      stage: 'script',
      format: { aspect, width, height, fps, language: 'zh' },
      currentRevision: 'pending',
      locks: { shots: [], tracks: [], elements: [], covers: [] },
      frozen: {},
      ...(input.lineage ? { lineage: input.lineage } : {}),
      createdAt: at,
      updatedAt: at,
    };

    for (const folder of [
      'script',
      'brand',
      'covers',
      'assets',
      'pages',
      'voice',
      'reference',
      'exports',
      '.studio/ops',
      '.studio/candidates',
      '.studio/gates',
      '.studio/previews',
      '.studio/render',
      '.content/predictions',
    ]) {
      await ensureDir(join(dir, folder));
    }

    const brand = DEFAULT_BRAND(title);
    await fs.writeFile(join(dir, 'script', 'script.md'), `${script}\n`, { mode: 0o600 });
    await writeJson(join(dir, 'brand', 'brand.json'), brand);
    await writeJson(join(dir, 'voice', 'takes.json'), []);
    await writeJson(join(dir, 'voice', 'selection.json'), { voiceTemplateId: null });
    await writeJson(join(dir, 'voice', 'lexicon.json'), EMPTY_PRONUNCIATION_LEXICON);
    await writeJson(join(dir, 'covers', 'variants.json'), []);
    await writeJson(join(dir, 'covers', 'selection.json'), null);
    await writeJson(join(dir, '.studio', 'signoffs.json'), []);
    await writeJson(join(dir, '.studio', 'candidates', 'index.json'), []);
    await writeJson(join(dir, '.studio', 'gates', 'index.json'), []);
    await fs.writeFile(
      join(dir, '.content', 'rubric_notes.md'),
      `# Rubric · opinion video v0 (cold-start)

composite = (ER + HP + QL + NA + AB + SR + SAT) / 7 × 2.0

Each dimension is an integer from 0 to 5.

- ER — emotional resonance
- HP — hook potential
- QL — quotable lines
- NA — narrativity
- AB — audience breadth
- SR — social resonance
- SAT — satire depth

This equal-weight formula is a temporary cold-start prior. After five published samples with T+3 retrospective data, propose a rubric bump using observed performance.
`,
      { mode: 0o600 },
    );
    await fs.writeFile(
      join(dir, '.content', 'audience.md'),
      '# Audience\n\nNot derived yet. Add retrospective comments or benchmark seeds before building a persona.\n',
      { mode: 0o600 },
    );
    await fs.writeFile(
      join(dir, '.content', 'benchmark.md'),
      '# Benchmark\n\nNo benchmark account has been imported yet.\n',
      { mode: 0o600 },
    );
    await fs.writeFile(
      join(dir, '.content', 'candidates.md'),
      '# Candidates\n\nNo candidate topics yet.\n',
      { mode: 0o600 },
    );
    await writeJson(join(dir, '.content', '.cheat-state.json'), {
      schemaVersion: 1,
      mode: 'cold-start',
      rubricVersion: 'v0',
      calibrationSamples: 0,
      retroWindowDays: 3,
      createdAt: now(),
    });

    const revision = await this.computeRevision(dir, { ...manifest, currentRevision: '' }, { script, timeline, brand });
    manifest.currentRevision = revision;
    await writeJson(join(dir, 'storyboard.json'), {
      ...timeline,
      bindings: timeline.shots.map((shot) => ({ shotId: shot.id, adapter: 'native' })),
    });
    await fs.writeFile(join(dir, 'film.html'), filmHtml(timeline), { mode: 0o600 });
    await writeJson(join(dir, 'production.json'), manifest);

    await this.appendOperation(dir, {
      id: uid(),
      actor: input.actor ?? { kind: 'human', id: 'owner' },
      baseRevision: 'none',
      revision,
      intent: 'create project',
      changed: ['production.json', 'script/script.md', 'storyboard.json', 'film.html', 'brand/brand.json'],
      at,
    });
    await this.initHistory(dir);
    await this.commitHistory(dir, 'Create project', revision);
    await this.touchIndex(manifest);
    this.emitEvent(id, 'project.changed', { revision });
    return this.snapshot(id);
  }

  async createFormatVariant(
    id: string,
    input: {
      baseRevision: string;
      aspect: '9:16' | '16:9' | '1:1';
      title?: string;
      actor?: { kind: 'human' | 'agent'; id: string };
    },
  ) {
    const source = await this.readManifest(id);
    if (source.currentRevision !== input.baseRevision) {
      throw Object.assign(new Error('revision conflict'), {
        statusCode: 409,
        currentRevision: source.currentRevision,
      });
    }
    if (source.format.aspect === input.aspect) {
      throw Object.assign(new Error(`project is already ${input.aspect}`), { statusCode: 409 });
    }
    const sourceTimeline = await this.readTimeline(id);
    if (sourceTimeline.custom) {
      throw Object.assign(new Error('custom film projects cannot be reflowed automatically'), {
        statusCode: 409,
      });
    }
    const script = await this.readScript(id);
    const title = (
      input.title?.trim() || `${source.title} · ${input.aspect}`
    ).slice(0, 120);
    const created = await this.create({
      title,
      script,
      format: { aspect: input.aspect, fps: source.format.fps },
      actor: input.actor,
      lineage: {
        rootProjectId: source.lineage?.rootProjectId ?? source.id,
        sourceProjectId: source.id,
        aspect: input.aspect,
      },
    });
    const target = this.projectDir(created.manifest.id);
    await copyTree(this.path(id, 'brand'), join(target, 'brand'));
    await copyTree(this.path(id, 'voice'), join(target, 'voice'));
    await copyTree(this.path(id, 'assets'), join(target, 'assets'));
    await copyTree(this.path(id, 'pages'), join(target, 'pages'));
    const targetTimeline: Timeline = {
      ...structuredClone(sourceTimeline),
      width: created.timeline.width,
      height: created.timeline.height,
      fps: source.format.fps,
      title,
      shots: sourceTimeline.shots.map((shot) => {
        const { reference: _reference, ...rest } = shot;
        return rest;
      }),
    };
    const project = await this.mutate(created.manifest.id, {
      baseRevision: created.manifest.currentRevision,
      actor: input.actor ?? { kind: 'human', id: 'owner' },
      intent: `create ${input.aspect} format variant`,
      mutation: { timeline: targetTimeline },
    });
    return {
      project,
      sourceProjectId: id,
      sourceRevision: source.currentRevision,
    };
  }

  async readManifest(id: string): Promise<ProjectManifest> {
    const value = await readJsonOrNull<unknown>(this.path(id, 'production.json'));
    if (!value) throw Object.assign(new Error('project not found'), { statusCode: 404 });
    return projectManifestSchema.parse(value);
  }

  async freezeScript(
    id: string,
    options: {
      baseRevision: string;
      actor: { kind: 'human' | 'agent'; id: string };
    },
  ) {
    const dir = this.projectDir(id);
    const manifest = await this.readManifest(id);
    if (manifest.currentRevision !== options.baseRevision) {
      throw Object.assign(new Error('revision conflict'), {
        statusCode: 409,
        currentRevision: manifest.currentRevision,
      });
    }
    const script = await this.readScript(id);
    if (!script.trim()) throw Object.assign(new Error('script is empty'), { statusCode: 409 });
    const nextManifest: ProjectManifest = {
      ...manifest,
      stage: manifest.stage === 'script' ? 'storyboard' : manifest.stage,
      frozen: {
        ...manifest.frozen,
        scriptHash: sha256(script),
        titleHash: sha256(`title\0${manifest.title}`),
      },
      updatedAt: now(),
    };
    await writeJson(join(dir, 'production.json'), nextManifest);
    await this.touchIndex(nextManifest);
    this.emitEvent(id, 'project.changed', {
      revision: nextManifest.currentRevision,
      intent: 'freeze script',
      actor: options.actor,
      metadataOnly: true,
    });
    return this.snapshot(id);
  }

  async installCustomFilm(
    id: string,
    input: {
      baseRevision: string;
      html: string;
      timeline: Timeline;
      files?: Array<{ path: string; bytes: Uint8Array }>;
      driver?: string;
      actor?: { kind: 'human' | 'agent'; id: string };
    },
  ) {
    const dir = this.projectDir(id);
    const manifest = await this.readManifest(id);
    if (manifest.currentRevision !== input.baseRevision) {
      throw Object.assign(new Error('revision conflict'), {
        statusCode: 409,
        currentRevision: manifest.currentRevision,
      });
    }
    if (!input.html.trim()) {
      throw Object.assign(new Error('custom film html is empty'), { statusCode: 400 });
    }
    const script = await this.readScript(id);
    const brand = await this.readBrand(id);
    const beforeTimeline = await this.readTimeline(id);
    const beforeVoice = await this.readVoice(id);
    const beforeState: UndoState = {
      title: manifest.title,
      stage: manifest.stage,
      locks: manifest.locks,
      frozen: manifest.frozen,
      script,
      timeline: structuredClone(beforeTimeline),
      brand: structuredClone(brand),
      voice: beforeVoice,
    };
    const assetHashes: Record<string, string> = {};
    const changed: string[] = ['film.html', 'storyboard.json', 'production.json'];
    for (const file of input.files ?? []) {
      const relative = file.path.replace(/^\/+/, '');
      if (!relative || relative.split('/').some((part) => part === '..' || part === '')) {
        throw Object.assign(new Error(`invalid custom film asset path: ${file.path}`), { statusCode: 400 });
      }
      const target = this.path(id, relative);
      if (!inside(dir, target)) {
        throw Object.assign(new Error(`custom film asset escapes project: ${file.path}`), { statusCode: 400 });
      }
      await ensureDir(dirname(target));
      await fs.writeFile(target, file.bytes, { mode: 0o600 });
      assetHashes[relative] = sha256(file.bytes);
      changed.push(relative);
    }
    const aspect: ProjectManifest['format']['aspect'] =
      input.timeline.width > input.timeline.height
        ? '16:9'
        : input.timeline.width === input.timeline.height
          ? '1:1'
          : '9:16';
    const timeline = validateTimeline({
      ...input.timeline,
      title: input.timeline.title || manifest.title,
      custom: {
        adapter: 'html',
        entry: 'film.html',
        driver:
          input.driver?.trim() ||
          (/window\.renderAt\b/.test(input.html)
            ? 'canvas-renderAt'
            : /window\.seek\b/.test(input.html)
              ? 'canvas-seek'
              : /window\.film\b/.test(input.html)
                ? 'film-frame'
                : 'custom-html'),
        htmlHash: sha256(input.html),
        assetHashes,
      },
    });
    await fs.writeFile(this.path(id, 'film.html'), input.html, { mode: 0o600 });
    await writeJson(this.path(id, 'storyboard.json'), {
      ...timeline,
      bindings: timeline.shots.map((shot) => ({ shotId: shot.id, adapter: 'html' })),
    });
    const nextManifest: ProjectManifest = {
      ...manifest,
      title: timeline.title || manifest.title,
      format: {
        aspect,
        width: timeline.width,
        height: timeline.height,
        fps: timeline.fps,
        language: 'zh',
      },
      updatedAt: now(),
      currentRevision: 'pending',
    };
    const revision = await this.computeRevision(dir, nextManifest, { script, timeline, brand });
    nextManifest.currentRevision = revision;
    await writeJson(this.path(id, 'production.json'), nextManifest);
    const operationId = uid();
    await this.appendOperation(dir, {
      id: operationId,
      actor: input.actor ?? { kind: 'human', id: 'owner' },
      baseRevision: manifest.currentRevision,
      revision,
      intent: `install custom film · ${input.driver ?? 'html'}`,
      changed: [...new Set(changed)],
      at: nextManifest.updatedAt,
    });
    await writeJson(this.path(id, '.studio', 'undo', `${operationId}.json`), beforeState);
    await this.commitHistory(dir, 'Install custom film', revision);
    await this.touchIndex(nextManifest);
    this.emitEvent(id, 'project.changed', {
      revision,
      intent: 'install custom film',
      driver: input.driver ?? 'html',
    });
    return this.snapshot(id);
  }

  async readScript(id: string) {
    return normalizeScript(await readText(this.path(id, 'script', 'script.md')));
  }

  async readBrand(id: string) {
    return readJson<Record<string, unknown>>(this.path(id, 'brand', 'brand.json'), {});
  }

  async readTimeline(id: string): Promise<Timeline> {
    const value = await readJsonOrNull<unknown>(this.path(id, 'storyboard.json'));
    if (!value) throw Object.assign(new Error('storyboard not found'), { statusCode: 404 });
    return timelineSchema.parse(value);
  }

  async readCovers(id: string) {
    const variants = await readJsonOrNull<unknown[]>(this.path(id, 'covers', 'variants.json'));
    const selection = await readJsonOrNull<unknown>(this.path(id, 'covers', 'selection.json'));
    return {
      variants: Array.isArray(variants) ? variants.map((value) => coverVariantSchema.parse(value)) : [],
      selection: selection ? coverSelectionSchema.parse(selection) : null,
    };
  }

  async readGates(id: string) {
    const index = await readJson<{ ids?: string[] }>(this.path(id, '.studio', 'gates', 'index.json'), { ids: [] });
    const runs: GateRun[] = [];
    for (const gateId of index.ids ?? []) {
      const value = await readJsonOrNull<unknown>(this.path(id, '.studio', 'gates', `${gateId}.json`));
      if (value) runs.push(gateRunSchema.parse(value));
    }
    return runs;
  }

  async readSignoffs(id: string) {
    const values = await readJson<unknown[]>(this.path(id, '.studio', 'signoffs.json'), []);
    return values.map((value) => signoffSchema.parse(value));
  }

  async readRender(id: string) {
    const value = await readJsonOrNull<unknown>(this.path(id, '.studio', 'render', 'latest.json'));
    return value ? renderResultSchema.parse(value) : null;
  }

  async readCandidates(id: string) {
    const values = await readJson<unknown[]>(this.path(id, '.studio', 'candidates', 'index.json'), []);
    return values.map((value) => candidateSchema.parse(value));
  }

  async readOperations(id: string, limit = 30): Promise<OperationReceipt[]> {
    const body = await readText(this.path(id, '.studio', 'ops', 'ops.jsonl')).catch(() => '');
    const rows: OperationReceipt[] = [];
    for (const line of body.split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as OperationReceipt);
      } catch {
        // A partly written receipt is not a valid historical record.
      }
    }
    return rows.slice(-limit).reverse();
  }

  async readPreviews(id: string) {
    const dir = this.path(id, '.studio', 'previews');
    const files = (await fs.readdir(dir).catch(() => []))
      .filter((file) => file.endsWith('.png'))
      .sort()
      .map((file) => `.studio/previews/${file}`);
    const review = await readJsonOrNull<PreviewReview>(this.path(id, '.studio', 'previews', 'review.json'));
    return { files, review };
  }

  async readReference(id: string): Promise<ReferenceState> {
    const sourceValue = await readJsonOrNull<unknown>(this.path(id, 'reference', 'source.json'));
    const analysisValue = await readJsonOrNull<unknown>(this.path(id, 'reference', 'reference.json'));
    const planValue = await readJsonOrNull<unknown>(this.path(id, 'reference', 'replica-plan.json'));
    const fidelityValue = await readJsonOrNull<unknown>(this.path(id, 'reference', 'fidelity', 'latest.json'));
    const signoffValue = await readJsonOrNull<unknown>(this.path(id, 'reference', 'fidelity', 'signoff.json'));
    const structureValue = await readJsonOrNull<unknown>(
      this.path(id, 'reference', 'structure-report.json'),
    );
    return {
      source: sourceValue ? referenceSourceSchema.parse(sourceValue) : null,
      analysis: analysisValue ? referenceAnalysisSchema.parse(analysisValue) : null,
      plan: planValue ? replicaPlanSchema.parse(planValue) : null,
      structure: structureValue ? referenceStructureReportSchema.parse(structureValue) : null,
      fidelity: {
        report: fidelityValue ? referenceFidelityReportSchema.parse(fidelityValue) : null,
        signoff: signoffValue ? referenceFidelitySignoffSchema.parse(signoffValue) : null,
      },
    };
  }

  async clearPreviewReview(id: string) {
    await writeJson(this.path(id, '.studio', 'previews', 'review.json'), null);
  }

  async recordPreviewReview(id: string, review: PreviewReview) {
    await writeJson(this.path(id, '.studio', 'previews', 'review.json'), review);
    this.emitEvent(id, 'preview.reviewed', { revision: review.revision, stills: review.stillHashes.length });
    return review;
  }

  async readVoice(id: string) {
    const takes = await readJson<unknown[]>(this.path(id, 'voice', 'takes.json'), []);
    const selection = await readJson<{ voiceTemplateId?: string | null }>(this.path(id, 'voice', 'selection.json'), {
      voiceTemplateId: null,
    });
    const lexicon = normalizePronunciationLexicon(
      await readJson<unknown>(this.path(id, 'voice', 'lexicon.json'), EMPTY_PRONUNCIATION_LEXICON),
    );
    return {
      takes: takes.map((value) => voiceTakeSchema.parse(value)),
      selectedVoiceId: selection.voiceTemplateId ?? null,
      lexicon,
      lexiconHash: pronunciationSpeechHash(lexicon),
    };
  }

  async setPronunciationLexicon(
    id: string,
    options: {
      baseRevision: string;
      actor: { kind: 'human' | 'agent'; id: string };
      lexicon: PronunciationLexicon;
    },
  ) {
    const lexicon = normalizePronunciationLexicon(options.lexicon);
    const voice = await this.readVoice(id);
    const takes = voice.takes.map((take) => {
      if (take.voiceTemplateId.startsWith('imported:')) return take;
      const beforeText = take.spokenText ?? take.text;
      const afterText = applyPronunciationLexicon(take.text, lexicon).text;
      if (afterText === beforeText) return take;
      return { ...take, status: 'stale' as const };
    });
    return this.mutate(id, {
      baseRevision: options.baseRevision,
      actor: options.actor,
      intent: 'update pronunciation lexicon',
      mutation: { voice: { takes, lexicon } },
    });
  }

  async readContent(id: string) {
    const stored = await readJsonOrNull<unknown>(this.path(id, '.content', 'latest-prediction.json'));
    const publish = await readJsonOrNull<{
      predictionId?: string;
      platform?: string;
      url?: string;
      publishedAt?: string;
    }>(this.path(id, '.content', 'publish.json'));
    const retro = await readJsonOrNull<Record<string, unknown>>(this.path(id, '.content', 'retro.json'));
    const prediction = stored
      ? {
          ...(stored as Record<string, unknown>),
          ...(publish && publish.predictionId === (stored as { id?: string }).id
            ? { publish: { platform: publish.platform, url: publish.url, publishedAt: publish.publishedAt } }
            : {}),
          ...(retro && retro.predictionId === (stored as { id?: string }).id
            ? { retro: { ...retro } }
            : {}),
        }
      : null;
    const pkg = await readJsonOrNull<{
      path?: string;
      project?: { revision?: string; renderHash?: string; coverHash?: string };
    }>(this.path(id, 'exports', 'latest-package.json'));
    const [manifest, render, covers] = await Promise.all([
      this.readManifest(id),
      this.readRender(id),
      this.readCovers(id),
    ]);
    const retroReminder = await readJsonOrNull<{
      predictionId: string;
      platform?: string;
      url?: string;
      publishedAt?: string;
      dueAt: string;
      windowDays: number;
      status: string;
      completedAt?: string;
    }>(this.path(id, '.content', 'reminder.json'));
    const publishPackageValid = Boolean(
      pkg?.path &&
        pkg.project?.revision === manifest.currentRevision &&
        pkg.project.renderHash === render?.outputHash &&
        pkg.project.coverHash === covers.selection?.boundCoverHash,
    );
    return {
      prediction: (prediction as ContentPrediction | null) ?? null,
      publishPackage: pkg?.path ?? null,
      publishPackageValid,
      retroReminder,
    };
  }

  async snapshot(id: string, catalog: VoiceTemplate[] = []): Promise<ProjectSnapshot> {
    const [manifest, script, timeline, brand, voice, covers, gates, signoffs, render, candidates, operations, previews, reference, content] = await Promise.all([
      this.readManifest(id),
      this.readScript(id),
      this.readTimeline(id),
      readJson<Record<string, unknown>>(this.path(id, 'brand', 'brand.json'), {}),
      this.readVoice(id),
      this.readCovers(id),
      this.readGates(id),
      this.readSignoffs(id),
      this.readRender(id),
      this.readCandidates(id),
      this.readOperations(id),
      this.readPreviews(id),
      this.readReference(id),
      this.readContent(id),
    ]);
    return {
      manifest,
      script,
      timeline,
      brand,
      voice: { ...voice, catalog },
      covers,
      gates,
      signoffs,
      render,
      candidates,
      operations,
      previews,
      reference,
      content,
      previewUrl: `/api/v1/projects/${encodeURIComponent(id)}/preview`,
    };
  }

  async mutate(
    id: string,
    options: {
      baseRevision: string;
      actor: { kind: 'human' | 'agent'; id: string };
      intent: string;
      mutation: Mutation;
    },
  ) {
    const dir = this.projectDir(id);
    const manifest = await this.readManifest(id);
    if (manifest.currentRevision !== options.baseRevision) {
      throw Object.assign(new Error('revision conflict'), {
        statusCode: 409,
        currentRevision: manifest.currentRevision,
      });
    }

    let script = await this.readScript(id);
    let timeline = await this.readTimeline(id);
    const customFilm = Boolean(timeline.custom);
    const brand = await readJson<Record<string, unknown>>(this.path(id, 'brand', 'brand.json'), {});
    const beforeVoice = await this.readVoice(id);
    let lexicon = beforeVoice.lexicon;
    const beforeState: UndoState = {
      title: manifest.title,
      stage: manifest.stage,
      locks: manifest.locks,
      frozen: manifest.frozen,
      script,
      timeline: structuredClone(timeline),
      brand: structuredClone(brand),
      voice: beforeVoice,
    };
    let nextManifest = { ...manifest };
    const changed: string[] = [];

    if (options.actor.kind === 'agent' && manifest.locks.shots.length > 0) {
      if (options.mutation.script !== undefined) {
        throw Object.assign(
          new Error(`agent cannot rewrite the script while shots are locked: ${manifest.locks.shots.join(', ')}`),
          { statusCode: 409 },
        );
      }
      if (options.mutation.timeline !== undefined) {
        const before = await this.readTimeline(id);
        const after = options.mutation.timeline;
        const changedLocked = manifest.locks.shots.filter((shotId) => {
          const previous = before.shots.find((shot) => shot.id === shotId);
          const next = after.shots.find((shot) => shot.id === shotId);
          return JSON.stringify(previous) !== JSON.stringify(next);
        });
        if (changedLocked.length) {
          throw Object.assign(
            new Error(`agent cannot modify locked shots: ${changedLocked.join(', ')}`),
            { statusCode: 409 },
          );
        }
      }
    }

    if (options.mutation.title !== undefined) {
      nextManifest.title = options.mutation.title.trim().slice(0, 120) || nextManifest.title;
      timeline = { ...timeline, title: nextManifest.title };
      changed.push('production.json', 'storyboard.json', 'film.html');
    }
    if (options.mutation.stage !== undefined) {
      nextManifest.stage = options.mutation.stage;
      changed.push('production.json');
    }
    if (options.mutation.locks !== undefined) {
      nextManifest.locks = options.mutation.locks;
      changed.push('production.json');
    }
    if (options.mutation.frozen !== undefined) {
      nextManifest.frozen = { ...nextManifest.frozen, ...options.mutation.frozen };
      changed.push('production.json');
    }
    if (options.mutation.script !== undefined) {
      if (customFilm) {
        throw Object.assign(
          new Error('custom film projects must be re-imported after a script change'),
          { statusCode: 409 },
        );
      }
      script = normalizeScript(options.mutation.script);
      timeline = timelineFromScript(nextManifest.title, script);
      changed.push('script/script.md', 'storyboard.json', 'film.html');
    }
    if (options.mutation.timeline !== undefined) {
      timeline = validateTimeline({
        ...options.mutation.timeline,
        custom: options.mutation.timeline.custom ?? timeline.custom,
      });
      timeline = { ...timeline, title: nextManifest.title };
      changed.push('storyboard.json', 'film.html');
    }
    if (options.mutation.brand !== undefined) {
      Object.assign(brand, options.mutation.brand, { updatedAt: now() });
      changed.push('brand/brand.json');
    }
    if (options.mutation.voice?.takes !== undefined) {
      changed.push('voice/takes.json');
    }
    if (options.mutation.voice?.selectedVoiceId !== undefined) {
      changed.push('voice/selection.json');
    }
    if (options.mutation.voice?.lexicon !== undefined) {
      lexicon = normalizePronunciationLexicon(options.mutation.voice.lexicon);
      changed.push('voice/lexicon.json');
    }

    if (!changed.length) return this.snapshot(id);
    validateTimeline(timeline);
    nextManifest.updatedAt = now();
    const revision = await this.computeRevision(dir, nextManifest, { script, timeline, brand, lexicon });
    nextManifest.currentRevision = revision;
    const operationId = uid();
    const receipt: OperationReceipt = {
      id: operationId,
      actor: options.actor,
      baseRevision: manifest.currentRevision,
      revision,
      intent: options.intent,
      changed: [...new Set(changed)],
      at: nextManifest.updatedAt,
    };
    const operationsFile = join(dir, '.studio', 'ops', 'ops.jsonl');
    const previousOperations = await readText(operationsFile);
    const files = [
      { path: 'script/script.md', data: `${script}\n` },
      {
        path: 'storyboard.json',
        data: `${JSON.stringify({
          ...timeline,
          bindings: timeline.shots.map((shot) => ({ shotId: shot.id, adapter: 'native' })),
        }, null, 2)}\n`,
      },
      ...(timeline.custom ? [] : [{ path: 'film.html', data: filmHtml(timeline) }]),
      { path: 'brand/brand.json', data: `${JSON.stringify(brand, null, 2)}\n` },
      ...(options.mutation.voice
        ? [
            {
              path: 'voice/takes.json',
              data: `${JSON.stringify(options.mutation.voice.takes ?? beforeVoice.takes, null, 2)}\n`,
            },
            {
              path: 'voice/selection.json',
              data: `${JSON.stringify({
                voiceTemplateId:
                  options.mutation.voice.selectedVoiceId !== undefined
                    ? options.mutation.voice.selectedVoiceId
                    : beforeVoice.selectedVoiceId,
              }, null, 2)}\n`,
            },
            {
              path: 'voice/lexicon.json',
              data: `${JSON.stringify(lexicon, null, 2)}\n`,
            },
          ]
        : []),
      { path: `.studio/undo/${operationId}.json`, data: `${JSON.stringify(beforeState, null, 2)}\n` },
      {
        path: '.studio/ops/ops.jsonl',
        data: `${previousOperations}${JSON.stringify(receipt)}\n`,
      },
      { path: 'production.json', data: `${JSON.stringify(nextManifest, null, 2)}\n` },
    ];
    await writeProjectTransaction(dir, files);
    await this.commitHistory(dir, options.intent, revision);
    await this.touchIndex(nextManifest);
    this.emitEvent(id, 'project.changed', { revision, intent: options.intent, actor: options.actor });
    return this.snapshot(id);
  }

  async undo(
    id: string,
    options: {
      baseRevision: string;
      actor: { kind: 'human' | 'agent'; id: string };
    },
  ) {
    const manifest = await this.readManifest(id);
    if (manifest.currentRevision !== options.baseRevision) {
      throw Object.assign(new Error('revision conflict'), {
        statusCode: 409,
        currentRevision: manifest.currentRevision,
      });
    }
    const [latest] = await this.readOperations(id, 1);
    if (!latest || latest.revision !== manifest.currentRevision) {
      throw Object.assign(new Error('the current revision has no undo record'), { statusCode: 409 });
    }
    const state = await readJsonOrNull<UndoState>(this.path(id, '.studio', 'undo', `${latest.id}.json`));
    if (!state) {
      throw Object.assign(new Error('undo state is missing for the latest operation'), { statusCode: 409 });
    }
    return this.mutate(id, {
      baseRevision: options.baseRevision,
      actor: options.actor,
      intent: `undo ${latest.intent}`,
      mutation: {
        title: state.title,
        stage: state.stage,
        locks: state.locks,
        frozen: state.frozen,
        script: state.script,
        timeline: state.timeline,
        brand: state.brand,
        voice: state.voice,
      },
    });
  }

  async setVoiceTake(
    id: string,
    baseRevision: string,
    actor: { kind: 'human' | 'agent'; id: string },
    take: VoiceTake,
  ) {
    const currentTimeline = await this.readTimeline(id);
    if (currentTimeline.custom) {
      throw Object.assign(
        new Error('custom film projects must be re-imported to replace narration timing'),
        { statusCode: 409 },
      );
    }
    const voice = await this.readVoice(id);
    const takes = voice.takes.filter((item) => item.id !== take.id);
    takes.push(take);
    const timeline = retimeTimeline(currentTimeline, take.duration);
    timeline.voice = { src: take.audioPath, volume: 1 };
    return this.mutate(id, {
      baseRevision,
      actor,
      intent: `voice take ${take.id}`,
      mutation: { timeline, voice: { takes, selectedVoiceId: take.voiceTemplateId } },
    });
  }

  async approveVoiceTake(id: string, takeId: string, baseRevision?: string) {
    const manifest = await this.readManifest(id);
    if (baseRevision && manifest.currentRevision !== baseRevision) {
      throw Object.assign(new Error('revision conflict'), {
        statusCode: 409,
        currentRevision: manifest.currentRevision,
      });
    }
    const voice = await this.readVoice(id);
    const take = voice.takes.find((item) => item.id === takeId);
    if (!take) throw Object.assign(new Error('voice take not found'), { statusCode: 404 });
    const takes = voice.takes.map((item) => ({
      ...item,
      status: item.id === takeId ? ('approved' as const) : item.status,
    }));
    await writeJson(this.path(id, 'voice', 'takes.json'), takes);
    await writeJson(this.path(id, 'voice', 'selection.json'), {
      voiceTemplateId: take.voiceTemplateId,
    });
    await this.touchIndex(manifest);
    this.emitEvent(id, 'voice.updated', { takeId, status: 'approved', metadataOnly: true });
    return this.snapshot(id);
  }

  async updateVoiceTakeAsr(
    id: string,
    takeId: string,
    patch: Pick<VoiceTake, 'asr' | 'asrCer' | 'wordTimingsPath' | 'timingSource'>,
  ) {
    const voice = await this.readVoice(id);
    const take = voice.takes.find((item) => item.id === takeId);
    if (!take) throw Object.assign(new Error('voice take not found'), { statusCode: 404 });
    Object.assign(take, patch);
    await writeJson(this.path(id, 'voice', 'takes.json'), voice.takes);
    this.emitEvent(id, 'voice.updated', {
      takeId,
      asr: patch.asr?.status ?? 'unknown',
      cer: patch.asrCer,
    });
    return take;
  }

  async saveCovers(id: string, variants: CoverVariant[]) {
    for (const variant of variants) coverVariantSchema.parse(variant);
    await writeJson(this.path(id, 'covers', 'variants.json'), variants);
    this.emitEvent(id, 'cover.updated', { count: variants.length });
    return this.snapshot(id);
  }

  async selectCover(id: string, selection: CoverSelection) {
    coverSelectionSchema.parse(selection);
    const manifest = await this.readManifest(id);
    if (selection.boundRevision !== manifest.currentRevision) {
      throw Object.assign(new Error('cover selection does not bind the current revision'), { statusCode: 409 });
    }
    const covers = await this.readCovers(id);
    const approvedIds = new Set([selection.main, ...Object.values(selection.byPlatform)]);
    const variants = covers.variants.map((variant) => ({
      ...variant,
      status: approvedIds.has(variant.id) ? ('approved' as const) : variant.status,
    }));
    await writeJson(this.path(id, 'covers', 'variants.json'), variants);
    await writeJson(this.path(id, 'covers', 'selection.json'), selection);
    this.emitEvent(id, 'cover.selected', { main: selection.main, coverHash: selection.boundCoverHash });
    return this.snapshot(id);
  }

  async saveGate(id: string, result: GateRun) {
    gateRunSchema.parse(result);
    await writeJson(this.path(id, '.studio', 'gates', `${result.gate}.json`), result);
    const index = await readJson<{ ids?: string[] }>(this.path(id, '.studio', 'gates', 'index.json'), { ids: [] });
    const ids = [...new Set([...(index.ids ?? []), result.gate])];
    await writeJson(this.path(id, '.studio', 'gates', 'index.json'), { ids });
    this.emitEvent(id, 'gate.updated', { gate: result.gate, status: result.status, gateRunId: result.id });
    return result;
  }

  async invalidateGates(id: string, gates: Array<GateRun['gate']>, reason: string) {
    const manifest = await this.readManifest(id);
    const at = now();
    for (const gate of gates) {
      await this.saveGate(id, {
        id: uid(),
        gate,
        revision: manifest.currentRevision,
        status: 'not_run',
        checks: [{ name: 'invalidated', status: 'not_run', detail: reason }],
        toolVersion: 'openstudio-backend/0.1.0',
        inputHashes: [manifest.currentRevision],
        evidence: [],
        startedAt: at,
        endedAt: at,
      });
    }
  }

  async recordSignoff(id: string, signoff: Signoff) {
    signoffSchema.parse(signoff);
    const values = await readJson<unknown[]>(this.path(id, '.studio', 'signoffs.json'), []);
    values.push(signoff);
    await writeJson(this.path(id, '.studio', 'signoffs.json'), values);
    this.emitEvent(id, 'signoff.recorded', { signoffId: signoff.id, revision: signoff.boundRevision });
    return signoff;
  }

  async saveRender(id: string, render: RenderResult) {
    renderResultSchema.parse(render);
    await writeJson(this.path(id, '.studio', 'render', 'latest.json'), render);
    await writeJson(this.path(id, '.studio', 'render', `${render.id}.json`), render);
    this.emitEvent(id, 'render.updated', {
      renderId: render.id,
      status: render.status,
      output: render.output,
      error: render.error ?? null,
    });
    return render;
  }

  async savePrediction(id: string, prediction: ContentPrediction) {
    const file = this.path(id, '.content', 'predictions', `${prediction.id}.json`);
    if (await exists(file)) throw Object.assign(new Error('prediction is immutable'), { statusCode: 409 });
    await writeJson(file, prediction);
    await writeJson(this.path(id, '.content', 'latest-prediction.json'), prediction);
    this.emitEvent(id, 'prediction.locked', { predictionId: prediction.id });
    return prediction;
  }

  async savePublishPackage(id: string, path: string, value: Record<string, unknown>) {
    await writeJson(this.path(id, 'exports', 'latest-package.json'), { path, ...value });
    this.emitEvent(id, 'publish.updated', { path });
    return this.snapshot(id);
  }

  async createCandidate(
    id: string,
    body: {
      baseRevision: string;
      shotIds?: string[];
      script?: string;
      timeline?: Timeline;
      origin?: 'manual' | 'reference' | 'agent' | 'template';
      referencePlanHash?: string;
      agentRunId?: string;
      templateBinding?: Candidate['templateBinding'];
    },
  ) {
    const dir = this.projectDir(id);
    const manifest = await this.readManifest(id);
    if (manifest.currentRevision !== body.baseRevision) {
      throw Object.assign(new Error('revision conflict'), { statusCode: 409, currentRevision: manifest.currentRevision });
    }
    const candidateId = uid();
    const root = this.path(id, '.studio', 'candidates', candidateId);
    const beforeScript = await this.readScript(id);
    const beforeTimeline = await this.readTimeline(id);
    await ensureDir(root);
    await copyTree(join(dir, 'script'), join(root, 'script'));
    await fs.copyFile(join(dir, 'storyboard.json'), join(root, 'storyboard.json'));
    await fs.copyFile(join(dir, 'film.html'), join(root, 'film.html'));
    await fs.copyFile(join(dir, 'production.json'), join(root, 'production.json'));
    await copyTree(join(dir, 'brand'), join(root, 'brand'));

    let afterScript = beforeScript;
    let afterTimeline = beforeTimeline;
    if (body.script !== undefined) {
      const script = normalizeScript(body.script);
      afterScript = script;
      afterTimeline = body.timeline ?? timelineFromScript(manifest.title, script);
      const timeline = body.timeline ?? timelineFromScript(manifest.title, script);
      await fs.writeFile(join(root, 'script', 'script.md'), `${script}\n`, { mode: 0o600 });
      await writeJson(join(root, 'storyboard.json'), {
        ...timeline,
        bindings: timeline.shots.map((shot) => ({ shotId: shot.id, adapter: 'native' })),
      });
      await fs.writeFile(join(root, 'film.html'), filmHtml(timeline), { mode: 0o600 });
    } else if (body.timeline !== undefined) {
      const timeline = validateTimeline(body.timeline);
      afterTimeline = timeline;
      await writeJson(join(root, 'storyboard.json'), {
        ...timeline,
        bindings: timeline.shots.map((shot) => ({ shotId: shot.id, adapter: 'native' })),
      });
      await fs.writeFile(join(root, 'film.html'), filmHtml(timeline), { mode: 0o600 });
    }

    const branchRevision = sha256(
      (await readText(join(root, 'script', 'script.md'))) +
        (await readText(join(root, 'storyboard.json'))) +
        (await readText(join(root, 'film.html'))),
    );
    const at = now();
    const diff: string[] = [];
    if (beforeScript !== afterScript) {
      const beforeChars = beforeScript.replace(/\s+/g, '').length;
      const afterChars = afterScript.replace(/\s+/g, '').length;
      diff.push(`script: ${beforeChars} → ${afterChars} chars`);
    }
    if (beforeTimeline.shots.length !== afterTimeline.shots.length) {
      diff.push(`shots: ${beforeTimeline.shots.length} → ${afterTimeline.shots.length}`);
    }
    const beforeById = new Map(beforeTimeline.shots.map((shot) => [shot.id, shot]));
    const afterById = new Map(afterTimeline.shots.map((shot) => [shot.id, shot]));
    for (const [shotId, shot] of afterById) {
      const previous = beforeById.get(shotId);
      if (!previous) {
        diff.push(`+ ${shotId} ${shot.title}`);
        continue;
      }
      const fields = (Object.keys(shot) as Array<keyof typeof shot>).filter(
        (field) => JSON.stringify(previous[field]) !== JSON.stringify(shot[field]),
      );
      if (fields.length) diff.push(`${shotId}: ${fields.join(', ')}`);
    }
    for (const [shotId, shot] of beforeById) {
      if (!afterById.has(shotId)) diff.push(`- ${shotId} ${shot.title}`);
    }
    const candidate: Candidate = {
      id: candidateId,
      baseRevision: body.baseRevision,
      branchRevision,
      shotIds: body.shotIds ?? [],
      status: 'ready',
      origin: body.origin ?? 'manual',
      ...(body.referencePlanHash ? { referencePlanHash: body.referencePlanHash } : {}),
      ...(body.agentRunId ? { agentRunId: body.agentRunId } : {}),
      ...(body.templateBinding ? { templateBinding: body.templateBinding } : {}),
      preview: `.studio/candidates/${candidateId}/film.html`,
      diff: diff.length ? diff : ['candidate snapshot ready'],
      createdAt: at,
      updatedAt: at,
    };
    await this.updateCandidateIndex(id, candidate);
    return candidate;
  }

  async acceptCandidate(id: string, candidateId: string) {
    const candidate = (await this.readCandidates(id)).find((item) => item.id === candidateId);
    if (!candidate) throw Object.assign(new Error('candidate not found'), { statusCode: 404 });
    const manifest = await this.readManifest(id);
    if (manifest.currentRevision !== candidate.baseRevision) {
      candidate.status = 'conflict';
      candidate.updatedAt = now();
      await this.updateCandidateIndex(id, candidate);
      throw Object.assign(new Error('candidate base revision is stale'), {
        statusCode: 409,
        currentRevision: manifest.currentRevision,
      });
    }
    const root = this.path(id, '.studio', 'candidates', candidateId);
    const script = await readText(join(root, 'script', 'script.md'));
    const timeline = timelineSchema.parse(JSON.parse(await readText(join(root, 'storyboard.json'))));
    const result = await this.mutate(id, {
      baseRevision: candidate.baseRevision,
      actor: { kind: 'human', id: 'owner' },
      intent: `accept candidate ${candidateId}`,
      mutation: { script, timeline },
    });
    candidate.status = 'accepted';
    candidate.acceptedRevision = result.manifest.currentRevision;
    candidate.updatedAt = now();
    await this.updateCandidateIndex(id, candidate);
    return this.snapshot(id);
  }

  async rejectCandidate(id: string, candidateId: string) {
    const candidate = (await this.readCandidates(id)).find((item) => item.id === candidateId);
    if (!candidate) throw Object.assign(new Error('candidate not found'), { statusCode: 404 });
    candidate.status = 'rejected';
    candidate.updatedAt = now();
    await this.updateCandidateIndex(id, candidate);
    return candidate;
  }

  private async updateCandidateIndex(id: string, candidate: Candidate) {
    const values = await this.readCandidates(id);
    const next = [...values.filter((item) => item.id !== candidate.id), candidate].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    await writeJson(this.path(id, '.studio', 'candidates', 'index.json'), next);
    this.emitEvent(id, 'candidate.updated', { candidateId: candidate.id, status: candidate.status });
  }

  private async computeRevision(
    dir: string,
    manifest: ProjectManifest,
    docs: {
      script: string;
      timeline: Timeline;
      brand: Record<string, unknown>;
      lexicon?: PronunciationLexicon;
    },
  ) {
    const takes = await readJson<unknown[]>(join(dir, 'voice', 'takes.json'), []);
    const selection = await readJson<unknown>(join(dir, 'voice', 'selection.json'), {});
    const lexicon =
      docs.lexicon ??
      normalizePronunciationLexicon(
        await readJson<unknown>(join(dir, 'voice', 'lexicon.json'), EMPTY_PRONUNCIATION_LEXICON),
      );
    return sha256(
      JSON.stringify({
        title: manifest.title,
        format: manifest.format,
        frozen: manifest.frozen,
        script: docs.script,
        timeline: docs.timeline,
        brand: docs.brand,
        takes,
        voice: selection,
        pronunciation: pronunciationSpeechHash(lexicon),
      }),
    );
  }

  private async appendOperation(dir: string, receipt: OperationReceipt) {
    await ensureDir(join(dir, '.studio', 'ops'));
    await fs.appendFile(join(dir, '.studio', 'ops', 'ops.jsonl'), `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  }

  private async initHistory(dir: string) {
    const history = join(dir, '.studio', 'history');
    if (await exists(join(history, 'HEAD'))) return;
    await ensureDir(history);
    await run('git', ['--git-dir', history, 'init', '--bare'], { cwd: dir }).catch(() => undefined);
  }

  private async commitHistory(dir: string, message: string, revision: string) {
    const history = join(dir, '.studio', 'history');
    const base = ['--git-dir', history, '--work-tree', dir];
    try {
      await run('git', [...base, 'add', '-A', '--', 'film.html', 'storyboard.json', 'script', 'brand', 'covers', 'assets', 'production.json', '.content'], { cwd: dir });
      await run(
        'git',
        [...base, '-c', 'user.name=OpenStudio', '-c', 'user.email=local@openstudio.invalid', 'commit', '-m', `${message} [${revision.slice(0, 12)}]`],
        { cwd: dir },
      );
    } catch (error) {
      await fs.appendFile(join(dir, '.studio', 'git-errors.log'), `${now()} ${String(error)}\n`, { mode: 0o600 }).catch(() => undefined);
    }
  }
}
