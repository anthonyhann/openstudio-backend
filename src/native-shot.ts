import { z } from 'zod';
import type { Shot } from './contract.js';

const color = z.string().regex(/^#[0-9a-f]{6}$/i);

export const nativeShotBoxSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0.002).max(1),
  h: z.number().min(0.002).max(1),
});

export const nativeShotLayerSchema = z
  .object({
    id: z.string().min(1).max(48),
    kind: z.enum(['text', 'shape', 'line', 'badge']),
    box: nativeShotBoxSchema,
    text: z.string().max(180).optional(),
    shape: z.enum(['rect', 'circle']).optional(),
    fill: color.optional(),
    stroke: color.optional(),
    strokeWidth: z.number().min(0).max(24).optional(),
    radius: z.number().min(0).max(200).optional(),
    color: color.optional(),
    fontSize: z.number().min(10).max(180).optional(),
    fontWeight: z.number().int().min(100).max(900).optional(),
    align: z.enum(['left', 'center', 'right']).optional(),
    letterSpacing: z.number().min(-6).max(20).optional(),
    lineHeight: z.number().min(0.8).max(2).optional(),
    opacity: z.number().min(0).max(1).optional(),
    rotate: z.number().min(-45).max(45).optional(),
    enter: z.enum(['none', 'fade', 'rise', 'slide-left', 'slide-right', 'push', 'reveal']).optional(),
    delay: z.number().min(0).max(4).optional(),
    duration: z.number().min(0.1).max(3).optional(),
  })
  .superRefine((layer, ctx) => {
    if (layer.box.x + layer.box.w > 1.02) {
      ctx.addIssue({ code: 'custom', path: ['box', 'w'], message: 'layer extends past the right edge' });
    }
    if (layer.box.y + layer.box.h > 1.02) {
      ctx.addIssue({ code: 'custom', path: ['box', 'h'], message: 'layer extends past the bottom edge' });
    }
    if ((layer.kind === 'text' || layer.kind === 'badge') && !layer.text?.trim()) {
      ctx.addIssue({ code: 'custom', path: ['text'], message: `${layer.kind} layers require text` });
    }
    if (layer.kind === 'shape' && !layer.shape) {
      ctx.addIssue({ code: 'custom', path: ['shape'], message: 'shape layers require a shape' });
    }
  });
export type NativeShotLayer = z.infer<typeof nativeShotLayerSchema>;

export const nativeShotSchema = z.object({
  schema: z.literal('openstudio.native-shot/1'),
  summary: z.string().max(400).default(''),
  background: z
    .object({
      kind: z.enum(['solid', 'gradient']),
      colors: z.array(color).min(1).max(4),
      angle: z.number().min(0).max(360).optional(),
    })
    .optional(),
  layers: z.array(nativeShotLayerSchema).min(1).max(16),
});
export type NativeShotSpec = z.infer<typeof nativeShotSchema>;

export type NativeStyleHint = {
  id: string;
  name: string;
  palette: string[];
  accent: string;
  motion: string[];
};

const PALETTES: Record<
  Shot['look'],
  { bg: [string, string]; ink: string; soft: string; accent: string }
> = {
  signal: { bg: ['#0b0d12', '#1a2235'], ink: '#f6f2ea', soft: '#c9c4bb', accent: '#ff7a45' },
  editorial: { bg: ['#260b06', '#4a1609'], ink: '#fff8ef', soft: '#f2cfbf', accent: '#ffb34d' },
  paper: { bg: ['#f7f0df', '#d9c39d'], ink: '#1b1710', soft: '#5d5242', accent: '#d8562a' },
  terminal: { bg: ['#030807', '#0b201b'], ink: '#e8fff8', soft: '#a9d8ca', accent: '#5eead4' },
};

function titleFont(title: string) {
  const length = Array.from(title.replace(/\s+/gu, '')).length;
  if (length <= 10) return 96;
  if (length <= 18) return 78;
  if (length <= 28) return 62;
  return 50;
}

function bodyFont(body: string) {
  const length = Array.from(body.replace(/\s+/gu, '')).length;
  if (length <= 28) return 40;
  if (length <= 56) return 34;
  return 29;
}

function clip(value: string, limit = 180) {
  return Array.from(value).slice(0, limit).join('');
}

function relativeLuminance(hex: string) {
  const channels = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255);
  const linear = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
}

function contrastRatio(a: string, b: string) {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function shade(hex: string, amount: number) {
  return `#${[1, 3, 5]
    .map((index) => {
      const value = parseInt(hex.slice(index, index + 2), 16);
      return Math.max(0, Math.min(255, Math.round(value + amount * 255)))
        .toString(16)
        .padStart(2, '0');
    })
    .join('')}`;
}

function bestInk(background: string, palette: string[]) {
  const candidates = [...palette, '#f6f2ea', '#111111'];
  return candidates
    .map((color) => ({ color, contrast: contrastRatio(color, background) }))
    .sort((a, b) => b.contrast - a.contrast)[0]!.color;
}

function styleEnter(motion: string[]): NativeShotLayer['enter'] {
  const text = motion.join(' ');
  if (/slide|滑|推|横移|平移/u.test(text)) return 'slide-left';
  if (/fade|淡入|淡出/u.test(text)) return 'fade';
  if (/弹|pop|overshoot|spring|回弹/u.test(text)) return 'rise';
  return 'rise';
}

export function autoNativeShotForShot(shot: Shot, style?: NativeStyleHint | null): NativeShotSpec {
  const palette = PALETTES[shot.look];
  const stylePalette = (style?.palette ?? []).filter((color) => /^#[0-9a-f]{6}$/i.test(color));
  const styleBackground = stylePalette[0];
  const background = styleBackground ?? palette.bg[0];
  const background2 = styleBackground
    ? shade(background, relativeLuminance(background) > 0.5 ? -0.1 : 0.14)
    : palette.bg[1];
  const ink = styleBackground ? bestInk(background, stylePalette) : palette.ink;
  const soft = styleBackground ? ink : palette.soft;
  const accent = style?.accent || shot.accent || palette.accent;
  const enter = styleEnter(style?.motion ?? []);
  const layers: NativeShotLayer[] = [];
  let order = 0;
  const nextDelay = () => {
    const value = Math.min(1.2, order * 0.08);
    order++;
    return value;
  };

  layers.push({
    id: 'kicker',
    kind: 'text',
    box: { x: 0.02, y: 0.03, w: 0.7, h: 0.07 },
    text: clip(shot.kicker || 'OPENSTUDIO / NATIVE'),
    color: soft,
    fontSize: 22,
    fontWeight: 650,
    letterSpacing: 2.4,
    enter: 'fade',
    delay: nextDelay(),
    duration: 0.45,
  });
  layers.push({
    id: 'accent-line',
    kind: 'line',
    box: { x: 0.02, y: 0.15, w: 0.16, h: 0.008 },
    fill: accent,
    enter: 'slide-left',
    delay: nextDelay(),
    duration: 0.5,
  });
  layers.push({
    id: 'halo',
    kind: 'shape',
    shape: 'circle',
    box: { x: 0.62, y: 0.05, w: 0.36, h: 0.23 },
    fill: accent,
    opacity: 0.13,
    enter: 'reveal',
    delay: nextDelay(),
    duration: 0.8,
  });

  if (shot.title.trim()) {
    layers.push({
      id: 'title',
      kind: 'text',
      box: { x: 0.02, y: 0.2, w: 0.88, h: 0.34 },
      text: clip(shot.title.trim()),
      color: ink,
      fontSize: titleFont(shot.title),
      fontWeight: 780,
      letterSpacing: -2.4,
      lineHeight: 1.08,
      enter,
      delay: nextDelay(),
      duration: 0.65,
    });
  }

  const items =
    shot.layout === 'list'
      ? shot.body
          .split(/[；;\n]+/u)
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, 4)
      : [];
  if (items.length) {
    items.forEach((item, index) => {
      const y = 0.56 + index * 0.092;
      layers.push({
        id: `item-${index + 1}-mark`,
        kind: 'shape',
        shape: 'rect',
        box: { x: 0.03, y: y + 0.026, w: 0.018, h: 0.018 },
        fill: accent,
        radius: 4,
        rotate: 45,
        enter: 'reveal',
        delay: nextDelay(),
        duration: 0.32,
      });
      layers.push({
        id: `item-${index + 1}`,
        kind: 'text',
        box: { x: 0.075, y, w: 0.8, h: 0.085 },
        text: clip(item),
        color: soft,
        fontSize: 31,
        fontWeight: 500,
        lineHeight: 1.35,
        enter: 'slide-left',
        delay: nextDelay(),
        duration: 0.42,
      });
    });
  } else if (shot.layout === 'quote') {
    layers.push({
      id: 'quote',
      kind: 'text',
      box: { x: 0.02, y: 0.52, w: 0.86, h: 0.28 },
      text: clip(shot.body || shot.title),
      color: ink,
      fontSize: 48,
      fontWeight: 520,
      lineHeight: 1.38,
      enter,
      delay: nextDelay(),
      duration: 0.6,
    });
  } else if (shot.body.trim()) {
    layers.push({
      id: 'body',
      kind: 'text',
      box: { x: 0.02, y: 0.58, w: 0.82, h: 0.23 },
      text: clip(shot.body.trim()),
      color: soft,
      fontSize: bodyFont(shot.body),
      fontWeight: 480,
      lineHeight: 1.5,
      enter: 'fade',
      delay: nextDelay(),
      duration: 0.55,
    });
  }

  layers.push({
    id: 'side-rule',
    kind: 'line',
    box: { x: 0.9, y: 0.2, w: 0.008, h: 0.5 },
    fill: accent,
    opacity: 0.32,
    enter: 'reveal',
    delay: nextDelay(),
    duration: 0.6,
  });
  if (
    style &&
    /线|描边|stroke|grid|网格|扫描|rule|underline/u.test(
      `${style.name} ${style.motion.join(' ')}`,
    )
  ) {
    layers.push({
      id: 'style-rule-bottom',
      kind: 'line',
      box: { x: 0.02, y: 0.93, w: 0.96, h: 0.004 },
      fill: accent,
      opacity: 0.34,
      enter: 'reveal',
      delay: nextDelay(),
      duration: 0.72,
    });
  }

  return nativeShotSchema.parse({
    schema: 'openstudio.native-shot/1',
    summary: `Deterministic native fallback for ${shot.id}: ${shot.title.slice(0, 60)}${style ? ` · ${style.name}` : ''}`,
    background: {
      kind: 'gradient',
      colors: [background, background2],
      angle: 152,
    },
    layers: layers.slice(0, 16),
  });
}
