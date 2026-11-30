/**
 * 产出 `compress-plan` 投影状态的纯增量折叠。
 *
 * `applyCompressPlan` 只读取事件与注册时捕获的固定配置：无 IO、无时钟/随机源、无 LLM。
 * 无关事件返回同一状态引用，使 `Object.is` 变更检测保持精确；重放同一日志折叠出逐字节
 * 一致的计划。状态携带折叠私有的 `dedupeSeen` 表，执行器只读 `state.ops`。
 *
 * @module @local/dsh-custom-compaction/plan-fold
 */
import { dedupeSignature } from "./strategies/dedupe.js";
import { truncateOpFor } from "./strategies/truncate.js";
export function initCompressPlanState() {
    return { ops: [], dedupeSeen: {} };
}
/** 把一个已提交事件应用到计划状态。纯函数；无变化时返回同一引用。 */
export function applyCompressPlan(state, event, config) {
    // 表面区替换会遮蔽一段跨度：丢弃其中的操作与签名；替换节点本身不会再成为候选。
    const surfaceOp = event.surfaceOp;
    if (surfaceOp !== undefined && surfaceOp !== 'append') {
        const { startSeq, endSeq } = surfaceOp;
        return cleanupShadowed(state, startSeq, endSeq);
    }
    let next = state;
    if (config.enableTruncate) {
        const op = truncateOpFor(event, config.truncate);
        if (op !== null)
            next = addOp(next, op);
    }
    if (config.enableDedupe) {
        const sig = dedupeSignature(event, config.dedupe);
        if (sig !== null) {
            const keep = next.dedupeSeen[sig];
            if (keep !== undefined) {
                next = addOp(next, { kind: 'dedupe', seqs: [keep, event.seq], keep });
            }
            else {
                next = { ops: next.ops, dedupeSeen: { ...next.dedupeSeen, [sig]: event.seq } };
            }
        }
    }
    return next === state ? state : next;
}
function addOp(state, op) {
    return { ops: [...state.ops, op], dedupeSeen: state.dedupeSeen };
}
/** 丢弃 seq 已被替换跨度遮蔽的操作与签名。 */
function cleanupShadowed(state, startSeq, endSeq) {
    const inRange = (n) => n >= startSeq && n <= endSeq;
    const ops = state.ops.filter((op) => {
        if (op.kind === 'truncate-tool-output')
            return !inRange(op.seq);
        if (op.kind === 'dedupe')
            return op.seqs.every((seq) => !inRange(seq));
        if (op.kind === 'summarize-range')
            return !(inRange(op.start) && inRange(op.end));
        return true;
    });
    let dedupeSeen = state.dedupeSeen;
    let seenChanged = false;
    for (const key of Object.keys(dedupeSeen)) {
        if (inRange(dedupeSeen[key])) {
            seenChanged = true;
            break;
        }
    }
    if (seenChanged) {
        const nextSeen = {};
        for (const key of Object.keys(dedupeSeen)) {
            if (!inRange(dedupeSeen[key]))
                nextSeen[key] = dedupeSeen[key];
        }
        dedupeSeen = nextSeen;
    }
    if (ops.length === state.ops.length && !seenChanged)
        return state;
    return { ops, dedupeSeen };
}
