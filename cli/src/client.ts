import type { State } from './state.js';

export function redact(text: string) {
  return text.replace(/agm_(?:rw|ro)_[A-Za-z0-9_-]+/g, 'agm_[REDACTED]');
}
export function apiURL(value: string) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  )
    throw new Error(
      'API must use HTTPS (HTTP is allowed only for localhost), without credentials or query parameters.',
    );
  return url.href.replace(/\/$/, '');
}
export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public currentRev?: number,
    public retryAfter?: string | null,
  ) {
    super(message);
  }
}
export class Client {
  constructor(private fetcher: typeof fetch) {}
  async request(api: string, path: string, options: RequestInit = {}, token?: string) {
    const response = await this.fetcher(`${apiURL(api)}${path}`, {
      ...options,
      redirect: 'error',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers },
    });
    if (!response.ok) {
      const parsed = (await response.json().catch(() => ({ error: {} }))) as any;
      throw new HttpError(
        response.status,
        parsed.error?.code ?? 'http_error',
        parsed.error?.message ?? `HTTP ${response.status}`,
        parsed.error?.current_rev,
        response.headers.get('Retry-After'),
      );
    }
    return response;
  }
  async json(
    state: Pick<State, 'api' | 'token'>,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) {
    const response = await this.request(
      state.api,
      path,
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
          },
      state.token || undefined,
    );
    return (await response.json()) as any;
  }
}
