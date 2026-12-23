import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { fieldsOf } from '../anthropic/oauth';
import type { Usage, UsageWindow } from '../anthropic/usage';
import type { StateDir } from './stateDir';

const SESSIONS = 'sessions';
const REQUESTS = 'requests';

export interface TabReport {
  readonly id: string;
  readonly at: number;
  readonly version?: string;
  readonly stepStartedAt?: number;
  readonly usage: Usage;
}

export interface TabRequest {
  readonly id: string;
  readonly reason: 'threshold' | 'limit';
  readonly stepStartedAt: number;
  readonly usage: Usage;
}

export type MenuAsk = { readonly reason: 'swap'; readonly to: string } | { readonly reason: 'recheck' | 'refresh' };

export type MenuRequest = MenuAsk & { readonly id: string; readonly askedAt: number };

type Fields = Readonly<Record<string, unknown>>;

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function readUsage(rateLimits: unknown): Usage {
  const windowOf = (kind: string): UsageWindow | undefined => {
    const limit = (Array.isArray(rateLimits) ? rateLimits : []).map(fieldsOf).find(fields => fields?.['kind'] === kind);
    if (limit === undefined) return undefined;
    const { percentUsed, resetsAt } = limit;
    const at = typeof resetsAt === 'string' ? Date.parse(resetsAt) : Number.NaN;
    return { percent: isTime(percentUsed) ? percentUsed : undefined, resetsAt: Number.isNaN(at) ? undefined : at };
  };
  return { fiveHour: windowOf('five_hour'), sevenDay: windowOf('seven_day') };
}

function readReport(id: string, { at, version, stepStartedAt, rateLimits }: Fields): TabReport | undefined {
  if (!isTime(at)) return undefined;
  return {
    id,
    at,
    usage: readUsage(rateLimits),
    ...(typeof version === 'string' && version !== '' ? { version } : {}),
    ...(isTime(stepStartedAt) ? { stepStartedAt } : {}),
  };
}

function readTabRequest(id: string, { reason, stepStartedAt, rateLimits }: Fields): TabRequest | undefined {
  if ((reason !== 'threshold' && reason !== 'limit') || !isTime(stepStartedAt)) return undefined;
  return { id, reason, stepStartedAt, usage: readUsage(rateLimits) };
}

function readMenuRequest(id: string, { reason, to, askedAt }: Fields): MenuRequest | undefined {
  if (!isTime(askedAt)) return undefined;
  if (reason === 'swap') return typeof to === 'string' ? { id, reason, to, askedAt } : undefined;
  return reason === 'recheck' || reason === 'refresh' ? { id, reason, askedAt } : undefined;
}

export class Mailbox {
  constructor(private readonly state: StateDir) {}

  async reports(oldestAt: number): Promise<TabReport[]> {
    const reports = await this.readAll(SESSIONS, readReport);
    const old = reports.filter(({ at }) => at < oldestAt);
    for (const { id } of old) await this.state.removeFile(this.nameOf(SESSIONS, id));
    return reports.filter(report => !old.includes(report));
  }

  tabRequests(): Promise<TabRequest[]> {
    return this.readAll(REQUESTS, readTabRequest);
  }

  menuRequests(): Promise<MenuRequest[]> {
    return this.readAll(REQUESTS, readMenuRequest);
  }

  async send(ask: MenuAsk & { readonly askedAt: number }): Promise<MenuRequest> {
    const id = randomUUID();
    await this.state.writeJson(this.nameOf(REQUESTS, id), ask);
    return { ...ask, id };
  }

  async finish({ id, reason, ...rest }: TabRequest | MenuRequest): Promise<void> {
    const name = this.nameOf(REQUESTS, id);
    const now = fieldsOf(await this.state.readJson(name).catch(() => undefined));
    const isSame = now?.['reason'] === reason && (!('stepStartedAt' in rest) || now['stepStartedAt'] === rest.stepStartedAt);
    if (isSame) await this.state.removeFile(name);
  }

  private nameOf(folder: string, id: string): string {
    return path.join(folder, `${id}.json`);
  }

  private async readAll<T>(folder: string, read: (id: string, fields: Fields) => T | undefined): Promise<T[]> {
    const found: T[] = [];
    for (const name of await this.state.jsonNamesIn(folder)) {
      const fields = fieldsOf(await this.state.readJson(name).catch(() => undefined));
      const item = fields === undefined ? undefined : read(path.basename(name, '.json'), fields);
      if (item !== undefined) found.push(item);
    }
    return found;
  }
}
