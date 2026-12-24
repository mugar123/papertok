import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { loadAgentTitleField } from '../../../tests/dom/component-modules.ts';

let app: Awaited<ReturnType<typeof loadAgentTitleField>>;
before(async () => {
  app = await loadAgentTitleField();
});
after(async () => app.close());
afterEach(cleanup);

/** The field inside a parent that, like the panel and the window, closes on an Escape that reaches it. */
function field({ value = 'Attention notes', save = () => Promise.resolve() }: { value?: string; save?: (next: string) => Promise<void> } = {}) {
  const saved: string[] = [];
  const escapes: string[] = [];
  render(createElement('div', { onKeyDown: (event: KeyboardEvent) => { if (event.key === 'Escape') escapes.push('closed'); } },
    createElement(app.TitleField, {
      value, label: 'Rename chat', maxLength: 120,
      onSave: (next: string) => {
        saved.push(next);
        return save(next);
      },
    })));
  return { saved, escapes, button: () => screen.getByRole('button', { name: `Rename chat: ${value}` }) };
}

test('the title at rest shows the whole name as its tooltip', () => {
  const name = 'Attention notes on the encoder, the decoder and every ablation in the appendix';
  const view = field({ value: name });
  assert.equal(view.button().title, name);
});

test('pressing the title turns it into a field holding it, and Enter saves the trimmed name', async () => {
  const view = field();
  fireEvent.click(view.button());
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rename chat' });
  assert.equal(input.value, 'Attention notes');
  assert.ok(document.activeElement === input);
  assert.equal(input.selectionStart, 0);
  assert.equal(input.selectionEnd, 'Attention notes'.length);
  assert.equal(input.maxLength, 120);

  fireEvent.change(input, { target: { value: '  Attention,   in short ' } });
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
  assert.deepEqual(view.saved, ['Attention, in short']);
  assert.equal(screen.queryByRole('textbox'), null);
  assert.ok(document.activeElement === view.button(), 'focus goes back to the title');
});

test('Escape puts the name back and goes no further than the field', () => {
  const view = field();
  fireEvent.click(view.button());
  const input = screen.getByRole('textbox', { name: 'Rename chat' });
  fireEvent.change(input, { target: { value: 'Something else' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  assert.deepEqual(view.saved, []);
  assert.deepEqual(view.escapes, [], 'the panel or window around it stays open');
  assert.ok(document.activeElement === view.button());
});

test('an empty or unchanged name saves nothing', () => {
  const view = field();
  fireEvent.click(view.button());
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '   ' } });
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  fireEvent.click(view.button());
  fireEvent.blur(screen.getByRole('textbox'));
  assert.deepEqual(view.saved, []);
  assert.ok(view.button());
});

test('while it saves the field is read-only, and a refused name gives the old one back', async () => {
  let refuse = () => {};
  const view = field({ save: () => new Promise((_resolve, reject) => { refuse = () => reject(new Error('agent/storage-failed')); }) });
  fireEvent.click(view.button());
  const input = screen.getByRole<HTMLInputElement>('textbox');
  fireEvent.change(input, { target: { value: 'Attention, renamed' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  assert.equal(input.readOnly, true);
  assert.equal(input.getAttribute('aria-busy'), 'true');
  await act(async () => { refuse(); });
  assert.equal(screen.queryByRole('textbox'), null);
  assert.equal(view.button().textContent, 'Attention notes');
});
