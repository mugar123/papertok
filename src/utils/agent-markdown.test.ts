import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineText, parseAgentMarkdown } from './agent-markdown.ts';
import { encodePaperKey } from './public-navigation.ts';

const text = (value: string) => ({ t: 'text', text: value });
const p = (...children: unknown[]) => ({ t: 'p', children });

test('a bare URL at the streaming edge waits for the full id and a delimiter or completion', () => {
  const first = 'https://papertok.app/explorer/author/A12';
  const final = first + '3';
  const list = (child: unknown) => [{ t: 'list', ordered: false, start: 1, items: [[p(child)]] }];
  const row = { t: 'link', link: { kind: 'author', path: '/explorer/author/A123', id: 'A123' }, children: [text(final)] };
  for (const address of [first, final]) {
    assert.deepEqual(parseAgentMarkdown('- ' + address, true), list({ t: 'pending', text: address }));
  }
  for (const separator of [' ', '\t', '\n']) {
    assert.deepEqual(parseAgentMarkdown('- ' + final + separator, true), list(row));
  }
  assert.deepEqual(parseAgentMarkdown('- ' + final), list(row));
  assert.deepEqual(parseAgentMarkdown('See ' + final + ' here.', true), [p(text('See '), row, text(' here.'))]);
  assert.deepEqual(parseAgentMarkdown('<' + final + '>', true), [p(row)]);
});

test('a trailing Markdown address is never autolinked while the agent is writing it', () => {
  const pending = { t: 'pending', text: 'Attention' };
  for (const suffix of ['', 'https://papertok.app/lists/valid', '<https://papertok.app/lists/valid>']) {
    const source = '[Attention](' + suffix;
    assert.deepEqual(parseAgentMarkdown('Read ' + source, true), [p(text('Read '), pending)]);
    assert.deepEqual(parseAgentMarkdown('- ' + source, true), [{ t: 'list', ordered: false, start: 1, items: [[p(pending)]] }]);
    assert.deepEqual(parseAgentMarkdown('`' + source + '`', true), [p({ t: 'code', text: source })]);
  }
  assert.deepEqual(parseAgentMarkdown('Use [1, 2] in the model.', true), [p(text('Use [1, 2] in the model.'))]);
});

test('paragraphs are split by blank lines and keep their line breaks', () => {
  assert.deepEqual(parseAgentMarkdown('The paper drops recurrence.\nIt keeps attention.\n\nIt trained faster.'), [
    p(text('The paper drops recurrence.\nIt keeps attention.')),
    p(text('It trained faster.')),
  ]);
});

test('headings, emphasis and inline code', () => {
  assert.deepEqual(parseAgentMarkdown('## What it **showed**\n\nUse *one* hop, not `n` hops, and _stop_.'), [
    { t: 'heading', level: 2, children: [text('What it '), { t: 'strong', children: [text('showed')] }] },
    p(text('Use '), { t: 'em', children: [text('one')] }, text(' hop, not '), { t: 'code', text: 'n' }, text(' hops, and '), { t: 'em', children: [text('stop')] }, text('.')),
  ]);
});

test('a tool name with underscores and a lone asterisk stay as written', () => {
  assert.deepEqual(parseAgentMarkdown('I called find_similar_papers with 2 * 3 results.'), [
    p(text('I called find_similar_papers with 2 * 3 results.')),
  ]);
});

test('lists keep their order, their start and what is nested under an item', () => {
  assert.deepEqual(parseAgentMarkdown('3. First\n4. Second\n   - inside\n\n- loose one\n\n- loose two'), [
    {
      t: 'list', ordered: true, start: 3,
      items: [
        [p(text('First'))],
        [p(text('Second')), { t: 'list', ordered: false, start: 1, items: [[p(text('inside'))]] }],
      ],
    },
    { t: 'list', ordered: false, start: 1, items: [[p(text('loose one'))], [p(text('loose two'))]] },
  ]);
});

test('a code block keeps its text as written, closed or still streaming', () => {
  assert.deepEqual(parseAgentMarkdown('```python\nx = a * b\n<b>not bold</b>\n```\nAfter.'), [
    { t: 'code', text: 'x = a * b\n<b>not bold</b>' },
    p(text('After.')),
  ]);
  assert.deepEqual(parseAgentMarkdown('```\nfirst line\nsecond'), [{ t: 'code', text: 'first line\nsecond' }]);
});

test('links to PaperTok become entity links and other web links external ones', () => {
  const key = encodePaperKey('arxiv', '1810.04805')!;
  assert.deepEqual(parseAgentMarkdown('See [BERT](https://papertok.app/paper/arxiv:1810.04805), the [list](https://papertok.app/lists/l_1 "My list") and [arXiv](https://arxiv.org/abs/1810.04805).'), [
    p(
      text('See '),
      { t: 'link', link: { kind: 'paper', key, path: `/paper/${key}` }, children: [text('BERT')] },
      text(', the '),
      { t: 'link', link: { kind: 'list', id: 'l_1', path: '/lists/l_1' }, children: [text('list')] },
      text(' and '),
      { t: 'link', link: { kind: 'external', href: 'https://arxiv.org/abs/1810.04805' }, children: [text('arXiv')] },
      text('.'),
    ),
  ]);
});

test('a bare address is a link, without the sentence’s full stop', () => {
  assert.deepEqual(parseAgentMarkdown('The preprint is at https://arxiv.org/abs/1706.03762.'), [
    p(text('The preprint is at '), { t: 'link', link: { kind: 'external', href: 'https://arxiv.org/abs/1706.03762' }, children: [text('https://arxiv.org/abs/1706.03762')] }, text('.')),
  ]);
});

test('a link that is not to the web keeps its words and loses its address', () => {
  assert.deepEqual(parseAgentMarkdown('[click](javascript:alert(1)) and [file](file:///etc/passwd)'), [
    p(text('click'), text(' and '), text('file')),
  ]);
});

test('raw HTML stays text and an image is only its description', () => {
  assert.deepEqual(parseAgentMarkdown('<img src="https://evil.example/x.png" onerror="alert(1)"> ![Figure 1](https://evil.example/track.png)'), [
    p(text('<img src="https://evil.example/x.png" onerror="alert(1)"> Figure 1')),
  ]);
});

test('a formula is left whole for the formula renderer', () => {
  assert.deepEqual(parseAgentMarkdown('The loss $L_{a}*x_{b}*$ falls, and it costs $5 or $10.'), [
    p(text('The loss $L_{a}*x_{b}*$ falls, and it costs $5 or $10.')),
  ]);
});

test('a link still arriving reads as text until its address closes', () => {
  assert.deepEqual(parseAgentMarkdown('- [BERT: Pre-training of Deep'), [
    { t: 'list', ordered: false, start: 1, items: [[p(text('[BERT: Pre-training of Deep'))]] },
  ]);
});

test('escaped marks are literal, and a rule between sections is dropped', () => {
  assert.deepEqual(parseAgentMarkdown('\\*not emphasis\\*\n\n---\n\nNext'), [p(text('*not emphasis*')), p(text('Next'))]);
});

test('the words of a link are its name', () => {
  const [block] = parseAgentMarkdown('[An *Image* is Worth `16x16` Words](https://papertok.app/paper/arxiv:2010.11929)');
  assert.equal(block.t === 'p' && inlineText(block.children), 'An Image is Worth 16x16 Words');
});

test('a long run of unmatched brackets stays literal and unclosed marks finish promptly', () => {
  const brackets = '['.repeat(20_000);
  assert.deepEqual(parseAgentMarkdown(brackets), [p(text(brackets))]);
  const hostile = `${brackets}${'*'.repeat(20_000)}${'`'.repeat(999)}`;
  const started = Date.now();
  parseAgentMarkdown(hostile);
  assert.ok(Date.now() - started < 2000);
});

test('brackets in code, a code block, a formula or an image description stay as written', () => {
  const blocks = parseAgentMarkdown('Use `[a, b]` and $[a,b]$ and \\([c]\\) and ![alt](https://example.org/x.png).\n\n```\n[wilde]\n```');
  assert.deepEqual(blocks, [
    p(text('Use '), { t: 'code', text: '[a, b]' }, text(' and $[a,b]$ and \\([c]\\) and alt.')),
    { t: 'code', text: '[wilde]' },
  ]);
});
