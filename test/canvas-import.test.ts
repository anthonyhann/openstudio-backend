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
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-canvas-import-'));
  const store = new ProjectStore(join(root, 'projects'));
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

function file(path: string, content: string | Buffer, binary = false) {
  const value = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return {
    path,
    base64: value.toString('base64'),
    ...(binary ? { binary: true } : {}),
  };
}

test('canvas import inlines local dependencies, detects runtime and renders', { timeout: 120_000 }, async () => {
  const { app } = await setup();
  const html = `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head>
<body style="margin:0;background:#000"><canvas id="stage" width="640" height="360"></canvas>
<script type="module" src="film.js"></script></body></html>`;
  const film = `
window.DEMO = { width: 640, height: 360, fps: 2, duration: 2 };
const data = await (await fetch('./data.json')).json();
window.renderAt = (t) => {
  const ctx = document.getElementById('stage').getContext('2d');
  ctx.fillStyle = data.color;
  ctx.fillRect(0, 0, 640, 360);
  ctx.fillStyle = '#fff';
  ctx.font = '32px sans-serif';
  ctx.fillText(data.label + ' ' + t.toFixed(2), 40, 80);
};
window.__ready = true;
`;
  const inspected = await api(app, 'POST', '/api/v1/custom-film/inspect', {
    root: 'demo',
    entry: 'demo/index.html',
    files: [
      file('demo/index.html', html),
      file('demo/film.js', film),
      file('demo/style.css', 'body { color: #fff; }'),
      file('demo/data.json', JSON.stringify({ color: '#112233', label: 'imported' })),
      file('demo/assets/pixel.png', PNG, true),
    ],
  });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.json));
  assert.equal(inspected.json.schema, 'openstudio.canvas-import/1');
  assert.equal(inspected.json.entry, 'index.html');
  assert.equal(inspected.json.root, 'demo');
  assert.equal(inspected.json.runtime, 'canvas-renderAt');
  assert.deepEqual(inspected.json.metadata, {
    width: 640,
    height: 360,
    fps: 2,
    duration: 2,
    sources: ['window.DEMO'],
  });
  assert.match(inspected.json.html, /window\.renderAt/);
  assert.match(inspected.json.html, /Promise\.resolve/);
  assert.match(inspected.json.html, /<style>body/);
  assert.doesNotMatch(inspected.json.html, /src="film\.js"/);
  assert.doesNotMatch(inspected.json.html, /href="style\.css"/);
  assert.ok(inspected.json.inlined.includes('film.js'));
  assert.ok(inspected.json.inlined.includes('style.css'));
  assert.ok(inspected.json.inlined.includes('data.json'));
  assert.ok(inspected.json.files.some((item: any) => item.path === 'assets/pixel.png'));

  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Canvas 导入',
    script: '第一段。\n\n第二段。',
    format: { aspect: '16:9', width: 640, height: 360, fps: 2 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.manifest.id;
  const timeline = {
    schema: 'openstudio.film/1',
    width: 640,
    height: 360,
    fps: 2,
    duration: 2,
    title: 'Canvas 导入',
    shots: [
      {
        id: 's1',
        t0: 0,
        t1: 1,
        kicker: '01',
        title: '第一段',
        body: '第一段。',
        caption: '第一段。',
        accent: '#ff7a45',
        layout: 'statement',
        look: 'signal',
      },
      {
        id: 's2',
        t0: 1,
        t1: 2,
        kicker: '02',
        title: '第二段',
        body: '第二段。',
        caption: '第二段。',
        accent: '#5eead4',
        layout: 'statement',
        look: 'terminal',
      },
    ],
    overrides: {},
    sfx: [],
  };
  const installed = await api(app, 'POST', `/api/v1/projects/${id}/custom-film`, {
    baseRevision: created.json.manifest.currentRevision,
    html: inspected.json.html,
    timeline,
    driver: inspected.json.runtime,
    files: inspected.json.files.map((item: any) => ({
      path: item.path,
      base64:
        item.path === 'assets/pixel.png'
          ? PNG
          : Buffer.from(
              item.path === 'film.js'
                ? film
                : item.path === 'style.css'
                  ? 'body { color: #fff; }'
                  : JSON.stringify({ color: '#112233', label: 'imported' }),
            ).toString('base64'),
    })),
  });
  assert.equal(installed.status, 200, JSON.stringify(installed.json));
  assert.equal(installed.json.timeline.custom.driver, 'canvas-renderAt');
  const rendered = await api(app, 'POST', `/api/v1/projects/${id}/render`, { fps: 2 });
  assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
  assert.equal(rendered.json.status, 'completed', JSON.stringify(rendered.json));
  await app.close();
});

test('canvas import rejects paths that escape the selected folder', async () => {
  const { app } = await setup();
  const result = await api(app, 'POST', '/api/v1/custom-film/inspect', {
    root: 'demo',
    files: [file('../secret.html', '<html></html>')],
  });
  assert.equal(result.status, 400, JSON.stringify(result.json));
  assert.match(result.json.error, /invalid import path/);
  await app.close();
});

test('canvas import detects seek engines and END/FPS metadata', async () => {
  const { app } = await setup();
  const result = await api(app, 'POST', '/api/v1/custom-film/inspect', {
    root: 'vk-project',
    files: [
      file(
        'vk-project/index.html',
        `<!doctype html><html><body><canvas id="stage"></canvas>
        <script>window.seek = (t) => { window.__t = t; }; window.END = 30; window.FPS = 30; window.READY = true;</script>
        </body></html>`,
      ),
    ],
  });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.equal(result.json.runtime, 'canvas-seek');
  assert.equal(result.json.metadata.width, 1920);
  assert.equal(result.json.metadata.height, 1080);
  assert.equal(result.json.metadata.fps, 30);
  assert.equal(result.json.metadata.duration, 30);
  assert.ok(result.json.metadata.sources.includes('window.END'));
  assert.ok(result.json.metadata.sources.includes('window.FPS'));
  await app.close();
});
