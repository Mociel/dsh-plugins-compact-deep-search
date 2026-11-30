/**
 * 对成品报告做引用核查：报告带了多少 URL、其中多少由工作者真实返回（来源可溯），
 * 以及多少能响应真实请求（可达性）。来源核查负责抓伪造来源，可达性负责抓失效链接。
 *
 * @module @local/dsh-deep-research/citations
 */

import type { CitationReport, Digest } from './types.ts'

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`\])}]+/gu
const TRAILING = /[.,;:!?*_~]+$/u
const REFERENCES_HEADING = /^#{1,6}\s*references?\b.*$/imu

/**
 * 去掉 Markdown 链接偶然吸收的行尾标点。
 * @param raw - 匹配到的 URL 文本。
 * @returns 去除行尾标点后的 URL。
 */
function trimUrl(raw: string): string {
  let url = raw
  while (TRAILING.test(url)) url = url.replace(TRAILING, '')
  return url
}

/**
 * 文本中所有 http(s) URL，按出现顺序排列并保留重复。
 * @param text - Markdown 或 JSON 文本。
 * @returns 匹配到的 URL。
 */
export function extractUrls(text: string): string[] {
  const matches = text.match(URL_PATTERN)
  if (matches === null) return []
  return matches.map(trimUrl).filter(url => url.length > 8)
}

/**
 * 用于把报告 URL 与工作者返回的 URL 做比较的规范形式。
 * @param url - 绝对 URL。
 * @returns 协议与主机小写的形式，去掉默认端口、片段与行尾斜杠。
 */
export function normalizeUrl(url: string): string {
  const trimmed = trimUrl(url.trim())
  try {
    const parsed = new URL(trimmed)
    const host = parsed.host.toLowerCase()
    const path = parsed.pathname.replace(/\/+$/u, '')
    return `${parsed.protocol.toLowerCase()}//${host}${path}${parsed.search}`
  } catch (error) {
    // 无法解析的 URL 按原文小写比较，可达性探测会拒掉它们。
    return trimmed.toLowerCase()
  }
}

/**
 * 报告 References 标题下列出的 URL。
 * @param markdown - 报告正文。
 * @returns 该段中规范化的不同 URL；没有该段时返回 []。
 */
export function referenceSectionUrls(markdown: string): string[] {
  const match = REFERENCES_HEADING.exec(markdown)
  if (match === null) return []
  const section = markdown.slice(match.index)
  return distinct(extractUrls(section).map(normalizeUrl))
}

/**
 * 去重并保留首次出现顺序。
 * @param values - 候选字符串。
 * @returns 去重后的值。
 */
export function distinct<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}

/**
 * 正文中 `[n]` 引用标记的数量。
 * @param markdown - 报告正文。
 * @returns 标记总数。
 */
export function countInlineMarkers(markdown: string): number {
  const matches = markdown.match(/\[\d+\]/gu)
  return matches === null ? 0 : matches.length
}

/**
 * 每个工作者真实返回过的规范化 URL 集合。
 * @param digests - 成功的工作者摘要。
 * @returns 规范化 URL。
 */
export function provenancedUrls(digests: readonly Digest[]): Set<string> {
  const urls = new Set<string>()
  for (const digest of digests) {
    for (const citation of digest.citations) urls.add(normalizeUrl(citation.url))
  }
  return urls
}

/**
 * 用一次短 HEAD 请求探测 URL，失败时退回 GET。
 * @param url - 绝对 URL。
 * @param timeoutMs - 单次请求超时。
 * @param signal - 所属工具调用的取消信号。
 * @returns 返回小于 400 的响应时为 true。
 */
async function probe(url: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  for (const method of ['HEAD', 'GET'] as const) {
    try {
      const response = await fetch(url, {
        method,
        redirect: 'follow',
        signal: signal === undefined
          ? AbortSignal.timeout(timeoutMs)
          : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        headers: { 'user-agent': 'dsh-deep-research/0.1 (citation check)' },
      })
      if (response.status < 400) return true
      if (method === 'GET') return false
    } catch (error) {
      // HEAD 被拒（405、TLS 异常、超时）时改用 GET 重试；GET 被拒即视为死链。
      if (method === 'GET') return false
    }
  }
  return false
}

/** {@link validateCitations} 的选项。 */
export interface ValidateOptions {
  /** 是否发送网络探测；false 使结果离线可确定。 */
  readonly verifyReachable: boolean
  /** 单次探测的超时时间。 */
  readonly timeoutMs: number
  /** 所属工具调用的取消信号。 */
  readonly signal?: AbortSignal
}

/**
 * 统计报告的引用情况。
 * @param markdown - 报告正文。
 * @param digests - 成功的工作者摘要（唯一可采信的来源）。
 * @param options - 探测设置。
 * @returns 各项计数以及有问题的 URL。
 */
export async function validateCitations(
  markdown: string,
  digests: readonly Digest[],
  options: ValidateOptions,
): Promise<CitationReport> {
  const all = extractUrls(markdown).map(normalizeUrl)
  const unique = distinct(all)
  const known = provenancedUrls(digests)
  const unknown = unique.filter(url => !known.has(url))
  const unreachable: string[] = []
  let reachable = 0
  if (options.verifyReachable) {
    const results = await Promise.all(
      unique.map(async (url) => ({ url, ok: await probe(url, options.timeoutMs, options.signal) })),
    )
    for (const result of results) {
      if (result.ok) reachable += 1
      else unreachable.push(result.url)
    }
  }
  return {
    total: all.length,
    unique: unique.length,
    provenanced: unique.length - unknown.length,
    reachable,
    unknown,
    unreachable,
    inlineMarkers: countInlineMarkers(markdown),
  }
}
