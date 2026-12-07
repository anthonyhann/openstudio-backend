import { z } from 'zod';
import { filmAspectSchema } from '../contract.js';
import { nativeLookSchema } from '../reference/contract.js';

export const stylePackSourceSchema = z.object({
  project: z.enum(['vibe-knowledge', 'vibe-knowledge-film', 'mg-styles-15', 'openstudio']),
  repository: z.string().min(1),
  path: z.string().min(1),
  license: z.enum(['MIT', 'Apache-2.0', 'internal']),
  attribution: z.string().min(1),
  assetBoundary: z.string().min(1),
});

export const stylePackEngineSchema = z.object({
  kind: z.enum(['native-look', 'external-canvas', 'metadata']),
  runtime: z.enum(['window.film.frame', 'window.renderAt', 'window.seek']).optional(),
  executable: z.boolean(),
  importable: z.boolean(),
  note: z.string().min(1),
});

export const stylePackSchema = z.object({
  schema: z.literal('openstudio.style-pack/1'),
  id: z.string().min(1),
  name: z.string().min(1),
  nameEn: z.string().default(''),
  family: z.string().min(1),
  tier: z.enum(['core', 'enhanced', 'reference']),
  summary: z.string().min(1),
  source: stylePackSourceSchema,
  formats: z.array(filmAspectSchema).min(1),
  subjects: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  palette: z.array(z.string()).default([]),
  accent: z.string().regex(/^#[0-9a-f]{6}$/i),
  typography: z.array(z.string()).default([]),
  composition: z.array(z.string()).default([]),
  motion: z.array(z.string()).default([]),
  camera: z.array(z.string()).default([]),
  sound: z.array(z.string()).default([]),
  signature: z.string().default(''),
  bestFor: z.array(z.string()).default([]),
  avoid: z.array(z.string()).default([]),
  nativeLook: nativeLookSchema,
  engine: stylePackEngineSchema,
  qualityChecks: z.array(z.string()).default([]),
});
export type StylePack = z.infer<typeof stylePackSchema>;

export const storyboardBeatSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  action: z.string().min(1),
  visual: z.string().min(1),
  proof: z.string().default(''),
  seconds: z.number().positive().optional(),
});

export const storyboardTemplateSchema = z.object({
  schema: z.literal('openstudio.storyboard-template/1'),
  id: z.string().min(1),
  name: z.string().min(1),
  nameEn: z.string().default(''),
  summary: z.string().min(1),
  duration: z.object({
    min: z.number().positive(),
    max: z.number().positive(),
  }),
  bestFor: z.array(z.string()).default([]),
  beats: z.array(storyboardBeatSchema).min(1),
  rules: z.array(z.string()).default([]),
  bestStyleIds: z.array(z.string()).default([]),
  source: stylePackSourceSchema,
});
export type StoryboardTemplate = z.infer<typeof storyboardTemplateSchema>;

export const stylePackRecommendationSchema = z.object({
  schema: z.literal('openstudio.style-recommendation/1'),
  query: z.string().default(''),
  aspect: filmAspectSchema,
  generatedAt: z.string(),
  storyboardTemplate: storyboardTemplateSchema.nullable(),
  recommendations: z.array(
    z.object({
      pack: stylePackSchema,
      score: z.number().min(0).max(100),
      reasons: z.array(z.string()).default([]),
      matchedSubjects: z.array(z.string()).default([]),
    }),
  ),
});
export type StylePackRecommendation = z.infer<typeof stylePackRecommendationSchema>;
