import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ProjectStore } from '../src/project-store.js';
import { launchBrowser } from '../src/render.js';
import { TaskQueue } from '../src/task-queue.js';
import { run } from '../src/util.js';

process.env.NODE_ENV = 'test';
process.env.OPENSTUDIO_ALLOW_MOCK = '1';

const TOKEN = 'test-token';

async function setup(): Promise<{ app: FastifyInstance; store: ProjectStore; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-test-'));
  const store = new ProjectStore(root);
  const app = await buildApp({ store, token: TOKEN });
  return { app, store, root };
}

async function api(app: FastifyInstance, method: string, url: string, body?: unknown) {
  const response = await app.inject({
    method: method as 'GET',
    url,
    headers: { 'x-openstudio-token': TOKEN },
    ...(body === undefined ? {} : { payload: body }),
  });
  const text = response.body;
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: response.statusCode, json };
}

test('create project, freeze script without invalidating the cut, and reject a stale revision', async () => {
  const { app, root } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'OpenStudio 测试片',
    script: '第一句讲清楚问题。\n\n第二句给出证据。\n\n第三句告诉观众怎么做。',
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.manifest.title, 'OpenStudio 测试片');
  assert.ok(created.json.timeline.shots.length >= 3);
  assert.match(created.json.previewUrl, /\/preview/);

  const id = created.json.manifest.id;
  const frozen = await api(app, 'POST', `/api/v1/projects/${id}/freeze`, {
    baseRevision: created.json.manifest.currentRevision,
  });
  assert.equal(frozen.status, 200, JSON.stringify(frozen.json));
  assert.ok(frozen.json.manifest.frozen.scriptHash);
  assert.equal(frozen.json.manifest.currentRevision, created.json.manifest.currentRevision);

  const updated = await api(app, 'POST', `/api/v1/projects/${id}/script`, {
    baseRevision: frozen.json.manifest.currentRevision,
    script: '这份修改来自当前版本。',
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.json));
  const stale = await api(app, 'POST', `/api/v1/projects/${id}/script`, {
    baseRevision: frozen.json.manifest.currentRevision,
    script: '这份修改来自旧版本。',
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'revision conflict');
  await app.close();
  assert.ok(root);
});

test('candidate can be created on a fresh revision and accepted atomically', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '候选测试',
    script: '旧的第一句。\n\n旧的第二句。',
  });
  const id = created.json.manifest.id;
  const candidate = await api(app, 'POST', `/api/v1/projects/${id}/candidates`, {
    baseRevision: created.json.manifest.currentRevision,
    script: '新的第一句。\n\n新的第二句。\n\n新的第三句。',
    shotIds: ['s1', 's2', 's3'],
  });
  assert.equal(candidate.status, 200, JSON.stringify(candidate.json));
  assert.equal(candidate.json.status, 'ready');

  const accepted = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/candidates/${candidate.json.id}/accept`,
  );
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.match(accepted.json.script, /新的第一句/);
  assert.notEqual(accepted.json.manifest.currentRevision, created.json.manifest.currentRevision);
  await app.close();
});

test('human and agent edit different shots through the operation gateway, while locks and conflicts still block', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '并发合并测试',
    script: '第一镜。\n\n第二镜。',
  });
  const id = created.json.manifest.id;
  const initialRevision = created.json.manifest.currentRevision;
  const first = created.json.timeline.shots[0];
  const second = created.json.timeline.shots[1];

  const human = await api(app, 'POST', '/api/v1/operations', {
    projectId: id,
    baseRevision: initialRevision,
    scope: 'direct',
    actor: { kind: 'human', id: 'owner' },
    intent: 'human edits shot one',
    ops: [
      {
        op: 'shot.update',
        target: `shot:${first.id}`,
        before: { title: first.title },
        after: { title: '人手改过的第一镜' },
      },
    ],
  });
  assert.equal(human.status, 200, JSON.stringify(human.json));

  const agent = await api(app, 'POST', '/api/v1/operations', {
    projectId: id,
    baseRevision: initialRevision,
    scope: 'direct',
    actor: { kind: 'agent', id: 'mcp-agent' },
    intent: 'agent edits shot two',
    ops: [
      {
        op: 'shot.update',
        target: `shot:${second.id}`,
        before: { title: second.title },
        after: { title: 'Agent 改过的第二镜', look: 'terminal' },
      },
    ],
  });
  assert.equal(agent.status, 200, JSON.stringify(agent.json));
  assert.equal(agent.json.snapshot.timeline.shots[0].title, '人手改过的第一镜');
  assert.equal(agent.json.snapshot.timeline.shots[1].title, 'Agent 改过的第二镜');
  assert.equal(agent.json.snapshot.timeline.shots[1].look, 'terminal');

  const conflict = await api(app, 'POST', '/api/v1/operations', {
    projectId: id,
    baseRevision: initialRevision,
    scope: 'direct',
    actor: { kind: 'agent', id: 'mcp-agent' },
    intent: 'stale edit',
    ops: [
      {
        op: 'shot.update',
        target: `shot:${first.id}`,
        before: { title: first.title },
        after: { title: '基于旧标题的覆盖' },
      },
    ],
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error, 'operation conflict');

  const current = await api(app, 'GET', `/api/v1/projects/${id}`);
  const locked = await api(app, 'POST', `/api/v1/projects/${id}/locks`, {
    baseRevision: current.json.manifest.currentRevision,
    locks: { shots: [first.id] },
  });
  assert.equal(locked.status, 200, JSON.stringify(locked.json));
  const lockedAgent = await api(app, 'POST', '/api/v1/operations', {
    projectId: id,
    baseRevision: locked.json.manifest.currentRevision,
    scope: 'direct',
    actor: { kind: 'agent', id: 'mcp-agent' },
    intent: 'agent tries locked shot',
    ops: [
      {
        op: 'shot.update',
        target: `shot:${first.id}`,
        before: { title: '人手改过的第一镜' },
        after: { title: '不应写入' },
      },
    ],
  });
  assert.equal(lockedAgent.status, 409);
  assert.match(lockedAgent.json.error, /locked shots/);
  await app.close();
});

test('a direct edit can be undone as a new revision', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '撤销测试',
    script: '原句一。\n\n原句二。',
  });
  const id = created.json.manifest.id;
  const originalTitle = created.json.timeline.shots[0].title;
  const timeline = structuredClone(created.json.timeline);
  timeline.shots[0].title = '被改过的第一镜';
  const changed = await api(app, 'POST', `/api/v1/projects/${id}/timeline`, {
    baseRevision: created.json.manifest.currentRevision,
    timeline,
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  assert.equal(changed.json.timeline.shots[0].title, '被改过的第一镜');

  const undone = await api(app, 'POST', `/api/v1/projects/${id}/undo`, {
    baseRevision: changed.json.manifest.currentRevision,
  });
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal(undone.json.timeline.shots[0].title, originalTitle);
  assert.notEqual(undone.json.manifest.currentRevision, changed.json.manifest.currentRevision);
  assert.match(undone.json.operations[0].intent, /^undo /);
  await app.close();
});

test('cloud voice adapters use the configured key, return provider word timings and never fall back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-voice-'));
  const mp3 = join(root, 'tone.mp3');
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=0.6',
    '-c:a',
    'libmp3lame',
    mp3,
  ]);
  const audio = await readFile(mp3);
  const catalogFile = join(root, 'voices.json');
  await writeFile(
    catalogFile,
    JSON.stringify([
      {
        id: 'eleven:test',
        provider: 'elevenlabs',
        voiceId: 'v-eleven',
        model: 'eleven_v4',
        kind: 'preset',
        name: 'Eleven test',
        language: 'zh-CN',
        tags: [],
        description: 'test',
        capabilities: { wordTimings: true, cloning: true },
        authSource: 'user-key',
      },
      {
        id: 'inworld:test',
        provider: 'inworld',
        voiceId: 'v-inworld',
        model: 'inworld-tts-2',
        kind: 'preset',
        name: 'Inworld test',
        language: 'zh-CN',
        tags: [],
        description: 'test',
        capabilities: { wordTimings: true, cloning: true },
        authSource: 'user-key',
      },
    ]),
  );
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url?.startsWith('/v1/text-to-speech/')) {
      response.end(
        JSON.stringify({
          audio_base64: audio.toString('base64'),
          alignment: {
            characters: ['你', '好', '，', '世', '界'],
            character_start_times_seconds: [0, 0.12, 0.24, 0.3, 0.45],
            character_end_times_seconds: [0.12, 0.24, 0.3, 0.45, 0.6],
          },
        }),
      );
      return;
    }
    if (request.url === '/tts/v1/voice') {
      response.end(
        JSON.stringify({
          audioContent: audio.toString('base64'),
          timestampInfo: {
            wordAlignment: {
              words: ['你好', '世界'],
              wordStartTimeSeconds: [0, 0.32],
              wordEndTimeSeconds: [0.3, 0.6],
            },
          },
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  process.env.OPENSTUDIO_VOICE_CATALOG = catalogFile;
  process.env.OPENSTUDIO_ELEVENLABS_URL = base;
  process.env.OPENSTUDIO_INWORLD_URL = base;
  process.env.ELEVENLABS_API_KEY = 'test-eleven-key';
  process.env.INWORLD_API_KEY = 'test-inworld-key';
  try {
    const { app, store } = await setup();
    const created = await api(app, 'POST', '/api/v1/projects', {
      title: '云端配音测试',
      script: '你好，世界。',
    });
    const id = created.json.manifest.id;
    const providers = await api(app, 'GET', '/api/v1/voice/providers');
    assert.equal(providers.json.providers.find((provider: any) => provider.id === 'elevenlabs').configured, true);
    assert.equal(providers.json.providers.find((provider: any) => provider.id === 'inworld').configured, true);

    for (const voiceTemplateId of ['eleven:test', 'inworld:test']) {
      const synthesized = await api(app, 'POST', `/api/v1/projects/${id}/voice/synthesize`, {
        baseRevision: (await api(app, 'GET', `/api/v1/projects/${id}`)).json.manifest.currentRevision,
        text: '你好，世界。',
        voiceTemplateId,
      });
      assert.equal(synthesized.status, 200, JSON.stringify(synthesized.json));
      assert.equal(synthesized.json.take.timingSource, 'provider');
      assert.ok(synthesized.json.take.wordTimingsPath.endsWith('.vtt'));
      const vtt = await readFile(
        store.path(id, synthesized.json.take.wordTimingsPath),
        'utf8',
      );
      assert.match(vtt, /WEBVTT/);
    }
    await app.close();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.OPENSTUDIO_VOICE_CATALOG;
    delete process.env.OPENSTUDIO_ELEVENLABS_URL;
    delete process.env.OPENSTUDIO_INWORLD_URL;
    delete process.env.ELEVENLABS_API_KEY;
    delete process.env.INWORLD_API_KEY;
  }
});

test('a cloud voice without a configured key fails explicitly instead of falling back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-voice-missing-'));
  const catalogFile = join(root, 'voices.json');
  await writeFile(
    catalogFile,
    JSON.stringify([
      {
        id: 'eleven:missing',
        provider: 'elevenlabs',
        voiceId: 'v-missing',
        model: 'eleven_v4',
        kind: 'preset',
        name: 'Missing key',
        language: 'zh-CN',
        tags: [],
        description: 'test',
        capabilities: { wordTimings: true, cloning: true },
        authSource: 'user-key',
      },
    ]),
  );
  process.env.OPENSTUDIO_VOICE_CATALOG = catalogFile;
  process.env.OPENSTUDIO_SECRETS_FILE = join(root, 'secrets.json');
  delete process.env.ELEVENLABS_API_KEY;
  delete process.env.OPENSTUDIO_ELEVENLABS_KEY;
  try {
    const { app } = await setup();
    const created = await api(app, 'POST', '/api/v1/projects', {
      title: '缺 Key 测试',
      script: '这一句不应该被悄悄换声。',
    });
    const id = created.json.manifest.id;
    const synthesized = await api(app, 'POST', `/api/v1/projects/${id}/voice/synthesize`, {
      baseRevision: created.json.manifest.currentRevision,
      text: created.json.script,
      voiceTemplateId: 'eleven:missing',
    });
    assert.equal(synthesized.status, 409, JSON.stringify(synthesized.json));
    assert.match(synthesized.json.error, /key is not configured/);
    await app.close();
  } finally {
    delete process.env.OPENSTUDIO_VOICE_CATALOG;
    delete process.env.OPENSTUDIO_SECRETS_FILE;
  }
});

test('heavy tasks run one at a time in queue order', async () => {
  const queue = new TaskQueue();
  const order: string[] = [];
  const first = queue.run('render', async () => {
    order.push('render:start');
    await new Promise((resolve) => setTimeout(resolve, 30));
    order.push('render:end');
  });
  const second = queue.run('voice', async () => {
    order.push('voice:start');
    order.push('voice:end');
  });
  await Promise.all([first, second]);
  assert.deepEqual(order, ['render:start', 'render:end', 'voice:start', 'voice:end']);
  assert.equal(queue.status().busy, false);
});

test('reference import, scene detection, keyframes, Vision OCR and contact sheet', { timeout: 120_000 }, async () => {
  const { app, store } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '参考片分析测试',
    script: '参考片只用于结构分析。',
  });
  const id = created.json.manifest.id;
  const root = store.projectDir(id);
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 540, height: 960 }, deviceScaleFactor: 1 });
  try {
    for (const [index, background, color, text, top] of [
      [1, '#101820', '#ffffff', 'REF ONE', 390],
      [2, '#d86a32', '#ffffff', 'REF TWO', 520],
      [3, '#e8dfc8', '#111111', 'REF THREE', 250],
    ] as const) {
      await page.setContent(
        `<!doctype html><style>html,body{margin:0;width:100%;height:100%;background:${background};overflow:hidden}div{position:absolute;left:0;right:0;top:${top}px;text-align:center;color:${color};font:700 76px Arial}</style><div>${text}</div>`,
      );
      await page.screenshot({ path: join(root, `fixture-${index}.png`) });
    }
  } finally {
    await browser.close();
  }
  const fixture = join(root, 'reference-fixture.mp4');
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-loop',
    '1',
    '-t',
    '2',
    '-i',
    join(root, 'fixture-1.png'),
    '-loop',
    '1',
    '-t',
    '2',
    '-i',
    join(root, 'fixture-2.png'),
    '-loop',
    '1',
    '-t',
    '2',
    '-i',
    join(root, 'fixture-3.png'),
    '-filter_complex',
    '[0:v][1:v][2:v]concat=n=3:v=1:a=0,format=yuv420p[v]',
    '-map',
    '[v]',
    '-r',
    '30',
    '-c:v',
    'libx264',
    '-movflags',
    '+faststart',
    fixture,
  ]);
  const bytes = await readFile(fixture);
  const uploaded = await app.inject({
    method: 'POST',
    url: `/api/v1/projects/${id}/reference/import`,
    headers: {
      'x-openstudio-token': TOKEN,
      'content-type': 'application/octet-stream',
      'x-openstudio-filename': 'reference-fixture.mp4',
    },
    payload: bytes,
  });
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  const source = JSON.parse(uploaded.body).source;
  assert.equal(source.width, 540);
  assert.equal(source.height, 960);
  assert.equal(source.aspect, '9:16');
  assert.ok(source.sha256);
  const replaceWithoutForce = await app.inject({
    method: 'POST',
    url: `/api/v1/projects/${id}/reference/import`,
    headers: {
      'x-openstudio-token': TOKEN,
      'content-type': 'application/octet-stream',
      'x-openstudio-filename': 'reference-fixture.mp4',
    },
    payload: bytes,
  });
  assert.equal(replaceWithoutForce.statusCode, 409);

  const analyzed = await api(app, 'POST', `/api/v1/projects/${id}/reference/analyze`, {
    threshold: 0.28,
    minShotSeconds: 0.6,
  });
  assert.equal(analyzed.status, 200, JSON.stringify(analyzed.json));
  const analysis = analyzed.json.analysis;
  assert.equal(analysis.shots.length, 3, JSON.stringify(analysis.cutTimes));
  assert.ok(Math.abs(analysis.shots[0].t0 - 0) < 0.01);
  assert.ok(Math.abs(analysis.shots[0].t1 - 2) < 0.06);
  assert.ok(Math.abs(analysis.shots[1].t1 - 4) < 0.06);
  assert.ok(Math.abs(analysis.shots[2].t1 - 6) < 0.06);
  assert.equal(analysis.shots[0].keyframes.length, 3);
  assert.equal(analysis.shots[0].frames.length, 3);
  assert.match(analysis.shots[0].text.join(' '), /REF ONE/i);
  assert.match(analysis.shots[1].text.join(' '), /REF TWO/i);
  assert.match(analysis.shots[2].text.join(' '), /REF THREE/i);
  assert.equal(analysis.shots[0].layout.textBlockCount, 1);
  assert.ok(analysis.shots[0].layout.palette.length >= 1);
  assert.equal(analysis.shots[0].motion.preset, 'hold');
  assert.equal(analysis.shots[0].motion.direction, 'none');
  assert.equal(analysis.shots[0].motion.transitionIn, 'cut');
  assert.ok(await readFile(store.path(id, analysis.contactSheet)));

  const report = await api(app, 'GET', `/api/v1/projects/${id}/reference/report`);
  assert.equal(report.status, 200);
  assert.match(report.json.report, /Reference analysis/);
  assert.match(report.json.report, /REF ONE/);
  const snapshot = await api(app, 'GET', `/api/v1/projects/${id}`);
  assert.equal(snapshot.json.reference.analysis.shots.length, 3);

  const rewritten = await api(app, 'POST', `/api/v1/projects/${id}/script`, {
    baseRevision: created.json.manifest.currentRevision,
    script: '参考片先拆镜头。\n\n节奏跟着画面走。\n\n结构再交给口播。',
  });
  assert.equal(rewritten.status, 200, JSON.stringify(rewritten.json));
  const planned = await api(app, 'POST', `/api/v1/projects/${id}/reference/plan`, {
    baseRevision: rewritten.json.manifest.currentRevision,
  });
  assert.equal(planned.status, 200, JSON.stringify(planned.json));
  assert.equal(planned.json.plan.shots.length, 3);
  assert.equal(planned.json.plan.shots[0].referenceShotIds[0], 'r1');
  assert.equal(planned.json.plan.shots[0].visual.look, 'signal');
  assert.equal(planned.json.plan.shots[1].visual.look, 'editorial');
  assert.equal(planned.json.plan.shots[2].visual.look, 'paper');
  assert.equal(planned.json.plan.shots[0].visual.motion.preset, 'hold');
  assert.equal(planned.json.plan.shots[0].visual.motion.sourcePreset, 'hold');
  assert.ok(planned.json.plan.shots[0].visual.lookScores.length >= 4);
  assert.equal(planned.json.plan.shots[0].target.t0, 0);
  assert.ok(Math.abs(planned.json.plan.shots[2].target.t1 - 6) < 0.01);
  assert.ok(planned.json.candidate, JSON.stringify(planned.json));
  assert.equal(planned.json.candidate.status, 'ready');
  assert.equal(planned.json.candidate.origin, 'reference');
  assert.ok(planned.json.candidate.referencePlanHash);
  assert.equal(planned.json.plan.shots.every((shot: any) => shot.capacity.overflow), false);
  assert.ok(planned.json.snapshot.reference.plan);
  assert.equal(planned.json.structureReport.schema, 'openstudio.reference-structure/1');
  assert.equal(planned.json.structureReport.summary.shotCount, 3);
  assert.equal(planned.json.structureReport.shots.length, 3);
  assert.equal(planned.json.structureReport.summary.motionMatchRate, 1);
  assert.ok(['pass', 'review', 'fail'].includes(planned.json.structureReport.status));
  assert.ok(planned.json.structureReport.summary.meanScore > 0.5);
  assert.ok(planned.json.snapshot.reference.structure);
  assert.ok(await readFile(store.path(id, 'reference', 'structure-report.json')));
  const ranking = await api(
    app,
    'GET',
    `/api/v1/projects/${id}/templates/recommendations?source=plan`,
  );
  assert.equal(ranking.status, 200, JSON.stringify(ranking.json));
  assert.equal(ranking.json.source, 'reference-plan');
  assert.equal(ranking.json.shotCount, 3);
  assert.equal(ranking.json.sourcePlanHash, planned.json.candidate.referencePlanHash);
  assert.ok(ranking.json.eligible.length > 0, JSON.stringify(ranking.json.summary));
  assert.ok(
    await readFile(
      store.path(id, '.studio', 'candidates', planned.json.candidate.id, 'film.html'),
      'utf8',
    ),
  );

  const structure = await api(app, 'GET', `/api/v1/projects/${id}/reference/structure-report`);
  assert.equal(structure.status, 200, JSON.stringify(structure.json));
  assert.equal(
    structure.json.planSha256,
    planned.json.structureReport.planSha256,
  );

  const storedPlan = await api(app, 'GET', `/api/v1/projects/${id}/reference/plan`);
  assert.equal(storedPlan.status, 200);
  assert.equal(storedPlan.json.candidateId, planned.json.candidate.id);
  const reusedPlan = await api(app, 'POST', `/api/v1/projects/${id}/reference/plan`, {
    baseRevision: rewritten.json.manifest.currentRevision,
  });
  assert.equal(reusedPlan.status, 200, JSON.stringify(reusedPlan.json));
  assert.equal(reusedPlan.json.candidate.id, planned.json.candidate.id);
  assert.equal(
    reusedPlan.json.structureReport.planSha256,
    planned.json.structureReport.planSha256,
  );
  const forcedPlan = await api(app, 'POST', `/api/v1/projects/${id}/reference/plan`, {
    baseRevision: rewritten.json.manifest.currentRevision,
    force: true,
  });
  assert.equal(forcedPlan.status, 200, JSON.stringify(forcedPlan.json));
  assert.notEqual(forcedPlan.json.candidate.id, planned.json.candidate.id);
  assert.equal(
    forcedPlan.json.snapshot.candidates.find((candidate: any) => candidate.id === planned.json.candidate.id).status,
    'rejected',
  );
  const ungatedAccept = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/candidates/${forcedPlan.json.candidate.id}/accept`,
  );
  assert.equal(ungatedAccept.status, 409, JSON.stringify(ungatedAccept.json));
  assert.match(ungatedAccept.json.error, /comparison and owner signoff/);

  const fidelity = await api(app, 'POST', `/api/v1/projects/${id}/reference/compare`, {});
  assert.equal(fidelity.status, 200, JSON.stringify(fidelity.json));
  assert.equal(fidelity.json.fidelity.report.status, 'pass', JSON.stringify(fidelity.json.fidelity.report));
  assert.equal(fidelity.json.fidelity.report.checks.every((check: any) => check.status === 'pass'), true);
  assert.equal(fidelity.json.fidelity.report.shots.length, 3);
  assert.equal(fidelity.json.fidelity.report.shots[0].motion.presetMatch, true);
  assert.equal(fidelity.json.fidelity.report.metrics.motionPresetMatchRate, 1);
  assert.equal(fidelity.json.fidelity.report.metrics.transitionMatchRate, 1);
  assert.ok(await readFile(store.path(id, fidelity.json.fidelity.report.comparisonSheet)));
  assert.ok(await readFile(store.path(id, 'reference/evidence/motion.json')));
  assert.equal(fidelity.json.fidelity.signoff, null);

  const referenceSignoff = await api(app, 'POST', `/api/v1/projects/${id}/reference/signoff`, {
    statement: 'I reviewed every reference/candidate pair and accept the structural mapping.',
    actorId: 'owner',
  });
  assert.equal(referenceSignoff.status, 200, JSON.stringify(referenceSignoff.json));
  assert.equal(referenceSignoff.json.fidelity.signoff.reportId, fidelity.json.fidelity.report.id);

  const accepted = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/candidates/${forcedPlan.json.candidate.id}/accept`,
  );
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(accepted.json.timeline.shots.length, 3);
  assert.deepEqual(accepted.json.timeline.shots[0].reference.referenceShotIds, ['r1']);
  assert.equal(accepted.json.timeline.shots[0].motion.preset, 'hold');
  const acceptedCandidate = accepted.json.candidates.find(
    (candidate: any) => candidate.id === forcedPlan.json.candidate.id,
  );
  assert.equal(acceptedCandidate.status, 'accepted');
  assert.equal(acceptedCandidate.acceptedRevision, accepted.json.manifest.currentRevision);
  await app.close();
});

test('reference import rejects a non-9:16 source', async () => {
  const { app, store, root } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '错误画幅参考片',
    script: '画幅不对时应该明确阻断。',
  });
  const id = created.json.manifest.id;
  const file = join(root, 'square.mp4');
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x320:rate=30:duration=1',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    file,
  ]);
  const bytes = await readFile(file);
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/projects/${id}/reference/import`,
    headers: {
      'x-openstudio-token': TOKEN,
      'content-type': 'application/octet-stream',
      'x-openstudio-filename': 'square.mp4',
    },
    payload: bytes,
  });
  assert.equal(response.statusCode, 400);
  assert.match(JSON.parse(response.body).error, /9:16/);
  assert.equal((await store.readReference(id)).source, null);
  await app.close();
});

test('end-to-end talking-head cut: mock voice, render, cover, gates, prediction and package', { timeout: 180_000 }, async () => {
  const { app, store } = await setup();
  const script = [
    '这不是一个自动生成器，而是一个能让人和 Agent 一起工作的片场。',
    '第一，脚本先冻结，任何改动都会让下游全部失效。',
    '第二，配音的时间会重新排分镜，而不是让画面硬追文本。',
    '第三，封面不是发布包的附件，而是终渲之后必须人工签字的节点。',
    'OpenStudio 把每次修改、每个闸门和每份证据留在同一个工程里。',
  ].join('\n\n');
  const created = await api(app, 'POST', '/api/v1/projects', { title: 'OpenStudio 人机共编', script });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.manifest.id;
  let revision = created.json.manifest.currentRevision;

  const frozen = await api(app, 'POST', `/api/v1/projects/${id}/freeze`, { baseRevision: revision });
  assert.equal(frozen.status, 200, JSON.stringify(frozen.json));
  revision = frozen.json.manifest.currentRevision;

  const catalog = await api(app, 'GET', '/api/v1/voice/catalog');
  assert.equal(catalog.status, 200);
  const mock = catalog.json.voices.find((voice: any) => voice.provider === 'mock');
  assert.ok(mock, 'mock voice must be explicit in test mode');

  const voiced = await api(app, 'POST', `/api/v1/projects/${id}/voice/synthesize`, {
    baseRevision: revision,
    text: script,
    voiceTemplateId: mock.id,
  });
  assert.equal(voiced.status, 200, JSON.stringify(voiced.json));
  assert.ok(voiced.json.take.audioPath);
  revision = voiced.json.snapshot.manifest.currentRevision;

  const revisionBeforeApproval = revision;
  const approved = await api(app, 'POST', `/api/v1/projects/${id}/voice/takes/${voiced.json.take.id}/approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.manifest.currentRevision, revisionBeforeApproval);
  revision = approved.json.manifest.currentRevision;

  const previews = await api(app, 'POST', `/api/v1/projects/${id}/previews`, {});
  assert.equal(previews.status, 200, JSON.stringify(previews.json));
  assert.ok(previews.json.files.length >= 3);
  const previewReview = await api(app, 'POST', `/api/v1/projects/${id}/previews/review`, {
    actorId: 'owner',
  });
  assert.equal(previewReview.status, 200, JSON.stringify(previewReview.json));

  const rendered = await api(app, 'POST', `/api/v1/projects/${id}/render`, { fps: 4 });
  assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
  assert.equal(rendered.json.status, 'completed', JSON.stringify(rendered.json));
  assert.ok(rendered.json.outputHash);

  const gate0 = await api(app, 'POST', `/api/v1/projects/${id}/gates/G0/run`);
  assert.equal(gate0.json.status, 'pass', JSON.stringify(gate0.json));
  const gate1 = await api(app, 'POST', `/api/v1/projects/${id}/gates/G1/run`);
  assert.equal(gate1.json.status, 'pass', JSON.stringify(gate1.json));
  const gate2 = await api(app, 'POST', `/api/v1/projects/${id}/gates/G2/run`);
  assert.equal(gate2.json.status, 'pass', JSON.stringify(gate2.json));
  const gate3 = await api(app, 'POST', `/api/v1/projects/${id}/gates/G3/run`);
  assert.equal(gate3.json.status, 'pass', JSON.stringify(gate3.json));
  const gate4 = await api(app, 'POST', `/api/v1/projects/${id}/gates/G4/run`);
  assert.equal(gate4.json.status, 'pass', JSON.stringify(gate4.json));
  const gate5 = await api(app, 'POST', `/api/v1/projects/${id}/gates/G5/run`);
  assert.equal(gate5.json.status, 'pass', JSON.stringify(gate5.json));
  const gate6 = await api(app, 'POST', `/api/v1/projects/${id}/gates/G6/run`);
  assert.equal(gate6.json.status, 'pass', JSON.stringify(gate6.json));

  const generated = await api(app, 'POST', `/api/v1/projects/${id}/covers`, {});
  assert.equal(generated.status, 200, JSON.stringify(generated.json));
  assert.equal(generated.json.covers.length, 6);
  const main = generated.json.covers.find((cover: any) => cover.platform === 'xiaohongshu');
  assert.ok(main?.checks?.passed, JSON.stringify(main));
  const selected = await api(app, 'POST', `/api/v1/projects/${id}/covers/select`, {
    main: main.id,
    byPlatform: Object.fromEntries(generated.json.covers.map((cover: any) => [cover.platform, cover.id])),
    actorId: 'owner',
  });
  assert.equal(selected.status, 200, JSON.stringify(selected.json));
  revision = selected.json.manifest.currentRevision;

  const gate7 = await api(app, 'POST', `/api/v1/projects/${id}/gates/G7/run`);
  assert.equal(gate7.json.status, 'pass', JSON.stringify(gate7.json));

  const beforeSign = await api(app, 'POST', `/api/v1/projects/${id}/gates/G8/run`);
  assert.equal(beforeSign.json.status, 'fail', JSON.stringify(beforeSign.json));
  const signed = await api(app, 'POST', `/api/v1/projects/${id}/gates/G8/signoff`, {
    statement: 'I watched the final cut, listened to the mix and approve this revision.',
    actorId: 'owner',
  });
  assert.equal(signed.status, 200, JSON.stringify(signed.json));
  const gate8 = await api(app, 'POST', `/api/v1/projects/${id}/gates/G8/run`);
  assert.equal(gate8.json.status, 'pass', JSON.stringify(gate8.json));

  const prediction = await api(app, 'POST', `/api/v1/projects/${id}/content/predict`, {
    rubricVersion: 'v0',
    confidence: 'cold-start',
    prediction: {
      bucket: '1000-5000',
      probability: [0.15, 0.35, 0.35, 0.13, 0.02],
      reason: 'A focused workflow story with a clear transformation.',
    },
  });
  assert.equal(prediction.status, 200, JSON.stringify(prediction.json));
  assert.ok(prediction.json.coverHash);

  const duplicate = await api(app, 'POST', `/api/v1/projects/${id}/content/predict`, {
    rubricVersion: 'v0',
    confidence: 'cold-start',
    prediction: { bucket: 'changed' },
  });
  assert.equal(duplicate.status, 409);

  const pkg = await api(app, 'POST', `/api/v1/projects/${id}/publish/package`, {
    platforms: ['douyin', 'xiaohongshu', 'bilibili', 'youtube'],
  });
  assert.equal(pkg.status, 200, JSON.stringify(pkg.json));
  assert.ok(pkg.json.manifest);
  const packageFile = join(pkg.json.path, 'publish.json');
  assert.equal((await store.readContent(id)).publishPackage, pkg.json.path);
  assert.ok(packageFile);

  const wrongTitle = await api(app, 'POST', `/api/v1/projects/${id}/covers/${main.id}`, {
    title: '这是一行故意超过十二个字的封面主句\n这是另一行也超过十二个字的句子',
    lookId: 'paper',
    at: 1.25,
  });
  assert.equal(wrongTitle.status, 200, JSON.stringify(wrongTitle.json));
  assert.equal(wrongTitle.json.variant.checks.passed, false);
  assert.ok(wrongTitle.json.variant.checks.lintErrors.length > 0);

  const corrected = await api(app, 'POST', `/api/v1/projects/${id}/covers/${main.id}`, {
    title: 'OpenStudio 人机共编',
    subtitle: '封面是终渲后的独立节点。',
    lookId: 'paper',
    at: 1.25,
  });
  assert.equal(corrected.status, 200, JSON.stringify(corrected.json));
  assert.equal(corrected.json.variant.checks.passed, true, JSON.stringify(corrected.json.variant.checks));
  const afterCoverEdit = await api(app, 'GET', `/api/v1/projects/${id}`);
  assert.equal(afterCoverEdit.json.covers.selection, null);

  const gateAfterCoverEdit = await api(app, 'POST', `/api/v1/projects/${id}/gates/G7/run`);
  assert.equal(gateAfterCoverEdit.json.status, 'fail', JSON.stringify(gateAfterCoverEdit.json));

  const selectedAgain = await api(app, 'POST', `/api/v1/projects/${id}/covers/select`, {
    main: main.id,
    byPlatform: {},
    actorId: 'owner',
  });
  assert.equal(selectedAgain.status, 200, JSON.stringify(selectedAgain.json));
  const gate7Again = await api(app, 'POST', `/api/v1/projects/${id}/gates/G7/run`);
  assert.equal(gate7Again.json.status, 'pass', JSON.stringify(gate7Again.json));

  const stalePackage = await api(app, 'POST', `/api/v1/projects/${id}/publish/package`, {
    platforms: ['douyin'],
  });
  assert.equal(stalePackage.status, 409);
  assert.match(stalePackage.json.error, /owner signoff/);

  const resign = await api(app, 'POST', `/api/v1/projects/${id}/gates/G8/signoff`, {
    statement: 'I approve the corrected cover.',
    actorId: 'owner',
  });
  assert.equal(resign.status, 200, JSON.stringify(resign.json));
  const stalePredictionPackage = await api(app, 'POST', `/api/v1/projects/${id}/publish/package`, {
    platforms: ['douyin'],
  });
  assert.equal(stalePredictionPackage.status, 409);
  assert.match(stalePredictionPackage.json.error, /prediction is stale/);

  const newPrediction = await api(app, 'POST', `/api/v1/projects/${id}/content/predict`, {
    rubricVersion: 'v0',
    confidence: 'cold-start',
    prediction: { bucket: '1000-5000', reason: 'new cover, new blind bet' },
  });
  assert.equal(newPrediction.status, 200, JSON.stringify(newPrediction.json));
  const correctedPackage = await api(app, 'POST', `/api/v1/projects/${id}/publish/package`, {
    platforms: ['douyin'],
  });
  assert.equal(correctedPackage.status, 200, JSON.stringify(correctedPackage.json));

  const familyPackage = await api(app, 'POST', `/api/v1/projects/${id}/platform-matrix/package`, {
    platforms: ['douyin', 'channels', 'xiaohongshu'],
  });
  assert.equal(familyPackage.status, 200, JSON.stringify(familyPackage.json));
  assert.equal(familyPackage.json.manifest.schema, 'openstudio.family-publish-package/1');
  assert.equal(familyPackage.json.manifest.projects.length, 1);
  assert.equal(
    familyPackage.json.manifest.platforms.douyin.projectId,
    id,
  );
  assert.ok(
    await readFile(
      join(familyPackage.json.path, 'platforms', 'douyin', 'video.mp4'),
    ),
  );
  assert.ok(
    await readFile(
      join(familyPackage.json.path, 'platforms', 'douyin', 'cover.png'),
    ),
  );
  const platformMetadata = JSON.parse(
    await readFile(
      join(familyPackage.json.path, 'platforms', 'douyin', 'metadata.json'),
      'utf8',
    ),
  ) as { schema: string; project: { id: string }; video: { width: number } };
  assert.equal(platformMetadata.schema, 'openstudio.platform-release/1');
  assert.equal(platformMetadata.project.id, id);
  const latestFamily = await api(
    app,
    'GET',
    `/api/v1/projects/${id}/platform-matrix/package`,
  );
  assert.equal(latestFamily.status, 200, JSON.stringify(latestFamily.json));
  assert.equal(latestFamily.json.package.path, familyPackage.json.path);

  const scriptChange = await api(app, 'POST', `/api/v1/projects/${id}/script`, {
    baseRevision: correctedPackage.json.manifest.project.revision,
    script: `${script}\n\n再改一个字。`,
  });
  assert.equal(scriptChange.status, 200, JSON.stringify(scriptChange.json));
  const gate1After = await api(app, 'POST', `/api/v1/projects/${id}/gates/G1/run`);
  assert.equal(gate1After.json.status, 'fail', JSON.stringify(gate1After.json));
  const gate5After = await api(app, 'POST', `/api/v1/projects/${id}/gates/G5/run`);
  assert.equal(gate5After.json.status, 'fail', JSON.stringify(gate5After.json));
  const gate7After = await api(app, 'POST', `/api/v1/projects/${id}/gates/G7/run`);
  assert.equal(gate7After.json.status, 'fail', JSON.stringify(gate7After.json));
  const gate8After = await api(app, 'POST', `/api/v1/projects/${id}/gates/G8/run`);
  assert.equal(gate8After.json.status, 'fail', JSON.stringify(gate8After.json));
  await app.close();
});
