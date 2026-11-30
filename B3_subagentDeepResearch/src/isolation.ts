/**
 * 为流水线启动的每个子智能体施加代码级工具隔离。
 *
 * 为什么不用 Agent Preset：preset 是“加法式组合”，只决定子智能体挂载哪些插件，
 * 无法移除在更大作用域中注册的工具；0.2.2-rc.5 的激活请求没有 `toolFilter`，
 * `AgentOptions` 也没有 `tools` 字段。因此不带 preset 的子智能体会继承部署全局注册的
 * 工具（shell、文件写入、本插件自己的 `deep_research`）。
 *
 * 运行时真正成立的保证是 `tools/execute` 瀑布式钩子：它在派发前拿到调用方智能体与
 * 工具名，抛出的错误会成为该次调用的工具结果。本模块在此按子会话注册严格允许清单，
 * 使每个角色只能执行插件点名的工具，与目录里声明了什么无关。
 *
 * @module @local/dsh-deep-research/isolation
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'

/**
 * 框架的结构化输出返回通道。
 *
 * 以 `outputSchema` 启动的子智能体通过调用这个合成工具上报结果，因此每个角色都必须
 * 保留它；它不产生外部副作用。
 */
export const STRUCTURED_OUTPUT_TOOL = 'structured_output'

/** 可选的、按运行收集拒绝行文的回调。 */
let denialSink: ((message: string) => void) | undefined

/**
 * 把拒绝行路由到当前运行的记录。
 *
 * 守卫每个插件 fiber 只安装一次，而记录按流水线运行创建；此 sink 是二者的连接点。
 * 残留的 sink 最多把拒绝行写进上一次运行的文件，不会改变执行限制。
 *
 * @param sink - 拒绝行的接收者；传 undefined 表示停止路由。
 */
export function setDenialSink(sink: ((message: string) => void) | undefined): void {
  denialSink = sink
}

/** 单个子智能体的强制工具策略。 */
export interface RolePolicy {
  /** 拒绝消息中显示的角色名。 */
  readonly role: string
  /** 该子智能体可执行的确切工具名。 */
  readonly allowed: ReadonlySet<string>
}

/** 按子会话 id 索引的生效策略。 */
const policies = new Map<string, RolePolicy>()

/**
 * 为刚启动的子智能体绑定策略。
 *
 * @param sessionId - 子会话 id，在激活发布后可知。
 * @param role - 供诊断使用的角色名（planner、worker、writer、reviewer）。
 * @param allowed - 该角色可执行的工具名；结构化输出通道会自动加入。
 * @returns 释放该策略的清理函数。
 */
export function bindRolePolicy(
  sessionId: string,
  role: string,
  allowed: readonly string[],
): () => void {
  policies.set(sessionId, {
    role,
    allowed: new Set([STRUCTURED_OUTPUT_TOOL, ...allowed]),
  })
  return () => {
    policies.delete(sessionId)
  }
}

/**
 * 读取某个会话绑定的策略。
 * @param sessionId - 候选会话 id。
 * @returns 对应策略；不是本流水线的子会话时返回 undefined。
 */
export function policyOf(sessionId: string): RolePolicy | undefined {
  return policies.get(sessionId)
}

/** 当前绑定的策略数量，测试使用。 */
export function policyCount(): number {
  return policies.size
}

/**
 * 为所有流水线子智能体安装派发前守卫。
 *
 * 监听器注册在插件自己的 context 上，因此能观察到进程内每次派发；只有当调用方是
 * 本流水线绑定过策略的会话时才生效。抛出的错误会成为该次调用的工具结果，这正是
 * “强制”而非“建议”的来源。
 *
 * @param ctx - 插件上下文。
 */
export function installToolGuard(ctx: Context): void {
  ctx.on('tools/execute', async (exec, next) => {
    const agent = exec.agent
    if (agent === undefined) return next()
    const policy = policies.get(agent.id)
    if (policy === undefined) return next()
    if (policy.allowed.has(exec.name)) return next()

    const allowed = [...policy.allowed].filter(name => name !== STRUCTURED_OUTPUT_TOOL)
    const detail = allowed.length === 0 ? 'no tools at all' : allowed.join(', ')
    const line = `isolation: denied "${exec.name}" for ${policy.role} child (allowed: ${detail})`
    denialSink?.(line)
    ctx.logger.info(line)
    throw new Error(`Tool "${exec.name}" is not available to a deep-research ${policy.role} role. `
      + `This role may execute: ${detail}. Continue without that tool and state what you could not verify.`)
  })
}

/** 清除全部策略，测试使用。 */
export function clearRolePolicies(): void {
  policies.clear()
}
