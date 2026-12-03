import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ProjectStore } from '../src/project-store.js';

process.env.NODE_ENV = 'test';

const TOKEN = 'test-token';

async function setup(): Promise<{ app: FastifyInstance; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-diagnostics-test-'));
  process.env.OPENSTUDIO_TEMPLATE_LIBRARY = join(root, 'templates');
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
  return {
    status: response.statusCode,
    json: response.body ? JSON.parse(response.body) : null,
  };
}

test('diagnostics reports environment and never exposes provider secrets', async () => {
  const previousVersion = process.env.OPENSTUDIO_APP_VERSION;
  const previousAgentKey = process.env.OPENSTUDIO_AGENT_API_KEY;
  process.env.OPENSTUDIO_APP_VERSION = '0.1.0-test';
  process.env.OPENSTUDIO_AGENT_API_KEY = 'super-secret-agent-key';
  const { app, root } = await setup();
  try {
    const created = await api(app, 'POST', '/api/v1/projects', {
      title: '诊断测试',
      script: '环境检查必须明确。',
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const result = await api(app, 'GET', '/api/v1/diagnostics');
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.product, 'OpenStudio');
    assert.equal(result.json.version, '0.1.0-test');
    assert.ok(result.json.contractVersion);
    assert.equal(result.json.projects.count, 1);
    assert.equal(result.json.paths.dataDir, root);
    assert.equal(result.json.tools.ffmpeg.available, true);
    assert.equal(result.json.tools.ffprobe.available, true);
    assert.equal(typeof result.json.agent.configured, 'boolean');
    assert.equal(Array.isArray(result.json.voice.providers), true);
    assert.equal(Array.isArray(result.json.warnings), true);
    assert.equal(JSON.stringify(result.json).includes('super-secret-agent-key'), false);
  } finally {
    if (previousVersion === undefined) delete process.env.OPENSTUDIO_APP_VERSION;
    else process.env.OPENSTUDIO_APP_VERSION = previousVersion;
    if (previousAgentKey === undefined) delete process.env.OPENSTUDIO_AGENT_API_KEY;
    else process.env.OPENSTUDIO_AGENT_API_KEY = previousAgentKey;
    await app.close();
  }
});
