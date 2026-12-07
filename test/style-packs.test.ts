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
  const root = await mkdtemp(join(tmpdir(), 'openstudio-style-packs-'));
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

test('style pack catalog exposes all audited sources with license boundaries', async () => {
  const { app } = await setup();
  const catalog = await api(app, 'GET', '/api/v1/style-packs?limit=100');
  assert.equal(catalog.status, 200, JSON.stringify(catalog.json));
  assert.equal(catalog.json.total, 61);
  assert.equal(catalog.json.packs.filter((pack: any) => pack.id.startsWith('vk:')).length, 44);
  assert.equal(catalog.json.packs.filter((pack: any) => pack.id.startsWith('mg:')).length, 15);
  assert.equal(catalog.json.packs.filter((pack: any) => pack.id.startsWith('vkf:')).length, 2);
  assert.ok(catalog.json.families.includes('暗场概念'));
  assert.ok(catalog.json.families.includes('知识与图解'));

  const darkMath = await api(app, 'GET', '/api/v1/style-packs/vk%3Adarkmath');
  assert.equal(darkMath.status, 200, JSON.stringify(darkMath.json));
  assert.equal(darkMath.json.name, '深色数学');
  assert.equal(darkMath.json.nativeLook, 'signal');
  assert.equal(darkMath.json.source.license, 'MIT');
  assert.match(darkMath.json.source.assetBoundary, /样片|BGM|音色/);
  assert.equal(darkMath.json.engine.executable, false);
  assert.equal(darkMath.json.engine.importable, false);
  assert.match(darkMath.json.engine.note, /原 cine 引擎/);

  const hud = await api(app, 'GET', '/api/v1/style-packs/mg%3A22-hud');
  assert.equal(hud.status, 200, JSON.stringify(hud.json));
  assert.equal(hud.json.engine.runtime, 'window.renderAt');
  assert.match(hud.json.source.assetBoundary, /字体|第三方/);

  const night = await api(app, 'GET', '/api/v1/style-packs/vkf%3Anight');
  assert.equal(night.status, 200, JSON.stringify(night.json));
  assert.equal(night.json.engine.runtime, 'window.seek');
  assert.match(night.json.source.assetBoundary, /参考片|examples/);
  await app.close();
});

test('style pack recommendation uses script semantics and mother templates', async () => {
  const { app } = await setup();
  const recommendation = await api(app, 'POST', '/api/v1/style-packs/recommend', {
    text: '深色数学风，讲熵和公式，一镜到底，像 3Blue1Brown。',
    aspect: '9:16',
    limit: 6,
  });
  assert.equal(recommendation.status, 200, JSON.stringify(recommendation.json));
  assert.equal(recommendation.json.schema, 'openstudio.style-recommendation/1');
  assert.equal(recommendation.json.recommendations[0].pack.id, 'vk:darkmath');
  assert.ok(recommendation.json.recommendations[0].score > 40);
  assert.equal(recommendation.json.storyboardTemplate.id, 'vk:A');

  const dilemma = await api(app, 'POST', '/api/v1/style-packs/recommend', {
    text: '讲一个历史事件里的两难选择：唐太宗放死囚回家，换你会怎么选？',
    aspect: '16:9',
    limit: 4,
  });
  assert.equal(dilemma.status, 200, JSON.stringify(dilemma.json));
  assert.equal(dilemma.json.storyboardTemplate.id, 'vk:B');
  assert.ok(
    dilemma.json.recommendations.some((item: any) =>
      ['vk:gufeng', 'vk:paper', 'vk:investigation'].includes(item.pack.id),
    ),
  );
  await app.close();
});

test('storyboard templates expose the six distilled knowledge structures', async () => {
  const { app } = await setup();
  const list = await api(app, 'GET', '/api/v1/style-packs/storyboard-templates');
  assert.equal(list.status, 200, JSON.stringify(list.json));
  assert.equal(list.json.templates.length, 6);
  assert.deepEqual(
    list.json.templates.map((template: any) => template.id),
    ['vk:A', 'vk:B', 'vk:C', 'vk:D', 'vk:E', 'vk:F'],
  );
  const gauntlet = await api(app, 'GET', '/api/v1/style-packs/storyboard-templates/vk%3AE');
  assert.equal(gauntlet.status, 200, JSON.stringify(gauntlet.json));
  assert.equal(gauntlet.json.name, '闯关片');
  assert.ok(gauntlet.json.beats.length >= 6);
  assert.equal(gauntlet.json.source.license, 'MIT');
  await app.close();
});
