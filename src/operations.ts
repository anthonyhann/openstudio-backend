import type { Shot, Timeline } from './contract.js';
import { type ProjectStore } from './project-store.js';
import { sha256 } from './util.js';

export type OperationActor = { kind: 'human' | 'agent'; id: string };

export type StudioOperation =
  | {
      op: 'shot.update';
      target: string;
      before?: Partial<Shot>;
      after: Partial<Shot>;
    }
  | {
      op: 'title.update';
      target?: 'project';
      before?: string;
      after: string;
    }
  | {
      op: 'script.replace';
      target?: 'script';
      beforeHash?: string;
      after: string;
    }
  | {
      op: 'brand.patch';
      target?: 'brand';
      before?: Record<string, unknown>;
      after: Record<string, unknown>;
    };

export type OperationRequest = {
  projectId: string;
  baseRevision: string;
  scope: 'direct' | 'candidate';
  actor: OperationActor;
  intent: string;
  ops: StudioOperation[];
};

const SHOT_EDITABLE = new Set<keyof Shot>([
  'kicker',
  'title',
  'body',
  'caption',
  'accent',
  'layout',
  'look',
]);

function sameValue(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function conflict(target: string, field: string, expected: unknown, actual: unknown) {
  return { target, field, expected, actual };
}

export async function applyOperations(store: ProjectStore, request: OperationRequest) {
  const manifest = await store.readManifest(request.projectId);
  if (request.scope !== 'direct') {
    throw Object.assign(
      new Error('structural operations must be created as candidate shots and accepted atomically'),
      { statusCode: 400 },
    );
  }

  let timeline: Timeline = await store.readTimeline(request.projectId);
  const currentScript = await store.readScript(request.projectId);
  let title = manifest.title;
  const brand = await store.readBrand(request.projectId);
  const conflicts: Array<ReturnType<typeof conflict>> = [];
  const changedTargets: string[] = [];

  for (const operation of request.ops) {
    if (operation.op === 'shot.update') {
      const shotId = operation.target.replace(/^shot:/, '');
      const current = timeline.shots.find((shot) => shot.id === shotId);
      if (!current) {
        throw Object.assign(new Error(`shot ${shotId} not found`), { statusCode: 404 });
      }
      for (const [field, expected] of Object.entries(operation.before ?? {})) {
        if (!sameValue(current[field as keyof Shot], expected)) {
          conflicts.push(conflict(`shot:${shotId}`, field, expected, current[field as keyof Shot]));
        }
      }
      for (const [field, value] of Object.entries(operation.after)) {
        if (!SHOT_EDITABLE.has(field as keyof Shot)) {
          throw Object.assign(
            new Error(`shot.${field} is structural or protected; create a candidate instead`),
            { statusCode: 400 },
          );
        }
        if (value !== undefined) {
          (current as unknown as Record<string, unknown>)[field] = value;
        }
      }
      changedTargets.push(`shot:${shotId}`);
      continue;
    }

    if (operation.op === 'title.update') {
      if (operation.before !== undefined && operation.before !== title) {
        conflicts.push(conflict('project', 'title', operation.before, title));
      }
      title = operation.after.trim().slice(0, 120) || title;
      changedTargets.push('project:title');
      continue;
    }

    if (operation.op === 'script.replace') {
      const currentHash = sha256(currentScript);
      if (operation.beforeHash && operation.beforeHash !== currentHash) {
        conflicts.push(conflict('script', 'hash', operation.beforeHash, currentHash));
      }
      changedTargets.push('script');
      continue;
    }

    if (operation.op === 'brand.patch') {
      for (const [field, expected] of Object.entries(operation.before ?? {})) {
        if (!sameValue(brand[field], expected)) {
          conflicts.push(conflict('brand', field, expected, brand[field]));
        }
      }
      changedTargets.push('brand');
    }
  }

  if (conflicts.length) {
    throw Object.assign(new Error('operation conflict'), { statusCode: 409, conflicts });
  }

  let nextScript = currentScript;
  let nextTimeline = timeline;
  const mutation: {
    title?: string;
    script?: string;
    timeline?: Timeline;
    brand?: Record<string, unknown>;
  } = {};

  for (const operation of request.ops) {
    if (operation.op === 'script.replace') {
      nextScript = operation.after;
      mutation.script = operation.after;
      continue;
    }
    if (operation.op === 'brand.patch') {
      mutation.brand = { ...brand, ...operation.after };
      continue;
    }
  }

  const hasShotUpdates = request.ops.some((operation) => operation.op === 'shot.update');
  if (hasShotUpdates) {
    const scriptOperation = request.ops.find((operation) => operation.op === 'script.replace');
    if (!scriptOperation) mutation.timeline = timeline;
  }
  if (title !== manifest.title) mutation.title = title;

  const result = await store.mutate(request.projectId, {
    baseRevision: manifest.currentRevision,
    actor: request.actor,
    intent: request.intent || `apply ${request.ops.length} operation(s)`,
    mutation,
  });
  store.emitEvent(request.projectId, 'agent.activity', {
    actor: request.actor,
    intent: request.intent,
    targets: changedTargets,
    baseRevision: request.baseRevision,
    revision: result.manifest.currentRevision,
  });
  return {
    snapshot: result,
    applied: changedTargets,
    baseRevision: request.baseRevision,
    revision: result.manifest.currentRevision,
  };
}
