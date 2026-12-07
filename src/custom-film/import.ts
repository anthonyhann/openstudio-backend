import { posix } from 'node:path';
import { decodePayload } from '../decode.js';

const MAX_FILES = 600;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const MAX_INLINE_BYTES = 2 * 1024 * 1024;

type ImportFileInput = { path?: string; base64?: string };

export type CanvasImportReport = {
  schema: 'openstudio.canvas-import/1';
  entry: string;
  root: string;
  runtime: 'film-frame' | 'canvas-renderAt' | 'canvas-seek' | 'unknown';
  metadata: {
    width: number;
    height: number;
    fps: number;
    duration: number;
    sources: string[];
  };
  html: string;
  files: Array<{ path: string; bytes: number }>;
  inlined: string[];
  warnings: string[];
};

function bad(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function normalizePath(value: string) {
  let path = value.replace(/\\/g, '/').replace(/^\.\//, '');
  path = path.replace(/^\/+/, '');
  path = posix.normalize(path);
  if (!path || path === '.' || path.startsWith('../') || path.includes('/../')) {
    throw bad(`invalid import path: ${value}`);
  }
  return path;
}

function stripRoot(paths: string[], requestedRoot?: string) {
  const roots = paths.map((path) => path.split('/')[0] ?? '');
  const inferred =
    roots.length > 1 && roots.every((root) => root === roots[0]) ? roots[0] : '';
  const root = requestedRoot?.trim() || inferred;
  if (!root) return { root: '', paths };
  const stripped = paths.map((path) => {
    if (path === root) return path;
    if (path.startsWith(`${root}/`)) return path.slice(root.length + 1);
    return path;
  });
  return { root, paths: stripped };
}

function findCaseInsensitive(map: Map<string, Buffer>, value: string) {
  const lower = value.toLowerCase();
  for (const key of map.keys()) {
    if (key.toLowerCase() === lower) return key;
  }
  return null;
}

function resolveRef(
  raw: string,
  baseDir: string,
  map: Map<string, Buffer>,
  root: string,
) {
  let ref = raw.trim();
  if (!ref || /^(?:data:|https?:|blob:|mailto:|#)/i.test(ref)) return null;
  ref = ref.split(/[?#]/)[0] ?? '';
  try {
    ref = decodeURIComponent(ref);
  } catch {
    // Keep malformed percent escapes as-is and let the lookup fail explicitly.
  }
  let candidate = ref.replace(/\\/g, '/');
  if (candidate.startsWith('/')) {
    candidate = candidate.slice(1);
    if (root && candidate.startsWith(`demos/${root}/`)) {
      candidate = candidate.slice(`demos/${root}/`.length);
    }
  } else {
    candidate = posix.join(baseDir, candidate);
  }
  candidate = posix.normalize(candidate);
  if (!candidate || candidate === '.' || candidate.startsWith('../')) return null;
  if (map.has(candidate)) return { path: candidate, bytes: map.get(candidate)! };
  const insensitive = findCaseInsensitive(map, candidate);
  return insensitive
    ? { path: insensitive, bytes: map.get(insensitive)! }
    : null;
}

function escapeInlineScript(value: string) {
  return value.replace(/<\/script/gi, '<\\/script');
}

function inlineScripts(
  html: string,
  baseDir: string,
  map: Map<string, Buffer>,
  root: string,
  inlined: string[],
  warnings: string[],
) {
  const pattern =
    /<script\b([^>]*?)\bsrc\s*=\s*(["'])(.*?)\2([^>]*)>\s*<\/script>/gis;
  return html.replace(pattern, (match, before: string, _quote: string, src: string, after: string) => {
    const resolved = resolveRef(src, baseDir, map, root);
    if (!resolved) {
      warnings.push(`脚本未找到，保留原引用：${src}`);
      return match;
    }
    if (resolved.bytes.length > MAX_INLINE_BYTES) {
      warnings.push(`脚本超过 2 MB，未内联：${resolved.path}`);
      return match;
    }
    const attrs = `${before} ${after}`;
    const module = /\btype\s*=\s*(["'])module\1/i.test(attrs);
    const content = resolved.bytes.toString('utf8');
    if (/\bimport\s*(?:\(|['"]|\{|\*|[\w$]+\s+from\b)/u.test(content)) {
      warnings.push(`脚本包含模块依赖，已内联但未展开 import：${resolved.path}`);
    }
    inlined.push(resolved.path);
    return `<script${module ? ' type="module"' : ''}>${escapeInlineScript(content)}</script>`;
  });
}

function inlineStyles(
  html: string,
  baseDir: string,
  map: Map<string, Buffer>,
  root: string,
  inlined: string[],
  warnings: string[],
) {
  const pattern = /<link\b([^>]*?)\bhref\s*=\s*(["'])(.*?)\2([^>]*)>/gis;
  return html.replace(pattern, (match, before: string, _quote: string, href: string, after: string) => {
    if (!/\brel\s*=\s*(["'])stylesheet\1/i.test(`${before} ${after}`)) return match;
    const resolved = resolveRef(href, baseDir, map, root);
    if (!resolved) {
      warnings.push(`样式未找到，保留原引用：${href}`);
      return match;
    }
    if (resolved.bytes.length > MAX_INLINE_BYTES) {
      warnings.push(`样式超过 2 MB，未内联：${resolved.path}`);
      return match;
    }
    inlined.push(resolved.path);
    return `<style>${resolved.bytes.toString('utf8').replace(/<\/style/gi, '<\\/style')}</style>`;
  });
}

function inlineJsonFetches(
  html: string,
  baseDir: string,
  map: Map<string, Buffer>,
  root: string,
  inlined: string[],
  warnings: string[],
) {
  const pattern = /fetch\(\s*(["'])([^"']+\.json)\1\s*\)/gi;
  return html.replace(pattern, (match, _quote: string, ref: string) => {
    const resolved = resolveRef(ref, baseDir, map, root);
    if (!resolved) return match;
    const raw = resolved.bytes.toString('utf8');
    try {
      const json = JSON.parse(raw);
      inlined.push(resolved.path);
      const safeJson = JSON.stringify(json).replace(/</g, '\\u003c');
      const safeText = JSON.stringify(raw).replace(/</g, '\\u003c');
      return `Promise.resolve({ ok: true, status: 200, json: async () => (${safeJson}), text: async () => (${safeText}) })`;
    } catch {
      warnings.push(`JSON 无法解析，未内联：${resolved.path}`);
      return match;
    }
  });
}

function rewriteAbsolutePaths(html: string, map: Map<string, Buffer>, root: string) {
  let output = html;
  if (root) output = output.split(`/demos/${root}/`).join('./');
  if ([...map.keys()].some((path) => path.startsWith('assets/'))) {
    output = output.split('/assets/').join('assets/');
  }
  if ([...map.keys()].some((path) => path.startsWith('node_modules/'))) {
    output = output.split('/node_modules/').join('node_modules/');
  }
  output = output.replace(
    /(["'])\/([^"'<>\\s]+)\1/g,
    (match: string, quote: string, value: string) => {
      let candidate: string;
      try {
        candidate = normalizePath(value);
      } catch {
        return match;
      }
      if (map.has(candidate)) return `${quote}./${candidate}${quote}`;
      if (root && candidate.startsWith(`demos/${root}/`)) {
        return `${quote}./${candidate.slice(`demos/${root}/`.length)}${quote}`;
      }
      return match;
    },
  );
  output = output.replace(
    /url\(\s*(["']?)\/([^)"']+)\1\s*\)/gi,
    (match: string, quote: string, value: string) => {
      let candidate: string;
      try {
        candidate = normalizePath(value);
      } catch {
        return match;
      }
      if (map.has(candidate)) return `url(${quote}./${candidate}${quote})`;
      return match;
    },
  );
  return output;
}

function detectRuntime(html: string): CanvasImportReport['runtime'] {
  if (/\bwindow\.film\b/.test(html)) return 'film-frame';
  if (/\bwindow\.renderAt\b/.test(html)) return 'canvas-renderAt';
  if (/\bwindow\.seek\b/.test(html)) return 'canvas-seek';
  return 'unknown';
}

function numericField(source: string, name: string) {
  const match = new RegExp(`\\b${name}\\s*:\\s*([0-9.]+)`, 'i').exec(source);
  return match ? Number(match[1]) : undefined;
}

function detectMetadata(html: string) {
  const sources: string[] = [];
  const demo = /window\.DEMO\s*=\s*\{([^}]*)\}/is.exec(html)?.[1] ?? '';
  if (demo) sources.push('window.DEMO');
  const end = /window\.END\s*=\s*([0-9.]+)/.exec(html)?.[1];
  if (end) sources.push('window.END');
  const fps = /window\.FPS\s*=\s*([0-9.]+)/.exec(html)?.[1];
  if (fps) sources.push('window.FPS');
  const dur = /\bdur\s*:\s*([0-9.]+)/.exec(html)?.[1];
  if (dur) sources.push('film.dur');
  const width = Math.round(numericField(demo, 'width') ?? 1920);
  const height = Math.round(numericField(demo, 'height') ?? 1080);
  const rate = Math.round(numericField(demo, 'fps') ?? Number(fps) ?? 30);
  const duration = Number(numericField(demo, 'duration') ?? Number(end) ?? Number(dur) ?? 10);
  return {
    width: Math.max(64, Math.min(4096, width)),
    height: Math.max(64, Math.min(4096, height)),
    fps: Math.max(1, Math.min(120, rate)),
    duration: Math.max(0.5, Math.min(600, Number.isFinite(duration) ? duration : 10)),
    sources,
  };
}

export function inspectCanvasImport(input: {
  files?: ImportFileInput[];
  entry?: string;
  root?: string;
}): CanvasImportReport {
  if (!Array.isArray(input.files) || !input.files.length) {
    throw bad('files are required');
  }
  if (input.files.length > MAX_FILES) {
    throw bad(`too many files: ${input.files.length} > ${MAX_FILES}`, 413);
  }
  const decoded: Array<{ path: string; bytes: Buffer }> = [];
  let total = 0;
  for (const file of input.files) {
    if (!file.path || !file.base64) throw bad('each import file requires path and base64');
    const path = normalizePath(file.path);
    if (path.startsWith('.git/')) continue;
    const bytes = Buffer.from(decodePayload(file.base64, MAX_FILE_BYTES));
    total += bytes.length;
    if (total > MAX_TOTAL_BYTES) throw bad('canvas import exceeds 48 MB', 413);
    decoded.push({ path, bytes });
  }
  if (!decoded.length) throw bad('no importable files remain');
  const stripped = stripRoot(decoded.map((file) => file.path), input.root);
  const map = new Map(
    decoded.map((file, index) => [stripped.paths[index]!, file.bytes] as const),
  );
  const rawEntry = input.entry?.trim()
    ? normalizePath(input.entry.trim())
    : '';
  const requestedEntry =
    stripped.root && rawEntry.startsWith(`${stripped.root}/`)
      ? rawEntry.slice(stripped.root.length + 1)
      : rawEntry;
  const entry =
    (requestedEntry && map.has(requestedEntry) ? requestedEntry : '') ||
    (map.has('index.html') ? 'index.html' : '') ||
    (map.has('film.html') ? 'film.html' : '') ||
    [...map.keys()].filter((path) => path.toLowerCase().endsWith('.html')).sort()[0];
  if (!entry) throw bad('no HTML entry found in the selected folder');
  const entryBytes = map.get(entry);
  if (!entryBytes) throw bad(`entry not found: ${entry}`);
  const baseDir = posix.dirname(entry) === '.' ? '' : posix.dirname(entry);
  const warnings: string[] = [];
  const inlined: string[] = [];
  let html = entryBytes.toString('utf8');
  html = inlineScripts(html, baseDir, map, stripped.root, inlined, warnings);
  html = inlineStyles(html, baseDir, map, stripped.root, inlined, warnings);
  html = inlineJsonFetches(html, baseDir, map, stripped.root, inlined, warnings);
  html = rewriteAbsolutePaths(html, map, stripped.root);
  const runtime = detectRuntime(html);
  if (runtime === 'unknown') {
    warnings.push('未检测到 window.film.frame / window.renderAt / window.seek；该工程不能进入逐帧渲染。');
  }
  const metadata = detectMetadata(html);
  if (!metadata.sources.length) {
    warnings.push('未检测到画幅/时长元数据；请安装前手动确认宽高、帧率和时长。');
  }
  if (inlined.length) {
    warnings.push(`已内联 ${inlined.length} 个本地脚本/样式/JSON 依赖。`);
  }
  return {
    schema: 'openstudio.canvas-import/1',
    entry,
    root: stripped.root,
    runtime,
    metadata,
    html,
    files: [...map.entries()]
      .filter(([path]) => path !== entry)
      .map(([path, bytes]) => ({ path, bytes: bytes.length }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    inlined: [...new Set(inlined)],
    warnings: [...new Set(warnings)],
  };
}
