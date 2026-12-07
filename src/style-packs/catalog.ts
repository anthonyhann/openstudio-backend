import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  stylePackSchema,
  storyboardTemplateSchema,
  type StylePack,
  type StoryboardTemplate,
} from './contract.js';

const sourceSchema = z.object({
  project: z.enum(['vibe-knowledge', 'vibe-knowledge-film', 'mg-styles-15', 'openstudio']),
  repository: z.string().min(1),
  path: z.string().min(1),
  license: z.enum(['MIT', 'Apache-2.0', 'internal']),
  attribution: z.string().min(1),
  assetBoundary: z.string().min(1),
});

const seedPackSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  nameEn: z.string().default(''),
  family: z.string().min(1),
  tier: z.enum(['core', 'enhanced', 'reference']),
  summary: z.string().min(1),
  source: z.string().min(1),
  path: z.string().min(1),
  palette: z.array(z.string()).default([]),
  accent: z.string().regex(/^#[0-9a-f]{6}$/i),
  typography: z.array(z.string()).default([]),
  motion: z.array(z.string()).default([]),
  camera: z.array(z.string()).default([]),
  signature: z.string().default(''),
  bestFor: z.array(z.string()).default([]),
  avoid: z.array(z.string()).default([]),
  nativeLook: z.enum(['signal', 'editorial', 'paper', 'terminal']),
});

const seedSchema = z.object({
  schema: z.literal('openstudio.style-pack-seed/1'),
  sources: z.record(z.string(), sourceSchema),
  engines: z.record(
    z.string(),
    z.object({
      kind: z.enum(['native-look', 'external-canvas', 'metadata']),
      runtime: z.enum(['window.film.frame', 'window.renderAt', 'window.seek']).optional(),
      executable: z.boolean(),
      importable: z.boolean(),
      note: z.string().min(1),
    }),
  ),
  quality: z.record(z.string(), z.array(z.string())),
  packs: z.array(seedPackSchema),
  storyboardTemplates: z.array(
    z.object({
      schema: z.literal('openstudio.storyboard-template/1'),
      id: z.string().min(1),
      name: z.string().min(1),
      nameEn: z.string().default(''),
      summary: z.string().min(1),
      duration: z.object({ min: z.number().positive(), max: z.number().positive() }),
      bestFor: z.array(z.string()).default([]),
      beats: z.array(
        z.object({
          id: z.string().min(1),
          label: z.string().min(1),
          action: z.string().min(1),
          visual: z.string().min(1),
          proof: z.string().default(''),
          seconds: z.number().positive().optional(),
        }),
      ),
      rules: z.array(z.string()).default([]),
      bestStyleIds: z.array(z.string()).default([]),
      source: z.string().min(1),
      path: z.string().min(1),
    }),
  ),
});

type Catalog = {
  packs: StylePack[];
  templates: StoryboardTemplate[];
  byId: Map<string, StylePack>;
  templatesById: Map<string, StoryboardTemplate>;
};

let cached: Catalog | null = null;

function splitTerms(value: string) {
  return value
    .split(/[、，,；;／/·\s]+/u)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2 && term.length <= 24);
}

function unique(values: string[]) {
  return [...new Set(values.filter(Boolean))];
}

const FAMILY_SUBJECTS: Record<string, string[]> = {
  东方: ['历史', '文化', '诗词', '东方美学', '叙事'],
  暗场概念: ['科技', '数学', '抽象概念', '原理', '产品发布'],
  明亮流行: ['生活', '娱乐', '轻知识', '综艺', 'vlog'],
  印刷与纸: ['文化', '出版', '设计', '编辑', '观点'],
  图解与设计: ['教程', '流程', '方法论', '数据', '设计'],
  剪辑与纪实: ['新闻', '调查', '纪实', '证据', '社会'],
  电影感: ['叙事', '历史', '品牌', '情绪', '片头'],
  游戏: ['游戏', '教程', '闯关', '流程', '像素'],
  扁平与图形: ['SaaS', '产品', '科普', '企业'],
  线条与极简: ['品牌', '建筑', '金融', '奢侈品'],
  空间与图解: ['科技', '架构', '产品', '流程'],
  材质与产品: ['产品', '硬件', '消费品', '品牌'],
  手绘与逐帧: ['故事', '情绪', '手作', '轻科普'],
  拼贴与印刷: ['文化', '音乐', '潮流', '观点'],
  流体与形变: ['音乐', '品牌', '转场', '抽象概念'],
  几何与版式: ['设计', '品牌', '观点', '音乐'],
  复古与媒介: ['复古', '音乐', '游戏', '潮流'],
  光与材质: ['AI', '科技', 'SaaS', '产品发布'],
  字幕与综艺: ['vlog', '萌宠', '访谈', '轻知识'],
  知识与图解: ['科普', '财经', '拆解', '企业'],
  游戏与像素: ['游戏', '复古', '教程', '闯关'],
  界面与科幻: ['科技', '军事', '航天', 'AI'],
  知识短片世界观: ['知识短片', '讲解', '机制', '故事'],
};

function hydratePack(seed: z.infer<typeof seedPackSchema>, data: z.infer<typeof seedSchema>): StylePack {
  const source = data.sources[seed.source];
  if (!source) throw new Error(`style pack source is missing: ${seed.source}`);
  const engine = data.engines[seed.source];
  if (!engine) throw new Error(`style pack engine is missing: ${seed.source}`);
  const subjects = unique([...(FAMILY_SUBJECTS[seed.family] ?? []), ...seed.bestFor]);
  const keywords = unique([
    seed.name,
    seed.nameEn,
    seed.family,
    ...seed.bestFor.flatMap(splitTerms),
    ...splitTerms(seed.signature),
    ...splitTerms(seed.summary).slice(0, 8),
  ]).slice(0, 48);
  return stylePackSchema.parse({
    schema: 'openstudio.style-pack/1',
    id: seed.id,
    name: seed.name,
    nameEn: seed.nameEn,
    family: seed.family,
    tier: seed.tier,
    summary: seed.summary,
    source: { ...source, path: seed.path },
    formats: ['9:16', '16:9', '1:1'],
    subjects,
    keywords,
    palette: seed.palette,
    accent: seed.accent,
    typography: seed.typography,
    composition: [],
    motion: seed.motion,
    camera: seed.camera,
    sound: [],
    signature: seed.signature,
    bestFor: seed.bestFor,
    avoid: seed.avoid,
    nativeLook: seed.nativeLook,
    engine,
    qualityChecks: data.quality[seed.source] ?? [],
  });
}

async function load() {
  if (cached) return cached;
  const candidates = [
    new URL('./catalog.json', import.meta.url),
    new URL('./style-packs/catalog.json', import.meta.url),
    new URL('../style-packs/catalog.json', import.meta.url),
  ];
  let raw: string;
  const errors: unknown[] = [];
  let loaded = false;
  for (const file of candidates) {
    try {
      raw = await readFile(fileURLToPath(file), 'utf8');
      loaded = true;
      break;
    } catch (error) {
      errors.push(error);
    }
  }
  if (!loaded) {
    throw new Error(
      `style pack catalog is missing; run npm run style-packs:import (${candidates
        .map((file) => file.pathname)
        .join(', ')})`,
      { cause: errors[0] },
    );
  }
  raw = raw!;
  const data = seedSchema.parse(JSON.parse(raw));
  const packs = data.packs.map((seed) => hydratePack(seed, data));
  const templates = data.storyboardTemplates.map((template) => {
    const source = data.sources[template.source];
    if (!source) throw new Error(`storyboard template source is missing: ${template.source}`);
    return storyboardTemplateSchema.parse({
      ...template,
      source: { ...source, path: template.path },
    });
  });
  cached = {
    packs,
    templates,
    byId: new Map(packs.map((pack) => [pack.id, pack])),
    templatesById: new Map(templates.map((template) => [template.id, template])),
  };
  return cached;
}

export async function loadStyleCatalog() {
  return load();
}
