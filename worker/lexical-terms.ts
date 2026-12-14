// A paper's words for the hybrid ranker prototype (`LEXICAL_RANKING` in
// paper-store.ts), off unless that variable says otherwise.
//
// Each paper keeps the LEXICAL_TERM_COUNT words and word pairs of its title and
// abstract that it uses most, stop words left out, beside its vector in
// `work_vectors.terms`: about 190 bytes, read in the same row as the vector, so
// a ranking reads no more rows. A ranking weighs them by how rare each is among
// the papers it ranks (the candidate pool's IDF), so no table of word
// frequencies ships with the Worker, and compares a candidate with the mean of
// the reader's examples, the TF-IDF scoring that led the DSO-464 offline test.

export const LEXICAL_TERM_COUNT = 48;

// A word or a number of two or more characters, as scikit-learn's default token.
const TOKEN = /[\p{L}\p{N}]{2,}/gu;
const STOP_WORDS = new Set(('a about above after again against all almost also am among an and any are as at be because been '
  + 'before being below between both but by can could did do does doing done down during each either else etc even ever '
  + 'every few for from further had has have having he her here hers herself him himself his how however i if in into is '
  + 'it its itself just least less may me might more most much must my myself neither no nor not now of off often on once '
  + 'one only or other others otherwise our ours ourselves out over own per perhaps rather same several she should since '
  + 'so some such than that the their theirs them themselves then there therefore these they this those though through '
  + 'thus to too under until up upon us use used using very via was we well were what whatever when where whether which '
  + 'while who whom whose why will with within without would yet you your yours yourself yourselves').split(' '));

// FNV-1a over the UTF-16 code units, folded to 24 bits: the id a term is stored by.
function termId(term: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < term.length; index += 1) {
    hash ^= term.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 8) ^ (hash & 0xff);
}

/**
 * The text's LEXICAL_TERM_COUNT most frequent terms (lowercase words and pairs
 * of adjacent words once stop words are left out), as little-endian 32-bit
 * entries `id << 8 | count`, sorted by id. A tie goes to a pair, then to the
 * longer term, then to the lower id. Two terms with one id add their counts;
 * a count stops at 255.
 */
export function lexicalTerms(text: string) {
  const words = (text.toLowerCase().match(TOKEN) ?? []).filter(word => !STOP_WORDS.has(word));
  const counts = new Map<string, number>();
  words.forEach((word, index) => {
    counts.set(word, (counts.get(word) ?? 0) + 1);
    if (index > 0) {
      const pair = `${words[index - 1]} ${word}`;
      counts.set(pair, (counts.get(pair) ?? 0) + 1);
    }
  });
  const isPair = (term: string) => (term.includes(' ') ? 1 : 0);
  const kept = [...counts]
    .map(([term, count]) => ({ term, count, id: termId(term) }))
    .sort((a, b) => b.count - a.count || isPair(b.term) - isPair(a.term) || b.term.length - a.term.length || a.id - b.id)
    .slice(0, LEXICAL_TERM_COUNT);
  const byId = new Map<number, number>();
  for (const { id, count } of kept) byId.set(id, Math.min(255, (byId.get(id) ?? 0) + count));
  const entries = [...byId].sort((a, b) => a[0] - b[0]);
  const bytes = new Uint8Array(4 * entries.length);
  const view = new DataView(bytes.buffer);
  entries.forEach(([id, count], index) => view.setUint32(4 * index, ((id << 8) | count) >>> 0, true));
  return bytes;
}

/** The entries of `lexicalTerms`' bytes, as stored. */
export function unpackLexicalTerms(bytes: ArrayBufferView) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = new Uint32Array(bytes.byteLength >> 2);
  for (let index = 0; index < entries.length; index += 1) entries[index] = view.getUint32(4 * index, true);
  return entries;
}

// 1 + ln(count) for each stored count, 1-255.
const SUBLINEAR_COUNT = Float64Array.from({ length: 256 }, (_, count) => (count ? 1 + Math.log(count) : 0));

export interface LexicalVector { ids: Uint32Array; weights: Float64Array }

/**
 * TF-IDF over a pool of papers' entries: each term's sublinear count times its
 * smoothed IDF among the pool, ln((1 + n) / (1 + df)) + 1, as scikit-learn's,
 * with the terms of fewer than 2 papers or more than half of them left out
 * (`min_df` 2, `max_df` 0.5, as the DSO-464 notebook), then L2-normalized.
 */
export function lexicalWeighting(pool: Iterable<Uint32Array>) {
  const frequency = new Map<number, number>();
  let papers = 0;
  for (const entries of pool) {
    papers += 1;
    for (const entry of entries) {
      const id = entry >>> 8;
      const count = frequency.get(id);
      frequency.set(id, count === undefined ? 1 : count + 1);
    }
  }
  // Each kept term's IDF once, rather than once a paper.
  const idf = new Map<number, number>();
  for (const [id, df] of frequency) if (df >= 2 && df <= papers / 2) idf.set(id, Math.log((1 + papers) / (1 + df)) + 1);
  return (entries: Uint32Array): LexicalVector => {
    const ids = new Uint32Array(entries.length);
    const weights = new Float64Array(entries.length);
    let kept = 0;
    let norm = 0;
    for (const entry of entries) {
      const termIdf = idf.get(entry >>> 8);
      if (termIdf === undefined) continue;
      const weight = SUBLINEAR_COUNT[entry & 255] * termIdf;
      ids[kept] = entry >>> 8;
      weights[kept] = weight;
      kept += 1;
      norm += weight * weight;
    }
    norm = Math.sqrt(norm) || 1;
    for (let index = 0; index < kept; index += 1) weights[index] /= norm;
    return { ids: ids.subarray(0, kept), weights: weights.subarray(0, kept) };
  };
}

/** The mean of the examples' vectors: a candidate's mean cosine with them is its dot product with this. */
export function lexicalProfile(examples: LexicalVector[]) {
  const profile = new Map<number, number>();
  for (const { ids, weights } of examples) {
    for (let index = 0; index < ids.length; index += 1) profile.set(ids[index], (profile.get(ids[index]) ?? 0) + weights[index] / examples.length);
  }
  return profile;
}

export function lexicalSimilarity(profile: ReadonlyMap<number, number>, { ids, weights }: LexicalVector) {
  let sum = 0;
  for (let index = 0; index < ids.length; index += 1) sum += (profile.get(ids[index]) ?? 0) * weights[index];
  return sum;
}
