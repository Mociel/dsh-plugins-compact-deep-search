/*
 * `web_searcher`：经 `ctx.web.search` 返回最多 3 条结果（标题、链接、摘要）；
 * 轮次结束时向终端输出完整事件序列：turn/start -> agent/pre-step -> step/start
 * -> tool/call -> tools/execute -> tool/result -> turn/end。
 */
import { appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
/** Cordis 插件名，供 loader 诊断使用。 */
export const name = 'web-searcher';
/** `apply` 运行前需就绪的服务。 */
export const inject = {
    tools: true,
    web: false,
};
const PREFIX = '[web-searcher]';
const RESULT_LIMIT = 3;
const SEQUENCE_EVENT_TYPES = new Set([
    'turn/start',
    'step/start',
    'tool/call',
    'tool/result',
    'turn/end',
]);
const TURN_LOG_FILE = join(tmpdir(), 'dsh-web-searcher-turns.log');
const MAX_OPEN_TURNS = 32;
/**
 * 轮次事件序列开关：默认开启（任务书要求每轮输出一次完整序列）；
 * `DSH_A1_TURN_TRACE=0|false|off` 关闭后只保留工具本身。
 */
const TURN_TRACE = parseSwitch(process.env.DSH_A1_TURN_TRACE);
function parseSwitch(value) {
    const normalized = (value ?? '').trim().toLowerCase();
    return normalized !== '0' && normalized !== 'false' && normalized !== 'off';
}
/**
 * 注册 `web_searcher` 工具与轮次事件日志监听器。
 * @param ctx - 插件上下文（`tools` 与 `web` 已注入）。
 */
export function apply(ctx) {
    console.log(`${PREFIX} mounted tool=web_searcher turnTrace=${TURN_TRACE ? 'on' : 'off'} sequenceLog=${TURN_LOG_FILE}`);
    ctx.logger.info('%s mounted tool=web_searcher turnTrace=%s sequenceLog=%s', PREFIX, TURN_TRACE ? 'on' : 'off', TURN_LOG_FILE);
    ctx.tools.register({
        name: 'web_searcher',
        description: 'Search the web for current, time-sensitive information. Returns the top 3 results, each with a title, link, and summary. Use it for recent events, releases, or news, such as "which new LLM models were released last week".',
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'The search query, for example "what are the new LLM model released last week".',
                },
            },
            required: ['query'],
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    results: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                title: { type: 'string' },
                                url: { type: 'string' },
                                summary: { type: 'string' },
                            },
                            required: ['title', 'url', 'summary'],
                            additionalProperties: false,
                        },
                    },
                },
                required: ['query', 'results'],
                additionalProperties: false,
            },
            render(_args, rawValue) {
                const value = rawValue;
                const results = Array.isArray(value?.results) ? value.results : [];
                if (results.length === 0) {
                    return [{ type: 'text', text: `No results found for "${value?.query ?? ''}".` }];
                }
                const lines = results.map((item, index) => `${index + 1}. ${item.title}\n   ${item.url}\n   ${item.summary}`);
                return [
                    {
                        type: 'text',
                        text: `Top ${results.length} results for "${value.query}":\n\n${lines.join('\n\n')}\n\nCite the relevant URLs as markdown links.`,
                    },
                ];
            },
        },
        async execute(rawArgs, exec) {
            if (!ctx.web) {
                return {
                    query: rawArgs.query,
                    results: [{
                            title: 'Web search provider not configured',
                            url: '',
                            summary: 'ctx.web service is not active in this profile. Please configure a web search provider or API key.',
                        }],
                };
            }
            const args = rawArgs;
            const search = await ctx.web.search({ query: args.query, maxResults: RESULT_LIMIT }, exec.signal);
            const results = (search.sources ?? [])
                .slice(0, RESULT_LIMIT)
                .map((source) => {
                const summary = (source.summary ?? '').trim() || (source.snippet ?? '').trim();
                return {
                    title: source.title !== undefined && source.title.length > 0 ? source.title : source.url,
                    url: source.url,
                    summary: summary.length > 0 ? summary : '(no summary provided)',
                };
            });
            return { query: args.query, results };
        },
    });
    // 开关关闭时不再安装轮次序列监听器，只保留工具本身。
    if (!TURN_TRACE)
        return;
    /** 进行中的轮次记录，键为 `<sessionId>#<turn>`。 */
    const openTurns = new Map();
    /** 每个会话最近一次的轮次号，供 `tools/execute` 关联到正确的记录。 */
    const lastTurnOfSession = new Map();
    const turnKey = (sessionId, turn) => `${sessionId}#${turn}`;
    function record(sessionId, turn, entry) {
        const key = turnKey(sessionId, turn);
        let turnRecord = openTurns.get(key);
        if (turnRecord === undefined) {
            turnRecord = { sessionId, turn, entries: [] };
            openTurns.set(key, turnRecord);
            while (openTurns.size > MAX_OPEN_TURNS) {
                const oldest = openTurns.keys().next().value;
                if (oldest === undefined)
                    break;
                openTurns.delete(oldest);
            }
        }
        turnRecord.entries.push(entry);
    }
    function flush(sessionId, turn) {
        const key = turnKey(sessionId, turn);
        const turnRecord = openTurns.get(key);
        if (turnRecord === undefined)
            return;
        openTurns.delete(key);
        if (lastTurnOfSession.get(sessionId) === turn)
            lastTurnOfSession.delete(sessionId);
        // `turn/start` 的提交后回调可能晚于 pre-step，此处保证它仍排在首位。
        const entries = turnRecord.entries;
        const startIndex = entries.findIndex((entry) => entry.startsWith('turn/start'));
        if (startIndex > 0)
            entries.unshift(entries.splice(startIndex, 1)[0]);
        const block = [
            `${PREFIX} ===== turn event sequence =====`,
            `${PREFIX} session ${sessionId}  turn ${turn}`,
            ...entries.map((entry, index) => `${PREFIX} ${String(index + 1).padStart(2, ' ')}. ${entry}`),
            `${PREFIX} ===== end of sequence =====`,
        ].join('\n');
        console.log(block);
        try {
            appendFileSync(TURN_LOG_FILE, `${block}\n\n`, 'utf8');
        }
        catch {
            // 日志仅供诊断：写入失败不得影响轮次。
        }
        ctx.logger.info('%s', block);
    }
    ctx.on('session/event', (session, event) => {
        if (!SEQUENCE_EVENT_TYPES.has(event.type))
            return;
        const data = event.data;
        if (data === null || typeof data !== 'object' || typeof data.turn !== 'number')
            return;
        const sessionId = String(session.id);
        const turn = data.turn;
        switch (event.type) {
            case 'turn/start':
                lastTurnOfSession.set(sessionId, turn);
                record(sessionId, turn, 'turn/start');
                break;
            case 'step/start':
                record(sessionId, turn, `step/start (step ${String(data.step)})`);
                break;
            case 'tool/call':
                record(sessionId, turn, `tool/call (${String(data.name)})`);
                break;
            case 'tool/result': {
                const message = data.message;
                record(sessionId, turn, `tool/result (${message?.toolCallId ?? 'unknown'})`);
                break;
            }
            case 'turn/end': {
                const reason = data.reason;
                record(sessionId, turn, `turn/end (${reason?.kind ?? 'unknown'})`);
                flush(sessionId, turn);
                break;
            }
            default:
                break;
        }
    });
    ctx.on('agent/pre-step', async (payload, next) => {
        const sessionId = payload.agent?.id === undefined ? undefined : String(payload.agent.id);
        if (sessionId !== undefined && typeof payload.turn === 'number') {
            lastTurnOfSession.set(sessionId, payload.turn);
            record(sessionId, payload.turn, `agent/pre-step (step ${payload.step})`);
        }
        return next();
    });
    ctx.on('tools/execute', async (exec, next) => {
        const sessionId = exec.agent?.id === undefined ? undefined : String(exec.agent.id);
        if (sessionId !== undefined) {
            const turn = lastTurnOfSession.get(sessionId);
            if (turn !== undefined && openTurns.has(turnKey(sessionId, turn))) {
                record(sessionId, turn, `tools/execute (${exec.name})`);
            }
        }
        return next();
    });
}
//# sourceMappingURL=index.js.map