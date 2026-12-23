import type { UsageWindow } from '../anthropic/usage';
import type { Snapshot } from '../engine/engineState';
import { concernsOf, type Tone } from './notify';

export interface BarView {
  readonly text: string;
  readonly tone: Tone;
}

export function percentText(window: UsageWindow | undefined, now: number): string {
  const { percent, resetsAt } = window ?? {};
  const isOver = resetsAt !== undefined && resetsAt <= now;
  return percent === undefined || isOver ? '–' : `${Math.floor(percent)}%`;
}

export function barView(snapshot: Snapshot | undefined, now: number): BarView {
  if (snapshot === undefined) return { text: 'cc-relay', tone: 'yellow' };
  const { current, readings, check } = snapshot.state;
  const tones = concernsOf(snapshot, now).map(({ tone }) => tone);
  const tone = (['red', 'yellow'] as const).find(one => tones.includes(one)) ?? 'plain';
  const usage = current === undefined ? undefined : readings[current.uuid]?.usage;
  const account = current === undefined ? 'cc-relay' : `${current.name} ${percentText(usage?.fiveHour, now)} · ${percentText(usage?.sevenDay, now)}`;
  const isUnchecked = check.kind === 'pending' || check.kind === 'unavailable';
  return { text: isUnchecked ? `${account} · 점검 전` : account, tone };
}
