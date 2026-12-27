import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { loadAgentProse } from '../../../tests/dom/component-modules.ts';

let app: Awaited<ReturnType<typeof loadAgentProse>>;
before(async () => {
  app = await loadAgentProse();
});
after(async () => app.close());
afterEach(cleanup);

function answer(text: string, onOpen = () => {}, streaming = true) {
  return createElement(app.Prose, { text, streaming, accents: new Map(), opening: null, removed: new Set<string>(), onOpen });
}

test('focus follows the same occurrence when a standalone card turns into an inline link', () => {
  const kip = '[Kip](https://papertok.app/explorer/author/A321)';
  const source = kip + '\n\n' + kip;
  const view = render(answer(source));
  const links = () => view.getAllByRole('link', { name: 'Author: Kip' });
  links()[1].focus();
  view.rerender(answer(source + ' worked at Caltech.'));
  assert.ok(links()[1].closest('p'));
  assert.ok(document.activeElement === links()[1]);
  links()[0].focus();
  view.rerender(answer(source));
  assert.ok(document.activeElement === links()[0], 'another active link keeps focus');
  links()[1].focus();
  view.rerender(answer(kip + '\n\n[Another](https://papertok.app/explorer/author/A322) contributed.'));
  assert.ok(document.activeElement === document.body, 'a different destination cannot take focus');
});

test('the selected part of a pending URL survives completion without a final text delta', () => {
  const url = 'https://papertok.app/explorer/author/A321';
  const view = render(answer('- ' + url));
  const source = view.getByText(url).firstChild!;
  const selection = window.getSelection()!;
  const offset = url.indexOf('author');
  selection.setBaseAndExtent(source, offset + 6, source, offset);
  view.rerender(answer('- ' + url, undefined, false));
  assert.equal(selection.toString(), 'author');
  assert.ok(view.getByRole('link').contains(selection.anchorNode));
  assert.ok(selection.anchorOffset > selection.focusOffset);
});

test('an emphasised standalone link is a card and emphasis in a sentence stays inline', () => {
  const kip = '[Kip](https://papertok.app/explorer/author/A321)';
  const view = render(answer('- **' + kip + '**\n- _' + kip + '_\n\nSee **' + kip + '** for details.'));
  const links = view.getAllByRole('link', { name: 'Author: Kip' });
  assert.equal(links.length, 3);
  assert.ok(links[0].closest('.ag-result') && links[1].closest('.ag-result'));
  assert.ok(links[2].closest('p strong'));
  assert.ok(!links[2].closest('.ag-result'));
});

test('a backward selection stays on the same words while the paragraph streams', () => {
  const view = render(answer('This result is significant'));
  const node = view.getByText('This result is significant').firstChild!;
  const selection = window.getSelection()!;
  selection.setBaseAndExtent(node, 11, node, 5);
  view.rerender(answer('This result is significant in two trials.'));
  assert.ok(view.getByText('This result is significant in two trials.'));
  assert.equal(selection.toString(), 'result');
  assert.equal(selection.anchorOffset, 11);
  assert.equal(selection.focusOffset, 5);
});

test('a labelled result reserves a row while the link arrives and never exposes a partial address', () => {
  const source = "**List:** [References: Spatial EPR](https://papertok.app/lists/ref";
  const view = render(answer(source));
  assert.equal(view.queryByRole('link'), null);
  assert.equal(view.container.textContent?.includes('papertok.app'), false);
  assert.ok(view.container.querySelector('[data-pending]'));
  view.rerender(answer(source + "). It's private."));
  const link = view.getByRole('link', { name: 'List: References: Spatial EPR', description: 'Private list' });
  assert.ok(!link.classList.contains('ag-link-inline'));
  assert.equal(view.container.querySelector('[data-pending]'), null);
  assert.equal(view.container.querySelectorAll('a').length, 1);
  assert.equal(link.textContent, 'References: Spatial EPR');
});

test('a bare profile result waits for the full author id while streaming', () => {
  const url = 'https://papertok.app/explorer/author/A12';
  const view = render(answer('- ' + url));
  assert.ok(!view.queryByRole('link'));
  view.rerender(answer('- ' + url + '3'));
  assert.ok(!view.queryByRole('link'));
  view.rerender(answer('- ' + url + '3 '));
  const link = view.getByRole('link');
  assert.equal(link.getAttribute('href'), url + '3');
  assert.ok(!link.classList.contains('ag-link-inline'));
});

test('profile results open in the app, mixed prose and modified clicks retain link behaviour', () => {
  const opened: string[] = [];
  const view = render(answer(
    'Author: [Kip](https://papertok.app/explorer/author/A321)\n\nHe worked at [Caltech](https://papertok.app/public/entity/institution/I321).',
    (...args: unknown[]) => { opened.push((args[0] as { path: string }).path); },
  ));
  const author = view.getByRole('link', { name: 'Author: Kip' });
  const institute = view.getByRole('link', { name: 'Institution: Caltech' });
  assert.ok(!author.classList.contains('ag-link-inline'));
  assert.ok(institute.classList.contains('ag-link-inline'));
  fireEvent.click(author, { detail: 0 });
  fireEvent.click(institute);
  const guard = (event: Event) => { assert.equal(event.defaultPrevented, false); event.preventDefault(); };
  document.addEventListener('click', guard);
  try {
    for (const key of ['metaKey', 'ctrlKey', 'altKey', 'shiftKey']) fireEvent.click(author, { [key]: true });
  } finally { document.removeEventListener('click', guard); }
  assert.deepEqual(opened, ['/explorer/author/A321', '/public/entity/institution/I321']);
});

test('a selected second occurrence stays selected when Markdown becomes a link or bold text', () => {
  for (const [start, suffix, target] of [
    ['See Particle Physics, then [Particle Physics', '](https://papertok.app/paper/1706.03762).', 'a'],
    ['- [Particle Physics](https://papertok.app/paper/1706.03762)\n- [Particle Physics', '](https://papertok.app/paper/2001.00001)', 'li:last-child a'],
    ['Read Particle Physics, especially **Particle Physics', '**.', 'strong'],
  ]) {
    const view = render(answer(start));
    const walker = document.createTreeWalker(view.container, window.NodeFilter.SHOW_TEXT);
    let found: Node | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.textContent?.includes('Particle Physics')) found = node;
    }
    assert.ok(found);
    const selection = window.getSelection()!;
    const from = found.textContent!.lastIndexOf('Particle Physics');
    selection.setBaseAndExtent(found, from + 16, found, from);
    view.rerender(answer(start + suffix));
    assert.equal(selection.toString(), 'Particle Physics');
    assert.ok(view.container.querySelector(target)?.contains(selection.focusNode));
    assert.ok(selection.anchorOffset > selection.focusOffset);
    view.unmount();
  }
});

test('a selection from a question into an arriving link stays across both messages', () => {
  const transcript = (text: string) => createElement('div', null, createElement('p', null, 'Which paper?'), answer(text));
  for (const start of ['See the [Particle Physics', '- [Particle Physics']) {
    const view = render(transcript(start));
    const question = view.getByText('Which paper?').firstChild!;
    const title = view.getByText(/Particle Physics/).firstChild!;
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(question, 6, title, title.textContent!.length);
    view.rerender(transcript(start + '](https://papertok.app/paper/1706.03762)'));
    assert.equal(selection.anchorNode, question);
    assert.equal(selection.anchorOffset, 6);
    assert.ok(view.getByRole('link').contains(selection.focusNode));
    assert.ok(selection.toString().endsWith('Particle Physics'));
    view.unmount();
  }
});

test('a drag within a paper title selects it while a click on the selected title or keyboard activation opens it', () => {
  let opened = 0;
  const view = render(answer('Read [UltraEP](https://papertok.app/paper/1706.03762).', () => { opened++; }));
  const link = view.getByRole('link', { name: 'Paper: UltraEP' });
  assert.equal(link.textContent, 'UltraEP');
  const range = document.createRange();
  range.selectNodeContents(view.getByText('UltraEP', { selector: '.scientific-text' }));
  const selection = window.getSelection()!;
  fireEvent.mouseDown(link, { clientX: 2 });
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent.click(link, { detail: 1, clientX: 21 });
  assert.equal(opened, 0);
  fireEvent.mouseDown(link, { clientX: 8 });
  fireEvent.click(link, { detail: 1, clientX: 8 });
  assert.equal(opened, 1);
  fireEvent.click(link, { detail: 0 });
  assert.equal(opened, 2);
  selection.removeAllRanges();
  fireEvent.click(link, { detail: 1 });
  assert.equal(opened, 3);
});

test('a pressed link hands over what it names and itself, so the reader can return to it', () => {
  const opened: unknown[][] = [];
  const view = render(answer(
    'Read [UltraEP](https://papertok.app/paper/1706.03762) from [Attention reading](https://papertok.app/lists/agent_4f2a).',
    (...handed: unknown[]) => { opened.push(handed); },
  ));
  const paper = view.getByRole('link', { name: 'Paper: UltraEP' });
  const list = view.getByRole('link', { name: 'List: Attention reading' });
  fireEvent.click(list, { detail: 0 });
  fireEvent.click(paper, { detail: 0 });
  assert.equal(opened.length, 2);
  assert.deepEqual(opened.map(([link]) => (link as { kind: string }).kind), ['list', 'paper']);
  assert.equal(opened[0][1], list);
  assert.equal(opened[1][1], paper);
});
