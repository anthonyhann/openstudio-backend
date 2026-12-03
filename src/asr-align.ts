import { diffChars } from 'diff';

export type TimedAsrChar = {
  char: string;
  start: number;
  end: number;
};

export type AlignedUnit = {
  text: string;
  start: number;
  end: number;
};

export type AlignmentResult = {
  cer: number;
  coverage: number;
  units: AlignedUnit[];
  vtt: string;
  text: string;
};

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{L}\p{N}]/u;
const CJK_PUNCTUATION = /[，。！？；：、,.!?;:]/u;

export function normalizedChars(value: string) {
  return Array.from(value.normalize('NFKC').toLowerCase()).filter((char) => WORD.test(char));
}

export function normalizeAsrText(value: string) {
  return normalizedChars(value).join('');
}

type ReferenceUnit = {
  text: string;
  normIndexes: number[];
};

export function buildReferenceUnits(reference: string) {
  const normChars: string[] = [];
  const units: ReferenceUnit[] = [];
  let current: ReferenceUnit | null = null;
  const flush = () => {
    if (current && current.text) units.push(current);
    current = null;
  };
  for (const char of Array.from(reference)) {
    if (/\s/u.test(char)) {
      flush();
      continue;
    }
    const normalized = normalizedChars(char);
    if (!normalized.length) {
      if (current) {
        current.text += char;
        flush();
      } else {
        units.push({ text: char, normIndexes: [] });
      }
      continue;
    }
    if (CJK.test(char)) {
      flush();
      const unit: ReferenceUnit = { text: char, normIndexes: [] };
      for (const value of normalized) {
        unit.normIndexes.push(normChars.length);
        normChars.push(value);
      }
      units.push(unit);
      continue;
    }
    if (!current) current = { text: '', normIndexes: [] };
    current.text += char;
    for (const value of normalized) {
      current.normIndexes.push(normChars.length);
      normChars.push(value);
    }
  }
  flush();
  return { normChars, units };
}

export function timedCharsFromWhisperTokens(
  tokens: Array<{ text: string; start: number; end: number }>,
): TimedAsrChar[] {
  const chars: TimedAsrChar[] = [];
  for (const token of tokens) {
    const normalized = normalizedChars(token.text);
    if (!normalized.length) continue;
    const start = Math.max(0, token.start);
    const end = Math.max(start + 0.02, token.end);
    const span = (end - start) / normalized.length;
    normalized.forEach((char, index) => {
      chars.push({
        char,
        start: start + span * index,
        end: start + span * (index + 1),
      });
    });
  }
  return chars;
}

function joinUnits(units: AlignedUnit[]) {
  let text = '';
  for (const unit of units) {
    if (!unit.text) continue;
    if (
      text &&
      /[A-Za-z0-9]$/u.test(text) &&
      /^[A-Za-z0-9]/u.test(unit.text)
    ) {
      text += ' ';
    }
    text += unit.text;
  }
  return text;
}

function vttTimestamp(seconds: number) {
  const value = Math.max(0, seconds);
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const secs = Math.floor(value % 60);
  const ms = Math.round((value - Math.floor(value)) * 1000);
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function buildVtt(units: AlignedUnit[]) {
  const cues: AlignedUnit[][] = [];
  let current: AlignedUnit[] = [];
  let chars = 0;
  const flush = () => {
    if (current.length) cues.push(current);
    current = [];
    chars = 0;
  };
  for (const unit of units) {
    current.push(unit);
    chars += normalizedChars(unit.text).length;
    const span = unit.end - current[0]!.start;
    const sentenceEnd = /[。！？!?；;]/u.test(unit.text);
    const clauseEnd = /[，,、：:]/u.test(unit.text);
    if (
      chars >= 18 ||
      span >= 3.2 ||
      (sentenceEnd && chars >= 6) ||
      (clauseEnd && chars >= 12)
    ) {
      flush();
    }
  }
  flush();
  return (
    'WEBVTT\n\n' +
    cues
      .map((cue, index) => {
        const start = cue[0]!.start;
        const end = Math.max(start + 0.05, cue.at(-1)!.end);
        return `${index + 1}\n${vttTimestamp(start)} --> ${vttTimestamp(end)}\n${joinUnits(cue)}\n`;
      })
      .join('\n')
  );
}

function fillAndClampTimes(
  reference: string[],
  matched: Array<TimedAsrChar | null>,
  duration: number,
) {
  const safeDuration = Math.max(0.05, duration);
  const unit = safeDuration / Math.max(1, reference.length);
  let lastEnd = 0;
  for (let index = 0; index < reference.length; index++) {
    let timed = matched[index];
    if (!timed) {
      let nextStart: number | null = null;
      for (let cursor = index + 1; cursor < matched.length; cursor++) {
        const candidate = matched[cursor];
        if (candidate) {
          nextStart = candidate.start;
          break;
        }
      }
      const start = Math.min(safeDuration, Math.max(lastEnd, index * unit));
      const fallbackEnd = nextStart ?? Math.min(safeDuration, start + unit);
      const end = Math.max(start + 0.02, Math.min(safeDuration, fallbackEnd));
      timed = { char: reference[index]!, start, end };
    }
    const start = Math.max(0, Math.min(safeDuration, timed.start));
    const end = Math.max(start + 0.02, Math.min(safeDuration, timed.end));
    matched[index] = { ...timed, char: reference[index]!, start, end };
    lastEnd = end;
  }
  return matched as TimedAsrChar[];
}

export function alignScript(
  reference: string,
  asrChars: TimedAsrChar[],
  duration: number,
): AlignmentResult {
  const { normChars, units } = buildReferenceUnits(reference);
  const referenceText = normChars.join('');
  const asrText = asrChars.map((item) => item.char).join('');
  const matched: Array<TimedAsrChar | null> = new Array(normChars.length).fill(null);
  let referenceIndex = 0;
  let asrIndex = 0;
  let inserted = 0;
  let removed = 0;
  let exact = 0;
  for (const part of diffChars(referenceText, asrText)) {
    const length = Array.from(part.value).length;
    if (part.added) {
      inserted += length;
      asrIndex += length;
      continue;
    }
    if (part.removed) {
      removed += length;
      referenceIndex += length;
      continue;
    }
    for (let offset = 0; offset < length; offset++) {
      matched[referenceIndex + offset] = asrChars[asrIndex + offset] ?? null;
      exact++;
    }
    referenceIndex += length;
    asrIndex += length;
  }
  const timed = fillAndClampTimes(normChars, matched, duration);
  const alignedUnits: AlignedUnit[] = units.map((unit) => {
    const values = unit.normIndexes
      .map((index) => timed[index])
      .filter((value): value is TimedAsrChar => Boolean(value));
    if (!values.length) return { text: unit.text, start: 0, end: 0 };
    return {
      text: unit.text,
      start: Math.min(...values.map((value) => value.start)),
      end: Math.max(...values.map((value) => value.end)),
    };
  });
  let previousEnd = 0;
  for (let index = 0; index < alignedUnits.length; index++) {
    const unit = alignedUnits[index]!;
    if (unit.end <= unit.start) {
      const next = alignedUnits.slice(index + 1).find((item) => item.end > item.start);
      unit.start = Math.min(previousEnd, Math.max(0, (next?.start ?? duration) - 0.02));
      unit.end = Math.max(unit.start + 0.02, next?.start ?? duration);
    }
    unit.start = Math.max(previousEnd, Math.min(duration, unit.start));
    unit.end = Math.max(unit.start + 0.02, Math.min(duration, unit.end));
    previousEnd = unit.end;
  }
  const denominator = Math.max(1, normChars.length);
  return {
    cer: Math.round(((inserted + removed) / denominator) * 1_000_000) / 1_000_000,
    coverage: Math.round((exact / denominator) * 1_000_000) / 1_000_000,
    units: alignedUnits,
    vtt: buildVtt(alignedUnits),
    text: joinUnits(alignedUnits),
  };
}

export function mockAlignedTranscript(reference: string, duration: number): TimedAsrChar[] {
  const chars = normalizedChars(reference);
  if (!chars.length) return [];
  const step = Math.max(0.02, duration / chars.length);
  return chars.map((char, index) => ({
    char,
    start: index * step,
    end: Math.min(duration, (index + 1) * step),
  }));
}

export function isCjkPunctuation(value: string) {
  return CJK_PUNCTUATION.test(value);
}
