import { z } from 'zod';
import { SwfteApiError } from '../client.js';
import type { ToolDefinition } from './_types.js';
import { available, gate, ID_PATTERN, type Unavailable } from './_gated.js';
import { OBJECT_ROUTES, deleteObject, type DeletableKind } from './lifecycle.js';

/**
 * Environments (Sandbox / Live), promotion and teardown, over agents-service
 * PR #492 (`/v2/environments`, `/v2/sandbox`, `/v2/promotions`).
 *
 * Authority model:
 * - Reads are always allowed. A backend that is switched off answers 404, which
 *   becomes `{ available:false, reason }` (see _gated.ts), never a thrown error.
 * - Anything that changes Live or provisioned capacity (promote-changes, start,
 *   rollback, resume) needs `confirm:true` AND SWFTE_ALLOW_DEPLOY=1, and sends
 *   nothing otherwise. Discard only rewinds the Sandbox, so it needs confirm.
 * - workspaceId, accountId and actor are set by the server from the verified
 *   principal. The schemas are strict, so a caller cannot supply them.
 */

const Id = z.string().regex(ID_PATTERN, 'must be a plain id (letters, digits, _ . : -)');
const Hash = z.string().regex(/^(?:sha256:)?[0-9a-f]{64}$/, 'must be a sha256 content hash');
const IdempotencyKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,119}$/, '8-120 chars: letters, digits, _ . : -');
const Confirm = z.boolean().optional().describe('Must be true to proceed. Without it nothing is sent and the call returns what it would have sent.');

const TARGET_KINDS = ['SWFTE_CLOUD', 'DIGITALOCEAN', 'RUNPOD', 'AWS_RESOURCES'] as const;

const ArtifactRef = z
  .object({ kind: Id, id: Id, version: z.string().min(1).max(200), contentHash: Hash })
  .strict();

const PromotionTarget = z
  .object({ targetId: Id, kind: z.enum(TARGET_KINDS), region: z.string().min(1).max(64) })
  .strict();

/** The caller-settable half of the backend PromotionRequest. workspaceId/accountId/actor are deliberately absent. */
const PromotionRequest = z
  .object({
    idempotencyKey: IdempotencyKey,
    scope: z.enum(['ARTIFACT', 'SOLUTION']),
    artifacts: z.array(ArtifactRef).min(1).max(100),
    solutionId: Id.optional(),
    target: PromotionTarget,
    kind: z.enum(['PROMOTE', 'PROMOTE_CHANGES', 'ROLLBACK']),
    strategy: z.string().max(64).optional(),
    keepSandboxCopy: z.boolean(),
    releasePlan: z.record(z.unknown()).optional(),
    advisoryAcknowledgements: z
      .array(z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), contextHash: Hash, decision: z.literal('PROMOTE_ANYWAY') }).strict())
      .max(16)
      .optional()
      .describe('Exact advisory id + contextHash from a promotions preview, acknowledged with PROMOTE_ANYWAY.'),
  })
  .strict();

const asBody = (req: z.infer<typeof PromotionRequest>) => ({ ...req });

export const isUnavailable = (v: unknown): v is Unavailable =>
  !!v && typeof v === 'object' && (v as { available?: unknown }).available === false;

const promotionPath = (id: string) => `/v2/promotions/${encodeURIComponent(id)}`;

const OBJECT_KINDS = ['workflow', 'chatflow', 'dataset', 'widget', 'agent', 'data-table'] as const;

/** Pull the item array out of the list shapes the list endpoints return. */
function rowsOf(page: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(page)) return page as Array<Record<string, unknown>>;
  const p = page as Record<string, unknown> | null;
  for (const key of ['content', 'items', 'data', 'workflows', 'agents', 'chatflows', 'datasets', 'widgets', 'tables']) {
    if (Array.isArray(p?.[key])) return p![key] as Array<Record<string, unknown>>;
  }
  return [];
}

export const environmentTools: ToolDefinition[] = [
  // ---------------------------------------------------------------- environments
  {
    name: 'swfte_environments_list',
    title: 'List environments',
    group: 'environments',
    readOnly: true,
    description:
      'List the workspace environments: the Sandbox and each Live target, with `current` true for the Sandbox. ' +
      'Environments are created by the platform when the Sandbox is enabled; there is no create route, so an empty list or available:false means the Sandbox is not enabled for this workspace.',
    inputSchema: z.object({}).strict(),
    execute: async (_input, { client }) =>
      available('sandbox', () => client.request({ method: 'GET', path: '/v2/environments', retries: 1 })),
  },

  {
    name: 'swfte_environment_artifact',
    title: 'Where is this artifact deployed',
    group: 'environments',
    readOnly: true,
    description:
      'Pointer associations for one artifact: which version and contentHash the Sandbox and each Live environment hold. ' +
      'An association is a stored pointer; it does not certify content or target health.',
    inputSchema: z.object({ kind: Id, id: Id }).strict(),
    execute: async (input, { client }) =>
      available('sandbox', () =>
        client.request({
          method: 'GET',
          path: `/v2/environments/artifacts/${encodeURIComponent(input.kind)}/${encodeURIComponent(input.id)}`,
          retries: 1,
        }),
      ),
  },

  {
    name: 'swfte_environments_compare',
    title: 'Compare Sandbox with Live',
    group: 'environments',
    readOnly: true,
    description:
      'What the Sandbox changes relative to a Live target: `changesAhead` and one human line per change (area graph, prompt or config). Workflows only today. ' +
      'Read this before swfte_environments_promote_changes.',
    inputSchema: z.object({ kind: z.literal('workflow'), id: Id, targetId: Id }).strict(),
    execute: async (input, { client }) =>
      available('promotion', () =>
        client.request({
          method: 'GET',
          path: '/v2/environments/compare',
          query: { artifactKind: input.kind, artifactId: input.id, targetId: input.targetId },
          retries: 1,
        }),
      ),
  },

  {
    name: 'swfte_environments_promote_changes',
    title: 'Promote Sandbox changes to Live',
    group: 'environments',
    destructive: true,
    description:
      'Move the changes the Sandbox is ahead by onto a Live target (POST /v2/environments/promote-changes). This changes what customers run. ' +
      'Needs confirm:true AND the operator opting in with SWFTE_ALLOW_DEPLOY=1; otherwise nothing is sent and you get a preview. ' +
      'Call swfte_environments_compare first, and reuse the same idempotencyKey if you must retry so a retry cannot promote twice.',
    inputSchema: z.object({ kind: z.literal('workflow'), id: Id, targetId: Id, idempotencyKey: IdempotencyKey, confirm: Confirm }).strict(),
    execute: async (input, { client, config }) => {
      const body = { artifactKind: input.kind, artifactId: input.id, targetId: input.targetId, idempotencyKey: input.idempotencyKey };
      const refusal = gate(input, config, {
        what: `Promoting ${input.kind} ${input.id} changes to Live target ${input.targetId}`,
        wouldSend: { method: 'POST', path: '/v2/environments/promote-changes', body },
        needsAllowDeploy: true,
      });
      if (refusal) return refusal;
      return available('promotion', () =>
        client.request({ method: 'POST', path: '/v2/environments/promote-changes', body, retries: 0 }),
      );
    },
  },

  {
    name: 'swfte_environments_discard',
    title: 'Discard Sandbox changes',
    group: 'environments',
    destructive: true,
    description:
      'Throw away the Sandbox edits so it again matches Live (POST /v2/environments/discard). The Live pointer is not touched, but the Sandbox work is lost. Needs confirm:true.',
    inputSchema: z.object({ kind: z.literal('workflow'), id: Id, targetId: Id, confirm: Confirm }).strict(),
    execute: async (input, { client, config }) => {
      const body = { artifactKind: input.kind, artifactId: input.id, targetId: input.targetId };
      const refusal = gate(input, config, {
        what: `Discarding the Sandbox changes to ${input.kind} ${input.id} is not recoverable`,
        wouldSend: { method: 'POST', path: '/v2/environments/discard', body },
        needsAllowDeploy: false,
      });
      if (refusal) return refusal;
      return available('promotion', () => client.request({ method: 'POST', path: '/v2/environments/discard', body, retries: 0 }));
    },
  },

  // ---------------------------------------------------------------- sandbox
  {
    name: 'swfte_sandbox_overview',
    title: 'Sandbox overview',
    group: 'environments',
    readOnly: true,
    description:
      'What is in the Sandbox and what has happened there: assets with their proof level, tests run, emails and messages captured instead of sent, and the remaining run quota.',
    inputSchema: z.object({}).strict(),
    execute: async (_input, { client }) => {
      const overview = await available('sandbox', () => client.request<Record<string, unknown>>({ method: 'GET', path: '/v2/sandbox/overview', retries: 1 }));
      if (isUnavailable(overview)) return overview;
      const quota = await available('sandbox', () => client.request({ method: 'GET', path: '/v2/sandbox/quota', retries: 1 }));
      return { ...overview, quota };
    },
  },

  {
    name: 'swfte_sandbox_outbox',
    title: 'Sandbox outbox',
    group: 'environments',
    readOnly: true,
    description:
      'The would-be sends the Sandbox captured instead of delivering: emails, messages, files, requests. Pass id for one item, otherwise list (filter by channel or executionId, page with cursor). ' +
      'Redacted payloads only. There is deliberately no send-to-me here.',
    inputSchema: z
      .object({
        id: Id.optional(),
        channel: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/i).optional(),
        executionId: Id.optional(),
        cursor: z.string().max(500).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict()
      .refine((v) => !v.id || (!v.channel && !v.executionId && !v.cursor && v.limit === undefined), { message: 'id cannot be combined with list filters' }),
    execute: async (input, { client }) =>
      available('sandbox', () =>
        input.id
          ? client.request({ method: 'GET', path: `/v2/sandbox/outbox/${encodeURIComponent(input.id)}`, retries: 1 })
          : client.request({
              method: 'GET',
              path: '/v2/sandbox/outbox',
              query: { channel: input.channel, executionId: input.executionId, cursor: input.cursor, limit: input.limit },
              retries: 1,
            }),
      ),
  },

  {
    name: 'swfte_sandbox_captures',
    title: 'Sandbox captures for a run',
    group: 'environments',
    readOnly: true,
    description: 'Per node, how many sends one Sandbox execution intercepted (total, and by emails/messages/files/requests).',
    inputSchema: z.object({ executionId: Id }).strict(),
    execute: async (input, { client }) =>
      available('sandbox', () =>
        client.request({ method: 'GET', path: `/v2/sandbox/executions/${encodeURIComponent(input.executionId)}/captures`, retries: 1 }),
      ),
  },

  // ---------------------------------------------------------------- promotions
  {
    name: 'swfte_promotions_targets',
    title: 'Promotion targets',
    group: 'environments',
    readOnly: true,
    description: 'The Live targets this workspace can promote to (SWFTE_CLOUD, DIGITALOCEAN, RUNPOD, AWS_RESOURCES) with region. Use a returned targetId and kind in a promotion request.',
    inputSchema: z.object({}).strict(),
    execute: async (_input, { client }) =>
      available('promotion', () => client.request({ method: 'GET', path: '/v2/promotions/targets', retries: 1 })),
  },

  {
    name: 'swfte_promotions_preview',
    title: 'Preview a promotion',
    group: 'environments',
    readOnly: true,
    description:
      'Run the promotion preflight without promoting (POST /v2/promotions/preview): result PASS, BLOCKED or INCONCLUSIVE, each check with its source and verdict, and advisories you must acknowledge exactly to proceed. Nothing is provisioned.',
    inputSchema: PromotionRequest,
    execute: async (input, { client }) =>
      available('promotion', () => client.request({ method: 'POST', path: '/v2/promotions/preview', body: asBody(input), retries: 0 })),
  },

  {
    name: 'swfte_promotions_start',
    title: 'Promote to Live',
    group: 'environments',
    destructive: true,
    description:
      'Start a promotion (POST /v2/promotions): provisions and deploys the proven version to a Live target. This changes what customers run and can create billable capacity. ' +
      'Needs confirm:true AND SWFTE_ALLOW_DEPLOY=1; otherwise nothing is sent. Run swfte_promotions_preview first and reuse the same idempotencyKey on retry. Then poll swfte_promotions_get until state is LIVE or FAILED.',
    inputSchema: PromotionRequest.extend({ confirm: Confirm }).strict(),
    execute: async (input, { client, config }) => {
      const { confirm: _confirm, ...request } = input;
      const body = asBody(request);
      const refusal = gate(input, config, {
        what: `Promoting ${request.artifacts.length} artifact(s) to Live target ${request.target.targetId}`,
        wouldSend: { method: 'POST', path: '/v2/promotions', body },
        needsAllowDeploy: true,
      });
      if (refusal) return refusal;
      return available('promotion', () => client.request({ method: 'POST', path: '/v2/promotions', body, retries: 0 }));
    },
  },

  {
    name: 'swfte_promotions_get',
    title: 'Get a promotion',
    group: 'environments',
    readOnly: true,
    description: 'One promotion record: state (REQUESTED, PREFLIGHT, PROVISIONING, DEPLOYING, PREPARED, LIVE, FAILED, ROLLED_BACK), proofRef, preflight, provisioned resources, deployment and live pointers.',
    inputSchema: z.object({ id: Id }).strict(),
    execute: async (input, { client }) =>
      available('promotion', () => client.request({ method: 'GET', path: promotionPath(input.id), retries: 1 })),
  },

  {
    name: 'swfte_promotions_list',
    title: 'List promotions for an artifact',
    group: 'environments',
    readOnly: true,
    description: 'Promotion attempts for one artifact, newest first.',
    inputSchema: z.object({ kind: Id, id: Id, limit: z.number().int().min(1).max(100).optional() }).strict(),
    execute: async (input, { client }) =>
      available('promotion', () =>
        client.request({
          method: 'GET',
          path: '/v2/promotions',
          query: { artifactKind: input.kind, artifactId: input.id, limit: input.limit },
          retries: 1,
        }),
      ),
  },

  {
    name: 'swfte_promotions_rollback',
    title: 'Roll back a promotion',
    group: 'environments',
    destructive: true,
    description: 'Roll a promotion back to the previous Live pointer (POST /v2/promotions/{id}/rollback). Changes Live. Needs confirm:true AND SWFTE_ALLOW_DEPLOY=1; otherwise nothing is sent.',
    inputSchema: z.object({ id: Id, confirm: Confirm }).strict(),
    execute: async (input, { client, config }) => {
      const refusal = gate(input, config, {
        what: `Rolling back promotion ${input.id} changes what is Live`,
        wouldSend: { method: 'POST', path: `${promotionPath(input.id)}/rollback` },
        needsAllowDeploy: true,
      });
      if (refusal) return refusal;
      return available('promotion', () => client.request({ method: 'POST', path: `${promotionPath(input.id)}/rollback`, retries: 0 }));
    },
  },

  {
    name: 'swfte_promotions_resume',
    title: 'Resume a promotion',
    group: 'environments',
    destructive: true,
    description: 'Resume a promotion that stopped part-way (POST /v2/promotions/{id}/resume). Continues provisioning, so it can create capacity. Needs confirm:true AND SWFTE_ALLOW_DEPLOY=1; otherwise nothing is sent.',
    inputSchema: z.object({ id: Id, confirm: Confirm }).strict(),
    execute: async (input, { client, config }) => {
      const refusal = gate(input, config, {
        what: `Resuming promotion ${input.id} continues provisioning toward Live`,
        wouldSend: { method: 'POST', path: `${promotionPath(input.id)}/resume` },
        needsAllowDeploy: true,
      });
      if (refusal) return refusal;
      return available('promotion', () => client.request({ method: 'POST', path: `${promotionPath(input.id)}/resume`, retries: 0 }));
    },
  },

  {
    name: 'swfte_promotions_pullback',
    title: 'Reproduce a failed Live run in the Sandbox',
    group: 'environments',
    description:
      'Pull a failed Live execution back into the Sandbox (POST /v2/promotions/pullback) so you can debug it with no Live side effect. Returns whether the same node and error class reproduced and `liveSideEffects` (must be 0).',
    inputSchema: z.object({ kind: Id, id: Id, targetId: Id, liveExecutionId: Id }).strict(),
    execute: async (input, { client }) =>
      available('promotion', () =>
        client.request({
          method: 'POST',
          path: '/v2/promotions/pullback',
          body: { artifactKind: input.kind, artifactId: input.id, targetId: input.targetId, liveExecutionId: input.liveExecutionId },
          retries: 0,
        }),
      ),
  },

  // ---------------------------------------------------------------- teardown
  {
    name: 'swfte_solution_teardown',
    title: 'Tear down objects (dry-run by default)',
    group: 'environments',
    destructive: true,
    description:
      'Remove what a solution run created, with proof. Name objects explicitly (objects[]) or select by name prefix (prefix, at least 4 characters such as "zzval-"). ' +
      'For each object it optionally rolls back a promotion (promotionId), terminates a deployment (deploymentId), deletes the object, then re-reads it and reports the HTTP status (a gone object reads 404). ' +
      'dryRun defaults to TRUE and sends no mutation. A real run needs dryRun:false and confirm:true, and also SWFTE_ALLOW_DEPLOY=1 when any object carries a promotionId (rollback changes Live).',
    inputSchema: z
      .object({
        prefix: z.string().min(4).max(60).optional(),
        kinds: z.array(z.enum(OBJECT_KINDS)).min(1).optional().describe('With prefix: which kinds to scan. Default all.'),
        objects: z
          .array(
            z
              .object({ kind: z.enum(OBJECT_KINDS), id: Id, promotionId: Id.optional(), deploymentId: Id.optional(), force: z.boolean().optional() })
              .strict(),
          )
          .max(100)
          .optional(),
        dryRun: z.boolean().optional().describe('Default true.'),
        confirm: Confirm,
      })
      .strict()
      .refine((v) => (v.prefix ? 1 : 0) + (v.objects?.length ? 1 : 0) >= 1, { message: 'pass prefix or objects' }),
    execute: async (input, { client, config }) => {
      type Plan = { kind: DeletableKind; id: string; name?: string; promotionId?: string; deploymentId?: string; force?: boolean };
      const plan: Plan[] = (input.objects ?? []).map((o: Plan) => ({ ...o }));

      if (input.prefix) {
        for (const kind of (input.kinds ?? OBJECT_KINDS) as DeletableKind[]) {
          const page = await client.request({
            method: 'GET',
            path: OBJECT_ROUTES[kind].base,
            query: { size: 100 },
            retries: 1,
          });
          for (const row of rowsOf(page)) {
            const name = String(row.name ?? row.title ?? '');
            const id = String(row.id ?? row.workflowId ?? '');
            if (id && name.startsWith(input.prefix) && !plan.some((p) => p.kind === kind && p.id === id)) {
              plan.push({ kind, id, name });
            }
          }
        }
      }
      if (plan.length > 100) {
        return { refused: true, reason: 'TOO_MANY_OBJECTS', message: `Selection matched ${plan.length} objects; narrow the prefix or name objects explicitly (limit 100).` };
      }

      const planned = plan.map((p) => ({
        kind: p.kind,
        id: p.id,
        name: p.name,
        steps: [p.promotionId && 'rollback', p.deploymentId && 'terminate', 'delete'].filter(Boolean) as string[],
      }));
      const dryRun = input.dryRun !== false;
      if (dryRun) return { dryRun: true, wouldTouch: planned.length, objects: planned, note: 'Nothing was changed. Re-call with dryRun:false and confirm:true to tear these down.' };

      const needsLive = plan.some((p) => p.promotionId);
      const refusal = gate(input, config, {
        what: `Tearing down ${plan.length} object(s) is permanent`,
        wouldSend: { objects: planned },
        needsAllowDeploy: needsLive,
      });
      if (refusal) return refusal;

      const results = [];
      for (const p of plan) {
        const steps: Array<{ action: string; status: string }> = [];
        let failed = false;
        const run = async (action: string, fn: () => Promise<unknown>) => {
          if (failed) return;
          try {
            await fn();
            steps.push({ action, status: 'done' });
          } catch (err) {
            failed = true;
            steps.push({ action, status: `failed: ${err instanceof SwfteApiError ? `${err.status} ${err.code}` : 'error'}` });
          }
        };
        if (p.promotionId) await run('rollback', () => client.request({ method: 'POST', path: `${promotionPath(p.promotionId!)}/rollback`, retries: 0 }));
        if (p.deploymentId) {
          await run('terminate', () =>
            client.request({ method: 'POST', path: `/v1/deployments/${encodeURIComponent(p.deploymentId!)}/terminate`, expectStatuses: [200, 202, 204], retries: 0 }),
          );
        }
        await run('delete', () => deleteObject(client, p.kind, p.id, { force: p.force }));

        // Proof: re-read the object. A removed object reads 404/410.
        let getStatus: number | null = null;
        try {
          await client.request({ method: 'GET', path: `${OBJECT_ROUTES[p.kind].base}/${encodeURIComponent(p.id)}`, retries: 0 });
          getStatus = 200;
        } catch (err) {
          getStatus = err instanceof SwfteApiError ? err.status : null;
        }
        const gone = getStatus === 404 || getStatus === 410;
        results.push({
          kind: p.kind,
          id: p.id,
          action: 'teardown',
          steps,
          status: failed ? 'FAILED' : gone ? 'REMOVED' : 'STILL_PRESENT',
          // endpointStatus is not probed: the server never fetches a caller-supplied URL.
          proof: { getStatus, endpointStatus: null },
        });
      }
      return { dryRun: false, objects: results, removed: results.filter((r) => r.status === 'REMOVED').length, total: results.length };
    },
  },
];
