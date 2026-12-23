const ACCOUNT_KEYS = ['claudeAiOauth', 'trustedDeviceToken'] as const;
const SHARED_KEYS = [
  'mcpOAuth',
  'mcpOAuthClientConfig',
  'mcpXaaIdp',
  'mcpXaaIdpConfig',
  'pluginSecrets',
  'keychainOverflow',
] as const;
const POINTER_KEYS = ['slot', 'key'];
const LOGIN_FIELD = new RegExp(`(${[...ACCOUNT_KEYS, ...SHARED_KEYS, 'accessToken', 'refreshToken'].join('|')})\\\\*"\\s*:`);

type JsonObject = Record<string, unknown>;

export interface ClaudeLogin {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly refreshTokenExpiresAt?: number;
  readonly scopes: readonly unknown[];
  readonly subscriptionType?: unknown;
}

export interface Credential {
  readonly login: ClaudeLogin;
  readonly fields: Readonly<JsonObject>;
}

export class CredentialFormatError extends Error {
  constructor(what: string, keys: readonly string[] = []) {
    super(keys.length === 0 ? what : `${what}: ${keys.join(', ')}`);
    this.name = 'CredentialFormatError';
  }
}

export class UnknownCredentialKey extends CredentialFormatError {
  constructor(keys: readonly string[]) {
    super('로그인 항목에 모르는 키가 있습니다', keys);
    this.name = 'UnknownCredentialKey';
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOneOf(keys: readonly string[], key: string): boolean {
  return keys.includes(key);
}

function parseObject(raw: string): JsonObject {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  if (!isObject(value)) throw new CredentialFormatError('로그인 항목이 JSON 객체가 아닙니다');
  return value;
}

function badLoginFields(login: JsonObject): string[] {
  const isText = (value: unknown): boolean => typeof value === 'string' && value !== '';
  return [
    ...(isText(login['accessToken']) ? [] : ['accessToken']),
    ...(isText(login['refreshToken']) ? [] : ['refreshToken']),
    ...(typeof login['expiresAt'] === 'number' ? [] : ['expiresAt']),
    ...(Array.isArray(login['scopes']) ? [] : ['scopes']),
  ];
}

export function parseCredential(raw: string): Credential {
  const fields = parseObject(raw);
  const unknown = Object.keys(fields).filter(key => !isOneOf(ACCOUNT_KEYS, key) && !isOneOf(SHARED_KEYS, key));
  if (unknown.length > 0) throw new UnknownCredentialKey(unknown.sort());

  const login = fields['claudeAiOauth'];
  if (!isObject(login)) throw new CredentialFormatError('로그인 항목에 claudeAiOauth 가 없습니다');
  const bad = badLoginFields(login);
  if (bad.length > 0) throw new CredentialFormatError('claudeAiOauth 의 모양이 다릅니다', bad);

  const pointer = fields['keychainOverflow'];
  if (pointer !== undefined && !(isObject(pointer) && Object.keys(pointer).every(key => isOneOf(POINTER_KEYS, key)))) {
    throw new CredentialFormatError('keychainOverflow 의 모양이 다릅니다');
  }
  return { login: login as unknown as ClaudeLogin, fields };
}

export function serializeCredential(fields: Readonly<JsonObject>): string {
  return JSON.stringify(fields).replace(
    /[\u007f-\uffff]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export function accountPart({ fields }: Credential): JsonObject {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => isOneOf(ACCOUNT_KEYS, key)));
}

export function withLogin({ fields }: Credential, login: ClaudeLogin): Credential {
  return { login, fields: { ...fields, claudeAiOauth: login } };
}

export function mentionsLogin(text: string): boolean {
  return LOGIN_FIELD.test(text) || text.includes('sk-ant-');
}

export function withAccountOf(live: Credential, next: Credential): string {
  const incoming = accountPart(next);
  const composed: JsonObject = {};
  for (const [key, value] of Object.entries(live.fields)) {
    if (isOneOf(SHARED_KEYS, key)) composed[key] = value;
    else if (key in incoming) composed[key] = incoming[key];
  }
  return serializeCredential({ ...composed, ...incoming });
}
