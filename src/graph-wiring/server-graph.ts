// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/server-graph.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Backend workflow JSON -> wiring-core graph. Accepts the server shape
 * (`nodes` as a map keyed by id OR an array, `{id,type,name,configuration,
 * inputPortDefs,outputPortDefs}`; edges `{sourceNodeId,sourcePortId,
 * targetNodeId,targetPortId}` or the connection shape `{source,target,...}`)
 * and what the AI builder emits. Framework-free.
 */
import { wireGeneratedGraph } from './auto-wire'
import { EMPTY_CATALOG, type WgCatalog, type WgEdge, type WgGraph, type WgNode } from './types'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

export function graphFromServer(raw: { nodes?: unknown; edges?: unknown; connections?: unknown } | null | undefined): WgGraph {
  const list = Array.isArray(raw?.nodes) ? raw!.nodes as any[] : Object.values((raw?.nodes ?? {}) as Record<string, any>)
  const nodes: WgNode[] = list.map((n, i) => {
    const id = str(n.id) ?? `node-${i}`
    const ins = n.inputPortDefs ?? n.inputPorts
    const outs = n.outputPortDefs ?? n.outputPorts
    return {
      id,
      data: {
        type: str(n.type),
        title: str(n.name) ?? str(n.title),
        config: n.configuration ?? n.config ?? {},
        ...(Array.isArray(ins) && ins.length > 0 && typeof ins[0] === 'object' ? { inputs: ins } : {}),
        ...(Array.isArray(outs) && outs.length > 0 && typeof outs[0] === 'object' ? { outputs: outs } : {}),
      },
    }
  })
  const rawEdges = (Array.isArray(raw?.edges) ? raw!.edges : Array.isArray(raw?.connections) ? raw!.connections : []) as any[]
  const edges: WgEdge[] = rawEdges.map((e, i) => {
    const source = str(e.sourceNodeId) ?? str(e.source) ?? str(e.from) ?? ''
    const target = str(e.targetNodeId) ?? str(e.target) ?? str(e.to) ?? ''
    return {
      id: str(e.id) ?? `edge-${i}-${source}-${target}`,
      source, target,
      sourceHandle: str(e.sourcePortId) ?? str(e.sourceHandle) ?? null,
      targetHandle: str(e.targetPortId) ?? str(e.targetHandle) ?? null,
    }
  })
  return { nodes, edges }
}

/**
 * Complete a generated workflow (AI builder / assistant / template output):
 * any non-trigger step the generator left without an incoming edge is chained
 * after the step before it, through compatible ports only. Returns the SAME
 * object when nothing needed wiring. New edges use the list key and naming
 * (`sourceNodeId/sourcePortId` or `source/sourceHandle`) the graph already uses.
 */
export function withWiredEdges<T extends { nodes?: unknown; edges?: unknown[]; connections?: unknown[] }>(
  raw: T,
  catalog: WgCatalog = EMPTY_CATALOG,
): T {
  if (!raw || typeof raw !== 'object' || !raw.nodes) return raw
  const g = graphFromServer(raw)
  if (g.nodes.length < 2) return raw
  const { added } = wireGeneratedGraph(g, { catalog })
  if (added.length === 0) return raw
  const key: 'edges' | 'connections' = Array.isArray(raw.connections) ? 'connections' : 'edges'
  const existing = (Array.isArray(raw[key]) ? raw[key] : []) as any[]
  const portStyle = existing.length === 0 || existing[0]?.sourceNodeId !== undefined || existing[0]?.sourcePortId !== undefined
  const extra = added.map(e => (portStyle
    ? { id: e.id, sourceNodeId: e.source, sourcePortId: e.sourceHandle, targetNodeId: e.target, targetPortId: e.targetHandle }
    : { id: e.id, source: e.source, sourceHandle: e.sourceHandle, target: e.target, targetHandle: e.targetHandle }))
  return { ...raw, [key]: [...existing, ...extra] }
}
