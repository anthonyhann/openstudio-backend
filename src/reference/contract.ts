import { z } from 'zod';
import type { ReferenceStructureReport } from './structure.js';

export const REFERENCE_SCHEMA = 'openstudio.reference/1';
export const REFERENCE_SOURCE_SCHEMA = 'openstudio.reference-source/1';

export const referenceBoxSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0).max(1),
  h: z.number().min(0).max(1),
});

export const referenceTextRegionSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  confidence: z.number().min(0).max(1),
  box: referenceBoxSchema,
  role: z.enum(['headline', 'body', 'caption', 'kicker', 'logo', 'unknown']),
});
export type ReferenceTextRegion = z.infer<typeof referenceTextRegionSchema>;

export const referenceFaceSchema = z.object({
  confidence: z.number().min(0).max(1),
  box: referenceBoxSchema,
});

export const referencePaletteColorSchema = z.object({
  hex: z.string().regex(/^#[0-9a-f]{6}$/i),
  ratio: z.number().min(0).max(1),
});

export const referenceFrameAnalysisSchema = z.object({
  at: z.number().nonnegative(),
  file: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  textRegions: z.array(referenceTextRegionSchema).default([]),
  faces: z.array(referenceFaceSchema).default([]),
  palette: z.array(referencePaletteColorSchema).default([]),
  meanLuma: z.number().min(0).max(1),
  contrast: z.number().min(0).max(1),
});
export type ReferenceFrameAnalysis = z.infer<typeof referenceFrameAnalysisSchema>;

export const referenceLayoutSchema = z.object({
  textDensity: z.number().min(0).max(1),
  textBlockCount: z.number().int().nonnegative(),
  headlineCount: z.number().int().nonnegative(),
  alignment: z.enum(['left', 'center', 'right', 'mixed', 'none']),
  topBand: z.number().min(0).max(1),
  middleBand: z.number().min(0).max(1),
  bottomBand: z.number().min(0).max(1),
  faceCount: z.number().int().nonnegative(),
  faceCoverage: z.number().min(0).max(1),
  palette: z.array(referencePaletteColorSchema).default([]),
});
export type ReferenceLayout = z.infer<typeof referenceLayoutSchema>;

export const referenceKeyframeSchema = z.object({
  label: z.enum(['first', 'middle', 'last']),
  at: z.number().nonnegative(),
  file: z.string().min(1),
});
export type ReferenceKeyframe = z.infer<typeof referenceKeyframeSchema>;

export const motionPresetSchema = z.enum([
  'hold',
  'drift',
  'slide-left',
  'slide-right',
  'rise',
  'push',
  'reveal',
  'pulse',
  'mixed',
]);
export type MotionPreset = z.infer<typeof motionPresetSchema>;

export const motionDirectionSchema = z.enum(['none', 'left', 'right', 'up', 'down', 'mixed']);
export type MotionDirection = z.infer<typeof motionDirectionSchema>;

export const transitionKindSchema = z.enum(['cut', 'fade', 'dissolve', 'unknown']);
export type TransitionKind = z.infer<typeof transitionKindSchema>;

export const shotTransitionSchema = z.enum(['cut', 'fade', 'dissolve']);
export type ShotTransition = z.infer<typeof shotTransitionSchema>;

export const shotMotionSchema = z.object({
  preset: motionPresetSchema,
  intensity: z.number().min(0).max(1),
  duration: z.number().min(0.1).max(2),
  direction: motionDirectionSchema,
  transitionIn: shotTransitionSchema,
  transitionOut: shotTransitionSchema,
  transitionDuration: z.number().min(0).max(1),
});
export type ShotMotion = z.infer<typeof shotMotionSchema>;

export const referenceMotionSampleSchema = z.object({
  at: z.number().nonnegative(),
  energy: z.number().min(0).max(1),
  shiftX: z.number().min(-1).max(1),
  shiftY: z.number().min(-1).max(1),
  lumaDelta: z.number().min(0).max(1),
});

export const referenceMotionSchema = z.object({
  preset: motionPresetSchema,
  energy: z.number().min(0).max(1),
  direction: motionDirectionSchema,
  magnitude: z.number().min(0).max(1),
  coherence: z.number().min(0).max(1),
  lumaMotion: z.number().min(0).max(1),
  transitionIn: transitionKindSchema,
  transitionOut: transitionKindSchema,
  transitionDuration: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  samples: z.array(referenceMotionSampleSchema).max(160).default([]),
});
export type ReferenceMotion = z.infer<typeof referenceMotionSchema>;

export const DEFAULT_REFERENCE_MOTION: ReferenceMotion = {
  preset: 'hold',
  energy: 0,
  direction: 'none',
  magnitude: 0,
  coherence: 1,
  lumaMotion: 0,
  transitionIn: 'cut',
  transitionOut: 'cut',
  transitionDuration: 0,
  confidence: 0,
  samples: [],
};

export const plannedMotionSchema = z.object({
  preset: motionPresetSchema,
  sourcePreset: motionPresetSchema,
  intensity: z.number().min(0).max(1),
  duration: z.number().min(0.1).max(2),
  direction: motionDirectionSchema,
  transitionIn: shotTransitionSchema,
  transitionOut: shotTransitionSchema,
  transitionDuration: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  reasons: z.array(z.string()).default([]),
});
export type PlannedMotion = z.infer<typeof plannedMotionSchema>;

export const DEFAULT_PLANNED_MOTION: PlannedMotion = {
  preset: 'hold',
  sourcePreset: 'hold',
  intensity: 0,
  duration: 0.4,
  direction: 'none',
  transitionIn: 'cut',
  transitionOut: 'cut',
  transitionDuration: 0,
  confidence: 0,
  reasons: [],
};

export const referenceShotSchema = z.object({
  id: z.string().min(1),
  index: z.number().int().nonnegative(),
  t0: z.number().nonnegative(),
  t1: z.number().positive(),
  duration: z.number().positive(),
  cutConfidence: z.number().min(0).max(1),
  keyframes: z.array(referenceKeyframeSchema).min(1),
  frames: z.array(referenceFrameAnalysisSchema).min(1),
  text: z.array(z.string()).default([]),
  layout: referenceLayoutSchema,
  motion: referenceMotionSchema.default(DEFAULT_REFERENCE_MOTION),
});
export type ReferenceShot = z.infer<typeof referenceShotSchema>;

export const referenceSourceSchema = z.object({
  schema: z.literal(REFERENCE_SOURCE_SCHEMA),
  originalName: z.string().min(1),
  file: z.string().min(1),
  sha256: z.string().length(64),
  bytes: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().positive(),
  duration: z.number().positive(),
  hasAudio: z.boolean(),
  aspect: z.literal('9:16'),
  importedAt: z.string(),
});
export type ReferenceSource = z.infer<typeof referenceSourceSchema>;

export const referenceAnalysisSchema = z.object({
  schema: z.literal(REFERENCE_SCHEMA),
  sourceSha256: z.string().length(64),
  duration: z.number().positive(),
  cutTimes: z.array(z.number().nonnegative()).default([]),
  shots: z.array(referenceShotSchema).min(1),
  contactSheet: z.string().min(1),
  report: z.string().min(1),
  analyzer: z.object({
    version: z.string().min(1),
    sceneDetector: z.string().min(1),
    ocr: z.string().min(1),
    threshold: z.number().positive(),
    minShotSeconds: z.number().positive(),
  }),
  analyzedAt: z.string(),
});
export type ReferenceAnalysis = z.infer<typeof referenceAnalysisSchema>;

export const nativeLookSchema = z.enum(['signal', 'editorial', 'paper', 'terminal']);
export const nativeLayoutSchema = z.enum(['statement', 'evidence', 'list', 'quote']);

export const shotReferenceSchema = z.object({
  referenceShotIds: z.array(z.string()).min(1),
  sourceT0: z.number().nonnegative(),
  sourceT1: z.number().positive(),
  matchConfidence: z.number().min(0).max(1),
});
export type ShotReference = z.infer<typeof shotReferenceSchema>;

export const replicaPlanShotSchema = z.object({
  targetShotId: z.string().min(1),
  referenceShotIds: z.array(z.string()).min(1),
  source: z.object({
    t0: z.number().nonnegative(),
    t1: z.number().positive(),
    duration: z.number().positive(),
  }),
  target: z.object({
    t0: z.number().nonnegative(),
    t1: z.number().positive(),
    duration: z.number().positive(),
  }),
  script: z.object({
    text: z.string(),
    title: z.string(),
    body: z.string(),
    caption: z.string(),
    charCount: z.number().int().nonnegative(),
  }),
  visual: z.object({
    look: nativeLookSchema,
    layout: nativeLayoutSchema,
    accent: z.string().regex(/^#[0-9a-f]{6}$/i),
    lookScores: z.array(
      z.object({
        look: nativeLookSchema,
        score: z.number().min(0).max(1),
      }),
    ),
    alignment: z.enum(['left', 'center', 'right', 'mixed', 'none']),
    textDensity: z.number().min(0).max(1),
    faceCount: z.number().int().nonnegative(),
    reasons: z.array(z.string()).default([]),
    motion: plannedMotionSchema.default(DEFAULT_PLANNED_MOTION),
  }),
  capacity: z.object({
    chars: z.number().int().nonnegative(),
    charsPerSecond: z.number().nonnegative(),
    estimatedSeconds: z.number().nonnegative(),
    overflow: z.boolean(),
  }),
  confidence: z.number().min(0).max(1),
});
export type ReplicaPlanShot = z.infer<typeof replicaPlanShotSchema>;

export const replicaPlanSchema = z.object({
  schema: z.literal('openstudio.replica-plan/1'),
  sourceSha256: z.string().length(64),
  projectRevision: z.string().min(1),
  createdAt: z.string(),
  timingMode: z.literal('reference'),
  targetDuration: z.number().positive(),
  candidateId: z.string().optional(),
  warnings: z.array(z.string()).default([]),
  shots: z.array(replicaPlanShotSchema).min(1),
});
export type ReplicaPlan = z.infer<typeof replicaPlanSchema>;

export const referenceFidelityCheckSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: z.enum(['pass', 'fail', 'blocked']),
  detail: z.string(),
});
export type ReferenceFidelityCheck = z.infer<typeof referenceFidelityCheckSchema>;

export const referenceFidelityShotSchema = z.object({
  targetShotId: z.string().min(1),
  referenceShotIds: z.array(z.string()).min(1),
  referenceImage: z.string().min(1),
  candidateImage: z.string().min(1),
  at: z.number().nonnegative(),
  lumaReference: z.number().min(0).max(1),
  lumaCandidate: z.number().min(0).max(1),
  lumaDelta: z.number().min(0).max(1),
  contrastDelta: z.number().min(0).max(1),
  textDensityReference: z.number().min(0).max(1),
  textDensityCandidate: z.number().min(0).max(1),
  textDensityDelta: z.number().min(0).max(1),
  textBlocksReference: z.number().int().nonnegative(),
  textBlocksCandidate: z.number().int().nonnegative(),
  paletteDistance: z.number().min(0).max(1),
  motion: z
    .object({
      referencePreset: motionPresetSchema,
      candidatePreset: motionPresetSchema,
      presetMatch: z.boolean(),
      referenceEnergy: z.number().min(0).max(1),
      candidateEnergy: z.number().min(0).max(1),
      energyDelta: z.number().min(0).max(1),
      referenceDirection: motionDirectionSchema,
      candidateDirection: motionDirectionSchema,
      directionMatch: z.boolean(),
      referenceLumaMotion: z.number().min(0).max(1),
      candidateLumaMotion: z.number().min(0).max(1),
      lumaMotionDelta: z.number().min(0).max(1),
      referenceTransitionIn: transitionKindSchema,
      candidateTransitionIn: transitionKindSchema,
      transitionInMatch: z.boolean(),
      referenceTransitionOut: transitionKindSchema,
      candidateTransitionOut: transitionKindSchema,
      transitionOutMatch: z.boolean(),
    })
    .optional(),
});
export type ReferenceFidelityShot = z.infer<typeof referenceFidelityShotSchema>;

export const referenceFidelityReportSchema = z.object({
  schema: z.literal('openstudio.reference-fidelity/1'),
  id: z.string().min(1),
  projectRevision: z.string().min(1),
  sourceSha256: z.string().length(64),
  planSha256: z.string().length(64),
  candidateId: z.string().min(1),
  candidateFilmHash: z.string().length(64),
  status: z.enum(['pass', 'fail', 'blocked']),
  checks: z.array(referenceFidelityCheckSchema),
  shots: z.array(referenceFidelityShotSchema),
  metrics: z.object({
    shotCount: z.number().int().nonnegative(),
    referenceShotCount: z.number().int().nonnegative(),
    overflowCount: z.number().int().nonnegative(),
    meanLumaDelta: z.number().min(0).max(1),
    meanTextDensityDelta: z.number().min(0).max(1),
    meanPaletteDistance: z.number().min(0).max(1),
    meanMotionEnergyDelta: z.number().min(0).max(1).default(0),
    motionPresetMatchRate: z.number().min(0).max(1).default(1),
    transitionMatchRate: z.number().min(0).max(1).default(1),
  }),
  evidence: z.array(z.string()),
  comparisonSheet: z.string().min(1),
  report: z.string().min(1),
  toolVersion: z.string().min(1),
  createdAt: z.string(),
});
export type ReferenceFidelityReport = z.infer<typeof referenceFidelityReportSchema>;

export const referenceFidelitySignoffSchema = z.object({
  schema: z.literal('openstudio.reference-signoff/1'),
  id: z.string().min(1),
  reportId: z.string().min(1),
  reportHash: z.string().length(64),
  planSha256: z.string().length(64),
  candidateId: z.string().min(1),
  candidateFilmHash: z.string().length(64),
  sourceSha256: z.string().length(64),
  actorId: z.string().min(1),
  role: z.literal('owner'),
  statement: z.string().min(1),
  at: z.string(),
});
export type ReferenceFidelitySignoff = z.infer<typeof referenceFidelitySignoffSchema>;

export type ReferenceFidelityState = {
  report: ReferenceFidelityReport | null;
  signoff: ReferenceFidelitySignoff | null;
};

export type ReferenceState = {
  source: ReferenceSource | null;
  analysis: ReferenceAnalysis | null;
  plan: ReplicaPlan | null;
  fidelity: ReferenceFidelityState;
  structure: ReferenceStructureReport | null;
};
