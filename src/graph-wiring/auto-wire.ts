// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/auto-wire.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Dynamic auto-wiring: when a node is added, connect the anchor's most
 * suitable output to the new node's primary input, never creating an
 * incompatible edge. Pure planner (no store access): callers apply the plan.
 *
 * Anchor: the selected node first, else the last-added node, else the last
 * node in the list. Output choice:
 *   - branch anchor (true/false, approved/rejected/...): the first UNWIRED
 *     branch, else the first branch; the notice says which branch was used.
 *   - otherwise the primary non-error outputs, in order.
 * The first candidate that passes `checkConnection` wins. If none does, no
 * edge is planned and the validator flags the new node "Not connected".
 *
 * Framework-free, shared with Cortex.
 */
import { type ConnectRequest, checkConnection } from './connect-rules'
import { branchPorts, edgeLeavesOutput, isTriggerNode, listPorts, nodeLabel, primaryPort } from './ports'
import type { ResolvedPort, WgContext, WgEdge, WgGraph } from './types'

export type PlannedEdge = { source: string; sourceHandle: string; target: string; targetHandle: string }

export type AutoWirePlan = {
  edge: PlannedEdge | null
  anchorId: string | null
  /** One-line message for a toast ("Wired Condition.true to Send email (true branch)"). */
  notice?: string
  /** True when the new node needed a connection and none could be made. */
  notConnected: boolean
  /** Why each candidate output was refused, for diagnostics. */
  refusals: string[]
}

export type AutoWireOptions = { selectedId?: string | null; lastAddedId?: string | null }

export function edgeIdFor(e: PlannedEdge): string {
  return `${e.source}:${e.sourceHandle}->${e.target}:${e.targetHandle}`
}

function candidateOutputs(anchorId: string, graph: WgGraph, ctx: WgContext): { ports: ResolvedPort[]; branch: boolean } {
  const anchor = graph.nodes.find(n => n.id === anchorId)!
  const branches = branchPorts(anchor, ctx)
  if (branches.length > 0) {
    const all = listPorts(anchor, 'output', ctx)
    const wired = (p: ResolvedPort): boolean => graph.edges.some(e => e.source === anchorId && edgeLeavesOutput(e, p, all))
    const unwired = branches.filter(p => !wired(p) && !p.optional)
    return { ports: [...unwired, ...branches.filter(p => !unwired.includes(p))], branch: true }
  }
  const outs = listPorts(anchor, 'output', ctx).filter(p => p.kind !== 'error')
  const prim = primaryPort(outs)
  return { ports: prim ? [prim, ...outs.filter(p => p !== prim)] : outs, branch: false }
}

export function planAutoWire(graph: WgGraph, newNodeId: string, ctx: WgContext, opts: AutoWireOptions = {}): AutoWirePlan {
  const none = (extra: Partial<AutoWirePlan> = {}): AutoWirePlan =>
    ({ edge: null, anchorId: null, notConnected: false, refusals: [], ...extra })
  const created = graph.nodes.find(n => n.id === newNodeId)
  if (!created) return none()
  // A trigger starts the flow: nothing to connect it from.
  if (isTriggerNode(created, ctx)) return none()
  const exists = (id?: string | null): id is string => !!id && id !== newNodeId && graph.nodes.some(n => n.id === id)
  const others = graph.nodes.filter(n => n.id !== newNodeId)
  const anchorId = exists(opts.selectedId) ? opts.selectedId
    : exists(opts.lastAddedId) ? opts.lastAddedId
      : (others[others.length - 1]?.id ?? null)
  if (!anchorId) return none() // first node on an empty canvas
  const anchor = graph.nodes.find(n => n.id === anchorId)!

  const { ports, branch } = candidateOutputs(anchorId, graph, ctx)
  const refusals: string[] = []
  for (const p of ports) {
    const req: ConnectRequest = { source: anchorId, sourceHandle: p.id, target: newNodeId, targetHandle: null }
    const v = checkConnection(graph, req, ctx)
    if (!v.ok) {
      refusals.push(v.reason)
      continue
    }
    const edge: PlannedEdge = { source: anchorId, sourceHandle: v.sourceHandle, target: newNodeId, targetHandle: v.targetHandle }
    const notice = branch
      ? `Wired “${nodeLabel(anchor)}” ${p.id} branch to “${nodeLabel(created)}”`
      : `Wired “${nodeLabel(anchor)}” to “${nodeLabel(created)}”`
    return { edge, anchorId, notice, notConnected: false, refusals }
  }
  return {
    edge: null, anchorId, notConnected: true, refusals,
    notice: `“${nodeLabel(created)}” is not connected: nothing on “${nodeLabel(anchor)}” fits its input`,
  }
}

/**
 * Wire a whole generated graph (AI builder / assistant output, templates):
 * every non-trigger node with no incoming edge is chained after the node
 * before it in order. Existing edges are kept untouched. Returns the edges to
 * append and the nodes that still could not be connected.
 */
export function wireGeneratedGraph(graph: WgGraph, ctx: WgContext): { added: WgEdge[]; unwired: string[] } {
  const edges: WgEdge[] = [...graph.edges]
  const added: WgEdge[] = []
  const unwired: string[] = []
  graph.nodes.forEach((n, i) => {
    if (i === 0 || isTriggerNode(n, ctx)) return
    if (edges.some(e => e.target === n.id)) return
    // A routing step (if/else, human gate) is never guessed: which branch the next step
    // belongs on is the author's call, so it stays "Not connected" until they say.
    if (branchPorts(graph.nodes[i - 1], ctx).length > 0) {
      unwired.push(n.id)
      return
    }
    const plan = planAutoWire({ nodes: graph.nodes, edges }, n.id, ctx, { lastAddedId: graph.nodes[i - 1].id })
    if (!plan.edge) {
      unwired.push(n.id)
      return
    }
    const e: WgEdge = { id: edgeIdFor(plan.edge), source: plan.edge.source, sourceHandle: plan.edge.sourceHandle, target: plan.edge.target, targetHandle: plan.edge.targetHandle }
    edges.push(e)
    added.push(e)
  })
  return { added, unwired }
}
