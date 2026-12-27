import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { figurePdfSource } from './figure-pdf-source.ts';

const source = 'https://ar5iv.labs.arxiv.org/html/2512.21046';
const pdf = () => new Response('%PDF-1.7', { headers: { 'content-type': 'application/pdf' } });

test('an ar5iv URL without a version requires confirmation of a single submission before downloading a PDF', async t => {
  let confirmed = false;
  const checks: string[] = [];
  const requested: string[] = [];
  mockDesktop(async (name: string, args: Record<string, unknown>) => {
    assert.equal(name, 'reader_single_submission');
    checks.push(String(args.sourceUrl));
    return confirmed;
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => { requested.push(url); return pdf(); });
  const doc = {};
  const { signal } = new AbortController();
  await assert.rejects(figurePdfSource(doc, source, signal), /exact PDF version/);
  await assert.rejects(figurePdfSource({}, 'https://other.example/html/2512.21046', signal), /exact PDF version/);
  assert.deepEqual(requested, []);
  confirmed = true;
  const [a, b] = await Promise.all([figurePdfSource(doc, source, signal), figurePdfSource(doc, source, signal)]);
  assert.deepEqual(checks, [source, source]);
  assert.deepEqual(requested, ['https://arxiv.org/pdf/2512.21046v1']);
  assert.equal(a.url, requested[0]);
  const copy = a.copyBytes();
  copy.fill(0);
  assert.equal(new TextDecoder().decode(b.copyBytes()), '%PDF-1.7');
});

test('one figure closing does not abort another, and a cancelled download can be retried', async t => {
  const calls: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (_: string, { signal }: { signal: AbortSignal }) => {
    calls.push(signal);
    if (calls.length > 1) return pdf();
    return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const doc = {};
  const a = new AbortController();
  const b = new AbortController();
  const first = figurePdfSource(doc, source + 'v1', a.signal);
  const second = figurePdfSource(doc, source + 'v1', b.signal);
  a.abort();
  assert.equal(calls[0].aborted, false);
  b.abort();
  assert.equal(calls[0].aborted, true);
  await Promise.all([assert.rejects(first), assert.rejects(second)]);
  await figurePdfSource(doc, source + 'v1', new AbortController().signal);
  assert.equal(calls.length, 2);
});
