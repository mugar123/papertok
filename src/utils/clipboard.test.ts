import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { copyImage } from './clipboard.ts';

function imageClipboard(t: TestContext, source: Blob) {
  const events: string[] = [];
  const options = { width: 640, height: 480, decodeFails: false, contextMissing: false, encodingFails: false, status: 200 };
  let copied: Blob | undefined;
  let drawn: { width: number; height: number; source: string } | undefined;
  const png = new Blob(['encoded pixels'], { type: 'image/png' });
  class ImageItem {
    data: Record<string, Promise<Blob>>;
    constructor(data: Record<string, Promise<Blob>>) { this.data = data; }
  }
  class ImageSource {
    src = '';
    get naturalWidth() { return options.width; }
    get naturalHeight() { return options.height; }
    async decode() {
      events.push('decode');
      if (options.decodeFails) throw new Error('Image decode failed');
    }
  }
  const canvas = {
    width: 0, height: 0,
    getContext: () => options.contextMissing ? null : {
      drawImage: (image: ImageSource) => { drawn = { width: canvas.width, height: canvas.height, source: image.src }; },
    },
    toBlob: (callback: (blob: Blob | null) => void, type: string) => {
      assert.equal(type, 'image/png');
      callback(options.encodingFails ? null : png);
    },
  };
  const globals = {
    Image: ImageSource,
    ClipboardItem: ImageItem,
    navigator: { clipboard: { write: async (items: ImageItem[]) => {
      events.push('write');
      assert.equal(items.length, 1);
      copied = await items[0].data['image/png'];
    } } },
    document: { createElement: (tag: string) => { assert.equal(tag, 'canvas'); return canvas; } },
    fetch: async (url: string) => {
      assert.equal(url, 'https://arxiv.org/figure.svg');
      events.push('fetch');
      return new Response(source, { status: options.status });
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => {
    assert.equal(blob.type, source.type);
    events.push('create-url');
    return 'blob:figure';
  });
  t.mock.method(URL, 'revokeObjectURL', (url: string) => { assert.equal(url, 'blob:figure'); events.push('revoke-url'); });
  return { options, events, png, canvas, result: () => copied, drawing: () => drawn };
}

test('copies PNG bytes without decoding and starts the clipboard write before the download completes', async t => {
  const source = new Blob(['png bytes'], { type: 'image/png' });
  const browser = imageClipboard(t, source);
  await copyImage('https://arxiv.org/figure.svg');
  assert.equal(await browser.result()?.text(), 'png bytes');
  assert.deepEqual(browser.events, ['fetch', 'write']);
  assert.equal(browser.drawing(), undefined);
});

test('copies SVG through the image decoder as PNG and releases its temporary URL and canvas', async t => {
  const browser = imageClipboard(t, new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/svg+xml' }));
  await copyImage('https://arxiv.org/figure.svg');
  assert.equal(browser.result(), browser.png);
  assert.deepEqual(browser.drawing(), { width: 640, height: 480, source: 'blob:figure' });
  assert.deepEqual(browser.events, ['fetch', 'write', 'create-url', 'decode', 'revoke-url']);
  assert.equal(browser.canvas.width, 0);
  assert.equal(browser.canvas.height, 0);
});

test('a rejected image request does not report a copy or create a temporary image', async t => {
  const browser = imageClipboard(t, new Blob(['unavailable'], { type: 'image/svg+xml' }));
  browser.options.status = 503;
  await assert.rejects(copyImage('https://arxiv.org/figure.svg'), /Image request failed: 503/);
  assert.equal(browser.result(), undefined);
  assert.deepEqual(browser.events, ['fetch', 'write']);
});

for (const failure of ['decodeFails', 'contextMissing', 'encodingFails'] as const) {
  test(`a ${failure} failure rejects the copy and releases its image URL`, async t => {
    const browser = imageClipboard(t, new Blob(['svg'], { type: 'image/svg+xml' }));
    browser.options[failure] = true;
    await assert.rejects(copyImage('https://arxiv.org/figure.svg'));
    assert.equal(browser.result(), undefined);
    assert.equal(browser.events.at(-1), 'revoke-url');
    assert.equal(browser.canvas.width, 0);
    assert.equal(browser.canvas.height, 0);
  });
}

test('refuses oversized decoded images before allocating their canvas', async t => {
  const browser = imageClipboard(t, new Blob(['svg'], { type: 'image/svg+xml' }));
  browser.options.width = 100_000;
  browser.options.height = 100_000;
  await assert.rejects(copyImage('https://arxiv.org/figure.svg'), /too large/);
  assert.equal(browser.drawing(), undefined);
  assert.equal(browser.canvas.width, 0);
  assert.equal(browser.canvas.height, 0);
  assert.equal(browser.events.at(-1), 'revoke-url');
});
