import test from 'node:test';
import assert from 'node:assert/strict';
import { requestAgentMcpAccess } from './agent-token.ts';
import { WorkerApiAuthError } from './worker-api-client.ts';

const mcpUrl = 'https://api.papertok.app/mcp';
const tokenUrl = 'https://api.papertok.app/mcp/token';
const token = 'ptka1.eyJ1aWQiOiJhZGEifQ.c2lnbmF0dXJl';

const answering = (status: number, body: unknown = {}) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const post = (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
  };
  return { post, calls };
};

test('a token is asked for with the allowed scopes and handed over with the server address', async () => {
  const { post, calls } = answering(200, { token, expiresAt: '2026-11-26T14:32:00Z', scopes: ['account:read', 'lists:write'] });
  const grant = await requestAgentMcpAccess(['account:read', 'lists:write'], { mcpUrl, tokenUrl, post });
  assert.deepEqual(grant, { state: 'account', mcp: { url: mcpUrl, token } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, tokenUrl);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, '{"scopes":["account:read","lists:write"]}');
});

test('a Worker without the route, or without its secret, leaves the public tools', async () => {
  for (const status of [404, 405, 503, 429, 500]) {
    const { post } = answering(status, { code: 'NOT_FOUND' });
    assert.deepEqual(await requestAgentMcpAccess(['account:read'], { mcpUrl, tokenUrl, post }), { state: 'public', mcp: { url: mcpUrl } }, String(status));
  }
});

test('a request that fails leaves the public tools', async () => {
  const post = () => Promise.reject(new TypeError('Failed to fetch'));
  assert.deepEqual(await requestAgentMcpAccess(['account:read'], { mcpUrl, tokenUrl, post }), { state: 'public', mcp: { url: mcpUrl } });
});

test('an answer that is not a PaperTok agent token is not passed on', async () => {
  for (const body of [{}, { token: 'eyJhbGciOiJSUzI1NiJ9.firebase.token' }, { token: 7 }, null, { token: `ptka1.${'a'.repeat(3000)}.b` }]) {
    const { post } = answering(200, body);
    assert.deepEqual(await requestAgentMcpAccess(['account:read'], { mcpUrl, tokenUrl, post }), { state: 'public', mcp: { url: mcpUrl } });
  }
});

test('a refused session is told apart from a missing route', async () => {
  const { post } = answering(401, { code: 'AUTH_REQUIRED' });
  assert.deepEqual(await requestAgentMcpAccess(['account:read'], { mcpUrl, tokenUrl, post }), { state: 'signed_out' });
  const noSession = () => Promise.reject(new WorkerApiAuthError());
  assert.deepEqual(await requestAgentMcpAccess(['account:read'], { mcpUrl, tokenUrl, post: noSession }), { state: 'signed_out' });
});

test('with every permission off no token is asked for', async () => {
  const { post, calls } = answering(200, { token });
  assert.deepEqual(await requestAgentMcpAccess([], { mcpUrl, tokenUrl, post }), { state: 'off', mcp: { url: mcpUrl } });
  assert.equal(calls.length, 0);
});

test('a build with no PaperTok API cannot give the agent a server', async () => {
  const { post, calls } = answering(200, { token });
  assert.deepEqual(await requestAgentMcpAccess(['account:read'], { mcpUrl: '', tokenUrl: '', post }), { state: 'unreachable' });
  assert.equal(calls.length, 0);
});
