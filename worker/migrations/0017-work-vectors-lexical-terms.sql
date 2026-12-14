-- A paper's words for the hybrid ranker prototype (`LEXICAL_RANKING`,
-- worker/lexical-terms.ts): its 48 most frequent terms as little-endian
-- 32-bit entries, about 190 bytes, in the row of its vector so that a ranking
-- reads them with the vector and reads no more rows. NULL until a Worker with
-- `LEXICAL_RANKING` set to `index` or `hybrid` writes them; the store reads
-- the column only then, so a Worker without the variable runs as before this
-- migration.
--
-- The partial index holds the vectors still without terms, which the
-- harvest's `lexical terms` phase fills (`fillLexicalTerms`). Without it, that
-- phase would read every row of `work_vectors` each night to find the few
-- left. Adding the column changes only the schema, but building the index
-- reads every row of `work_vectors` once (about 459,000 rows; 0.16 s on a
-- local copy, longer on D1), and D1 answers nothing else meanwhile: apply it
-- outside the 02:30 UTC harvest and the readers' busiest hours
-- (worker/README.md, migrations).
ALTER TABLE work_vectors ADD COLUMN terms BLOB;
CREATE INDEX IF NOT EXISTS work_vectors_without_terms ON work_vectors (work_id) WHERE terms IS NULL;
