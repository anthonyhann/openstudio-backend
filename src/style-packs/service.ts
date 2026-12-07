import type { FilmAspect, TimelineStylePack } from '../contract.js';
import { now } from '../util.js';
import { loadStyleCatalog } from './catalog.js';
import type { StylePack, StylePackRecommendation, StoryboardTemplate } from './contract.js';

export type StylePackListQuery = {
  q?: string;
  family?: string;
  source?: string;
  tier?: string;
  nativeLook?: string;
  limit?: number;
};

const STOPWORDS = new Set([
  '视频',
  '一个',
  '这个',
  '那个',
  '我们',
  '你们',
  '他们',
  '可以',
  '如果',
  '因为',
  '所以',
  '但是',
  '然后',
  '就是',
  '不是',
  '如何',
  '怎么',
  '什么',
  '为什',
  '起来',
  '进行',
  '通过',
  '需要',
  '没有',
  '已经',
  '以及',
  '这些',
  '那些',
  '自己',
  '这样',
  '一种',
  '一条',
  '一期',
  '内容',
  '用户',
]);

const FAMILY_BOOST: Record<string, string[]> = {
  东方: ['历史', '文化', '诗词', '古风', '东方'],
  暗场概念: ['科技', '数学', '物理', '原理', '抽象', '模型', 'AI'],
  明亮流行: ['生活', '轻知识', '综艺', 'vlog', '萌宠', '情绪'],
  印刷与纸: ['出版', '杂志', '编辑', '文化', '观点', '设计'],
  图解与设计: ['教程', '流程', '方法', '数据', '结构', '设计', '步骤'],
  剪辑与纪实: ['新闻', '调查', '纪实', '证据', '社会', '历史'],
  电影感: ['叙事', '历史', '品牌', '情绪', '片头', '故事'],
  游戏: ['游戏', '闯关', '教程', '像素', '关卡'],
  扁平与图形: ['产品', 'SaaS', '企业', '科普', '解释'],
  线条与极简: ['品牌', '建筑', '金融', '极简', '高端'],
  空间与图解: ['架构', '科技', '流程', '空间', '产品'],
  材质与产品: ['产品', '硬件', '消费品', '品牌', '质感'],
  手绘与逐帧: ['手绘', '故事', '情绪', '动画', '手作'],
  拼贴与印刷: ['拼贴', '文化', '音乐', '潮流', '杂志'],
  流体与形变: ['音乐', '转场', '抽象', '品牌', '流体'],
  几何与版式: ['设计', '几何', '版式', '品牌', '音乐'],
  复古与媒介: ['复古', '音乐', '游戏', '潮流', 'VHS'],
  光与材质: ['AI', '科技', '产品发布', 'SaaS', '未来'],
  字幕与综艺: ['vlog', '综艺', '萌宠', '访谈', '字幕'],
  知识与图解: ['科普', '财经', '拆解', '知识', '企业'],
  游戏与像素: ['游戏', '像素', '复古', '教程'],
  界面与科幻: ['科技', '军事', '航天', 'AI', '赛博'],
  知识短片世界观: ['知识', '讲解', '机制', '故事', '科普'],
};

function tokenize(value: string) {
  const lower = value.toLowerCase().replace(/\s+/gu, '');
  const latin = lower.match(/[a-z0-9][a-z0-9+._-]{1,}/g) ?? [];
  const cjk = lower
    .replace(/[^\p{Script=Han}]+/gu, ' ')
    .split(/\s+/u)
    .flatMap((part) => {
      const tokens: string[] = [];
      for (let index = 0; index < part.length - 1; index += 1) {
        const token = part.slice(index, index + 2);
        if (!STOPWORDS.has(token)) tokens.push(token);
      }
      return tokens;
    });
  return [...new Set([...latin, ...cjk])];
}

function termHits(text: string, terms: string[]) {
  const lower = text.toLowerCase();
  return terms.filter((term) => lower.includes(term.toLowerCase()));
}

function searchText(pack: StylePack) {
  return [
    pack.name,
    pack.nameEn,
    pack.family,
    pack.summary,
    pack.signature,
    ...pack.subjects,
    ...pack.keywords,
    ...pack.bestFor,
    ...pack.typography,
    ...pack.motion,
    ...pack.camera,
  ].join(' ');
}

function normalizedScore(value: number) {
  return Math.max(0, Math.min(99, Math.round(value)));
}

function scorePack(pack: StylePack, tokens: string[], query: string) {
  if (!tokens.length && !query.trim()) {
    const base = pack.tier === 'core' ? 62 : pack.tier === 'enhanced' ? 54 : 48;
    return {
      score: base,
      reasons: [
        pack.tier === 'core' ? '基础档：全代码可复现' : pack.tier === 'enhanced' ? '增强档：需要额外素材' : '参考档：可注入生成上下文',
        ...pack.bestFor.slice(0, 2).map((term) => `适合 ${term}`),
      ],
      matchedSubjects: pack.subjects.slice(0, 3),
    };
  }
  const haystack = searchText(pack);
  const lowerHaystack = haystack.toLowerCase();
  const hits = tokens.filter((token) => lowerHaystack.includes(token));
  const nameHaystack = `${pack.name} ${pack.nameEn}`.toLowerCase();
  const nameHits = tokens.filter((token) => nameHaystack.includes(token));
  const familyHits = termHits(query, FAMILY_BOOST[pack.family] ?? []);
  const bestForHits = termHits(query, pack.bestFor);
  const avoidHits = termHits(query, pack.avoid);
  const exactTerms = [...new Set([pack.name, ...pack.bestFor, ...pack.subjects])].filter(
    (term) => term.length >= 2 && query.toLowerCase().includes(term.toLowerCase()),
  );
  const nameHit = query.trim() && (pack.name.includes(query.trim()) || pack.nameEn.toLowerCase().includes(query.trim().toLowerCase()));
  const score =
    24 +
    Math.min(36, hits.length * 4.5) +
    nameHits.length * 8 +
    familyHits.length * 7 +
    bestForHits.length * 9 +
    (nameHit ? 14 : 0) -
    avoidHits.length * 12;
  const reasons: string[] = [];
  if (nameHit) reasons.push(`风格名直接命中：${pack.name}`);
  else if (exactTerms.length) reasons.push(`风格名 / 题材命中：${exactTerms.slice(0, 3).join(' / ')}`);
  else if (nameHits.length) reasons.push(`风格名命中：${nameHits.slice(0, 3).join(' / ')}`);
  if (familyHits.length) reasons.push(`题材接近：${familyHits.slice(0, 3).join(' / ')}`);
  if (bestForHits.length) reasons.push(`适合：${bestForHits.slice(0, 3).join(' / ')}`);
  if (!reasons.length && hits.length) reasons.push(`视觉语汇命中：${hits.slice(0, 4).join(' / ')}`);
  if (!reasons.length) reasons.push(pack.summary.slice(0, 56));
  if (avoidHits.length) reasons.push(`注意冲突：${avoidHits.slice(0, 2).join(' / ')}`);
  return {
    score: normalizedScore(score),
    reasons,
    matchedSubjects: [...new Set([...familyHits, ...bestForHits])].slice(0, 4),
  };
}

function scoreTemplate(template: StoryboardTemplate, tokens: string[], query: string) {
  const text = [
    template.name,
    template.nameEn,
    template.summary,
    ...template.bestFor,
    ...template.rules,
    ...template.beats.flatMap((beat) => [beat.label, beat.action, beat.visual]),
  ].join(' ');
  const lower = text.toLowerCase();
  const hits = tokens.filter((token) => lower.includes(token));
  const bestForHits = termHits(query, template.bestFor);
  return 18 + Math.min(52, hits.length * 4) + bestForHits.length * 14 + (query.includes(template.name) ? 30 : 0);
}

function chooseTemplate(templates: StoryboardTemplate[], tokens: string[], query: string) {
  if (!templates.length) return null;
  if (!tokens.length && !query.trim()) {
    return templates.find((template) => template.id === 'vk:A') ?? templates[0] ?? null;
  }
  const ranked = templates
    .map((template) => ({ template, score: scoreTemplate(template, tokens, query) }))
    .sort((a, b) => b.score - a.score || a.template.id.localeCompare(b.template.id));
  return ranked[0]?.template ?? null;
}

function normalizeLimit(value: number | undefined, fallback = 6, max = 24) {
  return Math.max(1, Math.min(max, Math.round(Number(value) || fallback)));
}

export async function listStylePacks(query: StylePackListQuery = {}) {
  const catalog = await loadStyleCatalog();
  const search = query.q?.trim().toLowerCase() ?? '';
  const tokens = tokenize(search);
  let packs = catalog.packs;
  if (query.family) packs = packs.filter((pack) => pack.family === query.family);
  if (query.source) packs = packs.filter((pack) => pack.source.project === query.source);
  if (query.tier) packs = packs.filter((pack) => pack.tier === query.tier);
  if (query.nativeLook) packs = packs.filter((pack) => pack.nativeLook === query.nativeLook);
  if (search) {
    packs = packs.filter((pack) => {
      const text = searchText(pack).toLowerCase();
      return text.includes(search) || tokens.some((token) => text.includes(token));
    });
  }
  const limit = normalizeLimit(query.limit, 100, 100);
  return {
    schema: 'openstudio.style-pack-list/1' as const,
    generatedAt: now(),
    total: packs.length,
    families: [...new Set(catalog.packs.map((pack) => pack.family))].sort((a, b) => a.localeCompare(b)),
    packs: packs.slice(0, limit),
  };
}

export async function getStylePack(id: string) {
  const catalog = await loadStyleCatalog();
  const pack = catalog.byId.get(id);
  if (!pack) throw Object.assign(new Error('style pack not found'), { statusCode: 404 });
  return pack;
}

export async function listStoryboardTemplates() {
  const catalog = await loadStyleCatalog();
  return {
    schema: 'openstudio.storyboard-template-list/1' as const,
    generatedAt: now(),
    templates: catalog.templates,
  };
}

export async function getStoryboardTemplate(id: string) {
  const catalog = await loadStyleCatalog();
  const template = catalog.templatesById.get(id);
  if (!template) throw Object.assign(new Error('storyboard template not found'), { statusCode: 404 });
  return template;
}

export async function recommendStylePacks(input: {
  text?: string;
  aspect?: FilmAspect;
  limit?: number;
  templateId?: string;
}): Promise<StylePackRecommendation> {
  const catalog = await loadStyleCatalog();
  const query = (input.text ?? '').slice(0, 8000);
  const tokens = tokenize(query);
  const aspect = input.aspect ?? '9:16';
  const limit = normalizeLimit(input.limit, 6);
  const ranked = catalog.packs
    .map((pack) => ({ pack, ...scorePack(pack, tokens, query) }))
    .sort((a, b) => b.score - a.score || a.pack.id.localeCompare(b.pack.id))
    .slice(0, limit)
    .map((item) => ({
      pack: item.pack,
      score: item.score,
      reasons: item.reasons,
      matchedSubjects: item.matchedSubjects,
    }));
  const template = input.templateId
    ? catalog.templatesById.get(input.templateId) ?? null
    : chooseTemplate(catalog.templates, tokens, query);
  return {
    schema: 'openstudio.style-recommendation/1',
    query,
    aspect,
    generatedAt: now(),
    storyboardTemplate: template,
    recommendations: ranked,
  };
}

export async function stylePackForTimeline(id: string): Promise<TimelineStylePack> {
  const pack = await getStylePack(id);
  return {
    schema: 'openstudio.timeline-style-pack/1',
    id: pack.id,
    name: pack.name,
    family: pack.family,
    accent: pack.accent,
    nativeLook: pack.nativeLook,
    sourceProject: pack.source.project,
    sourcePath: pack.source.path,
    license: pack.source.license,
    appliedAt: now(),
  };
}

export function compactStylePackForAgent(pack: StylePack) {
  return {
    id: pack.id,
    name: pack.name,
    nameEn: pack.nameEn,
    family: pack.family,
    tier: pack.tier,
    summary: pack.summary,
    preferredLook: pack.nativeLook,
    accent: pack.accent,
    palette: pack.palette,
    typography: pack.typography,
    motionGrammar: pack.motion,
    cameraGrammar: pack.camera,
    signature: pack.signature,
    bestFor: pack.bestFor,
    avoid: pack.avoid,
    qualityChecks: pack.qualityChecks,
    source: {
      project: pack.source.project,
      license: pack.source.license,
      attribution: pack.source.attribution,
    },
    engine: pack.engine,
  };
}
