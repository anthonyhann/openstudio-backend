import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ProjectStore } from '../src/project-store.js';
import { applyPronunciationLexicon, normalizePronunciationLexicon } from '../src/pronunciation.js';

process.env.NODE_ENV = 'test';
process.env.OPENSTUDIO_ALLOW_MOCK = '1';

const TOKEN = 'test-token';
const SCRIPT = '长资料要慢慢讲。';

async function setup(): Promise<{ app: FastifyInstance; store: ProjectStore }> {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-pronunciation-'));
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

test('lexicon replaces spoken text without rewriting the frozen script or captions', () => {
  const lexicon = normalizePronunciationLexicon({
    schema: 'openstudio.pronunciation/1',
    entries: [
      { from: '长资料', to: 'cháng 资料', note: '长读 cháng' },
      { from: '慢慢', to: 'màn màn', enabled: false },
    ],
  });
  const applied = applyPronunciationLexicon(SCRIPT, lexicon);
  assert.equal(applied.text, 'cháng 资料要慢慢讲。');
  assert.deepEqual(applied.replacements, [
    { from: '长资料', to: 'cháng 资料', count: 1 },
  ]);
});

test('synthesis uses the project lexicon, records both texts, and stales affected takes on change', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '读音覆盖测试',
    script: SCRIPT,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.manifest.id;
  assert.deepEqual(created.json.voice.lexicon.entries, []);

  const catalog = await api(app, 'GET', '/api/v1/voice/catalog');
  const mock = catalog.json.voices.find((voice: any) => voice.provider === 'mock');
  assert.ok(mock);

  const lexicon = {
    schema: 'openstudio.pronunciation/1',
    entries: [{ from: '长资料', to: 'cháng 资料', note: '多音字', enabled: true }],
  };
  const preview = await api(app, 'POST', `/api/v1/projects/${id}/voice/lexicon/preview`, {
    text: SCRIPT,
    lexicon,
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.spokenText, 'cháng 资料要慢慢讲。');
  assert.equal(preview.json.replacements[0].count, 1);

  const saved = await api(app, 'PUT', `/api/v1/projects/${id}/voice/lexicon`, {
    baseRevision: created.json.manifest.currentRevision,
    lexicon,
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.notEqual(saved.json.snapshot.manifest.currentRevision, created.json.manifest.currentRevision);
  assert.deepEqual(saved.json.snapshot.voice.lexicon.entries, lexicon.entries);
  assert.equal(saved.json.hash, saved.json.snapshot.voice.lexiconHash);

  const voiced = await api(app, 'POST', `/api/v1/projects/${id}/voice/synthesize`, {
    baseRevision: saved.json.snapshot.manifest.currentRevision,
    text: SCRIPT,
    voiceTemplateId: mock.id,
  });
  assert.equal(voiced.status, 200, JSON.stringify(voiced.json));
  const take = voiced.json.take;
  assert.equal(take.text, SCRIPT);
  assert.equal(take.spokenText, 'cháng 资料要慢慢讲。');
  assert.notEqual(take.textHash, take.spokenTextHash);
  assert.equal(take.lexiconHash, saved.json.snapshot.voice.lexiconHash);
  assert.deepEqual(take.pronunciation, [
    { from: '长资料', to: 'cháng 资料', count: 1 },
  ]);

  const approved = await api(
    app,
    'POST',
    `/api/v1/projects/${id}/voice/takes/${take.id}/approve`,
    { baseRevision: voiced.json.snapshot.manifest.currentRevision },
  );
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(
    approved.json.voice.takes.find((item: any) => item.id === take.id).status,
    'approved',
  );

  const changed = await api(app, 'PUT', `/api/v1/projects/${id}/voice/lexicon`, {
    baseRevision: approved.json.manifest.currentRevision,
    lexicon: {
      schema: 'openstudio.pronunciation/1',
      entries: [
        { from: '长资料', to: 'cháng 资料', enabled: true },
        { from: '慢慢', to: 'màn màn', enabled: true },
      ],
    },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  assert.deepEqual(changed.json.affectedTakes, [take.id]);
  assert.equal(
    changed.json.snapshot.voice.takes.find((item: any) => item.id === take.id).status,
    'stale',
  );

  await app.close();
});

test('duplicate pronunciation entries are rejected instead of silently picking one', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '重复读音',
    script: SCRIPT,
  });
  const id = created.json.manifest.id;
  const saved = await api(app, 'PUT', `/api/v1/projects/${id}/voice/lexicon`, {
    baseRevision: created.json.manifest.currentRevision,
    lexicon: {
      schema: 'openstudio.pronunciation/1',
      entries: [
        { from: '长资料', to: 'cháng 资料' },
        { from: '长资料', to: 'zhǎng 资料' },
      ],
    },
  });
  assert.equal(saved.status, 400);
  assert.match(saved.json.error, /duplicate pronunciation entry/);
  await app.close();
});

test('development CORS preflight allows PUT writes from the Vite origin', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'CORS 预检',
    script: SCRIPT,
  });
  const id = created.json.manifest.id;
  const response = await app.inject({
    method: 'OPTIONS',
    url: `/api/v1/projects/${id}/voice/lexicon`,
    headers: {
      origin: 'http://127.0.0.1:5199',
      'access-control-request-method': 'PUT',
      'access-control-request-headers': 'content-type,x-openstudio-token',
    },
  });
  assert.equal(response.statusCode, 204);
  assert.match(response.headers['access-control-allow-methods'] ?? '', /PUT/);
  assert.equal(response.headers['access-control-allow-origin'], 'http://127.0.0.1:5199');
  await app.close();
});
