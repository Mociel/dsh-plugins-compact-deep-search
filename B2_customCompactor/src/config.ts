/**
 * 多策略配置的加载期校验与默认值。
 *
 * 刻意做成普通模块（不引入 schemastery），以便测试与基准复用；`index.ts` 的 `Config`
 * schema 仅为 Loader 放行同名键。
 *
 * @module @local/dsh-custom-compaction/config
 */

import type {
  DedupeStrategyConfig,
  MultiStrategyCompactionConfig,
  ResolvedMultiStrategyConfig,
  SummarizeStrategyConfig,
  TruncateStrategyConfig,
} from './types.ts'

export const DEFAULT_TRUNCATE: TruncateStrategyConfig = { maxChars: 4000, headChars: 1200, tailChars: 800 }
export const DEFAULT_DEDUPE: DedupeStrategyConfig = { minDuplicateChars: 400 }
export const DEFAULT_SUMMARIZE: SummarizeStrategyConfig = { thresholdRatio: 0.8, retainRatio: 0.16 }

const STRATEGY_KINDS = ['truncate', 'dedupe', 'summarize'] as const
const CONFIG_KEYS = new Set(['auto', 'strategies', 'truncate', 'dedupe', 'summarize'])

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

/** 校验不可信配置对象并补齐默认值。 */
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

  return { auto, strategies, truncate, dedupe, summarize }
}
