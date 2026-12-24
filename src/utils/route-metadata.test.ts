import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routePageKey, routeTitle, routeLabel } from './route-metadata.ts'

test('titles the main authenticated routes', () => {
  assert.equal(routeTitle('/feed'), 'For you | PaperTok')
  assert.equal(routeTitle('/lists'), 'My lists | PaperTok')
  assert.equal(routeTitle('/following'), 'Following | PaperTok')
  assert.equal(routeTitle('/recent'), 'Most recent | PaperTok')
  assert.equal(routeLabel('/recent'), 'Most recent')
  assert.equal(routeTitle('/search'), 'Search | PaperTok')
  assert.equal(routeTitle('/help'), 'Help | PaperTok')
  assert.equal(routeLabel('/help'), 'Help')
})

test("the Mac app's Editor page is titled and announced as Editor, not as the feed it came from", () => {
  assert.equal(routeTitle('/editor'), 'Editor | PaperTok')
  assert.equal(routeLabel('/editor'), 'Editor')
})

test('normalizes trailing slashes', () => {
  assert.equal(routeTitle('/lists/'), 'My lists | PaperTok')
})

test("one of the account's lists is titled and announced as the lists are, without its id", () => {
  assert.equal(routeLabel('/lists/list_0a1b2c3d4e5f60718293a4b5'), 'My lists')
  assert.equal(routeTitle('/lists/list_1732600000000/'), 'My lists | PaperTok')
  // Nothing deeper is a route.
  assert.equal(routeLabel('/lists/list_1/extra'), null)
  assert.equal(routeTitle('/lists/list_1/extra'), null)
})

test('the lists and a list opened by its address are one page, as the settings pages are', () => {
  assert.equal(routePageKey('/lists'), '/lists')
  assert.equal(routePageKey('/lists/list_0a1b2c3d4e5f60718293a4b5'), '/lists')
  assert.equal(routePageKey('/settings/privacy'), '/settings')
  // Every other address is its own page: two feeds are two pages.
  assert.equal(routePageKey('/feeds/abcd1234'), '/feeds/abcd1234')
  assert.equal(routePageKey('/feed'), '/feed')
  assert.equal(routePageKey('/listserv'), '/listserv')
})

test('desktop sidebar lists each get a page transition while the folder index keeps its own location', t => {
  const sections = [
    ['/lists/__favorites__', 'Favorites'],
    ['/lists/__read_later__', 'Read later'],
    ['/lists/__read__', 'Reading history'],
  ]
  for (const [path] of sections) {
    assert.equal(routePageKey(path), '/lists', 'web lists open in place')
    assert.equal(routeLabel(path), 'My lists')
  }
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} })
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop') })
  for (const [path, name] of sections) {
    assert.equal(routePageKey(path), path)
    assert.equal(routePageKey(path + '/'), path)
    assert.equal(routeLabel(path), name)
    assert.equal(routeTitle(path), name + ' | PaperTok')
    assert.notEqual(routePageKey(path, 'from-reader'), routePageKey(path))
  }
  const folder = '/lists/list_1732600000000'
  assert.notEqual(routePageKey(folder), routePageKey('/lists'))
  assert.notEqual(routePageKey(folder), routePageKey('/lists/list_1732600000001'))
  assert.equal(routePageKey(folder + '/'), routePageKey(folder))
  assert.equal(routeTitle(folder), 'My lists | PaperTok')
  assert.equal(routeLabel('/lists/list_1732600000000'), 'My lists')
})

test('announces and titles public conference pages', () => {
  assert.equal(routeLabel('/conferences'), 'Conference calendar')
  assert.equal(routeTitle('/conferences'), 'Conference calendar | PaperTok')
  assert.equal(routeTitle('/conferences/'), 'Conference calendar | PaperTok')
  assert.equal(routeLabel('/conferences/%6Eeurips-2026'), 'NeurIPS 2026')
  assert.equal(routeTitle('/conferences/missing'), 'Conference not found | PaperTok')
})

test('returns null for self-titled and unknown routes', () => {
  // The settings pages and the public pages already manage document.title
  // themselves (settings-page.tsx, usePublicPageMetadata); the announcer must
  // not fight them.
  assert.equal(routeTitle('/settings'), null)
  for (const page of ['profile', 'discovery', 'reading', 'agents', 'notifications', 'privacy']) {
    assert.equal(routeTitle(`/settings/${page}`), null, `/settings/${page}`)
  }
  assert.equal(routeTitle('/paper/x'), null)
  assert.equal(routeTitle('/nonsense'), null)
})

test('labels announce even self-titled routes', () => {
  // Each settings page titles itself "<page> · Settings", so the
  // announcement must match that rather than a different word.
  assert.equal(routeLabel('/settings'), 'Settings')
  assert.equal(routeLabel('/settings/profile'), 'Account · Settings')
  assert.equal(routeLabel('/settings/privacy'), 'Privacy · Settings')
  assert.equal(routeLabel('/settings/agents'), 'Agents · Settings')
  assert.equal(routeLabel('/nonsense'), null)
})

test('a custom feed is called by its name', () => {
  assert.equal(routeLabel('/feeds/abcd1234', [{ id: 'abcd1234', name: 'Thesis' }]), 'Thesis')
  assert.equal(routeTitle('/feeds/abcd1234/', [{ id: 'abcd1234', name: 'Thesis' }]), 'Thesis | PaperTok')
  assert.equal(routeLabel('/feeds/unknown', []), null)
})

test('a custom feed this account\'s list does not name is titled "Your feed", so no earlier title stays', () => {
  // Before the account's list answers, as after a switch of account, and for
  // an id the list lacks.
  assert.equal(routeTitle('/feeds/abcd1234', []), 'Your feed | PaperTok')
  assert.equal(routeTitle('/feeds/unknown', [{ id: 'abcd1234', name: 'Thesis' }]), 'Your feed | PaperTok')
})


test('a list over the reader has its own page even when the paper opened from another list', () => {
  assert.equal(routePageKey('/lists/list_a', 'first'), '/lists/list_a:first')
  assert.equal(routePageKey('/lists/list_b', 'first'), '/lists/list_b:first')
  assert.equal(routePageKey('/lists/list_b/', 'first'), '/lists/list_b:first')
  assert.equal(routePageKey('/lists/list_a'), '/lists')
  assert.equal(routePageKey('/paper/cited', 'first'), '/paper/cited')
  assert.notEqual(routePageKey('/lists/list_a', 'first'), routePageKey('/lists/list_a', 'second'), 'opening the same list from a second paper starts a new entrance')
})

test('a chat link to the page underneath the reader starts a distinct visit and can return', () => {
  for (const address of ['/paper/abc', '/feeds/gravitation', '/explorer/author/A123', '/public/list/example']) {
    const below = routePageKey(address)
    const first = routePageKey(address, 'first', true)
    assert.notEqual(first, below)
    assert.notEqual(routePageKey(address, 'second', true), first)
    assert.equal(routePageKey(address, 'first', true), first, 'history restores this same entry')
    assert.equal(routePageKey(address, undefined, true), below, 'a chat without a parked reader uses normal routes')
  }
})
