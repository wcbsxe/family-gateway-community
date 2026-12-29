'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const PANEL_DIR = path.join(ROOT, 'panel');

const loadEsm = async (relPath) => import(pathToFileURL(path.join(ROOT, relPath)).href);

// Import router pure helpers without starting server
const routerExports = require('../router');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function makeFakeSk(suffix) {
  return ['sk', 'synthetic', suffix].join('-');
}

function installFullDom({ pathname = '/', search = '', hash = '', reducedMotion = false } = {}) {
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
      },
      getAttribute(k) {
        return k in this.attrs ? this.attrs[k] : null;
      },
      removeAttribute(k) {
        delete this.attrs[k];
      },
      append(...items) {
        for (const it of items) {
          if (it === null || it === undefined || it === false) continue;
          if (typeof it === 'string' || typeof it === 'number') {
            this.children.push({ tag: '#text', textContent: String(it), children: [] });
          } else {
            if (it.id) byId.set(it.id, it);
            this.children.push(it);
          }
        }
      },
      replaceChildren(...items) {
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
        for (const fn of this._ev.get(k) || []) fn(ev);
        if (typeof this['on' + k] === 'function') this['on' + k](ev);
      },
      focus() {},
      remove() {},
      querySelector() { return null; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 800 }; },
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
    devicePixelRatio: 2,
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
    matchMedia(q) {
      return { matches: reducedMotion && /prefers-reduced-motion:\s*reduce/i.test(String(q)) };
    },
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
  for (const n of [introRoot, appRoot, overlayRoot, toastRoot]) {
    byId.set(n.id, n);
  }
  doc.body.append(introRoot, appRoot, overlayRoot, toastRoot);

  const lStore = new Map();
  const sStore = new Map();
  const mkStore = (map) => ({
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
  });

  globalThis.localStorage = mkStore(lStore);
  globalThis.sessionStorage = mkStore(sStore);
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.requestAnimationFrame = (fn) => {
    void fn;
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {};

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

  return {
    doc,
    win,
    byId,
    winEvents,
    docEvents,
    historyLog,
    lStore,
    sStore,
    introRoot,
    appRoot,
    overlayRoot,
    toastRoot,
    textOf,
    findNodes,
  };
}

// =============================================================================
// 1. Strict PANEL_CSP, Zero-XSS, Asset Integrity & Pure LF Checks
// =============================================================================

test('family.html、logo.svg 与全部 relay/panel/*.js 严格满足 PANEL_CSP、零 XSS 及纯 LF 约束', () => {
  const html = fs.readFileSync(path.join(ROOT, 'family.html'), 'utf8');
  assert.equal(html.includes('\r'), false, 'family.html 必须为纯 LF');
  assert.doesNotMatch(html, /<style[\s>]/i, '不得包含内联 <style>');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, '不得包含内联 <script>');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, '不得包含内联 on* 事件处理器');
  assert.doesNotMatch(html, /\sstyle\s*=/i, '不得包含内联 style="..." 属性');
  assert.match(html, /<title>WhiteDragon · 白龙控制台<\/title>/);
  assert.match(html, /<link[^>]*rel="icon"[^>]*href="\/family\/assets\/logo\.svg"/);
  assert.match(html, /<div[^>]*id="intro-root"[^>]*class="intro-root"/);
  assert.doesNotMatch(html, /<div[^>]*id="intro-root"[^>]*aria-hidden="true"/i, '#intro-root 不得带静态 aria-hidden="true"');
  assert.match(html, /<script[^>]*type="module"[^>]*src="\/family\/assets\/app\.js"/);

  // Verify PANEL_CSP stays locked down
  assert.match(routerExports.PANEL_CSP, /default-src 'none'/);
  assert.match(routerExports.PANEL_CSP, /script-src 'self'/);
  assert.match(routerExports.PANEL_CSP, /style-src 'self'/);
  assert.doesNotMatch(routerExports.PANEL_CSP, /unsafe-inline|unsafe-eval/i);

  // Verify all registered PANEL_ASSETS exist on disk and use pure LF
  for (const [route, [filename]] of Object.entries(routerExports.PANEL_ASSETS)) {
    const abs = path.join(PANEL_DIR, filename);
    assert.ok(fs.existsSync(abs), `缺失静态资源 ${route} -> ${filename}`);
    const content = fs.readFileSync(abs, 'utf8');
    assert.equal(content.includes('\r'), false, `${filename} 必须为纯 LF`);
  }

  // Verify logo.svg has zero scripts or event handlers
  const svg = fs.readFileSync(path.join(PANEL_DIR, 'logo.svg'), 'utf8');
  assert.match(svg, /^<svg\b[^>]*viewBox="0 0 512 512"/);
  assert.doesNotMatch(svg, /<script\b|\son[a-z]+\s*=|javascript:/i);

  // Verify ALL panel/*.js files contain zero dangerous XSS / dynamic eval APIs
  const jsFiles = fs.readdirSync(PANEL_DIR).filter((f) => f.endsWith('.js'));
  for (const required of [
    'dragon-intro.js',
    'views-login.js',
    'views-tokens.js',
    'views-models.js',
    'views-playground.js',
    'views-logs.js',
    'app.js',
    'api.js',
    'state.js',
    'icons.js',
  ]) {
    assert.ok(jsFiles.includes(required), `缺少必要前端模块: ${required}`);
  }
  for (const file of jsFiles) {
    const src = fs.readFileSync(path.join(PANEL_DIR, file), 'utf8');
    assert.doesNotMatch(src, /\.innerHTML\s*=/, `${file} 禁止 innerHTML`);
    assert.doesNotMatch(src, /\.outerHTML\s*=/, `${file} 禁止 outerHTML`);
    assert.doesNotMatch(src, /\binsertAdjacentHTML\s*\(/, `${file} 禁止 insertAdjacentHTML`);
    assert.doesNotMatch(src, /\bdocument\.write\s*\(/, `${file} 禁止 document.write`);
    assert.doesNotMatch(src, /\beval\s*\(/, `${file} 禁止 eval`);
    assert.doesNotMatch(src, /\bnew\s+Function\s*\(/, `${file} 禁止 new Function`);
    assert.doesNotMatch(src, /https?:\/\/(?:cdn|unpkg|jsdelivr|cdnjs|fonts\.googleapis)/i, `${file} 禁止外部 CDN`);
  }
});

// =============================================================================
// 2. relay/router.js Unified Navigation Routing vs Strict Pass-Through
// =============================================================================

test('router.js 纯函数：isUnifiedPortalNav、uiModePreference 与 apiPath 精确分流', () => {
  const { isUnifiedPortalNav, uiModePreference, apiPath } = routerExports;
  const navHeaders = { accept: 'text/html,application/xhtml+xml', 'sec-fetch-mode': 'navigate' };

  // Browser HTML GET/HEAD on unified routes -> intercepted
  for (const url of [
    '/', '/sign-in', '/sign-in/', '/dashboard', '/dashboard/',
    '/keys', '/keys/', '/models', '/models/', '/playground', '/playground/',
    '/usage-logs', '/usage-logs/', '/family', '/family/',
    '/login', '/login/', '/console', '/console/', '/console/token',
  ]) {
    assert.equal(isUnifiedPortalNav({ method: 'GET', url, headers: navHeaders }), true, `应拦截 GET ${url}`);
    assert.equal(isUnifiedPortalNav({ method: 'HEAD', url, headers: navHeaders }), true, `应拦截 HEAD ${url}`);
  }

  // Native bypass via ?ui=native or Cookie: wd_ui=native
  assert.equal(uiModePreference({ url: '/dashboard?ui=native', headers: {} }), 'native');
  assert.equal(uiModePreference({ url: '/dashboard?ui=wd', headers: { cookie: 'wd_ui=native' } }), 'wd');
  assert.equal(uiModePreference({ url: '/dashboard', headers: { cookie: 'foo=1; wd_ui=native; bar=2' } }), 'native');

  for (const url of ['/', '/sign-in', '/dashboard', '/keys', '/models', '/playground', '/usage-logs']) {
    assert.equal(isUnifiedPortalNav({ method: 'GET', url: url + '?ui=native', headers: navHeaders }), false, `${url}?ui=native 必须透传`);
    assert.equal(isUnifiedPortalNav({ method: 'GET', url, headers: { ...navHeaders, cookie: 'wd_ui=native' } }), false, `wd_ui=native 时 ${url} 必须透传`);
    assert.equal(isUnifiedPortalNav({ method: 'GET', url: url + '?ui=wd', headers: { ...navHeaders, cookie: 'wd_ui=native' } }), true, `${url}?ui=wd 必须恢复白龙`);
  }
  // /family remains canonical Family Gateway even if wd_ui=native cookie exists
  assert.equal(isUnifiedPortalNav({ method: 'GET', url: '/family', headers: { ...navHeaders, cookie: 'wd_ui=native' } }), true);

  // Strict pass-through paths must NEVER be intercepted
  for (const url of [
    '/v1/models', '/v1/chat/completions', '/v1beta/models/gemini-4-neon:generateContent',
    '/api/status', '/api/token/', '/api/user/auth/refresh', '/api/user/auth/logout',
    '/channels/', '/channels/edit/1', '/users/', '/system-settings', '/system-settings/ops',
    '/task-plugins/', '/request-processing/', '/request-policies/', '/profile/', '/security/',
    '/static/js/index.abc.js', '/static/css/index.abc.css', '/pg/chat',
  ]) {
    assert.equal(isUnifiedPortalNav({ method: 'GET', url, headers: navHeaders }), false, `必须严格透传 ${url}`);
  }

  // Non-HTML or Authorized /models must NEVER be intercepted, and apiPath normalizes it to /v1/models
  const apiModelsReq = { method: 'GET', url: '/models', headers: { authorization: 'Bearer tok', accept: 'application/json' } };
  assert.equal(isUnifiedPortalNav(apiModelsReq), false);
  assert.equal(apiPath(apiModelsReq, '/models'), '/v1/models');

  const jsonModelsReq = { method: 'GET', url: '/models', headers: { accept: 'application/json' } };
  assert.equal(isUnifiedPortalNav(jsonModelsReq), false);
  assert.equal(apiPath(jsonModelsReq, '/models'), '/v1/models');

  // Native browser navigation to /models?ui=native keeps /models intact (not rewritten to /v1/models)
  const nativeModelsReq = { method: 'GET', url: '/models?ui=native', headers: navHeaders };
  assert.equal(isUnifiedPortalNav(nativeModelsReq), false);
  assert.equal(apiPath(nativeModelsReq, '/models'), '/models');

  // Non-GET/HEAD methods never intercepted
  assert.equal(isUnifiedPortalNav({ method: 'POST', url: '/keys', headers: navHeaders }), false);
  assert.equal(isUnifiedPortalNav({ method: 'POST', url: '/sign-in', headers: navHeaders }), false);
});

test('router.js 实机 HTTP 集成：统一白龙路由、静态资源、原生透传与 ?ui=native/?ui=wd 完整验证', { timeout: 15000 }, async (t) => {
  const upstreamHits = [];
  const origin = http.createServer((req, res) => {
    req.resume();
    upstreamHits.push({ method: req.method, url: req.url });
    if (req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'gemini-4-neon' }] }));
    }
    if (req.url.startsWith('/api/status')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: { password_login_enabled: true } }));
    }
    if (req.url.startsWith('/static/')) {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      return res.end('/* upstream static */');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>UPSTREAM:${req.url}</body></html>`);
  });

  const dest = await listen(origin);
  t.after(() => { origin.close(); origin.closeAllConnections(); });

  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));

  const child = spawn(process.execPath, [require.resolve('../router.js')], {
    env: { ...process.env, PORT: String(port), DEST: String(dest), FAMILY_PUBLIC_DOMAIN: 'portal.example.test' },
  });
  t.after(() => child.kill());

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(base + '/family/api/status');
      if (r.status === 200) break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const navHdr = { Accept: 'text/html,application/xhtml+xml', 'Sec-Fetch-Mode': 'navigate' };

  // 1) Unified portal paths serve WhiteDragon SPA with strict PANEL_CSP without hitting upstream
  for (const p of ['/', '/sign-in', '/dashboard', '/keys', '/models', '/playground', '/usage-logs', '/family', '/login', '/console']) {
    const r = await fetch(base + p, { headers: navHdr });
    assert.equal(r.status, 200, `GET ${p}`);
    assert.equal(r.headers.get('content-security-policy'), routerExports.PANEL_CSP);
    const body = await r.text();
    assert.match(body, /WhiteDragon · 白龙控制台/, `${p} 应返回白龙 SPA`);
  }
  assert.equal(upstreamHits.length, 0, '白龙导航路径不应命中上游');

  // 2) All new PANEL_ASSETS return 200 with strict CSP & matching Content-Type
  for (const [assetPath, [, expectedCt]] of Object.entries(routerExports.PANEL_ASSETS)) {
    const r = await fetch(base + assetPath);
    assert.equal(r.status, 200, `资源 ${assetPath} 应返回 200`);
    assert.equal(r.headers.get('content-type'), expectedCt);
    assert.equal(r.headers.get('content-security-policy'), routerExports.PANEL_CSP);
    assert.ok((await r.text()).length > 10);
  }

  // 3) ?ui=native and Cookie: wd_ui=native pass straight through without PANEL_CSP
  const nativeQ = await fetch(base + '/dashboard?ui=native', { headers: navHdr });
  assert.equal(nativeQ.status, 200);
  assert.equal(nativeQ.headers.get('content-security-policy'), null);
  assert.match(await nativeQ.text(), /UPSTREAM:\/dashboard\?ui=native/);

  const nativeC = await fetch(base + '/keys', { headers: { ...navHdr, Cookie: 'wd_ui=native' } });
  assert.equal(nativeC.status, 200);
  assert.equal(nativeC.headers.get('content-security-policy'), null);
  assert.match(await nativeC.text(), /UPSTREAM:\/keys/);

  // 4) ?ui=wd overrides wd_ui=native cookie and clears cookie via Set-Cookie
  const wdRestore = await fetch(base + '/dashboard?ui=wd', { headers: { ...navHdr, Cookie: 'wd_ui=native' } });
  assert.equal(wdRestore.status, 200);
  assert.equal(wdRestore.headers.get('content-security-policy'), routerExports.PANEL_CSP);
  assert.match(wdRestore.headers.get('set-cookie') || '', /wd_ui=;\s*Path=\/;\s*Max-Age=0/);

  // 5) Strict pass-through of native admin pages, /static/*, /api/*, /v1/*, /v1beta/*, and JSON /models
  for (const p of ['/channels/', '/users/', '/system-settings', '/static/js/index.js', '/api/status', '/v1/models', '/v1beta/models/gemini-4-neon:generateContent']) {
    const r = await fetch(base + p, { headers: navHdr });
    assert.equal(r.status, 200, `透传路径 ${p}`);
    assert.equal(r.headers.get('content-security-policy'), null, `${p} 不得注入 PANEL_CSP`);
  }

  const apiModels = await fetch(base + '/models', {
    headers: { Authorization: 'Bearer ' + makeFakeSk('models_check_0001'), Accept: 'application/json' },
  });
  assert.equal(apiModels.status, 200);
  const modelsJson = await apiModels.json();
  assert.equal(modelsJson.data[0].id, 'gemini-4-neon');
});

// =============================================================================
// 3. dragon-intro.js Trigger Policy & Clean Skip / Teardown
// =============================================================================

test('dragon-intro.js 触发策略：每标签仅一次、?intro=1/?intro=0、wd_intro_disabled、reduced-motion 与干净销毁', async () => {
  const dom = installFullDom({ search: '', reducedMotion: false });
  const intro = await loadEsm('panel/dragon-intro.js');

  // Fresh tab -> plays
  assert.equal(intro.isIntroDisabled(), false);
  assert.equal(intro.shouldPlayIntro({ search: '' }), true);
  assert.equal(intro.shouldPlayIntro({ search: '?intro=0' }), false);

  // Mount sets sessionStorage['wd_intro_seen']='1', locks scroll, renders canvas & skip button
  let reveals = 0;
  let dones = 0;
  const ctrl = intro.mountDragonIntro({
    root: dom.introRoot,
    theme: 'dark',
    onReveal: () => { reveals += 1; },
    onDone: () => { dones += 1; },
  });
  assert.equal(dom.sStore.get('wd_intro_seen'), '1');
  assert.equal(ctrl.active, true);
  assert.equal(dom.doc.documentElement.classList.contains('wd-intro-active'), true);
  assert.equal(dom.introRoot.children.length, 1);
  assert.match(dom.textOf(dom.introRoot), /WhiteDragon/);
  assert.match(dom.textOf(dom.introRoot), /白龙/);
  assert.match(dom.textOf(dom.introRoot), /跳过/);

  // Already seen in this tab -> does not replay unless ?intro=1 or forceReplay
  assert.equal(intro.shouldPlayIntro({ search: '' }), false);
  assert.equal(intro.shouldPlayIntro({ search: '?intro=1' }), true);
  assert.equal(intro.shouldPlayIntro({ search: '', forceReplay: true }), true);

  // Pressing Escape triggers clean skip & teardown
  dom.win.dispatch('keydown', { key: 'Escape', repeat: false, preventDefault() {} });
  assert.equal(ctrl.active, false);
  assert.equal(dom.introRoot.children.length, 0);
  assert.equal(dom.doc.documentElement.classList.contains('wd-intro-active'), false);
  assert.equal(reveals, 1);
  assert.equal(dones, 1);

  // Permanent disable via wd_intro_disabled
  dom.sStore.clear();
  intro.setIntroDisabled(true);
  assert.equal(intro.isIntroDisabled(), true);
  assert.equal(intro.shouldPlayIntro({ search: '' }), false);
  assert.equal(intro.shouldPlayIntro({ search: '?intro=1' }), true);
  assert.equal(intro.shouldPlayIntro({ search: '', forceReplay: true }), true);
  intro.setIntroDisabled(false);
  assert.equal(intro.shouldPlayIntro({ search: '' }), true);

  // prefers-reduced-motion: reduce skips automatically unless forceReplay
  installFullDom({ search: '', reducedMotion: true });
  assert.equal(intro.shouldPlayIntro({ search: '' }), false);
  assert.equal(intro.shouldPlayIntro({ search: '?intro=1' }), false);
  assert.equal(intro.shouldPlayIntro({ search: '', forceReplay: true }), true);
});

// =============================================================================
// 4. New API REST Wrappers, 409 Refresh Race Retry & SSE Playground Parser
// =============================================================================

test('api.js：POST /api/user/auth/logout、POST /api/token/:id/key、409 AUTH_REFRESH_RACE / MISMATCH 重试与 SSE 解析', async () => {
  installFullDom();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();
  st.state.refreshAfter = 0;

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (_name, _opts, fn) => fn() } },
  });

  // 1) 409 AUTH_SESSION_MISMATCH fails closed with SESSION_CHANGED (no SID-strip retry)
  st.state.authSessionId = 'stale-sid-1';
  const mismatchCalls = [];
  globalThis.fetch = async (url, opts) => {
    mismatchCalls.push({ url, headers: opts?.headers || {} });
    return {
      ok: false,
      status: 409,
      headers: { get: () => null },
      json: async () => ({ code: 'AUTH_SESSION_MISMATCH', message: 'mismatch' }),
    };
  };
  await assert.rejects(
    () => api.refreshAuthSession(st.state.generation),
    (err) => err instanceof api.ApiError && err.code === 'SESSION_CHANGED' && err.data?.code === 'SESSION_CHANGED'
  );
  assert.equal(mismatchCalls.length, 1);
  assert.equal(mismatchCalls[0].headers['X-Auth-Session'], 'stale-sid-1');
  assert.equal(st.state.authSessionId, '');
  assert.equal(st.state.session, null);

  // 1b) 409 AUTH_REFRESH_RACE retries keeping the SAME X-Auth-Session and reads nested data.session.sid
  st.state.authSessionId = 'same-sid-2';
  const refreshCalls = [];
  globalThis.fetch = async (url, opts) => {
    refreshCalls.push({ url, headers: opts?.headers || {} });
    if (refreshCalls.length === 1) {
      return {
        ok: false,
        status: 409,
        headers: { get: () => null },
        json: async () => ({ code: 'AUTH_REFRESH_RACE', message: 'race' }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        success: true,
        data: {
          access_token: 'demo-ok',
          user: { id: 2, username: 'alice', role: 1 },
          session: { sid: 'same-sid-2' },
        },
      }),
    };
  };

  const sess = await api.refreshAuthSession(st.state.generation);
  assert.equal(sess.access_token, 'demo-ok');
  assert.equal(refreshCalls.length, 2);
  assert.equal(refreshCalls[0].headers['X-Auth-Session'], 'same-sid-2');
  assert.equal(refreshCalls[1].headers['X-Auth-Session'], 'same-sid-2');
  assert.equal(st.state.authSessionId, 'same-sid-2');

  // 2) revealTokenKey -> POST /api/token/:id/key & caches normalized sk- in memory only
  const calls = [];
  const rawBodyKey = 'synthetic_token_plain_0001';
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method, headers: opts?.headers || {} });
    if (url === '/api/token/42/key' && opts?.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { key: rawBodyKey } }) };
    }
    if (url === '/api/user/auth/logout' && opts?.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    }
    if (url === '/api/user/models') {
      return { ok: true, status: 200, json: async () => ({ success: true, data: ['gemini-4-neon', 'gemini-4-carbon'] }) };
    }
    if (url.startsWith('/api/log/self')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { total: 1, items: [{ id: 1, model_name: 'gemini-4-neon' }] } }) };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data: [] }) };
  };

  const revealed = await api.revealTokenKey(42);
  assert.equal(revealed, 'sk-' + rawBodyKey);
  assert.equal(st.state.revealedKeys.get(42), 'sk-' + rawBodyKey);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, '/api/token/42/key');

  const userModels = await api.fetchUserModels();
  assert.deepEqual(userModels.map((m) => m.id), ['gemini-4-neon', 'gemini-4-carbon']);

  const selfLogs = await api.fetchLogs({ admin: false, page: 0, size: 20 });
  assert.equal(selfLogs.items.length, 1);
  assert.ok(calls.some((c) => c.url.startsWith('/api/log/self')));

  const logoutRes = await api.logoutNewApi();
  assert.equal(logoutRes.status, 'logged_out');
  const logoutCall = calls.find((c) => c.url === '/api/user/auth/logout');
  assert.ok(logoutCall, '登出必须调用 POST /api/user/auth/logout');
  assert.equal(logoutCall.method, 'POST');
  assert.equal(logoutCall.headers['X-Auth-Session'], 'same-sid-2');

  // 3) streamPlaygroundChat SSE parsing (keep-alive comments + reasoning + delta + usage)
  const encoder = new TextEncoder();
  const sseChunks = [
    ': keep-alive\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"先思考"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"白龙！"}}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n\n',
    'data: [DONE]\n\n',
  ];
  globalThis.fetch = async (url, opts) => {
    assert.equal(url, '/v1/chat/completions');
    assert.equal(opts.method, 'POST');
    let idx = 0;
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null) },
      body: {
        getReader: () => ({
          async read() {
            if (idx >= sseChunks.length) return { done: true, value: undefined };
            return { done: false, value: encoder.encode(sseChunks[idx++]) };
          },
          releaseLock() {},
        }),
      },
    };
  };

  let gotReasoning = '';
  let gotDelta = '';
  let gotUsage = null;
  const streamRes = await api.streamPlaygroundChat({
    apiKey: makeFakeSk('stream_demo_0001'),
    model: 'gemini-4-neon',
    messages: [{ role: 'user', content: 'hi' }],
    onReasoning: (_c, full) => { gotReasoning = full; },
    onDelta: (_c, full) => { gotDelta = full; },
    onUsage: (u) => { gotUsage = u; },
  });
  assert.equal(streamRes.reasoning, '先思考');
  assert.equal(streamRes.content, '你好，白龙！');
  assert.equal(gotReasoning, '先思考');
  assert.equal(gotDelta, '你好，白龙！');
  assert.equal(gotUsage.total_tokens, 20);

  st.clearAll();
});

// =============================================================================
// 5. View DOM Rendering, Route Resolution, Theme Sync & Privacy clearAll()
// =============================================================================

test('路由归一 resolveLocationTarget 完整保留 /family 及书签并映射全部白龙路径', async () => {
  // Import app.js with window undefined first so boot() does not auto-execute
  const savedWin = globalThis.window;
  const savedDoc = globalThis.document;
  delete globalThis.window;
  delete globalThis.document;
  try {
    const appMod = await loadEsm('panel/app.js');
    assert.deepEqual(appMod.resolveLocationTarget('/family', ''), { isLoginPath: false, adminRoute: 'overview', memberSection: 'family' });
    assert.deepEqual(appMod.resolveLocationTarget('/family/', '#karing'), { isLoginPath: false, adminRoute: 'karing', memberSection: 'family' });
    assert.deepEqual(appMod.resolveLocationTarget('/family', '#workbench'), { isLoginPath: false, adminRoute: 'workbench', memberSection: 'family' });
    assert.deepEqual(appMod.resolveLocationTarget('/family', '#members'), { isLoginPath: false, adminRoute: 'members', memberSection: 'family' });
    assert.deepEqual(appMod.resolveLocationTarget('/', ''), { isLoginPath: false, adminRoute: 'dashboard', memberSection: 'dashboard' });
    assert.deepEqual(appMod.resolveLocationTarget('/dashboard/', ''), { isLoginPath: false, adminRoute: 'dashboard', memberSection: 'dashboard' });
    assert.deepEqual(appMod.resolveLocationTarget('/keys', ''), { isLoginPath: false, adminRoute: 'tokens', memberSection: 'tokens' });
    assert.deepEqual(appMod.resolveLocationTarget('/models', ''), { isLoginPath: false, adminRoute: 'models', memberSection: 'models' });
    assert.deepEqual(appMod.resolveLocationTarget('/playground', ''), { isLoginPath: false, adminRoute: 'playground', memberSection: 'playground' });
    assert.deepEqual(appMod.resolveLocationTarget('/usage-logs', ''), { isLoginPath: false, adminRoute: 'logs', memberSection: 'logs' });
    assert.deepEqual(appMod.resolveLocationTarget('/sign-in', ''), { isLoginPath: true, adminRoute: 'dashboard', memberSection: 'dashboard' });
    assert.deepEqual(appMod.resolveLocationTarget('/login', ''), { isLoginPath: true, adminRoute: 'dashboard', memberSection: 'dashboard' });
    assert.deepEqual(appMod.resolveLocationTarget('/console/token', ''), { isLoginPath: false, adminRoute: 'tokens', memberSection: 'tokens' });
  } finally {
    if (savedWin !== undefined) globalThis.window = savedWin;
    if (savedDoc !== undefined) globalThis.document = savedDoc;
  }
});

test('主题双写同步、A2 矢量徽标、五大视图脱敏渲染与 clearAll() 彻底清理敏感内存/DOM', async () => {
  const dom = installFullDom();
  const st = await loadEsm('panel/state.js');
  const icons = await loadEsm('panel/icons.js');
  const loginView = await loadEsm('panel/views-login.js');
  const tokensView = await loadEsm('panel/views-tokens.js');
  const modelsView = await loadEsm('panel/views-models.js');
  const pgView = await loadEsm('panel/views-playground.js');
  const logsView = await loadEsm('panel/views-logs.js');
  st.clearAll();

  // 1) Dual theme sync: fg_theme <-> newapi:theme:v1:mode + html classes + data-theme
  st.applyTheme('dark');
  assert.equal(dom.lStore.get('fg_theme'), 'dark');
  assert.equal(dom.lStore.get('newapi:theme:v1:mode'), 'dark');
  assert.equal(dom.doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(dom.doc.documentElement.classList.contains('dark'), true);
  st.applyTheme('light');
  assert.equal(dom.lStore.get('fg_theme'), 'light');
  assert.equal(dom.lStore.get('newapi:theme:v1:mode'), 'light');
  assert.equal(dom.doc.documentElement.classList.contains('light'), true);
  assert.equal(dom.doc.documentElement.classList.contains('dark'), false);

  // 2) brandLogo() creates valid SVG via createElementNS with unique clipPath/gradient IDs
  const logo1 = icons.brandLogo({ size: 32, variant: 'auto' });
  const logo2 = icons.brandLogo({ size: 58, variant: 'light-on-dark' });
  assert.equal(logo1.tagName, 'SVG');
  assert.equal(logo1.ns, 'http://www.w3.org/2000/svg');
  assert.equal(logo2.classList.contains('wd-logo-on-dark'), true);

  // 3) Login view: detects Turnstile/2FA and exposes /sign-in?ui=native fallback
  const turnstileReasons = loginView.detectNativeLoginReasons({ password_login_enabled: true, turnstile_check: true });
  assert.equal(turnstileReasons.mustFallback, true);
  assert.equal(loginView.isTwoFactorResult({ require_2fa: true }), true);

  loginView.renderLoginView(dom.appRoot, {
    siteStatus: { password_login_enabled: true, turnstile_check: false },
    notice: '请先登录',
  });
  assert.match(dom.textOf(dom.appRoot), /WhiteDragon/);
  assert.match(dom.textOf(dom.appRoot), /切换原生登录页/);
  const loginPass = dom.doc.getElementById('loginPassword');
  assert.ok(loginPass);
  loginPass.value = 'synth-secret-pw';

  // 4) Models view: integrates Family Gateway 503 congestion + quota pools
  st.state.session = { access_token: 'tok', user: { id: 2, role: 1 } };
  st.state.modelsData = [{ id: 'gemini-4-carbon' }, { id: 'gemini-4-neon' }];
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, data: ['gemini-4-carbon', 'gemini-4-neon'] }),
  });
  modelsView.renderModelsView(dom.appRoot, {
    admin: false,
    congestion: { window_min: 15, models: { 'gemini-4-carbon': { overloaded: 3, avg_wait_s: 90 } } },
    quotaPools: {
      'gemini-4-neon': {
        reference: { requests: 100, tokens: 1000000 },
        estimated_remaining: { requests: 88, tokens: 900000 },
      },
    },
  });
  const modelsText = dom.textOf(dom.appRoot);
  assert.match(modelsText, /拥挤 3 次 503/);
  assert.match(modelsText, /池剩余约/);

  // 5) Playground view: production admin guard + memory key input + zero literal "null" in bubbles
  assert.equal(pgView.isProductionAdminWithoutSlot({ id: 1, role: 100 }, true, { allow_shared: false }), true);
  assert.equal(pgView.isProductionAdminWithoutSlot({ id: 1, role: 100 }, true, { allow_shared: true }), false);
  assert.equal(pgView.isProductionAdminWithoutSlot({ id: 2, role: 1 }, false, { allow_shared: false }), false);

  // Strict browser-faithful append/replaceChildren check: native DOM converts null to "null"
  const strictContainer = dom.doc.createElement('div');
  const origCreate = dom.doc.createElement;
  dom.doc.createElement = (tag) => {
    const n = origCreate(tag);
    n.append = function (...items) {
      for (const it of items) {
        if (typeof it === 'object' && it !== null) {
          if (it.id) dom.byId.set(it.id, it);
          this.children.push(it);
        } else {
          this.children.push({ tag: '#text', textContent: String(it), children: [] });
        }
      }
    };
    n.replaceChildren = function (...items) {
      this.children = [];
      this.textContent = '';
      this.append(...items);
    };
    return n;
  };
  try {
    st.state.playgroundModel = 'gemini-4-neon';
    st.state.playgroundMessages = [
      { id: 101, role: 'user', content: '你好白龙', reasoning: '', usage: null, error: '', model: 'gemini-4-neon', createdAt: Date.now() },
      { id: 102, role: 'assistant', content: '回复内容', reasoning: '', usage: {}, error: '', model: 'gemini-4-neon', createdAt: Date.now() },
    ];
    // Passing an object as initialModel must NOT turn playgroundModel into "[object Object]"
    pgView.renderPlaygroundView(strictContainer, { admin: false, user: { id: 2, role: 1 }, initialModel: { id: 7 } });
    assert.equal(st.state.playgroundModel, 'gemini-4-neon');
    const renderedPg = dom.textOf(strictContainer);
    assert.match(renderedPg, /你好白龙/);
    assert.equal(renderedPg.includes('null'), false, '演练场气泡不得渲染字面 null: ' + renderedPg);
  } finally {
    dom.doc.createElement = origCreate;
    st.state.playgroundMessages = [];
  }

  pgView.renderPlaygroundView(dom.appRoot, { admin: true, user: { id: 1, role: 100 } });
  assert.match(dom.textOf(dom.appRoot), /生产管理员未分配上游生成线路/);

  const pgKeyInput = dom.doc.getElementById('pgKeyInput');
  const pgPromptInput = dom.doc.getElementById('pgPromptInput');
  const fakeKey = makeFakeSk('pg_memory_secret_9999');
  pgKeyInput.value = fakeKey;
  pgPromptInput.value = '临时测试提问';
  st.state.playgroundKey = fakeKey;
  st.state.playgroundMessages = [{ id: 1, role: 'user', content: '敏感测试消息' }];
  st.state.revealedKeys.set(7, fakeKey);
  const pgCtrl = new AbortController();
  st.state.playgroundController = pgCtrl;

  // 6) Logs view: hard sanitizer strips secrets & never exposes row.content
  const dirty = `key=${makeFakeSk('leak999999')} Bearer abc.def.ghi ${['SAPISID', '=secretcookie12345'].join('')} user@example.net 10.20.30.40`;
  const cleaned = logsView.sanitizeLogText(dirty, 200);
  assert.doesNotMatch(cleaned, /leak999999|abc\.def\.ghi|secretcookie12345|user@example\.net|10\.20\.30\.40/);

  const normRow = logsView.normalizeLogRow({
    id: 9,
    created_at: 1700000000,
    type: 2,
    model_name: 'gemini-4-neon',
    token_name: 'MyKey',
    prompt_tokens: 120,
    completion_tokens: 80,
    use_time: 3,
    content: 'TOP_SECRET_CHAT_CONTENT_NEVER_RENDER',
  });
  assert.equal(JSON.stringify(normRow).includes('TOP_SECRET_CHAT_CONTENT_NEVER_RENDER'), false);
  assert.equal(normRow.latencyMs, 3000);

  // 7) Tokens helper masks plaintext by default
  assert.match(tokensView.maskTokenPreview({ key: makeFakeSk('abcdefghijklmnop') }), /••••/);

  // 8) clearAll() wipes ALL sensitive memory caches, aborts stream, and clears sensitive DOM inputs
  st.clearAll();
  assert.equal(pgCtrl.signal.aborted, true, 'clearAll 必须中止演练场流式请求');
  assert.equal(st.state.session, null);
  assert.equal(st.state.authSessionId, '');
  assert.equal(st.state.playgroundKey, '');
  assert.equal(st.state.playgroundMessages.length, 0);
  assert.equal(st.state.revealedKeys.size, 0);
  assert.equal(st.state.tokensData, null);
  assert.equal(st.state.modelsData, null);
  assert.equal(st.state.logsData, null);
  assert.equal(loginPass.value, '');
  assert.equal(pgKeyInput.value, '');
  assert.equal(pgPromptInput.value, '');
});
