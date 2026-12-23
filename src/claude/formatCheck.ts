import { ConfigError, readOauthAccount } from './config';
import { CredentialFormatError, parseCredential } from './credential';
import type { Keychain } from './keychain';
import { type ClaudePlaces, LOCK_NAMES } from './paths';
import { type ClaudeBinary, missingTexts } from './versions';

export type FormatCheckResult =
  | { readonly kind: 'passed' }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface FormatCheckInput {
  readonly keychain: Pick<Keychain, 'read'>;
  readonly places: ClaudePlaces;
  readonly newVersions: readonly string[];
  readonly binaries: readonly ClaudeBinary[];
}

const failed = (reason: string): FormatCheckResult => ({ kind: 'failed', reason });
const unavailable = (reason: string): FormatCheckResult => ({ kind: 'unavailable', reason });

async function checkBinaries({ newVersions, binaries }: FormatCheckInput): Promise<FormatCheckResult | undefined> {
  for (const version of newVersions) {
    const binary = binaries.find(candidate => candidate.version === version);
    if (binary === undefined) return unavailable(`Claude Code ${version} 의 실행 파일을 찾지 못했습니다`);
    let missing: string[];
    try {
      missing = await missingTexts(binary.file, Object.values(LOCK_NAMES));
    } catch {
      return unavailable(`Claude Code ${version} 의 실행 파일을 읽지 못했습니다`);
    }
    if (missing.length > 0) return failed(`Claude Code ${version} 에 아는 잠금 이름이 없습니다: ${missing.join(', ')}`);
  }
  return undefined;
}

export async function checkFormat(input: FormatCheckInput): Promise<FormatCheckResult> {
  const { keychain, places } = input;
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
  return (await checkBinaries(input)) ?? { kind: 'passed' };
}
