// Soft-light SSE Streaming Playground workbench with collapsible reasoning card,
// lifecycle-safe internal navigation resume, strict SSE finish-state handling,
// memory-only key cache clear, latest-wins token switching, and prod-admin guard.

import { icon } from './icons.js';
import * as stateMod from './state.js';
import { state } from './state.js';
import * as apiMod from './api.js';
import {
  fetchUserModels,
  fetchAdminModels,
  fetchTokens,
  revealTokenKey,
  streamPlaygroundChat,
} from './api.js';
import {
  el,
  button,
  badge,
  copyText,
  toast,
  formatTokens,
  formatDateCST,
  MODEL_TITLES,
} from './components.js';

const STARTER_PROMPTS = [
  '用三句话介绍如何在客户端接入白龙控制台。',
  '写一个简洁的 JavaScript 防抖函数并说明适用场景。',
  '帮我把一段工作周报润色得更清晰精炼。',
];

let msgSeq = 0;
let runSeq = 0;
let mountSeq = 0;
let keyOpSeq = 0;

// Module-level active stream handle so internal route switch / theme toggle can seamlessly re-attach
let activeRun = null; // { runId, gen, msgId, controller, userAborted, cleared, sendingLock }
let activeView = null; // { mountId, gen, updateMessage, syncComposer, onThreadChanged }

// Non-sensitive UI draft scoped strictly to current auth generation (NEVER stores plaintext keys!)
let draftGen = -1;
let draftState = {
  paramsOpen: false,
  systemPrompt: '',
  temperatureVal: 0.7,
  maxTokensVal: '',
  promptDraft: '',
  userSelectedModel: false,
  selectedModelValue: '',
};

function syncDraftGeneration() {
  if (draftGen !== state.generation) {
    draftGen = state.generation;
    draftState = {
      paramsOpen: false,
      systemPrompt: '',
      temperatureVal: 0.7,
      maxTokensVal: '',
      promptDraft: '',
      userSelectedModel: false,
      selectedModelValue: '',
    };
  }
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

function invokeSensitiveCacheClear() {
  if (typeof stateMod.clearRevealedKeys === 'function') {
    try { stateMod.clearRevealedKeys(); } catch { /* ignore */ }
  } else {
    state.revealedKeys.clear();
  }
  try { apiMod.clearSensitiveCache?.(); } catch { /* ignore */ }
  try { stateMod.clearSensitiveCache?.(); } catch { /* ignore */ }
  try { stateMod.clearSensitiveCaches?.(); } catch { /* ignore */ }
  try { stateMod.clearPlaygroundSensitive?.(); } catch { /* ignore */ }
}

function isNumericOnlyId(value) {
  return /^\d+$/.test(String(value ?? '').trim());
}

function resolveCallableModelId(raw) {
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

export function extractModelIds(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = resolveCallableModelId(item);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function isProductionAdminWithoutSlot(user, admin = false, overview = state.overview) {
  const isAdminUser = Boolean(admin || Number(user?.id) === 1 || Number(user?.role) >= 100);
  if (!isAdminUser) return false;
  if (overview && overview.allow_shared === true) return false;
  return true;
}

export function isIncompleteAssistantMessage(msg) {
  if (!msg || msg.role !== 'assistant') return false;
  return Boolean(
    msg.incomplete ||
    msg.aborted ||
    msg.error ||
    (msg.finishStatus && msg.finishStatus !== 'completed')
  );
}

export function buildChatPayloadMessages(systemPrompt, historyMessages) {
  const out = [];
  const sys = String(systemPrompt || '').trim();
  if (sys) out.push({ role: 'system', content: sys });
  for (const m of Array.isArray(historyMessages) ? historyMessages : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (m.role === 'assistant' && isIncompleteAssistantMessage(m) && !m.keepInHistory) {
      // Incomplete / stopped / length-capped / errored replies are excluded by default
      continue;
    }
    const text = String(m.content || '').trim();
    if (!text) continue;
    out.push({ role: m.role, content: text });
  }
  return out;
}

function friendlyStreamError(err) {
  if (err?.name === 'AbortError') return '';
  const status = Number(err?.status || 0);
  if (status === 401) return 'API Key 无效、已过期或被禁用，请重新选择或粘贴有效令牌。';
  if (status === 403) return '当前账号无权限调用该模型，或对应上游槽位已暂停。';
  if (status === 429) return '请求过于频繁或触发速率限制，请稍候片刻再试。';
  if (status === 503) return '上游高峰拥挤或网关正在维护，建议稍后重试或切换至 4 Neon / 3.8 Flash。';
  return err?.message || '流式对话请求失败，请检查模型与令牌状态。';
}

/**
 * Classifies SSE playground stream outcome into 5 explicit terminal states.
 * Never swallows incomplete streams, max-length cutoffs, or upstream errors.
 */
export function classifyStreamOutcome({ res = null, err = null, userAborted = false, signalAborted = false } = {}) {
  if (userAborted || err?.name === 'AbortError' || signalAborted) {
    return {
      finishStatus: 'aborted',
      incomplete: true,
      aborted: true,
      error: '',
      note: '已主动停止生成，回复可能不完整。',
    };
  }

  if (err) {
    const code = String(err?.code || err?.data?.code || '').trim().toUpperCase();
    if (
      code === 'STREAM_INCOMPLETE' ||
      code === 'INCOMPLETE_STREAM' ||
      code === 'PREMATURE_EOF' ||
      code === 'STREAM_INTERRUPTED' ||
      err?.incomplete === true
    ) {
      return {
        finishStatus: 'interrupted',
        incomplete: true,
        aborted: false,
        error: err?.message || '流式连接异常中断，已保留接收到的正文（未自动重试）。',
        note: '流式连接异常中断，回复可能不完整（未自动重试）。',
      };
    }
    return {
      finishStatus: 'error',
      incomplete: true,
      aborted: false,
      error: friendlyStreamError(err),
      note: '上游或网络请求异常，回复可能不完整（未自动重试）。',
    };
  }

  const r = res && typeof res === 'object' ? res : {};
  const finishReason = String(r.finishReason ?? r.finish_reason ?? '').trim().toLowerCase();
  const completionStatus = String(r.completionStatus ?? r.completion_status ?? r.status ?? '').trim().toLowerCase();

  if (r.error) {
    const errMsg = typeof r.error === 'string'
      ? r.error
      : (r.error?.message || '上游返回流式错误，已保留接收到的正文（未自动重试）。');
    return {
      finishStatus: 'error',
      incomplete: true,
      aborted: false,
      error: errMsg,
      note: '上游返回错误，回复可能不完整（未自动重试）。',
    };
  }

  if (
    completionStatus === 'length' ||
    completionStatus === 'truncated' ||
    finishReason === 'length' ||
    finishReason === 'max_tokens' ||
    finishReason === 'max_output_tokens' ||
    r.truncated === true
  ) {
    return {
      finishStatus: 'length',
      incomplete: true,
      aborted: false,
      error: '',
      note: '已达到输出长度上限，回复可能不完整。',
    };
  }

  if (completionStatus === 'malformed') {
    return {
      finishStatus: 'malformed',
      incomplete: true,
      aborted: false,
      error: '',
      note: '上游流式数据格式异常，回复可能不完整（未自动重试）。',
    };
  }

  if (
    completionStatus === 'incomplete' ||
    completionStatus === 'interrupted' ||
    completionStatus === 'premature_eof' ||
    completionStatus === 'aborted' ||
    r.incomplete === true ||
    r.completed === false ||
    r.sawDone === false ||
    r.done === false
  ) {
    return {
      finishStatus: completionStatus === 'aborted' ? 'aborted' : 'interrupted',
      incomplete: true,
      aborted: completionStatus === 'aborted',
      error: '',
      note: '流式连接异常中断，回复可能不完整（未自动重试）。',
    };
  }

  return {
    finishStatus: 'completed',
    incomplete: false,
    aborted: false,
    error: '',
    note: '',
  };
}

/**
 * Cancels any in-flight playground stream immediately.
 * Called on logout, SESSION_CHANGED, multi-tab logout/switch, or clearing chat.
 */
export function cancelPlaygroundRun({ clearMessages = false } = {}) {
  keyOpSeq += 1;
  if (activeRun) {
    activeRun.cleared = true;
    activeRun.userAborted = true;
    try {
      activeRun.controller?.abort();
    } catch {
      // ignore abort error
    }
    activeRun = null;
  }
  if (state.playgroundController) {
    try {
      state.playgroundController.abort();
    } catch {
      // ignore abort error
    }
    state.playgroundController = null;
  }
  state.playgroundStreaming = false;
  if (clearMessages) {
    state.playgroundMessages = [];
    state.playgroundKey = '';
    invokeSensitiveCacheClear();
    draftGen = -1;
    syncDraftGeneration();
    activeView = null;
  } else {
    activeView?.syncComposer?.();
  }
}

export function renderPlaygroundView(
  container,
  { admin = false, user = null, initialModel = '', onGoTokens, onIdentityChanged } = {}
) {
  if (!container) return () => {};
  const gen = state.generation;
  const mountId = ++mountSeq;
  syncDraftGeneration();

  const prodAdminBlocked = isProductionAdminWithoutSlot(user, admin, state.overview);
  const isMounted = () => activeView?.mountId === mountId && gen === state.generation;

  const cleanInitialModel = resolveCallableModelId(initialModel);
  if (cleanInitialModel) {
    state.playgroundModel = cleanInitialModel;
    draftState.userSelectedModel = true;
    draftState.selectedModelValue = cleanInitialModel;
  } else if (draftState.userSelectedModel && draftState.selectedModelValue) {
    state.playgroundModel = draftState.selectedModelValue;
  }

  // Reconcile orphaned streaming flag if no live run belongs to this generation
  if (activeRun && activeRun.gen !== gen) {
    activeRun = null;
    state.playgroundStreaming = false;
  } else if (!activeRun && state.playgroundStreaming) {
    state.playgroundStreaming = false;
  }

  let manualAdminOverride = Boolean(state.playgroundKey);
  let showKey = false;
  let userTokens = [];
  const msgNodesById = new Map();

  const modelSelect = el('select', {
    id: 'pgModelSelect',
    className: 'select wd-pg-model-select',
    'aria-label': '选择对话模型',
    onchange: () => {
      const next = resolveCallableModelId(modelSelect.value);
      if (!next) return;
      state.playgroundModel = next;
      draftState.userSelectedModel = true;
      draftState.selectedModelValue = next;
    },
  });

  const tokenSelect = el('select', {
    id: 'pgTokenSelect',
    className: 'select wd-pg-token-select',
    'aria-label': '选择已有令牌',
    hidden: true,
    onchange: async () => {
      const id = Number(tokenSelect.value);
      if (!id) {
        keyOpSeq += 1;
        return;
      }
      await pullSingleTokenKey(id);
    },
  });

  const keyInput = el('input', {
    id: 'pgKeyInput',
    type: 'password',
    className: 'input mono wd-pg-key-input',
    autocomplete: 'off',
    spellcheck: 'false',
    value: state.playgroundKey || '',
    placeholder: '点击“拉取我的令牌”或临时粘贴 sk-...（仅存于内存）',
    oninput: () => {
      // Typing directly supersedes any in-flight revealTokenKey response
      keyOpSeq += 1;
      state.playgroundKey = String(keyInput.value || '').trim();
      syncComposerState();
    },
  });

  const keyEyeBtn = button('显示 Key', {
    icon: 'eye',
    iconOnly: true,
    variant: 'ghost',
    size: 'sm',
    onclick: () => {
      showKey = !showKey;
      keyInput.type = showKey ? 'text' : 'password';
      keyEyeBtn.replaceChildren(icon(showKey ? 'eyeOff' : 'eye', 'sm'));
      keyEyeBtn.title = showKey ? '隐藏 Key' : '显示 Key';
      keyEyeBtn.setAttribute('aria-label', showKey ? '隐藏 Key' : '显示 Key');
    },
  });

  const keyClearBtn = button('清空 Key', {
    icon: 'x',
    iconOnly: true,
    variant: 'ghost',
    size: 'sm',
    title: '从内存清空当前 Key',
    onclick: () => {
      // Invalidate ALL pending reveal/pull requests so they can never refill keyInput
      keyOpSeq += 1;
      state.playgroundKey = '';
      keyInput.value = '';
      tokenSelect.value = '';
      state.revealedKeys.clear();
      invokeSensitiveCacheClear();
      syncComposerState();
      toast('已从内存清空当前演练场令牌', 'info', 1800);
    },
  });

  const pullKeyBtn = button('拉取我的令牌', {
    size: 'sm',
    icon: 'key',
    onclick: () => loadAndPullUserTokens(),
  });

  const sysInput = el('textarea', {
    className: 'textarea',
    rows: 2,
    placeholder: '可选：系统提示词（System Prompt）',
    value: draftState.systemPrompt,
    oninput: () => {
      draftState.systemPrompt = sysInput.value;
    },
  });

  const tempInput = el('input', {
    className: 'input tabular',
    type: 'number',
    min: '0',
    max: '2',
    step: '0.1',
    value: String(draftState.temperatureVal),
    oninput: () => {
      const n = Number(tempInput.value);
      if (Number.isFinite(n)) draftState.temperatureVal = Math.max(0, Math.min(2, n));
    },
  });

  const maxTokInput = el('input', {
    className: 'input tabular',
    type: 'number',
    min: '64',
    step: '128',
    value: draftState.maxTokensVal,
    placeholder: '留空使用模型默认上限',
    oninput: () => {
      draftState.maxTokensVal = maxTokInput.value;
    },
  });

  const paramsBox = el('div', { className: 'wd-pg-params', hidden: !draftState.paramsOpen },
    el('div', { className: 'form-grid-2' },
      el('label', { className: 'field' },
        el('span', { className: 'field-label', text: '温度（Temperature，0 - 2）' }),
        tempInput
      ),
      el('label', { className: 'field' },
        el('span', { className: 'field-label', text: '最大输出 Token（可选）' }),
        maxTokInput
      )
    ),
    el('label', { className: 'field' },
      el('span', { className: 'field-label', text: '系统提示词（仅当前会话内存有效）' }),
      sysInput
    )
  );

  const paramsToggleBtn = button('参数', {
    size: 'sm',
    variant: 'ghost',
    icon: 'sliders',
    onclick: () => {
      draftState.paramsOpen = !draftState.paramsOpen;
      paramsBox.hidden = !draftState.paramsOpen;
    },
  });

  const clearChatBtn = button('清空对话', {
    size: 'sm',
    variant: 'ghost',
    icon: 'trash',
    onclick: () => {
      // Rule: cancel in-flight generation FIRST, then clear messages
      if (activeRun) {
        activeRun.cleared = true;
        activeRun.userAborted = true;
        try {
          activeRun.controller?.abort();
        } catch {
          // ignore
        }
        activeRun = null;
      }
      if (state.playgroundController) {
        try {
          state.playgroundController.abort();
        } catch {
          // ignore
        }
        state.playgroundController = null;
      }
      state.playgroundStreaming = false;
      state.playgroundMessages = [];
      draftState.promptDraft = '';
      promptInput.value = '';
      msgNodesById.clear();
      renderThread();
      syncComposerState();
      toast('已取消在途生成并清空对话记录', 'info', 1800);
    },
  });

  const threadEl = el('div', { className: 'wd-pg-thread', role: 'log', 'aria-live': 'polite' });

  const promptInput = el('textarea', {
    id: 'pgPromptInput',
    className: 'textarea wd-pg-prompt',
    rows: 2,
    value: draftState.promptDraft,
    placeholder: '输入对话内容，按 Enter 发送（Shift + Enter 换行）…',
    oninput: () => {
      draftState.promptDraft = promptInput.value;
    },
    onkeydown: (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        sendPrompt();
      }
    },
  });

  const sendBtn = button('发送', {
    id: 'pgSendBtn',
    variant: 'primary',
    icon: 'send',
    onclick: () => sendPrompt(),
  });

  const stopBtn = button('停止生成', {
    id: 'pgStopBtn',
    variant: 'danger',
    icon: 'stop',
    onclick: () => stopStreaming(),
  });
  stopBtn.hidden = true;

  const workbenchWrap = el('div', { className: 'stack-md wd-pg-workbench' });
  const adminNoticeSlot = el('div', { className: 'wd-pg-admin-slot' });

  const scrollThreadToBottom = () => {
    if (typeof threadEl.scrollHeight === 'number') {
      threadEl.scrollTop = threadEl.scrollHeight;
    }
  };

  const populateModelOptions = (ids, preserveUserChoice = false) => {
    const cleanIds = extractModelIds(ids);
    const fallbackIds = Object.keys(MODEL_TITLES);
    const baseList = cleanIds.length ? cleanIds : fallbackIds;

    const currentValid = resolveCallableModelId(state.playgroundModel);
    const selectedFromDraft = draftState.userSelectedModel ? resolveCallableModelId(draftState.selectedModelValue) : '';
    const list = [...baseList];

    // Never overwrite user's explicit model selection when async model list finishes loading
    let desired = '';
    if (preserveUserChoice && selectedFromDraft) {
      if (!list.includes(selectedFromDraft)) list.unshift(selectedFromDraft);
      desired = selectedFromDraft;
    } else if (selectedFromDraft && list.includes(selectedFromDraft)) {
      desired = selectedFromDraft;
    } else if (currentValid && list.includes(currentValid)) {
      desired = currentValid;
    } else {
      desired = list[0] || '';
    }

    state.playgroundModel = desired;
    modelSelect.replaceChildren(
      ...list.map((id) =>
        el('option', {
          value: id,
          selected: id === desired,
          text: MODEL_TITLES[id] ? `${id}（${MODEL_TITLES[id]}）` : id,
        })
      )
    );
    modelSelect.value = desired;
  };

  const pullSingleTokenKey = async (tokenId) => {
    const seq = ++keyOpSeq;
    const id = Number(tokenId);
    if (!id) return;
    pullKeyBtn.disabled = true;
    try {
      const cached = state.revealedKeys.get(id);
      const sk = cached || (await revealTokenKey(id));
      // Strict latest-wins + generation + mount check
      if (!isMounted() || seq !== keyOpSeq) return;
      state.playgroundKey = sk || '';
      keyInput.value = sk || '';
      syncComposerState();
      if (sk) toast('已载入 API Key 至当前内存会话', 'ok', 2000);
    } catch (err) {
      if (!isMounted() || seq !== keyOpSeq) return;
      if (isSessionChangedError(err)) {
        cancelPlaygroundRun({ clearMessages: true });
        if (typeof onIdentityChanged === 'function') onIdentityChanged(err);
        return;
      }
      toast(err?.message || '拉取令牌明文失败', 'err');
    } finally {
      if (isMounted() && seq === keyOpSeq) {
        pullKeyBtn.disabled = false;
      }
    }
  };

  const loadAndPullUserTokens = async () => {
    if (prodAdminBlocked && !manualAdminOverride) {
      toast('生产管理员无上游生成槽位，请手动填入测试令牌或使用成员账号', 'warn', 3600);
      return;
    }
    const seq = ++keyOpSeq;
    pullKeyBtn.disabled = true;
    try {
      const res = await fetchTokens({ page: 0, size: 20 });
      if (!isMounted() || seq !== keyOpSeq) return;
      userTokens = (res?.items || []).filter((t) => Number(t.status) === 1);
      if (!userTokens.length) {
        tokenSelect.hidden = true;
        toast('暂无可用令牌，请先在「令牌管理」创建一个启用中的 API Key', 'warn', 3800);
        return;
      }
      tokenSelect.hidden = false;
      tokenSelect.replaceChildren(
        el('option', { value: '', text: '选择已启用的令牌…' }),
        ...userTokens.map((t) =>
          el('option', { value: String(t.id), text: `${t.name || '令牌 #' + t.id} (#${t.id})` })
        )
      );
      const firstId = Number(userTokens[0].id);
      tokenSelect.value = String(firstId);
      // Wait inline under same latest-wins ownership
      await pullSingleTokenKey(firstId);
    } catch (err) {
      if (!isMounted() || seq !== keyOpSeq) return;
      if (isSessionChangedError(err)) {
        cancelPlaygroundRun({ clearMessages: true });
        if (typeof onIdentityChanged === 'function') onIdentityChanged(err);
        return;
      }
      toast(err?.message || '读取令牌列表失败', 'err');
    } finally {
      if (isMounted() && seq === keyOpSeq) {
        pullKeyBtn.disabled = false;
      }
    }
  };

  const syncComposerState = () => {
    const blocked = prodAdminBlocked && !manualAdminOverride;
    const streaming = Boolean(activeRun && activeRun.gen === gen);
    state.playgroundStreaming = streaming;
    promptInput.disabled = blocked || streaming;
    sendBtn.hidden = streaming;
    sendBtn.disabled = blocked || streaming;
    stopBtn.hidden = !streaming;
    stopBtn.disabled = !streaming;
  };

  const statusBadgeForMessage = (msg) => {
    if (msg.streaming) return badge('流式生成中…', 'warn', true);
    switch (msg.finishStatus) {
      case 'length':
        return badge('达到长度上限', 'warn');
      case 'aborted':
        return badge('已停止', 'muted');
      case 'interrupted':
        return badge('异常断流', 'warn');
      case 'malformed':
        return badge('响应格式异常', 'warn');
      case 'error':
        return badge('生成异常', 'err');
      default:
        return msg.aborted ? badge('已停止', 'muted') : null;
    }
  };

  const buildMessageNode = (msg) => {
    const isUser = msg.role === 'user';
    const bubble = el('article', {
      className: 'wd-pg-msg ' + (isUser ? 'is-user' : 'is-assistant') + (isIncompleteAssistantMessage(msg) ? ' is-incomplete' : ''),
      dataset: { msgId: String(msg.id) },
    });

    const headerRow = el('div', { className: 'wd-pg-msg-head' });
    const paintHeader = () => {
      headerRow.replaceChildren(
        ...[
          el('div', { className: 'flex-row' },
            ...[
              badge(isUser ? '我' : (MODEL_TITLES[msg.model] || msg.model || '助手'), isUser ? 'info' : 'ok'),
              statusBadgeForMessage(msg),
            ].filter(Boolean)
          ),
          el('span', { className: 'muted-text tabular', text: formatDateCST(msg.createdAt) }),
        ].filter(Boolean)
      );
    };
    paintHeader();

    const thinkLabelEl = el('span', { className: 'wd-pg-think-label', text: `思考过程（${(msg.reasoning || '').length} 字）` });
    const thinkSummary = el('summary', { className: 'wd-pg-think-summary' },
      icon('sparkles', 'sm'),
      thinkLabelEl,
      icon('chevronDown', 'sm')
    );
    const thinkBody = el('div', { className: 'wd-pg-think-body', text: msg.reasoning || '' });
    const thinkDetails = el('details', {
      className: 'wd-pg-thinking',
      hidden: !msg.reasoning,
      open: Boolean(msg.streaming && msg.reasoning && !msg.content),
    }, thinkSummary, thinkBody);

    const contentEl = el('div', {
      className: 'wd-pg-content',
      text: msg.content || (msg.streaming ? '正在等待首个字符…' : ''),
    });

    const errEl = el('div', {
      className: 'err-text wd-pg-msg-err',
      hidden: !msg.error,
      text: msg.error || '',
    });

    const incompleteTextEl = el('span', { className: 'wd-pg-incomplete-text' });
    const keepHistoryBtn = button('保留到下轮上下文', {
      size: 'sm',
      variant: 'ghost',
      icon: 'check',
      onclick: () => {
        msg.keepInHistory = !msg.keepInHistory;
        paintIncompleteBar();
      },
    });
    const incompleteBar = el('div', { className: 'wd-pg-incomplete-bar', role: 'status', hidden: true },
      icon('alert', 'sm'),
      incompleteTextEl,
      keepHistoryBtn
    );

    const paintIncompleteBar = () => {
      const show = !isUser && !msg.streaming && isIncompleteAssistantMessage(msg);
      bubble.classList.toggle('is-incomplete', show);
      incompleteBar.hidden = !show;
      if (!show) return;
      const baseNote = msg.incompleteNote || '回复可能不完整';
      const hasContent = Boolean(String(msg.content || '').trim());
      if (hasContent) {
        incompleteTextEl.textContent = msg.keepInHistory
          ? `回复可能不完整 · ${baseNote}（已手动保留到下轮上下文）`
          : `回复可能不完整 · ${baseNote}（默认不带入下轮上下文）`;
        keepHistoryBtn.hidden = false;
        keepHistoryBtn.replaceChildren(
          icon(msg.keepInHistory ? 'x' : 'check', 'sm'),
          msg.keepInHistory ? '移出下轮上下文' : '保留到下轮上下文'
        );
      } else {
        incompleteTextEl.textContent = `回复可能不完整 · ${baseNote}`;
        keepHistoryBtn.hidden = true;
      }
    };
    paintIncompleteBar();

    const usageWrap = el('div', { className: 'wd-pg-usage' });
    const paintUsage = (usage) => {
      if (!usage || typeof usage !== 'object') {
        usageWrap.replaceChildren();
        return;
      }
      const parts = [];
      const hasNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
      if (hasNum(usage.prompt_tokens)) parts.push(`输入 ${formatTokens(usage.prompt_tokens)}`);
      if (hasNum(usage.completion_tokens)) parts.push(`输出 ${formatTokens(usage.completion_tokens)}`);
      if (hasNum(usage.total_tokens)) parts.push(`合计 ${formatTokens(usage.total_tokens)} Token`);
      if (parts.length) {
        usageWrap.replaceChildren(el('span', { className: 'muted-text tabular', text: parts.join(' · ') }));
      } else {
        usageWrap.replaceChildren();
      }
    };
    paintUsage(msg.usage);

    const copyBtn = button('复制回复', {
      size: 'sm',
      variant: 'ghost',
      icon: 'copy',
      onclick: () => copyText(msg.content || msg.reasoning || '', '已复制回复内容'),
    });

    const copyThinkBtn = button('复制思考', {
      size: 'sm',
      variant: 'ghost',
      icon: 'sparkles',
      onclick: () => copyText(msg.reasoning || '', '已复制思考过程'),
    });
    copyThinkBtn.hidden = !msg.reasoning;

    const footRow = isUser
      ? null
      : el('div', { className: 'wd-pg-msg-foot' },
          usageWrap,
          el('div', { className: 'flex-row' }, copyThinkBtn, copyBtn)
        );

    bubble.append(...[headerRow, !isUser ? thinkDetails : null, contentEl, errEl, !isUser ? incompleteBar : null, footRow].filter(Boolean));

    const ref = {
      bubble,
      update() {
        if (msg.reasoning) {
          thinkDetails.hidden = false;
          thinkBody.textContent = msg.reasoning;
          thinkLabelEl.textContent = `思考过程（${msg.reasoning.length} 字）`;
          copyThinkBtn.hidden = false;
        }
        contentEl.textContent = msg.content || (msg.streaming ? '正在等待首个字符…' : (msg.error ? '' : '（无正文输出）'));
        if (msg.error) {
          errEl.hidden = false;
          errEl.textContent = msg.error;
        } else {
          errEl.hidden = true;
          errEl.textContent = '';
        }
        paintUsage(msg.usage);
        paintHeader();
        paintIncompleteBar();
      },
    };
    msgNodesById.set(msg.id, ref);
    return ref;
  };

  const renderThread = () => {
    msgNodesById.clear();
    const list = state.playgroundMessages || [];
    if (!list.length) {
      threadEl.replaceChildren(
        el('div', { className: 'wd-pg-empty' },
          icon('sparkles', 'lg'),
          el('h3', { className: 'card-title', text: '柔光演练场就绪' }),
          el('p', {
            className: 'subtle-text',
            text: '支持 SSE 实时流式输出与思考过程折叠展示。对话历史与 API Key 仅保存在当前标签页内存中。',
          }),
          el('div', { className: 'wd-pg-starters' },
            ...STARTER_PROMPTS.map((prompt) =>
              el('button', {
                type: 'button',
                className: 'pill-btn wd-pg-starter-btn',
                text: prompt,
                onclick: () => {
                  promptInput.value = prompt;
                  draftState.promptDraft = prompt;
                  promptInput.focus?.();
                },
              })
            )
          )
        )
      );
      return;
    }
    threadEl.replaceChildren(...list.map((m) => buildMessageNode(m).bubble));
    scrollThreadToBottom();
  };

  const stopStreaming = () => {
    if (activeRun && activeRun.gen === gen) {
      activeRun.userAborted = true;
      try {
        activeRun.controller?.abort();
      } catch {
        // ignore
      }
      const targetMsg = state.playgroundMessages.find((m) => m.id === activeRun.msgId);
      if (targetMsg) {
        targetMsg.streaming = false;
        targetMsg.aborted = true;
        targetMsg.incomplete = true;
        targetMsg.finishStatus = 'aborted';
        targetMsg.incompleteNote = '已主动停止生成';
        msgNodesById.get(targetMsg.id)?.update();
      }
      activeRun = null;
    } else if (state.playgroundController) {
      try {
        state.playgroundController.abort();
      } catch {
        // ignore
      }
      state.playgroundController = null;
    }
    state.playgroundStreaming = false;
    syncComposerState();
  };

  const sendPrompt = async () => {
    // Hard duplicate-send guard
    if (activeRun || state.playgroundStreaming) return;
    if (prodAdminBlocked && !manualAdminOverride) {
      toast('生产管理员无上游生成线路，请先使用成员账号或开启手动测试 Key', 'warn', 3400);
      return;
    }
    const text = String(promptInput.value || '').trim();
    if (!text) return;

    const apiKey = String(state.playgroundKey || keyInput.value || '').trim();
    if (!apiKey) {
      toast('请先点击“拉取我的令牌”或临时粘贴一个有效的 sk-... API Key', 'warn', 3400);
      keyInput.focus?.();
      return;
    }

    const model = resolveCallableModelId(state.playgroundModel || modelSelect.value || '');
    if (!model) {
      toast('请先选择有效的可调用模型', 'warn');
      return;
    }

    const userMsg = {
      id: ++msgSeq,
      role: 'user',
      content: text,
      reasoning: '',
      usage: null,
      error: '',
      model,
      createdAt: Date.now(),
    };
    const assistantMsg = {
      id: ++msgSeq,
      role: 'assistant',
      content: '',
      reasoning: '',
      usage: null,
      error: '',
      model,
      streaming: true,
      aborted: false,
      incomplete: false,
      finishStatus: 'streaming',
      incompleteNote: '',
      keepInHistory: false,
      createdAt: Date.now(),
    };

    const historyForApi = buildChatPayloadMessages(draftState.systemPrompt, [...state.playgroundMessages, userMsg]);
    state.playgroundMessages.push(userMsg, assistantMsg);
    promptInput.value = '';
    draftState.promptDraft = '';

    if (state.playgroundMessages.length === 2) {
      threadEl.replaceChildren();
    }
    threadEl.append(buildMessageNode(userMsg).bubble);
    buildMessageNode(assistantMsg);
    threadEl.append(msgNodesById.get(assistantMsg.id).bubble);
    scrollThreadToBottom();

    const ctrl = new AbortController();
    const run = {
      runId: ++runSeq,
      gen,
      msgId: assistantMsg.id,
      controller: ctrl,
      userAborted: false,
      cleared: false,
    };
    activeRun = run;
    state.playgroundController = ctrl;
    state.playgroundStreaming = true;
    syncComposerState();

    const notifyLiveView = () => {
      if (activeView && activeView.gen === gen) {
        activeView.updateMessage(assistantMsg);
      }
    };

    const parsedMaxTok = Number.parseInt(String(draftState.maxTokensVal || ''), 10);
    let streamRes = null;
    let streamErr = null;

    try {
      streamRes = await streamPlaygroundChat({
        apiKey,
        model,
        messages: historyForApi,
        temperature: draftState.temperatureVal,
        max_tokens: Number.isInteger(parsedMaxTok) && parsedMaxTok > 0 ? parsedMaxTok : undefined,
        signal: ctrl.signal,
        onReasoning: (_chunk, fullReasoning) => {
          if (run.cleared || gen !== state.generation) return;
          assistantMsg.reasoning = fullReasoning;
          notifyLiveView();
        },
        onDelta: (_chunk, fullContent) => {
          if (run.cleared || gen !== state.generation) return;
          assistantMsg.content = fullContent;
          notifyLiveView();
        },
        onUsage: (usage) => {
          if (run.cleared || gen !== state.generation) return;
          assistantMsg.usage = usage;
          notifyLiveView();
        },
      });
    } catch (err) {
      streamErr = err;
    }

    if (run.cleared || gen !== state.generation) {
      if (activeRun === run) activeRun = null;
      if (state.playgroundController === ctrl) state.playgroundController = null;
      return;
    }

    if (streamErr && isSessionChangedError(streamErr)) {
      cancelPlaygroundRun({ clearMessages: true });
      if (typeof onIdentityChanged === 'function') onIdentityChanged(streamErr);
      return;
    }

    const outcome = classifyStreamOutcome({
      res: streamRes,
      err: streamErr,
      userAborted: run.userAborted,
      signalAborted: ctrl.signal.aborted,
    });

    assistantMsg.streaming = false;
    assistantMsg.finishStatus = outcome.finishStatus;
    assistantMsg.incomplete = outcome.incomplete;
    assistantMsg.aborted = outcome.aborted;
    assistantMsg.error = outcome.error;
    assistantMsg.incompleteNote = outcome.note;

    if (activeRun === run) activeRun = null;
    if (state.playgroundController === ctrl) state.playgroundController = null;
    state.playgroundStreaming = Boolean(activeRun && activeRun.gen === gen);

    notifyLiveView();
    if (activeView && activeView.gen === gen) {
      activeView.syncComposer();
    }
  };

  const renderAdminNotice = () => {
    if (!prodAdminBlocked) {
      adminNoticeSlot.replaceChildren();
      workbenchWrap.hidden = false;
      return;
    }

    const toggleOverrideBtn = button(
      manualAdminOverride ? '收起手动测试区' : '使用外部测试 Key 体验',
      {
        size: 'sm',
        variant: manualAdminOverride ? 'ghost' : 'primary',
        icon: 'key',
        onclick: () => {
          manualAdminOverride = !manualAdminOverride;
          renderAdminNotice();
          syncComposerState();
        },
      }
    );

    adminNoticeSlot.replaceChildren(
      el('section', { className: 'glass-card card-pad stack-sm wd-pg-admin-notice', role: 'status' },
        el('div', { className: 'card-title-row' },
          el('h2', { className: 'card-title' }, icon('shield', 'sm'), '生产管理员未分配上游生成线路'),
          badge('按家庭网关约定保护', 'info')
        ),
        el('p', {
          className: 'subtle-text',
          text: '生产环境的管理员账号（ID 1 / 管理员角色）仅用于运维调度、线路管理与额度审计，不绑定上游 Google 独占生成槽位，因此不会直接发起上游对话请求。',
        }),
        el('p', {
          className: 'muted-text',
          text: '如需实测模型输出，请登录普通成员账号使用；或点击下方按钮在内存中临时粘贴可用的测试令牌进行验证（关闭页面自动清除）。',
        }),
        el('div', { className: 'flex-row' },
          ...[
            toggleOverrideBtn,
            typeof onGoTokens === 'function'
              ? button('前往令牌管理', { size: 'sm', icon: 'key', onclick: () => onGoTokens() })
              : null,
          ].filter(Boolean)
        )
      )
    );
    workbenchWrap.hidden = !manualAdminOverride;
  };

  const header = el('div', { className: 'wd-page-head' },
    el('div', { className: 'stack-xs' },
      el('h1', { className: 'section-heading', text: '柔光演练场' }),
      el('p', { className: 'subtle-text', text: '实时 SSE 流式对话工作台，支持思考过程折叠、随时中止与一键复制。' })
    ),
    el('div', { className: 'flex-row wd-page-actions' },
      ...[
        paramsToggleBtn,
        clearChatBtn,
        typeof onGoTokens === 'function'
          ? button('令牌管理', { size: 'sm', icon: 'key', onclick: () => onGoTokens() })
          : null,
      ].filter(Boolean)
    )
  );

  const controlsCard = el('section', { className: 'glass-card card-pad-sm stack-sm wd-pg-controls' },
    el('div', { className: 'wd-pg-control-grid' },
      el('label', { className: 'field' },
        el('span', { className: 'field-label', text: '对话模型' }),
        modelSelect
      ),
      el('div', { className: 'field' },
        el('div', { className: 'flex-between' },
          el('span', { className: 'field-label', text: 'API 令牌（仅存于内存）' }),
          pullKeyBtn
        ),
        tokenSelect,
        el('div', { className: 'wd-pg-key-wrap' }, keyInput, keyEyeBtn, keyClearBtn)
      )
    ),
    paramsBox
  );

  const composer = el('section', { className: 'glass-card card-pad-sm wd-pg-composer' },
    promptInput,
    el('div', { className: 'wd-pg-composer-foot' },
      el('span', { className: 'muted-text hide-sm', text: 'Enter 发送 · Shift+Enter 换行 · 切换账户或离页自动清空' }),
      el('div', { className: 'flex-row' }, stopBtn, sendBtn)
    )
  );

  workbenchWrap.append(
    controlsCard,
    el('section', { className: 'glass-card wd-pg-stage' }, threadEl),
    composer
  );

  container.replaceChildren(
    el('div', { className: 'stack-md wd-pg-page' },
      header,
      adminNoticeSlot,
      workbenchWrap
    )
  );

  // Register live view handle so active stream seamlessly updates this mounted view
  activeView = {
    mountId,
    gen,
    updateMessage(msg) {
      if (!isMounted()) return;
      const ref = msgNodesById.get(msg.id);
      if (ref) {
        ref.update();
        scrollThreadToBottom();
      } else {
        renderThread();
      }
    },
    syncComposer() {
      if (!isMounted()) return;
      syncComposerState();
    },
    onThreadChanged() {
      if (!isMounted()) return;
      renderThread();
    },
  };

  populateModelOptions(extractModelIds(state.modelsData), draftState.userSelectedModel);
  renderAdminNotice();
  renderThread();
  syncComposerState();

  if (!Array.isArray(state.modelsData) || !state.modelsData.length) {
    const loader = admin
      ? loadAdminModelCatalog(20, 100)
          .then(async (catalog) => {
            if (!catalog.items.length && !catalog.truncated) {
              const fallback = await fetchUserModels();
              return { items: fallback, truncated: false };
            }
            return catalog;
          })
          .catch((err) => {
            if (isSessionChangedError(err)) throw err;
            return fetchUserModels().then((items) => ({ items, truncated: false }));
          })
      : fetchUserModels().then((items) => ({ items, truncated: false }));
    loader
      .then((res) => {
        if (!isMounted()) return;
        const items = Array.isArray(res?.items) ? res.items : [];
        // Never cache a truncated partial list as the complete catalog
        if (!res?.truncated) {
          state.modelsData = items;
        }
        populateModelOptions(extractModelIds(items), true);
      })
      .catch((err) => {
        if (!isMounted()) return;
        if (isSessionChangedError(err)) {
          cancelPlaygroundRun({ clearMessages: true });
          if (typeof onIdentityChanged === 'function') onIdentityChanged(err);
        }
        // Keep MODEL_TITLES fallback options on transient errors
      });
  }

  // Detach only DOM subscription on internal route switch / theme toggle;
  // do NOT cancel an active stream unless logout / SESSION_CHANGED / clear chat occurs.
  return () => {
    if (activeView?.mountId === mountId) {
      activeView = null;
    }
    msgNodesById.clear();
  };
}
