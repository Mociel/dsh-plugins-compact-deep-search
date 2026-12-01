# deep-research — 规划 → 并行子智能体 → 聚合 的深度研究流水线

[中文](./README.md) | [English](./README.en.md)

由宿主侧编排的深度研究插件：一次 `deep_research` 工具调用内部依次完成「提纲规划 → 3~5 个隔离工作者并行检索 → 只读摘要撰写报告 → 引用核验与自省重写」，返回一份带真实来源链接的 Markdown 深度报告，并附带耗时、token、引用数量与有效性的客观度量。

它从 `B3.1_dsh-plugin-insight-mode-main`（insight-mode，master/worker 模式）选择性升级而来：保留「隔离工作者 + 结构化产出 + 人工确认关口」，把「顶层模型自己一步步调度」换成宿主在单次工具调用内强制执行的流水线。迁移对照见附录。

- 仓库内目录：`B3_subagentDeepResearch/`（多插件仓库 `dsh-plugins-compact-deep-search` 的子目录，可单独安装：`github:Mociel/dsh-plugins-compact-deep-search#path:B3_subagentDeepResearch`）
- 包内导出 / 插件包行 id：`dsh-plugins-compact-deep-search/deep-research` / `deep-research`
- 工具名：`deep_research`

---

## 1. 流水线：四个阶段

原生单智能体做深度研究时，检索、阅读、写作全在同一个会话线程里顺序发生：工具输出全部堆进同一条上下文，写报告时「读到什么」与「写什么」无法区分，模型也可以随时跳过检索直接作答。

本插件把工作拆成四个阶段，全部在一次工具调用内由宿主执行，调用方智能体不亲自驱动扇出：

| 阶段 | 角色 | 智能体 | 可用工具 | 能看到什么 | 产出（结构化 schema） |
|---|---|---|---|---|---|
| ① 规划 | 规划器 | 独立 `spawn` 子智能体 | 无 | 用户原始问题（+ 用户驳回意见） | `Outline{thesis, subtopics[3~5]{id,title,focus,keyQuestions,searchSeeds}}` |
| ② 检索 | 工作者 × N | 每个章节一个全新 `spawn` 子智能体，全部并行 | `workerAllowedTools`（默认 `web_search`、`web_fetch`） | 原始问题 + 自己那一个章节 + 重试指导 | `Digest{summary(≤220 词), findings[], citations[], searchQueries[], gaps[]}` |
| ③ 撰写 | 撰写器 | 独立 `spawn` 子智能体 | 无 | 仅 N 份摘要 + 固定编号来源表 | `Draft{markdown, referenceUrls}` |
| ④ 审查 | 审查器 | 独立 `spawn` 子智能体 | 无 | 草稿 + 同一份摘要 + 来源表 | `Verdict{passed, issues[], unsupportedClaims[], missingCitations[]}` |

四个角色都不使用 Agent Preset：插件以 `provider: 'spawn'` 直接启动子智能体，并在派发任何工具调用之前绑定代码级角色策略（见 §2）。

### 1.1 与原生单智能体流程的结构性差异

下面四件事都由结构保证，不靠提示词自觉：

| 差异 | 实现方式 | 可验证位置 |
|---|---|---|
| **强制扇出** | 分支不在模型手里：工具调用内由宿主依次执行规划器 → `runFanout`（并发池 + `Promise.all`）→ 撰写器 → 审查器。进入流水线后模型无法把 3~5 个章节串行化，也无法「只搜一次就写」 | `src/executor.ts:runFanout`、`src/pipeline.ts:runPipeline` |
| **子智能体上下文隔离** | 每个工作者都是 `spawn` 提供方的**全新**子智能体：不注入父会话历史、看不到兄弟工作者的结论，`delivery: 'caller'`（结果只回给流水线，不作为父会话消息） | `src/subagents.ts:runChild` |
| **聚合者只读摘要** | 撰写器角色**没有任何工具**，输入只有工作者的结构化摘要（summary / findings / gaps / 引用元数据）。原始页面正文、搜索返回体、工作者最终自由文本（`SubagentResult.output`）都不会进入撰写器的提示词；引用编号由宿主预先固定，References 由宿主依据正文实际用到的 `[n]` **重建** | `src/writer.ts:writerPrompt`、`withReferences`；`test/pipeline.test.mjs` 的 `RAW-PAGE-ONLY` 断言 |
| **限制子智能体工具集（代码级）** | 不依赖任何 Agent Preset。插件在 `tools/execute` 瀑布式钩子上装守卫，启动子智能体后立即绑定角色策略：规划器 / 撰写器 / 审查器只允许框架的结构化返回通道 `structured_output`（等价于零工具）；工作者只允许 `workerAllowedTools`（默认 `web_search` / `web_fetch`）。其余调用在派发前被拒绝，包括 shell、文件写入、`web_searcher` 与本插件自己的 `deep_research`（防递归） | `src/isolation.ts`、`src/subagents.ts:runChild` |

> 诚实边界：插件能保证「一旦进入流水线，四件事必然成立」，但无法阻止模型完全不调用该工具（那需要改 runtime 的 agent-loop 做强制路由）。为此插件注册了一段部署级提示词段（`deep-research:policy`，order 400）和工具描述，明确「多部分、需要当前外部证据的问题必须走 `deep_research`，不要用顺序 `web_search` 复现这条流水线」。

---

## 2. 代码级工具隔离

早期版本用 Agent Preset 做隔离（工作者 preset 装配联网工具、分析角色 preset 不装）。这对**仓库分发**是错的：preset 属于 profile（配置档）配置，不会随仓库提交，别的机器克隆后 preset 不存在，子智能体就退回继承全部工具（shell、写文件、甚至 `deep_research` 自身）。

现在的实现完全自包含，也不需要 `$DSH_HOME` 级别的任何配置：

```text
apply()
 └─ installToolGuard(ctx)                       src/isolation.ts
      ctx.on('tools/execute', (exec, next) => …)    // 派发前拦截，抛错即拒绝

runChild(spec)                                  src/subagents.ts
 ├─ startActivation({ provider:'spawn', delivery:'caller', parent, prompt })
 │    ↑ 不传 agentPreset
 └─ bindRolePolicy(childId, spec.role, spec.allowed)   // 子智能体一起来就上锁
      … await result / dispose …
      finally release()                                 // 结算后解锁
```

| 角色 | 可执行工具 | 说明 |
|---|---|---|
| 规划器 | `structured_output` | 零工具：任何工具调用在派发前被拒 |
| 撰写器 | `structured_output` | 同上；保证聚合只读摘要、不自行检索 |
| 审查器 | `structured_output` | 同上 |
| 工作者 | `structured_output` + `workerAllowedTools` | 只读检索；`bash` / `write` / `edit` / `read` / `web_searcher` / `deep_research` 全部拒绝（最后一项同时是递归防护） |

拒绝发生在 `tools/execute` 瀑布式钩子：异常成为该次调用的工具结果，模型看到「该角色只允许 X」后可继续，流水线不会崩。

为什么不是另外两种写法：

- `startActivation({ tools: [] })`：0.2.2-rc.5 的 `SubagentActivationSpec` 与 `AgentOptions` 都没有 `tools` 字段，`toolFilter` 也已被移除——该 API 不存在。
- `ctx.isolate(...)`：它只隔离 **service 解析**（每个 service 一个作用域标签），不改变 `ctx.tools` 的可见性，对工具隔离无效，本插件未使用。

必读边界：守卫约束的是**执行**，不是**目录**。子智能体的提示词里仍可能列出父会话继承来的工具，因此角色提示词也写明「其它工具会被宿主拒绝」。真实验证：工作者只出现 `web_search` / `web_fetch` / `structured_output`；一次规划器尝试 `send_message` 被拦截并记录 `isolation: denied …`。

单测：`node B3_subagentDeepResearch/test/isolation.test.mjs`（零工具角色、允许清单、越权拒绝、非流水线智能体不受影响、释放后恢复）。

---

## 3. 人工计划审批

`requirePlanApproval: true`（插件包默认）时，规划器出提纲后**先暂停**，把提纲渲染成卡片交给 `ctx.userQuestions.ask()`：

- “Approve outline” → 立即开始扇出；
- “Revise outline” + 自定义反馈 → 用反馈**重新规划**（`maxPlanRevisions` 控制次数，默认 3），确认后才执行；
- 用户直接关闭提问 → 抛出明确错误让顶层模型停下来等用户，而不是偷偷继续；
- headless 一次性运行没有应答方，基准覆盖设为 `false`；工具参数 `skipOutlineApproval: true` 可对单次调用关闭。

每轮审批都会记录到事件日志（`outlineRevisions` 随结果返回）。`test/pipeline.test.mjs` 覆盖三条路径：批准后才扇出、驳回反馈进入下一次规划器提示词、取消时零工作者启动。

---

## 4. 审查与重写

`enableReview: true`（默认）时，撰写器出稿后由审查器检查：引用覆盖、`[n]` 是否存在、是否引入来源表之外的 URL / 数字 / 结论、结论是否超出摘要支持、是否对 gap 诚实。不通过则把**具体问题清单**回灌给撰写器全量重写，`maxReviewRounds` 封顶；仍未通过时仍交付，但把 findings 一并返回并在日志中说明。

真实运行记录（`bench/runs` 对应轮的日志）：

```text
writer: write done in 175.9s | words=3563 | citations used=59
reviewer: rejected in 110.4s | issues=13 | unsupported=8 | missing=0
writer: rewrite done in 56.2s  | words=4236 | citations used=61
reviewer: passed in 135.9s     | issues=8  | unsupported=0 | missing=0
```

那次复核确实抓到了幻觉型问题（例如把摘要从未提及的访问模式 / 内部流程写成事实），而不是只挑格式。

---

## 5. 可观测性：终端日志与度量

插件把每一步写入终端（`console.log`；无头 profile 默认没有挂载 logger-console，`ctx.logger` 不落终端）与宿主 logger，并可用 `logFile` 落盘；阶段边界只打 `[B3][phase=...] start/end` 标签，其余明细作为普通描述行。以下为一次真实运行（`dsh_plugins/logs/dsh-deep-research.log`）的节选，未做措辞修饰：

```text
[deep-research] pipeline: settings — sections 3-3, worker tools [web_search, web_fetch], concurrency 3, attempts 1, approval false, review up to 1
[deep-research] planner: attempt 1, asking for 3 sections
[deep-research] planner: outline accepted with 3 sections in 19.0s (tokens 10136):
[deep-research]   1. [s1] Standardization and release status of the component model and WASI — ...
[deep-research]   2. [s2] Authoring toolchain and language binding maturity — ...
[deep-research]   3. [s3] Runtime support, distribution, and production adoption — ...
[deep-research] fanout: launching 3 isolated workers, up to 3 at a time
[deep-research] worker 1/3 [s1] "Standardization and release status of the component model and WASI": attempt 1 dispatched (allowed: web_search, web_fetch)
[deep-research] isolation: denied "send_message" for planner child (allowed: no tools at all)
[deep-research] worker 1/3 [s1] done in 110.3s | searches=7 | citations=14 | tokens=102821
[deep-research]     web_search#1 "WASI 0.3 release async 2026"
[deep-research]     web_search#2 "WebAssembly component model standardization phase 2026"
[deep-research] aggregate: 43 distinct numbered sources from 3 digests (the writer receives summaries and citation metadata only, never raw tool output)
[deep-research] writer: write done in 53.1s | words=1069 | citations used=39 | tokens=26561
[deep-research] reviewer: rejected in 55.2s | issues=8 | unsupported=4 | missing=0 | tokens=26898
[deep-research] citations: total=39 unique=39 provenanced=39 reachable=35 inlineMarkers=56
[deep-research] pipeline: done in 301.0s — words=1069 tokens=395412 citations=39
```

两点值得强调：

- `searches=7` 与逐条 `web_search#n "query"` **不是工作者自报的**，而是宿主从该子会话的 `tool/call` 事件里读出的客观记录；`tokens` 同样来自子会话 `assistant/message` 的提供方 usage。
- `provenanced=39`（39 个引用全部来自工作者实际返回的来源）与 4 个探测失败的 URL 一起说明：引用是「可追溯」的，而链接「是否可访问」是另一件事——插件把两者分开报，不粉饰。

阶段标签与报告附录（演示用）：

```text
[deep-research] [B3][phase=pipeline] start question="..."
[deep-research] [B3][phase=plan] start
[deep-research] [B3][phase=plan] end in 10.4s sections=3
[deep-research] [B3][phase=fanout] start workers=3 concurrency=3 model=profile default tools=[web_search, web_fetch]
[deep-research] [B3][phase=fanout] end in 196.5s usable=3/3
[deep-research] [B3][phase=aggregate] start digests=3 sources=32
[deep-research] [B3][phase=aggregate] end ...
[deep-research] [B3][phase=write] start round=1 target=400 words
[deep-research] [B3][phase=write] end in 33.4s words=919 tokens=18826
[deep-research] [B3][phase=citations] start verifyReachable=false
[deep-research] [B3][phase=citations] end unique=26 provenanced=26
[deep-research] [B3][phase=pipeline] end in 240.3s — words=919 tokens=262848 citations=26
```

`deep_research` 返回的报告正文末尾会追加 `## 执行记录 (execution record)` 附录：同一批 phase 行，加上每个工作者的 `child session id`、`id`、`model`、`allowed tools` 及其实际搜索词，便于演示时对照“哪个子会话、用什么工具、搜了什么”。

---

## 6. 安装与配置

### 6.1 作为插件包安装

```powershell
# 只装本插件（使用本目录的 cordis.patch.yml）
dsh plugin --profile <profile> add github:Mociel/dsh-plugins-compact-deep-search#path:B3_subagentDeepResearch

# 或从本地 checkout 装
dsh plugin --profile <profile> add F:\2_Prjs\ZSDSH\dsh_plugins\dsh-plugins-compact-deep-search\B3_subagentDeepResearch
```

插件包补丁只插入一条 `deep-research` 工具行：不需要任何 Agent Preset，也不需要 `@deepseek-ai/dsh-agent-preset-registry`——隔离完全由插件代码完成（§2），克隆到任意机器即开箱即用。

> 安装整个仓库：`dsh plugin --profile web add github:Mociel/dsh-plugins-compact-deep-search`（根 `cordis.patch.yml` 已包含本行）。两者只装其一，否则同一行 id 冲突。

### 6.2 开发期挂载（不改 profile）

```powershell
# 先生成一个只含本插件 + 凭据路由的 overlay，再用 --patch 挂载
node --import tsx/esm apps/cli/src/bin.ts --profile headless --patch <overlay.yml> "<task>"
```

overlay 至少要包含：账号 / 模型路由（headless profile 默认关闭账号登录），以及一条
`- insert: [{ id: deep-research, name: '<本插件 lib/index.js 的绝对路径>', config: {…} }]`。
`bench/run.mjs` 会按需自动生成这种 overlay（见 `bench/README.md`）。

### 6.3 配置项

| 键 | 默认 | 含义 |
|---|---|---|
| `minSubtopics` / `maxSubtopics` | 3 / 5 | 提纲章节数上下限（同时是规划器的强约束，不足会重试一次） |
| `maxConcurrent` | 5 | 扇出并发上限 |
| `maxWorkerRetries` | 2 | 单章节最大尝试次数（0 引用、无结构化产出、运行失败都会触发带指导的重试） |
| `requirePlanApproval` | true | 提纲人工审批关口 |
| `maxPlanRevisions` | 3 | 被驳回后允许重新规划的次数 |
| `enableReview` / `maxReviewRounds` | true / 2 | 自省复核开关与轮数上限 |
| `verifyCitations` / `citationTimeoutMs` | true / 8000 | 引用可达性探测（HEAD→GET）与超时；关闭后 `reachable` 恒为 0，仅保留来源可溯口径 |
| `reportTargetWords` | 1200 | 报告目标词数 |
| `reportLanguage` | `auto` | 正文语言：`auto` 按提问自动判定（CJK 占比），或 `zh` / `en` 强制指定。角色 prompt 是英文，缺省时模型会跟着用英文作答 |
| `workerAllowedTools` | `['web_search','web_fetch']` | 工作者子智能体可执行的工具允许清单；其余一切在 `tools/execute` 前被拒绝 |
| `searchTool` | `web_search` | 日志与统计中识别检索调用的工具名 |
| `plannerModel` / `workerModel` / `writerModel` / `reviewerModel` | 未设置 | 分角色固定模型路由，未设置则继承父会话模型 |
| `logFile` | 空 | 结构化运行日志落盘路径（空表示只走宿主 logger） |
| `outputDir` | 空 | 非空时每次运行把报告另存为该目录下的 md 文件 |

---

## 7. 测试与基准

```powershell
# 从仓库根运行单元测试（假 subagent，覆盖并发扇出、聚合输入边界、引用重建、复核回退、
# token 汇总、规划器重试、人工审批三条路径）
node B3_subagentDeepResearch/test/isolation.test.mjs
node B3_subagentDeepResearch/test/pipeline.test.mjs   # 9 个用例，无需网络与模型

# A/B 基准（真实 API；写 bench/runs/ab-<ts>.json|md）
node B3_subagentDeepResearch/bench/run.mjs --modes native,pipeline --out B3_subagentDeepResearch/bench/runs
node B3_subagentDeepResearch/bench/run.mjs --modes pipeline-long         # 同长度对照（target 2600）
node B3_subagentDeepResearch/bench/probe.mjs B3_subagentDeepResearch/bench/runs/ab-<ts>.json  # 复测引用可达性并打印失败原因
```

`test/pipeline.test.mjs` 断言的是流水线结构本身（例如「四个工作者在任一完成前都已启动」用 barrier 验证），不是某次模型输出的措辞。

### 7.1 A/B 对比（实测）

同一问题、同一模型（`deepseek-account / deepseek-flash`）、同一 headless profile，唯一差别是挂载哪个 overlay：

```powershell
# 处理组
node --import tsx/esm apps/cli/src/bin.ts --profile headless --patch <bench overlay> "<prompt>"
# 原生对照组（同一凭据与模型路由，无插件、无预设、无策略段）
node --import tsx/esm apps/cli/src/bin.ts --profile headless --patch deepresearch.native.patch.yml "<prompt>"
```

问题（三轮相同）：

> Current state of open-source LLM inference engines in 2026: vLLM vs SGLang vs TensorRT-LLM — how they differ, how mature each is, and when to choose which.

| 臂 | 目标长度 | 耗时 | 输入 token | 输出 token | 总 token | assistant 消息数 | 报告词数 | 引用数（去重） | 引用可达（实测） |
|---|---|---|---|---|---|---|---|---|---|
| 原生单智能体 | 无约束 | 329.9s | 269,110 | 39,043 | **308,153** | 18 | 3,447 | 30 | 30 / 30（100%） |
| 流水线（target 700） | ~700 词 | 433.5s | 491,112 | 116,518 | **607,630** | 65 | 1,557 | 47 | 44 / 47（94%） |
| 流水线（target 2600，长度可比） | ~2600 词 | 821.0s | 612,270 | 191,351 | **803,621** | 86 | 4,236 | 61 | 52 / 61（85%） |

派生指标：

| 臂 | 每秒产生引用 | 每引用 token | 每千词引用数 |
|---|---|---|---|
| 原生单智能体 | 0.09 | 10,272 | 8.7 |
| 流水线（700） | 0.11 | 12,929 | 30.2 |
| 流水线（2600） | 0.07 | 13,175 | 14.4 |

怎么读这组数：

- **耗时**：长度可比时，流水线约 2.5 倍耗时（821s vs 330s）。其中约 2 分钟是规划器，其余主要是工作者并行（最慢的工作者决定扇出阶段），再加撰写器与 1~2 轮审查器。并行确实压缩了检索阶段的墙钟时间，但阶段串行 + 多次写作 / 复核使总时长仍然更长。
- **token**：长度可比时约 2.6 倍 token（804k vs 308k）。这是扇出的固有成本：每个工作者独立携带自己的上下文，撰写器再把摘要重写一遍，审查器再读一遍。换成「引用产出效率」只贵约 28%（13,175 vs 10,272 token/引用）。
- **引用数量**：引用数翻倍（61 vs 30），且**全部可溯源**——每个 URL 都真的来自某个工作者的 citations，宿主重建 References 后不存在凭空写出的链接。
- **引用有效性**：实测可达率原生 100%、流水线 85%。这里需要区分三种失败原因，复测（`node bench/probe.mjs <ab.json>`）显示流水线的失败集中在 `docs.sglang.io` 连接超时与 `api.github.com` 未认证 403——都是探测环境问题，不是编造的链接；同一轮运行中插件自身的即时探测记录为 `provenanced=61 reachable=61`。原生臂引用了 7 个 `api.github.com/repos/...` 端点，这类链接对未认证客户端同样返回 403，属于「合法但不理想」的引用。
- **报告长度**：原生臂在无约束下写了 3,447 词；流水线 target 2600 时写了 4,236 词，没有跑偏。

**结论**：这条流水线用约 2.5 倍的耗时与 token，换来约 2 倍的引用、可追溯的来源，以及一条「先审后发」的质量关口；报告长度不是它的优势（原生模型一次写 3,400 词很轻松），**引用密度与可追溯性才是**。对「一句话能答」的问题，它纯属浪费。

测量口径：

- **耗时**：包住子进程的 wall clock，含全部模型与工具调用。
- **token**：该臂运行期间新建的**所有**会话文件中 `assistant/message` 的 `data.usage` 求和；处理组把规划器、全部工作者、撰写器、审查器都计入（不隐藏扇出成本）。
- **引用数量**：最终答案中 http(s) URL 去重计数。
- **引用有效性**：逐个真实 HTTP 探测（HEAD→GET，状态码 < 400 记为可达）；处理组另有更强的「来源可溯」口径（URL 必须出现在某个工作者的 citations 中）。

原始数据与复现步骤见 [bench/RESULTS.md](./bench/RESULTS.md) 与 [bench/README.md](./bench/README.md)。

### 7.2 中文两题实测（单次样本）

同一轮、同一路由、同一 profile，每题每臂一次；原始数据
`bench/runs/ab-2026-11-30T03-48-08-541Z.*`（LLM 发展分析）与 `ab-2026-11-30T04-11-15-495Z.*`（英伟达 CEO 变动）：

| 问题 | 臂 | 耗时 | 输入 token | 输出 token | 总 token | 会话数 | 报告词数 | 唯一引用 | 可达引用 | 可达率 |
|---|---|---|---|---|---|---|---|---|---|---|
| 2026年11月LLM的发展分析 | 原生 | **397s** | 169,941 | 41,533 | **211,474** | 1 | 1,660 | 43 | 30 | 69.8% |
| 同上 | 流水线 | 1,270s | 527,883 | 261,583 | 789,466 | 11 | 2,261 | **68** | **59** | **86.8%** |
| 2026年11月英伟达CEO变动造成的影响 | 原生 | **517s** | 145,662 | 47,981 | **193,643** | 1 | 833 | 49 | 31 | 63.3% |
| 同上 | 流水线 | 836s | 449,851 | 175,070 | 624,921 | 13 | 560 | 49 | **42** | **85.7%** |

怎么读：

- **成本**：token 3.23~3.73 倍、耗时 1.62~3.20 倍。插件的 footer 把流水线内部（四个角色）与父会话开销分开：
  `687,996 / 474,407` token、`fan-out 456.7s / 401.9s`，各经 `2 review round(s)` 才通过。
- **引用**：第一题引用数 68 vs 43、可达率 +17.0pt；第二题引用数持平（49/49）但可达率 +22.4pt。
  即价值在"可达 + 可溯源"，而不只是"更多"。
- **行为差异的直接证据**：流水线两题分别产生 11 / 13 个会话文件，原生只有 1 个——这就是 `spawn` 隔离与强制扇出的可见后果。
- **构建快照**：上面四臂测量加载的 `lib/` 还没有 `language.ts`（该模块在测量结束后才加入并重建），
  所以第一题输出了英文。当前代码 `resolveOutputLanguage` 对两题都解析为 `zh`；用当前构建重跑第一题
  （`bench/runs/ab-2026-11-30T04-31-46-288Z.*`）得到中文报告：1 024.6s、629,340 token、47 引用（44 可达）、2 轮审查。
  这提醒：真实 token 基准必须记录构建快照。
- **度量缺陷**：`countWords` 按空白切分，中文报告的词数会被低估一个量级——跨语言的篇幅比较无效，
  `reportTargetWords` 这类英文词数目标对中文输出既不可执行也不可验证。引用数量也有单次运行方差
  （同题两次 pipeline 为 68 / 47），可复现的收益是**可达率**（86.8% / 93.6% / 85.7%），不是引用绝对数量。
- **局限**：每题每臂只跑一次，耗时受网络波动影响；引用可达性是**测量当时**的 HTTP 探测结果，不等于内容正确。

复现：

```powershell
node bench/run.mjs --question "2026年11月LLM的发展分析" --modes native,pipeline
node bench/run.mjs --question "2026年11月英伟达CEO变动造成的影响" --modes native,pipeline
```

完整分析（含 B2 压缩插件的量化对照）见工作区报告 `reports/experiment-report-b2-b3.md`（在插件仓库之外）。

---

## 8. 已知限制

- 报告质量仍受工作者检索质量约束；`gaps` 只是声明，宿主不会因为「某章节证据薄」自动补搜（会重试 0 引用，但不会重试弱证据）。
- 审查器与撰写器都无工具，只能对比「摘要 vs 草稿」：能抓越界与编造，抓不到「工作者本身漏检」。
- 引用可达性探测受网络环境影响（403 / 超时），应先看 `provenanced`，再看 `reachable`。
- 单个章节失败不中断整条流水线（其余章节仍成稿），失败信息在 `workers[].error`。
- 一次完整运行通常数分钟；对「一句话能答」的问题不要用。
- 插件不能强制模型调用该工具（见 §1 的诚实边界），只能通过部署级提示词段与工具描述把路径钉死。

---

## 附录：是否需要深入 runtime（结论：不需要）

DSH 0.2.2-rc.5 的公开扩展点足够，因此**没有修改 `deepseek-harness/` 的任何代码**：

- 「在一次工具调用内并行跑多个子智能体」→ `ctx.subagents.startActivation({ provider:'spawn', delivery:'caller' })`；
- 「限制子智能体工具集」→ 该版本已废弃 `toolFilter`，`AgentOptions` 也没有 `tools` 字段，所以「给子智能体传空工具集」没有 API 可用。实际扩展点是 `tools/execute` 瀑布式钩子：它在派发前拿到调用方智能体与工具名，抛错即拒绝。插件据此实现代码级允许清单（§2），不依赖 deployment 配置；
- `ctx.isolate` 只隔离 service 解析，不改变工具可见性，因此不适用于工具隔离；
- 「拿到客观 token 与检索记录」→ 子会话的持久事件日志里有提供方 usage 与 `tool/call` 事件。

唯一的适配是跟随公开 API 变更（0.2.2-rc.5 移除了 `toolFilter`，本插件改用 `tools/execute` 守卫），属于迁移而非侵入。

## 附录：从 B3.1 insight-mode 的迁移对照

| 维度 | B3.1 insight-mode | 本插件 | 为什么 |
|---|---|---|---|
| 驱动方式 | 顶层模型（master）按 persona 自行决定何时规划、何时派发 | 宿主在单次工具调用内强制跑完全部阶段 | 需求要求「与原生单智能体明显不同」；把编排交给模型等于给它退回串行检索的自由 |
| 规划 | `submit_insight_plan`，master 手工拆任务包（含预算） | 独立规划器子智能体产出 3~5 段结构化提纲 | 拆纲要可校验：schema + 段数上下限 + 自动重试 |
| 人工关口 | `submit_insight_plan` 的 Approve/Revise | 提纲审批关口，语义一致并支持重新规划 | 3.1 最值得保留的部分 |
| 并行调度 | master 在一个步骤内多次调用 `dispatch_insight_worker` | `Promise.all` + 并发池，工作者数 = 章节数 | 「强制扇出」要求宿主保证每段恰好一个工作者 |
| 工具限制 | `request.toolFilter.allow` 允许清单 | 代码级 `tools/execute` 允许清单：工作者仅只读检索工具，分析角色零工具（含防递归） | 0.2.2-rc.5 已移除 `toolFilter`，且 preset 不随仓库分发；执行前拦截是唯一确定性边界 |
| 上下文隔离 | `spawn` + 无 seed | 同 | 该设计正确，直接沿用 |
| 聚合 | master 读工作者结果后自己写报告 | 独立撰写器子智能体，只吃摘要；References 由宿主重建 | 「聚合者只读摘要」+ 引用不可伪造 |
| 质量关口 | 无 | 审查器自省 + 重写回路 | 可选项：检查幻觉与引用缺失 |
| 预算 | 软预算（USD，工作者自评花费） | 去掉预算，改为可观测的 token / 耗时 / 引用度量 | 软预算不可信，客观度量可复现 |
| 日志 | master 的对话流水 | 结构化阶段日志（规划、逐条检索、聚合、复核、结论） | 需求要求终端能看到「规划与多次搜索确实发生」 |

## 许可证

MIT，详见仓库根目录 [LICENSE](../LICENSE)。
