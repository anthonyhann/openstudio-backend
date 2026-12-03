import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ProjectStore } from '../src/project-store.js';
import { resetAsrRuntimeForTests } from '../src/asr.js';
import { resetVoiceboxRuntimeForTests } from '../src/voicebox.js';
import { run } from '../src/util.js';

process.env.NODE_ENV = 'test';
process.env.OPENSTUDIO_ALLOW_MOCK = '1';

const TOKEN = 'test-token';

type FakeVoiceboxState = {
  profile: {
    id: string;
    name: string;
    description: string;
    language: string;
    voice_type: string;
    default_engine: string;
    sample_count: number;
    generation_count: number;
    created_at: string;
    updated_at: string;
  } | null;
  modelDownloaded: boolean;
  modelDownloading: boolean;
  downloadRequests: number;
  sampleUploads: number;
  generationRequests: number;
};

async function fakeVoicebox(audio: Buffer): Promise<{
  server: Server;
  state: FakeVoiceboxState;
  base: string;
}> {
  const now = new Date().toISOString();
  const state: FakeVoiceboxState = {
    profile: null,
    modelDownloaded: false,
    modelDownloading: false,
    downloadRequests: 0,
    sampleUploads: 0,
    generationRequests: 0,
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = request.url ?? '/';
      const json = (value: unknown, status = 200) => {
        response.statusCode = status;
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(value));
      };
      if (request.method === 'GET' && url === '/health') {
        return json({
          status: 'ok',
          model_loaded: state.modelDownloaded,
          model_downloaded: state.modelDownloaded,
          model_size: '0.6B',
          gpu_available: true,
          gpu_type: 'Metal (Apple Silicon via MLX)',
          backend_type: 'mlx',
          backend_variant: 'cpu',
        });
      }
      if (request.method === 'GET' && url === '/') {
        return json({ message: 'voicebox API', version: '0.6.1' });
      }
      if (request.method === 'GET' && url === '/models/status') {
        return json({
          models: [
            {
              model_name: 'qwen-tts-0.6B',
              display_name: 'Qwen TTS 0.6B',
              hf_repo_id: 'mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16',
              downloaded: state.modelDownloaded,
              downloading: state.modelDownloading,
              loaded: state.modelDownloaded,
              size_mb: state.modelDownloaded ? 1200 : null,
            },
          ],
        });
      }
      if (request.method === 'GET' && url === '/profiles') {
        return json(state.profile ? [state.profile] : []);
      }
      if (request.method === 'POST' && url === '/profiles') {
        const input = JSON.parse(body.toString('utf8') || '{}') as { name?: string; language?: string };
        state.profile = {
          id: 'profile-1',
          name: input.name ?? 'Clone',
          description: 'Created by test',
          language: input.language ?? 'zh',
          voice_type: 'cloned',
          default_engine: 'qwen',
          sample_count: 0,
          generation_count: 0,
          created_at: now,
          updated_at: now,
        };
        return json(state.profile);
      }
      if (request.method === 'POST' && url === '/profiles/profile-1/samples') {
        const text = body.toString('latin1');
        assert.match(text, /reference_text/);
        assert.match(text, /reference\.wav/);
        state.sampleUploads++;
        if (state.profile) state.profile.sample_count = 1;
        return json({
          id: 'sample-1',
          profile_id: 'profile-1',
          audio_path: 'profiles/profile-1/sample-1.wav',
          reference_text: '这是参考音逐字稿。',
        });
      }
      if (request.method === 'DELETE' && url === '/profiles/profile-1') {
        state.profile = null;
        return json({ message: 'deleted' });
      }
      if (request.method === 'POST' && url === '/models/download') {
        state.downloadRequests++;
        state.modelDownloading = true;
        return json({ message: 'download started' });
      }
      if (request.method === 'POST' && url === '/generate') {
        state.generationRequests++;
        return json({ id: 'generation-1', status: 'generating' });
      }
      if (request.method === 'GET' && url === '/generate/generation-1/status') {
        response.statusCode = 200;
        response.setHeader('content-type', 'text/event-stream');
        response.end(`data: ${JSON.stringify({ status: 'completed', duration: 0.8 })}\n\n`);
        return;
      }
      if (request.method === 'GET' && url === '/audio/generation-1') {
        response.statusCode = 200;
        response.setHeader('content-type', 'audio/wav');
        response.end(audio);
        return;
      }
      return json({ detail: `unhandled ${request.method} ${url}` }, 404);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, state, base: `http://127.0.0.1:${address.port}` };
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

test('Voicebox runtime, explicit model download, clone upload and synthesis use the real API shape', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-voicebox-test-'));
  const audioPath = join(root, 'voice.wav');
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=0.8',
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    audioPath,
  ]);
  const audio = await readFile(audioPath);
  const fake = await fakeVoicebox(audio);
  const asrDir = join(root, 'asr');
  await mkdir(asrDir);
  process.env.OPENSTUDIO_VOICEBOX_URL = fake.base;
  process.env.OPENSTUDIO_ASR_MODELS_DIR = asrDir;
  process.env.OPENSTUDIO_WHISPER_BIN = join(root, 'missing-whisper-cli');
  resetVoiceboxRuntimeForTests();
  resetAsrRuntimeForTests();
  try {
    const store = new ProjectStore(join(root, 'projects'));
    const app = await buildApp({ store, token: TOKEN });
    const project = await api(app, 'POST', '/api/v1/projects', {
      title: 'Voicebox 本地闭环',
      script: '这是参考音逐字稿。',
    });
    const id = project.json.manifest.id;

    const runtime = await api(app, 'GET', '/api/v1/voice/runtime');
    assert.equal(runtime.status, 200, JSON.stringify(runtime.json));
    assert.equal(runtime.json.voicebox.available, true);
    assert.equal(runtime.json.voicebox.version, '0.6.1');
    assert.equal(runtime.json.asr.available, false);

    const deniedAsr = await api(app, 'POST', '/api/v1/voice/runtime/asr/model', {
      consent: false,
    });
    assert.equal(deniedAsr.status, 409);
    assert.equal(deniedAsr.json.code, 'ASR_MODEL_CONSENT_REQUIRED');

    const denied = await api(app, 'POST', '/api/v1/voice/runtime/voicebox/model', {
      modelName: 'qwen-tts-0.6B',
      consent: false,
    });
    assert.equal(denied.status, 409);
    assert.equal(denied.json.code, 'VOICEBOX_MODEL_CONSENT_REQUIRED');

    const download = await api(app, 'POST', '/api/v1/voice/runtime/voicebox/model', {
      modelName: 'qwen-tts-0.6B',
      consent: true,
    });
    assert.equal(download.status, 202, JSON.stringify(download.json));
    assert.equal(fake.state.downloadRequests, 1);
    fake.state.modelDownloading = false;

    const clone = await api(app, 'POST', '/api/v1/voice/clones', {
      name: '测试克隆',
      referenceText: '这是参考音逐字稿。',
      filename: 'reference.wav',
      audioBase64: audio.toString('base64'),
      consent: true,
    });
    assert.equal(clone.status, 201, JSON.stringify(clone.json));
    assert.equal(fake.state.sampleUploads, 1);
    assert.equal(clone.json.template.id, 'voicebox:profile-1');

    const catalog = await api(app, 'GET', '/api/v1/voice/catalog');
    assert.ok(catalog.json.voices.some((voice: any) => voice.id === 'voicebox:profile-1'));

    const missingModel = await api(app, 'POST', `/api/v1/projects/${id}/voice/synthesize`, {
      baseRevision: project.json.manifest.currentRevision,
      text: project.json.script,
      voiceTemplateId: 'voicebox:profile-1',
    });
    assert.equal(missingModel.status, 409, JSON.stringify(missingModel.json));
    assert.equal(missingModel.json.code, 'VOICEBOX_MODEL_MISSING');

    fake.state.modelDownloaded = true;
    fake.state.modelDownloading = false;
    resetVoiceboxRuntimeForTests();
    const synthesized = await api(app, 'POST', `/api/v1/projects/${id}/voice/synthesize`, {
      baseRevision: project.json.manifest.currentRevision,
      text: project.json.script,
      voiceTemplateId: 'voicebox:profile-1',
    });
    assert.equal(synthesized.status, 200, JSON.stringify(synthesized.json));
    assert.equal(fake.state.generationRequests, 1);
    assert.equal(synthesized.json.take.provider, 'voicebox');
    assert.equal(synthesized.json.take.asr.status, 'not_run');
    assert.equal(synthesized.json.take.asrCer, null);
    assert.equal(synthesized.json.take.timingSource, 'manual');

    const approved = await api(
      app,
      'POST',
      `/api/v1/projects/${id}/voice/takes/${synthesized.json.take.id}/approve`,
      {},
    );
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const gate = await api(app, 'POST', `/api/v1/projects/${id}/gates/G2/run`, {});
    assert.equal(gate.status, 200, JSON.stringify(gate.json));
    assert.equal(gate.json.status, 'fail', JSON.stringify(gate.json));
    assert.equal(
      gate.json.checks.find((check: any) => check.name === 'asr-run').status,
      'fail',
    );
    await app.close();
  } finally {
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    delete process.env.OPENSTUDIO_VOICEBOX_URL;
    delete process.env.OPENSTUDIO_ASR_MODELS_DIR;
    delete process.env.OPENSTUDIO_WHISPER_BIN;
    resetVoiceboxRuntimeForTests();
    resetAsrRuntimeForTests();
  }
});
