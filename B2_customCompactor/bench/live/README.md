[中文](./README.md) | [English](./README.en.md)

# Live A/B 任务集（压缩关 vs 开）

`bench/runner.mjs` 是确定性投影跑分：在合成对话上回放纯策略并报告事实覆盖。它快且可复现，
但「成功率」只是启发式代理 —— 没有模型、没有会话、没有 provider token，token 数也是
`字符数 ÷ 4`。

本目录补上另一半：**12 个真实任务，由真实 harness 执行，用客观判据判定**。

## 开关

两臂挂载同一个插件构建、模型路由与策略配置，只差一个键：

| 臂 | `config.auto` | overlay |
|---|---|---|
| `off` | `false` | `work/.overlays/off.patch.yml` |
| `on` | `true` | `work/.overlays/on.patch.yml` |

`run.mjs` 每次运行开始时从同一个模板生成两个 overlay，因此两者不可能漂移，路径也会打印出来。
`auto: false` 仍会注册纯 `compress-plan` 投影但不安装 `agent/pre-step` 执行器，因此不会有
任何替换；`auto: true` 在每一步之前应用计划。overlay 里同时禁用 base bundle 的
`compaction-basic` 行 —— 两个全局 `ctx.compaction` provider 会冲突，headless 根 agent 没有
可用来隐藏内置实现的作用域预设。

overlay 还把水位线调低（`highWatermarkTokens: 20000`、`stepDeltaTokens: 8000`）：
一次 bench 运行的 prompt 只有 1 万到 3 万 token，远低于出厂默认的 32K / 24K。这是两臂共享的
实验参数，不是臂间差异。

## 任务集

每个任务自建工作区、只问一个精确事实，并根据最终答案是否包含该事实判定（`code-edit` 还要求
自带的 `node test.mjs` 退出码为 0）。事实位于大段工具输出中的已知位置：

| 任务 | 事实位置 | 考察点 |
|---|---|---|
| `needle-head` | 40KB 读取的第 8 行 | 位于保留的头部窗口内 |
| `needle-tail` | 40KB 读取的第 505 行 | 位于保留的尾部窗口内 |
| `needle-mid` | 40KB 读取的第 260 行 | 只存在于被丢弃的中段 |
| `two-file-mid` | 两次大读取中第二段的中部 | 跨读取召回 |
| `multi-file-aggregate` | 三个 12KB 文件的头部 | 廉价的多文件聚合 |
| `duplicate-reread` | 同一 25KB 文件读两次的头部 | 去重目标 |
| `bash-dump-tail` | 400 行脚本输出的第 395 行 | 尾部保留 |
| `bash-dump-mid` | 400 行脚本输出的第 200 行 | 中段丢失 |
| `code-edit` | 真实修复 + `node test.mjs` 通过 | 压缩不得破坏真实工作 |
| `history-recall` | 五章顺序读取中的第 1 章 | 区间摘要压力 |
| `loss-truncate-mid` | 36KB 读取的第 260 行，之后文件被覆盖 | 截断丢掉唯一副本 |
| `loss-summarize-precise` | 42KB 读取的第 300 行，之后文件被覆盖 | 摘要归纳掉精确命令 |

## 每次运行的度量

全部来自持久会话日志，而不是模型自述：

| 指标 | 来源 |
|---|---|
| 成功率 | 最终 assistant 文本包含 ground-truth 事实；`code-edit` 还要求 `node test.mjs` 退出 0 |
| prompt token | 该次运行每个 `assistant/message` 的 `inputTokens + cacheReadTokens` |
| 缓存命中 | `cacheReadTokens / (inputTokens + cacheReadTokens)`；`cacheWriteTokens` 单列 |
| 是否真的折叠过 | 该次运行日志里 `compaction/*` 事件数 |

## 数据怎么读（2026-11-30，12 任务 × 2 臂）

`RESULTS.md` 是生成的表格，这里说明怎么读它。

* **成功率持平**：两臂都是 12/12。这些任务不需要压缩也能做完，所以问题变成「压缩的代价」。
* **on 臂 0 次压缩**：当前水位线（`highWatermarkTokens=32K`）+ 尾部保护（`tailProtectTokens=16K`）下，
  这批任务的上下文压力不足以产生可折区间，因此 on ≈ off（总 prompt 相差 −0.7%）。
* **单次运行方差**：on 臂 0 次压缩，miss 仍比 off 高 22.7%——单跑 A/B 的 ±20% 差异不能当效应。
* **历史教训（已修）**：2026-11-30 中间的「turn 粒度保护」版在 `needle-head` 上产生 67 次压缩 /
  1.39M prompt（读→折→重读抖动，session 日志里压缩间隔恒为 13 个事件）；改为 step 粒度保护后同任务 0 次。
* **折叠仍然工作**：386KB 日志探针（分块读取）触发 2 次压缩、无抖动，说明压力足够时才折。
* **要验证折叠收益**：把 `watermark.highWatermarkTokens` 降到 24K、`folding.tailProtectTokens` 降到 8K，
  或补一个上下文 >64K 的固定任务；`truncate.maxChars` 控制摘要预算。

## 运行

```powershell
node bench/live/run.mjs                        # 12 个任务、两臂（约 10 分钟，消耗真实 token）
node bench/live/run.mjs --ids needle-mid,code-edit
node bench/live/run.mjs --arms on
node bench/live/run.mjs --render-only          # 由 results.json 重渲染 RESULTS.md
node bench/live/run.mjs --harness <checkout>    # 或 DSH_HARNESS
```

输出 `bench/live/results.json`（含每个任务的答案）与 `bench/live/RESULTS.md`。

任务工作区落在 `bench/live/work/<arm>/<task>/`，每次运行前重建，因此任务不会被上一臂污染。

## 注意事项

- 请在**尚未安装本 bundle** 的 profile 上跑：每个 overlay 都会插入 `custom-compaction`，
  已安装的同 id 行会冲突。默认 `headless` 就是合适目标，`--profile` 可另选。
- 每个任务每臂只跑一次：一次偶发工具失败就会表现为翻转，因此只有「缺失的事实恰好是压缩操作
  可能删掉的那条」时才认定为信息损失案例。
- harness 的 `read` 工具本身会截断单次输出，会分段重读的模型因此可能躲过截断；本 bench 报告
  实际发生的结果，而不是假设最坏情况。
- 两臂共享 `watermark` 与 `summarize.thresholdRatio` 的 bench 取值；token 与成功率的影响
  取决于真正被替换的历史量，所以要结合每任务的 `compaction/*` 计数看 token 差值。
