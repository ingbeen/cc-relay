import { displayName } from '../accounts/registry';
import type { Announcer } from '../engine/engine';
import type { EngineState, Snapshot, Stop } from '../engine/engineState';

export type Tone = 'plain' | 'yellow' | 'red';

export type Remedy =
  | { readonly kind: 'recheck' | 'refresh' | 'add' }
  | { readonly kind: 'login'; readonly uuid: string };

export interface Concern {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly tone: Tone;
  readonly isAlert: boolean;
  readonly remedy: Remedy;
}

const MINUTE_MS = 60_000;

export function plain(text: string): string {
  return text.replace(/`/g, '');
}

export function timeText(at: number, now: number): string {
  const date = new Date(Math.round(at / MINUTE_MS) * MINUTE_MS);
  const two = (value: number): string => String(value).padStart(2, '0');
  const clock = `${two(date.getHours())}:${two(date.getMinutes())}`;
  const isToday = date.toDateString() === new Date(now).toDateString();
  return isToday ? clock : `${two(date.getMonth() + 1)}-${two(date.getDate())} ${clock}`;
}

function stopDetail({ kind, reason }: Stop): string {
  if (kind === 'unregistered') return reason;
  if (kind === 'failures') return `교체가 연속 3번 실패했습니다 — ${reason}. «다시 점검»을 누르면 다시 시작합니다`;
  return `${reason}. 로그인한 뒤 «다시 점검»을 누르세요`;
}

function checkConcerns({ check }: EngineState): Concern[] {
  if (check.kind === 'passed') return [];
  const remedy: Remedy = { kind: 'recheck' };
  if (check.kind === 'failed') {
    const detail = `${check.reason}. 계정은 손으로 /login 해 바꾸고, 로그인한 뒤 «다시 점검»을 누르세요. 사용량 표시와 맥락 이어가기는 계속합니다`;
    return [{ key: 'check', title: '자동 교체 멈춤(형식 점검 실패)', detail, tone: 'yellow', isAlert: true, remedy }];
  }
  const detail = check.kind === 'unavailable' ? check.reason : '점검이 끝날 때까지 자동 교체를 하지 않습니다';
  return [{ key: 'unchecked', title: '점검 전', detail, tone: 'yellow', isAlert: false, remedy }];
}

function swapConcerns({ stop, refusal, shortage }: EngineState, now: number): Concern[] {
  const concerns: Concern[] = [];
  if (stop !== undefined) {
    const remedy: Remedy = { kind: stop.kind === 'unregistered' ? 'add' : 'recheck' };
    concerns.push({ key: `stop:${stop.kind}`, title: '자동 교체 멈춤', detail: stopDetail(stop), tone: 'yellow', isAlert: true, remedy });
  }
  if (refusal !== undefined) {
    const detail = `${refusal}. 1분마다 다시 합니다`;
    concerns.push({ key: 'refusal', title: '자동 교체를 못 하고 있습니다', detail, tone: 'yellow', isAlert: false, remedy: { kind: 'recheck' } });
  }
  if (shortage !== undefined) {
    const { earliestReset, willResume } = shortage;
    const reset = earliestReset === undefined ? '리셋 시각을 모릅니다 — 특정 모델의 한도일 수 있으니 다른 모델로 바꿔 보세요' : `가장 이른 리셋 ${timeText(earliestReset, now)}`;
    const detail = willResume ? `${reset}. 한도로 멈춘 탭은 리셋되면 이어서 진행합니다` : reset;
    concerns.push({ key: 'shortage', title: '바꿀 계정 없음', detail, tone: 'red', isAlert: true, remedy: { kind: 'refresh' } });
  }
  return concerns;
}

function accountConcerns({ state: { current }, book: { accounts } }: Snapshot): Concern[] {
  const lost = accounts.filter(({ uuid, needsLogin, isPaused }) => needsLogin && !isPaused && uuid !== current?.uuid);
  const concerns = lost.map((account): Concern => ({
    key: `login:${account.uuid}`,
    title: `재로그인 필요 — ${displayName(account)}`,
    detail: '다시 로그인할 때까지 이 계정으로는 바꾸지 않습니다',
    tone: 'yellow',
    isAlert: true,
    remedy: { kind: 'login', uuid: account.uuid },
  }));
  if (current === undefined || accounts.some(({ uuid }) => uuid === current.uuid)) return concerns;
  const detail = '계정 추가로 같은 계정에 로그인하면 등록됩니다. 등록해야 자동 교체를 할 수 있습니다';
  return [...concerns, { key: 'unlisted', title: '지금 계정이 등록돼 있지 않습니다', detail, tone: 'plain', isAlert: false, remedy: { kind: 'add' } }];
}

function engineConcerns({ areIdleReadingsFailing, trouble }: EngineState): Concern[] {
  const concerns: Concern[] = [];
  const common = { tone: 'yellow', isAlert: false, remedy: { kind: 'refresh' } } as const;
  if (areIdleReadingsFailing) {
    concerns.push({ ...common, key: 'readings', title: '쉬는 계정의 사용량을 30분 넘게 조회하지 못했습니다', detail: '계정마다의 까닭은 위 목록에 있습니다' });
  }
  if (trouble !== undefined) concerns.push({ ...common, key: 'trouble', title: 'cc-relay 가 하던 일을 마치지 못했습니다', detail: `${trouble}. 잠시 뒤 다시 합니다` });
  return concerns;
}

export function concernsOf(snapshot: Snapshot, now: number): Concern[] {
  const { state } = snapshot;
  const { stop } = state;
  const concerns = [...checkConcerns(state), ...swapConcerns(state, now), ...accountConcerns(snapshot), ...engineConcerns(state)];
  return stop?.kind === 'unregistered' ? concerns.filter(({ key }) => key !== 'unlisted') : concerns;
}

export function alerter(show: (concern: Concern) => void, now: () => number = Date.now): Announcer {
  const alertsOf = (snapshot: Snapshot): Concern[] => concernsOf(snapshot, now()).filter(({ isAlert }) => isAlert);
  return {
    keysOf: snapshot => alertsOf(snapshot).map(({ key }) => key),
    announce: (snapshot, keys) => alertsOf(snapshot).filter(({ key }) => keys.includes(key)).forEach(show),
  };
}
