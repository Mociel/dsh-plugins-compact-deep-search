[中文](./README.md) | [English](./README.en.md)

# @local/dsh-custom-compaction

基于官方 `BasicCompactionEngine` 接缝的多策略上下文压缩：工具输出截断、重复内容去重、
历史区间摘要。决策层是一个纯粹的 `compress-plan` 会话投影，因此 resume 后重放同一份日志
会折叠出逐字节一致的计划；执行层复用官方 `compactSurfaceRegion` 事务，日志形状不变。

## Architecture

```
bench/            量化：A/B 跑分、事实召回、信息损失归因
   ↑
src/executor.ts   执行层：一个计划 → compactRegion（compactSurfaceRegion）
   ↑
src/plan.ts       决策层：基于元数据 + 测量快照的纯函数规划器
   ↑
src/metadata.ts   历史折叠：turn、节点体积、资源键、压缩标记
   ↑
official layer    compaction/* 事件 + surfaceOp: { op: 'replace' }
```

* **折叠只记结构** —— `src/metadata.ts` 的 `applyFoldEvent(metadata, event)` 只读事件：
  无 IO、无时钟、无随机、无模型、不碰 `ctx`，也不保存消息正文。无关事件返回同一引用；
  重放同一份日志折叠出逐字节一致的元数据（见 `test/plan-projection.test.mjs`）。
* **决策是纯函数** —— `src/plan.ts` 的
  `projectCompactionPlan(metadata, measurement, config)` 最多返回一个
  `summarize-range` op。token 数由入参测量快照提供，这也是决策无法放进逐事件折叠的原因。
* **执行统一走 `compactSurfaceRegion`** —— 该区间调用
  `engine.compactRegion(start, end, agent, signal)`，日志保持
  `compaction/start → compaction/summary → compaction/end` 形状，并追加一条带
  `surfaceOp: { op: 'replace', startSeq, endSeq }` 的 `user/message`，不引入新的持久事件类型。
* **压缩不花模型调用** —— `summarize()` 用确定性摘要替换区间（每条消息一行、有总预算），
  重放会话折叠出的文本完全一致。

### Decision pipeline

1. **读取标记。** `lastCompactedSeq` / `cursorSeq` / `compactionCount` 由折叠记录；游标是「已评估到」的最远
   seq，即使这一轮没折叠也会推进。
2. **熔断。** 已替换 `folding.maxCompactions` 次（默认 8）→ 直接 No-Op；某 resourceKey 已被折叠
   `folding.maxFoldsPerResource` 次（默认 2）→ 该资源不再进入任何区间。
3. **水位线门控。** 总压力低于 `watermark.highWatermarkTokens`，或自上次压缩以来新增不足
   `watermark.stepDeltaTokens`，直接 No-Op。
4. **免疫区（按 Step，不按用户轮次）。** 从节点尾部向前倒推，保护最近 `folding.protectedTailSteps`
   个 Step（一个 assistant 响应 + 它触发的 tool_result），并至少覆盖尾部 `folding.tailProtectTokens`
   token；同一 resourceKey 累计读取 ≥2 次即进入**永久** Pinned 集合，之后该 key 的任何副本都不可折叠。
   单用户轮任务（一个 prompt 跑完整个任务）同样成立——旧实现按 turn 数保护，在这种任务里保护不到任何节点。
5. **连续前缀折叠。** 从游标向后，连续的可折叠节点（非 Pinned、且不小于 `folding.minFoldChars`）组成 run；
   run 对齐到完整 Step，达到 `folding.minSavingsChars` 时作为一个区间输出。
   **Pinned 与小节点是跳过而不是终止** —— 遇到第一个 Pinned 就停会让游标永久卡死。
   按整 Step 对齐则保证一次工具调用与其结果落在同一区间。

## Configuration

```yaml
# 强开关：完全不加载
- id: custom-compaction
  name: '@local/dsh-custom-compaction'
  disabled: true
```

```yaml
# 弱开关：加载但不自动触发，手动 /compact 仍可用
- id: custom-compaction
  name: '@local/dsh-custom-compaction'
  config:
    auto: false
    strategies: ['truncate', 'dedupe', 'summarize']
```

## 终端日志

插件把决策过程直接写到终端（`console.log`；无头 profile 默认没有挂载 logger-console，`ctx.logger` 不落终端），同时保留 `ctx.logger` 记录：

```text
[compaction] mounted auto=true strategies=truncate,dedupe,summarize watermark=32000 stepDelta=24000 target=16000 pinRereads=true tailSteps=4 tailTokens=16000 minFoldChars=4000 minSavings=2000 maxCompactions=8 maxFoldsPerResource=2 traceLog=...
[compaction] meter session=<id> turn=1 tokens=13241 watermark=32000 reason=below-high-watermark
[compaction] decision session=<id> tokens=... sinceFold=... watermark=32000 reason=planned ops=2
[compaction] done session=<id> ops=2 tokens=41000→15000 saved=26000 (63.4%) cache-invalidated-prefix≈12000 tokens
```

- `mounted`：开关状态（`auto`）、水位与折叠参数；强开关关闭时整行不出现，弱开关显示 `auto=false`。这里同时打印 `pinRereads`、保护尾与可折叠节点门槛，便于现场判断“为什么不压”。
- `meter`：每轮结束求值一次，证明插件在后台计算水位；`reason=below-high-watermark` 表示尚未达到阈值。
- `decision` / `done`：只在确实产生压缩操作时出现，给出 `before → after` 与缓存失效前缀，作为“压缩发生过”的证据。
- 逐操作细节只写入临时 trace 文件（`tmpdir()/dsh-custom-compaction.log`），不刷终端。

> 两个常见“看起来没压”的原因：`folding.pinRereads=true` 时，同一文件被 offset 分段多次读取会被永久 Pin，`runs` 会一直是 0；用 patch 层只覆盖 `watermark`/`folding` 而不写 `strategies` 时，`strategies` 会退化为空数组并得到 `strategy-disabled`。`Config` schema 已给 `auto`/`strategies` 补默认值，但仍建议完整写出。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `auto` | `true` | 强 A/B 开关；`false` 不安装 pre-step 执行器 |
| `strategies` | 三项全开 | 必须包含 `summarize`，规划器才会输出区间 |
| `truncate.maxChars` / `headChars` / `tailChars` | `4000` / `1200` / `800` | 摘要预算 / 保留窗口 |
| `watermark.highWatermarkTokens` | `32000` | 允许折叠所需的总压力 |
| `watermark.stepDeltaTokens` | `24000` | 距上次压缩所需的新增 surface |
| `watermark.targetPostCompactTokens` | `16000` | 选择区间时瞄准的折叠后压力 |
| `folding.protectedTailSteps` | `4` | 尾部原样保留的 **Step** 数（一个 assistant 响应 + 它的工具结果）；与用户轮次无关 |
| `folding.tailProtectTokens` | `16000` | 尾部至少保留的 token 预算（与步数取并集） |
| `folding.minFoldChars` | `4000` | 可折叠节点的最小字符数 |
| `folding.minSavingsChars` | `2000` | 一个区间至少要释放的字符数 |
| `folding.pinRereads` | `true` | 同一资源累计读取 ≥2 次即**永久** Pin 该 resourceKey |
| `folding.maxCompactions` | `8` | 单个会话的最大替换次数（熔断） |
| `folding.maxFoldsPerResource` | `2` | 同一 resourceKey 被折叠的上限，超过后排除 |
| `dedupe.minDuplicateChars` / `summarize.*` | `400` / `0.8` / `0.16` | 为兼容保留；折叠由区间管线决定，区间内的重复内容随区间一并折叠 |

`inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']`（本插件是
`BasicCompactionEngine` 子类，因此在自身上下文里同时提供 `ctx.compaction`，继承来的
`compactNow` 让 `/compact` 继续可用；预设下的含义见
[Install and activation](#install-and-activation)）。

## Install and activation

```bash
# 注册进 profile：package.json 依赖 + dsh.profile.bundles 行
dsh plugin --profile web add F:/2_Prjs/ZSDSH/dsh_plugins/plugins/B2_customCompactor
```

这样安装后它就是普通 profile bundle：「设置 → 插件」会列出它（标题与描述来自
`locale/en.json` / `locale/zh.json`），显示 fiber 状态，可一键启用/停用。裸
`--patch <path>/cordis.patch.yml` 也能加载，但 patch 行不会进入 bundle 列表，插件页完全
看不到它 —— 一个「在跑但看不见」的插件。要在 UI 里检查或做 A/B，就用 bundle 方式。
两者不要同时用：同 id 的 patch 行会与 bundle 行冲突并把它标成只读。

`auto: false`（弱开关）与 `disabled: true`（强开关）都是配置/行覆盖，写进 profile 自己的
`cordis.patch.yml`，目标 `id: custom-compaction`。

有两点值得先知道再看「引擎到底有没有生效」：

* 引擎注册的是根上下文的 `ctx.compaction`；每个内置预设都自带一套隔离的 `compaction` 组
  （官方 `compaction-basic`）。所以 pre-step 执行器对预设内 agent 生效（已验证：它会替换
  surface 节点并报告 `saved` / `ratio`），而预设内 `/compact` 仍走那套预设自己的 basic
  引擎。要让 `/compact` 也换成它，需要覆盖预设行的 `config.plugins`，而不是这一行。
* 运行的是 `lib/`，不是 `src/`。改了 `src/` 必须重新 `node build.mjs`，否则宿主继续跑旧构建。

## Build, test, bench

```bash
node build.mjs                       # src/*.ts → lib/*.js（TypeScript transpileModule）
node test/plan-projection.test.mjs   # 折叠：resume 一致性
node test/project-compaction-plan.test.mjs  # 规划器：水位线、免疫区、跳过式折叠
node bench/runner.mjs                # 确定性 A/B：11 个 fixture、事实召回、损失归因
node bench/live/run.mjs              # live A/B：12 个真实任务 × 2 臂（约 10 分钟、真实 token）
```

`build.mjs` 从相邻的 `deepseek-harness` 检出（或 `DSH_TYPESCRIPT_DIR`）加载编译器；插件自身
没有 `node_modules`。测试与 bench 都 import 构建产物 `lib/`，因此在任何能跑 Node 的地方都能
执行 —— 包括安装后的 `node_modules` 副本，而 Node 在那里拒绝剥离 TypeScript 类型 —— 同时
验证的正是真正发布出去的产物。改完 `src/` 记得重新构建。

`zod` 属于宿主提供的包：link 进来的插件没有 `node_modules` 可解析裸 `zod`，因此
`src/plan-projection.ts` 从已安装的 compaction 后端位置
（`createRequire(import.meta.resolve(...))`）取它，同时保证投影 schema 与宿主共用同一个
zod 实例。

## Quantification

`src/metrics.ts` 报告 `before` / `after` / `saved` / `savedRatio`，基于
`ctx.tokenMeter.measure(session).totalTokens`（route 计价；A/B 固定这一维）。每次
`surfaceOp: replace` 都记录未变前缀长度与必须说明的缓存取舍：失效成本 ≈ 未变前缀 × 写入
单价，收益 ≈ 每轮减少量 × 剩余轮数，盈亏平衡 = 重建成本 / 每轮收益。

`bench/` 提供 11 个确定性 fixture（4 个长上下文召回、3 个跨文件聚合含一个「本不该动手」的
短上下文场景、4 个工具输出依赖）。其中两个被设计成会让策略丢事实；`bench/loss-cases.md`
给出了两个案例、对应的 `CompressOp` 与参数。

`bench/live/` 是 A/B 要求的固定任务集：12 个真实任务、由真实 harness 执行、每任务一个客观
判据、一键开关（`ab/compaction.off.patch.yml` 与 `on.patch.yml` 只差 `config.auto`）。
最近一次完整运行见 `bench/live/RESULTS.md`。

## Acceptance checklist

* [x] `apply` 无 IO/时钟/LLM；无关事件返回同一引用（`test/`）。
* [x] 决策是 `(metadata, measurement, config) → CompressPlan` 的纯函数，重放一致。
* [x] 水位线门控、免疫区、连续前缀折叠、跳过 Pinned 均有单测覆盖。
* [x] 折叠只存结构（turn、字符数、资源键、标记），不存正文。
* [x] 执行走 `compactSurfaceRegion`（`compaction/start`/`end` 成对）。
* [x] `metrics.ts` 报告 4 个指标 + 缓存取舍解释。
* [x] 至少 10 个 bench 任务，含 2 个有害场景。
* [x] 至少 2 个信息损失案例并给出归因。
* [x] 尾部保护按 Step 计量（单用户轮任务同样生效）、重读资源永久 Pin、压缩熔断与单资源折叠上限均有单测。
* [x] `auto:false` / `auto:true` 两臂脚本（`bench/live/run.mjs`）。
* [x] 不新增持久事件类型；区间不含 `system/message` @ node 0。

## Notes on the installed API (verified against dsh 0.2.2-rc.5)

`selectCompactableRange`、`validateSurfaceRegion`、`compactSurfaceRegion` 只存在于未发布的
`.ts` 源码里。因此：

* 区间选择（`src/plan.ts`）按「完整 turn」对齐，并用官方
  `toolPairingBalancedBefore` / `toolPairingBalancedAfter` 做配对校验 —— 边界检查不重写；
* 官方 `compactSurfaceRegion` 通过继承来的 `BasicCompactionEngine.compactRegion` 复用，
  从不重写。

投影元数据只保存结构：`nodes`（seq/turn/kind/chars/资源键）、`occurrences`、`calls`、
`lastCompactedSeq`、`cursorSeq`。执行器只读规划器产物。
