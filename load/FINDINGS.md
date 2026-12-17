# Delta handling under load: findings (December 2026)

Measured in this testbed with 20,000 seeded documents, mu-search behind sparql-parser 0.0.15 and Virtuoso,
Elasticsearch single node, all on one machine. Scripts: `run-burst.sh` / `burst-deltas.js` (bursts of title
re-assertions under 100 searches/s), timing scripts described below.

## Bugs found (fixed on master, v0.12.x, chore/inline-jruby-template, feature/puma)

1. **Elasticsearch requests retried forever** (`elastic.rb` product check patch, since 0.12.0).
   A failing first request of a new ES client (typically a 404 delete of a document that was never indexed)
   was retried every second forever, holding its connection. Under bursts all update threads hung and
   indexing stopped. Fix: `Fix Elasticsearch requests retrying forever`.
2. **Only one update runner worked** (`update_handler.rb`, since 0.12.0, commit 17aaa15).
   Runners were only signaled when an update was added to an empty queue; idle runners wait without timeout,
   so a delta that queues many updates woke a single runner. `number_of_threads` had no effect.
   Fix: `Wake an update runner for every queued update`.

## Where the time goes

Delta handler (single thread, turns deltas into subjects): ~4,000 subjects/s for title deltas, `VALUES`
lookup queries of 100 triples take 11–15 ms. Not a bottleneck.

Update handler, per subject and per index of its type (here: `document` for groups public and clean,
plus the composite `dossier` index):

| step                                   | p50     | share |
|----------------------------------------|---------|-------|
| `ASK` (visible for the index groups?)  | ~3 ms   | ~18%  |
| `CONSTRUCT` (build document)           | ~5 ms   | ~27%  |
| ES index (single document)             | ~6 ms   | ~32%  |
| ES delete, 404 (index whose groups can't see it) | ~4 ms | ~23% |

Latencies stay flat from 1 to 8 threads, throughput scales linearly: ~57 document writes/s per thread,
~600/s with 8 threads. So with the runner fix, the thread count is the main knob.

## Optimization candidates, by expected gain

1. **Batch ES writes** with `_bulk` (per runner, e.g. take up to N subjects from the queue at once).
   Index + delete are ~55% of the time; bulk also turns 404 deletes into a result instead of an exception.
2. **Fold the `ASK` into the `CONSTRUCT`**: an empty result means "not visible, delete". Saves ~18%,
   needs care for composite indexes and documents without any indexed property.
3. **Batch the SPARQL side**: one `CONSTRUCT` with `VALUES ?s` for many subjects. Largest gain for big
   bursts, largest change (document builder works per subject today).
4. **Skip deletes for documents that can't be there**, e.g. keep the delete but don't log/raise on 404
   (already handled), or check existence in bulk. Minor once (1) is in.
5. **Full reindex** (`index_builder`) also writes one document per request (~130 docs/s seen);
   `_bulk` there gives the biggest absolute win for reindexing.
6. Per-document INFO log lines (`needs to be updated`) are noisy under load; debug level would do.
7. `update_wait_interval_minutes` > 0 merges repeated updates of the same subject during bursts
   (the queue dedupes per subject); worth recommending for bursty applications.

## Burst test results

3 bursts of 60 s (5,000 title re-assertions each, one delta message every 2 s), 100 searches/s throughout.
"Freshness": time until a newly inserted document is searchable, probed every 5 s.

| run                                   | search p95 burst / quiet | delta posts failed | freshness p95 / max | max queue |
|---------------------------------------|--------------------------|--------------------|---------------------|-----------|
| Puma, pool 20, 4 threads              | 13 / 6 ms                | 0%                 | 36 s / 51 s         | 2,800     |
| Puma, pool 20, 8 threads              | 11 / 6 ms                | 0%                 | 34 s / 42 s         | 2,500     |
| Puma, pool sized (22), 4 threads      | 10 / 6 ms                | 0%                 | 36 s / 42 s         | 2,400     |
| Puma, pool sized (26), 8 threads      | 10 / 6 ms                | 0%                 | 29 s / 48 s         | 2,300     |
| WEBrick, pool 20, 8 threads (*)       | 11 / 6 ms, max 60 s      | 19%                | n/a (deltas lost)   | 4,700     |
| **Puma + runner fix, 4 threads**      | 11 / 6 ms                | 0%                 | **1.4 s / 2.1 s**   | < 500     |
| **Puma + runner fix, 8 threads**      | 11 / 6 ms                | 0%                 | **1.1 s / 2.1 s**   | < 500     |

All runs include the Elasticsearch fix. (*) the machine was in use during the WEBrick run; its failure
pattern (requests stuck for the full 60 s timeout) matches earlier WEBrick runs on an idle machine.

Conclusions: Puma serves every request where WEBrick times out and drops delta posts; the pool size made
no measurable difference; with the runner fix the burst load is indexed as it arrives, even with 4 threads.
