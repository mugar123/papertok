-- The works OpenAlex missed, by when each was last asked for, for the retry of
-- those misses (`pendingRows` in worker/paper-enrichment.ts). Through
-- works_enrichment that retry read past every work without a miss, nearly the
-- whole table: about 400 thousand rows and 4.9 s of D1 a query, measured from
-- 2026-11-29 to 2026-12-05. The query names `enrich_misses > 0` as written
-- here, which is what lets SQLite use this partial index.
CREATE INDEX works_enrich_misses ON works (enriched_at) WHERE enrich_misses > 0;
