import { promises as fs } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { ProjectStore } from '../project-store.js';
import { transcribeAudio, type RawTranscript } from '../asr.js';
import { inspectFrames, type VisionFrame } from '../reference/vision.js';
import { analyzeReferenceMotion } from '../reference/motion.js';
import { renderHtmlToPng } from '../render.js';
import { ensureDir, now, readJsonOrNull, run, sha256, uid, writeJson } from '../util.js';
import {
  DIAGNOSIS_REPORT_SCHEMA,
  DIAGNOSIS_SOURCE_SCHEMA,
  diagnosisReportSchema,
  diagnosisSourceSchema,
  type DiagnosisIssue,
  type DiagnosisReport,
  type DiagnosisShot,
  type DiagnosisSource,
  type DiagnosisState,
} from './contract.js';
import { analyzeDiagnosisAudio, type DiagnosisAudioAnalysis } from './audio.js';
import { buildRuleIssues, type DiagnosisIssueDraft } from './rules.js';
import { generateAgentDiagnosis } from './agent.js';
import { generateDiagnosisExports } from './export.js';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv']);
const MAX_SECONDS = 600;
const MAX_BYTES = 512 * 1024 * 1024;

type Probe = {
  width: number;
  height: number;
  fps: number;
  duration: number;
  hasAudio: boolean;
};

function round(value: number) {
  return Math.round(value * 1000) / 1000;
}

function parseRate(value: string | undefined) {
  if (!value) return 0;
  const parts = value.split('/').map(Number);
  return parts.length === 2 ? parts[0]! / parts[1]! : Number(value);
}

function aspectOf(width: number, height: number): DiagnosisSource['aspect'] {
  const ratio = width / height;
  if (Math.abs(ratio - 9 / 16) <= 0.02) return '9:16';
  if (Math.abs(ratio - 16 / 9) <= 0.035) return '16:9';
  if (Math.abs(ratio - 1) <= 0.02) return '1:1';
  return 'other';
}

async function probe(file: string): Promise<Probe> {
  let stdout: string;
  try {
    ({ stdout } = await run(
      'ffprobe',
      ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
      { timeout: 30_000 },
    ));
  } catch (error) {
    throw Object.assign(
      new Error(`ffprobe could not read the uploaded film: ${error instanceof Error ? error.message : String(error)}`),
      { statusCode: 400 },
    );
  }
  let info: { streams?: Array<Record<string, unknown>>; format?: Record<string, unknown> };
  try {
    info = JSON.parse(stdout) as typeof info;
  } catch {
    throw Object.assign(new Error('ffprobe returned invalid metadata'), { statusCode: 400 });
  }
  const video = info.streams?.find((stream) => stream.codec_type === 'video');
  if (!video) throw Object.assign(new Error('the uploaded file has no video stream'), { statusCode: 400 });
  const duration = Number(info.format?.duration ?? video.duration);
  const width = Number(video.width);
  const height = Number(video.height);
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw Object.assign(new Error('the uploaded film has no usable duration or dimensions'), { statusCode: 400 });
  }
  return {
    width,
    height,
    fps: Math.max(1, parseRate(String(video.avg_frame_rate ?? ''))),
    duration,
    hasAudio: Boolean(info.streams?.some((stream) => stream.codec_type === 'audio')),
  };
}

function emit(store: ProjectStore, id: string, phase: string, percent: number, message: string) {
  store.emitEvent(id, 'diagnosis.progress', { phase, percent, message });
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

async function detectBoundaries(source: string, duration: number, threshold: number, minShot: number) {
  let stderr = '';
  try {
    ({ stderr } = await run(
      'ffmpeg',
      [
        '-hide_banner',
        '-i',
        source,
        '-filter:v',
        `select=gt(scene\\,${threshold}),showinfo`,
        '-an',
        '-f',
        'null',
        '-',
      ],
      { timeout: 5 * 60_000 },
    ));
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
  await run(
    'ffmpeg',
    ['-v', 'error', '-y', '-ss', Math.max(0, at).toFixed(3), '-i', source, '-frames:v', '1', '-q:v', '2', output],
    { timeout: 60_000 },
  );
  const stat = await fs.stat(output).catch(() => null);
  if (!stat?.size) throw new Error(`ffmpeg produced no keyframe at ${at.toFixed(3)}s`);
}

function normalizedChars(value: string) {
  return Array.from(value.normalize('NFKC')).filter((char) => /[\p{L}\p{N}]/u.test(char)).length;
}

function layoutOf(frame: VisionFrame) {
  const regions = frame.textRegions
    .filter((region) => region.text.trim())
    .map((region) => ({
      text: region.text.trim(),
      box: {
        x: Math.max(0, Math.min(1, Number(region.box.x) || 0)),
        y: Math.max(0, Math.min(1, Number(region.box.y) || 0)),
        w: Math.max(0, Math.min(1, Number(region.box.w) || 0)),
        h: Math.max(0, Math.min(1, Number(region.box.h) || 0)),
      },
    }));
  const textDensity = Math.min(1, regions.reduce((sum, region) => sum + region.box.w * region.box.h, 0));
  const centers = regions.map((region) => region.box.x + region.box.w / 2);
  const average = centers.length ? centers.reduce((sum, value) => sum + value, 0) / centers.length : 0.5;
  const spread = centers.length
    ? Math.sqrt(centers.reduce((sum, value) => sum + (value - average) ** 2, 0) / centers.length)
    : 1;
  const alignment: 'left' | 'center' | 'right' | 'mixed' | 'none' =
    !regions.length
      ? 'none'
      : spread < 0.12
        ? 'center'
        : average < 0.43
          ? 'left'
          : average > 0.57
            ? 'right'
            : 'mixed';
  return {
    text: [...new Set(regions.map((region) => region.text))],
    textDensity,
    textBlockCount: regions.length,
    headlineCount: regions.filter((region) => {
      const center = region.box.y + region.box.h / 2;
      return region.box.h >= 0.055 && center < 0.78;
    }).length,
    alignment,
    faceCount: frame.faces.length,
    faceCoverage: Math.min(1, frame.faces.reduce((sum, face) => sum + face.box.w * face.box.h, 0)),
  };
}

function speechByShot(
  shots: Array<{ id: string; t0: number; t1: number }>,
  tokens: Array<{ text: string; start: number; end: number }>,
) {
  const map = new Map<string, { text: string; chars: number }>();
  for (const token of tokens) {
    const at = (token.start + token.end) / 2;
    const shot = shots.find((item) => at >= item.t0 && at < item.t1) ?? shots.at(-1);
    if (!shot) continue;
    const current = map.get(shot.id) ?? { text: '', chars: 0 };
    current.text += token.text;
    current.chars += normalizedChars(token.text);
    map.set(shot.id, current);
  }
  return map;
}

function transcriptText(tokens: Array<{ text: string }>) {
  return tokens.map((token) => token.text).join('').replace(/\s+/g, ' ').trim();
}

function vttTimestamp(seconds: number) {
  const value = Math.max(0, seconds);
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const secs = Math.floor(value % 60);
  const ms = Math.round((value - Math.floor(value)) * 1000);
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function transcriptVtt(tokens: Array<{ text: string; start: number; end: number }>) {
  const cues: Array<Array<{ text: string; start: number; end: number }>> = [];
  let current: Array<{ text: string; start: number; end: number }> = [];
  let chars = 0;
  const flush = () => {
    if (current.length) cues.push(current);
    current = [];
    chars = 0;
  };
  for (const token of tokens) {
    current.push(token);
    chars += normalizedChars(token.text);
    if (chars >= 18 || token.end - current[0]!.start >= 3.5 || /[。！？!?；;]/u.test(token.text)) {
      flush();
    }
  }
  flush();
  return `WEBVTT\n\n${cues
    .map((cue, index) => {
      const start = cue[0]!.start;
      const end = Math.max(start + 0.05, cue.at(-1)!.end);
      return `${index + 1}\n${vttTimestamp(start)} --> ${vttTimestamp(end)}\n${cue.map((token) => token.text).join('').trim()}\n`;
    })
    .join('\n')}`;
}

function contactSheetHtml(
  shots: Array<{ index: number; t0: number; t1: number; middle: string; bytes: Buffer }>,
  frame: { width: number; height: number },
) {
  const columns = Math.max(1, Math.min(5, shots.length));
  const ratio = Math.max(0.2, frame.width / Math.max(1, frame.height));
  const frameWidth = ratio < 0.9 ? 184 : ratio > 1.2 ? 278 : 238;
  const frameHeight = Math.round(frameWidth / ratio);
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}html,body{margin:0;background:#08090d;color:#f5f1e9;font-family:"PingFang SC","Noto Sans CJK SC",Arial,sans-serif}
  main{padding:28px;width:${columns * (frameWidth + 18) + 56}px}h1{margin:0 0 18px;font-size:18px}h1 small{display:block;color:#6b7280;font:9px "SF Mono",monospace;letter-spacing:.12em;margin-top:5px}
  .grid{display:grid;grid-template-columns:repeat(${columns},${frameWidth}px);gap:18px}figure{margin:0}
  .frame{position:relative;width:${frameWidth}px;height:${frameHeight}px;background:#11131a;border:1px solid rgba(255,255,255,.12);border-radius:9px;overflow:hidden}
  img{width:100%;height:100%;object-fit:cover;display:block}figcaption{padding:7px 2px 0;display:flex;justify-content:space-between;gap:8px;color:#8c93a5;font-size:9px}b{color:#f5f1e9}
  </style></head><body><main><h1>DIAGNOSIS CONTACT SHEET<small>${shots.length} SHOTS · MIDDLE FRAMES</small></h1><div class="grid">${shots
    .map(
      (shot) => `<figure><div class="frame"><img src="data:image/jpeg;base64,${shot.bytes.toString('base64')}" alt=""><span class="tag">${String(shot.index + 1).padStart(2, '0')}</span></div><figcaption><b>${shot.t0.toFixed(2)}–${shot.t1.toFixed(2)}s</b><span>${(shot.t1 - shot.t0).toFixed(2)}s</span></figcaption></figure>`,
    )
    .join('')}</div></main></body></html>`;
}

function reportMarkdown(report: DiagnosisReport) {
  const issues = [...report.issues]
    .sort((a, b) => a.rank - b.rank)
    .map(
      (issue) =>
        `### #${issue.rank} ${issue.title}\n\n- 时间：${issue.start.toFixed(2)}–${issue.end.toFixed(2)}s${issue.shotId ? ` · ${issue.shotId}` : ''}\n- 类型：${issue.dimension} / ${issue.severity}\n- 看到：${issue.evidence}\n- 问题：${issue.problem}\n- 怎么改：${issue.fix}\n- 验收：${issue.acceptance}\n`,
    )
    .join('\n');
  return `# 短片诊断 · ${report.source.name}\n\n${report.overall.verdict}\n\n- 综合分：${report.overall.score}\n- 镜头：${report.shots.length}\n- 时长：${report.source.duration.toFixed(3)}s\n- SHA-256：\`${report.sourceSha256}\`\n- 生成：${report.generatedAt}\n\n## 第一轮先改三处\n\n${report.firstThree
    .map((id) => report.issues.find((issue) => issue.id === id))
    .filter((issue): issue is DiagnosisIssue => Boolean(issue))
    .map((issue, index) => `${index + 1}. ${issue.title}（${issue.start.toFixed(2)}s）— ${issue.fix}`)
    .join('\n')}\n\n## 完整问题\n\n${issues}\n`;
}

export async function readDiagnosis(store: ProjectStore, id: string): Promise<DiagnosisState> {
  const sourceValue = await readJsonOrNull<unknown>(store.path(id, 'diagnosis', 'source.json'));
  const reportValue = await readJsonOrNull<unknown>(store.path(id, 'diagnosis', 'report.json'));
  return {
    source: sourceValue ? diagnosisSourceSchema.parse(sourceValue) : null,
    report: reportValue ? diagnosisReportSchema.parse(reportValue) : null,
  };
}

export async function importDiagnosis(
  store: ProjectStore,
  id: string,
  input: { filename: string; bytes: Buffer; force?: boolean },
) {
  const name = basename(input.filename).slice(0, 180) || 'short-film.mp4';
  const ext = extname(name).toLowerCase();
  if (!VIDEO_EXTENSIONS.has(ext)) {
    throw Object.assign(new Error(`unsupported short-film format: ${ext || 'unknown'}`), { statusCode: 400 });
  }
  if (!input.bytes.length) throw Object.assign(new Error('short film is empty'), { statusCode: 400 });
  if (input.bytes.length > MAX_BYTES) {
    throw Object.assign(new Error('short film exceeds 512 MB'), { statusCode: 413 });
  }
  const previous = await readDiagnosis(store, id);
  if (previous.source && !input.force) {
    throw Object.assign(new Error('a diagnosis source already exists; pass force=1 to replace it'), {
      statusCode: 409,
    });
  }
  const temp = store.path(id, '.studio', `diagnosis-upload-${uid()}${ext}`);
  await ensureDir(store.path(id, '.studio'));
  await fs.writeFile(temp, input.bytes, { mode: 0o600 });
  try {
    const metadata = await probe(temp);
    if (metadata.duration > MAX_SECONDS) {
      throw Object.assign(new Error(`short films are limited to ${MAX_SECONDS}s`), { statusCode: 400 });
    }
    const diagnosisDir = store.path(id, 'diagnosis');
    await fs.rm(diagnosisDir, { recursive: true, force: true });
    await ensureDir(diagnosisDir);
    const file = `diagnosis/source${ext}`;
    await fs.rename(temp, store.path(id, file));
    const source: DiagnosisSource = {
      schema: DIAGNOSIS_SOURCE_SCHEMA,
      originalName: name,
      file,
      sha256: sha256(input.bytes),
      bytes: input.bytes.length,
      width: metadata.width,
      height: metadata.height,
      fps: metadata.fps,
      duration: metadata.duration,
      hasAudio: metadata.hasAudio,
      aspect: aspectOf(metadata.width, metadata.height),
      importedAt: now(),
    };
    await writeJson(store.path(id, 'diagnosis', 'source.json'), source);
    store.emitEvent(id, 'diagnosis.updated', {
      action: 'imported',
      sourceSha256: source.sha256,
      duration: source.duration,
    });
    return readDiagnosis(store, id);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}

function issueSort(issues: DiagnosisIssueDraft[]) {
  const severity = { critical: 0, major: 1, minor: 2 };
  const dimension = { structure: 0, rhythm: 1, sound: 2, shot: 3, visual: 4, copy: 5, emotion: 6 };
  return [...issues].sort(
    (a, b) =>
      severity[a.severity] - severity[b.severity] ||
      dimension[a.dimension] - dimension[b.dimension] ||
      a.start - b.start,
  );
}

function mergeIssues(rule: DiagnosisIssueDraft[], agent: DiagnosisIssueDraft[]) {
  const ordered = issueSort([...rule, ...agent]);
  const seen = new Set<string>();
  const unique = ordered.filter((issue) => {
    const key = `${issue.dimension}:${issue.shotId ?? 'film'}:${issue.title.slice(0, 14)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.slice(0, 12).map((issue, index) => ({ ...issue, rank: index + 1 })) as DiagnosisIssue[];
}

function firstThree(issues: DiagnosisIssue[]) {
  const priority = issues.filter(
    (issue) => issue.severity !== 'minor' && ['structure', 'rhythm', 'sound'].includes(issue.dimension),
  );
  const chosen = [...priority, ...issues.filter((issue) => !priority.includes(issue))].slice(0, 3);
  return chosen.map((issue) => issue.id);
}

function executionPlan(issues: DiagnosisIssue[], top3: string[]) {
  const top = new Set(top3);
  const remaining = issues.filter((issue) => !top.has(issue.id));
  const round2 = remaining
    .filter((issue) => issue.severity !== 'minor' || ['shot', 'visual', 'copy'].includes(issue.dimension))
    .slice(0, 4);
  const used = new Set([...top, ...round2.map((issue) => issue.id)]);
  const round3 = remaining.filter((issue) => !used.has(issue.id)).slice(0, 5);
  return [
    {
      round: 1,
      title: '先救留存',
      issueIds: top3,
      action: `只按顺序改这三处：${issues
        .filter((issue) => top.has(issue.id))
        .map((issue, index) => `0${index + 1} ${issue.title}`)
        .join(' → ')}。每项按验收标准复核，改完重跑诊断，不要同时改全片。`,
      acceptance: '三处都达到各自的验收标准，重跑后 critical 问题清零。',
    },
    {
      round: 2,
      title: '再修信息密度',
      issueIds: round2.map((issue) => issue.id),
      action: round2.length
        ? `依次处理：${round2.map((issue) => issue.title).join(' → ')}。优先合并/拆分镜头，不要先加特效。`
        : '本轮没有需要处理的问题，直接进入情绪打磨。',
      acceptance: '文字过载和画面发灰的镜头都有明确修复。',
    },
    {
      round: 3,
      title: '最后打磨情绪',
      issueIds: round3.map((issue) => issue.id),
      action: round3.length
        ? `依次处理：${round3.map((issue) => issue.title).join(' → ')}。只做小改，不再改结构。`
        : '本轮没有剩余问题，按当前版本重新跑一次诊断确认。',
      acceptance: '结尾能停住，至少有一处明显强弱对比。',
    },
  ];
}

function overall(issues: DiagnosisIssue[], shots: DiagnosisShot[], audio: DiagnosisAudioAnalysis | null, source: DiagnosisSource) {
  let score = 100;
  for (const issue of issues) {
    score -= issue.severity === 'critical' ? 14 : issue.severity === 'major' ? 7 : 2;
  }
  score = Math.max(0, Math.min(100, score));
  const strengths: string[] = [];
  if (shots[0] && shots[0].duration <= 3.6) strengths.push('开场进入快，前 3 秒有明确钩子');
  if (audio?.lufs !== null && audio?.lufs !== undefined && Math.abs(audio.lufs + 14) <= 2) {
    strengths.push('整体响度接近短视频平台标准');
  }
  const average = shots.reduce((sum, shot) => sum + shot.duration, 0) / Math.max(1, shots.length);
  if (average >= 1.8 && average <= 4.5) strengths.push('镜头时长有推进感，没有明显拖沓');
  if (!issues.some((issue) => issue.dimension === 'shot' && issue.title.includes('文字'))) {
    strengths.push('屏幕文字总体克制');
  }
  if (shots.length >= 6) strengths.push('分镜层次完整');
  if (source.hasAudio && audio?.silenceRatio !== undefined && audio.silenceRatio < 0.25) {
    strengths.push('声音覆盖连续，没有大面积空白');
  }
  const verdict =
    score >= 85
      ? '结构已经可用，先修第一轮三处再发。'
      : score >= 70
        ? '方向成立，但需要一轮明确精修，重点是节奏和声音。'
        : score >= 55
          ? '需要重剪：先救开场和最长停留，再谈包装。'
          : '建议先重做结构，不要在当前版本上继续加特效。';
  return {
    score,
    verdict,
    strengths: strengths.slice(0, 5),
    weaknesses: issues.slice(0, 3).map((issue) => issue.title),
  };
}

export async function analyzeDiagnosis(
  store: ProjectStore,
  id: string,
  options: {
    threshold?: number;
    minShotSeconds?: number;
    force?: boolean;
    useAgent?: boolean;
    testMock?: boolean;
    testMockText?: string;
    formats?: Array<'pdf' | 'pptx' | 'mp3'>;
  } = {},
) {
  const state = await readDiagnosis(store, id);
  if (!state.source) throw Object.assign(new Error('import a short film first'), { statusCode: 409 });
  if (
    state.report &&
    state.report.sourceSha256 === state.source.sha256 &&
    !options.force
  ) {
    return state;
  }
  const threshold = Math.max(0.05, Math.min(0.95, Number(options.threshold ?? 0.3)));
  const minShot = Math.max(0.35, Math.min(5, Number(options.minShotSeconds ?? 0.55)));
  const source = store.path(id, state.source.file);
  const diagnosisDir = store.path(id, 'diagnosis');
  const work = join(diagnosisDir, `.analysis-${uid()}`);
  const workFrames = join(work, 'keyframes');
  await ensureDir(workFrames);
  try {
    emit(store, id, 'probe', 2, '读取短片元数据');
    const metadata = await probe(source);
    emit(store, id, 'detect-shots', 6, '检测镜头切点');
    const boundaries = await detectBoundaries(source, metadata.duration, threshold, minShot);
    const shots: DiagnosisShot[] = [];
    const rawFrames: Array<{
      shot: DiagnosisShot;
      raw: VisionFrame;
      middleFile: string;
      middleBytes: Buffer;
    }> = [];
    const keyframePaths: string[] = [];
    for (let index = 0; index < boundaries.length - 1; index++) {
      const t0 = boundaries[index]!;
      const t1 = boundaries[index + 1]!;
      const duration = t1 - t0;
      if (duration <= 0.04) continue;
      const edge = Math.min(0.08, duration * 0.12);
      const times = [t0 + edge, t0 + duration / 2, t1 - edge].map((time) =>
        Math.max(t0 + 0.001, Math.min(t1 - 0.001, time)),
      );
      const keyframes = [];
      for (const [frameIndex, label] of ['first', 'middle', 'last'].entries()) {
        const file = `diagnosis/keyframes/shot-${String(index + 1).padStart(3, '0')}-${label}.jpg`;
        const target = join(workFrames, basename(file));
        await extractFrame(source, times[frameIndex]!, target);
        keyframes.push({ label: label as 'first' | 'middle' | 'last', at: times[frameIndex]!, file });
        keyframePaths.push(target);
      }
      const shot: DiagnosisShot = {
        id: `s${index + 1}`,
        index,
        t0,
        t1,
        duration,
        keyframes,
        text: [],
        layout: {
          textDensity: 0,
          textBlockCount: 0,
          headlineCount: 0,
          alignment: 'none',
          faceCount: 0,
          faceCoverage: 0,
        },
        meanLuma: 0,
        contrast: 0,
        motion: {
          preset: 'hold',
          energy: 0,
          direction: 'none',
          transitionIn: 'cut',
          transitionOut: 'cut',
          confidence: 0,
        },
        audio: null,
        speech: null,
      };
      shots.push(shot);
      emit(
        store,
        id,
        'extract-keyframes',
        8 + Math.round(((index + 1) / Math.max(1, boundaries.length - 1)) * 24),
        `提取关键帧 ${index + 1}/${boundaries.length - 1}`,
      );
    }
    if (!shots.length) throw new Error('no shots were detected in the uploaded film');
    emit(store, id, 'motion', 34, '测量镜头运动和转场');
    const motion = await analyzeReferenceMotion(
      source,
      work,
      shots.map((shot) => ({ id: shot.id, t0: shot.t0, t1: shot.t1 })),
    );
    for (const shot of shots) {
      const value = motion.get(shot.id);
      if (value) {
        shot.motion = {
          preset: value.preset,
          energy: value.energy,
          direction: value.direction,
          transitionIn: value.transitionIn,
          transitionOut: value.transitionOut,
          confidence: value.confidence,
        };
      }
    }
    emit(store, id, 'vision', 42, '识别文字、配色、人脸和版式');
    const vision = await inspectFrames(keyframePaths);
    for (const shot of shots) {
      const frames = [];
      for (const keyframe of shot.keyframes) {
        const target = join(workFrames, basename(keyframe.file));
        const raw = vision.get(target);
        if (!raw) throw new Error(`Vision returned no result for ${keyframe.file}`);
        frames.push(raw);
      }
      const middle = frames[1] ?? frames[0]!;
      const layout = layoutOf(middle);
      shot.text = [...new Set(frames.flatMap((frame) => layoutOf(frame).text))];
      shot.layout = {
        textDensity: layout.textDensity,
        textBlockCount: layout.textBlockCount,
        headlineCount: layout.headlineCount,
        alignment: layout.alignment,
        faceCount: layout.faceCount,
        faceCoverage: layout.faceCoverage,
      };
      shot.meanLuma = Math.max(0, Math.min(1, middle.meanLuma));
      shot.contrast = Math.max(0, Math.min(1, middle.contrast));
      rawFrames.push({
        shot,
        raw: middle,
        middleFile: shot.keyframes[1]!.file,
        middleBytes: await fs.readFile(join(workFrames, basename(shot.keyframes[1]!.file))),
      });
    }
    emit(store, id, 'audio', 58, '分析响度、静音和镜头电平');
    const audio = metadata.hasAudio
      ? await analyzeDiagnosisAudio(
          source,
          work,
          metadata.duration,
          shots.map((shot) => ({ id: shot.id, t0: shot.t0, t1: shot.t1 })),
        )
      : null;
    if (audio) {
      for (const shot of shots) {
        const value = audio.shots.get(shot.id);
        if (value) shot.audio = value;
      }
    }
    emit(store, id, 'speech', 68, '转写口播并计算语速');
    const transcript: RawTranscript | null = audio
      ? await transcribeAudio({
          audioPath: audio.wav,
          duration: metadata.duration,
          testMock: options.testMock,
          testMockText: options.testMockText,
        })
      : null;
    const speech = transcript?.status === 'pass'
      ? speechByShot(shots, transcript.tokens)
      : new Map<string, { text: string; chars: number }>();
    for (const shot of shots) {
      const value = speech.get(shot.id);
      if (value) {
        shot.speech = {
          text: value.text.trim(),
          chars: value.chars,
          charsPerSecond: round(value.chars / Math.max(0.001, shot.duration)),
        };
      }
    }
    const ruleIssues = buildRuleIssues({
      source: state.source,
      shots,
      transcript:
        transcript?.status === 'pass'
          ? { text: transcript.text, tokens: transcript.tokens }
          : null,
      audio: audio
        ? {
            lufs: audio.lufs,
            truePeak: audio.truePeak,
            silenceRatio: audio.silenceRatio,
            silenceWindows: audio.silenceWindows,
          }
        : null,
    });
    emit(store, id, 'diagnose', 76, '生成具体修改动作');
    const agent =
      options.useAgent === false
        ? { status: 'not_configured' as const, strengths: [], issues: [], error: 'Agent pass disabled for this run.' }
        : await generateAgentDiagnosis({
            source: state.source,
            shots,
            transcript: transcript?.text ?? '',
            audio: audio
              ? {
                  lufs: audio.lufs,
                  truePeak: audio.truePeak,
                  silenceRatio: audio.silenceRatio,
                  silenceWindows: audio.silenceWindows,
                }
              : null,
            ruleIssues,
          });
    const issues = mergeIssues(ruleIssues, agent.issues);
    const top3 = firstThree(issues);
    const summary = overall(issues, shots, audio, state.source);
    const reportBase: DiagnosisReport = {
      schema: DIAGNOSIS_REPORT_SCHEMA,
      projectId: id,
      sourceSha256: state.source.sha256,
      generatedAt: now(),
      source: {
        name: state.source.originalName,
        width: state.source.width,
        height: state.source.height,
        fps: state.source.fps,
        duration: state.source.duration,
        aspect: state.source.aspect,
        hasAudio: state.source.hasAudio,
      },
      overall: summary,
      firstThree: top3,
      issues,
      executionPlan: executionPlan(issues, top3),
      shots,
      transcript: transcript?.status === 'pass'
        ? {
            text: transcript.text,
            language: 'zh',
            segments: Math.max(1, transcript.tokens.filter((token) => /[。！？!?；;]/u.test(token.text)).length + 1),
            source: transcript.engine,
          }
        : null,
      audio: audio
        ? {
            lufs: audio.lufs,
            truePeak: audio.truePeak,
            silenceRatio: audio.silenceRatio,
            silenceWindows: audio.silenceWindows,
          }
        : null,
      evidence: {
        contactSheet: 'diagnosis/contact-sheet.png',
        reportHtml: 'diagnosis/report.html',
        transcriptJson: transcript?.status === 'pass' ? 'diagnosis/transcript.json' : null,
        transcriptVtt: transcript?.status === 'pass' ? 'diagnosis/transcript.vtt' : null,
        audioJson: audio ? 'diagnosis/audio.json' : null,
      },
      agent: {
        status: agent.status,
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.error ? { error: agent.error } : {}),
      },
      exports: { status: 'failed', errors: ['exports not generated yet'] },
      analyzer: {
        version: 'openstudio.short-film-diagnosis/1',
        sceneDetector: 'ffmpeg-select-showinfo',
        vision: 'macos-vision',
        asr: transcript?.engine ?? 'skipped',
        asrStatus: transcript?.status ?? 'not_run',
        ...(transcript?.error ? { asrError: transcript.error } : {}),
        threshold,
        minShotSeconds: minShot,
      },
    };
    if (agent.strengths.length) {
      reportBase.overall.strengths = [
        ...new Set([...agent.strengths, ...reportBase.overall.strengths]),
      ].slice(0, 6);
    }
    emit(store, id, 'contact-sheet', 84, '生成诊断联系表');
    const contactSheetHtmlPath = join(work, 'contact-sheet.html');
    const contactSheetPng = join(work, 'contact-sheet.png');
    await fs.writeFile(
      contactSheetHtmlPath,
      contactSheetHtml(rawFrames.map(({ shot, middleFile, middleBytes }) => ({
        index: shot.index,
        t0: shot.t0,
        t1: shot.t1,
        middle: middleFile,
        bytes: middleBytes,
      })), { width: state.source.width, height: state.source.height }),
      { mode: 0o600 },
    );
    const contactRatio = state.source.width / state.source.height;
    const contactFrameWidth = contactRatio < 0.9 ? 184 : contactRatio > 1.2 ? 278 : 238;
    await renderHtmlToPng({
      file: contactSheetHtmlPath,
      output: contactSheetPng,
      width: Math.max(760, Math.min(5, shots.length) * (contactFrameWidth + 18) + 56),
      height: 360,
      fullPage: true,
    });
    await fs.rm(store.path(id, 'diagnosis', 'keyframes'), { recursive: true, force: true });
    await fs.rename(workFrames, store.path(id, 'diagnosis', 'keyframes'));
    await fs.rename(contactSheetPng, store.path(id, 'diagnosis', 'contact-sheet.png'));
    await fs.rename(contactSheetHtmlPath, store.path(id, 'diagnosis', 'contact-sheet.html'));
    emit(store, id, 'exports', 90, '生成 PDF / PPT / MP3');
    const exports = await generateDiagnosisExports(
      store,
      id,
      reportBase,
      options.formats ?? ['pdf', 'pptx', 'mp3'],
    );
    const report: DiagnosisReport = { ...reportBase, exports };
    if (transcript?.status === 'pass') {
      await writeJson(store.path(id, 'diagnosis', 'transcript.json'), transcript);
      await fs.writeFile(store.path(id, 'diagnosis', 'transcript.vtt'), transcriptVtt(transcript.tokens), { mode: 0o600 });
    }
    if (audio) {
      await writeJson(store.path(id, 'diagnosis', 'audio.json'), {
        schema: 'openstudio.diagnosis-audio/1',
        lufs: audio.lufs,
        truePeak: audio.truePeak,
        silenceRatio: audio.silenceRatio,
        silenceWindows: audio.silenceWindows,
        shots: [...audio.shots.entries()].map(([shotId, value]) => ({ shotId, ...value })),
      });
    }
    await writeJson(store.path(id, 'diagnosis', 'report.json'), report);
    await fs.writeFile(store.path(id, 'diagnosis', 'report.md'), reportMarkdown(report), { mode: 0o600 });
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    emit(store, id, 'complete', 100, '短片诊断完成');
    store.emitEvent(id, 'diagnosis.updated', {
      action: 'analyzed',
      sourceSha256: state.source.sha256,
      issues: report.issues.length,
      score: report.overall.score,
      exports: report.exports.status,
    });
    return readDiagnosis(store, id);
  } catch (error) {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    store.emitEvent(id, 'diagnosis.progress', {
      phase: 'failed',
      percent: 100,
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
