import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { ensureDir, run } from '../util.js';

export type DiagnosisAudioWindow = { t0: number; t1: number };

export type DiagnosisAudioShot = {
  meanDb: number | null;
  maxDb: number | null;
  silenceRatio: number;
};

export type DiagnosisAudioAnalysis = {
  lufs: number | null;
  truePeak: number | null;
  silenceRatio: number;
  silenceWindows: DiagnosisAudioWindow[];
  shots: Map<string, DiagnosisAudioShot>;
  wav: string;
};

type AudioShotInput = { id: string; t0: number; t1: number };

function numberFrom(value: string | undefined) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseSilenceWindows(stderr: string, duration: number) {
  const windows: DiagnosisAudioWindow[] = [];
  let open: number | null = null;
  for (const line of stderr.split('\n')) {
    const start = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (start) {
      open = Math.max(0, Number(start[1]));
      continue;
    }
    const end = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (end && open !== null) {
      const t1 = Math.min(duration, Math.max(open, Number(end[1])));
      if (t1 - open >= 0.08) windows.push({ t0: open, t1 });
      open = null;
    }
  }
  if (open !== null && duration - open >= 0.08) {
    windows.push({ t0: open, t1: duration });
  }
  return windows.sort((a, b) => a.t0 - b.t0);
}

function overlap(start: number, end: number, window: DiagnosisAudioWindow) {
  return Math.max(0, Math.min(end, window.t1) - Math.max(start, window.t0));
}

function silenceRatio(start: number, end: number, windows: DiagnosisAudioWindow[]) {
  const duration = Math.max(0.001, end - start);
  return Math.min(
    1,
    windows.reduce((sum, window) => sum + overlap(start, end, window), 0) / duration,
  );
}

async function loudness(wav: string, duration: number) {
  try {
    const { stderr } = await run(
      'ffmpeg',
      [
        '-hide_banner',
        '-nostats',
        '-i',
        wav,
        '-filter_complex',
        'ebur128=peak=true',
        '-f',
        'null',
        '-',
      ],
      { timeout: 180_000 },
    );
    const integrated = [...stderr.matchAll(/I:\s*(-?[\d.]+)\s*LUFS/g)].at(-1)?.[1];
    const peak = [...stderr.matchAll(/Peak:\s*(-?[\d.]+)\s*dBFS/g)].at(-1)?.[1];
    const silence = await run(
      'ffmpeg',
      [
        '-hide_banner',
        '-nostats',
        '-i',
        wav,
        '-af',
        'silencedetect=noise=-35dB:d=0.45',
        '-f',
        'null',
        '-',
      ],
      { timeout: 180_000 },
    );
    return {
      lufs: numberFrom(integrated),
      truePeak: numberFrom(peak),
      silenceWindows: parseSilenceWindows(silence.stderr, duration),
    };
  } catch {
    return { lufs: null, truePeak: null, silenceWindows: [] as DiagnosisAudioWindow[] };
  }
}

async function shotLevel(wav: string, shot: AudioShotInput, windows: DiagnosisAudioWindow[]) {
  try {
    const { stderr } = await run(
      'ffmpeg',
      [
        '-hide_banner',
        '-nostats',
        '-ss',
        Math.max(0, shot.t0).toFixed(3),
        '-t',
        Math.max(0.08, shot.t1 - shot.t0).toFixed(3),
        '-i',
        wav,
        '-af',
        'volumedetect',
        '-f',
        'null',
        '-',
      ],
      { timeout: 120_000 },
    );
    return {
      meanDb: numberFrom(/mean_volume:\s*(-?[\d.]+)\s*dB/.exec(stderr)?.[1]),
      maxDb: numberFrom(/max_volume:\s*(-?[\d.]+)\s*dB/.exec(stderr)?.[1]),
      silenceRatio: silenceRatio(shot.t0, shot.t1, windows),
    } satisfies DiagnosisAudioShot;
  } catch {
    return {
      meanDb: null,
      maxDb: null,
      silenceRatio: silenceRatio(shot.t0, shot.t1, windows),
    } satisfies DiagnosisAudioShot;
  }
}

export async function analyzeDiagnosisAudio(
  source: string,
  workDir: string,
  duration: number,
  shots: AudioShotInput[],
): Promise<DiagnosisAudioAnalysis> {
  await ensureDir(workDir);
  const wav = join(workDir, 'audio.wav');
  await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-y',
      '-i',
      source,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_s16le',
      wav,
    ],
    { timeout: 5 * 60_000 },
  );
  if (!(await fs.stat(wav).catch(() => null))?.size) {
    throw new Error('could not extract an audio track from the uploaded film');
  }
  const base = await loudness(wav, duration);
  const totalSilence = base.silenceWindows.reduce(
    (sum, window) => sum + Math.max(0, window.t1 - window.t0),
    0,
  );
  const analyzed = await Promise.all(
    shots.map(async (shot) => [shot.id, await shotLevel(wav, shot, base.silenceWindows)] as const),
  );
  return {
    lufs: base.lufs,
    truePeak: base.truePeak,
    silenceRatio: Math.min(1, totalSilence / Math.max(0.001, duration)),
    silenceWindows: base.silenceWindows,
    shots: new Map(analyzed),
    wav,
  };
}
