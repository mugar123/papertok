// CPU profile of a route transition: feed → topic page (a topic pill) and back.
//   PROFILE_DIR=~/.papertok-probe-profile ORIGIN=http://localhost:5173 node scripts/diagnostics/route-transition-profile.mjs
import { setTimeout as sleep } from 'node:timers/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { connectPage, launchChrome } from './chrome-probe.mjs';
const PORT = Number(process.env.PORT || 9231);
const ORIGIN = process.env.ORIGIN || 'http://localhost:5173';
const PROFILE = (process.env.PROFILE_DIR || join(tmpdir(), `papertok-routeprof-${process.pid}`)).replace(/^~/, homedir());
const OUT = process.env.OUT || join(tmpdir(), 'route-transition-profile.json');
const short = (url) => (url || '').replace(/^.*\/(src|node_modules\/\.vite\/deps|node_modules)\//, '$1/').replace(/\?.*$/, '');
function aggregate(profile, limit = 18) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map(); for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const self = new Map(), incl = new Map(); let total = 0;
  const key = (n) => `${n.callFrame.functionName || '(anon)'} — ${short(n.callFrame.url)}:${n.callFrame.lineNumber + 1}`;
  for (let i = 0; i < profile.samples.length; i++) {
    const dt = (profile.timeDeltas[i] || 0) / 1000; total += dt;
    const leaf = byId.get(profile.samples[i]); if (!leaf) continue;
    const lk = key(leaf); if (!/^\((program|idle|garbage collector|root)\)/.test(leaf.callFrame.functionName)) self.set(lk, (self.get(lk) || 0) + dt);
    const seen = new Set(); let id = leaf.id;
    while (id !== undefined) { const n = byId.get(id); const k = key(n); if (!seen.has(k) && !/^\((program|idle|garbage collector|root)\)/.test(n.callFrame.functionName)) { seen.add(k); incl.set(k, (incl.get(k) || 0) + dt); } id = parent.get(id); }
  }
  const top = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([k, v]) => `${String(Math.round(v)).padStart(5)} ms  ${k}`);
  return { sampledMs: Math.round(total), self: top(self), inclusive: top(incl) };
}
const chrome = launchChrome(PORT, PROFILE);
try {
  const cdp = await connectPage(PORT);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 250 });
  const waitFor = async (expr, limit = 40000) => { const s = Date.now(); while (Date.now() - s < limit) { if (await cdp.eval(expr).catch(() => false)) return true; await sleep(50); } return false; };
  await cdp.send('Page.navigate', { url: `${ORIGIN}/?probe=${Date.now()}#/` });
  if (!(await waitFor(`!!document.querySelector('.pc .pc-topic-link')`))) throw new Error('feed did not show a topic pill');
  await cdp.eval(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>/Not now|Ahora no/i.test(x.textContent)); b&&b.click(); return true;})()`);
  await sleep(2500);
  const signedIn = await cdp.eval(`!document.querySelector('a[href*="login"]') && !![...document.querySelectorAll('button')].find(b=>/Preferences|Preferencias/i.test(b.getAttribute('aria-label')||''))`);
  const results = { origin: ORIGIN, signedIn };
  const run = async (label, expr) => {
    await cdp.send('Profiler.start'); const t0 = Date.now();
    await cdp.eval(expr); await sleep(2000);
    const { profile } = await cdp.send('Profiler.stop');
    results[label] = { wallMs: Date.now() - t0, route: await cdp.eval('location.hash'), domNodes: await cdp.eval('document.getElementsByTagName("*").length'), ...aggregate(profile) };
  };
  await run('IDA', `(()=>{document.querySelector('.pc[data-active="true"] .pc-topic-link, .pc .pc-topic-link').click(); return true;})()`);
  await run('VUELTA', `(()=>{history.back(); return true;})()`);
  writeFileSync(OUT, JSON.stringify(results, null, 2));
  for (const k of ['IDA', 'VUELTA']) { const r = results[k]; console.log(`\n══════ ${k}  ruta=${r.route}  nodosDOM=${r.domNodes}  muestreado=${r.sampledMs} ms  sesión=${signedIn}`); console.log('── self:'); console.log(r.self.join('\n')); console.log('── inclusivo:'); console.log(r.inclusive.join('\n')); }
} finally { chrome.kill('SIGKILL'); }
