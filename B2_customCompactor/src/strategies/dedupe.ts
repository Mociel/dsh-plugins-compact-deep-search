/**
 * Dedupe strategy: collapse repeated surface messages, keeping the first.
 *
 * Pure and deterministic. A message's identity is a normalized content
 * signature (cyrb53 hash of whitespace-collapsed text), so semantically equal
 * but differently formatted messages dedupe while distinct messages do not.
 * Short messages below `minDuplicateChars` are never deduplicated — replacing
 * them would not shrink the context.
 *
 * @module @local/dsh-custom-compaction/strategies/dedupe
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { CompressOp, DedupeStrategyConfig } from '../types.ts'
import { blocksText } from './truncate.ts'

/**
 * Surface message text for dedupe-eligible events, or `null` otherwise.
 *
 * Payload shapes differ by event type: `user/message` data IS the message,
 * while `assistant/message` and `tool/result` wrap it as `{ message }`.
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

/** Normalize whitespace so formatting differences do not defeat dedupe. */
export function normalizeText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/**
 * Deterministic 53-bit content hash (cyrb53). Pure: no randomness, no clock.
 * Collisions are astronomically unlikely for conversational content; on the
 * off chance one occurs the only cost is an extra dedupe decision.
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

/**
 * Stable signature for a dedupe-eligible event, or `null` when the event is not
 * dedupe-eligible or is too short to dedupe.
 */
export function dedupeSignature(event: SessionEvent, config: DedupeStrategyConfig): string | null {
  const text = messageText(event)
  if (text === null) return null
  const normalized = normalizeText(text)
  if (normalized.length < config.minDuplicateChars) return null
  return `${event.type}:${hashText(normalized)}`
}

/** Build one dedupe op collapsing `event` against the earlier `keep` seq. */
export function dedupeOpFor(event: SessionEvent, keep: number): CompressOp {
  return { kind: 'dedupe', seqs: [keep, event.seq], keep }
}

/**
 * Scan a full event list and return every dedupe op in surface order. Reference
 * (batch) form of the incremental projection fold.
 */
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
