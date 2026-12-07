import { z } from 'zod';
import {
  nativeLayoutSchema,
  nativeLookSchema,
  shotMotionSchema,
} from '../reference/contract.js';

export const agentStoryboardShotSchema = z.object({
  id: z.string().min(1),
  narration: z.string().trim().min(1).max(4000).optional(),
  title: z.string().trim().min(1).max(80),
  body: z.string().trim().max(240).default(''),
  kicker: z.string().trim().max(80).optional(),
  look: nativeLookSchema,
  layout: nativeLayoutSchema,
  accent: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  duration: z.number().min(1.5).max(12).optional(),
  motion: shotMotionSchema.optional(),
});

export const agentStoryboardOutputSchema = z.object({
  summary: z.string().trim().max(600).default(''),
  shots: z.array(agentStoryboardShotSchema).min(1).max(12),
});

export type AgentStoryboardOutput = z.infer<typeof agentStoryboardOutputSchema>;

export const agentRunSchema = z.object({
  schema: z.literal('openstudio.agent-run/1'),
  id: z.string().min(1),
  projectId: z.string().min(1),
  intent: z.enum(['storyboard', 'native-shot']),
  shotId: z.string().optional(),
  mode: z.enum(['treatment', 'resegment']).default('treatment'),
  baseRevision: z.string().min(1),
  status: z.enum(['running', 'ready', 'failed']),
  provider: z.object({
    baseUrl: z.string(),
    model: z.string(),
  }),
  input: z.object({
    scriptHash: z.string().min(1),
    titleHash: z.string().min(1),
    shotIds: z.array(z.string()),
    stylePackId: z.string().optional(),
    storyboardTemplateId: z.string().optional(),
  }),
  attempts: z.number().int().nonnegative().default(0),
  phase: z.string().default('queued'),
  message: z.string().default(''),
  candidateId: z.string().optional(),
  outputHash: z.string().optional(),
  error: z.string().optional(),
  usage: z
    .object({
      promptTokens: z.number().nonnegative().optional(),
      completionTokens: z.number().nonnegative().optional(),
      totalTokens: z.number().nonnegative().optional(),
    })
    .optional(),
  startedAt: z.string(),
  endedAt: z.string().optional(),
});

export type AgentRun = z.infer<typeof agentRunSchema>;
