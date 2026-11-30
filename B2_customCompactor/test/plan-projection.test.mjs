/**
 * 单元测试：`compress-plan` 投影折叠是纯的且恢复一致。
 *
 * 使用 Node 原生 TypeScript 类型剥离运行（无需构建）：
 *   node test/plan-projection.test.mjs
 *
 * 断言：
 *   1. 无关事件返回同一状态引用（Object.is）；
 *   2. 超大工具结果折叠出一个截断操作；
 *   3. 重复消息折叠出一个去重操作；
 *   4. `surfaceOp: replace` 会遮蔽并移除指向被替换跨度的操作；
 *   5. 重放同一日志折叠出逐字节一致的计划（恢复一致性）。
 */

import { strict as assert } from 'node:assert'
import { applyCompressPlan, initCompressPlanState } from '../lib/plan-fold.js'

const CONFIG = {
  enableTruncate: true,
  enableDedupe: true,
  truncate: { maxChars: 60, headChars: 20, tailChars: 20 },
  dedupe: { minDuplicateChars: 8 },
}

function text(content) {
  return [{ type: 'text', text: content }]
}

function msg(role, content, extra = {}) {
  return { role, content: text(content), ...extra }
}

function ev(type, seq, data, surfaceOp) {
  const event = { type, seq, time: 0, data }
  if (surfaceOp !== undefined) event.surfaceOp = surfaceOp
  return event
}

const events = [
  ev('turn/start', 0, { turn: 1 }),
  ev('system/message', 1, { turn: 1, step: 1, message: msg('system', 'You are a coding agent.') }, 'append'),
  // 注意：`user/message` 的 data 即消息本身；只有 assistant/tool 将其包在 `{ message }` 中。
  ev('user/message', 2, msg('user', 'Please fix the login bug and report the exact error string.'), 'append'),
  ev('assistant/message', 3, {
    turn: 1, step: 1,
    message: {
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"cat /var/log/app.log"}' }],
    },
  }, 'append'),
  ev('tool/result', 4, {
    turn: 1, step: 1,
    message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: text('A'.repeat(500)) },
  }, 'append'),
  // 与 seq 2 内容重复（格式不同）——应对 seq 2 去重。
  ev('user/message', 5, msg('user', 'Please fix the login bug and report the exact error string.'), 'append'),
  // 一次压缩替换工具配对 [3,4]：针对 seq 4 的截断操作必须消失。
  ev('user/message', 6, msg('user', '[checkpoint]'), { op: 'replace', startSeq: 3, endSeq: 4 }),
  ev('turn/end', 7, { turn: 1, reason: { kind: 'completed' } }),
]

// 折叠一次
let state = initCompressPlanState()
for (const event of events) state = applyCompressPlan(state, event, CONFIG)

// 断言
const truncateOps = state.ops.filter((op) => op.kind === 'truncate-tool-output')
const dedupeOps = state.ops.filter((op) => op.kind === 'dedupe')

// 1. 无关事件返回同一引用
let s = initCompressPlanState()
const afterTurnStart = applyCompressPlan(s, events[0], CONFIG)
assert.strictEqual(afterTurnStart, s, 'turn/start must return the same state reference')

// 2. 截断操作先被折叠，随后被 replace [3,4] 遮蔽掉
assert.strictEqual(truncateOps.length, 0, `expected 0 truncate ops after replacement, got ${truncateOps.length}`)

// 3. 去重操作存活（它指向 [2,5]，在被替换跨度之外）
assert.strictEqual(dedupeOps.length, 1, `expected 1 dedupe op, got ${dedupeOps.length}`)
if (dedupeOps.length === 1) {
  assert.deepStrictEqual(dedupeOps[0].seqs, [2, 5])
  assert.strictEqual(dedupeOps[0].keep, 2)
}

// 4. 中间检查：替换之前截断操作确实存在
let mid = initCompressPlanState()
for (const event of events.slice(0, 5)) mid = applyCompressPlan(mid, event, CONFIG)
assert.strictEqual(
  mid.ops.filter((op) => op.kind === 'truncate-tool-output').length,
  1,
  'expected 1 truncate op before the replacement',
)

// 5. 恢复一致性：重新折叠并逐字节比较
let replayed = initCompressPlanState()
for (const event of events) replayed = applyCompressPlan(replayed, event, CONFIG)
assert.strictEqual(
  JSON.stringify(replayed),
  JSON.stringify(state),
  'resumed replay must fold the byte-identical plan',
)

console.log('PASS plan-projection.test.mjs')
console.log(`  final plan ops: ${JSON.stringify(state.ops)}`)
