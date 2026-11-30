/**
 * Plugin entry: the multi-strategy compaction engine.
 *
 * Exported as a Service class so the Loader instantiates it as `ctx.compaction`
 * (inherited from `BasicCompactionEngine` → `CompactionEngine`). It registers
 * the pure `compress-plan` session projection and, when `auto` is true, the
 * `agent/pre-step` executor.
 *
 * @module @local/dsh-custom-compaction
 */

export { CustomCompactEngine as default } from './engine.ts'
export { CustomCompactEngine } from './engine.ts'
export { applyCompressPlan, initCompressPlanState } from './plan-fold.ts'
export type { CompressPlanState } from './plan-fold.ts'
export { applyFoldEvent, initFoldMetadata, pinnedResourceKeysOf, rereadPins, resourceKeyOf, FOLD_SCHEMA_VERSION } from './metadata.ts'
export type { FoldConfig, FoldMetadata, FoldNode } from './metadata.ts'
export { planCompaction, projectCompactionPlan } from './plan.ts'
export type { PlanDiagnostics, PlannedCompaction } from './plan.ts'
export { createCompressPlanProjection } from './plan-projection.ts'
export { planTruncate, truncateText } from './strategies/truncate.ts'
export { planDedupe } from './strategies/dedupe.ts'
export { planSummarizeRange } from './strategies/summarize-range.ts'
export { selectCompactableRange, resolveOpRange } from './range.ts'
export { executePlan } from './executor.ts'
export { buildMetrics, cacheObservation, totalTokens, surfaceNodes } from './metrics.ts'
export { resolveConfig } from './config.ts'
export type * from './types.ts'
