/**
 * 从已结束的子会话中回读度量：提供方上报的 token 用量，以及子智能体真实发起的工具调用。
 * 两者都取自持久会话日志，因此角色无法靠摘要里的自述夸大自己的数字。
 *
 * @module @local/dsh-deep-research/usage
 */

import type { Session } from '@deepseek-ai/dsh-session'
import type { RecordedToolCall, TokenTotals } from './types.ts'

/** 零 token 计数，用于子智能体从未产生助手消息的情况。 */
export const NO_TOKENS: TokenTotals = { input: 0, output: 0 }

/**
 * 从不透明的持久记录中读取一个字段。
 * @param record - 候选记录（会话事件或嵌套载荷）。
 * @param key - 字段名。
 * @returns 字段值，或 undefined。
 */
function field(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null) return undefined
  return (record as Record<string, unknown>)[key]
}

/**
 * 会话事件的载荷在 `data` 下，较旧的布局则将其平铺。
 * @param event - 一条持久会话事件。
 * @returns 载荷记录。
 */
function payloadOf(event: unknown): unknown {
  return field(event, 'data') ?? event
}

/**
 * 读取一个非负整数字段。
 * @param record - 候选记录。
 * @param key - 字段名。
 * @returns 该数字；缺失或非法时为 0。
 */
function count(record: unknown, key: string): number {
  const value = field(record, key)
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/**
 * 累加一个会话中每条助手消息的提供方用量。
 * @param session - 子会话；无法读取时为 undefined。
 * @returns 输入与输出 token 之和。
 */
export function sumUsage(session?: Session): TokenTotals {
  if (session === undefined) return NO_TOKENS
  let input = 0
  let output = 0
  for (const event of session.snapshotEvents()) {
    const payload = payloadOf(event)
    // 用量挂在助手消息事件上，与消息本身并列。
    const usage = field(payload, 'usage')
    if (usage === undefined || usage === null) continue
    input += count(usage, 'inputTokens')
    output += count(usage, 'outputTokens')
  }
  return { input, output }
}

/**
 * 子智能体记录下的每次 `tool/call`，按执行顺序。
 * @param session - 子会话，可为 undefined。
 * @returns 每次调用的工具名与原始参数 JSON。
 */
export function toolCallsOf(session?: Session): readonly RecordedToolCall[] {
  if (session === undefined) return []
  const calls: RecordedToolCall[] = []
  for (const event of session.snapshotEvents()) {
    if (field(event, 'type') !== 'tool/call') continue
    const payload = payloadOf(event)
    const name = field(payload, 'name')
    const args = field(payload, 'arguments')
    calls.push({
      name: typeof name === 'string' ? name : 'unknown',
      arguments: typeof args === 'string' ? args : '',
    })
  }
  return calls
}

/**
 * 解析一次已记录工具调用的参数载荷。
 * @param call - 一次已记录的调用。
 * @returns 解析出的对象；参数不是 JSON 时为 undefined。
 */
function argumentsOf(call: RecordedToolCall): unknown {
  const raw = call.arguments.trim()
  if (raw.length === 0) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch (error) {
    // 参数串损坏时无法从中归属任何查询。
    void error
    return undefined
  }
}

/**
 * 一次已记录调用携带的搜索查询。`web_search` 既接受单个 `query` 也接受 `queries` 数组，
 * 因此两者都读取。
 * @param call - 一次已记录的调用。
 * @returns 按调用中出现的顺序排列的查询串。
 */
function searchQueriesOf(call: RecordedToolCall): string[] {
  if (call.name !== 'web_search') return []
  const parsed = argumentsOf(call)
  const single = field(parsed, 'query')
  const many = field(parsed, 'queries')
  const queries = [
    ...typeof single === 'string' ? [single] : [],
    ...Array.isArray(many) ? many.filter((entry): entry is string => typeof entry === 'string') : [],
  ]
  return queries.map(query => query.trim()).filter(query => query.length > 0)
}

/**
 * 子智能体实际执行过的 `web_search` 查询。
 * @param calls - 已记录的调用。
 * @returns 按执行顺序排列的查询串。
 */
export function searchesOf(calls: readonly RecordedToolCall[]): readonly string[] {
  return calls.flatMap(searchQueriesOf)
}

/**
 * 子会话最后的助手文本。
 *
 * 未以 `outputSchema` 启动的子智能体不会填充 `SubagentResult.output`，因此自由文本
 * 角色改为读取自己最后一条助手消息。
 *
 * @param session - 子会话，可为 undefined。
 * @returns 最后的助手文本；没有时为空字符串。
 */
export function finalAssistantText(session?: Session): string {
  if (session === undefined) return ''
  let text = ''
  for (const event of session.snapshotEvents()) {
    if (field(event, 'type') !== 'assistant/message') continue
    const content = field(payloadOf(event), 'message')
    const blocks = field(content, 'content')
    if (!Array.isArray(blocks)) continue
    const parts = blocks.flatMap((block) => {
      if (typeof block !== 'object' || block === null) return []
      const kind = (block as Record<string, unknown>).type
      const value = (block as Record<string, unknown>).text
      return kind === 'text' && typeof value === 'string' ? [value] : []
    })
    const joined = parts.join('\n').trim()
    if (joined.length > 0) text = joined
  }
  return text
}

/**
 * 两组 token 计数相加。
 * @param a - 左操作数。
 * @param b - 右操作数。
 * @returns 逐项之和。
 */
export function addTokens(a: TokenTotals, b: TokenTotals): TokenTotals {
  return { input: a.input + b.input, output: a.output + b.output }
}

/**
 * 一组 token 计数的总量。
 * @param tokens - token 计数。
 * @returns 输入 + 输出。
 */
export function totalOf(tokens: TokenTotals): number {
  return tokens.input + tokens.output
}
