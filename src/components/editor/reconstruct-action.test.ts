import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FullText } from '../../utils/full-text.ts';
import { loadReconstructAction } from '../../../tests/dom/component-modules.ts';

// Synthetic: a whole full text, short enough to pass to an agent.
const doc: FullText = {
  source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2401.00001v1', abstract: [],
  body: [{ t: 'p', children: [{ t: 'text', text: 'We study graphs.' }] }], references: [], notes: [], conversionErrors: 0,
};
const prepared = { project: { id: 'p1', rootFile: 'main.tex', files: [], source: 'reconstruction' }, figures: [], notice: 'Project ready.' };

/** The offer, against a Mac app whose preparation answers when `finish` is called. */
async function offer(t: TestContext) {
  let finish = () => {};
  mockDesktop(async (command: string) => {
    if (command === 'editor_set_account') return undefined;
    if (command === 'editor_prepare_reconstruction') return new Promise((resolve) => { finish = () => resolve(prepared); });
    throw `No stand-in for ${command}`;
  });
  const { ReconstructAction, latexEditor, close } = await loadReconstructAction();
  await latexEditor.setAccount('reader');
  t.after(async () => {
    cleanup();
    await close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const sent: string[] = [];
  const ready: (string | null)[] = [];
  const element = (blocked: string | null) => createElement(ReconstructAction, {
    scope: { uid: 'reader', paperKey: 'arxiv:2401.00001' },
    source: { title: 'A paper', doc, textFailed: false, blocked, agentName: 'Claude Code', send: prompt => sent.push(prompt), onRetryText() {}, onReadPaper() {} },
    onPrepared: (_result, notAsked) => ready.push(notAsked),
  });
  const view = render(element(null));
  fireEvent.click(screen.getByRole('button', { name: 'Create LaTeX with my agent' }));
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Create LaTeX' })); });
  return { view, element, sent, ready, finish: () => act(async () => { finish(); }) };
}

test('an editor closed while the project is prepared neither shows it nor asks the agent', async t => {
  const { view, sent, ready, finish } = await offer(t);
  view.unmount();
  await finish();
  assert.deepEqual(sent, []);
  assert.deepEqual(ready, []);
});

test('an agent that became busy while the project was prepared is not asked, and the editor says why', async t => {
  const { view, element, sent, ready, finish } = await offer(t);
  view.rerender(element('Your agent is answering. Try again when it has finished.'));
  await finish();
  assert.deepEqual(sent, []);
  assert.deepEqual(ready, ['Your agent is answering. Try again when it has finished.']);
});

test('a ready agent is asked once the project is prepared', async t => {
  const { sent, ready, finish } = await offer(t);
  await finish();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /source-material\.md/);
  assert.deepEqual(ready, [null]);
});
