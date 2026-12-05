import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import { now, sha256 } from './util.js';
import { CONTRACT_VERSION } from './contract.js';
import { listTemplateLibrary } from './template-drivers/library.js';

export type TemplateInfo = {
  id: string;
  name: string;
  adapter: 'native' | 'motiongit' | 'openmotion';
  status: 'ready' | 'needs-package' | 'needs-helper' | 'planned';
  aspect: string[];
  description: string;
  look?: 'signal' | 'editorial' | 'paper' | 'terminal';
  editable: 'params' | 'black-box';
  params: Record<string, unknown>;
  source?: string;
  importedAt?: string;
};

const NATIVE: TemplateInfo[] = [
  {
    id: 'native:signal',
    name: 'Signal Stage',
    adapter: 'native',
    status: 'ready',
    aspect: ['9:16', '16:9', '1:1'],
    description: '深色舞台、橙色强调和大字标题。适合观点、证据和结论型口播。',
    look: 'signal',
    editable: 'params',
    params: {
      title: { type: 'string', maxLength: 80 },
      body: { type: 'string' },
      layout: { enum: ['statement', 'evidence', 'list', 'quote'] },
      accent: { type: 'color' },
    },
  },
  {
    id: 'native:editorial',
    name: 'Editorial Heat',
    adapter: 'native',
    status: 'ready',
    aspect: ['9:16', '16:9', '1:1'],
    description: '暖色杂志感、强对比题图和更紧的文字节奏。适合观点与人物叙事。',
    look: 'editorial',
    editable: 'params',
    params: {
      title: { type: 'string', maxLength: 80 },
      body: { type: 'string' },
      layout: { enum: ['statement', 'evidence', 'list', 'quote'] },
      accent: { type: 'color' },
    },
  },
  {
    id: 'native:paper',
    name: 'Paper Notes',
    adapter: 'native',
    status: 'ready',
    aspect: ['9:16', '16:9', '1:1'],
    description: '纸面浅色、编辑批注感与克制图形。适合知识拆解和清单说明。',
    look: 'paper',
    editable: 'params',
    params: {
      title: { type: 'string', maxLength: 80 },
      body: { type: 'string' },
      layout: { enum: ['statement', 'evidence', 'list', 'quote'] },
      accent: { type: 'color' },
    },
  },
  {
    id: 'native:terminal',
    name: 'Terminal Field',
    adapter: 'native',
    status: 'ready',
    aspect: ['9:16', '16:9', '1:1'],
    description: '深色控制台、网格和等宽标签。适合工具流程、技术判断和实测复盘。',
    look: 'terminal',
    editable: 'params',
    params: {
      title: { type: 'string', maxLength: 80 },
      body: { type: 'string' },
      layout: { enum: ['statement', 'evidence', 'list', 'quote'] },
      accent: { type: 'color' },
    },
  },
];

export function nativeTemplates() {
  return NATIVE;
}

export function nativeTemplate(templateId: string) {
  return NATIVE.find((template) => template.id === templateId) ?? null;
}

async function motionGitPackages(): Promise<TemplateInfo[]> {
  const folder = process.env.OPENSTUDIO_MOTIONGIT_PACKAGES;
  if (!folder) return [];
  let names: string[] = [];
  try {
    names = (await fs.readdir(folder)).filter((name) => name.endsWith('.motion')).sort();
  } catch {
    return [];
  }
  const helper = Boolean(process.env.OPENSTUDIO_MOTIONGIT_HELPER);
  const items: TemplateInfo[] = [];
  for (const name of names.slice(0, 120)) {
    const file = join(folder, name);
    try {
      const stat = await fs.stat(file);
      const digest = sha256(await fs.readFile(file));
      items.push({
        id: `motiongit:${digest.slice(0, 16)}`,
        name: basename(name, '.motion'),
        adapter: 'motiongit',
        status: helper ? 'ready' : 'needs-helper',
        aspect: ['declared by package'],
        description: helper
          ? '用户提供的 .motion 包。OpenStudio 只通过官方 helper 读取 schema、生成参数并渲染。'
          : '已发现 .motion 包；配置 OPENSTUDIO_MOTIONGIT_HELPER 后才能执行官方 helper。',
        editable: 'black-box',
        params: {},
        source: name,
        importedAt: new Date(stat.mtimeMs).toISOString(),
      });
    } catch {
      // A package that cannot be read is not catalogued.
    }
  }
  return items;
}

export async function listTemplates() {
  const [motiongit, library] = await Promise.all([
    motionGitPackages(),
    listTemplateLibrary(),
  ]);
  const libraryTemplates: TemplateInfo[] = library.map((entry) => ({
    id: entry.templateId,
    name: entry.title,
    adapter: 'openmotion',
    status: 'ready',
    aspect: ['9:16', '16:9', '1:1'],
    description: `本地模板库 · ${entry.counts.timingRows} timing / ${entry.counts.motionBlocks} motion / ${entry.counts.colors} colors`,
    editable: 'params',
    params: {},
    source: `library:${entry.id}`,
    importedAt: entry.importedAt,
  }));
  const templates: TemplateInfo[] = [
    ...NATIVE,
    ...motiongit,
    ...libraryTemplates,
    {
      id: 'openmotion:doc',
      name: 'OpenMotion Motion.md',
      adapter: 'openmotion',
      status: 'ready',
      aspect: ['9:16', '16:9', '1:1'],
      description: '只读解析 Motion.md 的时序表、motion-demo 参数、配色与运动词，映射为 Native 候选；不执行 OpenMotion 运行时。',
      editable: 'params',
      params: {},
    },
  ];
  return {
    contractVersion: CONTRACT_VERSION,
    templates,
    generatedAt: now(),
  };
}

export function nativeTemplateIds() {
  return NATIVE.map((template) => template.id);
}
