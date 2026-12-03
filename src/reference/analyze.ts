import { promises as fs } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { ProjectStore } from '../project-store.js';
import { renderHtmlToPng } from '../render.js';
import { ensureDir, now, sha256, uid, run, writeJson } from '../util.js';
import {
  DEFAULT_REFERENCE_MOTION,
  REFERENCE_SCHEMA,
  REFERENCE_SOURCE_SCHEMA,
  type ReferenceAnalysis,
  type ReferenceFrameAnalysis,
  type ReferenceKeyframe,
  type ReferenceLayout,
  type ReferenceShot,
  type ReferenceSource,
  type ReferenceTextRegion,
} from './contract.js';
import { analyzeReferenceMotion } from './motion.js';
import { inspectFrames, type VisionFrame } from './vision.js';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv']);
const MAX_REFERENCE_SECONDS = 180.5;
const ASPECT = 9 / 16;
const ASPECT_TOLERANCE = 0.015;

type Probe = {
  width: number;
  height: number;
  fps: number;
  duration: number;
  hasAudio: boolean;
};

function parseRate(value: string | undefined) {
  if (!value) return 0;
  const parts = value.split('/').map(Number);
  return parts.length === 2 ? parts[0]! / parts[1]! : Number(value);
}

async function probe(file: string): Promise<Probe> {
  let stdout: string;
  try {
    ({ stdout } = await run('ffprobe', [
      '-v',
      'error',
      '-show_streams',
      '-show_format',
      '-of',
      'json',
      file,
    ], { timeout: 30_000 }));
  } catch (error) {
    throw Object.assign(new Error(`ffprobe could not read the reference video: ${error instanceof Error ? error.message : String(error)}`), {
      statusCode: 400,
    });
  }
  let info: { streams?: Array<Record<string, unknown>>; format?: Record<string, unknown> };
  try {
    info = JSON.parse(stdout) as typeof info;
  } catch {
    throw Object.assign(new Error('ffprobe returned invalid metadata'), { statusCode: 400 });
  }
  const video = info.streams?.find((stream) => stream.codec_type === 'video');
  if (!video) throw Object.assign(new Error('the reference file has no video stream'), { statusCode: 400 });
  const duration = Number(info.format?.duration ?? video.duration);
  const width = Number(video.width);
  const height = Number(video.height);
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw Object.assign(new Error('the reference video has no usable duration or dimensions'), { statusCode: 400 });
  }
  return {
    width,
    height,
    fps: Math.max(1, parseRate(String(video.avg_frame_rate ?? ''))),
    duration,
    hasAudio: Boolean(info.streams?.some((stream) => stream.codec_type === 'audio')),
  };
}

function validateShape(file: string, value: Probe) {
  if (value.duration > MAX_REFERENCE_SECONDS) {
    throw Object.assign(new Error(`reference videos are limited to ${MAX_REFERENCE_SECONDS}s`), { statusCode: 400 });
  }
  if (Math.abs(value.width / value.height - ASPECT) > ASPECT_TOLERANCE) {
    throw Object.assign(
      new Error(`reference must be 9:16; received ${value.width}x${value.height}`),
      { statusCode: 400 },
    );
  }
  if (!file) throw new Error('reference file is missing');
}

function emit(store: ProjectStore, id: string, phase: string, percent: number, message: string) {
  store.emitEvent(id, 'reference.progress', { phase, percent, message });
}

export async function importReference(
  store: ProjectStore,
  id: string,
  input: { filename: string; bytes: Buffer; force?: boolean },
) {
  const name = basename(input.filename).slice(0, 180) || 'reference.mp4';
  const ext = extname(name).toLowerCase();
  if (!VIDEO_EXTENSIONS.has(ext)) {
    throw Object.assign(new Error(`unsupported reference video format: ${ext || 'unknown'}`), { statusCode: 400 });
  }
  if (!input.bytes.length) throw Object.assign(new Error('reference video is empty'), { statusCode: 400 });
  const previous = await store.readReference(id);
  if (previous.source && !input.force) {
    throw Object.assign(new Error('a reference source already exists; pass force=1 to replace it'), { statusCode: 409 });
  }
  const temp = store.path(id, '.studio', `reference-upload-${uid()}${ext}`);
  await ensureDir(store.path(id, '.studio'));
  await fs.writeFile(temp, input.bytes, { mode: 0o600 });
  try {
    const metadata = await probe(temp);
    validateShape(temp, metadata);
    const sourceHash = sha256(input.bytes);
    const referenceDir = store.path(id, 'reference');
    await fs.rm(referenceDir, { recursive: true, force: true });
    await ensureDir(referenceDir);
    const file = `reference/source${ext}`;
    await fs.rename(temp, store.path(id, file));
    const source: ReferenceSource = {
      schema: REFERENCE_SOURCE_SCHEMA,
      originalName: name,
      file,
      sha256: sourceHash,
      bytes: input.bytes.length,
      width: metadata.width,
      height: metadata.height,
      fps: metadata.fps,
      duration: metadata.duration,
      hasAudio: metadata.hasAudio,
      aspect: '9:16',
      importedAt: now(),
    };
    await writeJson(store.path(id, 'reference', 'source.json'), source);
    store.emitEvent(id, 'reference.updated', { sourceSha256: sourceHash, action: 'imported' });
    return store.readReference(id);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}

function dedupeCuts(times: number[], duration: number, minShot: number) {
  const cuts = [0];
  for (const time of [...times].sort((a, b) => a - b)) {
    if (time <= 0.04 || time >= duration - 0.04) continue;
    if (time - cuts[cuts.length - 1]! < minShot) continue;
    if (duration - time < minShot * 0.7) continue;
    cuts.push(time);
  }
  cuts.push(duration);
  return cuts;
}

async function detectBoundaries(
  source: string,
  duration: number,
  threshold: number,
  minShot: number,
) {
  let stderr = '';
  try {
    ({ stderr } = await run('ffmpeg', [
      '-hide_banner',
      '-i',
      source,
      '-filter:v',
      `select=gt(scene\\,${threshold}),showinfo`,
      '-an',
      '-f',
      'null',
      '-',
    ], { timeout: 5 * 60_000 }));
  } catch (error) {
    throw Object.assign(
      new Error(`ffmpeg scene detection failed: ${error instanceof Error ? error.message : String(error)}`),
      { statusCode: 502 },
    );
  }
  const found = [...stderr.matchAll(/pts_time:([0-9]+(?:\.[0-9]+)?)/g)].map((match) => Number(match[1]));
  return dedupeCuts(found, duration, minShot);
}

async function extractFrame(source: string, at: number, output: string) {
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-ss',
    Math.max(0, at).toFixed(3),
    '-i',
    source,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    output,
  ], { timeout: 60_000 });
  const stat = await fs.stat(output).catch(() => null);
  if (!stat?.size) throw new Error(`ffmpeg produced no keyframe at ${at.toFixed(3)}s`);
}

function roleOf(region: VisionFrame['textRegions'][number]): ReferenceTextRegion['role'] {
  const center = region.box.y + region.box.h / 2;
  if (region.box.w < 0.18 && region.box.y < 0.13) return 'logo';
  if (region.box.h < 0.035 && region.box.y < 0.16) return 'kicker';
  if (center > 0.8) return 'caption';
  if (region.box.h >= 0.055 && center < 0.78) return 'headline';
  return 'body';
}

function safePalette(frame: VisionFrame) {
  return frame.palette
    .filter((color) => /^#[0-9a-f]{6}$/i.test(color.hex) && Number.isFinite(color.ratio))
    .slice(0, 6)
    .map((color) => ({
      hex: color.hex.toLowerCase(),
      ratio: Math.max(0, Math.min(1, color.ratio)),
    }));
}

function layoutOf(frame: VisionFrame, regions: ReferenceTextRegion[]): ReferenceLayout {
  const textDensity = Math.min(1, regions.reduce((sum, region) => sum + region.box.w * region.box.h, 0));
  const centers = regions.map((region) => region.box.x + region.box.w / 2);
  const average = centers.length ? centers.reduce((sum, value) => sum + value, 0) / centers.length : 0.5;
  const spread = centers.length
    ? Math.sqrt(centers.reduce((sum, value) => sum + (value - average) ** 2, 0) / centers.length)
    : 1;
  const alignment: ReferenceLayout['alignment'] = !regions.length
    ? 'none'
    : spread < 0.12
      ? 'center'
      : average < 0.43
        ? 'left'
        : average > 0.57
          ? 'right'
          : 'mixed';
  const band = (low: number, high: number) =>
    Math.min(
      1,
      regions
        .filter((region) => {
          const center = region.box.y + region.box.h / 2;
          return center >= low && center < high;
        })
        .reduce((sum, region) => sum + region.box.w * region.box.h, 0),
    );
  return {
    textDensity,
    textBlockCount: regions.length,
    headlineCount: regions.filter((region) => region.role === 'headline').length,
    alignment,
    topBand: band(0, 1 / 3),
    middleBand: band(1 / 3, 2 / 3),
    bottomBand: band(2 / 3, 1),
    faceCount: frame.faces.length,
    faceCoverage: Math.min(1, frame.faces.reduce((sum, face) => sum + face.box.w * face.box.h, 0)),
    palette: safePalette(frame),
  };
}

function frameAnalysis(
  at: number,
  file: string,
  raw: VisionFrame,
): ReferenceFrameAnalysis {
  const textRegions: ReferenceTextRegion[] = raw.textRegions
    .filter((region) => region.text.trim())
    .map((region, index) => ({
      id: `t${index + 1}`,
      text: region.text.trim(),
      confidence: Math.max(0, Math.min(1, Number(region.confidence) || 0)),
      box: {
        x: Math.max(0, Math.min(1, Number(region.box.x) || 0)),
        y: Math.max(0, Math.min(1, Number(region.box.y) || 0)),
        w: Math.max(0, Math.min(1, Number(region.box.w) || 0)),
        h: Math.max(0, Math.min(1, Number(region.box.h) || 0)),
      },
      role: roleOf(region),
    }))
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
    .map((region, index) => ({ ...region, id: `t${index + 1}` }));
  return {
    at,
    file,
    width: raw.width,
    height: raw.height,
    textRegions,
    faces: raw.faces.map((face) => ({
      confidence: Math.max(0, Math.min(1, Number(face.confidence) || 0)),
      box: face.box,
    })),
    palette: safePalette(raw),
    meanLuma: Math.max(0, Math.min(1, Number(raw.meanLuma) || 0)),
    contrast: Math.max(0, Math.min(1, Number(raw.contrast) || 0)),
  };
}

function contactSheetHtml(shots: ReferenceShot[]) {
  const columns = Math.max(1, Math.min(5, shots.length));
  const rows = Math.ceil(shots.length / columns);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  *{box-sizing:border-box}
  html,body{margin:0;background:#08090d;color:#f5f1e9;font-family:"PingFang SC","Noto Sans CJK SC",Arial,sans-serif}
  main{padding:28px;width:${columns * 296 + 56}px}
  h1{margin:0 0 18px;font-size:18px;letter-spacing:-.02em}
  h1 small{display:block;color:#6b7280;font:9px "SF Mono",monospace;letter-spacing:.12em;margin-top:5px}
  .grid{display:grid;grid-template-columns:repeat(${columns},278px);gap:18px}
  figure{margin:0}
  .frame{position:relative;width:278px;aspect-ratio:9/16;background:#11131a;border:1px solid rgba(255,255,255,.12);border-radius:9px;overflow:hidden}
  img{width:100%;height:100%;object-fit:cover;display:block}
  figcaption{padding:7px 2px 0;display:flex;justify-content:space-between;gap:8px;color:#8c93a5;font-size:9px}
  b{color:#f5f1e9;font-weight:600}
  .tag{position:absolute;left:7px;top:7px;border-radius:5px;padding:3px 5px;background:rgba(0,0,0,.65);color:#ffb08d;font:8px "SF Mono",monospace}
</style>
</head>
<body>
<main>
  <h1>REFERENCE CONTACT SHEET<small>${shots.length} SHOTS · MIDDLE KEYFRAMES</small></h1>
  <div class="grid">
    ${shots
      .map((shot) => {
        const middle = shot.keyframes.find((keyframe) => keyframe.label === 'middle') ?? shot.keyframes[0]!;
        return `<figure>
          <div class="frame"><img src="${middle.file.replace(/^reference\//, '')}" alt="shot ${shot.index + 1}"><span class="tag">${String(shot.index + 1).padStart(2, '0')}</span></div>
          <figcaption><b>${shot.t0.toFixed(2)}–${shot.t1.toFixed(2)}s</b><span>${shot.duration.toFixed(2)}s · ${shot.layout.textBlockCount} text</span></figcaption>
        </figure>`;
      })
      .join('')}
  </div>
</main>
</body>
</html>`;
}

function reportMarkdown(analysis: ReferenceAnalysis, source: ReferenceSource) {
  const rows = analysis.shots.map((shot) => {
    const text = shot.text.join(' / ').replace(/\|/g, '\\|').slice(0, 120);
    return `| ${shot.index + 1} | ${shot.t0.toFixed(2)}–${shot.t1.toFixed(2)} | ${shot.duration.toFixed(2)} | ${shot.layout.alignment} | ${shot.motion.preset} / ${shot.motion.direction} | ${shot.motion.transitionIn} → ${shot.motion.transitionOut} | ${shot.layout.textBlockCount} | ${text || '—'} |`;
  });
  return `# Reference analysis

## Source

- \`${source.originalName}\`
- ${source.width}×${source.height} · ${source.fps.toFixed(3)} fps · ${source.duration.toFixed(3)}s
- SHA-256: \`${source.sha256}\`
- Audio: ${source.hasAudio ? 'yes' : 'no'}

## Shots

| # | Range | Duration | Alignment | Motion | Transition | Text blocks | OCR |
| --- | --- | ---: | --- | --- | --- | ---: | --- |
${rows.join('\n')}

## Analyzer

- schema: \`${analysis.schema}\`
- scene detector: ${analysis.analyzer.sceneDetector}
- OCR: ${analysis.analyzer.ocr}
- threshold: ${analysis.analyzer.threshold}
- min shot: ${analysis.analyzer.minShotSeconds}s
- analyzed at: ${analysis.analyzedAt}

This is a structural analysis, not a pixel-perfect reconstruction or a rights review.
`;
}

export async function analyzeReference(
  store: ProjectStore,
  id: string,
  options: { threshold?: number; minShotSeconds?: number; force?: boolean } = {},
) {
  const state = await store.readReference(id);
  if (!state.source) throw Object.assign(new Error('import a reference video first'), { statusCode: 409 });
  if (
    state.analysis &&
    state.analysis.sourceSha256 === state.source.sha256 &&
    !options.force
  ) {
    return state;
  }
  const threshold = Math.max(0.05, Math.min(0.95, Number(options.threshold ?? 0.28)));
  const minShot = Math.max(0.35, Math.min(5, Number(options.minShotSeconds ?? 0.6)));
  const sourceRel = state.source.file;
  const source = store.path(id, sourceRel);
  const referenceDir = store.path(id, 'reference');
  const work = join(referenceDir, `.analysis-${uid()}`);
  const workFrames = join(work, 'keyframes');
  await ensureDir(workFrames);
  try {
    emit(store, id, 'probe', 2, '读取参考片元数据');
    const metadata = await probe(source);
    validateShape(source, metadata);

    emit(store, id, 'detect-shots', 6, '检测镜头切点');
    const boundaries = await detectBoundaries(source, state.source.duration, threshold, minShot);
    const cuts = boundaries.slice(1, -1);
    const shots: ReferenceShot[] = [];
    const allKeyframePaths: string[] = [];
    for (let index = 0; index < boundaries.length - 1; index++) {
      const t0 = boundaries[index]!;
      const t1 = boundaries[index + 1]!;
      const duration = t1 - t0;
      if (duration <= 0.04) continue;
      const edge = Math.min(0.08, duration * 0.12);
      const times = [t0 + edge, t0 + duration / 2, t1 - edge].map((time) =>
        Math.max(t0 + 0.001, Math.min(t1 - 0.001, time)),
      );
      const keyframes: ReferenceKeyframe[] = [];
      for (const [frameIndex, label] of ['first', 'middle', 'last'].entries()) {
        const file = `reference/keyframes/shot-${String(index + 1).padStart(3, '0')}-${label}.jpg`;
        const target = join(workFrames, basename(file));
        await extractFrame(source, times[frameIndex]!, target);
        keyframes.push({ label: label as ReferenceKeyframe['label'], at: times[frameIndex]!, file });
        allKeyframePaths.push(target);
      }
      emit(
        store,
        id,
        'extract-keyframes',
        10 + Math.round(((index + 1) / Math.max(1, boundaries.length - 1)) * 35),
        `提取关键帧 ${index + 1}/${boundaries.length - 1}`,
      );
      shots.push({
        id: `r${index + 1}`,
        index,
        t0,
        t1,
        duration,
        cutConfidence: index === 0 ? 1 : 0.82,
        keyframes,
        frames: [],
        text: [],
        motion: DEFAULT_REFERENCE_MOTION,
        layout: {
          textDensity: 0,
          textBlockCount: 0,
          headlineCount: 0,
          alignment: 'none',
          topBand: 0,
          middleBand: 0,
          bottomBand: 0,
          faceCount: 0,
          faceCoverage: 0,
          palette: [],
        },
      });
    }
    if (!shots.length) throw new Error('no reference shots were detected');

    emit(store, id, 'motion', 45, '测量镜头运动与转场');
    const motion = await analyzeReferenceMotion(
      source,
      work,
      shots.map((shot) => ({
        id: shot.id,
        t0: shot.t0,
        t1: shot.t1,
        frames: shot.frames,
      })),
    );
    for (const shot of shots) {
      shot.motion = motion.get(shot.id) ?? DEFAULT_REFERENCE_MOTION;
    }

    emit(store, id, 'ocr', 48, '识别文字、配色与版式');
    const vision = await inspectFrames(allKeyframePaths);
    for (const shot of shots) {
      const frames: ReferenceFrameAnalysis[] = [];
      for (const keyframe of shot.keyframes) {
        const target = join(workFrames, basename(keyframe.file));
        const raw = vision.get(target);
        if (!raw) throw new Error(`Vision returned no result for ${keyframe.file}`);
        frames.push(frameAnalysis(keyframe.at, keyframe.file, raw));
      }
      const middle = frames[1] ?? frames[0]!;
      shot.frames = frames;
      shot.text = [...new Set(frames.flatMap((frame) => frame.textRegions.map((region) => region.text)))];
      shot.layout = layoutOf(
        vision.get(join(workFrames, basename(shot.keyframes.find((keyframe) => keyframe.label === 'middle')?.file ?? shot.keyframes[0]!.file)))!,
        middle.textRegions,
      );
      emit(
        store,
        id,
        'ocr',
        48 + Math.round(((shot.index + 1) / shots.length) * 32),
        `分析镜头 ${shot.index + 1}/${shots.length}`,
      );
    }

    emit(store, id, 'contact-sheet', 86, '生成参考片联系表');
    const contactSheetHtmlPath = join(work, 'contact-sheet.html');
    const contactSheetPng = join(work, 'contact-sheet.png');
    await fs.writeFile(contactSheetHtmlPath, contactSheetHtml(shots), { mode: 0o600 });
    await renderHtmlToPng({
      file: contactSheetHtmlPath,
      output: contactSheetPng,
      width: Math.max(760, Math.min(5, shots.length) * 296 + 56),
      height: 320,
      fullPage: true,
    });

    const analysis: ReferenceAnalysis = {
      schema: REFERENCE_SCHEMA,
      sourceSha256: state.source.sha256,
      duration: state.source.duration,
      cutTimes: cuts,
      shots,
      contactSheet: 'reference/contact-sheet.png',
      report: 'reference/report.md',
      analyzer: {
        version: 'openstudio.reference-analyzer/2',
        sceneDetector: 'ffmpeg-select-showinfo',
        ocr: 'macos-vision',
        threshold,
        minShotSeconds: minShot,
      },
      analyzedAt: now(),
    };

    await fs.rm(store.path(id, 'reference', 'keyframes'), { recursive: true, force: true });
    await fs.rename(workFrames, store.path(id, 'reference', 'keyframes'));
    await fs.rename(contactSheetPng, store.path(id, 'reference', 'contact-sheet.png'));
    await fs.rename(contactSheetHtmlPath, store.path(id, 'reference', 'contact-sheet.html'));
    await writeJson(store.path(id, 'reference', 'reference.json'), analysis);
    await fs.writeFile(store.path(id, 'reference', 'report.md'), reportMarkdown(analysis, state.source), { mode: 0o600 });
    await fs.rm(store.path(id, 'reference', 'replica-plan.json'), { force: true });
    await fs.rm(store.path(id, 'reference', 'fidelity'), { recursive: true, force: true });
    emit(store, id, 'complete', 100, '参考片分析完成');
    store.emitEvent(id, 'reference.updated', {
      sourceSha256: state.source.sha256,
      action: 'analyzed',
      shots: shots.length,
      analyzedAt: analysis.analyzedAt,
    });
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    return store.readReference(id);
  } catch (error) {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    store.emitEvent(id, 'reference.progress', {
      phase: 'failed',
      percent: 100,
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export async function readReferenceReport(store: ProjectStore, id: string) {
  const state = await store.readReference(id);
  if (!state.analysis) return null;
  return {
    analysis: state.analysis,
    report: await fs.readFile(store.path(id, state.analysis.report), 'utf8').catch(() => ''),
    contactSheet: state.analysis.contactSheet,
  };
}
