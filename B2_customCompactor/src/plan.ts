/**
 * The pure compaction planner.
 *
 * `projectCompactionPlan(metadata, measurement, config)` answers one question:
 * *which contiguous span of the already-folded history should be replaced now?*
 * It is a pure function of its three arguments — no IO, no clock, no randomness,
 * no model, no `ctx` — so the same session log plus the same measurement always
 * yields the same plan, on a fresh run and after a resume.
 *
 * The pipeline, in order:
 *
 * 1. **Markers.** `lastCompactedSeq` / `cursorSeq` come from the fold, which also
 *    records steps, node sizes, tool resource keys and the compaction ledger.
 * 2. **Circuit breaker.** A session that already spent `maxCompactions`
 *    replacements is No-Op from then on; a resource folded `maxFoldsPerResource`
 *    times is excluded from every later span.
 * 3. **Watermark gate.** Nothing happens below `highWatermarkTokens`, or until
 *    `stepDeltaTokens` of new surface has accrued since the last compaction.
 * 4. **Step immunity.** The protected tail is measured in *steps* (one assistant
 *    response plus its tool results) or in tail tokens — never in user turns, so
 *    protection still holds when a whole task is a single user turn. Resources
 *    read at least twice are pinned permanently.
 * 5. **Contiguous prefix folding.** Scan forward from the cursor, group consecutive
 *    foldable nodes into runs, align each span to whole steps, and emit ONE
 *    replacement. Pinned and small nodes are skipped, not treated as a stop: a
 *    hard stop at the first pinned node would freeze the cursor forever.
 *
 * @module @local/dsh-custom-compaction/plan
 */

import type { SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import { pinnedResourceKeysOf } from './metadata.ts'
import type { FoldMetadata, FoldNode } from './metadata.ts'
import type { CompressPlan, ResolvedMultiStrategyConfig } from './types.ts'

/** Rough characters per token used only to estimate savings for selection. */
const CHARS_PER_TOKEN = 4

/** Why the planner returned what it returned; traced by the engine. */
export interface PlanDiagnostics {
  /** Machine-readable outcome: `planned`, or the gate that stopped it. */
  reason: string
  /** Measured request pressure when the plan was made. */
  totalTokens: number
  /** Surface tokens added since the last applied compaction. */
  sinceLastFoldTokens: number
  /** Nodes after the cursor that were inspected. */
  scannedNodes: number
  /** Contiguous foldable runs found. */
  runs: number
  /** Estimated characters the chosen span would remove. */
  savedChars: number
}

/** A plan plus the diagnostics that explain it. */
export interface PlannedCompaction {
  plan: CompressPlan
  diagnostics: PlanDiagnostics
}

/** Build a diagnostics record for a No-Op decision. */
function noop(
  reason: string,
  totalTokens: number,
  sinceLastFoldTokens: number,
  scannedNodes = 0,
  runs = 0,
  savedChars = 0,
): PlannedCompaction {
  return {
    plan: { ops: [] },
    diagnostics: { reason, totalTokens, sinceLastFoldTokens, scannedNodes, runs, savedChars },
  }
}

/** Per-node priced tokens, keyed by seq. */
function priceMap(measurement: TokenMeasurement): Map<number, number> {
  const prices = new Map<number, number>()
  for (const node of measurement.nodes) prices.set(node.seq, node.tokens)
  return prices
}

/**
 * Step index per node.
 *
 * A step is one assistant response plus the tool results it requested. When the
 * session has no assistant nodes at all (synthetic fixtures do this), a turn is
 * the next best boundary. Turn numbers are the unit of *user* speech, which is
 * why they are the fallback and not the primary rule: one user turn can contain
 * dozens of steps, and turn-based protection then protects nothing.
 * @param nodes - surface nodes in log order.
 * @returns seq -> step index (0-based).
 */
function stepIndex(nodes: readonly FoldNode[]): Map<SessionSeq, number> {
  const steps = new Map<SessionSeq, number>()
  const hasAssistant = nodes.some(node => node.kind === 'assistant-message')
  let step = 0
  let lastTurn: number | undefined
  for (const node of nodes) {
    if (hasAssistant) {
      if (node.kind === 'assistant-message') step += 1
    } else if (node.turn !== lastTurn) {
      step += 1
    }
    lastTurn = node.turn
    steps.set(node.seq, step)
  }
  return steps
}

/**
 * Seqs of the nodes that must not be folded, measured from the tail.
 *
 * Two overlapping rules, unioned: the last `protectedTailSteps` steps, and at
 * least `tailProtectTokens` tokens of tail. Both are counted from the newest
 * node backwards, so a freshly read result survives the next few reasoning
 * steps even when the whole task is a single user turn.
 * @param metadata - folded metadata.
 * @param measurement - token measurement (prices; characters are the fallback).
 * @param config - resolved plugin configuration.
 * @param steps - seq -> step index.
 * @returns protected seq set.
 */
function protectedTail(
  metadata: FoldMetadata,
  measurement: TokenMeasurement,
  config: ResolvedMultiStrategyConfig,
  steps: Map<SessionSeq, number>,
): Set<SessionSeq> {
  const prices = priceMap(measurement)
  const protectedSeqs = new Set<SessionSeq>()
  const nodes = metadata.nodes
  let maxStep = 0
  for (const step of steps.values()) if (step > maxStep) maxStep = step
  const firstProtectedStep = maxStep - config.folding.protectedTailSteps + 1
  let tailTokens = 0
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]
    tailTokens += prices.get(node.seq) ?? Math.ceil(node.chars / CHARS_PER_TOKEN)
    const inProtectedSteps = (steps.get(node.seq) ?? 0) >= firstProtectedStep
    const inTokenBudget = tailTokens <= config.folding.tailProtectTokens
    if (inProtectedSteps || inTokenBudget) protectedSeqs.add(node.seq)
  }
  return protectedSeqs
}

/**
 * Decide whether to fold, and which span to fold.
 * @param metadata - folded structural history.
 * @param measurement - current token measurement of the same session.
 * @param config - resolved plugin configuration.
 * @returns the plan and the diagnostics that explain it.
 */
export function planCompaction(
  metadata: FoldMetadata,
  measurement: TokenMeasurement,
  config: ResolvedMultiStrategyConfig,
): PlannedCompaction {
  if (!config.strategies.has('summarize')) return noop('strategy-disabled', measurement.totalTokens, 0)
  if (metadata.compactionCount >= config.folding.maxCompactions) {
    return noop('compaction-budget', measurement.totalTokens, 0)
  }
  if (measurement.totalTokens < config.watermark.highWatermarkTokens) {
    return noop('below-high-watermark', measurement.totalTokens, 0)
  }

  const lastCompacted = metadata.lastCompactedSeq ?? 0
  const prices = priceMap(measurement)
  let sinceLastFold = 0
  for (const [seq, tokens] of prices) if (seq > lastCompacted) sinceLastFold += tokens
  if (sinceLastFold < config.watermark.stepDeltaTokens) {
    return noop('below-step-delta', measurement.totalTokens, sinceLastFold)
  }

  const cursor = Math.max(metadata.cursorSeq ?? 0, lastCompacted)
  const surface = metadata.nodes.filter(node => node.seq > cursor)
  if (surface.length === 0) return noop('nothing-after-cursor', measurement.totalTokens, sinceLastFold)

  const steps = stepIndex(metadata.nodes)
  const protectedSeqs = protectedTail(metadata, measurement, config, steps)
  const pinnedKeys = config.folding.pinRereads ? pinnedResourceKeysOf(metadata) : new Set<string>()
  const isPinned = (node: FoldNode): boolean =>
    protectedSeqs.has(node.seq) || (node.resourceKey !== undefined && pinnedKeys.has(node.resourceKey))
  const overFoldBudget = (node: FoldNode): boolean =>
    node.resourceKey !== undefined && (metadata.foldedResourceCounts[node.resourceKey] ?? 0) >= config.folding.maxFoldsPerResource

  // Foldable runs: consecutive nodes that are large enough and off the immunity
  // and anti-thrash lists. A pinned or small node ends the current run and the
  // scan continues; it never stops the pass.
  const runs: FoldNode[][] = []
  let current: FoldNode[] = []
  for (const node of surface) {
    if (isPinned(node) || node.chars < config.folding.minFoldChars || overFoldBudget(node)) {
      if (current.length > 0) { runs.push(current); current = [] }
      continue
    }
    current.push(node)
  }
  if (current.length > 0) runs.push(current)
  if (runs.length === 0) return noop('no-foldable-run', measurement.totalTokens, sinceLastFold, surface.length)

  // Never fold the very first surface node: it is the session's opening message
  // and the official surface rules keep it out of replacement ranges.
  const firstSeq = metadata.nodes[0]?.seq
  const budgetChars = config.truncate.maxChars
  let best: { start: SessionSeq; end: SessionSeq; savedChars: number } | undefined

  for (const run of runs) {
    // Group the run into whole steps, then try every span of consecutive steps.
    const groups: FoldNode[][] = []
    for (const node of run) {
      const step = steps.get(node.seq) ?? 0
      const last = groups[groups.length - 1]
      if (last !== undefined && (steps.get(last[0].seq) ?? 0) === step) last.push(node)
      else groups.push([node])
    }
    for (let from = 0; from < groups.length; from += 1) {
      let chars = 0
      for (let to = from; to < groups.length; to += 1) {
        for (const node of groups[to]) chars += node.chars
        if (groups[from][0].seq === firstSeq) continue
        const savedChars = chars - budgetChars
        if (savedChars < config.folding.minSavingsChars) continue
        const candidate = {
          start: groups[from][0].seq,
          end: groups[to][groups[to].length - 1].seq,
          savedChars,
        }
        const estimatedSavedTokens = Math.floor(savedChars / CHARS_PER_TOKEN)
        if (measurement.totalTokens - estimatedSavedTokens <= config.watermark.targetPostCompactTokens) {
          return {
            plan: { ops: [{ kind: 'summarize-range', start: candidate.start, end: candidate.end }] },
            diagnostics: {
              reason: 'planned',
              totalTokens: measurement.totalTokens,
              sinceLastFoldTokens: sinceLastFold,
              scannedNodes: surface.length,
              runs: runs.length,
              savedChars,
            },
          }
        }
        if (best === undefined || savedChars > best.savedChars) best = candidate
        // Bound the search: no single replacement should consider spans far
        // larger than the digest budget it replaces them with.
        if (chars > budgetChars * 4) break
      }
    }
  }

  if (best === undefined) {
    return noop('below-min-savings', measurement.totalTokens, sinceLastFold, surface.length, runs.length)
  }
  return {
    plan: { ops: [{ kind: 'summarize-range', start: best.start, end: best.end }] },
    diagnostics: {
      reason: 'planned-below-target',
      totalTokens: measurement.totalTokens,
      sinceLastFoldTokens: sinceLastFold,
      scannedNodes: surface.length,
      runs: runs.length,
      savedChars: best.savedChars,
    },
  }
}

/**
 * The plan alone, for callers that do not need the explanation.
 * @param metadata - folded structural history.
 * @param measurement - current token measurement.
 * @param config - resolved plugin configuration.
 * @returns the plan; `{ ops: [] }` when nothing should happen.
 */
export function projectCompactionPlan(
  metadata: FoldMetadata,
  measurement: TokenMeasurement,
  config: ResolvedMultiStrategyConfig,
): CompressPlan {
  return planCompaction(metadata, measurement, config).plan
}
