import { promises as fs } from 'node:fs';
import { basename, extname } from 'node:path';
import type { VoiceTemplate } from './contract.js';
import { voiceTemplateSchema } from './contract.js';
import { now } from './util.js';

const STATUS_CACHE_MS = 1_500;
const DEFAULT_MODEL_SIZE = '0.6B';

export type VoiceboxProfile = {
  id: string;
  name: string;
  description?: string | null;
  language?: string | null;
  voice_type?: string;
  default_engine?: string | null;
  sample_count?: number;
  generation_count?: number;
  created_at?: string;
  updated_at?: string;
};

export type VoiceboxModelStatus = {
  model_name: string;
  display_name: string;
  hf_repo_id?: string | null;
  downloaded: boolean;
  downloading: boolean;
  loaded?: boolean;
  size_mb?: number | null;
  progress?: {
    percent: number;
    bytes: number;
    total: number;
    filename?: string | null;
    status: string;
    error?: string;
    updatedAt: string;
  };
};

export type VoiceboxHealth = {
  status?: string;
  model_loaded?: boolean;
  model_downloaded?: boolean;
  model_size?: string | null;
  gpu_available?: boolean;
  gpu_type?: string | null;
  backend_type?: string | null;
  backend_variant?: string | null;
};

export type VoiceboxRuntime = {
  configured: boolean;
  available: boolean;
  state: 'ready' | 'starting' | 'unavailable' | 'missing';
  url: string;
  version: string;
  health: VoiceboxHealth | null;
  models: VoiceboxModelStatus[];
  profiles: VoiceboxProfile[];
  error?: string;
  bin?: string;
  dataDir?: string;
  modelsDir?: string;
  logPath?: string;
};

type StatusCache = {
  at: number;
  value: VoiceboxRuntime;
};

let statusCache: StatusCache | null = null;
const modelProgress = new Map<string, NonNullable<VoiceboxModelStatus['progress']>>();
const progressTrackers = new Set<string>();

export function resetVoiceboxRuntimeForTests() {
  statusCache = null;
  modelProgress.clear();
  progressTrackers.clear();
}

function ensureProgressTracker(modelName: string) {
  if (progressTrackers.has(modelName) || !baseUrl()) return;
  progressTrackers.add(modelName);
  void (async () => {
    try {
      const response = await fetch(
        `${baseUrl()}/models/progress/${encodeURIComponent(modelName)}`,
        {
          headers: { accept: 'text/event-stream' },
          signal: AbortSignal.timeout(30 * 60_000),
        },
      );
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload) continue;
            let event: {
              current?: number;
              total?: number;
              progress?: number;
              filename?: string | null;
              status?: string;
              error?: string;
            };
            try {
              event = JSON.parse(payload) as typeof event;
            } catch {
              continue;
            }
            const status = event.status ?? 'downloading';
            modelProgress.set(modelName, {
              percent: Math.max(0, Math.min(100, Number(event.progress ?? 0))),
              bytes: Number(event.current ?? 0),
              total: Number(event.total ?? 0),
              filename: event.filename ?? null,
              status,
              ...(event.error ? { error: event.error } : {}),
              updatedAt: now(),
            });
            if (status === 'complete' || status === 'error') return;
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    } catch {
      // Progress is optional; model status remains authoritative.
    } finally {
      progressTrackers.delete(modelName);
    }
  })();
}

function baseUrl() {
  return (
    process.env.OPENSTUDIO_VOICEBOX_URL?.trim() ||
    process.env.OPENSTUDIO_AVIARY_URL?.trim() ||
    ''
  ).replace(/\/+$/, '');
}

function configuredButUnavailable(error: string, state: VoiceboxRuntime['state'] = 'unavailable'): VoiceboxRuntime {
  return {
    configured: true,
    available: false,
    state,
    url: baseUrl(),
    version: '',
    health: null,
    models: [],
    profiles: [],
    error,
    bin: process.env.OPENSTUDIO_VOICEBOX_BIN?.trim(),
    dataDir: process.env.OPENSTUDIO_VOICEBOX_DATA_DIR?.trim(),
    modelsDir: process.env.OPENSTUDIO_VOICEBOX_MODELS_DIR?.trim(),
    logPath: process.env.OPENSTUDIO_VOICEBOX_LOG?.trim(),
  };
}

function missingRuntime(): VoiceboxRuntime {
  return {
    configured: false,
    available: false,
    state: 'missing',
    url: '',
    version: '',
    health: null,
    models: [],
    profiles: [],
    error:
      'Voicebox runtime is not running. The desktop app starts the bundled sidecar automatically; in development set OPENSTUDIO_VOICEBOX_URL.',
    bin: process.env.OPENSTUDIO_VOICEBOX_BIN?.trim(),
    dataDir: process.env.OPENSTUDIO_VOICEBOX_DATA_DIR?.trim(),
    modelsDir: process.env.OPENSTUDIO_VOICEBOX_MODELS_DIR?.trim(),
    logPath: process.env.OPENSTUDIO_VOICEBOX_LOG?.trim(),
  };
}

function detailFromBody(text: string) {
  if (!text) return '';
  try {
    const value = JSON.parse(text) as { detail?: unknown; error?: unknown; message?: unknown };
    const detail = value.detail ?? value.error ?? value.message;
    return typeof detail === 'string' ? detail : JSON.stringify(detail);
  } catch {
    return text.slice(0, 500);
  }
}

function voiceboxError(message: string, statusCode = 502, code = 'VOICEBOX_ERROR', hint?: string) {
  return Object.assign(new Error(message), {
    statusCode,
    code,
    ...(hint ? { hint } : {}),
  });
}

async function request<T>(
  path: string,
  options: {
    method?: string;
    json?: unknown;
    form?: FormData;
    timeout?: number;
  } = {},
): Promise<T> {
  const root = baseUrl();
  if (!root) throw voiceboxError('Voicebox runtime is not connected.', 409, 'VOICEBOX_UNAVAILABLE');
  let response: Response;
  try {
    response = await fetch(`${root}${path}`, {
      method: options.method ?? (options.json || options.form ? 'POST' : 'GET'),
      headers: {
        ...(options.json ? { 'content-type': 'application/json' } : {}),
        accept: 'application/json',
      },
      ...(options.json ? { body: JSON.stringify(options.json) } : {}),
      ...(options.form ? { body: options.form } : {}),
      signal: AbortSignal.timeout(options.timeout ?? 30_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw voiceboxError(
      `Voicebox is not reachable at ${root}: ${message}`,
      409,
      'VOICEBOX_UNAVAILABLE',
      'Start OpenStudio normally so the bundled Voicebox sidecar can launch. Do not fall back to a cloud voice.',
    );
  }
  if (!response.ok) {
    const detail = detailFromBody(await response.text().catch(() => ''));
    const status = response.status === 404 ? 404 : response.status === 400 ? 400 : 502;
    throw voiceboxError(
      `Voicebox answered ${response.status}${detail ? `: ${detail}` : ''}`,
      status,
      'VOICEBOX_REQUEST_FAILED',
    );
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export async function voiceboxStatus(force = false): Promise<VoiceboxRuntime> {
  if (!baseUrl()) return missingRuntime();
  if (!force && statusCache && Date.now() - statusCache.at < STATUS_CACHE_MS) {
    return statusCache.value;
  }
  const root = baseUrl();
  try {
    const healthResponse = await fetch(`${root}/health`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!healthResponse.ok) {
      return configuredButUnavailable(
        `Voicebox health check returned HTTP ${healthResponse.status}.`,
        'unavailable',
      );
    }
    const health = (await healthResponse.json()) as VoiceboxHealth;
    const [rootInfo, modelResponse, profiles] = await Promise.all([
      fetch(`${root}/`, { signal: AbortSignal.timeout(3_000) })
        .then((response): Promise<{ version?: unknown }> =>
          response.ok
            ? (response.json() as Promise<{ version?: unknown }>)
            : Promise.resolve({}),
        )
        .catch((): { version?: unknown } => ({})),
      request<{ models?: VoiceboxModelStatus[] }>('/models/status', { timeout: 8_000 }).catch(() => ({
        models: [],
      })),
      request<VoiceboxProfile[]>('/profiles', { timeout: 8_000 }).catch(() => []),
    ]);
    const models = (Array.isArray(modelResponse.models) ? modelResponse.models : []).map((model) => {
      if (model.downloading) ensureProgressTracker(model.model_name);
      return model.downloading
        ? { ...model, ...(modelProgress.has(model.model_name) ? { progress: modelProgress.get(model.model_name) } : {}) }
        : { ...model };
    });
    const value: VoiceboxRuntime = {
      configured: true,
      available: true,
      state: 'ready',
      url: root,
      version: typeof rootInfo.version === 'string' ? rootInfo.version : '',
      health,
      models,
      profiles: Array.isArray(profiles) ? profiles : [],
      ...(process.env.OPENSTUDIO_VOICEBOX_BIN
        ? { bin: process.env.OPENSTUDIO_VOICEBOX_BIN }
        : {}),
      ...(process.env.OPENSTUDIO_VOICEBOX_DATA_DIR
        ? { dataDir: process.env.OPENSTUDIO_VOICEBOX_DATA_DIR }
        : {}),
      ...(process.env.OPENSTUDIO_VOICEBOX_MODELS_DIR
        ? { modelsDir: process.env.OPENSTUDIO_VOICEBOX_MODELS_DIR }
        : {}),
      ...(process.env.OPENSTUDIO_VOICEBOX_LOG
        ? { logPath: process.env.OPENSTUDIO_VOICEBOX_LOG }
        : {}),
    };
    statusCache = { at: Date.now(), value };
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const timeout = /timeout|aborted/i.test(message);
    const value = configuredButUnavailable(
      timeout
        ? 'Voicebox is still starting. First launch loads the Python runtime and may take 20–60 seconds.'
        : `Voicebox is not reachable at ${root}: ${message}`,
      timeout ? 'starting' : 'unavailable',
    );
    statusCache = { at: Date.now(), value };
    return value;
  }
}

function modelSizeForProfile(_profile: VoiceboxProfile) {
  const configured = process.env.OPENSTUDIO_VOICEBOX_MODEL_SIZE?.trim();
  if (configured === '1.7B' || configured === '0.6B') return configured;
  return DEFAULT_MODEL_SIZE;
}

function templateForProfile(profile: VoiceboxProfile): VoiceTemplate | null {
  const voiceType = profile.voice_type ?? 'cloned';
  const sampleCount = Number(profile.sample_count ?? 0);
  if (voiceType === 'cloned' && sampleCount <= 0) return null;
  const language = profile.language === 'zh' ? 'zh-CN' : profile.language ?? null;
  try {
    return voiceTemplateSchema.parse({
      id: `voicebox:${profile.id}`,
      provider: 'voicebox',
      voiceId: profile.id,
      model: modelSizeForProfile(profile),
      kind: voiceType === 'cloned' ? 'local-clone' : 'preset',
      name: profile.name,
      language,
      gender: null,
      tags: [
        voiceType,
        `${sampleCount} sample${sampleCount === 1 ? '' : 's'}`,
        'local',
      ],
      description:
        profile.description ||
        `Voicebox ${voiceType} voice · engine ${profile.default_engine ?? 'qwen'} · ${sampleCount} reference sample${sampleCount === 1 ? '' : 's'}`,
      sampleUrl: null,
      capabilities: {
        wordTimings: true,
        cloning: voiceType === 'cloned',
      },
      authSource: 'local',
    });
  } catch {
    return null;
  }
}

export async function listVoiceboxTemplates() {
  const runtime = await voiceboxStatus();
  if (!runtime.available) return [];
  return runtime.profiles
    .map(templateForProfile)
    .filter((value): value is VoiceTemplate => Boolean(value));
}

export async function voiceboxTemplateById(templateId: string) {
  if (!templateId.startsWith('voicebox:')) return null;
  const profileId = templateId.slice('voicebox:'.length);
  const runtime = await voiceboxStatus(true);
  if (!runtime.available) return null;
  const profile = runtime.profiles.find((item) => item.id === profileId);
  return profile ? templateForProfile(profile) : null;
}

export async function triggerVoiceboxModelDownload(input: {
  modelName: string;
  consent: boolean;
}) {
  if (!input.consent) {
    throw voiceboxError(
      'Explicit consent is required before downloading a local TTS model.',
      409,
      'VOICEBOX_MODEL_CONSENT_REQUIRED',
    );
  }
  const runtime = await voiceboxStatus(true);
  if (!runtime.available) {
    throw voiceboxError(
      runtime.error ?? 'Voicebox is not available.',
      409,
      'VOICEBOX_UNAVAILABLE',
    );
  }
  const model = runtime.models.find((item) => item.model_name === input.modelName);
  if (!model) {
    throw voiceboxError(
      `Voicebox does not expose model ${input.modelName}.`,
      404,
      'VOICEBOX_MODEL_NOT_FOUND',
    );
  }
  if (model.downloaded) return { status: 'ready' as const, model };
  await request<{ message?: string }>('/models/download', {
    json: { model_name: input.modelName },
    timeout: 15_000,
  });
  ensureProgressTracker(input.modelName);
  statusCache = null;
  return {
    status: 'downloading' as const,
    model: { ...model, downloaded: false, downloading: true },
  };
}

export async function createVoiceboxClone(input: {
  name: string;
  referenceText: string;
  filename: string;
  bytes: Uint8Array;
  consent: boolean;
}) {
  if (!input.consent) {
    throw voiceboxError(
      'You must confirm that you have the rights to clone this voice.',
      409,
      'VOICEBOX_CLONE_CONSENT_REQUIRED',
    );
  }
  const name = input.name.trim();
  const referenceText = input.referenceText.trim();
  if (!name || name.length > 100) {
    throw voiceboxError('Clone name must be 1–100 characters.', 400, 'VOICEBOX_CLONE_NAME_INVALID');
  }
  if (!referenceText || referenceText.length > 1000) {
    throw voiceboxError(
      'Reference transcript must be 1–1000 characters.',
      400,
      'VOICEBOX_CLONE_TEXT_INVALID',
    );
  }
  if (input.bytes.byteLength < 1024 || input.bytes.byteLength > 50 * 1024 * 1024) {
    throw voiceboxError(
      'Reference audio must be between 1 KB and 50 MB.',
      400,
      'VOICEBOX_CLONE_AUDIO_INVALID',
    );
  }
  const runtime = await voiceboxStatus(true);
  if (!runtime.available) {
    throw voiceboxError(
      runtime.error ?? 'Voicebox is not available.',
      409,
      'VOICEBOX_UNAVAILABLE',
    );
  }
  let profile: VoiceboxProfile;
  try {
    profile = await request<VoiceboxProfile>('/profiles', {
      json: {
        name,
        description: 'Created in OpenStudio from a user-supplied reference sample.',
        language: 'zh',
        voice_type: 'cloned',
        default_engine: 'qwen',
      },
      timeout: 30_000,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/already exists/i.test(message)) {
      throw voiceboxError(
        `A Voicebox profile named “${name}” already exists. Choose another name.`,
        409,
        'VOICEBOX_PROFILE_EXISTS',
      );
    }
    throw error;
  }
  const extension = extname(input.filename).toLowerCase() || '.wav';
  const form = new FormData();
  form.append(
    'file',
    new Blob([Buffer.from(input.bytes)], {
      type:
        extension === '.mp3'
          ? 'audio/mpeg'
          : extension === '.m4a'
            ? 'audio/mp4'
            : 'audio/wav',
    }),
    basename(input.filename) || `reference${extension}`,
  );
  form.append('reference_text', referenceText);
  try {
    await request(`/profiles/${encodeURIComponent(profile.id)}/samples`, {
      form,
      timeout: 120_000,
    });
  } catch (error) {
    await request(`/profiles/${encodeURIComponent(profile.id)}`, {
      method: 'DELETE',
      timeout: 10_000,
    }).catch(() => undefined);
    throw error;
  }
  statusCache = null;
  const complete = { ...profile, sample_count: 1 };
  return {
    profile: complete,
    template: templateForProfile(complete),
  };
}

async function waitForGeneration(
  generationId: string,
  onProgress?: (state: { status: string; duration?: number; error?: string }) => void,
) {
  const root = baseUrl();
  let response: Response;
  try {
    response = await fetch(`${root}/generate/${encodeURIComponent(generationId)}/status`, {
      headers: { accept: 'text/event-stream' },
      signal: AbortSignal.timeout(20 * 60_000),
    });
  } catch (error) {
    throw voiceboxError(
      `Voicebox generation status stream failed: ${error instanceof Error ? error.message : String(error)}`,
      502,
      'VOICEBOX_GENERATION_STATUS_FAILED',
    );
  }
  if (!response.ok || !response.body) {
    throw voiceboxError(
      `Voicebox generation status returned HTTP ${response.status}.`,
      502,
      'VOICEBOX_GENERATION_STATUS_FAILED',
    );
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let terminal = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        let state: { status?: string; duration?: number; error?: string };
        try {
          state = JSON.parse(payload) as typeof state;
        } catch {
          continue;
        }
        const status = state.status ?? 'generating';
        onProgress?.({ status, duration: state.duration, error: state.error });
        if (status === 'completed') {
          terminal = true;
          return state;
        }
        if (status === 'failed' || status === 'not_found') {
          terminal = true;
          throw voiceboxError(
            `Voicebox generation ${status}: ${state.error ?? 'no detail'}`,
            502,
            'VOICEBOX_GENERATION_FAILED',
          );
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (!terminal) {
    throw voiceboxError(
      'Voicebox generation stream ended before a terminal state.',
      502,
      'VOICEBOX_GENERATION_STATUS_FAILED',
    );
  }
}

export async function synthesizeWithVoicebox(input: {
  voice: VoiceTemplate;
  text: string;
  output: string;
  onProgress?: (state: { status: string; duration?: number; error?: string }) => void;
}) {
  const runtime = await voiceboxStatus(true);
  if (!runtime.available) {
    throw voiceboxError(
      runtime.error ?? 'Voicebox is not available.',
      409,
      'VOICEBOX_UNAVAILABLE',
      'OpenStudio never substitutes a cloud provider when the local Voicebox runtime is down.',
    );
  }
  const profile = runtime.profiles.find((item) => item.id === input.voice.voiceId);
  if (!profile) {
    throw voiceboxError(
      'The selected Voicebox profile no longer exists.',
      404,
      'VOICEBOX_PROFILE_NOT_FOUND',
    );
  }
  if ((profile.voice_type ?? 'cloned') === 'cloned' && Number(profile.sample_count ?? 0) <= 0) {
    throw voiceboxError(
      'This Voicebox profile has no reference sample yet.',
      409,
      'VOICEBOX_PROFILE_NOT_READY',
    );
  }
  const modelSize = input.voice.model === '1.7B' ? '1.7B' : '0.6B';
  const modelName = `qwen-tts-${modelSize}`;
  const model = runtime.models.find((item) => item.model_name === modelName);
  if (!model) {
    throw voiceboxError(
      `Voicebox does not expose ${modelName}. Update the pinned Voicebox runtime.`,
      409,
      'VOICEBOX_MODEL_NOT_FOUND',
    );
  }
  if (model.downloading) {
    throw voiceboxError(
      `${modelName} is downloading. Wait for the model to finish before generating.`,
      409,
      'VOICEBOX_MODEL_DOWNLOADING',
    );
  }
  if (!model.downloaded) {
    throw voiceboxError(
      `${modelName} is not downloaded. Download it once in the local voice panel; no cloud fallback will be used.`,
      409,
      'VOICEBOX_MODEL_MISSING',
      'The model weights stay in OpenStudio’s managed Voicebox model directory.',
    );
  }
  const generation = await request<{
    id: string;
    status?: string;
    error?: string;
  }>('/generate', {
    json: {
      profile_id: profile.id,
      text: input.text,
      language: 'zh',
      engine: 'qwen',
      model_size: modelSize,
      normalize: true,
      max_chunk_chars: 800,
      crossfade_ms: 50,
    },
    timeout: 60_000,
  });
  if (!generation.id) {
    throw voiceboxError(
      'Voicebox returned no generation id.',
      502,
      'VOICEBOX_GENERATION_FAILED',
    );
  }
  await waitForGeneration(generation.id, input.onProgress);
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}/audio/${encodeURIComponent(generation.id)}`, {
      signal: AbortSignal.timeout(5 * 60_000),
    });
  } catch (error) {
    throw voiceboxError(
      `Voicebox audio download failed: ${error instanceof Error ? error.message : String(error)}`,
      502,
      'VOICEBOX_AUDIO_DOWNLOAD_FAILED',
    );
  }
  if (!response.ok) {
    throw voiceboxError(
      `Voicebox audio download returned HTTP ${response.status}.`,
      502,
      'VOICEBOX_AUDIO_DOWNLOAD_FAILED',
    );
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.byteLength) {
    throw voiceboxError(
      'Voicebox returned an empty audio file.',
      502,
      'VOICEBOX_AUDIO_EMPTY',
    );
  }
  await fs.writeFile(input.output, bytes, { mode: 0o600 });
  const type = response.headers.get('content-type') ?? '';
  return {
    generationId: generation.id,
    ext: type.includes('mpeg') || type.includes('mp3') ? 'mp3' : 'wav',
    generatedAt: now(),
  };
}
