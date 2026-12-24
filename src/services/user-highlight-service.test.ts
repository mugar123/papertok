import { parseHTML } from 'linkedom/worker';
import { bodyPassage, parseArxivHtml } from '../utils/full-text.ts';
import type { Firestore, FirestoreError, CollectionReference, DocumentData, Query, QueryConstraint, QueryFieldFilterConstraint, QueryLimitConstraint, QuerySnapshot, FieldPath, WhereFilterOp } from 'firebase/firestore';
import { serverTimestamp, Timestamp } from 'firebase/firestore';
import type { User } from 'firebase/auth';
import type { SavedReaderAnnotations, UserHighlight, UserHighlightChanges } from './user-highlight-service.ts';
type MockCollection = CollectionReference & { kind: string; segments: string[] };
type MockQuery = Query & { kind: string; source: Query; constraints: (QueryConstraint & { kind: string })[] };
type MockFilter = QueryFieldFilterConstraint & { kind: string; field: string | FieldPath; operator: WhereFilterOp; value: unknown };
type MockLimit = QueryLimitConstraint & { kind: string; count: number };
import test from 'node:test';
import { mockDesktop } from '../../tests/dom/desktop.ts';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ScientificText from '../components/scientific-text.ts';
import {
  buildHighlightId,
  buildHighlightsQuery,
  indexHighlightsByParagraph,
  listUserHighlights,
  MAX_HIGHLIGHTS_PER_PAPER,
  MAX_QUOTE_LENGTH,
  normalizeUserHighlight,
  passageQuote,
  passageSegments,
  removeAgentHighlight,
  readerAnnotationChanges,
  restoreUserHighlightChanges,
  saveAnswerHighlight,
  watchDesktopHighlights,
} from './user-highlight-service.ts';
import { DEFAULT_READ_TIMEOUT_MS, DEFAULT_RETRY_DELAY_MS, MAX_RETRY_DELAY_MS, registerStallRecovery } from '../utils/bounded-read.ts';
import { buildRangeAnchor, resolveHighlightRanges } from '../utils/text-highlights.ts';
import { displayProse, normalizeLatexText } from '../utils/latex.ts';

/**
 * Stand-ins for the Firestore builders. They record what the service asked for,
 * which is the whole point of these tests: the bug was not in the result, it was
 * in how many documents had to be billed to produce it.
 */
function fakeFirestore(docs: ReturnType<typeof fakeDoc>[] = []) {
  const calls: { collections: { database: unknown; segments: string[] }[]; filters: { field: string | FieldPath; operator: WhereFilterOp; value: unknown }[]; caps: number[]; reads: unknown[] } = { collections: [], filters: [], caps: [], reads: [] };
  const overrides = {
    database: { tag: 'database' } as Firestore & { tag: string },
    collectionRef: (database: unknown, ...segments: string[]) => {
      calls.collections.push({ database, segments });
      return { kind: 'collection', segments } as MockCollection;
    },
    matching: (field: string | FieldPath, operator: WhereFilterOp, value: unknown) => {
      calls.filters.push({ field, operator, value });
      return { kind: 'where', field, operator, value } as MockFilter;
    },
    cap: (count: number) => {
      calls.caps.push(count);
      return { kind: 'limit', count } as MockLimit;
    },
    composeQuery: (source: Query, ...constraints: (QueryConstraint | import('firebase/firestore').QueryCompositeFilterConstraint)[]) => ({ kind: 'query', source, constraints }) as MockQuery,
    readDocuments: async <T, D extends import('firebase/firestore').DocumentData>(target: Query<T, D>) => {
      calls.reads.push(target);
      return { docs } as import('firebase/firestore').QuerySnapshot<T, D>;
    },
  };
  return { overrides, calls };
}

function fakeDoc(id: string, data: { paperId: string; quote?: string; }) {
  return { id, data: () => data };
}

test('the highlights query filters by paper and caps server-side', () => {
  const { overrides, calls } = fakeFirestore();
  const built = buildHighlightsQuery('uid-1', 'paper-7', overrides) as MockQuery;

  assert.deepEqual(calls.collections[0].segments, ['users', 'uid-1', 'highlights']);
  assert.deepEqual(calls.filters, [{ field: 'paperId', operator: '==', value: 'paper-7' }]);
  assert.deepEqual(calls.caps, [MAX_HIGHLIGHTS_PER_PAPER]);
  assert.equal(built.kind, 'query');
  assert.deepEqual(built.constraints.map(item => item.kind), ['where', 'limit']);
});

test('reading highlights goes through the query, never the bare collection', async () => {
  const { overrides, calls } = fakeFirestore([
    fakeDoc('h1', { paperId: 'paper-7', quote: 'first' }),
  ]);

  const rows = await listUserHighlights('uid-1', 'paper-7', overrides);

  assert.equal(calls.reads.length, 1);
  // A collection reference reaching `getDocs` is the original bug: every
  // highlight the account owns, billed to show the ones on screen.
  assert.equal((calls.reads[0] as MockQuery).kind, 'query');
  assert.deepEqual(rows, [{ id: 'h1', paperId: 'paper-7', quote: 'first' }]);
});

test('the paper id is trimmed before it becomes the filter', async () => {
  const { overrides, calls } = fakeFirestore();
  await listUserHighlights('uid-1', '  paper-7  ', overrides);
  assert.deepEqual(calls.filters, [{ field: 'paperId', operator: '==', value: 'paper-7' }]);
});

test('no paper means no read at all rather than the whole collection', async () => {
  const { overrides, calls } = fakeFirestore([fakeDoc('h1', { paperId: 'other' })]);

  assert.deepEqual(await listUserHighlights('uid-1', '', overrides), []);
  assert.deepEqual(await listUserHighlights('uid-1', '   ', overrides), []);
  assert.deepEqual(await listUserHighlights('uid-1', undefined, overrides), []);
  assert.equal(calls.reads.length, 0);
});

test('an anonymous reader never touches Firestore', async () => {
  const { overrides, calls } = fakeFirestore();
  assert.deepEqual(await listUserHighlights('', 'paper-7', overrides), []);
  assert.equal(calls.reads.length, 0);
});

test('a failed read degrades to no highlights instead of throwing', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { overrides } = fakeFirestore();
  overrides.readDocuments = async () => { throw new Error('offline'); };

  assert.deepEqual(await listUserHighlights('uid-1', 'paper-7', overrides), []);
});

const SPAN = {
  paperId: 'arxiv:2401.00001',
  level: 'university',
  language: 'en',
  sectionId: 'intro',
  paragraphIndex: 1,
  quote: 'small errors pile up',
  paperTitle: 'A paper',
};

test('a full-text highlight keeps the words the page shows', () => {
  const stored = normalizeUserHighlight({ ...SPAN, level: 'full-text', sectionId: 'b12', paragraphIndex: 0, quote: '  errors fell by 5%\n  in {all} runs ' });
  assert.equal(stored?.level, 'full-text');
  assert.equal(stored?.quote, 'errors fell by 5% in {all} runs');
});

test('original text retains a single symbol, cell value or starting character', () => {
  const original = { ...SPAN, level: 'full-text' };
  for (const quote of ['β', '7']) assert.equal(normalizeUserHighlight({ ...original, quote })?.quote, quote);
  const across = normalizeUserHighlight({ ...original, quote: '.', endSectionId: 'b3', endQuote: 'Next paragraph' });
  assert.equal(across?.quote, '.');
  assert.equal(across?.endQuote, 'Next paragraph');
  assert.equal(normalizeUserHighlight({ ...original, quote: '  ' }), null);
  assert.equal(normalizeUserHighlight({ ...SPAN, quote: 'β' }), null);
});

test('a highlight keeps a colour it can be painted in, and yellow stays the unstored default', () => {
  const base = { ...SPAN, level: 'full-text', sectionId: 'b3', paragraphIndex: 0 };
  assert.equal(normalizeUserHighlight({ ...base, color: 'teal' })?.color, 'teal');
  assert.equal(normalizeUserHighlight({ ...base, color: 'yellow' })?.color, undefined);
  assert.equal(normalizeUserHighlight({ ...base, color: 'red' })?.color, undefined);
});

test('a highlight the reader\'s agent made keeps its kind and lands on the reader\'s id for the same passage', () => {
  const base = { ...SPAN, level: 'full-text', sectionId: 'b3', paragraphIndex: 0 };
  const agent = normalizeUserHighlight({ ...base, kind: 'agent', note: 'The main result.' });
  assert.equal(agent?.kind, 'agent');
  assert.equal(agent?.note, 'The main result.');
  assert.equal(normalizeUserHighlight({ ...base, kind: 'agent' })?.kind, 'agent');
  // The same passage the reader highlighted: one document, never a second mark on the same words.
  const reader = normalizeUserHighlight({ ...base, kind: 'user' })!;
  assert.equal(buildHighlightId(agent), buildHighlightId(reader));
  assert.equal(normalizeUserHighlight({ ...base, kind: 'robot' })?.kind, 'user');
});

test('a later occurrence of the same words is kept, and the first stays unstored', () => {
  const base = { ...SPAN, level: 'full-text', sectionId: 'b3', paragraphIndex: 0 };
  assert.equal(normalizeUserHighlight({ ...base, occurrence: 2 })?.occurrence, 2);
  assert.equal(normalizeUserHighlight({ ...base, occurrence: 0 })?.occurrence, undefined);
  assert.equal(normalizeUserHighlight({ ...base, occurrence: -1 })?.occurrence, undefined);
  assert.equal(normalizeUserHighlight({ ...base, quote: '0', occurrence: 101 })?.occurrence, 101);
  assert.equal(normalizeUserHighlight({ ...SPAN, occurrence: 101 })?.occurrence, undefined);
});

test('the same words marked at two places in a block are two highlights', () => {
  const first = normalizeUserHighlight({ ...SPAN, level: 'full-text', sectionId: 'b3', paragraphIndex: 0 })!;
  const second = normalizeUserHighlight({ ...SPAN, level: 'full-text', sectionId: 'b3', paragraphIndex: 0, occurrence: 101 })!;
  assert.notEqual(buildHighlightId(second), buildHighlightId(first));
  assert.equal(buildHighlightId({ ...first, occurrence: 0 }), buildHighlightId(first));
});

test('a passage across paragraphs keeps where it ends', () => {
  const stored = normalizeUserHighlight({ ...SPAN, endParagraphIndex: 3, endQuote: 'by the fifth turn' });
  assert.equal(stored?.endParagraphIndex, 3);
  assert.equal(stored?.endQuote, 'by the fifth turn');

  const backwards = normalizeUserHighlight({ ...SPAN, endParagraphIndex: 1, endQuote: 'by the fifth turn' });
  assert.equal(backwards && 'endParagraphIndex' in backwards, false);
  const noEndQuote = normalizeUserHighlight({ ...SPAN, endParagraphIndex: 3 });
  assert.equal(noEndQuote && 'endParagraphIndex' in noEndQuote, false);
});

test('in the paper\'s own text a passage across blocks keeps the block it ends in, and only there', () => {
  const base = { ...SPAN, level: 'full-text', sectionId: 'b12', paragraphIndex: 0 };
  const stored = normalizeUserHighlight({ ...base, endSectionId: 'b14', endQuote: '  the third\n paragraph ' });
  assert.equal(stored?.endSectionId, 'b14');
  assert.equal(stored?.endQuote, 'the third paragraph');
  assert.equal(stored && 'endParagraphIndex' in stored, false);
  assert.notEqual(buildHighlightId(stored), buildHighlightId(normalizeUserHighlight(base)!), 'a longer passage is another highlight');

  const sameBlock = normalizeUserHighlight({ ...base, endSectionId: 'b12', endQuote: 'the end' });
  assert.equal(sameBlock && 'endSectionId' in sameBlock, false);
  const rewrite = normalizeUserHighlight({ ...SPAN, endSectionId: 'b14', endQuote: 'the end' });
  assert.equal(rewrite && 'endSectionId' in rewrite, false);
});

test('full-text storage accepts two complete endpoints at the limit and refuses either oversized endpoint', () => {
  const start = 'a'.repeat(9_999) + 'x';
  const end = 'b'.repeat(9_999) + 'y';
  const base = { ...SPAN, level: 'full-text', quote: start, endSectionId: 'b14', endQuote: end };
  const stored = normalizeUserHighlight(base);
  assert.equal(stored?.quote, start);
  assert.equal(stored?.endQuote, end);
  assert.equal(normalizeUserHighlight({ ...base, quote: start + '!' }), null);
  assert.equal(normalizeUserHighlight({ ...base, endQuote: end + '!' }), null);
});

// A font command the paragraph keeps (its removal would change a formula) must
// stay in the stored quote: unwrapped on its own, the quote no longer occurs.
test('a selection over a font command the paragraph keeps still marks after it is saved', () => {
  for (const paragraph of [
    'cost $5 and \\textbf{$10} rebate for every buyer',
    'intro \\[ \\textbf{x \\] rest} tail of it',
    'cost $ \\textbf{b $ c} end of the sentence here',
    'a \\textbf{bold} word, cost $5 and \\textbf{$10} rebate for every buyer',
  ]) {
    const normalized = normalizeLatexText(paragraph);
    const start = normalized.indexOf('\\textbf{');
    assert.notEqual(start, -1, paragraph);
    const anchor = buildRangeAnchor(paragraph, start, normalized.length);
    const stored = normalizeUserHighlight({ ...SPAN, quote: anchor?.quote });
    assert.equal(stored?.quote, anchor?.quote, paragraph);
    for (const highlight of [
      { quote: anchor?.quote, pending: true },
      { quote: stored?.quote, source: 'user' },
      { quote: stored?.quote, source: 'user', occurrence: 0 },
    ]) {
      const ranges = resolveHighlightRanges(paragraph, [highlight]);
      assert.deepEqual(ranges.map(range => [range.start, range.end]), [[start, normalized.length]], paragraph);
    }
  }
  // The same passage as a quote saved before this change.
  const ranges = resolveHighlightRanges('cost $5 and \\textbf{$10} rebate for every buyer', [{ quote: '\\textbf{$10} rebate for every', source: 'user' }]);
  assert.equal(ranges.length, 1);
});

// Unwrapping a font command with a space inside its braces next to a space
// outside left two in the paragraph, and the stored quote, which collapses
// them, then matched nothing: the keyboard marks the whole paragraph.
test('a whole paragraph with a spaced font command still marks after it is saved', () => {
  for (const paragraph of [
    '\\textbf{Keywords:} \\emph{ deep learning}, robotics and control',
    'We compare the \\textit{in vivo } and in vitro results here',
    'an empty \\emph{} wrapper between spaces in a sentence',
    'a \\textbf{ \\emph{ nested } } word inside a sentence',
  ]) {
    const normalized = normalizeLatexText(paragraph);
    const anchor = buildRangeAnchor(paragraph, 0, normalized.length);
    const stored = normalizeUserHighlight({ ...SPAN, quote: anchor?.quote });
    for (const highlight of [
      { quote: anchor?.quote, pending: true },
      { quote: stored?.quote, source: 'user' },
      { quote: stored?.quote, source: 'user', occurrence: 0 },
    ]) {
      const ranges = resolveHighlightRanges(paragraph, [highlight]);
      assert.deepEqual(ranges.map(range => [range.start, range.end]), [[0, normalized.length]], paragraph);
    }
  }
});

// Font commands that paint nothing sit beside the words a reader sees. A quote
// that took them along passed the characters a quote is stored at, and the
// cut left only them: the highlight was saved and never painted.
test('a selection beside font commands that paint nothing still marks after it is saved', () => {
  const empty = '\\emph{}'.repeat(Math.ceil(MAX_QUOTE_LENGTH / 7) + 1);
  for (const [paragraph, words] of [
    [`prefix ${empty} \\textbf{selected words} suffix`, 'selected words'],
    [`prefix \\textbf{${empty} selected words} suffix`, 'selected words'],
    [`prefix \\textbf{${empty}selected words${empty}} suffix`, 'selected words'],
    [`prefix \\textbf{selected words} ${empty} suffix`, 'selected words'],
    // The keyboard marks a whole paragraph.
    [`${empty} selected words and more`, 'selected words and more'],
    [`selected words and more ${empty}`, 'selected words and more'],
  ]) {
    const start = normalizeLatexText(paragraph).indexOf(words);
    const anchor = buildRangeAnchor(paragraph, start, start + words.length);
    const stored = normalizeUserHighlight({ ...SPAN, quote: anchor?.quote });
    assert.equal(stored?.quote, anchor?.quote, paragraph);
    assert.deepEqual(
      resolveHighlightRanges(paragraph, [{ quote: stored?.quote, source: 'user' }]).map(range => [range.start, range.end]),
      [[start, start + words.length]],
      paragraph,
    );
  }
});

// The id is a fingerprint of the quote, so selecting again a passage saved on
// main must store the quote main stored, or it writes a second document.
test('selecting again a passage saved with a font command keeps its id', () => {
  const paragraph = 'a \\textbf{HERMES} harness for agents';
  const saved = normalizeUserHighlight({ ...SPAN, quote: '\\textbf{HERMES} harness' });
  const start = normalizeLatexText(paragraph).indexOf('HERMES');
  const again = normalizeUserHighlight({ ...SPAN, quote: buildRangeAnchor(paragraph, start, start + 'HERMES harness'.length)?.quote });
  assert.equal(buildHighlightId(again!), buildHighlightId(saved!));
});

test('a passage inside one paragraph keeps the id it always had', () => {
  assert.equal(buildHighlightId(SPAN), buildHighlightId({ ...SPAN, endParagraphIndex: undefined }));
  assert.notEqual(buildHighlightId(SPAN), buildHighlightId({ ...SPAN, endParagraphIndex: 3, endQuote: 'by the fifth turn' }));
});

test('a passage across paragraphs marks the end of the first, every middle one whole, and the start of the last', () => {
  const texts: Record<number, string> = { 2: 'The middle paragraph, whole.' };
  const passage = { ...SPAN, endParagraphIndex: 3, endQuote: 'by the fifth turn' };
  assert.deepEqual(passageSegments(passage, (_, index) => texts[index] ?? null), [
    { paragraphIndex: 1, quote: 'small errors pile up' },
    { paragraphIndex: 2, quote: 'The middle paragraph, whole.' },
    { paragraphIndex: 3, quote: 'by the fifth turn' },
  ]);

  const index = indexHighlightsByParagraph([{ ...passage, id: 'h1', kind: 'user' }], { paragraphText: (_, i) => texts[i] ?? null });
  assert.deepEqual([...index.keys()], ['intro:1', 'intro:2', 'intro:3']);
  assert.equal(index.get('intro:3')?.[0].id, 'h1');
});

test('a reader mark keeps the pen it was saved with, yellow when it names none; the model\'s has none', () => {
  const index = indexHighlightsByParagraph([
    { ...SPAN, id: 'teal', kind: 'user', color: 'teal' },
    { ...SPAN, id: 'plain', kind: 'user' },
    { ...SPAN, id: 'answer', kind: 'ai', color: 'rose' },
  ]);
  assert.deepEqual(index.get('intro:1')?.map(entry => [entry.id, entry.color]), [['teal', 'teal'], ['plain', 'yellow'], ['answer', undefined]]);
});

test('the Mac summary paints every paragraph of an agent highlight as AI without replacing the saved pen', t => {
  const highlight = { ...SPAN, id: 'agent', kind: 'agent' as const, color: 'sky' as const, endParagraphIndex: 2, endQuote: 'by the fifth turn' };
  const webIndex = indexHighlightsByParagraph([highlight]);
  assert.deepEqual([...webIndex.values()].flat().map(mark => mark.source), ['user', 'user']);
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const index = indexHighlightsByParagraph([highlight, { ...SPAN, id: 'manual', kind: 'user' }]);
  assert.deepEqual([...index.values()].flat().map(mark => [mark.id, mark.source, mark.color]), [
    ['agent', 'ai', 'sky'], ['manual', 'user', 'yellow'], ['agent', 'ai', 'sky'],
  ]);
});

test('the card and the notes show where a passage ends', () => {
  assert.equal(passageQuote({ quote: 'small errors pile up' }), 'small errors pile up');
  assert.equal(passageQuote({ quote: 'small errors pile up', endQuote: 'by the fifth turn' }), 'small errors pile up … by the fifth turn');
});

/** What the margin prints for a stored passage: `passageQuote`, painted as the card paints prose. */
function marginText(passage: Parameters<typeof passageQuote>[0]) {
  const html = renderToStaticMarkup(createElement(ScientificText, null, passageQuote(passage)));
  return html.replace(/^<span class="scientific-text">/, '').replace(/<\/span>$/, '');
}

// The quote is the slice of the saved text a selection covers, so a selection
// that starts or ends inside a font command is stored with the brace or the
// command it cut. The card paints neither; the notes print the words the
// card paints, and what is stored stays as it is.
test('the notes print the words a selection cut across a font command paints', () => {
  const paragraph = 'We call it a \\textbf{HERMES}, a harness for \\emph{nested \\textbf{agents}} and more, at 12% cost.';
  const painted = normalizeLatexText(paragraph);
  const cases: [string, string][] = [
    ['RMES, a harness', 'RMES}, a harness'],
    ['a harness for neste', 'a harness for \\emph{neste'],
    ['RMES, a harness for neste', 'RMES}, a harness for \\emph{neste'],
    ['S, a harness for nested agents and more, a', 'S}, a harness for \\emph{nested \\textbf{agents}} and more, a'],
    ['ested agents and more, at 12\\% cost.', 'ested \\textbf{agents}} and more, at 12\\% cost.'],
    ['nested agen', 'nested \\textbf{agen'],
    ['HERMES, a harness', '\\textbf{HERMES}, a harness'],
  ];
  for (const [words, quote] of cases) {
    const start = painted.indexOf(words);
    assert.notEqual(start, -1, words);
    const stored = normalizeUserHighlight({ ...SPAN, quote: buildRangeAnchor(paragraph, start, start + words.length)?.quote });
    assert.ok(stored, words);
    assert.equal(stored.quote, quote);
    assert.deepEqual(
      resolveHighlightRanges(paragraph, [{ quote: stored.quote, source: 'user' }]).map(range => [range.start, range.end]),
      [[start, start + words.length]],
      words,
    );
    assert.equal(passageQuote(stored), words);
    assert.equal(marginText(stored), displayProse(words));
  }
});

test('every font command a selection cuts across is gone from the margin, whichever way it cuts', () => {
  for (const command of ['textbf', 'textit', 'textsl', 'textsc', 'textrm', 'textsf', 'textup', 'texttt', 'emph']) {
    const paragraph = `We use the \\${command}{agent harness} for tasks.`;
    const painted = normalizeLatexText(paragraph);
    for (const [words, quote] of [
      ['harness for tasks.', 'harness} for tasks.'],
      ['We use the agent', `We use the \\${command}{agent`],
      ['use the agent harness for', `use the \\${command}{agent harness} for`],
    ]) {
      const start = painted.indexOf(words);
      const stored = normalizeUserHighlight({ ...SPAN, quote: buildRangeAnchor(paragraph, start, start + words.length)?.quote });
      assert.ok(stored, words);
      assert.equal(stored.quote, quote);
      assert.equal(passageQuote(stored), words, command);
    }
  }
});

test('a passage across paragraphs prints each end as painted', () => {
  const first = 'We use the \\textbf{agent harness} for tasks';
  const last = 'We then \\emph{test the agents} again';
  const start = buildRangeAnchor(first, normalizeLatexText(first).indexOf('harness'), normalizeLatexText(first).length);
  const end = buildRangeAnchor(last, 0, normalizeLatexText(last).indexOf('agents') - 1);
  assert.equal(start?.quote, 'harness} for tasks');
  assert.equal(end?.quote, 'We then \\emph{test the');
  const stored = normalizeUserHighlight({ ...SPAN, quote: start?.quote, endParagraphIndex: 3, endQuote: end?.quote });
  assert.ok(stored);
  assert.equal(passageQuote(stored), 'harness for tasks … We then test the');
  assert.equal(marginText(stored), 'harness for tasks … We then test the');
});

// A quote is stored at MAX_QUOTE_LENGTH characters, which can end inside a font
// command: after its opener, or inside its name.
test('a passage stored at the quote limit prints the words painted before the cut', () => {
  for (let cut = 1; cut <= 13; cut += 1) {
    const filler = `${'x'.repeat(MAX_QUOTE_LENGTH - 1 - cut)} `;
    const paragraph = `${filler}\\textbf{beta} and the rest of the sentence goes on`;
    const stored = normalizeUserHighlight({ ...SPAN, quote: buildRangeAnchor(paragraph, 0, normalizeLatexText(paragraph).length)?.quote });
    assert.ok(stored, String(cut));
    assert.equal(stored.quote.length, MAX_QUOTE_LENGTH);
    assert.equal(passageQuote(stored), cut > 8 ? `${filler}${'beta'.slice(0, cut - 8)}` : filler.trim(), String(cut));
  }
});

test('braces that belong to the text stay in the margin', () => {
  for (const [quote, words] of [
    ['the set {a, b} has two members', 'the set {a, b} has two members'],
    ['the braces \\{ and \\} are text', 'the braces \\{ and \\} are text'],
    ['a line break \\\\ and \\textit{ \\emph{done} } here', 'a line break \\\\ and done here'],
    ['an open brace { stays too', 'an open brace { stays too'],
  ]) {
    assert.equal(passageQuote({ quote }), words, quote);
  }
});

test('undoing the agent\'s highlight deletes it only while the server still has it as the agent\'s', async () => {
  const run = async (stored: { kind: string } | null, restore?: Record<string, unknown>) => {
    const deleted: unknown[] = [];
    const written: Array<Record<string, unknown>> = [];
    const { overrides } = fakeFirestore();
    const reference = { tag: 'highlight' };
    const transaction = {
      get: async () => ({ exists: () => stored !== null, data: () => stored }),
      delete: (target: unknown) => { deleted.push(target); },
      set: (_target: unknown, data: Record<string, unknown>) => { written.push(data); },
    };
    const outcome = await removeAgentHighlight('uid-1', 'h1a2b3c4d1f', 'paper-7', {
      restore,
      overrides: {
        ...overrides,
        reference: (() => reference) as unknown as typeof import('firebase/firestore').doc,
        transact: (async (_database: unknown, update: (value: typeof transaction) => Promise<unknown>) => update(transaction)) as unknown as typeof import('firebase/firestore').runTransaction,
      },
    });
    return { outcome, deleted: deleted.length, written: written.map(data => [data.kind, data.note]) };
  };
  assert.deepEqual(await run({ kind: 'agent' }), { outcome: 'removed', deleted: 1, written: [] });
  // The reader gave the passage a note of their own elsewhere: it is theirs now.
  assert.deepEqual(await run({ kind: 'user' }), { outcome: 'kept', deleted: 0, written: [] });
  // Already gone: nothing to delete, and nothing left to undo.
  assert.deepEqual(await run(null), { outcome: 'removed', deleted: 0, written: [] });
  // A note taken back puts the agent's highlight back as it was, without the note.
  const earlier = { paperId: 'paper-7', level: 'full-text', language: 'en', sectionId: 'b3', paragraphIndex: 0, quote: 'accuracy rose to 91.4%', kind: 'agent', paperTitle: 'A paper' };
  assert.deepEqual(await run({ kind: 'agent' }, earlier), { outcome: 'removed', deleted: 0, written: [['agent', undefined]] });
  assert.deepEqual(await run({ kind: 'user' }, earlier), { outcome: 'kept', deleted: 0, written: [] });
});

const undoRow = (id: string, fields: Partial<UserHighlight> = {}): UserHighlight => ({
  id, paperId: 'paper-7', paperTitle: 'A paper', level: 'full-text', language: 'en', sectionId: 'b3', paragraphIndex: 0,
  quote: 'Accuracy rose to 91.4%.', kind: 'user', createdAt: new Timestamp(10, 123), ...fields,
});
const confirmedRows = (annotations: UserHighlight[], fields: Partial<SavedReaderAnnotations> = {}): SavedReaderAnnotations => ({
  uid: 'uid-1', paperId: 'paper-7', status: 'ready', annotations, ...fields,
});

/** A transaction stages its writes; only a successful final attempt commits them. */
function undoFirestore(rows: UserHighlight[], { retryWith, fail = false, changeAccount = false, commitAfter }: {
  retryWith?: UserHighlight[]; fail?: boolean; changeAccount?: boolean; commitAfter?: Promise<void>;
} = {}) {
  const { overrides, calls } = fakeFirestore();
  const authentication = { currentUser: { uid: 'uid-1' } as User | null };
  let documents = new Map(rows.map(({ id, ...fields }) => [id, fields]));
  const events: string[] = [];
  const committed: { id: string; fields: Record<string, unknown> | null }[] = [];
  const reference = (collection: MockCollection, id: string) => {
    assert.deepEqual(collection.segments, ['users', 'uid-1', 'highlights']);
    return { id };
  };
  const transact = async (_database: unknown, update: (transaction: {
    get: (target: { id: string }) => Promise<{ exists: () => boolean; data: () => Record<string, unknown> | undefined }>;
    set: (target: { id: string }, fields: Record<string, unknown>) => void;
    delete: (target: { id: string }) => void;
  }) => Promise<unknown>) => {
    const attempt = async (commit: boolean) => {
      const staged: typeof committed = [];
      const result = await update({
        get: async ({ id }) => {
          events.push(`read:${id}`);
          assert.equal(staged.length, 0, 'every row is read before the first write');
          if (changeAccount) authentication.currentUser = { uid: 'uid-2' } as User;
          return { exists: () => documents.has(id), data: () => documents.get(id) };
        },
        set: ({ id }, fields) => { events.push(`set:${id}`); staged.push({ id, fields }); },
        delete: ({ id }) => { events.push(`delete:${id}`); staged.push({ id, fields: null }); },
      });
      if (commitAfter) await commitAfter;
      if (fail) throw Object.assign(new Error('The saved annotation could not be restored.'), { code: 'permission-denied' });
      if (commit) committed.push(...staged);
      return result;
    };
    if (retryWith) {
      await attempt(false);
      documents = new Map(retryWith.map(({ id, ...fields }) => [id, fields]));
    }
    return attempt(true);
  };
  return {
    committed, events, calls, authentication,
    overrides: {
      ...overrides, authentication,
      reference: reference as unknown as typeof import('firebase/firestore').doc,
      transact: transact as unknown as typeof import('firebase/firestore').runTransaction,
    },
  };
}

test('a later answer on the same passage waits for confirmation while other passages stay writable', async () => {
  const first = undoRow('pending', { kind: 'ai', note: 'First explanation.' });
  first.id = buildHighlightId(first);
  let release!: () => void;
  const waiting = undoFirestore([], { commitAfter: new Promise<void>(resolve => { release = resolve; }) });
  const saving = saveAnswerHighlight('uid-1', first, null, waiting.overrides);
  const later = undoFirestore([first]);
  const adding = saveAnswerHighlight('uid-1', { ...first, note: 'Another explanation.' }, null, later.overrides);
  const other = undoFirestore([]);
  await saveAnswerHighlight('uid-1', { ...first, sectionId: 'b6' }, null, other.overrides);
  const during = [waiting.committed.length, later.events.length, other.committed.length];
  release();
  await saving;
  assert.deepEqual(during, [0, 0, 1]);
  assert.equal(await adding, 'changed');
  assert.deepEqual(later.committed, []);
});

test('replacing a passage answer checks the original note on every transaction attempt', async () => {
  const answer = undoRow('pending', { kind: 'ai', note: 'First explanation.' });
  answer.id = buildHighlightId(answer);
  const update = { ...answer, note: 'New explanation.' };
  for (const later of [
    [{ ...answer, note: 'Edited elsewhere.' }],
    [{ ...answer, createdAt: new Timestamp(12, 0) }],
    [],
  ]) {
    const api = undoFirestore([answer], { retryWith: later });
    assert.equal(await saveAnswerHighlight('uid-1', update, answer, api.overrides), 'changed');
    assert.deepEqual(api.committed, []);
  }
  const changedAccount = undoFirestore([answer], { changeAccount: true });
  assert.equal(await saveAnswerHighlight('uid-1', update, answer, changedAccount.overrides), null);
  assert.deepEqual(changedAccount.committed, []);
});

test('adding a passage answer cannot overwrite a note created during a transaction retry', async () => {
  const answer = undoRow('pending', { kind: 'ai', note: 'An explanation.' });
  answer.id = buildHighlightId(answer);
  const api = undoFirestore([], { retryWith: [{ ...answer, note: 'Added elsewhere.' }] });
  assert.equal(await saveAnswerHighlight('uid-1', answer, null, api.overrides), 'changed');
  assert.deepEqual(api.committed, []);
});

test('a save that Firestore runs again finds the row it wrote, and is not taken for a conflict', async () => {
  const answer = undoRow('pending', { kind: 'ai', note: 'An explanation.' });
  answer.id = buildHighlightId(answer);
  const landed = { ...answer, createdAt: new Timestamp(12, 0) };
  const added = undoFirestore([], { retryWith: [landed] });
  const saved = await saveAnswerHighlight('uid-1', answer, null, added.overrides);
  assert.ok(saved && saved !== 'changed');
  assert.deepEqual([saved.id, saved.note], [answer.id, 'An explanation.']);
  assert.deepEqual(added.committed, [], 'the row is not written twice');
  const replaced = undoFirestore([answer], { retryWith: [{ ...landed, note: 'New explanation.' }] });
  assert.notEqual(await saveAnswerHighlight('uid-1', { ...answer, note: 'New explanation.' }, answer, replaced.overrides), 'changed');
  assert.deepEqual(replaced.committed, []);
  // The same words already there before anything was sent are someone else's save.
  assert.equal(await saveAnswerHighlight('uid-1', answer, null, undoFirestore([landed]).overrides), 'changed');
});

test('annotation receipts contain exact created, edited and deleted rows from confirmed snapshots', () => {
  const earlier = undoRow('edited', { note: 'Earlier note.', color: 'teal' });
  const later = { ...earlier, note: 'Edited note.', createdAt: new Timestamp(11, 0) };
  const removed = undoRow('deleted', { kind: 'agent', endSectionId: 'b4', endQuote: 'The final words.' });
  const created = undoRow('created', { color: 'rose' });
  const unchanged = undoRow('unchanged');
  const receipt = readerAnnotationChanges(confirmedRows([earlier, removed, unchanged]), confirmedRows([created, later, { ...unchanged, createdAt: new Timestamp(10, 123) }]));
  assert.deepEqual(receipt, { uid: 'uid-1', paperId: 'paper-7', changes: [
    { id: 'edited', before: earlier, after: later },
    { id: 'deleted', before: removed, after: null },
    { id: 'created', before: null, after: created },
  ] });
  assert.notEqual(receipt?.changes[0].before, earlier, 'a receipt does not reuse mutable UI rows');
  assert.equal(readerAnnotationChanges(confirmedRows([unchanged]), confirmedRows([{ ...unchanged, createdAt: new Timestamp(10, 123) }])), null);
});

test('baseline, partial, unavailable and differently scoped lists cannot create undo receipts', () => {
  const ready = confirmedRows([undoRow('h1')]);
  assert.equal(readerAnnotationChanges(null, ready), null);
  assert.equal(readerAnnotationChanges(ready, null), null);
  for (const other of [
    confirmedRows([], { status: 'checking' }), confirmedRows([], { status: 'cached' }), confirmedRows([], { status: 'unavailable' }),
    confirmedRows([], { uid: 'uid-2' }), confirmedRows([], { paperId: 'other-paper' }),
    confirmedRows([undoRow('h1', { paperId: 'other-paper' })]), confirmedRows([undoRow('h1'), undoRow('h1')]),
    confirmedRows(Array.from({ length: 200 }, (_, index) => undoRow(`capped-${index}`))),
  ]) {
    assert.equal(readerAnnotationChanges(ready, other), null);
    assert.equal(readerAnnotationChanges(other, ready), null);
  }
});

test('annotation undo restores edits and deletions and removes creations in one transaction', async () => {
  const earlier = undoRow('edited', { note: 'Earlier note.', color: 'teal' });
  const later = { ...earlier, note: 'Edited note.', color: 'violet' as const, createdAt: new Timestamp(11, 0) };
  const removed = undoRow('deleted', { kind: 'agent', endSectionId: 'b4', endQuote: 'The final words.' });
  const created = undoRow('created', { kind: 'agent' });
  const receipt = readerAnnotationChanges(confirmedRows([earlier, removed]), confirmedRows([later, created]));
  assert.ok(receipt);
  const api = undoFirestore([later, created]);
  assert.equal(await restoreUserHighlightChanges(receipt, api.overrides), 'restored');
  const storedFields = { paperId: 'paper-7', paperTitle: 'A paper', level: 'full-text', language: 'en', sectionId: 'b3', paragraphIndex: 0, quote: 'Accuracy rose to 91.4%.', createdAt: serverTimestamp() };
  assert.deepEqual(api.committed, [
    { id: 'edited', fields: { ...storedFields, kind: 'user', note: 'Earlier note.', color: 'teal' } },
    { id: 'deleted', fields: { ...storedFields, kind: 'agent', endSectionId: 'b4', endQuote: 'The final words.' } },
    { id: 'created', fields: null },
  ]);
  assert.deepEqual(api.events.slice(0, 3), ['read:edited', 'read:deleted', 'read:created']);
});

test('a later field, server stamp, removal or recreation prevents the entire annotation undo', async () => {
  const first = undoRow('first', { kind: 'agent', note: 'Original agent note.' });
  const second = undoRow('second');
  const receipt: UserHighlightChanges = { uid: 'uid-1', paperId: 'paper-7', changes: [
    { id: first.id, before: null, after: first }, { id: second.id, before: null, after: second },
  ] };
  for (const firstNow of [
    { ...first, note: 'Changed on another device.' }, { ...first, color: 'rose' as const }, { ...first, kind: 'user' as const },
    { ...first, paperTitle: 'Corrected title' }, { ...first, createdAt: new Timestamp(10, 124) }, Object.assign({}, first, { extra: 'A later field.' }), null,
  ]) {
    const api = undoFirestore([...(firstNow ? [firstNow] : []), second]);
    assert.equal(await restoreUserHighlightChanges(receipt, api.overrides), 'changed');
    assert.deepEqual(api.committed, []);
    assert.equal(api.events.some(event => !event.startsWith('read:')), false, 'a conflict never stages another row’s restoration');
  }
  const deleted: UserHighlightChanges = { ...receipt, changes: [{ id: first.id, before: first, after: null }] };
  const recreated = undoFirestore([first]);
  assert.equal(await restoreUserHighlightChanges(deleted, recreated.overrides), 'changed');
  assert.deepEqual(recreated.committed, []);
});

test('a transaction retry compares the newer server rows again before committing', async () => {
  const row = undoRow('h1');
  const receipt: UserHighlightChanges = { uid: 'uid-1', paperId: 'paper-7', changes: [{ id: row.id, before: null, after: row }] };
  const api = undoFirestore([row], { retryWith: [{ ...row, note: 'A later personal edit.' }] });
  assert.equal(await restoreUserHighlightChanges(receipt, api.overrides), 'changed');
  assert.deepEqual(api.committed, []);
  assert.equal(api.events.filter(event => event.startsWith('read:')).length, 2);
});

test('annotation undo refuses cross-account, cross-paper, malformed and stale-account receipts', async () => {
  const row = undoRow('h1');
  const receipt: UserHighlightChanges = { uid: 'uid-1', paperId: 'paper-7', changes: [{ id: row.id, before: null, after: row }] };
  for (const invalid of [
    { ...receipt, uid: 'uid-2' }, { ...receipt, paperId: 'other-paper' },
    { ...receipt, changes: [] }, { ...receipt, changes: [...receipt.changes, ...receipt.changes] },
    { ...receipt, changes: [{ id: '../other', before: null, after: { ...row, id: '../other' } }] },
    { ...receipt, changes: [{ id: row.id, before: { ...row, paperId: 'other-paper' }, after: row }] },
    { ...receipt, changes: [{ id: row.id, before: null, after: { ...row, id: 'other-row' } }] },
    { ...receipt, changes: Array.from({ length: 401 }, (_, index) => ({ id: `row-${index}`, before: null, after: undoRow(`row-${index}`) })) },
  ]) {
    const api = undoFirestore([row]);
    assert.equal(await restoreUserHighlightChanges(invalid, api.overrides), 'failed');
    assert.deepEqual(api.events, []);
    assert.deepEqual(api.committed, []);
  }
  const signedOut = undoFirestore([row]);
  signedOut.authentication.currentUser = null;
  assert.equal(await restoreUserHighlightChanges(receipt, signedOut.overrides), 'failed');
  const changedAccount = undoFirestore([row], { changeAccount: true });
  assert.equal(await restoreUserHighlightChanges(receipt, changedAccount.overrides), 'failed');
  assert.deepEqual(changedAccount.committed, []);
});

test('a refused canonical restoration returns failure without claiming any rows were restored', async t => {
  t.mock.method(console, 'warn', () => {});
  const before = undoRow('h1', { kind: 'agent', note: 'Agent note.' });
  const after = { ...before, kind: 'user' as const, note: 'Personal note.', createdAt: new Timestamp(11, 0) };
  const receipt: UserHighlightChanges = { uid: 'uid-1', paperId: 'paper-7', changes: [{ id: before.id, before, after }] };
  const api = undoFirestore([after], { fail: true });
  assert.equal(await restoreUserHighlightChanges(receipt, api.overrides), 'failed');
  assert.deepEqual(api.committed, []);
});


test('recovered captions with long source identifiers retain their saved passage names', () => {
  const sourceId = `S1.F1.${'long-author-figure-id-'.repeat(5)}`;
  const doc = parseArxivHtml(`<article class="ltx_document"><figure class="ltx_figure" id="${sourceId}"><object type="image/svg+xml" data="diagram.svg"></object><figcaption>A figure caption.</figcaption></figure></article>`,
    'https://arxiv.org/html/2604.00965v1', source => parseHTML(source).document);
  assert.ok(doc);
  assert.equal(doc.body[0].t === 'figure' && doc.body[0].id, sourceId);
  const sectionId = bodyPassage(doc, 0);
  assert.equal(sectionId, 'f0');
  const stored = normalizeUserHighlight({ paperId: '2604.00965', level: 'full-text', sectionId, paragraphIndex: 0, quote: 'A figure caption.' });
  assert.equal(stored?.sectionId, sectionId);
});

type WatchedSnapshot = { metadata: { fromCache: boolean; hasPendingWrites: boolean }; docs: { id: string; data: () => unknown }[] };

const snapshotOf = (fromCache: boolean, ids: string[]): WatchedSnapshot => ({
  metadata: { fromCache, hasPendingWrites: false },
  docs: ids.map(id => ({ id, data: () => ({ paperId: 'paper-7', level: 'full-text', quote: `${id} quote` }) })),
});

/** Lets the watcher's promise callbacks run; the mocked clock only moves timers. */
const flush = () => new Promise<void>(resolve => { setImmediate(resolve); });

/**
 * Firestore listeners and server reads the test answers, from the cache or from the server, with a
 * mocked clock, a network the test can take away and a stream recovery that counts its kicks.
 */
function highlightWatch(t: test.TestContext, { offline = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const network = { onLine: !offline };
  Object.defineProperty(globalThis, 'navigator', { value: network, configurable: true });
  t.after(() => {
    if (navigator) Object.defineProperty(globalThis, 'navigator', navigator);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  const kicks: number[] = [];
  t.after(registerStallRecovery(attempt => { kicks.push(attempt); }));
  const { overrides } = fakeFirestore();
  const authentication: { currentUser: User | null } = { currentUser: { uid: 'uid-1' } as User };
  const listeners: { deliver: (snapshot: WatchedSnapshot) => void; fail: (error: FirestoreError) => void; stopped: boolean }[] = [];
  const reads: { answer: (fromCache: boolean, ids: string[]) => void; fail: (error: unknown) => void }[] = [];
  const received: string[][][] = [];
  const stop = watchDesktopHighlights('uid-1', 'paper-7', (rows, status, problem) => {
    const why = problem ? [problem.kind === 'error' ? `error:${problem.code}` : problem.kind] : [];
    received.push([rows.map(row => row.id), [status, ...why]]);
  }, {
    ...overrides,
    authentication,
    watch: (_target, _options, next, error) => {
      const listener = { deliver: next as (snapshot: WatchedSnapshot) => void, fail: error, stopped: false };
      listeners.push(listener);
      return () => { listener.stopped = true; };
    },
    readDocuments: <T, D extends DocumentData>() => new Promise<QuerySnapshot<T, D>>((resolve, reject) => {
      reads.push({ answer: (fromCache, ids) => resolve(snapshotOf(fromCache, ids) as QuerySnapshot<T, D>), fail: reject });
    }),
  });
  const listener = () => listeners.at(-1)!;
  return {
    received,
    kicks,
    reads,
    listeners,
    stop: () => { stop(); return listeners.every(entry => entry.stopped); },
    fromCache: (...ids: string[]) => listener().deliver(snapshotOf(true, ids)),
    fromServer: (...ids: string[]) => listener().deliver(snapshotOf(false, ids)),
    fail: (code: FirestoreError['code']) => listener().fail({ name: 'FirebaseError', code, message: 'The listener ended.' }),
    wait: (ms: number) => t.mock.timers.tick(ms),
    setOnline: (online: boolean) => { network.onLine = online; },
    signOut: () => { authentication.currentUser = null; },
  };
}

const waiting = (ids: string[], status: string) => [ids, [status]];

test('past the read deadline the cached highlights stay a wait while the stream is rebuilt and the server is read again', async t => {
  const watch = highlightWatch(t);
  watch.fromCache('h1');
  watch.wait(DEFAULT_READ_TIMEOUT_MS - 1);
  assert.equal(watch.reads.length, 0);
  watch.wait(1);
  assert.deepEqual(watch.received, [waiting([], 'checking'), waiting(['h1'], 'cached')], 'a slow account is still a wait');
  assert.equal(watch.kicks.length, 1, 'the stream is rebuilt at the deadline');
  assert.equal(watch.reads.length, 1, 'the same query is asked of the server');
  watch.reads[0].answer(true, ['h1']);
  await flush();
  assert.equal(watch.received.length, 2, 'a cache answer confirms nothing');
  watch.wait(DEFAULT_RETRY_DELAY_MS);
  assert.equal(watch.reads.length, 2, 'it is asked again after a pause');
  watch.reads[1].answer(false, ['h1', 'h2']);
  await flush();
  assert.deepEqual(watch.received.at(-1), waiting(['h1', 'h2'], 'ready'));
  watch.fromCache('h1', 'h2');
  watch.fromServer('h1', 'h2', 'h3');
  assert.deepEqual(watch.received.at(-1), waiting(['h1', 'h2', 'h3'], 'ready'), 'the listener still follows the account');
  assert.equal(watch.stop(), true);
});

test('when the retries are spent the highlights are unavailable for want of an answer, and a late answer still makes them ready', async t => {
  const watch = highlightWatch(t);
  watch.fromCache('h1');
  watch.wait(DEFAULT_READ_TIMEOUT_MS);
  watch.wait(DEFAULT_READ_TIMEOUT_MS);
  await flush();
  assert.deepEqual(watch.received.at(-1), waiting(['h1'], 'cached'), 'the second attempt is still a wait');
  watch.wait(DEFAULT_READ_TIMEOUT_MS);
  await flush();
  assert.deepEqual(watch.received.at(-1), [['h1'], ['unavailable', 'no-answer']]);
  watch.fromCache('h1');
  assert.deepEqual(watch.received.at(-1), [['h1'], ['unavailable', 'no-answer']], 'the cache does not turn it back into a wait');
  watch.reads[0].answer(false, ['h1', 'h4']);
  await flush();
  assert.deepEqual(watch.received.at(-1), waiting(['h1', 'h4'], 'ready'));
  watch.stop();
});

test('a listener that ends in an error is waited on, replaced once the server answers, and not replaced twice without an answer', async t => {
  const watch = highlightWatch(t);
  watch.fromServer('h1');
  watch.fail('unavailable');
  assert.deepEqual(watch.received.at(-1), waiting(['h1'], 'cached'), 'the confirmed rows wait to be checked again');
  assert.equal(watch.reads.length, 1);
  assert.equal(watch.listeners.length, 1);
  watch.reads[0].answer(false, ['h1', 'h2']);
  await flush();
  assert.deepEqual(watch.received.at(-1), waiting(['h1', 'h2'], 'ready'));
  assert.equal(watch.listeners.length, 2, 'a new listener follows the account');
  const delivered = watch.received.length;
  watch.fromCache('h1');
  watch.wait(DEFAULT_READ_TIMEOUT_MS);
  assert.equal(watch.received.length, delivered, 'the new listener\'s cache does not unconfirm the set');
  assert.equal(watch.reads.length, 1);
  watch.fromServer('h3');
  assert.deepEqual(watch.received.at(-1), waiting(['h3'], 'ready'));
  watch.fail('unavailable');
  watch.reads[1].answer(false, ['h3']);
  await flush();
  assert.equal(watch.listeners.length, 3, 'a replacement that answered is replaced again');
  watch.fail('unavailable');
  assert.deepEqual(watch.received.at(-1), [['h3'], ['unavailable', 'error:unavailable']], 'one that failed before answering is not');
  assert.equal(watch.listeners.length, 3);
  watch.stop();
});

test('a server that never answers gets one stream rebuild, however long it stays silent', async t => {
  const watch = highlightWatch(t);
  watch.fromCache('h1');
  for (let second = 0; second < 600; second += 1) {
    watch.wait(1000);
    await flush();
  }
  assert.equal(watch.kicks.length, 1);
  assert.deepEqual(watch.received.at(-1), [['h1'], ['unavailable', 'no-answer']]);
  assert.ok(watch.reads.length > 2, 'plain reads still ask behind the backoff');
  watch.reads.at(-1)!.answer(false, ['h1']);
  await flush();
  assert.deepEqual(watch.received.at(-1), waiting(['h1'], 'ready'), 'and their late answer is ready');
  watch.stop();
});

test('back online, an offline verdict waits on the server again and gives its own reason when the server stays silent', async t => {
  const watch = highlightWatch(t, { offline: true });
  assert.deepEqual(watch.received.at(-1), [[], ['unavailable', 'offline']]);
  watch.setOnline(true);
  watch.fromCache('h1');
  assert.deepEqual(watch.received.at(-1), waiting(['h1'], 'cached'));
  watch.wait(DEFAULT_READ_TIMEOUT_MS);
  await flush();
  watch.wait(DEFAULT_READ_TIMEOUT_MS);
  await flush();
  assert.deepEqual(watch.received.at(-1), [['h1'], ['unavailable', 'no-answer']]);
  watch.stop();
});

test('a watch for an account that is not the one signed in says so, and asks nothing', () => {
  const received: unknown[] = [];
  let watched = false;
  const stop = watchDesktopHighlights('uid-2', 'paper-7', (rows, status, problem) => { received.push([rows, status, problem]); }, {
    authentication: { currentUser: { uid: 'uid-1' } as User },
    watch: () => { watched = true; return () => {}; },
  });
  stop();
  assert.deepEqual(received, [[[], 'unavailable', { kind: 'signed-out' }]]);
  assert.equal(watched, false);
});

test('a listener the account refuses is unavailable at once with its code, and nothing is asked again', async t => {
  const watch = highlightWatch(t);
  watch.fromCache('h1');
  watch.fail('permission-denied');
  assert.deepEqual(watch.received.at(-1), [[], ['unavailable', 'error:permission-denied']]);
  watch.wait(DEFAULT_READ_TIMEOUT_MS * 4);
  await flush();
  assert.equal(watch.reads.length, 0);
  assert.equal(watch.listeners.length, 1);
  watch.stop();
});

test('offline, highlights are unavailable at once for that reason and become ready when the connection returns', async t => {
  const watch = highlightWatch(t, { offline: true });
  watch.fromCache('h1');
  assert.deepEqual(watch.received, [[[], ['unavailable', 'offline']], [['h1'], ['unavailable', 'offline']]]);
  assert.equal(watch.kicks.length, 0, 'there is no stream to rebuild');
  watch.reads[0].answer(true, ['h1']);
  await flush();
  assert.equal(watch.received.length, 2);
  watch.setOnline(true);
  watch.wait(MAX_RETRY_DELAY_MS);
  await flush();
  assert.ok(watch.reads.length > 1, 'the server is asked again');
  watch.reads.at(-1)!.answer(false, ['h1']);
  await flush();
  assert.deepEqual(watch.received.at(-1), waiting(['h1'], 'ready'));
  watch.stop();
});

test('offline, the listener\'s own server answer also makes highlights ready', t => {
  const watch = highlightWatch(t, { offline: true });
  watch.fromServer('h1');
  assert.deepEqual(watch.received.at(-1), waiting(['h1'], 'ready'));
  watch.stop();
});

test('a stopped watch, or one whose account signed out, delivers nothing more while it recovers', async t => {
  for (const end of ['stop', 'sign out'] as const) {
    await t.test(end, async t => {
      const watch = highlightWatch(t);
      watch.fromCache('h1');
      watch.wait(DEFAULT_READ_TIMEOUT_MS);
      assert.equal(watch.reads.length, 1);
      const delivered = watch.received.length;
      if (end === 'stop') assert.equal(watch.stop(), true);
      else watch.signOut();
      watch.reads[0].answer(false, ['h1']);
      watch.fromServer('h2');
      watch.fail('unavailable');
      watch.wait(DEFAULT_READ_TIMEOUT_MS * 4);
      await flush();
      assert.equal(watch.received.length, delivered);
      watch.stop();
    });
  }
});

test('a confirmed list that falls back to the cache waits a deadline again before it reads the server', async t => {
  const watch = highlightWatch(t);
  watch.fromServer('h1');
  watch.wait(DEFAULT_READ_TIMEOUT_MS);
  assert.deepEqual(watch.received, [waiting([], 'checking'), waiting(['h1'], 'ready')], 'a server answer ends the wait');
  assert.equal(watch.reads.length, 0);
  watch.fromCache('h1');
  watch.wait(DEFAULT_READ_TIMEOUT_MS);
  assert.deepEqual(watch.received.slice(2), [waiting(['h1'], 'cached')]);
  assert.equal(watch.reads.length, 1);
  watch.fromServer('h1');
  await flush();
  assert.deepEqual(watch.received.slice(3), [waiting(['h1'], 'ready')]);
  watch.reads[0].answer(false, ['h0']);
  await flush();
  assert.equal(watch.received.length, 4, 'the listener\'s answer ended the read');
  watch.stop();
});
