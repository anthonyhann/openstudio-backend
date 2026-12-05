import type { Candidate, Shot } from './contract.js';
import type { ProjectStore } from './project-store.js';
import {
  autoNativeShotForShot,
  nativeShotSchema,
  type NativeShotSpec,
} from './native-shot.js';

export async function applyNativeShot(
  store: ProjectStore,
  id: string,
  input: {
    baseRevision: string;
    shotId: string;
    spec: unknown;
    actor: { kind: 'human' | 'agent'; id: string };
  },
) {
  const manifest = await store.readManifest(id);
  if (manifest.currentRevision !== input.baseRevision) {
    throw Object.assign(new Error('revision conflict'), {
      statusCode: 409,
      currentRevision: manifest.currentRevision,
    });
  }
  const timeline = await store.readTimeline(id);
  if (timeline.custom) {
    throw Object.assign(new Error('native shot code is not available for custom film projects'), {
      statusCode: 409,
    });
  }
  const shot = timeline.shots.find((item) => item.id === input.shotId);
  if (!shot) throw Object.assign(new Error('shot not found'), { statusCode: 404 });
  if (manifest.locks.shots.includes(shot.id)) {
    throw Object.assign(new Error(`shot ${shot.id} is locked; unlock it before replacing its native code`), {
      statusCode: 409,
    });
  }
  let spec: NativeShotSpec;
  try {
    spec = nativeShotSchema.parse(input.spec);
  } catch (error) {
    throw Object.assign(
      new Error(
        `native shot spec is invalid: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
      { statusCode: 400 },
    );
  }
  const nextTimeline = {
    ...timeline,
    shots: timeline.shots.map((item) =>
      item.id === shot.id
        ? {
            ...item,
            visual: {
              ...(item.visual ?? {}),
              nativeShot: spec,
            },
          }
        : item,
    ),
  };
  const candidate: Candidate = await store.createCandidate(id, {
    baseRevision: input.baseRevision,
    timeline: nextTimeline,
    shotIds: [shot.id],
    origin: input.actor.kind === 'agent' ? 'agent' : 'manual',
  });
  store.emitEvent(id, 'template.updated', {
    action: 'native-shot',
    shotId: shot.id,
    candidateId: candidate.id,
    layers: spec.layers.length,
  });
  return {
    spec,
    candidate,
    snapshot: await store.snapshot(id),
  };
}

export async function autoNativeShot(
  store: ProjectStore,
  id: string,
  input: {
    baseRevision: string;
    shotId: string;
    actor: { kind: 'human' | 'agent'; id: string };
  },
) {
  const timeline = await store.readTimeline(id);
  const shot = timeline.shots.find((item) => item.id === input.shotId);
  if (!shot) throw Object.assign(new Error('shot not found'), { statusCode: 404 });
  return applyNativeShot(store, id, {
    ...input,
    spec: autoNativeShotForShot(shot as Shot),
  });
}
