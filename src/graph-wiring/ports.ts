// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/ports.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Handle model of the workflow canvas: which ports a node exposes, what kind
 * of node it is (trigger / branch), and whether two ports may be wired.
 *
 * One resolver for every wiring path (drag-to-connect, the `connect` command,
 * auto-wiring on add, the graph validator) so a pair that drag refuses is
 * never accepted by a command, and vice versa.
 *
 * Framework-free: no React, no reactflow. Cortex ports this file as is.
 *
 * Port resolution order:
 *   1. the node's curated `data.inputs` / `data.outputs`,
 *   2. the backend catalog entry's `inputPortDefs` / `outputPortDefs`,
 *   3. the declarative registry (handle-registry.ts),
 *   4. a single `input` / `output` fallback (what the node card renders).
 */
import { canonicalType, getNodeHandles } from './handle-registry'
import type { ResolvedPort, WgContext, WgEdge, WgNode } from './types'

/** React Flow's invisible fallback handles: never a real, labelled port. */
export const GENERIC_HANDLES = new Set(['source', 'target'])

const toResolved = (p: any): ResolvedPort | null => {
  if (!p || typeof p.id !== 'string' || !p.id) return null
  return {
    id: p.id,
    label: typeof p.label === 'string' ? p.label : undefined,
    kind: p.kind,
    dataType: p.dataType ? String(p.dataType) : undefined,
    primary: p.primary === true ? true : undefined,
    branch: p.branch === true ? true : undefined,
    optional: p.optional === true ? true : undefined,
  }
}

const mapPorts = (list: ReadonlyArray<any>): ResolvedPort[] =>
  list.map(toResolved).filter((p): p is ResolvedPort => !!p)

/** The node's backend/enum type, canonicalised ('IF_ELSE' and 'if-else' both give 'ifelse'). */
export function nodeTypeOf(node: WgNode): string {
  const t = node.data?.type
  if (typeof t === 'string' && t.trim()) return canonicalType(t)
  const rt = node.type
  if (typeof rt === 'string' && rt !== 'studio' && rt !== 'custom' && rt !== 'default') return canonicalType(rt)
  return ''
}

export function nodeLabel(node: WgNode | undefined): string {
  const title = node?.data?.title
  if (typeof title === 'string' && title.trim()) return title.trim()
  const type = node?.data?.type
  if (typeof type === 'string' && type.trim()) return type
  return node?.id ?? 'node'
}

export function isTriggerNode(node: WgNode, ctx: WgContext): boolean {
  if (ctx.isTrigger) return ctx.isTrigger(node)
  if (node.data?.kind === 'workflow-trigger') return true
  const t = nodeTypeOf(node)
  if (getNodeHandles(t)?.trigger) return true
  if (ctx.catalog.get(t)?.category?.toLowerCase() === 'triggers') return true
  return t === 'start' || t === 'schedule' || t.endsWith('trigger')
}

export function allowsCycle(node: WgNode, ctx: WgContext): boolean {
  if (ctx.allowsCycle) return ctx.allowsCycle(node)
  return getNodeHandles(nodeTypeOf(node))?.allowsCycle === true
}

/** Every port a node exposes on one side, in display order. */
export function listPorts(node: WgNode, side: 'input' | 'output', ctx: WgContext): ResolvedPort[] {
  const data = node.data ?? {}
  const curated = side === 'output' ? data.outputs : data.inputs
  if (Array.isArray(curated) && curated.length > 0) return mapPorts(curated)
  // An explicit empty array (a trigger's inputs, a terminal node's outputs) means no ports.
  if (Array.isArray(curated)) return []
  const type = nodeTypeOf(node)
  const entry = ctx.catalog.get(type)
  const defs = side === 'output' ? entry?.outputPortDefs : entry?.inputPortDefs
  if (Array.isArray(defs) && defs.length > 0) return mapPorts(defs)
  const reg = getNodeHandles(type)
  const regPorts = side === 'output' ? reg?.outputs : reg?.inputs
  if (regPorts && regPorts.length > 0) return mapPorts(regPorts)
  if (side === 'input') return isTriggerNode(node, ctx) ? [] : [{ id: 'input', label: 'in', dataType: 'any' }]
  if (reg?.branchPorts && reg.branchPorts.length > 0)
    return reg.branchPorts.map(id => ({ id, label: id, dataType: 'any' }))
  return [{ id: 'output', label: 'out', dataType: 'any' }]
}

/** The primary port: explicit marker, else the first data port, else the first. */
export function primaryPort(ports: ReadonlyArray<ResolvedPort>): ResolvedPort | undefined {
  return ports.find(p => p.primary && p.kind !== 'error')
    ?? ports.find(p => p.kind !== 'error')
    ?? ports[0]
}

/**
 * Resolve one handle to its port. A missing or generic (`source`/`target`)
 * handle means "the primary port". An unknown id returns `undefined`.
 */
export function resolvePort(
  node: WgNode,
  handleId: string | null | undefined,
  side: 'input' | 'output',
  ctx: WgContext,
): ResolvedPort | undefined {
  const ports = listPorts(node, side, ctx)
  if (!handleId || GENERIC_HANDLES.has(handleId)) return primaryPort(ports)
  return ports.find(p => p.id === handleId)
}

/**
 * Why two ports may not be wired, or `null` when they may. Identical to the
 * rule drag-to-connect has always applied:
 *   - an error output into a data input is refused (grabbing the error handle
 *     when meaning the success one is the most common mistake);
 *   - equal data types, or either side any/value/untyped, are allowed;
 *   - two plain data ports are allowed even when the types differ;
 *   - any other concrete type mismatch is refused.
 */
export function portIncompatibility(src: ResolvedPort, tgt: ResolvedPort): string | null {
  const srcType = (src.dataType ?? '').toLowerCase()
  const tgtType = (tgt.dataType ?? '').toLowerCase()
  const srcAny = !srcType || srcType === 'any' || srcType === 'value'
  const tgtAny = !tgtType || tgtType === 'any' || tgtType === 'value'
  if (src.kind === 'error' && tgt.kind === 'data')
    return `“${src.id}” is an error output and “${tgt.id}” expects data`
  if (srcType && tgtType && srcType === tgtType) return null
  if (srcAny || tgtAny) return null
  if (src.kind === 'data' && tgt.kind === 'data') return null
  return `“${src.id}” carries ${srcType} but “${tgt.id}” expects ${tgtType}`
}

export function portsAreCompatible(src: ResolvedPort, tgt: ResolvedPort): boolean {
  return portIncompatibility(src, tgt) === null
}

/** A node's mutually exclusive branch outputs (true/false, approved/rejected/timeout), if any. */
export function branchPorts(node: WgNode, ctx: WgContext): ResolvedPort[] {
  const outs = listPorts(node, 'output', ctx)
  const reg = getNodeHandles(nodeTypeOf(node))
  const ids = new Set(reg?.branchPorts ?? [])
  const optional = new Set(reg?.optionalBranchPorts ?? [])
  const flagged = outs.filter(p => p.branch || ids.has(p.id))
    .map(p => (optional.has(p.id) ? { ...p, optional: true } : p))
  if (flagged.length > 0) return flagged
  const hasTrue = outs.some(p => p.id === 'true')
  const hasFalse = outs.some(p => p.id === 'false')
  return hasTrue && hasFalse ? outs.filter(p => p.id === 'true' || p.id === 'false') : []
}

/** Does the edge land on `port` of its target (explicitly or as the primary)? */
export function edgeHitsInput(edge: WgEdge, port: ResolvedPort, ports: ReadonlyArray<ResolvedPort>): boolean {
  const h = edge.targetHandle
  if (!h || GENERIC_HANDLES.has(h)) return primaryPort(ports)?.id === port.id
  return h === port.id
}

/** Does the edge leave from `port` of its source (explicitly or as the primary)? */
export function edgeLeavesOutput(edge: WgEdge, port: ResolvedPort, ports: ReadonlyArray<ResolvedPort>): boolean {
  const h = edge.sourceHandle
  if (!h || GENERIC_HANDLES.has(h)) return primaryPort(ports)?.id === port.id
  return h === port.id
}
