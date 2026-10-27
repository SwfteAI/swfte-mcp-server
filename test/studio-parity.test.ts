/**
 * F76 parity: each Studio feature has an MCP tool with the same verb calling the
 * same endpoint. Also pins auth header, 404 -> NOT_YET_AVAILABLE mapping, and
 * canvas validation == Studio's parity fixture.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { SwfteClient } from '../src/client.js';
import { selectTools } from '../src/server.js';
import { allTools } from '../src/tools/index.js';
import { studioParityTools } from '../src/tools/studio-parity.js';
import { EMPTY_CATALOG, runCommand, validateGraph } from '../src/graph-wiring/index.js';

const fixture = JSON.parse(readFileSync('test/fixtures/graph-wiring-parity-fixture.json', 'utf8'));
const tool = (n: string) => studioParityTools.find((t) => t.name === n)!;

async function viaFetch(name: string, input: any, status = 200, body: unknown = { ok: true }) {
  const orig = globalThis.fetch;
  const seen: { url: string; init: any }[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as never;
  const client = new SwfteClient(loadConfig({ SWFTE_PAT: 'pat_secret_test' } as never));
  try {
    const out = await tool(name).execute(tool(name).inputSchema.parse(input) as never, { client } as never).then((v) => ({ v }), (e) => ({ e }));
    return { seen, ...out };
  } finally { globalThis.fetch = orig; }
}

const CASES: Array<[string, any, string, string, unknown?]> = [
  ['swfte_workflow_run_checks_get', { executionId: 'ex/1' }, 'GET', '/v2/workflow-executions/ex%2F1/checks'],
  ['swfte_list_pending_gates', {}, 'GET', '/v1/relay/runs/gates/pending'],
  ['swfte_decide_gate', { runId: 'r1', gateId: 'g1', decision: 'APPROVE', note: 'ok', selectedBranch: 'a' }, 'POST', '/v1/relay/runs/r1/gate/g1', { decision: 'APPROVE', note: 'ok', selectedBranch: 'a' }],
  ['swfte_run_decisions', { executionId: 'e1' }, 'GET', '/v2/workflow-executions/e1/decisions'],
  ['swfte_run_timeline', { executionId: 'e1' }, 'GET', '/v2/workflow-executions/e1/timeline'],
  ['swfte_get_form', { path: 'lead' }, 'GET', '/v2/forms/lead'],
  ['swfte_submit_form', { path: 'lead', data: { a: 1 } }, 'POST', '/v2/forms/lead', { a: 1 }],
];

describe('request shape, auth header, 404 mapping', () => {
  for (const [name, input, method, path, body] of CASES) {
    test(`${name} -> ${method} ${path}`, async () => {
      const r = await viaFetch(name, input);
      assert.equal(r.seen.length, 1);
      assert.ok(r.seen[0]!.url.endsWith(path), r.seen[0]!.url);
      assert.equal(r.seen[0]!.init.method, method);
      assert.equal(r.seen[0]!.init.headers.Authorization, 'Bearer pat_secret_test');
      if (body) assert.deepEqual(JSON.parse(r.seen[0]!.init.body), JSON.parse(JSON.stringify(body)));
    });
    test(`${name}: 404 says not yet available, other errors pass through`, async () => {
      const r: any = await viaFetch(name, input, 404, { message: 'nope' });
      assert.equal(r.e.code, 'NOT_YET_AVAILABLE');
      assert.match(r.e.message, /not yet available on this server/);
      const r2: any = await viaFetch(name, input, 403, { message: 'denied' });
      assert.equal(r2.e.status, 403);
      assert.notEqual(r2.e.code, 'NOT_YET_AVAILABLE');
    });
  }
  test('decide_gate is hidden unless the operator opts in', () => {
    const off = selectTools(allTools, loadConfig({ SWFTE_PAT: 'pat_x', SWFTE_TOOLS: 'all' } as never)).map((t) => t.name);
    const on = selectTools(allTools, loadConfig({ SWFTE_PAT: 'pat_x', SWFTE_TOOLS: 'all', SWFTE_ALLOW_GATE_DECISIONS: '1' } as never)).map((t) => t.name);
    assert.ok(!off.includes('swfte_decide_gate'));
    assert.ok(on.includes('swfte_decide_gate'));
    assert.ok(off.includes('swfte_canvas_validate'));
  });
});

describe('canvas tools agree with the Studio parity fixture', () => {
  const ctx = { catalog: EMPTY_CATALOG };
  const client = {} as never;
  for (const [name, expected] of Object.entries<any>(fixture.validate)) {
    test(`validate ${name}`, async () => {
      const r: any = await tool('swfte_canvas_validate').execute({ graph: fixture.graphs[name] } as never, { client } as never);
      assert.equal(r.ok, expected.ok);
      assert.equal(r.summary.errorCount, expected.errorCount);
      assert.equal(r.summary.warningCount, expected.warningCount);
      assert.deepEqual(
        r.issues.map((i: any) => ({ rule: i.rule, severity: i.severity, nodeId: i.nodeId ?? null, edgeId: i.edgeId ?? null, label: i.label })),
        expected.issues,
      );
      assert.equal(r.summary.text, expected.summary);
    });
  }
  for (const c of fixture.commands as any[]) {
    test(`command ${c.graph}: ${c.text}`, () => {
      const r: any = runCommand(fixture.graphs[c.graph], c.text, ctx);
      const got = r.ok
        ? r.action === 'connect' ? { ok: true, action: r.action, edge: r.edge }
          : r.action === 'disconnect' ? { ok: true, action: r.action, removeEdgeIds: r.removeEdgeIds } : { ok: true, action: r.action }
        : { ok: false, code: r.code, reason: r.reason };
      assert.deepEqual(got, c.result);
    });
  }
  test('canvas_connect / canvas_disconnect use the same rules', async () => {
    const c: any = await tool('swfte_canvas_connect').execute({ graph: fixture.graphs.dumped, from: 'form.valid', to: 'llm.prompt' } as never, { client } as never);
    assert.equal(c.ok, true);
    assert.deepEqual(c.edge, { source: 'form', sourceHandle: 'valid', target: 'llm', targetHandle: 'prompt' });
    const bad: any = await tool('swfte_canvas_connect').execute({ graph: fixture.graphs.dumped, from: 'form.invalid', to: 'llm.prompt' } as never, { client } as never);
    assert.equal(bad.ok, false);
    const d: any = await tool('swfte_canvas_disconnect').execute({ graph: fixture.graphs.clean, from: 'form', to: 'llm' } as never, { client } as never);
    assert.equal(d.ok, true);
    assert.deepEqual(d.removeEdgeIds, ['1']);
  });
  test('sanity: fixture validate agrees directly with validateGraph', () => {
    assert.equal(validateGraph(fixture.graphs.clean, ctx).ok, fixture.validate.clean.ok);
  });
});
