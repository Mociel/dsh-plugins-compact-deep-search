/**
 * Load-time validation and defaults for the multi-strategy config.
 *
 * Kept as a plain module (no schemastery import) so tests and the bench can
 * reuse it; the plugin's exported `Config` schema (schemastery) is declared in
 * `index.ts` and merely admits the same keys for the Loader.
 *
 * @module @local/dsh-custom-compaction/config
 */

import type {
  DedupeStrategyConfig,
  FoldingConfig,
  MultiStrategyCompactionConfig,
  ResolvedMultiStrategyConfig,
  SummarizeStrategyConfig,
  TruncateStrategyConfig,
  WatermarkConfig,
} from './types.ts'

export const DEFAULT_TRUNCATE: TruncateStrategyConfig = { maxChars: 4000, headChars: 1200, tailChars: 800 }
export const DEFAULT_DEDUPE: DedupeStrategyConfig = { minDuplicateChars: 400 }
export const DEFAULT_SUMMARIZE: SummarizeStrategyConfig = { thresholdRatio: 0.8, retainRatio: 0.16 }
export const DEFAULT_WATERMARK: WatermarkConfig = {
  highWatermarkTokens: 32_000,
  stepDeltaTokens: 24_000,
  targetPostCompactTokens: 16_000,
}
export const DEFAULT_FOLDING: FoldingConfig = {
  protectedTailSteps: 4,
  tailProtectTokens: 16_000,
  minFoldChars: 4_000,
  minSavingsChars: 2_000,
  pinRereads: true,
  maxCompactions: 8,
  maxFoldsPerResource: 2,
}

const STRATEGY_KINDS = ['truncate', 'dedupe', 'summarize'] as const
const CONFIG_KEYS = new Set(['auto', 'strategies', 'truncate', 'dedupe', 'summarize', 'watermark', 'folding'])

function assertPositiveInteger(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got ${String(value)}`)
  }
}

function assertNonNegativeInteger(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got ${String(value)}`)
  }
}

function assertRatio(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${name} must be a number in (0, 1], got ${String(value)}`)
  }
}

/** Validate an untrusted config object and apply defaults. */
export function resolveConfig(config: MultiStrategyCompactionConfig = {}): ResolvedMultiStrategyConfig {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`MultiStrategyCompactionConfig: unknown key "${key}"`)
  }

  const auto = config.auto ?? true
  if (typeof auto !== 'boolean') throw new Error('MultiStrategyCompactionConfig.auto must be a boolean')

  const strategies = new Set<'truncate' | 'dedupe' | 'summarize'>(
    (config.strategies ?? ['truncate', 'dedupe', 'summarize']).map((kind) => {
      if (!STRATEGY_KINDS.includes(kind)) throw new Error(`MultiStrategyCompactionConfig.strategies: unknown strategy "${kind}"`)
      return kind
    }),
  )

  const truncate: TruncateStrategyConfig = { ...DEFAULT_TRUNCATE, ...config.truncate }
  assertPositiveInteger('MultiStrategyCompactionConfig.truncate.maxChars', truncate.maxChars)
  assertNonNegativeInteger('MultiStrategyCompactionConfig.truncate.headChars', truncate.headChars)
  assertNonNegativeInteger('MultiStrategyCompactionConfig.truncate.tailChars', truncate.tailChars)

  const dedupe: DedupeStrategyConfig = { ...DEFAULT_DEDUPE, ...config.dedupe }
  assertPositiveInteger('MultiStrategyCompactionConfig.dedupe.minDuplicateChars', dedupe.minDuplicateChars)

  const summarize: SummarizeStrategyConfig = { ...DEFAULT_SUMMARIZE, ...config.summarize }
  assertRatio('MultiStrategyCompactionConfig.summarize.thresholdRatio', summarize.thresholdRatio)
  assertRatio('MultiStrategyCompactionConfig.summarize.retainRatio', summarize.retainRatio)
  if (summarize.retainRatio >= summarize.thresholdRatio) {
    throw new Error('MultiStrategyCompactionConfig.summarize.retainRatio must be less than thresholdRatio')
  }

  const watermark: WatermarkConfig = { ...DEFAULT_WATERMARK, ...config.watermark }
  assertPositiveInteger('MultiStrategyCompactionConfig.watermark.highWatermarkTokens', watermark.highWatermarkTokens)
  assertPositiveInteger('MultiStrategyCompactionConfig.watermark.stepDeltaTokens', watermark.stepDeltaTokens)
  assertNonNegativeInteger('MultiStrategyCompactionConfig.watermark.targetPostCompactTokens', watermark.targetPostCompactTokens)
  if (watermark.stepDeltaTokens >= watermark.highWatermarkTokens) {
    throw new Error('MultiStrategyCompactionConfig.watermark.stepDeltaTokens must be less than highWatermarkTokens')
  }
  if (watermark.targetPostCompactTokens >= watermark.highWatermarkTokens) {
    throw new Error('MultiStrategyCompactionConfig.watermark.targetPostCompactTokens must be less than highWatermarkTokens')
  }

  const folding: FoldingConfig = { ...DEFAULT_FOLDING, ...normalizeFolding(config.folding) }
  assertNonNegativeInteger('MultiStrategyCompactionConfig.folding.protectedTailSteps', folding.protectedTailSteps)
  assertNonNegativeInteger('MultiStrategyCompactionConfig.folding.tailProtectTokens', folding.tailProtectTokens)
  assertPositiveInteger('MultiStrategyCompactionConfig.folding.minFoldChars', folding.minFoldChars)
  assertNonNegativeInteger('MultiStrategyCompactionConfig.folding.minSavingsChars', folding.minSavingsChars)
  assertNonNegativeInteger('MultiStrategyCompactionConfig.folding.maxCompactions', folding.maxCompactions)
  assertNonNegativeInteger('MultiStrategyCompactionConfig.folding.maxFoldsPerResource', folding.maxFoldsPerResource)
  if (typeof folding.pinRereads !== 'boolean') {
    throw new Error('MultiStrategyCompactionConfig.folding.pinRereads must be a boolean')
  }

  return { auto, strategies, truncate, dedupe, summarize, watermark, folding }
}

/**
 * Map the pre-step-based folding keys onto the current ones.
 *
 * Older profiles set `protectedTailTurns` / `activeReferenceTurns`; both now mean
 * "steps", so a turn count is accepted as a step count (never the other way
 * round: one user turn can contain dozens of steps).
 * @param input - the raw `folding` block, if any.
 * @returns a block using only current keys.
 */
function normalizeFolding(input: FoldingConfig | undefined): Partial<FoldingConfig> {
  if (input === undefined) return {}
  const raw = input as unknown as Record<string, unknown>
  const { protectedTailTurns, activeReferenceTurns, ...rest } = raw
  const mapped: Record<string, unknown> = { ...rest }
  if (mapped['protectedTailSteps'] === undefined) {
    if (typeof protectedTailTurns === 'number') mapped['protectedTailSteps'] = protectedTailTurns
    else if (typeof activeReferenceTurns === 'number') mapped['protectedTailSteps'] = activeReferenceTurns
  }
  return mapped as Partial<FoldingConfig>
}
