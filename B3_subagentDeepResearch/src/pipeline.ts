/**
 * 流水线：规划 ->（人工审批）-> 强制并行扇出 -> 聚合 ->（审查/重写）-> 度量。除人工关口与
 * 最终渲染外，一切都在同一次工具调用内完成，因此调用方智能体无法跳过阶段、把工作串行化，
 * 也无法让工作者的原始输出泄漏进聚合环节。
 *
 * @module @local/dsh-deep-research/pipeline
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { validateCitations } from './citations.ts'
import { runFanout } from './executor.ts'
import { setDenialSink } from './isolation.ts'
import { resolveOutputLanguage } from './language.ts'
import type { ResearchLog } from './log.ts'
import { planOutline } from './planner.ts'
import { reviewDraft } from './reviewer.ts'
import { messageOf } from './subagents.ts'
import { addTokens, NO_TOKENS } from './usage.ts'
import { buildCitationTable, countWords, writeDraft, type WriteOptions, type WriteOutcome } from './writer.ts'
import type {
  CitationReport,
  Outline,
  PipelineMetrics,
  TokenTotals,
  Verdict,
  WorkerOutcome,
} from './types.ts'

/** 用户问题通道返回的一条答案。 */
interface AskAnswer {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** 本流水线用到的用户问题服务的最小子集。 */
interface InteractionService {
  ask(input: {
    readonly questions: readonly Record<string, unknown>[]
    readonly agent: Agent
    readonly signal?: AbortSignal
  }): Promise<{ readonly answers: readonly AskAnswer[] }>
}

/** 完全解析后的流水线设置（配置默认值已应用）。 */
export interface PipelineSettings {
  /** 各角色的可选固定路由。 */
  readonly routes: {
    readonly planner?: { readonly provider: string; readonly model: string }
    readonly worker?: { readonly provider: string; readonly model: string }
    readonly writer?: { readonly provider: string; readonly model: string }
    readonly reviewer?: { readonly provider: string; readonly model: string }
  }
  /** 工作者子智能体可执行的工具；由 `tools/execute` 守卫强制。 */
  readonly workerAllowedTools: readonly string[]
  /** 日志中用于归属搜索调用的工具名。 */
  readonly searchTool: string
  /** 章节数下限。 */
  readonly minSubtopics: number
  /** 章节数上限。 */
  readonly maxSubtopics: number
  /** 工作者并发上限。 */
  readonly maxConcurrent: number
  /** 每个工作者章节的尝试次数。 */
  readonly maxWorkerRetries: number
  /** 扇出前是否运行人工关口。 */
  readonly requirePlanApproval: boolean
  /** 提纲被拒后最多可重新规划多少次。 */
  readonly maxPlanRevisions: number
  /** 是否运行审查器关口。 */
  readonly enableReview: boolean
  /** 报告带着警告交付之前允许的审查轮数。 */
  readonly maxReviewRounds: number
  /** 是否对参考 URL 做网络探测。 */
  readonly verifyCitations: boolean
  /** 单次探测超时。 */
  readonly citationTimeoutMs: number
  /** 目标报告长度。 */
  readonly reportTargetWords: number
  /** 正文语言：`auto` 跟随提问，`zh` / `en` 强制指定。 */
  readonly reportLanguage: string
}

/** 单次流水线调用需要的全部输入。 */
export interface PipelineRequest {
  /** 用户的研究请求，原文照传。 */
  readonly question: string
  /** 解析后的设置。 */
  readonly settings: PipelineSettings
  /** 终端记录。 */
  readonly log: ResearchLog
  /** 可选：同时把报告写入该路径。 */
  readonly saveTo?: string
}

/** 交付的流水线输出。 */
export interface PipelineResult {
  /** 最终 Markdown 报告。 */
  readonly report: string
  /** 已获接受的提纲。 */
  readonly outline: Outline
  /** 按提纲顺序排列的各工作者结果。 */
  readonly workers: readonly WorkerOutcome[]
  /** 引用校验结果。 */
  readonly citations: CitationReport
  /** 各阶段度量。 */
  readonly metrics: PipelineMetrics
  /** 末次审查判定（运行过审查时）。 */
  readonly review?: Verdict
  /** 报告词数。 */
  readonly words: number
  /** 用户拒绝提纲并触发重新规划的次数。 */
  readonly outlineRevisions: number
  /** 额外写入报告的位置（当有要求时）。 */
  readonly savedPath?: string
  /** 本次运行收集到的记录。 */
  readonly trace: readonly string[]
}

const APPROVE_LABEL = 'Approve outline'
const REVISE_LABEL = 'Revise outline'
const REVIEW_ID = 'deep-research-outline'

/**
 * 为人工关口与终端渲染提纲。
 * @param outline - 已获接受的提纲。
 * @param question - 原始请求。
 * @returns Markdown 文本。
 */
export function renderOutline(outline: Outline, question: string): string {
  const sections = outline.subtopics.map((subtopic, index) => [
    `${index + 1}. **${subtopic.title}**`,
    `   - Focus: ${subtopic.focus}`,
    ...subtopic.keyQuestions.map(question => `   - Answers: ${question}`),
    ...subtopic.searchSeeds.length === 0 ? [] : [`   - Starts from: ${subtopic.searchSeeds.join(' · ')}`],
  ].join('\n'))
  return [
    `**Research request:** ${question}`,
    `**Thesis:** ${outline.thesis}`,
    '',
    `**${outline.subtopics.length} parallel researchers will be dispatched**, one per section:`,
    '',
    sections.join('\n\n'),
  ].join('\n')
}

/**
 * 通过结构化检查读取用户问题服务。
 * @param ctx - 插件上下文。
 * @returns 该服务；部署没有提问通道时为 undefined。
 */
function interactionOf(ctx: Context): InteractionService | undefined {
  const service: unknown = ctx.get('userQuestions')
  if (typeof service !== 'object' || service === null) return undefined
  const ask = (service as { ask?: unknown }).ask
  return typeof ask === 'function' ? service as InteractionService : undefined
}

/**
 * 判断提问通道的失败是否意味着用户关闭了提示框。
 *
 * 采用结构化检查：错误以带码值的形式跨越服务边界，而在此处导入该服务模块会让流水线在
 * 没有该服务的宿主中无法加载。
 * @param error - 被抛出的值。
 * @returns 用户关闭提示框时为 true。
 */
function isAskCancelled(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === 'ASK_CANCELLED'
}

/**
 * 对规划器提纲运行人工关口。
 * @param ctx - 插件上下文。
 * @param agent - 发起调用的智能体，拥有该问题。
 * @param outline - 待审提纲。
 * @param request - 流水线请求（用于日志与修订意见）。
 * @param signal - 工具调用的取消信号。
 * @returns 用户批准时为 `approved: true`；否则返回修订意见。
 */
async function requestApproval(
  ctx: Context,
  agent: Agent,
  outline: Outline,
  request: PipelineRequest,
  revision: number,
  signal?: AbortSignal,
): Promise<{ approved: true } | { approved: false; feedback: string }> {
  const interaction = interactionOf(ctx)
  if (interaction === undefined) {
    request.log.info('approval: no user-questions channel in this deployment; continuing without the outline gate')
    return { approved: true }
  }
  request.log.info(`approval: waiting for the user to approve ${outline.subtopics.length} outline sections`
    + `${revision === 0 ? '' : ` (revised outline #${revision})`}`)
  let answer: { readonly answers: readonly AskAnswer[] }
  try {
    // 不使用 `intent: plan-review`：该 intent 会渲染只有按钮的专用计划面板。通用问题
    // 输入器才提供自由文本答案，而那段文本正是重新规划的依据。
    answer = await interaction.ask({
      questions: [{
        id: REVIEW_ID,
        header: 'Research outline',
        question: revision === 0
          ? 'Approve this outline, or pick "Revise" and type what should change.'
          : `Approve revision ${revision}, or pick "Revise" and type what should still change.`,
        detail: renderOutline(outline, request.question),
        options: [
          { label: APPROVE_LABEL, description: `Dispatch ${outline.subtopics.length} isolated researchers in parallel.` },
          { label: REVISE_LABEL, description: 'Type the changes in the answer box; the outline is re-planned before any research runs.' },
        ],
      }],
      agent,
      signal,
    })
  } catch (error) {
    if (isAskCancelled(error)) {
      throw new Error('The user dismissed the outline review to say something instead; stop here and wait for their message.')
    }
    throw error
  }
  const item = answer.answers.find(entry => entry.id === REVIEW_ID)
  const choseApprove = item !== undefined && item.selected.includes(APPROVE_LABEL)
  const note = item?.custom?.trim() ?? ''
  if (choseApprove) {
    request.log.info(`approval: outline approved, fan-out is now unblocked`
      + `${note.length === 0 ? '' : ` (user note: ${note})`}`)
    return { approved: true }
  }
  request.log.info(`approval: outline rejected${note.length === 0 ? ' without feedback text' : ` with feedback: ${note}`}`)
  return { approved: false, feedback: note }
}

/**
 * 在报告末尾追加“执行记录”段：phase tag 行 + 每工作者子会话明细。
 * @param markdown - 已重建 References 的报告。
 * @param notes - 本次运行收集的执行记录行。
 * @returns 带附录的报告。
 */
function appendExecutionRecord(markdown: string, notes: readonly string[]): string {
  if (notes.length === 0) return markdown
  return `${markdown.trimEnd()}\n\n## 执行记录 (execution record)\n\n\`\`\`text\n${notes.join('\n')}\n\`\`\`\n`
}

/**
 * 有保存路径时把报告写入磁盘。
 * @param report - Markdown 报告。
 * @param path - 目标文件。
 * @returns 已写入的路径。
 */
function saveReport(report: string, path: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, report, 'utf8')
  return path
}

/**
 * 运行一次撰写，把失败转换为 `undefined`。
 * @param ctx - 插件上下文。
 * @param agent - 发起调用的智能体。
 * @param options - 撰写选项。
 * @returns 草稿；撰写失败时为 undefined。
 */
async function tryWrite(
  ctx: Context,
  agent: Agent,
  options: WriteOptions,
): Promise<WriteOutcome | undefined> {
  try {
    return await writeDraft(ctx, agent, options)
  } catch (error) {
    options.log.info(`writer: round ${options.round} failed: ${messageOf(error)}`)
    return undefined
  }
}

/**
 * 产出初稿；失败时用新的子智能体名重试一次。
 * @param ctx - 插件上下文。
 * @param agent - 发起调用的智能体。
 * @param options - 撰写选项。
 * @returns 已获接受的草稿。
 */
async function writeWithRetry(
  ctx: Context,
  agent: Agent,
  options: WriteOptions,
): Promise<WriteOutcome> {
  const first = await tryWrite(ctx, agent, options)
  if (first !== undefined) return first
  options.log.info('writer: retrying the draft once with a fresh child')
  // `round` 不同也意味着子智能体名不同，因此被拒的激活（例如该名字已在本会话用过）不会重现。
  const second = await tryWrite(ctx, agent, { ...options, round: 11 })
  if (second !== undefined) return second
  throw new Error('writer could not produce a draft after two attempts; the transcript records both child errors')
}

/**
 * 为一个研究请求运行整条流水线。
 * @param ctx - 插件上下文。
 * @param agent - 发起调用的智能体。
 * @param request - 问题、设置、记录与可选保存路径。
 * @param signal - 工具调用的取消信号。
 * @returns 交付的报告及其度量。
 */
export async function runPipeline(
  ctx: Context,
  agent: Agent,
  request: PipelineRequest,
  signal?: AbortSignal,
): Promise<PipelineResult> {
  const { settings, log } = request
  // One language for every prose-producing role. The role prompts are English,
  // so without this directive a Chinese request yields an English report.
  const language = resolveOutputLanguage(settings.reportLanguage, request.question)
  const startedAt = Date.now()

  // 终端只对阶段边界打 tag（`[B3][phase=...] start/end`）；报告正文复用同样的行
  // 组成“执行记录”附录，工作者的子会话明细也追加进去。
  const executionNotes: string[] = []
  const phaseLine = (name: string, kind: 'start' | 'end', detail: string): string => {
    const line = `[B3][phase=${name}] ${kind}${detail.length === 0 ? '' : ` ${detail}`}`
    executionNotes.push(line)
    return line
  }
  const phaseStart = (name: string, detail = ''): void => log.info(phaseLine(name, 'start', detail))
  const phaseEnd = (name: string, detail = ''): void => log.info(phaseLine(name, 'end', detail))

  // 隔离守卫产生的拒绝行应进入本次运行的记录。
  setDenialSink(line => log.info(line))

  phaseStart('pipeline', `question="${request.question}"`)
  log.info(`pipeline: settings — sections ${settings.minSubtopics}-${settings.maxSubtopics}, `
    + `worker tools [${settings.workerAllowedTools.join(', ') || 'none'}], `
    + `concurrency ${settings.maxConcurrent}, `
    + `attempts ${settings.maxWorkerRetries}, approval ${settings.requirePlanApproval}, `
    + `review ${settings.enableReview ? `up to ${settings.maxReviewRounds}` : 'off'}`)

  phaseStart('plan')
  let plannerRun = await planOutline(ctx, agent, {
    question: request.question,
    language,
    minSections: settings.minSubtopics,
    maxSections: settings.maxSubtopics,
    ...settings.routes.planner === undefined ? {} : { agentOptions: settings.routes.planner },
    signal,
    log,
  })
  phaseEnd('plan', `in ${(plannerRun.elapsedMs / 1000).toFixed(1)}s sections=${plannerRun.outline.subtopics.length}`)
  let outline = plannerRun.outline
  let plannerMs = plannerRun.elapsedMs
  let plannerTokens = plannerRun.tokens

  let outlineRevisions = 0
  if (settings.requirePlanApproval) {
    phaseStart('approval')
    let revisions = 0
    let emptyRevisions = 0
    for (;;) {
      const decision = await requestApproval(ctx, agent, outline, request, revisions, signal)
      if (decision.approved) break
      if (decision.feedback.length === 0) {
        // 提纲被拒却没有任何文字反馈，几乎总是误点了“Revise”；再问一次，而不是终止调用。
        emptyRevisions += 1
        if (emptyRevisions >= 3) {
          throw new Error('The outline was rejected three times without any feedback text; ask the user what should '
            + 'change, then call deep_research again.')
        }
        log.info('approval: revise chosen without feedback text; showing the outline again')
        continue
      }
      emptyRevisions = 0
      if (revisions >= settings.maxPlanRevisions) {
        throw new Error(`The outline was rejected ${revisions + 1} time(s) without approval; ask the user what they `
          + 'want and call deep_research with a sharper request.')
      }
      revisions += 1
      log.info(`pipeline: re-planning (revision ${revisions}/${settings.maxPlanRevisions})`)
      phaseStart('plan', `revision=${revisions}`)
      plannerRun = await planOutline(ctx, agent, {
        question: request.question,
        language,
        minSections: settings.minSubtopics,
        maxSections: settings.maxSubtopics,
        feedback: decision.feedback,
        ...settings.routes.planner === undefined ? {} : { agentOptions: settings.routes.planner },
        signal,
        log,
      })
      phaseEnd('plan', `in ${(plannerRun.elapsedMs / 1000).toFixed(1)}s sections=${plannerRun.outline.subtopics.length} (revision)`)
      outline = plannerRun.outline
      plannerMs += plannerRun.elapsedMs
      plannerTokens = addTokens(plannerTokens, plannerRun.tokens)
    }
    outlineRevisions = revisions
    phaseEnd('approval', `revisions=${outlineRevisions} approved`)
  }

  const fanoutStarted = Date.now()
  phaseStart('fanout', `workers=${outline.subtopics.length} concurrency=${Math.min(settings.maxConcurrent, outline.subtopics.length)}`
    + ` model=${settings.routes.worker?.model ?? 'profile default'} tools=[${settings.workerAllowedTools.join(', ') || 'none'}]`)
  const workers = await runFanout(ctx, agent, {
    question: request.question,
    language,
    subtopics: outline.subtopics,
    allowedTools: settings.workerAllowedTools,
    searchTool: settings.searchTool,
    maxAttempts: Math.max(1, settings.maxWorkerRetries),
    maxConcurrent: settings.maxConcurrent,
    ...settings.routes.worker === undefined ? {} : { agentOptions: settings.routes.worker },
    execution: executionNotes,
    signal,
    log,
  })
  const fanoutMs = Date.now() - fanoutStarted
  const digests = workers.flatMap(worker => worker.digest === undefined ? [] : [worker.digest])
  const failedWorkers = workers.filter(worker => worker.digest === undefined)
  phaseEnd('fanout', `in ${(fanoutMs / 1000).toFixed(1)}s usable=${digests.length}/${workers.length}`
    + `${failedWorkers.length === 0 ? '' : ` failed=${failedWorkers.map(worker => worker.subtopic.id).join(', ')}`}`)
  if (digests.length === 0) {
    throw new Error('every research worker failed to produce citable evidence; no report was written. '
      + 'Check the transcript for the per-worker errors, then retry or answer directly.')
  }

  const table = buildCitationTable(digests)
  phaseStart('aggregate', `digests=${digests.length} sources=${table.length}`)
  phaseEnd('aggregate', 'citation table fixed (writer receives digests and citation metadata only, never raw tool output)')

  phaseStart('write', `round=1 target=${settings.reportTargetWords} words`)
  let writeRun = await writeWithRetry(ctx, agent, {
    question: request.question,
    language,
    outline,
    digests,
    table,
    round: 1,
    targetWords: settings.reportTargetWords,
    ...settings.routes.writer === undefined ? {} : { agentOptions: settings.routes.writer },
    signal,
    log,
  })
  let writerMs = writeRun.elapsedMs
  let writerTokens = writeRun.tokens
  phaseEnd('write', `in ${(writerMs / 1000).toFixed(1)}s words=${countWords(writeRun.markdown)} tokens=${writerTokens.input + writerTokens.output}`)

  let review: Verdict | undefined
  let reviewMs = 0
  let reviewTokens: TokenTotals = NO_TOKENS
  let reviewRounds = 0
  if (settings.enableReview) {
    phaseStart('review', `max-rounds=${settings.maxReviewRounds}`)
    for (let round = 1; round <= settings.maxReviewRounds; round += 1) {
      reviewRounds = round
      let outcome
      try {
        outcome = await reviewDraft(ctx, agent, {
          question: request.question,
          markdown: writeRun.markdown,
          table,
          digests,
          round,
          ...settings.routes.reviewer === undefined ? {} : { agentOptions: settings.routes.reviewer },
          signal,
          log,
        })
      } catch (error) {
        // 审查器是质量关口，而不是交付物本身：审查失败不得丢弃一份已完成且通过引用校验的报告。
        const reason = messageOf(error)
        log.info(`reviewer: round ${round} failed (${reason}); delivering the report without a verdict`)
        review = { passed: false, issues: [`reviewer failed: ${reason}`], unsupportedClaims: [], missingCitations: [] }
        break
      }
      reviewMs += outcome.elapsedMs
      reviewTokens = addTokens(reviewTokens, outcome.tokens)
      review = outcome.verdict
      if (outcome.verdict.passed) break
      const findings = [...outcome.verdict.issues, ...outcome.verdict.unsupportedClaims, ...outcome.verdict.missingCitations]
      if (round >= settings.maxReviewRounds) {
        log.info(`reviewer: still failing after ${round} round(s); delivering the report with its findings attached`)
        break
      }
      phaseStart('write', `rewrite round=${round + 1}`)
      const rewritten = await tryWrite(ctx, agent, {
        question: request.question,
        language,
        outline,
        digests,
        table,
        round: round + 1,
        targetWords: settings.reportTargetWords,
        issues: findings,
        previous: writeRun.markdown,
        ...settings.routes.writer === undefined ? {} : { agentOptions: settings.routes.writer },
        signal,
        log,
      })
      if (rewritten === undefined) {
        phaseEnd('write', 'rewrite failed')
        break
      }
      writeRun = rewritten
      writerMs += rewritten.elapsedMs
      writerTokens = addTokens(writerTokens, rewritten.tokens)
      phaseEnd('write', `rewrite in ${(rewritten.elapsedMs / 1000).toFixed(1)}s words=${countWords(rewritten.markdown)}`)
    }
    phaseEnd('review', `rounds=${reviewRounds} passed=${review?.passed ?? false}`)
  }

  phaseStart('citations', `verifyReachable=${String(settings.verifyCitations)}`)
  const citations = await validateCitations(writeRun.markdown, digests, {
    verifyReachable: settings.verifyCitations,
    timeoutMs: settings.citationTimeoutMs,
    signal,
  })
  log.info(`citations: total=${citations.total} unique=${citations.unique} provenanced=${citations.provenanced}`
    + ` reachable=${settings.verifyCitations ? citations.reachable : 'not probed'} inlineMarkers=${citations.inlineMarkers}`)
  if (citations.unknown.length > 0) {
    log.info(`citations: ${citations.unknown.length} URL(s) not returned by any worker: ${citations.unknown.join(', ')}`)
  }
  if (citations.unreachable.length > 0) {
    log.info(`citations: ${citations.unreachable.length} URL(s) failed the reachability probe: ${citations.unreachable.join(', ')}`)
  }
  phaseEnd('citations', `unique=${citations.unique} provenanced=${citations.provenanced}`)

  const workerTokens = workers.reduce<TokenTotals>(
    (sum, worker) => addTokens(sum, worker.tokens),
    NO_TOKENS,
  )
  const totalTokens = addTokens(addTokens(addTokens(plannerTokens, workerTokens), writerTokens), reviewTokens)
  const metrics: PipelineMetrics = {
    plannerMs,
    fanoutMs,
    writerMs,
    reviewMs,
    totalMs: Date.now() - startedAt,
    plannerTokens,
    workerTokens,
    writerTokens,
    reviewerTokens: reviewTokens,
    totalTokens,
    reviewRounds,
    reviewPassed: review?.passed ?? false,
  }
  phaseEnd('pipeline', `in ${(metrics.totalMs / 1000).toFixed(1)}s — words=${countWords(writeRun.markdown)}`
    + ` tokens=${totalTokens.input + totalTokens.output} citations=${citations.unique}`)
  const report = appendExecutionRecord(writeRun.markdown, executionNotes)
  const savedPath = request.saveTo === undefined ? undefined : saveReport(report, request.saveTo)
  if (savedPath !== undefined) log.info(`pipeline: report also written to ${savedPath}`)

  return {
    report,
    outline,
    workers,
    citations,
    metrics,
    ...review === undefined ? {} : { review },
    words: countWords(report),
    outlineRevisions,
    ...savedPath === undefined ? {} : { savedPath },
    trace: log.trace,
  }
}
