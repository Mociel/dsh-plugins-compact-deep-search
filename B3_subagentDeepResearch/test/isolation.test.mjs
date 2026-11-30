/**
 * 隔离测试：策略表与 `tools/execute` 守卫。
 *
 * 对克隆出的仓库而言，这些测试最关键——它们证明权限边界由插件代码强制，而不依赖 profile preset，
 * 也不依赖提示词层面的信任。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  STRUCTURED_OUTPUT_TOOL,
  bindRolePolicy,
  clearRolePolicies,
  installToolGuard,
  policyCount,
  policyOf,
} from '../lib/isolation.js'

/**
 * 在假 context 上安装守卫并返回其监听器。
 * @returns 捕获到的瀑布式钩子监听器。
 */
function captureGuard() {
  let listener
  const ctx = {
    logger: { info() {} },
    on(event, handler) {
      if (event === 'tools/execute') listener = handler
      return () => {}
    },
  }
  installToolGuard(ctx)
  assert.ok(listener !== undefined, 'the guard registered a tools/execute listener')
  return listener
}

/**
 * 按工具流水线的方式调用守卫。
 * @param listener - 捕获到的瀑布式钩子监听器。
 * @param agentId - 调用方会话 id。
 * @param name - 工具名。
 * @returns 调用是否被放行。
 */
async function dispatch(listener, agentId, name) {
  let delegated = false
  await listener({ name, agent: { id: agentId } }, async () => {
    delegated = true
    return { ok: true }
  })
  return delegated
}

test('a worker may execute only its allow-list plus structured output', async () => {
  clearRolePolicies()
  const listener = captureGuard()
  bindRolePolicy('worker-1', 'worker', ['web_search', 'web_fetch'])

  assert.equal(await dispatch(listener, 'worker-1', 'web_search'), true)
  assert.equal(await dispatch(listener, 'worker-1', 'web_fetch'), true)
  assert.equal(await dispatch(listener, 'worker-1', STRUCTURED_OUTPUT_TOOL), true)

  for (const denied of ['bash', 'pwsh', 'write', 'edit', 'read', 'deep_research', 'web_searcher']) {
    await assert.rejects(
      async () => dispatch(listener, 'worker-1', denied),
      new RegExp(`Tool "${denied}" is not available`, 'u'),
      `${denied} must be denied`,
    )
  }
})

test('an analyst role can execute no tool at all', async () => {
  clearRolePolicies()
  const listener = captureGuard()
  bindRolePolicy('planner-1', 'planner', [])

  assert.equal(await dispatch(listener, 'planner-1', STRUCTURED_OUTPUT_TOOL), true)
  assert.deepEqual([...policyOf('planner-1').allowed], [STRUCTURED_OUTPUT_TOOL])

  for (const denied of ['web_search', 'web_fetch', 'bash', 'write', 'deep_research']) {
    await assert.rejects(
      async () => dispatch(listener, 'planner-1', denied),
      /no tools at all/u,
      `${denied} must be denied for a zero-tool role`,
    )
  }
})

test('the guard ignores sessions outside the pipeline', async () => {
  clearRolePolicies()
  const listener = captureGuard()
  bindRolePolicy('worker-2', 'worker', ['web_search'])

  assert.equal(await dispatch(listener, 'lead-session', 'bash'), true, 'the lead agent keeps its tools')
  assert.equal(await dispatch(listener, 'lead-session', 'deep_research'), true)
  assert.equal(policyCount(), 1)
})

test('releasing a policy restores the child tool set', async () => {
  clearRolePolicies()
  const listener = captureGuard()
  const release = bindRolePolicy('worker-3', 'worker', ['web_search'])
  await assert.rejects(async () => dispatch(listener, 'worker-3', 'bash'), /is not available/u)
  release()
  assert.equal(policyOf('worker-3'), undefined)
  assert.equal(await dispatch(listener, 'worker-3', 'bash'), true)
  assert.equal(policyCount(), 0)
})

test('a child without a bound policy is never constrained by accident', async () => {
  clearRolePolicies()
  const listener = captureGuard()
  assert.equal(await dispatch(listener, undefined, 'bash'), true, 'an agent-less dispatch passes through')
  assert.equal(await dispatch(listener, 'some-other-child', 'bash'), true)
})
