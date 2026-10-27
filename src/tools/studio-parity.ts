/**
 * MCP parity for the newer Studio features. Rule: every Studio UI action has an
 * MCP tool with the same verb and arguments that calls the same backend operation.
 *
 *   Studio UI action                    MCP tool                  Endpoint
 *   Run checks panel                    swfte_workflow_run_checks_get   GET  /v2/workflow-executions/{id}/checks
 *   Human inbox (pending approvals)     swfte_list_pending_gates        GET  /v1/relay/runs/gates/pending
 *   Approve / Deny / Edit a gate        swfte_decide_gate               POST /v1/relay/runs/{runId}/gate/{gateId}
 *   Decisions tab                       swfte_run_decisions             GET  /v2/workflow-executions/{id}/decisions
 *   Timeline tab                        swfte_run_timeline              GET  /v2/workflow-executions/{id}/timeline
 *   Open a form                         swfte_get_form                  GET  /v2/forms/{path}
 *   Submit a form                       swfte_submit_form               POST /v2/forms/{path}
 *   Canvas: Validate                    swfte_canvas_validate           (pure, graph-wiring core)
 *   Canvas: Connect                     swfte_canvas_connect            (pure, graph-wiring core)
 *   Canvas: Disconnect                  swfte_canvas_disconnect         (pure, graph-wiring core)
 *   Set a Human step's config           swfte_workflows_* update  (existing; the Human step is a node config)
 *
 * Setting a Human step is a workflow node-config update; use the existing
 * workflow create/update tools rather than a duplicate here.
 *
 * Model "auto" is valid anywhere a model is accepted and is the recommended
 * default (the server picks the best available model for the task).
 *
 * Endpoints for backend PRs #495 and #497 may not be deployed yet. A 404 is
 * reported as NOT_YET_AVAILABLE; nothing is ever faked.
 */
import { z } from 'zod';
import { SwfteApiError } from '../client.js';
import type { ToolDefinition } from './_types.js';
import {
  EMPTY_CATALOG,
  graphFromServer,
  runCommand,
  validateGraph,
  type WgContext,
  type WgGraph,
} from '../graph-wiring/index.js';

const Workspace = z.object({ workspaceId: z.string().optional() });
const enc = encodeURIComponent;

/** Re-label a 404 as "endpoint not deployed here"; every other error passes through. */
export async function orNotYetAvailable<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof SwfteApiError && err.status === 404) {
      throw new SwfteApiError({
        status: 404,
        code: 'NOT_YET_AVAILABLE',
        message: `${what} is not yet available on this server (${err.method} ${err.path} returned 404).`,
        envelope: err.envelope,
        method: err.method,
        path: err.path,
        suggestedAction: 'The backend release that ships this endpoint has not reached this environment. Retry after it deploys; no data was changed.',
      });
    }
    throw err;
  }
}

const GraphInput = Workspace.extend({
  graph: z
    .object({ nodes: z.array(z.any()), edges: z.array(z.any()) })
    .optional()
    .describe('Studio canvas graph {nodes, edges} (React Flow shape).'),
  workflowId: z.string().optional().describe('Alternative to graph: load this workflow from the backend.'),
});

async function resolveGraph(
  input: { graph?: { nodes: unknown[]; edges: unknown[] }; workflowId?: string; workspaceId?: string },
  client: { request: (o: any) => Promise<unknown> },
): Promise<WgGraph> {
  if (input.graph) return input.graph as unknown as WgGraph;
  if (!input.workflowId) throw new Error('Provide graph or workflowId.');
  const wf = (await client.request({
    method: 'GET',
    path: `/v2/workflows/${enc(input.workflowId)}`,
    workspaceId: input.workspaceId,
  })) as any;
  return graphFromServer(wf?.definition ?? wf);
}

const ctx: WgContext = { catalog: EMPTY_CATALOG };

export const studioParityTools: ToolDefinition[] = [
  {
    name: 'swfte_workflow_run_checks_get',
    group: 'relay',
    title: 'Get workflow run checks',
    description: 'Fetch the post-run checks for one workflow execution (the Studio "Run checks" section). Backend may not be deployed yet; a 404 is reported as not yet available.',
    inputSchema: Workspace.extend({ executionId: z.string() }),
    readOnly: true,
    execute: async (input, { client }) =>
      orNotYetAvailable('Workflow run checks', () =>
        client.request({ method: 'GET', path: `/v2/workflow-executions/${enc(input.executionId)}/checks`, workspaceId: input.workspaceId })),
  },
  {
    name: 'swfte_list_pending_gates',
    group: 'relay',
    title: 'List pending human gates',
    description: 'List human-in-the-loop gates waiting for a decision across the workspace (the Studio human inbox).',
    inputSchema: Workspace,
    readOnly: true,
    execute: async (input, { client }) =>
      orNotYetAvailable('Pending gates', () =>
        client.request({ method: 'GET', path: '/v1/relay/runs/gates/pending', workspaceId: input.workspaceId })),
  },
  {
    name: 'swfte_decide_gate',
    group: 'relay',
    requiresFlag: 'allowGateDecisions',
    title: 'Decide a human gate',
    description: 'Operator opt-in (SWFTE_ALLOW_GATE_DECISIONS=1): human approval is not something the agent grants itself. Approve, deny or edit-and-approve a pending gate; selectedBranch picks the path for branching Human steps. Same operation as the Studio Approve/Deny/Edit buttons.',
    inputSchema: Workspace.extend({
      runId: z.string(),
      gateId: z.string(),
      decision: z.enum(['APPROVE', 'DENY', 'EDIT']),
      note: z.string().optional(),
      selectedBranch: z.string().optional(),
      editedPayload: z.record(z.unknown()).optional().describe('Required for EDIT: replacement payload.'),
    }),
    execute: async (input, { client }) =>
      orNotYetAvailable('Gate decisions', () =>
        client.request({
          method: 'POST',
          path: `/v1/relay/runs/${enc(input.runId)}/gate/${enc(input.gateId)}`,
          body: { decision: input.decision, note: input.note, selectedBranch: input.selectedBranch, editedPayload: input.editedPayload },
          workspaceId: input.workspaceId,
        })),
  },
  {
    name: 'swfte_run_decisions',
    group: 'relay',
    title: 'Get run decisions',
    description: 'List the human decisions recorded on a workflow execution (the Studio Decisions tab).',
    inputSchema: Workspace.extend({ executionId: z.string() }),
    readOnly: true,
    execute: async (input, { client }) =>
      orNotYetAvailable('Run decisions', () =>
        client.request({ method: 'GET', path: `/v2/workflow-executions/${enc(input.executionId)}/decisions`, workspaceId: input.workspaceId })),
  },
  {
    name: 'swfte_run_timeline',
    group: 'relay',
    title: 'Get run timeline',
    description: 'Fetch the ordered timeline of a workflow execution, including human waits (the Studio Timeline tab).',
    inputSchema: Workspace.extend({ executionId: z.string() }),
    readOnly: true,
    execute: async (input, { client }) =>
      orNotYetAvailable('Run timeline', () =>
        client.request({ method: 'GET', path: `/v2/workflow-executions/${enc(input.executionId)}/timeline`, workspaceId: input.workspaceId })),
  },
  {
    name: 'swfte_get_form',
    group: 'relay',
    title: 'Get form definition',
    description: 'Fetch a form definition served at /v2/forms/{path} (a Human step or form-trigger form).',
    inputSchema: Workspace.extend({ path: z.string().min(1) }),
    readOnly: true,
    execute: async (input, { client }) =>
      orNotYetAvailable('Forms', () =>
        client.request({ method: 'GET', path: `/v2/forms/${enc(input.path)}`, workspaceId: input.workspaceId })),
  },
  {
    name: 'swfte_submit_form',
    group: 'relay',
    title: 'Submit a form',
    description: 'Submit data to a form at /v2/forms/{path}. Same operation as pressing Submit in Studio; this may start or resume a workflow run.',
    inputSchema: Workspace.extend({ path: z.string().min(1), data: z.record(z.unknown()) }),
    execute: async (input, { client }) =>
      orNotYetAvailable('Forms', () =>
        client.request({ method: 'POST', path: `/v2/forms/${enc(input.path)}`, body: input.data, workspaceId: input.workspaceId })),
  },
  {
    name: 'swfte_canvas_validate',
    group: 'relay',
    title: 'Validate a workflow canvas graph',
    description: 'Run the Studio canvas validator (unwired inputs, missing trigger, cycles, missing config, unconnected branches) on a graph or a stored workflow. Identical rules to the Studio Validate button. Read-only.',
    inputSchema: GraphInput,
    readOnly: true,
    execute: async (input, { client }) => {
      const v = validateGraph(await resolveGraph(input, client), ctx);
      return { ok: v.ok, summary: v.summary, issues: v.issues };
    },
  },
  {
    name: 'swfte_canvas_connect',
    group: 'relay',
    title: 'Connect two canvas nodes',
    description: 'Check and plan an edge `from` -> `to` (node ids, optionally `node.port`) with the Studio connection rules. Returns the edge to add or the refusal reason; does not persist (save via the workflow update tools).',
    inputSchema: GraphInput.extend({ from: z.string(), to: z.string() }),
    readOnly: true,
    execute: async (input, { client }) =>
      runCommand(await resolveGraph(input, client), `connect ${input.from} -> ${input.to}`, ctx),
  },
  {
    name: 'swfte_canvas_disconnect',
    group: 'relay',
    title: 'Disconnect two canvas nodes',
    description: 'Plan removal of the edge(s) `from` -> `to` (node ids, optionally `node.port`). Returns the edge ids to remove; does not persist.',
    inputSchema: GraphInput.extend({ from: z.string(), to: z.string() }),
    readOnly: true,
    execute: async (input, { client }) =>
      runCommand(await resolveGraph(input, client), `disconnect ${input.from} -> ${input.to}`, ctx),
  },
];
