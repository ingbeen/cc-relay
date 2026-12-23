import type { SecurityResult, SecurityRunner } from '../src/claude/keychain';

const STDIN_BUFFER = 4_096;
const STDIN_LINE = /^add-generic-password -U -a "((?:\\.|[^"\\])*)" -s "((?:\\.|[^"\\])*)" -X ([0-9a-f]*)/;

export interface SecurityCall {
  readonly args: readonly string[];
  readonly input: string;
}

export class FakeSecurity {
  readonly items = new Map<string, string>();
  readonly calls: SecurityCall[] = [];
  next: SecurityResult | undefined;

  readonly run: SecurityRunner = async (args, input = '') => {
    this.calls.push({ args, input });
    if (this.next !== undefined) {
      const answer = this.next;
      this.next = undefined;
      return answer;
    }
    return args[0] === '-i' ? this.readLine(input) : this.command(args);
  };

  static key(service: string, account: string): string {
    return `${service}\n${account}`;
  }

  private store(service: string, account: string, hex: string): void {
    const even = hex.slice(0, hex.length - (hex.length % 2));
    this.items.set(FakeSecurity.key(service, account), Buffer.from(even, 'hex').toString('utf8'));
  }

  private readLine(input: string): SecurityResult {
    const isCut = Buffer.byteLength(input) > STDIN_BUFFER;
    const match = STDIN_LINE.exec(input.slice(0, STDIN_BUFFER - 1));
    if (match === null) return { code: 1, stdout: '' };
    const [, account = '', service = '', hex = ''] = match;
    const plain = (word: string): string => word.replace(/\\(.)/g, '$1');
    this.store(plain(service), plain(account), hex);
    return { code: isCut ? 1 : 0, stdout: '' };
  }

  private command(args: readonly string[]): SecurityResult {
    const valueOf = (flag: string): string => args[args.indexOf(flag) + 1] ?? '';
    const key = FakeSecurity.key(valueOf('-s'), valueOf('-a'));
    if (args[0] === 'add-generic-password') {
      this.store(valueOf('-s'), valueOf('-a'), valueOf('-X'));
      return { code: 0, stdout: '' };
    }
    const value = this.items.get(key);
    if (value === undefined) return { code: 44, stdout: '' };
    if (args[0] === 'delete-generic-password') this.items.delete(key);
    return { code: 0, stdout: args.includes('-w') ? `${value}\n` : '' };
  }
}
