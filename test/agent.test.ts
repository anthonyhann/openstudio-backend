import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ProjectStore } from '../src/project-store.js';
import { autoNativeShotForShot } from '../src/native-shot.js';

process.env.NODE_ENV = 'test';
process.env.OPENSTUDIO_ALLOW_MOCK = '1';

const TOKEN = 'test-token';

async function setup(): Promise<{ app: FastifyInstance; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-agent-test-'));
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

function agentOutput(timeline: any, suffix = '') {
  const looks = ['signal', 'editorial', 'paper', 'terminal'];
  const layouts = ['statement', 'evidence', 'list', 'quote'];
  return {
    summary: `Agent 分镜方案${suffix}`,
    shots: timeline.shots.map((shot: any, index: number) => ({
      id: shot.id,
      title: `Agent 标题${index + 1}${suffix}`,
      body: `Agent 为第${index + 1}镜给出的解释文案。`,
      kicker: `0${index + 1} / AGENT`,
      look: looks[index % looks.length]!,
      layout: layouts[index % layouts.length]!,
      accent: ['#ff7a45', '#ffd166', '#5eead4', '#8ab4ff'][index % 4]!,
      duration: Math.max(1.5, shot.t1 - shot.t0),
    })),
  };
}

function resegmentOutput(script: string) {
  return {
    summary: '重新分为问题段与行动段。',
    shots: [
      {
        id: 'part-a',
        narration: '第一句。',
        title: '先给问题',
        body: '让观众马上知道要解决什么。',
        kicker: '01 / RESEGMENT',
        look: 'signal',
        layout: 'statement',
        duration: 2.5,
      },
      {
        id: 'part-b',
        narration: '第二句。\n\n第三句。',
        title: '再给行动',
        body: '证据之后收束为下一步。',
        kicker: '02 / RESEGMENT',
        look: 'editorial',
        layout: 'list',
        duration: 3.5,
      },
    ],
  };
}

async function mockProvider(
  responses: Array<(request: Record<string, unknown>) => unknown>,
) {
  let calls = 0;
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (request: IncomingMessage, reply: ServerResponse) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    requests.push(body);
    const response = responses[Math.min(calls, responses.length - 1)]!;
    calls++;
    const content = response(body);
    reply.writeHead(200, { 'content-type': 'application/json' });
    reply.end(
      JSON.stringify({
        choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }],
        usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mock provider did not bind');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function setProvider(baseUrl: string) {
  process.env.OPENSTUDIO_AGENT_BASE_URL = baseUrl;
  process.env.OPENSTUDIO_AGENT_MODEL = 'test-model';
}

function clearProvider() {
  delete process.env.OPENSTUDIO_AGENT_BASE_URL;
  delete process.env.OPENSTUDIO_AGENT_MODEL;
  delete process.env.OPENSTUDIO_AGENT_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_MODEL;
}

test('agent storyboard creates an isolated candidate without changing script', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 分镜测试',
    script: '第一段讲清问题。\n\n第二段给出证据。\n\n第三段告诉观众行动。',
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.manifest.id;
  const output = agentOutput(created.json.timeline);
  const provider = await mockProvider([() => output]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/storyboard`, {
      baseRevision: created.json.manifest.currentRevision,
      instructions: '节奏更紧，保留三段结构。',
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.run.status, 'ready');
    assert.equal(result.json.run.attempts, 1);
    assert.equal(result.json.candidate.origin, 'agent');
    assert.equal(result.json.candidate.agentRunId, result.json.run.id);
    assert.equal(result.json.snapshot.script, created.json.script);
    assert.equal(result.json.snapshot.timeline.shots.length, created.json.timeline.shots.length);
    assert.equal(result.json.snapshot.timeline.shots[0].reference, undefined);
    assert.match(result.json.candidate.diff.join(' '), /title/);
    assert.equal(provider.requests.length, 1);

    const runs = await api(app, 'GET', `/api/v1/projects/${id}/agent/runs`);
    assert.equal(runs.status, 200, JSON.stringify(runs.json));
    assert.equal(runs.json.runs[0].id, result.json.run.id);

    const accepted = await api(
      app,
      'POST',
      `/api/v1/projects/${id}/candidates/${result.json.candidate.id}/accept`,
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.equal(accepted.json.timeline.shots[0].title, 'Agent 标题1');
    assert.equal(accepted.json.timeline.shots[0].look, 'signal');
    assert.equal(accepted.json.script, created.json.script);
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent storyboard receives a style pack and persists it on acceptance', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '风格包分镜',
    script: '第一段提出熵的反差。\n\n第二段用一个数轴解释。\n\n第三段回到手机屏幕。',
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.manifest.id;
  const output = agentOutput(created.json.timeline, ' · 深色数学');
  for (const shot of output.shots) delete (shot as { accent?: string }).accent;
  const provider = await mockProvider([() => output]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/storyboard`, {
      baseRevision: created.json.manifest.currentRevision,
      stylePackId: 'vk:darkmath',
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.run.input.stylePackId, 'vk:darkmath');
    assert.equal(result.json.run.input.storyboardTemplateId, 'vk:A');
    const context = (
      provider.requests[0]!.messages as Array<{ role: string; content: string }>
    ).find((message) => message.role === 'user')?.content ?? '';
    assert.match(context, /stylePack/);
    assert.match(context, /vk:darkmath/);
    assert.match(context, /preferredLook/);
    assert.match(context, /motionGrammar/);
    assert.match(context, /storyboardTemplate/);
    assert.match(context, /猜谜概念片/);
    const accepted = await api(
      app,
      'POST',
      `/api/v1/projects/${id}/candidates/${result.json.candidate.id}/accept`,
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.equal(accepted.json.timeline.stylePack.id, 'vk:darkmath');
    assert.equal(accepted.json.timeline.stylePack.nativeLook, 'signal');
    assert.equal(accepted.json.timeline.stylePack.license, 'MIT');
    assert.equal(accepted.json.timeline.shots[0].accent, accepted.json.timeline.stylePack.accent);
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent storyboard repairs one invalid schema response', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 修复测试',
    script: '第一拍建立问题。\n\n第二拍给出判断。',
  });
  const id = created.json.manifest.id;
  const valid = agentOutput(created.json.timeline, ' · 修复后');
  const provider = await mockProvider([
    () => ({ summary: 'missing shots' }),
    () => valid,
  ]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/storyboard`, {
      baseRevision: created.json.manifest.currentRevision,
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.run.attempts, 2);
    assert.equal(result.json.candidate.origin, 'agent');
    assert.match(result.json.candidate.diff.join(' '), /title/);
    assert.equal(provider.requests.length, 2);
    const second = provider.requests[1]!.messages as Array<{ role: string; content: string }>;
    assert.match(second.at(-1)?.content ?? '', /未通过校验/);
    const accepted = await api(
      app,
      'POST',
      `/api/v1/projects/${id}/candidates/${result.json.candidate.id}/accept`,
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.match(accepted.json.timeline.shots[0].title, /修复后/);
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent storyboard receives ranked template context and repairs capacity overflow', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 容量修复',
    script: '第一段讲问题。\n\n第二段给证据。\n\n第三段收行动。',
  });
  const id = created.json.manifest.id;
  const overflow = agentOutput(created.json.timeline, ' · 容量失败');
  overflow.shots[0].body = '这是一段明显超过单镜正文容量的解释文字。'.repeat(8);
  const valid = agentOutput(created.json.timeline, ' · 容量修复后');
  const provider = await mockProvider([
    () => overflow,
    () => valid,
  ]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/storyboard`, {
      baseRevision: created.json.manifest.currentRevision,
      instructions: '优先使用模板排序里的第一候选。',
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.run.attempts, 2);
    assert.equal(provider.requests.length, 2);
    const firstMessages = provider.requests[0]!.messages as Array<{ role: string; content: string }>;
    const context = firstMessages.find((message) => message.role === 'user')?.content ?? '';
    assert.match(context, /templateRetrieval/);
    assert.match(context, /eligible/);
    assert.match(context, /capacity/);
    const repairMessages = provider.requests[1]!.messages as Array<{ role: string; content: string }>;
    assert.match(repairMessages.at(-1)?.content ?? '', /capacity|容量|超出/i);
    const accepted = await api(
      app,
      'POST',
      `/api/v1/projects/${id}/candidates/${result.json.candidate.id}/accept`,
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.match(accepted.json.timeline.shots[0].title, /容量修复后/);
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent native shot returns a validated DSL candidate', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 原生镜头',
    script: '第一镜交给 Agent 设计。\n\n第二镜保持不变。',
  });
  const id = created.json.manifest.id;
  const shot = created.json.timeline.shots[0];
  const spec = autoNativeShotForShot(shot);
  spec.summary = 'Agent 为第一镜生成原生图层';
  const provider = await mockProvider([() => spec]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/native-shot`, {
      baseRevision: created.json.manifest.currentRevision,
      shotId: shot.id,
      instructions: '做成强对比的知识卡。',
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.run.intent, 'native-shot');
    assert.equal(result.json.run.shotId, shot.id);
    assert.equal(result.json.candidate.origin, 'agent');
    assert.equal(result.json.spec.schema, 'openstudio.native-shot/1');
    assert.ok(result.json.spec.layers.length > 0);

    const accepted = await api(
      app,
      'POST',
      `/api/v1/projects/${id}/candidates/${result.json.candidate.id}/accept`,
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    const acceptedShot = accepted.json.timeline.shots.find((item: any) => item.id === shot.id);
    assert.equal(acceptedShot.visual.nativeShot.schema, 'openstudio.native-shot/1');
    const gate = await api(app, 'POST', `/api/v1/projects/${id}/gates/G3/run`, {});
    assert.equal(gate.json.status, 'pass', JSON.stringify(gate.json.checks));
    const runs = await api(app, 'GET', `/api/v1/projects/${id}/agent/runs`);
    assert.equal(runs.json.runs[0].intent, 'native-shot');
    assert.equal(runs.json.runs[0].shotId, shot.id);
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent native shot receives a style pack and binds it to the candidate', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 风格原生镜头',
    script: '第一镜用深色数学风解释。\n\n第二镜保持不变。',
  });
  const id = created.json.manifest.id;
  const shot = created.json.timeline.shots[0];
  const spec = autoNativeShotForShot(shot);
  spec.summary = '深色数学风原生图层';
  const provider = await mockProvider([() => spec]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/native-shot`, {
      baseRevision: created.json.manifest.currentRevision,
      shotId: shot.id,
      stylePackId: 'vk:darkmath',
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.run.input.stylePackId, 'vk:darkmath');
    const context = (
      provider.requests[0]!.messages as Array<{ role: string; content: string }>
    ).find((message) => message.role === 'user')?.content ?? '';
    assert.match(context, /stylePack/);
    assert.match(context, /深色数学/);
    assert.match(context, /motionGrammar/);
    const accepted = await api(
      app,
      'POST',
      `/api/v1/projects/${id}/candidates/${result.json.candidate.id}/accept`,
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.equal(accepted.json.timeline.stylePack.id, 'vk:darkmath');
    assert.equal(accepted.json.timeline.stylePack.license, 'MIT');
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent native shot rejects invented numbers and repairs once', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 原生修复',
    script: '第一镜没有百分比。\n\n第二镜。',
  });
  const id = created.json.manifest.id;
  const shot = created.json.timeline.shots[0];
  const invalid = autoNativeShotForShot(shot);
  invalid.layers[0]!.text = '100% 提升';
  const valid = autoNativeShotForShot(shot);
  valid.summary = '修复后的原生镜头';
  const provider = await mockProvider([() => invalid, () => valid]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/native-shot`, {
      baseRevision: created.json.manifest.currentRevision,
      shotId: shot.id,
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.run.attempts, 2);
    assert.equal(provider.requests.length, 2);
    const second = provider.requests[1]!.messages as Array<{ role: string; content: string }>;
    assert.match(second.at(-1)?.content ?? '', /unsupported number 100%/);
    assert.match(result.json.spec.summary, /修复后/);
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent native shot is blocked for a locked shot before calling the model', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 原生锁定',
    script: '第一镜锁定。\n\n第二镜。',
  });
  const id = created.json.manifest.id;
  const shotId = created.json.timeline.shots[0].id;
  const locked = await api(app, 'POST', `/api/v1/projects/${id}/locks`, {
    baseRevision: created.json.manifest.currentRevision,
    locks: { shots: [shotId] },
  });
  assert.equal(locked.status, 200, JSON.stringify(locked.json));
  const provider = await mockProvider([() => ({})]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/native-shot`, {
      baseRevision: locked.json.manifest.currentRevision,
      shotId,
    });
    assert.equal(result.status, 409, JSON.stringify(result.json));
    assert.match(result.json.error, /locked/i);
    assert.equal(provider.requests.length, 0);
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent storyboard fails explicitly when no model is configured', async () => {
  const { app, root } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 未配置',
    script: '没有模型时不能伪造候选。',
  });
  const previousHome = process.env.OPENSTUDIO_HOME;
  const previousConfig = process.env.OPENSTUDIO_AGENT_CONFIG;
  process.env.OPENSTUDIO_HOME = root;
  process.env.OPENSTUDIO_AGENT_CONFIG = join(root, 'missing-agent.json');
  try {
    clearProvider();
    const result = await api(
      app,
      'POST',
      `/api/v1/projects/${created.json.manifest.id}/agent/storyboard`,
      { baseRevision: created.json.manifest.currentRevision },
    );
    assert.equal(result.status, 409, JSON.stringify(result.json));
    assert.match(result.json.error, /not configured/i);
    const runs = await api(app, 'GET', `/api/v1/projects/${created.json.manifest.id}/agent/runs`);
    assert.equal(runs.json.runs.length, 0);
  } finally {
    if (previousHome === undefined) delete process.env.OPENSTUDIO_HOME;
    else process.env.OPENSTUDIO_HOME = previousHome;
    if (previousConfig === undefined) delete process.env.OPENSTUDIO_AGENT_CONFIG;
    else process.env.OPENSTUDIO_AGENT_CONFIG = previousConfig;
    await app.close();
  }
});

test('agent storyboard preserves locked shots', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 锁定测试',
    script: '第一镜锁住。\n\n第二镜可以改。\n\n第三镜也可以改。',
  });
  const id = created.json.manifest.id;
  const firstShot = created.json.timeline.shots[0];
  const locked = await api(app, 'POST', `/api/v1/projects/${id}/locks`, {
    baseRevision: created.json.manifest.currentRevision,
    locks: { shots: [firstShot.id] },
  });
  assert.equal(locked.status, 200, JSON.stringify(locked.json));
  const output = agentOutput(created.json.timeline);
  const provider = await mockProvider([() => output]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/storyboard`, {
      baseRevision: locked.json.manifest.currentRevision,
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    const accepted = await api(
      app,
      'POST',
      `/api/v1/projects/${id}/candidates/${result.json.candidate.id}/accept`,
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.equal(accepted.json.timeline.shots[0].title, firstShot.title);
    assert.equal(accepted.json.timeline.shots[1].title, 'Agent 标题2');
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent storyboard can resegment only with exact full-script coverage', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 重分段',
    script: '第一句。\n\n第二句。\n\n第三句。',
  });
  const id = created.json.manifest.id;
  const provider = await mockProvider([() => resegmentOutput(created.json.script)]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/storyboard`, {
      baseRevision: created.json.manifest.currentRevision,
      mode: 'resegment',
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.run.mode, 'resegment');
    assert.equal(result.json.candidate.origin, 'agent');
    const accepted = await api(
      app,
      'POST',
      `/api/v1/projects/${id}/candidates/${result.json.candidate.id}/accept`,
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.equal(accepted.json.timeline.shots.length, 2);
    assert.deepEqual(
      accepted.json.timeline.shots.map((shot: any) => shot.caption),
      ['第一句。', '第二句。\n\n第三句。'],
    );
    assert.deepEqual(
      accepted.json.timeline.shots.map((shot: any) => shot.id),
      ['s1', 's2'],
    );
    assert.equal(accepted.json.script, created.json.script);
    assert.ok(Math.abs(accepted.json.timeline.duration - 6) < 0.001);
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent resegment rejects rewritten narration', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 重分段改稿阻断',
    script: '第一句。\n\n第二句。',
  });
  const id = created.json.manifest.id;
  const invalid = {
    summary: '错误改稿',
    shots: [
      {
        id: 'part-a',
        narration: '第一句被改写了。',
        title: '错误',
        look: 'signal',
        layout: 'statement',
        duration: 5,
      },
    ],
  };
  const provider = await mockProvider([() => invalid, () => invalid]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/storyboard`, {
      baseRevision: created.json.manifest.currentRevision,
      mode: 'resegment',
    });
    assert.equal(result.status, 422, JSON.stringify(result.json));
    assert.match(result.json.error, /complete script exactly/i);
    assert.equal(provider.requests.length, 2);
    const runs = await api(app, 'GET', `/api/v1/projects/${id}/agent/runs`);
    assert.equal(runs.json.runs[0].status, 'failed');
    assert.equal(runs.json.runs[0].mode, 'resegment');
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent resegment is blocked when shots are locked', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Agent 重分段锁定',
    script: '第一句。\n\n第二句。',
  });
  const id = created.json.manifest.id;
  const locked = await api(app, 'POST', `/api/v1/projects/${id}/locks`, {
    baseRevision: created.json.manifest.currentRevision,
    locks: { shots: [created.json.timeline.shots[0].id] },
  });
  assert.equal(locked.status, 200, JSON.stringify(locked.json));
  const provider = await mockProvider([() => resegmentOutput(created.json.script)]);
  try {
    setProvider(provider.baseUrl);
    const result = await api(app, 'POST', `/api/v1/projects/${id}/agent/storyboard`, {
      baseRevision: locked.json.manifest.currentRevision,
      mode: 'resegment',
    });
    assert.equal(result.status, 409, JSON.stringify(result.json));
    assert.match(result.json.error, /unlock all shots/i);
    assert.equal(provider.requests.length, 0);
  } finally {
    clearProvider();
    await provider.close();
    await app.close();
  }
});

test('agent config endpoint stores settings without returning the key', async () => {
  const { app, root } = await setup();
  const previousHome = process.env.OPENSTUDIO_HOME;
  const previousConfig = process.env.OPENSTUDIO_AGENT_CONFIG;
  process.env.OPENSTUDIO_HOME = root;
  process.env.OPENSTUDIO_AGENT_CONFIG = join(root, 'agent.json');
  try {
    clearProvider();
    const saved = await api(app, 'PUT', '/api/v1/agent/config', {
      baseUrl: 'http://127.0.0.1:9999/v1',
      model: 'local-model',
      apiKey: 'secret-key',
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.configured, true);
    assert.equal(saved.json.keyConfigured, true);
    assert.equal('apiKey' in saved.json, false);
    const read = await api(app, 'GET', '/api/v1/agent/config');
    assert.equal(read.json.model, 'local-model');
    assert.equal(read.json.baseUrl, 'http://127.0.0.1:9999/v1');
    assert.equal('apiKey' in read.json, false);
  } finally {
    if (previousHome === undefined) delete process.env.OPENSTUDIO_HOME;
    else process.env.OPENSTUDIO_HOME = previousHome;
    if (previousConfig === undefined) delete process.env.OPENSTUDIO_AGENT_CONFIG;
    else process.env.OPENSTUDIO_AGENT_CONFIG = previousConfig;
    clearProvider();
    await app.close();
  }
});
