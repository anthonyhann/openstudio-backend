import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alignScript,
  buildReferenceUnits,
  normalizeAsrText,
  timedCharsFromWhisperTokens,
} from '../src/asr-align.js';

test('ASR alignment keeps word-level timings and emits a deterministic VTT', () => {
  const tokens = timedCharsFromWhisperTokens([
    { text: '你好', start: 0, end: 0.4 },
    { text: '世界', start: 0.5, end: 1 },
  ]);
  const result = alignScript('你好，世界。', tokens, 1.2);
  assert.equal(result.cer, 0);
  assert.equal(result.coverage, 1);
  assert.equal(result.text, '你好，世界。');
  assert.match(result.vtt, /^WEBVTT/);
  assert.match(result.vtt, /00:00:00\.000 --> 00:00:01\.200/);
  assert.ok(result.units.every((unit) => unit.end >= unit.start));
});

test('ASR CER counts missing and inserted characters without pretending they passed', () => {
  const tokens = timedCharsFromWhisperTokens([
    { text: '你好世', start: 0, end: 0.6 },
    { text: '额外', start: 0.7, end: 1.1 },
  ]);
  const result = alignScript('你好世界', tokens, 1.2);
  assert.ok(result.cer > 0, String(result.cer));
  assert.ok(result.coverage > 0 && result.coverage < 1);
});

test('reference units preserve Chinese character boundaries and English words', () => {
  const chinese = buildReferenceUnits('你好，世界。');
  assert.deepEqual(
    chinese.units.map((unit) => unit.text),
    ['你', '好', '，', '世', '界', '。'],
  );
  const english = buildReferenceUnits('Hello world, 2026.');
  assert.deepEqual(
    english.units.map((unit) => unit.text),
    ['Hello', 'world,', '2026.'],
  );
  assert.equal(normalizeAsrText('Hello world, 2026.'), 'helloworld2026');
});
