import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type CoverAspect = '16:9' | '3:4' | '9:16';
export type CoverTemplateId =
  | 'paper-editorial'
  | 'frame-ledger'
  | 'ink-verdict'
  | 'magazine-index'
  | 'yellow-method-card';

export type CoverBrief = {
  template: CoverTemplateId;
  aspect: CoverAspect;
  width?: number;
  height?: number;
  series: string;
  episode: string;
  author: string;
  eyebrow: string;
  main: string;
  period?: string;
  deck?: string;
  items?: string[];
  index?: string;
  image?: string;
  footerLeft?: string;
  footerRight?: string;
  accent?: string;
  evidence?: string;
  output?: string;
};

export type CoverLintMetrics = {
  aspect: CoverAspect;
  mainChars: number;
  mainLines: number;
  maxLineChars: number;
  deckChars: number;
  eyebrowChars: number;
  itemCount: number;
};

export type CoverLintResult = {
  ok: boolean;
  errors: string[];
  warnings: string[];
  metrics: CoverLintMetrics;
  manualReview: string[];
};

type LintRules = {
  hardRules: {
    maxMainLines: number;
    maxMainChars: Record<string, number>;
    maxMainCharsPerLine: Record<string, number>;
    maxDeckChars: number;
    maxEyebrowChars: number;
    maxItems: number;
    requireAuthorLock: boolean;
    requireEvidenceForNumbersOrAbsolutes: boolean;
  };
  bannedTokens: string[];
  protectedIdentities: string[];
  genericPhrases: string[];
  manualReview: string[];
};

const root = dirname(fileURLToPath(import.meta.url));
const rules = JSON.parse(readFileSync(join(root, 'cover-capability', 'lint-rules.json'), 'utf8')) as LintRules;
const templates = new Map<CoverTemplateId, string>();
const templateIds = new Set<CoverTemplateId>([
  'paper-editorial',
  'frame-ledger',
  'ink-verdict',
  'magazine-index',
  'yellow-method-card',
]);
const aspects = new Set<CoverAspect>(['16:9', '3:4', '9:16']);

const aliases: Record<string, CoverTemplateId> = {
  signal: 'paper-editorial',
  editorial: 'magazine-index',
  paper: 'paper-editorial',
  cinema: 'ink-verdict',
  'ai-hook': 'yellow-method-card',
  'ai-paper': 'magazine-index',
  'ai-contrast': 'ink-verdict',
  'ai-cinema': 'frame-ledger',
};

export const COVER_TEMPLATE_LABEL: Record<CoverTemplateId, string> = {
  'paper-editorial': '纸白证据卡',
  'frame-ledger': '真实帧账本',
  'ink-verdict': '暗场裁决',
  'magazine-index': '杂志索引',
  'yellow-method-card': '竖屏方法卡',
};

export const COVER_AUTHOR_LOCK = process.env.OPENSTUDIO_COVER_AUTHOR?.trim() || '让AI先试试';

export function normalizeCoverTemplate(value: string): CoverTemplateId {
  if (templateIds.has(value as CoverTemplateId)) return value as CoverTemplateId;
  return aliases[value] ?? 'paper-editorial';
}

export function defaultAccent(template: CoverTemplateId) {
  if (template === 'magazine-index') return '#2547D0';
  if (template === 'yellow-method-card') return '#D9A400';
  if (template === 'ink-verdict') return '#D55235';
  return '#C7442A';
}

export function templateForAspect(aspect: CoverAspect): CoverTemplateId {
  if (aspect === '9:16') return 'yellow-method-card';
  if (aspect === '3:4') return 'magazine-index';
  return 'paper-editorial';
}

function chars(value: unknown) {
  return Array.from(String(value ?? '').replace(/\s+/g, '')).length;
}

function visualWidth(value: unknown) {
  return Array.from(String(value ?? '')).reduce((sum, char) => {
    if (/\s/.test(char)) return sum + 0.35;
    if (/[\x00-\x7F]/.test(char)) return sum + 0.58;
    if (/[，。！？、；：,.!?;:]/.test(char)) return sum + 0.45;
    return sum + 1;
  }, 0);
}

function required(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalize(value: unknown) {
  return String(value ?? '').replace(/\s+/g, '');
}

function visibleCopy(brief: CoverBrief) {
  return [
    brief.eyebrow,
    brief.main,
    brief.deck,
    ...(Array.isArray(brief.items) ? brief.items : []),
    brief.footerLeft,
    brief.footerRight,
  ]
    .filter(Boolean)
    .join('\n');
}

function checkLines(value: string | undefined, name: string, errors: string[]) {
  const lines = String(value ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > rules.hardRules.maxMainLines) {
    errors.push(`${name}超过 ${rules.hardRules.maxMainLines} 行：当前 ${lines.length} 行`);
  }
  return lines;
}

export function checkCoverBrief(brief: CoverBrief): CoverLintResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const hard = rules.hardRules;

  for (const field of ['template', 'aspect', 'series', 'episode', 'author', 'eyebrow', 'main'] as const) {
    if (!required(brief[field])) errors.push(`缺少必填字段：${field}`);
  }
  if (!templateIds.has(brief.template)) errors.push(`template 不支持：${brief.template}`);
  if (!aspects.has(brief.aspect)) errors.push(`aspect 不支持：${brief.aspect}`);
  if (required(brief.accent) && !/^#[0-9A-Fa-f]{6}$/.test(brief.accent)) {
    errors.push('accent 必须是 #RRGGBB');
  }

  const mainLines = checkLines(brief.main, '主句', errors);
  for (const line of mainLines) {
    const maxLine = hard.maxMainCharsPerLine[brief.aspect] ?? 14;
    if (visualWidth(line) > maxLine + 0.001) {
      errors.push(`主句单行视觉宽度 ${visualWidth(line).toFixed(1)}，超过 ${brief.aspect} 单行上限 ${maxLine}：${line}`);
    }
  }

  const mainChars = chars(brief.main);
  const maxMain = hard.maxMainChars[brief.aspect] ?? 20;
  if (mainChars > maxMain) {
    errors.push(`主句 ${mainChars} 字，超过 ${brief.aspect} 上限 ${maxMain} 字`);
  }
  if (chars(brief.deck) > hard.maxDeckChars) errors.push(`deck 超过 ${hard.maxDeckChars} 字`);
  if (chars(brief.eyebrow) > hard.maxEyebrowChars) errors.push(`eyebrow 超过 ${hard.maxEyebrowChars} 字`);
  if (Array.isArray(brief.items) && brief.items.length > hard.maxItems) {
    errors.push(`items 超过 ${hard.maxItems} 条`);
  }
  if (hard.requireAuthorLock && !required(brief.author)) {
    errors.push('缺少作者短名 / 系列锁');
  }

  const identityFields = [brief.series, brief.author].filter(Boolean).join('\n');
  for (const identity of rules.protectedIdentities ?? []) {
    if (identityFields.toLowerCase().includes(identity.toLowerCase())) {
      errors.push(`系列锁/作者名不能复用他人识别：${identity}`);
    }
  }

  const joined = visibleCopy(brief);
  for (const token of rules.bannedTokens) {
    if (normalize(joined).toLowerCase().includes(normalize(token).toLowerCase())) {
      errors.push(`命中禁用词：${token}`);
    }
  }

  const claimPattern = /(\d|百分之|首个|首款|首次|唯一|最[好强全快新]|第一|冠军|破纪录|翻倍|[一二三四五六七八九十百千万亿]+倍|全网)/;
  const claimText = [brief.main, brief.deck, ...(Array.isArray(brief.items) ? brief.items : [])]
    .filter(Boolean)
    .join('\n');
  if (hard.requireEvidenceForNumbersOrAbsolutes && claimPattern.test(claimText)) {
    if (!required(brief.evidence)) {
      errors.push('封面文案包含数字/绝对化判断，但缺少 evidence 来源');
    } else if (/TODO|待填|未核实|占位|自动草稿|发布前核对/i.test(brief.evidence)) {
      warnings.push('evidence 仍是自动草稿/占位，发布前必须补齐真实来源');
    }
  }

  for (const token of rules.genericPhrases ?? []) {
    if (normalize(joined).includes(normalize(token))) {
      warnings.push(`命中空泛句式：${token}；换成只有这条片能负责的判断`);
    }
  }

  if (required(brief.main) && required(brief.deck) && normalize(brief.main) === normalize(brief.deck)) {
    errors.push('deck 不能逐字重复主句；它应补充证据、限制或方法承诺');
  }
  if (mainLines.length === 1 && mainChars > 16) warnings.push('单行主句较长，建议拆成两行或再压短');
  if (!/[？?。！!]$/.test(String(brief.main ?? '')) && !brief.period) {
    warnings.push('主句没有收束标点；确认这是有意的排印选择');
  }
  if (!brief.evidence) warnings.push('没有 evidence：确认主句不含数字、排名或绝对化断言');

  if (brief.template === 'magazine-index' && (!Array.isArray(brief.items) || brief.items.length < 2)) {
    warnings.push('magazine-index 建议至少 2 条目录，否则改用 paper-editorial');
  }
  if (brief.template === 'yellow-method-card' && (!Array.isArray(brief.items) || brief.items.length < 2)) {
    warnings.push('yellow-method-card 至少需要 2 条方法，否则改用 ink-verdict');
  }
  if (brief.template === 'yellow-method-card' && brief.aspect !== '9:16') {
    warnings.push('yellow-method-card 为竖屏方法卡设计，非 9:16 时请目检裁切');
  }
  if (brief.template === 'ink-verdict' && mainChars > (brief.aspect === '9:16' ? 14 : 20)) {
    warnings.push('ink-verdict 适合短裁决；主句过长时会失去一击感');
  }
  if (brief.template === 'frame-ledger' && !required(brief.image)) {
    warnings.push('frame-ledger 没有绑定真实帧/素材，将回退为纯排印版');
  }

  if (mainLines.length === 2) {
    const [left = 0, right = 0] = mainLines.map(visualWidth);
    if (left > 0 && right > 0 && Math.min(left, right) / Math.max(left, right) < 0.45) {
      warnings.push('两行主句长短差过大，缩略时会显得断气');
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    metrics: {
      aspect: brief.aspect,
      mainChars,
      mainLines: mainLines.length,
      maxLineChars: Math.max(0, ...mainLines.map(chars)),
      deckChars: chars(brief.deck),
      eyebrowChars: chars(brief.eyebrow),
      itemCount: Array.isArray(brief.items) ? brief.items.length : 0,
    },
    manualReview: rules.manualReview,
  };
}

function escapeHtml(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function multiline(value: unknown) {
  return escapeHtml(value).replace(/\n/g, '<br>');
}

function aspectClass(aspect: CoverAspect) {
  return aspect.replace(':', 'x');
}

function itemsHtml(items: string[] | undefined) {
  return (Array.isArray(items) ? items : [])
    .slice(0, 5)
    .map((item, index) => `<li><span>${String(index + 1).padStart(2, '0')}</span><b>${escapeHtml(item)}</b></li>`)
    .join('');
}

function loadTemplate(template: CoverTemplateId) {
  const cached = templates.get(template);
  if (cached) return cached;
  const source = readFileSync(join(root, 'cover-capability', 'templates', `${template}.html`), 'utf8');
  templates.set(template, source);
  return source;
}

export function renderCoverHtml(brief: CoverBrief) {
  const accent = brief.accent || defaultAccent(brief.template);
  const index = brief.index || (String(brief.episode ?? '').match(/\d+/) ?? ['01'])[0]!.padStart(2, '0');
  const replacements: Record<string, string> = {
    '{{ASPECT_CLASS}}': aspectClass(brief.aspect),
    '{{ACCENT}}': accent,
    '{{SERIES}}': escapeHtml(brief.series),
    '{{EPISODE}}': escapeHtml(brief.episode),
    '{{AUTHOR}}': escapeHtml(brief.author),
    '{{EYEBROW}}': escapeHtml(brief.eyebrow),
    '{{MAIN}}': multiline(brief.main),
    '{{TITLE}}': multiline(brief.main),
    '{{PERIOD}}': escapeHtml(brief.period ?? '。'),
    '{{DECK}}': escapeHtml(brief.deck ?? ''),
    '{{INDEX}}': escapeHtml(index),
    '{{ITEMS}}': itemsHtml(brief.items),
    '{{FOOTER_LEFT}}': escapeHtml(brief.footerLeft ?? `${brief.episode} · ${brief.aspect}`),
    '{{FOOTER_RIGHT}}': escapeHtml(brief.footerRight ?? ''),
    '{{IMAGE_URI}}': escapeHtml(brief.image ?? ''),
    '{{IMAGE_CLASS}}': brief.image ? 'has-image' : 'no-image',
  };
  let html = loadTemplate(brief.template);
  for (const [key, value] of Object.entries(replacements)) html = html.split(key).join(value);
  return html;
}
