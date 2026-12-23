import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LockPlace } from './paths';

const TAKEOVER_STALE_MS = 5_000;

export interface LockTiming {
  readonly waitMs: number;
  readonly touchMs: number;
  readonly retryMs: number;
}

export const LOCK_TIMING: LockTiming = { waitMs: 9_000, touchMs: 3_000, retryMs: 100 };

export class LockTimeout extends Error {
  constructor(readonly lockName: string) {
    super(`${lockName} 잠금을 제때 잡지 못했습니다`);
    this.name = 'LockTimeout';
  }
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function modifiedAt(dir: string): Promise<number | undefined> {
  try {
    return (await fs.stat(dir)).mtimeMs;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function makeDir(dir: string): Promise<boolean> {
  try {
    await fs.mkdir(dir);
    return true;
  } catch (error) {
    if (codeOf(error) === 'EEXIST') return false;
    throw error;
  }
}

async function removeDir(dir: string): Promise<void> {
  try {
    await fs.rmdir(dir);
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
}

async function isOlderThan(dir: string, ageMs: number): Promise<boolean> {
  const at = await modifiedAt(dir);
  return at !== undefined && Date.now() - at > ageMs;
}

async function removeIfStale({ dir, staleMs }: LockPlace): Promise<boolean> {
  const takeover = `${dir}.takeover`;
  if (!(await makeDir(takeover))) {
    if (await isOlderThan(takeover, TAKEOVER_STALE_MS)) await removeDir(takeover);
    return false;
  }
  try {
    if (!(await isOlderThan(dir, staleMs))) return false;
    await removeDir(dir);
    return true;
  } finally {
    await removeDir(takeover);
  }
}

async function acquire(lock: LockPlace, timing: LockTiming): Promise<void> {
  const deadline = performance.now() + timing.waitMs;
  while (!(await makeDir(lock.dir))) {
    if (performance.now() > deadline) throw new LockTimeout(path.basename(lock.dir));
    if ((await isOlderThan(lock.dir, lock.staleMs)) && (await removeIfStale(lock))) continue;
    await sleep(timing.retryMs);
  }
}

async function keepAlive(dir: string, touchMs: number): Promise<() => Promise<void>> {
  let pending = Promise.resolve(await modifiedAt(dir));
  const touch = async (last: number | undefined): Promise<number | undefined> => {
    if (last === undefined || (await modifiedAt(dir)) !== last) return undefined;
    const now = new Date();
    await fs.utimes(dir, now, now);
    return modifiedAt(dir);
  };
  const timer = setInterval(() => {
    pending = pending.then(last => touch(last).catch(() => last));
  }, touchMs);
  return async () => {
    clearInterval(timer);
    const last = await pending;
    if (last !== undefined && (await modifiedAt(dir)) === last) await removeDir(dir);
  };
}

async function withLock<T>(lock: LockPlace, body: () => Promise<T>, timing: LockTiming): Promise<T> {
  await acquire(lock, timing);
  const release = await keepAlive(lock.dir, timing.touchMs);
  try {
    return await body();
  } finally {
    await release();
  }
}

export async function withLocks<T>(
  locksInOrder: readonly LockPlace[],
  body: () => Promise<T>,
  timing: LockTiming = LOCK_TIMING,
): Promise<T> {
  const [first, ...rest] = locksInOrder;
  if (first === undefined) return body();
  return withLock(first, () => withLocks(rest, body, timing), timing);
}
