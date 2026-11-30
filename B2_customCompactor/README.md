# @local/dsh-custom-compaction

[中文](./README.md) | [English](./README.en.md)

为 DeepSeek Harness 提供的可插拔多策略上下文压缩，构建在官方 `BasicCompactionEngine` 接缝之上。它加入三种策略——工具输出截断、重复内容去重、历史摘要——同时让决策层保持为纯的、可恢复一致的会话投影，让执行层保持为官方 `compactSurfaceRegion` 事务。

## 架构

```
bench/            量化：A/B 运行器、事实召回、损失归因
   ↑
src/executor.ts   执行层：读取 CompressPlan → compactRegion（compactSurfaceRegion）
   ↑
src/plan-*.ts     决策层：sessionProjections 折叠 CompressPlan（纯）
   ↑
src/strategies/   策略层：truncate / dedupe / summarize-range（纯，→ CompressOp）
   ↑
官方层            compaction/* 事件 + surfaceOp: { op: 'replace' }
```

* **决策是纯的**——`compress-plan` 会话投影的折叠函数 `src/plan-fold.ts` 的 `applyCompressPlan(state, event, config)` 只读取事件与注册时捕获的配置：无 IO、无时钟、无随机、无 LLM、不触碰 `ctx`。无关事件返回同一状态引用。重放日志会折叠出逐字节一致的计划（见 `test/plan-projection.test.mjs`）。
* **执行统一走 `compactSurfaceRegion`**——每个操作（无模型或 LLM）都运行 `engine.compactRegion(start, end, agent, signal)`，因此日志保持同构：`compaction/start → compaction/summary → compaction/end` + 一条带 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的 `user/message`。不新增任何持久事件类型。
* **LLM 只出现在 `summarize()` 中**——子类覆盖官方钩子。无模型操作以确定性替换短路；`summarize-range` 落到基类 LLM 摘要器。

## 配置

```yaml
# 强开关：完全不加载
- id: custom-compaction
  name: '@local/dsh-custom-compaction'
  disabled: true
```

```yaml
# 弱开关：加载但不自动触发，保留手动 /compact
- id: custom-compaction
  name: '@local/dsh-custom-compaction'
  config:
    auto: false
    strategies: ['truncate', 'dedupe', 'summarize']
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `auto` | `true` | 强 A/B 开关；`false` 关闭步骤前执行器 |
| `strategies` | 全部三种 | 启用的策略集合 |
| `truncate.maxChars` / `headChars` / `tailChars` | `4000` / `1200` / `800` | 工具输出窗口 |
| `dedupe.minDuplicateChars` | `400` | 参与去重的最小归一化长度 |
| `summarize.thresholdRatio` / `retainRatio` | `0.8` / `0.16` | 上下文窗口占比 |

`inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']`。由于本插件是 `BasicCompactionEngine` 的子类，它也在自己的上下文里提供 `ctx.compaction`，`/compact` 可通过继承的 `compactNow` 继续工作；这在预设（preset）下的具体含义见下文「安装与激活」。

### 一键 A/B 切换

`ab/` 下两个覆盖层只改 `config.auto`，其余完全相同，因此这一对构成真正的 A/B：

```bash
dsh web --patch ./B2_customCompactor/ab/compaction.off.patch.yml   # 压缩关
dsh web --patch ./B2_customCompactor/ab/compaction.on.patch.yml    # 压缩开
```

## 安装与激活

```bash
# 在 profile 中登记：package.json 依赖 + dsh.profile.bundles 行
dsh plugin --profile web add F:/2_Prjs/ZSDSH/dsh_plugins/plugins/B2_customCompactor
```

以这种方式安装后，该行就是一个普通的 profile 插件包：设置 → 插件会以 `locale/en.json` / `locale/zh.json` 中的标题与描述列出它，显示其 fiber 阶段，并可以启用或禁用。仅用 `--patch <path>/cordis.patch.yml` 挂载也能加载引擎，但 patch 挂载的行从不进入 profile 插件包列表，因此插件页面根本不会显示它们——一个不可见却在运行的插件。需要检查或在 UI 中做 A/B 时，请使用插件包方式。切勿两者并用：同 `id` 的 patch 行会与插件包行冲突，并把它标为只读。

`auto: false`（弱开关）与 `disabled: true`（强开关）都是配置/行覆盖，因此应写入 profile 自己的 `cordis.patch.yml`，并指向 `id: custom-compaction`。

在判断引擎是否生效之前，这层组合有两个性质值得了解：

* 引擎注册的是根级 `ctx.compaction`；每个随附的智能体预设都会用 `@deepseek-ai/dsh-compaction-basic` 挂载自己隔离的 `compaction` 组。因此步骤前执行器对预设智能体仍然生效（已验证：它替换了表面区节点并报告 `saved`/`ratio`），而预设内的 `/compact` 仍到达该预设的基础引擎。要替换预设自己的引擎，需要覆盖该预设行的 `config.plugins`，而非本行。
* 实际加载的是 `lib/`，不是 `src/`。修改 `src/` 后需重新运行 `node build.mjs`，否则正在运行的宿主会继续使用旧构建。

## 构建、测试与基准

```bash
node build.mjs                       # 由 src/*.ts 生成 lib/*.js（TypeScript transpileModule）
node test/plan-projection.test.mjs   # 恢复一致性单元测试
node bench/runner.mjs                # 确定性 A/B：11 个夹具、事实召回、损失案例
node bench/live/run.mjs              # 实时 A/B：12 个真实任务 × 2 条臂（约 10 分钟，真实 token）
```

`build.mjs` 从相邻的 `deepseek-harness` 检出（或 `DSH_TYPESCRIPT_DIR`）加载编译器；插件自身没有 `node_modules`。测试与基准导入已构建的 `lib/`，因此能在任何有 Node 的环境运行——包括已安装的 `node_modules` 副本（Node 拒绝在其中剥离 TypeScript 类型）——并且检查的就是实际交付产物。修改 `src/` 后请重新构建。

`zod` 就属于这类宿主包：链接进来的插件没有 `node_modules` 可解析裸 `zod`，因此 `src/plan-projection.ts` 从已安装压缩后端的位置 require 它（`createRequire(import.meta.resolve(...))`），这也让投影 schema 保持在宿主唯一的 zod 实例上。

## 量化

`src/metrics.ts` 使用 `ctx.tokenMeter.measure(session).totalTokens` 报告 `before` / `after` / `saved` / `savedRatio`（该维度为路由计价 `tokens`；A/B 固定此维度）。每次 `surfaceOp: replace` 都会记录未变化前缀长度与必需的缓存权衡：失效 ≈ 未变化前缀 × 写入单价，节省 ≈ 单轮缩减 × 剩余轮数，盈亏平衡点 = 重建成本 / 单轮节省。

`bench/` 随附 11 个确定性夹具（4 个长上下文召回、3 个多文件聚合——含一个“本不该动手”的短上下文案例、4 个工具输出依赖）。其中两个刻意设计成让策略丢失事实；`bench/loss-cases.md` 报告了两例及其违规的 `CompressOp` 与参数。

## 实测 A/B 结果

`bench/live/` 是 A/B 需求的固定任务集：12 个真实任务由真实 harness 执行，每个任务一个客观判定，一键切换（`ab/compaction.off.patch.yml` 对 `ab/compaction.on.patch.yml`，仅差 `config.auto`）。最近一次完整运行（2026-11-29，12 任务 × 2 条臂，原始记录见 `bench/live/RESULTS.md`）：

| 臂 | 通过 | prompt | 全价未命中 | 缓存读取 | 命中率 | 输出 | 压缩事件 |
|---|---|---|---|---|---|---|---|
| off | 12/12 | 869 967 | 136 911 | 733 056 | 84.3% | 17 836 | 0 |
| on | 12/12 | 1 203 920 | 121 168 | 1 082 752 | 89.9% | 52 740 | 93 |

成功率持平；全价输入下降 11.5%，而总 prompt 上升 38%——因为替换节点会使缓存前缀失效，模型需要在更多步骤中重建上下文。它赢在长时间多步骤运行（`code-edit` 303 226 → 161 352，`history-recall` 127 095 → 29 637），输在一次大读取被截断后必须重读时（`needle-mid` 26 998 → 120 775）。确定性基准仍报告 9/11 成功、87.2% token 节省，以及两个已归因的损失案例。

## 局限与调参

* **替换节点会导致缓存前缀失效。** 被替换表面区节点之前的前缀仍可命中，但从该节点起必须重建；长多步骤会话因此受益，而一次性大读取被截断后需要重读时反而变慢。每次替换的代价在 `metrics.ts` 的 `cache` 观测中量化。
* **短会话不建议开启自动触发。** 会话短时压缩收益有限、重建成本占比更高：可调小 `truncate.maxChars`（少截断）或调高 `summarize.thresholdRatio`（更晚触发摘要），也可直接设 `config.auto: false` 只用投影记录计划。
* 信息损失是可观测而非可消除的：`bench/loss-cases.md` 与 `bench/live/RESULTS.md` 记录了构造用例与真实运行中的丢失情形。

## 验收清单

* [x] `apply` 无 IO/时钟/LLM；无关事件返回同一引用（`test/`）。
* [x] 三个策略文件都是纯 `(events, measurement, config) → CompressOp[]`。
* [x] `summarize-range` 委托区间选择；配对检查使用官方 `toolPairingBalancedBefore`/`After` 导出。
* [x] 执行经 `compactSurfaceRegion`（成对的 `compaction/start`/`end`）。
* [x] 恢复重放折叠出逐字节一致的计划（单元测试）。
* [x] `metrics.ts` 报告 4 项指标与缓存权衡说明。
* [x] ≥10 个基准任务，含 2 个有害场景。
* [x] ≥2 个带归因的信息损失案例。
* [x] `auto:false` / `auto:true` 两遍脚本（`bench/runner.mjs`）。
* [x] 不新增持久事件类型；节点 0 处的 `system/message` 永不进入区间。

## 关于已安装 API 的说明（已对照 dsh 0.2.2-rc.5 验证）

`@deepseek-ai/dsh-compaction-basic` 的运行时入口只导出 `BasicCompactionEngine`；`selectCompactableRange`、`validateSurfaceRegion` 与 `compactSurfaceRegion` 仅存在于未随包发布的 `.ts` 源码中。因此：

* 区间选择（`src/range.ts`）镜像已文档化的 `selectCompactableRange` 算法，并把工具调用/结果配对检查委托给官方 `toolPairingBalancedBefore` / `toolPairingBalancedAfter` 导出——边界检查绝不重新实现；
* 官方 `compactSurfaceRegion` 通过继承的 `BasicCompactionEngine.compactRegion` 复用，绝不重新实现。

投影状态比公开的 `{ ops }` 计划更丰富：它携带折叠私有的 `dedupeSeen` 表（增量去重的簿记）。执行器只读取 `state.ops`。

## 许可证

MIT，见仓库根目录 [LICENSE](../LICENSE)。
