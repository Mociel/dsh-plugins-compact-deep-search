/**
 * 区间选择与操作 → 表面区跨度解析。
 *
 * 官方 `selectCompactableRange` 未随 `@deepseek-ai/dsh-compaction-basic` 运行时入口导出，
 * 仅存在于未发布的源码中；本模块逐字镜像该已文档化算法，并把配平边界检查委托给官方纯导出
 * `toolPairingBalancedBefore` / `toolPairingBalancedAfter`，绝不重新实现。
 *
 * @module @local/dsh-custom-compaction/range
 */

import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import type { CompressOp, SurfaceRange } from './types.ts'

/** 表面区节点 0 处的 `system/message`；不存在时为 `undefined`。 */
function systemHead(session: Session, headSeq: SessionSeq): SessionEvent | undefined {
  const head = session.eventAt(headSeq)
  return head !== undefined && head.type === 'system/message' ? head : undefined
}

/**
 * 官方 `selectCompactableRange` 的镜像：从首个非系统表面区节点起解析区间，保留计入计价的
 * 近期尾部，且绝不切分助手工具调用/结果配对。
 */
export function selectCompactableRange(
  session: Session,
  measurement: TokenMeasurement,
  retainTokens: number,
): { start: SessionSeq; end: SessionSeq } | null {
  const pricedNodes = measurement.nodes
  if (pricedNodes.length === 0) return null

  const surfaceNodes = session.surface.nodes
  if (
    surfaceNodes.length !== pricedNodes.length
    || surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)
  ) {
    throw new Error('compaction: token-meter surface does not match the current session surface')
  }

  const firstIdx = systemHead(session, surfaceNodes[0]!) === undefined ? 0 : 1

  let accumulated = 0
  let keepFromIdx = pricedNodes.length
  for (let index = pricedNodes.length - 1; index >= 0; index -= 1) {
    accumulated += pricedNodes[index]!.tokens
    keepFromIdx = index
    if (accumulated >= retainTokens) break
  }
  if (keepFromIdx <= firstIdx) return null

  while (keepFromIdx > firstIdx) {
    if (toolPairingBalancedBefore(session, surfaceNodes[keepFromIdx]!)) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null

  return { start: surfaceNodes[firstIdx]!, end: surfaceNodes[keepFromIdx - 1]! }
}

/** 解析某操作要替换的已平衡表面区跨度；返回 `null` 表示跳过。 */
export function resolveOpRange(session: Session, op: CompressOp): SurfaceRange | null {
  switch (op.kind) {
    case 'summarize-range':
      return { start: op.start, end: op.end }
    case 'truncate-tool-output':
      return resolveToolResultRange(session, op.seq)
    case 'dedupe':
      return resolveDedupeRange(session, op)
    default:
      return null
  }
}

/**
 * 包含 `seq` 的最小工具配对平衡跨度。一个步骤可能从单条助手消息发出多个工具调用，故非该
 * 步最后一个的结果自身既不平衡前也不平衡后：向前走到最近的平衡前切口、向后走到最近的
 * 平衡后切口，二者合起来即最小的合法替换跨度。
 */
function resolveBalancedRangeContaining(session: Session, seq: SessionSeq): SurfaceRange | null {
  const nodes = session.surface.nodes
  const idx = nodes.indexOf(seq)
  if (idx === -1) return null

  let startIdx = -1
  for (let i = idx; i >= 0; i -= 1) {
    if (toolPairingBalancedBefore(session, nodes[i]!)) {
      startIdx = i
      break
    }
  }
  if (startIdx === -1) return null

  let endIdx = -1
  for (let j = idx; j < nodes.length; j += 1) {
    if (toolPairingBalancedAfter(session, nodes[j]!)) {
      endIdx = j
      break
    }
  }
  if (endIdx === -1) return null

  return { start: nodes[startIdx]!, end: nodes[endIdx]! }
}

function resolveToolResultRange(session: Session, seq: SessionSeq): SurfaceRange | null {
  return resolveBalancedRangeContaining(session, seq)
}

function resolveDedupeRange(session: Session, op: Extract<CompressOp, { kind: 'dedupe' }>): SurfaceRange | null {
  const seq = op.seqs[op.seqs.length - 1]!
  return resolveBalancedRangeContaining(session, seq)
}
