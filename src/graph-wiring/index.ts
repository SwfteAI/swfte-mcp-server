// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/index.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Public surface of the workflow wiring core. One function per canvas
 * operation, mapping 1:1 onto the MCP tools:
 *
 *   connect      -> runCommand(graph, 'connect a.out -> b.in', ctx)  / checkConnection
 *   disconnect   -> runCommand(graph, 'disconnect a -> b', ctx)
 *   auto-wire    -> planAutoWire(graph, newNodeId, ctx, { selectedId })
 *   validate     -> validateGraph(graph, ctx)
 */
export * from './types'
export * from './handle-registry'
export * from './ports'
export * from './connect-rules'
export * from './auto-wire'
export * from './connect-command'
export * from './validate-graph'
export * from './edge-history'
export * from './server-graph'
