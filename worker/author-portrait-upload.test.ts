import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import type { WorkerEnv } from './env.ts';
import type { FirestoreData, FirestoreWrite, QueryOptions } from './firestore-admin.ts';
import { decodeFields, FirestoreAdminError, mergeWrite } from './firestore-admin.ts';
import { fakeIdToken } from '../src/test-support/firebase-id-token.ts';
import { inMemoryQuotaLedger } from './test-support/quota-ledger.ts';
import { handleAuthorPortraitUpload, readUploadedAuthorPortrait, revokeUploadedAuthorPortrait, runAuthorPortraitCleanup } from './author-portrait-upload.ts';
import { handleOrcidRequest } from './orcid.ts';
import { runAccountDeletionSlice } from './account-deletion.ts';

const ORCID = '0000-0002-1825-0097';
const OTHER_ORCID = '0000-0002-1694-233X';
const UID = 'alice';
const connectedAt = '2026-12-01T10:00:00.000Z';
const connection = { id: ORCID, host: 'orcid.org', connectedAt };

function memoryAdmin(seed: Record<string, FirestoreData> = { [`users/${UID}`]: { orcid: connection } }) {
  const documents = new Map(Object.entries(seed));
  let version = 0;
  const versions = new Map([...documents.keys()].map(key => [key, `v${++version}`]));
  const path = (name: string) => name.split('/documents/')[1];
  const admin = {
    documents,
    name: (segments: string[]) => `projects/test-project/databases/(default)/documents/${segments.join('/')}`,
    async getDocument<T extends object, Meta extends boolean = false>(segments: string[], { withMeta }: { withMeta?: Meta } = {}) {
      const key = segments.join('/');
      const data = documents.get(key);
      return (data ? withMeta ? { data, updateTime: versions.get(key) } : data : null) as (Meta extends true ? { data: T; updateTime?: string } : T) | null;
    },
    async commit(writes: FirestoreWrite[]) {
      for (const write of writes) {
        const key = path(write.delete || write.update!.name);
        if ((write.currentDocument?.exists === false && documents.has(key))
          || (write.currentDocument?.exists === true && !documents.has(key))
          || (write.currentDocument?.updateTime && write.currentDocument.updateTime !== versions.get(key))) throw new FirestoreAdminError('FIRESTORE_PRECONDITION_FAILED', 409);
      }
      for (const write of writes) {
        const key = path(write.delete || write.update!.name);
        if (write.delete) { documents.delete(key); versions.delete(key); continue; }
        const fields = decodeFields(write.update!.fields);
        const data = write.updateMask ? { ...documents.get(key) } : {};
        for (const field of write.updateMask?.fieldPaths || Object.keys(fields)) {
          if (field in fields) data[field] = fields[field]; else delete data[field];
        }
        documents.set(key, data);
        versions.set(key, `v${++version}`);
      }
    },
    async runQuery<T extends object>({ collectionId, where, limit = 20, orderByField }: QueryOptions) {
      return [...documents.entries()].filter(([key, data]) => key.split('/').length === 2 && key.startsWith(`${collectionId}/`)
        && (!where || (where.op === 'LESS_THAN_OR_EQUAL' ? Number(data[where.field]) <= Number(where.value) : data[where.field] === where.value)))
        .sort((left, right) => orderByField ? Number(left[1][orderByField]) - Number(right[1][orderByField]) : 0)
        .slice(0, limit).map(([key, data]) => ({ id: key.split('/')[1], path: key.split('/'), data: data as T }));
    },
  };
  return admin;
}

function bucket() {
  const objects = new Map<string, Uint8Array>();
  const object = (key: string, size: number): R2Object => ({
    key, size, version: 'test-version', etag: 'test-etag', httpEtag: '"test-etag"',
    uploaded: new Date(), checksums: { toJSON: () => ({}) }, storageClass: 'Standard', writeHttpMetadata: () => {},
  });
  const storage = {
    objects,
    beforePut: async () => {},
    beforeDelete: async () => {},
    async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob) {
      assert.ok(value instanceof Uint8Array);
      await storage.beforePut(); objects.set(key, value.slice()); return object(key, value.length);
    },
    async delete(keys: string | string[]) { await storage.beforeDelete(); for (const key of typeof keys === 'string' ? [keys] : keys) objects.delete(key); },
    async head(key: string) { const bytes = objects.get(key); return bytes ? object(key, bytes.length) : null; },
    async createMultipartUpload(): Promise<never> { throw new Error('Unexpected multipart upload'); },
    resumeMultipartUpload(): never { throw new Error('Unexpected multipart upload'); },
    async list(): Promise<never> { throw new Error('Unexpected listing'); },
    async get(key: string): Promise<R2ObjectBody | null> {
      const bytes = objects.get(key);
      if (!bytes) return null;
      const response = new Response(bytes);
      return { ...object(key, bytes.length), body: response.body!, bodyUsed: false, writeHttpMetadata: () => {},
        arrayBuffer: () => response.arrayBuffer(), text: () => response.text(), json: <T>() => response.json<T>(), blob: () => response.blob(), bytes: () => response.bytes() };
    },
  };
  return storage;
}

function fixture(t: TestContext, admin = memoryAdmin()) {
  const storage = bucket();
  const ledger = inMemoryQuotaLedger();
  const env: WorkerEnv = {
    FIREBASE_PROJECT_ID: 'test-project', FIREBASE_WEB_API_KEY: 'test-web-key',
    FIREBASE_SERVICE_ACCOUNT_EMAIL: 'worker@test-project.iam.gserviceaccount.com',
    FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
    ORCID_ENVIRONMENT: 'production', ORCID_CLIENT_ID: 'test-client', ORCID_CLIENT_SECRET: 'test-secret',
    AUTHOR_PORTRAITS: storage, REQUEST_QUOTA_LEDGER: ledger.binding, PDF_RATE_LIMIT_SECRET: 'x'.repeat(32),
  };
  const accountLookup = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(String(input).includes('accounts:lookup'), `Unexpected provider request: ${String(input)}`);
    const body = JSON.parse(String(init?.body)) as { idToken: string };
    const token = JSON.parse(Buffer.from(body.idToken.split('.')[1], 'base64url').toString()) as { sub: string };
    return Response.json({ users: [{ localId: token.sub, emailVerified: true, providerUserInfo: [{ providerId: 'oidc.orcid', rawId: OTHER_ORCID }] }] });
  });
  return { admin, storage, env, ledger, accountLookup };
}

function chunk(name: string, bytes: Uint8Array) {
  const result = new Uint8Array(bytes.length + 12);
  const view = new DataView(result.buffer);
  view.setUint32(0, bytes.length);
  result.set(new TextEncoder().encode(name), 4);
  result.set(bytes, 8);
  let crc = 0xffffffff;
  for (const value of result.subarray(4, -4)) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  view.setUint32(result.length - 4, (crc ^ 0xffffffff) >>> 0);
  return result;
}

// Synthetic, decodable RGB PNG with optional personal text metadata.
function png(width = 144, height = width, personal = false) {
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, width);
  new DataView(ihdr.buffer).setUint32(4, height);
  ihdr.set([8, 2], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    ...(personal ? [chunk('tEXt', new TextEncoder().encode('Comment\0private GPS and camera metadata'))] : []),
    chunk('IDAT', deflateSync(new Uint8Array((width * 3 + 1) * height))), chunk('IEND', new Uint8Array())];
  return Buffer.concat(parts);
}

function request(method = 'POST', { uid = UID, orcid = ORCID, permission = 'author-permission', body = png(), path = '/author-portrait/photo', query = '' } = {}) {
  return new Request(`https://api.papertok.app${path}?orcid=${orcid}${method === 'POST' ? `&permission=${permission}` : ''}${query}`, {
    method, headers: { origin: 'https://papertok.app', 'content-type': 'image/png', 'cf-connecting-ip': '192.0.2.1',
      ...(uid ? { authorization: `Bearer ${fakeIdToken({ aud: 'test-project', sub: uid })}` } : {}) },
    ...(method === 'POST' ? { body } : {}),
  });
}

test('only the authenticated production ORCID holder publishes a stripped thumbnail and public provenance', async t => {
  const { env, admin, storage } = fixture(t);
  const response = await handleAuthorPortraitUpload(request('POST', { body: png(144, 144, true) }), env, { admin });
  assert.equal(response.status, 200);
  const result = await response.json<{ portrait: { imageUrl: string; source: string; usageBasis: string; identityEvidence: string } }>();
  assert.equal(result.portrait.source, 'author');
  assert.equal(result.portrait.usageBasis, 'author-permission');
  assert.equal(result.portrait.identityEvidence, 'authenticated-orcid');
  assert.deepEqual([...storage.objects.values()][0], new Uint8Array(png()));
  assert.ok(!JSON.stringify(result).includes(UID));
  assert.deepEqual(await readUploadedAuthorPortrait(ORCID, env, { admin }), result.portrait);
  const photo = await handleAuthorPortraitUpload(new Request(result.portrait.imageUrl, { headers: { 'cf-connecting-ip': '192.0.2.1' } }), env, { admin });
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get('cache-control'), 'no-store');
  assert.equal(photo.headers.get('content-type'), 'image/png');
  assert.deepEqual(new Uint8Array(await photo.arrayBuffer()), new Uint8Array(png()));
});

test('rejects missing session, sandbox, forged uid, disconnected ORCID and absent permission before storing bytes', async t => {
  for (const [user, req, status] of [
    [{ orcid: connection }, request('POST', { uid: '' }), 401],
    [{ orcid: { ...connection, host: 'sandbox.orcid.org' } }, request(), 403],
    [{ orcid: { ...connection, id: OTHER_ORCID } }, request(), 403],
    [{}, request(), 403],
    [{ orcid: connection, authorMetricsDeleting: true }, request(), 403],
    [{ orcid: connection }, request('POST', { permission: '' }), 400],
    [{ orcid: connection }, request('POST', { query: '&uid=bob' }), 400],
  ] as const) {
    const { env, admin, storage } = fixture(t, memoryAdmin({ [`users/${UID}`]: user }));
    assert.equal((await handleAuthorPortraitUpload(req, env, { admin })).status, status);
    assert.equal(storage.objects.size, 0);
  }
});

test('rejects oversized, nonsquare, corrupt and mismatched containers', async t => {
  const { env, admin, storage } = fixture(t);
  for (const body of [Buffer.alloc(262_145), png(64, 128), png(32), Buffer.from('<svg></svg>'), png().subarray(0, -4)]) {
    const response = await handleAuthorPortraitUpload(request('POST', { body }), env, { admin });
    assert.ok([400, 413].includes(response.status));
  }
  const jpegClaim = request();
  jpegClaim.headers.set('content-type', 'image/jpeg');
  assert.equal((await handleAuthorPortraitUpload(jpegClaim, env, { admin })).status, 400);
  assert.equal(storage.objects.size, 0);
});

test('JPEG uploads strip EXIF, ICC and comments while retaining compressed image data', async t => {
  const { env, admin, storage } = fixture(t);
  // Encoded 64 × 64 solid-colour JPEG, with compressed pixels.
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCABAAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAME/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AgQGtAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//9k=', 'base64');
  const personal = Buffer.from('private camera and location');
  const metadata = [0xe1, 0xe2, 0xfe].map(marker => Buffer.concat([Buffer.from([0xff, marker, 0, personal.length + 2]), personal]));
  const body = Buffer.concat([jpeg.subarray(0, 2), ...metadata, jpeg.subarray(2)]);
  const req = request('POST', { body });
  req.headers.set('content-type', 'image/jpeg');
  assert.equal((await handleAuthorPortraitUpload(req, env, { admin })).status, 200);
  const expected = Buffer.concat([jpeg.subarray(0, 2), jpeg.subarray(20)]);
  assert.deepEqual([...storage.objects.values()][0], new Uint8Array(expected));
});

test('JPEG uploads keep the Adobe colour-transform segment and drop any other APP14', async t => {
  const { env, admin, storage } = fixture(t);
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCABAAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAME/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AgQGtAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//9k=', 'base64');
  // Identifier, DCT version 100, two flag words and transform 1 (YCbCr).
  const adobe = Buffer.from([0xff, 0xee, 0, 14, ...Buffer.from('Adobe'), 0, 100, 0, 0, 0, 0, 1]);
  const personal = Buffer.from('Adobe private camera and location');
  const other = Buffer.concat([Buffer.from([0xff, 0xee, 0, personal.length + 2]), personal]);
  const body = Buffer.concat([jpeg.subarray(0, 2), other, adobe, jpeg.subarray(2)]);
  const req = request('POST', { body });
  req.headers.set('content-type', 'image/jpeg');
  assert.equal((await handleAuthorPortraitUpload(req, env, { admin })).status, 200);
  assert.deepEqual([...storage.objects.values()][0], new Uint8Array(Buffer.concat([jpeg.subarray(0, 2), adobe, jpeg.subarray(20)])));
});

test('an optional OpenAlex author id must resolve to the authenticated ORCID before upload', async t => {
  const { env, admin, storage } = fixture(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  let answer = Response.json({ id: 'https://openalex.org/A1', orcid: `https://orcid.org/${OTHER_ORCID}` });
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: { match: async () => answer.clone() } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'caches', previous); else Reflect.deleteProperty(globalThis, 'caches'); });
  assert.equal((await handleAuthorPortraitUpload(request('POST', { query: '&authorId=A1' }), env, { admin })).status, 400);
  assert.equal(storage.objects.size, 0);
  answer = new Response(null, { status: 404 });
  assert.equal((await handleAuthorPortraitUpload(request('POST', { query: '&authorId=A1' }), env, { admin })).status, 400);
  answer = Response.json({ id: 'https://openalex.org/A1', orcid: `https://orcid.org/${ORCID}` });
  assert.equal((await handleAuthorPortraitUpload(request('POST', { query: '&authorId=A1' }), env, { admin })).status, 200);
  assert.equal(storage.objects.size, 1);
});

test('upload quota bounds replacements but never prevents removal', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { env, admin, storage } = fixture(t);
  for (let attempt = 0; attempt < 10; attempt++) assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 429);
  assert.equal((await handleAuthorPortraitUpload(request('DELETE'), env, { admin })).status, 200);
  assert.equal(storage.objects.size, 0);
});

test('one ORCID claim excludes another authenticated account holding the same ORCID', async t => {
  const { env, admin, storage } = fixture(t, memoryAdmin({ 'users/alice': { orcid: connection }, 'users/bob': { orcid: connection } }));
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  assert.equal((await handleAuthorPortraitUpload(request('POST', { uid: 'bob' }), env, { admin })).status, 409);
  assert.equal(storage.objects.size, 1);
  const eligibility = await handleAuthorPortraitUpload(request('GET', { uid: 'bob', path: '/author-portrait/ownership' }), env, { admin });
  assert.deepEqual(await eligibility.json(), { eligible: false, owned: false, orcid: ORCID, reason: 'already-claimed' });
});

test('a claim whose owner no longer holds that connection does not lock the iD for its verified holder', async t => {
  const changes: Array<[string, (admin: ReturnType<typeof memoryAdmin>) => Promise<unknown>]> = [
    ['account gone', async admin => admin.commit([{ delete: admin.name(['users', 'bob']) }])],
    ['another iD', async admin => admin.commit([mergeWrite(admin.name(['users', 'bob']), { orcid: { ...connection, id: OTHER_ORCID } })])],
    ['a newer connection', async admin => admin.commit([mergeWrite(admin.name(['users', 'bob']), { orcid: { ...connection, connectedAt: '2026-12-02T10:00:00.000Z' } })])],
  ];
  for (const [label, change] of changes) {
    for (const method of ['POST', 'DELETE']) {
      const { env, admin, storage } = fixture(t, memoryAdmin({ 'users/alice': { orcid: connection }, 'users/bob': { orcid: connection } }));
      assert.equal((await handleAuthorPortraitUpload(request('POST', { uid: 'bob' }), env, { admin })).status, 200);
      const stale = String(admin.documents.get(`authorPortraits/${ORCID}`)?.objectKey);
      await change(admin);
      const eligibility = await handleAuthorPortraitUpload(request('GET', { path: '/author-portrait/ownership' }), env, { admin });
      assert.deepEqual(await eligibility.json(), { eligible: true, owned: false, orcid: ORCID }, label);
      assert.equal((await handleAuthorPortraitUpload(request(method), env, { admin })).status, 200, `${label} ${method}`);
      assert.equal(storage.objects.has(stale), false, label);
      assert.equal(admin.documents.has('users/bob/orcid/portrait'), false, label);
      assert.equal(admin.documents.get(`authorPortraits/${ORCID}`)?.ownerUid, method === 'POST' ? UID : undefined, label);
      assert.equal(storage.objects.size, method === 'POST' ? 1 : 0, label);
    }
  }
});

test('a stale claim renewed while it is being retired is kept, and the other upload is refused', async t => {
  const { env, admin, storage } = fixture(t, memoryAdmin({ 'users/alice': { orcid: connection }, 'users/bob': { orcid: connection } }));
  assert.equal((await handleAuthorPortraitUpload(request('POST', { uid: 'bob' }), env, { admin })).status, 200);
  const reconnected = { ...connection, connectedAt: '2026-12-02T10:00:00.000Z' };
  await admin.commit([mergeWrite(admin.name(['users', 'bob']), { orcid: { ...connection, id: OTHER_ORCID } })]);
  const commit = admin.commit.bind(admin);
  let renewed = false;
  t.mock.method(admin, 'commit', async (writes: FirestoreWrite[]) => {
    if (!renewed && writes.some(write => write.update?.name.includes('/authorPortraits/') && decodeFields(write.update.fields).active === false)) {
      // Bob reconnects the iD and replaces his photo before the retirement commits.
      renewed = true;
      await commit([mergeWrite(admin.name(['users', 'bob']), { orcid: reconnected })]);
      await commit([mergeWrite(admin.name(['authorPortraits', ORCID]), { connectionAt: reconnected.connectedAt, objectKey: 'renewed-key' })]);
      await storage.put('renewed-key', new Uint8Array(png()));
    }
    await commit(writes);
  });
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 409);
  const claim = admin.documents.get(`authorPortraits/${ORCID}`);
  assert.equal(claim?.ownerUid, 'bob');
  assert.equal(claim?.active, true);
  assert.equal(storage.objects.has('renewed-key'), true);
  assert.ok(await readUploadedAuthorPortrait(ORCID, env, { admin }));
});

test('a concurrent upload cannot overwrite the winning claim or delete its bytes', async t => {
  const { env, admin, storage } = fixture(t);
  let release = () => {};
  const ready = new Promise<void>(resolve => { release = resolve; });
  let started = 0;
  const commit = admin.commit.bind(admin);
  t.mock.method(admin, 'commit', async (writes: FirestoreWrite[]) => {
    if (writes.some(write => write.update?.name.includes('/authorPortraitUploads/') && write.currentDocument?.exists === false)) {
      if (++started === 2) release(); await ready;
    }
    await commit(writes);
  });
  const responses = await Promise.all([handleAuthorPortraitUpload(request(), env, { admin }), handleAuthorPortraitUpload(request(), env, { admin })]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  assert.equal(storage.objects.size, 1);
  const claim = admin.documents.get(`authorPortraits/${ORCID}`)!;
  assert.equal(storage.objects.has(String(claim.objectKey)), true);
});

test('disconnecting between ownership check and commit prevents publication and removes pending bytes', async t => {
  const { env, admin, storage } = fixture(t);
  storage.beforePut = () => admin.commit([mergeWrite(admin.name(['users', UID]), { orcid: null })]);
  const response = await handleAuthorPortraitUpload(request(), env, { admin });
  assert.equal(response.status, 409);
  assert.equal(storage.objects.size, 0);
  assert.equal(admin.documents.has(`authorPortraits/${ORCID}`), false);
});

test('a lost Firestore commit response cannot delete the newly published image', async t => {
  const { env, admin, storage } = fixture(t);
  const commit = admin.commit.bind(admin);
  t.mock.method(admin, 'commit', async (writes: FirestoreWrite[]) => {
    await commit(writes);
    if (writes.some(write => write.update?.name.includes('/authorPortraits/'))) throw new FirestoreAdminError('FIRESTORE_COMMIT_UNAVAILABLE', 502);
  });
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  const claim = admin.documents.get(`authorPortraits/${ORCID}`)!;
  assert.equal(storage.objects.has(String(claim.objectKey)), true);
  assert.ok(await readUploadedAuthorPortrait(ORCID, env, { admin }));
});

test('replacement removes old bytes and old version URLs stop working', async t => {
  const { env, admin, storage } = fixture(t);
  const first = await (await handleAuthorPortraitUpload(request(), env, { admin })).json<{ portrait: { imageUrl: string } }>();
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  assert.equal(storage.objects.size, 1);
  const stale = await handleAuthorPortraitUpload(new Request(first.portrait.imageUrl, { headers: { 'cf-connecting-ip': '192.0.2.1' } }), env, { admin });
  assert.equal(stale.status, 404);
});

test('storage cleanup failure revokes visibility and retains ownership for a successful retry', async t => {
  const { env, admin, storage } = fixture(t);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  storage.beforeDelete = async () => { throw new Error('R2 unavailable'); };
  assert.equal((await handleAuthorPortraitUpload(request('DELETE'), env, { admin })).status, 503);
  assert.equal(await readUploadedAuthorPortrait(ORCID, env, { admin }), null);
  assert.equal(admin.documents.get(`authorPortraits/${ORCID}`)?.active, false);
  assert.equal(admin.documents.has(`users/${UID}/orcid/portrait`), true);
  storage.beforeDelete = async () => {};
  assert.equal((await handleAuthorPortraitUpload(request('DELETE'), env, { admin })).status, 200);
  assert.equal(storage.objects.size, 0);
  assert.equal(admin.documents.has(`authorPortraits/${ORCID}`), false);
});

test('ORCID disconnect removes the published claim and thumbnail, and rejects later uploads', async t => {
  const { env, admin, storage } = fixture(t);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  await handleOrcidRequest(new Request('https://api.papertok.app/orcid/disconnect', { method: 'POST', headers: request().headers }), env, 'https://papertok.app', { admin });
  assert.equal(storage.objects.size, 0);
  assert.equal(admin.documents.has(`authorPortraits/${ORCID}`), false);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 403);
});

test('a disconnect with nothing connected removes a photo left from an earlier connection', async t => {
  const { env, admin, storage } = fixture(t);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  // The connection is gone, but its revocation never completed.
  await admin.commit([mergeWrite(admin.name(['users', UID]), { orcid: null })]);
  const disconnected = await handleOrcidRequest(new Request('https://api.papertok.app/orcid/disconnect', { method: 'POST', headers: request().headers }), env, 'https://papertok.app', { admin });
  assert.deepEqual(disconnected, { orcid: null });
  assert.equal(storage.objects.size, 0);
  assert.equal(admin.documents.has(`authorPortraits/${ORCID}`), false);
  assert.equal(admin.documents.has(`users/${UID}/orcid/portrait`), false);
});

test('account deletion revokes photos before continuing and retries failed storage cleanup', async t => {
  const { env, admin, storage } = fixture(t);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  storage.beforeDelete = async () => { throw new Error('R2 unavailable'); };
  await assert.rejects(runAccountDeletionSlice(admin, UID, env), /R2 unavailable/);
  assert.equal(admin.documents.get(`users/${UID}`)?.authorMetricsDeleting, true);
  assert.equal(await readUploadedAuthorPortrait(ORCID, env, { admin }), null);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 403);
  storage.beforeDelete = async () => {};
  await revokeUploadedAuthorPortrait(UID, env, admin);
  assert.equal(storage.objects.size, 0);
  assert.equal(admin.documents.has(`authorPortraits/${ORCID}`), false);
});

test('a changed ORCID connection makes old photos unavailable even before cleanup', async t => {
  const { env, admin } = fixture(t);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  await admin.commit([mergeWrite(admin.name(['users', UID]), { orcid: { ...connection, connectedAt: '2026-12-01T11:00:00.000Z' } })]);
  assert.equal(await readUploadedAuthorPortrait(ORCID, env, { admin }), null);
  const ownership = await handleAuthorPortraitUpload(request('GET', { path: '/author-portrait/ownership' }), env, { admin });
  assert.deepEqual(await ownership.json(), { eligible: true, owned: false, orcid: ORCID });
});

test('a stalled sublimit body is cancelled by the operation deadline before any storage mutation', async t => {
  const { env, admin, storage } = fixture(t);
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  let cancelled = false;
  // Disable prefetch and fire the timer while the reader waits for the next chunk.
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([137, 80, 78, 71])); },
    pull() { setTimeout(() => deadline.abort(new DOMException('Deadline reached', 'TimeoutError'))); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const init: RequestInit & { duplex: string } = { method: 'POST', headers: request().headers, body, duplex: 'half' };
  const response = handleAuthorPortraitUpload(new Request(request().url, init), env, { admin });
  assert.equal((await response).status, 408);
  assert.equal(cancelled, true);
  assert.equal(storage.objects.size, 0);
  assert.deepEqual([...admin.documents.keys()], [`users/${UID}`]);
});

test('client cancellation stops a stalled body without waiting for the operation deadline', async t => {
  const { env, admin, storage } = fixture(t);
  const caller = new AbortController();
  const disconnected = new DOMException('Client disconnected', 'AbortError');
  let cancelled: unknown;
  const body = new ReadableStream<Uint8Array>({
    pull() { setTimeout(() => caller.abort(disconnected)); },
    cancel(reason) { cancelled = reason; },
  }, { highWaterMark: 0 });
  const init: RequestInit & { duplex: string } = { method: 'POST', headers: request().headers, body, duplex: 'half', signal: caller.signal };
  const response = handleAuthorPortraitUpload(new Request(request().url, init), env, { admin });
  assert.equal((await response).status, 408);
  assert.equal(cancelled, disconnected);
  assert.equal(storage.objects.size, 0);
});

test('public photo delivery cancels an R2 body that stalls after its headers', async t => {
  const { env, admin, storage } = fixture(t);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  const originalGet = storage.get.bind(storage);
  const caller = new AbortController();
  let reading = () => {};
  const started = new Promise<void>(resolve => { reading = resolve; });
  let cancelled = false;
  t.mock.method(storage, 'get', async (key: string) => {
    const object = await originalGet(key);
    return object && { ...object, body: new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([137, 80])); reading(); },
      cancel() { cancelled = true; },
    }) };
  });
  const response = handleAuthorPortraitUpload(new Request(request('GET'), { signal: caller.signal }), env, { admin });
  await started;
  caller.abort();
  assert.equal((await response).status, 408);
  assert.equal(cancelled, true);
});

test('a delayed R2 put keeps only an opaque cleanup reference after cancellation and account deletion', async t => {
  const { env, admin, storage } = fixture(t);
  const caller = new AbortController();
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let started = () => {};
  const putting = new Promise<void>(resolve => { started = resolve; });
  storage.beforePut = async () => { started(); await held; };
  const response = handleAuthorPortraitUpload(new Request(request(), { signal: caller.signal }), env, { admin });
  await putting;
  caller.abort();
  assert.equal((await response).status, 408);
  assert.equal((await runAccountDeletionSlice(admin, UID, env, { idToken: 'test-token', fetchImpl: async () => Response.json({}) })).complete, true);
  await runAuthorPortraitCleanup(env, Date.now() + 120_000, { admin });
  assert.equal(storage.objects.size, 0);
  assert.equal([...admin.documents.keys()].filter(key => key.startsWith('authorPortraitUploads/')).length, 1);
  const cleanup = [...admin.documents.entries()].find(([key]) => key.startsWith('authorPortraitUploads/'))![1];
  assert.equal(cleanup.ownerUid, undefined);
  assert.equal(cleanup.orcid, undefined);
  assert.equal(cleanup.connectionAt, undefined);
  assert.match(String(cleanup.objectKey), /^[a-f0-9-]{36}$/);
  assert.equal(JSON.stringify(cleanup).includes(ORCID), false);
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(storage.objects.size, 1);
  await runAuthorPortraitCleanup(env, Date.now() + 2 * 86_400_000, { admin });
  assert.equal(storage.objects.size, 0);
  assert.equal(admin.documents.has(`authorPortraits/${ORCID}`), false);
  assert.equal([...admin.documents.keys()].filter(key => key.startsWith('authorPortraitUploads/')).length, 0);
});

test('a lost initial journal commit reply is collectible without retaining an identity or starting R2', async t => {
  const { env, admin, storage } = fixture(t);
  const commit = admin.commit.bind(admin);
  let puts = 0;
  storage.beforePut = async () => { puts++; };
  t.mock.method(admin, 'commit', async (writes: FirestoreWrite[]) => {
    await commit(writes);
    if (writes.some(write => write.update?.name.includes('/authorPortraitUploads/') && write.currentDocument?.exists === false)) throw new FirestoreAdminError('FIRESTORE_COMMIT_UNAVAILABLE', 502);
  });
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 502);
  assert.equal(puts, 0);
  assert.equal([...admin.documents.keys()].filter(key => key.startsWith('authorPortraitUploads/')).length, 1);
  await runAuthorPortraitCleanup(env, Date.now() + 120_000, { admin });
  assert.equal([...admin.documents.keys()].filter(key => key.startsWith('authorPortraitUploads/')).length, 0);
  assert.equal(storage.objects.size, 0);
});

test('a failed publication and failed rollback remain removable by account cleanup', async t => {
  const { env, admin, storage } = fixture(t);
  storage.beforePut = () => admin.commit([mergeWrite(admin.name(['users', UID]), { orcid: null })]);
  storage.beforeDelete = async () => { throw new Error('R2 unavailable'); };
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 503);
  assert.equal(storage.objects.size, 1);
  assert.equal(admin.documents.has(`authorPortraits/${ORCID}`), false);
  assert.equal([...admin.documents.keys()].filter(key => key.startsWith('authorPortraitUploads/')).length, 1);
  storage.beforeDelete = async () => {};
  const result = await runAccountDeletionSlice(admin, UID, env, { idToken: 'test-token', fetchImpl: async () => Response.json({}) });
  assert.equal(result.complete, true);
  assert.equal(storage.objects.size, 0);
  assert.equal([...admin.documents.keys()].filter(key => key.startsWith('authorPortraitUploads/')).length, 0);
});

test('cleanup fences an uncertain publication before removing its image', async t => {
  const { env, admin, storage } = fixture(t);
  const caller = new AbortController();
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let started = () => {};
  const publishing = new Promise<void>(resolve => { started = resolve; });
  const commit = admin.commit.bind(admin);
  t.mock.method(admin, 'commit', async (writes: FirestoreWrite[]) => {
    if (writes.some(write => write.update?.name.includes('/authorPortraits/'))) { started(); await held; }
    await commit(writes);
  });
  const response = handleAuthorPortraitUpload(new Request(request(), { signal: caller.signal }), env, { admin });
  await publishing;
  caller.abort();
  assert.equal((await response).status, 408);
  await runAuthorPortraitCleanup(env, Date.now() + 120_000, { admin });
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(storage.objects.size, 0);
  assert.equal(admin.documents.has(`authorPortraits/${ORCID}`), false);
});

test('ORCID replacement removes the old generation without allowing delayed cleanup to delete a newer photo', async t => {
  const { env, admin, storage } = fixture(t);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => String(input).includes('/oauth/token')
    ? Promise.resolve(Response.json({ orcid: ORCID, name: 'Author' })) : originalFetch(input, init));
  const routeRequest = (path: string, body?: unknown) => new Request(`https://api.papertok.app/orcid/${path}`, {
    method: 'POST', headers: request().headers, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  // The ORCID routes reserve in the quota ledger, which refuses an expiry already past, so the reconnection happens now.
  const now = Date.now();
  const start = await handleOrcidRequest(routeRequest('connect'), env, 'https://papertok.app', { admin, now: () => now }) as { authorizeUrl: string };
  await handleOrcidRequest(routeRequest('complete', { code: 'code', state: new URL(start.authorizeUrl).searchParams.get('state') }), env, 'https://papertok.app', { admin, now: () => now });
  assert.equal(storage.objects.size, 0);
  assert.equal(admin.documents.has(`authorPortraits/${ORCID}`), false);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  await revokeUploadedAuthorPortrait(UID, env, admin, { onlyConnectionAt: connectedAt });
  assert.equal(storage.objects.size, 1);
  assert.ok(await readUploadedAuthorPortrait(ORCID, env, { admin }));
});

test('caller admission limits ownership requests before authentication and leaves a separate removal allowance', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { env, admin, ledger, accountLookup } = fixture(t);
  for (let attempt = 0; attempt < 60; attempt++) assert.equal((await handleAuthorPortraitUpload(request('GET', { path: '/author-portrait/ownership' }), env, { admin })).status, 200);
  assert.equal((await handleAuthorPortraitUpload(request('GET', { path: '/author-portrait/ownership' }), env, { admin })).status, 429);
  assert.equal(accountLookup.mock.callCount(), 60);
  assert.equal((await handleAuthorPortraitUpload(request('DELETE'), env, { admin })).status, 200);
  assert.ok(ledger.calls.some(key => key.startsWith('author-photo-remove:')));
});

test('removal revokes the published photo even when a pending replacement cannot be cleaned', async t => {
  const { env, admin, storage } = fixture(t);
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 200);
  const commit = admin.commit.bind(admin);
  t.mock.method(admin, 'commit', async (writes: FirestoreWrite[]) => {
    if (writes.some(write => write.update?.name.includes('/authorPortraits/') && decodeFields(write.update.fields).active === true)) throw new FirestoreAdminError('FIRESTORE_PRECONDITION_FAILED', 409);
    await commit(writes);
  });
  storage.beforeDelete = async () => { throw new Error('R2 unavailable'); };
  assert.equal((await handleAuthorPortraitUpload(request(), env, { admin })).status, 503);
  assert.ok(await readUploadedAuthorPortrait(ORCID, env, { admin }));
  assert.equal((await handleAuthorPortraitUpload(request('DELETE'), env, { admin })).status, 503);
  assert.equal(await readUploadedAuthorPortrait(ORCID, env, { admin }), null);
  assert.equal(admin.documents.get(`authorPortraits/${ORCID}`)?.active, false);
});

test('maintenance defers failed entries and bounds each slice without starving later journals', async t => {
  const { env, admin, storage } = fixture(t);
  const scheduled = Date.now();
  for (let index = 0; index < 22; index++) {
    await admin.commit([mergeWrite(admin.name(['authorPortraitUploads', `pending-${index}`]), {
      ownerUid: UID, orcid: ORCID, connectionAt: connectedAt, objectKey: `${ORCID}/pending-${index}`,
      cleanupAfter: scheduled - 1000 + index, putSettled: true, revoked: false,
    }, { mustExist: false })]);
  }
  const head = storage.head.bind(storage);
  t.mock.method(storage, 'head', async (key: string) => {
    if (key.endsWith('/pending-0')) throw new Error('Object read unavailable');
    return head(key);
  });
  assert.deepEqual(await runAuthorPortraitCleanup(env, scheduled, { admin }), { inspected: 20, deferred: 1 });
  assert.equal([...admin.documents.keys()].filter(key => key.startsWith('authorPortraitUploads/')).length, 3);
  assert.deepEqual(await runAuthorPortraitCleanup(env, scheduled + 1, { admin }), { inspected: 2, deferred: 0 });
  assert.equal([...admin.documents.keys()].filter(key => key.startsWith('authorPortraitUploads/')).length, 1);
  assert.ok(Number(admin.documents.get('authorPortraitUploads/pending-0')?.cleanupAfter) > scheduled);
});
