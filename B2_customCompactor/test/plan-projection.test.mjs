/**
 * Fold tests: the projection state is structural metadata, folded purely.
 *
 * Runs against the built `lib/` so it also verifies the shipped artifact.
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { applyCompressPlan, initCompressPlanState } from '../lib/plan-fold.js'
import { rereadPins } from '../lib/metadata.js'

/** Minimal durable event. */
function event(type, seq, data, extra = {}) {
  return { type, seq, data, ...extra }
}

/** A tool call/result pair for a read of `path`. */
function readPair(callId, seqCall, seqResult, path, turn, text) {
  return [
    event('tool/call', seqCall, { turn, step: 1, callId, name: 'read', arguments: JSON.stringify({ path }) }),
    event('tool/result', seqResult, { turn, step: 1, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] } }),
  ]
}

/** Fold a list of events. */
function fold(events) {
  let state = initCompressPlanState()
  for (const item of events) state = applyCompressPlan(state, item)
  return state
}

test('records turns, node sizes and resource keys', () => {
  const big = 'x'.repeat(5000)
  const state = fold([
    event('turn/start', 1, { turn: 1 }),
    ...readPair('c1', 2, 3, 'data/a.log', 1, big),
    event('turn/start', 4, { turn: 2 }),
    event('assistant/message', 5, { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
  ])
  const meta = state.metadata
  assert.equal(meta.schemaVersion, 3)
  assert.equal(meta.turnCount, 2)
  assert.equal(meta.nodes.length, 2)
  assert.deepEqual(meta.nodes.map((node) => node.seq), [3, 5])
  assert.equal(meta.nodes[0].kind, 'tool-result')
  assert.equal(meta.nodes[0].resourceKey, 'read:data/a.log')
  assert.equal(meta.nodes[0].chars, 5000)
  assert.equal(meta.nodes[1].kind, 'assistant-message')
  assert.equal(meta.occurrences['read:data/a.log'].length, 1)
  assert.equal(meta.resourceReadCounts['read:data/a.log'], 1)
  assert.deepEqual(meta.pinnedResourceKeys, [], 'one read does not pin')
})

test('a resource read again in a later turn pins its newest copy', () => {
  const state = fold([
    event('turn/start', 1, { turn: 1 }),
    ...readPair('c1', 2, 3, 'data/a.log', 1, 'first'),
    event('turn/start', 4, { turn: 2 }),
    ...readPair('c2', 5, 6, 'data/a.log', 2, 'second'),
  ])
  const pins = rereadPins(state.metadata)
  assert.deepEqual(Object.keys(pins), ['read:data/a.log'])
  assert.equal(pins['read:data/a.log'], 6, 'the newest copy is pinned, the earlier one stays foldable')
  assert.deepEqual(state.metadata.pinnedResourceKeys, ['read:data/a.log'])
})

test('a second read pins the key even inside one user turn', () => {
  // Turn-based pinning used to miss this: a single-turn task re-reading a file
  // never crossed a turn boundary, so nothing was pinned and the fresh copy was
  // folded away on the next step.
  const state = fold([
    event('turn/start', 1, { turn: 1 }),
    ...readPair('c1', 2, 3, 'data/a.log', 1, 'first'),
    event('assistant/message', 4, { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'step 1' }] } }),
    ...readPair('c2', 5, 6, 'data/a.log', 1, 'second'),
  ])
  assert.equal(state.metadata.resourceReadCounts['read:data/a.log'], 2)
  assert.deepEqual(state.metadata.pinnedResourceKeys, ['read:data/a.log'])
  assert.equal(rereadPins(state.metadata)['read:data/a.log'], 6)
})

test('a replacement keeps the read ledger and counts the compaction', () => {
  const state = fold([
    event('turn/start', 1, { turn: 1 }),
    ...readPair('c1', 2, 3, 'data/a.log', 1, 'payload'),
    event('user/message', 7, { role: 'user', content: [{ type: 'text', text: 'summary node' }] }, {
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 },
    }),
  ])
  const meta = state.metadata
  assert.equal(meta.lastCompactedSeq, 3)
  assert.equal(meta.cursorSeq, 3)
  assert.equal(meta.nodes.length, 0, 'nodes at or before the replaced range leave the surface')
  assert.equal(meta.resourceReadCounts['read:data/a.log'], 1, 'the ledger is not pruned with the nodes')
  assert.equal(meta.compactionCount, 1)
  assert.equal(meta.foldedResourceCounts['read:data/a.log'], 1)
})

test('an irrelevant event keeps the state reference', () => {
  const state = fold([event('turn/start', 1, { turn: 1 })])
  const same = applyCompressPlan(state, event('turn/end', 2, { turn: 1, reason: { kind: 'completed' } }))
  assert.equal(same, state)
})

test('replaying the same log folds byte-identical metadata', () => {
  const events = [
    event('turn/start', 1, { turn: 1 }),
    ...readPair('c1', 2, 3, 'data/a.log', 1, 'x'.repeat(4500)),
    event('turn/start', 4, { turn: 2 }),
    ...readPair('c2', 5, 6, 'data/a.log', 2, 'y'.repeat(4500)),
  ]
  assert.deepEqual(fold(events).metadata, fold(events).metadata)
})
