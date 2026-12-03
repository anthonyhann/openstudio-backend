import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ProjectStore } from '../src/project-store.js';
import { run } from '../src/util.js';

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
  return {
    status: response.statusCode,
    json: response.body ? JSON.parse(response.body) : null,
  };
}

test('custom 16:9 film installs as the film source and keeps multi-track audio renderable', { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-custom-film-'));
  const music = join(root, 'music.wav');
  const sfx = join(root, 'sfx.wav');
  for (const [file, frequency] of [
    [music, 220],
    [sfx, 880],
  ] as const) {
    await run('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi',
      '-i', `sine=frequency=${frequency}:duration=2`,
      '-ac', '1', '-c:a', 'pcm_s16le', file,
    ]);
  }
  const store = new ProjectStore(join(root, 'projects'));
  const app = await buildApp({ store, token: TOKEN });
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: 'Custom 16:9 test',
    script: '第一镜。\n\n第二镜。',
    format: { aspect: '16:9', width: 640, height: 360, fps: 2 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.manifest.id;
  const html = `<!doctype html><html><body style="margin:0;background:#111;color:#fff;font:32px sans-serif">
  <div id="label" style="padding:40px">custom</div>
  <script>
  window.film = {
    width: 640, height: 360, duration: 2, ready: Promise.resolve(),
    frame(t) { document.body.style.background = t < 1 ? '#111' : '#222'; document.getElementById('label').textContent = 't=' + t.toFixed(2); }
  };
  </script></body></html>`;
  const timeline = {
    schema: 'openstudio.film/1',
    width: 640,
    height: 360,
    fps: 2,
    duration: 2,
    title: 'Custom 16:9 test',
    shots: [
      {
        id: 's1',
        t0: 0,
        t1: 1,
        kicker: '01',
        title: '第一镜',
        body: '第一镜。',
        caption: '第一镜。',
        accent: '#ff7a18',
        layout: 'statement',
        look: 'editorial',
      },
      {
        id: 's2',
        t0: 1,
        t1: 2,
        kicker: '02',
        title: '第二镜',
        body: '第二镜。',
        caption: '第二镜。',
        accent: '#ff7a18',
        layout: 'statement',
        look: 'editorial',
      },
    ],
    overrides: {},
    music: { src: 'assets/music.wav', volume: 0.12, fadeIn: 0.1, fadeOut: 0.2, duck: false },
    sfx: [{ src: 'assets/sfx.wav', at: 0.5, volume: 0.18 }],
  };
  const installed = await api(app, 'POST', `/api/v1/projects/${id}/custom-film`, {
    baseRevision: created.json.manifest.currentRevision,
    html,
    timeline,
    driver: 'test-html',
    files: [
      { path: 'assets/music.wav', base64: (await readFile(music)).toString('base64') },
      { path: 'assets/sfx.wav', base64: (await readFile(sfx)).toString('base64') },
    ],
  });
  assert.equal(installed.status, 200, JSON.stringify(installed.json));
  assert.equal(installed.json.manifest.format.aspect, '16:9');
  assert.equal(installed.json.timeline.custom.adapter, 'html');
  assert.equal(installed.json.timeline.music.src, 'assets/music.wav');
  const preview = await app.inject({
    method: 'GET',
    url: `/api/v1/projects/${id}/preview?preview_id=test-preview&paused=1&fps=2&t=0`,
    headers: { 'x-openstudio-token': TOKEN },
  });
  assert.equal(preview.statusCode, 200);
  assert.match(preview.body, /custom/);
  assert.match(preview.body, /window\.film/);
  assert.match(preview.body, /__openstudioPreview/);
  assert.match(preview.body, /__OPENSTUDIO_PREVIEW_FIT__/);
  const audioRange = await app.inject({
    method: 'GET',
    url: `/api/v1/projects/${id}/media/assets/music.wav`,
    headers: { 'x-openstudio-token': TOKEN, range: 'bytes=0-99' },
  });
  assert.equal(audioRange.statusCode, 206);
  assert.match(String(audioRange.headers['content-range']), /^bytes 0-99\//);
  assert.equal(audioRange.headers['accept-ranges'], 'bytes');
  const rendered = await api(app, 'POST', `/api/v1/projects/${id}/render`, { fps: 2 });
  assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
  assert.equal(rendered.json.status, 'completed', JSON.stringify(rendered.json));
  assert.equal(rendered.json.hasAudio, true);
  assert.ok(rendered.json.checks.find((check: { name: string; status: string }) => check.name === 'audio' && check.status === 'pass'));
  const gate = await api(app, 'POST', `/api/v1/projects/${id}/gates/G3/run`, {});
  assert.equal(gate.status, 200, JSON.stringify(gate.json));
  assert.equal(gate.json.status, 'pass', JSON.stringify(gate.json));
  await app.close();
});
