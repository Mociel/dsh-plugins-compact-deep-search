/**
 * Planner tests: watermark gating, immunity, skip-over folding, determinism.
 *
 * Runs against the built `lib/`, so it verifies the shipped artifact.
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { resolveConfig } from '../lib/config.js'
import { applyCompressPlan, initCompressPlanState } from '../lib/plan-fold.js'
import { planCompaction, projectCompactionPlan } from '../lib/plan.js'

/** Fold events into metadata. */
function fold(events) {
  let state = initCompressPlanState()
  for (const item of events) state = applyCompressPlan(state, item)
  return state.metadata
}

/**
 * Build `turns` closed turns, each with one large bash result.
 * @param turns - number of turns.
 * @param chars - characters per tool result.
 * @param rereadAt - optional [fromTurn, toTurn] that re-reads the same command.
 * @returns events and the seq of every tool result.
 */
function session(turns, chars = 16_000, rereadAt = undefined) {
  const events = []
  const results = []
  let seq = 1
  for (let turn = 1; turn <= turns; turn += 1) {
    const reread = rereadAt !== undefined && turn >= rereadAt[0] && turn <= rereadAt[1]
    const command = reread ? 'shared-command' : `command-${turn}`
    const callId = `c${turn}`
    events.push({ type: 'turn/start', seq: seq++, data: { turn } })
    events.push({
      type: 'tool/call',
      seq: seq++,
      data: { turn, step: 1, callId, name: 'bash', arguments: JSON.stringify({ command }) },
    })
    const resultSeq = seq++
    events.push({
      type: 'tool/result',
      seq: resultSeq,
      data: { turn, step: 1, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'z'.repeat(chars) }] } },
    })
    results.push({ seq: resultSeq, turn })
  }
  return { events, results }
}

/** Measurement with one price per result node. */
function measurement(results, tokensEach) {
  const nodes = results.map(({ seq }) => ({ seq, tokens: tokensEach, heuristicTokens: tokensEach }))
  const total = nodes.reduce((sum, node) => sum + node.tokens, 0)
  return {
    logRevision: nodes.length,
    baseline: { kind: 'none', tokens: 0 },
    surfaceDeltaTokens: 0,
    totalTokens: total,
    surfaceTokens: total,
    nodes,
  }
}

const config = resolveConfig({})

test('below the high watermark nothing is planned', () => {
  const { events } = session(4, 16_000)
  const meta = fold(events)
  const small = measurement([{ seq: 3 }, { seq: 6 }, { seq: 9 }, { seq: 12 }], 4_000)
  assert.ok(small.totalTokens < config.watermark.highWatermarkTokens)
  assert.deepEqual(projectCompactionPlan(meta, small, config).ops, [])
})

test('below the step delta nothing is planned', () => {
  const { events, results } = session(10, 16_000)
  // Pretend a fold just landed at turn 8: only two turns of surface accrued since,
  // far less than the 24k step delta, even though total pressure is well above the
  // high watermark.
  const meta = { ...fold(events), lastCompactedSeq: results.find(({ turn }) => turn === 8).seq }
  const full = measurement(results, 4_000)
  assert.ok(full.totalTokens >= config.watermark.highWatermarkTokens)
  const planned = planCompaction(meta, full, config)
  assert.equal(planned.diagnostics.reason, 'below-step-delta')
  assert.deepEqual(planned.plan.ops, [])
})

test('a pinned head does not freeze the cursor: the scan skips over it', () => {
  // Turns 1-2 re-read one command; the newest copy (turn 2) is pinned, so the
  // foldable span must start after it instead of stopping for good.
  const { events, results } = session(10, 16_000, [1, 2])
  const meta = fold(events)
  const planned = planCompaction(meta, measurement(results, 4_000), config)
  assert.equal(planned.plan.ops.length, 1)
  const [op] = planned.plan.ops
  assert.equal(op.kind, 'summarize-range')
  const pinnedSeq = results.find(({ turn }) => turn === 2).seq
  const startSeq = results.find(({ seq }) => seq === op.start)?.turn
  assert.ok(op.start > pinnedSeq, 'the span starts after the pinned newest copy')
  assert.ok(startSeq === undefined || startSeq > 2, 'the pinned turn is not inside the span')
  // Tail protection: the last 4 turns (7-10) are never inside the span.
  const endTurn = results.find(({ seq }) => seq === op.end)?.turn
  assert.ok(endTurn !== undefined && endTurn <= 6, `span ends before the protected tail, got turn ${endTurn}`)
})

test('the span is aligned to whole turns and reports savings', () => {
  const { events, results } = session(10, 16_000)
  const meta = fold(events)
  const planned = planCompaction(meta, measurement(results, 4_000), config)
  const [op] = planned.plan.ops
  assert.equal(op.kind, 'summarize-range')
  assert.ok(planned.diagnostics.savedChars >= config.folding.minSavingsChars)
  assert.ok(['planned', 'planned-below-target'].includes(planned.diagnostics.reason))
})

test('turns with nothing large enough produce no plan', () => {
  const { events, results } = session(10, 400)
  const meta = fold(events)
  const planned = planCompaction(meta, measurement(results, 100), config)
  assert.ok(planned.diagnostics.totalTokens < config.watermark.highWatermarkTokens)
  assert.deepEqual(planned.plan.ops, [])
})

test('a session shorter than the protected tail is left untouched', () => {
  // Protection is measured in steps, so three steps are inside the four-step
  // tail: a short session has nothing cold enough to fold, which is exactly what
  // keeps a 27K single-turn task at zero compactions.
  const { events, results } = session(3, 16_000)
  const meta = fold(events)
  const planned = planCompaction(meta, measurement(results, 12_000), config)
  assert.deepEqual(planned.plan.ops, [])
  assert.equal(planned.diagnostics.reason, 'no-foldable-run')
})

/** One user turn with `steps` assistant steps, each followed by a large result. */
function singleTurn(steps, chars = 16_000, rereadFrom = undefined) {
  const events = [{ type: 'turn/start', seq: 1, data: { turn: 1 } }]
  const results = []
  let seq = 2
  for (let step = 1; step <= steps; step += 1) {
    const reread = rereadFrom !== undefined && step >= rereadFrom
    const command = reread ? 'shared-command' : `command-${step}`
    const callId = `c${step}`
    events.push({
      type: 'assistant/message',
      seq: seq++,
      data: { turn: 1, step, message: { role: 'assistant', content: [{ type: 'text', text: `step ${step}` }] } },
    })
    events.push({
      type: 'tool/call',
      seq: seq++,
      data: { turn: 1, step, callId, name: 'bash', arguments: JSON.stringify({ command }) },
    })
    const resultSeq = seq++
    events.push({
      type: 'tool/result',
      seq: resultSeq,
      data: { turn: 1, step, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'z'.repeat(chars) }] } },
    })
    results.push({ seq: resultSeq, step })
  }
  return { events, results }
}

test('inside a single user turn the tail steps stay protected', () => {
  // Ten steps in ONE turn: turn-based protection pins nothing here, which is the
  // regression that produced a 1.4M-token read/fold/re-read loop on needle-head.
  const { events, results } = singleTurn(10)
  const meta = fold(events)
  const planned = planCompaction(meta, measurement(results, 4_000), config)
  assert.equal(planned.plan.ops.length, 1)
  const [op] = planned.plan.ops
  const firstProtected = results[results.length - config.folding.protectedTailSteps].seq
  assert.ok(op.end < firstProtected, `span must end before the protected tail, got end=${op.end} firstProtected=${firstProtected}`)
})

test('a re-read resource is pinned permanently, across folds and steps', () => {
  const { events, results } = singleTurn(10, 16_000, 1)
  // Every step re-reads `shared-command`, so the key is pinned after step 2 and
  // no span may ever contain one of its copies again.
  const meta = fold(events)
  const pinnedSeqs = new Set(results.map(({ seq }) => seq))
  const planned = planCompaction(meta, measurement(results, 4_000), config)
  for (const op of planned.plan.ops) {
    for (const seq of pinnedSeqs) assert.ok(seq < op.start || seq > op.end, `pinned seq ${seq} must not be inside [${op.start}, ${op.end}]`)
  }
})

test('the compaction budget is a hard circuit breaker', () => {
  const { events, results } = singleTurn(10)
  const meta = { ...fold(events), compactionCount: config.folding.maxCompactions }
  const planned = planCompaction(meta, measurement(results, 4_000), config)
  assert.deepEqual(planned.plan.ops, [])
  assert.equal(planned.diagnostics.reason, 'compaction-budget')
})

test('loss case 1: a mid-span conclusion is never truncated under default settings', () => {
  // The historical fixture truncated an 815-char output to head/tail 70 and lost
  // the middle conclusion. Under the shipped defaults an 815-char node is below
  // `minFoldChars` and the truncate window is 1200/800, so nothing removes it.
  const conclusions = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    {
      type: 'tool/result',
      seq: 2,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: `${'P'.repeat(400)}\nCONCLUSION: the bottleneck is the string builder in the hot path.\n${'Q'.repeat(400)}` }] },
      },
    },
    { type: 'assistant/message', seq: 3, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'noted' }] } } },
  ]
  const meta = fold(conclusions)
  const measured = { logRevision: 1, baseline: { kind: 'none', tokens: 0 }, surfaceDeltaTokens: 0, totalTokens: 60_000, surfaceTokens: 60_000, nodes: [{ seq: 2, tokens: 50_000, heuristicTokens: 50_000 }] }
  assert.ok(meta.nodes[0].chars < config.folding.minFoldChars, 'the 815-char output is below the fold threshold')
  assert.deepEqual(projectCompactionPlan(meta, measured, config).ops, [])
})

test('loss case 2: an exact command in the active tail stays out of the span', () => {
  // The historical fixture summarized a range whose last message held
  // `curl -X POST ...` and kept only its first 120 chars. The active tail steps
  // are protected, so a command in the newest steps is not inside any span.
  const { events, results } = singleTurn(8)
  const meta = fold(events)
  const planned = planCompaction(meta, measurement(results, 4_000), config)
  const newest = results[results.length - 1].seq
  for (const op of planned.plan.ops) assert.ok(!(newest >= op.start && newest <= op.end), 'the newest step is protected')
})

test('a resource folded to its budget is excluded from later spans', () => {
  const { events, results } = singleTurn(10)
  const meta = {
    ...fold(events),
    foldedResourceCounts: Object.fromEntries(results.map(({ seq }) => [`bash:command-${seq}`, 0])),
  }
  // Mark every key at the per-resource limit: nothing may be emitted.
  const exhausted = { ...meta, foldedResourceCounts: { ...meta.foldedResourceCounts } }
  for (const node of exhausted.nodes) {
    if (node.resourceKey !== undefined) exhausted.foldedResourceCounts[node.resourceKey] = config.folding.maxFoldsPerResource
  }
  const planned = planCompaction(exhausted, measurement(results, 4_000), config)
  assert.deepEqual(planned.plan.ops, [])
  assert.equal(planned.diagnostics.reason, 'no-foldable-run')
})

test('the plan is a pure function of metadata, measurement and config', () => {
  const { events, results } = session(10, 16_000, [1, 2])
  const meta = fold(events)
  const measured = measurement(results, 4_000)
  assert.deepEqual(projectCompactionPlan(meta, measured, config), projectCompactionPlan(meta, measured, config))
  // A replay of the same log folds the same metadata, hence the same plan.
  assert.deepEqual(fold(events), meta)
})

test('a cursor at the end of the surface yields no plan', () => {
  const { events, results } = session(10, 16_000)
  const meta = { ...fold(events), cursorSeq: results[results.length - 1].seq }
  assert.deepEqual(projectCompactionPlan(meta, measurement(results, 4_000), config).ops, [])
})
