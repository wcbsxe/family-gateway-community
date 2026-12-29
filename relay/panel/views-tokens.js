// API Key / Token management view (/api/token/*) + on-demand plaintext reveal (memory only) + client setup guide.

import { icon } from './icons.js';
import * as stateMod from './state.js';
import { state } from './state.js';
import {
  fetchTokens,
  createToken,
  updateToken,
  toggleTokenStatus,
  deleteToken,
  revealTokenKey,
  fetchUserGroups,
} from './api.js';
import {
  el,
  button,
  badge,
  openModal,
  confirmDialog,
  copyText,
  toast,
  emptyState,
  errorBanner,
  formatDateCST,
  MODEL_TITLES,
} from './components.js';

const DEFAULT_PAGE_SIZE = 20;
const PAGE_SIZE_OPTIONS = [20, 50, 100];
const QUOTA_UNIT_DEFAULT = 500000;
const QUICK_MODELS = Object.keys(MODEL_TITLES);
export const NATIVE_KEYS_HREF = '/keys?ui=native';

function isSessionChangedError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.identityChanged === true || err.sessionChanged === true) return true;
  const candidates = [
    err.code,
    err.reason,
    err.data?.code,
    err.data?.reason,
    err.data?.error?.code,
    err.data?.data?.code,
  ];
  return candidates.some((c) => {
    const s = String(c || '').trim().toUpperCase();
    return (
      s === 'SESSION_CHANGED' ||
      s === 'IDENTITY_CHANGED' ||
      s === 'AUTH_IDENTITY_CHANGED' ||
      s === 'SESSION_USER_CHANGED'
    );
  });
}

function normalizeModelLimitList(raw) {
  return String(raw || '')
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(',');
}

/**
 * Computes a minimal edit patch containing ONLY `{ id }` plus fields the user actually modified.
 * Strictly distinguishes: unmodified (omitted), cleared (''), set to 0, and set to false.
 * Never spreads the full original token object or touches unsupported advanced fields.
 */
export function buildTokenEditPatch(original, formValues = {}, dirty = {}, quotaPerUnit = QUOTA_UNIT_DEFAULT, nowMs = Date.now()) {
  const unit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : QUOTA_UNIT_DEFAULT;
  const id = Number(original?.id);
  if (!Number.isFinite(id) || id <= 0) {
    return { ok: false, error: '无效的令牌编号，无法保存。' };
  }
  const patch = { id };
  const changedKeys = [];

  if (dirty.name) {
    const nextName = String(formValues.name ?? '').trim();
    if (!nextName) return { ok: false, error: '请填写令牌名称。' };
    const origName = String(original.name ?? '').trim();
    if (nextName !== origName) {
      patch.name = nextName;
      changedKeys.push('name');
    }
  }

  if (dirty.unlimited_quota) {
    const nextUnlimited = Boolean(formValues.unlimited_quota);
    const origUnlimited = Boolean(original.unlimited_quota);
    if (nextUnlimited !== origUnlimited) {
      patch.unlimited_quota = nextUnlimited;
      changedKeys.push('unlimited_quota');
    }
  }

  // Only recompute remain_quota when user explicitly edited the quota field.
  // Leaving it untouched preserves the backend's exact integer value without 2-decimal rounding loss.
  if (dirty.remain_quota) {
    const rawQuota = formValues.remain_quota;
    const isEmpty = rawQuota === null || rawQuota === undefined || String(rawQuota).trim() === '';
    const usd = Number(rawQuota);
    if (isEmpty || !Number.isFinite(usd) || usd < 0) {
      return { ok: false, error: '请填写有效的非负额度数值（可为 0）。' };
    }
    patch.remain_quota = Math.round(usd * unit);
    changedKeys.push('remain_quota');
  }

  // Preserve exact original expired_time (including seconds or already-expired values) unless user changed it.
  if (dirty.expired_time && formValues.expiryPreset !== 'keep') {
    const preset = String(formValues.expiryPreset || 'never');
    let nextExpired = -1;
    if (preset === 'custom') {
      const ms = Date.parse(String(formValues.expiryCustom || ''));
      if (!Number.isFinite(ms) || ms <= nowMs) {
        return { ok: false, error: '请选择晚于当前时间的有效过期日期。' };
      }
      nextExpired = Math.floor(ms / 1000);
    } else if (preset !== 'never') {
      const days = Number(preset);
      if (!Number.isFinite(days) || days <= 0) {
        return { ok: false, error: '请选择有效的过期时间预设。' };
      }
      nextExpired = Math.floor(nowMs / 1000) + days * 86400;
    }
    if (nextExpired !== Number(original.expired_time ?? -1)) {
      patch.expired_time = nextExpired;
      changedKeys.push('expired_time');
    }
  }

  if (dirty.model_limits_enabled) {
    const nextEnabled = Boolean(formValues.model_limits_enabled);
    const origEnabled = Boolean(original.model_limits_enabled);
    if (nextEnabled !== origEnabled) {
      patch.model_limits_enabled = nextEnabled;
      changedKeys.push('model_limits_enabled');
    }
  }

  // Explicit clearing writes model_limits: ''; untouched leaves it omitted so backend preserves original list.
  if (dirty.model_limits) {
    const nextLimits = normalizeModelLimitList(formValues.model_limits);
    const origLimits = normalizeModelLimitList(original.model_limits);
    if (nextLimits !== origLimits) {
      patch.model_limits = nextLimits;
      changedKeys.push('model_limits');
    }
  }

  if (dirty.group) {
    const nextGroup = String(formValues.group ?? '');
    const origGroup = String(original.group ?? '');
    if (nextGroup !== origGroup) {
      patch.group = nextGroup;
      changedKeys.push('group');
    }
  }

  return { ok: true, patch, changedKeys };
}

const TOKEN_STATUS_META = {
  1: ['已启用', 'ok'],
  2: ['已禁用', 'muted'],
  3: ['已过期', 'warn'],
  4: ['已耗尽', 'err'],
};

export function tokenStatusMeta(status) {
  return TOKEN_STATUS_META[Number(status)] || ['未知状态', 'muted'];
}

export function formatTokenQuota(token, quotaPerUnit = QUOTA_UNIT_DEFAULT) {
  if (!token || typeof token !== 'object') return '—';
  const unit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : QUOTA_UNIT_DEFAULT;
  const usedUsd = (Number(token.used_quota || 0) / unit).toFixed(2);
  if (token.unlimited_quota) {
    return `无限额度 · 已用 $${usedUsd}`;
  }
  const remUsd = (Number(token.remain_quota || 0) / unit).toFixed(2);
  return `剩余 $${remUsd} · 已用 $${usedUsd}`;
}

export function formatTokenExpiry(expiredTime) {
  const ts = Number(expiredTime);
  if (!Number.isFinite(ts) || ts <= 0) return '永不过期';
  return formatDateCST(ts * 1000);
}

export function maskTokenPreview(token) {
  const raw = String(token?.key || '').trim();
  if (!raw || raw.includes('*')) {
    return raw ? (raw.startsWith('sk-') ? raw : `sk-${raw}`) : 'sk-••••••••••••';
  }
  const clean = raw.startsWith('sk-') ? raw.slice(3) : raw;
  if (clean.length <= 8) return 'sk-••••••••';
  return `sk-${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

export function buildClientGuide(origin = '') {
  const safeOrigin = String(origin || '').replace(/\/+$/, '') || 'https://gateway.example.test';
  return {
    openaiBase: `${safeOrigin}/v1`,
    chatEndpoint: `${safeOrigin}/v1/chat/completions`,
    geminiBase: safeOrigin,
    quickModels: QUICK_MODELS.map((id) => ({ id, title: MODEL_TITLES[id] || id })),
  };
}

function getRuntimeOrigin() {
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return window.location.origin;
  }
  return 'https://gateway.example.test';
}

function toDatetimeLocalValue(unixSec) {
  const ts = Number(unixSec);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function captureSessionSnapshot() {
  const s = state.session;
  const rawId = s?.user?.id;
  const numId = Number(rawId);
  const userId = Number.isSafeInteger(numId) && numId > 0 ? numId : null;
  const sid = String(
    state.authSessionId ||
    s?.session?.sid ||
    s?.session_id ||
    s?.sid ||
    ''
  ).trim();
  return {
    generation: state.generation,
    authEpoch: Number(state.authEpoch) || 0,
    userId,
    sid,
  };
}

function isOperationStillLive(opSnap) {
  if (!opSnap) return false;
  const cur = captureSessionSnapshot();
  return (
    cur.generation === opSnap.generation &&
    cur.authEpoch === opSnap.authEpoch &&
    cur.userId === opSnap.userId &&
    cur.sid === opSnap.sid
  );
}

// Determines whether a SESSION_CHANGED error belongs to the current active session (must wipe)
// or to a superseded/stale session (must NOT wipe the new session).
function shouldNotifyIdentityChanged(opSnap) {
  if (!opSnap) return false;
  const cur = captureSessionSnapshot();
  if (cur.generation !== opSnap.generation) return false;
  // Backend D cleared state.session on real AUTH_SESSION_MISMATCH within the same view generation
  if (cur.userId === null) return true;
  if (cur.userId !== opSnap.userId) return false;
  if (cur.authEpoch !== opSnap.authEpoch) return false;
  if (opSnap.sid && cur.sid && cur.sid !== opSnap.sid) return false;
  return true;
}

function isAbortLikeError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

function openTokenFormModal({
  existing = null,
  getGroups = () => [],
  getGroupsState = () => 'loaded',
  onSubscribeGroups = null,
  quotaPerUnit = QUOTA_UNIT_DEFAULT,
  onSaved,
  onIdentityChanged,
  isViewMounted = () => true,
  onModalClosed,
}) {
  const isEdit = Boolean(existing?.id);
  const unit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : QUOTA_UNIT_DEFAULT;
  const origGroup = isEdit ? String(existing?.group || '') : '';
  const hasOriginalExpiry = isEdit && Number(existing.expired_time) > 0;
  const modalSnap = captureSessionSnapshot();

  const dirty = {
    name: false,
    unlimited_quota: false,
    remain_quota: false,
    expired_time: false,
    model_limits_enabled: false,
    model_limits: false,
    group: false,
  };

  const nameInput = el('input', {
    className: 'input',
    type: 'text',
    value: existing?.name || '',
    maxlength: '64',
    placeholder: '例如：SillyTavern 酒馆 / NextChat',
    oninput: () => {
      dirty.name = true;
    },
  });

  const unlimitedChk = el('input', {
    type: 'checkbox',
    checked: isEdit ? Boolean(existing.unlimited_quota) : true,
  });

  const defaultUsd = isEdit ? String(Number(existing.remain_quota || 0) / unit) : '10';
  const quotaInput = el('input', {
    className: 'input tabular',
    type: 'number',
    step: '0.5',
    min: '0',
    value: defaultUsd,
    disabled: unlimitedChk.checked,
    placeholder: '单位：美元等效额度',
    oninput: () => {
      dirty.remain_quota = true;
    },
  });
  unlimitedChk.onchange = () => {
    dirty.unlimited_quota = true;
    quotaInput.disabled = unlimitedChk.checked;
  };

  const expiryPreset = el('select', { className: 'select' },
    hasOriginalExpiry
      ? el('option', { value: 'keep', selected: true, text: `保持原有效期（${formatTokenExpiry(existing.expired_time)}）` })
      : null,
    el('option', { value: 'never', selected: !hasOriginalExpiry, text: '永不过期' }),
    el('option', { value: '7', text: '7 天后过期' }),
    el('option', { value: '30', text: '30 天后过期' }),
    el('option', { value: '90', text: '90 天后过期' }),
    el('option', { value: 'custom', text: '自定义过期时间' })
  );

  const expiryCustom = el('input', {
    className: 'input',
    type: 'datetime-local',
    value: hasOriginalExpiry ? toDatetimeLocalValue(existing.expired_time) : '',
    hidden: true,
    oninput: () => {
      dirty.expired_time = true;
    },
  });
  expiryPreset.onchange = () => {
    dirty.expired_time = expiryPreset.value !== 'keep';
    expiryCustom.hidden = expiryPreset.value !== 'custom';
  };

  const limitChk = el('input', {
    type: 'checkbox',
    checked: Boolean(existing?.model_limits_enabled),
  });
  const limitInput = el('input', {
    className: 'input mono',
    type: 'text',
    value: existing?.model_limits || '',
    disabled: !limitChk.checked,
    placeholder: '逗号分隔，如 gemini-4-neon,gemini-3.8-flash',
    oninput: () => {
      dirty.model_limits = true;
    },
  });
  limitChk.onchange = () => {
    dirty.model_limits_enabled = true;
    limitInput.disabled = !limitChk.checked;
  };

  const groupSel = el('select', {
    className: 'select',
    onchange: () => {
      dirty.group = true;
    },
  });
  const groupHint = el('span', { className: 'muted-text wd-field-hint', hidden: true });

  const renderGroupOptions = () => {
    const groups = Array.isArray(getGroups()) ? getGroups() : [];
    const gState = getGroupsState();
    const prevValue = dirty.group ? String(groupSel.value ?? '') : origGroup;
    const knownKeys = new Set(groups.map((g) => g.key));
    const options = [
      el('option', { value: '', selected: prevValue === '', text: '跟随账号默认分组' }),
    ];

    // Never silently drop the token's existing group when list is loading, failed, or lacks it
    if (origGroup && !knownKeys.has(origGroup)) {
      options.push(
        el('option', {
          value: origGroup,
          selected: prevValue === origGroup,
          text: `${origGroup}（保留原分组）`,
        })
      );
    }

    for (const g of groups) {
      options.push(
        el('option', {
          value: g.key,
          selected: prevValue === g.key,
          text: g.label,
        })
      );
    }

    groupSel.replaceChildren(...options);
    groupSel.value = prevValue;

    if (gState === 'loading') {
      groupHint.hidden = false;
      groupHint.textContent = origGroup
        ? `分组列表加载中，已保留原分组「${origGroup}」。`
        : '分组列表加载中…';
    } else if (gState === 'error') {
      groupHint.hidden = false;
      groupHint.textContent = origGroup
        ? `分组列表加载失败，已保留原分组「${origGroup}」，不会被重置。`
        : '分组列表加载失败，暂不改变分组配置。';
    } else if (origGroup && !knownKeys.has(origGroup)) {
      groupHint.hidden = false;
      groupHint.textContent = `原分组「${origGroup}」不在当前可选列表中，已无损保留。`;
    } else {
      groupHint.hidden = true;
      groupHint.textContent = '';
    }
  };
  renderGroupOptions();

  const unsubscribeGroups = typeof onSubscribeGroups === 'function'
    ? onSubscribeGroups(renderGroupOptions)
    : null;

  const advancedNotice = isEdit
    ? el('div', { className: 'banner banner-info wd-token-adv-box', role: 'note' },
        el('div', { className: 'banner-body' },
          el('div', { className: 'banner-title' }, icon('shield', 'sm'), '高级配置无损保留'),
          el('span', { text: '本界面仅提交您实际修改的字段。IP 白名单、跨组重试、自动分组等高级配置不会被重置，由后端无损保留。' }),
          el('a', { className: 'wd-login-native-link', href: NATIVE_KEYS_HREF },
            el('span', { text: '前往原生令牌页调整高级配置' }),
            icon('external', 'sm')
          )
        )
      )
    : null;

  const errEl = el('div', { className: 'err-text', role: 'alert' });
  let saving = false;
  let modalClosed = false;
  let saveController = null;

  const defaultSaveLabel = isEdit ? '保存修改' : '创建令牌';
  let saveBtn = null;

  const abortPendingSave = () => {
    if (saveController && !saveController.signal.aborted) {
      try {
        saveController.abort(new DOMException('Modal closed', 'AbortError'));
      } catch {
        // ignore abort error
      }
    }
    saveController = null;
  };

  const modalHandle = openModal({
    title: isEdit ? `编辑令牌 · ${existing.name || '#' + existing.id}` : '新建 API 令牌',
    onClose: () => {
      modalClosed = true;
      abortPendingSave();
      if (typeof unsubscribeGroups === 'function') unsubscribeGroups();
      if (typeof onModalClosed === 'function') onModalClosed();
    },
    body: el('div', { className: 'stack-md' },
      el('label', { className: 'field' },
        el('span', { className: 'field-label', text: '令牌名称' }),
        nameInput
      ),
      el('label', { className: 'check-row' },
        unlimitedChk,
        el('span', { text: '设为无限额度（推荐，受家庭组上游周期统一约束）' })
      ),
      el('div', { className: 'form-grid-2' },
        el('label', { className: 'field' },
          el('span', { className: 'field-label', text: '额度上限（美元等效）' }),
          quotaInput
        ),
        el('label', { className: 'field' },
          el('span', { className: 'field-label', text: '令牌分组' }),
          groupSel,
          groupHint
        )
      ),
      el('label', { className: 'field' },
        el('span', { className: 'field-label', text: '有效期' }),
        expiryPreset,
        expiryCustom
      ),
      el('label', { className: 'check-row' },
        limitChk,
        el('span', { text: '限制可调用的模型列表' })
      ),
      el('label', { className: 'field' },
        el('span', { className: 'field-label', text: '允许的模型 ID（逗号分隔）' }),
        limitInput
      ),
      advancedNotice,
      el('p', { className: 'muted-text', text: '提示：令牌明文不会保存在浏览器本地缓存，创建后可通过卡片“查看/复制 Key”按需获取。' }),
      errEl
    ),
    footer: (close) => {
      saveBtn = button(defaultSaveLabel, {
        variant: 'primary',
        icon: 'check',
        onclick: async () => {
          if (saving || modalClosed || !isViewMounted()) return;
          if (!isOperationStillLive(modalSnap)) {
            close();
            return;
          }

          if (isEdit) {
            const built = buildTokenEditPatch(
              existing,
              {
                name: nameInput.value,
                unlimited_quota: unlimitedChk.checked,
                remain_quota: quotaInput.value,
                expiryPreset: expiryPreset.value,
                expiryCustom: expiryCustom.value,
                model_limits_enabled: limitChk.checked,
                model_limits: limitInput.value,
                group: groupSel.value,
              },
              dirty,
              unit
            );
            if (!built.ok) {
              errEl.textContent = built.error;
              return;
            }
            if (!built.changedKeys.length) {
              toast('未检测到字段修改', 'info', 1800);
              close();
              return;
            }

            const opSnap = captureSessionSnapshot();
            const ctrl = new AbortController();
            saveController = ctrl;
            saving = true;
            saveBtn.disabled = true;
            saveBtn.replaceChildren(icon('clock', 'sm'), '保存中…');
            errEl.textContent = '';
            try {
              await updateToken(built.patch, ctrl.signal);
              if (modalClosed || ctrl.signal.aborted || !isViewMounted() || !isOperationStillLive(opSnap)) {
                if (!modalClosed) close();
                return;
              }
              toast('令牌配置已无损更新', 'ok');
              close();
              if (typeof onSaved === 'function') await onSaved();
            } catch (err) {
              if (isAbortLikeError(err, ctrl.signal) || modalClosed) {
                return;
              }
              if (isSessionChangedError(err)) {
                if (isViewMounted() && shouldNotifyIdentityChanged(opSnap)) {
                  close();
                  if (typeof onIdentityChanged === 'function') onIdentityChanged(err, '', opSnap);
                }
                return;
              }
              if (!isViewMounted() || !isOperationStillLive(opSnap)) {
                close();
                return;
              }
              errEl.textContent = err?.message || '保存失败，请稍后重试。';
            } finally {
              if (saveController === ctrl) saveController = null;
              saving = false;
              if (saveBtn && !modalClosed) {
                saveBtn.disabled = false;
                saveBtn.replaceChildren(icon('check', 'sm'), defaultSaveLabel);
              }
            }
            return;
          }

          // Create flow
          const name = String(nameInput.value || '').trim();
          if (!name) {
            errEl.textContent = '请填写令牌名称。';
            nameInput.focus?.();
            return;
          }

          let expiredTime = -1;
          if (expiryPreset.value === 'custom') {
            const ms = Date.parse(expiryCustom.value);
            if (!Number.isFinite(ms) || ms <= Date.now()) {
              errEl.textContent = '请选择晚于当前时间的有效过期日期。';
              return;
            }
            expiredTime = Math.floor(ms / 1000);
          } else if (expiryPreset.value !== 'never') {
            expiredTime = Math.floor(Date.now() / 1000) + Number(expiryPreset.value) * 86400;
          }

          const unlimited = Boolean(unlimitedChk.checked);
          let remainQuota = 0;
          if (!unlimited) {
            const usd = Number(quotaInput.value);
            if (!Number.isFinite(usd) || usd < 0) {
              errEl.textContent = '请填写有效的非负额度数值。';
              return;
            }
            remainQuota = Math.round(usd * unit);
          }

          const payload = {
            name,
            unlimited_quota: unlimited,
            remain_quota: remainQuota,
            expired_time: expiredTime,
            model_limits_enabled: Boolean(limitChk.checked),
            model_limits: limitChk.checked ? normalizeModelLimitList(limitInput.value) : '',
            group: groupSel.value || '',
          };

          const opSnap = captureSessionSnapshot();
          const ctrl = new AbortController();
          saveController = ctrl;
          saving = true;
          saveBtn.disabled = true;
          saveBtn.replaceChildren(icon('clock', 'sm'), '创建中…');
          errEl.textContent = '';
          try {
            await createToken(payload, ctrl.signal);
            if (modalClosed || ctrl.signal.aborted || !isViewMounted() || !isOperationStillLive(opSnap)) {
              if (!modalClosed) close();
              return;
            }
            toast('新令牌已创建', 'ok');
            close();
            if (typeof onSaved === 'function') await onSaved();
          } catch (err) {
            if (isAbortLikeError(err, ctrl.signal) || modalClosed) {
              return;
            }
            if (isSessionChangedError(err)) {
              if (isViewMounted() && shouldNotifyIdentityChanged(opSnap)) {
                close();
                if (typeof onIdentityChanged === 'function') onIdentityChanged(err, '', opSnap);
              }
              return;
            }
            if (!isViewMounted() || !isOperationStillLive(opSnap)) {
              close();
              return;
            }
            errEl.textContent = err?.message || '保存失败，请稍后重试。';
          } finally {
            if (saveController === ctrl) saveController = null;
            saving = false;
            if (saveBtn && !modalClosed) {
              saveBtn.disabled = false;
              saveBtn.replaceChildren(icon('check', 'sm'), defaultSaveLabel);
            }
          }
        },
      });
      return [button('取消', { onclick: close }), saveBtn];
    },
  });
  return modalHandle;
}

function renderClientGuideCard(guide, admin) {
  const copyRow = (label, value, desc) =>
    el('div', { className: 'wd-code-row' },
      el('div', { className: 'wd-code-meta' },
        el('span', { className: 'field-label', text: label }),
        el('code', { className: 'mono wd-code-val', text: value }),
        desc ? el('span', { className: 'muted-text', text: desc }) : null
      ),
      button('复制', {
        size: 'sm',
        icon: 'copy',
        onclick: () => copyText(value, `已复制 ${label}`),
      })
    );

  return el('section', { className: 'glass-card card-pad stack-md wd-guide-card', 'aria-label': '客户端接入指引' },
    el('div', { className: 'card-title-row' },
      el('h2', { className: 'card-title' }, icon('terminal', 'sm'), '客户端接入指引'),
      badge('OpenAI / Gemini 双协议', 'info')
    ),
    admin
      ? el('div', { className: 'banner banner-info' },
          el('div', { className: 'banner-body' },
            el('div', { className: 'banner-title' }, icon('info', 'sm'), '管理员接入说明'),
            el('span', { text: '生产管理员账号不分配上游生成槽位，如需测试对话请使用普通成员账号对应的令牌。' })
          )
        )
      : null,
    el('div', { className: 'grid-2 wd-guide-grid' },
      copyRow('OpenAI 兼容 Base URL', guide.openaiBase, '适用于 SillyTavern、NextChat、Cherry Studio 及各类 OpenAI SDK'),
      copyRow('Gemini 原生 Base URL', guide.geminiBase, '原生协议路径为 /v1beta/models/{model}:streamGenerateContent')
    ),
    el('div', { className: 'stack-xs' },
      el('span', { className: 'field-label', text: '常用模型 ID（点击一键复制）' }),
      el('div', { className: 'filter-pills wd-guide-models' },
        ...guide.quickModels.map((m) =>
          el('button', {
            type: 'button',
            className: 'pill-btn mono wd-model-chip',
            title: `点击复制 ${m.id}`,
            onclick: () => copyText(m.id, `已复制模型 ID：${m.id}`),
          },
            el('span', { text: m.id }),
            icon('copy', 'sm')
          )
        )
      )
    ),
    el('p', {
      className: 'muted-text',
      text: '配置方式：在客户端填入上方 Base URL 与本页生成的 sk-... 令牌即可使用。请勿将令牌原样发至群聊或公开截图。',
    })
  );
}

export function renderTokensView(container, { admin = false, user = null, onOpenPlayground, onRefresh, onIdentityChanged } = {}) {
  if (!container) return () => {};
  const gen = state.generation;
  const quotaPerUnit = Number(state.siteStatus?.quota_per_unit || QUOTA_UNIT_DEFAULT);

  let mounted = true;
  let activeModalHandle = null;
  const viewSnap = captureSessionSnapshot();
  let page = 0;
  let pageSize = DEFAULT_PAGE_SIZE;
  let keyword = '';
  let statusFilter = 'all'; // 'all' | 'enabled' | 'disabled' | 'inactive'
  let loadSeq = 0;
  let trySeq = 0;
  let lastLoadedCount = 0;
  const revealSeqMap = new Map();
  let groups = [];
  let groupsState = 'loading'; // 'loading' | 'loaded' | 'error'
  const groupListeners = new Set();
  const visibleIds = new Set();

  const isLive = () => mounted && gen === state.generation && isOperationStillLive(viewSnap);
  const notifyGroups = () => {
    for (const fn of groupListeners) {
      try { fn(); } catch { /* ignore */ }
    }
  };
  const subscribeGroups = (fn) => {
    groupListeners.add(fn);
    return () => groupListeners.delete(fn);
  };
  const openModalWithCtx = (existing = null) => {
    let handle = null;
    handle = openTokenFormModal({
      existing,
      getGroups: () => groups,
      getGroupsState: () => groupsState,
      onSubscribeGroups: subscribeGroups,
      quotaPerUnit,
      onSaved: () => loadList(false),
      onIdentityChanged,
      isViewMounted: () => mounted,
      onModalClosed: () => {
        if (activeModalHandle === handle) activeModalHandle = null;
      },
    });
    activeModalHandle = handle;
    return handle;
  };

  const listWrap = el('div', { className: 'stack-md' });
  const paginationWrap = el('div', { className: 'wd-pagination' });
  const countEl = el('span', { className: 'subtle-text tabular' });

  const searchInput = el('input', {
    type: 'search',
    className: 'input',
    placeholder: '搜索令牌名称…',
    'aria-label': '搜索令牌名称',
    onkeydown: (ev) => {
      if (ev.key === 'Enter') {
        keyword = String(searchInput.value || '').trim();
        page = 0;
        loadList(false);
      }
    },
  });

  const sizeSelect = el('select', {
    className: 'select wd-tokens-size-select',
    'aria-label': '每页条数',
    onchange: () => {
      pageSize = Number(sizeSelect.value) || DEFAULT_PAGE_SIZE;
      page = 0;
      loadList(false);
    },
  },
    ...PAGE_SIZE_OPTIONS.map((n) =>
      el('option', { value: String(n), selected: n === pageSize, text: `每页 ${n} 条` })
    )
  );

  const filterButtons = new Map();
  const setFilter = (next) => {
    statusFilter = next;
    for (const [k, btn] of filterButtons) {
      btn.classList.toggle('active', k === next);
      btn.setAttribute('aria-pressed', String(k === next));
    }
    paintList();
  };

  const renderSkeleton = () => {
    listWrap.replaceChildren(
      el('div', { className: 'glass-card card-pad stack-sm' },
        el('div', { className: 'skeleton' }),
        el('div', { className: 'skeleton' }),
        el('div', { className: 'skeleton' })
      )
    );
  };

  const getOrRevealKey = async (tokenId, triggerBtn) => {
    const id = Number(tokenId);
    const seq = (revealSeqMap.get(id) || 0) + 1;
    revealSeqMap.set(id, seq);
    const cached = state.revealedKeys.get(id);
    if (cached) return { ok: true, sk: cached, stale: false };
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const sk = await revealTokenKey(id);
      if (!isLive() || revealSeqMap.get(id) !== seq) {
        return { ok: false, sk: '', stale: true };
      }
      return { ok: Boolean(sk), sk, stale: false };
    } finally {
      if (triggerBtn && isLive()) triggerBtn.disabled = false;
    }
  };

  const paintList = () => {
    if (!isLive()) return;
    const data = state.tokensData;
    if (!data) return;
    const allItems = Array.isArray(data.items) ? data.items : [];
    lastLoadedCount = allItems.length;
    const filtered = allItems.filter((tok) => {
      const st = Number(tok.status);
      if (statusFilter === 'enabled') return st === 1;
      if (statusFilter === 'disabled') return st === 2;
      if (statusFilter === 'inactive') return st === 3 || st === 4;
      return true;
    });

    const total = Number.isFinite(Number(data.total)) ? Number(data.total) : allItems.length;
    countEl.textContent = `共 ${total} 个令牌 · 当前显示 ${filtered.length} 个`;

    if (!filtered.length) {
      listWrap.replaceChildren(
        el('div', { className: 'glass-card card-pad' },
          emptyState(
            allItems.length ? '当前筛选条件下没有令牌' : '还没有创建 API 令牌',
            allItems.length
              ? '尝试清空搜索词或切换状态筛选。'
              : '创建一个新的 API Key 即可接入客户端或在演练场体验。',
            allItems.length
              ? null
              : button('立即新建令牌', {
                  variant: 'primary',
                  icon: 'plus',
                  onclick: () => openModalWithCtx(null),
                })
          )
        )
      );
    } else {
      const grid = el('div', { className: 'wd-tokens-grid' });
      for (const tok of filtered) {
        const id = Number(tok.id);
        const [stLabel, stTone] = tokenStatusMeta(tok.status);
        const isEnabled = Number(tok.status) === 1;
        const revealed = visibleIds.has(id) ? state.revealedKeys.get(id) : '';

        const keyTextEl = el('code', {
          className: 'mono wd-token-key-text',
          text: revealed || maskTokenPreview(tok),
        });

        const revealBtn = button(revealed ? '隐藏' : '查看 Key', {
          size: 'sm',
          variant: 'ghost',
          icon: revealed ? 'eyeOff' : 'eye',
          onclick: async () => {
            if (!isLive()) return;
            if (visibleIds.has(id)) {
              visibleIds.delete(id);
              paintList();
              return;
            }
            const opSnap = captureSessionSnapshot();
            try {
              const res = await getOrRevealKey(id, revealBtn);
              if (!isLive() || res.stale || !isOperationStillLive(opSnap)) return;
              if (res.ok && res.sk) {
                visibleIds.add(id);
                paintList();
              }
            } catch (err) {
              if (isSessionChangedError(err)) {
                if (mounted && shouldNotifyIdentityChanged(opSnap) && typeof onIdentityChanged === 'function') {
                  onIdentityChanged(err, '', opSnap);
                }
                return;
              }
              if (!isLive() || !isOperationStillLive(opSnap)) return;
              toast(err?.message || '获取令牌明文失败', 'err');
            }
          },
        });

        const copyBtn = button('复制 Key', {
          size: 'sm',
          variant: 'primary',
          icon: 'copy',
          onclick: async () => {
            if (!isLive()) return;
            const opSnap = captureSessionSnapshot();
            try {
              const res = await getOrRevealKey(id, copyBtn);
              if (!isLive() || res.stale || !res.ok || !isOperationStillLive(opSnap)) return;
              await copyText(res.sk, '已复制 API Key，请勿分享到公开群聊');
            } catch (err) {
              if (isSessionChangedError(err)) {
                if (mounted && shouldNotifyIdentityChanged(opSnap) && typeof onIdentityChanged === 'function') {
                  onIdentityChanged(err, '', opSnap);
                }
                return;
              }
              if (!isLive() || !isOperationStillLive(opSnap)) return;
              toast(err?.message || '无法复制令牌明文', 'err');
            }
          },
        });

        const tryBtn = typeof onOpenPlayground === 'function' && isEnabled
          ? button('演练场试用', {
              size: 'sm',
              icon: 'playground',
              onclick: async () => {
                if (!isLive()) return;
                const currentTry = ++trySeq;
                const opSnap = captureSessionSnapshot();
                try {
                  const res = await getOrRevealKey(id, tryBtn);
                  // Last click wins; stale responses after leaving view or switching identity never mutate state
                  if (!isLive() || res.stale || currentTry !== trySeq || !res.ok || !isOperationStillLive(opSnap)) return;
                  state.playgroundKey = res.sk;
                  onOpenPlayground(tok, res.sk);
                } catch (err) {
                  if (currentTry !== trySeq) return;
                  if (isSessionChangedError(err)) {
                    if (mounted && shouldNotifyIdentityChanged(opSnap) && typeof onIdentityChanged === 'function') {
                      onIdentityChanged(err, '', opSnap);
                    }
                    return;
                  }
                  if (!isLive() || !isOperationStillLive(opSnap)) return;
                  toast(err?.message || '获取令牌失败，无法载入演练场', 'err');
                }
              },
            })
          : null;

        const toggleBtn = button(isEnabled ? '禁用' : '启用', {
          size: 'sm',
          icon: isEnabled ? 'pause' : 'play',
          onclick: async () => {
            if (!isLive()) return;
            const opSnap = captureSessionSnapshot();
            toggleBtn.disabled = true;
            try {
              await toggleTokenStatus(id, isEnabled ? 2 : 1);
              if (!isLive() || !isOperationStillLive(opSnap)) return;
              toast(isEnabled ? '已禁用该令牌' : '已重新启用该令牌', 'ok');
              await loadList(false);
            } catch (err) {
              if (isSessionChangedError(err)) {
                if (mounted && shouldNotifyIdentityChanged(opSnap) && typeof onIdentityChanged === 'function') {
                  onIdentityChanged(err, '', opSnap);
                }
                return;
              }
              if (!isLive() || !isOperationStillLive(opSnap)) return;
              toast(err?.message || '更新令牌状态失败', 'err');
              toggleBtn.disabled = false;
            }
          },
        });

        const editBtn = button('编辑', {
          size: 'sm',
          icon: 'edit',
          onclick: () => openModalWithCtx(tok),
        });

        const delBtn = button('删除', {
          size: 'sm',
          variant: 'danger',
          icon: 'trash',
          onclick: async () => {
            if (!isLive()) return;
            const ok = await confirmDialog({
              title: '删除 API 令牌',
              message: `确认永久删除令牌「${tok.name || '#' + id}」？删除后使用该令牌的客户端将立即失效。`,
              confirmText: '确认删除',
              danger: true,
            });
            if (!ok || !isLive()) return;
            const opSnap = captureSessionSnapshot();
            try {
              await deleteToken(id);
              if (!isLive() || !isOperationStillLive(opSnap)) return;
              if (typeof stateMod.clearRevealedKeys === 'function') {
                try { stateMod.clearRevealedKeys(id); } catch { /* ignore */ }
              } else {
                state.revealedKeys.delete(id);
              }
              visibleIds.delete(id);
              // Step back a page when deleting the last item on a non-first page
              if (lastLoadedCount <= 1 && page > 0) {
                page = Math.max(0, page - 1);
              }
              toast('令牌已删除', 'ok');
              await loadList(false);
            } catch (err) {
              if (isSessionChangedError(err)) {
                if (mounted && shouldNotifyIdentityChanged(opSnap) && typeof onIdentityChanged === 'function') {
                  onIdentityChanged(err, '', opSnap);
                }
                return;
              }
              if (!isLive() || !isOperationStillLive(opSnap)) return;
              toast(err?.message || '删除令牌失败', 'err');
            }
          },
        });

        const card = el('article', { className: 'glass-card card-pad stack-sm wd-token-card' },
          el('div', { className: 'wd-token-head' },
            el('div', { className: 'wd-token-title-wrap' },
              el('h3', { className: 'card-title wd-token-name', text: tok.name || `未命名令牌 #${id}` }),
              badge(stLabel, stTone, true),
              tok.group ? badge(`分组: ${tok.group}`, 'info') : null
            ),
            el('span', { className: 'muted-text mono', text: `#${id}` })
          ),
          el('div', { className: 'wd-token-keybar' },
            keyTextEl,
            el('div', { className: 'wd-token-key-btns' }, revealBtn, copyBtn)
          ),
          el('div', { className: 'wd-token-meta' },
            el('span', { className: 'chip', text: formatTokenQuota(tok, quotaPerUnit) }),
            el('span', { className: 'chip', text: `有效期：${formatTokenExpiry(tok.expired_time)}` }),
            tok.accessed_time > 0
              ? el('span', { className: 'chip', text: `最近使用：${formatDateCST(tok.accessed_time * 1000)}` })
              : null,
            tok.model_limits_enabled && tok.model_limits
              ? el('span', { className: 'chip mono', text: `限模型：${tok.model_limits}` })
              : null
          ),
          el('div', { className: 'divider' }),
          el('div', { className: 'wd-token-actions' },
            tryBtn,
            toggleBtn,
            editBtn,
            delBtn
          )
        );
        grid.append(card);
      }
      listWrap.replaceChildren(grid);
    }

    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (totalPages > 1) {
      paginationWrap.hidden = false;
      paginationWrap.replaceChildren(
        button('上一页', {
          size: 'sm',
          disabled: page <= 0,
          onclick: () => {
            if (page > 0) {
              page -= 1;
              loadList(false);
            }
          },
        }),
        el('span', { className: 'subtle-text tabular', text: `第 ${page + 1} / ${totalPages} 页 · 共 ${total} 条` }),
        button('下一页', {
          size: 'sm',
          disabled: page + 1 >= totalPages,
          onclick: () => {
            if (page + 1 < totalPages) {
              page += 1;
              loadList(false);
            }
          },
        })
      );
    } else {
      paginationWrap.hidden = true;
      paginationWrap.replaceChildren();
    }
  };

  const loadList = async (clamped = false) => {
    const seq = ++loadSeq;
    const opSnap = captureSessionSnapshot();
    renderSkeleton();
    try {
      const res = await fetchTokens({ page, size: pageSize, keyword });
      if (!isLive() || seq !== loadSeq || !isOperationStillLive(opSnap)) return;
      const items = Array.isArray(res?.items) ? res.items : [];
      const total = Number.isFinite(Number(res?.total)) ? Number(res.total) : items.length;
      if (!clamped && items.length === 0 && page > 0 && total > 0) {
        page = Math.max(0, Math.ceil(total / pageSize) - 1);
        return loadList(true);
      }
      state.tokensData = res;
      paintList();
    } catch (err) {
      if (seq !== loadSeq) return;
      if (isSessionChangedError(err)) {
        if (mounted && shouldNotifyIdentityChanged(opSnap) && typeof onIdentityChanged === 'function') {
          onIdentityChanged(err, '', opSnap);
        }
        return;
      }
      if (!isLive() || !isOperationStillLive(opSnap)) return;
      listWrap.replaceChildren(errorBanner(err?.message || '读取令牌列表失败', () => loadList(false)));
      paginationWrap.hidden = true;
      paginationWrap.replaceChildren();
    }
  };

  const header = el('div', { className: 'wd-page-head' },
    el('div', { className: 'stack-xs' },
      el('h1', { className: 'section-heading', text: '令牌管理（API Key）' }),
      el('p', { className: 'subtle-text', text: '管理您的 API 访问密钥；明文仅按需拉取并暂存在内存，退出或切后台超期自动销毁。' })
    ),
    el('div', { className: 'flex-row wd-page-actions' },
      button('新建令牌', {
        variant: 'primary',
        icon: 'plus',
        onclick: () => openModalWithCtx(null),
      }),
      button('刷新', {
        icon: 'refresh',
        onclick: async () => {
          await loadList(false);
          if (isLive() && typeof onRefresh === 'function') onRefresh();
        },
      })
    )
  );

  const toolbar = el('div', { className: 'glass-card card-pad-sm wd-toolbar' },
    el('div', { className: 'wd-toolbar-search' },
      el('div', { className: 'search-box' }, icon('search', 'sm'), searchInput),
      button('搜索', {
        size: 'sm',
        onclick: () => {
          keyword = String(searchInput.value || '').trim();
          page = 0;
          loadList(false);
        },
      })
    ),
    el('div', { className: 'filter-pills', role: 'group', 'aria-label': '令牌状态筛选' },
      ...[
        ['all', '全部'],
        ['enabled', '已启用'],
        ['disabled', '已禁用'],
        ['inactive', '过期/耗尽'],
      ].map(([k, lbl]) => {
        const btn = el('button', {
          type: 'button',
          className: 'pill-btn' + (k === statusFilter ? ' active' : ''),
          'aria-pressed': String(k === statusFilter),
          text: lbl,
          onclick: () => setFilter(k),
        });
        filterButtons.set(k, btn);
        return btn;
      })
    ),
    el('div', { className: 'flex-row wd-tokens-toolbar-meta' }, sizeSelect, countEl)
  );

  const guideCard = renderClientGuideCard(buildClientGuide(getRuntimeOrigin()), admin && Number(user?.id) === 1);

  container.replaceChildren(
    el('div', { className: 'stack-lg wd-tokens-page' },
      header,
      toolbar,
      listWrap,
      paginationWrap,
      guideCard
    )
  );

  const groupsSnap = captureSessionSnapshot();
  fetchUserGroups()
    .then((data) => {
      if (!isLive() || !isOperationStillLive(groupsSnap)) return;
      if (data && typeof data === 'object') {
        groups = Object.entries(data).map(([k, v]) => ({
          key: k,
          label: typeof v === 'string' ? `${k}（${v}）` : (v?.desc ? `${k}（${v.desc}）` : k),
        }));
        groupsState = 'loaded';
      } else {
        groupsState = 'error';
      }
      notifyGroups();
    })
    .catch((err) => {
      if (isSessionChangedError(err)) {
        if (mounted && shouldNotifyIdentityChanged(groupsSnap) && typeof onIdentityChanged === 'function') {
          onIdentityChanged(err, '', groupsSnap);
        }
        return;
      }
      if (!isLive() || !isOperationStillLive(groupsSnap)) return;
      groupsState = 'error';
      notifyGroups();
    });

  if (state.tokensData && !keyword) {
    paintList();
  }
  loadList(false);

  return () => {
    mounted = false;
    activeModalHandle?.close?.();
    activeModalHandle = null;
    groupListeners.clear();
  };
}
