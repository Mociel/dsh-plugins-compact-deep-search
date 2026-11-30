/**
 * The `compress-plan` projection state: a thin wrapper over the pure fold.
 *
 * `applyCompressPlan` delegates to `applyFoldEvent` and preserves reference
 * identity for irrelevant events, so the projection registry's `Object.is` change
 * detection stays exact. The state holds structural metadata only; the decision
 * itself lives in `projectCompactionPlan`, which also needs the token measurement
 * and therefore cannot run inside a per-event fold.
 *
 * @module @local/dsh-custom-compaction/plan-fold
 */
import { applyFoldEvent, initFoldMetadata } from "./metadata.js";
/** Empty state for a session with no events. */
export function initCompressPlanState() {
    return { metadata: initFoldMetadata() };
}
/**
 * Fold one session event into the projection state.
 * @param state - current state.
 * @param event - committed session event.
 * @returns the same reference when the event does not change the metadata.
 */
export function applyCompressPlan(state, event) {
    const metadata = applyFoldEvent(state.metadata, event);
    return metadata === state.metadata ? state : { metadata };
}
