import { FILM_SCHEMA } from '../contract.js';
import { validateTimeline } from '../film.js';
import { nativeTemplate } from '../templates.js';
import { now, uid } from '../util.js';
import type {
  TemplateDriver,
  TemplateInspect,
  TemplatePlan,
  TemplatePrepared,
} from './contract.js';

export class NativeTemplateDriver implements TemplateDriver {
  adapter = 'native' as const;

  async inspect(input: { templateId: string }): Promise<TemplateInspect> {
    const template = nativeTemplate(input.templateId);
    if (!template) {
      throw Object.assign(new Error('native template not found'), { statusCode: 404 });
    }
    return {
      schema: 'openstudio.template-inspect/1',
      templateId: template.id,
      adapter: 'native',
      status: 'ready',
      title: template.name,
      description: template.description,
      source: { kind: 'catalog' },
      capabilities: {
        inspect: true,
        plan: true,
        prepare: true,
        preview: true,
        render: 'after-acceptance',
      },
      segments: [],
      counts: { timingRows: 0, motionBlocks: 0, colors: 0 },
      issues: [],
      warnings: [],
    };
  }

  async plan(input: {
    templateId: string;
    baseRevision: string;
    context: Parameters<TemplateDriver['plan']>[0]['context'];
  }): Promise<TemplatePlan> {
    const template = nativeTemplate(input.templateId);
    if (!template?.look) {
      throw Object.assign(new Error('native template has no visual look'), { statusCode: 409 });
    }
    return {
      schema: 'openstudio.template-plan/1',
      id: uid(),
      projectId: input.context.manifest.id,
      baseRevision: input.baseRevision,
      templateId: template.id,
      adapter: 'native',
      status: 'ready',
      summary: `将 ${template.name} 的 ${template.look} Look 映射到 ${input.context.timeline.shots.length} 个镜头。`,
      mapping: input.context.timeline.shots.map((shot) => ({
        targetShotId: shot.id,
        visual: {
          look: template.look!,
          layout: shot.layout,
          accent: shot.accent,
          ...(shot.motion ? { motion: shot.motion } : {}),
        },
        reasons: [`native look ${template.look}`],
      })),
      warnings: ['Native driver applies the look as a candidate; copy, layout and timing remain editable per shot.'],
      issues: [],
      applyTiming: false,
      createdAt: now(),
    };
  }

  async prepare(input: {
    plan: TemplatePlan;
    context: Parameters<TemplateDriver['prepare']>[0]['context'];
  }): Promise<TemplatePrepared> {
    const byId = new Map(input.plan.mapping.map((mapping) => [mapping.targetShotId, mapping]));
    const timeline = validateTimeline({
      ...input.context.timeline,
      schema: FILM_SCHEMA,
      shots: input.context.timeline.shots.map((shot) => {
        const mapping = byId.get(shot.id);
        if (!mapping) return shot;
        return {
          ...shot,
          look: mapping.visual.look,
          layout: mapping.visual.layout,
          accent: mapping.visual.accent,
          ...(mapping.visual.motion ? { motion: mapping.visual.motion } : {}),
        };
      }),
    });
    return {
      timeline,
      summary: input.plan.summary,
      warnings: input.plan.warnings,
    };
  }

  async preview(input: { candidateId: string; preview: string }) {
    return input;
  }

  async render(input: { candidateId: string }) {
    return {
      status: 'after-acceptance' as const,
      message: `Candidate ${input.candidateId} must be accepted before the project render pipeline can run.`,
    };
  }
}
