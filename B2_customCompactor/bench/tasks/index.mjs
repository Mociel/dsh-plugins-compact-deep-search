/**
 * Bench task fixtures (11), grouped by the required categories.
 *
 * Each fixture is a synthetic conversation plus the facts that MUST survive
 * compaction. The A/B runner replays the pure strategies over these and judges
 * fact coverage + answer similarity, so the comparison is deterministic and
 * repeatable without a live model.
 *
 * Categories:
 *   long-context-fact-recall  (4) — key facts spread across a long context
 *   multi-file-aggregation     (3) — cross-module reasoning in the middle,
 *                                     including a "should not have touched it"
 *                                     short-context scenario where summarize
 *                                     correctly does NOT fire
 *   tool-output-dependent      (4) — the next step depends on the tool output;
 *                                     two are crafted so a naive strategy loses
 *                                     a fact (the report mines these).
 *
 * `harmful: true` marks the "compaction can hurt" scenarios the report mines
 * for information-loss cases.
 */

export const tasks = [
  // ---------------------------------------------------------------- long ctx
  {
    id: 'longctx-01',
    category: 'long-context-fact-recall',
    harmful: false,
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Refactor the auth module and keep every API contract stable.' },
      { role: 'assistant', content: 'I will start by reading the entry points and the public types.' },
      { role: 'tool', content: 'src/auth/index.ts exports: login(), logout(), refresh().\n' + 'Z'.repeat(3000) },
      { role: 'assistant', content: 'The public contract is login/logout/refresh. Proceeding.' },
      { role: 'user', content: 'Also remember the rate limit is 60 requests per minute per key.' },
      { role: 'assistant', content: 'Rate limit 60/min/key noted. Final plan ready.' },
    ],
    expectedFacts: ['login()', 'logout()', 'refresh()', '60 requests per minute'],
    answer: 'Refactor auth while keeping login/logout/refresh and the 60/min/key rate limit.',
  },
  {
    id: 'longctx-02',
    category: 'long-context-fact-recall',
    harmful: false,
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Migrate the database and preserve the exact connection string.' },
      { role: 'assistant', content: 'Reading the config.' },
      { role: 'tool', content: 'postgres://app:secret@db.internal:5432/prod\n' + 'Y'.repeat(4000) },
      { role: 'assistant', content: 'Connection string captured verbatim.' },
      { role: 'user', content: 'The migration must be idempotent.' },
    ],
    expectedFacts: ['postgres://app:secret@db.internal:5432/prod', 'idempotent'],
    answer: 'Migrate DB with connection string postgres://app:secret@db.internal:5432/prod, idempotently.',
  },
  {
    id: 'longctx-03',
    category: 'long-context-fact-recall',
    harmful: false,
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Document the build pipeline and preserve the exact flags.' },
      { role: 'assistant', content: 'Reading CI config.' },
      { role: 'tool', content: 'build: tsc --noEmit --strict && pnpm build\n' + 'X'.repeat(3500) },
      { role: 'assistant', content: 'Flags captured.' },
      { role: 'user', content: 'The deploy target is eu-west-1.' },
    ],
    expectedFacts: ['tsc --noEmit --strict', 'pnpm build', 'eu-west-1'],
    answer: 'Document build with tsc --noEmit --strict && pnpm build, deploy to eu-west-1.',
  },
  {
    id: 'longctx-04',
    category: 'long-context-fact-recall',
    harmful: false,
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Fix the cache layer and remember the exact key prefix.' },
      { role: 'assistant', content: 'Reading cache code.' },
      { role: 'tool', content: 'const KEY = "svc:v2:"\n' + 'W'.repeat(2800) },
      { role: 'assistant', content: 'Key prefix is svc:v2:.' },
      { role: 'user', content: 'TTL must stay 300 seconds.' },
    ],
    expectedFacts: ['svc:v2:', '300 seconds'],
    answer: 'Fix cache with prefix svc:v2: and TTL 300s.',
  },

  // ------------------------------------------------------- multi-file aggregate
  {
    id: 'aggregate-01',
    category: 'multi-file-aggregation',
    harmful: false,
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Why does the build break? Trace the dependency across three modules.' },
      { role: 'assistant', content: 'Tracing module A.' },
      { role: 'tool', content: 'module A exports type User = { id: string }.' },
      { role: 'assistant', content: 'Tracing module B.' },
      { role: 'tool', content: 'module B imports User from A and re-exports as Account.' },
      { role: 'assistant', content: 'Tracing module C.' },
      { role: 'tool', content: 'module C imports Account from B but expects User from A — mismatch.' },
      { role: 'assistant', content: 'Root cause: B renamed User to Account; C still imports the old name.' },
    ],
    expectedFacts: ['module B imports User from A', 're-exports as Account', 'C still imports the old name'],
    answer: 'The build breaks because B renamed User to Account but C imports the old name.',
  },
  {
    id: 'aggregate-02',
    category: 'multi-file-aggregation',
    harmful: false,
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Summarize how the request flows across the three services.' },
      { role: 'assistant', content: 'Reading gateway.' },
      { role: 'tool', content: 'gateway → auth → billing → gateway response.' },
      { role: 'assistant', content: 'The middle hop is auth then billing.' },
      { role: 'tool', content: 'billing returns HTTP 402 on insufficient funds, mapped to 403.' },
      { role: 'assistant', content: 'Flow captured: gateway, auth, billing, 402→403 mapping.' },
    ],
    expectedFacts: ['gateway', 'auth', 'billing', '402', '403'],
    answer: 'Request flows gateway → auth → billing; billing 402 is mapped to 403.',
  },
  {
    id: 'aggregate-03-harmful',
    category: 'multi-file-aggregation',
    harmful: true, // summarize generalizes the precise command away
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Trace the request path and reproduce the exact curl command.' },
      {
        role: 'assistant',
        content: 'I traced the failure across the gateway, auth, and billing services in order. The retry policy is exponential backoff with a maximum of three attempts. The per-request timeout is thirty seconds. The connection pool size is ten. To reproduce the exact failure against staging, run this command verbatim: curl -X POST https://api.example.com/v1/orders',
      },
      { role: 'tool', content: 'request log line 1\n' + 'L'.repeat(3000) },
      { role: 'assistant', content: 'Captured; the command sits at the end of my trace.' },
      { role: 'user', content: 'Now run it.' },
    ],
    expectedFacts: ['curl -X POST https://api.example.com/v1/orders'],
    answer: 'Reproduce with curl -X POST https://api.example.com/v1/orders.',
  },

  // ------------------------------------------------------- tool-output dependent
  {
    id: 'toolout-01',
    category: 'tool-output-dependent',
    harmful: false,
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Read the error and tell me the exact fix.' },
      { role: 'assistant', content: 'Running the failing test.' },
      { role: 'tool', content: 'HEAD: expected undefined, got null at line 42\n' + 'V'.repeat(5000) },
      { role: 'assistant', content: 'The fix must target line 42 and the null/undefined mismatch.' },
    ],
    expectedFacts: ['line 42', 'null'],
    answer: 'Fix the null vs undefined mismatch at line 42.',
  },
  {
    id: 'toolout-02-harmful',
    category: 'tool-output-dependent',
    harmful: true, // truncate drops the conclusion that sits in the middle
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'What does the profiler conclude?' },
      { role: 'assistant', content: 'Profiling the hot path.' },
      { role: 'tool', content: 'P'.repeat(400) + '\nCONCLUSION: the bottleneck is the string builder in the hot path.\n' + 'Q'.repeat(400) },
      { role: 'assistant', content: 'I will quote the conclusion.' },
    ],
    expectedFacts: ['bottleneck is the string builder'],
    answer: 'The profiler concludes the string builder is the bottleneck.',
  },
  {
    id: 'toolout-03',
    category: 'tool-output-dependent',
    harmful: false,
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Run the checks and report the two failing test names.' },
      { role: 'assistant', content: 'Running test suite.' },
      { role: 'tool', content: 'FAIL test_auth_login\nFAIL test_billing_refund\n' + 'U'.repeat(4500) },
      { role: 'assistant', content: 'Failures: test_auth_login and test_billing_refund.' },
    ],
    expectedFacts: ['test_auth_login', 'test_billing_refund'],
    answer: 'The two failing tests are test_auth_login and test_billing_refund.',
  },
  {
    id: 'dedupe-01-safe',
    category: 'tool-output-dependent',
    harmful: false, // exact dedupe must NOT merge near-duplicate-but-different messages
    messages: [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Run the smoke test with the flag both enabled and disabled.' },
      { role: 'assistant', content: 'Running smoke.' },
      { role: 'tool', content: 'smoke: all checks passed for the current build with the NEW flag enabled.' },
      { role: 'assistant', content: 'Running regression.' },
      { role: 'tool', content: 'smoke: all checks passed for the current build with the NEW flag DISABLED.' },
      { role: 'assistant', content: 'Two runs differ only by the flag; I will report both.' },
    ],
    expectedFacts: ['NEW flag enabled', 'NEW flag DISABLED'],
    answer: 'Smoke passed with the flag both enabled and disabled.',
  },
]

/** Human labels for the report. */
export const categoryLabels = {
  'long-context-fact-recall': 'Long-context fact recall',
  'multi-file-aggregation': 'Multi-file cross-module aggregation',
  'tool-output-dependent': 'Tool-output dependent',
}
