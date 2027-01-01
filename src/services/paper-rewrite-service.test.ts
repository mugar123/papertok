import assert from 'node:assert/strict';
import test from 'node:test';
import { accessTagForPaper } from '../utils/paper-status.ts';
import { serializeLibraryPaper } from '../utils/reading-library.ts';
import { paperLegacyAdapter, type Paper } from '../models/paper.ts';
import {
  canRewritePaper,
  clearRewriteCache,
  createNdjsonParser,
  getRewritablePdfUrl,
  lastKnownAIUses,
  PaperRewriteError,
  noteAIUsesLeft,
  rememberAIUses,
  rewriteCacheKey,
  rewriteKeeping,
  rewritePaper,
  beginAIUsesRead,
  subscribeAIUses,
  toRewriteError,
} from './paper-rewrite-service.ts';
import { WorkerApiAuthError } from './worker-api-client.ts';
import { formatOpenAlexWorkAsPaper } from '../utils/open-alex-work.ts';

test('assembles events only once their line closes', () => {
  const parser = createNdjsonParser<Record<string, unknown>>();
  assert.deepEqual(parser.push('{"type":"meta","level":"unive'), []);
  const events = parser.push('rsity"}\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'meta');
  assert.equal(events[0].level, 'university');
});

test('emits several events arriving in one chunk', () => {
  const parser = createNdjsonParser<Record<string, unknown>>();
  const events = parser.push([
    '{"type":"meta"}',
    '{"type":"section","index":0}',
    '{"type":"section","index":1}',
    '',
  ].join('\n'));
  assert.deepEqual(events.map(event => event.type), ['meta', 'section', 'section']);
});

test('skips a corrupt line rather than losing the stream', () => {
  const parser = createNdjsonParser<Record<string, unknown>>();
  const events = parser.push('{"type":"section"}\nnot json\n{"type":"done"}\n');
  assert.deepEqual(events.map(event => event.type), ['section', 'done']);
});

test('flush recovers a final line with no trailing newline', () => {
  const parser = createNdjsonParser<Record<string, unknown>>();
  assert.deepEqual(parser.push('{"type":"done","sectionCount":3}'), []);
  const flushed = parser.flush();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].sectionCount, 3);
});

test('flush on an empty buffer yields nothing', () => {
  const parser = createNdjsonParser<Record<string, unknown>>();
  parser.push('{"type":"done"}\n');
  assert.deepEqual(parser.flush(), []);
});

test('a byte split inside a multi-line chunk keeps order', () => {
  const parser = createNdjsonParser<Record<string, unknown>>();
  const first = parser.push('{"type":"section","index":0}\n{"type":"sec');
  assert.equal(first.length, 1);
  const second = parser.push('tion","index":1}\n');
  assert.equal(second.length, 1);
  assert.equal(second[0].index, 1);
});

/**
 * The cancellation path. `rewritePaper` subscribes to the caller's signal, and a
 * signal that already aborted never fires again — so without an upfront check
 * the POST went out anyway and spent one of the ten daily uses on a stream
 * nobody was waiting for.
 */
const READABLE_PAPER = { id: 'p1', title: 'A paper', openAccessPdfUrl: 'https://arxiv.org/pdf/2401.00001.pdf' };
const UNREADABLE_PAPER = { id: 'p2', title: 'Behind a paywall' };

function abortedSignal() {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

test('a signal that already aborted cancels before anything is requested', async () => {
  await assert.rejects(
    () => rewritePaper(READABLE_PAPER, 'university', {
      signal: abortedSignal(),
      onMeta: () => assert.fail('no metadata should arrive'),
      onSection: () => assert.fail('no section should arrive'),
    }),
    (error) => error instanceof PaperRewriteError && error.code === 'AI_CANCELLED',
  );
});

test('the abort check runs ahead of the full-text gate, so the reason stays cancellation', async () => {
  await assert.rejects(
    () => rewritePaper(UNREADABLE_PAPER, 'university', { signal: abortedSignal() }),
    (error) => (error as Error & { code?: string; status?: number; retryAfterMs?: number }).code === 'AI_CANCELLED',
  );
});

test('a live signal is not mistaken for an aborted one', async () => {
  const controller = new AbortController();
  await assert.rejects(
    () => rewritePaper(UNREADABLE_PAPER, 'university', { signal: controller.signal }),
    (error) => (error as Error & { code?: string; status?: number; retryAfterMs?: number }).code === 'AI_REWRITE_NEEDS_FULL_TEXT',
  );
  await assert.rejects(
    () => rewritePaper(UNREADABLE_PAPER, 'university', {}),
    (error) => (error as Error & { code?: string; status?: number; retryAfterMs?: number }).code === 'AI_REWRITE_NEEDS_FULL_TEXT',
  );
});

test('an invalid level is still reported as such, aborted or not', async () => {
  await assert.rejects(
    () => rewritePaper(READABLE_PAPER, 'expert', { signal: abortedSignal() }),
    (error) => (error as Error & { code?: string; status?: number; retryAfterMs?: number }).code === 'AI_INVALID_LEVEL',
  );
});

/**
 * The identity the reader leans on to tell a genuinely new request from the same
 * one wearing a new object. `PaperCard` rebuilds the paper it hands the reader
 * once the open-access copy resolves, and the reader must not read that as a
 * second rewrite to pay for.
 */
test('a rebuilt paper object keeps the same rewrite identity', () => {
  const original = { id: 'p1', title: 'A paper', pdfUrl: 'https://example.org/a.pdf' };
  const withOpenCopy = {
    ...original,
    openAccess: true,
    openAccessPdfUrl: 'https://arxiv.org/pdf/2401.00001.pdf',
  };

  assert.notEqual(original, withOpenCopy);
  assert.equal(
    rewriteCacheKey(original, 'university', 'es'),
    rewriteCacheKey(withOpenCopy, 'university', 'es'),
  );
});

test('level, language and paper are each enough to make it a different rewrite', () => {
  const paper = { id: 'p1', title: 'A paper' };
  const key = rewriteCacheKey(paper, 'university', 'es');

  assert.notEqual(key, rewriteCacheKey(paper, 'beginner', 'es'));
  assert.notEqual(key, rewriteCacheKey(paper, 'university', 'en'));
  assert.notEqual(key, rewriteCacheKey({ id: 'p2', title: 'A paper' }, 'university', 'es'));
});

test('the identity falls back through doi, arxiv id and title', () => {
  const level = 'university';
  assert.equal(
    rewriteCacheKey({ doi: '10.1/abc' }, level, 'es'),
    rewriteCacheKey({ doi: '10.1/abc', pdfUrl: 'https://example.org/b.pdf' }, level, 'es'),
  );
  assert.notEqual(
    rewriteCacheKey({ arxivId: '2401.00001' }, level, 'es'),
    rewriteCacheKey({ arxivId: '2401.00002' }, level, 'es'),
  );
  assert.notEqual(
    rewriteCacheKey({ title: 'One paper' }, level, 'es'),
    rewriteCacheKey({ title: 'Another paper' }, level, 'es'),
  );
});

/**
 * Where a PubMed paper is read from.
 *
 * `pmc.ncbi.nlm.nih.gov/articles/<id>/pdf/` answers a client without a browser
 * with a 1.8 KB HTML interstitial — a "preparing to download" page whose real
 * link is written by JavaScript — so the worker downloaded that, saw it was not
 * a PDF, and told every PubMed reader the paper had no full text. Europe PMC's
 * render of the same article serves `application/pdf` on the first response
 * (measured 10-09: 200, 5 087 489 bytes), which is what the worker can read.
 */
test('a paper with only a PMCID reads through Europe PMC, which serves the PDF bytes', () => {
  assert.equal(
    getRewritablePdfUrl({ pmcid: 'PMC10000000' }),
    'https://europepmc.org/articles/PMC10000000?pdf=render',
  );
  assert.equal(canRewritePaper({ pmcid: 'PMC10000000' }), true);
});

// W4408796528 (OpenAlex, cut down): the journal has no PDF, so `oa_url` is its
// DOI page, and PMC has the only PDF, which the Worker cannot download.
test('a work whose only PDF is on PMC offers no rewrite without its PMCID, and Europe PMC with it', () => {
  const journal = { is_oa: true, landing_page_url: 'https://doi.org/10.1186/s12967-025-06384-8', pdf_url: null, source: { display_name: 'Journal of Translational Medicine', type: 'journal' } };
  const paper = formatOpenAlexWorkAsPaper({
    id: 'https://openalex.org/W4408796528',
    doi: 'https://doi.org/10.1186/s12967-025-06384-8',
    open_access: { is_oa: true, oa_url: 'https://doi.org/10.1186/s12967-025-06384-8' },
    primary_location: journal,
    locations: [journal, { is_oa: true, landing_page_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11934582/', pdf_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11934582/pdf/', source: { display_name: 'PubMed Central', type: 'repository' } }],
  });
  assert.equal(paper.pdfUrl, undefined);
  assert.equal(getRewritablePdfUrl(paper), '');
  assert.equal(getRewritablePdfUrl({ ...paper, pmcid: 'PMC11934582' }), 'https://europepmc.org/articles/PMC11934582?pdf=render');
});

test('an arXiv copy still wins over the PubMed one', () => {
  assert.equal(
    getRewritablePdfUrl({ arxivId: '2401.00001', pmcid: 'PMC10000000' }),
    'https://arxiv.org/pdf/2401.00001.pdf',
  );
});

// PAP-92. A list copy (`serializeLibraryPaper`) keeps the open copy's PDF as
// `pdfUrl`, and an older one no access field. Read back, it showed "Open
// access" while the rewrite, which asked `openAccess`, refused the same PDF.
test('a paper is rewritable from its PDF exactly when its card reads as open', () => {
  const pmcPdf = 'https://europepmc.org/articles/PMC7759461?pdf=render';
  const stored = (paper: Partial<Paper>) => paperLegacyAdapter(JSON.parse(JSON.stringify(serializeLibraryPaper(paper))));
  const cases: Array<[Partial<Paper>, string | null, string]> = [
    [stored({ id: 'openalex:W1', title: 'Stored open copy', openAccess: true, pdfUrl: pmcPdf }), 'Open access', pmcPdf],
    [paperLegacyAdapter({ id: 'openalex:W4', title: 'Older open copy', pdfUrl: pmcPdf }), 'Open access', pmcPdf],
    [stored({ id: 'openalex:W2', title: 'Stored closed copy', openAccess: false }), 'Closed access', ''],
    [{ id: 'openalex:W3', title: 'Closed record', openAccess: false, pdfUrl: pmcPdf }, 'Closed access', ''],
  ];
  for (const [paper, label, pdfUrl] of cases) {
    assert.equal(accessTagForPaper(paper)?.label ?? null, label, paper.title);
    assert.equal(getRewritablePdfUrl(paper), pdfUrl, paper.title);
  }
});

/* ============================================================
   What a failure is called by the time the reader sees it
   ============================================================ */

/**
 * The reader has copy for `AI_AUTH_REQUIRED` and hides the retry button behind
 * it, because retrying is exactly what cannot help. An expired Firebase session
 * fails inside `getIdToken`, never reaching the worker that would have named it,
 * and arrived as `AI_UNAVAILABLE` — "something broke, try again" — for a reader
 * whose only way forward was to sign in.
 */
test('an expired Firebase session maps to AI_AUTH_REQUIRED', () => {
  assert.equal(
    toRewriteError({ name: 'FirebaseError', code: 'auth/user-token-expired' }).code,
    'AI_AUTH_REQUIRED',
  );
  assert.equal(
    toRewriteError({ name: 'FirebaseError', code: 'auth/network-request-failed' }).code,
    'AI_AUTH_REQUIRED',
  );
  assert.equal(toRewriteError(new WorkerApiAuthError()).code, 'AI_AUTH_REQUIRED');
});

test('a rewrite error the stream already named is never renamed', () => {
  const named = new PaperRewriteError('AI_QUOTA_EXHAUSTED', { scope: 'provider' } as NonNullable<ConstructorParameters<typeof PaperRewriteError>[1]>);
  assert.equal(toRewriteError(named), named);
  // The scope is what tells the reader's own ceiling from the provider's, and it
  // only survives if the error object does.
  assert.equal(toRewriteError(named).quota!.scope, 'provider');
});

test('an abort is a timeout unless the caller asked for it', () => {
  assert.equal(toRewriteError({ name: 'AbortError' }).code, 'AI_TIMEOUT');
  assert.equal(toRewriteError({ name: 'AbortError' }, { cancelled: true }).code, 'AI_CANCELLED');
  assert.equal(toRewriteError(new TypeError('Failed to fetch')).code, 'AI_UNAVAILABLE');
});

// How `rewritePaper` decides, once a stream with sections has ended, whether the
// rewrite is the whole paper and where it may be kept.
const signedInSameAccount = { failed: false, sectionCount: 1, sameAccount: true, keepInAccount: true };

test('only a matching, non-truncated done event makes a rewrite cacheable and saved', () => {
  assert.deepEqual(rewriteKeeping({ ...signedInSameAccount, done: { sectionCount: 1 } }), { incomplete: false, cache: true, save: true });
});

for (const [name, outcome] of [
  ['done says it was truncated', { done: { sectionCount: 1, truncated: true } }],
  ['done counts more sections than arrived', { done: { sectionCount: 2 } }],
  ['done carries no count', { done: {} }],
  ['the stream ended without done', { done: null }],
  ['an error arrived before done', { failed: true, done: { sectionCount: 1 } }],
] as const) {
  test(`an unfinished rewrite is neither cached nor saved: ${name}`, () => {
    assert.deepEqual(rewriteKeeping({ ...signedInSameAccount, ...outcome }), { incomplete: true, cache: false, save: false });
  });
}

test('a rewrite that finishes after a change of account is saved for the asker but not kept in memory', () => {
  assert.deepEqual(
    rewriteKeeping({ ...signedInSameAccount, sameAccount: false, done: { sectionCount: 1 } }),
    { incomplete: false, cache: false, save: true },
  );
});

test('a guest, or a reader whose saved copy could not be read, is not saved over', () => {
  assert.deepEqual(
    rewriteKeeping({ ...signedInSameAccount, keepInAccount: false, done: { sectionCount: 1 } }),
    { incomplete: false, cache: true, save: false },
  );
});

test('a remembered uses count opens only the reader of the account it belongs to', () => {
  rememberAIUses('uid-a', { remainingUses: 997, dailyLimit: 1000 });
  assert.deepEqual(lastKnownAIUses('uid-a'), { remainingUses: 997, dailyLimit: 1000 });
  assert.equal(lastKnownAIUses('uid-b'), null);
  assert.equal(lastKnownAIUses(undefined), null);
});

test('each account keeps its own remembered count, and an account change forgets them all', () => {
  rememberAIUses('uid-c', { remainingUses: 40, dailyLimit: 50 });
  rememberAIUses('uid-d', { remainingUses: 12, dailyLimit: 50 });
  assert.deepEqual(lastKnownAIUses('uid-c'), { remainingUses: 40, dailyLimit: 50 });
  assert.deepEqual(lastKnownAIUses('uid-d'), { remainingUses: 12, dailyLimit: 50 });
  clearRewriteCache();
  assert.equal(lastKnownAIUses('uid-c'), null);
  assert.equal(lastKnownAIUses('uid-d'), null);
});

const RESET_AT = '2026-11-21T00:00:00.000Z';

test('a refund is shown even when another read already added the reset time to the count', () => {
  clearRewriteCache();
  rememberAIUses('uid-e', { remainingUses: 1, dailyLimit: 10 });
  const staleRead = beginAIUsesRead('uid-e');
  noteAIUsesLeft('uid-e', 0);
  const refundRead = beginAIUsesRead('uid-e');

  // The read that started before the use cannot give the use back.
  staleRead({ remainingUses: 1, dailyLimit: 10, unlimited: false, resetAt: RESET_AT });
  assert.equal(lastKnownAIUses('uid-e')?.remainingUses, 0);

  // The read that started after the failed use confirms the refund.
  refundRead({ remainingUses: 1, dailyLimit: 10, unlimited: false, resetAt: RESET_AT });
  assert.equal(lastKnownAIUses('uid-e')?.remainingUses, 1);
});

test('a read that started before a use cannot undo it, whichever order the reads answer in', () => {
  clearRewriteCache();
  rememberAIUses('uid-f', { remainingUses: 1, dailyLimit: 10 });
  const staleRead = beginAIUsesRead('uid-f');
  noteAIUsesLeft('uid-f', 0);
  const refundRead = beginAIUsesRead('uid-f');
  refundRead({ remainingUses: 1, dailyLimit: 10, unlimited: false, resetAt: RESET_AT });
  staleRead({ remainingUses: 1, dailyLimit: 10, unlimited: false, resetAt: RESET_AT });
  noteAIUsesLeft('uid-f', 0);
  staleRead({ remainingUses: 1, dailyLimit: 10, unlimited: false, resetAt: RESET_AT });
  assert.equal(lastKnownAIUses('uid-f')?.remainingUses, 0);
});

test('a use reported by an explanation reaches everything that shows the count', () => {
  clearRewriteCache();
  rememberAIUses('uid-g', { remainingUses: 10, dailyLimit: 10, resetAt: RESET_AT });
  let notified = 0;
  const stop = subscribeAIUses(() => { notified += 1; });
  noteAIUsesLeft('uid-g', 9);
  stop();
  assert.deepEqual(lastKnownAIUses('uid-g'), { remainingUses: 9, dailyLimit: 10, resetAt: RESET_AT });
  assert.equal(notified, 1);
});

for (const resetAt of [undefined, RESET_AT]) {
  for (const staleBalance of [0, 1]) {
    for (const refundFirst of [false, true]) {
      test(`overlapping quota reads: prior reset ${Boolean(resetAt)}, delayed balance ${staleBalance}, refund first ${refundFirst}`, () => {
        const uid = 'overlapping-reads';
        clearRewriteCache();
        rememberAIUses(uid, { remainingUses: 1, dailyLimit: 10, resetAt });
        const staleRead = beginAIUsesRead(uid);
        noteAIUsesLeft(uid, 0);
        const refundRead = beginAIUsesRead(uid);
        const refunded = { remainingUses: 1, dailyLimit: 10, resetAt: RESET_AT };
        const delayed = { ...refunded, remainingUses: staleBalance };
        if (refundFirst) {
          refundRead(refunded);
          staleRead(delayed);
        } else {
          staleRead(delayed);
          assert.deepEqual(lastKnownAIUses(uid), { ...refunded, remainingUses: 0 });
          refundRead(refunded);
        }
        assert.deepEqual(lastKnownAIUses(uid), refunded);
      });
    }
  }
}

test('a read adding reset metadata at the reserved balance leaves a pending refund valid', () => {
  const uid = 'pending-refund';
  noteAIUsesLeft(uid, 0);
  const openingRead = beginAIUsesRead(uid);
  const refundRead = beginAIUsesRead(uid);
  openingRead({ remainingUses: 0, dailyLimit: 10, resetAt: RESET_AT });
  refundRead({ remainingUses: 1, dailyLimit: 10, resetAt: RESET_AT });
  assert.equal(lastKnownAIUses(uid)?.remainingUses, 1);
});

test('bounds remembered AI uses per account with LRU eviction and still clears on account switch', () => {
  clearRewriteCache();
  for (let i = 0; i < 256; i += 1) {
    rememberAIUses(`evict-uid-${i}`, { remainingUses: i, dailyLimit: 500 });
  }
  // Touch uid 0 so uid 1 becomes the least recently used.
  assert.equal(lastKnownAIUses('evict-uid-0')?.remainingUses, 0);

  rememberAIUses('evict-uid-256', { remainingUses: 256, dailyLimit: 500 });
  assert.equal(lastKnownAIUses('evict-uid-0')?.remainingUses, 0);
  assert.equal(lastKnownAIUses('evict-uid-1'), null);
  assert.equal(lastKnownAIUses('evict-uid-256')?.remainingUses, 256);

  clearRewriteCache();
  assert.equal(lastKnownAIUses('evict-uid-0'), null);
  assert.equal(lastKnownAIUses('evict-uid-256'), null);
});
