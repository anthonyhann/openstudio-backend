import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { ContentPrediction, Platform } from './contract.js';
import { coverHash } from './covers.js';
import { type ProjectStore } from './project-store.js';
import { ensureDir, exists, now, readJson, safePart, sha256, uid, writeJson } from './util.js';

function hashTitle(title: string) {
  return sha256(`title\0${title}`);
}

export async function createPrediction(
  store: ProjectStore,
  id: string,
  input: { rubricVersion: string; confidence: string; prediction: Record<string, unknown> },
) {
  const manifest = await store.readManifest(id);
  const script = await store.readScript(id);
  const render = await store.readRender(id);
  const covers = await store.readCovers(id);
  const signoffs = await store.readSignoffs(id);
  if (!render?.outputHash) throw Object.assign(new Error('render the final video first'), { statusCode: 409 });
  if (!covers.selection) throw Object.assign(new Error('select a cover first'), { statusCode: 409 });
  const scriptHash = sha256(script);
  const cover = coverHash(covers.selection, covers.variants);
  const titleHash = hashTitle(manifest.title);
  const signed = signoffs.some(
    (signoff) =>
      signoff.boundRevision === manifest.currentRevision &&
      signoff.boundHashes.includes(render.outputHash) &&
      signoff.boundHashes.includes(cover),
  );
  if (!signed) {
    throw Object.assign(new Error('the current cut and cover need an owner signoff before a blind prediction'), {
      statusCode: 409,
    });
  }
  const probabilities = input.prediction.probabilities;
  if (probabilities !== undefined) {
    if (
      !probabilities ||
      typeof probabilities !== 'object' ||
      Array.isArray(probabilities) ||
      Object.values(probabilities as Record<string, unknown>).some((value) => !Number.isFinite(Number(value)))
    ) {
      throw Object.assign(new Error('prediction probabilities must be a bucket-to-percent object'), {
        statusCode: 400,
      });
    }
    const total = Object.values(probabilities as Record<string, unknown>)
      .map((value) => Number(value))
      .reduce((sum: number, value) => sum + value, 0);
    if (Math.abs(total - 100) > 0.01) {
      throw Object.assign(new Error('prediction probabilities must add up to 100'), { statusCode: 400 });
    }
  }
  const existing = await store.readContent(id);
  if (
    existing.prediction &&
    existing.prediction.scriptHash === scriptHash &&
    existing.prediction.videoHash === render.outputHash &&
    existing.prediction.coverHash === cover &&
    existing.prediction.titleHash === titleHash
  ) {
    throw Object.assign(new Error('a blind prediction is already locked for this exact cut'), { statusCode: 409 });
  }
  const prediction: ContentPrediction = {
    id: uid(),
    scriptHash,
    videoHash: render.outputHash,
    coverHash: cover,
    titleHash,
    rubricVersion: input.rubricVersion,
    confidence: input.confidence,
    prediction: input.prediction,
    immutableAt: now(),
  };
  await store.savePrediction(id, prediction);
  const dir = store.path(id, '.content', 'predictions');
  await ensureDir(dir);
  const body = `# ${manifest.title} — 盲预测\n\n` +
    `- Prediction ID: \`${prediction.id}\`\n` +
    `- Rubric: \`${prediction.rubricVersion}\`\n` +
    `- Confidence: ${prediction.confidence}\n` +
    `- Locked at: ${prediction.immutableAt}\n` +
    `- Script hash: \`${scriptHash}\`\n` +
    `- Video hash: \`${render.outputHash}\`\n` +
    `- Cover hash: \`${cover}\`\n` +
    `- Title hash: \`${titleHash}\`\n\n` +
    `## 预测\n\n\`\`\`json\n${JSON.stringify(input.prediction, null, 2)}\n\`\`\`\n`;
  await fs.writeFile(join(dir, `${prediction.id}.md`), body, { mode: 0o600 });
  return prediction;
}

export async function recordPublish(
  store: ProjectStore,
  id: string,
  input: { platform: string; url: string; publishedAt: string },
) {
  const latest = (await store.readContent(id)).prediction;
  if (!latest) throw Object.assign(new Error('create a prediction first'), { statusCode: 409 });
  const next: ContentPrediction = { ...latest, publish: input };
  await writeJson(store.path(id, '.content', 'publish.json'), {
    predictionId: next.id,
    ...input,
    recordedAt: now(),
  });
  const dueAt = new Date(new Date(input.publishedAt).getTime() + 3 * 24 * 60 * 60 * 1000).toISOString();
  await writeJson(store.path(id, '.content', 'reminder.json'), {
    predictionId: next.id,
    platform: input.platform,
    url: input.url,
    publishedAt: input.publishedAt,
    dueAt,
    windowDays: 3,
    status: 'pending',
  });
  return next;
}

export async function appendRetro(
  store: ProjectStore,
  id: string,
  retro: Record<string, unknown>,
) {
  const latest = (await store.readContent(id)).prediction;
  if (!latest) throw Object.assign(new Error('create a prediction first'), { statusCode: 409 });
  if (latest.publish && !latest.publish.publishedAt) throw Object.assign(new Error('publish metadata is incomplete'), { statusCode: 409 });
  const next: ContentPrediction = { ...latest, retro: { ...(latest.retro ?? {}), ...retro } };
  await writeJson(store.path(id, '.content', 'retro.json'), {
    predictionId: next.id,
    ...next.retro,
    recordedAt: now(),
  });
  const reminder = await readJson(store.path(id, '.content', 'reminder.json'), {
    predictionId: next.id,
    status: 'pending',
  });
  if (reminder.predictionId === next.id) {
    await writeJson(store.path(id, '.content', 'reminder.json'), {
      ...reminder,
      status: 'complete',
      completedAt: now(),
    });
  }
  return next;
}

export const PLATFORM_PRESETS: Record<Platform, { aspect: string; titleLimit: number; maxSeconds: number }> = {
  douyin: { aspect: '9:16', titleLimit: 55, maxSeconds: 180 },
  bilibili: { aspect: '16:9 或 9:16', titleLimit: 80, maxSeconds: 600 },
  channels: { aspect: '9:16', titleLimit: 64, maxSeconds: 300 },
  xiaohongshu: { aspect: '3:4 / 9:16', titleLimit: 20, maxSeconds: 300 },
  x: { aspect: '16:9 / 1:1', titleLimit: 280, maxSeconds: 140 },
  youtube: { aspect: '16:9 / 9:16 Shorts', titleLimit: 100, maxSeconds: 60 },
};

export async function createPublishPackage(
  store: ProjectStore,
  id: string,
  input: { platforms: Platform[] },
) {
  const manifest = await store.readManifest(id);
  const timeline = await store.readTimeline(id);
  const render = await store.readRender(id);
  const covers = await store.readCovers(id);
  const signoffs = await store.readSignoffs(id);
  const selection = covers.selection;
  if (!render?.outputHash) throw Object.assign(new Error('render the final video first'), { statusCode: 409 });
  if (!selection) throw Object.assign(new Error('select a cover first'), { statusCode: 409 });
  if (selection.boundRevision !== manifest.currentRevision || selection.boundRenderHash !== render.outputHash) {
    throw Object.assign(new Error('the selected cover is stale for the current cut'), { statusCode: 409 });
  }
  const coverDigest = coverHash(selection, covers.variants);
  const signed = signoffs.find(
    (signoff) =>
      signoff.boundRevision === manifest.currentRevision &&
      signoff.boundHashes.includes(render.outputHash) &&
      signoff.boundHashes.includes(coverDigest),
  );
  if (!signed) throw Object.assign(new Error('the current cut and cover need an owner signoff'), { statusCode: 409 });
  const prediction = (await store.readContent(id)).prediction;
  if (!prediction) throw Object.assign(new Error('lock a blind prediction before building a publish package'), { statusCode: 409 });
  const currentHashes = {
    scriptHash: sha256(await store.readScript(id)),
    videoHash: render.outputHash,
    coverHash: coverDigest,
    titleHash: hashTitle(manifest.title),
  };
  if (
    prediction.scriptHash !== currentHashes.scriptHash ||
    prediction.videoHash !== currentHashes.videoHash ||
    prediction.coverHash !== currentHashes.coverHash ||
    prediction.titleHash !== currentHashes.titleHash
  ) {
    throw Object.assign(new Error('the blind prediction is stale for the current cut and cover'), { statusCode: 409 });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const folder = join(
    store.path(id, 'exports'),
    `${safePart(manifest.title, 'film')}-${manifest.currentRevision.slice(0, 12)}-${stamp}`,
  );
  const coversDir = join(folder, 'covers');
  await ensureDir(coversDir);
  const videoFile = join(folder, 'video.mp4');
  await fs.copyFile(store.path(id, render.output), videoFile);
  await fs.copyFile(store.path(id, 'script', 'script.md'), join(folder, 'script.md'));

  const mainVariant = covers.variants.find((variant) => variant.id === selection.main);
  if (!mainVariant) throw new Error('selected main cover is missing');
  const copiedCovers = new Map<string, string>();
  const mainCoverFile = `covers/${mainVariant.platform}-${mainVariant.width}x${mainVariant.height}.png`;
  copiedCovers.set(mainVariant.id, mainCoverFile);
  await fs.copyFile(store.path(id, mainVariant.file), join(folder, mainCoverFile));
  const selected = Object.entries(selection.byPlatform)
    .map(([platform, variantId]) => ({ platform: platform as Platform, variant: covers.variants.find((v) => v.id === variantId) }))
    .filter((entry): entry is { platform: Platform; variant: (typeof covers.variants)[number] } => Boolean(entry.variant));
  for (const item of selected) {
    const file = `covers/${item.platform}-${item.variant.width}x${item.variant.height}.png`;
    copiedCovers.set(item.variant.id, file);
    await fs.copyFile(store.path(id, item.variant.file), join(folder, file));
  }

  await writeJson(join(folder, 'prediction.json'), prediction);
  const platforms = [...new Set(input.platforms.length ? input.platforms : (['douyin', 'xiaohongshu', 'channels', 'bilibili', 'x', 'youtube'] as Platform[]))];
  const manifestJson = {
    schema: 'openstudio.publish-package/1',
    createdAt: now(),
    project: {
      id: manifest.id,
      title: manifest.title,
      revision: manifest.currentRevision,
      renderHash: render.outputHash,
      coverHash: coverDigest,
    },
    video: {
      file: 'video.mp4',
      width: render.width,
      height: render.height,
      duration: render.duration,
      fps: render.fps,
    },
    cover: {
      main: mainCoverFile,
      byPlatform: selected.map((item) => ({
        platform: item.platform,
        variant: item.variant.id,
        file: copiedCovers.get(item.variant.id)!,
        width: item.variant.width,
        height: item.variant.height,
      })),
    },
    copy: {
      title: manifest.title,
      description: timeline.shots.map((shot) => shot.caption).join('\n').slice(0, 800),
      hashtags: ['#OpenStudio'],
      aiDisclosure: '按平台要求勾选 AIGC 声明。',
    },
    platforms: Object.fromEntries(
      platforms.map((platform) => [
        platform,
        {
          ...PLATFORM_PRESETS[platform],
          title: manifest.title.slice(0, PLATFORM_PRESETS[platform].titleLimit),
          cover: selection.byPlatform[platform] ?? selection.main,
          coverFile: copiedCovers.get(selection.byPlatform[platform] ?? selection.main) ?? mainCoverFile,
        },
      ]),
    ),
    signoff: signed,
    predictionId: prediction.id,
    note: '发布包已生成；最终上传按钮由用户本人点击。',
  };
  await writeJson(join(folder, 'publish.json'), manifestJson);
  await store.savePublishPackage(id, folder, manifestJson);
  return { path: folder, manifest: manifestJson };
}

export async function readPublishPackage(store: ProjectStore, id: string) {
  const content = await store.readContent(id);
  if (!content.publishPackage) return null;
  const file = join(content.publishPackage, 'publish.json');
  if (!(await exists(file))) return null;
  return JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
}
