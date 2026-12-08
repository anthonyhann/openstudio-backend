import { z } from 'zod';
import { chatCompletion } from '../agent/client.js';
import { readAgentConfig } from '../agent/config.js';
import { jsonObject } from '../agent/storyboard.js';
import type { DiagnosisShot, DiagnosisSource } from './contract.js';
import type { DiagnosisIssueDraft } from './rules.js';

const agentDiagnosisSchema = z.object({
  summary: z.string().min(1).max(800),
  strengths: z.array(z.string().trim().min(1).max(240)).max(5).default([]),
  issues: z
    .array(
      z.object({
        dimension: z.enum(['structure', 'shot', 'rhythm', 'sound', 'emotion', 'visual', 'copy']),
        severity: z.enum(['critical', 'major', 'minor']),
        shotId: z.string().min(1),
        start: z.number().nonnegative(),
        end: z.number().positive(),
        title: z.string().trim().min(1).max(80),
        evidence: z.string().trim().min(1).max(400),
        problem: z.string().trim().min(1).max(400),
        fix: z.string().trim().min(1).max(600),
        acceptance: z.string().trim().min(1).max(300),
        estimatedMinutes: z.number().positive().max(240).optional(),
      }),
    )
    .max(8)
    .default([]),
});

function compactShot(shot: DiagnosisShot) {
  return {
    id: shot.id,
    index: shot.index + 1,
    t0: shot.t0,
    t1: shot.t1,
    duration: shot.duration,
    text: shot.text.slice(0, 6),
    layout: shot.layout,
    meanLuma: shot.meanLuma,
    contrast: shot.contrast,
    motion: shot.motion,
    audio: shot.audio,
    speech: shot.speech
      ? {
          chars: shot.speech.chars,
          charsPerSecond: shot.speech.charsPerSecond,
          text: shot.speech.text.slice(0, 260),
        }
      : null,
  };
}

function userPrompt(input: {
  source: DiagnosisSource;
  shots: DiagnosisShot[];
  transcript: string;
  audio: unknown;
  ruleIssues: DiagnosisIssueDraft[];
}) {
  return JSON.stringify(
    {
      task: '对这条短片做可执行诊断，找出真正影响完播、理解和情绪的问题。',
      film: {
        name: input.source.originalName,
        duration: input.source.duration,
        width: input.source.width,
        height: input.source.height,
        fps: input.source.fps,
        aspect: input.source.aspect,
        hasAudio: input.source.hasAudio,
      },
      shots: input.shots.map(compactShot),
      transcript: input.transcript.slice(0, 12000),
      audio: input.audio,
      ruleFindings: input.ruleIssues.map((issue) => ({
        dimension: issue.dimension,
        severity: issue.severity,
        shotId: issue.shotId,
        start: issue.start,
        end: issue.end,
        title: issue.title,
        fix: issue.fix,
      })),
      note: '只返回 JSON。所有问题必须有 shotId、start、end、具体修改动作和验收标准。',
    },
    null,
    2,
  );
}

export type AgentDiagnosisResult = {
  status: 'used' | 'not_configured' | 'failed';
  model?: string;
  error?: string;
  summary?: string;
  strengths: string[];
  issues: DiagnosisIssueDraft[];
};

export async function generateAgentDiagnosis(input: {
  source: DiagnosisSource;
  shots: DiagnosisShot[];
  transcript: string;
  audio: unknown;
  ruleIssues: DiagnosisIssueDraft[];
}): Promise<AgentDiagnosisResult> {
  const config = await readAgentConfig();
  if (!config.configured) {
    return {
      status: 'not_configured',
      strengths: [],
      issues: [],
    };
  }
  const messages = [
    {
      role: 'system' as const,
      content: `你是 OpenStudio 的短片诊断剪辑师。你只返回一个 JSON 对象，不要 Markdown，不要解释。

你的任务不是写影评，而是把问题定位到具体镜头和时间，并给出能当天执行的修改动作。

硬约束：
- 每个问题必须绑定输入中存在的 shotId，start/end 必须落在该镜头的 t0/t1 内。
- 每个 fix 必须写清楚：在哪一秒、改什么对象、怎么改、改成多少；禁止“加强节奏”“提升质感”这类套话。
- 每个 acceptance 必须能被复核，例如“首镜不超过 3.6 秒”“0–3 秒内有一次景别变化”。
- 优先找 3–8 个真正影响完播的问题，不要凑数。
- 重点覆盖：镜头职责、结构推进、节奏、声音/口播、情绪起伏、屏幕文字。
- 不得编造画面里没有的事实；不确定就写“需人工复核”。
- strengths 只写有证据的优点，最多 4 条。

输出结构：
{
  "summary": "一句话判断这条片现在最大的问题",
  "strengths": ["..."],
  "issues": [
    {
      "dimension": "structure|shot|rhythm|sound|emotion|visual|copy",
      "severity": "critical|major|minor",
      "shotId": "s1",
      "start": 0.0,
      "end": 3.2,
      "title": "短标题",
      "evidence": "具体时间、镜头、可观察现象",
      "problem": "为什么这是问题",
      "fix": "具体到秒/帧/操作的修改动作",
      "acceptance": "改完后怎么验收",
      "estimatedMinutes": 20
    }
  ]
}`,
    },
    {
      role: 'user' as const,
      content: userPrompt(input),
    },
  ];
  let raw = '';
  try {
    const completion = await chatCompletion(config, messages);
    raw = completion.content;
  } catch (error) {
    return {
      status: 'failed',
      model: config.model,
      error: error instanceof Error ? error.message : String(error),
      strengths: [],
      issues: [],
    };
  }
  let parsed: z.infer<typeof agentDiagnosisSchema>;
  try {
    parsed = agentDiagnosisSchema.parse(jsonObject(raw));
  } catch (error) {
    return {
      status: 'failed',
      model: config.model,
      error: `Agent diagnosis output did not match the schema: ${
        error instanceof Error ? error.message : String(error)
      }`,
      strengths: [],
      issues: [],
    };
  }
  const byId = new Map(input.shots.map((shot) => [shot.id, shot]));
  const issues: DiagnosisIssueDraft[] = [];
  for (const [index, item] of parsed.issues.entries()) {
    const shot = byId.get(item.shotId);
    if (!shot) continue;
    const start = Math.max(shot.t0, Math.min(shot.t1 - 0.01, item.start));
    const end = Math.max(start + 0.01, Math.min(shot.t1, item.end));
    issues.push({
      id: `agent-${index + 1}`,
      source: 'agent',
      severity: item.severity,
      dimension: item.dimension,
      shotId: shot.id,
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
      title: item.title,
      evidence: item.evidence,
      problem: item.problem,
      fix: item.fix,
      acceptance: item.acceptance,
      ...(item.estimatedMinutes ? { estimatedMinutes: item.estimatedMinutes } : {}),
    });
  }
  return {
    status: 'used',
    model: config.model,
    summary: parsed.summary,
    strengths: parsed.strengths,
    issues,
  };
}
