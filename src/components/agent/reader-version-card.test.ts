import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadReaderVersionCard } from '../../../tests/dom/component-modules.ts';
import type { ReaderChange, ReaderOffer } from '../../services/agent-session.ts';
import type { EditorPublicationCode } from '../../models/latex-editor.ts';

let app: Awaited<ReturnType<typeof loadReaderVersionCard>>;
before(async () => {
  app = await loadReaderVersionCard();
});
after(async () => app.close());
afterEach(cleanup);

const EXPLANATION: ReaderOffer = {
  kind: 'explanation', title: 'Section 3 in plain words', section: '3 Results', markdown: 'It works.', expectedRootFile: 'main.tex',
  insertion: { path: 'main.tex', expectedRevision: 'a'.repeat(64), oldText: 'Text.', side: 'after', level: 1 },
  replyId: 'r1', chatId: 'chat-1', projectId: 'none', paperKey: 'YXJ4aXY6MTcwNi4wMzc2Mg', agent: 'claude', status: 'asking',
};
// A translation's text is its prepared passages: its answer does not show it.
const TRANSLATION: ReaderOffer = {
  kind: 'translation', title: 'Spanish translation of section 3', expectedRootFile: 'main.tex',
  edits: [{ path: 'main.tex', expectedRevision: 'a'.repeat(64), oldText: 'Hello.', newText: 'Hola.' }],
  replyId: 'r2', chatId: 'chat-1', projectId: 'none', paperKey: 'YXJ4aXY6MTcwNi4wMzc2Mg', agent: 'codex', status: 'asking',
};

/** Words that change in place leave over a few frames: wait until every control says one thing. */
const settled = (card: HTMLElement) => waitFor(() => {
  assert.ok([...card.querySelectorAll('.ag-swap')].every(swap => swap.childElementCount <= 1));
});
const labels = (card: HTMLElement) => within(card).queryAllByRole('button').map(button => button.textContent);
/** What the card says aloud: its alerts that have something to say. */
const alerts = (card: HTMLElement) => within(card).queryAllByRole('alert').filter(alert => alert.textContent);
/** The plan of publication steps, for the eye, and what state each step is in. */
const plan = (card: HTMLElement) => {
  const list = card.querySelector<HTMLElement>('.ag-plan');
  assert.ok(list);
  return { list, steps: () => [...list.children].map(step => step.getAttribute('data-state')), folded: () => list.closest('[inert]') !== null };
};

/** The card under a reply, with the message field focused as when an answer ends while the reader types. */
function shown(answers: string[], left: string[]) {
  const onAnswer = (replyId: string, choice: string) => { answers.push(`${replyId} ${choice}`); };
  const onLeave = () => { left.push('left'); };
  const field = document.createElement('textarea');
  document.body.append(field);
  field.focus();
  const view = render(createElement(app.Card, { offer: null, onAnswer, onLeave }));
  assert.equal(view.container.childElementCount, 0, 'a reply that offered nothing has no card');
  view.rerender(createElement(app.Card, { offer: EXPLANATION, onAnswer, onLeave }));
  return { view, onAnswer, onLeave, field, card: screen.getByRole('group', { name: 'Section 3 in plain words' }) };
}

test('the version is offered in the chat, under its answer, without taking the focus or covering the page', () => {
  const answers: string[] = [];
  const { view, field, card } = shown(answers, []);
  assert.equal(document.activeElement, field, 'typing goes on in the message field');
  assert.ok(view.container.contains(card), 'the card is in the conversation, not in a portal');
  assert.equal(screen.queryByRole('alertdialog'), null);
  assert.equal(screen.queryByRole('dialog'), null);
  assert.ok(card.textContent?.includes('For My version'));
  assert.ok(card.textContent?.includes('Adds a paragraph credited to Claude Code in My version. Original stays as published.'));
  // The choice, first the one that adds, then the one that keeps the text where it is.
  assert.deepEqual(labels(card), ['Add to Reader', 'Keep in chat']);
});

test('a version its answer does not show is discarded rather than kept in the chat', () => {
  const pressed: string[] = [];
  const onAnswer = (replyId: string, choice: string) => { pressed.push(`${replyId} ${choice}`); };
  const view = render(createElement(app.Card, { offer: TRANSLATION, onAnswer, onLeave() {} }));
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  assert.deepEqual(labels(card), ['Add to Reader', 'Discard']);
  fireEvent.click(within(card).getByRole('button', { name: 'Discard' }));
  assert.deepEqual(pressed, ['r2 chat']);
  // Refused, it is not said to stay in the chat.
  view.rerender(createElement(app.Card, { offer: { ...TRANSLATION, status: 'failed', failure: { code: 'source_unsupported' } }, onAnswer, onLeave() {} }));
  assert.deepEqual(alerts(card).map(alert => alert.textContent), ['This paper’s LaTeX source cannot be changed safely in the Reader. My version is unchanged.']);
  assert.deepEqual(labels(card), ['Discard']);
  // Once it is in My version there is nothing to discard: the question is dismissed.
  for (const code of ['not_shown', 'already_added'] as const) {
    view.rerender(createElement(app.Card, { offer: { ...TRANSLATION, status: 'failed', failure: { code } }, onAnswer, onLeave() {} }));
    assert.equal(labels(card).at(-1), 'Dismiss', `${code}: a version already in My version is not offered as one to discard`);
  }
  fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }));
  assert.deepEqual(pressed, ['r2 chat', 'r2 chat']);
});

test('a translation or a rewrite says it replaces the text it covers', () => {
  const view = render(createElement(app.Card, { offer: TRANSLATION, onAnswer() {}, onLeave() {} }));
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  assert.ok(card.textContent?.includes('For My version'));
  assert.ok(card.textContent?.includes('Replaces the text it covers in My version. Original stays as published.'));
  view.rerender(createElement(app.Card, { offer: { ...TRANSLATION, kind: 'rewrite' }, onAnswer() {}, onLeave() {} }));
  assert.ok(card.textContent?.includes('For My version'));
  assert.ok(card.textContent?.includes('Replaces the text it covers in My version. Original stays as published.'));
});

test('Add to Reader and Keep in chat answer for the reply that wrote the version', () => {
  const answers: string[] = [];
  const { card } = shown(answers, []);
  fireEvent.click(within(card).getByRole('button', { name: 'Add to Reader' }));
  fireEvent.click(within(card).getByRole('button', { name: 'Keep in chat' }));
  assert.deepEqual(answers, ['r1 reader', 'r1 chat']);
});

test('while the text is added both buttons wait; a refusal is said in the card and can be tried again', async () => {
  const answers: string[] = [];
  const { view, onAnswer, onLeave, card } = shown(answers, []);
  view.rerender(createElement(app.Card, { offer: { ...EXPLANATION, status: 'adding' }, onAnswer, onLeave }));
  await settled(card);
  const adding = within(card).getByRole('button', { name: 'Adding…' });
  assert.equal(adding.getAttribute('aria-disabled'), 'true');
  assert.equal(adding.getAttribute('aria-busy'), 'true');
  assert.equal(within(card).getByRole('button', { name: 'Cancel' }).getAttribute('aria-disabled'), 'true');
  assert.equal(card.getAttribute('aria-busy'), 'true');
  fireEvent.click(adding);
  fireEvent.click(within(card).getByRole('button', { name: 'Cancel' }));
  assert.deepEqual(answers, []);

  view.rerender(createElement(app.Card, { offer: { ...EXPLANATION, status: 'failed', error: 'My version did not build, so the Reader is unchanged.' }, onAnswer, onLeave }));
  assert.deepEqual(alerts(card).map(alert => alert.textContent), ['My version did not build, so the Reader is unchanged.']);
  await settled(card);
  fireEvent.click(within(card).getByRole('button', { name: 'Try again' }));
  assert.deepEqual(answers, ['r1 reader']);
});

test('while the text is added the card says the step, and Cancel can stop it only while it is built', async () => {
  const pressed: string[] = [];
  const props = { onAnswer: (replyId: string, choice: string) => { pressed.push(`${replyId} ${choice}`); }, onCancel: (replyId: string) => { pressed.push(`${replyId} cancel`); }, onLeave() {} };
  const view = render(createElement(app.Card, { ...props, offer: EXPLANATION }));
  const card = screen.getByRole('group', { name: 'Section 3 in plain words' });
  const [primary, ghost] = within(card).getAllByRole('button');
  ghost.focus();
  const steps: Array<[Pick<ReaderOffer, 'stage' | 'cancelling'>, string, string, boolean]> = [
    [{}, 'Adding…', 'Cancel', false],
    [{ stage: 'compiling' }, 'Building the PDF…', 'Cancel', true],
    [{ stage: 'converting' }, 'Preparing Reader text…', 'Cancel', true],
    [{ stage: 'converting', cancelling: true }, 'Cancelling…', 'Cancelling…', false],
    [{ stage: 'saving' }, 'Adding to My version…', 'Cancel', false],
    [{ stage: 'showing' }, 'Showing it…', 'Cancel', false],
  ];
  for (const [patch, said, cancel, enabled] of steps) {
    view.rerender(createElement(app.Card, { ...props, offer: { ...EXPLANATION, status: 'adding', ...patch } }));
    await settled(card);
    assert.equal(within(card).getByRole('status').textContent, said);
    assert.equal(within(card).getByRole('button', { name: 'Adding…' }), primary);
    assert.equal(primary.getAttribute('aria-busy'), 'true');
    assert.equal(within(card).getByRole('button', { name: cancel }), ghost);
    assert.equal(ghost.getAttribute('aria-disabled') === 'true', !enabled);
    assert.equal(document.activeElement, ghost);
  }
  view.rerender(createElement(app.Card, { ...props, offer: { ...EXPLANATION, status: 'adding', stage: 'compiling' } }));
  fireEvent.click(ghost);
  assert.deepEqual(pressed, ['r1 cancel']);

  // Cancelled, the question is back, and focus stays on the button that is Keep in chat again.
  view.rerender(createElement(app.Card, { ...props, offer: EXPLANATION }));
  await settled(card);
  assert.equal(within(card).getByRole('button', { name: 'Keep in chat' }), ghost);
  assert.equal(document.activeElement, ghost);
  assert.equal(card.getAttribute('aria-busy'), null);
  fireEvent.click(ghost);
  assert.deepEqual(pressed, ['r1 cancel', 'r1 chat']);
});

test('the plan under the card counts the steps, waits while cancelling, and folds away once the version is added or refused', () => {
  const props = { onAnswer() {}, onCancel() {}, onLeave() {} };
  const view = render(createElement(app.Card, { ...props, offer: TRANSLATION }));
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  const { list, steps, folded } = plan(card);
  assert.equal(list.getAttribute('aria-hidden'), 'true', 'the status says the step; the plan is for the eye');
  assert.ok(folded(), 'asked, there is nothing to count');
  const counted: Array<[Pick<ReaderOffer, 'stage' | 'cancelling'>, string[]]> = [
    [{}, ['now', 'next', 'next']],
    [{ stage: 'compiling' }, ['now', 'next', 'next']],
    [{ stage: 'converting' }, ['done', 'now', 'next']],
    [{ stage: 'saving' }, ['done', 'done', 'now']],
    [{ stage: 'showing' }, ['done', 'done', 'done']],
  ];
  for (const [patch, expected] of counted) {
    view.rerender(createElement(app.Card, { ...props, offer: { ...TRANSLATION, status: 'adding', ...patch } }));
    assert.equal(folded(), false);
    assert.deepEqual(steps(), expected);
  }
  view.rerender(createElement(app.Card, { ...props, offer: { ...TRANSLATION, status: 'adding', stage: 'converting', cancelling: true } }));
  assert.deepEqual(steps(), ['done', 'now', 'next']);
  // Added, the card confirms the change and the plan is out of reach.
  view.rerender(createElement(app.Card, { ...props, offer: null, change: { changeId: 'c1', title: TRANSLATION.title, kind: 'translation', author: 'codex', status: 'ready', canUndo: true } }));
  assert.ok(folded());
  // Refused, nothing is counted any more.
  view.rerender(createElement(app.Card, { ...props, offer: { ...TRANSLATION, status: 'failed', failure: { code: 'build_failed' } } }));
  assert.ok(folded());
});

for (const [pdfOnlyPassages, noun, verb] of [[1, 'paragraph', 'is'], [4, 'paragraphs', 'are']] as const) {
  test(`only the confirmation names the ${pdfOnlyPassages} ${noun} only in the PDF`, async () => {
    const props = { onAnswer() {}, onLeave() {} };
    const view = render(createElement(app.Card, { ...props, offer: { ...TRANSLATION, pdfOnlyPassages } }));
    assert.ok(screen.getByText('Some paragraphs may appear only in the PDF of My version.'));
    const change: ReaderChange = {
      changeId: 'c1', chatId: TRANSLATION.chatId, replyId: TRANSLATION.replyId, paperKey: TRANSLATION.paperKey,
      title: TRANSLATION.title, kind: 'translation', author: 'codex', status: 'ready', canUndo: true, pdfOnlyPassages,
    };
    view.rerender(createElement(app.Card, { ...props, offer: null, change }));
    assert.ok(screen.getByText(`It is in My version. ${pdfOnlyPassages} ${noun} ${verb} only in its PDF. Original stays as published.`));
    await settled(screen.getByRole('group', { name: TRANSLATION.title }));
    assert.ok(screen.getByRole('button', { name: 'Undo' }));
  });
}

test('a version that may need the PDF counts two steps when conversion is skipped and has no change to go to', async () => {
  const props = { onAnswer() {}, onCancel() {}, onLeave() {} };
  const offer: ReaderOffer = { ...TRANSLATION, pdfOnly: true };
  const view = render(createElement(app.Card, { ...props, offer }));
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  assert.ok(within(card).getByText('Some paragraphs may appear only in the PDF of My version.'));
  const [primary] = within(card).getAllByRole('button');
  primary.focus();
  view.rerender(createElement(app.Card, { ...props, offer: { ...offer, status: 'adding', stage: 'compiling' } }));
  assert.equal(within(card).getByRole('status').textContent, 'Building the PDF…');
  assert.deepEqual(plan(card).steps(), ['now', 'next']);
  view.rerender(createElement(app.Card, { ...props, offer: { ...offer, status: 'adding', stage: 'saving' } }));
  assert.equal(within(card).getByRole('status').textContent, 'Adding to My version…');
  assert.deepEqual(plan(card).steps(), ['done', 'now']);
  // Added: the card says where it is, and focus that was on Add to Reader goes to Undo, the button left.
  const change = { changeId: 'c1', title: TRANSLATION.title, kind: 'translation' as const, author: 'codex' as const, status: 'ready' as const, canUndo: true, pdfOnly: true as const };
  view.rerender(createElement(app.Card, { ...props, offer: null, change }));
  assert.ok(within(card).getByText('It is in My version, shown as a PDF. Original stays as published.'));
  await settled(card);
  assert.deepEqual(labels(card), ['Undo']);
  assert.ok(document.activeElement === within(card).getByRole('button', { name: 'Undo' }), 'focus goes to Undo, the button left');
  // With nothing to undo either, the card has no button: focus that was on Undo stays on the card.
  view.rerender(createElement(app.Card, { ...props, offer: null, change: { ...change, canUndo: false, reason: 'A later change was made.' } }));
  assert.deepEqual(labels(card), []);
  assert.ok(document.activeElement === card, 'focus is on the card, not lost to the page');
});

test('a version added while a highlight has no place in the source says how many it left out', () => {
  const change = { changeId: 'c1', title: TRANSLATION.title, kind: 'translation' as const, author: 'codex' as const, status: 'ready' as const, canUndo: true };
  const view = render(createElement(app.Card, { offer: null, change: { ...change, unplacedHighlights: 2 }, onAnswer() {}, onLeave() {} }));
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  assert.ok(within(card).getByText('It replaced the text it covers in My version. Original stays as published. Built without 2 highlights that still need a place.'));
  view.rerender(createElement(app.Card, { offer: null, change, onAnswer() {}, onLeave() {} }));
  assert.ok(!card.textContent?.includes('Built without'), 'with every highlight placed, nothing is said to be left out');
  assert.ok(card.textContent?.includes('In My version'));
});

test('conversion counts even when the preview expected only a PDF', () => {
  // The paper was thought to have no Reader text, and its text is prepared after all.
  const props = { onAnswer() {}, onCancel() {}, onLeave() {} };
  render(createElement(app.Card, { ...props, offer: { ...TRANSLATION, pdfOnly: true, status: 'adding', stage: 'converting' } }));
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  assert.equal(within(card).getByRole('status').textContent, 'Preparing Reader text…');
  assert.deepEqual(plan(card).steps(), ['done', 'now', 'next']);
});

test('a paper found to have no Reader text while its version is added keeps the three steps it was counting', () => {
  const props = { onAnswer() {}, onCancel() {}, onLeave() {} };
  const view = render(createElement(app.Card, { ...props, offer: { ...TRANSLATION, status: 'adding', stage: 'converting' } }));
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  view.rerender(createElement(app.Card, { ...props, offer: { ...TRANSLATION, status: 'adding', stage: 'showing', pdfOnly: true } }));
  assert.deepEqual(plan(card).steps(), ['done', 'done', 'done']);
});

// What happened, what that leaves, and what can still be done about it.
const FAILURES: Array<[EditorPublicationCode, string, string | null, string[]]> = [
  ['source_unsupported', 'This paper’s LaTeX source cannot be changed safely in the Reader.', 'The text stays in this chat.', ['Keep in chat']],
  ['paper_does_not_build', 'This paper’s LaTeX source does not compile on this Mac.', 'My version cannot be built from it. The text stays in this chat.', ['Keep in chat']],
  ['build_failed', 'The paper did not compile with this change.', 'My version is unchanged.', ['Ask Claude Code to fix it', 'Keep in chat']],
  ['script_unsupported', 'This paper’s LaTeX setup cannot typeset this script.', 'My version is unchanged.', ['Ask Claude Code to fix it', 'Keep in chat']],
  ['conflict', 'The paper changed after this was prepared.', 'Nothing was replaced.', ['Ask Claude Code to prepare it again', 'Keep in chat']],
  ['limit', 'Building this version took too long.', 'My version is unchanged.', ['Try again', 'Keep in chat']],
  ['already_added', 'This version is already in My version.', 'The paper has changed since.', ['Keep in chat']],
  ['other', 'The native error, as the Mac app said it.', null, ['Try again', 'Keep in chat']],
  ['not_shown', 'The native error, as the Mac app said it.', null, ['Try again', 'Keep in chat']],
];

for (const [code, reason, outcome, buttons] of FAILURES) {
  test(`a ${code} failure says what happened and offers ${buttons.join(' and ')}`, () => {
    const pressed: string[] = [];
    render(createElement(app.Card, {
      offer: { ...EXPLANATION, status: 'failed', error: 'The native error, as the Mac app said it.', failure: { code } },
      onAnswer: (replyId: string, choice: string) => { pressed.push(`${replyId} ${choice}`); },
      onAskAgent: (replyId: string) => { pressed.push(`${replyId} ask`); },
      onLeave() {},
    }));
    const card = screen.getByRole('group', { name: 'Section 3 in plain words' });
    const said = alerts(card);
    assert.deepEqual(said.map(alert => alert.textContent), [outcome ? `${reason} ${outcome}` : reason]);
    assert.equal(within(said[0]).getByText(reason).tagName, 'STRONG', 'what happened comes first, apart from what it leaves');
    assert.ok(within(card).getByText(code === 'not_shown' ? 'Not shown' : 'Not added'), 'the line under the title says it is not in the Reader');
    const effect = within(card).queryByText(/Original stays as published/);
    assert.ok(!effect || effect.closest('[inert]'), 'the refusal takes the place of what adding would do');
    // Red is for a refusal the reader can still do something about.
    assert.equal(card.getAttribute('data-tone'), buttons.length > 1 ? 'fix' : null);
    assert.deepEqual(labels(card), buttons);
    assert.equal(within(card).queryByRole('figure'), null, 'with no detail from LaTeX there is nothing more to show');
    fireEvent.click(within(card).getAllByRole('button')[0]);
    const primary = buttons.length > 1 ? (buttons[0] === 'Try again' ? 'r1 reader' : 'r1 ask') : 'r1 chat';
    assert.deepEqual(pressed, [primary]);
  });
}

test('what LaTeX said is in plain view under the refusal, with the line it stopped at', () => {
  render(createElement(app.Card, {
    offer: { ...EXPLANATION, status: 'failed', error: 'Refused.', failure: { code: 'build_failed', detail: '! Undefined control sequence.\nl.42 Some text \\foo' } },
    onAnswer() {}, onAskAgent() {}, onLeave() {},
  }));
  const card = screen.getByRole('group', { name: 'Section 3 in plain words' });
  assert.equal(card.querySelector('details'), null, 'nothing has to be unfolded to read it');
  const problem = within(card).getByRole('figure');
  assert.equal(problem.closest('[inert], [hidden], [aria-hidden="true"]'), null, 'visible and reachable without any interaction');
  assert.ok(within(problem).getByText('\\foo is not a known command.'));
  assert.ok(within(problem).getByText('Line 42'));
  assert.equal(problem.querySelector('mark')?.textContent, '\\foo', 'the place it stopped is marked in its line');
  assert.ok(problem.textContent?.includes('Some text \\foo'));
  assert.ok(!alerts(card).some(alert => alert.contains(problem)), 'the alert says only what happened');
});

test('what LaTeX said that cannot be read as an error is shown as it is, in a box the keyboard can scroll', () => {
  render(createElement(app.Card, {
    offer: { ...EXPLANATION, status: 'failed', error: 'Refused.', failure: { code: 'build_failed', detail: 'Emergency stop.\nNo pages of output.' } },
    onAnswer() {}, onAskAgent() {}, onLeave() {},
  }));
  const card = screen.getByRole('group', { name: 'Section 3 in plain words' });
  const log = within(card).getByRole('region', { name: 'LaTeX error' });
  assert.equal(log.textContent, 'Emergency stop.\nNo pages of output.');
  assert.equal(log.tabIndex, 0);
  assert.equal(log.closest('[inert]'), null);
});

test('a failure asked again when its chat is reopened says why without announcing it again', () => {
  const failure = { code: 'build_failed' as const, detail: '! Undefined control sequence.' };
  const view = render(createElement(app.Card, { offer: { ...EXPLANATION, status: 'failed', failure, restored: true }, onAnswer() {}, onAskAgent() {}, onLeave() {} }));
  const card = screen.getByRole('group', { name: 'Section 3 in plain words' });
  assert.ok(within(card).getByText('The paper did not compile with this change.'));
  assert.deepEqual(alerts(card), [], 'said when it happened, not each time the chat opens');
  assert.deepEqual(labels(card), ['Ask Claude Code to fix it', 'Keep in chat']);
  // Tried again and refused again, the new refusal is said.
  view.rerender(createElement(app.Card, { offer: { ...EXPLANATION, status: 'adding' }, onAnswer() {}, onAskAgent() {}, onLeave() {} }));
  view.rerender(createElement(app.Card, { offer: { ...EXPLANATION, status: 'failed', failure }, onAnswer() {}, onAskAgent() {}, onLeave() {} }));
  assert.equal(alerts(card)[0]?.firstElementChild?.textContent, 'The paper did not compile with this change.');
});

test('Ask the agent waits, saying why as the message field does, while the agent cannot be asked', async () => {
  const asked: string[] = [];
  const reason = 'Sign in to Claude Code to ask about this paper';
  const element = (failure: { code: EditorPublicationCode }, askUnavailable: string | null) => createElement(app.Card, {
    offer: { ...EXPLANATION, status: 'failed', error: 'Refused.', failure },
    onAnswer: (replyId: string, choice: string) => { asked.push(`${replyId} ${choice}`); },
    onAskAgent: (replyId: string) => { asked.push(`${replyId} ask`); },
    askUnavailable,
    onLeave() {},
  });
  const view = render(element({ code: 'build_failed' }, reason));
  const card = screen.getByRole('group', { name: 'Section 3 in plain words' });
  const ask = within(card).getByRole('button', { name: 'Ask Claude Code to fix it' });
  assert.equal(ask.getAttribute('aria-disabled'), 'true');
  ask.focus();
  assert.equal(document.activeElement, ask, 'it stays in reach of the keyboard');
  const said = within(card).getByText(reason);
  assert.equal(ask.getAttribute('aria-describedby'), said.id);
  fireEvent.click(ask);
  assert.deepEqual(asked, []);

  // Once the agent can be asked, the same button sends the request.
  view.rerender(element({ code: 'build_failed' }, null));
  assert.equal(within(card).getByRole('button', { name: 'Ask Claude Code to fix it' }), ask);
  assert.equal(ask.getAttribute('aria-disabled') === 'true', false);
  assert.equal(ask.getAttribute('aria-describedby'), null);
  assert.equal(within(card).queryByText(reason), null);
  fireEvent.click(ask);
  assert.deepEqual(asked, ['r1 ask']);

  // Try again needs no agent.
  view.rerender(element({ code: 'limit' }, reason));
  await settled(card);
  const retry = within(card).getByRole('button', { name: 'Try again' });
  assert.equal(retry.getAttribute('aria-disabled') === 'true', false);
  assert.equal(within(card).queryByText(reason), null);
  fireEvent.click(retry);
  assert.deepEqual(asked, ['r1 ask', 'r1 reader']);
});

test('a source that cannot be changed safely offers no Try again', async () => {
  const { view, onAnswer, onLeave, card } = shown([], []);
  const add = within(card).getByRole('button', { name: 'Add to Reader' });
  add.focus();
  view.rerender(createElement(app.Card, { offer: { ...EXPLANATION, status: 'adding' }, onAnswer, onLeave }));
  view.rerender(createElement(app.Card, { offer: { ...EXPLANATION, status: 'failed', error: 'Refused.', failure: { code: 'source_unsupported' } }, onAnswer, onLeave }));
  await settled(card);
  assert.equal(within(card).queryByRole('button', { name: 'Try again' }), null);
  assert.deepEqual(labels(card), ['Keep in chat']);
  // The button that was pressed went: the focus is on the one that stays.
  assert.equal(document.activeElement, within(card).getByRole('button', { name: 'Keep in chat' }));
});

test('a translation with multiple source edits leaves the passage count open', () => {
  const edit = TRANSLATION.kind === 'translation' ? TRANSLATION.edits[0] : null;
  assert.ok(edit);
  render(createElement(app.Card, { offer: { ...TRANSLATION, edits: [edit, { ...edit, oldText: 'World.\n\nAnother paragraph.' }, { ...edit, oldText: 'Again.' }] }, onAnswer() {}, onLeave() {} }));
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  assert.ok(card.textContent?.includes('Replaces the text it covers in My version. Original stays as published.'));
  assert.ok(!/\d+ (passages|paragraphs)/.test(card.textContent ?? ''), 'no count is promised before the passages are known');
});

test('once the session lets the offer go its actions fold out of reach, and focus on it goes on', () => {
  const left: string[] = [];
  const { view, onAnswer, onLeave, card } = shown([], left);
  const keep = within(card).getByRole('button', { name: 'Keep in chat' });
  keep.focus();
  view.rerender(createElement(app.Card, { offer: null, onAnswer, onLeave }));
  assert.ok(within(card).getAllByRole('button').every(button => button.closest('[inert]')), 'nothing in it can be pressed any more');
  // It still shows the version while it folds.
  assert.ok(card.textContent?.includes('Section 3 in plain words'));
  assert.deepEqual(left, ['left']);
});

test('a card that goes while the reader types elsewhere leaves the focus where it is', () => {
  const left: string[] = [];
  const { view, onAnswer, onLeave, field } = shown([], left);
  view.rerender(createElement(app.Card, { offer: null, onAnswer, onLeave }));
  assert.deepEqual(left, []);
  assert.equal(document.activeElement, field);
});

type Change = NonNullable<Parameters<typeof app.Card>[0]['change']>;
const ADDED: Change = { changeId: 'change-1', title: 'Spanish translation of section 3', kind: 'translation', author: 'codex', status: 'ready', canUndo: true };

/** The card confirming a change, with what Go to change, Undo and Add to Reader were pressed for, and how. */
function confirmed(change: Change, offer: ReaderOffer | null = null) {
  const pressed: string[] = [];
  const how = (withPointer?: boolean) => (withPointer ? 'pointer' : 'keys');
  const props = {
    onAnswer: (replyId: string, choice: string, withPointer?: boolean) => { pressed.push(`${choice} ${replyId} ${how(withPointer)}`); },
    onLeave() {},
    onGoTo: (id: string, withPointer: boolean) => { pressed.push(`go to ${id} ${how(withPointer)}`); },
    onUndo: (id: string, withPointer: boolean) => { pressed.push(`undo ${id} ${how(withPointer)}`); },
  };
  const view = render(createElement(app.Card, { offer, change, ...props }));
  const show = (next: Change | null, waiting = false) => view.rerender(createElement(app.Card, { offer: null, change: next, waiting, ...props }));
  return { view, pressed, show, card: screen.getByRole('group', { name: change.title }) };
}

test('once the Reader shows it, the same card confirms the change, and focus on Add to Reader is on Go to change', async () => {
  const { view, pressed, show, card } = confirmed(ADDED, TRANSLATION);
  const add = within(card).getByRole('button', { name: 'Add to Reader' });
  add.focus();
  view.rerender(createElement(app.Card, { offer: { ...TRANSLATION, status: 'adding' }, change: ADDED, onAnswer() {}, onLeave() {} }));
  show(ADDED);
  await settled(card);
  assert.ok(card.isConnected, 'the question becomes the confirmation in its place');
  assert.ok(card.textContent?.includes('In My version'));
  assert.deepEqual(labels(card), ['Go to change', 'Undo']);
  assert.equal(within(card).getByRole('button', { name: 'Go to change' }), add);
  assert.equal(document.activeElement, add);
  // A key press reaches the button as a click with no count; a pointer's counts one.
  fireEvent.click(within(card).getByRole('button', { name: 'Go to change' }));
  fireEvent.click(within(card).getByRole('button', { name: 'Undo' }), { detail: 1 });
  assert.deepEqual(pressed, ['go to change-1 keys', 'undo change-1 pointer']);
});

for (const action of ['Undo', 'Go to change']) {
  test(`withdrawing only ${action} moves focus to the remaining action`, () => {
    const { card, show } = confirmed(ADDED);
    within(card).getByRole('button', { name: action }).focus();
    const next = { ...ADDED, canReveal: action === 'Undo', canUndo: action !== 'Undo' };
    show(next);
    const remaining = within(card).getByRole('button', { name: action === 'Undo' ? 'Go to change' : 'Undo' });
    assert.ok(document.activeElement === remaining);
  });
}

test('losing both Reader actions keeps focus on the card until a fresh report', () => {
  const { card, show } = confirmed(ADDED);
  within(card).getByRole('button', { name: 'Go to change' }).focus();
  const unavailable = { ...ADDED, canReveal: false, canUndo: false };
  show(unavailable);
  assert.equal(within(card).queryAllByRole('button').length, 0);
  assert.ok(document.activeElement === card);
  show(ADDED);
  assert.deepEqual(labels(card), ['Go to change', 'Undo']);
});

test('Undo is offered only while the change can be taken back, and says why not when its owner does', () => {
  const { card, show } = confirmed({ ...ADDED, canUndo: false });
  assert.deepEqual(labels(card), ['Go to change']);
  assert.ok(card.textContent?.includes('This change cannot be undone from the chat.'));
  show({ ...ADDED, canUndo: false, reason: 'My version has changed since this was added.' });
  assert.ok(card.textContent?.includes('Original stays as published. My version has changed since this was added.'));
  assert.ok(!card.textContent?.includes('This change cannot be undone from the chat.'));
});

test('Undo says when it also takes back earlier edits', () => {
  const EARLIER = ' Undo also takes back the source edits made since the previous version.';
  const { card, show } = confirmed({ ...ADDED, includesEarlierEdits: true });
  assert.ok(card.textContent?.includes(`Original stays as published.${EARLIER}`));
  assert.deepEqual(labels(card), ['Go to change', 'Undo']);

  show(ADDED);
  assert.ok(!card.textContent?.includes(EARLIER.trim()), 'without earlier edits Undo takes back only this change');

  const reason = 'A later change has replaced this one.';
  show({ ...ADDED, includesEarlierEdits: true, canUndo: false, reason });
  assert.ok(card.textContent?.includes(`Original stays as published. ${reason}`));
  assert.ok(!card.textContent?.includes(EARLIER.trim()), 'with no Undo offered its reason is said instead');

  show({ ...ADDED, includesEarlierEdits: true, status: 'undoing' });
  assert.ok(!card.textContent?.includes(EARLIER.trim()), 'not while Undo is running');
  show({ ...ADDED, includesEarlierEdits: true, status: 'undone', canUndo: false });
  assert.ok(!card.textContent?.includes(EARLIER.trim()), 'nor once it is undone');
});

test('while the change is undone both buttons wait; a refusal is said in the card and Undo stays', async () => {
  const { pressed, show, card } = confirmed(ADDED);
  within(card).getByRole('button', { name: 'Undo' }).focus();
  show({ ...ADDED, status: 'undoing' });
  await settled(card);
  const undoing = within(card).getByRole('button', { name: 'Undoing…' });
  assert.equal(undoing.getAttribute('aria-disabled'), 'true');
  assert.equal(within(card).getByRole('button', { name: 'Go to change' }).getAttribute('aria-disabled'), 'true');
  assert.equal(card.getAttribute('aria-busy'), 'true');
  fireEvent.click(undoing);
  fireEvent.click(within(card).getByRole('button', { name: 'Go to change' }));
  assert.deepEqual(pressed, []);

  show({ ...ADDED, error: 'My version changed after this was added, so nothing was undone.' });
  assert.deepEqual(alerts(card).map(alert => alert.textContent), ['My version changed after this was added, so nothing was undone.']);
  await settled(card);
  assert.equal(document.activeElement, within(card).getByRole('button', { name: 'Undo' }));
});

test('an undone change stays in the chat as a record, and focus on Undo stays on the card', async () => {
  const { show, card } = confirmed(ADDED);
  within(card).getByRole('button', { name: 'Undo' }).focus();
  show({ ...ADDED, status: 'undoing' });
  show({ ...ADDED, status: 'undone', canUndo: false });
  await settled(card);
  assert.equal(within(card).queryAllByRole('button').length, 0, 'with no reply to add it from, nothing is offered');
  assert.ok(card.textContent?.includes('Removed from My version'));
  assert.ok(!card.textContent?.includes('In My version'));
  assert.equal(document.activeElement, card);
});

test('an undone change whose reply is known offers to add the same version again, and focus on Undo moves to it', async () => {
  const back: Change = { ...ADDED, replyId: 'r2' };
  const { pressed, show, card } = confirmed(back);
  within(card).getByRole('button', { name: 'Undo' }).focus();
  show({ ...back, status: 'undoing' });
  show({ ...back, status: 'undone', canUndo: false });
  await settled(card);
  const again = within(card).getByRole('button', { name: 'Add to Reader' });
  assert.deepEqual(labels(card), ['Add to Reader']);
  assert.equal(again.closest('[inert]'), null);
  assert.equal(document.activeElement, again, 'the focus was on Undo, which went');
  assert.ok(card.textContent?.includes('Removed from My version'));
  fireEvent.click(again);
  fireEvent.click(again, { detail: 1 });
  assert.deepEqual(pressed, ['reader r2 keys', 'reader r2 pointer'], 'asked for the reply that wrote it, saying how it was pressed');
  // While an answer is written or another version goes in, it waits.
  show({ ...back, status: 'undone', canUndo: false }, true);
  assert.equal(again.getAttribute('aria-disabled'), 'true');
  fireEvent.click(again);
  assert.equal(pressed.length, 2);
});

test('an Undo pressed while the reader types elsewhere leaves the focus where it is', () => {
  const { show } = confirmed({ ...ADDED, replyId: 'r2' });
  const field = document.createElement('textarea');
  document.body.append(field);
  field.focus();
  show({ ...ADDED, replyId: 'r2', status: 'undoing' });
  show({ ...ADDED, replyId: 'r2', status: 'undone', canUndo: false });
  assert.equal(document.activeElement, field);
});

test('a change made from the Editor is confirmed with no question before it, and says only what it changed', () => {
  const edits: Change = { changeId: 'change-2', title: 'Your edits', kind: 'edit', author: 'reader', status: 'ready', canUndo: true };
  const { show, card } = confirmed(edits);
  assert.ok(card.textContent?.includes('In My version'));
  assert.ok(!card.textContent?.includes('For My version'), 'it is not offered, only confirmed');
  assert.deepEqual(labels(card), ['Go to change', 'Undo']);
  show({ ...edits, status: 'undone', canUndo: false });
  assert.ok(card.textContent?.includes('Removed from My version'));
  assert.equal(within(card).queryByRole('button', { name: 'Add to Reader' }), null, 'no reply wrote it, so none adds it again');
});

test('a change the Reader could not show says why, and can still be undone', () => {
  const { card } = confirmed({ changeId: 'change-3', title: 'Notes from the agent', kind: 'notes', author: 'claude', status: 'ready', canUndo: true, error: 'The Reader could not show this version. Build the source again.' });
  assert.ok(card.textContent?.includes('Notes updated'));
  assert.ok(card.textContent?.includes('Open the Notes panel'));
  assert.ok(!card.textContent?.includes('in My version'));
  assert.deepEqual(alerts(card).map(alert => alert.textContent), ['The Reader could not show this version. Build the source again.']);
  assert.deepEqual(labels(card), ['Go to change', 'Undo']);
});

test('a change the session lets go folds its actions away, and focus on it goes on', () => {
  const left: string[] = [];
  const view = render(createElement(app.Card, { offer: null, change: ADDED, onAnswer() {}, onLeave: () => { left.push('left'); } }));
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  within(card).getByRole('button', { name: 'Go to change' }).focus();
  view.rerender(createElement(app.Card, { offer: null, change: null, onAnswer() {}, onLeave: () => { left.push('left'); } }));
  assert.ok(within(card).getAllByRole('button').every(button => button.closest('[inert]')), 'nothing in it can be pressed any more');
  assert.ok(card.textContent?.includes('Spanish translation of section 3'), 'it still shows the change while it folds');
  assert.deepEqual(left, ['left']);
});

test('Add to Reader says how it was pressed, so the Reader can answer a key press at once', () => {
  const pressed: string[] = [];
  const onAnswer = (replyId: string, choice: string, withPointer?: boolean) => { pressed.push(`${replyId} ${choice} ${withPointer ? 'pointer' : 'keys'}`); };
  render(createElement(app.Card, { offer: EXPLANATION, onAnswer, onLeave() {} }));
  const card = screen.getByRole('group', { name: 'Section 3 in plain words' });
  fireEvent.click(within(card).getByRole('button', { name: 'Add to Reader' }));
  fireEvent.click(within(card).getByRole('button', { name: 'Add to Reader' }), { detail: 1 });
  fireEvent.click(within(card).getByRole('button', { name: 'Keep in chat' }), { detail: 1 });
  assert.deepEqual(pressed, ['r1 reader keys', 'r1 reader pointer', 'r1 chat pointer']);
});

test('a step taken with the pointer lets the card unfold; one taken from the keyboard changes it at once', () => {
  const pointer = confirmed(ADDED, TRANSLATION);
  assert.ok(pointer.card.hasAttribute('data-instant'), 'a card that arrives showing a step does not play it');
  fireEvent.click(within(pointer.card).getByRole('button', { name: 'Add to Reader' }), { detail: 1 });
  assert.equal(pointer.card.hasAttribute('data-instant'), false);
  pointer.view.rerender(createElement(app.Card, { offer: { ...TRANSLATION, status: 'adding' }, change: ADDED, onAnswer() {}, onLeave() {} }));
  pointer.show(ADDED);
  assert.equal(pointer.card.hasAttribute('data-instant'), false, 'the change it led to unfolds too');
  // The second button, Undo once its words have settled.
  const undo = within(pointer.card).getAllByRole('button').at(-1);
  assert.ok(undo);
  fireEvent.click(undo);
  assert.ok(pointer.card.hasAttribute('data-instant'), 'Undo from the keyboard');
  cleanup();
  const keys = confirmed(ADDED, TRANSLATION);
  fireEvent.click(within(keys.card).getByRole('button', { name: 'Add to Reader' }));
  assert.ok(keys.card.hasAttribute('data-instant'));
  // A change confirmed with no press here, as one from the Editor, simply appears.
  cleanup();
  const edits = confirmed({ changeId: 'change-2', title: 'Your edits', kind: 'edit', author: 'reader', status: 'ready', canUndo: true });
  assert.ok(edits.card.hasAttribute('data-instant'));
});

test('a partial addition that goes straight to saving has two steps and no jump without a destination', async () => {
  const props = { onAnswer() {}, onCancel() {}, onLeave() {} };
  const offer: ReaderOffer = { ...TRANSLATION, status: 'adding', stage: 'compiling', pdfOnlyPassages: 1 };
  const view = render(createElement(app.Card, { ...props, offer }));
  view.rerender(createElement(app.Card, { ...props, offer: { ...offer, stage: 'saving' } }));
  assert.equal(screen.getByRole('status').textContent, 'Adding to My version…');
  const card = screen.getByRole('group', { name: TRANSLATION.title });
  assert.deepEqual(plan(card).steps(), ['done', 'now']);
  const change = { changeId: 'c1', title: TRANSLATION.title, kind: 'translation' as const, author: 'codex' as const, status: 'ready' as const, canUndo: true, canReveal: false };
  view.rerender(createElement(app.Card, { ...props, offer: null, change }));
  await settled(card);
  assert.deepEqual(labels(card), ['Undo']);
});
