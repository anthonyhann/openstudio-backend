import { FILM_SCHEMA } from '../contract.js';
import type { ShotMotion } from '../reference/contract.js';
import { validateTimeline } from '../film.js';
import { now, sha256, uid } from '../util.js';
import type {
  TemplateDocument,
  TemplateDriver,
  TemplateInspect,
  TemplateIssue,
  TemplateMapping,
  TemplatePlan,
  TemplatePrepared,
  TemplateSegment,
  TemplateVisual,
} from './contract.js';
import { readTemplateLibraryRecord } from './library.js';

const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const LOOKS = ['signal', 'editorial', 'paper', 'terminal'] as const;
const LAYOUTS = ['statement', 'evidence', 'list', 'quote'] as const;
const MOTION_PRESETS = [
  'hold',
  'drift',
  'slide-left',
  'slide-right',
  'rise',
  'push',
  'reveal',
  'pulse',
  'mixed',
] as const;
const MOTION_DIRECTIONS = ['none', 'left', 'right', 'up', 'down', 'mixed'] as const;
const FALLBACK_ACCENT: Record<(typeof LOOKS)[number], string> = {
  signal: '#ff7a45',
  editorial: '#ffb34d',
  paper: '#d8562a',
  terminal: '#5eead4',
};

type MotionBlock = {
  line: number;
  id?: string;
  title?: string;
  duration?: number;
  src?: string;
  values: Record<string, unknown>;
};

type TimingRow = {
  line: number;
  start: number;
  end: number;
  duration: number;
  segment: string;
};

type ParsedDocument = {
  title: string;
  sourceHash: string;
  blocks: MotionBlock[];
  timingRows: TimingRow[];
  colors: string[];
  issues: TemplateIssue[];
  warnings: string[];
  segments: TemplateSegment[];
  ready: boolean;
  motionSignal: boolean;
};

function lineAt(text: string, offset: number) {
  return text.slice(0, Math.max(0, offset)).split('\n').length;
}

function stripTrailingCommas(value: string) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === ',') {
      let next = index + 1;
      while (next < value.length && /\s/u.test(value[next]!)) next++;
      if (value[next] === '}' || value[next] === ']') continue;
    }
    out += char;
  }
  return out;
}

function normalizeHex(value: string) {
  const raw = value.trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{3}$/.test(raw)) {
    return `#${raw.split('').map((char) => `${char}${char}`).join('')}`;
  }
  if (/^[0-9a-f]{4}$/.test(raw)) {
    return `#${raw.slice(0, 3).split('').map((char) => `${char}${char}`).join('')}`;
  }
  if (/^[0-9a-f]{6}$/.test(raw)) return `#${raw}`;
  if (/^[0-9a-f]{8}$/.test(raw)) return `#${raw.slice(0, 6)}`;
  return null;
}

function rgb(value: string) {
  const hex = normalizeHex(value) ?? '#000000';
  return {
    r: Number.parseInt(hex.slice(1, 3), 16) / 255,
    g: Number.parseInt(hex.slice(3, 5), 16) / 255,
    b: Number.parseInt(hex.slice(5, 7), 16) / 255,
  };
}

function colorMetrics(value: string) {
  const { r, g, b } = rgb(value);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  let hue = 0;
  if (delta > 0.0001) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * (max + min) / 2 - 1));
  return { hue, saturation: Math.min(1, saturation), luma };
}

function pickAccent(colors: string[]) {
  const ranked = colors
    .map((color) => ({ color, ...colorMetrics(color) }))
    .sort((a, b) => {
      const score = (item: typeof a) =>
        item.saturation * 0.7 + (1 - Math.abs(item.luma - 0.5) * 1.4) * 0.3;
      return score(b) - score(a);
    });
  return ranked.find((item) => item.saturation > 0.18 && item.luma > 0.12 && item.luma < 0.9)?.color
    ?? ranked[0]?.color
    ?? null;
}

function inferLook(text: string, accent: string | null, colors: string[]) {
  const normalized = text.toLowerCase();
  if (/terminal|代码|终端|控制台|开发者/.test(normalized)) return 'terminal' as const;
  if (/paper|纸|米白|奶油|编辑批注|serif|宋体/.test(normalized)) return 'paper' as const;
  if (/editorial|杂志|暖色|人物叙事/.test(normalized)) return 'editorial' as const;
  const metrics = colors.map(colorMetrics);
  const averageLuma = metrics.length
    ? metrics.reduce((sum, item) => sum + item.luma, 0) / metrics.length
    : 0.3;
  if (accent) {
    const value = colorMetrics(accent);
    if (value.hue >= 130 && value.hue <= 210 && value.saturation > 0.22) return 'terminal' as const;
    if (value.hue <= 55 || value.hue >= 325) return 'editorial' as const;
  }
  if (averageLuma > 0.62) return 'paper' as const;
  return 'signal' as const;
}

function inferLayout(label: string, index: number) {
  const normalized = label.toLowerCase();
  if (/list|清单|步骤|三点|要点/.test(normalized)) return 'list' as const;
  if (/quote|引用|金句|原话/.test(normalized)) return 'quote' as const;
  if (/evidence|证据|数据|对比|实测/.test(normalized)) return 'evidence' as const;
  return (['statement', 'evidence', 'list', 'quote'] as const)[index % 4]!;
}

function directionForPreset(preset: ShotMotion['preset']): ShotMotion['direction'] {
  if (preset === 'slide-left') return 'left';
  if (preset === 'slide-right') return 'right';
  if (preset === 'rise') return 'up';
  if (preset === 'mixed') return 'mixed';
  return 'none';
}

function transitionFromText(text: string, explicit?: unknown) {
  const raw = typeof explicit === 'string'
    ? explicit.toLowerCase()
    : Array.isArray(explicit)
      ? String(explicit[0] ?? '').toLowerCase()
      : '';
  if (/dissolve|叠化/.test(raw) || /dissolve|叠化/.test(text)) return 'dissolve' as const;
  if (/fade|淡入|淡出/.test(raw) || /fade|淡入|淡出/.test(text)) return 'fade' as const;
  return 'cut' as const;
}

function motionFrom(rangeText: string, values: Record<string, unknown>) {
  if (values.motion && typeof values.motion === 'object' && !Array.isArray(values.motion)) {
    const candidate = values.motion as Record<string, unknown>;
    const preset = MOTION_PRESETS.includes(candidate.preset as (typeof MOTION_PRESETS)[number])
      ? candidate.preset as (typeof MOTION_PRESETS)[number]
      : null;
    if (preset) {
      const transitionIn = transitionFromText(rangeText, values.transitionIn ?? candidate.transitionIn);
      const transitionOut = transitionFromText(rangeText, values.transitionOut ?? candidate.transitionOut);
      const direction = MOTION_DIRECTIONS.includes(candidate.direction as (typeof MOTION_DIRECTIONS)[number])
        ? candidate.direction as ShotMotion['direction']
        : directionForPreset(preset);
      return {
        preset,
        intensity: Math.max(0, Math.min(1, Number(candidate.intensity) || 0.4)),
        duration: Math.max(0.1, Math.min(2, Number(candidate.duration) || 0.5)),
        direction,
        transitionIn,
        transitionOut,
        transitionDuration: transitionIn === 'cut' && transitionOut === 'cut'
          ? 0
          : Math.max(0.12, Math.min(0.8, Number(candidate.transitionDuration) || 0.35)),
      } satisfies ShotMotion;
    }
  }
  const explicitPreset =
    typeof values.motion === 'string' &&
    MOTION_PRESETS.includes(values.motion as (typeof MOTION_PRESETS)[number])
      ? values.motion as (typeof MOTION_PRESETS)[number]
      : null;
  const normalized = rangeText.toLowerCase();
  const preset = explicitPreset ?? (
    /slide-left|左移|向左|从右向左/.test(normalized) ? 'slide-left'
      : /slide-right|右移|向右|从左向右/.test(normalized) ? 'slide-right'
        : /rise|上浮|升起|向上/.test(normalized) ? 'rise'
          : /push|zoom|推近|放大/.test(normalized) ? 'push'
            : /reveal|淡入|显现/.test(normalized) ? 'reveal'
              : /pulse|脉冲|呼吸/.test(normalized) ? 'pulse'
                : /drift|漂移|缓慢移动/.test(normalized) ? 'drift'
                  : null
  );
  if (!preset) return null;
  const transitionIn = transitionFromText(rangeText, values.transitionIn);
  const transitionOut = transitionFromText(rangeText, values.transitionOut);
  return {
    preset,
    intensity: preset === 'hold' ? 0 : 0.4,
    duration: 0.5,
    direction: directionForPreset(preset),
    transitionIn,
    transitionOut,
    transitionDuration: transitionIn === 'cut' && transitionOut === 'cut' ? 0 : 0.35,
  } satisfies ShotMotion;
}

function flattenValues(data: Record<string, unknown>) {
  const values: Record<string, unknown> = {};
  for (const key of ['look', 'layout', 'accent', 'motion', 'transitionIn', 'transitionOut', 'src']) {
    if (data[key] !== undefined) values[key] = data[key];
  }
  const merge = (item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const record = item as Record<string, unknown>;
    if (record.values && typeof record.values === 'object' && !Array.isArray(record.values)) {
      Object.assign(values, record.values);
    }
    if (typeof record.key === 'string') {
      values[record.key] = record.value;
    }
  };
  for (const source of [data.params, data.presets]) {
    if (Array.isArray(source)) source.forEach(merge);
    else merge(source);
  }
  return values;
}

function parseMotionBlocks(text: string) {
  const blocks: MotionBlock[] = [];
  const issues: TemplateIssue[] = [];
  const re = /(```|~~~)motion-demo[^\n]*\n([\s\S]*?)\1/gu;
  for (const match of text.matchAll(re)) {
    const line = lineAt(text, match.index ?? 0);
    const body = match[2] ?? '';
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start < 0 || end <= start) {
      issues.push({
        severity: 'error',
        code: 'motion-demo-no-json',
        message: 'motion-demo block does not contain a JSON object',
        line,
      });
      continue;
    }
    try {
      const value = JSON.parse(stripTrailingCommas(body.slice(start, end + 1))) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('motion-demo JSON must be an object');
      }
      const data = value as Record<string, unknown>;
      blocks.push({
        line,
        id: typeof data.id === 'string' ? data.id : undefined,
        title: typeof data.title === 'string' ? data.title : undefined,
        duration:
          typeof data.duration === 'number' && Number.isFinite(data.duration) && data.duration > 0
            ? data.duration
            : undefined,
        src: typeof data.src === 'string' || typeof data.src === 'object'
          ? String(JSON.stringify(data.src))
          : undefined,
        values: flattenValues(data),
      });
    } catch (error) {
      issues.push({
        severity: 'error',
        code: 'motion-demo-invalid-json',
        message: error instanceof Error ? error.message : String(error),
        line,
      });
    }
  }
  return { blocks, issues };
}

function parseTimingRows(text: string) {
  const rows: TimingRow[] = [];
  const issues: TemplateIssue[] = [];
  const lines = text.split(/\r?\n/u);
  let inFence = false;
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^\s*\|\s*([\d.]+)\s*[–-]\s*([\d.]+)\s*s?\s*\|\s*([^|]+?)\s*\|/u.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const end = Number(match[2]);
    const segment = match[3]!.trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !segment) {
      issues.push({
        severity: 'warning',
        code: 'timing-row-invalid',
        message: 'invalid timing row; expected ascending numeric seconds and a segment label',
        line: index + 1,
      });
      continue;
    }
    rows.push({
      line: index + 1,
      start,
      end,
      duration: Number((end - start).toFixed(3)),
      segment,
    });
  }
  return { rows, issues };
}

function collectColors(text: string) {
  const colors = new Set<string>();
  for (const match of text.matchAll(/#[0-9a-fA-F]{3,8}\b/gu)) {
    const color = normalizeHex(match[0]);
    if (color) colors.add(color);
  }
  return [...colors];
}

function visualFor(input: {
  label: string;
  text: string;
  index: number;
  block?: MotionBlock;
  accent: string | null;
  colors: string[];
}) {
  const values = input.block?.values ?? {};
  const explicitLook = LOOKS.includes(values.look as (typeof LOOKS)[number])
    ? values.look as (typeof LOOKS)[number]
    : null;
  const explicitLayout = LAYOUTS.includes(values.layout as (typeof LAYOUTS)[number])
    ? values.layout as (typeof LAYOUTS)[number]
    : null;
  const explicitAccent = typeof values.accent === 'string' ? normalizeHex(values.accent) : null;
  const accent = explicitAccent ?? input.accent ?? FALLBACK_ACCENT.signal;
  const look = explicitLook ?? inferLook(`${input.label} ${input.text}`, accent, input.colors);
  const layout = explicitLayout ?? inferLayout(input.label, input.index);
  const motion = motionFrom(`${input.label} ${input.text}`, values);
  const evidence = [
    input.block ? `motion-demo L${input.block.line}` : '',
    accent ? `accent ${accent}` : '',
    motion ? `motion ${motion.preset}` : '',
  ].filter(Boolean);
  return {
    visual: {
      look,
      layout,
      accent,
      ...(motion ? { motion } : {}),
    } satisfies TemplateVisual,
    evidence,
  };
}

function parseDocument(document: TemplateDocument): ParsedDocument {
  if (!/\.(?:md|markdown)$/i.test(document.filename)) {
    throw Object.assign(new Error('Motion.md template must be a .md or .markdown file'), { statusCode: 400 });
  }
  const bytes = Buffer.byteLength(document.content, 'utf8');
  if (!bytes) throw Object.assign(new Error('Motion.md template is empty'), { statusCode: 400 });
  if (bytes > MAX_DOCUMENT_BYTES) {
    throw Object.assign(new Error('Motion.md template is limited to 2 MB'), { statusCode: 400 });
  }
  const text = document.content.replace(/\r\n/g, '\n');
  const titleMatch = /^#\s+(.+?)\s*$/mu.exec(text);
  const { blocks, issues: blockIssues } = parseMotionBlocks(text);
  const { rows, issues: rowIssues } = parseTimingRows(text);
  const colors = collectColors(text);
  const accent = pickAccent(colors);
  const title =
    titleMatch?.[1]?.trim() ||
    blocks.find((block) => block.title)?.title ||
    document.filename.replace(/\.(?:md|markdown)$/i, '');
  const motionSignal = /slide-left|slide-right|rise|push|zoom|reveal|pulse|drift|左移|右移|上浮|推近|淡入|脉冲|漂移/iu.test(text);
  const issues = [...blockIssues, ...rowIssues];
  const warnings = [
    'OpenMotion runtime is not executed; Motion.md is mapped onto the Native film as a read-only visual template.',
    'Project script, caption, shot ids and timing remain authoritative; template copy is not imported.',
    'Timing-table durations are segment evidence only in this build; project timing is preserved.',
  ];
  if (blocks.some((block) => block.src)) {
    warnings.push('motion-demo src/media references were not imported; add project assets explicitly.');
  }
  const initialSegments: Array<{
    id: string;
    label: string;
    line?: number;
    start?: number;
    end?: number;
    duration?: number;
    block?: MotionBlock;
  }> = [];
  if (rows.length) {
    for (const [index, row] of rows.slice(0, 24).entries()) {
      initialSegments.push({
        id: `seg-${index + 1}`,
        label: row.segment,
        line: row.line,
        start: row.start,
        end: row.end,
        duration: row.duration,
        ...(blocks[index] ? { block: blocks[index] } : {}),
      });
    }
  } else if (blocks.length) {
    for (const [index, block] of blocks.slice(0, 24).entries()) {
      initialSegments.push({
        id: `seg-${index + 1}`,
        label: block.title ?? block.id ?? `Template ${index + 1}`,
        line: block.line,
        ...(block.duration ? { duration: block.duration } : {}),
        block,
      });
    }
  } else if (title && (colors.length || motionSignal)) {
    initialSegments.push({
      id: 'seg-1',
      label: title,
      line: titleMatch ? lineAt(text, titleMatch.index ?? 0) : undefined,
    });
  }
  if (rows.length > 24) warnings.push('Only the first 24 timing segments were imported.');
  if (blocks.length > 24) warnings.push('Only the first 24 motion-demo blocks were considered.');
  const segments: TemplateSegment[] = initialSegments.map((segment, index) => {
    const mapped = visualFor({
      label: segment.label,
      text,
      index,
      ...(segment.block ? { block: segment.block } : {}),
      accent,
      colors,
    });
    return {
      id: segment.id,
      label: segment.label,
      ...(segment.line ? { line: segment.line } : {}),
      ...(segment.start !== undefined ? { start: segment.start } : {}),
      ...(segment.end !== undefined ? { end: segment.end } : {}),
      ...(segment.duration !== undefined ? { duration: segment.duration } : {}),
      visual: mapped.visual,
      evidence: mapped.evidence,
    };
  });
  const ready = segments.length > 0 && (rows.length > 0 || blocks.length > 0 || colors.length > 0 || motionSignal);
  if (!ready) {
    issues.push({
      severity: 'error',
      code: 'no-visual-signal',
      message: 'Motion.md has no usable timing table, motion-demo block, color or motion vocabulary',
    });
  }
  return {
    title,
    sourceHash: sha256(document.content),
    blocks,
    timingRows: rows,
    colors,
    issues,
    warnings,
    segments,
    ready,
    motionSignal,
  };
}

export class OpenMotionTemplateDriver implements TemplateDriver {
  adapter = 'openmotion' as const;

  private async resolvedDocument(templateId: string, document?: TemplateDocument) {
    if (document) return document;
    if (!/^openmotion:(?:om-[0-9a-f]{12}|doc)$/i.test(templateId)) {
      throw Object.assign(new Error('unknown OpenMotion template'), { statusCode: 404 });
    }
    if (templateId === 'openmotion:doc') {
      throw Object.assign(new Error('Motion.md content is required for the OpenMotion template'), {
        statusCode: 400,
      });
    }
    return (await readTemplateLibraryRecord(templateId)).document;
  }

  async inspect(input: { templateId: string; document?: TemplateDocument }): Promise<TemplateInspect> {
    if (!/^openmotion:(?:om-[0-9a-f]{12}|doc)$/i.test(input.templateId)) {
      throw Object.assign(new Error('unknown OpenMotion template'), { statusCode: 404 });
    }
    const document = await this.resolvedDocument(input.templateId, input.document);
    const parsed = parseDocument(document);
    return {
      schema: 'openstudio.template-inspect/1',
      templateId: input.templateId,
      adapter: 'openmotion',
      status: parsed.ready ? 'ready' : 'blocked',
      title: parsed.title,
      description: 'Motion.md read-only visual mapping to the Native film.',
      source: {
        kind: 'motion-md',
        filename: document.filename,
        sha256: parsed.sourceHash,
        bytes: Buffer.byteLength(document.content, 'utf8'),
      },
      capabilities: {
        inspect: true,
        plan: true,
        prepare: true,
        preview: true,
        render: 'after-acceptance',
      },
      segments: parsed.segments,
      counts: {
        timingRows: parsed.timingRows.length,
        motionBlocks: parsed.blocks.length,
        colors: parsed.colors.length,
      },
      issues: parsed.issues,
      warnings: parsed.warnings,
    };
  }

  async plan(input: {
    templateId: string;
    baseRevision: string;
    document?: TemplateDocument;
    context: Parameters<TemplateDriver['plan']>[0]['context'];
  }): Promise<TemplatePlan> {
    const inspect = await this.inspect({ templateId: input.templateId, document: input.document });
    const warnings = [...inspect.warnings];
    if (inspect.segments.length > input.context.timeline.shots.length) {
      warnings.push('Some template segments were not mapped because the project has fewer shots.');
    }
    if (inspect.segments.length < input.context.timeline.shots.length) {
      warnings.push('Template segments repeat because the project has more shots than the template document.');
    }
    const mapping: TemplateMapping[] = input.context.timeline.shots.map((shot, index) => {
      const segment = inspect.segments.length
        ? inspect.segments[
            inspect.segments.length >= input.context.timeline.shots.length
              ? Math.floor((index * inspect.segments.length) / input.context.timeline.shots.length)
              : index % inspect.segments.length
          ]!
        : null;
      return {
        targetShotId: shot.id,
        ...(segment ? { templateSegmentId: segment.id } : {}),
        visual: segment?.visual ?? {
          look: shot.look,
          layout: shot.layout,
          accent: shot.accent,
          ...(shot.motion ? { motion: shot.motion } : {}),
        },
        reasons: segment
          ? [`segment ${segment.label}`, ...segment.evidence]
          : ['project visual retained; template has no usable segment'],
      };
    });
    return {
      schema: 'openstudio.template-plan/1',
      id: uid(),
      projectId: input.context.manifest.id,
      baseRevision: input.baseRevision,
      templateId: input.templateId,
      adapter: 'openmotion',
      status: inspect.status,
      ...(inspect.source.sha256 ? { sourceHash: inspect.source.sha256 } : {}),
      summary: inspect.status === 'ready'
        ? `${inspect.title}: ${inspect.segments.length} template segments mapped to ${input.context.timeline.shots.length} project shots.`
        : `${inspect.title}: Motion.md has no usable visual mapping.`,
      mapping,
      warnings,
      issues: inspect.issues,
      applyTiming: false,
      createdAt: now(),
    };
  }

  async prepare(input: {
    plan: TemplatePlan;
    context: Parameters<TemplateDriver['prepare']>[0]['context'];
  }): Promise<TemplatePrepared> {
    if (input.plan.status !== 'ready') {
      throw Object.assign(new Error('template plan is blocked'), { statusCode: 409 });
    }
    const byId = new Map(input.plan.mapping.map((mapping) => [mapping.targetShotId, mapping]));
    const timeline = validateTimeline({
      ...input.context.timeline,
      schema: FILM_SCHEMA,
      shots: input.context.timeline.shots.map((shot) => {
        const mapping = byId.get(shot.id);
        if (!mapping) return shot;
        return {
          ...shot,
          look: mapping.visual.look,
          layout: mapping.visual.layout,
          accent: mapping.visual.accent,
          ...(mapping.visual.motion ? { motion: mapping.visual.motion } : {}),
        };
      }),
    });
    return {
      timeline,
      summary: input.plan.summary,
      warnings: input.plan.warnings,
    };
  }

  async preview(input: { candidateId: string; preview: string }) {
    return input;
  }

  async render(input: { candidateId: string }) {
    return {
      status: 'after-acceptance' as const,
      message: `Motion.md candidate ${input.candidateId} must be accepted before the project render pipeline can run.`,
    };
  }
}
