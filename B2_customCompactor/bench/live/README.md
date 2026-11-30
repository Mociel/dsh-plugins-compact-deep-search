# 实时 A/B 任务集（压缩关 vs 开）

[中文](./README.md) | [English](./README.en.md)

`bench/runner.mjs` 是确定性投影基准：它在合成对话上重放纯策略并报告事实覆盖率。它快且可复现，但它的“成功率”只是启发式代理——没有模型、没有会话、没有 provider token，且 token 数是 `字符数 ÷ 4`。

本目录补上缺失的另一半：**12 个真实任务，由真实 harness 运行，按客观标准判定**——其中十个中性任务（事实召回、跨文件聚合、工具输出依赖、真实代码修改），另两个专门用于暴露信息损失。

## 开关

两条臂挂载同一插件构建、同一模型路由与同一策略配置，仅一个键不同：

| 臂 | `config.auto` | 覆盖层 |
|---|---|---|
| `off` | `false` | `work/.overlays/off.patch.yml` |
| `on` | `true` | `work/.overlays/on.patch.yml` |

`run.mjs` 在每次运行开始时由同一模板写出两个覆盖层，因此这一对不可能漂移，打印出的路径也告知实际使用了哪些文件。`auto: false` 仍注册纯 `compress-plan` 投影，且不安装 `agent/pre-step` 执行器，因此不会有任何替换；`auto: true` 会在每个步骤前应用计划。两个覆盖层都会禁用基础插件包的 `compaction-basic` 行，因为两个全局 `ctx.compaction` provider 会冲突——headless 根智能体没有作用域预设可把内置的那一个藏起来。

共享的 `summarize.thresholdRatio: 0.1` 是实验参数，不是臂差异：一次基准运行的 prompt 约 10–20k token，远低于发布默认的 0.8（128k 窗口中的约 102k），因此需要调低同一规则才能在可运行范围内完成。两条臂都携带它。

## 任务

每个任务物化自己的工作区，要求给出一个精确事实，并以最终答案是否包含该事实判定（对 `code-edit` 还看随附测试是否以 0 退出）。事实位于大段工具输出的已知位置：

| 任务 | 事实位置 | 考察点 |
|---|---|---|
| `needle-head` | 40KB 读取的第 8 行 | 位于保留的头部窗口内 |
| `needle-tail` | 40KB 读取的第 505 行 | 位于保留的尾部窗口内 |
| `needle-mid` | 40KB 读取的第 260 行 | 只在被丢弃的中段 |
| `two-file-mid` | 两次大读取中第二次读取的文件中段 | 跨读取召回 |
| `multi-file-aggregate` | 三个 12KB 文件的头部 | 低成本多文件聚合 |
| `duplicate-reread` | 同一 25KB 文件读取两次的头部 | 去重目标 |
| `bash-dump-tail` | 400 行脚本转储的第 395 行 | 尾部保留 |
| `bash-dump-mid` | 400 行脚本转储的第 200 行 | 跨度中段丢失 |
| `code-edit` | 真实修复 + `node test.mjs` 通过 | 压缩不得破坏真实工作 |
| `history-recall` | 五次顺序读取中的第 1 章 | summarize-range 压力 |
| `loss-truncate-mid` | 36KB 读取的第 260 行，随后文件被覆盖 | 截断丢弃唯一副本 |
| `loss-summarize-precise` | 42KB 读取的第 300 行，随后文件被覆盖 | 摘要把精确命令泛化掉 |

## 每次运行度量什么

全部从持久会话日志读取，而非模型的自述：

| 指标 | 来源 |
|---|---|
| 成功 | 最终助手文本包含基准事实；`code-edit` 还要求 `node test.mjs` 以 0 退出 |
| prompt token | 本次运行各会话中每条 `assistant/message` 的 `inputTokens + cacheReadTokens` |
| 缓存命中 | `cacheReadTokens / (inputTokens + cacheReadTokens)`；`cacheWriteTokens` 单独报告 |
| 压缩是否触发 | 该次运行日志中 `compaction/*` 事件数 |

## 数字说明了什么（2026-11-29，12 任务 × 2 臂）

`RESULTS.md` 是生成的表格；这里是阅读方式。

* **成功率持平**：两臂均 12/12。这些任务不靠压缩也能解出，因此问题变成压缩的代价，而不是它在正确性上省了什么。
* **未缓存输入下降，总输入上升**：全价 token 136 911 → 121 168（−11.5%），缓存读取 733 056 → 1 082 752（+48%），输出 17 836 → 52 740（+196%），因此总 prompt 869 967 → 1 203 920（+38%）。
* **原因**：替换表面区节点会使该点之后的缓存前缀失效。模型随后在更多步骤中重建上下文——每步都重发并重生成——于是缓存读取流量与输出增长，而全价支付占比下降。命中率上升（84.3% → 89.9%），账单也上升。
* **按任务形态分化**：赢在长时间多步骤运行（`code-edit` 303 226 → 161 352，`history-recall` 127 095 → 29 637，`needle-head` 27 000 → 13 491）；输在一次大读取被截断且必须重建时（`needle-mid` 26 998 → 120 775，`two-file-mid` 29 551 → 174 690）。当被替换的跨度本会被反复重发时压缩划算，而运行很短时代价更高。
* **调参就在同一个开关里**：`truncate.maxChars`（读取较短时调大）与 `summarize.thresholdRatio`（调大以阻止在小上下文上触发）。

## 运行

```powershell
node bench/live/run.mjs                        # 全部 12 个任务、两条臂（约 10 分钟，真实 token）
node bench/live/run.mjs --ids needle-mid,code-edit
node bench/live/run.mjs --arms on
node bench/live/run.mjs --render-only          # 由 results.json 重建 RESULTS.md
```

输出 `bench/live/results.json`（逐任务记录，含答案）与 `bench/live/RESULTS.md`（即下文表格）。

任务工作区落在 `bench/live/work/<arm>/<task>/`，每次运行都重建，因此任务绝不会被上一条臂污染。

## 注意事项

- 请对**尚未安装**本插件包的 profile 运行基准：每个覆盖层都会插入 `custom-compaction`，同 id 的已安装行会冲突。默认的 `headless` profile 就是合适目标；`--profile` 可选择其他 profile。
- 每个任务每条臂只运行一次：单次工具调用抖动会表现为任务翻转，因此只有当缺失事实恰好是压缩操作可能移除的那一个时，翻转才会被认定为信息损失案例。
- harness 的 `read` 工具本身会限制单次调用输出，因此以分段方式重读的模型可能从截断中存活；基准只报告发生了什么，而不假设最坏情况。
- 阈值用 0.1 而非 0.8（原因见上）；token 与成功效果随实际被替换的历史量而缩放，因此请把逐任务的 `compaction/*` 计数与 token 差值放在一起看。
