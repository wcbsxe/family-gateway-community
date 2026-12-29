// Model Plaza view: member (/api/user/models) & admin (/api/models/) with Family Gateway 503 congestion & quota pool integration.

import { icon } from './icons.js';
import { state, currentGroupView } from './state.js';
import * as apiMod from './api.js';
import { fetchUserModels, fetchAdminModels } from './api.js';
import {
  el,
  button,
  badge,
  congestionBanner,
  emptyState,
  errorBanner,
  copyText,
  formatTokens,
  formatApprox,
  formatDateCST,
  MODEL_TITLES,
} from './components.js';

export function inferModelProvider(modelId, ownedBy = '') {
  const id = String(modelId || '').toLowerCase();
  const owner = String(ownedBy || '').toLowerCase();
  if (id.includes('gemini') || id.includes('gemma') || owner.includes('google')) return 'Google / Gemini';
  if (id.includes('claude') || owner.includes('anthropic')) return 'Anthropic / Claude';
  if (id.startsWith('gpt') || /^o[134]/.test(id) || id.includes('chatgpt') || owner.includes('openai')) return 'OpenAI';
  if (id.includes('deepseek') || owner.includes('deepseek')) return 'DeepSeek';
  if (id.includes('qwen') || owner.includes('alibaba') || owner.includes('qwen')) return 'Qwen / 通义';
  if (id.includes('llama') || owner.includes('meta')) return 'Meta / Llama';
  if (id.includes('grok') || owner.includes('xai')) return 'xAI / Grok';
  if (ownedBy) return String(ownedBy);
  return '其他模型';
}

function normalizeModelKey(id) {
  return String(id || '').trim().toLowerCase();
}

export function matchCongestionInfo(modelId, congestion) {
  const models = congestion?.models;
  if (!models || typeof models !== 'object') return null;
  const target = normalizeModelKey(modelId);
  if (!target) return null;
  if (models[target]) return { key: target, ...models[target] };
  for (const [k, v] of Object.entries(models)) {
    const nk = normalizeModelKey(k);
    if (nk && (target === nk || target.startsWith(nk + '-') || target.includes(nk))) {
      return { key: k, ...v };
    }
  }
  return null;
}

export function matchQuotaPoolInfo(modelId, quotaPools) {
  if (!quotaPools || typeof quotaPools !== 'object') return null;
  const target = normalizeModelKey(modelId);
  if (!target) return null;
  if (quotaPools[target]) return { key: target, pool: quotaPools[target] };
  for (const [k, pool] of Object.entries(quotaPools)) {
    const nk = normalizeModelKey(k);
    if (nk && (target === nk || target.startsWith(nk + '-') || target.includes(nk))) {
      return { key: k, pool };
    }
  }
  return null;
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

function isNumericOnlyId(value) {
  return /^\d+$/.test(String(value ?? '').trim());
}

/**
 * Resolves the real callable model name, strictly distinguishing DB numeric PKs from model IDs.
 * Never returns a pure numeric database ID (e.g. 42 or "42") as a callable model name.
 */
export function resolveCallableModelId(raw) {
  if (typeof raw === 'string') {
    const s = raw.trim();
    return s && !isNumericOnlyId(s) ? s : '';
  }
  if (!raw || typeof raw !== 'object') return '';
  const nameCandidates = [
    raw.callable_id,
    raw.model_id,
    raw.model_name,
    raw.model,
    raw.slug,
    raw.name,
  ];
  for (const cand of nameCandidates) {
    if (typeof cand !== 'string') continue;
    const s = cand.trim();
    if (s && !isNumericOnlyId(s)) return s;
  }
  if (typeof raw.id === 'string') {
    const s = raw.id.trim();
    if (s && !isNumericOnlyId(s)) return s;
  }
  return '';
}

function normalizeModelItem(raw) {
  if (typeof raw === 'string') {
    const id = resolveCallableModelId(raw);
    if (!id) return null;
    return {
      id,
      dbId: null,
      displayTitle: MODEL_TITLES[id] ? `Gemini ${MODEL_TITLES[id]}` : id,
      provider: inferModelProvider(id),
      description: '',
      groups: [],
      endpoints: [],
      isFamilyCore: Boolean(MODEL_TITLES[id]),
    };
  }
  const id = resolveCallableModelId(raw);
  if (!id) return null;
  const dbId = Number.isFinite(Number(raw?.record_id))
    ? Number(raw.record_id)
    : Number.isFinite(Number(raw?.db_id))
      ? Number(raw.db_id)
      : (isNumericOnlyId(raw?.id) ? Number(raw.id) : null);
  const ownedBy = raw?.owned_by || raw?.vendor_name || raw?.provider || '';
  const groups = Array.isArray(raw?.enable_groups)
    ? raw.enable_groups.filter(Boolean).map(String)
    : Array.isArray(raw?.groups)
      ? raw.groups.filter(Boolean).map(String)
      : raw?.group
        ? [String(raw.group)]
        : [];
  const endpoints = Array.isArray(raw?.supported_endpoint_types)
    ? raw.supported_endpoint_types.filter(Boolean).map(String)
    : [];
  const desc = typeof raw?.description === 'string' ? raw.description.trim() : '';

  return {
    id,
    dbId,
    displayTitle: MODEL_TITLES[id] ? `Gemini ${MODEL_TITLES[id]}` : (raw?.display_name || id),
    provider: inferModelProvider(id, ownedBy),
    description: desc,
    groups,
    endpoints,
    isFamilyCore: Boolean(MODEL_TITLES[id]),
  };
}

function buildPoolChips(poolMatch, shared) {
  if (!poolMatch?.pool) return null;
  const p = poolMatch.pool;
  const chips = [];
  if (p.daily_cooldown) {
    const dim = { request: '次数', token: 'Token', unknown: '额度' }[p.daily_cooldown.dimension] || '额度';
    chips.push(badge(`每日${dim}冷却中 · 预计 ${formatDateCST(p.daily_cooldown.until_ms)} 恢复`, 'warn', true));
  } else if (p.reference && p.estimated_remaining) {
    const remReq = Math.max(0, Number(p.estimated_remaining.requests || 0));
    const remTok = Math.max(0, Number(p.estimated_remaining.tokens || 0));
    chips.push(badge(`池剩余约 ${formatTokens(remReq)} 次 · ${formatApprox(remTok)} Token`, remReq <= 5 ? 'warn' : 'ok'));
  }
  chips.push(badge(shared ? '共享额度池' : '独享额度池', shared ? 'info' : 'ok'));
  return el('div', { className: 'wd-model-pool-row' }, ...chips);
}

async function loadAdminModelCatalog(maxPages = 20, pageSize = 100) {
  if (typeof apiMod.fetchAllAdminModels === 'function') {
    const res = await apiMod.fetchAllAdminModels({ pageSize, maxPages });
    const items = Array.isArray(res?.items) ? res.items : [];
    return {
      items,
      total: Number.isFinite(Number(res?.total)) ? Number(res.total) : items.length,
      pagesLoaded: Number(res?.pagesLoaded || 1),
      truncated: Boolean(res?.truncated),
    };
  }
  // Bounded pagination fallback for older baseline api.js without fetchAllAdminModels
  const safeMaxPages = Math.max(1, Math.min(50, Math.floor(Number(maxPages) || 20)));
  const safeSize = Math.max(1, Math.min(100, Math.floor(Number(pageSize) || 100)));
  const collected = [];
  let total = 0;
  let pagesLoaded = 0;
  let truncated = false;
  let seenCount = 0;
  for (let page = 0; page < safeMaxPages; page += 1) {
    const paged = await fetchAdminModels({ page, size: safeSize });
    pagesLoaded += 1;
    const pageItems = Array.isArray(paged?.items) ? paged.items : [];
    if (Number.isFinite(Number(paged?.total))) total = Number(paged.total);
    if (!pageItems.length) break;
    collected.push(...pageItems);
    seenCount += pageItems.length;
    if (pageItems.length < safeSize) break;
    if (total > 0 && seenCount >= total) break;
    if (page === safeMaxPages - 1) {
      truncated = total > 0 ? seenCount < total : true;
    }
  }
  return { items: collected, total: total || collected.length, pagesLoaded, truncated };
}

export function renderModelsView(
  container,
  { admin = false, congestion = null, quotaPools = null, onTryModel, onRefresh, onIdentityChanged } = {}
) {
  if (!container) return () => {};
  const gen = state.generation;
  let mounted = true;
  const isLive = () => mounted && gen === state.generation;

  const effectiveCongestion = congestion || state.usageData?.congestion || currentGroupView(state.overview)?.congestion || null;
  const effectivePools = quotaPools || state.usageData?.quota?.pools || null;
  const isSharedPool = Boolean(state.usageData?.shared);

  let keyword = '';
  let activeFilter = 'all'; // 'all' | 'family' | provider:<name> | group:<name>
  let loadSeq = 0;
  let localItems = Array.isArray(state.modelsData) ? state.modelsData : [];

  const pillsWrap = el('div', { className: 'filter-pills', role: 'group', 'aria-label': '模型分组与厂商筛选' });
  const statsEl = el('span', { className: 'subtle-text tabular' });
  const truncationSlot = el('div', { className: 'wd-models-truncation-slot' });
  const gridWrap = el('div', { className: 'stack-md' });

  const searchInput = el('input', {
    type: 'search',
    className: 'input',
    placeholder: '搜索模型 ID、别称或厂商…',
    'aria-label': '搜索模型',
    oninput: () => {
      keyword = String(searchInput.value || '').trim().toLowerCase();
      paintModels();
    },
  });

  const getNormalizedItems = () => {
    const raw = Array.isArray(localItems) ? localItems : [];
    const seen = new Set();
    const list = [];
    for (const item of raw) {
      const norm = normalizeModelItem(item);
      if (!norm || !norm.id || seen.has(norm.id)) continue;
      seen.add(norm.id);
      list.push(norm);
    }
    list.sort((a, b) => {
      if (a.isFamilyCore !== b.isFamilyCore) return a.isFamilyCore ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
    return list;
  };

  const paintFilterPills = (items) => {
    const pills = [['all', `全部 (${items.length})`]];
    const familyCount = items.filter((m) => m.isFamilyCore || matchQuotaPoolInfo(m.id, effectivePools)).length;
    if (familyCount > 0) pills.push(['family', `家庭主力 (${familyCount})`]);

    const providerCounts = new Map();
    const groupCounts = new Map();
    for (const m of items) {
      providerCounts.set(m.provider, (providerCounts.get(m.provider) || 0) + 1);
      for (const g of m.groups) {
        groupCounts.set(g, (groupCounts.get(g) || 0) + 1);
      }
    }
    for (const [prov, cnt] of [...providerCounts.entries()].sort((a, b) => b[1] - a[1])) {
      pills.push([`provider:${prov}`, `${prov} (${cnt})`]);
    }
    for (const [grp, cnt] of [...groupCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
      pills.push([`group:${grp}`, `分组: ${grp} (${cnt})`]);
    }

    if (!pills.some(([k]) => k === activeFilter)) activeFilter = 'all';

    pillsWrap.replaceChildren(
      ...pills.map(([key, label]) =>
        el('button', {
          type: 'button',
          className: 'pill-btn' + (activeFilter === key ? ' active' : ''),
          'aria-pressed': String(activeFilter === key),
          text: label,
          onclick: () => {
            activeFilter = key;
            paintModels();
          },
        })
      )
    );
  };

  const paintModels = () => {
    const allItems = getNormalizedItems();
    paintFilterPills(allItems);

    const filtered = allItems.filter((m) => {
      if (activeFilter === 'family' && !m.isFamilyCore && !matchQuotaPoolInfo(m.id, effectivePools)) {
        return false;
      }
      if (activeFilter.startsWith('provider:') && m.provider !== activeFilter.slice('provider:'.length)) {
        return false;
      }
      if (activeFilter.startsWith('group:') && !m.groups.includes(activeFilter.slice('group:'.length))) {
        return false;
      }
      if (keyword) {
        const hay = `${m.id} ${m.displayTitle} ${m.provider} ${m.description} ${m.groups.join(' ')}`.toLowerCase();
        if (!hay.includes(keyword)) return false;
      }
      return true;
    });

    statsEl.textContent = `显示 ${filtered.length} / ${allItems.length} 个模型`;

    if (!filtered.length) {
      gridWrap.replaceChildren(
        el('div', { className: 'glass-card card-pad' },
          emptyState(
            allItems.length ? '没有匹配的模型' : '当前暂无可用模型目录',
            allItems.length
              ? '尝试调整关键词或切换上方筛选标签。'
              : '请联系管理员确认账号分组或渠道模型配置。'
          )
        )
      );
      return;
    }

    const grid = el('div', { className: 'wd-models-grid' });
    for (const m of filtered) {
      const cong = matchCongestionInfo(m.id, effectiveCongestion);
      const poolMatch = matchQuotaPoolInfo(m.id, effectivePools);

      let healthChip = null;
      if (cong && cong.overloaded >= 2) {
        const wait = cong.avg_wait_s > 0 ? ` · 均等 ${cong.avg_wait_s}s` : '';
        healthChip = badge(`拥挤 ${cong.overloaded} 次 503${wait}`, 'warn', true);
      } else if (cong && cong.overloaded === 1) {
        healthChip = badge('近期 1 次 503', 'info', true);
      } else if (poolMatch || m.isFamilyCore) {
        healthChip = badge('运行平稳', 'ok', true);
      }

      const card = el('article', {
        className: 'glass-card card-pad stack-sm interactive wd-model-card' + (cong && cong.overloaded >= 2 ? ' is-congested' : ''),
      },
        el('div', { className: 'wd-model-head' },
          el('div', { className: 'wd-model-title-group' },
            el('h3', { className: 'card-title wd-model-title', text: m.displayTitle }),
            el('div', { className: 'tag-row' },
              badge(m.provider, 'muted'),
              m.isFamilyCore ? badge('家庭主力', 'info') : null,
              healthChip
            )
          )
        ),
        el('div', { className: 'wd-model-id-row' },
          el('code', { className: 'mono wd-model-id', text: m.id }),
          button('复制 ID', {
            size: 'sm',
            variant: 'ghost',
            icon: 'copy',
            iconOnly: true,
            title: `复制模型 ID：${m.id}`,
            onclick: () => copyText(m.id, `已复制模型 ID：${m.id}`),
          })
        ),
        buildPoolChips(poolMatch, isSharedPool),
        m.description ? el('p', { className: 'subtle-text wd-model-desc', text: m.description }) : null,
        m.groups.length || m.endpoints.length
          ? el('div', { className: 'tag-row' },
              ...m.groups.slice(0, 4).map((g) => el('span', { className: 'chip', text: `组:${g}` })),
              ...m.endpoints.slice(0, 3).map((ep) => el('span', { className: 'chip mono', text: ep }))
            )
          : null,
        el('div', { className: 'wd-model-actions' },
          button('复制模型 ID', {
            size: 'sm',
            icon: 'copy',
            onclick: () => copyText(m.id, `已复制模型 ID：${m.id}`),
          }),
          typeof onTryModel === 'function'
            ? button('在演练场对话', {
                size: 'sm',
                variant: 'primary',
                icon: 'playground',
                onclick: () => onTryModel(m.id),
              })
            : null
        )
      );
      grid.append(card);
    }
    gridWrap.replaceChildren(grid);
  };

  const paintTruncationNotice = (truncated, loadedCount, totalCount) => {
    if (!truncated) {
      truncationSlot.replaceChildren();
      return;
    }
    const totalLabel = totalCount > loadedCount ? ` / ${totalCount}` : '';
    truncationSlot.replaceChildren(
      el('div', { className: 'banner banner-warn', role: 'status' },
        el('div', { className: 'banner-body' },
          el('div', { className: 'banner-title' }, icon('alert', 'sm'), '模型目录已达单次加载上限'),
          el('span', {
            text: `当前仅加载前 ${loadedCount}${totalLabel} 个模型，未将其缓存为完整目录。请通过原生模型页查看全部条目。`,
          })
        ),
        el('a', { className: 'btn btn-sm', href: '/models?ui=native' },
          el('span', { text: '原生模型页' }),
          icon('external', 'sm')
        )
      )
    );
  };

  const loadModels = async () => {
    const seq = ++loadSeq;
    if (!localItems.length) {
      gridWrap.replaceChildren(
        el('div', { className: 'glass-card card-pad stack-sm' },
          el('div', { className: 'skeleton' }),
          el('div', { className: 'skeleton' }),
          el('div', { className: 'skeleton' })
        )
      );
    }
    try {
      let items = [];
      let truncated = false;
      let total = 0;
      if (admin) {
        try {
          const catalog = await loadAdminModelCatalog(20, 100);
          items = catalog.items;
          truncated = catalog.truncated;
          total = catalog.total;
        } catch (err) {
          if (isSessionChangedError(err)) throw err;
          items = await fetchUserModels();
          truncated = false;
          total = items.length;
        }
        if (!items.length && !truncated) {
          try {
            items = await fetchUserModels();
            total = items.length;
          } catch (err) {
            if (isSessionChangedError(err)) throw err;
            // keep empty list
          }
        }
      } else {
        items = await fetchUserModels();
        total = items.length;
      }
      if (!isLive() || seq !== loadSeq) return;
      localItems = items;
      // Never cache a truncated partial list as the complete catalog
      if (truncated) {
        state.modelsData = null;
      } else {
        state.modelsData = items;
      }
      paintTruncationNotice(truncated, items.length, total);
      paintModels();
    } catch (err) {
      if (!isLive() || seq !== loadSeq) return;
      if (isSessionChangedError(err)) {
        if (typeof onIdentityChanged === 'function') onIdentityChanged(err);
        return;
      }
      gridWrap.replaceChildren(errorBanner(err?.message || '读取模型目录失败', loadModels));
    }
  };

  const header = el('div', { className: 'wd-page-head' },
    el('div', { className: 'stack-xs' },
      el('h1', { className: 'section-heading', text: admin ? '模型广场（全局目录）' : '模型广场' }),
      el('p', { className: 'subtle-text', text: '一键复制模型 ID，实时联动家庭网关 503 高峰拥挤监测与可用额度池状态。' })
    ),
    el('div', { className: 'flex-row wd-page-actions' },
      button('刷新目录', {
        icon: 'refresh',
        onclick: async () => {
          await loadModels();
          if (typeof onRefresh === 'function') onRefresh();
        },
      })
    )
  );

  const toolbar = el('div', { className: 'glass-card card-pad-sm stack-sm wd-toolbar-col' },
    el('div', { className: 'wd-toolbar-row' },
      el('div', { className: 'search-box' }, icon('search', 'sm'), searchInput),
      statsEl
    ),
    pillsWrap
  );

  container.replaceChildren(
    el('div', { className: 'stack-lg wd-models-page' },
      header,
      congestionBanner(effectiveCongestion, 'modelsCongestion'),
      truncationSlot,
      toolbar,
      gridWrap
    )
  );

  if (Array.isArray(localItems) && localItems.length) {
    paintModels();
  }
  loadModels();

  return () => {
    mounted = false;
  };
}
