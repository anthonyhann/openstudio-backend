import { promises as fs } from 'node:fs';
import type { Candidate, Shot, Timeline } from '../contract.js';
import { FILM_SCHEMA } from '../contract.js';
import { normalizeScript } from '../film.js';
import type { ProjectStore } from '../project-store.js';
import { clockSeconds, now, readJsonOrNull, sha256, writeJson } from '../util.js';
import {
  replicaPlanSchema,
  type PlannedMotion,
  type ReferenceAnalysis,
  type ReferenceShot,
  type ReplicaPlan,
  type ReplicaPlanShot,
} from './contract.js';
import { toShotMotion } from './motion.js';

type Look = Shot['look'];
type Layout = Shot['layout'];

const LOOKS: Look[] = ['signal', 'editorial', 'paper', 'terminal'];
const FALLBACK_ACCENT: Record<Look, string> = {
  signal: '#ff7a45',
  editorial: '#ffb34d',
  paper: '#d8562a',
  terminal: '#5eead4',
};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function replicaPlanHash(plan: ReplicaPlan) {
  const { candidateId: _candidateId, createdAt: _createdAt, ...stable } = plan;
  return sha256(canonicalJson(stable));
}

function visibleLength(value: string) {
  return value.replace(/\s+/g, '').length;
}

function trimUnits(value: string) {
  return value
    .replace(/\r\n/g, '\n')
    .split(/\n+/)
    .flatMap((paragraph) => paragraph.match(/[^。！？!?；;]+[。！？!?；;]?/gu) ?? [paragraph])
    .map((unit) => unit.trim())
    .filter(Boolean);
}

function splitLongest(units: string[]) {
  let index = -1;
  let longest = 0;
  for (const [at, unit] of units.entries()) {
    if (unit.length > longest) {
      longest = unit.length;
      index = at;
    }
  }
  if (index < 0 || longest < 2) return false;
  const unit = units[index]!;
  const middle = Math.floor(unit.length / 2);
  let at = middle;
  for (let offset = 1; offset < Math.min(18, middle); offset++) {
    const before = middle - offset;
    const after = middle + offset;
    if (before > 0 && /[，,：:、\s]/u.test(unit[before] ?? '')) {
      at = before + 1;
      break;
    }
    if (after < unit.length && /[，,：:、\s]/u.test(unit[after] ?? '')) {
      at = after + 1;
      break;
    }
  }
  const left = unit.slice(0, at).trim();
  const right = unit.slice(at).trim();
  if (!left || !right) return false;
  units.splice(index, 1, left, right);
  return true;
}

function scriptUnits(script: string, desired: number) {
  const units = trimUnits(script);
  while (units.length < desired) {
    if (!splitLongest(units)) break;
  }
  return units;
}

function joinUnits(units: string[]) {
  let text = '';
  for (const unit of units) {
    if (text && /[A-Za-z0-9]$/.test(text) && /^[A-Za-z0-9]/.test(unit)) text += ' ';
    text += unit;
  }
  return text.trim();
}

function referenceGroups(shots: ReferenceShot[], targetCount: number) {
  if (targetCount >= shots.length) return shots.map((shot) => [shot]);
  const total = shots.reduce((sum, shot) => sum + shot.duration, 0);
  const groups: ReferenceShot[][] = [];
  let start = 0;
  for (let index = 0; index < targetCount; index++) {
    const remaining = targetCount - index;
    if (index === targetCount - 1) {
      groups.push(shots.slice(start));
      break;
    }
    const targetEnd = total * ((index + 1) / targetCount);
    let end = start + 1;
    while (
      end < shots.length - (remaining - 1) &&
      (shots[end - 1]?.t1 ?? 0) < targetEnd
    ) {
      end++;
    }
    groups.push(shots.slice(start, end));
    start = end;
  }
  return groups;
}

function scriptGroups(units: string[], targetDurations: number[], totalDuration: number) {
  const totalChars = units.reduce((sum, unit) => sum + Math.max(1, visibleLength(unit)), 0);
  const groups: string[] = [];
  let start = 0;
  for (let index = 0; index < targetDurations.length; index++) {
    const remaining = targetDurations.length - index;
    if (index === targetDurations.length - 1) {
      groups.push(joinUnits(units.slice(start)));
      break;
    }
    const target = totalChars * (targetDurations[index]! / totalDuration);
    let end = start;
    let chars = 0;
    while (end < units.length - (remaining - 1)) {
      chars += Math.max(1, visibleLength(units[end]!));
      end++;
      if (chars >= target || end === start + 1) break;
    }
    groups.push(joinUnits(units.slice(start, end)));
    start = end;
  }
  return groups;
}

function rgb(hex: string) {
  const value = hex.replace('#', '');
  return {
    r: Number.parseInt(value.slice(0, 2), 16) / 255,
    g: Number.parseInt(value.slice(2, 4), 16) / 255,
    b: Number.parseInt(value.slice(4, 6), 16) / 255,
  };
}

function hsl(hex: string) {
  const { r, g, b } = rgb(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta > 0.0001) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const l = (max + min) / 2;
  const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));
  return { h, s: Math.min(1, s), l };
}

function visualFeatures(shot: ReferenceShot) {
  const middle = shot.frames[1] ?? shot.frames[0]!;
  let warmth = 0;
  let coolness = 0;
  let teal = 0;
  let saturation = 0;
  let bestAccent = '';
  let bestAccentScore = -1;
  for (const color of middle.palette) {
    const colorHsl = hsl(color.hex);
    const weight = Math.max(0, color.ratio);
    const warm = colorHsl.h < 65 || colorHsl.h > 330;
    const cool = colorHsl.h >= 120 && colorHsl.h <= 270;
    if (warm) warmth += weight;
    if (cool) coolness += weight;
    if (colorHsl.h >= 95 && colorHsl.h <= 190 && colorHsl.s > 0.18) teal += weight;
    saturation += colorHsl.s * weight;
    const accentScore = colorHsl.s * Math.sqrt(weight);
    if (
      accentScore > bestAccentScore &&
      colorHsl.l > 0.2 &&
      colorHsl.l < 0.82 &&
      colorHsl.s > 0.35 &&
      color.ratio < 0.8
    ) {
      bestAccentScore = accentScore;
      bestAccent = color.hex;
    }
  }
  const luma = middle.meanLuma;
  const darkness = 1 - luma;
  const scores: Array<{ look: Look; score: number }> = [
    {
      look: 'signal',
      score: Math.max(0, Math.min(1, 0.28 + darkness * 0.36 + (1 - warmth) * 0.12 + saturation * 0.12)),
    },
    {
      look: 'editorial',
      score: Math.max(0, Math.min(1, 0.18 + warmth * 0.5 + darkness * 0.12 + saturation * 0.08)),
    },
    {
      look: 'paper',
      score: Math.max(0, Math.min(1, 0.12 + luma * 0.78 + (1 - saturation) * 0.14)),
    },
    {
      look: 'terminal',
      score: Math.max(0, Math.min(1, 0.16 + coolness * 0.34 + teal * 0.24 + darkness * 0.24)),
    },
  ];
  scores.sort((a, b) => b.score - a.score);
  return {
    scores,
    look: scores[0]!.look,
    accent: bestAccent || FALLBACK_ACCENT[scores[0]!.look],
    warmth,
    coolness,
    luma,
    saturation,
    middle,
  };
}

function layoutFor(shot: ReferenceShot): Layout {
  const layout = shot.layout;
  const middle = shot.frames[1] ?? shot.frames[0]!;
  if (
    layout.textBlockCount >= 3 ||
    (layout.topBand > 0.015 && layout.middleBand > 0.015 && layout.bottomBand > 0.015)
  ) {
    return 'list';
  }
  if (layout.bottomBand > layout.topBand && layout.bottomBand >= layout.middleBand && middle.faces.length > 0) {
    return 'evidence';
  }
  if (layout.headlineCount > 0) return 'statement';
  if (layout.textBlockCount <= 2 && layout.textDensity < 0.03) return 'quote';
  return 'statement';
}

function copyFor(text: string, projectTitle: string) {
  const sentenceMatch = /^.*?[。！？!?](?:["'”’）)]*)?/u.exec(text);
  const sentence = (sentenceMatch?.[0] ?? text).trim();
  const title = sentence.length <= 30 ? sentence : sentence.slice(0, 30).trim();
  const body = text.startsWith(sentence)
    ? text.slice(sentence.length).trim()
    : text.slice(title.length).trim();
  return { title: title || projectTitle.slice(0, 30), body };
}

function confidenceFor(shot: ReferenceShot, capacityOverflow: boolean, grouped: boolean) {
  let confidence = 0.55;
  if (shot.cutConfidence >= 0.8) confidence += 0.1;
  if (shot.text.length) confidence += 0.08;
  if (!capacityOverflow) confidence += 0.1;
  if (!grouped) confidence += 0.05;
  if (shot.frames[1]?.textRegions.length) confidence += 0.04;
  return Math.max(0.35, Math.min(0.98, confidence));
}

export async function planReferenceReplica(
  store: ProjectStore,
  id: string,
  options: { baseRevision?: string; createCandidate?: boolean; force?: boolean } = {},
) {
  const manifest = await store.readManifest(id);
  if (options.baseRevision && options.baseRevision !== manifest.currentRevision) {
    throw Object.assign(new Error('revision conflict'), {
      statusCode: 409,
      currentRevision: manifest.currentRevision,
    });
  }
  const state = await store.readReference(id);
  if (!state.source || !state.analysis) {
    throw Object.assign(new Error('analyze a reference video before building a replica plan'), { statusCode: 409 });
  }
  if (state.analysis.sourceSha256 !== state.source.sha256) {
    throw Object.assign(new Error('reference analysis is stale for the current source'), { statusCode: 409 });
  }
  if (!options.force && state.plan?.candidateId && state.plan.projectRevision === manifest.currentRevision) {
    const existing = (await store.readCandidates(id)).find(
      (candidate) => candidate.id === state.plan!.candidateId && candidate.status === 'ready',
    );
    if (existing) {
      return {
        plan: state.plan,
        candidate: existing,
        snapshot: await store.snapshot(id),
      };
    }
  }
  const priorCandidateId = state.plan?.candidateId;
  const script = normalizeScript(await store.readScript(id));
  if (!script) throw Object.assign(new Error('write a final script before building a replica plan'), { statusCode: 409 });

  const chars = visibleLength(script);
  const desired = Math.max(
    1,
    Math.min(20, state.analysis.shots.length, Math.max(1, Math.floor(chars / 4))),
  );
  const units = scriptUnits(script, desired);
  if (!units.length) throw new Error('the script has no usable segments');
  const targetCount = Math.min(desired, units.length);
  const referenceShotGroups = referenceGroups(state.analysis.shots, targetCount);
  const targetDurations = referenceShotGroups.map((group) =>
    clockSeconds(group.reduce((sum, shot) => sum + shot.duration, 0)),
  );
  const totalDuration = clockSeconds(targetDurations.reduce((sum, value) => sum + value, 0));
  const scriptTextGroups = scriptGroups(units, targetDurations, totalDuration);
  const warnings: string[] = [];
  if (referenceShotGroups.length < state.analysis.shots.length) {
    warnings.push(
      `final script supports ${referenceShotGroups.length} target shots; ${state.analysis.shots.length} reference shots were grouped into ${referenceShotGroups.length} beats`,
    );
  }

  const shots: Shot[] = [];
  const planned: ReplicaPlanShot[] = [];
  let cursor = 0;
  for (const [index, group] of referenceShotGroups.entries()) {
    const representative = [...group].sort((a, b) => b.duration - a.duration)[0]!;
    const text = scriptTextGroups[index]?.trim() || '';
    const duration = targetDurations[index]!;
    const targetT0 = clockSeconds(cursor);
    const targetT1 = clockSeconds(cursor + duration);
    cursor = targetT1;
    const features = visualFeatures(representative);
    const layout = layoutFor(representative);
    const copy = copyFor(text, manifest.title);
    const estimatedSeconds = visibleLength(text) / 5.5;
    const overflow = estimatedSeconds > duration * 1.12;
    if (overflow) {
      warnings.push(
        `target shot ${index + 1} is allocated ${duration.toFixed(2)}s but reads like ${estimatedSeconds.toFixed(2)}s`,
      );
    }
    const reasons = [
      `reference luminance ${features.luma.toFixed(2)}`,
      `warm palette ${(features.warmth * 100).toFixed(0)}% · cool ${(features.coolness * 100).toFixed(0)}%`,
      `${representative.layout.textBlockCount} text block${representative.layout.textBlockCount === 1 ? '' : 's'} · ${representative.layout.alignment}`,
    ];
    const motionForShot = toShotMotion(representative.motion);
    const plannedMotion: PlannedMotion = {
      ...motionForShot,
      sourcePreset: representative.motion.preset,
      confidence: representative.motion.confidence,
      reasons: [
        `motion ${representative.motion.preset} · ${representative.motion.direction} · energy ${representative.motion.energy.toFixed(3)}`,
        `transition ${representative.motion.transitionIn} → ${representative.motion.transitionOut}`,
      ],
    };
    if (
      representative.motion.transitionIn === 'dissolve' ||
      representative.motion.transitionOut === 'dissolve'
    ) {
      warnings.push(
        `target shot ${index + 1} uses a deterministic fade for a reference dissolve; true cross-dissolve is not yet rendered`,
      );
    }
    if (representative.motion.confidence < 0.45) {
      warnings.push(
        `target shot ${index + 1} motion confidence is ${representative.motion.confidence.toFixed(2)}; inspect the source beat manually`,
      );
    }
    const confidence = confidenceFor(representative, overflow, group.length > 1);
    const idForShot = `s${index + 1}`;
    const shot: Shot = {
      id: idForShot,
      t0: targetT0,
      t1: targetT1,
      kicker: `${String(index + 1).padStart(2, '0')} / REPLICA`,
      title: copy.title,
      body: copy.body,
      caption: text,
      accent: features.accent,
      layout,
      look: features.look,
      motion: motionForShot,
      reference: {
        referenceShotIds: group.map((item) => item.id),
        sourceT0: clockSeconds(group[0]!.t0),
        sourceT1: clockSeconds(group[group.length - 1]!.t1),
        matchConfidence: confidence,
      },
    };
    shots.push(shot);
    planned.push({
      targetShotId: idForShot,
      referenceShotIds: shot.reference!.referenceShotIds,
      source: {
        t0: shot.reference!.sourceT0,
        t1: shot.reference!.sourceT1,
        duration: clockSeconds(shot.reference!.sourceT1 - shot.reference!.sourceT0),
      },
      target: {
        t0: targetT0,
        t1: targetT1,
        duration,
      },
      script: {
        text,
        title: copy.title,
        body: copy.body,
        caption: text,
        charCount: visibleLength(text),
      },
      visual: {
        look: features.look,
        layout,
        accent: features.accent,
        lookScores: features.scores.map((entry) => ({
          look: entry.look,
          score: Math.max(0, Math.min(1, Number(entry.score.toFixed(3)))),
        })),
        alignment: representative.layout.alignment,
        textDensity: representative.layout.textDensity,
        faceCount: representative.layout.faceCount,
        reasons,
        motion: plannedMotion,
      },
      capacity: {
        chars: visibleLength(text),
        charsPerSecond: Number((visibleLength(text) / duration).toFixed(3)),
        estimatedSeconds: Number(estimatedSeconds.toFixed(3)),
        overflow,
      },
      confidence,
    });
  }

  warnings.push(
    'native motion match is preset-level; bespoke easing curves and true optical-flow recreation remain outside this build',
  );
  const timeline: Timeline = {
    schema: FILM_SCHEMA,
    width: manifest.format.width,
    height: manifest.format.height,
    fps: manifest.format.fps,
    duration: clockSeconds(cursor),
    title: manifest.title,
    shots,
    overrides: {},
    sfx: [],
  };
  const plan: ReplicaPlan = {
    schema: 'openstudio.replica-plan/1',
    sourceSha256: state.source.sha256,
    projectRevision: manifest.currentRevision,
    createdAt: now(),
    timingMode: 'reference',
    targetDuration: totalDuration,
    warnings,
    shots: planned,
  };
  const planSha256 = replicaPlanHash(plan);
  await fs.rm(store.path(id, 'reference', 'fidelity'), { recursive: true, force: true });
  await writeJson(store.path(id, 'reference', 'replica-plan.json'), plan);
  let candidate: Candidate | undefined;
  if (options.createCandidate !== false) {
    candidate = await store.createCandidate(id, {
      baseRevision: manifest.currentRevision,
      script,
      timeline,
      shotIds: shots.map((shot) => shot.id),
      origin: 'reference',
      referencePlanHash: planSha256,
    });
    plan.candidateId = candidate.id;
    await writeJson(store.path(id, 'reference', 'replica-plan.json'), plan);
  }
  if (options.force && priorCandidateId && priorCandidateId !== candidate?.id) {
    const prior = (await store.readCandidates(id)).find((item) => item.id === priorCandidateId);
    if (prior?.status === 'ready') await store.rejectCandidate(id, priorCandidateId);
  }
  store.emitEvent(id, 'reference.updated', {
    sourceSha256: plan.sourceSha256,
    action: 'planned',
    shots: plan.shots.length,
    candidateId: candidate?.id ?? null,
  });
  const parsed = replicaPlanSchema.parse(plan);
  return {
    plan: parsed,
    candidate: candidate ?? null,
    snapshot: await store.snapshot(id),
  };
}

export async function readReplicaPlan(store: ProjectStore, id: string) {
  const value = await readJsonOrNull<unknown>(store.path(id, 'reference', 'replica-plan.json'));
  return value ? replicaPlanSchema.parse(value) : null;
}
