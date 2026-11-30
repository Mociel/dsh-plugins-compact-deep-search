/**
 * The `compress-plan` ProjectionDefinition.
 *
 * The projection answers only "what history looks like structurally": turns, node
 * sizes, tool resource keys and compaction markers. `apply` is the pure fold in
 * `plan-fold.ts`; the decision itself needs the token measurement and lives in
 * `projectCompactionPlan`. LLM summarization, random ids, and clocks never enter
 * either layer.
 *
 * @module @local/dsh-custom-compaction/plan-projection
 */

import { createRequire } from 'node:module'
import type { ZodType } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { applyCompressPlan, initCompressPlanState } from './plan-fold.ts'
import type { CompressPlanState } from './plan-fold.ts'

/**
 * Host-provided zod.
 *
 * This package is linked into a profile from outside it, so its own directory has
 * no `node_modules` and a bare `zod` specifier does not resolve. The installed
 * compaction backend always sits beside the projection registry and depends on
 * the same zod, so requiring from its location yields the host's single zod
 * instance instead of a second copy.
 */
const hostRequire = createRequire(import.meta.resolve('@deepseek-ai/dsh-compaction-basic'))
const { z } = hostRequire('zod') as typeof import('zod')

const seqSchema = z.number().int().nonnegative()
const turnSchema = z.number().int().nonnegative()

const nodeSchema = z.object({
  seq: seqSchema,
  turn: turnSchema,
  kind: z.enum(['tool-result', 'user-message', 'assistant-message']),
  chars: z.number().int().nonnegative(),
  resourceKey: z.string().optional(),
  callId: z.string().optional(),
})
const callSchema = z.object({ key: z.string(), turn: turnSchema, seq: seqSchema })
const occurrenceSchema = z.object({ seq: seqSchema, turn: turnSchema })

const metadataSchema = z.object({
  schemaVersion: z.number().int(),
  turnCount: turnSchema,
  lastCompactedSeq: seqSchema.optional(),
  cursorSeq: seqSchema.optional(),
  nodes: z.array(nodeSchema),
  occurrences: z.record(z.string(), z.array(occurrenceSchema)),
  calls: z.record(z.string(), callSchema),
  resourceReadCounts: z.record(z.string(), z.number().int().nonnegative()),
  pinnedResourceKeys: z.array(z.string()),
  compactionCount: z.number().int().nonnegative(),
  foldedResourceCounts: z.record(z.string(), z.number().int().nonnegative()),
})

const stateSchema = z.object({ metadata: metadataSchema })

/**
 * Build the host-only projection unit. `key='compress-plan'`, `stateVersion=3`.
 * Version 3 made the re-read/compaction ledgers monotonic, so state written by
 * version 2 (whose pins could be pruned away with the nodes) is not read as 3.
 */
export function createCompressPlanProjection(): ProjectionDefinition<'compress-plan', CompressPlanState> {
  return {
    key: 'compress-plan',
    stateVersion: 3,
    // The versioned projection schema is structurally checked by the registry.
    stateSchema: stateSchema as unknown as ZodType<CompressPlanState>,
    init: () => initCompressPlanState(),
    apply: (state, event) => applyCompressPlan(state, event),
  }
}
