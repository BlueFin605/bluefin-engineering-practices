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

/**
 * @param {{site: string, fetch?: typeof fetch, getAuth: () => string | Promise<string>}} opts
 */
export function createJiraClient({ site, fetch: f = globalThis.fetch, getAuth }) {
  const base = site.replace(/\/+$/, '');

  /**
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   * @returns {Promise<any>}
   */
  async function request(method, path, body) {
    const res = await f(`${base}${path}`, {
      method,
      headers: {
        Authorization: await getAuth(),
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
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
    updateIssue: (/** @type {string} */ key, /** @type {object} */ fields) =>
      request('PUT', `/rest/api/3/issue/${encodeURIComponent(key)}`, { fields }),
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
    search: (/** @type {string} */ jql) => request('GET', `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}`),
  };
}
