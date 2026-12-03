import type { Timeline } from '../contract.js';

type NoirVisual = {
  type:
    | 'hero'
    | 'question'
    | 'statement'
    | 'cards'
    | 'library'
    | 'student'
    | 'split'
    | 'predict'
    | 'line';
  lines: string[];
  subline?: string;
  labels?: string[];
  image?: string;
  terms?: string[];
  leftLabel?: string;
  rightLabel?: string;
  leftItems?: string[];
  rightItems?: string[];
  input?: string;
  suggestion?: string;
  cues?: Array<{ t0: number; t1: number; text: string }>;
};

function escapeHtml(value: string) {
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

export function noirFilmHtml(timeline: Timeline, theme: 'dark' | 'light' = 'dark') {
  const shots = timeline.shots.map((shot) => {
    const visual = (shot.visual ?? {}) as Partial<NoirVisual>;
    return {
      id: shot.id,
      t0: shot.t0,
      t1: shot.t1,
      caption: shot.caption,
      chapter: shot.chapter ?? '',
      kicker: shot.kicker,
      accent: shot.accent,
      visual: {
        type: visual.type ?? 'statement',
        lines: visual.lines ?? [shot.title],
        subline: visual.subline ?? '',
        labels: visual.labels ?? [],
        image: visual.image,
        terms: visual.terms ?? [],
        leftLabel: visual.leftLabel,
        rightLabel: visual.rightLabel,
        leftItems: visual.leftItems ?? [],
        rightItems: visual.rightItems ?? [],
        input: visual.input,
        suggestion: visual.suggestion,
        cues: Array.isArray(visual.cues) ? visual.cues : [],
      },
    };
  });
  const data = {
    width: timeline.width,
    height: timeline.height,
    fps: timeline.fps,
    duration: timeline.duration,
    shots,
  };
  const safeJson = JSON.stringify(data).replace(/</g, '\\u003c');
  const firstTitle = escapeHtml(timeline.title);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${timeline.width}, height=${timeline.height}">
<title>${firstTitle}</title>
<style>
  :root {
    --bg: #0b0b0c;
    --panel: #17171a;
    --panel-2: #202024;
    --ink: #f5f5f5;
    --muted: #8a857d;
    --orange: #ff7a18;
    --orange-2: #ffb25e;
    --line: rgba(255,255,255,.13);
  }
  * { box-sizing: border-box; }
  html, body { margin:0; width:100%; height:100%; overflow:hidden; background:var(--bg); color:var(--ink); font-family:"PingFang SC","Noto Sans SC","Helvetica Neue",Arial,sans-serif; }
  #stage { position:relative; width:${timeline.width}px; height:${timeline.height}px; overflow:hidden; background:var(--bg); }
  .wash { position:absolute; inset:-12%; background:
    radial-gradient(circle at 72% 12%, rgba(255,122,24,.13), transparent 34%),
    radial-gradient(circle at 10% 80%, rgba(255,178,94,.06), transparent 34%),
    linear-gradient(135deg,#121214 0%,#0b0b0c 48%,#090909 100%);
    filter: blur(calc(${timeline.width}px * .012)); }
  .grain { position:absolute; inset:0; opacity:.045; pointer-events:none;
    background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.7'/%3E%3C/svg%3E"); }
  .grid { position:absolute; inset:0; opacity:.055;
    background-image:linear-gradient(rgba(255,255,255,.35) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.35) 1px,transparent 1px);
    background-size:${Math.round(timeline.width / 30)}px ${Math.round(timeline.width / 30)}px; }
  .topbar { position:absolute; top:46px; left:64px; right:64px; display:flex; justify-content:space-between; align-items:center; z-index:5;
    font:600 19px/1 "SF Mono",Menlo,monospace; letter-spacing:.14em; color:rgba(245,245,245,.65); text-transform:uppercase; }
  .topbar .brand { display:flex; align-items:center; gap:12px; }
  .topbar .dot { width:10px; height:10px; border-radius:50%; background:var(--orange); box-shadow:0 0 22px rgba(255,122,24,.7); }
  .chapter { color:var(--orange-2); letter-spacing:.08em; }
  .scene { position:absolute; inset:0; display:none; z-index:2; }
  .scene.on { display:block; }
  .world { position:absolute; inset:0; transform-origin:center center; }
  .caption { position:absolute; left:50%; bottom:43px; transform:translateX(-50%); width:min(1500px,86%); text-align:center;
    font-size:40px; line-height:1.42; font-weight:500; color:#fff; letter-spacing:.01em; z-index:8;
    text-shadow:0 3px 24px rgba(0,0,0,.95); }
  .caption::before { content:""; position:absolute; inset:-18px -40px -14px; z-index:-1; background:linear-gradient(180deg,transparent,rgba(0,0,0,.42)); filter:blur(8px); }
  .progress { position:absolute; left:0; right:0; bottom:0; height:4px; background:rgba(255,255,255,.08); z-index:9; }
  .progress > i { display:block; width:0; height:100%; background:linear-gradient(90deg,var(--orange),var(--orange-2)); box-shadow:0 0 16px rgba(255,122,24,.55); }
  .corner { position:absolute; width:26px; height:26px; border-color:rgba(255,122,24,.55); border-style:solid; z-index:4; }
  .corner.tl { left:32px; top:32px; border-width:1px 0 0 1px; }
  .corner.tr { right:32px; top:32px; border-width:1px 1px 0 0; }
  .corner.bl { left:32px; bottom:32px; border-width:0 0 1px 1px; }
  .corner.br { right:32px; bottom:32px; border-width:0 1px 1px 0; }

  .lines { position:absolute; left:118px; top:50%; transform:translateY(-55%); width:920px; z-index:3; }
  .line { font-size:104px; line-height:1.08; font-weight:750; letter-spacing:-.055em; color:var(--ink); text-wrap:balance; }
  .line + .line { margin-top:8px; }
  .line em { font-style:normal; color:var(--orange-2); }
  .subline { margin-top:26px; font-size:34px; line-height:1.5; color:var(--muted); letter-spacing:.015em; max-width:760px; }
  .rule { width:108px; height:7px; background:var(--orange); border-radius:99px; margin-top:28px; box-shadow:0 0 26px rgba(255,122,24,.32); }
  .kicker { font:600 19px/1 "SF Mono",Menlo,monospace; letter-spacing:.16em; color:var(--orange-2); margin-bottom:22px; text-transform:uppercase; }
  .question-mark { position:absolute; right:100px; top:170px; font-size:520px; line-height:.78; font-weight:800; color:transparent; -webkit-text-stroke:2px rgba(255,122,24,.28); z-index:1; }

  .hero-card { position:absolute; right:110px; top:285px; width:690px; border:1px solid var(--line); border-radius:22px; background:linear-gradient(160deg,rgba(34,34,38,.88),rgba(14,14,16,.88)); box-shadow:0 32px 90px rgba(0,0,0,.55); padding:36px; z-index:3; }
  .hero-card .card-label { font:600 17px/1 "SF Mono",Menlo,monospace; letter-spacing:.12em; color:var(--muted); margin-bottom:26px; }
  .hero-card .input-line { display:flex; align-items:center; gap:14px; border:1px solid rgba(255,255,255,.18); border-radius:12px; background:#111114; padding:20px 22px; font-size:35px; }
  .hero-card .caret { width:2px; height:38px; background:var(--orange-2); box-shadow:0 0 12px var(--orange); }
  .hero-card .chips { display:flex; gap:10px; margin-top:22px; }
  .chip { border:1px solid rgba(255,122,24,.35); background:rgba(255,122,24,.08); color:var(--orange-2); border-radius:999px; padding:9px 16px; font-size:20px; }
  .line-glow { position:absolute; left:70px; right:90px; bottom:165px; height:220px; z-index:1; opacity:.85; }
  .line-glow path { fill:none; stroke:url(#orangeLine); stroke-width:4; stroke-linecap:round; filter:drop-shadow(0 0 10px rgba(255,122,24,.65)); }

  .cards { position:absolute; left:118px; right:110px; bottom:166px; display:flex; gap:22px; z-index:3; }
  .card { flex:1; min-height:190px; border:1px solid var(--line); border-radius:16px; background:linear-gradient(160deg,rgba(31,31,36,.92),rgba(15,15,18,.92)); padding:26px 26px 22px; box-shadow:0 20px 50px rgba(0,0,0,.28); }
  .card .num { font:600 18px/1 "SF Mono",Menlo,monospace; color:var(--orange-2); letter-spacing:.08em; }
  .card .term { margin-top:28px; font-size:42px; font-weight:700; letter-spacing:-.04em; }
  .card .note { margin-top:12px; color:var(--muted); font-size:22px; line-height:1.35; }
  .card.accent { border-color:rgba(255,122,24,.48); background:linear-gradient(160deg,rgba(255,122,24,.15),rgba(20,17,16,.94)); }

  .image-panel { position:absolute; top:0; right:0; width:64%; height:100%; overflow:hidden; z-index:1; }
  .image-panel img { width:100%; height:100%; object-fit:cover; object-position:35% center; transform-origin:center; filter:saturate(.72) contrast(1.08) brightness(.66); }
  .image-panel::after { content:""; position:absolute; inset:0; background:linear-gradient(90deg,var(--bg) 0%,rgba(11,11,12,.82) 18%,rgba(11,11,12,.12) 70%,rgba(11,11,12,.25) 100%),linear-gradient(0deg,rgba(11,11,12,.65),transparent 32%); }
  .image-lines { width:800px; }
  .image-lines .line { font-size:86px; }

  .split-grid { position:absolute; left:118px; right:118px; top:455px; display:grid; grid-template-columns:1fr 1fr; gap:34px; z-index:3; }
  .split-card { border:1px solid var(--line); border-radius:20px; min-height:430px; padding:34px; background:linear-gradient(160deg,rgba(29,29,34,.92),rgba(12,12,14,.94)); }
  .split-card:first-child { border-color:rgba(255,122,24,.45); }
  .split-label { font:600 17px/1 "SF Mono",Menlo,monospace; letter-spacing:.14em; color:var(--orange-2); }
  .split-item { margin-top:28px; color:#ddd; font-size:34px; line-height:1.35; display:flex; gap:14px; }
  .split-item::before { content:""; width:8px; height:8px; border-radius:50%; background:var(--orange); margin-top:17px; flex:0 0 auto; }
  .connector { position:absolute; left:50%; top:530px; width:90px; margin-left:-45px; border-top:1px dashed rgba(255,178,94,.6); z-index:4; }

  .predict-card { position:absolute; right:100px; top:300px; width:720px; border:1px solid rgba(255,255,255,.18); border-radius:20px; background:linear-gradient(160deg,rgba(31,31,36,.95),rgba(13,13,15,.95)); padding:34px; z-index:3; box-shadow:0 32px 80px rgba(0,0,0,.45); }
  .predict-input { border:1px solid rgba(255,255,255,.18); border-radius:12px; background:#101013; padding:22px 24px; font-size:38px; color:#f4f4f4; display:flex; gap:4px; align-items:center; }
  .predict-input .cursor { width:2px; height:42px; background:var(--orange-2); box-shadow:0 0 12px var(--orange); }
  .suggestion { position:absolute; right:70px; top:560px; border:1px solid rgba(255,122,24,.5); background:linear-gradient(160deg,rgba(255,122,24,.24),rgba(40,22,14,.92)); color:var(--orange-2); font-size:50px; font-weight:700; padding:18px 34px; border-radius:0 14px 14px 14px; z-index:4; box-shadow:0 0 40px rgba(255,122,24,.22); }
  .predict-line { position:absolute; left:1010px; top:500px; width:760px; height:230px; z-index:2; }
  .predict-line path { fill:none; stroke:url(#orangeLine); stroke-width:4; filter:drop-shadow(0 0 12px rgba(255,122,24,.55)); }
  .predict-label { position:absolute; right:120px; top:680px; font-size:22px; color:var(--muted); z-index:4; }

  .graph-wrap { position:absolute; left:118px; right:118px; top:470px; height:300px; z-index:2; }
  .graph-wrap svg { width:100%; height:100%; overflow:visible; }
  .graph-wrap path { fill:none; stroke:url(#orangeLine); stroke-width:5; stroke-linecap:round; filter:drop-shadow(0 0 14px rgba(255,122,24,.55)); }
  .graph-wrap line { stroke:rgba(255,255,255,.55); stroke-width:2; }
  .graph-labels { position:absolute; left:118px; right:118px; top:790px; display:flex; justify-content:space-between; color:var(--muted); font:600 18px/1 "SF Mono",Menlo,monospace; letter-spacing:.08em; }

  .chapter-big { position:absolute; left:110px; top:260px; font:800 300px/.8 "SF Mono",Menlo,monospace; color:var(--orange); letter-spacing:-.12em; text-shadow:0 0 80px rgba(255,122,24,.25); }
  .quote-mark { position:absolute; left:110px; top:160px; color:var(--orange); font-size:180px; line-height:1; opacity:.35; }

  #stage.theme-light {
    --bg:#f5eedf; --panel:#fffaf1; --panel-2:#f2e8d7; --ink:#1e1a16; --muted:#746b60;
    --orange:#c8442e; --orange-2:#e06743; --line:rgba(30,26,22,.18); color:var(--ink);
  }
  #stage.theme-light .wash { background:
    radial-gradient(circle at 78% 10%,rgba(200,68,46,.10),transparent 32%),
    radial-gradient(circle at 12% 82%,rgba(47,160,140,.07),transparent 34%),
    linear-gradient(135deg,#f7f0e2 0%,#f1e7d4 55%,#f8f2e6 100%); filter:none; }
  #stage.theme-light .grid { opacity:.035; background-image:linear-gradient(rgba(30,26,22,.3) 1px,transparent 1px),linear-gradient(90deg,rgba(30,26,22,.3) 1px,transparent 1px); }
  #stage.theme-light .grain { opacity:.09; mix-blend-mode:multiply; }
  #stage.theme-light .topbar { color:rgba(30,26,22,.64); }
  #stage.theme-light .chapter { color:var(--orange); }
  #stage.theme-light .kicker { color:var(--orange); }
  #stage.theme-light .caption { color:var(--ink); text-shadow:0 2px 18px rgba(245,238,223,.82); }
  #stage.theme-light .caption::before { background:linear-gradient(180deg,transparent,rgba(245,238,223,.9)); }
  #stage.theme-light .line em { color:var(--orange); }
  #stage.theme-light .subline,
  #stage.theme-light .card .note,
  #stage.theme-light .predict-label,
  #stage.theme-light .graph-labels { color:var(--muted); }
  #stage.theme-light .hero-card,
  #stage.theme-light .card,
  #stage.theme-light .split-card,
  #stage.theme-light .predict-card {
    background:linear-gradient(160deg,rgba(255,250,241,.98),rgba(242,232,214,.96));
    border-color:var(--line);
    box-shadow:0 28px 70px rgba(74,54,30,.11);
  }
  #stage.theme-light .hero-card .input-line { background:#f7efdf; border-color:var(--line); }
  #stage.theme-light .card.accent { background:linear-gradient(160deg,rgba(200,68,46,.1),rgba(255,250,241,.98)); border-color:rgba(200,68,46,.35); }
  #stage.theme-light .chip { border-color:rgba(200,68,46,.32); background:rgba(200,68,46,.06); color:var(--orange); }
  #stage.theme-light .image-panel img { filter:saturate(.92) contrast(1.02) brightness(1); }
  #stage.theme-light .image-panel::after { background:
    linear-gradient(90deg,var(--bg) 0%,rgba(245,238,223,.88) 18%,rgba(245,238,223,.1) 70%,rgba(245,238,223,.18) 100%),
    linear-gradient(0deg,rgba(245,238,223,.7),transparent 32%); }
  #stage.theme-light .split-card:first-child { border-color:rgba(200,68,46,.4); }
  #stage.theme-light .split-item { color:var(--ink); }
  #stage.theme-light .predict-input { background:#f7efdf; border-color:var(--line); color:var(--ink); }
  #stage.theme-light .suggestion { color:#8f2d1e; background:linear-gradient(160deg,rgba(200,68,46,.16),rgba(255,250,241,.95)); border-color:rgba(200,68,46,.38); }
  #stage.theme-light .line-glow path,
  #stage.theme-light .predict-line path,
  #stage.theme-light .graph-wrap path { filter:drop-shadow(0 0 8px rgba(200,68,46,.22)); }
  #stage.theme-light .graph-wrap line { stroke:rgba(30,26,22,.35); }
  #stage.theme-light .question-mark { -webkit-text-stroke:2px rgba(200,68,46,.18); }
  #stage.theme-light .corner { border-color:rgba(200,68,46,.35); }
  #stage.theme-light .progress { background:rgba(30,26,22,.08); }
  #stage.theme-light .progress > i { background:linear-gradient(90deg,#c8442e,#e59a44); box-shadow:none; }
  #stage.theme-light .scene[data-type="question"] .lines,
  #stage.theme-light .scene[data-type="statement"] .lines,
  #stage.theme-light .scene[data-type="hero"] .lines {
    left:50%; transform:translate(-50%,-55%); text-align:center; width:min(1400px,86%);
  }
  #stage.theme-light .scene[data-type="hero"] .lines { width:min(1200px,70%); }
  #stage.theme-light .scene[data-type="question"] .rule,
  #stage.theme-light .scene[data-type="statement"] .rule { margin-left:auto; margin-right:auto; }
  #stage.theme-light .scene[data-type="question"] .subline,
  #stage.theme-light .scene[data-type="statement"] .subline { margin-left:auto; margin-right:auto; }
  #stage.theme-light .caption {
    bottom:34px; width:max-content; max-width:min(1540px,90%);
    padding:16px 28px; border-radius:7px; background:#1b1815; color:#fff;
    font-size:32px; font-weight:500; line-height:1.45; text-shadow:none;
    box-shadow:0 14px 36px rgba(30,26,22,.18);
  }
  #stage.theme-light .caption::before { display:none; }
  #stage.theme-light .scene[data-type="statement"] .lines {
    width:min(1120px,74%); padding:46px 58px; border-radius:18px;
    background:#1b1815; color:#f5f1e9; box-shadow:0 26px 60px rgba(30,26,22,.16);
  }
  #stage.theme-light .scene[data-type="statement"] .line { color:#f5f1e9; font-size:82px; }
  #stage.theme-light .scene[data-type="statement"] .subline { color:rgba(255,255,255,.66); }
</style>
</head>
<body>
<div id="stage" class="${theme === 'light' ? 'theme-light' : 'theme-dark'}">
  <div class="wash"></div>
  <div class="grid"></div>
  <div class="grain"></div>
  <div class="topbar"><span class="brand"><span class="dot"></span>${theme === 'light' ? 'AI 信息差 · 01' : 'OPENSTUDIO / AI 信息差 · 01'}</span><span class="chapter" id="chapter"></span></div>
  <div class="corner tl"></div><div class="corner tr"></div><div class="corner bl"></div><div class="corner br"></div>
  <div id="scenes"></div>
  <div class="caption" id="caption"></div>
  <div class="progress"><i id="progress"></i></div>
</div>
<script>
(() => {
  const data = ${safeJson};
  const stage = document.getElementById('stage');
  const scenesHost = document.getElementById('scenes');
  const captionEl = document.getElementById('caption');
  const chapterEl = document.getElementById('chapter');
  const progressEl = document.getElementById('progress');
  const params = new URLSearchParams(location.search);
  const initialTime = Number(params.get('t') || 0);
  const paused = params.get('paused') === '1';
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const easeOut = x => 1 - Math.pow(1 - clamp(x), 3);
  const easeInOut = x => { x = clamp(x); return x < .5 ? 4*x*x*x : 1 - Math.pow(-2*x+2,3)/2; };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const lineHtml = lines => lines.map((line, i) => '<div class="line" data-line="' + i + '">' + esc(line) + '</div>').join('');
  const sublineHtml = text => text ? '<div class="subline" data-reveal>' + esc(text) + '</div>' : '';
  const make = (tag, cls, html) => { const el = document.createElement(tag); if (cls) el.className = cls; if (html !== undefined) el.innerHTML = html; return el; };
  const gradientDefs = '<svg width="0" height="0" style="position:absolute"><defs><linearGradient id="orangeLine" x1="0" x2="1"><stop offset="0" stop-color="#ff5a1f"/><stop offset=".55" stop-color="#ff9a32"/><stop offset="1" stop-color="#ffd08a"/></linearGradient></defs></svg>';
  stage.insertAdjacentHTML('afterbegin', gradientDefs);

  function buildScene(shot, index) {
    const v = shot.visual || {};
    const scene = make('div', 'scene');
    scene.dataset.type = v.type || 'statement';
    const world = make('div', 'world');
    scene.appendChild(world);
    const kicker = '<div class="kicker">' + esc(shot.kicker || 'OPENSTUDIO · FIELD NOTE') + '</div>';
    const lines = v.lines || [];
    if (v.type === 'hero') {
      world.innerHTML = '<div class="lines image-lines">' + kicker + lineHtml(lines) + sublineHtml(v.subline) + '<div class="rule"></div></div>' +
        '<div class="hero-card"><div class="card-label">LIVE INPUT / 你的日常</div><div class="input-line"><span id="heroInput' + index + '"></span><span class="caret"></span></div><div class="chips">' +
        (v.labels || []).map(label => '<span class="chip">' + esc(label) + '</span>').join('') + '</div></div>' +
        '<svg class="line-glow" viewBox="0 0 1780 220" preserveAspectRatio="none"><path d="M0 150 C180 120 220 165 360 145 S540 105 700 130 S880 160 1030 120 S1240 72 1400 92 S1600 120 1780 82"/></svg>';
    } else if (v.type === 'question') {
      world.innerHTML = '<div class="question-mark">?</div><div class="lines"><div class="kicker">' + esc(shot.chapter || 'QUESTION') + '</div>' + lineHtml(lines) + sublineHtml(v.subline) + '<div class="rule"></div></div>';
    } else if (v.type === 'cards') {
      world.innerHTML = '<div class="lines" style="top:31%;width:1100px;transform:none">' + kicker + lineHtml(lines) + sublineHtml(v.subline) + '</div><div class="cards">' +
        (v.terms || []).map((term, i) => '<div class="card ' + (i === 0 ? 'accent' : '') + '"><div class="num">0' + (i+1) + ' / NOTE</div><div class="term">' + esc(term) + '</div><div class="note">同一个机制的不同说法</div></div>').join('') + '</div>';
    } else if (v.type === 'library' || v.type === 'student') {
      world.innerHTML = '<div class="image-panel"><img data-image src="' + esc(v.image || '') + '" alt=""></div><div class="lines image-lines">' + kicker + lineHtml(lines) + sublineHtml(v.subline) + '<div class="rule"></div></div>';
    } else if (v.type === 'split') {
      world.innerHTML = '<div class="lines" style="top:17%;width:1300px;transform:none">' + kicker + lineHtml(lines) + sublineHtml(v.subline) + '</div><div class="split-grid">' +
        '<div class="split-card"><div class="split-label">' + esc(v.leftLabel || '屏幕里') + '</div>' + (v.leftItems || []).map(x => '<div class="split-item">' + esc(x) + '</div>').join('') + '</div>' +
        '<div class="split-card"><div class="split-label">' + esc(v.rightLabel || '现实里') + '</div>' + (v.rightItems || []).map(x => '<div class="split-item">' + esc(x) + '</div>').join('') + '</div></div><div class="connector"></div>';
    } else if (v.type === 'predict') {
      world.innerHTML = '<div class="lines" style="top:13%;width:900px;transform:none">' + kicker + lineHtml(lines) + sublineHtml(v.subline) + '</div>' +
        '<div class="predict-card"><div class="predict-input"><span>' + esc(v.input || '今天天气') + '</span><span class="cursor"></span></div><div class="card-label" style="margin-top:20px;color:#8a857d;font:600 17px/1 SF Mono,monospace;letter-spacing:.1em">AI COMPLETION / 猜下一个字</div></div>' +
        '<div class="predict-label">它不是查答案，是在接话</div><div class="suggestion" data-suggestion>' + esc(v.suggestion || '不错') + '</div>' +
        '<svg class="predict-line" viewBox="0 0 720 230" preserveAspectRatio="none"><path d="M10 195 C176 195 170 70 330 72 S528 152 710 32"/></svg>';
    } else if (v.type === 'line') {
      world.innerHTML = '<div class="lines" style="top:16%;width:1200px;transform:none">' + kicker + lineHtml(lines) + sublineHtml(v.subline) + '</div>' +
        '<div class="graph-wrap"><svg viewBox="0 0 1680 300" preserveAspectRatio="none"><path data-graph d="M0 220 C120 150 210 170 330 150 S470 96 620 122 S780 190 900 140 S1080 54 1220 78 S1450 165 1680 92"/></svg></div>' +
        '<div class="graph-labels"><span>INPUT / 你说的</span><span>MODEL / 见过的模式</span><span>OUTPUT / 接下去的话</span></div>';
    } else {
      world.innerHTML = '<div class="lines">' + kicker + lineHtml(lines) + sublineHtml(v.subline) + '<div class="rule"></div></div>';
    }
    const refs = {
      lines: [...world.querySelectorAll('[data-line]')],
      reveals: [...world.querySelectorAll('[data-reveal]')],
      cards: [...world.querySelectorAll('.card')],
      splits: [...world.querySelectorAll('.split-card')],
      image: world.querySelector('[data-image]'),
      graph: world.querySelector('[data-graph]'),
      suggestion: world.querySelector('[data-suggestion]'),
      scene,
      world,
    };
    if (refs.graph) refs.graphLength = refs.graph.getTotalLength ? refs.graph.getTotalLength() : 1800;
    const heroInput = world.querySelector('#heroInput' + index);
    if (heroInput) heroInput.textContent = '';
    return refs;
  }

  const refs = data.shots.map(buildScene);
  refs.forEach(ref => scenesHost.appendChild(ref.scene));
  const imageSources = [...new Set(data.shots.map(s => s.visual && s.visual.image).filter(Boolean))];
  const imageReady = Promise.all(imageSources.map(src => new Promise(resolve => { const img = new Image(); img.onload = () => resolve(); img.onerror = () => resolve(); img.src = src; })));

  function setActive(index) {
    refs.forEach((ref, i) => ref.scene.classList.toggle('on', i === index));
  }

  let activeIndex = -1;
  function frame(t) {
    const time = clamp(Number(t) || 0, 0, Math.max(0, data.duration - .0001));
    let index = data.shots.findIndex(shot => time >= shot.t0 && time < shot.t1);
    if (index < 0) index = data.shots.length - 1;
    const shot = data.shots[index], ref = refs[index];
    if (index !== activeIndex) { setActive(index); activeIndex = index; }
    const local = time - shot.t0, dur = Math.max(.001, shot.t1 - shot.t0), p = clamp(local / dur);
    const enter = easeOut(clamp(local / .38)), exit = easeOut(clamp((dur - local) / .34));
    ref.scene.style.opacity = String(Math.min(enter, exit));
    ref.world.style.transform = 'scale(' + (1.003 + .006 * p).toFixed(4) + ')';
    const activeCue = Array.isArray(shot.visual.cues)
      ? shot.visual.cues.find(cue => time >= cue.t0 && time < cue.t1)
      : null;
    captionEl.textContent = activeCue ? activeCue.text : (shot.caption || '');
    chapterEl.textContent = shot.chapter || (shot.kicker || '');
    progressEl.style.width = (time / data.duration * 100).toFixed(3) + '%';
    ref.lines.forEach((line, i) => {
      const e = easeOut(clamp((local - .08 - i * .11) / .52));
      line.style.opacity = String(e);
      line.style.transform = 'translateY(' + ((1 - e) * 34).toFixed(2) + 'px)';
    });
    ref.reveals.forEach((el, i) => {
      const e = easeOut(clamp((local - .25 - i * .09) / .55));
      el.style.opacity = String(e);
      el.style.transform = 'translateY(' + ((1 - e) * 20).toFixed(2) + 'px)';
    });
    ref.cards.forEach((card, i) => {
      const e = easeOut(clamp((local - .18 - i * .1) / .55));
      card.style.opacity = String(e);
      card.style.transform = 'translateY(' + ((1 - e) * 46).toFixed(2) + 'px) scale(' + (.97 + .03 * e).toFixed(4) + ')';
    });
    ref.splits.forEach((card, i) => {
      const e = easeOut(clamp((local - .16 - i * .12) / .5));
      card.style.opacity = String(e);
      card.style.transform = 'translateX(' + ((1 - e) * (i ? 42 : -42)).toFixed(2) + 'px)';
    });
    if (ref.image) {
      ref.image.style.transform = 'scale(' + (1.07 - .05 * p).toFixed(4) + ') translateY(' + (-1.5 * p).toFixed(3) + '%)';
    }
    if (ref.graph) {
      ref.graph.style.strokeDasharray = String(ref.graphLength);
      ref.graph.style.strokeDashoffset = String(ref.graphLength * (1 - easeInOut(clamp((local - .18) / 1.25))));
    }
    if (ref.suggestion) {
      const e = easeOut(clamp((local - .7) / .45));
      ref.suggestion.style.opacity = String(e);
      ref.suggestion.style.transform = 'scale(' + (.82 + .18 * e).toFixed(4) + ')';
    }
    const heroInput = ref.world.querySelector('[id^="heroInput"]');
    if (heroInput) {
      const labels = shot.visual.labels || [];
      const visible = labels.map((x, i) => local > .45 + i * .28 ? x : '').filter(Boolean);
      heroInput.textContent = visible.join(' · ');
    }
  }

  window.film = {
    width: data.width,
    height: data.height,
    duration: data.duration,
    frame,
    ready: Promise.all([document.fonts ? document.fonts.ready : Promise.resolve(), imageReady]),
  };
  setActive(0);
  window.__OPENSTUDIO_PREVIEW_BRIDGE__ = true;
  const previewId = params.get('preview_id');
  const previewFps = Math.max(1, Number(data.fps) || 30);
  let previewTime = clamp(Number.isFinite(initialTime) ? initialTime : 0, 0, Math.max(0, data.duration - .0001));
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
    frame(previewTime);
    sendPreviewState();
  };
  const playPreview = () => {
    if (previewTime >= data.duration - .001) previewTime = 0;
    previewPlaying = true;
    previewLast = performance.now();
    sendPreviewState();
  };
  const pausePreview = () => {
    previewPlaying = false;
    sendPreviewState();
  };
  window.addEventListener('message', (event) => {
    if (event.source !== parent) return;
    const message = event.data;
    if (!message || message.channel !== 'openstudio-preview' || message.id !== previewId) return;
    if (message.action === 'play') {
      playPreview();
    } else if (message.action === 'pause') {
      pausePreview();
    } else if (message.action === 'seek') {
      previewPlaying = false;
      seekPreview(message.time);
    } else if (message.action === 'step') {
      previewPlaying = false;
      seekPreview(previewTime + (Number(message.delta) || 0) / previewFps);
    }
  });
  window.__openstudioPreview = {
    play: playPreview,
    pause: pausePreview,
    seek: seekPreview,
    state: () => ({ currentTime: previewTime, duration: data.duration, playing: previewPlaying, fps: previewFps }),
  };
  frame(previewTime);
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
        frame(previewTime);
        sendPreviewState();
        requestAnimationFrame(previewLoop);
        return;
      }
      previewTime = next;
      frame(previewTime);
      sendPreviewState();
      requestAnimationFrame(previewLoop);
    };
    requestAnimationFrame(previewLoop);
  } else if (!window.__OPENSTUDIO_RENDER__ && !window.filmHost && !paused) {
    window.__OPENSTUDIO_PREVIEW_LOOP__ = true;
    const start = performance.now();
    const loop = () => {
      frame(((performance.now() - start) / 1000) % data.duration);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }
})();
</script>
</body>
</html>`;
}
