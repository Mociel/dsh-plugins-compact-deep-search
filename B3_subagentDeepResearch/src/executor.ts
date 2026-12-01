/**
 * 执行器角色：为提纲每个章节启动一个隔离的工作者，并在同一步内全部启动，扇出因此是流水线
 * 并行推进的唯一方式。每个工作者都是不携带父会话上下文的全新 `spawn` 子智能体，工具允许
 * 清单中只有联网工具，因此它无法与用户对话、无法委派、无法触碰文件系统，也看不到同级
 * 工作者发现了什么。
 *
 * 未返回任何引用的工作者会用针对具体缺口给出的指引重试一次；重试次数随摘要一并上报。
 *
 * @module @local/dsh-deep-research/executor
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ResearchLog } from './log.ts'
import { languageDirective, type OutputLanguage } from './language.ts'
import { runChild } from './subagents.ts'
import { NO_TOKENS, searchesOf, sumUsage, toolCallsOf } from './usage.ts'
import {
  DIGEST_SCHEMA,
  type Digest,
  type Subtopic,
  type TokenTotals,
  type WorkerOutcome,
} from './types.ts'

const WORKER_PERSONA_LINE = 'Role: research worker. You own one section of a larger report and research it alone.'

/** 扇出阶段需要的全部输入。 */
export interface FanoutOptions {
  /** 用户的研究请求，原文照传。 */
  readonly question: string
  /** 正文语言：追加到 prompt，避免英文指令导致英文输出。 */
  readonly language: OutputLanguage
  /** 已获接受的提纲章节，每章一个工作者。 */
  readonly subtopics: readonly Subtopic[]
  /** 工作者可执行的工具名，由 `tools/execute` 守卫强制。 */
  readonly allowedTools: readonly string[]
  /** 搜索调用使用的工具名，用于归属已记录的调用。 */
  readonly searchTool: string
  /** 固定的子智能体模型路由。 */
  readonly agentOptions?: { readonly provider: string; readonly model: string }
  /** 工具调用的取消信号。 */
  readonly signal?: AbortSignal
  /** 终端记录。 */
  readonly log: ResearchLog
  /** 每个章节的最大尝试次数（1 表示不重试）。 */
  readonly maxAttempts: number
  /** 同时运行的工作者上限。 */
  readonly maxConcurrent: number
  /** 可选的执行记录收集器：向其中追加每个工作者子会话的明细行。 */
  readonly execution?: string[]
}

/**
 * 构造一个工作者的任务提示词。
 * @param options - 携带原始请求的扇出选项。
 * @param subtopic - 该工作者负责的章节。
 * @param index - 章节的零基位置。
 * @param guidance - 上一次失败尝试留下的重试指引。
 * @returns 提示词文本。
 */
function workerPrompt(
  options: FanoutOptions,
  subtopic: Subtopic,
  index: number,
  guidance?: string,
): string {
  const lines = [
    WORKER_PERSONA_LINE,
    '',
    languageDirective(options.language),
    `Research request (for context only): ${options.question}`,
    '',
    `You own section ${index + 1} of ${options.subtopics.length}: "${subtopic.title}" (id ${subtopic.id}).`,
    `This section must establish: ${subtopic.focus}`,
    subtopic.keyQuestions.length === 0
      ? ''
      : `Questions this section must answer:\n${subtopic.keyQuestions.map(question => `- ${question}`).join('\n')}`,
    subtopic.searchSeeds.length === 0
      ? ''
      : `Starting queries suggested by the planner (vary the phrasing, do not only repeat these):\n`
        + subtopic.searchSeeds.map(seed => `- ${seed}`).join('\n'),
    '',
    'Method:',
    `- Your only usable tools are ${options.allowedTools.join(' and ') || 'none'}; the host rejects every other `
      + 'tool call before it runs, so do not try shell, file or delegation tools.',
    `- Run at least 3 distinct ${options.searchTool} searches with different angles before you conclude.`,
    '- Fetch and actually read the 2-4 most authoritative pages you find (primary sources, official docs, papers, '
      + 'reputable reporting) rather than relying on search snippets alone.',
    '- Prefer recent primary evidence; note the publication date when it matters.',
    '',
    'Output rules:',
    '- summary: at most 220 words, stating only what your sources say.',
    '- findings: 4-8 bullets, each one standalone claim followed by the citation number that supports it.',
    '- citations: every URL you actually fetched or actually read in a search result. Never construct, guess, or '
      + 'generalize a URL. The title is the page title; note says what the source contributes in one sentence.',
    '- searchQueries: every query you ran, verbatim, in the order you ran them.',
    '- gaps: what your sources did not settle, or an empty list if nothing is missing.',
  ]
  if (guidance !== undefined && guidance.length > 0) {
    lines.push('', `A previous attempt at this section was rejected: ${guidance}`)
    lines.push('Fix exactly that problem on this attempt.')
  }
  return lines.join('\n')
}

/**
 * 把工作者的载荷规范化为摘要。
 * @param raw - 子智能体的结构化输出。
 * @param subtopic - 被分配的章节。
 * @returns 摘要；没有可用证据时返回 undefined。
 */
function toDigest(raw: unknown, subtopic: Subtopic): Digest | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const summary = typeof record.summary === 'string' ? record.summary.trim() : ''
  if (summary.length === 0) return undefined
  const citations = Array.isArray(record.citations)
    ? record.citations.flatMap((entry) => {
      if (typeof entry !== 'object' || entry === null) return []
      const item = entry as Record<string, unknown>
      const url = typeof item.url === 'string' ? item.url.trim() : ''
      if (!/^https?:\/\//iu.test(url)) return []
      const title = typeof item.title === 'string' && item.title.trim().length > 0 ? item.title.trim() : url
      const note = typeof item.note === 'string' ? item.note.trim() : ''
      return [{ title, url, note }]
    })
    : []
  return {
    subtopicId: subtopic.id,
    title: subtopic.title,
    summary,
    findings: strings(record.findings),
    citations,
    searchQueries: strings(record.searchQueries),
    gaps: strings(record.gaps),
  }
}

/**
 * 只保留候选数组中的非空字符串。
 * @param value - 候选值。
 * @returns 去除首尾空白后的字符串。
 */
function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
}

/**
 * 运行一个章节的工作者；这次尝试没有产出可引用证据时重试。
 * @param ctx - 插件上下文。
 * @param parent - 发起调用的智能体。
 * @param options - 扇出选项。
 * @param subtopic - 章节。
 * @param index - 零基位置。
 * @returns 已结束的工作者结果（工作者级失败不会抛出）。
 */
async function runWorker(
  ctx: Context,
  parent: Agent,
  options: FanoutOptions,
  subtopic: Subtopic,
  index: number,
): Promise<WorkerOutcome> {
  const total = options.subtopics.length
  let tokens: TokenTotals = NO_TOKENS
  let guidance: string | undefined
  let lastError = 'worker returned no usable digest'
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    options.log.info(`worker ${index + 1}/${total} [${subtopic.id}] "${subtopic.title}": attempt ${attempt} dispatched`
      + ` (allowed: ${options.allowedTools.join(', ') || 'none'})`)
    const started = Date.now()
    const run = await runChild(ctx, parent, {
      label: `deep_research_worker_${subtopic.id}_${attempt}`,
      name: `dr-w-${subtopic.id}-${attempt}`,
      role: 'worker',
      allowed: options.allowedTools,
      prompt: workerPrompt(options, subtopic, index, guidance),
      outputSchema: DIGEST_SCHEMA,
      ...options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions },
    }, options.signal)
    const elapsedMs = Date.now() - started
    if (!run.ok) {
      lastError = run.error
      options.log.info(`worker ${index + 1}/${total} [${subtopic.id}]: failed after ${(elapsedMs / 1000).toFixed(1)}s: ${run.error}`)
      guidance = `the run failed (${run.error}). Retry the section, doing real searches and citing real URLs.`
      continue
    }
    tokens = sumUsage(run.session)
    const calls = toolCallsOf(run.session)
    const searches = searchesOf(calls)
    if (run.result.stopReason !== 'completed') {
      lastError = `worker stopped with "${run.result.stopReason}"`
      options.log.info(`worker ${index + 1}/${total} [${subtopic.id}]: stopped with "${run.result.stopReason}"`)
      guidance = 'the previous attempt stopped before finishing. Complete the section this time.'
      continue
    }
    const digest = toDigest(run.result.structured, subtopic)
    if (digest === undefined) {
      lastError = 'worker returned no parsable digest'
      options.log.info(`worker ${index + 1}/${total} [${subtopic.id}]: no parsable digest after ${(elapsedMs / 1000).toFixed(1)}s`)
      guidance = 'the previous attempt returned no parsable digest. Fill every required field.'
      continue
    }
    const evidence = digest.citations.length
    options.log.info(`worker ${index + 1}/${total} [${subtopic.id}] done in ${(elapsedMs / 1000).toFixed(1)}s`
      + ` | searches=${searches.length} | citations=${evidence} | tokens=${tokens.input + tokens.output}`)
    for (const [order, query] of searches.entries()) {
      options.log.info(`    ${options.searchTool}#${order + 1} "${query}"`)
    }
    const model = options.agentOptions?.model ?? 'profile default'
    options.execution?.push(
      `child session id: ${run.session?.id === undefined ? 'n/a' : String(run.session.id)}, id: ${subtopic.id}, `
      + `model: ${model}, allowed tools: ${options.allowedTools.join(', ') || 'none'}`,
    )
    if (searches.length > 0) {
      options.execution?.push(`  queries: ${searches.map(query => `"${query}"`).join('; ')}`)
    }
    if (evidence === 0) {
      lastError = 'worker returned no citations'
      options.log.info(`worker ${index + 1}/${total} [${subtopic.id}]: no citations; treating the attempt as unusable`)
      guidance = 'the previous attempt returned zero citations. Search the web, read pages, and cite the URLs you '
        + 'actually opened; do not answer from memory.'
      continue
    }
    return { subtopic, digest, elapsedMs, tokens, toolCalls: calls, searches, attempts: attempt }
  }
  return {
    subtopic,
    error: lastError,
    elapsedMs: 0,
    tokens,
    toolCalls: [],
    searches: [],
    attempts: options.maxAttempts,
  }
}

/**
 * 在并发上限内启动每个章节的工作者。
 * @param ctx - 插件上下文。
 * @param parent - 发起调用的智能体。
 * @param options - 扇出选项。
 * @returns 按提纲顺序排列的结果。
 */
export async function runFanout(
  ctx: Context,
  parent: Agent,
  options: FanoutOptions,
): Promise<WorkerOutcome[]> {
  const outcomes: WorkerOutcome[] = new Array(options.subtopics.length)
  let next = 0
  const limit = Math.max(1, Math.min(options.maxConcurrent, options.subtopics.length))
  options.log.info(`fanout: launching ${options.subtopics.length} isolated workers, up to ${limit} at a time`)

  /**
   * 领取下一个未启动的章节并运行它。
   * @returns 无返回值；结果写入共享数组。
   */
  const drain = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      const subtopic = options.subtopics[index]
      if (subtopic === undefined) return
      outcomes[index] = await runWorker(ctx, parent, options, subtopic, index)
    }
  }

  await Promise.all(Array.from({ length: limit }, async () => drain()))
  return outcomes
}
