import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Account, AccountBook } from '../src/accounts/registry';
import type { Usage } from '../src/anthropic/usage';
import { choose, idleAccounts, inSwapOrder } from '../src/engine/chooser';
import { fakeAccount } from '../support/logins';

const settings: AccountBook['settings'] = { thresholds: { fiveHour: 95, sevenDay: 95 }, handoffPercent: 50, pollMinutes: 10 };

const account = (name: string, order = 1, change: Partial<Account> = {}): Account => ({
  uuid: name, plan: 'max', order, isPaused: false, needsLogin: false, thresholds: {}, oauthAccount: fakeAccount(name), ...change,
});

type Percent = number | undefined | null;

const usage = (fiveHour: Percent, sevenDay: Percent, resets: readonly [number?, number?] = []): Usage => ({
  fiveHour: fiveHour === null ? undefined : { percent: fiveHour, resetsAt: resets[0] },
  sevenDay: sevenDay === null ? undefined : { percent: sevenDay, resetsAt: resets[1] },
});

const pick = (accounts: readonly Account[], usages: Readonly<Record<string, Usage>>): string | undefined =>
  choose(accounts, settings, uuid => usages[uuid]).candidate?.uuid;

test('V10 순서가 앞선 계정을, 남은 한도가 적어도 먼저 고른다', () => {
  assert.equal(pick([account('b', 2), account('a', 1)], { a: usage(90, 10), b: usage(0, 0) }), 'a');
});

test('V10 순서가 같으면 5시간 · 주간 중 많이 쓴 쪽을 기준으로 남은 한도가 큰 계정을 고른다', () => {
  assert.equal(pick([account('a'), account('b')], { a: usage(10, 80), b: usage(50, 50) }), 'b');
});

test('V10 한도가 없는 창은 비교에서 빼고, 한도가 하나도 없으면 가장 많이 남은 것으로 본다', () => {
  assert.equal(pick([account('a'), account('b')], { a: usage(30, null), b: usage(20, 40) }), 'a');
  assert.equal(pick([account('a'), account('b')], { a: usage(1, 1), b: usage(null, null) }), 'b');
});

test('V10 임계 이상 · 사용률을 모름 · 조회 실패인 계정은 후보가 아니다', () => {
  const accounts = [account('over'), account('week'), account('unknown'), account('failed'), account('last', 9)];
  const usages = { over: usage(95, 0), week: usage(0, 95), unknown: usage(undefined, 3), last: usage(94.9, 94.9) };
  assert.equal(pick(accounts, usages), 'last');
});

test('V10 계정마다 따로 둔 임계로 본다', () => {
  assert.equal(pick([account('a', 1, { thresholds: { fiveHour: 50 } })], { a: usage(60, 0) }), undefined);
  assert.equal(pick([account('a', 1, { thresholds: { sevenDay: 99 } })], { a: usage(0, 97) }), 'a');
});

test('V10 지금 계정 · 보류 · 재로그인 필요는 쉬는 계정으로 세지 않는다', () => {
  const accounts = [account('now'), account('paused', 1, { isPaused: true }), account('lost', 1, { needsLogin: true }), account('idle')];
  assert.deepEqual(idleAccounts({ settings, accounts }, 'now').map(({ uuid }) => uuid), ['idle']);
});

test('가장 이른 리셋은 계정마다 넘은 창들 중 늦은 리셋을 두고, 그중 가장 이른 것이다', () => {
  const usages = { a: usage(97, 98, [100, 900]), b: usage(96, 10, [500, 50]), c: usage(99, 0) };
  const { candidate, earliestReset, isUnsure } = choose([account('a'), account('b'), account('c')], settings, uuid => (usages as Record<string, Usage>)[uuid]);
  assert.deepEqual([candidate, earliestReset, isUnsure], [undefined, 500, false]);
});

test('조회에 실패한 계정이 섞이면 확실하지 않다고 알린다', () => {
  assert.deepEqual(choose([account('a')], settings, () => undefined), { candidate: undefined, earliestReset: undefined, isUnsure: true });
});

test('화면이 쓸 순서도 같은 순서이고, 값이 없는 계정은 같은 순서 안에서 뒤다', () => {
  const usages: Record<string, Usage> = { a: usage(50, 0), b: usage(10, 0) };
  const accounts = [account('none'), account('a'), account('b'), account('first', 0.5)];
  assert.deepEqual(inSwapOrder(accounts, uuid => usages[uuid]).map(({ uuid }) => uuid), ['first', 'b', 'a', 'none']);
});
