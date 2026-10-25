import { z } from 'zod';
import type { SwfteClient } from '../client.js';
import { SwfteApiError } from '../client.js';
import type { ToolDefinition } from './_types.js';
import { gate, ID_PATTERN } from './_gated.js';

/**
 * Object teardown and data tables: the "delete what you created" half of the
 * Sandbox -> prove -> promote loop. MCP could create these kinds but not
 * remove them, so an agency run could not leave a clean workspace.
 *
 * Grouped under `environments` (not `workflows`/`chatflows`/`datasets`, which
 * are default groups) so the default advertised surface does not grow.
 */

const Id = z.string().regex(ID_PATTERN, 'must be a plain id (letters, digits, _ . : -)');
const Workspace = { workspaceId: z.string().optional() };

export type DeletableKind = 'workflow' | 'chatflow' | 'dataset' | 'widget' | 'agent' | 'data-table';

/** One row per kind: where the object lives, and which backend delete route removes it (agents-service #492 controllers). */
export const OBJECT_ROUTES: Record<DeletableKind, { base: string; supportsForce: boolean }> = {
  workflow: { base: '/v2/workflows', supportsForce: true },
  chatflow: { base: '/v2/chatflows', supportsForce: true },
  dataset: { base: '/api/v2/datasets', supportsForce: false },
  widget: { base: '/api/v2/widgets', supportsForce: false },
  agent: { base: '/v2/agents', supportsForce: false },
  'data-table': { base: '/v2/data-tables', supportsForce: false },
};

export async function deleteObject(
  client: SwfteClient,
  kind: DeletableKind,
  id: string,
  opts: { force?: boolean; workspaceId?: string } = {},
): Promise<void> {
  const route = OBJECT_ROUTES[kind];
  await client.request({
    method: 'DELETE',
    path: `${route.base}/${encodeURIComponent(id)}`,
    query: route.supportsForce && opts.force ? { force: true } : undefined,
    workspaceId: opts.workspaceId,
    expectStatuses: [200, 202, 204],
    retries: 0,
  });
}

function deleteTool(
  name: string,
  title: string,
  kind: DeletableKind,
  idField: string,
  extra: string,
): ToolDefinition {
  const supportsForce = OBJECT_ROUTES[kind].supportsForce;
  return {
    name,
    title,
    destructive: true,
    group: 'environments',
    description:
      `Permanently delete a ${kind}. Irreversible - no undelete. ${extra} ` +
      'Without confirm:true nothing is sent and the call returns the exact request it would have made. ' +
      'Confirm the id with the matching list tool first: ids are opaque and a mistaken delete cannot be undone.',
    inputSchema: z
      .object({
        ...Workspace,
        [idField]: Id,
        ...(supportsForce ? { force: z.boolean().optional().describe('Delete even with active executions or sessions.') } : {}),
        confirm: z.boolean().optional().describe('Must be true. Stops an unattended loop destroying an object.'),
      })
      .strict(),
    execute: async (input: any, { client, config }) => {
      const id = input[idField] as string;
      const route = OBJECT_ROUTES[kind];
      const refusal = gate(input, config, {
        what: `Deleting ${kind} ${id} is permanent`,
        wouldSend: { method: 'DELETE', path: `${route.base}/${encodeURIComponent(id)}`, ...(input.force ? { query: { force: true } } : {}) },
        needsAllowDeploy: false,
      });
      if (refusal) return { deleted: false, ...refusal };
      await deleteObject(client, kind, id, { force: input.force, workspaceId: input.workspaceId });
      return { deleted: true, kind, id };
    },
  };
}

const TABLES = '/v2/data-tables';

export const lifecycleTools: ToolDefinition[] = [
  deleteTool('swfte_workflows_delete', 'Delete workflow', 'workflow', 'workflowId', 'Pass force:true only to remove a workflow that still has active executions.'),
  deleteTool('swfte_chatflows_delete', 'Delete chatflow', 'chatflow', 'chatFlowId', 'Pass force:true only to remove a chatflow that still has active sessions.'),
  deleteTool('swfte_datasets_delete', 'Delete dataset', 'dataset', 'datasetId', 'Removes the dataset and its documents and indexes.'),
  deleteTool('swfte_widgets_delete', 'Delete widget', 'widget', 'widgetId', 'Removes the widget and its deployments.'),

  {
    name: 'swfte_data_tables_list',
    title: 'List data tables',
    group: 'environments',
    readOnly: true,
    description: 'List the workspace data tables (the databases workflow nodes read and write).',
    inputSchema: z.object({ ...Workspace }).strict(),
    execute: async (input, { client }) =>
      client.request({ method: 'GET', path: TABLES, workspaceId: input.workspaceId, retries: 1 }),
  },

  {
    name: 'swfte_data_tables_create',
    title: 'Create a data table',
    group: 'environments',
    description:
      'Create a data table. scope WORKSPACE (default) is shared; scope WORKFLOW ties it to one workflow and needs workflowId. ' +
      'The name "errors" is reserved by the backend for the dead-letter table.',
    inputSchema: z
      .object({
        ...Workspace,
        name: z.string().min(1).max(120),
        scope: z.enum(['WORKSPACE', 'WORKFLOW']).optional(),
        workflowId: Id.optional(),
        description: z.string().max(500).optional(),
      })
      .strict()
      .refine((v) => v.scope !== 'WORKFLOW' || !!v.workflowId, { message: 'scope WORKFLOW requires workflowId' }),
    execute: async (input, { client }) =>
      client.request({
        method: 'POST',
        path: TABLES,
        body: {
          name: input.name,
          // The backend reads lower-case scope strings; the tool takes the Studio enum.
          scope: (input.scope ?? 'WORKSPACE').toLowerCase(),
          ...(input.workflowId ? { workflowId: input.workflowId } : {}),
          ...(input.description ? { description: input.description } : {}),
        },
        workspaceId: input.workspaceId,
        retries: 0,
      }),
  },

  {
    name: 'swfte_data_tables_rows_insert',
    title: 'Insert rows into a data table',
    group: 'environments',
    description:
      'Insert one row (row) or several (rows, at most 100) into a data table so a workflow can be tested against known data without building a seeding workflow.',
    inputSchema: z
      .object({
        ...Workspace,
        tableId: Id,
        row: z.record(z.unknown()).optional(),
        rows: z.array(z.record(z.unknown())).min(1).max(100).optional(),
      })
      .strict()
      .refine((v) => (v.row ? 1 : 0) + (v.rows ? 1 : 0) === 1, { message: 'pass exactly one of row or rows' }),
    execute: async (input, { client }) =>
      // One request: the backend takes { rows: [...] } and answers { tableId, inserted, rowIds }.
      client.request({
        method: 'POST',
        path: `${TABLES}/${encodeURIComponent(input.tableId)}/rows`,
        body: { rows: input.rows ?? [input.row!] },
        workspaceId: input.workspaceId,
        retries: 0,
      }),
  },

  deleteTool('swfte_data_tables_delete', 'Drop a data table', 'data-table', 'tableId', 'Drops the table and all of its rows.'),
];

/** Exposed for tests: does an error mean "the object is gone"? */
export const isGone = (err: unknown): boolean => err instanceof SwfteApiError && (err.status === 404 || err.status === 410);
