import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchAccountUuid } from '../src/anthropic/profile';
import { FakeApi } from '../support/fakeApi';

test('토큰이 어느 계정의 것인지 읽는다', async () => {
  const fake = new FakeApi().answer({ body: { account: { uuid: 'uuid-max', email: 'max@test' } } });
  assert.deepEqual(await fetchAccountUuid(fake.api, 'FAKE-ACCESS-max'), { ok: true, value: 'uuid-max' });
  assert.equal(fake.calls[0]?.url, 'https://api.anthropic.com/api/oauth/profile');
  assert.equal(fake.calls[0]?.headers['authorization'], 'Bearer FAKE-ACCESS-max');
});

test('계정 아이디를 못 읽으면 모르는 채로 넘어가지 않고 실패한다', async () => {
  for (const body of [{}, { account: null }, { account: {} }, { account: { uuid: '' } }, { account: { uuid: 3 } }, 'FAKE']) {
    const result = await fetchAccountUuid(new FakeApi().answer({ body }).api, 'FAKE-ACCESS-max');
    assert.ok(!result.ok);
    assert.equal(result.failure.kind, 'badFormat');
  }
});

test('거절되면 거절로 알린다', async () => {
  const result = await fetchAccountUuid(new FakeApi().answer({ status: 401 }).api, 'FAKE-ACCESS-max');
  assert.ok(!result.ok);
  assert.equal(result.failure.kind, 'unauthorized');
});
