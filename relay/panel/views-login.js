// WhiteDragon frosted-glass login view with A2 emblem, /api/user/login, and automatic /sign-in?ui=native fallback.

import { icon, brandLogo } from './icons.js';
import * as stateMod from './state.js';
import { state, broadcastAuthEvent } from './state.js';
import { fetchSiteStatus, loginNewApi, refreshAuthSession } from './api.js';
import { el, button, badge, toast } from './components.js';

export const NATIVE_SIGNIN_HREF = '/sign-in?ui=native';

const METHOD_LABELS = {
  totp: '动态口令（TOTP）',
  otp: '动态验证码',
  email: '邮箱验证码',
  passkey: 'Passkey 通行密钥',
  webauthn: 'WebAuthn 设备验证',
  sms: '短信验证码',
  backup_code: '备用恢复码',
  recovery_code: '备用恢复码',
  password: '密码确认',
};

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

function formatChallengeMethods(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const d = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  const rawList = Array.isArray(d.methods) ? d.methods : (Array.isArray(payload.methods) ? payload.methods : []);
  const labels = [];
  const seen = new Set();
  for (const item of rawList) {
    const key = (typeof item === 'string' ? item : (item?.type || item?.method || '')).toLowerCase().trim();
    const mapped = METHOD_LABELS[key];
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      labels.push(mapped);
    }
  }
  return labels.join(' / ');
}

const OAUTH_STATUS_KEYS = [
  'github_oauth',
  'oidc_enabled',
  'wechat_login',
  'linuxdo_oauth',
  'telegram_oauth',
  'discord_oauth',
  'google_oauth',
  'lark_client_id',
];

export function detectNativeLoginReasons(status) {
  if (!status || typeof status !== 'object') {
    return { mustFallback: false, suggestNative: false, reasons: [] };
  }
  const reasons = [];
  let mustFallback = false;

  if (status.password_login_enabled === false) {
    mustFallback = true;
    reasons.push('站点当前未开放账密直登');
  }
  if (status.turnstile_check) {
    mustFallback = true;
    reasons.push('站点已开启 Turnstile 人机验证');
  }
  if (status.password_login_encryption_enabled) {
    mustFallback = true;
    reasons.push('站点已开启登录密码前端加密');
  }
  if (status.passkey_login || status.passkey_enabled) {
    reasons.push('站点支持 Passkey 通行密钥登录');
  }
  const hasOAuth = OAUTH_STATUS_KEYS.some((k) => Boolean(status[k]));
  if (hasOAuth) {
    reasons.push('站点提供第三方 OAuth 登录');
  }

  return {
    mustFallback,
    suggestNative: mustFallback || reasons.length > 0,
    reasons,
  };
}

export function isVerificationChallenge(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const d = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  if (
    d.require_verification === true ||
    payload.require_verification === true ||
    d.verification_required === true ||
    payload.verification_required === true ||
    Boolean(d.flow_token) ||
    Boolean(payload.flow_token) ||
    (Array.isArray(d.methods) && d.methods.length > 0 && d.require_verification !== false) ||
    (Array.isArray(payload.methods) && payload.methods.length > 0 && payload.require_verification !== false) ||
    d.require_2fa === true ||
    d.two_fa_required === true ||
    d.totp_required === true ||
    d.need_2fa === true ||
    d.mfa_required === true
  ) {
    return true;
  }
  const msg = String(payload.message || d.message || payload.error || '');
  return /2fa|totp|mfa|otp|require_verification|extra\s+verification|二步|两步|二次验证|双因素|动态口令|额外验证|authenticator/i.test(msg);
}

export const isTwoFactorResult = isVerificationChallenge;

function formatLoginError(err) {
  const status = Number(err?.status || 0);
  const rawMsg = String(err?.message || '').trim();
  if (status === 429) return '尝试次数过多，请稍候片刻再试。';
  if (status === 502 || status === 503 || status === 504) {
    return '网关或上游服务暂不可用（可能处于维护中），请稍后重试。';
  }
  if (rawMsg && !/^HTTP\s+\d+$/i.test(rawMsg) && !/Failed to fetch/i.test(rawMsg)) {
    return rawMsg;
  }
  if (status === 401 || status === 400) return '用户名或密码不正确，请检查后重试。';
  return '网络请求异常，请检查连接后重试。';
}

function buildFallbackBanner(title, desc, tone = 'info') {
  return el('div', { className: `banner banner-${tone} wd-login-fallback`, role: 'status' },
    el('div', { className: 'banner-body' },
      el('div', { className: 'banner-title' },
        icon(tone === 'warn' ? 'alert' : 'info', 'sm'),
        el('span', { text: title })
      ),
      el('span', { text: desc })
    ),
    el('a', { className: 'btn btn-primary btn-sm wd-login-native-btn', href: NATIVE_SIGNIN_HREF },
      el('span', { text: '原生登录页' }),
      icon('external', 'sm')
    )
  );
}

export function renderLoginView(
  container,
  {
    onLoginSuccess,
    onToggleTheme,
    onReplayIntro,
    onIdentityChanged,
    onReconfirmSession,
    siteStatus = null,
    notice = '',
    noticeTone = 'info',
  } = {}
) {
  if (!container) return () => {};
  const gen = state.generation;
  let mounted = true;
  let activeStatus = siteStatus || state.siteStatus || null;
  let submitting = false;
  let showPassword = false;

  const isLive = () => mounted && gen === state.generation;

  const fallbackSlot = el('div', { className: 'wd-login-slot' });
  const errorBox = el('div', {
    id: 'loginError',
    className: 'banner banner-err wd-login-error',
    role: 'alert',
    hidden: true,
  });

  const userInput = el('input', {
    id: 'loginUsername',
    name: 'username',
    type: 'text',
    className: 'input wd-login-input',
    autocomplete: 'username',
    spellcheck: 'false',
    placeholder: '请输入 New API 用户名',
    required: true,
  });

  const passInput = el('input', {
    id: 'loginPassword',
    name: 'password',
    type: 'password',
    className: 'input wd-login-input wd-login-pass-input',
    autocomplete: 'current-password',
    spellcheck: 'false',
    placeholder: '请输入密码',
    required: true,
  });

  const togglePassBtn = button('显示密码', {
    icon: 'eye',
    iconOnly: true,
    variant: 'ghost',
    size: 'sm',
    className: 'wd-login-eye-btn',
    onclick: () => {
      showPassword = !showPassword;
      passInput.type = showPassword ? 'text' : 'password';
      togglePassBtn.setAttribute('aria-label', showPassword ? '隐藏密码' : '显示密码');
      togglePassBtn.title = showPassword ? '隐藏密码' : '显示密码';
      togglePassBtn.replaceChildren(icon(showPassword ? 'eyeOff' : 'eye', 'sm'));
    },
  });

  const submitBtn = button('登录白龙控制台', {
    id: 'loginSubmit',
    type: 'submit',
    variant: 'primary',
    icon: 'lock',
    className: 'wd-login-submit',
  });

  const showError = (msg) => {
    if (!msg) {
      errorBox.hidden = true;
      errorBox.replaceChildren();
      return;
    }
    errorBox.hidden = false;
    errorBox.replaceChildren(
      el('div', { className: 'banner-body' },
        el('div', { className: 'banner-title' }, icon('alert', 'sm'), '无法完成登录'),
        el('span', { text: msg })
      )
    );
  };

  const applyStatusUi = (st) => {
    activeStatus = st || activeStatus;
    const info = detectNativeLoginReasons(activeStatus);
    if (info.suggestNative) {
      const title = info.mustFallback ? '需使用原生登录页完成验证' : '支持更多登录方式';
      const desc = info.reasons.join('、') + '。点击右侧按钮可直达原生 New API 登录页。';
      fallbackSlot.replaceChildren(buildFallbackBanner(title, desc, info.mustFallback ? 'warn' : 'info'));
    } else {
      fallbackSlot.replaceChildren();
    }
    const locked = Boolean(info.mustFallback);
    userInput.disabled = locked || submitting;
    passInput.disabled = locked || submitting;
    submitBtn.disabled = locked || submitting;
  };

  const showVerificationChallenge = (challengePayload) => {
    passInput.value = '';
    // Ensure a partial challenge response never leaves an unverified session in memory
    if (state.session && !state.session.access_token) {
      state.session = null;
    }
    const methodText = formatChallengeMethods(challengePayload);
    const desc = methodText
      ? `当前账号需要完成额外的安全验证（支持：${methodText}）。出于安全考虑，请前往原生登录页完成验证。`
      : '当前账号需要完成额外的安全验证。出于安全考虑，本页不会缓存或展示验证令牌，请前往原生登录页完成验证。';
    fallbackSlot.replaceChildren(
      buildFallbackBanner('需要额外的安全验证', desc, 'warn')
    );
    showError('请点击上方“原生登录页”完成额外安全验证。');
  };

  const handleSubmit = async (ev) => {
    ev?.preventDefault?.();
    if (submitting || !isLive()) return;
    const info = detectNativeLoginReasons(activeStatus);
    if (info.mustFallback) {
      showError('当前站点配置了人机验证或前端加密，请点击上方“原生登录页”完成登录。');
      return;
    }
    const username = String(userInput.value || '').trim();
    const password = String(passInput.value || '');
    if (!username) {
      showError('请输入用户名。');
      userInput.focus?.();
      return;
    }
    if (!password) {
      showError('请输入密码。');
      passInput.focus?.();
      return;
    }

    showError('');
    submitting = true;
    userInput.disabled = true;
    passInput.disabled = true;
    submitBtn.disabled = true;
    submitBtn.replaceChildren(icon('clock', 'sm'), '正在验证身份…');

    try {
      const res = await loginNewApi({ username, password });
      if (!isLive()) return;

      if (isVerificationChallenge(res)) {
        // Hard stop: never broadcast login, never refresh session, never expose flow_token
        showVerificationChallenge(res);
        return;
      }

      passInput.value = '';
      if (!state.session) {
        await refreshAuthSession(gen);
        if (!isLive()) return;
      }
      if (!state.session?.access_token || !state.session?.user?.id) {
        showError('未能确认登录会话，请重试或前往原生登录页。');
        return;
      }
      // Single canonical login broadcast (app.js onLoginSuccess must NOT duplicate it)
      broadcastAuthEvent('login');
      toast('登录成功，正在进入白龙控制台', 'ok', 2200);
      if (typeof onLoginSuccess === 'function') {
        await onLoginSuccess(res);
      }
    } catch (err) {
      if (!isLive()) return;
      if (isSessionChangedError(err)) {
        passInput.value = '';
        if (typeof onIdentityChanged === 'function') {
          onIdentityChanged(err);
          return;
        }
        stateMod.clearSensitiveCache?.();
        showError('检测到登录身份发生变化，请重新登录。');
        return;
      }
      if (isVerificationChallenge(err) || isVerificationChallenge(err?.data)) {
        showVerificationChallenge(err?.data || err);
      } else if (/turnstile|captcha|encrypt|加密|人机/i.test(String(err?.message || ''))) {
        fallbackSlot.replaceChildren(
          buildFallbackBanner(
            '需在原生登录页完成安全校验',
            '服务端要求额外的验证步骤，请使用原生登录页完成登录。',
            'warn'
          )
        );
        showError(formatLoginError(err));
      } else {
        showError(formatLoginError(err));
      }
    } finally {
      if (isLive()) {
        submitting = false;
        const locked = Boolean(detectNativeLoginReasons(activeStatus).mustFallback);
        userInput.disabled = locked;
        passInput.disabled = locked;
        submitBtn.disabled = locked;
        submitBtn.replaceChildren(icon('lock', 'sm'), '登录白龙控制台');
      }
    }
  };

  const form = el('form', { className: 'wd-login-form stack-md', onsubmit: handleSubmit, novalidate: true },
    el('label', { className: 'field' },
      el('span', { className: 'field-label', text: '用户名' }),
      el('div', { className: 'wd-login-input-wrap' },
        icon('user', 'sm'),
        userInput
      )
    ),
    el('label', { className: 'field' },
      el('span', { className: 'field-label', text: '密码' }),
      el('div', { className: 'wd-login-input-wrap' },
        icon('lock', 'sm'),
        passInput,
        togglePassBtn
      )
    ),
    errorBox,
    submitBtn
  );

  const topTools = el('div', { className: 'wd-login-tools' },
    typeof onReplayIntro === 'function'
      ? button('重播入场', {
          size: 'sm',
          variant: 'ghost',
          icon: 'sparkles',
          onclick: () => onReplayIntro(),
        })
      : null,
    typeof onToggleTheme === 'function'
      ? (() => {
          const btn = button(state.theme === 'dark' ? '浅色' : '深色', {
            size: 'sm',
            variant: 'ghost',
            icon: state.theme === 'dark' ? 'sun' : 'moon',
            onclick: () => {
              onToggleTheme(btn);
              btn.replaceChildren(
                icon(state.theme === 'dark' ? 'sun' : 'moon', 'sm'),
                state.theme === 'dark' ? '浅色' : '深色'
              );
            },
          });
          return btn;
        })()
      : null
  );

  const safeTone = noticeTone === 'warn' || noticeTone === 'err' ? noticeTone : 'info';
  const noticeTitle = safeTone === 'warn' ? '安全与退出提醒' : safeTone === 'err' ? '登录状态异常' : '登录提示';
  const noticeEl = notice
    ? el('div', { id: 'notice', className: `banner banner-${safeTone} wd-login-notice`, role: 'status' },
        el('div', { className: 'banner-body' },
          el('div', { className: 'banner-title' }, icon(safeTone === 'info' ? 'info' : 'alert', 'sm'), noticeTitle),
          el('span', { text: notice }),
          typeof onReconfirmSession === 'function'
            ? el('div', { className: 'wd-login-notice-actions' },
                button('重新确认身份', {
                  size: 'sm',
                  icon: 'refresh',
                  onclick: () => onReconfirmSession(),
                }),
                el('a', { className: 'btn btn-sm btn-ghost', href: NATIVE_SIGNIN_HREF },
                  el('span', { text: '前往原生页' }),
                  icon('external', 'sm')
                )
              )
            : null
        )
      )
    : null;

  const card = el('section', { className: 'wd-login-card glass-card stack-md', 'aria-label': '白龙登录' },
    el('div', { className: 'wd-login-head' },
      el('div', { className: 'wd-login-emblem' },
        brandLogo({ size: 58, variant: 'auto', className: 'wd-login-logo' })
      ),
      el('div', { className: 'wd-login-brand-copy' },
        el('div', { className: 'wd-login-brand-row' },
          el('h1', { className: 'wd-login-title', text: 'WhiteDragon' }),
          badge('白龙控制台', 'info')
        ),
        el('p', { className: 'subtle-text', text: '家庭网关与 New API 统一柔光入口' })
      )
    ),
    noticeEl,
    fallbackSlot,
    form,
    el('div', { className: 'divider' }),
    el('div', { className: 'wd-login-foot' },
      el('span', { className: 'muted-text', text: '会话令牌仅保存在内存，离开页面自动清理' }),
      el('a', { className: 'wd-login-native-link', href: NATIVE_SIGNIN_HREF },
        el('span', { text: '切换原生登录页' }),
        icon('external', 'sm')
      )
    )
  );

  const shell = el('main', { className: 'wd-login-shell' },
    topTools,
    card
  );

  container.replaceChildren(shell);
  applyStatusUi(activeStatus);

  if (!activeStatus) {
    fetchSiteStatus()
      .then((st) => {
        if (!isLive()) return;
        applyStatusUi(st);
      })
      .catch(() => {
        // Keep form usable even if /api/status is temporarily unreachable.
      });
  }

  return () => {
    mounted = false;
  };
}
