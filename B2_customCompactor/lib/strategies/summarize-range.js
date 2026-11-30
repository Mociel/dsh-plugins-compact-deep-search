/**
 * Summarize-range strategy: pick the inclusive surface span to summarize.
 *
 * The decision delegates to the official range-selection algorithm
 * (`selectCompactableRange`); this module only wraps the result as a
 * `CompressOp`. The LLM summarization itself never enters this pure layer — it
 * runs later, in the executor's `summarize()` hook.
 *
 * @module @local/dsh-custom-compaction/strategies/summarize-range
 */
import { selectCompactableRange } from "../range.js";
/**
 * Produce the summary-range op for the current measurement, or `[]` when no
 * safe range exists. Purely delegates range selection to the official
 * algorithm; never performs its own tool-call/result boundary checks.
 */
export function planSummarizeRange(session, measurement, retainTokens) {
    const range = selectCompactableRange(session, measurement, retainTokens);
    if (range === null)
        return [];
    return [{ kind: 'summarize-range', start: range.start, end: range.end }];
}
