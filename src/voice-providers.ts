import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { VoiceTemplate } from './contract.js';
import { getSecret, type SecretName } from './secrets.js';
import { voiceboxStatus } from './voicebox.js';

export type WordTiming = { text: string; start: number; end: number };

export type ProviderSynthesis = {
  ext: 'mp3' | 'wav';
  timingSource: 'provider' | 'manual';
  words: WordTiming[];
  note?: string;
};

type ProviderId = 'elevenlabs' | 'inworld' | 'cartesia' | 'doubao' | 'azure' | 'google';

const PROVIDERS: Record<
  ProviderId,
  {
    name: string;
    secret: SecretName;
    extraSecret?: SecretName;
    adapter: 'ready' | 'catalog-only';
    clone: boolean;
  }
> = {
  elevenlabs: {
    name: 'ElevenLabs',
    secret: 'ELEVENLABS_API_KEY',
    adapter: 'ready',
    clone: true,
  },
  inworld: {
    name: 'Inworld',
    secret: 'INWORLD_API_KEY',
    adapter: 'ready',
    clone: true,
  },
  cartesia: {
    name: 'Cartesia',
    secret: 'CARTESIA_API_KEY',
    adapter: 'ready',
    clone: false,
  },
  doubao: {
    name: 'Doubao',
    secret: 'DOUBAO_TTS_API_KEY',
    adapter: 'ready',
    clone: false,
  },
  azure: {
    name: 'Azure Speech',
    secret: 'AZURE_SPEECH_KEY',
    extraSecret: 'AZURE_SPEECH_REGION',
    adapter: 'ready',
    clone: false,
  },
  google: {
    name: 'Google Cloud TTS',
    secret: 'GOOGLE_TTS_API_KEY',
    adapter: 'ready',
    clone: false,
  },
};

function serviceUrl(name: string, fallback: string) {
  return (process.env[`OPENSTUDIO_${name}_URL`]?.trim() || fallback).replace(/\/+$/, '');
}

function precondition(message: string) {
  return Object.assign(new Error(message), { statusCode: 409 });
}

async function providerError(name: string, response: Response) {
  const body = await response.text().catch(() => '');
  let detail = body.slice(0, 400);
  try {
    const json = JSON.parse(body) as {
      error?: { message?: string } | string;
      message?: string;
      detail?: string;
    };
    detail =
      (typeof json.error === 'string' ? json.error : json.error?.message) ||
      json.message ||
      json.detail ||
      detail;
  } catch {
    // Keep the short textual response.
  }
  return Object.assign(new Error(`${name} answered ${response.status}${detail ? `: ${detail}` : ''}`), {
    statusCode: 502,
  });
}

function round(value: number) {
  return Math.round(value * 1000) / 1000;
}

function wordsFromTimedTokens(tokens: unknown[], starts: unknown[], ends: unknown[]): WordTiming[] {
  const words: WordTiming[] = [];
  tokens.forEach((token, index) => {
    if (typeof token !== 'string' || !token.trim()) return;
    const start = Number(starts[index]);
    const end = Number(ends[index]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
    words.push({ text: token.trim(), start: round(start), end: round(end) });
  });
  return words;
}

function wordsFromCharacters(chars: string[], starts: number[], ends: number[], duration: number) {
  const words: WordTiming[] = [];
  let text = '';
  let start = 0;
  let end = 0;
  const flush = () => {
    if (text.trim()) words.push({ text: text.trim(), start: round(start), end: round(end || duration) });
    text = '';
  };
  chars.forEach((char, index) => {
    const charStart = Number(starts[index]);
    const charEnd = Number(ends[index]);
    if (!Number.isFinite(charStart) || !Number.isFinite(charEnd)) return;
    if (/\s/.test(char)) {
      flush();
      return;
    }
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(char)) {
      flush();
      words.push({ text: char, start: round(charStart), end: round(charEnd) });
      return;
    }
    if (!text) start = charStart;
    text += char;
    end = charEnd;
    if (/[.,!?;:，。！？；：]/u.test(char)) flush();
  });
  flush();
  return words;
}

function wavFromPcm(pcm: Uint8Array, sampleRate: number) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, Buffer.from(pcm)]);
}

function mp3Seconds(bytes: Uint8Array) {
  return bytes.byteLength * 8 / 128_000;
}

function textParts(value: string, max: number) {
  const parts: string[] = [];
  let rest = value.trim();
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const sentence = Math.max(
      ...[...head.matchAll(/[.!?。！？…]["'”’)]?\s*/gu)]
        .map((match) => (match.index ?? 0) + match[0].length)
        .filter((at) => at < max),
      0,
    );
    const at = sentence || head.lastIndexOf(' ') + 1 || max;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

async function elevenlabs(voice: VoiceTemplate, text: string, output: string): Promise<ProviderSynthesis> {
  const key = await getSecret('ELEVENLABS_API_KEY');
  if (!key) throw precondition('ElevenLabs key is not configured in the OpenStudio secret vault.');
  const response = await fetch(
    `${serviceUrl('ELEVENLABS', 'https://api.elevenlabs.io')}/v1/text-to-speech/${encodeURIComponent(voice.voiceId)}/with-timestamps?output_format=mp3_44100_128`,
    {
      method: 'POST',
      headers: { 'xi-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ text, model_id: voice.model || 'eleven_v4' }),
      signal: AbortSignal.timeout(10 * 60_000),
    },
  );
  if (!response.ok) throw await providerError('ElevenLabs', response);
  const body = (await response.json()) as {
    audio_base64?: string;
    alignment?: {
      characters?: string[];
      character_start_times_seconds?: number[];
      character_end_times_seconds?: number[];
    };
    normalized_alignment?: {
      characters?: string[];
      character_start_times_seconds?: number[];
      character_end_times_seconds?: number[];
    };
  };
  if (!body.audio_base64) throw new Error('ElevenLabs returned no audio.');
  const bytes = Buffer.from(body.audio_base64, 'base64');
  await fs.writeFile(output, bytes);
  const alignment = body.alignment ?? body.normalized_alignment;
  const duration = mp3Seconds(bytes);
  const words =
    alignment?.characters && alignment.character_start_times_seconds && alignment.character_end_times_seconds
      ? wordsFromCharacters(
          alignment.characters,
          alignment.character_start_times_seconds,
          alignment.character_end_times_seconds,
          duration,
        )
      : [];
  return { ext: 'mp3', timingSource: words.length ? 'provider' : 'manual', words };
}

async function inworld(voice: VoiceTemplate, text: string, output: string): Promise<ProviderSynthesis> {
  const key = await getSecret('INWORLD_API_KEY');
  if (!key) throw precondition('Inworld key is not configured in the OpenStudio secret vault.');
  const base = serviceUrl('INWORLD', 'https://api.inworld.ai');
  const pieces: Buffer[] = [];
  const words: WordTiming[] = [];
  let offset = 0;
  for (const part of textParts(text, 2000)) {
    const response = await fetch(`${base}/tts/v1/voice`, {
      method: 'POST',
      headers: { authorization: `Basic ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: part,
        voiceId: voice.voiceId,
        modelId: voice.model || 'inworld-tts-2',
        audioConfig: { audioEncoding: 'MP3', bitRate: 128000 },
        timestampType: 'WORD',
      }),
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (!response.ok) throw await providerError('Inworld', response);
    const body = (await response.json()) as {
      audioContent?: string;
      timestampInfo?: {
        wordAlignment?: {
          words?: string[];
          wordStartTimeSeconds?: number[];
          wordEndTimeSeconds?: number[];
        };
      };
    };
    if (!body.audioContent) throw new Error('Inworld returned no audio.');
    const bytes = Buffer.from(body.audioContent, 'base64');
    const alignment = body.timestampInfo?.wordAlignment;
    if (alignment?.words) {
      for (const word of wordsFromTimedTokens(
        alignment.words,
        alignment.wordStartTimeSeconds ?? [],
        alignment.wordEndTimeSeconds ?? [],
      )) {
        words.push({ ...word, start: round(word.start + offset), end: round(word.end + offset) });
      }
    }
    pieces.push(bytes);
    offset += mp3Seconds(bytes);
  }
  await fs.writeFile(output, Buffer.concat(pieces));
  return { ext: 'mp3', timingSource: words.length ? 'provider' : 'manual', words };
}

async function cartesia(voice: VoiceTemplate, text: string, output: string): Promise<ProviderSynthesis> {
  const key = await getSecret('CARTESIA_API_KEY');
  if (!key) throw precondition('Cartesia key is not configured in the OpenStudio secret vault.');
  const language = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)
    ? 'ja'
    : /\p{Script=Hangul}/u.test(text)
      ? 'ko'
      : /\p{Script=Han}/u.test(text)
        ? 'zh'
        : undefined;
  const response = await fetch(`${serviceUrl('CARTESIA', 'https://api.cartesia.ai')}/tts/sse`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'cartesia-version': '2026-08-14',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model_id: voice.model || 'sonic-3.6',
      transcript: text,
      voice: { id: voice.voiceId },
      ...(language ? { language } : {}),
      output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: 44100 },
      add_timestamps: true,
    }),
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!response.ok) throw await providerError('Cartesia', response);
  const stream = await response.text();
  const pcm: Buffer[] = [];
  const tokens: unknown[] = [];
  const starts: unknown[] = [];
  const ends: unknown[] = [];
  for (const block of stream.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');
    if (!data) continue;
    let event: {
      type?: string;
      data?: string;
      word_timestamps?: { words?: unknown[]; start?: unknown[]; end?: unknown[] };
      message?: string;
    };
    try {
      event = JSON.parse(data) as typeof event;
    } catch {
      continue;
    }
    if (event.type === 'error') throw new Error(`Cartesia answered an error: ${event.message ?? 'unknown error'}`);
    if (event.type === 'chunk' && event.data) pcm.push(Buffer.from(event.data, 'base64'));
    if (event.type === 'timestamps' && event.word_timestamps?.words) {
      tokens.push(...event.word_timestamps.words);
      starts.push(...(event.word_timestamps.start ?? []));
      ends.push(...(event.word_timestamps.end ?? []));
    }
  }
  if (!pcm.length) throw new Error('Cartesia returned no audio.');
  await fs.writeFile(output, wavFromPcm(Buffer.concat(pcm), 44100));
  const words = wordsFromTimedTokens(tokens, starts, ends);
  return { ext: 'wav', timingSource: words.length ? 'provider' : 'manual', words };
}

async function doubao(voice: VoiceTemplate, text: string, output: string): Promise<ProviderSynthesis> {
  const key = await getSecret('DOUBAO_TTS_API_KEY');
  if (!key) throw precondition('Doubao Speech key is not configured in the OpenStudio secret vault.');
  const requestId = randomUUID();
  const response = await fetch(
    serviceUrl('DOUBAO_TTS', 'https://openspeech.bytedance.com/api/v3/tts/unidirectional'),
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'x-api-resource-id': voice.model || 'seed-tts-2.0',
        'x-api-request-id': requestId,
      },
      body: JSON.stringify({
        req_params: {
          text,
          speaker: voice.voiceId,
          audio_params: {
            format: 'pcm',
            sample_rate: 24000,
            enable_subtitle: true,
          },
        },
      }),
      signal: AbortSignal.timeout(10 * 60_000),
    },
  );
  if (!response.ok) throw await providerError('Doubao', response);
  if (!response.body) throw new Error('Doubao returned no audio stream.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const pcm: Buffer[] = [];
  const words: WordTiming[] = [];
  const seen = new Set<string>();
  let pending = '';
  const consume = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as {
      code?: number;
      message?: string;
      data?: string;
      sentence?: {
        words?: Array<{ word?: string; startTime?: number; endTime?: number }>;
      };
    };
    if (event.code !== undefined && event.code !== 0 && event.code !== 20_000_000) {
      throw new Error(`Doubao synthesis failed (${event.code}): ${event.message ?? 'unknown error'}`);
    }
    if (event.data) pcm.push(Buffer.from(event.data, 'base64'));
    for (const word of event.sentence?.words ?? []) {
      if (
        typeof word.word !== 'string' ||
        !word.word.trim() ||
        !Number.isFinite(word.startTime) ||
        !Number.isFinite(word.endTime)
      ) {
        continue;
      }
      const id = `${word.startTime}/${word.endTime}/${word.word}`;
      if (seen.has(id)) continue;
      seen.add(id);
      words.push({
        text: word.word.trim(),
        start: round(Number(word.startTime)),
        end: round(Number(word.endTime)),
      });
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) consume(line);
    }
    pending += decoder.decode();
    consume(pending);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (!pcm.length) throw new Error('Doubao returned no audio.');
  await fs.writeFile(output, wavFromPcm(Buffer.concat(pcm), 24000));
  return { ext: 'wav', timingSource: words.length ? 'provider' : 'manual', words };
}

async function azure(voice: VoiceTemplate, text: string, output: string): Promise<ProviderSynthesis> {
  const raw = await getSecret('AZURE_SPEECH_KEY');
  if (!raw) throw precondition('Azure Speech key is not configured in the OpenStudio secret vault.');
  const selected = /^([a-z0-9]+):(.{8,})$/i.exec(raw);
  const region = selected?.[1] ?? (await getSecret('AZURE_SPEECH_REGION'));
  const key = selected?.[2] ?? raw;
  if (!region) {
    throw precondition('Azure Speech needs a region: key it as <region>:<key> or set AZURE_SPEECH_REGION.');
  }
  const xml = (value: string) =>
    value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char] ?? char);
  const lang = /^[a-z]{2,3}-[A-Za-z0-9]+/.exec(voice.voiceId)?.[0] ?? 'zh-CN';
  const ssml = `<speak version='1.0' xml:lang='${lang}'><voice name='${xml(voice.voiceId)}'>${xml(text)}</voice></speak>`;
  const response = await fetch(
    `${serviceUrl('AZURE', `https://${region}.tts.speech.microsoft.com`)}/cognitiveservices/v1`,
    {
      method: 'POST',
      headers: {
        'ocp-apim-subscription-key': key,
        'content-type': 'application/ssml+xml',
        'x-microsoft-outputformat': 'riff-24khz-16bit-mono-pcm',
      },
      body: ssml,
      signal: AbortSignal.timeout(10 * 60_000),
    },
  );
  if (!response.ok) throw await providerError('Azure Speech', response);
  await fs.writeFile(output, Buffer.from(await response.arrayBuffer()));
  return {
    ext: 'wav',
    timingSource: 'manual',
    words: [],
    note: 'Azure returned no word timings; captions stay bound to the script until ASR alignment is added.',
  };
}

async function google(voice: VoiceTemplate, text: string, output: string): Promise<ProviderSynthesis> {
  const key = await getSecret('GOOGLE_TTS_API_KEY');
  if (!key) throw precondition('Google Cloud TTS key is not configured in the OpenStudio secret vault.');
  const response = await fetch(
    `${serviceUrl('GOOGLE_TTS', 'https://texttospeech.googleapis.com')}/v1/text:synthesize?key=${encodeURIComponent(key)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        input: { text },
        voice: {
          languageCode: voice.language || 'cmn-CN',
          name: voice.voiceId,
        },
        audioConfig: { audioEncoding: 'MP3' },
      }),
      signal: AbortSignal.timeout(10 * 60_000),
    },
  );
  if (!response.ok) throw await providerError('Google Cloud TTS', response);
  const body = (await response.json()) as { audioContent?: string };
  if (!body.audioContent) throw new Error('Google Cloud TTS returned no audio.');
  await fs.writeFile(output, Buffer.from(body.audioContent, 'base64'));
  return {
    ext: 'mp3',
    timingSource: 'manual',
    words: [],
    note: 'Google Cloud TTS returned no word timings.',
  };
}

export async function synthesizeWithProvider(
  provider: string,
  voice: VoiceTemplate,
  text: string,
  output: string,
): Promise<ProviderSynthesis> {
  if (!(provider in PROVIDERS)) {
    throw Object.assign(new Error(`${provider} has no synthesis adapter in this OpenStudio build.`), {
      statusCode: 409,
    });
  }
  const info = PROVIDERS[provider as ProviderId];
  if (info.adapter !== 'ready') {
    throw Object.assign(new Error(`${info.name} is catalog-only in this build.`), { statusCode: 409 });
  }
  if (provider === 'elevenlabs') return elevenlabs(voice, text, output);
  if (provider === 'inworld') return inworld(voice, text, output);
  if (provider === 'cartesia') return cartesia(voice, text, output);
  if (provider === 'doubao') return doubao(voice, text, output);
  if (provider === 'azure') return azure(voice, text, output);
  return google(voice, text, output);
}

export async function providerStatuses() {
  const local = await voiceboxStatus();
  const cloud = await Promise.all(
    (Object.entries(PROVIDERS) as Array<[ProviderId, (typeof PROVIDERS)[ProviderId]]>).map(
      async ([id, info]) => {
        const key = Boolean(await getSecret(info.secret));
        const extra =
          info.extraSecret === 'AZURE_SPEECH_REGION'
            ? Boolean(
                (await getSecret('AZURE_SPEECH_KEY'))?.includes(':') ||
                  (await getSecret('AZURE_SPEECH_REGION')),
              )
            : true;
        return {
          id,
          name: info.name,
          configured: key && extra,
          adapter: info.adapter,
          cloning: info.clone,
          keysUrl:
            id === 'elevenlabs'
              ? 'https://elevenlabs.io/app/settings/api-keys'
              : id === 'inworld'
                ? 'https://platform.inworld.ai/api-keys'
                : id === 'cartesia'
                  ? 'https://play.cartesia.ai/keys'
                  : id === 'doubao'
                    ? 'https://console.volcengine.com/speech/app'
                    : id === 'azure'
                      ? 'https://portal.azure.com/#view/Microsoft_Azure_ProjectOxford/CognitiveServicesHub/~/SpeechServices'
                      : 'https://console.cloud.google.com/apis/credentials',
        };
      },
    ),
  );
  return [
    {
      id: 'voicebox',
      name: 'Voicebox（本机）',
      configured: local.available,
      adapter: 'ready' as const,
      cloning: true,
      keysUrl: '',
      state: local.state,
      error: local.error,
    },
    ...cloud,
  ];
}
