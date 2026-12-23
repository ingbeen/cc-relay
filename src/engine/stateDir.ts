import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { atomicReplacer } from '../claude/config';
import { mentionsLogin } from '../claude/credential';
import { LOCK_TIMING, type LockTiming, withLocks } from '../claude/locks';

const LOCK_STALE_MS = 60_000;

export class StateError extends Error {
  constructor(what: string) {
    super(what);
    this.name = 'StateError';
  }
}

export function stateRoot(home: string): string {
  return path.join(home, 'Library', 'Application Support', 'cc-relay');
}

export class StateDir {
  constructor(readonly root: string) {}

  pathOf(...names: readonly string[]): string {
    return path.join(this.root, ...names);
  }

  async withLock<T>(name: string, body: () => Promise<T>, timing: LockTiming = LOCK_TIMING): Promise<T> {
    await this.makeDir(this.root);
    return withLocks([{ dir: this.pathOf(name), staleMs: LOCK_STALE_MS }], body, timing);
  }

  async makeDir(dir: string): Promise<void> {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  }

  async readJson(name: string): Promise<unknown> {
    let text: string;
    try {
      text = await fs.readFile(this.pathOf(name), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new StateError(`상태 파일을 읽지 못했습니다: ${name}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new StateError(`상태 파일이 JSON 이 아닙니다: ${name}`);
    }
  }

  async writeJson(name: string, value: unknown): Promise<void> {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    await this.put(name, text, file => atomicReplacer.replace(file, text, 0o600));
  }

  async appendLine(name: string, value: unknown): Promise<void> {
    const text = `${JSON.stringify(value)}\n`;
    await this.put(name, text, file => fs.appendFile(file, text, { mode: 0o600 }));
  }

  async jsonNamesIn(folder: string): Promise<string[]> {
    const names = await fs.readdir(this.pathOf(folder)).catch(() => []);
    return names.filter(name => name.endsWith('.json')).map(name => path.join(folder, name)).sort();
  }

  async removeFile(name: string): Promise<void> {
    await fs.rm(this.pathOf(name), { force: true });
  }

  private async put(name: string, text: string, write: (file: string) => Promise<void>): Promise<void> {
    if (mentionsLogin(text)) throw new StateError(`상태 파일에 로그인 정보를 쓰려 했습니다 — 쓰지 않았습니다: ${name}`);
    const file = this.pathOf(name);
    await this.makeDir(path.dirname(file));
    try {
      await write(file);
    } catch {
      throw new StateError(`상태 파일에 쓰지 못했습니다: ${name}`);
    }
  }
}
