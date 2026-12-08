import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import type { AsrResult } from './contract.js';
import {
  alignScript,
  mockAlignedTranscript,
  normalizeAsrText,
  timedCharsFromWhisperTokens,
  type AlignmentResult,
  type TimedAsrChar,
} from './asr-align.js';
import { ensureDir, exists, now, run } from './util.js';

const ASR_MODEL_PROFILES = {
  small: {
    id: 'ggml-small-q5_1',
    file: 'ggml-small-q5_1.bin',
    bytes: 190_085_487,
    sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
    label: 'Whisper small q5_1 · 中文',
  },
  medium: {
    id: 'ggml-medium-q5_0',
    file: 'ggml-medium-q5_0.bin',
    bytes: 539_212_467,
    sha256: '19fea4b380c3a618ec4723c3eef2eb785ffba0d0538cf43f8f235e7b3b34220f',
    label: 'Whisper medium q5_0 · 中文高精度',
  },
} as const;

const ACTIVE_ASR_MODEL =
  process.env.OPENSTUDIO_ASR_MODEL?.trim().toLowerCase() === 'medium'
    ? ASR_MODEL_PROFILES.medium
    : ASR_MODEL_PROFILES.small;

export const ASR_MODEL_ID = ACTIVE_ASR_MODEL.id;
export const ASR_MODEL_FILE = ACTIVE_ASR_MODEL.file;
export const ASR_MODEL_BYTES = ACTIVE_ASR_MODEL.bytes;
export const ASR_MODEL_SHA256 = ACTIVE_ASR_MODEL.sha256;
const ASR_MODEL_LABEL = ACTIVE_ASR_MODEL.label;

const ASR_MODEL_URLS = [
  process.env.OPENSTUDIO_ASR_MODEL_URL?.trim(),
  `https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/${ASR_MODEL_FILE}`,
  `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${ASR_MODEL_FILE}`,
].filter((value): value is string => Boolean(value));

type DownloadState = {
  status: 'downloading' | 'complete' | 'error';
  modelId: string;
  source: string;
  bytes: number;
  total: number;
  percent: number;
  startedAt: string;
  endedAt?: string;
  error?: string;
  path?: string;
};

let activeDownload: DownloadState | null = null;
let downloadPromise: Promise<void> | null = null;
let binaryVersionCache:
  | { path: string; mtimeMs: number; version: string; error?: string }
  | undefined;
let modelVerifyCache:
  | { path: string; size: number; mtimeMs: number; valid: boolean; error?: string }
  | undefined;

export function asrModelsDir() {
  return (
    process.env.OPENSTUDIO_ASR_MODELS_DIR?.trim() ||
    join(process.env.OPENSTUDIO_HOME?.trim() || join(homedir(), '.openstudio'), 'asr-models')
  );
}

export function asrModelPath() {
  return join(asrModelsDir(), ASR_MODEL_FILE);
}

function binaryCandidates() {
  const resources = process.env.OPENSTUDIO_RESOURCES?.trim();
  return [
    process.env.OPENSTUDIO_WHISPER_BIN?.trim(),
    process.env.OPENSTUDIO_ASR_BIN?.trim(),
    resources ? join(resources, 'asr', 'whisper-cli') : '',
    join(process.cwd(), '..', 'openstudio-frontend', 'vendor', 'asr', 'whisper-cli'),
    join(process.cwd(), 'vendor', 'asr', 'whisper-cli'),
    join(homedir(), 'www', 'github', 'openstudio-frontend', 'vendor', 'asr', 'whisper-cli'),
    '/opt/homebrew/bin/whisper-cli',
    '/usr/local/bin/whisper-cli',
  ].filter((value): value is string => Boolean(value));
}

export async function resolveAsrBinary() {
  for (const candidate of binaryCandidates()) {
    if (await exists(candidate)) return candidate;
  }
  return null;
}

async function binaryVersion(path: string) {
  try {
    const stat = await fs.stat(path);
    if (
      binaryVersionCache?.path === path &&
      binaryVersionCache.mtimeMs === stat.mtimeMs
    ) {
      return binaryVersionCache;
    }
    const { stdout, stderr } = await run(path, ['--version'], { timeout: 10_000 });
    const version =
      `${stdout}\n${stderr}`.split('\n').find((line) => line.trim())?.trim() ?? 'whisper.cpp';
    binaryVersionCache = { path, mtimeMs: stat.mtimeMs, version };
  } catch (error) {
    const stat = await fs.stat(path).catch(() => null);
    binaryVersionCache = {
      path,
      mtimeMs: stat?.mtimeMs ?? 0,
      version: '',
      error: error instanceof Error ? error.message.split('\n')[0] : String(error),
    };
  }
  return binaryVersionCache;
}

async function verifyModel(path: string) {
  try {
    const stat = await fs.stat(path);
    if (
      modelVerifyCache?.path === path &&
      modelVerifyCache.size === stat.size &&
      modelVerifyCache.mtimeMs === stat.mtimeMs
    ) {
      return modelVerifyCache;
    }
    if (stat.size !== ASR_MODEL_BYTES) {
      modelVerifyCache = {
        path,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        valid: false,
        error: `model size is ${stat.size} bytes; expected ${ASR_MODEL_BYTES}`,
      };
      return modelVerifyCache;
    }
    const digest = createHash('sha256');
    const handle = await fs.open(path, 'r');
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        digest.update(buffer.subarray(0, bytesRead));
      }
    } finally {
      await handle.close();
    }
    const actual = digest.digest('hex');
    modelVerifyCache = {
      path,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      valid: actual === ASR_MODEL_SHA256,
      ...(actual === ASR_MODEL_SHA256
        ? {}
        : { error: `model SHA256 is ${actual}; expected ${ASR_MODEL_SHA256}` }),
    };
  } catch (error) {
    modelVerifyCache = {
      path,
      size: 0,
      mtimeMs: 0,
      valid: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return modelVerifyCache;
}

export async function asrStatus() {
  const binary = await resolveAsrBinary();
  const version = binary ? await binaryVersion(binary) : null;
  const modelPath = asrModelPath();
  const modelExists = await exists(modelPath);
  const verification = modelExists ? await verifyModel(modelPath) : null;
  const modelReady = Boolean(verification?.valid);
  const state = !binary
    ? 'missing_binary'
    : activeDownload?.status === 'downloading'
      ? 'downloading'
      : !modelExists
        ? 'missing_model'
        : modelReady
          ? 'ready'
          : 'corrupt';
  return {
    available: Boolean(binary) && modelReady,
    state,
    binary: {
      path: binary ?? '',
      available: Boolean(binary),
      version: version?.version ?? '',
      error: version?.error,
    },
    model: {
      id: ASR_MODEL_ID,
      path: modelPath,
      available: modelReady,
      bytes: verification?.size ?? 0,
      expectedBytes: ASR_MODEL_BYTES,
      sha256: ASR_MODEL_SHA256,
      license: 'MIT (whisper.cpp model conversion)',
      error: verification?.error,
    },
    models: [
      {
        id: ASR_MODEL_ID,
        label: ASR_MODEL_LABEL,
        bytes: ASR_MODEL_BYTES,
        path: modelPath,
        downloaded: modelReady,
        downloading: activeDownload?.status === 'downloading',
        recommended: true,
      },
    ],
    download: activeDownload ? { ...activeDownload } : null,
    error: !binary
      ? 'whisper-cli is missing from this build. Reinstall OpenStudio or set OPENSTUDIO_WHISPER_BIN.'
      : !modelExists
        ? `${ASR_MODEL_LABEL} model is not downloaded. Download it once to enable local ASR and CER.`
        : !modelReady
          ? verification?.error ?? 'Whisper model failed integrity verification.'
          : undefined,
  };
}

function updateDownload(patch: Partial<DownloadState>) {
  if (!activeDownload) return;
  Object.assign(activeDownload, patch);
  if (activeDownload.total > 0) {
    activeDownload.percent = Math.max(
      0,
      Math.min(100, Math.round((activeDownload.bytes / activeDownload.total) * 1000) / 10),
    );
  }
}

async function downloadFrom(source: string, target: string) {
  const part = `${target}.${process.pid}.part`;
  const response = await fetch(source, {
    headers: { 'user-agent': 'OpenStudio/1 local-asr-model' },
    redirect: 'follow',
    signal: AbortSignal.timeout(30 * 60_000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status} from ${new URL(source).host}`);
  }
  const declared = Number(response.headers.get('content-length') ?? 0);
  updateDownload({
    source,
    bytes: 0,
    total: declared > 0 ? declared : ASR_MODEL_BYTES,
    percent: 0,
  });
  const handle = await fs.open(part, 'w', 0o600);
  const digest = createHash('sha256');
  let bytes = 0;
  try {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        await handle.write(chunk);
        digest.update(chunk);
        bytes += chunk.byteLength;
        updateDownload({ bytes });
      }
    } finally {
      reader.releaseLock();
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (bytes !== ASR_MODEL_BYTES) {
    await fs.unlink(part).catch(() => undefined);
    throw new Error(`downloaded ${bytes} bytes; expected ${ASR_MODEL_BYTES}`);
  }
  const actual = digest.digest('hex');
  if (actual !== ASR_MODEL_SHA256) {
    await fs.unlink(part).catch(() => undefined);
    throw new Error(`SHA256 mismatch: ${actual}`);
  }
  await fs.rename(part, target);
  await fs.chmod(target, 0o600);
  modelVerifyCache = undefined;
}

async function downloadAsrModel() {
  const target = asrModelPath();
  await ensureDir(dirname(target));
  let lastError = '';
  for (const source of ASR_MODEL_URLS) {
    try {
      updateDownload({ source, bytes: 0, total: ASR_MODEL_BYTES, percent: 0, error: undefined });
      await downloadFrom(source, target);
      updateDownload({
        status: 'complete',
        bytes: ASR_MODEL_BYTES,
        total: ASR_MODEL_BYTES,
        percent: 100,
        endedAt: now(),
        path: target,
        error: undefined,
      });
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  updateDownload({ status: 'error', endedAt: now(), error: lastError || 'download failed' });
  throw Object.assign(new Error(`ASR model download failed: ${lastError}`), {
    statusCode: 502,
    code: 'ASR_MODEL_DOWNLOAD_FAILED',
  });
}

export async function triggerAsrModelDownload() {
  const target = asrModelPath();
  if ((await exists(target)) && (await verifyModel(target)).valid) {
    activeDownload = {
      status: 'complete',
      modelId: ASR_MODEL_ID,
      source: 'local',
      bytes: ASR_MODEL_BYTES,
      total: ASR_MODEL_BYTES,
      percent: 100,
      startedAt: now(),
      endedAt: now(),
      path: target,
    };
    return { ...activeDownload };
  }
  if (downloadPromise) return activeDownload ? { ...activeDownload } : null;
  activeDownload = {
    status: 'downloading',
    modelId: ASR_MODEL_ID,
    source: ASR_MODEL_URLS[0] ?? '',
    bytes: 0,
    total: ASR_MODEL_BYTES,
    percent: 0,
    startedAt: now(),
  };
  downloadPromise = downloadAsrModel()
    .catch(() => undefined)
    .finally(() => {
      downloadPromise = null;
    });
  return { ...activeDownload };
}

export function resetAsrRuntimeForTests() {
  activeDownload = null;
  downloadPromise = null;
  binaryVersionCache = undefined;
  modelVerifyCache = undefined;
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

type WhisperToken = {
  text?: string;
  offsets?: { from?: number; to?: number };
  id?: number;
  p?: number;
};

type WhisperJson = {
  transcription?: Array<{ tokens?: WhisperToken[] }>;
};

function parseWhisperTokens(raw: WhisperJson) {
  const tokens: Array<{ text: string; start: number; end: number }> = [];
  let text = '';
  for (const segment of raw.transcription ?? []) {
    for (const token of segment.tokens ?? []) {
      const value = token.text ?? '';
      if (!value || /^\[[^\]]+\]$/u.test(value.trim()) || /^<\|.+\|>$/u.test(value.trim())) {
        continue;
      }
      const from = Number(token.offsets?.from);
      const to = Number(token.offsets?.to);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue;
      tokens.push({ text: value, start: from / 1000, end: to / 1000 });
      text += value;
    }
  }
  return { tokens, text: text.replace(/\s+/g, ' ').trim() };
}

async function runWhisper(binary: string, model: string, wav: string, prefix: string) {
  const base = [
    '-m',
    model,
    '-f',
    wav,
    '-l',
    'zh',
    '-t',
    '4',
    '-bs',
    '5',
    '-bo',
    '5',
    '-ojf',
    '-of',
    prefix,
    '-np',
    '-pp',
  ];
  try {
    await run(binary, base, { timeout: 15 * 60_000 });
  } catch (first) {
    try {
      await run(binary, [...base, '-ng'], { timeout: 15 * 60_000 });
    } catch (second) {
      const detail = second instanceof Error ? second.message : first instanceof Error ? first.message : String(second);
      throw new Error(`whisper-cli failed: ${detail.split('\n')[0]}`);
    }
  }
  const raw = JSON.parse(await fs.readFile(`${prefix}.json`, 'utf8')) as WhisperJson;
  return parseWhisperTokens(raw);
}

export type AsrArtifacts = {
  result: AsrResult;
  alignment?: AlignmentResult;
  words?: {
    schema: 'openstudio.words/2';
    text: string;
    duration: number;
    provider: string;
    model: string;
    asr: AsrResult;
    units: AlignmentResult['units'];
  };
};

function resultBase(model: string): AsrResult {
  return {
    status: 'not_run',
    engine: 'whisper.cpp',
    model,
    text: '',
    at: now(),
  };
}

function alignmentResult(
  reference: string,
  asrText: string,
  asrChars: TimedAsrChar[],
  duration: number,
  model: string,
): AsrArtifacts {
  const alignment = alignScript(reference, asrChars, duration);
  const result: AsrResult = {
    status:
      alignment.cer <= 0.25 && alignment.coverage >= 0.5 ? 'pass' : 'fail',
    engine: 'whisper.cpp',
    model,
    text: asrText,
    cer: alignment.cer,
    coverage: alignment.coverage,
    units: alignment.units.length,
    duration,
    at: now(),
    ...(alignment.cer > 0.25
      ? { error: `CER ${(alignment.cer * 100).toFixed(1)}% exceeds 25%` }
      : alignment.coverage < 0.5
        ? { error: `script coverage ${(alignment.coverage * 100).toFixed(1)}% is below 50%` }
        : {}),
  };
  return { result, alignment };
}

export async function transcribeTake(input: {
  audioPath: string;
  text: string;
  duration: number;
  provider: string;
  model: string;
  testMock?: boolean;
}): Promise<AsrArtifacts> {
  const started = resultBase(ASR_MODEL_ID);
  if (input.testMock) {
    const chars = mockAlignedTranscript(input.text, input.duration);
    const artifacts = alignmentResult(
      input.text,
      input.text,
      chars,
      input.duration,
      'test-alignment',
    );
    artifacts.result.engine = 'test-alignment';
    return artifacts;
  }
  const binary = await resolveAsrBinary();
  if (!binary) {
    return {
      result: {
        ...started,
        error:
          'whisper-cli is missing from this build. ASR did not run; G2 will stay blocked.',
      },
    };
  }
  const model = asrModelPath();
  if (!(await exists(model)) || !(await verifyModel(model)).valid) {
    return {
      result: {
        ...started,
        error:
          `${ASR_MODEL_LABEL} is not ready. Download the selected local ASR model before approving this take.`,
      },
    };
  }
  const work = await fs.mkdtemp(join(tmpdir(), 'openstudio-asr-'));
  let whisperInput = input.audioPath;
  try {
    const extension = extname(input.audioPath).toLowerCase();
    if (!['.wav', '.mp3', '.flac', '.ogg'].includes(extension)) {
      whisperInput = join(work, 'audio.wav');
      await run(
        'ffmpeg',
        [
          '-v',
          'error',
          '-y',
          '-i',
          input.audioPath,
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'pcm_s16le',
          whisperInput,
        ],
        { timeout: 120_000 },
      );
    }
    const duration = Number.isFinite(input.duration) && input.duration > 0
      ? input.duration
      : await ffprobeDuration(whisperInput);
    const parsed = await runWhisper(binary, model, whisperInput, join(work, 'result'));
    if (!parsed.tokens.length) {
      return {
        result: {
          ...started,
          status: 'fail',
          text: '',
          duration,
          error: 'whisper.cpp returned no timed tokens.',
        },
      };
    }
    const chars = timedCharsFromWhisperTokens(parsed.tokens);
    const artifacts = alignmentResult(
      input.text,
      parsed.text,
      chars,
      duration,
      ASR_MODEL_ID,
    );
    artifacts.result.engine = 'whisper.cpp';
    artifacts.words = {
      schema: 'openstudio.words/2',
      text: input.text,
      duration,
      provider: input.provider,
      model: input.model,
      asr: artifacts.result,
      units: artifacts.alignment?.units ?? [],
    };
    return artifacts;
  } catch (error) {
    return {
      result: {
        ...started,
        status: 'fail',
        duration: input.duration,
        error: error instanceof Error ? error.message : String(error),
      },
    };
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type RawTranscript = {
  status: 'pass' | 'fail' | 'not_run';
  engine: string;
  model: string;
  text: string;
  duration: number;
  tokens: Array<{ text: string; start: number; end: number }>;
  error?: string;
  at: string;
};

export async function transcribeAudio(input: {
  audioPath: string;
  duration: number;
  testMock?: boolean;
  testMockText?: string;
}): Promise<RawTranscript> {
  const base: RawTranscript = {
    status: 'not_run',
    engine: 'whisper.cpp',
    model: ASR_MODEL_ID,
    text: '',
    duration: input.duration,
    tokens: [],
    at: now(),
  };
  if (input.testMock) {
    const text = input.testMockText?.trim() ?? '';
    if (!text) return { ...base, status: 'fail', engine: 'test-transcript' };
    const chars = Array.from(text.replace(/\s+/gu, ''));
    const step = Math.max(0.02, input.duration / Math.max(1, chars.length));
    return {
      ...base,
      status: 'pass',
      engine: 'test-transcript',
      text,
      tokens: chars.map((char, index) => ({
        text: char,
        start: index * step,
        end: Math.min(input.duration, (index + 1) * step),
      })),
    };
  }
  const binary = await resolveAsrBinary();
  if (!binary) {
    return {
      ...base,
      status: 'fail',
      error: 'whisper-cli is missing from this build; speech-rate analysis was skipped.',
    };
  }
  const model = asrModelPath();
  if (!(await exists(model)) || !(await verifyModel(model)).valid) {
    return {
      ...base,
      status: 'fail',
      error: `${ASR_MODEL_LABEL} is not ready; speech-rate analysis was skipped.`,
    };
  }
  const work = await fs.mkdtemp(join(tmpdir(), 'openstudio-diagnosis-asr-'));
  let whisperInput = input.audioPath;
  try {
    const extension = extname(input.audioPath).toLowerCase();
    if (!['.wav', '.mp3', '.flac', '.ogg'].includes(extension)) {
      whisperInput = join(work, 'audio.wav');
      await run(
        'ffmpeg',
        [
          '-v',
          'error',
          '-y',
          '-i',
          input.audioPath,
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'pcm_s16le',
          whisperInput,
        ],
        { timeout: 120_000 },
      );
    }
    const parsed = await runWhisper(binary, model, whisperInput, join(work, 'result'));
    if (!parsed.tokens.length) {
      return {
        ...base,
        status: 'fail',
        error: 'whisper.cpp returned no timed tokens.',
      };
    }
    return {
      ...base,
      status: 'pass',
      text: parsed.text,
      tokens: parsed.tokens,
    };
  } catch (error) {
    return {
      ...base,
      status: 'fail',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
