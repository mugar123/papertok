import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentMessage, AgentToolPart } from '../models/agent-thread.ts';
import { agentAnnotation, agentWrite, editorSourceWrite, editorToolFailure, undoableHighlights, paperAccents, removedWrites, replyBlocks, storedToolResult, toolAnswer, toolGroupKind, toolSummary } from './agent-tools.ts';
import { encodePaperKey } from './public-navigation.ts';

const tool = (fields: Partial<AgentToolPart>): AgentToolPart => ({ type: 'tool', id: 't1', server: 'papertok', tool: 'search_papers', state: 'done', startedAt: 0, ...fields });

const list = { id: 'agent_4f2a', name: 'Attention: where it came from', paperCount: 5, public: false, url: 'https://papertok.app/lists/agent_4f2a' };

test('an answer reads the same as an object, as structured content and as JSON text blocks', () => {
  const answer = { list };
  assert.deepEqual(toolAnswer(answer), answer);
  assert.deepEqual(toolAnswer({ content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer }), answer);
  assert.deepEqual(toolAnswer([{ type: 'text', text: JSON.stringify(answer) }]), answer);
  assert.deepEqual(toolAnswer(JSON.stringify(answer)), answer);
  assert.equal(toolAnswer([{ type: 'text', text: 'ok' }]), null);
  assert.equal(toolAnswer('plain words'), null);
  assert.equal(toolAnswer(7), null);
});

test('a created list becomes a write the reader can open and undo', () => {
  assert.deepEqual(agentWrite(tool({ tool: 'create_list', result: { list, added: [], notAdded: [] } })), {
    kind: 'list', id: 'agent_4f2a', name: 'Attention: where it came from', path: '/lists/agent_4f2a', paperCount: 5, created: true,
  });
  assert.equal(agentWrite(tool({ tool: 'mcp__papertok__create_list', result: { list } }))?.created, true);
});

test('papers added to a list, and a list a retried call found already made, are not this call’s to undo', () => {
  assert.equal(agentWrite(tool({ tool: 'add_papers_to_list', result: { list } }))?.created, false);
  assert.equal(agentWrite(tool({ tool: 'create_list', result: { list, existing: true } }))?.created, false);
});

test('a created feed is a write without a paper count', () => {
  const feed = { id: 'f_91', name: 'Protein structure', order: 'newest', ingredients: [], url: 'https://papertok.app/feeds/f_91' };
  assert.deepEqual(agentWrite(tool({ tool: 'create_feed', result: { feed } })), { kind: 'feed', id: 'f_91', name: 'Protein structure', path: '/feeds/f_91', created: true });
});

test('no write is read from a failed call, another tool or an answer whose page is not PaperTok’s', () => {
  assert.equal(agentWrite(tool({ tool: 'create_list', state: 'failed', result: { list } })), null);
  assert.equal(agentWrite(tool({ tool: 'get_list', result: { list } })), null);
  assert.equal(agentWrite(tool({ tool: 'create_list', result: { list: { ...list, url: 'https://evil.example/lists/agent_4f2a' } } })), null);
  assert.equal(agentWrite(tool({ tool: 'create_list', result: { list: { ...list, id: 'another' } } })), null);
  assert.equal(agentWrite(tool({ tool: 'create_list', result: { feed: { id: 'f', url: 'https://papertok.app/feeds/f' } } })), null);
  assert.equal(agentWrite(tool({ tool: 'create_list', result: { error: 'LISTS_DAILY_LIMIT' } })), null);
});

test('a write tool of the same name on another server is not PaperTok’s write', () => {
  assert.equal(agentWrite(tool({ server: 'github', tool: 'create_list', result: { list } })), null);
  assert.equal(agentWrite(tool({ server: 'claude', tool: 'mcp__papertok__create_list', result: { list } })), null);
  assert.equal(agentWrite(tool({ server: '', tool: 'create_feed', result: { feed: { id: 'f_91', url: 'https://papertok.app/feeds/f_91' } } })), null);
});

test('a stored write keeps what its card and its Undo read, and nothing else', () => {
  const full = tool({ tool: 'create_list', result: { content: [{ type: 'text', text: JSON.stringify({ list, added: ['1810.04805'], notAdded: [] }) }] } });
  const stored = storedToolResult(full);
  assert.deepEqual(stored, { list: { id: 'agent_4f2a', url: list.url, name: list.name, paperCount: 5 } });
  assert.deepEqual(agentWrite({ ...full, result: stored }), agentWrite(full));
  const found = tool({ tool: 'create_list', result: { list, existing: true } });
  assert.deepEqual(agentWrite({ ...found, result: storedToolResult(found) }), agentWrite(found));
  assert.equal(storedToolResult(tool({ result: { papers: [{ id: 'p1' }] } })), undefined);
  assert.equal(storedToolResult(tool({ server: 'github', tool: 'create_list', result: { list } })), undefined);
});

test('only a list or feed the reader undid counts as removed', () => {
  const feed = { id: 'f_91', name: 'Protein structure', url: 'https://papertok.app/feeds/f_91' };
  const messages: AgentMessage[] = [{
    role: 'agent', id: 'r1', agent: 'claude', at: '2026-11-26T14:02:01.000Z', status: 'completed',
    parts: [
      tool({ id: 't1', tool: 'create_list', result: { list }, undone: true }),
      tool({ id: 't2', tool: 'create_feed', result: { feed } }),
    ],
  }];
  assert.deepEqual([...removedWrites(messages)], ['list:agent_4f2a']);
});

test('a row says what the tool returned and how long it took', () => {
  assert.equal(toolSummary(tool({ state: 'running' })), 'running');
  assert.equal(toolSummary(tool({ ms: 1240, result: { papers: [{}, {}, {}, {}, {}] } })), '5 papers · 1.2 s');
  assert.equal(toolSummary(tool({ ms: 600, result: { references: [{}], citations: [] } })), '1 reference · 0 citations · 0.6 s');
  assert.equal(toolSummary(tool({ ms: 300, result: { ok: true } })), '0.3 s');
  assert.equal(toolSummary(tool({ result: 'plain words' })), 'done');
  assert.equal(toolSummary(tool({ state: 'failed', ms: 400 })), 'failed · 0.4 s');
  assert.equal(toolSummary(tool({ state: 'stopped' })), 'stopped');
  assert.equal(toolSummary(tool({ tool: 'create_feed', ms: 200, undone: true })), 'undone');
});

test('a paper a tool returned with its field gives its link that field’s ink', () => {
  const messages: AgentMessage[] = [
    { role: 'user', id: 'u1', text: 'Find similar papers', at: '2026-11-26T14:02:00.000Z' },
    {
      role: 'agent', id: 'r1', agent: 'claude', at: '2026-11-26T14:02:01.000Z', status: 'completed',
      parts: [tool({
        result: {
          papers: [
            { id: '1810.04805', arxivId: '1810.04805', title: 'A lattice paper', primaryCategory: 'hep-th', categories: ['hep-th'] },
            { id: 'openalex:W1', doi: '10.1038/s41586-021-03819-2', title: 'AlphaFold' },
          ],
        },
      })],
    },
  ];
  const accents = paperAccents(messages);
  assert.equal(accents.get(encodePaperKey('arxiv', '1810.04805')!), 'var(--gradient-physics)');
  assert.equal(accents.has(encodePaperKey('doi', '10.1038/s41586-021-03819-2')!), false);
});

test('calls group by kind and writes stand alone', () => {
  assert.equal(toolGroupKind({ server: 'papertok', tool: 'search_papers' }), 'papers');
  assert.equal(toolGroupKind({ server: 'papertok', tool: 'mcp__papertok__get_citation_graph' }), 'papers');
  assert.equal(toolGroupKind({ server: 'papertok', tool: 'list_my_feeds' }), 'account');
  assert.equal(toolGroupKind({ server: 'papertok_reader', tool: 'add_note' }), 'annotations');
  assert.equal(toolGroupKind({ server: 'claude', tool: 'Read' }), 'files');
  assert.equal(toolGroupKind({ server: 'github', tool: 'create_list' }), 'files');
  assert.equal(toolGroupKind({ server: 'papertok', tool: 'create_list' }), null);
  assert.equal(toolGroupKind({ server: 'papertok', tool: 'add_papers_to_list' }), null);
  assert.equal(toolGroupKind({ server: 'papertok', tool: 'create_feed' }), null);
});

test('editor calls on the reader server form their own group and unknown reader calls stand alone', () => {
  const names = ['editor_open', 'editor_read_file', 'editor_write_file', 'editor_replace_text', 'editor_replace_lines', 'editor_build', 'editor_show_in_reader'];
  const parts = names.map((name, index) => tool({ id: `e${index}`, server: 'papertok_reader', tool: `mcp__papertok_reader__${name}` }));
  for (const name of names) assert.equal(toolGroupKind({ server: 'papertok_reader', tool: name }), 'editor');
  assert.deepEqual(replyBlocks(parts, 'completed'), [{ type: 'group', kind: 'editor', parts }]);
  assert.equal(toolGroupKind({ server: 'papertok_reader', tool: 'read_notes' }), null);
  assert.equal(toolGroupKind({ server: 'another_server', tool: 'editor_build' }), 'files');
});

const start = tool({ id: 'start', server: 'papertok_reader', tool: 'mcp__papertok_reader__transform_paper', input: { instruction: 'Translate it.', language: 'Spanish' }, result: { structuredContent: { status: 'started', units: 8 } } });
const rewrite = { ...start, input: { instruction: 'Simplify it for a first-year student.' } };
const poll = (id: string, result: unknown, state: AgentToolPart['state'] = 'done') =>
  tool({ id, server: 'papertok_reader', tool: 'transform_status', state, result });

test('one transformation row keeps the last reported progress across text and a pending poll', () => {
  const text = { type: 'text' as const, text: 'I’ll wait for the rest.' };
  const read = tool({ id: 'read', server: 'papertok_reader', tool: 'editor_read_file' });
  const parts = [start, poll('one', { status: 'running', units: 8, unitsDone: 1 }), text,
    poll('two', [{ type: 'text', text: '{"status":"running","units":8,"unitsDone":6}' }]), poll('three', undefined, 'running'), read];
  assert.deepEqual(replyBlocks(parts, 'running'), [
    { type: 'transform', id: 'start', state: 'running', language: 'Spanish', sentence: 'Translating the paper', percent: 75, unitsDone: 6, units: 8 },
    { type: 'text', index: 2, part: text },
    { type: 'group', kind: 'editor', parts: [read] },
  ]);
  assert.deepEqual(replyBlocks([start], 'running'), [
    { type: 'transform', id: 'start', state: 'running', language: 'Spanish', sentence: 'Translating the paper', percent: 0, unitsDone: 0, units: 8 },
  ]);
  const other = [start, poll('poll', {})].map(part => ({ ...part, server: 'another_server' }));
  assert.deepEqual(replyBlocks(other, 'running'), [{ type: 'group', kind: 'files', parts: other }]);
});

test('a job that counts its parts after it starts shows them from the first poll that has them', () => {
  const uncounted = { ...rewrite, result: { status: 'started' } };
  const waiting = { type: 'transform', id: 'start', state: 'running', language: null, sentence: 'Rewriting the paper', percent: 0, unitsDone: 0 };
  assert.deepEqual(replyBlocks([uncounted], 'running'), [waiting]);
  assert.deepEqual(replyBlocks([uncounted, poll('one', { status: 'running', unitsDone: 0 })], 'running'), [waiting]);
  assert.deepEqual(replyBlocks([uncounted, poll('one', { status: 'running', units: 4, unitsDone: 1 })], 'running'), [{ ...waiting, percent: 25, unitsDone: 1, units: 4 }]);
});

test('a finished transformation reports both counts, including in a saved chat', () => {
  const done = poll('last', { status: 'done', units: 8, transformed: 7, kept: 1, converts: true });
  const stored = [start, done].map(part => ({ ...part, result: storedToolResult(part) }));
  assert.deepEqual(replyBlocks(stored, 'completed'), [
    { type: 'transform', id: 'start', state: 'done', language: 'Spanish', transformed: 7, kept: 1, sentence: 'Translated 7 parts. 1 stayed unchanged.' },
  ]);
  assert.deepEqual(replyBlocks([rewrite, done], 'running'), [
    { type: 'transform', id: 'start', state: 'done', language: null, transformed: 7, kept: 1, sentence: 'Rewrote 7 parts. 1 stayed unchanged.' },
  ]);
  assert.deepEqual(replyBlocks([rewrite, poll('last', { status: 'done', units: 1, transformed: 1, kept: 0 })], 'running'), [
    { type: 'transform', id: 'start', state: 'done', language: null, transformed: 1, kept: 0, sentence: 'Rewrote 1 part.' },
  ]);
});

test('a failed or interrupted transformation never reports a completed version', () => {
  const failed = [{ type: 'transform', id: 'start', state: 'failed', language: 'Spanish', sentence: 'Translation failed' }];
  assert.deepEqual(replyBlocks([start, poll('last', { status: 'failed', message: 'No response.' }, 'failed')], 'running'), failed);
  assert.deepEqual(replyBlocks([start, poll('last', { status: 'done', units: 8, transformed: -1, kept: 9 })], 'completed'), failed);
  assert.deepEqual(replyBlocks([start, poll('last', { status: 'done', units: 10, transformed: 7, kept: 1 })], 'completed'), failed);
  assert.deepEqual(replyBlocks([start, poll('last', { status: 'running', units: 8, unitsDone: 9 })], 'running'), failed);
  assert.deepEqual(replyBlocks([{ ...start, state: 'failed', result: { status: 'nothing_to_transform' } }], 'completed'), failed);
  assert.deepEqual(replyBlocks([rewrite, poll('last', { status: 'failed' }, 'failed')], 'failed'), [{ type: 'transform', id: 'start', state: 'failed', language: null, sentence: 'Rewrite failed' }]);
  const stopped = [{ type: 'transform', id: 'start', state: 'stopped', language: 'Spanish', sentence: 'Translation stopped' }];
  assert.deepEqual(replyBlocks([start, poll('last', undefined, 'stopped')], 'stopped'), stopped);
  assert.deepEqual(replyBlocks([start, poll('last', { status: 'running', units: 8, unitsDone: 5 })], 'stopped'), stopped);
  // The answer ended for another reason, and the job with it.
  assert.deepEqual(replyBlocks([start], 'failed'), stopped);
});

test('a transformation the end of the answer cut short is stopped, not failed', () => {
  const stopped = [{ type: 'transform', id: 'start', state: 'stopped', language: 'Spanish', sentence: 'Translation stopped' }];
  const progress = poll('one', { status: 'running', units: 8, unitsDone: 2 });
  for (const status of ['turn_ended', 'cancelled']) {
    const last = poll('last', { status, message: 'Nothing was done.' }, 'failed');
    for (const reply of ['running', 'stopped', 'completed', 'failed'] as const) {
      assert.deepEqual(replyBlocks([start, progress, last], reply), stopped, `${status} in a ${reply} answer`);
    }
    assert.deepEqual(replyBlocks([{ ...start, state: 'failed', result: { status } }], 'stopped'), stopped);
    const stored = [start, progress, last].map(part => ({ ...part, result: storedToolResult(part) }));
    assert.deepEqual(replyBlocks(stored, 'stopped'), stopped);
  }
});

test('a refused poll leaves the job as the last answer left it', () => {
  const progress = poll('one', { status: 'running', units: 8, unitsDone: 2 });
  const running = { type: 'transform', id: 'start', state: 'running', language: 'Spanish', sentence: 'Translating the paper', percent: 25, unitsDone: 2, units: 8 };
  for (const refused of [{ status: 'invalid_arguments' }, { status: 'call_limit' }, { status: 'not_started' }, undefined, 'Tool call timed out.']) {
    assert.deepEqual(replyBlocks([start, progress, poll('bad', refused, 'failed')], 'running'), [running]);
  }
  const done = poll('last', { status: 'done', units: 8, transformed: 8, kept: 0 });
  assert.deepEqual(replyBlocks([start, done, poll('bad', { status: 'invalid_arguments' }, 'failed')], 'completed'), [
    { type: 'transform', id: 'start', state: 'done', language: 'Spanish', transformed: 8, kept: 0, sentence: 'Translated 8 parts.' },
  ]);
  // With no job started there is nothing to say failed.
  assert.deepEqual(replyBlocks([poll('first', { status: 'not_started' }, 'failed')], 'completed'), []);
});

test('a second transformation takes the row once it starts, and a refused one does not', () => {
  const failed = poll('last', { status: 'failed' }, 'failed');
  const second = { ...rewrite, id: 'second', result: { status: 'started', units: 4 } };
  assert.deepEqual(replyBlocks([start, failed, second], 'running'), [
    { type: 'transform', id: 'second', state: 'running', language: null, sentence: 'Rewriting the paper', percent: 0, unitsDone: 0, units: 4 },
  ]);
  const limit = { ...second, state: 'failed' as const, result: { status: 'transform_limit' } };
  assert.deepEqual(replyBlocks([start, failed, limit], 'running'), [
    { type: 'transform', id: 'start', state: 'failed', language: 'Spanish', sentence: 'Translation failed' },
  ]);
});

test('a corrected start and a busy refusal leave one job with its own progress', () => {
  const refused = { ...start, id: 'refused', state: 'failed' as const, result: { status: 'not_opened' } };
  const busy = { ...refused, id: 'busy', result: { status: 'busy' } };
  const parts = [refused, start, poll('last', { status: 'running', units: 8, unitsDone: 4 }), busy];
  assert.deepEqual(replyBlocks(parts, 'running'), [
    { type: 'transform', id: 'start', state: 'running', language: 'Spanish', sentence: 'Translating the paper', percent: 50, unitsDone: 4, units: 8 },
  ]);
});

test('a chat of an earlier PaperTok hides the passages its translation job delivered, and shows those the agent prepared', () => {
  const delivered = tool({ id: 'translation-1', server: 'papertok_reader', tool: 'prepare_reader_edit', result: { status: 'prepared', index: 1 } });
  const manual = { ...delivered, id: 'manual' };
  assert.deepEqual(replyBlocks([delivered, manual], 'completed'), [{ type: 'tool', part: manual }]);
});

test('editor summaries describe completed actions and preserve failed, running and stopped states', () => {
  const completed = [
    ['editor_open', 'source opened'], ['editor_read_file', 'file read'],
    ['editor_write_file', 'file saved'], ['editor_replace_text', 'text replaced'],
    ['editor_replace_lines', 'lines replaced'], ['editor_build', 'PDF built'], ['editor_show_in_reader', 'PDF selected for Reader'],
  ];
  for (const [name, summary] of completed) {
    assert.equal(toolSummary(tool({ server: 'papertok_reader', tool: name, ms: 1200 })), `${summary} · 1.2 s`);
  }
  const build = tool({ server: 'papertok_reader', tool: 'mcp__papertok_reader__editor_build', ms: 1200 });
  assert.equal(toolSummary({ ...build, state: 'failed' }), 'failed · 1.2 s');
  assert.equal(toolSummary({ ...build, state: 'running' }), 'running');
  assert.equal(toolSummary({ ...build, state: 'stopped' }), 'stopped');
  assert.equal(toolSummary({ ...build, server: 'another_server' }), '1.2 s');
  assert.equal(toolSummary({ ...build, summary: '1.2 s' }), 'PDF built · 1.2 s', 'old saved summaries acquire the editor description');
});

test('failed editor calls expose bounded diagnostics from their returned format', () => {
  const failed = tool({ server: 'papertok_reader', tool: 'editor_build', state: 'failed' });
  const message = 'The file changed. Read it again before editing.';
  const result = { status: 'error', message, source: 'Unrelated source content' };
  for (const value of [result, { structuredContent: result }, [{ type: 'text', text: JSON.stringify(result) }], message, [{ type: 'text', text: message }], { error: message }]) {
    assert.equal(editorToolFailure({ ...failed, result: value }), message);
  }
  assert.equal(editorToolFailure({ ...failed, result: { status: 'failed', log: 'Undefined control sequence.\nNo PDF produced.' } }), 'Undefined control sequence.\nNo PDF produced.');
  assert.equal(editorToolFailure({ ...failed, result: { log: `${'Earlier line\n'.repeat(500)}Undefined control sequence.` } })?.endsWith('Undefined control sequence.'), true);
  assert.ok(editorToolFailure({ ...failed, result: { log: 'x'.repeat(5000) } })!.length < 4100);
  assert.equal(editorToolFailure({ ...failed, result: { log: 'No PDF produced.', logTruncated: true } }), 'Earlier output omitted.\nNo PDF produced.');
  assert.equal(editorToolFailure(failed), 'No error details available.');
  assert.equal(editorToolFailure({ ...failed, state: 'done' }), null);
  assert.equal(editorToolFailure({ ...failed, server: 'another_server' }), null);
});

test('the highlights the agent made are read from its calls of the reader\'s tools, checked', () => {
  const mark = (fields: Partial<AgentToolPart>) => tool({ server: 'papertok_reader', tool: 'mcp__papertok_reader__highlight_passage', input: { quote: 'accuracy rose', color: 'teal' }, ...fields });
  const made = mark({ result: { structuredContent: { status: 'highlighted', id: 'h1a2b3c4d1f', section: '4 Results', text: 'Accuracy rose.' } } });
  assert.deepEqual(agentAnnotation(made), { status: 'highlighted', id: 'h1a2b3c4d1f', section: '4 Results', text: 'Accuracy rose.', quote: 'accuracy rose', color: 'teal', note: false });
  // What a stored chat keeps, so Go to and Undo work after a reload; the quote stays in the input.
  assert.deepEqual(storedToolResult(made), { status: 'highlighted', id: 'h1a2b3c4d1f', section: '4 Results', text: 'Accuracy rose.' });
  assert.deepEqual(agentAnnotation(mark({ tool: 'add_note', state: 'failed', result: [{ type: 'text', text: '{"status":"quote_not_found","message":"No passage."}' }] })),
    { status: 'quote_not_found', message: 'No passage.', quote: 'accuracy rose', color: 'teal', note: true });
  // An id that is not a highlight's, or an answer from nowhere, is not one to act on.
  assert.equal(agentAnnotation(mark({ result: { status: 'highlighted', id: '../users/x' } }))?.id, undefined);
  assert.equal(agentAnnotation(mark({ result: { status: 'deleted' } }))?.status, 'no_answer');
  assert.equal(agentAnnotation(mark({ state: 'running', result: undefined }))?.status, 'running');
  assert.equal(agentAnnotation(tool({ server: 'github', tool: 'highlight_passage' })), null);
  assert.equal(agentAnnotation(tool({ server: 'papertok_reader', tool: 'read_notes' })), null);
});

test('a passage highlighted and then given a note is one highlight to undo, and an undone or refused one is none', () => {
  const call = (id: string, name: string, status: string, highlight?: string, fields: Partial<AgentToolPart> = {}) =>
    tool({ id, server: 'papertok_reader', tool: name, result: { status, ...(highlight ? { id: highlight } : {}) }, ...fields });
  const parts = [
    call('a', 'highlight_passage', 'highlighted', 'h1a2b3c4d1f'),
    call('b', 'add_note', 'highlighted', 'h1a2b3c4d1f'),
    call('c', 'highlight_passage', 'highlighted', 'h9a2b3c4d1f', { undone: true }),
    call('d', 'highlight_passage', 'not_saved'),
    call('e', 'highlight_passage', 'highlighted', 'h5a2b3c4d1f'),
  ];
  assert.deepEqual([...undoableHighlights(parts)], [['h1a2b3c4d1f', ['a', 'b']], ['h5a2b3c4d1f', ['e']]]);
});

test('consecutive calls of one kind form a group, and text or a write ends it', () => {
  const search1 = tool({ id: 's1' });
  const search2 = tool({ id: 's2', tool: 'get_paper' });
  const lists = tool({ id: 'l1', tool: 'list_my_lists' });
  const create = tool({ id: 'c1', tool: 'create_list' });
  const search3 = tool({ id: 's3' });
  const read = tool({ id: 'f1', server: 'codex', tool: 'read_file' });
  const search4 = tool({ id: 's4', tool: 'find_open_access' });
  const blocks = replyBlocks([
    { type: 'text', text: 'Looking.' },
    search1, search2, lists, create, search3,
    { type: 'text', text: 'And the notes.' },
    read, search4,
  ], 'completed');
  assert.deepEqual(blocks, [
    { type: 'text', index: 0, part: { type: 'text', text: 'Looking.' } },
    { type: 'group', kind: 'papers', parts: [search1, search2] },
    { type: 'group', kind: 'account', parts: [lists] },
    { type: 'tool', part: create },
    { type: 'group', kind: 'papers', parts: [search3] },
    { type: 'text', index: 6, part: { type: 'text', text: 'And the notes.' } },
    { type: 'group', kind: 'files', parts: [read] },
    { type: 'group', kind: 'papers', parts: [search4] },
  ]);
});

test('two writes in a row stay two rows', () => {
  const list = tool({ id: 'c1', tool: 'create_list' });
  const add = tool({ id: 'c2', tool: 'add_papers_to_list' });
  assert.deepEqual(replyBlocks([list, add], 'completed'), [{ type: 'tool', part: list }, { type: 'tool', part: add }]);
});

test('source-write receipts distinguish confirmed saves from interrupted or untrusted calls', () => {
  const saved = tool({ server: 'papertok_reader', tool: 'editor_replace_text', result: { status: 'saved', path: 'main.tex', revision: 'a'.repeat(64), content: 'private source' } });
  assert.deepEqual(editorSourceWrite(saved), { saved: true, path: 'main.tex', revision: 'a'.repeat(64) });
  assert.deepEqual(storedToolResult(saved), { status: 'saved', path: 'main.tex', revision: 'a'.repeat(64) });
  assert.deepEqual(editorSourceWrite({ ...saved, state: 'stopped' }), { saved: false });
  assert.deepEqual(editorSourceWrite({ ...saved, result: undefined }), { saved: false });
  assert.deepEqual(editorSourceWrite({ ...saved, result: { status: 'saved', path: 'main.tex', revision: 'invalid' } }), { saved: false });
  assert.equal(editorSourceWrite({ ...saved, server: 'other' }), null);
  assert.equal(editorSourceWrite({ ...saved, tool: 'editor_read_file' }), null);
  assert.equal(storedToolResult({ ...saved, state: 'stopped' }), undefined);
});

test('PDF reconstruction tools group with editor tools and summarize cleanly', () => {
  const readPage = tool({ id: 'p1', server: 'papertok_reader', tool: 'editor_read_pdf_page', ms: 400, result: { page: 1 } });
  const cropFigure = tool({ id: 'f1', server: 'papertok_reader', tool: 'editor_crop_pdf_figure', ms: 200, result: { path: 'figures/fig-1.png' } });
  assert.equal(toolSummary(readPage), 'PDF page read · 0.4 s');
  assert.equal(toolSummary(cropFigure), 'figure cropped · 0.2 s');
  assert.deepEqual(replyBlocks([readPage, cropFigure], 'completed'), [
    { type: 'group', kind: 'editor', parts: [readPage, cropFigure] },
  ]);
});
