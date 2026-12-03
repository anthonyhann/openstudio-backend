import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { CoverSelection, CoverVariant, Platform, Timeline } from './contract.js';
import {
  COVER_AUTHOR_LOCK,
  checkCoverBrief,
  defaultAccent,
  normalizeCoverTemplate,
  renderCoverHtml,
  type CoverAspect,
  type CoverBrief,
  type CoverTemplateId,
} from './cover-capability.js';
import { type ProjectStore } from './project-store.js';
import { imageDimensions, renderHtmlToPng } from './render.js';
import { ensureDir, exists, hashFile, now, run, safePart, sha256 } from './util.js';

type CoverSpec = {
  platform: Platform;
  width: number;
  height: number;
  aspect: CoverAspect;
  template: CoverTemplateId;
  at: number;
};

type CoverBuildOptions = {
  spec: CoverSpec;
  title: string;
  subtitle: string;
  evidence?: string;
  items?: string[];
  sourceTitle?: string;
};

const SPECS: CoverSpec[] = [
  { platform: 'douyin', width: 1080, height: 1920, aspect: '9:16', template: 'yellow-method-card', at: 0.14 },
  { platform: 'channels', width: 1080, height: 1920, aspect: '9:16', template: 'ink-verdict', at: 0.45 },
  { platform: 'xiaohongshu', width: 1080, height: 1440, aspect: '3:4', template: 'magazine-index', at: 0.32 },
  { platform: 'bilibili', width: 1920, height: 1080, aspect: '16:9', template: 'frame-ledger', at: 0.52 },
  { platform: 'youtube', width: 1280, height: 720, aspect: '16:9', template: 'paper-editorial', at: 0.62 },
  { platform: 'x', width: 1600, height: 900, aspect: '16:9', template: 'paper-editorial', at: 0.7 },
];

const MAX_MAIN = {
  '16:9': { total: 28, line: 14 },
  '3:4': { total: 22, line: 12 },
  '9:16': { total: 20, line: 10 },
} satisfies Record<CoverAspect, { total: number; line: number }>;

function stripCoverPrefix(value: string) {
  return value.replace(/^(?:验收|测试|样片|Demo|演示|E\d{1,3})[：:]\s*/i, '').trim();
}

function coverTitle(timeline: Timeline) {
  const value =
    timeline.title
      .split(/[·|｜]/)[0]
      ?.replace(/\s+/g, ' ')
      .trim() || timeline.title.replace(/\s+/g, ' ').trim();
  return stripCoverPrefix(value).slice(0, 28);
}

function coverSubtitle(timeline: Timeline) {
  const first = timeline.shots[0];
  const visual = first?.visual as { subline?: unknown } | undefined;
  if (typeof visual?.subline === 'string' && visual.subline.trim()) {
    return visual.subline.trim().slice(0, 60);
  }
  return first?.body?.trim().slice(0, 60) || '一条值得看完的口播';
}

function coverHook(timeline: Timeline) {
  const first = timeline.shots[0];
  return (first?.title || first?.caption || '')
    .replace(/\s+/g, ' ')
    .replace(/[\\/]/g, ' ')
    .trim()
    .slice(0, 24);
}

function coverEyebrow(timeline: Timeline, main: string, series: string) {
  const normalize = (value: string) => value.replace(/\s+/g, '').trim();
  const candidates = [
    stripCoverPrefix(coverHook(timeline)),
    stripCoverPrefix(coverTitle(timeline)),
    stripCoverPrefix(coverSubtitle(timeline).split(/[，,。；;、/]/)[0] ?? ''),
  ];
  return (
    candidates.find(
      (value) =>
        value.length >= 2 &&
        value.length <= 24 &&
        normalize(value) !== normalize(main),
    ) ?? series
  );
}

function coverItems(timeline: Timeline, mainTitle: string, eyebrow: string) {
  const normalize = (value: string) => value.replace(/\s+/g, '').trim();
  const excluded = new Set([normalize(mainTitle), normalize(coverTitle(timeline)), normalize(eyebrow)]);
  const fromShots = timeline.shots
    .slice(0, 8)
    .map((shot) => {
      const raw = (shot.caption || shot.body || shot.title || '').replace(/\s+/g, ' ').trim();
      const withoutNumber = stripCoverPrefix(raw).replace(/^第[一二三四五六七八九十]+[，,、:：]?\s*/, '');
      return withoutNumber.split(/[，,。；;]/)[0]?.trim() ?? '';
    })
    .filter((value) => value.length >= 2 && value.length <= 24 && !excluded.has(normalize(value)));
  if (fromShots.length >= 2) return [...new Set(fromShots)].slice(0, 3);

  const fromSubtitle = coverSubtitle(timeline)
    .split(/[，,。；;、/]/)
    .map((value) => stripCoverPrefix(value.trim()))
    .filter((value) => value.length >= 2 && value.length <= 24 && !excluded.has(normalize(value)));
  return [...new Set(fromSubtitle)].slice(0, 3);
}

function coverSeries(title: string) {
  return /AI|人工智能|大模型/i.test(title) ? 'AI 信息差' : 'OPENSTUDIO';
}

function coverEpisode(title: string) {
  const match = title.match(/\bE(\d{1,3})\b/i);
  return match ? `E${String(Number(match[1])).padStart(2, '0')}` : 'FIELD NOTE';
}

function formatDuration(seconds: number) {
  const value = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}

function fitMainTitle(value: string, aspect: CoverAspect) {
  const limits = MAX_MAIN[aspect];
  const lines = value
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length > 1) return lines.slice(0, 2).join('\n');

  let chars = Array.from(lines[0] ?? '未命名封面');
  if (chars.length > limits.total) chars = chars.slice(0, limits.total);
  const width = (line: string) =>
    Array.from(line).reduce((sum, char) => {
      if (/\s/.test(char)) return sum + 0.35;
      if (/[\x00-\x7F]/.test(char)) return sum + 0.58;
      if (/[，。！？、；：,.!?;:]/.test(char)) return sum + 0.45;
      return sum + 1;
    }, 0);
  if (width(chars.join('')) <= limits.line + 0.001) return chars.join('');

  const target = Math.ceil(chars.length / 2);
  const breaks: number[] = [];
  for (let index = 1; index < chars.length; index++) {
    if (/[\s，,、；;：:]/.test(chars[index - 1]!)) breaks.push(index);
  }
  const breakAt = breaks.sort((left, right) => Math.abs(left - target) - Math.abs(right - target))[0];
  if (breakAt) {
    const left = chars.slice(0, breaks.includes(breakAt) && /\s/.test(chars[breakAt - 1]!) ? breakAt - 1 : breakAt);
    const right = chars.slice(breakAt);
    if (left.length > 0 && right.length > 0 && width(left.join('')) <= limits.line && width(right.join('')) <= limits.line) {
      return `${left.join('')}\n${right.join('')}`;
    }
  }

  const split = Math.min(limits.line, Math.max(1, target));
  return `${chars.slice(0, split).join('')}\n${chars.slice(split, split + limits.line).join('')}`;
}

function coverEvidence(manifest: { currentRevision: string }, render: { outputHash: string }) {
  return `自动草稿，发布前核对：revision ${manifest.currentRevision.slice(0, 12)} · render ${render.outputHash.slice(0, 12)}`;
}

function buildBrief(
  input: CoverBuildOptions,
  timeline: Timeline,
  manifest: { currentRevision: string },
  render: { outputHash: string },
  image?: string,
): CoverBrief {
  const sourceTitle = input.sourceTitle ?? timeline.title;
  const episode = coverEpisode(sourceTitle);
  const series = coverSeries(sourceTitle);
  const main = fitMainTitle(input.title, input.spec.aspect);
  const eyebrow = coverEyebrow(timeline, main, series);
  const items = (input.items ?? coverItems(timeline, main, eyebrow))
    .map((item) => item.replace(/\s+/g, ' ').trim().slice(0, 24))
    .filter(Boolean)
    .slice(0, 5);
  return {
    template: input.spec.template,
    aspect: input.spec.aspect,
    width: input.spec.width,
    height: input.spec.height,
    series,
    episode,
    author: COVER_AUTHOR_LOCK,
    eyebrow,
    main,
    period: '。',
    deck: input.subtitle.slice(0, 60),
    items,
    footerLeft: `${episode} · ${formatDuration(timeline.duration)} · ${input.spec.aspect}`,
    footerRight: series,
    accent: defaultAccent(input.spec.template),
    evidence: input.evidence?.trim() || coverEvidence(manifest, render),
    ...(image ? { image } : {}),
    output: `${input.spec.platform}-${input.spec.template}`,
  };
}

async function extractFrame(video: string, at: number, output: string) {
  try {
    await run(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        '-ss',
        Math.max(0, at).toFixed(3),
        '-i',
        video,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        output,
      ],
      { timeout: 60_000 },
    );
    return true;
  } catch {
    await fs.rm(output, { force: true }).catch(() => undefined);
    return false;
  }
}

async function buildCover(
  store: ProjectStore,
  id: string,
  input: CoverBuildOptions,
  binding: { revision: string; renderHash: string; renderFile: string; variantId?: string },
): Promise<CoverVariant> {
  const template = normalizeCoverTemplate(input.spec.template);
  const variantId = binding.variantId ?? `${input.spec.platform}-${safePart(template)}`;
  const folderRel = `covers/${variantId}`;
  const folder = store.path(id, folderRel);
  await ensureDir(folder);
  for (const stale of ['frame.jpg', 'background.jpg', 'subject.png']) {
    await fs.rm(join(folder, stale), { force: true }).catch(() => undefined);
  }

  let image: string | undefined;
  if (template === 'frame-ledger') {
    const frame = join(folder, 'frame.jpg');
    if (await extractFrame(binding.renderFile, input.spec.at, frame)) image = 'frame.jpg';
  }

  const timeline = await store.readTimeline(id);
  const manifest = await store.readManifest(id);
  const brief = buildBrief(
    { ...input, spec: { ...input.spec, template } },
    timeline,
    manifest,
    { outputHash: binding.renderHash },
    image,
  );
  const lint = checkCoverBrief(brief);
  const html = join(folder, 'cover.html');
  await fs.writeFile(html, renderCoverHtml(brief), { mode: 0o600 });

  const pngRel = `${folderRel}/cover.png`;
  const png = store.path(id, pngRel);
  const expectedTitle = `${brief.main}${brief.template === 'magazine-index' ? '' : brief.period ?? '。'}`;
  const checks = await renderHtmlToPng({
    file: html,
    output: png,
    width: input.spec.width,
    height: input.spec.height,
    check: true,
    expectedTitle,
  });
  const dims = await imageDimensions(png);
  const dimensions = dims.width === input.spec.width && dims.height === input.spec.height;
  const passed = Boolean(checks) && dimensions && checks!.passed && lint.errors.length === 0;
  return {
    id: variantId,
    projectRevision: binding.revision,
    renderHash: binding.renderHash,
    platform: input.spec.platform,
    width: input.spec.width,
    height: input.spec.height,
    source: { kind: 'frame', at: input.spec.at },
    lookId: template,
    title: brief.main,
    subtitle: brief.deck,
    evidence: brief.evidence,
    file: pngRel,
    html: `${folderRel}/cover.html`,
    hash: await hashFile(png),
    status: 'draft',
    checks: {
      titleMatches: checks?.titleMatches ?? false,
      textOverflow: checks?.textOverflow ?? true,
      safeArea: checks?.safeArea ?? false,
      dimensions,
      placeholder: checks?.placeholder ?? true,
      passed,
      evidence: Boolean(brief.evidence),
      lintErrors: lint.errors,
      lintWarnings: lint.warnings,
    },
    createdAt: now(),
  };
}

async function requireRender(store: ProjectStore, id: string) {
  const render = await store.readRender(id);
  if (!render || render.status !== 'completed' || !render.output) {
    throw Object.assign(new Error('render the final video before generating covers'), { statusCode: 409 });
  }
  const renderFile = store.path(id, render.output);
  if (!(await exists(renderFile))) throw Object.assign(new Error('final render file is missing'), { statusCode: 409 });
  return { render, renderFile };
}

export async function generateCovers(store: ProjectStore, id: string) {
  const manifest = await store.readManifest(id);
  const timeline = await store.readTimeline(id);
  const { render, renderFile } = await requireRender(store, id);
  const title = coverTitle(timeline);
  const subtitle = coverSubtitle(timeline);
  const sourceTitle = timeline.title;
  const imageShot = timeline.shots.find((shot) => Boolean((shot.visual as { image?: unknown } | undefined)?.image));
  const imageAt = imageShot
    ? Math.max(0, Math.min(timeline.duration - 0.05, (imageShot.t0 + imageShot.t1) / 2))
    : null;
  const variants: CoverVariant[] = [];
  for (const spec of SPECS) {
    const at =
      imageAt ??
      Math.max(0, Math.min(timeline.duration - 0.05, timeline.duration * spec.at));
    variants.push(
      await buildCover(
        store,
        id,
        { spec: { ...spec, at }, title, subtitle, sourceTitle },
        {
          revision: manifest.currentRevision,
          renderHash: render.outputHash,
          renderFile,
        },
      ),
    );
  }
  await store.saveCovers(id, variants);
  await fs.writeFile(store.path(id, 'covers', 'selection.json'), 'null\n', { mode: 0o600 });
  await store.invalidateGates(id, ['G7', 'G8'], 'covers regenerated; reselect and re-sign');
  return variants;
}

function aspectForDimensions(width: number, height: number): CoverAspect {
  if (height > width * 1.4) return '9:16';
  if (height > width) return '3:4';
  return '16:9';
}

export async function updateCover(
  store: ProjectStore,
  id: string,
  variantId: string,
  input: { title?: string; subtitle?: string; lookId?: string; at?: number; evidence?: string },
) {
  const timeline = await store.readTimeline(id);
  const manifest = await store.readManifest(id);
  const covers = await store.readCovers(id);
  const variant = covers.variants.find((item) => item.id === variantId);
  if (!variant) throw Object.assign(new Error('cover variant not found'), { statusCode: 404 });
  const { render, renderFile } = await requireRender(store, id);
  const at =
    input.at === undefined
      ? variant.source.kind === 'frame'
        ? variant.source.at
        : timeline.duration * 0.15
      : Math.max(0, Math.min(timeline.duration - 0.05, input.at));
  const spec: CoverSpec = {
    platform: variant.platform,
    width: variant.width,
    height: variant.height,
    aspect: aspectForDimensions(variant.width, variant.height),
    template: normalizeCoverTemplate(input.lookId?.trim() || variant.lookId),
    at,
  };
  const title = (input.title?.trim() || variant.title).slice(0, 120);
  const subtitle = (input.subtitle ?? variant.subtitle ?? '').trim().slice(0, 120);
  const next = await buildCover(
    store,
    id,
    {
      spec,
      title,
      subtitle,
      evidence: input.evidence?.trim() || variant.evidence,
      sourceTitle: timeline.title,
    },
    {
      revision: manifest.currentRevision,
      renderHash: render.outputHash,
      renderFile,
      variantId,
    },
  );
  const variants = covers.variants.map((item) => (item.id === variantId ? next : item));
  await store.saveCovers(id, variants);
  await fs.writeFile(store.path(id, 'covers', 'selection.json'), 'null\n', { mode: 0o600 });
  await store.invalidateGates(id, ['G7', 'G8'], 'cover edited; reselect and re-sign');
  return { variant: next, variants };
}

export function coverHash(selection: CoverSelection, variants: CoverVariant[]) {
  const chosen = [...new Set([selection.main, ...Object.values(selection.byPlatform)])]
    .map((id) => variants.find((variant) => variant.id === id))
    .filter(Boolean)
    .map((variant) => ({ id: variant!.id, hash: variant!.hash }));
  return sha256(JSON.stringify({ main: selection.main, byPlatform: selection.byPlatform, chosen }));
}

export function variantPublicUrl(id: string, variant: CoverVariant) {
  return `/api/v1/projects/${encodeURIComponent(id)}/media/${variant.file}`;
}
