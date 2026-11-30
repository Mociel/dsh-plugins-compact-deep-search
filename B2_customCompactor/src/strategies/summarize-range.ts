/**
 * 摘要区间策略：挑选要摘要的闭区间表面区跨度。
 *
 * 区间选择完全委托官方算法（`selectCompactableRange`）；LLM 摘要本身不在这个纯层，
 * 它稍后在执行器的 `summarize()` 钩子中运行。
 *
 * @module @local/dsh-custom-compaction/strategies/summarize-range
 */

import type { Session } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import type { CompressOp } from '../types.ts'
import { selectCompactableRange } from '../range.ts'

/** 基于当前计量产出摘要区间操作；不存在安全区间时返回 `[]`。 */
export function planSummarizeRange(
  session: Session,
  measurement: TokenMeasurement,
  retainTokens: number,
): CompressOp[] {
  const range = selectCompactableRange(session, measurement, retainTokens)
  if (range === null) return []
  return [{ kind: 'summarize-range', start: range.start, end: range.end }]
}
