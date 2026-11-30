/**
 * 插件入口：导出多策略压缩引擎（Loader 实例化为 `ctx.compaction`）及其公共部件。
 *
 * @module @local/dsh-custom-compaction
 */

export { CustomCompactEngine as default } from './engine.ts'
export { CustomCompactEngine } from './engine.ts'
export { applyCompressPlan, initCompressPlanState } from './plan-fold.ts'
export type { CompressPlanState } from './plan-fold.ts'
export { createCompressPlanProjection } from './plan-projection.ts'
export { planTruncate, truncateText } from './strategies/truncate.ts'
export { planDedupe } from './strategies/dedupe.ts'
export { planSummarizeRange } from './strategies/summarize-range.ts'
export { selectCompactableRange, resolveOpRange } from './range.ts'
export { executePlan } from './executor.ts'
export { buildMetrics, cacheObservation, totalTokens, surfaceNodes } from './metrics.ts'
export { resolveConfig } from './config.ts'
export type * from './types.ts'
