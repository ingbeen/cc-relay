import type { AnthropicApi } from '../src/anthropic/oauth';

export interface ApiCall {
  readonly url: string;
  readonly init: RequestInit;
  readonly headers: Readonly<Record<string, string>>;
}

export interface ApiAnswer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

export class FakeApi {
  readonly calls: ApiCall[] = [];
  readonly answers: (ApiAnswer | Error)[] = [];

  readonly api: AnthropicApi = {
    userAgent: 'cc-relay/test',
    fetch: async (url, init = {}) => {
      this.calls.push({ url: String(url), init, headers: init.headers as Record<string, string> });
      const answer = this.answers.shift();
      if (answer === undefined) throw new Error('준비하지 않은 요청');
      if (answer instanceof Error) throw answer;
      const { status = 200, headers = {}, body = {} } = answer;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
    },
  };

  answer(...answers: (ApiAnswer | Error)[]): this {
    this.answers.push(...answers);
    return this;
  }
}
