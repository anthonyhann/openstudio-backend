import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const now = () => new Date().toISOString();
export const uid = () => randomUUID();
export const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export async function ensureDir(path: string) {
  await fs.mkdir(path, { recursive: true });
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export async function readJsonOrNull<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

export async function writeAtomic(path: string, data: string | Uint8Array, mode = 0o600) {
  await ensureDir(dirname(path));
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, data, { mode });
  await fs.rename(temp, path);
}

export async function writeJson(path: string, value: unknown) {
  await writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function hashFile(path: string) {
  return sha256(await fs.readFile(path));
}

export function inside(root: string, target: string) {
  const a = resolve(root);
  const b = resolve(target);
  return b === a || b.startsWith(a + sep);
}

export function safePart(value: string, fallback = 'item') {
  const out = value
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90);
  return out || fallback;
}

export async function run(
  command: string,
  args: string[],
  options: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {},
) {
  const result = await exec(command, args, {
    cwd: options.cwd,
    timeout: options.timeout ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: options.env ?? process.env,
  });
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
}

export async function exists(path: string) {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}

export async function readText(path: string, fallback = '') {
  try {
    return await fs.readFile(path, 'utf8');
  } catch {
    return fallback;
  }
}

export async function copyTree(source: string, target: string) {
  await fs.cp(source, target, { recursive: true, force: true });
}

export function clockSeconds(value: number) {
  return Math.round(value * 1000) / 1000;
}

export function joinUrl(base: string, path: string) {
  return `${base.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;
}

export function projectMediaPath(root: string, relative: string) {
  const target = join(root, relative);
  if (!inside(root, target)) throw new Error('path escapes project');
  return target;
}
