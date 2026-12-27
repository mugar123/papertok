import assert from 'node:assert/strict';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { copyStorage } from './copy-storage.ts';
import { prepareLegacyStorage, readLegacyStorage } from './legacy-storage.ts';

function origin(host: string) {
  return Buffer.from(`\x05\0\0\0\x01tauri\x09\0\0\0\x01${host}\0`);
}

const local = origin('localhost');

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'papertok storage #%'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const profile = join(home, 'Chromium');
  mkdirSync(profile);
  const root = join(home, 'Library', 'WebKit', 'app.papertok.desktop', 'WebsiteData', 'Default');
  const site = join(root, 'a', 'b');
  const database = join(site, 'LocalStorage', 'localstorage.sqlite3');
  mkdirSync(dirname(database), { recursive: true });
  writeFileSync(join(site, 'origin'), Buffer.concat([local, local]));
  return { home, profile, site, database, read: () => readLegacyStorage(home, profile) };
}

function store(path: string, values: Record<string, string | Buffer>, snapshot?: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)');
    const insert = db.prepare('INSERT INTO ItemTable VALUES (?, ?)');
    for (const [key, value] of Object.entries(values)) {
      insert.run(key, typeof value === 'string' ? Buffer.from(value, 'utf16le') : value);
    }
    if (snapshot) {
      for (const suffix of ['', '-wal', '-shm']) copyFileSync(path + suffix, snapshot + suffix);
    }
  } finally {
    db.close();
  }
}

function files(path: string) {
  return readdirSync(path).map(name => [name, readFileSync(join(path, name))]);
}

test('display choices, list order and intact account-scoped drafts migrate without changing WebKit files', async t => {
  const { database, read } = fixture(t);
  const expected = {
    papertok_theme: 'dark', papertok_reader_show_abstract: 'true', papertok_reader_notes_width: '350',
    papertok_reader_pdf_zoom: '1.25', papertok_editor_pdf_zoom: '0.5', papertok_sidebar_collapsed: '0',
    'papertok_sidebarEditorOpen:ada%2Fmac': '0',
    'papertok_listOrder:ada%2Fmac': '["favorites","work","computer science"]',
    'papertok_listOrder:ada%2Fmac:lab%3A1': '["arxiv:2301.00001","doi:10.1/2"]',
    'papertok_listOrder:grace': '["personal"]',
    'papertok_editorDrafts:ada%2Fmac': JSON.stringify({
      'arxiv:1': { projectId: 'p1', files: {
        'main.tex': { revision: 'r1', text: 'Δ 🧪', asides: ['borrador'], conflict: true },
        'other.tex': { revision: 'r2', text: null, asides: ['draft'] },
      } },
    }),
    'papertok_editorDrafts:grace': JSON.stringify({
      'arxiv:1': { projectId: 'p2', files: { 'main.tex': { revision: 'r3', text: 'Other account', asides: [] } } },
    }),
  };
  store(database, {
    ...expected, 'firebase:authUser:token': 'secret', papertok_sign_in_redirect: 'session',
    papertok_openalex_cache_v1: 'history', 'papertok_ownProfile:ada': 'profile', papertok_reader_secret: 'secret',
    'papertok_editorDrafts:': 'unscoped', 'papertok_editorDrafts:ada:token': 'unrelated',
    'papertok_agentSettings:%ZZ': 'malformed uid', 'papertok_sidebarEditorOpen:ada/mac': '1',
    'papertok_listOrder:': '["unscoped"]', 'papertok_listOrder:ada:': '["empty"]',
    'papertok_listOrder:ada:%ZZ': '["invalid"]', 'papertok_listOrder:ada:folder:extra': '[]',
    'papertok_listOrder:ada:mistyped': '["id",17]', 'papertok_listOrder:ada:corrupt': 'other',
  });
  const before = files(dirname(database));
  const result = await read();
  assert.ok(result);
  assert.deepEqual(Object.fromEntries(result), expected);
  assert.deepEqual(files(dirname(database)), before);
});

test('disabled agents and permissions survive while binary paths and unknown fields stay behind', async t => {
  const { database, read } = fixture(t);
  const keep = {
    panelWidth: 350, defaultAgent: 'codex', enabledAgents: { claude: false }, models: { codex: 'gpt-6' },
    permissions: { readAccount: false, editPaperSource: false, createFeeds: false }, lastProjectId: 'work',
  };
  store(database, {
    'papertok_agentSettings:ada': JSON.stringify({ ...keep, binaryOverrides: { codex: '/untrusted' }, token: 'secret' }),
    'papertok_agentSettings:': JSON.stringify(keep),
  });
  const result = await read();
  assert.ok(result);
  assert.deepEqual(result.map(([key, value]) => [key, JSON.parse(value)]), [['papertok_agentSettings:ada', keep]]);
});

test('only a matching top-level and embedded origin can supply preferences', async t => {
  const { database, site, read } = fixture(t);
  store(database, { papertok_theme: 'light' });
  const foreign = origin('otherhost');
  for (const bytes of [[foreign, local], [local, foreign], [local], [local, local, Buffer.of(0)]]) {
    writeFileSync(join(site, 'origin'), Buffer.concat(bytes));
    assert.deepEqual(await read(), []);
  }
});

test('conflicting copies of the same origin require a retry instead of an arbitrary choice', async t => {
  const { database, site, read } = fixture(t);
  const other = join(dirname(site), 'c');
  mkdirSync(join(other, 'LocalStorage'), { recursive: true });
  copyFileSync(join(site, 'origin'), join(other, 'origin'));
  store(database, { papertok_theme: 'light' });
  store(join(other, 'LocalStorage', 'localstorage.sqlite3'), { papertok_theme: 'dark' });
  await assert.rejects(read(), /multiple/);
});

test('a symlink cannot redirect a directory, the origin proof or the database', async t => {
  const { database, site, home, read } = fixture(t);
  store(database, { papertok_theme: 'light' });
  for (const path of [join(home, 'Library', 'WebKit'), dirname(site), site, join(site, 'origin'), dirname(database), database]) {
    const target = join(home, 'elsewhere');
    renameSync(path, target);
    symlinkSync(target, path);
    assert.deepEqual(await read(), []);
    rmSync(path);
    renameSync(target, path);
  }
});

const unexpectedCopy = () => assert.fail('No data should be copied.');

test('a missing source never opens an import page and does not import later', async t => {
  const { home, profile, database, read } = fixture(t);
  assert.deepEqual(await read(), []);
  assert.equal(await prepareLegacyStorage(home, profile, unexpectedCopy, assert.fail), true);
  store(database, { papertok_theme: 'light' });
  assert.equal(await read(), null);
});

test('quitting after a failed read blocks startup and leaves the import available for retry', async t => {
  const { home, profile, database, read } = fixture(t);
  writeFileSync(database, 'invalid database');
  assert.equal(await prepareLegacyStorage(home, profile, unexpectedCopy, async () => 'quit'), false);
  assert.deepEqual(readdirSync(profile), []);
  const copied: [string, string][] = [];
  const ready = await prepareLegacyStorage(home, profile, async rows => { copied.push(...rows); }, async failure => {
    assert.equal(failure, 'import');
    rmSync(database);
    store(database, { papertok_theme: 'light' });
    return 'retry';
  });
  assert.equal(ready, true);
  assert.deepEqual(copied, [['papertok_theme', 'light']]);
  writeFileSync(database, 'invalid database');
  assert.equal(await read(), null);
});

test('a permanent skip prevents a repaired source from restoring deleted drafts or agent permissions', async t => {
  const { home, profile, database } = fixture(t);
  writeFileSync(database, 'invalid database');
  assert.equal(await prepareLegacyStorage(home, profile, unexpectedCopy, async () => 'skip'), true);
  rmSync(database);
  store(database, {
    'papertok_editorDrafts:ada': JSON.stringify({
      'arxiv:1': { projectId: 'p', files: { 'main.tex': { revision: 'r', text: 'deleted', asides: [] } } },
    }),
    'papertok_agentSettings:ada': JSON.stringify({ permissions: { readAccount: true } }),
  });
  assert.equal(await prepareLegacyStorage(home, profile, unexpectedCopy, assert.fail), true);
});

test('a partial write rolls back only new keys and retry preserves existing Chromium choices', async t => {
  const { home, profile, database, read } = fixture(t);
  store(database, { papertok_theme: 'dark', papertok_reader_pdf_zoom: '2', papertok_editor_pdf_zoom: '3' });
  const values = new Map([['papertok_theme', 'light']]);
  let full = true;
  const ready = await prepareLegacyStorage(home, profile, async rows => copyStorage(rows, {
    getItem: key => values.get(key) ?? null,
    setItem(key, value) {
      if (full && values.size > 1) throw new Error('Storage full');
      values.set(key, value);
    },
    removeItem: key => values.delete(key),
  }), async failure => {
    assert.equal(failure, 'import');
    assert.equal(full, true);
    assert.deepEqual(Object.fromEntries(values), { papertok_theme: 'light' });
    full = false;
    return 'retry';
  });
  assert.equal(ready, true);
  assert.equal(full, false);
  assert.deepEqual(Object.fromEntries(values), {
    papertok_theme: 'light', papertok_reader_pdf_zoom: '2', papertok_editor_pdf_zoom: '3',
  });
  assert.equal(await read(), null);
});

test('a failed marker write blocks startup even after a skip and retries without copying twice', async t => {
  const { home, profile, database, read } = fixture(t);
  rmSync(profile, { recursive: true });
  writeFileSync(database, 'invalid database');
  const failures: string[] = [];
  const skipped = await prepareLegacyStorage(home, profile, unexpectedCopy, async failure => {
    failures.push(failure);
    return failure === 'import' ? 'skip' : 'quit';
  });
  assert.equal(skipped, false);
  assert.deepEqual(failures, ['import', 'marker']);
  rmSync(database);
  store(database, { papertok_theme: 'light' });
  let copies = 0;
  const ready = await prepareLegacyStorage(home, profile, async () => { copies++; }, async failure => {
    assert.equal(failure, 'marker');
    mkdirSync(profile);
    return 'retry';
  });
  assert.equal(ready, true);
  assert.equal(copies, 1);
  assert.equal(await read(), null);
});

test('a closed database with a pending write-ahead log preserves the latest commit and all source files', async t => {
  const { home, database, read } = fixture(t);
  store(join(home, 'temporary.sqlite3'), { papertok_theme: 'light' }, database);
  const before = files(dirname(database));
  assert.deepEqual(await read(), [['papertok_theme', 'light']]);
  assert.deepEqual(files(dirname(database)), before);
  const sidecar = join(home, 'elsewhere');
  renameSync(database + '-shm', sidecar);
  await assert.rejects(read(), /shared memory/);
  symlinkSync(sidecar, database + '-shm');
  await assert.rejects(read(), /shared memory/);
});

test('invalid draft data never counts as a successful import', async t => {
  const { database, read } = fixture(t);
  for (const value of [Buffer.of(1), '{', '{"paper":{"files":{}}}', '{"paper":{"projectId":"p","files":{"main.tex":{}}}}']) {
    store(database, { 'papertok_editorDrafts:ada': value });
    await assert.rejects(read());
    rmSync(database);
  }
});
