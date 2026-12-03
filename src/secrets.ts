import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensureDir, writeJson } from './util.js';

function secretFile() {
  return (
    process.env.OPENSTUDIO_SECRETS_FILE ??
    join(process.env.OPENSTUDIO_HOME ?? join(homedir(), '.openstudio'), 'secrets.json')
  );
}

export const SECRET_NAMES = [
  'ELEVENLABS_API_KEY',
  'INWORLD_API_KEY',
  'CARTESIA_API_KEY',
  'DOUBAO_TTS_API_KEY',
  'AZURE_SPEECH_KEY',
  'AZURE_SPEECH_REGION',
  'GOOGLE_TTS_API_KEY',
  'OPENFILM_ACCOUNT_KEY',
  'OPENSTUDIO_AGENT_API_KEY',
] as const;

export type SecretName = (typeof SECRET_NAMES)[number];

async function readVault(): Promise<Record<string, string>> {
  try {
    const raw = JSON.parse(await fs.readFile(secretFile(), 'utf8')) as { keys?: Record<string, string> };
    return Object.fromEntries(
      Object.entries(raw.keys ?? {}).filter(([name, value]) => SECRET_NAMES.includes(name as SecretName) && typeof value === 'string'),
    );
  } catch {
    return {};
  }
}

export async function getSecret(name: SecretName): Promise<string | null> {
  const env = process.env[name]?.trim();
  if (env) return env;
  if (name === 'ELEVENLABS_API_KEY') {
    const legacy = process.env.OPENSTUDIO_ELEVENLABS_KEY?.trim();
    if (legacy) return legacy;
  }
  if (name === 'AZURE_SPEECH_KEY') {
    const legacy = process.env.OPENSTUDIO_AZURE_KEY?.trim();
    if (legacy) return legacy;
  }
  if (name === 'OPENSTUDIO_AGENT_API_KEY') {
    const legacy = process.env.OPENAI_API_KEY?.trim();
    if (legacy) return legacy;
  }
  const vault = await readVault();
  return vault[name]?.trim() || null;
}

export async function setSecret(name: SecretName, value: string) {
  if (!SECRET_NAMES.includes(name)) throw new Error('unsupported secret name');
  const vault = await readVault();
  const trimmed = value.trim();
  if (trimmed) vault[name] = trimmed;
  else delete vault[name];
  await ensureDir(dirname(secretFile()));
  await writeJson(secretFile(), { version: 1, keys: vault });
  await fs.chmod(secretFile(), 0o600).catch(() => undefined);
  return Boolean(trimmed);
}

export async function secretConfigured(name: SecretName) {
  return Boolean(await getSecret(name));
}
