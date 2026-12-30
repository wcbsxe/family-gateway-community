// Auth refresh (navigator.locks + single-flight coalescing + identity/session guards + 429 Retry-After + 409 AUTH_REFRESH_RACE/AUTH_SESSION_MISMATCH),
// Member API, WebAuthn Device API, Admin BFF API, and New API v1.0.0-rc.52 REST + SSE Playground wrappers.

import {
  state,
  clearRevealedKeys,
  syncRevealedKeysOwner,
  captureSensitiveContext,
  registerSensitiveRequest,
  commitRevealedKey,
  getCurrentAuthOwner,
} from './state.js';

export const SESSION_CHANGED_CODE = 'SESSION_CHANGED';
export const MAX_UPSTREAM_PAGE_SIZE = 100;
export const DEFAULT_LOGOUT_TIMEOUT_MS = 8000;
export const ERROR_CODES = Object.freeze({
  SESSION_CHANGED: SESSION_CHANGED_CODE,
  AUTH_SESSION_MISMATCH: 'AUTH_SESSION_MISMATCH',
  AUTH_REFRESH_RACE: 'AUTH_REFRESH_RACE',
  TOKEN_SNAPSHOT_UNAVAILABLE: 'TOKEN_SNAPSHOT_UNAVAILABLE',
  REQUEST_STALE: 'REQUEST_STALE',
  SENSITIVE_CACHE_STALE: 'SENSITIVE_CACHE_STALE',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
});

const NATIVE_SIGNIN_FALLBACK_URL = '/sign-in?ui=native';
const MAX_BATCH_KEY_IDS = 100;
const ALREADY_EXPIRED_CODES = new Set([
  'AUTH_UNAUTHORIZED',
  'AUTH_TOKEN_EXPIRED',
  'AUTH_SESSION_REVOKED',
  'AUTH_SESSION_NOT_FOUND',
]);

export class ApiError extends Error {
  constructor(status, message, data = null, code = '') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
    const resolvedCode = String(code || data?.code || data?.error?.code || '').trim();
    if (resolvedCode) {
      this.code = resolvedCode;
    }
  }
}

export function isSessionChangedError(err) {
  return Boolean(
    err &&
    (err.code === SESSION_CHANGED_CODE || err.data?.code === SESSION_CHANGED_CODE)
  );
}

function makeSessionChangedError(message, details = {}) {
  const data = { code: SESSION_CHANGED_CODE, ...details };
  return new ApiError(
    409,
    message || '当前登录账号或会话已变化，请重新登录',
    data,
    SESSION_CHANGED_CODE
  );
}

function makeAbortError(reason) {
  if (reason && typeof reason === 'object' && reason.name === 'AbortError') return reason;
  return new DOMException(typeof reason === 'string' && reason ? reason : 'Aborted', 'AbortError');
}

function isAbortError(err) {
  return Boolean(err && err.name === 'AbortError');
}

function getSessionUserId(session) {
  const raw = session?.user?.id;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function getSessionSid(session) {
  return String(
    session?.session?.sid ||
    session?.session_id ||
    session?.sid ||
    ''
  ).trim();
}

function clearAuthStateOnMismatch() {
  state.session = null;
  state.authSessionId = '';
  state.authEpoch += 1;
  clearRevealedKeys();
}

export function backoffSecondsRemaining() {
  return Math.max(0, Math.ceil((state.refreshAfter - Date.now()) / 1000));
}

function recordRetryAfter(response) {
  const retry = response?.headers?.get?.('Retry-After');
  const until = retry && /^\d+$/.test(retry)
    ? Date.now() + Number(retry) * 1000
    : Date.parse(retry);
  state.refreshAfter = Number.isFinite(until) && until > Date.now()
    ? until
    : Date.now() + 60000;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError(signal.reason));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal.reason));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError(signal.reason));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeAbortError(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function linkAbortController(parentSignal, timeoutMs = 0) {
  const ctrl = new AbortController();
  let timedOut = false;
  let timer = null;
  const onParentAbort = () => {
    if (!ctrl.signal.aborted) ctrl.abort(makeAbortError(parentSignal?.reason));
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      ctrl.abort(makeAbortError(parentSignal.reason));
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      if (!ctrl.signal.aborted) ctrl.abort(new DOMException('Timeout', 'AbortError'));
    }, timeoutMs);
  }
  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    parentSignal?.removeEventListener?.('abort', onParentAbort);
  };
  return {
    controller: ctrl,
    cleanup,
    didTimeout: () => timedOut,
  };
}

// Pure extractor aligned with New API v1.0.0-rc.52: data.session.sid primary, with legacy & header fallbacks.
export function extractSessionId(body, response) {
  const fromBody =
    body?.data?.session?.sid ||
    body?.session?.sid ||
    body?.data?.session_id ||
    body?.data?.sid ||
    body?.session_id ||
    body?.sid ||
    '';
  const fromHeader = response?.headers?.get?.('X-Auth-Session') || '';
  return String(fromBody || fromHeader || '').trim();
}

export function authHeaders(session = state.session, extra = {}) {
  if (!session) return { ...extra };
  const uid = getSessionUserId(session);
  const base = {};
  if (session.access_token) base.Authorization = 'Bearer ' + session.access_token;
  if (uid !== null) base['New-Api-User'] = String(uid);
  return { ...base, ...extra };
}

let inflightRefresh = null;
const sessionRefreshMeta = new WeakMap();

function verifyRefreshedAgainstExpected(session, expectedUserId, expectedSid) {
  const nextUserId = getSessionUserId(session);
  const meta = session && typeof session === 'object' ? sessionRefreshMeta.get(session) : null;
  const nextSid = meta
    ? meta.confirmedSid
    : String(state.authSessionId || getSessionSid(session) || '').trim();
  if (expectedUserId !== null && nextUserId !== expectedUserId) {
    return { ok: false, reason: 'USER_ID_CHANGED', expectedUserId, actualUserId: nextUserId };
  }
  if (expectedSid && nextSid && nextSid !== expectedSid) {
    return { ok: false, reason: 'SESSION_ID_CHANGED', expectedSid, actualSid: nextSid };
  }
  return { ok: true, userId: nextUserId, sid: nextSid };
}

export async function refreshAuthSession(gen = state.generation, signal, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const startEpoch = state.authEpoch;
  const expectedUserId = options.expectedUserId !== undefined && options.expectedUserId !== null
    ? (Number.isSafeInteger(Number(options.expectedUserId)) && Number(options.expectedUserId) > 0 ? Number(options.expectedUserId) : null)
    : getSessionUserId(state.session);
  const expectedSid = String(
    options.expectedSid !== undefined && options.expectedSid !== ''
      ? options.expectedSid
      : (state.authSessionId || getSessionSid(state.session) || '')
  ).trim();
  const failedAccessToken = typeof options.failedAccessToken === 'string' ? options.failedAccessToken : '';

  if (signal?.aborted) {
    throw makeAbortError(signal.reason);
  }

  // Fast path: another concurrent call already rotated the token for this session.
  if (failedAccessToken && state.session?.access_token && state.session.access_token !== failedAccessToken) {
    const check = verifyRefreshedAgainstExpected(state.session, expectedUserId, expectedSid);
    if (!check.ok) {
      throw makeSessionChangedError('当前登录账号或会话已发生变化，请重新登录', { ...check, staleOperation: true });
    }
    return state.session;
  }

  const key = `${gen}:${startEpoch}:${expectedUserId ?? ''}:${expectedSid}`;
  if (inflightRefresh && inflightRefresh.key === key) {
    const shared = inflightRefresh;
    shared.waiters += 1;
    let released = false;
    const onWaiterAbort = () => {
      if (released) return;
      released = true;
      shared.waiters = Math.max(0, shared.waiters - 1);
      if (shared.waiters === 0 && !shared.controller.signal.aborted) {
        shared.controller.abort(makeAbortError(signal?.reason));
      }
    };
    signal?.addEventListener?.('abort', onWaiterAbort, { once: true });
    try {
      return await raceWithAbort(shared.promise, signal);
    } finally {
      signal?.removeEventListener?.('abort', onWaiterAbort);
      if (!released) {
        released = true;
        shared.waiters = Math.max(0, shared.waiters - 1);
      }
    }
  }

  if (backoffSecondsRemaining() > 0) {
    throw new ApiError(429, '登录刷新过于频繁，请稍后再试');
  }

  const sharedCtrl = new AbortController();
  const sharedEntry = {
    key,
    controller: sharedCtrl,
    waiters: 1,
    promise: null,
  };

  const doRefresh = async () => {
    if (gen !== state.generation || startEpoch !== state.authEpoch) return null;
    if (failedAccessToken && state.session?.access_token && state.session.access_token !== failedAccessToken) {
      const check = verifyRefreshedAgainstExpected(state.session, expectedUserId, expectedSid);
      if (!check.ok) {
        throw makeSessionChangedError('当前登录账号或会话已发生变化，请重新登录', { ...check, staleOperation: true });
      }
      return state.session;
    }

    let raceRetries = 0;
    while (true) {
      if (gen !== state.generation || startEpoch !== state.authEpoch) return null;
      state.autoAfter = Date.now() + 90000;
      const reqHeaders = expectedSid ? { 'X-Auth-Session': expectedSid } : undefined;
      const res = await fetch('/api/user/auth/refresh', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        ...(reqHeaders ? { headers: reqHeaders } : {}),
        signal: sharedCtrl.signal,
      });
      if (res.status === 429) {
        recordRetryAfter(res);
        throw new ApiError(429, '登录刷新过于频繁，请稍后再试');
      }
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (res.status === 409) {
        const errCode = String(body?.code || body?.error?.code || '').trim();
        const errHint = errCode || String(body?.message || '');
        if (/AUTH_SESSION_MISMATCH/i.test(errHint)) {
          // Never strip X-Auth-Session and retry on explicit mismatch.
          if (gen === state.generation && startEpoch === state.authEpoch) {
            clearAuthStateOnMismatch();
          }
          throw makeSessionChangedError('登录会话已变化，请重新登录', {
            reason: ERROR_CODES.AUTH_SESSION_MISMATCH,
            upstreamCode: ERROR_CODES.AUTH_SESSION_MISMATCH,
            staleOperation: false,
          });
        }
        if (/AUTH_REFRESH_RACE/i.test(errHint)) {
          if (raceRetries < 2) {
            raceRetries += 1;
            const delay = Number.isFinite(options.raceDelayMs) && options.raceDelayMs >= 0
              ? options.raceDelayMs
              : 140 + Math.floor(Math.random() * 140) * raceRetries;
            await sleep(delay, sharedCtrl.signal);
            continue;
          }
          throw new ApiError(
            409,
            body?.message || '登录态正在同步，请稍后重试',
            body,
            ERROR_CODES.AUTH_REFRESH_RACE
          );
        }
        throw new ApiError(
          409,
          body?.message || '登录会话冲突，请稍后重试',
          body,
          errCode || 'HTTP_409'
        );
      }
      if (!res.ok) {
        throw new ApiError(
          res.status,
          body?.message || '未登录或会话已失效',
          body,
          body?.code || body?.error?.code || ''
        );
      }
      if (gen !== state.generation || startEpoch !== state.authEpoch) return null;
      const nextUserId = getSessionUserId(body?.data);
      if (!body?.success || !body?.data?.access_token || nextUserId === null) {
        throw new ApiError(401, '请先登录 New API');
      }
      const nextSid = extractSessionId(body, res);
      if (
        (expectedUserId !== null && nextUserId !== expectedUserId) ||
        (expectedSid && nextSid && nextSid !== expectedSid)
      ) {
        if (gen === state.generation && startEpoch === state.authEpoch) {
          clearAuthStateOnMismatch();
        }
        throw makeSessionChangedError('当前登录账号或会话已发生变化，请重新登录', {
          reason: expectedUserId !== null && nextUserId !== expectedUserId
            ? 'USER_ID_CHANGED'
            : 'SESSION_ID_CHANGED',
          expectedUserId,
          actualUserId: nextUserId,
          staleOperation: false,
        });
      }
      const prevOwnerId = getSessionUserId(state.session);
      if (prevOwnerId !== null && prevOwnerId !== nextUserId) {
        clearRevealedKeys();
      }
      // Always overwrite authSessionId with this response's SID (clearing stale cache if omitted).
      state.authSessionId = nextSid;
      sessionRefreshMeta.set(body.data, {
        confirmedSid: nextSid,
        userId: nextUserId,
        accessToken: String(body.data.access_token || ''),
      });
      state.session = body.data;
      syncRevealedKeysOwner();
      return body.data;
    }
  };

  const run = () => {
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      return navigator.locks.request('new-api:auth-refresh', { signal: sharedCtrl.signal }, doRefresh);
    }
    return doRefresh();
  };

  sharedEntry.promise = run().finally(() => {
    if (inflightRefresh === sharedEntry) inflightRefresh = null;
  });
  inflightRefresh = sharedEntry;

  let releasedFirst = false;
  const onFirstAbort = () => {
    if (releasedFirst) return;
    releasedFirst = true;
    sharedEntry.waiters = Math.max(0, sharedEntry.waiters - 1);
    if (sharedEntry.waiters === 0 && !sharedCtrl.signal.aborted) {
      sharedCtrl.abort(makeAbortError(signal?.reason));
    }
  };
  signal?.addEventListener?.('abort', onFirstAbort, { once: true });
  try {
    return await raceWithAbort(sharedEntry.promise, signal);
  } finally {
    signal?.removeEventListener?.('abort', onFirstAbort);
    if (!releasedFirst) {
      releasedFirst = true;
      sharedEntry.waiters = Math.max(0, sharedEntry.waiters - 1);
    }
  }
}

async function requestJson(url, opts = {}, retryOn401 = true) {
  const gen = state.generation;
  const epoch = state.authEpoch;
  const origSession = state.session;
  if (!origSession) {
    throw new ApiError(401, '请先登录 New API');
  }
  const origUserId = getSessionUserId(origSession);
  const origSid = String(state.authSessionId || getSessionSid(origSession) || '').trim();
  const origToken = String(origSession.access_token || '');
  const method = String(opts.method || 'GET').toUpperCase();
  const isReadMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  const makeHeaders = (session) => authHeaders(
    session,
    opts.body !== undefined
      ? { 'Content-Type': 'application/json', ...(opts.headers || {}) }
      : (opts.headers || {})
  );
  const fetchOpts = {
    method,
    headers: makeHeaders(origSession),
    cache: 'no-store',
    redirect: 'error',
    ...(opts.credentials ? { credentials: opts.credentials } : {}),
    signal: opts.signal,
  };
  if (opts.body !== undefined) {
    fetchOpts.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  let res = await fetch(url, fetchOpts);
  if (res.status === 401 && retryOn401) {
    if (gen !== state.generation) {
      if (state.session && origUserId !== null && getSessionUserId(state.session) !== origUserId) {
        throw makeSessionChangedError('当前登录账号已变化，原操作已取消', {
          reason: 'USER_ID_CHANGED',
          expectedUserId: origUserId,
          actualUserId: getSessionUserId(state.session),
          staleOperation: true,
        });
      }
      throw new ApiError(499, '请求已取消', { code: ERROR_CODES.REQUEST_STALE }, ERROR_CODES.REQUEST_STALE);
    }
    if (epoch !== state.authEpoch) {
      if (state.session && origUserId !== null && getSessionUserId(state.session) !== origUserId) {
        throw makeSessionChangedError('当前登录账号已变化，原操作已取消', {
          reason: 'USER_ID_CHANGED',
          expectedUserId: origUserId,
          actualUserId: getSessionUserId(state.session),
          staleOperation: true,
        });
      }
      throw new ApiError(401, '会话已退出或已更新，请重试');
    }
    const refreshed = await refreshAuthSession(gen, opts.signal, {
      expectedUserId: origUserId,
      expectedSid: origSid,
      failedAccessToken: origToken,
    });
    if (!refreshed || !state.session) {
      if (gen !== state.generation) {
        throw new ApiError(499, '请求已取消', { code: ERROR_CODES.REQUEST_STALE }, ERROR_CODES.REQUEST_STALE);
      }
      throw new ApiError(401, '未登录或会话已失效');
    }
    if (gen !== state.generation || epoch !== state.authEpoch) {
      if (state.session && origUserId !== null && getSessionUserId(state.session) !== origUserId) {
        throw makeSessionChangedError('刷新后账号已变化，已阻止重放原操作', {
          reason: 'USER_ID_CHANGED',
          expectedUserId: origUserId,
          actualUserId: getSessionUserId(state.session),
          staleOperation: true,
        });
      }
      throw new ApiError(499, '请求已取消', { code: ERROR_CODES.REQUEST_STALE }, ERROR_CODES.REQUEST_STALE);
    }
    const nextUserId = getSessionUserId(state.session);
    const nextToken = String(state.session?.access_token || '');
    const refreshMeta = refreshed && typeof refreshed === 'object' ? sessionRefreshMeta.get(refreshed) : null;
    const confirmedSid = refreshMeta && refreshMeta.accessToken === nextToken
      ? refreshMeta.confirmedSid
      : '';
    if (origUserId !== null && nextUserId !== origUserId) {
      throw makeSessionChangedError('刷新后账号已变化，已阻止重放原操作', {
        reason: 'USER_ID_CHANGED',
        expectedUserId: origUserId,
        actualUserId: nextUserId,
        staleOperation: false,
      });
    }
    if (origSid && confirmedSid && confirmedSid !== origSid) {
      throw makeSessionChangedError('刷新后会话已变化，已阻止重放原操作', {
        reason: 'SESSION_ID_CHANGED',
        staleOperation: false,
      });
    }
    if (!isReadMethod) {
      if (origUserId === null || nextUserId !== origUserId) {
        throw makeSessionChangedError('无法确认原账号身份，已阻止重放写操作', {
          reason: 'USER_ID_CHANGED',
          staleOperation: false,
        });
      }
      if (!origSid) {
        throw makeSessionChangedError('缺少原会话标识，已阻止重放写操作', {
          reason: 'ORIG_SESSION_ID_MISSING',
          staleOperation: false,
        });
      }
      if (!confirmedSid || confirmedSid !== origSid) {
        throw makeSessionChangedError('无法确认原登录会话未变化，已阻止重放写操作', {
          reason: confirmedSid ? 'SESSION_ID_CHANGED' : 'SESSION_ID_UNCONFIRMED',
          staleOperation: false,
        });
      }
      if (!nextToken || nextToken === origToken) {
        throw new ApiError(401, '会话未能刷新到有效令牌，已阻止重放写操作');
      }
    }
    fetchOpts.headers = makeHeaders(state.session);
    res = await fetch(url, fetchOpts);
  }
  let body = null;
  let jsonParsed = false;
  try {
    body = await res.json();
    jsonParsed = body !== null && typeof body === 'object';
  } catch {
    body = null;
    jsonParsed = false;
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body?.error?.message || body?.error || body?.message || body?.detail || '请求失败（HTTP ' + res.status + '）',
      body || {},
      body?.code || body?.error?.code || ''
    );
  }
  if (opts.requireNewApiEnvelope) {
    if (!jsonParsed || Array.isArray(body)) {
      throw new ApiError(
        502,
        '服务端返回异常响应，无法确认操作结果，请刷新核对且勿盲目重试',
        { code: ERROR_CODES.INVALID_RESPONSE, httpStatus: res.status },
        ERROR_CODES.INVALID_RESPONSE
      );
    }
    if (body.success === false) {
      throw new ApiError(
        400,
        body.message || body.error?.message || body.error || '操作未成功',
        body,
        body.code || body.error?.code || ''
      );
    }
    if (body.success !== true) {
      throw new ApiError(
        502,
        '服务端返回缺少成功确认标志，无法确认操作结果，请刷新核对且勿盲目重试',
        { code: ERROR_CODES.INVALID_RESPONSE, httpStatus: res.status },
        ERROR_CODES.INVALID_RESPONSE
      );
    }
    return body;
  }
  return jsonParsed ? body : {};
}

async function requestNewApi(url, opts = {}, retryOn401 = true) {
  return requestJson(
    url,
    { credentials: 'same-origin', ...opts, requireNewApiEnvelope: true },
    retryOn401
  );
}

function buildQuery(params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? '?' + s : '';
}

export function toUpstreamPage(page = 0) {
  const n = Number(page);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.floor(n) + 1;
}

export function clampPageSize(size = 20, fallback = 20) {
  const raw = Number(size);
  const base = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
  return Math.max(1, Math.min(MAX_UPSTREAM_PAGE_SIZE, base));
}

function normalizePagedData(body, requestedPage = 0, requestedSize = 20) {
  const safePage = Number.isFinite(Number(requestedPage)) && Number(requestedPage) > 0
    ? Math.floor(Number(requestedPage))
    : 0;
  const safeSize = clampPageSize(requestedSize, 20);
  const data = body?.data;
  if (Array.isArray(data)) {
    return { items: data, total: data.length, page: safePage, size: safeSize };
  }
  if (data && typeof data === 'object') {
    const items = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.list)
        ? data.list
        : Array.isArray(data.data)
          ? data.data
          : [];
    const total = Number.isFinite(Number(data.total)) ? Number(data.total) : items.length;
    const rawPageSize = Number(data.page_size ?? data.size);
    const outSize = Number.isFinite(rawPageSize) && rawPageSize > 0
      ? Math.floor(rawPageSize)
      : safeSize;
    const rawPage = Number(data.page);
    const outPage = Number.isFinite(rawPage) && rawPage >= 1
      ? Math.floor(rawPage) - 1
      : safePage;
    return { items, total, page: outPage, size: outSize };
  }
  return { items: [], total: 0, page: safePage, size: safeSize };
}

// ---------- New API v1 Public Status, Login & Logout ----------
export function isLoginVerificationChallenge(payload) {
  const d = payload?.data && typeof payload.data === 'object' ? payload.data : payload;
  return Boolean(d && (d.require_verification === true || d.require_2fa === true));
}

export async function fetchSiteStatus(signal) {
  const res = await fetch('/api/status', {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  let body = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  if (!res.ok) {
    throw new ApiError(res.status, body.message || '无法获取站点状态', body);
  }
  const data = body?.data && typeof body.data === 'object' ? body.data : body;
  state.siteStatus = data;
  return data;
}

export async function loginNewApi({ username, password, turnstile = '' }, signal) {
  const startGen = state.generation;
  const startEpoch = state.authEpoch;
  const suffix = turnstile ? '?turnstile=' + encodeURIComponent(turnstile) : '';
  const res = await fetch('/api/user/login' + suffix, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: String(username || '').trim(), password: String(password || '') }),
    signal,
  });
  let body = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  if (!res.ok || body?.success === false) {
    throw new ApiError(
      res.status || 400,
      body?.message || body?.error || '用户名或密码不正确',
      body,
      body?.code || body?.error?.code || ''
    );
  }
  const data = body?.data && typeof body.data === 'object' ? body.data : body;
  if (isLoginVerificationChallenge(data)) {
    // Pending verification challenge: never write session/SID, never trigger refresh, never expose flow_token.
    return {
      require_verification: true,
      ...(data.require_2fa === true ? { require_2fa: true } : {}),
      status: 'verification_required',
      expires_at: Number.isFinite(Number(data.expires_at)) ? Number(data.expires_at) : 0,
      methods: Array.isArray(data.methods) ? data.methods : [],
      native_fallback_url: NATIVE_SIGNIN_FALLBACK_URL,
    };
  }
  if (!data?.access_token || getSessionUserId(data) === null) {
    throw new ApiError(502, '登录响应缺少有效会话信息');
  }
  if (startGen !== state.generation || startEpoch !== state.authEpoch) {
    throw new ApiError(499, '登录状态已变化，已忽略过期登录响应', { code: ERROR_CODES.REQUEST_STALE }, ERROR_CODES.REQUEST_STALE);
  }
  state.authEpoch += 1;
  clearRevealedKeys();
  state.authSessionId = extractSessionId(body, res);
  state.session = data;
  syncRevealedKeysOwner();
  return data;
}

export async function logoutNewApi(signalOrOpts, extraOpts = {}) {
  let parentSignal;
  let timeoutMs = DEFAULT_LOGOUT_TIMEOUT_MS;
  if (signalOrOpts && typeof signalOrOpts === 'object' && 'aborted' in signalOrOpts) {
    parentSignal = signalOrOpts;
    if (extraOpts && Number.isFinite(Number(extraOpts.timeoutMs)) && Number(extraOpts.timeoutMs) > 0) {
      timeoutMs = Number(extraOpts.timeoutMs);
    }
  } else if (signalOrOpts && typeof signalOrOpts === 'object') {
    parentSignal = signalOrOpts.signal;
    if (Number.isFinite(Number(signalOrOpts.timeoutMs)) && Number(signalOrOpts.timeoutMs) > 0) {
      timeoutMs = Number(signalOrOpts.timeoutMs);
    }
  } else if (extraOpts && Number.isFinite(Number(extraOpts.timeoutMs)) && Number(extraOpts.timeoutMs) > 0) {
    timeoutMs = Number(extraOpts.timeoutMs);
  }

  // Snapshot then immediately invalidate local auth so late refresh/login/key responses cannot resurrect it.
  const sessionSnapshot = state.session;
  const sidSnapshot = String(state.authSessionId || getSessionSid(sessionSnapshot) || '').trim();
  state.authEpoch += 1;
  state.generation += 1;
  state.session = null;
  state.authSessionId = '';
  clearRevealedKeys();
  if (inflightRefresh && !inflightRefresh.controller.signal.aborted) {
    try {
      inflightRefresh.controller.abort(new DOMException('Logged out', 'AbortError'));
    } catch {
      // ignore
    }
  }

  const headers = authHeaders(sessionSnapshot, sidSnapshot ? { 'X-Auth-Session': sidSnapshot } : {});
  const { controller, cleanup, didTimeout } = linkAbortController(parentSignal, timeoutMs);
  let res;
  let body = null;
  let parsedOk = false;
  try {
    try {
      res = await fetch('/api/user/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers,
        signal: controller.signal,
      });
    } catch {
      return {
        status: 'unconfirmed',
        ok: false,
        httpStatus: 0,
        reason: didTimeout() ? 'timeout' : (controller.signal.aborted ? 'aborted' : 'network_error'),
      };
    }

    try {
      body = await raceWithAbort(res.json(), controller.signal);
      parsedOk = body !== null && typeof body === 'object';
    } catch {
      if (controller.signal.aborted) {
        try {
          res.body?.cancel?.()?.catch?.(() => {});
        } catch {
          // ignore cancel errors
        }
        return {
          status: 'unconfirmed',
          ok: false,
          httpStatus: res.status || 0,
          reason: didTimeout() ? 'timeout' : 'aborted',
        };
      }
      body = null;
      parsedOk = false;
    }
  } finally {
    cleanup();
  }
  const bodyCode = parsedOk ? String(body.code || body.error?.code || '').trim() : '';

  if (res.status === 401 || (parsedOk && ALREADY_EXPIRED_CODES.has(bodyCode))) {
    return {
      status: 'already_expired',
      ok: true,
      httpStatus: res.status,
      code: bodyCode,
    };
  }
  if (res.ok && parsedOk && body.success === true) {
    return {
      status: 'logged_out',
      ok: true,
      httpStatus: res.status,
      data: body.data ?? null,
    };
  }
  return {
    status: 'unconfirmed',
    ok: false,
    httpStatus: res.status,
    code: bodyCode,
    reason: !parsedOk ? 'invalid_json' : (res.ok ? 'business_failure' : 'http_error'),
  };
}

// ---------- New API v1 Tokens (/api/token/*) ----------
export async function fetchTokens({ page = 0, size = 20, keyword = '' } = {}, signal) {
  const safePage = Number.isFinite(Number(page)) && Number(page) > 0 ? Math.floor(Number(page)) : 0;
  const safeSize = clampPageSize(size, 20);
  const upstreamPage = toUpstreamPage(safePage);
  const kw = String(keyword || '').trim();
  if (kw) {
    try {
      const body = await requestNewApi('/api/token/search' + buildQuery({ keyword: kw, p: upstreamPage, size: safeSize }), { signal });
      return normalizePagedData(body, safePage, safeSize);
    } catch (err) {
      if (err?.status !== 404) throw err;
    }
  }
  const body = await requestNewApi('/api/token/' + buildQuery({ p: upstreamPage, size: safeSize }), { signal });
  return normalizePagedData(body, safePage, safeSize);
}

// Strict snapshot validation aligned with New API v1.0.0-rc.52 controller/token.go UpdateToken & model/token.go Token.Update.
// Required fields are unconditionally overwritten on PUT; optional rc.52 fields are type-checked only when present.
export function validateTokenSnapshot(existing, expectedId = null) {
  const fail = (reason, fields = []) => {
    throw new ApiError(
      502,
      '无法读取令牌完整配置，已取消保存以免覆盖高级设置；请前往原生页面修改',
      { code: ERROR_CODES.TOKEN_SNAPSHOT_UNAVAILABLE, reason, missingOrInvalid: fields },
      ERROR_CODES.TOKEN_SNAPSHOT_UNAVAILABLE
    );
  };
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    fail('SNAPSHOT_NOT_OBJECT');
  }
  const hasOwn = (k) => Object.hasOwn(existing, k);
  const bad = [];
  if (!hasOwn('id') || typeof existing.id !== 'number' || !Number.isSafeInteger(existing.id) || existing.id <= 0) {
    bad.push('id');
  } else if (expectedId !== null && existing.id !== expectedId) {
    fail('TOKEN_ID_MISMATCH', ['id']);
  }
  if (!hasOwn('name') || typeof existing.name !== 'string') bad.push('name');
  if (
    !hasOwn('expired_time') ||
    typeof existing.expired_time !== 'number' ||
    !Number.isSafeInteger(existing.expired_time) ||
    (existing.expired_time !== -1 && existing.expired_time < 0)
  ) {
    bad.push('expired_time');
  }
  if (
    !hasOwn('remain_quota') ||
    typeof existing.remain_quota !== 'number' ||
    !Number.isSafeInteger(existing.remain_quota) ||
    existing.remain_quota < 0
  ) {
    bad.push('remain_quota');
  }
  if (!hasOwn('unlimited_quota') || typeof existing.unlimited_quota !== 'boolean') bad.push('unlimited_quota');
  if (!hasOwn('model_limits_enabled') || typeof existing.model_limits_enabled !== 'boolean') bad.push('model_limits_enabled');
  if (!hasOwn('model_limits') || typeof existing.model_limits !== 'string') bad.push('model_limits');
  if (!hasOwn('allow_ips') || (existing.allow_ips !== null && typeof existing.allow_ips !== 'string')) bad.push('allow_ips');
  if (!hasOwn('group') || typeof existing.group !== 'string') bad.push('group');
  if (!hasOwn('cross_group_retry') || typeof existing.cross_group_retry !== 'boolean') bad.push('cross_group_retry');

  if (hasOwn('allow_user_quota_query') && existing.allow_user_quota_query !== undefined && typeof existing.allow_user_quota_query !== 'boolean') {
    bad.push('allow_user_quota_query');
  }
  if (hasOwn('auto_groups') && existing.auto_groups !== undefined) {
    const ag = existing.auto_groups;
    const validAg = ag === null || (Array.isArray(ag) && ag.every((g) => typeof g === 'string'));
    if (!validAg) bad.push('auto_groups');
  }
  if (hasOwn('user_id') && existing.user_id !== undefined) {
    if (typeof existing.user_id !== 'number' || !Number.isSafeInteger(existing.user_id) || existing.user_id <= 0) {
      bad.push('user_id');
    }
  }
  if (bad.length > 0) {
    fail('MISSING_OR_INVALID_FIELDS', bad);
  }
  return existing;
}

export async function fetchTokenById(id, signal) {
  const numId = Number(id);
  if (!Number.isSafeInteger(numId) || numId <= 0) {
    throw new ApiError(400, '无效的令牌编号');
  }
  const body = await requestNewApi('/api/token/' + encodeURIComponent(String(numId)), { signal });
  return validateTokenSnapshot(body?.data, numId);
}

// Pure lossless merge aligned with controller/token.go UpdateToken & model/token.go Token.Update (v1.0.0-rc.52).
// Distinguishes omitted keys from explicit "", 0, false, null, or []. Never includes key or server-computed fields.
export function buildMergedTokenUpdatePayload(existing, patch) {
  if (!patch || typeof patch !== 'object') {
    throw new ApiError(400, '无效的令牌更新参数');
  }
  const numId = Number(patch.id ?? existing?.id);
  if (!Number.isSafeInteger(numId) || numId <= 0) {
    throw new ApiError(
      400,
      '令牌编号不一致，已拒绝保存',
      { code: ERROR_CODES.TOKEN_SNAPSHOT_UNAVAILABLE },
      ERROR_CODES.TOKEN_SNAPSHOT_UNAVAILABLE
    );
  }
  validateTokenSnapshot(existing, numId);
  const has = (k) => Object.hasOwn(patch, k) && patch[k] !== undefined;
  const mergedGroup = has('group') ? String(patch.group ?? '') : existing.group;
  const payload = {
    id: numId,
    name: has('name') ? String(patch.name ?? '') : existing.name,
    expired_time: has('expired_time') ? Number(patch.expired_time) : existing.expired_time,
    remain_quota: has('remain_quota') ? Number(patch.remain_quota) : existing.remain_quota,
    unlimited_quota: has('unlimited_quota') ? Boolean(patch.unlimited_quota) : existing.unlimited_quota,
    model_limits_enabled: has('model_limits_enabled') ? Boolean(patch.model_limits_enabled) : existing.model_limits_enabled,
    model_limits: has('model_limits')
      ? (Array.isArray(patch.model_limits) ? patch.model_limits.join(',') : String(patch.model_limits ?? ''))
      : existing.model_limits,
    allow_ips: has('allow_ips')
      ? (patch.allow_ips === null ? null : String(patch.allow_ips))
      : existing.allow_ips,
    group: mergedGroup,
    // Family group isolation: never enable cross_group_retry outside 'auto'.
    cross_group_retry: mergedGroup === 'auto'
      ? (has('cross_group_retry') ? Boolean(patch.cross_group_retry) : existing.cross_group_retry)
      : false,
  };
  if (mergedGroup === 'auto') {
    if (has('auto_groups')) {
      const val = patch.auto_groups;
      if (val === null || val === '' || (Array.isArray(val) && val.length === 0)) {
        payload.auto_groups = null;
      } else if (Array.isArray(val)) {
        payload.auto_groups = val.map((g) => String(g)).filter(Boolean);
      } else {
        payload.auto_groups = null;
      }
    } else if (Array.isArray(existing.auto_groups)) {
      payload.auto_groups = [...existing.auto_groups];
    }
  }
  if (has('allow_user_quota_query')) {
    payload.allow_user_quota_query = Boolean(patch.allow_user_quota_query);
  } else if (typeof existing.allow_user_quota_query === 'boolean') {
    payload.allow_user_quota_query = existing.allow_user_quota_query;
  }
  return payload;
}

export async function createToken(payload, signal) {
  const body = await requestNewApi('/api/token/', {
    method: 'POST',
    body: payload,
    signal,
  });
  return body.data ?? body;
}

function assertUpdateTokenContextUnchanged({ startGen, startEpoch, startUserId, startSid, signal }) {
  if (signal?.aborted) {
    throw makeAbortError(signal.reason);
  }
  const curSession = state.session;
  const curUserId = getSessionUserId(curSession);
  const curSid = String(state.authSessionId || getSessionSid(curSession) || '').trim();
  if (!curSession || curUserId === null) {
    throw new ApiError(401, '登录已退出或失效，已取消保存', { code: ERROR_CODES.REQUEST_STALE }, ERROR_CODES.REQUEST_STALE);
  }
  if (curUserId !== startUserId) {
    throw makeSessionChangedError('当前登录账号已变化，已取消保存', {
      reason: 'USER_ID_CHANGED',
      expectedUserId: startUserId,
      actualUserId: curUserId,
      staleOperation: true,
    });
  }
  if (curSid !== startSid) {
    throw makeSessionChangedError('当前登录会话已变化，已取消保存', {
      reason: 'SESSION_ID_CHANGED',
      staleOperation: true,
    });
  }
  if (state.authEpoch !== startEpoch) {
    throw makeSessionChangedError('登录会话已重新建立，已取消保存', {
      reason: 'AUTH_EPOCH_CHANGED',
      staleOperation: true,
    });
  }
  if (state.generation !== startGen) {
    throw new ApiError(499, '页面状态已变化，已取消保存', { code: ERROR_CODES.REQUEST_STALE }, ERROR_CODES.REQUEST_STALE);
  }
}

export async function updateToken(patch, signal) {
  const numId = Number(patch?.id);
  if (!patch || typeof patch !== 'object' || !Number.isSafeInteger(numId) || numId <= 0) {
    throw new ApiError(400, '无效的令牌编号');
  }
  if (signal?.aborted) {
    throw makeAbortError(signal.reason);
  }
  const startUserId = getSessionUserId(state.session);
  if (!state.session || startUserId === null) {
    throw new ApiError(401, '请先登录 New API');
  }
  const ctx = {
    startGen: state.generation,
    startEpoch: state.authEpoch,
    startUserId,
    startSid: String(state.authSessionId || getSessionSid(state.session) || '').trim(),
    signal,
  };
  let existing;
  try {
    existing = await fetchTokenById(numId, signal);
  } catch (err) {
    if (isAbortError(err)) throw err;
    if (signal?.aborted) throw makeAbortError(signal.reason);
    if (isSessionChangedError(err)) {
      // Preserve original SESSION_CHANGED (e.g. AUTH_SESSION_MISMATCH where clearAuthStateOnMismatch
      // already cleared state.session to null) instead of overwriting it with REQUEST_STALE.
      throw err;
    }
    assertUpdateTokenContextUnchanged(ctx);
    if (err?.code === ERROR_CODES.REQUEST_STALE) throw err;
    throw new ApiError(
      err?.status || 502,
      '无法读取令牌完整配置，已取消保存以免覆盖高级设置；请前往原生页面修改',
      { code: ERROR_CODES.TOKEN_SNAPSHOT_UNAVAILABLE, causeStatus: err?.status || 0 },
      ERROR_CODES.TOKEN_SNAPSHOT_UNAVAILABLE
    );
  }
  assertUpdateTokenContextUnchanged(ctx);
  if (Object.hasOwn(existing, 'user_id') && existing.user_id !== undefined && existing.user_id !== startUserId) {
    throw new ApiError(
      502,
      '无法读取令牌完整配置，已取消保存以免覆盖高级设置；请前往原生页面修改',
      { code: ERROR_CODES.TOKEN_SNAPSHOT_UNAVAILABLE, reason: 'OWNER_MISMATCH' },
      ERROR_CODES.TOKEN_SNAPSHOT_UNAVAILABLE
    );
  }
  const merged = buildMergedTokenUpdatePayload(existing, patch);
  const body = await requestNewApi('/api/token/', {
    method: 'PUT',
    body: merged,
    signal,
  });
  return body.data ?? body;
}

export async function toggleTokenStatus(id, status, signal) {
  const body = await requestNewApi('/api/token/?status_only=true', {
    method: 'PUT',
    body: { id: Number(id), status: Number(status) },
    signal,
  });
  return body.data ?? body;
}

export async function deleteToken(id, signal) {
  const numId = Number(id);
  const body = await requestNewApi('/api/token/' + encodeURIComponent(String(id)), {
    method: 'DELETE',
    signal,
  });
  clearRevealedKeys(numId);
  return body.data ?? body;
}

function normalizeSk(raw) {
  const str = typeof raw === 'string' ? raw.trim() : '';
  if (!str) return '';
  return str.startsWith('sk-') ? str : 'sk-' + str;
}

function isSensitiveContextAlive(ctx) {
  if (!ctx || ctx.userId === null || !state.session) return false;
  if (state.generation !== ctx.generation) return false;
  if (state.authEpoch !== ctx.authEpoch) return false;
  if (state.revealedKeysVersion !== ctx.cacheVersion) return false;
  const owner = getCurrentAuthOwner();
  return owner.userId === ctx.userId && owner.sid === ctx.sid;
}

function makeStaleSensitiveError(ctx, signal) {
  if (signal?.aborted) return makeAbortError(signal.reason);
  if (state.session && getSessionUserId(state.session) !== ctx.userId) {
    return makeSessionChangedError('登录账号已变化，已丢弃旧令牌明文');
  }
  return new ApiError(
    499,
    '敏感缓存已清理，已丢弃过期明文响应',
    { code: ERROR_CODES.SENSITIVE_CACHE_STALE },
    ERROR_CODES.SENSITIVE_CACHE_STALE
  );
}

export async function revealTokenKey(id, signal) {
  if (!state.session) {
    throw new ApiError(401, '请先登录 New API');
  }
  const numId = Number(id);
  if (!Number.isSafeInteger(numId) || numId <= 0) {
    throw new ApiError(400, '无效的令牌编号');
  }
  const ctx = captureSensitiveContext([numId]);
  const { controller, cleanup } = linkAbortController(signal);
  const unregister = registerSensitiveRequest(controller, [numId]);
  let body;
  try {
    body = await requestNewApi(`/api/token/${encodeURIComponent(String(numId))}/key`, {
      method: 'POST',
      signal: controller.signal,
    });
  } finally {
    unregister();
    cleanup();
  }
  const raw = typeof body?.data === 'string' ? body.data : (body?.data?.key || body?.key || '');
  const key = normalizeSk(raw);
  if (!key) throw new ApiError(500, '未能获取令牌明文');
  if (!commitRevealedKey(ctx, numId, key)) {
    throw makeStaleSensitiveError(ctx, controller.signal);
  }
  return key;
}

function extractBatchKeyPairs(data) {
  const pairs = [];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    // New API v1.0.0-rc.52 GetTokenKeysBatch returns { data: { keys: { "<id>": "<fullKey>" } } }
    const mapSource = data.keys && typeof data.keys === 'object' && !Array.isArray(data.keys)
      ? data.keys
      : data;
    for (const [k, v] of Object.entries(mapSource)) {
      const id = Number(k);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const sk = normalizeSk(typeof v === 'string' ? v : v?.key);
      if (sk) pairs.push([id, sk]);
    }
  } else if (Array.isArray(data)) {
    for (const row of data) {
      const id = Number(row?.id);
      const sk = normalizeSk(row?.key);
      if (Number.isSafeInteger(id) && id > 0 && sk) {
        pairs.push([id, sk]);
      }
    }
  }
  return pairs;
}

export async function revealTokenKeysBatch(ids = [], signal) {
  const cleanIds = Array.from(new Set(
    (Array.isArray(ids) ? ids : [])
      .map((x) => Number(x))
      .filter((n) => Number.isSafeInteger(n) && n > 0)
  ));
  if (!cleanIds.length) return {};
  if (!state.session) {
    throw new ApiError(401, '请先登录 New API');
  }
  const ctx = captureSensitiveContext(cleanIds);
  const { controller, cleanup } = linkAbortController(signal);
  const unregister = registerSensitiveRequest(controller, cleanIds);
  const out = {};
  try {
    for (let i = 0; i < cleanIds.length; i += MAX_BATCH_KEY_IDS) {
      const chunk = cleanIds.slice(i, i + MAX_BATCH_KEY_IDS);
      const body = await requestNewApi('/api/token/batch/keys', {
        method: 'POST',
        body: { ids: chunk },
        signal: controller.signal,
      });
      if (!isSensitiveContextAlive(ctx)) {
        throw makeStaleSensitiveError(ctx, controller.signal);
      }
      const pairs = extractBatchKeyPairs(body?.data);
      for (const [id, sk] of pairs) {
        if (commitRevealedKey(ctx, id, sk)) {
          out[id] = sk;
        }
      }
    }
  } finally {
    unregister();
    cleanup();
  }
  return out;
}

// ---------- New API v1 Models (/api/user/models & /api/models/) ----------
export function normalizeModelEntry(raw) {
  if (typeof raw === 'string') {
    const name = raw.trim();
    if (!name) return null;
    return { id: name, model_name: name, name };
  }
  if (!raw || typeof raw !== 'object') return null;
  const rawRecordId = raw.record_id !== undefined && raw.record_id !== null && raw.record_id !== ''
    ? Number(raw.record_id)
    : (typeof raw.id === 'number' || (typeof raw.id === 'string' && /^\d+$/.test(raw.id.trim()))
      ? Number(raw.id)
      : null);
  const recordId = rawRecordId !== null && Number.isSafeInteger(rawRecordId) && rawRecordId > 0
    ? rawRecordId
    : null;
  const candidateName = [raw.model_name, raw.name, typeof raw.id === 'string' && !/^\d+$/.test(raw.id.trim()) ? raw.id : '']
    .find((v) => typeof v === 'string' && v.trim().length > 0);
  const modelName = candidateName ? candidateName.trim() : '';
  if (!modelName) return null;
  const normalized = { ...raw };
  normalized.id = modelName;
  normalized.model_name = modelName;
  if (recordId !== null) {
    normalized.record_id = recordId;
  } else {
    delete normalized.record_id;
  }
  if (Array.isArray(raw.supported_endpoints) && !Array.isArray(raw.supported_endpoint_types)) {
    normalized.supported_endpoint_types = raw.supported_endpoints;
  }
  return normalized;
}

export function normalizeModelList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const byId = new Map();
  for (const item of rawList) {
    const entry = normalizeModelEntry(item);
    if (!entry) continue;
    const prev = byId.get(entry.id);
    if (!prev) {
      byId.set(entry.id, entry);
      continue;
    }
    const merged = { ...prev, ...entry, id: entry.id, model_name: entry.model_name };
    if (merged.record_id === undefined && prev.record_id !== undefined) {
      merged.record_id = prev.record_id;
    }
    if (!merged.description && prev.description) merged.description = prev.description;
    if (!Array.isArray(merged.enable_groups) && Array.isArray(prev.enable_groups)) {
      merged.enable_groups = prev.enable_groups;
    }
    if (!Array.isArray(merged.supported_endpoints) && Array.isArray(prev.supported_endpoints)) {
      merged.supported_endpoints = prev.supported_endpoints;
    }
    if (!Array.isArray(merged.supported_endpoint_types) && Array.isArray(prev.supported_endpoint_types)) {
      merged.supported_endpoint_types = prev.supported_endpoint_types;
    }
    byId.set(entry.id, merged);
  }
  return Array.from(byId.values());
}

export async function fetchUserModels(signal) {
  const body = await requestNewApi('/api/user/models', { signal });
  const data = body?.data;
  if (Array.isArray(data)) {
    return normalizeModelList(data);
  }
  if (data && typeof data === 'object' && Array.isArray(data.items)) {
    return normalizeModelList(data.items);
  }
  return [];
}

async function fetchAdminModelsRawPage({ page = 0, size, page_size, keyword = '' } = {}, signal) {
  const safePage = Number.isFinite(Number(page)) && Number(page) > 0 ? Math.floor(Number(page)) : 0;
  const safeSize = clampPageSize(page_size ?? size ?? MAX_UPSTREAM_PAGE_SIZE, MAX_UPSTREAM_PAGE_SIZE);
  const kw = String(keyword || '').trim();
  const path = kw ? '/api/models/search' : '/api/models/';
  const body = await requestNewApi(
    path + buildQuery({ keyword: kw || undefined, p: toUpstreamPage(safePage), page_size: safeSize }),
    { signal }
  );
  const paged = normalizePagedData(body, safePage, safeSize);
  const hasExplicitTotal = Boolean(
    body?.data &&
    typeof body.data === 'object' &&
    !Array.isArray(body.data) &&
    body.data.total !== undefined &&
    body.data.total !== null &&
    Number.isFinite(Number(body.data.total))
  );
  return {
    items: paged.items,
    rawCount: paged.items.length,
    total: paged.total,
    hasExplicitTotal,
    page: paged.page,
    size: paged.size,
  };
}

export async function fetchAdminModels(opts = {}, signal) {
  const raw = await fetchAdminModelsRawPage(opts, signal);
  return {
    items: normalizeModelList(raw.items),
    total: raw.total,
    page: raw.page,
    size: raw.size,
  };
}

export async function fetchAllAdminModels({ keyword = '', pageSize = MAX_UPSTREAM_PAGE_SIZE, maxPages = 20 } = {}, signal) {
  const safeSize = clampPageSize(pageSize, MAX_UPSTREAM_PAGE_SIZE);
  const safeMaxPages = Math.max(1, Math.min(50, Math.floor(Number(maxPages) || 20)));
  const rawCollected = [];
  let total = 0;
  let hasExplicitTotal = false;
  let pagesLoaded = 0;
  let truncated = false;
  let rawSeenCount = 0;

  for (let page = 0; page < safeMaxPages; page += 1) {
    const res = await fetchAdminModelsRawPage({ page, page_size: safeSize, keyword }, signal);
    pagesLoaded += 1;
    if (res.hasExplicitTotal) {
      hasExplicitTotal = true;
      total = res.total;
    }
    if (res.rawCount === 0) {
      if (hasExplicitTotal && total > 0 && rawSeenCount < total) {
        truncated = true;
      }
      break;
    }
    rawCollected.push(...res.items);
    rawSeenCount += res.rawCount;
    if (hasExplicitTotal && total > 0 && rawSeenCount >= total) break;
    if (res.rawCount < res.size) {
      if (hasExplicitTotal && total > 0 && rawSeenCount < total) {
        truncated = true;
      }
      break;
    }
    if (page === safeMaxPages - 1) {
      truncated = hasExplicitTotal && total > 0 ? rawSeenCount < total : true;
    }
  }
  const items = normalizeModelList(rawCollected);
  return { items, total: hasExplicitTotal ? total : items.length, pagesLoaded, truncated };
}

export async function fetchUserGroups(signal) {
  const body = await requestNewApi('/api/user/self/groups', { signal });
  return body?.data || {};
}

// ---------- New API v1 Logs (/api/log/self & /api/log/) ----------
export async function fetchLogs({
  admin = false,
  page = 0,
  size,
  page_size,
  type = 0,
  model_name = '',
  token_name = '',
  username = '',
  start_timestamp = 0,
  end_timestamp = 0,
} = {}, signal) {
  const safePage = Number.isFinite(Number(page)) && Number(page) > 0 ? Math.floor(Number(page)) : 0;
  const safeSize = clampPageSize(page_size ?? size ?? 20, 20);
  const base = admin ? '/api/log/' : '/api/log/self';
  const query = {
    p: toUpstreamPage(safePage),
    page_size: safeSize,
    type: type || 0,
    model_name: model_name || undefined,
    token_name: token_name || undefined,
    username: admin && username ? username : undefined,
    start_timestamp: start_timestamp || undefined,
    end_timestamp: end_timestamp || undefined,
  };
  const body = await requestNewApi(base + buildQuery(query), { signal });
  return normalizePagedData(body, safePage, safeSize);
}

export async function fetchLogStat({
  admin = false,
  type = 0,
  model_name = '',
  token_name = '',
  username = '',
  start_timestamp = 0,
  end_timestamp = 0,
} = {}, signal) {
  const base = admin ? '/api/log/stat' : '/api/log/self/stat';
  const query = {
    type: type || 0,
    model_name: model_name || undefined,
    token_name: token_name || undefined,
    username: admin && username ? username : undefined,
    start_timestamp: start_timestamp || undefined,
    end_timestamp: end_timestamp || undefined,
  };
  const body = await requestNewApi(base + buildQuery(query), { signal });
  return body?.data || {};
}

// ---------- Playground SSE Streaming (/v1/chat/completions) ----------
const TERMINAL_FINISH_REASONS = new Set(['stop', 'tool_calls', 'function_call', 'content_filter']);

function isTerminalFinishReason(reason) {
  return typeof reason === 'string' && TERMINAL_FINISH_REASONS.has(reason);
}

function isLengthFinishReason(reason) {
  return reason === 'length' || reason === 'max_tokens';
}

function mergeToolCallDelta(acc, tcDelta) {
  if (!tcDelta || typeof tcDelta !== 'object') return;
  const idx = Number.isInteger(tcDelta.index) && tcDelta.index >= 0 ? tcDelta.index : acc.length;
  while (acc.length <= idx) {
    acc.push({ index: acc.length, id: '', type: 'function', function: { name: '', arguments: '' } });
  }
  const slot = acc[idx];
  if (typeof tcDelta.id === 'string' && tcDelta.id) slot.id = tcDelta.id;
  if (typeof tcDelta.type === 'string' && tcDelta.type) slot.type = tcDelta.type;
  if (tcDelta.function && typeof tcDelta.function === 'object') {
    if (typeof tcDelta.function.name === 'string') {
      slot.function.name += tcDelta.function.name;
    }
    if (typeof tcDelta.function.arguments === 'string') {
      slot.function.arguments += tcDelta.function.arguments;
    }
  }
}

function mergeFunctionCallDelta(acc, fnDelta) {
  if (!fnDelta || typeof fnDelta !== 'object') return;
  if (!acc.length) {
    acc.push({ index: 0, id: '', type: 'function', function: { name: '', arguments: '' } });
  }
  const slot = acc[0];
  if (typeof fnDelta.name === 'string') slot.function.name += fnDelta.name;
  if (typeof fnDelta.arguments === 'string') slot.function.arguments += fnDelta.arguments;
}

function resolveCompletionStatus({ malformedCount, streamError, finishReason, hasVisibleOutput, sawDone }) {
  if (malformedCount > 0) return 'malformed';
  if (streamError) return 'interrupted';
  if (isLengthFinishReason(finishReason)) return 'length';
  if (!hasVisibleOutput) return 'interrupted';
  if (sawDone || isTerminalFinishReason(finishReason)) return 'complete';
  return 'interrupted';
}

function looksLikeCompleteJson(text) {
  const s = text.trim();
  if (!s) return false;
  if (!(s.startsWith('{') || s.startsWith('['))) return false;
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

export async function streamPlaygroundChat({
  apiKey,
  model,
  messages,
  temperature,
  max_tokens,
  signal,
  onDelta,
  onReasoning,
  onUsage,
}) {
  const key = normalizeSk(apiKey);
  if (!key) throw new ApiError(400, '请先选择或填写有效的 API 令牌');
  if (!model) throw new ApiError(400, '请先选择模型');

  const payload = {
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (Number.isFinite(temperature)) payload.temperature = temperature;
  if (Number.isInteger(max_tokens) && max_tokens > 0) payload.max_tokens = max_tokens;

  const res = await fetch('/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(payload),
    cache: 'no-store',
    redirect: 'error',
    signal,
  });

  if (!res.ok) {
    let errBody = {};
    try {
      errBody = await res.json();
    } catch {
      errBody = {};
    }
    const msg = errBody?.error?.message || errBody?.message || `请求失败（HTTP ${res.status}）`;
    throw new ApiError(res.status, msg, errBody, errBody?.error?.code || errBody?.code || '');
  }

  let content = '';
  let reasoning = '';
  let usage = null;
  const toolCalls = [];
  let finishReason = null;

  const contentType = res.headers?.get?.('content-type') || '';
  if (/application\/json/i.test(contentType)) {
    const parsed = await res.json();
    if (parsed?.error) {
      throw new ApiError(
        Number(parsed.error.code) || 502,
        parsed.error.message || '上游返回错误',
        parsed,
        parsed.error.code || ''
      );
    }
    const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : null;
    const msg = choice?.message || {};
    finishReason = typeof choice?.finish_reason === 'string' && choice.finish_reason ? choice.finish_reason : null;
    content = typeof msg.content === 'string' ? msg.content : '';
    reasoning = typeof msg.reasoning_content === 'string'
      ? msg.reasoning_content
      : (typeof msg.reasoning === 'string' ? msg.reasoning : '');
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) mergeToolCallDelta(toolCalls, tc);
    } else if (msg.function_call) {
      mergeFunctionCallDelta(toolCalls, msg.function_call);
    }
    usage = parsed?.usage || null;
    if (reasoning && typeof onReasoning === 'function') onReasoning(reasoning, reasoning);
    if (content && typeof onDelta === 'function') onDelta(content, content);
    if (usage && typeof onUsage === 'function') onUsage(usage);
    const hasVisibleOutput = content.length > 0 || reasoning.length > 0 || toolCalls.length > 0;
    const completionStatus = resolveCompletionStatus({
      malformedCount: 0,
      streamError: false,
      finishReason,
      hasVisibleOutput,
      sawDone: true,
    });
    return {
      content,
      reasoning,
      usage,
      toolCalls,
      finishReason,
      completionStatus,
      completed: completionStatus === 'complete' || completionStatus === 'length',
      done: true,
    };
  }

  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    throw new ApiError(502, text ? text.slice(0, 240) : '浏览器不支持流式读取');
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventDataLines = [];
  let sawDone = false;
  let malformedCount = 0;
  let streamError = false;
  let eofReached = false;

  const flushEvent = () => {
    if (!eventDataLines.length) return;
    const dataStr = eventDataLines.join('\n').trim();
    eventDataLines = [];
    if (!dataStr) return;
    if (dataStr === '[DONE]') {
      sawDone = true;
      return;
    }
    let evt;
    try {
      evt = JSON.parse(dataStr);
    } catch {
      malformedCount += 1;
      return;
    }
    if (!evt || typeof evt !== 'object') {
      malformedCount += 1;
      return;
    }
    if (evt.error) {
      throw new ApiError(
        Number(evt.error.code) || 502,
        evt.error.message || '流式输出中断',
        evt,
        evt.error.code || ''
      );
    }
    if (evt.usage) {
      usage = evt.usage;
      if (typeof onUsage === 'function') onUsage(usage);
    }
    const choice = Array.isArray(evt.choices) ? evt.choices[0] : null;
    if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
    const delta = choice?.delta || choice?.message;
    if (delta) {
      const rChunk = typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
      if (rChunk) {
        reasoning += rChunk;
        if (typeof onReasoning === 'function') onReasoning(rChunk, reasoning);
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        content += delta.content;
        if (typeof onDelta === 'function') onDelta(delta.content, content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) mergeToolCallDelta(toolCalls, tc);
      }
      if (delta.function_call) {
        mergeFunctionCallDelta(toolCalls, delta.function_call);
      }
    }
  };

  const processLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();
    if (!trimmed) {
      flushEvent();
      return;
    }
    if (trimmed.startsWith(':')) return;
    if (!line.startsWith('data:')) return;
    const dataPart = line.slice(5);
    const stripped = dataPart.startsWith(' ') ? dataPart.slice(1) : dataPart;
    if (stripped.trim() === '[DONE]') {
      flushEvent();
      sawDone = true;
      return;
    }
    if (eventDataLines.length > 0 && looksLikeCompleteJson(eventDataLines.join('\n'))) {
      flushEvent();
    }
    eventDataLines.push(stripped);
  };

  try {
    while (!sawDone) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) {
          throw makeAbortError(signal?.reason || err);
        }
        streamError = true;
        break;
      }
      if (chunk.done) {
        eofReached = true;
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        processLine(line);
        if (sawDone) break;
      }
    }
    if (!sawDone && !streamError) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        for (const line of buffer.split('\n')) {
          processLine(line);
          if (sawDone) break;
        }
        buffer = '';
      }
      if (!sawDone) flushEvent();
    }
  } finally {
    if (!eofReached && typeof reader.cancel === 'function') {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore release errors
    }
  }

  const hasVisibleOutput = content.length > 0 || reasoning.length > 0 || toolCalls.length > 0;
  const completionStatus = resolveCompletionStatus({
    malformedCount,
    streamError,
    finishReason,
    hasVisibleOutput,
    sawDone,
  });

  return {
    content,
    reasoning,
    usage,
    toolCalls,
    finishReason,
    completionStatus,
    completed: completionStatus === 'complete' || completionStatus === 'length',
    done: sawDone,
  };
}

// ---------- Member & Core Usage ----------
export async function fetchUsage(rangeDays = 1, signal) {
  const suffix = rangeDays ? '?start_ms=' + (Date.now() - Number(rangeDays) * 86400000) : '';
  return requestJson('/family/api/usage' + suffix, { signal }, true);
}

export async function renewCookies(cookies, extra = {}, signal) {
  return requestJson('/family/api/cookies', {
    method: 'POST',
    body: { ...extra, cookies },
    signal,
  }, true);
}

export async function fetchPrefs(signal) {
  return requestJson('/family/api/prefs', { signal }, false);
}

export async function savePrefs(payload, signal) {
  return requestJson('/family/api/prefs', {
    method: 'POST',
    body: payload,
    signal,
  }, false);
}

export async function saveGroupPrefs(group, retry_enabled, inject_enabled, extra = {}) {
  const body = { ...(group ? { group } : {}), retry_enabled, inject_enabled };
  if (extra && typeof extra === 'object') {
    if (typeof extra.first_token_redraw_enabled === 'boolean') {
      body.first_token_redraw_enabled = extra.first_token_redraw_enabled;
    }
    if (typeof extra.auto_continue_enabled === 'boolean') {
      body.auto_continue_enabled = extra.auto_continue_enabled;
    }
  }
  return requestJson('/family/api/prefs', {
    method: 'POST',
    body,
  }, true);
}

// ---------- WebAuthn Device API ----------
export function webauthnSupported() {
  return Boolean(
    typeof window !== 'undefined' &&
    window.PublicKeyCredential &&
    typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function' &&
    typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function' &&
    typeof PublicKeyCredential.prototype.toJSON === 'function'
  );
}

export async function deviceBegin(payload) {
  return requestJson('/family/api/device', {
    method: 'POST',
    body: payload,
  }, false);
}

export async function deviceSign(payload) {
  if (state.busyDevice) {
    throw new ApiError(409, '上一个设备验证尚在进行中');
  }
  if (!state.session) {
    throw new ApiError(401, '会话已失效，请刷新');
  }
  if (!webauthnSupported()) {
    throw new ApiError(400, '当前浏览器不支持 WebAuthn 设备验证，请使用新版 Edge 或 Chrome');
  }
  state.busyDevice = true;
  const gen = state.generation;
  try {
    const options = await deviceBegin(payload);
    if (gen !== state.generation) throw new ApiError(499, '会话已变化', { code: ERROR_CODES.REQUEST_STALE }, ERROR_CODES.REQUEST_STALE);
    const credential = payload.type === 'pair'
      ? await navigator.credentials.create({
          publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
        })
      : await navigator.credentials.get({
          publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
        });
    if (gen !== state.generation) throw new ApiError(499, '会话已变化', { code: ERROR_CODES.REQUEST_STALE }, ERROR_CODES.REQUEST_STALE);
    return await deviceBegin({
      type: 'finish',
      challenge: options.challenge,
      response: credential.toJSON(),
    });
  } catch (err) {
    if (err?.name === 'NotAllowedError') {
      throw new ApiError(400, '已取消或设备验证超时');
    }
    throw err;
  } finally {
    state.busyDevice = false;
  }
}

// ---------- Admin BFF API ----------
export async function fetchAccounts(group, signal) {
  return requestJson('/family/api/admin/accounts' + buildQuery({ group }), { signal });
}

export async function fetchAnalytics(group, start_ms, end_ms, bucket = 'auto', signal) {
  return requestJson('/family/api/admin/analytics' + buildQuery({ group, start_ms, end_ms, bucket }), { signal });
}

export async function fetchRequests(group, params = {}, signal) {
  return requestJson('/family/api/admin/requests' + buildQuery({ group, ...params }), { signal });
}

export async function fetchHistory(group, params = {}, signal) {
  return requestJson('/family/api/admin/history' + buildQuery({ group, ...params }), { signal });
}

export async function fetchAudit(group, params = {}, signal) {
  return requestJson('/family/api/admin/audit' + buildQuery({ group, ...params }), { signal });
}

export async function fetchSystem(group, signal) {
  return requestJson('/family/api/admin/system' + buildQuery({ group }), { signal });
}

export async function fetchRegistry(group, signal) {
  return requestJson('/family/api/admin/registry' + buildQuery({ group }), { signal });
}

export async function mutateRegistry(action, data, group) {
  return requestJson('/family/api/admin/registry', {
    method: 'POST',
    body: { action, ...(group ? { group } : {}), data },
  });
}

export async function fetchNewApiSummary(signal) {
  return requestJson('/family/api/admin/newapi/summary', { signal });
}

export async function fetchKaringMenu(signal) {
  return requestJson('/family/api/admin/karing-menu', { signal });
}

export async function fetchMaintenanceStatus(signal) {
  const res = await fetch('/family/api/status', {
    method: 'GET',
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  let body = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  if (!res.ok) {
    throw new ApiError(res.status, body.error || '暂时无法查询更新状态（HTTP ' + res.status + '）', body);
  }
  return body;
}

export async function fetchAdminMaintenance(signal) {
  return requestJson('/family/api/admin/maintenance', { signal });
}

export async function saveMaintenanceStatus(payload) {
  return requestJson('/family/api/admin/maintenance', {
    method: 'POST',
    body: payload,
  });
}

export async function fetchPoolOverview(signal) {
  return requestJson('/family/api/pool/overview', { signal });
}

export async function savePoolShare(payload, signal) {
  return requestJson('/family/api/pool/share', {
    method: 'POST',
    body: payload,
    signal,
  });
}

export async function togglePoolShare(enabled, signal) {
  return requestJson('/family/api/pool/share/toggle', {
    method: 'POST',
    body: { enabled: Boolean(enabled) },
    signal,
  });
}

export async function revokePoolShare(signal) {
  return requestJson('/family/api/pool/share', {
    method: 'DELETE',
    signal,
  });
}

export async function rotateMyPoolCreatorKey(signal) {
  return requestJson('/family/api/pool/creator-key/rotate', {
    method: 'POST',
    body: {},
    signal,
  });
}

export async function fetchAdminPoolOverview(signal) {
  return requestJson('/family/api/admin/pool/overview', { signal });
}

export async function saveAdminPoolSettings(payload) {
  const res = await deviceSign({
    type: 'sign',
    operation: {
      action: 'pool_settings_update',
      enabled: Boolean(payload?.enabled),
      allowed_families: Array.isArray(payload?.allowed_families) ? payload.allowed_families : [],
      default_max_concurrent: Number(payload?.default_max_concurrent),
    },
  });
  return res?.result || res;
}

export async function mutateAdminPoolCreator(payload) {
  const action = String(payload?.action || '').trim();
  const map = {
    upsert: 'pool_creator_upsert',
    rotate_key: 'pool_creator_rotate_key',
    toggle: 'pool_creator_toggle',
    revoke: 'pool_creator_revoke',
  };
  const mapped = map[action];
  if (!mapped) throw new ApiError(400, '不支持的创作者管理操作');
  const operation = {
    action: mapped,
    member_id: Number(payload?.member_id),
  };
  if (mapped === 'pool_creator_upsert') {
    operation.allowed_families = Array.isArray(payload?.allowed_families) ? payload.allowed_families : [];
    operation.max_concurrent = Number(payload?.max_concurrent);
    operation.daily_req_limit = Number(payload?.daily_req_limit);
    operation.issue_new_key = payload?.issue_new_key === true;
    if (typeof payload?.enabled === 'boolean') operation.enabled = payload.enabled;
  } else if (mapped === 'pool_creator_toggle') {
    operation.enabled = Boolean(payload?.enabled);
  }
  const res = await deviceSign({ type: 'sign', operation });
  return res?.result || res;
}

export async function mutateAdminPoolContributor(payload) {
  const subAction = String(payload?.action || '').trim();
  const operation = {
    action: 'pool_contributor_action',
    member_id: Number(payload?.member_id),
    sub_action: subAction,
  };
  if (subAction === 'toggle') {
    operation.enabled = Boolean(payload?.enabled);
  }
  const res = await deviceSign({ type: 'sign', operation });
  return res?.result || res;
}
