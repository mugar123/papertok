import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentMessage, AgentPart, AgentReplyMessage } from '../models/agent-thread.ts';
import { leavesVersionUnfinished, offeredReaderVersion, unfinishedPlan } from './reader-version.ts';

const offer = (answer: unknown, patch: Partial<Extract<AgentPart, { type: 'tool' }>> = {}): AgentPart => ({
  type: 'tool', id: 'c2', server: 'papertok_reader', tool: 'offer_reader_version', state: 'done', startedAt: 0, input: { markdown: 'A version.' },
  result: { content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer }, ...patch,
});
const TARGET = { path: 'results.tex', expectedRevision: 'a'.repeat(64), oldText: '\\section{Results}\n', side: 'after', level: 1 };
const EDIT = { path: 'results.tex', expectedRevision: 'a'.repeat(64), oldText: 'We find.', newText: 'Encontramos.' };
const prepared = (input: unknown = EDIT): AgentPart => ({ type: 'tool', id: 'prep', server: 'papertok_reader', tool: 'prepare_reader_edit', input, state: 'done', startedAt: 0, result: { status: 'prepared', index: 1 } });
const OFFERED = { status: 'offered', kind: 'explanation', title: 'Section 3 in plain words', section: '3 Results', expectedRootFile: 'main.tex', preparedEdits: 0, insertion: TARGET };

const reply = (parts: AgentPart[], status: AgentReplyMessage['status'] = 'completed', id = 'r1'): AgentReplyMessage => ({
  role: 'agent', id, agent: 'codex', at: '2026-12-03T10:00:00Z', status, parts,
});
/** The version `last` offers at the end of a chat whose earlier messages are `earlier`. */
const offered = (last: AgentReplyMessage, earlier: AgentMessage[] = []) => offeredReaderVersion(last, [...earlier, last]);

test('an accepted offer owns its exact content without preceding prose', () => {
  const markdown = '\nEnergy and mass are equivalent. The conversion factor is $c^2$.\n';
  const result = offered(reply([
    offer(OFFERED, { input: { markdown } }),
    { type: 'text', text: 'It goes after the equation.' },
  ]));
  assert.equal(result?.markdown, markdown);
});

test('accepted content keeps the full 400,000 UTF-8 byte limit and rejects incomplete input', () => {
  const markdown = 'é'.repeat(200_000);
  assert.ok(offered(reply([offer(OFFERED, { input: { markdown } })]))?.markdown === markdown);
  for (const input of [undefined, { truncated: true }, { markdown: '' }, { markdown: ' \n ' }, { markdown: 'Text\0' }, { markdown: markdown + 'a' }]) {
    assert.equal(offered(reply([{ type: 'text', text: 'Unrelated prose.' }, offer(OFFERED, { input })])), null);
  }
});

test('an accepted offer uses its content rather than prose before or after it', () => {
  const parts: AgentPart[] = [
    { type: 'text', text: 'I will read the paper first.' },
    { type: 'tool', id: 'c1', server: 'codex', tool: 'read', state: 'done', startedAt: 0 },
    { type: 'text', text: 'I found section 3.' },
    offer(OFFERED, { input: { markdown: 'Section 3 shows that **attention alone** suffices: $O(n^2)$ per layer.' } }),
    { type: 'text', text: 'Tell me if you want more detail.' },
  ];
  assert.deepEqual(offered(reply(parts)), {
    kind: 'explanation',
    expectedRootFile: 'main.tex', insertion: TARGET,
    title: 'Section 3 in plain words',
    section: '3 Results',
    markdown: 'Section 3 shows that **attention alone** suffices: $O(n^2)$ per layer.',
  });
  // Claude names the tool with its server, and relays the answer as text blocks alone.
  const named = offer(OFFERED, { tool: 'mcp__papertok_reader__offer_reader_version', result: [{ type: 'text', text: JSON.stringify(OFFERED) }] });
  assert.equal(offered(reply([{ type: 'text', text: 'Text.' }, named]))?.title, 'Section 3 in plain words');
  // A version of the whole paper names no section.
  const whole = offered(reply([prepared(), offer({ status: 'offered', kind: 'translation', title: 'Traducción completa', expectedRootFile: 'main.tex', preparedEdits: 1 }, { input: { kind: 'translation' } })]));
  assert.deepEqual(whole, { kind: 'translation', title: 'Traducción completa', expectedRootFile: 'main.tex', edits: [EDIT] });
});

test('the translation job’s delivered passages form the offered version in index order', () => {
  const edits = [EDIT, { ...EDIT, path: 'discussion.tex', oldText: 'We conclude.', newText: 'Concluimos.' }];
  const input = { kind: 'translation', title: 'Spanish translation', expectedRootFile: 'main.tex' };
  const passages = edits.map((edit, i): AgentPart => ({
    type: 'tool', server: 'papertok_reader', tool: 'prepare_reader_edit', id: `translation-${i + 1}`, startedAt: 0,
    state: 'done', input: edit, result: { status: 'prepared', index: i + 1, start: 0, end: edit.oldText.length },
  }));
  const answer = reply([
    ...passages,
    { type: 'tool', id: 'poll', server: 'papertok_reader', tool: 'translation_status', state: 'done', startedAt: 0, result: { status: 'done', units: 2, translated: 2, kept: 0, preparedEdits: 2 } },
    offer({ ...input, status: 'offered', preparedEdits: 2 }, { input }),
  ]);
  assert.deepEqual(offeredReaderVersion(answer, [answer]), { ...input, edits });
});

test('only a completed reply with an accepted offer of written text is a version', () => {
  const text: AgentPart = { type: 'text', text: 'A version.' };
  for (const [why, candidate] of [
    ['stopped', reply([text, offer(OFFERED)], 'stopped')],
    ['failed', reply([text, offer(OFFERED)], 'failed')],
    ['still running', reply([text, offer(OFFERED)], 'running')],
    ['no offer', reply([text])],
    ['refused by Rust', reply([text, offer({ status: 'already_offered', message: 'One version per answer.' }, { state: 'failed' })])],
    ['refused, relayed as done', reply([text, offer({ status: 'invalid_arguments', message: 'Bad kind.' })])],
    ['cut off', reply([text, offer(OFFERED, { state: 'stopped' })])],
    ['another server’s tool of the same name', reply([text, offer(OFFERED, { server: 'papertok' })])],
    ['an unknown kind', reply([text, offer({ ...OFFERED, kind: 'summary' })])],
    ['a title on two lines', reply([text, offer({ ...OFFERED, title: 'two\nlines' })])],
    ['an empty title', reply([text, offer({ ...OFFERED, title: '  ' })])],
    ['a title too long', reply([text, offer({ ...OFFERED, title: 't'.repeat(121) })])],
    ['text past the bound', reply([text, offer(OFFERED, { input: { markdown: 'x'.repeat(400_001) } })])],
  ] as const) {
    assert.equal(offered(candidate), null, why);
  }
  // A section that does not hold on one line is dropped, not the version.
  assert.equal(offered(reply([text, offer({ ...OFFERED, section: 'a\nb' })]))?.section, undefined);
});


test('a source plan cannot be incomplete, ambiguous in its contract, or truncated in transport', () => {
  const metadata = { status: 'offered', kind: 'rewrite', title: 'Rewritten result', expectedRootFile: 'main.tex', preparedEdits: 1 };
  const text: AgentPart = { type: 'text', text: 'Rewritten result.' };
  assert.equal(offered(reply([text, offer(metadata)])), null);
  for (const bad of [undefined, { truncated: true }, { ...EDIT, expectedRevision: '' }, { ...EDIT, oldText: '' }, { ...EDIT, path: '../outside.tex' }, { ...EDIT, extra: true }, { ...EDIT, restart: 'yes' }]) {
    assert.equal(offered(reply([prepared(bad === undefined ? null : bad), text, offer(metadata)])), null);
  }
  assert.equal(offered(reply([prepared(), text, offer({ ...metadata, preparedEdits: 2 })])), null);
  assert.equal(offered(reply([prepared(), text, offer({ ...metadata, insertion: TARGET })])), null);
  assert.equal(offered(reply([prepared(), text, offer(OFFERED)])), null);
  assert.equal(offered(reply([text, offer({ ...OFFERED, insertion: { ...TARGET, side: 'guess' } })])), null);
  assert.equal(offered(reply([text, offer({ ...OFFERED, insertion: undefined })])), null);
});

test('multiple source files preserve the exact prepared LaTeX, including whitespace and commands', () => {
  const second = { ...EDIT, path: 'discussion.tex', oldText: '  Other text.\n', newText: '  Otro texto.\n' };
  const preparation = prepared(second);
  assert.equal(preparation.type, 'tool');
  if (preparation.type !== 'tool') return;
  preparation.id = 'prep-2';
  preparation.result = { status: 'prepared', index: 2 };
  const result = offered(reply([prepared(), preparation, { type: 'text', text: 'Traducción.' }, offer({ status: 'offered', kind: 'translation', title: 'Full paper', expectedRootFile: 'main.tex', preparedEdits: 2 })]));
  assert.ok(result && result.kind === 'translation');
  assert.deepEqual(result.edits, [EDIT, second]);
});

/**
 * A preparation as the reader's tools answer it (src-tauri/src/agent/annotations.rs): prepared,
 * with its place among the prepared ones, or refused with a status the agent can correct by
 * preparing the passage again. Synthetic, in the shape of the native MCP result.
 */
const preparation = (id: string, input: unknown, answer: Record<string, unknown>, state: 'done' | 'failed' | 'stopped' = answer.status === 'prepared' ? 'done' : 'failed'): Extract<AgentPart, { type: 'tool' }> => ({
  type: 'tool', id, server: 'papertok_reader', tool: 'mcp__papertok_reader__prepare_reader_edit', input, state, startedAt: 0,
  result: { content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer, isError: answer.status !== 'prepared' },
});
const SECOND = { ...EDIT, oldText: 'We conclude.', newText: 'Concluimos.' };
const refusal = (status: string, input: unknown = EDIT) => preparation(`refused-${status}`, input, { success: false, status, message: 'Prepare this passage again.' });
const translationOffer = (preparedEdits: number) => offer({ status: 'offered', kind: 'translation', title: 'Section 3 in Spanish', expectedRootFile: 'main.tex', preparedEdits }, { input: { kind: 'translation' } });

test('a reply with a refused preparation still offers what was prepared', () => {
  const result = offered(reply([
    refusal('not_unique'),
    preparation('prep-1', EDIT, { status: 'prepared', index: 1, start: 120, end: 128 }),
    refusal('invalid_arguments', { path: 'results.tex' }),
    // A refusal relayed by the agent as a call that answered is still a refusal.
    { ...refusal('overlap', SECOND), state: 'done' },
    preparation('prep-2', SECOND, { status: 'prepared', index: 2, start: 300, end: 312 }),
    { type: 'text', text: 'Traducción.' },
    translationOffer(2),
  ]));
  assert.ok(result && result.kind === 'translation');
  assert.deepEqual(result.edits, [EDIT, SECOND]);
});

test('a prepared edit missing from the count offers nothing', () => {
  const two = [
    refusal('busy'),
    preparation('prep-1', EDIT, { status: 'prepared', index: 1 }),
    preparation('prep-2', SECOND, { status: 'prepared', index: 2 }),
  ];
  assert.equal(offered(reply([...two, translationOffer(3)])), null);
  // A preparation with no answer (cut off, or saved without it) is not counted as prepared.
  const unanswered: AgentPart = { type: 'tool', id: 'prep-3', server: 'papertok_reader', tool: 'prepare_reader_edit', input: { ...EDIT, oldText: 'Last.' }, state: 'stopped', startedAt: 0 };
  assert.equal(offered(reply([...two, unanswered, translationOffer(3)])), null);
  assert.equal(offered(reply([refusal('not_unique'), translationOffer(1)])), null);
});

test('a prepared answer out of sequence offers nothing', () => {
  const first = preparation('prep-1', EDIT, { status: 'prepared', index: 1 });
  for (const [why, second] of [
    ['a gap', preparation('prep-2', SECOND, { status: 'prepared', index: 3 })],
    ['a repeat', preparation('prep-2', SECOND, { status: 'prepared', index: 1 })],
    ['a prepared answer on a call that did not finish', preparation('prep-2', SECOND, { status: 'prepared', index: 2 }, 'stopped')],
  ] as const) {
    assert.equal(offered(reply([first, refusal('not_unique'), second, translationOffer(2)])), null, why);
  }
});

test('an explanation after a refused preparation is still offered', () => {
  const result = offered(reply([refusal('not_unique'), { type: 'text', text: 'In plain words.' }, offer(OFFERED)]));
  assert.ok(result && result.kind === 'explanation');
  assert.deepEqual(result.insertion, TARGET);
  // A preparation that succeeded still makes it a replacement, not an explanation.
  assert.equal(offered(reply([refusal('not_unique'), preparation('prep-1', EDIT, { status: 'prepared', index: 1 }), offer(OFFERED)])), null);
});

test('a translation is its prepared passages; only an explanation must show its text in chat', () => {
  const translation = offered(reply([prepared(), translationOffer(1)]));
  assert.ok(translation && translation.kind === 'translation');
  assert.equal(translation.markdown, undefined);
  const rewrite = { status: 'offered', kind: 'rewrite', title: 'Clearer', expectedRootFile: 'main.tex', preparedEdits: 1 };
  assert.equal(offered(reply([prepared(), offer(rewrite, { input: { kind: 'rewrite' } })]))?.markdown, undefined);
  assert.equal(offered(reply([prepared(), offer(rewrite, { input: { markdown: 'Clearer text.' } })]))?.markdown, 'Clearer text.');
  // Text that is there must be whole, whatever the kind.
  assert.equal(offered(reply([prepared(), offer(rewrite, { input: { markdown: ' ' } })])), null);
  assert.equal(offered(reply([offer(OFFERED, { input: { kind: 'explanation' } })])), null);
});

const user = (id: string): AgentMessage => ({ role: 'user', id, text: 'continue', at: '2026-12-03T10:00:00Z' });
const passage = (index: number, oldText = `Paragraph ${index}.`) => preparation(`prep-${index}`, { ...EDIT, oldText, newText: `Párrafo ${index}.` }, { status: 'prepared', index });
const editOf = (index: number) => ({ ...EDIT, oldText: `Paragraph ${index}.`, newText: `Párrafo ${index}.` });

test('a version continues the passages earlier answers prepared, in order', () => {
  // The first answer stopped to ask for "continue"; a question in between prepared nothing.
  const first = reply([passage(1), passage(2), { type: 'text', text: 'Two passages are ready. Reply "continue".' }], 'completed', 'a1');
  const aside = reply([{ type: 'text', text: 'Section 2 is about scaling.' }], 'completed', 'a2');
  const failed = reply([passage(3)], 'failed', 'a3');
  const last = reply([passage(4), translationOffer(4)], 'completed', 'a4');
  const earlier = [user('u1'), first, user('u2'), aside, user('u3'), failed, user('u4')];
  const version = offered(last, earlier);
  assert.ok(version && version.kind === 'translation');
  assert.deepEqual(version.edits, [1, 2, 3, 4].map(editOf));
  // An answer that only offers what earlier answers prepared.
  assert.equal(offered(reply([translationOffer(3)], 'completed', 'a5'), [first, failed])?.title, 'Section 3 in Spanish');
  // The count the offer gives must be the whole version's.
  assert.equal(offered(last, earlier.filter(message => message !== failed)), null, 'a passage missing');
  assert.equal(offered(reply([passage(4), translationOffer(1)], 'completed', 'a6'), earlier), null, 'only the last answer counted');
});

test('passages of a version that was offered or ended are not part of the next one', () => {
  const done = reply([passage(1), passage(2), translationOffer(2)], 'completed', 'a1');
  // The Mac app numbers a new version from 1, which may also start over within a chat.
  assert.equal(offered(reply([passage(1, 'Paragraph 1.'), translationOffer(1)], 'completed', 'a2'), [done])?.kind, 'translation');
  assert.equal(offered(reply([passage(3), translationOffer(3)], 'completed', 'a2'), [done]), null);
  const ended = reply([passage(1), passage(2), refusal('stale_revision')], 'completed', 'a1');
  assert.equal(offered(reply([passage(3), translationOffer(3)], 'completed', 'a2'), [ended]), null);
  const restarted = offered(reply([passage(1, 'Paragraph 1.'), translationOffer(1)], 'completed', 'a2'), [reply([passage(1), passage(2)], 'completed', 'a1')]);
  assert.ok(restarted && restarted.kind === 'translation');
  assert.equal(restarted.edits.length, 1);
});

const PAPER = 'arxiv:2401.12345';

test('only the same Reader build can continue an unfinished version, even when the text revision matches', () => {
  const buildId = '1'.repeat(64);
  const other = '2'.repeat(64);
  const path = 'papertok-reader-text';
  const first = {
    ...reply([prepared({ ...EDIT, path })], 'completed', 'a1'),
    readerBase: { buildId, title: 'Paper' },
  };
  const second = {
    ...reply([preparation('second', { ...SECOND, path }, { status: 'prepared', index: 2 })], 'completed', 'a2'),
    readerBase: { buildId: other, title: 'Paper' },
  };
  const original = { buildId: null, title: 'Paper' };
  const initial = { ...first, readerBase: original };
  const changed = { ...original, latestBuildId: other };
  assert.equal(unfinishedPlan([initial], PAPER, original)?.passages, 1);
  assert.equal(unfinishedPlan([initial], PAPER, changed), null);
  assert.equal(unfinishedPlan([{ ...initial, readerBase: changed }], PAPER, original), null);
  assert.deepEqual(unfinishedPlan([first], PAPER, first.readerBase), { passages: 1, path, ending: 'We find.' });
  assert.equal(unfinishedPlan([first], PAPER, second.readerBase), null);
  assert.equal(unfinishedPlan([first], PAPER, original), null);
  assert.equal(unfinishedPlan([first, second], PAPER, second.readerBase), null);
  assert.equal(unfinishedPlan([first], PAPER), null);
  assert.equal(unfinishedPlan([{ ...first, readerBase: null }], PAPER), null);
  assert.equal(unfinishedPlan([reply([passage(1)])], PAPER, original), null);
});

test('the version left unfinished is counted for the next answer, with where it stopped', () => {
  const long = `${'a '.repeat(200)}the last\nwords of\tthe passage.`;
  const first = reply([passage(1), passage(2, long)], 'completed', 'a1');
  assert.deepEqual(unfinishedPlan([user('u1'), first], PAPER), { passages: 2, path: 'results.tex', ending: `…${'a '.repeat(200).concat('the last words of the passage.').slice(-120)}` });
  // An answer about something else, or one that explains a passage, keeps it to continue.
  const aside = reply([{ type: 'text', text: 'It is about scaling.' }], 'completed', 'a2');
  const explained = reply([offer(OFFERED)], 'completed', 'a3');
  assert.equal(unfinishedPlan([first, aside, explained], PAPER)?.passages, 2);
  assert.equal(leavesVersionUnfinished(first), true);
  // Offered, ended or unreadable, there is none.
  assert.equal(unfinishedPlan([first, reply([passage(3), translationOffer(3)], 'completed', 'a4')], PAPER), null);
  assert.equal(unfinishedPlan([first, reply([refusal('preparation_limit')], 'completed', 'a4')], PAPER), null);
  assert.equal(leavesVersionUnfinished(reply([passage(1), refusal('reader_unsupported')])), false);
  assert.equal(unfinishedPlan([reply([{ ...passage(1), input: undefined }], 'completed', 'a5')], PAPER), null);
  assert.equal(unfinishedPlan([aside], PAPER), null);
});

test('a version holds only the passages prepared beside its paper', () => {
  const beside = (paperKey: string, message: AgentReplyMessage): AgentReplyMessage => ({ ...message, paperKey });
  const first = beside(PAPER, reply([passage(1), passage(2)], 'completed', 'a1'));
  const other = beside('arxiv:2402.00001', reply([passage(1, 'Other 1.'), passage(2, 'Other 2.')], 'completed', 'b1'));
  const chat = [user('u1'), first, user('u2'), other];
  assert.equal(unfinishedPlan(chat, PAPER)?.ending, 'Paragraph 2.');
  assert.equal(unfinishedPlan(chat, 'arxiv:2402.00001')?.ending, 'Other 2.');
  // The answer that goes on beside the first paper offers that paper's passages, not the other's.
  const version = offered(beside(PAPER, reply([passage(3), translationOffer(3)], 'completed', 'a2')), [...chat, user('u3')]);
  assert.ok(version && version.kind === 'translation');
  assert.deepEqual(version.edits, [1, 2, 3].map(editOf));
  // A reply saved before answers recorded their paper counts as beside it.
  assert.equal(unfinishedPlan([user('u1'), reply([passage(1)], 'completed', 'a0')], PAPER)?.passages, 1);
});
