import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensureDir, now, readJson, sha256, writeJson } from '../util.js';
import type { TemplateDocument, TemplateInspect } from './contract.js';

export type TemplateLibraryEntry = {
  schema: 'openstudio.template-library-entry/1';
  id: string;
  templateId: string;
  title: string;
  adapter: 'openmotion';
  filename: string;
  sourceHash: string;
  bytes: number;
  counts: TemplateInspect['counts'];
  importedAt: string;
  updatedAt: string;
};

export type TemplateLibraryRecord = {
  entry: TemplateLibraryEntry;
  document: TemplateDocument;
};

const ID_RE = /^om-[0-9a-f]{12}$/;

export function templateLibraryRoot() {
  return (
    process.env.OPENSTUDIO_TEMPLATE_LIBRARY ??
    join(process.env.OPENSTUDIO_HOME ?? join(homedir(), '.openstudio'), 'templates')
  );
}

function libraryRoot() {
  return templateLibraryRoot();
}

function normalizeEntryId(value: string) {
  const id = value.startsWith('openmotion:') ? value.slice('openmotion:'.length) : value;
  if (!ID_RE.test(id)) {
    throw Object.assign(new Error('invalid template library id'), { statusCode: 400 });
  }
  return id;
}

function entryDir(id: string) {
  return join(libraryRoot(), normalizeEntryId(id));
}

export async function listTemplateLibrary(): Promise<TemplateLibraryEntry[]> {
  const root = libraryRoot();
  let names: string[] = [];
  try {
    names = await fs.readdir(root);
  } catch {
    return [];
  }
  const entries: TemplateLibraryEntry[] = [];
  for (const name of names) {
    if (!ID_RE.test(name)) continue;
    try {
      const value = await readJson<unknown>(join(root, name, 'template.json'), null);
      if (!value) continue;
      const entry = value as TemplateLibraryEntry;
      if (entry.schema !== 'openstudio.template-library-entry/1') continue;
      if (entry.id !== name || entry.templateId !== `openmotion:${name}`) continue;
      entries.push(entry);
    } catch {
      // A corrupt library entry is omitted rather than guessed.
    }
  }
  return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 200);
}

export async function readTemplateLibraryRecord(templateId: string): Promise<TemplateLibraryRecord> {
  const id = normalizeEntryId(templateId);
  const dir = entryDir(id);
  const entryValue = await readJson<unknown>(join(dir, 'template.json'), null);
  const content = await fs.readFile(join(dir, 'template.md'), 'utf8').catch(() => '');
  if (!entryValue || !content) {
    throw Object.assign(new Error('template library entry not found'), { statusCode: 404 });
  }
  const entry = entryValue as TemplateLibraryEntry;
  if (
    entry.schema !== 'openstudio.template-library-entry/1' ||
    entry.id !== id ||
    entry.templateId !== `openmotion:${id}`
  ) {
    throw Object.assign(new Error('template library metadata is invalid'), { statusCode: 500 });
  }
  if (sha256(content) !== entry.sourceHash) {
    throw Object.assign(new Error('template library content hash does not match metadata'), {
      statusCode: 409,
    });
  }
  return {
    entry,
    document: { filename: entry.filename, content },
  };
}

export async function saveTemplateLibraryEntry(
  document: TemplateDocument,
  inspect: TemplateInspect,
): Promise<TemplateLibraryEntry> {
  if (inspect.status !== 'ready' || !inspect.source.sha256) {
    throw Object.assign(new Error('only a ready Motion.md template can be saved'), { statusCode: 409 });
  }
  const id = `om-${inspect.source.sha256.slice(0, 12)}`;
  const dir = entryDir(id);
  await ensureDir(dir);
  const at = now();
  const entry: TemplateLibraryEntry = {
    schema: 'openstudio.template-library-entry/1',
    id,
    templateId: `openmotion:${id}`,
    title: inspect.title,
    adapter: 'openmotion',
    filename: document.filename,
    sourceHash: inspect.source.sha256,
    bytes: Buffer.byteLength(document.content, 'utf8'),
    counts: inspect.counts,
    importedAt: at,
    updatedAt: at,
  };
  await fs.writeFile(join(dir, 'template.md'), document.content, { mode: 0o600 });
  await writeJson(join(dir, 'template.json'), entry);
  return entry;
}

export async function deleteTemplateLibraryEntry(value: string) {
  const id = normalizeEntryId(value);
  await fs.rm(entryDir(id), { recursive: true, force: true });
  return { deleted: true, id };
}
