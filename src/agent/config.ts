import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { getSecret, setSecret } from '../secrets.js';
import { ensureDir, now, readJson, writeJson } from '../util.js';

type StoredAgentConfig = {
  version: 1;
  baseUrl?: string;
  model?: string;
  updatedAt?: string;
};

export type AgentConfigView = {
  schema: 'openstudio.agent-config/1';
  configured: boolean;
  baseUrl: string;
  model: string;
  keyConfigured: boolean;
  source: 'environment' | 'settings' | 'mixed' | 'none';
  updatedAt: string | null;
};

export type ResolvedAgentConfig = AgentConfigView & {
  apiKey: string | null;
  chatCompletionsUrl: string;
};

function configFile() {
  return (
    process.env.OPENSTUDIO_AGENT_CONFIG ??
    join(process.env.OPENSTUDIO_HOME ?? join(homedir(), '.openstudio'), 'agent.json')
  );
}

async function storedConfig() {
  return readJson<StoredAgentConfig>(configFile(), { version: 1 });
}

function cleanBaseUrl(value: string | undefined) {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return '';
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw Object.assign(new Error('agent base URL must be a valid http(s) URL'), { statusCode: 400 });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw Object.assign(new Error('agent base URL must use http or https'), { statusCode: 400 });
  }
  return trimmed.replace(/\/+$/, '');
}

function chatCompletionsUrl(baseUrl: string) {
  return /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
}

async function apiKey() {
  return (
    (await getSecret('OPENSTUDIO_AGENT_API_KEY')) ??
    process.env.OPENAI_API_KEY?.trim() ??
    null
  );
}

export async function readAgentConfig(): Promise<ResolvedAgentConfig> {
  const stored = await storedConfig();
  const envUrl = cleanBaseUrl(
    process.env.OPENSTUDIO_AGENT_BASE_URL ?? process.env.OPENAI_BASE_URL,
  );
  const envModel = (process.env.OPENSTUDIO_AGENT_MODEL ?? process.env.OPENAI_MODEL ?? '').trim();
  const storedUrl = cleanBaseUrl(stored.baseUrl);
  const storedModel = stored.model?.trim() ?? '';
  const baseUrl = envUrl || storedUrl;
  const model = envModel || storedModel;
  const key = await apiKey();
  const source: AgentConfigView['source'] =
    envUrl || envModel
      ? storedUrl || storedModel
        ? 'mixed'
        : 'environment'
      : storedUrl || storedModel
        ? 'settings'
        : 'none';
  return {
    schema: 'openstudio.agent-config/1',
    configured: Boolean(baseUrl && model),
    baseUrl,
    model,
    keyConfigured: Boolean(key),
    source,
    updatedAt: stored.updatedAt ?? null,
    apiKey: key,
    chatCompletionsUrl: baseUrl ? chatCompletionsUrl(baseUrl) : '',
  };
}

export async function publicAgentConfig(): Promise<AgentConfigView> {
  const { apiKey: _apiKey, chatCompletionsUrl: _url, ...view } = await readAgentConfig();
  return view;
}

export async function updateAgentConfig(input: {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}) {
  const stored = await storedConfig();
  const next: StoredAgentConfig = {
    ...stored,
    version: 1,
  };
  let changed = false;
  if (input.baseUrl !== undefined) {
    next.baseUrl = cleanBaseUrl(input.baseUrl);
    changed = true;
  }
  if (input.model !== undefined) {
    next.model = input.model.trim();
    changed = true;
  }
  if (input.apiKey !== undefined) {
    await setSecret('OPENSTUDIO_AGENT_API_KEY', input.apiKey);
  }
  if (changed) {
    next.updatedAt = now();
    await ensureDir(dirname(configFile()));
    await writeJson(configFile(), next);
  }
  return publicAgentConfig();
}
