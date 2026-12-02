/**
 * The multi-strategy compaction engine.
 *
 * Subclasses the official `BasicCompactionEngine` so it:
 *   * serves `ctx.compaction` (the built-in `/compact` command keeps working via
 *     the inherited `compactNow`),
 *   * reuses the official `compactSurfaceRegion` transaction for every op — the
 *     log stays isomorphic (`compaction/start` → `compaction/summary` →
 *     `compaction/end` + `surfaceOp: { op: 'replace' }`) for model-free and
 *     LLM-backed operations,
 *   * keeps the official `summarize()` subclass hook as the only place an LLM is
 *     ever called — deterministic truncate/dedupe replacements short-circuit it.
 *
 * The base engine is constructed with `auto: false` so it installs no automatic
 * listeners of its own; this class owns the `agent/pre-step` executor.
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
import { planCompaction } from './plan.ts'
import { resolveOpRange } from './range.ts'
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
  try { appendFileSync(TRACE_LOG, `[${new Date().toISOString()}] ${line}\n`) } catch { /* tracing is best-effort */ }
}

/** Replay input the summarizer hook receives (structurally). */
type SummarizeInput = SummarizationInputLike

export class CustomCompactEngine extends BasicCompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  /**
   * Loader config schema.
   *
   * `auto` and `strategies` carry explicit defaults: a patch layer that overrides
   * only `watermark`/`folding` replaces the whole row config, and a missing
   * array field would otherwise normalise to `[]` — which the planner reports as
   * `strategy-disabled` and silently never compacts. Scalar/object fields fall
   * back through `resolveConfig` (missing objects normalise to `{}`).
   */
  static Config = z.object({
    auto: z.boolean().default(true),
    strategies: z.array(z.string()).default(['truncate', 'dedupe', 'summarize']),
    truncate: z.object({
      maxChars: z.number().step(1).min(1),
      headChars: z.number().step(1).min(0),
      tailChars: z.number().step(1).min(0),
    }),
    dedupe: z.object({ minDuplicateChars: z.number().step(1).min(1) }),
    summarize: z.object({ thresholdRatio: z.number(), retainRatio: z.number() }),
    watermark: z.object({
      highWatermarkTokens: z.number().step(1).min(1),
      stepDeltaTokens: z.number().step(1).min(1),
      targetPostCompactTokens: z.number().step(1).min(0),
    }),
    folding: z.object({
      protectedTailSteps: z.number().step(1).min(0),
      tailProtectTokens: z.number().step(1).min(0),
      minFoldChars: z.number().step(1).min(1),
      minSavingsChars: z.number().step(1).min(0),
      pinRereads: z.boolean(),
      maxCompactions: z.number().step(1).min(0),
      maxFoldsPerResource: z.number().step(1).min(0),
    }),
  })

  /** Resolved plugin configuration. */
  readonly planConfig: ResolvedMultiStrategyConfig

  /** Ready handle for the `compress-plan` projection. */
  private planHandle: ProjectionHandle<CompressPlanState> | undefined

  /**
   * The op being materialized by the current `compactSurfaceRegion` call.
   * Compaction is serialized by the durable compaction lock, so a single field
   * is safe; it is only ever read by `summarize()`.
   */
  private activeOp: CompressOp | undefined

  constructor(ctx: Context, config: MultiStrategyCompactionConfig = {}) {
    // The base engine would install its own automatic listeners; disable them
    // and own the pre-step hook here.
    super(ctx, { auto: false })
    this.planConfig = resolveConfig(config)
  }

  protected async [Service.init](): Promise<void> {
    trace('Service.init: registering compress-plan projection')
    this.planHandle = await this.ctx.sessionProjections.register(
      createCompressPlanProjection(),
    )
    trace(`Service.init: projection registered, auto=${this.planConfig.auto}, strategies=${[...this.planConfig.strategies].join(',')}`)
    const folding = this.planConfig.folding
    const mounted = `[compaction] mounted auto=${String(this.planConfig.auto)} `
      + `strategies=${[...this.planConfig.strategies].join(',')} `
      + `watermark=${String(this.planConfig.watermark.highWatermarkTokens)} `
      + `stepDelta=${String(this.planConfig.watermark.stepDeltaTokens)} `
      + `target=${String(this.planConfig.watermark.targetPostCompactTokens)} `
      + `pinRereads=${String(folding.pinRereads)} tailSteps=${String(folding.protectedTailSteps)} `
      + `tailTokens=${String(folding.tailProtectTokens)} minFoldChars=${String(folding.minFoldChars)} `
      + `minSavings=${String(folding.minSavingsChars)} maxCompactions=${String(folding.maxCompactions)} `
      + `maxFoldsPerResource=${String(folding.maxFoldsPerResource)} traceLog=${TRACE_LOG}`
    console.log(mounted)
    this.ctx.logger.info(mounted)
    if (this.planConfig.auto) {
      this.registerAutomaticCompaction()
      this.registerHeartbeat()
    }
  }

  /** 每轮结束打印一次水位测量，作为“插件在后台运行”的终端证据。 */
  private registerHeartbeat(): void {
    this.ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end') return
      const data = event.data as { turn?: number } | null
      const totalTokens = this.ctx.tokenMeter.measure(session).totalTokens
      if (totalTokens === 0) return
      const above = totalTokens >= this.planConfig.watermark.highWatermarkTokens
      const line = `[compaction] meter session=${String(session.id)} turn=${String(data?.turn ?? '?')} tokens=${String(totalTokens)} watermark=${String(this.planConfig.watermark.highWatermarkTokens)} reason=${above ? 'above-high-watermark' : 'below-high-watermark'}`
      console.log(line)
      this.ctx.logger.info(line)
    })
  }

  /** Install the agent/pre-step executor (the "execution layer"). */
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

  /** Read the plan, extend it with a summarize-range op when due, and execute. */
  private async runPlan(agent: Agent, signal: AbortSignal): Promise<void> {
    const session = agent.session
    const meter = this.ctx.tokenMeter
    if (this.planHandle === undefined) { trace('runPlan: planHandle undefined (init did not run)'); return }

    // 1. Quantify before (route-priced `tokens`; A/B fixes this dimension).
    const beforeTokens = totalTokens(meter, session)
    const beforeNodes = surfaceNodes(meter, session)

    // 2. Ask the pure planner what to fold. It reads the folded metadata plus the
    //    measurement, and needs nothing else: same log + same measurement, same plan.
    const state = this.planHandle.stateOf(session)
    const measurement = meter.measure(session)
    const planned = planCompaction(state.metadata, measurement, this.planConfig)
    const plan = planned.plan
    const d = planned.diagnostics
    trace(`runPlan: beforeTokens=${d.totalTokens} sinceFold=${d.sinceLastFoldTokens} scan=${d.scannedNodes} runs=${d.runs} savedChars=${d.savedChars} reason=${d.reason} ops=${plan.ops.length}`)
    trace(`runPlan: cursor=${String(state.metadata.cursorSeq)} turn=${state.metadata.turnCount} nodes=${state.metadata.nodes.length} lastCompacted=${String(state.metadata.lastCompactedSeq)}`)

    if (plan.ops.length === 0) { trace('runPlan: no ops, returning'); return }

    // The decision line is the watermark proof: it only appears when the plan
    // actually has ops, so a quiet terminal means "evaluated, nothing due".
    const decision = `[compaction] decision session=${String(session.id)} tokens=${String(d.totalTokens)} sinceFold=${String(d.sinceLastFoldTokens)} watermark=${String(this.planConfig.watermark.highWatermarkTokens)} reason=${d.reason} ops=${String(plan.ops.length)}`
    console.log(decision)
    this.ctx.logger.info(decision)

    // 4. Execute every op through the shared official transaction.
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

    // 5. Quantify after + report.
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
      const prefixTokens = metrics.cache.length === 0 ? 0 : metrics.cache[0]!.unchangedPrefixTokens
      const done = `[compaction] done session=${String(session.id)} ops=${String(results.length)} `
        + `tokens=${String(metrics.beforeTokens)}→${String(metrics.afterTokens)} `
        + `saved=${String(metrics.savedTokens)} (${(metrics.savedRatio * 100).toFixed(1)}%) `
        + `cache-invalidated-prefix≈${String(prefixTokens)} tokens`
      console.log(done)
      this.ctx.logger.info(done)
    }
  }

  /**
   * The official `summarize()` subclass hook — the ONLY place an LLM is called.
   * Model-free ops short-circuit with a deterministic replacement; the
   * `summarize-range` op (and any externally driven compaction such as manual
   * `/compact`) falls through to the base LLM summarizer.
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
    // The planner emits one span; the digest is deterministic, so a folded session
    // replays to the same text and no model call is spent on compaction.
    return deterministicSpanSummary(input, this.planConfig.truncate.maxChars)
  }
}

/**
 * Deterministic replacement for an oversized tool result.
 *
 * The op targets one oversized result, but the legal (balanced) replacement
 * span can cover the whole step when a step issues several tool calls. Pick the
 * largest tool message in that span — the oversized result the op selected.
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

/** Deterministic replacement for a repeated surface message. */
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

/**
 * Deterministic digest of a whole folded span.
 *
 * One line per message — role plus the head of its text — bounded by
 * `budgetChars`. Every message keeps a trace, so folding a range never silently
 * deletes an entire step the way a single largest-message truncation would. The
 * output depends only on the span, so a replayed session folds the same text.
 * @param input - the span handed to `summarize()`.
 * @param budgetChars - character budget for the digest.
 * @returns the replacement summary.
 */
function deterministicSpanSummary(input: SummarizeInput, budgetChars: number): SummaryResultLike {
  const lines: string[] = []
  let used = 0
  let elided = 0
  for (const message of input.messages) {
    const text = blocksText(message.content).replace(/\s+/gu, ' ').trim()
    if (text === '') continue
    const head = text.slice(0, 160)
    const line = `- [${message.role}] ${head}${text.length > 160 ? ` … (${text.length} chars)` : ''}`
    if (used + line.length + 1 > budgetChars) { elided += 1; continue }
    lines.push(line)
    used += line.length + 1
  }
  const header = `Compacted span: ${input.messages.length} messages replaced by a deterministic digest`
    + `${elided > 0 ? ` (${elided} further message(s) elided)` : ''}:`
  return { summary: [{ type: 'text', text: `${header}\n${lines.join('\n')}` }], provider: '', model: '' }
}

// Re-export for callers that only import the engine.
export { applyCompressPlan, initCompressPlanState }
