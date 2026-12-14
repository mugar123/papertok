-- A paper's words for the hybrid ranker prototype (`LEXICAL_RANKING`,
-- worker/lexical-terms.ts): its 48 most frequent terms as little-endian
-- 32-bit entries, about 190 bytes, in the row of its vector so that a ranking
-- reads them with the vector and reads no more rows. NULL until a Worker with
-- `LEXICAL_RANKING` set to `index` or `hybrid` writes them; the store reads
-- the column only then, so a Worker without the variable runs as before this
-- migration.
--
-- The partial index holds the vectors still without terms, which the
-- harvest's `lexical terms` phase fills (`fillLexicalTerms`): it reads only
-- those, not every vector. Applied to the about 459,000 vectors stored, it
-- adds an entry for each and reads the table once.
ALTER TABLE work_vectors ADD COLUMN terms BLOB;
CREATE INDEX IF NOT EXISTS work_vectors_without_terms ON work_vectors (work_id) WHERE terms IS NULL;
