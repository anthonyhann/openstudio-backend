import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkCoverBrief,
  renderCoverHtml,
  type CoverBrief,
} from '../src/cover-capability.js';

const base: CoverBrief = {
  template: 'paper-editorial',
  aspect: '16:9',
  series: 'AI 信息差',
  episode: 'E01',
  author: '让AI先试试',
  eyebrow: 'AI 到底是个啥',
  main: '读完整座图书馆，\n却只会接话',
  period: '。',
  deck: '大模型不是查答案，是在猜下一个字。',
  evidence: 'E01 正片 5:39',
};

test('cover lint accepts a two-line judgment with Chinese quantity words', () => {
  const result = checkCoverBrief(base);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.metrics.mainLines, 2);
});

test('cover lint blocks numeric and absolute claims without evidence', () => {
  const result = checkCoverBrief({
    ...base,
    main: '7 天，\n重写我的 App',
    evidence: undefined,
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /缺少 evidence/);
});

test('cover lint blocks another creator identity and banned hooks', () => {
  const identity = checkCoverBrief({ ...base, author: '藏师傅' });
  assert.equal(identity.ok, false);
  assert.match(identity.errors.join('\n'), /不能复用他人识别/);

  const banned = checkCoverBrief({ ...base, main: '全网最全的 AI 课' });
  assert.equal(banned.ok, false);
  assert.match(banned.errors.join('\n'), /禁用词/);
});

test('cover renderer fills the selected skeleton and keeps safe/title hooks', () => {
  const html = renderCoverHtml(base);
  assert.match(html, /data-cover-safe/);
  assert.match(html, /data-cover-title/);
  assert.match(html, /读完整座图书馆/);
  assert.match(html, /让AI先试试/);
  assert.doesNotMatch(html, /\{\{(MAIN|AUTHOR|ACCENT)\}\}/);
});

test('frame-ledger switches to image mode while preserving a text fallback', () => {
  const html = renderCoverHtml({ ...base, template: 'frame-ledger', image: 'frame.jpg' });
  assert.match(html, /class="aspect-16x9 has-image"/);
  assert.match(html, /src="frame.jpg"/);
  assert.match(html, /REAL FRAME \/ ARTIFACT/);
});
