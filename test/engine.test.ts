import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { isManagedLogin } from '../mod/hooks/exchange';
import { type ClaudeBinary, extensionBinary } from '../src/claude/versions';
import type { EngineState } from '../src/engine/engineState';
import { Bench, HOUR, type Limits, MINUTE } from '../support/bench';
import { fakeAccount, temporaryDir } from '../support/logins';

const free: Limits = { fiveHour: [10], sevenDay: [20] };

async function open(...owners: string[]): Promise<Bench> {
  const bench = await Bench.open(owners.length === 0 ? ['max', 'pro'] : owners);
  for (const owner of owners.length === 0 ? ['pro'] : owners.slice(1)) bench.server.limits.set(owner, free);
  bench.server.limits.set('max', { fiveHour: [99, bench.now + HOUR] });
  await bench.tick();
  return bench;
}

async function askByMenu(bench: Bench, request: Record<string, unknown>): Promise<unknown> {
  bench.write('requests/menu.json', { askedAt: bench.now, ...request });
  await bench.tick();
  assert.equal(existsSync(bench.dir.pathOf('requests/menu.json')), false);
  return bench.state().menuAnswers['menu'];
}

test('mod 와 화면이 쓸 것을 적는다 — 지금 계정의 이름 · 임계, 인계 기준, 쉬는 계정의 사용량', async () => {
  const bench = await open();
  await bench.engine.registry.change('uuid-max', { alias: '개인', thresholds: { fiveHour: 80 } });
  await bench.engine.registry.changeSettings({ handoffPercent: 60 });
  await bench.tick();
  const { current, handoffPercent, readings, check, trouble } = bench.state();
  assert.deepEqual(current, { uuid: 'uuid-max', name: '개인', thresholds: { fiveHour: 80, sevenDay: 95 } });
  assert.deepEqual([handoffPercent, check, trouble], [60, { kind: 'passed' }, undefined]);
  assert.deepEqual(readings['uuid-pro']?.usage, { fiveHour: { percent: 10 }, sevenDay: { percent: 20 } });
});

test('엔진이 다루는 설정 폴더를 적어, 다른 설정 폴더로 로그인한 탭은 자기 것이 아닌 줄 안다', async () => {
  const configDir = temporaryDir();
  for (const [mine, other] of [[undefined, configDir], [configDir, undefined]]) {
    const bench = await Bench.open(['max', 'pro'], { configDir: mine });
    bench.write('state.json', { ...bench.state(), format: 1, configDir: '/앞의-대표-창' });
    await bench.changeLeader();
    await bench.tick();
    const state = bench.state();
    assert.deepEqual([isManagedLogin(state, mine), isManagedLogin(state, other), isManagedLogin(state, '/앞의-대표-창')], [true, false, false]);
  }
});

test('바뀐 것이 없으면 상태 파일을 다시 쓰지 않는다', async () => {
  const bench = await open();
  const before = statSync(bench.dir.pathOf('state.json')).ino;
  await bench.tick();
  assert.equal(statSync(bench.dir.pathOf('state.json')).ino, before);
});

test('V32 사용자가 등록된 다른 계정으로 직접 로그인하면 알아채고, 그 전에 시작한 요청으로는 바꾸지 않는다', async () => {
  const bench = await open('max', 'pro', 'low');
  const startedAt = bench.now;
  bench.signIn('low');
  bench.tab('one').measure({ fiveHour: [99, bench.now + HOUR] }, startedAt);
  await bench.tick();
  const { current, lastSwap } = bench.state();
  assert.deepEqual([current?.uuid, lastSwap?.reason, lastSwap?.at], ['uuid-low', 'login', bench.now]);
  assert.deepEqual([bench.liveOwner, bench.swaps.length, bench.tab('one').hasRequest], ['low', 0, false]);
  await bench.pass(MINUTE);
  bench.tab('two').measure({ fiveHour: [99, bench.now + HOUR] });
  await bench.tick();
  assert.equal(bench.liveOwner, 'pro');
});

test('엔진이 처음 켜질 때 보는 계정은 로그인이 바뀐 것으로 치지 않는다', async () => {
  const bench = await open();
  assert.equal(bench.state().lastSwap, undefined);
});

test('지금 계정의 사용량은 세션이 적은 값 중 교체가 반영된 뒤의 가장 새 값이고, 서버에 묻지 않는다', async () => {
  const bench = await open();
  bench.tab('one').measure({ fiveHour: [40, bench.now + HOUR] });
  bench.now += 1_000;
  bench.tab('two').measure({ fiveHour: [41, bench.now + HOUR] });
  await bench.tick();
  assert.equal(bench.state().readings['uuid-max']?.usage?.fiveHour?.percent, 41);
  const beforeSwap = bench.now;
  assert.deepEqual(await askByMenu(bench, { reason: 'swap', to: 'uuid-pro' }), { kind: 'done' });
  bench.tab('one').measure({ fiveHour: [42, bench.now + HOUR] }, beforeSwap);
  await bench.tick();
  assert.equal(bench.state().readings['uuid-pro']?.usage?.fiveHour?.percent, 10);
  await bench.pass(MINUTE);
  bench.tab('one').measure({ fiveHour: [12, bench.now + HOUR] });
  await bench.tick();
  assert.deepEqual([bench.state().readings['uuid-pro']?.usage?.fiveHour?.percent, bench.server.count('usage', 'max')], [12, 0]);
});

test('V16 메뉴로 고른 계정은 임계를 넘었어도 바꾸고, 기록에 메뉴라고 남긴다', async () => {
  const bench = await open();
  bench.server.limits.set('pro', { fiveHour: [99, bench.now + HOUR] });
  await bench.pass(2 * MINUTE);
  assert.deepEqual(await askByMenu(bench, { reason: 'swap', to: 'uuid-pro' }), { kind: 'done' });
  assert.deepEqual([bench.liveOwner, bench.swaps[0]?.['reason']], ['pro', 'menu']);
});

const stopOf = (kind: string): Partial<EngineState> => ({ stop: { kind, reason: '`/login` 으로', at: 1 } as EngineState['stop'] });

const refusals: Record<string, [(bench: Bench) => Promise<unknown> | void, RegExp]> = {
  '보류한 계정': [bench => bench.engine.registry.change('uuid-pro', { isPaused: true }), /^보류한/],
  '재로그인이 필요한 계정': [bench => bench.engine.registry.change('uuid-pro', { needsLogin: true }), /다시 로그인/],
  '등록되지 않은 계정': [bench => bench.engine.registry.remove('uuid-pro'), /등록되지 않은/],
  '조회가 실패한 계정': [async bench => { bench.server.limits.set('pro', 503); await bench.pass(2 * MINUTE); }, /조회하지 못했습니다/],
  '형식 점검 실패': [bench => { writeFileSync(bench.binary.file, '잠금 이름 없음'); bench.binary.version = '9.9.10'; }, /\/login/],
  '«점검 전»(새 판의 실행 파일이 없음)': [bench => { bench.binary.version = '9.9.10'; rmSync(bench.binary.file); }, /\/login/],
  '되돌리기 실패로 멈춤': [bench => restart(bench, stopOf('notRestored')), /\/login/],
  '로그인이 섞여 멈춤': [bench => restart(bench, stopOf('mixed')), /\/login/],
};

async function restart(bench: Bench, change: Partial<EngineState>): Promise<void> {
  bench.write('state.json', { ...bench.state(), ...change });
  await bench.changeLeader();
}

for (const [name, [arrange, reason]] of Object.entries(refusals)) {
  test(`V16 지금 교체를 거부한다 — ${name}`, async () => {
    const bench = await open();
    await arrange(bench);
    const answer = (await askByMenu(bench, { reason: 'swap', to: 'uuid-pro' })) as { kind: string; reason: string };
    assert.equal(answer.kind, 'refused');
    assert.match(answer.reason, reason);
    assert.deepEqual([bench.liveOwner, bench.swaps.length], ['max', 0]);
  });
}

test('V16 연속 3번 실패로 멈췄으면 지금 교체는 되고, 자동 교체는 «다시 점검»까지 멈춘 채다', async () => {
  const bench = await open();
  await restart(bench, { ...stopOf('failures'), failures: 3 });
  assert.deepEqual(await askByMenu(bench, { reason: 'swap', to: 'uuid-pro' }), { kind: 'done' });
  assert.deepEqual([bench.liveOwner, bench.state().failures, bench.state().stop?.kind], ['pro', 0, 'failures']);
});

test('V22 형식 점검이 실패하면 자동 교체만 멈추고, 조회는 계속한다', async () => {
  const bench = await open();
  writeFileSync(bench.binary.file, '잠금 이름 없음');
  bench.binary.version = '9.9.10';
  bench.tab('one').measure({ fiveHour: [99, bench.now + HOUR] });
  await bench.tick();
  assert.deepEqual([bench.state().check.kind, bench.liveOwner], ['failed', 'max']);
  const asked = bench.server.count('usage', 'pro');
  await bench.pass(11 * MINUTE);
  assert.ok(bench.server.count('usage', 'pro') > asked);
  assert.equal(bench.liveOwner, 'max');
});

test('V22 새 판을 점검하지 못하면 교체를 미루고 60초마다 다시 점검하며, 통과하면 미룬 교체를 한다', async () => {
  const bench = await open();
  bench.binary.version = '9.9.10';
  const text = 'x.oauth_refresh.lock x.storage-write.lock';
  rmSync(bench.binary.file);
  bench.tab('one').measure({ fiveHour: [99, bench.now + HOUR] });
  await bench.tick();
  assert.deepEqual([bench.state().check.kind, bench.liveOwner], ['unavailable', 'max']);
  writeFileSync(bench.binary.file, text);
  await bench.pass(2 * MINUTE);
  assert.deepEqual([bench.state().check.kind, bench.liveOwner], ['passed', 'pro']);
  assert.deepEqual(bench.state().passedVersions, ['9.9.9', '9.9.10']);
});

test('V22 세션이 보고한 판도 점검한다 — 조회 주기보다 오래된 보고는 보지 않는다', async () => {
  const bench = await open();
  bench.write('sessions/old.json', { at: bench.now - 11 * MINUTE, version: '1.0.0', rateLimits: [] });
  await bench.tick();
  assert.equal(bench.state().check.kind, 'passed');
  bench.write('sessions/new.json', { at: bench.now, version: '1.0.0', rateLimits: [] });
  await bench.tick();
  assert.equal(bench.state().check.kind, 'unavailable');
});

async function openWithExtension(version: string, text?: string): Promise<{ bench: Bench; fileOf: (version: string) => string }> {
  const root = temporaryDir();
  const binaryOf = (one: string): ClaudeBinary => extensionBinary(path.join(root, `anthropic.claude-code-${one}-darwin-arm64`), one);
  const bench = await Bench.open(['max', 'pro'], { extensionBinary: () => binaryOf(version) });
  bench.server.limits.set('max', { fiveHour: [99, bench.now + 4 * HOUR] }).set('pro', { fiveHour: [10] });
  await bench.tick();
  mkdirSync(path.dirname(binaryOf(version).file), { recursive: true });
  if (text !== undefined) writeFileSync(binaryOf(version).file, text);
  return { bench, fileOf: one => binaryOf(one).file };
}

function reportOf(bench: Bench, version: string): void {
  const rateLimits = [{ kind: 'five_hour', percentUsed: 99, resetsAt: new Date(bench.now + 4 * HOUR).toISOString() }];
  bench.write(`sessions/${version}.json`, { at: bench.now, version, stepStartedAt: bench.now, rateLimits });
  bench.write(`requests/${version}.json`, { reason: 'threshold', stepStartedAt: bench.now, rateLimits });
}

const GOOD_BINARY = 'x.oauth_refresh.lock x.storage-write.lock';

test('V22 점검에 실패한 판은 그 탭이 오래 쉬거나 VS Code 를 다시 켜도 풀리지 않고, 실제로 통과해야 교체를 이어 간다', async () => {
  const { bench, fileOf } = await openWithExtension('9.9.10', '잠금 이름 없음');
  reportOf(bench, '9.9.10');
  await bench.tick();
  const now = (): unknown[] => [bench.state().check.kind, bench.liveOwner, bench.swaps.length];
  assert.deepEqual(now(), ['failed', 'max', 0]);
  await bench.pass(30 * MINUTE);
  assert.deepEqual(now(), ['failed', 'max', 0]);
  bench.now += HOUR;
  await bench.changeLeader();
  await bench.tick();
  assert.deepEqual(now(), ['failed', 'max', 0]);
  const answer = (await askByMenu(bench, { reason: 'recheck' })) as { kind: string; reason: string };
  assert.match(answer.reason, /9\.9\.10/);
  assert.deepEqual(now(), ['failed', 'max', 0]);
  writeFileSync(fileOf('9.9.10'), GOOD_BINARY);
  await bench.pass(11 * MINUTE);
  assert.deepEqual([...now(), bench.state().failedVersions], ['passed', 'pro', 1, []]);
});

test('V22 다른 창의 판이 점검에 실패했으면, 이 창의 판이 멀쩡해도 «다시 점검»을 누를 때까지 멈춘다 — 실행 파일이 지워져도 같다', async () => {
  for (const isRemoved of [false, true]) {
    const { bench, fileOf } = await openWithExtension('9.9.11', GOOD_BINARY);
    mkdirSync(path.dirname(fileOf('9.9.10')), { recursive: true });
    writeFileSync(fileOf('9.9.10'), '잠금 이름 없음');
    reportOf(bench, '9.9.10');
    await bench.tick();
    assert.equal(bench.state().check.kind, 'failed');
    if (isRemoved) rmSync(fileOf('9.9.10'));
    await bench.pass(30 * MINUTE);
    assert.deepEqual([bench.state().check.kind, bench.swaps.length], [isRemoved ? 'unavailable' : 'failed', 0]);
    assert.deepEqual(await askByMenu(bench, { reason: 'recheck' }), { kind: 'done' });
    assert.deepEqual([bench.state().failedVersions, bench.swaps.length], [[], 1]);
  }
});

test('V22 실패한 판이 여럿이면 모두 기억해, «다시 점검»이 앞의 판을 잊어도 이 창의 판은 계속 멈춘다', async () => {
  const { bench, fileOf } = await openWithExtension('9.9.11', '잠금 이름 없음');
  mkdirSync(path.dirname(fileOf('9.9.10')), { recursive: true });
  writeFileSync(fileOf('9.9.10'), '잠금 이름 없음');
  reportOf(bench, '9.9.10');
  await bench.tick();
  rmSync(fileOf('9.9.10'));
  reportOf(bench, '9.9.11');
  await bench.pass(30 * MINUTE);
  assert.deepEqual(bench.state().failedVersions, ['9.9.10', '9.9.11']);
  assert.equal(((await askByMenu(bench, { reason: 'recheck' })) as { kind: string }).kind, 'refused');
  assert.deepEqual([bench.state().failedVersions, bench.swaps.length], [['9.9.11'], 0]);
});

test('V22 로그인 항목이 없는 동안에만 보고한 판도 실행 파일을 보고 기억해, 다시 로그인한 뒤에도 멈춘다', async () => {
  const { bench } = await openWithExtension('9.9.10', '잠금 이름 없음');
  const login = bench.security.items.get(bench.liveKey) ?? '';
  bench.security.items.delete(bench.liveKey);
  reportOf(bench, '9.9.10');
  await bench.tick();
  bench.security.items.set(bench.liveKey, login);
  await bench.pass(30 * MINUTE);
  assert.deepEqual([bench.state().check.kind, bench.state().failedVersions, bench.swaps.length], ['failed', ['9.9.10'], 0]);
});

test('V22 다른 창만 새 판으로 올라갔어도 옆 확장 폴더의 실행 파일로 점검해 교체를 이어 간다', async () => {
  const root = temporaryDir();
  const folderOf = (version: string): string => path.join(root, `anthropic.claude-code-${version}-darwin-arm64`);
  const ours = extensionBinary(folderOf('1.0.0'), '1.0.0');
  const bench = await Bench.open(['max', 'pro'], { extensionBinary: () => ours });
  bench.server.limits.set('max', { fiveHour: [99, bench.now + HOUR] }).set('pro', { fiveHour: [10] });
  const { file } = extensionBinary(folderOf('1.0.1'), '1.0.1');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'x.oauth_refresh.lock x.storage-write.lock');
  bench.write('sessions/new.json', { at: bench.now, version: '1.0.1', rateLimits: [] });
  await bench.tick();
  bench.tab('one').measure({ fiveHour: [99, bench.now + HOUR] });
  await bench.tick();
  assert.deepEqual([bench.state().check.kind, bench.liveOwner], ['passed', 'pro']);
});

test('메뉴의 «지금 새로고침»은 60초 안의 값이 있어도 쉬는 계정을 다시 조회한다', async () => {
  const bench = await open();
  const asked = bench.server.count('usage', 'pro');
  assert.deepEqual(await askByMenu(bench, { reason: 'refresh' }), { kind: 'done' });
  assert.equal(bench.server.count('usage', 'pro'), asked + 1);
});

test('대표 자리를 잃었다 되찾은 창은 형식 점검을 다시 해 «점검 전»에 갇히지 않는다', async () => {
  const bench = await open();
  const other = bench.newEngine();
  await bench.engine.resign();
  await other.lead();
  await other.tick();
  await other.resign();
  await bench.engine.lead();
  await bench.tick();
  assert.equal(bench.state().check.kind, 'passed');
});

test('지금 계정의 값은 가장 새 측정이다 — 뒤에 남은 옛 측정으로 되돌리지 않는다', async () => {
  const bench = await open();
  const percentNow = (): unknown => bench.state().readings['uuid-max']?.usage?.fiveHour?.percent;
  const old = { at: bench.now, version: '9.9.9', stepStartedAt: bench.now, rateLimits: [{ kind: 'five_hour', percentUsed: 30 }] };
  bench.now += MINUTE;
  bench.tab('one').measure({ fiveHour: [40] });
  await bench.tick();
  assert.equal(percentNow(), 40);
  await bench.dir.removeFile('sessions/one.json');
  bench.write('sessions/old.json', old);
  await bench.tick();
  assert.equal(percentNow(), 40);
});

test('대표 창이 아니면 아무것도 하지 않는다', async () => {
  const bench = await open();
  const other = bench.newEngine();
  assert.equal(await other.lead(), false);
  const calls = bench.server.calls.length;
  bench.tab('one').measure({ fiveHour: [99, bench.now + HOUR] });
  await other.tick();
  assert.deepEqual([bench.server.calls.length, bench.liveOwner], [calls, 'max']);
});

test('대표를 내놓았다가 되찾은 창은 그 사이 다른 창이 적은 상태를 이어받는다', async () => {
  const bench = await open();
  const other = bench.newEngine();
  await bench.engine.resign();
  await other.lead();
  bench.write('requests/menu.json', { reason: 'swap', to: 'uuid-pro', askedAt: bench.now });
  await other.tick();
  await other.resign();
  await bench.engine.lead();
  await bench.tick();
  const { lastSwap, menuAnswers } = bench.state();
  assert.deepEqual([bench.liveOwner, lastSwap?.reason, menuAnswers['menu']], ['pro', 'menu', { kind: 'done' }]);
});

test('도중에 대표 창이 넘어가면 앞 창은 교체하지 않고 상태도 덮지 않는다', async () => {
  const bench = await open();
  bench.tab('one').measure({ fiveHour: [99, bench.now + HOUR] });
  const answer = bench.server.api.fetch;
  Object.assign(bench.server.api, {
    fetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith('/profile')) writeFileSync(bench.dir.pathOf('leader.lock', 'window'), '다른 창');
      return answer(url, init);
    },
  });
  const before = JSON.stringify(bench.state());
  await bench.tick();
  assert.deepEqual([bench.liveOwner, JSON.stringify(bench.state())], ['max', before]);
});

test('계정 목록이 깨졌으면 까닭을 상태에 적고, 고쳐지면 지운다', async () => {
  const bench = await open();
  const file = bench.dir.pathOf('accounts.json');
  const good = await bench.dir.readJson('accounts.json');
  writeFileSync(file, '{"accounts":3}');
  await bench.tick();
  assert.match(bench.state().trouble ?? '', /계정 목록/);
  bench.write('accounts.json', good);
  await bench.tick();
  assert.equal(bench.state().trouble, undefined);
});

test('켜 두면 요청 파일이 생기는 대로 처리하고, 끄면 대표 창을 내놓는다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('pro', free);
  const problems: string[] = [];
  const stop = await bench.engine.start(reason => problems.push(reason));
  await sleep(200);
  bench.now += 1_000;
  bench.tab('one').measure({ fiveHour: [99, bench.now + HOUR] });
  for (let tries = 0; tries < 100 && bench.liveOwner !== 'pro'; tries += 1) await sleep(20);
  await stop();
  assert.deepEqual([bench.liveOwner, problems, existsSync(bench.dir.pathOf('leader.lock'))], ['pro', [], false]);
});

test('지운 계정의 사용량은 상태에서도 지운다', async () => {
  const bench = await open('max', 'pro', 'low');
  await bench.engine.registry.recordLogin(fakeAccount('low'), 'pro');
  await bench.engine.registry.remove('uuid-low');
  await bench.tick();
  assert.deepEqual(Object.keys(bench.state().readings), ['uuid-pro']);
});

async function answered(bench: Bench, asking: Promise<unknown>): Promise<unknown> {
  let isDone = false;
  const answer = asking.finally(() => (isDone = true));
  while (!isDone) await bench.tick(0);
  return answer;
}

test('대표가 아닌 창에서 보낸 메뉴 요청도 대표 창이 처리하고, 보낸 창이 답을 받는다', async () => {
  const bench = await open();
  const other = bench.newEngine();
  assert.deepEqual(await answered(bench, other.ask({ reason: 'swap', to: 'uuid-pro' })), { kind: 'done' });
  assert.equal(bench.liveOwner, 'pro');
  const { state, book } = await other.look();
  assert.deepEqual([state.current?.uuid, book.accounts.length], ['uuid-pro', 2]);
});

test('답할 대표 창이 없으면 까닭을 알리고, 요청을 거두어 나중에 바뀌지 않게 한다', async () => {
  const bench = await Bench.open(['max', 'pro'], { menuWaitMs: 300 });
  const answer = await bench.engine.ask({ reason: 'swap', to: 'uuid-pro' });
  assert.equal(answer.kind === 'refused' && answer.reason.includes('답이 없습니다'), true);
  await bench.tick();
  assert.deepEqual([bench.liveOwner, await bench.dir.jsonNamesIn('requests')], ['max', []]);
});

test('VS Code 가 꺼져 남은 지 1분이 넘은 메뉴 요청은 하지 않고 버린다', async () => {
  const bench = await open();
  bench.write('requests/menu.json', { reason: 'swap', to: 'uuid-pro', askedAt: bench.now - MINUTE });
  await bench.tick();
  assert.deepEqual([bench.liveOwner, existsSync(bench.dir.pathOf('requests/menu.json'))], ['max', false]);
});

test('V22 로그아웃 상태에서 실패한 점검은, 같은 계정으로 다시 로그인하면 10분 안에 저절로 풀린다', async () => {
  const bench = await open();
  const item = bench.security.items.get(bench.liveKey) ?? '';
  bench.security.items.delete(bench.liveKey);
  await bench.changeLeader();
  await bench.tick();
  assert.equal(bench.state().check.kind, 'failed');
  bench.security.items.set(bench.liveKey, item);
  await bench.pass(9 * MINUTE);
  assert.equal(bench.state().check.kind, 'failed');
  await bench.pass(2 * MINUTE);
  assert.equal(bench.state().check.kind, 'passed');
});

test('V22 «다시 점검»은 곧바로 점검한 결과로 답한다', async () => {
  const bench = await open();
  writeFileSync(bench.binary.file, '잠금 이름 없음');
  bench.binary.version = '9.9.10';
  await bench.tick();
  assert.equal(bench.state().check.kind, 'failed');
  writeFileSync(bench.binary.file, 'x.oauth_refresh.lock x.storage-write.lock');
  assert.deepEqual(await askByMenu(bench, { reason: 'recheck' }), { kind: 'done' });
  assert.equal(bench.state().check.kind, 'passed');
  bench.security.items.delete(bench.liveKey);
  assert.deepEqual(await askByMenu(bench, { reason: 'recheck' }), { kind: 'refused', reason: '키체인에 로그인 항목이 없습니다' });
});

test('V16 계정을 지우면 보관본과 목록에서만 없어지고, 서버에는 아무것도 보내지 않는다', async () => {
  const bench = await open();
  const calls = bench.server.calls.length;
  await bench.engine.forget('uuid-pro');
  const kept = [...bench.security.items.keys()].some(key => key.includes('uuid-pro'));
  const { book } = await bench.engine.look();
  assert.deepEqual([kept, book.accounts.map(({ uuid }) => uuid), bench.server.calls.length], [false, ['uuid-max'], calls]);
  assert.equal(bench.liveOwner, 'max');
});

test('V17 알릴 일은 새로 생겼을 때 한 번만 내고, 풀렸다가 다시 생기면 다시 낸다', async () => {
  const told: string[] = [];
  let now: string[] = [];
  const announcer = { keysOf: () => now, announce: (_: unknown, keys: readonly string[]) => void told.push(...keys) };
  const bench = await Bench.open(['max', 'pro'], { announcer });
  const rounds: [string[], string[]][] = [
    [['a'], ['a']], [['a'], []], [['a', 'b'], ['b']], [['b'], []], [['a', 'b'], ['a']],
  ];
  for (const [keys, expected] of rounds) {
    now = keys;
    told.length = 0;
    await bench.tick();
    assert.deepEqual(told, expected);
  }
});

test('V17 창이 둘이어도, 대표 창이 바뀌어도 같은 일은 한 번만 알린다', async () => {
  const told: string[] = [];
  const announcer = { keysOf: () => ['a'], announce: (_: unknown, keys: readonly string[]) => void told.push(...keys) };
  const bench = await Bench.open(['max', 'pro'], { announcer });
  const other = bench.newEngine();
  await bench.tick();
  await other.tick();
  await bench.changeLeader();
  await bench.tick();
  assert.deepEqual(told, ['a']);
});

test('V17 알림을 적지 못한 채 대표 자리를 잃었으면 그 창은 알리지 않는다', async () => {
  const told: string[] = [];
  let bench: Bench | undefined;
  const keysOf = (): string[] => {
    if (bench !== undefined) writeFileSync(bench.dir.pathOf('leader.lock', 'window'), '다른 창');
    return ['a'];
  };
  bench = await Bench.open(['max'], { announcer: { keysOf, announce: (_, keys) => void told.push(...keys) } });
  await bench.tick();
  assert.deepEqual(told, []);
});
