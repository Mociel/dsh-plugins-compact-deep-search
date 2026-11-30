/**
 * Structural history metadata for the compaction planner.
 *
 * `applyFoldEvent(metadata, event)` reads ONLY the event. It performs no IO, reads
 * no clock or random source, makes no model call, and never touches `ctx`. For an
 * irrelevant event it returns the SAME object reference, so the projection
 * registry's `Object.is` change detection stays exact, and a resumed session that
 * replays the same log folds byte-identical metadata.
 *
 * The fold deliberately stores structure only — turn numbers, character sizes,
 * tool resource keys, occurrence order, and compaction markers. It never stores
 * message text or token counts: text would bloat the persisted projection, and
 * tokens are measured outside the pure layer (see `projectCompactionPlan`).
 *
 * @module @local/dsh-custom-compaction/metadata
 */
import { blocksText } from "./strategies/truncate.js";
/** Bumped when the metadata layout changes in a way older state cannot be read as. */
export const FOLD_SCHEMA_VERSION = 3;
/** Characters of a message's text content. */
function textChars(event) {
    switch (event.type) {
        case 'user/message': return blocksText(event.data.content).length;
        case 'assistant/message': return blocksText(event.data.message.content).length;
        case 'tool/result': return blocksText(event.data.message.content).length;
        default: return 0;
    }
}
/** Arguments worth keying a tool call on, most specific first. */
const KEY_FIELDS = ['path', 'file_path', 'filePath', 'query', 'command', 'cmd', 'pattern', 'url'];
/**
 * Build a normalized resource key from a tool call.
 *
 * Two reads of the same file, two searches for the same query, or two identical
 * commands share a key; everything else falls back to the tool name plus a
 * truncated argument blob, which keeps unrelated calls distinct.
 * @param name - tool name.
 * @param rawArguments - the call's JSON argument text.
 * @returns stable resource key.
 */
export function resourceKeyOf(name, rawArguments) {
    let parsed;
    try {
        parsed = JSON.parse(rawArguments);
    }
    catch {
        parsed = undefined;
    }
    const record = typeof parsed === 'object' && parsed !== null ? parsed : {};
    for (const field of KEY_FIELDS) {
        const value = record[field];
        if (typeof value === 'string' && value.trim() !== '') {
            const normalized = value.trim().replace(/\\/gu, '/').replace(/\s+/gu, ' ');
            return `${name}:${normalized}`;
        }
    }
    return `${name}:${rawArguments.trim().replace(/\s+/gu, ' ').slice(0, 64)}`;
}
/** Value of a replacement marker on an event, or undefined. */
function replacementOf(event) {
    const raw = event;
    const op = raw.surfaceOp;
    if (typeof op !== 'object' || op === null)
        return undefined;
    const candidate = op;
    if (candidate.op !== 'replace' || typeof candidate.endSeq !== 'number')
        return undefined;
    return { endSeq: candidate.endSeq };
}
/** Initial metadata for an empty session. */
export function initFoldMetadata() {
    return {
        schemaVersion: FOLD_SCHEMA_VERSION,
        turnCount: 0,
        nodes: [],
        occurrences: {},
        calls: {},
        resourceReadCounts: {},
        pinnedResourceKeys: [],
        compactionCount: 0,
        foldedResourceCounts: {},
    };
}
/**
 * Fold one session event into the metadata.
 * @param metadata - current metadata.
 * @param event - committed session event.
 * @returns the same reference for an irrelevant event, otherwise new metadata.
 */
export function applyFoldEvent(metadata, event) {
    const replacement = replacementOf(event);
    if (replacement !== undefined) {
        // Everything at or before the replaced range left the surface; its structural
        // facts no longer matter, and pruning keeps the persisted state small.
        // The ledgers below must NOT be pruned with them, or a re-read resource
        // forgets that it was re-read and gets folded again (the thrash loop).
        const gone = metadata.nodes.filter(node => node.seq <= replacement.endSeq);
        const foldedResourceCounts = { ...metadata.foldedResourceCounts };
        for (const node of gone) {
            if (node.resourceKey !== undefined) {
                foldedResourceCounts[node.resourceKey] = (foldedResourceCounts[node.resourceKey] ?? 0) + 1;
            }
        }
        const nodes = metadata.nodes.filter(node => node.seq > replacement.endSeq);
        const calls = {};
        for (const [id, call] of Object.entries(metadata.calls))
            if (call.seq > replacement.endSeq)
                calls[id] = call;
        const occurrences = {};
        for (const [key, list] of Object.entries(metadata.occurrences)) {
            const kept = list.filter(item => item.seq > replacement.endSeq);
            if (kept.length > 0)
                occurrences[key] = kept;
        }
        return {
            ...metadata,
            lastCompactedSeq: replacement.endSeq,
            cursorSeq: Math.max(metadata.cursorSeq ?? 0, replacement.endSeq),
            compactionCount: metadata.compactionCount + 1,
            foldedResourceCounts,
            nodes,
            calls,
            occurrences,
        };
    }
    switch (event.type) {
        case 'turn/start': {
            const turn = event.data.turn;
            if (turn <= metadata.turnCount)
                return metadata;
            return { ...metadata, turnCount: turn };
        }
        case 'tool/call': {
            const { callId, name, arguments: rawArguments, turn } = event.data;
            return {
                ...metadata,
                calls: { ...metadata.calls, [callId]: { key: resourceKeyOf(name, rawArguments), turn, seq: event.seq } },
            };
        }
        case 'tool/result': {
            const { message, turn } = event.data;
            const call = metadata.calls[message.toolCallId];
            const key = call?.key;
            const node = {
                seq: event.seq,
                turn,
                kind: 'tool-result',
                chars: textChars(event),
                ...(key === undefined ? {} : { resourceKey: key }),
                callId: message.toolCallId,
            };
            if (key === undefined)
                return { ...metadata, nodes: [...metadata.nodes, node] };
            const previous = metadata.occurrences[key] ?? [];
            const occurrences = { ...metadata.occurrences, [key]: [...previous, { seq: event.seq, turn }] };
            // Monotonic counter: the second read of the same resource pins the key
            // permanently, so every later copy (and any span holding one) is immune.
            const resourceReadCounts = {
                ...metadata.resourceReadCounts,
                [key]: (metadata.resourceReadCounts[key] ?? 0) + 1,
            };
            const pinnedResourceKeys = (resourceReadCounts[key] ?? 0) >= 2 && !metadata.pinnedResourceKeys.includes(key)
                ? [...metadata.pinnedResourceKeys, key]
                : metadata.pinnedResourceKeys;
            return { ...metadata, nodes: [...metadata.nodes, node], occurrences, resourceReadCounts, pinnedResourceKeys };
        }
        case 'user/message': {
            const node = { seq: event.seq, turn: turnOf(metadata, event), kind: 'user-message', chars: textChars(event) };
            return { ...metadata, nodes: [...metadata.nodes, node] };
        }
        case 'assistant/message': {
            const node = { seq: event.seq, turn: turnOf(metadata, event), kind: 'assistant-message', chars: textChars(event) };
            return { ...metadata, nodes: [...metadata.nodes, node] };
        }
        default:
            return metadata;
    }
}
/** Turn a message event belongs to: the highest turn opened so far. */
function turnOf(metadata, event) {
    const raw = event;
    if (typeof raw.data?.turn === 'number')
        return raw.data.turn;
    if (typeof raw.turn === 'number')
        return raw.turn;
    return metadata.turnCount;
}
/**
 * Resource keys re-read at least one turn after their first occurrence.
 * @param metadata - folded metadata.
 * @returns key -> seq of the newest copy.
 */
/**
 * Resource keys that must never be folded: any key read at least twice.
 * @param metadata - folded metadata.
 * @returns the permanent pinned-key set.
 */
export function pinnedResourceKeysOf(metadata) {
    return new Set(metadata.pinnedResourceKeys);
}
/**
 * Pinned resource keys mapped to the seq of their newest surviving copy.
 * @param metadata - folded metadata.
 * @returns key -> seq for keys that still have a copy on the surface.
 */
export function rereadPins(metadata) {
    const pins = {};
    for (const key of metadata.pinnedResourceKeys) {
        const list = metadata.occurrences[key];
        const last = list?.[list.length - 1];
        if (last !== undefined)
            pins[key] = last.seq;
    }
    return pins;
}
