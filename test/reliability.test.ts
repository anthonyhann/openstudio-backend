import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectStore } from '../src/project-store.js';
import { recoverProjectTransactions } from '../src/project-transaction.js';
import { TaskQueue } from '../src/task-queue.js';

test('task queue persists completed work and recovers interrupted work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-task-queue-'));
  const file = join(root, 'tasks.json');
  await fs.writeFile(
    file,
    JSON.stringify({
      version: 1,
      records: [
        {
          id: 'stale',
          label: 'render-film',
          state: 'running',
          queuedAt: '2026-12-03T00:00:00.000Z',
          startedAt: '2026-12-03T00:00:01.000Z',
        },
      ],
    }),
  );

  const queue = new TaskQueue({ file });
  await queue.init();
  const recovered = queue.status();
  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.recent[0]?.state, 'interrupted');

  const result = await queue.run('cover-generation', async () => 'ok');
  assert.equal(result, 'ok');
  const persisted = JSON.parse(await fs.readFile(file, 'utf8')) as {
    records: Array<{ label: string; state: string }>;
  };
  assert.equal(persisted.records.at(-1)?.label, 'cover-generation');
  assert.equal(persisted.records.at(-1)?.state, 'completed');
});

test('brand patches are persisted as part of the project mutation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-brand-tx-'));
  const store = new ProjectStore(root);
  await store.init();
  const created = await store.create({ title: '品牌事务测试', script: '第一句。\n\n第二句。' });
  const updated = await store.mutate(created.manifest.id, {
    baseRevision: created.manifest.currentRevision,
    actor: { kind: 'human', id: 'owner' },
    intent: 'patch brand',
    mutation: { brand: { name: '事务品牌' } },
  });

  const brand = await store.readBrand(created.manifest.id);
  assert.equal(brand.name, '事务品牌');
  assert.notEqual(updated.manifest.currentRevision, created.manifest.currentRevision);
});

test('an interrupted multi-file transaction rolls back to its backup', async () => {
  const project = await mkdtemp(join(tmpdir(), 'openstudio-project-tx-'));
  const tx = join(project, '.studio', 'transactions', 'interrupted');
  await fs.mkdir(join(tx, 'new'), { recursive: true });
  await fs.mkdir(join(tx, 'old'), { recursive: true });
  await fs.writeFile(join(project, 'production.json'), '{"title":"new"}\n');
  await fs.writeFile(join(tx, 'old', '0'), '{"title":"old"}\n');
  await fs.writeFile(join(tx, 'new', '0'), '{"title":"new"}\n');
  await fs.writeFile(
    join(tx, 'journal.json'),
    JSON.stringify({
      version: 1,
      id: 'interrupted',
      state: 'prepared',
      startedAt: '2026-12-03T00:00:00.000Z',
      files: [
        {
          target: 'production.json',
          staged: 'new/0',
          backup: 'old/0',
          existed: true,
        },
      ],
    }),
  );

  assert.equal(await recoverProjectTransactions(project), 1);
  assert.equal(await fs.readFile(join(project, 'production.json'), 'utf8'), '{"title":"old"}\n');
  assert.equal(await fs.access(tx).then(() => true, () => false), false);
});
