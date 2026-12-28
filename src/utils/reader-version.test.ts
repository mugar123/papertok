import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentPart, AgentReplyMessage } from '../models/agent-thread.ts';
import { hasExpiredOffer, offeredReaderVersion, offeredVersion } from './reader-version.ts';

const offer = (answer: unknown, patch: Partial<Extract<AgentPart, { type: 'tool' }>> = {}): AgentPart => ({
  type: 'tool', id: 'c2', server: 'papertok_reader', tool: 'offer_reader_version', state: 'done', startedAt: 0, input: { markdown: 'A version.' },
  result: { content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer }, ...patch,
});
const STAGED = 'c'.repeat(64);
const OFFERED = { status: 'offered', kind: 'explanation', title: 'Section 3 in plain words', section: '3 Results', stagingId: STAGED, readerText: 'available' };
const TRANSLATED = { status: 'offered', kind: 'translation', title: 'Traducción completa', stagingId: STAGED, readerText: 'available' };

const reply = (parts: AgentPart[], status: AgentReplyMessage['status'] = 'completed'): AgentReplyMessage => ({
  role: 'agent', id: 'r1', agent: 'codex', at: '2026-12-03T10:00:00Z', status, parts,
});

test('an accepted offer names the staged version and owns its exact content, whatever prose surrounds it', () => {
  const markdown = '\nSection 3 shows that **attention alone** suffices: $O(n^2)$ per layer.\n';
  assert.deepEqual(offeredReaderVersion(reply([
    { type: 'text', text: 'I will read the paper first.' },
    { type: 'tool', id: 'c1', server: 'codex', tool: 'read', state: 'done', startedAt: 0 },
    offer(OFFERED, { input: { markdown } }),
    { type: 'text', text: 'Tell me if you want more detail.' },
  ])), { kind: 'explanation', title: 'Section 3 in plain words', section: '3 Results', markdown, stagingId: STAGED, readerText: 'available' });
  // Claude names the tool with its server, and relays the answer as text blocks alone.
  const named = offer(OFFERED, { tool: 'mcp__papertok_reader__offer_reader_version', result: [{ type: 'text', text: JSON.stringify(OFFERED) }] });
  assert.equal(offeredReaderVersion(reply([named]))?.stagingId, STAGED);
  // A version of the whole paper names no section, and a translation is not copied into the chat.
  assert.deepEqual(offeredReaderVersion(reply([offer({ ...TRANSLATED, readerText: 'unavailable' }, { input: { kind: 'translation' } })])),
    { kind: 'translation', title: 'Traducción completa', stagingId: STAGED, readerText: 'unavailable' });
});

test('accepted content keeps the full 400,000 UTF-8 byte limit and rejects incomplete input', () => {
  const markdown = 'é'.repeat(200_000);
  assert.ok(offeredReaderVersion(reply([offer(OFFERED, { input: { markdown } })]))?.markdown === markdown);
  for (const input of [undefined, { truncated: true }, { markdown: '' }, { markdown: ' \n ' }, { markdown: 'Text\0' }, { markdown: markdown + 'a' }]) {
    assert.equal(offeredReaderVersion(reply([{ type: 'text', text: 'Unrelated prose.' }, offer(OFFERED, { input })])), null);
  }
});

test('only an explanation must bring its text, and text that is there must be whole', () => {
  const rewrite = { ...TRANSLATED, kind: 'rewrite', title: 'Clearer' };
  assert.equal(offeredReaderVersion(reply([offer(rewrite, { input: { kind: 'rewrite' } })]))?.markdown, undefined);
  assert.equal(offeredReaderVersion(reply([offer(rewrite, { input: { markdown: 'Clearer text.' } })]))?.markdown, 'Clearer text.');
  assert.equal(offeredReaderVersion(reply([offer(rewrite, { input: { markdown: ' ' } })])), null);
  assert.equal(offeredReaderVersion(reply([offer(OFFERED, { input: { kind: 'explanation' } })])), null);
});

test('a null text is no text: the translation or rewrite is still offered, the explanation is not', () => {
  const input = { markdown: null };
  assert.deepEqual(offeredReaderVersion(reply([offer(TRANSLATED, { input })])), { kind: 'translation', title: 'Traducción completa', stagingId: STAGED, readerText: 'available' });
  assert.deepEqual(offeredReaderVersion(reply([offer({ ...TRANSLATED, kind: 'rewrite', title: 'Clearer' }, { input })])), { kind: 'rewrite', title: 'Clearer', stagingId: STAGED, readerText: 'available' });
  assert.equal(offeredReaderVersion(reply([offer(OFFERED, { input })])), null);
});

test('only a completed reply with an accepted offer is a version', () => {
  for (const [why, candidate] of [
    ['stopped', reply([offer(OFFERED)], 'stopped')],
    ['failed', reply([offer(OFFERED)], 'failed')],
    ['still running', reply([offer(OFFERED)], 'running')],
    ['no offer', reply([{ type: 'text', text: 'A version.' }])],
    ['refused by Rust', reply([offer({ status: 'already_offered', message: 'One version per answer.' }, { state: 'failed' })])],
    ['refused, relayed as done', reply([offer({ status: 'conversion_failed', message: 'Unbalanced group.' })])],
    ['cut off', reply([offer(OFFERED, { state: 'stopped' })])],
    ['another server’s tool of the same name', reply([offer(OFFERED, { server: 'papertok' })])],
    ['an unknown kind', reply([offer({ ...OFFERED, kind: 'summary' })])],
    ['a title on two lines', reply([offer({ ...OFFERED, title: 'two\nlines' })])],
    ['an empty title', reply([offer({ ...OFFERED, title: '  ' })])],
    ['a title too long', reply([offer({ ...OFFERED, title: 't'.repeat(121) })])],
  ] as const) {
    assert.equal(offeredVersion(candidate), null, why);
    assert.equal(offeredReaderVersion(candidate), null, why);
  }
  // A section that does not hold on one line is dropped, not the version.
  const version = offeredReaderVersion(reply([offer({ ...OFFERED, section: 'a\nb' })]));
  assert.ok(version);
  assert.equal(version.section, undefined);
});

test('an offer without a well-formed staged version can be named but not added', () => {
  for (const answer of [
    { ...TRANSLATED, stagingId: undefined },
    { ...TRANSLATED, stagingId: 'C'.repeat(64) },
    { ...TRANSLATED, stagingId: `${STAGED}/../x` },
    { ...TRANSLATED, stagingId: 7 },
    { ...TRANSLATED, readerText: undefined },
    { ...TRANSLATED, readerText: 'partial' },
    // As the versions before staging answered it: the replacements were in the chat.
    { status: 'offered', kind: 'translation', title: 'Traducción completa', expectedRootFile: 'main.tex', preparedEdits: 2 },
  ]) {
    const candidate = reply([offer(answer, { input: { kind: 'translation' } })]);
    assert.equal(offeredReaderVersion(candidate), null);
    assert.deepEqual(offeredVersion(candidate), { kind: 'translation', title: 'Traducción completa' });
  }
});

test('an offer of an earlier PaperTok counts as expired only while it still asks for an answer', () => {
  const old = reply([offer({ status: 'offered', kind: 'translation', title: 'Old', expectedRootFile: 'main.tex', preparedEdits: 1 }, { input: { kind: 'translation' } })]);
  const outcome = (readerOutcome: AgentReplyMessage['readerOutcome'], candidate = old) => hasExpiredOffer({ ...candidate, readerOutcome });
  const paperKey = 'YXJ4aXY6MTcwNi4wMzc2Mg';
  assert.equal(outcome({ state: 'asking', paperKey }), true);
  assert.equal(outcome({ state: 'adding', paperKey }), true);
  assert.equal(outcome({ state: 'failed', paperKey, code: 'build_failed' }), true);
  // It is in My version already; only showing it failed.
  assert.equal(outcome({ state: 'failed', paperKey, code: 'not_shown' }), false);
  assert.equal(outcome({ state: 'failed', paperKey, code: 'already_added' }), false);
  assert.equal(outcome({ state: 'added', paperKey }), false);
  assert.equal(outcome({ state: 'kept', paperKey }), false);
  assert.equal(outcome(undefined), false);
  assert.equal(outcome({ state: 'asking', paperKey }, reply([offer(TRANSLATED, { input: { kind: 'translation' } })])), false);
  assert.equal(outcome({ state: 'asking', paperKey }, reply([{ type: 'text', text: 'No offer.' }])), false);
});
