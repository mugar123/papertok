import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { toast } from 'sonner';
import { forgetAccountToasts } from '../ui/toast.ts';
import { copyLink, INSTAGRAM_NOTE } from './share-targets.ts';

const link = { url: 'https://papertok.app/paper/2611.00024', method: 'clipboard', message: 'Link copied' };

test('distinct share copies stay stacked so hover can expand earlier copy notices', async t => {
  t.after(() => {
    toast.dismiss();
    Reflect.deleteProperty(navigator, 'clipboard');
  });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });

  await copyLink(link);
  await copyLink({ ...link, method: 'instagram', message: INSTAGRAM_NOTE });
  assert.deepEqual(
    toast.getToasts().map(item => 'title' in item && item.title),
    ['Link copied', INSTAGRAM_NOTE],
  );
});

test('a failed share stays dismissible until a new copy replaces it', async t => {
  t.after(() => {
    toast.dismiss();
    Reflect.deleteProperty(navigator, 'clipboard');
    Reflect.deleteProperty(document, 'execCommand');
  });
  const copied: string[] = [];
  let allowed = false;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (url: string) => {
      if (!allowed) throw new DOMException('Denied', 'NotAllowedError');
      copied.push(url);
    },
  } });
  Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
  const methods: string[] = [];
  const copy = () => copyLink({ ...link, onShared: method => methods.push(method) });

  await copy();
  const failure = toast.getToasts().at(-1);
  assert.ok(failure && 'type' in failure && failure.type === 'error');
  assert.equal(failure.closeButton, true);
  assert.equal(failure.duration, Infinity);
  assert.deepEqual(methods, []);

  allowed = true;
  await copy();
  await copy();
  assert.deepEqual(methods, ['clipboard', 'clipboard']);
  assert.deepEqual(copied, [link.url, link.url]);
  assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['Link copied']);

  allowed = false;
  await copy();
  assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['Could not copy the link']);
});

test('a pending paper share cannot notify or record a share for another account', async t => {
  t.after(() => {
    toast.dismiss();
    Reflect.deleteProperty(navigator, 'clipboard');
  });
  forgetAccountToasts('first');
  let done!: () => void;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: () => new Promise<void>(resolve => { done = resolve; }),
  } });
  const methods: string[] = [];
  const sharing = copyLink({ ...link, onShared: method => methods.push(method) });
  forgetAccountToasts('next');
  done();
  await sharing;
  assert.deepEqual(methods, []);
  assert.equal(toast.getToasts().length, 0);
});
