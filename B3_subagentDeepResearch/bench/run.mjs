/**
 * A/B 基准：在相同问题与相同模型上对比原生单智能体循环与深度研究流水线。
 *
 * 两条臂都通过 `dsh --profile headless --patch <overlay>` 运行，唯一差异是插件：流水线臂插入
 * 一条 `deep_research` 行，原生臂不插。度量来自持久会话日志（提供方上报的 token
 * 用量、助手输出）以及对答案中每个引用的真实 HTTP 探测，绝不采信模型的自我报告。
 *
 *   node bench/run.mjs --question "..." --modes native,pipeline
 *
 * 选项：
 *   --question <text>   研究问题（默认为下方内置问题）
 *   --modes <list>      native,pipeline 的逗号分隔子集（默认两者）
 *   --out <dir>         输出目录（默认 bench/runs）
 *   --timeout <ms>      单次运行的墙钟上限（默认 1800000）
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')

/**
 * 查找相邻的 DeepSeek Harness 代码检出。
 * @param start - 向上搜索的起始目录。
 * @returns 检出根目录；找不到时为 undefined。
 */
function findHarness(start) {
  let dir = start
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(dir, 'deepseek-harness')
    if (existsSync(join(candidate, 'apps', 'cli', 'src', 'bin.ts'))) return candidate
    dir = dirname(dir)
  }
  return undefined
}

const HARNESS = process.env.DSH_HARNESS ?? findHarness(HERE)
if (HARNESS === undefined) {
  throw new Error('bench: no deepseek-harness checkout found; set DSH_HARNESS to one')
}
/** 生成的 overlay 紧邻本脚本存放，绝不落在与本机相关的路径上。 */
const OVERLAY_DIR = join(HERE, 'overlays')
const SESSIONS = join(homedir(), '.dsh', 'sessions')
const DEFAULT_QUESTION = 'Current state of open-source LLM inference engines in 2026: vLLM vs SGLang vs '
  + 'TensorRT-LLM — how they differ, how mature each is, and when to choose which.'

/** 解析后的命令行选项。 */
function parseArgs(argv) {
  const options = { question: DEFAULT_QUESTION, modes: ['native', 'pipeline'], out: join(HERE, 'runs'), timeout: 1_800_000 }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (flag === '--question' && value !== undefined) { options.question = value; index += 1 }
    else if (flag === '--modes' && value !== undefined) { options.modes = value.split(',').map(s => s.trim()); index += 1 }
    else if (flag === '--out' && value !== undefined) { options.out = resolve(value); index += 1 }
    else if (flag === '--timeout' && value !== undefined) { options.timeout = Number(value); index += 1 }
  }
  return options
}

/**
 * 读取 JSONL 会话日志的全部字段。
 * @param file - `session.v4.jsonl.zstd` 路径。
 * @returns 解析后的事件。
 */
function readSession(file) {
  const text = zstdDecompressSync(readFileSync(file)).toString('utf8')
  return text.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return undefined }
  }).filter(event => event !== undefined)
}

/**
 * 汇总一组会话文件中提供方上报的用量。
 * @param files - 会话日志路径。
 * @returns token 总量与助手消息条数。
 */
function sumUsage(files) {
  const totals = { input: 0, output: 0, cacheRead: 0, assistantMessages: 0 }
  for (const file of files) {
    for (const event of readSession(file)) {
      const usage = event?.data?.usage
      if (usage === undefined || usage === null) continue
      if (event.type !== 'assistant/message') continue
      totals.input += Number(usage.inputTokens ?? 0)
      totals.output += Number(usage.outputTokens ?? 0)
      totals.cacheRead += Number(usage.cacheReadTokens ?? 0)
      totals.assistantMessages += 1
    }
  }
  return totals
}

/**
 * 会话日志中最后的助手文本。
 * @param file - 会话日志路径。
 * @returns 最后一条助手消息中拼接的文本块。
 */
function finalText(file) {
  let text = ''
  for (const event of readSession(file)) {
    if (event.type !== 'assistant/message') continue
    const blocks = event?.data?.message?.content
    if (!Array.isArray(blocks)) continue
    const parts = blocks.filter(block => block?.type === 'text').map(block => block.text ?? '')
    if (parts.join('').trim().length > 0) text = parts.join('\n')
  }
  return text
}

/**
 * 某个工作目录对应的会话目录命名空间。
 * @param cwd - 本次运行的工作目录。
 * @returns `~/.dsh/sessions` 下转义后的命名空间名。
 */
function namespaceOf(cwd) {
  // DSH 会把盘符冒号及其后的分隔符折叠成一个连字符。
  return `--${resolve(cwd).replace(/[:\\/]+/gu, '-')}--`
}

/**
 * 某个命名空间下的全部会话日志路径。
 * @param cwd - 运行工作目录。
 * @returns 会话日志路径。
 */
function allSessions(cwd) {
  const dir = join(SESSIONS, namespaceOf(cwd))
  if (!existsSync(dir)) return []
  const files = []
  for (const name of readdirSync(dir)) {
    const file = join(dir, name, 'session.v4.jsonl.zstd')
    if (existsSync(file)) files.push(file)
  }
  return files
}

/**
 * 从文本中提取 http(s) URL。
 * @param text - 回答文本。
 * @returns 去除行尾标点后的 URL。
 */
function extractUrls(text) {
  const matches = text.match(/\bhttps?:\/\/[^\s<>"'`\])}]+/gu) ?? []
  return matches.map((raw) => {
    let url = raw
    while (/[.,;:!?*_~]+$/u.test(url)) url = url.replace(/[.,;:!?*_~]+$/u, '')
    return url
  }).filter(url => url.length > 8)
}

/**
 * 规范化 URL 以便去重。
 * @param url - 绝对 URL。
 * @returns 规范化后的形式。
 */
function normalize(url) {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/u, '')}${parsed.search}`
  } catch {
    return url.toLowerCase()
  }
}

/**
 * 先用 HEAD、再用 GET 探测一个 URL。
 * @param url - 绝对 URL。
 * @param timeoutMs - 单次请求超时。
 * @returns 收到小于 400 的响应时为 true。
 */
async function probe(url, timeoutMs = 8000) {
  for (const method of ['HEAD', 'GET']) {
    try {
      const response = await fetch(url, { method, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
      if (response.status < 400) return true
      if (method === 'GET') return false
    } catch {
      if (method === 'GET') return false
    }
  }
  return false
}

/**
 * 各条臂的定义：是否挂载插件、其插件配置，以及要求交付物的提示词。
 */
const ARMS = {
  native: { pipeline: false },
  pipeline: { pipeline: true, config: { reportTargetWords: 700 } },
  'pipeline-long': { pipeline: true, config: { reportTargetWords: 2600 } },
}

/**
 * 为一条臂写出 overlay。
 *
 * overlay 是生成而非提交的：它必须写明本检出构建产物的绝对路径，任何仓库都无法携带该路径。
 * 两条臂的唯一差异是插件行是否存在；凭据与模型路由共享，从而让比较只隔离插件本身。
 *
 * @param mode - 臂名。
 * @returns overlay 文件路径。
 */
function writeOverlay(mode) {
  const arm = ARMS[mode]
  const provider = process.env.DSH_BENCH_PROVIDER ?? 'deepseek-account'
  const model = process.env.DSH_BENCH_MODEL ?? 'deepseek-flash'
  const lines = [
    `# Generated by bench/run.mjs for the "${mode}" arm. Do not edit by hand.`,
    '- id: credentials',
    '  disabled: false',
    '- id: authorization',
    '  disabled: false',
    '- id: deepseek-account',
    '  disabled: false',
    '- id: agent-default-model',
    '  config:',
    `    provider: ${provider}`,
    `    model: ${model}`,
  ]
  if (arm.pipeline) {
    const config = {
      minSubtopics: 3,
      maxSubtopics: 5,
      maxConcurrent: 5,
      maxWorkerRetries: 2,
      requirePlanApproval: false,
      maxPlanRevisions: 3,
      enableReview: true,
      maxReviewRounds: 2,
      verifyCitations: true,
      citationTimeoutMs: 8000,
      ...arm.config,
    }
    lines.push('- insert:', '    - id: deep-research',
      `      name: '${join(PLUGIN_ROOT, 'lib', 'index.js').replace(/\\/gu, '/')}'`,
      '      config:')
    for (const [key, value] of Object.entries(config)) {
      lines.push(`        ${key}: ${Array.isArray(value) ? `[${value.map(item => `'${item}'`).join(', ')}]` : value}`)
    }
  }
  mkdirSync(OVERLAY_DIR, { recursive: true })
  const file = join(OVERLAY_DIR, `${mode}.patch.yml`)
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  return file
}

/**
 * 构造一条臂的提示词。
 * @param mode - 臂名。
 * @param question - 研究问题。
 * @returns 任务提示词。
 */
function promptFor(mode, question) {
  return ARMS[mode].pipeline
    ? `${question}\n\nResearch this with the deep_research tool (skipOutlineApproval: true) and then output the `
      + 'returned report verbatim as your answer.'
    : `${question}\n\nResearch this with your web search and fetch tools and answer with a single Markdown report: `
      + 'a title, an introduction, one section per area you cover, a synthesis, and a References section listing '
      + 'every source URL you actually used. Cite your sources inline as markdown links.'
}

/**
 * 运行一条臂并收集其度量。
 * @param mode - {@link ARMS} 中的臂名。
 * @param options - 解析后的 CLI 选项。
 * @returns 该臂的度量。
 */
async function runArm(mode, options) {
  const arm = ARMS[mode]
  if (arm === undefined) throw new Error(`unknown arm "${mode}"; expected one of ${Object.keys(ARMS).join(', ')}`)
  const patch = writeOverlay(mode)
  const prompt = promptFor(mode, options.question)
  const started = Date.now()
  // 本臂运行前已存在的会话；此后创建的父/子会话都是新文件。
  const before = new Set(allSessions(HARNESS))
  console.log(`\n[${mode}] running: dsh --profile headless --patch ${patch}`)
  const child = spawn(process.execPath, [
    '--import', 'tsx/esm',
    'apps/cli/src/bin.ts',
    '--profile', 'headless',
    '--patch', patch,
    prompt,
  ], {
    cwd: HARNESS,
    // 只继承 stdio：受管宿主无法创建 `stdio: 'pipe'` 所需的管道。所有度量都来自下面的会话日志。
    stdio: 'inherit',
  })
  let stdout = ''
  let stderr = ''
  const timeout = setTimeout(() => { child.kill() }, options.timeout)
  const code = await new Promise((resolveExit) => {
    child.on('exit', exitCode => resolveExit(exitCode ?? -1))
  })
  clearTimeout(timeout)
  const elapsedMs = Date.now() - started

  const files = allSessions(HARNESS).filter(file => !before.has(file))
  const usage = sumUsage(files)
  const parentFile = files
    .map(file => ({ file, mtime: statSync(file).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)[0]?.file
  const answer = parentFile === undefined ? '' : finalText(parentFile)
  const urls = [...new Set(extractUrls(answer).map(normalize))]
  const reachable = await Promise.all(urls.map(url => probe(url)))
  const words = answer.split(/\s+/u).filter(Boolean).length
  const result = {
    mode,
    exitCode: code,
    elapsedMs,
    sessionFiles: files.length,
    tokens: usage,
    words,
    citations: {
      total: extractUrls(answer).length,
      unique: urls.length,
      reachable: reachable.filter(Boolean).length,
    },
    answerChars: answer.length,
    answer,
    stdoutTail: stdout.slice(-2000),
    stderrTail: stderr.slice(-2000),
  }
  console.log(`[${mode}] ${(elapsedMs / 1000).toFixed(1)}s, ${usage.input + usage.output} tokens, `
    + `${result.citations.unique} unique refs (${result.citations.reachable} reachable), ${words} words, exit ${code}`)
  return result
}

/**
 * 把结果渲染为 Markdown 表格。
 * @param results - 已测量的各臂。
 * @param question - 共享的研究问题。
 * @returns Markdown 文本。
 */
function renderMarkdown(results, question) {
  const header = '| arm | wall time | tokens in | tokens out | total tokens | assistant messages | words | refs (unique) | refs reachable |'
  const divider = '|---|---|---|---|---|---|---|---|---|'
  const rows = results.map(result => `| ${result.mode} | ${(result.elapsedMs / 1000).toFixed(1)}s | `
    + `${result.tokens.input} | ${result.tokens.output} | ${result.tokens.input + result.tokens.output} | `
    + `${result.tokens.assistantMessages} | ${result.words} | ${result.citations.unique} | ${result.citations.reachable} |`)
  return [`# Deep-research A/B run`, '', `Question: ${question}`, '', header, divider, ...rows, ''].join('\n')
}

const options = parseArgs(process.argv.slice(2))
mkdirSync(options.out, { recursive: true })
const results = []
for (const mode of options.modes) {
  results.push(await runArm(mode, options))
}
const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
const jsonPath = join(options.out, `ab-${stamp}.json`)
writeFileSync(jsonPath, `${JSON.stringify({ question: options.question, results }, undefined, 2)}\n`, 'utf8')
const markdownPath = join(options.out, `ab-${stamp}.md`)
writeFileSync(markdownPath, renderMarkdown(results, options.question), 'utf8')
console.log(`\nwrote ${jsonPath}\nwrote ${markdownPath}`)
