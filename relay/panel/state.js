// Central reactive store, dual theme sync (fg_theme <-> newapi:theme:v1:mode), privacy wipe, and member prefs race-safe state machine.

export const THEME_KEY = 'fg_theme';
export const NEWAPI_THEME_KEY = 'newapi:theme:v1:mode';
export const VPS_REMIND_KEY = 'fg_vps_remind';
export const AUTH_EVENT_KEY = 'wd_auth_event';
export const INTRO_DISABLED_KEY = 'wd_intro_disabled';
export const HIDE_GRACE_MS = 5 * 60 * 1000;

export const state = {
  // Auth & privacy lifecycle
  session: null,
  authSessionId: '',
  authEpoch: 0,
  siteStatus: null,
  generation: 0,
  controller: null,
  refreshAfter: 0,
  autoAfter: 0,
  hiddenAt: 0,
  hideTimer: null,
  reminderPromptedGen: 0,
  loading: false,
  authError: null,
  authMessage: '正在确认登录状态…',

  // UI shell
  theme: 'light',
  route: 'overview',
  portalSection: 'quota', // member top-level workspace: 'quota' | 'tokens' | 'models' | 'playground' | 'logs'
  selectedGroup: 'family01',
  memberTab: 'quota',
  memberRangeDays: 1,
  autoRefresh: false,
  autoRefreshTimer: null,
  mobileMenuOpen: false,
  busyDevice: false,
  busyCookie: false,
  highlightNodeId: null,
  introDisabled: false,

  // Data caches (cleared immediately on tab hide grace expiry / pagehide / auth event)
  usageData: null,
  overview: null,
  accountsData: null,
  registryData: null,
  analyticsData: null,
  requestsData: null,
  historyData: null,
  auditData: null,
  newapiData: null,
  systemData: null,
  karingMenuData: null,
  karingSelectedIds: new Set(),
  poolOverviewData: null,
  adminPoolData: null,
  maintenanceStatus: null,
  maintenancePollTimer: null,
  maintenanceTickTimer: null,
  maintenanceDismissedFinishedMs: 0,
  adminMaintenanceData: null,

  // Unified New API portal caches (memory only; wiped in clearAll)
  tokensData: null,
  revealedKeys: new Map(),
  revealedKeysOwnerId: null,
  revealedKeysOwnerSid: '',
  revealedKeysVersion: 0,
  revealedKeyItemVersions: new Map(),
  sensitiveControllers: new Set(),
  modelsData: null,
  logsData: null,
  logsStatData: null,
  playgroundMessages: [],
  playgroundKey: '',
  playgroundModel: '',
  playgroundStreaming: false,
  playgroundController: null,

  // Member prefs race-safe state machine
  groupPrefs: {
    retry_enabled: true,
    inject_enabled: true,
    first_token_redraw_enabled: true,
    auto_continue_enabled: true,
  },
  prefsState: 'idle', // 'idle' | 'loading' | 'ready' | 'saving' | 'error'
  prefsLoaded: false,
  prefsSeq: 0,
  prefsEditSeq: 0,
  prefsGetController: null,
  prefsPostController: null,
};

export function readStoredTheme() {
  try {
    const val = localStorage.getItem(THEME_KEY);
    if (val === 'dark' || val === 'light') return val;
    const naVal = localStorage.getItem(NEWAPI_THEME_KEY);
    if (naVal === 'dark' || naVal === 'light') return naVal;
  } catch {
    // ignore storage errors
  }
  return 'light';
}

export function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  state.theme = next;
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('data-theme', next);
    if (document.documentElement.classList) {
      document.documentElement.classList.toggle('dark', next === 'dark');
      document.documentElement.classList.toggle('light', next === 'light');
    }
  }
  try {
    localStorage.setItem(THEME_KEY, next);
    localStorage.setItem(NEWAPI_THEME_KEY, next);
  } catch {
    // ignore storage errors
  }
  return next;
}

export function toggleTheme() {
  return applyTheme(state.theme === 'dark' ? 'light' : 'dark');
}

export function readIntroDisabled() {
  try {
    return localStorage.getItem(INTRO_DISABLED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeIntroDisabled(disabled) {
  const next = Boolean(disabled);
  state.introDisabled = next;
  try {
    if (next) localStorage.setItem(INTRO_DISABLED_KEY, '1');
    else localStorage.removeItem(INTRO_DISABLED_KEY);
  } catch {
    // ignore storage errors
  }
  return next;
}

export function broadcastAuthEvent(kind = 'changed') {
  try {
    localStorage.setItem(AUTH_EVENT_KEY, `${kind}:${Date.now()}`);
  } catch {
    // ignore storage errors
  }
}

export function readVpsRemindPrefs() {
  try {
    const raw = localStorage.getItem(VPS_REMIND_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeVpsRemindPrefs(prefs) {
  const safe = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
  try {
    localStorage.setItem(VPS_REMIND_KEY, JSON.stringify(safe));
  } catch {
    // ignore storage errors
  }
  return safe;
}

export function checkHideGrace(hiddenAt, now = Date.now(), graceMs = HIDE_GRACE_MS) {
  if (!hiddenAt || typeof hiddenAt !== 'number' || !Number.isFinite(hiddenAt) || hiddenAt <= 0) {
    return { expired: false, elapsedMs: 0, remainingMs: graceMs };
  }
  const elapsedMs = Math.max(0, now - hiddenAt);
  return {
    expired: elapsedMs >= graceMs,
    elapsedMs,
    remainingMs: Math.max(0, graceMs - elapsedMs),
  };
}

export function isDualGroup(overview = state.overview) {
  return Boolean(overview && Array.isArray(overview.groups));
}

export function currentGroupView(overview = state.overview) {
  if (!overview) return null;
  if (Array.isArray(overview.groups)) {
    return overview.groups.find((g) => g.group === state.selectedGroup) || overview.groups[0] || null;
  }
  return overview;
}

export function abortPrefsRequests() {
  state.prefsSeq += 1;
  state.prefsEditSeq += 1;
  state.prefsGetController?.abort();
  state.prefsGetController = null;
  state.prefsPostController?.abort();
  state.prefsPostController = null;
  state.prefsLoaded = false;
  state.prefsState = 'idle';
  state.groupPrefs = {
    retry_enabled: true,
    inject_enabled: true,
    first_token_redraw_enabled: true,
    auto_continue_enabled: true,
  };
}

export function clearSensitiveDOM() {
  if (typeof document === 'undefined') return;
  for (const id of ['cookieInput', 'cookieFile', 'prefInjectText', 'loginPassword', 'pgKeyInput', 'pgPromptInput']) {
    const node = document.getElementById(id);
    if (node) node.value = '';
  }
  for (const id of ['cookieMsg', 'prefMsg']) {
    const node = document.getElementById(id);
    if (node) node.textContent = '';
  }
  const renewBox = document.getElementById('renewBox');
  if (renewBox) renewBox.open = false;
  const prefsBox = document.getElementById('prefsBox');
  if (prefsBox) prefsBox.open = false;
  const overlay = document.getElementById('overlay-root');
  if (overlay && typeof overlay.replaceChildren === 'function') overlay.replaceChildren();
}

export function getCurrentAuthOwner() {
  const rawId = state.session?.user?.id;
  const numId = Number(rawId);
  const userId = Number.isSafeInteger(numId) && numId > 0 ? numId : null;
  const sid = String(
    state.authSessionId ||
    state.session?.session?.sid ||
    state.session?.session_id ||
    state.session?.sid ||
    ''
  ).trim();
  return { userId, sid };
}

export function clearRevealedKeys(tokenId) {
  if (tokenId === undefined || tokenId === null) {
    state.revealedKeysVersion += 1;
    state.revealedKeys.clear();
    state.revealedKeyItemVersions.clear();
    state.revealedKeysOwnerId = null;
    state.revealedKeysOwnerSid = '';
    for (const entry of Array.from(state.sensitiveControllers)) {
      try {
        entry?.controller?.abort?.(new DOMException('Sensitive cache cleared', 'AbortError'));
      } catch {
        // ignore abort errors
      }
    }
    state.sensitiveControllers.clear();
    return;
  }
  const numId = Number(tokenId);
  if (!Number.isSafeInteger(numId) || numId <= 0) return;
  state.revealedKeyItemVersions.set(numId, (state.revealedKeyItemVersions.get(numId) || 0) + 1);
  state.revealedKeys.delete(numId);
  for (const entry of Array.from(state.sensitiveControllers)) {
    if (entry?.tokenIds && entry.tokenIds.size === 1 && entry.tokenIds.has(numId)) {
      try {
        entry.controller?.abort?.(new DOMException('Token key cleared', 'AbortError'));
      } catch {
        // ignore abort errors
      }
      state.sensitiveControllers.delete(entry);
    }
  }
}

export function syncRevealedKeysOwner() {
  const owner = getCurrentAuthOwner();
  if (state.revealedKeysOwnerId !== null) {
    const userChanged = owner.userId === null || owner.userId !== state.revealedKeysOwnerId;
    const sidChanged = Boolean(state.revealedKeysOwnerSid && owner.sid && owner.sid !== state.revealedKeysOwnerSid);
    if (userChanged || sidChanged) {
      clearRevealedKeys();
    }
  }
  return owner;
}

export function getRevealedKey(tokenId) {
  syncRevealedKeysOwner();
  if (!state.session) return '';
  return state.revealedKeys.get(Number(tokenId)) || '';
}

export function captureSensitiveContext(tokenIds = []) {
  syncRevealedKeysOwner();
  const owner = getCurrentAuthOwner();
  const itemVersions = new Map();
  if (Array.isArray(tokenIds)) {
    for (const raw of tokenIds) {
      const numId = Number(raw);
      if (Number.isSafeInteger(numId) && numId > 0) {
        itemVersions.set(numId, state.revealedKeyItemVersions.get(numId) || 0);
      }
    }
  }
  return {
    generation: state.generation,
    authEpoch: state.authEpoch,
    userId: owner.userId,
    sid: owner.sid,
    cacheVersion: state.revealedKeysVersion,
    itemVersions,
  };
}

export function registerSensitiveRequest(controller, tokenIds = null) {
  const idSet = Array.isArray(tokenIds)
    ? new Set(tokenIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))
    : null;
  const entry = { controller, tokenIds: idSet };
  state.sensitiveControllers.add(entry);
  return () => {
    state.sensitiveControllers.delete(entry);
  };
}

export function canCommitRevealedKey(ctx, tokenId) {
  const numId = Number(tokenId);
  if (!ctx || ctx.userId === null || state.session === null) return false;
  if (!Number.isSafeInteger(numId) || numId <= 0) return false;
  if (state.generation !== ctx.generation) return false;
  if (state.authEpoch !== ctx.authEpoch) return false;
  if (state.revealedKeysVersion !== ctx.cacheVersion) return false;
  const owner = getCurrentAuthOwner();
  if (owner.userId !== ctx.userId) return false;
  if (owner.sid !== ctx.sid) return false;
  const expectedItemVer = ctx.itemVersions?.get(numId) ?? 0;
  if ((state.revealedKeyItemVersions.get(numId) || 0) !== expectedItemVer) return false;
  if (state.revealedKeysOwnerId !== null && state.revealedKeysOwnerId !== ctx.userId) return false;
  return true;
}

export function commitRevealedKey(ctx, tokenId, sk) {
  if (!sk || !canCommitRevealedKey(ctx, tokenId)) return false;
  state.revealedKeysOwnerId = ctx.userId;
  state.revealedKeysOwnerSid = ctx.sid;
  state.revealedKeys.set(Number(tokenId), sk);
  return true;
}

export function clearAll() {
  state.loading = false;
  state.generation += 1;
  state.authEpoch += 1;
  state.controller?.abort();
  state.controller = null;
  state.playgroundController?.abort();
  state.playgroundController = null;
  state.playgroundStreaming = false;
  state.session = null;
  state.authSessionId = '';
  state.usageData = null;
  state.overview = null;
  state.accountsData = null;
  state.registryData = null;
  state.analyticsData = null;
  state.requestsData = null;
  state.historyData = null;
  state.auditData = null;
  state.newapiData = null;
  state.systemData = null;
  state.karingMenuData = null;
  state.karingSelectedIds.clear();
  state.poolOverviewData = null;
  state.adminPoolData = null;
  state.adminMaintenanceData = null;
  state.tokensData = null;
  clearRevealedKeys();
  state.modelsData = null;
  state.logsData = null;
  state.logsStatData = null;
  state.playgroundMessages = [];
  state.playgroundKey = '';
  if (state.maintenancePollTimer) {
    clearTimeout(state.maintenancePollTimer);
    state.maintenancePollTimer = null;
  }
  if (state.maintenanceTickTimer) {
    clearInterval(state.maintenanceTickTimer);
    state.maintenanceTickTimer = null;
  }
  state.busyDevice = false;
  state.busyCookie = false;
  state.hiddenAt = 0;
  state.reminderPromptedGen = 0;
  if (state.hideTimer) {
    clearTimeout(state.hideTimer);
    state.hideTimer = null;
  }
  if (state.autoRefreshTimer) {
    clearInterval(state.autoRefreshTimer);
    state.autoRefreshTimer = null;
  }
  abortPrefsRequests();
  clearSensitiveDOM();
}
