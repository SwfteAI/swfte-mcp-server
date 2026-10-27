// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/connect-rules.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Structural rules for one prospective edge. The single check behind the
 * `connect` command, auto-wire and drag-to-connect (isValidConnection), so
 * the three can never disagree. Framework-free.
 *
 * Rules (each maps to a stable `code` the UI and tests key on):
 *   missing-node      both nodes must exist
 *   self-loop         a node cannot connect to itself
 *   into-trigger      triggers start a flow and take no incoming edge (server: start with incoming edge is an error)
 *   no-such-output / no-such-input   the named handle does not exist on the node
 *   incompatible      port data types / kinds do not fit (client-only: the server never checks)
 *   duplicate         same source, handle, target, handle already wired (server: WARN)
 *   cycle             would close a loop (server: ERROR at execute / LOOP back-edge on save)
 */
import { allowsCycle, isTriggerNode, listPorts, nodeLabel, portIncompatibility, resolvePort } from './ports'
import type { ResolvedPort, WgContext, WgEdge, WgGraph } from './types'

export type ConnectRefusalCode
  = | 'missing-node' | 'self-loop' | 'into-trigger' | 'no-such-output' | 'no-such-input'
  | 'incompatible' | 'duplicate' | 'cycle'

export type ConnectVerdict
  = | { ok: true; sourceHandle: string; targetHandle: string; sourcePort: ResolvedPort; targetPort: ResolvedPort }
  | { ok: false; code: ConnectRefusalCode; reason: string }

export type ConnectRequest = {
  source: string
  target: string
  sourceHandle?: string | null
  targetHandle?: string | null
}

const norm = (h: string | null | undefined): string => (h || '')

/** Does `to` already reach `from` through existing edges (so from -> to would close a loop)? */
export function reaches(edges: ReadonlyArray<WgEdge>, from: string, to: string): string[] | null {
  const adj = new Map<string, string[]>()
  for (const e of edges) (adj.get(e.source) ?? adj.set(e.source, []).get(e.source)!).push(e.target)
  const seen = new Set<string>([from])
  const stack: Array<{ id: string; path: string[] }> = [{ id: from, path: [from] }]
  while (stack.length) {
    const { id, path } = stack.pop()!
    if (id === to) return path
    for (const next of adj.get(id) ?? []) {
      if (seen.has(next)) continue
      seen.add(next)
      stack.push({ id: next, path: [...path, next] })
    }
  }
  return null
}

export function checkConnection(graph: WgGraph, req: ConnectRequest, ctx: WgContext): ConnectVerdict {
  const src = graph.nodes.find(n => n.id === req.source)
  const tgt = graph.nodes.find(n => n.id === req.target)
  if (!src || !tgt) return { ok: false, code: 'missing-node', reason: 'Both nodes must exist on the canvas.' }
  if (src.id === tgt.id) return { ok: false, code: 'self-loop', reason: 'A node can’t connect to itself.' }
  if (isTriggerNode(tgt, ctx))
    return { ok: false, code: 'into-trigger', reason: `Can’t connect into “${nodeLabel(tgt)}”: trigger nodes start the flow and take no incoming connection.` }

  const srcPort = resolvePort(src, req.sourceHandle, 'output', ctx)
  if (!srcPort) {
    const have = listPorts(src, 'output', ctx).map(p => p.id).join(', ') || 'none'
    return { ok: false, code: 'no-such-output', reason: `“${nodeLabel(src)}” has no output “${req.sourceHandle}” (outputs: ${have}).` }
  }
  const tgtPort = resolvePort(tgt, req.targetHandle, 'input', ctx)
  if (!tgtPort) {
    const have = listPorts(tgt, 'input', ctx).map(p => p.id).join(', ') || 'none'
    return { ok: false, code: 'no-such-input', reason: `“${nodeLabel(tgt)}” has no input “${req.targetHandle}” (inputs: ${have}).` }
  }
  const why = portIncompatibility(srcPort, tgtPort)
  if (why) return { ok: false, code: 'incompatible', reason: `Can’t connect “${nodeLabel(src)}”.${srcPort.id} to “${nodeLabel(tgt)}”.${tgtPort.id}: ${why}.` }

  const dup = graph.edges.some(e =>
    e.source === src.id && e.target === tgt.id
    && (norm(e.sourceHandle) === srcPort.id || (!e.sourceHandle && srcPort.id === resolvePort(src, null, 'output', ctx)?.id))
    && (norm(e.targetHandle) === tgtPort.id || (!e.targetHandle && tgtPort.id === resolvePort(tgt, null, 'input', ctx)?.id)))
  if (dup)
    return { ok: false, code: 'duplicate', reason: `“${nodeLabel(src)}”.${srcPort.id} is already connected to “${nodeLabel(tgt)}”.${tgtPort.id}.` }

  const loop = reaches(graph.edges, tgt.id, src.id)
  if (loop) {
    const owners = loop.map(id => graph.nodes.find(n => n.id === id)).filter(n => n && allowsCycle(n, ctx))
    if (owners.length === 0)
      return { ok: false, code: 'cycle', reason: `Connecting “${nodeLabel(src)}” to “${nodeLabel(tgt)}” would create a loop.` }
  }
  return { ok: true, sourceHandle: srcPort.id, targetHandle: tgtPort.id, sourcePort: srcPort, targetPort: tgtPort }
}
