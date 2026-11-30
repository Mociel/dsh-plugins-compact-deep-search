/**
 * Deep Research：由宿主编排的 `plan -> 并行隔离子智能体 -> aggregate` 流水线，
 * 以单个工具的形式暴露。
 *
 * 调用方智能体不亲自驱动扇出：它调用 `deep_research`，插件自己运行各阶段，因此工作不会
 * 退化成串行的单线程搜索循环。每个角色都是全新的 `spawn` 子智能体，各有自己的工具允许清单：
 *
 *   planner  - 无工具；把请求拆成 3-5 个章节
 *   worker   - 仅 web_search + web_fetch；每个章节一个隔离子智能体
 *   writer   - 无工具；只接收摘要与引用元数据
 *   reviewer - 无工具；用同一批摘要核查草稿
 *
 * @module @local/dsh-deep-research
 */

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import z from '@deepseek-ai/schemastery'
import { installToolGuard } from './isolation.ts'
import { ResearchLog } from './log.ts'
import { runPipeline, type PipelineSettings } from './pipeline.ts'
import type { PipelineResult } from './pipeline.ts'

/** 固定的 provider/model 路由。 */
export interface ModelRoute {
  readonly provider: string
  readonly model: string
}

/** 插件配置；每个字段都可以从插件包补丁中修改。 */
export interface Config {
  /**
   * 研究者子智能体可执行的工具。其余一切——shell、文件写入、本插件自己的 `deep_research`——
   * 都会在派发前被 `tools/execute` 守卫拒绝。默认集合刻意保持只读。
   */
  readonly workerAllowedTools: string[]
  /** 记录中用于归属搜索调用的工具名。 */
  readonly searchTool: string
  /** 提纲章节数下限。 */
  readonly minSubtopics: number
  /** 提纲章节数上限。 */
  readonly maxSubtopics: number
  /** 同时运行的工作者上限。 */
  readonly maxConcurrent: number
  /** 章节在被报告为失败之前的尝试次数。 */
  readonly maxWorkerRetries: number
  /** 是否让人工审查提纲后再进入扇出。 */
  readonly requirePlanApproval: boolean
  /** 提纲被拒后允许的重新规划次数。 */
  readonly maxPlanRevisions: number
  /** 是否运行审查器关口。 */
  readonly enableReview: boolean
  /** 报告带着问题清单交付之前允许的审查轮数。 */
  readonly maxReviewRounds: number
  /** 是否对每个参考 URL 做网络探测。 */
  readonly verifyCitations: boolean
  /** 单次探测的超时时间，单位毫秒。 */
  readonly citationTimeoutMs: number
  /** 目标报告长度，单位为词。 */
  readonly reportTargetWords: number
  /**
   * 正文语言：`auto` 跟随提问，`zh` / `en` 强制指定。
   * 提示词本身是英文，缺少这一项时所有角色都会用英文作答。
   */
  readonly reportLanguage: string
  /** 可选的记录文件；为空则禁用。 */
  readonly logFile: string
  /** 可选的报告保存目录；为空时仅当传入 `saveTo` 才保存。 */
  readonly outputDir: string
  /** 规划器的可选固定路由。 */
  readonly plannerModel?: ModelRoute
  /** 工作者的可选固定路由。 */
  readonly workerModel?: ModelRoute
  /** 撰写器的可选固定路由。 */
  readonly writerModel?: ModelRoute
  /** 审查器的可选固定路由。 */
  readonly reviewerModel?: ModelRoute
}

/** 面向加载器的插件名。 */
export const name = 'deep-research'

/** 本插件激活前需要就绪的服务。 */
export const inject = ['tools', 'subagents', 'systemPrompt']

const routeSchema: z<ModelRoute> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
})

/** 带部署默认值的已校验配置。 */
export const Config: z<Config> = z.object({
  workerAllowedTools: z.array(z.string()).default(['web_search', 'web_fetch']),
  searchTool: z.string().default('web_search'),
  minSubtopics: z.number().step(1).min(2).default(3),
  maxSubtopics: z.number().step(1).min(3).default(5),
  maxConcurrent: z.number().step(1).min(1).default(5),
  maxWorkerRetries: z.number().step(1).min(1).default(2),
  requirePlanApproval: z.boolean().default(true),
  maxPlanRevisions: z.number().step(1).min(0).default(3),
  enableReview: z.boolean().default(true),
  maxReviewRounds: z.number().step(1).min(1).default(2),
  verifyCitations: z.boolean().default(true),
  citationTimeoutMs: z.number().step(1).min(1000).default(8000),
  reportTargetWords: z.number().step(1).min(400).default(1200),
  reportLanguage: z.string().default('auto'),
  logFile: z.string().default(''),
  outputDir: z.string().default(''),
  // `.default(undefined)`：schemastery 会为对象 schema 隐式补上 `{}` 默认值，
  // 而该值无法通过必填的 provider/model 校验。
  plannerModel: routeSchema.default(undefined as never),
  workerModel: routeSchema.default(undefined as never),
  writerModel: routeSchema.default(undefined as never),
  reviewerModel: routeSchema.default(undefined as never),
})

/** 本插件加入提示词的常驻指令所在的章节名。 */
const POLICY_SECTION = 'deep-research:policy'

const POLICY_TEXT = 'This deployment can run deep research as a fan-out pipeline: the `deep_research` tool plans '
  + '3-5 sections, dispatches an isolated researcher per section in parallel, and writes one cited report.\n\n'
  + 'Use it when a request needs multi-part, current external evidence - a landscape, comparison, market or '
  + 'technical survey, "research X", "what is the state of Y", or anything whose answer spans several areas that '
  + 'each need their own sources.\n\n'
  + 'Do not reproduce that pipeline yourself with sequential web_search calls: that is exactly the behaviour this '
  + 'tool replaces, and it is slower and less sourced. A single-fact lookup, a follow-up about a report already '
  + 'delivered, or work inside files does not need it.\n\n'
  + 'When you call it, do not add research of your own: present the returned report to the user as the deliverable, '
  + 'keeping its citations, and mention the pipeline measurements only if they are useful.'

const TOOL_DESCRIPTION = 'Run a deep-research pipeline and return a Markdown report with verified references. '
  + 'The pipeline plans 3-5 sections, runs one isolated researcher per section in parallel (each with only '
  + 'web_search and web_fetch), aggregates their summaries, then reviews the draft for unsupported claims before '
  + 'returning it. Use this instead of searching sequentially yourself for multi-part questions.'

/** 工具参数。 */
interface ToolArgs {
  /** 研究请求。 */
  readonly question?: string
  /** 可选：同时把报告写入该路径。 */
  readonly saveTo?: string
  /** 本次调用是否覆盖配置中的提纲审批关口。 */
  readonly skipOutlineApproval?: boolean
}

/**
 * 把配置与单次调用覆盖项合并成解析后的流水线设置。
 * @param config - 已校验的插件配置。
 * @param args - 工具参数。
 * @returns 单次运行的设置。
 */
function settingsOf(config: Config, args: ToolArgs): PipelineSettings {
  const routes: PipelineSettings['routes'] = {
    ...config.plannerModel === undefined ? {} : { planner: config.plannerModel },
    ...config.workerModel === undefined ? {} : { worker: config.workerModel },
    ...config.writerModel === undefined ? {} : { writer: config.writerModel },
    ...config.reviewerModel === undefined ? {} : { reviewer: config.reviewerModel },
  }
  return {
    routes,
    workerAllowedTools: config.workerAllowedTools,
    searchTool: config.searchTool,
    minSubtopics: Math.min(config.minSubtopics, config.maxSubtopics),
    maxSubtopics: Math.max(config.minSubtopics, config.maxSubtopics),
    maxConcurrent: config.maxConcurrent,
    maxWorkerRetries: config.maxWorkerRetries,
    requirePlanApproval: args.skipOutlineApproval === true ? false : config.requirePlanApproval,
    maxPlanRevisions: config.maxPlanRevisions,
    enableReview: config.enableReview,
    maxReviewRounds: config.maxReviewRounds,
    verifyCitations: config.verifyCitations,
    citationTimeoutMs: config.citationTimeoutMs,
    reportTargetWords: config.reportTargetWords,
    reportLanguage: config.reportLanguage,
  }
}

/**
 * 把流水线结果转换为工具的结构化结果。
 * @param result - 已完成的流水线。
 * @returns 由工具 schema 校验的值。
 */
function toToolOutput(result: PipelineResult): Record<string, unknown> {
  return {
    report: result.report,
    words: result.words,
    outlineRevisions: result.outlineRevisions,
    outline: {
      thesis: result.outline.thesis,
      subtopics: result.outline.subtopics.map(subtopic => ({
        id: subtopic.id,
        title: subtopic.title,
        focus: subtopic.focus,
      })),
    },
    workers: result.workers.map(worker => ({
      id: worker.subtopic.id,
      title: worker.subtopic.title,
      searches: [...worker.searches],
      citations: worker.digest?.citations.length ?? 0,
      elapsedMs: worker.elapsedMs,
      tokens: worker.tokens.input + worker.tokens.output,
      attempts: worker.attempts,
      ...worker.error === undefined ? {} : { error: worker.error },
    })),
    citations: {
      total: result.citations.total,
      unique: result.citations.unique,
      provenanced: result.citations.provenanced,
      reachable: result.citations.reachable,
      inlineMarkers: result.citations.inlineMarkers,
      unknown: [...result.citations.unknown],
    },
    metrics: {
      plannerMs: result.metrics.plannerMs,
      fanoutMs: result.metrics.fanoutMs,
      writerMs: result.metrics.writerMs,
      reviewMs: result.metrics.reviewMs,
      totalMs: result.metrics.totalMs,
      plannerTokens: result.metrics.plannerTokens.input + result.metrics.plannerTokens.output,
      workerTokens: result.metrics.workerTokens.input + result.metrics.workerTokens.output,
      writerTokens: result.metrics.writerTokens.input + result.metrics.writerTokens.output,
      reviewerTokens: result.metrics.reviewerTokens.input + result.metrics.reviewerTokens.output,
      totalTokens: result.metrics.totalTokens.input + result.metrics.totalTokens.output,
      reviewRounds: result.metrics.reviewRounds,
      reviewPassed: result.metrics.reviewPassed,
    },
    ...result.review === undefined ? {} : {
      review: {
        passed: result.review.passed,
        issues: [...result.review.issues],
      },
    },
    ...result.savedPath === undefined ? {} : { savedPath: result.savedPath },
    trace: [...result.trace],
  }
}

/**
 * 注册 `deep_research` 工具及其常驻提示词指令。
 * @param ctx - 插件上下文。
 * @param config - 已校验的配置。
 */
export function apply(ctx: Context, config: Config): void {
  // 硬隔离：流水线启动的每个子智能体都绑定角色策略，守卫在工具派发前强制执行。
  // 它不需要 profile 配置，因此克隆出的仓库行为完全一致。
  installToolGuard(ctx)

  ctx.systemPrompt.section({
    name: POLICY_SECTION,
    // 位于 plan/team 策略段之前：这是部署级的路由规则。
    order: 400,
    text: POLICY_TEXT,
  })

  ctx.tools.register({
    name: 'deep_research',
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'The research request, in full. Include scope, constraints, and what a useful answer '
            + 'must contain; the planner turns this into the outline.',
        },
        saveTo: {
          type: 'string',
          description: 'Optional absolute path to also write the Markdown report to.',
        },
        skipOutlineApproval: {
          type: 'boolean',
          description: 'Skip the human outline review for this call. Only use when the user already asked you '
            + 'not to pause for approval.',
        },
      },
      required: ['question'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          report: { type: 'string' },
          words: { type: 'number' },
          outlineRevisions: { type: 'number' },
          savedPath: { type: 'string' },
          outline: {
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
                  },
                  required: ['id', 'title', 'focus'],
                },
              },
            },
            required: ['thesis', 'subtopics'],
          },
          workers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                searches: { type: 'array', items: { type: 'string' } },
                citations: { type: 'number' },
                elapsedMs: { type: 'number' },
                tokens: { type: 'number' },
                attempts: { type: 'number' },
                error: { type: 'string' },
              },
              required: ['id', 'title', 'searches', 'citations', 'elapsedMs', 'tokens', 'attempts'],
            },
          },
          citations: {
            type: 'object',
            additionalProperties: false,
            properties: {
              total: { type: 'number' },
              unique: { type: 'number' },
              provenanced: { type: 'number' },
              reachable: { type: 'number' },
              inlineMarkers: { type: 'number' },
              unknown: { type: 'array', items: { type: 'string' } },
            },
            required: ['total', 'unique', 'provenanced', 'reachable', 'inlineMarkers', 'unknown'],
          },
          metrics: {
            type: 'object',
            additionalProperties: false,
            properties: {
              plannerMs: { type: 'number' },
              fanoutMs: { type: 'number' },
              writerMs: { type: 'number' },
              reviewMs: { type: 'number' },
              totalMs: { type: 'number' },
              plannerTokens: { type: 'number' },
              workerTokens: { type: 'number' },
              writerTokens: { type: 'number' },
              reviewerTokens: { type: 'number' },
              totalTokens: { type: 'number' },
              reviewRounds: { type: 'number' },
              reviewPassed: { type: 'boolean' },
            },
            required: [
              'plannerMs', 'fanoutMs', 'writerMs', 'reviewMs', 'totalMs', 'plannerTokens',
              'workerTokens', 'writerTokens', 'reviewerTokens', 'totalTokens', 'reviewRounds', 'reviewPassed',
            ],
          },
          review: {
            type: 'object',
            additionalProperties: false,
            properties: {
              passed: { type: 'boolean' },
              issues: { type: 'array', items: { type: 'string' } },
            },
            required: ['passed', 'issues'],
          },
          trace: { type: 'array', items: { type: 'string' } },
        },
        required: ['report', 'words', 'outlineRevisions', 'outline', 'workers', 'citations', 'metrics', 'trace'],
      },
      render(_args, rawValue) {
        const output = rawValue as Record<string, unknown>
        const report = typeof output.report === 'string' ? output.report : ''
        const metrics = output.metrics as Record<string, unknown> | undefined
        const citations = output.citations as Record<string, unknown> | undefined
        const footer = metrics === undefined || citations === undefined
          ? ''
          : `\n\n---\nPipeline: ${(Number(metrics.totalMs) / 1000).toFixed(1)}s total (fan-out `
            + `${(Number(metrics.fanoutMs) / 1000).toFixed(1)}s), ${Number(metrics.totalTokens)} tokens, `
            + `${Number(citations.unique)} references (${Number(citations.provenanced)} provenanced), `
            + `${Number(metrics.reviewRounds)} review round(s).`
        return [{
          type: 'text',
          text: `${report}${footer}\n\nPresent this report to the user as the deliverable, keeping its citations intact.`,
        }]
      },
    },
    async execute(rawArgs, exec) {
      const args = rawArgs as ToolArgs
      const question = args.question?.trim() ?? ''
      if (question.length === 0) throw new Error('deep_research requires a non-empty research question')
      const agent = exec.agent
      if (agent === undefined) throw new Error('deep_research requires a calling agent')
      if (delegationDepthOf(agent) > 0) {
        throw new Error('deep_research cannot be called from inside a subagent; the top-level agent owns the pipeline')
      }

      const log = new ResearchLog(ctx.logger, config.logFile.length === 0 ? undefined : config.logFile)
      const saveTo = args.saveTo ?? (config.outputDir.length === 0
        ? undefined
        : join(config.outputDir, `${new Date().toISOString().replace(/[:.]/gu, '-')}-deep-research.md`))
      const result = await runPipeline(ctx, agent, {
        question,
        settings: settingsOf(config, args),
        log,
        ...saveTo === undefined ? {} : { saveTo },
      }, exec.signal)
      return toToolOutput(result)
    },
  })

  ctx.logger.info('deep-research: mounted (worker tools: %o; analyst roles: zero tools)',
    [...config.workerAllowedTools])
}
