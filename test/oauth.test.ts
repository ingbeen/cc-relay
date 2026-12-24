import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refreshLogin, type RefreshResult } from '../src/anthropic/oauth';
import type { ClaudeLogin } from '../src/claude/credential';
import { type ApiAnswer, FakeApi } from '../support/fakeApi';
import { fakeLogin } from '../support/logins';

const NOW = 1_800_000_000_000;
const kept = { ...fakeLogin('pro'), rateLimitTier: 'tier', refreshTokenExpiresAt: 5 } as unknown as ClaudeLogin;

const refresh = (answer: ApiAnswer | Error): Promise<RefreshResult> =>
  refreshLogin(new FakeApi().answer(answer).api, kept, () => NOW);

test('보관한 갱신 토큰을 한 번 보내고, 새 토큰과 만료를 넣는다', async () => {
  const fake = new FakeApi().answer({
    body: {
      access_token: 'FAKE-NEW-ACCESS',
      refresh_token: 'FAKE-NEW-REFRESH',
      expires_in: 3_600,
      refresh_token_expires_in: 7_200,
      scope: 'user:inference  user:profile',
    },
  });
  assert.deepEqual(await refreshLogin(fake.api, kept, () => NOW), {
    kind: 'refreshed',
    login: {
      ...kept,
      accessToken: 'FAKE-NEW-ACCESS',
      refreshToken: 'FAKE-NEW-REFRESH',
      expiresAt: NOW + 3_600_000,
      refreshTokenExpiresAt: NOW + 7_200_000,
      scopes: ['user:inference', 'user:profile'],
    },
  });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.url, 'https://platform.claude.com/v1/oauth/token');
  assert.equal(fake.calls[0]?.init.method, 'POST');
  const sent = JSON.parse(String(fake.calls[0]?.init.body)) as Record<string, unknown>;
  assert.equal(sent['grant_type'], 'refresh_token');
  assert.equal(sent['refresh_token'], 'FAKE-REFRESH-pro');
});

test('응답에 없는 것은 보관한 값을 그대로 둔다', async () => {
  const result = await refresh({ body: { access_token: 'FAKE-NEW-ACCESS', expires_in: 60 } });
  assert.deepEqual(result, {
    kind: 'refreshed',
    login: { ...kept, accessToken: 'FAKE-NEW-ACCESS', expiresAt: NOW + 60_000 },
  });
});

test('서버가 갱신 토큰을 거절했을 때만 다시 로그인할 일로 본다', async () => {
  for (const status of [400, 401, 403]) {
    assert.deepEqual(await refresh({ status, body: { error: 'invalid_grant' } }), { kind: 'rejected' });
  }
  const ambiguous: (ApiAnswer | Error)[] = [
    { status: 400, body: { error: 'invalid_client' } },
    { status: 400, body: { error: { detail: 'invalid_grant' } } },
    { status: 400, body: 'invalid_grant' },
    { status: 500, body: { error: 'invalid_grant' } },
    { status: 429 },
    { status: 302 },
    new Error('FAKE 연결 끊김'),
  ];
  for (const answer of ambiguous) assert.equal((await refresh(answer)).kind, 'failed');
});

test('모양이 다른 토큰 응답은 실패이고, 이유에 응답 글자가 없다', async () => {
  for (const body of ['FAKE', [], { access_token: '', expires_in: 1 }, { access_token: 'FAKE-A' }, { access_token: 'FAKE-A', expires_in: '60' }]) {
    const result = await refresh({ body });
    assert.equal(result.kind, 'failed');
    assert.equal(JSON.stringify(result).includes('FAKE'), false);
  }
});

test('만료만 모르는 응답이면 뒤를 잇는 토큰을 버리지 않고, 한 시간짜리로 본다', async () => {
  const result = await refresh({ body: { access_token: 'FAKE-NEW-ACCESS', refresh_token: 'FAKE-NEW-REFRESH', expires_in: '60' } });
  const next = result.kind === 'refreshed' ? result.login : undefined;
  assert.deepEqual([next?.accessToken, next?.refreshToken, next?.expiresAt], ['FAKE-NEW-ACCESS', 'FAKE-NEW-REFRESH', NOW + 3_600_000]);
});
