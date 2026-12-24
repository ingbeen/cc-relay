import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmdirSync, statSync, utimesSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { LockTimeout, type LockTiming, withLocks } from '../src/claude/locks';
import type { LockPlace } from '../src/claude/paths';
import { temporaryDir } from '../support/logins';

const QUICK: LockTiming = { waitMs: 150, touchMs: 1_000, retryMs: 5 };

function fourLocks(staleMs = 60_000): LockPlace[] {
  const dir = temporaryDir();
  return ['a', 'b', 'c', 'd'].map(name => ({ dir: path.join(dir, `${name}.lock`), staleMs }));
}

const held = (locks: readonly LockPlace[]): boolean[] => locks.map(({ dir }) => existsSync(dir));

function age(dir: string, ms: number): void {
  const at = new Date(Date.now() - ms);
  utimesSync(dir, at, at);
}

test('몸통이 도는 동안 모두 쥐고, 끝나면 모두 놓는다', async () => {
  const locks = fourLocks();
  const during = await withLocks(locks, async () => held(locks), QUICK);
  assert.deepEqual(during, [true, true, true, true]);
  assert.deepEqual(held(locks), [false, false, false, false]);
});

test('몸통이 실패해도 모두 놓고 그 오류를 그대로 낸다', async () => {
  const locks = fourLocks();
  await assert.rejects(withLocks(locks, async () => Promise.reject(new Error('몸통 실패')), QUICK), /몸통 실패/);
  assert.deepEqual(held(locks), [false, false, false, false]);
});

for (const [index, name] of ['첫째', '둘째', '셋째', '넷째'].entries()) {
  test(`${name} 잠금이 살아 있으면 앞의 것만 쥐고 기다리다, 상한에서 포기하며 모두 놓는다`, async () => {
    const locks = fourLocks();
    const busy = locks[index] as LockPlace;
    mkdirSync(busy.dir);
    let hasRun = false;
    const waiting = withLocks(locks, async () => { hasRun = true; }, QUICK);
    await sleep(60);
    assert.deepEqual(held(locks), locks.map((_, at) => at <= index));
    await assert.rejects(waiting, (error: Error) => error instanceof LockTimeout && error.lockName === path.basename(busy.dir));
    assert.equal(hasRun, false);
    assert.deepEqual(held(locks), locks.map((_, at) => at === index));
  });
}

test('기다리는 사이 놓이면 이어서 잡는다', async () => {
  const locks = fourLocks();
  const busy = (locks[2] as LockPlace).dir;
  mkdirSync(busy);
  setTimeout(() => rmdirSync(busy), 40);
  assert.equal(await withLocks(locks, async () => '잡음', QUICK), '잡음');
});

test('오래된 잠금은 넘겨받고, 기준 안의 잠금은 넘겨받지 않는다', async () => {
  const locks = fourLocks(10_000);
  for (const { dir } of locks) {
    mkdirSync(dir);
    age(dir, 10_500);
  }
  assert.equal(await withLocks(locks, async () => '넘겨받음', QUICK), '넘겨받음');
  mkdirSync((locks[0] as LockPlace).dir);
  age((locks[0] as LockPlace).dir, 9_000);
  await assert.rejects(withLocks(locks, async () => undefined, QUICK), LockTimeout);
});

test('넘겨받다 죽은 흔적이 있어도 넘겨받는다', async () => {
  const [lock] = fourLocks(10_000) as [LockPlace];
  mkdirSync(lock.dir);
  age(lock.dir, 60_000);
  mkdirSync(`${lock.dir}.takeover`);
  age(`${lock.dir}.takeover`, 6_000);
  assert.equal(await withLocks([lock], async () => '넘겨받음', QUICK), '넘겨받음');
  assert.equal(existsSync(`${lock.dir}.takeover`), false);
});

test('오래됐다고 본 사이 남이 새로 잡았으면 빼앗지 않는다', async t => {
  const [lock] = fourLocks(10_000) as [LockPlace];
  mkdirSync(lock.dir);
  age(lock.dir, 60_000);
  const mkdir = fsPromises.mkdir.bind(fsPromises);
  let hasOtherTaken = false;
  t.mock.method(fsPromises, 'mkdir', async (dir: string) => {
    if (dir.endsWith('.takeover') && !hasOtherTaken) {
      hasOtherTaken = true;
      rmdirSync(lock.dir);
      mkdirSync(lock.dir);
    }
    return mkdir(dir);
  });
  await assert.rejects(withLocks([lock], async () => undefined, QUICK), LockTimeout);
  assert.equal(hasOtherTaken, true);
  assert.equal(existsSync(lock.dir), true);
});

test('오래된 잠금 하나를 여럿이 한꺼번에 노려도 몸통은 한 번에 하나만 돈다', async () => {
  const [lock] = fourLocks(10_000) as [LockPlace];
  mkdirSync(lock.dir);
  age(lock.dir, 60_000);
  let running = 0;
  let most = 0;
  const body = async (): Promise<void> => {
    running += 1;
    most = Math.max(most, running);
    await sleep(5);
    running -= 1;
  };
  await Promise.all(Array.from({ length: 12 }, () => withLocks([lock], body, { ...QUICK, waitMs: 5_000 })));
  assert.equal(most, 1);
});

test('쥐고 있는 동안 시각을 갱신해 오래된 것으로 보이지 않는다', async () => {
  const [lock] = fourLocks() as [LockPlace];
  await withLocks([lock], async () => {
    const first = statSync(lock.dir).mtimeMs;
    await sleep(80);
    assert.ok(statSync(lock.dir).mtimeMs > first);
  }, { ...QUICK, touchMs: 20 });
  assert.equal(existsSync(lock.dir), false);
});

test('시각을 갱신하는 동안에도, 남이 넘겨받아 새로 만든 잠금은 제 것으로 여기지 않는다', async () => {
  const [lock] = fourLocks() as [LockPlace];
  await withLocks([lock], async () => {
    rmdirSync(lock.dir);
    await sleep(5);
    mkdirSync(lock.dir);
    const taken = statSync(lock.dir).mtimeMs;
    await sleep(80);
    assert.equal(statSync(lock.dir).mtimeMs, taken);
  }, { ...QUICK, touchMs: 20 });
  assert.equal(existsSync(lock.dir), true);
});

test('남이 넘겨받아 새로 만든 잠금은 지우지 않는다', async () => {
  const [lock] = fourLocks() as [LockPlace];
  await withLocks([lock], async () => {
    rmdirSync(lock.dir);
    await sleep(5);
    mkdirSync(lock.dir);
  }, QUICK);
  assert.equal(existsSync(lock.dir), true);
});
