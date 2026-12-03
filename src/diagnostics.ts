import { arch, platform, uptime } from 'node:os';
import { join } from 'node:path';
import { CONTRACT_VERSION } from './contract.js';
import type { ProjectStore } from './project-store.js';
import type { TaskQueue } from './task-queue.js';
import { exists, now, run } from './util.js';
import { publicAgentConfig } from './agent/config.js';
import { listTemplateLibrary, templateLibraryRoot } from './template-drivers/library.js';
import { providerStatuses } from './voice-providers.js';
import { asrStatus } from './asr.js';
import { voiceboxStatus } from './voicebox.js';

function appVersion() {
  return process.env.OPENSTUDIO_APP_VERSION?.trim() || '0.1.0';
}

async function commandVersion(command: string, args: string[]) {
  try {
    const { stdout } = await run(command, args, { timeout: 5_000 });
    return { available: true, version: stdout.split('\n')[0]?.trim() ?? '' };
  } catch (error) {
    return {
      available: false,
      error: error instanceof Error ? error.message.split('\n')[0] : String(error),
    };
  }
}

export async function collectDiagnostics(store: ProjectStore, tasks: TaskQueue) {
  const chrome = process.env.OPENSTUDIO_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const [chromeAvailable, ffmpeg, ffprobe, projects, templates, agent, providers, voicebox, asr] = await Promise.all([
    exists(chrome),
    commandVersion('ffmpeg', ['-version']),
    commandVersion('ffprobe', ['-version']),
    store.list(),
    listTemplateLibrary(),
    publicAgentConfig(),
    providerStatuses(),
    voiceboxStatus(),
    asrStatus(),
  ]);
  const voicesFile = process.env.OPENSTUDIO_VOICES_PATH?.trim() ?? '';
  const configuredCloud = providers.filter(
    (provider) => provider.id !== 'voicebox' && provider.configured,
  );
  const warnings: string[] = [];
  if (!chromeAvailable) warnings.push('Google Chrome is missing; deterministic preview/render will fail.');
  if (!ffmpeg.available) warnings.push('ffmpeg is missing; audio/render validation will fail.');
  if (!ffprobe.available) warnings.push('ffprobe is missing; media probing will fail.');
  if (!voicebox.available) warnings.push(`Local Voicebox is not ready: ${voicebox.error ?? voicebox.state}`);
  if (!asr.available) warnings.push(`Local ASR is not ready: ${asr.error ?? asr.state}`);
  if (!configuredCloud.length && !voicebox.available) warnings.push('No voice provider is ready.');
  if (!agent.configured) warnings.push('Built-in Agent model is not configured.');

  return {
    schema: 'openstudio.diagnostics/1',
    product: 'OpenStudio',
    version: appVersion(),
    contractVersion: CONTRACT_VERSION,
    generatedAt: now(),
    runtime: {
      platform: platform(),
      arch: arch(),
      node: process.version,
      pid: process.pid,
      uptimeSeconds: Math.round(uptime()),
    },
    paths: {
      dataDir: store.root,
      templateLibrary: templateLibraryRoot(),
      logsHint: process.env.OPENSTUDIO_LOG_DIR?.trim() || join(store.root, '..', 'logs'),
    },
    projects: { count: projects.length },
    templateLibrary: { count: templates.length },
    tools: {
      chrome: { path: chrome, available: chromeAvailable },
      ffmpeg,
      ffprobe,
    },
    agent: {
      configured: agent.configured,
      model: agent.model,
      baseUrl: agent.baseUrl,
      keyConfigured: agent.keyConfigured,
      source: agent.source,
    },
    voice: {
      voiceboxConnected: voicebox.available,
      voicebox: {
        configured: voicebox.configured,
        available: voicebox.available,
        state: voicebox.state,
        version: voicebox.version,
        url: voicebox.url,
        profiles: voicebox.profiles.length,
        models: voicebox.models
          .filter((model) => model.model_name.startsWith('qwen-tts'))
          .map((model) => ({
            name: model.model_name,
            downloaded: model.downloaded,
            downloading: model.downloading,
            loaded: Boolean(model.loaded),
            sizeMb: model.size_mb ?? null,
          })),
        bin: voicebox.bin ?? '',
        dataDir: voicebox.dataDir ?? '',
        modelsDir: voicebox.modelsDir ?? '',
        logPath: voicebox.logPath ?? '',
        error: voicebox.error ?? '',
      },
      asr: {
        available: asr.available,
        state: asr.state,
        engine: 'whisper.cpp',
        binary: asr.binary.path,
        binaryVersion: asr.binary.version,
        model: asr.model.id,
        modelPath: asr.model.path,
        modelAvailable: asr.model.available,
        modelBytes: asr.model.bytes,
        modelExpectedBytes: asr.model.expectedBytes,
        download: asr.download,
        error: asr.error ?? '',
      },
      voicesCatalog: voicesFile ? { path: voicesFile, available: await exists(voicesFile) } : null,
      providers: providers.map((provider) => ({
        id: provider.id,
        configured: provider.configured,
        adapter: provider.adapter,
        cloning: provider.cloning,
      })),
    },
    templates: {
      motiongitPackagesConfigured: Boolean(process.env.OPENSTUDIO_MOTIONGIT_PACKAGES),
      motiongitHelperConfigured: Boolean(process.env.OPENSTUDIO_MOTIONGIT_HELPER),
      openmotionRuntimeConfigured: Boolean(process.env.OPENSTUDIO_OPENMOTION_COMMAND),
    },
    tasks: tasks.status(),
    warnings,
  };
}
