import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentPart, AgentToolPart } from '../../models/agent-thread.ts';
import { replyRuns, stepWords, workSummary, type WorkRun } from './agent-runs.ts';

const url = 'https://papertok.app/lists/agent_4f2a';
const list = (paperCount: number) => ({ list: { id: 'agent_4f2a', name: 'Attention reading', paperCount, url } });
const call = (id: string, fields: Partial<AgentToolPart> = {}): AgentToolPart => ({
  type: 'tool', id, server: 'papertok', tool: 'search_papers', state: 'done', startedAt: 0, ms: 1200, result: { papers: [{}, {}] }, ...fields,
});
const work = (parts: AgentPart[], status: 'running' | 'completed' = 'completed') => replyRuns(parts, status).filter((run): run is WorkRun => run.type === 'work');
const outcomes = (parts: AgentPart[], status: 'running' | 'completed' = 'completed') => work(parts, status).flatMap(run => run.writes);

test('a list made and then filled by later calls is one outcome, with the latest count, undone by the call that made it', () => {
  const [made, ...rest] = outcomes([
    call('c1', { tool: 'create_list', result: list(1) }),
    call('a1', { tool: 'add_papers_to_list', result: list(3) }),
    call('a2', { tool: 'add_papers_to_list', result: list(5) }),
  ]);
  assert.deepEqual(rest, []);
  assert.equal(made.kind, 'list');
  assert.equal(made.madeBy, 'c1');
  assert.equal(made.undone, false);
  assert.deepEqual(made.write, { kind: 'list', id: 'agent_4f2a', name: 'Attention reading', path: '/lists/agent_4f2a', paperCount: 5, created: true });
});

test('a list filled after the answer has said something is still drawn once, with the latest count', () => {
  const made = outcomes([
    call('c1', { tool: 'create_list', result: list(1) }),
    { type: 'text', text: 'I made the list. Now the rest of the papers.' },
    call('s1'),
    call('a1', { tool: 'add_papers_to_list', result: list(4) }),
  ]);
  assert.equal(made.length, 1, 'one list, one outcome');
  assert.equal(made[0].write?.paperCount, 4);
  assert.equal(made[0].write?.created, true, 'the call that made it can still undo it');
});

test('a list being made is shown by the name it was asked for until its call answers', () => {
  const [making] = outcomes([call('c1', { tool: 'create_list', state: 'running', ms: undefined, result: undefined, input: { name: 'Attention reading' } })], 'running');
  assert.deepEqual([making.kind, making.name, making.write, making.madeBy], ['list', 'Attention reading', null, 'c1']);
});

test('what Undo deleted stays with the outcome, so it can be made again', () => {
  const removed = { name: 'Attention reading', papers: ['1706.03762'] };
  const [made] = outcomes([call('c1', { tool: 'create_list', result: list(1), undone: true, removed })]);
  assert.equal(made.undone, true);
  assert.deepEqual(made.removed, removed);
  const [plain] = outcomes([call('c1', { tool: 'create_list', result: list(1), undone: true })]);
  assert.equal('removed' in plain, false, 'an Undo that kept nothing offers nothing to make again');
});

test('a list the agent only added papers to is not one it made', () => {
  const [added] = outcomes([call('a1', { tool: 'add_papers_to_list', result: list(3) })]);
  assert.equal(added.write?.created, false);
});

test('a feed made by the agent is an outcome of its own beside the list', () => {
  const feed = { feed: { id: 'f_91', name: 'Protein structure', url: 'https://papertok.app/feeds/f_91' } };
  const made = outcomes([call('c1', { tool: 'create_list', result: list(1) }), call('f1', { tool: 'create_feed', result: feed })]);
  assert.deepEqual(made.map(outcome => [outcome.kind, outcome.name, outcome.madeBy]), [['list', 'Attention reading', 'c1'], ['feed', 'Protein structure', 'f1']]);
});

test('the line of a finished stretch says each thing done once, in order, leaving out what failed', () => {
  const [run] = work([
    call('s1'), call('s2'), call('g1', { tool: 'get_paper' }),
    call('x1', { tool: 'find_similar_papers', state: 'failed' }),
    call('c1', { tool: 'create_list', result: list(2) }),
  ]);
  assert.equal(workSummary(run), 'Searched papers, looked up a paper and created a list');
});

test('PDF page reads and figure crops have clear step labels and collapse cleanly in the work summary', () => {
  const page1 = call('p1', { server: 'papertok_reader', tool: 'editor_read_pdf_page', input: { page: 1 }, result: { page: 1 } });
  const page2 = call('p2', { server: 'papertok_reader', tool: 'editor_read_pdf_page', input: { page: 2 }, result: { page: 2 } });
  const crop1 = call('c1', { server: 'papertok_reader', tool: 'editor_crop_pdf_figure', input: { page: 2, id: 'fig-1' }, result: { path: 'figures/fig-1.png' } });
  const crop1Retry = call('c2', { server: 'papertok_reader', tool: 'editor_crop_pdf_figure', input: { page: 2, id: 'fig-1' }, result: { path: 'figures/fig-1.png' } });
  const edit = call('w1', { server: 'papertok_reader', tool: 'editor_write_file', input: { path: 'main.tex', content: 'x' }, result: { status: 'saved', path: 'main.tex', revision: 'a'.repeat(64) } });
  const build = call('b1', { server: 'papertok_reader', tool: 'editor_build', result: { success: true } });
  assert.deepEqual(stepWords(page1), { now: 'Reading PDF page 1', done: 'Read PDF page 1' });
  assert.deepEqual(stepWords(crop1), { now: 'Cropping figure fig-1', done: 'Cropped figure fig-1' });
  const [run] = work([page1, page2, crop1, crop1Retry, edit, build]);
  assert.equal(workSummary(run), 'Read 2 PDF pages, cropped 1 figure, edited 1 file and built the PDF');
});
