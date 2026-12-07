import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { Shot, Timeline } from '../contract.js';
import { FILM_SCHEMA } from '../contract.js';
import { validateTimeline } from '../film.js';
import type { ProjectStore } from '../project-store.js';
import { listTemplates } from '../templates.js';
import { clockSeconds, ensureDir, now, readJson, sha256, uid, writeJson } from '../util.js';
import { chatCompletion, type ChatMessage } from './client.js';
import { readAgentConfig } from './config.js';
import { capacityForLook, evaluateShotCapacity } from '../capacity.js';
import { recommendTemplates, type TemplateRankingReport } from '../template-ranking.js';
import {
  agentRunSchema,
  agentStoryboardOutputSchema,
  type AgentRun,
  type AgentStoryboardOutput,
} from './contract.js';
import {
  compactStylePackForAgent,
  getStoryboardTemplate,
  getStylePack,
  recommendStylePacks,
  stylePackForTimeline,
} from '../style-packs/service.js';
import type { StoryboardTemplate } from '../style-packs/contract.js';

const RUN_LIMIT = 20;

function runsRoot(store: ProjectStore, projectId: string) {
  return store.path(projectId, '.studio', 'agent', 'runs');
}

export async function saveRun(store: ProjectStore, run: AgentRun) {
  const root = runsRoot(store, run.projectId);
  await ensureDir(root);
  await writeJson(join(root, `${run.id}.json`), run);
  const indexPath = join(root, 'index.json');
  const ids = await readJson<string[]>(indexPath, []);
  const next = [run.id, ...ids.filter((id) => id !== run.id)].slice(0, RUN_LIMIT);
  await writeJson(indexPath, next);
}

export async function failRun(
  store: ProjectStore,
  run: AgentRun,
  message: string,
  error: string,
) {
  run.status = 'failed';
  run.phase = 'failed';
  run.message = message;
  run.error = error;
  run.endedAt = now();
  emitRun(store, run, 'failed', message, 100);
  await saveRun(store, run);
}

export async function readAgentRuns(store: ProjectStore, projectId: string, limit = 8) {
  const root = runsRoot(store, projectId);
  const ids = (await readJson<string[]>(join(root, 'index.json'), [])).slice(0, limit);
  const runs: AgentRun[] = [];
  for (const id of ids) {
    try {
      runs.push(agentRunSchema.parse(await readJson<unknown>(join(root, `${id}.json`), null)));
    } catch {
      // Broken run evidence is omitted rather than invented.
    }
  }
  return runs;
}

export function emitRun(
  store: ProjectStore,
  run: AgentRun,
  phase: string,
  message: string,
  percent?: number,
) {
  run.phase = phase;
  run.message = message;
  store.emitEvent(run.projectId, 'agent.activity', {
    runId: run.id,
    status: run.status,
    mode: run.mode,
    phase,
    message,
    percent,
    provider: 'openai-compatible',
    model: run.provider.model,
    at: now(),
  });
}

export function jsonObject(content: string) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(content)?.[1];
  const value = fenced ?? content;
  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('response did not contain a JSON object');
  return JSON.parse(value.slice(start, end + 1)) as unknown;
}

type StoryboardMode = 'treatment' | 'resegment';

function systemPrompt(mode: StoryboardMode) {
  const structureRules = mode === 'resegment'
    ? `- 重新分段模式：你可以把脚本拆成 1–12 个新镜头，shot id 只需唯一，服务端会重新编号。
- 每个镜头必须输出 narration，且 narration 必须是完整口播稿中的连续原文片段。
- 所有 narration 按镜头顺序拼接后（忽略空白字符）必须与完整口播稿（忽略空白字符）逐字完全一致。
- 不得改写、增删、重排任何文字或标点；不得为了镜头数量删词或合并掉原文。
- 每个镜头必须输出 duration。`
    : `- 输入口播分段处理模式：输入的每个 shot id 必须原样出现一次，顺序不能变，不能新增或删除镜头。
- 不得改写口播稿、caption、shot id、reference 绑定；narration 可以不输出。`;
  return `你是 OpenStudio 的分镜设计师。只返回一个 JSON 对象，不要 Markdown，不要解释。

硬约束：
- 这是中文 9:16 口播讲解视频。
${structureRules}
- 只能使用给定的 native look: signal / editorial / paper / terminal。
- layout 只能是 statement / evidence / list / quote。
- title 建议 8–24 个中文字符，body 建议不超过 72 个中文字符；不要为了排版删除事实。
- 不得引入脚本里没有的数字、结论、引语或承诺。
- 锁定的镜头必须保持原视觉参数不变。
- duration 可选，单位秒，范围 1.5–12；建议接近现值，整片总长不能超过 180 秒。
- accent 可选，必须是 #RRGGBB。
- motion.preset 只能是 hold / drift / slide-left / slide-right / rise / push / reveal / pulse / mixed；不确定时省略 motion，服务端会保留现值。
- 如果内容更适合一个小标题、一个解释或一个清单，选择对应 layout，不要所有镜头都用 statement。
- 输入会包含模板检索排序和逐镜容量。优先使用排名靠前的 eligible 模板风格；如果采用其他 look，必须遵守该 look 的标题/正文/字幕容量。
- 如果输入包含 stylePack，把它当作导演意图和视觉语法约束：优先采用其 preferredLook 和 accent 色板，遵守 motionGrammar、cameraGrammar 和 avoid；但不得为了风格改写口播稿或引入脚本没有的事实。
- 如果输入包含 storyboardTemplate，把它当作叙事结构约束：把 beats 映射到镜头职责并遵守 rules；treatment 模式必须保持原 shot id 和数量，可合并相邻 beat，resegment 模式才可按 beat 边界拆镜。它是结构母版，不是可复制的文案，不得搬用任何参考片字幕或案例。
- 屏幕文案超容量时只能改写 title/body，绝不能改写、删减或重排口播稿。容量不合格会触发一次修复重试。
- 输出会进入候选工作区，人工接受前不会覆盖正片。

输出结构：
{
  "summary": "一句话说明这一版结构判断",
  "shots": [
    {
      "id": "s1",
      "narration": "仅在重新分段模式必填：完整的连续口播原文",
      "title": "短标题",
      "body": "解释文案",
      "kicker": "01 / 可选标签",
      "look": "signal",
      "layout": "statement",
      "accent": "#ff7a45",
      "duration": 3.2,
      "motion": {
        "preset": "hold",
        "intensity": 0,
        "duration": 0.4,
        "direction": "none",
        "transitionIn": "cut",
        "transitionOut": "cut",
        "transitionDuration": 0
      }
    }
  ]
}`;
}

function userPrompt(input: {
  mode: StoryboardMode;
  title: string;
  script: string;
  timeline: Timeline;
  brand: Record<string, unknown>;
  lockedShots: string[];
  instructions: string;
  templates: Awaited<ReturnType<typeof listTemplates>>['templates'];
  ranking: TemplateRankingReport;
  referenceStructure: Awaited<ReturnType<ProjectStore['readReference']>>['structure'];
  stylePack: ReturnType<typeof compactStylePackForAgent> | null;
  storyboardTemplate: StoryboardTemplate | null;
}) {
  const compactTemplate = (item: TemplateRankingReport['eligible'][number]) => ({
    templateId: item.templateId,
    name: item.name,
    adapter: item.adapter,
    look: item.look ?? null,
    status: item.status,
    score: item.score,
    reasons: item.reasons,
    capacity: item.capacity ?? null,
    overflowShots: item.shots
      .filter((shot) => shot.status !== 'fit')
      .slice(0, 8)
      .map((shot) => ({
        shotId: shot.shotId,
        status: shot.status,
        chars: shot.chars,
        usage: shot.usage,
        issues: shot.issues,
      })),
  });
  return JSON.stringify(
    {
      task: input.mode === 'resegment'
        ? '按镜头覆盖要求重新分段，并为每个新镜头生成可编辑视觉方案'
        : '为当前口播稿生成一套可编辑分镜视觉方案',
      mode: input.mode,
      project: { title: input.title, aspect: '9:16', language: 'zh' },
      operatorInstructions: input.instructions || null,
      brand: input.brand,
      script: input.script,
      lockedShots: input.lockedShots,
      availableNativeTemplates: input.templates
        .filter((template) => template.adapter === 'native' && template.status === 'ready')
        .map((template) => ({
          id: template.id,
          name: template.name,
          look: template.look,
          description: template.description,
          params: template.params,
        })),
      templateRetrieval: {
        schema: input.ranking.schema,
        source: input.ranking.source,
        shotCount: input.ranking.shotCount,
        summary: input.ranking.summary,
        eligible: input.ranking.eligible.slice(0, 4).map(compactTemplate),
        blocked: input.ranking.blocked.slice(0, 3).map(compactTemplate),
      },
      referenceStructure: input.referenceStructure
        ? {
            status: input.referenceStructure.status,
            summary: input.referenceStructure.summary,
            findings: input.referenceStructure.findings,
            recommendations: input.referenceStructure.recommendations,
            shots: input.referenceStructure.shots.slice(0, 8).map((shot) => ({
              targetShotId: shot.targetShotId,
              status: shot.structure.status,
              score: shot.structure.score,
              expectedLayout: shot.structure.expectedLayout,
              targetLayout: shot.target.layout,
              timingRatio: shot.timing.ratio,
              motionScore: shot.structure.motionScore,
              copyScore: shot.structure.copyScore,
              issues: shot.issues,
            })),
          }
        : null,
      stylePack: input.stylePack,
      storyboardTemplate: input.storyboardTemplate
        ? {
            id: input.storyboardTemplate.id,
            name: input.storyboardTemplate.name,
            summary: input.storyboardTemplate.summary,
            duration: input.storyboardTemplate.duration,
            bestFor: input.storyboardTemplate.bestFor,
            beats: input.storyboardTemplate.beats,
            rules: input.storyboardTemplate.rules,
            bestStyleIds: input.storyboardTemplate.bestStyleIds,
          }
        : null,
      currentShots: input.timeline.shots.map((shot) => ({
        id: shot.id,
        t0: shot.t0,
        t1: shot.t1,
        caption: shot.caption,
        current: {
          kicker: shot.kicker,
          title: shot.title,
          body: shot.body,
          accent: shot.accent,
          layout: shot.layout,
          look: shot.look,
          motion: shot.motion ?? null,
          reference: shot.reference ?? null,
        },
      })),
    },
    null,
    2,
  );
}

function semanticErrors(
  output: AgentStoryboardOutput,
  timeline: Timeline,
  mode: StoryboardMode,
  script: string,
  lockedShots: Set<string>,
) {
  const errors: string[] = [];
  const actual = output.shots.map((shot) => shot.id);
  if (new Set(actual).size !== actual.length) errors.push('shot ids must be unique');
  if (mode === 'treatment') {
    const expected = timeline.shots.map((shot) => shot.id);
    if (actual.length !== expected.length) {
      errors.push(`expected ${expected.length} shots, received ${actual.length}`);
    }
    for (const [index, id] of expected.entries()) {
      if (actual[index] !== id) errors.push(`shot ${index + 1} must be ${id}, received ${actual[index] ?? 'missing'}`);
    }
  } else {
    const compact = (value: string) =>
      value.normalize('NFC').replace(/[\s\uFEFF\u200B]+/gu, '');
    if (output.shots.some((shot) => !shot.narration?.trim())) {
      errors.push('every resegmented shot requires narration');
    }
    if (output.shots.some((shot) => shot.duration === undefined)) {
      errors.push('every resegmented shot requires duration');
    }
    const covered = compact(output.shots.map((shot) => shot.narration ?? '').join(''));
    const expectedScript = compact(script);
    if (covered !== expectedScript) {
      errors.push('resegmented narration must cover the complete script exactly, without omissions or rewrites');
    }
  }
  const total = output.shots.reduce((sum, shot, index) => {
    const current = timeline.shots[index];
    const fallback = mode === 'treatment' && current ? current.t1 - current.t0 : 0;
    return sum + (shot.duration ?? fallback);
  }, 0);
  if (total > 180) errors.push(`total duration ${total.toFixed(2)}s exceeds 180s`);
  if (total < 3) errors.push(`total duration ${total.toFixed(2)}s is shorter than 3s`);
  for (const [index, proposed] of output.shots.entries()) {
    const current = timeline.shots[index];
    if (mode === 'treatment' && current && lockedShots.has(current.id)) continue;
    const duration =
      proposed.duration ??
      (mode === 'treatment' && current ? current.t1 - current.t0 : 0);
    const caption =
      mode === 'resegment' ? proposed.narration ?? '' : current?.caption ?? '';
    if (duration <= 0 || !caption) continue;
    const fit = evaluateShotCapacity(
      {
        id: mode === 'treatment' ? current?.id ?? proposed.id : proposed.id,
        title: proposed.title,
        body: proposed.body,
        caption,
        layout: proposed.layout,
        t0: 0,
        t1: duration,
      },
      capacityForLook(proposed.look),
    );
    if (fit.status === 'overflow') {
      errors.push(
        `${proposed.id} exceeds ${proposed.look} capacity: ${fit.issues
          .filter((issue) => issue.severity === 'error')
          .map((issue) => issue.message)
          .join('; ')}`,
      );
    }
  }
  return errors;
}

function buildTimeline(
  timeline: Timeline,
  output: AgentStoryboardOutput,
  lockedShots: Set<string>,
  mode: StoryboardMode,
  stylePack: Awaited<ReturnType<typeof stylePackForTimeline>> | null,
) {
  if (mode === 'resegment') {
    let cursor = 0;
    const accents: Record<Shot['look'], string> = {
      signal: '#ff7a45',
      editorial: '#ffb34d',
      paper: '#d8562a',
      terminal: '#5eead4',
    };
    const shots: Shot[] = output.shots.map((proposed, index) => {
      const duration = proposed.duration!;
      const t0 = clockSeconds(cursor);
      const t1 = clockSeconds(cursor + duration);
      cursor = t1;
      return {
        id: `s${index + 1}`,
        t0,
        t1,
        kicker: proposed.kicker ?? `${String(index + 1).padStart(2, '0')} / AGENT`,
        title: proposed.title,
        body: proposed.body,
        caption: proposed.narration!.trim(),
        accent: proposed.accent ?? stylePack?.accent ?? accents[proposed.look],
        layout: proposed.layout,
        look: proposed.look,
        ...(proposed.motion ? { motion: proposed.motion } : {}),
      };
    });
    const { voice: _voice, ...base } = timeline;
    return validateTimeline({
      ...base,
      schema: FILM_SCHEMA,
      duration: clockSeconds(cursor),
      shots,
      overrides: {},
      ...(stylePack ? { stylePack } : {}),
    });
  }
  const byId = new Map(output.shots.map((shot) => [shot.id, shot]));
  let cursor = 0;
  const shots: Shot[] = timeline.shots.map((current, index) => {
    const proposed = byId.get(current.id)!;
    const currentDuration = current.t1 - current.t0;
    const duration =
      lockedShots.has(current.id) || proposed.duration === undefined
        ? currentDuration
        : proposed.duration;
    const t0 = clockSeconds(cursor);
    const t1 = clockSeconds(cursor + duration);
    cursor = t1;
    if (lockedShots.has(current.id)) {
      return { ...current, t0, t1 };
    }
    return {
      ...current,
      t0,
      t1,
      kicker: proposed.kicker ?? current.kicker,
      title: proposed.title,
      body: proposed.body,
      accent: proposed.accent ?? stylePack?.accent ?? current.accent,
      layout: proposed.layout,
      look: proposed.look,
      ...(proposed.motion ? { motion: proposed.motion } : {}),
    };
  });
  return validateTimeline({
    ...timeline,
    schema: FILM_SCHEMA,
    duration: clockSeconds(cursor),
    shots,
    ...(stylePack ? { stylePack } : {}),
  });
}

export async function generateAgentStoryboard(
  store: ProjectStore,
  projectId: string,
  input: {
    baseRevision: string;
    instructions?: string;
    mode?: StoryboardMode;
    stylePackId?: string;
    storyboardTemplateId?: string;
  },
) {
  const mode: StoryboardMode = input.mode === 'resegment' ? 'resegment' : 'treatment';
  const manifest = await store.readManifest(projectId);
  if (manifest.currentRevision !== input.baseRevision) {
    throw Object.assign(new Error('revision conflict'), {
      statusCode: 409,
      currentRevision: manifest.currentRevision,
    });
  }
  const stylePack = input.stylePackId?.trim()
    ? await getStylePack(input.stylePackId.trim())
    : null;
  const [script, timeline, brand, templates, config, reference, ranking] = await Promise.all([
    store.readScript(projectId),
    store.readTimeline(projectId),
    store.readBrand(projectId),
    listTemplates(),
    readAgentConfig(),
    store.readReference(projectId),
    recommendTemplates(store, projectId, {
      source: 'auto',
      ...(stylePack ? { stylePackId: stylePack.id } : {}),
    }),
  ]);
  const timelineStylePack = stylePack ? await stylePackForTimeline(stylePack.id) : null;
  const storyboardTemplate = input.storyboardTemplateId?.trim()
    ? await getStoryboardTemplate(input.storyboardTemplateId.trim())
    : (
        await recommendStylePacks({
          text: script,
          aspect: manifest.format.aspect,
          limit: 1,
        })
      ).storyboardTemplate;
  if (!config.configured) {
    throw Object.assign(new Error('Agent model is not configured. Set base URL and model first.'), {
      statusCode: 409,
    });
  }
  const lockedShots = new Set(manifest.locks.shots);
  if (mode === 'resegment' && lockedShots.size > 0) {
    throw Object.assign(new Error('unlock all shots before allowing Agent re-segmentation'), {
      statusCode: 409,
    });
  }
  if (mode === 'resegment' && timeline.voice?.src) {
    throw Object.assign(new Error('Agent re-segmentation is blocked after audio has been attached'), {
      statusCode: 409,
    });
  }
  const run: AgentRun = {
    schema: 'openstudio.agent-run/1',
    id: uid(),
    projectId,
    intent: 'storyboard',
    mode,
    baseRevision: input.baseRevision,
    status: 'running',
    provider: {
      baseUrl: config.baseUrl,
      model: config.model,
    },
    input: {
      scriptHash: sha256(script),
      titleHash: sha256(manifest.title),
      shotIds: timeline.shots.map((shot) => shot.id),
      ...(stylePack ? { stylePackId: stylePack.id } : {}),
      ...(storyboardTemplate ? { storyboardTemplateId: storyboardTemplate.id } : {}),
    },
    attempts: 0,
    phase: 'queued',
    message: '等待 Agent',
    startedAt: now(),
  };
  const runRoot = join(runsRoot(store, projectId), run.id);
  await ensureDir(runRoot);
  await saveRun(store, run);
  emitRun(
    store,
    run,
    'context',
    `整理脚本、品牌、模板排序（${ranking.eligible[0]?.name ?? '无可用模板'}）${stylePack ? `、风格包（${stylePack.name}）` : ''}${storyboardTemplate ? `、母版（${storyboardTemplate.name}）` : ''}和容量上下文`,
    8,
  );

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt(mode) },
    {
      role: 'user',
      content: userPrompt({
        mode,
        title: manifest.title,
        script,
        timeline,
        brand,
        lockedShots: [...lockedShots],
        instructions: input.instructions?.trim().slice(0, 2000) ?? '',
        templates: templates.templates,
        ranking,
        referenceStructure: reference.structure,
        stylePack: stylePack ? compactStylePackForAgent(stylePack) : null,
        storyboardTemplate,
      }),
    },
  ];
  let raw = '';
  let parsed: AgentStoryboardOutput | null = null;
  let validationError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    run.attempts = attempt;
    emitRun(
      store,
      run,
      attempt === 1 ? 'generate' : 'repair',
      attempt === 1 ? '生成分镜方案' : '根据校验错误修复方案',
      attempt === 1 ? 24 : 58,
    );
    let completion: Awaited<ReturnType<typeof chatCompletion>>;
    try {
      completion = await chatCompletion(config, messages);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await failRun(store, run, 'Agent 模型调用失败', message);
      throw Object.assign(new Error(message), {
        statusCode: (error as { statusCode?: number }).statusCode ?? 502,
      });
    }
    raw = completion.content;
    run.usage = completion.usage;
    await fs.writeFile(join(runRoot, `attempt-${attempt}.txt`), raw, { mode: 0o600 });
    try {
      const value = jsonObject(raw);
      const schema = agentStoryboardOutputSchema.safeParse(value);
      if (!schema.success) {
        validationError = schema.error.issues
          .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
          .join('; ');
      } else {
        const errors = semanticErrors(schema.data, timeline, mode, script, lockedShots);
        if (errors.length) validationError = errors.join('; ');
        else {
          parsed = schema.data;
          validationError = '';
        }
      }
    } catch (error) {
      validationError = error instanceof Error ? error.message : String(error);
    }
    if (parsed) break;
    if (attempt === 1) {
      messages.push(
        { role: 'assistant', content: raw },
        {
          role: 'user',
          content: `上一次输出未通过校验：${validationError}\n请修正后重新输出完整 JSON 对象，只输出 JSON，不要解释。`,
        },
      );
    }
  }
  if (!parsed) {
    await failRun(store, run, 'Agent 输出未通过校验', validationError);
    throw Object.assign(new Error(`Agent storyboard failed validation: ${validationError}`), {
      statusCode: 422,
    });
  }

  emitRun(store, run, 'candidate', '创建隔离候选镜位', 82);
  let candidateId = '';
  try {
    const nextTimeline = buildTimeline(timeline, parsed, lockedShots, mode, timelineStylePack);
    const candidate = await store.createCandidate(projectId, {
      baseRevision: input.baseRevision,
      script,
      timeline: nextTimeline,
      shotIds: nextTimeline.shots.map((shot) => shot.id),
      origin: 'agent',
      agentRunId: run.id,
    });
    candidateId = candidate.id;
    run.status = 'ready';
    run.phase = 'ready';
    run.message = parsed.summary || 'Agent 分镜候选已生成';
    run.candidateId = candidate.id;
    run.outputHash = sha256(JSON.stringify(parsed));
    run.endedAt = now();
    emitRun(store, run, 'ready', run.message, 100);
    await saveRun(store, run);
    return {
      run,
      candidate,
      snapshot: await store.snapshot(projectId),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await failRun(store, run, '创建 Agent 候选失败', message);
    throw Object.assign(
      new Error(`Agent storyboard candidate failed: ${message}${candidateId ? ` (${candidateId})` : ''}`),
      { statusCode: 500 },
    );
  }
}
