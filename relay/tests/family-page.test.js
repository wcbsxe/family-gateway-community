'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const PANEL_DIR = path.join(ROOT, 'panel');

const loadEsm = async (relPath) => import(pathToFileURL(path.join(ROOT, relPath)).href);

// Minimal safe DOM shim for testing ES module renderers in Node
function installDom() {
  const byId = new Map();
  const events = new Map();
  const docEvents = new Map();

  const makeNode = (tag = 'div', ns = '') => {
    const node = {
      tagName: tag.toUpperCase(),
      tag,
      ns,
      id: '',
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
      },
      getAttribute(k) {
        return this.attrs[k];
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
        if (!this._ev) this._ev = new Map();
        this._ev.set(k, fn);
      },
      removeEventListener() {},
      remove() {},
      querySelector() { return null; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 600 }; },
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
    addEventListener(k, fn) { docEvents.set(k, fn); },
    removeEventListener(k) { docEvents.delete(k); },
  };

  const win = {
    location: { hash: '' },
    addEventListener(k, fn) { events.set(k, fn); },
    removeEventListener(k) { events.delete(k); },
  };

  const toastRoot = makeNode('div');
  toastRoot.id = 'toast-root';
  const overlayRoot = makeNode('div');
  overlayRoot.id = 'overlay-root';
  const appRoot = makeNode('div');
  appRoot.id = 'app';
  byId.set('toast-root', toastRoot);
  byId.set('overlay-root', overlayRoot);
  byId.set('app', appRoot);
  doc.body.append(appRoot, overlayRoot, toastRoot);

  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(String(k), String(v)); },
    removeItem: (k) => { store.delete(String(k)); },
    clear: () => { store.clear(); },
  };
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.requestAnimationFrame = (fn) => fn();

  const textOf = (n) => {
    if (!n) return '';
    return [n.textContent || '', ...(n.children || []).map(textOf)].join(' ');
  };

  return { doc, win, byId, events, docEvents, textOf, appRoot };
}

test('family.html 严格满足 CSP 要求（零内联 style/script/事件处理器）', () => {
  const html = fs.readFileSync(path.join(ROOT, 'family.html'), 'utf8');
  assert.doesNotMatch(html, /<style[\s>]/i, '不得包含内联 <style>');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, '不得包含内联 <script>');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, '不得包含内联 on* 事件属性');
  assert.doesNotMatch(html, /\sstyle\s*=/i, '不得包含内联 style="..." 属性');
  assert.match(html, /<link[^>]*href="\/family\/assets\/styles\.css"/);
  assert.match(html, /<script[^>]*type="module"[^>]*src="\/family\/assets\/app\.js"/);
});

test('relay/panel/*.js 零 XSS 危险 API（禁止 innerHTML / outerHTML / document.write / insertAdjacentHTML）', () => {
  const files = fs.readdirSync(PANEL_DIR).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 9, 'panel 模块数量应完整');
  for (const file of files) {
    const src = fs.readFileSync(path.join(PANEL_DIR, file), 'utf8');
    assert.doesNotMatch(src, /\.innerHTML\s*=/, `${file} 不得写入 innerHTML`);
    assert.doesNotMatch(src, /\.outerHTML\s*=/, `${file} 不得写入 outerHTML`);
    assert.doesNotMatch(src, /\binsertAdjacentHTML\s*\(/, `${file} 不得调用 insertAdjacentHTML`);
    assert.doesNotMatch(src, /\bdocument\.write\s*\(/, `${file} 不得调用 document.write`);
  }
});

test('健康状态、局部冷却分开显示与拥挤提示条逻辑', async () => {
  const { textOf } = installDom();
  const comp = await loadEsm('panel/components.js');

  assert.match(comp.describeHealth({ state: 'expired' }).hint, /重新登录/);
  assert.match(comp.describeHealth({ state: 'pending' }).label, /待验证/);
  const okWithCd = comp.describeHealth({ state: 'ok', cooldowns: { a: Date.now() + 60000, b: 1 } });
  assert.match(okWithCd.label, /1 个模型冷却/);
  assert.equal(okWithCd.attention, true);

  const hidden = comp.congestionBanner({ window_min: 15, models: { 'gemini-4-carbon': { overloaded: 1, avg_wait_s: 30 } } }, 'cg1');
  assert.equal(hidden.hidden, true);

  const shown = comp.congestionBanner({ window_min: 15, models: { 'gemini-4-carbon': { overloaded: 3, avg_wait_s: 180 } } }, 'cg2');
  assert.equal(shown.hidden, false);
  assert.match(textOf(shown), /4 Carbon（3 次 503，均等约 180 秒）/);
  assert.match(textOf(shown), /4 Neon \/ 3\.8 Flash/);
});

test('排队无回执估算与保守剩余文案严格隔离范围（独享 vs 共享）', async () => {
  installDom();
  const comp = await loadEsm('panel/components.js');

  const pool = {
    personal: {
      attempts: 4, reported: 0, partial: 0, partial_tokens: 0, pending: 1, unknown: 3,
      estimated_unknown: 2, estimated_unknown_tokens: 125000, input_tokens: 0, output_tokens: 0, total_tokens: 0,
    },
    incomplete: true,
    unreceipted: 3,
    pending: 1,
    estimated_unknown: 2,
    estimated_unknown_tokens: 125000,
    reference: { requests: 100, tokens: 1000000, source: 'community', enforcement: 'advisory' },
    estimated_remaining: { requests: 96, tokens: 1000000, conservative_tokens: 875000 },
    daily_cooldown: null,
  };

  const bText = comp.breakdownText(pool.personal);
  assert.match(bText, /3 次没有用量回执（其中 2 次按输入估算约 12\.5 万 Token，另 1 次未纳入估算）/);

  const noticeExclusive = comp.estimateNotice(pool, true, false);
  assert.match(noticeExclusive, /当前账号有 3 次没有用量回执，其中 2 次按输入估算约 12\.5 万 Token，另 1 次未纳入估算，另有 1 次待确认；扣除估算后保守剩余约 87\.5 万 Token/);

  const sharedPersonal = { attempts: 1, reported: 1, partial: 0, partial_tokens: 0, pending: 0, unknown: 0, estimated_unknown: 0, estimated_unknown_tokens: 0, total_tokens: 15 };
  assert.match(comp.breakdownText(sharedPersonal), /无用量 0 次/);
  assert.match(comp.estimateNotice(pool, true, true), /当前共享账号有 3 次没有用量回执/);
});

test('成员与管理员续期 Cookies 明确提示 3.5 Flash Lite 实测消耗', async () => {
  const { textOf, appRoot } = installDom();
  const member = await loadEsm('panel/views-member.js');
  const adminSrc = fs.readFileSync(path.join(PANEL_DIR, 'views-admin.js'), 'utf8');

  assert.match(adminSrc, /3\.5 Flash Lite/);
  assert.match(adminSrc, /含已暂停槽位/);

  member.renderMemberPortal(appRoot, {
    data: {
      group: 'family01',
      shared: false,
      health: { state: 'expired', cooldowns: {} },
      congestion: { window_min: 15, models: {} },
      quota: { window: { reset_ms: Date.now() + 3600000 }, pools: {} },
      totals: { attempts: 0, requests: 0, not_sent: 0, retries: 0, continuations: 0, reported: 0, unknown: 0, pending: 0, partial: 0, total_tokens: 0, input_tokens: 0, output_tokens: 0, partial_tokens: 0, cached_tokens: 0, thinking_tokens: 0 },
    },
    user: { id: 2, display_name: 'Alice' },
    onRefresh: async () => {},
    onToggleTheme: () => {},
  });
  const htmlText = textOf(appRoot);
  assert.match(htmlText, /3\.5 Flash Lite/);
  assert.match(htmlText, /尽量保持前文不变/);
  assert.match(htmlText, /实际缓存命中以上游回执为准/);
  assert.match(htmlText, /工具回传轮/);
  assert.match(htmlText, /切后台超过 5 分钟会清空/);
  assert.equal(globalThis.document.getElementById('prefSave').disabled, true);
  assert.equal(globalThis.document.getElementById('prefClearInject').disabled, true);
  assert.equal(globalThis.document.getElementById('prefReload').hidden, true);
});

test('资源与续费监控辅助函数准确计算剩余流量、可用内存、网络状态与倒计时', async () => {
  installDom();
  const admin = await loadEsm('panel/views-admin.js');
  const now = Date.UTC(2026, 11, 26, 10, 0, 0);

  assert.equal(admin.daysSince('2026-12-16', now), 10);
  assert.equal(admin.daysSince('2026-12-28', now), null);

  assert.deepEqual(admin.renewalCountdownInfo('2026-12-24', 7, now), { days: -2, label: '已逾期 2 天', tone: 'err', stage: '3d' });
  assert.deepEqual(admin.renewalCountdownInfo('2026-12-26', 7, now), { days: 0, label: '今日到期', tone: 'err', stage: '3d' });
  assert.deepEqual(admin.renewalCountdownInfo('2026-12-29', 7, now), { days: 3, label: '剩 3 天', tone: 'err', stage: '3d' });
  assert.deepEqual(admin.renewalCountdownInfo('2026-12-30', 7, now), { days: 4, label: '剩 4 天', tone: 'warn', stage: '7d' });
  assert.deepEqual(admin.renewalCountdownInfo('2027-01-02', 7, now), { days: 7, label: '剩 7 天', tone: 'warn', stage: '7d' });
  assert.deepEqual(admin.renewalCountdownInfo('2027-01-03', 7, now), { days: 8, label: '剩 8 天', tone: 'ok', stage: null });

  assert.equal(admin.formatMemDetail(2560, 4096, '4 GB'), '可用 2.5 GB / 4.0 GB');
  assert.equal(admin.formatMemDetail(390, 980, '1 GB'), '可用 390 MB / 980 MB');
  assert.equal(admin.formatMemDetail(null, null, '2 GB'), '规格 2 GB');

  const bw = admin.formatBwRemaining(412.6, 1000);
  assert.equal(bw.remainPct, 59);
  assert.match(bw.text, /剩余 587 GB（余 59%）/);
  assert.match(bw.usedText, /已用 413 \/ 1000 GB/);

  assert.deepEqual(admin.formatNetworkBadge({ status: 'online', metrics: { wg_age_sec: 37 } }), ['WG 正常 · 37s 前', 'ok']);
  assert.deepEqual(admin.formatNetworkBadge({ status: 'online', metrics: { wg_age_sec: 240 } }), ['WG 超时 · 240s', 'err']);
  assert.deepEqual(admin.formatNetworkBadge({ status: 'offline', metrics: {} }), ['节点离线', 'err']);

  assert.equal(admin.safeExternalUrl('https://billing.example.net/renew'), 'https://billing.example.net/renew');
  assert.equal(admin.safeExternalUrl('http://panel.example.net'), 'http://panel.example.net');
  assert.equal(admin.safeExternalUrl('javascript:alert(1)'), '');
  assert.equal(admin.safeExternalUrl('data:text/html,hi'), '');
  assert.equal(admin.safeExternalUrl('https://' + 'user:pass@example.net'), '');
});

test('脱敏群公告生成器严格 <= 600 字、无 **、无隐私/拓扑/IP', async () => {
  installDom();
  const comp = await loadEsm('panel/components.js');

  for (const mode of ['status', 'congestion', 'maintenance', 'reset']) {
    const out = comp.generateAnnouncement({
      mode,
      overloadedModels: ['gemini-4-carbon', 'gemini-4-neon'],
      hasExpired: true,
      pausedCount: 2,
    });
    assert.ok(out.length > 0 && out.length <= 600, `${mode} 公告长度应 <= 600`);
    assert.doesNotMatch(out, /\*\*/, `${mode} 不得包含 **`);
    assert.doesNotMatch(out, /\b\d{1,3}(?:\.\d{1,3}){3}\b/, `${mode} 不得包含 IP`);
    assert.doesNotMatch(out, /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/, `${mode} 不得包含邮箱`);
    assert.doesNotMatch(out, /#\d+/, `${mode} 不得包含成员 ID`);
  }
});

test('工作台 autoLayoutNodes 输出确定性、左至右分层、无重叠、有限坐标', async () => {
  installDom();
  const wb = await loadEsm('panel/workbench.js');

  const nodes = [
    { id: 'c1', category: 'client' },
    { id: 'e1', category: 'entry' },
    { id: 'r1', category: 'relay' },
    { id: 'g1', category: 'gateway' },
    { id: 'b1', category: 'backend' },
    { id: 'b2', category: 'backend' },
    { id: 'x1', category: 'egress' },
  ];
  const links = [
    { source_id: 'c1', target_id: 'e1' },
    { source_id: 'e1', target_id: 'r1' },
    { source_id: 'r1', target_id: 'g1' },
    { source_id: 'g1', target_id: 'b1' },
    { source_id: 'g1', target_id: 'b2' },
    { source_id: 'b1', target_id: 'x1' },
    { source_id: 'b2', target_id: 'x1' },
  ];

  const pos1 = wb.autoLayoutNodes(nodes, links);
  const pos2 = wb.autoLayoutNodes(nodes, links);
  assert.deepEqual(pos1, pos2, '布局结果必须确定性一致');
  assert.equal(pos1.length, nodes.length);

  const map = new Map(pos1.map((p) => [p.id, p]));
  for (const p of pos1) {
    assert.ok(Number.isFinite(p.pos_x) && Number.isFinite(p.pos_y), '坐标必须是有限数值');
  }
  assert.ok(map.get('c1').pos_x < map.get('e1').pos_x);
  assert.ok(map.get('e1').pos_x < map.get('g1').pos_x);
  assert.ok(map.get('g1').pos_x < map.get('b1').pos_x);
  assert.ok(map.get('b1').pos_x < map.get('x1').pos_x);

  // Zero bounding box overlap (node width 236, height 128)
  for (let i = 0; i < pos1.length; i++) {
    for (let j = i + 1; j < pos1.length; j++) {
      const a = pos1[i];
      const b = pos1[j];
      const overlapX = Math.abs(a.pos_x - b.pos_x) < 236;
      const overlapY = Math.abs(a.pos_y - b.pos_y) < 128;
      assert.equal(overlapX && overlapY, false, `节点 ${a.id} 与 ${b.id} 不得重叠`);
    }
  }
});

test('auth refresh 使用 navigator.locks 并遵守 429 Retry-After 退避', async () => {
  installDom();
  const st = await loadEsm('panel/state.js');
  const api = await loadEsm('panel/api.js');
  st.clearAll();

  let lockName = '';
  let calls = 0;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      locks: {
        request: async (name, _opts, fn) => {
          lockName = name;
          return fn();
        },
      },
    },
  });
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 429,
      headers: { get: (k) => (k === 'Retry-After' ? '120' : null) },
      json: async () => ({}),
    };
  };

  await assert.rejects(() => api.refreshAuthSession(st.state.generation), /过于频繁/);
  assert.equal(lockName, 'new-api:auth-refresh');
  assert.equal(calls, 1);
  assert.ok(api.backoffSecondsRemaining() > 60);

  // Manual retry during backoff must NOT hit fetch again
  await assert.rejects(() => api.refreshAuthSession(st.state.generation), /过于频繁/);
  assert.equal(calls, 1);
  st.clearAll();
  st.state.refreshAfter = 0;
});

test('成员偏好竞态保护：GET 失败显示重读、迟到 GET 不覆盖 POST、保存中编辑保留提示、隐藏清空', async () => {
  const { appRoot, byId } = installDom();
  const st = await loadEsm('panel/state.js');
  const member = await loadEsm('panel/views-member.js');
  st.clearAll();

  member.renderMemberPortal(appRoot, {
    data: {
      group: 'family01',
      shared: false,
      health: { state: 'ok', cooldowns: {} },
      congestion: { window_min: 15, models: {} },
      quota: { window: { reset_ms: Date.now() + 3600000 }, pools: {} },
      totals: { attempts: 0, requests: 0, not_sent: 0, retries: 0, continuations: 0, reported: 0, unknown: 0, pending: 0, partial: 0, total_tokens: 0, input_tokens: 0, output_tokens: 0, partial_tokens: 0, cached_tokens: 0, thinking_tokens: 0 },
    },
    user: { id: 2, display_name: 'Alice' },
    onRefresh: async () => {},
    onToggleTheme: () => {},
  });

  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  st.state.session = { access_token: 'mock-tok', user: { id: 2 } };

  // 1) GET 503 shows reload button & locks submit
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: 'boom' }) });
  await member.loadMemberPrefs(st.state.generation);
  assert.equal(byId.get('prefSave').disabled, true);
  assert.equal(byId.get('prefReload').hidden, false);
  assert.match(byId.get('prefMsg').textContent, /503/);

  // 2) Reload recovers cleanly
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ retry_mode: 'safe', inject_enabled: true, inject_position: 'user_tail', inject_text: 'FRESH', inject_skip_non_stream: true, group_retry_enabled: true, group_inject_enabled: true }),
  });
  await member.loadMemberPrefs(st.state.generation);
  assert.equal(byId.get('prefSave').disabled, false);
  assert.equal(byId.get('prefReload').hidden, true);
  assert.equal(byId.get('prefInjectText').value, 'FRESH');

  // 3) Late GET resolving after POST save must not revert form
  const lateGet = deferred();
  globalThis.fetch = async (_url, opts) => {
    if (opts?.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ retry_mode: 'aggressive', inject_enabled: true, inject_position: 'user_tail', inject_text: 'POST_SAVED', inject_skip_non_stream: true, group_retry_enabled: true, group_inject_enabled: true }) };
    }
    return lateGet.promise;
  };
  const getP = member.loadMemberPrefs(st.state.generation);
  st.state.prefsLoaded = true;
  st.state.prefsState = 'ready';
  member.syncPrefsUi();
  byId.get('prefInjectText').value = 'POST_SAVED';
  member.onPrefsEdit();
  await member.saveMemberPrefs(false);
  lateGet.resolve({ ok: true, status: 200, json: async () => ({ retry_mode: 'off', inject_enabled: false, inject_position: 'system_prefix', inject_text: 'STALE', inject_skip_non_stream: false }) });
  await getP;
  assert.equal(byId.get('prefInjectText').value, 'POST_SAVED');

  // 4) Edit during in-flight POST preserves newer input & warns honestly
  const slowPost = deferred();
  globalThis.fetch = async () => slowPost.promise;
  byId.get('prefInjectText').value = 'FIRST';
  member.onPrefsEdit();
  const postP = member.saveMemberPrefs(false);
  byId.get('prefInjectText').value = 'SECOND_EDIT';
  member.onPrefsEdit();
  slowPost.resolve({ ok: true, status: 200, json: async () => ({ retry_mode: 'safe', inject_enabled: true, inject_position: 'user_tail', inject_text: 'FIRST', inject_skip_non_stream: true, group_retry_enabled: true, group_inject_enabled: true }) });
  await postP;
  assert.equal(byId.get('prefInjectText').value, 'SECOND_EDIT');
  assert.match(byId.get('prefMsg').textContent, /仍有未保存/);

  // 5) 1.1.17 retry hint wording & option copy alignment
  byId.get('prefRetryMode').value = 'aggressive';
  member.updatePrefsHints();
  assert.match(byId.get('prefRetryHint').textContent, /503 最多额外 2 次，约等 10 秒、20 秒/);
  assert.match(byId.get('prefRetryHint').textContent, /成倍增加无回执额度消耗/);
  byId.get('prefRetryMode').value = 'safe';
  member.updatePrefsHints();
  assert.match(byId.get('prefRetryHint').textContent, /最多 2 次/);
  assert.match(byId.get('prefRetryHint').textContent, /最多 1 次/);

  // 5b) Dual slow-node redraw & auto-continue toggles load, hint, save, and reset
  const postedBodies = [];
  globalThis.fetch = async (_url, opts) => {
    if (opts?.method === 'POST') postedBodies.push(JSON.parse(opts.body));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        retry_mode: 'safe',
        inject_enabled: false,
        inject_position: 'user_tail',
        inject_text: '',
        inject_skip_non_stream: true,
        first_token_redraw_enabled: false,
        auto_continue_enabled: false,
        group_retry_enabled: true,
        group_inject_enabled: true,
        group_first_token_redraw_enabled: false,
        group_auto_continue_enabled: true,
      }),
    };
  };
  await member.loadMemberPrefs(st.state.generation);
  assert.equal(byId.get('prefFirstRedrawEnabled').checked, false);
  assert.equal(byId.get('prefAutoContinueEnabled').checked, false);
  assert.match(byId.get('prefFirstRedrawHint').textContent, /管理员当前已关闭本组慢节点首包重抽总开关/);
  assert.equal(byId.get('prefFirstRedrawHint').className, 'warn-text');
  assert.match(byId.get('prefAutoContinueHint').textContent, /默认关闭/);
  byId.get('prefFirstRedrawEnabled').checked = true;
  byId.get('prefAutoContinueEnabled').checked = false;
  member.onPrefsEdit();
  await member.saveMemberPrefs(false);
  assert.equal(postedBodies.at(-1).first_token_redraw_enabled, true);
  assert.equal(postedBodies.at(-1).auto_continue_enabled, false);
  member.resetMemberPrefs();
  assert.equal(byId.get('prefFirstRedrawEnabled').checked, true);
  assert.equal(byId.get('prefAutoContinueEnabled').checked, false);

  // 6) Dynamic multi-group labels & 0992c56 groupName edge cases
  const comp = await loadEsm('panel/components.js');
  assert.equal(comp.groupName('family01'), '一号家庭组');
  assert.equal(comp.groupName('family03'), '三号家庭组');
  assert.equal(comp.groupName('family05'), '五号家庭组');
  assert.equal(comp.groupName('family10'), '十号家庭组');
  assert.equal(comp.groupName('family11'), '11号家庭组');
  assert.equal(comp.groupName('family00'), 'family00');
  assert.equal(comp.groupName('custom-region'), 'custom-region');
  assert.equal(comp.groupShortName('family03'), '三号组');
  assert.equal(comp.groupShortName('family00'), 'family00');
  assert.equal(comp.scopeLabel('family03'), '三号组');
  assert.ok(comp.availableGroupScopes({ groups: [{ group: 'family01' }, { group: 'family02' }] }, []).includes('family03'));
  assert.ok(comp.availableGroupScopes({ groups: [{ group: 'family01' }] }, [{ group_scope: 'family04' }]).includes('family04'));

  // 7) VPS filter excludes pure logical topology nodes & 3-group offline banner copy
  const adminViews = await loadEsm('panel/views-admin.js');
  st.state.selectedGroup = 'family03';
  st.state.overview = {
    admin: true,
    groups: [{ group: 'family01', lines: [], accounts: [] }, { group: 'family02', lines: [], accounts: [] }, { group: 'family03', offline: true }],
  };
  const offContainer = document.createElement('div');
  adminViews.renderOverview(offContainer, { onRefresh: () => {}, navigate: () => {} });
  const collectText = (n) => [n.textContent || '', ...(n.children || []).map(collectText)].join(' ');
  assert.match(collectText(offContainer), /其余家庭组可独立查看/);
  assert.equal(adminViews.hasActualVpsData({ id: 'client-apps', name: '成员客户端', category: 'client', group_scope: 'shared', status: 'online' }), false);
  assert.equal(adminViews.hasActualVpsData({ id: 'cf-tunnel', name: 'Cloudflare 隧道', category: 'proxy', group_scope: 'shared', status: 'online' }), false);
  assert.equal(adminViews.hasActualVpsData({ id: 'fg-backend-01', name: '一号组后端 (6槽)', category: 'backend', group_scope: 'family01', status: 'online', services: ['family-backend'] }), false);
  assert.equal(adminViews.hasActualVpsData({ id: 'demo-node-d', ssh_alias: 'demo-node-d' }), true);
  assert.equal(adminViews.hasActualVpsData({ id: 'demo-relay-a', provider: 'Demo' }), true);
  assert.equal(adminViews.hasActualVpsData({ id: 'node-m', metrics: { mem_avail_mb: 512 } }), true);
  assert.equal(adminViews.hasActualVpsData({ id: 'node-e', expire_date: '2027-01-15' }), true);
  assert.equal(adminViews.hasActualVpsData({ id: 'node-b', bandwidth_limit_gb: 500 }), true);

  // 8) Privacy wipe clears sensitive fields immediately
  byId.get('cookieInput').value = 'SID=secret';
  st.clearAll();
  assert.equal(st.state.session, null);
  assert.equal(byId.get('cookieInput').value, '');
  assert.equal(byId.get('prefInjectText').value, '');
});

test('订阅到期提醒开关、7天/3天弹窗分组与 5 分钟切屏宽限期', async () => {
  installDom();
  const st = await loadEsm('panel/state.js');
  const admin = await loadEsm('panel/views-admin.js');
  const now = Date.UTC(2026, 11, 26, 10, 0, 0);

  // Member hidden reminder tags: on / paid (cycle-bound) / off (forever) & 12-tag cap
  const paidTags = admin.withMemberReminderTags(['酒馆', '长文', 'remind:off'], 'paid', '2027-01-02');
  assert.deepEqual(paidTags, ['酒馆', '长文', 'remind:paid:2027-01-02']);
  const paidState = admin.getMemberReminderState({ renewal_date: '2027-01-02', tags: paidTags });
  assert.equal(paidState.mode, 'paid');
  assert.equal(paidState.isMuted, true);
  assert.deepEqual(paidState.visibleTags, ['酒馆', '长文']);

  // Updating renewal_date automatically unmutes cycle-bound 'paid' marker
  const nextCycleState = admin.getMemberReminderState({ renewal_date: '2027-02-02', tags: paidTags });
  assert.equal(nextCycleState.mode, 'on');
  assert.equal(nextCycleState.isMuted, false);

  // Permanent mute stays muted across date changes
  const offTags = admin.withMemberReminderTags(Array.from({ length: 14 }, (_, i) => `t${i}`), 'off', '2027-01-02');
  assert.equal(offTags.length, 12);
  assert.equal(offTags[11], 'remind:off');
  const offState = admin.getMemberReminderState({ renewal_date: '2027-05-01', tags: offTags });
  assert.equal(offState.mode, 'off');
  assert.equal(offState.isMuted, true);
  assert.equal(offState.visibleTags.length, 11);

  // VPS mute prefs stored safely in localStorage
  admin.setVpsReminderMode('demo-relay-a', 'paid', '2026-12-29');
  assert.equal(admin.getVpsReminderState({ id: 'demo-relay-a', expire_date: '2026-12-29' }).isMuted, true);
  assert.equal(admin.getVpsReminderState({ id: 'demo-relay-a', expire_date: '2027-01-29' }).isMuted, false);
  admin.setVpsReminderMode('demo-relay-a', 'off', '2026-12-29');
  assert.equal(admin.getVpsReminderState({ id: 'demo-relay-a', expire_date: '2027-01-29' }).isMuted, true);
  admin.setVpsReminderMode('demo-relay-a', 'on', '2026-12-29');
  assert.equal(admin.getVpsReminderState({ id: 'demo-relay-a', expire_date: '2026-12-29' }).isMuted, false);

  // Active reminder collector groups urgent (<=3d) & upcoming (4..7d), skips muted and >7d
  const summary = admin.collectActiveReminders({
    all_member_profiles: [
      { member_id: 2, slot: 1, display_name: '急A', group: 'family01', renewal_date: '2026-12-28', tags: [] },
      { member_id: 3, slot: 2, display_name: '临B', group: 'family01', renewal_date: '2027-01-01', tags: [] },
      { member_id: 4, slot: 3, display_name: '已付C', group: 'family01', renewal_date: '2026-12-28', tags: ['remind:paid:2026-12-28'] },
      { member_id: 5, slot: 4, display_name: '免打扰D', group: 'family02', renewal_date: '2026-12-27', tags: ['remind:off'] },
      { member_id: 6, slot: 5, display_name: '远E', group: 'family02', renewal_date: '2027-01-05', tags: [] },
    ],
    nodes: [
      { id: 'v1', name: '节点1', expire_date: '2026-12-26', provider: 'Demo' },
      { id: 'v2', name: '节点2', expire_date: '2027-01-02', provider: 'Demo' },
      { id: 'v3', name: '节点3', expire_date: '2026-12-27', provider: 'Demo' },
      { id: 'v4', name: '节点4', expire_date: '2027-01-20', provider: 'Demo' },
    ],
  }, { nowMs: now, vpsPrefs: { v3: { mode: 'off' } } });
  assert.deepEqual(summary.urgent.map((x) => x.name), ['节点1', '急A']);
  assert.deepEqual(summary.upcoming.map((x) => x.name), ['临B', '节点2']);
  assert.equal(summary.total, 4);

  // 5-minute hide grace helper
  assert.equal(st.HIDE_GRACE_MS, 5 * 60 * 1000);
  assert.equal(st.checkHideGrace(0, now).expired, false);
  assert.equal(st.checkHideGrace(now - 4 * 60 * 1000 - 59 * 1000, now).expired, false);
  assert.equal(st.checkHideGrace(now - 5 * 60 * 1000, now).expired, true);
  assert.equal(st.checkHideGrace(now - 6 * 60 * 1000, now).remainingMs, 0);
});

test('Karing 菜单模块：离线二维码编码、不回显密钥原文、480B 密度提醒与离页清空', async () => {
  const { textOf, appRoot, byId } = installDom();
  const st = await loadEsm('panel/state.js');
  const qrMod = await loadEsm('panel/qr.js');
  const karing = await loadEsm('panel/views-karing.js');

  // Short text -> ECC M; long text (>260B) -> ECC L
  const shortQr = qrMod.encode('vless://synthetic-id@example.net:443#Demo');
  assert.equal(shortQr.level, 'M');
  assert.equal(shortQr.size, 21 + 4 * (shortQr.version - 1));
  assert.equal(shortQr.matrix[0][0], 1);
  assert.equal(shortQr.matrix[0][6], 1);
  assert.equal(shortQr.matrix[3][3], 1);
  const svgStr = qrMod.toSvgString(shortQr, 4);
  assert.match(svgStr, /shape-rendering="crispEdges"/);
  assert.match(svgStr, new RegExp(`viewBox="0 0 ${shortQr.size + 8} ${shortQr.size + 8}"`));
  const svgEl = qrMod.toSvgElement(shortQr, 4);
  assert.equal(svgEl.tagName.toLowerCase(), 'svg');
  assert.equal(svgEl.children.length, 2);

  const longText = Array.from({ length: 10 }, (_, i) => `hysteria2://synthetic-pass-${i}@node-${i}.example.net:443#Node${i}`).join('\n');
  const longQr = qrMod.encode(longText);
  assert.equal(longQr.level, 'L');
  assert.ok(longQr.byteLen > 480);

  // Render menu with synthetic data & verify no raw URI secret shown
  const secretToken = 'SYNTHETIC-ULTRA-SECRET-PASS-987654';
  const demoNodes = [
    { id: 'd1', group: 'g1', title: '示例节点 1', protocol: 'Hysteria2', hop: '直连', endpoint: 'node1.example.net:443/udp', note: '演示直连', tag: '', vps_id: 'demo-node-a', uri: `hysteria2://${secretToken}@node1.example.net:443#Demo1` },
    { id: 'd2', group: 'g2', title: '示例节点 2', protocol: 'VLESS-Reality', hop: '香港中转', endpoint: 'node2.example.net:443/tcp', note: '演示中转', tag: '个人主力·慎发群', uri: 'vless://' + 'x'.repeat(500) + '@node2.example.net:443#Demo2' },
  ];
  st.state.karingMenuData = {
    configured: true,
    generated_at: '2026-12-27 12:00 CST',
    groups: [
      { id: 'g1', short: '① 示例一组', title: '① 示例一组', warn: '' },
      { id: 'g2', short: '② 示例二组', title: '② 示例二组', warn: '高风险·慎发群' },
    ],
    presets: [
      { key: 'p1', label: '示例套菜', ids: ['d1'], warn: false },
    ],
    nodes: demoNodes,
  };

  karing.renderKaringMenu(appRoot, { onRefresh: () => {} });
  const rendered = textOf(appRoot);
  assert.match(rendered, /快捷套菜/);
  assert.match(rendered, /示例节点 1/);
  assert.match(rendered, /Hysteria2/);
  assert.match(rendered, /VLESS-Reality/);
  assert.match(rendered, /高风险·慎发群/);
  assert.doesNotMatch(rendered, new RegExp(secretToken), '界面不得直接展示节点密钥原文');

  // Selection summary >480B triggers dense QR warning
  const sum1 = karing.buildSelectionSummary(demoNodes, new Set(['d1']));
  assert.equal(sum1.count, 1);
  assert.equal(sum1.tooDenseForQr, false);
  const sum2 = karing.buildSelectionSummary(demoNodes, new Set(['d2']));
  assert.equal(sum2.tooDenseForQr, true);

  // QR modal shows >480B warning without innerHTML
  karing.openKaringQrModal({ title: '大合集测试', text: sum2.text, filename: 'demo.svg' });
  const overlayText = textOf(byId.get('overlay-root'));
  assert.match(overlayText, /二维码密度较高/);
  assert.match(overlayText, /剪贴板导入/);

  // VPS bandwidth ring helpers & tag color logic
  assert.equal(karing.isWarnTag('个人主力·慎发群'), true);
  assert.equal(karing.isWarnTag('400GB警戒线'), true);
  assert.equal(karing.isWarnTag('常规备用'), false);
  assert.equal(karing.isWarnTag(''), false);

  const demoVpsNodes = [
    { id: 'demo-node-a', name: '生产主网关', bandwidth_used_gb: 58, bandwidth_limit_gb: 10000 },
    { id: 'demo-relay-a', name: '香港备用中转', bandwidth_used_gb: 360, bandwidth_limit_gb: 500 },
    { id: 'demo-node-d', name: '美西优化入口', bandwidth_used_gb: 440, bandwidth_limit_gb: 500 },
    { id: 'custom-vps', name: '自定义节点', bandwidth_used_gb: 20, bandwidth_limit_gb: 100 },
  ];
  assert.equal(karing.resolveVpsForKaringNode({ id: 'us1-direct', group: 'us1', hop: '直连' }, null, demoVpsNodes)?.id, 'demo-node-a');
  assert.equal(karing.resolveVpsForKaringNode({ id: 'us1-hk', group: 'us1', hop: '香港中转' }, null, demoVpsNodes)?.id, 'demo-relay-a');
  assert.equal(karing.resolveVpsForKaringNode({ id: 'x1', group: 'us1', hop: '直连', vps_id: 'custom-vps' }, null, demoVpsNodes)?.id, 'custom-vps');

  const bwOk = karing.formatKaringRemainBw(demoVpsNodes[0]);
  assert.equal(bwOk.remainPct, 99);
  assert.equal(bwOk.color, '#14b8a6');
  assert.equal(bwOk.shortLabel, '余 9.9T');
  const bwWarn = karing.formatKaringRemainBw(demoVpsNodes[1]);
  assert.equal(bwWarn.remainPct, 28);
  assert.equal(bwWarn.color, '#f59e0b');
  const bwErr = karing.formatKaringRemainBw(demoVpsNodes[2]);
  assert.equal(bwErr.remainPct, 12);
  assert.equal(bwErr.color, '#f43f5e');
  assert.equal(karing.formatKaringRemainBw({ id: 'no-limit' }), null);

  st.state.registryData = { nodes: demoVpsNodes };
  karing.renderKaringMenu(appRoot, { onRefresh: () => {} });
  const renderedWithBw = textOf(appRoot);
  assert.match(renderedWithBw, /余 9\.9T/);
  assert.match(renderedWithBw, /余 140G/);

  // QR boundary & integrity stress tests (0B, 260B/261B ECC switch, v7+, v9->v10, UTF-8, v30 max 1732B, overflow 1733B)
  const assertValidQr = (q) => {
    const dim = 21 + 4 * (q.version - 1);
    assert.equal(q.size, dim);
    assert.equal(q.matrix.length, dim);
    for (let r = 0; r < dim; r++) {
      assert.equal(q.matrix[r].length, dim);
      for (let c = 0; c < dim; c++) {
        assert.ok(q.matrix[r][c] === 0 || q.matrix[r][c] === 1, `matrix[${r}][${c}] must be 0/1`);
      }
    }
    // 3 finder corners & ISO dark module
    for (const [tr, tc] of [[0, 0], [0, dim - 7], [dim - 7, 0]]) {
      assert.equal(q.matrix[tr][tc], 1);
      assert.equal(q.matrix[tr + 3][tc + 3], 1);
      assert.equal(q.matrix[tr + 1][tc + 1], 0);
    }
    assert.equal(q.matrix[4 * q.version + 9][8], 1);
  };
  assertValidQr(qrMod.encode(''));
  assertValidQr(qrMod.encode('中文节点测试-UTF8'));
  const q260 = qrMod.encode('a'.repeat(260));
  const q261 = qrMod.encode('a'.repeat(261));
  assert.equal(q260.level, 'M');
  assert.equal(q261.level, 'L');
  assertValidQr(q260);
  assertValidQr(q261);
  const qV9 = qrMod.encode('b'.repeat(230), 'L');
  const qV10 = qrMod.encode('c'.repeat(272), 'L');
  assert.ok(qV9.version <= 9 && qV10.version >= 10);
  assertValidQr(qV9);
  assertValidQr(qV10);
  const q1704 = qrMod.encode('d'.repeat(1704), 'L');
  const q1732 = qrMod.encode('e'.repeat(1732), 'L');
  assert.equal(q1732.version, 30);
  assertValidQr(q1704);
  assertValidQr(q1732);
  assert.throws(() => qrMod.encode('f'.repeat(1733), 'L'), /超出 QR 码最大容量/);

  // Oversized QR modal degrades gracefully without throwing
  karing.openKaringQrModal({ title: '超限测试', text: 'z'.repeat(1800), filename: 'overflow.svg' });
  const overflowText = textOf(byId.get('overlay-root'));
  assert.match(overflowText, /内容超出二维码容量/);

  // VPS match priority: node.vps_id > HK relay > group.vps_id > prefix
  assert.equal(
    karing.resolveVpsForKaringNode({ id: 'us1-hk', group: 'us1', hop: '香港中转' }, { vps_id: 'demo-node-a' }, demoVpsNodes)?.id,
    'demo-relay-a'
  );
  assert.equal(
    karing.resolveVpsForKaringNode({ id: 'g-direct', group: 'other', hop: '直连' }, { vps_id: 'custom-vps' }, demoVpsNodes)?.id,
    'custom-vps'
  );
  assert.equal(
    karing.resolveVpsForKaringNode({ id: 'n-override', group: 'other', hop: '香港中转', vps_id: 'custom-vps' }, { vps_id: 'demo-node-a' }, demoVpsNodes)?.id,
    'custom-vps'
  );

  // Orphan node whose group is absent from groups[] still renders visibly
  st.state.karingMenuData = {
    configured: true,
    generated_at: '2026-12-27 14:00 CST',
    groups: [{ id: 'g1', short: '一组', title: '一组', warn: '' }],
    presets: [],
    nodes: [
      { id: 'd1', group: 'g1', title: '常规节点', protocol: 'Hysteria2', hop: '直连', endpoint: 'a.example.net:443', note: '', tag: '', uri: 'hysteria2://synth@a.example.net:443#A' },
      { id: 'orphan-1', group: 'unlisted', title: '孤立分组节点', protocol: 'VLESS-Reality', hop: '直连', endpoint: 'b.example.net:443', note: '', tag: '', uri: 'vless://synth@b.example.net:443#B' },
    ],
  };
  st.state.karingSelectedIds.add('orphan-1');
  karing.renderKaringMenu(appRoot, { onRefresh: () => {} });
  assert.match(textOf(appRoot), /孤立分组节点/);
  assert.match(textOf(appRoot), /已选 1 条/);

  // clearAll wipes cached menu URIs and selection set from memory
  st.clearAll();
  assert.equal(st.state.karingMenuData, null);
  assert.equal(st.state.karingSelectedIds.size, 0);
});

test('更新维护提示条：三阶段自动文案、计时、5分钟完成窗口与成员页挂载', async () => {
  const { textOf, appRoot, byId } = installDom();
  const comp = await loadEsm('panel/components.js');
  const member = await loadEsm('panel/views-member.js');
  const now = 1_700_000_000_000;

  assert.equal(comp.formatElapsedTimer(now - 84000, now), '01:24');
  assert.equal(comp.formatElapsedTimer(now - 3661000, now), '1:01:01');
  assert.equal(comp.formatElapsedTimer(0, now), '');

  // Draining
  const dr = comp.describeMaintenance({ active: true, phase: 'draining', started_ms: now - 65000, message: '升级前端' }, { nowMs: now });
  assert.equal(dr.mode, 'draining');
  assert.equal(dr.tone, 'warn');
  assert.match(dr.title, /等待进行中的对话收尾/);
  assert.equal(dr.elapsedText, '01:05');

  // Updating & reconnecting
  const up = comp.describeMaintenance({ active: true, phase: 'updating', started_ms: now - 5000 }, { nowMs: now });
  assert.equal(up.mode, 'updating');
  assert.match(up.title, /切换新版本/);
  const rc = comp.describeMaintenance({ active: true, reconnecting: true, started_ms: now - 10000 }, { nowMs: now });
  assert.equal(rc.mode, 'updating');
  assert.match(rc.hint, /重新连接服务/);

  // Done within 5m shows green, after 5m or dismissed hides
  const doneOk = comp.describeMaintenance({ active: false, finished_ms: now - 30000 }, { nowMs: now, dismissedFinishedMs: 0 });
  assert.equal(doneOk.mode, 'done');
  assert.equal(doneOk.tone, 'ok');
  assert.match(doneOk.title, /更新已完成/);
  assert.equal(comp.describeMaintenance({ active: false, finished_ms: now - 6 * 60 * 1000 }, { nowMs: now }), null);
  assert.equal(comp.describeMaintenance({ active: false, finished_ms: now - 30000 }, { nowMs: now, dismissedFinishedMs: now - 30000 }), null);

  // Member portal mounts #maintBanner
  member.renderMemberPortal(appRoot, {
    data: {
      group: 'family01',
      shared: false,
      health: { state: 'ok', cooldowns: {} },
      congestion: { window_min: 15, models: {} },
      quota: { window: { reset_ms: Date.now() + 3600000 }, pools: {} },
      totals: { attempts: 0, requests: 0, not_sent: 0, retries: 0, continuations: 0, reported: 0, unknown: 0, pending: 0, partial: 0, total_tokens: 0, input_tokens: 0, output_tokens: 0, partial_tokens: 0, cached_tokens: 0, thinking_tokens: 0 },
    },
    user: { id: 2, display_name: 'Alice' },
    onRefresh: async () => {},
    onToggleTheme: () => {},
  });
  const slot = byId.get('maintBanner');
  assert.ok(slot);
  comp.renderMaintenanceBanner(slot, { active: true, phase: 'draining', started_ms: now - 65000, message: '修复长文' }, { nowMs: now });
  assert.equal(slot.hidden, false);
  assert.match(textOf(slot), /等待进行中的对话收尾/);
  assert.match(textOf(slot), /已等待 01:05/);
  assert.match(textOf(slot), /修复长文/);
});
