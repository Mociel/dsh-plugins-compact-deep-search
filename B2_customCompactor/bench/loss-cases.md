[中文](./loss-cases.md) | [English](./loss-cases.en.md)

# 信息损失案例

从 A/B 跑分中挖掘（`node bench/runner.mjs`，结果在 `bench/results.json`）。11 个 fixture
中有两个在 `auto: true` 下丢事实；每个都归因到一个 `CompressOp` 及其参数。这两个覆盖三类
损失模式中的两类，英文原文（含逐字引用）见 `loss-cases.en.md`。

## 案例 1 — 截断丢掉中段结论

**任务** `toolout-02-harmful`（工具输出依赖），事实覆盖 1/1 → 0/1。

**CompressOp**

```json
{ "kind": "truncate-tool-output", "seq": 3, "head": 70, "tail": 70 }
```

**原始工具输出**（`seq 3`，815 字符）：约 400 字符填充 + 一句
`CONCLUSION: the bottleneck is the string builder in the hot path.` + 约 400 字符填充。

**压缩后内容**：确定性的 `summarize()` 替换为
`Tool "bash" output truncated (815 → 168 chars).` 加调用名与首尾窗口；结论句位于被丢弃的
中段，因此不再出现在上下文里。

**为什么会丢**：head/tail 窗口只保留首尾 70 字符，且确定性替换不做抽取式摘要，无法把中段
的事实重新引入。

**缓解**：提高 `folding.minFoldChars` 之外的保留窗口（`truncate.headChars` / `tailChars`），
或让这类长输出走整轮区间摘要 —— 区间摘要是「每条消息一行」的确定性摘要，中段内容至少以
一行保留下来。

## 案例 2 — 摘要把精确命令归纳掉

**任务** `aggregate-03-harmful`（跨文件聚合），事实覆盖 1/1 → 0/1。

**CompressOp**：一次 `summarize-range` 覆盖含精确命令的区间（旧实现按比例阈值触发）。

**丢失的事实**：`curl -X POST https://api.example.com/v1/orders`

**为什么会丢**：摘要器把「一条精确的部署/调用命令」归纳成描述性语句；字符级断言因此失败，
而读者也失去了可直接复制执行的命令。

**缓解**：`folding.protectedTailTurns` 与 `activeReferenceTurns` 让最近被引用的轮次免疫；
对必须逐字保留的内容使用固定标记，并在摘要预算（`truncate.maxChars`）内优先保留命令行。

## 非损失案例：去重是精确匹配，避免「相似但不相同」的合并

**任务** `dedupe-01-safe`（工具输出依赖），事实覆盖 1/1。

fixture 里两条工具输出只差一个标志词：

```text
smoke: all checks passed for the current build with the NEW flag enabled.
smoke: all checks passed for the current build with the NEW flag DISABLED.
```

`planDedupe(events, { minDuplicateChars: 40 })` 用规范化正文做哈希，两条因此不同、**不会**
被合并，两个事实都保留。这是「去重合并语义相近但不同的消息」这一损失模式被**构造性避免**的
例子：策略用精确规范化文本，而不是 embedding 相似度。
