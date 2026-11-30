/**
 * Public vocabulary for the multi-strategy compaction plugin.
 *
 * `CompressOp` is the pure decision unit the `compress-plan` session projection
 * folds and the executor later materializes through the official
 * `compactSurfaceRegion` transaction. The projection is pure and deterministic:
 * a resumed session that replays the same log must fold the byte-identical plan.
 *
 * @module @local/dsh-custom-compaction/types
 */
export {};
