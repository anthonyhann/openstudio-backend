import { z } from 'zod';

export const DIAGNOSIS_SOURCE_SCHEMA = 'openstudio.diagnosis-source/1';
export const DIAGNOSIS_REPORT_SCHEMA = 'openstudio.short-film-diagnosis/1';

export const diagnosisDimensionSchema = z.enum([
  'structure',
  'shot',
  'rhythm',
  'sound',
  'emotion',
  'visual',
  'copy',
]);
export type DiagnosisDimension = z.infer<typeof diagnosisDimensionSchema>;

export const diagnosisSeveritySchema = z.enum(['critical', 'major', 'minor']);
export type DiagnosisSeverity = z.infer<typeof diagnosisSeveritySchema>;

export const diagnosisSourceSchema = z.object({
  schema: z.literal(DIAGNOSIS_SOURCE_SCHEMA),
  originalName: z.string().min(1),
  file: z.string().min(1),
  sha256: z.string().length(64),
  bytes: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().positive(),
  duration: z.number().positive(),
  hasAudio: z.boolean(),
  aspect: z.enum(['9:16', '16:9', '1:1', 'other']),
  importedAt: z.string(),
});
export type DiagnosisSource = z.infer<typeof diagnosisSourceSchema>;

export const diagnosisKeyframeSchema = z.object({
  label: z.enum(['first', 'middle', 'last']),
  at: z.number().nonnegative(),
  file: z.string().min(1),
});
export type DiagnosisKeyframe = z.infer<typeof diagnosisKeyframeSchema>;

export const diagnosisShotSchema = z.object({
  id: z.string().min(1),
  index: z.number().int().nonnegative(),
  t0: z.number().nonnegative(),
  t1: z.number().positive(),
  duration: z.number().positive(),
  keyframes: z.array(diagnosisKeyframeSchema).length(3),
  text: z.array(z.string()).default([]),
  layout: z.object({
    textDensity: z.number().min(0).max(1),
    textBlockCount: z.number().int().nonnegative(),
    headlineCount: z.number().int().nonnegative(),
    alignment: z.enum(['left', 'center', 'right', 'mixed', 'none']),
    faceCount: z.number().int().nonnegative(),
    faceCoverage: z.number().min(0).max(1),
  }),
  meanLuma: z.number().min(0).max(1),
  contrast: z.number().min(0).max(1),
  motion: z.object({
    preset: z.string(),
    energy: z.number().min(0).max(1),
    direction: z.string(),
    transitionIn: z.string(),
    transitionOut: z.string(),
    confidence: z.number().min(0).max(1),
  }),
  audio: z
    .object({
      meanDb: z.number().nullable(),
      maxDb: z.number().nullable(),
      silenceRatio: z.number().min(0).max(1),
    })
    .nullable(),
  speech: z
    .object({
      text: z.string(),
      chars: z.number().int().nonnegative(),
      charsPerSecond: z.number().nonnegative(),
    })
    .nullable(),
});
export type DiagnosisShot = z.infer<typeof diagnosisShotSchema>;

export const diagnosisIssueSchema = z.object({
  id: z.string().min(1),
  rank: z.number().int().positive(),
  severity: diagnosisSeveritySchema,
  dimension: diagnosisDimensionSchema,
  shotId: z.string().nullable(),
  start: z.number().nonnegative(),
  end: z.number().positive(),
  title: z.string().min(1),
  evidence: z.string().min(1),
  problem: z.string().min(1),
  fix: z.string().min(1),
  acceptance: z.string().min(1),
  source: z.enum(['rule', 'agent']),
  estimatedMinutes: z.number().positive().optional(),
});
export type DiagnosisIssue = z.infer<typeof diagnosisIssueSchema>;

export const diagnosisRoundSchema = z.object({
  round: z.number().int().min(1).max(3),
  title: z.string().min(1),
  issueIds: z.array(z.string()).default([]),
  action: z.string().min(1),
  acceptance: z.string().min(1),
});
export type DiagnosisRound = z.infer<typeof diagnosisRoundSchema>;

export const diagnosisReportSchema = z.object({
  schema: z.literal(DIAGNOSIS_REPORT_SCHEMA),
  projectId: z.string().uuid(),
  sourceSha256: z.string().length(64),
  generatedAt: z.string(),
  source: z.object({
    name: z.string(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().positive(),
    duration: z.number().positive(),
    aspect: z.enum(['9:16', '16:9', '1:1', 'other']),
    hasAudio: z.boolean(),
  }),
  overall: z.object({
    score: z.number().int().min(0).max(100),
    verdict: z.string().min(1),
    strengths: z.array(z.string()).default([]),
    weaknesses: z.array(z.string()).default([]),
  }),
  firstThree: z.array(z.string()).max(3).default([]),
  issues: z.array(diagnosisIssueSchema).default([]),
  executionPlan: z.array(diagnosisRoundSchema).default([]),
  shots: z.array(diagnosisShotSchema).min(1),
  transcript: z
    .object({
      text: z.string(),
      language: z.string(),
      segments: z.number().int().nonnegative(),
      source: z.string(),
    })
    .nullable(),
  audio: z
    .object({
      lufs: z.number().nullable(),
      truePeak: z.number().nullable(),
      silenceRatio: z.number().min(0).max(1),
      silenceWindows: z.array(
        z.object({ t0: z.number().nonnegative(), t1: z.number().positive() }),
      ),
    })
    .nullable(),
  evidence: z.object({
    contactSheet: z.string().min(1),
    reportHtml: z.string().min(1),
    transcriptJson: z.string().nullable(),
    transcriptVtt: z.string().nullable(),
    audioJson: z.string().nullable(),
  }),
  agent: z.object({
    status: z.enum(['used', 'not_configured', 'failed']),
    model: z.string().optional(),
    error: z.string().optional(),
  }),
  exports: z.object({
    status: z.enum(['ready', 'partial', 'failed']),
    pdf: z.string().optional(),
    pptx: z.string().optional(),
    mp3: z.string().optional(),
    errors: z.array(z.string()).default([]),
  }),
  analyzer: z.object({
    version: z.string().min(1),
    sceneDetector: z.string().min(1),
    vision: z.string().min(1),
    asr: z.string().min(1),
    asrStatus: z.enum(['pass', 'fail', 'not_run']),
    asrError: z.string().optional(),
    threshold: z.number().positive(),
    minShotSeconds: z.number().positive(),
  }),
});
export type DiagnosisReport = z.infer<typeof diagnosisReportSchema>;

export const diagnosisStateSchema = z.object({
  source: diagnosisSourceSchema.nullable(),
  report: diagnosisReportSchema.nullable(),
});
export type DiagnosisState = z.infer<typeof diagnosisStateSchema>;
