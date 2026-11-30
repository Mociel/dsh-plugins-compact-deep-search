/**
 * Execution layer: turn a `CompressPlan` into durable compaction transactions.
 *
 * Each op resolves to a balanced surface range and runs exactly one official
 * `compactSurfaceRegion` transaction (via the engine's inherited
 * `compactRegion`). The projection decided WHAT; this layer decides HOW it
 * looks by routing each op through the shared transaction, so the log stays
 * isomorphic (`compaction/start` → `compaction/summary` → `compaction/end` +
 * `surfaceOp: { op: 'replace' }`) and resume paths stay identical for
 * model-free and LLM-backed operations alike.
 *
 * @module @local/dsh-custom-compaction/executor
 */
/**
 * Execute every op in a plan, in order. Ops that no longer resolve to a
 * balanced range (e.g. their span was already replaced) are skipped. The active
 * op is set around each transaction so the engine's `summarize()` hook can
 * produce the correct deterministic or LLM replacement.
 */
export async function executePlan(deps, session, agent, plan, signal) {
    const results = [];
    for (const op of plan.ops) {
        if (signal?.aborted)
            break;
        const range = deps.resolveRange(session, op);
        if (range === null)
            continue;
        deps.setActiveOp(op);
        try {
            results.push(await deps.compactRegion(range.start, range.end, agent, signal));
        }
        finally {
            deps.clearActiveOp();
        }
    }
    return results;
}
