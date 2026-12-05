import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ProjectStore } from '../src/project-store.js';

process.env.NODE_ENV = 'test';
process.env.OPENSTUDIO_ALLOW_MOCK = '1';

const TOKEN = 'test-token';

async function setup(): Promise<{ app: FastifyInstance; store: ProjectStore }> {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-format-variant-'));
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

test('a project can be copied into an independent 16:9 format variant', async () => {
  const { app, store } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '竖屏母版',
    script: '第一镜保留结构。\n\n第二镜保留节奏。',
    format: { aspect: '9:16' },
  });
  const sourceId = created.json.manifest.id;
  const brand = await api(app, 'POST', `/api/v1/projects/${sourceId}/brand`, {
    baseRevision: created.json.manifest.currentRevision,
    brand: { name: 'Variant Brand', colors: { accent: '#ff7a45', background: '#0b0d12', foreground: '#f6f2ea' } },
  });
  assert.equal(brand.status, 200, JSON.stringify(brand.json));

  const native = await api(
    app,
    'POST',
    `/api/v1/projects/${sourceId}/shots/${created.json.timeline.shots[0].id}/native-shot/auto`,
    { baseRevision: brand.json.manifest.currentRevision },
  );
  assert.equal(native.status, 200, JSON.stringify(native.json));
  const accepted = await api(
    app,
    'POST',
    `/api/v1/projects/${sourceId}/candidates/${native.json.candidate.id}/accept`,
  );
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));

  const variant = await api(app, 'POST', `/api/v1/projects/${sourceId}/variants`, {
    baseRevision: accepted.json.manifest.currentRevision,
    aspect: '16:9',
  });
  assert.equal(variant.status, 200, JSON.stringify(variant.json));
  const project = variant.json.project;
  assert.equal(variant.json.sourceProjectId, sourceId);
  assert.notEqual(project.manifest.id, sourceId);
  assert.equal(project.manifest.format.aspect, '16:9');
  assert.equal(project.manifest.format.width, 1920);
  assert.equal(project.manifest.format.height, 1080);
  assert.equal(project.script, created.json.script);
  assert.deepEqual(
    project.timeline.shots.map((shot: any) => shot.caption),
    accepted.json.timeline.shots.map((shot: any) => shot.caption),
  );
  assert.equal(
    project.timeline.shots[0].visual.nativeShot.schema,
    'openstudio.native-shot/1',
  );
  assert.equal(project.brand.name, 'Variant Brand');
  assert.equal(project.gates.length, 0);
  assert.equal(project.covers.variants.length, 0);
  assert.equal(project.reference.source, null);
  const html = await readFile(store.path(project.manifest.id, 'film.html'), 'utf8');
  assert.match(html, /content="width=1920, height=1080"/);

  const listed = await api(app, 'GET', '/api/v1/projects');
  assert.equal(listed.json.projects.length, 2);

  const same = await api(app, 'POST', `/api/v1/projects/${sourceId}/variants`, {
    baseRevision: accepted.json.manifest.currentRevision,
    aspect: '9:16',
  });
  assert.equal(same.status, 409, JSON.stringify(same.json));
  await app.close();
});
