import test from 'node:test';
import assert from 'node:assert/strict';
import type { EditorScope } from '../models/latex-editor.ts';
import type { FullText } from '../utils/full-text.ts';
import type { TemplateEdit, TemplatePlan } from '../utils/template-source.ts';
import { buildFromTemplate } from './reader-template.ts';

const scope: EditorScope = { uid: 'ada', paperKey: 'paper-1' };
const published: FullText = {
  source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2612.00001v1', abstract: [], references: [], notes: [], conversionErrors: 0,
  body: [{ t: 'p', children: [{ t: 'text', text: 'one' }] }],
};
const version: FullText = { ...published, passages: { abstract: [], body: ['b0'] } };
// One published word per line; `with` is what the version has in its place.
const SOURCE = Array.from({ length: 100 }, (_, index) => `word${index}\n`).join('');
const lineEdit = (index: number, formatted: string, plain: string | null): TemplateEdit => {
  const start = SOURCE.indexOf(`word${index}\n`);
  return { id: `b${index}`, file: 0, start, end: start + `word${index}`.length, pieces: [formatted], plain: plain === null ? null : [plain] };
};

/** Builds with a TeX that refuses any line holding `refused`, as `-file-line-error` reports it. */
async function run(plan: TemplatePlan, refused: RegExp | null, options: { version?: FullText; current?: () => boolean; shift?: number } = {}) {
  const built: string[] = [];
  const kept = await buildFromTemplate({
    readerTemplate: async () => ({ rootFile: 'tex/main.tex', files: [{ path: 'tex/main.tex', content: SOURCE }] }),
    buildReaderTemplate: async (_scope, _id, files) => {
      const [{ content }] = files;
      built.push(content);
      const line = refused ? content.split('\n').findIndex(row => refused.test(row)) : -1;
      return line < 0 ? { success: true, log: '' } : { success: false, log: `./my-version.tex:${line + 1 + (options.shift ?? 0)}: Undefined control sequence.` };
    },
  }, scope, 'b'.repeat(64), options.version ?? version, { arxivId: '2612.00001', title: 'Paper', text: async () => published }, options.current ?? (() => true), async () => plan);
  return { kept, built };
}
const planOf = (edits: TemplateEdit[], missed: string[] = [], changed = edits.length + missed.length): TemplatePlan => ({ edits, missed, changed });

test('a passage whose formatting does not build is written again without it', async () => {
  const { kept, built } = await run(planOf([lineEdit(3, '\\odd{uno}', 'uno'), lineEdit(9, 'dos', 'dos')]), /\\odd/);
  assert.equal(kept, true);
  assert.equal(built.length, 2);
  assert.match(built[1], /^uno$/m);
  assert.match(built[1], /^dos$/m);
});

test('a small edit is never left out to make the paper build', async () => {
  const { kept, built } = await run(planOf([lineEdit(3, '\\odd{uno}', '\\odd uno')]), /\\odd/);
  assert.equal(kept, false);
  assert.ok(built.every(content => content.includes('\\odd')));
});

test('a whole translation leaves out the few passages the paper’s setup refuses', async () => {
  const edits = Array.from({ length: 80 }, (_, index) => lineEdit(index, index === 40 ? '\\odd{x}' : `palabra${index}`, index === 40 ? '\\odd x' : `palabra${index}`));
  const { kept, built } = await run(planOf(edits), /\\odd/);
  assert.equal(kept, true);
  assert.match(built.at(-1) ?? '', /^word40$/m);
  assert.match(built.at(-1) ?? '', /^palabra41$/m);
  assert.equal((await run(planOf(edits.slice(3), ['b0', 'b1', 'b2']), null)).kept, false, 'too much of it would stay as published');
});

test('an error TeX notices some lines later still finds its passage', async () => {
  const { kept, built } = await run(planOf([lineEdit(3, '\\odd{uno}', 'uno')]), /\\odd/, { shift: 12 });
  assert.equal(kept, true);
  assert.match(built.at(-1) ?? '', /^uno$/m);
});

test('an error far from every passage is the paper’s own, and ends there', async () => {
  const { kept, built } = await run(planOf([lineEdit(3, '\\odd{uno}', 'uno')]), /\\odd/, { shift: 80 });
  assert.equal(kept, false);
  assert.equal(built.length, 1);
});

test('nothing is built for an edit without a place, a title without one, or a version the reader left', async () => {
  const edit = lineEdit(3, 'uno', 'uno');
  assert.deepEqual(await run(planOf([edit], ['b7']), null), { kept: false, built: [] });
  assert.deepEqual(await run(planOf([edit], ['title'], 100), null), { kept: false, built: [] });
  assert.deepEqual(await run(planOf([edit]), null, { current: () => false }), { kept: false, built: [] });
});

test('text read back from an edited project, whose passages have no names, needs the paper’s own order', async () => {
  const unnamed: FullText = { ...published, body: [...published.body, ...published.body] };
  assert.deepEqual(await run(planOf([lineEdit(3, 'uno', 'uno')]), null, { version: unnamed }), { kept: false, built: [] });
  assert.equal((await run(planOf([lineEdit(3, 'uno', 'uno')]), null, { version: published })).kept, true);
});

test('a passage with no plainer form is never dropped to make the paper build', async () => {
  const alone = await run(planOf([lineEdit(3, '\\odd{uno}', null)]), /\\odd/);
  assert.equal(alone.kept, false);
  assert.ok(alone.built.every(content => content.includes('\\odd')), 'the paper as published is not built in its place');
  const pair = await run(planOf([lineEdit(3, '\\odd{uno}', null), lineEdit(9, 'dos', 'dos')]), /\\odd/);
  assert.equal(pair.kept, false);
});
