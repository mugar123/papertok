import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { loadInstitutionLink } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

let app: Awaited<ReturnType<typeof loadInstitutionLink>>;
before(async () => { app = await loadInstitutionLink(); });
after(async () => app.close());
afterEach(() => { cleanup(); toast.dismiss(); localStorage.clear(); });

const user = { uid: 'reader', email: 'reader@usal.es', emailVerified: true, getIdToken: async () => 'local-token' };
const notifications = () => toast.getToasts().flatMap(item => 'title' in item ? [item.title] : []);

function universityForm(value: object) {
  app.auth.currentUser = user;
  app.forgetAccountToasts(user.uid);
  render(createElement(app.AuthContext.Provider, { value }, createElement(app.InstitutionLink)));
}

test('an invalid university address remains a field error and linking confirms through Sonner', async () => {
  universityForm({ linkInstitution: async () => ({ name: 'Test University' }) });
  const field = screen.getByLabelText('University email');
  const submit = screen.getByRole('button', { name: 'Verify university email' });
  fireEvent.change(field, { target: { value: 'invalid' } });
  fireEvent.click(submit);
  const error = await screen.findByRole('alert');
  assert.equal(field.getAttribute('aria-describedby'), error.id);
  assert.deepEqual(notifications(), []);
  fireEvent.change(field, { target: { value: user.email } });
  fireEvent.click(submit);
  await waitFor(() => assert.deepEqual(notifications(), ['Institution linked.']));
  assert.ok(!screen.queryByText('Institution linked.'));
});

test('an unavailable registry gives a retry notice and leaves the address valid', async () => {
  universityForm({ linkInstitution: async () => { throw Object.assign(new Error(), { code: 'INSTITUTION_LOOKUP_UNAVAILABLE' }); } });
  const field = screen.getByLabelText('University email');
  fireEvent.change(field, { target: { value: user.email } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify university email' }));
  await waitFor(() => assert.deepEqual(notifications(), ['The institution registry could not be reached. Try again in a moment.']));
  assert.equal(field.getAttribute('aria-invalid'), null);
});

test('unlinking an institution confirms through Sonner', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ services: [] }));
  universityForm({ institution: { name: 'Example University', domain: 'example.edu' }, unlinkInstitution: async () => {} });
  fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
  await waitFor(() => assert.deepEqual(notifications(), ['Institution unlinked.']));
  assert.ok(!screen.queryByText('Institution unlinked.'));
});

for (const moveOn of [false, true]) {
  test(moveOn ? 'a library retry leaves focus on Unlink after the reader moves on' : 'the library heading takes focus when Retry disappears', async t => {
    const domain = moveOn ? 'left-button.edu' : 'on-button.edu';
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? new Response(null, { status: 503 }) : pending);
    universityForm({ institution: { name: 'Example University', domain } });
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const unlink = screen.getByRole('button', { name: 'Unlink' });
    retry.focus();
    fireEvent.click(retry);
    if (moveOn) unlink.focus();
    finish(Response.json({ services: [] }));
    await screen.findByText(/No access found/);
    const heading = screen.getByRole('heading', { name: 'Through your library' });
    assert.ok(document.activeElement === (moveOn ? unlink : heading));
  });
}

test('sending a verification email confirms once and keeps the inbox instructions with Cancel', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ sent: true }));
  universityForm({});
  const field = screen.getByLabelText('University email');
  fireEvent.change(field, { target: { value: 'reader@example.edu' } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify university email' }));
  const cancel = await screen.findByRole('button', { name: 'Cancel verification' });
  assert.deepEqual(notifications(), ['Verification email sent']);
  assert.ok(screen.getByText(/Check your university inbox/));
  assert.ok(field.hasAttribute('readonly'));
  fireEvent.click(cancel);
  assert.ok(!field.hasAttribute('readonly'));
  assert.ok(document.activeElement === field);
});

test('uncertain delivery keeps the next step beside the locked field without announcing a success', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 'INSTITUTION_VERIFICATION_UNCERTAIN' }, { status: 503 }));
  universityForm({});
  const field = screen.getByLabelText('University email');
  fireEvent.change(field, { target: { value: 'reader@example.edu' } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify university email' }));
  assert.ok(await screen.findByText(/We could not confirm delivery/));
  assert.deepEqual(notifications(), []);
  assert.ok(screen.getByRole('button', { name: 'Cancel verification' }));
  assert.ok(field.hasAttribute('readonly'));
  assert.equal(field.getAttribute('aria-invalid'), null);
});

test('library source links announce a new tab on web and your browser on desktop', async t => {
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    services: [{
      id: 'springer',
      name: 'Springer Nature',
      url: 'https://link.springer.com',
      publisher: 'Springer',
      ownPlatform: true,
    }],
  }));

  for (const desktop of [false, true]) {
    if (desktop) mockDesktop(() => null);
    else Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    universityForm({ institution: { name: 'Example University', domain: desktop ? 'desktop-lib.edu' : 'web-lib.edu' } });
    fireEvent.click(await screen.findByRole('button', { name: /Springer Nature/ }));
    const link = await screen.findByRole('link', {
      name: desktop ? /Springer Nature.*\(opens in your browser\)/ : /Springer Nature.*\(opens in a new tab\)/,
    });
    assert.equal(link.querySelector('.sr-only')?.textContent, desktop ? ' (opens in your browser)' : ' (opens in a new tab)');
    cleanup();
  }
});
