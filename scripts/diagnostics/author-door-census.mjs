// Count links on mounted feed cards before and after author enrichment.
//
//   PROFILE_DIR=~/.papertok-probe-profile ORIGIN=http://localhost:5174 \
//     node scripts/diagnostics/author-door-census.mjs [waitMs]
//   SCROLL=8 PROFILE_DIR=… node scripts/diagnostics/author-door-census.mjs 15000
//
// Close Chrome before reusing a disposable profile signed into one emulator
// account. The script keeps the profile. Protected Worker routes reject
// emulator tokens, so this sample cannot measure production coverage.
//
// SCROLL pages down before the first count. Each count opens the inline
// author lists and groups mounted links by OpenAlex ID (fast), ORCID (orcid)
// or name (slow). These labels describe routes. The script does not time them.
// One long byline can dominate the count. The feed can mount different cards
// between samples, so a change alone does not prove that IDs arrived.
//
// Separately, the newest local feed snapshot gives OpenAlex ID coverage for
// the first three authors of each saved card (shownFast) and all its authors
// (allFast). It can include cards outside the viewport.
import { setTimeout as sleep } from 'node:timers/promises';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractOrcid } from '../../src/services/orcid-service.ts';
import { connectPage, launchChrome } from './chrome-probe.mjs';

const PORT = Number(process.env.PORT || 9231);
const ORIGIN = process.env.ORIGIN || 'http://localhost:5174';
const OWN_PROFILE = !process.env.PROFILE_DIR;
const PROFILE = process.env.PROFILE_DIR || join(tmpdir(), `papertok-door-census-${process.pid}`);
const WAIT_MS = Number(process.argv[2] || 20000);

// The web card mounts its author links on the first expansion. Cards can
// change while enrichment is running, so open any new ones on both passes.
const CENSUS = `(async () => {
  for (const button of document.querySelectorAll('.pc-authors-more[aria-expanded="false"]')) {
    button.click();
  }
  await new Promise(requestAnimationFrame);
  const links = [...document.querySelectorAll('a.pc-author-link[href]')].map((a) => a.getAttribute('href'));

  const keys = Object.keys(localStorage).filter((k) => k.startsWith('papertok_feed_snapshot_'));
  const snaps = keys.map((k) => { try { return { k, v: JSON.parse(localStorage.getItem(k)) }; } catch { return null; } })
    .filter((s) => s && Array.isArray(s.v?.papers) && s.v.papers.length);
  const snap = snaps.sort((a, b) => (b.v.savedAt || 0) - (a.v.savedAt || 0))[0];

  const OPENALEX_AUTHOR = /(?:^|\\/)(A\\d+)$/i;
  const hasOaId = (author) => {
    const raw = typeof author === 'string' ? '' : String(author?.id || author?.openAlexId || '').trim();
    return OPENALEX_AUTHOR.test(raw);
  };

  let papers = [];
  if (snap) {
    papers = snap.v.papers.map((p) => {
      const authors = Array.isArray(p.authors) ? p.authors : [];
      const shown = authors.slice(0, 3);
      return {
        id: p.id,
        primary: p.sources?.primary || '?',
        enrichedBy: (p.sources?.enrichedBy || []).join('+') || '-',
        arxivId: p.arxivId || null,
        doi: p.doi || null,
        authors: authors.length,
        shown: shown.length,
        shownFast: shown.filter(hasOaId).length,
        allFast: authors.filter(hasOaId).length,
        // What the OpenAlex enrichment blob actually carries — the question is
        // whether the id is present in the paper and merely not propagated.
        hasOpenAlexBlob: !!p.openAlex,
        openAlexKeys: p.openAlex ? Object.keys(p.openAlex).sort().join(',') : '',
        openAlexHasAuthors: !!(p.openAlex && (p.openAlex.authors || p.openAlex.authorships)),
        firstAuthorId: authors[0] ? String(authors[0].id ?? 'null') : '(none)',
      };
    });
  }

  const sum = (f) => papers.reduce((n, p) => n + f(p), 0);
  return {
    links,
    snapshotKey: snap ? snap.k : null,
    snapshotAgeMs: snap ? Date.now() - (snap.v.savedAt || 0) : null,
    papers,
    data: {
      papers: papers.length,
      shownLinks: sum((p) => p.shown),
      shownFast: sum((p) => p.shownFast),
      allAuthors: sum((p) => p.authors),
      allFast: sum((p) => p.allFast),
      papersWithOpenAlexBlob: papers.filter((p) => p.hasOpenAlexBlob).length,
      papersWhoseBlobHasAuthors: papers.filter((p) => p.openAlexHasAuthors).length,
      byPrimary: papers.reduce((acc, p) => { acc[p.primary] = (acc[p.primary] || 0) + 1; return acc; }, {}),
    },
  };
})()`;

async function census(cdp) {
  const { links, ...snapshot } = await cdp.eval(CENSUS);
  if (!links.length) throw new Error('No author links mounted. Check the feed and the saved session.');

  // A paper reference can accompany both an ORCID and a name.
  const ids = links.map((href) => decodeURIComponent(new URL(href, ORIGIN).pathname.split('/').at(-1)));
  const fast = ids.filter((id) => /^A\d+$/.test(id)).length;
  const orcid = ids.filter(extractOrcid).length;
  const dom = {
    total: links.length,
    fast,
    orcid,
    slow: links.length - fast - orcid,
    publicMode: links.filter((href) => href.startsWith('/public/entity/')).length,
    sample: links.slice(0, 6),
  };
  return { dom, ...snapshot };
}

const chrome = launchChrome(PORT, PROFILE);
try {
  const cdp = await connectPage(PORT);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const consoleLines = [];
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (consoleLines.length < 60) consoleLines.push(`${p.type}: ${(p.args || []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200)}`);
  });

  await cdp.send('Page.navigate', { url: `${ORIGIN}/?probe=${Date.now()}#/` });

  for (let i = 0; i < 400; i++) {
    if (await cdp.eval(`!!document.querySelector('.navbar-avatar') && !!document.querySelector('.pc-authors-more')`).catch(() => false)) break;
    await sleep(100);
  }
  const signedIn = await cdp.eval(`!!document.querySelector('.navbar-avatar')`);
  console.log('signed in:', signedIn);
  if (!signedIn) throw new Error('Use a profile signed in to the local emulator.');

  if (process.env.SCROLL) {
    for (let i = 0; i < Number(process.env.SCROLL); i++) {
      await cdp.eval(`(() => { const el = document.querySelector('.feed-container, .feed, #main-content'); (el || window).scrollBy ? (el || window).scrollBy(0, window.innerHeight) : window.scrollBy(0, window.innerHeight); return true; })()`).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 }).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 }).catch(() => {});
      await sleep(900);
    }
  }
  const before = await census(cdp);
  console.log('first author link:', before.dom.sample[0]);
  console.log('--- census BEFORE waiting out enrichment ---');
  console.log(JSON.stringify(before.dom));
  await sleep(WAIT_MS);
  const after = await census(cdp);

  console.log('--- census AFTER', WAIT_MS, 'ms ---');
  console.log(JSON.stringify({ dom: after.dom, data: after.data, snapshotKey: after.snapshotKey, snapshotAgeMs: after.snapshotAgeMs }, null, 2));
  console.log('--- per paper ---');
  for (const p of after.papers) console.log(JSON.stringify(p));
  if (consoleLines.length) { console.log('--- console ---'); consoleLines.forEach((l) => console.log(l)); }
  // Opt-in, and never inside the repo by default: a run should not leave an
  // untracked blob behind next to the script.
  if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify({ before, after }, null, 2));
} finally {
  chrome.kill();
  await sleep(300);
  if (OWN_PROFILE) rmSync(PROFILE, { recursive: true, force: true });
}
