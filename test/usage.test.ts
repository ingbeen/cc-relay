import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { ApiFailure } from '../src/anthropic/oauth';
import { fetchUsage, type Usage } from '../src/anthropic/usage';
import { type ApiAnswer, FakeApi } from '../support/fakeApi';

const TOKEN = 'FAKE-ACCESS-pro';
const RESET = '2026-12-22T13:50:00+00:00';
const windowOf = (utilization: unknown): Record<string, unknown> => ({ utilization, resets_at: RESET });

async function read(body: unknown): Promise<Usage> {
  const answer = await fetchUsage(new FakeApi().answer({ body }).api, TOKEN);
  assert.ok(answer.ok);
  return answer.value;
}

async function fail(answer: ApiAnswer | Error): Promise<ApiFailure> {
  const result = await fetchUsage(new FakeApi().answer(answer).api, TOKEN);
  assert.ok(!result.ok);
  assert.equal(JSON.stringify(result).includes('FAKE'), false);
  return result.failure;
}

test('5시간 · 주간 사용률과 리셋 시각을 읽고, 모르는 칸은 보지 않는다', async () => {
  const body = {
    five_hour: { ...windowOf(29), utilization_precise: 29, locked_reason: null },
    seven_day: windowOf(7.5),
    seven_day_opus: null,
    limits: [],
  };
  assert.deepEqual(await read(body), {
    fiveHour: { percent: 29, resetsAt: Date.UTC(2026, 11, 22, 13, 50) },
    sevenDay: { percent: 7.5, resetsAt: Date.UTC(2026, 11, 22, 13, 50) },
  });
});

test('창이 null · 없음 · 빈 객체면 그 한도가 없는 계정이다', async () => {
  assert.deepEqual(await read({ five_hour: null, seven_day: null }), { fiveHour: undefined, sevenDay: undefined });
  assert.equal((await read({ seven_day: windowOf(1) })).fiveHour, undefined);
  assert.equal((await read({ five_hour: {}, seven_day: windowOf(1) })).fiveHour, undefined);
});

test('사용률이 null 이면 0 이 아니라 모름이고, 리셋을 못 읽으면 미정이다', async () => {
  assert.deepEqual((await read({ five_hour: windowOf(null) })).fiveHour, {
    percent: undefined,
    resetsAt: Date.UTC(2026, 11, 22, 13, 50),
  });
  for (const resets_at of [undefined, null, '', '곧', 5]) {
    assert.deepEqual((await read({ five_hour: { utilization: 0, resets_at } })).fiveHour, { percent: 0, resetsAt: undefined });
  }
});

const strange: Record<string, unknown> = {
  '창이 배열': { five_hour: [], seven_day: windowOf(1) },
  '창이 수': { five_hour: 3, seven_day: windowOf(1) },
  '사용률이 없음': { five_hour: { resets_at: RESET }, seven_day: windowOf(1) },
  '사용률이 음수': { five_hour: windowOf(-1), seven_day: windowOf(1) },
  '사용률이 글자': { five_hour: windowOf('FAKE'), seven_day: windowOf(1) },
  '사용률이 참거짓': { five_hour: windowOf(true), seven_day: windowOf(1) },
  '두 창의 이름이 모두 없음': { fiveHour: windowOf(1), limits: [] },
  '객체가 아님': ['FAKE'],
  'JSON 이 아님': 'FAKE <html>',
};

for (const [name, body] of Object.entries(strange)) {
  test(`모르는 모양은 «한도 없음»이 아니라 «응답 형식 바뀜»이다 — ${name}`, async () => {
    assert.equal((await fail({ body })).kind, 'badFormat');
  });
}

test('거절 · 잦은 조회 · 그 밖의 실패를 가른다', async () => {
  assert.equal((await fail({ status: 401, body: 'FAKE' })).kind, 'unauthorized');
  assert.deepEqual((await fail({ status: 429, headers: { 'retry-after': '120' } })).retryAfterMs, 120_000);
  assert.equal((await fail({ status: 429, headers: { 'retry-after': 'Tue, 22 Dec 2026 00:00:00 GMT' } })).retryAfterMs, undefined);
  assert.equal((await fail({ status: 429 })).kind, 'rateLimited');
  for (const answer of [{ status: 500 }, { status: 403 }, new Error('FAKE 연결 끊김')]) {
    assert.equal((await fail(answer)).kind, 'unavailable');
  }
});

test('사용량 주소에 토큰 · 베타 머리말 · 자기 이름을 싣고 시간 상한을 둔다', async () => {
  const fake = new FakeApi().answer({ body: { five_hour: null } });
  await fetchUsage(fake.api, TOKEN);
  const [call] = fake.calls;
  assert.equal(call?.url, 'https://api.anthropic.com/api/oauth/usage');
  assert.deepEqual(call?.headers, {
    'anthropic-beta': 'oauth-2025-04-20',
    authorization: `Bearer ${TOKEN}`,
    'user-agent': 'cc-relay/test',
  });
  assert.ok(call?.init.signal instanceof AbortSignal);
});

test('다른 주소로 돌려보내도 따라가지 않는다 — 토큰이 거기로 가지 않는다', async t => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request.url ?? '');
    response.writeHead(302, { location: '/elsewhere' }).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const local: typeof fetch = (url, init) => fetch(origin + new URL(String(url)).pathname, init);
  const result = await fetchUsage({ fetch: local, userAgent: 'cc-relay/test' }, TOKEN);
  assert.ok(!result.ok);
  assert.equal(result.failure.kind, 'unavailable');
  assert.deepEqual(seen, ['/api/oauth/usage']);
});
