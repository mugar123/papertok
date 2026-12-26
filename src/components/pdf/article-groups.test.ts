import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block } from '../../utils/full-text.ts';
import { besideBlock, blockRuns, boxNear } from './article-groups.ts';

const text = (length: number) => [{ t: 'text' as const, text: 'a'.repeat(length) }];
const block: Record<string, Block> = {
  h: { t: 'heading', level: 2, children: text(20) },
  p: { t: 'p', children: text(400) },
  e: { t: 'equation', mathml: '', tex: 'E = mc^2' },
  l: { t: 'list', ordered: false, items: [text(60), text(60)] },
  f: { t: 'figure', images: [{ src: 'figure.png', width: 640, height: 480 }], caption: text(120) },
  t: { t: 'table', caption: text(40), rows: [] },
};
const body = (kinds: string) => [...kinds].map(kind => block[kind]);
/** A body's runs as its blocks' letters: a group in brackets, a block on its own bare. */
const drawn = (kinds: string) => blockRuns(body(kinds))
  .map(({ start, end, height }) => height === undefined ? kinds.slice(start, end) : `[${kinds.slice(start, end)}]`).join(' ');

test('text, formulas and figures are grouped, while headings, tables and the last block before them stand alone', () => {
  assert.equal(drawn('hpepplph'), 'h [peppl] p h');
  assert.equal(drawn('ppftppp'), 'p p f t [pp] p');
});

test('a figure never starts a group nor follows one, where its margin would stop collapsing', () => {
  for (const kinds of ['fpppp', 'ppppf', 'pppfh', 'pfffp', 'ppfppfpppfpppppfpp', 'fffpffh']) {
    for (const { start, end, height } of blockRuns(body(kinds))) {
      if (height === undefined) continue;
      assert.notEqual(kinds[start], 'f', `${kinds}: a group starts at the figure ${start}`);
      assert.ok(kinds[end] && 'pel'.includes(kinds[end]), `${kinds}: the group ending at ${end} is followed by ${kinds[end] ?? 'the end'}`);
    }
  }
});

test('the runs hold every block once, in order, with at most eight blocks of text in a group', () => {
  const kinds = 'hppppppppppppeppppplppppfpppphpt'.repeat(4);
  const runs = blockRuns(body(kinds));
  assert.equal(runs[0].start, 0);
  runs.forEach((run, index) => {
    assert.ok(run.end > run.start);
    assert.equal(run.end, runs[index + 1]?.start ?? kinds.length);
    assert.ok([...kinds.slice(run.start, run.end)].filter(kind => kind !== 'f').length <= 8);
  });
  assert.deepEqual(blockRuns([]), []);
});

test('a group is estimated taller for more words, more rows and a taller picture', () => {
  const height = (first: Block) => blockRuns([first, block.p, block.p])[0].height!;
  const equation = (tex: string): Block => ({ t: 'equation', mathml: '', tex });
  assert.ok(height({ t: 'p', children: text(2000) }) > height({ t: 'p', children: text(100) }));
  assert.ok(height({ t: 'p', children: [{ t: 'em', children: text(2000) }] }) > height({ t: 'p', children: text(100) }), 'words inside emphasis count');
  assert.ok(height(equation('a \\\\ b \\\\ c \\\\ d')) > height(equation('a')));
  const picture = (tall: number) => blockRuns([block.p, { t: 'figure', images: [{ src: 'a.png', width: 640, height: tall }], caption: [] }, block.p, block.p])[0].height!;
  assert.ok(picture(960) > picture(320));
});

function article() {
  const root = document.createElement('div');
  root.innerHTML = '<h2 id="h"></h2><div class="ft-group"><p id="a"></p><p id="b"></p></div><div class="ft-group"><p id="c"></p><p id="d"></p></div><p id="e"></p>';
  return { root, at: (id: string) => root.querySelector(`#${id}`)! };
}

test('the block beside another is found across the edges of their groups', () => {
  const { root, at } = article();
  const ids = ['h', 'a', 'b', 'c', 'd', 'e'];
  const walk = (from: string, side: Parameters<typeof besideBlock>[1]) => {
    const found = [from];
    for (let next = besideBlock(at(from), side); next; next = besideBlock(next, side)) found.push(next.id);
    return found;
  };
  assert.deepEqual(walk('h', 'nextElementSibling'), ids);
  assert.deepEqual(walk('e', 'previousElementSibling'), ids.toReversed());
  assert.equal(root.querySelectorAll('.ft-group').length, 2);
});

test('a block in a group wholly out of view is placed by its group, without measuring the block', () => {
  const { at } = article();
  const place = (element: Element, top: number, bottom: number) => {
    let reads = 0;
    element.getBoundingClientRect = () => { reads += 1; return new window.DOMRect(0, top, 600, bottom - top); };
    return () => reads;
  };
  const groupRead = place(at('c').parentElement!, 1000, 1400);
  const ownRead = place(at('c'), 1000, 1200);
  assert.equal(boxNear(at('c'), 0, 800).top, 1000, 'below the view');
  assert.equal(boxNear(at('c'), 1400, 2000).bottom, 1400, 'above it');
  assert.equal(ownRead(), 0);
  assert.equal(groupRead(), 2);
  assert.equal(boxNear(at('c'), 800, 1100).bottom, 1200, 'in it, the block is measured');
  place(at('e'), 5000, 5100);
  assert.equal(boxNear(at('e'), 0, 800).top, 5000, 'a block of no group is measured');
});
