/**
 * A/B 基准运行器——确定性，无需实时模型。
 *
 * B（auto:false）逐条保留所有消息；A（auto:true）以确定性替换应用三种纯策略
 * （截断 / 去重 / 摘要）。对每个任务度量：
 *   * 输入 token 前后对比（字符数 ÷ 4 的启发式，已文档化），
 *   * 事实覆盖率（expectedFacts 是否存在于压缩后内容中），
 *   * 答案相似度（词 token 上的 Jaccard 系数），
 * 并按类别报告成功率与每一例信息损失。
 *
 * 使用 Node 原生 TypeScript 类型剥离运行：
 *   node bench/runner.mjs
 */

import { tasks, categoryLabels } from './tasks/index.mjs'
import { planTruncate, truncateText } from '../lib/strategies/truncate.js'
import { planDedupe } from '../lib/strategies/dedupe.js'

const TRUNCATE = { maxChars: 200, headChars: 70, tailChars: 70 }
const DEDUPE = { minDuplicateChars: 40 }
/** 抽取式摘要从每条中间消息保留的前 N 个字符。 */
const SUMMARIZE_KEEP = 120
/**
 * 摘要（唯一受压力门控的策略）仅在估算输入越过该阈值时触发——这正是短小的“本不该动手”
 * 聚合任务得以保持原样的原因。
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

/** 对中间区间做确定性抽取式摘要（丢弃尾部细节）。 */
function applySummarize(messages) {
  const head = messages[0]
  const tail = messages.slice(-2)
  const middle = messages.slice(1, -2)
  if (middle.length === 0) return { out: messages, applied: false }

  // 压力门控：短上下文（“本不该动手”场景）保持不动。
  if (estimateTokens(messages) < SUMMARIZE_THRESHOLD) return { out: messages, applied: false }

  const summary = middle.map((message) => message.content.slice(0, SUMMARIZE_KEEP)).join(' ')
  const replacement = { role: 'assistant', content: `[summary] ${summary}` }
  // 绝不让摘要反而撑大上下文。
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

// 输出机器可读 JSON，供信息损失报告使用。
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
  // 已安装副本位于只读模块存储中；上面的结论依然有效。
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'EPERM') throw error
  console.log('\ncould not write bench/results.json in this read-only install; JSON follows')
  console.log(payload)
}
