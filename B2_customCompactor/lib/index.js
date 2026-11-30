/**
 * 插件入口：导出多策略压缩引擎（Loader 实例化为 `ctx.compaction`）及其公共部件。
 *
 * @module @local/dsh-custom-compaction
 */
export { CustomCompactEngine as default } from "./engine.js";
export { CustomCompactEngine } from "./engine.js";
export { applyCompressPlan, initCompressPlanState } from "./plan-fold.js";
export { createCompressPlanProjection } from "./plan-projection.js";
export { planTruncate, truncateText } from "./strategies/truncate.js";
export { planDedupe } from "./strategies/dedupe.js";
export { planSummarizeRange } from "./strategies/summarize-range.js";
export { selectCompactableRange, resolveOpRange } from "./range.js";
export { executePlan } from "./executor.js";
export { buildMetrics, cacheObservation, totalTokens, surfaceNodes } from "./metrics.js";
export { resolveConfig } from "./config.js";
