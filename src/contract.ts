import { z } from 'zod';
import { shotMotionSchema, shotReferenceSchema } from './reference/contract.js';
import type { ReferenceState } from './reference/contract.js';

export const CONTRACT_VERSION = '2026-12-08.1';
export const FILM_SCHEMA = 'openstudio.film/1';
export const PROJECT_SCHEMA = 'openstudio.project/1';

export const stageSchema = z.enum([
  'script',
  'storyboard',
  'voice',
  'look',
  'review',
  'cover',
  'predict',
  'publish',
]);
export type Stage = z.infer<typeof stageSchema>;

export const platformSchema = z.enum([
  'douyin',
  'bilibili',
  'channels',
  'xiaohongshu',
  'x',
  'youtube',
]);
export type Platform = z.infer<typeof platformSchema>;

export const gateIdSchema = z.enum([
  'G0',
  'G1',
  'G2',
  'G3',
  'G4',
  'G5',
  'G6',
  'G7',
  'G8',
]);
export type GateId = z.infer<typeof gateIdSchema>;

export const shotSchema = z.object({
  id: z.string().min(1),
  t0: z.number().nonnegative(),
  t1: z.number().positive(),
  kicker: z.string().default(''),
  title: z.string().min(1).max(80),
  body: z.string().default(''),
  caption: z.string().default(''),
  accent: z.string().default('#ff7a45'),
  layout: z.enum(['statement', 'evidence', 'list', 'quote']).default('statement'),
  look: z.enum(['signal', 'editorial', 'paper', 'terminal']).default('signal'),
  motion: shotMotionSchema.optional(),
  reference: shotReferenceSchema.optional(),
  chapter: z.string().optional(),
  visual: z.record(z.string(), z.unknown()).optional(),
});
export type Shot = z.infer<typeof shotSchema>;

export const filmAspectSchema = z.enum(['9:16', '16:9', '1:1']);
export type FilmAspect = z.infer<typeof filmAspectSchema>;

export const timelineStylePackSchema = z.object({
  schema: z.literal('openstudio.timeline-style-pack/1'),
  id: z.string().min(1),
  name: z.string().min(1),
  family: z.string().min(1),
  accent: z.string().regex(/^#[0-9a-f]{6}$/i),
  nativeLook: z.enum(['signal', 'editorial', 'paper', 'terminal']),
  sourceProject: z.string().min(1),
  sourcePath: z.string().min(1),
  license: z.string().min(1),
  appliedAt: z.string(),
});
export type TimelineStylePack = z.infer<typeof timelineStylePackSchema>;

export const timelineSchema = z.object({
  schema: z.literal(FILM_SCHEMA),
  width: z.number().int().min(64).max(4096).default(1080),
  height: z.number().int().min(64).max(4096).default(1920),
  fps: z.number().int().min(1).max(120).default(30),
  duration: z.number().positive(),
  title: z.string().min(1),
  shots: z.array(shotSchema).min(1),
  overrides: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  voice: z
    .object({
      src: z.string().min(1),
      volume: z.number().min(0).max(2).optional(),
    })
    .optional(),
  music: z
    .object({
      src: z.string().min(1),
      volume: z.number().min(0).max(2).default(0.18),
      fadeIn: z.number().nonnegative().default(0.5),
      fadeOut: z.number().nonnegative().default(1.2),
      duck: z.boolean().default(false),
    })
    .optional(),
  sfx: z
    .array(
      z.object({
        src: z.string().min(1),
        at: z.number().nonnegative(),
        volume: z.number().min(0).max(2).default(0.8),
      }),
    )
    .default([]),
  stylePack: timelineStylePackSchema.optional(),
  custom: z
    .object({
      adapter: z.literal('html'),
      entry: z.string().min(1),
      driver: z.string().default('custom-html'),
      htmlHash: z.string().optional(),
      assetHashes: z.record(z.string(), z.string()).default({}),
    })
    .optional(),
});
export type Timeline = z.infer<typeof timelineSchema>;

export const projectManifestSchema = z.object({
  schema: z.literal(PROJECT_SCHEMA),
  id: z.string().uuid(),
  title: z.string().min(1).max(120),
  stage: stageSchema,
  format: z.object({
    aspect: filmAspectSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().int().min(1).max(120),
    language: z.literal('zh'),
  }),
  currentRevision: z.string().min(1),
  locks: z.object({
    shots: z.array(z.string()).default([]),
    tracks: z.array(z.string()).default([]),
    elements: z.array(z.string()).default([]),
    covers: z.array(z.string()).default([]),
  }),
  frozen: z
    .object({
      scriptHash: z.string().optional(),
      storyboardHash: z.string().optional(),
      renderHash: z.string().optional(),
      coverHash: z.string().optional(),
      titleHash: z.string().optional(),
    })
    .default({}),
  lineage: z
    .object({
      rootProjectId: z.string().uuid(),
      sourceProjectId: z.string().uuid(),
      aspect: filmAspectSchema,
    })
    .optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectManifest = z.infer<typeof projectManifestSchema>;

export const voiceTemplateSchema = z.object({
  id: z.string().min(1),
  provider: z.enum([
    'voicebox',
    'elevenlabs',
    'inworld',
    'cartesia',
    'doubao',
    'azure',
    'google',
    'openfilm',
    'mock',
  ]),
  voiceId: z.string().min(1),
  model: z.string().default(''),
  kind: z.enum(['preset', 'cloud-clone', 'local-clone']),
  name: z.string().min(1),
  language: z.string().nullable().default(null),
  gender: z.string().nullable().optional(),
  tags: z.array(z.string()).default([]),
  description: z.string().default(''),
  sampleUrl: z.string().nullable().optional(),
  capabilities: z.object({
    wordTimings: z.boolean().default(false),
    cloning: z.boolean().default(false),
  }),
  authSource: z.enum(['builtin-catalog', 'user-key', 'openfilm-account', 'local', 'test']),
});
export type VoiceTemplate = z.infer<typeof voiceTemplateSchema>;

export const asrResultSchema = z.object({
  status: z.enum(['pass', 'fail', 'not_run']),
  engine: z.string().default('whisper.cpp'),
  model: z.string().default(''),
  text: z.string().default(''),
  cer: z.number().nonnegative().optional(),
  coverage: z.number().min(0).max(1).optional(),
  units: z.number().int().nonnegative().optional(),
  duration: z.number().nonnegative().optional(),
  error: z.string().optional(),
  at: z.string().optional(),
});
export type AsrResult = z.infer<typeof asrResultSchema>;

export const pronunciationEntrySchema = z.object({
  from: z.string().trim().min(1).max(40),
  to: z.string().trim().min(1).max(80),
  note: z.string().trim().max(200).default(''),
  enabled: z.boolean().default(true),
});
export type PronunciationEntry = z.infer<typeof pronunciationEntrySchema>;

export const pronunciationLexiconSchema = z.object({
  schema: z.literal('openstudio.pronunciation/1'),
  entries: z.array(pronunciationEntrySchema).max(200).default([]),
});
export type PronunciationLexicon = z.infer<typeof pronunciationLexiconSchema>;

export const pronunciationReplacementSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  count: z.number().int().positive(),
});
export type PronunciationReplacement = z.infer<typeof pronunciationReplacementSchema>;

export const voiceTakeSchema = z.object({
  id: z.string().min(1),
  voiceTemplateId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().default(''),
  voiceId: z.string().min(1),
  text: z.string().min(1),
  textHash: z.string().min(1),
  spokenText: z.string().optional(),
  spokenTextHash: z.string().optional(),
  lexiconHash: z.string().optional(),
  pronunciation: z.array(pronunciationReplacementSchema).default([]),
  audioPath: z.string().min(1),
  audioSha: z.string().min(1),
  duration: z.number().positive(),
  wordTimingsPath: z.string().default(''),
  timingSource: z.enum(['provider', 'asr', 'manual']).default('manual'),
  asrCer: z.number().nonnegative().nullable().default(null),
  asr: asrResultSchema.optional(),
  status: z.enum(['draft', 'approved', 'stale']).default('draft'),
  createdAt: z.string(),
});
export type VoiceTake = z.infer<typeof voiceTakeSchema>;

export type PreviewReview = {
  reviewed: true;
  actorId: string;
  revision: string;
  stillHashes: string[];
  at: string;
};

export const coverSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('frame'), at: z.number().nonnegative() }),
  z.object({ kind: z.literal('project-image'), sha: z.string().min(1) }),
  z.object({ kind: z.literal('generated'), prompt: z.string(), sha: z.string().min(1) }),
  z.object({ kind: z.literal('color'), css: z.string().min(1) }),
]);

export const coverVariantSchema = z.object({
  id: z.string().min(1),
  projectRevision: z.string().min(1),
  renderHash: z.string().min(1),
  platform: platformSchema,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  source: coverSourceSchema,
  lookId: z.string().min(1),
  title: z.string().min(1),
  subtitle: z.string().optional(),
  evidence: z.string().optional(),
  file: z.string().min(1),
  html: z.string().min(1),
  hash: z.string().min(1),
  status: z.enum(['draft', 'approved', 'rejected']).default('draft'),
  checks: z
    .object({
      titleMatches: z.boolean(),
      textOverflow: z.boolean(),
      safeArea: z.boolean(),
      dimensions: z.boolean(),
      placeholder: z.boolean(),
      passed: z.boolean(),
      evidence: z.boolean().optional(),
      lintErrors: z.array(z.string()).default([]),
      lintWarnings: z.array(z.string()).default([]),
    })
    .optional(),
  createdAt: z.string(),
});
export type CoverVariant = z.infer<typeof coverVariantSchema>;

export const coverSelectionSchema = z.object({
  main: z.string().min(1),
  byPlatform: z.record(z.string(), z.string()).default({}),
  approvedBy: z.string().min(1),
  approvedAt: z.string(),
  boundRevision: z.string().min(1),
  boundRenderHash: z.string().min(1),
  boundCoverHash: z.string().min(1),
});
export type CoverSelection = z.infer<typeof coverSelectionSchema>;

export const gateRunSchema = z.object({
  id: z.string().min(1),
  gate: gateIdSchema,
  revision: z.string().min(1),
  status: z.enum(['pass', 'fail', 'blocked', 'not_run']),
  checks: z.array(
    z.object({
      name: z.string(),
      status: z.enum(['pass', 'fail', 'blocked', 'not_run']),
      detail: z.string(),
    }),
  ),
  toolVersion: z.string(),
  inputHashes: z.array(z.string()).default([]),
  evidence: z.array(z.string()).default([]),
  startedAt: z.string(),
  endedAt: z.string(),
});
export type GateRun = z.infer<typeof gateRunSchema>;

export const signoffSchema = z.object({
  id: z.string().min(1),
  gateRunId: z.string().min(1),
  actorId: z.string().min(1),
  role: z.literal('owner'),
  statement: z.string().min(1),
  boundRevision: z.string().min(1),
  boundHashes: z.array(z.string()).default([]),
  at: z.string(),
});
export type Signoff = z.infer<typeof signoffSchema>;

export const renderResultSchema = z.object({
  id: z.string().min(1),
  revision: z.string().min(1),
  status: z.enum(['running', 'completed', 'failed']),
  output: z.string().default(''),
  outputHash: z.string().default(''),
  width: z.number().int().default(0),
  height: z.number().int().default(0),
  fps: z.number().default(0),
  duration: z.number().default(0),
  hasAudio: z.boolean().default(false),
  bytes: z.number().int().default(0),
  checks: z.array(z.object({ name: z.string(), status: z.string(), detail: z.string() })).default([]),
  error: z.string().optional(),
  startedAt: z.string(),
  endedAt: z.string().optional(),
});
export type RenderResult = z.infer<typeof renderResultSchema>;

export const candidateSchema = z.object({
  id: z.string().min(1),
  baseRevision: z.string().min(1),
  acceptedRevision: z.string().min(1).optional(),
  branchRevision: z.string().min(1),
  shotIds: z.array(z.string()).default([]),
  status: z.enum(['generating', 'ready', 'conflict', 'accepted', 'rejected']),
  origin: z.enum(['manual', 'reference', 'agent', 'template']).default('manual'),
  referencePlanHash: z.string().optional(),
  agentRunId: z.string().optional(),
  templateBinding: z
    .object({
      templateId: z.string().min(1),
      adapter: z.enum(['native', 'motiongit', 'openmotion']),
      planHash: z.string().min(1),
      sourceHash: z.string().optional(),
    })
    .optional(),
  preview: z.string().default(''),
  diff: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Candidate = z.infer<typeof candidateSchema>;

export type OperationReceipt = {
  id: string;
  actor: { kind: 'human' | 'agent'; id: string };
  baseRevision: string;
  revision: string;
  intent: string;
  changed: string[];
  at: string;
};

export const contentPredictionSchema = z.object({
  id: z.string().min(1),
  scriptHash: z.string().min(1),
  videoHash: z.string().min(1),
  coverHash: z.string().min(1),
  titleHash: z.string().min(1),
  rubricVersion: z.string().min(1),
  confidence: z.string().min(1),
  prediction: z.record(z.string(), z.unknown()),
  immutableAt: z.string(),
  publish: z
    .object({
      platform: z.string(),
      url: z.string(),
      publishedAt: z.string(),
    })
    .optional(),
  retro: z.record(z.string(), z.unknown()).optional(),
});
export type ContentPrediction = z.infer<typeof contentPredictionSchema>;

export type ProjectSnapshot = {
  manifest: ProjectManifest;
  script: string;
  timeline: Timeline;
  brand: Record<string, unknown>;
  voice: {
    catalog: VoiceTemplate[];
    selectedVoiceId: string | null;
    takes: VoiceTake[];
    lexicon: PronunciationLexicon;
    lexiconHash: string;
  };
  covers: {
    variants: CoverVariant[];
    selection: CoverSelection | null;
  };
  gates: GateRun[];
  signoffs: Signoff[];
  render: RenderResult | null;
  candidates: Candidate[];
  operations: OperationReceipt[];
  previews: {
    files: string[];
    review: PreviewReview | null;
  };
  reference: ReferenceState;
  content: {
    prediction: ContentPrediction | null;
    publishPackage: string | null;
    publishPackageValid: boolean;
    retroReminder: {
      predictionId: string;
      platform?: string;
      url?: string;
      publishedAt?: string;
      dueAt: string;
      windowDays: number;
      status: string;
      completedAt?: string;
    } | null;
  };
  previewUrl: string;
};
