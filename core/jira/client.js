// Thin Jira Cloud REST client over an injected fetch. Errors carry Jira's own
// messages only, never headers or credentials.

/**
 * @param {unknown} body
 * @returns {string}
 */
function jiraMessage(body) {
  if (body && typeof body === 'object') {
    const b = /** @type {any} */ (body);
    const parts = [...(b.errorMessages ?? []), ...Object.entries(b.errors ?? {}).map(([k, v]) => `${k}: ${v}`)];
    if (parts.length > 0) return parts.join('; ');
  }
  return 'no error detail returned';
}

/** Per-request timeout: a hung Jira call must not run a hook past its own timeout. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/**
 * @param {{site: string, fetch?: typeof fetch, getAuth: () => string | Promise<string>, timeoutMs?: number}} opts
 */
export function createJiraClient({ site, fetch: f = globalThis.fetch, getAuth, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
  const base = site.replace(/\/+$/, '');

  /**
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   * @returns {Promise<any>}
   */
  async function request(method, path, body) {
    const headers = {
      Authorization: await getAuth(),
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    };
    /** @type {Response} */
    let res;
    /** @type {string} */
    let text;
    try {
      res = await f(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new Error(`Jira ${method} ${path} timed out after ${Math.round(timeoutMs / 1000)}s`, { cause: err });
      }
      throw err;
    }
    /** @type {unknown} */
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) throw new Error(`Jira ${method} ${path} failed (${res.status}): ${jiraMessage(data)}`);
    return data;
  }

  return {
    request,
    createIssue: (/** @type {object} */ fields) => request('POST', '/rest/api/3/issue', { fields }),
    updateIssue: (/** @type {string} */ key, /** @type {object} */ fields, /** @type {object} */ update = undefined) =>
      request('PUT', `/rest/api/3/issue/${encodeURIComponent(key)}`, update ? { fields, update } : { fields }),
    addComment: (/** @type {string} */ key, /** @type {object} */ adfBody) =>
      request('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: adfBody }),
    getStatus: async (/** @type {string} */ key) => {
      const data = await request('GET', `/rest/api/3/issue/${encodeURIComponent(key)}?fields=status`);
      return /** @type {string|undefined} */ (data?.fields?.status?.name);
    },
    getTransitions: async (/** @type {string} */ key) => {
      const data = await request('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`);
      return /** @type {Array<{id: string, name: string, to?: {name?: string}}>} */ (data?.transitions ?? []);
    },
    transition: (/** @type {string} */ key, /** @type {string} */ id) =>
      request('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id } }),
    search: (/** @type {string} */ jql, /** @type {string[]} */ fields = []) =>
      request('GET', `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&maxResults=100${fields.length > 0 ? `&fields=${encodeURIComponent(fields.join(','))}` : ''}`),
  };
}
