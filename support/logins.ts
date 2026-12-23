import { mkdtempSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export function temporaryDir(): string {
  return mkdtempSync(path.join(os.homedir(), 'case-'));
}

export function fakeLogin(owner: string): Record<string, unknown> {
  return {
    accessToken: `FAKE-ACCESS-${owner}`,
    refreshToken: `FAKE-REFRESH-${owner}`,
    expiresAt: 1_900_000_000_000,
    scopes: ['user:inference'],
    subscriptionType: owner,
  };
}

export function fakeAccount(owner: string): { accountUuid: string; emailAddress: string; nested: { list: number[] } } {
  return { accountUuid: `uuid-${owner}`, emailAddress: `${owner}@test`, nested: { list: [] } };
}
