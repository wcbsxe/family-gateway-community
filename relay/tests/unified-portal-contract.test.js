'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const loadEsm = async (relPath) => import(pathToFileURL(path.join(ROOT, relPath)).href);

function makeFakeSk(suffix) {
  return ['sk', 'synth', suffix].join('-');
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeResponse({
  ok = true,
  status = 200,
  headers = {},
  jsonData = {},
  jsonThrows = false,
} = {}) {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok,
    status,
    headers: {
      get: (k) => (lower.has(String(k).toLowerCase()) ? lower.get(String(k).toLowerCase()) : null),
    },
    json: async () => {
      if (jsonThrows) throw new SyntaxError('invalid json');
      return jsonData;
    },
    text: async () => (typeof jsonData === 'string' ? jsonData : JSON.stringify(jsonData)),
  };
}

function makeSseResponse(chunks, { contentType = 'text/event-stream; charset=utf-8', onCancel, onRelease } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  return {
    ok: true,
    status: 200,
    headers: {
      get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : null),
    },
    body: {
      getReader: () => ({
        async read() {
          if (idx >= chunks.length) return { done: true, value: undefined };
          const item = chunks[idx++];
          if (typeof item === 'function') return item();
          if (item instanceof Uint8Array) return { done: false, value: item };
          return { done: false, value: encoder.encode(String(item)) };
        },
        async cancel() {
          if (typeof onCancel === 'function') onCancel();
        },
        releaseLock() {
          if (typeof onRelease === 'function') onRelease();
        },
      }),
    },
  };
}

function setupEnv() {
  const lStore = new Map();
  const sStore = new Map();
  const mkStore = (m) => ({
    getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
    setItem: (k, v) => { m.set(String(k), String(v)); },
    removeItem: (k) => { m.delete(String(k)); },
    clear: () => { m.clear(); },
  });
  globalThis.localStorage = mkStore(lStore);
  globalThis.sessionStorage = mkStore(sStore);
  const lockCalls = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      locks: {
        request: async (name, opts, fn) => {
          lockCalls.push({ name, hasOpts: opts !== undefined });
          return fn();
        },
      },
    },
  });
  return { lStore, sStore, lockCalls };
}

function setUserSession(st, { id = 2, token = 'tok-u2-v1', sid = 'a', username = 'alice', role = 1 } = {}) {
  st.state.session = {
    access_token: token,
    token_type: 'Bearer',
    user: { id, username, role },
    session: { sid },
  };
  st.state.authSessionId = sid;
}

// =============================================================================
// A. Session Refresh Identity Consistency & Coalescing
// =============================================================================

test('A1: extractSessionId 支持嵌套 data.session.sid 及旧字段/响应头兜底且无副作用', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  st.state.authSessionId = 'keep-me';

  const nested = api.extractSessionId(
    { success: true, data: { session: { sid: 'sid-nested-1' }, sid: 'sid-old' } },
    makeResponse({ headers: { 'X-Auth-Session': 'sid-hdr' } })
  );
  assert.equal(nested, 'sid-nested-1');
  assert.equal(st.state.authSessionId, 'keep-me', '纯函数不得修改 state.authSessionId');

  assert.equal(api.extractSessionId({ data: { session_id: 'sid-legacy-1' } }, null), 'sid-legacy-1');
  assert.equal(api.extractSessionId({ data: { sid: 'sid-legacy-2' } }, null), 'sid-legacy-2');
  assert.equal(api.extractSessionId({ session_id: 'sid-top' }, null), 'sid-top');
  assert.equal(api.extractSessionId({}, makeResponse({ headers: { 'X-Auth-Session': 'sid-header-only' } })), 'sid-header-only');
  assert.equal(api.extractSessionId({}, null), '');
});

test('A2: 401 后同一身份刷新可安全重放 GET 与 POST（且仅重放一次）', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'expired-tok', sid: 'sid-u2' });

  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET', headers: opts?.headers || {} });
    if (url === '/api/user/auth/refresh') {
      return makeResponse({
        jsonData: {
          success: true,
          data: {
            access_token: 'fresh-u2',
            user: { id: 2, username: 'alice', role: 1 },
            session: { sid: 'sid-u2' },
          },
        },
      });
    }
    if (opts?.headers?.Authorization === 'Bearer expired-tok') {
      return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
    }
    return makeResponse({ jsonData: { success: true, data: { ok: true, id: 55 } } });
  };

  const created = await api.createToken({ name: 'demo', unlimited_quota: true, expired_time: -1 });
  assert.deepEqual(created, { ok: true, id: 55 });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    'POST /api/token/',
    'POST /api/user/auth/refresh',
    'POST /api/token/',
  ]);
  assert.equal(calls[1].headers['X-Auth-Session'], 'sid-u2');
  assert.equal(calls[2].headers.Authorization, 'Bearer fresh-u2');
  assert.equal(calls[2].headers['New-Api-User'], '2');

  // Read request with already-refreshed token works without extra refresh
  const listRes = await api.fetchTokens({ page: 0, size: 20 });
  assert.equal(listRes.page, 0);
  assert.equal(calls.filter((c) => c.url === '/api/user/auth/refresh').length, 1);
  st.clearAll();
});

test('A3: 401 后账号从 ID 2 变为 ID 3 时抛出 SESSION_CHANGED 并禁止重放写操作', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });

  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET', headers: opts?.headers || {} });
    if (url === '/api/user/auth/refresh') {
      return makeResponse({
        jsonData: {
          success: true,
          data: {
            access_token: 'tok-u3',
            user: { id: 3, username: 'bob', role: 1 },
            session: { sid: 'sid-u3' },
          },
        },
      });
    }
    return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
  };

  await assert.rejects(
    () => api.createToken({ name: 'must-not-replay' }),
    (err) => err instanceof api.ApiError
      && err.code === 'SESSION_CHANGED'
      && err.data?.code === 'SESSION_CHANGED'
      && api.isSessionChangedError(err)
  );
  assert.equal(calls.filter((c) => c.url === '/api/token/').length, 1, '绝不能以用户 3 重放创建令牌');
  assert.equal(st.state.session, null);
  assert.equal(st.state.authSessionId, '');
  st.clearAll();
});

test('A4: 401 遇 AUTH_SESSION_MISMATCH 不得剥离 SID 重试并切换为用户 3', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });

  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET', headers: opts?.headers || {} });
    if (url === '/api/user/auth/refresh') {
      if (opts?.headers?.['X-Auth-Session']) {
        return makeResponse({
          ok: false,
          status: 409,
          jsonData: { success: false, code: 'AUTH_SESSION_MISMATCH', message: 'mismatch' },
        });
      }
      // If buggy code stripped X-Auth-Session, server would hand back user 3!
      return makeResponse({
        jsonData: {
          success: true,
          data: { access_token: 'tok-u3', user: { id: 3, role: 1 }, session: { sid: 'sid-u3' } },
        },
      });
    }
    return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
  };

  await assert.rejects(
    () => api.createToken({ name: 'sensitive-create' }),
    (err) => err instanceof api.ApiError && err.code === 'SESSION_CHANGED' && err.data?.reason === 'AUTH_SESSION_MISMATCH'
  );
  const refreshes = calls.filter((c) => c.url === '/api/user/auth/refresh');
  assert.equal(refreshes.length, 1, '不得剥离 SID 发起第二次刷新');
  assert.equal(refreshes[0].headers['X-Auth-Session'], 'sid-u2');
  assert.equal(calls.filter((c) => c.url === '/api/token/').length, 1, '不得重放创建令牌');
  assert.equal(st.state.session, null);
  assert.equal(st.state.authSessionId, '');
  st.clearAll();
});

test('A5: AUTH_REFRESH_RACE 保持同一 SID 最多重试 2 次并区分上限失败', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'tok-old', sid: 'sid-race' });

  const raceHeaders = [];
  globalThis.fetch = async (_url, opts) => {
    raceHeaders.push(opts?.headers?.['X-Auth-Session'] || '');
    return makeResponse({
      ok: false,
      status: 409,
      jsonData: { success: false, code: 'AUTH_REFRESH_RACE', message: 'race' },
    });
  };
  await assert.rejects(
    () => api.refreshAuthSession(st.state.generation, undefined, { raceDelayMs: 0 }),
    (err) => err instanceof api.ApiError && err.status === 409 && err.code === 'AUTH_REFRESH_RACE'
  );
  assert.deepEqual(raceHeaders, ['sid-race', 'sid-race', 'sid-race'], '初始 1 次 + 最多重试 2 次，SID 始终不变');
  st.clearAll();
});

test('A6: 并发 401 合并为单次刷新并保留 navigator.locks 协调', async () => {
  const { lockCalls } = setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'tok-expired', sid: 'sid-coal' });

  let refreshCount = 0;
  const refreshGate = deferred();
  globalThis.fetch = async (url, opts) => {
    if (url === '/api/user/auth/refresh') {
      refreshCount += 1;
      await refreshGate.promise;
      return makeResponse({
        jsonData: {
          success: true,
          data: { access_token: 'tok-new', user: { id: 2, role: 1 }, session: { sid: 'sid-coal' } },
        },
      });
    }
    if (opts?.headers?.Authorization === 'Bearer tok-expired') {
      return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
    }
    return makeResponse({ jsonData: { success: true, data: { items: [], total: 0, page: 1, page_size: 20 } } });
  };

  const p1 = api.fetchTokens({ page: 0, size: 20 });
  const p2 = api.fetchLogs({ admin: false, page: 0, size: 20 });
  const p3 = api.fetchUserModels();
  await new Promise((r) => setTimeout(r, 20));
  refreshGate.resolve();
  await Promise.all([p1, p2, p3]);

  assert.equal(refreshCount, 1, '同会话并发 401 必须合并为 1 次刷新');
  assert.equal(lockCalls.length, 1);
  assert.equal(lockCalls[0].name, 'new-api:auth-refresh');
  st.clearAll();
});

test('A7(R3): 写操作重放严格依赖本轮刷新确认的新 SID（零 mock 状态干预，覆盖缓存有值/无值/同/异 SID 与并发等待者）', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');

  // (a) Cached SID present, refresh returns same user + new token WITHOUT SID -> must NOT replay & clears stale cache
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });
  let calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET', auth: opts?.headers?.Authorization || '' });
    if (url === '/api/user/auth/refresh') {
      return makeResponse({
        jsonData: {
          success: true,
          data: { access_token: 'tok-u2-new', user: { id: 2, role: 1 } },
        },
      });
    }
    return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
  };
  await assert.rejects(
    () => api.createToken({ name: 'no-sid-confirm' }),
    (err) => err instanceof api.ApiError && err.code === 'SESSION_CHANGED' && err.data?.reason === 'SESSION_ID_UNCONFIRMED'
  );
  assert.equal(calls.filter((c) => c.url === '/api/token/').length, 1);
  assert.equal(st.state.authSessionId, '', '刷新未返回 SID 时必须清掉旧 SID 缓存');

  // (b) Cached SID empty -> refresh returns same user + new token (even with SID) -> must NOT replay write
  st.clearAll();
  st.state.refreshAfter = 0;
  st.state.session = { access_token: 'tok-u2-empty', token_type: 'Bearer', user: { id: 2, username: 'alice', role: 1 } };
  st.state.authSessionId = '';
  calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET' });
    if (url === '/api/user/auth/refresh') {
      return makeResponse({
        jsonData: {
          success: true,
          data: { access_token: 'tok-u2-new2', user: { id: 2, role: 1 }, session: { sid: 'sid-born' } },
        },
      });
    }
    return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
  };
  await assert.rejects(
    () => api.createToken({ name: 'empty-orig-sid' }),
    (err) => err instanceof api.ApiError && err.code === 'SESSION_CHANGED' && err.data?.reason === 'ORIG_SESSION_ID_MISSING'
  );
  assert.equal(calls.filter((c) => c.url === '/api/token/').length, 1);

  // (c) Cached SID present, refresh confirms SAME SID -> replays exactly once and succeeds
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'tok-u2-old', sid: 'sid-same' });
  calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET', auth: opts?.headers?.Authorization || '' });
    if (url === '/api/user/auth/refresh') {
      return makeResponse({
        jsonData: {
          success: true,
          data: { access_token: 'tok-u2-fresh', user: { id: 2, role: 1 }, session: { sid: 'sid-same' } },
        },
      });
    }
    if (opts?.headers?.Authorization === 'Bearer tok-u2-old') {
      return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
    }
    return makeResponse({ jsonData: { success: true, data: { id: 88 } } });
  };
  assert.deepEqual(await api.createToken({ name: 'same-sid-ok' }), { id: 88 });
  assert.equal(calls.filter((c) => c.url === '/api/token/').length, 2);

  // (d) Cached SID present, refresh returns same user + DIFFERENT SID -> must NOT replay
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'tok-u2-old', sid: 'sid-old' });
  calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET' });
    if (url === '/api/user/auth/refresh') {
      return makeResponse({
        jsonData: {
          success: true,
          data: { access_token: 'tok-u2-fresh', user: { id: 2, role: 1 }, session: { sid: 'sid-diff' } },
        },
      });
    }
    return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
  };
  await assert.rejects(
    () => api.createToken({ name: 'diff-sid-block' }),
    (err) => err instanceof api.ApiError && err.code === 'SESSION_CHANGED' && err.data?.reason === 'SESSION_ID_CHANGED'
  );
  assert.equal(calls.filter((c) => c.url === '/api/token/').length, 1);

  // (e) Concurrent write waiters: 1 shared refresh without SID blocks BOTH; with same SID replays BOTH
  for (const confirmSid of [false, true]) {
    st.clearAll();
    st.state.refreshAfter = 0;
    setUserSession(st, { id: 2, token: 'tok-conc-old', sid: 'sid-conc' });
    let refreshHits = 0;
    const postHits = [];
    const gate = deferred();
    globalThis.fetch = async (url, opts) => {
      if (url === '/api/user/auth/refresh') {
        refreshHits += 1;
        await gate.promise;
        return makeResponse({
          jsonData: {
            success: true,
            data: {
              access_token: 'conc-new',
              user: { id: 2, role: 1 },
              ...(confirmSid ? { session: { sid: 'sid-conc' } } : {}),
            },
          },
        });
      }
      postHits.push(opts?.headers?.Authorization || '');
      if (opts?.headers?.Authorization === 'Bearer tok-conc-old') {
        return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
      }
      return makeResponse({ jsonData: { success: true, data: { ok: true } } });
    };
    const w1 = api.createToken({ name: 'w1' });
    const w2 = api.createToken({ name: 'w2' });
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve();
    if (confirmSid) {
      await Promise.all([w1, w2]);
      assert.equal(refreshHits, 1);
      assert.equal(postHits.length, 4);
    } else {
      const results = await Promise.allSettled([w1, w2]);
      assert.equal(refreshHits, 1);
      assert.equal(postHits.length, 2, '未确认 SID 时两个并发写操作均不得重放');
      for (const r of results) {
        assert.equal(r.status, 'rejected');
        assert.equal(r.reason?.code, 'SESSION_CHANGED');
      }
    }
  }
  st.clearAll();
});

test('A8: generation 变化（如主动清空）抛 REQUEST_STALE 而非误标 SESSION_CHANGED', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });

  const reqGate = deferred();
  globalThis.fetch = async () => {
    await reqGate.promise;
    return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
  };
  const p = api.fetchUserModels();
  st.clearAll();
  reqGate.resolve();

  await assert.rejects(
    () => p,
    (err) => err instanceof api.ApiError && err.code === 'REQUEST_STALE' && !api.isSessionChangedError(err)
  );
});

// =============================================================================
// B. Lossless Token Update Contract
// =============================================================================

test('B1: 稀疏更新保留未修改配置、区分主动清空与未提供、绝不发送明文 Key 或服务端字段', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });

  const fullSnapshot = {
    id: 12,
    user_id: 2,
    key: 'sk-ma****sked',
    status: 1,
    name: 'old-name',
    created_time: 1700000000,
    accessed_time: 1700000100,
    expired_time: 1800000000,
    remain_quota: 50000,
    used_quota: 1234,
    unlimited_quota: false,
    model_limits_enabled: true,
    model_limits: 'gemini-4-neon,gemini-4-carbon',
    allow_ips: '198.51.100.1\n198.51.100.2',
    group: 'family01',
    cross_group_retry: true,
    auto_groups: ['a', 'b'],
    allow_user_quota_query: true,
  };

  const sentBodies = [];
  globalThis.fetch = async (url, opts) => {
    if (url === '/api/token/12' && (opts?.method || 'GET') === 'GET') {
      return makeResponse({ jsonData: { success: true, data: fullSnapshot } });
    }
    if (url === '/api/token/' && opts?.method === 'PUT') {
      sentBodies.push(JSON.parse(opts.body));
      return makeResponse({ jsonData: { success: true, data: { id: 12 } } });
    }
    return makeResponse({ ok: false, status: 404, jsonData: { success: false } });
  };

  // Rename only: preserve all other settings, force cross_group_retry=false for non-auto group, omit server fields
  await api.updateToken({ id: 12, name: 'new-name' });
  assert.equal(sentBodies.length, 1);
  const renameBody = sentBodies[0];
  assert.equal(renameBody.id, 12);
  assert.equal(renameBody.name, 'new-name');
  assert.equal(renameBody.expired_time, 1800000000);
  assert.equal(renameBody.remain_quota, 50000);
  assert.equal(renameBody.unlimited_quota, false);
  assert.equal(renameBody.model_limits_enabled, true);
  assert.equal(renameBody.model_limits, 'gemini-4-neon,gemini-4-carbon');
  assert.equal(renameBody.allow_ips, '198.51.100.1\n198.51.100.2');
  assert.equal(renameBody.group, 'family01');
  assert.equal(renameBody.cross_group_retry, false, '非 auto 分组绝不允许重新启用跨组重试');
  assert.equal(renameBody.allow_user_quota_query, true);
  assert.equal('auto_groups' in renameBody, false);
  for (const forbidden of ['key', 'user_id', 'used_quota', 'created_time', 'accessed_time', 'deleted_at', 'status']) {
    assert.equal(forbidden in renameBody, false, `禁止发送字段 ${forbidden}`);
  }

  // Explicit clear/zero/false values must take effect (no truthy checks)
  await api.updateToken({
    id: 12,
    group: '',
    model_limits: '',
    model_limits_enabled: false,
    allow_ips: '',
    remain_quota: 0,
    unlimited_quota: false,
    allow_user_quota_query: false,
  });
  const clearBody = sentBodies[1];
  assert.equal(clearBody.group, '');
  assert.equal(clearBody.model_limits, '');
  assert.equal(clearBody.model_limits_enabled, false);
  assert.equal(clearBody.allow_ips, '');
  assert.equal(clearBody.remain_quota, 0);
  assert.equal(clearBody.unlimited_quota, false);
  assert.equal(clearBody.allow_user_quota_query, false);
  assert.equal(clearBody.name, 'old-name');
  assert.equal(clearBody.expired_time, 1800000000);

  // auto group preserves existing auto_groups when omitted, clears when [] passed
  const autoPayloadKeep = api.buildMergedTokenUpdatePayload(
    { ...fullSnapshot, group: 'auto', cross_group_retry: false, auto_groups: ['g1', 'g2'] },
    { id: 12, name: 'auto-keep' }
  );
  assert.deepEqual(autoPayloadKeep.auto_groups, ['g1', 'g2']);
  const autoPayloadClear = api.buildMergedTokenUpdatePayload(
    { ...fullSnapshot, group: 'auto', cross_group_retry: true, auto_groups: ['g1', 'g2'] },
    { id: 12, auto_groups: [] }
  );
  assert.equal(autoPayloadClear.auto_groups, null);
  st.clearAll();
});

test('B2: 无法获取完整令牌配置时安全拒绝更新且不发起 PUT', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });

  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET' });
    return makeResponse({ ok: false, status: 503, jsonData: { success: false, message: 'down' } });
  };

  await assert.rejects(
    () => api.updateToken({ id: 12, name: 'blocked' }),
    (err) => err instanceof api.ApiError && err.code === 'TOKEN_SNAPSHOT_UNAVAILABLE'
  );
  assert.equal(calls.some((c) => c.method === 'PUT'), false);
  st.clearAll();
});

test('B3(R1): updateToken 详情 GET 返回后身份/会话/取消变化均阻止 PUT 且不误清新会话', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');

  const validSnapshot = {
    id: 12,
    user_id: 2,
    name: 'old',
    expired_time: -1,
    remain_quota: 50000,
    unlimited_quota: false,
    model_limits_enabled: false,
    model_limits: '',
    allow_ips: '203.0.113.10',
    group: 'family01',
    cross_group_retry: false,
  };

  // (a) Switch from user 2 to user 3 while GET is in flight -> no PUT, user 3 untouched
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });
  let getGate = deferred();
  let putCalls = 0;
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PUT') {
      putCalls += 1;
      return makeResponse({ jsonData: { success: true, data: { id: 12 } } });
    }
    await getGate.promise;
    return makeResponse({ jsonData: { success: true, data: validSnapshot } });
  };
  let p = api.updateToken({ id: 12, name: 'cross-user' });
  st.clearAll();
  setUserSession(st, { id: 3, token: 'tok-u3', sid: 'sid-u3' });
  getGate.resolve();
  await assert.rejects(() => p, (err) => err instanceof api.ApiError && err.code === 'SESSION_CHANGED');
  assert.equal(putCalls, 0);
  assert.equal(st.state.session?.user?.id, 3, '旧请求绝不能清掉用户 3 新会话');
  assert.equal(st.state.authSessionId, 'sid-u3');

  // (b) Same user re-login (new authEpoch / SID) -> no PUT, new session untouched
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2-a', sid: 'sid-u2-a' });
  getGate = deferred();
  putCalls = 0;
  p = api.updateToken({ id: 12, name: 'relogin' });
  st.state.authEpoch += 1;
  setUserSession(st, { id: 2, token: 'tok-u2-b', sid: 'sid-u2-b' });
  getGate.resolve();
  await assert.rejects(() => p, (err) => err instanceof api.ApiError && err.code === 'SESSION_CHANGED');
  assert.equal(putCalls, 0);
  assert.equal(st.state.authSessionId, 'sid-u2-b');

  // (c) Logout during GET -> no PUT
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });
  getGate = deferred();
  putCalls = 0;
  p = api.updateToken({ id: 12, name: 'during-logout' });
  st.clearAll();
  getGate.resolve();
  await assert.rejects(() => p, (err) => err instanceof api.ApiError && err.code === 'REQUEST_STALE');
  assert.equal(putCalls, 0);

  // (d) Caller cancel (even if fetch ignores AbortSignal) -> AbortError, no PUT, session untouched
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });
  getGate = deferred();
  putCalls = 0;
  const ac = new AbortController();
  p = api.updateToken({ id: 12, name: 'cancelled' }, ac.signal);
  ac.abort();
  getGate.resolve();
  await assert.rejects(() => p, (err) => err && err.name === 'AbortError');
  assert.equal(putCalls, 0);
  assert.equal(st.state.session?.user?.id, 2);

  // (e) Same-identity control -> exactly 1 GET + 1 PUT
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });
  const seq = [];
  globalThis.fetch = async (url, opts) => {
    seq.push(`${opts?.method || 'GET'} ${url}`);
    if ((opts?.method || 'GET') === 'GET') {
      return makeResponse({ jsonData: { success: true, data: validSnapshot } });
    }
    return makeResponse({ jsonData: { success: true, data: { id: 12 } } });
  };
  await api.updateToken({ id: 12, name: 'ok-rename' });
  assert.deepEqual(seq, ['GET /api/token/12', 'PUT /api/token/']);
  st.clearAll();
});

test('B4(R2): 详情缺关键字段或类型失真一律拒绝 PUT；合法 null/0/""/false 与省略可选字段正常放行', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });

  const baseValid = {
    id: 12,
    name: 'orig',
    expired_time: 1800000059,
    remain_quota: 1234567,
    unlimited_quota: false,
    model_limits_enabled: true,
    model_limits: 'gemini-4-neon',
    allow_ips: '198.51.100.8',
    group: 'family01',
    cross_group_retry: false,
  };

  const invalidCases = [
    { id: 12 }, // HTTP 200 with only id
    { ...baseValid, id: 13 }, // mismatched id
    (() => { const x = { ...baseValid }; delete x.allow_ips; return x; })(),
    (() => { const x = { ...baseValid }; delete x.remain_quota; return x; })(),
    (() => { const x = { ...baseValid }; delete x.expired_time; return x; })(),
    (() => { const x = { ...baseValid }; delete x.group; return x; })(),
    { ...baseValid, remain_quota: '1234567' },
    { ...baseValid, allow_ips: 123 },
    { ...baseValid, unlimited_quota: 'false' },
    { ...baseValid, auto_groups: 'bad-type' },
    { ...baseValid, allow_user_quota_query: 1 },
  ];

  for (const snap of invalidCases) {
    let putCount = 0;
    globalThis.fetch = async (url, opts) => {
      if (opts?.method === 'PUT') putCount += 1;
      return makeResponse({ jsonData: { success: true, data: snap } });
    };
    await assert.rejects(
      () => api.updateToken({ id: 12, name: 'should-block' }),
      (err) => err instanceof api.ApiError && err.code === 'TOKEN_SNAPSHOT_UNAVAILABLE'
    );
    assert.equal(putCount, 0, `异常快照必须阻止 PUT: ${JSON.stringify(snap)}`);
  }

  // Valid falsy values + omitted optional fields (allow_user_quota_query, auto_groups) succeed
  const sent = [];
  globalThis.fetch = async (url, opts) => {
    if ((opts?.method || 'GET') === 'GET') {
      return makeResponse({
        jsonData: {
          success: true,
          data: {
            id: 12,
            name: '',
            expired_time: -1,
            remain_quota: 0,
            unlimited_quota: false,
            model_limits_enabled: false,
            model_limits: '',
            allow_ips: null,
            group: '',
            cross_group_retry: false,
          },
        },
      });
    }
    sent.push(JSON.parse(opts.body));
    return makeResponse({ jsonData: { success: true, data: { id: 12 } } });
  };
  await api.updateToken({ id: 12, name: 'renamed' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].allow_ips, null);
  assert.equal(sent[0].remain_quota, 0);
  assert.equal(sent[0].expired_time, -1);
  assert.equal(sent[0].group, '');
  assert.equal('allow_user_quota_query' in sent[0], false);
  st.clearAll();
});

test('B5(D): updateToken 详情 401→409 AUTH_SESSION_MISMATCH 保留 SESSION_CHANGED（不覆盖为 REQUEST_STALE）；过时切号标 staleOperation:true 且不误清新会话', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');

  // (a) Current session conflict during detail GET -> preserves SESSION_CHANGED (staleOperation:false)
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });
  let putCalls = 0;
  let refreshCalls = 0;
  globalThis.fetch = async (url, opts) => {
    if (url === '/api/user/auth/refresh') {
      refreshCalls += 1;
      return makeResponse({
        ok: false,
        status: 409,
        jsonData: { success: false, code: 'AUTH_SESSION_MISMATCH', message: 'mismatch' },
      });
    }
    if (opts?.method === 'PUT') putCalls += 1;
    return makeResponse({ ok: false, status: 401, jsonData: { message: 'expired' } });
  };

  await assert.rejects(
    () => api.updateToken({ id: 12, name: 'conflict' }),
    (err) => err instanceof api.ApiError
      && err.code === 'SESSION_CHANGED'
      && err.data?.code === 'SESSION_CHANGED'
      && err.data?.reason === 'AUTH_SESSION_MISMATCH'
      && err.data?.staleOperation === false
  );
  assert.equal(refreshCalls, 1, '不得剥离 SID 重试');
  assert.equal(putCalls, 0);
  assert.equal(st.state.session, null);
  assert.equal(st.state.authSessionId, '');

  // (b) Stale edit after switching to user 3 -> SESSION_CHANGED with staleOperation:true & user 3 kept intact
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });
  const getGate = deferred();
  putCalls = 0;
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PUT') putCalls += 1;
    await getGate.promise;
    return makeResponse({
      jsonData: {
        success: true,
        data: {
          id: 12, user_id: 2, name: 'old', expired_time: -1, remain_quota: 0, unlimited_quota: true,
          model_limits_enabled: false, model_limits: '', allow_ips: '', group: '', cross_group_retry: false,
        },
      },
    });
  };
  const p = api.updateToken({ id: 12, name: 'stale-rename' });
  st.clearAll();
  setUserSession(st, { id: 3, token: 'tok-u3', sid: 'sid-u3' });
  getGate.resolve();

  await assert.rejects(
    () => p,
    (err) => err instanceof api.ApiError
      && err.code === 'SESSION_CHANGED'
      && err.data?.staleOperation === true
  );
  assert.equal(putCalls, 0);
  assert.equal(st.state.session?.user?.id, 3);
  assert.equal(st.state.authSessionId, 'sid-u3');
  st.clearAll();
});

// =============================================================================
// C. Logout Contract
// =============================================================================

test('C1: logoutNewApi 区分 logged_out / already_expired / unconfirmed 且永不抛错', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');

  // 200 success:true -> logged_out
  st.clearAll();
  setUserSession(st, { id: 2, token: 't1', sid: 's1' });
  globalThis.fetch = async () => makeResponse({ jsonData: { success: true, data: { revoked_sid: 's1', cookie_cleared: true } } });
  let r = await api.logoutNewApi();
  assert.equal(r.status, 'logged_out');
  assert.equal(r.ok, true);
  assert.equal(st.state.session, null);

  // 401 -> already_expired
  setUserSession(st, { id: 2, token: 't2', sid: 's2' });
  globalThis.fetch = async () => makeResponse({ ok: false, status: 401, jsonData: { success: false, code: 'AUTH_UNAUTHORIZED' } });
  r = await api.logoutNewApi();
  assert.equal(r.status, 'already_expired');

  // 503 -> unconfirmed (not throw)
  setUserSession(st, { id: 2, token: 't3', sid: 's3' });
  globalThis.fetch = async () => makeResponse({ ok: false, status: 503, jsonData: { message: 'unavailable' } });
  r = await api.logoutNewApi();
  assert.equal(r.status, 'unconfirmed');
  assert.equal(r.httpStatus, 503);
  assert.equal(st.state.session, null);

  // 409 AUTH_SESSION_MISMATCH -> unconfirmed
  setUserSession(st, { id: 2, token: 't4', sid: 's4' });
  globalThis.fetch = async () => makeResponse({ ok: false, status: 409, jsonData: { success: false, code: 'AUTH_SESSION_MISMATCH' } });
  r = await api.logoutNewApi();
  assert.equal(r.status, 'unconfirmed');
  assert.equal(r.code, 'AUTH_SESSION_MISMATCH');

  // 200 invalid JSON -> unconfirmed
  setUserSession(st, { id: 2, token: 't5', sid: 's5' });
  globalThis.fetch = async () => makeResponse({ ok: true, status: 200, jsonThrows: true });
  r = await api.logoutNewApi();
  assert.equal(r.status, 'unconfirmed');
  assert.equal(r.reason, 'invalid_json');

  // 200 success:false -> unconfirmed
  setUserSession(st, { id: 2, token: 't6', sid: 's6' });
  globalThis.fetch = async () => makeResponse({ ok: true, status: 200, jsonData: { success: false, message: 'fail' } });
  r = await api.logoutNewApi();
  assert.equal(r.status, 'unconfirmed');
  assert.equal(r.reason, 'business_failure');

  // Network error -> unconfirmed
  setUserSession(st, { id: 2, token: 't7', sid: 's7' });
  globalThis.fetch = async () => { throw new TypeError('network down'); };
  r = await api.logoutNewApi();
  assert.equal(r.status, 'unconfirmed');
  assert.equal(r.reason, 'network_error');

  // Timeout -> unconfirmed
  setUserSession(st, { id: 2, token: 't8', sid: 's8' });
  globalThis.fetch = async (_url, opts) => new Promise((_res, rej) => {
    opts.signal.addEventListener('abort', () => rej(opts.signal.reason || new DOMException('Timeout', 'AbortError')));
  });
  r = await api.logoutNewApi({ timeoutMs: 30 });
  assert.equal(r.status, 'unconfirmed');
  assert.equal(r.reason, 'timeout');
  st.clearAll();
});

test('C2: 退出期间迟到的 refresh 与 login 响应不会恢复旧登录态', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  st.state.refreshAfter = 0;
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });

  const refreshGate = deferred();
  const loginGate = deferred();
  globalThis.fetch = async (url) => {
    if (url === '/api/user/auth/refresh') {
      await refreshGate.promise;
      return makeResponse({
        jsonData: {
          success: true,
          data: { access_token: 'resurrect-refresh', user: { id: 2, role: 1 }, session: { sid: 'sid-u2' } },
        },
      });
    }
    if (url === '/api/user/login') {
      await loginGate.promise;
      return makeResponse({
        jsonData: {
          success: true,
          data: { access_token: 'resurrect-login', user: { id: 2, role: 1 }, session: { sid: 'sid-u2' } },
        },
      });
    }
    return makeResponse({ jsonData: { success: true } });
  };

  const pRefresh = api.refreshAuthSession(st.state.generation);
  const pLogin = api.loginNewApi({ username: 'alice', password: 'pw' });
  const logoutRes = await api.logoutNewApi();
  assert.equal(logoutRes.status, 'logged_out');

  refreshGate.resolve();
  loginGate.resolve();
  assert.equal(await pRefresh, null);
  await assert.rejects(() => pLogin, (err) => err instanceof api.ApiError && err.code === 'REQUEST_STALE');
  assert.equal(st.state.session, null);
  assert.equal(st.state.authSessionId, '');
  st.clearAll();
});

test('C3(R4): logoutNewApi 响应头已返回但响应体停滞时仍按 timeoutMs 返回 unconfirmed', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-stall', sid: 'sid-stall' });

  let cancelled = false;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    body: { cancel: async () => { cancelled = true; } },
    json: () => new Promise((resolve) => {
      setTimeout(() => resolve({ success: true }), 220);
    }),
  });

  const t0 = Date.now();
  const res = await api.logoutNewApi({ timeoutMs: 25 });
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 'unconfirmed');
  assert.equal(res.reason, 'timeout');
  assert.equal(cancelled, true);
  assert.ok(elapsed < 160, `退出必须在时限内返回，实际耗时 ${elapsed}ms`);

  // Parent AbortController abort during body read -> unconfirmed / aborted
  setUserSession(st, { id: 2, token: 'tok-abort', sid: 'sid-abort' });
  const ac = new AbortController();
  const p = api.logoutNewApi({ signal: ac.signal, timeoutMs: 5000 });
  setTimeout(() => ac.abort(), 15);
  const res2 = await p;
  assert.equal(res2.status, 'unconfirmed');
  assert.equal(res2.reason, 'aborted');
  st.clearAll();
});

test('R5: New API 写接口拒绝损坏 HTTP 200（HTML/空对象/缺 success/数组）且不自动重发；家庭组接口不受影响', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });

  const badResponses = [
    () => makeResponse({ ok: true, status: 200, jsonThrows: true }), // HTML / invalid JSON
    () => makeResponse({ ok: true, status: 200, jsonData: {} }), // empty object
    () => makeResponse({ ok: true, status: 200, jsonData: { data: { id: 1 } } }), // missing success:true
    () => makeResponse({ ok: true, status: 200, jsonData: [] }), // array instead of envelope
  ];

  for (const mkResp of badResponses) {
    let hit = 0;
    globalThis.fetch = async () => {
      hit += 1;
      return mkResp();
    };
    await assert.rejects(
      () => api.createToken({ name: 'bad-200' }),
      (err) => err instanceof api.ApiError && err.code === 'INVALID_RESPONSE'
    );
    assert.equal(hit, 1, '损坏 HTTP 200 写操作严禁自动重发');

    hit = 0;
    await assert.rejects(
      () => api.toggleTokenStatus(12, 2),
      (err) => err instanceof api.ApiError && err.code === 'INVALID_RESPONSE'
    );
    assert.equal(hit, 1);

    hit = 0;
    await assert.rejects(
      () => api.deleteToken(12),
      (err) => err instanceof api.ApiError && err.code === 'INVALID_RESPONSE'
    );
    assert.equal(hit, 1);
  }

  // PUT phase of updateToken also rejects bad HTTP 200 envelope with zero retry
  let putHits = 0;
  globalThis.fetch = async (url, opts) => {
    if ((opts?.method || 'GET') === 'GET') {
      return makeResponse({
        jsonData: {
          success: true,
          data: {
            id: 12, name: 'ok', expired_time: -1, remain_quota: 0, unlimited_quota: true,
            model_limits_enabled: false, model_limits: '', allow_ips: '', group: '', cross_group_retry: false,
          },
        },
      });
    }
    putHits += 1;
    return makeResponse({ ok: true, status: 200, jsonThrows: true });
  };
  await assert.rejects(
    () => api.updateToken({ id: 12, name: 'bad-put-200' }),
    (err) => err instanceof api.ApiError && err.code === 'INVALID_RESPONSE'
  );
  assert.equal(putHits, 1);

  // Control: Family Gateway endpoints without `success` envelope still work
  globalThis.fetch = async () => makeResponse({ ok: true, status: 200, jsonData: { group: 'family01', health: { state: 'ok' } } });
  const usage = await api.fetchUsage(1);
  assert.equal(usage.group, 'family01');
  st.clearAll();
});

// =============================================================================
// D. Plaintext Key Cache & Async Race Protection
// =============================================================================

test('D1: 退出/切号后迟到的单个与批量明文 Key 响应（即使忽略 AbortSignal）绝不写入缓存', async () => {
  const { lStore, sStore } = setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-a', sid: 'sid-a' });

  const singleGate = deferred();
  const batchGate = deferred();
  globalThis.fetch = async (url) => {
    if (url === '/api/token/10/key') {
      // Deliberately ignore opts.signal to prove post-response validation works too
      await singleGate.promise;
      return makeResponse({ jsonData: { success: true, data: { key: makeFakeSk('user_a_secret_10') } } });
    }
    if (url === '/api/token/batch/keys') {
      await batchGate.promise;
      return makeResponse({
        jsonData: {
          success: true,
          data: { keys: { '11': makeFakeSk('user_a_secret_11'), '12': makeFakeSk('user_a_secret_12') } },
        },
      });
    }
    return makeResponse({ ok: false, status: 404 });
  };

  const pSingle = api.revealTokenKey(10);
  const pBatch = api.revealTokenKeysBatch([11, 12]);
  st.clearAll();
  setUserSession(st, { id: 3, token: 'tok-b', sid: 'sid-b' });

  singleGate.resolve();
  batchGate.resolve();
  await assert.rejects(() => pSingle);
  await assert.rejects(() => pBatch);

  assert.equal(st.state.revealedKeys.size, 0, '用户 B 缓存不得混入用户 A 的迟到明文 Key');
  assert.equal(lStore.size, 0);
  assert.equal(sStore.size, 0);
  st.clearAll();
});

test('D2: 真实 data.keys 批量格式与 clearRevealedKeys(id) 单条精准清理', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-a', sid: 'sid-a' });

  const batchGate = deferred();
  const singleGate = deferred();
  let singleAborted = false;
  globalThis.fetch = async (url, opts) => {
    if (url === '/api/token/21/key') {
      opts.signal.addEventListener('abort', () => { singleAborted = true; });
      await singleGate.promise;
      return makeResponse({ jsonData: { success: true, data: { key: makeFakeSk('item_21') } } });
    }
    if (url === '/api/token/batch/keys') {
      await batchGate.promise;
      return makeResponse({
        jsonData: {
          success: true,
          data: { keys: { '22': makeFakeSk('item_22'), '23': makeFakeSk('item_23') } },
        },
      });
    }
    return makeResponse({ ok: false, status: 404 });
  };

  const pSingle = api.revealTokenKey(21);
  const pBatch = api.revealTokenKeysBatch([22, 23]);

  // Clear single token 21 and 22 while in-flight
  st.clearRevealedKeys(21);
  st.clearRevealedKeys(22);
  assert.equal(singleAborted, true, 'clearRevealedKeys(21) 必须中止 21 的在途请求');

  singleGate.resolve();
  batchGate.resolve();
  await assert.rejects(() => pSingle);
  const batchOut = await pBatch;

  assert.equal(st.state.revealedKeys.has(21), false);
  assert.equal(st.state.revealedKeys.has(22), false);
  assert.equal(st.state.revealedKeys.get(23), makeFakeSk('item_23'));
  assert.deepEqual(batchOut, { 23: makeFakeSk('item_23') });

  // No-arg clearRevealedKeys clears everything
  st.clearRevealedKeys();
  assert.equal(st.state.revealedKeys.size, 0);
  st.clearAll();
});

// =============================================================================
// E. Login Verification Challenge Compatibility
// =============================================================================

test('E1: require_verification 登录挑战不建会话、不写 SID、不泄露 flow_token', async () => {
  const { lStore, sStore } = setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();

  const secretFlow = 'synth-flow-token-never-expose';
  globalThis.fetch = async () => makeResponse({
    jsonData: {
      success: true,
      data: {
        require_verification: true,
        flow_token: secretFlow,
        expires_at: 1800000300,
        methods: [{ method: '2fa', available: true }],
      },
    },
  });

  const res = await api.loginNewApi({ username: 'alice', password: 'pw' });
  assert.equal(res.require_verification, true);
  assert.equal(res.status, 'verification_required');
  assert.equal(res.native_fallback_url, '/sign-in?ui=native');
  assert.deepEqual(res.methods, [{ method: '2fa', available: true }]);
  assert.equal(JSON.stringify(res).includes(secretFlow), false, '不得向前端暴露 flow_token');
  assert.equal(st.state.session, null, '验证挑战不得建立普通登录态');
  assert.equal(st.state.authSessionId, '');
  assert.equal(lStore.size, 0);
  assert.equal(sStore.size, 0);
  st.clearAll();
});

// =============================================================================
// F. Unified Pagination Contract (0-based UI <-> 1-based New API)
// =============================================================================

test('F1: 42 条合成数据连续三页分页完整性（1、21、41）、size 封顶 100、空页及有界全量拉取', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });

  const all42 = Array.from({ length: 42 }, (_, i) => ({
    id: i + 1,
    model_name: `synth-model-${i + 1}`,
    name: `item-${i + 1}`,
  }));

  const seenUrls = [];
  globalThis.fetch = async (url) => {
    seenUrls.push(url);
    const parsed = new URL(url, 'https://example.test');
    const p = Number(parsed.searchParams.get('p') || '1');
    const ps = Math.min(100, Number(parsed.searchParams.get('page_size') || parsed.searchParams.get('size') || '20'));
    const start = (p - 1) * ps;
    const items = all42.slice(start, start + ps);
    return makeResponse({
      jsonData: {
        success: true,
        data: { page: p, page_size: ps, total: all42.length, items },
      },
    });
  };

  for (const label of ['tokens', 'tokens-search', 'logs-self', 'logs-admin', 'models-admin']) {
    const firstIds = [];
    for (let page = 0; page < 3; page += 1) {
      let res;
      if (label === 'tokens') res = await api.fetchTokens({ page, size: 20 });
      else if (label === 'tokens-search') res = await api.fetchTokens({ page, size: 20, keyword: 'item' });
      else if (label === 'logs-self') res = await api.fetchLogs({ admin: false, page, size: 20 });
      else if (label === 'logs-admin') res = await api.fetchLogs({ admin: true, page, size: 20 });
      else res = await api.fetchAdminModels({ page, size: 20 });

      assert.equal(res.page, page, `${label} 返回的 page 必须保持 0 基`);
      assert.equal(res.total, 42);
      assert.equal(res.size, 20);
      firstIds.push(label === 'models-admin' ? res.items[0].record_id : res.items[0].id);
    }
    assert.deepEqual(firstIds, [1, 21, 41], `${label} 三页首项必须是 1、21、41`);
  }

  // Verify upstream query params used 1-based p=1,2,3
  assert.ok(seenUrls.some((u) => u.includes('/api/token/?p=1&size=20')));
  assert.ok(seenUrls.some((u) => u.includes('/api/token/?p=3&size=20')));
  assert.ok(seenUrls.some((u) => u.includes('/api/token/search?keyword=item&p=2&size=20')));
  assert.ok(seenUrls.some((u) => u.includes('/api/log/self?p=3&page_size=20')));
  assert.ok(seenUrls.some((u) => u.includes('/api/log/?p=2&page_size=20')));
  assert.ok(seenUrls.some((u) => u.includes('/api/models/?p=3&page_size=20')));

  // size > 100 clamped to 100; empty page beyond end
  const clamped = await api.fetchTokens({ page: 5, size: 500 });
  assert.ok(seenUrls.some((u) => u.includes('/api/token/?p=6&size=100')));
  assert.equal(clamped.items.length, 0);
  assert.equal(clamped.size, 100);
  assert.equal(clamped.page, 5);

  // Bounded fetchAllAdminModels stops after 1 page when total=42 & pageSize=100
  const allModels = await api.fetchAllAdminModels({ pageSize: 100, maxPages: 10 });
  assert.equal(allModels.items.length, 42);
  assert.equal(allModels.pagesLoaded, 1);
  assert.equal(allModels.truncated, false);
  assert.equal(allModels.items[0].id, 'synth-model-1');
  assert.equal(allModels.items[0].record_id, 1);

  // Respect server-returned smaller page_size (e.g. 15) and cap loop with maxPages
  globalThis.fetch = async (url) => {
    const parsed = new URL(url, 'https://example.test');
    const p = Number(parsed.searchParams.get('p') || '1');
    const serverSize = 15;
    const start = (p - 1) * serverSize;
    return makeResponse({
      jsonData: {
        success: true,
        data: { page: p, page_size: serverSize, total: all42.length, items: all42.slice(start, start + serverSize) },
      },
    });
  };
  const capped = await api.fetchAllAdminModels({ pageSize: 100, maxPages: 2 });
  assert.equal(capped.pagesLoaded, 2);
  assert.equal(capped.items.length, 30);
  assert.equal(capped.truncated, true);
  st.clearAll();
});

test('F2(E): fetchAllAdminModels 按原始条数推进分页，首页含重复或无效记录仍拉取第 2 页且早停标记不完整', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  setUserSession(st, { id: 1, token: 'tok-admin', sid: 'sid-admin', role: 100 });

  const makePageItems = (start, count) =>
    Array.from({ length: count }, (_, i) => ({ id: start + i, model_name: `model-${start + i}` }));

  // (a) Page 1 has 100 raw items where 2 share the same model_name; total=101; page 2 has model-101
  const dupDataset = [...makePageItems(1, 99), { id: 100, model_name: 'model-1' }, { id: 101, model_name: 'model-101' }];
  let requestedPages = [];
  globalThis.fetch = async (url) => {
    const p = Number(new URL(url, 'https://example.test').searchParams.get('p') || '1');
    requestedPages.push(p);
    return makeResponse({
      jsonData: {
        success: true,
        data: { page: p, page_size: 100, total: 101, items: dupDataset.slice((p - 1) * 100, p * 100) },
      },
    });
  };
  let res = await api.fetchAllAdminModels({ pageSize: 100, maxPages: 10 });
  assert.deepEqual(requestedPages, [1, 2]);
  assert.equal(res.pagesLoaded, 2);
  assert.equal(res.truncated, false);
  assert.equal(res.items.length, 100);
  assert.ok(res.items.some((m) => m.id === 'model-101'));

  // (b) Page 1 has 100 raw items with 1 numeric-only invalid record { id: 999 }; total=101; page 2 has model-101
  const invalidDataset = [...makePageItems(1, 99), { id: 999 }, { id: 101, model_name: 'model-101' }];
  requestedPages = [];
  globalThis.fetch = async (url) => {
    const p = Number(new URL(url, 'https://example.test').searchParams.get('p') || '1');
    requestedPages.push(p);
    return makeResponse({
      jsonData: {
        success: true,
        data: { page: p, page_size: 100, total: 101, items: invalidDataset.slice((p - 1) * 100, p * 100) },
      },
    });
  };
  res = await api.fetchAllAdminModels({ pageSize: 100, maxPages: 10 });
  assert.deepEqual(requestedPages, [1, 2]);
  assert.equal(res.pagesLoaded, 2);
  assert.equal(res.truncated, false);
  assert.equal(res.items.length, 100);
  assert.ok(res.items.some((m) => m.id === 'model-101'));
  assert.equal(res.items.some((m) => m.id === '999'), false);

  // (c) Early empty page before explicit total=101 -> truncated:true
  requestedPages = [];
  globalThis.fetch = async (url) => {
    const p = Number(new URL(url, 'https://example.test').searchParams.get('p') || '1');
    requestedPages.push(p);
    return makeResponse({
      jsonData: {
        success: true,
        data: { page: p, page_size: 100, total: 101, items: p === 1 ? makePageItems(1, 100) : [] },
      },
    });
  };
  res = await api.fetchAllAdminModels({ pageSize: 100, maxPages: 10 });
  assert.deepEqual(requestedPages, [1, 2]);
  assert.equal(res.pagesLoaded, 2);
  assert.equal(res.truncated, true);
  assert.equal(res.items.length, 100);

  // (d) Early short page before explicit total=101 -> truncated:true
  requestedPages = [];
  globalThis.fetch = async (url) => {
    const p = Number(new URL(url, 'https://example.test').searchParams.get('p') || '1');
    requestedPages.push(p);
    return makeResponse({
      jsonData: {
        success: true,
        data: { page: p, page_size: 100, total: 101, items: makePageItems(1, 60) },
      },
    });
  };
  res = await api.fetchAllAdminModels({ pageSize: 100, maxPages: 10 });
  assert.deepEqual(requestedPages, [1]);
  assert.equal(res.pagesLoaded, 1);
  assert.equal(res.truncated, true);
  assert.equal(res.items.length, 60);

  // (e) Control: 101 distinct models across 2 pages -> complete
  const distinct101 = makePageItems(1, 101);
  requestedPages = [];
  globalThis.fetch = async (url) => {
    const p = Number(new URL(url, 'https://example.test').searchParams.get('p') || '1');
    requestedPages.push(p);
    return makeResponse({
      jsonData: {
        success: true,
        data: { page: p, page_size: 100, total: 101, items: distinct101.slice((p - 1) * 100, p * 100) },
      },
    });
  };
  res = await api.fetchAllAdminModels({ pageSize: 100, maxPages: 10 });
  assert.deepEqual(requestedPages, [1, 2]);
  assert.equal(res.pagesLoaded, 2);
  assert.equal(res.truncated, false);
  assert.equal(res.items.length, 101);
  st.clearAll();
});

// =============================================================================
// G. Model Metadata Normalization
// =============================================================================

test('G1: 模型元数据保留数字 record_id，禁止把数据库主键转为可调用模型名', async () => {
  setupEnv();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  setUserSession(st, { id: 2, token: 'tok-u2', sid: 'sid-u2' });

  globalThis.fetch = async (url) => {
    if (url.startsWith('/api/models/')) {
      return makeResponse({
        jsonData: {
          success: true,
          data: {
            page: 1,
            page_size: 100,
            total: 4,
            items: [
              { id: 17, model_name: 'example-flash', description: 'fast', enable_groups: ['family01'], supported_endpoints: ['/v1/chat/completions'] },
              { id: 99 }, // invalid: numeric PK without model_name -> must be dropped
              { id: 18, model_name: 'example-flash', tags: 'dup-newer' }, // duplicate merges
              'example-pro',
            ],
          },
        },
      });
    }
    return makeResponse({
      jsonData: {
        success: true,
        data: ['example-flash', { id: 42, model_name: 'example-neon' }, { id: 77 }],
      },
    });
  };

  const adminRes = await api.fetchAdminModels({ page: 0, size: 100 });
  assert.deepEqual(adminRes.items.map((m) => m.id), ['example-flash', 'example-pro']);
  assert.equal(adminRes.items[0].record_id, 18);
  assert.equal(adminRes.items[0].model_name, 'example-flash');
  assert.equal(adminRes.items[0].description, 'fast');
  assert.deepEqual(adminRes.items[0].enable_groups, ['family01']);
  assert.deepEqual(adminRes.items[0].supported_endpoint_types, ['/v1/chat/completions']);

  const userRes = await api.fetchUserModels();
  assert.deepEqual(userRes.map((m) => m.id), ['example-flash', 'example-neon']);
  assert.equal(userRes[1].record_id, 42);
  st.clearAll();
});

// =============================================================================
// H. Playground SSE Streaming Parser
// =============================================================================

test('H1: 演练场 SSE 完整区分 interrupted / complete / length / tool_calls / usage-only / malformed / UTF-8跨块 / abort / ApiError', async () => {
  setupEnv();
  const api = await loadEsm('panel/api.js');
  const sk = makeFakeSk('pg_sse_0001');

  // 1) Partial content then EOF -> interrupted, content preserved, zero auto-retry
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    return makeSseResponse([
      'data: {"choices":[{"delta":{"content":"半截回复"}}]}\n\n',
    ]);
  };
  let r = await api.streamPlaygroundChat({ apiKey: sk, model: 'example-flash', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(fetchCount, 1, '严禁自动重新发起模型生成');
  assert.equal(r.content, '半截回复');
  assert.equal(r.completionStatus, 'interrupted');
  assert.equal(r.completed, false);
  assert.equal(r.done, false);

  // 2) Normal DONE + finish_reason: stop -> complete
  globalThis.fetch = async () => makeSseResponse([
    'data: {"choices":[{"delta":{"content":"完成"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":10}}\n\n',
    'data: [DONE]\n\n',
  ]);
  r = await api.streamPlaygroundChat({ apiKey: sk, model: 'example-flash', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.completionStatus, 'complete');
  assert.equal(r.finishReason, 'stop');
  assert.equal(r.completed, true);
  assert.equal(r.done, true);

  // 3) finish_reason: length takes priority even with [DONE]
  globalThis.fetch = async () => makeSseResponse([
    'data: {"choices":[{"delta":{"content":"很长"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
    'data: [DONE]\n\n',
  ]);
  r = await api.streamPlaygroundChat({ apiKey: sk, model: 'example-flash', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.completionStatus, 'length');
  assert.equal(r.finishReason, 'length');
  assert.equal(r.completed, true);

  // 4) Normal tool_calls streaming delta -> complete with merged toolCalls
  globalThis.fetch = async () => makeSseResponse([
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_","arguments":"{\\"q\\":"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"info","arguments":"\\"hi\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
    'data: [DONE]\n\n',
  ]);
  r = await api.streamPlaygroundChat({ apiKey: sk, model: 'example-flash', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.completionStatus, 'complete');
  assert.equal(r.finishReason, 'tool_calls');
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].function.name, 'get_info');
  assert.equal(r.toolCalls[0].function.arguments, '{"q":"hi"}');

  // 5) Usage-only + [DONE] -> NOT complete (interrupted)
  globalThis.fetch = async () => makeSseResponse([
    'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":0,"total_tokens":5}}\n\n',
    'data: [DONE]\n\n',
  ]);
  r = await api.streamPlaygroundChat({ apiKey: sk, model: 'example-flash', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.completionStatus, 'interrupted');
  assert.equal(r.usage.total_tokens, 5);

  // 6) Corrupted trailing JSON frame -> malformed, prior content preserved
  globalThis.fetch = async () => makeSseResponse([
    'data: {"choices":[{"delta":{"content":"保留前文"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"截断',
  ]);
  r = await api.streamPlaygroundChat({ apiKey: sk, model: 'example-flash', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.content, '保留前文');
  assert.equal(r.completionStatus, 'malformed');
  assert.equal(r.completed, false);

  // 7) UTF-8 multi-byte char split across chunks + CRLF + keep-alive comment + no trailing newline
  const raw = ': keep-alive\r\n\r\ndata: {"choices":[{"delta":{"content":"白龙"}}]}\r\n\r\ndata: [DONE]';
  const bytes = new TextEncoder().encode(raw);
  const splitIdx = raw.indexOf('白') + 1;
  const fullBytes = bytes;
  const part1 = fullBytes.slice(0, Buffer.from(': keep-alive\r\n\r\ndata: {"choices":[{"delta":{"content":"').length + 1);
  const part2 = fullBytes.slice(part1.length);
  void splitIdx;
  globalThis.fetch = async () => makeSseResponse([part1, part2]);
  r = await api.streamPlaygroundChat({ apiKey: sk, model: 'example-flash', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.content, '白龙');
  assert.equal(r.completionStatus, 'complete');
  assert.equal(r.done, true);

  // 8) Manual abort throws AbortError and cancels/releases reader
  let cancelled = false;
  let released = false;
  const ac = new AbortController();
  globalThis.fetch = async () => makeSseResponse([
    () => new Promise((_res, rej) => {
      ac.signal.addEventListener('abort', () => rej(ac.signal.reason || new DOMException('Aborted', 'AbortError')));
    }),
  ], { onCancel: () => { cancelled = true; }, onRelease: () => { released = true; } });
  const abortPromise = api.streamPlaygroundChat({
    apiKey: sk,
    model: 'example-flash',
    messages: [{ role: 'user', content: 'hi' }],
    signal: ac.signal,
  });
  setTimeout(() => ac.abort(), 15);
  await assert.rejects(() => abortPromise, (err) => err && err.name === 'AbortError');
  assert.equal(cancelled, true);
  assert.equal(released, true);

  // 9) Confirmed upstream SSE error throws ApiError
  globalThis.fetch = async () => makeSseResponse([
    'data: {"error":{"code":503,"message":"overloaded"}}\n\n',
  ]);
  await assert.rejects(
    () => api.streamPlaygroundChat({ apiKey: sk, model: 'example-flash', messages: [{ role: 'user', content: 'hi' }] }),
    (err) => err instanceof api.ApiError && err.status === 503
  );
});
