// Upgraded calm Soft-Tech Member Portal with 3 tabs while keeping every privacy/race invariant and DOM ID intact.

import { icon, brandLogo } from './icons.js';
import { state, abortPrefsRequests } from './state.js';
import { fetchPrefs, savePrefs, renewCookies } from './api.js';
import { quotaMeter } from './charts.js';
import {
  el,
  button,
  badge,
  toast,
  congestionBanner,
  describeHealth,
  formatTokens,
  formatDateCST,
  breakdownText,
  estimateNotice,
  groupName,
  renderMaintenanceBanner,
  MODEL_TITLES,
  RETRY_LABELS,
  POS_LABELS,
} from './components.js';

const getEl = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);

export function syncPrefsUi() {
  const controlsLocked = state.prefsState !== 'ready' && state.prefsState !== 'saving';
  for (const id of ['prefRetryMode', 'prefFirstRedrawEnabled', 'prefAutoContinueEnabled', 'prefInjectEnabled', 'prefInjectPos', 'prefInjectSkipNonStream', 'prefInjectText']) {
    const node = getEl(id);
    if (node) node.disabled = controlsLocked;
  }
  const canSubmit = state.prefsLoaded && state.prefsState === 'ready';
  const saveBtn = getEl('prefSave');
  const clearBtn = getEl('prefClearInject');
  if (saveBtn) saveBtn.disabled = !canSubmit;
  if (clearBtn) clearBtn.disabled = !canSubmit;
  const reloadBtn = getEl('prefReload');
  if (reloadBtn) {
    reloadBtn.hidden = state.prefsState !== 'error';
    reloadBtn.disabled = state.prefsState !== 'error';
  }
}

export function updatePrefsHints() {
  const modeEl = getEl('prefRetryMode');
  const hintEl = getEl('prefRetryHint');
  const frHint = getEl('prefFirstRedrawHint');
  const acHint = getEl('prefAutoContinueHint');
  const injHint = getEl('prefInjectHint');
  const txtEl = getEl('prefInjectText');
  const cntEl = getEl('prefInjectCount');

  if (hintEl && modeEl) {
    const mode = modeEl.value;
    if (!state.groupPrefs.retry_enabled) {
      hintEl.className = 'warn-text';
      hintEl.textContent = '管理员当前已关闭本组静默重试总开关，保存后待管理员重新开启才会生效。';
    } else if (mode === 'aggressive') {
      hintEl.className = 'warn-text';
      hintEl.textContent = '提示：503 最多额外 2 次，约等 10 秒、20 秒；503 重试无法确认上游此前是否已计费，大上下文开启可能成倍增加无回执额度消耗；仅在未收到任何思考或正文前生效。';
    } else if (mode === 'safe') {
      hintEl.className = 'subtle-text';
      hintEl.textContent = '仅在未收到任何思考或正文前重试签名/建连失败（最多 2 次）与短暂 404/502（最多 1 次），不重试 503。';
    } else {
      hintEl.className = 'subtle-text';
      hintEl.textContent = '遇错立即返回前端，不做额外静默重试（不影响凭据自动轮换恢复）。';
    }
  }
  if (frHint) {
    frHint.className = state.groupPrefs.first_token_redraw_enabled !== false ? 'subtle-text' : 'warn-text';
    frHint.textContent = state.groupPrefs.first_token_redraw_enabled !== false
      ? '默认开启。超时未开始思考时自动放弃慢节点并重抽（最多 2 次）；关闭后恢复长首包等待且不重抽。'
      : '管理员当前已关闭本组慢节点首包重抽总开关，保存后待管理员重新开启才会生效。';
  }
  if (acHint) {
    acHint.className = state.groupPrefs.auto_continue_enabled !== false ? 'subtle-text' : 'warn-text';
    acHint.textContent = state.groupPrefs.auto_continue_enabled !== false
      ? '默认关闭（按需开启）。开启后，纯文本长回复若中途断流或续写超时，会在内存中自动降为低思考续写（最多 2 次）并保底交付。'
      : '管理员当前已关闭本组断流自动续写总开关，保存后待管理员重新开启才会生效。';
  }
  if (injHint) {
    injHint.className = state.groupPrefs.inject_enabled ? 'subtle-text' : 'warn-text';
    injHint.textContent = state.groupPrefs.inject_enabled
      ? '末条用户消息末尾会尽量保持前文不变，实际缓存命中以上游回执为准，且自动跳过工具回传轮；改系统提示词后首轮通常会重算缓存，并在符合条件的工具轮中继续生效。切后台超过 5 分钟会清空输入框，修改后请先保存。'
      : '管理员当前已关闭本组提示词注入总开关，保存后待管理员重新开启才会生效。';
  }
  if (txtEl && cntEl) {
    cntEl.textContent = (txtEl.value || '').length + ' / 8000 字';
  }
}

export function resetMemberPrefs() {
  abortPrefsRequests();
  const modeEl = getEl('prefRetryMode');
  const frChk = getEl('prefFirstRedrawEnabled');
  const acChk = getEl('prefAutoContinueEnabled');
  const injChk = getEl('prefInjectEnabled');
  const posEl = getEl('prefInjectPos');
  const skipEl = getEl('prefInjectSkipNonStream');
  const txtEl = getEl('prefInjectText');
  const msgEl = getEl('prefMsg');
  const boxEl = getEl('prefsBox');
  if (modeEl) modeEl.value = 'off';
  if (frChk) frChk.checked = true;
  if (acChk) acChk.checked = false;
  if (injChk) injChk.checked = false;
  if (posEl) posEl.value = 'user_tail';
  if (skipEl) skipEl.checked = true;
  if (txtEl) txtEl.value = '';
  if (msgEl) msgEl.textContent = '';
  if (boxEl) boxEl.open = false;
  updatePrefsHints();
  syncPrefsUi();
}

export function applyMemberPrefs(p) {
  if (!p || typeof p !== 'object') return;
  state.groupPrefs = {
    retry_enabled: p.group_retry_enabled !== false,
    inject_enabled: p.group_inject_enabled !== false,
    first_token_redraw_enabled: p.group_first_token_redraw_enabled !== false,
    auto_continue_enabled: p.group_auto_continue_enabled !== false,
  };
  const modeEl = getEl('prefRetryMode');
  const frChk = getEl('prefFirstRedrawEnabled');
  const acChk = getEl('prefAutoContinueEnabled');
  const injChk = getEl('prefInjectEnabled');
  const posEl = getEl('prefInjectPos');
  const skipEl = getEl('prefInjectSkipNonStream');
  const txtEl = getEl('prefInjectText');
  if (modeEl) modeEl.value = RETRY_LABELS[p.retry_mode] ? p.retry_mode : 'off';
  if (frChk) frChk.checked = p.first_token_redraw_enabled !== false;
  if (acChk) acChk.checked = p.auto_continue_enabled === true;
  if (injChk) injChk.checked = p.inject_enabled === true;
  if (posEl) posEl.value = POS_LABELS[p.inject_position] ? p.inject_position : 'user_tail';
  if (skipEl) skipEl.checked = p.inject_skip_non_stream !== false;
  if (txtEl) txtEl.value = typeof p.inject_text === 'string' ? p.inject_text : '';
  updatePrefsHints();
}

export async function loadMemberPrefs(gen = state.generation) {
  if (!state.session || gen !== state.generation) return;
  state.prefsGetController?.abort();
  const reqSeq = ++state.prefsSeq;
  state.prefsLoaded = false;
  state.prefsState = 'loading';
  syncPrefsUi();
  const msg = getEl('prefMsg');
  if (msg) msg.textContent = '正在读取偏好配置…';
  const ctrl = new AbortController();
  state.prefsGetController = ctrl;
  try {
    const p = await fetchPrefs(ctrl.signal);
    if (gen !== state.generation || reqSeq !== state.prefsSeq) return;
    state.prefsLoaded = true;
    state.prefsState = 'ready';
    applyMemberPrefs(p);
    if (msg) msg.textContent = '';
    syncPrefsUi();
  } catch (err) {
    if (gen !== state.generation || reqSeq !== state.prefsSeq) return;
    state.prefsState = 'error';
    state.prefsLoaded = false;
    if (msg) {
      msg.textContent = err?.status
        ? '读取偏好失败（HTTP ' + err.status + '），请点击“重新读取偏好”重试。'
        : '读取偏好失败，请点击“重新读取偏好”重试。';
    }
    syncPrefsUi();
  } finally {
    if (gen === state.generation && reqSeq === state.prefsSeq) {
      state.prefsGetController = null;
    }
  }
}

export function onPrefsEdit() {
  state.prefsEditSeq += 1;
  updatePrefsHints();
  const msg = getEl('prefMsg');
  if (state.prefsState === 'ready' && msg) {
    msg.textContent = '有未保存的修改（切后台超过 5 分钟会清空输入框，离开前请点击“保存偏好”）。';
  }
}

export async function saveMemberPrefs(clearInject = false) {
  if (!state.prefsLoaded || state.prefsState !== 'ready' || !state.session) return;
  const msg = getEl('prefMsg');
  if (clearInject) {
    state.prefsEditSeq += 1;
    const txt = getEl('prefInjectText');
    const chk = getEl('prefInjectEnabled');
    if (txt) txt.value = '';
    if (chk) chk.checked = false;
    updatePrefsHints();
  }
  const payload = {
    retry_mode: getEl('prefRetryMode')?.value || 'off',
    first_token_redraw_enabled: getEl('prefFirstRedrawEnabled')?.checked !== false,
    auto_continue_enabled: Boolean(getEl('prefAutoContinueEnabled')?.checked),
    inject_enabled: Boolean(getEl('prefInjectEnabled')?.checked),
    inject_position: getEl('prefInjectPos')?.value || 'user_tail',
    inject_text: getEl('prefInjectText')?.value || '',
    inject_skip_non_stream: getEl('prefInjectSkipNonStream')?.checked !== false,
  };
  if (payload.inject_enabled && !payload.inject_text.trim()) {
    if (msg) msg.textContent = '开启提示词注入前请先填写注入词。';
    return;
  }
  state.prefsGetController?.abort();
  state.prefsGetController = null;
  const gen = state.generation;
  const postSeq = ++state.prefsSeq;
  const editBeforeSave = state.prefsEditSeq;
  state.prefsState = 'saving';
  syncPrefsUi();
  if (msg) msg.textContent = '正在保存…';
  const ctrl = new AbortController();
  state.prefsPostController = ctrl;
  try {
    const result = await savePrefs(payload, ctrl.signal);
    if (gen !== state.generation || postSeq !== state.prefsSeq) return;
    state.prefsState = 'ready';
    if (state.prefsEditSeq !== editBeforeSave) {
      state.groupPrefs = {
        retry_enabled: result.group_retry_enabled !== false,
        inject_enabled: result.group_inject_enabled !== false,
        first_token_redraw_enabled: result.group_first_token_redraw_enabled !== false,
        auto_continue_enabled: result.group_auto_continue_enabled !== false,
      };
      updatePrefsHints();
      if (msg) msg.textContent = '上一次保存已完成，当前表单仍有未保存的修改，请再次点击“保存偏好”。';
    } else {
      applyMemberPrefs(result);
      if (msg) msg.textContent = clearInject ? '已清空并关闭注入，下一条请求生效。' : '偏好已保存，下一条请求生效。';
    }
    syncPrefsUi();
  } catch (err) {
    if (gen === state.generation && postSeq === state.prefsSeq) {
      state.prefsState = 'ready';
      if (msg) msg.textContent = err?.message || '网络异常，请稍后重试。';
      syncPrefsUi();
    }
  } finally {
    if (gen === state.generation && postSeq === state.prefsSeq) {
      state.prefsPostController = null;
      if (state.prefsState === 'saving') state.prefsState = 'ready';
      syncPrefsUi();
    }
  }
}

export async function postCookieRenewal(extra, msgEl, inputEl, submitBtn, onSuccess) {
  if (state.busyCookie || !inputEl || !state.session) return;
  const raw = (inputEl.value || '').trim();
  if (!raw) {
    if (msgEl) msgEl.textContent = '请先粘贴 Cookies 文本或选择文件。';
    return;
  }
  if (raw.length > 256 * 1024) {
    if (msgEl) msgEl.textContent = '内容超过 256KB 限制，请只导出单个 Google 账号的 Cookies。';
    return;
  }
  // Clear immediately before async call for privacy
  inputEl.value = '';
  state.busyCookie = true;
  if (submitBtn) submitBtn.disabled = true;
  if (msgEl) msgEl.textContent = '正在核对原号并更新凭据…';
  const gen = state.generation;
  try {
    const result = await renewCookies(raw, extra);
    if (gen !== state.generation) return;
    const count = result.cookie_count ?? 0;
    const tip = result.verify_note
      ? '已保存 ' + count + ' 条 Cookie：' + result.verify_note
      : '已更新 ' + count + ' 条 Cookie，状态已刷新。';
    if (msgEl) msgEl.textContent = tip;
    toast(tip, 'ok', 5000);
    if (typeof onSuccess === 'function') await onSuccess(tip);
  } catch (err) {
    if (gen === state.generation && msgEl) {
      msgEl.textContent = err?.message || '更新失败，请稍后重试。';
    }
  } finally {
    state.busyCookie = false;
    if (submitBtn) submitBtn.disabled = false;
  }
}

export function renderMemberPortal(root, { data, user, onRefresh, onToggleTheme, embedded = false }) {
  const { window: w, pools } = data.quota;
  const status = describeHealth(data.health);

  let attempts = 0;
  let tokens = 0;
  let uncertain = 0;
  for (const p of Object.values(pools || {})) {
    const me = p.personal;
    tokens += me.total_tokens || 0;
    attempts += me.attempts || 0;
    uncertain += (me.pending || 0) + (me.unknown || 0);
  }

  const isExpiredOrMissing = data.health?.state === 'expired' || data.health?.state === 'missing';
  if (isExpiredOrMissing && state.memberTab === 'quota') {
    // Auto-highlight account renewal area when credential needs action
    state.memberTab = 'account';
  }

  const quotaSection = el('section', { className: 'stack-md', hidden: state.memberTab !== 'quota' });
  const historySection = el('section', { className: 'stack-md', hidden: state.memberTab !== 'history' });
  const accountSection = el('section', { className: 'stack-md', hidden: state.memberTab !== 'account' });

  // Topbar (rendered only in standalone mode; unified shell provides topbar + 5-tab nav)
  const topbar = embedded
    ? null
    : el('header', { className: 'member-topbar' },
        el('div', { className: 'member-topbar-inner' },
          el('div', { className: 'flex-row member-brand-row' },
            el('span', { className: 'brand-orb', 'aria-hidden': 'true' }, brandLogo({ size: 22, variant: 'light-on-dark', decorative: true })),
            el('b', { className: 'member-brand-name', text: data.group ? groupName(data.group) : 'WhiteDragon · 白龙' })
          ),
          el('div', { className: 'flex-row member-actions-row' },
            (() => {
              const tBtn = button(state.theme === 'dark' ? '浅色' : '深色', {
                size: 'sm',
                variant: 'ghost',
                className: 'member-compact-btn',
                icon: state.theme === 'dark' ? 'sun' : 'moon',
                onclick: () => onToggleTheme(tBtn),
              });
              return tBtn;
            })(),
            el('button', { id: 'refresh', type: 'button', className: 'btn btn-sm member-compact-btn', onclick: onRefresh },
              icon('refresh', 'sm'),
              el('span', { text: '刷新' }),
              el('span', { className: 'hide-sm', text: '用量' })
            ),
            el('a', { className: 'btn btn-sm btn-ghost member-compact-btn', href: '/dashboard?ui=native' }, el('span', { className: 'hide-sm', text: '原生界面' }), icon('external', 'sm'))
          )
        )
      );

  // Health banner
  const healthBanner = el('div', {
    id: 'health',
    role: 'status',
    className: 'banner ' + (status.attention ? 'banner-warn' : 'banner-ok'),
  },
    el('div', { className: 'banner-body' },
      el('div', { className: 'banner-title' },
        el('span', { className: 'status-dot ' + status.tone }),
        status.label
      ),
      el('span', { text: status.hint })
    ),
    isExpiredOrMissing
      ? button('去续期 Cookies', { size: 'sm', variant: 'primary', onclick: () => switchTab('account') })
      : null
  );

  // Tabs
  const tabBtns = new Map();
  const switchTab = (tab) => {
    state.memberTab = tab;
    quotaSection.hidden = tab !== 'quota';
    historySection.hidden = tab !== 'history';
    accountSection.hidden = tab !== 'account';
    for (const [k, btn] of tabBtns) {
      btn.classList.toggle('active', k === tab);
      btn.setAttribute('aria-selected', String(k === tab));
    }
  };
  const tabsBar = el('div', { className: 'tabs', role: 'tablist' },
    ...[['quota', '我的额度'], ['history', '历史统计'], ['account', '账号与偏好']].map(([k, lbl]) => {
      const btn = el('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': String(state.memberTab === k),
        className: 'tab-btn' + (state.memberTab === k ? ' active' : ''),
        text: lbl,
        onclick: () => switchTab(k),
      });
      tabBtns.set(k, btn);
      return btn;
    })
  );

  // ---------- Tab 1: Quota ----------
  const hero = el('section', { className: 'hero-banner' },
    el('div', { className: 'hero-row' },
      el('div', {},
        el('div', { className: 'hero-kicker', text: '本周期 · 当前绑定账号下我的已确认 Token' }),
        el('div', { id: 'tokens', className: 'hero-title tabular', text: formatTokens(tokens) }),
        el('div', { id: 'summary', className: 'hero-sub', text: '当前展示的模型共派发 ' + formatTokens(attempts) + ' 次 · 未知或待确认 ' + uncertain + ' 次' })
      ),
      el('div', { className: 'stack-sm hero-meta-col' },
        el('span', { className: 'badge hero-meta-badge badge-' + (data.shared ? 'info' : 'ok'), text: data.shared ? '共享预估' : '独享预估' }),
        el('span', { id: 'reset', className: 'subtle-text', text: '预计 ' + formatDateCST(w.reset_ms) + ' 重置 · 北京时间' })
      )
    )
  );

  const cards = el('div', { id: 'cards', className: 'grid-2' });
  for (const [key, p] of Object.entries(pools || {})) {
    const me = p.personal;
    const card = el('article', { className: 'glass-card card-pad stack-sm' },
      el('div', { className: 'flex-between' },
        el('h3', { className: 'card-title', text: 'Gemini ' + (MODEL_TITLES[key] || key) }),
        badge(data.shared ? '共享预估' : '独享预估', data.shared ? 'info' : 'ok')
      )
    );
    const cd = p.daily_cooldown;
    const modelCd = data.health?.cooldowns?.[key];
    if (!cd && modelCd > Date.now()) {
      card.append(el('p', { className: 'warn-text', text: '冷却中，预计 ' + formatDateCST(modelCd) + ' 恢复（北京时间）' }));
    }
    if (cd) {
      const reason = { request: '次数', token: 'Token', unknown: '额度' }[cd.dimension] || '额度';
      card.append(el('p', {
        className: 'warn-text',
        text: (cd.scope === 'account' ? '账号' : '模型') + '每日' + reason + '冷却中，预计 ' + formatDateCST(cd.until_ms) + ' 恢复',
      }));
    } else if (p.reference) {
      card.append(quotaMeter('次数', p.estimated_remaining.requests, p.reference.requests));
      card.append(quotaMeter('Token ', p.estimated_remaining.tokens, p.reference.tokens, p.estimated_remaining.conservative_tokens));
    } else {
      card.append(el('p', { className: 'subtle-text', text: '暂无该套餐的额度参考值' }));
    }
    card.append(
      el('div', { className: 'divider' }),
      el('p', { className: 'subtle-text', text: '我已派发 ' + formatTokens(me.attempts) + ' 次 · 已确认 ' + formatTokens(me.total_tokens) + ' Token' }),
      el('small', { className: 'muted-text', text: '输入 ' + formatTokens(me.input_tokens) + ' · 输出 ' + formatTokens(me.output_tokens) }),
      el('p', { className: 'muted-text', text: breakdownText(me) })
    );
    const estNote = estimateNotice(p, !cd && Boolean(p.reference), data.shared);
    if (estNote) card.append(el('p', { className: 'warn-text', text: estNote }));
    else if (p.incomplete) card.append(el('p', { className: 'warn-text', text: (data.shared ? '当前共享账号' : '当前账号') + '有未确认消耗，剩余估算可能偏高。' }));
    cards.append(card);
  }
  quotaSection.append(hero, cards);

  // ---------- Tab 2: History ----------
  const rangeSel = el('select', {
    id: 'range',
    className: 'select',
    'aria-label': '历史时间范围',
    onchange: () => {
      state.memberRangeDays = Number(rangeSel.value);
      onRefresh();
    },
  },
    el('option', { value: '1', selected: state.memberRangeDays === 1, text: '近 24 小时' }),
    el('option', { value: '7', selected: state.memberRangeDays === 7, text: '近 7 天' }),
    el('option', { value: '0', selected: state.memberRangeDays === 0, text: '全部记录' })
  );
  const t = data.totals || {};
  const historyGrid = el('div', { id: 'history', className: 'history-grid' },
    ...[['上游派发', t.attempts], ['已确认 Token', t.total_tokens], ['输入 Token', t.input_tokens], ['输出 Token', t.output_tokens]].map(([n, v]) =>
      el('div', { className: 'history-stat' },
        el('span', { className: 'muted-text', text: n }),
        el('b', { className: 'tabular', text: formatTokens(v) })
      )
    )
  );
  const extraEl = el('p', {
    id: 'extra',
    className: 'subtle-text',
    text: '后端请求 ' + (t.requests || 0) + ' · 未派发 ' + (t.not_sent || 0) + ' · 重试 ' + (t.retries || 0) + ' · 续写 ' + (t.continuations || 0) + ' · ' + breakdownText(t) + ' · 缓存 ' + formatTokens(t.cached_tokens) + ' · 思考 ' + formatTokens(t.thinking_tokens),
  });
  historySection.append(
    el('div', { className: 'flex-between' },
      el('h2', { className: 'section-heading', text: '个人历史统计' }),
      el('div', { style: { width: '160px' } }, rangeSel)
    ),
    el('div', { className: 'glass-card card-pad stack-md' }, historyGrid, el('div', { className: 'divider' }), extraEl)
  );

  // ---------- Tab 3: Account & Prefs ----------
  const cookieInput = el('textarea', {
    id: 'cookieInput',
    className: 'textarea mono',
    rows: 5,
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: '粘贴本人 Google Cookies 文本，或点击下方选择 .json 文件',
  });
  const cookieFile = el('input', {
    id: 'cookieFile',
    type: 'file',
    accept: '.json,.txt,application/json,text/plain',
    hidden: true,
  });
  const cookieMsg = el('small', { id: 'cookieMsg', className: 'subtle-text', role: 'status' });
  const cookieSubmit = button('验证并更新', {
    id: 'cookieSubmit',
    variant: 'primary',
    onclick: () => postCookieRenewal({}, cookieMsg, cookieInput, cookieSubmit, async (tip) => {
      await onRefresh();
      const refreshedMsg = getEl('cookieMsg');
      if (state.session && refreshedMsg) refreshedMsg.textContent = tip;
    }),
  });
  const cookiePick = button('选择文件', {
    id: 'cookiePick',
    icon: 'upload',
    onclick: () => cookieFile.click(),
  });
  cookieFile.onchange = async () => {
    const file = cookieFile.files?.[0];
    cookieFile.value = '';
    if (!file) return;
    if (file.size > 256 * 1024) {
      cookieMsg.textContent = '文件超出 256KB 限制，请只选择单个账号的导出文件。';
      return;
    }
    cookieInput.value = await file.text();
    cookieMsg.textContent = '已读取文件，点击“验证并更新”提交。';
  };
  const renewBox = el('details', { id: 'renewBox', className: 'renew-panel', open: isExpiredOrMissing },
    el('summary', {}, el('span', { text: '更新我的 Cookies（仅限当前绑定原号）' }), icon('key', 'sm')),
    el('div', { className: 'renew-body' },
      el('p', {
        className: 'subtle-text',
        text: '支持 Cookie-Editor 导出的 JSON 数组、单账号 JSON 文件、Netscape 或键值对文本。提交后服务端会核对是否为当前绑定原号，仅原位续期，不接受换绑新号。保存成功后会使用 3.5 Flash Lite 发送 1 次最小实测请求（消耗极少量该模型额度）；若该模型冷却中或剩余时间不足将跳过测试并保持待验证。提交后输入框会立即清空。',
      }),
      cookieInput,
      el('div', { className: 'member-action-bar' },
        el('div', { className: 'member-action-btns' }, cookieFile, cookiePick, cookieSubmit),
        cookieMsg
      )
    )
  );

  // Prefs box
  const prefRetryMode = el('select', { id: 'prefRetryMode', className: 'select', onchange: onPrefsEdit },
    el('option', { value: 'off', text: '关闭（默认，不自动重试）' }),
    el('option', { value: 'safe', text: '稳妥（建连/签名/断连重试，不含 503）' }),
    el('option', { value: 'aggressive', text: '强力（含 503 拥挤退避重试）' })
  );
  const prefRetryHint = el('small', { id: 'prefRetryHint', className: 'subtle-text' });
  const prefFirstRedrawEnabled = el('input', { id: 'prefFirstRedrawEnabled', type: 'checkbox', checked: true, onchange: onPrefsEdit });
  const prefFirstRedrawHint = el('small', { id: 'prefFirstRedrawHint', className: 'subtle-text' });
  const prefAutoContinueEnabled = el('input', { id: 'prefAutoContinueEnabled', type: 'checkbox', checked: false, onchange: onPrefsEdit });
  const prefAutoContinueHint = el('small', { id: 'prefAutoContinueHint', className: 'subtle-text' });
  const prefInjectEnabled = el('input', { id: 'prefInjectEnabled', type: 'checkbox', onchange: onPrefsEdit });
  const prefInjectHint = el('small', { id: 'prefInjectHint', className: 'subtle-text' });
  const prefInjectPos = el('select', { id: 'prefInjectPos', className: 'select', onchange: onPrefsEdit },
    el('option', { value: 'user_tail', text: '末条用户消息末尾（尽量保持前文不变，推荐）' }),
    el('option', { value: 'system_suffix', text: '系统提示词末尾' }),
    el('option', { value: 'system_prefix', text: '系统提示词开头' })
  );
  const prefInjectSkipNonStream = el('input', { id: 'prefInjectSkipNonStream', type: 'checkbox', checked: true, onchange: onPrefsEdit });
  const prefInjectText = el('textarea', {
    id: 'prefInjectText',
    className: 'textarea mono',
    rows: 5,
    maxlength: '8000',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: '填写想自动追加的自定义提示词（上限 8000 字，仅本人可见、不写入日志或管理员页面；切后台超过 5 分钟会清空输入框，离开前请先保存）。会自动跳过探活、非聊天模型和严格 JSON 输出；末条用户末尾跳过工具回传轮，系统提示词位置在符合条件的工具轮继续生效。',
    oninput: onPrefsEdit,
  });
  const prefInjectCount = el('small', { id: 'prefInjectCount', className: 'muted-text', text: '0 / 8000 字' });
  const prefSave = button('保存偏好', { id: 'prefSave', variant: 'primary', disabled: true, onclick: () => saveMemberPrefs(false) });
  const prefClearInject = button('清空并关闭注入', { id: 'prefClearInject', disabled: true, onclick: () => saveMemberPrefs(true) });
  const prefReload = button('重新读取偏好', { id: 'prefReload', onclick: () => { if (state.session && state.prefsState === 'error') loadMemberPrefs(state.generation); } });
  prefReload.hidden = true;
  const prefMsg = el('small', { id: 'prefMsg', className: 'subtle-text', role: 'status' });

  const prefsBox = el('details', { id: 'prefsBox', className: 'prefs-panel', open: true },
    el('summary', {}, el('span', { text: '请求偏好（静默重试与自定义提示词注入）' }), icon('sparkles', 'sm')),
    el('div', { className: 'prefs-body' },
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '静默重试' }), prefRetryMode),
      prefRetryHint,
      el('label', { className: 'check-row' }, prefFirstRedrawEnabled, el('span', { text: '慢节点首包超时自动重抽（超时未开始思考自动换节点，最多 2 次）' })),
      prefFirstRedrawHint,
      el('label', { className: 'check-row' }, prefAutoContinueEnabled, el('span', { text: '长回复断流自动续写（内存中降为低思考续写与保底提示）' })),
      prefAutoContinueHint,
      el('label', { className: 'check-row' }, prefInjectEnabled, el('span', { text: '启用自定义提示词注入' })),
      prefInjectHint,
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '注入位置' }), prefInjectPos),
      el('label', { className: 'check-row' }, prefInjectSkipNonStream, el('span', { text: '跳过非流式后台请求（避免总结/变量插件误注入）' })),
      prefInjectText,
      prefInjectCount,
      el('div', { className: 'member-action-bar' },
        el('div', { className: 'member-action-btns' }, prefSave, prefClearInject, prefReload),
        prefMsg
      )
    )
  );
  accountSection.append(renewBox, prefsBox);

  const maintSlot = embedded ? null : el('div', { id: 'maintBanner' });
  const bodyChildren = [
    el('div', { className: 'flex-between' },
      el('div', {},
        el('h1', { id: 'heading', className: 'section-heading', style: { fontSize: '22px' }, text: data.group ? groupName(data.group) + ' · 我的用量' : '我的用量' }),
        el('p', { id: 'identity', className: 'subtle-text', text: (user.display_name || user.username || '成员') + ' · #' + user.id + ' · ' + formatDateCST(Date.now()) + ' 更新' })
      )
    ),
    maintSlot,
    congestionBanner(data.congestion, 'congestion'),
    healthBanner,
    tabsBar,
    quotaSection,
    historySection,
    accountSection,
    el('footer', { className: 'muted-text stack-sm', style: { paddingTop: '8px' } },
      el('p', { text: '历史包含曾绑定账号的本人记录。缓存已计入输入，思考已计入输出。未知消耗未计入已确认 Token。' }),
      el('p', { text: '剩余量按社区参考上限减去网关记录估算，未涵盖站外使用。实际可用量和恢复时间以上游为准。' })
    ),
  ];

  if (embedded) {
    root.replaceChildren(el('div', { className: 'stack-md member-quota-stage' }, ...bodyChildren));
  } else {
    const main = el('main', { className: 'member-main' }, ...bodyChildren);
    root.replaceChildren(el('div', { className: 'member-shell' }, topbar, main));
    renderMaintenanceBanner(maintSlot, state.maintenanceStatus, {
      dismissedFinishedMs: state.maintenanceDismissedFinishedMs,
      onRefresh,
      onDismiss: (finishedMs) => {
        state.maintenanceDismissedFinishedMs = finishedMs;
        renderMaintenanceBanner(maintSlot, state.maintenanceStatus, { dismissedFinishedMs: finishedMs });
      },
    });
  }
  updatePrefsHints();
  syncPrefsUi();
}
