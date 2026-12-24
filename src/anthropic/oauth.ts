import type { ClaudeLogin } from '../claude/credential';

const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const READ_TIMEOUT_MS = 5_000;
const REFRESH_TIMEOUT_MS = 30_000;
const UNKNOWN_LIFE_S = 3_600;

export interface AnthropicApi {
  readonly fetch: typeof fetch;
  readonly userAgent: string;
}

export interface ApiFailure {
  readonly kind: 'unauthorized' | 'rateLimited' | 'badFormat' | 'unavailable';
  readonly reason: string;
  readonly retryAfterMs?: number;
}

export type ApiResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: ApiFailure };

export type RefreshResult =
  | { readonly kind: 'refreshed'; readonly login: ClaudeLogin }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'failed'; readonly reason: string };

interface Reply {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly body: unknown;
}

export const BAD_FORMAT: ApiFailure = { kind: 'badFormat', reason: '응답 형식이 바뀌었습니다' };
const UNREACHABLE = '서버에 닿지 못했습니다';

export function fieldsOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function send(api: AnthropicApi, url: string, init: RequestInit, timeoutMs: number): Promise<Reply | undefined> {
  try {
    const response = await api.fetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), 'user-agent': api.userAgent },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = parseJson(await response.text());
    return { status: response.status, retryAfter: response.headers.get('retry-after'), body };
  } catch {
    return undefined;
  }
}

function failureOf({ status, retryAfter }: Reply): ApiFailure {
  if (status === 401) return { kind: 'unauthorized', reason: '토큰이 거절됐습니다(401)' };
  if (status !== 429) return { kind: 'unavailable', reason: `서버가 ${status} 로 답했습니다` };
  const reason = '조회가 잦다고 거절됐습니다(429)';
  return retryAfter !== null && /^\s*\d+(\.\d+)?\s*$/.test(retryAfter)
    ? { kind: 'rateLimited', reason, retryAfterMs: Number(retryAfter) * 1_000 }
    : { kind: 'rateLimited', reason };
}

export async function getWithToken(
  api: AnthropicApi,
  url: string,
  accessToken: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<ApiResult<Readonly<Record<string, unknown>>>> {
  const init = { headers: { ...headers, authorization: `Bearer ${accessToken}` } };
  const reply = await send(api, url, init, READ_TIMEOUT_MS);
  if (reply === undefined) return { ok: false, failure: { kind: 'unavailable', reason: UNREACHABLE } };
  if (reply.status !== 200) return { ok: false, failure: failureOf(reply) };
  const value = fieldsOf(reply.body);
  return value === undefined ? { ok: false, failure: BAD_FORMAT } : { ok: true, value };
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function renewed(login: ClaudeLogin, body: unknown, now: number): ClaudeLogin | undefined {
  const answer = fieldsOf(body) ?? {};
  const { access_token, expires_in, refresh_token, refresh_token_expires_in, scope } = answer;
  if (!isText(access_token) || !(isSeconds(expires_in) || isText(refresh_token))) return undefined;
  return {
    ...login,
    accessToken: access_token,
    expiresAt: now + (isSeconds(expires_in) ? expires_in : UNKNOWN_LIFE_S) * 1_000,
    ...(isText(refresh_token) ? { refreshToken: refresh_token } : {}),
    ...(isSeconds(refresh_token_expires_in) ? { refreshTokenExpiresAt: now + refresh_token_expires_in * 1_000 } : {}),
    ...(isText(scope) ? { scopes: scope.split(/\s+/).filter(isText) } : {}),
  };
}

export async function refreshLogin(
  api: AnthropicApi,
  login: ClaudeLogin,
  now: () => number = Date.now,
): Promise<RefreshResult> {
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: login.refreshToken, client_id: CLIENT_ID }),
  };
  const reply = await send(api, TOKEN_URL, init, REFRESH_TIMEOUT_MS);
  if (reply === undefined) return { kind: 'failed', reason: UNREACHABLE };
  if (reply.status === 200) {
    const next = renewed(login, reply.body, now());
    return next === undefined ? { kind: 'failed', reason: BAD_FORMAT.reason } : { kind: 'refreshed', login: next };
  }
  const isRefusal = [400, 401, 403].includes(reply.status) && fieldsOf(reply.body)?.['error'] === 'invalid_grant';
  return isRefusal ? { kind: 'rejected' } : { kind: 'failed', reason: failureOf(reply).reason };
}
