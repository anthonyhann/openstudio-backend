import type { ReplicaPlan } from './contract.js';
import { sha256 } from '../util.js';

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
