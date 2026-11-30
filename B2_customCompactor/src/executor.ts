/**
 * 执行层：把 `CompressPlan` 落地为持久的压缩事务。
 *
 * 每个操作经继承的 `compactRegion` 执行一次官方 `compactSurfaceRegion` 事务，使日志保持
 * 同构（`compaction/start` → `compaction/summary` → `compaction/end` + `surfaceOp:
 * replace`），无模型与 LLM 支撑的操作恢复路径因此一致。
 *
 * @module @local/dsh-custom-compaction/executor
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import type { Session } from '@deepseek-ai/dsh-session'
import type { CompactionExecutorDeps, CompressPlan } from './types.ts'

/**
 * 按顺序执行计划中的每个操作，跳过已无法解析出平衡区间的操作。每个事务前后设置/清除
 * 当前操作，供引擎的 `summarize()` 产出正确的替换。
 */
export async function executePlan(
  deps: CompactionExecutorDeps,
  session: Session,
  agent: Agent,
  plan: CompressPlan,
  signal?: AbortSignal,
): Promise<CompactionResult[]> {
  const results: CompactionResult[] = []
  for (const op of plan.ops) {
    if (signal?.aborted) break
    const range = deps.resolveRange(session, op)
    if (range === null) continue
    deps.setActiveOp(op)
    try {
      results.push(await deps.compactRegion(range.start, range.end, agent, signal))
    } finally {
      deps.clearActiveOp()
    }
  }
  return results
}
