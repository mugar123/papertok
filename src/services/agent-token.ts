import type { AgentMcpAccess } from '../models/agent-bridge.ts';
import { WorkerApiAuthError, authenticatedWorkerFetch, workerSourceUrl } from './worker-api-client.ts';

// PaperTok's MCP server for one turn of the reader's own agent. The agent
// token names the account and the scopes the reader allowed; it is asked for
// per turn, handed to the bridge and never kept or logged here.

const TOKEN_TIMEOUT_MS = 10_000;
const TOKEN_SHAPE = /^ptka1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 2048;

/**
 * - `account`: the turn carries a token for the account's tools.
 * - `public`: the account tools are out of reach for this turn; the public tools answer.
 * - `off`: the reader allows no account scope, so no token was asked for.
 * - `signed_out`: PaperTok refused the reader's own session.
 * - `unreachable`: this build has no PaperTok API to give the agent.
 */
export type AgentMcpGrant =
  | { state: 'account' | 'public' | 'off'; mcp: AgentMcpAccess }
  | { state: 'signed_out' | 'unreachable' };

export async function requestAgentMcpAccess(
  scopes: string[],
  { mcpUrl = workerSourceUrl('/mcp'), tokenUrl = workerSourceUrl('/mcp/token'), post = authenticatedWorkerFetch }: {
    mcpUrl?: string;
    tokenUrl?: string;
    post?: (url: string, init: RequestInit, timeoutMs: number) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;
  } = {},
): Promise<AgentMcpGrant> {
  if (!mcpUrl) return { state: 'unreachable' };
  const mcp: AgentMcpAccess = { url: mcpUrl };
  if (scopes.length === 0) return { state: 'off', mcp };
  try {
    const response = await post(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopes }),
    }, TOKEN_TIMEOUT_MS);
    if (response.status === 401) return { state: 'signed_out' };
    // A Worker without the route yet (404, 405), without its signing secret (503) or over a limit.
    if (!response.ok) return { state: 'public', mcp };
    const body = await response.json() as { token?: unknown } | null;
    const token = body?.token;
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH || !TOKEN_SHAPE.test(token)) return { state: 'public', mcp };
    return { state: 'account', mcp: { url: mcpUrl, token } };
  } catch (error) {
    if (error instanceof WorkerApiAuthError && error.code === 'WORKER_AUTH_REQUIRED') return { state: 'signed_out' };
    return { state: 'public', mcp };
  }
}
