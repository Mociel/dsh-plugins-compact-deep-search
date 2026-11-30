# Live A/B: compaction off vs on

| arm | tasks passed | prompt tokens | full-price (miss) | cache-read | cache hit ratio | cache writes | output tokens | compaction events |
|---|---|---|---|---|---|---|---|---|
| off | 12/12 | 869967 | 136911 | 733056 | 84.3% | 0 | 17836 | 0 |
| on | 12/12 | 1203920 | 121168 | 1082752 | 89.9% | 0 | 52740 | 93 |

## Per task

| task | category | off | on | off prompt (miss/hit) | on prompt (miss/hit) | on compaction events |
|---|---|---|---|---|---|---|
| needle-head | long-context-fact-recall | PASS | PASS | 27000 (14328/12672) | 13491 (307/13184) | 3 |
| needle-tail | long-context-fact-recall | PASS | PASS | 26994 (14322/12672) | 85808 (18480/67328) | 6 |
| needle-mid | long-context-fact-recall | PASS | PASS | 26998 (374/26624) | 120775 (18503/102272) | 9 |
| two-file-mid | multi-file-aggregation | PASS | PASS | 29551 (16879/12672) | 174690 (22498/152192) | 15 |
| multi-file-aggregate | multi-file-aggregation | PASS | PASS | 45157 (485/44672) | 38986 (2122/36864) | 6 |
| duplicate-reread | tool-output-dependent | PASS | PASS | 37155 (803/36352) | 55164 (1404/53760) | 12 |
| bash-dump-tail | tool-output-dependent | PASS | PASS | 60762 (3034/57728) | 86562 (3490/83072) | 6 |
| bash-dump-mid | tool-output-dependent | PASS | PASS | 60429 (3085/57344) | 87198 (3614/83584) | 6 |
| code-edit | real-work | PASS | PASS | 303226 (20090/283136) | 161352 (5832/155520) | 9 |
| history-recall | long-context-fact-recall | PASS | PASS | 127095 (29943/97152) | 29637 (1477/28160) | 6 |
| loss-truncate-mid | information-loss | PASS | PASS | 50075 (16155/33920) | 117780 (20756/97024) | 9 |
| loss-summarize-precise | information-loss | PASS | PASS | 75525 (17413/58112) | 232477 (22685/209792) | 6 |

## Information loss under compaction

No live task passed with compaction off and failed with it on. A live loss needs the
replaced node to be the only copy of the fact; when a task lets the model re-read, it
recovers, so the constructed cases in `../loss-cases.md` carry the information-loss
evidence (exact `CompressOp`, the removed text, and the answer that lost it).
