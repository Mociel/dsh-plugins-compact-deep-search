/**
 * Quantification layer: input-token before/after, prefix-cache change, and the
 * cache tradeoff explanation.
 *
 * A/B runs fix one pricing dimension (`measure().totalTokens`, the route-priced
 * request pressure) on both sides; the fixed `heuristicTokens` dimension is
 * also reported per node for the shadow-price protocol.
 *
 * @module @local/dsh-custom-compaction/metrics
 */

import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import type { Session } from '@deepseek-ai/dsh-session'
import type { TokenSurfaceNode } from '@deepseek-ai/dsh-token-meter'
import type { CacheObservation, CompactionMetrics, MeterFace } from './types.ts'

/** Route-priced total pressure for the current surface. */
export function totalTokens(meter: MeterFace, session: Session): number {
  return meter.measure(session).totalTokens
}

/** Detached snapshot of the current priced surface nodes. */
export function surfaceNodes(meter: MeterFace, session: Session): readonly TokenSurfaceNode[] {
  return meter.measure(session).nodes
}

/**
 * One cache observation from a completed replacement. `beforeNodes` is the
 * priced surface captured before the pass; `shadowedRange.start` is the first
 * replaced node, so its index in `beforeNodes` is the still-warm prefix length.
 */
export function cacheObservation(
  beforeNodes: readonly TokenSurfaceNode[],
  result: CompactionResult,
  perRoundSavingTokens: number,
): CacheObservation {
  const idx = beforeNodes.findIndex((node) => node.seq === result.shadowedRange.start)
  const prefix = idx <= 0 ? [] : beforeNodes.slice(0, idx)
  const unchangedPrefixNodes = prefix.length
  const unchangedPrefixTokens = prefix.reduce((sum, node) => sum + node.tokens, 0)
  const note = buildCacheNote(unchangedPrefixTokens, perRoundSavingTokens)
  return {
    startSeq: result.shadowedRange.start,
    unchangedPrefixNodes,
    unchangedPrefixTokens,
    note,
  }
}

/** Compose the required cache invalidation vs. savings tradeoff explanation. */
export function buildCacheNote(unchangedPrefixTokens: number, perRoundSavingTokens: number): string {
  const invalidation = unchangedPrefixTokens
  const saving = Math.max(0, perRoundSavingTokens)
  const breakEven = saving > 0 ? Math.ceil(invalidation / saving) : Number.POSITIVE_INFINITY
  return [
    `cache invalidation ≈ unchanged prefix (${invalidation} tokens) × cache-write unit price`,
    `saving ≈ per-round input reduction (${saving} tokens) × remaining rounds`,
    `break-even: remaining rounds > ${Number.isFinite(breakEven) ? breakEven : '∞'} (rebuild cost / per-round saving)`,
  ].join('; ')
}

/** Assemble the full per-pass metrics record. */
export function buildMetrics(input: {
  sessionId: string
  beforeTokens: number
  afterTokens: number
  beforeNodes: readonly TokenSurfaceNode[]
  results: CompactionResult[]
  perRoundSavingTokens: number
}): CompactionMetrics {
  const saved = input.beforeTokens - input.afterTokens
  return {
    sessionId: input.sessionId,
    beforeTokens: input.beforeTokens,
    afterTokens: input.afterTokens,
    savedTokens: saved,
    savedRatio: input.beforeTokens > 0 ? saved / input.beforeTokens : 0,
    opCount: input.results.length,
    cache: input.results.map((result) => cacheObservation(input.beforeNodes, result, input.perRoundSavingTokens)),
  }
}
