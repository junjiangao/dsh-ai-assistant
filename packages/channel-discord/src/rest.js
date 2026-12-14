// Only fixed Discord REST origins. Do not include URLs, request bodies, tokens or raw
// network errors in diagnostics (interaction callback URLs contain a credential).
const API = 'https://discord.com/api/v10';
/** @param {unknown} id @returns {id is string} */
export function isId(id) { return typeof id === 'string' && /^[1-9]\d{0,19}$/u.test(id); }

/** @param {string} token @param {typeof fetch} [request] */
export function createRest(token, request = fetch) {
  /** @param {string} method @param {string} path @param {unknown} [body] @param {boolean} [auth] @param {AbortSignal} [signal] */
  return async (method, path, body, auth = true, signal) => {
    const deadline = AbortSignal.timeout(10000);
    let res;
    try {
      const multipart = body instanceof FormData;
      res = await request(API + path, { method, redirect:'error',
        headers:{ ...(auth ? {Authorization:'Bot '+token} : {}), ...(body === undefined || multipart ? {} : {'Content-Type':'application/json'}) },
        ...(body === undefined ? {} : {body:multipart ? body : JSON.stringify(body)}), signal: signal ? AbortSignal.any([signal,deadline]) : deadline });
    } catch { throw Object.assign(new Error('Discord HTTP 连接失败或超时'), {published:'unknown'}); }
    if (res.status === 204) return;
    /** @type {any} Discord responses are narrowed by each route. */
    const data = await res.json().catch(()=>null);
    if (res.status === 429) {
      const sec = Number(data?.retry_after ?? res.headers.get('retry-after') ?? 1);
      throw Object.assign(new Error('Discord 暂时限流'), {published:'no', retryAfterMs: Number.isFinite(sec) ? Math.max(200, Math.ceil(sec*1000)) : 1000});
    }
    if (!res.ok) throw Object.assign(new Error('Discord HTTP '+res.status), {status:res.status, published:res.status >= 400 && res.status < 500 ? 'no' : 'unknown'});
    return data;
  };
}
