// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/connect-command.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Typed canvas commands, one pure function each so a UI, a keyboard palette
 * and an MCP tool all call the same thing:
 *
 *   connect <node>[.<output>] -> <node>[.<input>]
 *   disconnect <node>[.<output>] -> <node>[.<input>]
 *   undo | redo | validate
 *
 * `<node>` is a node id or its title (case-insensitive; a unique prefix or
 * substring also works). A missing handle means the node's primary port.
 * `runCommand` never mutates: it returns the edit for the caller to apply
 * (and push on its undo stack), or the refusal reason. `suggest` returns
 * full-line completions with handle autocomplete. Framework-free.
 */
import { type ConnectRefusalCode, checkConnection } from './connect-rules'
import { type PlannedEdge, edgeIdFor } from './auto-wire'
import { listPorts, nodeLabel, resolvePort } from './ports'
import type { WgContext, WgEdge, WgGraph, WgNode } from './types'

export type CommandResult
  = | { ok: true; action: 'connect'; edge: PlannedEdge; message: string }
  | { ok: true; action: 'disconnect'; removeEdgeIds: string[]; message: string }
  | { ok: true; action: 'undo' | 'redo' | 'validate'; message: string }
  | { ok: false; reason: string; code?: ConnectRefusalCode | 'syntax' | 'unknown-node' | 'ambiguous-node' | 'no-such-edge' }

export type Suggestion = {
  /** Full replacement text for the input. */
  insert: string
  label: string
  detail?: string
  /** Set when choosing it would be refused; the reason. */
  refused?: string
}

const VERBS = ['connect', 'disconnect', 'undo', 'redo', 'validate'] as const
const ARROW = /\s*(?:->|→|=>)\s*/

type Ref = { node: WgNode; handle?: string }
type RefError = { error: NonNullable<Extract<CommandResult, { ok: false }>['code']>; reason: string }

function findNode(graph: WgGraph, q: string): WgNode | RefError {
  const s = q.trim().toLowerCase()
  const byId = graph.nodes.find(n => n.id.toLowerCase() === s)
  if (byId) return byId
  const exact = graph.nodes.filter(n => nodeLabel(n).toLowerCase() === s)
  if (exact.length === 1) return exact[0]
  const loose = exact.length > 1 ? exact : graph.nodes.filter(n => nodeLabel(n).toLowerCase().startsWith(s))
  const pool = loose.length > 0 ? loose : graph.nodes.filter(n => nodeLabel(n).toLowerCase().includes(s))
  if (pool.length === 1) return pool[0]
  if (pool.length === 0) return { error: 'unknown-node', reason: `No node matches “${q.trim()}”.` }
  return { error: 'ambiguous-node', reason: `“${q.trim()}” matches ${pool.length} nodes (${pool.map(n => n.id).join(', ')}); use an id.` }
}

function parseRef(graph: WgGraph, text: string): Ref | RefError {
  const t = text.trim()
  const whole = findNode(graph, t)
  if (!('error' in whole)) return { node: whole }
  const dot = t.lastIndexOf('.')
  if (dot > 0) {
    const n = findNode(graph, t.slice(0, dot))
    if (!('error' in n)) return { node: n, handle: t.slice(dot + 1).trim() }
  }
  return whole
}

export function runCommand(graph: WgGraph, text: string, ctx: WgContext): CommandResult {
  const line = text.trim()
  const verb = line.split(/\s+/)[0]?.toLowerCase()
  if (verb === 'undo' || verb === 'redo' || verb === 'validate')
    return { ok: true, action: verb, message: verb === 'validate' ? 'Validating' : verb === 'undo' ? 'Undid last change' : 'Redid last change' }
  if (verb !== 'connect' && verb !== 'disconnect')
    return { ok: false, code: 'syntax', reason: 'Try: connect <node>.<output> -> <node>.<input>, disconnect <node> -> <node>, undo, redo or validate.' }
  const parts = line.slice(verb.length).trim().split(ARROW)
  if (parts.length !== 2 || !parts[0] || !parts[1])
    return { ok: false, code: 'syntax', reason: `Use: ${verb} <node>.<output> -> <node>.<input>` }
  const a = parseRef(graph, parts[0])
  if ('error' in a) return { ok: false, code: a.error, reason: a.reason }
  const b = parseRef(graph, parts[1])
  if ('error' in b) return { ok: false, code: b.error, reason: b.reason }

  if (verb === 'connect') {
    const v = checkConnection(graph, { source: a.node.id, sourceHandle: a.handle, target: b.node.id, targetHandle: b.handle }, ctx)
    if (!v.ok) return { ok: false, code: v.code, reason: v.reason }
    const edge: PlannedEdge = { source: a.node.id, sourceHandle: v.sourceHandle, target: b.node.id, targetHandle: v.targetHandle }
    return { ok: true, action: 'connect', edge, message: `Connected “${nodeLabel(a.node)}”.${edge.sourceHandle} to “${nodeLabel(b.node)}”.${edge.targetHandle}` }
  }

  const sp = a.handle ? resolvePort(a.node, a.handle, 'output', ctx)?.id ?? a.handle : undefined
  const tp = b.handle ? resolvePort(b.node, b.handle, 'input', ctx)?.id ?? b.handle : undefined
  const hits = graph.edges.filter(e =>
    e.source === a.node.id && e.target === b.node.id
    && (!sp || (e.sourceHandle ?? resolvePort(a.node, null, 'output', ctx)?.id) === sp)
    && (!tp || (e.targetHandle ?? resolvePort(b.node, null, 'input', ctx)?.id) === tp))
  if (hits.length === 0)
    return { ok: false, code: 'no-such-edge', reason: `“${nodeLabel(a.node)}” is not connected to “${nodeLabel(b.node)}”${sp || tp ? ' on those ports' : ''}.` }
  return {
    ok: true, action: 'disconnect', removeEdgeIds: hits.map(e => e.id),
    message: `Disconnected “${nodeLabel(a.node)}” from “${nodeLabel(b.node)}”${hits.length > 1 ? ` (${hits.length} edges)` : ''}`,
  }
}

/** Edge to append to the graph for a successful connect result. */
export function edgeFromPlan(p: PlannedEdge): WgEdge {
  return { id: edgeIdFor(p), source: p.source, sourceHandle: p.sourceHandle, target: p.target, targetHandle: p.targetHandle }
}

function refusalOf(graph: WgGraph, req: Parameters<typeof checkConnection>[1], ctx: WgContext): string | undefined {
  const v = checkConnection(graph, req, ctx)
  return v.ok ? undefined : v.reason
}

function displayRef(graph: WgGraph, n: WgNode): string {
  const label = nodeLabel(n)
  return graph.nodes.filter(o => nodeLabel(o).toLowerCase() === label.toLowerCase()).length > 1 ? n.id : label
}

/** Full-line completions for the typed command, with handle autocomplete. */
export function suggest(graph: WgGraph, text: string, ctx: WgContext): Suggestion[] {
  const raw = text.replace(/^\s+/, '')
  const m = /^(connect|disconnect)\s+(.*)$/i.exec(raw)
  if (!m) {
    const p = raw.toLowerCase()
    return VERBS.filter(v => v.startsWith(p)).map(v => ({
      insert: v === 'connect' || v === 'disconnect' ? `${v} ` : v, label: v,
      detail: v === 'connect' ? '<node>.<output> -> <node>.<input>' : v === 'disconnect' ? '<node> -> <node>' : undefined,
    }))
  }
  const verb = m[1].toLowerCase()
  const rest = m[2]
  const arrow = rest.search(ARROW)
  const leftText = arrow >= 0 ? rest.slice(0, arrow) : rest
  const rightText = arrow >= 0 ? rest.slice(rest.slice(arrow).match(ARROW)![0].length + arrow) : null
  const refs = (partial: string, side: 'output' | 'input', prefix: string, src: Ref | null): Suggestion[] => {
    const dot = partial.lastIndexOf('.')
    const whole = findNode(graph, partial)
    const nodeName = dot > 0 && 'error' in whole ? partial.slice(0, dot) : partial
    const handlePart = dot > 0 && 'error' in whole ? partial.slice(dot + 1).trim().toLowerCase() : null
    const base = findNode(graph, nodeName)
    if (handlePart !== null && !('error' in base)) {
      return listPorts(base, side, ctx).filter(p => p.id.toLowerCase().startsWith(handlePart)).map((p) => {
        const refused = src && side === 'input'
          ? refusalOf(graph, { source: src.node.id, sourceHandle: src.handle, target: base.id, targetHandle: p.id }, ctx)
          : undefined
        return { insert: `${prefix}${displayRef(graph, base)}.${p.id}${side === 'output' ? ' -> ' : ''}`, label: `${nodeLabel(base)}.${p.id}`, detail: p.dataType, refused }
      })
    }
    const q = partial.trim().toLowerCase()
    return graph.nodes.filter(n => (!src || n.id !== src.node.id)
      && (q === '' || nodeLabel(n).toLowerCase().includes(q) || n.id.toLowerCase().includes(q))).map((n) => {
      const refused = src && verb === 'connect'
        ? refusalOf(graph, { source: src.node.id, sourceHandle: src.handle, target: n.id }, ctx)
        : undefined
      return { insert: `${prefix}${displayRef(graph, n)}${verb === 'connect' ? '.' : side === 'output' ? ' -> ' : ''}`, label: nodeLabel(n), detail: n.id, refused }
    })
  }
  if (rightText === null) return refs(leftText, 'output', `${verb} `, null)
  const a = parseRef(graph, leftText)
  const src = 'error' in a ? null : a
  const head = `${verb} ${leftText.trim()} -> `
  return refs(rightText, 'input', head, src)
}
