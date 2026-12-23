import { type AnthropicApi, type ApiResult, BAD_FORMAT, fieldsOf, getWithToken } from './oauth';

const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';

export async function fetchAccountUuid(api: AnthropicApi, accessToken: string): Promise<ApiResult<string>> {
  const answer = await getWithToken(api, PROFILE_URL, accessToken);
  if (!answer.ok) return answer;
  const uuid = fieldsOf(answer.value['account'])?.['uuid'];
  return typeof uuid === 'string' && uuid !== '' ? { ok: true, value: uuid } : { ok: false, failure: BAD_FORMAT };
}
