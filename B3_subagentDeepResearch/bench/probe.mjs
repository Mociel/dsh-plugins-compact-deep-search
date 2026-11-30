/**
 * 重新探测一次已记录 A/B 运行中的每个引用，并打印各 URL 实际返回的状态码。`run.mjs`
 * 只在收到小于 400 的响应时才把引用计为可达；本工具显示其余引用失败的原因，从而区分
 * 死链与拒绝自动化客户端的站点。
 *
 *   node bench/probe.mjs bench/runs/ab-<ts>.json [--json]
 */
import { readFileSync } from 'node:fs'

const path = process.argv[2]
if (path === undefined) throw new Error('usage: node bench/probe.mjs <bench/runs/ab-*.json>')
const run = JSON.parse(readFileSync(path, 'utf8'))

/**
 * 从文本中提取去重后的规范化 URL。
 * @param text - 回答文本。
 * @returns 规范化 URL。
 */
function urlsOf(text) {
  const matches = text.match(/\bhttps?:\/\/[^\s<>"'`\])}]+/gu) ?? []
  return [...new Set(matches.map((raw) => {
    let url = raw
    while (/[.,;:!?*_~]+$/u.test(url)) url = url.replace(/[.,;:!?*_~]+$/u, '')
    try {
      const parsed = new URL(url)
      return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/u, '')}${parsed.search}`
    } catch {
      return url.toLowerCase()
    }
  }))].filter(url => url.length > 8)
}

/**
 * 探测一个 URL 并报告其返回的状态。
 * @param url - 绝对 URL。
 * @returns 使用的方法、状态码或错误码。
 */
async function probe(url) {
  for (const method of ['HEAD', 'GET']) {
    try {
      const response = await fetch(url, { method, redirect: 'follow', signal: AbortSignal.timeout(12000) })
      if (response.status < 400) return { method, status: response.status }
      if (method === 'GET') return { method, status: response.status }
    } catch (error) {
      if (method === 'GET') return { method, status: `ERR ${error.cause?.code ?? error.name}` }
    }
  }
  return { method: 'GET', status: 'unreachable' }
}

const report = []
for (const result of run.results) {
  const urls = urlsOf(result.answer ?? '')
  const probes = await Promise.all(urls.map(async url => ({ url, ...await probe(url) })))
  const ok = probes.filter(entry => typeof entry.status === 'number' && entry.status < 400)
  const blocked = probes.filter(entry => typeof entry.status === 'number' && entry.status >= 400)
  const failed = probes.filter(entry => typeof entry.status !== 'number')
  report.push({ arm: result.mode, total: urls.length, ok: ok.length, blocked, failed })
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, undefined, 2))
} else {
  for (const arm of report) {
    console.log(`\n=== ${arm.arm}: ${arm.ok}/${arm.total} reachable`)
    for (const entry of arm.blocked) console.log(`  ${entry.status} (${entry.method}) ${entry.url}`)
    for (const entry of arm.failed) console.log(`  ${entry.status} ${entry.url}`)
  }
}
