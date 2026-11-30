/**
 * 审查器角色：聚合与交付之间的自省关口。它接收草稿、固定来源表以及撰写器看过的同一批摘要，
 * 自身没有任何工具，因此其判断是对同一批证据的阅读，而不是重新搜索。审查不通过时，会把
 * 具体问题退回撰写器整体重写。
 *
 * @module @local/dsh-deep-research/reviewer
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ResearchLog } from './log.ts'
import { runChild } from './subagents.ts'
import { sumUsage } from './usage.ts'
import type { CitationEntry } from './writer.ts'
import { VERDICT_SCHEMA, type Digest, type TokenTotals, type Verdict } from './types.ts'

/** 审查阶段需要的全部输入。 */
export interface ReviewOptions {
  /** 用户的研究请求，原文照传。 */
  readonly question: string
  /** 草稿报告。 */
  readonly markdown: string
  /** 报告可以引用的、带编号的固定来源。 */
  readonly table: readonly CitationEntry[]
  /** 撰写报告所依据的摘要。 */
  readonly digests: readonly Digest[]
  /** 审查轮次，用于保持子智能体名唯一。 */
  readonly round: number
  /** 固定的子智能体模型路由。 */
  readonly agentOptions?: { readonly provider: string; readonly model: string }
  /** 工具调用的取消信号。 */
  readonly signal?: AbortSignal
  /** 终端记录。 */
  readonly log: ResearchLog
}

/** 审查阶段的结果。 */
export interface ReviewOutcome {
  /** 解析出的判定。 */
  readonly verdict: Verdict
  /** 审查调用的墙钟耗时。 */
  readonly elapsedMs: number
  /** 审查调用的 token。 */
  readonly tokens: TokenTotals
}

/**
 * 构造审查器提示词。
 * @param options - 审查选项。
 * @returns 提示词文本。
 */
function reviewerPrompt(options: ReviewOptions): string {
  const sources = options.table.map(entry => `[${entry.index}] ${entry.title} —${entry.url}`).join('\n')
  const digests = options.digests
    .map(digest => `### ${digest.subtopicId}: ${digest.title}\n${digest.summary}\n`
      + digest.findings.map(finding => `- ${finding}`).join('\n'))
    .join('\n\n')
  return [
    'Role: reviewer. Fact-check the draft below before it is delivered to the user. You have no usable tools: any tool call is rejected by the host.',
    '',
    `Research request: ${options.question}`,
    '',
    'You are reviewing the report below before delivery. Check, in this order:',
    '1. Citation coverage: does every paragraph that asserts a fact carry at least one [n] marker?',
    '2. Citation validity: does every [n] refer to a number in the source list?',
    '3. Provenance: does the report introduce any URL, source, statistic, date, or named finding that is not in '
      + 'the numbered sources or the digests? Those are fabrications.',
    '4. Support: is each claim actually supported by the digest it cites, without exaggerating scope, certainty, '
      + 'or causality?',
    '5. Honesty about gaps: where the digests report gaps, does the report acknowledge them instead of inventing '
      + 'an answer?',
    '6. Conflicts between sections reported rather than silently resolved.',
    '',
    'Set passed to false if any blocking problem exists: a fabricated source or fact, a marker with no source, a '
      + 'factual paragraph with no citation, or a claim the digests do not support. Do not fail on style, tone, '
      + 'formatting, length, or wording preferences. Be specific: each issue names the section and the exact '
      + 'problem so the writer can fix it.',
    '',
    'Report every finding in "issues", one short sentence each (at most 6 items, at most 25 words per item), '
      + 'starting with a tag: [citation] for a missing or dangling marker, [fabrication] for an invented source or '
      + 'fact, [support] for a claim the digests do not back, [gap] for an invented answer to an open question, '
      + '[conflict] for an unresolved contradiction between sections. Do not use double quotes inside an item.',
    '',
    'Numbered sources:',
    sources.length === 0 ? '(none)' : sources,
    '',
    'Digests the report was written from:',
    digests.length === 0 ? '(none)' : digests,
    '',
    'Report under review:',
    options.markdown,
  ].join('\n')
}

/**
 * 规范化审查器载荷。
 * @param raw - 子智能体的结构化输出。
 * @returns 判定。
 */
function toVerdict(raw: unknown): Verdict {
  if (typeof raw !== 'object' || raw === null) {
    return { passed: false, issues: ['reviewer returned no verdict'], unsupportedClaims: [], missingCitations: [] }
  }
  const record = raw as Record<string, unknown>
  return {
    passed: record.passed === true,
    issues: strings(record.issues),
    unsupportedClaims: strings(record.unsupportedClaims),
    missingCitations: strings(record.missingCitations),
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
 * 运行一次审查。
 * @param ctx - 插件上下文。
 * @param parent - 发起调用的智能体。
 * @param options - 审查选项。
 * @returns 判定及其开销。
 */
export async function reviewDraft(
  ctx: Context,
  parent: Agent,
  options: ReviewOptions,
): Promise<ReviewOutcome> {
  options.log.info('reviewer: checking report for unsupported claims and citation gaps')
  const started = Date.now()
  const run = await runChild(ctx, parent, {
    label: `deep_research_reviewer_${options.round}`,
    name: `dr-rev-${options.round}`,
    role: 'reviewer',
    allowed: [],
    prompt: reviewerPrompt(options),
    outputSchema: VERDICT_SCHEMA,
    ...options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions },
  }, options.signal)
  const elapsedMs = Date.now() - started
  if (!run.ok) throw new Error(`reviewer failed: ${run.error}`)
  if (run.result.stopReason !== 'completed' || run.result.structured === undefined) {
    throw new Error(`reviewer stopped with "${run.result.stopReason}" and produced no verdict`)
  }
  const verdict = toVerdict(run.result.structured)
  const tokens = sumUsage(run.session)
  options.log.info(`reviewer: ${verdict.passed ? 'passed' : 'rejected'} in ${(elapsedMs / 1000).toFixed(1)}s `
    + `| issues=${verdict.issues.length} | unsupported=${verdict.unsupportedClaims.length} `
    + `| missing=${verdict.missingCitations.length} | tokens=${tokens.input + tokens.output}`)
  for (const issue of verdict.issues) options.log.info(`    issue: ${issue}`)
  for (const claim of verdict.unsupportedClaims) options.log.info(`    unsupported: ${claim}`)
  for (const marker of verdict.missingCitations) options.log.info(`    missing citation: ${marker}`)
  return { verdict, elapsedMs, tokens }
}
