// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/handle-registry.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Declarative handle model, one entry per node type. The single place a node
 * type states which handles it exposes, which are branches, whether it starts
 * a flow, and whether a cycle may run through it. A new step type (for
 * example the Human step: approved / rejected / timeout) registers itself
 * once and every consumer (drag-connect, the connect command, auto-wire, the
 * validator) picks it up:
 *
 *   registerNodeHandles('human', {
 *     inputs: [{ id: 'request', dataType: 'any' }],
 *     outputs: [
 *       { id: 'approved', branch: true },
 *       { id: 'rejected', branch: true },
 *       { id: 'timeout', branch: true, optional: true },
 *     ],
 *   })
 *
 * Resolution order in `listPorts`: the node's own curated ports, then the
 * backend catalog, then this registry (static defaults), then the generic fallback. A spec that
 * omits `inputs` / `outputs` only contributes flags (branch ids, trigger,
 * allowsCycle) and leaves the ports to the catalog.
 */
import type { ResolvedPort } from './types'

export type NodeHandleSpec = {
  inputs?: ReadonlyArray<ResolvedPort>
  outputs?: ReadonlyArray<ResolvedPort>
  /** Output ids that are mutually exclusive branches (warn when unwired). */
  branchPorts?: ReadonlyArray<string>
  /** Branch ids that may stay unwired without a warning. */
  optionalBranchPorts?: ReadonlyArray<string>
  trigger?: boolean
  allowsCycle?: boolean
}

export const canonicalType = (t: unknown): string =>
  typeof t === 'string' ? t.toLowerCase().replace(/[^a-z0-9]+/g, '') : ''

const registry = new Map<string, NodeHandleSpec>()

export function registerNodeHandles(type: string, spec: NodeHandleSpec): void {
  const key = canonicalType(type)
  if (key) registry.set(key, spec)
}

export function getNodeHandles(type: unknown): NodeHandleSpec | undefined {
  return registry.get(canonicalType(type))
}

/** Test helper: drop a registration. */
export function unregisterNodeHandles(type: string): void {
  registry.delete(canonicalType(type))
}

// Flags only (no ports): the catalog / curated data still supplies the ports.
registerNodeHandles('ifelse', { branchPorts: ['true', 'false'] })
registerNodeHandles('condition', { branchPorts: ['true', 'false'] })
registerNodeHandles('if', { branchPorts: ['true', 'false'] })
registerNodeHandles('llm', {
  inputs: [{ id: 'prompt', label: 'prompt', dataType: 'any', kind: 'data', primary: true }],
  outputs: [
    { id: 'response', label: 'response', dataType: 'any', kind: 'data', primary: true },
    { id: 'error', label: 'error', dataType: 'any', kind: 'error' },
  ],
})
registerNodeHandles('loop', {
  inputs: [{ id: 'items', label: 'items', dataType: 'list', kind: 'data', primary: true }],
  outputs: [
    { id: 'each', label: 'each', dataType: 'any', kind: 'data', primary: true },
    { id: 'done', label: 'done', dataType: 'list', kind: 'data' },
  ],
  allowsCycle: false, // the server rejects LOOP back-edges (R7): iteration, not graph cycles
})
