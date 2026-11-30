/**
 * 多策略压缩插件的公共词汇表。
 *
 * `CompressOp` 是纯决策单元：`compress-plan` 投影折叠它，执行器再通过官方
 * `compactSurfaceRegion` 事务落地。投影无 IO/时钟/随机源，重放同一日志必须折叠出
 * 逐字节一致的计划。
 *
 * @module @local/dsh-custom-compaction/types
 */
export {};
