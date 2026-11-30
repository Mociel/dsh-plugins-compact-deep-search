# 信息损失案例

[中文](./loss-cases.md) | [English](./loss-cases.en.md)

从 A/B 基准中挖掘（`node bench/runner.mjs`，结果见 `bench/results.json`）。11 个夹具中有 2 个在 `auto: true` 下丢失事实；每个都归因到一个 `CompressOp` 及其参数。这两例覆盖了三种损失模式中的两种：截断丢弃跨度中段的结论，以及摘要把精确命令泛化掉。

## 案例 1 —— 截断丢弃跨度中段的结论

**任务** `toolout-02-harmful`（工具输出依赖），事实覆盖率 1/1 → 0/1。

**CompressOp**

```json
{ "kind": "truncate-tool-output", "seq": 3, "head": 70, "tail": 70 }
```

**原始工具输出**（`seq 3`，815 字符）

```text
PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP… (400 chars)
CONCLUSION: the bottleneck is the string builder in the hot path.
QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ… (400 chars)
```

**压缩后内容**（确定性的 `summarize()` 替换）

```text
Tool output truncated (815 → 168 chars).
Calls: bash {"command":"…"}
---
PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP… (70 chars)
…[675 chars truncated]…
QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ… (70 chars)
```

**丢失事实** `bottleneck is the string builder`——它位于输出中段，恰在保留的头部与尾部窗口之间。

**归因** `planTruncate(events, { maxChars: 200, headChars: 70, tailChars: 70 })` 因输出超过 `maxChars` 而发出该操作；头+尾窗口保留了首尾边缘，却丢弃了中段结论。缓解方式：调大 `tailChars`，或对结论位置未知的输出改用 `summarize` 策略。

## 案例 2 —— 摘要把精确命令泛化掉

**任务** `aggregate-03-harmful`（多文件聚合），事实覆盖率 1/1 → 0/1。

**CompressOp**

```json
{ "kind": "summarize-range", "start": 1, "end": 3 }
```

**原始中段消息**（助手追踪，380 字符）

```text
I traced the failure across the gateway, auth, and billing services in order.
The retry policy is exponential backoff with a maximum of three attempts.
The per-request timeout is thirty seconds. The connection pool size is ten.
To reproduce the exact failure against staging, run this command verbatim:
curl -X POST https://api.example.com/v1/orders
```

**压缩后内容**（确定性抽取式摘要只保留每条中段消息的前 120 字符）

```text
[summary] I traced the failure across the gateway, auth, and billing services in order.
The retry policy is exponential back
```

**丢失事实** `curl -X POST https://api.example.com/v1/orders`——精确命令位于 120 字符抽取窗口之外，于是被摘要成模糊的追踪叙述，可复现的命令消失了。

**归因** `planSummarizeRange(session, measurement, retainTokens)` 委托给 `selectCompactableRange`，随后执行器运行一次 `compactSurfaceRegion`，其 `summarize()` 只保留开头细节。这就是“精确路径/命令 → 模糊描述”的损失模式；缓解方式是使用能原样保留代码与命令块的摘要器（官方 `summarize()` 指令在 LLM 路径上已如此要求）。

## 非损失：去重是精确的，避免了“相近但不同”的合并

**任务** `dedupe-01-safe`（工具输出依赖），事实覆盖率 1/1。

该夹具包含两条仅差一个标志词的输出：

```text
smoke: all checks passed for the current build with the NEW flag enabled.
smoke: all checks passed for the current build with the NEW flag DISABLED.
```

`planDedupe(events, { minDuplicateChars: 40 })` 计算归一化内容哈希，因此两条消息哈希不同，**不会**被合并，两个事实都得以保留。这正是“去重合并语义相近但不同的消息”损失模式被*构造性避免*的情形——策略使用精确归一化文本，而非嵌入相似度。
