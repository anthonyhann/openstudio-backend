import { z } from 'zod';
import type { ProjectManifest, Timeline } from '../contract.js';
import type { ProjectStore } from '../project-store.js';
import {
  nativeLayoutSchema,
  nativeLookSchema,
  shotMotionSchema,
} from '../reference/contract.js';

export const templateVisualSchema = z.object({
  look: nativeLookSchema,
  layout: nativeLayoutSchema,
  accent: z.string().regex(/^#[0-9a-f]{6}$/i),
  motion: shotMotionSchema.optional(),
});
export type TemplateVisual = z.infer<typeof templateVisualSchema>;

export const templateIssueSchema = z.object({
  severity: z.enum(['warning', 'error']),
  code: z.string().min(1),
  message: z.string().min(1),
  line: z.number().int().positive().optional(),
});
export type TemplateIssue = z.infer<typeof templateIssueSchema>;

export const templateSegmentSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  line: z.number().int().positive().optional(),
  start: z.number().nonnegative().optional(),
  end: z.number().nonnegative().optional(),
  duration: z.number().positive().optional(),
  visual: templateVisualSchema,
  evidence: z.array(z.string()).default([]),
});
export type TemplateSegment = z.infer<typeof templateSegmentSchema>;

export const templateInspectSchema = z.object({
  schema: z.literal('openstudio.template-inspect/1'),
  templateId: z.string().min(1),
  adapter: z.enum(['native', 'openmotion']),
  status: z.enum(['ready', 'blocked']),
  title: z.string().min(1),
  description: z.string().default(''),
  source: z.object({
    kind: z.enum(['catalog', 'motion-md']),
    filename: z.string().optional(),
    sha256: z.string().optional(),
    bytes: z.number().int().nonnegative().optional(),
  }),
  capabilities: z.object({
    inspect: z.boolean(),
    plan: z.boolean(),
    prepare: z.boolean(),
    preview: z.boolean(),
    render: z.enum(['supported', 'after-acceptance', 'blocked']),
  }),
  segments: z.array(templateSegmentSchema).default([]),
  counts: z
    .object({
      timingRows: z.number().int().nonnegative().default(0),
      motionBlocks: z.number().int().nonnegative().default(0),
      colors: z.number().int().nonnegative().default(0),
    })
    .default({ timingRows: 0, motionBlocks: 0, colors: 0 }),
  issues: z.array(templateIssueSchema).default([]),
  warnings: z.array(z.string()).default([]),
});
export type TemplateInspect = z.infer<typeof templateInspectSchema>;

export const templateMappingSchema = z.object({
  targetShotId: z.string().min(1),
  templateSegmentId: z.string().optional(),
  visual: templateVisualSchema,
  reasons: z.array(z.string()).default([]),
});
export type TemplateMapping = z.infer<typeof templateMappingSchema>;

export const templatePlanSchema = z.object({
  schema: z.literal('openstudio.template-plan/1'),
  id: z.string().min(1),
  projectId: z.string().min(1),
  baseRevision: z.string().min(1),
  templateId: z.string().min(1),
  adapter: z.enum(['native', 'openmotion']),
  status: z.enum(['ready', 'blocked']),
  sourceHash: z.string().optional(),
  summary: z.string().default(''),
  mapping: z.array(templateMappingSchema).default([]),
  warnings: z.array(z.string()).default([]),
  issues: z.array(templateIssueSchema).default([]),
  applyTiming: z.boolean().default(false),
  createdAt: z.string(),
});
export type TemplatePlan = z.infer<typeof templatePlanSchema>;

export type TemplateDocument = {
  filename: string;
  content: string;
};

export type TemplateDriverContext = {
  store: ProjectStore;
  projectId: string;
  manifest: ProjectManifest;
  timeline: Timeline;
  script: string;
};

export type TemplatePrepared = {
  timeline: Timeline;
  summary: string;
  warnings: string[];
};

export type TemplateDriver = {
  adapter: 'native' | 'openmotion';
  inspect(input: {
    templateId: string;
    document?: TemplateDocument;
  }): Promise<TemplateInspect>;
  plan(input: {
    templateId: string;
    baseRevision: string;
    document?: TemplateDocument;
    context: TemplateDriverContext;
  }): Promise<TemplatePlan>;
  prepare(input: {
    plan: TemplatePlan;
    context: TemplateDriverContext;
  }): Promise<TemplatePrepared>;
  preview(input: {
    candidateId: string;
    preview: string;
  }): Promise<{ candidateId: string; preview: string }>;
  render(input: { candidateId: string }): Promise<{
    status: 'after-acceptance';
    message: string;
  }>;
};
