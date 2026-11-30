/**
 * 各角色共享的值类型，以及每个流水线角色必须满足的结构化输出 schema。
 *
 * 线上 schema 遵循 JSON Schema：对象级 `required` 数组与 `additionalProperties: false`，
 * 这是子智能体结构化输出校验器接受的形态。
 *
 * @module @local/dsh-deep-research/types
 */

import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'

/** 规划器产出的提纲中的一个章节。 */
export interface Subtopic {
  /** 稳定短 id（`s1`、`s2`……），用于把工作者与其提纲行对应起来。 */
  readonly id: string
  /** 章节标题，在最终报告中成为 `##` 标题。 */
  readonly title: string
  /** 本章节必须确立的内容，一到两句话。 */
  readonly focus: string
  /** 工作者必须回答的具体问题。 */
  readonly keyQuestions: readonly string[]
  /** 规划器建议的起始搜索查询。 */
  readonly searchSeeds: readonly string[]
}

/** 规划器输出：3-5 个互不重叠、覆盖用户问题的章节。 */
export interface Outline {
  /** 一句话复述整份报告要回答什么。 */
  readonly thesis: string
  /** 有序章节，3 到 5 个。 */
  readonly subtopics: readonly Subtopic[]
}

/** 工作者实际读到或在搜索结果中看到的来源。 */
export interface Citation {
  /** 页面标题。 */
  readonly title: string
  /** 绝对 http(s) URL，绝不可编造。 */
  readonly url: string
  /** 该来源贡献了什么，一句话。 */
  readonly note: string
}

/** 工作者输出：有界摘要及其证据。 */
export interface Digest {
  /** 本工作者被分配到的提纲 id。 */
  readonly subtopicId: string
  /** 章节标题，从任务中回显。 */
  readonly title: string
  /** 不超过 220 词、概括来源说法的摘要。 */
  readonly summary: string
  /** 4-8 条独立发现，每条都能对应到一个引用序号。 */
  readonly findings: readonly string[]
  readonly citations: readonly Citation[]
  /** 工作者执行过的确切查询串，按顺序排列。 */
  readonly searchQueries: readonly string[]
  /** 来源未能解决的部分。 */
  readonly gaps: readonly string[]
}

/** 撰写器输出：拼装好的报告。 */
export interface Draft {
  /** 完整 Markdown 报告，包含 `## References` 段。 */
  readonly markdown: string
  /** References 段中出现的全部 URL，按引用顺序排列。 */
  readonly referenceUrls: readonly string[]
}

/** 审查器对草稿的判定。 */
export interface Verdict {
  /** 仅当报告无需再改即可交付时为 true。 */
  readonly passed: boolean
  /** 阻断性或提示性问题，各一句话。 */
  readonly issues: readonly string[]
  /** 引用来源并不支持的断言。 */
  readonly unsupportedClaims: readonly string[]
  /** 找不到对应参考文献条目的引用标记。 */
  readonly missingCitations: readonly string[]
}

/** 从子会话自身助手消息累加出的 token 计数。 */
export interface TokenTotals {
  /** 提供方上报的提示 token。 */
  readonly input: number
  /** 提供方上报的补全 token。 */
  readonly output: number
}

/** 从子会话日志回读的一次工具调用。 */
export interface RecordedToolCall {
  /** 子智能体看到的工具名。 */
  readonly name: string
  /** 模型发送的原始 JSON 参数串。 */
  readonly arguments: string
}

/** 单个工作者的结果，含子智能体内部实际发生了什么。 */
export interface WorkerOutcome {
  /** 分配给本工作者的提纲行。 */
  readonly subtopic: Subtopic
  /** 子智能体成功完成时解析出的摘要。 */
  readonly digest?: Digest
  /** 子智能体未能产出可用摘要时的失败文本。 */
  readonly error?: string
  /** 仅本工作者的墙钟耗时，单位毫秒。 */
  readonly elapsedMs: number
  /** 本工作者会话消耗的 token。 */
  readonly tokens: TokenTotals
  /** 子智能体实际发出的每次工具调用，按顺序排列。 */
  readonly toolCalls: readonly RecordedToolCall[]
  /** 从子智能体自己的 `web_search` 调用中提取的查询串。 */
  readonly searches: readonly string[]
  /** 该摘要来自首次尝试还是重试。 */
  readonly attempts: number
}

/** 单份报告的引用校验汇总。 */
export interface CitationReport {
  /** 报告中任意位置出现的全部 http(s) URL。 */
  readonly total: number
  /** 规范化后的不同 URL 数。 */
  readonly unique: number
  /** 工作者真实返回过的不同 URL 数。 */
  readonly provenanced: number
  /** 以成功状态响应的不同 URL 数。 */
  readonly reachable: number
  /** 没有任何工作者返回过的不同 URL。 */
  readonly unknown: readonly string[]
  /** 可达性探测失败的不同 URL。 */
  readonly unreachable: readonly string[]
  /** 报告正文中使用的 `[n]` 标记数。 */
  readonly inlineMarkers: number
}

/** 返回给调用智能体的整条流水线度量。 */
export interface PipelineMetrics {
  /** 规划器墙钟耗时。 */
  readonly plannerMs: number
  /** 最慢工作者的墙钟耗时（扇出阶段是并行的）。 */
  readonly fanoutMs: number
  /** 撰写器在所有撰写轮次中的墙钟耗时。 */
  readonly writerMs: number
  /** 审查器在所有审查轮次中的墙钟耗时。 */
  readonly reviewMs: number
  /** 整次工具调用的端到端墙钟耗时。 */
  readonly totalMs: number
  readonly plannerTokens: TokenTotals
  /** 所有工作者 token 之和。 */
  readonly workerTokens: TokenTotals
  /** 撰写器所有轮次的 token。 */
  readonly writerTokens: TokenTotals
  /** 审查器所有轮次的 token。 */
  readonly reviewerTokens: TokenTotals
  /** 所有子智能体提供方上报 token 之和。 */
  readonly totalTokens: TokenTotals
  /** 实际执行的审查轮数。 */
  readonly reviewRounds: number
  /** 末次审查是否通过（审查关闭时为 false）。 */
  readonly reviewPassed: boolean
}

/** 规划器的结构化输出。 */
export const OUTLINE_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    thesis: { type: 'string' },
    subtopics: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          focus: { type: 'string' },
          keyQuestions: { type: 'array', items: { type: 'string' } },
          searchSeeds: { type: 'array', items: { type: 'string' } },
        },
        required: ['id', 'title', 'focus', 'keyQuestions', 'searchSeeds'],
      },
    },
  },
  required: ['thesis', 'subtopics'],
}

/** 工作者的结构化输出。 */
export const DIGEST_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    subtopicId: { type: 'string' },
    title: { type: 'string' },
    summary: { type: 'string' },
    findings: { type: 'array', items: { type: 'string' } },
    citations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          url: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['title', 'url', 'note'],
      },
    },
    searchQueries: { type: 'array', items: { type: 'string' } },
    gaps: { type: 'array', items: { type: 'string' } },
  },
  required: ['subtopicId', 'title', 'summary', 'findings', 'citations', 'searchQueries', 'gaps'],
}

/** 撰写器的结构化输出。 */
export const DRAFT_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    markdown: { type: 'string' },
    referenceUrls: { type: 'array', items: { type: 'string' } },
  },
  required: ['markdown', 'referenceUrls'],
}

/**
 * 审查器的结构化输出。
 *
 * 刻意保持扁平且短小：当判定载荷携带四个平行的中文字符串数组时，模型最容易把它输出成
 * 非法 JSON，而一次判定失败过去会直接丢弃已完成的报告。因此撰写器需要修的全部内容都
 * 进入 `issues`，并以首词打标签。
 */
export const VERDICT_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    passed: { type: 'boolean' },
    issues: { type: 'array', items: { type: 'string' } },
  },
  required: ['passed', 'issues'],
}
