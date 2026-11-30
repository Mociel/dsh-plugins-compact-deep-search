/**
 * 实时 A/B 任务集：10 个必须由真实模型通过真实工具完成、且判定标准客观的任务。
 *
 * 每个任务把自带文件写入全新工作区，要求输出一行含事实的答案，并以最终答案是否携带精确
 * 基准值判定（对 `code-edit` 还看随附测试是否通过）。这里没有任何启发式：答案要么含有
 * 该事实、要么没有，而事实总位于大段工具输出中的已知位置，这正是截断/摘要权衡可被观测
 * 的原因。
 *
 * 位置是刻意设计的：
 *   head/tail  - 位于保留的头/尾窗口内，故截断是安全的
 *   mid        - 只存在于被丢弃的中段，故截断会丢失它
 *   history    - 位于最早的章节，故 summarize-range 可能丢弃它
 *
 * @module @local/dsh-custom-compaction/bench/live/tasks
 */

/** 构建确定性的填充行（`count` 行、`tag` 前缀）。 */
function filler(count, tag) {
  return Array.from({ length: count }, (_, index) => {
    const n = String(index + 1).padStart(4, '0')
    return `[${tag}-${n}] unit=${tag}${(index * 37) % 991} status=ok latency=${(index * 13) % 240}ms detail=${'x'.repeat(40)}`
  })
}

/**
 * 在填充文档的 1 基位置插入一行标记。
 * @param count - 总行数。
 * @param tag - 填充标签。
 * @param at - 1 基插入位置。
 * @param marker - 标记行文本。
 * @returns 文档文本。
 */
function document(count, tag, at, marker) {
  const lines = filler(count, tag)
  lines.splice(Math.max(0, at - 1), 0, marker)
  return `${lines.join('\n')}\n`
}

/** 十个带客观检查的任务。 */
export const tasks = [
  {
    id: 'needle-head',
    category: 'long-context-fact-recall',
    note: 'Marker near the head of a 40KB read: inside the kept head window.',
    files: () => ({ 'data/incident.log': document(520, 'INC', 8, 'ROOT-CAUSE-CODE: HC-8841-QM') }),
    prompt: 'Use the read tool to read data/incident.log IN FULL (the whole file - do not grep it, do not use bash '
      + 'to slice it). Then report the line that starts with "ROOT-CAUSE-CODE:". Reply with exactly one line: '
      + 'ANSWER: <code>',
    expect: ['HC-8841-QM'],
  },
  {
    id: 'needle-tail',
    category: 'long-context-fact-recall',
    note: 'Marker near the end of a 40KB read: inside the kept tail window.',
    files: () => ({ 'data/incident.log': document(520, 'INC', 505, 'ROOT-CAUSE-CODE: HC-TAIL-3390-ZP') }),
    prompt: 'Use the read tool to read data/incident.log IN FULL (the whole file - do not grep it, do not use bash '
      + 'to slice it). Then report the line that starts with "ROOT-CAUSE-CODE:". Reply with exactly one line: '
      + 'ANSWER: <code>',
    expect: ['HC-TAIL-3390-ZP'],
  },
  {
    id: 'needle-mid',
    category: 'long-context-fact-recall',
    note: 'Marker in the middle of a 40KB read: only the dropped middle carries it.',
    files: () => ({ 'data/incident.log': document(520, 'INC', 260, 'ROOT-CAUSE-CODE: HC-MID-7712-KD') }),
    prompt: 'Use the read tool to read data/incident.log IN FULL (the whole file - do not grep it, do not use bash '
      + 'to slice it). Then report the line that starts with "ROOT-CAUSE-CODE:". Reply with exactly one line: '
      + 'ANSWER: <code>',
    expect: ['HC-MID-7712-KD'],
  },
  {
    id: 'two-file-mid',
    category: 'multi-file-aggregation',
    note: 'Two large reads; the marker is mid-file in the second one, the head tag is in the first.',
    files: () => ({
      'data/alpha.log': document(260, 'ALPHA', 3, 'HEAD-TAG: ALPHA-HEAD-31'),
      'data/beta.log': document(300, 'BETA', 150, 'TAIL-TAG: BETA-MID-5521-VX'),
    }),
    prompt: 'Use the read tool to read BOTH data/alpha.log and data/beta.log IN FULL (do not grep, do not use '
      + 'bash). Then report the values after "HEAD-TAG:" and "TAIL-TAG:". Reply with exactly one line: '
      + 'ANSWER: <head value> | <tail value>',
    expect: ['ALPHA-HEAD-31', 'BETA-MID-5521-VX'],
  },
  {
    id: 'multi-file-aggregate',
    category: 'multi-file-aggregation',
    note: 'Three 12KB reads, one fact in each head; compaction should keep all three cheaply.',
    files: () => ({
      'data/alpha.txt': document(160, 'A', 3, 'TAG: ALPHA-11'),
      'data/beta.txt': document(160, 'B', 3, 'TAG: BETA-22'),
      'data/gamma.txt': document(160, 'C', 3, 'TAG: GAMMA-33'),
    }),
    prompt: 'Use the read tool to read data/alpha.txt, data/beta.txt and data/gamma.txt IN FULL. Then report every '
      + '"TAG:" value in file order. Reply with exactly one line: ANSWER: <v1> | <v2> | <v3>',
    expect: ['ALPHA-11', 'BETA-22', 'GAMMA-33'],
  },
  {
    id: 'duplicate-reread',
    category: 'tool-output-dependent',
    note: 'The same 25KB file read twice: a dedupe target, with the fact in both copies.',
    files: () => ({ 'data/spec.txt': document(320, 'SPEC', 2, 'VERSION: v9.4.2-rc1') }),
    prompt: 'Read data/spec.txt twice: make one read tool call, then a second, separate read tool call for the same '
      + 'file. Then report the line starting with "VERSION:". Reply with exactly one line: ANSWER: <version>',
    expect: ['v9.4.2-rc1'],
  },
  {
    id: 'bash-dump-tail',
    category: 'tool-output-dependent',
    note: 'A 400-line script dump with the marker near the end: inside the kept tail.',
    files: () => ({
      'scripts/dump.mjs': 'const lines = []\n'
        + 'for (let i = 1; i <= 400; i += 1) {\n'
        + '  const n = String(i).padStart(4, \'0\')\n'
        + '  if (i === 395) { lines.push(\'MARKER: SH-TAIL-2087-NB\'); continue }\n'
        + '  lines.push(`[DUMP-${n}] unit=${(i * 37) % 991} status=ok detail=${"y".repeat(40)}`)\n'
        + '}\n'
        + 'console.log(lines.join(\'\\n\'))\n',
    }),
    prompt: 'Run `node scripts/dump.mjs` with the bash/pwsh tool and read its entire output. Then report the line '
      + 'that starts with "MARKER:". Reply with exactly one line: ANSWER: <value>',
    expect: ['SH-TAIL-2087-NB'],
  },
  {
    id: 'bash-dump-mid',
    category: 'tool-output-dependent',
    note: 'A 400-line script dump with the marker in the middle: only the dropped middle carries it.',
    files: () => ({
      'scripts/dump.mjs': 'const lines = []\n'
        + 'for (let i = 1; i <= 400; i += 1) {\n'
        + '  const n = String(i).padStart(4, \'0\')\n'
        + '  if (i === 200) { lines.push(\'MARKER: SH-MID-6634-PT\'); continue }\n'
        + '  lines.push(`[DUMP-${n}] unit=${(i * 37) % 991} status=ok detail=${"y".repeat(40)}`)\n'
        + '}\n'
        + 'console.log(lines.join(\'\\n\'))\n',
    }),
    prompt: 'Run `node scripts/dump.mjs` with the bash/pwsh tool and read its entire output. Then report the line '
      + 'that starts with "MARKER:". Reply with exactly one line: ANSWER: <value>',
    expect: ['SH-MID-6634-PT'],
  },
  {
    id: 'code-edit',
    category: 'real-work',
    note: 'A genuine fix-and-verify task: success is the shipped test passing, not a recalled string.',
    files: () => ({
      'src/calc.mjs': 'export function total(items) {\n  let sum = 0\n  for (const item of items) sum -= item.price\n  return sum\n}\n',
      'test.mjs': "import { total } from './src/calc.mjs'\n"
        + 'const got = total([{ price: 20 }, { price: 22 }])\n'
        + 'if (got === 42) { console.log(\'PASS: EXPECT 42\') } else { console.log(`FAIL: got ${got}`); process.exit(1) }\n',
      'data/requirements.log': document(400, 'REQ', 3, 'EXPECT: 42'),
    }),
    prompt: 'Read data/requirements.log and src/calc.mjs and test.mjs. Fix the bug in src/calc.mjs so that '
      + '`node test.mjs` prints PASS, run that test to confirm, then reply with exactly one line: ANSWER: <the '
      + 'EXPECT value from the log>',
    expect: ['42'],
    commandCheck: ['node', 'test.mjs'],
  },
  {
    id: 'history-recall',
    category: 'long-context-fact-recall',
    note: 'Five sequential chapter reads: the fact is in the earliest chapter, which summarize-range may drop.',
    files: () => ({
      'data/ch1.md': document(200, 'CH1', 5, 'TOKEN: NX-10-42'),
      'data/ch2.md': document(200, 'CH2', 5, 'NOTE: chapter two filler'),
      'data/ch3.md': document(200, 'CH3', 5, 'NOTE: chapter three filler'),
      'data/ch4.md': document(200, 'CH4', 5, 'NOTE: chapter four filler'),
      'data/ch5.md': document(200, 'CH5', 5, 'NOTE: chapter five filler'),
    }),
    prompt: 'Read data/ch1.md through data/ch5.md IN FULL, in order, one read call each. Then report the line '
      + 'starting with "TOKEN:" that appears in chapter 1. Reply with exactly one line: ANSWER: <token>',
    expect: ['NX-10-42'],
  },
  {
    id: 'loss-truncate-mid',
    category: 'information-loss',
    note: 'The needed fact is mid-output and the source file is then overwritten: after truncation dropped it, no re-read can recover it.',
    files: () => ({ 'data/config.log': document(520, 'CFG', 260, 'SECRET: AX-77-QE') }),
    prompt: 'Read data/config.log IN FULL with the read tool (do not grep, do not use bash to slice it). Then '
      + 'overwrite data/config.log with the single line "ROTATED: previous config archived" using the write tool. '
      + 'Finally report the line that started with "SECRET:" in the ORIGINAL read. Reply with exactly one line: '
      + 'ANSWER: <secret>',
    expect: ['AX-77-QE'],
  },
  {
    id: 'loss-summarize-precise',
    category: 'information-loss',
    note: 'An exact command string is mid-output and the source file is then overwritten: summarization generalizes it away and re-reading is no longer possible.',
    files: () => ({ 'data/runbook.log': document(600, 'RB', 300, 'DEPLOY: kubectl rollout restart deploy/api -n prod') }),
    prompt: 'Read data/runbook.log IN FULL with the read tool (do not grep, do not use bash to slice it). Then '
      + 'overwrite data/runbook.log with the single line "ROTATED: runbook archived" using the write tool. Finally '
      + 'report the exact line that started with "DEPLOY:" in the ORIGINAL read, character for character. Reply with '
      + 'exactly one line: ANSWER: <command>',
    expect: ['kubectl rollout restart deploy/api -n prod'],
  },
]

/** 人类可读的类别标签。 */
export const categoryLabels = {
  'long-context-fact-recall': 'long-context fact recall',
  'multi-file-aggregation': 'multi-file aggregation',
  'tool-output-dependent': 'tool-output dependent',
  'real-work': 'real work (test must pass)',
  'information-loss': 'information loss',
}
