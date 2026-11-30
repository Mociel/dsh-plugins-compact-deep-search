/**
 * 截断策略：把过大的工具输出折叠为头 + 尾窗口。
 *
 * 所有函数均为纯函数：输入事件与确定性文本窗口，输出 `CompressOp[]`。
 *
 * @module @local/dsh-custom-compaction/strategies/truncate
 */

import type { ContentBlock, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { CompressOp, TruncateStrategyConfig } from '../types.ts'

export function blocksText(content: readonly ContentBlock[] | undefined): string {
  if (content === undefined) return ''
  let out = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text') out += block.text
  }
  return out
}

/** `tool/result` 事件的文本内容；其他事件返回 `null`。 */
export function toolResultText(event: SessionEvent): string | null {
  if (event.type !== 'tool/result') return null
  const message = event.data.message as ToolResultMessage
  return blocksText(message.content)
}

/**
 * 确定性截断：保留头部 `head` 与尾部 `tail` 个字符，并为被省略的中间部分插入一条稳定标记。
 */
export function truncateText(text: string, head: number, tail: number): string {
  if (text.length <= head + tail) return text
  const headText = text.slice(0, head)
  const tailText = text.slice(text.length - tail)
  const elided = text.length - head - tail
  return `${headText}\n…[${elided} chars truncated]…\n${tailText}`
}

/** 针对超出 `maxChars` 的工具结果生成一个截断操作，否则返回 `null`。 */
export function truncateOpFor(event: SessionEvent, config: TruncateStrategyConfig): CompressOp | null {
  if (event.type !== 'tool/result') return null
  const text = toolResultText(event)
  if (text.length <= config.maxChars) return null
  return {
    kind: 'truncate-tool-output',
    seq: event.seq,
    head: config.headChars,
    tail: config.tailChars,
  }
}

/**
 * 扫描完整事件列表，按表面区顺序返回全部截断操作（增量投影折叠的参照批量形式，二者共用
 * `truncateOpFor`）。
 */
export function planTruncate(
  events: readonly SessionEvent[],
  config: TruncateStrategyConfig,
): CompressOp[] {
  const ops: CompressOp[] = []
  for (const event of events) {
    const op = truncateOpFor(event, config)
    if (op !== null) ops.push(op)
  }
  return ops
}
