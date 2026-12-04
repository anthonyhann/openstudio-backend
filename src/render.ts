import { existsSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { RenderResult, Timeline } from './contract.js';
import { type ProjectStore } from './project-store.js';
import { ensureDir, exists, hashFile, inside, now, readJsonOrNull, run, sha256, uid } from './util.js';

export type StillResult = {
  files: string[];
  times: number[];
};

export type CoverChecks = {
  titleMatches: boolean;
  textOverflow: boolean;
  safeArea: boolean;
  dimensions: boolean;
  placeholder: boolean;
  passed: boolean;
};

function chromePath() {
  let bundled = '';
  try {
    bundled = chromium.executablePath();
  } catch {
    // A system browser can still be used when Playwright's browser cache is empty.
  }
  const candidates = [
    process.env.OPENSTUDIO_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    bundled,
  ].filter(Boolean) as string[];
  return candidates.find((candidate) => {
    return existsSync(candidate);
  });
}

export async function launchBrowser(): Promise<Browser> {
  const executablePath = chromePath();
  if (!executablePath) {
    throw new Error('Google Chrome is required for rendering. Set OPENSTUDIO_CHROME.');
  }
  return chromium.launch({
    executablePath,
    headless: true,
    args: ['--allow-file-access-from-files', '--hide-scrollbars', '--disable-skia-graphite'],
  });
}

async function openFilm(browser: Browser, file: string, width: number, height: number) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.addInitScript(() => {
    (window as unknown as { __OPENSTUDIO_RENDER__: boolean }).__OPENSTUDIO_RENDER__ = true;
  });
  await page.goto(pathToFileURL(file).href, { waitUntil: 'load', timeout: 60_000 });
  await page.waitForFunction(() => Boolean((window as unknown as { film?: { frame?: unknown } }).film?.frame), null, {
    timeout: 15_000,
  });
  await page.evaluate(async () => {
    const film = (window as unknown as { film: { ready?: unknown } }).film;
    const ready = typeof film.ready === 'function' ? (film.ready as () => unknown)() : film.ready;
    await ready;
    await document.fonts.ready;
  });
  return { context, page };
}

async function draw(page: Page, t: number) {
  await page.evaluate(async (time) => {
    await (window as unknown as { film: { frame: (t: number) => unknown } }).film.frame(time);
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, t);
}

function parseRate(value: string | undefined) {
  if (!value) return 0;
  const parts = value.split('/').map(Number);
  return parts.length === 2 ? parts[0]! / parts[1]! : Number(value);
}

async function probe(file: string) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  return JSON.parse(stdout) as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };
}

export async function renderStills(store: ProjectStore, id: string, times?: number[]): Promise<StillResult> {
  const timeline = await store.readTimeline(id);
  const chosen = (times?.length ? times : [0.2, timeline.duration / 2, Math.max(0.2, timeline.duration - 0.2)])
    .map((time) => Math.max(0, Math.min(timeline.duration - 0.001, time)))
    .sort((a, b) => a - b);
  const dir = store.path(id, '.studio', 'previews');
  await ensureDir(dir);
  const browser = await launchBrowser();
  const files: string[] = [];
  try {
    const { context, page } = await openFilm(browser, store.path(id, 'film.html'), timeline.width, timeline.height);
    try {
      for (const [index, time] of chosen.entries()) {
        await draw(page, time);
        const rel = `.studio/previews/still-${index + 1}-${time.toFixed(3)}.png`;
        await page.screenshot({ path: store.path(id, rel), type: 'png' });
        files.push(rel);
      }
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
  await store.clearPreviewReview(id);
  return { files, times: chosen };
}

export async function renderFilm(store: ProjectStore, id: string, options: { fps?: number } = {}): Promise<RenderResult> {
  const timeline = await store.readTimeline(id);
  const manifest = await store.readManifest(id);
  const fps = Math.max(1, Math.min(60, Math.round(options.fps ?? timeline.fps ?? 30)));
  const jobId = uid();
  const startedAt = now();
  const initial: RenderResult = {
    id: jobId,
    revision: manifest.currentRevision,
    status: 'running',
    output: '',
    outputHash: '',
    width: timeline.width,
    height: timeline.height,
    fps,
    duration: timeline.duration,
    hasAudio: Boolean(timeline.voice?.src || timeline.music?.src || timeline.sfx?.length),
    bytes: 0,
    checks: [],
    startedAt,
  };
  await store.saveRender(id, initial);

  const work = await fs.mkdtemp(join(tmpdir(), 'openstudio-render-'));
  const frames = join(work, 'frames');
  await ensureDir(frames);
  const outputRel = `exports/render-${jobId}.mp4`;
  const output = store.path(id, outputRel);
  await ensureDir(dirname(output));
  let browser: Browser | null = null;
  const expectedFrames = Math.max(1, Math.ceil(timeline.duration * fps));

  try {
    browser = await launchBrowser();
    const { context, page } = await openFilm(browser, store.path(id, 'film.html'), timeline.width, timeline.height);
    try {
      const total = expectedFrames;
      let lastReported = -1;
      for (let index = 0; index < total; index++) {
        const t = Math.min(timeline.duration - 0.0005, index / fps);
        await draw(page, Math.max(0, t));
        await page.screenshot({ path: join(frames, `frame-${String(index).padStart(5, '0')}.png`), type: 'png' });
        const percent = Math.floor(((index + 1) / total) * 85);
        if (percent >= lastReported + 10) {
          lastReported = percent;
          store.emitEvent(id, 'render.progress', {
            renderId: jobId,
            status: 'running',
            stage: 'draw-frames',
            percent,
            frame: index + 1,
            total,
          });
        }
      }
    } finally {
      await context.close();
    }

    const projectDir = store.projectDir(id);
    const audioInputs: Array<{
      kind: 'voice' | 'music' | 'sfx';
      path: string;
      volume: number;
      fadeIn?: number;
      fadeOut?: number;
      at?: number;
    }> = [];
    const addAudio = async (
      kind: 'voice' | 'music' | 'sfx',
      src: string | undefined,
      volume: number,
      extra: { fadeIn?: number; fadeOut?: number; at?: number } = {},
    ) => {
      if (!src) return;
      const file = join(projectDir, src);
      if (!inside(projectDir, file) || !(await exists(file))) {
        throw new Error(`${kind} track is missing: ${src}`);
      }
      audioInputs.push({ kind, path: file, volume, ...extra });
    };
    await addAudio('voice', timeline.voice?.src, timeline.voice?.volume ?? 1);
    await addAudio(
      'music',
      timeline.music?.src,
      timeline.music?.volume ?? 0.18,
      {
        fadeIn: timeline.music?.fadeIn ?? 0.5,
        fadeOut: timeline.music?.fadeOut ?? 1.2,
      },
    );
    for (const sfx of timeline.sfx ?? []) {
      await addAudio('sfx', sfx.src, sfx.volume ?? 0.8, { at: sfx.at });
    }
    const filters: string[] = [];
    const audioLabels: string[] = [];
    audioInputs.forEach((input, index) => {
      const label = `a${index}`;
      const chain = ['aresample=48000', `volume=${input.volume}`];
      if (input.kind === 'music' && input.fadeIn) {
        chain.push(`afade=t=in:st=0:d=${Math.max(0.01, input.fadeIn)}`);
      }
      if (input.kind === 'music' && input.fadeOut) {
        chain.push(
          `afade=t=out:st=${Math.max(0, timeline.duration - input.fadeOut)}:d=${Math.max(0.01, input.fadeOut)}`,
        );
      }
      if (input.kind === 'sfx' && input.at) {
        chain.push(`adelay=${Math.round(input.at * 1000)}:all=1`);
      }
      filters.push(`[${index + 1}:a]${chain.join(',')}[${label}]`);
      audioLabels.push(`[${label}]`);
    });
    if (audioLabels.length === 1) {
      filters.push(`${audioLabels[0]}loudnorm=I=-14:TP=-1:LRA=11[aout]`);
    } else if (audioLabels.length > 1) {
      filters.push(
        `${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=longest:normalize=0,alimiter=limit=0.95,loudnorm=I=-14:TP=-1:LRA=11[aout]`,
      );
    }
    const args = [
      '-y',
      '-framerate',
      String(fps),
      '-i',
      join(frames, 'frame-%05d.png'),
      ...audioInputs.flatMap((input) => ['-i', input.path]),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      ...(audioInputs.length
        ? [
            '-filter_complex',
            filters.join(';'),
            '-map',
            '0:v:0',
            '-map',
            '[aout]',
            '-c:a',
            'aac',
            '-b:a',
            '192k',
            '-ar',
            '48000',
            '-ac',
            '2',
            '-t',
            timeline.duration.toFixed(3),
          ]
        : []),
      '-movflags',
      '+faststart',
      output,
    ];
    store.emitEvent(id, 'render.progress', {
      renderId: jobId,
      status: 'running',
      stage: 'encode',
      percent: 88,
    });
    await run('ffmpeg', args, { timeout: 30 * 60_000 });
    const info = await probe(output);
    const video = info.streams?.find((stream) => stream.codec_type === 'video');
    const audioStream = info.streams?.find((stream) => stream.codec_type === 'audio');
    const fileHash = await hashFile(output);
    const stat = await fs.stat(output);
    const packetProbe = await run('ffprobe', [
      '-v',
      'error',
      '-count_packets',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=nb_read_packets',
      '-of',
      'default=nw=1:nk=1',
      output,
    ]);
    const frameCount = Number(packetProbe.stdout.trim());
    const formatDuration = Number(info.format?.duration ?? 0);
    const blackScan = await run('ffmpeg', [
      '-v',
      'info',
      '-i',
      output,
      '-vf',
      'blackdetect=d=2:pix_th=0.02',
      '-an',
      '-f',
      'null',
      '-',
    ]);
    const blackIntervals = (blackScan.stderr.match(/black_start:/g) ?? []).length;
    const checks = [
      { name: 'file', status: stat.size > 0 ? 'pass' : 'fail', detail: `${stat.size} bytes` },
      {
        name: 'dimensions',
        status: Number(video?.width) === timeline.width && Number(video?.height) === timeline.height ? 'pass' : 'fail',
        detail: `${video?.width}x${video?.height}`,
      },
      {
        name: 'frame-rate',
        status: Math.abs(parseRate(String(video?.avg_frame_rate ?? '0')) - fps) < 0.01 ? 'pass' : 'fail',
        detail: String(video?.avg_frame_rate ?? ''),
      },
      {
        name: 'audio',
        status: audioInputs.length ? (audioStream ? 'pass' : 'fail') : 'not_applicable',
        detail: audioInputs.length ? String(audioStream?.codec_name ?? 'missing') : 'silent project',
      },
      {
        name: 'frame-count',
        status: Math.abs(frameCount - expectedFrames) <= 1 ? 'pass' : 'fail',
        detail: `${frameCount} encoded / ${expectedFrames} expected`,
      },
      {
        name: 'duration',
        status: Math.abs(formatDuration - timeline.duration) <= 0.25 ? 'pass' : 'fail',
        detail: `${formatDuration.toFixed(3)}s / ${timeline.duration.toFixed(3)}s timeline`,
      },
      {
        name: 'black-intervals',
        status: blackIntervals === 0 ? 'pass' : 'fail',
        detail: blackIntervals ? `${blackIntervals} interval(s) black for >= 2s` : 'no black interval >= 2s',
      },
    ];
    await run('ffmpeg', ['-v', 'error', '-i', output, '-map', '0:v:0', '-f', 'null', '-'], { timeout: 10 * 60_000 });
    checks.push({ name: 'full-decode', status: 'pass', detail: 'all video frames decoded' });
    const final: RenderResult = {
      ...initial,
      status: checks.some((check) => check.status === 'fail') ? 'failed' : 'completed',
      output: outputRel,
      outputHash: fileHash,
      bytes: stat.size,
      checks,
      endedAt: now(),
    };
    await store.saveRender(id, final);
    store.emitEvent(id, 'render.progress', {
      renderId: jobId,
      status: final.status,
      stage: 'complete',
      percent: 100,
    });
    return final;
  } catch (error) {
    const final: RenderResult = {
      ...initial,
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
      checks: [{ name: 'render', status: 'fail', detail: error instanceof Error ? error.message : String(error) }],
      endedAt: now(),
    };
    await store.saveRender(id, final);
    store.emitEvent(id, 'render.progress', {
      renderId: jobId,
      status: 'failed',
      stage: 'failed',
      percent: 100,
      error: final.error,
    });
    return final;
  } finally {
    await browser?.close().catch(() => undefined);
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function renderHtmlToPng(options: {
  file: string;
  output: string;
  width: number;
  height: number;
  check?: boolean;
  expectedTitle?: string;
  fullPage?: boolean;
}): Promise<CoverChecks | null> {
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({
      viewport: { width: options.width, height: options.height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    try {
      await page.goto(pathToFileURL(options.file).href, { waitUntil: 'load', timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(80);
      let checks: CoverChecks | null = null;
      if (options.check) {
        checks = await page.evaluate((expectedTitle) => {
          const title = document.querySelector<HTMLElement>('[data-cover-title]');
          const safe = document.querySelector<HTMLElement>('[data-cover-safe]');
          const titleRect = title?.getBoundingClientRect();
          const rect = safe?.getBoundingClientRect();
          const textOverflow = Boolean(
            title &&
              titleRect &&
              rect &&
              (titleRect.right > rect.right + 1 ||
                titleRect.left < rect.left - 1 ||
                titleRect.bottom > rect.bottom + 1),
          );
          const safeArea = Boolean(
            rect &&
              rect.left >= 0 &&
              rect.top >= 0 &&
              rect.right <= window.innerWidth + 0.5 &&
              rect.bottom <= window.innerHeight + 0.5,
          );
          const words = title?.innerText ?? title?.textContent ?? '';
          const placeholder = /占位|TODO|Lorem|样例图/i.test(words);
          const normalized = words.replace(/\s+/g, ' ').trim();
          const expected = String(expectedTitle ?? '').replace(/\s+/g, ' ').trim();
          const titleMatches =
            Boolean(expected) &&
            (normalized === expected ||
              (normalized.length >= 4 && expected.startsWith(normalized)));
          return {
            titleMatches,
            textOverflow,
            safeArea,
            dimensions: true,
            placeholder,
            passed:
              titleMatches &&
              !textOverflow &&
              safeArea &&
              !placeholder,
          };
        }, options.expectedTitle ?? '');
      }
      await ensureDir(dirname(options.output));
      await page.screenshot({ path: options.output, type: 'png', fullPage: options.fullPage ?? false });
      return checks;
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

export async function imageDimensions(file: string) {
  const info = await probe(file);
  const stream = info.streams?.find((entry) => entry.codec_type === 'video');
  return { width: Number(stream?.width ?? 0), height: Number(stream?.height ?? 0) };
}

export function renderOutputPath(store: ProjectStore, id: string, relative: string) {
  const target = store.path(id, relative);
  if (!inside(store.projectDir(id), target)) throw new Error('render path escapes project');
  return target;
}
