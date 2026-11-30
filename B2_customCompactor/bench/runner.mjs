/**
 * A/B benchmark runner — deterministic, no live model.
 *
 * B (auto:false) keeps every message verbatim; A (auto:true) applies the three
 * pure strategies (truncate / dedupe / summarize) with deterministic
 * replacements. For every task it measures:
 *   * input tokens before/after (chars ÷ 4 heuristic, documented),
 *   * fact coverage (expectedFacts present in the compacted content),
 *   * answer similarity (Jaccard over word tokens),
 * and reports a per-category success rate plus every information-loss case.
 *
 * Run with Node's native TypeScript type stripping:
 *   node bench/runner.mjs
 */

import { tasks, categoryLabels } from './tasks/index.mjs'
import { planTruncate, truncateText } from '../lib/strategies/truncate.js'
import { planDedupe } from '../lib/strategies/dedupe.js'

const TRUNCATE = { maxChars: 200, headChars: 70, tailChars: 70 }
const DEDUPE = { minDuplicateChars: 40 }
/** First-N chars kept from each middle message by the extractive summarize. */
const SUMMARIZE_KEEP = 120
/**
 * Summarize (the only pressure-gated strategy) fires only when the estimated
 * input crosses this threshold — this is what keeps the short "本不该动手"
 * aggregation tasks intact.
 */
const SUMMARIZE_THRESHOLD = 150

function toEvents(messages) {
  return messages.map((message, index) => {
    const type = message.role === 'system' ? 'system/message'
      : message.role === 'user' ? 'user/message'
      : message.role === 'assistant' ? 'assistant/message'
      : 'tool/result'
    return {
      type,
      seq: index,
      time: 0,
      data: { message: { role: message.role, content: [{ type: 'text', text: message.content }] } },
      surfaceOp: 'append',
    }
  })
}

function estimateTokens(messages) {
  let chars = 0
  for (const message of messages) chars += message.content.length
  return Math.ceil(chars / 4)
}

function applyTruncate(messages) {
  const events = toEvents(messages)
  const ops = planTruncate(events, TRUNCATE)
  const out = messages.map((message) => message)
  for (const op of ops) {
    const message = out[op.seq]
    out[op.seq] = { ...message, content: truncateText(message.content, op.head, op.tail) }
  }
  return { out, ops }
}

function applyDedupe(messages) {
  const events = toEvents(messages)
  const ops = planDedupe(events, DEDUPE)
  const out = messages.map((message) => message)
  for (const op of ops) {
    const dupSeq = op.seqs[op.seqs.length - 1]
    out[dupSeq] = { ...out[dupSeq], content: `[duplicate removed; kept seq ${op.keep}]` }
  }
  return { out, ops }
}

/** Deterministic extractive summary of the middle range (drops tail detail). */
function applySummarize(messages) {
  const head = messages[0]
  const tail = messages.slice(-2)
  const middle = messages.slice(1, -2)
  if (middle.length === 0) return { out: messages, applied: false }

  // Pressure gate: a short context (the "本不该动手" scenario) is left alone.
  if (estimateTokens(messages) < SUMMARIZE_THRESHOLD) return { out: messages, applied: false }

  const summary = middle.map((message) => message.content.slice(0, SUMMARIZE_KEEP)).join(' ')
  const replacement = { role: 'assistant', content: `[summary] ${summary}` }
  // Never let the summary grow the context.
  const middleTokens = estimateTokens(middle)
  const replacementTokens = estimateTokens([replacement])
  if (replacementTokens >= middleTokens) return { out: messages, applied: false }

  return {
    out: [head, replacement, ...tail],
    applied: true,
  }
}

function allText(messages) {
  return messages.map((message) => message.content).join('\n')
}

function judge(messages, expectedFacts, answer) {
  const content = allText(messages)
  const found = expectedFacts.filter((fact) => content.includes(fact))
  const lost = expectedFacts.filter((fact) => !content.includes(fact))
  const coverage = found.length / expectedFacts.length

  const words = (text) => new Set(text.toLowerCase().split(/[^a-z0-9_./:-]+/u).filter(Boolean))
  const answerWords = words(answer ?? '')
  const contentWords = words(content)
  let inter = 0
  for (const word of contentWords) if (answerWords.has(word)) inter += 1
  const union = new Set([...answerWords, ...contentWords]).size
  const similarity = union === 0 ? 0 : inter / union
  return { coverage, lost, found, similarity }
}

// ---------------------------------------------------------------- run A / B
const report = []
let totalBefore = 0
let totalAfter = 0

for (const task of tasks) {
  const beforeTokens = estimateTokens(task.messages)
  totalBefore += beforeTokens

  const trunc = applyTruncate(task.messages)
  const dedup = applyDedupe(trunc.out)
  const summ = applySummarize(dedup.out)

  const compacted = summ.out
  const afterTokens = estimateTokens(compacted)
  totalAfter += afterTokens

  const verdict = judge(compacted, task.expectedFacts, task.answer)
  const baseline = judge(task.messages, task.expectedFacts, task.answer)

  report.push({
    id: task.id,
    category: task.category,
    harmful: task.harmful === true,
    beforeTokens,
    afterTokens,
    saved: beforeTokens - afterTokens,
    savedRatio: beforeTokens > 0 ? (beforeTokens - afterTokens) / beforeTokens : 0,
    baselineCoverage: baseline.coverage,
    coverage: verdict.coverage,
    similarity: verdict.similarity,
    lost: verdict.lost,
    truncateOps: trunc.ops.length,
    dedupeOps: dedup.ops.length,
    summarized: summ.applied,
  })
}

// ---------------------------------------------------------------- print report
console.log('=== multi-strategy compaction A/B (auto:false vs auto:true) ===\n')
console.log('config: truncate', JSON.stringify(TRUNCATE), '| dedupe', JSON.stringify(DEDUPE), '| summarizeKeep', SUMMARIZE_KEEP, '\n')

const byCategory = {}
for (const row of report) {
  ;(byCategory[row.category] ??= []).push(row)
}

for (const [category, rows] of Object.entries(byCategory)) {
  const ok = rows.filter((row) => row.coverage === 1).length
  console.log(`${categoryLabels[category] ?? category}: ${ok}/${rows.length} tasks preserve 100% facts`)
}
console.log('')

const header = (row) => (
  `  ${row.id.padEnd(24)} ${row.beforeTokens.toString().padStart(6)} → ${row.afterTokens.toString().padStart(6)} tokens `
  + `(-${(row.savedRatio * 100).toFixed(0)}%)  facts ${Math.round(row.coverage * 100)}%  sim ${row.similarity.toFixed(2)}`
)
for (const row of report) console.log(header(row))

const success = report.filter((row) => row.coverage === 1).length
console.log(`\nsuccess rate (A): ${success}/${report.length} = ${(success / report.length * 100).toFixed(0)}%`)
console.log(`tokens: ${totalBefore} → ${totalAfter}  (saved ${totalBefore - totalAfter}, ${((totalBefore - totalAfter) / totalBefore * 100).toFixed(1)}%)`)

const losses = report.filter((row) => row.lost.length > 0)
console.log(`\ninformation-loss cases: ${losses.length}`)
for (const row of losses) {
  console.log(`  [${row.id}] ${row.category} — lost: ${JSON.stringify(row.lost)}`)
  console.log(`      truncateOps=${row.truncateOps} dedupeOps=${row.dedupeOps} summarized=${row.summarized}`)
}

// Emit machine-readable JSON for the loss-case report.
import { writeFileSync } from 'node:fs'
const payload = JSON.stringify(
  { report, success, totalBefore, totalAfter, losses: losses.map((r) => ({ id: r.id, category: r.category, lost: r.lost })) },
  null,
  2,
)
try {
  writeFileSync(new URL('./results.json', import.meta.url), payload)
  console.log('\nwrote bench/results.json')
} catch (error) {
  // An installed copy lives in a read-only module store; the verdict above still holds.
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'EPERM') throw error
  console.log('\ncould not write bench/results.json in this read-only install; JSON follows')
  console.log(payload)
}
