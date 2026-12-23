import { ConfigError } from '../claude/config';
import { CredentialFormatError } from '../claude/credential';
import { KeychainError, KeychainValueTooLarge } from '../claude/keychain';
import { LockTimeout } from '../claude/locks';
import { StateError } from '../engine/stateDir';
import { RegistryError } from './registry';

const KNOWN_ERRORS = [
  ConfigError,
  CredentialFormatError,
  KeychainError,
  KeychainValueTooLarge,
  LockTimeout,
  RegistryError,
  StateError,
];

export function reasonOf(error: unknown, otherwise: string): string {
  return KNOWN_ERRORS.some(type => error instanceof type) ? (error as Error).message : otherwise;
}
