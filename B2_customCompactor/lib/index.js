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
export { CustomCompactEngine as default } from "./engine.js";
export { CustomCompactEngine } from "./engine.js";
export { applyCompressPlan, initCompressPlanState } from "./plan-fold.js";
export { applyFoldEvent, initFoldMetadata, pinnedResourceKeysOf, rereadPins, resourceKeyOf, FOLD_SCHEMA_VERSION } from "./metadata.js";
export { planCompaction, projectCompactionPlan } from "./plan.js";
export { createCompressPlanProjection } from "./plan-projection.js";
export { planTruncate, truncateText } from "./strategies/truncate.js";
export { planDedupe } from "./strategies/dedupe.js";
export { planSummarizeRange } from "./strategies/summarize-range.js";
export { selectCompactableRange, resolveOpRange } from "./range.js";
export { executePlan } from "./executor.js";
export { buildMetrics, cacheObservation, totalTokens, surfaceNodes } from "./metrics.js";
export { resolveConfig } from "./config.js";
