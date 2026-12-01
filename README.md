# dsh-plugins-compact-deep-search

[中文](./README.md) | [English](./README.en.md)

当前 LLM 应用已从简单的聊天机器人演进为能够自主规划、调用工具、协作执行复杂任务的智能体。Agent 的能力不仅取决于底层模型，也取决于 **Harness**——即上下文如何组装、工具如何调度、子任务如何拆分。

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）是 DeepSeek 开源的 Agent Harness，基于 Cordis 构建，采用 **"everything is a plugin"** 架构：模型适配器、工具注册表、会话日志乃至 Agent Loop 本身都是可替换的插件。

本项目在不修改框架任何底层 runtime 源码的前提下，通过三个纯扩展点插件改变 Agent 的原生行为，并用日志与量化基准数据证明这种改变。装进同一个 profile 即互相补位：一个网页搜索工具、一套可替换的上下文压缩引擎、一条由宿主编排的深度研究流水线。每个插件都能独立安装；仓库根目录本身也是一个插件包，一次装齐三个。

## 基线版本与开发规范

- **上游仓库**：[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)
- **固定基线 Commit**：`2e39e70`（对应版本 `DeepSeek Harness 0.2.2-rc.5`，开发与全部量化评测均基于该 commit 锁定，避免 developer preview 阶段的不兼容变更影响）
- **环境要求**：DSH `>=0.2.2-rc.5 <0.3.0`（每个 manifest 都已声明）以及一个已存在的 profile。
- **安全与文档前置**：运行前请务必阅读上游仓库的 `SAFETY.md`；二次开发建议先通读上游 `docs/architecture.md`、`docs/cordis-primer.md` 与 `docs/cookbook/extension-cookbook.md`。

## 原生 DSH 运行时插件树（精简）

从源码启动（`pnpm install && pnpm run build && pnpm dsh web`）后，执行 `dsh --profile web --dump-config` 导出的原生（未挂载自定义插件前）精简插件结构如下，直观体现了其按功能域分层的插件化底座：

```text
dsh (profile: web)
├── 核心与模型层 (@deepseek-ai/dsh-base)
│   ├── llm / llm-pi-ai / llm-retry          # 模型推理与重试机制
│   ├── deepseek-account / authorization     # 账号鉴权与凭证管理
│   └── agent / agent-default-model          # 智能体调度（默认路由: deepseek-flash）
├── 会话与存储层 (@deepseek-ai/dsh-base)
│   ├── session / session-projection         # 会话状态机与事件投影
│   ├── session-persistence-jsonl            # JSONL 持久化与 SQLite 内存查询
│   └── storage-json / attachment-local      # 本地存储与附件管理
├── 交互与网关层 (@deepseek-ai/dsh-web-app)
│   ├── typert-gateway / remote-access       # API 网关与远程访问入口
│   ├── user-questions / commands / goal     # 用户交互卡片、指令与目标驱动
│   └── plan-mode                            # 规划模式（只读探索，禁写文件）
├── 沙箱与权限层 (@deepseek-ai/dsh-base)
│   ├── sandbox-local / sandbox-policy       # 沙箱策略（默认: workspace-write）
│   └── user-approval / permission-presets   # 权限预设与人工审批策略
└── 默认禁用的本地高危工具 (patched by dsh-web-app: disabled: true)
    ├── tool-bash / tool-pwsh / tool-jobs    # Web 模式下禁用本地 Shell 与后台任务
    ├── tool-fs / tool-fs-search             # Web 模式下禁用本地文件系统读写与检索
    └── tool-skill / skill-filesystem        # Web 模式下禁用本地文件系统技能加载
```

## 插件一览

| 目录 | 包名 | 提供的能力 |
| --- | --- | --- |
| [`A1_webSearcher`](./A1_webSearcher/README.md) | `@local/dsh-web-searcher` | `web_searcher` 工具：返回前 3 条结果；并在终端日志里记录每轮完整事件序列 |
| [`B2_customCompactor`](./B2_customCompactor/README.md) | `@local/dsh-custom-compaction` | `ctx.compaction` 多策略引擎（截断、去重、摘要）与 `compress-plan` 投影 |
| [`B3_subagentDeepResearch`](./B3_subagentDeepResearch/README.md) | `@local/dsh-deep-research` | `deep_research` 工具：规划器 → 并行隔离工作者 → 撰写器 → 审查器，并带**代码级工具隔离**（`tools/execute` 允许清单；无需 Agent Preset，无需 `$DSH_HOME` 配置） |

三个子包的 `@local/` 作用域是占位约定，含义是"不发布到 npm"，`@local/` 不会出现在公共注册表中。
仓库中真正对外可见的名字只有根包 `dsh-plugins-compact-deep-search`，与仓库名一致。

## 安装

```powershell
# 整套安装：一次得到 3 行（web-searcher、custom-compaction、deep-research）
dsh plugin --profile web add github:Mociel/dsh-plugins-compact-deep-search

# 只装其中一个插件：指向子目录
dsh plugin --profile web add github:Mociel/dsh-plugins-compact-deep-search#path:/A1_webSearcher
```

两种方式只选其一。根包与子目录包插入的行 id 相同，先后安装会让同名行互相冲突。

`github:Mociel/dsh-plugins-compact-deep-search` 在安装时取默认分支，并把解析到的提交固定进 profile
锁文件。升级时可以打 tag 后带 tag 重新添加
（`github:Mociel/dsh-plugins-compact-deep-search#v0.2.0`），也可以先移除再添加。

## 一键部署与测试

```powershell
npm run deploy                       # 装进 `web` profile，然后校验 3 行确实装配成功
npm run deploy -- --profile work     # 指定其它 profile
npm run deploy -- --spec ./          # 用当前工作树部署，而不是 GitHub
npm run verify                       # 只校验已有安装
npm test                             # 免模型 CLI 测试：manifest、文档配对、B2 投影、A/B 夹具、B3
npm run bench                        # 单独跑确定性压缩 A/B
npm run test:live                    # 真实模型上的压缩 A/B（约 10 分钟）
```

`npm run deploy` 是文档化 CLI 的薄封装：先执行 `dsh plugin --profile <p> add <spec>`，再用
`--dump-config` 读回装配后的配置，断言 `web-searcher`、`custom-compaction`、`deep-research`
三行都解析成了真实行——只检查依赖行被写入是不够的。

## 目录结构

```text
.
├── package.json            # 整仓插件包；`files` 决定哪些内容会被安装
├── cordis.patch.yml        # 插入 3 行插件（不含 preset 行）
├── scripts/                # deploy.mjs（安装 + 校验）、test.mjs（CLI 测试套件）
├── A1_webSearcher/         # 独立插件包
├── B2_customCompactor/     # 独立插件包
│   ├── ab/                 # 压缩开/关的一键覆盖补丁
│   └── bench/live/         # 固定任务集与实测 A/B 记录
└── B3_subagentDeepResearch/ # 独立插件包
```

每个插件目录都是一个标准 DSH 插件包：`package.json` 声明 `dsh.bundle.patch`，自带的
`cordis.patch.yml` 插入自己的行，`lib/` 放构建产物，`locale/` 放展示用元数据。根
`cordis.patch.yml` 用 `./<plugin>/lib/index.js` 这样的相对路径重复同样的行，原因是：从 git 安装的
包被打包成一个目录树，插件执行时真正存在的就是这些相对路径。

需要注意的代价：通过根包装入的行，在插件页里显示的模块入口是文件 URL，行标题也会退回默认值。想要
整洁的逐插件行与独立版本管理，请改装子目录包。

## B2 详解：A/B 开关与实测结果

`B2_customCompactor` 用一个多策略引擎替换 `ctx.compaction`：工具输出截断、重复内容去重、区间摘要。
决策层是一个纯函数式的 `compress-plan` 会话投影（`stateVersion: 3`，不碰 IO、时钟、随机数、模型），因此会话恢复后会折叠出同一份计划；执行层复用官方 `compactSurfaceRegion` 事务，日志仍保持 `compaction/start → summary → end` 的形状。

**一键切换。** `B2_customCompactor/ab/` 下的覆盖补丁作用于已安装的行，只改一个键（`config.auto`），
所以切换不需要重装：

```powershell
dsh web --patch ./B2_customCompactor/ab/compaction.off.patch.yml   # 关闭：不做任何替换
dsh web --patch ./B2_customCompactor/ab/compaction.on.patch.yml    # 开启：出厂默认
```

**量化实测表现（基于 `2e39e70`）：**

- **确定性合成夹具（11 例，`bench/runner.mjs`）**：累计输入从 7,424 降至 953 Token（降幅 **87.2%**），其中 9 例保持事实保真，2 例为专门测试旧版激进参数（`maxChars: 200`）退化行为的边界回归用例。
- **抖动消除与高压探针**：引入按执行步（step）倒推的尾部保护（`protectedTailSteps = 4` / `tailProtectTokens = 16,000`）、重读资源永久锁定与会话熔断（`maxCompactions = 8`）后，`needle-head` 任务从早期调优版本的 1,397,268 Prompt / 67 次异常折叠彻底收敛至 **27,035 Prompt / 0 次折叠**；在 386KB 超长日志高压探针中稳定触发 2 次有效折叠并准确召回目标值。
- **固定真实任务集（12 例，`B2_customCompactor/bench/live/`）**：在当前保守水位线（`32K` 高水位线 + `16K` 尾部保护）下，12 例常规任务两端成功率均保持 **12/12**，总 Prompt 为 714,925（on）对比 720,131（off，微降 0.7%），避免了小上下文场景下的无效缓存破坏。

| 分支 | 通过 | 总 Prompt | 全价输入（未命中） | 缓存读取 | 命中率 | 输出 | 压缩事件 |
|---|---|---|---|---|---|---|---|
| 关闭 (off) | 12/12 | 720,131 | 144,515 | 575,616 | 79.9% | 12,501 | 0 |
| 开启 (on) | 12/12 | 714,925 | 177,325 | 537,600 | 75.2% | 13,299 | 0 |

## B3 详解：工具隔离、人工闸门与实测表现

- **不用 Agent Preset。** 流水线启动的每个子智能体都绑定一份角色策略，并在派发前于 `tools/execute`
  瀑布式钩子里校验。`planner` / `writer` / `reviewer` 只能执行框架的 `structured_output` 通道
  （即零工具）；`worker` 只能执行 `workerAllowedTools`（默认 `web_search`、`web_fetch`）。Shell、
  文件写入以及 `deep_research` 自身（递归）都会被拒绝。因此克隆下这份仓库的人得到的是同一个边界，
  `$DSH_HOME` 里不需要任何配置。
- **人工闸门。** `requirePlanApproval: true` 时，规划器的提纲会出现在通用问题卡片中：批准，或选
  "Revise" 并填写修改意见。修订会重新规划，最多 `maxPlanRevisions`（默认 3）次，返回结果里带有
  `outlineRevisions`。提交空修订会重新提问，而不是让这次调用失败。
- **自我反思与真实探活。** 审查器检查引用覆盖率、悬空标记、伪造来源与无支撑断言，并对报告中去重后的 URL 发起真实 HTTP `HEAD` / `GET` 探活；发现的问题交回撰写器整篇重写，轮数由 `maxReviewRounds` 限制。
- **输出语言。** `reportLanguage`（`auto` / `zh` / `en`，默认 `auto`）会往规划器、工作者、撰写器的
  prompt 各追加一行语言指令，按提问的 CJK/拉丁字符比例判定。角色 prompt 本身是英文，缺了这行中文提问
  会得到英文报告；`zh` / `en` 可强制指定。
- **同题对照量化表现（基于 `2e39e70`）**：在两道实时性深度研究课题上与原生单 Agent 对比，B3 通过并发派生 11~13 个隔离会话（原生仅 1 个串行），以 3.23~3.73 倍的总 Token 与 1.62~3.20 倍的墙钟耗时，将引用真实可达率分别提升了 **+17.0pt**（86.8% vs 69.8%）与 **+22.4pt**（85.7% vs 63.3%，语种修复补测后达 **93.6%**）。

测试：`node B3_subagentDeepResearch/test/isolation.test.mjs` 与
`node B3_subagentDeepResearch/test/pipeline.test.mjs`。

## 开发

在各自目录内构建：

```powershell
cd A1_webSearcher;           pnpm exec tsc
cd B2_customCompactor;       node build.mjs
cd B3_subagentDeepResearch;  node build.mjs
```

`tsconfig.json` 通过 `paths` 把 `@deepseek-ai/*` 解析到旁边的 DSH 源码检出，所以构建需要这个检出与本仓库
相邻；运行期导入只需要 harness 本身。推送前请提交重新生成的 `lib/`：从 git 安装拿到的是一份快照，
而 harness 真正执行的是 `lib/`。

修改某个子补丁的行或它的 `config` 时，请在同一个提交里同步根 `cordis.patch.yml` 的对应行。
`engines.dsh` 与 `files` 分别决定支持的 harness 范围与安装内容，是改动时需要一并复查的两个字段。

## 已知限制

- 根包用相对路径描述行，这是打包折中，不是插件身份：开关可用，但解析不到包名。
- `npm run test:live` 会从源码检出启动 CLI（`--harness` 或 `DSH_HARNESS`）并消耗真实 token，因此特意
  不放进 `npm test`。
- B3 的隔离在执行期生效，不在目录里生效：子智能体的提示词仍可能列出被继承的工具，但调用会被拒绝。
- A1 的轮次日志与 B2/B3 的日志都是宿主侧诊断，不会出现在浏览器里。
- `testedCommit` 记录这些插件最后一次通过验证时对应的 harness 提交（当前为 `2e39e70`）。

## 文档语言

本仓库以简体中文为主语言，英文为配对本地化：根文档为 `README.md`（中文）与 `README.en.md`（英文），
每个插件的文档同样是 `<插件>/README.md` 与 `<插件>/README.en.md` 成对维护。修改一侧时请同步另一侧。

## 参与贡献

欢迎提 issue 与 PR。请保持三条约定：`src/` 与 `lib/` 同步（提交前重新构建）、文档中英成对、代码注释使用
中文并只保留解释契约与原因的部分。

## 许可证

[MIT](./LICENSE) © 2026 Yang Xia
