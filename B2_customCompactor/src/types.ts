/**
 * 多策略压缩插件的公共词汇表。
 *
 * `CompressOp` 是纯决策单元：`compress-plan` 投影折叠它，执行器再通过官方
 * `compactSurfaceRegion` 事务落地。投影无 IO/时钟/随机源，重放同一日志必须折叠出
 * 逐字节一致的计划。
 *
 * @module @local/dsh-custom-compaction/types
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import type { ContentBlock, Message, TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement, TokenMeter } from '@deepseek-ai/dsh-token-meter'

export type CompressOp =
  | {
      /** 截断一条工具结果，仅保留头尾字符。 */
      kind: 'truncate-tool-output'
      seq: SessionSeq
      head: number
      tail: number
    }
  | {
      /** 合并重复的表面区消息，保留首次出现。 */
      kind: 'dedupe'
      seqs: SessionSeq[]
      keep: SessionSeq
    }
  | {
      /** 对一段已平衡的表面区区间做摘要。 */
      kind: 'summarize-range'
      start: SessionSeq
      end: SessionSeq
    }

/** 执行器可见的计划：投影折叠出的待执行操作。 */
export type CompressPlan = { ops: CompressOp[] }

export interface TruncateStrategyConfig {
  /** 触发截断的工具输出字符数。 */
  maxChars: number
  headChars: number
  tailChars: number
}

export interface DedupeStrategyConfig {
  /** 消息归一化后的最小长度，低于该值不参与去重。 */
  minDuplicateChars: number
}

export interface SummarizeStrategyConfig {
  /** 触发摘要的上下文窗口占比。 */
  thresholdRatio: number
  /** 作为近期尾部原样保留的上下文窗口占比。 */
  retainRatio: number
}

/** 插件配置。 */
export interface MultiStrategyCompactionConfig {
  /** 强 A/B 开关：false 关闭步骤前的自动触发。 */
  auto: boolean
  strategies: Array<'truncate' | 'dedupe' | 'summarize'>
  truncate?: TruncateStrategyConfig
  dedupe?: DedupeStrategyConfig
  summarize?: SummarizeStrategyConfig
}

/** 应用默认值后的完整配置。 */
export interface ResolvedMultiStrategyConfig {
  auto: boolean
  strategies: ReadonlySet<'truncate' | 'dedupe' | 'summarize'>
  truncate: TruncateStrategyConfig
  dedupe: DedupeStrategyConfig
  summarize: SummarizeStrategyConfig
}

/** 闭区间的表面区跨度。 */
export interface SurfaceRange {
  start: SessionSeq
  end: SessionSeq
}export interface CompactionExecutorDeps {
  /** 对 `[start, end]` 执行一次官方 `compactSurfaceRegion` 事务。 */
  compactRegion(start: SessionSeq, end: SessionSeq, agent: Agent, signal?: AbortSignal): Promise<CompactionResult>
  /** 解析某操作要替换的已平衡表面区区间；返回 `null` 表示跳过。 */
  resolveRange(session: Session, op: CompressOp): SurfaceRange | null
  /** 激活该操作，使 `summarize()` 能确定性地据此分发。 */
  setActiveOp(op: CompressOp): void
  clearActiveOp(): void
}

export type MeterFace = Pick<TokenMeter, 'measure' | 'estimateMessage'>

/** 单轮压缩前后的 token 记账。 */
export interface CompactionMetrics {
  sessionId: string
  beforeTokens: number
  afterTokens: number
  savedTokens: number
  savedRatio: number
  opCount: number
  cache: CacheObservation[]
}

export interface CacheObservation {
  startSeq: SessionSeq
  unchangedPrefixNodes: number
  unchangedPrefixTokens: number
  /** 缓存失效与节省之间权衡的人类可读说明。 */
  note: string
}

export type SessionEventView = SessionEvent

/** `summarize()` 钩子收到的重放输入（结构镜像）。 */
export interface SummarizationInputLike {
  tools?: readonly ToolSchema[]
  messages: readonly Message[]
}

/**
 * `summarize()` 的返回类型。官方 `SummaryResult` 未从
 * `@deepseek-ai/dsh-compaction-basic` 运行时入口导出，此结构镜像让子类无需依赖该私有类型
 * 也能通过类型检查。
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
