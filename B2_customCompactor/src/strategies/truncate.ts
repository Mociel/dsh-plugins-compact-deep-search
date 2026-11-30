/**
 * Truncate strategy: collapse oversized tool outputs to a head + tail window.
 *
 * Every function here is pure — inputs `(events, config)` (or `(event, config)`)
 * and a deterministic text window, output `CompressOp[]`. No clock, randomness,
 * LLM, or context access.
 *
 * @module @local/dsh-custom-compaction/strategies/truncate
 */

import type { ContentBlock, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { CompressOp, TruncateStrategyConfig } from '../types.ts'

/** Join the text blocks of a message's content into one string. */
export function blocksText(content: readonly ContentBlock[] | undefined): string {
  if (content === undefined) return ''
  let out = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text') out += block.text
  }
  return out
}

/** Text content of a `tool/result` event, or `null` for any other event. */
export function toolResultText(event: SessionEvent): string | null {
  if (event.type !== 'tool/result') return null
  const message = event.data.message as ToolResultMessage
  return blocksText(message.content)
}

/**
 * Deterministic truncation: keep `head` leading and `tail` trailing characters
 * and insert a single stable marker for the elided middle.
 */
export function truncateText(text: string, head: number, tail: number): string {
  if (text.length <= head + tail) return text
  const headText = text.slice(0, head)
  const tailText = text.slice(text.length - tail)
  const elided = text.length - head - tail
  return `${headText}\n…[${elided} chars truncated]…\n${tailText}`
}

/** One truncation op for a tool result that exceeds `maxChars`, else `null`. */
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
 * Scan a full event list and return every truncation op in surface order.
 * Reference (batch) form of the incremental projection fold; both share
 * {@link truncateOpFor}.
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
