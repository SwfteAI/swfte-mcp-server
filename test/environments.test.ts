/**
 * MCP-GAPS P0/P1: environments, Sandbox, promotions, teardown, proof, confidence,
 * review sessions, approvals inbox, agent policies, deletes and data tables.
 *
 * Three kinds of test:
 *  - contract: each tool sends exactly the request the agents-service #492 controller
 *    reads and returns the recorded response untouched (fixtures/environments-review).
 *  - gates: a mutation that is not confirmed (or, for Live, not enabled by the operator)
 *    sends NO request. The mock asserts it saw zero calls.
 *  - capability: a 404 from a switched-off backend is { available:false, reason }.
 *
 * Every gate test has a negative control: the same call with the gate satisfied DOES send.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { loadConfig, type ServerConfig } from '../src/config.js';
import { SwfteApiError } from '../src/client.js';
import { allTools } from '../src/tools/index.js';
import { selectTools } from '../src/server.js';
import { executeBody } from '../src/tools/workflows.js';
import { whoamiTools } from '../src/tools/whoami.js';

const FX: Record<string, any> = JSON.parse(readFileSync(new URL('./fixtures/environments-review/backend.json', import.meta.url), 'utf8'));
const H1 = 'sha256:' + '1'.repeat(64);
const H3 = 'sha256:' + '3'.repeat(64);

const cfg = (over: Partial<ServerConfig> = {}): ServerConfig => ({ ...loadConfig({ SWFTE_PAT: 'pat_test' } as never), ...over });

function mock(responder: (o: any) => unknown | Promise<unknown> = () => ({})) {
  const calls: any[] = [];
  const client: any = {
    baseUrl: 'https://fixture.invalid',
    request: async (o: any) => {
      calls.push(o);
      return responder(o);
    },
  };
  return { calls, client };
}

const toolOf = (name: string) => {
  const t = allTools.find((x) => x.name === name);
  assert.ok(t, `${name} is not registered`);
  return t!;
};

/** Parse through the real (strict) schema, as the server does, then execute. */
async function call(name: string, input: unknown, m: ReturnType<typeof mock>, config: ServerConfig = cfg()): Promise<any> {
  const t = toolOf(name);
  return t.execute(t.inputSchema.parse(input), { client: m.client, config });
}

const notFound = (code = 'PROMOTION_DISABLED') =>
  new SwfteApiError({ status: 404, code, message: 'not found', method: 'GET', path: '/x' });
const apiError = (status: number, code: string) => new SwfteApiError({ status, code, message: code, method: 'POST', path: '/x' });

const request = {
  idempotencyKey: 'idem-zzval-0001',
  scope: 'ARTIFACT',
  artifacts: [{ kind: 'workflow', id: 'wf_zzval_1', version: '7', contentHash: H1 }],
  target: { targetId: 'do-ams3', kind: 'DIGITALOCEAN', region: 'ams3' },
  kind: 'PROMOTE',
  keepSandboxCopy: true,
};

// ---------------------------------------------------------------------------------------------
describe('contract: each tool sends what the #492 controller reads and returns the recorded JSON', () => {
  type Row = { tool: string; input: any; expect: any; fixture: string; config?: Partial<ServerConfig> };
  const rows: Row[] = [
    { tool: 'swfte_environments_list', input: {}, expect: { method: 'GET', path: '/v2/environments' }, fixture: 'environments' },
    { tool: 'swfte_environment_artifact', input: { kind: 'workflow', id: 'wf_zzval_1' }, expect: { method: 'GET', path: '/v2/environments/artifacts/workflow/wf_zzval_1' }, fixture: 'artifact' },
    { tool: 'swfte_environments_compare', input: { kind: 'workflow', id: 'wf_zzval_1', targetId: 'do-ams3' }, expect: { method: 'GET', path: '/v2/environments/compare', query: { artifactKind: 'workflow', artifactId: 'wf_zzval_1', targetId: 'do-ams3' } }, fixture: 'compare' },
    { tool: 'swfte_environments_promote_changes', input: { kind: 'workflow', id: 'wf_zzval_1', targetId: 'do-ams3', idempotencyKey: 'idem-zzval-0002', confirm: true }, expect: { method: 'POST', path: '/v2/environments/promote-changes', body: { artifactKind: 'workflow', artifactId: 'wf_zzval_1', targetId: 'do-ams3', idempotencyKey: 'idem-zzval-0002' } }, fixture: 'promotionRecord', config: { allowDeploy: true } },
    { tool: 'swfte_environments_discard', input: { kind: 'workflow', id: 'wf_zzval_1', targetId: 'do-ams3', confirm: true }, expect: { method: 'POST', path: '/v2/environments/discard', body: { artifactKind: 'workflow', artifactId: 'wf_zzval_1', targetId: 'do-ams3' } }, fixture: 'discard' },
    { tool: 'swfte_sandbox_outbox', input: { channel: 'email', limit: 20 }, expect: { method: 'GET', path: '/v2/sandbox/outbox', query: { channel: 'email', executionId: undefined, cursor: undefined, limit: 20 } }, fixture: 'outboxList' },
    { tool: 'swfte_sandbox_outbox', input: { id: 'ob_1' }, expect: { method: 'GET', path: '/v2/sandbox/outbox/ob_1' }, fixture: 'outboxList' },
    { tool: 'swfte_sandbox_captures', input: { executionId: 'ex_1' }, expect: { method: 'GET', path: '/v2/sandbox/executions/ex_1/captures' }, fixture: 'captures' },
    { tool: 'swfte_promotions_targets', input: {}, expect: { method: 'GET', path: '/v2/promotions/targets' }, fixture: 'targets' },
    { tool: 'swfte_promotions_preview', input: request, expect: { method: 'POST', path: '/v2/promotions/preview', body: request }, fixture: 'preview' },
    { tool: 'swfte_promotions_start', input: { ...request, confirm: true }, expect: { method: 'POST', path: '/v2/promotions', body: request }, fixture: 'promotionRecord', config: { allowDeploy: true } },
    { tool: 'swfte_promotions_get', input: { id: 'prm_1' }, expect: { method: 'GET', path: '/v2/promotions/prm_1' }, fixture: 'promotionRecord' },
    { tool: 'swfte_promotions_list', input: { kind: 'workflow', id: 'wf_zzval_1', limit: 5 }, expect: { method: 'GET', path: '/v2/promotions', query: { artifactKind: 'workflow', artifactId: 'wf_zzval_1', limit: 5 } }, fixture: 'promotionRecord' },
    { tool: 'swfte_promotions_rollback', input: { id: 'prm_1', confirm: true }, expect: { method: 'POST', path: '/v2/promotions/prm_1/rollback' }, fixture: 'promotionRecord', config: { allowDeploy: true } },
    { tool: 'swfte_promotions_resume', input: { id: 'prm_1', confirm: true }, expect: { method: 'POST', path: '/v2/promotions/prm_1/resume' }, fixture: 'promotionRecord', config: { allowDeploy: true } },
    { tool: 'swfte_promotions_pullback', input: { kind: 'workflow', id: 'wf_zzval_1', targetId: 'do-ams3', liveExecutionId: 'ex_live_9' }, expect: { method: 'POST', path: '/v2/promotions/pullback', body: { artifactKind: 'workflow', artifactId: 'wf_zzval_1', targetId: 'do-ams3', liveExecutionId: 'ex_live_9' } }, fixture: 'pullback' },
    { tool: 'swfte_proof_get', input: { kind: 'workflow', id: 'wf_zzval_1' }, expect: { method: 'GET', path: '/v2/proof/workflow/wf_zzval_1' }, fixture: 'proof' },
    { tool: 'swfte_proof_run', input: { kind: 'workflow', id: 'wf_zzval_1', runs: 5, fixtureSetId: 'fx_1', expectedContentHash: H1 }, expect: { method: 'POST', path: '/v2/proof/workflow/wf_zzval_1', body: { runs: 5, fixtureSetId: 'fx_1', expectedContentHash: H1 } }, fixture: 'proof' },
    { tool: 'swfte_confidence_get', input: { runId: 'cr_1' }, expect: { method: 'GET', path: '/v2/confidence/runs/cr_1' }, fixture: 'confidenceRun' },
    { tool: 'swfte_confidence_get', input: { runId: 'cr_1', part: 'findings' }, expect: { method: 'GET', path: '/v2/confidence/runs/cr_1/findings' }, fixture: 'confidenceRun' },
    { tool: 'swfte_confidence_get', input: { runId: 'cr_1', part: 'report', format: 'md' }, expect: { method: 'GET', path: '/v2/confidence/runs/cr_1/report', query: { format: 'md' } }, fixture: 'confidenceRun' },
    { tool: 'swfte_confidence_get', input: { kind: 'WORKFLOW', id: 'wf_zzval_1', contentHash: H1 }, expect: { method: 'GET', path: '/v2/confidence/results', query: { artifactKind: 'WORKFLOW', artifactId: 'wf_zzval_1', contentHash: '1'.repeat(64) } }, fixture: 'confidenceRun' },
    { tool: 'swfte_confidence_run', input: { runId: 'cr_1', confirm: true }, expect: { method: 'POST', path: '/v2/confidence/runs/cr_1/start' }, fixture: 'confidenceRun' },
    { tool: 'swfte_review_start', input: { kind: 'workflow', artifactId: 'wf_zzval_1', contentHash: H1, role: 'security', actionId: 'act_1' }, expect: { method: 'POST', path: '/v2/review/sessions', body: { kind: 'workflow', artifactId: 'wf_zzval_1', contentHash: H1, role: 'security', actionId: 'act_1' } }, fixture: 'reviewSession' },
    { tool: 'swfte_review_get', input: { kind: 'workflow', id: 'wf_zzval_1' }, expect: { method: 'GET', path: '/v2/review/sessions', query: { kind: 'workflow', artifactId: 'wf_zzval_1' } }, fixture: 'reviewList' },
    { tool: 'swfte_review_get', input: { sessionId: 'rs_1' }, expect: { method: 'GET', path: '/v2/review/sessions/rs_1' }, fixture: 'reviewSession' },
    { tool: 'swfte_review_get', input: { sessionId: 'rs_1', part: 'status' }, expect: { method: 'GET', path: '/v2/review/sessions/rs_1/status' }, fixture: 'reviewStatus' },
    { tool: 'swfte_review_get', input: { part: 'roles' }, expect: { method: 'GET', path: '/v2/review/sessions/roles' }, fixture: 'reviewRoles' },
    { tool: 'swfte_review_item', input: { sessionId: 'rs_1', itemId: 'i1', op: 'suggest', result: 'PASS', reason: 'no secrets found', evidence: [{ kind: 'proof', ref: 'pf_1' }] }, expect: { method: 'POST', path: '/v2/review/sessions/rs_1/items/i1/suggest', body: { result: 'PASS', reason: 'no secrets found', evidence: [{ kind: 'proof', ref: 'pf_1' }] } }, fixture: 'reviewSession' },
    { tool: 'swfte_review_item', input: { sessionId: 'rs_1', itemId: 'i1', op: 'check' }, expect: { method: 'POST', path: '/v2/review/sessions/rs_1/items/i1/check', body: { question: undefined } }, fixture: 'reviewSession' },
    { tool: 'swfte_review_finding', input: { sessionId: 'rs_1', itemId: 'i1', severity: 'HIGH', note: 'API key in prompt' }, expect: { method: 'POST', path: '/v2/review/sessions/rs_1/findings', body: { itemId: 'i1', severity: 'HIGH', note: 'API key in prompt' } }, fixture: 'reviewSession' },
    { tool: 'swfte_review_room', input: { actionId: 'act_1', contentHash: H1 }, expect: { method: 'GET', path: '/v2/review/act_1', query: { hash: H1 } }, fixture: 'reviewRoom' },
    { tool: 'swfte_approvals_inbox', input: {}, expect: { method: 'GET', path: '/v2/approvals/inbox', query: { status: 'pending' } }, fixture: 'inbox' },
    { tool: 'swfte_agents_policies_list', input: { agentId: 'ag_1' }, expect: { method: 'GET', path: '/v2/agents/ag_1/policies' }, fixture: 'policies' },
    { tool: 'swfte_agents_policies_set', input: { agentId: 'ag_1', name: 'Block injection', stage: 'INBOUND', priority: 50, config: { promptInjectionDetection: true, onHit: 'block' } }, expect: { method: 'POST', path: '/v2/agents/ag_1/policies', body: { name: 'Block injection', stage: 'INBOUND', priority: 50, config: { promptInjectionDetection: true, onHit: 'block' } } }, fixture: 'policy' },
    { tool: 'swfte_agents_policies_set', input: { agentId: 'ag_1', policyId: 'pol_2', name: 'Block injection', stage: 'INBOUND', config: { onHit: 'block' } }, expect: { method: 'PUT', path: '/v2/agents/ag_1/policies/pol_2', body: { name: 'Block injection', stage: 'INBOUND', config: { onHit: 'block' } } }, fixture: 'policy' },
    { tool: 'swfte_data_tables_list', input: {}, expect: { method: 'GET', path: '/v2/data-tables' }, fixture: 'dataTables' },
    { tool: 'swfte_data_tables_create', input: { name: 'leads' }, expect: { method: 'POST', path: '/v2/data-tables', body: { name: 'leads', scope: 'workspace' } }, fixture: 'dataTables' },
    { tool: 'swfte_data_tables_rows_insert', input: { tableId: 'dt_1', rows: [{ a: 1 }, { a: 2 }] }, expect: { method: 'POST', path: '/v2/data-tables/dt_1/rows', body: { rows: [{ a: 1 }, { a: 2 }] } }, fixture: 'dataTableRows' },
  ];

  for (const row of rows) {
    test(`${row.tool} ${JSON.stringify(row.expect.path)} ${row.input.part ?? ''}`, async () => {
      const m = mock(() => FX[row.fixture]);
      const out = await call(row.tool, row.input, m, cfg(row.config));
      assert.equal(m.calls.length, 1, 'exactly one backend request');
      for (const [k, v] of Object.entries(row.expect)) assert.deepEqual(m.calls[0][k], v, `${row.tool}: ${k}`);
      assert.deepEqual(out, FX[row.fixture], 'recorded response is returned untouched');
    });
  }

  test('fixture field names are the ones the spec promises (a renamed backend field fails here)', () => {
    assert.deepEqual(Object.keys(FX.environments.environments[0]).sort(), ['current', 'id', 'kind', 'label', 'targetId']);
    assert.deepEqual(Object.keys(FX.artifact.pointers[0]).sort(), ['contentHash', 'environment', 'updatedAt', 'version']);
    assert.deepEqual(Object.keys(FX.compare).sort(), ['artifactId', 'artifactKind', 'changes', 'changesAhead', 'liveVersion', 'sandboxVersion', 'targetId']);
    assert.deepEqual(Object.keys(FX.discard).sort(), ['liveVersion', 'sandboxVersion', 'status']);
    assert.ok(['PASS', 'BLOCKED', 'INCONCLUSIVE'].includes(FX.preview.result));
    assert.equal(FX.promotionRecord.state, 'LIVE');
    assert.equal(FX.pullback.liveSideEffects, 0);
  });

  test('swfte_sandbox_overview merges overview with quota (two reads)', async () => {
    const m = mock((o) => (o.path.endsWith('/quota') ? FX.quota : FX.overview));
    const out = await call('swfte_sandbox_overview', {}, m);
    assert.deepEqual(m.calls.map((c) => c.path), ['/v2/sandbox/overview', '/v2/sandbox/quota']);
    assert.deepEqual(out, { ...FX.overview, quota: FX.quota });
  });

  test('swfte_sandbox_overview keeps the overview when only quota is switched off', async () => {
    const m = mock((o) => {
      if (o.path.endsWith('/quota')) throw notFound('NOT_FOUND');
      return FX.overview;
    });
    const out = await call('swfte_sandbox_overview', {}, m);
    assert.equal(out.happened.testsRun, 4);
    assert.equal(out.quota.available, false);
  });

  test('swfte_confidence_run create sends the backend Create record, then estimates, and does NOT start', async () => {
    const m = mock((o) => (o.path.endsWith('/estimate') ? FX.confidenceEstimate : FX.confidenceCreate));
    const out = await call(
      'swfte_confidence_run',
      { kind: 'WORKFLOW', id: 'wf_zzval_1', expectedContentHash: H1, profile: 'STANDARD', budget: { persona: 1, systemUnderTest: 1, report: 1, maxSteps: 100 } },
      m,
    );
    assert.deepEqual(m.calls.map((c) => `${c.method} ${c.path}`), ['POST /v2/confidence/runs', 'POST /v2/confidence/runs/cr_1/estimate']);
    assert.deepEqual(m.calls[0].body, {
      artifactKind: 'WORKFLOW', artifactId: 'wf_zzval_1', profile: 'STANDARD', frameworks: [], seed: 0,
      budget: { persona: 1, systemUnderTest: 1, report: 1, maxSteps: 100 }, expectedContentHash: '1'.repeat(64),
    });
    assert.equal(out.runId, 'cr_1');
    assert.equal(out.started, false);
    assert.deepEqual(out.estimate, FX.confidenceEstimate);
  });

  test('workflows_execute: environment sandbox sends the server-honoured testingFlag, live strips it, omitted is unchanged', () => {
    assert.deepEqual(executeBody({ inputs: { a: 1 }, environment: 'sandbox' }), { a: 1, testingFlag: true });
    assert.deepEqual(executeBody({ inputs: { a: 1, testingFlag: true }, environment: 'live' }), { a: 1 });
    assert.deepEqual(executeBody({ inputs: { a: 1 } }), { a: 1 });
    assert.deepEqual(executeBody({}), {});
  });
});

// ---------------------------------------------------------------------------------------------
describe('gates: an unconfirmed or disabled mutation sends NO request; the satisfied call does', () => {
  const live: Array<{ tool: string; input: any; method: string; path: string }> = [
    { tool: 'swfte_environments_promote_changes', input: { kind: 'workflow', id: 'wf_zzval_1', targetId: 'do-ams3', idempotencyKey: 'idem-zzval-0002' }, method: 'POST', path: '/v2/environments/promote-changes' },
    { tool: 'swfte_promotions_start', input: request, method: 'POST', path: '/v2/promotions' },
    { tool: 'swfte_promotions_rollback', input: { id: 'prm_1' }, method: 'POST', path: '/v2/promotions/prm_1/rollback' },
    { tool: 'swfte_promotions_resume', input: { id: 'prm_1' }, method: 'POST', path: '/v2/promotions/prm_1/resume' },
  ];

  for (const g of live) {
    test(`${g.tool}: no confirm -> refusal, zero calls (even with deploys enabled)`, async () => {
      const m = mock();
      const out = await call(g.tool, g.input, m, cfg({ allowDeploy: true }));
      assert.equal(m.calls.length, 0);
      assert.equal(out.refused, true);
      assert.equal(out.dryRun, true);
      assert.equal(out.reason, 'CONFIRMATION_REQUIRED');
      assert.equal(out.wouldSend.method, g.method);
      assert.equal(out.wouldSend.path, g.path);
    });

    test(`${g.tool}: confirm but SWFTE_ALLOW_DEPLOY off -> DEPLOY_DISABLED, zero calls`, async () => {
      const m = mock();
      const out = await call(g.tool, { ...g.input, confirm: true }, m, cfg({ allowDeploy: false }));
      assert.equal(m.calls.length, 0);
      assert.equal(out.reason, 'DEPLOY_DISABLED');
      assert.match(out.message, /SWFTE_ALLOW_DEPLOY=1/);
    });

    test(`${g.tool}: negative control - confirm + allowDeploy DOES send exactly one request`, async () => {
      const m = mock(() => FX.promotionRecord);
      await call(g.tool, { ...g.input, confirm: true }, m, cfg({ allowDeploy: true }));
      assert.equal(m.calls.length, 1);
      assert.equal(m.calls[0].method, g.method);
      assert.equal(m.calls[0].path, g.path);
    });
  }

  test('discard rewinds only the Sandbox: confirm is enough, allowDeploy is not required', async () => {
    const input = { kind: 'workflow', id: 'wf_zzval_1', targetId: 'do-ams3' };
    const none = mock();
    assert.equal((await call('swfte_environments_discard', input, none, cfg({ allowDeploy: false }))).reason, 'CONFIRMATION_REQUIRED');
    assert.equal(none.calls.length, 0);
    const sent = mock(() => FX.discard);
    await call('swfte_environments_discard', { ...input, confirm: true }, sent, cfg({ allowDeploy: false }));
    assert.equal(sent.calls.length, 1);
  });

  test('confidence start spends budget: no confirm -> zero calls; confirm -> one', async () => {
    const m = mock();
    const out = await call('swfte_confidence_run', { runId: 'cr_1' }, m);
    assert.equal(m.calls.length, 0);
    assert.equal(out.reason, 'CONFIRMATION_REQUIRED');
    const sent = mock(() => FX.confidenceRun);
    await call('swfte_confidence_run', { runId: 'cr_1', confirm: true }, sent);
    assert.equal(sent.calls.length, 1);
  });

  const deletes: Array<[string, any, string]> = [
    ['swfte_workflows_delete', { workflowId: 'wf_zzval_1' }, '/v2/workflows/wf_zzval_1'],
    ['swfte_chatflows_delete', { chatFlowId: 'cf_1' }, '/v2/chatflows/cf_1'],
    ['swfte_datasets_delete', { datasetId: 'ds_1' }, '/api/v2/datasets/ds_1'],
    ['swfte_widgets_delete', { widgetId: 'wd_1' }, '/api/v2/widgets/wd_1'],
    ['swfte_data_tables_delete', { tableId: 'dt_1' }, '/v2/data-tables/dt_1'],
  ];
  for (const [name, input, path] of deletes) {
    test(`${name}: destructive, no confirm -> refused with zero calls; confirm -> DELETE ${path}`, async () => {
      assert.equal(toolOf(name).destructive, true);
      const m = mock();
      const out = await call(name, input, m);
      assert.equal(m.calls.length, 0);
      assert.equal(out.deleted, false);
      assert.equal(out.reason, 'CONFIRMATION_REQUIRED');
      const sent = mock();
      const done = await call(name, { ...input, confirm: true }, sent);
      assert.equal(sent.calls.length, 1);
      assert.equal(sent.calls[0].method, 'DELETE');
      assert.equal(sent.calls[0].path, path);
      assert.equal(done.deleted, true);
    });
  }

  test('workflow delete force:true is passed through as ?force=true; chatflow too; dataset has no force field', async () => {
    const m = mock();
    await call('swfte_workflows_delete', { workflowId: 'wf_1', force: true, confirm: true }, m);
    assert.deepEqual(m.calls[0].query, { force: true });
    assert.throws(() => toolOf('swfte_datasets_delete').inputSchema.parse({ datasetId: 'ds_1', force: true }));
  });

  test('policy delete: confirm required, then DELETE', async () => {
    const m = mock();
    const out = await call('swfte_agents_policies_delete', { agentId: 'ag_1', policyId: 'pol_1' }, m);
    assert.equal(m.calls.length, 0);
    assert.equal(out.deleted, false);
    const sent = mock();
    await call('swfte_agents_policies_delete', { agentId: 'ag_1', policyId: 'pol_1', confirm: true }, sent);
    assert.deepEqual([sent.calls[0].method, sent.calls[0].path], ['DELETE', '/v2/agents/ag_1/policies/pol_1']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('capability: a switched-off backend is { available:false, reason }, not an error', () => {
  const reads: Array<[string, any]> = [
    ['swfte_environments_list', {}],
    ['swfte_environment_artifact', { kind: 'workflow', id: 'wf_1' }],
    ['swfte_environments_compare', { kind: 'workflow', id: 'wf_1', targetId: 't1' }],
    ['swfte_sandbox_overview', {}],
    ['swfte_sandbox_outbox', {}],
    ['swfte_sandbox_captures', { executionId: 'ex_1' }],
    ['swfte_promotions_targets', {}],
    ['swfte_promotions_preview', request],
    ['swfte_promotions_get', { id: 'prm_1' }],
    ['swfte_promotions_list', { kind: 'workflow', id: 'wf_1' }],
    ['swfte_promotions_pullback', { kind: 'workflow', id: 'wf_1', targetId: 't1', liveExecutionId: 'e1' }],
    ['swfte_proof_get', { kind: 'workflow', id: 'wf_1' }],
    ['swfte_confidence_get', { runId: 'cr_1' }],
    ['swfte_review_start', { kind: 'workflow', artifactId: 'wf_1', contentHash: H1, role: 'security' }],
    ['swfte_review_get', { part: 'roles' }],
    ['swfte_review_room', { actionId: 'a1', contentHash: H1 }],
    ['swfte_approvals_inbox', {}],
  ];
  for (const [name, input] of reads) {
    test(`${name}: 404 -> available:false with a reason and the backend code`, async () => {
      const m = mock(() => {
        throw notFound('PROMOTION_DISABLED');
      });
      const out = await call(name, input, m);
      assert.equal(out.available, false);
      assert.match(out.reason, /not enabled|not found/);
      assert.equal(out.code, 'PROMOTION_DISABLED');
    });
  }

  test('negative control: a 500 is still thrown, never reported as "not enabled"', async () => {
    const m = mock(() => {
      throw apiError(500, 'INTERNAL');
    });
    await assert.rejects(call('swfte_environments_list', {}, m), (e: any) => e.status === 500);
  });

  test('negative control: a 404 with the sandbox reason carries the exact documented wording', async () => {
    const m = mock(() => {
      throw notFound();
    });
    const out = await call('swfte_environments_list', {}, m);
    assert.equal(out.reason, 'sandbox backend not enabled');
  });

  test('whoami reports sandbox availability, and a 404 is not a connection failure', async () => {
    const m = mock((o) => {
      if (o.path === '/v2/environments') throw notFound('NOT_FOUND');
      if (o.path === '/v2/workspace/members/me') return { workspaceId: 'ws1', role: 'MEMBER' };
      throw new Error('fetch failed');
    });
    const out: any = await whoamiTools[0].execute({}, { client: m.client, config: cfg() });
    assert.equal(out.connected, true);
    assert.deepEqual(out.environments, { available: false, reason: 'sandbox backend not enabled' });
    assert.equal(out.partialFailures.length, 2, 'the capability probe is not an identity failure');
  });

  test('whoami does not probe environments when the credential is dead', async () => {
    const m = mock(() => {
      throw new Error('fetch failed');
    });
    const out: any = await whoamiTools[0].execute({}, { client: m.client, config: cfg() });
    assert.equal(out.connected, false);
    assert.equal(out.environments, undefined);
    assert.ok(!m.calls.some((c) => c.path === '/v2/environments'));
  });
});

// ---------------------------------------------------------------------------------------------
describe('review authority: approvals stay with people', () => {
  test('there is no approve tool, and no tool that approves, confirms or accepts risk', () => {
    const names = allTools.map((t) => t.name);
    for (const n of names) assert.ok(!/(^|_)(approve|confirm|accept_risk)(_|$)/.test(n) || n === 'swfte_execute_approved_action', `${n} must not decide an approval`);
    assert.ok(!names.includes('swfte_action_approve'));
    // The only approval-shaped tool is sign-off, and it is hidden unless the operator opts in.
    const signoff = toolOf('swfte_review_signoff');
    assert.equal(signoff.requiresFlag, 'allowGateDecisions');
    const offNames = selectTools(allTools, loadConfig({ SWFTE_PAT: 'pat_x', SWFTE_TOOLS: 'all' } as never)).map((x) => x.name);
    assert.ok(!offNames.includes('swfte_review_signoff'));
  });

  test('reject and request-changes are registered only with SWFTE_ALLOW_GATE_DECISIONS=1', () => {
    const decisions = ['swfte_review_signoff', 'swfte_review_request_changes', 'swfte_action_reject', 'swfte_action_request_changes'];
    for (const n of decisions) assert.equal(toolOf(n).requiresFlag, 'allowGateDecisions', n);
    const off = selectTools(allTools, loadConfig({ SWFTE_PAT: 'pat_x', SWFTE_TOOLS: 'all' } as never)).map((t) => t.name);
    const on = selectTools(allTools, loadConfig({ SWFTE_PAT: 'pat_x', SWFTE_TOOLS: 'all', SWFTE_ALLOW_GATE_DECISIONS: '1' } as never)).map((t) => t.name);
    for (const n of decisions) {
      assert.ok(!off.includes(n), `${n} must be hidden by default`);
      assert.ok(on.includes(n), `${n} must appear when the operator opts in`);
    }
  });

  test('a decision still needs confirm:true even when registered', async () => {
    const m = mock();
    const out = await call('swfte_action_reject', { actionId: 'act_1', note: 'wrong target' }, m, cfg({ allowGateDecisions: true }));
    assert.equal(m.calls.length, 0);
    assert.equal(out.reason, 'CONFIRMATION_REQUIRED');
    const sent = mock(() => ({}));
    await call('swfte_action_reject', { actionId: 'act_1', note: 'wrong target', confirm: true }, sent, cfg({ allowGateDecisions: true }));
    assert.deepEqual([sent.calls[0].method, sent.calls[0].path, sent.calls[0].body.note], ['POST', '/v2/actions/act_1/reject', 'wrong target']);
  });

  describe('sign-off is bound to the exact content and plan hash', () => {
    const on = cfg({ allowGateDecisions: true });
    const session = FX.reviewSession;
    const base = { sessionId: 'rs_1', expectedContentHash: H1, expectedPlanHash: H3, note: 'reviewed', acknowledged: true, confirm: true };

    test('matching hashes: reads the session, then POSTs the sign-off', async () => {
      const m = mock((o) => (o.method === 'GET' ? session : { status: 'SIGNED_OFF' }));
      await call('swfte_review_signoff', base, m, on);
      assert.deepEqual(m.calls.map((c) => c.method + ' ' + c.path), ['GET /v2/review/sessions/rs_1', 'POST /v2/review/sessions/rs_1/signoff']);
      assert.equal(m.calls[1].body.expectedContentHash, H1);
    });

    test('stale content hash: refused, and NO POST is sent (negative control: matching hash above does send)', async () => {
      const m = mock(() => session);
      const out = await call('swfte_review_signoff', { ...base, expectedContentHash: 'sha256:' + '9'.repeat(64) }, m, on);
      assert.equal(out.refused, true);
      assert.equal(out.reason, 'STALE_CONTENT');
      assert.ok(m.calls.every((c) => c.method === 'GET'), 'nothing was posted');
    });

    test('stale plan hash: refused, no POST', async () => {
      const m = mock(() => session);
      const out = await call('swfte_review_signoff', { ...base, expectedPlanHash: 'sha256:' + '8'.repeat(64) }, m, on);
      assert.equal(out.refused, true);
      assert.ok(m.calls.every((c) => c.method === 'GET'));
    });

    test('session already flagged stale by the backend: refused even when the hashes match', async () => {
      const m = mock(() => ({ ...session, stale: true }));
      const out = await call('swfte_review_signoff', base, m, on);
      assert.equal(out.refused, true);
      assert.ok(m.calls.every((c) => c.method === 'GET'));
    });

    test('no confirm: zero calls, not even the read', async () => {
      const m = mock();
      const out = await call('swfte_review_signoff', { ...base, confirm: undefined }, m, on);
      assert.equal(m.calls.length, 0);
      assert.equal(out.reason, 'CONFIRMATION_REQUIRED');
    });

    test('the backend 409 STALE_PLAN raced after our read is a typed refusal too', async () => {
      const m = mock((o) => {
        if (o.method === 'GET') return session;
        throw apiError(409, 'STALE_PLAN');
      });
      const out = await call('swfte_review_signoff', base, m, on);
      assert.equal(out.refused, true);
      assert.equal(out.reason, 'STALE_CONTENT');
    });
  });

  test('stale hash on proof_run surfaces as a typed refusal; any other 409 is thrown', async () => {
    const stale = mock(() => {
      throw apiError(409, 'ARTIFACT_STALE');
    });
    const out = await call('swfte_proof_run', { kind: 'workflow', id: 'wf_1', runs: 3, fixtureSetId: 'fx', expectedContentHash: H1 }, stale);
    assert.equal(out.refused, true);
    assert.equal(out.reason, 'STALE_CONTENT');
    const other = mock(() => {
      throw apiError(409, 'SOMETHING_ELSE');
    });
    await assert.rejects(call('swfte_proof_run', { kind: 'workflow', id: 'wf_1', runs: 3, fixtureSetId: 'fx', expectedContentHash: H1 }, other));
  });

  test('a review started on a stale hash is the backend 409 STALE_CONTENT, not swallowed', async () => {
    const m = mock(() => {
      throw apiError(409, 'STALE_CONTENT');
    });
    await assert.rejects(call('swfte_review_start', { kind: 'workflow', artifactId: 'wf_1', contentHash: H3, role: 'security' }, m), (e: any) => e.code === 'STALE_CONTENT');
  });

  test('workspaceId / actor cannot be smuggled into a promotion request (strict schemas)', () => {
    const t = toolOf('swfte_promotions_start');
    assert.throws(() => t.inputSchema.parse({ ...request, confirm: true, workspaceId: 'other' }));
    assert.throws(() => t.inputSchema.parse({ ...request, confirm: true, actor: 'admin' }));
    assert.throws(() => t.inputSchema.parse({ ...request, confirm: true, accountId: 7 }));
    t.inputSchema.parse({ ...request, confirm: true });
    // The preview schema is the shared base, so it must be strict on its own, not only via start.
    const preview = toolOf('swfte_promotions_preview');
    for (const smuggled of [{ workspaceId: 'other' }, { actor: 'admin' }, { accountId: 7 }]) {
      assert.throws(() => preview.inputSchema.parse({ ...request, ...smuggled }), JSON.stringify(smuggled));
    }
    preview.inputSchema.parse(request);
    // Nested objects too: an artifact or target ref cannot carry extra authority fields.
    assert.throws(() => preview.inputSchema.parse({ ...request, target: { ...request.target, workspaceId: 'other' } }));
    assert.throws(() => preview.inputSchema.parse({ ...request, artifacts: [{ ...request.artifacts[0], actor: 'x' }] }));
  });
});

// ---------------------------------------------------------------------------------------------
describe('teardown', () => {
  const objects = [
    { kind: 'workflow', id: 'wf_zzval_1', promotionId: 'prm_1', deploymentId: 'dep_1' },
    { kind: 'dataset', id: 'ds_zzval_1' },
  ];

  test('dryRun is the default: nothing is sent and the plan names every step', async () => {
    const m = mock();
    const out = await call('swfte_solution_teardown', { objects }, m);
    assert.equal(m.calls.length, 0);
    assert.equal(out.dryRun, true);
    assert.deepEqual(out.objects[0].steps, ['rollback', 'terminate', 'delete']);
    assert.deepEqual(out.objects[1].steps, ['delete']);
  });

  test('dryRun:false without confirm -> refused, zero calls', async () => {
    const m = mock();
    const out = await call('swfte_solution_teardown', { objects, dryRun: false }, m, cfg({ allowDeploy: true }));
    assert.equal(m.calls.length, 0);
    assert.equal(out.reason, 'CONFIRMATION_REQUIRED');
  });

  test('a rollback in the plan needs SWFTE_ALLOW_DEPLOY; without it, zero calls', async () => {
    const m = mock();
    const out = await call('swfte_solution_teardown', { objects, dryRun: false, confirm: true }, m, cfg({ allowDeploy: false }));
    assert.equal(m.calls.length, 0);
    assert.equal(out.reason, 'DEPLOY_DISABLED');
  });

  test('without a promotion in the plan, confirm alone is enough (releasing/deleting is not a Live change)', async () => {
    const m = mock((o) => {
      if (o.method === 'GET') throw notFound('NOT_FOUND');
      return {};
    });
    const out = await call('swfte_solution_teardown', { objects: [objects[1]], dryRun: false, confirm: true }, m, cfg({ allowDeploy: false }));
    assert.equal(out.removed, 1);
  });

  test('full run: rollback, terminate, delete, then proof by re-reading (404 = REMOVED)', async () => {
    const gone = new Set<string>();
    const m = mock((o) => {
      if (o.method === 'DELETE') gone.add(o.path);
      if (o.method === 'GET') {
        if (gone.has(o.path)) throw notFound('NOT_FOUND');
        return { id: 'still-here' };
      }
      return {};
    });
    const out = await call('swfte_solution_teardown', { objects, dryRun: false, confirm: true }, m, cfg({ allowDeploy: true }));
    assert.deepEqual(
      m.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`),
      ['POST /v2/promotions/prm_1/rollback', 'POST /v1/deployments/dep_1/terminate', 'DELETE /v2/workflows/wf_zzval_1', 'DELETE /api/v2/datasets/ds_zzval_1'],
    );
    assert.deepEqual(out.objects.map((o: any) => [o.status, o.proof.getStatus]), [['REMOVED', 404], ['REMOVED', 404]]);
  });

  test('negative control: an object that survives its delete is reported STILL_PRESENT, not REMOVED', async () => {
    const m = mock((o) => (o.method === 'GET' ? { id: 'still-here' } : {}));
    const out = await call('swfte_solution_teardown', { objects: [objects[1]], dryRun: false, confirm: true }, m, cfg());
    assert.equal(out.objects[0].status, 'STILL_PRESENT');
    assert.equal(out.removed, 0);
  });

  test('a failed step stops that object (no delete after a failed rollback) and is reported', async () => {
    const m = mock((o) => {
      if (o.path.endsWith('/rollback')) throw apiError(409, 'NOT_ROLLBACKABLE');
      if (o.method === 'GET') return { id: 'still-here' };
      return {};
    });
    const out = await call('swfte_solution_teardown', { objects: [objects[0]], dryRun: false, confirm: true }, m, cfg({ allowDeploy: true }));
    assert.equal(out.objects[0].status, 'FAILED');
    assert.ok(!m.calls.some((c) => c.method === 'DELETE'));
  });

  test('prefix selection lists each kind, matches by name prefix only, and a short prefix is rejected', async () => {
    const m = mock((o) => {
      if (o.path === '/v2/workflows') return { content: [{ id: 'w1', name: 'zzval-a' }, { id: 'w2', name: 'keep-me' }] };
      if (o.path === '/api/v2/datasets') return [{ id: 'd1', name: 'zzval-ds' }];
      return [];
    });
    const out = await call('swfte_solution_teardown', { prefix: 'zzval-', kinds: ['workflow', 'dataset'] }, m);
    assert.deepEqual(out.objects.map((o: any) => `${o.kind}:${o.id}`), ['workflow:w1', 'dataset:d1']);
    assert.ok(m.calls.every((c) => c.method === 'GET'), 'a dry run only reads');
    assert.throws(() => toolOf('swfte_solution_teardown').inputSchema.parse({ prefix: 'zz' }));
    assert.throws(() => toolOf('swfte_solution_teardown').inputSchema.parse({}));
  });
});

// ---------------------------------------------------------------------------------------------
describe('surface and schema hygiene', () => {
  const ours = ['environments', 'review'];
  const mine = allTools.filter((t) => t.group && ours.includes(t.group) && /^swfte_(environment|sandbox|promotions|solution_teardown|proof|confidence|review|approvals|action_|agents_policies|data_tables|workflows_delete|chatflows_delete|datasets_delete|widgets_delete)/.test(t.name));

  test('the new tools are outside the default groups, so the default surface did not grow', () => {
    assert.ok(mine.length >= 40, `expected the full set, got ${mine.length}`);
    const advertised = new Set(selectTools(allTools, loadConfig({ SWFTE_PAT: 'pat_x' } as never)).map((t) => t.name));
    for (const t of mine) assert.ok(!advertised.has(t.name), `${t.name} must not be in the default surface`);
    assert.ok(advertised.size <= 109);
  });

  test('SWFTE_TOOLS=environments,review advertises them (and core)', () => {
    const names = new Set(selectTools(allTools, loadConfig({ SWFTE_PAT: 'pat_x', SWFTE_TOOLS: 'environments,review' } as never)).map((t) => t.name));
    for (const n of ['swfte_environments_list', 'swfte_promotions_start', 'swfte_proof_get', 'swfte_review_start', 'swfte_workflows_delete', 'swfte_build']) assert.ok(names.has(n), n);
  });

  test('every new tool is strict (unknown keys rejected) and names are unique', () => {
    const seen = new Set<string>();
    for (const t of mine) {
      assert.ok(!seen.has(t.name), `duplicate ${t.name}`);
      seen.add(t.name);
      const shape = (t.inputSchema as any)._def?.schema?._def?.schema ?? (t.inputSchema as any)._def?.schema ?? t.inputSchema;
      const unknownKeyProbe = () => t.inputSchema.parse({ __not_a_field__: 1 });
      assert.throws(unknownKeyProbe, `${t.name} must reject unknown keys`);
      void shape;
    }
  });

  test('every mutating new tool declares destructive (readOnly tools never mutate)', () => {
    for (const t of mine) assert.ok(!(t.readOnly && t.destructive), t.name);
    for (const n of ['swfte_environments_promote_changes', 'swfte_environments_discard', 'swfte_promotions_start', 'swfte_promotions_rollback', 'swfte_promotions_resume', 'swfte_solution_teardown', 'swfte_agents_policies_delete']) {
      assert.equal(toolOf(n).destructive, true, n);
    }
  });

  test('ids cannot carry a path segment', () => {
    assert.throws(() => toolOf('swfte_promotions_get').inputSchema.parse({ id: '../admin' }));
    assert.throws(() => toolOf('swfte_environment_artifact').inputSchema.parse({ kind: 'workflow', id: 'a/b' }));
    assert.throws(() => toolOf('swfte_workflows_delete').inputSchema.parse({ workflowId: '..%2f' }));
  });
});
