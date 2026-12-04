import {
  pronunciationLexiconSchema,
  type PronunciationLexicon,
  type PronunciationReplacement,
} from './contract.js';
import { sha256 } from './util.js';

export const EMPTY_PRONUNCIATION_LEXICON: PronunciationLexicon = {
  schema: 'openstudio.pronunciation/1',
  entries: [],
};

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function normalizePronunciationLexicon(value: unknown): PronunciationLexicon {
  const parsed = pronunciationLexiconSchema.parse(value);
  const seen = new Set<string>();
  for (const entry of parsed.entries) {
    if (!entry.enabled) continue;
    if (seen.has(entry.from)) {
      throw Object.assign(new Error(`duplicate pronunciation entry: ${entry.from}`), {
        statusCode: 400,
      });
    }
    seen.add(entry.from);
  }
  return parsed;
}

export function pronunciationSpeechEntries(lexicon: PronunciationLexicon) {
  return lexicon.entries
    .filter((entry) => entry.enabled)
    .map((entry) => ({ from: entry.from, to: entry.to }))
    .sort((a, b) => b.from.length - a.from.length || a.from.localeCompare(b.from));
}

export function pronunciationSpeechHash(lexicon: PronunciationLexicon) {
  return sha256(JSON.stringify(pronunciationSpeechEntries(lexicon)));
}

export function applyPronunciationLexicon(
  text: string,
  lexicon: PronunciationLexicon,
): { text: string; replacements: PronunciationReplacement[] } {
  const entries = pronunciationSpeechEntries(lexicon);
  if (!entries.length || !text) return { text, replacements: [] };
  const replacements = new Map<string, PronunciationReplacement>();
  const pattern = new RegExp(
    entries.map((entry) => escapeRegExp(entry.from)).join('|'),
    'gu',
  );
  const spoken = text.replace(pattern, (matched) => {
    const entry = entries.find((candidate) => candidate.from === matched);
    if (!entry) return matched;
    const previous = replacements.get(entry.from);
    replacements.set(entry.from, {
      from: entry.from,
      to: entry.to,
      count: (previous?.count ?? 0) + 1,
    });
    return entry.to;
  });
  return { text: spoken, replacements: [...replacements.values()] };
}
