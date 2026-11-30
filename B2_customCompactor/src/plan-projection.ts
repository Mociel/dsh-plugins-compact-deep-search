/**
 * `compress-plan` 的 ProjectionDefinition：只回答「压缩什么、用哪个策略」。`apply` 即
 * `plan-fold.ts` 的纯折叠；`summarize-range` 需要计量与会话信息，稍后由执行器产出。
 *
 * @module @local/dsh-custom-compaction/plan-projection
 */

import { createRequire } from 'node:module'
import type { ZodType } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { applyCompressPlan, initCompressPlanState } from './plan-fold.ts'
import type { CompressPlanState } from './plan-fold.ts'
import type { ResolvedMultiStrategyConfig } from './types.ts'

/**
 * 宿主提供的 zod。本包从 profile 外部链接进来，自身目录没有 `node_modules`，裸 `zod`
 * 说明符无法解析；已安装的压缩后端总在投影注册表旁并依赖同一 zod，故从其位置 require
 * 得到宿主的唯一实例，而非第二份副本。
 */
const hostRequire = createRequire(import.meta.resolve('@deepseek-ai/dsh-compaction-basic'))
const { z } = hostRequire('zod') as typeof import('zod')

const seqSchema = z.number().int().nonnegative()

const truncateOpSchema = z.object({
  kind: z.literal('truncate-tool-output'),
  seq: seqSchema,
  head: z.number().int().nonnegative(),
  tail: z.number().int().nonnegative(),
})
const dedupeOpSchema = z.object({
  kind: z.literal('dedupe'),
  seqs: z.array(seqSchema),
  keep: seqSchema,
})
const summarizeOpSchema = z.object({
  kind: z.literal('summarize-range'),
  start: seqSchema,
  end: seqSchema,
})
const opSchema = z.discriminatedUnion('kind', [truncateOpSchema, dedupeOpSchema, summarizeOpSchema])

const stateSchema = z.object({
  ops: z.array(opSchema),
  dedupeSeen: z.record(z.string(), z.number()),
})

/** 构造宿主侧投影单元：`key='compress-plan'`、`stateVersion=1`，配置由闭包捕获以保持 `apply` 纯净。 */
export function createCompressPlanProjection(
  config: ResolvedMultiStrategyConfig,
): ProjectionDefinition<'compress-plan', CompressPlanState> {
  return {
    key: 'compress-plan',
    stateVersion: 1,
    stateSchema,
    init: () => initCompressPlanState(),
    apply: (state, event) => applyCompressPlan(state, event, {
      enableTruncate: config.strategies.has('truncate'),
      enableDedupe: config.strategies.has('dedupe'),
      truncate: config.truncate,
      dedupe: config.dedupe,
    }),
  }
}
