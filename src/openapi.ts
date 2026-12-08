import { z } from 'zod';
import {
  CONTRACT_VERSION,
  asrResultSchema,
  candidateSchema,
  contentPredictionSchema,
  coverSelectionSchema,
  coverVariantSchema,
  gateRunSchema,
  pronunciationEntrySchema,
  pronunciationLexiconSchema,
  projectManifestSchema,
  renderResultSchema,
  signoffSchema,
  timelineSchema,
  voiceTakeSchema,
  voiceTemplateSchema,
} from './contract.js';
import { referenceStructureReportSchema } from './reference/structure.js';
import { templateRankingReportSchema } from './template-ranking.js';
import { templateAutoFitReportSchema } from './template-auto-fit.js';
import { nativeShotSchema } from './native-shot.js';
import { platformMatrixReportSchema } from './platform-matrix.js';
import { familyPublishPackageSchema } from './platform-package.js';
import {
  stylePackRecommendationSchema,
  stylePackSchema,
  storyboardTemplateSchema,
} from './style-packs/contract.js';
import {
  diagnosisReportSchema,
  diagnosisStateSchema,
} from './diagnosis/contract.js';

type JsonObject = Record<string, unknown>;

function component(schema: z.ZodType): JsonObject {
  const value = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io: 'output',
  }) as JsonObject;
  delete value.$schema;
  return value;
}

function jsonResponse(description: string, schema?: JsonObject) {
  return {
    description,
    ...(schema
      ? {
          content: {
            'application/json': { schema },
          },
        }
      : {}),
  };
}

function ref(name: string) {
  return { $ref: `#/components/schemas/${name}` };
}

function operation(
  tag: string,
  summary: string,
  responses: Record<string, unknown> = {
    200: jsonResponse('Successful response.'),
  },
) {
  return {
    tags: [tag],
    summary,
    responses,
  };
}

const projectResponse = {
  200: jsonResponse('Project snapshot.', ref('ProjectSnapshot')),
};

export function createOpenApiDocument() {
  const schemas: JsonObject = {
    ProjectManifest: component(projectManifestSchema),
    Timeline: component(timelineSchema),
    VoiceTemplate: component(voiceTemplateSchema),
    VoiceTake: component(voiceTakeSchema),
    AsrResult: component(asrResultSchema),
    PronunciationEntry: component(pronunciationEntrySchema),
    PronunciationLexicon: component(pronunciationLexiconSchema),
    CoverVariant: component(coverVariantSchema),
    CoverSelection: component(coverSelectionSchema),
    GateRun: component(gateRunSchema),
    Signoff: component(signoffSchema),
    RenderResult: component(renderResultSchema),
    Candidate: component(candidateSchema),
    ContentPrediction: component(contentPredictionSchema),
    TemplateRankingReport: component(templateRankingReportSchema),
    TemplateAutoFitReport: component(templateAutoFitReportSchema),
    NativeShot: component(nativeShotSchema),
    PlatformMatrixReport: component(platformMatrixReportSchema),
    FamilyPublishPackage: component(familyPublishPackageSchema),
    StylePack: component(stylePackSchema),
    StylePackRecommendation: component(stylePackRecommendationSchema),
    StoryboardTemplate: component(storyboardTemplateSchema),
    DiagnosisReport: component(diagnosisReportSchema),
    DiagnosisState: component(diagnosisStateSchema),
    CanvasImportReport: {
      type: 'object',
      required: ['schema', 'entry', 'root', 'runtime', 'metadata', 'html', 'files', 'inlined', 'warnings'],
      properties: {
        schema: { type: 'string', enum: ['openstudio.canvas-import/1'] },
        entry: { type: 'string' },
        root: { type: 'string' },
        runtime: {
          type: 'string',
          enum: ['film-frame', 'canvas-renderAt', 'canvas-seek', 'unknown'],
        },
        metadata: {
          type: 'object',
          required: ['width', 'height', 'fps', 'duration', 'sources'],
          properties: {
            width: { type: 'number' },
            height: { type: 'number' },
            fps: { type: 'number' },
            duration: { type: 'number' },
            sources: { type: 'array', items: { type: 'string' } },
          },
        },
        html: { type: 'string' },
        files: {
          type: 'array',
          items: {
            type: 'object',
            required: ['path', 'bytes'],
            properties: {
              path: { type: 'string' },
              bytes: { type: 'number' },
            },
          },
        },
        inlined: { type: 'array', items: { type: 'string' } },
        warnings: { type: 'array', items: { type: 'string' } },
      },
    },
    ReferenceStructureReport: component(referenceStructureReportSchema),
    ProjectSnapshot: {
      type: 'object',
      description:
        'The authoritative frontend read model. Files remain the source of truth; this object is assembled by ProjectStore.snapshot().',
      required: [
        'manifest',
        'script',
        'timeline',
        'brand',
        'voice',
        'covers',
        'gates',
        'signoffs',
        'render',
        'candidates',
        'operations',
        'previews',
        'reference',
        'content',
        'previewUrl',
      ],
      properties: {
        manifest: ref('ProjectManifest'),
        script: { type: 'string' },
        timeline: ref('Timeline'),
        brand: { type: 'object', additionalProperties: true },
        voice: {
          type: 'object',
          required: ['catalog', 'selectedVoiceId', 'takes', 'lexicon', 'lexiconHash'],
          properties: {
            catalog: { type: 'array', items: ref('VoiceTemplate') },
            selectedVoiceId: { type: ['string', 'null'] },
            takes: { type: 'array', items: ref('VoiceTake') },
            lexicon: ref('PronunciationLexicon'),
            lexiconHash: { type: 'string' },
          },
        },
        covers: {
          type: 'object',
          properties: {
            variants: { type: 'array', items: ref('CoverVariant') },
            selection: { anyOf: [ref('CoverSelection'), { type: 'null' }] },
          },
        },
        gates: { type: 'array', items: ref('GateRun') },
        signoffs: { type: 'array', items: ref('Signoff') },
        render: { anyOf: [ref('RenderResult'), { type: 'null' }] },
        candidates: { type: 'array', items: ref('Candidate') },
        operations: { type: 'array', items: { type: 'object', additionalProperties: true } },
        previews: { type: 'object', additionalProperties: true },
        reference: { type: 'object', additionalProperties: true },
        content: { type: 'object', additionalProperties: true },
        previewUrl: { type: 'string' },
      },
    },
  };

  return {
    openapi: '3.1.0',
    info: {
      title: 'OpenStudio Local API',
      version: CONTRACT_VERSION,
      description:
        'Local-first production API. Files in the project directory are the source of truth. The desktop shell injects a per-session bearer token through the x-openstudio-token header.',
      license: { name: 'MIT' },
    },
    servers: [{ url: 'http://127.0.0.1:4317' }],
    security: [{ localToken: [] }],
    tags: [
      { name: 'system' },
      { name: 'projects' },
      { name: 'operations' },
      { name: 'voice' },
      { name: 'style-packs' },
      { name: 'templates' },
      { name: 'custom-film' },
      { name: 'diagnosis' },
      { name: 'agent' },
      { name: 'preview' },
      { name: 'render' },
      { name: 'covers' },
      { name: 'gates' },
      { name: 'content' },
      { name: 'publish' },
      { name: 'reference' },
    ],
    paths: {
      '/api/v1/health': {
        get: operation('system', 'Health, contract version and enabled features.'),
      },
      '/api/v1/style-packs': {
        get: operation(
          'style-packs',
          'Search the local style-pack registry by family, source, tier or native look.',
          { 200: jsonResponse('Style pack list.') },
        ),
      },
      '/api/v1/style-packs/recommend': {
        post: operation(
          'style-packs',
          'Recommend style packs and one storyboard mother template from the script.',
          { 200: jsonResponse('Style recommendation.', ref('StylePackRecommendation')) },
        ),
      },
      '/api/v1/style-packs/storyboard-templates': {
        get: operation('style-packs', 'List the six distilled knowledge-storyboard templates.', {
          200: jsonResponse('Storyboard template list.'),
        }),
      },
      '/api/v1/style-packs/storyboard-templates/{id}': {
        get: operation('style-packs', 'Read one storyboard mother template.', {
          200: jsonResponse('Storyboard template.', ref('StoryboardTemplate')),
        }),
      },
      '/api/v1/style-packs/{id}': {
        get: operation('style-packs', 'Read one style pack and its license boundary.', {
          200: jsonResponse('Style pack.', ref('StylePack')),
        }),
      },
      '/api/v1/custom-film/inspect': {
        post: operation(
          'custom-film',
          'Inspect a user-selected Canvas folder: detect runtime and metadata, inline local scripts/styles/JSON, rewrite absolute paths and return a self-contained HTML report.',
          { 200: jsonResponse('Canvas import inspection.', ref('CanvasImportReport')) },
        ),
      },
      '/api/v1/projects/{id}/diagnosis': {
        get: operation('diagnosis', 'Read the uploaded short film and diagnosis report.', {
          200: jsonResponse('Short-film diagnosis state.', ref('DiagnosisState')),
        }),
      },
      '/api/v1/projects/{id}/diagnosis/import': {
        post: operation(
          'diagnosis',
          'Upload a short film for shot, rhythm, sound, emotion and copy diagnosis.',
          { 200: jsonResponse('Imported diagnosis source.', ref('DiagnosisState')) },
        ),
      },
      '/api/v1/projects/{id}/diagnosis/analyze': {
        post: operation(
          'diagnosis',
          'Analyze the uploaded short film and generate timecoded fixes plus PDF/PPTX/MP3 exports.',
          { 200: jsonResponse('Diagnosis result.', ref('DiagnosisState')) },
        ),
      },
      '/api/v1/projects/{id}/diagnosis/exports': {
        post: operation(
          'diagnosis',
          'Regenerate PDF, PPTX or MP3 diagnosis exports from the same report.',
          { 200: jsonResponse('Diagnosis result.', ref('DiagnosisState')) },
        ),
      },
      '/api/v1/diagnostics': {
        get: operation('system', 'Local runtime diagnostics with secrets redacted.'),
      },
      '/api/v1/tasks': {
        get: operation('system', 'Read the durable heavy-task queue and recent records.'),
      },
      '/api/v1/tasks/{taskId}/retry': {
        post: operation(
          'system',
          'Replay an interrupted or failed task from its persisted request descriptor.',
        ),
      },
      '/api/v1/projects': {
        get: operation('projects', 'List projects.'),
        post: operation('projects', 'Create a project from title and script.'),
      },
      '/api/v1/projects/{id}': {
        get: operation('projects', 'Read the complete project snapshot.', projectResponse),
      },
      '/api/v1/projects/{id}/script': {
        post: operation('projects', 'Update script and rebuild the deterministic timeline.', projectResponse),
      },
      '/api/v1/projects/{id}/variants': {
        post: operation(
          'projects',
          'Copy the project into an independent aspect variant with script, voice and assets.',
        ),
      },
      '/api/v1/projects/{id}/platform-matrix': {
        get: operation(
          'publish',
          'Resolve each platform to its preferred aspect variant and readiness state.',
        ),
      },
      '/api/v1/projects/{id}/platform-matrix/package': {
        get: operation(
          'publish',
          'Read the latest family publish package across aspect variants.',
        ),
        post: operation(
          'publish',
          'Build a family publish package with per-platform video, cover and metadata.',
        ),
      },
      '/api/v1/projects/{id}/timeline': {
        post: operation('projects', 'Update reversible timeline parameters.', projectResponse),
      },
      '/api/v1/projects/{id}/freeze': {
        post: operation('projects', 'Freeze the script hash for downstream gates.', projectResponse),
      },
      '/api/v1/operations': {
        post: operation('operations', 'Apply a human or agent operation through the shared gateway.'),
      },
      '/api/v1/voice/catalog': {
        get: operation('voice', 'List local Voicebox, OpenFilm provider and configured catalog voices.'),
      },
      '/api/v1/voice/runtime': {
        get: operation('voice', 'Report Voicebox and ASR runtime readiness.'),
      },
      '/api/v1/projects/{id}/voice/lexicon': {
        get: operation('voice', 'Read the project pronunciation lexicon and affected takes.'),
        put: operation('voice', 'Replace the project pronunciation lexicon.', projectResponse),
      },
      '/api/v1/projects/{id}/voice/lexicon/preview': {
        post: operation('voice', 'Apply a draft lexicon to text without persisting it.'),
      },
      '/api/v1/projects/{id}/voice/synthesize': {
        post: operation('voice', 'Synthesize one take with the selected provider and project lexicon.', {
          200: jsonResponse('Created take and the new project revision.'),
        }),
      },
      '/api/v1/projects/{id}/voice/takes/{takeId}/approve': {
        post: operation('voice', 'Record the owner listening approval for a voice take.'),
      },
      '/api/v1/projects/{id}/voice/takes/{takeId}/asr': {
        post: operation('voice', 'Re-run ASR and forced alignment for a take.'),
      },
      '/api/v1/templates': {
        get: operation('templates', 'List template drivers and readiness.'),
      },
      '/api/v1/projects/{id}/templates/prepare': {
        post: operation('templates', 'Prepare a template plan as an isolated candidate.'),
      },
      '/api/v1/projects/{id}/templates/recommendations': {
        get: operation(
          'templates',
          'Rank templates against the current timeline or reference plan with hard capacity filtering.',
        ),
      },
      '/api/v1/projects/{id}/templates/auto-fit': {
        post: operation(
          'templates',
          'Apply a ranked template, split overflowing shots and create an isolated candidate.',
        ),
      },
      '/api/v1/projects/{id}/shots/{shotId}/native-shot/auto': {
        post: operation(
          'templates',
          'Generate a deterministic native code shot and create an isolated candidate.',
        ),
      },
      '/api/v1/projects/{id}/shots/{shotId}/native-shot': {
        post: operation(
          'templates',
          'Apply a validated native shot DSL and create an isolated candidate.',
        ),
      },
      '/api/v1/projects/{id}/reference/structure-report': {
        get: operation(
          'reference',
          'Read the per-shot structural match report from reference shots to ShotSpec.',
        ),
      },
      '/api/v1/projects/{id}/agent/storyboard': {
        post: operation('agent', 'Generate a storyboard candidate from the current script.'),
      },
      '/api/v1/projects/{id}/agent/native-shot': {
        post: operation(
          'agent',
          'Generate a validated Native Shot DSL candidate for one shot.',
        ),
      },
      '/api/v1/projects/{id}/previews': {
        post: operation('preview', 'Render deterministic stills for the 3d preview gate.'),
      },
      '/api/v1/projects/{id}/previews/review': {
        post: operation('preview', 'Record the human still-frame review.'),
      },
      '/api/v1/projects/{id}/render': {
        get: operation('render', 'Read the latest render result.'),
        post: operation('render', 'Render a fixed project revision.'),
      },
      '/api/v1/projects/{id}/covers': {
        get: operation('covers', 'List cover variants.'),
        post: operation('covers', 'Generate cover candidates for the approved final cut.'),
      },
      '/api/v1/projects/{id}/covers/{coverId}': {
        post: operation('covers', 'Edit cover copy, look, source frame or evidence.'),
      },
      '/api/v1/projects/{id}/covers/select': {
        post: operation('covers', 'Bind the owner-approved main cover and platform variants.'),
      },
      '/api/v1/projects/{id}/gates/run-all': {
        post: operation('gates', 'Run all gates against the current revision.'),
      },
      '/api/v1/projects/{id}/gates/{gate}/run': {
        post: operation('gates', 'Run one gate and persist evidence.'),
      },
      '/api/v1/projects/{id}/gates/{gate}/signoff': {
        post: operation('gates', 'Record an owner signoff bound to a passing gate run.'),
      },
      '/api/v1/projects/{id}/content/predict': {
        post: operation('content', 'Freeze an immutable blind prediction for the current hashes.'),
      },
      '/api/v1/projects/{id}/content/publish': {
        post: operation('content', 'Register a manually published URL and start T+3 retro window.'),
      },
      '/api/v1/projects/{id}/publish/package': {
        get: operation('publish', 'Read the latest publish package.'),
        post: operation('publish', 'Build a platform publish package bound to the current signoff and cover.'),
      },
      '/api/v1/projects/{id}/preflight': {
        get: operation('publish', 'Read pre-publish checks.'),
      },
    },
    components: {
      securitySchemes: {
        localToken: {
          type: 'apiKey',
          in: 'header',
          name: 'x-openstudio-token',
        },
      },
      schemas,
    },
  };
}
