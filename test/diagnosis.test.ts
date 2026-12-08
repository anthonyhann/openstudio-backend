import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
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

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-diagnosis-'));
  const store = new ProjectStore(join(root, 'projects'));
  const app = await buildApp({ store, token: TOKEN });
  return { app, store, root };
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
  return { status: response.statusCode, json, raw: response.body };
}

async function makeLongStaticFilm(dir: string) {
  const colors = ['0000ff', 'ff0000', '00ff00', 'ffffff'];
  const parts: string[] = [];
  for (const [index, color] of colors.entries()) {
    const file = join(dir, `part-${index}.mp4`);
    await run('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi',
      '-i', `color=c=0x${color}:s=640x360:r=30:d=8`,
      '-an',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      file,
    ]);
    parts.push(file);
  }
  const list = join(dir, 'concat.txt');
  await writeFile(list, parts.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join('\n'));
  const output = join(dir, 'long-static.mp4');
  await run('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'concat',
    '-safe', '0',
    '-i', list,
    '-c', 'copy',
    output,
  ]);
  return output;
}

test('short-film diagnosis produces timecoded fixes and PDF/PPTX/MP3', { timeout: 300_000 }, async () => {
  const { app, store, root } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '短片诊断测试',
    script: '这不是成片，只用来承载诊断。',
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.manifest.id;
  const video = await makeLongStaticFilm(root);
  const bytes = await readFile(video);
  const imported = await app.inject({
    method: 'POST',
    url: `/api/v1/projects/${id}/diagnosis/import`,
    headers: {
      'x-openstudio-token': TOKEN,
      'content-type': 'video/mp4',
      'x-openstudio-filename': encodeURIComponent('long-static.mp4'),
    },
    payload: bytes,
  });
  assert.equal(imported.statusCode, 200, imported.body);
  const importedJson = JSON.parse(imported.body);
  assert.equal(importedJson.source.hasAudio, false);
  assert.equal(importedJson.source.duration, 32);
  assert.equal(importedJson.source.aspect, '16:9');

  const analyzed = await api(app, 'POST', `/api/v1/projects/${id}/diagnosis/analyze`, {
    useAgent: false,
    formats: ['pdf', 'pptx', 'mp3'],
  });
  assert.equal(analyzed.status, 200, JSON.stringify(analyzed.json));
  const report = analyzed.json.report;
  assert.equal(report.schema, 'openstudio.short-film-diagnosis/1');
  assert.equal(report.shots.length, 4);
  assert.equal(report.firstThree.length, 3);
  assert.ok(report.issues.length >= 4, JSON.stringify(report.issues));
  assert.ok(report.issues.some((issue: any) => /开场钩子/.test(issue.title)));
  assert.ok(report.issues.some((issue: any) => /没有可用声音/.test(issue.title)));
  assert.ok(report.issues.some((issue: any) => /镜头数不足/.test(issue.title)));
  assert.ok(
    report.issues.every(
      (issue: any) =>
        typeof issue.start === 'number' &&
        typeof issue.end === 'number' &&
        issue.end > issue.start &&
        issue.fix.length > 10 &&
        issue.acceptance.length > 5,
    ),
  );
  assert.deepEqual(
    report.executionPlan[0].issueIds,
    report.firstThree,
  );
  assert.equal(report.exports.status, 'ready', JSON.stringify(report.exports));
  assert.ok(report.exports.pdf);
  assert.ok(report.exports.pptx);
  assert.ok(report.exports.mp3);
  assert.equal(report.analyzer.asrStatus, 'not_run');

  const pdf = await readFile(store.path(id, report.exports.pdf));
  const pptx = await readFile(store.path(id, report.exports.pptx));
  const mp3 = await readFile(store.path(id, report.exports.mp3));
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  assert.equal(pptx.subarray(0, 2).toString(), 'PK');
  assert.ok(mp3.length > 1000);
  assert.ok((await stat(store.path(id, 'diagnosis', 'contact-sheet.png'))).size > 1000);
  assert.ok((await stat(store.path(id, 'diagnosis', 'report.html'))).size > 1000);

  const pdfResponse = await app.inject({
    method: 'GET',
    url: `/api/v1/projects/${id}/media/${report.exports.pdf}`,
    headers: { 'x-openstudio-token': TOKEN },
  });
  assert.equal(pdfResponse.statusCode, 200);
  assert.match(String(pdfResponse.headers['content-type']), /^application\/pdf/);
  assert.equal(pdfResponse.rawPayload.subarray(0, 4).toString(), '%PDF');

  const pptxResponse = await app.inject({
    method: 'GET',
    url: `/api/v1/projects/${id}/media/${report.exports.pptx}`,
    headers: { 'x-openstudio-token': TOKEN },
  });
  assert.equal(pptxResponse.statusCode, 200);
  assert.match(
    String(pptxResponse.headers['content-type']),
    /^application\/vnd\.openxmlformats-officedocument\.presentationml\.presentation/,
  );

  const mp3Response = await app.inject({
    method: 'GET',
    url: `/api/v1/projects/${id}/media/${report.exports.mp3}`,
    headers: { 'x-openstudio-token': TOKEN },
  });
  assert.equal(mp3Response.statusCode, 200);
  assert.match(String(mp3Response.headers['content-type']), /^audio\/mpeg/);

  const state = await api(app, 'GET', `/api/v1/projects/${id}/diagnosis`);
  assert.equal(state.status, 200, JSON.stringify(state.json));
  assert.equal(state.json.report.sourceSha256, report.sourceSha256);
  assert.equal(state.json.report.overall.score, report.overall.score);
  await app.close();
});

test('diagnosis rejects unsupported export formats', async () => {
  const { app } = await setup();
  const created = await api(app, 'POST', '/api/v1/projects', {
    title: '诊断格式',
    script: '测试。',
  });
  const result = await api(
    app,
    'POST',
    `/api/v1/projects/${created.json.manifest.id}/diagnosis/exports`,
    { formats: ['keynote'] },
  );
  assert.equal(result.status, 400, JSON.stringify(result.json));
  await app.close();
});
