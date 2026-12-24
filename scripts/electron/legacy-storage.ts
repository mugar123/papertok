import { lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const marker = 'webkit-storage-imported';
// WebKit stores the top-level and embedded origins in sequence. Both must be tauri://localhost.
const origin = Buffer.from('0500000001746175726909000000016c6f63616c686f737400'.repeat(2), 'hex');

function entry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function directories(path: string) {
  return readdirSync(path, { withFileTypes: true })
    .filter(child => child.isDirectory()).map(child => join(path, child.name));
}

function findDatabase(home: string) {
  let root = home;
  for (const part of ['Library', 'WebKit', 'app.papertok.desktop', 'WebsiteData', 'Default']) {
    root = join(root, part);
    if (!entry(root)?.isDirectory()) return;
  }
  let database: string | undefined;
  for (const directory of directories(root).flatMap(directories)) {
    const file = join(directory, 'origin');
    const info = entry(file);
    if (!info?.isFile() || info.size !== origin.length || !readFileSync(file).equals(origin)) continue;
    const storage = join(directory, 'LocalStorage');
    const path = join(storage, 'localstorage.sqlite3');
    if (!entry(storage)?.isDirectory() || !entry(path)?.isFile()) continue;
    if (database) throw new Error('Found multiple PaperTok WebKit databases.');
    database = path;
  }
  return database;
}

function readOnlyUrl(path: string) {
  // Even a read-only SQLite connection can create or update a shared-memory file.
  // Immutable mode avoids that, but ignores edits still in the write-ahead log.
  const wal = entry(path + '-wal');
  if (entry(path + '-journal')?.size || (wal && !wal.isFile())) {
    throw new Error('Cannot safely read the WebKit journal.');
  }
  const url = pathToFileURL(path);
  if (wal?.size) {
    if (!entry(path + '-shm')?.isFile()) throw new Error('Missing WebKit shared memory.');
    url.search = 'mode=ro&readonly_shm=1';
  } else {
    url.search = 'mode=ro&immutable=1';
  }
  return url.href;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validDraft(draft: unknown) {
  return record(draft) && typeof draft.revision === 'string' &&
    (draft.text === null || typeof draft.text === 'string') &&
    Array.isArray(draft.asides) && draft.asides.every(item => typeof item === 'string') &&
    (draft.conflict === undefined || draft.conflict === true) &&
    Object.keys(draft).every(key => ['revision', 'text', 'asides', 'conflict'].includes(key));
}

const toggle = (value: string) => value === '0' || value === '1';

function zoom(value: string) {
  const factor = Number(value);
  return String(factor) === value && factor >= 0.5 && factor <= 4;
}

const preferences = new Map<string, (value: string) => boolean>([
  ['papertok_theme', value => value === 'light' || value === 'dark'],
  ['papertok_sidebar_collapsed', toggle],
  ['papertok_reader_show_abstract', value => value === 'true'],
  ['papertok_reader_notes_width', value => /^\d{3}$/.test(value) && Number(value) >= 256 && Number(value) <= 560],
  ['papertok_reader_pdf_zoom', zoom],
  ['papertok_editor_pdf_zoom', zoom],
]);

function importValue(key: string, value: string) {
  const valid = preferences.get(key);
  if (valid) return valid(value) ? value : undefined;
  const match = /^papertok_(editorDrafts|sidebarEditorOpen|agentSettings|listOrder):([^:]+)(?::([^:]+))?$/.exec(key);
  if (!match || (match[3] && match[1] !== 'listOrder')) return;
  try {
    for (const part of [match[2], match[3]]) {
      if (part && encodeURIComponent(decodeURIComponent(part)) !== part) return;
    }
  } catch {
    return;
  }
  if (match[1] === 'sidebarEditorOpen') return toggle(value) ? value : undefined;

  let stored: unknown;
  try {
    stored = JSON.parse(value);
  } catch {
    if (match[1] === 'listOrder') return;
    throw new Error('Invalid WebKit account data.');
  }
  if (match[1] === 'listOrder') {
    return Array.isArray(stored) && stored.every(id => typeof id === 'string') ? value : undefined;
  }
  if (!record(stored)) throw new Error('Invalid WebKit account data.');
  if (match[1] === 'agentSettings') {
    // Keep permission refusals and disabled agents. Executable paths need a fresh choice.
    const { panelWidth, defaultAgent, enabledAgents, models, permissions, lastProjectId } = stored;
    return JSON.stringify({ panelWidth, defaultAgent, enabledAgents, models, permissions, lastProjectId });
  }
  for (const paper of Object.values(stored)) {
    if (!record(paper) || typeof paper.projectId !== 'string' || !record(paper.files) ||
      Object.keys(paper).some(key => key !== 'projectId' && key !== 'files') || !Object.values(paper.files).every(validDraft)) {
      throw new Error('Could not read the previous editor drafts.');
    }
  }
  return value;
}

export async function readLegacyStorage(home: string, profile: string): Promise<[string, string][] | null> {
  if (entry(join(profile, marker))?.isFile()) return null;
  const path = findDatabase(home);
  if (!path) return [];
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(readOnlyUrl(path), { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    const keys = [...preferences.keys()];
    // Bound each value by the WebKit editor's per-account draft budget.
    const maxBytes = 2_000_000;
    const rows = db.prepare(`
      SELECT key, CASE WHEN length(value) <= ? THEN value END AS value FROM ItemTable
      WHERE key IN (${keys.map(() => '?').join(',')})
        OR key GLOB 'papertok_agentSettings:?*' OR key GLOB 'papertok_listOrder:?*'
        OR key GLOB 'papertok_editorDrafts:?*' OR key GLOB 'papertok_sidebarEditorOpen:?*'
    `);
    const entries: [string, string][] = [];
    for (const { key, value } of rows.iterate(maxBytes, ...keys)) {
      if (typeof key !== 'string') continue;
      if (!(value instanceof Uint8Array) || value.length % 2) throw new Error('Invalid WebKit storage value.');
      const decoded = importValue(key, Buffer.from(value).toString('utf16le'));
      if (decoded !== undefined) entries.push([key, decoded]);
    }
    return entries;
  } finally {
    db.close();
  }
}

/** Finish before the app opens. A later retry could restore deleted drafts or revoked permissions. */
export async function prepareLegacyStorage(
  home: string, profile: string,
  copy: (rows: [string, string][]) => Promise<void>,
  decide: (failure: 'import' | 'marker') => Promise<'retry' | 'quit' | 'skip'>,
) {
  for (;;) {
    try {
      const rows = await readLegacyStorage(home, profile);
      if (rows === null) return true;
      if (rows.length) await copy(rows);
      break;
    } catch {
      const choice = await decide('import');
      if (choice === 'quit') return false;
      if (choice === 'skip') break;
    }
  }

  const path = join(profile, marker);
  const pending = path + '.tmp';
  for (;;) {
    try {
      // Only a flushed marker can suppress the import on the next launch.
      rmSync(pending, { force: true });
      writeFileSync(pending, '', { flag: 'wx', mode: 0o600, flush: true });
      renameSync(pending, path);
      return true;
    } catch {
      if (await decide('marker') !== 'retry') return false;
    }
  }
}
