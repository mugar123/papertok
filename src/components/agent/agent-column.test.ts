import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { holdAgentColumn } from './agent-column.ts';
import { prepareReaderSlide } from '../pdf/reader-panel-motion.ts';

/**
 * A browser's layout for the viewer's stage, which jsdom does not lay out: a 1440px stage whose
 * left padding is the agent's column, a text scroller as wide as the stage that has the column as
 * its left border (as agent-panel.css sets it, unless its own inline border says otherwise) and
 * 50px of padding on each side, a paper no wider than 970px centred in it with 16px of padding,
 * and paragraphs that wrap at 10px a character, 20px a line, one under another. The view is the
 * scroller's top 600px, scrolled by `scrollTop`.
 */
function stageLayout(t: TestContext, paragraphs: number[], gutter = 0, right = false) {
  const model = { column: 400, scrollTop: 0 };
  const stage = document.createElement('div');
  stage.className = 'pdf-stage';
  const scroller = document.createElement('div');
  scroller.className = 'ft-scroll';
  const article = document.createElement('article');
  article.className = 'ft-article';
  const body = document.createElement('div');
  const blocks = paragraphs.map((characters) => {
    const block = document.createElement('p');
    block.textContent = 'x'.repeat(characters);
    body.append(block);
    return block;
  });
  article.append(body);
  scroller.append(article);
  stage.append(scroller);
  document.body.append(stage);
  t.after(() => stage.remove());

  const px = (value: string) => Number.parseFloat(value) || 0;
  const scrollerBox = () => {
    const edge = right ? scroller.style.borderRightWidth : scroller.style.borderLeftWidth;
    const border = edge ? px(edge) : model.column;
    const padding = scroller.style.paddingLeft ? px(scroller.style.paddingLeft) : 50;
    return { border, padding, contentLeft: (right ? 0 : border) + padding + gutter, contentWidth: 1440 - border - padding - 50 - 2 * gutter };
  };
  const articleBox = () => {
    const box = scrollerBox();
    const width = article.style.width ? px(article.style.width) : Math.min(970, box.contentWidth);
    const margin = article.style.marginLeft ? px(article.style.marginLeft) : Math.max(0, box.contentWidth - width) / 2;
    return { left: box.contentLeft + margin, width, margin };
  };
  const bodyBox = () => {
    const paper = articleBox();
    return { left: paper.left + 16 + (body.style.marginLeft ? px(body.style.marginLeft) : 0), width: body.style.width ? px(body.style.width) : paper.width - 32 };
  };
  const blockBox = (block: HTMLElement) => {
    const inner = bodyBox();
    let top = 32 - model.scrollTop;
    for (const each of blocks) {
      const width = each.style.width ? px(each.style.width) : inner.width;
      const left = inner.left + (each.style.marginLeft ? px(each.style.marginLeft) : 0);
      const height = Math.ceil((each.textContent?.length ?? 0) * 10 / width) * 20;
      if (each === block) return { left, width, top, height };
      top += height + 16;
    }
    throw new Error('not a block of this paper');
  };
  const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;
  Object.defineProperty(stage, 'getBoundingClientRect', { value: () => rect(0, 0, 1440, 600) });
  Object.defineProperty(scroller, 'getBoundingClientRect', { value: () => rect(0, 0, 1440, 600) });
  Object.defineProperty(scroller, 'offsetWidth', { get: () => 1440 });
  Object.defineProperty(scroller, 'clientWidth', { get: () => 1440 - scrollerBox().border - 2 * gutter });
  Object.defineProperty(scroller, 'clientLeft', { get: () => (right ? 0 : scrollerBox().border) + gutter });
  Object.defineProperty(scroller, 'scrollTop', { get: () => model.scrollTop, set: (value: number) => { model.scrollTop = Math.max(0, value); } });
  Object.defineProperty(article, 'getBoundingClientRect', { value: () => { const box = articleBox(); return rect(box.left, 0, box.width, 10_000); } });
  Object.defineProperty(article, 'clientWidth', { get: () => articleBox().width });
  Object.defineProperty(body, 'clientWidth', { get: () => bodyBox().width });
  Object.defineProperty(body, 'getBoundingClientRect', { value: () => {
    const box = bodyBox();
    const last = blockBox(blocks[blocks.length - 1]);
    return rect(box.left, 32 - model.scrollTop, box.width, last.top + last.height - (32 - model.scrollTop));
  } });
  for (const block of blocks) {
    Object.defineProperty(block, 'getBoundingClientRect', { value: () => { const box = blockBox(block); return rect(box.left, box.top, box.width, box.height); } });
  }

  const real = globalThis.getComputedStyle;
  // A computed style always names these: in flow, not floated.
  const computed = (values: Record<string, string>) => {
    const style = document.createElement('div').style;
    for (const [name, value] of Object.entries({ position: 'static', float: 'none', ...values })) style.setProperty(name, value);
    return style;
  };
  globalThis.getComputedStyle = (element: Element) => {
    if (element === stage) return computed({ [right ? 'padding-right' : 'padding-left']: `${model.column}px`, display: 'flex' });
    if (element === scroller) {
      const box = scrollerBox();
      return computed({ 'border-left-width': `${right ? 0 : box.border}px`, 'border-right-width': `${right ? box.border : 0}px`, 'padding-left': `${box.padding}px`, 'padding-right': '50px', display: 'block' });
    }
    if (element === article) {
      const box = articleBox();
      return computed({ 'max-width': '970px', 'box-sizing': 'border-box', 'padding-left': '16px', 'padding-right': '16px', width: `${box.width}px`, 'margin-left': `${box.margin}px`, display: 'block' });
    }
    if (element === body) {
      const box = bodyBox();
      return computed({ display: 'block', width: `${box.width}px`, 'margin-left': body.style.marginLeft || '0px', 'margin-right': '0px' });
    }
    if (blocks.includes(element as HTMLParagraphElement)) {
      const box = blockBox(element as HTMLElement);
      return computed({ display: 'block', width: `${box.width}px`, 'margin-left': element instanceof HTMLElement && element.style.marginLeft ? element.style.marginLeft : '0px', 'margin-right': '0px' });
    }
    return real(element);
  };
  t.after(() => { globalThis.getComputedStyle = real; });
  return { model, stage, scroller, article, blocks, blockBox };
}

/**
 * Thirty 250-character paragraphs. Beside a 400px column the paper is 940px wide and each takes
 * three lines; beside a wider column, four.
 */
const PAPER = Array.from({ length: 30 }, () => 250);

test('with always-visible scrollbars, releasing the right panel keeps the painted line in place', t => {
  const { model, stage, blocks, blockBox } = stageLayout(t, PAPER, 10, true);
  const column = holdAgentColumn(stage);
  model.column = 480;
  column.follow();
  const during = blockBox(blocks[0]);
  assert.equal(during.left, 50 + 10 + 16);
  assert.equal(during.width, 1440 - 480 - 100 - 20 - 32);
  column.release();
  assert.deepEqual(blockBox(blocks[0]), during);
});

test('while the column is held, only the blocks in view take the width and place the stage gives the text', t => {
  const { model, stage, scroller, article, blocks, blockBox } = stageLayout(t, PAPER);
  model.scrollTop = 600;
  scroller.style.cursor = 'pointer';
  const column = holdAgentColumn(stage);
  assert.equal(scroller.style.borderLeftWidth, '400px', 'the column\'s border keeps its width, so the scroller keeps its content box');
  assert.equal(article.style.width, '940px', 'the paper keeps the width it was set to');

  // The panel widens to 520px: the text starts 120px further right and is 120px narrower.
  model.column = 520;
  column.follow();
  const inView = blocks.filter(block => { const box = blockBox(block); return box.top + box.height > -300 && box.top < 1200; });
  assert.ok(inView.length > 0 && inView.length < blocks.length);
  for (const block of inView) {
    const box = blockBox(block);
    assert.equal(box.width, 1440 - 520 - 100 - 32, 'a block in view is set to the narrower text');
    assert.equal(box.left, 520 + 50 + 16, 'and starts where the narrower text starts');
  }
  const below = blocks.at(-1)!;
  assert.equal(below.style.width, '', 'a block far out of view keeps the width the paper was set to');
  assert.equal(below.style.marginLeft, '');
  assert.equal(scroller.style.paddingLeft, '', 'text moving right leaves the column a border');

  column.release();
  assert.equal(scroller.style.cssText, 'cursor: pointer;', 'the scroller has its own inline style back, the column the stylesheet\'s');
  assert.equal(article.style.width, '');
  assert.equal(article.style.marginLeft, '');
  assert.ok(blocks.every(block => block.style.width === '' && block.style.marginLeft === ''), 'every block is set by the stylesheet again');
});

test('the block at the top of the view keeps its place as the blocks around it are set again', t => {
  const { model, stage, blocks, blockBox } = stageLayout(t, PAPER);
  model.scrollTop = 610;
  const first = blocks.find(block => blockBox(block).top + blockBox(block).height > 8)!;
  const top = blockBox(first).top;
  const column = holdAgentColumn(stage);
  for (const width of [480, 560, 640, 520]) {
    model.column = width;
    column.follow();
    assert.ok(Math.abs(blockBox(first).top - top) < 0.5, `at ${width}px the line read has not moved`);
  }
  // Let go, the whole paper is set at 520px; the scroll keeps the same block where it was.
  model.column = 520;
  column.release();
  assert.ok(Math.abs(blockBox(first).top - top) < 0.5);
});

test('text that must start left of where it was turns the column\'s border into padding, the paper\'s width kept', t => {
  const { model, stage, scroller, article, blocks, blockBox } = stageLayout(t, PAPER);
  const column = holdAgentColumn(stage);
  const width = article.style.width;
  // Narrower than where it started: the text starts left of the scroller's content box.
  model.column = 330;
  column.follow();
  assert.deepEqual([scroller.style.borderLeftWidth, scroller.style.paddingLeft], ['0px', '450px'], 'the text can be drawn where the border was, the content box kept');
  assert.equal(article.style.width, width, 'so the paper is still set to the width it had');
  // 1010px of room for a paper no wider than 970px: centred, 20px in.
  assert.equal(blockBox(blocks[0]).left, 330 + 50 + 20 + 16, 'a block in view starts where the wider text starts');
  model.column = 320;
  column.follow();
  assert.equal(blockBox(blocks[0]).left, 320 + 50 + 25 + 16, 'and follows the column further');
  column.release();
  assert.equal(scroller.style.cssText, '');
});

test('holds taken while one is held share it: the paper is set whole once, when the last lets go', t => {
  const { stage, scroller } = stageLayout(t, PAPER);
  const drag = holdAgentColumn(stage);
  const slide = holdAgentColumn(stage);
  slide.release();
  slide.release();
  assert.equal(scroller.style.borderLeftWidth, '400px', 'one hold let go twice does not let go of another');
  drag.release();
  assert.equal(scroller.style.cssText, '');
  drag.follow();
  assert.equal(scroller.style.cssText, '', 'a hold let go no longer moves the paper');
});

test('text not drawn, under another view or behind the PDF, is not held', t => {
  for (const hide of ['covered', 'under the PDF'] as const) {
    const { stage, scroller, article } = stageLayout(t, PAPER);
    if (hide === 'covered') stage.dataset.covered = 'source';
    else scroller.setAttribute('data-under-pdf', '');
    const column = holdAgentColumn(stage);
    assert.equal(scroller.style.cssText, '', `${hide}: the scroller keeps the stylesheet's frame`);
    assert.equal(article.style.width, '', `${hide}: the paper is not held`);
    column.follow();
    column.release();
    assert.equal(scroller.style.cssText, '');
    stage.remove();
  }
});

test('as the column settles, what the paper sizes by its scroller is restyled in both versions, drawn or not', t => {
  for (const hide of ['drawn', 'covered', 'under the PDF'] as const) {
    const { stage, scroller, article } = stageLayout(t, PAPER);
    // The version read and the one laid out beside it (reader-document.tsx).
    const current = document.createElement('div');
    current.dataset.readerCurrent = '';
    current.append(article);
    const staged = document.createElement('div');
    staged.dataset.readerStaged = '';
    staged.innerHTML = '<article class="ft-article"><div class="ft-table-scroll" style="max-height: 70vh;"></div></article>';
    scroller.append(staged, current);
    const table = document.createElement('div');
    table.className = 'ft-table-scroll';
    article.append(table);
    if (hide === 'covered') stage.dataset.covered = 'source';
    if (hide === 'under the PDF') scroller.setAttribute('data-under-pdf', '');
    const column = holdAgentColumn(stage);
    const restyled = new MutationObserver(() => {});
    restyled.observe(scroller, { subtree: true, attributes: true, attributeFilter: ['style'] });
    column.release();
    const touched = new Set(restyled.takeRecords().map(record => record.target));
    restyled.disconnect();
    const other = staged.querySelector('.ft-table-scroll')!;
    // WebKit reads the scroller's width for them again only when they are restyled (agent-column.ts).
    assert.ok(touched.has(table) && touched.has(other), `${hide}: both versions' wide tables are restyled`);
    assert.deepEqual([table.getAttribute('style'), other.getAttribute('style')], [null, 'max-height: 70vh;'], `${hide}: and left as they were`);
    stage.remove();
  }
});

const inView = (blocks: HTMLElement[], blockBox: (block: HTMLElement) => { top: number; height: number }) =>
  blocks.filter(block => { const box = blockBox(block); return box.top + box.height > 0 && box.top < 600; });

test('a scroll of the reader\'s own while the column is held stays where they took it, the blocks it brings into view set', t => {
  const { model, stage, scroller, blocks, blockBox } = stageLayout(t, [...PAPER, ...PAPER]);
  model.scrollTop = 690;
  const column = holdAgentColumn(stage);
  model.column = 520;
  column.follow();
  // The reader scrolls far past the blocks set so far while the panel still slides, or a key is held.
  model.scrollTop = 2190;
  const first = blocks.find(block => blockBox(block).top + blockBox(block).height > 8)!;
  const top = blockBox(first).top;
  scroller.dispatchEvent(new window.Event('scroll'));
  assert.ok(model.scrollTop >= 2190, `the scroll is not taken back toward 690 (now ${model.scrollTop})`);
  assert.ok(Math.abs(blockBox(first).top - top) < 0.5, 'the block scrolled to keeps its place as the blocks it brought into view are set');
  for (const block of inView(blocks, blockBox)) {
    assert.deepEqual([blockBox(block).left, blockBox(block).width], [520 + 50 + 16, 1440 - 520 - 100 - 32], 'each block now in view is set beside the panel');
  }
  column.release();
  assert.ok(Math.abs(blockBox(first).top - top) < 0.5, 'and the block stays when the whole paper is set');
});

test('a scroll the reader made before a key or the end of a drag set the paper is kept too', t => {
  for (const end of ['key', 'release'] as const) {
    const { model, stage, blocks, blockBox } = stageLayout(t, PAPER);
    model.scrollTop = 770;
    const column = holdAgentColumn(stage);
    model.column = 520;
    column.follow();
    // Scrolled, and its event not yet dispatched when the next key or the end of the drag comes.
    model.scrollTop = 1070;
    const first = blocks.find(block => blockBox(block).top + blockBox(block).height > 8)!;
    const top = blockBox(first).top;
    if (end === 'key') {
      model.column = 504;
      column.follow();
    }
    column.release();
    assert.ok(model.scrollTop >= 1070, `${end}: the scroll is not taken back toward 770 (now ${model.scrollTop})`);
    assert.ok(Math.abs(blockBox(first).top - top) < 0.5, `${end}: the block scrolled to keeps its place`);
    stage.remove();
  }
});

test('the blocks in view are found again where the view went back to', t => {
  const { model, stage, scroller, blocks, blockBox } = stageLayout(t, PAPER);
  const column = holdAgentColumn(stage);
  model.column = 520;
  column.follow();
  // Down to its last third, then wider there, then back to its start.
  model.scrollTop = 2000;
  scroller.dispatchEvent(new window.Event('scroll'));
  model.column = 600;
  column.follow();
  model.scrollTop = 0;
  scroller.dispatchEvent(new window.Event('scroll'));
  const shown = inView(blocks, blockBox);
  assert.ok(shown.length > 0);
  for (const block of shown) {
    assert.deepEqual([blockBox(block).left, blockBox(block).width], [600 + 50 + 16, 1440 - 600 - 100 - 32], 'set at the width the stage gives the text now');
  }
  column.release();
});

test('a part of the paper set by its own blocks stays so once setting them has made it short', t => {
  // Five paragraphs: beside a 520px column the part they make is taller than three quarters of the view; beside 400px, shorter.
  const { model, stage, blocks, blockBox } = stageLayout(t, [250, 250, 250, 250, 250]);
  model.column = 520;
  const column = holdAgentColumn(stage);
  column.follow();
  model.column = 400;
  column.follow();
  // The next frame finds the part short.
  column.follow();
  for (const block of blocks) {
    assert.deepEqual([blockBox(block).left, blockBox(block).width], [400 + 50 + 16, 1440 - 400 - 100 - 32], 'each paragraph moves once, not again with the part around it');
  }
  column.release();
});

test('a version switched during resize keeps its own reading position after the prior hold releases', t => {
  const { stage, scroller, article, blocks, model } = stageLayout(t, PAPER);
  const current = document.createElement('div');
  current.dataset.readerCurrent = '';
  current.append(article);
  const other = document.createElement('div');
  other.dataset.readerStaged = '';
  other.innerHTML = '<article class="ft-article"><p>Other version</p></article>';
  scroller.append(other, current);
  model.scrollTop = 600;
  article.style.width = '905px';
  const column = holdAgentColumn(stage);
  model.column = 540;
  column.follow();
  const adjusted = blocks.find(block => block.style.width);
  assert.ok(adjusted, 'the hold adjusts the visible article beside the panel');
  assert.equal(other.querySelector('article')!.style.width, '');
  delete current.dataset.readerCurrent;
  current.dataset.readerStaged = '';
  delete other.dataset.readerStaged;
  other.dataset.readerCurrent = '';
  scroller.scrollTop = 1500;
  scroller.dispatchEvent(new window.Event('scroll'));
  column.follow();
  column.release();
  assert.equal(model.scrollTop, 1500);
  assert.equal(article.style.width, '905px');
  assert.equal(adjusted.style.width, '');
  assert.equal(scroller.style.cssText, '');
});

test('opening the agent for a selection keeps that line in view while the column narrows', t => {
  const { model, stage, blocks, blockBox } = stageLayout(t, PAPER);
  model.scrollTop = 320;
  const target = blocks.find(block => blockBox(block).top >= 300)!;
  const range = document.createRange();
  range.selectNodeContents(target);
  Object.defineProperty(range, 'getBoundingClientRect', { value: () => target.getBoundingClientRect() });
  const start = blockBox(target).top;
  const column = holdAgentColumn(stage, range);
  model.column = 610;
  column.follow();
  assert.ok(Math.abs(blockBox(target).top - start) < 1);
  column.release();
  assert.ok(Math.abs(blockBox(target).top - start) < 1);
});

test('asking about a summary keeps the selected line when its temporary mark becomes plain text', t => {
  const { model, stage, scroller, article, blocks, blockBox } = stageLayout(t, PAPER);
  scroller.className = 'rd-scroll';
  article.className = 'rd-doc';
  model.scrollTop = 320;
  const target = blocks.find(block => blockBox(block).top >= 300)!;
  target.className = 'rd-p';
  const prefix = 'x'.repeat(160);
  const mark = document.createElement('mark');
  mark.textContent = 'a measurement';
  target.replaceChildren(prefix, mark, 'x'.repeat(80));
  const range = document.createRange();
  range.selectNode(mark);
  const line = () => {
    const { top, width } = blockBox(target);
    return top + Math.floor(prefix.length * 10 / width) * 20;
  };
  Object.defineProperty(window.Range.prototype, 'getBoundingClientRect', { configurable: true, value(this: Range) {
    const selected = this.collapsed ? false : this === range || this.startOffset === prefix.length;
    return { top: selected ? line() : 0 };
  } });
  t.after(() => { Reflect.deleteProperty(window.Range.prototype, 'getBoundingClientRect'); });
  const start = line();
  const column = holdAgentColumn(stage, range);
  // React reconciles the highlighted runs as a single text run.
  target.replaceChildren(target.textContent);
  assert.ok(range.collapsed);
  model.column = 610;
  column.follow();
  assert.ok(Math.abs(line() - start) < 1);
  column.release();
  assert.ok(Math.abs(line() - start) < 1);
});

test('a pointer slide starts at the old text position and an immediate reversal cancels it', t => {
  const { model, stage, scroller, blocks, blockBox } = stageLayout(t, PAPER);
  const media = window.matchMedia('screen');
  t.mock.method(window, 'matchMedia', () => media);
  const oldLeft = blockBox(blocks[0]).left;
  let cancelled = 0;
  let offset = 0;
  const running: { id: string; cancel: () => void }[] = [];
  Object.defineProperty(scroller, 'getAnimations', { value: () => [...running] });
  Object.defineProperty(scroller, 'animate', { value(frames: Keyframe[], opts: KeyframeAnimationOptions) {
    offset = Number.parseFloat(String(frames[0].transform).replace('translateX(', ''));
    const animation = { id: opts.id!, cancel() { cancelled++; running.splice(running.indexOf(animation), 1); } };
    running.push(animation);
    return animation;
  } });
  const open = prepareReaderSlide(stage, 'agent');
  model.column = 540;
  open(true, false);
  assert.equal(blockBox(blocks[0]).left + offset, oldLeft);
  const close = prepareReaderSlide(stage, 'agent');
  model.column = 400;
  close(false, true);
  assert.equal(cancelled, 1);
  assert.equal(blockBox(blocks[0]).left, oldLeft);
  assert.equal(running.length, 0);
});

test('each reader panel keeps the passage in view without pinning a temporary width', t => {
  for (const panel of ['sidebar', 'agent', 'notes'] as const) {
    const { model, stage, scroller, article, blocks, blockBox } = stageLayout(t, PAPER);
    model.scrollTop = 320;
    const target = blocks.find(block => blockBox(block).top >= 80)!;
    const range = document.createRange();
    range.selectNodeContents(target);
    Object.defineProperty(range, 'getBoundingClientRect', { value: () => target.getBoundingClientRect() });
    const start = blockBox(target).top;
    const move = prepareReaderSlide(stage, panel, range);
    model.column = 610;
    assert.notEqual(blockBox(target).top, start);
    move(true, true);
    assert.ok(Math.abs(blockBox(target).top - start) < 1);
    assert.equal(scroller.style.cssText, '');
    assert.equal(article.style.cssText, '');
    assert.equal(target.style.cssText, '');
    stage.remove();
  }
});

test('a note jump inside a scrolled table takes precedence over the panel’s saved line', t => {
  const { model, stage, blocks, blockBox } = stageLayout(t, PAPER);
  let resized = () => {};
  t.mock.method(globalThis, 'ResizeObserver', function (callback: () => void) {
    return { observe() { resized = callback; }, disconnect() { resized = () => {}; } };
  });
  model.scrollTop = 320;
  const target = blocks[6];
  const table = document.createElement('div');
  table.className = 'ft-table-scroll';
  table.innerHTML = '<table><tbody><tr><td>Observed arrival time</td></tr></tbody></table>';
  target.appendChild(table);
  table.scrollTop = 3300;
  const range = document.createRange();
  range.selectNodeContents(table.querySelector('td')!.firstChild!);
  Object.defineProperty(range, 'getBoundingClientRect', {
    value: () => new window.DOMRect(80, blockBox(target).top + 3300 - table.scrollTop, 60, 18),
  });
  const open = prepareReaderSlide(stage, 'notes', range);
  model.column = 610;
  open(true, true);
  const before = model.scrollTop;
  // The target cell is already visible inside its table, but the smooth
  // movement of the paper does not start until the next paint.
  table.scrollTop = 12;
  resized();
  assert.equal(model.scrollTop, before);
});

test('a paragraph laid out on the next frame keeps the reader’s line unless the reader has scrolled', t => {
  const { model, stage, blocks, blockBox } = stageLayout(t, PAPER);
  let resized = () => {};
  t.mock.method(globalThis, 'ResizeObserver', function (callback: () => void) {
    return { observe() { resized = callback; }, disconnect() { resized = () => {}; } };
  });
  model.scrollTop = 320;
  const target = blocks[6];
  const range = document.createRange();
  range.selectNodeContents(target);
  Object.defineProperty(range, 'getBoundingClientRect', { value: () => target.getBoundingClientRect() });
  const start = blockBox(target).top;
  const open = prepareReaderSlide(stage, 'agent', range);
  model.column = 610;
  open(true, true);
  assert.equal(blockBox(target).top, start);
  blocks[0].textContent += 'x'.repeat(150);
  assert.notEqual(blockBox(target).top, start);
  resized();
  assert.equal(blockBox(target).top, start);
  model.scrollTop += 100;
  const scrolled = blockBox(target).top;
  resized();
  assert.equal(blockBox(target).top, scrolled);
});
