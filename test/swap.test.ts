import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { atomicReplacer, type FileReplacer } from '../src/claude/config';
import type { SecurityRunner } from '../src/claude/keychain';
import { Bench, type BenchOptions, HOUR, MINUTE } from '../support/bench';
import { FakeSecurity } from '../support/fakeSecurity';
import { fakeAccount, fakeLogin } from '../support/logins';

async function setUp(options: BenchOptions = {}): Promise<Bench> {
  const bench = await Bench.open(['max', 'pro'], options);
  bench.server.limits.set('max', { fiveHour: [97, bench.now + HOUR] }).set('pro', { fiveHour: [10] });
  await bench.tick();
  return bench;
}

async function request(bench: Bench, afterMs = MINUTE): Promise<void> {
  bench.now += afterMs;
  bench.tab('one').measure({ fiveHour: [97, bench.now + HOUR] });
  await bench.tick();
}

const snapshot = (bench: Bench): string[] => [bench.security.items.get(bench.liveKey) ?? '', readFileSync(bench.places.configFile, 'utf8')];
const lockNames = (bench: Bench): string[] => [
  ...readdirSync(bench.places.configHome),
  ...readdirSync(path.dirname(bench.places.configFile)),
  ...readdirSync(bench.dir.root),
].filter(name => name.endsWith('.lock') && name !== 'leader.lock');

function assertNoTokens(bench: Bench): void {
  const files = readdirSync(bench.dir.root).filter(name => /\.jsonl?$/.test(name));
  assert.ok(['accounts.json', 'state.json'].every(name => files.includes(name)));
  for (const name of files) assert.equal(/FAKE|accessToken|refreshToken/.test(readFileSync(bench.dir.pathOf(name), 'utf8')), false, name);
}

const isLiveWrite = (args: readonly string[], input = ''): boolean =>
  `${args.join(' ')} ${input}`.includes('add-generic-password') && !`${args.join(' ')} ${input}`.includes('cc-relay');

test('교체하면 계정 몫과 oauthAccount 만 바뀌고, 내보낸 계정의 최신 로그인을 보관하며, 잠금이 남지 않는다', async () => {
  const bench = await setUp();
  bench.setLiveLogin('max', 'FAKE-ACCESS-max-renewed');
  const before = JSON.parse(snapshot(bench)[1] ?? '') as Record<string, unknown>;
  await request(bench);
  assert.deepEqual(JSON.parse(snapshot(bench)[0] ?? ''), { mcpOAuth: { server: 'FAKE-MCP' }, claudeAiOauth: fakeLogin('pro') });
  assert.deepEqual(JSON.parse(snapshot(bench)[1] ?? ''), { ...before, oauthAccount: fakeAccount('pro') });
  assert.equal(statSync(bench.places.configFile).mode & 0o777, 0o600);
  const kept = JSON.parse(bench.security.items.get(FakeSecurity.key('cc-relay', 'uuid-max')) ?? 'null') as unknown;
  assert.deepEqual(kept, { claudeAiOauth: { ...fakeLogin('max'), accessToken: 'FAKE-ACCESS-max-renewed' } });
  assert.deepEqual(lockNames(bench), []);
});

test('교체 기록에는 시각 · 두 계정 · 이유 · % 만 있고, 상태 폴더 어디에도 토큰이 없다', async () => {
  const bench = await setUp();
  await request(bench);
  assert.deepEqual(bench.swaps, [{
    at: bench.now, from: { uuid: 'uuid-max', name: 'max' }, to: { uuid: 'uuid-pro', name: 'pro' }, reason: 'threshold', percent: 97,
  }]);
  assert.ok(existsSync(bench.dir.pathOf('swap-log.jsonl')));
  assertNoTokens(bench);
});

test('«재로그인 필요»이던 계정으로 직접 로그인했다가 다른 계정으로 바꾸면, 최신 로그인을 보관했으므로 다시 후보가 된다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  await bench.engine.registry.change('uuid-max', { needsLogin: true });
  await bench.tick();
  bench.tab('one').measure({ fiveHour: [99, bench.now + HOUR] });
  await bench.tick();
  const { accounts } = await bench.engine.registry.read();
  assert.deepEqual([bench.liveOwner, accounts.map(({ uuid, needsLogin }) => [uuid, needsLogin])], ['pro', [['uuid-max', false], ['uuid-pro', false]]]);
});

test('갔다 오면 로그인과 설정 파일이 글자까지 원래와 같다', async () => {
  const bench = await setUp();
  const before = snapshot(bench);
  await request(bench);
  bench.server.limits.set('max', { fiveHour: [1] });
  await bench.pass(2 * MINUTE);
  bench.tab('two').measure({ fiveHour: [99, bench.now + HOUR] });
  await bench.tick();
  assert.deepEqual([bench.swaps.length, snapshot(bench)], [2, before]);
});

const failOnce = (fail: (file: string, text: string, mode: number) => Promise<void>): FileReplacer => {
  let hasFailed = false;
  return {
    async replace(file, text, mode) {
      if (hasFailed) return atomicReplacer.replace(file, text, mode);
      hasFailed = true;
      return fail(file, text, mode);
    },
  };
};

const failures: Record<string, () => BenchOptions> = {
  '키체인에 쓰지 못함': () => {
    let hasFailed = false;
    return {
      run: security => async (args, input) => {
        if (hasFailed || !isLiveWrite(args, input)) return security.run(args, input);
        hasFailed = true;
        return { code: 51, stdout: '' };
      },
    };
  },
  '키체인에 쓴 값이 확인되지 않음': () => {
    let isNextReadBad = false;
    let hasFailed = false;
    return {
      run: security => async (args, input) => {
        if (!hasFailed && isLiveWrite(args, input)) {
          hasFailed = true;
          isNextReadBad = true;
          return security.run(args, input);
        }
        if (!isNextReadBad || args[0] !== 'find-generic-password') return security.run(args, input);
        isNextReadBad = false;
        return { code: 0, stdout: '{"FAKE":1}\n' };
      },
    };
  },
  '설정 파일에 쓰기 전에 실패': () => ({ replacer: failOnce(async () => Promise.reject(new Error('FAKE'))) }),
  '설정 파일에 쓴 뒤에 실패': () => ({
    replacer: failOnce(async (file, text, mode) => {
      await atomicReplacer.replace(file, text, mode);
      throw new Error('FAKE');
    }),
  }),
  '마지막 확인에서 다름': () => {
    let security: FakeSecurity | undefined;
    return {
      run: fake => {
        security = fake;
        return fake.run;
      },
      replacer: failOnce(async (file, text, mode) => {
        await atomicReplacer.replace(file, text, mode);
        for (const key of security?.items.keys() ?? []) if (key.startsWith('Claude Code')) security?.items.set(key, '{"FAKE":1}');
      }),
    };
  },
};

for (const [name, options] of Object.entries(failures)) {
  test(`V24 ${name} — 원래 계정 그대로이고, 한 번 실패로 세며, 다음 요청에서 성공하면 0 으로 돌아간다`, async () => {
    const bench = await setUp(options());
    const before = snapshot(bench);
    await request(bench);
    assert.deepEqual(snapshot(bench), before);
    assert.deepEqual([bench.state().failures, bench.state().stop, bench.swaps.length, lockNames(bench)], [1, undefined, 0, []]);
    assert.equal(bench.tab('one').hasRequest, false);
    await request(bench);
    assert.deepEqual([bench.liveOwner, bench.state().failures], ['pro', 0]);
  });
}

const alwaysFailing: BenchOptions = { replacer: { replace: async () => Promise.reject(new Error('FAKE')) } };

test('V24 연속 3번 실패하면 자동 교체를 멈추고, «다시 점검»으로 재개한다', async () => {
  const bench = await setUp(alwaysFailing);
  const before = snapshot(bench);
  await request(bench);
  await request(bench);
  assert.equal(bench.state().stop, undefined);
  await request(bench);
  assert.deepEqual([bench.state().stop?.kind, snapshot(bench)], ['failures', before]);
  assertNoTokens(bench);
  const calls = bench.server.calls.length;
  await request(bench);
  assert.equal(bench.server.calls.length, calls);
  bench.write('requests/menu.json', { reason: 'recheck', askedAt: bench.now });
  await bench.tick();
  assert.deepEqual([bench.state().stop, bench.state().failures], [undefined, 1]);
});

test('멈춘 직후에 «다시 점검»을 눌러도 60초를 기다리지 않고 곧바로 다시 한다', async () => {
  const bench = await setUp(alwaysFailing);
  for (let times = 0; times < 3; times += 1) await request(bench);
  assert.equal(bench.state().stop?.kind, 'failures');
  bench.tab('one').hitLimit();
  bench.write('requests/menu.json', { reason: 'recheck', askedAt: bench.now });
  await bench.tick();
  assert.deepEqual([bench.state().stop, bench.state().failures], [undefined, 1]);
});

test('교체가 실패한 뒤 60초 안에 온 요청으로는 다시 시도하지 않는다', async () => {
  const bench = await setUp(alwaysFailing);
  await request(bench);
  await bench.tick();
  await request(bench, 20_000);
  assert.equal(bench.state().failures, 1);
  bench.tab('two').hitLimit();
  await bench.tick();
  bench.tab('three').hitLimit();
  await bench.tick();
  assert.deepEqual([bench.state().failures, bench.state().shortage, Object.keys(bench.state().waits)], [1, undefined, ['three', 'two']]);
  await bench.pass(30_000, 5_000);
  assert.equal(bench.state().failures, 2);
});

test('V24 되돌리기까지 실패하면 한 번으로 곧바로 멈추고 /login 을 안내한다', async () => {
  let writes = 0;
  const run = (security: FakeSecurity): SecurityRunner => async (args, input) => {
    if (!isLiveWrite(args, input)) return security.run(args, input);
    writes += 1;
    return writes === 1 ? security.run(args, input) : { code: 51, stdout: '' };
  };
  const bench = await setUp({ ...alwaysFailing, run });
  await request(bench);
  assert.equal(bench.state().stop?.kind, 'notRestored');
  assert.match(bench.state().stop?.reason ?? '', /\/login/);
  assert.equal(bench.swaps.length, 0);
  assertNoTokens(bench);
});

test('V24 키체인과 설정 파일의 계정이 서로 다르면 아무것도 쓰지 않고 곧바로 멈춘다', async () => {
  const bench = await setUp();
  bench.setLiveLogin('low');
  const before = [...bench.security.items];
  await request(bench);
  await bench.pass(3 * MINUTE);
  assert.deepEqual([bench.state().stop?.kind, [...bench.security.items]], ['mixed', before]);
  assert.match(bench.state().stop?.reason ?? '', /\/login/);
});

test('V24 키체인에 든 것이 마침 바꿀 계정이어도(교체 도중 꺼짐) 섞인 것으로 보고 곧바로 멈춘다', async () => {
  const bench = await setUp();
  bench.setLiveLogin('pro');
  const before = [...bench.security.items];
  await request(bench);
  await bench.pass(3 * MINUTE);
  assert.deepEqual([bench.state().stop?.kind, bench.swaps.length, [...bench.security.items]], ['mixed', 0, before]);
});

test('섞인 로그인의 토큰을 쉬는 계정의 것으로 보고 갱신하지 않는다', async () => {
  const bench = await setUp();
  bench.setLiveLogin('pro');
  bench.server.expired.add('FAKE-ACCESS-pro');
  await bench.pass(30 * MINUTE);
  assert.equal(bench.server.count('refresh'), 0);
});

test('로그인이 섞인 채 Claude Code 가 먼저 갱신했어도, 이미 쓴 토큰을 쉬는 계정의 것으로 보고 보내지 않는다', async () => {
  const bench = await setUp();
  const renewed = { ...fakeLogin('pro'), accessToken: 'FAKE-ACCESS-newer', refreshToken: 'FAKE-REFRESH-newer', accountUuid: 'uuid-pro' };
  bench.security.items.set(bench.liveKey, JSON.stringify({ claudeAiOauth: renewed }));
  bench.server.expired.add('FAKE-ACCESS-pro');
  await bench.pass(30 * MINUTE);
  assert.equal(bench.server.count('refresh'), 0);
  assert.match(bench.state().readings['uuid-pro']?.failure?.reason ?? '', /섞였을 수 있어/);
});

test('지금 쓰는 계정으로 바꾸라는 요청은 거절하고, 오래된 보관본으로 지금 로그인을 덮지 않는다', async () => {
  const bench = await setUp();
  bench.keep('max');
  bench.setLiveLogin('max', 'FAKE-ACCESS-max-renewed');
  const before = snapshot(bench);
  bench.write('requests/menu.json', { reason: 'swap', to: 'uuid-max', askedAt: bench.now });
  await bench.tick();
  assert.deepEqual([snapshot(bench), bench.swaps.length, bench.state().failures], [before, 0, 0]);
  assert.match(JSON.stringify(bench.state().menuAnswers['menu']), /이미 그 계정입니다/);
});

test('내보낼 계정의 최신 로그인을 보관하지 못하면 바꾸지 않고, 실패로 센다', async () => {
  let isRefusing = false;
  const run = (security: FakeSecurity): SecurityRunner => async (args, input = '') =>
    isRefusing && input.includes('-a "uuid-max" -s "cc-relay"') ? { code: 51, stdout: '' } : security.run(args, input);
  const bench = await setUp({ run });
  isRefusing = true;
  const before = snapshot(bench);
  await request(bench);
  assert.deepEqual([snapshot(bench), bench.swaps.length, bench.state().failures, lockNames(bench)], [before, 0, 1, []]);
});

test('고른 뒤 잠금을 잡기 전에 보류하거나 재로그인이 필요해진 계정으로는 바꾸지 않는다', async () => {
  for (const change of [{ isPaused: true }, { needsLogin: true }]) {
    const bench = await setUp();
    const { fetch } = bench.server.api;
    Object.assign(bench.server.api, {
      fetch: async (...args: Parameters<typeof fetch>) => {
        if (String(args[0]).endsWith('/profile')) await bench.engine.registry.change('uuid-pro', change);
        return fetch(...args);
      },
    });
    await request(bench);
    assert.deepEqual([bench.liveOwner, bench.swaps.length, bench.server.count('profile')], ['max', 0, 1]);
  }
});

test('Claude Code 의 잠금이 잡혀 있으면 기다리다 포기하고, 실패로 센다', async () => {
  const bench = await setUp();
  const before = snapshot(bench);
  for (const [index, { dir }] of bench.places.locksInOrder.slice(0, 2).entries()) {
    mkdirSync(dir);
    await request(bench);
    assert.deepEqual([bench.state().failures, snapshot(bench)], [index + 1, before]);
    assert.deepEqual(lockNames(bench), [path.basename(dir)]);
    await import('node:fs/promises').then(fs => fs.rmdir(dir));
  }
});

test('다른 창이 후보나 지금 계정의 로그인을 갱신 중이면 바꾸지 않는다', async () => {
  for (const owner of ['max', 'pro']) {
    const bench = await setUp();
    mkdirSync(bench.dir.pathOf(`refresh-uuid-${owner}.lock`));
    await request(bench);
    assert.deepEqual([bench.liveOwner, bench.state().failures], ['max', 1]);
  }
});

function renewingWhileLocked(times: number): BenchOptions & { readonly bench: { current?: Bench } } {
  const holder: { current?: Bench } = {};
  let left = times;
  let reads = 0;
  return {
    bench: holder,
    run: security => async (args, input) => {
      const isLiveRead = args[0] === 'find-generic-password' && args.includes('Claude Code-credentials');
      if (isLiveRead && holder.current !== undefined) {
        reads += 1;
        if (reads % 2 === 0 && left > 0) {
          left -= 1;
          holder.current.setLiveLogin('max', `FAKE-ACCESS-max-${'abc'[left]}`);
        }
      }
      return security.run(args, input);
    },
  };
}

test('바꾸는 사이 Claude Code 가 토큰을 갱신하면 처음부터 한 번 더 한다', async () => {
  const options = renewingWhileLocked(1);
  const bench = await setUp(options);
  options.bench.current = bench;
  await request(bench);
  assert.deepEqual([bench.liveOwner, bench.server.count('profile')], ['pro', 2]);
  const kept = bench.security.items.get(FakeSecurity.key('cc-relay', 'uuid-max')) ?? '';
  assert.ok(kept.includes('FAKE-ACCESS-max-a'));
});

test('두 번째도 바뀌면 그 요청을 버리고 실패로 센다', async () => {
  const options = renewingWhileLocked(2);
  const bench = await setUp(options);
  options.bench.current = bench;
  await request(bench);
  assert.deepEqual([bench.liveOwner, bench.state().failures, bench.tab('one').hasRequest], ['max', 1, false]);
});

test('지금 계정이 등록돼 있지 않으면 바꾸지 않고 멈춰 등록을 안내하며, 등록하면 저절로 풀린다', async () => {
  const bench = await setUp();
  await bench.engine.registry.remove('uuid-max');
  await request(bench);
  assert.deepEqual([bench.liveOwner, bench.state().stop?.kind, bench.state().failures], ['max', 'unregistered', 0]);
  assert.match(bench.state().stop?.reason ?? '', /계정 추가/);
  await bench.engine.registry.recordLogin(fakeAccount('max'), 'max');
  await bench.tick();
  assert.deepEqual([bench.state().stop, bench.liveOwner], [undefined, 'pro']);
});

test('지금 계정을 서버에서 확인하지 못하면 바꾸지 않고, 실패로 세지 않으며, 60초 뒤 다시 한다', async () => {
  const bench = await setUp();
  bench.server.expired.add('FAKE-ACCESS-max');
  await request(bench);
  assert.deepEqual([bench.liveOwner, bench.state().failures, bench.tab('one').hasRequest], ['max', 0, true]);
  bench.server.expired.clear();
  await bench.pass(50_000, 5_000);
  assert.equal(bench.liveOwner, 'max');
  await bench.pass(15_000, 5_000);
  assert.equal(bench.liveOwner, 'pro');
});

test('V23 지금 로그인이 커서 표준입력에 안 들어갈 때만 인자로 쓰고, 보관 항목은 늘 표준입력으로 쓴다', async () => {
  const bench = await setUp();
  const live = JSON.parse(bench.security.items.get(bench.liveKey) ?? '{}') as Record<string, unknown>;
  bench.security.items.set(bench.liveKey, JSON.stringify({ ...live, mcpOAuth: { server: 'M'.repeat(7_000) } }));
  bench.security.calls.length = 0;
  await request(bench);
  const withValue = bench.security.calls.filter(({ args }) => args.includes('-X'));
  assert.deepEqual(withValue.map(({ args }) => args[args.indexOf('-s') + 1]), ['Claude Code-credentials']);
  assert.equal(bench.security.calls.filter(({ input }) => input.includes('"cc-relay"')).length, 1);
  assert.equal(bench.liveOwner, 'pro');
});
