/**
 * 撰写器角色：把工作者摘要聚合为一份 Markdown 报告。它以空工具允许清单运行，且只收到摘要——
 * 有界总结、发现、缺口与引用元数据——永远拿不到原始页面、搜索转储或工作者记录。因此聚合
 * 无法翻阅原始工具输出，只能组织工作者已经得出的结论。
 *
 * 引用编号在撰写器运行前由宿主固定，References 段又根据撰写器实际用到的标记重建，因此
 * 伪造条目无法存活到交付的报告里。
 *
 * @module @local/dsh-deep-research/writer
 */
import { distinct, normalizeUrl } from "./citations.js";
import { languageDirective } from "./language.js";
import { runChild } from "./subagents.js";
import { sumUsage } from "./usage.js";
import { DRAFT_SCHEMA } from "./types.js";
/**
 * 由摘要构建固定引用表，按规范化 URL 去重。
 * @param digests - 成功的工作者摘要，按提纲顺序排列。
 * @returns 带编号的条目。
 */
export function buildCitationTable(digests) {
    const entries = [];
    const seen = new Set();
    for (const digest of digests) {
        for (const citation of digest.citations) {
            const key = normalizeUrl(citation.url);
            if (seen.has(key))
                continue;
            seen.add(key);
            entries.push({ index: entries.length + 1, title: citation.title, url: citation.url, section: digest.subtopicId });
        }
    }
    return entries;
}
/**
 * 把一份摘要渲染成写入提示词的紧凑段落。
 * @param digest - 摘要。
 * @param table - 用于引用编号的引用表。
 * @returns 提示词文本。
 */
function digestBlock(digest, table) {
    const numbers = table
        .filter(entry => entry.section === digest.subtopicId)
        .map(entry => entry.index);
    return [
        `### ${digest.subtopicId}: ${digest.title}`,
        `Summary: ${digest.summary}`,
        digest.findings.length === 0 ? 'Findings: (none stated)' : `Findings:\n${digest.findings.map(f => `- ${f}`).join('\n')}`,
        `Source numbers for this section: ${numbers.length === 0 ? '(none)' : numbers.map(n => `[${n}]`).join(', ')}`,
        digest.gaps.length === 0 ? 'Gaps: (none stated)' : `Gaps:\n${digest.gaps.map(g => `- ${g}`).join('\n')}`,
    ].join('\n');
}
/**
 * 构造撰写器提示词。
 * @param options - 撰写选项。
 * @returns 提示词文本。
 */
function writerPrompt(options) {
    const sources = options.table.map(entry => `[${entry.index}] ${entry.title} —${entry.url}`).join('\n');
    const lines = [
        'Role: writer. Assemble the final report from the research digests below; you cannot look anything up. You have no usable tools: any tool call is rejected by the host.',
        '',
        languageDirective(options.language),
        `Research request: ${options.question}`,
        '',
        `Report thesis: ${options.outline.thesis}`,
        '',
        'You are writing the final deep-research report from the digests below. Rules:',
        '- Structure: a level-1 title, a short framing paragraph, one level-2 section per digest in the given order, '
            + 'then a "## Synthesis" section that answers the request directly, drawing the sections together.',
        `- Length: about ${options.targetWords} words of substantive prose. No filler, no restating the question.`,
        '- Citation discipline: every paragraph carrying a factual claim must end the claim with at least one marker '
            + 'such as [3] referring to the numbered sources below. Do not cite the same source for everything.',
        '- Use only the numbered sources below. Never introduce a new URL, and never write a URL in the body text.',
        '- Do NOT write the References section: the host appends it from the markers you used. End the report after '
            + 'the Synthesis section.',
        '- Where a section reported gaps, say what is still unsettled instead of guessing. Note disagreement between '
            + 'sections explicitly.',
        '- Attributable attribution: if a digest finding conflicts with another section, report the conflict rather '
            + 'than silently picking one.',
        '',
        'Numbered sources (the only admissible evidence):',
        sources.length === 0 ? '(none)' : sources,
        '',
        'Digests:',
        options.digests.map(digest => digestBlock(digest, options.table)).join('\n\n'),
    ];
    if (options.previous !== undefined && options.issues !== undefined && options.issues.length > 0) {
        lines.push('', 'A reviewer rejected your previous draft. Rewrite it in full, fixing these findings:');
        lines.push(...options.issues.map(issue => `- ${issue}`));
        lines.push('', 'Previous draft (for reference; fix it, do not copy its problems):', options.previous);
    }
    return lines.join('\n');
}
/**
 * 正文中（不含 References 段）使用的标记。
 * @param markdown - 草稿报告。
 * @returns 按出现顺序排列的标记编号，保留重复。
 */
function markerNumbers(markdown) {
    const body = markdown.replace(/^#{1,6}\s*references?\b[\s\S]*$/imu, '');
    const matches = body.match(/\[(\d+)\]/gu) ?? [];
    return matches.flatMap((match) => {
        const digits = /\d+/u.exec(match);
        return digits === null ? [] : [Number.parseInt(digits[0], 10)];
    });
}
/**
 * 按实际使用的标记替换或追加 References 段。
 * @param markdown - 草稿报告正文。
 * @param table - 固定引用表。
 * @param used - 正文中用到的标记编号。
 * @returns 带宿主生成的 References 段的报告。
 */
function withReferences(markdown, table, used) {
    const byNumber = new Map(table.map(entry => [entry.index, entry]));
    const lines = distinct(used)
        .flatMap((number) => {
        const entry = byNumber.get(number);
        return entry === undefined ? [] : [`${number}. [${entry.title}](${entry.url})`];
    });
    const body = markdown.replace(/^#{1,6}\s*references?\b[\s\S]*$/imu, '').trimEnd();
    const section = lines.length === 0
        ? '## References\n\n_No sources were cited._'
        : `## References\n\n${lines.join('\n')}`;
    return `${body}\n\n${section}\n`;
}
/**
 * 运行一次撰写。
 * @param ctx - 插件上下文。
 * @param parent - 发起调用的智能体。
 * @param options - 撰写选项。
 * @returns 重写后的报告及其使用的标记。
 */
export async function writeDraft(ctx, parent, options) {
    const label = options.previous === undefined ? 'write' : 'rewrite';
    options.log.info(`writer: ${label} start (${options.digests.length} digests, ${options.table.length} numbered sources, `
        + `target ${options.targetWords} words)`);
    const started = Date.now();
    const run = await runChild(ctx, parent, {
        label: `deep_research_writer_${label}_${options.round}`,
        name: `dr-writer-${options.round}`,
        role: 'writer',
        allowed: [],
        prompt: writerPrompt(options),
        outputSchema: DRAFT_SCHEMA,
        ...options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions },
    }, options.signal);
    const elapsedMs = Date.now() - started;
    if (!run.ok)
        throw new Error(`writer failed: ${run.error}`);
    if (run.result.stopReason !== 'completed' || run.result.structured === undefined) {
        throw new Error(`writer stopped with "${run.result.stopReason}" and produced no report`);
    }
    const raw = run.result.structured;
    const markdownRaw = typeof raw.markdown === 'string' ? raw.markdown.trim() : '';
    if (markdownRaw.length === 0)
        throw new Error('writer returned an empty report');
    const used = markdownNumbers(markdownRaw);
    const known = new Set(options.table.map(entry => entry.index));
    const usedMarkers = distinct(used).filter(number => known.has(number));
    const unknownMarkers = distinct(used).filter(number => !known.has(number));
    const markdown = withReferences(markdownRaw, options.table, usedMarkers);
    const tokens = sumUsage(run.session);
    options.log.info(`writer: ${label} done in ${(elapsedMs / 1000).toFixed(1)}s | words=${countWords(markdown)} `
        + `| citations used=${usedMarkers.length} | tokens=${tokens.input + tokens.output}`);
    if (unknownMarkers.length > 0) {
        options.log.info(`writer: dropped ${unknownMarkers.length} marker(s) with no source: ${unknownMarkers.join(', ')}`);
    }
    return { markdown, usedMarkers, unknownMarkers, elapsedMs, tokens };
}
/**
 * 草稿正文中的标记，供测试使用。
 * @param markdown - 草稿报告。
 * @returns 按顺序排列的标记编号。
 */
export function markdownNumbers(markdown) {
    return markerNumbers(markdown);
}
/**
 * Markdown 文本的近似词数。
 * @param markdown - 报告文本。
 * @returns 按空白切分得到的词数。
 */
export function countWords(markdown) {
    return markdown.split(/\s+/u).filter(token => token.length > 0).length;
}
