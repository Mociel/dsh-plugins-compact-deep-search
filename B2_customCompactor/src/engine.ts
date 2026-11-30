/**
 * 多策略压缩引擎。
 *
 * 继承官方 `BasicCompactionEngine`：复用 `compactSurfaceRegion` 事务（日志保持
 * `compaction/start` → `compaction/summary` → `compaction/end` + `surfaceOp: replace`
 * 同构），并让官方 `summarize()` 子类钩子成为唯一调用 LLM 的地方——确定性替换会短路它。
 * 基类以 `auto: false` 构造，故 `agent/pre-step` 执行器由本类独占。
 *
 * @module @local/dsh-custom-compaction/engine
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveConfig } from './config.ts'
import { executePlan } from './executor.ts'
import { buildMetrics, surfaceNodes, totalTokens } from './metrics.ts'
import { applyCompressPlan, initCompressPlanState } from './plan-fold.ts'
import type { CompressPlanState } from './plan-fold.ts'
import { createCompressPlanProjection } from './plan-projection.ts'
import { resolveOpRange } from './range.ts'
import { planSummarizeRange } from './strategies/summarize-range.ts'
import { blocksText, truncateText } from './strategies/truncate.ts'
import type {
  CompactionExecutorDeps,
  CompressOp,
  MultiStrategyCompactionConfig,
  ResolvedMultiStrategyConfig,
  SummarizationInputLike,
  SummaryResultLike,
} from './types.ts'

const TRACE_LOG = join(tmpdir(), 'dsh-custom-compaction.log')
function trace(line: string): void {
  try { appendFileSync(TRACE_LOG, `[${new Date().toISOString()}] ${line}\n`) } catch { /* 追踪为尽力而为，失败不影响主流程 */ }
}

/** 摘要器钩子收到的重放输入（结构上等价）。 */
type SummarizeInput = SummarizationInputLike

export class CustomCompactEngine extends BasicCompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  /** Loader 配置 schema（schemastery；字段可选，默认值在 resolveConfig 中）。 */
  static Config = z.object({
    auto: z.boolean(),
    strategies: z.array(z.string()),
    truncate: z.object({
      maxChars: z.number().step(1).min(1),
      headChars: z.number().step(1).min(0),
      tailChars: z.number().step(1).min(0),
    }),
    dedupe: z.object({ minDuplicateChars: z.number().step(1).min(1) }),
    summarize: z.object({ thresholdRatio: z.number(), retainRatio: z.number() }),
  })

  readonly planConfig: ResolvedMultiStrategyConfig

  private planHandle: ProjectionHandle<CompressPlanState> | undefined

  /** 当前 `compactSurfaceRegion` 调用正在落地的操作；压缩锁保证串行，故单字段即可。 */
  private activeOp: CompressOp | undefined

  constructor(ctx: Context, config: MultiStrategyCompactionConfig = {}) {
    // 基类会安装自己的自动监听器；禁用它们，由本类接管 pre-step 钩子。
    super(ctx, { auto: false })
    this.planConfig = resolveConfig(config)
  }

  protected async [Service.init](): Promise<void> {
    trace('Service.init: registering compress-plan projection')
    this.planHandle = await this.ctx.sessionProjections.register(
      createCompressPlanProjection(this.planConfig),
    )
    trace(`Service.init: projection registered, auto=${this.planConfig.auto}, strategies=${[...this.planConfig.strategies].join(',')}`)
    if (this.planConfig.auto) this.registerAutomaticCompaction()
  }

  /** 安装 `agent/pre-step` 执行器（即“执行层”）。 */
  private registerAutomaticCompaction(): void {
    trace('registerAutomaticCompaction: installing agent/pre-step listener')
    this.ctx.on('agent/pre-step', async (payload: { agent: Agent; signal: AbortSignal }, next: () => Promise<unknown>) => {
      trace('agent/pre-step fired')
      if (!payload.signal.aborted) {
        try {
          await this.runPlan(payload.agent, payload.signal)
        } catch (error: unknown) {
          const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
          this.ctx.logger.warn(`multi-strategy compaction failed: ${message}; continuing the turn`)
          trace(`runPlan threw: ${message}`)
        }
      }
      return next()
    })
  }

  /** 读取计划，必要时追加一个摘要区间操作，然后执行。 */
  private async runPlan(agent: Agent, signal: AbortSignal): Promise<void> {
    const session = agent.session
    const meter = this.ctx.tokenMeter
    if (this.planHandle === undefined) { trace('runPlan: planHandle undefined (init did not run)'); return }

    // 先计量（路由计价 `tokens`；A/B 固定此维度）。
    const beforeTokens = totalTokens(meter, session)
    const beforeNodes = surfaceNodes(meter, session)

    const state = this.planHandle.stateOf(session)
    const plan = { ops: [...state.ops] }
    trace(`runPlan: beforeTokens=${beforeTokens} surfaceNodes=${beforeNodes.length} projectionOps=${plan.ops.length} truncate=${plan.ops.filter((op) => op.kind === 'truncate-tool-output').length} dedupe=${plan.ops.filter((op) => op.kind === 'dedupe').length}`)

    if (this.planConfig.strategies.has('summarize')) {
      const contextWindow = session.requestContext()?.contextWindow
      trace(`runPlan: summarize contextWindow=${contextWindow}`)
      if (contextWindow !== undefined && beforeTokens >= Math.floor(contextWindow * this.planConfig.summarize.thresholdRatio)) {
        const retainTokens = Math.floor(contextWindow * this.planConfig.summarize.retainRatio)
        plan.ops.push(...planSummarizeRange(session, meter.measure(session), retainTokens))
      }
    }

    if (plan.ops.length === 0) { trace('runPlan: no ops, returning'); return }

    const deps: CompactionExecutorDeps = {
      compactRegion: (start, end, owner, sig) => this.compactRegion(start, end, owner, sig),
      resolveRange: (ownerSession, op) => {
        const range = resolveOpRange(ownerSession, op)
        trace(`resolveOpRange: ${op.kind} ${op.kind === 'truncate-tool-output' ? `seq=${op.seq}` : op.kind === 'dedupe' ? `seqs=${op.seqs}` : `range=${op.start}-${op.end}`} -> ${range === null ? 'null (skip)' : `${range.start}-${range.end}`}`)
        return range
      },
      setActiveOp: (op) => { this.activeOp = op },
      clearActiveOp: () => { this.activeOp = undefined },
    }
    const results = await executePlan(deps, session, agent, plan, signal)
    trace(`runPlan: executePlan done, results=${results.length}`)

    if (results.length > 0) {
      const afterTokens = totalTokens(meter, session)
      const metrics = buildMetrics({
        sessionId: String(session.id),
        beforeTokens,
        afterTokens,
        beforeNodes,
        results,
        perRoundSavingTokens: beforeTokens - afterTokens,
      })
      trace(`runPlan metrics: ${metrics.beforeTokens} -> ${metrics.afterTokens} saved=${metrics.savedTokens} ratio=${metrics.savedRatio.toFixed(3)} ops=${metrics.opCount}`)
      trace(`runPlan cache: ${metrics.cache.map((c) => `start=${c.startSeq} prefixNodes=${c.unchangedPrefixNodes} prefixTokens=${c.unchangedPrefixTokens} note="${c.note}"`).join(' | ')}`)
      this.ctx.logger.info(
        `compaction (multi-strategy): ${results.length} op(s), `
        + `${metrics.beforeTokens} → ${metrics.afterTokens} tokens `
        + `(saved ${metrics.savedTokens}, ${(metrics.savedRatio * 100).toFixed(1)}%)`,
      )
    }
  }

  /**
   * 官方 `summarize()` 子类钩子——唯一调用 LLM 的地方。无模型操作以确定性替换短路；
   * `summarize-range` 操作（以及手动 `/compact` 等外部驱动的压缩）落到基类 LLM 摘要器。
   */
  protected override async summarize(
    input: SummarizeInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResultLike> {
    const op = this.activeOp
    if (op === undefined) return super.summarize(input, agent, signal)
    if (op.kind === 'truncate-tool-output') return deterministicTruncateSummary(input, op.head, op.tail)
    if (op.kind === 'dedupe') return deterministicDedupeSummary(input, op.keep)
    return super.summarize(input, agent, signal)
  }
}

/**
 * 针对超大工具结果的确定性替换。操作只指向一个超大结果，但当一步发出多个工具调用时，
 * 合法（平衡）的替换跨度可能覆盖整个步骤；因此取该跨度中最大的工具消息。
 */
function deterministicTruncateSummary(input: SummarizeInput, head: number, tail: number): SummaryResultLike {
  const messages = input.messages
  const toolMessages = messages.filter((message) => message.role === 'tool')
  const target = toolMessages.reduce<Message | undefined>((best, message) => {
    if (best === undefined) return message
    return blocksText(message.content).length > blocksText((best as Message).content).length ? message : best
  }, undefined)
  const assistant = [...messages].reverse().find((message) => message.role === 'assistant')
  const toolCalls = assistant?.content.filter((block) => block.type === 'tool-call') ?? []
  const callDesc = toolCalls
    .map((block) => {
      const call = block as Extract<ContentBlock, { type: 'tool-call' }>
      return `${call.name} ${call.arguments.slice(0, 120)}`
    })
    .join('; ')
  const raw = target !== undefined ? blocksText(target.content) : ''
  const truncated = truncateText(raw, head, tail)
  const text = [
    `Tool output truncated (${raw.length} → ${truncated.length} chars).`,
    `Calls: ${callDesc}`,
    '---',
    truncated,
  ].join('\n')
  return { summary: [{ type: 'text', text }], provider: '', model: '' }
}

/** 针对重复表面区消息的确定性替换。 */
function deterministicDedupeSummary(input: SummarizeInput, keep: number): SummaryResultLike {
  const messages = input.messages
  const duplicate = messages.find((message) => message.role !== 'system')
  const raw = duplicate !== undefined ? blocksText((duplicate as Message).content) : ''
  const excerpt = raw.slice(0, 240)
  const text = [
    `[duplicate removed] This message repeated earlier content (kept surface seq ${keep}); removed ${raw.length} chars.`,
    `Excerpt: ${excerpt}`,
  ].join('\n')
  return { summary: [{ type: 'text', text }], provider: '', model: '' }
}

export { applyCompressPlan, initCompressPlanState }
