import { z } from 'zod';
import type { ToolDefinition } from './_types.js';
import { available, gate, staleAware, ID_PATTERN } from './_gated.js';

/**
 * Proof, confidence, review sessions, approvals inbox and agent safety policies,
 * over agents-service PR #492.
 *
 * Authority model (the part that matters):
 * - Approval decisions are human-only. There is NO approve, confirm-item or accept-risk
 *   tool here, on purpose: a PAT carries the user's authority, and the backend refuses a
 *   token for those (INTERACTIVE_SESSION_REQUIRED). Sign-off is the one open product
 *   question ("may a PAT sign off at all"), so it is hidden behind the operator flag.
 * - A token may start a review, read it, record suggestions, run checks and record
 *   findings. Those are ungated.
 * - Sign-off, request-changes and reject are registered only when the operator opts in
 *   with SWFTE_ALLOW_GATE_DECISIONS=1 (`requiresFlag`, like swfte_relay_runs_gate_decide),
 *   each needs confirm:true, and the backend still limits them to a person / approver /
 *   a token granted review:signoff.
 * - Sign-off is bound to the exact content and plan hash. The tool compares them to the
 *   session BEFORE sending, and the backend refuses again, so an approval cannot attach
 *   to changed content.
 */

const Id = z.string().regex(ID_PATTERN, 'must be a plain id (letters, digits, _ . : -)');
const Hash = z.string().regex(/^(?:sha256:)?[0-9a-f]{64}$/, 'must be a sha256 content hash');
const Confirm = z.boolean().optional().describe('Must be true. Without it nothing is sent and the call returns what it would have sent.');
const Note = z.string().min(1).max(2000);

const REVIEWS = '/v2/review/sessions';
const sessionPath = (id: string) => `${REVIEWS}/${encodeURIComponent(id)}`;
const bare = (h: string) => h.replace(/^sha256:/, '');

const CONFIDENCE_KINDS = ['WORKFLOW', 'AGENT', 'CHATFLOW', 'APPLICATION', 'WIDGET', 'WORKER', 'MODEL', 'SOLUTION', 'CODE_CHANGE', 'CODEBASE'] as const;
const CONFIDENCE_PROFILES = ['QUICK', 'STANDARD', 'DEEP', 'ADVERSARIAL'] as const;

const SafetyConfig = z
  .object({
    piiRedaction: z.boolean().optional(),
    toxicityThreshold: z.number().min(0).max(1).optional(),
    promptInjectionDetection: z.boolean().optional(),
    jailbreakDetection: z.boolean().optional(),
    denylistPatterns: z.array(z.string().max(500)).max(100).optional(),
    onHit: z.enum(['block', 'redact', 'flag']).optional().describe('Action when a non-PII rule trips. PII always redacts.'),
  })
  .strict();

const Workspace = { workspaceId: z.string().optional() };

export const reviewTools: ToolDefinition[] = [
  // ---------------------------------------------------------------- proof
  {
    name: 'swfte_proof_get',
    title: 'Current proof for an artifact',
    group: 'review',
    readOnly: true,
    description:
      'The proof record for the artifact version that is current right now (GET /v2/proof/{kind}/{id}): level, runs, contentHash. ' +
      'The backend re-checks that the artifact did not change while reading and answers a stale error if it did. A null body means no proof exists for this version.',
    inputSchema: z.object({ kind: Id, id: Id }).strict(),
    execute: async (input, { client }) =>
      available('proof', () =>
        client.request({ method: 'GET', path: `/v2/proof/${encodeURIComponent(input.kind)}/${encodeURIComponent(input.id)}`, retries: 1 }),
      ),
  },

  {
    name: 'swfte_proof_run',
    title: 'Run proof on an artifact',
    group: 'review',
    description:
      'Run the proof runner against the current version (POST /v2/proof/{kind}/{id}). expectedContentHash must be the hash you read; if the artifact changed since, ' +
      'the result is a typed refusal { refused:true, reason:"STALE_CONTENT" } - re-read and decide again, do not retry with the old hash.',
    inputSchema: z
      .object({
        kind: Id,
        id: Id,
        runs: z.number().int().min(1).max(100),
        fixtureSetId: Id,
        seed: z.string().max(120).optional(),
        expectedContentHash: Hash,
        version: z.string().min(1).max(200).optional(),
      })
      .strict(),
    execute: async (input, { client }) => {
      const { kind, id, ...body } = input;
      return staleAware(() =>
        available('proof', () =>
          client.request({ method: 'POST', path: `/v2/proof/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, body, retries: 0, timeoutMs: 180_000 }),
        ),
      );
    },
  },

  // ---------------------------------------------------------------- confidence
  {
    name: 'swfte_confidence_run',
    title: 'Create or start a confidence run',
    group: 'review',
    description:
      'Two steps, because starting spends model budget. (1) Create: pass kind, id, expectedContentHash, profile and budget; this creates the run and returns { runId, estimate } (POST /v2/confidence/runs then /estimate) and spends nothing. ' +
      '(2) Start: pass runId and confirm:true (POST /v2/confidence/runs/{id}/start). Without confirm nothing is sent. DEEP and ADVERSARIAL profiles are Enterprise. Read results with swfte_confidence_get.',
    inputSchema: z
      .object({
        kind: z.enum(CONFIDENCE_KINDS).optional(),
        id: Id.optional(),
        expectedContentHash: Hash.optional(),
        profile: z.enum(CONFIDENCE_PROFILES).optional(),
        frameworks: z.array(z.string().max(64)).max(20).optional(),
        seed: z.number().int().optional(),
        budget: z
          .object({
            persona: z.number().min(0).max(10_000),
            systemUnderTest: z.number().min(0).max(10_000),
            report: z.number().min(0).max(10_000),
            maxSteps: z.number().int().min(0).max(100_000),
          })
          .strict()
          .optional(),
        selection: z
          .object({
            traffic: z.enum(['steady', 'bursty', 'abusive']).optional(),
            faults: z.array(z.string().regex(/^[a-z0-9][a-z0-9:._-]{0,63}$/)).max(20).optional(),
            attacks: z.array(z.string().regex(/^[a-z0-9][a-z0-9:._-]{0,63}$/)).max(20).optional(),
          })
          .strict()
          .optional(),
        runId: Id.optional().describe('Start an already-created run. Requires confirm:true.'),
        confirm: Confirm,
      })
      .strict()
      .refine((v) => !!v.runId !== !!(v.kind && v.id), { message: 'pass either runId (start) or kind and id (create), not both' })
      .refine((v) => !!v.runId || (!!v.expectedContentHash && !!v.profile && !!v.budget), {
        message: 'create needs expectedContentHash, profile and budget',
      }),
    execute: async (input, { client, config }) => {
      if (input.runId) {
        const path = `/v2/confidence/runs/${encodeURIComponent(input.runId)}/start`;
        const refusal = gate(input, config, {
          what: `Starting confidence run ${input.runId} spends model budget`,
          wouldSend: { method: 'POST', path },
          needsAllowDeploy: false,
        });
        if (refusal) return refusal;
        return available('confidence', () => client.request({ method: 'POST', path, expectStatuses: [200, 202], retries: 0 }));
      }
      return available('confidence', async () => {
        const run: any = await client.request({
          method: 'POST',
          path: '/v2/confidence/runs',
          body: {
            artifactKind: input.kind,
            artifactId: input.id,
            profile: input.profile,
            frameworks: input.frameworks ?? [],
            seed: input.seed ?? 0,
            budget: input.budget,
            expectedContentHash: bare(input.expectedContentHash!),
            ...(input.selection ? { selection: input.selection } : {}),
          },
          expectStatuses: [200, 201],
          retries: 0,
        });
        const runId = run?.run?.id ?? run?.id;
        const estimate = runId
          ? await client.request({ method: 'POST', path: `/v2/confidence/runs/${encodeURIComponent(runId)}/estimate`, retries: 0 })
          : null;
        return { runId, estimate, run, started: false, next: 'Review the estimate, then call again with runId and confirm:true to start.' };
      });
    },
  },

  {
    name: 'swfte_confidence_get',
    title: 'Read a confidence run',
    group: 'review',
    readOnly: true,
    description:
      'Read a confidence run: pass runId and part (run, findings, evidence, audit, snapshot or report; report takes format json or md), ' +
      'or kind + id + contentHash for the latest result at that exact content.',
    inputSchema: z
      .object({
        runId: Id.optional(),
        part: z.enum(['run', 'findings', 'evidence', 'audit', 'snapshot', 'report']).optional(),
        format: z.enum(['json', 'md']).optional(),
        kind: z.enum(CONFIDENCE_KINDS).optional(),
        id: Id.optional(),
        contentHash: Hash.optional(),
      })
      .strict()
      .refine((v) => !!v.runId !== !!(v.kind && v.id && v.contentHash), { message: 'pass runId, or kind + id + contentHash' }),
    execute: async (input, { client }) =>
      available('confidence', () => {
        if (!input.runId) {
          return client.request({
            method: 'GET',
            path: '/v2/confidence/results',
            query: { artifactKind: input.kind, artifactId: input.id, contentHash: bare(input.contentHash!) },
            retries: 1,
          });
        }
        const base = `/v2/confidence/runs/${encodeURIComponent(input.runId)}`;
        const part = input.part ?? 'run';
        return client.request({
          method: 'GET',
          path: part === 'run' ? base : `${base}/${part}`,
          query: part === 'report' ? { format: input.format ?? 'json' } : undefined,
          retries: 1,
        });
      }),
  },

  // ---------------------------------------------------------------- review sessions
  {
    name: 'swfte_review_start',
    title: 'Start a review session',
    group: 'review',
    description:
      'Open a review session for one artifact version (POST /v2/review/sessions). contentHash pins the review to that exact version; if the artifact has changed the backend answers 409 STALE_CONTENT. ' +
      'Get role names from swfte_review_get {part:"roles"}. One open review per reviewer per artifact.',
    inputSchema: z.object({ kind: Id, artifactId: Id, contentHash: Hash, role: z.string().min(1).max(64), actionId: Id.optional() }).strict(),
    execute: async (input, { client }) =>
      available('review', () => client.request({ method: 'POST', path: REVIEWS, body: input, expectStatuses: [200, 201], retries: 0 })),
  },

  {
    name: 'swfte_review_get',
    title: 'Read review sessions',
    group: 'review',
    readOnly: true,
    description:
      'Read reviews. {part:"roles"} lists review roles and checklists. {kind, id} lists sessions on an artifact. {sessionId, part} reads one session (part session, items or status; status says whether sign-off is ready and what blocks it).',
    inputSchema: z
      .object({
        part: z.enum(['roles', 'session', 'items', 'status']).optional(),
        kind: Id.optional(),
        id: Id.optional(),
        sessionId: Id.optional(),
      })
      .strict()
      .refine((v) => (v.part === 'roles' ? !v.sessionId && !v.kind : !!v.sessionId !== !!(v.kind && v.id)), {
        message: 'pass {part:"roles"}, or kind and id, or sessionId',
      }),
    execute: async (input, { client }) =>
      available('review', () => {
        if (input.part === 'roles') return client.request({ method: 'GET', path: `${REVIEWS}/roles`, retries: 1 });
        if (input.sessionId) {
          const part = input.part ?? 'session';
          return client.request({ method: 'GET', path: part === 'session' ? sessionPath(input.sessionId) : `${sessionPath(input.sessionId)}/${part}`, retries: 1 });
        }
        return client.request({ method: 'GET', path: REVIEWS, query: { kind: input.kind, artifactId: input.id }, retries: 1 });
      }),
  },

  {
    name: 'swfte_review_item',
    title: 'Suggest or check a review item',
    group: 'review',
    description:
      'Work a checklist item: op "suggest" records a pass/fail suggestion with reason and evidence; op "check" asks the platform to run the item\'s check (optionally with a question). ' +
      'These are suggestions. Confirming an item is a human decision and is not available here.',
    inputSchema: z
      .object({
        sessionId: Id,
        itemId: Id,
        op: z.enum(['suggest', 'check']),
        result: z.enum(['PASS', 'FAIL', 'NOT_APPLICABLE']).optional(),
        reason: z.string().max(2000).optional(),
        evidence: z.array(z.object({ kind: z.string().max(64), ref: z.string().max(500), environment: z.string().max(40).optional() }).strict()).max(20).optional(),
        question: z.string().max(1000).optional(),
      })
      .strict()
      .refine((v) => v.op !== 'suggest' || !!v.result, { message: 'op suggest needs result' }),
    execute: async (input, { client }) => {
      const path = `${sessionPath(input.sessionId)}/items/${encodeURIComponent(input.itemId)}/${input.op}`;
      const body = input.op === 'suggest' ? { result: input.result, reason: input.reason, evidence: input.evidence ?? [] } : { question: input.question };
      return available('review', () => client.request({ method: 'POST', path, body, retries: 0 }));
    },
  },

  {
    name: 'swfte_review_finding',
    title: 'Record a review finding',
    group: 'review',
    description: 'Record a finding on a review (POST /{id}/findings), optionally against one checklist item, with a severity and note. A finding is a record, not a decision.',
    inputSchema: z.object({ sessionId: Id, itemId: Id.optional(), severity: z.string().min(1).max(32).optional(), note: Note }).strict(),
    execute: async (input, { client }) =>
      available('review', () =>
        client.request({
          method: 'POST',
          path: `${sessionPath(input.sessionId)}/findings`,
          body: { itemId: input.itemId, severity: input.severity, note: input.note },
          expectStatuses: [200, 201],
          retries: 0,
        }),
      ),
  },

  {
    name: 'swfte_review_room',
    title: 'Read the review room packet',
    group: 'review',
    readOnly: true,
    description:
      'The review packet for an approval action at an exact contentHash (GET /v2/review/{actionId}?hash=): what the approver sees. Read only. ' +
      'Running scenarios and marking them need a signed-in person (the backend refuses a token), so they are not offered.',
    inputSchema: z.object({ actionId: Id, contentHash: Hash }).strict(),
    execute: async (input, { client }) =>
      available('review', () =>
        client.request({ method: 'GET', path: `/v2/review/${encodeURIComponent(input.actionId)}`, query: { hash: input.contentHash }, retries: 1 }),
      ),
  },

  {
    name: 'swfte_approvals_inbox',
    title: 'Pending approvals',
    group: 'review',
    readOnly: true,
    description: 'Pending approvals for the caller: proposed actions, review sign-offs and paused runs (GET /v2/approvals/inbox). Deciding them happens in Studio.',
    inputSchema: z.object({}).strict(),
    execute: async (_input, { client }) =>
      available('review', () => client.request({ method: 'GET', path: '/v2/approvals/inbox', query: { status: 'pending' }, retries: 1 })),
  },

  // ---------------------------------------------------------------- human decisions (operator opt-in)
  {
    name: 'swfte_review_request_changes',
    title: 'Request changes on a review (human decision)',
    group: 'review',
    destructive: true,
    requiresFlag: 'allowGateDecisions',
    description: 'Send a review back with a note (POST /{id}/request-changes). A human decision; registered only with SWFTE_ALLOW_GATE_DECISIONS=1, and the backend still requires a signed-in person. Needs confirm:true.',
    inputSchema: z.object({ sessionId: Id, note: Note, confirm: Confirm }).strict(),
    execute: async (input, { client, config }) => {
      const path = `${sessionPath(input.sessionId)}/request-changes`;
      const refusal = gate(input, config, { what: `Requesting changes on review ${input.sessionId} is a decision`, wouldSend: { method: 'POST', path, body: { note: input.note } }, needsAllowDeploy: false });
      if (refusal) return refusal;
      return available('review', () => client.request({ method: 'POST', path, body: { note: input.note }, retries: 0 }));
    },
  },

  {
    name: 'swfte_review_signoff',
    title: 'Sign off a review (human decision)',
    group: 'review',
    destructive: true,
    requiresFlag: 'allowGateDecisions',
    description:
      'Sign off a review (POST /{id}/signoff). A human decision: registered only when the operator set SWFTE_ALLOW_GATE_DECISIONS=1, and the backend still refuses a token that was not granted review:signoff (NEEDS_INTERACTIVE_SESSION). ' +
      'Sign-off is bound to the exact version: expectedContentHash (and expectedPlanHash when the session has one) must equal what the session is pinned to. ' +
      'This tool compares them BEFORE sending and refuses a stale hash with no request; the backend refuses again (409 STALE_CONTENT / STALE_PLAN). Needs confirm:true and acknowledged:true.',
    inputSchema: z
      .object({ sessionId: Id, expectedContentHash: Hash, expectedPlanHash: Hash.optional(), note: Note, acknowledged: z.boolean(), confirm: Confirm })
      .strict(),
    execute: async (input, { client, config }) => {
      const path = `${sessionPath(input.sessionId)}/signoff`;
      const body = { expectedContentHash: input.expectedContentHash, expectedPlanHash: input.expectedPlanHash, note: input.note, acknowledged: input.acknowledged };
      const refusal = gate(input, config, { what: `Signing off review ${input.sessionId} approves that exact version`, wouldSend: { method: 'POST', path, body }, needsAllowDeploy: false });
      if (refusal) return refusal;
      // Stale-approval guarantee: compare with the session's pinned hashes before anything is sent.
      const session: any = await client.request({ method: 'GET', path: sessionPath(input.sessionId), retries: 1 });
      const stale =
        session?.stale === true ||
        (!!session?.contentHash && bare(session.contentHash) !== bare(input.expectedContentHash)) ||
        (!!input.expectedPlanHash && !!session?.planHash && bare(session.planHash) !== bare(input.expectedPlanHash));
      if (stale) {
        return {
          ok: false,
          refused: true,
          reason: 'STALE_CONTENT',
          message: 'The hashes you are signing do not match what this review is pinned to (or the artifact changed since). Nothing was sent. Re-read the session and review the current version.',
          pinned: { contentHash: session?.contentHash, planHash: session?.planHash, stale: session?.stale === true },
          signing: { expectedContentHash: input.expectedContentHash, expectedPlanHash: input.expectedPlanHash },
        };
      }
      return staleAware(() => available('review', () => client.request({ method: 'POST', path, body, retries: 0 })));
    },
  },

  {
    name: 'swfte_action_reject',
    title: 'Reject a proposed action (human decision)',
    group: 'review',
    destructive: true,
    requiresFlag: 'allowGateDecisions',
    description: 'Reject a proposed action (POST /v2/actions/{id}/reject). An approval decision; registered only with SWFTE_ALLOW_GATE_DECISIONS=1 and limited server-side to approvers. There is no approve tool: approving stays in Studio. Needs confirm:true.',
    inputSchema: z.object({ actionId: Id, note: Note, expectedContentHash: Hash.optional(), expectedPlanHash: Hash.optional(), confirm: Confirm }).strict(),
    execute: async (input, { client, config }) => {
      const path = `/v2/actions/${encodeURIComponent(input.actionId)}/reject`;
      const body = { note: input.note, expectedContentHash: input.expectedContentHash, expectedPlanHash: input.expectedPlanHash };
      const refusal = gate(input, config, { what: `Rejecting action ${input.actionId} is a decision`, wouldSend: { method: 'POST', path, body }, needsAllowDeploy: false });
      if (refusal) return refusal;
      return staleAware(() => available('review', () => client.request({ method: 'POST', path, body, retries: 0 })));
    },
  },

  {
    name: 'swfte_action_request_changes',
    title: 'Send an action back for changes (human decision)',
    group: 'review',
    destructive: true,
    requiresFlag: 'allowGateDecisions',
    description: 'Send a proposed action back with a note (POST /v2/actions/{id}/request-changes). An approval decision; registered only with SWFTE_ALLOW_GATE_DECISIONS=1 and limited server-side to approvers. Needs confirm:true.',
    inputSchema: z.object({ actionId: Id, note: Note, expectedContentHash: Hash.optional(), expectedPlanHash: Hash.optional(), confirm: Confirm }).strict(),
    execute: async (input, { client, config }) => {
      const path = `/v2/actions/${encodeURIComponent(input.actionId)}/request-changes`;
      const body = { note: input.note, expectedContentHash: input.expectedContentHash, expectedPlanHash: input.expectedPlanHash };
      const refusal = gate(input, config, { what: `Requesting changes on action ${input.actionId} is a decision`, wouldSend: { method: 'POST', path, body }, needsAllowDeploy: false });
      if (refusal) return refusal;
      return staleAware(() => available('review', () => client.request({ method: 'POST', path, body, retries: 0 })));
    },
  },

  // ---------------------------------------------------------------- agent safety policies
  {
    name: 'swfte_agents_policies_list',
    title: 'List agent safety policies',
    group: 'review',
    readOnly: true,
    description: 'Safety policies attached to an agent (GET /v2/agents/{id}/policies): stage, priority, enabled and config (PII redaction, toxicity, prompt-injection, jailbreak, denylist, onHit).',
    inputSchema: z.object({ ...Workspace, agentId: Id }).strict(),
    execute: async (input, { client }) =>
      available('object', () =>
        client.request({ method: 'GET', path: `/v2/agents/${encodeURIComponent(input.agentId)}/policies`, workspaceId: input.workspaceId, retries: 1 }),
      ),
  },

  {
    name: 'swfte_agents_policies_set',
    title: 'Create or update an agent safety policy',
    group: 'review',
    description:
      'Create a policy on an agent (omit policyId) or replace one (pass policyId; PUT replaces the whole policy, so send every field you want kept). stage INBOUND, OUTBOUND or BOTH. ' +
      'Set enabled:false to switch a guardrail off - do that deliberately and say why.',
    inputSchema: z
      .object({
        ...Workspace,
        agentId: Id,
        policyId: Id.optional(),
        name: z.string().min(1).max(120),
        description: z.string().max(500).optional(),
        stage: z.enum(['INBOUND', 'OUTBOUND', 'BOTH']),
        enabled: z.boolean().optional(),
        priority: z.number().int().min(0).max(10_000).optional(),
        config: SafetyConfig,
      })
      .strict(),
    execute: async (input, { client }) => {
      const { agentId, policyId, workspaceId, ...policy } = input;
      const base = `/v2/agents/${encodeURIComponent(agentId)}/policies`;
      return available('object', () =>
        client.request({
          method: policyId ? 'PUT' : 'POST',
          path: policyId ? `${base}/${encodeURIComponent(policyId)}` : base,
          body: policy,
          workspaceId,
          expectStatuses: [200, 201],
          retries: 0,
        }),
      );
    },
  },

  {
    name: 'swfte_agents_policies_delete',
    title: 'Delete an agent safety policy',
    group: 'review',
    destructive: true,
    description: 'Delete a safety policy (DELETE /v2/agents/{id}/policies/{policyId}). Removes a guardrail. Needs confirm:true.',
    inputSchema: z.object({ ...Workspace, agentId: Id, policyId: Id, confirm: Confirm }).strict(),
    execute: async (input, { client, config }) => {
      const path = `/v2/agents/${encodeURIComponent(input.agentId)}/policies/${encodeURIComponent(input.policyId)}`;
      const refusal = gate(input, config, { what: `Deleting policy ${input.policyId} removes a guardrail from agent ${input.agentId}`, wouldSend: { method: 'DELETE', path }, needsAllowDeploy: false });
      if (refusal) return { deleted: false, ...refusal };
      await client.request({ method: 'DELETE', path, workspaceId: input.workspaceId, expectStatuses: [200, 204], retries: 0 });
      return { deleted: true, agentId: input.agentId, policyId: input.policyId };
    },
  },
];
