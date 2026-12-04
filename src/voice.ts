import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import type { VoiceTake, VoiceTemplate } from './contract.js';
import { voiceTemplateSchema } from './contract.js';
import { type ProjectStore } from './project-store.js';
import { transcribeTake } from './asr.js';
import { applyPronunciationLexicon, pronunciationSpeechHash } from './pronunciation.js';
import { ensureDir, exists, now, run, sha256, uid } from './util.js';
import { providerStatuses, synthesizeWithProvider, type ProviderSynthesis, type WordTiming } from './voice-providers.js';
import {
  listVoiceboxTemplates,
  synthesizeWithVoicebox,
  voiceboxTemplateById,
} from './voicebox.js';

export { providerStatuses };

const DEFAULT_OPENFILM_VOICES = join(
  process.env.OPENSTUDIO_OPENFILM_ROOT ?? join(homedir(), 'www', 'ai', 'openfilm'),
  'packages',
  'openfilm',
  'library',
  'voices.json',
);

type RawVoiceCatalog = {
  providers?: Array<{ id: string; name?: string; models?: Array<{ id: string; name?: string }> }>;
  voices?: Array<{
    provider: string;
    id: string;
    name: string;
    description?: string;
    gender?: string | null;
    language?: string | null;
    tags?: string[];
    sample?: string;
  }>;
};

function providerSupportsTiming(provider: string) {
  return ['elevenlabs', 'inworld', 'cartesia', 'openfilm'].includes(provider);
}

async function openFilmCatalog(): Promise<VoiceTemplate[]> {
  const file = process.env.OPENSTUDIO_VOICES_PATH ?? DEFAULT_OPENFILM_VOICES;
  if (!(await exists(file))) return [];
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as RawVoiceCatalog;
    const models = new Map(
      (raw.providers ?? []).map((provider) => [provider.id, provider.models?.[0]?.id ?? '']),
    );
    return (raw.voices ?? []).map((voice) =>
      voiceTemplateSchema.parse({
        id: `openfilm:${voice.provider}:${voice.id}`,
        provider: voice.provider === 'openfilm' ? 'openfilm' : voice.provider,
        voiceId: voice.id,
        model: models.get(voice.provider) ?? '',
        kind: 'preset',
        name: voice.name,
        language: voice.language ?? null,
        gender: voice.gender ?? null,
        tags: voice.tags ?? [],
        description: voice.description ?? '',
        sampleUrl: null,
        capabilities: {
          wordTimings: providerSupportsTiming(voice.provider),
          cloning: ['elevenlabs', 'inworld', 'openfilm'].includes(voice.provider),
        },
        authSource: 'user-key',
      }),
    );
  } catch {
    return [];
  }
}

async function durableCatalog(): Promise<VoiceTemplate[]> {
  const path = process.env.OPENSTUDIO_VOICE_CATALOG;
  if (!path || !(await exists(path))) return [];
  try {
    const raw = JSON.parse(await fs.readFile(path, 'utf8')) as unknown;
    const items = Array.isArray(raw) ? raw : (raw as { voices?: unknown[] }).voices ?? [];
    return items.map((value) => voiceTemplateSchema.parse(value));
  } catch {
    return [];
  }
}

async function mockTemplate(): Promise<VoiceTemplate | null> {
  if (process.env.NODE_ENV !== 'test' && process.env.OPENSTUDIO_ALLOW_MOCK !== '1') return null;
  return {
    id: 'mock:zh:test-tone',
    provider: 'mock',
    voiceId: 'test-tone',
    model: 'tone',
    kind: 'preset',
    name: 'Test tone',
    language: 'zh',
    gender: null,
    tags: ['test'],
    description: 'Development-only tone generator. Never used as a silent fallback.',
    sampleUrl: null,
    capabilities: { wordTimings: false, cloning: false },
    authSource: 'test',
  };
}

export async function listVoiceCatalog(): Promise<VoiceTemplate[]> {
  const [openfilm, durable, local, mock] = await Promise.all([
    openFilmCatalog(),
    durableCatalog(),
    listVoiceboxTemplates(),
    mockTemplate(),
  ]);
  return [...local, ...durable, ...openfilm, ...(mock ? [mock] : [])];
}

async function ffprobeDuration(file: string) {
  const { stdout } = await run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=nw=1:nk=1',
    file,
  ]);
  return Number(stdout.trim());
}

function estimateDuration(text: string) {
  const chars = text.replace(/\s+/g, '').length;
  return Math.max(1, Math.min(600, chars / 5.2 + 0.8));
}

async function synthMock(text: string, output: string) {
  const duration = estimateDuration(text);
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=220:sample_rate=24000:duration=${duration.toFixed(3)}`,
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    output,
  ]);
}

async function synthLocal(text: string, voice: VoiceTemplate, output: string) {
  const base =
    voice.provider === 'openfilm'
      ? process.env.OPENSTUDIO_OPENFILM_VOICE_URL
      : process.env.OPENSTUDIO_AVIARY_URL;
  if (!base) {
    throw Object.assign(
      new Error(
        'The local OpenFilm voice backend is not connected.',
      ),
      { statusCode: 409 },
    );
  }
  const response = await fetch(`${base.replace(/\/$/, '')}/v1/synthesize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text,
      voice: voice.voiceId,
      voice_id: voice.voiceId,
      model: voice.model,
      seed: 20261113,
      out_path: output,
      language: 'zh',
    }),
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw Object.assign(new Error(`local voice provider answered ${response.status}: ${detail.slice(0, 300)}`), {
      statusCode: 502,
    });
  }
  const type = response.headers.get('content-type') ?? '';
  if (type.startsWith('audio/')) {
    await fs.writeFile(output, Buffer.from(await response.arrayBuffer()));
    return;
  }
  const body = (await response.json().catch(() => ({}))) as {
    out_path?: string;
    audio_base64?: string;
    path?: string;
  };
  if (body.audio_base64) {
    await fs.writeFile(output, Buffer.from(body.audio_base64, 'base64'));
    return;
  }
  const candidate = body.out_path ?? body.path;
  if (candidate && (await exists(candidate))) {
    await fs.copyFile(candidate, output);
    return;
  }
  throw Object.assign(new Error('local voice provider returned no audio'), { statusCode: 502 });
}

function vttTimestamp(seconds: number) {
  const value = Math.max(0, seconds);
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const secs = Math.floor(value % 60);
  const ms = Math.round((value - Math.floor(value)) * 1000);
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function wordsVtt(words: WordTiming[]) {
  const cues: WordTiming[][] = [];
  let current: WordTiming[] = [];
  const length = () => current.reduce((sum, word) => sum + word.text.length, 0);
  for (const word of words) {
    current.push(word);
    const span = current.at(-1)!.end - current[0]!.start;
    if (length() >= 16 || span >= 2.8) {
      cues.push(current);
      current = [];
    }
  }
  if (current.length) cues.push(current);
  return (
    'WEBVTT\n\n' +
    cues
      .map(
        (cue, index) =>
          `${index + 1}\n${vttTimestamp(cue[0]!.start)} --> ${vttTimestamp(cue.at(-1)!.end)}\n${cue.map((word) => word.text).join('')}\n`,
      )
      .join('\n')
  );
}

export async function synthesizeVoice(
  store: ProjectStore,
  id: string,
  input: {
    baseRevision: string;
    text: string;
    voiceTemplateId: string;
    actor: { kind: 'human' | 'agent'; id: string };
  },
) {
  const manifest = await store.readManifest(id);
  if (manifest.currentRevision !== input.baseRevision) {
    throw Object.assign(new Error('revision conflict'), { statusCode: 409, currentRevision: manifest.currentRevision });
  }
  const voiceState = await store.readVoice(id);
  const applied = applyPronunciationLexicon(input.text, voiceState.lexicon);
  const spokenText = applied.text;
  const catalog = await listVoiceCatalog();
  let voice = catalog.find((item) => item.id === input.voiceTemplateId);
  if (!voice && input.voiceTemplateId.startsWith('voicebox:')) {
    voice = (await voiceboxTemplateById(input.voiceTemplateId)) ?? undefined;
  }
  if (!voice) throw Object.assign(new Error('voice template not found'), { statusCode: 404 });
  const takeId = uid();
  let rel = `voice/${safeFile(takeId)}.wav`;
  let output = store.path(id, rel);
  let providerResult: ProviderSynthesis | null = null;
  let voiceboxGenerationId = '';
  await ensureDir(join(store.projectDir(id), 'voice'));
  store.emitEvent(id, 'voice.progress', {
    phase: 'synthesizing',
    provider: voice.provider,
    voiceName: voice.name,
  });
  try {
    if (voice.provider === 'mock') {
      await synthMock(spokenText, output);
    } else if (voice.provider === 'voicebox') {
      const generated = await synthesizeWithVoicebox({
        voice,
        text: spokenText,
        output,
        onProgress: (state) => {
          store.emitEvent(id, 'voice.progress', {
            phase: 'voicebox',
            provider: voice.provider,
            status: state.status,
            duration: state.duration,
            ...(state.error ? { error: state.error } : {}),
          });
        },
      });
      voiceboxGenerationId = generated.generationId;
      rel = `voice/${safeFile(takeId)}.${generated.ext}`;
      if (generated.ext !== 'wav') {
        const renamed = store.path(id, rel);
        await fs.rename(output, renamed);
        output = renamed;
      }
    } else if (voice.provider === 'openfilm' && process.env.OPENSTUDIO_OPENFILM_VOICE_URL) {
      await synthLocal(spokenText, voice, output);
    } else {
      const temporary = store.path(id, `voice/${safeFile(takeId)}.provider`);
      try {
        providerResult = await synthesizeWithProvider(voice.provider, voice, spokenText, temporary);
      } catch (error) {
        const value = error instanceof Error ? error : new Error(String(error));
        if (!(value as Error & { statusCode?: number }).statusCode) {
          (value as Error & { statusCode?: number }).statusCode = 502;
        }
        throw value;
      }
      rel = `voice/${safeFile(takeId)}.${providerResult.ext}`;
      output = store.path(id, rel);
      await fs.rename(temporary, output);
    }
  } catch (error) {
    store.emitEvent(id, 'voice.progress', {
      phase: 'failed',
      provider: voice.provider,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  if (!(await exists(output))) throw new Error('voice provider did not create a file');
  const duration = await ffprobeDuration(output);
  store.emitEvent(id, 'voice.progress', {
    phase: 'asr',
    provider: voice.provider,
    state: 'running',
  });
  const asrArtifacts = await transcribeTake({
    audioPath: output,
    text: spokenText,
    duration,
    provider: voice.provider,
    model: voice.model,
    testMock:
      voice.provider === 'mock' &&
      process.env.NODE_ENV === 'test' &&
      process.env.OPENSTUDIO_ALLOW_MOCK === '1',
  });
  const asr = asrArtifacts.result;
  store.emitEvent(id, 'voice.progress', {
    phase: 'asr',
    provider: voice.provider,
    state: asr.status,
    cer: asr.cer,
    coverage: asr.coverage,
    ...(asr.error ? { error: asr.error } : {}),
  });
  let wordTimingsPath = '';
  let timingSource: VoiceTake['timingSource'] = providerResult?.timingSource ?? 'manual';
  if (providerResult?.words.length) {
    const wordsRel = `voice/${safeFile(takeId)}.words.json`;
    const vttRel = `voice/${safeFile(takeId)}.words.vtt`;
    await fs.writeFile(
      store.path(id, wordsRel),
      `${JSON.stringify(
        {
          schema: 'openstudio.words/1',
          text: spokenText,
          duration,
          provider: voice.provider,
          model: voice.model,
          words: providerResult.words,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    await fs.writeFile(store.path(id, vttRel), wordsVtt(providerResult.words), { mode: 0o600 });
    wordTimingsPath = vttRel;
  } else if (asr.status === 'pass' && asrArtifacts.alignment) {
    const wordsRel = `voice/${safeFile(takeId)}.words.json`;
    const vttRel = `voice/${safeFile(takeId)}.words.vtt`;
    await fs.writeFile(
      store.path(id, wordsRel),
      `${JSON.stringify(
        asrArtifacts.words ?? {
          schema: 'openstudio.words/2',
          text: spokenText,
          duration,
          provider: voice.provider,
          model: voice.model,
          asr,
          units: asrArtifacts.alignment.units,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    await fs.writeFile(store.path(id, vttRel), asrArtifacts.alignment.vtt, { mode: 0o600 });
    wordTimingsPath = vttRel;
    timingSource = 'asr';
  }
  const take: VoiceTake = {
    id: takeId,
    voiceTemplateId: voice.id,
    provider: voice.provider,
    model: voice.model,
    voiceId: voice.voiceId,
    text: input.text,
    textHash: sha256(input.text),
    spokenText,
    spokenTextHash: sha256(spokenText),
    lexiconHash: pronunciationSpeechHash(voiceState.lexicon),
    pronunciation: applied.replacements,
    audioPath: rel,
    audioSha: sha256(await fs.readFile(output)),
    duration,
    wordTimingsPath,
    timingSource,
    asrCer: typeof asr.cer === 'number' ? asr.cer : null,
    asr,
    status: 'draft',
    createdAt: now(),
  };
  const snapshot = await store.setVoiceTake(id, input.baseRevision, input.actor, take);
  store.emitEvent(id, 'voice.progress', {
    phase: 'complete',
    provider: voice.provider,
    takeId: take.id,
    duration: take.duration,
    asrCer: take.asrCer,
    timingSource: take.timingSource,
    ...(voiceboxGenerationId ? { voiceboxGenerationId } : {}),
  });
  return { take, snapshot };
}

function safeFile(value: string) {
  return basename(value).replace(/[^\w.-]+/g, '-');
}

export async function importVoice(
  store: ProjectStore,
  id: string,
  input: {
    baseRevision: string;
    text: string;
    filename: string;
    bytes: Uint8Array;
    actor: { kind: 'human' | 'agent'; id: string };
  },
) {
  const ext = extname(input.filename).toLowerCase();
  if (!['.wav', '.mp3', '.m4a', '.aac', '.ogg', '.flac'].includes(ext)) {
    throw Object.assign(new Error('unsupported audio format'), { statusCode: 400 });
  }
  const takeId = uid();
  const rel = `voice/${takeId}${ext}`;
  const output = store.path(id, rel);
  await fs.writeFile(output, input.bytes, { mode: 0o600 });
  const duration = await ffprobeDuration(output);
  const asrArtifacts = await transcribeTake({
    audioPath: output,
    text: input.text,
    duration,
    provider: 'voicebox',
    model: 'imported',
  });
  const asr = asrArtifacts.result;
  let wordTimingsPath = '';
  if (asr.status === 'pass' && asrArtifacts.alignment) {
    const wordsRel = `voice/${takeId}.words.json`;
    const vttRel = `voice/${takeId}.words.vtt`;
    await fs.writeFile(
      store.path(id, wordsRel),
      `${JSON.stringify(
        asrArtifacts.words ?? {
          schema: 'openstudio.words/2',
          text: input.text,
          duration,
          provider: 'voicebox',
          model: 'imported',
          asr,
          units: asrArtifacts.alignment.units,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    await fs.writeFile(store.path(id, vttRel), asrArtifacts.alignment.vtt, { mode: 0o600 });
    wordTimingsPath = vttRel;
  }
  const take: VoiceTake = {
    id: takeId,
    voiceTemplateId: 'imported:owner',
    provider: 'voicebox',
    model: 'imported',
    voiceId: 'owner',
    text: input.text,
    textHash: sha256(input.text),
    pronunciation: [],
    audioPath: rel,
    audioSha: sha256(input.bytes),
    duration,
    wordTimingsPath,
    timingSource: asr.status === 'pass' ? 'asr' : 'manual',
    asrCer: typeof asr.cer === 'number' ? asr.cer : null,
    asr,
    status: 'draft',
    createdAt: now(),
  };
  const snapshot = await store.setVoiceTake(id, input.baseRevision, input.actor, take);
  return { take, snapshot };
}

export async function refreshVoiceTakeAsr(store: ProjectStore, id: string, takeId: string) {
  const voice = await store.readVoice(id);
  const take = voice.takes.find((item) => item.id === takeId);
  if (!take) throw Object.assign(new Error('voice take not found'), { statusCode: 404 });
  const audioPath = store.path(id, take.audioPath);
  if (!(await exists(audioPath))) {
    throw Object.assign(new Error('voice take audio is missing'), { statusCode: 404 });
  }
  const artifacts = await transcribeTake({
    audioPath,
    text: take.spokenText ?? take.text,
    duration: take.duration,
    provider: take.provider,
    model: take.model,
  });
  const wordsRel = `voice/${take.id}.words.json`;
  const vttRel = `voice/${take.id}.words.vtt`;
  let wordTimingsPath = '';
  if (artifacts.result.status === 'pass' && artifacts.alignment && artifacts.words) {
    await fs.writeFile(store.path(id, wordsRel), `${JSON.stringify(artifacts.words, null, 2)}\n`, {
      mode: 0o600,
    });
    await fs.writeFile(store.path(id, vttRel), artifacts.alignment.vtt, { mode: 0o600 });
    wordTimingsPath = vttRel;
  } else {
    await fs.rm(store.path(id, wordsRel), { force: true }).catch(() => undefined);
    await fs.rm(store.path(id, vttRel), { force: true }).catch(() => undefined);
  }
  const next = await store.updateVoiceTakeAsr(id, takeId, {
    asr: artifacts.result,
    asrCer: typeof artifacts.result.cer === 'number' ? artifacts.result.cer : null,
    wordTimingsPath,
    timingSource: wordTimingsPath ? 'asr' : 'manual',
  });
  return { take: next, snapshot: await store.snapshot(id) };
}
