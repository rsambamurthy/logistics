// Single API client used by every page.
async function request(method, url, body, isForm) {
  // X-Requested-With marks the call as Quayly's own: the server refuses writes without it (cross-site request forgery).
  const opts = { method, credentials: 'same-origin', headers: { 'X-Requested-With': 'fetch' } };
  if (body !== undefined) {
    if (isForm) opts.body = body;
    else {
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
  }
  const res = await fetch(`/api${url}`, opts);
  if (res.ok) sessionStorage.removeItem('aq.reloaded');
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) {
    // A page loaded before an update can miss what the server now expects: load the new version once.
    if (res.status === 403 && data?.code === 'CSRF' && !sessionStorage.getItem('aq.reloaded')) {
      sessionStorage.setItem('aq.reloaded', '1');
      window.location.reload();
    }
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    if (res.status === 401 && !url.startsWith('/session') && !url.startsWith('/login')) window.dispatchEvent(new Event('aq:logout'));
    throw err;
  }
  return data;
}

export const api = {
  get: (u) => request('GET', u),
  post: (u, b = {}) => request('POST', u, b),
  put: (u, b = {}) => request('PUT', u, b),
  del: (u) => request('DELETE', u),
  form: (u, fd) => request('POST', u, fd, true),
};
