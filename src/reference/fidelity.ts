import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Candidate, Timeline } from '../contract.js';
import { timelineSchema } from '../contract.js';
import type { ProjectStore } from '../project-store.js';
import { launchBrowser, renderHtmlToPng } from '../render.js';
import { ensureDir, exists, hashFile, now, readJson, readText, sha256, uid, writeJson } from '../util.js';
import type {
  ReferenceFidelityCheck,
  ReferenceFidelityReport,
  ReferenceFidelityShot,
  ReferenceFidelitySignoff,
  ReferenceMotion,
  ReferenceShot,
  TransitionKind,
} from './contract.js';
import { motionProfiles, sampleImageSequence, type MotionWindow } from './motion.js';
import { replicaPlanHash } from './plan.js';
import { inspectFrames, type VisionFrame } from './vision.js';

function check(id: string, name: string, ok: boolean, detail: string): ReferenceFidelityCheck {
  return { id, name, status: ok ? 'pass' : 'fail', detail };
}

function blocked(id: string, name: string, detail: string): ReferenceFidelityCheck {
  return { id, name, status: 'blocked', detail };
}

function summary(checks: ReferenceFidelityCheck[]): ReferenceFidelityReport['status'] {
  if (checks.some((item) => item.status === 'fail')) return 'fail';
  if (checks.some((item) => item.status === 'blocked')) return 'blocked';
  return 'pass';
}

function rgb(hex: string) {
  const value = hex.replace('#', '');
  return [
    Number.parseInt(value.slice(0, 2), 16) / 255,
    Number.parseInt(value.slice(2, 4), 16) / 255,
    Number.parseInt(value.slice(4, 6), 16) / 255,
  ] as const;
}

function averageColor(palette: Array<{ hex: string; ratio: number }>) {
  let total = 0;
  let r = 0;
  let g = 0;
  let b = 0;
  for (const color of palette) {
    const weight = Math.max(0, color.ratio);
    const value = rgb(color.hex);
    r += value[0] * weight;
    g += value[1] * weight;
    b += value[2] * weight;
    total += weight;
  }
  return total ? [r / total, g / total, b / total] as const : [0, 0, 0] as const;
}

function paletteDistance(
  left: Array<{ hex: string; ratio: number }>,
  right: Array<{ hex: string; ratio: number }>,
) {
  const a = averageColor(left);
  const b = averageColor(right);
  return Math.min(
    1,
    Math.sqrt(((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2) / 3),
  );
}

function density(frame: Pick<VisionFrame, 'textRegions'>) {
  return Math.min(
    1,
    frame.textRegions.reduce((sum, region) => sum + region.box.w * region.box.h, 0),
  );
}

function representativeShot(analysisShots: ReferenceShot[], ids: string[]) {
  return analysisShots
    .filter((shot) => ids.includes(shot.id))
    .sort((a, b) => b.duration - a.duration)[0] ?? analysisShots[0]!;
}

function referenceFrame(shot: ReferenceShot) {
  return shot.frames[1] ?? shot.frames[0]!;
}

function referenceKeyframe(shot: ReferenceShot) {
  return shot.keyframes.find((keyframe) => keyframe.label === 'middle') ?? shot.keyframes[0]!;
}

function transitionMatch(reference: TransitionKind, candidate: TransitionKind) {
  if (reference === candidate) return true;
  if (reference === 'dissolve' && candidate === 'fade') return true;
  if (reference === 'unknown' || candidate === 'unknown') return false;
  return false;
}

function motionDirectionMatch(reference: ReferenceMotion, candidate: ReferenceMotion) {
  if (reference.direction === candidate.direction) return true;
  if (reference.direction === 'none' || candidate.direction === 'none') {
    return reference.magnitude < 0.006 && candidate.magnitude < 0.006;
  }
  return false;
}

function motionPresetMatch(reference: ReferenceMotion, candidate: ReferenceMotion) {
  if (reference.preset === candidate.preset) return true;
  const referenceQuiet = reference.energy < 0.035 && reference.magnitude < 0.006;
  const candidateQuiet = candidate.energy < 0.07 && candidate.magnitude < 0.008;
  if (referenceQuiet && candidateQuiet) return true;
  if (
    (reference.preset === 'drift' && candidate.preset === 'hold') ||
    (reference.preset === 'hold' && candidate.preset === 'drift')
  ) {
    return Math.abs(reference.energy - candidate.energy) < 0.12;
  }
  if (
    (reference.preset === 'reveal' && candidate.preset === 'push') ||
    (reference.preset === 'push' && candidate.preset === 'reveal')
  ) {
    return Math.abs(reference.lumaMotion - candidate.lumaMotion) < 0.08;
  }
  return false;
}

function comparisonHtml(
  shots: ReferenceFidelityShot[],
  details: Array<{
    referenceImageUrl: string;
    candidateImageUrl: string;
    label: string;
    sub: string;
  }>,
) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  *{box-sizing:border-box}
  html,body{margin:0;background:#08090d;color:#f5f1e9;font-family:"PingFang SC","Noto Sans CJK SC",Arial,sans-serif}
  main{padding:28px;width:1040px}
  h1{font-size:18px;margin:0 0 18px;letter-spacing:-.02em}
  h1 small{display:block;color:#6b7280;font:9px "SF Mono",monospace;letter-spacing:.1em;margin-top:5px}
  .row{display:grid;grid-template-columns:330px 24px 330px 1fr;gap:14px;align-items:center;padding:13px 0;border-top:1px solid rgba(255,255,255,.08)}
  .pair{position:relative;width:330px;aspect-ratio:9/16;background:#050608;border:1px solid rgba(255,255,255,.12);border-radius:8px;overflow:hidden}
  .pair img{width:100%;height:100%;object-fit:cover;display:block}
  .label{position:absolute;left:7px;top:7px;background:rgba(0,0,0,.7);color:#ffb08d;font:8px "SF Mono",monospace;padding:3px 5px;border-radius:4px}
  .arrow{color:#ff7a45;text-align:center;font-size:20px}
  .meta{display:grid;gap:5px;align-content:center}
  .meta b{font-size:12px}
  .meta small{color:#8c93a5;font:8px "SF Mono",monospace;line-height:1.6}
  .metric{color:#c9ceda;font-size:10px;line-height:1.6}
  .bad{color:#ff6b78}
</style>
</head>
<body><main>
  <h1>REFERENCE FIDELITY EVIDENCE<small>${shots.length} SHOT PAIRS · STRUCTURAL MEASUREMENT</small></h1>
  ${details
    .map(
      (detail, index) => `<div class="row">
    <div class="pair"><img src="${detail.referenceImageUrl}"><span class="label">REFERENCE</span></div>
    <div class="arrow">→</div>
    <div class="pair"><img src="${detail.candidateImageUrl}"><span class="label">CANDIDATE</span></div>
    <div class="meta">
      <b>${detail.label}</b>
      <small>${detail.sub}</small>
      <div class="metric${shots[index]!.textDensityDelta > 0.12 ? ' bad' : ''}">text density Δ ${shots[index]!.textDensityDelta.toFixed(3)}</div>
      <div class="metric${shots[index]!.lumaDelta > 0.35 ? ' bad' : ''}">luma Δ ${shots[index]!.lumaDelta.toFixed(3)}</div>
      <div class="metric">palette distance ${shots[index]!.paletteDistance.toFixed(3)}</div>
      ${shots[index]!.motion ? `<div class="metric${shots[index]!.motion!.energyDelta > 0.12 ? ' bad' : ''}">motion Δ ${shots[index]!.motion!.energyDelta.toFixed(3)} · ${shots[index]!.motion!.referencePreset}/${shots[index]!.motion!.candidatePreset}</div>` : ''}
    </div>
  </div>`,
    )
    .join('')}
</main></body></html>`;
}

async function openCandidateFilm(file: string, width: number, height: number) {
  const browser = await launchBrowser();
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
  return { browser, context, page };
}

async function sampleCandidateMotion(
  opened: Awaited<ReturnType<typeof openCandidateFilm>>,
  duration: number,
  windows: MotionWindow[],
  frameDir: string,
  workDir: string,
) {
  const count = Math.max(8, Math.min(120, Math.ceil(duration * 4)));
  const width = 270;
  const height = 480;
  await ensureDir(frameDir);
  await opened.page.setViewportSize({ width, height });
  for (let index = 0; index < count; index++) {
    const at = ((index + 0.5) / count) * duration;
    await opened.page.evaluate(async (time) => {
      await (window as unknown as { film: { frame: (value: number) => unknown } }).film.frame(time);
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, at);
    await opened.page.screenshot({
      path: join(frameDir, `motion-${String(index).padStart(4, '0')}.jpg`),
      type: 'jpeg',
      quality: 72,
    });
  }
  const frames = await sampleImageSequence(
    join(frameDir, 'motion-%04d.jpg'),
    count / duration,
    workDir,
  );
  return motionProfiles(frames, windows);
}

export async function compareReferenceFidelity(store: ProjectStore, id: string) {
  const manifest = await store.readManifest(id);
  const state = await store.readReference(id);
  if (!state.source || !state.analysis || !state.plan) {
    throw Object.assign(new Error('analyze the reference and generate a replica plan before comparison'), {
      statusCode: 409,
    });
  }
  const candidate = (await store.readCandidates(id)).find((item) => item.id === state.plan!.candidateId);
  if (!candidate) throw Object.assign(new Error('the replica plan has no candidate timeline'), { statusCode: 409 });
  const candidateDir = store.path(id, '.studio', 'candidates', candidate.id);
  const candidateFilm = join(candidateDir, 'film.html');
  const candidateStoryboard = join(candidateDir, 'storyboard.json');
  if (!(await exists(candidateFilm)) || !(await exists(candidateStoryboard))) {
    throw Object.assign(new Error('the replica candidate is incomplete'), { statusCode: 409 });
  }
  const planHash = replicaPlanHash(state.plan);
  const candidateFilmHash = await hashFile(candidateFilm);
  const checks: ReferenceFidelityCheck[] = [];
  checks.push(check('candidate', '候选存在', candidate.origin === 'reference' && candidate.status === 'ready', `${candidate.origin}:${candidate.status}`));
  checks.push(check('plan-source', '计划绑定源片', state.plan.sourceSha256 === state.source.sha256, state.plan.sourceSha256));
  checks.push(check('plan-revision', '计划绑定当前 revision', state.plan.projectRevision === manifest.currentRevision, `${state.plan.projectRevision} vs ${manifest.currentRevision}`));
  checks.push(check('plan-candidate', '计划绑定候选', state.plan.candidateId === candidate.id, state.plan.candidateId ?? 'none'));
  checks.push(check('plan-hash', '候选绑定计划哈希', candidate.referencePlanHash === planHash, candidate.referencePlanHash ?? 'missing'));

  const covered = new Set(state.plan.shots.flatMap((shot) => shot.referenceShotIds));
  const missing = state.analysis.shots.filter((shot) => !covered.has(shot.id)).map((shot) => shot.id);
  checks.push(check('coverage', '参考镜头全覆盖', missing.length === 0, missing.length ? `missing ${missing.join(', ')}` : 'all reference shots mapped'));

  let candidateTimeline: Timeline | null = null;
  try {
    candidateTimeline = timelineSchema.parse(JSON.parse(await readText(candidateStoryboard)));
    const byId = new Map(candidateTimeline.shots.map((shot) => [shot.id, shot]));
    const problems: string[] = [];
    for (const planned of state.plan.shots) {
      const shot = byId.get(planned.targetShotId);
      if (!shot) {
        problems.push(`${planned.targetShotId} missing`);
        continue;
      }
      if (Math.abs(shot.t0 - planned.target.t0) > 0.003 || Math.abs(shot.t1 - planned.target.t1) > 0.003) {
        problems.push(`${shot.id} timing`);
      }
      if (
        !shot.reference ||
        shot.reference.referenceShotIds.join(',') !== planned.referenceShotIds.join(',')
      ) {
        problems.push(`${shot.id} reference binding`);
      }
      if (shot.look !== planned.visual.look || shot.layout !== planned.visual.layout) {
        problems.push(`${shot.id} visual binding`);
      }
    }
    if (Math.abs(candidateTimeline.duration - state.plan.targetDuration) > 0.003) problems.push('duration');
    checks.push(check('timeline', '候选时间线与计划一致', problems.length === 0, problems.join(', ') || 'timeline matches plan'));
  } catch (error) {
    checks.push(blocked('timeline', '候选时间线可读', error instanceof Error ? error.message : String(error)));
  }

  const overflows = state.plan.shots.filter((shot) => shot.capacity.overflow);
  checks.push(check('capacity', '文案容量', overflows.length === 0, overflows.length ? `${overflows.length} overflowing shot(s)` : 'all target shots fit'));
  const weak = state.plan.shots.filter(
    (shot) =>
      shot.visual.lookScores.length === 0 ||
      shot.visual.lookScores[0]!.score < 0.45 ||
      shot.confidence < 0.55,
  );
  checks.push(check('look-confidence', '模板匹配置信度', weak.length === 0, weak.length ? `${weak.length} weak mapping(s)` : 'all mappings above threshold'));

  const work = store.path(id, 'reference', `.fidelity-${uid()}`);
  const workEvidence = join(work, 'evidence');
  await ensureDir(workEvidence);
  let browser: Awaited<ReturnType<typeof launchBrowser>> | null = null;
  try {
    const opened = await openCandidateFilm(
      candidateFilm,
      manifest.format.width,
      manifest.format.height,
    );
    browser = opened.browser;
    const candidateFiles: string[] = [];
    const referenceFiles: string[] = [];
    let candidateMotion: Map<string, ReferenceMotion> | null = null;
    let motionError = '';
    const visualRows: Array<{
      targetShotId: string;
      referenceShotIds: string[];
      referenceImage: string;
      candidateImage: string;
      at: number;
      referenceFrame: ReturnType<typeof referenceFrame>;
      candidatePath: string;
      referencePath: string;
      label: string;
      sub: string;
    }> = [];
    try {
      for (const planned of state.plan.shots) {
        const at = (planned.target.t0 + planned.target.t1) / 2;
        await opened.page.evaluate(async (time) => {
          await (window as unknown as { film: { frame: (value: number) => unknown } }).film.frame(time);
          await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        }, at);
        const file = join(workEvidence, `candidate-${planned.targetShotId}.png`);
        await opened.page.screenshot({ path: file, type: 'png' });
        candidateFiles.push(file);
        const representative = representativeShot(state.analysis.shots, planned.referenceShotIds);
        const keyframe = referenceKeyframe(representative);
        const referencePath = store.path(id, keyframe.file);
        referenceFiles.push(referencePath);
        visualRows.push({
          targetShotId: planned.targetShotId,
          referenceShotIds: planned.referenceShotIds,
          referenceImage: keyframe.file,
          candidateImage: `reference/evidence/candidate-${planned.targetShotId}.png`,
          at,
          referenceFrame: referenceFrame(representative),
          candidatePath: file,
          referencePath,
          label: `${planned.targetShotId} ← ${planned.referenceShotIds.join(' + ')}`,
          sub: `target ${planned.target.t0.toFixed(2)}–${planned.target.t1.toFixed(2)}s · ${planned.visual.look}/${planned.visual.layout}`,
        });
      }
      if (candidateTimeline) {
        try {
          const motionWindows: MotionWindow[] = candidateTimeline.shots.map((shot) => ({
            id: shot.id,
            t0: shot.t0,
            t1: shot.t1,
          }));
          candidateMotion = await sampleCandidateMotion(
            opened,
            candidateTimeline.duration,
            motionWindows,
            join(work, 'motion-frames'),
            work,
          );
          checks.push(
            check(
              'candidate-motion-samples',
              '候选运动抽样',
              candidateMotion.size === candidateTimeline.shots.length,
              `${candidateMotion.size} shot profiles`,
            ),
          );
        } catch (error) {
          motionError = error instanceof Error ? error.message : String(error);
        }
      }
    } finally {
      await opened.context.close();
      await browser.close();
      browser = null;
    }
    checks.push(check('candidate-frames', '候选逐镜取帧', candidateFiles.every((file) => file.endsWith('.png')), `${candidateFiles.length} frames`));
    if (!candidateTimeline || !candidateMotion) {
      checks.push(blocked('candidate-motion', '候选运动可测量', motionError || 'candidate timeline or motion samples missing'));
    }

    const vision = await inspectFrames(candidateFiles);
    const shots: ReferenceFidelityShot[] = visualRows.map((row, index) => {
      const candidateFrame = vision.get(row.candidatePath);
      if (!candidateFrame) throw new Error(`Vision returned no result for ${row.candidatePath}`);
      const reference = state.plan!.shots[index]!;
      const representative = representativeShot(state.analysis!.shots, row.referenceShotIds);
      const referenceMotion = representative.motion;
      const measured = candidateMotion?.get(row.targetShotId);
      const densityReference = density(row.referenceFrame);
      const densityCandidate = density(candidateFrame);
      return {
        targetShotId: row.targetShotId,
        referenceShotIds: row.referenceShotIds,
        referenceImage: row.referenceImage,
        candidateImage: row.candidateImage,
        at: row.at,
        lumaReference: row.referenceFrame.meanLuma,
        lumaCandidate: candidateFrame.meanLuma,
        lumaDelta: Math.abs(row.referenceFrame.meanLuma - candidateFrame.meanLuma),
        contrastDelta: Math.abs(row.referenceFrame.contrast - candidateFrame.contrast),
        textDensityReference: densityReference,
        textDensityCandidate: densityCandidate,
        textDensityDelta: Math.abs(densityReference - densityCandidate),
        textBlocksReference: row.referenceFrame.textRegions.length,
        textBlocksCandidate: candidateFrame.textRegions.length,
        paletteDistance: paletteDistance(row.referenceFrame.palette, candidateFrame.palette),
        ...(measured
          ? {
              motion: {
                referencePreset: referenceMotion.preset,
                candidatePreset: measured.preset,
                presetMatch: motionPresetMatch(referenceMotion, measured),
                referenceEnergy: referenceMotion.energy,
                candidateEnergy: measured.energy,
                energyDelta: Number(Math.abs(referenceMotion.energy - measured.energy).toFixed(4)),
                referenceDirection: referenceMotion.direction,
                candidateDirection: measured.direction,
                directionMatch: motionDirectionMatch(referenceMotion, measured),
                referenceLumaMotion: referenceMotion.lumaMotion,
                candidateLumaMotion: measured.lumaMotion,
                lumaMotionDelta: Number(Math.abs(referenceMotion.lumaMotion - measured.lumaMotion).toFixed(4)),
                referenceTransitionIn: referenceMotion.transitionIn,
                candidateTransitionIn: measured.transitionIn,
                transitionInMatch: transitionMatch(referenceMotion.transitionIn, measured.transitionIn),
                referenceTransitionOut: referenceMotion.transitionOut,
                candidateTransitionOut: measured.transitionOut,
                transitionOutMatch: transitionMatch(referenceMotion.transitionOut, measured.transitionOut),
              },
            }
          : {}),
      };
    });
    const mean = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
    const motionRows = shots.map((shot) => shot.motion).filter((motion): motion is NonNullable<typeof motion> => Boolean(motion));
    const motionEnergyDelta = mean(motionRows.map((motion) => motion.energyDelta));
    const presetMatchRate = motionRows.length
      ? motionRows.filter((motion) => motion.presetMatch).length / motionRows.length
      : 0;
    const transitionMatchRate = motionRows.length
      ? motionRows.filter((motion) => motion.transitionInMatch && motion.transitionOutMatch).length / motionRows.length
      : 0;
    checks.push(
      check(
        'motion-energy',
        '运动能量',
        motionRows.length === shots.length && motionEnergyDelta <= 0.12,
        motionRows.length
          ? `mean Δ ${motionEnergyDelta.toFixed(3)} · ${motionRows.filter((motion) => motion.energyDelta <= 0.12).length}/${motionRows.length} within tolerance`
          : 'no motion evidence',
      ),
    );
    checks.push(
      check(
        'motion-preset',
        '运动预设与方向',
        motionRows.length === shots.length && motionRows.every((motion) => motion.presetMatch && motion.directionMatch),
        motionRows.length
          ? `${motionRows.filter((motion) => motion.presetMatch).length}/${motionRows.length} preset · ${motionRows.filter((motion) => motion.directionMatch).length}/${motionRows.length} direction`
          : 'no motion evidence',
      ),
    );
    checks.push(
      check(
        'motion-transition',
        '镜头转场关系',
        motionRows.length === shots.length && transitionMatchRate === 1,
        motionRows.length
          ? `${transitionMatchRate.toFixed(2)} exact or approved approximation`
          : 'no motion evidence',
      ),
    );
    const weakMotion = state.plan.shots.filter((planned) => {
      const representative = representativeShot(state.analysis!.shots, planned.referenceShotIds);
      return representative.motion.confidence < 0.45;
    });
    checks.push(
      check(
        'motion-confidence',
        '运动测量置信度',
        weakMotion.length === 0,
        weakMotion.length
          ? `${weakMotion.length} shot(s) need manual motion review`
          : 'all motion profiles above threshold',
      ),
    );
    if (motionRows.length) {
      await writeJson(join(workEvidence, 'motion.json'), {
        schema: 'openstudio.reference-motion-evidence/1',
        shots: shots.map((shot) => ({
          targetShotId: shot.targetShotId,
          referenceShotIds: shot.referenceShotIds,
          reference: representativeShot(state.analysis!.shots, shot.referenceShotIds).motion,
          candidate: candidateMotion?.get(shot.targetShotId) ?? null,
        })),
      });
    }
    const comparisonHtmlFile = join(workEvidence, 'comparison.html');
    const comparisonPng = join(workEvidence, 'comparison.png');
    await fs.writeFile(
      comparisonHtmlFile,
      comparisonHtml(
        shots,
        visualRows.map((row) => ({
          referenceImageUrl: pathToFileURL(row.referencePath).href,
          candidateImageUrl: pathToFileURL(row.candidatePath).href,
          label: row.label,
          sub: row.sub,
        })),
      ),
      { mode: 0o600 },
    );
    await renderHtmlToPng({
      file: comparisonHtmlFile,
      output: comparisonPng,
      width: 1040,
      height: 320,
      fullPage: true,
    });
    checks.push(
      check(
        'evidence',
        '对比证据',
        (await exists(comparisonPng)) && candidateFiles.every((file) => file.endsWith('.png')),
        'comparison sheet + candidate stills + motion profiles',
      ),
    );
    const reportId = uid();
    const evidenceRoot = store.path(id, 'reference', 'evidence');
    await fs.rm(evidenceRoot, { recursive: true, force: true });
    await fs.rename(workEvidence, evidenceRoot);
    const evidence = shots.flatMap((shot) => [shot.referenceImage, shot.candidateImage]);
    evidence.push('reference/evidence/comparison.png');
    if (motionRows.length) evidence.push('reference/evidence/motion.json');
    const report: ReferenceFidelityReport = {
      schema: 'openstudio.reference-fidelity/1',
      id: reportId,
      projectRevision: manifest.currentRevision,
      sourceSha256: state.source.sha256,
      planSha256: planHash,
      candidateId: candidate.id,
      candidateFilmHash,
      status: summary(checks),
      checks,
      shots,
      metrics: {
        shotCount: shots.length,
        referenceShotCount: state.analysis.shots.length,
        overflowCount: overflows.length,
        meanLumaDelta: Number(mean(shots.map((shot) => shot.lumaDelta)).toFixed(4)),
        meanTextDensityDelta: Number(mean(shots.map((shot) => shot.textDensityDelta)).toFixed(4)),
        meanPaletteDistance: Number(mean(shots.map((shot) => shot.paletteDistance)).toFixed(4)),
        meanMotionEnergyDelta: Number(motionEnergyDelta.toFixed(4)),
        motionPresetMatchRate: Number(presetMatchRate.toFixed(4)),
        transitionMatchRate: Number(transitionMatchRate.toFixed(4)),
      },
      evidence,
      comparisonSheet: 'reference/evidence/comparison.png',
      report: 'reference/fidelity/report.md',
      toolVersion: 'openstudio.reference-fidelity/2',
      createdAt: now(),
    };
    await ensureDir(store.path(id, 'reference', 'fidelity'));
    await writeJson(store.path(id, 'reference', 'fidelity', 'latest.json'), report);
    await fs.rm(store.path(id, 'reference', 'fidelity', 'signoff.json'), { force: true });
    await fs.writeFile(store.path(id, 'reference', 'fidelity', 'report.md'), fidelityMarkdown(report), { mode: 0o600 });
    store.emitEvent(id, 'reference.fidelity', {
      status: report.status,
      reportId: report.id,
      candidateId: candidate.id,
    });
    return store.readReference(id);
  } finally {
    await browser?.close().catch(() => undefined);
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

function fidelityMarkdown(report: ReferenceFidelityReport) {
  return `# Reference fidelity

- Report: \`${report.id}\`
- Status: **${report.status}**
- Project revision: \`${report.projectRevision}\`
- Candidate: \`${report.candidateId}\`
- Plan SHA-256: \`${report.planSha256}\`
- Candidate film SHA-256: \`${report.candidateFilmHash}\`
- Created: ${report.createdAt}

## Checks

| Check | Status | Detail |
| --- | --- | --- |
${report.checks.map((item) => `| ${item.name} | ${item.status} | ${item.detail.replace(/\|/g, '\\|')} |`).join('\n')}

## Metrics

- Shots: ${report.metrics.shotCount} target / ${report.metrics.referenceShotCount} reference
- Capacity overflows: ${report.metrics.overflowCount}
- Mean luma delta: ${report.metrics.meanLumaDelta}
- Mean text density delta: ${report.metrics.meanTextDensityDelta}
- Mean palette distance: ${report.metrics.meanPaletteDistance}
- Mean motion energy delta: ${report.metrics.meanMotionEnergyDelta}
- Motion preset match rate: ${report.metrics.motionPresetMatchRate}
- Transition match rate: ${report.metrics.transitionMatchRate}
- Comparison sheet: \`${report.comparisonSheet}\`

This evidence supports structural and preset-level motion acceptance. It does not claim pixel-perfect video reproduction or bespoke easing-curve recreation.
`;
}

export async function signoffReferenceFidelity(
  store: ProjectStore,
  id: string,
  input: { statement: string; actorId?: string },
) {
  const manifest = await store.readManifest(id);
  const state = await store.readReference(id);
  if (!state.plan || !state.fidelity.report) {
    throw Object.assign(new Error('run the reference comparison before signing'), { statusCode: 409 });
  }
  const report = state.fidelity.report;
  if (report.status !== 'pass') {
    throw Object.assign(new Error(`reference fidelity is ${report.status}; fix the checks before signing`), {
      statusCode: 409,
    });
  }
  const candidate = (await store.readCandidates(id)).find((item) => item.id === state.plan!.candidateId);
  if (!candidate) throw Object.assign(new Error('the reference candidate is missing'), { statusCode: 409 });
  const candidateFilm = store.path(id, '.studio', 'candidates', candidate.id, 'film.html');
  const planHash = replicaPlanHash(state.plan);
  const candidateFilmHash = await hashFile(candidateFilm);
  const reportFile = store.path(id, 'reference', 'fidelity', 'latest.json');
  if (
    report.projectRevision !== manifest.currentRevision ||
    report.planSha256 !== planHash ||
    report.candidateId !== candidate.id ||
    report.candidateFilmHash !== candidateFilmHash ||
    candidate.referencePlanHash !== planHash
  ) {
    throw Object.assign(new Error('reference fidelity evidence is stale; run the comparison again'), {
      statusCode: 409,
    });
  }
  const signoff: ReferenceFidelitySignoff = {
    schema: 'openstudio.reference-signoff/1',
    id: uid(),
    reportId: report.id,
    reportHash: await hashFile(reportFile),
    planSha256: planHash,
    candidateId: candidate.id,
    candidateFilmHash,
    sourceSha256: state.source?.sha256 ?? '',
    actorId: input.actorId?.trim() || 'owner',
    role: 'owner',
    statement: input.statement,
    at: now(),
  };
  await writeJson(store.path(id, 'reference', 'fidelity', 'signoff.json'), signoff);
  store.emitEvent(id, 'reference.signoff', {
    reportId: signoff.reportId,
    candidateId: signoff.candidateId,
    actorId: signoff.actorId,
  });
  return store.readReference(id);
}

export async function assertReferenceCandidateApproved(
  store: ProjectStore,
  id: string,
  candidate: Candidate,
) {
  if (candidate.origin !== 'reference') return;
  const manifest = await store.readManifest(id);
  const state = await store.readReference(id);
  const report = state.fidelity.report;
  const signoff = state.fidelity.signoff;
  if (!state.plan || !report || !signoff) {
    throw Object.assign(new Error('the reference candidate needs a passing comparison and owner signoff'), {
      statusCode: 409,
    });
  }
  const planHash = replicaPlanHash(state.plan);
  const candidateFilmHash = await hashFile(
    store.path(id, '.studio', 'candidates', candidate.id, 'film.html'),
  );
  const reportFile = store.path(id, 'reference', 'fidelity', 'latest.json');
  const reportHash = await hashFile(reportFile);
  const valid =
    report.status === 'pass' &&
    report.projectRevision === manifest.currentRevision &&
    report.planSha256 === planHash &&
    report.candidateId === candidate.id &&
    report.candidateFilmHash === candidateFilmHash &&
    candidate.referencePlanHash === planHash &&
    signoff.reportId === report.id &&
    signoff.reportHash === reportHash &&
    signoff.planSha256 === planHash &&
    signoff.candidateId === candidate.id &&
    signoff.candidateFilmHash === candidateFilmHash;
  if (!valid) {
    throw Object.assign(new Error('reference fidelity signoff is stale or does not bind this candidate'), {
      statusCode: 409,
    });
  }
}
