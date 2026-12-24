import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface ClaudeBinary {
  readonly version: string;
  readonly file: string;
}

export function extensionBinary(extensionPath: string, version: string): ClaudeBinary {
  return { version, file: path.join(extensionPath, 'resources', 'native-binary', 'claude') };
}

export function siblingBinary({ version, file }: ClaudeBinary, wanted: string): ClaudeBinary | undefined {
  const sibling = file.replace(`-${version}-`, `-${wanted}-`);
  return sibling === file ? undefined : { version: wanted, file: sibling };
}

export async function terminalBinary(link: string): Promise<ClaudeBinary | undefined> {
  const file = await fs.realpath(link).catch(() => undefined);
  if (file === undefined) return undefined;
  const version = path.basename(file);
  return /^\d+\.\d+\.\d+/.test(version) ? { version, file } : undefined;
}

export function versionsToCheck(inUse: Iterable<string>, passed: Iterable<string>): string[] {
  const known = new Set(passed);
  return [...new Set(inUse)].filter(version => !known.has(version)).sort();
}

export async function missingTexts(file: string, texts: readonly string[]): Promise<string[]> {
  const missing = new Map(texts.map(text => [text, Buffer.from(text, 'utf8')]));
  const overlap = Math.max(0, ...[...missing.values()].map(bytes => bytes.length - 1));
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) {
    const window = Buffer.concat([tail, chunk as Buffer]);
    for (const [text, bytes] of missing) if (window.includes(bytes)) missing.delete(text);
    if (missing.size === 0) break;
    tail = window.subarray(Math.max(0, window.length - overlap));
  }
  return [...missing.keys()];
}
