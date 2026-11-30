/**
 * 一次隔离的子运行：`spawn` 提供方（全新子智能体，不注入父会话上下文）、调用方投递
 * （结果回到这里，而不是以父级完成通知的形式到达），以及代码级工具策略。
 *
 * 这里不请求 Agent Preset。preset 属于 profile 中的部署配置，克隆出的仓库不会携带它；
 * 因此每个子智能体改为在 {@link import('./isolation.ts')} 中绑定角色策略，由
 * `tools/execute` 守卫在派发前强制执行。planner、writer、reviewer 角色的允许清单为空，
 * 即这些子智能体无法执行任何外部工具。
 *
 * @module @local/dsh-deep-research/subagents
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SubagentActivation, SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { bindRolePolicy } from './isolation.ts'

/** 一个流水线角色交给其子智能体的全部内容。 */
export interface ChildSpec {
  /** 宿主界面与日志中显示的稳定标签。 */
  readonly label: string
  /** 在父级所有子智能体中唯一、面向模型的名称：小写字母、数字、连字符。 */
  readonly name: string
  /** 拒绝消息与记录中使用的角色名。 */
  readonly role: string
  /** 该角色可执行的工具名；结构化输出通道始终会被加入。 */
  readonly allowed: readonly string[]
  /** 该角色的任务提示词。 */
  readonly prompt: string
  /** 子智能体最终消息要校验的 JSON Schema；自由文本兜底时省略。 */
  readonly outputSchema?: ObjectJsonSchema
  /** 可选：为该子智能体固定 provider/model 路由。 */
  readonly agentOptions?: { readonly provider: string; readonly model: string }
}

/** 一次子运行的已结束结果；失败以值表示，不抛异常。 */
export type ChildRun =
  | { readonly ok: true; readonly result: SubagentResult; readonly session?: Session }
  | { readonly ok: false; readonly error: string }

/** 进程内单调递增的计数器，保证两次运行不会提出相同的子智能体名。 */
let runSequence = 0

/**
 * 生成在父会话全局唯一的子智能体名。
 *
 * 子智能体运行时会针对父级已创建的每个同级名称做保留，包括此前流水线运行中已结束的
 * 名称，因此像 `dr-planner-1` 这样的确定性名称在同一会话的第二次调用中就会冲突。
 * 用时间与序号后缀，可在 32 字符小写规则内保留可读的角色前缀。
 *
 * @param base - 可读的角色前缀。
 * @returns 唯一的子智能体名。
 */
function childName(base: string): string {
  runSequence += 1
  const stamp = Date.now().toString(36).slice(-4)
  const prefix = base.toLowerCase().replace(/[^a-z0-9-]/gu, '-').slice(0, 20)
  return `${prefix}-${stamp}${runSequence.toString(36)}`
}

/**
 * 启动一个子智能体并等待其结束，且总会释放激活对象。
 * @param ctx - 插件上下文（使用 `subagents` 与 `sessions`）。
 * @param parent - 发起调用的智能体，拥有该子智能体。
 * @param spec - 角色策略、提示词与输出 schema。
 * @param signal - 所属工具调用的取消信号。
 * @returns 子智能体的结构化结果及其会话（用于度量），或失败字符串。
 */
export async function runChild(
  ctx: Context,
  parent: Agent,
  spec: ChildSpec,
  signal?: AbortSignal,
): Promise<ChildRun> {
  let activation: SubagentActivation | undefined
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: spec.label,
        name: childName(spec.name),
        // 激活契约要求 signal；孤儿控制器即不可取消的运行，对应“没有外层信号”。
        signal: signal ?? new AbortController().signal,
        // 调用方投递：不产生父级完成通知，本次调用自己持有结果。
        delivery: 'caller',
        prompt: [{ type: 'text', text: spec.prompt }],
        parent,
        ...spec.outputSchema === undefined ? {} : { outputSchema: spec.outputSchema },
        ...spec.agentOptions === undefined ? {} : { agentOptions: spec.agentOptions },
      })
      break
    } catch (error) {
      const reason = messageOf(error)
      // 名称仍可能被并发的同级占用：换一个新后缀重试一次，而不是让整个角色失败。
      if (attempt === 1 && /DUPLICATE_AGENT_NAME|already used/u.test(reason)) continue
      const stack = error instanceof Error && error.stack !== undefined ? `\n${error.stack}` : ''
      return { ok: false, error: `could not start ${spec.label}: ${reason}${stack}` }
    }
  }
  if (activation === undefined) return { ok: false, error: `could not start ${spec.label}: no activation` }

  // 在子智能体派发任何调用之前绑定角色策略，且直到其结束之后才释放。
  const release = bindRolePolicy(activation.childId, spec.role, spec.allowed)
  try {
    // 在子智能体存活期间取得：子智能体结束后会离开会话注册表，但 Session 仍保留日志。
    const session = ctx.get('sessions')?.get(activation.childId)
    const [execution] = await Promise.allSettled([activation.result])
    const [disposal] = await Promise.allSettled([Promise.resolve().then(() => activation.dispose())])
    const disposeNote = disposal.status === 'rejected'
      ? ` (dispose also failed: ${messageOf(disposal.reason)})`
      : ''
    if (execution.status === 'rejected') {
      return { ok: false, error: `${messageOf(execution.reason)}${disposeNote}` }
    }
    return { ok: true, result: execution.value, session }
  } finally {
    release()
  }
}

/**
 * 从任意抛出值中提取可读消息。
 *
 * 被拒绝的 `startActivation` 可能携带普通对象（如 preset 注册表或提供方协商返回的带错误码
 * 失败），而不是 `Error`；此时直接用 `String(value)` 只能得到 `[object Object]`。
 *
 * @param error - 被抛出的任意值。
 * @returns 可打印文本。
 */
export function messageOf(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return code === undefined ? error.message : `${error.message} [${String(code)}]`
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    const parts = ['name', 'code', 'message', 'reason', 'detail']
      .flatMap((key) => {
        const value = record[key]
        if (value === undefined || value === null) return []
        return typeof value === 'string' ? [`${key}=${value}`] : [`${key}=${JSON.stringify(value)}`]
      })
    if (parts.length > 0) return parts.join(' ')
    try {
      return JSON.stringify(error)
    } catch (stringifyError) {
      void stringifyError
      return Object.prototype.toString.call(error)
    }
  }
  return String(error)
}
