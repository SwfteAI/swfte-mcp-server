// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/validate-graph.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Live graph validator for the workflow canvas. Pure: takes plain
 * `{nodes, edges}` plus a catalog and returns every wiring/config problem.
 * Shared with Cortex (see parity-fixture.json).
 *
 * Rule                  Severity  Server (WorkflowDefinitionValidator / NodeConfigValidator / WorkflowGraph)
 * no-trigger            error     client-only (server: "no start node" only at execute)
 * trigger-no-outgoing   error     client-only
 * input-not-connected   error     client-only ("Not connected" / "Missing input")
 * incompatible-edge     error     CLIENT-ONLY: the server never checks port types
 * dangling-edge         error     both (server: ERROR)
 * edge-into-trigger     error     both (server: start with an incoming edge is an execute error)
 * unreachable           error     client-only
 * cycle                 error     both (server: WARN on save, ERROR on validate/execute)
 * loop-back-edge        error     both (server R7: ERROR on every path)
 * config-missing        error     both (server: NodeConfigValidator, but only at create/execute/validate)
 * branch-unconnected    warning   both (server: IF_ELSE with no/unlabelled outgoing edges: WARN)
 * duplicate-edge        warning   both (server: WARN)
 *
 * A wired input port satisfies a required config field of the same id (a
 * wired `prompt` clears "Needs prompt"). The server still wants `config.prompt`
 * at execute: that gap is a listed follow-up, not mirrored here.
 */
import { SERVER_CONFIG_RULES } from './server-config-rules'
import {
  allowsCycle, branchPorts, edgeHitsInput, edgeLeavesOutput, isTriggerNode, listPorts, nodeLabel, nodeTypeOf,
  portIncompatibility, primaryPort, resolvePort,
} from './ports'
import type { WgContext, WgEdge, WgGraph, WgNode } from './types'

export type IssueSeverity = 'error' | 'warning'

export type GraphRule
  = | 'no-trigger' | 'trigger-no-outgoing' | 'input-not-connected' | 'incompatible-edge' | 'dangling-edge'
  | 'edge-into-trigger' | 'unreachable' | 'cycle' | 'loop-back-edge' | 'config-missing'
  | 'branch-unconnected' | 'duplicate-edge'

export type GraphIssue = {
  id: string
  rule: GraphRule
  severity: IssueSeverity
  nodeId?: string
  edgeId?: string
  /** Short chip text shown on the node ("Not connected", "Setup required"). */
  label: string
  /** One-line explanation ("Needs prompt"). */
  detail: string
}

export type NodeIssueState = {
  severity: IssueSeverity
  label: string
  detail?: string
  issues: GraphIssue[]
}

export type GraphValidation = {
  issues: GraphIssue[]
  errors: GraphIssue[]
  warnings: GraphIssue[]
  byNode: Record<string, NodeIssueState>
  /** True when there are no errors (warnings allowed): Run / Publish may proceed. */
  ok: boolean
  summary: { errorCount: number; warningCount: number; text: string; firstNodeId?: string }
}

/** Test seam: rules switched off by id, for negative controls. */
export type ValidateOptions = { disable?: ReadonlyArray<GraphRule> }

const isEmptyValue = (v: unknown): boolean =>
  v == null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0)

export function readConfig(node: WgNode): Record<string, unknown> {
  const d = node.data ?? {}
  const c = d.config ?? d.configuration
  return c && typeof c === 'object' ? (c as Record<string, unknown>) : {}
}

export function hasConfig(node: WgNode): boolean {
  const d = node.data ?? {}
  return (d.config != null && typeof d.config === 'object') || (d.configuration != null && typeof d.configuration === 'object')
}

const humanize = (key: string): string =>
  key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase()

/** Config fields the node still needs, catalog `required` plus the mirrored server rules. */
export function missingConfig(node: WgNode, wiredInputIds: ReadonlySet<string>, ctx: WgContext): string[] {
  // Nodes that carry no config object (legacy editor blocks keep their fields on `data`)
  // are not judged: absent config is unknown, not empty.
  if (!hasConfig(node)) return []
  const config = readConfig(node)
  const type = nodeTypeOf(node)
  const missing: string[] = []
  const filled = (key: string): boolean => !isEmptyValue(config[key]) || wiredInputIds.has(key)

  const schema = ctx.catalog.get(type)?.configSchema
  if (schema) {
    for (const [key, defRaw] of Object.entries(schema)) {
      if ((defRaw as any)?.required !== true || key === 'workflowId') continue
      if (key === 'credentialId' || /credential/i.test(key)) {
        if (isEmptyValue(config.credentialId) && isEmptyValue(config[key])) missing.push('credentials')
        continue
      }
      if (!filled(key)) missing.push(humanize(key))
    }
  }
  for (const rule of SERVER_CONFIG_RULES[type] ?? []) {
    const alts = typeof rule === 'string' ? [rule] : rule
    if (alts.some(filled)) continue
    const name = humanize(alts[0])
    if (!missing.includes(name)) missing.push(name)
  }
  return missing
}

/** Tarjan strongly connected components over node ids. */
function sccs(ids: string[], adj: Map<string, string[]>): string[][] {
  let index = 0
  const idx = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const out: string[][] = []
  const visit = (v: string): void => {
    idx.set(v, index)
    low.set(v, index)
    index++
    stack.push(v)
    onStack.add(v)
    for (const w of adj.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w)
        low.set(v, Math.min(low.get(v)!, low.get(w)!))
      }
      else if (onStack.has(w)) {
        const lowV = low.get(v)!
        const idxW = idx.get(w)!
        low.set(v, Math.min(lowV, idxW))
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = []
      let w: string
      do {
        w = stack.pop()!
        onStack.delete(w)
        comp.push(w)
      } while (w !== v)
      out.push(comp)
    }
  }
  for (const id of ids) if (!idx.has(id)) visit(id)
  return out
}

export function validateGraph(graph: WgGraph, ctx: WgContext, options: ValidateOptions = {}): GraphValidation {
  const off = new Set(options.disable ?? [])
  const issues: GraphIssue[] = []
  const add = (i: Omit<GraphIssue, 'id'>): void => {
    if (off.has(i.rule)) return
    issues.push({ ...i, id: `${i.rule}:${i.nodeId ?? ''}:${i.edgeId ?? ''}` })
  }
  const nodes = graph.nodes
  const byId = new Map(nodes.map(n => [n.id, n]))
  const live: WgEdge[] = []
  for (const e of graph.edges) {
    if (!byId.has(e.source) || !byId.has(e.target)) {
      add({
        rule: 'dangling-edge', severity: 'error', edgeId: e.id, nodeId: byId.has(e.source) ? e.source : byId.has(e.target) ? e.target : undefined,
        label: 'Broken connection', detail: `Edge ${e.source} → ${e.target} points at a node that no longer exists`,
      })
      continue
    }
    live.push(e)
  }
  if (nodes.length === 0) return finish(issues, nodes)

  const triggers = nodes.filter(n => isTriggerNode(n, ctx))
  const triggerIds = new Set(triggers.map(n => n.id))
  if (triggers.length === 0)
    add({ rule: 'no-trigger', severity: 'error', label: 'No trigger', detail: 'Add a trigger so the workflow has a way to start' })

  const incoming = new Map<string, WgEdge[]>()
  const outgoing = new Map<string, WgEdge[]>()
  for (const e of live) {
    (incoming.get(e.target) ?? incoming.set(e.target, []).get(e.target)!).push(e);
    (outgoing.get(e.source) ?? outgoing.set(e.source, []).get(e.source)!).push(e)
  }

  // Per-edge rules.
  const seenQuads = new Set<string>()
  for (const e of live) {
    const src = byId.get(e.source)!
    const tgt = byId.get(e.target)!
    if (triggerIds.has(tgt.id))
      add({ rule: 'edge-into-trigger', severity: 'error', edgeId: e.id, nodeId: tgt.id, label: 'Invalid connection', detail: `“${nodeLabel(tgt)}” is a trigger and cannot take an incoming connection` })
    const sp = resolvePort(src, e.sourceHandle, 'output', ctx)
    const tp = resolvePort(tgt, e.targetHandle, 'input', ctx)
    // Unknown handle ids (dynamic switch ports, legacy edges) stay permissive.
    if (sp && tp) {
      const why = portIncompatibility(sp, tp)
      if (why) add({ rule: 'incompatible-edge', severity: 'error', edgeId: e.id, nodeId: tgt.id, label: 'Incompatible connection', detail: `${nodeLabel(src)} → ${nodeLabel(tgt)}: ${why}` })
    }
    const quad = `${e.source}|${sp?.id ?? e.sourceHandle ?? ''}|${e.target}|${tp?.id ?? e.targetHandle ?? ''}`
    if (seenQuads.has(quad))
      add({ rule: 'duplicate-edge', severity: 'warning', edgeId: e.id, nodeId: tgt.id, label: 'Duplicate connection', detail: `“${nodeLabel(src)}” is wired to “${nodeLabel(tgt)}” more than once` })
    seenQuads.add(quad)
  }

  // Per-node input / config / trigger / branch rules.
  const notConnected = new Set<string>()
  for (const n of nodes) {
    const ins = incoming.get(n.id) ?? []
    const outs = outgoing.get(n.id) ?? []
    const inPorts = listPorts(n, 'input', ctx)
    const outPorts = listPorts(n, 'output', ctx)
    const isTrig = triggerIds.has(n.id)
    const config = readConfig(n)

    if (isTrig) {
      if (outs.length === 0)
        add({ rule: 'trigger-no-outgoing', severity: 'error', nodeId: n.id, label: 'No next step', detail: 'Connect the trigger to the first step' })
    }
    else {
      const prim = primaryPort(inPorts)
      if (prim) {
        const hit = ins.some(e => edgeHitsInput(e, prim, inPorts) || !inPorts.some(p => p.id === e.targetHandle))
        if (!hit && isEmptyValue(config[prim.id])) {
          if (ins.length === 0) notConnected.add(n.id)
          add({
            rule: 'input-not-connected', severity: 'error', nodeId: n.id,
            label: ins.length === 0 ? 'Not connected' : 'Missing input',
            detail: ins.length === 0 ? `Connect something to “${prim.label ?? prim.id}”` : `“${prim.label ?? prim.id}” has no incoming connection`,
          })
        }
      }
    }

    const wired = new Set<string>()
    for (const p of inPorts) if (ins.some(e => edgeHitsInput(e, p, inPorts))) wired.add(p.id)
    const miss = missingConfig(n, wired, ctx)
    if (miss.length > 0)
      add({ rule: 'config-missing', severity: 'error', nodeId: n.id, label: 'Setup required', detail: `Needs ${miss.slice(0, 3).join(', ')}` })

    for (const bp of branchPorts(n, ctx)) {
      if (bp.optional) continue
      if (!outs.some(e => edgeLeavesOutput(e, bp, outPorts)))
        add({ rule: 'branch-unconnected', severity: 'warning', nodeId: n.id, label: `“${bp.id}” not connected`, detail: `The “${bp.id}” path of “${nodeLabel(n)}” goes nowhere` })
    }
  }

  // Reachability from the triggers.
  if (triggers.length > 0) {
    const seen = new Set<string>(triggerIds)
    const queue = [...triggerIds]
    while (queue.length) {
      const id = queue.shift()!
      for (const e of outgoing.get(id) ?? []) {
        if (seen.has(e.target)) continue
        seen.add(e.target)
        queue.push(e.target)
      }
    }
    for (const n of nodes) {
      if (!seen.has(n.id) && !notConnected.has(n.id))
        add({ rule: 'unreachable', severity: 'error', nodeId: n.id, label: 'Unreachable', detail: `“${nodeLabel(n)}” can’t be reached from a trigger` })
    }
  }

  // Cycles.
  const adj = new Map<string, string[]>()
  for (const e of live) (adj.get(e.source) ?? adj.set(e.source, []).get(e.source)!).push(e.target)
  for (const comp of sccs(nodes.map(n => n.id), adj)) {
    const selfLoop = comp.length === 1 && live.some(e => e.source === comp[0] && e.target === comp[0])
    if (comp.length < 2 && !selfLoop) continue
    const members = comp.map(id => byId.get(id)!)
    if (members.some(m => allowsCycle(m, ctx))) continue
    const loop = members.find(m => nodeTypeOf(m) === 'loop')
    const names = members.map(nodeLabel).join(' → ')
    add(loop
      ? { rule: 'loop-back-edge', severity: 'error', nodeId: loop.id, label: 'Loop back-edge', detail: `A connection returns to Loop “${nodeLabel(loop)}”: the engine can’t run graph back-edges, use an Iteration node (${names})` }
      : { rule: 'cycle', severity: 'error', nodeId: members[0].id, label: 'Cycle', detail: `These steps form a loop: ${names}` })
  }

  return finish(issues, nodes)
}

function finish(issues: GraphIssue[], nodes: ReadonlyArray<WgNode>): GraphValidation {
  const errors = issues.filter(i => i.severity === 'error')
  const warnings = issues.filter(i => i.severity === 'warning')
  const byNode: Record<string, NodeIssueState> = {}
  for (const i of [...errors, ...warnings]) {
    if (!i.nodeId) continue
    const cur = byNode[i.nodeId]
    if (!cur) byNode[i.nodeId] = { severity: i.severity, label: i.label, detail: i.detail, issues: [i] }
    else cur.issues.push(i)
  }
  const named = (i: GraphIssue): string => {
    const n = i.nodeId ? nodes.find(x => x.id === i.nodeId) : undefined
    return n ? `${nodeLabel(n)}: ${i.label}` : i.label
  }
  const first = [...errors, ...warnings].find(i => i.nodeId)
  const total = issues.length
  const head = total === 0 ? 'No issues'
    : `${total} issue${total === 1 ? '' : 's'}`
  const shown = [...errors, ...warnings].slice(0, 2).map(named).join('; ')
  const text = total === 0 ? head : `${head}: ${shown}${total > 2 ? `; +${total - 2} more` : ''}`
  return {
    issues, errors, warnings, byNode, ok: errors.length === 0,
    summary: { errorCount: errors.length, warningCount: warnings.length, text, firstNodeId: first?.nodeId },
  }
}
