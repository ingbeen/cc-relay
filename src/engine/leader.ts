import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { LOCK_TIMING, LockTimeout, type LockTiming } from '../claude/locks';
import type { StateDir } from './stateDir';

const LOCK = 'leader.lock';
const OWNER = 'window';
const TAKEOVER_LOCK = 'leader-takeover.lock';
const STALE_MS = 30_000;

export class NotLeading extends Error {
  constructor() {
    super('대표 창이 다른 창으로 넘어갔습니다');
    this.name = 'NotLeading';
  }
}

export class Leader {
  constructor(
    private readonly state: StateDir,
    private readonly timing: LockTiming = LOCK_TIMING,
    private readonly window: string = randomUUID(),
  ) {}

  async isLeading(): Promise<boolean> {
    const owner = await fs.readFile(this.state.pathOf(LOCK, OWNER), 'utf8').catch(() => undefined);
    return owner === this.window;
  }

  async mustLead(): Promise<void> {
    if (!(await this.isLeading())) throw new NotLeading();
  }

  async lead(): Promise<boolean> {
    if (await this.isLeading()) {
      const now = new Date();
      await fs.utimes(this.lock, now, now).catch(() => undefined);
      return true;
    }
    await this.state.makeDir(this.state.root);
    return (await this.claim()) || ((await this.isStale()) && (await this.takeOver()));
  }

  async resign(): Promise<void> {
    if (await this.isLeading()) await this.clear();
  }

  private get lock(): string {
    return this.state.pathOf(LOCK);
  }

  private async claim(): Promise<boolean> {
    try {
      await fs.mkdir(this.lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    await fs.writeFile(this.state.pathOf(LOCK, OWNER), this.window, { mode: 0o600 });
    return true;
  }

  private async isStale(): Promise<boolean> {
    const stats = await fs.stat(this.lock).catch(() => undefined);
    return stats !== undefined && Date.now() - stats.mtimeMs > STALE_MS;
  }

  private async takeOver(): Promise<boolean> {
    const replace = async (): Promise<boolean> => {
      if (!(await this.isStale())) return false;
      await this.clear();
      return this.claim();
    };
    try {
      return await this.state.withLock(TAKEOVER_LOCK, replace, this.timing);
    } catch (error) {
      if (error instanceof LockTimeout) return false;
      throw error;
    }
  }

  private async clear(): Promise<void> {
    await fs.rm(this.lock, { recursive: true, force: true });
  }
}
