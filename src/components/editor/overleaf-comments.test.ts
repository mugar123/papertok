import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { toast } from 'sonner';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { loadOverleafComments } from '../../../tests/dom/component-modules.ts';

test('words typed while a reply is sent stay in its field after it went', async t => {
  let send = () => {};
  let refuse = false;
  mockDesktop(async (command: string) => {
    switch (command) {
      case 'editor_set_account': return undefined;
      case 'editor_overleaf_comments': return [{ id: 'th1', resolved: false, messages: [{ id: 'm1', content: 'Is eq. 3 right?', authorName: 'Ada', timestamp: Date.UTC(2026, 11, 2), mine: false }] }];
      case 'editor_overleaf_reply':
        if (refuse) throw 'The connection was lost.';
        return new Promise<void>((resolve) => { send = resolve; });
      default: throw `No stand-in for ${command}`;
    }
  });
  const { OverleafComments, latexEditor, close } = await loadOverleafComments();
  await latexEditor.setAccount('reader');
  t.after(async () => {
    cleanup();
    toast.dismiss();
    await close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  render(createElement(OverleafComments, { scope: { uid: 'reader', paperKey: 'arxiv:1' }, readOnly: false }));
  const field = await screen.findByLabelText<HTMLTextAreaElement>('Reply to Ada’s comment');
  fireEvent.change(field, { target: { value: 'Yes.' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reply' })); });
  fireEvent.change(field, { target: { value: 'Yes. See the appendix.' } });
  await act(async () => { send(); });
  assert.equal(field.value, 'Yes. See the appendix.');
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Reply sent to Overleaf'));
  assert.equal(screen.queryByText(/^Reply sent/), null);

  refuse = true;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reply' })); });
  assert.equal(field.value, 'Yes. See the appendix.');
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.type === 'error' && notice.title === 'The reply was not sent. The connection was lost.'));
  assert.equal(screen.queryByRole('alert'), null);
});
