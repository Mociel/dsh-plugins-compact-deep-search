/**
 * 去重策略：合并重复的表面区消息，保留首次出现。
 *
 * 纯函数且确定性。消息身份是归一化内容签名（空白折叠文本的 cyrb53 哈希），故语义相同但
 * 格式不同的消息会去重；短于 `minDuplicateChars` 的消息不去重——替换它们并不缩小上下文。
 *
 * @module @local/dsh-custom-compaction/strategies/dedupe
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { CompressOp, DedupeStrategyConfig } from '../types.ts'
import { blocksText } from './truncate.ts'

/**
 * 可去重事件的表面区消息文本，否则 `null`。载荷形态因事件类型而异：`user/message` 的
 * data 即消息本身，assistant/tool 则包在 `{ message }` 中。
 */
export function messageText(event: SessionEvent): string | null {
  switch (event.type) {
    case 'user/message':
      return blocksText(event.data.content)
    case 'assistant/message':
      return blocksText(event.data.message.content)
    case 'tool/result':
      return blocksText(event.data.message.content)
    default:
      return null
  }
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/**
 * 确定性 53 位内容哈希（cyrb53），无随机、无时钟。对话内容发生碰撞的概率极低；万一碰撞，
 * 代价也仅是多余的一次去重决策。
 */
export function hashText(text: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  const combined = 4294967296 * (2097151 & h2) + (h1 >>> 0)
  return combined.toString(36)
}

/** 可去重事件的稳定签名；事件不可去重或过短时返回 `null`。 */
export function dedupeSignature(event: SessionEvent, config: DedupeStrategyConfig): string | null {
  const text = messageText(event)
  if (text === null) return null
  const normalized = normalizeText(text)
  if (normalized.length < config.minDuplicateChars) return null
  return `${event.type}:${hashText(normalized)}`
}

export function dedupeOpFor(event: SessionEvent, keep: number): CompressOp {
  return { kind: 'dedupe', seqs: [keep, event.seq], keep }
}

/** 按表面区顺序扫描完整事件列表，返回全部去重操作（增量折叠的参照批量形式）。 */
export function planDedupe(
  events: readonly SessionEvent[],
  config: DedupeStrategyConfig,
): CompressOp[] {
  const seen = new Map<string, number>()
  const ops: CompressOp[] = []
  for (const event of events) {
    const sig = dedupeSignature(event, config)
    if (sig === null) continue
    const keep = seen.get(sig)
    if (keep !== undefined) ops.push(dedupeOpFor(event, keep))
    else seen.set(sig, event.seq)
  }
  return ops
}
