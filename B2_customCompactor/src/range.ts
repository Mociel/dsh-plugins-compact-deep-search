/**
 * Range selection and op → surface-span resolution.
 *
 * The official `selectCompactableRange` is not exported from the runtime entry
 * of `@deepseek-ai/dsh-compaction-basic` (`lib/index.js` exports only
 * `BasicCompactionEngine`); it exists solely in the unshipped TypeScript source.
 * This module mirrors that documented algorithm verbatim and delegates the
 * tool-call/result pairing boundary check to the OFFICIAL pure exports
 * `toolPairingBalancedBefore` / `toolPairingBalancedAfter` from
 * `@deepseek-ai/dsh-compaction` — the boundary check itself is never
 * reimplemented here.
 *
 * @module @local/dsh-custom-compaction/range
 */

import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import type { CompressOp, SurfaceRange } from './types.ts'

/** The `system/message` at surface node 0, or `undefined` without one. */
function systemHead(session: Session, headSeq: SessionSeq): SessionEvent | undefined {
  const head = session.eventAt(headSeq)
  return head !== undefined && head.type === 'system/message' ? head : undefined
}

/**
 * Mirror of the official `selectCompactableRange`: resolve the next range
 * starting at the first non-system surface node while retaining a priced recent
 * tail and never splitting an assistant tool-call/result pair.
 */
export function selectCompactableRange(
  session: Session,
  measurement: TokenMeasurement,
  retainTokens: number,
): { start: SessionSeq; end: SessionSeq } | null {
  const pricedNodes = measurement.nodes
  if (pricedNodes.length === 0) return null

  const surfaceNodes = session.surface.nodes
  if (
    surfaceNodes.length !== pricedNodes.length
    || surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)
  ) {
    throw new Error('compaction: token-meter surface does not match the current session surface')
  }

  const firstIdx = systemHead(session, surfaceNodes[0]!) === undefined ? 0 : 1

  let accumulated = 0
  let keepFromIdx = pricedNodes.length
  for (let index = pricedNodes.length - 1; index >= 0; index -= 1) {
    accumulated += pricedNodes[index]!.tokens
    keepFromIdx = index
    if (accumulated >= retainTokens) break
  }
  if (keepFromIdx <= firstIdx) return null

  while (keepFromIdx > firstIdx) {
    if (toolPairingBalancedBefore(session, surfaceNodes[keepFromIdx]!)) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null

  return { start: surfaceNodes[firstIdx]!, end: surfaceNodes[keepFromIdx - 1]! }
}

/** Resolve the balanced surface span an op replaces, or `null` to skip it. */
export function resolveOpRange(session: Session, op: CompressOp): SurfaceRange | null {
  switch (op.kind) {
    case 'summarize-range':
      // The pure planner groups nodes into steps but cannot inspect tool-call
      // pairing, so its start/end can sit inside a call/result pair. Snap the
      // span back/forward to balanced boundaries; compactRegion rejects the rest.
      return resolveBalancedSpanCovering(session, op.start, op.end)
    case 'truncate-tool-output':
      return resolveToolResultRange(session, op.seq)
    case 'dedupe':
      return resolveDedupeRange(session, op)
    default:
      return null
  }
}

/**
 * The minimal tool-pairing-balanced span covering `[from, to]`.
 *
 * Walks the start back to the nearest balanced-before cut and the end forward
 * to the nearest balanced-after cut. The system head is never part of a range.
 */
function resolveBalancedSpanCovering(session: Session, from: SessionSeq, to: SessionSeq): SurfaceRange | null {
  const nodes = session.surface.nodes
  const fromIdx = nodes.indexOf(from)
  const toIdx = nodes.indexOf(to)
  if (fromIdx === -1 || toIdx === -1 || toIdx < fromIdx) return null

  const firstIdx = systemHead(session, nodes[0]!) === undefined ? 0 : 1
  if (toIdx < firstIdx) return null

  let startIdx = -1
  for (let i = fromIdx; i >= firstIdx; i -= 1) {
    if (toolPairingBalancedBefore(session, nodes[i]!)) {
      startIdx = i
      break
    }
  }
  if (startIdx === -1) return null

  let endIdx = -1
  for (let j = Math.max(toIdx, startIdx); j < nodes.length; j += 1) {
    if (toolPairingBalancedAfter(session, nodes[j]!)) {
      endIdx = j
      break
    }
  }
  if (endIdx === -1) return null

  return { start: nodes[startIdx]!, end: nodes[endIdx]! }
}

/**
 * The minimal tool-pairing-balanced span containing `seq`.
 *
 * A step can issue several tool calls from one assistant message, so a result
 * that is not the last of its step is neither balanced-before nor
 * balanced-after on its own. Walk back to the nearest balanced-before cut and
 * forward to the nearest balanced-after cut; together they form the step's
 * assistant + all results span, which is the smallest legal replacement.
 */
function resolveBalancedRangeContaining(session: Session, seq: SessionSeq): SurfaceRange | null {
  const nodes = session.surface.nodes
  const idx = nodes.indexOf(seq)
  if (idx === -1) return null

  let startIdx = -1
  for (let i = idx; i >= 0; i -= 1) {
    if (toolPairingBalancedBefore(session, nodes[i]!)) {
      startIdx = i
      break
    }
  }
  if (startIdx === -1) return null

  let endIdx = -1
  for (let j = idx; j < nodes.length; j += 1) {
    if (toolPairingBalancedAfter(session, nodes[j]!)) {
      endIdx = j
      break
    }
  }
  if (endIdx === -1) return null

  return { start: nodes[startIdx]!, end: nodes[endIdx]! }
}

/** Resolve the balanced span a truncate op replaces. */
function resolveToolResultRange(session: Session, seq: SessionSeq): SurfaceRange | null {
  return resolveBalancedRangeContaining(session, seq)
}

/** Resolve the balanced span a dedupe op replaces (the duplicate's step). */
function resolveDedupeRange(session: Session, op: Extract<CompressOp, { kind: 'dedupe' }>): SurfaceRange | null {
  const seq = op.seqs[op.seqs.length - 1]!
  return resolveBalancedRangeContaining(session, seq)
}
