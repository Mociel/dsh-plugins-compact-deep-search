[中文](./README.md) | [English](./README.en.md)

# A1_webSearcher

在 `ctx.tools` 上注册 `web_searcher` 工具：它通过 profile（配置档）中配置的网页搜索提供方（`ctx.web.search`）检索，返回最多三条结果的标题、链接与摘要；轮次结束时还会把该轮次完整的事件序列输出到终端日志。

## 功能

- **网页搜索工具 `web_searcher`**：只接收一个 `query` 参数，返回最多 3 条结果，每条包含 `title`、`url` 与 `summary`；返回文本会提示模型以 Markdown 链接形式引用相关 URL。
- **轮次事件日志**：每当一个轮次（turn）结束，向宿主终端输出该轮次的事件序列，并追加写入日志文件：`turn/start` → `agent/pre-step` → `step/start` → `tool/call` → `tools/execute` → `tool/result` → `turn/end`。
- **优雅降级**：若 profile（配置档）未启用 `ctx.web`（即未配置网页搜索提供方），工具不抛错，而是返回一条标题为 `Web search provider not configured` 的占位结果，说明需要配置搜索提供方或 API key。

## 安装

本包是一个 DSH 插件包（bundle）：`package.json` 声明了 `dsh.bundle.patch`，`cordis.patch.yml` 负责插入 `web-searcher` 行（插件名 `@local/dsh-web-searcher`）。

从 GitHub 仓库安装本目录：

```sh
dsh plugin --profile web add github:Mociel/dsh-plugins-compact-deep-search#path:/A1_webSearcher
```

也可以安装仓库根包，一次装齐三个插件（两种方式插入的行 id 相同，只能择一），见[仓库根 README](../README.md)。

此外，还可以在 Web 界面打开 **Plugins** > **Add plugin** 选择本地目录，或通过 `plugin_manager` 的 `install_bundle` 安装。安装后按提示重新加载 profile（配置档）即可生效。

## 使用

向智能体提出时效性问题（例如「上周发布了哪些新的大模型」），它会带单个 `query` 调用 `web_searcher`。工具返回最多三条结果，并提示模型引用这些链接。

## 事件日志

轮次结束时，插件输出如下日志块，同时追加写入系统临时目录下的 `dsh-web-searcher-turns.log`：

```text
[web-searcher] ===== turn event sequence =====
[web-searcher] session <session id>  turn <turn>
[web-searcher]  1. turn/start
[web-searcher]  2. agent/pre-step (step 1)
[web-searcher]  3. step/start (step 1)
...
[web-searcher] ===== end of sequence =====
```

日志仅用于诊断，写入失败不会影响轮次。

启动时还会输出一行挂载信息，包含开关状态与序列日志文件位置：

```text
[web-searcher] mounted tool=web_searcher turnTrace=on sequenceLog=<tmpdir>/dsh-web-searcher-turns.log
```

轮次事件序列默认开启（任务要求每轮输出一次完整序列）。演示或压测时可用环境变量关闭，关闭后只保留工具本身、不再安装任何事件监听器：

```powershell
$env:DSH_A1_TURN_TRACE = '0'   # 0 / false / off 关闭；留空或其它值开启
```

## 配置项与默认值

本插件不读取任何配置项：`cordis.patch.yml` 只做插件行插入，没有 `config` 段，也不暴露配置界面。搜索提供方与凭据来自 profile（配置档）的 `ctx.web`。以下固定值写死在 `src/index.ts` 中：

| 常量 / 环境变量 | 值 | 含义 |
| --- | --- | --- |
| `RESULT_LIMIT` | `3` | 单次搜索返回的结果条数上限 |
| `timeoutMs` | `30000` | 工具调用超时（毫秒） |
| `MAX_OPEN_TURNS` | `32` | 同时在内存中跟踪的未结束轮次上限 |
| `TURN_LOG_FILE` | `tmpdir()/dsh-web-searcher-turns.log` | 系统临时目录下的事件日志文件 |
| `PREFIX` | `[web-searcher]` | 日志行前缀 |
| `DSH_A1_TURN_TRACE` | 默认开启 | `0` / `false` / `off` 关闭轮次事件序列输出 |

## 已知限制

- **没有配置入口**：搜索提供方、模型与凭据只能通过 profile（配置档）的 `ctx.web` 设置，插件本身无法单独调整。
- **仅用于诊断**：事件序列只写入宿主终端与临时目录中的日志文件，不会进入浏览器端界面。
- **结果上限固定为 3 条**：不支持分页，也不会自动抓取链接正文做二次补充。
- **质量取决于提供方**：摘要缺失时回退到 `snippet`，两者都没有则显示 `(no summary provided)`；标题缺失时回退为 `url`。

## 许可证

本项目以 MIT 许可证发布，详见仓库根目录的 [LICENSE](../LICENSE)。
