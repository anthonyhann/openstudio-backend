import type { Shot, Timeline } from './contract.js';
import { FILM_SCHEMA } from './contract.js';
import { clockSeconds, sha256 } from './util.js';

const ACCENTS = ['#ff7a45', '#ffd166', '#5eead4', '#8ab4ff', '#f0abfc'];

export function normalizeScript(value: string) {
  return value.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function splitSentences(text: string) {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  return cleaned
    .split(/(?<=[。！？!?])/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

function splitChunks(text: string) {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
  const source = paragraphs.length > 1 ? paragraphs : splitSentences(text);
  const chunks: string[] = [];
  for (const part of source) {
    const sentences = splitSentences(part);
    if (sentences.length <= 2) chunks.push(part);
    else {
      for (let i = 0; i < sentences.length; i += 2) chunks.push(sentences.slice(i, i + 2).join(''));
    }
  }
  return chunks.length ? chunks : ['写下一条值得看完的口播。'];
}

function titleAndBody(chunk: string, index: number, projectTitle: string) {
  const compact = chunk.replace(/\s+/g, ' ').trim();
  if (index === 0) {
    return {
      title: projectTitle.slice(0, 26),
      body: compact.slice(0, 88),
    };
  }
  const cut = Math.min(18, Math.max(6, Math.ceil(compact.length * 0.36)));
  return {
    title: compact.slice(0, cut),
    body: compact.slice(cut).trim() || compact,
  };
}

export function timelineFromScript(
  title: string,
  value: string,
  format?: { aspect?: '9:16' | '16:9' | '1:1'; width?: number; height?: number; fps?: number },
): Timeline {
  const script = normalizeScript(value);
  const chunks = splitChunks(script).slice(0, 12);
  const aspect = format?.aspect ?? '9:16';
  const width = format?.width ?? (aspect === '16:9' ? 1920 : aspect === '1:1' ? 1080 : 1080);
  const height = format?.height ?? (aspect === '16:9' ? 1080 : aspect === '1:1' ? 1080 : 1920);
  let cursor = 0;
  const shots: Shot[] = chunks.map((chunk, index) => {
    const proseLength = chunk.replace(/\s+/g, '').length;
    const seconds = Math.max(2.8, Math.min(8, 1.2 + proseLength / 5.4));
    const copy = titleAndBody(chunk, index, title);
    const shot: Shot = {
      id: `s${index + 1}`,
      t0: clockSeconds(cursor),
      t1: clockSeconds(cursor + seconds),
      kicker: `${String(index + 1).padStart(2, '0')} / OPENSTUDIO`,
      title: copy.title,
      body: copy.body,
      caption: chunk,
      accent: ACCENTS[index % ACCENTS.length]!,
      layout: index === 0 ? 'statement' : index % 3 === 1 ? 'evidence' : index % 3 === 2 ? 'list' : 'quote',
      look: 'signal',
    };
    cursor += seconds;
    return shot;
  });
  return {
    schema: FILM_SCHEMA,
    width,
    height,
    fps: format?.fps ?? 30,
    duration: clockSeconds(cursor),
    title,
    shots,
    overrides: {},
    sfx: [],
  };
}

export function validateTimeline(value: Timeline) {
  let previous = 0;
  for (const shot of value.shots) {
    if (!(shot.t1 > shot.t0)) throw new Error(`shot ${shot.id} has no duration`);
    if (Math.abs(shot.t0 - previous) > 0.002) {
      throw new Error(`timeline has a gap or overlap before ${shot.id}`);
    }
    previous = shot.t1;
  }
  if (Math.abs(previous - value.duration) > 0.002) {
    throw new Error('timeline duration does not match its last shot');
  }
  return value;
}

/**
 * Fit the same shot order to a measured narration length.
 * This is the second pass of the storyboard: v1 is structural, v2 is timed.
 */
export function retimeTimeline(value: Timeline, duration: number): Timeline {
  const target = Math.max(0.5, Number(duration) || value.duration);
  const old = value.duration || target;
  let at = 0;
  const shots = value.shots.map((shot, index) => {
    const share = (shot.t1 - shot.t0) / old;
    const t0 = at;
    const t1 = index === value.shots.length - 1 ? target : clockSeconds(at + target * share);
    at = t1;
    return { ...shot, t0: clockSeconds(t0), t1: clockSeconds(t1) };
  });
  return { ...value, duration: clockSeconds(target), shots };
}

export function timelineHash(value: Timeline) {
  return sha256(JSON.stringify(value));
}

export function filmHtml(value: Timeline) {
  validateTimeline(value);
  const json = JSON.stringify(value).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${value.width}, height=${value.height}">
<title>${escapeHtml(value.title)}</title>
<style>
  :root {
    color-scheme: dark;
    --u: calc(100vw / 1080);
    --ink: #f6f2ea;
    --ink-soft: rgba(255,255,255,.74);
    --chrome: rgba(255,255,255,.68);
    --bg: #0b0d12;
    --grain: .11;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #0b0d12; }
  body { font-family: "PingFang SC", "Noto Sans CJK SC", "Helvetica Neue", Arial, sans-serif; color: var(--ink); font-size: calc(var(--u) * 16); }
  #stage { position: relative; width: 100%; height: 100%; overflow: hidden; background: var(--bg); color: var(--ink); }
  .wash { position: absolute; inset: -15%; background:
    radial-gradient(circle at 18% 8%, var(--accent), transparent 34%),
    radial-gradient(circle at 82% 88%, color-mix(in srgb, var(--accent), #2f6bff 45%), transparent 32%),
    linear-gradient(150deg, #111725 0%, #080a0f 55%, #16110d 100%);
    filter: saturate(.92) blur(calc(var(--u) * 2)); opacity: .62; transform: scale(1.05); }
  #stage[data-look="editorial"] { --ink: #fff8ef; --ink-soft: rgba(255,248,239,.82); --chrome: rgba(255,248,239,.72); --bg: #260b06; }
  #stage[data-look="editorial"] .wash { background:
    radial-gradient(circle at 84% 8%, #ffb34d, transparent 33%),
    radial-gradient(circle at 12% 76%, #e5341b, transparent 38%),
    linear-gradient(154deg, #30110a 0%, #130806 58%, #42150b 100%);
    filter: saturate(1.12) blur(calc(var(--u) * 3)); opacity: .88; }
  #stage[data-look="paper"] { --ink: #1b1710; --ink-soft: rgba(27,23,16,.75); --chrome: rgba(27,23,16,.58); --bg: #f2e9d6; --grain: .17; }
  #stage[data-look="paper"] .wash { background:
    radial-gradient(circle at 78% 10%, rgba(255,255,255,.78), transparent 30%),
    linear-gradient(150deg, #fff9ec 0%, #ead9b8 54%, #c9ad81 100%);
    filter: blur(calc(var(--u) * 1.2)); opacity: 1; }
  #stage[data-look="terminal"] { --ink: #e8fff8; --ink-soft: rgba(210,255,244,.72); --chrome: rgba(160,241,220,.58); --bg: #030807; }
  #stage[data-look="terminal"] .wash { background:
    linear-gradient(rgba(94,234,212,.08) calc(var(--u) * 1), transparent calc(var(--u) * 1)),
    linear-gradient(90deg, rgba(94,234,212,.08) calc(var(--u) * 1), transparent calc(var(--u) * 1)),
    radial-gradient(circle at 74% 18%, rgba(94,234,212,.2), transparent 33%),
    linear-gradient(155deg, #061311 0%, #020504 62%, #0b201b 100%);
    background-size: calc(var(--u) * 56) calc(var(--u) * 56), calc(var(--u) * 56) calc(var(--u) * 56), auto, auto;
    filter: blur(calc(var(--u) * .5)); opacity: .96; }
  .grain { position: absolute; inset: 0; opacity: var(--grain); mixture: overlay;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.8' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.55'/%3E%3C/svg%3E"); }
  .safe { position: absolute; inset: calc(var(--u) * 72) calc(var(--u) * 68) calc(var(--u) * 116); }
  .top { display: flex; align-items: center; justify-content: space-between; letter-spacing: .12em; font-size: calc(var(--u) * 20); color: var(--chrome); }
  .brand { display: flex; align-items: center; gap: calc(var(--u) * 13); font-weight: 700; }
  .mark { width: calc(var(--u) * 28); height: calc(var(--u) * 28); border: calc(var(--u) * 1.5) solid currentColor; border-radius: 50%; position: relative; }
  .mark::before { content: ""; position: absolute; width: calc(var(--u) * 8); height: calc(var(--u) * 8); border-radius: 50%; background: var(--accent); left: calc(var(--u) * 9); top: calc(var(--u) * 9); }
  .kicker { color: var(--chrome); font-size: calc(var(--u) * 19); letter-spacing: .09em; text-transform: uppercase; }
  .content { position: absolute; left: 0; right: 0; top: 50%; transform: translateY(-54%); }
  .layout { display: flex; flex-direction: column; gap: calc(var(--u) * 30); will-change: transform, opacity; transform-origin: center; }
  h1 { margin: 0; font-size: calc(var(--u) * 88); line-height: 1.08; letter-spacing: -.055em; text-wrap: balance; max-width: 92%; }
  .body { color: var(--ink-soft); font-size: calc(var(--u) * 34); line-height: 1.55; max-width: 88%; text-wrap: pretty; }
  .rule { width: calc(var(--u) * 84); height: calc(var(--u) * 7); border-radius: 100px; background: var(--accent); margin-top: calc(var(--u) * 2); }
  .number { font-family: "SF Mono", Menlo, monospace; font-size: calc(var(--u) * 18); color: var(--accent); }
  .list { display: flex; flex-direction: column; gap: calc(var(--u) * 17); margin-top: calc(var(--u) * 4); }
  .item { display: flex; gap: calc(var(--u) * 15); font-size: calc(var(--u) * 29); color: var(--ink-soft); }
  .item::before { content: ""; width: calc(var(--u) * 9); height: calc(var(--u) * 9); background: var(--accent); margin-top: calc(var(--u) * 14); flex: 0 0 auto; border-radius: calc(var(--u) * 2); transform: rotate(45deg); }
  .quote { font-size: calc(var(--u) * 42); line-height: 1.42; color: var(--ink); }
  .caption { position: absolute; left: calc(var(--u) * 68); right: calc(var(--u) * 68); bottom: calc(var(--u) * 42); text-align: center; font-size: calc(var(--u) * 29); line-height: 1.45; color: var(--ink-soft); text-shadow: 0 calc(var(--u) * 2) calc(var(--u) * 16) rgba(0,0,0,.8); }
  #stage[data-look="paper"] .caption { text-shadow: 0 calc(var(--u) * 2) calc(var(--u) * 12) rgba(255,255,255,.7); }
  #stage[data-look="terminal"] h1 { font-family: "SF Mono", Menlo, monospace; letter-spacing: -.075em; }
  #stage[data-look="editorial"] h1 { text-transform: none; font-size: calc(var(--u) * 96); letter-spacing: -.068em; }
  #stage[data-look="paper"] h1 { font-family: "Songti SC", "Noto Serif CJK SC", serif; font-weight: 700; }
  .progress { position: absolute; left: 0; right: 0; bottom: 0; height: calc(var(--u) * 4); background: rgba(255,255,255,.08); }
  .progress > i { display: block; height: 100%; width: 0; background: var(--accent); }
  .corner { position: absolute; right: calc(var(--u) * 56); bottom: calc(var(--u) * 28); color: var(--chrome); opacity: .65; font: calc(var(--u) * 15)/1 "SF Mono", Menlo, monospace; letter-spacing: .05em; }
  .native-bg { position: absolute; inset: 0; z-index: 0; }
  .native-layers { position: absolute; inset: 0; z-index: 3; pointer-events: none; }
  .native-layer { position: absolute; box-sizing: border-box; overflow: hidden; }
  .native-layer.text { white-space: pre-wrap; overflow-wrap: anywhere; }
  .native-layer.badge { display: flex; align-items: center; justify-content: center; border-radius: 999px; }
  .native-layer.shape, .native-layer.line { min-width: 1px; min-height: 1px; }
  #stage[data-native="1"] .wash { opacity: .12; }
  #stage[data-native="1"] .content { display: none; }
  .caption { z-index: 6; }
  .top { position: relative; z-index: 5; }
</style>
</head>
<body>
<div id="stage">
  <div class="wash"></div><div class="grain"></div><div class="native-bg" id="nativeBg"></div>
  <div class="safe">
    <div class="top"><div class="brand"><span class="mark"></span><span>OPENSTUDIO</span></div><span class="kicker" id="kicker"></span></div>
    <div class="content"><div class="layout" id="layout">
      <div class="rule"></div>
      <h1 id="title"></h1>
      <div class="body" id="body"></div>
      <div class="list" id="list"></div>
      <div class="quote" id="quote"></div>
    </div></div>
    <div class="native-layers" id="nativeLayers"></div>
    <div class="caption" id="caption"></div>
  </div>
  <div class="corner" id="corner">00:00</div>
  <div class="progress"><i id="progress"></i></div>
</div>
<script type="application/json" id="openstudio-film">${json}</script>
<script>
(() => {
  const data = JSON.parse(document.getElementById('openstudio-film').textContent);
  const stage = document.getElementById('stage');
  const layout = document.getElementById('layout');
  const title = document.getElementById('title');
  const body = document.getElementById('body');
  const caption = document.getElementById('caption');
  const kicker = document.getElementById('kicker');
  const list = document.getElementById('list');
  const quote = document.getElementById('quote');
  const nativeBg = document.getElementById('nativeBg');
  const nativeLayers = document.getElementById('nativeLayers');
  const progress = document.getElementById('progress');
  const corner = document.getElementById('corner');
  const params = new URLSearchParams(location.search);
  const initialTime = Number(params.get('t') || 0);
  const paused = params.get('paused') === '1';
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  const fmt = (t) => {
    const s = Math.max(0, Math.round(t));
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  };
  function drawNative(h, local, unit) {
    const spec = h.visual && h.visual.nativeShot;
    nativeLayers.replaceChildren();
    nativeBg.style.background = '';
    stage.dataset.native = spec ? '1' : '';
    if (!spec || !Array.isArray(spec.layers)) return;
    if (spec.background) {
      const bg = spec.background;
      nativeBg.style.background = bg.kind === 'solid' || bg.colors.length === 1
        ? bg.colors[0]
        : 'linear-gradient(' + (bg.angle ?? 150) + 'deg, ' + bg.colors.join(', ') + ')';
    }
    for (const layer of spec.layers) {
      const el = document.createElement('div');
      el.className = 'native-layer ' + layer.kind;
      el.style.left = (layer.box.x * 100).toFixed(3) + '%';
      el.style.top = (layer.box.y * 100).toFixed(3) + '%';
      el.style.width = (layer.box.w * 100).toFixed(3) + '%';
      el.style.height = (layer.box.h * 100).toFixed(3) + '%';
      if (layer.fill) el.style.background = layer.fill;
      if (layer.stroke) el.style.border = Math.max(0.5, layer.strokeWidth || 1) * unit + 'px solid ' + layer.stroke;
      if (layer.kind === 'shape') {
        el.style.borderRadius = layer.shape === 'circle' ? '50%' : (layer.radius || 0) * unit + 'px';
      }
      if (layer.kind === 'line') {
        el.style.borderRadius = '999px';
      }
      if (layer.text !== undefined) el.textContent = layer.text;
      if (layer.color) el.style.color = layer.color;
      if (layer.fontSize) el.style.fontSize = 'calc(var(--u) * ' + layer.fontSize + ')';
      if (layer.fontWeight) el.style.fontWeight = String(layer.fontWeight);
      if (layer.align) el.style.textAlign = layer.align;
      if (layer.letterSpacing !== undefined) el.style.letterSpacing = layer.letterSpacing * unit + 'px';
      if (layer.lineHeight !== undefined) el.style.lineHeight = String(layer.lineHeight);
      if (layer.kind === 'badge') {
        el.style.background = layer.fill || 'rgba(255,255,255,.1)';
        el.style.padding = '0 ' + (14 * unit) + 'px';
      }
      const duration = Math.max(0.05, Number(layer.duration) || 0.4);
      const delay = Math.max(0, Number(layer.delay) || 0);
      const progress = layer.enter === 'none' ? 1 : clamp((local - delay) / duration, 0, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      const travel = (1 - eased) * 48 * unit;
      let transform = '';
      let opacity = (layer.opacity ?? 1) * (layer.enter === 'none' ? 1 : eased);
      if (layer.enter === 'rise') transform += 'translateY(' + travel.toFixed(2) + 'px) ';
      else if (layer.enter === 'slide-left') transform += 'translateX(' + travel.toFixed(2) + 'px) ';
      else if (layer.enter === 'slide-right') transform += 'translateX(' + (-travel).toFixed(2) + 'px) ';
      else if (layer.enter === 'push') transform += 'scale(' + (1 - (1 - eased) * 0.08).toFixed(4) + ') ';
      else if (layer.enter === 'reveal') opacity = (layer.opacity ?? 1) * (0.12 + eased * 0.88);
      if (layer.rotate) transform += 'rotate(' + layer.rotate + 'deg) ';
      el.style.transform = transform.trim();
      el.style.opacity = clamp(opacity, 0, 1).toFixed(4);
      nativeLayers.appendChild(el);
      if (layer.kind === 'text' || layer.kind === 'badge') {
        let size = layer.fontSize || 30;
        let guard = 0;
        while (
          el.scrollHeight > el.clientHeight + 1 &&
          size > 14 &&
          guard < 18
        ) {
          size = Math.max(14, size - Math.max(1, Math.round(size * 0.08)));
          el.style.fontSize = 'calc(var(--u) * ' + size + ')';
          guard++;
        }
      }
    }
  }
  function draw(t) {
    const time = clamp(Number(t) || 0, 0, Math.max(0, data.duration - 0.0001));
    const shot = data.shots.find((s) => time >= s.t0 && time < s.t1) || data.shots[data.shots.length - 1];
    if (!shot) return;
    const override = (data.overrides || {})[shot.id] || {};
    const h = { ...shot, ...override };
    stage.style.setProperty('--accent', h.accent || '#ff7a45');
    stage.dataset.look = h.look || 'signal';
    title.textContent = h.title || '';
    body.textContent = h.body || '';
    caption.textContent = h.caption || '';
    kicker.textContent = h.kicker || '';
    progress.style.width = (time / data.duration * 100).toFixed(3) + '%';
    corner.textContent = fmt(time);
    layout.className = 'layout ' + (h.layout || 'statement');
    list.textContent = '';
    quote.textContent = h.layout === 'quote' ? h.body || h.title || '' : '';
    if (h.layout === 'list') {
      const lines = String(h.body || '').split(/[；;\\n]+/).map((s) => s.trim()).filter(Boolean).slice(0, 4);
      for (const line of lines.length ? lines : [h.body || h.title]) {
        const item = document.createElement('div');
        item.className = 'item';
        item.textContent = line;
        list.appendChild(item);
      }
    }
    const local = time - shot.t0;
    const length = Math.max(0.001, shot.t1 - shot.t0);
    const motion = h.motion || null;
    const preset = motion?.preset || 'hold';
    const intensity = clamp(Number(motion?.intensity) || 0, 0, 1);
    const motionDuration = clamp(Number(motion?.duration) || 0.42, 0.1, 2);
    const enter = clamp(local / motionDuration, 0, 1);
    const ease = 1 - Math.pow(1 - enter, 3);
    const unit = stage.clientWidth / 1080;
    drawNative(h, local, unit);
    const travel = 120 * intensity * unit;
    let tx = 0;
    let ty = 0;
    let scale = 1;
    let contentOpacity = 1;
    if (preset === 'slide-left') {
      tx = (1 - ease) * travel - (local / length) * travel * 0.55;
      contentOpacity = 0.25 + ease * 0.75;
    } else if (preset === 'slide-right') {
      tx = -(1 - ease) * travel + (local / length) * travel * 0.55;
      contentOpacity = 0.25 + ease * 0.75;
    } else if (preset === 'rise') {
      ty = (1 - ease) * travel * 1.25;
      contentOpacity = 0.25 + ease * 0.75;
    } else if (preset === 'push') {
      scale = 1 + (1 - ease) * 0.09 * intensity;
      contentOpacity = 0.35 + ease * 0.65;
    } else if (preset === 'reveal') {
      contentOpacity = 0.08 + ease * 0.92;
    } else if (preset === 'drift') {
      tx = Math.sin(local * 0.9) * 7 * intensity * unit;
      ty = -(local / length) * 8 * intensity * unit;
    } else if (preset === 'pulse') {
      scale = 1 + Math.sin(local * 4.2) * 0.012 * intensity;
    } else if (preset === 'mixed') {
      tx = (1 - ease) * travel * 0.7;
      ty = (1 - ease) * travel * 0.35;
      scale = 1 + (1 - ease) * 0.035 * intensity;
      contentOpacity = 0.2 + ease * 0.8;
    }
    layout.style.transform = 'translate3d(' + tx.toFixed(2) + 'px, ' + ty.toFixed(2) + 'px, 0) scale(' + scale.toFixed(4) + ')';
    layout.style.opacity = contentOpacity.toFixed(4);
    const transitionDuration = motion
      ? clamp(Number(motion.transitionDuration) || 0.32, 0.12, 0.8)
      : 0.32;
    const fadeInDuration = motion
      ? motion.transitionIn === 'cut' ? 0 : transitionDuration
      : transitionDuration;
    const fadeOutDuration = motion
      ? motion.transitionOut === 'cut' ? 0 : transitionDuration
      : transitionDuration;
    const fadeIn = fadeInDuration ? clamp(local / fadeInDuration, 0, 1) : 1;
    const fadeOut = fadeOutDuration ? clamp((length - local) / fadeOutDuration, 0, 1) : 1;
    stage.style.opacity = String(Math.min(fadeIn, fadeOut));
  }
  window.film = { width: data.width, height: data.height, duration: data.duration, frame: draw, ready: Promise.resolve() };
  const previewId = params.get('preview_id');
  const previewFps = Math.max(1, Number(data.fps) || 30);
  let previewTime = Number.isFinite(initialTime) ? initialTime : 0;
  let previewPlaying = !paused;
  let previewLast = performance.now();
  const sendPreviewState = () => {
    if (!previewId || parent === window || window.__OPENSTUDIO_RENDER__) return;
    parent.postMessage({
      channel: 'openstudio-preview',
      id: previewId,
      type: 'state',
      currentTime: previewTime,
      duration: data.duration,
      playing: previewPlaying,
      fps: previewFps,
    }, '*');
  };
  const seekPreview = (value) => {
    previewTime = clamp(Number(value) || 0, 0, Math.max(0, data.duration - .0001));
    draw(previewTime);
    sendPreviewState();
  };
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (event.source !== parent) return;
    if (!message || message.channel !== 'openstudio-preview' || message.id !== previewId) return;
    if (message.action === 'play') {
      if (previewTime >= data.duration - .001) previewTime = 0;
      previewPlaying = true;
      previewLast = performance.now();
      sendPreviewState();
    } else if (message.action === 'pause') {
      previewPlaying = false;
      sendPreviewState();
    } else if (message.action === 'seek') {
      previewPlaying = false;
      seekPreview(message.time);
    } else if (message.action === 'step') {
      previewPlaying = false;
      seekPreview(previewTime + (Number(message.delta) || 0) / previewFps);
    }
  });
  window.__openstudioPreview = {
    play: () => {
      if (previewTime >= data.duration - .001) previewTime = 0;
      previewPlaying = true;
      previewLast = performance.now();
      sendPreviewState();
    },
    pause: () => { previewPlaying = false; sendPreviewState(); },
    seek: seekPreview,
    state: () => ({ currentTime: previewTime, duration: data.duration, playing: previewPlaying, fps: previewFps }),
  };
  draw(previewTime);
  if (previewId && !window.__OPENSTUDIO_RENDER__) {
    sendPreviewState();
    const previewLoop = (now) => {
      if (!previewPlaying) {
        previewLast = now;
        requestAnimationFrame(previewLoop);
        return;
      }
      const next = previewTime + (now - previewLast) / 1000;
      previewLast = now;
      if (next >= data.duration) {
        previewTime = Math.max(0, data.duration - .0001);
        previewPlaying = false;
        draw(previewTime);
        sendPreviewState();
        requestAnimationFrame(previewLoop);
        return;
      }
      previewTime = next;
      draw(previewTime);
      sendPreviewState();
      requestAnimationFrame(previewLoop);
    };
    requestAnimationFrame(previewLoop);
  } else if (!window.filmHost && !window.__OPENSTUDIO_RENDER__ && !paused) {
    const start = performance.now();
    const loop = () => {
      const t = ((performance.now() - start) / 1000) % data.duration;
      draw(t);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }
})();
</script>
</body>
</html>
`;
}

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => {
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
