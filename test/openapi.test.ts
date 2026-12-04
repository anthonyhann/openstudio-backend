import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../src/app.js';
import { createOpenApiDocument } from '../src/openapi.js';
import { ProjectStore } from '../src/project-store.js';

const TOKEN = 'test-token';

test('the checked-in OpenAPI snapshot matches the runtime contract', async () => {
  const snapshot = JSON.parse(
    await readFile(join(process.cwd(), 'openapi.json'), 'utf8'),
  ) as unknown;
  assert.deepEqual(createOpenApiDocument(), snapshot);
});

test('the backend serves the generated OpenAPI document', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-openapi-'));
  const app = await buildApp({ store: new ProjectStore(root), token: TOKEN });
  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/openapi.json',
    headers: { 'x-openstudio-token': TOKEN },
  });
  assert.equal(response.statusCode, 200);
  const document = response.json() as { openapi: string; info: { version: string } };
  assert.equal(document.openapi, '3.1.0');
  assert.equal(document.info.version, '2026-12-05.1');
  await app.close();
});

test('every documented path is registered on the Fastify app', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-openapi-routes-'));
  const app = await buildApp({ store: new ProjectStore(root), token: TOKEN });
  const paths = createOpenApiDocument().paths as Record<
    string,
    Partial<Record<'get' | 'post' | 'put' | 'patch' | 'delete', unknown>>
  >;
  for (const [path, operations] of Object.entries(paths)) {
    const url = path.replace(/\{([^}]+)\}/g, ':$1');
    for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
      if (!operations[method]) continue;
      assert.equal(
        app.hasRoute({ method: method.toUpperCase() as Uppercase<typeof method>, url }),
        true,
        `${method.toUpperCase()} ${path} is documented but not registered`,
      );
    }
  }
  await app.close();
});
