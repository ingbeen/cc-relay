import { ConfigError, readOauthAccount } from './config';
import { CredentialFormatError, parseCredential } from './credential';
import type { Keychain } from './keychain';
import { type ClaudePlaces, LOCK_NAMES } from './paths';
import { type ClaudeBinary, missingTexts } from './versions';

export type FormatCheckResult =
  | { readonly kind: 'passed' }
  | { readonly kind: 'failed'; readonly reason: string; readonly versions?: readonly string[] }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface FormatCheckInput {
  readonly keychain: Pick<Keychain, 'read'>;
  readonly places: ClaudePlaces;
  readonly newVersions: readonly string[];
  readonly binaries: readonly ClaudeBinary[];
}

const failed = (reason: string, versions?: readonly string[]): FormatCheckResult => ({ kind: 'failed', reason, versions });
const unavailable = (reason: string): FormatCheckResult => ({ kind: 'unavailable', reason });

async function checkBinaries({ newVersions, binaries }: FormatCheckInput): Promise<FormatCheckResult | undefined> {
  const bad = new Map<string, readonly string[]>();
  let unseen: FormatCheckResult | undefined;
  for (const version of newVersions) {
    const binary = binaries.find(candidate => candidate.version === version);
    const missing = binary === undefined ? undefined : await missingTexts(binary.file, Object.values(LOCK_NAMES)).catch(() => undefined);
    if (missing === undefined) unseen ??= unavailable(`Claude Code ${version} 의 실행 파일을 ${binary === undefined ? '찾지' : '읽지'} 못했습니다`);
    else if (missing.length > 0) bad.set(version, missing);
  }
  if (bad.size === 0) return unseen;
  const reasons = [...bad].map(([version, missing]) => `Claude Code ${version} 에 아는 잠금 이름이 없습니다: ${missing.join(', ')}`);
  return failed(reasons.join(' · '), [...bad.keys()]);
}

async function checkLogin({ keychain, places }: FormatCheckInput): Promise<FormatCheckResult | undefined> {
  let raw: string | undefined;
  try {
    raw = await keychain.read(places.credentialService, places.credentialAccount);
  } catch {
    return unavailable('키체인을 읽지 못했습니다');
  }
  if (raw === undefined) return failed('키체인에 로그인 항목이 없습니다');
  try {
    parseCredential(raw);
    await readOauthAccount(places.configFile);
  } catch (error) {
    const isKnown = error instanceof CredentialFormatError || error instanceof ConfigError;
    return failed(isKnown ? error.message : '로그인 정보의 모양을 확인하지 못했습니다');
  }
  return undefined;
}

export async function checkFormat(input: FormatCheckInput): Promise<FormatCheckResult> {
  const binaries = await checkBinaries(input);
  if (binaries?.kind === 'failed') return binaries;
  return (await checkLogin(input)) ?? binaries ?? { kind: 'passed' };
}
