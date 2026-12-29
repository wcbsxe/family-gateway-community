'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');

const REAL_FETCH = globalThis.fetch;
const ROOT = path.resolve(__dirname, '..');
const PANEL_DIR = path.join(ROOT, 'panel');

const loadEsm = async (relPath) => import(pathToFileURL(path.join(ROOT, relPath)).href);

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/microsoft-edge',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
];
const EDGE_BIN = EDGE_CANDIDATES.find((p) => fs.existsSync(p)) || '';

function makeFakeSk(suffix) {
  return ['sk', 'synthetic', suffix].join('-');
}

function flushMicrotasks(ticks = 8) {
  return (async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  })();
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

function jsonResp(body, status = 200, headers = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => (map.has(String(k).toLowerCase()) ? map.get(String(k).toLowerCase()) : null),
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function sseResp(chunks, { contentType = 'text/event-stream; charset=utf-8' } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : null) },
    body: {
      getReader: () => ({
        async read() {
          if (idx >= chunks.length) return { done: true, value: undefined };
          const item = chunks[idx++];
          if (typeof item === 'function') {
            const val = await item();
            if (val === null) return { done: true, value: undefined };
            return { done: false, value: encoder.encode(val) };
          }
          return { done: false, value: encoder.encode(item) };
        },
        releaseLock() {},
      }),
    },
  };
}

function installDom({ pathname = '/', search = '', hash = '' } = {}) {
  const byId = new Map();
  const winEvents = new Map();
  const docEvents = new Map();
  const historyLog = [];

  const makeNode = (tag = 'div', ns = '') => {
    const node = {
      tagName: tag.toUpperCase(),
      tag,
      ns,
      id: '',
      type: '',
      name: '',
      href: '',
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      open: false,
      selected: false,
      title: '',
      style: {},
      dataset: {},
      attrs: {},
      children: [],
      _ev: new Map(),
      classList: {
        _set() {
          return new Set((node.className || '').split(/\s+/).filter(Boolean));
        },
        add(...cls) {
          const s = this._set();
          cls.forEach((c) => s.add(c));
          node.className = [...s].join(' ');
        },
        remove(...cls) {
          const s = this._set();
          cls.forEach((c) => s.delete(c));
          node.className = [...s].join(' ');
        },
        toggle(c, force) {
          const s = this._set();
          const has = s.has(c);
          const next = force !== undefined ? Boolean(force) : !has;
          if (next) s.add(c);
          else s.delete(c);
          node.className = [...s].join(' ');
          return next;
        },
        contains(c) {
          return this._set().has(c);
        },
      },
      setAttribute(k, v) {
        this.attrs[k] = String(v);
        if (k === 'id') {
          this.id = String(v);
          byId.set(this.id, this);
        }
        if (k === 'class') this.className = String(v);
        if (k === 'href') this.href = String(v);
        if (k === 'type') this.type = String(v);
        if (k === 'title') this.title = String(v);
        if (k === 'name') this.name = String(v);
        if (k === 'value') this.value = String(v);
      },
      getAttribute(k) {
        return k in this.attrs ? this.attrs[k] : null;
      },
      removeAttribute(k) {
        delete this.attrs[k];
      },
      append(...items) {
        // Strict browser-faithful: convert null/undefined/false to literal string if caller forgot to filter
        for (const it of items) {
          if (typeof it === 'object' && it !== null) {
            if (it.id) byId.set(it.id, it);
            it.parentNode = this;
            this.children.push(it);
          } else {
            this.children.push({ tag: '#text', textContent: String(it), children: [], parentNode: this });
          }
        }
      },
      replaceChildren(...items) {
        for (const c of this.children) {
          if (c && c.parentNode === this) c.parentNode = null;
        }
        this.children = [];
        this.textContent = '';
        this.append(...items);
      },
      addEventListener(k, fn) {
        if (!this._ev.has(k)) this._ev.set(k, new Set());
        this._ev.get(k).add(fn);
      },
      removeEventListener(k, fn) {
        this._ev.get(k)?.delete(fn);
      },
      dispatch(k, ev = {}) {
        const evt = {
          preventDefault() {},
          stopPropagation() {},
          ...ev,
        };
        for (const fn of this._ev.get(k) || []) fn(evt);
        if (typeof this['on' + k] === 'function') this['on' + k](evt);
      },
      focus() {},
      remove() {
        this.removed = true;
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
          this.parentNode = null;
        }
      },
      querySelector() {
        return null;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 1280, height: 800 };
      },
    };
    return node;
  };

  const doc = {
    hidden: false,
    documentElement: makeNode('html'),
    body: makeNode('body'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (ns, tag) => makeNode(tag, ns),
    getElementById(id) {
      if (byId.has(id)) return byId.get(id);
      const walk = (n) => {
        if (!n) return null;
        if (n.id === id) {
          byId.set(id, n);
          return n;
        }
        for (const c of n.children || []) {
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(doc.body);
    },
    addEventListener(k, fn) {
      if (!docEvents.has(k)) docEvents.set(k, new Set());
      docEvents.get(k).add(fn);
    },
    removeEventListener(k, fn) {
      docEvents.get(k)?.delete(fn);
    },
  };

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    location: {
      origin: 'https://gateway.example.test',
      pathname,
      search,
      hash,
    },
    history: {
      pushState(_s, _t, url) {
        historyLog.push({ kind: 'push', url });
        const [p, h = ''] = String(url).split('#');
        win.location.pathname = p || '/';
        win.location.hash = h ? '#' + h : '';
      },
      replaceState(_s, _t, url) {
        historyLog.push({ kind: 'replace', url });
        const [p, h = ''] = String(url).split('#');
        win.location.pathname = p || '/';
        win.location.hash = h ? '#' + h : '';
      },
    },
    matchMedia: () => ({ matches: false }),
    addEventListener(k, fn) {
      if (!winEvents.has(k)) winEvents.set(k, new Set());
      winEvents.get(k).add(fn);
    },
    removeEventListener(k, fn) {
      winEvents.get(k)?.delete(fn);
    },
    dispatch(k, ev = {}) {
      for (const fn of winEvents.get(k) || []) fn(ev);
    },
  };

  const introRoot = makeNode('div');
  introRoot.id = 'intro-root';
  const appRoot = makeNode('div');
  appRoot.id = 'app';
  const overlayRoot = makeNode('div');
  overlayRoot.id = 'overlay-root';
  const toastRoot = makeNode('div');
  toastRoot.id = 'toast-root';
  for (const n of [introRoot, appRoot, overlayRoot, toastRoot]) byId.set(n.id, n);
  doc.body.append(introRoot, appRoot, overlayRoot, toastRoot);

  const lStore = new Map();
  const sStore = new Map();
  const storageEvents = [];
  const mkStore = (map, record = false) => ({
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => {
      map.set(String(k), String(v));
      if (record) storageEvents.push({ key: String(k), value: String(v) });
    },
    removeItem: (k) => {
      map.delete(String(k));
    },
    clear: () => {
      map.clear();
    },
  });

  globalThis.localStorage = mkStore(lStore, true);
  globalThis.sessionStorage = mkStore(sStore, false);
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  const clipboardWrites = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text) => {
          clipboardWrites.push(String(text));
        },
      },
      locks: {
        request: async (_name, _opts, fn) => fn(),
      },
    },
  });

  const textOf = (n) => {
    if (!n) return '';
    return [n.textContent || '', ...(n.children || []).map(textOf)].join(' ');
  };

  const findNodes = (n, pred, out = []) => {
    if (!n) return out;
    if (pred(n)) out.push(n);
    for (const c of n.children || []) findNodes(c, pred, out);
    return out;
  };

  const findButton = (root, labelIncludes) =>
    findNodes(
      root,
      (n) =>
        n.tagName === 'BUTTON' &&
        (textOf(n).includes(labelIncludes) ||
          String(n.title || '').includes(labelIncludes) ||
          String(n.attrs?.['aria-label'] || '').includes(labelIncludes))
    )[0] || null;

  return {
    doc,
    win,
    byId,
    historyLog,
    lStore,
    sStore,
    storageEvents,
    clipboardWrites,
    introRoot,
    appRoot,
    overlayRoot,
    toastRoot,
    textOf,
    findNodes,
    findButton,
  };
}

// =============================================================================
// 1. Static Hygiene, Pure LF, Zero XSS & Responsive CSS Rules
// =============================================================================

test('返修前端文件满足纯 LF、零 XSS 与桌面/手机响应式样式规则', () => {
  const edited = [
    'app.js',
    'views-login.js',
    'views-tokens.js',
    'views-models.js',
    'views-logs.js',
    'views-playground.js',
    'styles.css',
  ];
  for (const f of edited) {
    const src = fs.readFileSync(path.join(PANEL_DIR, f), 'utf8');
    assert.equal(src.includes('\r'), false, `${f} 必须为纯 LF`);
    if (f.endsWith('.js')) {
      assert.doesNotMatch(src, /\.innerHTML\s*=|\.outerHTML\s*=|\binsertAdjacentHTML\s*\(|\bdocument\.write\s*\(|\beval\s*\(|\bnew\s+Function\s*\(/, `${f} 禁止危险 HTML/eval`);
    }
  }
  const css = fs.readFileSync(path.join(PANEL_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.wd-pg-incomplete-bar/);
  assert.match(css, /\.wd-token-adv-box/);
  assert.match(css, /\.wd-login-notice-actions/);
  assert.match(css, /\.wd-tokens-size-select/);
  assert.match(css, /@media\s*\(max-width:\s*720px\)/);
  assert.match(css, /\.member-bottom-nav/);
});

// =============================================================================
// 2. Login: Single Broadcast & v1.0.0-rc.52 Verification Challenge Protection
// =============================================================================

test('views-login：识别 rc.52 验证挑战、阻断登录广播且绝不泄露 flow_token，保留单次成功广播与回退入口', async () => {
  const dom = installDom({ pathname: '/sign-in' });
  const st = await loadEsm('panel/state.js');
  const loginView = await loadEsm('panel/views-login.js');
  st.clearAll();

  // 1) Challenge detection covers rc.52 fields
  assert.equal(loginView.isVerificationChallenge({
    require_verification: true,
    flow_token: 'demo-flow',
    expires_at: 1899999999,
    methods: ['totp', 'passkey'],
  }), true);
  assert.equal(loginView.isVerificationChallenge({ data: { flow_token: 'tok-only-123' } }), true);
  assert.equal(loginView.isVerificationChallenge({ access_token: 'jwt', user: { id: 2 } }), false);

  // 2) Turnstile / encryption / passkey / OAuth fallback preserved
  assert.equal(loginView.detectNativeLoginReasons({ turnstile_check: true }).mustFallback, true);
  assert.equal(loginView.detectNativeLoginReasons({ password_login_encryption_enabled: true }).mustFallback, true);
  assert.equal(loginView.detectNativeLoginReasons({ passkey_login: true }).suggestNative, true);
  assert.equal(loginView.detectNativeLoginReasons({ github_oauth: true }).suggestNative, true);

  // 3) Submitting into verification challenge halts flow, broadcasts 0 login events, leaks 0 flow_token
  const secretFlow = 'FLOW_TOKEN_NEVER_LEAK_778899';
  let loginSuccessCalls = 0;
  dom.storageEvents.length = 0;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/api/user/login')) {
      return jsonResp({
        success: true,
        data: {
          require_verification: true,
          flow_token: secretFlow,
          expires_at: 1899999999,
          methods: ['totp', 'email'],
        },
      });
    }
    return jsonResp({ success: true, data: {} });
  };

  loginView.renderLoginView(dom.appRoot, {
    siteStatus: { password_login_enabled: true },
    onLoginSuccess: () => { loginSuccessCalls += 1; },
  });
  dom.doc.getElementById('loginUsername').value = 'alice';
  dom.doc.getElementById('loginPassword').value = 'synth-pw-1';
  const form = dom.findNodes(dom.appRoot, (n) => n.tagName === 'FORM')[0];
  form.dispatch('submit');
  await flushMicrotasks(20);

  assert.equal(loginSuccessCalls, 0, '验证挑战不得触发 onLoginSuccess');
  assert.equal(dom.storageEvents.filter((e) => e.key === st.AUTH_EVENT_KEY).length, 0, '验证挑战不得广播登录事件');
  assert.equal(dom.doc.getElementById('loginPassword').value, '', '验证挑战必须清空密码框');
  const rendered = dom.textOf(dom.appRoot);
  assert.match(rendered, /额外的安全验证/);
  assert.match(rendered, /TOTP/);
  assert.equal(rendered.includes(secretFlow), false, 'DOM 绝不得出现 flow_token');
  assert.equal(JSON.stringify([...dom.lStore.entries()]).includes(secretFlow), false, 'localStorage 绝不得出现 flow_token');
  assert.equal(JSON.stringify([...dom.sStore.entries()]).includes(secretFlow), false, 'sessionStorage 绝不得出现 flow_token');
  assert.equal(dom.win.location.pathname.includes(secretFlow), false, 'URL 绝不得出现 flow_token');
  const nativeLink = dom.findNodes(dom.appRoot, (n) => n.tagName === 'A' && n.href === '/sign-in?ui=native')[0];
  assert.ok(nativeLink, '必须提供 /sign-in?ui=native 引导链接');

  // 4) Normal login broadcasts exactly ONCE
  st.clearAll();
  dom.storageEvents.length = 0;
  let successCount = 0;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/api/user/login')) {
      return jsonResp({
        success: true,
        data: { access_token: 'synth-jwt-2', user: { id: 2, username: 'alice', role: 1 } },
      });
    }
    return jsonResp({ success: true, data: {} });
  };
  loginView.renderLoginView(dom.appRoot, {
    siteStatus: { password_login_enabled: true },
    onLoginSuccess: () => { successCount += 1; },
  });
  dom.doc.getElementById('loginUsername').value = 'alice';
  dom.doc.getElementById('loginPassword').value = 'synth-pw-2';
  dom.findNodes(dom.appRoot, (n) => n.tagName === 'FORM')[0].dispatch('submit');
  await flushMicrotasks(20);

  assert.equal(successCount, 1);
  const authBroadcasts = dom.storageEvents.filter((e) => e.key === st.AUTH_EVENT_KEY);
  assert.equal(authBroadcasts.length, 1, '成功登录只允许广播 1 次 login 事件');
  assert.match(authBroadcasts[0].value, /^login:/);

  // 5) Notice warning tone + reconfirm action rendered when unconfirmed logout / SESSION_CHANGED
  let reconfirmed = 0;
  loginView.renderLoginView(dom.appRoot, {
    siteStatus: { password_login_enabled: true },
    notice: '服务器退出状态未确认',
    noticeTone: 'warn',
    onReconfirmSession: () => { reconfirmed += 1; },
  });
  const reconfirmBtn = dom.findButton(dom.appRoot, '重新确认身份');
  assert.ok(reconfirmBtn);
  reconfirmBtn.dispatch('click');
  assert.equal(reconfirmed, 1);

  st.clearAll();
});

// =============================================================================
// 3. App Shell Pure Helpers: SESSION_CHANGED, 3-State Logout & Auth Event Kind
// =============================================================================

test('app.js：SESSION_CHANGED 识别、退出三态真实性判定与多标签事件解析', async () => {
  const savedWin = globalThis.window;
  const savedDoc = globalThis.document;
  delete globalThis.window;
  delete globalThis.document;
  try {
    const app = await loadEsm('panel/app.js');

    // SESSION_CHANGED recognition
    assert.equal(app.isSessionChangedError({ code: 'SESSION_CHANGED' }), true);
    assert.equal(app.isSessionChangedError({ data: { code: 'SESSION_CHANGED' } }), true);
    assert.equal(app.isSessionChangedError({ data: { error: { code: 'SESSION_CHANGED' } } }), true);
    assert.equal(app.isSessionChangedError({ identityChanged: true }), true);
    assert.equal(app.isSessionChangedError({ status: 401, message: 'expired' }), false);
    assert.equal(app.isSessionChangedError({ status: 500, message: 'boom' }), false);

    // 3-state logout classification: minimal { status } contract + NEVER report confirmed logout on failure / 503 / undefined
    assert.equal(app.classifyLogoutOutcome({ status: 'logged_out' }), 'logged_out');
    assert.equal(app.classifyLogoutOutcome({ status: 'already_expired' }), 'already_expired');
    assert.equal(app.classifyLogoutOutcome({ status: 'unconfirmed' }), 'unconfirmed');
    assert.equal(app.classifyLogoutOutcome({ ok: true, status: 'logged_out' }), 'logged_out');
    assert.equal(app.classifyLogoutOutcome({ ok: true, confirmed: true }), 'logged_out');
    assert.equal(app.classifyLogoutOutcome({ ok: true, status: 'already_expired' }), 'already_expired');
    assert.equal(app.classifyLogoutOutcome({ alreadyExpired: true }), 'already_expired');
    assert.equal(app.classifyLogoutOutcome(null, { status: 401 }), 'already_expired');
    assert.equal(app.classifyLogoutOutcome({ ok: false, status: 'unconfirmed' }), 'unconfirmed');
    assert.equal(app.classifyLogoutOutcome({ ok: false, httpStatus: 503 }), 'unconfirmed');
    assert.equal(app.classifyLogoutOutcome(null, new Error('network down')), 'unconfirmed');
    assert.equal(app.classifyLogoutOutcome(undefined), 'unconfirmed');
    assert.equal(app.classifyLogoutOutcome({}), 'unconfirmed');

    // Auth event parsing
    assert.equal(app.parseAuthEventKind('logout:1700000000'), 'logout');
    assert.equal(app.parseAuthEventKind('login:1700000001'), 'login');
    assert.equal(app.parseAuthEventKind('session_changed:1700000002'), 'session_changed');
    assert.equal(app.parseAuthEventKind('identity_changed:1700000003'), 'session_changed');
    assert.equal(app.parseAuthEventKind('other:123'), 'changed');
  } finally {
    if (savedWin !== undefined) globalThis.window = savedWin;
    if (savedDoc !== undefined) globalThis.document = savedDoc;
  }
});

// =============================================================================
// 4. Token Lossless Patch Edit, Group Preservation, Double-Submit & Race Guards
// =============================================================================

test('views-tokens：无损最小补丁区分四种语义、分组保护、防重复提交与敏感异步竞态', async () => {
  const dom = installDom({ pathname: '/keys' });
  const st = await loadEsm('panel/state.js');
  const apiMod = await loadEsm('panel/api.js');
  const tokensView = await loadEsm('panel/views-tokens.js');
  const hasSnapshotMerge = typeof apiMod.fetchTokenById === 'function';
  st.clearAll();
  st.state.session = { access_token: 'jwt', user: { id: 2, role: 1 } };

  const original = {
    id: 77,
    name: 'OldName',
    status: 1,
    key: makeFakeSk('secret_never_put_77'),
    used_quota: 88000,
    accessed_time: 1700000100,
    created_time: 1700000000,
    unlimited_quota: false,
    remain_quota: 1234567, // non-round integer that 2-decimal USD rounding would corrupt!
    expired_time: 1800000059, // has non-zero seconds (:59)
    model_limits_enabled: true,
    model_limits: 'gemini-4-neon,gemini-3.8-flash',
    group: 'vip-legacy',
    allow_ips: '10.0.0.0/8',
    cross_group_retry: false,
  };

  // Case 1: Only rename -> frontend patch NEVER sends remain_quota, expired_time, group, model_limits, allow_ips, status, etc.
  const renameOnly = tokensView.buildTokenEditPatch(
    original,
    { name: 'NewName', remain_quota: '2.47', expiryPreset: 'keep', group: '', model_limits: '' },
    { name: true, remain_quota: false, expired_time: false, group: false, model_limits: false, unlimited_quota: false, model_limits_enabled: false },
    500000
  );
  assert.equal(renameOnly.ok, true);
  assert.deepEqual(renameOnly.patch, { id: 77, name: 'NewName' });

  // Case 2: Explicitly cleared model_limits & group -> sends ''
  const clearedPatch = tokensView.buildTokenEditPatch(
    original,
    { model_limits: '   ', group: '' },
    { model_limits: true, group: true },
    500000
  );
  assert.equal(clearedPatch.ok, true);
  assert.deepEqual(clearedPatch.patch, { id: 77, model_limits: '', group: '' });

  // Case 3: Explicitly set quota to 0 -> sends remain_quota: 0
  const zeroQuotaPatch = tokensView.buildTokenEditPatch(
    original,
    { remain_quota: '0' },
    { remain_quota: true },
    500000
  );
  assert.equal(zeroQuotaPatch.ok, true);
  assert.deepEqual(zeroQuotaPatch.patch, { id: 77, remain_quota: 0 });

  // Case 4: Explicitly set booleans to false -> sends false without clearing model_limits
  const falseFlagsPatch = tokensView.buildTokenEditPatch(
    original,
    { model_limits_enabled: false },
    { model_limits_enabled: true },
    500000
  );
  assert.equal(falseFlagsPatch.ok, true);
  assert.deepEqual(falseFlagsPatch.patch, { id: 77, model_limits_enabled: false });

  // Case 5 (R6): Real edit modal with GET /api/token/77 detail snapshot + async controllable Promises
  // Verifies failed groups fetch preserves existing group, native link exists, double/triple clicks send only 1 GET & 1 PUT,
  // and layered assertion distinguishes sparse frontend patch from merged backend PUT payload.
  const getReached = deferred();
  const getDetailDef = deferred();
  const putReached = deferred();
  const saveDef = deferred();
  const getDetailHits = [];
  const putPayloads = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = String(opts.method || 'GET').toUpperCase();
    if (u.startsWith('/api/user/self/groups')) {
      return jsonResp({ success: false, message: 'groups unavailable' }, 503);
    }
    if (u === '/api/token/77' && method === 'GET') {
      getDetailHits.push(u);
      getReached.resolve();
      await getDetailDef.promise;
      return jsonResp({ success: true, data: { ...original } });
    }
    if (u === '/api/token/' && method === 'PUT') {
      putPayloads.push(JSON.parse(opts.body));
      putReached.resolve();
      await saveDef.promise;
      return jsonResp({ success: true, data: {} });
    }
    if (u.startsWith('/api/token/')) {
      return jsonResp({ success: true, data: { items: [{ ...original }], total: 1 } });
    }
    return jsonResp({ success: true, data: {} });
  };

  tokensView.renderTokensView(dom.appRoot, { admin: false, user: { id: 2, role: 1 } });
  await flushMicrotasks(20);

  const editBtn = dom.findButton(dom.appRoot, '编辑');
  assert.ok(editBtn);
  editBtn.dispatch('click');
  await flushMicrotasks(10);

  const modalText = dom.textOf(dom.overlayRoot);
  assert.match(modalText, /vip-legacy/);
  assert.match(modalText, /分组列表加载失败/);
  assert.match(modalText, /高级配置无损保留/);
  const nativeKeysLink = dom.findNodes(dom.overlayRoot, (n) => n.tagName === 'A' && n.href === '/keys?ui=native')[0];
  assert.ok(nativeKeysLink, '编辑弹窗必须提供 /keys?ui=native 入口');

  const nameInput = dom.findNodes(dom.overlayRoot, (n) => n.tagName === 'INPUT' && n.type === 'text')[0];
  nameInput.value = 'RenamedOnly';
  nameInput.dispatch('input');

  const saveBtn = dom.findButton(dom.overlayRoot, '保存修改');
  saveBtn.dispatch('click');
  saveBtn.dispatch('click'); // duplicate click while GET/PUT in flight must be ignored
  assert.equal(saveBtn.disabled, true, '保存期间按钮必须禁用');

  if (hasSnapshotMerge) {
    await getReached.promise;
    saveBtn.dispatch('click'); // extra click while GET detail is pending
    assert.equal(getDetailHits.length, 1, '重复点击不得触发两次 GET /api/token/77');
    assert.equal(putPayloads.length, 0, '详情未返回前不得提前发出 PUT');
    getDetailDef.resolve();
  }

  await putReached.promise;
  saveBtn.dispatch('click'); // extra click while PUT is pending
  assert.equal(putPayloads.length, 1, '重复点击不得提交两次 PUT');

  if (hasSnapshotMerge) {
    const sent = putPayloads[0];
    assert.equal(sent.id, 77);
    assert.equal(sent.name, 'RenamedOnly');
    assert.equal(sent.remain_quota, 1234567, '合并 PUT 必须保留原始整数 remain_quota');
    assert.equal(sent.expired_time, 1800000059, '合并 PUT 必须保留原始 expired_time（含秒数）');
    assert.equal(sent.group, 'vip-legacy', '合并 PUT 必须保留原始分组');
    assert.equal(sent.allow_ips, '10.0.0.0/8', '合并 PUT 必须保留原始 IP 限制');
    assert.equal(sent.model_limits_enabled, true);
    assert.equal(sent.model_limits, 'gemini-4-neon,gemini-3.8-flash');
    assert.equal(sent.unlimited_quota, false);
    assert.equal('key' in sent, false, '合并 PUT 严禁提交密钥 key');
    assert.equal('used_quota' in sent, false, '合并 PUT 严禁提交只读 used_quota');
    assert.equal('accessed_time' in sent, false, '合并 PUT 严禁提交只读 accessed_time');
    assert.equal('created_time' in sent, false, '合并 PUT 严禁提交只读 created_time');
    assert.equal('status' in sent, false, '合并 PUT 不应混入 status');
  } else {
    assert.deepEqual(putPayloads[0], { id: 77, name: 'RenamedOnly' }, '旧基线环境前端仍只提交 id 与改动字段');
  }

  saveDef.resolve();
  await flushMicrotasks(25);

  // Case 5b (R6 failure control): Detail snapshot missing critical fields / unavailable -> 0 PUTs on merged API & NO success toast
  dom.toastRoot.replaceChildren();
  const failPutPayloads = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = String(opts.method || 'GET').toUpperCase();
    if (u.startsWith('/api/user/self/groups')) return jsonResp({ success: true, data: {} });
    if (u === '/api/token/77' && method === 'GET') {
      // Missing critical fields / mismatched ID snapshot must fail closed
      return jsonResp({ success: true, data: { id: 999, name: 'corrupted-snapshot' } });
    }
    if (u === '/api/token/' && method === 'PUT') {
      failPutPayloads.push(JSON.parse(opts.body));
      return jsonResp({ success: false, code: 'TOKEN_SNAPSHOT_UNAVAILABLE', message: '无法读取令牌完整配置' }, 502);
    }
    if (u.startsWith('/api/token/')) {
      return jsonResp({ success: true, data: { items: [{ ...original }], total: 1 } });
    }
    return jsonResp({ success: true, data: {} });
  };
  tokensView.renderTokensView(dom.appRoot, { admin: false, user: { id: 2, role: 1 } });
  await flushMicrotasks(20);
  dom.findButton(dom.appRoot, '编辑').dispatch('click');
  await flushMicrotasks(10);
  const failNameInput = dom.findNodes(dom.overlayRoot, (n) => n.tagName === 'INPUT' && n.type === 'text')[0];
  failNameInput.value = 'ShouldFail';
  failNameInput.dispatch('input');
  dom.findButton(dom.overlayRoot, '保存修改').dispatch('click');
  await flushMicrotasks(25);
  if (hasSnapshotMerge) {
    assert.equal(failPutPayloads.length, 0, '详情损坏或 ID 不一致时不得发出 PUT');
  }
  assert.doesNotMatch(dom.textOf(dom.toastRoot), /已无损更新|令牌配置已更新/, '保存失败对照绝不得提示成功');
  assert.ok(dom.textOf(dom.overlayRoot).includes('无法读取令牌完整配置') || dom.textOf(dom.overlayRoot).includes('失败'), '失败对照必须在弹窗展示错误原因');
  const cancelBtn = dom.findButton(dom.overlayRoot, '取消');
  if (cancelBtn) cancelBtn.dispatch('click');

  // Case 6: Rapid "演练场试用" clicks -> last click wins; stale unmount never updates state
  const skADef = deferred();
  const skBDef = deferred();
  const skA = makeFakeSk('tok_a_1111');
  const skB = makeFakeSk('tok_b_2222');
  const opened = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u === '/api/token/1/key' && opts.method === 'POST') {
      await skADef.promise;
      return jsonResp({ success: true, data: { key: skA.slice(3) } });
    }
    if (u === '/api/token/2/key' && opts.method === 'POST') {
      await skBDef.promise;
      return jsonResp({ success: true, data: { key: skB.slice(3) } });
    }
    if (u.startsWith('/api/token/')) {
      return jsonResp({
        success: true,
        data: {
          items: [
            { id: 1, name: 'TokenA', status: 1, unlimited_quota: true },
            { id: 2, name: 'TokenB', status: 1, unlimited_quota: true },
          ],
          total: 2,
        },
      });
    }
    return jsonResp({ success: true, data: {} });
  };

  st.state.revealedKeys.clear();
  st.state.playgroundKey = '';
  const cleanup = tokensView.renderTokensView(dom.appRoot, {
    admin: false,
    user: { id: 2, role: 1 },
    onOpenPlayground: (tok, sk) => opened.push({ id: tok.id, sk }),
  });
  await flushMicrotasks(20);

  const tryBtns = dom.findNodes(dom.appRoot, (n) => n.tagName === 'BUTTON' && dom.textOf(n).includes('演练场试用'));
  assert.equal(tryBtns.length, 2);
  tryBtns[0].dispatch('click');
  tryBtns[1].dispatch('click');
  skBDef.resolve();
  await flushMicrotasks(15);
  skADef.resolve();
  await flushMicrotasks(15);

  assert.equal(opened.length, 1, '快速切换后仅最后一次点击应生效');
  assert.equal(opened[0].id, 2);
  assert.equal(opened[0].sk, skB);

  cleanup();
  st.clearAll();
});

// =============================================================================
// 5. 42-Record 3-Page 0-Based Pagination (Tokens, Search, Member & Admin Logs)
// =============================================================================

test('分页交互：42 条记录每页 20 条在令牌列表、搜索、成员日志与管理员日志中保持 0 基页码与末页删除回退', async () => {
  const dom = installDom();
  const st = await loadEsm('panel/state.js');
  const tokensView = await loadEsm('panel/views-tokens.js');
  const logsView = await loadEsm('panel/views-logs.js');
  st.clearAll();
  st.state.session = { access_token: 'jwt', user: { id: 1, role: 100 } };

  const makeItems = (prefix, count) =>
    Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      name: `${prefix}-${i + 1}`,
      model_name: 'gemini-4-neon',
      token_name: `Key-${i + 1}`,
      created_at: 1700000000 + i,
      type: 2,
      status: 1,
      unlimited_quota: true,
    }));

  // 1) Token list: 42 items across 3 pages (20 / 20 / 2) + delete last item on page 2 steps back to page 1
  // Supports both legacy 0-based wire p (0,1,2) and contract 1-based wire p (1,2,3) without double-conversion
  let allTokens = makeItems('Tok', 42);
  let tokenWireBase = null;
  const requestedTokenUrls = [];
  const tokenPageParam = (u) => Number(new URLSearchParams(u.split('?')[1]).get('p'));
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/user/self/groups')) return jsonResp({ success: true, data: {} });
    if (opts.method === 'DELETE' && u.startsWith('/api/token/')) {
      const id = Number(u.split('/').pop());
      allTokens = allTokens.filter((t) => t.id !== id);
      return jsonResp({ success: true, data: {} });
    }
    if (u.startsWith('/api/token/search') || u.startsWith('/api/token/')) {
      requestedTokenUrls.push(u);
      const qs = new URLSearchParams(u.split('?')[1]);
      const pWire = Number(qs.get('p'));
      if (tokenWireBase === null) tokenWireBase = pWire;
      const pZero = pWire - tokenWireBase;
      const size = Number(qs.get('size'));
      return jsonResp({ success: true, data: { total: allTokens.length, items: allTokens.slice(pZero * size, (pZero + 1) * size) } });
    }
    return jsonResp({ success: true, data: {} });
  };

  tokensView.renderTokensView(dom.appRoot, { admin: false, user: { id: 2, role: 1 } });
  await flushMicrotasks(20);
  assert.ok(tokenWireBase === 0 || tokenWireBase === 1, `分页起始页码必须为 0 或 1，禁止重复转换，实际: ${tokenWireBase}`);
  assert.equal(tokenPageParam(requestedTokenUrls.at(-1)), tokenWireBase);
  assert.match(requestedTokenUrls.at(-1), /size=20/);
  assert.match(dom.textOf(dom.appRoot), /第 1 \/ 3 页/);

  dom.findButton(dom.appRoot, '下一页').dispatch('click');
  await flushMicrotasks(20);
  assert.equal(tokenPageParam(requestedTokenUrls.at(-1)), tokenWireBase + 1);
  assert.match(dom.textOf(dom.appRoot), /第 2 \/ 3 页/);

  dom.findButton(dom.appRoot, '下一页').dispatch('click');
  await flushMicrotasks(20);
  assert.equal(tokenPageParam(requestedTokenUrls.at(-1)), tokenWireBase + 2);
  assert.match(dom.textOf(dom.appRoot), /第 3 \/ 3 页/);
  assert.equal(dom.findButton(dom.appRoot, '下一页').disabled, true, '末页必须禁用下一页');

  // Search resets page back to first page
  const searchInput = dom.findNodes(dom.appRoot, (n) => n.type === 'search')[0];
  searchInput.value = 'Tok';
  dom.findButton(dom.appRoot, '搜索').dispatch('click');
  await flushMicrotasks(20);
  assert.match(requestedTokenUrls.at(-1), /\/api\/token\/search\?/);
  assert.equal(tokenPageParam(requestedTokenUrls.at(-1)), tokenWireBase);

  // Navigate to page 2 (3rd page) and delete the last remaining single item -> auto clamp back to 2nd page
  allTokens = makeItems('Tok', 41); // 3rd page has exactly 1 item
  dom.findButton(dom.appRoot, '下一页').dispatch('click');
  await flushMicrotasks(15);
  dom.findButton(dom.appRoot, '下一页').dispatch('click');
  await flushMicrotasks(15);
  assert.match(dom.textOf(dom.appRoot), /第 3 \/ 3 页/);
  dom.findButton(dom.appRoot, '删除').dispatch('click');
  await flushMicrotasks(5);
  const confirmDel = dom.findButton(dom.overlayRoot, '确认删除');
  assert.ok(confirmDel);
  confirmDel.dispatch('click');
  await flushMicrotasks(25);
  assert.equal(tokenPageParam(requestedTokenUrls.at(-1)), tokenWireBase + 1, '删除末页最后一项后必须回退至第 2 页');
  assert.match(dom.textOf(dom.appRoot), /第 2 \/ 2 页/);

  // 2) Member & Admin logs: 42 items across 3 pages + page size change resets to first page
  const allLogs = makeItems('Log', 42);
  for (const adminFlag of [false, true]) {
    const logUrls = [];
    let logWireBase = null;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.startsWith('/api/log/')) {
        if (!u.includes('/stat')) logUrls.push(u);
        const qs = new URLSearchParams(u.split('?')[1]);
        const pWire = Number(qs.get('p') || 0);
        if (!u.includes('/stat') && logWireBase === null) logWireBase = pWire;
        const pZero = u.includes('/stat') ? 0 : pWire - (logWireBase ?? 0);
        const size = Number(qs.get('page_size') || qs.get('size') || 20);
        return jsonResp({ success: true, data: { total: allLogs.length, items: allLogs.slice(pZero * size, (pZero + 1) * size) } });
      }
      return jsonResp({ success: true, data: {} });
    };
    const cleanup = logsView.renderLogsView(dom.appRoot, { admin: adminFlag, user: { id: adminFlag ? 1 : 2, role: adminFlag ? 100 : 1 } });
    await flushMicrotasks(20);
    assert.ok(logWireBase === 0 || logWireBase === 1, `日志起始页码必须为 0 或 1，实际: ${logWireBase}`);
    assert.match(dom.textOf(dom.appRoot), /第 1 \/ 3 页/);
    dom.findButton(dom.appRoot, '下一页').dispatch('click');
    await flushMicrotasks(20);
    dom.findButton(dom.appRoot, '下一页').dispatch('click');
    await flushMicrotasks(20);
    assert.match(dom.textOf(dom.appRoot), /第 3 \/ 3 页/);
    const lastLogUrl = logUrls.at(-1);
    assert.match(lastLogUrl, adminFlag ? /^\/api\/log\/\?/ : /^\/api\/log\/self\?/);
    assert.equal(tokenPageParam(lastLogUrl), logWireBase + 2);
    assert.match(lastLogUrl, /(page_size|size)=20/);
    assert.equal(dom.findButton(dom.appRoot, '下一页').disabled, true);

    // Changing page size resets page to first page
    const sizeSel = dom.findNodes(dom.appRoot, (n) => n.tagName === 'SELECT' && n.className.includes('wd-logs-size-select'))[0];
    sizeSel.value = '50';
    sizeSel.dispatch('change');
    await flushMicrotasks(20);
    assert.equal(tokenPageParam(logUrls.at(-1)), logWireBase);
    assert.match(logUrls.at(-1), /(page_size|size)=50/);
    cleanup();
  }

  st.clearAll();
});

// =============================================================================
// 6. Model Plaza: Real Callable Name vs Numeric DB PK & User Selection Wins
// =============================================================================

test('views-models 与演练场：严格区分数据库数字主键与真实模型名，异步列表不得覆盖用户已选模型', async () => {
  const dom = installDom({ pathname: '/models' });
  const st = await loadEsm('panel/state.js');
  const modelsView = await loadEsm('panel/views-models.js');
  const pgView = await loadEsm('panel/views-playground.js');
  st.clearAll();
  st.state.session = { access_token: 'jwt', user: { id: 2, role: 1 } };

  // Pure function rejects numeric DB PKs and supports { id, record_id, model_name } contract
  assert.equal(modelsView.resolveCallableModelId({ id: 'gemini-4-neon', record_id: 17, model_name: 'gemini-4-neon' }), 'gemini-4-neon');
  assert.equal(modelsView.resolveCallableModelId({ id: 99, model_name: 'gemini-4-neon' }), 'gemini-4-neon');
  assert.equal(modelsView.resolveCallableModelId({ id: '99', callable_id: 'gemini-4-carbon' }), 'gemini-4-carbon');
  assert.equal(modelsView.resolveCallableModelId({ id: 123 }), '');
  assert.equal(modelsView.resolveCallableModelId({ id: '456' }), '');

  const tried = [];
  st.state.modelsData = [
    { id: 'gemini-4-neon', record_id: 17, model_name: 'gemini-4-neon', owned_by: 'google' },
    { id: 100, model_name: 'gemini-4-carbon', owned_by: 'google' },
    { id: 101 }, // invalid numeric-only row must be ignored
  ];
  globalThis.fetch = async () => jsonResp({ success: true, data: st.state.modelsData });

  modelsView.renderModelsView(dom.appRoot, {
    admin: false,
    congestion: { window_min: 15, models: { 'gemini-4-carbon': { overloaded: 2, avg_wait_s: 60 } } },
    quotaPools: { 'gemini-4-neon': { reference: { requests: 100 }, estimated_remaining: { requests: 80, tokens: 50000 } } },
    onTryModel: (id) => tried.push(id),
  });

  const text = dom.textOf(dom.appRoot);
  assert.match(text, /gemini-4-neon/);
  assert.match(text, /gemini-4-carbon/);
  assert.match(text, /拥挤 2 次 503/);
  assert.match(text, /池剩余约/);
  assert.equal(/\b17\b/.test(text), false, 'record_id 数据库主键不得作为模型展示');
  assert.equal(/\b101\b/.test(text), false, '纯数字主键记录不得作为模型展示');

  const copyBtns = dom.findNodes(dom.appRoot, (n) => n.tagName === 'BUTTON' && dom.textOf(n).includes('复制模型 ID'));
  copyBtns[0].dispatch('click');
  await flushMicrotasks(5);
  // Models sort alphabetically: gemini-4-carbon comes before gemini-4-neon
  assert.equal(dom.clipboardWrites[0], 'gemini-4-carbon');

  const tryBtns = dom.findNodes(dom.appRoot, (n) => n.tagName === 'BUTTON' && dom.textOf(n).includes('在演练场对话'));
  tryBtns[0].dispatch('click');
  assert.equal(tried[0], 'gemini-4-carbon');

  // Async model list load must NOT overwrite user's selected model
  st.state.modelsData = [];
  const modelsDef = deferred();
  globalThis.fetch = async () => {
    await modelsDef.promise;
    return jsonResp({
      success: true,
      data: [
        { id: 1, model_name: 'alpha-first-model' },
        { id: 2, model_name: 'gemini-4-carbon' },
      ],
    });
  };
  const pgCleanup = pgView.renderPlaygroundView(dom.appRoot, { admin: false, user: { id: 2, role: 1 } });
  const modelSel = dom.doc.getElementById('pgModelSelect');
  modelSel.value = 'gemini-4-carbon';
  modelSel.dispatch('change');
  modelsDef.resolve();
  await flushMicrotasks(20);
  assert.equal(st.state.playgroundModel, 'gemini-4-carbon', '异步加载完成不得覆盖用户已选模型');
  assert.equal(modelSel.value, 'gemini-4-carbon');
  pgCleanup();
  st.clearAll();
});

// =============================================================================
// 7. Playground Lifecycle: Finish States, History Filter, Key Clear, Remount & Clear-in-Flight
// =============================================================================

test('views-playground：五种结束状态、默认不带入不完整历史、清空 Key 防回填、切页回页续流与清空会话取消任务', async () => {
  const dom = installDom({ pathname: '/playground' });
  const st = await loadEsm('panel/state.js');
  const pgView = await loadEsm('panel/views-playground.js');
  st.clearAll();
  st.state.session = { access_token: 'jwt', user: { id: 2, role: 1 } };
  st.state.modelsData = [{ id: 1, model_name: 'gemini-4-neon' }];

  // 1) Classify all terminal states including contract completionStatus (complete / length / interrupted / malformed)
  assert.equal(pgView.classifyStreamOutcome({ res: { completionStatus: 'complete', finishReason: 'stop' } }).finishStatus, 'completed');
  assert.equal(pgView.classifyStreamOutcome({ res: { completionStatus: 'length', finishReason: 'length' } }).finishStatus, 'length');
  assert.equal(pgView.classifyStreamOutcome({ res: { completionStatus: 'interrupted' } }).finishStatus, 'interrupted');
  assert.equal(pgView.classifyStreamOutcome({ res: { completionStatus: 'malformed' } }).finishStatus, 'malformed');
  assert.equal(pgView.classifyStreamOutcome({ res: { finishReason: 'stop', completed: true } }).finishStatus, 'completed');
  assert.equal(pgView.classifyStreamOutcome({ res: { finishReason: 'length' } }).finishStatus, 'length');
  assert.equal(pgView.classifyStreamOutcome({ userAborted: true }).finishStatus, 'aborted');
  assert.equal(pgView.classifyStreamOutcome({ res: { sawDone: false, incomplete: true } }).finishStatus, 'interrupted');
  assert.equal(pgView.classifyStreamOutcome({ err: Object.assign(new Error('upstream fail'), { status: 503 }) }).finishStatus, 'error');

  // 2) History excludes incomplete / malformed replies unless keepInHistory === true
  const built = pgView.buildChatPayloadMessages('sys', [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'half-reply', finishStatus: 'interrupted', incomplete: true, keepInHistory: false },
    { role: 'assistant', content: 'broken-json-reply', finishStatus: 'malformed', incomplete: true, keepInHistory: false },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'kept-reply', finishStatus: 'length', incomplete: true, keepInHistory: true },
    { role: 'user', content: 'q3' },
  ]);
  assert.deepEqual(built.map((m) => m.content), ['sys', 'q1', 'q2', 'kept-reply', 'q3']);

  // 3) Clear Key invalidates pending revealTokenKey response so it never refills input
  const lateKeyDef = deferred();
  const lateSk = makeFakeSk('late_should_not_fill');
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/token/')) {
      if (opts.method === 'POST') {
        await lateKeyDef.promise;
        return jsonResp({ success: true, data: { key: lateSk.slice(3) } });
      }
      return jsonResp({ success: true, data: { items: [{ id: 5, name: 'K5', status: 1 }], total: 1 } });
    }
    return jsonResp({ success: true, data: {} });
  };
  let cleanup = pgView.renderPlaygroundView(dom.appRoot, { admin: false, user: { id: 2, role: 1 } });
  dom.findButton(dom.appRoot, '拉取我的令牌').dispatch('click');
  await flushMicrotasks(10);
  dom.findButton(dom.appRoot, '清空 Key').dispatch('click');
  lateKeyDef.resolve();
  await flushMicrotasks(20);
  assert.equal(st.state.playgroundKey, '');
  assert.equal(dom.doc.getElementById('pgKeyInput').value, '', '清空 Key 后迟到请求不得回填输入框');
  cleanup();

  // 4) Internal route switch & remount continues live stream cleanly without freezing
  const chunk2Def = deferred();
  let streamCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url) === '/v1/chat/completions') {
      streamCalls += 1;
      return sseResp([
        'data: {"choices":[{"delta":{"content":"前半段"}}]}\n\n',
        async () => {
          await chunk2Def.promise;
          return 'data: {"choices":[{"delta":{"content":"后半段"},"finish_reason":"length"}]}\n\n';
        },
        'data: [DONE]\n\n',
      ]);
    }
    return jsonResp({ success: true, data: {} });
  };

  st.state.playgroundKey = makeFakeSk('live_stream_key_1');
  const firstContainer = dom.doc.createElement('div');
  cleanup = pgView.renderPlaygroundView(firstContainer, { admin: false, user: { id: 2, role: 1 } });
  dom.doc.getElementById('pgPromptInput').value = '开始流式';
  const sendBtn1 = dom.doc.getElementById('pgSendBtn');
  sendBtn1.dispatch('click');
  sendBtn1.dispatch('click'); // duplicate click ignored!
  await flushMicrotasks(15);
  assert.equal(streamCalls, 1, '重复点击发送不得造成多次消费');
  assert.equal(st.state.playgroundStreaming, true);

  // Unmount old view (simulating switching to /models)
  cleanup();
  // Return to playground (simulating switching back to /playground or toggling theme)
  const secondContainer = dom.doc.createElement('div');
  cleanup = pgView.renderPlaygroundView(secondContainer, { admin: false, user: { id: 2, role: 1 } });
  assert.equal(dom.doc.getElementById('pgSendBtn').hidden, true, '返回演练场时应继续显示生成中状态');

  chunk2Def.resolve();
  await flushMicrotasks(30);

  const secondText = dom.textOf(secondContainer);
  assert.match(secondText, /前半段后半段/);
  assert.equal(st.state.playgroundStreaming, false, '流结束后新视图不得永久卡在生成中');
  assert.equal(dom.doc.getElementById('pgSendBtn').hidden, false);

  // 4b) Verify length / malformed bubbles render explicit "回复可能不完整" notice
  const stateBox = dom.doc.createElement('div');
  st.state.playgroundMessages = [
    { id: 901, role: 'user', content: 'test-len', createdAt: Date.now() },
    {
      id: 902,
      role: 'assistant',
      content: '截断正文',
      finishStatus: 'length',
      incomplete: true,
      incompleteNote: '已达到输出长度上限，回复可能不完整。',
      keepInHistory: false,
      createdAt: Date.now(),
    },
    {
      id: 903,
      role: 'assistant',
      content: '部分残余正文',
      finishStatus: 'malformed',
      incomplete: true,
      incompleteNote: '上游流式数据格式异常，回复可能不完整（未自动重试）。',
      keepInHistory: false,
      createdAt: Date.now(),
    },
  ];
  cleanup();
  cleanup = pgView.renderPlaygroundView(stateBox, { admin: false, user: { id: 2, role: 1 } });
  const lenText = dom.textOf(stateBox);
  assert.match(lenText, /达到长度上限/);
  assert.match(lenText, /响应格式异常/);
  assert.match(lenText, /回复可能不完整/);
  assert.match(lenText, /默认不带入下轮上下文/);

  // 4c) Toggle explicit keep-in-history button
  const keepBtn = dom.findButton(stateBox, '保留到下轮上下文');
  assert.ok(keepBtn);
  keepBtn.dispatch('click');
  assert.equal(st.state.playgroundMessages[1].keepInHistory, true);
  assert.match(dom.textOf(stateBox), /已手动保留到下轮上下文/);

  // 4d) Reset back to secondContainer for clear-during-stream check
  cleanup();
  st.state.playgroundMessages = [];
  cleanup = pgView.renderPlaygroundView(secondContainer, { admin: false, user: { id: 2, role: 1 } });

  // 5) Clear chat during active stream cancels signal first
  const hangDef = deferred();
  let capturedSignal = null;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === '/v1/chat/completions') {
      capturedSignal = opts.signal;
      return sseResp([
        async () => {
          await hangDef.promise;
          return 'data: {"choices":[{"delta":{"content":"不应出现"}}]}\n\n';
        },
      ]);
    }
    return jsonResp({ success: true, data: {} });
  };
  dom.doc.getElementById('pgPromptInput').value = '会被清空的提问';
  dom.doc.getElementById('pgSendBtn').dispatch('click');
  await flushMicrotasks(10);
  dom.findButton(secondContainer, '清空对话').dispatch('click');
  assert.equal(capturedSignal.aborted, true, '清空会话必须先取消在途生成任务');
  assert.equal(st.state.playgroundMessages.length, 0);
  assert.equal(st.state.playgroundStreaming, false);
  hangDef.resolve();
  await flushMicrotasks(15);
  assert.equal(st.state.playgroundMessages.length, 0);

  cleanup();
  st.clearAll();
});

// =============================================================================
// 8. Real Headless Edge Browser Check (Desktop 1440×900 & Mobile 390×844)
// =============================================================================

async function waitForHttp(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test('实机无头 Edge 渲染检查：桌面 1440×900 与手机 390×844 零溢出、零报错、零 CSP 违规', { skip: !EDGE_BIN, timeout: 35000 }, async (t) => {
  globalThis.fetch = REAL_FETCH;
  const html = fs.readFileSync(path.join(ROOT, 'family.html'), 'utf8');
  const routerExports = require('../router');
  const synthSk = makeFakeSk('edge_preview_0001');
  const synthUser = { id: 2, username: 'demo_member', display_name: '测试成员', role: 1 };
  const synthUsage = {
    admin: false,
    group: 'family01',
    shared: false,
    health: { state: 'ok', label: '在线' },
    congestion: { window_min: 15, models: { 'gemini-4-carbon': { overloaded: 2, avg_wait_s: 45 } } },
    quota: {
      window: { reset_ms: Date.now() + 3600000 },
      pools: {
        'gemini-4-neon': { reference: { requests: 100, tokens: 1000000 }, estimated_remaining: { requests: 90, tokens: 900000 } },
      },
    },
  };
  const synthModels = [
    { id: 1, model_name: 'gemini-4-neon', owned_by: 'google' },
    { id: 2, model_name: 'gemini-4-carbon', owned_by: 'google' },
  ];
  const synthTokens = Array.from({ length: 42 }, (_, i) => ({
    id: i + 1,
    name: `合成令牌-${i + 1}`,
    status: i === 1 ? 2 : 1,
    unlimited_quota: i !== 0,
    remain_quota: 1234567,
    used_quota: 25000,
    expired_time: i === 0 ? 1893456000 : -1,
    group: i === 0 ? 'vip-legacy' : '',
    key: `synthetic_masked_${i}****`,
  }));
  const synthLogs = Array.from({ length: 42 }, (_, i) => ({
    id: i + 1,
    created_at: Math.floor(Date.now() / 1000) - i * 60,
    type: 2,
    model_name: 'gemini-4-neon',
    token_name: `合成令牌-${(i % 3) + 1}`,
    is_stream: true,
    prompt_tokens: 120,
    completion_tokens: 80,
    use_time: 2,
    quota: 1000,
  }));

  const server = http.createServer((req, res) => {
    const cleanPath = String(req.url || '/').split('?')[0];
    if (cleanPath in routerExports.PANEL_ASSETS) {
      const [file, ct] = routerExports.PANEL_ASSETS[cleanPath];
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Security-Policy': routerExports.PANEL_CSP,
      });
      return res.end(fs.readFileSync(path.join(PANEL_DIR, file)));
    }
    if (cleanPath === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: { password_login_enabled: true, quota_per_unit: 500000 } }));
    }
    if (cleanPath === '/api/user/auth/refresh') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: { access_token: 'synth-edge-jwt', user: synthUser } }));
    }
    if (cleanPath === '/api/user/self/groups') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: { default: '默认组' } }));
    }
    if (cleanPath === '/api/user/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: synthModels }));
    }
    if (cleanPath.startsWith('/api/token/') && req.method === 'POST' && cleanPath.endsWith('/key')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: { key: synthSk.slice(3) } }));
    }
    if (cleanPath.startsWith('/api/token/')) {
      const qs = new URLSearchParams(String(req.url).split('?')[1] || '');
      const pRaw = Number(qs.get('p') || 0);
      const pZero = Math.max(0, pRaw > 0 ? pRaw - 1 : pRaw);
      const size = Number(qs.get('size') || 20);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: { total: synthTokens.length, items: synthTokens.slice(pZero * size, (pZero + 1) * size) } }));
    }
    if (cleanPath.startsWith('/api/log/self')) {
      const qs = new URLSearchParams(String(req.url).split('?')[1] || '');
      const pRaw = Number(qs.get('p') || 0);
      const pZero = Math.max(0, pRaw > 0 ? pRaw - 1 : pRaw);
      const size = Number(qs.get('page_size') || qs.get('size') || 20);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: { total: synthLogs.length, items: synthLogs.slice(pZero * size, (pZero + 1) * size) } }));
    }
    if (cleanPath === '/family/api/usage') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(synthUsage));
    }
    if (cleanPath === '/family/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ active: false, finished_ms: 0 }));
    }
    if (cleanPath === '/family/api/prefs') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ retry_enabled: true, inject_enabled: true }));
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': routerExports.PANEL_CSP,
    });
    res.end(html);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => { server.close(); server.closeAllConnections(); });

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-edge-qa-'));
  const edge = spawn(EDGE_BIN, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => {
    try { edge.kill(); } catch { /* ignore */ }
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const debugPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Edge DevTools port timeout')), 8000);
    let buf = '';
    edge.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
  });

  const targets = await waitForHttp(`http://127.0.0.1:${debugPort}/json/list`);
  const pageTarget = targets.find((x) => x.type === 'page') || targets[0];
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  t.after(() => ws.close());

  let cdpSeq = 0;
  const pending = new Map();
  const runtimeErrors = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      runtimeErrors.push(msg.params?.exceptionDetails?.text || 'exception');
    } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
      const txt = String(msg.params.entry.text || 'log error');
      // Ignore browser favicon 404 or unrelated extension logs if any
      if (!/favicon\.ico/i.test(txt)) runtimeErrors.push(txt);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++cdpSeq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');

  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'evaluate error');
    return res.result?.value;
  };

  for (const vp of [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: 1,
      mobile: vp.name === 'mobile',
    });

    for (const route of ['/dashboard?intro=0', '/keys?intro=0', '/models?intro=0', '/playground?intro=0', '/usage-logs?intro=0', '/family?intro=0']) {
      await send('Page.navigate', { url: `${baseUrl}${route}` });
      await new Promise((r) => setTimeout(r, 450));
      const metrics = await evaluate(`({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        hasApp: Boolean(document.getElementById('app')?.children?.length),
        hasNullLiteral: /\bnull\b/.test(document.body.innerText || ''),
        textLen: (document.body.innerText || '').trim().length,
      })`);
      assert.equal(metrics.hasApp, true, `${vp.name} ${route} 应渲染内容`);
      assert.ok(metrics.textLen > 10, `${vp.name} ${route} 不应空白`);
      assert.ok(
        metrics.scrollWidth <= metrics.clientWidth + 1,
        `${vp.name} ${route} 出现横向溢出: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`
      );
      assert.equal(metrics.hasNullLiteral, false, `${vp.name} ${route} 不得渲染字面 null`);
    }
  }

  assert.equal(runtimeErrors.length, 0, `Edge 控制台不应有报错或 CSP 违规: ${runtimeErrors.join('; ')}`);
});

// =============================================================================
// 9. R7: Admin Full Pagination (101 Synthetic Models) in Model Plaza & Playground
// =============================================================================

test('R7：管理员模型广场与演练场完整分页加载 101 条模型、第 101 条可选可复制、不覆盖用户选择且响应 SESSION_CHANGED', async () => {
  const dom = installDom({ pathname: '/models' });
  const st = await loadEsm('panel/state.js');
  const modelsView = await loadEsm('panel/views-models.js');
  const pgView = await loadEsm('panel/views-playground.js');
  st.clearAll();
  st.state.session = { access_token: 'jwt', user: { id: 1, role: 100 } };

  const allModels = Array.from({ length: 101 }, (_, i) => {
    const num = String(i + 1).padStart(3, '0');
    return { id: i + 1, model_name: `synth-model-${num}`, owned_by: 'google' };
  });

  // 1) Admin Model Plaza loads all 2 pages (100 + 1 = 101)
  let adminBase = null;
  const adminHits = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('/api/models/')) {
      adminHits.push(u);
      const qs = new URLSearchParams(u.split('?')[1] || '');
      const pWire = Number(qs.get('p') || 0);
      if (adminBase === null) adminBase = pWire;
      const pZero = pWire - adminBase;
      const size = Math.min(100, Number(qs.get('page_size') || qs.get('size') || 100));
      return jsonResp({
        success: true,
        data: {
          total: allModels.length,
          page: pWire,
          page_size: size,
          items: allModels.slice(pZero * size, (pZero + 1) * size),
        },
      });
    }
    return jsonResp({ success: true, data: [] });
  };

  const tried = [];
  let cleanup = modelsView.renderModelsView(dom.appRoot, {
    admin: true,
    onTryModel: (id) => tried.push(id),
  });
  await flushMicrotasks(40);
  assert.equal(adminHits.length, 2, '101 条模型应拉取完整 2 页');
  assert.equal(st.state.modelsData.length, 101, '完整目录应缓存全部 101 条模型');
  assert.match(dom.textOf(dom.appRoot), /synth-model-101/);

  // Filter down to model #101, copy real name (not numeric 101), and launch playground with real name
  const searchInput = dom.findNodes(dom.appRoot, (n) => n.type === 'search')[0];
  searchInput.value = 'synth-model-101';
  searchInput.dispatch('input');
  dom.clipboardWrites.length = 0;
  dom.findButton(dom.appRoot, '复制模型 ID').dispatch('click');
  await flushMicrotasks(5);
  assert.equal(dom.clipboardWrites[0], 'synth-model-101');
  dom.findButton(dom.appRoot, '在演练场对话').dispatch('click');
  assert.equal(tried[0], 'synth-model-101');
  cleanup();

  // 2) Admin Playground loads both pages with page 2 deferred; user selection MUST survive page 2 arrival
  st.state.modelsData = null;
  const page2Def = deferred();
  const page2Reached = deferred();
  let pgAdminBase = null;
  let pgHits = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('/api/models/')) {
      pgHits += 1;
      const qs = new URLSearchParams(u.split('?')[1] || '');
      const pWire = Number(qs.get('p') || 0);
      if (pgAdminBase === null) pgAdminBase = pWire;
      const pZero = pWire - pgAdminBase;
      const size = Math.min(100, Number(qs.get('page_size') || qs.get('size') || 100));
      if (pZero === 1) {
        page2Reached.resolve();
        await page2Def.promise;
      }
      return jsonResp({
        success: true,
        data: {
          total: allModels.length,
          page: pWire,
          page_size: size,
          items: allModels.slice(pZero * size, (pZero + 1) * size),
        },
      });
    }
    return jsonResp({ success: true, data: [] });
  };

  cleanup = pgView.renderPlaygroundView(dom.appRoot, { admin: true, user: { id: 1, role: 100 } });
  const pgSel = dom.doc.getElementById('pgModelSelect');
  pgSel.value = 'gemini-4-carbon';
  pgSel.dispatch('change');
  await page2Reached.promise;
  page2Def.resolve();
  await flushMicrotasks(40);

  assert.equal(pgHits, 2, '演练场管理员模型加载应请求全部 2 页');
  const optionVals = dom.findNodes(pgSel, (n) => n.tagName === 'OPTION').map((n) => n.value);
  assert.ok(optionVals.includes('synth-model-101'), '演练场下拉列表必须包含第 101 条模型');
  assert.equal(st.state.playgroundModel, 'gemini-4-carbon', '分页加载完成后不得覆盖用户已选模型');
  assert.equal(pgSel.value, 'gemini-4-carbon');
  pgSel.value = 'synth-model-101';
  pgSel.dispatch('change');
  assert.equal(st.state.playgroundModel, 'synth-model-101');
  cleanup();

  // 3) Truncated catalog (hits maxPages cap) displays warning and MUST NOT cache partial list into state.modelsData
  st.state.modelsData = null;
  let truncBase = null;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('/api/models/')) {
      const qs = new URLSearchParams(u.split('?')[1] || '');
      const pWire = Number(qs.get('p') || 0);
      if (truncBase === null) truncBase = pWire;
      const pZero = pWire - truncBase;
      const pageItems = Array.from({ length: 100 }, (_, i) => ({
        id: pZero * 100 + i + 1,
        model_name: `huge-model-${pZero * 100 + i + 1}`,
      }));
      return jsonResp({ success: true, data: { total: 2500, page: pWire, page_size: 100, items: pageItems } });
    }
    return jsonResp({ success: true, data: [] });
  };
  cleanup = modelsView.renderModelsView(dom.appRoot, { admin: true });
  await flushMicrotasks(120);
  assert.equal(st.state.modelsData, null, '截断的部分目录绝不得缓存为完整 state.modelsData');
  assert.match(dom.textOf(dom.appRoot), /已达单次加载上限/);
  assert.match(dom.textOf(dom.appRoot), /2000 \/ 2500/);
  cleanup();

  // 4) Member mode still uses /api/user/models; SESSION_CHANGED invokes onIdentityChanged
  st.state.modelsData = null;
  const memberHits = [];
  let identityChangedCount = 0;
  globalThis.fetch = async (url) => {
    memberHits.push(String(url));
    if (String(url).startsWith('/api/models/')) {
      return jsonResp({ success: false, code: 'SESSION_CHANGED', message: 'session changed' }, 409);
    }
    return jsonResp({ success: true, data: ['gemini-4-neon'] });
  };
  cleanup = modelsView.renderModelsView(dom.appRoot, { admin: false });
  await flushMicrotasks(20);
  assert.ok(memberHits.some((u) => u.startsWith('/api/user/models')));
  cleanup();

  st.state.modelsData = null;
  cleanup = modelsView.renderModelsView(dom.appRoot, {
    admin: true,
    onIdentityChanged: () => { identityChangedCount += 1; },
  });
  await flushMicrotasks(20);
  assert.equal(identityChangedCount, 1, 'SESSION_CHANGED 必须通知上层处理身份变化');
  cleanup();

  st.clearAll();
});

// =============================================================================
// 10. Third-Round Rework Regressions: A (no silent 401 swap), B (no stale wipe), C (cancel aborts save)
// =============================================================================

test('回归 A：load() 连续 401 仅执行一次带原身份 SID 约束刷新，禁止静默切换用户 3', async () => {
  const dom = installDom({ pathname: '/dashboard' });
  const st = await loadEsm('panel/state.js');
  const apiMod = await loadEsm('panel/api.js');
  const app = await loadEsm('panel/app.js');
  const hasStrictSid = typeof apiMod.fetchTokenById === 'function';
  st.clearAll();

  // Case A1: user 2 session with header-only SID -> usage 401 -> first refresh (with SID) 401 -> second refresh has user 3
  st.state.refreshAfter = 0;
  st.state.session = { access_token: 'u2-old-jwt', user: { id: 2, username: 'u2', role: 1 } };
  st.state.authSessionId = 'sid-hdr-u2';

  const refreshCalls = [];
  const usageCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const hdrs = opts.headers || {};
    if (u.startsWith('/family/api/usage')) {
      usageCalls.push({ user: hdrs['New-Api-User'], auth: hdrs.Authorization });
      return jsonResp({ error: 'unauthorized' }, 401);
    }
    if (u === '/api/user/auth/refresh') {
      const receivedSession = hdrs['X-Auth-Session'] || '';
      refreshCalls.push({ sid: receivedSession });
      if (refreshCalls.length === 1) {
        return jsonResp({ success: false, message: 'expired' }, 401);
      }
      // Second refresh would return user 3 if app.load() ever retried without identity constraint!
      return jsonResp({
        success: true,
        data: { access_token: 'u3-evil-jwt', user: { id: 3, username: 'u3', role: 1 } },
      });
    }
    if (u === '/family/api/status') return jsonResp({ active: false, finished_ms: 0 });
    return jsonResp({ success: true, data: {} });
  };

  await app.load();
  assert.equal(refreshCalls.length, 1, '连续 401 时只允许执行一次刷新，禁止 app.load() 再次无约束刷新');
  if (hasStrictSid) {
    assert.equal(refreshCalls[0].sid, 'sid-hdr-u2', '首次刷新必须保留仅从登录响应头获得的 SID');
  }
  assert.equal(usageCalls.some((c) => c.user === '3'), false, '绝不得以用户 3 身份发起用量请求');
  assert.equal(st.state.session, null, '刷新失败后必须清空原会话');
  assert.equal(dom.win.location.pathname, '/sign-in', '刷新失败后应退回 /sign-in');

  // Case A2: Same user 2 refreshed with a DIFFERENT SID -> must NOT silently accept new session on refresh failure path
  if (hasStrictSid) {
    st.clearAll();
    st.state.refreshAfter = 0;
    st.state.session = { access_token: 'u2-old-jwt', user: { id: 2, username: 'u2', role: 1 } };
    st.state.authSessionId = 'sid-u2-old';
    const r2 = [];
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.startsWith('/family/api/usage')) return jsonResp({ error: 'unauthorized' }, 401);
      if (u === '/api/user/auth/refresh') {
        r2.push(opts.headers?.['X-Auth-Session'] || '');
        return jsonResp(
          { success: true, data: { access_token: 'u2-new-jwt', user: { id: 2, username: 'u2', role: 1 } } },
          200,
          { 'X-Auth-Session': 'sid-u2-other' }
        );
      }
      if (u === '/family/api/status') return jsonResp({ active: false, finished_ms: 0 });
      return jsonResp({ success: true, data: {} });
    };
    await app.load();
    assert.equal(r2.length, 1);
    assert.equal(r2[0], 'sid-u2-old');
    assert.equal(st.state.session, null, '同用户但 SID 不同时不得静默续期或二次刷新');
  }

  // Case A3: Cold start (!prior) and same-user same-SID renewal continue to work
  st.clearAll();
  st.state.refreshAfter = 0;
  let coldRefreshes = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === '/api/user/auth/refresh') {
      coldRefreshes += 1;
      return jsonResp(
        { success: true, data: { access_token: 'u2-fresh-jwt', user: { id: 2, username: 'u2', role: 1 } } },
        200,
        { 'X-Auth-Session': 'sid-u2-cold' }
      );
    }
    if (u.startsWith('/family/api/usage')) {
      return jsonResp({ admin: false, group: 'family01', health: { state: 'ok', label: '在线' }, quota: { pools: {} } });
    }
    if (u === '/family/api/status') return jsonResp({ active: false, finished_ms: 0 });
    return jsonResp({ success: true, data: {} });
  };
  await app.load();
  assert.equal(coldRefreshes, 1);
  assert.equal(st.state.session?.user?.id, 2);

  st.clearAll();
});

test('回归 B：旧编辑/创建弹窗迟到 SESSION_CHANGED 不得误清新会话，当前会话真实冲突必清理', async () => {
  const dom = installDom({ pathname: '/keys' });
  const st = await loadEsm('panel/state.js');
  const apiMod = await loadEsm('panel/api.js');
  const tokensView = await loadEsm('panel/views-tokens.js');
  const app = await loadEsm('panel/app.js');
  const hasSnapshotMerge = typeof apiMod.fetchTokenById === 'function';
  st.clearAll();

  const fullTok = {
    id: 77,
    user_id: 2,
    name: 'TokU2',
    status: 1,
    unlimited_quota: false,
    remain_quota: 500000,
    expired_time: -1,
    model_limits_enabled: false,
    model_limits: '',
    group: '',
    allow_ips: '',
    cross_group_retry: false,
  };

  // Case B1: Unmount user 2 view + establish user 3 session while detail GET is pending -> 0 PUT, user 3 untouched
  st.state.session = { access_token: 'u2-jwt', user: { id: 2, role: 1 } };
  st.state.authSessionId = 'sid-u2';
  st.state.authEpoch = 1;
  const get1Reached = deferred();
  const get1Def = deferred();
  let putCount = 0;
  let globalWipeCalls = 0;
  const wrappedIdentityChanged = (err, msg, src) => {
    const handled = app.handleIdentityChanged(err, msg, src);
    if (handled) globalWipeCalls += 1;
    return handled;
  };

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const m = String(opts.method || 'GET').toUpperCase();
    if (u.startsWith('/api/user/self/groups')) return jsonResp({ success: true, data: {} });
    if (u === '/api/token/77' && m === 'GET') {
      get1Reached.resolve();
      await get1Def.promise;
      return jsonResp({ success: true, data: { ...fullTok } });
    }
    if (u === '/api/token/' && m === 'PUT') {
      putCount += 1;
      return jsonResp({ success: false, code: 'SESSION_CHANGED' }, 409);
    }
    if (u.startsWith('/api/token/')) return jsonResp({ success: true, data: { items: [{ ...fullTok }], total: 1 } });
    return jsonResp({ success: true, data: {} });
  };

  let cleanup = tokensView.renderTokensView(dom.appRoot, {
    admin: false,
    user: { id: 2, role: 1 },
    onIdentityChanged: wrappedIdentityChanged,
  });
  await flushMicrotasks(20);
  dom.findButton(dom.appRoot, '编辑').dispatch('click');
  await flushMicrotasks(10);
  const nameInput = dom.findNodes(dom.overlayRoot, (n) => n.tagName === 'INPUT' && n.type === 'text')[0];
  nameInput.value = 'RenamedU2';
  nameInput.dispatch('input');
  dom.findButton(dom.overlayRoot, '保存修改').dispatch('click');
  if (hasSnapshotMerge) await get1Reached.promise;

  // Unmount view and switch to user 3
  cleanup();
  st.state.generation += 1;
  st.state.authEpoch = 2;
  st.state.session = { access_token: 'u3-jwt', user: { id: 3, role: 1 } };
  st.state.authSessionId = 'sid-u3';

  get1Def.resolve();
  await flushMicrotasks(30);
  if (hasSnapshotMerge) {
    assert.equal(putCount, 0, '切换用户 3 后旧编辑不得发出 PUT');
  }
  assert.equal(globalWipeCalls, 0, '旧弹窗迟到结果不得触发全局清理');
  assert.equal(st.state.session?.user?.id, 3, '用户 3 会话必须完好保留');
  assert.equal(st.state.authSessionId, 'sid-u3');

  // Case B2: Same generation, same user 2, ONLY authEpoch & SID changed -> old error must NOT wipe new SID
  st.state.authEpoch = 3;
  st.state.session = { access_token: 'u2-old-2', user: { id: 2, role: 1 } };
  st.state.authSessionId = 'sid-u2-old';
  const get2Reached = deferred();
  const get2Def = deferred();
  globalWipeCalls = 0;
  putCount = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const m = String(opts.method || 'GET').toUpperCase();
    if (u.startsWith('/api/user/self/groups')) return jsonResp({ success: true, data: {} });
    if (u === '/api/token/77' && m === 'GET') {
      get2Reached.resolve();
      await get2Def.promise;
      return jsonResp({ success: true, data: { ...fullTok } });
    }
    if (u === '/api/token/' && m === 'PUT') {
      putCount += 1;
      return jsonResp({ success: false, code: 'SESSION_CHANGED' }, 409);
    }
    if (u.startsWith('/api/token/')) return jsonResp({ success: true, data: { items: [{ ...fullTok }], total: 1 } });
    return jsonResp({ success: true, data: {} });
  };
  cleanup = tokensView.renderTokensView(dom.appRoot, {
    admin: false,
    user: { id: 2, role: 1 },
    onIdentityChanged: wrappedIdentityChanged,
  });
  await flushMicrotasks(20);
  dom.findButton(dom.appRoot, '编辑').dispatch('click');
  await flushMicrotasks(10);
  const ni2 = dom.findNodes(dom.overlayRoot, (n) => n.tagName === 'INPUT' && n.type === 'text')[0];
  ni2.value = 'RenamedEpoch';
  ni2.dispatch('input');
  dom.findButton(dom.overlayRoot, '保存修改').dispatch('click');
  if (hasSnapshotMerge) await get2Reached.promise;

  // Keep generation unchanged, bump authEpoch & SID for same user 2
  st.state.authEpoch = 4;
  st.state.session = { access_token: 'u2-new-jwt', user: { id: 2, role: 1 } };
  st.state.authSessionId = 'sid-u2-fresh';
  get2Def.resolve();
  await flushMicrotasks(30);
  if (hasSnapshotMerge) {
    assert.equal(putCount, 0);
  }
  assert.equal(globalWipeCalls, 0, '同 generation 但新 authEpoch/SID 下迟到错误不得误清新会话');
  assert.equal(st.state.authSessionId, 'sid-u2-fresh');
  cleanup();

  // Case B3: Real SESSION_CHANGED conflict on createToken after user 3 login must NOT wipe user 3
  st.state.authEpoch = 5;
  st.state.session = { access_token: 'u2-c-jwt', user: { id: 2, role: 1 } };
  st.state.authSessionId = 'sid-u2-c';
  const createDef = deferred();
  globalWipeCalls = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const m = String(opts.method || 'GET').toUpperCase();
    if (u.startsWith('/api/user/self/groups')) return jsonResp({ success: true, data: {} });
    if (u === '/api/token/' && m === 'POST') {
      await createDef.promise;
      return jsonResp({ success: false, code: 'SESSION_CHANGED', message: 'changed' }, 409);
    }
    if (u.startsWith('/api/token/')) return jsonResp({ success: true, data: { items: [], total: 0 } });
    return jsonResp({ success: true, data: {} });
  };
  cleanup = tokensView.renderTokensView(dom.appRoot, {
    admin: false,
    user: { id: 2, role: 1 },
    onIdentityChanged: wrappedIdentityChanged,
  });
  await flushMicrotasks(20);
  dom.findButton(dom.appRoot, '新建令牌').dispatch('click');
  await flushMicrotasks(5);
  const cni = dom.findNodes(dom.overlayRoot, (n) => n.tagName === 'INPUT' && n.type === 'text')[0];
  cni.value = 'NewTokU2';
  cni.dispatch('input');
  dom.findButton(dom.overlayRoot, '创建令牌').dispatch('click');
  await flushMicrotasks(5);

  // Switch to user 3 keeping same generation (simulated stale modal)
  st.state.authEpoch = 6;
  st.state.session = { access_token: 'u3-c-jwt', user: { id: 3, role: 1 } };
  st.state.authSessionId = 'sid-u3-c';
  createDef.resolve();
  await flushMicrotasks(30);
  assert.equal(globalWipeCalls, 0, '旧创建弹窗迟到 SESSION_CHANGED 不得误清用户 3 会话');
  assert.equal(st.state.session?.user?.id, 3);
  cleanup();

  // Case B4 (paired with backend D): Active session hits real SESSION_CHANGED while state.session cleared within same generation -> MUST wipe & redirect
  st.state.authEpoch = 7;
  st.state.session = { access_token: 'u2-active-jwt', user: { id: 2, role: 1 } };
  st.state.authSessionId = 'sid-u2-active';
  globalWipeCalls = 0;
  putCount = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const m = String(opts.method || 'GET').toUpperCase();
    if (u.startsWith('/api/user/self/groups')) return jsonResp({ success: true, data: {} });
    if (u === '/api/token/77' && m === 'GET') {
      // Simulate backend D clearing current session on AUTH_SESSION_MISMATCH within same generation
      st.state.session = null;
      st.state.authSessionId = '';
      st.state.authEpoch = 8;
      return jsonResp({ success: false, code: 'SESSION_CHANGED', message: 'mismatch' }, 409);
    }
    if (u === '/api/token/' && m === 'PUT') {
      putCount += 1;
      return jsonResp({ success: false, code: 'SESSION_CHANGED', message: 'mismatch' }, 409);
    }
    if (u.startsWith('/api/token/')) return jsonResp({ success: true, data: { items: [{ ...fullTok }], total: 1 } });
    return jsonResp({ success: true, data: {} });
  };
  cleanup = tokensView.renderTokensView(dom.appRoot, {
    admin: false,
    user: { id: 2, role: 1 },
    onIdentityChanged: wrappedIdentityChanged,
  });
  await flushMicrotasks(20);
  dom.findButton(dom.appRoot, '编辑').dispatch('click');
  await flushMicrotasks(10);
  const activeNi = dom.findNodes(dom.overlayRoot, (n) => n.tagName === 'INPUT' && n.type === 'text')[0];
  activeNi.value = 'TriggerMismatch';
  activeNi.dispatch('input');
  dom.findButton(dom.overlayRoot, '保存修改').dispatch('click');
  await flushMicrotasks(30);
  if (hasSnapshotMerge) {
    assert.equal(putCount, 0);
  }
  assert.equal(globalWipeCalls, 1, '当前有效会话真实冲突必须执行全局清理并回到登录页');
  assert.equal(dom.overlayRoot.children.length, 0, '真实冲突后必须清空弹窗');
  assert.equal(dom.win.location.pathname, '/sign-in');
  cleanup();

  st.clearAll();
});

test('回归 C：延迟 GET 忽略取消信号时，取消/叉号/Esc/遮罩关闭弹窗均阻止 PUT 与成功提示', async () => {
  const dom = installDom({ pathname: '/keys' });
  const st = await loadEsm('panel/state.js');
  const apiMod = await loadEsm('panel/api.js');
  const tokensView = await loadEsm('panel/views-tokens.js');
  const hasSnapshotMerge = typeof apiMod.fetchTokenById === 'function';

  const fullTok = {
    id: 77,
    user_id: 2,
    name: 'TokC',
    status: 1,
    unlimited_quota: false,
    remain_quota: 500000,
    expired_time: -1,
    model_limits_enabled: false,
    model_limits: '',
    group: '',
    allow_ips: '',
    cross_group_retry: false,
  };

  for (const closeMode of ['cancel', 'closeIcon', 'escape', 'backdrop']) {
    st.clearAll();
    st.state.session = { access_token: 'u2-jwt', user: { id: 2, role: 1 } };
    st.state.authSessionId = 'sid-c';
    dom.toastRoot.replaceChildren();

    const getReached = deferred();
    const getDef = deferred();
    let getHits = 0;
    let putHits = 0;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const m = String(opts.method || 'GET').toUpperCase();
      if (u.startsWith('/api/user/self/groups')) return jsonResp({ success: true, data: {} });
      if (u === '/api/token/77' && m === 'GET') {
        getHits += 1;
        getReached.resolve();
        // Deliberately IGNORE opts.signal to verify post-await cancellation guard!
        await getDef.promise;
        return jsonResp({ success: true, data: { ...fullTok } });
      }
      if (u === '/api/token/' && m === 'PUT') {
        putHits += 1;
        return jsonResp({ success: true, data: {} });
      }
      if (u.startsWith('/api/token/')) return jsonResp({ success: true, data: { items: [{ ...fullTok }], total: 1 } });
      return jsonResp({ success: true, data: {} });
    };

    const cleanup = tokensView.renderTokensView(dom.appRoot, { admin: false, user: { id: 2, role: 1 } });
    await flushMicrotasks(20);
    dom.findButton(dom.appRoot, '编辑').dispatch('click');
    await flushMicrotasks(5);
    const ni = dom.findNodes(dom.overlayRoot, (n) => n.tagName === 'INPUT' && n.type === 'text')[0];
    ni.value = 'Canceled-' + closeMode;
    ni.dispatch('input');
    dom.findButton(dom.overlayRoot, '保存修改').dispatch('click');
    if (hasSnapshotMerge) await getReached.promise;

    if (closeMode === 'cancel') {
      dom.findButton(dom.overlayRoot, '取消').dispatch('click');
    } else if (closeMode === 'closeIcon') {
      dom.findButton(dom.overlayRoot, '关闭').dispatch('click');
    } else if (closeMode === 'escape') {
      dom.win.dispatch('keydown', { key: 'Escape' });
    } else {
      const backdrop = dom.overlayRoot.children[0];
      backdrop.dispatch('click', { target: backdrop });
    }
    assert.equal(dom.overlayRoot.children.length, 0, `${closeMode} 方式必须立即关闭弹窗`);

    getDef.resolve();
    await flushMicrotasks(30);

    if (hasSnapshotMerge) {
      assert.equal(getHits, 1);
      assert.equal(putHits, 0, `${closeMode} 关闭弹窗后即使延迟 GET 忽略信号也必须 0 PUT`);
    }
    const toastTxt = dom.textOf(dom.toastRoot);
    assert.doesNotMatch(toastTxt, /已无损更新|令牌配置已更新/, `${closeMode} 关闭后不得弹成功提示`);
    assert.doesNotMatch(toastTxt, /已撤销/, `${closeMode} 关闭后不得误宣称已撤销服务端操作`);
    cleanup();
  }

  // Control: normal save sends 1 GET + 1 PUT and shows success toast
  st.clearAll();
  st.state.session = { access_token: 'u2-jwt', user: { id: 2, role: 1 } };
  st.state.authSessionId = 'sid-c-ok';
  dom.toastRoot.replaceChildren();
  let okGets = 0;
  let okPuts = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const m = String(opts.method || 'GET').toUpperCase();
    if (u.startsWith('/api/user/self/groups')) return jsonResp({ success: true, data: {} });
    if (u === '/api/token/77' && m === 'GET') {
      okGets += 1;
      return jsonResp({ success: true, data: { ...fullTok } });
    }
    if (u === '/api/token/' && m === 'PUT') {
      okPuts += 1;
      return jsonResp({ success: true, data: {} });
    }
    if (u.startsWith('/api/token/')) return jsonResp({ success: true, data: { items: [{ ...fullTok }], total: 1 } });
    return jsonResp({ success: true, data: {} });
  };
  const cleanup = tokensView.renderTokensView(dom.appRoot, { admin: false, user: { id: 2, role: 1 } });
  await flushMicrotasks(20);
  dom.findButton(dom.appRoot, '编辑').dispatch('click');
  await flushMicrotasks(5);
  const ni = dom.findNodes(dom.overlayRoot, (n) => n.tagName === 'INPUT' && n.type === 'text')[0];
  ni.value = 'NormalSave';
  ni.dispatch('input');
  dom.findButton(dom.overlayRoot, '保存修改').dispatch('click');
  await flushMicrotasks(30);
  if (hasSnapshotMerge) assert.equal(okGets, 1);
  assert.equal(okPuts, 1);
  assert.match(dom.textOf(dom.toastRoot), /已无损更新/);
  cleanup();

  st.clearAll();
});
