// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/types.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Plain shapes for the framework-free wiring core (ports, validator,
 * auto-wire, connect command). No React, no reactflow, no app imports: this
 * folder's pure modules are ported verbatim to Cortex, which maps its own
 * editor nodes/edges onto these shapes.
 *
 * A reactflow / @xyflow `Node` and `Edge` are structurally assignable to
 * `WgNode` / `WgEdge`, so the studio needs no conversion on the way in.
 */

export type PortKind = 'data' | 'error' | 'system'

export type ResolvedPort = {
  id: string
  label?: string
  kind?: PortKind
  dataType?: string
  /** Explicit primary-port marker (else the first non-error port is primary). */
  primary?: boolean
  /** Branch output: one of several mutually exclusive paths (true/false, approved/rejected). */
  branch?: boolean
  /** A branch that is allowed to stay unwired without a warning (e.g. `timeout`). */
  optional?: boolean
}

export type WgNode = {
  id: string
  type?: string
  selected?: boolean
  position?: { x: number; y: number }
  data?: any
}

export type WgEdge = {
  id: string
  source: string
  target: string
  sourceHandle?: string | null
  targetHandle?: string | null
}

/** The slice of a backend catalog entry the wiring core reads. */
export type WgCatalogEntry = {
  category?: string
  inputPortDefs?: ReadonlyArray<ResolvedPort>
  outputPortDefs?: ReadonlyArray<ResolvedPort>
  configSchema?: Record<string, any>
}

/** Catalog keyed by canonical type (lower-case, separators stripped). */
export type WgCatalog = { get: (canonicalType: string) => WgCatalogEntry | undefined }

export type WgContext = {
  catalog: WgCatalog
  /** Override trigger classification (the studio passes its registry-based one). */
  isTrigger?: (node: WgNode) => boolean
  /** Cortex/studio hook: may a cycle run through this node? Defaults to the registry flag (false). */
  allowsCycle?: (node: WgNode) => boolean
}

export type WgGraph = { nodes: ReadonlyArray<WgNode>; edges: ReadonlyArray<WgEdge> }

export const EMPTY_CATALOG: WgCatalog = new Map<string, WgCatalogEntry>()
