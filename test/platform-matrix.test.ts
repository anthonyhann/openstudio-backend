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

async function setup(): Promise<{ app: FastifyInstance }> {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-platform-matrix-'));
  const store = new ProjectStore(root);
  const app = await buildApp({ store, token: TOKEN });
  return { app };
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

test('platform matrix links the root project to its aspect variants', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '平台矩阵母版',
    script: '第一段讲判断。\n\n第二段给证据。\n\n第三段收行动。',
    format: { aspect: '9:16' },
  });
  const sourceId = created.json.manifest.id;
  const first = await api(app, 'GET', `/api/v1/projects/${sourceId}/platform-matrix`);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.rootProjectId, sourceId);
  assert.equal(first.json.projects.length, 1);
  assert.deepEqual(first.json.missingAspects, ['16:9']);
  assert.equal(
    first.json.platforms.find((item: any) => item.platform === 'douyin').projectId,
    sourceId,
  );
  assert.equal(
    first.json.platforms.find((item: any) => item.platform === 'douyin').status,
    'needs-render',
  );
  const x = first.json.platforms.find((item: any) => item.platform === 'x');
  assert.equal(x.status, 'needs-project');
  assert.deepEqual(x.variantAction, {
    aspect: '16:9',
    label: '创建 16:9 派生工程',
  });
  const blockedPackage = await api(
    app,
    'POST',
    `/api/v1/projects/${sourceId}/platform-matrix/package`,
    { platforms: ['douyin'] },
  );
  assert.equal(blockedPackage.status, 409, JSON.stringify(blockedPackage.json));
  assert.match(blockedPackage.json.error, /platform package is blocked/);

  const variant = await api(app, 'POST', `/api/v1/projects/${sourceId}/variants`, {
    baseRevision: created.json.manifest.currentRevision,
    aspect: '16:9',
  });
  assert.equal(variant.status, 200, JSON.stringify(variant.json));
  const variantId = variant.json.project.manifest.id;
  assert.equal(variant.json.project.manifest.lineage.rootProjectId, sourceId);

  const second = await api(app, 'GET', `/api/v1/projects/${sourceId}/platform-matrix`);
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.projects.length, 2);
  assert.deepEqual(second.json.missingAspects, []);
  assert.equal(
    second.json.platforms.find((item: any) => item.platform === 'douyin').projectId,
    sourceId,
  );
  for (const platform of ['bilibili', 'x', 'youtube']) {
    const entry = second.json.platforms.find((item: any) => item.platform === platform);
    assert.equal(entry.projectId, variantId, platform);
    assert.equal(entry.aspect, '16:9', platform);
  }
  assert.equal(
    second.json.platforms.find((item: any) => item.platform === 'x').status,
    'needs-render',
  );

  const fromVariant = await api(app, 'GET', `/api/v1/projects/${variantId}/platform-matrix`);
  assert.equal(fromVariant.status, 200, JSON.stringify(fromVariant.json));
  assert.equal(fromVariant.json.rootProjectId, sourceId);
  assert.equal(fromVariant.json.projects.length, 2);
  await app.close();
});
