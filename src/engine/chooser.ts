import { type Account, type AccountBook, type Settings, type Thresholds, thresholdsOf } from '../accounts/registry';
import type { Usage, UsageWindow } from '../anthropic/usage';
import type { WindowName } from './engineState';

export type UsageOf = (uuid: string) => Usage | undefined;

export interface Choice {
  readonly candidate?: Account;
  readonly earliestReset?: number;
  readonly isUnsure: boolean;
}

export function windowsOf(usage: Usage): [WindowName, UsageWindow][] {
  const names: readonly WindowName[] = ['fiveHour', 'sevenDay'];
  return names.flatMap(name => {
    const window = usage[name];
    return window === undefined ? [] : [[name, window] as [WindowName, UsageWindow]];
  });
}

export function isUnder(usage: Usage, thresholds: Thresholds): boolean {
  return windowsOf(usage).every(([name, { percent }]) => percent !== undefined && percent < thresholds[name]);
}

export function earliest(times: readonly (number | undefined)[]): number | undefined {
  const known = times.filter((time): time is number => time !== undefined);
  return known.length === 0 ? undefined : Math.min(...known);
}

export function idleAccounts({ accounts }: AccountBook, currentUuid: string | undefined): Account[] {
  return accounts.filter(({ uuid, isPaused, needsLogin }) => uuid !== currentUuid && !isPaused && !needsLogin);
}

function roomOf(usage: Usage | undefined): number {
  return usage === undefined ? -1 : 100 - Math.max(0, ...windowsOf(usage).map(([, { percent }]) => percent ?? 100));
}

export function inSwapOrder(accounts: readonly Account[], usageOf: UsageOf): Account[] {
  return [...accounts].sort((a, b) => a.order - b.order || roomOf(usageOf(b.uuid)) - roomOf(usageOf(a.uuid)));
}

function resetOf(usage: Usage | undefined, thresholds: Thresholds): number | undefined {
  if (usage === undefined) return undefined;
  const resets = windowsOf(usage)
    .filter(([name, { percent }]) => percent !== undefined && percent >= thresholds[name])
    .flatMap(([, { resetsAt }]) => (resetsAt === undefined ? [] : [resetsAt]));
  return resets.length === 0 ? undefined : Math.max(...resets);
}

export function choose(idle: readonly Account[], settings: Settings, usageOf: UsageOf): Choice {
  const candidate = inSwapOrder(idle, usageOf).find(account => {
    const usage = usageOf(account.uuid);
    return usage !== undefined && isUnder(usage, thresholdsOf(account, settings));
  });
  return {
    candidate,
    earliestReset: earliest(idle.map(account => resetOf(usageOf(account.uuid), thresholdsOf(account, settings)))),
    isUnsure: idle.some(({ uuid }) => usageOf(uuid) === undefined),
  };
}
