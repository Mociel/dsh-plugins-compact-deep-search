/**
 * 规划器角色：把用户请求转成 3-5 个章节的提纲。它以空工具允许清单作为独立子智能体运行，
 * 因此只能针对请求做推理——无法预先搜索、把证据偷运进提纲，研究只发生在扇出阶段。
 *
 * @module @local/dsh-deep-research/planner
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ResearchLog } from './log.ts'
import { languageDirective, type OutputLanguage } from './language.ts'
import { runChild } from './subagents.ts'
import { sumUsage, finalAssistantText } from './usage.ts'
import { OUTLINE_SCHEMA, type Outline, type Subtopic, type TokenTotals } from './types.ts'

/** 各角色提示词共享的选项。 */
export interface PlannerOptions {
  /** 用户的研究请求，原文照传。 */
  readonly question: string
  /** 正文语言：追加到 prompt，避免英文指令导致英文输出。 */
  readonly language: OutputLanguage
  /** 章节数下限。 */
  readonly minSections: number
  /** 章节数上限。 */
  readonly maxSections: number
  /** 重新规划时来自人工计划审批的修订意见。 */
  readonly feedback?: string
  /** 固定的子智能体模型路由。 */
  readonly agentOptions?: { readonly provider: string; readonly model: string }
  /** 工具调用的取消信号。 */
  readonly signal?: AbortSignal
  /** 终端记录。 */
  readonly log: ResearchLog
}

/** 规划阶段的结果。 */
export interface PlannerOutcome {
  /** 已获接受的提纲。 */
  readonly outline: Outline
  /** 成功那一次尝试的墙钟耗时。 */
  readonly elapsedMs: number
  /** 成功那一次尝试的 token。 */
  readonly tokens: TokenTotals
}

/**
 * 构造规划器提示词。
 * @param options - 请求边界与可选的修订意见。
 * @param desired - 本次尝试要求的章节数。
 * @param correction - 尝试被拒后追加的纠正说明。
 * @returns 提示词文本。
 */
function plannerPrompt(options: PlannerOptions, desired: number, correction?: string): string {
  const lines = [
    'Role: planner. Decompose the request below into a research outline; you will not answer it yourself. You have no usable tools: any tool call is rejected by the host.',
    '',
    `Research request: ${options.question}`,
    '',
    `Produce a research outline of exactly ${desired} sections (allowed range ${options.minSections}-${options.maxSections}).`,
    languageDirective(options.language),
    '',
    'Rules:',
    `- Section ids are "s1" through "s${desired}", in report order.`,
    '- Titles are short noun phrases naming what the section establishes, not questions.',
    '- Sections must not overlap; together they must answer the request end to end, in a logical reading order.',
    '- "focus" states in one or two sentences what this section must establish and why it belongs here.',
    '- "keyQuestions" holds 2-4 concrete, answerable questions for the researcher who owns the section.',
    '- "searchSeeds" holds 2-3 short, literal web search queries that would start that research.',
    '- "thesis" states the single thing the finished report must let the reader conclude.',
    '- Assume this request needs current external evidence: plan sections that require searching, not sections '
      + 'that only summarize what you already know.',
  ]
  if (options.feedback !== undefined && options.feedback.length > 0) {
    lines.push('', `The user rejected your previous outline. Their feedback: ${options.feedback}`)
  }
  if (correction !== undefined) lines.push('', correction)
  return lines.join('\n')
}

/**
 * 校验并规范化规划器载荷。
 * @param raw - 子智能体的结构化输出。
 * @param maxSections - 硬性上限。
 * @returns 规范化后的提纲；载荷不可用时为 undefined。
 */
function toOutline(raw: unknown, maxSections: number): Outline | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const thesis = typeof record.thesis === 'string' ? record.thesis.trim() : ''
  const rows = Array.isArray(record.subtopics) ? record.subtopics : []
  const subtopics: Subtopic[] = []
  for (const [index, row] of rows.entries()) {
    if (typeof row !== 'object' || row === null) continue
    const item = row as Record<string, unknown>
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    const focus = typeof item.focus === 'string' ? item.focus.trim() : ''
    if (title.length === 0 || focus.length === 0) continue
    subtopics.push({
      id: `s${index + 1}`,
      title,
      focus,
      keyQuestions: strings(item.keyQuestions),
      searchSeeds: strings(item.searchSeeds),
    })
  }
  if (subtopics.length === 0 || thesis.length === 0) return undefined
  return { thesis, subtopics: subtopics.slice(0, maxSections) }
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
 * 运行规划器；返回的章节数不足时重试一次。
 * @param ctx - 插件上下文。
 * @param parent - 发起调用的智能体。
 * @param options - 请求边界与记录器。
 * @returns 已获接受的提纲及其开销。
 */
export async function planOutline(
  ctx: Context,
  parent: Agent,
  options: PlannerOptions,
): Promise<PlannerOutcome> {
  const desired = Math.min(options.maxSections, Math.max(options.minSections, 4))
  let correction: string | undefined
  let lastError = 'planner returned no usable outline'
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    options.log.info(`planner: attempt ${attempt}, asking for ${desired} sections`)
    const started = Date.now()
    const run = await runChild(ctx, parent, {
      label: `deep_research_planner_${attempt}`,
      name: `dr-planner-${attempt}`,
      role: 'planner',
      allowed: [],
      prompt: plannerPrompt(options, desired, correction),
      outputSchema: OUTLINE_SCHEMA,
      ...options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions },
    }, options.signal)
    const elapsedMs = Date.now() - started
    if (!run.ok) {
      lastError = run.error
      options.log.info(`planner: attempt ${attempt} failed: ${run.error}`)
      continue
    }
    const tokens = sumUsage(run.session)
    if (run.result.stopReason !== 'completed' || run.result.structured === undefined) {
      lastError = `planner stopped with "${run.result.stopReason}" and no structured outline`
      options.log.info(`planner: attempt ${attempt} produced no outline (${run.result.stopReason})`)
      // 结构化输出调用失败是模型侧的 JSON 问题，而不是计划不好：先要求更小的载荷，
      // 之后才退回文本兜底。
      correction = 'Your previous reply could not be parsed: the structured JSON was invalid or truncated. '
        + 'Return a compact outline - at most 2 key questions and 2 search seeds per section, every string under '
        + '25 words, no nested objects beyond the schema.'
      continue
    }
    const outline = toOutline(run.result.structured, options.maxSections)
    if (outline === undefined) {
      lastError = 'planner output could not be parsed into an outline'
      options.log.info(`planner: attempt ${attempt} output was unusable`)
      continue
    }
    if (outline.subtopics.length < options.minSections) {
      lastError = `planner returned ${outline.subtopics.length} sections, need at least ${options.minSections}`
      options.log.info(`planner: attempt ${attempt} returned ${outline.subtopics.length} section(s); retrying`)
      correction = `Your previous attempt returned only ${outline.subtopics.length} sections. Return at least `
        + `${options.minSections} sections this time, splitting the material further if needed.`
      continue
    }
    options.log.info(`planner: outline accepted with ${outline.subtopics.length} sections in ${(elapsedMs / 1000).toFixed(1)}s `
      + `(tokens ${tokens.input + tokens.output}):`)
    for (const [index, subtopic] of outline.subtopics.entries()) {
      options.log.info(`  ${index + 1}. [${subtopic.id}] ${subtopic.title} —${subtopic.focus}`)
    }
    return { outline, elapsedMs, tokens }
  }

  // 兜底：纯文本提纲。结构化输出要求模型在合成工具调用里给出合法 JSON，提供方可能以
  // MALFORMED_RESPONSE 拒绝；逐行文本格式不会这样失败。
  options.log.info('planner: structured output failed twice; trying the plain-text outline fallback')
  const fallback = await planOutlineFromText(ctx, parent, options, desired, lastError)
  return fallback
}

/**
 * 构造纯文本规划的提示词。
 * @param options - 请求边界与可选的修订意见。
 * @param desired - 章节数。
 * @param previousError - 结构化尝试失败的原因。
 * @returns 提示词文本。
 */
function textPlannerPrompt(
  options: PlannerOptions,
  desired: number,
  previousError: string,
): string {
  return [
    plannerPrompt(options, desired),
    '',
    `The structured-output attempt failed (${previousError}). Reply with plain text only - no JSON, no code `
      + 'fences, no commentary - using exactly this block per section, separated by a blank line:',
    '',
    'Section: <short title>',
    'Focus: <one sentence, what this section must establish>',
    'Questions: <question> | <question>',
    'Seeds: <search query> | <search query>',
    '',
    `Repeat that block ${desired} times. Do not write anything before the first "Section:" line or after the last `
      + '"Seeds:" line.',
  ].join('\n')
}

/**
 * 解析纯文本提纲格式。
 *
 * 容忍模型实际会输出的写法：Markdown 强调（`**Section:**`）、行首列表符号或标题，以及全角冒号。
 *
 * @param text - 子智能体的回复。
 * @param maxSections - 硬性上限。
 * @returns 规范化后的提纲；没有任何章节解析成功时为 undefined。
 */
export function parseTextOutline(text: string, maxSections: number): Outline | undefined {
  const subtopics: Subtopic[] = []
  let title = ''
  let focus = ''
  let questions: string[] = []
  let seeds: string[] = []

  const flush = (): void => {
    if (title.length === 0 || focus.length === 0) return
    subtopics.push({
      id: `s${subtopics.length + 1}`,
      title,
      focus,
      keyQuestions: questions,
      searchSeeds: seeds,
    })
    title = ''
    focus = ''
    questions = []
    seeds = []
  }

  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^[\s>*#-]+/u, '').replace(/\*\*/gu, '').trim()
    if (line.length === 0) continue
    const match = /^(section|focus|questions?|seeds?)\s*[:：]\s*(.*)$/iu.exec(line)
    if (match === null) continue
    const [, key, value] = match
    const lowered = key.toLowerCase()
    if (lowered === 'section') {
      flush()
      title = value.trim()
    } else if (lowered === 'focus') focus = value.trim()
    else if (lowered.startsWith('question')) questions = splitList(value)
    else seeds = splitList(value)
  }
  flush()

  if (subtopics.length === 0) return undefined
  const thesis = `Answer the request by covering: ${subtopics.map(subtopic => subtopic.title).join('; ')}.`
  return { thesis, subtopics: subtopics.slice(0, maxSections) }
}

/**
 * 切分以 `|` 分隔的列表。
 * @param value - 原始值。
 * @returns 去除空白后的非空项。
 */
function splitList(value: string): string[] {
  return value.split('|').map(item => item.trim()).filter(item => item.length > 0)
}

/**
 * 运行纯文本规划的兜底路径。
 * @param ctx - 插件上下文。
 * @param parent - 发起调用的智能体。
 * @param options - 请求边界与记录器。
 * @param desired - 章节数。
 * @param previousError - 结构化尝试失败的原因。
 * @returns 已获接受的提纲及其开销。
 */
async function planOutlineFromText(
  ctx: Context,
  parent: Agent,
  options: PlannerOptions,
  desired: number,
  previousError: string,
): Promise<PlannerOutcome> {
  const started = Date.now()
  const run = await runChild(ctx, parent, {
    label: 'deep_research_planner_text',
    name: 'dr-planner-t',
    role: 'planner',
    allowed: [],
    prompt: textPlannerPrompt(options, desired, previousError),
    ...options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions },
  }, options.signal)
  const elapsedMs = Date.now() - started
  if (!run.ok) throw new Error(`planner text fallback failed: ${run.error}`)
  const text = finalAssistantText(run.session).length > 0
    ? finalAssistantText(run.session)
    : (typeof run.result.output === 'string' ? run.result.output : '')
  const outline = parseTextOutline(text, options.maxSections)
  const tokens = sumUsage(run.session)
  if (outline === undefined || outline.subtopics.length < options.minSections) {
    const got = outline === undefined ? 0 : outline.subtopics.length
    throw new Error(`planner could not produce a usable ${options.minSections}-${options.maxSections} section `
      + `outline: the text fallback returned ${got} parsable section(s). First 400 characters: `
      + `${text.slice(0, 400)}`)
  }
  options.log.info(`planner: text fallback accepted with ${outline.subtopics.length} sections in `
    + `${(elapsedMs / 1000).toFixed(1)}s (tokens ${tokens.input + tokens.output}):`)
  for (const [index, subtopic] of outline.subtopics.entries()) {
    options.log.info(`  ${index + 1}. [${subtopic.id}] ${subtopic.title} —${subtopic.focus}`)
  }
  return { outline, elapsedMs, tokens }
}
