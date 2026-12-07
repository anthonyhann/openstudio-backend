import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Platform } from './contract.js';
import { createPublishPackage, PLATFORM_PRESETS } from './content.js';
import { buildPlatformMatrix } from './platform-matrix.js';
import type { ProjectStore } from './project-store.js';
import { ensureDir, exists, now, readJsonOrNull, safePart, writeJson } from './util.js';

const PLATFORMS: Platform[] = ['douyin', 'bilibili', 'channels', 'xiaohongshu', 'x', 'youtube'];

export const familyPlatformPackageSchema = z.object({
  platform: z.string().min(1),
  projectId: z.string().min(1),
  projectTitle: z.string().min(1),
  aspect: z.string().min(1),
  revision: z.string().min(1),
  renderHash: z.string().min(1),
  coverHash: z.string().min(1),
  predictionId: z.string().min(1),
  video: z.string().min(1),
  cover: z.string().min(1),
  metadata: z.string().min(1),
  preset: z.object({
    aspect: z.string(),
    titleLimit: z.number().int().positive(),
    maxSeconds: z.number().positive(),
  }),
});

export const familyPublishPackageSchema = z.object({
  schema: z.literal('openstudio.family-publish-package/1'),
  createdAt: z.string(),
  rootProjectId: z.string().min(1),
  sourceProjectId: z.string().min(1),
  projects: z.array(z.object({
    id: z.string().min(1),
    title: z.string().min(1),
    aspect: z.string().min(1),
    revision: z.string().min(1),
    renderHash: z.string().min(1),
    coverHash: z.string().min(1),
    predictionId: z.string().min(1),
  })),
  platforms: z.record(z.string(), familyPlatformPackageSchema),
  note: z.string().min(1),
});
export type FamilyPublishPackage = z.infer<typeof familyPublishPackageSchema>;

async function latestMarker(store: ProjectStore, rootProjectId: string) {
  return readJsonOrNull<{ path: string }>(
    store.path(rootProjectId, 'exports', 'latest-family-package.json'),
  );
}

export async function createFamilyPublishPackage(
  store: ProjectStore,
  id: string,
  input: { platforms?: Platform[] },
) {
  const matrix = await buildPlatformMatrix(store, id);
  const selected = [...new Set(
    (input.platforms?.length ? input.platforms : PLATFORMS).filter((platform) =>
      PLATFORMS.includes(platform),
    ),
  )];
  if (!selected.length) {
    throw Object.assign(new Error('select at least one platform'), { statusCode: 400 });
  }
  const entries = selected.map((platform) => {
    const entry = matrix.platforms.find((item) => item.platform === platform);
    if (!entry) {
      throw Object.assign(new Error(`platform ${platform} is not in the matrix`), {
        statusCode: 404,
      });
    }
    return entry;
  });
  const blockedStatuses = new Set([
    'needs-project',
    'needs-render',
    'needs-cover',
    'needs-signoff',
    'needs-prediction',
  ]);
  const blocked = entries.filter((entry) => blockedStatuses.has(entry.status));
  if (blocked.length) {
    throw Object.assign(
      new Error(
        `platform package is blocked: ${blocked
          .map((entry) => `${entry.platform}=${entry.status}`)
          .join(', ')}`,
      ),
      {
        statusCode: 409,
        code: 'PLATFORM_PACKAGE_BLOCKED',
        details: blocked.map((entry) => ({
          platform: entry.platform,
          status: entry.status,
          issues: entry.issues,
        })),
      },
    );
  }

  const groups = new Map<string, Platform[]>();
  for (const entry of entries) {
    if (!entry.projectId) continue;
    const list = groups.get(entry.projectId) ?? [];
    list.push(entry.platform);
    groups.set(entry.projectId, list);
  }
  const rootManifest = await store.readManifest(matrix.rootProjectId);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const familyDir = join(
    store.path(matrix.rootProjectId, 'exports'),
    `${safePart(rootManifest.title, 'family')}-${stamp}`,
  );
  await ensureDir(familyDir);

  const projects = new Map<string, FamilyPublishPackage['projects'][number]>();
  const platforms: Record<string, z.infer<typeof familyPlatformPackageSchema>> = {};
  for (const [projectId, platformList] of groups) {
    const created = await createPublishPackage(store, projectId, {
      platforms: platformList,
    });
    const manifest = created.manifest as {
      project: {
        id: string;
        title: string;
        revision: string;
        renderHash: string;
        coverHash: string;
      };
      video: { width: number; height: number; duration: number; fps: number };
      cover: {
        main: string;
        byPlatform: Array<{
          platform: Platform;
          variant: string;
          file: string;
          width: number;
          height: number;
        }>;
      };
      copy: Record<string, unknown>;
      platforms: Record<string, Record<string, unknown>>;
      predictionId: string;
      signoff: Record<string, unknown>;
    };
    const manifestProject = (await store.readManifest(projectId)).format.aspect;
    projects.set(projectId, {
      id: manifest.project.id,
      title: manifest.project.title,
      aspect: manifestProject,
      revision: manifest.project.revision,
      renderHash: manifest.project.renderHash,
      coverHash: manifest.project.coverHash,
      predictionId: manifest.predictionId,
    });
    for (const platform of platformList) {
      const target = join(familyDir, 'platforms', platform);
      await ensureDir(target);
      const video = join(target, 'video.mp4');
      await fs.copyFile(join(created.path, 'video.mp4'), video);
      const platformInfo = manifest.platforms[platform] ?? {};
      const coverFile = String(platformInfo.coverFile ?? manifest.cover.main);
      const cover = join(target, 'cover.png');
      await fs.copyFile(join(created.path, coverFile), cover);
      const coverSource = manifest.cover.byPlatform.find((item) => item.file === coverFile);
      const metadata = join(target, 'metadata.json');
      await writeJson(metadata, {
        schema: 'openstudio.platform-release/1',
        platform,
        project: manifest.project,
        video: {
          file: 'video.mp4',
          ...manifest.video,
        },
        cover: {
          file: 'cover.png',
          width: coverSource?.width ?? null,
          height: coverSource?.height ?? null,
          variant: coverSource?.variant ?? null,
        },
        copy: manifest.copy,
        preset: {
          ...PLATFORM_PRESETS[platform],
          ...platformInfo,
        },
        predictionId: manifest.predictionId,
        signoff: manifest.signoff,
      });
      platforms[platform] = {
        platform,
        projectId,
        projectTitle: manifest.project.title,
        aspect: manifestProject,
        revision: manifest.project.revision,
        renderHash: manifest.project.renderHash,
        coverHash: manifest.project.coverHash,
        predictionId: manifest.predictionId,
        video: `platforms/${platform}/video.mp4`,
        cover: `platforms/${platform}/cover.png`,
        metadata: `platforms/${platform}/metadata.json`,
        preset: PLATFORM_PRESETS[platform],
      };
    }
  }

  const manifest: FamilyPublishPackage = familyPublishPackageSchema.parse({
    schema: 'openstudio.family-publish-package/1',
    createdAt: now(),
    rootProjectId: matrix.rootProjectId,
    sourceProjectId: id,
    projects: [...projects.values()],
    platforms,
    note: '每个平台引用各自画幅工程的终片、封面、签位和盲预测；最终上传按钮由用户本人点击。',
  });
  await writeJson(join(familyDir, 'family-publish.json'), manifest);
  await fs.writeFile(
    join(familyDir, 'README.md'),
    `# ${rootManifest.title} · 平台级发布包\n\n` +
      `- 根工程：\`${matrix.rootProjectId}\`\n` +
      `- 来源工程：\`${id}\`\n` +
      `- 平台：${selected.join(', ')}\n` +
      `- 创建时间：${manifest.createdAt}\n\n` +
      `\`platforms/<platform>/video.mp4\` 是对应画幅工程的终片，` +
      `\`cover.png\` 是已批准封面，\`metadata.json\` 包含平台标题、预设、签位和盲预测。\n`,
    { mode: 0o600 },
  );
  await writeJson(store.path(matrix.rootProjectId, 'exports', 'latest-family-package.json'), {
    path: familyDir,
    createdAt: manifest.createdAt,
    platforms: selected,
  });
  store.emitEvent(id, 'publish.updated', {
    familyPackage: familyDir,
    platforms: selected,
  });
  return { path: familyDir, manifest };
}

export async function readLatestFamilyPackage(store: ProjectStore, id: string) {
  const manifest = await store.readManifest(id);
  const rootProjectId = manifest.lineage?.rootProjectId ?? manifest.id;
  const marker = await latestMarker(store, rootProjectId);
  if (!marker?.path) return null;
  const file = join(marker.path, 'family-publish.json');
  if (!(await exists(file))) return null;
  return {
    path: marker.path,
    manifest: familyPublishPackageSchema.parse(
      JSON.parse(await fs.readFile(file, 'utf8')),
    ),
  };
}
