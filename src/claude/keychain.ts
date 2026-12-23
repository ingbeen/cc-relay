import { execFile } from 'node:child_process';

const SECURITY = '/usr/bin/security';
const TIMEOUT_MS = 5_000;
const STDIN_LINE_LIMIT = 4_032;
const NOT_FOUND = 44;

export interface SecurityResult {
  readonly code: number | undefined;
  readonly stdout: string;
}

export type SecurityRunner = (args: readonly string[], input?: string) => Promise<SecurityResult>;

export class KeychainError extends Error {
  constructor(what: string, code?: number) {
    super(`${what}(종료 코드 ${code ?? '없음'})`);
    this.name = 'KeychainError';
  }
}

export class KeychainValueTooLarge extends Error {
  constructor() {
    super('값이 커서 표준입력으로 쓸 수 없습니다 — 쓰지 않았습니다');
    this.name = 'KeychainValueTooLarge';
  }
}

export const runSecurity: SecurityRunner = (args, input = '') =>
  new Promise(resolve => {
    const child = execFile(SECURITY, args, { timeout: TIMEOUT_MS, encoding: 'utf8' }, (error, stdout) => {
      if (error === null) resolve({ code: 0, stdout });
      else resolve({ code: typeof error.code === 'number' ? error.code : undefined, stdout: '' });
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });

function quote(word: string): string {
  return `"${word.replace(/[\\"]/g, '\\$&')}"`;
}

export class Keychain {
  constructor(private readonly run: SecurityRunner = runSecurity) {}

  async read(service: string, account: string): Promise<string | undefined> {
    const { code, stdout } = await this.run(['find-generic-password', '-a', account, '-w', '-s', service]);
    if (code === NOT_FOUND) return undefined;
    if (code !== 0) throw new KeychainError('키체인을 읽지 못했습니다', code);
    return stdout.replace(/\n$/, '');
  }

  async write(service: string, account: string, value: string): Promise<void> {
    await this.put(service, account, value, false);
  }

  async writeLiveLogin(service: string, account: string, value: string): Promise<void> {
    await this.put(service, account, value, true);
  }

  async remove(service: string, account: string): Promise<void> {
    const { code } = await this.run(['delete-generic-password', '-a', account, '-s', service]);
    if (code !== 0 && code !== NOT_FOUND) throw new KeychainError('키체인 항목을 지우지 못했습니다', code);
  }

  private async put(service: string, account: string, value: string, canUseArguments: boolean): Promise<void> {
    if (!/^[\x20-\x7e]+$/.test(value)) throw new KeychainError('키체인에 쓸 값에 ASCII 가 아닌 글자가 있습니다');
    const hex = Buffer.from(value, 'utf8').toString('hex');
    const line = `add-generic-password -U -a ${quote(account)} -s ${quote(service)} -X ${hex}\n`;
    const fitsStdin = Buffer.byteLength(line, 'utf8') <= STDIN_LINE_LIMIT;
    if (!fitsStdin && !canUseArguments) throw new KeychainValueTooLarge();
    const { code } = fitsStdin
      ? await this.run(['-i'], line)
      : await this.run(['add-generic-password', '-U', '-a', account, '-s', service, '-X', hex]);
    if ((await this.read(service, account)) !== value) {
      throw new KeychainError('키체인에 쓴 값이 확인되지 않았습니다', code);
    }
  }
}
