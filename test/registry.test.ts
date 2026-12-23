import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { type Account, displayName, Registry, RegistryError, thresholdsOf } from '../src/accounts/registry';
import { StateDir } from '../src/engine/stateDir';
import { fakeAccount, temporaryDir } from '../support/logins';

function setUp(): { state: StateDir; registry: Registry } {
  const state = new StateDir(temporaryDir());
  return { state, registry: new Registry(state, { waitMs: 5_000, touchMs: 1_000, retryMs: 2 }) };
}

async function accountOf(registry: Registry, owner: string): Promise<Account> {
  const account = (await registry.read()).accounts.find(({ uuid }) => uuid === `uuid-${owner}`);
  assert.ok(account);
  return account;
}

test('처음에는 계정이 없고 임계 95 · 95, 인계 50, 조회 10분이다', async () => {
  const { registry } = setUp();
  assert.deepEqual(await registry.read(), {
    settings: { thresholds: { fiveHour: 95, sevenDay: 95 }, handoffPercent: 50, pollMinutes: 10 },
    accounts: [],
  });
});

test('처음 순서는 Max 앞 · 나머지 뒤다', async () => {
  const { registry } = setUp();
  for (const plan of ['pro', 'max', 'unknown']) await registry.recordLogin(fakeAccount(plan), plan);
  const { accounts } = await registry.read();
  assert.deepEqual(accounts.map(({ plan, order }) => [plan, order]), [['pro', 2], ['max', 1], ['unknown', 2]]);
});

test('같은 계정으로 다시 로그인하면 사용자가 정한 것은 두고 로그인만 새로 한다', async () => {
  const { registry } = setUp();
  assert.equal(await registry.recordLogin(fakeAccount('a'), 'pro'), 'added');
  await registry.change('uuid-a', { alias: '회사', order: 7, isPaused: true, needsLogin: true, thresholds: { fiveHour: 80 } });
  const renewed = { ...fakeAccount('a'), displayName: '새 이름' };
  assert.equal(await registry.recordLogin(renewed, 'max'), 'renewed');
  assert.deepEqual((await registry.read()).accounts, [{
    uuid: 'uuid-a', alias: '회사', order: 7, isPaused: true, needsLogin: false, thresholds: { fiveHour: 80 }, plan: 'max', oauthAccount: renewed,
  }]);
});

test('별칭이 없으면 이메일의 @ 앞이 이름이고, 별칭을 지우면 그리로 돌아간다', async () => {
  const { registry } = setUp();
  await registry.recordLogin(fakeAccount('a'), 'pro');
  assert.equal(displayName(await accountOf(registry, 'a')), 'a');
  await registry.change('uuid-a', { alias: '개인' });
  assert.equal(displayName(await accountOf(registry, 'a')), '개인');
  await registry.change('uuid-a', { alias: undefined });
  assert.equal(displayName(await accountOf(registry, 'a')), 'a');
});

test('임계는 5시간 · 주간마다 따로, 계정 것이 없으면 전체 기본값이다', async () => {
  const { registry } = setUp();
  await registry.recordLogin(fakeAccount('a'), 'pro');
  await registry.change('uuid-a', { thresholds: { sevenDay: 70 } });
  await registry.changeSettings({ thresholds: { fiveHour: 90, sevenDay: 91 } });
  const { settings } = await registry.read();
  assert.deepEqual(thresholdsOf(await accountOf(registry, 'a'), settings), { fiveHour: 90, sevenDay: 70 });
});

test('지우면 그 계정만 빠지고, 없는 계정은 고칠 수 없다', async () => {
  const { registry } = setUp();
  for (const owner of ['a', 'b']) await registry.recordLogin(fakeAccount(owner), 'pro');
  await registry.remove('uuid-a');
  assert.deepEqual((await registry.read()).accounts.map(({ uuid }) => uuid), ['uuid-b']);
  await assert.rejects(registry.change('uuid-a', { isPaused: true }), RegistryError);
});

test('범위 밖의 값은 거부하고 앞의 목록을 그대로 둔다', async () => {
  const { registry } = setUp();
  await registry.recordLogin(fakeAccount('a'), 'pro');
  const before = await registry.read();
  for (const fiveHour of [0, 101, Number.NaN, '95' as unknown as number]) {
    await assert.rejects(registry.change('uuid-a', { thresholds: { fiveHour } }), RegistryError);
    await assert.rejects(registry.changeSettings({ thresholds: { fiveHour, sevenDay: 95 } }), RegistryError);
    await assert.rejects(registry.changeSettings({ handoffPercent: fiveHour }), RegistryError);
  }
  for (const pollMinutes of [0, -1, Number.POSITIVE_INFINITY]) await assert.rejects(registry.changeSettings({ pollMinutes }), RegistryError);
  await assert.rejects(registry.change('uuid-a', { alias: '  ' }), RegistryError);
  assert.deepEqual(await registry.read(), before);
});

test('여러 창이 한꺼번에 고쳐도 하나도 잃지 않는다', async () => {
  const { state, registry } = setUp();
  const owners = Array.from({ length: 8 }, (_, at) => `n${at}`);
  await Promise.all(owners.map(owner => new Registry(state, { waitMs: 5_000, touchMs: 1_000, retryMs: 2 }).recordLogin(fakeAccount(owner), 'pro')));
  assert.deepEqual((await registry.read()).accounts.map(({ uuid }) => uuid).sort(), owners.map(owner => `uuid-${owner}`));
  assert.equal(existsSync(state.pathOf('accounts.lock')), false);
});

test('모양이 다른 목록 파일은 빈 목록으로 보지 않고 멈춘다 — 덮어쓰지도 않는다', async () => {
  for (const text of ['null', '[]', '{"settings":{},"accounts":[null]}', '{"accounts":3}']) {
    const { state, registry } = setUp();
    writeFileSync(state.pathOf('accounts.json'), text);
    await assert.rejects(registry.read(), RegistryError);
    await assert.rejects(registry.recordLogin(fakeAccount('a'), 'pro'), RegistryError);
  }
});
