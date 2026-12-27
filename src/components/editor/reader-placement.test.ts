import assert from 'node:assert/strict';
import test from 'node:test';
import type { EditorReaderAnnotation, EditorReaderAnnotationSnapshot, EditorReaderAnnotations } from '../../models/latex-editor.ts';
import type { ReaderAnnotationsAvailability } from '../../models/latex-editor.ts';
import type { HighlightReadProblem, HighlightReadStatus } from '../../services/user-highlight-service.ts';
import { readerAnnotationsAvailability } from '../../services/editor-reader-annotations.ts';
import { buildBlockedByHighlights, buildHighlightsNotice, placementDialogCopy, placementNotice, placementSummary, unplacedAnnotations } from './reader-placement.ts';

// Synthetic: reader highlights as the snapshot carries them, and the Mac app's reading of them in the source.
const reader = (id: string, quote: string, note: string | undefined, color: EditorReaderAnnotation['color']): EditorReaderAnnotation => ({
  id, quote, color, kind: 'user', level: 'full-text', language: 'en', sectionId: 'p1', paragraphIndex: 0, ...(note ? { note } : {}),
});
const snapshot: EditorReaderAnnotationSnapshot = {
  paperId: 'W1',
  complete: true,
  annotations: [reader('a', 'graphs are sparse', 'Check this', 'yellow'), reader('b', 'Theorem 2', undefined, 'teal'), reader('c', 'in the limit', undefined, 'yellow')],
};
type Row = EditorReaderAnnotations['annotations'][number];
const row = (id: string, status: Row['status'], extra: Partial<Row> = {}): Row => ({ id, status, quote: `saved ${id}`, color: 'rose', ...extra });
const sync = (rows: Row[], hasVerifiedSnapshot = true): EditorReaderAnnotations => ({ project: null, revision: 'ar1', annotations: rows, hasVerifiedSnapshot });

test('highlights waiting for a place come in the reader’s order, named by the reader’s words and notes', () => {
  const list = unplacedAnnotations(sync([row('c', 'unmatched'), row('a', 'ambiguous', { path: 'main.tex', reason: 'Twice in main.tex' }), row('b', 'applied')]), snapshot);
  assert.deepEqual(list, [
    { id: 'a', status: 'ambiguous', path: 'main.tex', reason: 'Twice in main.tex', quote: 'graphs are sparse', note: 'Check this', color: 'yellow' },
    { id: 'c', status: 'unmatched', path: null, reason: null, quote: 'in the limit', note: null, color: 'yellow' },
  ]);
});

test('without a fresh snapshot of a highlight, the Mac app’s saved words, note and colour name it', () => {
  const kept = row('z', 'needs-placement', { quote: 'the bound in Lemma 4', note: ' Revisit ', color: 'sky' });
  assert.deepEqual(unplacedAnnotations(sync([kept]), snapshot), [
    { id: 'z', status: 'needs-placement', path: null, reason: null, quote: 'the bound in Lemma 4', note: 'Revisit', color: 'sky' },
  ]);
  assert.equal(unplacedAnnotations(sync([kept]))[0].quote, 'the bound in Lemma 4');
});

test('the bar says what the highlights ask of the reader, and keeps quiet when nothing does', () => {
  assert.deepEqual(placementSummary(undefined, false), { state: 'checking', text: 'Checking highlights…' });
  assert.deepEqual(placementSummary(sync([row('a', 'applied')]), true), { state: 'failed', text: 'Highlights could not be loaded', retry: true });
  assert.deepEqual(placementSummary(sync([], false), false, 'checking'), { state: 'checking', text: 'Waiting for your account…' });
  assert.deepEqual(placementSummary(sync([], false), false, 'unavailable'), { state: 'failed', text: 'Highlights could not be loaded', retry: true });
  assert.equal(placementSummary(sync([]), false), null, 'a confirmed empty set is not shown as anything done');
  assert.deepEqual(placementSummary(sync([row('a', 'applied'), row('b', 'applied')]), false, 'partial'), { state: 'placed', text: '2 highlights in the source' });
  assert.deepEqual(placementSummary(sync([row('a', 'applied')]), false, 'unavailable'), { state: 'saved', text: 'Highlights as last saved' }, 'offline, the last confirmed set stands');
  assert.deepEqual(placementSummary(sync([row('a', 'applied'), row('b', 'unmatched')]), false, 'checking'), { state: 'pending', text: '1 highlight to place', count: 1 });
});

test('the source is built offline with the last confirmed highlights, and held back only before there ever were any', () => {
  assert.equal(buildBlockedByHighlights(sync([row('a', 'applied')]), 'unavailable'), null);
  assert.equal(buildBlockedByHighlights(sync([]), 'checking'), null, 'a confirmed empty set builds');
  assert.equal(buildBlockedByHighlights(undefined, 'checking'), null, 'the Mac app decides while its own answer is awaited');
  assert.match(buildBlockedByHighlights(sync([], false), 'checking') ?? '', /have not reached the editor yet/);
  assert.match(buildBlockedByHighlights(sync([], false), 'unavailable') ?? '', /Reconnect/);
  assert.match(buildHighlightsNotice(sync([row('a', 'applied')]), 'unavailable') ?? '', /as last saved/);
  assert.equal(buildHighlightsNotice(sync([row('a', 'applied')]), 'ready'), null);
  assert.equal(buildHighlightsNotice(sync([]), 'unavailable'), null);
});

test('marks that no longer match the reader’s highlights need repair, even with no rows to list', () => {
  const broken: EditorReaderAnnotations = { ...sync([]), reconciliationError: 'A note’s mark was removed from main.tex.' };
  assert.deepEqual(placementSummary(broken, false), { state: 'failed', text: 'Highlights need repair' }, 'not shown as nothing to do');
  assert.match(buildBlockedByHighlights(broken, 'ready') ?? '', /need repair before the PDF can be built\. A note’s mark was removed from main\.tex\./);
  assert.equal(buildHighlightsNotice(broken, 'unavailable'), null);
});

test('highlights waiting for a place do not hold a build back, and the built PDF says how many it left out', () => {
  const waiting = sync([row('a', 'applied'), row('b', 'needs-placement'), row('c', 'ambiguous')]);
  assert.equal(buildBlockedByHighlights(waiting, 'ready'), null);
  assert.equal(buildBlockedByHighlights(waiting, 'unavailable'), null);
  assert.equal(buildHighlightsNotice(waiting, 'ready', 1), 'Built without 1 highlight that still needs a place.');
  assert.equal(buildHighlightsNotice(waiting, 'ready', 2), 'Built without 2 highlights that still need a place.');
  assert.equal(buildHighlightsNotice(waiting, 'unavailable', 2), 'Built without 2 highlights that still need a place. Built with your highlights as last saved. Newer ones from the reader were not checked.');
  assert.equal(buildHighlightsNotice(waiting, 'ready', 0), null, 'a build from a Mac app that does not count them says nothing more');
});

test('every state of the highlights either settles, is waiting on something that answers, or offers a way out', () => {
  const syncs = { undefined, null: null, verified: sync([row('a', 'applied')]), 'not verified': sync([], false) } as const;
  const availabilities: ReaderAnnotationsAvailability[] = ['ready', 'partial', 'checking', 'unavailable'];
  const loadFailed = 'Highlights could not be loaded · Try again';
  // Per sync: the bar for each availability (ready, partial, checking, unavailable), and whether a build is held back.
  const expected: Record<keyof typeof syncs, { bar: [string, string, string, string]; failedBar: string; blocked: [boolean, boolean, boolean, boolean] }> = {
    undefined: { bar: ['Checking highlights…', 'Checking highlights…', 'Checking highlights…', 'Checking highlights…'], failedBar: loadFailed, blocked: [false, false, false, false] },
    null: { bar: ['—', '—', '—', '—'], failedBar: loadFailed, blocked: [false, false, false, false] },
    verified: { bar: ['1 highlight in the source', '1 highlight in the source', '1 highlight in the source', 'Highlights as last saved'], failedBar: loadFailed, blocked: [false, false, false, false] },
    'not verified': { bar: ['Loading highlights…', 'Loading highlights…', 'Waiting for your account…', loadFailed], failedBar: loadFailed, blocked: [true, true, true, true] },
  };
  const said = (summary: ReturnType<typeof placementSummary>) => !summary ? '—' : summary.state === 'failed' && summary.retry ? `${summary.text} · Try again` : summary.text;
  for (const [name, value] of Object.entries(syncs) as [keyof typeof syncs, (typeof syncs)[keyof typeof syncs]][]) {
    availabilities.forEach((availability, index) => {
      assert.equal(said(placementSummary(value, false, availability)), expected[name].bar[index], `${name}, ${availability}`);
      assert.equal(said(placementSummary(value, true, availability)), expected[name].failedBar, `${name}, ${availability}, failed`);
      assert.equal(buildBlockedByHighlights(value, availability) !== null, expected[name].blocked[index], `${name}, ${availability}: build held back`);
    });
  }
});

test('the Mac app’s error says what it is about: a repair, highlights to place by hand, or live editing to pause', () => {
  const error = (kind: EditorReaderAnnotations['reconciliationErrorKind'], message: string): EditorReaderAnnotations => ({
    ...sync([row('a', 'needs-placement', { reason: message }), row('b', 'unmatched', { reason: message })]), reconciliationError: message, ...(kind ? { reconciliationErrorKind: kind } : {}),
  });
  const slow = error('timeLimit', 'Finding your highlights in the source took too long, so none were placed.');
  assert.deepEqual(placementSummary(slow, false), { state: 'pending', text: 'Highlights to place by hand', count: 2 }, 'nothing is damaged: not a repair');
  assert.equal(placementDialogCopy(slow, false).title, 'Finding highlights took too long');
  assert.doesNotMatch(placementDialogCopy(slow, false).description, /repair|History/);
  assert.equal(buildBlockedByHighlights(slow, 'ready'), 'The PDF was not built. Finding your highlights in the source took too long, so none were placed.');

  const live = error('liveCollaboration', 'Your highlights cannot be added while live Overleaf editing is on.');
  // Live editing holds them back for more than one reason (paused, too many files, a network
  // failure): the bar and the list name the cause, and the Mac app's message says what to do.
  assert.deepEqual(placementSummary(live, false), { state: 'failed', text: 'Highlights wait on live editing' });
  assert.deepEqual(placementDialogCopy(live, false), {
    title: 'Highlights wait on live Overleaf editing',
    description: 'Live Overleaf editing kept your highlights out of the source. Do what the message says, then check again.',
  });
  assert.equal(buildBlockedByHighlights(live, 'ready'), 'The PDF was not built. Your highlights cannot be added while live Overleaf editing is on.');

  // A Mac app that does not say what its error is about is taken at its word: a repair.
  for (const broken of [error('source', 'A highlight is marked more than once.'), error(undefined, 'A highlight is marked more than once.')]) {
    assert.deepEqual(placementSummary(broken, false), { state: 'failed', text: 'Highlights need repair' });
    assert.equal(placementDialogCopy(broken, false).title, 'Highlights need repair');
    // True of every error of this kind, a missing preamble line or unreadable LaTeX among them.
    assert.equal(placementDialogCopy(broken, false).description, 'The PDF cannot be built until the source is fixed. Change it as the message says, or restore an earlier version from History, then check again.');
    assert.match(buildBlockedByHighlights(broken, 'ready') ?? '', /^The highlights in the source need repair before the PDF can be built\. A highlight is marked more than once\.$/);
  }
});

test('the placement list’s title and description follow what it shows', () => {
  const title = (...args: Parameters<typeof placementDialogCopy>) => placementDialogCopy(...args).title;
  assert.equal(title(sync([row('a', 'unmatched')]), false), 'Highlights to place');
  assert.equal(title(sync([row('a', 'unmatched')]), true), 'Highlights could not be loaded');
  assert.match(placementDialogCopy(sync([], false), false, 'unavailable').description, /account did not answer/);
  assert.equal(title(sync([], false), false, 'checking'), 'Waiting for your highlights');
  assert.deepEqual(placementDialogCopy(sync([row('a', 'applied')]), false), {
    title: 'Highlights in the source',
    description: 'Your highlights from the reader are marked in the source, and their notes become footnotes in the built PDF.',
    empty: 'Every highlight has its place in the source.',
  });
});

test('the Mac app’s refusal is said before a read that failed after it, and a build made meanwhile says it used the last saved highlights', () => {
  const live: EditorReaderAnnotations = { ...sync([row('a', 'applied')]), reconciliationError: 'Live editing supports eight open source files.', reconciliationErrorKind: 'liveCollaboration' };
  assert.deepEqual(placementSummary(live, true), { state: 'failed', text: 'Highlights wait on live editing' }, 'the bar and the refusal agree');
  assert.equal(placementDialogCopy(live, true).title, 'Highlights wait on live Overleaf editing');
  const broken: EditorReaderAnnotations = { ...sync([]), reconciliationError: 'A highlight is marked more than once.' };
  assert.deepEqual(placementSummary(broken, true), { state: 'failed', text: 'Highlights need repair' });
  // A read that failed leaves the Mac app with its last confirmed set, which the build used.
  assert.equal(buildHighlightsNotice(sync([row('a', 'applied')]), 'ready', 0, true), 'Built with your highlights as last saved. Newer ones from the reader were not checked.');
});

test('while the Mac app is asked, the list says Editor is reading, not that the account has not answered', () => {
  assert.deepEqual(placementDialogCopy(undefined, false, 'ready'), { title: 'Checking highlights', description: 'Editor is reading which of your highlights are in the source.' });
  assert.doesNotMatch(placementDialogCopy(undefined, false, 'checking').description, /account/);
});

test('an account still being retried keeps the calm wait; one that gave up offers Try again and says why in one sentence', () => {
  const unverified = sync([], false);
  const bar = (status: HighlightReadStatus, problem?: HighlightReadProblem) => placementSummary(unverified, false,
    readerAnnotationsAvailability({ uid: 'u1', paperId: 'W1', status, annotations: [], ...(problem ? { problem } : {}) }, null));
  assert.deepEqual(bar('checking'), { state: 'checking', text: 'Waiting for your account…' });
  assert.deepEqual(bar('cached'), { state: 'checking', text: 'Waiting for your account…' }, 'rows from the cache while the server is asked again');
  assert.deepEqual(bar('unavailable', { kind: 'no-answer' }), { state: 'failed', text: 'Highlights could not be loaded', retry: true });
  const reason = (problem: HighlightReadProblem | null) => placementDialogCopy(unverified, false, 'unavailable', problem).description;
  assert.equal(reason({ kind: 'offline' }), 'This Mac is offline, so Editor does not have your highlights yet. The PDF cannot be built without them.');
  assert.match(reason({ kind: 'no-answer' }), /^Your account did not answer after several tries, so Editor/);
  assert.match(reason({ kind: 'error', code: 'permission-denied' }), /^Your account refused the request \(permission-denied\), so Editor/);
  assert.match(reason({ kind: 'error', code: 'resource-exhausted' }), /^Reading them from your account failed \(resource-exhausted\), so Editor/);
  assert.match(reason(null), /^Your account did not answer, so Editor/);
  assert.match(reason({ kind: 'error' }), /^Reading them from your account failed, so Editor/, 'no code, no parenthesis');
  assert.match(reason({ kind: 'signed-out' }), /^The account these highlights belong to is not the one signed in, so Editor/);
  assert.deepEqual(placementDialogCopy(unverified, false, 'checking', { kind: 'no-answer' }), { title: 'Waiting for your highlights', description: 'Editor has not received your highlights from your account yet.' }, 'no reason while it waits');
  assert.equal(placementDialogCopy(unverified, true, 'unavailable', { kind: 'offline' }).description, 'Editor did not receive your highlights from the Reader.', 'a failed send keeps its own words');
});

test('the Reader’s notice names the problem and its way out, without the error’s code', () => {
  assert.equal(placementNotice(undefined, false), null);
  assert.equal(placementNotice(sync([row('a', 'applied')]), false), null);
  assert.deepEqual(placementNotice(undefined, true), {
    title: 'Highlights could not be loaded', detail: 'Editor did not receive your highlights from the Reader.', retry: true,
  });
  assert.deepEqual(placementNotice(sync([], false), false, 'unavailable', { kind: 'error', code: 'internal' }), {
    title: 'Highlights could not be loaded',
    detail: 'Reading them from your account failed, so Editor does not have your highlights yet. The PDF cannot be built without them.',
    retry: true,
  });
  assert.deepEqual(placementNotice(sync([row('a', 'unmatched')]), false), { title: '1 highlight to place' });
  const broken = { ...sync([]), reconciliationError: 'A note’s mark was removed from main.tex.' };
  assert.deepEqual(placementNotice(broken, true), { title: 'Highlights need repair', detail: 'A note’s mark was removed from main.tex.' }, 'a failed read does not hide what has to be repaired');
});
