import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { paperLegacyAdapter } from '../models/paper.ts';
import { projectCopy, type StoredEditorProjectEntry } from '../models/latex-editor.ts';
import { accessTagForPaper, reviewTagForPaper } from '../utils/paper-status.ts';
import { serializeLibraryPaper } from '../utils/reading-library.ts';
import { latexEditor } from './latex-editor.ts';
import { editorLibrary } from './editor-library.ts';
import { mapUnpaywallResult } from './unpaywall-service.ts';

const first: StoredEditorProjectEntry = {
  paperKey: 'cG1pZDoxMjM0NQ',
  paper: { ...serializeLibraryPaper({ id: 'local-paper', title: 'Untitled experiment', authors: [{ name: 'Test Author' }] }), pmid: '12345' },
  updatedAt: '2026-12-02T12:00:00Z',
};
function deferred<T>() {
  let resolve: (value: T) => void = () => { throw new Error('Uninitialized promise'); };
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
afterEach(() => {
  editorLibrary.start(null)();
  mock.restoreAll();
});

test('preloaded projects stay immediately available while an update is being read', async () => {
  const subscribed = deferred<void>();
  mock.method(latexEditor, 'onLibraryChanged', async () => { subscribed.resolve(); return () => {}; });
  mock.method(latexEditor, 'projects', async () => [first]);
  editorLibrary.start('alice');
  await subscribed.promise;
  await editorLibrary.refresh('alice');
  const ready = editorLibrary.getState('alice');
  assert.equal(ready.status, 'ready');
  assert.equal(ready.projects[0].paper.pmid, '12345');
  assert.equal(ready.projects[0].paper.peerReviewed, undefined);
  assert.equal(ready.projects[0].paper.citationCount, undefined);
  const response = deferred<StoredEditorProjectEntry[]>();
  mock.method(latexEditor, 'projects', () => response.promise);
  const updating = editorLibrary.refresh('alice');
  assert.equal(editorLibrary.getState('alice'), ready);
  response.resolve([{ ...first, updatedAt: '2026-12-02T13:00:00Z' }]);
  await updating;
  assert.equal(editorLibrary.getState('alice').projects[0].updatedAt, '2026-12-02T13:00:00Z');
});

test('switching accounts discards an earlier project response and clears visible projects', async () => {
  mock.method(latexEditor, 'onLibraryChanged', async () => () => {});
  const firstResponse = deferred<StoredEditorProjectEntry[]>();
  const oldStarted = deferred<void>();
  mock.method(latexEditor, 'projects', (uid: string) => {
    if (uid === 'alice') { oldStarted.resolve(); return firstResponse.promise; }
    return Promise.resolve([]);
  });
  editorLibrary.start('alice');
  await oldStarted.promise;
  const oldRead = editorLibrary.refresh('alice');
  editorLibrary.start('bob');
  assert.deepEqual(editorLibrary.getState('bob').projects, []);
  await editorLibrary.refresh('bob');
  firstResponse.resolve([first]);
  await oldRead;
  assert.deepEqual(editorLibrary.getState('bob').projects, []);
  assert.deepEqual(editorLibrary.getState('alice').projects, []);
});

test('a mismatched project identity is an actionable error and keeps the last usable index', async () => {
  mock.method(latexEditor, 'onLibraryChanged', async () => () => {});
  mock.method(latexEditor, 'projects', async () => [first]);
  editorLibrary.start('alice');
  await editorLibrary.refresh('alice');
  const projects = editorLibrary.getState('alice').projects;
  mock.method(latexEditor, 'projects', async () => [{ ...first, paperKey: 'cG1pZDo5OTk5OQ' }]);
  await assert.rejects(editorLibrary.refresh('alice'), /invalid paper details/);
  const failed = editorLibrary.getState('alice');
  assert.equal(failed.status, 'error');
  assert.equal(failed.projects, projects);
});

test('remembering paper details preserves canonical identifiers and requires the same project', async () => {
  const paper = { ...paperLegacyAdapter(first.paper), pmid: '12345', peerReviewed: false };
  const remember = mock.method(latexEditor, 'rememberPaper', async () => {});
  await editorLibrary.remember({ uid: 'alice', paperKey: 'cG1pZDoxMjM0NQ' }, paper);
  const saved = remember.mock.calls[0]?.arguments[1];
  assert.ok(saved);
  assert.equal(saved.pmid, '12345');
  assert.equal(saved.peerReviewed, false);
  await assert.rejects(editorLibrary.remember({ uid: 'alice', paperKey: 'cG1pZDo5OTk5OQ' }, paper), /does not match/);
  assert.equal(remember.mock.calls.length, 1);
});

test('a project keeps the card’s working paper warning, language and repository copy across reopens', async () => {
  const scope = { uid: 'alice', paperKey: 'ZG9pOjEwLjU1NTUvcHJvamVjdA' };
  const copy = mapUnpaywallResult({ best_oa_location: {
    host_type: 'repository', version: 'submittedVersion', url_for_pdf: 'https://arxiv.org/pdf/2412.01234',
    repository_institution: 'Example university', license: 'cc-by',
  } });
  assert.ok(copy?.pdfUrl);
  const paper = {
    ...paperLegacyAdapter({ id: 'openalex:W1234', title: 'Une expérience', authors: [] }),
    doi: '10.5555/project', publicationType: 'article', publicationStatus: 'published' as const,
    language: 'fr', workingPaper: true, peerReviewed: false, ...copy, openAccess: true, openCopy: projectCopy(copy),
  };
  const remember = mock.method(latexEditor, 'rememberPaper', async () => {});
  await editorLibrary.remember(scope, paper);
  const saved = remember.mock.calls[0].arguments[1];
  assert.ok(saved);
  mock.method(latexEditor, 'onLibraryChanged', async () => () => {});
  mock.method(latexEditor, 'projects', async () => [{ ...first, paperKey: scope.paperKey, paper: saved }]);
  editorLibrary.start('alice');
  await editorLibrary.refresh('alice');
  const restored = editorLibrary.getState('alice').projects[0].paper;
  assert.deepEqual({
    access: accessTagForPaper(restored, { openCopy: restored.openCopy })?.label,
    review: reviewTagForPaper(restored)?.label,
    language: restored.language,
  }, { access: 'Open version', review: 'Working paper', language: 'fr' });
  assert.deepEqual(saved.openCopy, { accessSource: 'unpaywall', hostType: 'repository', version: 'submittedVersion' });
  await editorLibrary.remember(scope, restored);
  assert.deepEqual(remember.mock.calls[1].arguments[1]?.openCopy, saved.openCopy);
});

test('an explicit closed-access record and an older project with a bare PDF have distinct evidence', async () => {
  const remember = mock.method(latexEditor, 'rememberPaper', async () => {});
  const paper = { ...paperLegacyAdapter(first.paper), pmid: '12345', openAccess: false };
  await editorLibrary.remember({ uid: 'alice', paperKey: first.paperKey }, paper);
  const saved = remember.mock.calls[0].arguments[1];
  assert.ok(saved);
  mock.method(latexEditor, 'onLibraryChanged', async () => () => {});
  mock.method(latexEditor, 'projects', async () => [
    { ...first, paper: saved },
    { ...first, paperKey: 'ZG9pOjEwLjU1NTUvcHJvamVjdA', paper: serializeLibraryPaper({
      id: 'openalex:W1234', doi: '10.5555/project', title: 'Older paper', pdfUrl: 'https://arxiv.org/pdf/2412.01234',
    }) },
  ]);
  editorLibrary.start('alice');
  await editorLibrary.refresh('alice');
  const [closed, legacy] = editorLibrary.getState('alice').projects;
  assert.equal(accessTagForPaper(closed.paper)?.label, 'Closed access');
  assert.equal(legacy.paper.openCopy, null);
  assert.equal(legacy.paper.openAccess, undefined);
  assert.equal(legacy.paper.pdfUrl, 'https://arxiv.org/pdf/2412.01234');
});

test('only an identified copy changes the access claim for a project', async () => {
  const remember = mock.method(latexEditor, 'rememberPaper', async () => {});
  const scope = { uid: 'alice', paperKey: first.paperKey };
  const url = 'https://arxiv.org/pdf/2412.01234';
  const paper = { ...paperLegacyAdapter(first.paper), pmid: '12345', pdfUrl: url, openAccess: true, accessSource: 'unpaywall' };
  await editorLibrary.remember(scope, { ...paper, citationMetadataResolved: true });
  assert.ok(remember.mock.calls[0].arguments[1]);
  assert.equal(remember.mock.calls[0].arguments[1].openCopy, undefined);
  for (const [source, host, version, expected] of [
    ['unpaywall', undefined, undefined, 'Open version'],
    ['crossref', 'publisher', 'publishedVersion', 'Open access'],
    ['unpaywall', 'publisher', undefined, 'Open access'],
    ['unpaywall', 'publisher', 'acceptedVersion', 'Open version'],
    ['unpaywall', 'publisher', 'https://example.test/untrusted', 'Open version'],
  ] as const) {
    const openCopy = projectCopy(mapUnpaywallResult({ source, best_oa_location: { url_for_pdf: url, host_type: host, version } }));
    assert.ok(openCopy);
    assert.equal(openCopy.accessSource, source);
    assert.equal(accessTagForPaper({ openAccess: false }, { openCopy })?.label, expected);
    assert.notEqual(openCopy.version, 'https://example.test/untrusted');
  }
});
