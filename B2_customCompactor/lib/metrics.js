/**
 * 量化层：输入 token 前后对比、前缀缓存变化与缓存权衡说明（A/B 固定按路由计价的
 * `measure().totalTokens` 维度）。
 *
 * @module @local/dsh-custom-compaction/metrics
 */
export function totalTokens(meter, session) {
    return meter.measure(session).totalTokens;
}
export function surfaceNodes(meter, session) {
    return meter.measure(session).nodes;
}
/**
 * 一次已完成替换的缓存观测。被替换的首个节点为 `shadowedRange.start`，其在
 * `beforeNodes` 中的下标即仍可命中的前缀长度。
 */
export function cacheObservation(beforeNodes, result, perRoundSavingTokens) {
    const idx = beforeNodes.findIndex((node) => node.seq === result.shadowedRange.start);
    const prefix = idx <= 0 ? [] : beforeNodes.slice(0, idx);
    const unchangedPrefixNodes = prefix.length;
    const unchangedPrefixTokens = prefix.reduce((sum, node) => sum + node.tokens, 0);
    const note = buildCacheNote(unchangedPrefixTokens, perRoundSavingTokens);
    return {
        startSeq: result.shadowedRange.start,
        unchangedPrefixNodes,
        unchangedPrefixTokens,
        note,
    };
}
/** 组合必需的缓存失效与节省权衡说明。 */
export function buildCacheNote(unchangedPrefixTokens, perRoundSavingTokens) {
    const invalidation = unchangedPrefixTokens;
    const saving = Math.max(0, perRoundSavingTokens);
    const breakEven = saving > 0 ? Math.ceil(invalidation / saving) : Number.POSITIVE_INFINITY;
    return [
        `cache invalidation ≈ unchanged prefix (${invalidation} tokens) × cache-write unit price`,
        `saving ≈ per-round input reduction (${saving} tokens) × remaining rounds`,
        `break-even: remaining rounds > ${Number.isFinite(breakEven) ? breakEven : '∞'} (rebuild cost / per-round saving)`,
    ].join('; ');
}
export function buildMetrics(input) {
    const saved = input.beforeTokens - input.afterTokens;
    return {
        sessionId: input.sessionId,
        beforeTokens: input.beforeTokens,
        afterTokens: input.afterTokens,
        savedTokens: saved,
        savedRatio: input.beforeTokens > 0 ? saved / input.beforeTokens : 0,
        opCount: input.results.length,
        cache: input.results.map((result) => cacheObservation(input.beforeNodes, result, input.perRoundSavingTokens)),
    };
}
