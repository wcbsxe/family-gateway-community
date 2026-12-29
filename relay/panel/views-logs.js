// Sanitized Usage Logs view: member (/api/log/self) & admin (/api/log/) with pagination, search, and strict zero-secret display.

import { icon } from './icons.js';
import { state } from './state.js';
import { fetchLogs, fetchLogStat } from './api.js';
import {
  el,
  button,
  badge,
  kpiCard,
  emptyState,
  errorBanner,
  formatTokens,
  formatDateCST,
  formatDuration,
  MODEL_TITLES,
} from './components.js';

const QUOTA_UNIT_DEFAULT = 500000;

const LOG_TYPE_META = {
  1: ['额度充值', 'info'],
  2: ['模型调用', 'ok'],
  3: ['管理操作', 'muted'],
  4: ['系统记录', 'muted'],
  5: ['调用异常', 'err'],
};

const RANGE_OPTIONS = [
  ['1', '近 24 小时'],
  ['7', '近 7 天'],
  ['30', '近 30 天'],
  ['0', '全部时间'],
];

// Hard sanitizer: strips keys, bearer tokens, auth cookies, emails, IPv4 addresses, and clamps length.
export function sanitizeLogText(raw, maxLen = 72) {
  if (raw === null || raw === undefined) return '';
  let text = String(raw)
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/gi, '[已脱敏密钥]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已脱敏]')
    .replace(/\b(?:__Secure-)?(?:1PSID|3PSID|SAPISID|APISID|HSID|SSID|SID|NID|session|token)=[^;\s,]+/gi, '[已脱敏凭据]')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[已脱敏邮箱]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[已脱敏地址]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (text.length > maxLen) {
    text = text.slice(0, maxLen - 1) + '…';
  }
  return text;
}

export function formatLogType(type) {
  return LOG_TYPE_META[Number(type)] || ['其他', 'muted'];
}

function parseSafeOtherMeta(otherRaw) {
  if (!otherRaw) return {};
  if (typeof otherRaw === 'object') return otherRaw;
  if (typeof otherRaw !== 'string') return {};
  try {
    const parsed = JSON.parse(otherRaw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function extractLogLatencyMs(row) {
  if (!row || typeof row !== 'object') return null;
  if (Number.isFinite(Number(row.use_time_ms)) && Number(row.use_time_ms) > 0) {
    return Number(row.use_time_ms);
  }
  const useTime = Number(row.use_time);
  if (Number.isFinite(useTime) && useTime > 0) {
    // New API stores use_time in seconds
    return useTime * 1000;
  }
  const other = parseSafeOtherMeta(row.other);
  const frt = Number(other.frt);
  if (Number.isFinite(frt) && frt > 0) return frt;
  return null;
}

export function normalizeLogRow(row) {
  const other = parseSafeOtherMeta(row?.other);
  const createdSec = Number(row?.created_at || row?.timestamp || 0);
  const createdMs = createdSec > 1e12 ? createdSec : createdSec * 1000;
  const promptTokens = Math.max(0, Number(row?.prompt_tokens || 0));
  const completionTokens = Math.max(0, Number(row?.completion_tokens || 0));
  const totalTokens = promptTokens + completionTokens;
  const cachedTokens = Math.max(0, Number(other.cached_tokens || row?.cached_tokens || 0));
  const [typeLabel, typeTone] = formatLogType(row?.type);

  // Strict privacy: never expose raw row.content, keys, cookies, or chat snippets
  return {
    id: row?.id ?? '',
    createdMs,
    type: Number(row?.type || 0),
    typeLabel,
    typeTone,
    modelName: sanitizeLogText(row?.model_name || '—', 64) || '—',
    tokenName: sanitizeLogText(row?.token_name || '—', 48) || '—',
    username: sanitizeLogText(row?.username || '', 40),
    isStream: Boolean(row?.is_stream),
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    latencyMs: extractLogLatencyMs(row),
    quota: Math.max(0, Number(row?.quota || 0)),
  };
}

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

export function renderLogsView(container, { admin = false, user = null, onIdentityChanged } = {}) {
  if (!container) return () => {};
  const gen = state.generation;
  let mounted = true;
  const isLive = () => mounted && gen === state.generation;
  const quotaPerUnit = Number(state.siteStatus?.quota_per_unit || QUOTA_UNIT_DEFAULT);

  let page = 0;
  let pageSize = 20;
  let logType = 0; // 0 = all, 2 = consume, 5 = error
  let rangeDays = 7;
  let modelName = '';
  let tokenName = '';
  let username = '';
  let loadSeq = 0;

  const kpiWrap = el('div', { className: 'kpi-grid wd-logs-kpi' });
  const bodyWrap = el('div', { className: 'stack-md' });
  const paginationWrap = el('div', { className: 'wd-pagination' });

  const modelInput = el('input', {
    type: 'search',
    className: 'input',
    placeholder: '按模型名筛选…',
    'aria-label': '按模型名筛选',
  });
  const tokenInput = el('input', {
    type: 'search',
    className: 'input',
    placeholder: '按令牌名称筛选…',
    'aria-label': '按令牌名称筛选',
  });
  const userInput = admin
    ? el('input', {
        type: 'search',
        className: 'input',
        placeholder: '按用户名筛选…',
        'aria-label': '按用户名筛选',
      })
    : null;

  const rangeSelect = el('select', {
    className: 'select wd-logs-range-select',
    'aria-label': '日志时间范围',
    onchange: () => {
      rangeDays = Number(rangeSelect.value);
      page = 0;
      loadData();
    },
  },
    ...RANGE_OPTIONS.map(([val, lbl]) =>
      el('option', { value: val, selected: Number(val) === rangeDays, text: lbl })
    )
  );

  const sizeSelect = el('select', {
    className: 'select wd-logs-size-select',
    'aria-label': '每页条数',
    onchange: () => {
      pageSize = Number(sizeSelect.value) || 20;
      page = 0;
      loadData(false);
    },
  },
    el('option', { value: '20', selected: pageSize === 20, text: '每页 20 条' }),
    el('option', { value: '50', selected: pageSize === 50, text: '每页 50 条' }),
    el('option', { value: '100', selected: pageSize === 100, text: '每页 100 条' })
  );

  const typeButtons = new Map();
  const setType = (nextType) => {
    logType = Number(nextType);
    page = 0;
    for (const [k, btn] of typeButtons) {
      btn.classList.toggle('active', k === logType);
      btn.setAttribute('aria-pressed', String(k === logType));
    }
    loadData();
  };

  const applySearch = () => {
    modelName = String(modelInput.value || '').trim();
    tokenName = String(tokenInput.value || '').trim();
    username = userInput ? String(userInput.value || '').trim() : '';
    page = 0;
    loadData();
  };

  const bindEnter = (input) => {
    if (!input) return;
    input.onkeydown = (ev) => {
      if (ev.key === 'Enter') applySearch();
    };
  };
  bindEnter(modelInput);
  bindEnter(tokenInput);
  bindEnter(userInput);

  const buildQueryParams = () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const startSec = rangeDays > 0 ? nowSec - rangeDays * 86400 : 0;
    return {
      admin,
      page,
      size: pageSize,
      type: logType,
      model_name: modelName,
      token_name: tokenName,
      username: admin ? username : '',
      start_timestamp: startSec,
      end_timestamp: rangeDays > 0 ? nowSec + 60 : 0,
    };
  };

  const paintKpis = (rows, total, stat) => {
    const pageTokens = rows.reduce((sum, r) => sum + r.totalTokens, 0);
    const pagePrompt = rows.reduce((sum, r) => sum + r.promptTokens, 0);
    const pageComp = rows.reduce((sum, r) => sum + r.completionTokens, 0);
    const latencies = rows.map((r) => r.latencyMs).filter((v) => Number.isFinite(v) && v > 0);
    const avgLatency = latencies.length
      ? formatDuration(latencies.reduce((s, v) => s + v, 0) / latencies.length)
      : '—';
    const statQuota = Number(stat?.quota || 0);
    const quotaSub = statQuota > 0
      ? `累计统计约 $${(statQuota / quotaPerUnit).toFixed(2)}`
      : '仅展示脱敏统计指标';

    kpiWrap.replaceChildren(
      kpiCard('日志总数', formatTokens(total), `当前页 ${rows.length} 条记录`, 'logs'),
      kpiCard('本页 Token 合计', formatTokens(pageTokens), `输入 ${formatTokens(pagePrompt)} · 输出 ${formatTokens(pageComp)}`, 'activity'),
      kpiCard('本页平均耗时', avgLatency, latencies.length ? `采样 ${latencies.length} 条耗时记录` : '暂无耗时数据', 'clock'),
      kpiCard('统计范围', RANGE_OPTIONS.find(([v]) => Number(v) === rangeDays)?.[1] || '全部', quotaSub, 'filter')
    );
  };

  const paintLogs = () => {
    const data = state.logsData;
    if (!data) return;
    const rawItems = Array.isArray(data.items) ? data.items : [];
    const rows = rawItems.map(normalizeLogRow);
    const total = Number.isFinite(Number(data.total)) ? Number(data.total) : rows.length;

    paintKpis(rows, total, state.logsStatData);

    if (!rows.length) {
      bodyWrap.replaceChildren(
        el('div', { className: 'glass-card card-pad' },
          emptyState(
            '当前条件下暂无调用日志',
            '尝试扩大时间范围或清空筛选条件后重新查询。'
          )
        )
      );
      paginationWrap.hidden = true;
      paginationWrap.replaceChildren();
      return;
    }

    // Desktop table
    const headCells = [
      el('th', { text: '时间' }),
      el('th', { text: '状态' }),
      el('th', { text: '模型' }),
      el('th', { text: '令牌名称' }),
      admin ? el('th', { text: '用户' }) : null,
      el('th', { text: 'Token 明细（输入 / 输出）' }),
      el('th', { text: '耗时' }),
    ].filter(Boolean);

    const tbody = el('tbody');
    for (const r of rows) {
      const modelTitle = MODEL_TITLES[r.modelName] ? `${r.modelName} (${MODEL_TITLES[r.modelName]})` : r.modelName;
      const tokDetail = r.totalTokens > 0
        ? `${formatTokens(r.totalTokens)}（${formatTokens(r.promptTokens)} / ${formatTokens(r.completionTokens)}）`
        : '—';
      tbody.append(
        el('tr', {},
          el('td', { className: 'tabular', text: r.createdMs ? formatDateCST(r.createdMs) : '—' }),
          el('td', {},
            el('div', { className: 'flex-row wd-log-badges' },
              badge(r.typeLabel, r.typeTone, true),
              r.isStream ? badge('流式', 'info') : null
            )
          ),
          el('td', { className: 'mono wd-log-model-cell', text: modelTitle }),
          el('td', { text: r.tokenName }),
          admin ? el('td', { text: r.username || '—' }) : null,
          el('td', { className: 'tabular' },
            el('span', { text: tokDetail }),
            r.cachedTokens > 0
              ? el('span', { className: 'muted-text wd-log-cache-note', text: ` · 缓存 ${formatTokens(r.cachedTokens)}` })
              : null
          ),
          el('td', { className: 'tabular', text: r.latencyMs ? formatDuration(r.latencyMs) : '—' })
        )
      );
    }

    const desktopTable = el('div', { className: 'table-wrap wd-logs-table-wrap' },
      el('table', { className: 'data-table wd-logs-table' },
        el('thead', {}, el('tr', {}, ...headCells)),
        tbody
      )
    );

    // Mobile responsive card list (zero horizontal overflow at 390px)
    const mobileCards = el('div', { className: 'wd-logs-cards' },
      ...rows.map((r) =>
        el('article', { className: 'glass-card card-pad-sm stack-xs wd-log-card' },
          el('div', { className: 'flex-between' },
            el('div', { className: 'flex-row wd-log-badges' },
              badge(r.typeLabel, r.typeTone, true),
              r.isStream ? badge('流式', 'info') : null
            ),
            el('span', { className: 'muted-text tabular', text: r.createdMs ? formatDateCST(r.createdMs) : '—' })
          ),
          el('div', { className: 'mono wd-log-card-model', text: r.modelName }),
          el('div', { className: 'wd-log-card-meta' },
            el('span', { className: 'chip', text: `令牌：${r.tokenName}` }),
            admin && r.username ? el('span', { className: 'chip', text: `用户：${r.username}` }) : null,
            el('span', { className: 'chip tabular', text: `耗时：${r.latencyMs ? formatDuration(r.latencyMs) : '—'}` })
          ),
          el('div', { className: 'subtle-text tabular' },
            `Token 合计 ${formatTokens(r.totalTokens)}（输入 ${formatTokens(r.promptTokens)} · 输出 ${formatTokens(r.completionTokens)}${r.cachedTokens > 0 ? ` · 缓存 ${formatTokens(r.cachedTokens)}` : ''}）`
          )
        )
      )
    );

    bodyWrap.replaceChildren(desktopTable, mobileCards);

    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    paginationWrap.hidden = false;
    paginationWrap.replaceChildren(
      button('上一页', {
        size: 'sm',
        disabled: page <= 0,
        onclick: () => {
          if (page > 0) {
            page -= 1;
            loadData();
          }
        },
      }),
      el('span', { className: 'subtle-text tabular', text: `第 ${page + 1} / ${totalPages} 页 · 共 ${formatTokens(total)} 条` }),
      button('下一页', {
        size: 'sm',
        disabled: page + 1 >= totalPages,
        onclick: () => {
          if (page + 1 < totalPages) {
            page += 1;
            loadData();
          }
        },
      })
    );
  };

  const loadData = async (clamped = false) => {
    const seq = ++loadSeq;
    bodyWrap.replaceChildren(
      el('div', { className: 'glass-card card-pad stack-sm' },
        el('div', { className: 'skeleton' }),
        el('div', { className: 'skeleton' }),
        el('div', { className: 'skeleton' })
      )
    );

    const params = buildQueryParams();
    try {
      const [logsRes, statRes] = await Promise.all([
        fetchLogs(params),
        fetchLogStat(params).catch((statErr) => {
          if (isSessionChangedError(statErr)) throw statErr;
          return null;
        }),
      ]);
      if (!isLive() || seq !== loadSeq) return;
      const items = Array.isArray(logsRes?.items) ? logsRes.items : [];
      const total = Number.isFinite(Number(logsRes?.total)) ? Number(logsRes.total) : items.length;
      if (!clamped && items.length === 0 && page > 0 && total > 0) {
        page = Math.max(0, Math.ceil(total / pageSize) - 1);
        return loadData(true);
      }
      state.logsData = logsRes;
      state.logsStatData = statRes;
      paintLogs();
    } catch (err) {
      if (!isLive() || seq !== loadSeq) return;
      if (isSessionChangedError(err)) {
        if (typeof onIdentityChanged === 'function') onIdentityChanged(err);
        return;
      }
      bodyWrap.replaceChildren(errorBanner(err?.message || '读取调用日志失败', () => loadData(false)));
      paginationWrap.hidden = true;
      paginationWrap.replaceChildren();
    }
  };

  const header = el('div', { className: 'wd-page-head' },
    el('div', { className: 'stack-xs' },
      el('h1', { className: 'section-heading', text: admin ? '全局调用日志' : '我的调用日志' }),
      el('p', {
        className: 'subtle-text',
        text: (admin ? '查看全服脱敏调用流水；' : `${user?.display_name || user?.username || '当前账号'} 的脱敏调用流水；`) +
          '严禁且永不展示原始密钥、Cookie 或对话正文。',
      })
    ),
    el('div', { className: 'flex-row wd-page-actions' },
      rangeSelect,
      sizeSelect,
      button('刷新', { icon: 'refresh', onclick: loadData })
    )
  );

  const filterBar = el('div', { className: 'glass-card card-pad-sm stack-sm wd-toolbar-col' },
    el('div', { className: 'filter-pills', role: 'group', 'aria-label': '日志类型筛选' },
      ...[
        [0, '全部记录'],
        [2, '模型调用'],
        [5, '调用异常'],
        [3, '管理操作'],
      ].map(([tVal, lbl]) => {
        const btn = el('button', {
          type: 'button',
          className: 'pill-btn' + (logType === tVal ? ' active' : ''),
          'aria-pressed': String(logType === tVal),
          text: lbl,
          onclick: () => setType(tVal),
        });
        typeButtons.set(tVal, btn);
        return btn;
      })
    ),
    el('div', { className: 'wd-logs-filters' },
      el('div', { className: 'search-box' }, icon('models', 'sm'), modelInput),
      el('div', { className: 'search-box' }, icon('key', 'sm'), tokenInput),
      userInput ? el('div', { className: 'search-box' }, icon('user', 'sm'), userInput) : null,
      el('div', { className: 'flex-row wd-logs-filter-btns' },
        button('查询', { size: 'sm', variant: 'primary', icon: 'search', onclick: applySearch }),
        button('重置', {
          size: 'sm',
          variant: 'ghost',
          onclick: () => {
            modelInput.value = '';
            tokenInput.value = '';
            if (userInput) userInput.value = '';
            modelName = '';
            tokenName = '';
            username = '';
            logType = 0;
            rangeDays = 7;
            rangeSelect.value = '7';
            setType(0);
          },
        })
      )
    )
  );

  container.replaceChildren(
    el('div', { className: 'stack-lg wd-logs-page' },
      header,
      kpiWrap,
      filterBar,
      bodyWrap,
      paginationWrap
    )
  );

  if (state.logsData) {
    paintLogs();
  }
  loadData(false);

  return () => {
    mounted = false;
  };
}
