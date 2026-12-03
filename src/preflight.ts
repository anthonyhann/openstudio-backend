import type { GateId, Platform } from './contract.js';
import { PLATFORM_PRESETS } from './content.js';
import { coverHash } from './covers.js';
import { type ProjectStore } from './project-store.js';
import { now, sha256 } from './util.js';

const GATE_IDS: GateId[] = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8'];
const PLATFORMS: Platform[] = ['douyin', 'bilibili', 'channels', 'xiaohongshu', 'x', 'youtube'];
const COVER_ORDER: Platform[] = ['bilibili', 'youtube', 'douyin', 'xiaohongshu', 'channels', 'x'];

function titleHash(title: string) {
  return sha256(`title\0${title}`);
}

export async function buildPreflight(store: ProjectStore, id: string) {
  const [manifest, script, timeline, render, covers, signoffs, gates, previews, content] =
    await Promise.all([
      store.readManifest(id),
      store.readScript(id),
      store.readTimeline(id),
      store.readRender(id),
      store.readCovers(id),
      store.readSignoffs(id),
      store.readGates(id),
      store.readPreviews(id),
      store.readContent(id),
    ]);

  const latestByGate = new Map(gates.map((gate) => [gate.gate, gate]));
  const gateStatus = Object.fromEntries(
    GATE_IDS.map((gate) => [gate, latestByGate.get(gate)?.status ?? 'not_run']),
  ) as Record<GateId, string>;
  const currentRevision = manifest.currentRevision;
  const currentRender = render?.revision === currentRevision ? render : null;
  const validCovers = covers.variants.filter(
    (variant) =>
      variant.checks?.passed &&
      variant.projectRevision === currentRevision &&
      variant.renderHash === currentRender?.outputHash,
  );
  const recommendedByPlatform = Object.fromEntries(
    COVER_ORDER.map((platform) => [platform, validCovers.find((variant) => variant.platform === platform)?.id])
      .filter((entry): entry is [Platform, string] => Boolean(entry[1])),
  ) as Partial<Record<Platform, string>>;
  const recommendedMain =
    validCovers.find((variant) => variant.platform === 'bilibili')?.id ??
    validCovers[0]?.id ??
    null;
  const selection = covers.selection;
  const selectedCoverHash = selection && render ? coverHash(selection, covers.variants) : null;
  const currentSignoff = signoffs.find(
    (signoff) =>
      signoff.boundRevision === currentRevision &&
      Boolean(render?.outputHash) &&
      signoff.boundHashes.includes(render!.outputHash) &&
      Boolean(selectedCoverHash) &&
      signoff.boundHashes.includes(selectedCoverHash!),
  );
  const prediction = content.prediction;
  const scriptHash = sha256(script);
  const currentTitleHash = titleHash(manifest.title);
  const predictionCurrent = Boolean(
    prediction &&
      currentRender?.outputHash &&
      prediction.scriptHash === scriptHash &&
      prediction.videoHash === currentRender.outputHash &&
      prediction.coverHash === selectedCoverHash &&
      prediction.titleHash === currentTitleHash,
  );

  const blockers: Array<{ code: string; gate?: GateId; owner: boolean; detail: string }> = [];
  for (const gate of GATE_IDS) {
    if (gateStatus[gate] === 'pass') continue;
    const owner = ['G1', 'G2', 'G4', 'G7', 'G8'].includes(gate);
    blockers.push({
      code: `gate:${gate}`,
      gate,
      owner,
      detail:
        gate === 'G1'
          ? 'Freeze the script from the Script stage.'
          : gate === 'G2'
          ? 'G2 requires an approved voice take; ASR evidence alone is not approval.'
          : gate === 'G4'
            ? 'Review the generated stills and record the owner preview review.'
          : gate === 'G7'
            ? 'Select the main cover and platform variants after reviewing the candidates.'
            : gate === 'G8'
              ? 'The owner must sign the current render and selected cover.'
              : `Run and pass ${gate}.`,
    });
  }
  if (!currentRender?.outputHash) {
    blockers.push({ code: 'render:missing', owner: false, detail: 'No completed render for the current revision.' });
  }
  if (!selection) {
    blockers.push({ code: 'cover:unselected', owner: true, detail: 'No cover selection is bound to the current render.' });
  }
  if (selection && !currentSignoff) {
    blockers.push({ code: 'signoff:missing', owner: true, detail: 'No owner signoff binds this render and cover.' });
  }
  if (!predictionCurrent) {
    blockers.push({
      code: 'prediction:missing-or-stale',
      owner: true,
      detail: prediction ? 'The blind prediction is stale for the current cut/cover.' : 'No blind prediction is locked.',
    });
  }

  const aspect = render ? `${render.width}:${render.height}` : '';
  const titleLength = Array.from(manifest.title).length;
  const platformMatrix = PLATFORMS.map((platform) => {
    const preset = PLATFORM_PRESETS[platform];
    const issues: Array<{ code: string; severity: 'warning' | 'info'; detail: string }> = [];
    if (platform === 'youtube') {
      if (timeline.duration > preset.maxSeconds) {
        issues.push({
          code: 'shorts-duration',
          severity: 'info',
          detail: `Shorts preset is ${preset.maxSeconds}s; a regular 16:9 YouTube upload can exceed it.`,
        });
      }
    } else if (timeline.duration > preset.maxSeconds) {
      issues.push({
        code: 'duration',
        severity: 'warning',
        detail: `${timeline.duration.toFixed(1)}s exceeds the preset ${preset.maxSeconds}s; verify account entitlement or export a platform cut.`,
      });
    }
    if (titleLength > preset.titleLimit) {
      issues.push({
        code: 'title-length',
        severity: 'warning',
        detail: `${titleLength} chars > ${preset.titleLimit}; package metadata will truncate the title.`,
      });
    }
    if (['douyin', 'channels', 'xiaohongshu'].includes(platform) && render && render.width > render.height) {
      issues.push({
        code: 'aspect',
        severity: 'warning',
        detail: `Current render is ${aspect}; this platform preset expects ${preset.aspect}. A vertical re-layout is required unless the account accepts horizontal uploads.`,
      });
    }
    if (!selectedCoverHash) {
      issues.push({
        code: 'cover-owner-selection',
        severity: 'warning',
        detail: 'Cover is recommended but not selected by the owner.',
      });
    }
    return {
      platform,
      status: !render ? 'blocked' : issues.some((issue) => issue.severity === 'warning') ? 'warning' : 'ready',
      cover: selection?.byPlatform[platform] ?? selection?.main ?? recommendedByPlatform[platform] ?? recommendedMain,
      issues,
      preset,
    };
  });

  const readyForPackage = Boolean(
    currentRender?.outputHash &&
      selection &&
      currentSignoff &&
      predictionCurrent &&
      GATE_IDS.every((gate) => gateStatus[gate] === 'pass'),
  );
  return {
    schema: 'openstudio.preflight/1',
    projectId: id,
    revision: currentRevision,
    generatedAt: now(),
    readyForPackage,
    blockers,
    gates: gateStatus,
    ownerActions: blockers.filter((blocker) => blocker.owner),
    render: render
      ? {
          status: render.status,
          outputHash: render.outputHash,
          width: render.width,
          height: render.height,
          fps: render.fps,
          duration: render.duration,
          checks: render.checks,
        }
      : null,
    previews: { count: previews.files.length, reviewed: Boolean(previews.review) },
    voice: {
      approved: await store.readVoice(id).then((voice) =>
        voice.takes.some((take) => take.status === 'approved' && take.textHash === sha256(script)),
      ),
    },
    cover: {
      selected: selection,
      selectedHash: selectedCoverHash,
      recommendedMain,
      recommendedByPlatform,
    },
    signoff: currentSignoff ?? null,
    prediction: {
      present: Boolean(prediction),
      current: predictionCurrent,
      id: prediction?.id ?? null,
    },
    platformMatrix,
  };
}
