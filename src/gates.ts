import type { GateId, GateRun, Signoff } from './contract.js';
import { coverHash } from './covers.js';
import { type ProjectStore } from './project-store.js';
import { capacityForLook, evaluateShotCapacity } from './capacity.js';
import { nativeShotSchema } from './native-shot.js';
import { exists, hashFile, now, sha256, uid } from './util.js';

type Check = { name: string; status: 'pass' | 'fail' | 'blocked' | 'not_run'; detail: string };

function summary(checks: Check[]): GateRun['status'] {
  if (checks.some((check) => check.status === 'fail')) return 'fail';
  if (checks.some((check) => check.status === 'blocked' || check.status === 'not_run')) return 'blocked';
  return 'pass';
}

function hasAudioTrack(timeline: Awaited<ReturnType<ProjectStore['readTimeline']>>) {
  return Boolean(timeline.voice?.src || timeline.music?.src || (timeline.sfx?.length ?? 0) > 0);
}

export async function runGate(store: ProjectStore, id: string, gate: GateId): Promise<GateRun> {
  const startedAt = now();
  const manifest = await store.readManifest(id);
  const timeline = await store.readTimeline(id);
  const script = await store.readScript(id);
  const checks: Check[] = [];
  const inputHashes = [manifest.currentRevision];
  const evidence: string[] = [];

  const pass = (name: string, ok: boolean, detail: string) =>
    checks.push({ name, status: ok ? 'pass' : 'fail', detail });
  const block = (name: string, detail: string) => checks.push({ name, status: 'blocked', detail });

  if (gate === 'G0') {
    const files = [
      'production.json',
      'script/script.md',
      'storyboard.json',
      'film.html',
      'brand/brand.json',
      'covers/variants.json',
    ];
    for (const file of files) pass(`file:${file}`, await exists(store.path(id, file)), file);
    pass('project-schema', manifest.schema === 'openstudio.project/1', manifest.schema);
    pass('timeline-schema', timeline.schema === 'openstudio.film/1', timeline.schema);
  }

  if (gate === 'G1') {
    const scriptHash = sha256(script);
    inputHashes.push(scriptHash);
    pass('script-present', script.length > 0, `${script.length} chars`);
    pass('script-frozen', manifest.frozen.scriptHash === scriptHash, manifest.frozen.scriptHash ?? 'not frozen');
    pass('title-present', manifest.title.trim().length > 0, manifest.title);
  }

  if (gate === 'G2') {
    const voice = await store.readVoice(id);
    const approved = voice.takes.find((take) => take.status === 'approved' && take.textHash === sha256(script));
    pass('approved-take', Boolean(approved), approved?.id ?? 'no approved take for the current script');
    if (approved) {
      pass('audio-exists', await exists(store.path(id, approved.audioPath)), approved.audioPath);
      pass('timeline-audio', timeline.voice?.src === approved.audioPath, timeline.voice?.src ?? 'none');
      pass('duration', approved.duration > 0, `${approved.duration.toFixed(3)}s`);
      pass(
        'lexicon-current',
        !approved.lexiconHash || approved.lexiconHash === voice.lexiconHash,
        approved.lexiconHash
          ? `${approved.lexiconHash.slice(0, 12)} / current ${voice.lexiconHash.slice(0, 12)}`
          : 'legacy take without lexicon hash',
      );
      pass(
        'asr-run',
        approved.asr?.status === 'pass',
        approved.asr?.status ?? 'ASR has not been run',
      );
      pass(
        'asr-cer',
        typeof approved.asrCer === 'number' && approved.asrCer <= 0.25,
        approved.asrCer === null ? 'CER unavailable' : String(approved.asrCer),
      );
      pass(
        'asr-coverage',
        typeof approved.asr?.coverage === 'number' && approved.asr.coverage >= 0.5,
        approved.asr?.coverage === undefined
          ? 'coverage unavailable'
          : String(approved.asr.coverage),
      );
      pass(
        'word-timings',
        Boolean(approved.wordTimingsPath) &&
          approved.timingSource !== 'manual' &&
          (await exists(store.path(id, approved.wordTimingsPath))),
        approved.wordTimingsPath || 'no timing file',
      );
      inputHashes.push(approved.audioSha);
    } else {
      block('audio', 'synthesize or import an approved voice take');
    }
  }

  if (gate === 'G3') {
    const customFilm = Boolean(timeline.custom);
    let last = 0;
    let noOverlap = true;
    let maxShot = 0;
    for (const shot of timeline.shots) {
      if (Math.abs(shot.t0 - last) > 0.002) noOverlap = false;
      last = shot.t1;
      maxShot = Math.max(maxShot, shot.t1 - shot.t0);
      pass(`copy:${shot.id}`, !/TODO|占位|Lorem/i.test(`${shot.kicker}${shot.title}${shot.body}`), shot.title);
      if (!customFilm) {
        const hasNativeShot = Boolean(shot.visual && shot.visual.nativeShot !== undefined);
        const nativeShot = nativeShotSchema.safeParse(shot.visual?.nativeShot);
        if (hasNativeShot) {
          pass(
            `native-shot:${shot.id}`,
            nativeShot.success,
            nativeShot.success
              ? `${nativeShot.data.layers.length} deterministic layers`
              : nativeShot.error.issues.map((issue) => issue.message).join('；'),
          );
        } else {
          const capacity = evaluateShotCapacity(shot, capacityForLook(shot.look));
          const errors = capacity.issues
            .filter((issue) => issue.severity === 'error')
            .map((issue) => issue.message);
          pass(
            `capacity:${shot.id}`,
            capacity.status !== 'overflow',
            errors.length ? errors.join('；') : capacity.status,
          );
        }
      }
    }
    pass('timeline-contiguous', noOverlap, 'no gaps or overlaps');
    pass('duration', Math.abs(last - timeline.duration) < 0.002, `${timeline.duration}s`);
    pass('max-shot', maxShot <= (customFilm ? 15.01 : 8.01), `${maxShot.toFixed(3)}s`);
    pass(
      'shot-count',
      timeline.shots.length > 0 && timeline.shots.length <= (customFilm ? 150 : 20),
      String(timeline.shots.length),
    );
    pass('caption-script', timeline.shots.every((shot) => script.includes(shot.caption.slice(0, 8))), 'captions derive from the script');
  }

  if (gate === 'G4') {
    const previews = await store.readPreviews(id);
    pass('stills', previews.files.length >= 3, `${previews.files.length} stills`);
    if (previews.review) {
      const currentHashes = await Promise.all(
        previews.files.map((file) => hashFile(store.path(id, file))),
      );
      const sameHashes =
        previews.review.stillHashes.length === currentHashes.length &&
        previews.review.stillHashes.every((hash, index) => hash === currentHashes[index]);
      pass('review-revision', previews.review.revision === manifest.currentRevision, previews.review.revision);
      pass('review-hashes', sameHashes, `${previews.review.stillHashes.length} reviewed stills`);
      pass('human-review', previews.review.actorId === 'owner', previews.review.actorId);
      inputHashes.push(...previews.review.stillHashes);
    } else {
      block('human-review', 'open and inspect the stills, then record the owner preview review');
    }
    evidence.push(...previews.files);
  }

  if (gate === 'G5') {
    const render = await store.readRender(id);
    if (!render) block('render', 'no render job');
    else {
      pass('render-completed', render.status === 'completed', render.status);
      pass('render-revision', render.revision === manifest.currentRevision, `${render.revision} vs ${manifest.currentRevision}`);
      pass('render-file', Boolean(render.output) && (await exists(store.path(id, render.output))), render.output);
      pass('render-checks', render.checks.every((check) => check.status === 'pass'), render.checks.map((check) => `${check.name}:${check.status}`).join(', '));
      if (render.outputHash) inputHashes.push(render.outputHash);
    }
  }

  if (gate === 'G6') {
    const render = await store.readRender(id);
    if (!render) block('render', 'no render job');
    else {
      pass('decoded', render.status === 'completed' && render.checks.every((check) => check.status === 'pass'), 'render completed');
      pass('duration', Math.abs(render.duration - timeline.duration) < 0.12, `${render.duration}s`);
      pass('dimensions', render.width === timeline.width && render.height === timeline.height, `${render.width}x${render.height}`);
      pass(
        'audio-presence',
        hasAudioTrack(timeline) === render.hasAudio,
        `expected ${hasAudioTrack(timeline)}`,
      );
      if (render.outputHash) inputHashes.push(render.outputHash);
      evidence.push(render.output);
    }
  }

  if (gate === 'G7') {
    const covers = await store.readCovers(id);
    const render = await store.readRender(id);
    const selection = covers.selection;
    pass('selection', Boolean(selection), selection ? selection.main : 'no cover selected');
    if (selection && render) {
      const main = covers.variants.find((variant) => variant.id === selection.main);
      pass('main-exists', Boolean(main), selection.main);
      pass('bound-revision', selection.boundRevision === manifest.currentRevision, selection.boundRevision);
      pass('bound-render', selection.boundRenderHash === render.outputHash, selection.boundRenderHash);
      pass('bound-cover-hash', selection.boundCoverHash === coverHash(selection, covers.variants), selection.boundCoverHash);
      pass('checks', Boolean(main?.checks?.passed), JSON.stringify(main?.checks ?? {}));
      pass('file', Boolean(main) && (await exists(store.path(id, main!.file))), main?.file ?? '');
      inputHashes.push(selection.boundCoverHash);
      if (main) evidence.push(main.file);
    } else {
      block('cover', 'generate and select a cover after final render');
    }
  }

  if (gate === 'G8') {
    const signoffs = await store.readSignoffs(id);
    const render = await store.readRender(id);
    const covers = await store.readCovers(id);
    const selection = covers.selection;
    const cover = selection ? coverHash(selection, covers.variants) : '';
    const signoff = signoffs.find(
      (item) =>
        item.boundRevision === manifest.currentRevision &&
        Boolean(render?.outputHash) &&
        item.boundHashes.includes(render!.outputHash) &&
        (!cover || item.boundHashes.includes(cover)),
    );
    pass('owner-signoff', Boolean(signoff), signoff?.id ?? 'no current owner signoff');
    if (!render) block('render', 'no final render');
    if (!selection) block('cover', 'no cover selected');
    if (signoff) evidence.push('.studio/signoffs.json');
  }

  const endedAt = now();
  const result: GateRun = {
    id: uid(),
    gate,
    revision: manifest.currentRevision,
    status: summary(checks),
    checks,
    toolVersion: 'openstudio-backend/0.1.0',
    inputHashes,
    evidence,
    startedAt,
    endedAt,
  };
  await store.saveGate(id, result);
  return result;
}

export async function recordOwnerSignoff(
  store: ProjectStore,
  id: string,
  input: { gateRunId: string; statement: string; actorId?: string },
): Promise<Signoff> {
  const manifest = await store.readManifest(id);
  const render = await store.readRender(id);
  const covers = await store.readCovers(id);
  const gates = await store.readGates(id);
  const previews = await store.readPreviews(id);
  if (!render?.outputHash) throw Object.assign(new Error('render before signing'), { statusCode: 409 });
  if (!covers.selection) throw Object.assign(new Error('select a cover before signing'), { statusCode: 409 });
  const coverDigest = coverHash(covers.selection, covers.variants);
  const previewHashes = await Promise.all(previews.files.map((file) => hashFile(store.path(id, file))));
  const requiredHashes: Partial<Record<GateId, string[]>> = {
    G4: previewHashes,
    G5: [render.outputHash],
    G6: [render.outputHash],
    G7: [coverDigest],
  };
  for (const gate of ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7'] as GateId[]) {
    const latest = [...gates].reverse().find((run) => run.gate === gate);
    const hashes = requiredHashes[gate] ?? [];
    if (
      !latest ||
      latest.revision !== manifest.currentRevision ||
      latest.status !== 'pass' ||
      hashes.some((hash) => !latest.inputHashes.includes(hash))
    ) {
      throw Object.assign(
        new Error(`${gate} must pass for the current revision before owner signoff`),
        { statusCode: 409 },
      );
    }
  }
  const signoff: Signoff = {
    id: uid(),
    gateRunId: input.gateRunId,
    actorId: input.actorId ?? 'owner',
    role: 'owner',
    statement: input.statement,
    boundRevision: manifest.currentRevision,
    boundHashes: [render.outputHash, coverDigest],
    at: now(),
  };
  await store.recordSignoff(id, signoff);
  return signoff;
}

export async function runAllGates(store: ProjectStore, id: string) {
  const all: GateRun[] = [];
  for (const gate of ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8'] as GateId[]) {
    all.push(await runGate(store, id, gate));
  }
  return all;
}
