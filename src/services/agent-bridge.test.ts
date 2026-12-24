import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAgentDocument,
  parseAgentDocumentsAdded,
  parseAgentProject,
  parseAgentProjectDocuments,
  parseAgentThread,
  parseAgentThreadSummary,
  parseAgentTurnEvent,
  parseAgentsSnapshot,
} from './agent-bridge.ts';

test('a snapshot keeps the agents it can read and leaves the rest out', () => {
  assert.deepEqual(parseAgentsSnapshot({
    agents: [
      { id: 'claude', state: 'ready', version: '2.1.320', plan: 'max', usage: [{ kind: 'session', usedPercent: 140, resetsAt: '2026-11-26T14:20:00Z' }, { kind: 7 }] },
      { id: 'codex', state: 'signed_out', signInCommand: 'codex login', usage: null },
      { id: 'hal', state: 'ready' },
      { id: 'antigravity', state: 'checking' },
      { id: 'claude', state: 'error' },
      'codex',
    ],
  }), {
    agents: [
      { id: 'claude', state: 'ready', version: '2.1.320', plan: 'max', usage: [{ kind: 'session', usedPercent: 100, resetsAt: '2026-11-26T14:20:00Z' }] },
      { id: 'codex', state: 'signed_out', signInCommand: 'codex login', usage: null },
    ],
  });
});

test('an answer that is not a snapshot is refused', () => {
  assert.equal(parseAgentsSnapshot(null), null);
  assert.equal(parseAgentsSnapshot({ agents: 'claude' }), null);
});

test('a sign-in command with a line break is not shown', () => {
  const snapshot = parseAgentsSnapshot({ agents: [{ id: 'codex', state: 'signed_out', signInCommand: 'codex login\nrm -rf ~' }] });
  assert.deepEqual(snapshot, { agents: [{ id: 'codex', state: 'signed_out' }] });
});

test('an agent keeps the models a turn could ask for, once each', () => {
  const snapshot = parseAgentsSnapshot({ agents: [{ id: 'codex', state: 'ready', models: [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', isDefault: true },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', isDefault: 'yes' },
    { id: '--config', name: 'Flag' },
    { id: 'gpt-6.2-sol', name: 'Again' },
    { id: 'no-name' },
    'opus',
  ] }] });
  assert.deepEqual(snapshot, { agents: [{ id: 'codex', state: 'ready', models: [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', isDefault: true },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
  ] }] });
});

test('the events of a turn pass with their fields', () => {
  assert.deepEqual(parseAgentTurnEvent({ type: 'started' }), { type: 'started' });
  assert.deepEqual(parseAgentTurnEvent({ type: 'text_delta', text: 'The paper ' }), { type: 'text_delta', text: 'The paper ' });
  assert.deepEqual(
    parseAgentTurnEvent({ type: 'tool_started', id: 't1', server: 'papertok', tool: 'search_papers', input: { query: 'attention' } }),
    { type: 'tool_started', id: 't1', server: 'papertok', tool: 'search_papers', input: { query: 'attention' } },
  );
  assert.deepEqual(
    parseAgentTurnEvent({ type: 'tool_completed', id: 't1', ok: true, result: { papers: [] } }),
    { type: 'tool_completed', id: 't1', ok: true, result: { papers: [] } },
  );
  assert.deepEqual(parseAgentTurnEvent({ type: 'usage', usage: [{ kind: 'weekly', usedPercent: 12 }] }), { type: 'usage', usage: [{ kind: 'weekly', usedPercent: 12 }] });
  assert.deepEqual(parseAgentTurnEvent({ type: 'completed', sessionId: 's-9' }), { type: 'completed', sessionId: 's-9' });
  assert.deepEqual(parseAgentTurnEvent({ type: 'completed' }), { type: 'completed' });
});

test('a call of the reader\'s tools passes with what it asked, and nothing it should not carry', () => {
  assert.deepEqual(
    parseAgentTurnEvent({ type: 'annotation_request', requestId: 'r1', tool: 'add_note', quote: 'accuracy rose', occurrence: 2, section: '4 Results', color: 'teal', note: 'The main result.', extra: 'x' }),
    { type: 'annotation_request', requestId: 'r1', tool: 'add_note', quote: 'accuracy rose', occurrence: 2, section: '4 Results', color: 'teal', note: 'The main result.' },
  );
  assert.deepEqual(
    parseAgentTurnEvent({ type: 'annotation_request', requestId: 'r2', tool: 'highlight_passage', quote: 'accuracy rose', occurrence: 0 }),
    { type: 'annotation_request', requestId: 'r2', tool: 'highlight_passage', quote: 'accuracy rose' },
  );
  // The PDF lines a passage is on come as a pair, in order, or not at all.
  const placed = (lines: object) => parseAgentTurnEvent({ type: 'annotation_request', requestId: 'r5', tool: 'highlight_passage', quote: 'accuracy rose', ...lines });
  assert.deepEqual(placed({ pdfFirstLine: 41, pdfLastLine: 43 }), { type: 'annotation_request', requestId: 'r5', tool: 'highlight_passage', quote: 'accuracy rose', pdfLines: { first: 41, last: 43 } });
  for (const lines of [{ pdfFirstLine: 41 }, { pdfFirstLine: 43, pdfLastLine: 41 }, { pdfFirstLine: 0, pdfLastLine: 2 }]) {
    assert.deepEqual(placed(lines), { type: 'annotation_request', requestId: 'r5', tool: 'highlight_passage', quote: 'accuracy rose' });
  }
  // The bound is in characters, as Rust counts them: 2,000 mathematical letters pass.
  const math = '𝑥'.repeat(2000);
  assert.equal((parseAgentTurnEvent({ type: 'annotation_request', requestId: 'r4', tool: 'highlight_passage', quote: math }) as { quote?: string } | null)?.quote, math);
  for (const event of [
    { type: 'annotation_request', requestId: 'r3', tool: 'delete_highlight', quote: 'accuracy rose' },
    { type: 'annotation_request', requestId: 'r3', tool: 'highlight_passage', quote: '' },
    { type: 'annotation_request', requestId: 'r3', tool: 'highlight_passage', quote: 'a'.repeat(2001) },
    { type: 'annotation_request', tool: 'highlight_passage', quote: 'accuracy rose' },
  ]) assert.equal(parseAgentTurnEvent(event), null, JSON.stringify(event).slice(0, 80));
});

test('a failure keeps its code and reset time and drops the raw detail', () => {
  assert.deepEqual(
    parseAgentTurnEvent({ type: 'failed', code: 'usage_limit', resetsAt: '2026-11-26T14:20:00Z', detail: 'stderr: token sk-…' }),
    { type: 'failed', code: 'usage_limit', resetsAt: '2026-11-26T14:20:00Z' },
  );
  assert.deepEqual(parseAgentTurnEvent({ type: 'failed', code: 'stopped', resetsAt: 'soon' }), { type: 'failed', code: 'stopped' });
  assert.deepEqual(parseAgentTurnEvent({ type: 'failed', code: 'model_unsupported', detail: 'model_not_found' }), { type: 'failed', code: 'model_unsupported' });
});

test('malformed events are dropped', () => {
  for (const event of [
    null,
    'text_delta',
    { type: 'text_delta' },
    { type: 'text_delta', text: 42 },
    { type: 'text_delta', text: '' },
    { type: 'tool_started', id: 't1' },
    { type: 'tool_started', id: 't1', tool: 'search\npapers' },
    { type: 'tool_completed', id: 't1' },
    { type: 'tool_completed', ok: true },
    { type: 'usage', usage: 'none' },
    { type: 'failed', code: 'exploded' },
    { type: 'html', html: '<img src=x>' },
  ]) {
    assert.equal(parseAgentTurnEvent(event), null);
  }
});

test('a project needs its name, dates and whether it can be edited', () => {
  const project = { id: 'thesis', name: 'Thesis', createdAt: '2026-11-20T10:00:00Z', updatedAt: '2026-11-26T09:00:00Z', editable: true };
  assert.deepEqual(parseAgentProject({ ...project, folder: '/Users/ada' }), project);
  assert.equal(parseAgentProject({ ...project, editable: 'yes' }), null);
  assert.equal(parseAgentProject({ ...project, updatedAt: 'yesterday' }), null);
});

test('chat history keeps the flag for a Reader proposal awaiting a choice', () => {
  const thread = { id: 'th-2', title: 'Edit this paper', agent: 'codex', updatedAt: '2026-11-26T14:02:00Z' };
  assert.equal(parseAgentThreadSummary({ ...thread, pendingReaderOffer: true })?.pendingReaderOffer, true);
  assert.deepEqual(parseAgentThreadSummary({ ...thread, pendingReaderOffer: 'yes' }), thread);
  assert.deepEqual(parseAgentThreadSummary(thread), thread);
});

test('a stored thread keeps its envelope and hands its messages on unread', () => {
  const messages = [{ role: 'user', text: 'Summarise this paper' }, 'not a message'];
  assert.deepEqual(
    parseAgentThread({ id: 'th-1', title: 'Summarise this paper', agent: 'claude', updatedAt: '2026-11-26T14:02:00Z', paperKey: 'YXJ4aXY6MTcwNi4wMzc2Mg', sessionId: 's-1', messages }),
    { id: 'th-1', title: 'Summarise this paper', agent: 'claude', updatedAt: '2026-11-26T14:02:00Z', paperKey: 'YXJ4aXY6MTcwNi4wMzc2Mg', sessionId: 's-1', messages },
  );
  assert.equal(parseAgentThread({ id: 'th-1', title: 'T', agent: 'claude', updatedAt: '2026-11-26T14:02:00Z' }), null);
  assert.equal(parseAgentThread({ id: 'th-1', title: 'T', agent: 'gemini', updatedAt: '2026-11-26T14:02:00Z', messages: [] }), null);
});

const DIRECTORY = '/Users/ada/Library/Application Support/app.papertok.desktop/agent/u1/projects/p1';
const REPORT = { name: 'report.pdf', kind: 'file', bytes: 2_400_000, modifiedAt: '2026-11-26T10:00:00Z' } as const;
const THESIS = { name: 'Thesis', kind: 'folder', bytes: 8_100_000, files: 12, modifiedAt: '2026-11-26T11:00:00Z' } as const;

test('a document keeps its name, kind, size and date, and a folder its file count', () => {
  assert.deepEqual(parseAgentDocument(REPORT), REPORT);
  assert.deepEqual(parseAgentDocument(THESIS), THESIS);
  assert.deepEqual(parseAgentDocument({ ...REPORT, files: 3 }), REPORT, 'a file has no file count');
  assert.deepEqual(parseAgentDocument({ ...THESIS, files: -1 }), { name: 'Thesis', kind: 'folder', modifiedAt: '2026-11-26T11:00:00Z' }, 'a folder\'s totals are known together or not at all');
  assert.deepEqual(parseAgentDocument({ name: 'Thesis', kind: 'folder', modifiedAt: '2026-11-26T11:00:00Z' }), { name: 'Thesis', kind: 'folder', modifiedAt: '2026-11-26T11:00:00Z' }, 'a folder the listing did not count');
  assert.deepEqual(parseAgentDocument({ ...REPORT, name: 'notes 2.md' }), { ...REPORT, name: 'notes 2.md' });
});

test('a document named like a path is refused', () => {
  for (const name of ['../project.json', 'a/b', '/etc/passwd', '.', '..', '', 'two\nlines', 'x'.repeat(256), 7]) {
    assert.equal(parseAgentDocument({ ...REPORT, name }), null, String(name));
  }
});

test('a document with a size, kind or date that is not one is refused', () => {
  for (const change of [
    { bytes: -1 },
    { bytes: 1.5 },
    { bytes: '12' },
    { bytes: Number.NaN },
    { bytes: 2 ** 53 },
    { kind: 'link' },
    { modifiedAt: 'yesterday' },
    { modifiedAt: undefined },
  ]) {
    assert.equal(parseAgentDocument({ ...REPORT, ...change }), null, JSON.stringify(change));
  }
});

test('a documents listing needs the project folder and keeps the documents it can read', () => {
  assert.deepEqual(
    parseAgentProjectDocuments({ directory: DIRECTORY, documents: [REPORT, { ...REPORT, name: '../x' }, THESIS] }),
    { directory: DIRECTORY, documents: [REPORT, THESIS] },
  );
  assert.deepEqual(parseAgentProjectDocuments({ directory: DIRECTORY, documents: [] }), { directory: DIRECTORY, documents: [] });
  assert.equal(parseAgentProjectDocuments({ directory: 'projects/p1', documents: [] }), null);
  assert.equal(parseAgentProjectDocuments({ directory: '', documents: [] }), null);
  assert.equal(parseAgentProjectDocuments({ directory: DIRECTORY, documents: 'report.pdf' }), null);
  assert.equal(parseAgentProjectDocuments(null), null);
});

test('an add answer keeps the names added, what was skipped and whether the picker was cancelled', () => {
  const listing = { directory: DIRECTORY, documents: [REPORT, THESIS] };
  assert.deepEqual(
    parseAgentDocumentsAdded({ ...listing, cancelled: false, added: ['report.pdf', 'Thesis'], skipped: 2 }),
    { ...listing, cancelled: false, added: ['report.pdf', 'Thesis'], skipped: 2 },
  );
  assert.deepEqual(
    parseAgentDocumentsAdded({ ...listing, cancelled: true, added: [], skipped: 0 }),
    { ...listing, cancelled: true, added: [], skipped: 0 },
  );
  assert.deepEqual(
    parseAgentDocumentsAdded({ ...listing, cancelled: false, added: ['report 2.pdf', '../escape', 'a/b', 3], skipped: 0 }),
    { ...listing, cancelled: false, added: ['report 2.pdf'], skipped: 0 },
  );
});

test('an add answer with a bad count or flag is refused', () => {
  const answer = { directory: DIRECTORY, documents: [REPORT], cancelled: false, added: ['report.pdf'], skipped: 0 };
  for (const change of [{ skipped: -1 }, { skipped: 0.5 }, { skipped: '2' }, { cancelled: 'no' }, { added: 'report.pdf' }, { directory: 'relative' }]) {
    assert.equal(parseAgentDocumentsAdded({ ...answer, ...change }), null, JSON.stringify(change));
  }
});

test('a native note location must be a bounded, revisioned relative path and a nonempty selection', () => {
  const hint = { type: 'note_location', path: 'chapters/setup.tex', expectedRevision: 'c'.repeat(64), startUtf16: 0, endUtf16: 35 };
  assert.deepEqual(parseAgentTurnEvent({ ...hint, note: 'Do not forward this.' }), hint);
  for (const bad of [{ path: '' }, { path: '../paper.tex' }, { path: '/private/paper.tex' }, { path: 'part/../setup.tex' },
    { expectedRevision: '' }, { startUtf16: -1 }, { startUtf16: 35 }, { endUtf16: 12.5 }, { endUtf16: Number.POSITIVE_INFINITY }]) {
    assert.equal(parseAgentTurnEvent({ ...hint, ...bad }), null);
  }
});
