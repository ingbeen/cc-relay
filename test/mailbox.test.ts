import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { Mailbox } from '../src/engine/mailbox';
import { StateDir } from '../src/engine/stateDir';
import { temporaryDir } from '../support/logins';

const RESET = '2026-12-22T05:00:00.000Z';
const rateLimits = [
  { kind: 'five_hour', percentUsed: 23.5, resetsAt: RESET },
  { kind: 'seven_day', percentUsed: 7 },
  { kind: 'spend_limit', percentUsed: 100 },
];
const usage = { fiveHour: { percent: 23.5, resetsAt: Date.parse(RESET) }, sevenDay: { percent: 7, resetsAt: undefined } };

function setUp(): { state: StateDir; mailbox: Mailbox } {
  const state = new StateDir(temporaryDir());
  return { state, mailbox: new Mailbox(state) };
}

test('mod 가 준 한도를 5시간 · 주간만 읽고, 없는 창은 한도 없음으로 둔다', async () => {
  const { state, mailbox } = setUp();
  await state.writeJson('requests/a.json', { reason: 'limit', stepStartedAt: 5, rateLimits });
  await state.writeJson('requests/b.json', { reason: 'threshold', stepStartedAt: 6 });
  assert.deepEqual(await mailbox.tabRequests(), [
    { id: 'a', reason: 'limit', stepStartedAt: 5, usage },
    { id: 'b', reason: 'threshold', stepStartedAt: 6, usage: { fiveHour: undefined, sevenDay: undefined } },
  ]);
});

test('탭의 요청과 메뉴의 요청을 가르고, 모양이 다른 것은 어느 쪽도 아니다', async () => {
  const { state, mailbox } = setUp();
  const requests = {
    swap: { reason: 'swap', to: 'uuid-pro', askedAt: 7 }, recheck: { reason: 'recheck', askedAt: 8 }, refresh: { reason: 'refresh', askedAt: 9 },
    noTarget: { reason: 'swap', askedAt: 7 }, noAskedAt: { reason: 'refresh' }, noTime: { reason: 'limit' }, other: { reason: '?' }, list: [],
  };
  for (const [id, request] of Object.entries(requests)) await state.writeJson(`requests/${id}.json`, request);
  assert.deepEqual(await mailbox.menuRequests(), [
    { id: 'recheck', reason: 'recheck', askedAt: 8 },
    { id: 'refresh', reason: 'refresh', askedAt: 9 },
    { id: 'swap', reason: 'swap', to: 'uuid-pro', askedAt: 7 },
  ]);
  assert.deepEqual(await mailbox.tabRequests(), []);
});

test('처리하는 사이 탭이 새 요청으로 바꿔 썼으면 지우지 않는다', async () => {
  const { state, mailbox } = setUp();
  const file = state.pathOf('requests', 'a.json');
  await state.writeJson('requests/a.json', { reason: 'threshold', stepStartedAt: 5 });
  const [request] = await mailbox.tabRequests();
  assert.ok(request);
  for (const newer of [{ reason: 'limit', stepStartedAt: 5 }, { reason: 'threshold', stepStartedAt: 6 }]) {
    await state.writeJson('requests/a.json', newer);
    await mailbox.finish(request);
    assert.equal(existsSync(file), true);
  }
  await state.writeJson('requests/a.json', { reason: 'threshold', stepStartedAt: 5 });
  await mailbox.finish(request);
  assert.equal(existsSync(file), false);
});

test('오래된 세션 보고는 지우고, 나머지만 낸다', async () => {
  const { state, mailbox } = setUp();
  await state.writeJson('sessions/old.json', { at: 10, version: '1.0.0', rateLimits });
  await state.writeJson('sessions/new.json', { at: 20, version: '2.0.0', stepStartedAt: 15, rateLimits });
  await state.writeJson('sessions/broken.json', { version: '3.0.0' });
  assert.deepEqual(await mailbox.reports(20), [{ id: 'new', at: 20, version: '2.0.0', stepStartedAt: 15, usage }]);
  assert.deepEqual(await state.jsonNamesIn('sessions'), ['sessions/broken.json', 'sessions/new.json']);
});

test('메뉴가 보낸 요청은 그대로 읽히고, 보낼 때마다 이름이 다르다', async () => {
  const { mailbox } = setUp();
  const sent = [await mailbox.send({ reason: 'swap', to: 'uuid-pro', askedAt: 7 }), await mailbox.send({ reason: 'refresh', askedAt: 8 })];
  const byTime = (one: { askedAt: number }, other: { askedAt: number }): number => one.askedAt - other.askedAt;
  assert.deepEqual((await mailbox.menuRequests()).sort(byTime), sent);
  assert.notEqual(sent[0]?.id, sent[1]?.id);
});
