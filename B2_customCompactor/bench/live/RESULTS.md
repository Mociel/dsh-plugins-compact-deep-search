# Live A/B: compaction off vs on

| arm | tasks passed | prompt tokens | full-price (miss) | cache-read | cache hit ratio | cache writes | output tokens | compaction events |
|---|---|---|---|---|---|---|---|---|
| off | 12/12 | 720131 | 144515 | 575616 | 79.9% | 0 | 12501 | 0 |
| on | 12/12 | 714925 | 177325 | 537600 | 75.2% | 0 | 13299 | 0 |

## Per task

| task | category | off | on | off prompt (miss/hit) | on prompt (miss/hit) | on compaction events |
|---|---|---|---|---|---|---|
| needle-head | long-context-fact-recall | PASS | PASS | 27094 (14422/12672) | 27111 (14311/12800) | 0 |
| needle-tail | long-context-fact-recall | PASS | PASS | 27046 (14374/12672) | 27038 (14366/12672) | 0 |
| needle-mid | long-context-fact-recall | PASS | PASS | 27042 (290/26752) | 27050 (14378/12672) | 0 |
| two-file-mid | multi-file-aggregation | PASS | PASS | 29626 (16826/12800) | 29602 (17314/12288) | 0 |
| multi-file-aggregate | multi-file-aggregation | PASS | PASS | 25799 (12999/12800) | 25728 (13312/12416) | 0 |
| duplicate-reread | tool-output-dependent | PASS | PASS | 45626 (17722/27904) | 45714 (18322/27392) | 0 |
| bash-dump-tail | tool-output-dependent | PASS | PASS | 52166 (2630/49536) | 61580 (3340/58240) | 0 |
| bash-dump-mid | tool-output-dependent | PASS | PASS | 60853 (2997/57856) | 69116 (3452/65664) | 0 |
| code-edit | real-work | PASS | PASS | 171809 (14881/156928) | 149219 (15075/134144) | 0 |
| history-recall | long-context-fact-recall | PASS | PASS | 127311 (29775/97536) | 127462 (30182/97280) | 0 |
| loss-truncate-mid | information-loss | PASS | PASS | 50128 (15568/34560) | 50107 (15931/34176) | 0 |
| loss-summarize-precise | information-loss | PASS | PASS | 75631 (2031/73600) | 75198 (17342/57856) | 0 |

## Information loss under compaction

No live task passed with compaction off and failed with it on. A live loss needs the
replaced node to be the only copy of the fact; when a task lets the model re-read, it
recovers, so the constructed cases in `../loss-cases.md` carry the information-loss
evidence (exact `CompressOp`, the removed text, and the answer that lost it).
