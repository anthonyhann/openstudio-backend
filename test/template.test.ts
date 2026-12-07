import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ProjectStore } from '../src/project-store.js';

process.env.NODE_ENV = 'test';
process.env.OPENSTUDIO_ALLOW_MOCK = '1';

const TOKEN = 'test-token';

async function setup(): Promise<{ app: FastifyInstance; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-template-test-'));
  process.env.OPENSTUDIO_TEMPLATE_LIBRARY = join(root, 'template-library');
  const store = new ProjectStore(root);
  const app = await buildApp({ store, token: TOKEN });
  return { app, root };
}

async function api(app: FastifyInstance, method: string, url: string, body?: unknown) {
  const response = await app.inject({
    method: method as 'GET',
    url,
    headers: { 'x-openstudio-token': TOKEN },
    ...(body === undefined ? {} : { payload: body }),
  });
  let json: any = null;
  try {
    json = response.body ? JSON.parse(response.body) : null;
  } catch {
    json = response.body;
  }
  return { status: response.statusCode, json };
}

const MOTION_DOC = `# Signal Motion Template

A warm three-beat editorial motion study for a 9:16 explainer.

| Time | Segment |
| --- | --- |
| 0–2s | Hook |
| 2–4s | Evidence |
| 4–6s | Summary |

\`\`\`motion-demo
{
  "id": "sequence",
  "title": "Signal Motion Template",
  "duration": 6,
  "params": [
    { "key": "accent", "value": "#ff7a45" },
    { "key": "look", "value": "editorial" }
  ],
  "presets": [
    { "label": "Slide Right", "values": { "motion": "slide-right" } }
  ]
}
\`\`\`

The deck uses a slow slide-right reveal and hard cuts.
`;

test('Motion.md inspect, plan and prepare creates an isolated template candidate', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Motion.md 复刻测试',
    script: '第一拍抛问题。\n\n第二拍给证据。\n\n第三拍收结论。',
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.manifest.id;
  const document = { filename: 'signal-motion.md', content: MOTION_DOC };

  const inspected = await api(app, 'POST', `/api/v1/projects/${id}/templates/inspect`, {
    templateId: 'openmotion:doc',
    motionDoc: document,
  });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.json));
  assert.equal(inspected.json.status, 'ready');
  assert.equal(inspected.json.counts.timingRows, 3);
  assert.equal(inspected.json.counts.motionBlocks, 1);
  assert.equal(inspected.json.segments.length, 3);
  assert.equal(inspected.json.segments[1].visual.layout, 'evidence');
  assert.equal(inspected.json.segments[0].visual.look, 'editorial');
  assert.equal(inspected.json.segments[0].visual.motion.preset, 'slide-right');
  assert.ok(inspected.json.warnings.some((warning: string) => /runtime is not executed/i.test(warning)));

  const planned = await api(app, 'POST', `/api/v1/projects/${id}/templates/plan`, {
    templateId: 'openmotion:doc',
    baseRevision: created.json.manifest.currentRevision,
    motionDoc: document,
  });
  assert.equal(planned.status, 200, JSON.stringify(planned.json));
  assert.equal(planned.json.status, 'ready');
  assert.equal(planned.json.mapping.length, created.json.timeline.shots.length);
  assert.equal(planned.json.applyTiming, false);
  assert.ok(planned.json.sourceHash);

  const prepared = await api(app, 'POST', `/api/v1/projects/${id}/templates/prepare`, {
    templateId: 'openmotion:doc',
    baseRevision: created.json.manifest.currentRevision,
    motionDoc: document,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  assert.equal(prepared.json.candidate.origin, 'template');
  assert.equal(prepared.json.candidate.templateBinding.adapter, 'openmotion');
  assert.equal(prepared.json.candidate.templateBinding.planHash.length, 64);
  assert.equal(prepared.json.candidate.templateBinding.sourceHash, planned.json.sourceHash);
  assert.equal(prepared.json.snapshot.script, created.json.script);

  const accepted = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/candidates/${prepared.json.candidate.id}/accept`,
  );
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(accepted.json.script, created.json.script);
  assert.equal(accepted.json.timeline.duration, created.json.timeline.duration);
  assert.equal(accepted.json.timeline.shots[0].look, 'editorial');
  assert.equal(accepted.json.timeline.shots[0].motion.preset, 'slide-right');
  assert.equal(accepted.json.timeline.shots[0].caption, created.json.timeline.shots[0].caption);
  assert.equal(accepted.json.timeline.shots[1].layout, 'evidence');
  await app.close();
});

test('native TemplateDriver prepares a look candidate', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Native TemplateDriver',
    script: '第一镜。\n\n第二镜。',
  });
  const id = created.json.manifest.id;
  const inspected = await api(app, 'POST', `/api/v1/projects/${id}/templates/inspect`, {
    templateId: 'native:paper',
  });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.json));
  assert.equal(inspected.json.status, 'ready');
  assert.equal(inspected.json.adapter, 'native');

  const prepared = await api(app, 'POST', `/api/v1/projects/${id}/templates/prepare`, {
    templateId: 'native:paper',
    baseRevision: created.json.manifest.currentRevision,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  assert.equal(prepared.json.candidate.templateBinding.adapter, 'native');
  const accepted = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/candidates/${prepared.json.candidate.id}/accept`,
  );
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(accepted.json.timeline.shots.every((shot: any) => shot.look === 'paper'), true);
  await app.close();
});

test('Motion.md without visual signals is blocked explicitly', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '空模板',
    script: '没有视觉信号时不能伪造模板。',
  });
  const id = created.json.manifest.id;
  const document = {
    filename: 'empty.md',
    content: '# Empty Template\n\nOnly prose without visual vocabulary.',
  };
  const inspected = await api(app, 'POST', `/api/v1/projects/${id}/templates/inspect`, {
    templateId: 'openmotion:doc',
    motionDoc: document,
  });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.json));
  assert.equal(inspected.json.status, 'blocked');
  assert.equal(inspected.json.issues.some((issue: any) => issue.code === 'no-visual-signal'), true);

  const prepared = await api(app, 'POST', `/api/v1/projects/${id}/templates/prepare`, {
    templateId: 'openmotion:doc',
    baseRevision: created.json.manifest.currentRevision,
    motionDoc: document,
  });
  assert.equal(prepared.status, 409, JSON.stringify(prepared.json));
  assert.match(prepared.json.error, /no usable visual mapping/i);
  await app.close();
});

test('MotionGit template execution remains blocked without a driver', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'MotionGit 边界',
    script: '受保护模板不能伪装执行。',
  });
  const result = await api(
    app,
    'POST',
    `/api/v1/projects/${created.json.manifest.id}/templates/inspect`,
    { templateId: 'motiongit:unknown' },
  );
  assert.equal(result.status, 409, JSON.stringify(result.json));
  assert.match(result.json.error, /official helper/i);
  await app.close();
});

test('Motion.md templates can be saved to the local library and reused by id', async () => {
  const { app } = await setup();
  const document = { filename: 'signal-motion.md', content: MOTION_DOC };
  const imported = await api(app, 'POST', '/api/v1/templates/library/import', {
    motionDoc: document,
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.json));
  assert.match(imported.json.entry.templateId, /^openmotion:om-[0-9a-f]{12}$/);
  assert.equal(imported.json.entry.title, 'Signal Motion Template');

  const duplicate = await api(app, 'POST', '/api/v1/templates/library/import', {
    motionDoc: document,
  });
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.json));
  assert.equal(duplicate.json.entry.id, imported.json.entry.id);

  const library = await api(app, 'GET', '/api/v1/templates/library');
  assert.equal(library.status, 200, JSON.stringify(library.json));
  assert.equal(library.json.templates.length, 1);
  assert.equal(library.json.templates[0].id, imported.json.entry.id);

  const catalog = await api(app, 'GET', '/api/v1/templates');
  assert.equal(
    catalog.json.templates.some((template: any) => template.id === imported.json.entry.templateId),
    true,
  );

  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '模板库复用',
    script: '第一镜。\n\n第二镜。\n\n第三镜。',
  });
  const projectId = created.json.manifest.id;
  const inspected = await api(app, 'POST', `/api/v1/projects/${projectId}/templates/inspect`, {
    templateId: imported.json.entry.templateId,
  });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.json));
  assert.equal(inspected.json.status, 'ready');

  const prepared = await api(app, 'POST', `/api/v1/projects/${projectId}/templates/prepare`, {
    templateId: imported.json.entry.templateId,
    baseRevision: created.json.manifest.currentRevision,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  assert.equal(prepared.json.candidate.templateBinding.templateId, imported.json.entry.templateId);
  assert.equal(prepared.json.candidate.templateBinding.sourceHash, imported.json.entry.sourceHash);

  const deleted = await api(
    app,
    'DELETE',
    `/api/v1/templates/library/${imported.json.entry.id}`,
  );
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  const empty = await api(app, 'GET', '/api/v1/templates/library');
  assert.equal(empty.json.templates.length, 0);
  const missing = await api(app, 'POST', `/api/v1/projects/${projectId}/templates/inspect`, {
    templateId: imported.json.entry.templateId,
  });
  assert.equal(missing.status, 404, JSON.stringify(missing.json));
  await app.close();
});

test('template recommendations rank eligible candidates and explain blocked ones', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '模板推荐',
    script:
      '为什么大多数 AI 剪辑工具做不出可编辑的工程？\n\n' +
      '我把流程拆成脚本、分镜、配音、模板和封面五层。\n\n' +
      '真正关键的是镜头容量、时间线和人工签位。',
  });
  const id = created.json.manifest.id;
  const ranked = await api(app, 'GET', `/api/v1/projects/${id}/templates/recommendations`);
  assert.equal(ranked.status, 200, JSON.stringify(ranked.json));
  assert.equal(ranked.json.schema, 'openstudio.template-ranking/1');
  assert.equal(ranked.json.source, 'timeline');
  assert.equal(ranked.json.shotCount, created.json.timeline.shots.length);
  assert.ok(ranked.json.eligible.length >= 4, JSON.stringify(ranked.json.summary));
  assert.equal(ranked.json.summary.recommendedTemplateId, ranked.json.eligible[0].templateId);
  assert.ok(ranked.json.eligible[0].score >= ranked.json.eligible[1].score);
  assert.ok(ranked.json.eligible.every((item: any) => item.rank >= 1));
  assert.ok(ranked.json.eligible[0].reasons.length > 0);
  assert.ok(
    ranked.json.blocked.some((item: any) =>
      item.issues.some((issue: any) => issue.code === 'template-source-required'),
    ),
  );
  await app.close();
});

test('a selected style pack biases template ranking toward its native look', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '风格包模板排序',
    script: '第一段讲一个历史故事。\n\n第二段给出一段原文。\n\n第三段回到今天的观众。',
  });
  const id = created.json.manifest.id;
  const base = await api(app, 'GET', `/api/v1/projects/${id}/templates/recommendations`);
  assert.equal(base.status, 200, JSON.stringify(base.json));
  const basePaper = base.json.eligible.find((item: any) => item.templateId === 'native:paper');
  assert.ok(basePaper);

  const styled = await api(
    app,
    'GET',
    `/api/v1/projects/${id}/templates/recommendations?stylePackId=${encodeURIComponent('vk:paper')}`,
  );
  assert.equal(styled.status, 200, JSON.stringify(styled.json));
  assert.equal(styled.json.eligible[0].look, 'paper');
  assert.match(styled.json.eligible[0].reasons.join(' '), /水墨纸本/);
  assert.ok(styled.json.eligible[0].score > basePaper.score);
  await app.close();
});

test('shot capacity is a hard filter for prepare and G3', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '容量硬门',
    script: '第一镜。\n\n第二镜。',
  });
  const id = created.json.manifest.id;
  const timeline = structuredClone(created.json.timeline);
  timeline.shots[0].title = '一个明显超过画面标题容量的超长标题'.repeat(3);
  timeline.shots[0].body = '这是一段明显超过正文容量的文字'.repeat(12);
  timeline.shots[0].caption = '这是一段明显超过字幕容量的逐字稿'.repeat(6);
  const updated = await api(app, 'POST', `/api/v1/projects/${id}/timeline`, {
    baseRevision: created.json.manifest.currentRevision,
    timeline,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.json));

  const ranked = await api(app, 'GET', `/api/v1/projects/${id}/templates/recommendations`);
  assert.equal(ranked.status, 200, JSON.stringify(ranked.json));
  assert.equal(ranked.json.eligible.length, 0);
  assert.ok(ranked.json.summary.overflowShots >= 1);
  const nativeBlocked = ranked.json.blocked.find((item: any) => item.adapter === 'native');
  assert.ok(nativeBlocked);
  assert.ok(
    nativeBlocked.issues.some((issue: any) =>
      ['title-overflow', 'body-overflow', 'caption-overflow'].includes(issue.code),
    ),
  );

  const prepared = await api(app, 'POST', `/api/v1/projects/${id}/templates/prepare`, {
    templateId: 'native:signal',
    baseRevision: updated.json.manifest.currentRevision,
  });
  assert.equal(prepared.status, 409, JSON.stringify(prepared.json));
  assert.equal(prepared.json.code, 'TEMPLATE_CAPACITY_BLOCKED');

  const gate = await api(app, 'POST', `/api/v1/projects/${id}/gates/G3/run`, {});
  assert.equal(gate.status, 200, JSON.stringify(gate.json));
  assert.equal(gate.json.status, 'fail');
  assert.ok(
    gate.json.checks.some(
      (check: any) => check.name === `capacity:${timeline.shots[0].id}` && check.status === 'fail',
    ),
  );
  await app.close();
});

test('auto-fit splits overflowing shots without changing narration or total duration', async () => {
  const { app } = await setup();
  const narration =
    '这是第一句用于验证自动拆镜不会删除文稿。'.repeat(6);
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '自动适配',
    script: narration,
  });
  const id = created.json.manifest.id;
  const timeline = structuredClone(created.json.timeline);
  const source = timeline.shots[0];
  timeline.shots = [
    {
      ...source,
      id: 's1',
      t0: 0,
      t1: 8,
      title: '一个明显超过标题容量的超长标题'.repeat(3),
      body: '一段明显超过正文容量的屏幕文字'.repeat(10),
      caption: narration,
    },
  ];
  timeline.duration = 8;
  const updated = await api(app, 'POST', `/api/v1/projects/${id}/timeline`, {
    baseRevision: created.json.manifest.currentRevision,
    timeline,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.json));

  const fitted = await api(app, 'POST', `/api/v1/projects/${id}/templates/auto-fit`, {
    baseRevision: updated.json.manifest.currentRevision,
    templateId: 'native:signal',
  });
  assert.equal(fitted.status, 200, JSON.stringify(fitted.json));
  assert.equal(fitted.json.report.status, 'ready', JSON.stringify(fitted.json.report));
  assert.equal(fitted.json.report.before.overflowShots, 1);
  assert.ok(fitted.json.report.after.shots > 1);
  assert.ok(fitted.json.report.after.splitShots >= 1);
  assert.ok(Math.abs(fitted.json.report.after.duration - 8) < 0.002);
  assert.ok(fitted.json.candidate);
  assert.equal(fitted.json.candidate.origin, 'template');
  assert.equal(fitted.json.candidate.templateBinding.adapter, 'native');
  assert.equal(fitted.json.candidate.templateBinding.planHash.length, 64);
  const split = fitted.json.report.splits.find((item: any) => item.sourceShotId === 's1');
  assert.equal(split.split, true);
  assert.ok(split.childShotIds.length > 1);

  const accepted = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/candidates/${fitted.json.candidate.id}/accept`,
  );
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.ok(Math.abs(accepted.json.timeline.duration - 8) < 0.002);
  assert.equal(accepted.json.timeline.shots.length, split.childShotIds.length);
  const acceptedById = new Map(
    accepted.json.timeline.shots.map((shot: any) => [shot.id, shot]),
  );
  const rejoined = split.childShotIds
    .map((shotId: string) => acceptedById.get(shotId)?.caption ?? '')
    .join('')
    .replace(/\s+/g, '');
  assert.equal(rejoined, narration.replace(/\s+/g, ''));

  const gate = await api(app, 'POST', `/api/v1/projects/${id}/gates/G3/run`, {});
  assert.equal(gate.status, 200, JSON.stringify(gate.json));
  assert.equal(gate.json.status, 'pass', JSON.stringify(gate.json.checks));
  await app.close();
});

test('auto-fit blocks when the shot is too short to split safely', async () => {
  const { app } = await setup();
  const narration =
    '这是第一句用于验证自动拆镜不会删除文稿。'.repeat(6);
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '无法适配',
    script: narration,
  });
  const id = created.json.manifest.id;
  const timeline = structuredClone(created.json.timeline);
  timeline.shots = [
    {
      ...timeline.shots[0],
      id: 's1',
      t0: 0,
      t1: 2,
      caption: narration,
      body: '一段明显超过正文容量的屏幕文字'.repeat(10),
    },
  ];
  timeline.duration = 2;
  const updated = await api(app, 'POST', `/api/v1/projects/${id}/timeline`, {
    baseRevision: created.json.manifest.currentRevision,
    timeline,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.json));

  const fitted = await api(app, 'POST', `/api/v1/projects/${id}/templates/auto-fit`, {
    baseRevision: updated.json.manifest.currentRevision,
    templateId: 'native:signal',
  });
  assert.equal(fitted.status, 200, JSON.stringify(fitted.json));
  assert.equal(fitted.json.report.status, 'blocked');
  assert.equal(fitted.json.candidate, null);
  assert.ok(
    fitted.json.report.issues.some((issue: any) => issue.code === 'insufficient-time'),
  );
  await app.close();
});

test('native templates remain eligible outside 9:16', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '横屏模板',
    script: '横屏第一段讲判断。\n\n横屏第二段给证据。\n\n横屏第三段收行动。',
    format: { aspect: '16:9' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.manifest.format.aspect, '16:9');
  const id = created.json.manifest.id;
  const catalog = await api(app, 'GET', '/api/v1/templates');
  const native = catalog.json.templates.find((template: any) => template.id === 'native:signal');
  assert.ok(native.aspect.includes('16:9'));

  const ranked = await api(app, 'GET', `/api/v1/projects/${id}/templates/recommendations`);
  assert.equal(ranked.status, 200, JSON.stringify(ranked.json));
  assert.ok(ranked.json.eligible.length >= 4, JSON.stringify(ranked.json.summary));
  assert.equal(
    ranked.json.blocked.some((item: any) =>
      item.issues.some((issue: any) => issue.code === 'aspect-unsupported'),
    ),
    false,
  );

  const prepared = await api(app, 'POST', `/api/v1/projects/${id}/templates/prepare`, {
    templateId: 'native:signal',
    baseRevision: created.json.manifest.currentRevision,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  assert.equal(prepared.json.candidate.origin, 'template');
  await app.close();
});
