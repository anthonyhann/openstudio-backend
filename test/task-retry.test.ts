import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ProjectStore } from '../src/project-store.js';
import { TaskQueue } from '../src/task-queue.js';
import { listVoiceCatalog } from '../src/voice.js';

process.env.NODE_ENV = 'test';
process.env.OPENSTUDIO_ALLOW_MOCK = '1';

const TOKEN = 'test-token';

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

test('an interrupted task with a replay descriptor can be retried by the owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-task-retry-'));
  const store = new ProjectStore(join(root, 'projects'));
  await store.init();
  const created = await store.create({
    title: '人工重试',
    script: '第一句用于重试。\n\n第二句保持原意。',
  });
  const mock = (await listVoiceCatalog()).find((voice) => voice.provider === 'mock');
  assert.ok(mock);

  const taskFile = join(root, 'tasks.json');
  await fs.writeFile(
    taskFile,
    `${JSON.stringify({
      version: 1,
      records: [
        {
          id: 'retry-me',
          label: 'voice-synthesis',
          state: 'interrupted',
          queuedAt: '2026-12-04T00:00:00.000Z',
          endedAt: '2026-12-04T00:00:01.000Z',
          retry: {
            method: 'POST',
            url: `/api/v1/projects/${created.manifest.id}/voice/synthesize`,
            body: {
              baseRevision: created.manifest.currentRevision,
              text: created.script,
              voiceTemplateId: mock.id,
            },
          },
        },
        {
          id: 'no-descriptor',
          label: 'voice-import',
          state: 'interrupted',
          queuedAt: '2026-12-04T00:00:00.000Z',
          endedAt: '2026-12-04T00:00:01.000Z',
        },
      ],
    })}\n`,
  );
  const tasks = new TaskQueue({ file: taskFile });
  await tasks.init();
  const app = await buildApp({ store, token: TOKEN, tasks });

  const retried = await api(app, 'POST', '/api/v1/tasks/retry-me/retry', {});
  assert.equal(retried.status, 200, JSON.stringify(retried.json));
  assert.equal(retried.json.retriedTaskId, 'retry-me');
  assert.equal(retried.json.response.take.provider, 'mock');
  assert.equal(retried.json.response.take.text, created.script);

  const status = await api(app, 'GET', '/api/v1/tasks');
  const original = status.json.recent.find((task: any) => task.id === 'retry-me');
  assert.equal(original.state, 'interrupted');
  assert.equal(original.retryable, true);
  assert.ok(original.retriedAt);
  assert.equal('retry' in original, false, 'retry bodies must not be exposed through diagnostics');
  const replay = status.json.recent.find(
    (task: any) =>
      task.id !== 'retry-me' &&
      task.label === 'voice-synthesis' &&
      task.state === 'completed',
  );
  assert.ok(replay, 'retry must create a new completed queue record');

  const blocked = await api(app, 'POST', '/api/v1/tasks/no-descriptor/retry', {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, 'TASK_NOT_REPLAYABLE');
  await app.close();
});
