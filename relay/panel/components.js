// Safe DOM builders, formatters, privacy-preserving copy, modals/drawers, toasts, and announcement generator.

import { icon } from './icons.js';

export const MODEL_TITLES = {
  'gemini-4-neon': '4 Neon',
  'gemini-4-hydrogen': '4 Hydrogen',
  'gemini-3.8-flash': '3.8 Flash',
  'gemini-helium': 'Helium',
  'gemini-4-carbon': '4 Carbon',
};

export const GROUP_LABELS = {
  family01: '一号家庭组',
  family02: '二号家庭组',
  family03: '三号家庭组',
  all: '全部家庭组',
};

const CN_NUMS = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const GROUP_NUM_RE = /^family(\d+)$/;

export function groupNumber(g) {
  const m = GROUP_NUM_RE.exec(String(g || ''));
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 1 ? n : 0;
}

export function groupShortName(g) {
  if (g === 'all') return '全部';
  const n = groupNumber(g);
  if (!n) return g ? String(g) : '家庭组';
  return (n <= 10 ? CN_NUMS[n] : String(n)) + '号组';
}

export function scopeLabel(scope) {
  if (scope === 'shared') return '共享';
  if (scope === 'backup') return '备用';
  if (groupNumber(scope)) return groupShortName(scope);
  return String(scope || '共享');
}

export function availableGroupScopes(overview, nodes = []) {
  const groupSet = new Set(['family01', 'family02', 'family03']);
  if (overview && Array.isArray(overview.groups)) {
    for (const g of overview.groups) {
      if (g && groupNumber(g.group)) groupSet.add(g.group);
    }
  }
  if (Array.isArray(nodes)) {
    for (const n of nodes) {
      if (n && groupNumber(n.group_scope)) groupSet.add(n.group_scope);
    }
  }
  const sortedGroups = [...groupSet].sort((a, b) => groupNumber(a) - groupNumber(b));
  return ['shared', ...sortedGroups, 'backup'];
}

export const RETRY_LABELS = {
  off: '关闭',
  safe: '稳妥',
  aggressive: '强力（含503）',
};

export const POS_LABELS = {
  user_tail: '末条用户末尾',
  system_suffix: '系统词末尾',
  system_prefix: '系统词开头',
};

export const HEALTH_STATES = {
  ok: ['登录正常', '已有成功记录，当前未检测到登录失效。', 'ok'],
  pending: ['待验证', '凭据已保存，等待正常使用产生成功记录，无需反复导入。', 'info'],
  expired: ['登录失效', '请重新登录 Google 后，在下方展开“更新我的 Cookies”自助续期原号授权。恢复前无法生成，历史用量仍可查看。', 'err'],
  missing: ['凭据缺失', '请联系管理员检查账号绑定和登录凭据。', 'err'],
  disabled: ['账号已停用', '请联系管理员确认上游账号状态。', 'muted'],
  unknown: ['状态未知', '暂时无法确认登录状态，请稍后刷新。', 'warn'],
};

export function groupName(g) {
  if (GROUP_LABELS[g]) return GROUP_LABELS[g];
  const n = groupNumber(g);
  if (n) return (n <= 10 ? CN_NUMS[n] : String(n)) + '号家庭组';
  return g ? String(g) : '家庭组';
}

export function formatTokens(n) {
  return Number(n || 0).toLocaleString('zh-CN');
}

export function formatApprox(n) {
  const v = Number(n || 0);
  return v >= 10000 ? (v / 10000).toFixed(1).replace(/\.0$/, '') + ' 万' : formatTokens(v);
}

export function formatDateCST(ms) {
  if (!ms || !Number.isFinite(Number(ms))) return '—';
  return new Date(Number(ms)).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatDuration(ms) {
  const v = Number(ms || 0);
  if (v < 1000) return `${Math.round(v)} ms`;
  if (v < 60000) return `${(v / 1000).toFixed(1)} s`;
  return `${(v / 60000).toFixed(1)} min`;
}

export function describeHealth(health) {
  const [label, hint, tone] = HEALTH_STATES[health?.state] || HEALTH_STATES.unknown;
  const cooling = Object.values(health?.cooldowns || {}).filter((until) => until > Date.now()).length;
  return {
    label: label + (cooling ? ' · ' + cooling + ' 个模型冷却中' : ''),
    hint,
    tone: cooling && tone === 'ok' ? 'warn' : tone,
    cooling,
    attention: health?.state !== 'ok' || cooling > 0,
  };
}

export function breakdownText(m) {
  const noReceipt = Math.max(0, (m.unknown || 0) - (m.partial || 0));
  let noReceiptText = '无用量 ' + noReceipt + ' 次';
  if (m.estimated_unknown > 0 && m.estimated_unknown_tokens > 0) {
    const unestimated = Math.max(0, noReceipt - m.estimated_unknown);
    noReceiptText =
      noReceipt +
      ' 次没有用量回执（其中 ' +
      m.estimated_unknown +
      ' 次按输入估算约 ' +
      formatApprox(m.estimated_unknown_tokens) +
      ' Token' +
      (unestimated > 0 ? '，另 ' + unestimated + ' 次未纳入估算' : '') +
      '）';
  }
  return (
    '可见合计 ' +
    formatTokens((m.total_tokens || 0) + (m.partial_tokens || 0)) +
    ' Token · 完整 ' +
    (m.reported || 0) +
    ' 次 · 部分 ' +
    (m.partial || 0) +
    ' 次（' +
    formatTokens(m.partial_tokens || 0) +
    ' Token） · ' +
    noReceiptText +
    ' · 待确认 ' +
    (m.pending || 0) +
    ' 次'
  );
}

export function estimateNotice(p, showConservative, shared) {
  if (!(p.estimated_unknown > 0 && p.estimated_unknown_tokens > 0)) return '';
  const scope = shared ? '当前共享账号' : '当前账号';
  const totalNoReceipt = Math.max(p.unreceipted || 0, p.estimated_unknown);
  const unestimated = Math.max(0, totalNoReceipt - p.estimated_unknown);
  const pending = p.pending > 0 ? p.pending : 0;
  let text =
    scope +
    '有 ' +
    totalNoReceipt +
    ' 次没有用量回执，其中 ' +
    p.estimated_unknown +
    ' 次按输入估算约 ' +
    formatApprox(p.estimated_unknown_tokens) +
    ' Token';
  if (unestimated > 0) text += '，另 ' + unestimated + ' 次未纳入估算';
  if (pending > 0) text += '，另有 ' + pending + ' 次待确认';
  if (
    showConservative &&
    p.estimated_remaining &&
    Number.isFinite(p.estimated_remaining.conservative_tokens)
  ) {
    text += '；扣除估算后保守剩余约 ' + formatApprox(p.estimated_remaining.conservative_tokens) + ' Token';
  }
  if (unestimated > 0 || pending > 0) text += '（仍含未估算或待确认消耗，实际剩余可能偏低）';
  return text + '。';
}

export function prefsSummaryText(p) {
  const retry = RETRY_LABELS[p?.retry_mode] || '关闭';
  const redraw = p?.first_token_redraw_enabled === false ? '已关' : '已开';
  const cont = p?.auto_continue_enabled === false ? '已关' : '已开';
  const inj = p?.inject_enabled
    ? '已开（' +
      (POS_LABELS[p.inject_position] || '末条用户末尾') +
      '，' +
      (p.inject_chars || 0) +
      ' 字' +
      (p.inject_skip_non_stream === false ? '，含非流式' : '，跳过非流式') +
      '）'
    : p?.inject_chars > 0
      ? '已关（已存 ' + p.inject_chars + ' 字）'
      : '已关';
  return '偏好：静默重试 ' + retry + ' · 首包重抽 ' + redraw + ' · 断流续写 ' + cont + ' · 提示词注入 ' + inj;
}

// ---------- Safe DOM Builder ----------
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  if (props && typeof props === 'object') {
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'className' || key === 'class') {
        node.className = String(val);
      } else if (key === 'text') {
        node.textContent = String(val);
      } else if (key === 'style' && typeof val === 'object') {
        for (const [sk, sv] of Object.entries(val)) {
          node.style[sk] = sv;
        }
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          node.dataset[dk] = String(dv);
        }
      } else if (key.startsWith('on') && typeof val === 'function') {
        node[key.toLowerCase()] = val;
      } else if (key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'open' || key === 'selected' || key === 'multiple') {
        node[key] = Boolean(val);
      } else if (key === 'value') {
        node.value = String(val);
      } else if (val === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.append(String(child));
    } else {
      node.append(child);
    }
  }
  return node;
}

export function button(label, opts = {}) {
  const cls = ['btn'];
  if (opts.variant === 'primary') cls.push('btn-primary');
  else if (opts.variant === 'danger') cls.push('btn-danger');
  else if (opts.variant === 'ghost') cls.push('btn-ghost');
  if (opts.size === 'sm') cls.push('btn-sm');
  if (opts.iconOnly) cls.push('btn-icon');
  if (opts.className) cls.push(opts.className);
  const children = [];
  if (opts.icon) children.push(icon(opts.icon, opts.size === 'sm' ? 'sm' : ''));
  if (label && !opts.iconOnly) children.push(label);
  return el('button', {
    type: opts.type || 'button',
    className: cls.join(' '),
    id: opts.id,
    disabled: opts.disabled,
    title: opts.title || (opts.iconOnly ? label : undefined),
    'aria-label': opts.ariaLabel || (opts.iconOnly ? label : undefined),
    onclick: opts.onclick,
  }, ...children);
}

export function badge(text, tone = 'muted', withDot = false) {
  const node = el('span', { className: 'badge badge-' + tone });
  if (withDot) {
    node.append(el('span', { className: 'status-dot ' + tone }));
  }
  node.append(text);
  return node;
}

export function healthBadge(health) {
  const info = describeHealth(health);
  return badge(info.label, info.tone, true);
}

export function kpiCard(label, value, sub = '', iconName = '') {
  return el('div', { className: 'glass-card kpi-card interactive' },
    el('div', { className: 'kpi-label' },
      el('span', { text: label }),
      iconName ? icon(iconName, 'sm') : null
    ),
    el('div', { className: 'kpi-value tabular', text: String(value) }),
    sub ? el('div', { className: 'kpi-sub', text: sub }) : null
  );
}

export function congestionBanner(congestion, id) {
  const entries = Object.entries(congestion?.models || {})
    .filter(([, v]) => v && v.overloaded >= 2)
    .sort((a, b) => b[1].overloaded - a[1].overloaded);
  if (!entries.length) {
    return el('div', { id, className: 'banner banner-warn', role: 'status', hidden: true });
  }
  const parts = entries.map(([key, v]) => {
    const name = MODEL_TITLES[key] || key;
    const wait = v.avg_wait_s > 0 ? '，均等约 ' + v.avg_wait_s + ' 秒' : '';
    return name + '（' + v.overloaded + ' 次 503' + wait + '）';
  });
  const hasCarbon = entries.some(([key]) => key === 'gemini-4-carbon');
  const tip = hasCarbon
    ? '大上下文请求更容易超时，建议暂时切换 4 Neon / 3.8 Flash，或精简世界书与历史长度后重试。'
    : '大上下文请求更容易超时，建议稍等片刻、精简上下文或临时切换其他模型。';
  return el('div', { id, className: 'banner banner-warn', role: 'status' },
    el('div', { className: 'banner-body' },
      el('div', { className: 'banner-title' }, icon('alert', 'sm'), '上游高峰拥挤提示'),
      el('span', { text: '近 ' + (congestion.window_min || 15) + ' 分钟全服检测到 ' + parts.join('、') + '。' + tip })
    )
  );
}

export function emptyState(title, desc = '', actionBtn = null) {
  return el('div', { className: 'empty-state' },
    icon('sparkles', 'lg'),
    el('b', { text: title }),
    desc ? el('span', { className: 'subtle-text', text: desc }) : null,
    actionBtn
  );
}

export function errorBanner(message, retryFn = null) {
  return el('div', { className: 'banner banner-err', role: 'alert' },
    el('div', { className: 'banner-body' },
      el('div', { className: 'banner-title' }, icon('alert', 'sm'), '加载遇到问题'),
      el('span', { text: message })
    ),
    retryFn ? button('重试', { size: 'sm', icon: 'refresh', onclick: retryFn }) : null
  );
}

export function toast(message, tone = 'ok', durationMs = 3400) {
  if (typeof document === 'undefined') return;
  const root = document.getElementById('toast-root');
  if (!root) return;
  const node = el('div', { className: 'toast ' + tone },
    icon(tone === 'err' ? 'alert' : tone === 'warn' ? 'alert' : 'check', 'sm'),
    el('span', { text: message })
  );
  root.append(node);
  setTimeout(() => node.remove(), durationMs);
}

export async function copyText(text, successMsg = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(String(text));
    toast(successMsg, 'ok');
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = String(text);
    document.body.append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    toast(ok ? successMsg : '复制失败，请手动全选复制', ok ? 'ok' : 'warn');
    return ok;
  }
}

function showOverlay({ title, body, footer, mode = 'modal', wide = false, onClose }) {
  const root = document.getElementById('overlay-root');
  if (!root) return { close: () => {} };
  const close = () => {
    backdrop.remove();
    if (typeof onClose === 'function') onClose();
    window.removeEventListener('keydown', onKey);
  };
  const onKey = (ev) => {
    if (ev.key === 'Escape') close();
  };
  const panelCls = mode === 'drawer' ? 'drawer-panel' : ('modal-panel' + (wide ? ' wide' : ''));
  const panel = el('div', { className: panelCls, role: 'dialog', 'aria-modal': 'true' },
    el('div', { className: 'overlay-head' },
      el('div', { className: 'overlay-title', text: title }),
      button('关闭', { icon: 'x', iconOnly: true, variant: 'ghost', size: 'sm', onclick: close })
    ),
    el('div', { className: 'overlay-body' }, body),
    footer ? el('div', { className: 'overlay-foot' }, ...footer(close)) : null
  );
  const backdrop = el('div', {
    className: 'overlay-backdrop' + (mode === 'drawer' ? ' drawer-mode' : ''),
    onclick: (ev) => { if (ev.target === backdrop) close(); },
  }, panel);
  root.replaceChildren(backdrop);
  window.addEventListener('keydown', onKey);
  return { close, panel };
}

export function openModal(opts) {
  return showOverlay({ ...opts, mode: 'modal' });
}

export function openDrawer(opts) {
  return showOverlay({ ...opts, mode: 'drawer' });
}

export function confirmDialog({ title = '确认操作', message, confirmText = '确认', danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    openModal({
      title,
      body: el('p', { className: 'subtle-text', text: message }),
      onClose: () => done(false),
      footer: (close) => [
        button('取消', { onclick: () => { done(false); close(); } }),
        button(confirmText, {
          variant: danger ? 'danger' : 'primary',
          onclick: () => { done(true); close(); },
        }),
      ],
    });
  });
}

// ---------- Desensitized Group Announcement Generator ----------
// Pure function: <= 600 chars, NO "**", NO member names/IDs/emails/IPs/internal topology.
export function generateAnnouncement(data = {}) {
  const now = formatDateCST(data.nowMs || Date.now());
  const models = Array.isArray(data.overloadedModels) ? data.overloadedModels : [];
  const hasExpired = Boolean(data.hasExpired);
  const pausedCount = Number(data.pausedCount || 0);
  const mode = data.mode || 'status'; // 'status' | 'maintenance' | 'congestion' | 'reset'
  const lines = [];

  if (mode === 'maintenance') {
    lines.push('【家庭组服务维护通知】');
    lines.push('时间：' + now + '（北京时间）');
    lines.push('网关正在进行例行维护与线路优化，期间可能出现短暂连接中断或响应变慢，无需重复提交请求。');
    lines.push('维护完成后即可恢复正常使用，个人额度页面可查看最新状态与重置时间。');
  } else if (mode === 'congestion' || models.length > 0) {
    lines.push('【上游高峰拥挤提醒】');
    const names = models.length ? models.map((m) => MODEL_TITLES[m] || m).join('、') : '部分主力模型';
    lines.push('截至 ' + now + '，检测到 ' + names + ' 上游出现高峰拥挤，大上下文请求更容易超时。');
    lines.push('建议暂时切换至 4 Neon 或 3.8 Flash，或适当精简上下文与历史记录后再试。');
  } else if (mode === 'reset') {
    lines.push('【周期额度重置说明】');
    lines.push('家庭组额度按上游周期每日重置，具体倒计时请登录个人用量页查看。');
    lines.push('无用量回执的排队请求会按保守估算标注，实际可用额度以上游实时返回为准。');
  } else {
    lines.push('【家庭组运行播报】');
    lines.push('时间：' + now + '（北京时间）');
    lines.push('当前整体服务运行平稳。如遇个别线路待验证或登录失效，请打开个人用量页查看提示并自助完成原号续期。');
  }

  if (hasExpired) {
    lines.push('温馨提示：近期有授权需更新，受影响成员可在个人页展开“更新我的 Cookies”按指引恢复。');
  }
  if (pausedCount > 0) {
    lines.push('当前有部分线路处于临时维护暂停状态，恢复后会第一时间通知。');
  }
  lines.push('说明：请勿在群内发送 Cookies、令牌或聊天记录，如有异常请私信管理员排查。');

  // Hard sanitize: strip markdown bold, IPv4, email, sk- tokens, #id references, clamp to 600 chars
  let text = lines.join('\n')
    .replaceAll('**', '')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '')
    .replace(/#\d+/g, '')
    .trim();

  if (text.length > 600) {
    text = text.slice(0, 597) + '…';
  }
  return text;
}

// ---------- Gateway Maintenance Status Banner ----------
export const MAINTENANCE_DONE_WINDOW_MS = 5 * 60 * 1000;

export function formatElapsedTimer(startedMs, nowMs = Date.now()) {
  if (!Number.isFinite(startedMs) || startedMs <= 0) return '';
  const totalSec = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function describeMaintenance(status, { nowMs = Date.now(), dismissedFinishedMs = 0 } = {}) {
  if (!status || typeof status !== 'object') return null;
  const note = typeof status.message === 'string' ? status.message.trim() : '';

  if (status.reconnecting) {
    return {
      mode: 'updating',
      tone: 'warn',
      title: '网关正在切换新版本',
      hint: '正在重新连接服务，预计几秒内恢复，更新完成后此提示会自动变绿。',
      note,
      elapsedText: formatElapsedTimer(status.started_ms, nowMs),
      finishedMs: 0,
    };
  }

  if (status.active) {
    const elapsedText = formatElapsedTimer(status.started_ms, nowMs);
    if (status.phase === 'draining') {
      return {
        mode: 'draining',
        tone: 'warn',
        title: '网关准备更新中 · 正在等待进行中的对话收尾',
        hint: '不会打断正在生成的回复，暂缓发送新消息；现有对话收尾后会立即切换，页面会自动变绿通知你。',
        note,
        elapsedText,
        finishedMs: 0,
      };
    }
    return {
      mode: 'updating',
      tone: 'warn',
      title: '网关正在切换新版本 · 预计几秒内恢复',
      hint: '暂缓发送新消息，切换完成后此提示会自动变绿。',
      note,
      elapsedText,
      finishedMs: 0,
    };
  }

  const finishedMs = Number(status.finished_ms || 0);
  if (finishedMs > 0 && nowMs - finishedMs <= MAINTENANCE_DONE_WINDOW_MS && finishedMs > Number(dismissedFinishedMs || 0)) {
    return {
      mode: 'done',
      tone: 'ok',
      title: '更新已完成，现在可以正常对话了',
      hint: `完成于 ${formatDateCST(finishedMs)}（北京时间）。如果刚才客户端提示维护中，现在重试即可。`,
      note,
      elapsedText: '',
      finishedMs,
    };
  }
  return null;
}

export function renderMaintenanceBanner(slotEl, status, opts = {}) {
  if (!slotEl) return null;
  const info = describeMaintenance(status, {
    nowMs: opts.nowMs ?? Date.now(),
    dismissedFinishedMs: opts.dismissedFinishedMs ?? 0,
  });
  if (!info) {
    slotEl.hidden = true;
    slotEl.replaceChildren();
    return null;
  }

  const actions = [];
  if (info.mode === 'done') {
    if (typeof opts.onRefresh === 'function') {
      actions.push(button('刷新页面', { size: 'sm', variant: 'primary', icon: 'refresh', onclick: opts.onRefresh }));
    }
    if (typeof opts.onDismiss === 'function') {
      actions.push(button('知道了', { size: 'sm', variant: 'ghost', onclick: () => opts.onDismiss(info.finishedMs) }));
    }
  } else {
    if (typeof opts.onCheckNow === 'function') {
      actions.push(button('立即检查', { size: 'sm', icon: 'refresh', onclick: opts.onCheckNow }));
    }
    if (opts.admin && typeof opts.onEndMaintenance === 'function') {
      actions.push(button('结束更新', { size: 'sm', variant: 'primary', icon: 'check', onclick: opts.onEndMaintenance }));
    }
  }

  const banner = el('div', {
    className: `maint-banner maint-banner-${info.tone}`,
    role: 'status',
    'aria-live': 'polite',
  },
    el('div', { className: 'maint-banner-body' },
      el('div', { className: 'maint-banner-title' },
        el('span', { className: info.mode === 'done' ? 'status-dot ok' : 'maint-pulse', 'aria-hidden': 'true' }),
        el('span', { text: info.title }),
        info.elapsedText ? badge(`已等待 ${info.elapsedText}`, 'warn') : null
      ),
      el('div', { className: 'maint-banner-hint', text: info.hint }),
      info.note ? el('div', { className: 'maint-banner-note', text: `更新说明：${info.note}` }) : null
    ),
    actions.length ? el('div', { className: 'maint-banner-actions' }, ...actions) : null
  );

  slotEl.hidden = false;
  slotEl.replaceChildren(banner);
  return info;
}
