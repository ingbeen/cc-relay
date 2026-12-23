import { type AnthropicApi, type ApiResult, BAD_FORMAT, fieldsOf, getWithToken } from './oauth';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const USAGE_HEADERS = { 'anthropic-beta': 'oauth-2025-04-20' };

export interface UsageWindow {
  readonly percent: number | undefined;
  readonly resetsAt: number | undefined;
}

export interface Usage {
  readonly fiveHour: UsageWindow | undefined;
  readonly sevenDay: UsageWindow | undefined;
}

class UnknownShape extends Error {}

function readPercent(value: unknown): number | undefined {
  if (value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new UnknownShape();
  return value;
}

function readTime(value: unknown): number | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
}

function readWindow(value: unknown): UsageWindow | undefined {
  if (value === undefined || value === null) return undefined;
  const window = fieldsOf(value);
  if (window === undefined) throw new UnknownShape();
  if (Object.keys(window).length === 0) return undefined;
  return { percent: readPercent(window['utilization']), resetsAt: readTime(window['resets_at']) };
}

function readUsage(body: Readonly<Record<string, unknown>>): Usage | undefined {
  if (!('five_hour' in body) && !('seven_day' in body)) return undefined;
  try {
    return { fiveHour: readWindow(body['five_hour']), sevenDay: readWindow(body['seven_day']) };
  } catch (error) {
    if (error instanceof UnknownShape) return undefined;
    throw error;
  }
}

export async function fetchUsage(api: AnthropicApi, accessToken: string): Promise<ApiResult<Usage>> {
  const answer = await getWithToken(api, USAGE_URL, accessToken, USAGE_HEADERS);
  if (!answer.ok) return answer;
  const value = readUsage(answer.value);
  return value === undefined ? { ok: false, failure: BAD_FORMAT } : { ok: true, value };
}
