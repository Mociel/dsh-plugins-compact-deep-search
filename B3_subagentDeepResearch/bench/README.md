# A/B 基准

[中文](./README.md) | [English](./README.en.md)

在相同问题、相同模型、相同 headless profile 下，对比深度研究流水线与原生单智能体循环。

## overlay 是生成的

每次运行，基准脚本都会把用到的 overlay 写入 `bench/overlays/<arm>.patch.yml`。它们不能被提交：每个 overlay 都必须写明**本检出**构建产物（`<plugin>/lib/index.js`）的绝对路径，而该路径因机器而异。

- `native`：只含凭据与模型路由。
- `pipeline` / `pipeline-long`：同样的路由，外加一条 `deep_research` 行，`reportTargetWords` 分别为 700 / 2600。

模型路由覆盖：`DSH_BENCH_PROVIDER`（默认 `deepseek-account`）与 `DSH_BENCH_MODEL`（默认 `deepseek-flash`）。

## 运行

```powershell
node bench/run.mjs --modes native,pipeline --out bench/runs
node bench/run.mjs --modes pipeline-long
```

选项：`--question "<text>"`、`--timeout <ms>`（单臂上限，默认 30 分钟）、`--out <dir>`。

脚本需要相邻的 `deepseek-harness` 代码检出（从本目录向上搜索）；可用 `DSH_HARNESS=<checkout>` 覆盖。它启动的命令是：

```text
node --import tsx/esm apps/cli/src/bin.ts --profile headless --patch <generated overlay> "<prompt>"
```

并继承 stdio（受管宿主无法创建 `stdio: 'pipe'` 所需的管道）。

## 每个数字的来源

| 指标 | 来源 |
|---|---|
| 墙钟耗时 | 在子进程外围测量 |
| token | 该臂运行期间新建的每个会话文件中，对每条 `assistant/message` 的 `data.usage.inputTokens` / `outputTokens` 求和——流水线臂包含规划器、全部工作者、撰写器与审查器 |
| 答案词数 / 引用数 | 从该臂父会话的最后一条助手消息解析 |
| 引用有效性 | 对每个唯一 URL 发真实 `HEAD` 请求，失败则退回 `GET`；状态码小于 400 记为可达 |

流水线臂自身的记录（配置了 `logFile` 时）包含逐阶段、逐工作者的细节：提纲、每个工作者实际记录的 `web_search` 查询、聚合、审查判定，以及最终引用计数。

输出落在 `bench/runs/ab-<timestamp>.json`（含完整答案）与 `bench/runs/ab-<timestamp>.md`（汇总表）。实测数据见 [RESULTS.md](./RESULTS.md)。

## 许可证

MIT，详见仓库根目录 [LICENSE](../../LICENSE)。
