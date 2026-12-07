import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { Shot } from '../contract.js';
import { nativeShotSchema, type NativeShotSpec } from '../native-shot.js';
import { applyNativeShot } from '../native-shot-service.js';
import type { ProjectStore } from '../project-store.js';
import { recommendTemplates, type TemplateRankingReport } from '../template-ranking.js';
import { ensureDir, now, sha256, uid } from '../util.js';
import { chatCompletion, type ChatMessage } from './client.js';
import { readAgentConfig } from './config.js';
import { agentRunSchema, type AgentRun } from './contract.js';
import {
  emitRun,
  failRun,
  jsonObject,
  saveRun,
} from './storyboard.js';
import {
  compactStylePackForAgent,
  getStylePack,
  stylePackForTimeline,
} from '../style-packs/service.js';

function systemPrompt() {
  return `你是 OpenStudio 的原生代码镜头设计师。只返回一个 JSON 对象，不要 Markdown，不要解释。

你会收到一个锁定镜头，必须为它设计一个可确定渲染的 Native Shot DSL。输出必须是：
{
  "schema": "openstudio.native-shot/1",
  "summary": "一句话说明版式判断",
  "background": { "kind": "gradient", "colors": ["#112233", "#445566"], "angle": 150 },
  "layers": [
    {
      "id": "title",
      "kind": "text",
      "box": { "x": 0.06, "y": 0.2, "w": 0.86, "h": 0.3 },
      "text": "屏幕标题",
      "color": "#f6f2ea",
      "fontSize": 78,
      "fontWeight": 780,
      "align": "left",
      "lineHeight": 1.08,
      "enter": "rise",
      "delay": 0.05,
      "duration": 0.6
    }
  ]
}

硬约束：
- layers 1–16 个，只能是 text / shape / line / badge。
- box 的 x/y 必须在 0–1，w/h 至少 0.002，x+w 和 y+h 不能超过 1.02。
- 文本层不能为空，单层 text 最多 180 个字符；不得使用 HTML、脚本或外部资源。
- 不得引入镜头原文和完整脚本中没有的数字、百分比、结论或承诺。
- 口播稿 caption 不得改写；title/body 只用于屏幕排版。
- 不执行任意 JavaScript；所有图层由服务端安全渲染。
- 画面必须适合中文 9:16，优先使用现有 look 的配色和模板推荐风格。
- 如果输入包含 stylePack，把它作为视觉语法约束：优先使用其 preferredLook、accent、palette、motionGrammar 和 avoid；不得为了风格引入原文没有的事实。
- 不确定时减少图层，不要堆装饰。失败会触发一次修复重试。`;
}

function compactTemplate(item: TemplateRankingReport['eligible'][number]) {
  return {
    templateId: item.templateId,
    name: item.name,
    look: item.look ?? null,
    score: item.score,
    status: item.status,
    reasons: item.reasons,
    capacity: item.capacity ?? null,
    currentShot: item.shots.find((shot) => shot.status !== 'fit') ?? null,
  };
}

function userPrompt(input: {
  projectTitle: string;
  script: string;
  shot: Shot;
  brand: Record<string, unknown>;
  ranking: TemplateRankingReport;
  structure: Awaited<ReturnType<ProjectStore['readReference']>>['structure'];
  instructions: string;
  stylePack: ReturnType<typeof compactStylePackForAgent> | null;
}) {
  return JSON.stringify(
    {
      task: '为当前镜头生成一个 Native Shot DSL 方案',
      project: { title: input.projectTitle, aspect: '9:16', language: 'zh' },
      operatorInstructions: input.instructions || null,
      brand: input.brand,
      shot: {
        id: input.shot.id,
        duration: input.shot.t1 - input.shot.t0,
        title: input.shot.title,
        body: input.shot.body,
        caption: input.shot.caption,
        kicker: input.shot.kicker,
        look: input.shot.look,
        layout: input.shot.layout,
        accent: input.shot.accent,
        reference: input.shot.reference ?? null,
      },
      templateRetrieval: {
        source: input.ranking.source,
        recommendedTemplateId: input.ranking.summary.recommendedTemplateId,
        eligible: input.ranking.eligible.slice(0, 4).map(compactTemplate),
        blocked: input.ranking.blocked.slice(0, 3).map(compactTemplate),
      },
      referenceStructure: input.structure
        ? {
            status: input.structure.status,
            summary: input.structure.summary,
            findings: input.structure.findings,
            shot: input.structure.shots.find((shot) => shot.targetShotId === input.shot.id) ?? null,
          }
        : null,
      stylePack: input.stylePack,
      fullScript: input.script,
      note: '只返回 native-shot JSON；不要返回分镜列表或解释。',
    },
    null,
    2,
  );
}

function numericTokens(value: string) {
  return value.match(/\d+(?:\.\d+)?%?/gu) ?? [];
}

function semanticErrors(spec: NativeShotSpec, shot: Shot, script: string) {
  const errors: string[] = [];
  const textLayers = spec.layers.filter(
    (layer) => layer.kind === 'text' || layer.kind === 'badge',
  );
  if (!textLayers.length) errors.push('at least one text or badge layer is required');
  const allowedNumbers = new Set(
    numericTokens(`${shot.kicker}${shot.title}${shot.body}${shot.caption}${script}`),
  );
  for (const layer of textLayers) {
    for (const token of numericTokens(layer.text ?? '')) {
      if (!allowedNumbers.has(token)) {
        errors.push(`layer ${layer.id} introduces unsupported number ${token}`);
      }
    }
  }
  return errors;
}

export async function generateAgentNativeShot(
  store: ProjectStore,
  projectId: string,
  input: {
    baseRevision: string;
    shotId: string;
    instructions?: string;
    stylePackId?: string;
  },
) {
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
  const [script, timeline, brand, reference, ranking, config] = await Promise.all([
    store.readScript(projectId),
    store.readTimeline(projectId),
    store.readBrand(projectId),
    store.readReference(projectId),
    recommendTemplates(store, projectId, {
      source: 'auto',
      ...(stylePack ? { stylePackId: stylePack.id } : {}),
    }),
    readAgentConfig(),
  ]);
  const timelineStylePack = stylePack ? await stylePackForTimeline(stylePack.id) : undefined;
  if (!config.configured) {
    throw Object.assign(new Error('Agent model is not configured. Set base URL and model first.'), {
      statusCode: 409,
    });
  }
  if (timeline.custom) {
    throw Object.assign(new Error('Agent native shot is not available for custom film projects'), {
      statusCode: 409,
    });
  }
  const shot = timeline.shots.find((item) => item.id === input.shotId);
  if (!shot) throw Object.assign(new Error('shot not found'), { statusCode: 404 });
  if (manifest.locks.shots.includes(shot.id)) {
    throw Object.assign(new Error(`shot ${shot.id} is locked; unlock it before Agent native shot`), {
      statusCode: 409,
    });
  }

  const run: AgentRun = {
    schema: 'openstudio.agent-run/1',
    id: uid(),
    projectId,
    intent: 'native-shot',
    shotId: shot.id,
    mode: 'treatment',
    baseRevision: input.baseRevision,
    status: 'running',
    provider: { baseUrl: config.baseUrl, model: config.model },
    input: {
      scriptHash: sha256(script),
      titleHash: sha256(manifest.title),
      shotIds: [shot.id],
      ...(stylePack ? { stylePackId: stylePack.id } : {}),
    },
    attempts: 0,
    phase: 'queued',
    message: '等待 Agent',
    startedAt: now(),
  };
  const runRoot = join(store.path(projectId, '.studio', 'agent', 'runs'), run.id);
  await ensureDir(runRoot);
  await saveRun(store, run);
  emitRun(
    store,
    run,
    'context',
    `整理 ${shot.id} 的模板、容量${stylePack ? `、风格包（${stylePack.name}）` : ''}和结构上下文`,
    8,
  );

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt() },
    {
      role: 'user',
      content: userPrompt({
        projectTitle: manifest.title,
        script,
        shot,
        brand,
        ranking,
        structure: reference.structure,
        instructions: input.instructions?.trim().slice(0, 2000) ?? '',
        stylePack: stylePack ? compactStylePackForAgent(stylePack) : null,
      }),
    },
  ];
  let spec: NativeShotSpec | null = null;
  let validationError = '';
  let raw = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    run.attempts = attempt;
    emitRun(
      store,
      run,
      attempt === 1 ? 'generate' : 'repair',
      attempt === 1 ? '生成 Native Shot DSL' : '根据校验错误修复 DSL',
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
      const parsed = nativeShotSchema.safeParse(jsonObject(raw));
      if (!parsed.success) {
        validationError = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
          .join('; ');
      } else {
        const errors = semanticErrors(parsed.data, shot, script);
        if (errors.length) validationError = errors.join('; ');
        else {
          spec = parsed.data;
          validationError = '';
        }
      }
    } catch (error) {
      validationError = error instanceof Error ? error.message : String(error);
    }
    if (spec) break;
    if (attempt === 1) {
      messages.push(
        { role: 'assistant', content: raw },
        {
          role: 'user',
          content: `上一次输出未通过 Native Shot 校验：${validationError}\n请修正后重新输出完整 JSON 对象，只输出 JSON。`,
        },
      );
    }
  }
  if (!spec) {
    await failRun(store, run, 'Agent Native Shot 未通过校验', validationError);
    throw Object.assign(new Error(`Agent native shot failed validation: ${validationError}`), {
      statusCode: 422,
    });
  }
  emitRun(store, run, 'candidate', '创建原生代码镜头候选', 82);
  try {
    const result = await applyNativeShot(store, projectId, {
      baseRevision: input.baseRevision,
      shotId: shot.id,
      spec,
      actor: { kind: 'agent', id: 'agent' },
      ...(timelineStylePack ? { stylePack: timelineStylePack } : {}),
    });
    run.status = 'ready';
    run.phase = 'ready';
    run.message = spec.summary || 'Agent Native Shot 候选已生成';
    run.candidateId = result.candidate.id;
    run.outputHash = sha256(JSON.stringify(spec));
    run.endedAt = now();
    emitRun(store, run, 'ready', run.message, 100);
    await saveRun(store, run);
    return {
      run: agentRunSchema.parse(run),
      spec,
      candidate: result.candidate,
      snapshot: result.snapshot,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await failRun(store, run, '创建 Agent Native Shot 候选失败', message);
    throw Object.assign(new Error(`Agent native shot candidate failed: ${message}`), {
      statusCode: (error as { statusCode?: number }).statusCode ?? 500,
    });
  }
}
