import assert from 'node:assert/strict';
import { test } from 'node:test';
import { areAllFailingLong } from '../src/engine/poller';
import { Bench, HOUR, MINUTE } from '../support/bench';
import { FakeSecurity } from '../support/fakeSecurity';

async function open(limits: Parameters<Bench['server']['limits']['set']>[1] = { fiveHour: [30] }): Promise<Bench> {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('pro', limits);
  await bench.tick();
  return bench;
}

const readingOf = (bench: Bench): ReturnType<Bench['state']>['readings'][string] | undefined => bench.state().readings['uuid-pro'];
const asked = (bench: Bench): number => bench.server.count('usage', 'pro');

test('V15 쉬는 계정을 조회 주기마다 한 번 조회하고, 지금 계정은 조회하지 않는다', async () => {
  const bench = await open();
  assert.equal(asked(bench), 1);
  await bench.pass(9 * MINUTE, 5_000);
  assert.equal(asked(bench), 1);
  await bench.pass(21 * MINUTE, 5_000);
  assert.deepEqual([asked(bench), bench.server.count('usage', 'max')], [4, 0]);
});

test('V15 조회 주기를 바꾸면 그대로 따르고, 보류 · 재로그인 필요인 계정은 조회하지 않는다', async () => {
  const bench = await open();
  await bench.engine.registry.changeSettings({ pollMinutes: 3 });
  await bench.pass(3 * MINUTE);
  assert.equal(asked(bench), 2);
  await bench.engine.registry.change('uuid-pro', { isPaused: true });
  await bench.pass(10 * MINUTE);
  await bench.engine.registry.change('uuid-pro', { isPaused: false, needsLogin: true });
  await bench.pass(10 * MINUTE);
  assert.equal(asked(bench), 2);
});

test('V15 교체 직전에 다시 조회하되, 60초 안의 값은 다시 쓴다', async () => {
  for (const [age, extra] of [[30_000, 0], [2 * MINUTE, 1]] as const) {
    const bench = await open();
    await bench.pass(age);
    bench.tab('one').measure({ fiveHour: [96, bench.now + HOUR] });
    const before = asked(bench);
    await bench.tick();
    assert.deepEqual([bench.liveOwner, asked(bench) - before], ['pro', extra]);
  }
});

test('V15 실패하면 마지막 값과 그 시각을 두고 까닭만 적으며, 교체 후보로 쓰지 않는다', async () => {
  const bench = await open();
  const at = bench.now;
  bench.server.limits.set('pro', 503);
  await bench.pass(11 * MINUTE);
  const reading = readingOf(bench);
  assert.deepEqual([reading?.usage?.fiveHour?.percent, reading?.at, reading?.failure?.reason], [30, at, '서버가 503 로 답했습니다']);
  bench.tab('one').measure({ fiveHour: [96, bench.now + HOUR] });
  await bench.pass(2 * MINUTE);
  assert.equal(bench.liveOwner, 'max');
});

test('401 이면 관문으로 갱신해 한 번 다시 조회한다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('pro', { fiveHour: [30] });
  bench.server.expired.add('FAKE-ACCESS-pro');
  await bench.tick();
  assert.deepEqual([bench.server.count('refresh', 'pro'), asked(bench), readingOf(bench)?.usage?.fiveHour?.percent], [1, 2, 30]);
  assert.ok(bench.security.items.get(FakeSecurity.key('cc-relay', 'uuid-pro'))?.includes('FAKE-ACCESS-pro-next'));
});

test('갱신해도 401 이면 되풀이하지 않는다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.expired.add('FAKE-ACCESS-pro').add('FAKE-ACCESS-pro-next');
  await bench.tick();
  assert.deepEqual([bench.server.count('refresh', 'pro'), asked(bench), readingOf(bench)?.failure?.kind], [1, 2, 'unauthorized']);
});

for (const [name, item] of Object.entries({ '보관본이 없음': undefined, '보관본의 모양이 다름': '{"claudeAiOauth":{"accessToken":"FAKE"}}' })) {
  test(`보관한 로그인을 쓸 수 없으면 «재로그인 필요»로 둔다 — ${name}`, async () => {
    const bench = await Bench.open(['max', 'pro']);
    const key = FakeSecurity.key('cc-relay', 'uuid-pro');
    if (item === undefined) bench.security.items.delete(key);
    else bench.security.items.set(key, item);
    await bench.tick();
    const { accounts } = await bench.engine.registry.read();
    assert.deepEqual(accounts.map(({ uuid, needsLogin }) => [uuid, needsLogin]), [['uuid-max', false], ['uuid-pro', true]]);
    assert.equal(JSON.stringify(bench.state()).includes('FAKE'), false);
  });
}

test('429 면 서버가 말한 만큼 미루고, 교체 직전이나 새로 멈춘 탭 때문에도 앞당기지 않는다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  const answer = bench.server.api.fetch;
  Object.assign(bench.server.api, {
    fetch: async (url: string, init?: RequestInit) => {
      const response = await answer(url, init);
      return url.endsWith('/usage') ? new Response('{}', { status: 429, headers: { 'retry-after': '900' } }) : response;
    },
  });
  await bench.tick();
  bench.tab('one').hitLimit();
  await bench.pass(5 * MINUTE);
  bench.tab('two').hitLimit();
  await bench.pass(9 * MINUTE);
  assert.deepEqual([asked(bench), bench.server.count('usage', 'max')], [1, 1]);
  await bench.pass(3 * MINUTE);
  assert.deepEqual([asked(bench), bench.server.count('usage', 'max')], [2, 2]);
});

test('V15 쉬는 계정이 모두 30분 넘게 실패할 때만 그렇다고 적고, 하나라도 되면 지운다', async () => {
  const bench = await Bench.open(['max', 'pro', 'low']);
  bench.server.limits.set('pro', 503).set('low', 503);
  await bench.tick();
  await bench.pass(29 * MINUTE);
  assert.equal(bench.state().areIdleReadingsFailing, false);
  await bench.pass(2 * MINUTE);
  assert.equal(bench.state().areIdleReadingsFailing, true);
  bench.server.limits.set('low', { fiveHour: [1] });
  await bench.pass(11 * MINUTE);
  assert.equal(bench.state().areIdleReadingsFailing, false);
});

test('V15 쉬는 계정이 없거나 아직 조회하지 않은 계정이 있으면 «모두 실패»가 아니다', () => {
  const failing = { triedAt: 0, failure: { kind: 'unavailable', reason: '', since: 0 } } as const;
  assert.deepEqual([[], [failing, undefined], [failing]].map(readings => areAllFailingLong(readings, HOUR)), [false, false, true]);
});
