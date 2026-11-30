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

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import type { ContentBlock, Message, TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement, TokenMeter } from '@deepseek-ai/dsh-token-meter'

/** One compactable decision. */
export type CompressOp =
  | {
      /** Truncate one tool result, keeping only head/tail characters. */
      kind: 'truncate-tool-output'
      seq: SessionSeq
      head: number
      tail: number
    }
  | {
      /** Collapse repeated surface messages, keeping the first occurrence. */
      kind: 'dedupe'
      seqs: SessionSeq[]
      keep: SessionSeq
    }
  | {
      /** Summarize an inclusive, already-balanced surface range. */
      kind: 'summarize-range'
      start: SessionSeq
      end: SessionSeq
    }

/** The executor-visible plan: the pending ops folded by the projection. */
export type CompressPlan = { ops: CompressOp[] }

/** Truncate strategy settings. */
export interface TruncateStrategyConfig {
  /** Tool-output characters that trigger truncation. */
  maxChars: number
  /** Characters kept at the head. */
  headChars: number
  /** Characters kept at the tail. */
  tailChars: number
}

/** Dedupe strategy settings. */
export interface DedupeStrategyConfig {
  /** Minimum normalized length a message must reach to be deduplicated. */
  minDuplicateChars: number
}

/** Summarize strategy settings. */
export interface SummarizeStrategyConfig {
  /** Context-window fraction that triggers a summary pass. */
  thresholdRatio: number
  /** Context-window fraction retained verbatim as the recent tail. */
  retainRatio: number
}

/** Absolute token watermarks that decide when a fold may run. */
export interface WatermarkConfig {
  /** Total request pressure that must be reached before folding is considered. */
  highWatermarkTokens: number
  /** Surface tokens that must accrue since the last compaction before folding again. */
  stepDeltaTokens: number
  /** Post-fold pressure the planner aims for when choosing a span. */
  targetPostCompactTokens: number
}

/** Immunity and span-selection settings. */
export interface FoldingConfig {
  /**
   * Steps kept verbatim at the tail. A step is one assistant response plus the
   * tool results it requested, so protection holds inside a single user turn too.
   */
  protectedTailSteps: number
  /** Minimum tail tokens kept verbatim, whatever the step count says. */
  tailProtectTokens: number
  /** Minimum characters for a node to count as a foldable large output. */
  minFoldChars: number
  /** Minimum characters a span must remove to be worth a replacement. */
  minSavingsChars: number
  /** Pin every copy of a resource that was read more than once. */
  pinRereads: boolean
  /** Hard cap on surface replacements for one session (circuit breaker). */
  maxCompactions: number
  /** A resource already folded this many times is excluded from later spans. */
  maxFoldsPerResource: number
}

/** Plugin configuration. */
export interface MultiStrategyCompactionConfig {
  /** Strong A/B switch: false disables the automatic pre-step trigger. */
  auto: boolean
  strategies: Array<'truncate' | 'dedupe' | 'summarize'>
  truncate?: TruncateStrategyConfig
  dedupe?: DedupeStrategyConfig
  summarize?: SummarizeStrategyConfig
  watermark?: WatermarkConfig
  folding?: FoldingConfig
}

/** Fully resolved configuration with defaults applied. */
export interface ResolvedMultiStrategyConfig {
  auto: boolean
  strategies: ReadonlySet<'truncate' | 'dedupe' | 'summarize'>
  truncate: TruncateStrategyConfig
  dedupe: DedupeStrategyConfig
  summarize: SummarizeStrategyConfig
  watermark: WatermarkConfig
  folding: FoldingConfig
}

/** An inclusive surface span. */
export interface SurfaceRange {
  start: SessionSeq
  end: SessionSeq
}

/**
 * Capability surface the executor needs from the engine. Kept narrow so the
 * executor is testable without a live `ctx.compaction` service.
 */
export interface CompactionExecutorDeps {
  /** One official `compactSurfaceRegion` transaction over `[start, end]`. */
  compactRegion(start: SessionSeq, end: SessionSeq, agent: Agent, signal?: AbortSignal): Promise<CompactionResult>
  /** Resolve the balanced surface range an op replaces, or `null` to skip. */
  resolveRange(session: Session, op: CompressOp): SurfaceRange | null
  /** Activate the op so `summarize()` can dispatch deterministically on it. */
  setActiveOp(op: CompressOp): void
  clearActiveOp(): void
}

/** Token meter face the executor and metrics use. */
export type MeterFace = Pick<TokenMeter, 'measure' | 'estimateMessage'>

/** Before/after token accounting for one compaction pass. */
export interface CompactionMetrics {
  sessionId: string
  /** `measure(session).totalTokens` before the first op. */
  beforeTokens: number
  /** `measure(session).totalTokens` after the last op. */
  afterTokens: number
  /** `beforeTokens - afterTokens`. */
  savedTokens: number
  /** `savedTokens / beforeTokens`. */
  savedRatio: number
  /** Count of executed ops. */
  opCount: number
  /** Cache observations for every surface replacement the pass produced. */
  cache: CacheObservation[]
}

/** One `surfaceOp: { op: 'replace' }` and its prefix-cache tradeoff. */
export interface CacheObservation {
  startSeq: SessionSeq
  /** Number of unchanged surface nodes before `startSeq`. */
  unchangedPrefixNodes: number
  /** Route-priced tokens in the unchanged prefix (still cache-warm). */
  unchangedPrefixTokens: number
  /** Human-readable cache-invalidation vs. savings explanation. */
  note: string
}

/** Shorthand for the pure fold inputs used by strategies and tests. */
export type SessionEventView = SessionEvent

/** Replay input the `summarize()` hook receives (structural mirror). */
export interface SummarizationInputLike {
  tools?: readonly ToolSchema[]
  messages: readonly Message[]
}

/**
 * Return type of `summarize()`. The official `SummaryResult` is not exported
 * from `@deepseek-ai/dsh-compaction-basic`'s runtime entry, so this structural
 * mirror keeps the subclass type-checkable without that private type.
 */
export interface SummaryResultLike {
  summary: ContentBlock[]
  provider: string
  model: string
  maxTokens?: number
  usage?: TokenUsage
  rawOutput?: ContentBlock[]
  llmStreamCall?: boolean
}
