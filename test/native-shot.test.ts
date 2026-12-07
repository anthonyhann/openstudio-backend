import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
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

async function setup(): Promise<{ app: FastifyInstance; store: ProjectStore }> {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-native-shot-'));
  const store = new ProjectStore(root);
  const app = await buildApp({ store, token: TOKEN });
  return { app, store };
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

test('auto native shot creates a deterministic candidate and G3 evidence', async () => {
  const { app, store } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '原生代码镜头',
    script: '第一镜用原生代码兜底。\n\n第二镜继续保留。',
  });
  const id = created.json.manifest.id;
  const shotId = created.json.timeline.shots[0].id;
  const auto = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/shots/${shotId}/native-shot/auto`,
    { baseRevision: created.json.manifest.currentRevision },
  );
  assert.equal(auto.status, 200, JSON.stringify(auto.json));
  assert.equal(auto.json.spec.schema, 'openstudio.native-shot/1');
  assert.ok(auto.json.spec.layers.length >= 4);
  assert.equal(auto.json.candidate.origin, 'manual');

  const accepted = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/candidates/${auto.json.candidate.id}/accept`,
  );
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  const shot = accepted.json.timeline.shots.find((item: any) => item.id === shotId);
  assert.equal(shot.visual.nativeShot.schema, 'openstudio.native-shot/1');
  const html = await readFile(store.path(id, 'film.html'), 'utf8');
  assert.match(html, /nativeLayers/);
  assert.match(html, /nativeBg/);
  assert.match(html, /nativeShot/);

  const gate = await api(app, 'POST', `/api/v1/projects/${id}/gates/G3/run`, {});
  assert.equal(gate.status, 200, JSON.stringify(gate.json));
  assert.equal(gate.json.status, 'pass', JSON.stringify(gate.json.checks));
  assert.ok(
    gate.json.checks.some(
      (check: any) => check.name === `native-shot:${shotId}` && check.status === 'pass',
    ),
  );
  await app.close();
});

test('auto native shot applies the selected style pack palette and binds it to the candidate', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '风格包原生镜头',
    script: '第一镜用深色数学风解释。\n\n第二镜继续保留。',
  });
  const id = created.json.manifest.id;
  const shotId = created.json.timeline.shots[0].id;
  const auto = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/shots/${shotId}/native-shot/auto`,
    {
      baseRevision: created.json.manifest.currentRevision,
      stylePackId: 'vk:darkmath',
    },
  );
  assert.equal(auto.status, 200, JSON.stringify(auto.json));
  assert.match(auto.json.spec.summary, /深色数学/);
  assert.equal(auto.json.spec.background.colors[0], '#0f1014');
  assert.ok(
    auto.json.spec.layers.some(
      (layer: any) => layer.fill === '#fc6255' || layer.color === '#fc6255',
    ),
  );
  const accepted = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/candidates/${auto.json.candidate.id}/accept`,
  );
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(accepted.json.timeline.stylePack.id, 'vk:darkmath');
  assert.equal(accepted.json.timeline.stylePack.nativeLook, 'signal');
  await app.close();
});

test('native shot rejects invalid specs and locked shots', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '原生镜头锁定',
    script: '第一镜。\n\n第二镜。',
  });
  const id = created.json.manifest.id;
  const shotId = created.json.timeline.shots[0].id;

  const invalid = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/shots/${shotId}/native-shot`,
    {
      baseRevision: created.json.manifest.currentRevision,
      spec: { schema: 'openstudio.native-shot/1', layers: [] },
    },
  );
  assert.equal(invalid.status, 400, JSON.stringify(invalid.json));
  assert.match(invalid.json.error, /native shot spec is invalid/);

  const locked = await api(app, 'POST', `/api/v1/projects/${id}/locks`, {
    baseRevision: created.json.manifest.currentRevision,
    locks: { shots: [shotId] },
  });
  assert.equal(locked.status, 200, JSON.stringify(locked.json));
  const blocked = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/shots/${shotId}/native-shot/auto`,
    { baseRevision: locked.json.manifest.currentRevision },
  );
  assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
  assert.match(blocked.json.error, /locked/i);
  await app.close();
});

test('auto native shot is deterministic and stays inside the layer contract', () => {
  const shot = {
    id: 's1',
    t0: 0,
    t1: 4,
    kicker: '01 / TEST',
    title: '一条可编辑的原生代码镜头',
    body: '第一项；第二项；第三项；第四项',
    caption: '第一项；第二项；第三项；第四项',
    accent: '#ff7a45',
    layout: 'list' as const,
    look: 'signal' as const,
  };
  const first = autoNativeShotForShot(shot);
  const second = autoNativeShotForShot(shot);
  assert.deepEqual(first, second);
  assert.ok(first.layers.length <= 16);
  assert.ok(first.layers.every((layer) => layer.box.x + layer.box.w <= 1.02));
  assert.ok(first.layers.every((layer) => layer.box.y + layer.box.h <= 1.02));
});
