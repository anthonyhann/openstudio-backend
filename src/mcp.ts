import { createInterface } from 'node:readline';
import { listTemplates } from './templates.js';
import { ProjectStore } from './project-store.js';
import { listVoiceCatalog } from './voice.js';
import { planReferenceReplica } from './reference/plan.js';
import {
  listStoryboardTemplates,
  listStylePacks,
  recommendStylePacks,
} from './style-packs/service.js';

type JsonRpcRequest = {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

const store = new ProjectStore();
await store.init();

const TOOL_DEFS = [
  {
    name: 'openstudio_project_status',
    description: 'Read the current project manifest, script, storyboard, covers, gates and render state.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'openstudio_list_templates',
    description: 'List installed native, MotionGit and OpenMotion template adapters and their status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'openstudio_list_voices',
    description: 'List local Voicebox and OpenFilm provider voice templates available on this machine.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'openstudio_list_style_packs',
    description:
      'Search the local style-pack registry. Returns method, palette, motion grammar, license boundary and native-look mapping; no third-party media.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        family: { type: 'string' },
        source: { type: 'string' },
        tier: { type: 'string' },
        nativeLook: { type: 'string' },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'openstudio_recommend_style',
    description:
      'Recommend style packs and one of the six knowledge-storyboard templates from a script or topic.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        aspect: { type: 'string', enum: ['9:16', '16:9', '1:1'] },
        limit: { type: 'number' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'openstudio_list_storyboard_templates',
    description: 'List the six distilled knowledge-storyboard mother templates and their beats.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'openstudio_read_evidence',
    description: 'Read gate runs and operation receipts. This tool is read-only.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'openstudio_create_candidate',
    description:
      'Create an isolated candidate shot/script snapshot for human acceptance. External agents cannot accept, sign off, select covers or publish.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        baseRevision: { type: 'string' },
        script: { type: 'string' },
        shotIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['script'],
      additionalProperties: false,
    },
  },
  {
    name: 'openstudio_reference_status',
    description: 'Read the imported reference source, structural analysis and replica plan.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'openstudio_plan_reference',
    description:
      'Map an analyzed reference to the final script and create an isolated candidate. It cannot accept the candidate, sign off or publish.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        baseRevision: { type: 'string' },
        createCandidate: { type: 'boolean' },
        force: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
];

async function resolveProject(projectId?: string) {
  if (projectId) return projectId;
  if (process.env.OPENSTUDIO_PROJECT_ID) return process.env.OPENSTUDIO_PROJECT_ID;
  const projects = await store.list();
  if (projects.length === 1 && projects[0]) return projects[0].id;
  throw new Error(
    projects.length === 0
      ? 'No OpenStudio project exists in this data directory.'
      : 'Multiple projects exist; pass projectId or set OPENSTUDIO_PROJECT_ID.',
  );
}

async function toolResult(name: string, args: Record<string, unknown>) {
  if (name === 'openstudio_project_status') {
    const id = await resolveProject(args.projectId as string | undefined);
    return store.snapshot(id, await listVoiceCatalog());
  }
  if (name === 'openstudio_list_templates') {
    return listTemplates();
  }
  if (name === 'openstudio_list_voices') {
    return { voices: await listVoiceCatalog() };
  }
  if (name === 'openstudio_list_style_packs') {
    return listStylePacks({
      q: typeof args.q === 'string' ? args.q : undefined,
      family: typeof args.family === 'string' ? args.family : undefined,
      source: typeof args.source === 'string' ? args.source : undefined,
      tier: typeof args.tier === 'string' ? args.tier : undefined,
      nativeLook: typeof args.nativeLook === 'string' ? args.nativeLook : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
    });
  }
  if (name === 'openstudio_recommend_style') {
    return recommendStylePacks({
      text: typeof args.text === 'string' ? args.text : '',
      aspect:
        args.aspect === '16:9' || args.aspect === '1:1' || args.aspect === '9:16'
          ? args.aspect
          : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
    });
  }
  if (name === 'openstudio_list_storyboard_templates') {
    return listStoryboardTemplates();
  }
  if (name === 'openstudio_read_evidence') {
    const id = await resolveProject(args.projectId as string | undefined);
    const [gates, candidates] = await Promise.all([store.readGates(id), store.readCandidates(id)]);
    return { projectId: id, gates, candidates };
  }
  if (name === 'openstudio_create_candidate') {
    const id = await resolveProject(args.projectId as string | undefined);
    const manifest = await store.readManifest(id);
    const baseRevision = String(args.baseRevision ?? manifest.currentRevision);
    if (baseRevision !== manifest.currentRevision) {
      throw new Error('baseRevision is stale; refresh project status before creating a candidate');
    }
    const script = String(args.script ?? '');
    if (!script.trim()) throw new Error('script is required');
    return store.createCandidate(id, {
      baseRevision,
      script,
      shotIds: Array.isArray(args.shotIds) ? args.shotIds.map(String) : [],
    });
  }
  if (name === 'openstudio_reference_status') {
    const id = await resolveProject(args.projectId as string | undefined);
    return store.readReference(id);
  }
  if (name === 'openstudio_plan_reference') {
    const id = await resolveProject(args.projectId as string | undefined);
    return planReferenceReplica(store, id, {
      baseRevision: typeof args.baseRevision === 'string' ? args.baseRevision : undefined,
      createCandidate: args.createCandidate !== false,
      force: args.force === true,
    });
  }
  throw new Error(`unknown tool: ${name}`);
}

function send(value: unknown) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function reply(id: JsonRpcRequest['id'], result: unknown) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id: JsonRpcRequest['id'], code: number, message: string) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(request: JsonRpcRequest) {
  if (request.method === 'initialize') {
    return reply(request.id, {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'openstudio', version: '0.1.0' },
      instructions:
        'OpenStudio exposes project reading and candidate creation. Human approval, cover selection, signoff and publishing remain unavailable to agents.',
    });
  }
  if (request.method === 'notifications/initialized') return;
  if (request.method === 'ping') return reply(request.id, {});
  if (request.method === 'tools/list') return reply(request.id, { tools: TOOL_DEFS });
  if (request.method === 'tools/call') {
    const params = request.params ?? {};
    const name = String(params.name ?? '');
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    try {
      const result = await toolResult(name, args);
      return reply(request.id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: false,
      });
    } catch (error) {
      return reply(request.id, {
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      });
    }
  }
  return fail(request.id, -32601, `method not found: ${request.method}`);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chained = Promise.resolve();
input.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let request: JsonRpcRequest;
  try {
    request = JSON.parse(trimmed) as JsonRpcRequest;
  } catch (error) {
    send({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: `parse error: ${error instanceof Error ? error.message : String(error)}` },
    });
    return;
  }
  chained = chained.then(() => handle(request)).catch((error) => {
    console.error(error);
    fail(request.id, -32603, error instanceof Error ? error.message : String(error));
  });
});
