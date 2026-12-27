import test from 'node:test';
import assert from 'node:assert/strict';
import { readAgentLink } from './agent-links.ts';
import { encodePaperKey } from './public-navigation.ts';

const attention = encodePaperKey('arxiv', '1706.03762')!;

test('a paper link is read by its minted key', () => {
  assert.deepEqual(readAgentLink(`https://papertok.app/paper/${attention}`), { kind: 'paper', key: attention, path: `/paper/${attention}` });
});

test('a paper link written from an id a tool returned names the same paper', () => {
  for (const href of [
    'https://papertok.app/paper/arxiv:1706.03762',
    'https://papertok.app/paper/arxiv%3A1706.03762',
    'https://papertok.app/paper/1706.03762',
    `https://papertok.app/paper/${attention}?utm=agent#abstract`,
  ]) {
    assert.deepEqual(readAgentLink(href), { kind: 'paper', key: attention, path: `/paper/${attention}` }, href);
  }
});

test('a DOI keeps its slash whether or not the agent encoded it', () => {
  const key = encodePaperKey('doi', '10.1038/s41586-021-03819-2')!;
  assert.deepEqual(readAgentLink('https://papertok.app/paper/10.1038/s41586-021-03819-2'), { kind: 'paper', key, path: `/paper/${key}` });
  assert.deepEqual(readAgentLink('https://papertok.app/paper/doi:10.1038%2Fs41586-021-03819-2'), { kind: 'paper', key, path: `/paper/${key}` });
});

test('lists and feeds are read by their id', () => {
  assert.deepEqual(readAgentLink('https://papertok.app/lists/agent_4f2a'), { kind: 'list', id: 'agent_4f2a', path: '/lists/agent_4f2a' });
  assert.deepEqual(readAgentLink('https://papertok.app/feeds/feed-9'), { kind: 'feed', id: 'feed-9', path: '/feeds/feed-9' });
  assert.deepEqual(readAgentLink('https://papertok.app/lists/a%20b'), { kind: 'list', id: 'a b', path: '/lists/a%20b' });
});

test('links to profiles keep their destination and the fields that disambiguate a name', () => {
  for (const [kind, id] of [
    ['author', 'A123'], ['institution', 'I987'], ['topic', 'T23'],
    ['concept', 'C453'], ['project', 'project_321'], ['source', 'S343'],
  ]) {
    for (const section of ['explorer', 'public/entity']) {
      const path = `/${section}/${kind}/${id}`;
      assert.deepEqual(readAgentLink(`https://papertok.app${path}?utm=chat`), { kind, id, path });
    }
  }
  const path = '/explorer/author/Min%20Lee?paper=doi%3A10.1000%2F123';
  assert.deepEqual(readAgentLink(`https://papertok.app${path}#abstract`), { kind: 'author', id: 'Min Lee', path });
});

test('a shared list cannot be mistaken for a list created in the account', () => {
  const id = '07070707070707070707070707070707';
  const path = `/public/list/${id}`;
  assert.deepEqual(readAgentLink(`https://papertok.app${path}`), { kind: 'shared-list', id, path });
});

test('other pages of PaperTok and other sites leave through the browser', () => {
  for (const href of [
    'https://arxiv.org/abs/1706.03762',
    'https://papertok.app/settings/privacy',
    'https://papertok.app/lists',
    'https://papertok.app/lists/a/b',
    'https://papertok.app/feeds/__all__',
    'https://papertok.app/paper/not-a-paper',
    'https://papertok.app/public/list/ordinary-list',
    'https://papertok.app/public/entity/author/A123/extra',
    'https://papertok.app/explorer/paper/W123',
    'https://papertok.app/explorer/institution/I12%2Fother',
    'https://papertok.app/explorer/topic/T12%00',
    'https://papertok.app/explorer/author/%GG',
    'https://papertok.app.evil.example/explorer/author/A123',
    'https://papertok.app.evil.example/paper/arxiv:1706.03762',
    'http://papertok.app/paper/arxiv:1706.03762',
  ]) {
    assert.equal(readAgentLink(href)?.kind, 'external', href);
  }
});

test('an address that is not a web link is not followed', () => {
  for (const href of ['javascript:alert(1)', 'data:text/html,<p>x', 'file:///etc/passwd', 'papertok://paper/x', '/paper/x', '', null, 'https://user:pw@papertok.app/lists/x', `https://example.com/${'a'.repeat(3000)}`]) {
    assert.equal(readAgentLink(href), null, String(href));
  }
});
