// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/edge-history.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Undo / redo for edge edits (connect, disconnect, auto-wire) as snapshots of
 * the edge list. Used where the host has no temporal store of its own (the
 * pre-scaffold CanvasBoard); the scaffolded editor records the same edits in
 * its zundo-backed workflow history instead. Framework-free.
 */
import type { WgEdge } from './types'

export type EdgeHistory<E extends WgEdge = WgEdge> = { past: E[][]; future: E[][] }

export const emptyHistory = <E extends WgEdge = WgEdge>(): EdgeHistory<E> => ({ past: [], future: [] })

/** Record the state BEFORE an edit. */
export function pushEdges<E extends WgEdge>(h: EdgeHistory<E>, before: ReadonlyArray<E>, limit = 100): EdgeHistory<E> {
  return { past: [...h.past, [...before]].slice(-limit), future: [] }
}

export function undoEdges<E extends WgEdge>(h: EdgeHistory<E>, current: ReadonlyArray<E>): { history: EdgeHistory<E>; edges: E[] } | null {
  if (h.past.length === 0) return null
  const edges = h.past[h.past.length - 1]
  return { edges: [...edges], history: { past: h.past.slice(0, -1), future: [[...current], ...h.future] } }
}

export function redoEdges<E extends WgEdge>(h: EdgeHistory<E>, current: ReadonlyArray<E>): { history: EdgeHistory<E>; edges: E[] } | null {
  if (h.future.length === 0) return null
  const edges = h.future[0]
  return { edges: [...edges], history: { past: [...h.past, [...current]], future: h.future.slice(1) } }
}
